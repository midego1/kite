//! The outbox (PLAN.md, section 2.4): changes made here that the server has not confirmed yet. It is a database of
//! its own, next to the cache, because the cache may be deleted and filled again at any time and this holds the only
//! copy of what the user did. Phase 2 queues one kind of change, a message's read state; later phases add the rest.

use std::collections::HashSet;
use std::path::Path;
use std::time::Duration;

use rusqlite::{Connection, OpenFlags, params};

pub type Result<T> = rusqlite::Result<T>;

const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS action (
  key INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  email_id TEXT NOT NULL,
  value INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  UNIQUE (kind, email_id)
);";

/// A change waiting for the server.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Action {
	pub key: i64,
	pub kind: ActionKind,
	pub email_id: String,
	pub value: bool,
	pub attempts: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ActionKind {
	/// The `$seen` keyword.
	Seen,
}

impl ActionKind {
	fn raw(self) -> &'static str {
		match self {
			ActionKind::Seen => "seen",
		}
	}

	fn from_raw(raw: &str) -> Option<ActionKind> {
		match raw {
			"seen" => Some(ActionKind::Seen),
			_ => None,
		}
	}
}

/// How many times an action is sent before it is given up (the next sync then shows the server's state again).
pub const MAX_ATTEMPTS: i64 = 8;

pub struct Outbox {
	conn: Connection,
}

impl Outbox {
	pub fn open(path: &Path) -> Result<Outbox> {
		let conn = Connection::open_with_flags(
			path,
			OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
		)?;
		conn.busy_timeout(Duration::from_secs(5))?;
		conn.pragma_update(None, "journal_mode", "WAL")?;
		conn.pragma_update(None, "synchronous", "FULL")?;
		conn.execute_batch(SCHEMA)?;
		Ok(Outbox { conn })
	}

	/// Queues setting the read state of messages; a newer change to the same message replaces the older.
	pub fn queue_seen(&self, ids: &[String], seen: bool, now: i64) -> Result<()> {
		let transaction = self.conn.unchecked_transaction()?;
		{
			let mut insert = transaction.prepare_cached(
				"INSERT INTO action (kind, email_id, value, created_at) VALUES (?4, ?1, ?2, ?3)
				 ON CONFLICT (kind, email_id) DO UPDATE SET value = excluded.value, created_at = excluded.created_at,
				   attempts = 0, last_error = NULL",
			)?;
			for id in ids {
				insert.execute(params![id, seen, now, ActionKind::Seen.raw()])?;
			}
		}
		transaction.commit()
	}

	/// Every waiting action, oldest first.
	pub fn pending(&self) -> Result<Vec<Action>> {
		let mut statement =
			self.conn.prepare_cached("SELECT key, kind, email_id, value, attempts FROM action ORDER BY key")?;
		let rows = statement.query_map([], |row| {
			let kind: String = row.get(1)?;
			Ok((row.get(0)?, kind, row.get(2)?, row.get(3)?, row.get(4)?))
		})?;
		let mut actions = Vec::new();
		for row in rows {
			let (key, kind, email_id, value, attempts): (i64, String, String, bool, i64) = row?;
			if let Some(kind) = ActionKind::from_raw(&kind) {
				actions.push(Action { key, kind, email_id, value, attempts });
			}
		}
		Ok(actions)
	}

	/// The messages whose read state waits here: a sync keeps their local state.
	pub fn pending_seen_ids(&self) -> Result<HashSet<String>> {
		let mut statement = self.conn.prepare_cached("SELECT email_id FROM action WHERE kind = 'seen'")?;
		let rows = statement.query_map([], |row| row.get(0))?;
		rows.collect()
	}

	/// Removes actions the server confirmed (or refused for good). Only the version sent is removed: a newer change
	/// queued meanwhile stays.
	pub fn done(&self, actions: &[&Action]) -> Result<()> {
		let mut statement = self.conn.prepare_cached("DELETE FROM action WHERE key = ?1 AND value = ?2")?;
		for action in actions {
			statement.execute(params![action.key, action.value])?;
		}
		Ok(())
	}

	/// Records a failed attempt; an action that failed [`MAX_ATTEMPTS`] times is given up.
	pub fn failed(&self, actions: &[&Action], error: &str) -> Result<()> {
		let mut statement =
			self.conn.prepare_cached("UPDATE action SET attempts = attempts + 1, last_error = ?2 WHERE key = ?1")?;
		for action in actions {
			statement.execute(params![action.key, error])?;
		}
		self.conn.execute("DELETE FROM action WHERE attempts >= ?1", params![MAX_ATTEMPTS])?;
		Ok(())
	}

	pub fn len(&self) -> Result<i64> {
		self.conn.query_row("SELECT count(*) FROM action", [], |row| row.get(0))
	}

	pub fn is_empty(&self) -> Result<bool> {
		Ok(self.len()? == 0)
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn actions_wait_until_confirmed() {
		let dir = std::env::temp_dir().join(format!("kite-outbox-{}", std::process::id()));
		let _ = std::fs::remove_dir_all(&dir);
		std::fs::create_dir_all(&dir).unwrap();
		let outbox = Outbox::open(&dir.join("outbox.sqlite")).unwrap();
		outbox.queue_seen(&["e1".into(), "e2".into()], true, 10).unwrap();
		outbox.queue_seen(&["e1".into()], true, 11).unwrap();
		assert_eq!(outbox.len().unwrap(), 2, "one action per message");
		assert_eq!(outbox.pending_seen_ids().unwrap(), HashSet::from(["e1".to_string(), "e2".to_string()]));

		let pending = outbox.pending().unwrap();
		// A change queued after the send is not removed by the confirmation of the older one.
		outbox.queue_seen(&["e2".into()], false, 12).unwrap();
		outbox.done(&pending.iter().collect::<Vec<_>>()).unwrap();
		let left = outbox.pending().unwrap();
		assert_eq!(left.len(), 1);
		assert_eq!((left[0].email_id.as_str(), left[0].value), ("e2", false));

		for _ in 0..MAX_ATTEMPTS {
			outbox.failed(&[&left[0]], "offline").unwrap();
		}
		assert!(outbox.is_empty().unwrap(), "given up after MAX_ATTEMPTS");

		// It survives a reopen.
		outbox.queue_seen(&["e3".into()], true, 13).unwrap();
		drop(outbox);
		assert_eq!(Outbox::open(&dir.join("outbox.sqlite")).unwrap().len().unwrap(), 1);
		let _ = std::fs::remove_dir_all(dir);
	}
}
