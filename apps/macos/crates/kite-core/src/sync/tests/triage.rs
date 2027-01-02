//! Triage (PLAN.md 2.4 and phase 3): every action made here at once and sent through the outbox, what a sync does
//! while changes wait, undo before and after sending, and what each kind of failure does to a waiting change.

use super::*;
use crate::models::ListKind;
use crate::outbox::{DESTROY_GRACE, MAIL_DESTROY, MAIL_MOVE, MAX_ATTEMPTS, field_value};

/// The standard mail, with Trash, Spam, Drafts and an own folder in the first mailbox, a draft and mail in Trash.
fn triage_mail() -> Kite {
	let mut kite = standard_mail();
	for (id, role) in
		[("m1~trash", Some("trash")), ("m1~junk", Some("junk")), ("m1~drafts", Some("drafts")), ("m1~f~f1", None)]
	{
		kite.folders.push((id.into(), Some("m1".into()), role.map(String::from)));
	}
	kite.add("e6", "t6", "m1~trash", 1_100, true);
	kite.add("e7", "t7", "m1~drafts", 1_300, true);
	kite
}

fn triage_setup(name: &str) -> Setup {
	let mut setup = setup(name, triage_mail());
	run_until_idle(&mut setup.engine);
	setup.kite.lock().unwrap().requests.clear();
	setup.events.lock().unwrap().clear();
	setup
}

/// The key of the conversation of a thread in a list.
fn conversation(engine: &Engine, list: ListKind, thread: &str) -> Option<i64> {
	let store = engine.store();
	let keys = store.conversation_ids(&ListScope { list, mailbox_key: None }).unwrap();
	store.conversations(&keys).unwrap().into_iter().find(|row| row.thread_id == thread).map(|row| row.key)
}

fn in_inbox(engine: &Engine, thread: &str) -> Option<i64> {
	conversation(engine, ListKind::Folder(Folder::Inbox), thread)
}

/// Makes an action as the view does: a deletion for good confirmed for what the conversation holds now.
fn act(setup: &mut Setup, conversation: i64, action: MailAction, token: &str) {
	let confirmed = (action == MailAction::DeleteForever).then(|| row_messages(&setup.engine, conversation));
	setup.engine.handle(SyncCommand::Mail {
		conversations: vec![conversation],
		action,
		token: Some(token.to_string()),
		confirmed,
	});
}

/// The ids of the messages a conversation row holds (its folder's), as the view reads them to ask.
fn row_messages(engine: &Engine, conversation: i64) -> Vec<String> {
	engine
		.store()
		.conversation_messages(&[conversation], false)
		.unwrap()
		.into_iter()
		.map(|message| message.id)
		.collect()
}

fn server_mailbox(setup: &Setup, id: &str) -> Option<String> {
	setup.kite.lock().unwrap().mail.iter().find(|mail| mail.id == id).map(|mail| mail.mailbox.clone())
}

/// The `Email/set` calls the server got.
fn sets(setup: &Setup) -> Vec<Value> {
	let kite = setup.kite.lock().unwrap();
	kite.requests
		.iter()
		.flat_map(|request| request["methodCalls"].as_array().unwrap().clone())
		.filter(|call| call[0] == "Email/set")
		.map(|call| call[1].clone())
		.collect()
}

fn mail_notices(setup: &Setup) -> Vec<String> {
	setup
		.events
		.lock()
		.unwrap()
		.iter()
		.filter_map(|event| match event {
			SyncEvent::MailNotice(notice) => Some(notice["kind"].as_str().unwrap_or_default().to_string()),
			_ => None,
		})
		.collect()
}

/// `Email/set` answers this instead (everything else is served), until put back with [`serve_sets`].
fn fail_sets(setup: &Setup, failure: impl Fn() -> Result<Response, HttpError> + Send + Sync + 'static) {
	let shared = setup.kite.clone();
	setup.transport.on(Method::Post, API, move |request: &Request| {
		let body: Value = serde_json::from_slice(request.body.as_deref().unwrap()).unwrap();
		if body["methodCalls"][0][0] == "Email/set" {
			shared.lock().unwrap().requests.push(body.clone());
			return failure();
		}
		Ok(answer(200, shared.lock().unwrap().handle(&body)))
	});
}

fn serve_sets(setup: &Setup) {
	let shared = setup.kite.clone();
	setup.transport.on(Method::Post, API, move |request: &Request| {
		let body: Value = serde_json::from_slice(request.body.as_deref().unwrap()).unwrap();
		Ok(answer(200, shared.lock().unwrap().handle(&body)))
	});
}

fn waiting(setup: &Setup) -> Vec<Action> {
	setup.engine.outbox.pending("mail").unwrap()
}

#[test]
fn every_action_is_made_here_at_once_and_sent_in_one_request() {
	let mut setup = triage_setup("triage-all");
	let t1 = in_inbox(&setup.engine, "t1").unwrap();
	let t2 = in_inbox(&setup.engine, "t2").unwrap();
	let t5 = in_inbox(&setup.engine, "t5").unwrap();
	act(&mut setup, t1, MailAction::move_to(Folder::Archived), "archive");
	act(&mut setup, t2, MailAction::Star(true), "star");
	act(&mut setup, t5, MailAction::Read(true), "read");

	// Here at once: t1 left the Inbox for Archive (its Sent message stays), t2 is starred, t5 read.
	assert!(in_inbox(&setup.engine, "t1").is_none());
	assert!(conversation(&setup.engine, ListKind::Folder(Folder::Archived), "t1").is_some());
	assert!(conversation(&setup.engine, ListKind::Folder(Folder::Sent), "t1").is_some());
	assert!(conversation(&setup.engine, ListKind::Starred, "t2").is_some());
	let t5_row = setup.engine.store().conversations(&[t5]).unwrap();
	assert_eq!(t5_row[0].unread_count, 0);
	{
		let events = setup.events.lock().unwrap();
		for token in ["archive", "star", "read"] {
			assert!(events.contains(&SyncEvent::Applied(token.into())), "{token} is announced");
		}
	}
	assert_eq!(waiting(&setup).len(), 4, "two moves, a star and a read mark");
	assert_eq!(setup.engine.status.waiting, 4, "the status counts what waits");
	assert!(sets(&setup).is_empty(), "nothing went out yet");

	run_until_idle(&mut setup.engine);
	let sent = sets(&setup);
	assert_eq!(sent.len(), 1, "one request for every change");
	let update = &sent[0]["update"];
	assert_eq!(update["e1"]["mailboxIds"], json!({ "m1~archive": true }));
	assert_eq!(update["e2"]["mailboxIds"], json!({ "m1~archive": true }));
	assert_eq!(update["e3"]["keywords/$flagged"], true);
	assert_eq!(update["e5"]["keywords/$seen"], true);
	assert!(sent[0].get("destroy").is_none());
	assert_eq!(server_mailbox(&setup, "e1").as_deref(), Some("m1~archive"));
	assert_eq!(server_mailbox(&setup, "e4").as_deref(), Some("m1~sent"), "only the row's folder moves");
	assert!(setup.engine.outbox.is_empty().unwrap());
	assert_eq!(setup.engine.status.waiting, 0);

	// The next sync agrees with what was made here.
	setup.engine.handle(SyncCommand::SyncNow);
	run_until_idle(&mut setup.engine);
	assert!(in_inbox(&setup.engine, "t1").is_none());
	assert!(conversation(&setup.engine, ListKind::Starred, "t2").is_some());

	// Unread, unstar and a move into an own folder and back to the Inbox.
	let t2 = in_inbox(&setup.engine, "t2").unwrap();
	act(&mut setup, t2, MailAction::Read(false), "unread");
	act(&mut setup, t2, MailAction::Star(false), "unstar");
	act(&mut setup, t2, MailAction::Move("m1~f~f1".into()), "file");
	assert_eq!(setup.engine.store().own_folders().unwrap()[0].unread, 1, "the folder's count follows");
	run_until_idle(&mut setup.engine);
	let mail = setup.kite.lock().unwrap().mail.iter().find(|mail| mail.id == "e3").cloned().unwrap();
	assert_eq!((mail.seen, mail.flagged, mail.mailbox.as_str()), (false, false, "m1~f~f1"));
	let filed = conversation(&setup.engine, ListKind::Own("m1~f~f1".into()), "t2").unwrap();
	act(&mut setup, filed, MailAction::move_to(Folder::Inbox), "back");
	run_until_idle(&mut setup.engine);
	assert_eq!(server_mailbox(&setup, "e3").as_deref(), Some("m1~inbox"));
}

#[test]
fn a_sync_keeps_what_waits_and_never_brings_back_what_was_deleted_here() {
	let mut setup = triage_setup("triage-sync");
	fail_sets(&setup, || Err(HttpError::Network("offline".into())));
	let t1 = in_inbox(&setup.engine, "t1").unwrap();
	let t2 = in_inbox(&setup.engine, "t2").unwrap();
	let t6 = conversation(&setup.engine, ListKind::Folder(Folder::Trash), "t6").unwrap();
	act(&mut setup, t1, MailAction::move_to(Folder::Spam), "spam");
	act(&mut setup, t2, MailAction::Star(true), "star");
	act(&mut setup, t6, MailAction::DeleteForever, "forever");
	assert!(conversation(&setup.engine, ListKind::Folder(Folder::Trash), "t6").is_none());

	// The Email/set never leaves (no connection): the changes wait, uncounted and not marked as maybe done.
	setup.engine.outbox.make_due().unwrap();
	assert!(setup.engine.step().is_err());
	for action in waiting(&setup) {
		assert_eq!((action.attempts, action.step.as_deref()), (0, None), "{}", action.kind);
	}

	// A sync while they wait: the server still has t1 in the Inbox, t2 without a star and e6 in Trash.
	{
		let mut kite = setup.kite.lock().unwrap();
		kite.bump("m1");
		kite.add("e9", "t9", "m1~inbox", 3_000, false);
	}
	setup.engine.sync().unwrap();
	assert!(in_inbox(&setup.engine, "t1").is_none(), "the move waits, so the local place wins");
	assert!(conversation(&setup.engine, ListKind::Folder(Folder::Spam), "t1").is_some());
	assert!(conversation(&setup.engine, ListKind::Starred, "t2").is_some(), "the star waits");
	assert!(setup.engine.store().message_state("e6").unwrap().is_none(), "a deletion here is never undone by a sync");
	assert!(in_inbox(&setup.engine, "t9").is_some(), "the rest of the sync applies");
	// A check of the messages by id says the same.
	setup.engine.reconcile(&["e1".into(), "e3".into(), "e6".into()]).unwrap();
	assert!(conversation(&setup.engine, ListKind::Folder(Folder::Spam), "t1").is_some());
	assert!(setup.engine.store().message_state("e6").unwrap().is_none());

	// Back online: everything goes, the deletion once its undo time is over.
	serve_sets(&setup);
	setup.engine.outbox.make_due().unwrap();
	run_until_idle(&mut setup.engine);
	assert_eq!(server_mailbox(&setup, "e1").as_deref(), Some("m1~junk"));
	assert!(server_mailbox(&setup, "e6").is_none(), "deleted for good on the server");
	assert!(setup.engine.outbox.is_empty().unwrap());
}

#[test]
fn changes_wait_in_the_outbox_across_a_restart_and_are_sent_then() {
	let mut setup = triage_setup("triage-restart");
	fail_sets(&setup, || Err(HttpError::Network("offline".into())));
	let t1 = in_inbox(&setup.engine, "t1").unwrap();
	act(&mut setup, t1, MailAction::move_to(Folder::Archived), "archive");
	assert!(setup.engine.step().is_err());

	// The app quits and starts again.
	let config = &setup.engine.config;
	let reopened = EngineConfig {
		server: config.server.clone(),
		session_url: config.session_url.clone(),
		database: config.database.clone(),
		outbox: config.outbox.clone(),
		transport: config.transport.clone(),
		credentials: config.credentials.clone(),
		poll_interval: config.poll_interval,
		offline: false,
		domains: Vec::new(),
	};
	let sink = setup.events.clone();
	setup.engine = Engine::open(reopened, Arc::new(move |event| sink.lock().unwrap().push(event))).unwrap();
	assert_eq!(setup.engine.status.waiting, 2, "the count is there from the start");
	serve_sets(&setup);
	setup.engine.outbox.make_due().unwrap();
	run_until_idle(&mut setup.engine);
	assert_eq!(server_mailbox(&setup, "e1").as_deref(), Some("m1~archive"));
	assert!(in_inbox(&setup.engine, "t1").is_none());
}

/// A refused change is put back by reading its message from the server again: noted in the cache before the change
/// is dropped, so a restart before that read still makes it.
#[test]
fn a_refused_change_is_read_back_even_after_a_restart() {
	let mut setup = triage_setup("triage-refetch-restart");
	setup.kite.lock().unwrap().refuse.push(("e3".into(), "forbidden"));
	let t2 = in_inbox(&setup.engine, "t2").unwrap();
	act(&mut setup, t2, MailAction::Star(true), "star");
	// Up to the refusal, and not the read after it: the app quits there.
	for _ in 0..20 {
		if !setup.engine.refetch.is_empty() {
			break;
		}
		setup.engine.step().unwrap();
	}
	assert!(setup.engine.outbox.is_empty().unwrap(), "given up");
	assert_eq!(setup.engine.store().sync_value("refetch").unwrap().as_deref(), Some(r#"["e3"]"#));
	assert!(conversation(&setup.engine, ListKind::Starred, "t2").is_some(), "still starred here");

	let config = &setup.engine.config;
	let reopened = EngineConfig {
		server: config.server.clone(),
		session_url: config.session_url.clone(),
		database: config.database.clone(),
		outbox: config.outbox.clone(),
		transport: config.transport.clone(),
		credentials: config.credentials.clone(),
		poll_interval: config.poll_interval,
		offline: false,
		domains: Vec::new(),
	};
	let sink = setup.events.clone();
	setup.engine = Engine::open(reopened, Arc::new(move |event| sink.lock().unwrap().push(event))).unwrap();
	assert_eq!(setup.engine.refetch, ["e3"]);
	run_until_idle(&mut setup.engine);
	assert!(conversation(&setup.engine, ListKind::Starred, "t2").is_none(), "the server's state again");
	assert_eq!(setup.engine.store().sync_value("refetch").unwrap().as_deref(), Some("[]"));
}

#[test]
fn undo_drops_what_has_not_gone_out_and_sends_the_opposite_of_what_has() {
	let mut setup = triage_setup("triage-undo");

	// Not gone out yet: dropped, and back here; nothing is ever sent.
	let t1 = in_inbox(&setup.engine, "t1").unwrap();
	act(&mut setup, t1, MailAction::move_to(Folder::Archived), "a");
	setup.engine.handle(SyncCommand::Undo("a".into()));
	assert!(setup.engine.outbox.is_empty().unwrap(), "the move and its undo cancel out");
	assert!(in_inbox(&setup.engine, "t1").is_some());
	run_until_idle(&mut setup.engine);
	assert!(sets(&setup).is_empty());

	// Read then unread cancel out too, as do a star and taking it off.
	let t1 = in_inbox(&setup.engine, "t1").unwrap();
	act(&mut setup, t1, MailAction::Read(true), "r");
	act(&mut setup, t1, MailAction::Read(false), "u");
	act(&mut setup, t1, MailAction::Star(true), "s");
	act(&mut setup, t1, MailAction::Star(false), "n");
	assert!(setup.engine.outbox.is_empty().unwrap());

	// Gone out: the opposite is sent.
	act(&mut setup, t1, MailAction::move_to(Folder::Archived), "b");
	run_until_idle(&mut setup.engine);
	assert_eq!(server_mailbox(&setup, "e1").as_deref(), Some("m1~archive"));
	setup.engine.handle(SyncCommand::Undo("b".into()));
	assert!(in_inbox(&setup.engine, "t1").is_some(), "back at once");
	run_until_idle(&mut setup.engine);
	assert_eq!(server_mailbox(&setup, "e1").as_deref(), Some("m1~inbox"));
	assert_eq!(server_mailbox(&setup, "e2").as_deref(), Some("m1~inbox"));

	// Sent, but the answer was lost: it may have been done, so undo never just drops it.
	let t2 = in_inbox(&setup.engine, "t2").unwrap();
	act(&mut setup, t2, MailAction::move_to(Folder::Trash), "c");
	fail_sets(&setup, || Err(HttpError::Dropped("reset".into())));
	assert!(setup.engine.step().is_err());
	let action = setup.engine.outbox.waiting(MAIL_MOVE, "e3").unwrap().unwrap();
	assert_eq!((action.step.as_deref(), action.attempts), (Some(crate::outbox::SENT), 0));
	setup.engine.handle(SyncCommand::Undo("c".into()));
	let action = setup.engine.outbox.waiting(MAIL_MOVE, "e3").unwrap().expect("still sent, with the way back");
	assert_eq!(field_value(&action.payload), "m1~inbox");
	serve_sets(&setup);
	setup.engine.outbox.make_due().unwrap();
	run_until_idle(&mut setup.engine);
	assert_eq!(server_mailbox(&setup, "e3").as_deref(), Some("m1~inbox"));

	// Changed again since (the server moved it on): left as it is, and the person is told.
	let t2 = in_inbox(&setup.engine, "t2").unwrap();
	act(&mut setup, t2, MailAction::move_to(Folder::Archived), "d");
	run_until_idle(&mut setup.engine);
	{
		let mut kite = setup.kite.lock().unwrap();
		kite.find("e3").mailbox = "m1~f~f1".into();
		kite.bump("m1");
	}
	setup.engine.handle(SyncCommand::SyncNow);
	run_until_idle(&mut setup.engine);
	setup.kite.lock().unwrap().requests.clear();
	setup.engine.handle(SyncCommand::Undo("d".into()));
	run_until_idle(&mut setup.engine);
	assert!(sets(&setup).is_empty());
	assert_eq!(server_mailbox(&setup, "e3").as_deref(), Some("m1~f~f1"));
	assert_eq!(mail_notices(&setup).last().map(String::as_str), Some("changed_since"));

	// An unknown token (the engine restarted, or used up): whether it went out is not known, so it is not said.
	setup.engine.handle(SyncCommand::Undo("d".into()));
	assert_eq!(mail_notices(&setup).last().map(String::as_str), Some("no_longer"));
	assert_eq!(mail_notice("no_longer", "")["text"], "This can no longer be undone");
}

/// The time to ask for a body again may pass while its mail is deleted here, which forgets it.
#[test]
fn a_mail_brought_back_by_undo_still_gets_its_body() {
	let mut setup = refusing_in("triage-undo-body", "e6", triage_mail());
	run_until_idle(&mut setup.engine);
	let t6 = conversation(&setup.engine, ListKind::Folder(Folder::Trash), "t6").unwrap();
	act(&mut setup, t6, MailAction::DeleteForever, "x");
	setup.engine.stand_ins_at = Some((Instant::now(), 0));
	setup.engine.bodies_later_at = Some(Instant::now());
	run_until_idle(&mut setup.engine);
	assert_eq!((setup.engine.stand_ins_at, setup.engine.bodies_later_at), (None, None));

	setup.engine.handle(SyncCommand::Undo("x".into()));
	run_until_idle(&mut setup.engine);
	assert!(setup.engine.stand_ins_at.is_some_and(|(at, step)| step == 0 && at > Instant::now()));
	assert!(setup.engine.bodies_later_at.is_some());
}

#[test]
fn a_deletion_for_good_waits_for_its_undo_and_comes_back_whole() {
	let mut setup = triage_setup("triage-forever");
	let t6 = conversation(&setup.engine, ListKind::Folder(Folder::Trash), "t6").unwrap();
	let before = setup.engine.store().thread(t6).unwrap();
	act(&mut setup, t6, MailAction::DeleteForever, "x");
	assert!(conversation(&setup.engine, ListKind::Folder(Folder::Trash), "t6").is_none());
	// It waits its undo time: nothing goes before.
	run_until_idle(&mut setup.engine);
	assert!(sets(&setup).is_empty());
	let held = setup.engine.outbox.waiting(MAIL_DESTROY, "e6").unwrap().unwrap();
	assert!(setup.engine.outbox.ready("mail", super::now()).unwrap().is_empty());
	assert_eq!(setup.engine.outbox.ready("mail", super::now() + DESTROY_GRACE).unwrap(), vec![held]);

	setup.engine.handle(SyncCommand::Undo("x".into()));
	let t6 = conversation(&setup.engine, ListKind::Folder(Folder::Trash), "t6").expect("back in Trash");
	let after = setup.engine.store().thread(t6).unwrap();
	assert_eq!(after.len(), before.len());
	assert_eq!(after[0].html, before[0].html, "with its body");
	assert!(setup.engine.outbox.is_empty().unwrap());

	// Once it went out, it cannot come back.
	act(&mut setup, t6, MailAction::DeleteForever, "y");
	setup.engine.outbox.make_due().unwrap();
	run_until_idle(&mut setup.engine);
	assert_eq!(sets(&setup)[0]["destroy"], json!(["e6"]));
	assert!(server_mailbox(&setup, "e6").is_none());
	setup.engine.handle(SyncCommand::Undo("y".into()));
	assert_eq!(mail_notices(&setup).last().map(String::as_str), Some("no_undo"));
	assert!(setup.engine.store().message_state("e6").unwrap().is_none());

	// Outside Trash, Spam and Drafts it deletes nothing (the view moves to Trash there).
	let t2 = in_inbox(&setup.engine, "t2").unwrap();
	act(&mut setup, t2, MailAction::DeleteForever, "z");
	assert!(in_inbox(&setup.engine, "t2").is_some());
	assert!(setup.engine.outbox.is_empty().unwrap());

	// A draft is deleted, never moved.
	let t7 = conversation(&setup.engine, ListKind::Folder(Folder::Drafts), "t7").unwrap();
	act(&mut setup, t7, MailAction::move_to(Folder::Archived), "draft-move");
	assert_eq!(mail_notices(&setup).last().map(String::as_str), Some("drafts"));
	assert!(setup.engine.outbox.is_empty().unwrap());
	act(&mut setup, t7, MailAction::DeleteForever, "draft-delete");
	setup.engine.outbox.make_due().unwrap();
	run_until_idle(&mut setup.engine);
	assert_eq!(sets(&setup).last().unwrap()["destroy"], json!(["e7"]));
	assert!(server_mailbox(&setup, "e7").is_none(), "a destroyed draft is gone, as the server deletes drafts");
	assert!(setup.engine.store().message_state("e7").unwrap().is_none());
}

/// Kite's server deletes only from Trash and Drafts and moves anything else, Spam too, to Trash
/// (`email-destroy.ts`): a deletion for good in Spam moves to Trash first, then deletes from there.
#[test]
fn a_deletion_for_good_in_spam_goes_through_trash_as_the_server_wants() {
	let mut setup = triage_setup("triage-forever-spam");
	{
		let mut kite = setup.kite.lock().unwrap();
		kite.add("e8", "t8", "m1~junk", 1_400, true);
		kite.add("e9", "t9", "m1~junk", 1_500, true);
		kite.bump("m1");
	}
	setup.engine.handle(SyncCommand::SyncNow);
	run_until_idle(&mut setup.engine);
	setup.kite.lock().unwrap().requests.clear();
	let spam = |setup: &Setup, thread| conversation(&setup.engine, ListKind::Folder(Folder::Spam), thread);

	// Undone before anything went out: back in Spam, nothing left to send.
	let t8 = spam(&setup, "t8").unwrap();
	let mailbox_key = setup.engine.store().conversations(&[t8]).unwrap()[0].mailbox_key;
	act(&mut setup, t8, MailAction::DeleteForever, "x");
	assert!(spam(&setup, "t8").is_none());
	assert_eq!(
		field_value(&setup.engine.outbox.waiting(MAIL_MOVE, "e8").unwrap().unwrap().payload),
		&json!("m1~trash")
	);
	setup.engine.handle(SyncCommand::Undo("x".into()));
	// Restored, it may be listed under a new key.
	let t8 = spam(&setup, "t8").expect("back in Spam");
	// What the list follows its selection by.
	assert_eq!(setup.engine.store().conversation_key(mailbox_key, "t8", "spam").unwrap(), Some(t8));
	assert!(setup.engine.outbox.is_empty().unwrap(), "the move to Trash is cancelled with the deletion");

	// Undone after the move went out but before the deletion: moved back to Spam on the server.
	act(&mut setup, t8, MailAction::DeleteForever, "y");
	run_until_idle(&mut setup.engine);
	assert_eq!(sets(&setup)[0]["update"]["e8"]["mailboxIds"], json!({ "m1~trash": true }));
	assert!(sets(&setup)[0].get("destroy").is_none(), "the deletion waits its undo time");
	setup.engine.handle(SyncCommand::Undo("y".into()));
	run_until_idle(&mut setup.engine);
	assert_eq!(server_mailbox(&setup, "e8").as_deref(), Some("m1~junk"));
	assert!(spam(&setup, "t8").is_some());
	assert!(setup.engine.outbox.is_empty().unwrap());

	// Left alone: moved to Trash, then deleted from there, so it is gone on the server.
	setup.kite.lock().unwrap().requests.clear();
	let t9 = spam(&setup, "t9").unwrap();
	act(&mut setup, t9, MailAction::DeleteForever, "z");
	run_until_idle(&mut setup.engine);
	setup.engine.outbox.make_due().unwrap();
	run_until_idle(&mut setup.engine);
	let sent = sets(&setup);
	assert_eq!(sent[0]["update"]["e9"]["mailboxIds"], json!({ "m1~trash": true }));
	assert_eq!(sent.last().unwrap()["destroy"], json!(["e9"]));
	assert!(server_mailbox(&setup, "e9").is_none(), "gone, not left in Trash");
	assert!(setup.engine.outbox.is_empty().unwrap());
}

#[test]
fn a_change_the_server_refuses_is_put_back_and_said() {
	let mut setup = triage_setup("triage-refused");
	setup.kite.lock().unwrap().refuse.push(("e3".into(), "forbidden"));
	let t2 = in_inbox(&setup.engine, "t2").unwrap();
	act(&mut setup, t2, MailAction::Star(true), "star");
	assert!(conversation(&setup.engine, ListKind::Starred, "t2").is_some());
	run_until_idle(&mut setup.engine);
	assert!(setup.engine.outbox.is_empty().unwrap(), "given up at once");
	assert!(conversation(&setup.engine, ListKind::Starred, "t2").is_none(), "the server's state is read again");
	assert_eq!(mail_notices(&setup), ["refused"]);

	// A folder of another mailbox: refused here, before anything is queued.
	let t5 = in_inbox(&setup.engine, "t5").unwrap();
	act(&mut setup, t5, MailAction::Move("m1~f~f1".into()), "elsewhere");
	assert_eq!(mail_notices(&setup).last().map(String::as_str), Some("no_folder"));
	assert!(setup.engine.outbox.is_empty().unwrap());
	assert!(in_inbox(&setup.engine, "t5").is_some());

	// Any other refusal of the message counts and backs off on its own, then is given up the same way.
	setup.kite.lock().unwrap().refuse = vec![("e3".into(), "overQuota")];
	act(&mut setup, t2, MailAction::move_to(Folder::Archived), "archive");
	for attempt in 1..MAX_ATTEMPTS {
		setup.engine.outbox.make_due().unwrap();
		run_until_idle(&mut setup.engine);
		assert_eq!(setup.engine.outbox.attempts("e3").unwrap(), attempt);
		assert!(in_inbox(&setup.engine, "t2").is_none(), "still archived here while it is tried");
	}
	setup.engine.outbox.make_due().unwrap();
	run_until_idle(&mut setup.engine);
	assert!(setup.engine.outbox.is_empty().unwrap());
	assert!(in_inbox(&setup.engine, "t2").is_some(), "back where the server has it");
	assert_eq!(mail_notices(&setup).last().map(String::as_str), Some("refused"));

	// A refused deletion for good brings the message back from the server.
	setup.kite.lock().unwrap().refuse = vec![("e6".into(), "forbidden")];
	let t6 = conversation(&setup.engine, ListKind::Folder(Folder::Trash), "t6").unwrap();
	act(&mut setup, t6, MailAction::DeleteForever, "forever");
	setup.engine.outbox.make_due().unwrap();
	run_until_idle(&mut setup.engine);
	assert!(conversation(&setup.engine, ListKind::Folder(Folder::Trash), "t6").is_some());
}

#[test]
fn each_kind_of_failure_does_what_it_should_to_a_waiting_change() {
	let mut setup = triage_setup("triage-failures");
	let t1 = in_inbox(&setup.engine, "t1").unwrap();
	act(&mut setup, t1, MailAction::move_to(Folder::Archived), "a");
	let first = |setup: &Setup| setup.engine.outbox.waiting(MAIL_MOVE, "e1").unwrap().unwrap();

	// Refused as a whole (403, 404, 409, 412): counted, since the same request would be refused again; never
	// maybe done.
	for status in [403, 404, 409, 412] {
		fail_sets(&setup, move || Ok(Response { status, headers: Vec::new(), body: b"{}".to_vec() }));
		setup.engine.outbox.make_due().unwrap();
		assert!(setup.engine.step().unwrap());
		assert_eq!(first(&setup).step, None, "{status}");
	}
	assert_eq!(first(&setup).attempts, 4);
	// Too many requests: waits, uncounted.
	fail_sets(&setup, || Ok(Response { status: 429, headers: Vec::new(), body: Vec::new() }));
	setup.engine.outbox.make_due().unwrap();
	setup.engine.step().unwrap();
	assert_eq!(first(&setup).attempts, 4);
	assert!(setup.engine.outbox.ready("mail", super::now()).unwrap().is_empty(), "it waits");
	// The pause is the engine's: a change replaced meanwhile (due again at once) still waits it out.
	setup.engine.outbox.make_due().unwrap();
	let asked = sets(&setup).len();
	setup.engine.step().unwrap();
	assert_eq!(sets(&setup).len(), asked, "nothing sent during the pause");
	setup.engine.mail_pause_until = 0;

	// No connection, a failed lookup, a refused certificate: never left, uncounted, not maybe done.
	for error in [HttpError::Network("refused".into()), HttpError::Tls("expired".into())] {
		let shown = error.to_string();
		fail_sets(&setup, move || Err(error.clone()));
		setup.engine.outbox.make_due().unwrap();
		assert!(setup.engine.step().is_err(), "{shown}");
		assert_eq!((first(&setup).step.as_deref(), first(&setup).attempts), (None, 4), "{shown}");
	}
	// A server error (5xx) waits uncounted too: an outage must not use the changes up. It may have been done.
	fail_sets(&setup, || Ok(Response { status: 503, headers: Vec::new(), body: Vec::new() }));
	setup.engine.outbox.make_due().unwrap();
	assert!(setup.engine.step().is_err());
	assert_eq!((first(&setup).step.as_deref(), first(&setup).attempts), (Some(crate::outbox::SENT), 4));
	// Sent and no answer in time: the same.
	fail_sets(&setup, || Err(HttpError::Timeout("slow".into())));
	setup.engine.outbox.make_due().unwrap();
	assert!(setup.engine.step().is_err());
	assert_eq!(first(&setup).attempts, 4);

	// A method error for the whole call: a server failure waits; a refusal counts.
	serve_sets(&setup);
	setup.kite.lock().unwrap().fail = Some(("Email/set", "serverFail"));
	setup.engine.outbox.make_due().unwrap();
	setup.engine.step().unwrap();
	assert_eq!(first(&setup).attempts, 4);
	setup.kite.lock().unwrap().fail = Some(("Email/set", "invalidArguments"));
	setup.engine.outbox.make_due().unwrap();
	setup.engine.step().unwrap();
	assert_eq!(first(&setup).attempts, 5);

	// Then it goes.
	setup.kite.lock().unwrap().fail = None;
	setup.engine.outbox.make_due().unwrap();
	run_until_idle(&mut setup.engine);
	assert_eq!(server_mailbox(&setup, "e1").as_deref(), Some("m1~archive"));
	assert!(mail_notices(&setup).is_empty(), "nothing was given up");
}

#[test]
fn a_message_deleted_on_the_server_drops_its_changes_without_a_word() {
	let mut setup = triage_setup("triage-gone");
	let t2 = in_inbox(&setup.engine, "t2").unwrap();
	act(&mut setup, t2, MailAction::Star(true), "star");
	// Deleted on the server before the star went out.
	setup.kite.lock().unwrap().mail.retain(|mail| mail.id != "e3");
	run_until_idle(&mut setup.engine);
	assert!(setup.engine.outbox.is_empty().unwrap());
	assert!(setup.engine.store().message_state("e3").unwrap().is_none(), "gone here too");
	assert!(mail_notices(&setup).is_empty());

	// Deleted on the server while a change waits offline: the sync takes the change away with it.
	fail_sets(&setup, || Err(HttpError::Network("offline".into())));
	let t1 = in_inbox(&setup.engine, "t1").unwrap();
	act(&mut setup, t1, MailAction::move_to(Folder::Archived), "archive");
	{
		let mut kite = setup.kite.lock().unwrap();
		kite.mail.retain(|mail| mail.id != "e1");
		kite.bump("m1");
	}
	setup.engine.reconcile(&["e1".into(), "e2".into()]).unwrap();
	let left: Vec<String> = waiting(&setup).into_iter().map(|action| action.entity_id).collect();
	assert_eq!(left, ["e2"], "only the deleted message's change goes");
	assert_eq!(setup.engine.status.waiting, 1, "the status no longer counts the change that went with it");
	assert!(setup.engine.store().message_state("e1").unwrap().is_none());
	assert!(mail_notices(&setup).is_empty());
}

#[test]
fn a_sign_in_that_may_only_read_changes_nothing() {
	let mut setup = setup("triage-read-only", triage_mail());
	setup.engine.config.credentials = Arc::new(Without(&[crate::oauth::ORGANIZE_SCOPE]));
	run_until_idle(&mut setup.engine);
	let t1 = in_inbox(&setup.engine, "t1").unwrap();
	act(&mut setup, t1, MailAction::move_to(Folder::Archived), "archive");
	assert!(in_inbox(&setup.engine, "t1").is_some());
	assert!(setup.engine.outbox.is_empty().unwrap());
	assert_eq!(mail_notices(&setup), ["read_only"]);
	assert!(setup.events.lock().unwrap().contains(&SyncEvent::Applied("archive".into())), "the view hears back");
	assert!(setup.engine.status.read_only, "the view is told, so it offers no action");
}

#[test]
fn the_status_says_whether_this_sign_in_may_change_mail() {
	let mut setup = triage_setup("triage-may-change");
	assert!(!setup.engine.status.read_only);

	// A read-only session (the account's own setting), with the scope.
	let mut read_only = super::setup("triage-session-read-only", triage_mail());
	read_only.transport.on(Method::Get, "https://kite.example/jmap/session", |_| {
		let mut document = session();
		document["accounts"]["u1"]["isReadOnly"] = json!(true);
		Ok(answer(200, document))
	});
	run_until_idle(&mut read_only.engine);
	assert!(read_only.engine.status.read_only);

	// The server takes the scope away: the status follows.
	setup.kite.lock().unwrap().fail = Some(("Email/set", "forbidden"));
	let t1 = in_inbox(&setup.engine, "t1").unwrap();
	act(&mut setup, t1, MailAction::Star(true), "star");
	run_until_idle(&mut setup.engine);
	assert!(setup.engine.status.read_only);
	assert!(
		setup.events.lock().unwrap().iter().any(|event| matches!(event, SyncEvent::Status(status) if status.read_only))
	);
}

#[test]
fn the_demo_triages_here_only_and_undo_works_there_too() {
	let dir = std::env::temp_dir().join(format!("kite-sync-triage-demo-{}", std::process::id()));
	let _ = std::fs::remove_dir_all(&dir);
	std::fs::create_dir_all(&dir).unwrap();
	{
		let store = Store::open_cache(&dir.join("mail.sqlite")).unwrap();
		crate::demo::seed(&store, super::now()).unwrap();
	}
	let events = Arc::new(Mutex::new(Vec::new()));
	let sink = events.clone();
	let mut engine = Engine::open(
		EngineConfig {
			server: ORIGIN.into(),
			session_url: format!("{ORIGIN}/jmap/session"),
			database: dir.join("mail.sqlite"),
			outbox: dir.join("outbox.sqlite"),
			transport: Arc::new(FakeTransport::default()),
			credentials: Arc::new(StaticCredentials("at".into())),
			poll_interval: Duration::from_secs(3600),
			offline: true,
			domains: Vec::new(),
		},
		Arc::new(move |event| sink.lock().unwrap().push(event)),
	)
	.unwrap();
	let first = engine.store().conversation_ids(&ListScope::folder(Folder::Inbox, None)).unwrap()[0];
	engine.handle(SyncCommand::Mail {
		conversations: vec![first],
		action: MailAction::move_to(Folder::Trash),
		token: Some("t".into()),
		confirmed: None,
	});
	assert!(!engine.store().conversation_ids(&ListScope::folder(Folder::Inbox, None)).unwrap().contains(&first));
	assert!(engine.outbox.is_empty().unwrap(), "nothing to send without a server");
	let thread = |engine: &Engine, key: i64| engine.store().conversations(&[key]).unwrap()[0].thread_id.clone();
	let first_thread = {
		let trash = engine.store().conversation_ids(&ListScope::folder(Folder::Trash, None)).unwrap();
		trash.iter().map(|key| thread(&engine, *key)).collect::<Vec<_>>()
	};
	engine.handle(SyncCommand::Undo("t".into()));
	let back = engine.store().conversation_ids(&ListScope::folder(Folder::Inbox, None)).unwrap()[0];
	assert!(first_thread.contains(&thread(&engine, back)), "the newest is back at the top");
	// Moved to Trash again, then deleted for good: gone here at once, and back (by its messages' ids) after Undo.
	engine.handle(SyncCommand::Mail {
		conversations: vec![back],
		action: MailAction::move_to(Folder::Trash),
		token: Some("t2".into()),
		confirmed: None,
	});
	let trash = engine.store().conversation_ids(&ListScope::folder(Folder::Trash, None)).unwrap();
	let trashed = *trash.first().expect("in Trash");
	let ids: Vec<String> = engine
		.store()
		.conversation_messages(&[trashed], false)
		.unwrap()
		.into_iter()
		.map(|message| message.id)
		.collect();
	assert!(!ids.is_empty());
	let held = |engine: &Engine| ids.iter().filter(|id| engine.store().message_state(id).unwrap().is_some()).count();
	engine.handle(SyncCommand::Mail {
		conversations: vec![trashed],
		action: MailAction::DeleteForever,
		token: Some("f".into()),
		confirmed: Some(ids.clone()),
	});
	assert_eq!(held(&engine), 0, "deleted here at once");
	engine.handle(SyncCommand::Undo("f".into()));
	assert_eq!(held(&engine), ids.len(), "every message back");
	drop(engine);
	let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn a_star_goes_on_the_row_that_offered_it_even_with_a_starred_reply_elsewhere() {
	let mut setup = triage_setup("triage-star-row");
	{
		let mut kite = setup.kite.lock().unwrap();
		kite.find("e4").flagged = true;
		kite.bump("m1");
	}
	setup.engine.handle(SyncCommand::SyncNow);
	run_until_idle(&mut setup.engine);
	let t1 = in_inbox(&setup.engine, "t1").unwrap();
	assert!(!setup.engine.store().conversations(&[t1]).unwrap()[0].starred, "the Inbox row shows no star");

	act(&mut setup, t1, MailAction::Star(true), "s");
	assert!(setup.engine.store().conversations(&[t1]).unwrap()[0].starred, "starred where it was asked");
	let starred = setup.engine.outbox.waiting(crate::outbox::MAIL_FLAGGED, "e2").unwrap().expect("e2 starred");
	assert_eq!(field_value(&starred.payload), &json!(true), "the newest message in the Inbox");
	assert!(setup.engine.outbox.waiting(crate::outbox::MAIL_FLAGGED, "e4").unwrap().is_none());
}

#[test]
fn a_deletion_for_good_that_cannot_all_be_queued_queues_none_and_keeps_the_mail() {
	let mut setup = triage_setup("triage-forever-atomic");
	{
		let mut kite = setup.kite.lock().unwrap();
		kite.add("e10", "t10", "m1~trash", 1_600, true);
		kite.add("e11", "t10", "m1~trash", 1_700, true);
	}
	setup.engine.handle(SyncCommand::SyncNow);
	run_until_idle(&mut setup.engine);
	let t10 = conversation(&setup.engine, ListKind::Folder(Folder::Trash), "t10").unwrap();
	// The second deletion cannot be written: the first must not be left to go out without an Undo.
	setup
		.engine
		.outbox
		.execute_for_test(
			"CREATE TEMP TRIGGER no_second BEFORE INSERT ON action WHEN NEW.entity_id = 'e11'
			 BEGIN SELECT RAISE(ABORT, 'full'); END;",
		)
		.unwrap();
	act(&mut setup, t10, MailAction::DeleteForever, "f");
	setup.engine.outbox.execute_for_test("DROP TRIGGER no_second").unwrap();
	assert!(setup.engine.outbox.waiting(MAIL_DESTROY, "e10").unwrap().is_none(), "none queued");
	assert!(conversation(&setup.engine, ListKind::Folder(Folder::Trash), "t10").is_some(), "kept here");
	setup.engine.outbox.make_due().unwrap();
	run_until_idle(&mut setup.engine);
	assert_eq!(server_mailbox(&setup, "e10").as_deref(), Some("m1~trash"), "never deleted");
}

#[test]
fn a_deletion_for_good_from_spam_goes_when_its_move_to_trash_is_refused() {
	let mut setup = triage_setup("triage-forever-refused");
	{
		let mut kite = setup.kite.lock().unwrap();
		kite.add("e8", "t8", "m1~junk", 1_400, true);
		kite.refuse.push(("e8".into(), "forbidden"));
	}
	setup.engine.handle(SyncCommand::SyncNow);
	run_until_idle(&mut setup.engine);
	setup.kite.lock().unwrap().requests.clear();
	let t8 = conversation(&setup.engine, ListKind::Folder(Folder::Spam), "t8").unwrap();
	act(&mut setup, t8, MailAction::DeleteForever, "x");
	run_until_idle(&mut setup.engine);
	// Without the move, the server would only move it to Trash: the deletion goes with the move.
	assert!(setup.engine.outbox.waiting(MAIL_DESTROY, "e8").unwrap().is_none());
	setup.engine.outbox.make_due().unwrap();
	run_until_idle(&mut setup.engine);
	assert!(sets(&setup).iter().all(|set| set.get("destroy").is_none()), "no deletion sent");
	assert_eq!(server_mailbox(&setup, "e8").as_deref(), Some("m1~junk"));
	assert!(conversation(&setup.engine, ListKind::Folder(Folder::Spam), "t8").is_some(), "read back in Spam");
}

#[test]
fn a_change_is_marked_as_maybe_done_before_its_request_leaves() {
	let mut setup = triage_setup("triage-marked-first");
	let t1 = in_inbox(&setup.engine, "t1").unwrap();
	act(&mut setup, t1, MailAction::move_to(Folder::Archived), "a");
	// The mark cannot be written: then the request must not leave (Undo would take it for never sent).
	setup
		.engine
		.outbox
		.execute_for_test(
			"CREATE TEMP TRIGGER no_step BEFORE UPDATE OF step ON action BEGIN SELECT RAISE(ABORT, 'disk'); END;",
		)
		.unwrap();
	for _ in 0..5 {
		let _ = setup.engine.step();
	}
	assert!(sets(&setup).is_empty(), "nothing went out unmarked");
	setup.engine.outbox.execute_for_test("DROP TRIGGER no_step").unwrap();
	run_until_idle(&mut setup.engine);
	assert_eq!(server_mailbox(&setup, "e1").as_deref(), Some("m1~archive"));
}

#[test]
fn a_change_the_cache_cannot_take_is_never_queued() {
	let mut setup = triage_setup("triage-cache-first");
	let t1 = in_inbox(&setup.engine, "t1").unwrap();
	setup
		.engine
		.store()
		.conn
		.execute_batch(
			"CREATE TEMP TRIGGER no_move BEFORE UPDATE OF folder ON message BEGIN SELECT RAISE(ABORT, 'disk'); END;",
		)
		.unwrap();
	act(&mut setup, t1, MailAction::move_to(Folder::Archived), "a");
	setup.engine.store().conn.execute_batch("DROP TRIGGER no_move").unwrap();
	// Sent, it could not be shown here, and a sync would keep it from being shown later.
	assert!(setup.engine.outbox.is_empty().unwrap(), "nothing queued");
	assert!(in_inbox(&setup.engine, "t1").is_some());

	// Queueing fails: the cache is set back.
	setup
		.engine
		.outbox
		.execute_for_test(
			"CREATE TEMP TRIGGER no_queue BEFORE INSERT ON action BEGIN SELECT RAISE(ABORT, 'full'); END;",
		)
		.unwrap();
	act(&mut setup, t1, MailAction::move_to(Folder::Archived), "b");
	setup.engine.outbox.execute_for_test("DROP TRIGGER no_queue").unwrap();
	assert!(setup.engine.outbox.is_empty().unwrap());
	assert!(in_inbox(&setup.engine, "t1").is_some(), "back in the Inbox");
}

#[test]
fn a_token_known_to_be_read_only_changes_nothing_even_before_it_connects() {
	let mut setup = triage_setup("triage-read-only-early");
	let config = &setup.engine.config;
	let reopened = EngineConfig {
		server: config.server.clone(),
		session_url: config.session_url.clone(),
		database: config.database.clone(),
		outbox: config.outbox.clone(),
		transport: config.transport.clone(),
		credentials: Arc::new(Without(&[crate::oauth::ORGANIZE_SCOPE])),
		poll_interval: config.poll_interval,
		offline: false,
		domains: Vec::new(),
	};
	let sink = setup.events.clone();
	setup.engine = Engine::open(reopened, Arc::new(move |event| sink.lock().unwrap().push(event))).unwrap();
	assert!(setup.engine.status.read_only);
	// A command the cached view sent before the engine connected.
	let t1 = in_inbox(&setup.engine, "t1").unwrap();
	act(&mut setup, t1, MailAction::move_to(Folder::Archived), "a");
	assert!(in_inbox(&setup.engine, "t1").is_some(), "the cache is untouched");
	assert!(setup.engine.outbox.is_empty().unwrap());
	assert_eq!(mail_notices(&setup).last().map(String::as_str), Some("read_only"));
}

#[test]
fn a_star_on_two_rows_of_one_thread_stars_each_row() {
	let mut setup = triage_setup("triage-star-two-rows");
	let inbox_t1 = in_inbox(&setup.engine, "t1").unwrap();
	let sent_t1 = conversation(&setup.engine, ListKind::Folder(Folder::Sent), "t1").unwrap();
	setup.engine.handle(SyncCommand::Mail {
		conversations: vec![inbox_t1, sent_t1],
		action: MailAction::Star(true),
		token: Some("s".into()),
		confirmed: None,
	});
	let rows = setup.engine.store().conversations(&[inbox_t1, sent_t1]).unwrap();
	assert!(rows.iter().all(|row| row.starred), "{rows:?}");
	for id in ["e2", "e4"] {
		assert!(setup.engine.outbox.waiting(crate::outbox::MAIL_FLAGGED, id).unwrap().is_some(), "{id}");
	}
}

#[test]
fn taking_back_a_deletion_from_spam_is_all_or_nothing_and_can_be_tried_again() {
	let mut setup = triage_setup("triage-forever-undo-atomic");
	setup.kite.lock().unwrap().add("e8", "t8", "m1~junk", 1_400, true);
	setup.engine.handle(SyncCommand::SyncNow);
	run_until_idle(&mut setup.engine);
	let t8 = conversation(&setup.engine, ListKind::Folder(Folder::Spam), "t8").unwrap();
	// The engine does not run in between: the move to Trash and the deletion both still wait.
	act(&mut setup, t8, MailAction::DeleteForever, "x");
	setup
		.engine
		.outbox
		.execute_for_test(
			"CREATE TEMP TRIGGER no_move BEFORE UPDATE ON action WHEN NEW.kind = 'mail.move'
			 BEGIN SELECT RAISE(ABORT, 'disk'); END;
			 CREATE TEMP TRIGGER no_move_delete BEFORE DELETE ON action WHEN OLD.kind = 'mail.move'
			 BEGIN SELECT RAISE(ABORT, 'disk'); END;",
		)
		.unwrap();
	setup.engine.handle(SyncCommand::Undo("x".into()));
	// The move could not be taken back: the deletion still waits with it, and the Undo is kept.
	assert!(setup.engine.outbox.waiting(MAIL_DESTROY, "e8").unwrap().is_some(), "not cancelled alone");
	assert!(conversation(&setup.engine, ListKind::Folder(Folder::Spam), "t8").is_none());
	setup.engine.outbox.execute_for_test("DROP TRIGGER no_move; DROP TRIGGER no_move_delete").unwrap();
	setup.engine.handle(SyncCommand::Undo("x".into()));
	assert!(setup.engine.outbox.is_empty().unwrap(), "both taken back");
	assert!(conversation(&setup.engine, ListKind::Folder(Folder::Spam), "t8").is_some(), "back in Spam");
}

#[test]
fn undo_of_a_deletion_that_may_have_gone_says_so() {
	let mut setup = triage_setup("triage-forever-maybe");
	let t6 = conversation(&setup.engine, ListKind::Folder(Folder::Trash), "t6").unwrap();
	act(&mut setup, t6, MailAction::DeleteForever, "x");
	// Sent, and the answer lost: it may have gone through.
	fail_sets(&setup, || Err(HttpError::Timeout("slow".into())));
	setup.engine.outbox.make_due().unwrap();
	let _ = setup.engine.step();
	assert_eq!(
		setup.engine.outbox.waiting(MAIL_DESTROY, "e6").unwrap().unwrap().step.as_deref(),
		Some(crate::outbox::SENT)
	);
	setup.engine.handle(SyncCommand::Undo("x".into()));
	assert_eq!(mail_notices(&setup).last().map(String::as_str), Some("maybe_done"));
	assert!(conversation(&setup.engine, ListKind::Folder(Folder::Trash), "t6").is_none(), "not put back");
}

#[test]
fn an_undo_that_cannot_be_queued_is_set_back_and_kept() {
	let mut setup = triage_setup("triage-undo-kept");
	let t1 = in_inbox(&setup.engine, "t1").unwrap();
	act(&mut setup, t1, MailAction::move_to(Folder::Archived), "a");
	setup
		.engine
		.outbox
		.execute_for_test(
			"CREATE TEMP TRIGGER no_queue BEFORE DELETE ON action BEGIN SELECT RAISE(ABORT, 'disk'); END;
			 CREATE TEMP TRIGGER no_queue_update BEFORE UPDATE ON action BEGIN SELECT RAISE(ABORT, 'disk'); END;",
		)
		.unwrap();
	setup.engine.handle(SyncCommand::Undo("a".into()));
	// Nothing written to the outbox: the cache is set back, the move still waits, and the Undo is kept.
	assert!(in_inbox(&setup.engine, "t1").is_none(), "still archived here, as it is queued");
	assert_eq!(waiting(&setup).len(), 2);
	setup.engine.outbox.execute_for_test("DROP TRIGGER no_queue; DROP TRIGGER no_queue_update").unwrap();
	setup.engine.handle(SyncCommand::Undo("a".into()));
	assert!(setup.engine.outbox.is_empty().unwrap(), "the move and its undo cancel out");
	assert!(in_inbox(&setup.engine, "t1").is_some());
}
