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

/// The hub's `new_message` for each of `ids` ([`SyncCommand::NewMessage`]).
fn announce(setup: &mut Setup, ids: &[&str]) {
	for id in ids {
		setup.engine.handle(SyncCommand::NewMessage(id.to_string()));
	}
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
	announce(&mut setup, &["e9"]);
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

	// The same word again (heard twice, nothing new): nothing more is told, and nothing is read but the log.
	setup.kite.lock().unwrap().requests.clear();
	announce(&mut setup, &["e9"]);
	setup.engine.step().unwrap();
	assert_eq!(told(&setup), [vec!["e9".to_string()]]);
	assert_eq!(setup.kite.lock().unwrap().requests.len(), 1);
	assert!(setup.engine.announced.is_empty());
}

/// Of the announced messages, those still new when they are here are told, in any mailbox and folder the account
/// reads: not one already read, nor one in Spam or Trash. One that is here before its word comes is told too.
#[test]
fn only_announced_mail_still_new_is_told() {
	let mut kite = standard_mail();
	kite.folders.push(("m1~junk".into(), Some("m1".into()), Some("junk".into())));
	let mut setup = synced("live-only-new", kite);
	{
		let mut kite = setup.kite.lock().unwrap();
		kite.add("read", "tr", "m1~inbox", 4_000, true);
		kite.add("spam", "tsp", "m1~junk", 4_100, false);
		kite.add("team", "tt", "m2~inbox", 4_200, false);
		kite.add("filed", "tf", "m1~archive", 4_300, false);
	}
	announce(&mut setup, &["read", "spam", "team", "filed"]);
	run_until_idle(&mut setup.engine);
	assert_eq!(told(&setup), [vec!["filed".to_string(), "team".to_string()]], "newest first");
	assert!(setup.engine.announced.is_empty(), "here: let go, told or not");

	// Stored by a sync before the word came (the hub's watch said the mail changed first).
	setup.kite.lock().unwrap().add("early", "te", "m1~inbox", 4_400, false);
	setup.engine.handle(SyncCommand::MailChanged);
	run_until_idle(&mut setup.engine);
	assert_eq!(told(&setup).len(), 1, "no word yet");
	announce(&mut setup, &["early"]);
	run_until_idle(&mut setup.engine);
	assert_eq!(told(&setup)[1], ["early"]);
}

/// The web tells exactly what the hub announces, and the hub announces no mail the Screener holds or shows as a new
/// sender in the Inbox (its Inbox mode), nor held mail that is approved later. Such mail reaches the app as an
/// ordinary change (the hub's revision watch, a poll, a socket that opens): it is shown and never told.
#[test]
fn mail_the_hub_never_announced_is_never_told() {
	let mut setup = synced("live-unannounced", standard_mail());
	// A new sender in the Screener's Inbox mode: unread in the Inbox, announced by no `new_message`.
	setup.kite.lock().unwrap().add("screened", "ts", "m1~inbox", 3_000, false);
	setup.engine.handle(SyncCommand::MailChanged);
	run_until_idle(&mut setup.engine);
	assert!(inbox_threads(&setup.engine).contains(&"ts".to_string()));
	// Held mail approved: created in the change log at its new place, received long ago or just now.
	{
		let mut kite = setup.kite.lock().unwrap();
		kite.add("approved", "ta", "m2~inbox", 500, false);
		kite.add("approved-new", "tan", "m2~inbox", 3_500, false);
	}
	setup.engine.handle(SyncCommand::Live(true));
	run_until_idle(&mut setup.engine);
	assert!(inbox_threads(&setup.engine).contains(&"tan".to_string()));
	assert!(told(&setup).is_empty(), "{:?}", told(&setup));
}

/// Mail committed out of order (a delivery that took longer, received before mail already told) is told: what is
/// told follows the hub's words, not the times the messages carry.
#[test]
fn mail_announced_out_of_order_is_told() {
	let mut setup = synced("live-out-of-order", standard_mail());
	setup.kite.lock().unwrap().add("later", "tl", "m1~inbox", 5_000, false);
	announce(&mut setup, &["later"]);
	run_until_idle(&mut setup.engine);
	setup.kite.lock().unwrap().add("sooner", "ts", "m1~inbox", 4_000, false);
	announce(&mut setup, &["sooner"]);
	run_until_idle(&mut setup.engine);
	assert_eq!(told(&setup), [vec!["later".to_string()], vec!["sooner".to_string()]]);
}

/// An announced message not here yet waits for a later sync; one this account never gets is forgotten after
/// [`ANNOUNCED_FOR`].
#[test]
fn an_announced_message_waits_for_its_sync_for_a_while() {
	let mut setup = synced("live-waiting", standard_mail());
	announce(&mut setup, &["coming", "never"]);
	run_until_idle(&mut setup.engine);
	assert!(told(&setup).is_empty());
	assert_eq!(setup.engine.announced.len(), 2);
	setup.kite.lock().unwrap().add("coming", "tc", "m1~inbox", 3_000, false);
	setup.engine.handle(SyncCommand::MailChanged);
	run_until_idle(&mut setup.engine);
	assert_eq!(told(&setup), [vec!["coming".to_string()]]);
	assert_eq!(setup.engine.announced.iter().map(|(id, _)| id.as_str()).collect::<Vec<_>>(), ["never"]);
	setup.engine.announced[0].1 = Instant::now() - ANNOUNCED_FOR;
	setup.engine.handle(SyncCommand::MailChanged);
	run_until_idle(&mut setup.engine);
	assert!(setup.engine.announced.is_empty());
}

/// A word while a failure's backoff runs waits for it (the socket's word, a socket that opens); only the person's
/// asking cuts it short.
#[test]
fn a_word_never_cuts_a_backoff_short() {
	let mut setup = synced("live-backoff-word", standard_mail());
	let retry = Instant::now() + Duration::from_secs(40);
	setup.engine.sync_at = retry;
	setup.engine.mail_due = true;
	for word in [
		SyncCommand::MailChanged,
		SyncCommand::NewMessage("e9".into()),
		SyncCommand::Live(true),
		SyncCommand::Live(false),
		SyncCommand::Live(true),
	] {
		setup.engine.handle(word);
		assert_eq!(setup.engine.sync_at, retry);
	}
	assert!(!setup.engine.step().unwrap(), "nothing before the backoff is over");
	setup.engine.handle(SyncCommand::SyncNow);
	assert!(setup.engine.sync_at <= Instant::now());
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
		announce(&mut setup, &["e9"]);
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
	let ids: Vec<String> = (0..450).map(|index| format!("n{index}")).collect();
	announce(&mut setup, &ids.iter().map(String::as_str).collect::<Vec<_>>());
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
	announce(&mut setup, &["e9"]);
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

/// The watermark an earlier build told new mail by is let go at the start.
#[test]
fn an_earlier_builds_watermark_is_let_go() {
	let mut setup = synced("live-older-cache", standard_mail());
	setup.engine.store().set_sync_value("new_mail_after", "2000").unwrap();
	restart(&mut setup);
	assert_eq!(setup.engine.store().sync_value("new_mail_after").unwrap(), None);
}

/// Pages of the change log after a sleep, 450 new messages (ids in the order they came, as the log's are), each
/// announced.
fn new_in_pages(setup: &mut Setup) {
	let ids: Vec<String> = (0..450).map(|index| format!("n{index:03}")).collect();
	{
		let mut kite = setup.kite.lock().unwrap();
		for (index, id) in ids.iter().enumerate() {
			kite.add(id, &format!("t{id}"), "m1~inbox", 10_000 + index as i64, false);
		}
		kite.requests.clear();
	}
	announce(setup, &ids.iter().map(String::as_str).collect::<Vec<_>>());
}

/// A later page that fails: what the pages before stored is told now; the rest is told once it comes.
#[test]
fn mail_of_a_page_before_one_that_failed_is_told() {
	let mut setup = synced("live-page-failed", standard_mail());
	new_in_pages(&mut setup);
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
	new_in_pages(&mut setup);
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

/// A setup whose session offers Kite's capability, so the badge's read gets `kite:unreadEmails`.
fn setup_offering_kite(name: &str, kite: Kite) -> Setup {
	let setup = setup(name, kite);
	setup.transport.on(Method::Get, "https://kite.example/jmap/session", |_| {
		let mut document = session();
		document["capabilities"][crate::jmap::KITE_APP] = json!({ "modules": [] });
		Ok(answer(200, document))
	});
	setup
}

/// Four unread messages in two Inbox conversations, one of them snoozed (the web leaves it out until it comes back).
fn badge_mail() -> Kite {
	let mut kite = standard_mail();
	kite.add("e6", "t1", "m1~inbox", 2_100, false);
	kite.snoozed.insert("e5".into());
	kite
}

/// The Dock badge counts what the web's counts it: unread Inbox messages on the server, snoozed mail left out (not
/// the unread conversations here, nor JMAP's `unreadEmails`); what is done here moves it at once, and while the
/// outbox has not sent it the server's number is read as if it had.
#[test]
fn the_badge_counts_the_webs_unread_inbox_mail() {
	let mut setup = setup_offering_kite("live-badge", badge_mail());
	run_until_idle(&mut setup.engine);
	let store = |setup: &Setup| setup.engine.store().badge_unread().unwrap();
	assert_eq!(store(&setup), 3, "e1, e2 and e6; e5 is snoozed");
	assert_eq!(setup.engine.store().counts().unwrap().unread[&(None, Folder::Inbox)], 2, "two conversations");
	let read = setup.kite.lock().unwrap().badge_requests[0].clone();
	assert!(read["using"].as_array().unwrap().contains(&json!(crate::jmap::KITE_APP)));
	assert!(
		setup.kite.lock().unwrap().requests.iter().all(|request| request["using"].as_array().unwrap().len() == 2),
		"only the badge's read names Kite's capability: the mail requests never see Screener mail"
	);

	// Read here, not sent yet: the badge drops at once, and a sync meanwhile counts the change as done.
	setup.engine.mail_pause_until = now() + 1_000;
	let t1 = thread_in(&setup.engine, ListKind::Folder(Folder::Inbox), "t1").unwrap();
	setup.engine.handle(SyncCommand::Mail {
		conversations: vec![t1],
		action: MailAction::Read(true),
		token: None,
		confirmed: None,
	});
	assert_eq!(store(&setup), 0);
	setup.kite.lock().unwrap().add("e7", "t7", "m2~inbox", 3_000, false);
	setup.engine.handle(SyncCommand::MailChanged);
	run_until_idle(&mut setup.engine);
	assert_eq!(store(&setup), 1, "the server's 4 less the 3 read here");
	setup.engine.mail_pause_until = 0;
	setup.engine.outbox.make_due().unwrap();
	run_until_idle(&mut setup.engine);
	setup.engine.handle(SyncCommand::MailChanged);
	run_until_idle(&mut setup.engine);
	assert_eq!(store(&setup), 1, "sent: the server has it");
	assert!(setup.kite.lock().unwrap().mail.iter().filter(|mail| mail.thread == "t1").all(|mail| mail.seen));

	// A snooze that runs out changes nothing the log reports: the badge catches up at its own, slow, refresh.
	setup.engine.handle(SyncCommand::Live(true));
	run_until_idle(&mut setup.engine);
	setup.kite.lock().unwrap().snoozed.clear();
	let poll = |setup: &mut Setup| {
		setup.engine.next_poll = Instant::now();
		setup.engine.tick();
		run_until_idle(&mut setup.engine);
	};
	let reads = setup.kite.lock().unwrap().badge_requests.len();
	poll(&mut setup);
	assert_eq!(setup.kite.lock().unwrap().badge_requests.len(), reads, "not at every poll");
	assert_eq!(store(&setup), 1);
	setup.engine.badge_at = Instant::now();
	poll(&mut setup);
	assert_eq!(store(&setup), 2, "e5 is back");
	assert!(setup.engine.badge_at > Instant::now() + BADGE_REFRESH - Duration::from_secs(60), "the next in a while");
}

/// The badge's read counts every message on the server, so it is asked only once mail changed (a sync that moves the
/// mail state), whether the socket is open or mail is polled, and otherwise every [`BADGE_REFRESH`].
#[test]
fn the_badge_is_read_once_mail_changed_not_at_every_poll() {
	let mut setup = setup_offering_kite("live-badge-polls", badge_mail());
	run_until_idle(&mut setup.engine);
	let reads = |setup: &Setup| setup.kite.lock().unwrap().badge_requests.len();
	assert_eq!(reads(&setup), 1, "after the first sync");
	let poll = |setup: &mut Setup| {
		setup.engine.next_poll = Instant::now();
		setup.engine.tick();
		run_until_idle(&mut setup.engine);
	};
	// The socket closed: mail is polled, and a poll that finds nothing new reads no badge.
	poll(&mut setup);
	poll(&mut setup);
	assert_eq!(reads(&setup), 1);
	assert!(setup.kite.lock().unwrap().requests.len() > 2, "mail was polled");
	setup.kite.lock().unwrap().add("e7", "t7", "m1~inbox", 3_000, false);
	poll(&mut setup);
	assert_eq!(reads(&setup), 2, "the poll brought mail");
	assert_eq!(setup.engine.store().badge_unread().unwrap(), 4);
	// The socket open: its word brings mail, and the badge with it; a quiet poll asks nothing.
	setup.engine.handle(SyncCommand::Live(true));
	run_until_idle(&mut setup.engine);
	poll(&mut setup);
	assert_eq!(reads(&setup), 2);
	setup.kite.lock().unwrap().add("e8", "t8", "m1~inbox", 3_100, false);
	setup.engine.handle(SyncCommand::MailChanged);
	run_until_idle(&mut setup.engine);
	assert_eq!(reads(&setup), 3);
	assert_eq!(setup.engine.store().badge_unread().unwrap(), 5);
	// A word that finds nothing new reads no badge either.
	setup.engine.handle(SyncCommand::MailChanged);
	run_until_idle(&mut setup.engine);
	assert_eq!(reads(&setup), 3);
}

/// A badge that cannot be read keeps the number it had and never holds mail's sync up: mail is stored and the sync
/// counts as done, and the badge is asked again at the next poll.
#[test]
fn a_badge_that_cannot_be_read_keeps_its_number_and_mail_goes_on() {
	let mut setup = setup_offering_kite("live-badge-fails", badge_mail());
	run_until_idle(&mut setup.engine);
	setup.engine.handle(SyncCommand::Live(true));
	run_until_idle(&mut setup.engine);
	assert_eq!(setup.engine.store().badge_unread().unwrap(), 3);
	{
		let mut kite = setup.kite.lock().unwrap();
		kite.badge_fails = true;
		kite.add("e7", "t7", "m1~inbox", 3_000, false);
	}
	setup.engine.store().set_sync_value("last_synced", "1").unwrap();
	setup.engine.handle(SyncCommand::MailChanged);
	run_until_idle(&mut setup.engine);
	assert!(setup.engine.store().message_state("e7").unwrap().is_some(), "mail synced");
	assert_ne!(setup.engine.store().sync_value("last_synced").unwrap().as_deref(), Some("1"), "and counts as done");
	assert_eq!(setup.engine.store().badge_unread().unwrap(), 3, "the last number");
	setup.kite.lock().unwrap().badge_fails = false;
	setup.engine.next_poll = Instant::now();
	setup.engine.tick();
	run_until_idle(&mut setup.engine);
	assert_eq!(setup.engine.store().badge_unread().unwrap(), 4, "asked again at the poll");
}

/// A snoozed message read or moved here: the server never counted it, so the outbox's part leaves it out too (the
/// same request reads its `kite:snoozedUntil`).
#[test]
fn a_snoozed_message_changed_here_is_not_taken_off_the_badge() {
	let mut setup = setup_offering_kite("live-badge-snoozed", badge_mail());
	run_until_idle(&mut setup.engine);
	assert_eq!(setup.engine.store().badge_unread().unwrap(), 3);
	setup.engine.mail_pause_until = now() + 1_000;
	let t5 = thread_in(&setup.engine, ListKind::Folder(Folder::Inbox), "t5").unwrap();
	setup.engine.handle(SyncCommand::Mail {
		conversations: vec![t5],
		action: MailAction::Read(true),
		token: None,
		confirmed: None,
	});
	setup.kite.lock().unwrap().add("e7", "t7", "m1~inbox", 3_000, false);
	setup.engine.handle(SyncCommand::MailChanged);
	run_until_idle(&mut setup.engine);
	assert_eq!(setup.engine.store().badge_unread().unwrap(), 4, "e1, e2, e6 and e7: e5 was never in it");
	let read = setup.kite.lock().unwrap().badge_requests.last().unwrap().clone();
	assert_eq!(read["methodCalls"][1][1]["ids"], json!(["e5"]), "{read}");
}

/// A server before `kite:unreadEmails` (no capability, or one that does not answer it): JMAP's count, snoozed mail
/// in.
#[test]
fn the_badge_takes_jmaps_count_from_a_server_before_kites() {
	let mut setup = setup("live-badge-plain", badge_mail());
	run_until_idle(&mut setup.engine);
	assert_eq!(setup.engine.store().badge_unread().unwrap(), 4);
	let read = setup.kite.lock().unwrap().badge_requests[0].clone();
	assert!(!read["using"].as_array().unwrap().contains(&json!(crate::jmap::KITE_APP)));
}
