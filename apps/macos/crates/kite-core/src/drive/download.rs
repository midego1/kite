//! A Drive file's bytes into the account's cache folder (PLAN.md 7.3), for Quick Look and "Open With".
//!
//! - **Where.** `<caches>/<account>/drive/<item>/<name>` ([`crate::paths::drive_cache`]): the file keeps its own
//!   name, so Quick Look and the default app know what it is. It is written beside it as a hidden `.part` file first
//!   and renamed once complete, so a half file is never opened.
//! - **Resumed.** A `.part` of the same version (its name carries a digest of the file's ETag) goes on from where it
//!   stopped with `Range` and `If-Range`; a 200 instead of a 206 (the file changed) starts it over.
//! - **Redirected.** For a large file Kite answers a fresh download with a 302 to a presigned URL on the store. That
//!   one is followed *without* the token: the store is another host.
//! - **Recorded.** The caller tells the sync task ([`super::sync::cached`]), which keeps the cache within its limit.
//!
//! Blocking: run it off the UI thread. A download is cancelled through its flag; its `.part` stays for next time.

use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

use sha2::{Digest, Sha256};

use super::Item;
use crate::account::{AuthError, Credentials};
use crate::http::{HttpError, Request, Response, Transport};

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

/// A file name that stays one name in one folder: no slashes, no NUL, not hidden, at most 200 bytes.
pub fn safe_name(name: &str) -> String {
	let cleaned: String =
		name.chars().map(|c| if matches!(c, '/' | '\\' | '\0' | ':') || c.is_control() { '_' } else { c }).collect();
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

/// Counts what is written and stops when the download is cancelled.
struct Sink<'a> {
	file: File,
	progress: &'a Progress,
}

impl Write for Sink<'_> {
	fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
		if self.progress.cancel.load(Ordering::Relaxed) {
			return Err(std::io::Error::other("cancelled"));
		}
		let written = self.file.write(bytes)?;
		self.progress.received.fetch_add(written as u64, Ordering::Relaxed);
		Ok(written)
	}

	fn flush(&mut self) -> std::io::Result<()> {
		self.file.flush()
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
		let folder = target.parent().unwrap_or(cache).to_path_buf();
		std::fs::create_dir_all(&folder).map_err(DownloadError::Disk)?;
		let mut restarted = false;
		loop {
			let offset = std::fs::metadata(&part).map(|meta| meta.len()).unwrap_or(0);
			progress.received.store(offset, Ordering::Relaxed);
			let file = OpenOptions::new().create(true).append(true).open(&part).map_err(DownloadError::Disk)?;
			let mut sink = Sink { file, progress };
			let etag = item.etag();
			let build = |token: &str| {
				let request = Request::get(self.content_url(item)).bearer(token).header("Accept-Encoding", "identity");
				if offset > 0 {
					request.header("Range", format!("bytes={offset}-")).header("If-Range", etag.clone())
				} else {
					request
				}
			};
			let response = self.authorized(&build, &mut sink).map_err(|error| self.failed(error, progress))?;
			let response = match response.status {
				302 | 303 | 307 => {
					let location = response.header("location").unwrap_or_default().to_string();
					// Only a fresh download is redirected: start the part over.
					drop(sink);
					let file = File::create(&part).map_err(DownloadError::Disk)?;
					let mut sink = Sink { file, progress };
					progress.received.store(0, Ordering::Relaxed);
					self.presigned(&location, &mut sink).map_err(|error| self.failed(error, progress))?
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
				200 => {
					if offset > 0 {
						// The whole file came (it changed, or the server ignored the range): only what was just
						// written counts. Write it again from the start.
						let _ = std::fs::remove_file(&part);
						if restarted {
							return Err(DownloadError::Status(200));
						}
						restarted = true;
						continue;
					}
				}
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
			let bytes = std::fs::metadata(&part).map_err(DownloadError::Disk)?.len() as i64;
			let tag = response.header("etag").map(str::to_string).unwrap_or(etag);
			std::fs::rename(&part, &target).map_err(DownloadError::Disk)?;
			return Ok(Downloaded { path: target, etag: tag, bytes });
		}
	}

	fn failed(&self, error: DownloadError, progress: &Progress) -> DownloadError {
		if progress.cancel.load(Ordering::Relaxed) { DownloadError::Cancelled } else { error }
	}

	/// A request with the account's token; a 401 refreshes it once.
	fn authorized(&self, build: &dyn Fn(&str) -> Request, sink: &mut dyn Write) -> Result<Response, DownloadError> {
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
	fn presigned(&self, location: &str, sink: &mut dyn Write) -> Result<Response, DownloadError> {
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
	fn a_changed_file_starts_over_and_a_presigned_url_gets_no_token() {
		let scratch = Scratch::new("redirect");
		let server = Arc::new(FakeTransport::default());
		let item = item();
		std::fs::create_dir_all(scratch.0.join("f1")).unwrap();
		std::fs::write(part_path(&scratch.0, &item), b"old").unwrap();
		server.on(Method::Get, CONTENT, |request| {
			if request.headers.iter().any(|(name, _)| name == "Range") {
				// If-Range did not match: the whole file.
				Ok(bytes(200, &[("etag", "\"new\"")], b"something"))
			} else {
				Ok(bytes(302, &[("location", "https://store.example/obj?sig=1")], b""))
			}
		});
		server.on(Method::Get, "https://store.example/obj", |request| {
			assert!(!request.headers.iter().any(|(name, _)| name == "Authorization"), "no token to the store");
			Ok(bytes(200, &[], b"0123456789"))
		});
		let done = downloader(&server).fetch(&scratch.0, &item, &Progress::default()).unwrap();
		assert_eq!(std::fs::read(&done.path).unwrap(), b"0123456789");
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
}
