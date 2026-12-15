//! One list's data (from the spike's `source.rs`): every conversation key of the list (integers, newest first) and
//! the rows read so far, by page of 100 by primary key. Rows are read when the list asks for a range (one page of
//! read-ahead), on the UI thread: a page is a fraction of a millisecond.

use gpui::{ScrollStrategy, UniformListScrollHandle};
use kite_core::models::ConversationRow;
use kite_core::store::Store;

pub const PAGE: usize = 100;

pub struct ConversationSource {
	keys: Vec<i64>,
	rows: Vec<Option<ConversationRow>>,
	pub selected: Option<usize>,
	pub scroll: UniformListScrollHandle,
}

impl ConversationSource {
	pub fn new() -> Self {
		Self { keys: Vec::new(), rows: Vec::new(), selected: None, scroll: UniformListScrollHandle::new() }
	}

	pub fn len(&self) -> usize {
		self.keys.len()
	}

	pub fn is_empty(&self) -> bool {
		self.keys.is_empty()
	}

	/// Another list: back to the top, nothing selected.
	pub fn replace(&mut self, keys: Vec<i64>) {
		self.rows = vec![None; keys.len()];
		self.keys = keys;
		self.selected = None;
		self.scroll.scroll_to_item(0, ScrollStrategy::Top);
	}

	/// The same list after a sync: rows are read again, the selection follows its conversation, the scroll stays.
	pub fn refresh(&mut self, keys: Vec<i64>) {
		let selected = self.selected.and_then(|index| self.keys.get(index).copied());
		self.rows = vec![None; keys.len()];
		self.keys = keys;
		self.selected = selected.and_then(|key| self.index_of(key));
	}

	pub fn key(&self, index: usize) -> Option<i64> {
		self.keys.get(index).copied()
	}

	pub fn index_of(&self, key: i64) -> Option<usize> {
		self.keys.iter().position(|candidate| *candidate == key)
	}

	pub fn row(&self, index: usize) -> Option<&ConversationRow> {
		self.rows.get(index).and_then(Option::as_ref)
	}

	pub fn update_row(&mut self, index: usize, update: impl FnOnce(&mut ConversationRow)) {
		if let Some(Some(row)) = self.rows.get_mut(index) {
			update(row);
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
				let mut by_key: std::collections::HashMap<i64, ConversationRow> =
					rows.into_iter().map(|row| (row.key, row)).collect();
				for index in from..to {
					if self.rows[index].is_none() {
						self.rows[index] = by_key.remove(&self.keys[index]);
					}
				}
			}
			page += 1;
		}
	}
}
