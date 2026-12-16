//! The drafts on this Mac (`drafts.sqlite` in the account's folder): a database of its own, like the outbox, because
//! the cache may be thrown away and synced again at any time and this holds the only copy of what was typed. WAL with
//! `synchronous = FULL`, so a draft written is on disk before the composer goes on. The composer (UI thread) and the
//! sync task (the engine's thread) each have their own connection; every write is one statement or one transaction.

use std::path::Path;

use rusqlite::{Connection, OpenFlags, OptionalExtension as _, Transaction, TransactionBehavior, params};

use super::attachments::{Attachment, Limits, NewAttachment};
use super::{Bounced, Draft, Fields, Identity, Kind, Sending};

pub type Result<T> = rusqlite::Result<T>;

/// `user_version`. Bump it with a migration once a build has shipped.
const VERSION: i64 = 4;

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
  tidy TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  error TEXT
);
CREATE INDEX IF NOT EXISTS draft_replaces_idx ON draft(replaces);";

/// Version 2 (phase 4b): sending (with `not_sent`: the draft's error is why a send did not go out, not a refused save),
/// and what the composer offers: the addresses the user may send as, the bounced list and Kite's undo-send delay, as
/// last read.
const SENDING: &str = "ALTER TABLE draft ADD COLUMN sending INTEGER NOT NULL DEFAULT 0;
ALTER TABLE draft ADD COLUMN not_sent INTEGER NOT NULL DEFAULT 0;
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

/// Version 4: the names of a forward's files that were not carried over, by why ([`LeftOut`] as JSON), so a composer
/// opened later still says so.
const LEFT_OUT: &str = "ALTER TABLE draft ADD COLUMN left_out TEXT;";

/// Runs the migrations the database still needs, in one transaction that holds the write lock before it reads the
/// version: the composer and the sync task each open the drafts, and the second must see what the first migrated.
fn migrate(conn: &Connection) -> Result<()> {
	let transaction = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
	let version: i64 = transaction.query_row("PRAGMA user_version", [], |row| row.get(0))?;
	if version >= VERSION {
		return Ok(());
	}
	if version < 1 {
		transaction.execute_batch(SCHEMA)?;
	}
	if version < 2 {
		transaction.execute_batch(SENDING)?;
	}
	if version < 3 {
		transaction.execute_batch(ATTACHMENTS)?;
	}
	if version < 4 {
		transaction.execute_batch(LEFT_OUT)?;
	}
	transaction.pragma_update(None, "user_version", VERSION)?;
	transaction.commit()
}

const COLUMNS: &str = "id, mailbox_id, from_addr, to_addr, cc_addr, bcc_addr, subject, html, text, kind, parent_id,
  in_reply_to, refs, resolved, message_id, server_id, revision, saved_revision, open, created_at, updated_at, error,
  sending, send_at, confirmed, not_sent, left_out";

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
		not_sent: row.get(25)?,
		left_out: row.get(26)?,
	})
}

/// The sends this Mac still holds: drafts waiting for their time (or a connection), and sends whose outcome is not
/// known yet (out, or being checked). Signing out deletes the drafts, so it asks about these first.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct HeldSends {
	pub waiting: Vec<String>,
	pub unsettled: Vec<String>,
}

impl HeldSends {
	pub fn is_empty(&self) -> bool {
		self.waiting.is_empty() && self.unsettled.is_empty()
	}

	pub fn count(&self) -> usize {
		self.waiting.len() + self.unsettled.len()
	}
}

/// A draft the person deleted, whose copies on Kite are still to be destroyed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Discarded {
	pub id: String,
	pub mailbox_id: String,
	pub message_id: String,
	pub server_id: Option<String>,
	pub replaces: Option<String>,
	/// Earlier copies a save left to destroy ([`DraftStore::tidy`]).
	pub tidy: Vec<String>,
}

fn ids_of(json: &str) -> Vec<String> {
	serde_json::from_str(json).unwrap_or_default()
}

fn json_of(ids: &[String]) -> String {
	serde_json::to_string(ids).unwrap_or_else(|_| "[]".into())
}

/// Puts files on a draft after the ones it has: their ids.
fn insert_files(transaction: &Connection, draft_id: &str, files: &[&NewAttachment]) -> Result<Vec<String>> {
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

/// The sizes of a draft's files as stored: what new files are measured against, in the write that adds them.
fn stored_sizes(transaction: &Connection, draft_id: &str) -> Result<Vec<u64>> {
	let mut statement = transaction.prepare_cached("SELECT size FROM attachment WHERE draft_id = ?1")?;
	let sizes = statement.query_map(params![draft_id], |row| row.get::<_, i64>(0))?;
	sizes.map(|size| size.map(|size| size.max(0) as u64)).collect()
}

/// What adding files to a draft came to ([`DraftStore::add_attachments`]).
#[derive(Debug, PartialEq, Eq)]
pub enum Added {
	/// The new files' ids.
	Files(Vec<String>),
	/// With the files the draft holds they would pass a limit: why, in the web composer's words. Nothing was added.
	Refused(String),
	/// The draft is gone, deleted or being sent.
	Gone,
}

impl Added {
	/// The new files' ids, when they were added.
	pub fn ids(self) -> Option<Vec<String>> {
		match self {
			Added::Files(ids) => Some(ids),
			Added::Refused(_) | Added::Gone => None,
		}
	}
}

/// What reading the headers of the message answered wrote ([`DraftStore::resolve`]).
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Resolved {
	/// The reply all's Cc was written.
	pub cc: bool,
	/// The forward's files kept with the draft.
	pub carried: usize,
	/// The names of the forward's files that were not carried over, by why: those given, and those that did not fit
	/// beside the ones the person added meanwhile.
	pub left_out: LeftOut,
}

/// The names of a forward's files that were not carried over, by why. Kept with the draft (`left_out`, as
/// [`LeftOut::json`]).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct LeftOut {
	/// Over the attachment limits.
	pub too_large: Vec<String>,
	/// No longer on Kite.
	pub gone: Vec<String>,
	/// Kite would not hand them over, try after try.
	pub unreadable: Vec<String>,
}

impl LeftOut {
	pub fn is_empty(&self) -> bool {
		self.too_large.is_empty() && self.gone.is_empty() && self.unreadable.is_empty()
	}

	/// As the composer reads it, in the notice and from the draft.
	pub fn json(&self) -> serde_json::Value {
		serde_json::json!({ "tooLarge": self.too_large, "gone": self.gone, "unreadable": self.unreadable })
	}
}

pub struct DraftStore {
	conn: Connection,
}

/// What a draft says when its send may have gone out: kept until the next send.
const UNCERTAIN: [&str; 3] =
	[super::send::MAY_NOT_HAVE_BEEN_SENT, super::send::PROBABLY_SENT, super::send::DELIVERY_UNKNOWN];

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
			migrate(&conn)?;
		}
		Ok(DraftStore { conn })
	}

	/// An in-memory store, for tests.
	pub fn memory() -> Result<DraftStore> {
		let conn = Connection::open_in_memory()?;
		migrate(&conn)?;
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

	/// A transaction that takes the write lock at once (`BEGIN IMMEDIATE`): the composer's writer and the sync task
	/// each read and then write the same row, and a deferred one would fail when the other wrote in between.
	fn immediate(&self) -> Result<rusqlite::Transaction<'_>> {
		rusqlite::Transaction::new_unchecked(&self.conn, rusqlite::TransactionBehavior::Immediate)
	}

	/// Puts the mailbox's own address in place of a From Kite refused, if the draft still has that From (a change of
	/// the person's is never overwritten). Counted as a change, so the draft is saved again.
	pub fn set_from(&self, id: &str, was: &str, from: &str) -> Result<bool> {
		let changed = self.conn.execute(
			"UPDATE draft SET from_addr = ?3, revision = revision + 1 WHERE id = ?1 AND from_addr = ?2 AND discarded = 0",
			params![id, was, from],
		)?;
		Ok(changed > 0)
	}

	/// Writes what a composer changed since `since` (the fields as it last had them written): a field it did not
	/// change keeps what the row holds now, which the sync task may have filled in meanwhile (a reply all's Cc), so a
	/// snapshot taken before that never writes the old value back. The read and the write are one transaction.
	pub fn write_changes(&self, id: &str, since: &Fields, fields: &Fields, now_ms: i64) -> Result<Option<Draft>> {
		let transaction = self.immediate()?;
		let Some(current) = self.get(id)? else { return Ok(None) };
		let written = self.write(id, &current.fields().with_changes(since, fields), now_ms)?;
		transaction.commit()?;
		Ok(written)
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

	/// Drafts Kite does not hold yet, deleted ones still on Kite, and earlier copies still to destroy: the sync
	/// task's work after a restart.
	pub fn waiting(&self) -> Result<Vec<String>> {
		let mut statement = self.conn.prepare_cached(
			"SELECT id FROM draft WHERE discarded = 1 OR revision > saved_revision OR replaces IS NOT NULL OR sending <> 0
			   OR tidy <> '[]'
			 ORDER BY updated_at",
		)?;
		let rows = statement.query_map([], |row| row.get(0))?;
		rows.collect()
	}

	/// Deletes a draft here. One that was never saved on Kite (and replaces nothing) is gone at once; otherwise it is
	/// kept, marked, until the sync task destroyed its copies. True when there is something to destroy on Kite.
	pub fn discard(&self, id: &str, now_ms: i64) -> Result<bool> {
		let transaction = self.immediate()?;
		let on_kite = discard_in(&transaction, id, now_ms)?;
		transaction.commit()?;
		Ok(on_kite)
	}

	/// A composer closed: the draft is not shown any more, and one with nothing in it (never saved, taking nothing
	/// over) is deleted, in one write, so a crash between the two never leaves an empty draft to save.
	pub fn close(&self, id: &str, now_ms: i64) -> Result<()> {
		let transaction = self.immediate()?;
		transaction.execute("UPDATE draft SET open = 0 WHERE id = ?1", params![id])?;
		let empty = transaction
			.query_row(&format!("SELECT {COLUMNS} FROM draft WHERE id = ?1"), params![id], draft)
			.optional()?
			.is_some_and(|draft| draft.is_empty() && draft.server_id.is_none());
		let files: i64 =
			transaction
				.query_row("SELECT count(*) FROM attachment WHERE draft_id = ?1", params![id], |row| row.get(0))?;
		let empty = empty && files == 0;
		let replaces: Option<String> = transaction
			.query_row("SELECT replaces FROM draft WHERE id = ?1", params![id], |row| row.get(0))
			.optional()?
			.flatten();
		if empty && replaces.is_none() {
			discard_in(&transaction, id, now_ms)?;
		}
		transaction.commit()
	}

	/// A deleted draft whose copies on Kite are still to be destroyed.
	pub fn discarded(&self, id: &str) -> Result<Option<Discarded>> {
		self.conn
			.query_row(
				"SELECT id, mailbox_id, message_id, server_id, replaces, tidy FROM draft WHERE id = ?1 AND discarded = 1",
				params![id],
				|row| {
					Ok(Discarded {
						id: row.get(0)?,
						mailbox_id: row.get(1)?,
						message_id: row.get(2)?,
						server_id: row.get(3)?,
						replaces: row.get(4)?,
						tidy: ids_of(&row.get::<_, String>(5)?),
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
		let transaction = self.immediate()?;
		transaction.execute("DELETE FROM attachment WHERE draft_id = ?1", params![id])?;
		transaction.execute("DELETE FROM draft WHERE id = ?1", params![id])?;
		transaction.commit()
	}

	/// The headers of the message answered were read: the threading, the Cc a reply all shows and the files a
	/// forward carries on, in one transaction, so a forward never gets its files twice. The Cc (`new`, replacing
	/// `opened`) is written only while the draft still has the Cc it opened with: one changed meanwhile is the
	/// person's. The files are measured, in the same write, against the limits with the files the draft holds (the
	/// person may have added some before the headers were read): those that do not fit are left out.
	pub fn resolve(
		&self,
		id: &str,
		in_reply_to: Option<&str>,
		references: &[String],
		cc: Option<(&str, &str)>,
		files: &[NewAttachment],
	) -> Result<Resolved> {
		self.resolve_leaving_out(id, in_reply_to, references, cc, files, LeftOut::default())
	}

	/// [`DraftStore::resolve`] for a forward that left files out already (`left_out`): kept with the draft in the same
	/// write, with those that do not fit, so a composer opened later says so.
	pub fn resolve_leaving_out(
		&self,
		id: &str,
		in_reply_to: Option<&str>,
		references: &[String],
		cc: Option<(&str, &str)>,
		files: &[NewAttachment],
		mut left_out: LeftOut,
	) -> Result<Resolved> {
		let refs = serde_json::to_string(references).unwrap_or_else(|_| "[]".into());
		let transaction = self.immediate()?;
		let limits = self.limits()?;
		let mut sizes = stored_sizes(&transaction, id)?;
		let files: Vec<&NewAttachment> = files
			.iter()
			.filter(|file| {
				let size = file.bytes.len() as u64;
				if limits.refusal(&sizes, &[size]).is_some() {
					left_out.too_large.push(file.name.clone());
					return false;
				}
				sizes.push(size);
				true
			})
			.collect();
		let current: Option<String> = transaction
			.query_row("SELECT cc_addr FROM draft WHERE id = ?1", params![id], |row| row.get(0))
			.optional()?;
		let applies = matches!((&current, cc), (Some(current), Some((_, opened))) if current == opened);
		let cc = cc.filter(|_| applies).map(|(new, _)| new);
		let noted = (!left_out.is_empty()).then(|| left_out.json().to_string());
		let changed = transaction.execute(
			"UPDATE draft SET in_reply_to = ?2, refs = ?3, resolved = 1, cc_addr = coalesce(?4, cc_addr),
			   revision = revision + (?4 IS NOT NULL OR ?5), left_out = ?6
			 WHERE id = ?1 AND resolved = 0",
			params![id, in_reply_to, refs, cc, !files.is_empty(), noted],
		)?;
		if changed == 1 {
			insert_files(&transaction, id, &files)?;
		}
		transaction.commit()?;
		Ok(Resolved {
			cc: applies && changed == 1,
			carried: if changed == 1 { files.len() } else { 0 },
			left_out: if changed == 1 { left_out } else { LeftOut::default() },
		})
	}

	/// Kite holds `revision` now, as `server_id`; `earlier` (the copies it replaces) are to be destroyed, recorded in
	/// the same write, so no crash between the two loses them. The message the draft took over stays to be replaced
	/// until a destroy of it went through ([`Self::tidied`]). The id goes with its revision: an answer older than the
	/// copy the row names makes that answer's copy one more to destroy, never the current one.
	pub fn saved(&self, id: &str, revision: i64, server_id: &str, earlier: &[String]) -> Result<()> {
		let transaction = self.immediate()?;
		let held: Option<(i64, Option<String>)> = transaction
			.query_row("SELECT saved_revision, server_id FROM draft WHERE id = ?1", params![id], |row| {
				Ok((row.get(0)?, row.get(1)?))
			})
			.optional()?;
		let Some((held_revision, held_id)) = held else { return Ok(()) };
		let current = revision >= held_revision || held_id.is_none();
		let kept = if current { server_id.to_string() } else { held_id.clone().unwrap_or_default() };
		let mut tidy = self.tidy(id)?;
		tidy.extend(earlier.iter().cloned());
		if current {
			tidy.extend(held_id);
		} else {
			tidy.push(server_id.to_string());
		}
		tidy.retain(|copy| copy != &kept);
		tidy.sort();
		tidy.dedup();
		// A send's uncertain outcome stays said: saving the draft again tells nothing about it.
		transaction.execute(
			"UPDATE draft SET saved_revision = max(saved_revision, ?2), server_id = ?3,
			   error = CASE WHEN ?5 AND NOT (not_sent = 1 AND error IN (?6, ?7, ?8)) THEN NULL ELSE error END,
			   not_sent = CASE WHEN ?5 AND NOT (not_sent = 1 AND error IN (?6, ?7, ?8)) THEN 0 ELSE not_sent END,
			   tidy = ?4
			 WHERE id = ?1",
			params![id, revision, kept, json_of(&tidy), current, UNCERTAIN[0], UNCERTAIN[1], UNCERTAIN[2]],
		)?;
		transaction.commit()
	}

	/// The earlier copies still to destroy on Kite.
	pub fn tidy(&self, id: &str) -> Result<Vec<String>> {
		Ok(self
			.conn
			.query_row("SELECT tidy FROM draft WHERE id = ?1", params![id], |row| row.get::<_, String>(0))
			.optional()?
			.map(|json| ids_of(&json))
			.unwrap_or_default())
	}

	/// A destroy of `asked` was answered: what Kite did not confirm gone (`left`) stays to be destroyed, the rest is
	/// forgotten, and the message the draft took over with it once it is gone.
	pub fn tidied(&self, id: &str, asked: &[String], left: &[String]) -> Result<()> {
		let transaction = self.immediate()?;
		let mut tidy = self.tidy(id)?;
		tidy.retain(|copy| !asked.contains(copy) || left.contains(copy));
		let replaces = self.replaces(id)?;
		let replaced = replaces.is_some_and(|old| asked.contains(&old) && !left.contains(&old));
		transaction.execute(
			"UPDATE draft SET tidy = ?2, replaces = CASE WHEN ?3 THEN NULL ELSE replaces END WHERE id = ?1",
			params![id, json_of(&tidy), replaced],
		)?;
		transaction.commit()
	}

	/// A save is about to be asked for: from now on Kite may hold a copy, even if no answer ever says so. False when
	/// the draft was deleted (or forgotten) meanwhile: then nothing may be created for it.
	pub fn attempted(&self, id: &str) -> Result<bool> {
		Ok(self.conn.execute("UPDATE draft SET attempted = 1 WHERE id = ?1 AND discarded = 0", params![id])? > 0)
	}

	/// Why the last save failed (None once it is saved).
	/// Kite refused (or, with None, took) a save of the draft. A send's uncertain outcome is kept over it: the
	/// composer hears of the refusal at once, and the warning lasts until the next send.
	pub fn set_error(&self, id: &str, error: Option<&str>) -> Result<()> {
		self.conn.execute(
			"UPDATE draft SET error = ?2, not_sent = 0
			 WHERE id = ?1 AND NOT (not_sent = 1 AND error IN (?3, ?4, ?5))",
			params![id, error, UNCERTAIN[0], UNCERTAIN[1], UNCERTAIN[2]],
		)?;
		Ok(())
	}

	/// Forgets every draft and what was read for the composer: tests only (nothing in the app empties the drafts;
	/// an account's folder goes only through `signin::remove_folder`).
	#[cfg(test)]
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
			"UPDATE draft SET sending = 1, send_at = ?2, confirmed = ?3, open = 0, error = NULL, not_sent = 0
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

	/// The send request is about to leave: from now on Undo is too late and the send is never asked for again. Only
	/// the send that was checked: the one leaving at `send_at` with `revision` as Kite holds it. False when Undo came
	/// first, or Undo and another Send (a later time, maybe another version).
	pub fn claim_send(&self, id: &str, send_at: Option<i64>, revision: i64) -> Result<bool> {
		let changed = self.conn.execute(
			"UPDATE draft SET sending = 2
			 WHERE id = ?1 AND sending = 1 AND send_at IS ?2 AND revision = ?3 AND saved_revision = ?3",
			params![id, send_at, revision],
		)?;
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
			"UPDATE draft SET sending = 0, send_at = NULL, open = 1, error = ?2, not_sent = 1 WHERE id = ?1",
			params![id, error],
		)?;
		Ok(())
	}

	/// [`DraftStore::send_failed`] only for the send that was read: the one waiting to leave at `send_at` with
	/// `revision`. False when Undo came first, maybe with another Send (a later time): that send is not given back.
	pub fn send_failed_for(&self, id: &str, send_at: Option<i64>, revision: i64, error: &str) -> Result<bool> {
		let changed = self.conn.execute(
			"UPDATE draft SET sending = 0, send_at = NULL, open = 1, error = ?4, not_sent = 1
			 WHERE id = ?1 AND sending = 1 AND send_at IS ?2 AND revision = ?3",
			params![id, send_at, revision, error],
		)?;
		Ok(changed == 1)
	}

	/// Like [`DraftStore::send_failed`], for a send whose copy on Kite is gone (most likely sent, which nothing can
	/// prove): this Mac keeps the draft, as not saved on Kite, so a close keeps it in Drafts and Send saves it first.
	pub fn send_gone(&self, id: &str, error: &str) -> Result<()> {
		self.conn.execute(
			"UPDATE draft SET sending = 0, send_at = NULL, open = 1, error = ?2, not_sent = 1, server_id = NULL,
			   saved_revision = 0
			 WHERE id = ?1",
			params![id, error],
		)?;
		Ok(())
	}

	/// The sends not settled yet ([`HeldSends`]).
	pub fn held_sends(&self) -> Result<HeldSends> {
		let mut statement = self
			.conn
			.prepare_cached("SELECT id, sending FROM draft WHERE sending <> 0 AND discarded = 0 ORDER BY updated_at")?;
		let rows = statement.query_map([], |row| Ok((row.get::<_, String>(0)?, Sending::from_raw(row.get(1)?))))?;
		let mut held = HeldSends::default();
		for row in rows {
			let (id, sending) = row?;
			if sending == Sending::Waiting { held.waiting.push(id) } else { held.unsettled.push(id) }
		}
		Ok(held)
	}

	/// How many drafts hold a version Kite does not have yet (text, recipients or files written here, not saved): a
	/// folder holding one is kept ([`crate::signin::remove_folder`]), like one holding a send. A send is not counted
	/// here ([`DraftStore::held_sends`] does), nor a draft being deleted: Kite's copy of that one is what goes.
	pub fn unsaved_count(&self) -> Result<usize> {
		let count: i64 = self.conn.query_row(
			"SELECT count(*) FROM draft WHERE discarded = 0 AND sending = 0 AND revision > saved_revision",
			[],
			|row| row.get(0),
		)?;
		Ok(usize::try_from(count).unwrap_or(0))
	}

	/// Send Now (before signing out): every waiting send leaves now instead of at the end of its undo delay (a time
	/// already past stays). Answers every waiting draft, for the task to run each now: one whose time had passed may
	/// still wait for its earlier copies to go, on the outbox's backoff. A send whose time the task already read finds
	/// its claim refused and reads it again.
	pub fn send_now(&self, now_ms: i64) -> Result<Vec<String>> {
		let mut statement = self.conn.prepare_cached(
			"UPDATE draft SET send_at = min(coalesce(send_at, ?1), ?1) WHERE sending = 1 AND discarded = 0 RETURNING id",
		)?;
		let rows = statement.query_map(params![now_ms], |row| row.get(0))?;
		rows.collect()
	}

	/// Signing out without sending: every waiting send is taken back, as Undo does (the draft marked shown, so it
	/// comes back with the account should signing out stop), so nothing leaves once the account is gone. A send
	/// already out is not: its outcome is still to be checked. Answers the drafts taken back.
	pub fn drop_waiting_sends(&self) -> Result<Vec<String>> {
		let mut statement = self
			.conn
			.prepare_cached("UPDATE draft SET sending = 0, send_at = NULL, open = 1 WHERE sending = 1 RETURNING id")?;
		let rows = statement.query_map([], |row| row.get(0))?;
		rows.collect()
	}

	/// A send that never reached Kite, while signing out discards the sends: taken back instead of waiting again.
	/// False when it is no longer out.
	pub fn drop_send(&self, id: &str) -> Result<bool> {
		let changed = self.conn.execute(
			"UPDATE draft SET sending = 0, send_at = NULL, open = 1 WHERE id = ?1 AND sending = 2",
			params![id],
		)?;
		Ok(changed == 1)
	}

	/// Which of `ids` are drafts again, not given back with why (taken back by Discard, or by the person).
	pub fn taken_back(&self, ids: &[String]) -> Result<Vec<String>> {
		let mut statement = self
			.conn
			.prepare_cached("SELECT 1 FROM draft WHERE id = ?1 AND discarded = 0 AND sending = 0 AND not_sent = 0")?;
		let mut taken = Vec::new();
		for id in ids {
			if statement.exists(params![id])? {
				taken.push(id.clone());
			}
		}
		Ok(taken)
	}

	/// How many of `ids` a send gave back (kept here, opened again with why).
	pub fn given_back(&self, ids: &[String]) -> Result<usize> {
		let mut count = 0;
		let mut statement = self
			.conn
			.prepare_cached("SELECT 1 FROM draft WHERE id = ?1 AND discarded = 0 AND sending = 0 AND not_sent = 1")?;
		for id in ids {
			if statement.exists(params![id])? {
				count += 1;
			}
		}
		Ok(count)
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
		let transaction = self.immediate()?;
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
		let transaction = self.immediate()?;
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

	/// Adds files to a draft being written (the revision goes up, so the next save carries them). They are measured
	/// against the limits with the files the draft holds, in the same write, so two attaches started together cannot
	/// pass them between them (the composer measures first too, before reading a file); all or none are added.
	pub fn add_attachments(&self, draft_id: &str, files: &[NewAttachment], now_ms: i64) -> Result<Added> {
		let transaction = self.immediate()?;
		let changed = transaction.execute(
			"UPDATE draft SET revision = revision + 1, updated_at = ?2 WHERE id = ?1 AND discarded = 0 AND sending = 0",
			params![draft_id, now_ms],
		)?;
		if changed == 0 {
			return Ok(Added::Gone);
		}
		let adding: Vec<u64> = files.iter().map(|file| file.bytes.len() as u64).collect();
		if let Some(refusal) = self.limits()?.refusal(&stored_sizes(&transaction, draft_id)?, &adding) {
			// Not committed: the revision stays as it was.
			return Ok(Added::Refused(refusal));
		}
		let ids = insert_files(&transaction, draft_id, &files.iter().collect::<Vec<_>>())?;
		transaction.commit()?;
		Ok(Added::Files(ids))
	}

	/// Takes a file off a draft being written. False when it is not there or the draft is being sent.
	pub fn remove_attachment(&self, draft_id: &str, id: &str, now_ms: i64) -> Result<bool> {
		let transaction = self.immediate()?;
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

/// [`DraftStore::discard`] inside a write already begun.
fn discard_in(conn: &Connection, id: &str, now_ms: i64) -> Result<bool> {
	let on_kite: Option<bool> = conn
		.query_row(
			"SELECT server_id IS NOT NULL OR replaces IS NOT NULL OR attempted = 1 OR tidy <> '[]' FROM draft
			 WHERE id = ?1",
			params![id],
			|row| row.get(0),
		)
		.optional()?;
	let on_kite = on_kite.unwrap_or(false);
	if on_kite {
		conn.execute("UPDATE draft SET discarded = 1, open = 0, updated_at = ?2 WHERE id = ?1", params![id, now_ms])?;
	} else {
		conn.execute("DELETE FROM attachment WHERE draft_id = ?1", params![id])?;
		conn.execute("DELETE FROM draft WHERE id = ?1", params![id])?;
	}
	Ok(on_kite)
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
		store.saved(&draft.id, 1, "srv-1", &[]).unwrap();
		let shown = store.get(&draft.id).unwrap().unwrap();
		assert!(shown.unsaved(), "Kite holds the first version only");
		assert_eq!(shown.server_id.as_deref(), Some("srv-1"));
		store.saved(&draft.id, 2, "srv-2", &[]).unwrap();
		assert_eq!(store.tidy(&draft.id).unwrap(), ["srv-1"], "the copy before it is one to destroy");
		store.tidied(&draft.id, &["srv-1".into()], &[]).unwrap();
		store.saved(&draft.id, 1, "srv-0", &[]).unwrap();
		let held = store.get(&draft.id).unwrap().unwrap();
		assert_eq!(
			(held.saved_revision, held.server_id.as_deref()),
			(2, Some("srv-2")),
			"an older answer never goes back"
		);
		assert_eq!(store.tidy(&draft.id).unwrap(), ["srv-0"], "its copy is one more to destroy");
		store.tidied(&draft.id, &["srv-0".into()], &[]).unwrap();
		assert_eq!(store.waiting().unwrap(), Vec::<String>::new());
	}

	#[test]
	fn closing_hides_a_draft_and_deletes_an_empty_one() {
		let store = DraftStore::memory().unwrap();
		let empty = Draft::new("m1", "owner@example.com", 1);
		store.insert(&empty, None).unwrap();
		store.close(&empty.id, 2).unwrap();
		assert_eq!(store.get(&empty.id).unwrap(), None, "nothing in it: gone");
		let written_draft = Draft::new("m1", "owner@example.com", 1);
		store.insert(&written_draft, None).unwrap();
		written(&store, &written_draft, "Hello", 2);
		store.close(&written_draft.id, 3).unwrap();
		let with_a_file = Draft::new("m1", "owner@example.com", 1);
		store.insert(&with_a_file, None).unwrap();
		store.add_attachments(&with_a_file.id, &[NewAttachment::file("a.txt", b"a".to_vec())], 2).unwrap();
		store.close(&with_a_file.id, 3).unwrap();
		assert!(store.get(&with_a_file.id).unwrap().is_some(), "a file is something in it");
		let kept = store.get(&written_draft.id).unwrap().expect("kept");
		assert!(!kept.open);
		assert_eq!(store.open_drafts().unwrap(), Vec::<Draft>::new());
		// Untouched, but taking over a message of Kite's Drafts: kept, so that message is never destroyed by it.
		let taking_over = Draft::new("m1", "owner@example.com", 1);
		store.insert(&taking_over, Some("msg-old")).unwrap();
		store.close(&taking_over.id, 3).unwrap();
		let kept = store.get(&taking_over.id).unwrap().expect("kept");
		assert!(!kept.open);
		assert_eq!(store.discarded(&taking_over.id).unwrap(), None, "not deleted");
		assert_eq!(store.replaces(&taking_over.id).unwrap().as_deref(), Some("msg-old"));
	}

	/// Deleting a draft takes its files with it: at once for one Kite never had, and for one it had once the sync task
	/// destroyed its copies (and forgot it). Another draft's files stay.
	#[test]
	fn deleting_a_draft_deletes_its_files() {
		let store = DraftStore::memory().unwrap();
		let files = |store: &DraftStore| -> i64 {
			store.conn.query_row("SELECT count(*) FROM attachment", [], |row| row.get(0)).unwrap()
		};
		let with_file = |name: &str| {
			let draft = Draft::new("m1", "o@x.test", 1);
			store.insert(&draft, None).unwrap();
			store.add_attachments(&draft.id, &[NewAttachment::file(name, b"a".to_vec())], 2).unwrap();
			draft
		};
		let local = with_file("local.txt");
		let saved = with_file("saved.txt");
		let other = with_file("other.txt");
		assert!(store.attempted(&saved.id).unwrap());
		assert_eq!(files(&store), 3);
		assert!(!store.discard(&local.id, 3).unwrap(), "never on Kite: gone at once");
		assert_eq!(files(&store), 2, "with its file");
		assert!(store.discard(&saved.id, 3).unwrap(), "on Kite: kept until its copies are destroyed");
		assert_eq!(store.attachments(&saved.id).unwrap().len(), 1);
		store.forget(&saved.id).unwrap();
		assert_eq!(files(&store), 1);
		assert_eq!(store.attachments(&other.id).unwrap().len(), 1, "another draft's file stays");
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
		assert!(store.attempted(&asked.id).unwrap(), "a live draft is claimed");
		assert!(store.discard(&asked.id, 2).unwrap());
		assert!(store.discarded(&asked.id).unwrap().is_some());
		store.forget(&asked.id).unwrap();

		assert!(!store.attempted(&asked.id).unwrap(), "a deleted one never is: no create goes to Kite");
		assert!(!store.attempted("dft_unknown").unwrap());

		let saved = Draft::new("m1", "owner@example.com", 1);
		store.insert(&saved, None).unwrap();
		store.saved(&saved.id, 0, "srv-1", &[]).unwrap();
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
		store.saved(&draft.id, 0, "srv-1", &["msg-old".into()]).unwrap();
		assert_eq!(store.replaces(&draft.id).unwrap().as_deref(), Some("msg-old"), "until it is destroyed");
		assert_eq!(store.tidy(&draft.id).unwrap(), ["msg-old"]);
		// Kite refused the destroy: kept, and the draft still waits.
		store.tidied(&draft.id, &["msg-old".into()], &["msg-old".into()]).unwrap();
		assert_eq!(store.replaces(&draft.id).unwrap().as_deref(), Some("msg-old"));
		assert_eq!(store.waiting().unwrap(), std::slice::from_ref(&draft.id));
		store.tidied(&draft.id, &["msg-old".into()], &[]).unwrap();
		assert_eq!(store.replaces(&draft.id).unwrap(), None);
		assert!(store.tidy(&draft.id).unwrap().is_empty());
		assert!(store.waiting().unwrap().is_empty());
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
		assert!(store.resolve(&forward.id, Some("p@x"), &[], None, &files).is_ok());
		let resolved = store.get(&forward.id).unwrap().unwrap();
		assert_eq!(resolved.revision, 1, "the files are a change");
		assert_eq!(store.attachments(&forward.id).unwrap().len(), 1, "a forward's files come with its headers");
		store.resolve(&forward.id, Some("p@x"), &[], None, &files).unwrap();
		assert_eq!(store.attachments(&forward.id).unwrap().len(), 1, "never twice");

		let mut reply = Draft::new("m1", "owner@example.com", 1);
		reply.resolved = false;
		store.insert(&reply, None).unwrap();
		assert!(store.resolve(&reply.id, Some("p@x"), &[], Some(("bo@x.test", "")), &[]).unwrap().cc);
		let resolved = store.get(&reply.id).unwrap().unwrap();
		assert_eq!((resolved.cc.as_str(), resolved.revision), ("bo@x.test", 1));
		// A Cc changed since the composer opened is the person's: the read one is not written.
		let mut later = Draft::new("m1", "owner@example.com", 1);
		later.cc = "bo@x.test".into();
		later.resolved = false;
		store.insert(&later, None).unwrap();
		let mut fields = later.fields();
		fields.cc = "pat@x.test".into();
		store.write(&later.id, &fields, 2).unwrap();
		assert!(
			!store.resolve(&later.id, Some("p@x"), &[], Some(("bo@x.test, ann@x.test", "bo@x.test")), &[]).unwrap().cc
		);
		let kept = store.get(&later.id).unwrap().unwrap();
		assert_eq!((kept.cc.as_str(), kept.revision, kept.resolved), ("pat@x.test", 1, true));
	}

	/// A body change the composer queued before the reply all's Cc was filled in does not write the old Cc back: only
	/// what the composer changed is written.
	#[test]
	fn a_queued_change_writes_only_what_the_composer_changed() {
		let store = DraftStore::memory().unwrap();
		let mut draft = Draft::new("m1", "owner@example.com", 1);
		draft.cc = "ann@x.test".into();
		draft.resolved = false;
		store.insert(&draft, None).unwrap();
		let since = draft.fields();
		let mut typed = since.clone();
		typed.text = "Yes".into();
		typed.html = "<div>Yes</div>".into();
		// The sync task fills the Cc in between the composer's snapshot and its write.
		assert!(store.resolve(&draft.id, None, &[], Some(("ann@x.test, bo@x.test", "ann@x.test")), &[]).unwrap().cc);
		let written = store.write_changes(&draft.id, &since, &typed, 2).unwrap().unwrap();
		assert_eq!((written.cc.as_str(), written.text.as_str()), ("ann@x.test, bo@x.test", "Yes"));
		assert_eq!(written.revision, 2);
		// A Cc the composer did change is written.
		let mut edited = typed.clone();
		edited.cc = "pat@x.test".into();
		let written = store.write_changes(&draft.id, &typed, &edited, 3).unwrap().unwrap();
		assert_eq!((written.cc.as_str(), written.text.as_str(), written.revision), ("pat@x.test", "Yes", 3));
		// Nothing changed: nothing written.
		assert_eq!(store.write_changes(&draft.id, &edited, &edited, 4).unwrap().unwrap().revision, 3);
	}

	#[test]
	fn a_send_waits_can_be_undone_until_it_is_claimed_and_is_never_claimed_twice() {
		let store = DraftStore::memory().unwrap();
		let draft = Draft::new("m1", "owner@example.com", 1);
		store.insert(&draft, None).unwrap();
		let draft = written(&store, &draft, "Hello", 2);
		store.saved(&draft.id, draft.revision, "srv-1", &[]).unwrap();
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
		let revision = draft.revision;
		assert!(!store.claim_send(&draft.id, Some(9_000), revision).unwrap(), "Undo came first: nothing to send");

		assert!(store.queue_send(&draft.id, 10_000, &[]).unwrap());
		assert!(!store.claim_send(&draft.id, Some(9_000), revision).unwrap(), "only the send that was checked");
		assert!(store.claim_send(&draft.id, Some(10_000), revision).unwrap());
		assert!(!store.claim_send(&draft.id, Some(10_000), revision).unwrap(), "claimed once");
		assert!(!store.undo_send(&draft.id).unwrap(), "too late once it is out");
		store.set_sending(&draft.id, Sending::Unknown).unwrap();
		assert_eq!(store.get(&draft.id).unwrap().unwrap().sending, Sending::Unknown);
		store.send_failed(&draft.id, "Kite may not have sent this message.").unwrap();
		let back = store.get(&draft.id).unwrap().unwrap();
		assert_eq!((back.sending, back.open, back.not_sent), (Sending::No, true, true));
		assert_eq!(back.error.as_deref(), Some("Kite may not have sent this message."));
		assert!(store.queue_send(&draft.id, 11_000, &[]).unwrap());
		assert!(!store.get(&draft.id).unwrap().unwrap().not_sent, "sent again: no longer given back");
	}

	/// Signing out reads the sends this Mac still holds: a queued send is never among the drafts deleted unasked. Send
	/// Now moves a waiting send's time to now; dropping them takes back only those waiting, and a send that came back
	/// is told apart.
	#[test]
	fn held_sends_are_known_before_signing_out() {
		let store = DraftStore::memory().unwrap();
		assert!(store.held_sends().unwrap().is_empty());
		let mut ids = Vec::new();
		for text in ["One", "Two", "Three"] {
			let draft = Draft::new("m1", "owner@example.com", 1);
			store.insert(&draft, None).unwrap();
			let draft = written(&store, &draft, text, 2);
			store.saved(&draft.id, draft.revision, &format!("srv-{text}"), &[]).unwrap();
			assert!(store.queue_send(&draft.id, 9_000, &[]).unwrap());
			ids.push(draft.id);
		}
		store.set_sending(&ids[1], Sending::Out).unwrap();
		store.set_sending(&ids[2], Sending::Unknown).unwrap();
		let held = store.held_sends().unwrap();
		assert_eq!((held.waiting.as_slice(), held.unsettled.len(), held.count()), (&ids[..1], 2, 3));
		assert_eq!(store.send_now(5_000).unwrap(), &ids[..1]);
		assert_eq!(store.get(&ids[0]).unwrap().unwrap().send_at, Some(5_000));
		assert_eq!(store.send_now(8_000).unwrap(), &ids[..1], "still run now, its time past");
		assert_eq!(store.get(&ids[0]).unwrap().unwrap().send_at, Some(5_000), "never later than it was");
		store.close(&ids[0], 3).unwrap();
		assert_eq!(store.drop_waiting_sends().unwrap(), &ids[..1]);
		assert!(store.get(&ids[0]).unwrap().unwrap().open, "comes back with the account");
		let held = store.held_sends().unwrap();
		assert!(held.waiting.is_empty() && held.unsettled.len() == 2, "a send out is still to be checked");
		assert_eq!(store.given_back(&ids).unwrap(), 0, "taken back by the person is not given back");
		assert_eq!(store.taken_back(&ids).unwrap(), &ids[..1]);
		assert!(store.drop_send(&ids[1]).unwrap(), "out, and known never to have reached Kite");
		assert!(!store.drop_send(&ids[2]).unwrap(), "its outcome unknown: still checked");
		store.send_failed(&ids[2], "Kite may not have sent this message.").unwrap();
		assert_eq!(store.given_back(&ids).unwrap(), 1);
		assert_eq!(store.taken_back(&ids).unwrap(), &ids[..2]);
	}

	/// A send held with a later version than the one Kite holds (Undo, a change, Send again before it was saved) is not
	/// claimed: the version Kite holds is not the one to send.
	#[test]
	fn a_send_is_claimed_only_for_the_version_kite_holds() {
		let store = DraftStore::memory().unwrap();
		let draft = Draft::new("m1", "owner@example.com", 1);
		store.insert(&draft, None).unwrap();
		let draft = written(&store, &draft, "Hello", 2);
		store.saved(&draft.id, draft.revision, "srv-1", &[]).unwrap();
		assert!(store.queue_send(&draft.id, 9_000, &[]).unwrap());
		assert!(store.undo_send(&draft.id).unwrap());
		let changed = written(&store, &draft, "Hello again", 3);
		assert!(store.queue_send(&draft.id, 9_000, &[]).unwrap());
		assert!(!store.claim_send(&draft.id, Some(9_000), changed.revision).unwrap(), "not saved yet");
		assert!(!store.claim_send(&draft.id, Some(9_000), draft.revision).unwrap(), "an older version");
		store.saved(&draft.id, changed.revision, "srv-2", &[]).unwrap();
		assert!(store.claim_send(&draft.id, Some(9_000), changed.revision).unwrap());
	}

	/// The error of a draft a send gave back is said as a send's after a restart; a save refused later, or a save that
	/// went through, is not one.
	#[test]
	fn a_draft_given_back_by_a_send_stays_one_until_it_is_saved() {
		let store = DraftStore::memory().unwrap();
		let draft = Draft::new("m1", "owner@example.com", 1);
		store.insert(&draft, None).unwrap();
		let draft = written(&store, &draft, "Hello", 2);
		store.saved(&draft.id, draft.revision, "srv-1", &[]).unwrap();
		store.send_failed(&draft.id, "Refused").unwrap();
		let back = store.open_drafts().unwrap();
		assert_eq!((back[0].error.as_deref(), back[0].not_sent), (Some("Refused"), true));
		store.set_error(&draft.id, Some("Too large")).unwrap();
		assert!(!store.get(&draft.id).unwrap().unwrap().not_sent, "a save's refusal");
		store.send_failed(&draft.id, "Refused").unwrap();
		let changed = written(&store, &draft, "Hello again", 3);
		store.saved(&draft.id, changed.revision, "srv-2", &[]).unwrap();
		let saved = store.get(&draft.id).unwrap().unwrap();
		assert_eq!((saved.error, saved.not_sent), (None, false));
	}

	/// A send whose copy left Kite's Drafts gives the draft back as not saved on Kite, so it can be sent (or kept)
	/// again.
	#[test]
	fn a_draft_whose_copy_is_gone_comes_back_unsaved() {
		let store = DraftStore::memory().unwrap();
		let draft = Draft::new("m1", "owner@example.com", 1);
		store.insert(&draft, None).unwrap();
		let draft = written(&store, &draft, "Hello", 2);
		store.saved(&draft.id, draft.revision, "srv-1", &[]).unwrap();
		store.send_gone(&draft.id, "Most likely sent").unwrap();
		let back = store.get(&draft.id).unwrap().unwrap();
		assert_eq!((back.server_id.is_none(), back.unsaved(), back.open, back.not_sent), (true, true, true, true));
	}

	/// The warning that a send may have gone out lasts through saves of the draft, refused or not, until the next send.
	#[test]
	fn an_uncertain_send_stays_said_until_the_next_send() {
		let store = DraftStore::memory().unwrap();
		let draft = Draft::new("m1", "owner@example.com", 1);
		store.insert(&draft, None).unwrap();
		let draft = written(&store, &draft, "Hello", 2);
		store.saved(&draft.id, draft.revision, "srv-1", &[]).unwrap();
		store.send_gone(&draft.id, super::super::send::PROBABLY_SENT).unwrap();
		store.set_error(&draft.id, Some("Kite refused it")).unwrap();
		store.saved(&draft.id, draft.revision, "srv-2", &[]).unwrap();
		let back = store.get(&draft.id).unwrap().unwrap();
		assert_eq!((back.error.as_deref(), back.not_sent), (Some(super::super::send::PROBABLY_SENT), true));
		assert!(store.queue_send(&draft.id, 9_000, &[]).unwrap());
		let sending = store.get(&draft.id).unwrap().unwrap();
		assert_eq!((sending.error, sending.not_sent), (None, false), "a new send starts afresh");
		store.send_failed(&draft.id, "Refused").unwrap();
		store.saved(&draft.id, draft.revision, "srv-3", &[]).unwrap();
		assert_eq!(store.get(&draft.id).unwrap().unwrap().error, None, "a refusal is no uncertainty");
	}

	/// The composer and the sync task each open the drafts: a second opener that read the old version before the first
	/// migrated reads it again under the write lock and leaves the database alone.
	#[test]
	fn a_migration_reads_the_version_under_the_write_lock() {
		let directory = std::env::temp_dir().join(format!("kite-drafts-lock-{}", super::super::new_draft_id()));
		std::fs::create_dir_all(&directory).unwrap();
		let path = directory.join("drafts.sqlite");
		{
			let conn = Connection::open(&path).unwrap();
			conn.execute_batch(SCHEMA).unwrap();
			conn.pragma_update(None, "user_version", 1).unwrap();
		}
		let late = Connection::open(&path).unwrap();
		let read: i64 = late.query_row("PRAGMA user_version", [], |row| row.get(0)).unwrap();
		assert_eq!(read, 1, "the second opener saw version 1");
		DraftStore::open(&path).unwrap();
		migrate(&late).expect("migrated already: nothing to do, no duplicate column");
		assert!(DraftStore::open(&path).is_ok());
		std::fs::remove_dir_all(&directory).ok();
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
			.ids()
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
		assert_eq!(store.add_attachments(&draft.id, &[NewAttachment::file("x", vec![])], 4).unwrap(), Added::Gone);
		store.forget(&draft.id).unwrap();
		assert_eq!(store.attachment_content(&ids[1]).unwrap(), None, "forgotten with the draft");
	}

	/// The limits hold against the files the draft holds, in the write that adds new ones: a second attach measured
	/// against the same list as the first is refused whole, and a forward's files read after the person added theirs
	/// are left out where they do not fit.
	#[test]
	fn files_are_measured_against_those_the_draft_holds() {
		let store = DraftStore::memory().unwrap();
		store.set_limits(&Limits { max_count: 3, max_bytes: 100, max_upload: 100 }).unwrap();
		let mut draft = Draft::new("m1", "owner@example.com", 1);
		draft.resolved = false;
		store.insert(&draft, None).unwrap();
		let two = [NewAttachment::file("a.txt", vec![1]), NewAttachment::file("b.txt", vec![2])];
		assert!(matches!(store.add_attachments(&draft.id, &two, 2).unwrap(), Added::Files(_)));
		assert_eq!(
			store.add_attachments(&draft.id, &two, 3).unwrap(),
			Added::Refused("A message can include at most 3 attachments".into())
		);
		let revision = store.get(&draft.id).unwrap().unwrap().revision;
		let forwarded = [NewAttachment::file("c.txt", vec![0; 10]), NewAttachment::file("d.txt", vec![0; 10])];
		let gone = LeftOut { gone: vec!["e.txt".into()], ..LeftOut::default() };
		let resolved = store.resolve_leaving_out(&draft.id, None, &[], None, &forwarded, gone).unwrap();
		let left_out = LeftOut { too_large: vec!["d.txt".into()], gone: vec!["e.txt".into()], ..LeftOut::default() };
		assert_eq!((resolved.carried, &resolved.left_out), (1, &left_out));
		let kept = store.get(&draft.id).unwrap().unwrap().left_out.expect("kept with the draft");
		assert_eq!(serde_json::from_str::<serde_json::Value>(&kept).unwrap(), left_out.json());
		let names: Vec<String> = store.attachments(&draft.id).unwrap().into_iter().map(|file| file.name).collect();
		assert_eq!(names, ["a.txt", "b.txt", "c.txt"]);
		assert_eq!(store.get(&draft.id).unwrap().unwrap().revision, revision + 1, "the refused attach wrote nothing");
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
		assert!(store.add_attachments("dft_old", &[file], 2).unwrap().ids().is_some(), "attachments after the move");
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

	/// The composer took the filled-in Cc (its writer's baseline moved to it): the person changing the Cc back to the
	/// one it opened with is a change, and the people they removed are gone from the row.
	#[test]
	fn a_filled_in_cc_changed_back_is_written() {
		let store = DraftStore::memory().unwrap();
		let mut draft = Draft::new("m1", "owner@example.com", 1);
		draft.cc = "ann@x.test".into();
		draft.resolved = false;
		store.insert(&draft, None).unwrap();
		let opened = draft.fields();
		assert!(store.resolve(&draft.id, None, &[], Some(("ann@x.test, bo@x.test", "ann@x.test")), &[]).unwrap().cc);
		// The composer shows it and writes it through: the row has it already, and the baseline is now that Cc.
		let mut shown = opened.clone();
		shown.cc = "ann@x.test, bo@x.test".into();
		store.write_changes(&draft.id, &opened, &shown, 2).unwrap();
		let mut undone = shown.clone();
		undone.cc = "ann@x.test".into();
		let written = store.write_changes(&draft.id, &shown, &undone, 3).unwrap().unwrap();
		assert_eq!(written.cc, "ann@x.test");
	}

	/// A From Kite refused is replaced by the mailbox's own address only while the draft still has it.
	#[test]
	fn a_refused_from_is_replaced_only_while_it_is_the_drafts() {
		let store = DraftStore::memory().unwrap();
		let draft = Draft::new("m1", "Sales <sales@example.com>", 1);
		store.insert(&draft, None).unwrap();
		assert!(!store.set_from(&draft.id, "Other <other@example.com>", "owner@example.com").unwrap());
		assert!(store.set_from(&draft.id, "Sales <sales@example.com>", "Owner <owner@example.com>").unwrap());
		let now = store.get(&draft.id).unwrap().unwrap();
		assert_eq!((now.from.as_str(), now.revision), ("Owner <owner@example.com>", 1));
	}
}
