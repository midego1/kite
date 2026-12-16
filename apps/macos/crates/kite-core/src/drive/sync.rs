//! Drive's sync task (PLAN.md 7.3), run by the account's engine like every module's ([`DomainSync`]). Drive is not
//! mirrored: the task keeps what the view showed and revalidates the place on screen.
//!
//! - **Revalidating.** The first page is asked for with `If-None-Match` and the weak ETag the cache holds for it
//!   (B10). A 304 costs the server no listing, and stands for the whole place: the tag covers the person's Drive
//!   revision, which every change they could see raises, so later pages are unchanged too. A 200 fetches the place
//!   again, 500 rows a page, one page a step so mail never waits behind a large folder.
//! - **Writing.** A place fetched for the first time is written page by page, so its first rows show at once; a
//!   place fetched again is written whole once its last page is in, so the view never shows half of it.
//! - **When.** At once when a place is opened, when the realtime socket says Drive changed (`module_changed`), on a
//!   sync asked for (waking, the network back, ⌘R); otherwise every 60 s while Drive is on screen and no socket is
//!   open. Nothing while it is off screen: a place is revalidated when it is opened again.
//! - **A folder that is gone** (404: deleted, or no longer shared) is forgotten here and the engine is not told (a 404
//!   for a view would make it read the session again, which is right when the module was turned off).
//! - **Search.** The view searches the cache itself; the task asks the server for the person's own files that match
//!   (`q=`, as the web does) and keeps them as the place `search`, so the next local search finds them too.
//! - **Downloaded files** are recorded here (the view downloads them, `drive::download`): the cache keeps the most
//!   recently opened within [`CACHE_LIMIT`] bytes and deletes the rest from disk. Folders are kept the same way:
//!   the [`FOLDERS_KEPT`] checked last.
//! - **Gone from this sign-in.** When the session stops offering Drive (`drive:read` taken back, the module turned
//!   off) or the server refuses the scope, the engine has the task forget it: the downloads into the account's Drive
//!   cache are stopped, the folder is deleted and Drive's tables are emptied, so nothing of it stays readable here.
//!
//! The view tells it what it needs with commands ([`open`], [`visible`], [`search`], [`cached`], [`opened`]); it
//! answers with `SyncEvent::DomainChanged("drive")` after every write.

use std::collections::VecDeque;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use super::store::{self, CachedFile, PlaceHead};
use super::{CAPABILITY, Crumb, Item, NAME, Place, SCOPE_PREFIX, Usage, parse_crumbs};
use crate::http::HttpError;
use crate::jmap::{JmapClient, JmapError};
use crate::sync::{DomainContext, DomainSync, Outcome, SyncError, SyncEvent};

/// Rows a page (the most the server gives an app, B10).
pub const PAGE_SIZE: usize = 500;
/// Rows the server's half of a search lists.
pub const SEARCH_SIZE: usize = 100;
/// Seconds between checks while Drive is on screen without a socket.
pub const VISIBLE_INTERVAL: i64 = 60;
/// A check this little early still counts as on time.
const SLACK: i64 = 5;
/// The downloaded files kept, in bytes (PLAN.md 7.3: 2 GB).
pub const CACHE_LIMIT: i64 = 2_000_000_000;
/// The most pages a place is fetched in (100,000 rows): a longer folder is shown as far as that.
const MAX_PAGES: usize = 200;
/// The folders kept in the cache, checked last first; older ones are fetched again when opened.
pub const FOLDERS_KEPT: usize = 100;
/// How long forgetting Drive waits for its downloads to stop (each stops at its next write).
const DOWNLOADS_STOP: std::time::Duration = std::time::Duration::from_secs(5);

/// The view shows `place` now: check it.
pub fn open(place: &Place) -> Value {
	json!({ "open": place.key() })
}

/// Drive is on screen (true) or not.
pub fn visible(on: bool) -> Value {
	json!({ "visible": on })
}

/// Check the place on screen now.
pub fn refresh() -> Value {
	json!({ "refresh": true })
}

/// Ask the server for the person's files whose name holds `text` (empty: forget the last search).
pub fn search(text: &str) -> Value {
	json!({ "search": text })
}

/// A file was downloaded to `path`.
pub fn cached(item_id: &str, etag: &str, path: &Path, bytes: i64) -> Value {
	json!({ "cached": { "item": item_id, "etag": etag, "path": path.to_string_lossy(), "bytes": bytes } })
}

/// A downloaded file was opened again.
pub fn opened(item_id: &str) -> Value {
	json!({ "opened": item_id })
}

/// A downloaded file is no longer on disk.
pub fn forget(item_id: &str) -> Value {
	json!({ "forget": item_id })
}

/// Whether the server offers Drive to this token (B8: its app capability names it).
pub fn offered(client: &JmapClient) -> bool {
	client.session.capabilities.iter().any(|capability| capability == CAPABILITY)
}

/// A place being fetched page by page.
struct Fetch {
	place: Place,
	/// The tag of its first page.
	etag: Option<String>,
	/// Written page by page (a first fetch), or whole at the end.
	progressive: bool,
	cursor: String,
	path: Vec<Crumb>,
	role: String,
	/// Pages held until the last is in (not progressive).
	items: Vec<Item>,
	/// Rows written or held so far.
	position: usize,
	pages: usize,
	/// The place was asked for again while its pages came in (a change announced meanwhile): it is checked once
	/// more when they are all in, so a change on a page already read is not missed.
	again: bool,
}

/// The task.
#[derive(Default)]
pub struct DriveSync {
	/// The account's Drive cache folder ([`crate::paths::drive_cache`]): downloads are deleted only inside it.
	cache: Option<PathBuf>,
	/// Forgotten (the module left this sign-in) and not offered again since: a download that finishes meanwhile is
	/// deleted, not recorded.
	forgotten: bool,
	/// The place the view shows.
	place: Option<Place>,
	/// Drive is on screen.
	shown: bool,
	/// The realtime socket is open, so a change is announced.
	live: bool,
	/// Places to check, first first.
	wanted: VecDeque<Place>,
	fetch: Option<Fetch>,
	/// The server's half of a search to ask for (Some("") forgets the last one).
	search: Option<String>,
	/// When the place on screen was last checked (Unix seconds).
	checked_at: Option<i64>,
}

impl DomainSync for DriveSync {
	fn name(&self) -> &'static str {
		NAME
	}

	fn scope_prefix(&self) -> &'static str {
		SCOPE_PREFIX
	}

	fn available(&self, client: &JmapClient) -> bool {
		offered(client)
	}

	fn forget(&mut self, context: &mut DomainContext<'_>) -> Outcome<()> {
		if let Some(cache) = self.cache.clone() {
			// Downloads write there off the engine's thread: stopped first, and kept out until the folder is gone.
			if !super::download::stop_downloads(&cache, DOWNLOADS_STOP) {
				eprintln!("kite-drive: a download did not stop in time; its file is deleted when it ends");
			}
			match std::fs::remove_dir_all(&cache) {
				Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
					eprintln!("kite-drive: deleting the downloaded files failed: {error}");
				}
				_ => {}
			}
			super::download::reopen_downloads(&cache);
		}
		let transaction = context.db.unchecked_transaction()?;
		store::clear(&transaction)?;
		transaction.commit()?;
		*self = DriveSync {
			cache: self.cache.take(),
			forgotten: true,
			shown: self.shown,
			live: self.live,
			..DriveSync::default()
		};
		(context.notify)(SyncEvent::DomainChanged(NAME));
		Ok(())
	}

	fn handle(&mut self, command: Value, context: &mut DomainContext<'_>) -> Outcome<()> {
		if let Some(place) = command["open"].as_str().and_then(Place::parse) {
			// What was asked for the place left behind waits no longer: a listing it leaves cut short is fetched
			// again from its first page when it is opened again.
			if self.fetch.as_ref().is_some_and(|fetch| fetch.place != place) {
				self.fetch = None;
			}
			self.wanted.retain(|wanted| *wanted == place);
			self.place = Some(place.clone());
			self.want(place);
		}
		if let Some(on) = command["visible"].as_bool() {
			if on
				&& !self.shown
				&& let Some(place) = self.place.clone()
			{
				self.want(place);
			}
			if !on {
				// Hidden: nothing is fetched for a screen nobody sees; showing it again checks the place.
				self.fetch = None;
				self.wanted.clear();
			}
			self.shown = on;
		}
		if command["refresh"] == json!(true)
			&& let Some(place) = self.place.clone()
		{
			self.want(place);
		}
		if let Some(live) = command["live"].as_bool() {
			// A socket that just opened says nothing of what changed before it did (the first one too): the
			// place on screen is checked once, after which its announcements take over from the timed checks.
			if live
				&& !self.live
				&& self.shown
				&& let Some(place) = self.place.clone()
			{
				self.want(place);
			}
			self.live = live;
		}
		if let Some(text) = command["search"].as_str() {
			self.search = Some(text.trim().to_string());
		}
		if let Some(item) = command["opened"].as_str() {
			store::touch_file(context.db, item, context.now)?;
		}
		if let Some(item) = command["forget"].as_str() {
			store::forget_file(context.db, item)?;
			(context.notify)(SyncEvent::DomainChanged(NAME));
		}
		let cached = &command["cached"];
		if let (Some(item), Some(etag), Some(path), Some(bytes)) =
			(cached["item"].as_str(), cached["etag"].as_str(), cached["path"].as_str(), cached["bytes"].as_i64())
		{
			if self.forgotten {
				// It finished after Drive was forgotten: it goes too.
				remove_cached(self.cache.as_deref(), Path::new(path));
				return Ok(());
			}
			let file = CachedFile {
				item_id: item.to_string(),
				etag: etag.to_string(),
				path: PathBuf::from(path),
				bytes,
				opened_at: context.now,
			};
			let transaction = context.db.unchecked_transaction()?;
			store::record_file(&transaction, &file, CACHE_LIMIT)?;
			transaction.commit()?;
			self.delete_let_go(context)?;
			(context.notify)(SyncEvent::DomainChanged(NAME));
		}
		Ok(())
	}

	fn step(&mut self, context: &mut DomainContext<'_>) -> Outcome<bool> {
		if context.due {
			// Deletions from disk that failed before (no network needed).
			self.delete_let_go(context)?;
		}
		let Some(client) = context.client else { return Ok(false) };
		if !offered(client) {
			return Ok(false);
		}
		self.forgotten = false;
		// Work that fails for a while (the network, a 5xx, a 429) is put back for the engine's next try, after its
		// back-off; a listing cut short starts over at its first page.
		if let Some(place) = self.fetch.as_ref().map(|fetch| fetch.place.clone()) {
			let paged = self.next_page(client, context);
			self.again_after(&paged, place);
			paged?;
			return Ok(true);
		}
		if let Some(text) = self.search.take() {
			let searched = self.server_search(client, context, &text);
			if passing(&searched) {
				// A newer search typed meanwhile replaces this one.
				self.search.get_or_insert(text);
			}
			searched?;
			return Ok(true);
		}
		if let Some(place) = self.wanted.pop_front() {
			if self.place.as_ref() == Some(&place) {
				self.checked_at = Some(context.now);
			}
			let checked = self.revalidate(client, context, place.clone());
			self.again_after(&checked, place);
			checked?;
			return Ok(true);
		}
		let on_time = self.checked_at.is_none_or(|at| context.now - at >= VISIBLE_INTERVAL - SLACK);
		if self.shown
			&& !self.live
			&& context.due
			&& on_time
			&& let Some(place) = self.place.clone()
		{
			self.checked_at = Some(context.now);
			let checked = self.revalidate(client, context, place.clone());
			self.again_after(&checked, place);
			checked?;
			return Ok(true);
		}
		Ok(false)
	}
}

/// Deletes a downloaded file the cache let go of: only a file inside `cache`, the account's Drive cache folder (a
/// path that leaves it with `..` is not). True when it is off the disk (or was never one of the cache's to delete).
fn remove_cached(cache: Option<&Path>, path: &Path) -> bool {
	let in_cache = cache.is_some_and(|cache| {
		path.starts_with(cache) && !path.components().any(|part| part == std::path::Component::ParentDir)
	});
	if !in_cache {
		return true;
	}
	match std::fs::remove_file(path) {
		Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
			eprintln!("kite-drive: deleting a file the cache let go of failed, tried again later: {error}");
			return false;
		}
		_ => {}
	}
	if let Some(folder) = path.parent() {
		// The item's own folder, when it is left empty.
		let _ = std::fs::remove_dir(folder);
	}
	true
}

/// Whether a step failed for a while only (the network, a 5xx, a 429), so its work is worth another try.
fn passing<T>(outcome: &Outcome<T>) -> bool {
	matches!(outcome, Err(SyncError::Jmap(error)) if error.is_transient())
}

fn unreadable(what: &str) -> SyncError {
	SyncError::Jmap(JmapError::Http(HttpError::Body(format!("Drive answered without {what}"))))
}

/// One page of a listing as the server sends it.
struct Page {
	items: Vec<Item>,
	next: Option<String>,
	path: Vec<Crumb>,
	role: String,
	usage: Option<Usage>,
}

fn page_of(answer: &Value) -> Outcome<Page> {
	let rows = answer["items"].as_array().ok_or_else(|| unreadable("items"))?;
	Ok(Page {
		items: rows.iter().filter_map(Item::from_server).collect(),
		next: answer["nextCursor"].as_str().filter(|cursor| !cursor.is_empty()).map(str::to_string),
		path: parse_crumbs(&answer["path"]),
		role: answer["role"].as_str().unwrap_or("view").to_string(),
		usage: Usage::parse(&answer["usage"]),
	})
}

impl DriveSync {
	/// The task for an account whose Drive cache folder is `cache` (None: no folder, so nothing is deleted from disk).
	pub fn new(cache: Option<PathBuf>) -> DriveSync {
		DriveSync { cache, ..DriveSync::default() }
	}

	/// Deletes the downloaded files the cache let go of ([`store::files_to_delete`]); one that cannot be deleted now
	/// stays listed for the next try.
	fn delete_let_go(&self, context: &DomainContext<'_>) -> Outcome<()> {
		for path in store::files_to_delete(context.db)? {
			if remove_cached(self.cache.as_deref(), &path) {
				store::file_deleted(context.db, &path)?;
			}
		}
		Ok(())
	}

	fn want(&mut self, place: Place) {
		if let Some(fetch) = self.fetch.as_mut().filter(|fetch| fetch.place == place) {
			fetch.again = true;
			return;
		}
		self.wanted.retain(|wanted| *wanted != place);
		self.wanted.push_back(place);
	}

	/// Puts `place` back first in line when checking it failed for a while (see [`passing`]).
	fn again_after(&mut self, outcome: &Outcome<()>, place: Place) {
		if passing(outcome) {
			self.fetch = None;
			if !self.wanted.contains(&place) {
				self.wanted.push_front(place);
			}
		}
	}

	/// Asks for a place's first page with the tag held; a 304 is the end of it.
	fn revalidate(&mut self, client: &JmapClient, context: &DomainContext<'_>, place: Place) -> Outcome<()> {
		let held = store::listing_head(context.db, &place)?;
		// Only a place held whole is revalidated; one cut short is fetched again.
		let etag = held.as_ref().filter(|(_, complete)| *complete).and_then(|(etag, _)| etag.clone());
		let response = match client.revalidate(&place.query(None, PAGE_SIZE, None), etag.as_deref()) {
			Ok(response) => response,
			Err(JmapError::Status(404, _)) if matches!(place, Place::Folder(_)) => {
				store::remove_place(context.db, &place)?;
				(context.notify)(SyncEvent::DomainChanged(NAME));
				return Ok(());
			}
			Err(error) => return Err(error.into()),
		};
		if response.status == 304 {
			store::touch_place(context.db, &place, context.now)?;
			return Ok(());
		}
		let tag = response.header("etag").map(str::to_string);
		let page = page_of(&response.json().map_err(JmapError::Http)?)?;
		if let Some(usage) = page.usage {
			store::save_usage(context.db, usage)?;
		}
		let progressive = !held.is_some_and(|(_, complete)| complete);
		let mut fetch = Fetch {
			place,
			etag: tag,
			progressive,
			cursor: String::new(),
			path: page.path,
			role: page.role,
			items: Vec::new(),
			position: 0,
			pages: 1,
			again: false,
		};
		match page.next {
			None => {
				self.write(context, &fetch, 0, &page.items, true)?;
			}
			Some(cursor) => {
				fetch.cursor = cursor;
				if progressive {
					self.write(context, &fetch, 0, &page.items, false)?;
				} else {
					fetch.items = page.items.clone();
				}
				fetch.position = page.items.len();
				self.fetch = Some(fetch);
			}
		}
		Ok(())
	}

	/// The next page of the place being fetched.
	fn next_page(&mut self, client: &JmapClient, context: &DomainContext<'_>) -> Outcome<()> {
		let Some(mut fetch) = self.fetch.take() else { return Ok(()) };
		let path = fetch.place.query(Some(&fetch.cursor), PAGE_SIZE, None);
		let answer = match client.revalidate(&path, None) {
			Ok(response) => response.json().map_err(JmapError::Http)?,
			Err(JmapError::Status(404, _)) if matches!(fetch.place, Place::Folder(_)) => {
				store::remove_place(context.db, &fetch.place)?;
				(context.notify)(SyncEvent::DomainChanged(NAME));
				return Ok(());
			}
			// The fetch starts over at the next check.
			Err(error) => return Err(error.into()),
		};
		let page = page_of(&answer)?;
		fetch.pages += 1;
		let last = page.next.is_none() || fetch.pages >= MAX_PAGES;
		if fetch.progressive {
			self.write(context, &fetch, fetch.position, &page.items, last)?;
		} else {
			fetch.items.extend(page.items.iter().cloned());
			if last {
				let items = std::mem::take(&mut fetch.items);
				self.write(context, &fetch, 0, &items, true)?;
			}
		}
		fetch.position += page.items.len();
		match page.next {
			Some(cursor) if !last => {
				fetch.cursor = cursor;
				self.fetch = Some(fetch);
			}
			_ if fetch.again => self.want(fetch.place),
			_ => {}
		}
		Ok(())
	}

	fn write(
		&self,
		context: &DomainContext<'_>,
		fetch: &Fetch,
		position: usize,
		items: &[Item],
		complete: bool,
	) -> Outcome<()> {
		let head =
			PlaceHead { etag: fetch.etag.as_deref(), now: context.now, complete, path: &fetch.path, role: &fetch.role };
		let transaction = context.db.unchecked_transaction()?;
		store::write_place(&transaction, &fetch.place, &head, position, items)?;
		if position == 0 {
			store::evict_folders(&transaction, &fetch.place, FOLDERS_KEPT)?;
		}
		transaction.commit()?;
		(context.notify)(SyncEvent::DomainChanged(NAME));
		Ok(())
	}

	/// The server's half of a search: the first page of the person's own files that match, kept as `search`.
	fn server_search(&mut self, client: &JmapClient, context: &DomainContext<'_>, text: &str) -> Outcome<()> {
		if text.is_empty() {
			store::remove_place(context.db, &Place::Search)?;
			return Ok(());
		}
		let response = client.revalidate(&Place::Search.query(None, SEARCH_SIZE, Some(text)), None)?;
		let page = page_of(&response.json().map_err(JmapError::Http)?)?;
		let head = PlaceHead { etag: None, now: context.now, complete: true, path: &[], role: "owner" };
		let transaction = context.db.unchecked_transaction()?;
		store::write_place(&transaction, &Place::Search, &head, 0, &page.items)?;
		transaction.commit()?;
		(context.notify)(SyncEvent::DomainChanged(NAME));
		Ok(())
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	/// Review of #618 at 7047f144, finding 3: only files inside the account's Drive cache are deleted, not any
	/// path with a folder named `drive` in it, nor one that leaves the cache with `..`.
	#[test]
	fn only_files_in_the_cache_are_deleted() {
		let scratch = crate::drive::testing::Scratch::new("remove-cached");
		let cache = scratch.0.join("caches").join("drive");
		let write = |path: &Path| {
			std::fs::create_dir_all(path.parent().unwrap()).unwrap();
			std::fs::write(path, b"x").unwrap();
		};
		let outside = scratch.0.join("Documents").join("drive").join("Keep.txt");
		let escaping = cache.join("..").join("Keep.txt");
		let inside = cache.join("f1").join("Old.txt");
		for path in [&outside, &escaping, &inside] {
			write(path);
		}
		assert!(remove_cached(Some(&cache), &outside), "not the cache's: dropped from the list, left on disk");
		assert!(remove_cached(Some(&cache), &escaping));
		assert!(remove_cached(None, &inside), "no cache folder known: nothing deleted");
		assert!(outside.exists() && escaping.exists() && inside.exists());
		assert!(remove_cached(Some(&cache), &inside));
		assert!(!inside.exists() && !cache.join("f1").exists(), "the file and its empty folder");
	}

	#[test]
	fn the_capability_is_the_one_the_session_lists() {
		assert_eq!(CAPABILITY, format!("{}#{NAME}", crate::jmap::KITE_APP));
	}
}
