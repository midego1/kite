//! Drive's upload budget (PLAN.md 7.6: at most 64 MB in use while a large file uploads, whatever its size or a
//! part's): a sparse file of [`FILE_BYTES`] uploaded by the app's engine (`kite_core::drive::upload::Uploader`)
//! to an in-process Drive that reads every part as it arrives and keeps none of it, as a server does. The memory is
//! the heap's high-water mark during the upload over what was in use before it, counted by [`Counting`], which the
//! benchmark installs as its allocator (`#[global_allocator]`); without it nothing is counted and nothing is
//! recorded.

use std::alloc::{GlobalAlloc, Layout, System};
use std::io::Read;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::channel;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use kite_core::account::{AuthError, Credentials};
use kite_core::drive::api::DriveApi;
use kite_core::drive::upload::{self, Event, Pacing, Uploader};
use kite_core::http::{HttpError, Method, Request, Response, Transport};
use kite_core::timing::{Metric, TimingLog};
use serde_json::{Value, json};

/// The file's size: large enough that a part, or the file, held in memory would be far over the budget.
pub const FILE_BYTES: u64 = 2 * 1024 * 1024 * 1024;
/// The part size the fake Drive asks for (the server's, through the Worker).
const PART_BYTES: u64 = 32 * 1024 * 1024;
const ORIGIN: &str = "https://drive.bench";

static CURRENT: AtomicUsize = AtomicUsize::new(0);
static PEAK: AtomicUsize = AtomicUsize::new(0);
static COUNTING: AtomicBool = AtomicBool::new(false);

/// The system allocator, counting the bytes in use and their high-water mark.
pub struct Counting;

impl Counting {
	fn added(size: usize) {
		COUNTING.store(true, Ordering::Relaxed);
		let now = CURRENT.fetch_add(size, Ordering::Relaxed) + size;
		PEAK.fetch_max(now, Ordering::Relaxed);
	}

	fn removed(size: usize) {
		CURRENT.fetch_sub(size, Ordering::Relaxed);
	}
}

// SAFETY: every call is passed on to the system allocator unchanged; the counters only add and subtract sizes.
unsafe impl GlobalAlloc for Counting {
	unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
		// SAFETY: the caller's contract for `alloc` is the system allocator's.
		let pointer = unsafe { System.alloc(layout) };
		if !pointer.is_null() {
			Counting::added(layout.size());
		}
		pointer
	}

	unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
		// SAFETY: as `alloc`.
		let pointer = unsafe { System.alloc_zeroed(layout) };
		if !pointer.is_null() {
			Counting::added(layout.size());
		}
		pointer
	}

	unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
		// SAFETY: `pointer` came from this allocator, which is the system's, with this layout.
		unsafe { System.dealloc(pointer, layout) };
		Counting::removed(layout.size());
	}

	unsafe fn realloc(&self, pointer: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
		// SAFETY: as `dealloc`, and `new_size` is the caller's, checked by it.
		let moved = unsafe { System.realloc(pointer, layout, new_size) };
		if !moved.is_null() {
			Counting::removed(layout.size());
			Counting::added(new_size);
		}
		moved
	}
}

struct Token;

impl Credentials for Token {
	fn access_token(&self) -> Result<String, AuthError> {
		Ok("bench".into())
	}

	fn refresh_after_rejection(&self, _: &str) -> Result<String, AuthError> {
		Ok("bench".into())
	}

	fn scopes(&self) -> Vec<String> {
		vec!["drive:read".into(), "drive:write".into()]
	}
}

/// The parts a Drive received, by number, with their lengths.
#[derive(Default)]
struct Received {
	name: String,
	size: u64,
	parts: Vec<(i64, u64)>,
}

/// A Drive that answers an upload's start, parts and completion, and reads each part's body in small pieces as
/// it arrives, keeping only its length.
#[derive(Default)]
struct StreamingDrive {
	received: Mutex<Received>,
}

fn answer(status: u16, body: Value) -> Response {
	Response {
		status,
		headers: vec![("content-type".into(), "application/json".into())],
		body: body.to_string().into_bytes(),
	}
}

impl Transport for StreamingDrive {
	fn send(&self, request: Request) -> Result<Response, HttpError> {
		let path = request.url.strip_prefix(ORIGIN).unwrap_or(&request.url).to_string();
		let mut received = self.received.lock().map_err(|_| HttpError::Network("poisoned".into()))?;
		match (request.method, path.as_str()) {
			(Method::Post, "/api/drive/uploads") => {
				let body: Value = serde_json::from_slice(request.body.as_deref().unwrap_or_default())
					.map_err(|error| HttpError::Body(error.to_string()))?;
				received.name = body["name"].as_str().unwrap_or_default().to_string();
				received.size = body["size"].as_u64().unwrap_or(0);
				let parts = received.size.div_ceil(PART_BYTES).max(1);
				Ok(answer(
					201,
					json!({ "id": "upl_bench", "mode": "proxied", "partSize": PART_BYTES, "parts": parts, "uploaded": [] }),
				))
			}
			(Method::Post, "/api/drive/uploads/upl_bench/complete") => {
				let sent: u64 = received.parts.iter().map(|(_, length)| length).sum();
				if sent != received.size {
					return Ok(answer(409, json!({ "error": "Parts are missing" })));
				}
				let updated = chrono::DateTime::from_timestamp_millis(
					std::time::SystemTime::now()
						.duration_since(std::time::UNIX_EPOCH)
						.map_or(0, |since| since.as_millis() as i64),
				)
				.unwrap_or_default()
				.to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
				Ok(answer(
					200,
					json!({ "item": {
						"id": "upl_bench", "kind": "file", "name": received.name, "size": received.size,
						"contentType": "application/octet-stream", "parentId": null, "ownerId": "usr_bench",
						"ownerName": "Bench", "role": "owner", "shared": false, "trashedAt": null, "updatedAt": updated,
					} }),
				))
			}
			_ => Ok(answer(404, json!({ "error": "Not found" }))),
		}
	}

	fn upload(&self, request: Request, body: &mut dyn Read, length: u64) -> Result<Response, HttpError> {
		let number = request
			.url
			.rsplit('/')
			.next()
			.and_then(|number| number.parse::<i64>().ok())
			.ok_or_else(|| HttpError::InvalidUrl(request.url.clone()))?;
		// What a socket would do: a small buffer, filled and sent again until the part is through.
		let mut buffer = vec![0u8; 64 * 1024];
		let mut read = 0u64;
		loop {
			match body.read(&mut buffer) {
				Ok(0) => break,
				Ok(count) => read += count as u64,
				Err(error) => return Err(HttpError::Body(error.to_string())),
			}
		}
		if read != length {
			return Err(HttpError::Body(format!("the part ended after {read} of {length} bytes")));
		}
		let mut received = self.received.lock().map_err(|_| HttpError::Network("poisoned".into()))?;
		received.parts.retain(|(done, _)| *done != number);
		received.parts.push((number, read));
		Ok(answer(200, json!({ "ok": true })))
	}
}

/// Uploads a sparse file of [`FILE_BYTES`] `rounds` times and records the most memory in use during each over what
/// was in use before it (`drive_upload_memory_mb`). The scratch file and database live in `directory` and are
/// removed afterwards.
pub fn measure(directory: &Path, rounds: usize, log: &TimingLog) {
	let source = directory.join("drive-upload-bench.bin");
	let database = directory.join("drive-upload-bench.sqlite");
	let remove_database = || {
		for suffix in ["", "-wal", "-shm"] {
			let _ = std::fs::remove_file(format!("{}{suffix}", database.display()));
		}
	};
	let clean = || {
		let _ = std::fs::remove_file(&source);
		remove_database();
	};
	clean();
	let made = std::fs::File::create(&source).and_then(|file| file.set_len(FILE_BYTES));
	if let Err(error) = made {
		eprintln!("Could not make the upload's file in {}: {error}", directory.display());
		return;
	}
	for round in 0..rounds {
		let drive = Arc::new(StreamingDrive::default());
		let api = DriveApi { origin: ORIGIN.into(), credentials: Arc::new(Token), transport: drive.clone() };
		let (done_tx, done_rx) = channel();
		let notify = move |event: Event| {
			if let Event::Uploaded { item, .. } = event {
				let _ = done_tx.send(item.size);
			}
		};
		let pacing =
			Pacing { first: Duration::from_millis(50), most: Duration::from_millis(200), part: Duration::ZERO };
		let uploader = match Uploader::start(api, &database, pacing, notify) {
			Ok(uploader) => uploader,
			Err(error) => {
				eprintln!("The upload engine did not start: {error}");
				break;
			}
		};
		let rows = match upload::plan(std::slice::from_ref(&source), None, &format!("bench-{round}"), 0) {
			Ok(rows) => rows,
			Err(error) => {
				eprintln!("Could not plan the upload: {error}");
				uploader.stop();
				break;
			}
		};
		// Settled first, so what the engine holds anyway is not counted as the upload's.
		std::thread::sleep(Duration::from_millis(100));
		let before = CURRENT.load(Ordering::Relaxed);
		PEAK.store(before, Ordering::Relaxed);
		let started = Instant::now();
		if let Err(error) = uploader.add(rows) {
			eprintln!("Could not add the upload: {error}");
			uploader.stop();
			break;
		}
		let uploaded = done_rx.recv_timeout(Duration::from_secs(600));
		let seconds = started.elapsed().as_secs_f64();
		let peak = PEAK.load(Ordering::Relaxed);
		uploader.stop();
		match uploaded {
			Ok(size) if size == FILE_BYTES as i64 && COUNTING.load(Ordering::Relaxed) => {
				let megabytes = peak.saturating_sub(before) as f64 / (1024.0 * 1024.0);
				log.record(
					Metric::DriveUploadMemory,
					megabytes,
					&format!(
						"kind=headless;round={round};file_mb={};part_mb={};seconds={seconds:.1}",
						FILE_BYTES / (1024 * 1024),
						PART_BYTES / (1024 * 1024)
					),
				);
			}
			Ok(size) if size == FILE_BYTES as i64 => {
				eprintln!("The allocator does not count; install kite_bench::upload_memory::Counting to measure.");
			}
			Ok(size) => eprintln!("The upload made a file of {size} bytes instead of {FILE_BYTES}."),
			Err(_) => eprintln!("The upload did not finish within ten minutes."),
		}
		remove_database();
	}
	clean();
}
