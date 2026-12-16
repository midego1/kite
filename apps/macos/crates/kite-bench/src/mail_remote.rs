//! The new-mail budget (PLAN.md 4.1 and 5.4, ≤ 2 s from delivery to the message on screen), headless: the hub's
//! `new_message` word handed to the sync engine (`realtime::commands_for`, as the socket thread does), which reads the
//! change log (`Email/changes` with the new message in the same request) from a server in this process, writes it to
//! a copy of the seeded 100,000-message cache and tells it as new mail; then the Inbox read as the list reads it when
//! told (the counts, the list's keys, the first screen of rows). The network is in-process, so a real link's time is
//! not in it; what is measured is the app's own part of the path.
//!
//! The engine writes the mailboxes, the account and its states as a real sync does, so it runs on a copy of the
//! seeded cache, deleted afterwards: the other measurements never read what it wrote.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use kite_core::account::StaticCredentials;
use kite_core::calendar::sync::iso;
use kite_core::http::{HttpError, Method, Request, Response, Transport};
use kite_core::jmap::{CORE, MAIL};
use kite_core::models::{Folder, ListScope};
use kite_core::realtime;
use kite_core::store::Store;
use kite_core::sync::{EMAIL_STATE, Engine, EngineConfig, MAILBOX_STATE, NEW_MAIL_AFTER, SyncCommand, SyncEvent};
use kite_core::timing::{Metric, Span, TimingLog};
use serde_json::{Map, Value, json};

const ORIGIN: &str = "https://bench.kite.example";
/// The rows the list draws first (a tall window's worth).
const FIRST_SCREEN: usize = 60;

/// The server's side: the Mailbox list the cache holds, and the change log, which holds the one message delivered
/// since the state the engine has.
struct Server {
	mailboxes: Value,
	inbox: String,
	log: Mutex<Log>,
}

#[derive(Default)]
struct Log {
	/// The message delivered in this round.
	delivered: Option<Value>,
	state: u64,
}

impl Transport for Server {
	fn send(&self, request: Request) -> Result<Response, HttpError> {
		if request.method == Method::Get && request.url == format!("{ORIGIN}/jmap/session") {
			return Ok(answer(session()));
		}
		if request.method != Method::Post || request.url != format!("{ORIGIN}/jmap/api") {
			return Ok(Response { status: 404, headers: Vec::new(), body: Vec::new() });
		}
		let body: Value = serde_json::from_slice(request.body.as_deref().unwrap_or_default()).unwrap_or_default();
		Ok(answer(self.handle(&body)))
	}
}

impl Server {
	fn handle(&self, body: &Value) -> Value {
		let log = self.log.lock().unwrap_or_else(PoisonError::into_inner);
		let state = format!("bench-{}", log.state);
		let mut answered: Map<String, Value> = Map::new();
		let mut responses = Vec::new();
		for call in body["methodCalls"].as_array().map(Vec::as_slice).unwrap_or_default() {
			let (name, args, id) =
				(call[0].as_str().unwrap_or_default(), &call[1], call[2].as_str().unwrap_or_default());
			let result = match name {
				"Mailbox/get" => json!({ "list": self.mailboxes, "state": "bench-mailboxes", "notFound": [] }),
				"Email/changes" => {
					let created: Vec<&str> = log.delivered.iter().filter_map(|email| email["id"].as_str()).collect();
					json!({
						"oldState": args["sinceState"], "newState": state, "hasMoreChanges": false,
						"created": created, "updated": [], "destroyed": [],
					})
				}
				"Email/get" => {
					let ids: Vec<String> = match args.get("#ids") {
						Some(reference) => answered
							.get(reference["resultOf"].as_str().unwrap_or_default())
							.and_then(|result| result.pointer(reference["path"].as_str().unwrap_or_default()))
							.and_then(|ids| serde_json::from_value(ids.clone()).ok())
							.unwrap_or_default(),
						None => serde_json::from_value(args["ids"].clone()).unwrap_or_default(),
					};
					let list: Vec<&Value> =
						log.delivered.iter().filter(|email| ids.iter().any(|id| email["id"] == *id)).collect();
					let not_found: Vec<&String> =
						ids.iter().filter(|id| list.iter().all(|email| email["id"] != **id)).collect();
					json!({ "list": list, "notFound": not_found, "state": state })
				}
				_ => {
					responses.push(json!(["error", { "type": "unknownMethod" }, id]));
					continue;
				}
			};
			answered.insert(id.to_string(), result.clone());
			responses.push(json!([name, result, id]));
		}
		json!({ "methodResponses": responses, "sessionState": "s1" })
	}
}

fn answer(body: Value) -> Response {
	Response {
		status: 200,
		headers: vec![("content-type".into(), "application/json".into())],
		body: serde_json::to_vec(&body).unwrap_or_default(),
	}
}

fn session() -> Value {
	json!({
		"capabilities": { CORE: { "maxCallsInRequest": 32, "maxObjectsInGet": 200 }, MAIL: {} },
		"accounts": { "u1": { "name": "bench@kite.example", "isPersonal": true, "isReadOnly": false } },
		"primaryAccounts": { MAIL: "u1" },
		"username": "bench@kite.example",
		"apiUrl": format!("{ORIGIN}/jmap/api"),
		"downloadUrl": format!("{ORIGIN}/jmap/download/{{accountId}}/{{blobId}}/{{name}}?type={{type}}"),
		"uploadUrl": format!("{ORIGIN}/jmap/upload/{{accountId}}"),
		"state": "s1",
	})
}

/// The cache's mailboxes and folders as `Mailbox/get` lists them, and the first mailbox's Inbox.
fn mailboxes(store: &Store) -> (Value, String) {
	let mut list = Vec::new();
	let mut statement =
		store.conn.prepare("SELECT id, name, address FROM mailbox ORDER BY position, key").expect("mailboxes");
	let tops: Vec<(String, String, String)> = statement
		.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
		.expect("mailboxes")
		.collect::<Result<_, _>>()
		.expect("mailboxes");
	for (id, name, address) in &tops {
		list.push(json!({ "id": id, "name": format!("{name} <{address}>"), "parentId": null, "role": null,
			"sortOrder": 0, "totalEmails": 0, "unreadEmails": 0, "myRights": { "maySetSeen": true } }));
	}
	let mut statement = store
		.conn
		.prepare(
			"SELECT f.id, m.id, f.role, f.name, f.position, f.total, f.unread, f.may_set_seen
			 FROM folder f JOIN mailbox m ON m.key = f.mailbox_key ORDER BY m.position, m.key, f.position",
		)
		.expect("folders");
	let folders = statement
		.query_map([], |row| {
			Ok(json!({
				"id": row.get::<_, String>(0)?, "parentId": row.get::<_, String>(1)?,
				"role": row.get::<_, Option<String>>(2)?, "name": row.get::<_, String>(3)?,
				"sortOrder": row.get::<_, i64>(4)?, "totalEmails": row.get::<_, i64>(5)?,
				"unreadEmails": row.get::<_, i64>(6)?, "myRights": { "maySetSeen": row.get::<_, bool>(7)? },
			}))
		})
		.expect("folders")
		.collect::<Result<Vec<_>, _>>()
		.expect("folders");
	let first = tops.first().map(|(id, _, _)| id.clone()).expect("a seeded mailbox");
	let inbox = folders
		.iter()
		.find(|folder| folder["parentId"] == first.as_str() && folder["role"] == "inbox")
		.and_then(|folder| folder["id"].as_str())
		.expect("the first mailbox's Inbox")
		.to_string();
	list.extend(folders);
	(Value::Array(list), inbox)
}

/// The message delivered in round `round`: unread, in the Inbox, newer than everything seeded.
fn delivered(round: usize, inbox: &str, now: i64) -> Value {
	let mut mailbox_ids = Map::new();
	mailbox_ids.insert(inbox.to_string(), Value::Bool(true));
	json!({
		"id": format!("bench-new-{round}"),
		"threadId": format!("bench-new-thread-{round}"),
		"mailboxIds": mailbox_ids,
		"keywords": {},
		"from": [{ "name": "Bench Sender", "email": "sender@bench.example" }],
		"to": [{ "name": "Bench", "email": "bench@kite.example" }],
		"subject": format!("New mail {round}"),
		"receivedAt": iso((now + round as i64) * 1000),
		"preview": "A message delivered while the app was open.",
		"hasAttachment": false,
		"size": 2_048,
	})
}

/// A copy of the cache (with its write-ahead log) in `directory`.
fn copy_cache(path: &Path, directory: &Path) -> PathBuf {
	let copy = directory.join("mail.sqlite");
	std::fs::copy(path, &copy).expect("copy the cache");
	let wal = PathBuf::from(format!("{}-wal", path.display()));
	if wal.exists() {
		std::fs::copy(&wal, format!("{}-wal", copy.display())).expect("copy the write-ahead log");
	}
	copy
}

/// Records `mail_new_message` for `5 × rounds` messages, on a copy of the cache at `path`.
pub fn measure(path: &Path, rounds: usize, log: &TimingLog) {
	let directory = path.with_file_name(format!("kite-bench-new-mail-{}", std::process::id()));
	let _ = std::fs::remove_dir_all(&directory);
	std::fs::create_dir_all(&directory).expect("a directory for the copy");
	let database = copy_cache(path, &directory);
	let now = kite_core::dates::now();
	let (list, inbox) = {
		let store = Store::open(&database, false).expect("open the copy");
		// Synced before: the change log goes on from here, and nothing in the cache is new.
		store.set_sync_value(EMAIL_STATE, "bench-0").expect("state");
		store.set_sync_value(MAILBOX_STATE, "bench-mailboxes").expect("state");
		store.set_sync_value(NEW_MAIL_AFTER, &now.to_string()).expect("state");
		mailboxes(&store)
	};
	let server = Arc::new(Server { mailboxes: list, inbox, log: Mutex::new(Log::default()) });
	let told = Arc::new(Mutex::new(Vec::<String>::new()));
	let sink = told.clone();
	let mut engine = Engine::open(
		EngineConfig {
			server: ORIGIN.into(),
			session_url: format!("{ORIGIN}/jmap/session"),
			database: database.clone(),
			outbox: directory.join("outbox.sqlite"),
			transport: server.clone(),
			credentials: Arc::new(StaticCredentials("bench".into())),
			poll_interval: Duration::from_secs(3600),
			offline: false,
			domains: Vec::new(),
		},
		Arc::new(move |event| {
			if let SyncEvent::NewMail(mail) = event {
				sink.lock()
					.unwrap_or_else(PoisonError::into_inner)
					.extend(mail.into_iter().map(|mail| mail.message_id));
			}
		}),
	)
	.expect("the engine on the copy");
	// Low Power Mode's pause: no bodies fetched ahead, so a round is the new message's path alone. The socket opens
	// (catching up, with nothing to read) before the first round.
	engine.handle(SyncCommand::SetPaused(true));
	engine.handle(SyncCommand::Live(true));
	let run = |engine: &mut Engine| {
		let mut steps = 0;
		while engine.step().unwrap_or_else(|error| panic!("the engine failed: {error}")) {
			steps += 1;
			assert!(steps < 20, "the engine kept working");
		}
		steps
	};
	run(&mut engine);
	let reader = Store::open(&database, true).expect("a reader on the copy");
	let inbox_scope = ListScope::folder(Folder::Inbox, None);
	for round in 1..=5 * rounds {
		{
			let mut log = server.log.lock().unwrap_or_else(PoisonError::into_inner);
			log.delivered = Some(delivered(round, &server.inbox, now));
			log.state = round as u64;
		}
		let span = Span::begin();
		let word = json!({ "type": "new_message", "mailboxId": "m1" }).to_string();
		for command in realtime::commands_for(&word) {
			engine.handle(command);
		}
		let steps = run(&mut engine);
		let sync_ms = span.elapsed_ms();
		let _counts = reader.counts().expect("counts");
		let keys = reader.conversation_ids(&inbox_scope).expect("the Inbox");
		let rows = reader.conversations(&keys[..keys.len().min(FIRST_SCREEN)]).expect("the first screen");
		let thread = format!("bench-new-thread-{round}");
		let shown = rows.iter().any(|row| row.thread_id == thread);
		let elapsed = span.elapsed_ms();
		assert!(shown, "the new message is not on the first screen");
		let new = told.lock().unwrap_or_else(PoisonError::into_inner).drain(..).collect::<Vec<_>>();
		assert_eq!(new, [format!("bench-new-{round}")], "the new message was not told once");
		log.record(
			Metric::MailNewMessage,
			elapsed,
			&format!("kind=headless;transport=in-process;sync_ms={sync_ms:.1};steps={steps}"),
		);
	}
	engine.handle(SyncCommand::Shutdown);
	drop(engine);
	drop(reader);
	let _ = std::fs::remove_dir_all(&directory);
}
