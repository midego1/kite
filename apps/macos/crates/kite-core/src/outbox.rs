//! The outbox (PLAN.md, sections 2.4 and 7.7): changes made here that the server has not confirmed yet. It is a
//! database of its own, next to the cache, because the cache may be deleted and filled again at any time and this
//! holds the only copy of what the user did.
//!
//! One outbox for every domain. A row has:
//! - `kind` (`mail.seen`, later `calendar.create`, `calendar.update`, …); its domain is the part before the first dot;
//! - `entity_id`, the message or event it changes, and `client_id`, the id the server recognises a replay by (made
//!   here, never reused);
//! - `seq`, strictly increasing per domain and entity: the rows of one entity are sent in order, and one that waits
//!   or fails holds back only its own entity's later rows;
//! - `payload` (JSON), `step` (how far a request of several steps got), `attempts`, `last_error` and
//!   `next_attempt_at` (each row backs off on its own).
//!
//! The mail fields merge ([`Outbox::queue_field`]: `mail.seen`, `mail.flagged` and `mail.move`): a newer value of a
//! message's field replaces the waiting one, a value back to where it started drops it (read, then unread: nothing to
//! send), and a confirmation only removes the version that was sent. Every other kind is appended ([`Outbox::push`]).

use std::collections::HashSet;
use std::path::Path;
use std::time::Duration;

use rusqlite::{Connection, OpenFlags, OptionalExtension, params};
use serde_json::{Value, json};

pub type Result<T> = rusqlite::Result<T>;

/// The outbox's schema version (`user_version`). Bump it with a migration once a build has shipped.
const VERSION: i64 = 1;

const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS action (
  key INTEGER PRIMARY KEY,
  domain TEXT NOT NULL,
  kind TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  client_id TEXT NOT NULL UNIQUE,
  seq INTEGER NOT NULL,
  payload TEXT NOT NULL,
  step TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  UNIQUE (domain, entity_id, seq)
);
CREATE INDEX IF NOT EXISTS action_kind_idx ON action(kind, entity_id);";

/// Setting a message's `$seen` keyword. The entity is the message's JMAP id; the payload is `{"value", "from"}`
/// ([`Outbox::queue_field`]), or a bare `true`/`false` from a build before that.
pub const MAIL_SEEN: &str = "mail.seen";
/// Setting a message's `$flagged` keyword (the star): `{"value": bool, "from": bool}`.
pub const MAIL_FLAGGED: &str = "mail.flagged";
/// Moving a message to another JMAP mailbox of its Kite mailbox (archive, trash, spam, a folder):
/// `{"value": "<to>", "from": "<from>"}`, sent as one `mailboxIds` patch.
pub const MAIL_MOVE: &str = "mail.move";
/// Deleting a message for good (`Email/set` destroy, from Trash, Spam or Drafts): `{"from": "<its JMAP mailbox>"}`.
/// It waits [`DESTROY_GRACE`] before it is sent, so it can still be undone.
pub const MAIL_DESTROY: &str = "mail.destroy";
/// Seconds a deletion for good waits in the outbox before it goes: the time its Undo has.
pub const DESTROY_GRACE: i64 = 10;
/// The `step` of an action whose request went out at least once and may have been done (no answer came back, or the
/// server failed on it): it is never dropped by a merge, only sent again with its newest value.
pub const SENT: &str = "sent";

/// Which messages have a change of each mail kind waiting ([`Outbox::pending_mail`]): a sync keeps their local
/// state of that field (PLAN.md 2.4).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PendingMail {
	pub seen: HashSet<String>,
	pub flagged: HashSet<String>,
	pub moved: HashSet<String>,
	pub destroyed: HashSet<String>,
}

impl PendingMail {
	/// Anything waits for the message.
	pub fn any(&self, id: &str) -> bool {
		self.seen.contains(id) || self.flagged.contains(id) || self.moved.contains(id) || self.destroyed.contains(id)
	}

	/// Its place is the local one (a move or a deletion waits).
	pub fn placed(&self, id: &str) -> bool {
		self.moved.contains(id) || self.destroyed.contains(id)
	}
}

/// The value a field change sets (`{"value": …}`, or a bare value from an older build).
pub fn field_value(payload: &Value) -> &Value {
	payload.get("value").unwrap_or(payload)
}

/// A change waiting for the server.
#[derive(Clone, Debug, PartialEq)]
pub struct Action {
	pub key: i64,
	pub kind: String,
	pub entity_id: String,
	pub client_id: String,
	pub seq: i64,
	pub payload: Value,
	pub step: Option<String>,
	/// Raised each time a newer change replaces this one (`mail.seen` only).
	pub version: i64,
	pub attempts: i64,
}

/// How many refusals of its own an action gets before it is given up (the next sync then shows the server's state
/// again). Failures of the whole request (no connection, a server error) never count.
pub const MAX_ATTEMPTS: i64 = 8;

/// How long an action waits after its `attempts`-th refusal: 5 s doubling, at most an hour.
pub fn retry_delay(attempts: i64) -> i64 {
	(5_i64 << attempts.clamp(0, 10)).min(3_600)
}

/// A fresh client id: 128 random bits in hex.
pub fn new_client_id() -> String {
	let mut bytes = [0u8; 16];
	getrandom::fill(&mut bytes).expect("the system's random source");
	bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn domain_of(kind: &str) -> &str {
	kind.split('.').next().unwrap_or(kind)
}

pub struct Outbox {
	conn: Connection,
}

const COLUMNS: &str = "key, kind, entity_id, client_id, seq, payload, step, version, attempts";

fn action(row: &rusqlite::Row<'_>) -> Result<Action> {
	let payload: String = row.get(5)?;
	Ok(Action {
		key: row.get(0)?,
		kind: row.get(1)?,
		entity_id: row.get(2)?,
		client_id: row.get(3)?,
		seq: row.get(4)?,
		payload: serde_json::from_str(&payload).unwrap_or(Value::Null),
		step: row.get(6)?,
		version: row.get(7)?,
		attempts: row.get(8)?,
	})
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
		// A development build before this schema (nothing shipped) made a narrower table: start it again.
		let old: bool = conn
			.query_row("SELECT 1 FROM pragma_table_info('action') WHERE name = 'kind'", [], |_| Ok(true))
			.optional()?
			.is_some()
			&& conn
				.query_row("SELECT 1 FROM pragma_table_info('action') WHERE name = 'entity_id'", [], |_| Ok(true))
				.optional()?
				.is_none();
		if old {
			conn.execute_batch("DROP TABLE action")?;
		}
		conn.execute_batch(SCHEMA)?;
		conn.pragma_update(None, "user_version", VERSION)?;
		Ok(Outbox { conn })
	}

	fn next_seq(transaction: &Connection, domain: &str, entity_id: &str) -> Result<i64> {
		transaction.query_row(
			"SELECT coalesce(max(seq), 0) + 1 FROM action WHERE domain = ?1 AND entity_id = ?2",
			params![domain, entity_id],
			|row| row.get(0),
		)
	}

	/// Queues the latest value of a setting per entity (`mail.seen`): a waiting change of the same kind and entity is
	/// replaced (keeping its place in the entity's order), so only the last one is sent.
	pub fn queue_latest(&self, kind: &str, changes: &[(String, Value)], now: i64) -> Result<()> {
		let domain = domain_of(kind);
		let transaction = self.conn.unchecked_transaction()?;
		for (entity_id, payload) in changes {
			let replaced = transaction.execute(
				"UPDATE action SET payload = ?3, version = version + 1, created_at = ?4, attempts = 0,
				   next_attempt_at = 0, last_error = NULL
				 WHERE kind = ?1 AND entity_id = ?2",
				params![kind, entity_id, payload.to_string(), now],
			)?;
			if replaced == 0 {
				let seq = Outbox::next_seq(&transaction, domain, entity_id)?;
				transaction.execute(
					"INSERT INTO action (domain, kind, entity_id, client_id, seq, payload, created_at)
					 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
					params![domain, kind, entity_id, new_client_id(), seq, payload.to_string(), now],
				)?;
			}
		}
		transaction.commit()
	}

	/// Queues new values of one field of messages (`mail.seen`, `mail.flagged`, `mail.move`), each change
	/// `(message id, value, from)`, `from` being the value the message has now. A change of the same kind waiting for
	/// the message is replaced, keeping its place in the message's order and the `from` it started at; when the new
	/// value is that `from` again, the two cancel out and the waiting one is dropped, unless it may have been done
	/// already ([`SENT`]), when it is sent again with the value back. A change to the value the message already has
	/// is no change. Returns how many actions wait for these messages of this kind afterwards.
	pub fn queue_field(&self, kind: &str, changes: &[(String, Value, Value)], now: i64) -> Result<usize> {
		let transaction = self.conn.unchecked_transaction()?;
		let waiting = Outbox::queue_field_in(&transaction, kind, changes, now)?;
		transaction.commit()?;
		Ok(waiting)
	}

	/// [`Outbox::queue_field`] inside the caller's transaction.
	fn queue_field_in(
		transaction: &Connection,
		kind: &str,
		changes: &[(String, Value, Value)],
		now: i64,
	) -> Result<usize> {
		let domain = domain_of(kind);
		let mut waiting = 0;
		{
			let mut existing = transaction
				.prepare_cached("SELECT key, payload, step FROM action WHERE kind = ?1 AND entity_id = ?2")?;
			let mut replace = transaction.prepare_cached(
				"UPDATE action SET payload = ?2, version = version + 1, created_at = ?3, attempts = 0,
				   next_attempt_at = 0, last_error = NULL
				 WHERE key = ?1",
			)?;
			let mut delete = transaction.prepare_cached("DELETE FROM action WHERE key = ?1")?;
			let mut insert = transaction.prepare_cached(
				"INSERT INTO action (domain, kind, entity_id, client_id, seq, payload, created_at)
				 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
			)?;
			for (entity_id, value, from) in changes {
				let held: Option<(i64, String, Option<String>)> = existing
					.query_row(params![kind, entity_id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
					.optional()?;
				match held {
					Some((key, payload, step)) => {
						let payload: Value = serde_json::from_str(&payload).unwrap_or(Value::Null);
						// A bare value (an older build) has no start: the new value simply replaces it.
						let start = payload.get("from").cloned();
						if start.as_ref() == Some(value) && step.as_deref() != Some(SENT) {
							delete.execute(params![key])?;
							continue;
						}
						// A bare value keeps its start unknown (the value here may be its own, not the server's), so
						// it is never cancelled out.
						let payload = match start {
							Some(start) => json!({ "value": value, "from": start }),
							None => value.clone(),
						};
						replace.execute(params![key, payload.to_string(), now])?;
						waiting += 1;
					}
					None if value == from => {}
					None => {
						let seq = Outbox::next_seq(transaction, domain, entity_id)?;
						let payload = json!({ "value": value, "from": from }).to_string();
						insert.execute(params![domain, kind, entity_id, new_client_id(), seq, payload, now])?;
						waiting += 1;
					}
				}
			}
		}
		Ok(waiting)
	}

	/// Queues deletions for good, each `(message id, list it is deleted from, list it is in)`, due at `due_at`: a
	/// message in another list than the one it is deleted from is moved there first. All of them or none.
	pub fn queue_destroys(&self, destroys: &[(String, Value, Value)], now: i64, due_at: i64) -> Result<()> {
		let transaction = self.conn.unchecked_transaction()?;
		let moves: Vec<(String, Value, Value)> = destroys.iter().filter(|(_, to, from)| to != from).cloned().collect();
		Outbox::queue_field_in(&transaction, MAIL_MOVE, &moves, now)?;
		for (id, from, _) in destroys {
			Outbox::insert_in(&transaction, MAIL_DESTROY, id, &json!({ "from": from }), now, due_at)?;
		}
		transaction.commit()
	}

	/// The waiting action of a kind for a message, if any (a field change: there is at most one).
	pub fn waiting(&self, kind: &str, entity_id: &str) -> Result<Option<Action>> {
		let sql = format!("SELECT {COLUMNS} FROM action WHERE kind = ?1 AND entity_id = ?2 ORDER BY seq LIMIT 1");
		self.conn.prepare_cached(&sql)?.query_row(params![kind, entity_id], action).optional()
	}

	/// Which messages wait for a change of each mail kind, in one read.
	pub fn pending_mail(&self) -> Result<PendingMail> {
		let mut pending = PendingMail::default();
		let mut statement = self.conn.prepare_cached("SELECT kind, entity_id FROM action WHERE domain = 'mail'")?;
		let mut rows = statement.query([])?;
		while let Some(row) = rows.next()? {
			let kind: String = row.get(0)?;
			let id: String = row.get(1)?;
			match kind.as_str() {
				MAIL_SEEN => pending.seen.insert(id),
				MAIL_FLAGGED => pending.flagged.insert(id),
				MAIL_MOVE => pending.moved.insert(id),
				MAIL_DESTROY => pending.destroyed.insert(id),
				_ => false,
			};
		}
		Ok(pending)
	}

	/// How many actions of a domain wait (the title bar's count).
	pub fn count(&self, domain: &str) -> Result<i64> {
		self.conn.query_row("SELECT count(*) FROM action WHERE domain = ?1", params![domain], |row| row.get(0))
	}

	/// Appends an action after everything already waiting for its entity, and returns it.
	pub fn push(&self, kind: &str, entity_id: &str, payload: &Value, now: i64) -> Result<Action> {
		self.insert(kind, entity_id, payload, now, 0)
	}

	/// Appends an action that may not go before `due_at` (a deletion for good, held for its Undo), and returns it.
	/// The action and its deadline are one row written at once: it is never there without its deadline.
	pub fn push_due(&self, kind: &str, entity_id: &str, payload: &Value, now: i64, due_at: i64) -> Result<Action> {
		self.insert(kind, entity_id, payload, now, due_at)
	}

	fn insert(&self, kind: &str, entity_id: &str, payload: &Value, now: i64, due_at: i64) -> Result<Action> {
		let transaction = self.conn.unchecked_transaction()?;
		let action = Outbox::insert_in(&transaction, kind, entity_id, payload, now, due_at)?;
		transaction.commit()?;
		Ok(action)
	}

	fn insert_in(
		transaction: &Connection,
		kind: &str,
		entity_id: &str,
		payload: &Value,
		now: i64,
		due_at: i64,
	) -> Result<Action> {
		let domain = domain_of(kind);
		let seq = Outbox::next_seq(transaction, domain, entity_id)?;
		let client_id = new_client_id();
		transaction.execute(
			"INSERT INTO action (domain, kind, entity_id, client_id, seq, payload, created_at, next_attempt_at)
			 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
			params![domain, kind, entity_id, client_id, seq, payload.to_string(), now, due_at],
		)?;
		let key = transaction.last_insert_rowid();
		Ok(Action {
			key,
			kind: kind.into(),
			entity_id: entity_id.into(),
			client_id,
			seq,
			payload: payload.clone(),
			step: None,
			version: 1,
			attempts: 0,
		})
	}

	/// What a domain may send now: for each entity, its first waiting action, unless that one is backing off (then
	/// nothing of the entity goes). Oldest first.
	pub fn ready(&self, domain: &str, now: i64) -> Result<Vec<Action>> {
		let mut statement = self.conn.prepare_cached(&format!(
			"SELECT {COLUMNS} FROM action a
			 WHERE a.domain = ?1 AND a.next_attempt_at <= ?2
			   AND a.seq = (SELECT min(seq) FROM action b WHERE b.domain = a.domain AND b.entity_id = a.entity_id)
			 ORDER BY a.key"
		))?;
		let rows = statement.query_map(params![domain, now], action)?;
		rows.collect()
	}

	/// Every waiting action of a domain, in order (for a view that shows what is not sent yet).
	pub fn pending(&self, domain: &str) -> Result<Vec<Action>> {
		let mut statement = self
			.conn
			.prepare_cached(&format!("SELECT {COLUMNS} FROM action WHERE domain = ?1 ORDER BY entity_id, seq"))?;
		let rows = statement.query_map(params![domain], action)?;
		rows.collect()
	}

	/// The entities of one kind that wait here: a sync keeps their local state.
	pub fn pending_entities(&self, kind: &str) -> Result<HashSet<String>> {
		let mut statement = self.conn.prepare_cached("SELECT entity_id FROM action WHERE kind = ?1")?;
		let rows = statement.query_map(params![kind], |row| row.get(0))?;
		rows.collect()
	}

	/// The earliest moment an action of the domain is due again (Unix seconds), if any waits.
	pub fn next_due(&self, domain: &str) -> Result<Option<i64>> {
		self.conn
			.query_row("SELECT min(next_attempt_at) FROM action WHERE domain = ?1", params![domain], |row| row.get(0))
	}

	/// Removes actions the server confirmed (or refused for good). Only the version sent is removed: a newer value
	/// queued meanwhile stays.
	pub fn done(&self, actions: &[&Action]) -> Result<()> {
		let mut statement = self.conn.prepare_cached("DELETE FROM action WHERE key = ?1 AND version = ?2")?;
		for action in actions {
			statement.execute(params![action.key, action.version])?;
		}
		Ok(())
	}

	/// Gives actions up whatever their version (the server refused them for good, or their entity is gone).
	pub fn drop_actions(&self, actions: &[&Action]) -> Result<()> {
		let mut statement = self.conn.prepare_cached("DELETE FROM action WHERE key = ?1")?;
		for action in actions {
			statement.execute(params![action.key])?;
		}
		Ok(())
	}

	/// Drops actions by their keys (a change undone before it was sent).
	pub fn drop_keys(&self, keys: &[i64]) -> Result<()> {
		let mut statement = self.conn.prepare_cached("DELETE FROM action WHERE key = ?1")?;
		for key in keys {
			statement.execute(params![key])?;
		}
		Ok(())
	}

	/// Drops everything waiting for an entity (it was deleted on the server meanwhile).
	pub fn drop_entity(&self, domain: &str, entity_id: &str) -> Result<usize> {
		self.conn.execute("DELETE FROM action WHERE domain = ?1 AND entity_id = ?2", params![domain, entity_id])
	}

	/// The server refused these actions themselves (not the whole request): count it, back each off on its own, and
	/// give up an action after [`MAX_ATTEMPTS`]. Returns the actions given up.
	pub fn refused(&self, actions: &[&Action], error: &str, now: i64) -> Result<Vec<Action>> {
		let mut given_up = Vec::new();
		let mut statement = self.conn.prepare_cached(
			"UPDATE action SET attempts = attempts + 1, last_error = ?2, next_attempt_at = ?3 WHERE key = ?1",
		)?;
		for action in actions {
			let attempts = action.attempts + 1;
			if attempts >= MAX_ATTEMPTS {
				given_up.push((*action).clone());
				continue;
			}
			statement.execute(params![action.key, error, now + retry_delay(attempts)])?;
		}
		self.drop_actions(&given_up.iter().collect::<Vec<_>>())?;
		Ok(given_up)
	}

	/// The request did not get through (offline, a server error): note why and wait `delay` seconds, without
	/// counting it against the actions.
	pub fn postpone(&self, actions: &[&Action], error: &str, now: i64, delay: i64) -> Result<()> {
		let mut statement =
			self.conn.prepare_cached("UPDATE action SET last_error = ?2, next_attempt_at = ?3 WHERE key = ?1")?;
		for action in actions {
			statement.execute(params![action.key, error, now + delay])?;
		}
		Ok(())
	}

	/// The action became another errand (a draft's save became its deletion): its payload replaced and its count of
	/// refusals started again, so refusals of the earlier errand never use up the new one's tries.
	pub fn restart(&self, action: &Action, payload: &Value) -> Result<()> {
		self.conn.execute(
			"UPDATE action SET payload = ?2, attempts = 0 WHERE key = ?1",
			params![action.key, payload.to_string()],
		)?;
		Ok(())
	}

	/// Replaces what an action sends (a new id after `ID_TAKEN`, an invitation left out after a refusal), keeping its
	/// place, its client id and its attempts.
	pub fn replace_payload(&self, action: &Action, payload: &Value) -> Result<()> {
		self.conn.execute("UPDATE action SET payload = ?2 WHERE key = ?1", params![action.key, payload.to_string()])?;
		Ok(())
	}

	/// An entity got a new id (the server refused the one made here): its waiting actions follow it, and every
	/// mention of the old id in their payloads becomes the new one (ids made here are random, so the text names
	/// nothing else).
	pub fn rename_entity(&self, domain: &str, old: &str, new: &str) -> Result<()> {
		let transaction = self.conn.unchecked_transaction()?;
		transaction.execute(
			"UPDATE action SET entity_id = ?3 WHERE domain = ?1 AND entity_id = ?2",
			params![domain, old, new],
		)?;
		transaction.execute(
			"UPDATE action SET payload = replace(payload, ?2, ?3) WHERE domain = ?1 AND instr(payload, ?2) > 0",
			params![domain, old, new],
		)?;
		transaction.commit()
	}

	/// An action still waiting, by its client id (unlike its key, never used again for another action).
	pub fn by_client_id(&self, client_id: &str) -> Result<Option<Action>> {
		let sql = format!("SELECT {COLUMNS} FROM action WHERE client_id = ?1");
		self.conn.query_row(&sql, params![client_id], action).optional()
	}

	/// Whether an action is still waiting (not confirmed, refused for good or dropped).
	pub fn contains(&self, key: i64) -> Result<bool> {
		Ok(self.conn.query_row("SELECT 1 FROM action WHERE key = ?1", params![key], |_| Ok(())).optional()?.is_some())
	}

	/// Whether anything waits for an entity.
	pub fn has_entity(&self, domain: &str, entity_id: &str) -> Result<bool> {
		Ok(self
			.conn
			.query_row(
				"SELECT 1 FROM action WHERE domain = ?1 AND entity_id = ?2 LIMIT 1",
				params![domain, entity_id],
				|_| Ok(()),
			)
			.optional()?
			.is_some())
	}

	/// Drops everything a domain has waiting (its module is gone for this sign-in).
	pub fn drop_domain(&self, domain: &str) -> Result<usize> {
		self.conn.execute("DELETE FROM action WHERE domain = ?1", params![domain])
	}

	/// Records how far an action of several requests got, so a replay after a restart goes on from there.
	pub fn set_step(&self, action: &Action, step: &str) -> Result<()> {
		self.conn.execute("UPDATE action SET step = ?2 WHERE key = ?1", params![action.key, step])?;
		Ok(())
	}

	/// Takes back deletions for good not sent yet: drops them and queues their messages' moves back, each
	/// `(message id, value to go back to, value now)`, all at once or none.
	pub fn take_back_destroys(&self, destroys: &[&Action], moves: &[(String, Value, Value)], now: i64) -> Result<()> {
		let transaction = self.conn.unchecked_transaction()?;
		{
			let mut delete = transaction.prepare_cached("DELETE FROM action WHERE key = ?1")?;
			for action in destroys {
				delete.execute(params![action.key])?;
			}
		}
		Outbox::queue_field_in(&transaction, MAIL_MOVE, moves, now)?;
		transaction.commit()
	}

	/// Sets (or, with `None`, clears) the step of these actions, all in one statement.
	pub fn set_steps(&self, actions: &[&Action], step: Option<&str>) -> Result<()> {
		let keys = json!(actions.iter().map(|action| action.key).collect::<Vec<_>>()).to_string();
		self.conn.execute(
			"UPDATE action SET step = ?2 WHERE key IN (SELECT value FROM json_each(?1))",
			params![keys, step],
		)?;
		Ok(())
	}

	/// Runs SQL on the outbox's connection (a test makes a write fail with a temporary trigger).
	#[cfg(test)]
	pub fn execute_for_test(&self, sql: &str) -> Result<()> {
		self.conn.execute_batch(sql)
	}

	/// Makes every waiting action due now (tests stand in for the time passing).
	#[cfg(test)]
	pub fn make_due(&self) -> Result<()> {
		self.conn.execute("UPDATE action SET next_attempt_at = 0", [])?;
		Ok(())
	}

	/// The refusals counted against an entity's first action (tests).
	#[cfg(test)]
	pub fn attempts(&self, entity_id: &str) -> Result<i64> {
		self.conn.query_row(
			"SELECT coalesce(max(attempts), 0) FROM action WHERE entity_id = ?1",
			params![entity_id],
			|row| row.get(0),
		)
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

	fn open(name: &str) -> (Outbox, std::path::PathBuf) {
		let dir = std::env::temp_dir().join(format!("kite-outbox-{name}-{}", std::process::id()));
		let _ = std::fs::remove_dir_all(&dir);
		std::fs::create_dir_all(&dir).unwrap();
		(Outbox::open(&dir.join("outbox.sqlite")).unwrap(), dir)
	}

	#[test]
	fn read_marks_merge_and_wait_until_confirmed() {
		let (outbox, dir) = open("seen");
		outbox.queue_latest(MAIL_SEEN, &[("e1".into(), json!(true)), ("e2".into(), json!(true))], 10).unwrap();
		outbox.queue_latest(MAIL_SEEN, &[("e1".into(), json!(true))], 11).unwrap();
		assert_eq!(outbox.len().unwrap(), 2, "one read mark per message");
		assert_eq!(outbox.pending_entities(MAIL_SEEN).unwrap(), HashSet::from(["e1".to_string(), "e2".to_string()]));

		let sent = outbox.ready("mail", 20).unwrap();
		// A change queued after the send is not removed by the confirmation of the older one.
		outbox.queue_latest(MAIL_SEEN, &[("e2".into(), json!(false))], 12).unwrap();
		outbox.done(&sent.iter().collect::<Vec<_>>()).unwrap();
		let left = outbox.ready("mail", 20).unwrap();
		assert_eq!(left.len(), 1);
		assert_eq!((left[0].entity_id.as_str(), &left[0].payload), ("e2", &json!(false)));

		// A refusal backs the action off on its own; after MAX_ATTEMPTS it is given up.
		let mut action = left[0].clone();
		for attempt in 1..MAX_ATTEMPTS {
			assert!(outbox.refused(&[&action], "forbidden", 100).unwrap().is_empty());
			assert!(outbox.ready("mail", 100).unwrap().is_empty(), "backing off");
			action = outbox.ready("mail", 100 + retry_delay(attempt)).unwrap().remove(0);
			assert_eq!(action.attempts, attempt);
		}
		assert_eq!(outbox.refused(&[&action], "forbidden", 100).unwrap().len(), 1);
		assert!(outbox.is_empty().unwrap());

		// A request that did not get through is not counted.
		outbox.queue_latest(MAIL_SEEN, &[("e3".into(), json!(true))], 13).unwrap();
		let waiting = outbox.ready("mail", 13).unwrap();
		outbox.postpone(&waiting.iter().collect::<Vec<_>>(), "offline", 13, 30).unwrap();
		assert!(outbox.ready("mail", 20).unwrap().is_empty());
		assert_eq!(outbox.ready("mail", 43).unwrap()[0].attempts, 0);

		// It survives a reopen.
		drop(outbox);
		assert_eq!(Outbox::open(&dir.join("outbox.sqlite")).unwrap().len().unwrap(), 1);
		let _ = std::fs::remove_dir_all(dir);
	}

	#[test]
	fn an_entitys_actions_go_in_order_and_others_are_not_held_up() {
		let (outbox, dir) = open("order");
		let create = outbox.push("example.create", "n1", &json!({ "title": "a" }), 1).unwrap();
		let rename = outbox.push("example.rename", "n1", &json!({ "title": "b" }), 2).unwrap();
		let other = outbox.push("example.create", "n2", &json!({ "title": "c" }), 3).unwrap();
		outbox.queue_latest(MAIL_SEEN, &[("n1".into(), json!(true))], 4).unwrap();
		assert_eq!((create.seq, rename.seq, other.seq), (1, 2, 1));
		assert_ne!(create.client_id, rename.client_id);

		let ready = outbox.ready("example", 10).unwrap();
		assert_eq!(ready.iter().map(|action| action.key).collect::<Vec<_>>(), [create.key, other.key]);
		assert_eq!(outbox.ready("mail", 10).unwrap().len(), 1, "domains are apart");

		// n1's create is refused for now: n1 waits, n2 goes on.
		outbox.refused(&[&ready[0]], "serverFail", 10).unwrap();
		assert_eq!(
			outbox.ready("example", 10).unwrap().iter().map(|action| action.key).collect::<Vec<_>>(),
			[other.key]
		);
		outbox.set_step(&ready[0], "uploaded").unwrap();
		let again = outbox.ready("example", 10 + retry_delay(1)).unwrap();
		assert_eq!(again[0].step.as_deref(), Some("uploaded"));
		assert_eq!(again[0].client_id, create.client_id, "a replay carries the same client id");
		outbox.done(&[&again[0]]).unwrap();
		assert_eq!(outbox.ready("example", 100).unwrap()[0].key, rename.key, "then the rename");
		assert_eq!(outbox.drop_entity("example", "n1").unwrap(), 1);
		let _ = std::fs::remove_dir_all(dir);
	}

	#[test]
	fn field_changes_merge_and_cancel_out_unless_they_may_have_been_done() {
		let (outbox, dir) = open("fields");
		let change = |id: &str, value: Value, from: Value| (id.to_string(), value, from);
		// A move, then another: one action, still starting where the message was.
		outbox.queue_field(MAIL_MOVE, &[change("e1", json!("m~archive"), json!("m~inbox"))], 1).unwrap();
		outbox.queue_field(MAIL_MOVE, &[change("e1", json!("m~trash"), json!("m~archive"))], 2).unwrap();
		let moved = outbox.waiting(MAIL_MOVE, "e1").unwrap().unwrap();
		assert_eq!(moved.payload, json!({ "value": "m~trash", "from": "m~inbox" }));
		assert_eq!(moved.version, 2);
		// Back where it started: nothing to send.
		assert_eq!(outbox.queue_field(MAIL_MOVE, &[change("e1", json!("m~inbox"), json!("m~trash"))], 3).unwrap(), 0);
		assert!(outbox.is_empty().unwrap());
		// A change to what the message already has is none.
		assert_eq!(outbox.queue_field(MAIL_SEEN, &[change("e1", json!(true), json!(true))], 4).unwrap(), 0);
		assert!(outbox.is_empty().unwrap());

		// Sent once with no answer: it may have been done, so going back sends the way back.
		outbox.queue_field(MAIL_FLAGGED, &[change("e2", json!(true), json!(false))], 5).unwrap();
		let sent = outbox.waiting(MAIL_FLAGGED, "e2").unwrap().unwrap();
		outbox.set_step(&sent, SENT).unwrap();
		assert_eq!(outbox.queue_field(MAIL_FLAGGED, &[change("e2", json!(false), json!(true))], 6).unwrap(), 1);
		let back = outbox.waiting(MAIL_FLAGGED, "e2").unwrap().unwrap();
		assert_eq!((field_value(&back.payload), back.step.as_deref()), (&json!(false), Some(SENT)));
		// The confirmation of the first value leaves the newer one waiting.
		outbox.done(&[&sent]).unwrap();
		assert!(outbox.waiting(MAIL_FLAGGED, "e2").unwrap().is_some());

		// A bare value from an older build is replaced, its start still unknown, so it is never cancelled.
		outbox.queue_latest(MAIL_SEEN, &[("e3".into(), json!(true))], 7).unwrap();
		outbox.queue_field(MAIL_SEEN, &[change("e3", json!(false), json!(true))], 8).unwrap();
		let old = outbox.waiting(MAIL_SEEN, "e3").unwrap().unwrap();
		assert_eq!(old.payload, json!(false));

		// A deletion for good waits its grace, and everything shows in the pending sets and the count. It is written
		// with its deadline in one row: no second write can fail and leave it due at once.
		outbox
			.conn
			.execute_batch(
				"CREATE TEMP TRIGGER no_later_deadline BEFORE UPDATE OF next_attempt_at ON action
				 BEGIN SELECT RAISE(ABORT, 'no second write'); END;",
			)
			.unwrap();
		outbox.push_due(MAIL_DESTROY, "e4", &json!({ "from": "m~trash" }), 9, 9 + DESTROY_GRACE).unwrap();
		outbox.conn.execute_batch("DROP TRIGGER no_later_deadline").unwrap();
		assert!(outbox.ready("mail", 10).unwrap().iter().all(|action| action.kind != MAIL_DESTROY));
		assert!(outbox.ready("mail", 9 + DESTROY_GRACE).unwrap().iter().any(|action| action.kind == MAIL_DESTROY));
		let pending = outbox.pending_mail().unwrap();
		assert!(pending.flagged.contains("e2") && pending.seen.contains("e3") && pending.destroyed.contains("e4"));
		assert!(pending.placed("e4") && !pending.placed("e2") && pending.any("e2") && !pending.any("e9"));
		assert_eq!(outbox.count("mail").unwrap(), 3);
		let _ = std::fs::remove_dir_all(dir);
	}

	#[test]
	fn a_value_queued_by_an_older_build_is_never_cancelled_out() {
		let (outbox, dir) = open("outbox-legacy-start");
		// An older build queued the bare value; the cache already shows it, the server may not.
		outbox.queue_latest(MAIL_SEEN, &[("e1".into(), json!(true))], 1).unwrap();
		outbox.queue_field(MAIL_SEEN, &[("e1".into(), json!(false), json!(true))], 2).unwrap();
		outbox.queue_field(MAIL_SEEN, &[("e1".into(), json!(true), json!(false))], 3).unwrap();
		let waiting = outbox.waiting(MAIL_SEEN, "e1").unwrap().expect("still sent: the server's value is not known");
		assert_eq!(field_value(&waiting.payload), &json!(true));
		let _ = std::fs::remove_dir_all(dir);
	}
}
