//! One list's data (from the spike's `source.rs`): every conversation key of the list (integers, newest first) and
//! the rows read so far, by page of 100 by primary key. Rows are read when the list asks for a range (one page of
//! read-ahead), on the UI thread: a page is a fraction of a millisecond.
//!
//! The list model stays for the window's life (PLAN.md 4.3, point 1): another folder or a search result replaces
//! its keys, never the list element. Each row carries the text it shows, built once when it is read (point 3), so a
//! frame only clones shared strings; a search result arrives with its first rows already read on the search thread
//! (point 2).

use std::collections::HashMap;

use gpui::{ScrollStrategy, SharedString, UniformListScrollHandle};
use kite_core::dates;
use kite_core::models::ConversationRow;
use kite_core::store::Store;

pub const PAGE: usize = 100;

/// A row and the text it shows.
#[derive(Clone)]
pub struct ListRow {
	pub row: ConversationRow,
	pub sender: SharedString,
	pub subject: SharedString,
	pub snippet: SharedString,
	pub date: SharedString,
	pub count: Option<SharedString>,
	/// What VoiceOver says for it.
	pub label: SharedString,
}

impl ListRow {
	pub fn new(row: ConversationRow, now: i64) -> ListRow {
		let date = dates::list_date(row.latest_at, now);
		// The read mark in the web's words when something is unread ("2 of 5 unread", "unread"), as the row draws it,
		// lower case after the comma.
		let mark = match row.unread_count {
			0 => String::new(),
			unread => {
				let words = kite_glass::read_mark::read_mark_label(unread, row.message_count);
				format!(", {}", words.trim_end_matches('.').to_lowercase())
			}
		};
		let label = format!("{}, {}, {date}{mark}", row.sender, row.subject);
		ListRow {
			sender: row.sender.clone().into(),
			subject: row.subject.clone().into(),
			snippet: row.snippet.clone().into(),
			date: date.into(),
			count: (row.message_count > 1).then(|| row.message_count.to_string().into()),
			label: label.into(),
			row,
		}
	}
}

pub struct ConversationSource {
	keys: Vec<i64>,
	rows: Vec<Option<ListRow>>,
	pub selected: Option<usize>,
	pub scroll: UniformListScrollHandle,
	/// The moment the rows' dates were written for (they say "Mon" or "14:05" relative to it).
	now: i64,
}

impl ConversationSource {
	pub fn new() -> Self {
		Self {
			keys: Vec::new(),
			rows: Vec::new(),
			selected: None,
			scroll: UniformListScrollHandle::new(),
			now: dates::now(),
		}
	}

	pub fn len(&self) -> usize {
		self.keys.len()
	}

	pub fn is_empty(&self) -> bool {
		self.keys.is_empty()
	}

	/// Another list: back to the top, nothing selected.
	pub fn replace(&mut self, keys: Vec<i64>) {
		self.now = dates::now();
		self.rows = vec![None; keys.len()];
		self.keys = keys;
		self.selected = None;
		self.scroll.scroll_to_item(0, ScrollStrategy::Top);
	}

	/// The same list after a sync: rows are read again, the selection follows its conversation, the scroll stays.
	/// A conversation whose row was read is found by `key_of` (its mailbox, thread and folder): the store keys it
	/// anew when it leaves its folder and comes back (an action undone), and may give its old key to another.
	pub fn refresh(&mut self, keys: Vec<i64>, key_of: impl FnOnce(&ConversationRow) -> Option<i64>) {
		self.now = dates::now();
		let selected = match self.selected.and_then(|index| self.row(index)) {
			Some(row) => key_of(row),
			None => self.selected_key(),
		};
		self.rows = vec![None; keys.len()];
		self.keys = keys;
		self.selected = selected.and_then(|key| self.index_of(key));
	}

	/// A search's result: its keys, with the rows the search thread read. A new search (`from_top`) starts at the
	/// top; either way rows already read for a key that stays are kept when `keep_rows` (typing on changes which
	/// conversations match, not what they say), and the selection follows its conversation.
	pub fn show_results(&mut self, keys: Vec<i64>, rows: Vec<ConversationRow>, from_top: bool, keep_rows: bool) {
		let selected = self.selected_key();
		let mut known: HashMap<i64, ListRow> = HashMap::new();
		if keep_rows {
			for row in self.rows.drain(..).flatten() {
				known.insert(row.row.key, row);
			}
		}
		let now = self.now;
		for row in rows {
			known.insert(row.key, ListRow::new(row, now));
		}
		self.rows = keys.iter().map(|key| known.remove(key)).collect();
		self.keys = keys;
		self.selected = selected.and_then(|key| self.index_of(key));
		if from_top {
			self.scroll.scroll_to_item(0, ScrollStrategy::Top);
		}
	}

	/// Takes a row out at once (a triage action took it out of the list); the selection stays on its conversation,
	/// or, when it was this one, on the row that takes its place (the caller chooses).
	pub fn remove(&mut self, index: usize) {
		if index >= self.keys.len() {
			return;
		}
		self.keys.remove(index);
		self.rows.remove(index);
		self.selected = match self.selected {
			Some(selected) if selected > index => Some(selected - 1),
			Some(selected) if selected == index => None,
			other => other,
		};
	}

	/// Puts a row back where it was (an action undone before the engine said so), the selection following its
	/// conversation.
	pub fn insert(&mut self, index: usize, row: ConversationRow) {
		if self.keys.contains(&row.key) {
			return;
		}
		let index = index.min(self.keys.len());
		self.selected = self.selected.map(|selected| if selected >= index { selected + 1 } else { selected });
		self.keys.insert(index, row.key);
		self.rows.insert(index, Some(ListRow::new(row, self.now)));
	}

	fn selected_key(&self) -> Option<i64> {
		self.selected.and_then(|index| self.keys.get(index).copied())
	}

	pub fn key(&self, index: usize) -> Option<i64> {
		self.keys.get(index).copied()
	}

	pub fn index_of(&self, key: i64) -> Option<usize> {
		self.keys.iter().position(|candidate| *candidate == key)
	}

	pub fn row(&self, index: usize) -> Option<&ConversationRow> {
		self.list_row(index).map(|row| &row.row)
	}

	pub fn list_row(&self, index: usize) -> Option<&ListRow> {
		self.rows.get(index).and_then(Option::as_ref)
	}

	/// Changes a row's data and builds its text again.
	pub fn update_row(&mut self, index: usize, update: impl FnOnce(&mut ConversationRow)) {
		let now = self.now;
		if let Some(Some(row)) = self.rows.get_mut(index) {
			let mut data = row.row.clone();
			update(&mut data);
			*row = ListRow::new(data, now);
		}
	}

	/// Makes sure the rows of `start..end` (and the next half page) are read.
	pub fn ensure(&mut self, store: &Store, start: usize, end: usize) {
		if self.keys.is_empty() {
			return;
		}
		let last = (end + PAGE / 2).min(self.keys.len());
		let mut page = start / PAGE;
		while page * PAGE < last {
			let from = page * PAGE;
			let to = ((page + 1) * PAGE).min(self.keys.len());
			if self.rows[from..to].iter().any(Option::is_none)
				&& let Ok(rows) = store.conversations(&self.keys[from..to])
			{
				let mut by_key: HashMap<i64, ConversationRow> = rows.into_iter().map(|row| (row.key, row)).collect();
				for index in from..to {
					if self.rows[index].is_none() {
						self.rows[index] = by_key.remove(&self.keys[index]).map(|row| ListRow::new(row, self.now));
					}
				}
			}
			page += 1;
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn row(key: i64, thread: &str) -> ConversationRow {
		ConversationRow {
			key,
			mailbox_key: 1,
			thread_id: thread.into(),
			folder: "inbox".into(),
			subject: "Subject".into(),
			sender: "Ann".into(),
			snippet: String::new(),
			latest_at: 0,
			message_count: 1,
			unread_count: 0,
			starred: false,
			has_attachment: false,
		}
	}

	#[test]
	fn the_selection_follows_a_conversation_the_store_keyed_anew() {
		let mut list = ConversationSource::new();
		list.replace(vec![2]);
		// ⌘Z put the conversation back under the key it had; the engine moves it back under a new one.
		list.insert(0, row(1, "t1"));
		list.selected = Some(0);
		list.refresh(vec![3, 2], |gone| (gone.thread_id == "t1").then_some(3));
		assert_eq!(list.selected, Some(0));
		assert_eq!(list.key(0), Some(3));

		// Its old key given to another conversation listed too: the selection stays with this one.
		let mut list = ConversationSource::new();
		list.replace(vec![2]);
		list.insert(0, row(1, "t1"));
		list.selected = Some(0);
		list.refresh(vec![1, 3, 2], |gone| (gone.thread_id == "t1").then_some(3));
		assert_eq!(list.key(list.selected.unwrap()), Some(3));

		// A conversation that is really gone takes the selection with it, never to the holder of its old key.
		let mut list = ConversationSource::new();
		list.replace(vec![2]);
		list.insert(0, row(1, "t1"));
		list.selected = Some(0);
		list.refresh(vec![1, 2], |_| None);
		assert_eq!(list.selected, None);
	}

	#[test]
	fn a_row_says_its_read_mark_in_lower_case() {
		let label = |unread: i64, total: i64| {
			ListRow::new(ConversationRow { unread_count: unread, message_count: total, ..row(1, "t1") }, 0).label
		};
		assert!(!label(0, 1).contains("unread"));
		assert!(label(1, 1).ends_with(", unread"), "{}", label(1, 1));
		assert!(label(2, 5).ends_with(", 2 of 5 unread"), "{}", label(2, 5));
	}
}
