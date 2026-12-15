import Foundation

/// The local schema: Kite's message shape cut down to what a list, a reader and search need.
/// `message.folder` holds Kite's `messages.status` values; `conversation` is the materialised list row.
enum Schema {
	static let v1 = """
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
		"""
}

/// Turns what the person typed into an FTS5 expression: every word must match, each as a prefix.
public enum SearchQuery {
	public static func ftsExpression(_ text: String) -> String? {
		var words: [String] = []
		var current = ""
		for scalar in text.lowercased().unicodeScalars {
			if CharacterSet.alphanumerics.contains(scalar) {
				current.unicodeScalars.append(scalar)
			} else if !current.isEmpty {
				words.append(current)
				current = ""
			}
		}
		if !current.isEmpty { words.append(current) }
		guard !words.isEmpty else { return nil }
		// Quoted, so a word such as "and" or "near" is never read as an operator.
		return words.prefix(8).map { "\"\($0)\"*" }.joined(separator: " ")
	}

	/// The faster variant (key F), the same as the GPUI spike's: words of one letter are left out (they are not in the
	/// prefix index, `prefix = '2 3'`, so a one-letter prefix walks most of the vocabulary), and nothing is searched
	/// until a word has two letters. Nil while there is nothing worth searching.
	public static func ftsExpressionFast(_ text: String) -> String? {
		guard let expression = ftsExpression(text) else { return nil }
		// A word is quoted and starred, so one letter is four characters: "i"*
		let words = expression.components(separatedBy: " ").filter { $0.count > 4 }
		return words.isEmpty ? nil : words.joined(separator: " ")
	}
}
