//! Writing what the server said into the store (PLAN.md, section 2.2): the account, the Kite mailboxes and their
//! folders, message summaries and bodies, deletions, and the conversation rows the list reads, which are kept as the
//! web groups them (by thread and mailbox, one row per folder). Only the sync engine's thread writes, each batch in
//! one transaction.

use std::collections::{HashMap, HashSet};

use rusqlite::{OptionalExtension as _, Transaction, params};
use serde_json::{Value, json};

use crate::jmap::{EmailBody, EmailSummary, JmapMailbox, Session};
use crate::models::{Folder, OwnFolder};
use crate::store::{Result, Store};
use crate::{reader_text, schema};

/// Where mail in a JMAP Mailbox goes locally.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Target {
	pub mailbox_key: i64,
	/// `message.folder`: Kite's status for a system folder, the JMAP id for an own folder.
	pub list: String,
	pub outgoing: bool,
}

/// One list the sync fills: a folder row.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SyncList {
	/// The JMAP Mailbox id (`<mailbox>~inbox`, `<mailbox>~f~<id>`).
	pub id: String,
	pub mailbox_key: i64,
	pub list: String,
	pub role: Option<String>,
	pub total: i64,
	/// How many of the newest the offline window has read so far.
	pub fetched: i64,
	/// The last (oldest) message read, where the next page starts.
	pub last: Option<String>,
	pub complete: bool,
}

/// What applying summaries did.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Applied {
	pub inserted: usize,
	pub updated: usize,
	/// Summaries for a JMAP Mailbox this store does not know (a mailbox shared after the last Mailbox/get).
	pub skipped: usize,
}

/// The parts of `Name <address>` a Kite mailbox's JMAP name holds (`Display <me@x>` or just `me@x`).
fn mailbox_name(name: &str) -> (String, String) {
	match (name.rfind('<'), name.ends_with('>')) {
		(Some(open), true) => {
			let address = name[open + 1..name.len() - 1].trim().to_string();
			let display = name[..open].trim();
			(if display.is_empty() { address.clone() } else { display.to_string() }, address)
		}
		_ => (name.to_string(), name.to_string()),
	}
}

/// The plain text a body is searched by: the text part, else the HTML's readable text.
fn searchable_text(body: &EmailBody) -> String {
	match (&body.text, &body.html) {
		(Some(text), _) if !text.trim().is_empty() => text.clone(),
		(_, Some(html)) => {
			reader_text::html_to_blocks(html).0.into_iter().map(|block| block.text).collect::<Vec<_>>().join("\n")
		}
		(Some(text), None) => text.clone(),
		(None, None) => String::new(),
	}
}

/// Rebuilds the conversation rows of threads from their messages: one row per folder the thread has mail in, with
/// the newest message's subject, counterpart and snippet. Rows keep their key (the list's row identity) across
/// updates, and a folder the thread left loses its row.
fn refresh_conversations(transaction: &Transaction<'_>, threads: &HashSet<(i64, String)>) -> Result<()> {
	// SQLite takes the bare columns from the row of the one max(): subject, counterpart and snippet come from the
	// newest message (no other min or max in the select).
	let mut upsert = transaction.prepare_cached(
		"INSERT INTO conversation (mailbox_key, thread_id, folder, subject, sender, snippet, latest_at, message_count,
		   unread_count, starred, has_attachment)
		 SELECT mailbox_key, thread_id, folder, subject, counterpart, snippet, max(received_at), count(*),
		   sum(read = 0), sum(starred) > 0, sum(has_attachment) > 0
		 FROM message WHERE mailbox_key = ?1 AND thread_id = ?2 GROUP BY folder
		 ON CONFLICT (mailbox_key, thread_id, folder) DO UPDATE SET
		   subject = excluded.subject, sender = excluded.sender, snippet = excluded.snippet,
		   latest_at = excluded.latest_at, message_count = excluded.message_count,
		   unread_count = excluded.unread_count, starred = excluded.starred, has_attachment = excluded.has_attachment",
	)?;
	let mut prune = transaction.prepare_cached(
		"DELETE FROM conversation WHERE mailbox_key = ?1 AND thread_id = ?2
		   AND folder NOT IN (SELECT folder FROM message WHERE mailbox_key = ?1 AND thread_id = ?2)",
	)?;
	for (mailbox_key, thread_id) in threads {
		upsert.execute(params![mailbox_key, thread_id])?;
		prune.execute(params![mailbox_key, thread_id])?;
	}
	Ok(())
}

/// Puts a message's row in the full-text index again, with its body when there is one.
fn index_message(transaction: &Transaction<'_>, key: i64) -> Result<()> {
	transaction
		.prepare_cached(
			"INSERT OR REPLACE INTO message_fts (rowid, subject, from_name, from_addr, snippet, body)
		 SELECT m.key, m.subject, m.from_name, m.from_addr, m.snippet, coalesce(b.text, '')
		 FROM message m LEFT JOIN body b ON b.message_key = m.key WHERE m.key = ?1",
		)?
		.execute(params![key])?;
	Ok(())
}

impl Store {
	/// Records which server, user and JMAP account this database caches.
	pub fn save_account(&self, server: &str, session: &Session) -> Result<()> {
		self.conn.execute(
			"INSERT INTO account (id, server, username, jmap_account_id, api_url, download_url, read_only, capabilities)
			 VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, ?7)
			 ON CONFLICT (id) DO UPDATE SET server = excluded.server, username = excluded.username,
			   jmap_account_id = excluded.jmap_account_id, api_url = excluded.api_url,
			   download_url = excluded.download_url, read_only = excluded.read_only,
			   capabilities = excluded.capabilities",
			params![
				server,
				session.username,
				session.account_id,
				session.api_url,
				session.download_url,
				session.read_only,
				serde_json::to_string(&session.capabilities).unwrap_or_else(|_| "[]".into())
			],
		)?;
		Ok(())
	}

	/// The capabilities the server offered at the last sign-in or sync (empty before the first one).
	pub fn capabilities(&self) -> Result<Vec<String>> {
		let text: Option<String> =
			self.conn.query_row("SELECT capabilities FROM account WHERE id = 1", [], |row| row.get(0)).optional()?;
		Ok(text.and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default())
	}

	/// The JMAP account this database caches, when it caches one.
	pub fn account_id(&self) -> Result<Option<String>> {
		self.conn.query_row("SELECT jmap_account_id FROM account WHERE id = 1", [], |row| row.get(0)).optional()
	}

	pub fn sync_value(&self, name: &str) -> Result<Option<String>> {
		self.conn
			.prepare_cached("SELECT value FROM sync_state WHERE name = ?1")?
			.query_row(params![name], |row| row.get(0))
			.optional()
	}

	/// Deletes the named values that start with `prefix` (the reconcile cursors once a change is handled).
	pub fn clear_sync_values(&self, prefix: &str) -> Result<()> {
		self.conn
			.prepare_cached("DELETE FROM sync_state WHERE substr(name, 1, length(?1)) = ?1")?
			.execute(params![prefix])?;
		Ok(())
	}

	pub fn set_sync_value(&self, name: &str, value: &str) -> Result<()> {
		self.conn
			.prepare_cached(
				"INSERT INTO sync_state (name, value) VALUES (?1, ?2) ON CONFLICT (name) DO UPDATE SET value = excluded.value",
			)?
			.execute(params![name, value])?;
		Ok(())
	}

	/// Replaces the Kite mailboxes and their folders with the server's (`Mailbox/get` of everything). A Kite
	/// mailbox the account lost takes its mail with it; an own folder that is gone takes the mail filed in it,
	/// which the next sync finds where it went.
	pub fn apply_mailboxes(&self, mailboxes: &[JmapMailbox]) -> Result<()> {
		let transaction = self.conn.unchecked_transaction()?;
		let tops: Vec<&JmapMailbox> = mailboxes.iter().filter(|mailbox| mailbox.parent_id.is_none()).collect();
		let mut keys: HashMap<&str, i64> = HashMap::new();
		for (position, mailbox) in tops.iter().enumerate() {
			let (name, address) = mailbox_name(&mailbox.name);
			let key: i64 = transaction.query_row(
				"INSERT INTO mailbox (id, address, name, color, position) VALUES (?1, ?2, ?3, ?4 % 8, ?4)
				 ON CONFLICT (id) DO UPDATE SET address = excluded.address, name = excluded.name, position = excluded.position,
				   color = excluded.color
				 RETURNING key",
				params![mailbox.id, address, name, position as i64],
				|row| row.get(0),
			)?;
			keys.insert(mailbox.id.as_str(), key);
		}
		let ids: Vec<&str> = tops.iter().map(|mailbox| mailbox.id.as_str()).collect();
		transaction.execute(
			"DELETE FROM mailbox WHERE id NOT IN (SELECT value FROM json_each(?1))",
			params![serde_json::to_string(&ids).unwrap_or_default()],
		)?;

		let mut seen_folders = Vec::new();
		for mailbox in mailboxes {
			let Some(parent) = mailbox.parent_id.as_deref() else { continue };
			let Some(&mailbox_key) = keys.get(parent) else { continue };
			let list = match mailbox.role.as_deref() {
				Some(role) => match Folder::from_role(role) {
					Some(folder) => folder.raw().to_string(),
					None => continue,
				},
				None => mailbox.id.clone(),
			};
			transaction.execute(
				"INSERT INTO folder (id, mailbox_key, role, name, list, position, total, unread, may_set_seen)
				 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
				 ON CONFLICT (id) DO UPDATE SET mailbox_key = excluded.mailbox_key, role = excluded.role,
				   name = excluded.name, list = excluded.list, position = excluded.position, total = excluded.total,
				   unread = excluded.unread, may_set_seen = excluded.may_set_seen",
				params![
					mailbox.id,
					mailbox_key,
					mailbox.role,
					mailbox.name,
					list,
					mailbox.sort_order,
					mailbox.total_emails,
					mailbox.unread_emails,
					mailbox.may_set_seen
				],
			)?;
			seen_folders.push(mailbox.id.as_str());
		}
		let gone: Vec<String> = {
			let mut statement = transaction.prepare(
				"SELECT list FROM folder WHERE role IS NULL AND id NOT IN (SELECT value FROM json_each(?1))",
			)?;
			let rows = statement
				.query_map(params![serde_json::to_string(&seen_folders).unwrap_or_default()], |row| row.get(0))?;
			rows.collect::<Result<_>>()?
		};
		for list in gone {
			transaction.execute("DELETE FROM message WHERE folder = ?1", params![list])?;
			transaction.execute("DELETE FROM conversation WHERE folder = ?1", params![list])?;
		}
		transaction.execute(
			"DELETE FROM folder WHERE id NOT IN (SELECT value FROM json_each(?1))",
			params![serde_json::to_string(&seen_folders).unwrap_or_default()],
		)?;
		transaction.commit()
	}

	/// Where mail of each JMAP Mailbox goes locally.
	pub fn targets(&self) -> Result<HashMap<String, Target>> {
		let mut statement = self.conn.prepare_cached("SELECT id, mailbox_key, list, role FROM folder")?;
		let rows = statement.query_map([], |row| {
			let role: Option<String> = row.get(3)?;
			let outgoing = role.as_deref().and_then(Folder::from_role).is_some_and(Folder::is_outgoing);
			Ok((row.get::<_, String>(0)?, Target { mailbox_key: row.get(1)?, list: row.get(2)?, outgoing }))
		})?;
		rows.collect()
	}

	/// The lists the sync fills, Inbox folders first (they paint first), then by mailbox and position.
	pub fn sync_lists(&self) -> Result<Vec<SyncList>> {
		let mut statement = self.conn.prepare_cached(
			"SELECT f.id, f.mailbox_key, f.list, f.role, f.total, f.fetched, f.complete, f.fetched_last
			 FROM folder f JOIN mailbox m ON m.key = f.mailbox_key
			 ORDER BY f.role IS NOT 'inbox', m.position, f.position, f.key",
		)?;
		let rows = statement.query_map([], |row| {
			Ok(SyncList {
				id: row.get(0)?,
				mailbox_key: row.get(1)?,
				list: row.get(2)?,
				role: row.get(3)?,
				total: row.get(4)?,
				fetched: row.get(5)?,
				complete: row.get::<_, i64>(6)? == 1,
				last: row.get(7)?,
			})
		})?;
		rows.collect()
	}

	/// Records how far a list's offline window is filled: how many were read, the last of them, and whether it is full.
	pub fn set_list_progress(&self, id: &str, fetched: i64, last: Option<&str>, complete: bool) -> Result<()> {
		self.conn
			.prepare_cached("UPDATE folder SET fetched = ?2, fetched_last = ?3, complete = ?4 WHERE id = ?1")?
			.execute(params![id, fetched, last, complete])?;
		Ok(())
	}

	/// The own folders of every mailbox, for the rail.
	pub fn own_folders(&self) -> Result<Vec<OwnFolder>> {
		let mut statement = self.conn.prepare_cached(
			"SELECT f.key, f.mailbox_key, f.list, f.name, f.unread FROM folder f JOIN mailbox m ON m.key = f.mailbox_key
			 WHERE f.role IS NULL ORDER BY m.position, f.name COLLATE NOCASE, f.key",
		)?;
		let rows = statement.query_map([], |row| {
			Ok(OwnFolder {
				key: row.get(0)?,
				mailbox_key: row.get(1)?,
				list: row.get(2)?,
				name: row.get(3)?,
				unread: row.get(4)?,
			})
		})?;
		rows.collect()
	}

	/// The server's unread count of a list (summed over mailboxes when `mailbox_key` is None), for the rail.
	pub fn server_unread(&self) -> Result<HashMap<(i64, String), i64>> {
		let mut statement = self.conn.prepare_cached("SELECT mailbox_key, list, unread FROM folder")?;
		let rows = statement.query_map([], |row| Ok(((row.get(0)?, row.get(1)?), row.get(2)?)))?;
		rows.collect()
	}

	/// Inserts or updates messages from their summaries and rebuilds the conversations they touch. A message whose
	/// read state waits in the outbox (`pending_reads`) keeps the local state: the local action wins until the
	/// server has confirmed it (PLAN.md, section 2.4).
	pub fn apply_summaries(
		&self,
		emails: &[EmailSummary],
		targets: &HashMap<String, Target>,
		pending_reads: &HashSet<String>,
	) -> Result<Applied> {
		let transaction = self.conn.unchecked_transaction()?;
		let mut applied = Applied::default();
		let mut threads: HashSet<(i64, String)> = HashSet::new();
		{
			let mut existing = transaction.prepare_cached(
				"SELECT mailbox_key, thread_id, subject, from_name, from_addr, snippet FROM message WHERE id = ?1",
			)?;
			// A message whose text changed on the server (a draft edited on the web) has its body fetched again. A
			// new message's key follows its date (`schema::first_message_key`); an update keeps the key it has.
			let mut upsert = transaction.prepare_cached(&format!(
				"INSERT INTO message (key, id, mailbox_key, thread_id, folder, direction, from_name, from_addr, to_addr,
				   subject, snippet, received_at, read, starred, has_attachment, counterpart, size)
				 VALUES ({}, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?17)
				 ON CONFLICT (id) DO UPDATE SET mailbox_key = excluded.mailbox_key, thread_id = excluded.thread_id,
				   folder = excluded.folder, direction = excluded.direction, from_name = excluded.from_name,
				   from_addr = excluded.from_addr, to_addr = excluded.to_addr, subject = excluded.subject,
				   snippet = excluded.snippet, received_at = excluded.received_at,
				   read = CASE WHEN ?16 THEN message.read ELSE excluded.read END,
				   starred = excluded.starred, has_attachment = excluded.has_attachment, counterpart = excluded.counterpart,
				   body_state = CASE WHEN message.snippet != excluded.snippet OR message.size != excluded.size
				     THEN 0 ELSE message.body_state END,
				   size = excluded.size
				 RETURNING key",
				schema::new_message_key_sql(18)
			))?;
			for email in emails {
				let Some(target) = email.mailbox_id.as_ref().and_then(|id| targets.get(id)) else {
					applied.skipped += 1;
					continue;
				};
				let before: Option<((i64, String), [String; 4])> = existing
					.query_row(params![email.id], |row| {
						Ok(((row.get(0)?, row.get(1)?), [row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?]))
					})
					.optional()?;
				// The search index is only written when what it holds changed: a read state or a move is not
				// re-tokenized (most of a delta).
				let reindex = match before {
					Some((old, indexed)) => {
						applied.updated += 1;
						threads.insert(old);
						indexed != [email.subject.as_str(), &email.from_name, &email.from_addr, &email.preview]
					}
					None => {
						applied.inserted += 1;
						true
					}
				};
				let counterpart = if target.outgoing {
					email.to_first.clone()
				} else if email.from_name.is_empty() {
					email.from_addr.clone()
				} else {
					email.from_name.clone()
				};
				let key: i64 = upsert.query_row(
					params![
						email.id,
						target.mailbox_key,
						email.thread_id,
						target.list,
						if target.outgoing { "outbound" } else { "inbound" },
						email.from_name,
						email.from_addr,
						email.to,
						email.subject,
						email.preview,
						email.received_at,
						email.seen || target.outgoing,
						email.flagged,
						email.has_attachment,
						counterpart,
						pending_reads.contains(&email.id),
						email.size,
						schema::first_message_key(email.received_at),
					],
					|row| row.get(0),
				)?;
				if reindex {
					index_message(&transaction, key)?;
				}
				threads.insert((target.mailbox_key, email.thread_id.clone()));
			}
		}
		refresh_conversations(&transaction, &threads)?;
		transaction.commit()?;
		Ok(applied)
	}

	/// Removes messages the server no longer has (or this account can no longer see); returns how many.
	pub fn remove_messages(&self, ids: &[String]) -> Result<usize> {
		let transaction = self.conn.unchecked_transaction()?;
		let mut threads = HashSet::new();
		let mut removed = 0;
		{
			let mut delete =
				transaction.prepare_cached("DELETE FROM message WHERE id = ?1 RETURNING mailbox_key, thread_id")?;
			for id in ids {
				if let Some(thread) = delete.query_row(params![id], |row| Ok((row.get(0)?, row.get(1)?))).optional()? {
					threads.insert(thread);
					removed += 1;
				}
			}
		}
		refresh_conversations(&transaction, &threads)?;
		transaction.commit()?;
		Ok(removed)
	}

	/// Stores fetched bodies and attachment metadata, and indexes the body text for search.
	pub fn apply_bodies(&self, bodies: &[EmailBody]) -> Result<()> {
		let transaction = self.conn.unchecked_transaction()?;
		{
			let mut key_of = transaction.prepare_cached("SELECT key FROM message WHERE id = ?1")?;
			let mut body = transaction
				.prepare_cached("INSERT OR REPLACE INTO body (message_key, html, text) VALUES (?1, ?2, ?3)")?;
			let mut fetched = transaction.prepare_cached("UPDATE message SET body_state = 1 WHERE key = ?1")?;
			let mut clear = transaction.prepare_cached("DELETE FROM attachment WHERE message_key = ?1")?;
			let mut attachment = transaction.prepare_cached(
				"INSERT INTO attachment (message_key, blob_id, name, type, size, cid, inline) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
			)?;
			for item in bodies {
				let Some(key) = key_of.query_row(params![item.id], |row| row.get::<_, i64>(0)).optional()? else {
					continue;
				};
				body.execute(params![key, item.html, searchable_text(item)])?;
				fetched.execute(params![key])?;
				clear.execute(params![key])?;
				for file in &item.attachments {
					attachment.execute(params![
						key,
						file.blob_id,
						file.name,
						file.content_type,
						file.size,
						file.cid,
						file.inline
					])?;
				}
				index_message(&transaction, key)?;
			}
		}
		transaction.commit()
	}

	/// Marks bodies the server did not give (an answer without them): they are not asked for again in the background,
	/// and the preview stands in for them.
	pub fn mark_bodies_unavailable(&self, ids: &[String]) -> Result<()> {
		let mut statement =
			self.conn.prepare_cached("UPDATE message SET body_state = 2 WHERE id = ?1 AND body_state = 0")?;
		for id in ids {
			statement.execute(params![id])?;
		}
		Ok(())
	}

	/// Up to `limit` messages whose body is not here yet, newest first.
	pub fn messages_without_body(&self, limit: i64) -> Result<Vec<String>> {
		Ok(self.messages_without_body_sized(limit)?.into_iter().map(|(id, _)| id).collect())
	}

	/// Up to `limit` messages whose body is not here yet, newest first, with their sizes.
	pub fn messages_without_body_sized(&self, limit: i64) -> Result<Vec<(String, i64)>> {
		let mut statement = self
			.conn
			.prepare_cached("SELECT id, size FROM message WHERE body_state = 0 ORDER BY received_at DESC LIMIT ?1")?;
		let rows = statement.query_map(params![limit], |row| Ok((row.get(0)?, row.get(1)?)))?;
		rows.collect()
	}

	/// How many messages a list holds here.
	pub fn list_message_count(&self, mailbox_key: i64, list: &str) -> Result<i64> {
		self.conn
			.prepare_cached("SELECT count(*) FROM message WHERE mailbox_key = ?1 AND folder = ?2")?
			.query_row(params![mailbox_key, list], |row| row.get(0))
	}

	/// Whether the folder a conversation is in lets this account mark mail read (`myRights.maySetSeen`).
	pub fn conversation_may_set_seen(&self, conversation_key: i64) -> Result<bool> {
		let may: Option<bool> = self
			.conn
			.prepare_cached(
				"SELECT f.may_set_seen FROM conversation c JOIN folder f ON f.mailbox_key = c.mailbox_key AND f.list = c.folder
				 WHERE c.key = ?1",
			)?
			.query_row(params![conversation_key], |row| row.get(0))
			.optional()?;
		Ok(may.unwrap_or(true))
	}

	/// Applies where messages are and their flags (a check of messages already here). A message still in the same
	/// list takes the server's read (unless a read waits in the outbox) and star; the ids of the ones that moved come
	/// back, to be read in full, and those in no list this account sees come back as gone.
	pub fn apply_flags(
		&self,
		flags: &[crate::jmap::EmailFlags],
		targets: &HashMap<String, Target>,
		pending_reads: &HashSet<String>,
	) -> Result<(Vec<String>, Vec<String>)> {
		let transaction = self.conn.unchecked_transaction()?;
		let mut moved = Vec::new();
		let mut gone = Vec::new();
		let mut threads: HashSet<(i64, String)> = HashSet::new();
		{
			let mut here = transaction
				.prepare_cached("SELECT mailbox_key, folder, thread_id, read, starred FROM message WHERE id = ?1")?;
			let mut update = transaction.prepare_cached("UPDATE message SET read = ?2, starred = ?3 WHERE id = ?1")?;
			for item in flags {
				let Some(target) = item.mailbox_id.as_ref().and_then(|id| targets.get(id)) else {
					gone.push(item.id.clone());
					continue;
				};
				let Some((mailbox_key, folder, thread, read, starred)) = here
					.query_row(params![item.id], |row| {
						Ok((
							row.get::<_, i64>(0)?,
							row.get::<_, String>(1)?,
							row.get::<_, String>(2)?,
							row.get::<_, bool>(3)?,
							row.get::<_, bool>(4)?,
						))
					})
					.optional()?
				else {
					continue;
				};
				if (mailbox_key, folder.as_str()) != (target.mailbox_key, target.list.as_str()) {
					moved.push(item.id.clone());
					continue;
				}
				let new_read = if pending_reads.contains(&item.id) { read } else { item.seen || target.outgoing };
				if (new_read, item.flagged) != (read, starred) {
					update.execute(params![item.id, new_read, item.flagged])?;
					threads.insert((mailbox_key, thread));
				}
			}
		}
		refresh_conversations(&transaction, &threads)?;
		transaction.commit()?;
		Ok((moved, gone))
	}

	/// The messages of conversations (their whole thread in its mailbox) whose body is not here yet.
	pub fn conversation_messages_without_body(&self, conversation_keys: &[i64]) -> Result<Vec<String>> {
		let mut statement = self.conn.prepare_cached(
			"SELECT m.id FROM conversation c
			 JOIN message m ON m.mailbox_key = c.mailbox_key AND m.thread_id = c.thread_id
			 WHERE c.key = ?1 AND m.body_state = 0",
		)?;
		let mut ids = Vec::new();
		for key in conversation_keys {
			for id in statement.query_map(params![key], |row| row.get(0))? {
				ids.push(id?);
			}
		}
		Ok(ids)
	}

	/// The `Email/query` conditions that hold a server search to what the local search covers: one mailbox (its
	/// root) or every one, and one folder (`spam`, `trash`) or every folder but those two. None when that folder
	/// is in no mailbox here, so there is nothing to ask.
	pub fn search_scope_filter(&self, mailbox_key: Option<i64>, folder: Option<&str>) -> Result<Option<Vec<Value>>> {
		let folder_ids = |lists: &[&str]| -> Result<Vec<String>> {
			let mut statement = self.conn.prepare_cached(
				"SELECT id FROM folder WHERE list IN (SELECT value FROM json_each(?1))
				 AND (?2 IS NULL OR mailbox_key = ?2) ORDER BY key",
			)?;
			let lists = serde_json::to_string(lists).unwrap_or_else(|_| "[]".into());
			let rows = statement.query_map(params![lists, mailbox_key], |row| row.get(0))?;
			rows.collect()
		};
		let mut scope = Vec::new();
		if let Some(folder) = folder {
			let ids = folder_ids(&[folder])?;
			match ids.len() {
				0 => return Ok(None),
				1 => scope.push(json!({ "inMailbox": ids[0] })),
				_ => scope.push(json!({
					"operator": "OR",
					"conditions": ids.iter().map(|id| json!({ "inMailbox": id })).collect::<Vec<_>>(),
				})),
			}
			return Ok(Some(scope));
		}
		if let Some(key) = mailbox_key {
			let root: Option<String> = self
				.conn
				.query_row("SELECT id FROM mailbox WHERE key = ?1", params![key], |row| row.get(0))
				.optional()?;
			let Some(root) = root else { return Ok(None) };
			scope.push(json!({ "inMailbox": root }));
		}
		let excluded = folder_ids(&[Folder::Spam.raw(), Folder::Trash.raw()])?;
		if !excluded.is_empty() {
			scope.push(json!({ "inMailboxOtherThan": excluded }));
		}
		Ok(Some(scope))
	}

	/// Which of these message ids the store does not hold.
	pub fn unknown_message_ids(&self, ids: &[String]) -> Result<Vec<String>> {
		if ids.is_empty() {
			return Ok(Vec::new());
		}
		let mut statement = self.conn.prepare_cached(
			"SELECT value FROM json_each(?1) WHERE NOT EXISTS (SELECT 1 FROM message WHERE id = json_each.value)",
		)?;
		let json = serde_json::to_string(ids).unwrap_or_else(|_| "[]".into());
		let rows = statement.query_map(params![json], |row| row.get(0))?;
		rows.collect()
	}

	/// A list's messages held here, newest first: id, received time and key (the order the revision fallback
	/// checks them in).
	pub fn list_messages_newest_first(&self, mailbox_key: i64, list: &str) -> Result<Vec<(String, i64, i64)>> {
		let mut statement = self.conn.prepare_cached(
			"SELECT id, received_at, key FROM message WHERE mailbox_key = ?1 AND folder = ?2
			 ORDER BY received_at DESC, key DESC",
		)?;
		let rows =
			statement.query_map(params![mailbox_key, list], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
		rows.collect()
	}

	/// The ids of a list's messages received at or after `since` (all of them for None), to compare a window of the
	/// server's list with what is here.
	pub fn list_message_ids(&self, mailbox_key: i64, list: &str, since: Option<i64>) -> Result<Vec<String>> {
		let mut statement = self
			.conn
			.prepare_cached("SELECT id FROM message WHERE mailbox_key = ?1 AND folder = ?2 AND received_at >= ?3")?;
		let rows = statement.query_map(params![mailbox_key, list, since.unwrap_or(i64::MIN)], |row| row.get(0))?;
		rows.collect()
	}

	/// The server ids of a conversation's unread messages (its whole thread in its mailbox).
	pub fn conversation_unread_ids(&self, conversation_key: i64) -> Result<Vec<String>> {
		let mut statement = self.conn.prepare_cached(
			"SELECT m.id FROM conversation c JOIN message m ON m.mailbox_key = c.mailbox_key AND m.thread_id = c.thread_id
			 WHERE c.key = ?1 AND m.read = 0 ORDER BY m.key",
		)?;
		let rows = statement.query_map(params![conversation_key], |row| row.get(0))?;
		rows.collect()
	}

	/// Marks a conversation's unread messages read (its whole thread in its mailbox) and returns their server ids.
	pub fn mark_conversation_read(&self, conversation_key: i64) -> Result<Vec<String>> {
		let transaction = self.conn.unchecked_transaction()?;
		let thread: Option<(i64, String)> = transaction
			.query_row(
				"SELECT mailbox_key, thread_id FROM conversation WHERE key = ?1",
				params![conversation_key],
				|row| Ok((row.get(0)?, row.get(1)?)),
			)
			.optional()?;
		let Some((mailbox_key, thread_id)) = thread else { return Ok(Vec::new()) };
		let ids: Vec<String> = {
			let mut statement = transaction.prepare_cached(
				"UPDATE message SET read = 1 WHERE mailbox_key = ?1 AND thread_id = ?2 AND read = 0 RETURNING id",
			)?;
			let rows = statement.query_map(params![mailbox_key, thread_id], |row| row.get(0))?;
			rows.collect::<Result<_>>()?
		};
		if !ids.is_empty() {
			// The rail's counts are the server's; take this off them until the next sync brings the server's again.
			transaction.execute(
				"UPDATE folder SET unread = max(unread - (SELECT count(*) FROM message m
				   WHERE m.mailbox_key = folder.mailbox_key AND m.folder = folder.list AND m.id IN (SELECT value FROM json_each(?1))), 0)
				 WHERE mailbox_key = ?2",
				params![serde_json::to_string(&ids).unwrap_or_default(), mailbox_key],
			)?;
			refresh_conversations(&transaction, &HashSet::from([(mailbox_key, thread_id)]))?;
		}
		transaction.commit()?;
		Ok(ids)
	}

	/// The attachments of a message (inline images included), by message key.
	pub fn attachments(&self, message_key: i64) -> Result<Vec<crate::jmap::AttachmentInfo>> {
		let mut statement = self.conn.prepare_cached(
			"SELECT blob_id, name, type, size, cid, inline FROM attachment WHERE message_key = ?1 ORDER BY key",
		)?;
		let rows = statement.query_map(params![message_key], |row| {
			Ok(crate::jmap::AttachmentInfo {
				blob_id: row.get(0)?,
				name: row.get(1)?,
				content_type: row.get(2)?,
				size: row.get(3)?,
				cid: row.get(4)?,
				inline: row.get(5)?,
			})
		})?;
		rows.collect()
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::models::{ListKind, ListScope};

	pub fn temp_store(name: &str) -> (Store, std::path::PathBuf) {
		let dir = std::env::temp_dir().join(format!("kite-apply-{name}-{}", std::process::id()));
		let _ = std::fs::remove_dir_all(&dir);
		std::fs::create_dir_all(&dir).unwrap();
		(Store::open(&dir.join("mail.sqlite"), false).unwrap(), dir)
	}

	pub fn mailboxes() -> Vec<JmapMailbox> {
		let mailbox = |id: &str, name: &str, parent: Option<&str>, role: Option<&str>, unread: i64| JmapMailbox {
			id: id.into(),
			name: name.into(),
			parent_id: parent.map(String::from),
			role: role.map(String::from),
			sort_order: 0,
			total_emails: 0,
			unread_emails: unread,
			may_set_seen: true,
		};
		vec![
			mailbox("m1", "Ada <ada@kite.example>", None, None, 0),
			mailbox("m1~inbox", "Inbox", Some("m1"), Some("inbox"), 2),
			mailbox("m1~sent", "Sent", Some("m1"), Some("sent"), 0),
			mailbox("m1~archive", "Archive", Some("m1"), Some("archive"), 0),
			mailbox("m1~f~f1", "Receipts", Some("m1"), None, 1),
			mailbox("m2", "team@kite.example", None, None, 0),
			mailbox("m2~inbox", "Inbox", Some("m2"), Some("inbox"), 0),
		]
	}

	pub fn email(id: &str, thread: &str, mailbox: &str, at: i64, seen: bool) -> EmailSummary {
		EmailSummary {
			id: id.into(),
			thread_id: thread.into(),
			mailbox_id: Some(mailbox.into()),
			seen,
			flagged: false,
			from_name: "Bo".into(),
			from_addr: "bo@example.net".into(),
			to: "Ada <ada@kite.example>".into(),
			to_first: "Ada".into(),
			subject: format!("Subject {id}"),
			received_at: at,
			preview: format!("preview {id}"),
			has_attachment: false,
			size: 1_000,
		}
	}

	#[test]
	fn mailboxes_and_folders_follow_the_server() {
		let (store, dir) = temp_store("mailboxes");
		store.apply_mailboxes(&mailboxes()).unwrap();
		let boxes = store.mailboxes().unwrap();
		assert_eq!(boxes.len(), 2);
		assert_eq!((boxes[0].name.as_str(), boxes[0].address.as_str()), ("Ada", "ada@kite.example"));
		assert_eq!((boxes[1].name.as_str(), boxes[1].address.as_str()), ("team@kite.example", "team@kite.example"));
		let targets = store.targets().unwrap();
		assert_eq!(targets["m1~inbox"].list, "received");
		assert!(targets["m1~sent"].outgoing);
		assert_eq!(targets["m1~f~f1"].list, "m1~f~f1");
		let lists = store.sync_lists().unwrap();
		assert_eq!(lists[0].id, "m1~inbox");
		assert_eq!(lists[1].id, "m2~inbox", "every Inbox first");
		let own = store.own_folders().unwrap();
		assert_eq!(own.len(), 1);
		assert_eq!((own[0].name.as_str(), own[0].unread), ("Receipts", 1));

		// Mail in the own folder goes when the folder goes; a mailbox the account lost takes its mail.
		store
			.apply_summaries(
				&[email("e1", "t1", "m1~f~f1", 10, false), email("e2", "t2", "m2~inbox", 11, false)],
				&targets,
				&HashSet::new(),
			)
			.unwrap();
		let mut fewer = mailboxes();
		fewer.retain(|mailbox| mailbox.id != "m1~f~f1" && !mailbox.id.starts_with("m2"));
		store.apply_mailboxes(&fewer).unwrap();
		assert_eq!(store.message_count().unwrap(), 0);
		assert!(store.own_folders().unwrap().is_empty());
		assert_eq!(store.mailboxes().unwrap().len(), 1);
		drop(store);
		let _ = std::fs::remove_dir_all(dir);
	}

	#[test]
	fn summaries_make_conversations_per_folder() {
		let (store, dir) = temp_store("summaries");
		store.apply_mailboxes(&mailboxes()).unwrap();
		let targets = store.targets().unwrap();
		let applied = store
			.apply_summaries(
				&[
					email("e1", "t1", "m1~inbox", 10, true),
					email("e2", "t1", "m1~inbox", 20, false),
					email("e3", "t1", "m1~sent", 15, true),
					email("e4", "t2", "m1~inbox", 5, false),
					email("x", "t3", "nowhere", 5, false),
				],
				&targets,
				&HashSet::new(),
			)
			.unwrap();
		assert_eq!(applied, Applied { inserted: 4, updated: 0, skipped: 1 });
		let inbox = store.conversation_ids(&ListScope::folder(Folder::Inbox, None)).unwrap();
		let rows = store.conversations(&inbox).unwrap();
		let t1 = rows.iter().find(|row| row.thread_id == "t1").unwrap();
		assert_eq!((t1.message_count, t1.unread_count, t1.latest_at), (2, 1, 20));
		assert_eq!(t1.subject, "Subject e2", "the newest message's");
		let sent = store.conversation_ids(&ListScope::folder(Folder::Sent, Some(1))).unwrap();
		let sent_row = &store.conversations(&sent).unwrap()[0];
		assert_eq!(sent_row.sender, "Ada", "a sent row shows its recipient");
		assert_eq!(sent_row.unread_count, 0);

		// e2 is read elsewhere and moved to Archive: the Inbox row keeps its key, Archive gets a row.
		let key_before = t1.key;
		let mut moved = email("e2", "t1", "m1~archive", 20, true);
		moved.flagged = true;
		assert_eq!(store.apply_summaries(&[moved], &targets, &HashSet::new()).unwrap().updated, 1);
		let rows =
			store.conversations(&store.conversation_ids(&ListScope::folder(Folder::Inbox, None)).unwrap()).unwrap();
		let t1 = rows.iter().find(|row| row.thread_id == "t1").unwrap();
		assert_eq!((t1.key, t1.message_count, t1.unread_count), (key_before, 1, 0));
		assert_eq!(store.conversation_ids(&ListScope::folder(Folder::Archived, None)).unwrap().len(), 1);
		let starred = store.conversation_ids(&ListScope { list: ListKind::Starred, mailbox_key: None }).unwrap();
		assert_eq!(starred.len(), 1);

		// Removing the last message of a folder's part removes its row; search forgets it.
		assert_eq!(store.remove_messages(&["e4".into(), "nope".into()]).unwrap(), 1);
		assert!(store.search("e4", None, 10).unwrap().is_empty());
		assert_eq!(store.search("subject e1", None, 10).unwrap().len(), 1);
		drop(store);
		let _ = std::fs::remove_dir_all(dir);
	}

	#[test]
	fn a_pending_read_wins_until_confirmed_and_bodies_are_searchable() {
		let (store, dir) = temp_store("pending");
		store.apply_mailboxes(&mailboxes()).unwrap();
		let targets = store.targets().unwrap();
		store
			.apply_summaries(
				&[email("e1", "t1", "m1~inbox", 10, false), email("e2", "t1", "m1~inbox", 11, false)],
				&targets,
				&HashSet::new(),
			)
			.unwrap();
		let conversation = store.conversation_ids(&ListScope::folder(Folder::Inbox, None)).unwrap()[0];
		let mut changed = store.mark_conversation_read(conversation).unwrap();
		changed.sort();
		assert_eq!(changed, vec!["e1", "e2"]);
		assert_eq!(store.server_unread().unwrap()[&(1, "received".to_string())], 0, "the rail's count follows at once");
		// A sync from before the server saw it still says unread; the pending action wins.
		let pending: HashSet<String> = changed.iter().cloned().collect();
		store.apply_summaries(&[email("e1", "t1", "m1~inbox", 10, false)], &targets, &pending).unwrap();
		assert_eq!(store.conversations(&[conversation]).unwrap()[0].unread_count, 0);
		// Once confirmed, the server wins again.
		store.apply_summaries(&[email("e1", "t1", "m1~inbox", 10, false)], &targets, &HashSet::new()).unwrap();
		assert_eq!(store.conversations(&[conversation]).unwrap()[0].unread_count, 1);

		assert_eq!(store.messages_without_body(10).unwrap(), vec!["e2", "e1"]);
		store
			.apply_bodies(&[EmailBody {
				id: "e1".into(),
				text: None,
				html: Some("<p>The <b>quarterly</b> numbers</p>".into()),
				attachments: vec![crate::jmap::AttachmentInfo {
					blob_id: "att~1".into(),
					name: "a.pdf".into(),
					content_type: "application/pdf".into(),
					size: 3,
					cid: None,
					inline: false,
				}],
			}])
			.unwrap();
		assert_eq!(store.messages_without_body(10).unwrap(), vec!["e2"]);
		assert_eq!(store.conversation_messages_without_body(&[conversation]).unwrap(), vec!["e2"]);
		assert_eq!(store.search("quarterly", None, 10).unwrap().len(), 1);
		let thread = store.thread(conversation).unwrap();
		assert!(thread[0].body_fetched && !thread[1].body_fetched);
		assert_eq!(thread[1].text, "preview e2", "the preview stands in until the body arrives");
		assert_eq!(store.attachments(thread[0].key).unwrap().len(), 1);
		assert_eq!(store.list_message_ids(1, "received", Some(11)).unwrap(), vec!["e2"]);
		drop(store);
		let _ = std::fs::remove_dir_all(dir);
	}
}
