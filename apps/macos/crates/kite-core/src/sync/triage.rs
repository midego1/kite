//! Triage in the store (PLAN.md 2.1 and 2.4): what an action does here, before the server hears of it. Each write is
//! one transaction that changes the messages, the conversation rows the list reads and the rail's counts together,
//! so the list never shows half an action. The engine queues the same change in the outbox
//! ([`super::Engine::mail_action`]); undoing it puts back what is written here.

use std::collections::{HashMap, HashSet};

use rusqlite::types::Value as SqlValue;
use rusqlite::{OptionalExtension as _, Transaction, params};

use super::apply::{index_message, refresh_conversations};
use crate::models::Folder;
use crate::store::{Result, Store};

/// What a triage action does to the conversations it is given.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum MailAction {
	/// Read (true) or unread: every message of the conversation's thread in its mailbox, as opening it does.
	Read(bool),
	/// Starred or not. Starring stars the newest message of a conversation that has no star yet; unstarring takes
	/// every star of its thread off.
	Star(bool),
	/// To another list of the same Kite mailbox: a system folder's `message.folder` (`received` for Inbox,
	/// `archived`, `spam`, `trash`) or an own folder's (its JMAP id). Only the messages of the conversation row (its
	/// folder) move; drafts never do (the server keeps them in Drafts).
	Move(String),
	/// Deleted for good: the messages of a conversation in Trash, Spam or Drafts.
	DeleteForever,
}

impl MailAction {
	/// The list a "Move" puts mail in for a system folder.
	pub fn move_to(folder: Folder) -> MailAction {
		MailAction::Move(folder.raw().to_string())
	}

	/// Whether it acts on a conversation's whole thread in its mailbox (read, star) or only the row's folder.
	pub fn whole_thread(&self) -> bool {
		matches!(self, MailAction::Read(_) | MailAction::Star(_))
	}
}

/// The lists whose "Delete" deletes for good (the server's destroy does the same there).
pub fn deletes_for_good(list: &str) -> bool {
	list == Folder::Trash.raw() || list == Folder::Spam.raw() || list == Folder::Drafts.raw()
}

/// The lists of outgoing mail (Sent, Drafts), which is always read.
pub fn outgoing(list: &str) -> bool {
	list == Folder::Sent.raw() || list == Folder::Drafts.raw()
}

/// A message an action touches, as it is here before the action.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Touched {
	pub key: i64,
	pub id: String,
	pub conversation_key: i64,
	pub mailbox_key: i64,
	pub thread_id: String,
	/// `message.folder`.
	pub folder: String,
	pub read: bool,
	pub starred: bool,
}

/// One row as it was: its table, column names and values.
type HeldRow = (&'static str, Vec<String>, Vec<SqlValue>);

/// Rows taken out of the store (a deletion for good), to put back while the deletion has not gone out yet.
#[derive(Clone, Debug, Default)]
pub struct Snapshot {
	/// Per message: its row, its body's and its attachments', each `(table, columns, values)`, the message first.
	rows: Vec<Vec<HeldRow>>,
}

impl Snapshot {
	pub fn is_empty(&self) -> bool {
		self.rows.is_empty()
	}

	/// The snapshot of only the messages with these ids (the ones whose deletion can still be taken back).
	pub fn only(&self, ids: &HashSet<String>) -> Snapshot {
		let rows = self
			.rows
			.iter()
			.filter(|message| {
				message.first().is_some_and(|(_, columns, values)| {
					columns
						.iter()
						.position(|column| column == "id")
						.and_then(|index| values.get(index))
						.is_some_and(|value| matches!(value, SqlValue::Text(id) if ids.contains(id)))
				})
			})
			.cloned()
			.collect();
		Snapshot { rows }
	}
}

/// Every row of `table` where `column` is `key`, with its column names.
fn rows_of(transaction: &Transaction<'_>, table: &'static str, column: &str, key: i64) -> Result<Vec<HeldRow>> {
	let mut statement = transaction.prepare_cached(&format!("SELECT * FROM {table} WHERE {column} = ?1"))?;
	let columns: Vec<String> = statement.column_names().map(str::to_string).collect();
	let count = columns.len();
	let rows = statement.query_map(params![key], |row| {
		(0..count).map(|index| row.get::<_, SqlValue>(index)).collect::<rusqlite::Result<Vec<_>>>()
	})?;
	rows.map(|values| Ok((table, columns.clone(), values?))).collect()
}

/// Moves the rail's unread counts of own folders (`folder.unread`, the server's, until the next sync brings them
/// again) by `deltas` per (Kite mailbox, list). System folders count from the conversation rows and need nothing.
fn adjust_unread(transaction: &Transaction<'_>, deltas: &HashMap<(i64, String), i64>) -> Result<()> {
	let mut update = transaction
		.prepare_cached("UPDATE folder SET unread = max(unread + ?3, 0) WHERE mailbox_key = ?1 AND list = ?2")?;
	for ((mailbox_key, list), delta) in deltas {
		if *delta != 0 {
			update.execute(params![mailbox_key, list, delta])?;
		}
	}
	Ok(())
}

impl Store {
	/// The messages of conversations an action touches, oldest first per conversation: their whole thread in its
	/// mailbox (`whole_thread`) or only the row's folder. A message is listed once, for the first conversation.
	pub fn conversation_messages(&self, conversation_keys: &[i64], whole_thread: bool) -> Result<Vec<Touched>> {
		let sql = format!(
			"SELECT m.key, m.id, m.mailbox_key, m.thread_id, m.folder, m.read, m.starred
			 FROM conversation c JOIN message m ON m.mailbox_key = c.mailbox_key AND m.thread_id = c.thread_id
			 WHERE c.key = ?1 {} ORDER BY m.received_at, m.key",
			if whole_thread { "" } else { "AND m.folder = c.folder" }
		);
		let mut statement = self.conn.prepare_cached(&sql)?;
		let mut seen = HashSet::new();
		let mut touched = Vec::new();
		for &conversation_key in conversation_keys {
			let rows = statement.query_map(params![conversation_key], |row| {
				Ok(Touched {
					key: row.get(0)?,
					id: row.get(1)?,
					conversation_key,
					mailbox_key: row.get(2)?,
					thread_id: row.get(3)?,
					folder: row.get(4)?,
					read: row.get(5)?,
					starred: row.get(6)?,
				})
			})?;
			for row in rows {
				let row = row?;
				if seen.insert(row.key) {
					touched.push(row);
				}
			}
		}
		Ok(touched)
	}

	/// The JMAP id of a list of a Kite mailbox (`<mailbox>~archive`, `<mailbox>~f~<id>`), if it has that list.
	pub fn folder_id(&self, mailbox_key: i64, list: &str) -> Result<Option<String>> {
		self.conn
			.prepare_cached("SELECT id FROM folder WHERE mailbox_key = ?1 AND list = ?2")?
			.query_row(params![mailbox_key, list], |row| row.get(0))
			.optional()
	}

	/// The list (`message.folder`) of a JMAP mailbox id, if it is one of this store's.
	pub fn list_of_folder(&self, folder_id: &str) -> Result<Option<(i64, String)>> {
		self.conn
			.prepare_cached("SELECT mailbox_key, list FROM folder WHERE id = ?1")?
			.query_row(params![folder_id], |row| Ok((row.get(0)?, row.get(1)?)))
			.optional()
	}

	/// Where a message is and its flags, by its JMAP id (None when it is not here).
	pub fn message_state(&self, id: &str) -> Result<Option<Touched>> {
		self.conn
			.prepare_cached("SELECT key, mailbox_key, thread_id, folder, read, starred FROM message WHERE id = ?1")?
			.query_row(params![id], |row| {
				Ok(Touched {
					key: row.get(0)?,
					id: id.to_string(),
					conversation_key: 0,
					mailbox_key: row.get(1)?,
					thread_id: row.get(2)?,
					folder: row.get(3)?,
					read: row.get(4)?,
					starred: row.get(5)?,
				})
			})
			.optional()
	}

	/// Sets read marks and stars here, by message key: `(key, read, starred)`, None leaving that flag as it is. The
	/// conversations and the rail's counts follow in the same transaction.
	pub fn set_flags_local(&self, changes: &[(i64, Option<bool>, Option<bool>)]) -> Result<()> {
		let transaction = self.conn.unchecked_transaction()?;
		let mut threads = HashSet::new();
		let mut deltas: HashMap<(i64, String), i64> = HashMap::new();
		{
			let mut here = transaction
				.prepare_cached("SELECT mailbox_key, thread_id, folder, read, starred FROM message WHERE key = ?1")?;
			let mut update = transaction.prepare_cached("UPDATE message SET read = ?2, starred = ?3 WHERE key = ?1")?;
			for &(key, read, starred) in changes {
				let Some((mailbox_key, thread_id, folder, was_read, was_starred)) = here
					.query_row(params![key], |row| {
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
				let (read, starred) = (read.unwrap_or(was_read), starred.unwrap_or(was_starred));
				if (read, starred) == (was_read, was_starred) {
					continue;
				}
				update.execute(params![key, read, starred])?;
				if read != was_read {
					*deltas.entry((mailbox_key, folder)).or_default() += if read { -1 } else { 1 };
				}
				threads.insert((mailbox_key, thread_id));
			}
		}
		adjust_unread(&transaction, &deltas)?;
		refresh_conversations(&transaction, &threads)?;
		transaction.commit()
	}

	/// Moves messages to other lists of their Kite mailbox here, by key: `(key, list)`. Their conversations (the one
	/// they leave and the one they join) and the rail's counts follow in the same transaction.
	pub fn move_local(&self, moves: &[(i64, String)]) -> Result<()> {
		let transaction = self.conn.unchecked_transaction()?;
		let mut threads = HashSet::new();
		let mut deltas: HashMap<(i64, String), i64> = HashMap::new();
		{
			let mut here = transaction
				.prepare_cached("SELECT mailbox_key, thread_id, folder, read FROM message WHERE key = ?1")?;
			let mut update = transaction.prepare_cached("UPDATE message SET folder = ?2 WHERE key = ?1")?;
			for (key, list) in moves {
				let Some((mailbox_key, thread_id, folder, read)) = here
					.query_row(params![key], |row| {
						Ok((
							row.get::<_, i64>(0)?,
							row.get::<_, String>(1)?,
							row.get::<_, String>(2)?,
							row.get::<_, bool>(3)?,
						))
					})
					.optional()?
				else {
					continue;
				};
				if folder == *list {
					continue;
				}
				update.execute(params![key, list])?;
				if !read {
					*deltas.entry((mailbox_key, folder)).or_default() -= 1;
					*deltas.entry((mailbox_key, list.clone())).or_default() += 1;
				}
				threads.insert((mailbox_key, thread_id));
			}
		}
		adjust_unread(&transaction, &deltas)?;
		refresh_conversations(&transaction, &threads)?;
		transaction.commit()
	}

	/// Takes messages out of the store (a deletion for good) and returns what it took, to put back
	/// ([`Store::restore_local`]) while the deletion has not gone out.
	pub fn remove_local(&self, keys: &[i64]) -> Result<Snapshot> {
		let transaction = self.conn.unchecked_transaction()?;
		let mut snapshot = Snapshot::default();
		let mut threads = HashSet::new();
		let mut deltas: HashMap<(i64, String), i64> = HashMap::new();
		for &key in keys {
			let mut message = rows_of(&transaction, "message", "key", key)?;
			if message.is_empty() {
				continue;
			}
			let (mailbox_key, thread_id, folder, read): (i64, String, String, bool) = transaction.query_row(
				"SELECT mailbox_key, thread_id, folder, read FROM message WHERE key = ?1",
				params![key],
				|row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
			)?;
			message.extend(rows_of(&transaction, "body", "message_key", key)?);
			message.extend(rows_of(&transaction, "attachment", "message_key", key)?);
			snapshot.rows.push(message);
			// The body and attachments go with it (foreign keys), and so does its search row (a trigger).
			transaction.execute("DELETE FROM message WHERE key = ?1", params![key])?;
			if !read {
				*deltas.entry((mailbox_key, folder)).or_default() -= 1;
			}
			threads.insert((mailbox_key, thread_id));
		}
		adjust_unread(&transaction, &deltas)?;
		refresh_conversations(&transaction, &threads)?;
		transaction.commit()?;
		Ok(snapshot)
	}

	/// Puts back what [`Store::remove_local`] took (rows whose Kite mailbox is gone meanwhile stay out). Returns how
	/// many messages came back.
	pub fn restore_local(&self, snapshot: &Snapshot) -> Result<usize> {
		let transaction = self.conn.unchecked_transaction()?;
		let mut threads = HashSet::new();
		let mut deltas: HashMap<(i64, String), i64> = HashMap::new();
		let mut restored = 0;
		for message in &snapshot.rows {
			let Some((_, columns, values)) = message.first() else { continue };
			let value =
				|name: &str| columns.iter().position(|column| column == name).and_then(|index| values.get(index));
			let (Some(SqlValue::Integer(key)), Some(SqlValue::Integer(mailbox_key))) =
				(value("key"), value("mailbox_key"))
			else {
				continue;
			};
			let mailbox_here = transaction
				.query_row("SELECT 1 FROM mailbox WHERE key = ?1", params![mailbox_key], |_| Ok(()))
				.optional()?
				.is_some();
			// The sync brought it back meanwhile (its deletion was refused): nothing to put back.
			let held = transaction
				.query_row("SELECT 1 FROM message WHERE key = ?1", params![key], |_| Ok(()))
				.optional()?
				.is_some();
			if !mailbox_here || held {
				continue;
			}
			for (table, columns, values) in message {
				let marks = vec!["?"; columns.len()].join(", ");
				let sql = format!("INSERT OR REPLACE INTO {table} ({}) VALUES ({marks})", columns.join(", "));
				transaction.execute(&sql, rusqlite::params_from_iter(values.iter()))?;
			}
			index_message(&transaction, *key)?;
			let (thread_id, folder, read): (String, String, bool) = transaction.query_row(
				"SELECT thread_id, folder, read FROM message WHERE key = ?1",
				params![key],
				|row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
			)?;
			if !read {
				*deltas.entry((*mailbox_key, folder)).or_default() += 1;
			}
			threads.insert((*mailbox_key, thread_id));
			restored += 1;
		}
		adjust_unread(&transaction, &deltas)?;
		refresh_conversations(&transaction, &threads)?;
		transaction.commit()?;
		Ok(restored)
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::jmap::JmapMailbox;
	use crate::models::{ListKind, ListScope};
	use crate::outbox::PendingMail;
	use crate::sync::apply::tests::{email, mailboxes, temp_store};

	fn all_mailboxes() -> Vec<JmapMailbox> {
		let mut all = mailboxes();
		for (id, name, role) in
			[("m1~trash", "Trash", "trash"), ("m1~junk", "Spam", "junk"), ("m1~drafts", "Drafts", "drafts")]
		{
			all.push(JmapMailbox {
				id: id.into(),
				name: name.into(),
				parent_id: Some("m1".into()),
				role: Some(role.into()),
				sort_order: 0,
				total_emails: 0,
				unread_emails: 0,
				may_set_seen: true,
			});
		}
		all
	}

	fn inbox(store: &Store) -> Vec<i64> {
		store.conversation_ids(&ListScope::folder(Folder::Inbox, None)).unwrap()
	}

	fn list(store: &Store, kind: ListKind) -> Vec<i64> {
		store.conversation_ids(&ListScope { list: kind, mailbox_key: None }).unwrap()
	}

	fn seeded(name: &str) -> (Store, std::path::PathBuf) {
		let (store, dir) = temp_store(name);
		store.apply_mailboxes(&all_mailboxes()).unwrap();
		let targets = store.targets().unwrap();
		let emails = vec![
			email("e1", "t1", "m1~inbox", 100, false),
			email("e2", "t1", "m1~inbox", 200, false),
			email("e3", "t2", "m1~inbox", 300, true),
			email("e4", "t3", "m1~f~f1", 400, false),
		];
		store.apply_summaries(&emails, &targets, &PendingMail::default()).unwrap();
		(store, dir)
	}

	#[test]
	fn a_move_changes_the_lists_and_the_counts_in_one_go() {
		let (store, dir) = seeded("triage-move");
		let conversation = inbox(&store)[1];
		let touched = store.conversation_messages(&[conversation], false).unwrap();
		assert_eq!(touched.iter().map(|message| message.id.as_str()).collect::<Vec<_>>(), ["e1", "e2"]);
		let moves: Vec<(i64, String)> = touched.iter().map(|message| (message.key, "archived".into())).collect();
		store.move_local(&moves).unwrap();
		assert_eq!(inbox(&store).len(), 1, "only t2 is left in the Inbox");
		assert_eq!(list(&store, ListKind::Folder(Folder::Archived)).len(), 1);
		let counts = store.counts().unwrap();
		assert_eq!(counts.unread(None, Folder::Archived), 1);
		assert_eq!(counts.unread(None, Folder::Inbox), 0);

		// Into an own folder: its rail count (the server's) follows until the next sync.
		let before = store.own_folders().unwrap()[0].unread;
		store.move_local(&[(touched[0].key, "m1~f~f1".into())]).unwrap();
		assert_eq!(store.own_folders().unwrap()[0].unread, before + 1);
		assert_eq!(store.folder_id(touched[0].mailbox_key, "archived").unwrap().as_deref(), Some("m1~archive"));
		assert_eq!(store.list_of_folder("m1~f~f1").unwrap().map(|(_, list)| list).as_deref(), Some("m1~f~f1"));
		let _ = std::fs::remove_dir_all(dir);
	}

	#[test]
	fn read_marks_and_stars_change_the_rows_and_the_counts() {
		let (store, dir) = seeded("triage-flags");
		let folder_before = store.own_folders().unwrap()[0].unread;
		let own = list(&store, ListKind::Own("m1~f~f1".into()))[0];
		let touched = store.conversation_messages(&[own], true).unwrap();
		store.set_flags_local(&[(touched[0].key, Some(true), Some(true))]).unwrap();
		assert_eq!(store.own_folders().unwrap()[0].unread, folder_before - 1);
		let row = &store.conversations(&[own]).unwrap()[0];
		assert_eq!((row.unread_count, row.starred), (0, true));
		assert_eq!(list(&store, ListKind::Starred), vec![own]);
		store.set_flags_local(&[(touched[0].key, Some(false), None)]).unwrap();
		assert_eq!(store.own_folders().unwrap()[0].unread, folder_before);
		let _ = std::fs::remove_dir_all(dir);
	}

	#[test]
	fn a_deletion_for_good_can_be_put_back_whole() {
		let (store, dir) = seeded("triage-remove");
		let key = store.message_state("e4").unwrap().unwrap().key;
		store
			.apply_bodies(&[crate::jmap::EmailBody {
				id: "e4".into(),
				html: None,
				text: Some("the zebra body".into()),
				attachments: Vec::new(),
			}])
			.unwrap();
		let unread_before = store.own_folders().unwrap()[0].unread;
		let snapshot = store.remove_local(&[key]).unwrap();
		assert!(store.message_state("e4").unwrap().is_none());
		assert!(list(&store, ListKind::Own("m1~f~f1".into())).is_empty());
		assert_eq!(store.own_folders().unwrap()[0].unread, unread_before - 1);
		assert!(store.search("zebra", None, 10).unwrap().is_empty(), "gone from search too");

		assert_eq!(store.restore_local(&snapshot).unwrap(), 1);
		assert_eq!(store.message_state("e4").unwrap().unwrap().key, key, "back with its key");
		assert_eq!(list(&store, ListKind::Own("m1~f~f1".into())).len(), 1);
		assert_eq!(store.own_folders().unwrap()[0].unread, unread_before);
		assert_eq!(store.search("zebra", None, 10).unwrap().len(), 1, "its body is searchable again");
		// Put back twice (the sync brought it meanwhile): nothing doubles.
		assert_eq!(store.restore_local(&snapshot).unwrap(), 0);
		assert!(snapshot.only(&HashSet::new()).is_empty());
		assert!(!snapshot.only(&HashSet::from(["e4".to_string()])).is_empty());
		let _ = std::fs::remove_dir_all(dir);
	}

	#[test]
	fn where_delete_is_for_good() {
		assert!(deletes_for_good("trash") && deletes_for_good("spam") && deletes_for_good("draft"));
		assert!(!deletes_for_good("received") && !deletes_for_good("archived") && !deletes_for_good("m1~f~f1"));
		assert_eq!(MailAction::move_to(Folder::Inbox), MailAction::Move("received".into()));
		assert!(MailAction::Read(true).whole_thread() && !MailAction::DeleteForever.whole_thread());
	}
}
