//! The local store. The UI reads only from here; in the real app a sync engine would write to it in the background.
//! Same pragmas and queries as the Swift spike's `Store.swift` (GRDB there, rusqlite here, the same SQLite engine).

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

impl Store {
	/// Opens (and for a writer, creates) the database with the Swift spike's settings: WAL, a 64 MB page cache,
	/// 256 MB of memory-mapped reads, temp tables in memory.
	pub fn open(path: &Path, readonly: bool) -> Result<Store> {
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
			let version: i64 = conn.pragma_query_value(None, "user_version", |row| row.get(0))?;
			if version == 0 {
				conn.execute_batch(schema::V1)?;
				conn.pragma_update(None, "user_version", 1)?;
			}
		}
		conn.set_prepared_statement_cache_capacity(32);
		Ok(Store { conn })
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
		let mailbox_filter = if mailbox_id.is_some() { "AND c.mailbox_id = ?2" } else { "AND ?2 IS NULL" };
		let sql = format!(
			"SELECT c.id, c.mailbox_id, c.folder, c.subject, c.sender, c.snippet, c.latest_at, c.message_count,
			        c.unread_count, c.starred, c.has_attachment
			 FROM conversation c
			 WHERE c.id IN (
			   SELECT m.thread_id FROM message m
			   WHERE m.id IN (SELECT rowid FROM message_fts WHERE message_fts MATCH ?1 ORDER BY {order} LIMIT 2000)
			 ) {mailbox_filter}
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
