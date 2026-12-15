//! The engine against a fake Kite JMAP server that keeps its mail in memory and answers like Kite does: per-mailbox
//! revisions in the state string and `cannotCalculateChanges` for every `/changes` method.

use std::collections::BTreeMap;
use std::sync::Mutex;

use serde_json::{Map, Value, json};

use super::*;
use crate::account::StaticCredentials;
use crate::http::fake::{FakeTransport, json as answer};
use crate::http::{Method, Request, Response};
use crate::models::{Folder, ListScope};

const ORIGIN: &str = "https://kite.example";
const API: &str = "https://kite.example/jmap/api";

#[derive(Clone)]
struct Mail {
	id: String,
	thread: String,
	mailbox: String,
	seen: bool,
	received_at: i64,
	html: Option<String>,
	attachments: Vec<Value>,
}

#[derive(Default)]
struct Kite {
	folders: Vec<(String, Option<String>, Option<String>)>,
	mail: Vec<Mail>,
	revisions: BTreeMap<String, i64>,
	requests: Vec<Value>,
	/// A method that answers with this error type instead (`serverFail` inside an HTTP 200, as Kite can).
	fail: Option<(&'static str, &'static str)>,
}

fn rfc3339(timestamp: i64) -> String {
	// civil_from_days (Howard Hinnant).
	let days = timestamp.div_euclid(86_400);
	let seconds = timestamp.rem_euclid(86_400);
	let z = days + 719_468;
	let era = z.div_euclid(146_097);
	let doe = z - era * 146_097;
	let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
	let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
	let mp = (5 * doy + 2) / 153;
	let day = doy - (153 * mp + 2) / 5 + 1;
	let month = if mp < 10 { mp + 3 } else { mp - 9 };
	let year = yoe + era * 400 + i64::from(month <= 2);
	format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z", seconds / 3600, seconds % 3600 / 60, seconds % 60)
}

impl Kite {
	fn new() -> Kite {
		let mut kite = Kite::default();
		for (id, name, parent, role) in [
			("m1", "Ada <ada@kite.example>", None, None),
			("m1~inbox", "Inbox", Some("m1"), Some("inbox")),
			("m1~sent", "Sent", Some("m1"), Some("sent")),
			("m1~archive", "Archive", Some("m1"), Some("archive")),
			("m2", "team@kite.example", None, None),
			("m2~inbox", "Inbox", Some("m2"), Some("inbox")),
		] {
			let _ = name;
			kite.folders.push((id.to_string(), parent.map(String::from), role.map(String::from)));
			if parent.is_none() {
				kite.revisions.insert(id.to_string(), 1);
			}
		}
		kite
	}

	fn add(&mut self, id: &str, thread: &str, mailbox: &str, at: i64, seen: bool) {
		self.mail.push(Mail {
			id: id.into(),
			thread: thread.into(),
			mailbox: mailbox.into(),
			seen,
			received_at: at,
			html: Some(format!("<p>Body of {id}</p>")),
			attachments: Vec::new(),
		});
		self.bump(mailbox);
	}

	fn bump(&mut self, mailbox: &str) {
		let top = mailbox.split('~').next().unwrap().to_string();
		*self.revisions.entry(top).or_insert(0) += 1;
	}

	fn find(&mut self, id: &str) -> &mut Mail {
		self.mail.iter_mut().find(|mail| mail.id == id).unwrap()
	}

	fn state(&self) -> String {
		let list: Vec<Value> = self
			.revisions
			.iter()
			.map(|(id, revision)| json!([id, "full", "me", "kite.example", id, revision]))
			.collect();
		serde_json::to_string(&list).unwrap()
	}

	fn name(id: &str) -> &'static str {
		match id {
			"m1" => "Ada <ada@kite.example>",
			"m2" => "team@kite.example",
			_ if id.ends_with("~inbox") => "Inbox",
			_ if id.ends_with("~sent") => "Sent",
			_ => "Archive",
		}
	}

	fn email(&self, mail: &Mail, bodies: bool) -> Value {
		let mut value = json!({
			"id": mail.id, "threadId": mail.thread, "mailboxIds": { mail.mailbox.clone(): true },
			"keywords": if mail.seen { json!({ "$seen": true }) } else { json!({}) },
			"from": [{ "name": "Bo", "email": "bo@example.net" }], "to": [{ "name": "Ada", "email": "ada@kite.example" }],
			"subject": format!("Subject {}", mail.id), "receivedAt": rfc3339(mail.received_at),
			"preview": format!("preview {}", mail.id), "hasAttachment": !mail.attachments.is_empty(),
		});
		if bodies {
			let html = mail.html.clone().unwrap_or_default();
			value["textBody"] = json!([{ "partId": "1", "type": "text/plain" }]);
			value["htmlBody"] = json!([{ "partId": "2", "type": "text/html" }]);
			value["bodyValues"] = json!({ "1": { "value": format!("Body of {}", mail.id) }, "2": { "value": html } });
			value["attachments"] = Value::Array(mail.attachments.clone());
		}
		value
	}

	fn handle(&mut self, body: &Value) -> Value {
		self.requests.push(body.clone());
		let mut results: Map<String, Value> = Map::new();
		let mut responses = Vec::new();
		for call in body["methodCalls"].as_array().unwrap() {
			let (name, args, id) = (call[0].as_str().unwrap(), &call[1], call[2].as_str().unwrap().to_string());
			if let Some((method, kind)) = self.fail
				&& method == name
			{
				responses.push(json!(["error", { "type": kind }, id]));
				continue;
			}
			let (name, result) = match name {
				"Mailbox/get" => {
					let list: Vec<Value> = self
						.folders
						.iter()
						.map(|(id, parent, role)| {
							let unread = self.mail.iter().filter(|mail| &mail.mailbox == id && !mail.seen).count();
							json!({ "id": id, "name": Kite::name(id), "parentId": parent, "role": role, "sortOrder": 0,
								"totalEmails": self.mail.iter().filter(|mail| &mail.mailbox == id).count(), "unreadEmails": unread })
						})
						.collect();
					("Mailbox/get", json!({ "list": list, "state": self.state(), "notFound": [] }))
				}
				"Email/query" => {
					let folder = args["filter"]["inMailbox"].as_str().unwrap();
					let mut mail: Vec<&Mail> = self.mail.iter().filter(|mail| mail.mailbox == folder).collect();
					mail.sort_by_key(|mail| -mail.received_at);
					let position = match args["anchor"].as_str() {
						Some(anchor) => match mail.iter().position(|mail| mail.id == anchor) {
							Some(index) => (index as i64 + args["anchorOffset"].as_i64().unwrap_or(0)).max(0) as usize,
							None => {
								responses.push(json!(["error", { "type": "anchorNotFound" }, id]));
								continue;
							}
						},
						None => args["position"].as_u64().unwrap_or(0) as usize,
					};
					let limit = args["limit"].as_u64().unwrap_or(100) as usize;
					let ids: Vec<&str> = mail.iter().skip(position).take(limit).map(|mail| mail.id.as_str()).collect();
					("Email/query", json!({ "ids": ids, "queryState": self.state(), "position": position }))
				}
				"Email/get" => {
					let ids: Vec<String> = match args.get("#ids") {
						Some(reference) => {
							let of = reference["resultOf"].as_str().unwrap();
							let Some(result) = results.get(of) else {
								responses.push(json!(["error", { "type": "invalidResultReference" }, id]));
								continue;
							};
							result["ids"]
								.as_array()
								.unwrap()
								.iter()
								.map(|id| id.as_str().unwrap().to_string())
								.collect()
						}
						None => {
							args["ids"].as_array().unwrap().iter().map(|id| id.as_str().unwrap().to_string()).collect()
						}
					};
					let bodies = args["properties"].as_array().unwrap().iter().any(|property| property == "bodyValues");
					let mut list = Vec::new();
					let mut not_found = Vec::new();
					for id in ids {
						match self.mail.iter().find(|mail| mail.id == id) {
							Some(mail) => list.push(self.email(mail, bodies)),
							None => not_found.push(id),
						}
					}
					("Email/get", json!({ "list": list, "notFound": not_found, "state": self.state() }))
				}
				"Email/set" => {
					let mut updated = Map::new();
					let mut not_updated = Map::new();
					for (id, patch) in args["update"].as_object().unwrap() {
						if self.mail.iter().any(|mail| &mail.id == id) {
							let mailbox = {
								let mail = self.find(id);
								mail.seen = patch["keywords/$seen"].as_bool().unwrap();
								mail.mailbox.clone()
							};
							self.bump(&mailbox);
							updated.insert(id.clone(), Value::Null);
						} else {
							not_updated.insert(id.clone(), json!({ "type": "notFound" }));
						}
					}
					("Email/set", json!({ "updated": updated, "notUpdated": not_updated }))
				}
				"Email/changes" => ("error", json!({ "type": "cannotCalculateChanges" })),
				other => panic!("unexpected {other}"),
			};
			results.insert(id.clone(), result.clone());
			responses.push(json!([name, result, id]));
		}
		json!({ "methodResponses": responses, "sessionState": "s" })
	}
}

struct Setup {
	engine: Engine,
	kite: Arc<Mutex<Kite>>,
	transport: Arc<FakeTransport>,
	events: Arc<Mutex<Vec<SyncEvent>>>,
	dir: PathBuf,
}

impl Drop for Setup {
	fn drop(&mut self) {
		let _ = std::fs::remove_dir_all(&self.dir);
	}
}

fn session() -> Value {
	json!({
		"capabilities": { crate::jmap::CORE: { "maxCallsInRequest": 32, "maxObjectsInGet": 200 }, crate::jmap::MAIL: {} },
		"accounts": { "u1": { "name": "ada@kite.example", "isPersonal": true, "isReadOnly": false } },
		"primaryAccounts": { crate::jmap::MAIL: "u1" },
		"username": "ada@kite.example",
		"apiUrl": API,
		"downloadUrl": "https://kite.example/jmap/download/{accountId}/{blobId}/{name}?type={type}",
		"uploadUrl": "https://kite.example/jmap/upload/{accountId}",
		"state": "s1",
	})
}

fn setup(name: &str, kite: Kite) -> Setup {
	setup_with(name, kite, Vec::new())
}

fn setup_with(name: &str, kite: Kite, domains: Vec<Box<dyn DomainSync>>) -> Setup {
	let dir = std::env::temp_dir().join(format!("kite-sync-{name}-{}", std::process::id()));
	let _ = std::fs::remove_dir_all(&dir);
	std::fs::create_dir_all(&dir).unwrap();
	let kite = Arc::new(Mutex::new(kite));
	let transport = Arc::new(FakeTransport::default());
	transport.on(Method::Get, "https://kite.example/jmap/session", |_| Ok(answer(200, session())));
	let shared = kite.clone();
	transport.on(Method::Post, API, move |request: &Request| {
		let body: Value = serde_json::from_slice(request.body.as_deref().unwrap()).unwrap();
		Ok(answer(200, shared.lock().unwrap().handle(&body)))
	});
	let events = Arc::new(Mutex::new(Vec::new()));
	let sink = events.clone();
	let engine = Engine::open(
		EngineConfig {
			server: ORIGIN.into(),
			session_url: format!("{ORIGIN}/jmap/session"),
			database: dir.join("mail.sqlite"),
			outbox: dir.join("outbox.sqlite"),
			transport: transport.clone(),
			credentials: Arc::new(StaticCredentials("at".into())),
			poll_interval: Duration::from_secs(3600),
			offline: false,
			domains,
		},
		Arc::new(move |event| sink.lock().unwrap().push(event)),
	)
	.unwrap();
	Setup { engine, kite, transport, events, dir }
}

fn run_until_idle(engine: &mut Engine) {
	for _ in 0..100 {
		if !engine.step().unwrap() {
			return;
		}
	}
	panic!("the engine kept working");
}

fn inbox(store: &Store, mailbox_key: Option<i64>) -> Vec<crate::models::ConversationRow> {
	store.conversations(&store.conversation_ids(&ListScope::folder(Folder::Inbox, mailbox_key)).unwrap()).unwrap()
}

fn queried_folders(request: &Value) -> Vec<String> {
	request["methodCalls"]
		.as_array()
		.unwrap()
		.iter()
		.filter(|call| call[0] == "Email/query")
		.map(|call| call[1]["filter"]["inMailbox"].as_str().unwrap().to_string())
		.collect()
}

fn standard_mail() -> Kite {
	let mut kite = Kite::new();
	kite.add("e1", "t1", "m1~inbox", 1_000, false);
	kite.add("e2", "t1", "m1~inbox", 2_000, false);
	kite.add("e3", "t2", "m1~inbox", 1_500, true);
	kite.add("e4", "t1", "m1~sent", 1_800, true);
	kite.add("e5", "t5", "m2~inbox", 1_200, false);
	kite
}

#[test]
fn the_first_sync_paints_from_two_requests_then_reads_bodies() {
	let mut setup = setup("first", standard_mail());
	setup.engine.step().unwrap();
	{
		let kite = setup.kite.lock().unwrap();
		assert_eq!(kite.requests.len(), 2, "Mailbox/get, then every list in one request");
		assert_eq!(kite.requests[0]["methodCalls"].as_array().unwrap().len(), 1);
		let folders = queried_folders(&kite.requests[1]);
		assert_eq!(&folders[..2], ["m1~inbox", "m2~inbox"], "Inbox lists first");
		assert_eq!(folders.len(), 4);
	}
	let store = setup.engine.store();
	let rows = inbox(store, None);
	assert_eq!(rows.len(), 3);
	let t1 = rows.iter().find(|row| row.thread_id == "t1").unwrap();
	assert_eq!((t1.message_count, t1.unread_count), (2, 2));
	assert_eq!(store.counts().unwrap().unread.get(&(None, Folder::Inbox)), Some(&2), "unread conversations");
	assert!(setup.events.lock().unwrap().contains(&SyncEvent::Changed));
	assert!(store.sync_lists().unwrap().iter().all(|list| list.complete), "short lists are whole");

	run_until_idle(&mut setup.engine);
	assert!(setup.engine.store().messages_without_body(10).unwrap().is_empty(), "bodies are filled in the background");
	assert_eq!(setup.engine.store().search("body", None, 10).unwrap().len(), 4);
	let status = setup.events.lock().unwrap().iter().rev().find_map(|event| match event {
		SyncEvent::Status(status) => Some(status.clone()),
		_ => None,
	});
	let status = status.unwrap();
	assert!(!status.syncing && !status.first_sync && status.last_synced.is_some());
}

#[test]
fn the_revision_fallback_reads_only_changed_mailboxes() {
	let mut setup = setup("revisions", standard_mail());
	run_until_idle(&mut setup.engine);
	{
		let mut kite = setup.kite.lock().unwrap();
		kite.find("e1").seen = true;
		kite.find("e2").mailbox = "m1~archive".into();
		kite.mail.retain(|mail| mail.id != "e3");
		kite.bump("m1");
		kite.add("e9", "t9", "m1~inbox", 3_000, false);
		kite.requests.clear();
	}
	setup.engine.handle(SyncCommand::SyncNow);
	setup.engine.step().unwrap();
	{
		let kite = setup.kite.lock().unwrap();
		let methods: Vec<&str> =
			kite.requests[0]["methodCalls"].as_array().unwrap().iter().map(|call| call[0].as_str().unwrap()).collect();
		assert_eq!(methods, ["Email/changes", "Mailbox/get"], "the change log is asked first, in the same request");
		let folders = queried_folders(&kite.requests[1]);
		assert!(folders.iter().all(|folder| folder.starts_with("m1~")), "m2 did not change: {folders:?}");
	}
	let store = setup.engine.store();
	let ids: Vec<String> = inbox(store, None).iter().map(|row| row.thread_id.clone()).collect();
	assert!(ids.contains(&"t9".to_string()), "new mail");
	assert!(!ids.contains(&"t2".to_string()), "deleted mail");
	let t1 = inbox(store, None).into_iter().find(|row| row.thread_id == "t1").unwrap();
	assert_eq!((t1.message_count, t1.unread_count), (1, 0), "read elsewhere; one message moved");
	assert_eq!(store.conversation_ids(&ListScope::folder(Folder::Archived, None)).unwrap().len(), 1);

	// Nothing changed: one request, no list read.
	setup.kite.lock().unwrap().requests.clear();
	setup.engine.handle(SyncCommand::SyncNow);
	setup.engine.step().unwrap();
	assert_eq!(setup.kite.lock().unwrap().requests.len(), 1);
}

#[test]
fn a_message_that_left_the_window_is_asked_for_by_id() {
	let mut kite = Kite::new();
	for index in 0..(CHANGE_WINDOW + 20) {
		kite.add(&format!("e{index}"), &format!("t{index}"), "m1~inbox", 10_000 + index as i64, true);
	}
	let mut setup = setup("window", kite);
	run_until_idle(&mut setup.engine);
	assert_eq!(setup.engine.store().message_count().unwrap(), (CHANGE_WINDOW + 20) as i64, "backfilled");
	{
		let mut kite = setup.kite.lock().unwrap();
		// The newest is archived (leaves the Inbox window), an old one is deleted (outside the window: not checked).
		kite.find(&format!("e{}", CHANGE_WINDOW + 19)).mailbox = "m1~archive".into();
		kite.mail.retain(|mail| mail.id != "e0");
		kite.bump("m1");
	}
	setup.engine.handle(SyncCommand::SyncNow);
	setup.engine.step().unwrap();
	let store = setup.engine.store();
	assert_eq!(store.conversation_ids(&ListScope::folder(Folder::Archived, None)).unwrap().len(), 1);
	assert_eq!(inbox(store, None).len(), CHANGE_WINDOW + 19, "the moved message left the Inbox");
}

#[test]
fn backfill_reads_older_pages_until_the_list_is_whole() {
	let mut kite = Kite::new();
	for index in 0..250 {
		kite.add(&format!("e{index}"), &format!("t{index}"), "m1~inbox", 10_000 + index, true);
	}
	let mut setup = setup("backfill", kite);
	setup.engine.step().unwrap();
	assert_eq!(setup.engine.store().message_count().unwrap(), FIRST_PAGE as i64);
	setup.engine.handle(SyncCommand::SetPaused(true));
	assert!(!setup.engine.step().unwrap(), "paused: no backfill");
	setup.engine.handle(SyncCommand::SetPaused(false));
	assert!(setup.engine.step().unwrap());
	assert_eq!(setup.engine.store().message_count().unwrap(), 250);
	let inbox_list = setup.engine.store().sync_lists().unwrap().into_iter().find(|list| list.id == "m1~inbox").unwrap();
	assert_eq!((inbox_list.fetched, inbox_list.complete), (250, true));
}

#[test]
fn marking_read_is_local_first_and_survives_a_sync_until_sent() {
	let mut setup = setup("read", standard_mail());
	run_until_idle(&mut setup.engine);
	let t1 = inbox(setup.engine.store(), None).into_iter().find(|row| row.thread_id == "t1").unwrap();
	setup.engine.mark_read(t1.key).unwrap();
	assert_eq!(setup.engine.outbox.len().unwrap(), 2);

	// A sync that runs before the outbox is sent (the server changed elsewhere) keeps the local state.
	setup.kite.lock().unwrap().add("e8", "t8", "m1~inbox", 900, false);
	setup.engine.sync().unwrap();
	let row = inbox(setup.engine.store(), None).into_iter().find(|row| row.thread_id == "t1").unwrap();
	assert_eq!(row.unread_count, 0);

	setup.kite.lock().unwrap().requests.clear();
	run_until_idle(&mut setup.engine);
	{
		let kite = setup.kite.lock().unwrap();
		let set = &kite.requests[0]["methodCalls"][0];
		assert_eq!(set[0], "Email/set");
		assert_eq!(set[1]["update"]["e1"]["keywords/$seen"], true);
		assert!(kite.mail.iter().filter(|mail| mail.thread == "t1").all(|mail| mail.seen));
	}
	assert!(setup.engine.outbox.is_empty().unwrap());
}

#[test]
fn a_read_only_sign_in_never_marks_read() {
	let mut setup = setup("readonly", standard_mail());
	setup.transport.on(Method::Get, "https://kite.example/jmap/session", |_| {
		let mut document = session();
		document["accounts"]["u1"]["isReadOnly"] = json!(true);
		Ok(answer(200, document))
	});
	run_until_idle(&mut setup.engine);
	let t1 = inbox(setup.engine.store(), None).into_iter().find(|row| row.thread_id == "t1").unwrap();
	setup.engine.mark_read(t1.key).unwrap();
	assert!(setup.engine.outbox.is_empty().unwrap());
	assert_eq!(inbox(setup.engine.store(), None).into_iter().find(|row| row.key == t1.key).unwrap().unread_count, 2);
}

#[test]
fn opening_a_conversation_inlines_its_images() {
	let mut kite = standard_mail();
	{
		let mail = kite.find("e2");
		mail.html = Some("<p>Logo <img src=\"cid:logo@x\"> and <img src=\"https://cdn.example/a.png\"></p>".into());
		mail.attachments = vec![json!({ "blobId": "att~e2~0", "name": "logo.png", "type": "image/png", "size": 4,
			"cid": "<logo@x>", "disposition": "inline" })];
	}
	let mut setup = setup("images", kite);
	setup.engine.step().unwrap();
	setup.transport.on(Method::Get, "https://kite.example/jmap/download/u1/att%7Ee2%7E0/image", |request| {
		// Kite answers with the type it is asked for, so the part's own image type is asked for.
		assert!(request.url.ends_with("?type=image%2Fpng"), "{}", request.url);
		Ok(Response {
			status: 200,
			headers: vec![("content-type".into(), "image/png".into())],
			body: b"\x89PNG".to_vec(),
		})
	});
	setup.transport.on(Method::Get, "https://kite.example/api/remote-images", |request| {
		assert!(request.url.contains("message=e2&url=https%3A%2F%2Fcdn.example%2Fa.png"));
		Ok(Response { status: 200, headers: vec![("content-type".into(), "image/gif".into())], body: b"GIF8".to_vec() })
	});
	let t1 = inbox(setup.engine.store(), None).into_iter().find(|row| row.thread_id == "t1").unwrap();
	setup.engine.handle(SyncCommand::Open(t1.key));
	setup.engine.step().unwrap();
	{
		let events = setup.events.lock().unwrap();
		assert!(events.contains(&SyncEvent::BodiesReady(t1.key)));
		let images = events.iter().find_map(|event| match event {
			SyncEvent::Images { remote: false, images, .. } => Some(images.clone()),
			_ => None,
		});
		assert_eq!(images.unwrap()["cid:logo@x"], "data:image/png;base64,iVBORw==");
	}
	assert!(setup.transport.requests_to("https://kite.example/api/remote-images").is_empty(), "remote images wait");
	setup.engine.handle(SyncCommand::LoadImages(t1.key));
	setup.engine.step().unwrap();
	let events = setup.events.lock().unwrap();
	let images = events.iter().find_map(|event| match event {
		SyncEvent::Images { remote: true, images, failed, .. } => Some((images.clone(), *failed)),
		_ => None,
	});
	let (images, failed) = images.unwrap();
	assert_eq!(failed, 0);
	assert_eq!(images["https://cdn.example/a.png"], "data:image/gif;base64,R0lGOA==");
}

#[test]
fn a_revoked_sign_in_stops_the_engine() {
	let mut setup = setup("revoked", standard_mail());
	setup.transport.on(Method::Get, "https://kite.example/jmap/session", |_| {
		Ok(Response { status: 401, headers: Vec::new(), body: Vec::new() })
	});
	let error = setup.engine.step().unwrap_err();
	assert!(error.signed_out().is_some(), "{error}");
}

/// A stand-in for calendar or drive: counts its steps and queues one action of its own kind.
struct Counting {
	seen: Arc<Mutex<Vec<(String, bool, bool)>>>,
	queued: bool,
}

impl DomainSync for Counting {
	fn name(&self) -> &'static str {
		"test.calendar"
	}

	fn step(&mut self, context: &mut DomainContext<'_>) -> Outcome<bool> {
		self.seen.lock().unwrap().push((context.client.session.username.clone(), context.due, context.paused));
		if !self.queued {
			self.queued = true;
			context.outbox.queue("calendar.rsvp", &[("e1".into(), json!("accepted"))], 0)?;
			return Ok(true);
		}
		Ok(false)
	}

	fn handle(&mut self, command: Value) {
		self.seen.lock().unwrap().push((command.to_string(), false, false));
	}
}

#[test]
fn other_domains_sync_on_the_same_client_and_outbox() {
	let seen = Arc::new(Mutex::new(Vec::new()));
	let domain = Counting { seen: seen.clone(), queued: false };
	let mut setup = setup_with("domains", standard_mail(), vec![Box::new(domain)]);
	run_until_idle(&mut setup.engine);
	let steps = seen.lock().unwrap().clone();
	assert!(steps.iter().any(|(user, due, _)| user == "ada@kite.example" && *due), "a due step after the sync");
	assert!(steps.iter().any(|(_, due, _)| !due), "background steps between syncs");
	// Mail's flush leaves another domain's action alone.
	assert!(setup.engine.outbox.pending_targets("calendar.rsvp").unwrap().contains("e1"));
	assert_eq!(
		setup.engine.store().capabilities().unwrap(),
		vec![crate::jmap::CORE.to_string(), crate::jmap::MAIL.to_string()]
	);

	setup.engine.handle(SyncCommand::Domain { domain: "test.calendar", command: json!({ "refresh": 1 }) });
	assert_eq!(seen.lock().unwrap().last().unwrap().0, r#"{"refresh":1}"#);
}

#[test]
fn an_offline_engine_works_on_local_mail_only() {
	let dir = std::env::temp_dir().join(format!("kite-sync-offline-{}", std::process::id()));
	let _ = std::fs::remove_dir_all(&dir);
	std::fs::create_dir_all(&dir).unwrap();
	crate::demo::seed(&Store::open(&dir.join("mail.sqlite"), false).unwrap(), 1_800_000_000).unwrap();
	let transport = Arc::new(FakeTransport::default());
	let events = Arc::new(Mutex::new(Vec::new()));
	let sink = events.clone();
	let mut engine = Engine::open(
		EngineConfig {
			server: "https://demo.invalid".into(),
			session_url: String::new(),
			database: dir.join("mail.sqlite"),
			outbox: dir.join("outbox.sqlite"),
			transport: transport.clone(),
			credentials: Arc::new(StaticCredentials(String::new())),
			poll_interval: Duration::from_secs(3600),
			offline: true,
			domains: Vec::new(),
		},
		Arc::new(move |event| sink.lock().unwrap().push(event)),
	)
	.unwrap();
	let key = inbox(engine.store(), None)[0].key;
	engine.handle(SyncCommand::Open(key));
	engine.handle(SyncCommand::MarkRead(key));
	engine.handle(SyncCommand::LoadImages(key));
	run_until_idle(&mut engine);
	assert_eq!(inbox(engine.store(), None)[0].unread_count, 0, "read here");
	assert!(engine.outbox.is_empty().unwrap(), "and nothing waits for a server");
	assert!(transport.requests_to("").is_empty(), "no request at all");
	let events = events.lock().unwrap();
	assert!(events.contains(&SyncEvent::BodiesReady(key)));
	assert!(events.iter().any(|event| matches!(event, SyncEvent::Images { remote: true, failed: 0, .. })));
	let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_method_error_inside_a_200_changes_nothing_and_fails_the_step() {
	let mut setup = setup("method-error", standard_mail());
	run_until_idle(&mut setup.engine);
	let before = inbox(setup.engine.store(), None).len();
	let mailboxes = setup.engine.store().mailboxes().unwrap().len();
	setup.kite.lock().unwrap().fail = Some(("Mailbox/get", "serverFail"));
	setup.kite.lock().unwrap().add("e9", "t9", "m1~inbox", 3_000, false);
	let error = setup.engine.sync().unwrap_err();
	assert!(error.to_string().contains("Mailbox/get failed: serverFail"), "{error}");
	assert_eq!(setup.engine.store().mailboxes().unwrap().len(), mailboxes, "the mailboxes are not emptied");
	assert_eq!(inbox(setup.engine.store(), None).len(), before);
	let state = setup.engine.store().sync_value(STATE_KEY).unwrap();

	// A failed list read does not move the state on either: the next sync reads the list again.
	setup.kite.lock().unwrap().fail = Some(("Email/query", "serverFail"));
	assert!(setup.engine.sync().is_err());
	assert_eq!(setup.engine.store().sync_value(STATE_KEY).unwrap(), state);
	setup.kite.lock().unwrap().fail = None;
	setup.engine.sync().unwrap();
	assert_eq!(inbox(setup.engine.store(), None).len(), before + 1);
}

#[test]
fn a_body_answer_too_large_to_read_is_asked_for_in_halves() {
	let mut setup = setup("large", standard_mail());
	setup.engine.step().unwrap();
	let shared = setup.kite.clone();
	setup.transport.on(Method::Post, API, move |request: &Request| {
		let body: Value = serde_json::from_slice(request.body.as_deref().unwrap()).unwrap();
		let call = &body["methodCalls"][0];
		let bodies = call[1]["fetchHTMLBodyValues"] == true;
		if bodies && call[1]["ids"].as_array().unwrap().len() > 1 {
			return Err(HttpError::TooLarge(64));
		}
		Ok(answer(200, shared.lock().unwrap().handle(&body)))
	});
	run_until_idle(&mut setup.engine);
	assert!(setup.engine.store().messages_without_body(100).unwrap().is_empty());
	let t1 = inbox(setup.engine.store(), None).into_iter().find(|row| row.thread_id == "t1").unwrap();
	let thread = setup.engine.store().thread(t1.key).unwrap();
	assert!(thread.iter().all(|message| message.html.is_some()), "every body arrived, one at a time");
}

fn m1_inbox_ids(store: &Store) -> Vec<String> {
	let list = store.sync_lists().unwrap().into_iter().find(|list| list.id == "m1~inbox").unwrap();
	store.list_message_ids(list.mailbox_key, &list.list, None).unwrap()
}

fn long_inbox(count: i64) -> Kite {
	let mut kite = Kite::new();
	for index in 0..count {
		kite.add(&format!("e{index}"), &format!("t{index}"), "m1~inbox", 10_000 + index, true);
	}
	kite
}

#[test]
fn backfill_starts_after_the_last_message_read() {
	let mut setup = setup("anchor", long_inbox(302));
	setup.engine.step().unwrap();
	assert!(setup.engine.step().unwrap(), "one page of backfill");
	let list = setup.engine.store().sync_lists().unwrap().into_iter().find(|list| list.id == "m1~inbox").unwrap();
	assert_eq!((list.fetched, list.last.as_deref(), list.complete), (300, Some("e2"), false));

	// The newest message goes away: an offset of 300 would now skip e1.
	{
		let mut kite = setup.kite.lock().unwrap();
		kite.mail.retain(|mail| mail.id != "e301");
		kite.bump("m1~inbox");
	}
	setup.engine.sync().unwrap();
	run_until_idle(&mut setup.engine);
	let ids = m1_inbox_ids(setup.engine.store());
	assert!(ids.contains(&"e1".to_string()) && ids.contains(&"e0".to_string()), "nothing skipped");
	let list = setup.engine.store().sync_lists().unwrap().into_iter().find(|list| list.id == "m1~inbox").unwrap();
	assert!(list.complete);
}

#[test]
fn backfill_starts_over_when_its_anchor_is_gone() {
	let mut setup = setup("anchor-gone", long_inbox(302));
	setup.engine.step().unwrap();
	setup.engine.step().unwrap();
	setup.kite.lock().unwrap().mail.retain(|mail| mail.id != "e2");
	run_until_idle(&mut setup.engine);
	let ids = m1_inbox_ids(setup.engine.store());
	assert!(ids.contains(&"e1".to_string()) && ids.contains(&"e0".to_string()));
	let list = setup.engine.store().sync_lists().unwrap().into_iter().find(|list| list.id == "m1~inbox").unwrap();
	assert!(list.complete);
}

#[test]
fn the_outbox_holds_a_read_before_the_cache_does() {
	let mut setup = setup("read-order", standard_mail());
	run_until_idle(&mut setup.engine);
	let t1 = inbox(setup.engine.store(), None).into_iter().find(|row| row.thread_id == "t1").unwrap();
	let mut unread = setup.engine.store().conversation_unread_ids(t1.key).unwrap();
	unread.sort();
	assert_eq!(unread, ["e1", "e2"]);
	setup.engine.mark_read(t1.key).unwrap();
	assert!(setup.engine.store().conversation_unread_ids(t1.key).unwrap().is_empty());
	assert_eq!(setup.engine.outbox.pending_targets(MAIL_SEEN).unwrap().len(), 2);
}
