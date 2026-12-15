//! The local schema and its migrations. Migration 1 is the spike's schema (Kite's message shape cut down to what a
//! list, a reader and search need); `message.folder` holds Kite's `messages.status` values and `conversation` is the
//! materialised list row. Later phases add the sync tables (`account`, `sync_state`, `outbox`, ...) as new
//! migrations, never by editing one that has shipped.
//!
//! A database records how far it is in SQLite's `user_version`: migration `n` (1-based) has run when
//! `user_version >= n`. The store is a cache of the server, so a database the app cannot migrate (one from a newer
//! build) is thrown away and synced again rather than repaired (PLAN.md, section 2.2).

/// Every migration, in order. Append only: a shipped migration never changes.
pub const MIGRATIONS: &[&str] = &[V1];

/// The `user_version` of a database with every migration applied.
pub fn latest_version() -> i64 {
	MIGRATIONS.len() as i64
}

const V1: &str = "
CREATE TABLE mailbox (
  id INTEGER PRIMARY KEY,
  address TEXT NOT NULL,
  name TEXT NOT NULL,
  color INTEGER NOT NULL
);
CREATE TABLE message (
  id INTEGER PRIMARY KEY,
  mailbox_id INTEGER NOT NULL REFERENCES mailbox(id),
  thread_id INTEGER NOT NULL,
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
CREATE INDEX message_thread_idx ON message(thread_id, received_at);
CREATE TABLE body (
  message_id INTEGER PRIMARY KEY REFERENCES message(id),
  html TEXT,
  text TEXT NOT NULL
);
CREATE TABLE conversation (
  id INTEGER PRIMARY KEY,
  mailbox_id INTEGER NOT NULL,
  folder TEXT NOT NULL,
  subject TEXT NOT NULL,
  sender TEXT NOT NULL,
  snippet TEXT NOT NULL,
  latest_at INTEGER NOT NULL,
  message_count INTEGER NOT NULL,
  unread_count INTEGER NOT NULL,
  starred INTEGER NOT NULL,
  has_attachment INTEGER NOT NULL
);
CREATE INDEX conversation_folder_idx ON conversation(folder, latest_at DESC);
CREATE INDEX conversation_mailbox_folder_idx ON conversation(mailbox_id, folder, latest_at DESC);
CREATE VIRTUAL TABLE message_fts USING fts5(
  subject, from_name, from_addr, snippet, body,
  content = '',
  tokenize = 'unicode61 remove_diacritics 2',
  prefix = '2 3'
);
";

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
fn is_combining_mark(character: char) -> bool {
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
	fn fts_expression_quotes_prefixes() {
		assert_eq!(super::fts_expression("Kite  launch!").as_deref(), Some("\"kite\"* \"launch\"*"));
		assert_eq!(super::fts_expression(" ,. "), None);
		assert_eq!(super::fts_expression("re\u{0301}sume\u{0301}").as_deref(), Some("\"re\u{0301}sume\u{0301}\"*"));
		assert_eq!(super::fts_expression_fast("kite l").as_deref(), Some("\"kite\"*"));
		assert_eq!(super::fts_expression_fast("i"), None);
	}
}
