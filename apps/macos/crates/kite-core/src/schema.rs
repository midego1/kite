//! The local schema and its migrations. Migration 1 holds what a list, a reader and search need of Kite's messages;
//! later phases add the sync tables (`account`, `sync_state`, ...) as new migrations, never by editing one that has
//! shipped. (Migration 1 has not shipped yet: until the first distributed build it is still rewritten in place.)
//!
//! Ids: every row the server knows carries the server's id as TEXT (`id`, `thread_id`: Kite's JMAP ids and thread
//! ids are strings) and a local `key`, an INTEGER PRIMARY KEY the app uses for list pages, foreign keys and the
//! full-text index's rowid. Keys never leave the device. A message's key follows the second it was received
//! ([`first_message_key`]), so the full-text index, whose rowid it is, lists matches newest first by date whatever
//! order the sync stored them in.
//!
//! Conversations are keyed as the web keys them, by thread and mailbox (`conversationKey`), and one row is the thread
//! as one folder lists it: a thread with mail in Inbox and Sent has a row in each, as the web's `group=thread` lists
//! do. `message.folder` holds Kite's `messages.status` values.
//!
//! A database records how far it is in SQLite's `user_version`: migration `n` (1-based) has run when
//! `user_version >= n`. The store is a cache of the server, so a database the app cannot migrate (one from a newer
//! build) is thrown away and synced again rather than repaired (PLAN.md, section 2.2).

/// Every migration, in order. Append only once shipped: a shipped migration never changes.
pub const MIGRATIONS: &[&str] = &[V1, V2, V3, V4, V5, V6, V7, V8, V9];

/// The `user_version` of a database with every migration applied.
pub fn latest_version() -> i64 {
	MIGRATIONS.len() as i64
}

const V1: &str = "
CREATE TABLE mailbox (
  key INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  address TEXT NOT NULL,
  name TEXT NOT NULL,
  color INTEGER NOT NULL,
  position INTEGER NOT NULL
);
CREATE TABLE message (
  key INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  mailbox_key INTEGER NOT NULL REFERENCES mailbox(key) ON DELETE CASCADE,
  thread_id TEXT NOT NULL,
  folder TEXT NOT NULL,
  direction TEXT NOT NULL,
  from_name TEXT NOT NULL,
  from_addr TEXT NOT NULL,
  to_addr TEXT NOT NULL,
  subject TEXT NOT NULL,
  snippet TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  read INTEGER NOT NULL,
  starred INTEGER NOT NULL,
  has_attachment INTEGER NOT NULL
);
CREATE INDEX message_thread_idx ON message(mailbox_key, thread_id, received_at);
CREATE TABLE body (
  message_key INTEGER PRIMARY KEY REFERENCES message(key) ON DELETE CASCADE,
  html TEXT,
  text TEXT NOT NULL
);
CREATE TABLE conversation (
  key INTEGER PRIMARY KEY,
  mailbox_key INTEGER NOT NULL REFERENCES mailbox(key) ON DELETE CASCADE,
  thread_id TEXT NOT NULL,
  folder TEXT NOT NULL,
  subject TEXT NOT NULL,
  sender TEXT NOT NULL,
  snippet TEXT NOT NULL,
  latest_at INTEGER NOT NULL,
  message_count INTEGER NOT NULL,
  unread_count INTEGER NOT NULL,
  starred INTEGER NOT NULL,
  has_attachment INTEGER NOT NULL,
  UNIQUE (mailbox_key, thread_id, folder)
);
CREATE INDEX conversation_folder_idx ON conversation(folder, latest_at DESC);
CREATE INDEX conversation_mailbox_folder_idx ON conversation(mailbox_key, folder, latest_at DESC);
-- Contentless, so the text is stored once (in message and body); contentless_delete lets a row be deleted or
-- replaced by its rowid alone, which a sync needs. The rowid is message.key.
CREATE VIRTUAL TABLE message_fts USING fts5(
  subject, from_name, from_addr, snippet, body,
  content = '',
  contentless_delete = 1,
  tokenize = 'unicode61 remove_diacritics 2',
  prefix = '2 3'
);
CREATE TRIGGER message_fts_delete AFTER DELETE ON message BEGIN
  DELETE FROM message_fts WHERE rowid = old.key;
END;
";

/// Migration 2: what syncing with a Kite server needs (PLAN.md, sections 2.2 and 2.3).
///
/// - `account`: the server, user and JMAP account this database caches (one row), with the session's capabilities.
/// - `sync_state`: named values: the JMAP states the last sync saw, and the revision string of the fallback.
/// - `folder`: the JMAP Mailboxes below each Kite mailbox: its system folders (`role`) and its own folders. `list` is
///   what `message.folder` and `conversation.folder` hold for mail in it: Kite's status for a system folder
///   (`received`, `sent`, `draft`, `archived`, `spam`, `trash`), the JMAP id for an own folder (`<mailbox>~f~<id>`).
///   `total` and `unread` are the server's counts (what the rail shows, beyond the offline window); `fetched`,
///   `fetched_last` (the id of the oldest message read, where the next page starts) and `complete` track how far
///   the offline window of this list has been filled; `may_set_seen` is the folder's `myRights.maySetSeen`.
/// - `message.counterpart`: who a row shows (the sender, or for mail sent from here the first recipient);
///   `message.body_state`: 0 until the body was fetched, 1 after, 2 when it could not be had, 3 when the server
///   cannot hand it over just now (it becomes 0 again after a while), 4 to 7 when it is here as the plain text of a
///   formatted mail and the whole is asked for again (each step one try further, then 1);
///   `message.size` is the server's size of the message, which body requests are batched by.
/// - `attachment`: metadata of a message's attachments (bytes are fetched when asked for).
/// - A partial index for Starred, and `message_folder_idx` for comparing a list's window with the server's.
const V2: &str = "
CREATE TABLE account (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  server TEXT NOT NULL,
  username TEXT NOT NULL,
  jmap_account_id TEXT NOT NULL,
  api_url TEXT NOT NULL,
  download_url TEXT NOT NULL,
  read_only INTEGER NOT NULL DEFAULT 0,
  capabilities TEXT NOT NULL DEFAULT '[]'
);
CREATE TABLE sync_state (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE folder (
  key INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  mailbox_key INTEGER NOT NULL REFERENCES mailbox(key) ON DELETE CASCADE,
  role TEXT,
  name TEXT NOT NULL,
  list TEXT NOT NULL,
  position INTEGER NOT NULL,
  total INTEGER NOT NULL DEFAULT 0,
  unread INTEGER NOT NULL DEFAULT 0,
  fetched INTEGER NOT NULL DEFAULT 0,
  fetched_last TEXT,
  complete INTEGER NOT NULL DEFAULT 0,
  may_set_seen INTEGER NOT NULL DEFAULT 1,
  UNIQUE (mailbox_key, list)
);
ALTER TABLE message ADD COLUMN counterpart TEXT NOT NULL DEFAULT '';
ALTER TABLE message ADD COLUMN body_state INTEGER NOT NULL DEFAULT 0;
ALTER TABLE message ADD COLUMN size INTEGER NOT NULL DEFAULT 0;
CREATE INDEX message_folder_idx ON message(mailbox_key, folder, received_at);
CREATE INDEX message_body_idx ON message(received_at) WHERE body_state = 0;
CREATE TABLE attachment (
  key INTEGER PRIMARY KEY,
  message_key INTEGER NOT NULL REFERENCES message(key) ON DELETE CASCADE,
  blob_id TEXT NOT NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  size INTEGER NOT NULL,
  cid TEXT,
  inline INTEGER NOT NULL
);
CREATE INDEX attachment_message_idx ON attachment(message_key);
CREATE INDEX conversation_starred_idx ON conversation(latest_at DESC) WHERE starred = 1;
";

/// Phase 2b's search.
///
/// - Message keys follow dates ([`first_message_key`]): until now a message took the next free key, so mail the
///   first sync stored (each list's newest page) had lower keys than the older pages backfill stored after it, and a
///   search cut at its newest matches by key dropped the newest mail. The messages a database already holds are
///   given their date's keys here, with their bodies and attachments, and the full-text index is written again
///   under them (an empty database, the usual case, does nothing of this).
/// - `is:unread` and `is:starred` read only the few messages they name (most mail is read and not starred, so
///   walking every message newest first for them took a whole 30 ms on 100,000).
const V3: &str = "
PRAGMA defer_foreign_keys = ON;
CREATE TEMP TABLE rekey (old INTEGER PRIMARY KEY, new INTEGER NOT NULL);
INSERT INTO temp.rekey (old, new)
  SELECT old, position + max(at - position) OVER (ORDER BY at, old ROWS UNBOUNDED PRECEDING)
  FROM (SELECT key AS old, min(max(received_at, 0), 4611686018427387903) AS at,
          row_number() OVER (ORDER BY min(max(received_at, 0), 4611686018427387903), key) AS position
        FROM message);
UPDATE body SET message_key = -message_key;
UPDATE body SET message_key = (SELECT new FROM temp.rekey WHERE old = -message_key);
UPDATE attachment SET message_key = (SELECT new FROM temp.rekey WHERE old = message_key);
UPDATE message SET key = -key;
UPDATE message SET key = (SELECT new FROM temp.rekey WHERE old = -key);
DROP TABLE temp.rekey;
DELETE FROM sync_state WHERE name LIKE 'reconcile%';
DROP TABLE message_fts;
CREATE VIRTUAL TABLE message_fts USING fts5(
  subject, from_name, from_addr, snippet, body,
  content = '',
  contentless_delete = 1,
  tokenize = 'unicode61 remove_diacritics 2',
  prefix = '2 3'
);
INSERT INTO message_fts (rowid, subject, from_name, from_addr, snippet, body)
  SELECT m.key, m.subject, m.from_name, m.from_addr, m.snippet, coalesce(b.text, '')
  FROM message m LEFT JOIN body b ON b.message_key = m.key;
CREATE INDEX message_unread_idx ON message(key) WHERE read = 0;
CREATE INDEX message_starred_idx ON message(key) WHERE starred = 1;
";

/// Migration 4: each body counts the times it was written (`revision`), and the reader's signature
/// (`Store::thread_signature`) includes it, so a body fetched again with other text of the same length still has
/// the open conversation built again.
const V4: &str = "
ALTER TABLE body ADD COLUMN revision INTEGER NOT NULL DEFAULT 0;
";

/// Migration 5: the Agenda's copy of the calendar (PLAN.md 7.3, `kite_core::calendar::store`).
///
/// - `calendar_event`: Kite's `calendar_events` rows the window holds, as the server sends them: times are Unix
///   milliseconds, `attendees`, `repeat_days` and `excluded` its JSON text, `hash` a digest of the whole server row
///   (what a full read of the window is compared by), `local_state` 0 for a row as the server has it (A2's edits
///   mark theirs). Series are stored once: their occurrences are worked out for the range on screen.
/// - Two partial indexes: single events by time (a range reads only the index), series by start.
/// - `calendar_fts`: title, location and description, contentless like `message_fts`; the rowid is the event's key.
/// - The sync's state is the `calendar` row of `sync_state` (the change log's state and the ranges held).
const V5: &str = "
CREATE TABLE calendar_event (
  key INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE,
  mailbox_id TEXT,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  location TEXT NOT NULL,
  attendees TEXT NOT NULL,
  color TEXT NOT NULL,
  repeat TEXT NOT NULL,
  repeat_days TEXT NOT NULL,
  repeat_anchor_day INTEGER,
  repeat_until INTEGER,
  excluded TEXT NOT NULL,
  time_zone TEXT,
  starts_at INTEGER NOT NULL,
  ends_at INTEGER NOT NULL,
  status TEXT NOT NULL,
  organizer TEXT,
  hash TEXT NOT NULL,
  local_state INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX calendar_event_single_idx ON calendar_event(starts_at, ends_at) WHERE repeat = 'none';
CREATE INDEX calendar_event_series_idx ON calendar_event(starts_at) WHERE repeat <> 'none';
CREATE VIRTUAL TABLE calendar_fts USING fts5(
  title, location, description,
  content = '',
  contentless_delete = 1,
  tokenize = 'unicode61 remove_diacritics 2',
  prefix = '2 3'
);
CREATE TRIGGER calendar_fts_delete AFTER DELETE ON calendar_event BEGIN
  DELETE FROM calendar_fts WHERE rowid = old.key;
END;
";

/// Migration 6: Drive's cache (PLAN.md 7.3, `kite_core::drive::store`): a browser that keeps what it showed, not a
/// mirror.
///
/// - `drive_item`: the rows of the lists (`GET /api/drive/items`) by id, times in Unix milliseconds, `name_folded`
///   the name lowercased for the local search. One row may be in several lists (a folder and Recent).
/// - `drive_listing`: one row per place (`my`, `recent`, `shared`, `trash`, `folder:<id>`, `search`): the weak ETag
///   of its first page (what it is revalidated with), when it was fetched, whether every page is in, the folder's
///   breadcrumb (JSON) and the viewer's role there.
/// - `drive_entry`: which items a place lists, in the server's order.
/// - `drive_file`: file contents downloaded to the account's cache folder: the server's ETag of the bytes, the
///   file's path, its size and when it was last opened (the cache is trimmed oldest first). The bytes are not here.
/// - The usage the lists report is the `drive` row of `sync_state`.
const V6: &str = "
CREATE TABLE drive_item (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  name_folded TEXT NOT NULL,
  size INTEGER NOT NULL,
  content_type TEXT NOT NULL,
  parent_id TEXT,
  owner_id TEXT NOT NULL,
  owner_name TEXT NOT NULL,
  role TEXT NOT NULL,
  shared INTEGER NOT NULL,
  trashed_at INTEGER,
  updated_at INTEGER NOT NULL
);
CREATE TABLE drive_listing (
  place TEXT PRIMARY KEY,
  etag TEXT,
  fetched_at INTEGER NOT NULL,
  complete INTEGER NOT NULL,
  path TEXT NOT NULL,
  role TEXT NOT NULL
);
CREATE TABLE drive_entry (
  place TEXT NOT NULL REFERENCES drive_listing(place) ON DELETE CASCADE,
  item_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  PRIMARY KEY (place, item_id)
) WITHOUT ROWID;
CREATE INDEX drive_entry_item_idx ON drive_entry(item_id);
CREATE INDEX drive_entry_position_idx ON drive_entry(place, position, item_id);
CREATE TABLE drive_file (
  item_id TEXT PRIMARY KEY,
  etag TEXT NOT NULL,
  path TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  opened_at INTEGER NOT NULL
);
CREATE TABLE drive_file_gone (
  path TEXT PRIMARY KEY
) WITHOUT ROWID;
";

/// Migration 7: Drive's uploads (D2, PLAN.md 7.3), kept so an upload resumes after a restart.
///
/// - `drive_transfer`: one row per file (or folder) to upload, in the order added: the batch it came in (one drop, one
///   "Upload…"), where it is on this Mac, its folder within the batch (`a/b`, empty at the top), where the batch goes
///   (`parent_id`, None for the top of My Drive), the name it gets, its size, type and fingerprint (`mtime:size` in
///   milliseconds, as the web's), the server's upload (id, mode, part size and count, the parts it has, when it was
///   started), its status (`waiting`, `paused`, `done`, `failed`, `cancelled`), what went wrong, the item it became.
/// - `drive_upload_folder`: the folders a batch made, by their path in it, so its files go into them and a folder is
///   never made twice.
const V7: &str = "
CREATE TABLE drive_transfer (
  id INTEGER PRIMARY KEY,
  batch TEXT NOT NULL,
  kind TEXT NOT NULL,
  source TEXT NOT NULL,
  folder TEXT NOT NULL,
  parent_id TEXT,
  name TEXT NOT NULL,
  size INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  content_type TEXT NOT NULL,
  upload_id TEXT,
  mode TEXT,
  part_size INTEGER NOT NULL DEFAULT 0,
  parts INTEGER NOT NULL DEFAULT 0,
  done_parts TEXT NOT NULL DEFAULT '[]',
  started_at INTEGER,
  status TEXT NOT NULL,
  error TEXT,
  item_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX drive_transfer_status_idx ON drive_transfer(status, id);
CREATE TABLE drive_upload_folder (
  batch TEXT NOT NULL,
  path TEXT NOT NULL,
  folder_id TEXT NOT NULL,
  PRIMARY KEY (batch, path)
) WITHOUT ROWID;
";

/// Migration 8: Save to Drive (S1, PLAN.md 7.7). `drive_transfer.risk` holds what the server said of an attachment it
/// refused to save as risky (`{ level, reasons }`, the 409 `ATTACHMENT_RISK`'s `risk`), so Save Anyway shows the same
/// warning the web does before the save is sent again.
const V8: &str = "
ALTER TABLE drive_transfer ADD COLUMN risk TEXT;
";

/// Migration 9: the reader's sender warning (B5's `kite:authWarning`, [`crate::sender_warning`]), kept with the body
/// it came with, as Kite's JSON, or NULL for nothing to say (and for a body read from a Kite before it).
const V9: &str = "
ALTER TABLE body ADD COLUMN auth_warning TEXT;
";

/// The latest second a key can tell apart (later dates count as this one; earlier than 1970 counts as 1970).
pub const LATEST_KEYED_SECOND: i64 = (1 << 62) - 1;

/// The key a message received at `received_at` (Unix seconds) asks for: keys follow dates, one key a second. The
/// store gives it the first free key from there ([`new_message_key_sql`]), so mail of one second (an import, say)
/// takes the seconds after it and may sort after a message received a few seconds later: an order a few seconds
/// off, never more than the burst is long. One key a second keeps the gaps between keys small, which the full-text
/// index stores in every list of matches (a key a microsecond made the index half as large again).
pub fn first_message_key(received_at: i64) -> i64 {
	received_at.clamp(0, LATEST_KEYED_SECOND)
}

/// The SQL of a new message's key, where `?{parameter}` is its [`first_message_key`] (or where [`KeyHints`] says
/// its walk starts): that key when it is free, else the first free one after it (a walk along the keys taken, one
/// index seek each).
pub fn new_message_key_sql(parameter: usize) -> String {
	format!(
		"(SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM message WHERE key = ?{parameter}) THEN ?{parameter}
		  ELSE (SELECT taken.key + 1 FROM message taken WHERE taken.key >= ?{parameter}
		        AND NOT EXISTS (SELECT 1 FROM message free WHERE free.key = taken.key + 1)
		        ORDER BY taken.key LIMIT 1) END)"
	)
}

/// Where a batch's next new key of each second starts its walk ([`new_message_key_sql`]). The keys from a second's
/// first key to the last one the batch gave out are all taken (the walk found nothing free below the key it gave), so
/// the next message of that second starts after it: a burst of one second (an import) costs one walk along the keys
/// taken, not one per message. Kept for one transaction: keys freed afterwards are not known to it.
#[derive(Debug, Default)]
pub struct KeyHints(std::collections::HashMap<i64, i64>);

impl KeyHints {
	/// The key the walk for a message received at `received_at` starts from.
	pub fn start(&self, received_at: i64) -> i64 {
		let first = first_message_key(received_at);
		self.0.get(&first).copied().unwrap_or(first).max(first)
	}

	/// The key a message received at `received_at` was given.
	pub fn taken(&mut self, received_at: i64, key: i64) {
		let first = first_message_key(received_at);
		if key >= first {
			self.0.insert(first, key.saturating_add(1));
		}
	}
}

/// Turns what the person typed into an FTS5 expression: every word must match, each as a prefix. Words are runs of
/// letters and digits (Unicode) with their combining accents (a decomposed "résumé" stays one word, as the
/// tokenizer reads it), lowercased, at most eight, each quoted so "and" or "near" is never an operator.
pub fn fts_expression(text: &str) -> Option<String> {
	let mut words: Vec<String> = Vec::new();
	let mut current = String::new();
	for character in text.to_lowercase().chars() {
		if character.is_alphanumeric() || (is_combining_mark(character) && !current.is_empty()) {
			current.push(character);
		} else if !current.is_empty() {
			words.push(std::mem::take(&mut current));
		}
	}
	if !current.is_empty() {
		words.push(current);
	}
	if words.is_empty() {
		return None;
	}
	Some(words.iter().take(8).map(|word| format!("\"{word}\"*")).collect::<Vec<_>>().join(" "))
}

/// The combining diacritical marks (the blocks of U+0300, U+1AB0, U+1DC0, U+20D0 and U+FE20).
pub(crate) fn is_combining_mark(character: char) -> bool {
	matches!(character, '\u{0300}'..='\u{036F}' | '\u{1AB0}'..='\u{1AFF}' | '\u{1DC0}'..='\u{1DFF}' | '\u{20D0}'..='\u{20FF}' | '\u{FE20}'..='\u{FE2F}')
}

/// The faster variant measured beside the shared one: words of one letter are left out (they are not in the
/// prefix index, `prefix = '2 3'`, so `"i"*` walks most of the vocabulary), and nothing is searched until a word has
/// two letters. Returns None while there is nothing worth searching.
pub fn fts_expression_fast(text: &str) -> Option<String> {
	let expression = fts_expression(text)?;
	let words: Vec<&str> = expression.split(' ').filter(|word| word.chars().count() > 4).collect();
	if words.is_empty() { None } else { Some(words.join(" ")) }
}

#[cfg(test)]
mod tests {
	#[test]
	fn latest_version_counts_the_migrations() {
		assert_eq!(super::latest_version(), super::MIGRATIONS.len() as i64);
		assert!(super::latest_version() >= 1);
	}

	#[test]
	fn migration_3_keys_messages_as_first_message_key_does() {
		let second = format!("min(max(received_at, 0), {})", super::LATEST_KEYED_SECOND);
		assert_eq!(super::V3.matches(&second).count(), 2, "{second}");
		assert_eq!(super::first_message_key(i64::MAX), super::LATEST_KEYED_SECOND);
		assert_eq!(super::first_message_key(-5), 0);
		assert_eq!(super::first_message_key(1_800_000_000), 1_800_000_000);
	}

	#[test]
	fn fts_expression_quotes_prefixes() {
		assert_eq!(super::fts_expression("Kite  launch!").as_deref(), Some("\"kite\"* \"launch\"*"));
		assert_eq!(super::fts_expression(" ,. "), None);
		assert_eq!(super::fts_expression("re\u{0301}sume\u{0301}").as_deref(), Some("\"re\u{0301}sume\u{0301}\"*"));
		assert_eq!(super::fts_expression_fast("kite l").as_deref(), Some("\"kite\"*"));
		assert_eq!(super::fts_expression_fast("i"), None);
	}
}
