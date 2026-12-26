//! The compose task against a fake Kite that keeps drafts in memory and answers `Email/query` by Message-ID,
//! `Email/set` (with `#destroy` back-references), `Email/get`, `Identity/get`, `EmailSubmission/set` (which sends at
//! once and removes the draft, refusing bounced recipients not confirmed) and `GET /api/suppressions`, as Kite does.
//! Its `Email/set` runs a destroy whether or not the create beside it worked, as Kite does, which is why the task never
//! sends the two together.

use std::sync::{Arc, Mutex};

use serde_json::{Value, json};

use super::*;
use crate::account::StaticCredentials;
use crate::compose::{Draft, Fields, Kind};
use crate::http::fake::{FakeTransport, json as answer};
use crate::http::{HttpError, Method, Request};
use crate::jmap::{CORE, KITE_APP, MAIL, Session};
use crate::outbox::Outbox;
use crate::sync::{DomainContext, DomainSync, Notify, SyncEvent};

const API: &str = "https://kite.example/jmap/api";

#[derive(Clone, Debug)]
struct Copy {
	id: String,
	message_id: Option<String>,
	mailbox: String,
	email: Value,
}

#[derive(Default)]
struct Kite {
	copies: Vec<Copy>,
	next: usize,
	/// Keeps a draft's `messageId` (B11's `compose.draftMessageId`).
	keeps_message_id: bool,
	/// The parent messages `Email/get` answers.
	parents: Vec<Value>,
	/// `Email/set` create leaves out a file whose upload is gone, as Kite did before it answered `blobNotFound`.
	leaves_out_lost: bool,
	/// `Email/set` create answers this SetError instead.
	refuse: Option<Value>,
	/// `Email/set` create answers `forbidden` for a draft from this address.
	refuse_from: Option<String>,
	/// `Email/set` destroy answers this SetError instead.
	refuse_destroy: Option<Value>,
	/// The next request is done, and its answer lost.
	lose_answer: bool,
	/// The next `Email/query` calls (this many) fail with `serverFail`.
	fail_query: usize,
	/// The next request is lost before it arrives.
	drop_request: bool,
	/// The next request that destroys something is lost before it arrives.
	drop_destroy: bool,
	/// Runs while the next request is out, before Kite answers it.
	during: Option<Box<dyn FnOnce() + Send>>,
	/// The next request finds no connection (nothing reaches Kite).
	no_connection: bool,
	/// What `Identity/get` lists.
	identities: Vec<Value>,
	/// The bounced list (`GET /api/suppressions`).
	suppressions: Vec<String>,
	/// The messages sent: the draft's email as it was, and the submission.
	sent: Vec<(Value, Value)>,
	/// The files uploaded (`/jmap/upload`), by blob id: what a draft's `attachments` may name.
	uploads: Vec<(String, Vec<u8>)>,
	/// Every upload that arrived, even one whose answer was lost.
	upload_count: usize,
	/// The next upload is done and its answer lost.
	lose_upload: bool,
	/// The bytes of the original's attachments (`/jmap/download`), by blob id.
	blobs: Vec<(String, Vec<u8>)>,
	/// Every upload answers this status instead (nothing is kept).
	upload_status: Option<u16>,
	/// Downloads of these blobs answer this status instead.
	blob_status: Vec<(String, u16)>,
	/// `EmailSubmission/set` sends, then fails the method with `serverFail` (as Kite does when what follows the send
	/// fails).
	fail_after_send: bool,
	/// Every request answers 503.
	unavailable: bool,
	/// Every request that destroys answers 503.
	destroy_unavailable: bool,
	/// `GET /api/suppressions` answers 503.
	suppressions_unavailable: bool,
	/// The undo-send delay the session gives (`undoSendSeconds`).
	undo: u64,
	requests: Vec<Value>,
}

impl Kite {
	fn handle(&mut self, body: &Value) -> Value {
		self.requests.push(body.clone());
		let mut responses: Vec<Value> = Vec::new();
		for call in body["methodCalls"].as_array().unwrap() {
			let (name, args, id) = (call[0].as_str().unwrap(), &call[1], call[2].as_str().unwrap());
			let args = resolve_references(args, &responses);
			if name == "Email/query" && self.fail_query > 0 {
				self.fail_query -= 1;
				responses.push(json!(["error", { "type": "serverFail" }, id]));
				continue;
			}
			let answer = match name {
				"Email/query" => {
					let wanted = args["filter"]["header"][1].as_str().unwrap();
					let mailbox = args["filter"]["inMailbox"].as_str().unwrap();
					let ids: Vec<&str> = self
						.copies
						.iter()
						.filter(|copy| copy.mailbox == mailbox && copy.message_id.as_deref() == Some(wanted))
						.map(|copy| copy.id.as_str())
						.collect();
					json!({ "ids": ids })
				}
				"Email/set" => self.set(&args),
				"Email/get" => {
					// `#d` names what this request created (RFC 8620 §5.3).
					let created = |key: &str| {
						responses
							.iter()
							.find_map(|response| response[1]["created"][key]["id"].as_str().map(String::from))
					};
					let ids: Vec<String> = args["ids"]
						.as_array()
						.unwrap()
						.iter()
						.filter_map(Value::as_str)
						.filter_map(|id| match id.strip_prefix('#') {
							Some(key) => created(key),
							None => Some(id.to_string()),
						})
						.collect();
					let ids: Vec<&str> = ids.iter().map(String::as_str).collect();
					let mut list: Vec<Value> = self
						.parents
						.iter()
						.filter(|parent| ids.contains(&parent["id"].as_str().unwrap()))
						.cloned()
						.collect();
					list.extend(
						self.copies
							.iter()
							.filter(|copy| ids.contains(&copy.id.as_str()))
							.map(|copy| json!({ "id": copy.id, "attachments": copy.email["attachments"] })),
					);
					let not_found: Vec<&str> =
						ids.iter().copied().filter(|id| !list.iter().any(|item| item["id"] == *id)).collect();
					json!({ "list": list, "notFound": not_found })
				}
				"Identity/get" => json!({ "list": self.identities, "state": "i1" }),
				"EmailSubmission/set" if self.fail_after_send => {
					self.submit(&args);
					responses.push(json!(["error", { "type": "serverFail" }, id]));
					continue;
				}
				"EmailSubmission/set" => self.submit(&args),
				other => panic!("unexpected {other}"),
			};
			responses.push(json!([name, answer, id]));
		}
		json!({ "methodResponses": responses, "sessionState": "s1" })
	}

	fn submit(&mut self, args: &Value) -> Value {
		let submission = &args["create"]["m"];
		let email_id = submission["emailId"].as_str().unwrap();
		let identity = submission["identityId"].as_str().unwrap();
		let Some(index) = self.copies.iter().position(|copy| copy.id == email_id) else {
			return json!({ "notCreated": { "m": { "type": "invalidProperties", "description": "Not a draft of this account" } } });
		};
		let copy = &self.copies[index];
		let allowed = self.identities.iter().any(|known| known["id"] == identity)
			&& identity.split('~').next() == copy.mailbox.split('~').next();
		if !allowed {
			return json!({ "notCreated": { "m": { "type": "invalidProperties", "properties": ["identityId"] } } });
		}
		let confirmed: Vec<&str> = submission["confirmedSuppressed"]
			.as_array()
			.map(|list| list.iter().filter_map(Value::as_str).collect())
			.unwrap_or_default();
		let recipients = ["to", "cc", "bcc"]
			.iter()
			.flat_map(|field| copy.email[field].as_array().cloned().unwrap_or_default())
			.filter_map(|address| address["email"].as_str().map(str::to_lowercase));
		let refused: Vec<String> = recipients
			.filter(|address| self.suppressions.contains(address) && !confirmed.contains(&address.as_str()))
			.collect();
		if !refused.is_empty() {
			return json!({ "notCreated": { "m": {
				"type": "invalidRecipients", "invalidRecipients": refused, "description": "Mail to these bounced before" } } });
		}
		let copy = self.copies.remove(index);
		self.sent.push((copy.email, submission.clone()));
		json!({ "created": { "m": { "id": format!("sent-{}", self.sent.len()), "undoStatus": "final" } } })
	}

	fn set(&mut self, args: &Value) -> Value {
		let mut created = json!({});
		let mut not_created = json!({});
		if let Some(create) = args.get("create").and_then(Value::as_object) {
			for (key, email) in create {
				if let Some(error) = &self.refuse {
					not_created[key] = error.clone();
					continue;
				}
				if self.refuse_from.as_deref().is_some_and(|from| email["from"][0]["email"] == from) {
					not_created[key] = json!({ "type": "forbidden", "description": "You cannot send as this address" });
					continue;
				}
				let lost: Vec<Value> = email["attachments"]
					.as_array()
					.into_iter()
					.flatten()
					.map(|part| part["blobId"].clone())
					.filter(|id| !self.uploads.iter().any(|(blob, _)| *id == blob.as_str()))
					.collect();
				if !lost.is_empty() && !self.leaves_out_lost {
					not_created[key] = json!({ "type": "blobNotFound", "notFound": lost });
					continue;
				}
				self.next += 1;
				let id = format!("srv-{}", self.next);
				let mut email = email.clone();
				if let Some(parts) = email.get_mut("attachments").and_then(Value::as_array_mut) {
					parts.retain(|part| self.uploads.iter().any(|(blob, _)| part["blobId"] == blob.as_str()));
				}
				let email = &email;
				let message_id = self.keeps_message_id.then(|| email["messageId"][0].as_str().unwrap().to_string());
				let mailbox = email["mailboxIds"].as_object().unwrap().keys().next().unwrap().clone();
				self.copies.push(Copy { id: id.clone(), message_id, mailbox, email: email.clone() });
				created[key] = json!({ "id": id });
			}
		}
		let mut destroyed = Vec::new();
		let mut not_destroyed = json!({});
		for id in args.get("destroy").and_then(Value::as_array).cloned().unwrap_or_default() {
			let id = id.as_str().unwrap().to_string();
			if let Some(error) = &self.refuse_destroy {
				not_destroyed[&id] = error.clone();
				continue;
			}
			match self.copies.iter().position(|copy| copy.id == id) {
				Some(index) => {
					self.copies.remove(index);
					destroyed.push(id);
				}
				None => not_destroyed[&id] = json!({ "type": "notFound" }),
			}
		}
		json!({ "created": created, "notCreated": not_created, "destroyed": destroyed, "notDestroyed": not_destroyed })
	}
}

/// `#name` arguments (RFC 8620 §3.7) read from the earlier responses: only `/ids`, as the task sends them.
fn resolve_references(args: &Value, responses: &[Value]) -> Value {
	let mut out = serde_json::Map::new();
	for (key, value) in args.as_object().unwrap() {
		match key.strip_prefix('#') {
			Some(name) => {
				let source = responses.iter().find(|response| response[2] == value["resultOf"]).expect("a reference");
				out.insert(name.into(), source[1].pointer(value["path"].as_str().unwrap()).cloned().unwrap());
			}
			None => {
				out.insert(key.clone(), value.clone());
			}
		}
	}
	Value::Object(out)
}

/// The session Kite gives: its app capability (with what the composer follows) only on a Kite that keeps a draft's
/// Message-ID.
fn session_document(keeps_message_id: bool, undo: u64) -> Value {
	let mut capabilities = json!({ CORE: { "maxCallsInRequest": 32, "maxSizeUpload": 1_500_000 }, MAIL: {} });
	if keeps_message_id {
		capabilities[KITE_APP] = json!({ "modules": [], "compose": { "draftMessageId": true, "undoSendSeconds": undo, "confirmSuppressed": true } });
	}
	json!({
		"capabilities": capabilities,
		"accounts": { "u1": { "name": "ada@kite.example", "isPersonal": true, "isReadOnly": false } },
		"primaryAccounts": { MAIL: "u1" },
		"username": "ada@kite.example",
		"apiUrl": API,
		"downloadUrl": "https://kite.example/jmap/download/{accountId}/{blobId}/{name}?type={type}",
		"uploadUrl": "https://kite.example/jmap/upload/{accountId}",
		"state": "s1",
	})
}

struct World {
	kite: Arc<Mutex<Kite>>,
	client: JmapClient,
	cache: rusqlite::Connection,
	outbox: Outbox,
	drafts: DraftStore,
	task: ComposeSync,
	events: Arc<Mutex<Vec<SyncEvent>>>,
	notify: Notify,
	now: i64,
	directory: PathBuf,
}

impl World {
	fn new(name: &str, keeps_message_id: bool) -> World {
		let directory = std::env::temp_dir().join(format!("kite-compose-{name}-{}", crate::compose::new_draft_id()));
		std::fs::create_dir_all(&directory).unwrap();
		let identities = vec![
			json!({ "id": "m1~owner@example.com", "name": "Owner", "email": "owner@example.com" }),
			json!({ "id": "m2~sales@example.com", "name": "Sales", "email": "sales@example.com" }),
		];
		let kite = Arc::new(Mutex::new(Kite { keeps_message_id, identities, undo: 10, ..Kite::default() }));
		let transport = Arc::new(FakeTransport::default());
		let server = kite.clone();
		transport.on(Method::Post, API, move |request: &Request| {
			let body: Value = serde_json::from_slice(request.body.as_deref().unwrap()).unwrap();
			let mut kite = server.lock().unwrap();
			if std::mem::take(&mut kite.no_connection) {
				return Err(HttpError::Network("offline".into()));
			}
			if kite.unavailable {
				return Ok(answer(503, json!({})));
			}
			if std::mem::take(&mut kite.drop_request) {
				return Err(HttpError::Timeout("no answer".into()));
			}
			let destroys = body["methodCalls"].as_array().unwrap().iter().any(|call| call[1].get("destroy").is_some());
			if destroys && std::mem::take(&mut kite.drop_destroy) {
				return Err(HttpError::Timeout("no answer".into()));
			}
			if destroys && kite.destroy_unavailable {
				return Ok(answer(503, json!({})));
			}
			if let Some(during) = kite.during.take() {
				during();
			}
			let response = kite.handle(&body);
			if std::mem::take(&mut kite.lose_answer) {
				return Err(HttpError::Dropped("connection reset".into()));
			}
			Ok(answer(200, response))
		});
		let server = kite.clone();
		transport.on(Method::Get, "https://kite.example/api/suppressions", move |_: &Request| {
			let kite = server.lock().unwrap();
			if kite.suppressions_unavailable {
				return Ok(answer(503, json!({ "error": "busy" })));
			}
			let list: Vec<Value> = kite
				.suppressions
				.iter()
				.enumerate()
				.map(|(index, address)| json!({ "id": format!("s{index}"), "address": address, "reason": "bounce" }))
				.collect();
			Ok(answer(200, json!({ "suppressions": list })))
		});
		let server = kite.clone();
		transport.on(Method::Post, "https://kite.example/jmap/upload/u1", move |request: &Request| {
			let mut kite = server.lock().unwrap();
			if let Some(status) = kite.upload_status {
				return Ok(answer(status, json!({ "type": "about:blank", "status": status })));
			}
			kite.upload_count += 1;
			let blob_id = format!("up~upl_{}", kite.upload_count);
			kite.uploads.push((blob_id.clone(), request.body.clone().unwrap_or_default()));
			if std::mem::take(&mut kite.lose_upload) {
				return Err(HttpError::Dropped("connection reset".into()));
			}
			Ok(answer(201, json!({ "accountId": "u1", "blobId": blob_id, "type": "x", "size": 0 })))
		});
		let server = kite.clone();
		transport.on(Method::Get, "https://kite.example/jmap/download/u1/*", move |request: &Request| {
			let path = request.url.split('?').next().unwrap();
			let blob_id = path.split('/').nth(6).unwrap().replace("%7E", "~");
			let kite = server.lock().unwrap();
			if let Some((_, status)) = kite.blob_status.iter().find(|(blob, _)| *blob == blob_id) {
				return Ok(answer(*status, json!({})));
			}
			match kite.blobs.iter().find(|(blob, _)| *blob == blob_id) {
				Some((_, bytes)) => Ok(crate::http::Response { status: 200, headers: Vec::new(), body: bytes.clone() }),
				None => Ok(answer(404, json!({}))),
			}
		});
		let server = kite.clone();
		transport.on(Method::Get, "https://kite.example/jmap/session", move |_: &Request| {
			let kite = server.lock().unwrap();
			Ok(answer(200, session_document(kite.keeps_message_id, kite.undo)))
		});
		let session = Session::parse(&session_document(keeps_message_id, 10)).unwrap();
		let client = JmapClient::with_session(transport, Arc::new(StaticCredentials("at".into())), session);
		let cache = crate::store::Store::open(&directory.join("mail.sqlite"), false).unwrap().conn;
		cache
			.execute_batch(
				"INSERT INTO mailbox (key, id, address, name, color, position) VALUES
				   (1, 'm1', 'owner@example.com', 'Owner', 0, 0), (2, 'm2', 'sales@example.com', 'Sales', 1, 1);
				 INSERT INTO message (key, id, mailbox_key, thread_id, folder, direction, from_name, from_addr, to_addr,
				   subject, snippet, received_at, read, starred, has_attachment)
				 VALUES (10, 'msg-1', 1, 't1', 'received', 'inbound', 'Sam', 'sam@sender.test',
				   'owner@example.com, ann@other.test', 'Plans', 'Shall we meet?', 1797327000, 1, 0, 0);",
			)
			.unwrap();
		let events = Arc::new(Mutex::new(Vec::new()));
		let sink = events.clone();
		let notify: Notify = Arc::new(move |event| sink.lock().unwrap().push(event));
		let path = directory.join("drafts.sqlite");
		World {
			kite,
			client,
			cache,
			outbox: Outbox::open(&directory.join("outbox.sqlite")).unwrap(),
			drafts: DraftStore::open(&path).unwrap(),
			task: ComposeSync::new(path),
			events,
			notify,
			now: 1_000,
			directory,
		}
		.refreshed()
	}

	/// The task's first step reads what the composer offers; the tests start after it.
	fn refreshed(mut self) -> World {
		assert!(self.step().unwrap());
		self.kite.lock().unwrap().requests.clear();
		self.events.lock().unwrap().clear();
		self
	}

	/// A command from the composer.
	fn tell(&mut self, command: Value) {
		let World { client, cache, outbox, notify, now, task, .. } = self;
		let mut context =
			DomainContext { client: Some(client), db: cache, outbox, notify, paused: false, due: false, now: *now };
		task.handle(command, &mut context).unwrap();
	}

	fn start(&mut self) {
		let World { client, cache, outbox, notify, now, task, .. } = self;
		let mut context =
			DomainContext { client: Some(client), db: cache, outbox, notify, paused: false, due: false, now: *now };
		task.start(&mut context).unwrap();
	}

	/// What the composer does: writes the fields and tells the task.
	fn type_text(&mut self, draft: &Draft, text: &str) -> Draft {
		let mut fields: Fields = self.drafts.get(&draft.id).unwrap().unwrap().fields();
		fields.text = text.into();
		fields.html = format!("<div>{text}</div>");
		let written = self.drafts.write(&draft.id, &fields, self.now * 1000).unwrap().unwrap();
		self.tell(changed(&draft.id));
		written
	}

	fn step(&mut self) -> Outcome<bool> {
		let World { client, cache, outbox, notify, now, task, .. } = self;
		let mut context =
			DomainContext { client: Some(client), db: cache, outbox, notify, paused: false, due: false, now: *now };
		task.step(&mut context)
	}

	/// Works through what is due, then moves the clock past the backoff, `rounds` times.
	fn wait_out(&mut self, rounds: usize) {
		for _ in 0..rounds {
			for _ in 0..4 {
				if !matches!(self.step(), Ok(true)) {
					break;
				}
			}
			self.now += 3_600;
		}
	}

	/// Steps until nothing is due now.
	fn settle(&mut self) {
		for _ in 0..10 {
			if !self.step().unwrap() {
				return;
			}
		}
		panic!("still working after ten steps");
	}

	fn copies(&self) -> Vec<Copy> {
		self.kite.lock().unwrap().copies.clone()
	}

	fn notices(&self) -> Vec<Value> {
		self.events
			.lock()
			.unwrap()
			.iter()
			.filter_map(|event| match event {
				SyncEvent::DomainNotice(NAME, value) => Some(value.clone()),
				_ => None,
			})
			.collect()
	}
}

impl Drop for World {
	fn drop(&mut self) {
		std::fs::remove_dir_all(&self.directory).ok();
	}
}

fn new_draft(world: &World) -> Draft {
	let mut draft = Draft::new("m1", "Owner <owner@example.com>", world.now * 1000);
	draft.to = "Sam <sam@sender.test>, not an address".into();
	draft.subject = "Hello".into();
	world.drafts.insert(&draft, None).unwrap();
	draft
}

/// A draft is saved a few seconds after the last change, as one copy in the mailbox's Drafts with its own
/// Message-ID; every later save replaces that copy, so Kite holds one, the newest.
#[test]
fn a_draft_is_saved_after_a_pause_and_each_save_replaces_the_last() {
	let mut world = World::new("save", true);
	let draft = new_draft(&world);
	world.type_text(&draft, "First");
	assert!(!world.step().unwrap(), "not before the pause");
	world.now += save_after();
	world.settle();
	let copies = world.copies();
	assert_eq!(copies.len(), 1);
	let email = &copies[0].email;
	assert_eq!(copies[0].mailbox, "m1~drafts");
	assert_eq!(email["messageId"], json!([draft.message_id]));
	assert_eq!(email["from"], json!([{ "name": "Owner", "email": "owner@example.com" }]));
	assert_eq!(email["to"], json!([{ "name": "Sam", "email": "sam@sender.test" }]), "only what is an address");
	assert_eq!(email["subject"], "Hello");
	assert_eq!(email["bodyValues"]["text"]["value"], "First");
	assert_eq!(email["bodyValues"]["html"]["value"], "<div>First</div>");
	let saved = world.drafts.get(&draft.id).unwrap().unwrap();
	assert_eq!((saved.saved_revision, saved.server_id.as_deref()), (1, Some("srv-1")));
	assert!(world.outbox.pending(NAME).unwrap().is_empty());

	world.type_text(&draft, "Second");
	world.now += save_after();
	world.settle();
	let copies = world.copies();
	assert_eq!(copies.len(), 1, "the first copy was replaced");
	assert_eq!(
		(copies[0].id.as_str(), copies[0].email["bodyValues"]["text"]["value"].as_str()),
		("srv-2", Some("Second"))
	);
	let requests = world.kite.lock().unwrap().requests.clone();
	assert_eq!(requests.len(), 3, "one request for the first save, two for the second");
	let save = requests[1]["methodCalls"].as_array().unwrap();
	assert_eq!((save[0][0].as_str(), save[1][0].as_str()), (Some("Email/query"), Some("Email/set")));
	assert!(save[1][1].get("destroy").is_none() && save[1][1].get("#destroy").is_none(), "nothing destroyed yet");
	assert_eq!(requests[2]["methodCalls"][0], json!(["Email/set", { "accountId": "u1", "destroy": ["srv-1"] }, "x"]));
	assert_eq!(world.notices().last().unwrap(), &json!({ "draft": draft.id, "saved": 2 }));
}

/// A save whose answer was lost (it was done on Kite) is not counted; the next save replaces whatever it left, so Kite
/// still ends with one copy. A request lost before it arrived is simply made again.
#[test]
fn a_lost_answer_never_leaves_two_copies() {
	let mut world = World::new("lost", true);
	let draft = new_draft(&world);
	world.type_text(&draft, "First");
	world.now += save_after();
	world.kite.lock().unwrap().lose_answer = true;
	assert!(world.step().is_err(), "the engine backs the task off");
	assert_eq!(world.copies().len(), 1, "made on Kite, answer lost");
	assert!(world.drafts.get(&draft.id).unwrap().unwrap().unsaved());
	world.kite.lock().unwrap().drop_request = true;
	assert!(world.step().is_err());
	world.settle();
	let copies = world.copies();
	assert_eq!(copies.len(), 1, "one copy, never two");
	assert_eq!(copies[0].id, "srv-2");
	assert_eq!(world.drafts.get(&draft.id).unwrap().unwrap().server_id.as_deref(), Some("srv-2"));
}

/// A save whose lookup failed while its create went through asks the lookup again on its own: the copy a lost
/// answer left is still found and destroyed.
#[test]
fn a_failed_lookup_is_asked_again() {
	let mut world = World::new("lookup-again", true);
	let draft = new_draft(&world);
	world.type_text(&draft, "First");
	world.now += save_after();
	world.kite.lock().unwrap().lose_answer = true;
	assert!(world.step().is_err());
	assert_eq!(world.copies().len(), 1, "made on Kite, answer lost");
	world.kite.lock().unwrap().fail_query = 1;
	world.settle();
	assert_eq!(world.copies().iter().map(|copy| copy.id.as_str()).collect::<Vec<_>>(), ["srv-2"], "one copy");
	let queries = world
		.kite
		.lock()
		.unwrap()
		.requests
		.iter()
		.filter(|request| request["methodCalls"].as_array().unwrap().iter().all(|call| call[0] == "Email/query"))
		.count();
	assert_eq!(queries, 1, "the lookup asked on its own once");
}

/// On a Kite that does not keep a draft's Message-ID, the copy saved last is destroyed by its id.
#[test]
fn an_older_kite_replaces_the_last_copy_by_its_id() {
	let mut world = World::new("older", false);
	let draft = new_draft(&world);
	world.type_text(&draft, "First");
	world.now += save_after();
	world.settle();
	world.type_text(&draft, "Second");
	world.now += save_after();
	world.settle();
	assert_eq!(world.copies().iter().map(|copy| copy.id.as_str()).collect::<Vec<_>>(), ["srv-2"]);
	let requests = world.kite.lock().unwrap().requests.clone();
	assert_eq!(requests[1]["methodCalls"].as_array().unwrap().len(), 1, "the create alone");
	assert_eq!(requests[2]["methodCalls"][0], json!(["Email/set", { "accountId": "u1", "destroy": ["srv-1"] }, "x"]));
}

/// Kite refuses a new version of a draft it already holds: the version before stays on Kite (nothing is destroyed
/// before the new one exists), and the text here.
#[test]
fn a_refused_version_keeps_the_one_before_on_kite() {
	let mut world = World::new("refused-version", true);
	let draft = new_draft(&world);
	world.type_text(&draft, "First");
	world.now += save_after();
	world.settle();
	world.kite.lock().unwrap().refuse = Some(json!({ "type": "tooLarge" }));
	world.type_text(&draft, "Second");
	world.now += save_after();
	world.settle();
	let copies = world.copies();
	assert_eq!(copies.len(), 1);
	assert_eq!(copies[0].email["bodyValues"]["text"]["value"], "First", "the version before is kept");
	let kept = world.drafts.get(&draft.id).unwrap().unwrap();
	assert_eq!((kept.text.as_str(), kept.unsaved()), ("Second", true));
	assert_eq!(kept.error.as_deref(), Some("The draft is too large."));
}

/// A taken-over message of Kite's Drafts is not destroyed when the first save is refused.
#[test]
fn a_refused_first_save_keeps_the_message_it_took_over() {
	let mut world = World::new("refused-over", true);
	world.kite.lock().unwrap().copies.push(Copy {
		id: "msg-old".into(),
		message_id: None,
		mailbox: "m1~drafts".into(),
		email: json!({}),
	});
	let draft = Draft::new("m1", "owner@example.com", world.now * 1000);
	world.drafts.insert(&draft, Some("msg-old")).unwrap();
	world.kite.lock().unwrap().refuse = Some(json!({ "type": "forbidden" }));
	world.type_text(&draft, "Edited");
	world.now += save_after();
	world.settle();
	assert_eq!(world.copies().iter().map(|copy| copy.id.as_str()).collect::<Vec<_>>(), ["msg-old"]);
	assert_eq!(world.drafts.replaces(&draft.id).unwrap().as_deref(), Some("msg-old"));
}

/// The new version exists but the destroy of the one before is lost: what is left to destroy is kept in the draft's
/// row (written with the new version's id) and destroyed by the next run, without saving the draft again.
#[test]
fn a_lost_destroy_is_made_by_the_next_run() {
	let mut world = World::new("lost-destroy", true);
	let draft = new_draft(&world);
	world.type_text(&draft, "First");
	world.now += save_after();
	world.settle();
	world.type_text(&draft, "Second");
	world.now += save_after();
	world.kite.lock().unwrap().drop_destroy = true;
	assert!(world.step().is_err(), "the engine backs the task off");
	assert_eq!(world.copies().iter().map(|copy| copy.id.as_str()).collect::<Vec<_>>(), ["srv-1", "srv-2"]);
	assert_eq!(world.drafts.tidy(&draft.id).unwrap(), ["srv-1"]);
	assert_eq!(world.drafts.waiting().unwrap(), std::slice::from_ref(&draft.id), "kept across a restart");
	assert!(!world.drafts.get(&draft.id).unwrap().unwrap().unsaved(), "Second is on Kite");
	let made = world.kite.lock().unwrap().requests.len();
	world.settle();
	assert_eq!(world.copies().iter().map(|copy| copy.id.as_str()).collect::<Vec<_>>(), ["srv-2"]);
	let requests = world.kite.lock().unwrap().requests.clone();
	assert_eq!(requests.len(), made + 1, "the destroy alone");
	assert_eq!(requests[made]["methodCalls"][0][1]["destroy"], json!(["srv-1"]));
	assert!(world.outbox.pending(NAME).unwrap().is_empty());
	assert!(world.drafts.tidy(&draft.id).unwrap().is_empty());
}

/// A draft deleted while a destroy was still to be made destroys that copy too.
#[test]
fn deleting_also_destroys_what_a_save_left() {
	let mut world = World::new("lost-then-deleted", false);
	let draft = new_draft(&world);
	world.type_text(&draft, "First");
	world.now += save_after();
	world.settle();
	world.type_text(&draft, "Second");
	world.now += save_after();
	world.kite.lock().unwrap().drop_destroy = true;
	assert!(world.step().is_err());
	assert!(world.drafts.discard(&draft.id, world.now * 1000).unwrap());
	world.tell(now(&draft.id));
	world.settle();
	assert!(world.copies().is_empty(), "both copies destroyed");
	assert!(world.outbox.pending(NAME).unwrap().is_empty());
}

/// Kite refuses to destroy a deleted draft's copy: the delete is kept and tried again, never forgotten.
#[test]
fn a_refused_delete_is_kept_and_made_later() {
	let mut world = World::new("refused-delete", true);
	let draft = new_draft(&world);
	world.type_text(&draft, "First");
	world.now += save_after();
	world.settle();
	world.kite.lock().unwrap().refuse_destroy = Some(json!({ "type": "forbidden" }));
	assert!(world.drafts.discard(&draft.id, world.now * 1000).unwrap());
	world.tell(now(&draft.id));
	world.settle();
	assert_eq!(world.copies().len(), 1, "Kite kept it");
	assert!(world.drafts.discarded(&draft.id).unwrap().is_some(), "still to be deleted");
	assert_eq!(world.outbox.attempts(&draft.id).unwrap(), 1);
	world.kite.lock().unwrap().refuse_destroy = None;
	world.now += crate::outbox::retry_delay(1);
	world.settle();
	assert!(world.copies().is_empty());
	assert!(world.drafts.discarded(&draft.id).unwrap().is_none(), "forgotten once Kite confirmed it");
	assert!(world.outbox.pending(NAME).unwrap().is_empty());
}

/// A save refused many times and then deleted: the deletion gets tries of its own, kept across its own refusals.
#[test]
fn a_delete_does_not_inherit_the_saves_refusals() {
	let mut world = World::new("delete-budget", true);
	let draft = new_draft(&world);
	world.type_text(&draft, "First");
	world.now += save_after();
	world.settle();
	world.kite.lock().unwrap().refuse_destroy = Some(json!({ "type": "forbidden" }));
	assert!(world.drafts.discard(&draft.id, world.now * 1000).unwrap());
	world.tell(now(&draft.id));
	world.outbox.execute_for_test("UPDATE action SET attempts = 7").unwrap();
	world.settle();
	assert_eq!(world.outbox.attempts(&draft.id).unwrap(), 1, "counted from the start");
	world.now += crate::outbox::retry_delay(1);
	world.settle();
	assert_eq!(world.outbox.attempts(&draft.id).unwrap(), 2, "its own refusals still count");
	assert!(world.drafts.discarded(&draft.id).unwrap().is_some());
}

/// Kite saves the new version but refuses to destroy the one before: the work stays queued with its reason, and
/// the earlier copy is destroyed by a later try without saving again.
#[test]
fn a_refused_tidy_is_tried_again() {
	let mut world = World::new("refused-tidy", true);
	let draft = new_draft(&world);
	world.type_text(&draft, "First");
	world.now += save_after();
	world.settle();
	world.kite.lock().unwrap().refuse_destroy = Some(json!({ "type": "forbidden" }));
	world.type_text(&draft, "Second");
	world.now += save_after();
	world.settle();
	assert_eq!(world.copies().len(), 2);
	assert_eq!(world.drafts.tidy(&draft.id).unwrap(), ["srv-1"]);
	assert_eq!(world.outbox.attempts(&draft.id).unwrap(), 1);
	world.kite.lock().unwrap().refuse_destroy = None;
	world.now += crate::outbox::retry_delay(1);
	world.settle();
	assert_eq!(world.copies().iter().map(|copy| copy.id.as_str()).collect::<Vec<_>>(), ["srv-2"]);
	assert!(world.drafts.tidy(&draft.id).unwrap().is_empty());
	assert!(world.outbox.pending(NAME).unwrap().is_empty());
}

/// A Cc the person changed while the parent's headers were on their way is theirs: resolving keeps it.
#[test]
fn resolving_never_overwrites_a_cc_the_person_changed() {
	let mut world = World::new("reply-edited", true);
	world.kite.lock().unwrap().parents.push(json!({
		"id": "msg-1",
		"messageId": ["p@sender.test"],
		"to": [{ "email": "owner@example.com" }, { "email": "ann@other.test" }],
		"cc": [{ "name": "Bo", "email": "bo@x.test" }],
	}));
	let (parent, mailbox, address) = reply::load_parent(&world.cache, "msg-1").unwrap().unwrap();
	let own = reply::own_addresses(&world.cache).unwrap();
	let draft = reply::start(Kind::ReplyAll, &parent, &own, &mailbox, &address, world.now * 1000);
	world.drafts.insert(&draft, None).unwrap();
	let mut fields = draft.fields();
	fields.cc = "pat@x.test".into();
	world.drafts.write(&draft.id, &fields, world.now * 1000).unwrap();
	world.tell(now(&draft.id));
	world.now += save_after();
	world.settle();
	assert_eq!(world.copies()[0].email["cc"], json!([{ "name": "", "email": "pat@x.test" }]));
	assert_eq!(world.copies()[0].email["inReplyTo"], json!(["p@sender.test"]));
	assert!(world.notices().iter().all(|notice| notice.get("cc").is_none()), "the composer is not told");
}

/// A reply goes from the address the sent message answered went from; when Kite no longer lets this user send as it,
/// the draft takes the mailbox's own address and is saved at once, and the composer is told.
#[test]
fn a_refused_from_falls_back_to_the_mailboxs_address() {
	let mut world = World::new("refused-from", true);
	world.kite.lock().unwrap().refuse_from = Some("sales@example.com".into());
	let mut draft = Draft::new("m1", "Sales <sales@example.com>", world.now * 1000);
	draft.to = "sam@sender.test".into();
	world.drafts.insert(&draft, None).unwrap();
	world.type_text(&draft, "Yes");
	world.now += save_after();
	world.settle();
	let copies = world.copies();
	assert_eq!(copies.len(), 1);
	assert_eq!(copies[0].email["from"], json!([{ "name": "Owner", "email": "owner@example.com" }]));
	let kept = world.drafts.get(&draft.id).unwrap().unwrap();
	assert!(!kept.unsaved() && kept.error.is_none());
	assert!(world.notices().contains(
		&json!({ "draft": draft.id, "from": "Owner <owner@example.com>", "was": "Sales <sales@example.com>" })
	));
	// The mailbox's own address refused too: said, not changed again.
	world.kite.lock().unwrap().refuse_from = Some("owner@example.com".into());
	world.type_text(&draft, "Yes, at ten");
	world.now += save_after();
	world.settle();
	let kept = world.drafts.get(&draft.id).unwrap().unwrap();
	assert_eq!(kept.from, "Owner <owner@example.com>");
	assert_eq!(kept.error.as_deref(), Some("You cannot send as this address"));
}

/// Kite refuses the draft: the text stays here, the composer is told why, and the save is tried again later with
/// the outbox's backoff.
#[test]
fn a_refused_draft_keeps_its_text_and_says_why() {
	let mut world = World::new("refused", true);
	let draft = new_draft(&world);
	world.kite.lock().unwrap().refuse =
		Some(json!({ "type": "forbidden", "description": "You do not have permission to send from this mailbox" }));
	world.type_text(&draft, "Keep me");
	world.now += save_after();
	world.settle();
	let kept = world.drafts.get(&draft.id).unwrap().unwrap();
	assert_eq!(kept.text, "Keep me");
	assert!(kept.unsaved());
	assert_eq!(kept.error.as_deref(), Some("You do not have permission to send from this mailbox"));
	assert_eq!(
		world.notices().last().unwrap(),
		&json!({ "draft": draft.id, "error": "You do not have permission to send from this mailbox" })
	);
	assert_eq!(world.outbox.attempts(&draft.id).unwrap(), 1);
	world.kite.lock().unwrap().refuse = None;
	world.now += crate::outbox::retry_delay(1);
	world.settle();
	let saved = world.drafts.get(&draft.id).unwrap().unwrap();
	assert!(!saved.unsaved() && saved.error.is_none());
	assert_eq!(world.copies().len(), 1);
}

/// A reply all reads the headers of the message it answers before its first save: the threading goes with the
/// draft, and the Cc the person has not touched gets everyone else on the original's Cc (the composer is told).
#[test]
fn a_reply_reads_its_parents_headers_before_the_first_save() {
	let mut world = World::new("reply", true);
	world.kite.lock().unwrap().parents.push(json!({
		"id": "msg-1",
		"messageId": ["p@sender.test"],
		"references": ["root@sender.test"],
		"to": [{ "name": "Owner", "email": "owner@example.com" }, { "email": "ann@other.test" }],
		"cc": [{ "name": "Bo", "email": "bo@x.test" }, { "email": "sales@example.com" }],
	}));
	let (parent, mailbox, address) = reply::load_parent(&world.cache, "msg-1").unwrap().unwrap();
	assert_eq!((mailbox.as_str(), address.as_str()), ("m1", "owner@example.com"));
	let own = reply::own_addresses(&world.cache).unwrap();
	let draft = reply::start(Kind::ReplyAll, &parent, &own, &mailbox, &address, world.now * 1000);
	world.drafts.insert(&draft, None).unwrap();
	assert_eq!(draft.cc, "ann@other.test");
	world.tell(now(&draft.id));
	world.type_text(&draft, "Yes");
	world.now += save_after();
	world.settle();
	let email = world.copies()[0].email.clone();
	assert_eq!(email["inReplyTo"], json!(["p@sender.test"]));
	assert_eq!(email["references"], json!(["root@sender.test", "p@sender.test"]));
	assert_eq!(email["cc"], json!([{ "name": "", "email": "ann@other.test" }, { "name": "Bo", "email": "bo@x.test" }]));
	assert!(
		world.notices().contains(
			&json!({ "draft": draft.id, "cc": "ann@other.test, Bo <bo@x.test>", "opened": "ann@other.test" })
		)
	);
}

/// An answer quotes the original's body, never its preview: until the body is fetched the parent says so, and the
/// composer waits for it.
#[test]
fn the_preview_never_stands_in_for_the_original() {
	let world = World::new("pending-body", true);
	let (parent, _, _) = reply::load_parent(&world.cache, "msg-1").unwrap().unwrap();
	assert!(parent.pending);
	assert_eq!((parent.text.as_str(), parent.html.as_deref()), ("", None), "not the preview");
	world
		.cache
		.execute_batch(
			"INSERT INTO body (message_key, html, text) VALUES (10, '<p>Shall we meet at ten?</p>', 'Shall we meet at ten?');
			 UPDATE message SET body_state = 1 WHERE key = 10;",
		)
		.unwrap();
	let (parent, _, _) = reply::load_parent(&world.cache, "msg-1").unwrap().unwrap();
	assert!(!parent.pending);
	assert_eq!(parent.text, "Shall we meet at ten?");
	// Kite could not give the body: the answer goes without a quote rather than wait for ever.
	world.cache.execute_batch("DELETE FROM body; UPDATE message SET body_state = 2 WHERE key = 10;").unwrap();
	let (parent, _, _) = reply::load_parent(&world.cache, "msg-1").unwrap().unwrap();
	assert!(!parent.pending && parent.text.is_empty());
}

/// Deleting a draft that Kite holds destroys every copy there, then forgets it here; the message of Kite's Drafts a
/// draft took over is destroyed by its first save.
#[test]
fn deleting_destroys_the_copies_and_a_taken_over_draft_replaces_its_message() {
	let mut world = World::new("discard", true);
	world.kite.lock().unwrap().copies.push(Copy {
		id: "msg-old".into(),
		message_id: None,
		mailbox: "m1~drafts".into(),
		email: json!({}),
	});
	let draft = Draft::new("m1", "owner@example.com", world.now * 1000);
	world.drafts.insert(&draft, Some("msg-old")).unwrap();
	world.type_text(&draft, "Edited");
	world.now += save_after();
	world.settle();
	assert_eq!(world.copies().iter().map(|copy| copy.id.as_str()).collect::<Vec<_>>(), ["srv-1"]);
	assert_eq!(world.drafts.replaces(&draft.id).unwrap(), None);

	assert!(world.drafts.discard(&draft.id, world.now * 1000).unwrap());
	world.tell(now(&draft.id));
	world.settle();
	assert!(world.copies().is_empty());
	assert!(world.drafts.discarded(&draft.id).unwrap().is_none(), "forgotten here");
	assert!(world.outbox.pending(NAME).unwrap().is_empty());
}

/// The app stopped after the composer wrote a change but before the task heard of it: at the next start the task
/// queues it, and it is saved.
#[test]
fn a_change_the_task_never_heard_of_is_saved_after_a_restart() {
	let mut world = World::new("restart", true);
	let draft = new_draft(&world);
	let mut fields = draft.fields();
	fields.text = "Written before the crash".into();
	world.drafts.write(&draft.id, &fields, 1).unwrap();
	assert!(!world.step().unwrap(), "nothing queued yet");
	world.start();
	world.settle();
	assert_eq!(world.copies()[0].email["bodyValues"]["text"]["value"], "Written before the crash");
}

/// A change made while a save is out is saved after the usual pause, not lost.
#[test]
fn a_change_while_saving_is_saved_next() {
	let mut world = World::new("racing", true);
	let draft = new_draft(&world);
	world.type_text(&draft, "One");
	world.now += save_after();
	// The composer writes again while the request is out.
	let path = world.directory.join("drafts.sqlite");
	let id = draft.id.clone();
	let mut fields = draft.fields();
	fields.text = "Two".into();
	world.kite.lock().unwrap().during = Some(Box::new(move || {
		DraftStore::open(&path).unwrap().write(&id, &fields, 2).unwrap();
	}));
	assert!(world.step().unwrap());
	assert_eq!(world.copies()[0].email["bodyValues"]["text"]["value"], "One");
	let kept = world.drafts.get(&draft.id).unwrap().unwrap();
	assert!(kept.unsaved(), "the save of One does not count for Two");
	assert_eq!(kept.server_id.as_deref(), Some("srv-1"));
	assert!(!world.step().unwrap(), "Two waits for the pause");
	// The composer tells the task, which saves after the pause.
	world.tell(changed(&draft.id));
	world.now += save_after();
	world.settle();
	assert_eq!(world.copies()[0].email["bodyValues"]["text"]["value"], "Two");
	assert!(!world.drafts.get(&draft.id).unwrap().unwrap().unsaved());
}

#[test]
fn only_a_refused_address_is_a_refused_from() {
	let refused = |error: Value| answer_of("Email/set", json!({ "notCreated": { "d": error } }));
	assert!(from_refused(&[refused(json!({
		"type": "forbidden", "description": "Sender address does not match the selected mailbox"
	}))]));
	assert!(from_refused(&[refused(json!({
		"type": "forbidden",
		"description": "Sending as a connected account works only from Kite's composer. Open the draft there, or choose another From."
	}))]));
	assert!(
		!from_refused(&[refused(json!({
			"type": "forbidden", "description": "You do not have permission to send from this mailbox"
		}))]),
		"another From would not help"
	);
	assert!(!from_refused(&[refused(json!({ "type": "forbidden" }))]), "nothing says it was the address");
	assert!(!from_refused(&[refused(json!({ "type": "invalidProperties", "description": "Bad address" }))]));
	assert!(
		!from_refused(&[Answer { name: "error".into(), args: json!({ "type": "forbidden" }), id: "s".into() }]),
		"a method error is about the app, not the From"
	);
}

fn answer_of(name: &str, args: Value) -> Answer {
	Answer { name: name.into(), args, id: "s".into() }
}

#[test]
fn answers_are_judged_by_their_own_call() {
	let answer = |name: &str, args: Value, id: &str| Answer { name: name.into(), args, id: id.into() };
	let created = answer("Email/set", json!({ "created": { "d": { "id": "srv-9" } } }), "s");
	assert_eq!(
		judge_save(std::slice::from_ref(&created), 0),
		Saved::Created { server_id: "srv-9".into(), found: None, complete: true }
	);
	let found = answer("Email/query", json!({ "ids": ["srv-7", "srv-8"] }), "q");
	assert_eq!(
		judge_save(&[found, created.clone()], 0),
		Saved::Created { server_id: "srv-9".into(), found: Some(vec!["srv-7".into(), "srv-8".into()]), complete: true }
	);
	let lookup_failed = answer("error", json!({ "type": "serverFail" }), "q");
	assert_eq!(
		judge_save(&[lookup_failed, created.clone()], 0),
		Saved::Created { server_id: "srv-9".into(), found: None, complete: true },
		"a failed lookup is not an empty one"
	);
	let method_error = answer("error", json!({ "type": "forbidden" }), "s");
	assert_eq!(judge_save(&[method_error], 0), Saved::Refused("Kite does not let this app save drafts here.".into()));
	let too_large = answer("Email/set", json!({ "notCreated": { "d": { "type": "tooLarge" } } }), "s");
	assert_eq!(judge_save(&[too_large], 0), Saved::Refused("The draft is too large.".into()));
	let lost = json!({ "notCreated": { "d": { "type": "blobNotFound", "notFound": ["up~1"] } } });
	assert_eq!(judge_save(&[answer("Email/set", lost, "s")], 1), Saved::LostUpload);
	assert_eq!(judge_save(&[], 0), Saved::Refused("Kite did not answer the save".into()));

	let holds = |count: usize| {
		answer("Email/get", json!({ "list": [{ "id": "srv-9", "attachments": vec![json!({}); count] }] }), "g")
	};
	assert_eq!(
		judge_save(&[created.clone(), holds(1)], 2),
		Saved::Created { server_id: "srv-9".into(), found: None, complete: false },
		"Kite left a file out"
	);
	assert_eq!(
		judge_save(&[created.clone(), holds(2)], 2),
		Saved::Created { server_id: "srv-9".into(), found: None, complete: true }
	);
	assert_eq!(
		judge_save(std::slice::from_ref(&created), 2),
		Saved::Created { server_id: "srv-9".into(), found: None, complete: true },
		"no answer cannot tell"
	);

	let ids = vec!["a".to_string(), "b".to_string(), "c".to_string()];
	let tidy = answer(
		"Email/set",
		json!({ "destroyed": ["a"], "notDestroyed": { "b": { "type": "notFound" }, "c": { "type": "forbidden" } } }),
		"x",
	);
	assert_eq!(still_there(std::slice::from_ref(&tidy), &ids), ["c"], "only what Kite did not confirm gone");
	assert_eq!(still_there(&[answer("error", json!({ "type": "serverFail" }), "x")], &ids), ids);
	assert_eq!(still_there(&[], &ids), ids, "no answer confirms nothing");

	let calls = vec![
		Call::new("Email/query", json!({}), "q"),
		Call::new("Email/set", json!({}), "s"),
		Call::new("Email/set", json!({}), "x"),
	];
	let query = answer("Email/query", json!({ "ids": ["a"] }), "q");
	let by_query = answer("Email/set", json!({ "destroyed": ["a"] }), "s");
	let gone = answer("Email/set", json!({ "notDestroyed": { "b": { "type": "notFound" } } }), "x");
	assert!(all_gone(&[query.clone(), by_query.clone(), gone.clone()], &calls));
	let failed = answer("Email/set", json!({ "notDestroyed": { "b": { "type": "serverFail" } } }), "x");
	assert!(!all_gone(&[query.clone(), by_query.clone(), failed], &calls), "a copy Kite kept");
	let broken = answer("error", json!({ "type": "serverFail" }), "s");
	assert!(!all_gone(&[query.clone(), broken, gone.clone()], &calls), "a method error inside a 200");
	assert!(!all_gone(&[query, gone], &calls), "a call with no answer");
}

#[test]
fn a_save_destroys_what_came_before_it_and_never_the_new_copy() {
	let mut draft = Draft::new("m1", "owner@example.com", 0);
	draft.server_id = Some("srv-1".into());
	let found = vec!["srv-2".into(), "srv-1".into()];
	assert_eq!(earlier_copies(&draft, "srv-2", found.clone(), Some("msg-old")), ["msg-old", "srv-1"]);
	assert_eq!(earlier_copies(&draft, "srv-3", vec![], None), ["srv-1"], "by its id when the query missed it");
	assert_eq!(earlier_copies(&draft, "srv-1", vec![], None), Vec::<String>::new());
}

/// What the composer does on Send: the draft waits for the undo delay Kite gave, and the task is told.
fn press_send(world: &mut World, draft: &Draft, confirmed: &[String]) {
	let undo = world.drafts.undo_send_seconds().unwrap();
	assert!(world.drafts.queue_send(&draft.id, (world.now + undo) * 1000, confirmed).unwrap());
	world.tell(send_command(&draft.id));
}

fn sent_count(world: &World) -> usize {
	world.kite.lock().unwrap().sent.len()
}

/// What the composer offers is read when the task starts: Kite's identities, its bounced list and the undo delay.
#[test]
fn identities_the_bounced_list_and_the_undo_delay_are_read_at_start() {
	let mut world = World::new("offers", true);
	assert_eq!(world.drafts.undo_send_seconds().unwrap(), 10);
	let identities = world.drafts.identities().unwrap();
	assert_eq!(
		identities.iter().map(|identity| identity.id.as_str()).collect::<Vec<_>>(),
		["m1~owner@example.com", "m2~sales@example.com"]
	);
	world.kite.lock().unwrap().suppressions = vec!["sam@sender.test".into()];
	world.tell(refresh());
	assert!(world.step().unwrap());
	assert_eq!(world.drafts.bounced().unwrap()[0].address, "sam@sender.test");
	assert!(world.events.lock().unwrap().iter().any(|event| matches!(event, SyncEvent::DomainChanged(NAME))));
	let request = &world.kite.lock().unwrap().requests[0];
	assert_eq!(request["using"], json!([CORE, MAIL, crate::jmap::SUBMISSION]), "Identity/get names submission");
}

/// Send holds the message for the undo delay (saved at once, so Kite has this version), then sends it once, and Kite's
/// Drafts and this Mac forget it.
#[test]
fn a_send_waits_for_the_undo_delay_and_goes_once() {
	let mut world = World::new("send", true);
	let draft = new_draft(&world);
	world.type_text(&draft, "See you");
	press_send(&mut world, &draft, &[]);
	world.settle();
	assert_eq!((world.copies().len(), sent_count(&world)), (1, 0), "saved, not sent before the delay");
	world.now += 9;
	world.settle();
	assert_eq!(sent_count(&world), 0);
	world.now += 1;
	world.settle();
	assert_eq!(sent_count(&world), 1);
	let (email, submission) = world.kite.lock().unwrap().sent[0].clone();
	assert_eq!(email["bodyValues"]["text"]["value"], "See you");
	assert_eq!(submission["identityId"], "m1~owner@example.com");
	assert!(world.copies().is_empty(), "the send removed the draft from Kite's Drafts");
	assert_eq!(world.drafts.get(&draft.id).unwrap(), None);
	assert_eq!(world.notices().last().unwrap(), &json!({ "draft": draft.id, "sent": true }));
	world.now += 60;
	world.settle();
	assert_eq!(sent_count(&world), 1, "never twice");
	assert!(world.outbox.pending(NAME).unwrap().is_empty());
}

/// Undo within the delay gives the draft back to be written; nothing is sent.
#[test]
fn undo_within_the_delay_sends_nothing() {
	let mut world = World::new("undo", true);
	let draft = new_draft(&world);
	world.type_text(&draft, "Oops");
	press_send(&mut world, &draft, &[]);
	world.settle();
	assert!(world.drafts.undo_send(&draft.id).unwrap());
	world.now += 30;
	world.settle();
	assert_eq!(sent_count(&world), 0);
	let back = world.drafts.get(&draft.id).unwrap().unwrap();
	assert_eq!((back.sending, back.open), (crate::compose::Sending::No, true));
	assert_eq!(world.copies().len(), 1, "still a draft on Kite");
	assert!(world.outbox.pending(NAME).unwrap().is_empty());
}

/// A send that found no connection never reached Kite: it waits and goes with the next try, once.
#[test]
fn a_send_that_never_reached_kite_goes_with_the_next_try() {
	let mut world = World::new("offline", true);
	let draft = new_draft(&world);
	world.type_text(&draft, "Hi");
	press_send(&mut world, &draft, &[]);
	world.settle();
	world.now += 10;
	world.kite.lock().unwrap().no_connection = true;
	assert!(world.step().is_err(), "the engine backs off");
	assert_eq!(world.drafts.get(&draft.id).unwrap().unwrap().sending, crate::compose::Sending::Waiting);
	assert!(world.drafts.undo_send(&draft.id).unwrap(), "and Undo still works meanwhile");
	press_send(&mut world, &draft, &[]);
	world.now += 10;
	world.settle();
	assert_eq!(sent_count(&world), 1);
}

/// A send whose answer was lost after Kite sent it is never sent again. The copy handed to it is gone from Drafts, so it
/// was most likely sent, which nothing can prove: the person gets the draft back saying so, to look in Sent.
#[test]
fn a_lost_answer_after_the_send_is_settled_by_looking_not_by_sending_again() {
	let mut world = World::new("lost-send", true);
	let draft = new_draft(&world);
	world.type_text(&draft, "Once");
	press_send(&mut world, &draft, &[]);
	world.settle();
	world.now += 10;
	world.kite.lock().unwrap().lose_answer = true;
	assert!(world.step().is_err());
	assert_eq!(world.drafts.get(&draft.id).unwrap().unwrap().sending, crate::compose::Sending::Unknown);
	assert!(!world.drafts.undo_send(&draft.id).unwrap(), "too late for Undo");
	world.now += VERIFY_AFTER;
	world.settle();
	assert_eq!(sent_count(&world), 1, "sent once, never again");
	let back = world.drafts.get(&draft.id).unwrap().unwrap();
	assert_eq!((back.sending, back.open, back.not_sent), (crate::compose::Sending::No, true, true));
	assert_eq!(back.error.as_deref(), Some(send::PROBABLY_SENT));
	assert_eq!(
		world.notices().last().unwrap(),
		&json!({ "draft": draft.id, "error": send::PROBABLY_SENT, "reopen": true })
	);
	world.now += 60;
	world.settle();
	let requests = world.kite.lock().unwrap().requests.clone();
	let submissions = requests.iter().filter(|request| request["methodCalls"][0][0] == "EmailSubmission/set").count();
	assert_eq!(submissions, 1);
	assert!(world.outbox.pending(NAME).unwrap().is_empty());
	// Kept, it is a draft again: closing it saves it, and sending it again sends this one.
	assert!(back.unsaved() && back.server_id.is_none());
	press_send(&mut world, &back, &[]);
	world.now += 10;
	world.settle();
	assert_eq!(sent_count(&world), 2, "sent again only because the person sent it again");
}

/// A send lost on its way (it may have arrived, but did not): the draft stays in Drafts, so it was most likely not
/// sent. It is looked for a few times (Kite may still be sending it), then the person gets it back with why, and
/// decides; it is not sent again by itself.
#[test]
fn a_send_lost_on_its_way_comes_back_to_the_person() {
	let mut world = World::new("lost-way", true);
	let draft = new_draft(&world);
	world.type_text(&draft, "Maybe");
	press_send(&mut world, &draft, &[]);
	world.settle();
	// The action used tries before (refusals of earlier saves): the checks do not inherit them.
	for _ in 0..VERIFY_TRIES - 1 {
		let action = world.outbox.waiting(SAVE, &draft.id).unwrap().unwrap();
		world.outbox.refused(&[&action], "an earlier refusal", world.now).unwrap();
	}
	// Past their backoff, not yet at the next reading of the offers.
	world.now += 100;
	world.kite.lock().unwrap().drop_request = true;
	assert!(world.step().is_err());
	world.now += VERIFY_AFTER;
	world.settle();
	assert_eq!(world.drafts.get(&draft.id).unwrap().unwrap().sending, crate::compose::Sending::Unknown, "looked again");
	world.wait_out(VERIFY_TRIES as usize);
	assert_eq!(sent_count(&world), 0);
	let requests = world.kite.lock().unwrap().requests.clone();
	let checks = requests.iter().filter(|request| request["methodCalls"][0][0] == "Email/get").count();
	assert_eq!(checks, VERIFY_TRIES as usize, "checks of its own, whatever the save used before");
	let back = world.drafts.get(&draft.id).unwrap().unwrap();
	assert_eq!((back.sending, back.open), (crate::compose::Sending::No, true));
	assert_eq!(back.error.as_deref(), Some(send::MAY_NOT_HAVE_BEEN_SENT));
	assert_eq!(
		world.notices().last().unwrap(),
		&json!({ "draft": draft.id, "error": send::MAY_NOT_HAVE_BEEN_SENT, "reopen": true })
	);
	world.now += 60;
	world.settle();
	assert_eq!(sent_count(&world), 0, "nothing goes out by itself");
}

/// Kite takes a sent draft out of Drafts only once its send returned (minutes for a connected account): a copy still
/// there at the first check and gone at the next is most likely sent, not given back as unsent.
#[test]
fn a_copy_that_leaves_drafts_after_the_first_check_was_most_likely_sent() {
	let mut world = World::new("slow-send", true);
	let draft = new_draft(&world);
	world.type_text(&draft, "Slow");
	press_send(&mut world, &draft, &[]);
	world.settle();
	world.now += 10;
	world.kite.lock().unwrap().drop_request = true;
	assert!(world.step().is_err());
	world.now += VERIFY_AFTER;
	world.settle();
	assert!(world.notices().iter().all(|notice| notice.get("reopen").is_none()), "not given back at the first check");
	world.kite.lock().unwrap().copies.clear();
	world.wait_out(2);
	assert_eq!(world.drafts.get(&draft.id).unwrap().unwrap().error.as_deref(), Some(send::PROBABLY_SENT));
}

/// Signing out asks for the held sends to go now: a waiting send leaves at once, not at the end of its delay.
#[test]
fn send_now_sends_a_waiting_send_before_its_time() {
	let mut world = World::new("send-now", true);
	let draft = new_draft(&world);
	world.type_text(&draft, "Before signing out");
	press_send(&mut world, &draft, &[]);
	world.settle();
	assert_eq!(sent_count(&world), 0);
	world.tell(send_now_command());
	world.settle();
	assert_eq!(sent_count(&world), 1, "sent before the undo delay was over");
	assert!(world.drafts.held_sends().unwrap().is_empty());
}

/// Signing out discards the sends: one that was out but never reached Kite is taken back, not tried again, and a
/// waiting one that Send Now moved to now goes even while its earlier copies' cleanup was backed off.
#[test]
fn a_discarded_send_that_never_reached_kite_is_not_tried_again() {
	let mut world = World::new("discard-offline", true);
	let draft = new_draft(&world);
	world.type_text(&draft, "Discard me");
	press_send(&mut world, &draft, &[]);
	world.settle();
	world.tell(discard_sends_command(true));
	world.now += 10;
	world.kite.lock().unwrap().no_connection = true;
	world.settle();
	let back = world.drafts.get(&draft.id).unwrap().unwrap();
	assert_eq!((back.sending, back.open), (crate::compose::Sending::No, true), "taken back, shown again");
	assert!(world.outbox.pending(NAME).unwrap().is_empty(), "nothing left to try");
	world.kite.lock().unwrap().no_connection = false;
	world.tell(discard_sends_command(false));
	world.now += 3_000;
	world.settle();
	assert_eq!(sent_count(&world), 0, "never sent");
}

/// The app stopped while a send was out: at the next start the send is checked, not made again.
#[test]
fn a_send_out_when_the_app_stopped_is_checked_at_the_next_start() {
	let mut world = World::new("restart-send", false);
	let draft = new_draft(&world);
	world.type_text(&draft, "Before the crash");
	press_send(&mut world, &draft, &[]);
	world.settle();
	world.now += 5;
	world.kite.lock().unwrap().lose_answer = true;
	assert!(world.step().is_err());
	world.drafts.set_sending(&draft.id, crate::compose::Sending::Out).unwrap();
	world.task = ComposeSync::new(world.directory.join("drafts.sqlite"));
	world.start();
	world.now += VERIFY_AFTER;
	world.settle();
	assert_eq!(sent_count(&world), 1);
	let back = world.drafts.get(&draft.id).unwrap().unwrap();
	assert_eq!(back.error.as_deref(), Some(send::PROBABLY_SENT), "the copy is gone (looked up by its id)");
	let requests = world.kite.lock().unwrap().requests.clone();
	let lookups = requests.iter().filter(|request| request["methodCalls"][0][0] == "Email/get").count();
	assert_eq!(lookups, 1, "by the id of the copy sent");
}

/// Kite fails the send's method after it sent (`serverFail`): that is no refusal. The send is checked as a lost
/// answer is, and never made again.
#[test]
fn a_send_answered_with_server_fail_is_checked_not_given_back_as_refused() {
	let mut world = World::new("server-fail", true);
	let draft = new_draft(&world);
	world.type_text(&draft, "Sent, then failed");
	press_send(&mut world, &draft, &[]);
	world.settle();
	world.now += 10;
	world.kite.lock().unwrap().fail_after_send = true;
	world.settle();
	assert_eq!(world.drafts.get(&draft.id).unwrap().unwrap().sending, crate::compose::Sending::Unknown);
	assert!(world.notices().iter().all(|notice| notice.get("reopen").is_none()), "not given back as refused");
	world.kite.lock().unwrap().fail_after_send = false;
	world.now += VERIFY_AFTER;
	world.settle();
	assert_eq!(sent_count(&world), 1);
	assert_eq!(world.drafts.get(&draft.id).unwrap().unwrap().error.as_deref(), Some(send::PROBABLY_SENT));
}

/// Checks that fail (Kite unavailable) count as checks that cannot tell: after [`VERIFY_TRIES`] the draft comes back,
/// and nothing was sent again.
#[test]
fn checks_that_fail_give_the_draft_back_in_the_end() {
	let mut world = World::new("verify-fails", true);
	let draft = new_draft(&world);
	world.type_text(&draft, "Lost");
	press_send(&mut world, &draft, &[]);
	world.settle();
	world.now += 10;
	world.kite.lock().unwrap().lose_answer = true;
	assert!(world.step().is_err());
	world.kite.lock().unwrap().unavailable = true;
	world.wait_out(VERIFY_TRIES as usize + 1);
	let back = world.drafts.get(&draft.id).unwrap().unwrap();
	assert_eq!((back.sending, back.open), (crate::compose::Sending::No, true));
	assert_eq!(back.error.as_deref(), Some(send::MAY_NOT_HAVE_BEEN_SENT));
	assert!(world.outbox.pending(NAME).unwrap().is_empty());
	assert_eq!(sent_count(&world), 1, "sent the once its answer was lost, never again");
}

/// A sign-in that cannot be renewed for now (no connection to the sign-in server, the Keychain) is no sign-out: the
/// checks of a lost send count it, and the draft comes back in the end instead of staying closed.
#[test]
fn checks_count_a_sign_in_that_cannot_be_renewed() {
	struct Unavailable;
	impl crate::account::Credentials for Unavailable {
		fn access_token(&self) -> Result<String, crate::account::AuthError> {
			Err(crate::account::AuthError::Unavailable("no connection".into()))
		}
		fn refresh_after_rejection(&self, _: &str) -> Result<String, crate::account::AuthError> {
			self.access_token()
		}
		fn scopes(&self) -> Vec<String> {
			crate::oauth::APP_SCOPES.iter().map(|scope| scope.to_string()).collect()
		}
	}
	let mut world = World::new("verify-auth", true);
	let draft = new_draft(&world);
	world.type_text(&draft, "Lost");
	press_send(&mut world, &draft, &[]);
	world.settle();
	world.now += 10;
	world.kite.lock().unwrap().lose_answer = true;
	assert!(world.step().is_err());
	let (transport, session) = (world.client.transport().clone(), world.client.session.clone());
	world.client = JmapClient::with_session(transport, Arc::new(Unavailable), session);
	world.wait_out(VERIFY_TRIES as usize + 1);
	let back = world.drafts.get(&draft.id).unwrap().unwrap();
	assert_eq!((back.sending, back.open), (crate::compose::Sending::No, true));
	assert_eq!(back.error.as_deref(), Some(send::MAY_NOT_HAVE_BEEN_SENT));
	assert_eq!(sent_count(&world), 1, "never sent again");
}

/// The notice that a draft was sent goes out once the store says so, even when tidying the outbox after it fails.
#[test]
fn the_person_hears_of_a_send_even_when_the_outbox_fails_after_it() {
	let mut world = World::new("notice-first", true);
	let draft = new_draft(&world);
	world.type_text(&draft, "Hello");
	press_send(&mut world, &draft, &[]);
	world.settle();
	world.now += 10;
	let outbox = world.directory.join("outbox.sqlite");
	world.kite.lock().unwrap().during = Some(Box::new(move || {
		rusqlite::Connection::open(&outbox).unwrap().execute_batch("ALTER TABLE action RENAME TO gone").unwrap();
	}));
	assert!(world.step().is_err(), "the outbox could not be tidied");
	assert_eq!(world.drafts.get(&draft.id).unwrap(), None);
	assert_eq!(world.notices().last().unwrap(), &json!({ "draft": draft.id, "sent": true }));
}

/// Undo and Send again between the check of a send's time and its claim: the first send is not made at its time,
/// and the second goes at its own.
#[test]
fn a_send_undone_and_sent_again_goes_at_its_own_time() {
	let mut world = World::new("resend", true);
	let draft = new_draft(&world);
	world.type_text(&draft, "Again");
	press_send(&mut world, &draft, &[]);
	world.settle();
	// What the task read when the first send's time came.
	let checked = world.drafts.get(&draft.id).unwrap().unwrap();
	assert!(world.drafts.undo_send(&draft.id).unwrap());
	assert!(world.drafts.queue_send(&draft.id, (world.now + 30) * 1000, &[]).unwrap());
	world.now += 10;
	let action = world.outbox.waiting(SAVE, &draft.id).unwrap().unwrap();
	{
		let World { client, cache, outbox, notify, now, drafts, .. } = &mut world;
		let context =
			DomainContext { client: Some(client), db: cache, outbox, notify, paused: false, due: false, now: *now };
		submit(drafts, client, &context, &action, &checked, false).unwrap();
	}
	assert_eq!(sent_count(&world), 0, "not the first send's time");
	assert_eq!(world.drafts.get(&draft.id).unwrap().unwrap().sending, crate::compose::Sending::Waiting);
	world.settle();
	assert_eq!(sent_count(&world), 0);
	world.now += 20;
	world.settle();
	assert_eq!(sent_count(&world), 1, "at the second's");
}

/// A Kite whose every request to destroy the earlier copies fails (503) is bounded too: the waiting send comes back
/// saying so instead of staying closed, and nothing is sent.
#[test]
fn a_send_whose_earlier_copy_cannot_be_destroyed_at_all_comes_back() {
	let mut world = World::new("tidy-503", true);
	let draft = new_draft(&world);
	world.type_text(&draft, "First");
	world.now += save_after();
	world.settle();
	world.kite.lock().unwrap().destroy_unavailable = true;
	world.type_text(&draft, "Final");
	press_send(&mut world, &draft, &[]);
	world.wait_out(crate::outbox::MAX_ATTEMPTS as usize + 2);
	assert_eq!(sent_count(&world), 0);
	let back = world.drafts.get(&draft.id).unwrap().unwrap();
	assert_eq!((back.sending, back.open), (crate::compose::Sending::No, true));
	assert_eq!(back.error.as_deref(), Some(EARLIER_COPY_KEPT));
}

/// A refused save gives back only the send that asked for it: Undo and Send again while the save was out leave the
/// new send waiting, unrefused, and it goes at its own time.
#[test]
fn a_refused_save_never_cancels_the_send_that_replaced_it() {
	let mut world = World::new("replaced-send", true);
	let draft = new_draft(&world);
	world.type_text(&draft, "Hello");
	press_send(&mut world, &draft, &[]);
	let later = (world.now + 60) * 1000;
	let (path, id) = (world.directory.join("drafts.sqlite"), draft.id.clone());
	{
		let mut kite = world.kite.lock().unwrap();
		kite.refuse = Some(json!({ "type": "tooLarge" }));
		kite.during = Some(Box::new(move || {
			let drafts = DraftStore::open(&path).unwrap();
			assert!(drafts.undo_send(&id).unwrap());
			assert!(drafts.queue_send(&id, later, &[]).unwrap());
		}));
	}
	assert!(world.step().unwrap());
	let waiting = world.drafts.get(&draft.id).unwrap().unwrap();
	assert_eq!((waiting.sending, waiting.send_at), (crate::compose::Sending::Waiting, Some(later)));
	assert!(world.notices().iter().all(|notice| notice.get("reopen").is_none()), "the new send was not given back");
	world.kite.lock().unwrap().refuse = None;
	world.settle();
	assert_eq!(sent_count(&world), 0, "not before its own time");
	world.now += 61;
	world.settle();
	assert_eq!(sent_count(&world), 1);
}

/// A send waits for the earlier copies of its draft to go; when Kite never lets them, the draft comes back saying so,
/// and nothing is sent.
#[test]
fn a_send_whose_earlier_copy_kite_keeps_comes_back() {
	let mut world = World::new("kept-copy", true);
	let draft = new_draft(&world);
	world.type_text(&draft, "First");
	world.now += save_after();
	world.settle();
	world.kite.lock().unwrap().refuse_destroy = Some(json!({ "type": "forbidden" }));
	world.type_text(&draft, "Final");
	press_send(&mut world, &draft, &[]);
	world.wait_out(crate::outbox::MAX_ATTEMPTS as usize + 2);
	assert_eq!(sent_count(&world), 0);
	let back = world.drafts.get(&draft.id).unwrap().unwrap();
	assert_eq!((back.sending, back.open), (crate::compose::Sending::No, true));
	assert_eq!(back.error.as_deref(), Some(EARLIER_COPY_KEPT));
	assert!(world.notices().contains(&json!({ "draft": draft.id, "error": EARLIER_COPY_KEPT, "reopen": true })));
}

/// The bounced list failing to load does not hold up saving: it is tried again on its own, a minute later.
#[test]
fn a_failing_reading_of_the_offers_does_not_hold_up_saving() {
	let mut world = World::new("offers-fail", true);
	world.kite.lock().unwrap().suppressions_unavailable = true;
	world.events.lock().unwrap().clear();
	world.tell(refresh());
	let draft = new_draft(&world);
	world.type_text(&draft, "Still saved");
	world.now += save_after();
	world.settle();
	assert_eq!(world.copies().len(), 1, "saved while the bounced list failed");
	assert!(
		world.events.lock().unwrap().iter().any(|event| matches!(event, SyncEvent::DomainChanged(NAME))),
		"the identities stored are said, so open composers read them"
	);
	{
		let mut kite = world.kite.lock().unwrap();
		kite.suppressions_unavailable = false;
		kite.suppressions = vec!["sam@sender.test".into()];
	}
	world.settle();
	assert!(world.drafts.bounced().unwrap().is_empty(), "not before the retry");
	world.now += REFRESH_RETRY;
	world.settle();
	assert_eq!(world.drafts.bounced().unwrap()[0].address, "sam@sender.test");
}

/// The undo delay is the person's setting, changed on the web while the app stays connected: each reading of the
/// offers reads the session again.
#[test]
fn the_undo_delay_is_read_from_the_session_again() {
	let mut world = World::new("undo-again", true);
	assert_eq!(world.drafts.undo_send_seconds().unwrap(), 10);
	world.kite.lock().unwrap().undo = 30;
	world.tell(refresh());
	assert!(world.step().unwrap());
	assert_eq!(world.drafts.undo_send_seconds().unwrap(), 30);
	world.kite.lock().unwrap().undo = 0;
	world.tell(refresh());
	assert!(world.step().unwrap());
	assert_eq!(world.drafts.undo_send_seconds().unwrap(), 0, "no delay, as the person chose");
}

/// A send refused for a bounced recipient comes back saying who; confirmed, it goes.
#[test]
fn a_bounced_recipient_is_named_and_goes_once_confirmed() {
	let mut world = World::new("bounced", true);
	world.kite.lock().unwrap().suppressions = vec!["sam@sender.test".into()];
	let draft = new_draft(&world);
	world.type_text(&draft, "Hello again");
	press_send(&mut world, &draft, &[]);
	world.settle();
	world.now += 10;
	world.settle();
	assert_eq!(sent_count(&world), 0);
	assert_eq!(
		world.notices().last().unwrap(),
		&json!({ "draft": draft.id, "error": "Mail to these bounced before", "bounced": ["sam@sender.test"], "reopen": true })
	);
	let back = world.drafts.get(&draft.id).unwrap().unwrap();
	assert_eq!(crate::compose::unconfirmed_bounced(&back, &world.drafts.bounced().unwrap()), ["sam@sender.test"]);
	press_send(&mut world, &back, &["sam@sender.test".into()]);
	world.now += 10;
	world.settle();
	assert_eq!(sent_count(&world), 1);
	assert_eq!(world.kite.lock().unwrap().sent[0].1["confirmedSuppressed"], json!(["sam@sender.test"]));
}

/// Kite refusing the send (an address it does not let this user send as) gives the draft back with why.
#[test]
fn a_refused_send_gives_the_draft_back() {
	let mut world = World::new("refused-send", true);
	let mut draft = Draft::new("m1", "Someone <someone@else.test>", world.now * 1000);
	draft.to = "sam@sender.test".into();
	world.drafts.insert(&draft, None).unwrap();
	world.type_text(&draft, "From elsewhere");
	press_send(&mut world, &draft, &[]);
	world.now += 10;
	world.settle();
	assert_eq!(sent_count(&world), 0);
	let back = world.drafts.get(&draft.id).unwrap().unwrap();
	assert_eq!(back.error.as_deref(), Some("Kite cannot send this draft from that address."));
	assert!(back.open);
}

/// Kite refuses the version saved on Send: nothing is sent, the draft comes back with Kite's words, and the version
/// Kite held before is still in its Drafts.
#[test]
fn a_refused_last_save_gives_the_draft_back_and_keeps_the_copy_before() {
	let mut world = World::new("refused-last-save", true);
	let draft = new_draft(&world);
	world.type_text(&draft, "First");
	world.now += save_after();
	world.settle();
	world.type_text(&draft, "Final");
	world.kite.lock().unwrap().refuse = Some(json!({ "type": "tooLarge" }));
	press_send(&mut world, &draft, &[]);
	world.now += 10;
	world.settle();
	assert_eq!(sent_count(&world), 0);
	let back = world.drafts.get(&draft.id).unwrap().unwrap();
	assert_eq!(
		(back.text.as_str(), back.error.as_deref(), back.open),
		("Final", Some("The draft is too large."), true)
	);
	let copies = world.copies();
	assert_eq!(copies.len(), 1);
	assert_eq!(copies[0].email["bodyValues"]["text"]["value"], "First");
}

fn attach(world: &World, draft: &Draft, name: &str, bytes: &[u8]) -> String {
	let file = crate::compose::attachments::NewAttachment::file(name, bytes.to_vec());
	world.drafts.add_attachments(&draft.id, &[file], world.now * 1000).unwrap().ids().unwrap().remove(0)
}

/// A file is uploaded once and every save of the draft names that upload; the copy on Kite carries it.
#[test]
fn a_file_is_uploaded_once_and_named_by_every_save() {
	let mut world = World::new("attach", true);
	let draft = new_draft(&world);
	attach(&world, &draft, "plan.pdf", b"%PDF-1");
	world.type_text(&draft, "With a file");
	world.now += save_after();
	world.settle();
	let copies = world.copies();
	assert_eq!(
		copies[0].email["attachments"],
		json!([{ "blobId": "up~upl_1", "name": "plan.pdf", "type": "application/pdf", "disposition": "attachment" }])
	);
	assert_eq!(world.kite.lock().unwrap().uploads[0].1, b"%PDF-1");
	world.type_text(&draft, "Changed");
	world.now += save_after();
	world.settle();
	let copies = world.copies();
	assert_eq!((copies.len(), copies[0].email["attachments"][0]["blobId"].as_str()), (1, Some("up~upl_1")));
	assert_eq!(world.kite.lock().unwrap().upload_count, 1, "uploaded once");
}

/// Kite no longer has an upload: the save is not counted, the composer is told, and the next save uploads the file
/// again, so Kite ends with one complete copy.
#[test]
fn a_file_kite_lost_is_uploaded_again() {
	lost_file_goes_up_again("attach-lost", false);
}

/// The same with a Kite from before it refused such a draft, which saves it without the file.
#[test]
fn a_file_an_older_kite_left_out_is_uploaded_again() {
	lost_file_goes_up_again("attach-left-out", true);
}

fn lost_file_goes_up_again(name: &str, leaves_out_lost: bool) {
	let mut world = World::new(name, true);
	world.kite.lock().unwrap().leaves_out_lost = leaves_out_lost;
	let draft = new_draft(&world);
	attach(&world, &draft, "plan.pdf", b"%PDF-1");
	world.type_text(&draft, "First");
	world.now += save_after();
	world.settle();
	world.kite.lock().unwrap().uploads.clear();
	world.type_text(&draft, "Second");
	world.now += save_after();
	world.settle();
	let kept = world.drafts.get(&draft.id).unwrap().unwrap();
	assert!(kept.unsaved(), "a copy without its file does not count");
	assert_eq!(kept.error.as_deref(), Some(LOST_UPLOAD));
	assert!(world.drafts.attachments(&draft.id).unwrap()[0].blob_id.is_none());
	world.now += crate::outbox::retry_delay(1);
	world.settle();
	let copies = world.copies();
	assert_eq!(copies.len(), 1, "the copy without its file was replaced");
	assert_eq!(copies[0].email["attachments"][0]["blobId"], "up~upl_2");
	assert_eq!(copies[0].email["bodyValues"]["text"]["value"], "Second");
	assert!(!world.drafts.get(&draft.id).unwrap().unwrap().unsaved());
}

/// An upload whose answer was lost is made again; Kite keeps the first, unused.
#[test]
fn an_upload_whose_answer_was_lost_is_made_again() {
	let mut world = World::new("attach-dropped", true);
	let draft = new_draft(&world);
	attach(&world, &draft, "notes.txt", b"notes");
	world.type_text(&draft, "Text");
	world.now += save_after();
	world.kite.lock().unwrap().lose_upload = true;
	assert!(world.step().is_err(), "the engine backs the task off");
	assert!(world.copies().is_empty(), "no draft without its file");
	world.settle();
	assert_eq!(world.copies()[0].email["attachments"][0]["blobId"], "up~upl_2");
}

/// A file larger than one upload takes (one attached while the limits were larger: the store measures against those
/// it holds) is refused with its name; the draft keeps it and says why.
#[test]
fn a_file_too_large_to_upload_is_named() {
	let mut world = World::new("attach-large", true);
	let draft = new_draft(&world);
	world.drafts.set_limits(&crate::compose::attachments::Limits::default()).unwrap();
	attach(&world, &draft, "film.mov", &vec![0; 1_600_000]);
	world.type_text(&draft, "Text");
	world.now += save_after();
	world.settle();
	assert!(world.copies().is_empty());
	assert_eq!(world.kite.lock().unwrap().upload_count, 0);
	let kept = world.drafts.get(&draft.id).unwrap().unwrap();
	assert_eq!(kept.error.as_deref(), Some("film.mov is larger than Kite takes (1 MB)."));
	assert_eq!(world.drafts.attachments(&draft.id).unwrap().len(), 1);
}

/// An upload Kite refuses as too large (413) holds the draft with the file's name, and is not made again at once.
#[test]
fn an_upload_kite_refuses_as_too_large_is_named() {
	let mut world = World::new("attach-413", true);
	let draft = new_draft(&world);
	attach(&world, &draft, "scan.tiff", b"II*");
	world.type_text(&draft, "Text");
	world.now += save_after();
	world.kite.lock().unwrap().upload_status = Some(413);
	world.settle();
	assert!(world.copies().is_empty());
	let reason = "scan.tiff is larger than Kite takes.";
	assert_eq!(world.drafts.get(&draft.id).unwrap().unwrap().error.as_deref(), Some(reason));
	assert!(world.notices().contains(&json!({ "draft": draft.id, "error": reason })));
	assert!(world.notices().iter().all(|notice| notice.get("reopen").is_none()), "a draft, not a send");
}

/// A file Kite fails to take (a server error, busy) holds only its own draft: another draft is saved meanwhile, the
/// person is told, and the draft is saved with the outbox's backoff once Kite takes the file.
#[test]
fn an_upload_kite_fails_holds_only_its_own_draft() {
	let mut world = World::new("attach-busy", true);
	let busy = new_draft(&world);
	attach(&world, &busy, "plan.pdf", b"%PDF");
	world.type_text(&busy, "With a file");
	let plain = new_draft(&world);
	world.type_text(&plain, "Just text");
	world.now += save_after();
	world.kite.lock().unwrap().upload_status = Some(503);
	world.settle();
	assert_eq!(world.copies().len(), 1);
	assert!(world.drafts.get(&plain.id).unwrap().unwrap().server_id.is_some(), "the other draft is saved");
	let reason = "Kite could not take the attachment plan.pdf (503). It is tried again.";
	assert_eq!(world.drafts.get(&busy.id).unwrap().unwrap().error.as_deref(), Some(reason));
	assert!(world.notices().contains(&json!({ "draft": busy.id, "error": reason })));
	world.kite.lock().unwrap().upload_status = None;
	world.now += crate::outbox::retry_delay(1);
	world.settle();
	assert_eq!(world.copies().len(), 2);
	let saved = world.drafts.get(&busy.id).unwrap().unwrap();
	assert_eq!((saved.error.as_deref(), saved.unsaved()), (None, false));
}

/// A draft whose file Kite keeps failing says, once the outbox stops trying, when it is tried again: the next change
/// (or the next start) saves it.
#[test]
fn a_draft_whose_upload_keeps_failing_says_when_it_is_tried_again() {
	let mut world = World::new("attach-given-up", true);
	let draft = new_draft(&world);
	attach(&world, &draft, "plan.pdf", b"%PDF");
	world.type_text(&draft, "With a file");
	world.kite.lock().unwrap().upload_status = Some(503);
	world.now += save_after();
	world.wait_out(crate::outbox::MAX_ATTEMPTS as usize + 2);
	let reason = "Kite could not take the attachment plan.pdf (503). It is tried again when you change the draft, or \
		when the app starts again.";
	assert_eq!(world.drafts.get(&draft.id).unwrap().unwrap().error.as_deref(), Some(reason));
	assert!(world.notices().contains(&json!({ "draft": draft.id, "error": reason })));
	world.kite.lock().unwrap().upload_status = None;
	world.type_text(&draft, "With a file, changed");
	world.now += save_after();
	world.settle();
	let saved = world.drafts.get(&draft.id).unwrap().unwrap();
	assert_eq!((saved.error.as_deref(), saved.unsaved()), (None, false));
}

/// A send whose file Kite keeps failing is given back after its tries, saying so; nothing is sent.
#[test]
fn a_send_whose_upload_keeps_failing_comes_back() {
	let mut world = World::new("attach-failing", true);
	let draft = new_draft(&world);
	attach(&world, &draft, "plan.pdf", b"%PDF");
	world.type_text(&draft, "With a file");
	world.kite.lock().unwrap().upload_status = Some(500);
	press_send(&mut world, &draft, &[]);
	world.settle();
	assert!(world.notices().iter().all(|notice| notice.get("reopen").is_none()), "not given back at the first try");
	world.wait_out(crate::outbox::MAX_ATTEMPTS as usize + 2);
	assert_eq!(sent_count(&world), 0);
	let reason = "Kite could not take the attachment plan.pdf (500). Kite kept failing to take its files for about \
		twenty minutes, so it was not sent. Try sending it again.";
	let back = world.drafts.get(&draft.id).unwrap().unwrap();
	assert_eq!((back.sending, back.open), (crate::compose::Sending::No, true));
	assert_eq!(back.error.as_deref(), Some(reason));
	assert!(world.notices().contains(&json!({ "draft": draft.id, "error": reason, "reopen": true })));
}

/// A forward whose original's file Kite will not hand over (a server error, not "gone") holds only its own draft,
/// says why, and carries the file once Kite does; a file it never hands over is left out after the tries, named, so
/// the draft is saved all the same.
#[test]
fn a_forwards_file_kite_fails_holds_only_its_draft() {
	let mut world = World::new("forward-busy", true);
	{
		let mut kite = world.kite.lock().unwrap();
		kite.parents.push(json!({
			"id": "msg-1",
			"messageId": ["p@sender.test"],
			"to": [{ "email": "owner@example.com" }],
			"attachments": [
				{ "blobId": "att~a1", "name": "plan.pdf", "type": "application/pdf", "size": 4, "disposition": "attachment" },
				{ "blobId": "att~a2", "name": "notes.txt", "type": "text/plain", "size": 5, "disposition": "attachment" },
			],
		}));
		kite.blobs = vec![("att~a1".into(), b"%PDF".to_vec()), ("att~a2".into(), b"notes".to_vec())];
		kite.blob_status = vec![("att~a1".into(), 500)];
	}
	let (parent, mailbox, address) = reply::load_parent(&world.cache, "msg-1").unwrap().unwrap();
	let own = reply::own_addresses(&world.cache).unwrap();
	let forward = reply::start(Kind::Forward, &parent, &own, &mailbox, &address, world.now * 1000);
	world.drafts.insert(&forward, None).unwrap();
	world.tell(now(&forward.id));
	let plain = new_draft(&world);
	world.type_text(&plain, "Just text");
	world.now += save_after();
	world.settle();
	assert_eq!(world.copies().len(), 1, "the other draft is saved");
	assert!(world.drafts.get(&plain.id).unwrap().unwrap().server_id.is_some());
	let held = world.drafts.get(&forward.id).unwrap().unwrap();
	let reason = "Kite would not hand over plan.pdf from the original (500). It is tried again.";
	assert_eq!((held.resolved, held.error.as_deref()), (false, Some(reason)));
	assert!(world.notices().contains(&json!({ "draft": forward.id, "error": reason })));
	assert!(world.drafts.attachments(&forward.id).unwrap().is_empty(), "nothing carried twice later");
	// Kite never hands it over: left out on the last try, and the forward is saved with the rest.
	world.wait_out(crate::outbox::MAX_ATTEMPTS as usize);
	let saved = world.drafts.get(&forward.id).unwrap().unwrap();
	assert!(saved.resolved && saved.server_id.is_some() && saved.error.is_none());
	// Kept with the draft: a composer opened later (one closed meanwhile) still says so.
	let kept: Value = serde_json::from_str(saved.left_out.as_deref().unwrap()).unwrap();
	assert_eq!(kept, json!({ "tooLarge": [], "gone": [], "unreadable": ["plan.pdf"] }));
	let files = world.drafts.attachments(&forward.id).unwrap();
	assert_eq!(files.iter().map(|file| file.name.as_str()).collect::<Vec<_>>(), ["notes.txt"]);
	assert!(world.notices().contains(&json!({
		"draft": forward.id,
		"attachments": 1,
		"tooLarge": [],
		"gone": [],
		"unreadable": ["plan.pdf"],
	})));
}

/// A forward being sent whose original's file Kite never hands over is given back without that file, saying so,
/// rather than sent without it unseen, also when another file was carried (which counts a new version); sent again, it
/// goes with the rest.
#[test]
fn a_forward_being_sent_comes_back_without_a_file_kite_kept() {
	let mut world = World::new("forward-send", true);
	{
		let mut kite = world.kite.lock().unwrap();
		kite.parents.push(json!({
			"id": "msg-1",
			"messageId": ["p@sender.test"],
			"to": [{ "email": "owner@example.com" }],
			"attachments": [
				{ "blobId": "att~a1", "name": "plan.pdf", "type": "application/pdf", "size": 4, "disposition": "attachment" },
				{ "blobId": "att~a2", "name": "notes.txt", "type": "text/plain", "size": 5, "disposition": "attachment" },
			],
		}));
		kite.blobs = vec![("att~a2".into(), b"notes".to_vec())];
		kite.blob_status = vec![("att~a1".into(), 500)];
	}
	let (parent, mailbox, address) = reply::load_parent(&world.cache, "msg-1").unwrap().unwrap();
	let own = reply::own_addresses(&world.cache).unwrap();
	let mut forward = reply::start(Kind::Forward, &parent, &own, &mailbox, &address, world.now * 1000);
	forward.to = "ann@other.test".into();
	world.drafts.insert(&forward, None).unwrap();
	press_send(&mut world, &forward, &[]);
	world.wait_out(crate::outbox::MAX_ATTEMPTS as usize + 2);
	assert_eq!(sent_count(&world), 0);
	let reason = "Not carried over, Kite would not hand it over: plan.pdf. It was not sent. Try sending it again.";
	let back = world.drafts.get(&forward.id).unwrap().unwrap();
	assert_eq!((back.sending, back.open, back.resolved), (crate::compose::Sending::No, true, true));
	assert_eq!(back.error.as_deref(), Some(reason));
	assert!(world.notices().contains(&json!({ "draft": forward.id, "error": reason, "reopen": true })));
	press_send(&mut world, &forward, &[]);
	world.wait_out(2);
	assert_eq!(sent_count(&world), 1, "sent again, it goes without the file");
	let sent = world.kite.lock().unwrap().sent[0].0.clone();
	assert_eq!(sent["attachments"].as_array().unwrap().len(), 1);
	assert_eq!(sent["attachments"][0]["name"], "notes.txt");
}

/// A forward whose original's file Kite failed to hand over carries it once Kite does.
#[test]
fn a_forwards_file_is_carried_once_kite_hands_it_over() {
	let mut world = World::new("forward-later", true);
	{
		let mut kite = world.kite.lock().unwrap();
		kite.parents.push(json!({
			"id": "msg-1",
			"messageId": ["p@sender.test"],
			"to": [{ "email": "owner@example.com" }],
			"attachments": [
				{ "blobId": "att~a1", "name": "plan.pdf", "type": "application/pdf", "size": 4, "disposition": "attachment" },
			],
		}));
		kite.blobs = vec![("att~a1".into(), b"%PDF".to_vec())];
		kite.blob_status = vec![("att~a1".into(), 503)];
	}
	let (parent, mailbox, address) = reply::load_parent(&world.cache, "msg-1").unwrap().unwrap();
	let own = reply::own_addresses(&world.cache).unwrap();
	let forward = reply::start(Kind::Forward, &parent, &own, &mailbox, &address, world.now * 1000);
	world.drafts.insert(&forward, None).unwrap();
	world.tell(now(&forward.id));
	world.settle();
	assert!(world.copies().is_empty());
	world.kite.lock().unwrap().blob_status.clear();
	world.now += crate::outbox::retry_delay(1);
	world.settle();
	let files = world.drafts.attachments(&forward.id).unwrap();
	assert_eq!(files.iter().map(|file| file.name.as_str()).collect::<Vec<_>>(), ["plan.pdf"]);
	assert_eq!(world.copies().len(), 1);
	assert!(world.drafts.get(&forward.id).unwrap().unwrap().error.is_none());
}

/// A forward carries the original's files on, as the web does, while they fit; the composer hears which did not.
#[test]
fn a_forward_carries_the_originals_files() {
	let mut world = World::new("forward", true);
	{
		let mut kite = world.kite.lock().unwrap();
		kite.parents.push(json!({
			"id": "msg-1",
			"messageId": ["p@sender.test"],
			"to": [{ "email": "owner@example.com" }],
			"attachments": [
				{ "blobId": "att~a1", "name": "plan.pdf", "type": "application/pdf", "size": 4, "disposition": "attachment" },
				{ "blobId": "att~a2", "name": "logo.png", "type": "image/png", "size": 3, "disposition": "inline", "cid": "logo@x" },
				{ "blobId": "att~a3", "name": "film.mov", "type": "video/quicktime", "size": 12_000_000, "disposition": "attachment" },
				{ "blobId": "att~a4", "name": "small.zip", "type": "application/zip", "size": 10, "disposition": "attachment" },
				{ "blobId": "att~a5", "name": "gone.txt", "type": "text/plain", "size": 2, "disposition": "attachment" },
			],
		}));
		// small.zip says it is small but is not: its download stops at the limit of one file, never read whole.
		// gone.txt is no longer on Kite (404): left out, and the forward still gets the rest.
		kite.blobs = vec![
			("att~a1".into(), b"%PDF".to_vec()),
			("att~a2".into(), b"PNG".to_vec()),
			("att~a4".into(), vec![0; 1_600_000]),
		];
	}
	let (parent, mailbox, address) = reply::load_parent(&world.cache, "msg-1").unwrap().unwrap();
	let own = reply::own_addresses(&world.cache).unwrap();
	let draft = reply::start(Kind::Forward, &parent, &own, &mailbox, &address, world.now * 1000);
	world.drafts.insert(&draft, None).unwrap();
	world.tell(now(&draft.id));
	world.settle();
	let files = world.drafts.attachments(&draft.id).unwrap();
	assert_eq!(files.iter().map(|file| file.name.as_str()).collect::<Vec<_>>(), ["plan.pdf", "logo.png"]);
	assert!(files[1].inline && files[1].cid.as_deref() == Some("logo@x"));
	assert!(world.notices().contains(&json!({
		"draft": draft.id,
		"attachments": 2,
		"tooLarge": ["film.mov", "small.zip"],
		"gone": ["gone.txt"],
		"unreadable": [],
	})));
	let parts = world.copies()[0].email["attachments"].clone();
	assert_eq!(parts[0]["name"], "plan.pdf");
	assert_eq!(
		parts[1],
		json!({ "blobId": "up~upl_2", "name": "logo.png", "type": "image/png", "disposition": "inline", "cid": "logo@x" })
	);
	// The headers are read once, so the files are never carried twice.
	world.type_text(&draft, "More");
	world.now += save_after();
	world.settle();
	assert_eq!(world.drafts.attachments(&draft.id).unwrap().len(), 2);
}

/// A task starting (the app started again) tells the sends held in its drafts before it can send any: one closed
/// during its undo delay when the app quit goes at once, and the app can say so though it is gone by then.
#[test]
fn the_sends_held_as_it_starts_are_told_before_any_leaves() {
	let mut world = World::new("held-start", true);
	let draft = new_draft(&world);
	world.type_text(&draft, "Closed during the undo delay");
	press_send(&mut world, &draft, &[]);
	world.now += 3_600;
	world.task = ComposeSync::new(world.directory.join("drafts.sqlite"));
	world.events.lock().unwrap().clear();
	world.settle();
	assert_eq!(sent_count(&world), 1);
	let held: Vec<HeldSends> = world.notices().iter().filter_map(held_at_start).collect();
	assert_eq!(held, [HeldSends { waiting: vec![draft.id.clone()], unsettled: Vec::new() }], "once, before it left");
	assert_eq!(held_at_start(&json!({ "draft": draft.id })), None);
}

/// A sent message carries its files.
#[test]
fn a_send_carries_its_files() {
	let mut world = World::new("send-attach", true);
	let draft = new_draft(&world);
	attach(&world, &draft, "plan.pdf", b"%PDF");
	world.type_text(&draft, "Attached");
	press_send(&mut world, &draft, &[]);
	world.now += 10;
	world.settle();
	let sent = world.kite.lock().unwrap().sent.clone();
	assert_eq!(sent.len(), 1);
	assert_eq!(sent[0].0["attachments"][0]["name"], "plan.pdf");
}
