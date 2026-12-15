//! The shapes the list, the reader and the rail use. Same fields as the Swift spike's `Models.swift`.

/// A Kite mailbox: one address, the unit the rail filters by and the lanes split by.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MailboxInfo {
	/// The local key (`mailbox.key`), what scopes and counts use.
	pub key: i64,
	/// Kite's id for the mailbox.
	pub id: String,
	pub address: String,
	pub name: String,
	/// Index into the swatch palette (0 sepia, 1 teal, 2 violet), the glass design's three mailbox colours.
	pub color: i64,
}

/// The folders the spike seeds. `raw()` values are Kite's `messages.status` values.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Folder {
	Inbox,
	Archived,
	Sent,
	Spam,
	Trash,
}

impl Folder {
	pub const ALL: [Folder; 5] = [Folder::Inbox, Folder::Archived, Folder::Sent, Folder::Spam, Folder::Trash];

	pub fn raw(self) -> &'static str {
		match self {
			Folder::Inbox => "received",
			Folder::Archived => "archived",
			Folder::Sent => "sent",
			Folder::Spam => "spam",
			Folder::Trash => "trash",
		}
	}

	pub fn from_raw(raw: &str) -> Option<Folder> {
		Folder::ALL.into_iter().find(|folder| folder.raw() == raw)
	}

	pub fn title(self) -> &'static str {
		match self {
			Folder::Inbox => "Inbox",
			Folder::Archived => "Archive",
			Folder::Sent => "Sent",
			Folder::Spam => "Spam",
			Folder::Trash => "Trash",
		}
	}
}

/// One row of the conversation list: a thread in one mailbox as one folder lists it, materialised so the list is one
/// indexed read.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConversationRow {
	/// The local key (`conversation.key`): the list's row identity and what opens the thread.
	pub key: i64,
	pub mailbox_key: i64,
	/// Kite's thread id.
	pub thread_id: String,
	pub folder: String,
	pub subject: String,
	pub sender: String,
	pub snippet: String,
	/// Unix seconds of the newest message.
	pub latest_at: i64,
	pub message_count: i64,
	pub unread_count: i64,
	pub starred: bool,
	pub has_attachment: bool,
}

/// One message of an open thread, with its stored body (sanitized HTML as Kite stores it, or plain text).
#[derive(Clone, Debug)]
pub struct MessageDetail {
	/// The local key (`message.key`).
	pub key: i64,
	/// Kite's id for the message.
	pub id: String,
	pub thread_id: String,
	pub mailbox_key: i64,
	pub from_name: String,
	pub from_addr: String,
	pub to_addr: String,
	pub subject: String,
	pub received_at: i64,
	pub read: bool,
	pub html: Option<String>,
	pub text: String,
}

/// Which conversations a list shows. `mailbox_key: None` means every mailbox ("All mailboxes").
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct ListScope {
	pub folder: Folder,
	pub mailbox_key: Option<i64>,
}

/// Unread and total conversation counts per (mailbox key or all, folder), for the rail and the lane heads.
#[derive(Clone, Debug, Default)]
pub struct FolderCounts {
	pub unread: std::collections::HashMap<(Option<i64>, Folder), i64>,
	pub total: std::collections::HashMap<(Option<i64>, Folder), i64>,
}

impl FolderCounts {
	pub fn unread(&self, mailbox_key: Option<i64>, folder: Folder) -> i64 {
		self.unread.get(&(mailbox_key, folder)).copied().unwrap_or(0)
	}

	pub fn total(&self, mailbox_key: Option<i64>, folder: Folder) -> i64 {
		self.total.get(&(mailbox_key, folder)).copied().unwrap_or(0)
	}
}
