//! The local store. The UI reads only from here; in the real app a sync engine would write to it in the background.
//! Same pragmas and queries as the spikes (PLAN.md, section 2.2).

use std::path::Path;

use rusqlite::{Connection, OpenFlags, Row, params};

use crate::models::{ConversationRow, Folder, FolderCounts, ListScope, MailboxInfo, MessageDetail};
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

/// Runs every migration after `from`, each in its own transaction together with its `user_version` bump, so a
/// crash leaves the database at a whole migration.
fn migrate(conn: &Connection, from: i64) -> Result<()> {
	for (index, sql) in schema::MIGRATIONS.iter().enumerate().skip(from.max(0) as usize) {
		let transaction = conn.unchecked_transaction()?;
		transaction.execute_batch(sql)?;
		transaction.pragma_update(None, "user_version", index as i64 + 1)?;
		transaction.commit()?;
	}
	Ok(())
}

pub struct Store {
	pub conn: Connection,
}

const CONVERSATION_COLUMNS: &str =
	"id, mailbox_id, folder, subject, sender, snippet, latest_at, message_count, unread_count, starred, has_attachment";

fn conversation(row: &Row<'_>) -> Result<ConversationRow> {
	Ok(ConversationRow {
		id: row.get(0)?,
		mailbox_id: row.get(1)?,
		folder: row.get(2)?,
		subject: row.get(3)?,
		sender: row.get(4)?,
		snippet: row.get(5)?,
		latest_at: row.get(6)?,
		message_count: row.get(7)?,
		unread_count: row.get(8)?,
		starred: row.get(9)?,
		has_attachment: row.get(10)?,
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

impl Store {
	/// Opens (and for a writer, creates and migrates) the database with the spike's settings: WAL, a 64 MB page
	/// cache, 256 MB of memory-mapped reads, temp tables in memory.
	pub fn open(path: &Path, readonly: bool) -> std::result::Result<Store, OpenError> {
		let flags = if readonly {
			OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX
		} else {
			OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_CREATE | OpenFlags::SQLITE_OPEN_NO_MUTEX
		};
		let conn = Connection::open_with_flags(path, flags)?;
		conn.execute_batch(
			"PRAGMA cache_size = -65536;
			 PRAGMA mmap_size = 268435456;
			 PRAGMA temp_store = MEMORY;",
		)?;
		if !readonly {
			conn.pragma_update(None, "journal_mode", "WAL")?;
			conn.pragma_update(None, "synchronous", "NORMAL")?;
		}
		let version = schema_version(&conn)?;
		if version > schema::latest_version() {
			return Err(OpenError::NewerSchema { found: version, supported: schema::latest_version() });
		}
		if !readonly {
			migrate(&conn, version)?;
		}
		conn.set_prepared_statement_cache_capacity(32);
		Ok(Store { conn })
	}

	/// Opens the account's cache for writing. The store only caches the server, so a database this build cannot
	/// use (written by a newer build) is deleted and created again; the next sync fills it.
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
		let mut statement = self.conn.prepare_cached("SELECT id, address, name, color FROM mailbox ORDER BY id")?;
		let rows = statement.query_map([], |row| {
			Ok(MailboxInfo { id: row.get(0)?, address: row.get(1)?, name: row.get(2)?, color: row.get(3)? })
		})?;
		rows.collect()
	}

	pub fn message_count(&self) -> Result<i64> {
		self.conn.query_row("SELECT count(*) FROM message", [], |row| row.get(0))
	}

	/// Every conversation id of a list, newest first, from a covering index.
	pub fn conversation_ids(&self, scope: ListScope) -> Result<Vec<i64>> {
		if let Some(mailbox_id) = scope.mailbox_id {
			let mut statement = self.conn.prepare_cached(
				"SELECT id FROM conversation WHERE mailbox_id = ? AND folder = ? ORDER BY latest_at DESC",
			)?;
			let rows = statement.query_map(params![mailbox_id, scope.folder.raw()], |row| row.get(0))?;
			return rows.collect();
		}
		let mut statement =
			self.conn.prepare_cached("SELECT id FROM conversation WHERE folder = ? ORDER BY latest_at DESC")?;
		let rows = statement.query_map(params![scope.folder.raw()], |row| row.get(0))?;
		rows.collect()
	}

	/// The rows for a set of ids (a page of the list), by primary key, in chunks of 500 like the Swift spike.
	pub fn conversations(&self, ids: &[i64]) -> Result<Vec<ConversationRow>> {
		let mut result = Vec::with_capacity(ids.len());
		for chunk in ids.chunks(500) {
			let marks = vec!["?"; chunk.len()].join(",");
			let sql = format!("SELECT {CONVERSATION_COLUMNS} FROM conversation WHERE id IN ({marks})");
			let mut statement = self.conn.prepare_cached(&sql)?;
			let rows = statement.query_map(rusqlite::params_from_iter(chunk.iter()), conversation)?;
			for row in rows {
				result.push(row?);
			}
		}
		Ok(result)
	}

	/// Every message of a thread, oldest first, with its body. One indexed read.
	pub fn thread(&self, thread_id: i64) -> Result<Vec<MessageDetail>> {
		let mut statement = self.conn.prepare_cached(
			"SELECT m.id, m.thread_id, m.mailbox_id, m.from_name, m.from_addr, m.to_addr, m.subject, m.received_at,
			        m.read, b.html, b.text
			 FROM message m LEFT JOIN body b ON b.message_id = m.id
			 WHERE m.thread_id = ? ORDER BY m.received_at",
		)?;
		let rows = statement.query_map(params![thread_id], |row| {
			Ok(MessageDetail {
				id: row.get(0)?,
				thread_id: row.get(1)?,
				mailbox_id: row.get(2)?,
				from_name: row.get(3)?,
				from_addr: row.get(4)?,
				to_addr: row.get(5)?,
				subject: row.get(6)?,
				received_at: row.get(7)?,
				read: row.get(8)?,
				html: row.get(9)?,
				text: row.get::<_, Option<String>>(10)?.unwrap_or_default(),
			})
		})?;
		rows.collect()
	}

	/// Full-text search over subject, sender, snippet and body text (FTS5, prefix match per word, every word
	/// required), returned as conversations of the scope's mailbox (every folder), newest first. The same SQL as the
	/// Swift spike.
	pub fn search(&self, text: &str, mailbox_id: Option<i64>, limit: i64) -> Result<Vec<ConversationRow>> {
		let Some(expression) = schema::fts_expression(text) else {
			return Ok(Vec::new());
		};
		self.search_expression(&expression, "rank", mailbox_id, limit)
	}

	/// Which search query the app runs. `Shared` is the Swift spike's SQL (FTS5 ordered by `rank`, bm25 over every
	/// match); `Fast` takes the newest 2,000 matches by rowid instead of the best 2,000 by rank, and skips one-letter
	/// words. Both return conversations newest first.
	pub fn search_with(
		&self,
		mode: SearchMode,
		text: &str,
		mailbox_id: Option<i64>,
		limit: i64,
	) -> Result<Vec<ConversationRow>> {
		match mode {
			SearchMode::Shared => self.search(text, mailbox_id, limit),
			SearchMode::Fast => {
				let Some(expression) = schema::fts_expression_fast(text) else {
					return Ok(Vec::new());
				};
				self.search_expression(&expression, "rowid DESC", mailbox_id, limit)
			}
		}
	}

	fn search_expression(
		&self,
		expression: &str,
		order: &str,
		mailbox_id: Option<i64>,
		limit: i64,
	) -> Result<Vec<ConversationRow>> {
		// The matches are capped at 2,000 before conversations are looked up. For one mailbox the cap applies to that
		// mailbox's matches, so newer mail elsewhere cannot crowd its results out.
		let matches = match mailbox_id {
			None => format!(
				"SELECT rowid FROM message_fts WHERE message_fts MATCH ?1 AND ?2 IS NULL ORDER BY {order} LIMIT 2000"
			),
			Some(_) => format!(
				"SELECT f.rowid FROM message_fts f JOIN message m ON m.id = f.rowid
				 WHERE message_fts MATCH ?1 AND m.mailbox_id = ?2 ORDER BY f.{order} LIMIT 2000"
			),
		};
		let sql = format!(
			"SELECT c.id, c.mailbox_id, c.folder, c.subject, c.sender, c.snippet, c.latest_at, c.message_count,
			        c.unread_count, c.starred, c.has_attachment
			 FROM conversation c
			 WHERE c.id IN (SELECT m.thread_id FROM message m WHERE m.id IN ({matches}))
			 ORDER BY c.latest_at DESC LIMIT ?3"
		);
		let mut statement = self.conn.prepare_cached(&sql)?;
		let rows = statement.query_map(params![expression, mailbox_id, limit], conversation)?;
		rows.collect()
	}

	/// Unread and total conversation counts for every mailbox and folder, plus "all" per folder.
	pub fn counts(&self) -> Result<FolderCounts> {
		let mut counts = FolderCounts::default();
		let mut statement = self.conn.prepare_cached(
			"SELECT mailbox_id, folder, count(*), sum(unread_count > 0) FROM conversation GROUP BY mailbox_id, folder",
		)?;
		let mut rows = statement.query([])?;
		while let Some(row) = rows.next()? {
			let mailbox_id: i64 = row.get(0)?;
			let raw: String = row.get(1)?;
			let total: i64 = row.get(2)?;
			let unread: i64 = row.get(3)?;
			let Some(folder) = Folder::from_raw(&raw) else { continue };
			counts.total.insert((Some(mailbox_id), folder), total);
			counts.unread.insert((Some(mailbox_id), folder), unread);
			*counts.total.entry((None, folder)).or_insert(0) += total;
			*counts.unread.entry((None, folder)).or_insert(0) += unread;
		}
		Ok(counts)
	}

	/// Optimistic in the UI, written here in the background.
	pub fn mark_thread_read(&self, thread_id: i64) -> Result<()> {
		let transaction = self.conn.unchecked_transaction()?;
		transaction.execute("UPDATE message SET read = 1 WHERE thread_id = ? AND read = 0", params![thread_id])?;
		transaction.execute("UPDATE conversation SET unread_count = 0 WHERE id = ?", params![thread_id])?;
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

	fn insert_thread(store: &Store, id: i64, subject: &str, unread: bool) {
		insert_thread_in(store, 1, id, subject, unread);
	}

	fn insert_thread_in(store: &Store, mailbox: i64, id: i64, subject: &str, unread: bool) {
		store
			.conn
			.execute_batch(&format!(
				"INSERT OR IGNORE INTO mailbox (id, address, name, color) VALUES ({mailbox}, 'me{mailbox}@example.com', 'Box', 0);
				 INSERT INTO message (id, mailbox_id, thread_id, folder, direction, from_name, from_addr, to_addr, subject,
				   snippet, received_at, read, starred, has_attachment)
				 VALUES ({id}, {mailbox}, {id}, 'received', 'inbound', 'Ada', 'ada@example.net', 'me@example.com', '{subject}',
				   'snippet', {id}, {read}, 0, 0);
				 INSERT INTO body (message_id, html, text) VALUES ({id}, NULL, 'body of {subject}');
				 INSERT INTO conversation (id, mailbox_id, folder, subject, sender, snippet, latest_at, message_count,
				   unread_count, starred, has_attachment)
				 VALUES ({id}, {mailbox}, 'received', '{subject}', 'Ada', 'snippet', {id}, 1, {unread}, 0, 0);
				 INSERT INTO message_fts (rowid, subject, from_name, from_addr, snippet, body)
				 VALUES ({id}, '{subject}', 'Ada', 'ada@example.net', 'snippet', 'body of {subject}');",
				read = i64::from(!unread),
				unread = i64::from(unread),
			))
			.expect("insert");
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
		let inbox = ListScope { folder: Folder::Inbox, mailbox_id: None };
		assert_eq!(store.conversation_ids(inbox).expect("ids"), vec![2, 1]);
		let rows = store.conversations(&[1, 2]).expect("rows");
		assert_eq!(rows.len(), 2);
		let hits = store.search("kite la", None, 10).expect("search");
		assert_eq!(hits.iter().map(|row| row.id).collect::<Vec<_>>(), vec![1]);
		let fast = store.search_with(SearchMode::Fast, "invoice", Some(1), 10).expect("fast");
		assert_eq!(fast.iter().map(|row| row.id).collect::<Vec<_>>(), vec![2]);
		assert_eq!(store.counts().expect("counts").unread(None, Folder::Inbox), 1);
		store.mark_thread_read(1).expect("read");
		assert_eq!(store.counts().expect("counts").unread(None, Folder::Inbox), 0);
		let thread = store.thread(1).expect("thread");
		assert_eq!(thread.len(), 1);
		assert!(thread[0].read);
		assert_eq!(thread[0].text, "body of Kite launch plan");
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
			assert_eq!(hits.iter().map(|row| row.id).collect::<Vec<_>>(), vec![1], "{mode:?}");
		}
	}
}
