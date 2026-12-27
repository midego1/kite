//! The local store. The UI reads only from here; in the real app a sync engine would write to it in the background.
//! Same pragmas and queries as the spikes (PLAN.md, section 2.2).

use std::path::Path;

use std::time::Duration;

use rusqlite::{Connection, OpenFlags, Row, Transaction, TransactionBehavior, params};

use crate::models::{ConversationRow, Folder, FolderCounts, ListKind, ListScope, MailboxInfo, MessageDetail};
use crate::schema;

pub type Result<T> = rusqlite::Result<T>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SearchMode {
	Shared,
	Fast,
}

impl SearchMode {
	pub fn name(self) -> &'static str {
		match self {
			SearchMode::Shared => "shared",
			SearchMode::Fast => "fast",
		}
	}
}

/// Deletes a database and its WAL and shared-memory files. Missing files are fine.
pub fn remove_database(path: &Path) {
	for suffix in ["", "-wal", "-shm"] {
		let mut file = path.as_os_str().to_owned();
		file.push(suffix);
		let _ = std::fs::remove_file(file);
	}
}

fn schema_version(conn: &Connection) -> Result<i64> {
	conn.pragma_query_value(None, "user_version", |row| row.get(0))
}

/// Runs every migration the database still lacks, each in its own transaction together with its `user_version`
/// bump, so a crash leaves the database at a whole migration. Each transaction is `BEGIN IMMEDIATE` (it takes the
/// write lock first) and reads `user_version` again inside it, so two processes opening a new database at once (the
/// app and kite-bench, say) never both run a migration: the second waits, then finds it done.
fn migrate(conn: &Connection) -> std::result::Result<(), OpenError> {
	loop {
		let transaction = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)?;
		let version = schema_version(&transaction)?;
		if version > schema::latest_version() {
			return Err(OpenError::NewerSchema { found: version, supported: schema::latest_version() });
		}
		let Some(sql) = schema::MIGRATIONS.get(version.max(0) as usize) else {
			return Ok(());
		};
		transaction.execute_batch(sql)?;
		transaction.pragma_update(None, "user_version", version.max(0) + 1)?;
		transaction.commit()?;
	}
}

/// Runs `step` again while it fails with SQLITE_BUSY, for up to five seconds.
fn retry_busy<T>(mut step: impl FnMut() -> std::result::Result<T, OpenError>) -> std::result::Result<T, OpenError> {
	let deadline = std::time::Instant::now() + Duration::from_secs(5);
	loop {
		match step() {
			Err(OpenError::Sqlite(rusqlite::Error::SqliteFailure(error, _)))
				if error.code == rusqlite::ErrorCode::DatabaseBusy && std::time::Instant::now() < deadline =>
			{
				std::thread::sleep(Duration::from_millis(10));
			}
			other => return other,
		}
	}
}

pub struct Store {
	pub conn: Connection,
}

const CONVERSATION_COLUMNS: &str = "c.key, c.mailbox_key, c.thread_id, c.folder, c.subject, c.sender, c.snippet, \
	c.latest_at, c.message_count, c.unread_count, c.starred, c.has_attachment";

fn conversation(row: &Row<'_>) -> Result<ConversationRow> {
	Ok(ConversationRow {
		key: row.get(0)?,
		mailbox_key: row.get(1)?,
		thread_id: row.get(2)?,
		folder: row.get(3)?,
		subject: row.get(4)?,
		sender: row.get(5)?,
		snippet: row.get(6)?,
		latest_at: row.get(7)?,
		message_count: row.get(8)?,
		unread_count: row.get(9)?,
		starred: row.get(10)?,
		has_attachment: row.get(11)?,
	})
}

/// Why a database could not be opened.
#[derive(Debug)]
pub enum OpenError {
	Sqlite(rusqlite::Error),
	/// A newer build wrote this database (its `user_version` is past the migrations this build knows).
	NewerSchema {
		found: i64,
		supported: i64,
	},
}

impl std::fmt::Display for OpenError {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		match self {
			OpenError::Sqlite(error) => write!(f, "{error}"),
			OpenError::NewerSchema { found, supported } => {
				write!(f, "the database is at schema {found}, newer than this build's {supported}")
			}
		}
	}
}

impl std::error::Error for OpenError {}

impl From<rusqlite::Error> for OpenError {
	fn from(error: rusqlite::Error) -> Self {
		OpenError::Sqlite(error)
	}
}

/// The WAL size (in 4 KB pages, so 32 MB) at which a commit checkpoints by itself. SQLite's default of 1,000 pages
/// put a checkpoint, with its write-back and fsync, inside nearly every sync that changed a few hundred messages
/// (about 700 pages for 200); the engine checkpoints after a sync and when it is idle instead (`Store::checkpoint`),
/// and this stays as the bound for a long busy stretch (the first sync, backfill).
pub const AUTO_CHECKPOINT_PAGES: i64 = 8192;
/// The size (bytes) the WAL file is cut back to when a checkpoint lets it start over. Without it the file keeps the
/// largest size it ever reached (a first sync can grow it past the checkpoint bound), on disk for good.
pub const JOURNAL_SIZE_LIMIT: i64 = 16 * 1024 * 1024;

impl Store {
	/// Copies what the WAL holds into the database file without waiting for readers (a passive checkpoint): what a
	/// reader still uses stays for the next one. The sync engine calls it after its changes were announced, so the
	/// write-back and its fsync are never between a change on the server and the list showing it.
	pub fn checkpoint(&self) -> Result<()> {
		self.conn.query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |_| Ok(()))?;
		Ok(())
	}

	/// Opens (and for a writer, creates and migrates) the database with the spike's settings: WAL, a 64 MB page
	/// cache, 256 MB of memory-mapped reads, temp tables in memory. Foreign keys are enforced, and a connection waits
	/// up to five seconds for another one's write lock. A writer checkpoints the WAL by itself only past
	/// `AUTO_CHECKPOINT_PAGES`: the sync engine calls `checkpoint` once the UI has been told about its changes; the
	/// WAL file is cut back to `JOURNAL_SIZE_LIMIT` once it starts over.
	pub fn open(path: &Path, readonly: bool) -> std::result::Result<Store, OpenError> {
		let flags = if readonly {
			OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX
		} else {
			OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE | OpenFlags::SQLITE_OPEN_NO_MUTEX
		};
		let conn = Connection::open_with_flags(path, flags)?;
		conn.busy_timeout(Duration::from_secs(5))?;
		conn.execute_batch(
			"PRAGMA cache_size = -65536;
			 PRAGMA mmap_size = 268435456;
			 PRAGMA temp_store = MEMORY;
			 PRAGMA foreign_keys = ON;",
		)?;
		if readonly {
			let version = schema_version(&conn)?;
			if version > schema::latest_version() {
				return Err(OpenError::NewerSchema { found: version, supported: schema::latest_version() });
			}
		} else {
			conn.pragma_update(None, "synchronous", "NORMAL")?;
			conn.pragma_update(None, "wal_autocheckpoint", AUTO_CHECKPOINT_PAGES)?;
			conn.pragma_update(None, "journal_size_limit", JOURNAL_SIZE_LIMIT)?;
			// Switching a new file to WAL, and the first write transaction, can answer BUSY at once when another
			// process opens it at the same moment (SQLite does not call the busy handler there): try again briefly.
			retry_busy(|| conn.pragma_update(None, "journal_mode", "WAL").map_err(OpenError::from))?;
			retry_busy(|| migrate(&conn))?;
		}
		conn.set_prepared_statement_cache_capacity(32);
		Ok(Store { conn })
	}

	/// Opens the account's cache for writing. The store only caches the server, so a database this build cannot
	/// use (written by a newer build) is deleted and created again; the next sync fills it. That is only safe while
	/// this file holds nothing but server data: anything not yet on the server (the outbox, unsent drafts) belongs in
	/// a database of its own that is never deleted this way.
	pub fn open_cache(path: &Path) -> std::result::Result<Store, OpenError> {
		match Store::open(path, false) {
			Err(OpenError::NewerSchema { .. }) => {
				remove_database(path);
				Store::open(path, false)
			}
			other => other,
		}
	}

	/// The database's schema version (`user_version`).
	pub fn schema_version(&self) -> Result<i64> {
		schema_version(&self.conn)
	}

	pub fn mailboxes(&self) -> Result<Vec<MailboxInfo>> {
		let mut statement =
			self.conn.prepare_cached("SELECT key, id, address, name, color FROM mailbox ORDER BY position, key")?;
		let rows = statement.query_map([], |row| {
			Ok(MailboxInfo {
				key: row.get(0)?,
				id: row.get(1)?,
				address: row.get(2)?,
				name: row.get(3)?,
				color: row.get(4)?,
			})
		})?;
		rows.collect()
	}

	pub fn message_count(&self) -> Result<i64> {
		self.conn.query_row("SELECT count(*) FROM message", [], |row| row.get(0))
	}

	/// Every conversation key of a list, newest first, from a covering index (Starred from a partial one).
	pub fn conversation_ids(&self, scope: &ListScope) -> Result<Vec<i64>> {
		let (sql, mailbox): (&str, Option<i64>) = match (&scope.list, scope.mailbox_key) {
			(ListKind::Folder(_), Some(key)) => (
				"SELECT key FROM conversation WHERE mailbox_key = ?2 AND folder = ?1 ORDER BY latest_at DESC",
				Some(key),
			),
			(ListKind::Folder(_) | ListKind::Own(_), _) => {
				("SELECT key FROM conversation WHERE folder = ?1 AND ?2 IS NULL ORDER BY latest_at DESC", None)
			}
			(ListKind::Starred, mailbox) => (
				"SELECT key FROM conversation WHERE starred = 1 AND folder NOT IN ('spam', 'trash') AND ?1 IS NOT NULL
				   AND (?2 IS NULL OR mailbox_key = ?2) ORDER BY latest_at DESC",
				mailbox,
			),
		};
		let raw = match &scope.list {
			ListKind::Folder(folder) => folder.raw(),
			ListKind::Own(list) => list.as_str(),
			ListKind::Starred => "starred",
		};
		let mut statement = self.conn.prepare_cached(sql)?;
		let rows = statement.query_map(params![raw, mailbox], |row| row.get(0))?;
		rows.collect()
	}

	/// The key a conversation has now: one that left its folder and came back (an action undone) is keyed anew.
	pub fn conversation_key(&self, mailbox_key: i64, thread_id: &str, folder: &str) -> Result<Option<i64>> {
		let mut statement = self
			.conn
			.prepare_cached("SELECT key FROM conversation WHERE mailbox_key = ?1 AND thread_id = ?2 AND folder = ?3")?;
		let mut rows = statement.query(params![mailbox_key, thread_id, folder])?;
		Ok(match rows.next()? {
			Some(row) => Some(row.get(0)?),
			None => None,
		})
	}

	/// The rows for a set of keys (a page of the list), by primary key, in chunks of 500 like the Swift spike.
	pub fn conversations(&self, keys: &[i64]) -> Result<Vec<ConversationRow>> {
		let mut result = Vec::with_capacity(keys.len());
		for chunk in keys.chunks(500) {
			let marks = vec!["?"; chunk.len()].join(",");
			let sql = format!("SELECT {CONVERSATION_COLUMNS} FROM conversation c WHERE c.key IN ({marks})");
			let mut statement = self.conn.prepare_cached(&sql)?;
			let rows = statement.query_map(rusqlite::params_from_iter(chunk.iter()), conversation)?;
			for row in rows {
				result.push(row?);
			}
		}
		Ok(result)
	}

	/// Every message of a conversation's thread in its mailbox (whatever folder each is in), oldest first, with its
	/// body. One indexed read.
	pub fn thread(&self, conversation_key: i64) -> Result<Vec<MessageDetail>> {
		let mut statement = self.conn.prepare_cached(
			"SELECT m.key, m.id, m.thread_id, m.mailbox_key, m.from_name, m.from_addr, m.to_addr, m.subject,
			        m.received_at, m.read, b.html, b.text, m.snippet, m.body_state, b.auth_warning
			 FROM conversation c
			 JOIN message m ON m.mailbox_key = c.mailbox_key AND m.thread_id = c.thread_id
			 LEFT JOIN body b ON b.message_key = m.key
			 WHERE c.key = ? ORDER BY m.received_at",
		)?;
		let rows = statement.query_map(params![conversation_key], |row| {
			Ok(MessageDetail {
				key: row.get(0)?,
				id: row.get(1)?,
				thread_id: row.get(2)?,
				mailbox_key: row.get(3)?,
				from_name: row.get(4)?,
				from_addr: row.get(5)?,
				to_addr: row.get(6)?,
				subject: row.get(7)?,
				received_at: row.get(8)?,
				read: row.get(9)?,
				html: row.get(10)?,
				// Until the body is fetched, the preview stands in for it.
				text: match row.get::<_, Option<String>>(11)? {
					Some(text) => text,
					None => row.get(12)?,
				},
				body_fetched: row.get::<_, i64>(13)? != 0,
				body_later: row.get::<_, i64>(13)? == 3,
				sender_warning: crate::sender_warning::SenderWarning::from_stored(
					row.get::<_, Option<String>>(14)?.as_deref(),
				),
			})
		})?;
		rows.collect()
	}

	/// A digest of what the reader shows of a conversation: each message's header fields as they are (an edit of
	/// the same length changes it too), read mark, star, date, its body's state, its body's size and the times it
	/// was written (a body fetched again changes it, also at the same size). When it has not
	/// changed, the reader need not be built again. One indexed read of a few short columns per message; the
	/// bodies' sizes come from their record headers, not their text.
	pub fn thread_signature(&self, conversation_key: i64) -> Result<u64> {
		use std::hash::{Hash as _, Hasher as _};
		let mut statement = self.conn.prepare_cached(
			"SELECT m.key, m.read, m.starred, m.body_state, m.received_at, m.subject, m.from_name, m.from_addr,
			        m.to_addr, m.snippet, octet_length(b.text), octet_length(b.html), b.revision
			 FROM conversation c
			 JOIN message m ON m.mailbox_key = c.mailbox_key AND m.thread_id = c.thread_id
			 LEFT JOIN body b ON b.message_key = m.key
			 WHERE c.key = ?
			 ORDER BY m.key",
		)?;
		let mut hasher = std::collections::hash_map::DefaultHasher::new();
		let mut rows = statement.query(params![conversation_key])?;
		while let Some(row) = rows.next()? {
			for column in 0..5 {
				row.get::<_, i64>(column)?.hash(&mut hasher);
			}
			for column in 5..10 {
				row.get_ref(column)?.as_str().unwrap_or_default().hash(&mut hasher);
			}
			row.get::<_, Option<i64>>(10)?.hash(&mut hasher);
			row.get::<_, Option<i64>>(11)?.hash(&mut hasher);
			row.get::<_, Option<i64>>(12)?.hash(&mut hasher);
		}
		Ok(hasher.finish())
	}

	/// A conversation's messages and their [`Store::thread_signature`], read from one snapshot of the cache, so a
	/// sync committing in between cannot pair old messages with a new signature.
	pub fn thread_with_signature(&self, conversation_key: i64) -> Result<(Vec<MessageDetail>, u64)> {
		let snapshot = self.conn.unchecked_transaction()?;
		let messages = self.thread(conversation_key)?;
		let signature = self.thread_signature(conversation_key)?;
		snapshot.finish()?;
		Ok((messages, signature))
	}

	/// Full-text search over subject, sender, snippet and body text (FTS5, prefix match per word, every word
	/// required), returned as conversations of the scope's mailbox (every folder), newest first. The same SQL as the
	/// Swift spike.
	pub fn search(&self, text: &str, mailbox_key: Option<i64>, limit: i64) -> Result<Vec<ConversationRow>> {
		let Some(expression) = schema::fts_expression(text) else {
			return Ok(Vec::new());
		};
		self.search_expression(&expression, "rank", mailbox_key, limit)
	}

	/// Which search query the app runs. `Shared` is the Swift spike's SQL (FTS5 ordered by `rank`, bm25 over every
	/// match); `Fast` takes the newest 2,000 matches by rowid instead of the best 2,000 by rank, and skips one-letter
	/// words. Both return conversations newest first.
	pub fn search_with(
		&self,
		mode: SearchMode,
		text: &str,
		mailbox_key: Option<i64>,
		limit: i64,
	) -> Result<Vec<ConversationRow>> {
		match mode {
			SearchMode::Shared => self.search(text, mailbox_key, limit),
			SearchMode::Fast => {
				let Some(expression) = schema::fts_expression_fast(text) else {
					return Ok(Vec::new());
				};
				self.search_expression(&expression, "rowid DESC", mailbox_key, limit)
			}
		}
	}

	fn search_expression(
		&self,
		expression: &str,
		order: &str,
		mailbox_key: Option<i64>,
		limit: i64,
	) -> Result<Vec<ConversationRow>> {
		// The matches are capped at 2,000 before conversations are looked up. For one mailbox the cap applies to that
		// mailbox's matches, so newer mail elsewhere cannot crowd its results out.
		let matches = match mailbox_key {
			None => format!(
				"SELECT rowid FROM message_fts WHERE message_fts MATCH ?1 AND ?2 IS NULL ORDER BY {order} LIMIT 2000"
			),
			Some(_) => format!(
				"SELECT f.rowid FROM message_fts f JOIN message m ON m.key = f.rowid
				 WHERE message_fts MATCH ?1 AND m.mailbox_key = ?2 ORDER BY f.{order} LIMIT 2000"
			),
		};
		// Each match lists the conversation row of its own folder (the UNIQUE index finds it).
		let sql = format!(
			"SELECT {CONVERSATION_COLUMNS}
			 FROM conversation c
			 WHERE c.key IN (
			   SELECT hit.key FROM message m
			   JOIN conversation hit
			     ON hit.mailbox_key = m.mailbox_key AND hit.thread_id = m.thread_id AND hit.folder = m.folder
			   WHERE m.key IN ({matches}))
			 ORDER BY c.latest_at DESC LIMIT ?3"
		);
		let mut statement = self.conn.prepare_cached(&sql)?;
		let rows = statement.query_map(params![expression, mailbox_key, limit], conversation)?;
		rows.collect()
	}

	/// Unread and total conversation counts for every mailbox and folder, plus "all" per folder.
	pub fn counts(&self) -> Result<FolderCounts> {
		let mut counts = FolderCounts::default();
		let mut statement = self.conn.prepare_cached(
			"SELECT mailbox_key, folder, count(*), sum(unread_count > 0) FROM conversation GROUP BY mailbox_key, folder",
		)?;
		let mut rows = statement.query([])?;
		while let Some(row) = rows.next()? {
			let mailbox_key: i64 = row.get(0)?;
			let raw: String = row.get(1)?;
			let total: i64 = row.get(2)?;
			let unread: i64 = row.get(3)?;
			let Some(folder) = Folder::from_raw(&raw) else { continue };
			counts.total.insert((Some(mailbox_key), folder), total);
			counts.unread.insert((Some(mailbox_key), folder), unread);
			*counts.total.entry((None, folder)).or_insert(0) += total;
			*counts.unread.entry((None, folder)).or_insert(0) += unread;
		}
		Ok(counts)
	}

	/// Marks every message of a conversation's thread read, in every folder of its mailbox. Optimistic in the UI,
	/// written here in the background.
	pub fn mark_thread_read(&self, conversation_key: i64) -> Result<()> {
		let transaction = self.conn.unchecked_transaction()?;
		let (mailbox_key, thread_id): (i64, String) = transaction.query_row(
			"SELECT mailbox_key, thread_id FROM conversation WHERE key = ?",
			params![conversation_key],
			|row| Ok((row.get(0)?, row.get(1)?)),
		)?;
		transaction.execute(
			"UPDATE message SET read = 1 WHERE mailbox_key = ? AND thread_id = ? AND read = 0",
			params![mailbox_key, thread_id],
		)?;
		transaction.execute(
			"UPDATE conversation SET unread_count = 0 WHERE mailbox_key = ? AND thread_id = ?",
			params![mailbox_key, thread_id],
		)?;
		transaction.commit()
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::models::{Folder, ListScope};

	struct TempDir(std::path::PathBuf);

	impl TempDir {
		fn new(name: &str) -> TempDir {
			let dir = std::env::temp_dir().join(format!("kite-core-{name}-{}", std::process::id()));
			let _ = std::fs::remove_dir_all(&dir);
			std::fs::create_dir_all(&dir).expect("temp dir");
			TempDir(dir)
		}
	}

	impl Drop for TempDir {
		fn drop(&mut self) {
			let _ = std::fs::remove_dir_all(&self.0);
		}
	}

	fn insert_thread(store: &Store, key: i64, subject: &str, unread: bool) {
		insert_thread_in(store, 1, key, subject, unread);
	}

	/// One message `key` (server id `m<key>`) in a thread of its own (`<t<key>@example.com>`), listed in Inbox by
	/// conversation `key`.
	fn insert_thread_in(store: &Store, mailbox: i64, key: i64, subject: &str, unread: bool) {
		insert_message(store, mailbox, key, &format!("<t{key}@example.com>"), "received", subject, unread);
		store
			.conn
			.execute(
				"INSERT INTO conversation (key, mailbox_key, thread_id, folder, subject, sender, snippet, latest_at,
				   message_count, unread_count, starred, has_attachment)
				 VALUES (?1, ?2, ?3, 'received', ?4, 'Ada', 'snippet', ?1, 1, ?5, 0, 0)",
				params![key, mailbox, format!("<t{key}@example.com>"), subject, i64::from(unread)],
			)
			.expect("conversation");
	}

	fn insert_message(store: &Store, mailbox: i64, key: i64, thread: &str, folder: &str, subject: &str, unread: bool) {
		store
			.conn
			.execute(
				"INSERT OR IGNORE INTO mailbox (key, id, address, name, color, position)
				 VALUES (?1, 'mbx-' || ?1, 'me' || ?1 || '@example.com', 'Box', 0, ?1)",
				params![mailbox],
			)
			.expect("mailbox");
		store
			.conn
			.execute(
				"INSERT INTO message (key, id, mailbox_key, thread_id, folder, direction, from_name, from_addr, to_addr,
				   subject, snippet, received_at, read, starred, has_attachment)
				 VALUES (?1, 'm' || ?1, ?2, ?3, ?4, 'inbound', 'Ada', 'ada@example.net', 'me@example.com', ?5, 'snippet',
				   ?1, ?6, 0, 0)",
				params![key, mailbox, thread, folder, subject, i64::from(!unread)],
			)
			.expect("message");
		store
			.conn
			.execute(
				"INSERT INTO body (message_key, html, text) VALUES (?1, NULL, 'body of ' || ?2)",
				params![key, subject],
			)
			.expect("body");
		store
			.conn
			.execute(
				"INSERT INTO message_fts (rowid, subject, from_name, from_addr, snippet, body)
				 VALUES (?1, ?2, 'Ada', 'ada@example.net', 'snippet', 'body of ' || ?2)",
				params![key, subject],
			)
			.expect("fts");
	}

	fn keys(rows: &[ConversationRow]) -> Vec<i64> {
		rows.iter().map(|row| row.key).collect()
	}

	#[test]
	fn a_writer_leaves_the_checkpoint_to_the_engine_until_the_wal_is_large() {
		let dir = TempDir::new("checkpoint");
		let store = Store::open(&dir.0.join("mail.sqlite"), false).expect("open");
		let pages: i64 = store.conn.pragma_query_value(None, "wal_autocheckpoint", |row| row.get(0)).expect("pragma");
		assert_eq!(pages, AUTO_CHECKPOINT_PAGES);
		let limit: i64 = store.conn.pragma_query_value(None, "journal_size_limit", |row| row.get(0)).expect("pragma");
		assert_eq!(limit, JOURNAL_SIZE_LIMIT);
		store.set_sync_value("probe", "1").expect("write");
		store.checkpoint().expect("checkpoint");
		// (busy, frames in the WAL, frames written back): everything was written back.
		let (log, written): (i64, i64) = store
			.conn
			.query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |row| Ok((row.get(1)?, row.get(2)?)))
			.expect("status");
		assert!(log > 0);
		assert_eq!(log, written);
	}

	#[test]
	fn a_new_database_gets_every_migration() {
		let dir = TempDir::new("new");
		let store = Store::open(&dir.0.join("mail.sqlite"), false).expect("open");
		assert_eq!(store.schema_version().expect("version"), schema::latest_version());
		let journal: String = store.conn.pragma_query_value(None, "journal_mode", |row| row.get(0)).expect("pragma");
		assert_eq!(journal, "wal");
	}

	#[test]
	fn migration_3_gives_held_messages_the_keys_of_their_dates() {
		let dir = TempDir::new("rekey");
		let path = dir.0.join("mail.sqlite");
		{
			// A cache of migration 2, its keys in the order a sync stored the mail: newest page first, older after.
			let conn = Connection::open(&path).expect("open");
			conn.execute_batch("PRAGMA foreign_keys = ON;").expect("keys");
			for sql in &schema::MIGRATIONS[..2] {
				conn.execute_batch(sql).expect("migrate");
			}
			conn.pragma_update(None, "user_version", 2).expect("version");
			conn.execute_batch(
				"INSERT INTO mailbox (key, id, address, name, color, position) VALUES (1, 'm1', 'me@x', 'Me', 0, 0);
				 INSERT INTO message (key, id, mailbox_key, thread_id, folder, direction, from_name, from_addr, to_addr,
				   subject, snippet, received_at, read, starred, has_attachment)
				 VALUES (1, 'new', 1, 't1', 'received', 'inbound', 'Ada', 'a@x', 'me@x', 'Launch plan', 's', 3000, 1, 0, 0),
				   (2, 'old', 1, 't2', 'received', 'inbound', 'Bo', 'b@x', 'me@x', 'Launch budget', 's', 1000, 1, 0, 1),
				   (3, 'mid', 1, 't3', 'received', 'inbound', 'Cy', 'c@x', 'me@x', 'Launch party', 's', 1000, 0, 0, 0);
				 INSERT INTO body (message_key, html, text) VALUES (1, NULL, 'body new'), (2, NULL, 'body old'),
				   (3, NULL, 'body mid');
				 INSERT INTO attachment (message_key, blob_id, name, type, size, cid, inline)
				   VALUES (2, 'blob', 'a.pdf', 'application/pdf', 10, NULL, 0);
				 INSERT INTO message_fts (rowid, subject, from_name, from_addr, snippet, body)
				   SELECT m.key, m.subject, m.from_name, m.from_addr, m.snippet, b.text
				   FROM message m JOIN body b ON b.message_key = m.key;
				 INSERT INTO sync_state (name, value) VALUES ('reconcile:m1~inbox', '1000:2');",
			)
			.expect("rows");
		}
		let store = Store::open(&path, false).expect("migrated");
		assert_eq!(store.schema_version().expect("version"), schema::latest_version());
		let key = |id: &str| -> i64 {
			store.conn.query_row("SELECT key FROM message WHERE id = ?1", [id], |row| row.get(0)).expect("key")
		};
		assert_eq!(key("old"), 1000);
		assert_eq!(key("mid"), 1001, "one second's messages keep their order, in the seconds after it");
		assert_eq!(key("new"), 3000);
		let body: String = store
			.conn
			.query_row("SELECT text FROM body WHERE message_key = ?1", [key("old")], |row| row.get(0))
			.expect("body");
		assert_eq!(body, "body old");
		let attached: i64 =
			store.conn.query_row("SELECT message_key FROM attachment", [], |row| row.get(0)).expect("attachment");
		assert_eq!(attached, key("old"));
		let violations: i64 =
			store.conn.query_row("SELECT count(*) FROM pragma_foreign_key_check", [], |row| row.get(0)).expect("check");
		assert_eq!(violations, 0);
		let hits: Vec<i64> = store
			.conn
			.prepare("SELECT rowid FROM message_fts WHERE message_fts MATCH 'launch' ORDER BY rowid DESC")
			.expect("fts")
			.query_map([], |row| row.get(0))
			.expect("hits")
			.collect::<rusqlite::Result<_>>()
			.expect("hits");
		assert_eq!(hits, vec![key("new"), key("mid"), key("old")], "the index lists them newest first");
		assert!(
			store
				.conn
				.query_row("SELECT count(*) FROM message_fts WHERE message_fts MATCH 'body'", [], |row| {
					row.get::<_, i64>(0)
				})
				.expect("bodies")
				== 3
		);
		assert_eq!(store.sync_value("reconcile:m1~inbox").expect("cursor"), None, "cursors name old keys");
	}

	#[test]
	fn a_new_message_takes_the_first_free_key_of_its_second() {
		let dir = TempDir::new("datekey");
		let store = Store::open(&dir.0.join("mail.sqlite"), false).expect("open");
		store
			.conn
			.execute(
				"INSERT INTO mailbox (key, id, address, name, color, position) VALUES (1, 'm1', 'me@x', 'Me', 0, 0)",
				[],
			)
			.expect("mailbox");
		let insert = |id: &str, at: i64| -> i64 {
			store
				.conn
				.query_row(
					&format!(
						"INSERT INTO message (key, id, mailbox_key, thread_id, folder, direction, from_name, from_addr,
						   to_addr, subject, snippet, received_at, read, starred, has_attachment)
						 VALUES ({}, ?2, 1, 't', 'received', 'inbound', '', '', '', '', '', ?3, 1, 0, 0) RETURNING key",
						schema::new_message_key_sql(1)
					),
					params![schema::first_message_key(at), id, at],
					|row| row.get(0),
				)
				.expect("insert")
		};
		assert_eq!(insert("a", 5000), 5000);
		assert_eq!(insert("b", 5000), 5001, "the next free key");
		assert_eq!(insert("c", 4999), 4999, "an older message sorts before, whenever it is stored");
		assert_eq!(insert("d", -20), 0, "before 1970 counts as 1970");
		assert_eq!(insert("e", 5002), 5002);
		assert_eq!(insert("f", 4999), 5003, "past the keys taken");
		// A burst of one second through `KeyHints`: each walk starts after the batch's last key of that second, so the
		// burst gets the free keys in order without walking the run it already took again.
		let mut hints = schema::KeyHints::default();
		let mut keys = Vec::new();
		for index in 0..3_000 {
			let start = hints.start(9_000);
			assert_eq!(start, 9_000 + index, "the walk starts after the keys the batch took");
			let key: i64 = store
				.conn
				.query_row(
					&format!(
						"INSERT INTO message (key, id, mailbox_key, thread_id, folder, direction, from_name, from_addr,
						   to_addr, subject, snippet, received_at, read, starred, has_attachment)
						 VALUES ({}, ?2, 1, 't', 'received', 'inbound', '', '', '', '', '', 9000, 1, 0, 0) RETURNING key",
						schema::new_message_key_sql(1)
					),
					params![start, format!("burst{index}")],
					|row| row.get(0),
				)
				.expect("insert");
			hints.taken(9_000, key);
			keys.push(key);
		}
		assert_eq!(keys, (9_000..12_000).collect::<Vec<_>>());
		assert_eq!(hints.start(4_999), 4_999, "another second starts from its own key");
	}

	#[test]
	fn reopening_runs_nothing_twice() {
		let dir = TempDir::new("reopen");
		let path = dir.0.join("mail.sqlite");
		insert_thread(&Store::open(&path, false).expect("open"), 1, "Kite launch", true);
		let store = Store::open(&path, false).expect("reopen");
		assert_eq!(store.message_count().expect("count"), 1);
		let readonly = Store::open(&path, true).expect("readonly");
		assert_eq!(readonly.schema_version().expect("version"), schema::latest_version());
	}

	#[test]
	fn a_newer_database_is_refused_and_the_cache_starts_over() {
		let dir = TempDir::new("newer");
		let path = dir.0.join("mail.sqlite");
		let store = Store::open(&path, false).expect("open");
		insert_thread(&store, 1, "From the future", true);
		store.conn.pragma_update(None, "user_version", schema::latest_version() + 1).expect("bump");
		drop(store);
		assert!(matches!(Store::open(&path, false), Err(OpenError::NewerSchema { .. })));
		let fresh = Store::open_cache(&path).expect("cache");
		assert_eq!(fresh.schema_version().expect("version"), schema::latest_version());
		assert_eq!(fresh.message_count().expect("count"), 0);
	}

	#[test]
	fn lists_searches_and_marks_read() {
		let dir = TempDir::new("queries");
		let store = Store::open(&dir.0.join("mail.sqlite"), false).expect("open");
		insert_thread(&store, 1, "Kite launch plan", true);
		insert_thread(&store, 2, "Invoice March", false);
		let inbox = ListScope::folder(Folder::Inbox, None);
		assert_eq!(store.conversation_ids(&inbox).expect("ids"), vec![2, 1]);
		let rows = store.conversations(&[1, 2]).expect("rows");
		assert_eq!(rows.len(), 2);
		assert_eq!(rows[0].thread_id, "<t1@example.com>");
		let hits = store.search("kite la", None, 10).expect("search");
		assert_eq!(keys(&hits), vec![1]);
		let fast = store.search_with(SearchMode::Fast, "invoice", Some(1), 10).expect("fast");
		assert_eq!(keys(&fast), vec![2]);
		assert_eq!(store.counts().expect("counts").unread(None, Folder::Inbox), 1);
		store.mark_thread_read(1).expect("read");
		assert_eq!(store.counts().expect("counts").unread(None, Folder::Inbox), 0);
		let thread = store.thread(1).expect("thread");
		assert_eq!(thread.len(), 1);
		assert!(thread[0].read);
		assert_eq!(thread[0].text, "body of Kite launch plan");
		assert_eq!(thread[0].id, "m1");
	}

	#[test]
	fn a_thread_is_a_row_per_folder_and_its_mailbox_own() {
		let dir = TempDir::new("threads");
		let store = Store::open(&dir.0.join("mail.sqlite"), false).expect("open");
		// One thread with a message in Inbox and one in Sent, and the same thread id in another mailbox.
		insert_message(&store, 1, 1, "<shared@example.com>", "received", "Kite launch", true);
		insert_message(&store, 1, 2, "<shared@example.com>", "sent", "Re: Kite launch", false);
		insert_message(&store, 2, 3, "<shared@example.com>", "received", "Kite launch", true);
		for (key, mailbox, folder, unread) in [(10, 1, "received", 1), (11, 1, "sent", 0), (12, 2, "received", 1)] {
			store
				.conn
				.execute(
					"INSERT INTO conversation (key, mailbox_key, thread_id, folder, subject, sender, snippet, latest_at,
					   message_count, unread_count, starred, has_attachment)
					 VALUES (?, ?, '<shared@example.com>', ?, 'Kite launch', 'Ada', 'snippet', 1, 1, ?, 0, 0)",
					params![key, mailbox, folder, unread],
				)
				.expect("conversation");
		}
		let duplicate = store.conn.execute(
			"INSERT INTO conversation (mailbox_key, thread_id, folder, subject, sender, snippet, latest_at,
			   message_count, unread_count, starred, has_attachment)
			 VALUES (1, '<shared@example.com>', 'sent', '', '', '', 0, 0, 0, 0, 0)",
			[],
		);
		assert!(duplicate.is_err(), "one row per thread, mailbox and folder");

		// The reader shows the thread's messages of its own mailbox, from every folder.
		assert_eq!(store.thread(10).expect("thread").iter().map(|m| m.key).collect::<Vec<_>>(), vec![1, 2]);
		assert_eq!(store.thread(12).expect("thread").iter().map(|m| m.key).collect::<Vec<_>>(), vec![3]);
		// Search lists the row of the folder each match is in.
		assert_eq!(keys(&store.search("re kite", Some(1), 10).expect("search")), vec![11]);
		let mut everywhere = keys(&store.search("kite", None, 10).expect("search"));
		everywhere.sort();
		assert_eq!(everywhere, vec![10, 11, 12]);
		// Reading it in one mailbox leaves the other mailbox's copy unread.
		store.mark_thread_read(11).expect("read");
		assert_eq!(store.counts().expect("counts").unread(Some(1), Folder::Inbox), 0);
		assert_eq!(store.counts().expect("counts").unread(Some(2), Folder::Inbox), 1);
		assert!(store.thread(12).expect("thread").iter().all(|m| !m.read));
	}

	#[test]
	fn the_thread_signature_follows_what_the_reader_shows() {
		let dir = TempDir::new("signature");
		let store = Store::open(&dir.0.join("mail.sqlite"), false).expect("open");
		insert_thread(&store, 1, "Kite launch", true);
		let first = store.thread_signature(1).expect("signature");
		assert_eq!(store.thread_signature(1).expect("again"), first, "nothing changed");
		store.conn.execute("UPDATE message SET read = 1 WHERE key = 1", []).expect("read");
		let read = store.thread_signature(1).expect("read");
		assert_ne!(read, first);
		store.conn.execute("UPDATE body SET text = text || ' edited' WHERE message_key = 1", []).expect("edit");
		let edited = store.thread_signature(1).expect("edited");
		assert_ne!(edited, read, "a body edited on the server");
		// A draft's subject changed, its length the same.
		store.conn.execute("UPDATE message SET subject = 'Kite lunch!' WHERE key = 1", []).expect("subject");
		assert_ne!(store.thread_signature(1).expect("subject"), edited, "an edit of the same length");
		let (messages, signature) = store.thread_with_signature(1).expect("snapshot");
		assert_eq!(signature, store.thread_signature(1).expect("again"));
		assert!(!messages.is_empty());
		assert_eq!(store.thread_signature(99).expect("none"), store.thread_signature(98).expect("none"), "gone");
	}

	#[test]
	fn foreign_keys_hold_and_a_deleted_message_leaves_search() {
		let dir = TempDir::new("delete");
		let store = Store::open(&dir.0.join("mail.sqlite"), false).expect("open");
		insert_thread(&store, 1, "Kite launch plan", true);
		insert_thread(&store, 2, "Kite invoice", false);
		let orphan = store.conn.execute(
			"INSERT INTO message (key, id, mailbox_key, thread_id, folder, direction, from_name, from_addr, to_addr,
			   subject, snippet, received_at, read, starred, has_attachment)
			 VALUES (9, 'm9', 99, '<t9>', 'received', 'inbound', '', '', '', '', '', 0, 0, 0, 0)",
			[],
		);
		assert!(orphan.is_err(), "a message needs its mailbox");

		store.conn.execute("DELETE FROM message WHERE key = 1", []).expect("delete");
		assert_eq!(keys(&store.search("kite", None, 10).expect("search")), vec![2]);
		let bodies: i64 = store.conn.query_row("SELECT count(*) FROM body", [], |row| row.get(0)).expect("bodies");
		assert_eq!(bodies, 1, "the body goes with its message");

		// contentless_delete: a row is replaced by its rowid alone, as a sync updates a message.
		store
			.conn
			.execute(
				"INSERT OR REPLACE INTO message_fts (rowid, subject, from_name, from_addr, snippet, body)
				 VALUES (2, 'Receipt', 'Ada', 'ada@example.net', 'snippet', 'paid')",
				[],
			)
			.expect("replace");
		assert!(store.search("invoice", None, 10).expect("search").is_empty());
		assert_eq!(keys(&store.search("receipt", None, 10).expect("search")), vec![2]);

		// Removing a mailbox takes its mail with it.
		store.conn.execute("DELETE FROM mailbox WHERE key = 1", []).expect("mailbox");
		assert_eq!(store.message_count().expect("count"), 0);
		assert!(store.search("receipt", None, 10).expect("search").is_empty());
	}

	#[test]
	fn processes_opening_a_new_database_at_once_migrate_it_once() {
		let dir = TempDir::new("race");
		let path = dir.0.join("mail.sqlite");
		let openers: Vec<_> = (0..6)
			.map(|_| {
				let path = path.clone();
				std::thread::spawn(move || Store::open(&path, false).map(|store| store.schema_version()))
			})
			.collect();
		for opener in openers {
			let version = opener.join().expect("thread").expect("open").expect("version");
			assert_eq!(version, schema::latest_version());
		}
	}

	#[test]
	fn newer_matches_in_another_mailbox_do_not_crowd_out_one_mailboxs_results() {
		let dir = TempDir::new("scoped");
		let store = Store::open(&dir.0.join("mail.sqlite"), false).expect("open");
		insert_thread_in(&store, 1, 1, "needle one", false);
		for id in 2..=2_002 {
			insert_thread_in(&store, 2, id, "needle many", false);
		}
		for mode in [SearchMode::Shared, SearchMode::Fast] {
			let hits = store.search_with(mode, "needle", Some(1), 10).expect("search");
			assert_eq!(keys(&hits), vec![1], "{mode:?}");
		}
	}
}
