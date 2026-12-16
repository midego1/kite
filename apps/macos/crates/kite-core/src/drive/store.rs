//! Drive's tables (migration 6): what the sync task writes from the lists, and what the view reads. The sync task
//! writes on the account's cache connection; the view reads on its own read-only connection.

use std::path::{Path, PathBuf};

use rusqlite::{Connection, OptionalExtension, Row, params};

use super::{Crumb, Item, Kind, Place, Usage};

/// The `sync_state` row the usage is kept in.
const USAGE_ROW: &str = "drive";
/// The most items a local search lists.
pub const SEARCH_MAX: usize = 200;

/// A place as the cache holds it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Listing {
	/// The weak ETag of its first page, None when the server sent none.
	pub etag: Option<String>,
	/// Unix seconds.
	pub fetched_at: i64,
	/// Every page is in (a first fetch writes page by page).
	pub complete: bool,
	/// A folder's breadcrumb, from the top the viewer may see down to the folder itself.
	pub path: Vec<Crumb>,
	/// The viewer's role in it.
	pub role: String,
	/// In the server's order (newest first).
	pub items: Vec<Item>,
}

/// A downloaded file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CachedFile {
	pub item_id: String,
	pub etag: String,
	pub path: PathBuf,
	pub bytes: i64,
	/// Unix seconds.
	pub opened_at: i64,
}

const ITEM_COLUMNS: &str = "drive_item.id, kind, name, name_folded, size, content_type, parent_id, owner_id, owner_name, \
	role, shared, trashed_at, updated_at";

fn item_of(row: &Row<'_>) -> rusqlite::Result<Item> {
	let kind: String = row.get(1)?;
	Ok(Item {
		id: row.get(0)?,
		kind: if kind == "folder" { Kind::Folder } else { Kind::File },
		name: row.get(2)?,
		name_folded: row.get(3)?,
		size: row.get(4)?,
		content_type: row.get(5)?,
		parent_id: row.get(6)?,
		owner_id: row.get(7)?,
		owner_name: row.get(8)?,
		role: row.get(9)?,
		shared: row.get::<_, i64>(10)? != 0,
		trashed_at: row.get(11)?,
		updated_at: row.get(12)?,
	})
}

/// A place, None when it was never fetched.
pub fn listing(db: &Connection, place: &Place) -> rusqlite::Result<Option<Listing>> {
	let key = place.key();
	let head = db
		.query_row(
			"SELECT etag, fetched_at, complete, path, role FROM drive_listing WHERE place = ?1",
			params![key],
			|row| {
				Ok((
					row.get::<_, Option<String>>(0)?,
					row.get::<_, i64>(1)?,
					row.get::<_, i64>(2)? != 0,
					row.get::<_, String>(3)?,
					row.get::<_, String>(4)?,
				))
			},
		)
		.optional()?;
	let Some((etag, fetched_at, complete, path, role)) = head else { return Ok(None) };
	let mut statement = db.prepare_cached(&format!(
		"SELECT {ITEM_COLUMNS} FROM drive_entry JOIN drive_item ON drive_item.id = drive_entry.item_id
		 WHERE drive_entry.place = ?1 ORDER BY drive_entry.position"
	))?;
	let items = statement.query_map(params![key], item_of)?.collect::<rusqlite::Result<Vec<Item>>>()?;
	Ok(Some(Listing { etag, fetched_at, complete, path: serde_json::from_str(&path).unwrap_or_default(), role, items }))
}

/// The head of a place without its items (what the sync task revalidates with).
pub fn listing_head(db: &Connection, place: &Place) -> rusqlite::Result<Option<(Option<String>, bool)>> {
	db.query_row("SELECT etag, complete FROM drive_listing WHERE place = ?1", params![place.key()], |row| {
		Ok((row.get(0)?, row.get::<_, i64>(1)? != 0))
	})
	.optional()
}

fn upsert_items(db: &Connection, items: &[Item]) -> rusqlite::Result<()> {
	let mut write = db.prepare_cached(
		"INSERT INTO drive_item (id, kind, name, name_folded, size, content_type, parent_id, owner_id, owner_name, role,
		   shared, trashed_at, updated_at)
		 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
		 ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, name = excluded.name, name_folded = excluded.name_folded,
		   size = excluded.size, content_type = excluded.content_type, parent_id = excluded.parent_id,
		   owner_id = excluded.owner_id, owner_name = excluded.owner_name, role = excluded.role,
		   shared = excluded.shared, trashed_at = excluded.trashed_at, updated_at = excluded.updated_at",
	)?;
	for item in items {
		write.execute(params![
			item.id,
			if item.is_folder() { "folder" } else { "file" },
			item.name,
			item.name_folded,
			item.size,
			item.content_type,
			item.parent_id,
			item.owner_id,
			item.owner_name,
			item.role,
			item.shared as i64,
			item.trashed_at,
			item.updated_at,
		])?;
	}
	Ok(())
}

/// What one write of a place says about it.
pub struct PlaceHead<'a> {
	pub etag: Option<&'a str>,
	pub now: i64,
	pub complete: bool,
	pub path: &'a [Crumb],
	pub role: &'a str,
}

/// Writes a place: its head and the items from `position` on (the earlier pages stay; a first page, `position` 0,
/// replaces whatever the place listed). Items no place lists any more are removed. Call it inside a transaction.
pub fn write_place(
	db: &Connection,
	place: &Place,
	head: &PlaceHead<'_>,
	position: usize,
	items: &[Item],
) -> rusqlite::Result<()> {
	let key = place.key();
	db.execute(
		"INSERT INTO drive_listing (place, etag, fetched_at, complete, path, role) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
		 ON CONFLICT(place) DO UPDATE SET etag = excluded.etag, fetched_at = excluded.fetched_at,
		   complete = excluded.complete, path = excluded.path, role = excluded.role",
		params![
			key,
			head.etag,
			head.now,
			head.complete as i64,
			serde_json::to_string(head.path).unwrap_or_else(|_| "[]".into()),
			head.role
		],
	)?;
	if position == 0 {
		db.execute("DELETE FROM drive_entry WHERE place = ?1", params![key])?;
	}
	upsert_items(db, items)?;
	let mut entry = db.prepare_cached(
		"INSERT INTO drive_entry (place, item_id, position) VALUES (?1, ?2, ?3)
		 ON CONFLICT(place, item_id) DO UPDATE SET position = excluded.position",
	)?;
	for (offset, item) in items.iter().enumerate() {
		entry.execute(params![key, item.id, (position + offset) as i64])?;
	}
	if position == 0 || head.complete {
		remove_orphans(db)?;
	}
	Ok(())
}

/// Marks a place as checked now (a 304).
pub fn touch_place(db: &Connection, place: &Place, now: i64) -> rusqlite::Result<()> {
	db.execute("UPDATE drive_listing SET fetched_at = ?2 WHERE place = ?1", params![place.key(), now])?;
	Ok(())
}

/// Forgets a place (a folder that is gone or no longer shared).
pub fn remove_place(db: &Connection, place: &Place) -> rusqlite::Result<()> {
	db.execute("DELETE FROM drive_listing WHERE place = ?1", params![place.key()])?;
	remove_orphans(db)
}

/// Forgets everything Drive keeps in the database: the places, their items, the usage and the downloaded files'
/// rows (also those still to be deleted). For a module gone from this sign-in (its scope refused, or the session no
/// longer offers it): what it held must not stay readable on this Mac. The files themselves are the caller's to
/// delete (the sync task deletes the whole cache folder). Call it inside a transaction.
pub fn clear(db: &Connection) -> rusqlite::Result<()> {
	db.execute_batch(
		"DELETE FROM drive_entry; DELETE FROM drive_listing; DELETE FROM drive_item; DELETE FROM drive_file;
		 DELETE FROM drive_file_gone;",
	)?;
	// Uploads still to go are dropped too: they would go to a Drive this sign-in no longer has.
	super::upload::clear(db)?;
	db.execute("DELETE FROM sync_state WHERE name = ?1", params![USAGE_ROW])?;
	Ok(())
}

/// Forgets the folders checked longest ago beyond the newest `keep` (a 304 counts as a check), except `current`, and
/// the items no place lists any more: the cache keeps what the view showed lately, not every folder ever opened.
/// The four views and the search are never forgotten here.
pub fn evict_folders(db: &Connection, current: &Place, keep: usize) -> rusqlite::Result<()> {
	let evicted = db.execute(
		"DELETE FROM drive_listing WHERE place LIKE 'folder:%' AND place <> ?1 AND place NOT IN (
		   SELECT place FROM drive_listing WHERE place LIKE 'folder:%' AND place <> ?1
		   ORDER BY fetched_at DESC, place LIMIT ?2)",
		params![current.key(), keep as i64],
	)?;
	if evicted > 0 {
		db.execute("DELETE FROM drive_entry WHERE place NOT IN (SELECT place FROM drive_listing)", [])?;
		remove_orphans(db)?;
	}
	Ok(())
}

fn remove_orphans(db: &Connection) -> rusqlite::Result<()> {
	db.execute("DELETE FROM drive_item WHERE id NOT IN (SELECT item_id FROM drive_entry)", [])?;
	Ok(())
}

/// One item by id.
pub fn item(db: &Connection, id: &str) -> rusqlite::Result<Option<Item>> {
	db.query_row(&format!("SELECT {ITEM_COLUMNS} FROM drive_item WHERE id = ?1"), params![id], item_of).optional()
}

/// The items whose name holds `text` (lowercased), folders first and then by name: the local half of Drive's
/// search, over everything the cache holds (the server fills in from the person's own files).
pub fn search(db: &Connection, text: &str, limit: usize) -> rusqlite::Result<Vec<Item>> {
	let needle = text.trim().to_lowercase();
	if needle.is_empty() {
		return Ok(Vec::new());
	}
	let mut statement = db.prepare_cached(&format!(
		"SELECT {ITEM_COLUMNS} FROM drive_item WHERE instr(name_folded, ?1) > 0 AND trashed_at IS NULL
		 ORDER BY kind = 'folder' DESC, name_folded, id LIMIT ?2"
	))?;
	let items = statement.query_map(params![needle, limit as i64], item_of)?;
	items.collect()
}

/// How many items the cache holds.
pub fn count(db: &Connection) -> rusqlite::Result<i64> {
	db.query_row("SELECT count(*) FROM drive_item", [], |row| row.get(0))
}

pub fn usage(db: &Connection) -> rusqlite::Result<Option<Usage>> {
	let value: Option<String> = db
		.query_row("SELECT value FROM sync_state WHERE name = ?1", params![USAGE_ROW], |row| row.get(0))
		.optional()?;
	Ok(value.and_then(|value| serde_json::from_str(&value).ok()))
}

pub fn save_usage(db: &Connection, usage: Usage) -> rusqlite::Result<()> {
	db.execute(
		"INSERT INTO sync_state (name, value) VALUES (?1, ?2) ON CONFLICT(name) DO UPDATE SET value = excluded.value",
		params![USAGE_ROW, serde_json::to_string(&usage).unwrap_or_default()],
	)?;
	Ok(())
}

// MARK: Downloaded files

fn file_of(row: &Row<'_>) -> rusqlite::Result<CachedFile> {
	Ok(CachedFile {
		item_id: row.get(0)?,
		etag: row.get(1)?,
		path: PathBuf::from(row.get::<_, String>(2)?),
		bytes: row.get(3)?,
		opened_at: row.get(4)?,
	})
}

/// The downloaded copy of an item, whatever its tag.
pub fn cached_file(db: &Connection, item_id: &str) -> rusqlite::Result<Option<CachedFile>> {
	db.query_row(
		"SELECT item_id, etag, path, bytes, opened_at FROM drive_file WHERE item_id = ?1",
		params![item_id],
		file_of,
	)
	.optional()
}

/// The ids of the items with a downloaded copy that is still current (its tag is the item's).
pub fn current_files(db: &Connection, items: &[Item]) -> rusqlite::Result<std::collections::HashSet<String>> {
	let mut statement = db.prepare_cached("SELECT etag FROM drive_file WHERE item_id = ?1")?;
	let mut current = std::collections::HashSet::new();
	for item in items.iter().filter(|item| !item.is_folder()) {
		let etag: Option<String> = statement.query_row(params![item.id], |row| row.get(0)).optional()?;
		if etag.as_deref() == Some(item.etag().as_str()) {
			current.insert(item.id.clone());
		}
	}
	Ok(current)
}

/// Records a download, and returns the files that no longer fit in `limit` bytes, oldest opened first (deleted from
/// the table here; the caller deletes them from disk). The new file and any older copy of the same item are never
/// among them; an older copy at another path is returned too.
pub fn record_file(db: &Connection, file: &CachedFile, limit: i64) -> rusqlite::Result<Vec<PathBuf>> {
	let mut gone = Vec::new();
	// A file let go of earlier and downloaded again to the same place is not to be deleted any more.
	file_deleted(db, &file.path)?;
	if let Some(previous) = cached_file(db, &file.item_id)?
		&& previous.path != file.path
	{
		gone.push(previous.path);
	}
	// What goes here is deleted from disk by the caller, once this is committed (see `files_to_delete`).
	let note_gone = |gone: &[PathBuf]| -> rusqlite::Result<()> {
		for path in gone {
			db.execute(
				"INSERT INTO drive_file_gone (path) VALUES (?1) ON CONFLICT(path) DO NOTHING",
				params![path.to_string_lossy()],
			)?;
		}
		Ok(())
	};
	db.execute(
		"INSERT INTO drive_file (item_id, etag, path, bytes, opened_at) VALUES (?1, ?2, ?3, ?4, ?5)
		 ON CONFLICT(item_id) DO UPDATE SET etag = excluded.etag, path = excluded.path, bytes = excluded.bytes,
		   opened_at = excluded.opened_at",
		params![file.item_id, file.etag, file.path.to_string_lossy(), file.bytes, file.opened_at],
	)?;
	let total: i64 = db.query_row("SELECT coalesce(sum(bytes), 0) FROM drive_file", [], |row| row.get(0))?;
	if total <= limit {
		note_gone(&gone)?;
		return Ok(gone);
	}
	let oldest: Vec<CachedFile> = {
		let mut statement = db.prepare(
			"SELECT item_id, etag, path, bytes, opened_at FROM drive_file WHERE item_id <> ?1 ORDER BY opened_at, item_id",
		)?;
		statement.query_map(params![file.item_id], file_of)?.collect::<rusqlite::Result<_>>()?
	};
	let mut total = total;
	for old in oldest {
		if total <= limit {
			break;
		}
		db.execute("DELETE FROM drive_file WHERE item_id = ?1", params![old.item_id])?;
		total -= old.bytes;
		gone.push(old.path);
	}
	note_gone(&gone)?;
	Ok(gone)
}

/// Files the cache let go of whose deletion from disk is still to be done ([`record_file`] writes them, in the same
/// transaction): kept until the deletion went through, so one that failed (a folder not writable for a while) is
/// tried again, also after a restart.
pub fn files_to_delete(db: &Connection) -> rusqlite::Result<Vec<PathBuf>> {
	let mut statement = db.prepare("SELECT path FROM drive_file_gone ORDER BY path")?;
	statement.query_map([], |row| row.get::<_, String>(0).map(PathBuf::from))?.collect()
}

/// The file at `path` is off the disk.
pub fn file_deleted(db: &Connection, path: &Path) -> rusqlite::Result<()> {
	db.execute("DELETE FROM drive_file_gone WHERE path = ?1", params![path.to_string_lossy()])?;
	Ok(())
}

/// The person opened a downloaded file again: it is the last to go.
pub fn touch_file(db: &Connection, item_id: &str, now: i64) -> rusqlite::Result<()> {
	db.execute("UPDATE drive_file SET opened_at = ?2 WHERE item_id = ?1", params![item_id, now])?;
	Ok(())
}

/// Forgets a downloaded file whose bytes are gone from disk.
pub fn forget_file(db: &Connection, item_id: &str) -> rusqlite::Result<()> {
	db.execute("DELETE FROM drive_file WHERE item_id = ?1", params![item_id])?;
	Ok(())
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::drive::View;
	use crate::drive::testing::Scratch;

	pub(crate) fn item(id: &str, name: &str) -> Item {
		Item {
			id: id.into(),
			kind: Kind::File,
			name: name.into(),
			name_folded: name.to_lowercase(),
			size: 10,
			content_type: "text/plain".into(),
			parent_id: None,
			owner_id: "u".into(),
			owner_name: "Ada".into(),
			role: "owner".into(),
			shared: false,
			trashed_at: None,
			updated_at: 1,
		}
	}

	fn head(etag: Option<&str>, complete: bool) -> PlaceHead<'_> {
		PlaceHead { etag, now: 5, complete, path: &[], role: "owner" }
	}

	#[test]
	fn places_write_page_by_page_and_forget_what_no_place_lists() {
		let scratch = Scratch::new("places");
		let store = scratch.store();
		let db = &store.conn;
		let mine = Place::View(View::Mine);
		let recent = Place::View(View::Recent);
		write_place(db, &mine, &head(Some("W/\"1\""), false), 0, &[item("a", "Alpha"), item("b", "Beta")]).unwrap();
		write_place(db, &mine, &head(Some("W/\"1\""), true), 2, &[item("c", "Gamma")]).unwrap();
		write_place(db, &recent, &head(None, true), 0, &[item("c", "Gamma")]).unwrap();
		let listing = listing(db, &mine).unwrap().unwrap();
		assert!(listing.complete);
		assert_eq!(listing.items.iter().map(|item| item.id.as_str()).collect::<Vec<_>>(), ["a", "b", "c"]);
		// A new first page replaces the place; c stays, as Recent lists it.
		write_place(db, &mine, &head(Some("W/\"2\""), true), 0, &[item("b", "Beta 2")]).unwrap();
		assert_eq!(count(db).unwrap(), 2);
		assert_eq!(super::item(db, "b").unwrap().unwrap().name, "Beta 2");
		assert_eq!(search(db, "GAM", 10).unwrap().len(), 1);
		remove_place(db, &recent).unwrap();
		assert_eq!(count(db).unwrap(), 1);
		assert_eq!(listing_head(db, &mine).unwrap(), Some((Some("W/\"2\"".into()), true)));
	}

	/// Review of #618 at 7047f144: folders opened once are not kept for ever; the newest checked stay, as do the
	/// views, the search and the place being written.
	#[test]
	fn folders_checked_longest_ago_are_let_go() {
		let scratch = Scratch::new("evict");
		let store = scratch.store();
		let db = &store.conn;
		let mine = Place::View(View::Mine);
		write_place(db, &mine, &head(None, true), 0, &[item("top", "Top")]).unwrap();
		for index in 0..5 {
			let folder = Place::Folder(format!("d{index}"));
			let at = PlaceHead { now: 10 + index, ..head(None, true) };
			write_place(db, &folder, &at, 0, &[item(&format!("in{index}"), "In")]).unwrap();
		}
		// d0 is checked again (a 304): it counts as recent.
		touch_place(db, &Place::Folder("d0".into()), 20).unwrap();
		evict_folders(db, &Place::Folder("d1".into()), 2).unwrap();
		let kept = |id: &str| listing(db, &Place::Folder(id.into())).unwrap().is_some();
		assert!(kept("d0") && kept("d4") && kept("d1"), "the two checked last and the current one");
		assert!(!kept("d2") && !kept("d3"));
		assert!(super::item(db, "in2").unwrap().is_none(), "their items go with them");
		assert!(super::item(db, "in1").unwrap().is_some());
		assert!(listing(db, &mine).unwrap().is_some(), "the views stay");
		assert_eq!(count(db).unwrap(), 4);
	}

	/// Review of #618 at 7047f144, finding 1: clearing leaves nothing of Drive in the database.
	#[test]
	fn clearing_forgets_every_row() {
		let scratch = Scratch::new("clear");
		let store = scratch.store();
		let db = &store.conn;
		write_place(db, &Place::View(View::Mine), &head(None, true), 0, &[item("a", "A")]).unwrap();
		save_usage(db, Usage { used: 5, limit: Some(10) }).unwrap();
		let file = |id: &str| CachedFile {
			item_id: id.into(),
			etag: "\"e\"".into(),
			path: PathBuf::from(format!("/cache/{id}")),
			bytes: 60,
			opened_at: 1,
		};
		record_file(db, &file("a"), 100).unwrap();
		record_file(db, &file("b"), 100).unwrap();
		assert_eq!(files_to_delete(db).unwrap().len(), 1);
		clear(db).unwrap();
		assert_eq!(count(db).unwrap(), 0);
		assert!(listing(db, &Place::View(View::Mine)).unwrap().is_none());
		assert_eq!(usage(db).unwrap(), None);
		assert!(current_files(db, &[item("b", "B")]).unwrap().is_empty());
		let rows: i64 = db.query_row("SELECT count(*) FROM drive_file", [], |row| row.get(0)).unwrap();
		assert_eq!(rows, 0);
		assert!(files_to_delete(db).unwrap().is_empty());
	}

	#[test]
	fn the_file_cache_keeps_the_newest_within_its_limit() {
		let scratch = Scratch::new("files");
		let store = scratch.store();
		let db = &store.conn;
		let file = |id: &str, bytes: i64, opened_at: i64| CachedFile {
			item_id: id.into(),
			etag: format!("\"{id}\""),
			path: PathBuf::from(format!("/cache/{id}")),
			bytes,
			opened_at,
		};
		assert!(record_file(db, &file("a", 40, 1), 100).unwrap().is_empty());
		assert!(record_file(db, &file("b", 40, 2), 100).unwrap().is_empty());
		touch_file(db, "a", 3).unwrap();
		// b was opened longest ago: it goes.
		assert_eq!(record_file(db, &file("c", 40, 4), 100).unwrap(), vec![PathBuf::from("/cache/b")]);
		// A new copy of a at another path: the old one goes, nothing else.
		let mut again = file("a", 40, 5);
		again.path = PathBuf::from("/cache/a2");
		assert_eq!(record_file(db, &again, 100).unwrap(), vec![PathBuf::from("/cache/a")]);
		// Both stay to be deleted until the deletion went through; one downloaded again is kept.
		let to_delete = files_to_delete(db).unwrap();
		assert_eq!(to_delete, [PathBuf::from("/cache/a"), PathBuf::from("/cache/b")]);
		file_deleted(db, Path::new("/cache/b")).unwrap();
		let mut back = file("a", 40, 6);
		back.path = PathBuf::from("/cache/a");
		record_file(db, &back, 100).unwrap();
		assert_eq!(files_to_delete(db).unwrap(), [PathBuf::from("/cache/a2")]);
		again.opened_at = 7;
		record_file(db, &again, 100).unwrap();
		let mut item_a = item("a", "a");
		item_a.size = 40;
		assert!(current_files(db, &[item_a.clone()]).unwrap().is_empty(), "its tag is not the item's");
		db.execute("UPDATE drive_file SET etag = ?1 WHERE item_id = 'a'", params![item_a.etag()]).unwrap();
		assert!(current_files(db, &[item_a]).unwrap().contains("a"));
	}
}
