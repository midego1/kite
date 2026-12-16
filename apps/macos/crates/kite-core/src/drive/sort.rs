//! Drive's local sort (PLAN.md 7.4): the server lists by date only, so the app sorts by the column the person
//! clicks, folders first as in Finder. Names compare as Finder compares them: case left aside and runs of digits by
//! their value ("Scan 2" before "Scan 10"). A folder of 10,000 items sorts within 5 ms (PLAN.md 7.6).

use std::cmp::Ordering;

use super::{Item, View};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Column {
	Name,
	Owner,
	Modified,
	Size,
}

impl Column {
	pub const ALL: [Column; 4] = [Column::Name, Column::Owner, Column::Modified, Column::Size];

	pub fn title(self) -> &'static str {
		match self {
			Column::Name => "Name",
			Column::Owner => "Owner",
			Column::Modified => "Modified",
			Column::Size => "Size",
		}
	}

	/// The direction a first click sorts in: names and owners A to Z, dates and sizes largest first.
	pub fn first_descending(self) -> bool {
		matches!(self, Column::Modified | Column::Size)
	}
}

/// A column and its direction.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Order {
	pub column: Column,
	pub descending: bool,
}

impl Order {
	/// How a view starts: Recent and Trash newest first, the others by name.
	pub fn default_for(view: View) -> Order {
		match view {
			View::Recent | View::Trash => Order { column: Column::Modified, descending: true },
			View::Mine | View::Shared => Order { column: Column::Name, descending: false },
		}
	}

	/// A click on `column`: the other direction when it is already the one sorted by, else its first direction.
	pub fn clicked(self, column: Column) -> Order {
		if self.column == column {
			Order { column, descending: !self.descending }
		} else {
			Order { column, descending: column.first_descending() }
		}
	}
}

/// What sorting a list needs beyond its items, made once when the list is read (off the UI thread): each item's
/// place in the order of names, and of owners. A click on a column then compares only numbers.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Ranks {
	name: Vec<u32>,
	owner: Vec<u32>,
}

impl Ranks {
	pub fn new(items: &[Item]) -> Ranks {
		let keys = Keys::of(items);
		let mut by_name: Vec<u32> = (0..items.len() as u32).collect();
		by_name.sort_unstable_by(|&a, &b| {
			let (x, y) = (&items[a as usize], &items[b as usize]);
			keys.get(a).cmp(keys.get(b)).then_with(|| x.name_folded.cmp(&y.name_folded)).then_with(|| x.id.cmp(&y.id))
		});
		let mut name = vec![0; items.len()];
		for (rank, index) in by_name.into_iter().enumerate() {
			name[index as usize] = rank as u32;
		}
		Ranks { name, owner: owner_ranks(items) }
	}

	/// Whether these were made for a list of `len` items.
	pub fn fits(&self, len: usize) -> bool {
		self.name.len() == len
	}
}

/// The order of `items` (indexes into it): folders first, then by the column, ties by name (and the name's ties by
/// id) so the order never depends on the input's.
pub fn sorted(items: &[Item], ranks: &Ranks, order: Order) -> Vec<u32> {
	debug_assert!(ranks.fits(items.len()));
	let mut indexes: Vec<u32> = (0..items.len() as u32).collect();
	let item = |index: u32| &items[index as usize];
	indexes.sort_unstable_by(|&a, &b| {
		let (x, y) = (a as usize, b as usize);
		// Folders stay on top whichever way the column goes.
		item(b).is_folder().cmp(&item(a).is_folder()).then_with(|| {
			let ordering = match order.column {
				Column::Name => Ordering::Equal,
				Column::Owner => ranks.owner[x].cmp(&ranks.owner[y]),
				Column::Modified => item(a).updated_at.cmp(&item(b).updated_at),
				// A folder has no size of its own: folders keep their names' order.
				Column::Size => item(a).size.cmp(&item(b).size),
			}
			.then_with(|| ranks.name[x].cmp(&ranks.name[y]));
			if order.descending { ordering.reverse() } else { ordering }
		})
	});
	indexes
}

/// Every item's [`natural_key`] in one buffer (one allocation for the lot).
#[derive(Default)]
struct Keys {
	bytes: Vec<u8>,
	/// Where each item's key ends in `bytes`.
	ends: Vec<u32>,
}

impl Keys {
	fn of(items: &[Item]) -> Keys {
		let total: usize = items.iter().map(|item| item.name_folded.len() + 4).sum();
		let mut keys = Keys { bytes: Vec::with_capacity(total), ends: Vec::with_capacity(items.len()) };
		for item in items {
			push_natural_key(&mut keys.bytes, &item.name_folded);
			keys.ends.push(keys.bytes.len() as u32);
		}
		keys
	}

	fn get(&self, index: u32) -> &[u8] {
		let index = index as usize;
		let start = if index == 0 { 0 } else { self.ends[index - 1] as usize };
		&self.bytes[start..self.ends[index] as usize]
	}
}

/// Each item's owner as its place among the owners sorted by name (a few distinct owners for many items).
fn owner_ranks(items: &[Item]) -> Vec<u32> {
	let mut owners: Vec<(Vec<u8>, &str)> = Vec::new();
	let mut seen = std::collections::HashSet::new();
	for item in items {
		if seen.insert(item.owner_name.as_str()) {
			owners.push((natural_key(&item.owner_name.to_lowercase()), item.owner_name.as_str()));
		}
	}
	owners.sort();
	let rank: std::collections::HashMap<&str, u32> =
		owners.iter().enumerate().map(|(index, (_, name))| (*name, index as u32)).collect();
	items.iter().map(|item| rank[item.owner_name.as_str()]).collect()
}

/// A key whose byte order is [`natural`]'s: each run of digits becomes `0`, the length of the run without its
/// leading zeros (one byte) and those digits, so a longer number sorts after a shorter one and the rest compares as
/// it is.
pub fn natural_key(folded: &str) -> Vec<u8> {
	let mut key = Vec::with_capacity(folded.len() + 4);
	push_natural_key(&mut key, folded);
	key
}

fn push_natural_key(key: &mut Vec<u8>, folded: &str) {
	let bytes = folded.as_bytes();
	let mut index = 0;
	while index < bytes.len() {
		if bytes[index].is_ascii_digit() {
			let start = index;
			while index < bytes.len() && bytes[index].is_ascii_digit() {
				index += 1;
			}
			let run = &bytes[start..index];
			let digits = &run[run.iter().take_while(|digit| **digit == b'0').count()..];
			key.push(b'0');
			key.push(digits.len().min(255) as u8);
			key.extend_from_slice(digits);
		} else {
			key.push(bytes[index]);
			index += 1;
		}
	}
}

/// Compares two folded names, runs of ASCII digits by their value; names that differ only in leading zeros compare
/// by their bytes.
pub fn natural(a: &str, b: &str) -> Ordering {
	natural_bytes(a.as_bytes(), b.as_bytes()).then_with(|| a.cmp(b))
}

fn natural_bytes(a: &[u8], b: &[u8]) -> Ordering {
	let (mut i, mut j) = (0, 0);
	while i < a.len() && j < b.len() {
		if a[i].is_ascii_digit() && b[j].is_ascii_digit() {
			let (start_a, start_b) = (i, j);
			while i < a.len() && a[i].is_ascii_digit() {
				i += 1;
			}
			while j < b.len() && b[j].is_ascii_digit() {
				j += 1;
			}
			let (run_a, run_b) = (&a[start_a..i], &b[start_b..j]);
			let trim = |run: &[u8]| -> usize { run.iter().take_while(|digit| **digit == b'0').count() };
			let (digits_a, digits_b) = (&run_a[trim(run_a)..], &run_b[trim(run_b)..]);
			let ordering = digits_a.len().cmp(&digits_b.len()).then_with(|| digits_a.cmp(digits_b));
			if ordering != Ordering::Equal {
				return ordering;
			}
		} else {
			if a[i] != b[j] {
				return a[i].cmp(&b[j]);
			}
			i += 1;
			j += 1;
		}
	}
	(a.len() - i).cmp(&(b.len() - j))
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::drive::Kind;

	fn item(id: &str, kind: Kind, name: &str, size: i64, updated_at: i64) -> Item {
		Item {
			id: id.into(),
			kind,
			name: name.into(),
			name_folded: name.to_lowercase(),
			size,
			content_type: String::new(),
			parent_id: None,
			owner_id: "u".into(),
			owner_name: "Ada".into(),
			role: "owner".into(),
			shared: false,
			trashed_at: None,
			updated_at,
		}
	}

	#[test]
	fn names_sort_like_finder() {
		let mut names = vec!["Scan 10", "scan 2", "Scan 2b", "Notes", "scan 02", "a"];
		names.sort_by(|a, b| natural(&a.to_lowercase(), &b.to_lowercase()));
		assert_eq!(names, ["a", "Notes", "scan 02", "scan 2", "Scan 2b", "Scan 10"]);
		// The keys sort as the comparison does.
		for a in &names {
			for b in &names {
				let (a, b) = (a.to_lowercase(), b.to_lowercase());
				let by_key = natural_key(&a).cmp(&natural_key(&b)).then_with(|| a.cmp(&b));
				assert_eq!(by_key, natural(&a, &b), "{a} and {b}");
			}
		}
	}

	#[test]
	fn folders_stay_first_and_clicks_turn_the_direction() {
		let items = vec![
			item("1", Kind::File, "b.txt", 10, 3),
			item("2", Kind::Folder, "Zeta", 0, 1),
			item("3", Kind::File, "a.txt", 30, 2),
			item("4", Kind::Folder, "Alpha", 0, 4),
		];
		let ranks = Ranks::new(&items);
		let names = |order: Order| -> Vec<&str> {
			sorted(&items, &ranks, order).into_iter().map(|index| items[index as usize].name.as_str()).collect()
		};
		let by_name = Order::default_for(View::Mine);
		assert_eq!(names(by_name), ["Alpha", "Zeta", "a.txt", "b.txt"]);
		assert_eq!(names(by_name.clicked(Column::Name)), ["Zeta", "Alpha", "b.txt", "a.txt"]);
		let by_size = by_name.clicked(Column::Size);
		assert!(by_size.descending);
		assert_eq!(names(by_size), ["Zeta", "Alpha", "a.txt", "b.txt"]);
		assert_eq!(names(Order::default_for(View::Recent)), ["Alpha", "Zeta", "b.txt", "a.txt"]);
	}
}
