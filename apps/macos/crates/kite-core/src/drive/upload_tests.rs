//! The upload engine against a fake Drive that keeps its uploads as the server does (resumable by fingerprint, ended
//! by complete, items readable once ready).

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::*;
use crate::account::{AuthError, Credentials};
use crate::drive::testing::Scratch;
use crate::http::fake::{FakeTransport, json as answer};
use crate::http::{HttpError, Method, Request, Response};

const KITE: &str = "https://kite.example";
const STORE: &str = "https://store.example";

struct Token;

impl Credentials for Token {
	fn access_token(&self) -> Result<String, AuthError> {
		Ok("tok".into())
	}

	fn refresh_after_rejection(&self, _: &str) -> Result<String, AuthError> {
		Ok("tok".into())
	}

	fn scopes(&self) -> Vec<String> {
		vec!["drive:read".into(), "drive:write".into()]
	}
}

struct Upload {
	name: String,
	parent: Option<String>,
	size: i64,
	fingerprint: String,
	parts: BTreeMap<i64, Vec<u8>>,
}

/// A request the test answers itself (None: the server's own answer).
type Hook = Box<dyn FnMut(&Request, &mut Drive) -> Option<Result<Response, HttpError>> + Send>;

#[derive(Default)]
struct Drive {
	part_size: i64,
	direct: bool,
	uploads: HashMap<String, Upload>,
	/// Parts the store holds, by upload and number, for a direct upload.
	stored: HashMap<(String, i64), Vec<u8>>,
	items: Vec<Value>,
	/// The bytes of each file made.
	files: HashMap<String, Vec<u8>>,
	next: usize,
	starts: usize,
	part_puts: Vec<i64>,
	completes: usize,
	deletes: Vec<String>,
	folder_posts: usize,
	hook: Option<Hook>,
}

fn item_row(id: &str, kind: &str, name: &str, parent: Option<&str>, size: i64) -> Value {
	json!({
		"id": id, "kind": kind, "name": name, "size": size, "contentType": "", "parentId": parent, "ownerId": "u1",
		"ownerName": "Ada", "role": "owner", "shared": false, "trashedAt": null,
		"updatedAt": chrono::DateTime::from_timestamp_millis(now_ms()).unwrap().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
	})
}

fn not_found() -> Response {
	answer(404, json!({ "error": "Upload not found" }))
}

impl Drive {
	fn new_id(&mut self) -> String {
		self.next += 1;
		format!("drv{}", self.next)
	}

	fn handle(&mut self, request: &Request) -> Result<Response, HttpError> {
		if let Some(mut hook) = self.hook.take() {
			let answered = hook(request, self);
			if self.hook.is_none() {
				self.hook = Some(hook);
			}
			if let Some(answered) = answered {
				return answered;
			}
		}
		let url = request.url.clone();
		let (path, query) = url.split_once('?').unwrap_or((&url, ""));
		let body: Value =
			request.body.as_deref().and_then(|body| serde_json::from_slice(body).ok()).unwrap_or(Value::Null);
		if let Some(rest) = path.strip_prefix(STORE) {
			// `/<upload>/<n>`: a presigned part. No token goes to the store.
			assert!(!request.headers.iter().any(|(name, _)| name == "Authorization"), "a token sent to the store");
			let mut parts = rest.trim_start_matches('/').split('/');
			let (upload, number) = (parts.next().unwrap().to_string(), parts.next().unwrap().parse::<i64>().unwrap());
			self.stored.insert((upload, number), request.body.clone().unwrap_or_default());
			return Ok(Response {
				status: 200,
				headers: vec![("etag".into(), format!("\"e{number}\""))],
				body: Vec::new(),
			});
		}
		let path = path.strip_prefix(KITE).unwrap();
		let segments: Vec<&str> = path.trim_start_matches('/').split('/').collect();
		match (request.method, segments.as_slice()) {
			(Method::Post, ["api", "drive", "uploads"]) => Ok(self.start(&body)),
			(Method::Put, ["api", "drive", "uploads", id, "parts", number]) => {
				let number: i64 = number.parse().unwrap();
				let Some(upload) = self.uploads.get_mut(*id) else { return Ok(not_found()) };
				self.part_puts.push(number);
				let bytes = if body["etag"].is_string() {
					self.stored.get(&(id.to_string(), number)).cloned().expect("the store has the part")
				} else {
					request.body.clone().unwrap_or_default()
				};
				let expected = (upload.size - (number - 1) * self.part_size).clamp(0, self.part_size);
				if bytes.len() as i64 != expected {
					return Ok(answer(400, json!({ "error": "Invalid part size" })));
				}
				upload.parts.insert(number, bytes);
				Ok(answer(200, json!({ "partNumber": number, "etag": format!("e{number}") })))
			}
			(Method::Post, ["api", "drive", "uploads", id, "part-urls"]) => {
				if !self.uploads.contains_key(*id) {
					return Ok(not_found());
				}
				let urls: Vec<Value> = body["partNumbers"]
					.as_array()
					.unwrap()
					.iter()
					.map(|number| json!({ "partNumber": number, "url": format!("{STORE}/{id}/{number}") }))
					.collect();
				Ok(answer(200, json!({ "urls": urls, "expiresIn": 900 })))
			}
			(Method::Post, ["api", "drive", "uploads", id, "complete"]) => {
				self.completes += 1;
				let Some(upload) = self.uploads.get(*id) else { return Ok(not_found()) };
				let count = (upload.size + self.part_size - 1) / self.part_size;
				if (1..=count).any(|number| !upload.parts.contains_key(&number)) {
					return Ok(answer(409, json!({ "error": "Some parts are missing" })));
				}
				let upload = self.uploads.remove(*id).unwrap();
				let bytes: Vec<u8> = upload.parts.into_values().flatten().collect();
				let row = item_row(id, "file", &upload.name, upload.parent.as_deref(), upload.size);
				self.items.push(row.clone());
				self.files.insert(id.to_string(), bytes);
				Ok(answer(200, json!({ "item": row, "complete": true })))
			}
			(Method::Delete, ["api", "drive", "uploads", id]) => {
				self.deletes.push(id.to_string());
				Ok(match self.uploads.remove(*id) {
					Some(_) => answer(200, json!({ "ok": true })),
					None => not_found(),
				})
			}
			(Method::Get, ["api", "drive", "items", id]) => Ok(match self.items.iter().find(|row| row["id"] == *id) {
				Some(row) => answer(200, json!({ "item": row, "role": "owner", "path": [] })),
				None => answer(404, json!({ "error": "Item not found" })),
			}),
			(Method::Get, ["api", "drive", "items"]) => {
				let pairs: HashMap<String, String> =
					url::form_urlencoded::parse(query.as_bytes()).into_owned().collect();
				let parent = pairs.get("parent").cloned();
				let rows: Vec<Value> = self
					.items
					.iter()
					.rev()
					.filter(|row| match (&parent, pairs.get("q")) {
						(Some(parent), _) => row["parentId"] == *parent,
						(None, Some(q)) => row["name"].as_str().unwrap().contains(q.as_str()),
						(None, None) => row["parentId"].is_null(),
					})
					.cloned()
					.collect();
				Ok(answer(200, json!({ "items": rows, "nextCursor": null, "path": [], "role": "owner" })))
			}
			(Method::Post, ["api", "drive", "folders"]) => {
				self.folder_posts += 1;
				let id = self.new_id();
				let row = item_row(&id, "folder", body["name"].as_str().unwrap(), body["parentId"].as_str(), 0);
				self.items.push(row.clone());
				Ok(answer(201, json!({ "item": row })))
			}
			other => panic!("unexpected request {other:?}"),
		}
	}

	fn start(&mut self, body: &Value) -> Response {
		self.starts += 1;
		let name = body["name"].as_str().unwrap().to_string();
		let parent = body["parentId"].as_str().map(str::to_string);
		let size = body["size"].as_i64().unwrap();
		let fingerprint = body["fingerprint"].as_str().unwrap_or_default().to_string();
		if size == 0 {
			let id = self.new_id();
			let row = item_row(&id, "file", &name, parent.as_deref(), 0);
			self.items.push(row.clone());
			return answer(200, json!({ "item": row, "complete": true }));
		}
		let mode = if self.direct { "direct" } else { "proxied" };
		let count = (size + self.part_size - 1) / self.part_size;
		let resumable = self.uploads.iter().find(|(_, upload)| {
			upload.name == name && upload.parent == parent && upload.size == size && upload.fingerprint == fingerprint
		});
		if let Some((id, upload)) = resumable {
			let uploaded: Vec<i64> = upload.parts.keys().copied().collect();
			return answer(
				200,
				json!({ "id": id, "mode": mode, "partSize": self.part_size, "parts": count, "uploaded": uploaded, "resumed": true }),
			);
		}
		let id = self.new_id();
		self.uploads.insert(id.clone(), Upload { name, parent, size, fingerprint, parts: BTreeMap::new() });
		answer(
			200,
			json!({ "id": id, "mode": mode, "partSize": self.part_size, "parts": count, "uploaded": [], "resumed": false }),
		)
	}
}

struct World {
	scratch: Scratch,
	drive: Arc<Mutex<Drive>>,
	transport: Arc<FakeTransport>,
	events: Arc<Mutex<Vec<Event>>>,
}

const PACING: Pacing =
	Pacing { first: Duration::from_millis(20), most: Duration::from_millis(40), part: Duration::from_millis(2) };

impl World {
	fn new(name: &str, part_size: i64) -> World {
		let scratch = Scratch::new(&format!("upload-{name}"));
		drop(scratch.store());
		let drive = Arc::new(Mutex::new(Drive { part_size, ..Drive::default() }));
		let transport = Arc::new(FakeTransport::default());
		for method in [Method::Get, Method::Post, Method::Put, Method::Delete] {
			for host in [KITE, STORE] {
				let drive = drive.clone();
				transport.on(method, &format!("{host}/*"), move |request| drive.lock().unwrap().handle(request));
			}
		}
		World { scratch, drive, transport, events: Arc::default() }
	}

	fn hook(&self, hook: impl FnMut(&Request, &mut Drive) -> Option<Result<Response, HttpError>> + Send + 'static) {
		self.drive.lock().unwrap().hook = Some(Box::new(hook));
	}

	fn start(&self) -> Uploader {
		let api = DriveApi { origin: KITE.into(), credentials: Arc::new(Token), transport: self.transport.clone() };
		let events = self.events.clone();
		Uploader::start(api, &self.scratch.0.join("mail.sqlite"), PACING, move |event| {
			events.lock().unwrap().push(event)
		})
		.expect("the uploads start")
	}

	/// A file on the Mac with these bytes.
	fn file(&self, name: &str, bytes: &[u8]) -> PathBuf {
		let path = self.scratch.0.join("Mac").join(name);
		std::fs::create_dir_all(path.parent().unwrap()).unwrap();
		std::fs::write(&path, bytes).unwrap();
		path
	}

	fn add(&self, uploader: &Uploader, paths: &[PathBuf], parent: Option<&str>) -> Vec<i64> {
		let rows = plan(paths, parent, "b1", now_ms()).expect("a plan");
		uploader.add(rows).expect("added")
	}
}

/// Waits until the snapshot satisfies `done` (10 s at most).
fn wait(uploader: &Uploader, what: &str, done: impl Fn(&Snapshot) -> bool) -> Snapshot {
	let started = Instant::now();
	loop {
		let snapshot = uploader.snapshot();
		if done(&snapshot) {
			return snapshot;
		}
		assert!(started.elapsed() < Duration::from_secs(10), "waited in vain for {what}: {snapshot:#?}");
		std::thread::sleep(Duration::from_millis(5));
	}
}

fn status_of(snapshot: &Snapshot, id: i64) -> Option<Status> {
	snapshot.transfers.iter().find(|shown| shown.id == id).map(|shown| shown.status)
}

fn all_done(snapshot: &Snapshot) -> bool {
	!snapshot.transfers.is_empty() && snapshot.transfers.iter().all(|shown| shown.status == Status::Done)
}

#[test]
fn a_file_goes_in_parts_and_becomes_an_item() {
	let world = World::new("parts", 4);
	let uploader = world.start();
	let path = world.file("Plan.pdf", b"0123456789");
	let ids = world.add(&uploader, &[path], Some("d1"));
	let snapshot = wait(&uploader, "the upload", all_done);
	assert_eq!(snapshot.transfers[0].sent, 10);
	assert_eq!(snapshot.remaining(), (0, 0, 0));
	let drive = world.drive.lock().unwrap();
	assert_eq!(drive.files.values().next().unwrap(), b"0123456789");
	assert_eq!(drive.items[0]["parentId"], "d1");
	assert_eq!(drive.items[0]["name"], "Plan.pdf");
	assert_eq!(drive.starts, 1);
	let mut parts = drive.part_puts.clone();
	parts.sort();
	assert_eq!(parts, vec![1, 2, 3], "each part once");
	drop(drive);
	let start = world.transport.requests_to(&format!("{KITE}/api/drive/uploads")).into_iter().next().unwrap();
	let body: Value = serde_json::from_slice(start.body.as_deref().unwrap()).unwrap();
	assert_eq!(body["contentType"], "application/pdf");
	assert!(body["fingerprint"].as_str().unwrap().ends_with(":10"), "{body}");
	let uploaded = world.events.lock().unwrap().iter().find_map(|event| match event {
		Event::Uploaded { parent, item } => Some((parent.clone(), item.id.clone())),
		_ => None,
	});
	assert_eq!(uploaded, Some((Some("d1".into()), "drv1".into())));
	assert_eq!(status_of(&snapshot, ids[0]), Some(Status::Done));
}

#[test]
fn direct_parts_go_to_the_store_without_the_token() {
	let world = World::new("direct", 4);
	world.drive.lock().unwrap().direct = true;
	let uploader = world.start();
	let path = world.file("Clip.mov", b"abcdefghij");
	world.add(&uploader, &[path], None);
	wait(&uploader, "the upload", all_done);
	let drive = world.drive.lock().unwrap();
	assert_eq!(drive.files.values().next().unwrap(), b"abcdefghij");
	assert_eq!(drive.stored.len(), 3, "every part went to the store");
	// The store's requests carried no token (the fake asserts it); Kite's carried it.
	for request in world.transport.requests_to(KITE) {
		assert!(request.headers.iter().any(|(name, value)| name == "Authorization" && value == "Bearer tok"));
	}
}

/// The app quits (or the network goes) with a part still to send: the next start opens the same upload (the server
/// finds it by the fingerprint) and sends only what is left.
#[test]
fn a_restart_mid_upload_sends_only_what_is_left() {
	let world = World::new("restart", 4);
	world.hook(|request, _| {
		(request.method == Method::Put && request.url.ends_with("/parts/3"))
			.then(|| Err(HttpError::Network("offline".into())))
	});
	let uploader = world.start();
	let path = world.file("Notes.txt", b"0123456789");
	let ids = world.add(&uploader, &[path], None);
	let snapshot = wait(&uploader, "the network to be missed", |snapshot| snapshot.waiting_for_network);
	assert_eq!(status_of(&snapshot, ids[0]), Some(Status::Waiting), "waiting, not failed");
	assert!(snapshot.transfers[0].error.is_none());
	uploader.stop();
	{
		let mut drive = world.drive.lock().unwrap();
		drive.hook = None;
		drive.part_puts.clear();
	}
	let uploader = world.start();
	wait(&uploader, "the upload after the restart", all_done);
	let drive = world.drive.lock().unwrap();
	assert_eq!(drive.part_puts, vec![3], "only the part that was missing");
	assert_eq!(drive.items.len(), 1);
	assert_eq!(drive.files.values().next().unwrap(), b"0123456789");
	assert!(drive.starts >= 2 && drive.next == 1, "the same upload resumed, never a second");
}

/// The server ends the upload before it answers "complete": a lost answer, asked again, gets a 404. The item is read
/// then, and the file is not uploaded again.
#[test]
fn a_lost_answer_to_complete_is_never_a_second_file() {
	let world = World::new("lost-complete", 4);
	let mut lost = 0;
	world.hook(move |request, drive| {
		if !request.url.ends_with("/complete") || lost >= 2 {
			return None;
		}
		lost += 1;
		// Done on the server, the answer lost on the way (both tries of the run).
		let done =
			drive.handle(&Request { method: request.method, url: request.url.clone(), headers: vec![], body: None });
		assert!(done.is_ok());
		Some(Err(HttpError::Dropped("reset".into())))
	});
	let uploader = world.start();
	let path = world.file("Report.pdf", b"0123456789");
	world.add(&uploader, &[path], None);
	wait(&uploader, "the upload", all_done);
	let drive = world.drive.lock().unwrap();
	assert_eq!(drive.items.len(), 1, "one file");
	assert_eq!(drive.next, 1, "one upload opened");
	assert_eq!(drive.starts, 1, "never opened again");
	assert!(!world.transport.requests_to(&format!("{KITE}/api/drive/items/drv1")).is_empty(), "the item was read");
}

/// An upload the server no longer knows (it ran out, or was cancelled on the web) and that made no file: a new one is
/// opened, and the whole file sent.
#[test]
fn an_upload_the_server_forgot_starts_over() {
	let world = World::new("forgot", 4);
	let mut forgot = false;
	world.hook(move |request, drive| {
		if request.url.ends_with("/complete") && !forgot {
			forgot = true;
			drive.uploads.clear();
		}
		None
	});
	let uploader = world.start();
	let path = world.file("a.bin", b"0123456789");
	world.add(&uploader, &[path], None);
	wait(&uploader, "the upload", all_done);
	let drive = world.drive.lock().unwrap();
	assert_eq!(drive.items.len(), 1);
	assert_eq!(drive.items[0]["id"], "drv2", "a second upload, after the first was gone");
	assert_eq!(drive.files["drv2"], b"0123456789");
}

#[test]
fn refusals_fail_with_the_servers_words_and_can_be_tried_again() {
	let world = World::new("refusals", 4);
	let mut quota = true;
	world.hook(move |request, _| {
		if request.method == Method::Post && request.url.ends_with("/api/drive/uploads") && quota {
			quota = false;
			return Some(Ok(answer(413, json!({ "error": "Not enough Drive storage left" }))));
		}
		None
	});
	let uploader = world.start();
	let path = world.file("big.bin", b"0123456789");
	let ids = world.add(&uploader, &[path], None);
	let snapshot = wait(&uploader, "the refusal", |snapshot| status_of(snapshot, ids[0]) == Some(Status::Failed));
	assert_eq!(snapshot.transfers[0].error.as_deref(), Some("Not enough Drive storage left."));
	uploader.retry(ids[0]);
	wait(&uploader, "the upload, tried again", all_done);

	// A sign-in that may only read Drive, and a folder that is gone.
	let world = World::new("refusals-2", 4);
	world.hook(|request, _| {
		let body = String::from_utf8_lossy(request.body.as_deref().unwrap_or_default()).to_string();
		if request.url.ends_with("/api/drive/uploads") && body.contains("\"gone\"") {
			return Some(Ok(answer(404, json!({ "error": "Folder not found" }))));
		}
		request.url.ends_with("/api/drive/uploads").then(|| {
			Ok(Response {
				status: 403,
				headers: vec![(
					"www-authenticate".into(),
					"Bearer error=\"insufficient_scope\", scope=\"drive:write\"".into(),
				)],
				body: Vec::new(),
			})
		})
	});
	let uploader = world.start();
	let ids = world.add(&uploader, &[world.file("x.txt", b"x")], None);
	let snapshot = wait(&uploader, "the refusal", |snapshot| status_of(snapshot, ids[0]) == Some(Status::Failed));
	assert!(snapshot.transfers[0].error.as_deref().unwrap().contains("can only read Drive"));
	let rows = plan(&[world.file("y.txt", b"y")], Some("gone"), "b2", now_ms()).unwrap();
	let ids = uploader.add(rows).unwrap();
	let snapshot = wait(&uploader, "the refusal", |snapshot| status_of(snapshot, ids[0]) == Some(Status::Failed));
	assert_eq!(snapshot.transfers.last().unwrap().error.as_deref(), Some("Folder not found."));

	// A 5xx and too many uploads at once wait, and go once the server takes them.
	let world = World::new("refusals-3", 4);
	let mut refusals = vec![answer(503, Value::Null), answer(429, json!({ "error": "Too many uploads in progress" }))];
	world.hook(move |request, _| {
		(request.url.ends_with("/api/drive/uploads") && !refusals.is_empty()).then(|| Ok(refusals.remove(0)))
	});
	let uploader = world.start();
	world.add(&uploader, &[world.file("z.txt", b"zz")], None);
	wait(&uploader, "the upload after the server took it", all_done);
}

#[test]
fn pausing_resuming_and_cancelling() {
	let world = World::new("pause", 4);
	let uploader: Arc<OnceLock<Arc<Uploader>>> = Arc::new(OnceLock::new());
	// The person pauses while the second part is on its way.
	let pausing = uploader.clone();
	let mut paused = false;
	world.hook(move |request, _| {
		if request.url.contains("/parts/") && !paused {
			paused = true;
			let uploader = pausing.get().unwrap();
			let id = uploader.snapshot().transfers[0].id;
			uploader.pause(id);
		}
		None
	});
	uploader.set(Arc::new(world.start())).ok().unwrap();
	let uploader = uploader.get().unwrap().clone();
	let ids = world.add(&uploader, &[world.file("long.bin", b"0123456789abcdef")], None);
	let snapshot = wait(&uploader, "the pause", |snapshot| status_of(snapshot, ids[0]) == Some(Status::Paused));
	let sent_before = world.drive.lock().unwrap().part_puts.len();
	assert!(sent_before < 4, "stopped before every part went: {sent_before}");
	assert!(!snapshot.transfers[0].running);
	std::thread::sleep(Duration::from_millis(60));
	assert_eq!(world.drive.lock().unwrap().part_puts.len(), sent_before, "nothing goes while paused");
	uploader.resume(ids[0]);
	wait(&uploader, "the upload, resumed", all_done);
	assert_eq!(world.drive.lock().unwrap().files["drv1"], b"0123456789abcdef");

	// Cancelled while it waits for the network: the server lets the upload go.
	let world = World::new("cancel", 4);
	world.hook(|request, _| {
		(request.method == Method::Put && request.url.ends_with("/parts/2"))
			.then(|| Err(HttpError::Network("offline".into())))
	});
	let uploader = world.start();
	let ids = world.add(&uploader, &[world.file("c.bin", b"0123456789")], None);
	wait(&uploader, "the network to be missed", |snapshot| snapshot.waiting_for_network);
	uploader.cancel(ids[0]);
	let snapshot = wait(&uploader, "the cancel", |snapshot| status_of(snapshot, ids[0]) == Some(Status::Cancelled));
	assert!(!snapshot.waiting_for_network);
	let started = Instant::now();
	while world.drive.lock().unwrap().deletes.is_empty() {
		assert!(started.elapsed() < Duration::from_secs(10), "the upload was never let go of");
		std::thread::sleep(Duration::from_millis(5));
	}
	let drive = world.drive.lock().unwrap();
	assert_eq!(drive.deletes, vec!["drv1".to_string()]);
	assert!(drive.uploads.is_empty() && drive.items.is_empty());
	drop(drive);
	uploader.clear_finished();
	wait(&uploader, "the list cleared", |snapshot| snapshot.transfers.is_empty());
}

/// A transfer paused or cancelled while another is being sent changes at once, and never starts.
#[test]
fn the_controls_answer_while_another_file_is_sent() {
	let world = World::new("controls", 4);
	let uploader: Arc<OnceLock<Arc<Uploader>>> = Arc::new(OnceLock::new());
	let ids: Arc<OnceLock<Vec<i64>>> = Arc::new(OnceLock::new());
	let (steering, waiting) = (uploader.clone(), ids.clone());
	let mut steered = false;
	world.hook(move |request, _| {
		if request.url.contains("/parts/") && !steered {
			steered = true;
			let (uploader, ids) = (steering.get().unwrap(), waiting.get().unwrap());
			uploader.pause(ids[1]);
			uploader.cancel(ids[2]);
			// Told before this part is even answered.
			let snapshot = uploader.snapshot();
			assert_eq!(status_of(&snapshot, ids[1]), Some(Status::Paused));
			assert_eq!(status_of(&snapshot, ids[2]), Some(Status::Cancelled));
		}
		None
	});
	uploader.set(Arc::new(world.start())).ok().unwrap();
	let uploader = uploader.get().unwrap().clone();
	let files = [world.file("a.bin", b"0123456789"), world.file("b.bin", b"01234"), world.file("c.bin", b"012")];
	let added = world.add(&uploader, &files, None);
	ids.set(added.clone()).unwrap();
	wait(&uploader, "the first file", |snapshot| status_of(snapshot, added[0]) == Some(Status::Done));
	std::thread::sleep(Duration::from_millis(60));
	let snapshot = uploader.snapshot();
	assert_eq!(status_of(&snapshot, added[1]), Some(Status::Paused));
	assert_eq!(status_of(&snapshot, added[2]), Some(Status::Cancelled));
	assert_eq!(world.drive.lock().unwrap().starts, 1, "only the first one was opened");
}

/// A folder from the Mac: made once (with the same safe names as downloads), its files into it, hidden files and
/// Finder's own left behind. A folder whose answer was lost is looked for before it is made again.
#[test]
fn a_folder_is_made_once_and_its_files_go_into_it() {
	let world = World::new("folders", 4);
	let root = world.scratch.0.join("Mac").join("Trip\u{202E}fdp");
	std::fs::create_dir_all(root.join("Photos")).unwrap();
	std::fs::create_dir_all(root.join("Empty")).unwrap();
	std::fs::write(root.join("Notes.txt"), b"notes").unwrap();
	std::fs::write(root.join("Photos").join("a.jpg"), b"jpeg!").unwrap();
	std::fs::write(root.join(".DS_Store"), b"x").unwrap();
	std::fs::write(root.join("Photos").join("._a.jpg"), b"x").unwrap();
	let rows = plan(std::slice::from_ref(&root), Some("d1"), "b1", 0).unwrap();
	let shape: Vec<(Kind, String, String)> =
		rows.iter().map(|row| (row.kind, row.folder.clone(), row.name.clone())).collect();
	assert_eq!(
		shape,
		vec![
			(Kind::Folder, "".into(), "Tripfdp".into()),
			(Kind::Folder, "Tripfdp".into(), "Empty".into()),
			(Kind::File, "Tripfdp".into(), "Notes.txt".into()),
			(Kind::Folder, "Tripfdp".into(), "Photos".into()),
			(Kind::File, "Tripfdp/Photos".into(), "a.jpg".into()),
		]
	);
	// The first folder's answer is lost, and its look-up cannot be made at once: tried again, found, not made twice.
	let mut lost = 0;
	world.hook(move |request, drive| {
		if request.url.ends_with("/api/drive/folders") && lost == 0 {
			lost += 1;
			let _ = drive.handle(request);
			return Some(Err(HttpError::Timeout("slow".into())));
		}
		if request.method == Method::Get && request.url.contains("parent=d1") && lost == 1 {
			lost += 1;
			return Some(Err(HttpError::Network("offline".into())));
		}
		None
	});
	let uploader = world.start();
	uploader.add(rows).unwrap();
	wait(&uploader, "the folder", all_done);
	let drive = world.drive.lock().unwrap();
	assert_eq!(drive.folder_posts, 3, "Tripfdp, Empty and Photos, once each");
	let id_of =
		|name: &str| drive.items.iter().find(|row| row["name"] == name).unwrap()["id"].as_str().unwrap().to_string();
	let trip = id_of("Tripfdp");
	let photos = drive.items.iter().find(|row| row["name"] == "Photos").unwrap();
	assert_eq!(photos["parentId"], trip.as_str());
	let jpeg = drive.items.iter().find(|row| row["name"] == "a.jpg").unwrap();
	assert_eq!(jpeg["parentId"], id_of("Photos").as_str());
	assert_eq!(drive.items.iter().find(|row| row["name"] == "Tripfdp").unwrap()["parentId"], "d1");
	assert_eq!(drive.items.len(), 5);
}

#[test]
fn a_file_changed_or_gone_on_the_mac_is_not_sent() {
	let world = World::new("changed", 4);
	// Held back until the file changes.
	world.hook(|request, _| request.url.ends_with("/api/drive/uploads").then(|| Ok(answer(503, Value::Null))));
	let uploader = world.start();
	let path = world.file("draft.txt", b"one");
	let gone = world.file("gone.txt", b"two");
	let ids = world.add(&uploader, &[path.clone(), gone.clone()], None);
	std::fs::write(&path, b"one more").unwrap();
	std::fs::remove_file(&gone).unwrap();
	world.drive.lock().unwrap().hook = None;
	uploader.wake();
	let snapshot = wait(&uploader, "both to fail", |snapshot| {
		snapshot.transfers.len() == 2 && snapshot.transfers.iter().all(|shown| shown.status == Status::Failed)
	});
	assert!(snapshot.transfers[0].error.as_deref().unwrap().contains("changed on this Mac"));
	assert!(snapshot.transfers[1].error.as_deref().unwrap().contains("no longer on this Mac"));
	assert!(world.drive.lock().unwrap().items.is_empty());
	let _ = ids;
}

/// An empty file is stored by its start; one whose answer was lost is looked for before it is uploaded again.
#[test]
fn an_empty_file_whose_answer_was_lost_is_looked_for() {
	let world = World::new("empty", 4);
	let mut lost = false;
	world.hook(move |request, drive| {
		if request.url.ends_with("/api/drive/uploads") && !lost {
			lost = true;
			let _ = drive.handle(request);
			return Some(Err(HttpError::Dropped("reset".into())));
		}
		None
	});
	let uploader = world.start();
	world.add(&uploader, &[world.file("empty.txt", b"")], None);
	wait(&uploader, "the empty file", all_done);
	let drive = world.drive.lock().unwrap();
	assert_eq!(drive.items.len(), 1);
	assert_eq!(drive.starts, 1);
}

#[test]
fn plans_and_their_limits() {
	let scratch = Scratch::new("plan");
	assert!(matches!(plan(&[scratch.0.join("missing")], None, "b", 0), Err(PlanError::Unreadable(..))));
	let empty = scratch.0.join("Nothing");
	std::fs::create_dir_all(&empty).unwrap();
	// A dropped folder is made even when empty.
	assert_eq!(plan(std::slice::from_ref(&empty), None, "b", 0).unwrap().len(), 1);
	let hidden = scratch.0.join(".hidden.txt");
	std::fs::write(&hidden, b"x").unwrap();
	let rows = plan(&[hidden], None, "b", 0).unwrap();
	assert_eq!(rows[0].name, "hidden.txt", "dropped itself, it goes, under a name that is not hidden");
	assert_eq!(content_type("Q.PNG"), "image/png");
	assert_eq!(content_type("noextension"), "application/octet-stream");
}
