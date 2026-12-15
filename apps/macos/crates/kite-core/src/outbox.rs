//! The outbox (PLAN.md, section 2.4): changes made here that the server has not confirmed yet. It is a database of
//! its own, next to the cache, because the cache may be deleted and filled again at any time and this holds the only
//! copy of what the user did.
//!
//! One outbox for every domain (PLAN.md 7.7): an action has a `kind` (`mail.seen` now; `calendar.*` and `drive.*`
//! later), the server id it changes (`target`) and a JSON `payload`. A newer change to the same kind and target
//! replaces the older, and a confirmation only removes the version that was sent.

use std::collections::HashSet;
use std::path::Path;
use std::time::Duration;

use rusqlite::{Connection, OpenFlags, params};
use serde_json::Value;

pub type Result<T> = rusqlite::Result<T>;

/// The outbox's schema version (`user_version`). Bump it with a migration once a build has shipped.
const VERSION: i64 = 1;

const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS action (
  key INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,
  target TEXT NOT NULL,
  payload TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  UNIQUE (kind, target)
);";

/// Setting a message's `$seen` keyword; the payload is `true` or `false`.
pub const MAIL_SEEN: &str = "mail.seen";

/// A change waiting for the server.
#[derive(Clone, Debug, PartialEq)]
pub struct Action {
	pub key: i64,
	pub kind: String,
	pub target: String,
	pub payload: Value,
	/// Raised each time a newer change replaces this one.
	pub version: i64,
	pub attempts: i64,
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
		conn.pragma_update(None, "user_version", VERSION)?;
		Ok(Outbox { conn })
	}

	/// Queues changes of one kind; a newer change to the same target replaces the older.
	pub fn queue(&self, kind: &str, changes: &[(String, Value)], now: i64) -> Result<()> {
		let transaction = self.conn.unchecked_transaction()?;
		{
			let mut insert = transaction.prepare_cached(
				"INSERT INTO action (kind, target, payload, created_at) VALUES (?1, ?2, ?3, ?4)
				 ON CONFLICT (kind, target) DO UPDATE SET payload = excluded.payload, version = action.version + 1,
				   created_at = excluded.created_at, attempts = 0, last_error = NULL",
			)?;
			for (target, payload) in changes {
				insert.execute(params![kind, target, payload.to_string(), now])?;
			}
		}
		transaction.commit()
	}

	/// Every waiting action, oldest first.
	pub fn pending(&self) -> Result<Vec<Action>> {
		let mut statement = self
			.conn
			.prepare_cached("SELECT key, kind, target, payload, version, attempts FROM action ORDER BY key")?;
		let rows = statement.query_map([], |row| {
			let payload: String = row.get(3)?;
			Ok(Action {
				key: row.get(0)?,
				kind: row.get(1)?,
				target: row.get(2)?,
				payload: serde_json::from_str(&payload).unwrap_or(Value::Null),
				version: row.get(4)?,
				attempts: row.get(5)?,
			})
		})?;
		rows.collect()
	}

	/// The targets of one kind that wait here: a sync keeps their local state.
	pub fn pending_targets(&self, kind: &str) -> Result<HashSet<String>> {
		let mut statement = self.conn.prepare_cached("SELECT target FROM action WHERE kind = ?1")?;
		let rows = statement.query_map(params![kind], |row| row.get(0))?;
		rows.collect()
	}

	/// Removes actions the server confirmed (or refused for good). Only the version sent is removed: a newer change
	/// queued meanwhile stays.
	pub fn done(&self, actions: &[&Action]) -> Result<()> {
		let mut statement = self.conn.prepare_cached("DELETE FROM action WHERE key = ?1 AND version = ?2")?;
		for action in actions {
			statement.execute(params![action.key, action.version])?;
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
	use serde_json::json;

	use super::*;

	#[test]
	fn actions_wait_until_confirmed() {
		let dir = std::env::temp_dir().join(format!("kite-outbox-{}", std::process::id()));
		let _ = std::fs::remove_dir_all(&dir);
		std::fs::create_dir_all(&dir).unwrap();
		let outbox = Outbox::open(&dir.join("outbox.sqlite")).unwrap();
		outbox.queue(MAIL_SEEN, &[("e1".into(), json!(true)), ("e2".into(), json!(true))], 10).unwrap();
		outbox.queue(MAIL_SEEN, &[("e1".into(), json!(true))], 11).unwrap();
		outbox.queue("drive.rename", &[("e1".into(), json!({ "name": "x" }))], 11).unwrap();
		assert_eq!(outbox.len().unwrap(), 3, "one action per kind and target");
		assert_eq!(outbox.pending_targets(MAIL_SEEN).unwrap(), HashSet::from(["e1".to_string(), "e2".to_string()]));

		let pending = outbox.pending().unwrap();
		// A change queued after the send is not removed by the confirmation of the older one.
		outbox.queue(MAIL_SEEN, &[("e2".into(), json!(false))], 12).unwrap();
		outbox.done(&pending.iter().collect::<Vec<_>>()).unwrap();
		let left = outbox.pending().unwrap();
		assert_eq!(left.len(), 1);
		assert_eq!((left[0].target.as_str(), &left[0].payload), ("e2", &json!(false)));

		for _ in 0..MAX_ATTEMPTS {
			outbox.failed(&[&left[0]], "offline").unwrap();
		}
		assert!(outbox.is_empty().unwrap(), "given up after MAX_ATTEMPTS");

		// It survives a reopen.
		outbox.queue(MAIL_SEEN, &[("e3".into(), json!(true))], 13).unwrap();
		drop(outbox);
		assert_eq!(Outbox::open(&dir.join("outbox.sqlite")).unwrap().len().unwrap(), 1);
		let _ = std::fs::remove_dir_all(dir);
	}
}
