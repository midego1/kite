//! The engine against a fake Kite JMAP server that keeps its mail in memory and answers like Kite does: with its
//! change log (B2), states `<epoch>-<seq>` and `Email/changes` from them (`cannotCalculateChanges` for a state from
//! another epoch or one pruned away), or, as Kite before B2, per-mailbox revisions in the state string and
//! `cannotCalculateChanges` for every `/changes` method ([`Kite::without_log`]).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Mutex;

use serde_json::{Map, Value, json};

use super::*;
use crate::account::StaticCredentials;
use crate::http::fake::{FakeTransport, json as answer};
use crate::http::{Method, Request, Response};
use crate::models::{Folder, ListScope};
use crate::sender_warning::{Concern, Spoofed};

const ORIGIN: &str = "https://kite.example";
const API: &str = "https://kite.example/jmap/api";

#[derive(Clone)]
struct Mail {
	id: String,
	thread: String,
	mailbox: String,
	seen: bool,
	flagged: bool,
	received_at: i64,
	html: Option<String>,
	attachments: Vec<Value>,
}

/// The mail at one state, by id: its mailbox, thread, read and starred.
type Snapshot = BTreeMap<String, (String, String, bool, bool)>;

#[derive(Default)]
struct Kite {
	folders: Vec<(String, Option<String>, Option<String>)>,
	mail: Vec<Mail>,
	revisions: BTreeMap<String, i64>,
	requests: Vec<Value>,
	/// A method that answers with this error type instead (`serverFail` inside an HTTP 200, as Kite can).
	fail: Option<(&'static str, &'static str)>,
	/// The same for one call id (`g0`: the first list's page; `b`: bodies).
	fail_id: Option<(&'static str, &'static str)>,
	/// Both apply only to the requests after this many (counted in `requests`): a later page fails.
	fail_from: usize,
	/// Folders this account may only read (`myRights.maySetSeen` false).
	read_only: Vec<String>,
	/// `Email/set` refuses a change of these messages with this error type.
	refuse: Vec<(String, &'static str)>,
	/// The change log (B2). Off, the server is Kite before it: revision lists and `cannotCalculateChanges`.
	log: bool,
	/// The install's epoch: a restore gives it a new value, and a state of another epoch cannot be continued.
	epoch: u32,
	/// The log's position, moved by every write ([`Kite::bump`]).
	seq: u64,
	/// States before this position were pruned away.
	floor: u64,
	/// What the mail was at each state handed out, by the state: `Email/changes` answers the difference.
	snapshots: HashMap<String, Snapshot>,
	/// How many pages of changes were handed out past one (each a state of its own).
	pages: u64,
	/// Snoozed messages: in their Inbox for JMAP, left out of `kite:unreadEmails` as the web leaves them out.
	snoozed: HashSet<String>,
	/// The Dock badge's reads (a request whose first call is `Mailbox/get` `b`), kept out of `requests`.
	badge_requests: Vec<Value>,
	/// The badge's reads fail (`serverFail`).
	badge_fails: bool,
	/// `kite:authWarning` by message id, answered only to a request that names `urn:kite:app` and asks for it.
	warnings: HashMap<String, Value>,
	/// Mail whose HTML the storage refuses: its text is answered, marked with `kite:bodyUnavailable` when asked for.
	refused: HashSet<String>,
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
		let mut kite = Kite { log: true, epoch: 1, ..Kite::default() };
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
			flagged: false,
			received_at: at,
			html: Some(format!("<p>Body of {id}</p>")),
			attachments: Vec::new(),
		});
		self.bump(mailbox);
	}

	fn bump(&mut self, mailbox: &str) {
		let top = mailbox.split('~').next().unwrap().to_string();
		*self.revisions.entry(top).or_insert(0) += 1;
		self.seq += 1;
	}

	/// Kite before its change log: revision lists, and `cannotCalculateChanges` for `Email/changes`.
	fn without_log(mut self) -> Kite {
		self.log = false;
		self
	}

	/// The mail as `Email/changes` compares it: where each message is, its thread and flags.
	fn summary(&self) -> Snapshot {
		self.mail
			.iter()
			.map(|mail| (mail.id.clone(), (mail.mailbox.clone(), mail.thread.clone(), mail.seen, mail.flagged)))
			.collect()
	}

	/// `Email/changes` from `since`, at most `most` ids; the error type when the log cannot answer.
	fn email_changes(&mut self, since: &str, most: usize) -> Result<Value, &'static str> {
		if !self.log {
			return Err("cannotCalculateChanges");
		}
		let (epoch, rest) = since.split_once('-').ok_or("cannotCalculateChanges")?;
		let seq: u64 = rest.split('.').next().and_then(|seq| seq.parse().ok()).ok_or("cannotCalculateChanges")?;
		if epoch != self.epoch.to_string() || seq < self.floor {
			return Err("cannotCalculateChanges");
		}
		let old = self.snapshots.get(since).cloned().ok_or("cannotCalculateChanges")?;
		let now = self.summary();
		let mut changes: Vec<(String, &'static str)> = Vec::new();
		for id in now.keys() {
			match old.get(id) {
				None => changes.push((id.clone(), "created")),
				Some(was) if was != &now[id] => changes.push((id.clone(), "updated")),
				Some(_) => {}
			}
		}
		changes.extend(old.keys().filter(|id| !now.contains_key(*id)).map(|id| (id.clone(), "destroyed")));
		let more = changes.len() > most;
		changes.truncate(most);
		let new_state = if more {
			// A page: the old mail with this page's changes made, under a state of its own.
			let mut paged = old.clone();
			for (id, kind) in &changes {
				match *kind {
					"destroyed" => {
						paged.remove(id);
					}
					_ => {
						paged.insert(id.clone(), now[id].clone());
					}
				}
			}
			self.pages += 1;
			let state = format!("{}-{seq}.{}", self.epoch, self.pages);
			self.snapshots.insert(state.clone(), paged);
			state
		} else {
			self.state()
		};
		let of = |kind: &str| -> Vec<String> {
			changes.iter().filter(|(_, which)| *which == kind).map(|(id, _)| id.clone()).collect()
		};
		Ok(json!({
			"oldState": since, "newState": new_state, "hasMoreChanges": more,
			"created": of("created"), "updated": of("updated"), "destroyed": of("destroyed"),
		}))
	}

	fn find(&mut self, id: &str) -> &mut Mail {
		self.mail.iter_mut().find(|mail| mail.id == id).unwrap()
	}

	fn state(&mut self) -> String {
		if self.log {
			let state = format!("{}-{}", self.epoch, self.seq);
			if !self.snapshots.contains_key(&state) {
				let summary = self.summary();
				self.snapshots.insert(state.clone(), summary);
			}
			return state;
		}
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
			"m3" => "sales@kite.example",
			_ if id.ends_with("~inbox") => "Inbox",
			_ if id.ends_with("~sent") => "Sent",
			_ if id.ends_with("~trash") => "Trash",
			_ if id.ends_with("~junk") => "Spam",
			_ if id.contains("~f~") => "Receipts",
			_ => "Archive",
		}
	}

	fn email(&self, mail: &Mail, bodies: bool) -> Value {
		let mut value = json!({
			"id": mail.id, "threadId": mail.thread, "mailboxIds": { mail.mailbox.clone(): true },
			"keywords": { "$seen": mail.seen, "$flagged": mail.flagged },
			"from": [{ "name": "Bo", "email": "bo@example.net" }], "to": [{ "name": "Ada", "email": "ada@kite.example" }],
			"subject": format!("Subject {}", mail.id), "receivedAt": rfc3339(mail.received_at),
			"preview": format!("preview {}", mail.id), "hasAttachment": !mail.attachments.is_empty(),
			"size": 2_000,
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
		let calls = body["methodCalls"].as_array().unwrap();
		let kite = body["using"].as_array().unwrap().iter().any(|name| name == crate::jmap::KITE_APP);
		if calls[0][0] == "Mailbox/get" && calls[0][2] == "b" {
			self.badge_requests.push(body.clone());
			if self.badge_fails {
				return json!({ "methodResponses": [["error", { "type": "serverFail" }, "b"]], "sessionState": "s" });
			}
		} else {
			self.requests.push(body.clone());
		}
		let mut results: Map<String, Value> = Map::new();
		let mut responses = Vec::new();
		for call in body["methodCalls"].as_array().unwrap() {
			let (name, args, id) = (call[0].as_str().unwrap(), &call[1], call[2].as_str().unwrap().to_string());
			let failing = self.requests.len() > self.fail_from;
			let failure = match (self.fail, self.fail_id) {
				_ if !failing => None,
				(_, Some((call, kind))) if call == id => Some(kind),
				(Some((method, kind)), _) if method == name => Some(kind),
				_ => None,
			};
			if let Some(kind) = failure {
				responses.push(json!(["error", { "type": kind }, id]));
				continue;
			}
			let (name, result) = match name {
				"Mailbox/get" => {
					let state = self.state();
					let list: Vec<Value> = self
						.folders
						.iter()
						.map(|(id, parent, role)| {
							let unread = self.mail.iter().filter(|mail| &mail.mailbox == id && !mail.seen);
							let awake = unread.clone().filter(|mail| !self.snoozed.contains(&mail.id)).count();
							let mut mailbox = json!({ "id": id, "name": Kite::name(id), "parentId": parent, "role": role,
								"sortOrder": 0, "totalEmails": self.mail.iter().filter(|mail| &mail.mailbox == id).count(),
								"unreadEmails": unread.count(), "myRights": { "maySetSeen": !self.read_only.contains(id) } });
							if kite {
								mailbox["kite:unreadEmails"] = json!(awake);
							}
							mailbox
						})
						.collect();
					("Mailbox/get", json!({ "list": list, "state": state, "notFound": [] }))
				}
				// A search (the fill-in): `text` matches the subject, `inMailbox` a whole Kite mailbox.
				"Email/query" if !args["filter"]["inMailbox"].is_string() || args["filter"].get("text").is_some() => {
					let filter = &args["filter"];
					let conditions: Vec<&Value> = match filter["conditions"].as_array() {
						Some(conditions) => conditions.iter().collect(),
						None => vec![filter],
					};
					let mut mail: Vec<&Mail> = self
						.mail
						.iter()
						.filter(|mail| {
							conditions.iter().all(|condition| {
								let text = condition["text"]
									.as_str()
									.is_none_or(|text| format!("subject {}", mail.id).contains(&text.to_lowercase()));
								let root = condition["inMailbox"]
									.as_str()
									.is_none_or(|root| mail.mailbox.starts_with(&format!("{root}~")));
								text && root
							})
						})
						.collect();
					mail.sort_by_key(|mail| -mail.received_at);
					let limit = args["limit"].as_u64().unwrap_or(100) as usize;
					let ids: Vec<String> = mail.iter().take(limit).map(|mail| mail.id.clone()).collect();
					("Email/query", json!({ "ids": ids, "queryState": self.state(), "position": 0 }))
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
					let ids: Vec<String> = mail.iter().skip(position).take(limit).map(|mail| mail.id.clone()).collect();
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
							let path = reference["path"].as_str().unwrap_or("/ids").trim_start_matches('/');
							result[path].as_array().unwrap().iter().map(|id| id.as_str().unwrap().to_string()).collect()
						}
						None => {
							args["ids"].as_array().unwrap().iter().map(|id| id.as_str().unwrap().to_string()).collect()
						}
					};
					let asks =
						|name: &str| args["properties"].as_array().unwrap().iter().any(|property| property == name);
					let (bodies, snooze) = (asks("bodyValues"), kite && asks("kite:snoozedUntil"));
					let mut list = Vec::new();
					let mut not_found = Vec::new();
					for id in ids {
						match self.mail.iter().find(|mail| mail.id == id) {
							Some(mail) => {
								let mut email = self.email(mail, bodies);
								if snooze {
									let snoozed = self.snoozed.contains(&mail.id);
									email["kite:snoozedUntil"] =
										if snoozed { json!(rfc3339(now() + 3_600)) } else { Value::Null };
								}
								let refused = self.refused.contains(&mail.id);
								if bodies && refused {
									email["htmlBody"] = email["textBody"].clone();
								}
								if kite && asks("kite:bodyUnavailable") {
									email["kite:bodyUnavailable"] = json!(refused);
								}
								if kite && asks("kite:authWarning") {
									email["kite:authWarning"] =
										self.warnings.get(&mail.id).cloned().unwrap_or(Value::Null);
								}
								list.push(email);
							}
							None => not_found.push(id),
						}
					}
					let state = self.state();
					("Email/get", json!({ "list": list, "notFound": not_found, "state": state }))
				}
				"Email/set" => {
					let mut updated = Map::new();
					let mut not_updated = Map::new();
					let empty = Map::new();
					for (id, patch) in args["update"].as_object().unwrap_or(&empty) {
						if let Some((_, kind)) = self.refuse.iter().find(|(refused, _)| refused == id) {
							not_updated.insert(id.clone(), json!({ "type": kind, "description": "not allowed" }));
							continue;
						}
						if !self.mail.iter().any(|mail| &mail.id == id) {
							not_updated.insert(id.clone(), json!({ "type": "notFound" }));
							continue;
						}
						// Like Kite: one mailbox, of the message's own Kite mailbox.
						let target = patch.get("mailboxIds").map(|ids| {
							let ids: Vec<&String> = ids.as_object().unwrap().keys().collect();
							ids[0].clone()
						});
						let top = self.find(id).mailbox.split('~').next().unwrap().to_string();
						if let Some(target) = &target
							&& (!self.folders.iter().any(|(folder, _, _)| folder == target)
								|| !target.starts_with(&format!("{top}~")))
						{
							not_updated.insert(
								id.clone(),
								json!({ "type": "invalidProperties", "description": "Unknown mailbox" }),
							);
							continue;
						}
						let (before, after) = {
							let mail = self.find(id);
							let before = mail.mailbox.clone();
							if let Some(seen) = patch["keywords/$seen"].as_bool() {
								mail.seen = seen;
							}
							if let Some(flagged) = patch["keywords/$flagged"].as_bool() {
								mail.flagged = flagged;
							}
							if let Some(target) = target {
								mail.mailbox = target;
							}
							(before, mail.mailbox.clone())
						};
						self.bump(&before);
						self.bump(&after);
						updated.insert(id.clone(), Value::Null);
					}
					let mut destroyed = Vec::new();
					let mut not_destroyed = Map::new();
					for id in args["destroy"].as_array().cloned().unwrap_or_default() {
						let id = id.as_str().unwrap().to_string();
						if let Some((_, kind)) = self.refuse.iter().find(|(refused, _)| *refused == id) {
							not_destroyed.insert(id.clone(), json!({ "type": kind }));
							continue;
						}
						let Some(index) = self.mail.iter().position(|mail| mail.id == id) else {
							not_destroyed.insert(id.clone(), json!({ "type": "notFound" }));
							continue;
						};
						// As Kite's `email-destroy.ts`: from Trash or Drafts it is gone; anything else, Spam too, goes
						// to Trash.
						let mailbox = self.mail[index].mailbox.clone();
						if mailbox.ends_with("~trash") || mailbox.ends_with("~drafts") {
							self.mail.remove(index);
						} else {
							let top = mailbox.split('~').next().unwrap().to_string();
							self.mail[index].mailbox = format!("{top}~trash");
						}
						self.bump(&mailbox);
						destroyed.push(id);
					}
					(
						"Email/set",
						json!({ "updated": updated, "notUpdated": not_updated, "destroyed": destroyed,
							"notDestroyed": not_destroyed }),
					)
				}
				"Email/changes" => {
					let most = args["maxChanges"].as_u64().unwrap_or(500) as usize;
					match self.email_changes(args["sinceState"].as_str().unwrap_or_default(), most) {
						Ok(answer) => ("Email/changes", answer),
						Err(kind) => {
							responses.push(json!(["error", { "type": kind }, id]));
							continue;
						}
					}
				}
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

/// The app quits and starts again: a new engine on the same cache, outbox and server.
fn restart(setup: &mut Setup) {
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
}

mod live;
mod triage;

#[test]
fn the_first_sync_paints_from_two_requests_then_reads_bodies() {
	let mut setup = setup("first", standard_mail());
	setup.engine.step().unwrap();
	{
		let kite = setup.kite.lock().unwrap();
		assert_eq!(kite.requests.len(), 2, "Mailbox/get, then every list in one request");
		assert_eq!(kite.requests[0]["methodCalls"].as_array().unwrap().len(), 2, "the mailboxes and the Email state");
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
	let mut setup = setup("revisions", standard_mail().without_log());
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
		assert_eq!(
			methods,
			["Email/changes", "Email/get", "Email/get", "Mailbox/get", "Email/get"],
			"the change log is asked first, with what it brings, in the same request as the mailboxes and the Email state"
		);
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
fn every_message_beyond_the_window_is_checked_by_id() {
	let mut kite = Kite::new().without_log();
	for index in 0..(CHANGE_WINDOW + 20) {
		kite.add(&format!("e{index}"), &format!("t{index}"), "m1~inbox", 10_000 + index as i64, true);
	}
	let mut setup = setup("window", kite);
	run_until_idle(&mut setup.engine);
	assert_eq!(setup.engine.store().message_count().unwrap(), (CHANGE_WINDOW + 20) as i64, "backfilled");
	{
		let mut kite = setup.kite.lock().unwrap();
		// The newest is archived (leaves the Inbox window); far below the window, one is deleted, one is marked
		// unread and one is moved.
		kite.find(&format!("e{}", CHANGE_WINDOW + 19)).mailbox = "m1~archive".into();
		kite.mail.retain(|mail| mail.id != "e0");
		kite.find("e5").seen = false;
		kite.find("e6").mailbox = "m1~archive".into();
		kite.bump("m1");
		kite.requests.clear();
	}
	setup.engine.handle(SyncCommand::SyncNow);
	setup.engine.step().unwrap();
	let store = setup.engine.store();
	assert_eq!(store.conversation_ids(&ListScope::folder(Folder::Archived, None)).unwrap().len(), 2);
	let rows = inbox(store, None);
	assert_eq!(rows.len(), CHANGE_WINDOW + 17, "moved twice, deleted once");
	assert!(!rows.iter().any(|row| row.thread_id == "t0"), "deleted beyond the window");
	assert_eq!(rows.iter().find(|row| row.thread_id == "t5").unwrap().unread_count, 1, "unread elsewhere");
	let kite = setup.kite.lock().unwrap();
	let checks: Vec<&Value> = kite
		.requests
		.iter()
		.flat_map(|request| request["methodCalls"].as_array().unwrap())
		.filter(|call| call[0] == "Email/get" && call[1]["properties"] == json!(crate::jmap::FLAG_PROPERTIES))
		.collect();
	assert_eq!(checks.len(), 1, "one get of flags for the 20 beyond the window");
}

/// The flag checks of the last poll, in ids.
fn flag_checks(setup: &Setup) -> usize {
	let kite = setup.kite.lock().unwrap();
	kite.requests
		.iter()
		.flat_map(|request| request["methodCalls"].as_array().unwrap())
		.filter(|call| call[0] == "Email/get" && call[1]["properties"] == json!(crate::jmap::FLAG_PROPERTIES))
		.map(|call| call[1]["ids"].as_array().unwrap().len())
		.sum()
}

#[test]
fn one_change_checks_a_bounded_batch_beyond_the_window_and_the_next_goes_on() {
	let mut kite = Kite::new().without_log();
	let held = CHANGE_WINDOW + RECONCILE_BATCH + 50;
	for index in 0..held {
		kite.add(&format!("e{index}"), &format!("t{index}"), "m1~inbox", 10_000 + index as i64, true);
	}
	let mut setup = setup("reconcile-batch", kite);
	run_until_idle(&mut setup.engine);
	assert_eq!(setup.engine.store().message_count().unwrap(), held as i64, "backfilled");
	let unread = |setup: &Setup| {
		inbox(setup.engine.store(), None).iter().find(|row| row.thread_id == "t5").unwrap().unread_count
	};
	{
		let mut kite = setup.kite.lock().unwrap();
		// The oldest, past the first batch.
		kite.find("e5").seen = false;
		kite.bump("m1");
		// The first check fails: its batch is checked again, not passed over.
		kite.fail_id = Some(("f0", "serverFail"));
		kite.requests.clear();
	}
	setup.engine.handle(SyncCommand::SyncNow);
	assert!(setup.engine.step().is_err());
	{
		let mut kite = setup.kite.lock().unwrap();
		kite.fail_id = None;
		kite.requests.clear();
	}
	setup.engine.handle(SyncCommand::SyncNow);
	setup.engine.step().unwrap();
	assert_eq!(flag_checks(&setup), RECONCILE_BATCH, "one batch, newest first, the failed one again");
	assert_eq!(unread(&setup), 0, "not reached yet");
	// No new change: the next poll goes on where this one stopped.
	setup.kite.lock().unwrap().requests.clear();
	setup.engine.handle(SyncCommand::SyncNow);
	setup.engine.step().unwrap();
	assert_eq!(flag_checks(&setup), 50, "the rest");
	assert_eq!(unread(&setup), 1, "checked without another change");
	setup.kite.lock().unwrap().requests.clear();
	setup.engine.handle(SyncCommand::SyncNow);
	setup.engine.step().unwrap();
	assert_eq!(flag_checks(&setup), 0, "all checked: nothing until the next change");
	{
		let mut kite = setup.kite.lock().unwrap();
		kite.bump("m1");
		kite.requests.clear();
	}
	setup.engine.handle(SyncCommand::SyncNow);
	setup.engine.step().unwrap();
	assert_eq!(flag_checks(&setup), RECONCILE_BATCH, "from the top again");
}

#[test]
fn lists_of_different_lengths_finish_one_change_together_after_the_longest() {
	let mut kite = Kite::new().without_log();
	// The Inbox needs two batches beyond its window, the Archive three.
	let inbox = CHANGE_WINDOW + RECONCILE_BATCH + 50;
	let archive = CHANGE_WINDOW + 2 * RECONCILE_BATCH + 50;
	for index in 0..inbox {
		kite.add(&format!("i{index}"), &format!("ti{index}"), "m1~inbox", 10_000 + index as i64, true);
	}
	for index in 0..archive {
		kite.add(&format!("a{index}"), &format!("ta{index}"), "m1~archive", 10_000 + index as i64, true);
	}
	let mut setup = setup("reconcile-lists", kite);
	run_until_idle(&mut setup.engine);
	assert_eq!(setup.engine.store().message_count().unwrap(), (inbox + archive) as i64, "backfilled");
	let poll = |setup: &mut Setup, change: bool| -> usize {
		{
			let mut kite = setup.kite.lock().unwrap();
			if change {
				kite.bump("m1");
			}
			kite.requests.clear();
		}
		setup.engine.handle(SyncCommand::SyncNow);
		setup.engine.step().unwrap();
		flag_checks(setup)
	};
	let checks: Vec<usize> = (0..5).map(|index| poll(&mut setup, index == 0)).collect();
	assert_eq!(
		checks,
		vec![2 * RECONCILE_BATCH, RECONCILE_BATCH + 50, 50, 0, 0],
		"one round of three polls: the Inbox waits once it is done, and the change is then handled"
	);

	// A change during a round is checked by the next one: the round counts as handling the state it began from.
	let checks: Vec<usize> = (0..5).map(|index| poll(&mut setup, index < 2)).collect();
	assert_eq!(checks, vec![2 * RECONCILE_BATCH, RECONCILE_BATCH + 50, 50, 2 * RECONCILE_BATCH, RECONCILE_BATCH + 50]);
	let checks: Vec<usize> = (0..2).map(|_| poll(&mut setup, false)).collect();
	assert_eq!(checks, vec![50, 0], "and then that one is handled too");
}

#[test]
fn a_search_past_its_match_limit_keeps_the_newest_mail_of_a_backfilled_cache() {
	// The first sync stores the newest page, backfill older and older pages after it: storage order is not date
	// order, and the search's cut at its newest matches must still keep the newest by date.
	let count = crate::search::MATCH_LIMIT as usize + 300;
	let mut kite = Kite::new();
	for index in 0..count {
		kite.add(&format!("e{index}"), &format!("t{index}"), "m1~inbox", 100_000 + index as i64, true);
	}
	let mut setup = setup("search-newest", kite);
	run_until_idle(&mut setup.engine);
	assert_eq!(setup.engine.store().message_count().unwrap(), count as i64, "backfilled");
	let request = crate::search::SearchRequest { text: "subject".into(), ..Default::default() };
	let results = crate::search::run(setup.engine.store(), &request).unwrap();
	let listed: Vec<String> = setup
		.engine
		.store()
		.conversations_in_order(&results.keys)
		.unwrap()
		.into_iter()
		.map(|row| row.thread_id)
		.collect();
	assert_eq!(listed.len(), crate::search::MATCH_LIMIT as usize, "cut at the limit");
	let newest: Vec<String> = (0..10).map(|back| format!("t{}", count - 1 - back)).collect();
	assert_eq!(listed[..10], newest[..], "the newest by date first");
	assert!(!listed.contains(&"t0".to_string()), "the oldest are the ones left out");
	assert!(!listed.contains(&format!("t{}", count - crate::search::MATCH_LIMIT as usize - 1)));
	assert!(listed.contains(&format!("t{}", count - crate::search::MATCH_LIMIT as usize)));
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

/// A server that offers `kite:authWarning` (B5) sends it with the bodies, and each later open reads it again:
/// the display-name check follows the contacts, so the warning can change without the message changing.
#[test]
fn the_sender_warning_comes_with_the_bodies_and_is_read_again_on_open() {
	let mut kite = standard_mail();
	kite.warnings.insert("e1".into(), json!({ "concerns": ["spf_failed"], "spoofedContact": null }));
	let mut setup = setup("authwarning", kite);
	setup.transport.on(Method::Get, "https://kite.example/jmap/session", |_| {
		let mut document = session();
		document["capabilities"][crate::jmap::KITE_APP] =
			json!({ "modules": [], "mail": { "emailProperties": ["kite:authWarning"] } });
		Ok(answer(200, document))
	});
	run_until_idle(&mut setup.engine);
	let t1 = inbox(setup.engine.store(), None).into_iter().find(|row| row.thread_id == "t1").unwrap();
	setup.engine.handle(SyncCommand::Open(t1.key));
	setup.engine.step().unwrap();
	let warning = |setup: &Setup, id: &str| {
		let thread = setup.engine.store().thread(t1.key).unwrap();
		thread.into_iter().find(|message| message.id == id).unwrap().sender_warning
	};
	let first = warning(&setup, "e1").expect("e1 carries the warning");
	assert_eq!(first.concerns, vec![Concern::SpfFailed]);
	assert!(!first.danger());
	assert_eq!(warning(&setup, "e2"), None);
	{
		let kite = setup.kite.lock().unwrap();
		let asked = kite.requests.iter().any(|request| {
			let using = request["using"].as_array().unwrap();
			using.iter().any(|name| name == crate::jmap::KITE_APP)
				&& request["methodCalls"].as_array().unwrap().iter().any(|call| {
					call[0] == "Email/get"
						&& call[1]["properties"].as_array().is_some_and(|properties| {
							properties.iter().any(|property| property == "kite:authWarning")
								&& properties.iter().any(|property| property == "bodyValues")
						})
				})
		});
		assert!(asked, "the bodies are asked with the warning, under urn:kite:app");
	}

	// The contacts changed on the server: a copied contact name now. Opening again reads only the warning.
	setup.kite.lock().unwrap().warnings.insert(
		"e2".into(),
		json!({ "concerns": ["display_name_spoof", "reply_to_mismatch"], "spoofedContact": "ada@friends.example" }),
	);
	setup.kite.lock().unwrap().warnings.remove("e1");
	setup.engine.handle(SyncCommand::Open(t1.key));
	setup.engine.step().unwrap();
	assert_eq!(warning(&setup, "e1"), None, "a warning the server dropped is dropped");
	let second = warning(&setup, "e2").expect("e2 carries the new warning");
	assert!(second.danger());
	assert_eq!(second.spoofed, Spoofed::Contact("ada@friends.example".into()));
	let kite = setup.kite.lock().unwrap();
	let reread = kite.requests.iter().any(|request| {
		request["methodCalls"].as_array().unwrap().iter().any(|call| {
			call[0] == "Email/get" && call[2] == "w" && call[1]["properties"] == json!(["id", "kite:authWarning"])
		})
	});
	assert!(reread, "the open read the warnings again");
	drop(kite);

	// A sign-in that ended while the warnings are read again stops the engine, as any other request would.
	setup.transport.on(Method::Post, API, |_| Ok(Response { status: 401, headers: Vec::new(), body: Vec::new() }));
	setup.engine.handle(SyncCommand::Open(t1.key));
	let error = setup.engine.step().unwrap_err();
	assert!(error.signed_out().is_some(), "{error}");
}

/// A body that turns out unavailable during the open that asked for it (too large alone, timed out alone a second
/// time, or left unanswered) still has its warning read in that same open: the preview stands in for the body, and the
/// warning must not wait for the next open.
#[test]
fn a_body_unavailable_in_the_open_still_shows_its_warning() {
	#[derive(Clone, Copy, Debug)]
	enum Lost {
		TooLarge,
		Timeout,
		Unanswered,
	}
	for lost in [Lost::TooLarge, Lost::Timeout, Lost::Unanswered] {
		let mut kite = standard_mail();
		kite.warnings.insert("e1".into(), json!({ "concerns": ["dmarc_failed"], "spoofedContact": null }));
		let mut setup = setup(&format!("authwarning-lost-{lost:?}"), kite);
		setup.transport.on(Method::Get, "https://kite.example/jmap/session", |_| {
			let mut document = session();
			document["capabilities"][crate::jmap::KITE_APP] =
				json!({ "modules": [], "mail": { "emailProperties": ["kite:authWarning"] } });
			Ok(answer(200, document))
		});
		let shared = setup.kite.clone();
		setup.transport.on(Method::Post, API, move |request: &Request| {
			let body: Value = serde_json::from_slice(request.body.as_deref().unwrap()).unwrap();
			let call = &body["methodCalls"][0];
			let asks_e1 = call[1]["ids"].as_array().is_some_and(|ids| ids.iter().any(|id| id == "e1"));
			if call[1]["fetchHTMLBodyValues"] == true && asks_e1 {
				match lost {
					Lost::TooLarge => return Err(HttpError::TooLarge(64)),
					Lost::Timeout => return Err(HttpError::Timeout("slow".into())),
					Lost::Unanswered => {
						let mut answered = shared.lock().unwrap().handle(&body);
						answered["methodResponses"][0][1]["list"]
							.as_array_mut()
							.unwrap()
							.retain(|email| email["id"] != "e1");
						return Ok(answer(200, answered));
					}
				}
			}
			Ok(answer(200, shared.lock().unwrap().handle(&body)))
		});
		setup.engine.step().unwrap();
		let t1 = inbox(setup.engine.store(), None).into_iter().find(|row| row.thread_id == "t1").unwrap();
		assert!(setup.engine.store().conversation_messages_without_body(&[t1.key]).unwrap().contains(&"e1".into()));
		setup.engine.handle(SyncCommand::Open(t1.key));
		if matches!(lost, Lost::Timeout) {
			// The first time e1 times out alone, the open fails (it may be the connection); the second time it is
			// given up, in that open.
			assert!(setup.engine.step().is_err());
			setup.engine.handle(SyncCommand::Open(t1.key));
		}
		setup.engine.step().unwrap();
		let thread = setup.engine.store().thread(t1.key).unwrap();
		let e1 = thread.iter().find(|message| message.id == "e1").unwrap();
		assert!(e1.html.is_none(), "{lost:?}: e1's body is unavailable");
		let warning = e1.sender_warning.as_ref().unwrap_or_else(|| panic!("{lost:?}: e1 shows its warning at once"));
		assert_eq!(warning.concerns, vec![Concern::DmarcFailed]);
		assert!(warning.danger());
	}
}

/// A server without the property is never asked for it.
#[test]
fn a_server_without_the_warning_is_not_asked_for_it() {
	let mut setup = setup("noauthwarning", standard_mail());
	run_until_idle(&mut setup.engine);
	let t1 = inbox(setup.engine.store(), None).into_iter().find(|row| row.thread_id == "t1").unwrap();
	setup.engine.handle(SyncCommand::Open(t1.key));
	setup.engine.step().unwrap();
	let kite = setup.kite.lock().unwrap();
	assert!(!kite.requests.iter().any(|request| request.to_string().contains("kite:authWarning")));
	assert!(setup.engine.store().thread(t1.key).unwrap().iter().all(|message| message.sender_warning.is_none()));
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
/// What a [`Counting`] domain saw of its steps: the name, whether it was due, whether it was queued.
type Seen = Arc<Mutex<Vec<(String, bool, bool)>>>;

struct Counting {
	seen: Seen,
	queued: bool,
}

impl DomainSync for Counting {
	fn name(&self) -> &'static str {
		"calendar"
	}

	fn scope_prefix(&self) -> &'static str {
		"calendar:"
	}

	fn step(&mut self, context: &mut DomainContext<'_>) -> Outcome<bool> {
		let user = context.client.map(|client| client.session.username.clone()).unwrap_or_default();
		self.seen.lock().unwrap().push((user, context.due, context.paused));
		if !self.queued {
			self.queued = true;
			context.outbox.push("calendar.rsvp", "e1", &json!("accepted"), 0)?;
			return Ok(true);
		}
		Ok(false)
	}

	fn handle(&mut self, command: Value, _: &mut DomainContext<'_>) -> Outcome<()> {
		self.seen.lock().unwrap().push((command.to_string(), false, false));
		Ok(())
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
	assert!(setup.engine.outbox.pending_entities("calendar.rsvp").unwrap().contains("e1"));
	assert_eq!(
		setup.engine.store().capabilities().unwrap(),
		vec![crate::jmap::CORE.to_string(), crate::jmap::MAIL.to_string()]
	);

	setup.engine.handle(SyncCommand::Domain { domain: "calendar", command: json!({ "refresh": 1 }) });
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
	let mut setup = setup("method-error", standard_mail().without_log());
	run_until_idle(&mut setup.engine);
	let before = inbox(setup.engine.store(), None).len();
	let mailboxes = setup.engine.store().mailboxes().unwrap().len();
	setup.kite.lock().unwrap().fail = Some(("Mailbox/get", "serverFail"));
	setup.kite.lock().unwrap().add("e9", "t9", "m1~inbox", 3_000, false);
	let error = setup.engine.sync().unwrap_err();
	assert!(error.to_string().contains("Mailbox/get failed: serverFail"), "{error}");
	assert_eq!(setup.engine.store().mailboxes().unwrap().len(), mailboxes, "the mailboxes are not emptied");
	assert_eq!(inbox(setup.engine.store(), None).len(), before);
	let states = |engine: &Engine| {
		(engine.store().sync_value(EMAIL_STATE).unwrap(), engine.store().sync_value(MAILBOX_STATE).unwrap())
	};
	let state = states(&setup.engine);

	// A failed list read does not move the states on either: the next sync reads the list again. Neither does a
	// failed get of a page (`g0`) or of the Email state (`e`).
	for (method, call) in [(Some("Email/query"), None), (None, Some("g0")), (None, Some("e"))] {
		{
			let mut kite = setup.kite.lock().unwrap();
			kite.fail = method.map(|method| (method, "serverFail"));
			kite.fail_id = call.map(|call| (call, "serverFail"));
		}
		assert!(setup.engine.sync().is_err(), "{method:?} {call:?}");
		assert_eq!(states(&setup.engine), state);
		assert_eq!(inbox(setup.engine.store(), None).len(), before);
	}
	{
		let mut kite = setup.kite.lock().unwrap();
		kite.fail = None;
		kite.fail_id = None;
	}
	setup.engine.sync().unwrap();
	assert_eq!(inbox(setup.engine.store(), None).len(), before + 1);
}

#[test]
fn a_failed_body_request_marks_nothing_unavailable() {
	let mut setup = setup("body-error", standard_mail());
	setup.engine.step().unwrap();
	setup.kite.lock().unwrap().fail_id = Some(("b", "serverFail"));
	assert!(setup.engine.step().is_err());
	assert_eq!(setup.engine.store().messages_without_body(10).unwrap().len(), 5, "still to fetch");
	setup.kite.lock().unwrap().fail_id = None;
	run_until_idle(&mut setup.engine);
	assert!(setup.engine.store().messages_without_body(10).unwrap().is_empty());
	let t1 = inbox(setup.engine.store(), None).into_iter().find(|row| row.thread_id == "t1").unwrap();
	assert!(setup.engine.store().thread(t1.key).unwrap().iter().all(|message| message.html.is_some()));
}

/// While Kite's mail storage is out of reach a body is neither lost nor in the way: the others arrive, an opened
/// conversation shows its preview, and the body comes once Kite hands it over again.
#[test]
fn a_body_kite_cannot_hand_over_now_comes_later_and_holds_up_no_other() {
	for opened in [false, true] {
		let mut setup = setup(&format!("bodies-later-{opened}"), standard_mail());
		setup.engine.step().unwrap();
		let away = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
		let (shared, down) = (setup.kite.clone(), away.clone());
		setup.transport.on(Method::Post, API, move |request: &Request| {
			let body: Value = serde_json::from_slice(request.body.as_deref().unwrap()).unwrap();
			let call = &body["methodCalls"][0];
			let ids = call[1]["ids"].as_array().cloned().unwrap_or_default();
			let mut answered = shared.lock().unwrap().handle(&body);
			let asks = call[1]["fetchHTMLBodyValues"] == true && ids.iter().any(|id| id == "e3");
			if asks && down.load(std::sync::atomic::Ordering::Relaxed) {
				answered["methodResponses"][0] = json!(["error", { "type": "serverUnavailable" }, call[2]]);
			}
			Ok(answer(200, answered))
		});
		run_until_idle(&mut setup.engine);
		let store = setup.engine.store();
		assert!(store.messages_without_body(100).unwrap().is_empty(), "not asked for over and over");
		let rows = inbox(store, None);
		let t1 = rows.iter().find(|row| row.thread_id == "t1").unwrap().key;
		let t2 = rows.iter().find(|row| row.thread_id == "t2").unwrap().key;
		assert!(store.thread(t1).unwrap().iter().all(|message| message.html.is_some()), "the others arrived");
		assert_eq!(store.conversation_messages_without_body(&[t2]).unwrap(), ["e3"]);

		setup.engine.handle(SyncCommand::Open(t2));
		run_until_idle(&mut setup.engine);
		assert!(setup.engine.store().thread(t2).unwrap()[0].html.is_none(), "still away: the preview");

		away.store(false, std::sync::atomic::Ordering::Relaxed);
		run_until_idle(&mut setup.engine);
		assert!(setup.engine.store().thread(t2).unwrap()[0].html.is_none(), "not before its time");
		if opened {
			setup.engine.handle(SyncCommand::Open(t2));
		} else {
			setup.engine.bodies_later_at = Some(Instant::now());
		}
		setup.events.lock().unwrap().clear();
		run_until_idle(&mut setup.engine);
		assert!(setup.engine.store().thread(t2).unwrap()[0].html.is_some(), "the whole mail");
		let heard = if opened { SyncEvent::BodiesReady(t2) } else { SyncEvent::Changed };
		assert!(setup.events.lock().unwrap().contains(&heard), "an open conversation shows it");
	}
}

/// A mail server whose storage refuses the HTML of one mail and says so (`kite:bodyUnavailable`).
fn refusing(name: &str, id: &str) -> Setup {
	refusing_in(name, id, standard_mail())
}

fn refusing_in(name: &str, id: &str, mut kite: Kite) -> Setup {
	kite.refused.insert(id.into());
	let setup = setup(name, kite);
	setup.transport.on(Method::Get, "https://kite.example/jmap/session", |_| {
		let mut document = session();
		document["capabilities"][crate::jmap::KITE_APP] =
			json!({ "modules": [], "mail": { "emailProperties": ["kite:bodyUnavailable"] } });
		Ok(answer(200, document))
	});
	setup
}

/// How often bodies of `id` were asked for.
fn body_requests(setup: &Setup, id: &str) -> usize {
	let kite = setup.kite.lock().unwrap();
	let calls = kite.requests.iter().flat_map(|request| request["methodCalls"].as_array().unwrap());
	calls
		.filter(|call| {
			call[1]["fetchHTMLBodyValues"] == true
				&& call[1]["ids"].as_array().is_some_and(|ids| ids.iter().any(|asked| asked == id))
		})
		.count()
}

/// The text of a mail whose HTML Kite's storage refuses is the mail for now: it can be read and forwarded, however long
/// that lasts, and the whole is asked for a limited number of times.
#[test]
fn a_refused_body_is_used_as_text_and_asked_for_again_a_few_times() {
	let mut setup = refusing("refused", "e3");
	run_until_idle(&mut setup.engine);
	let t2 = inbox(setup.engine.store(), None).into_iter().find(|row| row.thread_id == "t2").unwrap().key;
	let forwarded = |setup: &Setup| {
		let message = setup.engine.store().thread(t2).unwrap().remove(0);
		assert!(message.body_fetched && !message.body_later, "a forward is offered");
		let (parent, _, _) = crate::compose::reply::load_parent(&setup.engine.store().conn, "e3").unwrap().unwrap();
		assert!(!parent.pending && !parent.later, "and does not wait");
		(parent.text, parent.html)
	};
	assert_eq!(forwarded(&setup), ("Body of e3".to_string(), None));
	assert_eq!(body_requests(&setup, "e3"), 1);
	for step in 0..STAND_IN_TRIES {
		let (at, planned) = setup.engine.stand_ins_at.expect("asked again later");
		assert_eq!(planned, step);
		let wait = at - Instant::now();
		assert!(
			wait <= STAND_IN_DELAYS[step as usize] && wait + Duration::from_secs(60) > STAND_IN_DELAYS[step as usize]
		);
		run_until_idle(&mut setup.engine);
		assert_eq!(body_requests(&setup, "e3"), 1 + step as usize, "not before its time");
		setup.engine.stand_ins_at = Some((Instant::now(), step));
		run_until_idle(&mut setup.engine);
		assert_eq!(body_requests(&setup, "e3"), 2 + step as usize);
		assert_eq!(forwarded(&setup), ("Body of e3".to_string(), None));
	}
	assert_eq!(setup.engine.stand_ins_at, None, "it ends, and the text stays");
	assert!(setup.engine.store().conversation_messages_without_body(&[t2]).unwrap().is_empty());
}

#[test]
fn a_refused_body_becomes_whole_once_kite_reads_it_again() {
	for opened in [false, true] {
		let mut setup = refusing(&format!("refused-back-{opened}"), "e3");
		run_until_idle(&mut setup.engine);
		let t2 = inbox(setup.engine.store(), None).into_iter().find(|row| row.thread_id == "t2").unwrap().key;
		// Opening it asks again, uses up no try and writes nothing new.
		let shown = setup.engine.store().thread_signature(t2).unwrap();
		setup.engine.handle(SyncCommand::Open(t2));
		run_until_idle(&mut setup.engine);
		assert_eq!(body_requests(&setup, "e3"), 2);
		assert_eq!(setup.engine.store().stand_in_step().unwrap(), Some(0));
		assert_eq!(setup.engine.store().thread_signature(t2).unwrap(), shown);
		// A new start finds what the last run left, and waits its time.
		setup.engine.stand_ins_at = None;
		setup.engine.stand_ins_known = false;
		run_until_idle(&mut setup.engine);
		assert!(setup.engine.stand_ins_at.is_some_and(|(at, step)| step == 0 && at > Instant::now()));

		setup.kite.lock().unwrap().refused.clear();
		if opened {
			setup.engine.handle(SyncCommand::Open(t2));
		} else {
			setup.engine.stand_ins_at = Some((Instant::now(), 0));
		}
		setup.events.lock().unwrap().clear();
		run_until_idle(&mut setup.engine);
		assert!(setup.engine.store().thread(t2).unwrap()[0].html.is_some(), "the whole mail");
		assert_eq!(setup.engine.store().stand_in_step().unwrap(), None);
		let heard = if opened { SyncEvent::BodiesReady(t2) } else { SyncEvent::Changed };
		assert!(setup.events.lock().unwrap().contains(&heard), "an open conversation shows it");
	}
}

#[test]
fn a_mail_found_gone_while_its_body_is_asked_for_leaves_the_screen() {
	let mut setup = refusing("refused-gone", "e3");
	run_until_idle(&mut setup.engine);
	setup.kite.lock().unwrap().mail.retain(|mail| mail.id != "e3");
	setup.engine.stand_ins_at = Some((Instant::now(), 0));
	setup.events.lock().unwrap().clear();
	assert!(setup.engine.retry_stand_ins().unwrap());
	assert!(inbox(setup.engine.store(), None).iter().all(|row| row.thread_id != "t2"));
	assert!(setup.events.lock().unwrap().contains(&SyncEvent::Changed), "the list draws itself again");
}

#[test]
fn an_opened_conversation_gets_the_bodies_beside_one_kite_cannot_hand_over() {
	let mut setup = setup("bodies-beside", standard_mail());
	setup.engine.step().unwrap();
	let t1 = inbox(setup.engine.store(), None).into_iter().find(|row| row.thread_id == "t1").unwrap().key;
	let ids = setup.engine.store().conversation_messages_without_body(&[t1]).unwrap();
	assert!(ids.len() > 1);
	let (shared, bad) = (setup.kite.clone(), ids[0].clone());
	setup.transport.on(Method::Post, API, move |request: &Request| {
		let body: Value = serde_json::from_slice(request.body.as_deref().unwrap()).unwrap();
		let call = &body["methodCalls"][0];
		let asks = call[1]["fetchHTMLBodyValues"] == true
			&& call[1]["ids"].as_array().is_some_and(|ids| ids.iter().any(|id| *id == *bad));
		let mut answered = shared.lock().unwrap().handle(&body);
		if asks {
			answered["methodResponses"][0] = json!(["error", { "type": "serverUnavailable" }, call[2]]);
		}
		Ok(answer(200, answered))
	});
	// Another body was set aside a moment ago, so batches in the background are not split now.
	setup.engine.bodies_later_at = Some(Instant::now() + BODIES_LATER);
	setup.engine.open_conversation(t1).unwrap();
	assert_eq!(setup.engine.store().conversation_messages_without_body(&[t1]).unwrap(), [ids[0].clone()]);
}

#[test]
fn bodies_due_do_not_wake_an_engine_without_a_connection() {
	// Already due, and due while the backoff after the failed try still runs.
	assert_connects_once("bodies-offline", Duration::ZERO);
	assert_connects_once("bodies-offline-later", Duration::from_millis(300));
}

fn assert_connects_once(name: &str, due_in: Duration) {
	use std::sync::atomic::{AtomicUsize, Ordering};
	let mut setup = setup(name, standard_mail());
	let connects = Arc::new(AtomicUsize::new(0));
	let seen = connects.clone();
	setup.transport.on(Method::Get, "https://kite.example/jmap/session", move |_| {
		seen.fetch_add(1, Ordering::Relaxed);
		Ok(answer(503, json!({})))
	});
	assert!(setup.engine.bodies_later_at.is_some(), "a start asks for what an earlier run left");
	setup.engine.bodies_later_at = Some(Instant::now() + due_in);
	let (sender, receiver) = std::sync::mpsc::channel();
	let stop = std::thread::spawn(move || {
		std::thread::sleep(Duration::from_secs(1));
		let _ = sender.send(SyncCommand::Shutdown);
	});
	setup.engine.run(&receiver);
	stop.join().unwrap();
	assert_eq!(connects.load(Ordering::Relaxed), 1, "the next try waits for the backoff");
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
	assert_eq!(setup.engine.outbox.pending_entities(MAIL_SEEN).unwrap().len(), 2);
}

#[test]
fn a_body_answer_too_slow_is_asked_for_in_halves_and_one_slow_message_given_up() {
	let mut setup = setup("slow", standard_mail());
	setup.engine.step().unwrap();
	let shared = setup.kite.clone();
	setup.transport.on(Method::Post, API, move |request: &Request| {
		let body: Value = serde_json::from_slice(request.body.as_deref().unwrap()).unwrap();
		let call = &body["methodCalls"][0];
		let ids = call[1]["ids"].as_array().cloned().unwrap_or_default();
		if call[1]["fetchHTMLBodyValues"] == true && (ids.len() > 1 || ids[0] == "e3") {
			return Err(HttpError::Timeout("slow".into()));
		}
		Ok(answer(200, shared.lock().unwrap().handle(&body)))
	});
	// The first time e3 times out alone, the step fails (it may be the connection); the second time it is given up.
	let mut failures = 0;
	for _ in 0..100 {
		match setup.engine.step() {
			Ok(true) => {}
			Ok(false) => break,
			Err(_) => failures += 1,
		}
	}
	assert_eq!(failures, 1);
	let store = setup.engine.store();
	assert!(store.messages_without_body(100).unwrap().is_empty());
	let t2 = inbox(store, None).into_iter().find(|row| row.thread_id == "t2").unwrap();
	assert!(store.thread(t2.key).unwrap()[0].html.is_none(), "e3 is unavailable");
	let t1 = inbox(store, None).into_iter().find(|row| row.thread_id == "t1").unwrap();
	assert!(store.thread(t1.key).unwrap().iter().all(|message| message.html.is_some()));
}

#[test]
fn a_folder_this_account_may_only_read_is_never_marked_read() {
	let mut kite = standard_mail();
	kite.read_only.push("m2~inbox".into());
	let mut setup = setup("may-set-seen", kite);
	run_until_idle(&mut setup.engine);
	let t5 = inbox(setup.engine.store(), None).into_iter().find(|row| row.thread_id == "t5").unwrap();
	setup.engine.mark_read(t5.key).unwrap();
	assert!(setup.engine.outbox.is_empty().unwrap());
	assert_eq!(inbox(setup.engine.store(), None).into_iter().find(|row| row.key == t5.key).unwrap().unread_count, 1);
	// Its own mailbox's folder still can.
	let t1 = inbox(setup.engine.store(), None).into_iter().find(|row| row.thread_id == "t1").unwrap();
	setup.engine.mark_read(t1.key).unwrap();
	assert_eq!(setup.engine.outbox.len().unwrap(), 2);
}

#[test]
fn three_mailboxes_sync_over_several_requests() {
	let mut kite = standard_mail();
	kite.folders.push(("m3".into(), None, None));
	kite.folders.push(("m3~inbox".into(), Some("m3".into()), Some("inbox".into())));
	kite.revisions.insert("m3".into(), 1);
	kite.add("e7", "t7", "m3~inbox", 2_500, false);
	let mut setup = setup("three", kite);
	setup.transport.on(Method::Get, "https://kite.example/jmap/session", |_| {
		let mut document = session();
		// Two lists (a query and a get each) per request.
		document["capabilities"][crate::jmap::CORE]["maxCallsInRequest"] = json!(4);
		Ok(answer(200, document))
	});
	run_until_idle(&mut setup.engine);
	let rows = inbox(setup.engine.store(), None);
	assert_eq!(rows.len(), 4, "every mailbox's Inbox");
	assert!(rows.iter().any(|row| row.thread_id == "t7"));
	let kite = setup.kite.lock().unwrap();
	let list_requests = kite.requests.iter().filter(|request| !queried_folders(request).is_empty()).count();
	assert_eq!(list_requests, 3, "five lists, two per request");
	assert!(kite.requests.iter().all(|request| request["methodCalls"].as_array().unwrap().len() <= 4));
}

#[test]
fn read_marks_go_in_sets_the_server_allows_and_failed_requests_never_count() {
	let mut setup = setup("outbox-sets", standard_mail());
	setup.transport.on(Method::Get, "https://kite.example/jmap/session", |_| {
		let mut document = session();
		document["capabilities"][crate::jmap::CORE]["maxObjectsInSet"] = json!(1);
		Ok(answer(200, document))
	});
	run_until_idle(&mut setup.engine);
	let t1 = inbox(setup.engine.store(), None).into_iter().find(|row| row.thread_id == "t1").unwrap();
	setup.engine.mark_read(t1.key).unwrap();

	// The server is down: the marks wait, uncounted, and the engine backs off.
	let shared = setup.kite.clone();
	setup.transport.on(Method::Post, API, move |request: &Request| {
		let body: Value = serde_json::from_slice(request.body.as_deref().unwrap()).unwrap();
		if body["methodCalls"][0][0] == "Email/set" {
			return Ok(Response { status: 503, headers: Vec::new(), body: Vec::new() });
		}
		Ok(answer(200, shared.lock().unwrap().handle(&body)))
	});
	assert!(setup.engine.step().is_err());
	assert_eq!(setup.engine.outbox.len().unwrap(), 2);
	assert_eq!(setup.engine.outbox.attempts("e1").unwrap() + setup.engine.outbox.attempts("e2").unwrap(), 0);

	let shared = setup.kite.clone();
	setup.transport.on(Method::Post, API, move |request: &Request| {
		let body: Value = serde_json::from_slice(request.body.as_deref().unwrap()).unwrap();
		Ok(answer(200, shared.lock().unwrap().handle(&body)))
	});
	setup.engine.outbox.make_due().unwrap();
	setup.kite.lock().unwrap().requests.clear();
	run_until_idle(&mut setup.engine);
	assert!(setup.engine.outbox.is_empty().unwrap());
	let kite = setup.kite.lock().unwrap();
	let sets: Vec<&Value> =
		kite.requests.iter().map(|request| &request["methodCalls"][0]).filter(|call| call[0] == "Email/set").collect();
	assert_eq!(sets.len(), 2, "one message per set");
	assert!(sets.iter().all(|call| call[1]["update"].as_object().unwrap().len() == 1));
}

#[test]
fn a_mark_the_server_refuses_itself_counts_and_backs_off_alone() {
	let mut setup = setup("outbox-refused", standard_mail());
	run_until_idle(&mut setup.engine);
	let t1 = inbox(setup.engine.store(), None).into_iter().find(|row| row.thread_id == "t1").unwrap();
	setup.engine.mark_read(t1.key).unwrap();
	let shared = setup.kite.clone();
	setup.transport.on(Method::Post, API, move |request: &Request| {
		let body: Value = serde_json::from_slice(request.body.as_deref().unwrap()).unwrap();
		if body["methodCalls"][0][0] == "Email/set" {
			// e1 is refused (busy), e2 is gone.
			let id = body["methodCalls"][0][2].clone();
			let mut kite = shared.lock().unwrap();
			kite.find("e1").seen = false;
			let set = json!(["Email/set", { "updated": {}, "notUpdated": {
				"e1": { "type": "rateLimit" }, "e2": { "type": "notFound" } } }, id]);
			return Ok(answer(200, json!({ "methodResponses": [set], "sessionState": "s" })));
		}
		Ok(answer(200, shared.lock().unwrap().handle(&body)))
	});
	run_until_idle(&mut setup.engine);
	assert_eq!(setup.engine.outbox.len().unwrap(), 1, "the gone message's mark is dropped");
	assert_eq!(setup.engine.outbox.attempts("e1").unwrap(), 1, "the refused one counts once and waits");
}

#[test]
fn a_rejected_token_is_renewed_once_and_the_sync_goes_on() {
	struct Rotating(Mutex<String>);
	impl Credentials for Rotating {
		fn access_token(&self) -> Result<String, AuthError> {
			Ok(self.0.lock().unwrap().clone())
		}
		fn refresh_after_rejection(&self, _: &str) -> Result<String, AuthError> {
			*self.0.lock().unwrap() = "fresh".into();
			Ok("fresh".into())
		}
		fn scopes(&self) -> Vec<String> {
			crate::oauth::APP_SCOPES.iter().map(|scope| scope.to_string()).collect()
		}
	}
	let mut setup = setup("refresh", standard_mail());
	setup.engine.config.credentials = Arc::new(Rotating(Mutex::new("stale".into())));
	let shared = setup.kite.clone();
	let fresh_only = |request: &Request| request.headers.iter().any(|(_, value)| value == "Bearer fresh");
	setup.transport.on(Method::Get, "https://kite.example/jmap/session", move |request| {
		if !fresh_only(request) {
			return Ok(Response { status: 401, headers: Vec::new(), body: Vec::new() });
		}
		Ok(answer(200, session()))
	});
	setup.transport.on(Method::Post, API, move |request: &Request| {
		if !fresh_only(request) {
			return Ok(Response { status: 401, headers: Vec::new(), body: Vec::new() });
		}
		let body: Value = serde_json::from_slice(request.body.as_deref().unwrap()).unwrap();
		Ok(answer(200, shared.lock().unwrap().handle(&body)))
	});
	run_until_idle(&mut setup.engine);
	assert_eq!(inbox(setup.engine.store(), None).len(), 3);
}

#[test]
fn a_sign_out_stops_every_task_and_keeps_the_outbox() {
	let mut setup = setup_with("signed-out", standard_mail(), vec![Box::new(crate::example::ExampleSync)]);
	let notes = serve_notes(&setup.transport);
	run_until_idle(&mut setup.engine);
	let t1 = inbox(setup.engine.store(), None).into_iter().find(|row| row.thread_id == "t1").unwrap();
	notes.lock().unwrap().all = Some(Response { status: 503, headers: Vec::new(), body: Vec::new() });
	setup.engine.handle(SyncCommand::Domain { domain: "example", command: crate::example::create_command("Kept") });
	let _ = setup.engine.step();
	setup.engine.mark_read(t1.key).unwrap();
	let unauthorized = |_: &Request| Ok(Response { status: 401, headers: Vec::new(), body: Vec::new() });
	setup.transport.on(Method::Post, API, unauthorized);
	setup.transport.on(Method::Get, "https://kite.example/jmap/session", unauthorized);
	notes.lock().unwrap().all = Some(Response { status: 401, headers: Vec::new(), body: Vec::new() });
	setup.engine.outbox.make_due().unwrap();
	let error = loop {
		match setup.engine.step() {
			Ok(_) => {}
			Err(error) => break error,
		}
	};
	assert!(error.signed_out().is_some(), "{error}");
	assert_eq!(setup.engine.outbox.len().unwrap(), 3, "two read marks and the note wait for the next sign-in");
	assert_eq!(setup.engine.outbox.attempts("e1").unwrap(), 0);
}

/// The fake server's side of the example module.
#[derive(Default)]
struct Notes {
	notes: Vec<(String, String, String)>,
	next: u32,
	/// Creates with this title are refused once with this status.
	refuse_once: Vec<(String, u16)>,
	/// Creates with this title are made, but the answer is lost once.
	lose_answer_once: Vec<String>,
	/// Every request answers this instead, while set.
	all: Option<Response>,
	/// The client ids creates carried, in order.
	client_ids: Vec<(String, String)>,
}

fn serve_notes(transport: &FakeTransport) -> Arc<Mutex<Notes>> {
	let notes = Arc::new(Mutex::new(Notes::default()));
	let url = format!("{ORIGIN}{}", crate::example::NOTES_PATH);
	let shared = notes.clone();
	transport.on(Method::Get, &url, move |_| {
		let notes = shared.lock().unwrap();
		if let Some(response) = &notes.all {
			return Ok(response.clone());
		}
		let list: Vec<Value> = notes.notes.iter().map(|(id, title, _)| json!({ "id": id, "title": title })).collect();
		Ok(answer(200, json!({ "notes": list })))
	});
	let shared = notes.clone();
	transport.on(Method::Post, &url, move |request| {
		let mut notes = shared.lock().unwrap();
		if let Some(response) = &notes.all {
			return Ok(response.clone());
		}
		let body: Value = serde_json::from_slice(request.body.as_deref().unwrap()).unwrap();
		let (client_id, title) = (body["clientId"].as_str().unwrap(), body["title"].as_str().unwrap());
		notes.client_ids.push((title.to_string(), client_id.to_string()));
		if let Some(index) = notes.refuse_once.iter().position(|(refused, _)| refused == title) {
			let (_, status) = notes.refuse_once.remove(index);
			return Ok(answer(status, json!({ "error": "refused" })));
		}
		if let Some((id, title, _)) = notes.notes.iter().find(|(_, _, made)| made == client_id) {
			return Ok(answer(200, json!({ "id": id, "title": title, "replayed": true })));
		}
		notes.next += 1;
		let id = format!("n{}", notes.next);
		notes.notes.push((id.clone(), title.to_string(), client_id.to_string()));
		if let Some(index) = notes.lose_answer_once.iter().position(|lost| lost == title) {
			notes.lose_answer_once.remove(index);
			return Err(HttpError::Network("connection reset".into()));
		}
		Ok(answer(201, json!({ "id": id, "title": title })))
	});
	let shared = notes.clone();
	transport.on(Method::Patch, &format!("{url}/*"), move |request| {
		let mut notes = shared.lock().unwrap();
		if let Some(response) = &notes.all {
			return Ok(response.clone());
		}
		let id = request.url.rsplit('/').next().unwrap().to_string();
		let body: Value = serde_json::from_slice(request.body.as_deref().unwrap()).unwrap();
		match notes.notes.iter_mut().find(|(note, _, _)| *note == id) {
			Some(note) => {
				note.1 = body["title"].as_str().unwrap().to_string();
				Ok(answer(200, json!({ "id": id, "title": note.1 })))
			}
			None => Ok(answer(404, json!({ "error": "not found" }))),
		}
	});
	notes
}

fn example_titles(engine: &Engine) -> Vec<String> {
	let mut titles: Vec<String> =
		crate::example::notes(&engine.store().conn).unwrap().into_iter().map(|note| note.title).collect();
	titles.sort();
	titles
}

/// PLAN.md 7.7's acceptance, headless: the example module registers, syncs on its own task with the account's
/// client and token, writes its own table, and sends its outbox per note in order, with a replay that never makes
/// a note twice.
#[test]
fn the_example_module_runs_through_the_chain() {
	let mut setup = setup_with("example", standard_mail(), vec![Box::new(crate::example::ExampleSync)]);
	let notes = serve_notes(&setup.transport);
	notes.lock().unwrap().notes.push(("n0".into(), "From the web".into(), "web".into()));
	run_until_idle(&mut setup.engine);
	assert_eq!(example_titles(&setup.engine), ["From the web"], "the due refresh read the server's notes");
	let reads = setup.transport.requests_to(&format!("{ORIGIN}{}", crate::example::NOTES_PATH));
	assert!(reads.iter().all(|request| request.headers.contains(&("Authorization".into(), "Bearer at".into()))));
	assert_eq!(inbox(setup.engine.store(), None).len(), 3, "and mail synced as ever");

	// A's create is refused once; B is another note and is not held up; A's rename waits behind A's create.
	notes.lock().unwrap().refuse_once.push(("A".into(), 422));
	let domain = "example";
	setup.engine.handle(SyncCommand::Domain { domain, command: crate::example::create_command("A") });
	let a = crate::example::notes(&setup.engine.store().conn).unwrap().into_iter().find(|n| n.title == "A").unwrap();
	setup.engine.handle(SyncCommand::Domain { domain, command: crate::example::rename_command(&a.id, "A2") });
	setup.engine.handle(SyncCommand::Domain { domain, command: crate::example::create_command("B") });
	assert_eq!(example_titles(&setup.engine), ["A2", "B", "From the web"], "local first");
	assert!(setup.events.lock().unwrap().contains(&SyncEvent::DomainChanged("example")));
	run_until_idle(&mut setup.engine);
	{
		let notes = notes.lock().unwrap();
		let titles: Vec<&str> = notes.notes.iter().map(|(_, title, _)| title.as_str()).collect();
		assert_eq!(titles, ["From the web", "B"]);
	}
	assert!(setup.transport.requests.lock().unwrap().iter().all(|request| request.method != Method::Patch));
	assert_eq!(setup.engine.outbox.attempts(&a.id).unwrap(), 1);

	// Its time comes: the create, then the rename of the note the server made.
	setup.engine.outbox.make_due().unwrap();
	run_until_idle(&mut setup.engine);
	{
		let notes = notes.lock().unwrap();
		let titles: Vec<&str> = notes.notes.iter().map(|(_, title, _)| title.as_str()).collect();
		assert_eq!(titles, ["From the web", "B", "A2"]);
		let ids: Vec<&String> = notes.client_ids.iter().filter(|(title, _)| title == "A").map(|(_, id)| id).collect();
		assert_eq!(ids.len(), 2);
		assert_eq!(ids[0], ids[1], "the same client id each time");
	}
	assert!(setup.engine.outbox.pending("example").unwrap().is_empty());

	// The answer to C's create is lost: it goes again with the same client id and the server answers the note it
	// made, so there is one C.
	notes.lock().unwrap().lose_answer_once.push("C".into());
	setup.engine.handle(SyncCommand::Domain { domain, command: crate::example::create_command("C") });
	run_until_idle(&mut setup.engine);
	setup.engine.handle(SyncCommand::SyncNow);
	setup.engine.outbox.make_due().unwrap();
	run_until_idle(&mut setup.engine);
	let notes = notes.lock().unwrap();
	assert_eq!(notes.notes.iter().filter(|(_, title, _)| title == "C").count(), 1);
	assert_eq!(notes.client_ids.iter().filter(|(title, _)| title == "C").count(), 2);
	drop(notes);
	assert!(setup.engine.outbox.pending("example").unwrap().is_empty());
	assert_eq!(example_titles(&setup.engine), ["A2", "B", "C", "From the web"]);
}

#[test]
fn a_module_error_never_stalls_mail() {
	let mut setup = setup_with("module-errors", standard_mail(), vec![Box::new(crate::example::ExampleSync)]);
	let notes = serve_notes(&setup.transport);
	run_until_idle(&mut setup.engine);
	let sessions = || setup.transport.requests_to("https://kite.example/jmap/session").len();

	// A 500 on every route: the task backs off alone, mail goes on.
	notes.lock().unwrap().all = Some(answer(500, json!({ "error": "boom" })));
	setup.kite.lock().unwrap().add("e8", "t8", "m1~inbox", 3_000, false);
	setup.engine.handle(SyncCommand::SyncNow);
	run_until_idle(&mut setup.engine);
	assert!(inbox(setup.engine.store(), None).iter().any(|row| row.thread_id == "t8"));

	// A 404: the session is read again once before the task's next try, then the task backs off.
	notes.lock().unwrap().all = Some(answer(404, json!({ "error": "not found" })));
	let before = sessions();
	setup.engine.handle(SyncCommand::SyncNow);
	run_until_idle(&mut setup.engine);
	assert_eq!(sessions(), before + 1);
	setup.kite.lock().unwrap().add("e9", "t9", "m1~inbox", 3_100, false);
	setup.engine.handle(SyncCommand::SyncNow);
	run_until_idle(&mut setup.engine);
	assert!(inbox(setup.engine.store(), None).iter().any(|row| row.thread_id == "t9"));

	// A 403 for a scope that is not the module's own (sending mail) counts against the action, nothing is hidden.
	notes.lock().unwrap().all = Some(answer(403, json!({ "error": "insufficient_scope", "scope": "mail:send" })));
	setup.engine.handle(SyncCommand::Domain { domain: "example", command: crate::example::create_command("Invite") });
	setup.engine.handle(SyncCommand::SyncNow);
	run_until_idle(&mut setup.engine);
	assert!(!setup.events.lock().unwrap().iter().any(|event| matches!(event, SyncEvent::ModuleHidden(_))));
	let invite = crate::example::notes(&setup.engine.store().conn).unwrap().into_iter().find(|n| n.title == "Invite");
	assert_eq!(setup.engine.outbox.attempts(&invite.unwrap().id).unwrap(), 1);

	// A 403 for its own scope hides it, and nothing more is asked of it.
	notes.lock().unwrap().all = Some(answer(403, json!({ "error": "insufficient_scope", "scope": "example:read" })));
	setup.engine.handle(SyncCommand::SyncNow);
	run_until_idle(&mut setup.engine);
	assert!(setup.events.lock().unwrap().contains(&SyncEvent::ModuleHidden("example")));
	let asked = setup.transport.requests_to(&format!("{ORIGIN}{}", crate::example::NOTES_PATH)).len();
	setup.kite.lock().unwrap().add("e10", "t10", "m1~inbox", 3_200, false);
	setup.engine.handle(SyncCommand::SyncNow);
	run_until_idle(&mut setup.engine);
	assert_eq!(setup.transport.requests_to(&format!("{ORIGIN}{}", crate::example::NOTES_PATH)).len(), asked);
	assert!(inbox(setup.engine.store(), None).iter().any(|row| row.thread_id == "t10"));
}

#[test]
fn the_server_fills_in_a_search_with_mail_not_held_here() {
	let mut kite = Kite::new();
	for index in 0..150 {
		kite.add(&format!("e{index}"), &format!("t{index}"), "m1~inbox", 10_000 + index, true);
	}
	kite.add("e12x", "t12x", "m2~inbox", 5_000, true);
	let mut setup = setup("server-search", kite);
	setup.engine.handle(SyncCommand::SetPaused(true));
	run_until_idle(&mut setup.engine);
	assert_eq!(setup.engine.store().message_count().unwrap(), FIRST_PAGE as i64 + 1, "e12 is beyond the first page");
	setup.kite.lock().unwrap().requests.clear();
	setup.events.lock().unwrap().clear();

	// Typing on: only the newest search is sent.
	setup.engine.handle(SyncCommand::Search { generation: 1, text: "e1".into(), mailbox_key: None, folder: None });
	setup.engine.handle(SyncCommand::Search { generation: 2, text: "E12".into(), mailbox_key: Some(1), folder: None });
	assert!(setup.engine.step().unwrap());
	let kite = setup.kite.lock().unwrap();
	assert_eq!(kite.requests.len(), 2, "the query, then the one message not held here");
	assert_eq!(
		kite.requests[0]["methodCalls"][0][1]["filter"],
		json!({ "operator": "AND", "conditions": [{ "text": "e12" }, { "inMailbox": "m1" }] })
	);
	assert_eq!(kite.requests[0]["methodCalls"][0][1]["limit"], json!(SERVER_SEARCH_LIMIT));
	assert_eq!(kite.requests[1]["methodCalls"][0][1]["ids"], json!(["e12"]));
	drop(kite);
	let events = setup.events.lock().unwrap().clone();
	let expected: Vec<String> =
		std::iter::once("e12".to_string()).chain((120..130).rev().map(|index| format!("e{index}"))).collect();
	let mut newest_first = expected[1..].to_vec();
	newest_first.push("e12".into());
	assert_eq!(events.last(), Some(&SyncEvent::SearchHits { generation: 2, ids: newest_first.clone() }));
	assert!(events.contains(&SyncEvent::Changed), "e12 is in the store now");
	assert_eq!(setup.engine.store().unknown_message_ids(&expected).unwrap(), Vec::<String>::new());
	let query = crate::search::SearchQuery::parse("e12");
	let scope = crate::search::SearchScope { mailbox_key: Some(1), folder: None };
	assert_eq!(setup.engine.store().search_keys(&query, &scope, &newest_first).unwrap().len(), 11);
	assert!(!setup.engine.step().unwrap(), "nothing more to do");
}

#[test]
fn an_offline_engine_answers_a_search_with_nothing_more() {
	let mut setup = setup("offline-search", standard_mail());
	setup.engine.config.offline = true;
	setup.engine.handle(SyncCommand::Search { generation: 7, text: "kite".into(), mailbox_key: None, folder: None });
	assert!(setup.engine.step().unwrap());
	assert_eq!(setup.events.lock().unwrap().last(), Some(&SyncEvent::SearchHits { generation: 7, ids: Vec::new() }));
	assert!(setup.kite.lock().unwrap().requests.is_empty());
}

#[test]
fn a_server_search_covers_the_folders_the_local_one_does() {
	let mut kite = standard_mail();
	kite.folders.push(("m1~junk".into(), Some("m1".into()), Some("junk".into())));
	let mut setup = setup("search-scope", kite);
	setup.engine.handle(SyncCommand::SetPaused(true));
	run_until_idle(&mut setup.engine);
	let store = setup.engine.store();
	// Every folder but Spam and Trash, in every mailbox or one.
	assert_eq!(
		store.search_scope_filter(None, None).unwrap(),
		Some(vec![json!({ "inMailboxOtherThan": ["m1~junk"] })])
	);
	assert_eq!(
		store.search_scope_filter(Some(1), None).unwrap(),
		Some(vec![json!({ "inMailbox": "m1" }), json!({ "inMailboxOtherThan": ["m1~junk"] })])
	);
	assert_eq!(store.search_scope_filter(Some(2), None).unwrap(), Some(vec![json!({ "inMailbox": "m2" })]));
	// Spam open: that folder alone; a mailbox without one has nothing to ask.
	assert_eq!(store.search_scope_filter(None, Some("spam")).unwrap(), Some(vec![json!({ "inMailbox": "m1~junk" })]));
	assert_eq!(store.search_scope_filter(Some(2), Some("spam")).unwrap(), None);

	// A search that fails on the way is asked again once the engine is back, then ends with nothing more.
	setup.engine.handle(SyncCommand::SetPaused(false));
	setup
		.transport
		.on(Method::Post, API, |_: &Request| Ok(Response { status: 503, headers: Vec::new(), body: Vec::new() }));
	setup.events.lock().unwrap().clear();
	setup.engine.handle(SyncCommand::Search { generation: 3, text: "kite".into(), mailbox_key: None, folder: None });
	for _ in 0..SEARCH_ATTEMPTS - 1 {
		assert!(setup.engine.step().is_err());
		assert!(setup.engine.search.is_some(), "kept for another try");
	}
	assert!(setup.engine.step().is_err());
	assert!(setup.engine.search.is_none());
	assert_eq!(setup.events.lock().unwrap().last(), Some(&SyncEvent::SearchHits { generation: 3, ids: Vec::new() }));
}

/// The fake server's side of the calendar (B9): its events and its change log.
#[derive(Default)]
struct Calendar {
	events: Vec<Value>,
	/// `(seq, event id)`, as `calendar_changes` holds them.
	log: Vec<(u64, String)>,
	epoch: String,
	/// The log answers 410 while set (a restore, or a state older than the log).
	gone: bool,
	/// The server has no log yet (409 MIGRATION_PENDING).
	no_log: bool,
	/// The session lists the calendar (the module is on for the person).
	offered: bool,
	/// Client ids another account's events hold (`ID_TAKEN`).
	taken: Vec<String>,
	/// The answer to the next write is lost on its way (the server did the write).
	lose_next_answer: bool,
	/// Invitations sent: `(event id, kind)`.
	invitations: Vec<(String, String)>,
	/// Invitations are refused (403: the token may not send mail from the mailbox).
	refuse_invites: bool,
	/// Addresses on the bounced list (409 `SUPPRESSED_RECIPIENT` for an invitation to one).
	suppressed: Vec<String>,
	/// The next writes fail with a 500 before anything is done.
	fail_next: u32,
	/// The next write is done (invitations too), and then the server fails with a 500.
	fail_after_next: bool,
	/// The next writes are refused with a 400.
	refuse_next: u32,
	/// A change to one time of a series answers that the time is gone (`OCCURRENCE_GONE`).
	occurrence_gone: bool,
	/// The next write never reaches the server: no connection is made.
	unreachable_next: bool,
	/// The next write is done (invitations too), and then the connection is reset before the answer.
	reset_after_next: bool,
	/// The next writes are answered 429 (too many requests) before anything is done.
	busy_next: u32,
}

const CALENDAR_PAGE: usize = 2;

impl Calendar {
	/// The failure asked for before a write, if any.
	fn fails(&mut self) -> Option<Result<Response, crate::http::HttpError>> {
		if std::mem::take(&mut self.unreachable_next) {
			return Some(Err(crate::http::HttpError::Network("connection refused".into())));
		}
		if self.busy_next > 0 {
			self.busy_next -= 1;
			return Some(Ok(answer(429, json!({ "error": "Too many requests" }))));
		}
		if self.fail_next > 0 {
			self.fail_next -= 1;
			return Some(Ok(answer(500, json!({ "error": "Internal error" }))));
		}
		if self.refuse_next > 0 {
			self.refuse_next -= 1;
			return Some(Ok(answer(400, json!({ "error": "Enter a title and valid event times" }))));
		}
		None
	}

	/// The refusal of an invitation to `attendees`, if any.
	fn refuses_invites(&self, attendees: &Value) -> Option<Response> {
		if self.refuse_invites {
			return Some(answer(
				403,
				json!({ "error": "Sending invitations requires mail send permission for this mailbox" }),
			));
		}
		let listed = attendees
			.as_array()
			.into_iter()
			.flatten()
			.any(|address| self.suppressed.iter().any(|listed| address == listed.as_str()));
		listed.then(|| answer(409, json!({ "error": "ana@example.com bounced", "code": "SUPPRESSED_RECIPIENT" })))
	}

	fn head(&self) -> u64 {
		self.log.last().map_or(0, |(seq, _)| *seq)
	}

	fn write(&mut self, event: Value) {
		let id = event["id"].as_str().unwrap().to_string();
		self.events.retain(|held| held["id"] != event["id"]);
		self.events.push(event);
		let seq = self.head() + 1;
		self.log.push((seq, id));
	}

	fn delete(&mut self, id: &str) {
		self.events.retain(|held| held["id"] != id);
		let seq = self.head() + 1;
		self.log.push((seq, id.to_string()));
	}
}

fn calendar_event(id: &str, title: &str, start: &str, end: &str, repeat: &str) -> Value {
	json!({ "id": id, "userId": "u", "mailboxId": null, "title": title, "description": "", "location": "",
		"attendees": "[]", "color": "#2563eb", "repeat": repeat, "repeatDays": "[]", "repeatAnchorDay": null,
		"repeatUntil": null, "excludedOccurrences": "[]", "timeZone": "Europe/Amsterdam", "startsAt": start,
		"endsAt": end, "status": "confirmed", "updatedAt": "2026-12-01T00:00:00.000Z" })
}

fn query(url: &str) -> std::collections::HashMap<String, String> {
	url::Url::parse(url).unwrap().query_pairs().into_owned().collect()
}

fn serve_calendar(transport: &FakeTransport, offered: bool) -> Arc<Mutex<Calendar>> {
	let calendar = Arc::new(Mutex::new(Calendar { epoch: "00000000000000a1".into(), offered, ..Calendar::default() }));
	let shared = calendar.clone();
	transport.on(Method::Get, "https://kite.example/jmap/session", move |_| {
		let mut document = session();
		if shared.lock().unwrap().offered {
			document["capabilities"][crate::jmap::KITE_APP] = json!({ "modules": ["calendar"] });
		}
		Ok(answer(200, document))
	});
	let shared = calendar.clone();
	transport.on(Method::Post, &format!("{ORIGIN}{}", crate::calendar::sync::EVENTS_PATH), move |request| {
		let mut calendar = shared.lock().unwrap();
		if !calendar.offered {
			return Ok(answer(404, json!({ "error": "Not found" })));
		}
		let input: Value = serde_json::from_slice(request.body.as_deref().unwrap()).unwrap();
		let id = input["id"].as_str().unwrap().to_string();
		if let Some(failed) = calendar.fails() {
			return failed;
		}
		if calendar.taken.contains(&id) {
			return Ok(answer(409, json!({ "error": "taken", "code": "ID_TAKEN" })));
		}
		if let Some(row) = calendar.events.iter().find(|event| event["id"] == id.as_str()) {
			return Ok(answer(200, json!({ "event": row, "replayed": true })));
		}
		let row = server_row(&id, &input, None);
		if input["mailboxId"].is_string() && input["attendees"].as_array().is_some_and(|a| !a.is_empty()) {
			if let Some(refused) = calendar.refuses_invites(&input["attendees"]) {
				return Ok(refused);
			}
			calendar.invitations.push((id.clone(), "invitation".into()));
		}
		calendar.write(row.clone());
		lost_or(&mut calendar, json!({ "event": row }))
	});
	let shared = calendar.clone();
	let events_prefix = format!("{ORIGIN}{}/*", crate::calendar::sync::EVENTS_PATH);
	transport.on(Method::Patch, &events_prefix, move |request| {
		let mut calendar = shared.lock().unwrap();
		let target = target_of(&request.url);
		let input: Value = serde_json::from_slice(request.body.as_deref().unwrap()).unwrap();
		let (series_id, at) = split_target(&target);
		if let Some(failed) = calendar.fails() {
			return failed;
		}
		if let Some(new_id) = input["newId"].as_str()
			&& let Some(row) = calendar.events.iter().find(|event| event["id"] == new_id)
		{
			let series = calendar.events.iter().find(|event| event["id"] == series_id.as_str()).cloned();
			let rows: Vec<Value> = std::iter::once(row.clone()).chain(series).collect();
			return Ok(answer(200, json!({ "ok": true, "changed": rows, "removed": [], "replayed": true })));
		}
		let Some(existing) = calendar.events.iter().find(|event| event["id"] == series_id.as_str()).cloned() else {
			return Ok(answer(404, json!({ "error": "Event not found", "code": "EVENT_NOT_FOUND" })));
		};
		if at.is_some() && calendar.occurrence_gone {
			return Ok(answer(404, json!({ "error": "That time is gone", "code": "OCCURRENCE_GONE" })));
		}
		if input["from"].is_string() {
			if let Some(refused) = calendar.refuses_invites(&input["attendees"]) {
				return Ok(refused);
			}
			calendar.invitations.push((series_id.clone(), "update".into()));
		}
		let answer_rows = match (input["scope"].as_str(), at) {
			(Some("occurrence"), Some(at)) => {
				let mut series = existing.clone();
				let mut excluded: Vec<i64> =
					serde_json::from_str(series["excludedOccurrences"].as_str().unwrap()).unwrap();
				excluded.push(at);
				series["excludedOccurrences"] = json!(serde_json::to_string(&excluded).unwrap());
				let mut single = server_row(input["newId"].as_str().unwrap(), &input, Some(&existing));
				single["repeat"] = json!("none");
				calendar.write(series.clone());
				calendar.write(single.clone());
				vec![single, series]
			}
			(_, Some(at)) => {
				let mut series = existing.clone();
				series["repeatUntil"] = json!(crate::calendar::sync::iso(at));
				let split = server_row(input["newId"].as_str().unwrap(), &input, Some(&existing));
				calendar.write(series.clone());
				calendar.write(split.clone());
				vec![split, series]
			}
			_ => {
				let row = server_row(&series_id, &input, Some(&existing));
				calendar.write(row.clone());
				vec![row]
			}
		};
		lost_or(&mut calendar, json!({ "ok": true, "changed": answer_rows, "removed": [] }))
	});
	let shared = calendar.clone();
	transport.on(Method::Delete, &events_prefix, move |request| {
		let mut calendar = shared.lock().unwrap();
		let target = target_of(&request.url);
		let (series_id, at) = split_target(&target);
		let input: Value =
			request.body.as_deref().map(|body| serde_json::from_slice(body).unwrap()).unwrap_or(json!({}));
		if let Some(failed) = calendar.fails() {
			return failed;
		}
		if at.is_some() && calendar.occurrence_gone {
			return Ok(answer(404, json!({ "error": "That time is gone", "code": "OCCURRENCE_GONE" })));
		}
		let Some(existing) = calendar.events.iter().find(|event| event["id"] == series_id.as_str()).cloned() else {
			return Ok(answer(404, json!({ "error": "Event not found", "code": "EVENT_NOT_FOUND" })));
		};
		match (input["scope"].as_str(), at) {
			(Some("occurrence"), Some(at)) => {
				let mut series = existing;
				let mut excluded: Vec<i64> =
					serde_json::from_str(series["excludedOccurrences"].as_str().unwrap()).unwrap();
				excluded.push(at);
				series["excludedOccurrences"] = json!(serde_json::to_string(&excluded).unwrap());
				calendar.write(series.clone());
				lost_or(&mut calendar, json!({ "ok": true, "changed": [series], "removed": [] }))
			}
			_ => {
				calendar.delete(&series_id);
				lost_or(&mut calendar, json!({ "ok": true, "changed": [], "removed": [series_id] }))
			}
		}
	});
	let shared = calendar.clone();
	transport.on(Method::Get, &format!("{ORIGIN}{}", crate::calendar::sync::EVENTS_PATH), move |request| {
		let calendar = shared.lock().unwrap();
		let query = query(&request.url);
		let (start, end) = (
			crate::calendar::parse_instant(&query["start"]).unwrap(),
			crate::calendar::parse_instant(&query["end"]).unwrap(),
		);
		let events: Vec<&Value> = calendar
			.events
			.iter()
			.filter(|event| {
				let at = |name: &str| crate::calendar::parse_instant(event[name].as_str().unwrap()).unwrap();
				at("startsAt") < end && (at("endsAt") >= start || event["repeat"] != "none")
			})
			.collect();
		Ok(answer(200, json!({ "events": events })))
	});
	let shared = calendar.clone();
	transport.on(Method::Get, &format!("{ORIGIN}{}", crate::calendar::sync::CHANGES_PATH), move |request| {
		let calendar = shared.lock().unwrap();
		if calendar.no_log {
			return Ok(answer(409, json!({ "code": "MIGRATION_PENDING" })));
		}
		let state = |seq: u64| format!("{}-{seq}", calendar.epoch);
		let Some(since) = query(&request.url).get("since").cloned() else {
			return Ok(answer(
				200,
				json!({ "state": state(calendar.head()), "changed": [], "removed": [], "hasMore": false }),
			));
		};
		let (epoch, seq) = since.split_once('-').unwrap();
		if calendar.gone || epoch != calendar.epoch {
			return Ok(answer(410, json!({ "code": "cannotCalculateChanges" })));
		}
		let seq: u64 = seq.parse().unwrap();
		let after: Vec<&(u64, String)> = calendar.log.iter().filter(|(at, _)| *at > seq).collect();
		let page: Vec<&(u64, String)> = after.iter().take(CALENDAR_PAGE).copied().collect();
		let mut ids: Vec<&str> = page.iter().map(|(_, id)| id.as_str()).collect();
		ids.dedup();
		let changed: Vec<&Value> =
			calendar.events.iter().filter(|event| ids.contains(&event["id"].as_str().unwrap())).collect();
		let removed: Vec<&str> =
			ids.iter().copied().filter(|id| !changed.iter().any(|event| event["id"] == *id)).collect();
		let last = page.last().map_or(seq, |(at, _)| *at);
		Ok(answer(
			200,
			json!({ "state": state(last), "changed": changed, "removed": removed, "hasMore": after.len() > page.len() }),
		))
	});
	calendar
}

/// The row the fake server stores for a write.
fn server_row(id: &str, input: &Value, existing: Option<&Value>) -> Value {
	let mut row = existing.cloned().unwrap_or_else(|| calendar_event(id, "", "", "", "none"));
	row["id"] = json!(id);
	for (key, value) in [
		("title", input["title"].clone()),
		("description", input["description"].clone()),
		("location", input["location"].clone()),
		("color", input["color"].clone()),
		("repeat", input["repeat"].clone()),
		("timeZone", input["timeZone"].clone()),
		("startsAt", input["startsAt"].clone()),
		("endsAt", input["endsAt"].clone()),
		("repeatAnchorDay", input["repeatAnchorDay"].clone()),
	] {
		if !value.is_null() {
			row[key] = value;
		}
	}
	row["attendees"] = json!(serde_json::to_string(&input["attendees"]).unwrap());
	row["repeatDays"] = json!(serde_json::to_string(&input["repeatDays"]).unwrap());
	if input["mailboxId"].is_string() {
		row["mailboxId"] = input["mailboxId"].clone();
	}
	row["updatedAt"] = json!("2026-12-15T10:00:00.000Z");
	row
}

/// The event or occurrence id a write's path names.
fn target_of(url: &str) -> String {
	let path = url.split('?').next().unwrap();
	let encoded = path.rsplit('/').next().unwrap();
	url::form_urlencoded::parse(format!("x={encoded}").as_bytes()).next().unwrap().1.into_owned()
}

fn split_target(target: &str) -> (String, Option<i64>) {
	match target.rsplit_once('@') {
		Some((series, at)) => (series.to_string(), at.parse().ok()),
		None => (target.to_string(), None),
	}
}

/// The answer, or a lost one (a 503 after the write was done) when the test asked for that.
fn lost_or(calendar: &mut Calendar, body: Value) -> Result<Response, crate::http::HttpError> {
	if std::mem::take(&mut calendar.lose_next_answer) {
		return Err(crate::http::HttpError::Timeout("the answer was lost".into()));
	}
	if std::mem::take(&mut calendar.fail_after_next) {
		return Ok(answer(500, json!({ "error": "Internal error" })));
	}
	if std::mem::take(&mut calendar.reset_after_next) {
		return Err(crate::http::HttpError::Dropped("connection reset".into()));
	}
	Ok(answer(200, body))
}

fn calendar_titles(engine: &Engine) -> Vec<String> {
	let mut statement = engine.store().conn.prepare("SELECT title FROM calendar_event ORDER BY title").unwrap();
	statement.query_map([], |row| row.get(0)).unwrap().collect::<rusqlite::Result<_>>().unwrap()
}

fn calendar_requests(setup: &Setup) -> Vec<String> {
	setup
		.transport
		.requests_to(&format!("{ORIGIN}/api/calendar/"))
		.into_iter()
		.map(|request| request.url.trim_start_matches(ORIGIN).to_string())
		.collect()
}

/// PLAN.md 7.3, headless: the state first, then the window; the change log page by page; the window again when the
/// log cannot answer; a month beyond the window when asked; nothing at all when the server does not offer it.
#[test]
fn the_calendar_syncs_its_window_and_its_change_log() {
	let mut setup =
		setup_with("calendar", standard_mail(), vec![Box::new(crate::calendar::sync::CalendarSync::default())]);
	let calendar = serve_calendar(&setup.transport, true);
	{
		let mut server = calendar.lock().unwrap();
		let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64;
		let iso = |ms: i64| {
			chrono::DateTime::from_timestamp_millis(ms).unwrap().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
		};
		server.write(calendar_event("e1", "Review", &iso(now), &iso(now + 3_600_000), "none"));
		server.write(calendar_event("e2", "Standup", "2020-01-06T08:00:00.000Z", "2020-01-06T08:15:00.000Z", "weekly"));
		server.write(calendar_event("e3", "Long ago", "2020-01-06T08:00:00.000Z", "2020-01-06T09:00:00.000Z", "none"));
	}
	run_until_idle(&mut setup.engine);
	assert_eq!(calendar_titles(&setup.engine), ["Review", "Standup"], "the window: the old single event is out");
	let requests = calendar_requests(&setup);
	assert_eq!(requests.len(), 7, "{requests:?}");
	assert_eq!(requests[0], "/api/calendar/changes", "the state is read before the window");
	assert!(requests[1..].iter().all(|request| request.starts_with("/api/calendar/events?start=")));
	assert!(setup.events.lock().unwrap().contains(&SyncEvent::DomainChanged("calendar")));
	let held = crate::calendar::store::held(&setup.engine.store().conn).unwrap().unwrap();
	assert_eq!(held.state.as_deref(), Some("00000000000000a1-3"));

	// A poll within the minute asks nothing; the socket's word does, and the log comes in pages.
	setup.engine.handle(SyncCommand::SyncNow);
	run_until_idle(&mut setup.engine);
	assert_eq!(calendar_requests(&setup).len(), 7, "checked a moment ago");
	{
		let mut server = calendar.lock().unwrap();
		let mut moved = server.events[0].clone();
		moved["title"] = json!("Review (moved)");
		server.write(moved);
		server.delete("e2");
		server.write(calendar_event("e4", "Lunch", "2026-12-16T11:00:00.000Z", "2026-12-16T12:00:00.000Z", "none"));
	}
	setup.events.lock().unwrap().clear();
	setup.engine.handle(SyncCommand::Domain { domain: "calendar", command: crate::calendar::sync::refresh() });
	run_until_idle(&mut setup.engine);
	assert_eq!(calendar_titles(&setup.engine), ["Lunch", "Review (moved)"]);
	let requests = calendar_requests(&setup);
	assert_eq!(
		&requests[7..],
		["/api/calendar/changes?since=00000000000000a1-3", "/api/calendar/changes?since=00000000000000a1-5"]
	);
	assert_eq!(setup.events.lock().unwrap().iter().filter(|e| **e == SyncEvent::DomainChanged("calendar")).count(), 1);
	assert_eq!(
		crate::calendar::store::held(&setup.engine.store().conn).unwrap().unwrap().state.as_deref(),
		Some("00000000000000a1-6")
	);

	// The log is gone (a restore): the window is read again and what it lacks is deleted.
	{
		let mut server = calendar.lock().unwrap();
		server.gone = true;
		server.events.retain(|event| event["id"] != "e4");
	}
	setup.engine.handle(SyncCommand::Domain { domain: "calendar", command: crate::calendar::sync::refresh() });
	run_until_idle(&mut setup.engine);
	assert_eq!(calendar_titles(&setup.engine), ["Review (moved)"]);
	let requests = calendar_requests(&setup);
	assert_eq!(&requests[9..11], ["/api/calendar/changes?since=00000000000000a1-6", "/api/calendar/changes"]);
	assert!(requests[11].starts_with("/api/calendar/events?start="));
	assert_eq!(requests.len(), 17, "the window in six parts");

	// A month beyond the window is fetched once and kept.
	calendar.lock().unwrap().gone = false;
	calendar.lock().unwrap().events.push(calendar_event(
		"e5",
		"Far",
		"2031-03-10T09:00:00.000Z",
		"2031-03-10T10:00:00.000Z",
		"none",
	));
	let (from, to) = (
		crate::calendar::parse_instant("2031-03-08T00:00:00.000Z").unwrap(),
		crate::calendar::parse_instant("2031-03-15T00:00:00.000Z").unwrap(),
	);
	for _ in 0..2 {
		setup
			.engine
			.handle(SyncCommand::Domain { domain: "calendar", command: crate::calendar::sync::fetch(from, to) });
		run_until_idle(&mut setup.engine);
	}
	assert_eq!(calendar_titles(&setup.engine), ["Far", "Review (moved)"]);
	let requests = calendar_requests(&setup);
	assert_eq!(requests.len(), 18, "one fetch for the month: {requests:?}");
	assert!(requests[17].contains("start=2031-03-01T00%3A00%3A00.000Z&end=2031-04-01T00%3A00%3A00.000Z"));
	assert!(crate::calendar::store::held(&setup.engine.store().conn).unwrap().unwrap().covers(from, to));
}

#[test]
fn the_calendar_waits_for_a_server_that_offers_it_and_reads_in_full_without_a_log() {
	let mut setup =
		setup_with("calendar-off", standard_mail(), vec![Box::new(crate::calendar::sync::CalendarSync::default())]);
	let calendar = serve_calendar(&setup.transport, false);
	run_until_idle(&mut setup.engine);
	assert!(calendar_requests(&setup).is_empty(), "not offered: nothing asked");
	assert_eq!(inbox(setup.engine.store(), None).len(), 3);

	let mut setup =
		setup_with("calendar-no-log", standard_mail(), vec![Box::new(crate::calendar::sync::CalendarSync::default())]);
	let calendar_two = serve_calendar(&setup.transport, true);
	drop(calendar);
	calendar_two.lock().unwrap().no_log = true;
	calendar_two.lock().unwrap().events.push(calendar_event(
		"e1",
		"Weekly",
		"2026-01-05T08:00:00.000Z",
		"2026-01-05T09:00:00.000Z",
		"weekly",
	));
	run_until_idle(&mut setup.engine);
	assert_eq!(calendar_titles(&setup.engine), ["Weekly"]);
	assert_eq!(crate::calendar::store::held(&setup.engine.store().conn).unwrap().unwrap().state, None);
	calendar_two.lock().unwrap().events.clear();
	setup.engine.handle(SyncCommand::Domain { domain: "calendar", command: crate::calendar::sync::visible(true) });
	run_until_idle(&mut setup.engine);
	assert!(
		calendar_titles(&setup.engine).is_empty(),
		"opening the Agenda read it in full, and the hash compare removed it"
	);
	assert_eq!(calendar_requests(&setup).len(), 14);
}

fn calendar_setup(name: &str) -> (Setup, Arc<Mutex<Calendar>>) {
	calendar_setup_as(name, Arc::new(StaticCredentials("at".into())))
}

/// [`calendar_setup`] signed in with `credentials`.
fn calendar_setup_as(name: &str, credentials: Arc<dyn Credentials>) -> (Setup, Arc<Mutex<Calendar>>) {
	let mut setup = setup_with(name, standard_mail(), vec![Box::new(crate::calendar::sync::CalendarSync::default())]);
	setup.engine.config.credentials = credentials;
	let calendar = serve_calendar(&setup.transport, true);
	run_until_idle(&mut setup.engine);
	(setup, calendar)
}

fn write_calendar(setup: &mut Setup, change: &crate::calendar::write::Change, token: Option<&str>) {
	let command = crate::calendar::sync::write(change, token);
	setup.engine.handle(SyncCommand::Domain { domain: "calendar", command });
}

fn new_fields(title: &str, start: &str, end: &str) -> crate::calendar::write::Fields {
	crate::calendar::write::Fields {
		title: title.into(),
		description: String::new(),
		location: String::new(),
		attendees: vec!["ana@example.com".into()],
		color: "#16a34a".into(),
		repeat: "none".into(),
		repeat_days: Vec::new(),
		time_zone: Some("Europe/Amsterdam".into()),
		starts_at: crate::calendar::parse_instant(start).unwrap(),
		ends_at: crate::calendar::parse_instant(end).unwrap(),
		mailbox_id: Some("m1".into()),
		from: Some("ada@kite.example".into()),
	}
}

fn local_state(engine: &Engine, title: &str) -> Option<(String, i64)> {
	engine
		.store()
		.conn
		.query_row("SELECT id, local_state FROM calendar_event WHERE title = ?1", [title], |row| {
			Ok((row.get(0)?, row.get(1)?))
		})
		.ok()
}

fn notices(setup: &Setup) -> Vec<String> {
	setup
		.events
		.lock()
		.unwrap()
		.iter()
		.filter_map(|event| match event {
			SyncEvent::DomainNotice("calendar", notice) => {
				Some(notice["kind"].as_str().unwrap_or_default().to_string())
			}
			_ => None,
		})
		.collect()
}

/// A2: a new event is here at once, goes out with its own id, and the server's copy replaces the local one; a retry
/// after a lost answer makes no second event and says the invitations may not have gone out.
#[test]
fn a_new_event_is_local_first_and_a_retry_never_makes_two() {
	use crate::calendar::write::Change;
	let (mut setup, calendar) = calendar_setup("calendar-create");
	let change = Change::Create {
		id: None,
		fields: new_fields("Planning", "2026-12-16T09:00:00.000Z", "2026-12-16T10:00:00.000Z"),
	};
	calendar.lock().unwrap().lose_next_answer = true;
	write_calendar(&mut setup, &change, Some("t1"));
	let (id, state) = local_state(&setup.engine, "Planning").expect("written here at once");
	assert_eq!(state, 1, "not confirmed yet");
	assert!(setup.events.lock().unwrap().contains(&SyncEvent::DomainChanged("calendar")));

	// The first send is done by the server but its answer is lost: the retry carries the same id.
	setup.engine.step().unwrap();
	assert_eq!(calendar.lock().unwrap().events.len(), 1);
	assert_eq!(setup.engine.outbox.len().unwrap(), 1, "still waiting for an answer");
	setup.engine.outbox.make_due().unwrap();
	for domain in &mut setup.engine.domains {
		domain.retry_at = None;
	}
	run_until_idle(&mut setup.engine);
	let server = calendar.lock().unwrap();
	assert_eq!(server.events.len(), 1, "one event, not two");
	assert_eq!(server.events[0]["id"], json!(id));
	assert_eq!(server.invitations, [(id.clone(), "invitation".to_string())], "one invitation");
	drop(server);
	assert_eq!(local_state(&setup.engine, "Planning"), Some((id, 0)), "the server's copy replaced the local one");
	assert_eq!(notices(&setup), ["invites_maybe"]);
	let posts = setup.transport.requests_to(&format!("{ORIGIN}/api/calendar/events"));
	let bodies: Vec<Value> = posts
		.iter()
		.filter(|request| request.method == Method::Post)
		.map(|request| serde_json::from_slice(request.body.as_deref().unwrap()).unwrap())
		.collect();
	assert_eq!(bodies.len(), 2);
	assert_eq!(bodies[0]["id"], bodies[1]["id"]);
	assert!(setup.engine.outbox.is_empty().unwrap());
}

/// The three scopes of a series against the server, and the local copy matching what the server made.
#[test]
fn a_series_changes_only_this_this_and_following_or_all() {
	use crate::calendar::write::{Change, Fields, Scope};
	let (mut setup, calendar) = calendar_setup("calendar-scopes");
	calendar.lock().unwrap().write(calendar_event(
		"evt_series00000000000000000000001",
		"Standup",
		"2026-01-05T08:00:00.000Z",
		"2026-01-05T08:15:00.000Z",
		"daily",
	));
	setup.engine.handle(SyncCommand::Domain { domain: "calendar", command: crate::calendar::sync::refresh() });
	run_until_idle(&mut setup.engine);
	let series_id = "evt_series00000000000000000000001";
	let stored = crate::calendar::store::event(&setup.engine.store().conn, series_id).unwrap().unwrap();
	let at = |text: &str| crate::calendar::parse_instant(text).unwrap();

	// Only the 7th, moved an hour later: a single event of its own, and the time left out of the series.
	let third = at("2026-01-07T08:00:00.000Z");
	let mut moved = Fields::of(&stored);
	moved.starts_at = at("2026-01-07T09:00:00.000Z");
	moved.ends_at = at("2026-01-07T09:15:00.000Z");
	let only = Change::update(series_id, Some(third), Scope::Only, moved.clone());
	write_calendar(&mut setup, &only, None);
	run_until_idle(&mut setup.engine);
	let local = crate::calendar::store::event(&setup.engine.store().conn, series_id).unwrap().unwrap();
	assert_eq!(local.excluded, vec![third]);
	assert_eq!(calendar.lock().unwrap().events.len(), 2);

	// This and following from the 10th: the series ends there, a new one starts.
	let tenth = at("2026-01-10T08:00:00.000Z");
	let mut later = Fields::of(&stored);
	later.title = "Standup (new time)".into();
	later.starts_at = at("2026-01-10T08:30:00.000Z");
	later.ends_at = at("2026-01-10T08:45:00.000Z");
	// The view chose the new series' id: the sync task sends that one.
	let following = Change::update(series_id, Some(tenth), Scope::Following, later).with_ids();
	let Change::Update { new_id: Some(chosen), .. } = &following else { panic!("an id was chosen") };
	let chosen = chosen.clone();
	write_calendar(&mut setup, &following, None);
	run_until_idle(&mut setup.engine);
	let local = crate::calendar::store::event(&setup.engine.store().conn, series_id).unwrap().unwrap();
	assert_eq!(local.repeat_until, Some(tenth));
	assert_eq!(local_state(&setup.engine, "Standup (new time)"), Some((chosen, 0)), "the server's split row is here");
	assert_eq!(calendar.lock().unwrap().events.len(), 3);

	// All: the title of the whole (first) series.
	let mut renamed = Fields::of(&local);
	renamed.title = "Daily".into();
	write_calendar(&mut setup, &Change::update(series_id, None, Scope::All, renamed), None);
	run_until_idle(&mut setup.engine);
	assert_eq!(local_state(&setup.engine, "Daily").unwrap().1, 0);
	assert!(calendar.lock().unwrap().events.iter().any(|event| event["title"] == "Daily"));

	// Delete only one occurrence of the new series, then the whole first series.
	let split_id = local_state(&setup.engine, "Standup (new time)").unwrap().0;
	let twelfth = at("2026-01-12T08:30:00.000Z");
	write_calendar(&mut setup, &Change::Delete { id: split_id.clone(), at: Some(twelfth), scope: Scope::Only }, None);
	write_calendar(&mut setup, &Change::Delete { id: series_id.into(), at: None, scope: Scope::All }, None);
	run_until_idle(&mut setup.engine);
	let split = crate::calendar::store::event(&setup.engine.store().conn, &split_id).unwrap().unwrap();
	assert!(split.excluded.contains(&twelfth), "{:?}", split.excluded);
	assert!(crate::calendar::store::event(&setup.engine.store().conn, series_id).unwrap().is_none());
	assert!(!calendar.lock().unwrap().events.iter().any(|event| event["id"] == series_id));
	assert!(setup.engine.outbox.is_empty().unwrap());
}

/// An event deleted on the server meanwhile goes here too, with its waiting changes, and the person is told; an id
/// another account holds is replaced; a change waiting keeps its local copy from the sync.
#[test]
fn the_servers_answers_about_ids_and_gone_events() {
	use crate::calendar::write::{Change, Fields, Scope};
	let (mut setup, calendar) = calendar_setup("calendar-answers");
	calendar.lock().unwrap().write(calendar_event(
		"evt_gone0000000000000000000000001",
		"Old",
		"2026-12-16T09:00:00.000Z",
		"2026-12-16T10:00:00.000Z",
		"none",
	));
	setup.engine.handle(SyncCommand::Domain { domain: "calendar", command: crate::calendar::sync::refresh() });
	run_until_idle(&mut setup.engine);
	let stored = crate::calendar::store::event(&setup.engine.store().conn, "evt_gone0000000000000000000000001")
		.unwrap()
		.unwrap();
	calendar.lock().unwrap().delete("evt_gone0000000000000000000000001");
	let mut renamed = Fields::of(&stored);
	renamed.title = "Renamed".into();
	let id = stored.id.clone();
	write_calendar(&mut setup, &Change::update(id.clone(), None, Scope::All, renamed.clone()), None);
	renamed.title = "Renamed again".into();
	write_calendar(&mut setup, &Change::update(id.clone(), None, Scope::All, renamed), None);
	assert_eq!(setup.engine.outbox.len().unwrap(), 2);
	run_until_idle(&mut setup.engine);
	assert!(crate::calendar::store::event(&setup.engine.store().conn, &id).unwrap().is_none());
	assert!(setup.engine.outbox.is_empty().unwrap(), "the waiting changes went with it");
	assert_eq!(notices(&setup), ["gone"]);

	// The id is taken by another account: a new one, and the event is made.
	let fields = new_fields("Taken", "2026-12-17T09:00:00.000Z", "2026-12-17T10:00:00.000Z");
	write_calendar(&mut setup, &Change::Create { id: None, fields }, None);
	let (first_id, _) = local_state(&setup.engine, "Taken").unwrap();
	calendar.lock().unwrap().taken.push(first_id.clone());
	// While it waits, a check of the log leaves its local copy alone.
	setup.engine.handle(SyncCommand::Domain { domain: "calendar", command: crate::calendar::sync::refresh() });
	run_until_idle(&mut setup.engine);
	let (new_id, state) = local_state(&setup.engine, "Taken").unwrap();
	assert_ne!(new_id, first_id);
	assert_eq!(state, 0);
	assert!(calendar.lock().unwrap().events.iter().any(|event| event["id"] == new_id.as_str()));
}

/// Undo: before the change is sent it is dropped and the rows come back; after, its opposite is made.
#[test]
fn a_change_is_undone_before_or_after_it_was_sent() {
	use crate::calendar::write::Change;
	let (mut setup, calendar) = calendar_setup("calendar-undo");
	let fields = new_fields("Coffee", "2026-12-18T09:00:00.000Z", "2026-12-18T09:30:00.000Z");
	write_calendar(&mut setup, &Change::Create { id: None, fields: fields.clone() }, Some("a"));
	assert!(local_state(&setup.engine, "Coffee").is_some());
	setup.engine.handle(SyncCommand::Domain { domain: "calendar", command: crate::calendar::sync::undo("a") });
	assert!(local_state(&setup.engine, "Coffee").is_none(), "gone at once");
	run_until_idle(&mut setup.engine);
	assert!(calendar.lock().unwrap().events.is_empty(), "never sent");

	write_calendar(&mut setup, &Change::Create { id: None, fields }, Some("b"));
	run_until_idle(&mut setup.engine);
	assert_eq!(calendar.lock().unwrap().events.len(), 1);
	setup.engine.handle(SyncCommand::Domain { domain: "calendar", command: crate::calendar::sync::undo("b") });
	run_until_idle(&mut setup.engine);
	assert!(calendar.lock().unwrap().events.is_empty(), "deleted on the server");
	assert!(local_state(&setup.engine, "Coffee").is_none());
	setup.engine.handle(SyncCommand::Domain { domain: "calendar", command: crate::calendar::sync::undo("b") });
	assert_eq!(notices(&setup).last().map(String::as_str), Some("no_undo"));
}

/// Findings 1 and 3 of #615: a module turned off is hidden and its data wiped; turned back on, it is seen at a
/// later poll without a restart.
#[test]
fn a_module_turned_off_is_wiped_and_one_turned_back_on_comes_back() {
	use crate::calendar::write::Change;
	let (mut setup, calendar) = calendar_setup("calendar-module");
	calendar.lock().unwrap().write(calendar_event(
		"evt_kept0000000000000000000000001",
		"Kept",
		"2026-12-16T09:00:00.000Z",
		"2026-12-16T10:00:00.000Z",
		"none",
	));
	setup.engine.handle(SyncCommand::Domain { domain: "calendar", command: crate::calendar::sync::refresh() });
	run_until_idle(&mut setup.engine);
	assert_eq!(calendar_titles(&setup.engine), ["Kept"]);
	write_calendar(
		&mut setup,
		&Change::Create {
			id: None,
			fields: new_fields("Waiting", "2026-12-19T09:00:00.000Z", "2026-12-19T10:00:00.000Z"),
		},
		None,
	);

	// Turned off: the next write answers 404, the session is read again, and the module goes with its data.
	calendar.lock().unwrap().offered = false;
	let _ = setup.engine.step();
	run_until_idle(&mut setup.engine);
	assert!(setup.events.lock().unwrap().contains(&SyncEvent::ModuleHidden("calendar")));
	assert!(calendar_titles(&setup.engine).is_empty(), "wiped");
	assert!(crate::calendar::store::held(&setup.engine.store().conn).unwrap().is_none());
	assert!(setup.engine.outbox.is_empty().unwrap());
	assert_eq!(notices(&setup), ["dropped"], "the person is told a waiting change went");

	// Turned back on: a poll a while later reads the session and the calendar comes back.
	calendar.lock().unwrap().offered = true;
	setup.events.lock().unwrap().clear();
	setup.engine.session_read_at = Some(Instant::now() - MODULE_RECHECK * 2);
	setup.engine.handle(SyncCommand::SyncNow);
	run_until_idle(&mut setup.engine);
	run_until_idle(&mut setup.engine);
	assert!(setup.events.lock().unwrap().contains(&SyncEvent::ModuleShown("calendar")));
	assert_eq!(calendar_titles(&setup.engine), ["Kept"]);
}

/// Credentials missing some of the app's scopes.
struct Without(&'static [&'static str]);

impl Credentials for Without {
	fn access_token(&self) -> Result<String, AuthError> {
		Ok("at".into())
	}
	fn refresh_after_rejection(&self, _: &str) -> Result<String, AuthError> {
		Ok("at".into())
	}
	fn scopes(&self) -> Vec<String> {
		crate::oauth::APP_SCOPES.iter().filter(|scope| !self.0.contains(scope)).map(|scope| scope.to_string()).collect()
	}
}

/// Stands in for the time passing: every waiting change and the task are due again.
fn retry_now(setup: &mut Setup) {
	setup.engine.outbox.make_due().unwrap();
	for domain in &mut setup.engine.domains {
		domain.retry_at = None;
	}
	run_until_idle(&mut setup.engine);
}

fn server_event(calendar: &Arc<Mutex<Calendar>>, title: &str) -> Option<Value> {
	calendar.lock().unwrap().events.iter().find(|event| event["title"] == title).cloned()
}

fn invitations(calendar: &Arc<Mutex<Calendar>>) -> usize {
	calendar.lock().unwrap().invitations.len()
}

/// Review of #617, findings 4 and 6: every new event has its mailbox (a `PATCH` cannot set one later); invitations
/// are left out without leave to send mail, when the server refuses them, and for a guest on the bounced list, and
/// the event is saved with its guests all the same.
#[test]
fn invitations_are_left_out_without_leave_or_when_refused() {
	use crate::calendar::write::Change;
	let (mut setup, calendar) = calendar_setup("calendar-invites");
	let create = |title: &str| Change::Create {
		id: None,
		fields: new_fields(title, "2026-12-16T09:00:00.000Z", "2026-12-16T10:00:00.000Z"),
	};
	let guests = json!("[\"ana@example.com\"]");

	// No guests: one request, with the mailbox.
	let Change::Create { fields: mut alone, .. } = create("Alone") else { unreachable!() };
	alone.attendees.clear();
	write_calendar(&mut setup, &Change::Create { id: None, fields: alone }, None);
	run_until_idle(&mut setup.engine);
	assert_eq!(server_event(&calendar, "Alone").unwrap()["mailboxId"], json!("m1"));

	// This sign-in may not send mail: made with its mailbox and guests, nobody invited, and the person told.
	{
		let (mut setup, calendar) = calendar_setup_as("calendar-invites-no-send", Arc::new(Without(&["mail:send"])));
		write_calendar(&mut setup, &create("Quiet"), None);
		run_until_idle(&mut setup.engine);
		let quiet = server_event(&calendar, "Quiet").unwrap();
		assert_eq!((&quiet["mailboxId"], &quiet["attendees"]), (&json!("m1"), &guests));
		assert_eq!(local_state(&setup.engine, "Quiet").unwrap().1, 0, "the server's copy is here");
		assert_eq!(invitations(&calendar), 0);
		assert_eq!(notices(&setup), ["invites_left_out"]);
	}

	// Refused by the server (403), and a guest whose mail bounced (409): the same.
	calendar.lock().unwrap().refuse_invites = true;
	write_calendar(&mut setup, &create("Refused"), None);
	run_until_idle(&mut setup.engine);
	{
		let mut server = calendar.lock().unwrap();
		server.refuse_invites = false;
		server.suppressed = vec!["ana@example.com".into()];
	}
	write_calendar(&mut setup, &create("Bounced"), None);
	run_until_idle(&mut setup.engine);
	for title in ["Refused", "Bounced"] {
		let event = server_event(&calendar, title).unwrap();
		assert_eq!((&event["mailboxId"], &event["attendees"]), (&json!("m1"), &guests), "{title}");
	}
	assert_eq!(invitations(&calendar), 0);
	assert_eq!(notices(&setup), ["invites_left_out"; 2]);
	assert!(setup.engine.outbox.is_empty().unwrap());
}

/// Finding 6: a sign-in that may only read the Agenda gives its changes up, the window is read again, and the
/// person is told.
#[test]
fn a_read_only_sign_in_gives_up_its_changes() {
	use crate::calendar::write::Change;
	let (mut setup, calendar) = calendar_setup_as("calendar-read-only", Arc::new(Without(&["calendar:write"])));
	write_calendar(
		&mut setup,
		&Change::Create {
			id: None,
			fields: new_fields("Nope", "2026-12-16T09:00:00.000Z", "2026-12-16T10:00:00.000Z"),
		},
		None,
	);
	assert!(local_state(&setup.engine, "Nope").is_some());
	run_until_idle(&mut setup.engine);
	assert!(local_state(&setup.engine, "Nope").is_none(), "the full read took it away");
	assert!(calendar.lock().unwrap().events.is_empty());
	assert!(setup.engine.outbox.is_empty().unwrap());
	assert_eq!(notices(&setup), ["read_only"]);
}

/// Finding 6: a time of a series that is gone (`OCCURRENCE_GONE`) is done, without a word; the series is read again.
#[test]
fn a_change_to_a_time_that_is_gone_is_done() {
	use crate::calendar::write::{Change, Scope};
	let (mut setup, calendar) = calendar_setup("calendar-occurrence-gone");
	let series_id = "evt_series00000000000000000000002";
	calendar.lock().unwrap().write(calendar_event(
		series_id,
		"Standup",
		"2026-01-05T08:00:00.000Z",
		"2026-01-05T08:15:00.000Z",
		"daily",
	));
	setup.engine.handle(SyncCommand::Domain { domain: "calendar", command: crate::calendar::sync::refresh() });
	run_until_idle(&mut setup.engine);
	calendar.lock().unwrap().occurrence_gone = true;
	let third = crate::calendar::parse_instant("2026-01-07T08:00:00.000Z").unwrap();
	write_calendar(&mut setup, &Change::Delete { id: series_id.into(), at: Some(third), scope: Scope::Only }, None);
	let local = crate::calendar::store::event(&setup.engine.store().conn, series_id).unwrap().unwrap();
	assert_eq!(local.excluded, vec![third], "left out here at once");
	run_until_idle(&mut setup.engine);
	assert!(setup.engine.outbox.is_empty().unwrap());
	assert!(notices(&setup).is_empty());
	let local = crate::calendar::store::event(&setup.engine.store().conn, series_id).unwrap().unwrap();
	assert!(local.excluded.is_empty(), "the server's copy, read again");
	assert_eq!(local_state(&setup.engine, "Standup").unwrap().1, 0);
}

/// Findings 1 and 6: a refused change is counted and given up after the last try, and the window read again puts
/// the server's copy back; a server error neither holds up reading nor is tried without end; a change that sends
/// invitations stops sending them after a server error, which may have sent them, and says so.
#[test]
fn refusals_and_server_errors_are_counted_and_reading_goes_on() {
	use crate::calendar::write::{Change, Fields, Scope};
	let (mut setup, calendar) = calendar_setup("calendar-errors");
	let id = "evt_plain0000000000000000000000001";
	calendar.lock().unwrap().write(calendar_event(
		id,
		"Plain",
		"2026-12-16T09:00:00.000Z",
		"2026-12-16T10:00:00.000Z",
		"none",
	));
	setup.engine.handle(SyncCommand::Domain { domain: "calendar", command: crate::calendar::sync::refresh() });
	run_until_idle(&mut setup.engine);
	let stored = crate::calendar::store::event(&setup.engine.store().conn, id).unwrap().unwrap();
	let rename =
		|title: &str| Change::update(id, None, Scope::All, Fields { title: title.into(), ..Fields::of(&stored) });

	// A server error: the change waits, counted, and what changed on the server still arrives meanwhile.
	calendar.lock().unwrap().fail_next = 100;
	write_calendar(&mut setup, &rename("Renamed"), None);
	calendar.lock().unwrap().write(calendar_event(
		"evt_arrived00000000000000000000001",
		"Arrived",
		"2026-12-17T09:00:00.000Z",
		"2026-12-17T10:00:00.000Z",
		"none",
	));
	setup.engine.handle(SyncCommand::Domain { domain: "calendar", command: crate::calendar::sync::refresh() });
	run_until_idle(&mut setup.engine);
	assert_eq!(calendar_titles(&setup.engine), ["Arrived", "Renamed"]);
	assert_eq!(setup.engine.outbox.attempts(id).unwrap(), 1);
	// It is given up after the last try, and the window read again puts the server's copy back.
	for _ in 1..crate::outbox::MAX_ATTEMPTS {
		retry_now(&mut setup);
	}
	assert!(setup.engine.outbox.is_empty().unwrap());
	assert_eq!(calendar_titles(&setup.engine), ["Arrived", "Plain"]);
	assert_eq!(notices(&setup), ["failed"]);

	// A refusal (400): the same.
	{
		let mut server = calendar.lock().unwrap();
		server.fail_next = 0;
		server.refuse_next = 100;
	}
	write_calendar(&mut setup, &rename("Refused"), None);
	run_until_idle(&mut setup.engine);
	for _ in 1..crate::outbox::MAX_ATTEMPTS {
		retry_now(&mut setup);
	}
	assert!(setup.engine.outbox.is_empty().unwrap());
	assert_eq!(calendar_titles(&setup.engine), ["Arrived", "Plain"]);
	assert_eq!(notices(&setup), ["failed", "failed"]);
	calendar.lock().unwrap().refuse_next = 0;

	// A new event with guests, made by the server, which then fails: the invitations went out once; the retry
	// sends none, and the person is told they may not have.
	calendar.lock().unwrap().fail_after_next = true;
	write_calendar(
		&mut setup,
		&Change::Create {
			id: None,
			fields: new_fields("Party", "2026-12-18T18:00:00.000Z", "2026-12-18T22:00:00.000Z"),
		},
		None,
	);
	run_until_idle(&mut setup.engine);
	assert_eq!(invitations(&calendar), 1);
	assert_eq!(notices(&setup).last().map(String::as_str), Some("invites_maybe"));
	retry_now(&mut setup);
	assert_eq!(invitations(&calendar), 1, "no second invitation");
	assert!(setup.engine.outbox.is_empty().unwrap());
	let party = server_event(&calendar, "Party").unwrap();
	assert_eq!(party["attendees"], json!("[\"ana@example.com\"]"));
	assert_eq!(local_state(&setup.engine, "Party").unwrap().1, 0);
	let told = setup.events.lock().unwrap().iter().rev().find_map(|event| match event {
		SyncEvent::DomainNotice("calendar", notice) if notice["kind"] == "invites_maybe" => Some(notice.clone()),
		_ => None,
	});
	let told = told.unwrap();
	assert_eq!((&told["id"], &told["from"]), (&party["id"], &json!("ada@kite.example")), "what Resend needs");
}

/// Findings 2, 3 and 10: undoing a change that was sent but whose answer was lost takes it back on the server too;
/// a delete retried after a lost answer is done without a word; an event made again by undoing its delete sends
/// its guests no second invitation.
#[test]
fn undo_after_a_lost_answer_and_of_a_delete() {
	use crate::calendar::write::{Change, Scope};
	let (mut setup, calendar) = calendar_setup("calendar-undo-lost");

	// Made, answer lost, undone: made on the server and then deleted there.
	calendar.lock().unwrap().lose_next_answer = true;
	write_calendar(
		&mut setup,
		&Change::Create {
			id: None,
			fields: new_fields("Lunch", "2026-12-16T12:00:00.000Z", "2026-12-16T13:00:00.000Z"),
		},
		Some("made"),
	);
	setup.engine.step().unwrap();
	assert_eq!(calendar.lock().unwrap().events.len(), 1, "the server made it");
	setup.engine.handle(SyncCommand::Domain { domain: "calendar", command: crate::calendar::sync::undo("made") });
	assert!(local_state(&setup.engine, "Lunch").is_none(), "gone here at once");
	retry_now(&mut setup);
	assert!(calendar.lock().unwrap().events.is_empty(), "and deleted on the server");
	assert!(local_state(&setup.engine, "Lunch").is_none());
	assert!(setup.engine.outbox.is_empty().unwrap());

	// Made with guests (one invitation), deleted (answer lost), undone: the delete's retry finds it gone and is
	// done; it is made again with its id, guests and mailbox, and nobody is invited again.
	write_calendar(
		&mut setup,
		&Change::Create {
			id: None,
			fields: new_fields("Dinner", "2026-12-17T18:00:00.000Z", "2026-12-17T20:00:00.000Z"),
		},
		None,
	);
	run_until_idle(&mut setup.engine);
	let (id, _) = local_state(&setup.engine, "Dinner").unwrap();
	let sent = invitations(&calendar);
	calendar.lock().unwrap().lose_next_answer = true;
	write_calendar(&mut setup, &Change::Delete { id: id.clone(), at: None, scope: Scope::All }, Some("deleted"));
	setup.engine.step().unwrap();
	assert!(server_event(&calendar, "Dinner").is_none());
	setup.engine.handle(SyncCommand::Domain { domain: "calendar", command: crate::calendar::sync::undo("deleted") });
	assert!(local_state(&setup.engine, "Dinner").is_some(), "back here at once");
	retry_now(&mut setup);
	let dinner = server_event(&calendar, "Dinner").expect("made again");
	assert_eq!((&dinner["id"], &dinner["mailboxId"]), (&json!(id), &json!("m1")));
	assert_eq!(dinner["attendees"], json!("[\"ana@example.com\"]"));
	assert_eq!(invitations(&calendar), sent, "no second invitation");
	assert_eq!(local_state(&setup.engine, "Dinner"), Some((id.clone(), 0)));
	assert!(!notices(&setup).contains(&"gone".to_string()), "{:?}", notices(&setup));
	assert!(setup.engine.outbox.is_empty().unwrap());

	// And a delete whose answer came back, undone: the same.
	write_calendar(&mut setup, &Change::Delete { id: id.clone(), at: None, scope: Scope::All }, Some("again"));
	run_until_idle(&mut setup.engine);
	assert!(server_event(&calendar, "Dinner").is_none());
	setup.engine.handle(SyncCommand::Domain { domain: "calendar", command: crate::calendar::sync::undo("again") });
	run_until_idle(&mut setup.engine);
	assert!(server_event(&calendar, "Dinner").is_some());
	assert_eq!(invitations(&calendar), sent);
}

/// Finding 5: undoing an edit the server took is refused once the event was changed elsewhere since, rather than
/// overwrite that change; otherwise it is changed back.
#[test]
fn undoing_an_edit_changed_elsewhere_is_refused() {
	use crate::calendar::write::{Change, Fields, Scope};
	let (mut setup, calendar) = calendar_setup("calendar-undo-elsewhere");
	let id = "evt_review000000000000000000000001";
	calendar.lock().unwrap().write(calendar_event(
		id,
		"Review",
		"2026-12-16T09:00:00.000Z",
		"2026-12-16T10:00:00.000Z",
		"none",
	));
	setup.engine.handle(SyncCommand::Domain { domain: "calendar", command: crate::calendar::sync::refresh() });
	run_until_idle(&mut setup.engine);
	let rename = |setup: &Setup, title: &str| {
		let stored = crate::calendar::store::event(&setup.engine.store().conn, id).unwrap().unwrap();
		Change::update(id, None, Scope::All, Fields { title: title.into(), ..Fields::of(&stored) })
	};

	// Changed here, then elsewhere: undoing it would overwrite that.
	let change = rename(&setup, "Mine");
	write_calendar(&mut setup, &change, Some("mine"));
	run_until_idle(&mut setup.engine);
	{
		let mut server = calendar.lock().unwrap();
		let mut row = server.events.iter().find(|event| event["id"] == id).cloned().unwrap();
		row["title"] = json!("Theirs");
		server.write(row);
	}
	setup.engine.handle(SyncCommand::Domain { domain: "calendar", command: crate::calendar::sync::refresh() });
	run_until_idle(&mut setup.engine);
	setup.engine.handle(SyncCommand::Domain { domain: "calendar", command: crate::calendar::sync::undo("mine") });
	run_until_idle(&mut setup.engine);
	assert_eq!(notices(&setup), ["changed_elsewhere"]);
	assert_eq!(server_event(&calendar, "Theirs").unwrap()["id"], json!(id), "left alone");
	assert!(setup.engine.outbox.is_empty().unwrap());

	// Changed here only: changed back.
	let change = rename(&setup, "Mine again");
	write_calendar(&mut setup, &change, Some("again"));
	run_until_idle(&mut setup.engine);
	setup.engine.handle(SyncCommand::Domain { domain: "calendar", command: crate::calendar::sync::undo("again") });
	run_until_idle(&mut setup.engine);
	assert!(server_event(&calendar, "Theirs").is_some(), "changed back");
	assert_eq!(calendar_titles(&setup.engine), ["Theirs"]);
}

fn update_mails(calendar: &Arc<Mutex<Calendar>>) -> usize {
	calendar.lock().unwrap().invitations.iter().filter(|(_, kind)| kind == "update").count()
}

/// The bodies of the `PATCH`es sent to one event.
fn patches(setup: &Setup, id: &str) -> Vec<Value> {
	setup
		.transport
		.requests_to(&format!("{ORIGIN}{}/{id}", crate::calendar::sync::EVENTS_PATH))
		.iter()
		.filter(|request| request.method == Method::Patch)
		.map(|request| serde_json::from_slice(request.body.as_deref().unwrap()).unwrap())
		.collect()
}

/// An event the server holds, read here.
fn served_event(setup: &mut Setup, calendar: &Arc<Mutex<Calendar>>, id: &str, title: &str) -> crate::calendar::Event {
	let mut row = calendar_event(id, title, "2026-12-16T09:00:00.000Z", "2026-12-16T10:00:00.000Z", "none");
	row["mailboxId"] = json!("m1");
	calendar.lock().unwrap().write(row);
	setup.engine.handle(SyncCommand::Domain { domain: "calendar", command: crate::calendar::sync::refresh() });
	run_until_idle(&mut setup.engine);
	crate::calendar::store::event(&setup.engine.store().conn, id).unwrap().unwrap()
}

/// Re-review of #617, finding 1: a change whose request never left the Mac (no connection was made) is still only
/// waiting, so undoing it drops it, and its guests are never invited.
#[test]
fn undoing_a_change_that_never_left_drops_it() {
	use crate::calendar::write::Change;
	let (mut setup, calendar) = calendar_setup("calendar-never-left");
	calendar.lock().unwrap().unreachable_next = true;
	write_calendar(
		&mut setup,
		&Change::Create {
			id: None,
			fields: new_fields("Offline", "2026-12-16T12:00:00.000Z", "2026-12-16T13:00:00.000Z"),
		},
		Some("offline"),
	);
	let _ = setup.engine.step();
	assert_eq!(setup.engine.outbox.len().unwrap(), 1, "it waits");
	setup.engine.handle(SyncCommand::Domain { domain: "calendar", command: crate::calendar::sync::undo("offline") });
	assert!(local_state(&setup.engine, "Offline").is_none(), "gone here at once");
	assert!(setup.engine.outbox.is_empty().unwrap(), "dropped, not taken back behind itself");
	retry_now(&mut setup);
	let server = calendar.lock().unwrap();
	assert!(server.events.is_empty());
	assert!(server.invitations.is_empty(), "nobody invited to an event that was undone");
}

/// Re-review of #617, findings 2 and 3: an edit of a whole event that sends its guests an update has no id the
/// server knows a retry by, so when its answer is lost (no answer in time, or the connection reset after it went
/// out) it goes again without its sender: the update goes out once, and the person is told it may not have.
#[test]
fn a_lost_answer_never_sends_an_update_twice() {
	use crate::calendar::write::{Change, Fields, Scope};
	let (mut setup, calendar) = calendar_setup("calendar-lost-update");
	let id = "evt_update00000000000000000000001";
	let stored = served_event(&mut setup, &calendar, id, "Sync");
	let inviting = |title: &str| {
		let fields = Fields {
			title: title.into(),
			attendees: vec!["ana@example.com".into()],
			from: Some("ada@kite.example".into()),
			..Fields::of(&stored)
		};
		Change::update(id, None, Scope::All, fields)
	};

	for (round, (title, lose)) in [("Timed out", "timeout"), ("Reset", "reset")].into_iter().enumerate() {
		{
			let mut server = calendar.lock().unwrap();
			match lose {
				"timeout" => server.lose_next_answer = true,
				_ => server.reset_after_next = true,
			}
		}
		write_calendar(&mut setup, &inviting(title), None);
		let _ = setup.engine.step();
		assert_eq!(update_mails(&calendar), round + 1, "{lose}: the server sent the update");
		assert_eq!(notices(&setup).last().map(String::as_str), Some("invites_maybe"), "{lose}");
		retry_now(&mut setup);
		assert_eq!(update_mails(&calendar), round + 1, "{lose}: not twice");
		let sent = patches(&setup, id);
		assert!(sent.last().unwrap().get("from").is_none(), "{lose}: the retry has no sender");
		assert!(setup.engine.outbox.is_empty().unwrap());
		assert_eq!(server_event(&calendar, title).unwrap()["id"], json!(id));
		assert_eq!(local_state(&setup.engine, title).unwrap().1, 0);
	}
}

/// Re-review of #617, finding 3: a server that asks to wait (429) holds a change back without counting it against
/// the change, and what changed on the server still arrives meanwhile.
#[test]
fn a_busy_server_holds_a_change_back_without_counting_it() {
	use crate::calendar::write::{Change, Fields, Scope};
	let (mut setup, calendar) = calendar_setup("calendar-busy");
	let id = "evt_busy0000000000000000000000001";
	let stored = served_event(&mut setup, &calendar, id, "Busy");
	calendar.lock().unwrap().busy_next = 1;
	write_calendar(
		&mut setup,
		&Change::update(id, None, Scope::All, Fields { title: "Later".into(), ..Fields::of(&stored) }),
		None,
	);
	calendar.lock().unwrap().write(calendar_event(
		"evt_arrived00000000000000000000002",
		"Arrived",
		"2026-12-17T09:00:00.000Z",
		"2026-12-17T10:00:00.000Z",
		"none",
	));
	setup.engine.handle(SyncCommand::Domain { domain: "calendar", command: crate::calendar::sync::refresh() });
	run_until_idle(&mut setup.engine);
	assert_eq!(calendar_titles(&setup.engine), ["Arrived", "Later"], "reading went on");
	assert_eq!(setup.engine.outbox.len().unwrap(), 1, "the change waits");
	assert_eq!(setup.engine.outbox.attempts(id).unwrap(), 0, "uncounted");
	retry_now(&mut setup);
	assert!(setup.engine.outbox.is_empty().unwrap());
	assert!(server_event(&calendar, "Later").is_some());
	assert!(notices(&setup).is_empty());
}

/// Re-review of #617, finding 6: undoing an older edit after a newer one made here says it was changed again
/// since, not that it was changed elsewhere; and offers nothing more, since that undo is used up.
#[test]
fn undoing_an_older_edit_names_the_newer_one_made_here() {
	use crate::calendar::write::{Change, Fields, Scope};
	let (mut setup, calendar) = calendar_setup("calendar-undo-order");
	let id = "evt_order0000000000000000000000001";
	let stored = served_event(&mut setup, &calendar, id, "First");
	let rename =
		|title: &str| Change::update(id, None, Scope::All, Fields { title: title.into(), ..Fields::of(&stored) });
	write_calendar(&mut setup, &rename("Second"), Some("second"));
	run_until_idle(&mut setup.engine);
	write_calendar(&mut setup, &rename("Third"), Some("third"));
	run_until_idle(&mut setup.engine);
	setup.engine.handle(SyncCommand::Domain { domain: "calendar", command: crate::calendar::sync::undo("second") });
	assert_eq!(notices(&setup), ["changed_since"]);
	let text = setup.events.lock().unwrap().iter().rev().find_map(|event| match event {
		SyncEvent::DomainNotice("calendar", notice) => notice["text"].as_str().map(str::to_string),
		_ => None,
	});
	assert_eq!(text.as_deref(), Some("“Third” was changed again since, so this change can no longer be undone"));
	// The newer one can still be undone; the older one is used up, as the text says.
	setup.engine.handle(SyncCommand::Domain { domain: "calendar", command: crate::calendar::sync::undo("third") });
	run_until_idle(&mut setup.engine);
	assert_eq!(calendar_titles(&setup.engine), ["Second"]);
	assert_eq!(server_event(&calendar, "Second").unwrap()["id"], json!(id));
	setup.engine.handle(SyncCommand::Domain { domain: "calendar", command: crate::calendar::sync::undo("second") });
	assert_eq!(notices(&setup), ["changed_since", "no_undo"]);
}

/// An outbox key is used again once its row is gone: undoing a change taken long ago must not find, and drop, a
/// newer change that happens to have its old key.
#[test]
fn undoing_an_old_change_leaves_a_newer_one_with_its_key_alone() {
	use crate::calendar::write::Change;
	let (mut setup, calendar) = calendar_setup("calendar-undo-key");
	let make = |title: &str| Change::Create {
		id: None,
		fields: new_fields(title, "2026-12-16T12:00:00.000Z", "2026-12-16T13:00:00.000Z"),
	};
	write_calendar(&mut setup, &make("Old"), Some("old"));
	run_until_idle(&mut setup.engine);
	assert!(setup.engine.outbox.is_empty().unwrap());
	write_calendar(&mut setup, &make("New"), Some("new"));
	setup.engine.handle(SyncCommand::Domain { domain: "calendar", command: crate::calendar::sync::undo("old") });
	assert!(local_state(&setup.engine, "New").is_some(), "the newer change stays");
	run_until_idle(&mut setup.engine);
	assert!(server_event(&calendar, "Old").is_none(), "the old one is taken back");
	assert!(server_event(&calendar, "New").is_some(), "the newer one is sent");
	assert_eq!(calendar_titles(&setup.engine), ["New"]);
}

/// The fake server's side of Drive (B10): folders of items, a revision every change raises, and lists that answer
/// 304 to the tag of an unchanged revision.
#[derive(Default)]
struct Drive {
	/// `(parent, item)`: None is the top level.
	items: Vec<(Option<String>, Value)>,
	revision: u64,
	/// A list request whose URL holds this is answered 503 once.
	fail_once: Option<String>,
	/// The session names Drive (the module on, `drive:read` granted); off, the lists answer 404.
	offered: bool,
	/// The lists answer 403 for a missing `drive:read`.
	refused: bool,
}

fn drive_item(id: &str, kind: &str, name: &str, parent: Option<&str>, minute: u32) -> Value {
	json!({ "id": id, "kind": kind, "name": name, "size": 100, "contentType": "text/plain", "parentId": parent,
		"ownerId": "u", "ownerName": "Ada", "role": "owner", "shared": false, "trashedAt": null,
		"updatedAt": format!("2026-12-01T10:{:02}:{:02}.000Z", minute / 60, minute % 60) })
}

fn serve_drive(transport: &FakeTransport, offered: bool) -> Arc<Mutex<Drive>> {
	let drive = Arc::new(Mutex::new(Drive { offered, ..Drive::default() }));
	let shared = drive.clone();
	transport.on(Method::Get, "https://kite.example/jmap/session", move |_| {
		let mut document = session();
		if shared.lock().unwrap().offered {
			document["capabilities"][crate::jmap::KITE_APP] = json!({ "modules": ["drive"] });
		}
		Ok(answer(200, document))
	});
	let shared = drive.clone();
	transport.on(Method::Get, &format!("{ORIGIN}{}", crate::drive::ITEMS_PATH), move |request| {
		let mut drive = shared.lock().unwrap();
		if drive.refused {
			return Ok(answer(403, json!({ "error": "insufficient_scope", "scope": "drive:read" })));
		}
		if !drive.offered {
			return Ok(answer(404, json!({ "error": "Not found" })));
		}
		if drive.fail_once.as_ref().is_some_and(|part| request.url.contains(part.as_str())) {
			drive.fail_once = None;
			return Ok(answer(503, json!({ "error": "Try again" })));
		}
		let query = query(&request.url);
		let parent = query.get("parent").cloned();
		if let Some(parent) = &parent
			&& !drive.items.iter().any(|(_, item)| item["id"] == *parent)
		{
			return Ok(answer(404, json!({ "error": "Not found" })));
		}
		let mut tag_query: Vec<(&String, &String)> = query.iter().collect();
		tag_query.sort();
		let etag = format!("W/\"{}-{tag_query:?}\"", drive.revision);
		let asked = request.headers.iter().find(|(name, _)| name == "If-None-Match").map(|(_, value)| value);
		if asked == Some(&etag) {
			return Ok(Response { status: 304, headers: vec![("etag".into(), etag)], body: Vec::new() });
		}
		let search = query.get("q").cloned();
		let listed: Vec<&Value> = drive
			.items
			.iter()
			.filter(|(at, item)| match &search {
				Some(text) => item["name"].as_str().unwrap().to_lowercase().contains(&text.to_lowercase()),
				None => *at == parent,
			})
			.map(|(_, item)| item)
			.collect();
		let limit: usize = query["limit"].parse().unwrap();
		let offset: usize = query.get("cursor").map_or(0, |cursor| cursor.parse().unwrap());
		let page: Vec<&Value> = listed.iter().skip(offset).take(limit).copied().collect();
		let next = (offset + limit < listed.len()).then(|| (offset + limit).to_string());
		let path = parent.as_ref().map_or(json!([]), |id| json!([{ "id": id, "name": "Docs" }]));
		let mut response = answer(
			200,
			json!({ "items": page, "path": path, "role": "owner", "nextCursor": next,
				"usage": { "used": 1234, "limit": null } }),
		);
		response.headers.push(("etag".into(), etag));
		Ok(response)
	});
	drive
}

fn drive_requests(setup: &Setup) -> Vec<Request> {
	setup.transport.requests_to(&format!("{ORIGIN}{}", crate::drive::ITEMS_PATH))
}

fn drive_ids(engine: &Engine, place: &crate::drive::Place) -> Vec<String> {
	crate::drive::store::listing(&engine.store().conn, place)
		.unwrap()
		.map(|listing| listing.items.into_iter().map(|item| item.id).collect())
		.unwrap_or_default()
}

fn drive_command(setup: &mut Setup, command: Value) {
	setup.engine.handle(SyncCommand::Domain { domain: crate::drive::NAME, command });
	run_until_idle(&mut setup.engine);
}

/// PLAN.md 7.3, headless: a place opened is fetched (page by page the first time), a check of an unchanged place is
/// one 304, a changed one is fetched again and written whole, a folder that is gone is forgotten, and the server's
/// half of a search is kept.
#[test]
fn drive_revalidates_the_place_on_screen() {
	use crate::drive::sync::{self as drive_sync, DriveSync, PAGE_SIZE};
	use crate::drive::{Place, View};

	let mut setup = setup_with("drive", standard_mail(), vec![Box::new(DriveSync::default())]);
	let drive = serve_drive(&setup.transport, true);
	{
		let mut server = drive.lock().unwrap();
		server.items.push((None, drive_item("docs", "folder", "Docs", None, 0)));
		server.items.push((None, drive_item("plan", "file", "Plan.txt", None, 1)));
		for index in 0..1_200 {
			let id = format!("f{index:04}");
			server.items.push((Some("docs".into()), drive_item(&id, "file", &id, Some("docs"), index)));
		}
	}
	run_until_idle(&mut setup.engine);
	assert!(drive_requests(&setup).is_empty(), "nothing until a place is opened");

	let mine = Place::View(View::Mine);
	drive_command(&mut setup, drive_sync::open(&mine));
	assert_eq!(drive_ids(&setup.engine, &mine), ["docs", "plan"]);
	assert_eq!(
		crate::drive::store::usage(&setup.engine.store().conn).unwrap(),
		Some(crate::drive::Usage { used: 1234, limit: None })
	);

	let docs = Place::Folder("docs".into());
	setup.events.lock().unwrap().clear();
	drive_command(&mut setup, drive_sync::open(&docs));
	let ids = drive_ids(&setup.engine, &docs);
	assert_eq!(ids.len(), 1_200);
	assert_eq!(ids[PAGE_SIZE], format!("f{PAGE_SIZE:04}"), "in the server's order across pages");
	let changed = setup.events.lock().unwrap().iter().filter(|e| **e == SyncEvent::DomainChanged("drive")).count();
	assert_eq!(changed, 3, "a first fetch is written page by page");
	assert_eq!(drive_requests(&setup).len(), 1 + 3);
	let listing = crate::drive::store::listing(&setup.engine.store().conn, &docs).unwrap().unwrap();
	assert!(listing.complete);
	assert_eq!(listing.path[0].name, "Docs");

	// The socket says Drive changed, but nothing did here: one request, a 304.
	setup.events.lock().unwrap().clear();
	drive_command(&mut setup, drive_sync::refresh());
	let requests = drive_requests(&setup);
	assert_eq!(requests.len(), 5);
	assert!(requests[4].headers.iter().any(|(name, value)| name == "If-None-Match" && value.starts_with("W/\"0-")));
	assert!(setup.events.lock().unwrap().is_empty(), "a 304 changes nothing");

	// A rename: fetched again, all three pages, written once at the end.
	{
		let mut server = drive.lock().unwrap();
		server.items[2].1["name"] = json!("Renamed");
		server.revision += 1;
	}
	drive_command(&mut setup, drive_sync::refresh());
	assert_eq!(drive_requests(&setup).len(), 8);
	let changed = setup.events.lock().unwrap().iter().filter(|e| **e == SyncEvent::DomainChanged("drive")).count();
	assert_eq!(changed, 1, "a fetch of a place held is written whole");
	let renamed = crate::drive::store::item(&setup.engine.store().conn, "f0000").unwrap().unwrap();
	assert_eq!(renamed.name, "Renamed");

	// The folder is deleted: forgotten, and the engine goes on.
	{
		let mut server = drive.lock().unwrap();
		server.items.retain(|(parent, item)| item["id"] != "docs" && parent.is_none());
		server.revision += 1;
	}
	drive_command(&mut setup, drive_sync::refresh());
	assert!(crate::drive::store::listing(&setup.engine.store().conn, &docs).unwrap().is_none());
	assert!(crate::drive::store::item(&setup.engine.store().conn, "f0001").unwrap().is_none());

	// The server's half of a search is kept, so the local search finds it.
	drive_command(&mut setup, drive_sync::search("plan"));
	let search = drive_requests(&setup).pop().unwrap();
	assert!(search.url.contains("q=plan"), "{}", search.url);
	assert_eq!(drive_ids(&setup.engine, &Place::Search), ["plan"]);
}

/// Review of #618 at 7047f144, finding 1: when the session stops offering Drive (`drive:read` taken back, the module
/// turned off) or the server refuses the scope, the module is hidden and everything Drive kept is wiped: its tables,
/// the usage and the downloaded files, also one that finishes afterwards.
#[test]
fn drive_is_wiped_when_it_leaves_the_sign_in() {
	use crate::drive::sync::{self as drive_sync, DriveSync};
	use crate::drive::{Place, View};

	for refused in [false, true] {
		let name = if refused { "drive-refused" } else { "drive-gone" };
		let caches = std::env::temp_dir().join(format!("kite-sync-{name}-{}", std::process::id())).join("caches");
		let cache = caches.join("drive");
		let mut setup = setup_with(name, standard_mail(), vec![Box::new(DriveSync::new(Some(cache.clone())))]);
		let drive = serve_drive(&setup.transport, true);
		drive.lock().unwrap().items.push((None, drive_item("plan", "file", "Plan.txt", None, 1)));
		let mine = Place::View(View::Mine);
		drive_command(&mut setup, drive_sync::open(&mine));
		assert_eq!(drive_ids(&setup.engine, &mine), ["plan"]);
		let file = cache.join("plan").join("Plan.txt");
		std::fs::create_dir_all(file.parent().unwrap()).unwrap();
		std::fs::write(&file, b"secret").unwrap();
		drive_command(&mut setup, drive_sync::cached("plan", "\"e\"", &file, 6));
		let files = |setup: &Setup| -> i64 {
			setup.engine.store().conn.query_row("SELECT count(*) FROM drive_file", [], |row| row.get(0)).unwrap()
		};
		assert_eq!(files(&setup), 1);

		{
			let mut server = drive.lock().unwrap();
			if refused {
				server.refused = true;
			} else {
				server.offered = false;
			}
		}
		drive_command(&mut setup, drive_sync::refresh());
		run_until_idle(&mut setup.engine);
		assert!(setup.events.lock().unwrap().contains(&SyncEvent::ModuleHidden("drive")), "refused: {refused}");
		let db = &setup.engine.store().conn;
		assert!(crate::drive::store::listing(db, &mine).unwrap().is_none(), "the places go");
		assert!(crate::drive::store::item(db, "plan").unwrap().is_none(), "and their items");
		assert_eq!(crate::drive::store::usage(db).unwrap(), None, "and the usage");
		assert_eq!(files(&setup), 0, "and the downloaded files' rows");
		assert!(!cache.exists(), "the downloaded files are deleted");

		// A download that ends after that is deleted, not kept.
		let late = cache.join("late").join("Late.txt");
		std::fs::create_dir_all(late.parent().unwrap()).unwrap();
		std::fs::write(&late, b"late").unwrap();
		drive_command(&mut setup, drive_sync::cached("late", "\"l\"", &late, 4));
		assert!(!late.exists());
		assert_eq!(files(&setup), 0);
		let _ = std::fs::remove_dir_all(&caches);
	}
}

#[test]
fn drive_waits_for_a_server_that_offers_it() {
	use crate::drive::sync::{self as drive_sync, DriveSync};
	let mut setup = setup_with("drive-off", standard_mail(), vec![Box::new(DriveSync::default())]);
	serve_drive(&setup.transport, false);
	drive_command(&mut setup, drive_sync::open(&crate::drive::Place::View(crate::drive::View::Recent)));
	assert!(drive_requests(&setup).is_empty());
	assert_eq!(inbox(setup.engine.store(), None).len(), 3);
}

fn drive_retries_now(setup: &mut Setup) {
	for domain in &mut setup.engine.domains {
		domain.retry_at = None;
	}
	run_until_idle(&mut setup.engine);
}

/// A listing or a search that fails for a while is asked for again after the back-off: a listing cut short starts
/// over at its first page, and a search is not lost.
#[test]
fn drive_tries_failed_work_again() {
	use crate::drive::Place;
	use crate::drive::sync::{self as drive_sync, DriveSync, PAGE_SIZE};

	let mut setup = setup_with("drive-retry", standard_mail(), vec![Box::new(DriveSync::default())]);
	let drive = serve_drive(&setup.transport, true);
	{
		let mut server = drive.lock().unwrap();
		server.items.push((None, drive_item("docs", "folder", "Docs", None, 0)));
		server.items.push((None, drive_item("plan", "file", "Plan.txt", None, 1)));
		for index in 0..1_200 {
			let id = format!("f{index:04}");
			server.items.push((Some("docs".into()), drive_item(&id, "file", &id, Some("docs"), index)));
		}
		server.fail_once = Some(format!("cursor={PAGE_SIZE}"));
	}
	let docs = Place::Folder("docs".into());
	drive_command(&mut setup, drive_sync::open(&docs));
	assert_eq!(drive_requests(&setup).len(), 2, "the first page, then the second refused");
	let held = crate::drive::store::listing(&setup.engine.store().conn, &docs).unwrap().unwrap();
	assert!(!held.complete, "cut short");
	drive_retries_now(&mut setup);
	assert_eq!(drive_requests(&setup).len(), 2 + 3, "all three pages again");
	assert_eq!(drive_ids(&setup.engine, &docs).len(), 1_200);
	assert!(crate::drive::store::listing(&setup.engine.store().conn, &docs).unwrap().unwrap().complete);

	drive.lock().unwrap().fail_once = Some("q=plan".into());
	drive_command(&mut setup, drive_sync::search("plan"));
	assert!(drive_ids(&setup.engine, &Place::Search).is_empty());
	drive_retries_now(&mut setup);
	assert_eq!(drive_ids(&setup.engine, &Place::Search), ["plan"], "the search was asked for again");
}

/// A change announced while a place's pages come in is checked once they are all in, so a change on a page already
/// read shows.
#[test]
fn drive_checks_again_after_a_change_during_its_pages() {
	use crate::drive::Place;
	use crate::drive::sync::{self as drive_sync, DriveSync};

	let mut setup = setup_with("drive-again", standard_mail(), vec![Box::new(DriveSync::default())]);
	let drive = serve_drive(&setup.transport, true);
	{
		let mut server = drive.lock().unwrap();
		server.items.push((None, drive_item("docs", "folder", "Docs", None, 0)));
		for index in 0..1_200 {
			let id = format!("f{index:04}");
			server.items.push((Some("docs".into()), drive_item(&id, "file", &id, Some("docs"), index)));
		}
	}
	let docs = Place::Folder("docs".into());
	drive_command(&mut setup, drive_sync::open(&docs));
	let before = drive_requests(&setup).len();

	// A change on the last page starts a fetch of the whole folder.
	{
		let mut server = drive.lock().unwrap();
		server.items[1_200].1["name"] = json!("Last");
		server.revision += 1;
	}
	setup.engine.handle(SyncCommand::Domain { domain: crate::drive::NAME, command: drive_sync::refresh() });
	while drive_requests(&setup).len() == before {
		assert!(setup.engine.step().unwrap(), "the engine asks for the first page");
	}
	// Then the first page changes after it was read, and the socket says so while the other pages come in.
	{
		let mut server = drive.lock().unwrap();
		server.items[1].1["name"] = json!("Renamed");
		server.revision += 1;
	}
	drive_command(&mut setup, drive_sync::refresh());
	let first = crate::drive::store::item(&setup.engine.store().conn, "f0000").unwrap().unwrap();
	assert_eq!(first.name, "Renamed");
	let last = crate::drive::store::item(&setup.engine.store().conn, "f1199").unwrap().unwrap();
	assert_eq!(last.name, "Last");
}

/// Review of #617 at a8774e55, finding 2: a change whose connection was reset after it went out may have been made
/// by the server, so undoing it takes it back there too, as after an answer that timed out.
#[test]
fn undo_after_a_reset_takes_it_back_on_the_server() {
	use crate::calendar::write::Change;
	let (mut setup, calendar) = calendar_setup("calendar-undo-reset");
	calendar.lock().unwrap().reset_after_next = true;
	write_calendar(
		&mut setup,
		&Change::Create {
			id: None,
			fields: new_fields("Brunch", "2026-12-20T10:00:00.000Z", "2026-12-20T11:00:00.000Z"),
		},
		Some("brunch"),
	);
	let _ = setup.engine.step();
	assert_eq!(calendar.lock().unwrap().events.len(), 1, "the server made it before the reset");
	setup.engine.handle(SyncCommand::Domain { domain: "calendar", command: crate::calendar::sync::undo("brunch") });
	assert!(local_state(&setup.engine, "Brunch").is_none(), "gone here at once");
	retry_now(&mut setup);
	assert!(calendar.lock().unwrap().events.is_empty(), "and deleted on the server");
	assert!(local_state(&setup.engine, "Brunch").is_none());
	assert!(setup.engine.outbox.is_empty().unwrap());
}

/// Opening another place while one is still paging asks for the new one first: the old fetch is dropped, and its
/// listing cut short is fetched again from its first page if it is opened again. A socket that opens checks the
/// place on screen once, the first one too.
#[test]
fn drive_follows_the_place_on_screen() {
	use crate::drive::Place;
	use crate::drive::sync::{self as drive_sync, DriveSync};

	let mut setup = setup_with("drive-follow", standard_mail(), vec![Box::new(DriveSync::default())]);
	let drive = serve_drive(&setup.transport, true);
	{
		let mut server = drive.lock().unwrap();
		server.items.push((None, drive_item("docs", "folder", "Docs", None, 0)));
		server.items.push((None, drive_item("other", "folder", "Other", None, 1)));
		server.items.push((Some("other".into()), drive_item("note", "file", "Note.txt", Some("other"), 2)));
		for index in 0..1_200 {
			let id = format!("f{index:04}");
			server.items.push((Some("docs".into()), drive_item(&id, "file", &id, Some("docs"), index)));
		}
	}
	drive_command(&mut setup, drive_sync::visible(true));
	let docs = Place::Folder("docs".into());
	setup.engine.handle(SyncCommand::Domain { domain: crate::drive::NAME, command: drive_sync::open(&docs) });
	while drive_requests(&setup).is_empty() {
		assert!(setup.engine.step().unwrap(), "the engine asks for the first page");
	}
	let other = Place::Folder("other".into());
	drive_command(&mut setup, drive_sync::open(&other));
	let requests = drive_requests(&setup);
	assert_eq!(requests.len(), 2, "no more pages of the folder left behind");
	assert!(requests[1].url.contains("parent=other"), "{}", requests[1].url);
	assert_eq!(drive_ids(&setup.engine, &other), ["note"]);
	assert!(!crate::drive::store::listing(&setup.engine.store().conn, &docs).unwrap().unwrap().complete);

	// The socket opens for the first time: one check of the place on screen (a 304 here).
	drive_command(&mut setup, json!({ "live": true }));
	let requests = drive_requests(&setup);
	assert_eq!(requests.len(), 3);
	assert!(requests[2].url.contains("parent=other"));
	assert!(requests[2].headers.iter().any(|(name, _)| name == "If-None-Match"));
	drive_command(&mut setup, json!({ "live": true }));
	assert_eq!(drive_requests(&setup).len(), 3, "only when it opens");

	// Opened again, the folder cut short is fetched whole from its first page.
	drive_command(&mut setup, drive_sync::open(&docs));
	assert_eq!(drive_ids(&setup.engine, &docs).len(), 1_200);
	assert!(crate::drive::store::listing(&setup.engine.store().conn, &docs).unwrap().unwrap().complete);
}
