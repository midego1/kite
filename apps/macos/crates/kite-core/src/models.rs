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

/// Kite's system folders. `raw()` values are Kite's `messages.status` values, which `message.folder` holds for mail
/// in a system folder.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Folder {
	Inbox,
	Drafts,
	Sent,
	Archived,
	Spam,
	Trash,
}

impl Folder {
	pub const ALL: [Folder; 6] =
		[Folder::Inbox, Folder::Drafts, Folder::Sent, Folder::Archived, Folder::Spam, Folder::Trash];

	pub fn raw(self) -> &'static str {
		match self {
			Folder::Inbox => "received",
			Folder::Drafts => "draft",
			Folder::Sent => "sent",
			Folder::Archived => "archived",
			Folder::Spam => "spam",
			Folder::Trash => "trash",
		}
	}

	pub fn from_raw(raw: &str) -> Option<Folder> {
		Folder::ALL.into_iter().find(|folder| folder.raw() == raw)
	}

	/// The folder of a JMAP Mailbox role (RFC 8621 §2: `inbox`, `drafts`, `sent`, `archive`, `junk`, `trash`).
	pub fn from_role(role: &str) -> Option<Folder> {
		match role {
			"inbox" => Some(Folder::Inbox),
			"drafts" => Some(Folder::Drafts),
			"sent" => Some(Folder::Sent),
			"archive" => Some(Folder::Archived),
			"junk" => Some(Folder::Spam),
			"trash" => Some(Folder::Trash),
			_ => None,
		}
	}

	/// The JMAP role of the folder (RFC 8621), which Kite's Mailbox ids end with (`<mailbox>~inbox`).
	pub fn role(self) -> &'static str {
		match self {
			Folder::Inbox => "inbox",
			Folder::Drafts => "drafts",
			Folder::Sent => "sent",
			Folder::Archived => "archive",
			Folder::Spam => "junk",
			Folder::Trash => "trash",
		}
	}

	pub fn title(self) -> &'static str {
		match self {
			Folder::Inbox => "Inbox",
			Folder::Drafts => "Drafts",
			Folder::Sent => "Sent",
			Folder::Archived => "Archive",
			Folder::Spam => "Spam",
			Folder::Trash => "Trash",
		}
	}

	/// Mail in this folder was written here, so its row shows the recipient and it is never unread.
	pub fn is_outgoing(self) -> bool {
		matches!(self, Folder::Sent | Folder::Drafts)
	}
}

/// What a list shows: a system folder, Starred (starred conversations in every folder but Spam and Trash), or one of a
/// mailbox's own folders (by its `folder.list`, the JMAP id).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum ListKind {
	Folder(Folder),
	Starred,
	Own(String),
}

impl ListKind {
	pub const INBOX: ListKind = ListKind::Folder(Folder::Inbox);
}

/// A mailbox's own folder, for the rail.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OwnFolder {
	pub key: i64,
	pub mailbox_key: i64,
	/// `folder.list`: the JMAP id, what its mail's `folder` holds.
	pub list: String,
	pub name: String,
	/// The server's unread count.
	pub unread: i64,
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
/// `body_fetched` is false while the sync engine has not fetched the body yet (`text` is then the preview); a body
/// Kite could not give (too large) counts as fetched, and keeps the preview.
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
	pub body_fetched: bool,
	/// Kite could not hand the body over yet; it is asked for again.
	pub body_later: bool,
	/// What Kite says of the sender (`kite:authWarning`), kept with the body; None for a clean message.
	pub sender_warning: Option<crate::sender_warning::SenderWarning>,
}

/// Which conversations a list shows. `mailbox_key: None` means every mailbox ("All mailboxes"); an own folder
/// belongs to one mailbox, so its scope ignores the filter.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct ListScope {
	pub list: ListKind,
	pub mailbox_key: Option<i64>,
}

impl ListScope {
	pub fn folder(folder: Folder, mailbox_key: Option<i64>) -> ListScope {
		ListScope { list: ListKind::Folder(folder), mailbox_key }
	}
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
