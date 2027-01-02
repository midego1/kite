//! Triage in the store (PLAN.md 2.1 and 2.4): what an action does here, before the server hears of it. Each write is
//! one transaction that changes the messages, the conversation rows the list reads and the rail's counts together,
//! so the list never shows half an action. The engine queues the same change in the outbox
//! ([`super::Engine::mail_action`]); undoing it puts back what is written here.

use std::collections::{HashMap, HashSet};

use rusqlite::types::Value as SqlValue;
use rusqlite::{OptionalExtension as _, Transaction, params};

use super::apply::{index_message, refresh_conversations};
use crate::models::Folder;
use crate::schema;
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

	/// Whether it acts on a conversation's whole thread in its mailbox (a read mark, taking stars off) or only the
	/// row's folder (a move, a star, which goes on the newest message there: a row's star is its folder's).
	pub fn whole_thread(&self) -> bool {
		matches!(self, MailAction::Read(_) | MailAction::Star(false))
	}
}

/// What the person asked for (a key, a menu, the palette), before it is known which conversation it is for. The keys
/// do what the web's do (`src/components/message-actions/message-shortcuts.ts`).
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Intent {
	/// `e`, `y`: to Archive.
	Archive,
	/// `#`, `⌫`: to Trash, as on the web: nothing in Trash, never a deletion for good, except a draft, which is
	/// deleted after asking (a draft is never moved, and the server deletes it).
	Delete,
	/// Delete Forever (no key, as on the web): in Trash and Spam, after asking.
	DeleteForever,
	/// `!`: to Spam, for mail that came in. A plain move: reporting spam (which asks, and trains the filter) is the
	/// web's, which JMAP does not offer.
	MoveToSpam,
	/// `s`: star, or take the star off.
	ToggleStar,
	/// `⇧I` and `⇧U`.
	MarkRead,
	MarkUnread,
	/// Back to the Inbox (from Archive, Trash, Spam or a folder).
	ToInbox,
	/// To an own folder: its list (JMAP id) and name.
	ToFolder(String, String),
}

impl Intent {
	/// A short name, for measurements and logs.
	pub fn name(&self) -> &'static str {
		match self {
			Intent::Archive => "archive",
			Intent::Delete => "delete",
			Intent::DeleteForever => "delete_forever",
			Intent::MoveToSpam => "spam",
			Intent::ToggleStar => "star",
			Intent::MarkRead => "read",
			Intent::MarkUnread => "unread",
			Intent::ToInbox => "inbox",
			Intent::ToFolder(..) => "move",
		}
	}
}

/// What to ask before an action that cannot be taken back on the web (the web's `ConfirmDialog` words).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Confirm {
	pub title: String,
	pub text: String,
	/// The button that does it.
	pub label: String,
}

/// What an intent does to a conversation: the action, what the toast says once it is done, and what to ask first.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Planned {
	pub action: MailAction,
	pub done: String,
	pub confirm: Option<Confirm>,
}

impl Planned {
	fn new(action: MailAction, done: impl Into<String>) -> Planned {
		Planned { action, done: done.into(), confirm: None }
	}
}

/// What an intent does to a conversation row, or None when it does nothing there (archiving what is archived,
/// moving a draft, deleting from Trash with `#`, marking read what is read).
pub fn plan(intent: &Intent, row: &crate::models::ConversationRow) -> Option<Planned> {
	let folder = row.folder.as_str();
	let draft = folder == Folder::Drafts.raw();
	let sent = folder == Folder::Sent.raw();
	let moving = |list: &str, done: String| {
		(folder != list && !draft).then(|| Planned::new(MailAction::Move(list.to_string()), done))
	};
	let count = row.message_count.max(1);
	match intent {
		Intent::Archive if sent => None,
		Intent::Archive => moving(Folder::Archived.raw(), "Archived".into()),
		// The web's draft deletion (`runDraftListAction`): asked, then gone with its attachments.
		Intent::Delete if draft => Some(Planned {
			action: MailAction::DeleteForever,
			done: if count == 1 { "Draft deleted".into() } else { format!("{count} drafts deleted") },
			confirm: Some(Confirm {
				title: if count == 1 { "Delete this draft?".into() } else { format!("Delete {count} drafts?") },
				text: "Deleted drafts and their attachments are removed at once. This can't be undone.".into(),
				label: "Delete".into(),
			}),
		}),
		Intent::Delete => moving(Folder::Trash.raw(), "Moved to Trash".into()),
		// The web's Delete forever (`getPermanentDeleteConfirmText`), in Trash and Spam only.
		Intent::DeleteForever if folder == Folder::Trash.raw() || folder == Folder::Spam.raw() => Some(Planned {
			action: MailAction::DeleteForever,
			done: "Deleted forever".into(),
			confirm: Some(Confirm {
				title: "Delete forever?".into(),
				text: if count == 1 {
					"Permanently delete this message? This cannot be undone.".into()
				} else {
					format!("Permanently delete these {count} messages? This cannot be undone.")
				},
				label: "Delete forever".into(),
			}),
		}),
		Intent::DeleteForever => None,
		// Only mail that came in (`direction === "inbound"` on the web): Sent and Drafts hold what went out. JMAP does
		// not say which way a message went, so sent mail filed in a folder of its own cannot be told apart.
		Intent::MoveToSpam if outgoing(folder) => None,
		Intent::MoveToSpam => moving(Folder::Spam.raw(), "Moved to Spam".into()),
		Intent::ToggleStar if row.starred => Some(Planned::new(MailAction::Star(false), "Star removed")),
		Intent::ToggleStar => Some(Planned::new(MailAction::Star(true), "Starred")),
		Intent::MarkRead => (row.unread_count > 0).then(|| Planned::new(MailAction::Read(true), "Marked as read")),
		Intent::MarkUnread if outgoing(folder) => None,
		Intent::MarkUnread => {
			(row.unread_count == 0).then(|| Planned::new(MailAction::Read(false), "Marked as unread"))
		}
		Intent::ToInbox if sent => None,
		Intent::ToInbox => moving(Folder::Inbox.raw(), "Moved to Inbox".into()),
		Intent::ToFolder(list, name) => moving(list, format!("Moved to {name}")),
	}
}

/// Which triage actions apply to a conversation, for the keys, the Message menu and the palette: none for a sign-in
/// that may only read mail (`may_change` false: no `mail:organize`, or a read-only session), where the server would
/// refuse every one.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Allowed {
	pub archive: bool,
	pub delete: bool,
	pub delete_forever: bool,
	pub spam: bool,
	pub star: bool,
	pub read: bool,
	pub unread: bool,
	pub inbox: bool,
	pub move_to: bool,
}

pub fn allowed(row: &crate::models::ConversationRow, own: &[crate::models::OwnFolder], may_change: bool) -> Allowed {
	if !may_change {
		return Allowed::default();
	}
	let does = |intent: Intent| plan(&intent, row).is_some();
	Allowed {
		archive: does(Intent::Archive),
		delete: does(Intent::Delete),
		delete_forever: does(Intent::DeleteForever),
		spam: does(Intent::MoveToSpam),
		star: does(Intent::ToggleStar),
		read: does(Intent::MarkRead),
		unread: does(Intent::MarkUnread),
		inbox: does(Intent::ToInbox),
		move_to: !move_choices(row, own).is_empty(),
	}
}

/// Whether an action takes its conversation out of the list on screen (a folder's, or Starred): the view takes the
/// row out at once, before the store says so.
pub fn leaves(list: &crate::models::ListKind, action: &MailAction) -> bool {
	use crate::models::ListKind;
	match (list, action) {
		(_, MailAction::DeleteForever) => true,
		(ListKind::Starred, MailAction::Move(to)) => to == Folder::Spam.raw() || to == Folder::Trash.raw(),
		(ListKind::Starred, MailAction::Star(false)) => true,
		(_, MailAction::Move(_)) => true,
		_ => false,
	}
}

/// Whether an action takes a row out of a search's results: one searching Spam or Trash (`folder`) lists only that
/// folder, and any other search every folder but those two.
pub fn leaves_search(folder: Option<&str>, action: &MailAction) -> bool {
	match (folder, action) {
		(_, MailAction::DeleteForever) => true,
		(Some(folder), MailAction::Move(to)) => to != folder,
		(None, MailAction::Move(to)) => to == Folder::Spam.raw() || to == Folder::Trash.raw(),
		_ => false,
	}
}

/// Whether a list shows a conversation (as [`crate::store::Store::conversation_ids`] chooses them).
pub fn lists(scope: &crate::models::ListScope, row: &crate::models::ConversationRow) -> bool {
	use crate::models::ListKind;
	scope.mailbox_key.is_none_or(|key| key == row.mailbox_key)
		&& match &scope.list {
			ListKind::Folder(folder) => row.folder == folder.raw(),
			ListKind::Own(list) => row.folder == list.as_str(),
			ListKind::Starred => row.starred && row.folder != Folder::Spam.raw() && row.folder != Folder::Trash.raw(),
		}
}

/// Whether two rows are the same conversation: its key alone may have been given to another since.
pub fn same_conversation(a: &crate::models::ConversationRow, b: &crate::models::ConversationRow) -> bool {
	a.key == b.key && a.mailbox_key == b.mailbox_key && a.thread_id == b.thread_id && a.folder == b.folder
}

/// Where "Move to…" offers to move a conversation, with each place's name: the Inbox and Archive (not for sent mail,
/// which only goes to a folder), then its mailbox's own folders; never where it is, and nothing for a draft.
pub fn move_choices(row: &crate::models::ConversationRow, own: &[crate::models::OwnFolder]) -> Vec<(Intent, String)> {
	let mut choices = Vec::new();
	let mut offer = |intent: Intent, name: &str| {
		if plan(&intent, row).is_some() {
			choices.push((intent, name.to_string()));
		}
	};
	offer(Intent::ToInbox, "Inbox");
	offer(Intent::Archive, "Archive");
	for folder in own.iter().filter(|folder| folder.mailbox_key == row.mailbox_key) {
		offer(Intent::ToFolder(folder.list.clone(), folder.name.clone()), &folder.name);
	}
	choices
}

/// A conversation row as an action leaves it, before the engine has made it (what the list shows meanwhile):
/// read, unread, starred or in its new list. Whether it changed.
pub fn shown(action: &MailAction, row: &mut crate::models::ConversationRow) -> bool {
	match action {
		MailAction::Read(true) if row.unread_count > 0 => row.unread_count = 0,
		MailAction::Read(false) if row.unread_count == 0 && !outgoing(&row.folder) => {
			row.unread_count = row.message_count.max(1)
		}
		MailAction::Star(star) if row.starred != *star => row.starred = *star,
		MailAction::Move(list) if row.folder != *list && row.folder != Folder::Drafts.raw() => {
			row.folder = list.clone()
		}
		_ => return false,
	}
	true
}

/// The lists a deletion for good acts in: Trash and Drafts, which the server's destroy deletes, and Spam, which it
/// only moves to Trash (`src/lib/jmap/email-destroy.ts`), so from Spam the engine moves to Trash first.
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

/// A move worked out for the messages it touches ([`Store::plan_moves`]).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Moves {
	/// Per message moved: its JMAP id, the folder (JMAP id) it was in and the one it goes to.
	pub changes: Vec<(String, serde_json::Value, serde_json::Value)>,
	/// Per message moved: its key and the list it goes to.
	pub moves: Vec<(i64, String)>,
	/// Drafts were left where they are (they are never moved).
	pub drafts: bool,
	/// Messages whose mailbox has no such list were left (an own folder of another mailbox).
	pub elsewhere: bool,
}

/// One row as it was: its table, column names and values.
type HeldRow = (&'static str, Vec<String>, Vec<SqlValue>);

/// Rows taken out of the store (a deletion for good), to put back while the deletion has not gone out yet.
#[derive(Clone, Debug, Default)]
pub struct Snapshot {
	/// Per message: its Kite mailbox's id (a mailbox key may be given to another mailbox later), and its row, its
	/// body's and its attachments', each `(table, columns, values)`, the message first.
	rows: Vec<(String, Vec<HeldRow>)>,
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
			.filter(|(_, message)| {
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

/// Adds `ids` to the note of messages whose local change the outbox may not hold yet ([`crate::sync::UNQUEUED`]).
fn note_in(transaction: &Transaction<'_>, ids: &[String]) -> Result<()> {
	if ids.is_empty() {
		return Ok(());
	}
	let held: Option<String> = transaction
		.query_row("SELECT value FROM sync_state WHERE name = ?1", params![crate::sync::UNQUEUED], |row| row.get(0))
		.optional()?;
	let mut noted: Vec<String> = held.and_then(|value| serde_json::from_str(&value).ok()).unwrap_or_default();
	for id in ids {
		if !noted.contains(id) {
			noted.push(id.clone());
		}
	}
	transaction.execute(
		"INSERT INTO sync_state (name, value) VALUES (?1, ?2) ON CONFLICT (name) DO UPDATE SET value = excluded.value",
		params![crate::sync::UNQUEUED, serde_json::to_string(&noted).unwrap_or_else(|_| "[]".into())],
	)?;
	Ok(())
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
/// again) by `deltas` per (Kite mailbox, list); system folders count from the conversation rows. The Dock badge's
/// number ([`crate::sync::BADGE_UNREAD`], the server's until it is read again) moves by the Inboxes' part.
fn adjust_unread(transaction: &Transaction<'_>, deltas: &HashMap<(i64, String), i64>) -> Result<()> {
	let mut update = transaction
		.prepare_cached("UPDATE folder SET unread = max(unread + ?3, 0) WHERE mailbox_key = ?1 AND list = ?2")?;
	for ((mailbox_key, list), delta) in deltas {
		if *delta != 0 {
			update.execute(params![mailbox_key, list, delta])?;
		}
	}
	let inbox: i64 = deltas.iter().filter(|((_, list), _)| list == Folder::Inbox.raw()).map(|(_, delta)| delta).sum();
	if inbox != 0 {
		transaction.execute(
			"UPDATE sync_state SET value = CAST(max(CAST(value AS INTEGER) + ?2, 0) AS TEXT) WHERE name = ?1",
			params![crate::sync::BADGE_UNREAD, inbox],
		)?;
	}
	Ok(())
}

impl Store {
	/// The Dock badge's number: the unread mail of the Inboxes as the web counts it, read from the server after each
	/// sync of mail ([`crate::sync::BADGE_UNREAD`]) and moved by what is done here meanwhile. Before the first read
	/// (offline, the demo), the Inboxes' JMAP counts as the last sync left them.
	pub fn badge_unread(&self) -> Result<i64> {
		if let Some(unread) = self.sync_value(crate::sync::BADGE_UNREAD)?.and_then(|value| value.parse().ok()) {
			return Ok(unread);
		}
		self.conn.query_row("SELECT coalesce(sum(unread), 0) FROM folder WHERE role = 'inbox'", [], |row| row.get(0))
	}

	/// Notes messages whose change goes to the outbox before the cache takes it ([`crate::sync::UNQUEUED`]).
	pub fn note_unqueued(&self, ids: &[String]) -> Result<()> {
		let transaction = self.conn.unchecked_transaction()?;
		note_in(&transaction, ids)?;
		transaction.commit()
	}

	/// Takes `ids` out of the note of unqueued changes (their change is in the outbox now); others noted stay. The
	/// note goes once it is empty.
	pub fn clear_unqueued(&self, ids: &[String]) -> Result<()> {
		if ids.is_empty() {
			return Ok(());
		}
		let transaction = self.conn.unchecked_transaction()?;
		let held: Option<String> = transaction
			.query_row("SELECT value FROM sync_state WHERE name = ?1", params![crate::sync::UNQUEUED], |row| row.get(0))
			.optional()?;
		let Some(held) = held else { return Ok(()) };
		let mut noted: Vec<String> = serde_json::from_str(&held).unwrap_or_default();
		noted.retain(|id| !ids.contains(id));
		if noted.is_empty() {
			transaction.execute("DELETE FROM sync_state WHERE name = ?1", params![crate::sync::UNQUEUED])?;
		} else {
			transaction.execute(
				"UPDATE sync_state SET value = ?2 WHERE name = ?1",
				params![crate::sync::UNQUEUED, serde_json::to_string(&noted).unwrap_or_else(|_| "[]".into())],
			)?;
		}
		transaction.commit()
	}

	/// The messages noted by [`Store::note_unqueued`] and the local writes, if any.
	pub fn unqueued(&self) -> Result<Vec<String>> {
		Ok(self
			.sync_value(crate::sync::UNQUEUED)?
			.and_then(|value| serde_json::from_str(&value).ok())
			.unwrap_or_default())
	}

	/// The conversation row a message is in now, by its JMAP id.
	pub fn conversation_of_message(&self, id: &str) -> Result<Option<i64>> {
		self.conn
			.prepare_cached(
				"SELECT c.key FROM message m JOIN conversation c
				 ON c.mailbox_key = m.mailbox_key AND c.thread_id = m.thread_id AND c.folder = m.folder WHERE m.id = ?1",
			)?
			.query_row(params![id], |row| row.get(0))
			.optional()
	}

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

	/// Which of `touched` a move to `list` moves, from which folder to which: not what is there already, not drafts,
	/// not what has no such list in its mailbox.
	pub fn plan_moves(&self, touched: &[Touched], list: &str) -> Result<Moves> {
		let mut planned = Moves::default();
		for message in touched {
			if message.folder == list {
				continue;
			}
			if message.folder == Folder::Drafts.raw() {
				planned.drafts = true;
				continue;
			}
			let (Some(to), Some(from)) =
				(self.folder_id(message.mailbox_key, list)?, self.folder_id(message.mailbox_key, &message.folder)?)
			else {
				planned.elsewhere = true;
				continue;
			};
			planned.changes.push((message.id.clone(), serde_json::json!(from), serde_json::json!(to)));
			planned.moves.push((message.key, list.to_string()));
		}
		Ok(planned)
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
	/// conversations and the rail's counts follow in the same transaction, and so does the note of the messages whose
	/// change the outbox does not hold yet (`note`, [`crate::sync::UNQUEUED`]; none when empty).
	pub fn set_flags_local(&self, changes: &[(i64, Option<bool>, Option<bool>)], note: &[String]) -> Result<()> {
		let transaction = self.conn.unchecked_transaction()?;
		note_in(&transaction, note)?;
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
	/// they leave and the one they join), the rail's counts and the `note` (as for [`Store::set_flags_local`]) follow
	/// in the same transaction.
	pub fn move_local(&self, moves: &[(i64, String)], note: &[String]) -> Result<()> {
		let transaction = self.conn.unchecked_transaction()?;
		note_in(&transaction, note)?;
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
	/// ([`Store::restore_local`]) while the deletion has not gone out. The `note` is written in the same transaction
	/// (as for [`Store::set_flags_local`]).
	pub fn remove_local(&self, keys: &[i64], note: &[String]) -> Result<Snapshot> {
		let transaction = self.conn.unchecked_transaction()?;
		note_in(&transaction, note)?;
		let mut snapshot = Snapshot::default();
		let mut threads = HashSet::new();
		let mut deltas: HashMap<(i64, String), i64> = HashMap::new();
		for &key in keys {
			let mut message = rows_of(&transaction, "message", "key", key)?;
			if message.is_empty() {
				continue;
			}
			let (mailbox_key, mailbox_id, thread_id, folder, read): (i64, String, String, String, bool) = transaction
				.query_row(
				"SELECT m.mailbox_key, b.id, m.thread_id, m.folder, m.read
					 FROM message m JOIN mailbox b ON b.key = m.mailbox_key WHERE m.key = ?1",
				params![key],
				|row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?)),
			)?;
			message.extend(rows_of(&transaction, "body", "message_key", key)?);
			message.extend(rows_of(&transaction, "attachment", "message_key", key)?);
			snapshot.rows.push((mailbox_id, message));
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

	/// Puts back what [`Store::remove_local`] took (rows whose Kite mailbox is gone meanwhile stay out, also when its
	/// key now names another mailbox). Returns how
	/// many messages came back. A message is known by its JMAP id: one the sync brought back meanwhile stays as the
	/// sync has it. Keys freed by the removal may have been taken since (by a message of the same second, or an
	/// attachment of another message): a message then gets the next free key of its second, and an attachment a new
	/// key, so nothing put back replaces another message's rows.
	pub fn restore_local(&self, snapshot: &Snapshot) -> Result<usize> {
		let transaction = self.conn.unchecked_transaction()?;
		let mut threads = HashSet::new();
		let mut deltas: HashMap<(i64, String), i64> = HashMap::new();
		let mut restored = 0;
		let taken = |sql: &str, value: &SqlValue| -> Result<bool> {
			Ok(transaction.query_row(sql, params![value], |_| Ok(())).optional()?.is_some())
		};
		for (mailbox_id, message) in &snapshot.rows {
			let Some((_, columns, values)) = message.first() else { continue };
			let value =
				|name: &str| columns.iter().position(|column| column == name).and_then(|index| values.get(index));
			let (Some(SqlValue::Integer(old_key)), Some(SqlValue::Integer(mailbox_key)), Some(id)) =
				(value("key"), value("mailbox_key"), value("id"))
			else {
				continue;
			};
			let mailbox_here: Option<String> = transaction
				.query_row("SELECT id FROM mailbox WHERE key = ?1", params![mailbox_key], |row| row.get(0))
				.optional()?;
			let mailbox_here = mailbox_here.as_ref() == Some(mailbox_id);
			// The sync brought it back meanwhile (its deletion was refused): nothing to put back.
			if !mailbox_here || taken("SELECT 1 FROM message WHERE id = ?1", id)? {
				continue;
			}
			let key: i64 = if taken("SELECT 1 FROM message WHERE key = ?1", &SqlValue::Integer(*old_key))? {
				transaction.query_row(
					&format!("SELECT {}", schema::new_message_key_sql(1)),
					params![old_key],
					|row| row.get(0),
				)?
			} else {
				*old_key
			};
			for (table, columns, values) in message {
				let mut columns = columns.clone();
				let mut values = values.clone();
				for (column, value) in columns.iter().zip(values.iter_mut()) {
					if (*table == "message" && column == "key") || (*table != "message" && column == "message_key") {
						*value = SqlValue::Integer(key);
					}
				}
				if *table == "attachment"
					&& let Some(at) = columns.iter().position(|column| column == "key")
					&& taken("SELECT 1 FROM attachment WHERE key = ?1", &values[at])?
				{
					columns.remove(at);
					values.remove(at);
				}
				let marks = vec!["?"; columns.len()].join(", ");
				let sql = format!("INSERT INTO {table} ({}) VALUES ({marks})", columns.join(", "));
				transaction.execute(&sql, rusqlite::params_from_iter(values.iter()))?;
			}
			index_message(&transaction, key)?;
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
		store.move_local(&moves, &[]).unwrap();
		assert_eq!(inbox(&store).len(), 1, "only t2 is left in the Inbox");
		assert_eq!(list(&store, ListKind::Folder(Folder::Archived)).len(), 1);
		let counts = store.counts().unwrap();
		assert_eq!(counts.unread(None, Folder::Archived), 1);
		assert_eq!(counts.unread(None, Folder::Inbox), 0);

		// Into an own folder: its rail count (the server's) follows until the next sync.
		let before = store.own_folders().unwrap()[0].unread;
		store.move_local(&[(touched[0].key, "m1~f~f1".into())], &[]).unwrap();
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
		store.set_flags_local(&[(touched[0].key, Some(true), Some(true))], &[]).unwrap();
		assert_eq!(store.own_folders().unwrap()[0].unread, folder_before - 1);
		let row = &store.conversations(&[own]).unwrap()[0];
		assert_eq!((row.unread_count, row.starred), (0, true));
		assert_eq!(list(&store, ListKind::Starred), vec![own]);
		store.set_flags_local(&[(touched[0].key, Some(false), None)], &[]).unwrap();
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
				auth_warning: None,
				text_stands_in: false,
			}])
			.unwrap();
		let unread_before = store.own_folders().unwrap()[0].unread;
		let snapshot = store.remove_local(&[key], &[]).unwrap();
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
	fn putting_back_never_files_a_message_in_another_mailbox_given_its_key() {
		let (store, dir) = seeded("triage-restore-mailbox");
		let key: i64 = store.conn.query_row("SELECT key FROM message WHERE id = 'e3'", [], |row| row.get(0)).unwrap();
		let mailbox: i64 =
			store.conn.query_row("SELECT key FROM mailbox WHERE id = 'm1'", [], |row| row.get(0)).unwrap();
		let snapshot = store.remove_local(&[key], &[]).unwrap();
		// m1 goes (its mail with it), and a mailbox added later is given its key.
		store.conn.execute("DELETE FROM mailbox WHERE key = ?1", params![mailbox]).unwrap();
		store
			.conn
			.execute(
				"INSERT INTO mailbox (key, id, address, name, color, position) VALUES (?1, 'm9', 'new@example.com', 'New', 0, 9)",
				params![mailbox],
			)
			.unwrap();
		assert_eq!(store.restore_local(&snapshot).unwrap(), 0);
		let found: i64 =
			store.conn.query_row("SELECT count(*) FROM message WHERE id = 'e3'", [], |row| row.get(0)).unwrap();
		assert_eq!(found, 0, "not put in the mailbox that has the key now");
		let _ = std::fs::remove_dir_all(dir);
	}

	/// Keys freed by a deletion can be taken before its Undo: by a message of the same second (keys follow dates)
	/// and by another message's attachment. Putting back gives the message and its attachment new keys and leaves
	/// the other message's rows alone.
	#[test]
	fn putting_back_never_takes_the_keys_another_message_holds_now() {
		let (store, dir) = seeded("triage-restore-keys");
		let attachment = |blob: &str| crate::jmap::AttachmentInfo {
			blob_id: blob.into(),
			name: format!("{blob}.pdf"),
			content_type: "application/pdf".into(),
			size: 10,
			cid: None,
			inline: false,
		};
		let body = |id: &str, blob: &str| crate::jmap::EmailBody {
			id: id.into(),
			html: None,
			text: Some(format!("body of {id}")),
			attachments: vec![attachment(blob)],
			auth_warning: None,
			text_stands_in: false,
		};
		store.apply_bodies(&[body("e4", "blob-a")]).unwrap();
		let a_key = store.message_state("e4").unwrap().unwrap().key;
		let snapshot = store.remove_local(&[a_key], &[]).unwrap();
		// B arrives in the same second, and its attachment is stored, while A's deletion waits.
		let targets = store.targets().unwrap();
		store.apply_summaries(&[email("e5", "t5", "m1~f~f1", 400, false)], &targets, &PendingMail::default()).unwrap();
		store.apply_bodies(&[body("e5", "blob-b")]).unwrap();
		let b_key = store.message_state("e5").unwrap().unwrap().key;
		assert_eq!(b_key, a_key, "B took the key A freed");
		let blobs = |key: i64| -> Vec<String> {
			let mut statement = store.conn.prepare("SELECT blob_id FROM attachment WHERE message_key = ?1").unwrap();
			statement.query_map(params![key], |row| row.get(0)).unwrap().map(|blob| blob.unwrap()).collect()
		};
		assert_eq!(blobs(b_key), ["blob-b"]);

		assert_eq!(store.restore_local(&snapshot).unwrap(), 1);
		let restored = store.message_state("e4").unwrap().expect("A is back");
		assert_ne!(restored.key, b_key, "under a key of its own");
		assert_eq!(store.message_state("e5").unwrap().unwrap().key, b_key, "B keeps its key");
		assert_eq!(blobs(b_key), ["blob-b"], "and its attachment");
		assert_eq!(blobs(restored.key), ["blob-a"]);
		assert_eq!(list(&store, ListKind::Own("m1~f~f1".into())).len(), 2);
		assert_eq!(store.search("body", None, 10).unwrap().len(), 2, "both searchable");
		let _ = std::fs::remove_dir_all(dir);
	}

	fn row(folder: &str, unread: i64, starred: bool) -> crate::models::ConversationRow {
		crate::models::ConversationRow {
			key: 1,
			mailbox_key: 1,
			thread_id: "t".into(),
			folder: folder.into(),
			subject: String::new(),
			sender: String::new(),
			snippet: String::new(),
			latest_at: 0,
			message_count: 1,
			unread_count: unread,
			starred,
			has_attachment: false,
		}
	}

	#[test]
	fn each_key_does_what_the_web_does_where_it_applies() {
		let inbox = row("received", 1, false);
		let action =
			|intent: Intent, row: &crate::models::ConversationRow| plan(&intent, row).map(|planned| planned.action);
		assert_eq!(action(Intent::Archive, &inbox), Some(MailAction::move_to(Folder::Archived)));
		assert_eq!(action(Intent::Archive, &row("archived", 0, false)), None, "already archived");
		assert_eq!(action(Intent::Archive, &row("sent", 0, false)), None);
		// `#` moves to Trash, from Spam too, does nothing in Trash, and never deletes anything but a draft for good.
		assert_eq!(action(Intent::Delete, &inbox), Some(MailAction::move_to(Folder::Trash)));
		assert_eq!(action(Intent::Delete, &row("spam", 0, false)), Some(MailAction::move_to(Folder::Trash)));
		assert_eq!(action(Intent::Delete, &row("trash", 0, false)), None);
		assert_eq!(action(Intent::Delete, &row("draft", 0, false)), Some(MailAction::DeleteForever));
		// Delete Forever only in Trash and Spam.
		for folder in ["trash", "spam"] {
			assert_eq!(action(Intent::DeleteForever, &row(folder, 0, false)), Some(MailAction::DeleteForever));
		}
		for folder in ["received", "archived", "sent", "draft", "m1~f~f1"] {
			assert_eq!(action(Intent::DeleteForever, &row(folder, 0, false)), None, "{folder}");
		}
		// `!` moves mail that came in to Spam; nothing in Spam, nothing for what went out.
		assert_eq!(action(Intent::MoveToSpam, &inbox), Some(MailAction::move_to(Folder::Spam)));
		assert_eq!(action(Intent::MoveToSpam, &row("m1~f~f1", 0, false)), Some(MailAction::move_to(Folder::Spam)));
		for folder in ["spam", "sent", "draft"] {
			assert_eq!(action(Intent::MoveToSpam, &row(folder, 0, false)), None, "{folder}");
		}
		assert_eq!(plan(&Intent::MoveToSpam, &inbox).unwrap().done, "Moved to Spam");
		assert_eq!(action(Intent::ToggleStar, &inbox), Some(MailAction::Star(true)));
		assert_eq!(action(Intent::ToggleStar, &row("received", 0, true)), Some(MailAction::Star(false)));
		assert_eq!(action(Intent::MarkRead, &inbox), Some(MailAction::Read(true)));
		assert_eq!(action(Intent::MarkRead, &row("received", 0, false)), None);
		assert_eq!(action(Intent::MarkUnread, &row("received", 0, false)), Some(MailAction::Read(false)));
		assert_eq!(action(Intent::MarkUnread, &row("sent", 0, false)), None, "sent mail is always read");
		assert_eq!(action(Intent::ToInbox, &row("trash", 0, false)), Some(MailAction::move_to(Folder::Inbox)));
		assert_eq!(action(Intent::ToInbox, &row("spam", 0, false)), Some(MailAction::move_to(Folder::Inbox)));
		assert_eq!(action(Intent::ToInbox, &inbox), None);
		let filed = plan(&Intent::ToFolder("m~f~1".into(), "Receipts".into()), &inbox).unwrap();
		assert_eq!((filed.action, filed.done.as_str()), (MailAction::Move("m~f~1".into()), "Moved to Receipts"));

		use crate::models::ListKind;
		let inbox_list = ListKind::Folder(Folder::Inbox);
		assert!(leaves(&inbox_list, &MailAction::move_to(Folder::Archived)));
		assert!(!leaves(&inbox_list, &MailAction::Read(true)) && !leaves(&inbox_list, &MailAction::Star(false)));
		assert!(!leaves(&ListKind::Starred, &MailAction::move_to(Folder::Archived)), "still starred");
		assert!(leaves(&ListKind::Starred, &MailAction::move_to(Folder::Trash)));
		assert!(leaves(&ListKind::Starred, &MailAction::DeleteForever));
		assert!(leaves(&ListKind::Starred, &MailAction::Star(false)), "no longer starred");
		assert!(!leaves(&inbox_list, &MailAction::Star(false)));
	}

	#[test]
	fn a_row_leaves_a_list_or_a_search_only_when_it_no_longer_belongs_there() {
		use crate::models::{ListKind, ListScope};
		let trash = Some(Folder::Trash.raw());
		assert!(leaves_search(trash, &MailAction::move_to(Folder::Inbox)), "a search of Trash lists only Trash");
		assert!(!leaves_search(None, &MailAction::move_to(Folder::Archived)), "still found in Archive");
		assert!(leaves_search(None, &MailAction::move_to(Folder::Spam)));
		assert!(!leaves_search(None, &MailAction::Star(true)));
		assert!(leaves_search(None, &MailAction::DeleteForever));

		let scope = |list: ListKind, mailbox_key: Option<i64>| ListScope { list, mailbox_key };
		let starred_trash = row("trash", 0, true);
		assert!(lists(&scope(ListKind::Folder(Folder::Trash), None), &starred_trash));
		assert!(!lists(&scope(ListKind::Folder(Folder::Inbox), None), &starred_trash), "Undo in Inbox of a Trash row");
		assert!(!lists(&scope(ListKind::Starred, None), &starred_trash));
		assert!(lists(&scope(ListKind::Starred, Some(1)), &row("received", 0, true)));
		assert!(!lists(&scope(ListKind::Folder(Folder::Trash), Some(2)), &starred_trash), "another mailbox");

		let a = row("received", 0, false);
		let reused = crate::models::ConversationRow { thread_id: "other".into(), ..a.clone() };
		assert!(same_conversation(&a, &a.clone()));
		assert!(!same_conversation(&a, &reused), "the same key given to another conversation");
	}

	#[test]
	fn what_cannot_be_taken_back_on_the_web_is_asked_first_in_its_words() {
		let ask = |intent: Intent, row: &crate::models::ConversationRow| plan(&intent, row).and_then(|p| p.confirm);
		let forever = ask(Intent::DeleteForever, &row("trash", 0, false)).expect("asked");
		assert_eq!(forever.title, "Delete forever?");
		assert_eq!(forever.text, "Permanently delete this message? This cannot be undone.");
		assert_eq!(forever.label, "Delete forever");
		let mut three = row("spam", 0, false);
		three.message_count = 3;
		assert_eq!(
			ask(Intent::DeleteForever, &three).unwrap().text,
			"Permanently delete these 3 messages? This cannot be undone."
		);
		let draft = ask(Intent::Delete, &row("draft", 0, false)).expect("a draft is asked about");
		assert_eq!(draft.title, "Delete this draft?");
		assert_eq!(draft.text, "Deleted drafts and their attachments are removed at once. This can't be undone.");
		assert_eq!(draft.label, "Delete");
		// Moves and flags are taken back with Undo, so nothing is asked.
		for intent in [Intent::Delete, Intent::Archive, Intent::MoveToSpam, Intent::ToggleStar, Intent::MarkRead] {
			assert_eq!(ask(intent.clone(), &row("received", 1, false)), None, "{intent:?}");
		}
	}

	#[test]
	fn a_sign_in_that_may_only_read_is_allowed_no_action() {
		let inbox = row("received", 1, false);
		let can = allowed(&inbox, &[], true);
		assert!(can.archive && can.delete && can.spam && can.star && can.read && can.move_to);
		assert!(!can.delete_forever && !can.unread && !can.inbox);
		assert_eq!(allowed(&inbox, &[], false), Allowed::default());
		assert_eq!(allowed(&row("trash", 0, true), &[], false), Allowed::default());
		let trash = allowed(&row("trash", 0, false), &[], true);
		assert!(trash.delete_forever && !trash.delete && trash.inbox);
	}

	#[test]
	fn a_row_shows_what_its_action_gives_it_until_the_engine_has_made_it() {
		let mut unread = row("received", 2, false);
		assert!(shown(&MailAction::Read(true), &mut unread) && unread.unread_count == 0);
		assert!(!shown(&MailAction::Read(true), &mut unread), "already read");
		unread.message_count = 3;
		assert!(shown(&MailAction::Read(false), &mut unread) && unread.unread_count == 3);
		let mut sent = row("sent", 0, false);
		assert!(!shown(&MailAction::Read(false), &mut sent), "sent mail stays read");
		assert!(shown(&MailAction::Star(true), &mut sent) && sent.starred);
		assert!(shown(&MailAction::move_to(Folder::Archived), &mut unread) && unread.folder == "archived");
		let mut draft = row("draft", 0, false);
		assert!(!shown(&MailAction::move_to(Folder::Trash), &mut draft));
		assert!(!shown(&MailAction::DeleteForever, &mut draft));
	}

	#[test]
	fn move_to_offers_the_inbox_archive_and_the_mailboxs_own_folders() {
		let own = |key: i64, mailbox_key: i64, list: &str, name: &str| crate::models::OwnFolder {
			key,
			mailbox_key,
			list: list.into(),
			name: name.into(),
			unread: 0,
		};
		let folders = [own(1, 1, "1~f~a", "Receipts"), own(2, 2, "2~f~b", "Elsewhere"), own(3, 1, "1~f~c", "Travel")];
		let names = |row: &crate::models::ConversationRow| -> Vec<String> {
			move_choices(row, &folders).into_iter().map(|(_, name)| name).collect()
		};
		assert_eq!(names(&row("received", 0, false)), ["Archive", "Receipts", "Travel"]);
		assert_eq!(names(&row("archived", 0, false)), ["Inbox", "Receipts", "Travel"]);
		assert_eq!(names(&row("1~f~a", 0, false)), ["Inbox", "Archive", "Travel"]);
		assert_eq!(names(&row("sent", 0, false)), ["Receipts", "Travel"]);
		assert!(names(&row("draft", 0, false)).is_empty());
	}

	#[test]
	fn where_delete_is_for_good() {
		assert!(deletes_for_good("trash") && deletes_for_good("spam") && deletes_for_good("draft"));
		assert!(!deletes_for_good("received") && !deletes_for_good("archived") && !deletes_for_good("m1~f~f1"));
		assert_eq!(MailAction::move_to(Folder::Inbox), MailAction::Move("received".into()));
		assert!(MailAction::Read(true).whole_thread() && !MailAction::DeleteForever.whole_thread());
	}
}
