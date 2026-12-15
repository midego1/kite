//! Search (PLAN.md 3.1 and 4.3): what the person typed, with the web's operators, turned into one query over the
//! local full-text index ([`Store::search_keys`]), a worker thread that runs it per keystroke and drops what a newer
//! keystroke made stale ([`SearchWorker`]), and the same query as a JMAP filter for the server's fill-in
//! ([`SearchQuery::jmap_filter`]).
//!
//! Operators: `from:`, `to:`, `subject:`, `has:attachment`, `is:unread`, `is:starred`, `before:` and `after:` (a day,
//! `2026-12-15` or `2026/12/15`, in local time: `after:` includes that day, `before:` does not) and "phrases"; a
//! value with spaces is quoted (`from:"Robin Smith"`). Everything else is words, each matched as the start of a
//! word, all required. An operator the app does not know, or one with a value it cannot read, counts as words.
//!
//! A search lists conversations of the scope's mailbox (or every mailbox) in every folder except Spam and Trash,
//! newest first; searching while Spam or Trash is shown searches that folder alone. The index is asked for the
//! newest [`MATCH_LIMIT`] matching messages by date (its rowid is the message's key, which follows the date received:
//! [`crate::schema::first_message_key`]), and one-letter words are left out of it (they are not in its prefix
//! index): the fast query of the spikes, which the headless benchmark holds to its budget.

use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use rusqlite::types::Value as SqlValue;
use rusqlite::{InterruptHandle, params_from_iter};
use serde_json::{Value, json};

use crate::models::ConversationRow;
use crate::schema;
use crate::store::{Result, Store};

/// How many matching messages the index is asked for, newest first by date.
pub const MATCH_LIMIT: i64 = 1_000;
/// How many conversations a search lists at most.
pub const RESULT_LIMIT: i64 = 2_000;
/// The rows read with the keys, on the search thread (PLAN.md 4.3, point 2): more than a window shows.
pub const FIRST_ROWS: usize = 60;
/// At most this many terms reach the index (the rest of a long paste is ignored).
const MAX_TERMS: usize = 12;

/// What the person typed, read.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SearchQuery {
	/// Free words, lowercased, each a prefix.
	pub words: Vec<String>,
	/// "Phrases": their words in this order.
	pub phrases: Vec<String>,
	pub from: Vec<String>,
	pub to: Vec<String>,
	pub subject: Vec<String>,
	pub has_attachment: bool,
	pub unread: bool,
	pub starred: bool,
	/// Unix seconds: received before this moment (the start of the `before:` day).
	pub before: Option<i64>,
	/// Unix seconds: received at or after this moment (the start of the `after:` day).
	pub after: Option<i64>,
}

/// Which conversations a search may list.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SearchScope {
	/// One mailbox, or every mailbox (None).
	pub mailbox_key: Option<i64>,
	/// One folder alone (`spam`, `trash`), or every folder but those two (None).
	pub folder: Option<String>,
}

/// Splits text into the index's words: runs of letters and digits with their combining accents, lowercased (the
/// tokenizer's `unicode61`).
pub fn words(text: &str) -> Vec<String> {
	let mut words = Vec::new();
	let mut current = String::new();
	for character in text.to_lowercase().chars() {
		if character.is_alphanumeric() || (schema::is_combining_mark(character) && !current.is_empty()) {
			current.push(character);
		} else if !current.is_empty() {
			words.push(std::mem::take(&mut current));
		}
	}
	if !current.is_empty() {
		words.push(current);
	}
	words
}

/// A word's letters and digits, its combining accents not counted: `é` is one letter whether it is typed as one
/// character or as `e` and an accent (the index keeps no accents either way).
fn letters(word: &str) -> usize {
	word.chars().filter(|character| !schema::is_combining_mark(*character)).count()
}

/// One piece of the typed text: a quoted phrase, or a run without spaces (`from:"Robin Smith"` is one run).
fn tokens(text: &str) -> Vec<(String, bool)> {
	let mut tokens = Vec::new();
	let mut characters = text.chars().peekable();
	while let Some(&character) = characters.peek() {
		if character.is_whitespace() {
			characters.next();
			continue;
		}
		if character == '"' {
			characters.next();
			let phrase: String = characters.by_ref().take_while(|character| *character != '"').collect();
			tokens.push((phrase, true));
			continue;
		}
		let mut token = String::new();
		while let Some(&character) = characters.peek() {
			if character.is_whitespace() {
				break;
			}
			characters.next();
			if character == '"' && token.ends_with(':') {
				token.extend(characters.by_ref().take_while(|character| *character != '"'));
				break;
			}
			token.push(character);
		}
		tokens.push((token, false));
	}
	tokens
}

impl SearchQuery {
	pub fn parse(text: &str) -> SearchQuery {
		let mut query = SearchQuery::default();
		for (token, quoted) in tokens(text) {
			if quoted {
				if !words(&token).is_empty() {
					query.phrases.push(token.trim().to_lowercase());
				}
				continue;
			}
			if !query.operator(&token) {
				query.words.extend(words(&token));
			}
		}
		query
	}

	/// Reads `name:value`; false when the token is not an operator this app knows (then it is words).
	fn operator(&mut self, token: &str) -> bool {
		let Some((name, value)) = token.split_once(':') else { return false };
		let value = value.trim();
		if value.is_empty() {
			return false;
		}
		match name.to_lowercase().as_str() {
			"from" if !words(value).is_empty() => self.from.push(value.to_lowercase()),
			"to" => self.to.push(value.to_lowercase()),
			"subject" if !words(value).is_empty() => self.subject.push(value.to_lowercase()),
			"has" if matches!(value.to_lowercase().as_str(), "attachment" | "attachments") => {
				self.has_attachment = true;
			}
			"is" if value.eq_ignore_ascii_case("unread") => self.unread = true,
			"is" if value.eq_ignore_ascii_case("starred") => self.starred = true,
			"before" => match crate::dates::local_day_start(value) {
				Some(start) => self.before = Some(start),
				None => return false,
			},
			"after" => match crate::dates::local_day_start(value) {
				Some(start) => self.after = Some(start),
				None => return false,
			},
			_ => return false,
		}
		true
	}

	/// Nothing to search for yet (no word of two letters, no operator).
	pub fn is_empty(&self) -> bool {
		self.fts_expression().is_none() && !self.has_filters()
	}

	/// Conditions on the message row itself, beside the index.
	fn has_filters(&self) -> bool {
		!self.to.is_empty()
			|| self.has_attachment
			|| self.unread
			|| self.starred
			|| self.before.is_some()
			|| self.after.is_some()
	}

	/// The FTS5 expression: every term required, each word a prefix, a phrase exact, `from:` over the sender's name
	/// and address, `subject:` over the subject. Each is quoted, so "and" or "near" is never an operator.
	///
	/// `from:` and `subject:` come first and always count; free words and phrases fill what is left of
	/// [`MAX_TERMS`], so a long paste is cut short without ever dropping a field's filter.
	pub fn fts_expression(&self) -> Option<String> {
		let mut terms = self.field_terms();
		terms.extend(self.free_terms().into_iter().take(MAX_TERMS.saturating_sub(terms.len())));
		if terms.is_empty() { None } else { Some(terms.join(" ")) }
	}

	/// The free words (each a prefix) and phrases, in the order typed: words first, as the index takes them.
	fn free_terms(&self) -> Vec<String> {
		let mut terms: Vec<String> = Vec::new();
		for word in &self.words {
			// One letter is not in the prefix index: it would walk most of the vocabulary.
			if letters(word) > 1 {
				terms.push(format!("\"{word}\"*"));
			}
		}
		for phrase in &self.phrases {
			terms.push(format!("\"{}\"", words(phrase).join(" ")));
		}
		terms
	}

	/// The `from:` and `subject:` terms alone: what a message the server found must match here too, since the
	/// server matches those fields by substring (`from:anna` finds "Joanna") and the cache by word.
	pub fn field_expression(&self) -> Option<String> {
		let terms = self.field_terms();
		if terms.is_empty() { None } else { Some(terms.join(" ")) }
	}

	fn field_terms(&self) -> Vec<String> {
		let mut terms = Vec::new();
		// A field holds few words, so one letter there is worth searching: as a whole word (`subject:a` finds "A"),
		// since one letter is not in the prefix index.
		let mut column_terms = |column: &str, values: &[String]| {
			for value in values {
				let words = words(value).join(" ");
				match letters(&words) {
					0 => {}
					1 => terms.push(format!("{column} : \"{words}\"")),
					_ => terms.push(format!("{column} : \"{words}\"*")),
				}
			}
		};
		column_terms("{from_name from_addr}", &self.from);
		column_terms("subject", &self.subject);
		terms
	}

	/// The query as a JMAP `Email/query` filter (RFC 8621 4.4.1) for the server's fill-in, within one Kite mailbox
	/// (its JMAP id) or every one. None when there is nothing to search for.
	pub fn jmap_filter(&self, scope: &[Value]) -> Option<Value> {
		if self.is_empty() {
			return None;
		}
		let mut conditions: Vec<Value> = Vec::new();
		// The words the local index searches, so the server finds what the cache would: one letter alone is left
		// out here too (the server would take it as a whole word), and as many as the index takes.
		let fields = self.field_terms().len();
		let mut text: Vec<String> = self.words.iter().filter(|word| letters(word) > 1).cloned().collect();
		text.extend(self.phrases.iter().map(|phrase| format!("\"{phrase}\"")));
		text.truncate(MAX_TERMS.saturating_sub(fields));
		if !text.is_empty() {
			conditions.push(json!({ "text": text.join(" ") }));
		}
		// The server matches a field by substring, so `subject:"build plan"` as one value would miss "Build—plan",
		// which the index takes as the same two words. Each word is a condition of its own: the server's hits are a
		// wider net, and the cache's own field match (`field_expression`) keeps those that match here.
		let field_words = |field: &str, values: &[String]| -> Vec<Value> {
			values.iter().flat_map(|value| words(value)).map(|word| json!({ field: word })).collect()
		};
		conditions.extend(field_words("from", &self.from));
		conditions.extend(self.to.iter().map(|value| json!({ "to": value })));
		conditions.extend(field_words("subject", &self.subject));
		if self.has_attachment {
			conditions.push(json!({ "hasAttachment": true }));
		}
		if self.unread {
			conditions.push(json!({ "notKeyword": "$seen" }));
		}
		if self.starred {
			conditions.push(json!({ "hasKeyword": "$flagged" }));
		}
		if let Some(before) = self.before {
			conditions.push(json!({ "before": crate::dates::rfc3339(before) }));
		}
		if let Some(after) = self.after {
			conditions.push(json!({ "after": crate::dates::rfc3339(after) }));
		}
		conditions.extend(scope.iter().cloned());
		Some(if conditions.len() == 1 {
			conditions.remove(0)
		} else {
			json!({ "operator": "AND", "conditions": conditions })
		})
	}
}

/// `%value%` for LIKE, with the wildcards in the value escaped.
fn contains_pattern(value: &str) -> String {
	let mut pattern = String::from("%");
	for character in value.chars() {
		if matches!(character, '%' | '_' | '\\') {
			pattern.push('\\');
		}
		pattern.push(character);
	}
	pattern.push('%');
	pattern
}

impl Store {
	/// The conversations a search lists, newest first: the local matches of `query`, plus the conversations of
	/// `extra_ids` (messages the server found, already in the store), within `scope`.
	pub fn search_keys(&self, query: &SearchQuery, scope: &SearchScope, extra_ids: &[String]) -> Result<Vec<i64>> {
		let expression = query.fts_expression();
		if expression.is_none() && !query.has_filters() && extra_ids.is_empty() {
			return Ok(Vec::new());
		}
		let mut values: Vec<SqlValue> = Vec::new();
		let mut message_conditions: Vec<String> = Vec::new();
		if let Some(mailbox) = scope.mailbox_key {
			message_conditions.push("m.mailbox_key = ?".into());
			values.push(mailbox.into());
		}
		match &scope.folder {
			Some(folder) => {
				message_conditions.push("m.folder = ?".into());
				values.push(folder.clone().into());
			}
			None => message_conditions.push("m.folder NOT IN ('spam', 'trash')".into()),
		}
		for value in &query.to {
			message_conditions.push("m.to_addr LIKE ? ESCAPE '\\'".into());
			values.push(contains_pattern(value).into());
		}
		if query.has_attachment {
			message_conditions.push("m.has_attachment = 1".into());
		}
		if query.unread {
			message_conditions.push("m.read = 0".into());
		}
		if query.starred {
			message_conditions.push("m.starred = 1".into());
		}
		if let Some(before) = query.before {
			message_conditions.push("m.received_at < ?".into());
			values.push(before.into());
		}
		if let Some(after) = query.after {
			message_conditions.push("m.received_at >= ?".into());
			values.push(after.into());
		}
		let filters = message_conditions.join(" AND ");
		let filter_values = values.clone();
		let mut sources: Vec<String> = Vec::new();
		let mut bound: Vec<SqlValue> = Vec::new();
		if expression.is_some() || query.has_filters() {
			let mut matched: Vec<SqlValue> = Vec::new();
			let (candidates, column) = match &expression {
				// Unread or starred mail is usually a small part of the cache: its partial index gives that part once,
				// and the index is read newest first until MATCH_LIMIT of its matches are in it. (Gathering every
				// match of the words instead costs the whole list of a common prefix, 25 ms for "re" on 100,000.)
				Some(expression) if query.unread || query.starred => {
					matched.push(expression.clone().into());
					(
						format!(
							"SELECT f.rowid AS key FROM message_fts f WHERE message_fts MATCH ?
							 AND +f.rowid IN (SELECT m.key FROM message m WHERE {filters})"
						),
						"f.rowid",
					)
				}
				// The index in key order, which is date order, newest first: it stops after MATCH_LIMIT rows that pass.
				Some(expression) => {
					matched.push(expression.clone().into());
					(
						format!(
							"SELECT f.rowid AS key FROM message_fts f JOIN message m ON m.key = f.rowid
							 WHERE message_fts MATCH ? AND {filters}"
						),
						"f.rowid",
					)
				}
				// Filters alone: the messages newest first by key, the same date order.
				None => (format!("SELECT m.key AS key FROM message m WHERE {filters}"), "m.key"),
			};
			matched.extend(values);
			let newest = self.newest_by_date(&candidates, column, &matched)?;
			sources.push("SELECT value FROM json_each(?)".into());
			bound.push(serde_json::to_string(&newest).unwrap_or_else(|_| "[]".into()).into());
		}
		// The server's hits, held to the same scope and flags as local matches (a hit for `is:unread` read since
		// leaves), and to the same sender and subject: the server matches those by substring, the cache by word. Their
		// other words are the server's to judge: a body not fetched yet is not in the index.
		if !extra_ids.is_empty() {
			let fields = query.field_expression();
			sources.push(format!(
				"SELECT m.key FROM message m WHERE m.id IN (SELECT value FROM json_each(?)) AND {filters}{}",
				if fields.is_some() {
					" AND m.key IN (SELECT rowid FROM message_fts WHERE message_fts MATCH ?)"
				} else {
					""
				}
			));
			bound.push(serde_json::to_string(extra_ids).unwrap_or_else(|_| "[]".into()).into());
			bound.extend(filter_values);
			if let Some(fields) = fields {
				bound.push(fields.into());
			}
		}
		// Each matching message lists the conversation row of its own folder (the UNIQUE index finds it).
		let sql = format!(
			"SELECT c.key FROM conversation c
			 WHERE c.key IN (
			   SELECT hit.key FROM message m
			   JOIN conversation hit
			     ON hit.mailbox_key = m.mailbox_key AND hit.thread_id = m.thread_id AND hit.folder = m.folder
			   WHERE m.key IN ({}))
			 ORDER BY c.latest_at DESC LIMIT {RESULT_LIMIT}",
			sources.join(" UNION ")
		);
		let mut statement = self.conn.prepare_cached(&sql)?;
		let rows = statement.query_map(params_from_iter(bound), |row| row.get(0))?;
		rows.collect()
	}

	/// The newest [`MATCH_LIMIT`] of `candidates` (a `SELECT … AS key` over `column`, a message key, with its
	/// parameters `values`) by the date they were received. A key follows its message's date
	/// (`schema::new_message_key_sql`): never below it, and above it only when earlier messages of the same seconds
	/// took the keys before. So the newest by key are the newest by date, except at their oldest edge, where an older
	/// message can hold a higher key than a newer one: the keys between the oldest date among them and their lowest
	/// key are read as well (a second, narrow read, only when that range holds a key), and the two sets are ordered
	/// by date.
	fn newest_by_date(&self, candidates: &str, column: &str, values: &[SqlValue]) -> Result<Vec<i64>> {
		let read = |sql: &str, values: Vec<SqlValue>| -> Result<Vec<(i64, i64)>> {
			let mut statement = self.conn.prepare_cached(sql)?;
			let rows = statement.query_map(params_from_iter(values), |row| Ok((row.get(0)?, row.get(1)?)))?;
			rows.collect()
		};
		let mut found = read(
			&format!(
				"SELECT t.key, m.received_at FROM ({candidates} ORDER BY {column} DESC LIMIT {MATCH_LIMIT}) t
				 CROSS JOIN message m ON m.key = t.key"
			),
			values.to_vec(),
		)?;
		if found.len() as i64 == MATCH_LIMIT {
			let high = found.iter().map(|(key, _)| *key).min().unwrap_or_default();
			let low = found.iter().map(|(_, at)| *at).min().unwrap_or_default();
			if high - low > 1 {
				let mut near = values.to_vec();
				near.extend([SqlValue::from(low), SqlValue::from(high)]);
				found.extend(read(
					&format!(
						"SELECT t.key, m.received_at FROM ({candidates} AND {column} > ? AND {column} < ?) t
						 CROSS JOIN message m ON m.key = t.key"
					),
					near,
				)?);
				found.sort_unstable_by(|a, b| b.1.cmp(&a.1).then(b.0.cmp(&a.0)));
				found.truncate(MATCH_LIMIT as usize);
			}
		}
		Ok(found.into_iter().map(|(key, _)| key).collect())
	}

	/// The rows of `keys`, in that order (keys without a row are left out).
	pub fn conversations_in_order(&self, keys: &[i64]) -> Result<Vec<ConversationRow>> {
		let mut by_key: std::collections::HashMap<i64, ConversationRow> =
			self.conversations(keys)?.into_iter().map(|row| (row.key, row)).collect();
		Ok(keys.iter().filter_map(|key| by_key.remove(key)).collect())
	}
}

/// One search to run.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SearchRequest {
	/// The UI's number for it; a result carries it back, so a stale one can be dropped.
	pub generation: u64,
	/// The UI's count of the cache's changes seen: a result carries it back, so rows read before a change are
	/// never taken for rows read after it.
	pub revision: u64,
	pub text: String,
	pub scope: SearchScope,
	/// Messages the server found for this text (its fill-in), listed with the local matches.
	pub extra_ids: Vec<String>,
}

/// What a search found.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct SearchResults {
	pub generation: u64,
	pub revision: u64,
	/// Every listed conversation, newest first.
	pub keys: Vec<i64>,
	/// The rows of the first [`FIRST_ROWS`] keys, in their order.
	pub rows: Vec<ConversationRow>,
	/// The query and the rows on the search thread, in milliseconds.
	pub query_ms: f64,
	/// The CPU time of that work (`timing::thread_cpu_ms`): what is left of `query_ms` was waiting.
	pub query_cpu_ms: f64,
	/// The search could not run (the cache would not open, a query failed).
	pub error: Option<String>,
}

/// Runs one search to its results, reading the first rows too.
pub fn run(store: &Store, request: &SearchRequest) -> Result<SearchResults> {
	let started = Instant::now();
	let cpu = crate::timing::thread_cpu_ms();
	let query = SearchQuery::parse(&request.text);
	// One read transaction, so the keys and their first rows come from the same snapshot of the cache (a message
	// read between the two would otherwise be listed as an unread match with a read row).
	let snapshot = store.conn.unchecked_transaction()?;
	let keys = store.search_keys(&query, &request.scope, &request.extra_ids)?;
	let rows = store.conversations_in_order(&keys[..keys.len().min(FIRST_ROWS)])?;
	snapshot.commit()?;
	Ok(SearchResults {
		generation: request.generation,
		revision: request.revision,
		keys,
		rows,
		query_ms: started.elapsed().as_secs_f64() * 1000.0,
		query_cpu_ms: crate::timing::thread_cpu_ms() - cpu,
		error: None,
	})
}

/// The search thread (PLAN.md 4.3, point 4): it has its own read-only connection to the cache, runs the latest
/// request it has, and a new request interrupts the query still running for an older one. The UI draws a result
/// only when it carries the generation of the last keystroke.
pub struct SearchWorker {
	sender: Option<Sender<SearchRequest>>,
	interrupt: Arc<Mutex<Option<InterruptHandle>>>,
	thread: Option<std::thread::JoinHandle<()>>,
}

impl SearchWorker {
	/// Starts the thread. `deliver` gets each result, on that thread.
	pub fn spawn(
		database: std::path::PathBuf,
		deliver: Arc<dyn Fn(SearchResults) + Send + Sync>,
	) -> std::io::Result<SearchWorker> {
		let (sender, receiver) = mpsc::channel::<SearchRequest>();
		let interrupt: Arc<Mutex<Option<InterruptHandle>>> = Arc::new(Mutex::new(None));
		let handle = interrupt.clone();
		let thread = std::thread::Builder::new()
			.name("kite-search".into())
			.spawn(move || serve(&database, &receiver, &handle, &*deliver))?;
		Ok(SearchWorker { sender: Some(sender), interrupt, thread: Some(thread) })
	}

	/// Asks for a search, stopping the one still running.
	pub fn search(&self, request: SearchRequest) {
		if let Ok(handle) = self.interrupt.lock()
			&& let Some(handle) = handle.as_ref()
		{
			handle.interrupt();
		}
		if let Some(sender) = &self.sender {
			sender.send(request).ok();
		}
	}
}

impl Drop for SearchWorker {
	fn drop(&mut self) {
		self.sender = None;
		if let Ok(handle) = self.interrupt.lock()
			&& let Some(handle) = handle.as_ref()
		{
			handle.interrupt();
		}
		if let Some(thread) = self.thread.take() {
			thread.join().ok();
		}
	}
}

fn serve(
	database: &std::path::Path,
	receiver: &Receiver<SearchRequest>,
	interrupt: &Mutex<Option<InterruptHandle>>,
	deliver: &(dyn Fn(SearchResults) + Send + Sync),
) {
	let mut store: Option<Store> = None;
	while let Ok(mut request) = receiver.recv() {
		// Only the newest request counts.
		while let Ok(newer) = receiver.try_recv() {
			request = newer;
		}
		if store.is_none() {
			// The engine creates the cache: until it has, there is nothing to search.
			store = Store::open(database, true)
				.ok()
				.filter(|store| store.schema_version().ok() == Some(schema::latest_version()));
			if let (Some(store), Ok(mut handle)) = (store.as_ref(), interrupt.lock()) {
				*handle = Some(store.conn.get_interrupt_handle());
			}
		}
		let Some(open) = store.as_ref() else {
			deliver(SearchResults {
				generation: request.generation,
				revision: request.revision,
				error: Some("the mail cache is not there yet".into()),
				..SearchResults::default()
			});
			continue;
		};
		match run(open, &request) {
			Ok(results) => deliver(results),
			// Interrupted by a newer request, which is waiting: run that one.
			Err(rusqlite::Error::SqliteFailure(error, _))
				if error.code == rusqlite::ErrorCode::OperationInterrupted => {}
			Err(error) => deliver(SearchResults {
				generation: request.generation,
				revision: request.revision,
				error: Some(error.to_string()),
				..SearchResults::default()
			}),
		}
	}
}

#[cfg(test)]
mod tests;
