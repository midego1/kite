//! Drive's writes on screen before the server answers (PLAN.md 7.3: "the row changes in the same frame"). The view
//! keeps what it asked for as [`Edit`]s and lays them over every list it reads from the cache ([`apply`]): a renamed
//! item shows its new name, a moved or trashed one leaves its folder and shows in the other, a new folder is there at
//! once. A refused write is taken off (the row comes back as the cache has it); a confirmed one stays until the cache
//! shows the place read again after it ([`settled`]), or for [`SETTLE_MS`] at most, after which the server's word
//! wins: a change made on another device meanwhile is what shows then.

use super::sort::{self, Order, Ranks};
use super::{Item, Place, View};

/// How long a confirmed edit is laid over the cache when the cache does not show it (a place not read again, or
/// changed again elsewhere).
pub const SETTLE_MS: i64 = 15_000;

/// One write as it is to look.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Edit {
	/// Which write it belongs to (several items can share one).
	pub serial: u64,
	pub id: String,
	/// The item after the write; None when it is gone for good (deleted forever).
	pub after: Option<Item>,
	/// When the server confirmed it (Unix ms); None while it is under way.
	pub confirmed_at: Option<i64>,
}

/// Whether an item, as it is, is listed by a place: Some(true) or Some(false) where the place's rule is known, None
/// where the list says (Recent, Shared with me, a search: kept as listed, unless trashed).
pub fn belongs(item: &Item, place: &Place) -> Option<bool> {
	let live = item.trashed_at.is_none();
	match place {
		Place::View(View::Mine) => Some(live && item.parent_id.is_none() && item.role == "owner"),
		Place::Folder(id) => Some(live && item.parent_id.as_deref() == Some(id.as_str())),
		Place::View(View::Trash) => Some(!live && item.role == "owner"),
		Place::View(View::Recent | View::Shared) | Place::Search => (!live).then_some(false),
	}
}

/// The newest edit of each item (later edits of an item stand for it).
fn newest(edits: &[Edit]) -> std::collections::HashMap<&str, &Edit> {
	let mut newest = std::collections::HashMap::with_capacity(edits.len());
	for edit in edits {
		newest.insert(edit.id.as_str(), edit);
	}
	newest
}

/// A place's items with the edits laid over them: the listed ones as they are to look (or left out), then the ones
/// edits bring into the place. None when no edit touches the list (it is used as read).
pub fn apply(items: &[Item], place: &Place, edits: &[Edit]) -> Option<Vec<Item>> {
	traced(items, place, edits).map(|(items, _)| items)
}

/// [`apply`], with where each item came from: its index in `items` when it is kept as it was, None when an edit
/// changed or added it (what [`Ranks::patched`] takes).
fn traced(items: &[Item], place: &Place, edits: &[Edit]) -> Option<(Vec<Item>, Vec<Option<u32>>)> {
	if edits.is_empty() {
		return None;
	}
	let newest = newest(edits);
	let mut touched = false;
	// The edited items the list has (only those: a set of every id would cost more than the rest of a frame).
	let mut listed = std::collections::HashSet::with_capacity(newest.len());
	let mut out = Vec::with_capacity(items.len() + 1);
	let mut from = Vec::with_capacity(items.len() + 1);
	for (index, item) in items.iter().enumerate() {
		match newest.get(item.id.as_str()) {
			None => {
				out.push(item.clone());
				from.push(Some(index as u32));
			}
			Some(edit) => {
				touched = true;
				listed.insert(item.id.as_str());
				if let Some(after) = &edit.after
					&& belongs(after, place) != Some(false)
				{
					out.push(after.clone());
					from.push(None);
				}
			}
		}
	}
	for edit in edits {
		if listed.contains(edit.id.as_str()) || newest.get(edit.id.as_str()) != Some(&edit) {
			continue;
		}
		if let Some(after) = &edit.after
			&& belongs(after, place) == Some(true)
		{
			touched = true;
			out.push(after.clone());
			from.push(None);
		}
	}
	touched.then_some((out, from))
}

/// A list ready to draw: the items with the edits over them, their sort ranks (from `ranks`, the items' own) and
/// the rows in `order`. What the view does when it changes a row (one frame, PLAN.md 7.6), and the headless
/// benchmark measures.
pub fn relist(
	items: &[Item],
	ranks: &Ranks,
	place: &Place,
	edits: &[Edit],
	order: Order,
) -> Option<(Vec<Item>, Ranks, Vec<u32>)> {
	let (laid, from) = traced(items, place, edits)?;
	let ranks = Ranks::patched(items, ranks, &laid, &from);
	let rows = sort::sorted(&laid, &ranks, order);
	Some((laid, ranks, rows))
}

/// Whether a confirmed edit can be let go of: the cache read the place again after the server confirmed it
/// (`fetched_at`, Unix seconds) and shows it as the edit has it, or it was confirmed [`SETTLE_MS`] ago.
pub fn settled(edit: &Edit, listed: &[Item], place: &Place, fetched_at: Option<i64>, now: i64) -> bool {
	let Some(confirmed) = edit.confirmed_at else { return false };
	if now - confirmed >= SETTLE_MS {
		return true;
	}
	// Seconds against milliseconds: a read within the second of the answer counts (what it shows decides).
	if fetched_at.is_none_or(|fetched| (fetched + 1) * 1000 < confirmed) {
		return false;
	}
	let cached = listed.iter().find(|item| item.id == edit.id);
	match (&edit.after, cached) {
		(None, cached) => cached.is_none(),
		(Some(after), cached) => match (belongs(after, place), cached) {
			(Some(false), cached) => cached.is_none(),
			(_, Some(cached)) => {
				cached.name == after.name
					&& cached.parent_id == after.parent_id
					&& cached.trashed_at.is_some() == after.trashed_at.is_some()
			}
			(Some(true), None) => false,
			// A list that is not the item's (Recent, Shared): nothing to wait for.
			(None, None) => true,
		},
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::drive::Kind;
	use crate::drive::sort::Column;

	fn item(id: &str, name: &str, parent: Option<&str>) -> Item {
		Item {
			id: id.into(),
			kind: if id.starts_with('d') { Kind::Folder } else { Kind::File },
			name: name.into(),
			name_folded: name.to_lowercase(),
			size: 1,
			content_type: String::new(),
			parent_id: parent.map(str::to_string),
			owner_id: "u1".into(),
			owner_name: "Ada".into(),
			role: "owner".into(),
			shared: false,
			trashed_at: None,
			updated_at: 1,
		}
	}

	fn edit(serial: u64, after: Item) -> Edit {
		Edit { serial, id: after.id.clone(), after: Some(after), confirmed_at: None }
	}

	fn names(items: &[Item]) -> Vec<&str> {
		items.iter().map(|item| item.name.as_str()).collect()
	}

	#[test]
	fn edits_show_in_the_places_they_touch() {
		let folder = Place::Folder("d1".into());
		let listed = vec![item("f1", "a", Some("d1")), item("f2", "b", Some("d1")), item("d2", "Sub", Some("d1"))];
		assert_eq!(apply(&listed, &folder, &[]), None);
		// Renamed in place.
		let renamed = edit(1, item("f1", "z", Some("d1")));
		assert_eq!(names(&apply(&listed, &folder, std::slice::from_ref(&renamed)).unwrap()), ["z", "b", "Sub"]);
		// Moved into the subfolder: gone from here, there in the subfolder.
		let moved = edit(2, item("f2", "b", Some("d2")));
		assert_eq!(names(&apply(&listed, &folder, std::slice::from_ref(&moved)).unwrap()), ["a", "Sub"]);
		assert_eq!(names(&apply(&[], &Place::Folder("d2".into()), std::slice::from_ref(&moved)).unwrap()), ["b"]);
		// Trashed: gone from its folder, in the Trash.
		let mut trashed = item("f1", "a", Some("d1"));
		trashed.trashed_at = Some(5);
		let trash = edit(3, trashed);
		assert_eq!(names(&apply(&listed, &folder, std::slice::from_ref(&trash)).unwrap()), ["b", "Sub"]);
		assert_eq!(names(&apply(&[], &Place::View(View::Trash), std::slice::from_ref(&trash)).unwrap()), ["a"]);
		assert_eq!(
			names(&apply(&listed, &Place::View(View::Recent), std::slice::from_ref(&trash)).unwrap()),
			["b", "Sub"]
		);
		// A new folder at the top of My Drive.
		let made = edit(4, item("d9", "New", None));
		assert_eq!(names(&apply(&[], &Place::View(View::Mine), std::slice::from_ref(&made)).unwrap()), ["New"]);
		assert_eq!(apply(&listed, &folder, std::slice::from_ref(&made)), None, "not in this folder");
		// Deleted forever.
		let gone = Edit { serial: 5, id: "f2".into(), after: None, confirmed_at: None };
		assert_eq!(names(&apply(&listed, &folder, std::slice::from_ref(&gone)).unwrap()), ["a", "Sub"]);
		// The newest edit of an item stands for it.
		let back = edit(6, item("f1", "a2", Some("d1")));
		assert_eq!(names(&apply(&listed, &folder, &[trash, back]).unwrap()), ["a2", "b", "Sub"]);
	}

	#[test]
	fn a_relisted_place_is_sorted_with_its_folders_first() {
		let place = Place::View(View::Mine);
		let listed = vec![item("f1", "b", None), item("f2", "c", None)];
		let made = edit(1, item("d1", "a folder", None));
		let renamed = edit(2, item("f2", "a", None));
		let order = Order { column: Column::Name, descending: false };
		let (items, _, rows) = relist(&listed, &Ranks::new(&listed), &place, &[made, renamed], order).unwrap();
		let shown: Vec<&str> = rows.iter().map(|&row| items[row as usize].name.as_str()).collect();
		assert_eq!(shown, ["a folder", "a", "b"]);
	}

	#[test]
	fn a_confirmed_edit_waits_for_the_cache_or_its_time() {
		let folder = Place::Folder("d1".into());
		let mut renamed = edit(1, item("f1", "z", Some("d1")));
		let stale = vec![item("f1", "a", Some("d1"))];
		let fresh = vec![item("f1", "z", Some("d1"))];
		assert!(!settled(&renamed, &fresh, &folder, Some(100), 100_000), "under way");
		renamed.confirmed_at = Some(100_000);
		assert!(!settled(&renamed, &fresh, &folder, Some(98), 100_500), "the place was read before the write");
		assert!(!settled(&renamed, &stale, &folder, Some(100), 100_500), "read again, not showing it yet");
		assert!(settled(&renamed, &fresh, &folder, Some(100), 100_500));
		// Renamed again on another device meanwhile: the server's name wins once the time is up.
		let elsewhere = vec![item("f1", "y", Some("d1"))];
		assert!(!settled(&renamed, &elsewhere, &folder, Some(101), 101_000));
		assert!(settled(&renamed, &elsewhere, &folder, Some(101), 100_000 + SETTLE_MS));
		// Moved out: settled once the place no longer lists it.
		let mut moved = edit(2, item("f1", "a", Some("d2")));
		moved.confirmed_at = Some(100_000);
		assert!(!settled(&moved, &stale, &folder, Some(100), 100_500));
		assert!(settled(&moved, &[], &folder, Some(100), 100_500));
		let mut gone = Edit { serial: 3, id: "f1".into(), after: None, confirmed_at: Some(100_000) };
		assert!(settled(&gone, &[], &folder, Some(100), 100_500));
		gone.confirmed_at = None;
		assert!(!settled(&gone, &[], &folder, Some(100), 100_500));
	}
}
