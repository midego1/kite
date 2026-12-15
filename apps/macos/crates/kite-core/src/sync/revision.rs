//! Kite's JMAP state string (PLAN.md, section 2.3). Until the server keeps a change log (B2), every `/changes`
//! method answers `cannotCalculateChanges`, and the state is a JSON list with one entry per Kite mailbox the account
//! can read: `[id, permission, localPart, hostname, displayName, revision]`, sorted by id. Every message and folder
//! write bumps its mailbox's revision, so comparing two states says which mailboxes changed.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;

/// One mailbox's entry: everything but the id, as one comparable value.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Entry {
	/// Permission, address and display name: a change there changes the mailbox list (Mailbox/get again).
	shape: String,
	revision: i64,
}

/// A parsed state string.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Revisions(BTreeMap<String, Entry>);

/// What changed between two states.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct StateChange {
	/// Mailboxes whose mail changed (or that are new), by Kite mailbox id.
	pub changed: BTreeSet<String>,
	/// A mailbox appeared, left, or changed its address, name or permission: the mailbox list must be read again.
	pub mailboxes: bool,
}

impl StateChange {
	pub fn is_empty(&self) -> bool {
		self.changed.is_empty() && !self.mailboxes
	}
}

impl Revisions {
	/// Parses a state string; None when it is not Kite's revision list (another server, or B2's opaque states).
	pub fn parse(state: &str) -> Option<Revisions> {
		let value: Value = serde_json::from_str(state).ok()?;
		let mut map = BTreeMap::new();
		for entry in value.as_array()? {
			let fields = entry.as_array()?;
			let id = fields.first()?.as_str()?.to_string();
			let revision = fields.last()?.as_i64()?;
			let shape = serde_json::to_string(&fields[1..fields.len() - 1]).ok()?;
			map.insert(id, Entry { shape, revision });
		}
		Some(Revisions(map))
	}

	/// The mailboxes of `newer` whose revision differs from this one's, and whether the mailbox list changed.
	pub fn compare(&self, newer: &Revisions) -> StateChange {
		let mut change = StateChange::default();
		for (id, entry) in &newer.0 {
			match self.0.get(id) {
				Some(old) if old == entry => {}
				Some(old) => {
					if old.shape != entry.shape {
						change.mailboxes = true;
					}
					if old.revision != entry.revision {
						change.changed.insert(id.clone());
					}
				}
				None => {
					change.mailboxes = true;
					change.changed.insert(id.clone());
				}
			}
		}
		if self.0.keys().any(|id| !newer.0.contains_key(id)) {
			change.mailboxes = true;
		}
		change
	}
}

/// What changed from `old` to `new`; when either is not a revision list, everything counts as changed.
pub fn compare(old: &str, new: &str, all: impl Iterator<Item = String>) -> StateChange {
	if old == new {
		return StateChange::default();
	}
	match (Revisions::parse(old), Revisions::parse(new)) {
		(Some(old), Some(new)) => old.compare(&new),
		_ => StateChange { changed: all.collect(), mailboxes: true },
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn state(entries: &[(&str, &str, i64)]) -> String {
		let list: Vec<Value> = entries
			.iter()
			.map(|(id, name, revision)| serde_json::json!([id, "full", "me", "kite.example", name, revision]))
			.collect();
		serde_json::to_string(&list).unwrap()
	}

	#[test]
	fn revisions_say_which_mailboxes_changed() {
		let old = state(&[("a", "Ada", 3), ("b", "Team", 7)]);
		assert!(compare(&old, &old, std::iter::empty()).is_empty());

		let new = state(&[("a", "Ada", 4), ("b", "Team", 7)]);
		let change = compare(&old, &new, std::iter::empty());
		assert_eq!(change.changed, BTreeSet::from(["a".to_string()]));
		assert!(!change.mailboxes);

		let renamed = state(&[("a", "Ada L.", 3), ("b", "Team", 7)]);
		let change = compare(&old, &renamed, std::iter::empty());
		assert!(change.mailboxes && change.changed.is_empty());

		let added = state(&[("a", "Ada", 3), ("b", "Team", 7), ("c", "New", 0)]);
		let change = compare(&old, &added, std::iter::empty());
		assert!(change.mailboxes);
		assert_eq!(change.changed, BTreeSet::from(["c".to_string()]));

		let removed = state(&[("a", "Ada", 3)]);
		assert!(compare(&old, &removed, std::iter::empty()).mailboxes);
	}

	#[test]
	fn an_opaque_state_changes_everything() {
		let change = compare("abc", "def", ["a".to_string(), "b".to_string()].into_iter());
		assert!(change.mailboxes);
		assert_eq!(change.changed.len(), 2);
		assert!(compare("same", "same", std::iter::empty()).is_empty());
	}
}
