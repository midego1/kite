//! A synthetic Drive for its budgets (PLAN.md 7.6): 10,000 items in one folder (the sort and the folder from the
//! cache), a top level of folders and files, Recent, Shared with Me and Trash, written as the sync task writes them
//! (`drive::store::write_place`). With a cache folder it also leaves one small text file downloaded, for Quick Look.

use std::path::Path;

use kite_core::drive::store::{self, CachedFile, PlaceHead};
use kite_core::drive::{Crumb, Item, Kind, Place, View};
use rusqlite::Connection;

use crate::random::SeededRandom;

/// Items in the large folder.
pub const FOLDER_ITEMS: usize = 10_000;
/// The large folder's id and name.
pub const FOLDER_ID: &str = "drv_bench_archive";
pub const FOLDER_NAME: &str = "Archive";
/// The downloaded file at the top level, for Quick Look.
pub const QUICK_LOOK_ID: &str = "drv_bench_notes";
const SEED: u64 = 0x6b69_7465_6472_7600;

const STEMS: [&str; 12] = [
	"Invoice",
	"Scan",
	"Contract",
	"Notes",
	"Photo",
	"Quarterly plan",
	"Receipt",
	"Design review",
	"Minutes",
	"Budget",
	"Floor plan",
	"Shipment",
];
const TYPES: [(&str, &str); 8] = [
	("pdf", "application/pdf"),
	("jpg", "image/jpeg"),
	("png", "image/png"),
	("docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
	("xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
	("txt", "text/plain"),
	("key", "application/x-iwork-keynote-sffkey"),
	("zip", "application/zip"),
];
const OWNERS: [(&str, &str); 4] =
	[("usr_anna", "Anna de Vries"), ("usr_ben", "Ben Okafor"), ("usr_cleo", "Cleo"), ("usr_dirk", "dirk@example.com")];

fn file(random: &mut SeededRandom, id: String, parent: Option<&str>, now_ms: i64) -> Item {
	let (extension, content_type) = random.pick(&TYPES);
	let name = format!("{} {}.{extension}", random.pick(&STEMS), random.int(1, 4_000));
	Item {
		id,
		kind: Kind::File,
		name_folded: name.to_lowercase(),
		name,
		size: random.int(200, 40_000_000),
		content_type: content_type.into(),
		parent_id: parent.map(str::to_string),
		owner_id: "usr_bench".into(),
		owner_name: "Michiel".into(),
		role: "owner".into(),
		shared: random.chance(0.05),
		trashed_at: None,
		updated_at: now_ms - random.int(60_000, 400 * 86_400_000),
	}
}

fn folder(id: String, name: String, parent: Option<&str>, updated_at: i64) -> Item {
	Item {
		id,
		kind: Kind::Folder,
		name_folded: name.to_lowercase(),
		name,
		size: 0,
		content_type: String::new(),
		parent_id: parent.map(str::to_string),
		owner_id: "usr_bench".into(),
		owner_name: "Michiel".into(),
		role: "owner".into(),
		shared: false,
		trashed_at: None,
		updated_at,
	}
}

/// The large folder's items, newest first as the server lists them.
pub fn folder_items(now_ms: i64) -> Vec<Item> {
	let mut random = SeededRandom::new(SEED);
	let mut items: Vec<Item> = (0..FOLDER_ITEMS)
		.map(|n| {
			if n % 250 == 0 {
				folder(
					format!("drv_bench_sub{n:05}"),
					format!("Year {}", 1990 + n / 250),
					Some(FOLDER_ID),
					now_ms - n as i64,
				)
			} else {
				file(&mut random, format!("drv_bench_{n:05}"), Some(FOLDER_ID), now_ms)
			}
		})
		.collect();
	items.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then_with(|| b.id.cmp(&a.id)));
	items
}

/// Writes the benchmark's Drive; with `cache` (the account's Drive cache folder), also its downloaded file.
/// Returns how many items were written.
pub fn seed(db: &Connection, now_ms: i64, cache: Option<&Path>) -> Result<usize, String> {
	seed_places(db, now_ms, cache).map_err(|error| error.to_string())
}

fn seed_places(db: &Connection, now_ms: i64, cache: Option<&Path>) -> Result<usize, Box<dyn std::error::Error>> {
	let now = now_ms / 1000;
	let mut random = SeededRandom::new(SEED ^ 1);
	let mut top: Vec<Item> = vec![folder(FOLDER_ID.into(), FOLDER_NAME.into(), None, now_ms - 3_600_000)];
	for (n, name) in ["Taxes", "Photos", "Projects", "Kite", "Travel", "House"].iter().enumerate() {
		top.push(folder(format!("drv_bench_top{n}"), name.to_string(), None, now_ms - (n as i64 + 2) * 86_400_000));
	}
	for n in 0..20 {
		top.push(file(&mut random, format!("drv_bench_top_file{n:02}"), None, now_ms));
	}
	let mut notes = file(&mut random, QUICK_LOOK_ID.into(), None, now_ms);
	notes.name = "Notes.txt".into();
	notes.name_folded = "notes.txt".into();
	notes.content_type = "text/plain".into();
	let text = "Kite Drive\n\nA file kept on this Mac, for Quick Look.\n";
	notes.size = text.len() as i64;
	top.push(notes.clone());
	top.sort_by_key(|item| std::cmp::Reverse(item.updated_at));
	let large = folder_items(now_ms);
	let mut recent: Vec<Item> = large.iter().chain(top.iter()).filter(|item| !item.is_folder()).cloned().collect();
	recent.sort_by_key(|item| std::cmp::Reverse(item.updated_at));
	recent.truncate(100);
	let shared: Vec<Item> = (0..15)
		.map(|n| {
			let (owner_id, owner_name) = OWNERS[n % OWNERS.len()];
			let mut item = if n % 5 == 0 {
				folder(
					format!("drv_bench_shared{n:02}"),
					format!("Shared folder {n}"),
					None,
					now_ms - n as i64 * 3_600_000,
				)
			} else {
				file(&mut random, format!("drv_bench_shared{n:02}"), None, now_ms)
			};
			item.owner_id = owner_id.into();
			item.owner_name = owner_name.into();
			item.role = if n % 2 == 0 { "edit".into() } else { "view".into() };
			item
		})
		.collect();
	let trash: Vec<Item> = (0..25)
		.map(|n| {
			let mut item = file(&mut random, format!("drv_bench_trash{n:02}"), None, now_ms);
			item.trashed_at = Some(now_ms - n * 86_400_000);
			item
		})
		.collect();
	let transaction = db.unchecked_transaction()?;
	let head = |path: &'static [Crumb]| PlaceHead { etag: None, now, complete: true, path, role: "owner" };
	store::write_place(&transaction, &Place::View(View::Mine), &head(&[]), 0, &top)?;
	store::write_place(&transaction, &Place::View(View::Recent), &head(&[]), 0, &recent)?;
	store::write_place(&transaction, &Place::View(View::Shared), &head(&[]), 0, &shared)?;
	store::write_place(&transaction, &Place::View(View::Trash), &head(&[]), 0, &trash)?;
	let crumbs = [Crumb { id: FOLDER_ID.into(), name: FOLDER_NAME.into() }];
	let head = PlaceHead { etag: None, now, complete: true, path: &crumbs, role: "owner" };
	store::write_place(&transaction, &Place::Folder(FOLDER_ID.into()), &head, 0, &large)?;
	store::save_usage(&transaction, kite_core::drive::Usage { used: 18_400_000_000, limit: Some(50_000_000_000) })?;
	if let Some(cache) = cache {
		let path = kite_core::drive::download::file_path(cache, &notes);
		if let Some(parent) = path.parent() {
			std::fs::create_dir_all(parent)?;
		}
		std::fs::write(&path, text)?;
		let file =
			CachedFile { item_id: notes.id.clone(), etag: notes.etag(), path, bytes: notes.size, opened_at: now };
		store::record_file(&transaction, &file, kite_core::drive::sync::CACHE_LIMIT)?;
	}
	transaction.commit()?;
	Ok(store::count(db)? as usize)
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn the_folder_holds_ten_thousand_items_newest_first() {
		let items = folder_items(1_800_000_000_000);
		assert_eq!(items.len(), FOLDER_ITEMS);
		assert!(items.windows(2).all(|pair| pair[0].updated_at >= pair[1].updated_at));
		assert_eq!(items.iter().filter(|item| item.is_folder()).count(), FOLDER_ITEMS / 250);
		assert_eq!(folder_items(1_800_000_000_000), items, "the same every time");
	}
}
