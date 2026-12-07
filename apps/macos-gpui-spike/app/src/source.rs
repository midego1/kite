//! One list's data: every conversation id of the folder (integers, newest first) and the rows read so far, by page
//! of 100 by primary key. Rows are read when the list asks for a range (one page of read-ahead), on the UI thread:
//! a page is a fraction of a millisecond, so there is no background reader as in the Swift spike.

use gpui::{ScrollStrategy, UniformListScrollHandle};
use kite_spike_core::models::ConversationRow;
use kite_spike_core::store::Store;

pub const PAGE: usize = 100;

pub struct ConversationSource {
	pub mailbox_id: Option<i64>,
	pub ids: Vec<i64>,
	rows: Vec<Option<ConversationRow>>,
	pub selected: Option<usize>,
	pub scroll: UniformListScrollHandle,
}

impl ConversationSource {
	pub fn new(mailbox_id: Option<i64>) -> Self {
		Self { mailbox_id, ids: Vec::new(), rows: Vec::new(), selected: None, scroll: UniformListScrollHandle::new() }
	}

	pub fn len(&self) -> usize {
		self.ids.len()
	}

	/// New ids (a folder or mailbox switch): rows are read again as the list asks for them; back to the top.
	pub fn replace(&mut self, ids: Vec<i64>) {
		self.rows = vec![None; ids.len()];
		self.ids = ids;
		self.selected = None;
		self.scroll.scroll_to_item(0, ScrollStrategy::Top);
	}

	/// Search results arrive with their rows.
	pub fn replace_with_rows(&mut self, rows: Vec<ConversationRow>) {
		self.ids = rows.iter().map(|row| row.id).collect();
		self.rows = rows.into_iter().map(Some).collect();
		self.selected = None;
		self.scroll.scroll_to_item(0, ScrollStrategy::Top);
	}

	pub fn row(&self, index: usize) -> Option<&ConversationRow> {
		self.rows.get(index).and_then(Option::as_ref)
	}

	pub fn update_row(&mut self, index: usize, update: impl FnOnce(&mut ConversationRow)) {
		if let Some(Some(row)) = self.rows.get_mut(index) {
			update(row);
		}
	}

	/// Makes sure the rows of `range` (and the next page) are read.
	pub fn ensure(&mut self, store: &Store, start: usize, end: usize) {
		if self.ids.is_empty() {
			return;
		}
		let last = (end + PAGE / 2).min(self.ids.len());
		let mut page = start / PAGE;
		while page * PAGE < last {
			let from = page * PAGE;
			let to = ((page + 1) * PAGE).min(self.ids.len());
			if self.rows[from..to].iter().any(Option::is_none)
				&& let Ok(rows) = store.conversations(&self.ids[from..to])
			{
				let mut by_id: std::collections::HashMap<i64, ConversationRow> =
					rows.into_iter().map(|row| (row.id, row)).collect();
				for index in from..to {
					if self.rows[index].is_none() {
						self.rows[index] = by_id.remove(&self.ids[index]);
					}
				}
			}
			page += 1;
		}
	}
}
