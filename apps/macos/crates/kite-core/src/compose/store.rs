//! The drafts on this Mac (`drafts.sqlite` in the account's folder): a database of its own, like the outbox, because
//! the cache may be thrown away and synced again at any time and this holds the only copy of what was typed. WAL with
//! `synchronous = FULL`, so a draft written is on disk before the composer goes on. The composer (UI thread) and the
//! sync task (the engine's thread) each have their own connection; every write is one statement or one transaction.

use std::path::Path;

use rusqlite::{Connection, OpenFlags, OptionalExtension as _, params};

use super::attachments::{Attachment, Limits, NewAttachment};
use super::{Bounced, Draft, Fields, Identity, Kind, Sending};

pub type Result<T> = rusqlite::Result<T>;

/// `user_version`. Bump it with a migration once a build has shipped.
const VERSION: i64 = 3;

const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS draft (
  id TEXT PRIMARY KEY,
  mailbox_id TEXT NOT NULL,
  from_addr TEXT NOT NULL,
  to_addr TEXT NOT NULL DEFAULT '',
  cc_addr TEXT NOT NULL DEFAULT '',
  bcc_addr TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '',
  html TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'new',
  parent_id TEXT,
  in_reply_to TEXT,
  refs TEXT NOT NULL DEFAULT '[]',
  resolved INTEGER NOT NULL DEFAULT 1,
  message_id TEXT NOT NULL,
  server_id TEXT,
  replaces TEXT,
  revision INTEGER NOT NULL DEFAULT 0,
  saved_revision INTEGER NOT NULL DEFAULT 0,
  open INTEGER NOT NULL DEFAULT 0,
  discarded INTEGER NOT NULL DEFAULT 0,
  attempted INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  error TEXT
);
CREATE INDEX IF NOT EXISTS draft_replaces_idx ON draft(replaces);";

/// Version 2 (phase 4b): sending, and what the composer offers: the addresses the user may send as, the bounced list
/// and Kite's undo-send delay, as last read.
const SENDING: &str = "ALTER TABLE draft ADD COLUMN sending INTEGER NOT NULL DEFAULT 0;
ALTER TABLE draft ADD COLUMN send_at INTEGER;
ALTER TABLE draft ADD COLUMN confirmed TEXT NOT NULL DEFAULT '[]';
CREATE TABLE IF NOT EXISTS identity (
  id TEXT PRIMARY KEY,
  mailbox_id TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL,
  position INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS bounced (
  address TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  detail TEXT
);
CREATE TABLE IF NOT EXISTS setting (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);";

/// Version 3 (phase 4c): attachments, with their bytes, and the blob id each one's upload got.
const ATTACHMENTS: &str = "CREATE TABLE IF NOT EXISTS attachment (
  id TEXT PRIMARY KEY,
  draft_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  size INTEGER NOT NULL,
  content BLOB NOT NULL,
  blob_id TEXT,
  inline INTEGER NOT NULL DEFAULT 0,
  cid TEXT
);
CREATE INDEX IF NOT EXISTS attachment_draft_idx ON attachment(draft_id, position);";

/// Runs the migrations a database at `version` still needs, in one transaction.
fn migrate(conn: &Connection, version: i64) -> Result<()> {
	let transaction = conn.unchecked_transaction()?;
	if version < 1 {
		transaction.execute_batch(SCHEMA)?;
	}
	if version < 2 {
		transaction.execute_batch(SENDING)?;
	}
	if version < 3 {
		transaction.execute_batch(ATTACHMENTS)?;
	}
	transaction.pragma_update(None, "user_version", VERSION)?;
	transaction.commit()
}

const COLUMNS: &str = "id, mailbox_id, from_addr, to_addr, cc_addr, bcc_addr, subject, html, text, kind, parent_id,
  in_reply_to, refs, resolved, message_id, server_id, revision, saved_revision, open, created_at, updated_at, error,
  sending, send_at, confirmed";

fn draft(row: &rusqlite::Row<'_>) -> Result<Draft> {
	let refs: String = row.get(12)?;
	let kind: String = row.get(9)?;
	Ok(Draft {
		id: row.get(0)?,
		mailbox_id: row.get(1)?,
		from: row.get(2)?,
		to: row.get(3)?,
		cc: row.get(4)?,
		bcc: row.get(5)?,
		subject: row.get(6)?,
		html: row.get(7)?,
		text: row.get(8)?,
		kind: Kind::from_raw(&kind),
		parent_id: row.get(10)?,
		in_reply_to: row.get(11)?,
		references: serde_json::from_str(&refs).unwrap_or_default(),
		resolved: row.get(13)?,
		message_id: row.get(14)?,
		server_id: row.get(15)?,
		revision: row.get(16)?,
		saved_revision: row.get(17)?,
		open: row.get(18)?,
		created_at: row.get(19)?,
		updated_at: row.get(20)?,
		error: row.get(21)?,
		sending: Sending::from_raw(row.get(22)?),
		send_at: row.get(23)?,
		confirmed: serde_json::from_str(&row.get::<_, String>(24)?).unwrap_or_default(),
	})
}

/// A draft the person deleted, whose copies on Kite are still to be destroyed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Discarded {
	pub id: String,
	pub mailbox_id: String,
	pub message_id: String,
	pub server_id: Option<String>,
	pub replaces: Option<String>,
}

/// Puts files on a draft after the ones it has: their ids.
fn insert_files(transaction: &Connection, draft_id: &str, files: &[NewAttachment]) -> Result<Vec<String>> {
	let next: i64 = transaction.query_row(
		"SELECT coalesce(max(position) + 1, 0) FROM attachment WHERE draft_id = ?1",
		params![draft_id],
		|row| row.get(0),
	)?;
	let mut ids = Vec::with_capacity(files.len());
	for (offset, file) in files.iter().enumerate() {
		let id = format!("att_{}", super::random_hex(12));
		transaction.execute(
			"INSERT INTO attachment (id, draft_id, position, name, type, size, content, inline, cid)
			 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
			params![
				id,
				draft_id,
				next + offset as i64,
				file.name,
				file.content_type,
				file.bytes.len() as i64,
				file.bytes,
				file.inline,
				file.cid
			],
		)?;
		ids.push(id);
	}
	Ok(ids)
}

pub struct DraftStore {
	conn: Connection,
}

impl DraftStore {
	pub fn open(path: &Path) -> Result<DraftStore> {
		let conn = Connection::open_with_flags(
			path,
			OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
		)?;
		conn.busy_timeout(std::time::Duration::from_secs(5))?;
		conn.pragma_update(None, "journal_mode", "WAL")?;
		conn.pragma_update(None, "synchronous", "FULL")?;
		let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
		if version < VERSION {
			migrate(&conn, version)?;
		}
		Ok(DraftStore { conn })
	}

	/// An in-memory store, for tests.
	pub fn memory() -> Result<DraftStore> {
		let conn = Connection::open_in_memory()?;
		migrate(&conn, 0)?;
		Ok(DraftStore { conn })
	}

	/// Keeps a new draft. One the composer took over from Kite's Drafts names it in `replaces`, which the first save
	/// destroys.
	pub fn insert(&self, draft: &Draft, replaces: Option<&str>) -> Result<()> {
		self.conn.execute(
			"INSERT INTO draft (id, mailbox_id, from_addr, to_addr, cc_addr, bcc_addr, subject, html, text, kind,
			   parent_id, in_reply_to, refs, resolved, message_id, server_id, replaces, revision, saved_revision, open,
			   created_at, updated_at, error)
			 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22,
			   ?23)",
			params![
				draft.id,
				draft.mailbox_id,
				draft.from,
				draft.to,
				draft.cc,
				draft.bcc,
				draft.subject,
				draft.html,
				draft.text,
				draft.kind.raw(),
				draft.parent_id,
				draft.in_reply_to,
				serde_json::to_string(&draft.references).unwrap_or_else(|_| "[]".into()),
				draft.resolved,
				draft.message_id,
				draft.server_id,
				replaces,
				draft.revision,
				draft.saved_revision,
				draft.open,
				draft.created_at,
				draft.updated_at,
				draft.error,
			],
		)?;
		Ok(())
	}

	/// A draft that is not deleted.
	pub fn get(&self, id: &str) -> Result<Option<Draft>> {
		self.conn
			.query_row(&format!("SELECT {COLUMNS} FROM draft WHERE id = ?1 AND discarded = 0"), params![id], draft)
			.optional()
	}

	/// The draft that took over a message of Kite's Drafts, so opening that message again opens it.
	pub fn replacing(&self, server_id: &str) -> Result<Option<Draft>> {
		self.conn
			.query_row(
				&format!(
					"SELECT {COLUMNS} FROM draft WHERE discarded = 0 AND (replaces = ?1 OR server_id = ?1)
					 ORDER BY updated_at DESC LIMIT 1"
				),
				params![server_id],
				draft,
			)
			.optional()
	}

	/// The composer's fields, written when they changed; the revision goes up. The draft as it is now, or None when it
	/// is gone (sent or deleted meanwhile).
	pub fn write(&self, id: &str, fields: &Fields, now_ms: i64) -> Result<Option<Draft>> {
		let Some(mut current) = self.get(id)? else { return Ok(None) };
		if !current.apply(fields) {
			return Ok(Some(current));
		}
		self.conn.execute(
			"UPDATE draft SET from_addr = ?2, to_addr = ?3, cc_addr = ?4, bcc_addr = ?5, subject = ?6, html = ?7,
			   text = ?8, revision = revision + 1, updated_at = ?9
			 WHERE id = ?1 AND discarded = 0 AND sending = 0",
			params![
				id,
				fields.from,
				fields.to,
				fields.cc,
				fields.bcc,
				fields.subject,
				fields.html,
				fields.text,
				now_ms
			],
		)?;
		self.get(id)
	}

	/// Whether a composer shows it (opened again at the next start).
	pub fn set_open(&self, id: &str, open: bool) -> Result<()> {
		self.conn.execute("UPDATE draft SET open = ?2 WHERE id = ?1", params![id, open])?;
		Ok(())
	}

	/// The drafts a composer showed when the app last stopped, oldest first.
	pub fn open_drafts(&self) -> Result<Vec<Draft>> {
		let mut statement = self.conn.prepare_cached(&format!(
			"SELECT {COLUMNS} FROM draft WHERE open = 1 AND discarded = 0 ORDER BY created_at"
		))?;
		let rows = statement.query_map([], draft)?;
		rows.collect()
	}

	/// Drafts Kite does not hold yet, or deleted ones still on Kite: the sync task's work after a restart.
	pub fn waiting(&self) -> Result<Vec<String>> {
		let mut statement = self.conn.prepare_cached(
			"SELECT id FROM draft WHERE discarded = 1 OR revision > saved_revision OR replaces IS NOT NULL OR sending <> 0
			 ORDER BY updated_at",
		)?;
		let rows = statement.query_map([], |row| row.get(0))?;
		rows.collect()
	}

	/// Deletes a draft here. One that was never saved on Kite (and replaces nothing) is gone at once; otherwise it is
	/// kept, marked, until the sync task destroyed its copies. True when there is something to destroy on Kite.
	pub fn discard(&self, id: &str, now_ms: i64) -> Result<bool> {
		let transaction = self.conn.unchecked_transaction()?;
		let on_kite: Option<bool> = transaction
			.query_row(
				"SELECT server_id IS NOT NULL OR replaces IS NOT NULL OR attempted = 1 FROM draft WHERE id = ?1",
				params![id],
				|row| row.get(0),
			)
			.optional()?;
		let on_kite = on_kite.unwrap_or(false);
		if on_kite {
			transaction.execute(
				"UPDATE draft SET discarded = 1, open = 0, updated_at = ?2 WHERE id = ?1",
				params![id, now_ms],
			)?;
		} else {
			transaction.execute("DELETE FROM draft WHERE id = ?1", params![id])?;
		}
		transaction.commit()?;
		Ok(on_kite)
	}

	/// A deleted draft whose copies on Kite are still to be destroyed.
	pub fn discarded(&self, id: &str) -> Result<Option<Discarded>> {
		self.conn
			.query_row(
				"SELECT id, mailbox_id, message_id, server_id, replaces FROM draft WHERE id = ?1 AND discarded = 1",
				params![id],
				|row| {
					Ok(Discarded {
						id: row.get(0)?,
						mailbox_id: row.get(1)?,
						message_id: row.get(2)?,
						server_id: row.get(3)?,
						replaces: row.get(4)?,
					})
				},
			)
			.optional()
	}

	/// What Kite's Drafts message this draft took over and has not destroyed yet.
	pub fn replaces(&self, id: &str) -> Result<Option<String>> {
		Ok(self
			.conn
			.query_row("SELECT replaces FROM draft WHERE id = ?1", params![id], |row| row.get::<_, Option<String>>(0))
			.optional()?
			.flatten())
	}

	/// Forgets a draft for good (its copies on Kite are destroyed, or it was sent).
	pub fn forget(&self, id: &str) -> Result<()> {
		let transaction = self.conn.unchecked_transaction()?;
		transaction.execute("DELETE FROM attachment WHERE draft_id = ?1", params![id])?;
		transaction.execute("DELETE FROM draft WHERE id = ?1", params![id])?;
		transaction.commit()
	}

	/// The headers of the message answered were read: the threading, the Cc a reply all shows and the files a
	/// forward carries on, in one transaction, so a forward never gets its files twice.
	pub fn resolve(
		&self,
		id: &str,
		in_reply_to: Option<&str>,
		references: &[String],
		cc: Option<&str>,
		files: &[NewAttachment],
	) -> Result<()> {
		let refs = serde_json::to_string(references).unwrap_or_else(|_| "[]".into());
		let transaction = self.conn.unchecked_transaction()?;
		let changed = transaction.execute(
			"UPDATE draft SET in_reply_to = ?2, refs = ?3, resolved = 1, cc_addr = coalesce(?4, cc_addr),
			   revision = revision + (?4 IS NOT NULL OR ?5)
			 WHERE id = ?1 AND resolved = 0",
			params![id, in_reply_to, refs, cc, !files.is_empty()],
		)?;
		if changed == 1 {
			insert_files(&transaction, id, files)?;
		}
		transaction.commit()
	}

	/// Kite holds `revision` now, as `server_id`. The message the draft took over stays to be replaced until
	/// [`Self::replaced`].
	pub fn saved(&self, id: &str, revision: i64, server_id: &str) -> Result<()> {
		self.conn.execute(
			"UPDATE draft SET saved_revision = max(saved_revision, ?2), server_id = ?3, error = NULL WHERE id = ?1",
			params![id, revision, server_id],
		)?;
		Ok(())
	}

	/// The message of Kite's Drafts the draft took over is gone.
	pub fn replaced(&self, id: &str) -> Result<()> {
		self.conn.execute("UPDATE draft SET replaces = NULL WHERE id = ?1", params![id])?;
		Ok(())
	}

	/// A save is about to be asked for: from now on Kite may hold a copy, even if no answer ever says so.
	pub fn attempted(&self, id: &str) -> Result<()> {
		self.conn.execute("UPDATE draft SET attempted = 1 WHERE id = ?1 AND attempted = 0", params![id])?;
		Ok(())
	}

	/// Why the last save failed (None once it is saved).
	pub fn set_error(&self, id: &str, error: Option<&str>) -> Result<()> {
		self.conn.execute("UPDATE draft SET error = ?2 WHERE id = ?1", params![id, error])?;
		Ok(())
	}

	/// Forgets every draft and what was read for the composer (the account was removed).
	pub fn clear(&self) -> Result<()> {
		self.conn.execute_batch(
			"DELETE FROM attachment; DELETE FROM draft; DELETE FROM identity; DELETE FROM bounced;
				 DELETE FROM setting;",
		)?;
		Ok(())
	}

	/// Send was pressed: the draft waits until `send_at` (milliseconds) with the recipients confirmed so far, and its
	/// composer is closed. False when it is gone or already being sent.
	pub fn queue_send(&self, id: &str, send_at: i64, confirmed: &[String]) -> Result<bool> {
		let confirmed = serde_json::to_string(confirmed).unwrap_or_else(|_| "[]".into());
		let changed = self.conn.execute(
			"UPDATE draft SET sending = 1, send_at = ?2, confirmed = ?3, open = 0, error = NULL
			 WHERE id = ?1 AND discarded = 0 AND sending = 0",
			params![id, send_at, confirmed],
		)?;
		Ok(changed == 1)
	}

	/// Undo: a waiting send becomes a draft being written again. False when it is too late (the send is out).
	pub fn undo_send(&self, id: &str) -> Result<bool> {
		let changed = self.conn.execute(
			"UPDATE draft SET sending = 0, send_at = NULL, open = 1 WHERE id = ?1 AND sending = 1",
			params![id],
		)?;
		Ok(changed == 1)
	}

	/// The send request is about to leave: from now on Undo is too late and the send is never asked for again. False
	/// when Undo came first.
	pub fn claim_send(&self, id: &str) -> Result<bool> {
		let changed = self.conn.execute("UPDATE draft SET sending = 2 WHERE id = ?1 AND sending = 1", params![id])?;
		Ok(changed == 1)
	}

	/// Moves a send on: back to waiting (the request never reached Kite) or to unknown (its answer was lost).
	pub fn set_sending(&self, id: &str, sending: Sending) -> Result<()> {
		self.conn.execute("UPDATE draft SET sending = ?2 WHERE id = ?1", params![id, sending.raw()])?;
		Ok(())
	}

	/// The send did not happen (or may not have): the draft is written again, opened with why.
	pub fn send_failed(&self, id: &str, error: &str) -> Result<()> {
		self.conn.execute(
			"UPDATE draft SET sending = 0, send_at = NULL, open = 1, error = ?2 WHERE id = ?1",
			params![id, error],
		)?;
		Ok(())
	}

	/// The addresses the user may send as, as Kite last listed them.
	pub fn identities(&self) -> Result<Vec<Identity>> {
		let mut statement =
			self.conn.prepare_cached("SELECT id, mailbox_id, name, email FROM identity ORDER BY position")?;
		let rows = statement.query_map([], |row| {
			Ok(Identity { id: row.get(0)?, mailbox_id: row.get(1)?, name: row.get(2)?, email: row.get(3)? })
		})?;
		rows.collect()
	}

	/// Replaces the identities with Kite's list.
	pub fn set_identities(&self, identities: &[Identity]) -> Result<()> {
		let transaction = self.conn.unchecked_transaction()?;
		transaction.execute("DELETE FROM identity", [])?;
		for (position, identity) in identities.iter().enumerate() {
			transaction.execute(
				"INSERT OR REPLACE INTO identity (id, mailbox_id, name, email, position) VALUES (?1, ?2, ?3, ?4, ?5)",
				params![identity.id, identity.mailbox_id, identity.name, identity.email, position as i64],
			)?;
		}
		transaction.commit()
	}

	/// The bounced list, as Kite last gave it (and the addresses a refused send named since).
	pub fn bounced(&self) -> Result<Vec<Bounced>> {
		let mut statement = self.conn.prepare_cached("SELECT address, reason, detail FROM bounced ORDER BY address")?;
		let rows = statement
			.query_map([], |row| Ok(Bounced { address: row.get(0)?, reason: row.get(1)?, detail: row.get(2)? }))?;
		rows.collect()
	}

	/// Replaces the bounced list with Kite's.
	pub fn set_bounced(&self, bounced: &[Bounced]) -> Result<()> {
		let transaction = self.conn.unchecked_transaction()?;
		transaction.execute("DELETE FROM bounced", [])?;
		for entry in bounced {
			transaction.execute(
				"INSERT OR REPLACE INTO bounced (address, reason, detail) VALUES (lower(?1), ?2, ?3)",
				params![entry.address, entry.reason, entry.detail],
			)?;
		}
		transaction.commit()
	}

	/// Addresses a send was refused for, kept until the list is read again.
	pub fn add_bounced(&self, addresses: &[String]) -> Result<()> {
		for address in addresses {
			self.conn.execute(
				"INSERT OR IGNORE INTO bounced (address, reason) VALUES (lower(?1), 'bounce')",
				params![address],
			)?;
		}
		Ok(())
	}

	/// Kite's undo-send delay as last read (seconds).
	pub fn undo_send_seconds(&self) -> Result<i64> {
		Ok(self
			.setting("undo_send_seconds")?
			.and_then(|value| value.parse().ok())
			.unwrap_or(super::DEFAULT_UNDO_SEND_SECONDS))
	}

	pub fn set_undo_send_seconds(&self, seconds: i64) -> Result<()> {
		self.set_setting("undo_send_seconds", &seconds.to_string())
	}

	fn setting(&self, key: &str) -> Result<Option<String>> {
		self.conn.query_row("SELECT value FROM setting WHERE key = ?1", params![key], |row| row.get(0)).optional()
	}

	fn set_setting(&self, key: &str, value: &str) -> Result<()> {
		self.conn.execute(
			"INSERT INTO setting (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
			params![key, value],
		)?;
		Ok(())
	}

	/// The attachment limits as last read from Kite (the web's until then).
	pub fn limits(&self) -> Result<Limits> {
		let defaults = Limits::default();
		let read = |key: &str, fallback: u64| -> Result<u64> {
			Ok(self.setting(key)?.and_then(|value| value.parse().ok()).unwrap_or(fallback))
		};
		Ok(Limits {
			max_count: read("max_attachments", defaults.max_count)?,
			max_bytes: read("max_attachment_bytes", defaults.max_bytes)?,
			max_upload: read("max_upload_bytes", defaults.max_upload)?,
		})
	}

	pub fn set_limits(&self, limits: &Limits) -> Result<()> {
		self.set_setting("max_attachments", &limits.max_count.to_string())?;
		self.set_setting("max_attachment_bytes", &limits.max_bytes.to_string())?;
		self.set_setting("max_upload_bytes", &limits.max_upload.to_string())
	}

	/// A draft's files in the order they were added, without their bytes.
	pub fn attachments(&self, draft_id: &str) -> Result<Vec<Attachment>> {
		let mut statement = self.conn.prepare_cached(
			"SELECT id, draft_id, name, type, size, blob_id, inline, cid FROM attachment WHERE draft_id = ?1
			 ORDER BY position",
		)?;
		let rows = statement.query_map(params![draft_id], |row| {
			Ok(Attachment {
				id: row.get(0)?,
				draft_id: row.get(1)?,
				name: row.get(2)?,
				content_type: row.get(3)?,
				size: row.get::<_, i64>(4)?.max(0) as u64,
				blob_id: row.get(5)?,
				inline: row.get(6)?,
				cid: row.get(7)?,
			})
		})?;
		rows.collect()
	}

	/// One file's bytes.
	pub fn attachment_content(&self, id: &str) -> Result<Option<Vec<u8>>> {
		self.conn.query_row("SELECT content FROM attachment WHERE id = ?1", params![id], |row| row.get(0)).optional()
	}

	/// Adds files to a draft being written (the revision goes up, so the next save carries them): their ids, or None
	/// when the draft is gone, deleted or being sent. The limits are checked by the caller ([`Limits::refusal`]).
	pub fn add_attachments(&self, draft_id: &str, files: &[NewAttachment], now_ms: i64) -> Result<Option<Vec<String>>> {
		let transaction = self.conn.unchecked_transaction()?;
		let changed = transaction.execute(
			"UPDATE draft SET revision = revision + 1, updated_at = ?2 WHERE id = ?1 AND discarded = 0 AND sending = 0",
			params![draft_id, now_ms],
		)?;
		if changed == 0 {
			return Ok(None);
		}
		let ids = insert_files(&transaction, draft_id, files)?;
		transaction.commit()?;
		Ok(Some(ids))
	}

	/// Takes a file off a draft being written. False when it is not there or the draft is being sent.
	pub fn remove_attachment(&self, draft_id: &str, id: &str, now_ms: i64) -> Result<bool> {
		let transaction = self.conn.unchecked_transaction()?;
		let removed = transaction.execute(
			"DELETE FROM attachment WHERE id = ?2 AND draft_id = ?1
			   AND EXISTS (SELECT 1 FROM draft WHERE id = ?1 AND discarded = 0 AND sending = 0)",
			params![draft_id, id],
		)?;
		if removed == 0 {
			return Ok(false);
		}
		transaction.execute(
			"UPDATE draft SET revision = revision + 1, updated_at = ?2 WHERE id = ?1",
			params![draft_id, now_ms],
		)?;
		transaction.commit()?;
		Ok(true)
	}

	/// A file was uploaded: every save names this blob from now on.
	pub fn set_blob(&self, id: &str, blob_id: &str) -> Result<()> {
		self.conn.execute("UPDATE attachment SET blob_id = ?2 WHERE id = ?1", params![id, blob_id])?;
		Ok(())
	}

	/// Kite no longer has a draft's uploads: each file is uploaded again by the next save.
	pub fn forget_blobs(&self, draft_id: &str) -> Result<()> {
		self.conn.execute("UPDATE attachment SET blob_id = NULL WHERE draft_id = ?1", params![draft_id])?;
		Ok(())
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn written(store: &DraftStore, draft: &Draft, text: &str, now: i64) -> Draft {
		let mut fields = draft.fields();
		fields.text = text.into();
		fields.html = format!("<div>{text}</div>");
		store.write(&draft.id, &fields, now).unwrap().unwrap()
	}

	#[test]
	fn what_is_typed_is_kept_and_counted_until_kite_holds_it() {
		let store = DraftStore::memory().unwrap();
		let draft = Draft::new("m1", "owner@example.com", 1);
		store.insert(&draft, None).unwrap();
		assert_eq!(store.get(&draft.id).unwrap().unwrap(), draft);
		let first = written(&store, &draft, "Hello", 2);
		assert_eq!((first.revision, first.updated_at, first.text.as_str()), (1, 2, "Hello"));
		let same = store.write(&draft.id, &first.fields(), 3).unwrap().unwrap();
		assert_eq!((same.revision, same.updated_at), (1, 2), "nothing changed, nothing counted");
		let second = written(&store, &first, "Hello again", 4);
		assert_eq!(second.revision, 2);
		store.saved(&draft.id, 1, "srv-1").unwrap();
		let shown = store.get(&draft.id).unwrap().unwrap();
		assert!(shown.unsaved(), "Kite holds the first version only");
		assert_eq!(shown.server_id.as_deref(), Some("srv-1"));
		store.saved(&draft.id, 2, "srv-2").unwrap();
		store.saved(&draft.id, 1, "srv-1").unwrap();
		assert_eq!(store.get(&draft.id).unwrap().unwrap().saved_revision, 2, "an older answer never goes back");
		assert_eq!(store.waiting().unwrap(), Vec::<String>::new());
	}

	#[test]
	fn open_drafts_survive_a_restart_on_disk() {
		let directory = std::env::temp_dir().join(format!("kite-drafts-{}", super::super::new_draft_id()));
		std::fs::create_dir_all(&directory).unwrap();
		let path = directory.join("drafts.sqlite");
		let draft = Draft::new("m1", "owner@example.com", 1);
		{
			let store = DraftStore::open(&path).unwrap();
			store.insert(&draft, None).unwrap();
			written(&store, &draft, "Do not lose me", 2);
			let closed = Draft::new("m1", "owner@example.com", 3);
			store.insert(&closed, None).unwrap();
			store.set_open(&closed.id, false).unwrap();
		}
		let store = DraftStore::open(&path).unwrap();
		let open = store.open_drafts().unwrap();
		assert_eq!(open.len(), 1);
		assert_eq!((open[0].id.as_str(), open[0].text.as_str()), (draft.id.as_str(), "Do not lose me"));
		assert_eq!(store.waiting().unwrap(), std::slice::from_ref(&draft.id));
		drop(store);
		std::fs::remove_dir_all(directory).ok();
	}

	#[test]
	fn a_deleted_draft_waits_only_when_kite_has_a_copy() {
		let store = DraftStore::memory().unwrap();
		let local = Draft::new("m1", "owner@example.com", 1);
		store.insert(&local, None).unwrap();
		assert!(!store.discard(&local.id, 2).unwrap(), "never on Kite: gone at once");
		assert!(store.get(&local.id).unwrap().is_none() && store.discarded(&local.id).unwrap().is_none());

		// A save asked for whose answer never came: Kite may hold it, so it is destroyed there too.
		let asked = Draft::new("m1", "owner@example.com", 1);
		store.insert(&asked, None).unwrap();
		store.attempted(&asked.id).unwrap();
		assert!(store.discard(&asked.id, 2).unwrap());
		assert!(store.discarded(&asked.id).unwrap().is_some());
		store.forget(&asked.id).unwrap();

		let saved = Draft::new("m1", "owner@example.com", 1);
		store.insert(&saved, None).unwrap();
		store.saved(&saved.id, 0, "srv-1").unwrap();
		assert!(store.discard(&saved.id, 2).unwrap());
		assert!(store.get(&saved.id).unwrap().is_none(), "gone from the composer's view");
		let discarded = store.discarded(&saved.id).unwrap().unwrap();
		assert_eq!(discarded.server_id.as_deref(), Some("srv-1"));
		assert_eq!(store.waiting().unwrap(), std::slice::from_ref(&saved.id));
		store.forget(&saved.id).unwrap();
		assert!(store.waiting().unwrap().is_empty());
	}

	#[test]
	fn a_draft_taken_over_from_kite_is_found_by_that_message_until_its_first_save() {
		let store = DraftStore::memory().unwrap();
		let draft = Draft::new("m1", "owner@example.com", 1);
		store.insert(&draft, Some("msg-old")).unwrap();
		assert_eq!(store.replacing("msg-old").unwrap().map(|found| found.id), Some(draft.id.clone()));
		assert_eq!(store.replaces(&draft.id).unwrap().as_deref(), Some("msg-old"));
		assert_eq!(
			store.waiting().unwrap(),
			std::slice::from_ref(&draft.id),
			"the old message is still to be replaced"
		);
		store.saved(&draft.id, 0, "srv-1").unwrap();
		assert_eq!(store.replaces(&draft.id).unwrap().as_deref(), Some("msg-old"), "until it is destroyed");
		store.replaced(&draft.id).unwrap();
		assert_eq!(store.replaces(&draft.id).unwrap(), None);
		assert_eq!(store.replacing("srv-1").unwrap().map(|found| found.id), Some(draft.id));
	}

	#[test]
	fn resolving_a_reply_fills_its_threading_and_counts_a_new_cc() {
		let store = DraftStore::memory().unwrap();
		let mut draft = Draft::new("m1", "owner@example.com", 1);
		draft.resolved = false;
		store.insert(&draft, None).unwrap();
		store.resolve(&draft.id, Some("p@x"), &["r@x".into(), "p@x".into()], None, &[]).unwrap();
		let resolved = store.get(&draft.id).unwrap().unwrap();
		assert_eq!((resolved.resolved, resolved.revision), (true, 0));
		assert_eq!(resolved.references, ["r@x", "p@x"]);

		let mut forward = Draft::new("m1", "owner@example.com", 1);
		forward.resolved = false;
		store.insert(&forward, None).unwrap();
		let files = [NewAttachment::file("plan.pdf", b"%PDF".to_vec())];
		store.resolve(&forward.id, Some("p@x"), &[], Some("bo@x.test"), &files).unwrap();
		let resolved = store.get(&forward.id).unwrap().unwrap();
		assert_eq!((resolved.cc.as_str(), resolved.revision), ("bo@x.test", 1));
		assert_eq!(store.attachments(&forward.id).unwrap().len(), 1, "a forward's files come with its headers");
		store.resolve(&forward.id, Some("p@x"), &[], None, &files).unwrap();
		assert_eq!(store.attachments(&forward.id).unwrap().len(), 1, "never twice");
	}

	#[test]
	fn a_send_waits_can_be_undone_until_it_is_claimed_and_is_never_claimed_twice() {
		let store = DraftStore::memory().unwrap();
		let draft = Draft::new("m1", "owner@example.com", 1);
		store.insert(&draft, None).unwrap();
		let draft = written(&store, &draft, "Hello", 2);
		assert!(store.queue_send(&draft.id, 9_000, &["bo@x.test".into()]).unwrap());
		assert!(!store.queue_send(&draft.id, 9_500, &[]).unwrap(), "already waiting");
		let waiting = store.get(&draft.id).unwrap().unwrap();
		assert_eq!((waiting.sending, waiting.send_at, waiting.open), (Sending::Waiting, Some(9_000), false));
		assert_eq!(waiting.confirmed, ["bo@x.test"]);
		assert_eq!(store.open_drafts().unwrap(), Vec::new(), "no composer opens it after a restart");
		assert_eq!(store.waiting().unwrap(), std::slice::from_ref(&draft.id), "the task still has it to send");
		let mut late = waiting.fields();
		late.text = "typed after Send".into();
		assert_eq!(store.write(&draft.id, &late, 3).unwrap().unwrap().text, "Hello", "nothing changes a send");

		assert!(store.undo_send(&draft.id).unwrap());
		let undone = store.get(&draft.id).unwrap().unwrap();
		assert_eq!((undone.sending, undone.send_at, undone.open), (Sending::No, None, true));
		assert!(!store.claim_send(&draft.id).unwrap(), "Undo came first: nothing to send");

		assert!(store.queue_send(&draft.id, 10_000, &[]).unwrap());
		assert!(store.claim_send(&draft.id).unwrap());
		assert!(!store.claim_send(&draft.id).unwrap(), "claimed once");
		assert!(!store.undo_send(&draft.id).unwrap(), "too late once it is out");
		store.set_sending(&draft.id, Sending::Unknown).unwrap();
		assert_eq!(store.get(&draft.id).unwrap().unwrap().sending, Sending::Unknown);
		store.send_failed(&draft.id, "Kite may not have sent this message.").unwrap();
		let back = store.get(&draft.id).unwrap().unwrap();
		assert_eq!((back.sending, back.open), (Sending::No, true));
		assert_eq!(back.error.as_deref(), Some("Kite may not have sent this message."));
	}

	#[test]
	fn identities_bounced_addresses_and_the_undo_delay_are_kept_as_last_read() {
		let store = DraftStore::memory().unwrap();
		assert_eq!(store.undo_send_seconds().unwrap(), super::super::DEFAULT_UNDO_SEND_SECONDS);
		store.set_undo_send_seconds(10).unwrap();
		store.set_undo_send_seconds(20).unwrap();
		assert_eq!(store.undo_send_seconds().unwrap(), 20);
		let one =
			Identity { id: "m1~a@x.test".into(), mailbox_id: "m1".into(), name: "A".into(), email: "a@x.test".into() };
		let two = Identity {
			id: "m1~b@x.test".into(),
			mailbox_id: "m1".into(),
			name: String::new(),
			email: "b@x.test".into(),
		};
		store.set_identities(&[two.clone(), one.clone()]).unwrap();
		store.set_identities(&[one.clone(), two.clone()]).unwrap();
		assert_eq!(store.identities().unwrap(), [one, two], "Kite's order, the old list gone");
		store
			.set_bounced(&[Bounced {
				address: "Bo@X.test".into(),
				reason: "complaint".into(),
				detail: Some("spam".into()),
			}])
			.unwrap();
		store.add_bounced(&["bo@x.test".into(), "new@x.test".into()]).unwrap();
		let listed = store.bounced().unwrap();
		assert_eq!(listed.iter().map(|entry| entry.address.as_str()).collect::<Vec<_>>(), ["bo@x.test", "new@x.test"]);
		assert_eq!(listed[0].reason, "complaint", "a refusal never overwrites what Kite said");
		store.clear().unwrap();
		assert!(store.identities().unwrap().is_empty() && store.bounced().unwrap().is_empty());
	}

	/// Files are kept with the draft, in order, and count as a change; they cannot change while it is being sent, and
	/// go with it when it is forgotten.
	#[test]
	fn attachments_are_kept_with_their_draft_and_count_as_a_change() {
		let store = DraftStore::memory().unwrap();
		let draft = Draft::new("m1", "o@x.test", 1);
		store.insert(&draft, None).unwrap();
		let ids = store
			.add_attachments(
				&draft.id,
				&[NewAttachment::file("one.pdf", b"1".to_vec()), NewAttachment::file("two.png", b"22".to_vec())],
				2,
			)
			.unwrap()
			.unwrap();
		let kept = store.attachments(&draft.id).unwrap();
		assert_eq!(
			kept.iter().map(|file| (file.name.as_str(), file.size)).collect::<Vec<_>>(),
			[("one.pdf", 1), ("two.png", 2)]
		);
		assert_eq!(store.attachment_content(&ids[1]).unwrap().as_deref(), Some(&b"22"[..]));
		assert!(store.get(&draft.id).unwrap().unwrap().unsaved(), "a file is a change to save");
		store.set_blob(&ids[0], "up~1").unwrap();
		assert_eq!(store.attachments(&draft.id).unwrap()[0].blob_id.as_deref(), Some("up~1"));
		store.forget_blobs(&draft.id).unwrap();
		assert!(store.attachments(&draft.id).unwrap().iter().all(|file| file.blob_id.is_none()));
		let revision = store.get(&draft.id).unwrap().unwrap().revision;
		assert!(store.remove_attachment(&draft.id, &ids[0], 3).unwrap());
		assert_eq!(store.get(&draft.id).unwrap().unwrap().revision, revision + 1);
		assert!(!store.remove_attachment(&draft.id, &ids[0], 3).unwrap(), "already gone");
		assert!(store.queue_send(&draft.id, 5, &[]).unwrap());
		assert!(!store.remove_attachment(&draft.id, &ids[1], 4).unwrap(), "not while it is being sent");
		assert_eq!(store.add_attachments(&draft.id, &[NewAttachment::file("x", vec![])], 4).unwrap(), None);
		store.forget(&draft.id).unwrap();
		assert_eq!(store.attachment_content(&ids[1]).unwrap(), None, "forgotten with the draft");
	}

	#[test]
	fn the_limits_are_kept_as_last_read() {
		let store = DraftStore::memory().unwrap();
		assert_eq!(store.limits().unwrap(), Limits::default());
		let limits = Limits { max_count: 3, max_bytes: 4, max_upload: 5 };
		store.set_limits(&limits).unwrap();
		assert_eq!(store.limits().unwrap(), limits);
	}

	#[test]
	fn a_version_1_database_is_moved_on_with_its_drafts() {
		let directory = std::env::temp_dir().join(format!("kite-drafts-{}", super::super::new_draft_id()));
		std::fs::create_dir_all(&directory).unwrap();
		let path = directory.join("drafts.sqlite");
		{
			let conn = Connection::open(&path).unwrap();
			conn.execute_batch(SCHEMA).unwrap();
			conn.pragma_update(None, "user_version", 1).unwrap();
			conn.execute(
				"INSERT INTO draft (id, mailbox_id, from_addr, message_id, created_at, updated_at, text)
				 VALUES ('dft_old', 'm1', 'o@x.test', 'kite.1@x.test', 1, 1, 'kept')",
				[],
			)
			.unwrap();
		}
		let store = DraftStore::open(&path).unwrap();
		let old = store.get("dft_old").unwrap().unwrap();
		assert_eq!((old.text.as_str(), old.sending, old.confirmed.len()), ("kept", Sending::No, 0));
		let file = NewAttachment::file("a.txt", b"kept too".to_vec());
		assert!(store.add_attachments("dft_old", &[file], 2).unwrap().is_some(), "attachments after the move");
		assert!(store.queue_send("dft_old", 5, &[]).unwrap());
		drop(store);
		let again = DraftStore::open(&path).unwrap();
		assert_eq!(
			again.get("dft_old").unwrap().unwrap().sending,
			Sending::Waiting,
			"opened again, not migrated twice"
		);
		std::fs::remove_dir_all(&directory).unwrap();
	}
}
