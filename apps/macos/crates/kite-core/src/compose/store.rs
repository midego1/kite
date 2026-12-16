//! The drafts on this Mac (`drafts.sqlite` in the account's folder): a database of its own, like the outbox, because
//! the cache may be thrown away and synced again at any time and this holds the only copy of what was typed. WAL with
//! `synchronous = FULL`, so a draft written is on disk before the composer goes on. The composer (UI thread) and the
//! sync task (the engine's thread) each have their own connection; every write is one statement or one transaction.

use std::path::Path;

use rusqlite::{Connection, OpenFlags, OptionalExtension as _, params};

use super::{Draft, Fields, Kind};

pub type Result<T> = rusqlite::Result<T>;

/// `user_version`. Bump it with a migration once a build has shipped.
const VERSION: i64 = 1;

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

const COLUMNS: &str = "id, mailbox_id, from_addr, to_addr, cc_addr, bcc_addr, subject, html, text, kind, parent_id,
  in_reply_to, refs, resolved, message_id, server_id, revision, saved_revision, open, created_at, updated_at, error";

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
	/// Earlier copies a save left to destroy ([`DraftStore::tidy`]).
	pub tidy: Vec<String>,
}

fn ids_of(json: &str) -> Vec<String> {
	serde_json::from_str(json).unwrap_or_default()
}

fn json_of(ids: &[String]) -> String {
	serde_json::to_string(ids).unwrap_or_else(|_| "[]".into())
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
			conn.execute_batch(SCHEMA)?;
			conn.pragma_update(None, "user_version", VERSION)?;
		}
		Ok(DraftStore { conn })
	}

	/// An in-memory store, for tests.
	pub fn memory() -> Result<DraftStore> {
		let conn = Connection::open_in_memory()?;
		conn.execute_batch(SCHEMA)?;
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
			 WHERE id = ?1 AND discarded = 0",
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
			"SELECT id FROM draft WHERE discarded = 1 OR revision > saved_revision OR replaces IS NOT NULL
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
		self.conn.execute("DELETE FROM draft WHERE id = ?1", params![id])?;
		Ok(())
	}

	/// The headers of the message answered were read: the threading, and the Cc a reply all shows. The Cc (`new`,
	/// replacing `opened`) is written only while the draft still has the Cc it opened with: one changed meanwhile is
	/// the person's. Answers whether the Cc was written (its revision counted).
	pub fn resolve(
		&self,
		id: &str,
		in_reply_to: Option<&str>,
		references: &[String],
		cc: Option<(&str, &str)>,
	) -> Result<bool> {
		let refs = serde_json::to_string(references).unwrap_or_else(|_| "[]".into());
		let transaction = self.immediate()?;
		let current: Option<String> = transaction
			.query_row("SELECT cc_addr FROM draft WHERE id = ?1", params![id], |row| row.get(0))
			.optional()?;
		let applies = matches!((&current, cc), (Some(current), Some((_, opened))) if current == opened);
		let cc = cc.filter(|_| applies).map(|(new, _)| new);
		transaction.execute(
			"UPDATE draft SET in_reply_to = ?2, refs = ?3, resolved = 1, cc_addr = coalesce(?4, cc_addr),
			   revision = revision + (?4 IS NOT NULL)
			 WHERE id = ?1",
			params![id, in_reply_to, refs, cc],
		)?;
		transaction.commit()?;
		Ok(applies)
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
		transaction.execute(
			"UPDATE draft SET saved_revision = max(saved_revision, ?2), server_id = ?3,
			   error = CASE WHEN ?5 THEN NULL ELSE error END, tidy = ?4
			 WHERE id = ?1",
			params![id, revision, kept, json_of(&tidy), current],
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
	pub fn set_error(&self, id: &str, error: Option<&str>) -> Result<()> {
		self.conn.execute("UPDATE draft SET error = ?2 WHERE id = ?1", params![id, error])?;
		Ok(())
	}

	/// Forgets every draft (the account was removed).
	pub fn clear(&self) -> Result<()> {
		self.conn.execute("DELETE FROM draft", [])?;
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
		let kept = store.get(&written_draft.id).unwrap().expect("kept");
		assert!(!kept.open);
		assert_eq!(store.open_drafts().unwrap(), Vec::<Draft>::new());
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
		store.resolve(&draft.id, Some("p@x"), &["r@x".into(), "p@x".into()], None).unwrap();
		let resolved = store.get(&draft.id).unwrap().unwrap();
		assert_eq!((resolved.resolved, resolved.revision), (true, 0));
		assert_eq!(resolved.references, ["r@x", "p@x"]);
		assert!(store.resolve(&draft.id, Some("p@x"), &[], Some(("bo@x.test", ""))).unwrap());
		let resolved = store.get(&draft.id).unwrap().unwrap();
		assert_eq!((resolved.cc.as_str(), resolved.revision), ("bo@x.test", 1));
		// A Cc changed since the composer opened is the person's: the read one is not written.
		let mut fields = resolved.fields();
		fields.cc = "pat@x.test".into();
		store.write(&draft.id, &fields, 2).unwrap();
		assert!(!store.resolve(&draft.id, Some("p@x"), &[], Some(("bo@x.test, ann@x.test", "bo@x.test"))).unwrap());
		let kept = store.get(&draft.id).unwrap().unwrap();
		assert_eq!((kept.cc.as_str(), kept.revision), ("pat@x.test", 2));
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
		assert!(store.resolve(&draft.id, None, &[], Some(("ann@x.test, bo@x.test", "ann@x.test"))).unwrap());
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
		assert!(store.resolve(&draft.id, None, &[], Some(("ann@x.test, bo@x.test", "ann@x.test"))).unwrap());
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
