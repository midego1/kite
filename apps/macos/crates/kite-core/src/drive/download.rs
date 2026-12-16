//! A Drive file's bytes into the account's cache folder (PLAN.md 7.3), for Quick Look and "Open With".
//!
//! - **Where.** `<caches>/<account>/drive/<item>/<name>` ([`crate::paths::drive_cache`]): the file keeps its own
//!   name, so Quick Look and the default app know what it is. It is written beside it as a hidden `.part` file first
//!   and renamed once complete, so a half file is never opened.
//! - **Resumed.** A `.part` of the same version (its name carries a digest of the file's ETag) goes on from where it
//!   stopped with `Range` and `If-Range`; a 200 instead of a 206 (the file changed) is written over it from the start,
//!   so a part never holds two versions.
//! - **Kept within bounds.** Parts left by downloads that stopped are kept for a retry, the newest within
//!   [`PART_LIMIT`] bytes and for [`PART_MAX_AGE`]; each download deletes the rest before it starts.
//! - **Redirected.** For a large file Kite answers a fresh download with a 302 to a presigned URL on the store. That
//!   one is followed *without* the token: the store is another host.
//! - **Recorded.** The caller tells the sync task ([`super::sync::cached`]), which keeps the cache within its limit.
//! - **Quarantined.** A finished file carries `com.apple.quarantine` ([`quarantine`]), as a browser's downloads do,
//!   so Gatekeeper checks what someone shared before it runs (the app is not sandboxed, so macOS adds none itself).
//!
//! - **One writer a part.** A download waits until no other is writing its part (a cancelled one still finishing
//!   its last write), and [`stop_downloads`] stops an account's downloads and waits for them before its caches are
//!   deleted at sign-out.
//!
//! Blocking: run it off the UI thread. A download is cancelled through its flag; its `.part` stays for next time.

use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime};

use sha2::{Digest, Sha256};

use super::Item;
use crate::account::{AuthError, Credentials};
use crate::http::{DownloadSink, HttpError, Request, Response, Transport};

/// The most bytes the parts of stopped downloads keep, besides the cache's finished files.
pub const PART_LIMIT: u64 = 1_000_000_000;
/// How long a stopped download's part is kept for a retry.
pub const PART_MAX_AGE: Duration = Duration::from_secs(7 * 24 * 60 * 60);

/// Why a download did not finish.
#[derive(Debug)]
pub enum DownloadError {
	/// The file is not there (deleted, no longer shared, or its contents missing on the server).
	Gone,
	/// The sign-in is over.
	Auth(AuthError),
	/// The request did not get through (offline, a timeout): try again.
	Http(HttpError),
	/// The server answered something else.
	Status(u16),
	/// The cache folder could not be written.
	Disk(std::io::Error),
	Cancelled,
}

impl std::fmt::Display for DownloadError {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		match self {
			DownloadError::Gone => write!(f, "the file is no longer in Drive"),
			DownloadError::Auth(error) => write!(f, "{error}"),
			DownloadError::Http(error) => write!(f, "{error}"),
			DownloadError::Status(status) => write!(f, "the server answered {status}"),
			DownloadError::Disk(error) => write!(f, "the file could not be saved on this Mac: {error}"),
			DownloadError::Cancelled => write!(f, "the download was cancelled"),
		}
	}
}

impl std::error::Error for DownloadError {}

/// A finished download.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Downloaded {
	pub path: PathBuf,
	/// The ETag of the bytes the server sent (the item's, unless it changed since the list was read).
	pub etag: String,
	pub bytes: i64,
}

/// What a download needs: the server, the account's credentials and a transport that streams.
#[derive(Clone)]
pub struct Downloader {
	pub origin: String,
	pub credentials: Arc<dyn Credentials>,
	pub transport: Arc<dyn Transport>,
}

/// Progress and cancellation, shared with the view.
#[derive(Default)]
pub struct Progress {
	/// Bytes on disk so far (with what a resumed `.part` held).
	pub received: AtomicU64,
	pub cancel: AtomicBool,
}

/// Characters that reorder or hide text without showing: the bidi marks, embeddings, overrides and isolates
/// (U+202E makes `invoice\u{202E}fdp.exe` read as `invoiceexe.pdf`), and the invisible joiners and spaces that can
/// split an extension. The zero-width (non-)joiners stay: Persian and Indic names need them.
pub(crate) fn is_hidden(c: char) -> bool {
	matches!(
		c,
		'\u{061C}'
			| '\u{180E}' | '\u{200B}'
			| '\u{200E}' | '\u{200F}'
			| '\u{202A}'..='\u{202E}'
			| '\u{2060}'..='\u{2064}'
			| '\u{2066}'..='\u{2069}'
			| '\u{FEFF}'
	)
}

/// A file name that stays one name in one folder and reads as what it is: no slashes, no NUL, no bidi or other
/// hidden characters (dropped), not hidden, at most 200 bytes.
pub fn safe_name(name: &str) -> String {
	let cleaned: String = name
		.chars()
		.filter(|c| !is_hidden(*c))
		.map(|c| if matches!(c, '/' | '\\' | '\0' | ':') || c.is_control() { '_' } else { c })
		.collect();
	let trimmed = cleaned.trim().trim_start_matches('.');
	let mut out = String::new();
	for c in trimmed.chars() {
		if out.len() + c.len_utf8() > 200 {
			break;
		}
		out.push(c);
	}
	// Keep the extension when the name was cut.
	if out.len() < trimmed.len()
		&& let Some(dot) = trimmed.rfind('.')
		&& trimmed.len() - dot <= 16
	{
		let extension = &trimmed[dot..];
		while out.len() + extension.len() > 200 {
			out.pop();
		}
		out.push_str(extension);
	}
	if out.is_empty() { "file".into() } else { out }
}

/// Where an item's file is kept in `cache` (the account's Drive cache folder).
pub fn file_path(cache: &Path, item: &Item) -> PathBuf {
	cache.join(safe_name(&item.id)).join(safe_name(&item.name))
}

fn part_path(cache: &Path, item: &Item) -> PathBuf {
	let digest = Sha256::digest(item.etag().as_bytes());
	let tag: String = digest.iter().take(8).map(|byte| format!("{byte:02x}")).collect();
	cache.join(safe_name(&item.id)).join(format!(".{tag}.part"))
}

/// A download in progress: the part it writes, and its stop flag (set by [`stop_downloads`]).
struct Flight {
	id: u64,
	part: PathBuf,
	stop: Arc<AtomicBool>,
}

/// The downloads in progress, and the cache folders closed to new ones while they are deleted.
#[derive(Default)]
struct Flights {
	flying: Vec<Flight>,
	closed: Vec<PathBuf>,
	next: u64,
}

static FLIGHTS: Mutex<Flights> = Mutex::new(Flights { flying: Vec::new(), closed: Vec::new(), next: 0 });
/// Told whenever a download ends.
static LANDED: Condvar = Condvar::new();

fn flights() -> MutexGuard<'static, Flights> {
	FLIGHTS.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// A download's hold on its part, given up when it ends (however it ends).
struct Boarding {
	id: u64,
	stop: Arc<AtomicBool>,
}

impl Drop for Boarding {
	fn drop(&mut self) {
		flights().flying.retain(|flight| flight.id != self.id);
		LANDED.notify_all();
	}
}

/// Takes `part` for one download, once no other one writes it; refused while its cache folder is being deleted or
/// when the download is cancelled meanwhile.
fn board(part: &Path, progress: &Progress) -> Result<Boarding, DownloadError> {
	let mut flights = flights();
	loop {
		if progress.cancel.load(Ordering::Relaxed) || flights.closed.iter().any(|root| part.starts_with(root)) {
			return Err(DownloadError::Cancelled);
		}
		if !flights.flying.iter().any(|flight| flight.part == part) {
			flights.next += 1;
			let (id, stop) = (flights.next, Arc::new(AtomicBool::new(false)));
			flights.flying.push(Flight { id, part: part.to_path_buf(), stop: stop.clone() });
			return Ok(Boarding { id, stop });
		}
		flights =
			LANDED.wait_timeout(flights, Duration::from_millis(100)).unwrap_or_else(|poisoned| poisoned.into_inner()).0;
	}
}

/// Stops the downloads into `cache` (an account's caches, at sign-out), keeps new ones out and waits up to `wait`
/// for them to end, so the folder can be deleted. False when one is still running then.
pub fn stop_downloads(cache: &Path, wait: Duration) -> bool {
	let deadline = Instant::now() + wait;
	let mut flights = flights();
	flights.closed.push(cache.to_path_buf());
	loop {
		let mut running = false;
		for flight in flights.flying.iter().filter(|flight| flight.part.starts_with(cache)) {
			flight.stop.store(true, Ordering::Relaxed);
			running = true;
		}
		let now = Instant::now();
		if !running || now >= deadline {
			return !running;
		}
		flights = LANDED.wait_timeout(flights, deadline - now).unwrap_or_else(|poisoned| poisoned.into_inner()).0;
	}
}

/// Lets downloads into `cache` start again ([`stop_downloads`] closed it).
pub fn reopen_downloads(cache: &Path) {
	flights().closed.retain(|root| root != cache);
}

/// Writes a body into the item's `.part`, counts it and stops when the download is cancelled. Where it writes is
/// chosen once the head is in: after what the part holds for a 206 that goes on where it ends, over it from the
/// start for a whole file (a 200), and nowhere for a 206 that starts elsewhere (the caller starts over).
struct Sink<'a> {
	part: &'a Path,
	/// What the part held when the request was sent (the start of the range asked for).
	offset: u64,
	file: Option<File>,
	progress: &'a Progress,
	stop: &'a AtomicBool,
	/// Why the part could not be written (a full disk, a folder not writable), kept so the download says so rather
	/// than blaming the network the transport reports the failed write as.
	disk: Option<std::io::Error>,
}

impl<'a> Sink<'a> {
	fn new(part: &'a Path, offset: u64, progress: &'a Progress, stop: &'a AtomicBool) -> Sink<'a> {
		Sink { part, offset, file: None, progress, stop, disk: None }
	}

	/// Notes a failed write to the part and passes it on.
	fn disk<T>(&mut self, result: std::io::Result<T>) -> std::io::Result<T> {
		result.inspect_err(|error| {
			self.disk = Some(std::io::Error::new(error.kind(), error.to_string()));
		})
	}

	/// What a request that wrote here came to: a failure while writing the part is a disk error, whatever the
	/// transport called it.
	fn settle(&mut self, result: Result<Response, DownloadError>) -> Result<Response, DownloadError> {
		match (result, self.disk.take()) {
			(Err(_), Some(error)) => Err(DownloadError::Disk(error)),
			(result, _) => result,
		}
	}
}

impl DownloadSink for Sink<'_> {
	fn begin(&mut self, head: &Response) -> std::io::Result<()> {
		let opened = match head.status {
			206 if range_start(head) == Some(self.offset) => {
				self.progress.received.store(self.offset, Ordering::Relaxed);
				OpenOptions::new().create(true).append(true).open(self.part).map(Some)
			}
			206 => Ok(None),
			_ => {
				self.progress.received.store(0, Ordering::Relaxed);
				File::create(self.part).map(Some)
			}
		};
		self.file = self.disk(opened)?;
		Ok(())
	}
}

impl Write for Sink<'_> {
	fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
		if self.progress.cancel.load(Ordering::Relaxed) || self.stop.load(Ordering::Relaxed) {
			return Err(std::io::Error::other("cancelled"));
		}
		let Some(file) = self.file.as_mut() else { return Ok(bytes.len()) };
		let written = file.write(bytes);
		let written = self.disk(written)?;
		self.progress.received.fetch_add(written as u64, Ordering::Relaxed);
		Ok(written)
	}

	fn flush(&mut self) -> std::io::Result<()> {
		let flushed = self.file.as_mut().map_or(Ok(()), File::flush);
		self.disk(flushed)
	}
}

/// The `com.apple.quarantine` value of a file Kite downloaded now: "downloaded, not yet approved", the time, the
/// agent.
pub fn quarantine_value(now: SystemTime) -> String {
	let seconds = now.duration_since(SystemTime::UNIX_EPOCH).map_or(0, |since| since.as_secs());
	format!("0081;{seconds:08x};Kite;")
}

/// Marks a downloaded file as from the internet, as a browser does, so Gatekeeper checks it before it runs (an app,
/// an installer, a script, a `.terminal` or `.fileloc` that someone shared). A file already marked keeps its mark:
/// one the person approved stays approved. Nothing on other systems.
#[cfg(target_os = "macos")]
pub fn quarantine(path: &Path) -> std::io::Result<()> {
	use std::os::unix::ffi::OsStrExt;
	let path = std::ffi::CString::new(path.as_os_str().as_bytes()).map_err(std::io::Error::other)?;
	let name = c"com.apple.quarantine";
	// SAFETY: both strings are NUL-terminated; a null buffer of size 0 only asks whether the attribute is there.
	let held =
		unsafe { libc::getxattr(path.as_ptr(), name.as_ptr(), std::ptr::null_mut(), 0, 0, libc::XATTR_NOFOLLOW) };
	if held >= 0 {
		return Ok(());
	}
	let error = std::io::Error::last_os_error();
	if error.raw_os_error() != Some(libc::ENOATTR) {
		return Err(error);
	}
	let value = quarantine_value(SystemTime::now());
	// SAFETY: the value is `value.len()` readable bytes; the strings are NUL-terminated.
	let set = unsafe {
		libc::setxattr(path.as_ptr(), name.as_ptr(), value.as_ptr().cast(), value.len(), 0, libc::XATTR_NOFOLLOW)
	};
	if set == 0 { Ok(()) } else { Err(std::io::Error::last_os_error()) }
}

/// Marks a downloaded file as from the internet (macOS only).
#[cfg(not(target_os = "macos"))]
pub fn quarantine(_path: &Path) -> std::io::Result<()> {
	Ok(())
}

/// Deletes the parts in `cache` other than `keep` and those other downloads write that are older than [`PART_MAX_AGE`] or past [`PART_LIMIT`]
/// (the newest are kept), and the item folders that leaves empty.
fn sweep_parts(cache: &Path, keep: &Path, now: SystemTime) {
	let Ok(folders) = std::fs::read_dir(cache) else { return };
	let mut parts: Vec<(PathBuf, u64, SystemTime)> = Vec::new();
	for folder in folders.flatten().map(|entry| entry.path()).filter(|path| path.is_dir()) {
		let Ok(files) = std::fs::read_dir(&folder) else { continue };
		for path in files.flatten().map(|entry| entry.path()) {
			let name = path.file_name().and_then(|name| name.to_str()).unwrap_or_default();
			if !(name.starts_with('.') && name.ends_with(".part")) || path == keep {
				continue;
			}
			if flights().flying.iter().any(|flight| flight.part == path) {
				continue;
			}
			if let Ok(meta) = std::fs::metadata(&path) {
				parts.push((path, meta.len(), meta.modified().unwrap_or(SystemTime::UNIX_EPOCH)));
			}
		}
	}
	parts.sort_by_key(|part| std::cmp::Reverse(part.2));
	let mut kept = 0u64;
	for (path, bytes, modified) in parts {
		let young = now.duration_since(modified).unwrap_or_default() < PART_MAX_AGE;
		if young && kept + bytes <= PART_LIMIT {
			kept += bytes;
			continue;
		}
		let _ = std::fs::remove_file(&path);
		if let Some(folder) = path.parent() {
			let _ = std::fs::remove_dir(folder);
		}
	}
}

/// The start of a `Content-Range: bytes start-end/size`.
fn range_start(response: &Response) -> Option<u64> {
	let value = response.header("content-range")?.strip_prefix("bytes ")?;
	value.split('-').next()?.trim().parse().ok()
}

impl Downloader {
	fn content_url(&self, item: &Item) -> String {
		let id = url::form_urlencoded::byte_serialize(item.id.as_bytes()).collect::<String>();
		format!("{}/api/drive/files/{id}/content?disposition=attachment", self.origin.trim_end_matches('/'))
	}

	/// Downloads `item` into `cache`. A file already there under the same tag is returned as it is.
	pub fn fetch(&self, cache: &Path, item: &Item, progress: &Progress) -> Result<Downloaded, DownloadError> {
		let target = file_path(cache, item);
		let part = part_path(cache, item);
		let boarding = board(&part, progress)?;
		let stop = &*boarding.stop;
		let halted = || progress.cancel.load(Ordering::Relaxed) || stop.load(Ordering::Relaxed);
		let failed = |error: DownloadError| if halted() { DownloadError::Cancelled } else { error };
		sweep_parts(cache, &part, SystemTime::now());
		let folder = target.parent().unwrap_or(cache).to_path_buf();
		std::fs::create_dir_all(&folder).map_err(DownloadError::Disk)?;
		let mut restarted = false;
		loop {
			let offset = std::fs::metadata(&part).map(|meta| meta.len()).unwrap_or(0);
			progress.received.store(offset, Ordering::Relaxed);
			let mut sink = Sink::new(&part, offset, progress, stop);
			let etag = item.etag();
			let build = |token: &str| {
				let request = Request::get(self.content_url(item)).bearer(token).header("Accept-Encoding", "identity");
				if offset > 0 {
					request.header("Range", format!("bytes={offset}-")).header("If-Range", etag.clone())
				} else {
					request
				}
			};
			let response = self.authorized(&build, &mut sink);
			let response = sink.settle(response).map_err(failed)?;
			// The tag the file is kept under is Drive's: a store's own ETag (after a redirect) is another validator,
			// which no listing would ever match, so the copy would never count as current.
			let mut drive_tag = response.header("etag").map(str::to_string);
			let response = match response.status {
				302 | 303 | 307 => {
					let location = response.header("location").unwrap_or_default().to_string();
					// Only a fresh download is redirected: the store's whole file goes over the part. Kite's redirect
					// names no tag, so the file keeps the one of the version asked for.
					drive_tag = drive_tag.or_else(|| Some(etag.clone()));
					let mut sink = Sink::new(&part, 0, progress, stop);
					let stored = self.presigned(&location, &mut sink);
					let stored = sink.settle(stored).map_err(failed)?;
					// The answer's status is what counts below; its validator is not Drive's.
					Response { headers: Vec::new(), ..stored }
				}
				_ => response,
			};
			match response.status {
				206 if range_start(&response) == Some(offset) => {}
				206 => {
					// Not where the part ends: start over, once.
					let _ = std::fs::remove_file(&part);
					if restarted {
						return Err(DownloadError::Status(206));
					}
					restarted = true;
					continue;
				}
				// The whole file (a fresh download, or it changed, or the server ignored the range): the sink wrote it
				// over the part from the start.
				200 => {}
				404 | 410 => {
					let _ = std::fs::remove_file(&part);
					return Err(DownloadError::Gone);
				}
				416 => {
					let _ = std::fs::remove_file(&part);
					if restarted {
						return Err(DownloadError::Status(416));
					}
					restarted = true;
					continue;
				}
				status => return Err(DownloadError::Status(status)),
			}
			if halted() {
				return Err(DownloadError::Cancelled);
			}
			let bytes = std::fs::metadata(&part).map_err(DownloadError::Disk)?.len() as i64;
			let tag = drive_tag.unwrap_or(etag);
			quarantine(&part).map_err(DownloadError::Disk)?;
			std::fs::rename(&part, &target).map_err(DownloadError::Disk)?;
			return Ok(Downloaded { path: target, etag: tag, bytes });
		}
	}

	/// A request with the account's token; a 401 refreshes it once.
	fn authorized(
		&self,
		build: &dyn Fn(&str) -> Request,
		sink: &mut dyn DownloadSink,
	) -> Result<Response, DownloadError> {
		let token = self.credentials.access_token().map_err(DownloadError::Auth)?;
		let response = self.transport.download(build(&token), sink).map_err(DownloadError::Http)?;
		if response.status != 401 {
			return Ok(response);
		}
		let token = self.credentials.refresh_after_rejection(&token).map_err(DownloadError::Auth)?;
		let response = self.transport.download(build(&token), sink).map_err(DownloadError::Http)?;
		if response.status == 401 {
			return Err(DownloadError::Auth(AuthError::SignedOut("the server refused a fresh token".into())));
		}
		Ok(response)
	}

	/// The store's presigned URL, without the token (the URL itself is the permission).
	fn presigned(&self, location: &str, sink: &mut dyn DownloadSink) -> Result<Response, DownloadError> {
		let url = url::Url::parse(location).map_err(|_| DownloadError::Status(302))?;
		if !matches!(url.scheme(), "https" | "http") {
			return Err(DownloadError::Status(302));
		}
		let request = Request::get(url.as_str()).header("Accept-Encoding", "identity");
		self.transport.download(request, sink).map_err(DownloadError::Http)
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::account::StaticCredentials;
	use crate::drive::Kind;
	use crate::drive::testing::Scratch;
	use crate::http::Method;
	use crate::http::fake::FakeTransport;

	const CONTENT: &str = "https://kite.example/api/drive/files/f1/content";

	fn item() -> Item {
		Item {
			id: "f1".into(),
			kind: Kind::File,
			name: "Report.pdf".into(),
			name_folded: "report.pdf".into(),
			size: 10,
			content_type: "application/pdf".into(),
			parent_id: None,
			owner_id: "u".into(),
			owner_name: "Ada".into(),
			role: "owner".into(),
			shared: false,
			trashed_at: None,
			updated_at: 1_000,
		}
	}

	fn bytes(status: u16, headers: &[(&str, &str)], body: &[u8]) -> Response {
		Response {
			status,
			headers: headers.iter().map(|(name, value)| (name.to_string(), value.to_string())).collect(),
			body: body.to_vec(),
		}
	}

	fn downloader(server: &Arc<FakeTransport>) -> Downloader {
		Downloader {
			origin: "https://kite.example".into(),
			credentials: Arc::new(StaticCredentials("tok".into())),
			transport: server.clone(),
		}
	}

	#[test]
	fn a_download_resumes_with_range_and_if_range() {
		let scratch = Scratch::new("resume");
		let server = Arc::new(FakeTransport::default());
		let item = item();
		let etag = item.etag();
		std::fs::create_dir_all(scratch.0.join("f1")).unwrap();
		std::fs::write(part_path(&scratch.0, &item), b"01234").unwrap();
		server.on(Method::Get, CONTENT, move |request| {
			let range = request.headers.iter().find(|(name, _)| name == "Range").map(|(_, value)| value.as_str());
			assert_eq!(range, Some("bytes=5-"));
			assert!(request.headers.iter().any(|(name, value)| name == "If-Range" && *value == etag));
			Ok(bytes(206, &[("content-range", "bytes 5-9/10")], b"56789"))
		});
		let progress = Progress::default();
		let done = downloader(&server).fetch(&scratch.0, &item, &progress).unwrap();
		assert_eq!(std::fs::read(&done.path).unwrap(), b"0123456789");
		assert_eq!(done.path, scratch.0.join("f1").join("Report.pdf"));
		assert_eq!(done.bytes, 10);
		assert_eq!(progress.received.load(Ordering::Relaxed), 10);
		assert!(!part_path(&scratch.0, &item).exists());
	}

	#[test]
	fn a_changed_file_comes_whole_over_the_part() {
		let scratch = Scratch::new("changed");
		let server = Arc::new(FakeTransport::default());
		let item = item();
		std::fs::create_dir_all(scratch.0.join("f1")).unwrap();
		std::fs::write(part_path(&scratch.0, &item), b"old").unwrap();
		// If-Range did not match: the whole file, written from the start, once.
		server.on(Method::Get, CONTENT, |_| Ok(bytes(200, &[("etag", "\"new\"")], b"something")));
		let progress = Progress::default();
		let done = downloader(&server).fetch(&scratch.0, &item, &progress).unwrap();
		assert_eq!(std::fs::read(&done.path).unwrap(), b"something");
		assert_eq!(done.etag, "\"new\"");
		assert_eq!(progress.received.load(Ordering::Relaxed), 9);
		assert_eq!(server.requests_to(CONTENT).len(), 1);
	}

	#[test]
	fn a_presigned_url_gets_no_token() {
		let scratch = Scratch::new("redirect");
		let server = Arc::new(FakeTransport::default());
		let item = item();
		server.on(Method::Get, CONTENT, |_| Ok(bytes(302, &[("location", "https://store.example/obj?sig=1")], b"")));
		server.on(Method::Get, "https://store.example/obj", |request| {
			assert!(!request.headers.iter().any(|(name, _)| name == "Authorization"), "no token to the store");
			Ok(bytes(200, &[("etag", "\"store-md5\"")], b"0123456789"))
		});
		let done = downloader(&server).fetch(&scratch.0, &item, &Progress::default()).unwrap();
		assert_eq!(std::fs::read(&done.path).unwrap(), b"0123456789");
		assert_eq!(done.etag, item.etag(), "kept under Drive's tag, not the store's");
		let to_store = server.requests_to("https://store.example/obj");
		assert_eq!(to_store.len(), 1);
	}

	#[test]
	fn a_missing_file_is_gone_and_names_stay_one_name() {
		let scratch = Scratch::new("gone");
		let server = Arc::new(FakeTransport::default());
		assert!(matches!(
			downloader(&server).fetch(&scratch.0, &item(), &Progress::default()),
			Err(DownloadError::Gone)
		));
		assert_eq!(safe_name("../a/b:c"), "_a_b_c");
		assert_eq!(safe_name("..."), "file");
		let long = format!("{}.pdf", "x".repeat(300));
		let cut = safe_name(&long);
		assert!(cut.len() <= 200 && cut.ends_with(".pdf"), "{cut}");
	}

	/// Review of #618 at 7047f144, finding 4: bidi and other invisible characters are dropped from file names, so a
	/// name cannot read as another type in Finder.
	#[test]
	fn names_lose_their_hidden_characters() {
		assert_eq!(safe_name("invoice\u{202E}fdp.exe"), "invoicefdp.exe");
		assert_eq!(safe_name("a\u{2066}b\u{2069}\u{200F}\u{FEFF}\u{200B}.pdf"), "ab.pdf");
		assert_eq!(safe_name("\u{202E}.hidden"), "hidden");
		assert_eq!(safe_name("می\u{200C}خواهم.txt"), "می\u{200C}خواهم.txt", "a joiner a script needs stays");
	}

	/// A transport that streams a body in two writes and runs `between` after the first (a real download's chunks).
	struct Chunked<F: Fn() + Send + Sync> {
		between: F,
	}

	impl<F: Fn() + Send + Sync> Transport for Chunked<F> {
		fn send(&self, _: Request) -> Result<Response, HttpError> {
			unreachable!("downloads only")
		}

		fn download(&self, _: Request, sink: &mut dyn DownloadSink) -> Result<Response, HttpError> {
			let head = bytes(200, &[("etag", "\"v1\"")], b"");
			sink.begin(&head).map_err(|error| HttpError::Body(error.to_string()))?;
			sink.write_all(b"01234").map_err(|error| HttpError::Body(error.to_string()))?;
			(self.between)();
			sink.write_all(b"56789").map_err(|error| HttpError::Body(error.to_string()))?;
			Ok(head)
		}
	}

	/// Review of #618 at 7047f144: a download cancelled in the middle of its body stops writing, keeps what it has
	/// as its part for next time and leaves no finished file.
	#[test]
	fn a_download_cancelled_mid_stream_keeps_its_part() {
		let scratch = Scratch::new("cancel");
		let item = item();
		let progress = Arc::new(Progress::default());
		let cancel = progress.clone();
		let downloader = Downloader {
			origin: "https://kite.example".into(),
			credentials: Arc::new(StaticCredentials("tok".into())),
			transport: Arc::new(Chunked { between: move || cancel.cancel.store(true, Ordering::Relaxed) }),
		};
		assert!(matches!(downloader.fetch(&scratch.0, &item, &progress), Err(DownloadError::Cancelled)));
		assert_eq!(std::fs::read(part_path(&scratch.0, &item)).unwrap(), b"01234");
		assert!(!file_path(&scratch.0, &item).exists());
	}

	/// Credentials whose first token the server refuses and whose refresh gives a fresh one.
	struct Refreshing(std::sync::atomic::AtomicUsize);

	impl Credentials for Refreshing {
		fn access_token(&self) -> Result<String, AuthError> {
			Ok("old".into())
		}

		fn refresh_after_rejection(&self, rejected: &str) -> Result<String, AuthError> {
			assert_eq!(rejected, "old");
			self.0.fetch_add(1, Ordering::Relaxed);
			Ok("new".into())
		}

		fn scopes(&self) -> Vec<String> {
			Vec::new()
		}
	}

	/// Review of #618 at 7047f144: a 401 refreshes the token once and the download goes on with the new one; the
	/// refused answer writes nothing into the part.
	#[test]
	fn a_refused_token_is_refreshed_once_during_a_download() {
		let scratch = Scratch::new("refresh");
		let server = Arc::new(FakeTransport::default());
		server.on(Method::Get, CONTENT, |request| {
			let bearer =
				request.headers.iter().find(|(name, _)| name == "Authorization").map(|(_, value)| value.clone());
			Ok(match bearer.as_deref() {
				Some("Bearer new") => bytes(200, &[("etag", "\"v1\"")], b"0123456789"),
				_ => bytes(401, &[], b"{\"error\":\"expired\"}"),
			})
		});
		let credentials = Arc::new(Refreshing(Default::default()));
		let downloader = Downloader {
			origin: "https://kite.example".into(),
			credentials: credentials.clone(),
			transport: server.clone(),
		};
		let done = downloader.fetch(&scratch.0, &item(), &Progress::default()).unwrap();
		assert_eq!(std::fs::read(&done.path).unwrap(), b"0123456789");
		assert_eq!(credentials.0.load(Ordering::Relaxed), 1);
		assert_eq!(server.requests_to(CONTENT).len(), 2);
	}

	/// Review of #618 at 7047f144, finding 5: a part that cannot be written is a disk error, not a network one.
	#[test]
	fn a_part_that_cannot_be_written_is_a_disk_error() {
		let scratch = Scratch::new("disk");
		let server = Arc::new(FakeTransport::default());
		let item = item();
		server.on(Method::Get, CONTENT, |_| Ok(bytes(200, &[("etag", "\"v1\"")], b"0123456789")));
		// Something that is not a file where the part goes: opening it fails as a full disk would.
		std::fs::create_dir_all(part_path(&scratch.0, &item)).unwrap();
		let failed = downloader(&server).fetch(&scratch.0, &item, &Progress::default());
		assert!(matches!(failed, Err(DownloadError::Disk(_))), "{failed:?}");
	}

	/// Review of #618 at 7047f144, finding 2: a downloaded file is marked as from the internet, so Gatekeeper checks
	/// it, and a mark already there (one the person approved) is kept.
	#[test]
	fn downloads_are_quarantined() {
		let value = quarantine_value(SystemTime::UNIX_EPOCH + Duration::from_secs(0x6000_0000));
		assert_eq!(value, "0081;60000000;Kite;");
		#[cfg(target_os = "macos")]
		{
			use std::os::unix::ffi::OsStrExt;
			let read = |path: &Path| -> Option<String> {
				let path = std::ffi::CString::new(path.as_os_str().as_bytes()).unwrap();
				let mut buffer = [0u8; 256];
				// SAFETY: the buffer is 256 writable bytes; the strings are NUL-terminated.
				let size = unsafe {
					libc::getxattr(
						path.as_ptr(),
						c"com.apple.quarantine".as_ptr(),
						buffer.as_mut_ptr().cast(),
						buffer.len(),
						0,
						libc::XATTR_NOFOLLOW,
					)
				};
				(size >= 0).then(|| String::from_utf8_lossy(&buffer[..size as usize]).into_owned())
			};
			let scratch = Scratch::new("quarantine");
			let server = Arc::new(FakeTransport::default());
			server.on(Method::Get, CONTENT, |_| Ok(bytes(200, &[("etag", "\"v1\"")], b"0123456789")));
			let done = downloader(&server).fetch(&scratch.0, &item(), &Progress::default()).unwrap();
			let mark = read(&done.path).expect("marked");
			assert!(mark.starts_with("0081;") && mark.ends_with(";Kite;"), "{mark}");
			let approved = scratch.0.join("approved");
			std::fs::write(&approved, b"x").unwrap();
			quarantine(&approved).unwrap();
			let path = std::ffi::CString::new(approved.as_os_str().as_bytes()).unwrap();
			let value = b"00c1;60000000;Kite;";
			// SAFETY: the value is its length in readable bytes; the strings are NUL-terminated.
			let set = unsafe {
				libc::setxattr(
					path.as_ptr(),
					c"com.apple.quarantine".as_ptr(),
					value.as_ptr().cast(),
					value.len(),
					0,
					libc::XATTR_NOFOLLOW,
				)
			};
			assert_eq!(set, 0);
			quarantine(&approved).unwrap();
			assert_eq!(read(&approved).as_deref(), Some("00c1;60000000;Kite;"), "an approval stays");
		}
	}

	#[test]
	fn parts_of_stopped_downloads_stay_within_bounds() {
		let scratch = Scratch::new("parts");
		let item = item();
		let keep = part_path(&scratch.0, &item);
		std::fs::create_dir_all(keep.parent().unwrap()).unwrap();
		std::fs::write(&keep, b"mine").unwrap();
		let write = |folder: &str, name: &str| {
			let path = scratch.0.join(folder).join(name);
			std::fs::create_dir_all(path.parent().unwrap()).unwrap();
			std::fs::write(&path, b"x").unwrap();
			path
		};
		let other = write("f2", ".0011223344556677.part");
		let finished = write("f3", "Done.pdf");
		let now = SystemTime::now();
		sweep_parts(&scratch.0, &keep, now);
		assert!(keep.exists() && other.exists() && finished.exists(), "young parts within the limit stay");
		sweep_parts(&scratch.0, &keep, now + PART_MAX_AGE + Duration::from_secs(60));
		assert!(!other.exists(), "an old part goes");
		assert!(!scratch.0.join("f2").exists(), "with its empty folder");
		assert!(keep.exists(), "the download's own part stays");
		assert!(finished.exists(), "finished files are the cache's to keep");
	}

	#[test]
	fn one_download_writes_a_part_and_sign_out_stops_them() {
		let scratch = Scratch::new("flights");
		let part = scratch.0.join("f9").join(".part");
		let progress = Progress::default();
		let first = board(&part, &progress).unwrap();
		// A second download of the same part waits for the first to end.
		let (waiting, done) = std::sync::mpsc::channel();
		let waiter = {
			let part = part.clone();
			std::thread::spawn(move || {
				let second = board(&part, &Progress::default()).map(|_| ());
				waiting.send(second.is_ok()).unwrap();
			})
		};
		assert!(done.recv_timeout(Duration::from_millis(300)).is_err(), "still waiting");
		// Sign-out: the running download is told to stop, and the folder waits for it.
		let stopper = {
			let cache = scratch.0.clone();
			std::thread::spawn(move || stop_downloads(&cache, Duration::from_secs(5)))
		};
		while !first.stop.load(Ordering::Relaxed) {
			std::thread::sleep(Duration::from_millis(5));
		}
		drop(first);
		assert!(stopper.join().unwrap(), "every download ended");
		assert!(!done.recv_timeout(Duration::from_secs(5)).unwrap(), "no new download while the folder is closed");
		waiter.join().unwrap();
		reopen_downloads(&scratch.0);
		assert!(board(&part, &Progress::default()).is_ok(), "open again");
	}
}
