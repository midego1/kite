//! Live mail (PLAN.md 2.3, steps 3 and 4; phase 3): the change log read in one request, new mail told, the full read
//! when the log cannot continue a state, the socket's word replacing mail's poll, and the cache's note of changes the
//! outbox may not hold yet, which the change log would otherwise never repair.

use super::*;
use crate::models::ListKind;

/// The ids of each [`SyncEvent::NewMail`] so far.
fn told(setup: &Setup) -> Vec<Vec<String>> {
	setup
		.events
		.lock()
		.unwrap()
		.iter()
		.filter_map(|event| match event {
			SyncEvent::NewMail(mail) => Some(mail.iter().map(|mail| mail.message_id.clone()).collect()),
			_ => None,
		})
		.collect()
}

fn methods(request: &Value) -> Vec<String> {
	request["methodCalls"].as_array().unwrap().iter().map(|call| call[0].as_str().unwrap().to_string()).collect()
}

/// After the first sync, with the requests and events so far forgotten.
fn synced(name: &str, kite: Kite) -> Setup {
	let mut setup = setup(name, kite);
	run_until_idle(&mut setup.engine);
	assert!(told(&setup).is_empty(), "the first sync tells nothing");
	setup.kite.lock().unwrap().requests.clear();
	setup.events.lock().unwrap().clear();
	setup
}

fn thread_in(engine: &Engine, list: ListKind, thread: &str) -> Option<i64> {
	let store = engine.store();
	let keys = store.conversation_ids(&ListScope { list, mailbox_key: None }).unwrap();
	store.conversations(&keys).unwrap().into_iter().find(|row| row.thread_id == thread).map(|row| row.key)
}

fn inbox_threads(engine: &Engine) -> Vec<String> {
	inbox(engine.store(), None).into_iter().map(|row| row.thread_id).collect()
}

#[test]
fn new_mail_comes_in_one_request_and_is_told_once() {
	let mut setup = synced("live-new", standard_mail());
	{
		let mut kite = setup.kite.lock().unwrap();
		kite.add("e9", "t9", "m1~inbox", 3_000, false);
		kite.requests.clear();
	}
	setup.engine.handle(SyncCommand::MailChanged);
	assert!(setup.engine.step().unwrap());
	{
		let kite = setup.kite.lock().unwrap();
		assert_eq!(kite.requests.len(), 1, "one round trip from the word to the stored message");
		assert_eq!(
			methods(&kite.requests[0]),
			["Email/changes", "Email/get", "Email/get", "Mailbox/get", "Email/get"],
			"what changed comes with the change log, by back-reference"
		);
	}
	assert!(inbox_threads(&setup.engine).contains(&"t9".to_string()));
	let events = setup.events.lock().unwrap().clone();
	let changed = events.iter().position(|event| *event == SyncEvent::Changed).expect("Changed");
	let (position, mail) = events
		.iter()
		.enumerate()
		.find_map(|(index, event)| match event {
			SyncEvent::NewMail(mail) => Some((index, mail.clone())),
			_ => None,
		})
		.expect("NewMail");
	assert!(changed < position, "told after the list can show it");
	assert_eq!(mail.len(), 1);
	assert_eq!((mail[0].message_id.as_str(), mail[0].sender.as_str()), ("e9", "Bo"));
	assert_eq!(mail[0].subject, "Subject e9");
	assert_eq!(Some(mail[0].conversation_key), thread_in(&setup.engine, ListKind::Folder(Folder::Inbox), "t9"));

	// The same state again (another word, nothing new): nothing more is told, and nothing is read but the log.
	setup.kite.lock().unwrap().requests.clear();
	setup.engine.handle(SyncCommand::MailChanged);
	setup.engine.step().unwrap();
	assert_eq!(told(&setup), [vec!["e9".to_string()]]);
	assert_eq!(setup.kite.lock().unwrap().requests.len(), 1);
}

/// Only mail that came in is told: not mail moved back to the Inbox, imported (older than what is here), already
/// read, or outside an Inbox; mail of every mailbox is.
#[test]
fn only_unread_mail_that_came_in_is_told() {
	let mut kite = standard_mail();
	kite.add("a1", "ta", "m1~archive", 2_500, false);
	let mut setup = synced("live-only-new", kite);
	{
		let mut kite = setup.kite.lock().unwrap();
		kite.find("a1").mailbox = "m1~inbox".into();
		kite.bump("m1");
		kite.add("old", "to", "m1~inbox", 500, false);
		kite.add("read", "tr", "m1~inbox", 4_000, true);
		kite.add("sent", "ts", "m1~sent", 4_100, false);
		kite.add("team", "tt", "m2~inbox", 4_200, false);
	}
	setup.engine.handle(SyncCommand::MailChanged);
	run_until_idle(&mut setup.engine);
	assert_eq!(told(&setup), [vec!["team".to_string()]]);
	assert!(inbox_threads(&setup.engine).contains(&"ta".to_string()), "moved back, shown, not told");

	// A message told is the newest told: one that comes in later but is older (a late delivery from before it) is
	// not told again after a restart either.
	restart(&mut setup);
	setup.kite.lock().unwrap().add("late", "tl", "m1~inbox", 4_150, false);
	setup.engine.handle(SyncCommand::MailChanged);
	run_until_idle(&mut setup.engine);
	assert_eq!(told(&setup).len(), 1);
}

/// `cannotCalculateChanges` for a state the log cannot continue (an install restored from a backup gets a new epoch;
/// a state older than what was pruned): every list is read again, which deletes, adds and tells what the log would
/// have; then the log goes on from the new state.
#[test]
fn a_state_the_log_cannot_continue_reads_every_list_again() {
	for cause in ["epoch", "pruned"] {
		let mut setup = synced(&format!("live-{cause}"), standard_mail());
		{
			let mut kite = setup.kite.lock().unwrap();
			kite.mail.retain(|mail| mail.id != "e3");
			kite.add("e9", "t9", "m2~inbox", 3_000, false);
			match cause {
				"epoch" => kite.epoch += 1,
				_ => kite.floor = kite.seq,
			}
			kite.requests.clear();
		}
		setup.engine.handle(SyncCommand::MailChanged);
		run_until_idle(&mut setup.engine);
		{
			let kite = setup.kite.lock().unwrap();
			let changes = &kite.requests[0];
			assert_eq!(methods(changes)[0], "Email/changes", "{cause}");
			assert_eq!(queried_folders(&kite.requests[1]).len(), 4, "{cause}: every list, both mailboxes");
		}
		let threads = inbox_threads(&setup.engine);
		assert!(threads.contains(&"t9".to_string()) && !threads.contains(&"t2".to_string()), "{cause}: {threads:?}");
		assert_eq!(told(&setup), [vec!["e9".to_string()]], "{cause}");

		{
			let mut kite = setup.kite.lock().unwrap();
			kite.add("e10", "t10", "m1~inbox", 3_100, false);
			kite.requests.clear();
		}
		setup.engine.handle(SyncCommand::MailChanged);
		setup.engine.step().unwrap();
		assert_eq!(setup.kite.lock().unwrap().requests.len(), 1, "{cause}: the log goes on from the new state");
		assert!(inbox_threads(&setup.engine).contains(&"t10".to_string()), "{cause}");
	}
}

/// More changes than one get may hold come in pages, each a request of its own, until the log is read; many new
/// messages at once are told together.
#[test]
fn many_changes_come_in_pages() {
	let mut setup = synced("live-pages", standard_mail());
	{
		let mut kite = setup.kite.lock().unwrap();
		for index in 0..450 {
			kite.add(&format!("n{index}"), &format!("tn{index}"), "m1~inbox", 10_000 + index, false);
		}
		kite.find("e1").seen = true;
		kite.bump("m1");
		kite.requests.clear();
	}
	setup.engine.handle(SyncCommand::MailChanged);
	assert!(setup.engine.step().unwrap());
	{
		let kite = setup.kite.lock().unwrap();
		assert_eq!(kite.requests.len(), 3, "200, 200, then the rest");
		assert!(
			kite.requests[1..].iter().all(|request| methods(request) == ["Email/changes", "Email/get", "Email/get"])
		);
	}
	assert_eq!(setup.engine.store().message_count().unwrap(), 5 + 450);
	let t1 = inbox(setup.engine.store(), None).into_iter().find(|row| row.thread_id == "t1").unwrap();
	assert_eq!(t1.unread_count, 1, "an update in the same pages");
	let told = told(&setup);
	assert_eq!((told.len(), told[0].len()), (1, 450));
	assert_eq!(told[0][0], "n449", "newest first");
}

/// A get of the changes that fails inside the request moves no state and stores nothing: the next sync asks again.
#[test]
fn a_failed_get_of_the_changes_moves_no_state() {
	let mut setup = synced("live-failed-get", standard_mail());
	let state = setup.engine.store().sync_value(EMAIL_STATE).unwrap();
	{
		let mut kite = setup.kite.lock().unwrap();
		kite.add("e9", "t9", "m1~inbox", 3_000, false);
		kite.fail_id = Some(("gc", "serverFail"));
	}
	setup.engine.handle(SyncCommand::MailChanged);
	assert!(setup.engine.step().is_err());
	assert_eq!(setup.engine.store().sync_value(EMAIL_STATE).unwrap(), state);
	assert!(!inbox_threads(&setup.engine).contains(&"t9".to_string()));
	setup.kite.lock().unwrap().fail_id = None;
	setup.engine.sync_at = Instant::now();
	run_until_idle(&mut setup.engine);
	assert!(inbox_threads(&setup.engine).contains(&"t9".to_string()));
	assert_eq!(told(&setup), [vec!["e9".to_string()]]);
}

/// While the realtime socket is open its word replaces mail's poll: the poll only gives the domains their turn, and
/// a word reads mail without them. Opening reads mail once; closed, the poll reads mail again.
#[test]
fn while_the_socket_is_open_mail_is_not_polled() {
	let seen = Arc::new(Mutex::new(Vec::new()));
	let domain = Counting { seen: seen.clone(), queued: true };
	let mut setup = setup_with("live-poll", standard_mail(), vec![Box::new(domain)]);
	run_until_idle(&mut setup.engine);
	let changes_asked = |setup: &Setup| {
		let mut kite = setup.kite.lock().unwrap();
		let asked = kite.requests.iter().filter(|request| methods(request).contains(&"Email/changes".into())).count();
		kite.requests.clear();
		asked
	};
	let due_steps = |seen: &Seen| {
		let mut seen = seen.lock().unwrap();
		let due = seen.iter().filter(|(_, due, _)| *due).count();
		seen.clear();
		due
	};
	changes_asked(&setup);
	due_steps(&seen);

	setup.engine.handle(SyncCommand::Live(true));
	run_until_idle(&mut setup.engine);
	assert_eq!(changes_asked(&setup), 1, "opening reads what was not announced");
	assert_eq!(due_steps(&seen), 0);
	setup.engine.handle(SyncCommand::Live(true));
	run_until_idle(&mut setup.engine);
	assert_eq!(changes_asked(&setup), 0, "only a socket that opens catches up");

	setup.engine.next_poll = Instant::now() - Duration::from_secs(1);
	setup.engine.tick();
	run_until_idle(&mut setup.engine);
	assert_eq!(changes_asked(&setup), 0, "the poll leaves mail to the socket");
	assert_eq!(due_steps(&seen), 1, "the domains keep their turn");

	setup.kite.lock().unwrap().add("e9", "t9", "m1~inbox", 3_000, false);
	setup.engine.handle(SyncCommand::MailChanged);
	run_until_idle(&mut setup.engine);
	assert_eq!(changes_asked(&setup), 1);
	assert_eq!(due_steps(&seen), 0, "the word is mail's alone");
	assert!(inbox_threads(&setup.engine).contains(&"t9".to_string()));

	setup.engine.handle(SyncCommand::Live(false));
	setup.engine.next_poll = Instant::now() - Duration::from_secs(1);
	setup.engine.tick();
	run_until_idle(&mut setup.engine);
	assert_eq!(changes_asked(&setup), 1, "closed, the poll reads mail again");
	assert_eq!(due_steps(&seen), 1);
}

/// A failure while the socket is open: mail's changes are read again once the backoff is over, without a word.
#[test]
fn a_failed_sync_is_read_again_after_its_backoff_while_live() {
	let mut setup = synced("live-backoff", standard_mail());
	setup.engine.handle(SyncCommand::Live(true));
	run_until_idle(&mut setup.engine);
	setup.kite.lock().unwrap().add("e9", "t9", "m1~inbox", 3_000, false);
	setup.transport.on(Method::Post, API, |_| Err(crate::http::HttpError::Network("offline".into())));
	setup.engine.handle(SyncCommand::MailChanged);
	let error = setup.engine.step().unwrap_err();
	// What the run loop does with a failure.
	setup.engine.sync_at = Instant::now() + setup.engine.backoff;
	setup.engine.mail_due = true;
	setup.engine.poll_due = true;
	assert!(error.to_string().contains("offline"), "{error}");
	assert!(setup.engine.next_wake() <= setup.engine.sync_at, "it wakes for the retry");
	let shared = setup.kite.clone();
	setup.transport.on(Method::Post, API, move |request: &Request| {
		let body: Value = serde_json::from_slice(request.body.as_deref().unwrap()).unwrap();
		Ok(answer(200, shared.lock().unwrap().handle(&body)))
	});
	setup.engine.sync_at = Instant::now();
	run_until_idle(&mut setup.engine);
	assert!(inbox_threads(&setup.engine).contains(&"t9".to_string()));
}

/// The app stops after an action's write to the cache and before the outbox's. The change log has no change for
/// those messages, so nothing would repair them; the cache's note, written in the same transaction as the change,
/// has them read from the server at the next start.
#[test]
fn a_change_the_outbox_never_got_is_read_again_at_the_next_start() {
	let mut kite = standard_mail();
	kite.folders.push(("m1~trash".into(), Some("m1".into()), Some("trash".into())));
	kite.add("e6", "t6", "m1~trash", 1_100, true);
	let mut setup = synced("live-unqueued", kite);
	let t1 = thread_in(&setup.engine, ListKind::Folder(Folder::Inbox), "t1").unwrap();
	let t6 = thread_in(&setup.engine, ListKind::Folder(Folder::Trash), "t6").unwrap();
	setup.engine.stop_after_cache = true;
	setup.engine.handle(SyncCommand::Mail {
		conversations: vec![t1],
		action: MailAction::Read(true),
		token: None,
		confirmed: None,
	});
	setup.engine.handle(SyncCommand::Mail {
		conversations: vec![t6],
		action: MailAction::DeleteForever,
		token: None,
		confirmed: Some(vec!["e6".into()]),
	});
	assert_eq!(inbox(setup.engine.store(), None).iter().find(|row| row.thread_id == "t1").unwrap().unread_count, 0);
	assert!(setup.engine.store().message_state("e6").unwrap().is_none());
	assert!(setup.engine.outbox.is_empty().unwrap(), "the app stopped before the outbox's write");

	restart(&mut setup);
	run_until_idle(&mut setup.engine);
	let t1 = inbox(setup.engine.store(), None).into_iter().find(|row| row.thread_id == "t1").unwrap();
	assert_eq!(t1.unread_count, 2, "unread again, as the server has it");
	assert!(setup.engine.store().message_state("e6").unwrap().is_some(), "back, as the server has it");
	assert!(setup.engine.store().unqueued().unwrap().is_empty());
	assert!(setup.engine.refetch.is_empty());
}

/// An action that reaches the outbox clears the note, so a restart reads nothing again.
#[test]
fn a_queued_change_leaves_no_note() {
	let mut setup = synced("live-queued", standard_mail());
	let t1 = thread_in(&setup.engine, ListKind::Folder(Folder::Inbox), "t1").unwrap();
	setup.engine.handle(SyncCommand::Mail {
		conversations: vec![t1],
		action: MailAction::Read(true),
		token: None,
		confirmed: None,
	});
	assert!(setup.engine.store().unqueued().unwrap().is_empty());
	assert!(!setup.engine.outbox.is_empty().unwrap());
	restart(&mut setup);
	assert!(setup.engine.refetch.is_empty());
}

/// Undoing a deletion for good puts it back in the outbox first (the deletion cancelled), then in the cache: a stop
/// between the two leaves the messages missing here while the server keeps them, so they are noted before.
#[test]
fn an_undone_deletion_the_cache_never_got_back_is_read_again() {
	let mut kite = standard_mail();
	kite.folders.push(("m1~trash".into(), Some("m1".into()), Some("trash".into())));
	kite.add("e6", "t6", "m1~trash", 1_100, true);
	let mut setup = synced("live-undo-unqueued", kite);
	let t6 = thread_in(&setup.engine, ListKind::Folder(Folder::Trash), "t6").unwrap();
	setup.engine.handle(SyncCommand::Mail {
		conversations: vec![t6],
		action: MailAction::DeleteForever,
		token: Some("x".into()),
		confirmed: Some(vec!["e6".into()]),
	});
	assert!(setup.engine.store().message_state("e6").unwrap().is_none());
	setup.engine.stop_after_cache = true;
	setup.engine.handle(SyncCommand::Undo("x".into()));
	assert!(setup.engine.outbox.is_empty().unwrap(), "the deletion is taken back");
	assert!(setup.engine.store().message_state("e6").unwrap().is_none(), "the app stopped before the cache's write");
	restart(&mut setup);
	run_until_idle(&mut setup.engine);
	assert!(setup.engine.store().message_state("e6").unwrap().is_some(), "read back from the server");
	assert_eq!(server_folder(&setup, "e6").as_deref(), Some("m1~trash"));
}

fn server_folder(setup: &Setup, id: &str) -> Option<String> {
	setup.kite.lock().unwrap().mail.iter().find(|mail| mail.id == id).map(|mail| mail.mailbox.clone())
}

/// A deletion for good touches only the messages the person confirmed: mail that came into the conversation after
/// the question stays. Without the confirmed ids nothing is deleted.
#[test]
fn a_deletion_for_good_takes_only_what_was_confirmed() {
	let mut kite = standard_mail();
	kite.folders.push(("m1~trash".into(), Some("m1".into()), Some("trash".into())));
	kite.add("e6", "t6", "m1~trash", 1_100, true);
	let mut setup = synced("live-confirmed", kite);
	let t6 = thread_in(&setup.engine, ListKind::Folder(Folder::Trash), "t6").unwrap();
	let confirmed: Vec<String> =
		setup.engine.store().conversation_messages(&[t6], false).unwrap().into_iter().map(|m| m.id).collect();
	assert_eq!(confirmed, ["e6"]);
	// While the question is open, a reply lands in the same conversation in Trash.
	setup.kite.lock().unwrap().add("e8", "t6", "m1~trash", 1_400, true);
	setup.engine.handle(SyncCommand::MailChanged);
	run_until_idle(&mut setup.engine);
	let t6 = thread_in(&setup.engine, ListKind::Folder(Folder::Trash), "t6").unwrap();
	assert_eq!(setup.engine.store().conversations(&[t6]).unwrap()[0].message_count, 2);

	setup.engine.handle(SyncCommand::Mail {
		conversations: vec![t6],
		action: MailAction::DeleteForever,
		token: None,
		confirmed: None,
	});
	assert_eq!(setup.engine.store().conversations(&[t6]).unwrap()[0].message_count, 2, "not asked: nothing");
	setup.engine.handle(SyncCommand::Mail {
		conversations: vec![t6],
		action: MailAction::DeleteForever,
		token: None,
		confirmed: Some(confirmed),
	});
	assert!(setup.engine.store().message_state("e6").unwrap().is_none());
	assert!(setup.engine.store().message_state("e8").unwrap().is_some(), "came in after the question");
	let waiting = setup.engine.outbox.pending_mail().unwrap();
	assert!(waiting.destroyed.contains("e6") && !waiting.any("e8"), "{waiting:?}");
}

/// A notification's Archive and Mark as read act on the conversation its message is in, through the outbox.
#[test]
fn a_notifications_actions_act_on_its_conversation() {
	let mut setup = synced("live-message-action", standard_mail());
	let archive = crate::new_mail::command("e2", crate::new_mail::Answer::Archive).unwrap();
	setup.engine.handle(archive);
	assert!(thread_in(&setup.engine, ListKind::Folder(Folder::Inbox), "t1").is_none());
	assert!(thread_in(&setup.engine, ListKind::Folder(Folder::Archived), "t1").is_some());
	let read = crate::new_mail::command("e5", crate::new_mail::Answer::MarkRead).unwrap();
	setup.engine.handle(read);
	let t5 = inbox(setup.engine.store(), None).into_iter().find(|row| row.thread_id == "t5").unwrap();
	assert_eq!(t5.unread_count, 0);
	assert!(setup.engine.outbox.waiting(crate::outbox::MAIL_SEEN, "e5").unwrap().is_some());
	// A message no longer here: nothing happens.
	setup.engine.handle(crate::new_mail::command("gone", crate::new_mail::Answer::Archive).unwrap());
	run_until_idle(&mut setup.engine);
	assert_eq!(server_folder(&setup, "e1").as_deref(), Some("m1~archive"));
	assert_eq!(server_folder(&setup, "e2").as_deref(), Some("m1~archive"));
}

/// A cache from a build that told no new mail: what is in it counts as told at the first start of this one.
#[test]
fn an_older_cache_tells_nothing_it_already_holds() {
	let mut setup = synced("live-older-cache", standard_mail());
	setup.engine.store().conn.execute("DELETE FROM sync_state WHERE name = ?1", [NEW_MAIL_AFTER]).unwrap();
	restart(&mut setup);
	assert_eq!(setup.engine.store().sync_value(NEW_MAIL_AFTER).unwrap().as_deref(), Some("2000"));
}

/// Pages of the change log after a sleep, 450 new messages (ids in the order they came, as the log's are).
fn new_in_pages(setup: &Setup) {
	let mut kite = setup.kite.lock().unwrap();
	for index in 0..450 {
		kite.add(&format!("n{index:03}"), &format!("tn{index:03}"), "m1~inbox", 10_000 + index, false);
	}
	kite.requests.clear();
}

/// A later page that fails: what the pages before stored is told now, since the next sync goes on from their
/// state and would never see it as new; the rest is told once it comes.
#[test]
fn mail_of_a_page_before_one_that_failed_is_told() {
	let mut setup = synced("live-page-failed", standard_mail());
	new_in_pages(&setup);
	{
		let mut kite = setup.kite.lock().unwrap();
		kite.fail_from = 1;
		kite.fail_id = Some(("c", "serverFail"));
	}
	setup.engine.handle(SyncCommand::MailChanged);
	assert!(setup.engine.step().is_err());
	let first = told(&setup);
	assert_eq!(first.len(), 1);
	assert_eq!(first[0].len(), 200, "the first page");
	assert_eq!(setup.engine.store().message_count().unwrap(), 5 + 200);
	{
		let mut kite = setup.kite.lock().unwrap();
		kite.fail_id = None;
	}
	setup.events.lock().unwrap().clear();
	setup.engine.sync_at = Instant::now();
	run_until_idle(&mut setup.engine);
	let rest = told(&setup);
	assert_eq!(rest.len(), 1);
	assert_eq!(rest[0].len(), 250, "the other pages");
	let mut all: Vec<String> = first[0].iter().chain(&rest[0]).cloned().collect();
	all.sort();
	all.dedup();
	assert_eq!(all.len(), 450, "each told once");
}

/// A later page the log cannot continue: the lists are read again, and the mail the pages before stored is told with
/// what that read brings, in one notice.
#[test]
fn mail_of_a_page_before_a_fallback_is_told_with_it() {
	let mut setup = synced("live-page-fallback", standard_mail());
	new_in_pages(&setup);
	{
		let mut kite = setup.kite.lock().unwrap();
		kite.fail_from = 1;
		kite.fail_id = Some(("c", "cannotCalculateChanges"));
	}
	setup.engine.handle(SyncCommand::MailChanged);
	setup.engine.step().unwrap();
	let told = told(&setup);
	assert_eq!(told.len(), 1, "one notice");
	assert!(told[0].contains(&"n000".to_string()), "the first page's oldest");
	assert!(told[0].contains(&"n449".to_string()), "the newest, from the lists read again");
	let mut ids = told[0].clone();
	ids.sort();
	ids.dedup();
	assert_eq!(ids.len(), told[0].len(), "none twice");
}

/// After a fallback (a restore's new epoch here), its round of checks of the mail held beyond the window goes on
/// while the change log answers again, polled also while the socket is open: a change made in the gap before the
/// restore, which the log never mentions, is found.
#[test]
fn a_fallback_round_goes_on_while_the_log_answers() {
	let mut kite = Kite::new();
	let held = CHANGE_WINDOW + RECONCILE_BATCH + 50;
	for index in 0..held {
		kite.add(&format!("e{index}"), &format!("t{index}"), "m1~inbox", 10_000 + index as i64, true);
	}
	let mut setup = setup("live-reconcile", kite);
	run_until_idle(&mut setup.engine);
	assert_eq!(setup.engine.store().message_count().unwrap(), held as i64);
	setup.engine.handle(SyncCommand::Live(true));
	run_until_idle(&mut setup.engine);
	let unread = |setup: &Setup| {
		inbox(setup.engine.store(), None).iter().find(|row| row.thread_id == "t5").unwrap().unread_count
	};
	{
		let mut kite = setup.kite.lock().unwrap();
		// Past the first batch, and in no state the app will ask from.
		kite.find("e5").seen = false;
		kite.epoch += 1;
		kite.requests.clear();
	}
	setup.engine.handle(SyncCommand::MailChanged);
	run_until_idle(&mut setup.engine);
	assert_eq!(unread(&setup), 0, "not reached by the first batch");
	assert!(setup.engine.reconciling);

	setup.engine.next_poll = Instant::now();
	setup.engine.tick();
	run_until_idle(&mut setup.engine);
	assert_eq!(unread(&setup), 1, "found by the next batch");
	assert!(!setup.engine.reconciling, "every list checked");

	setup.kite.lock().unwrap().requests.clear();
	setup.engine.next_poll = Instant::now();
	setup.engine.tick();
	run_until_idle(&mut setup.engine);
	let asked = setup.kite.lock().unwrap().requests.iter().filter(|request| !methods(request).is_empty()).count();
	assert_eq!(asked, 0, "live and done: the poll leaves mail alone");
}

/// The note of one action that never reached the outbox stays when another action's change is queued.
#[test]
fn a_queued_change_clears_only_its_own_note() {
	let mut setup = synced("live-own-note", standard_mail());
	let t1 = thread_in(&setup.engine, ListKind::Folder(Folder::Inbox), "t1").unwrap();
	let t5 = thread_in(&setup.engine, ListKind::Folder(Folder::Inbox), "t5").unwrap();
	setup.engine.stop_after_cache = true;
	setup.engine.handle(SyncCommand::Mail {
		conversations: vec![t1],
		action: MailAction::Read(true),
		token: None,
		confirmed: None,
	});
	setup.engine.stop_after_cache = false;
	setup.engine.handle(SyncCommand::Mail {
		conversations: vec![t5],
		action: MailAction::Read(true),
		token: None,
		confirmed: None,
	});
	let mut noted = setup.engine.store().unqueued().unwrap();
	noted.sort();
	assert_eq!(noted, ["e1", "e2"], "t1's, not t5's");
}
