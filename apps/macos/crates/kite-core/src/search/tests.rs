use std::sync::Arc;
use std::sync::mpsc;
use std::time::Duration;

use rusqlite::params;
use serde_json::json;

use super::*;
use crate::store::Store;

struct TempDir(std::path::PathBuf);

impl TempDir {
	fn new(name: &str) -> TempDir {
		let dir = std::env::temp_dir().join(format!("kite-search-{name}-{}", std::process::id()));
		let _ = std::fs::remove_dir_all(&dir);
		std::fs::create_dir_all(&dir).expect("temp dir");
		TempDir(dir)
	}

	fn database(&self) -> std::path::PathBuf {
		self.0.join("mail.sqlite")
	}
}

impl Drop for TempDir {
	fn drop(&mut self) {
		let _ = std::fs::remove_dir_all(&self.0);
	}
}

/// One message as the store holds it, with its own conversation.
struct Mail {
	key: i64,
	mailbox: i64,
	folder: &'static str,
	from: (&'static str, &'static str),
	to: &'static str,
	subject: &'static str,
	body: &'static str,
	received_at: i64,
	read: bool,
	starred: bool,
	attachment: bool,
}

impl Mail {
	fn new(key: i64, subject: &'static str) -> Mail {
		Mail {
			key,
			mailbox: 1,
			folder: "received",
			from: ("Ada Lovelace", "ada@example.net"),
			to: "robin@example.com",
			subject,
			body: "",
			received_at: 1_000 + key,
			read: true,
			starred: false,
			attachment: false,
		}
	}

	fn insert(&self, store: &Store) {
		store
			.conn
			.execute(
				"INSERT OR IGNORE INTO mailbox (key, id, address, name, color, position)
				 VALUES (?1, 'mbx-' || ?1, 'me' || ?1 || '@example.com', 'Box', 0, ?1)",
				params![self.mailbox],
			)
			.expect("mailbox");
		store
			.conn
			.execute(
				"INSERT INTO message (key, id, mailbox_key, thread_id, folder, direction, from_name, from_addr, to_addr,
				   subject, snippet, received_at, read, starred, has_attachment)
				 VALUES (?1, 'e' || ?1, ?2, 't' || ?1, ?3, 'inbound', ?4, ?5, ?6, ?7, '', ?8, ?9, ?10, ?11)",
				params![
					self.key,
					self.mailbox,
					self.folder,
					self.from.0,
					self.from.1,
					self.to,
					self.subject,
					self.received_at,
					self.read,
					self.starred,
					self.attachment
				],
			)
			.expect("message");
		store
			.conn
			.execute(
				"INSERT INTO conversation (key, mailbox_key, thread_id, folder, subject, sender, snippet, latest_at,
				   message_count, unread_count, starred, has_attachment)
				 VALUES (?1, ?2, 't' || ?1, ?3, ?4, ?5, '', ?6, 1, ?7, ?8, ?9)",
				params![
					self.key,
					self.mailbox,
					self.folder,
					self.subject,
					self.from.0,
					self.received_at,
					i64::from(!self.read),
					self.starred,
					self.attachment
				],
			)
			.expect("conversation");
		store
			.conn
			.execute(
				"INSERT INTO message_fts (rowid, subject, from_name, from_addr, snippet, body) VALUES (?1, ?2, ?3, ?4, '', ?5)",
				params![self.key, self.subject, self.from.0, self.from.1, self.body],
			)
			.expect("fts");
	}
}

fn store(dir: &TempDir) -> Store {
	let store = Store::open(&dir.database(), false).expect("open");
	let mails = [
		Mail { body: "the plan for the kite launch", ..Mail::new(1, "Launch plan") },
		Mail { from: ("Robin Smith", "robin@smith.example"), ..Mail::new(2, "Coffee next week") },
		Mail { read: false, ..Mail::new(3, "Invoice 1042") },
		Mail { starred: true, attachment: true, ..Mail::new(4, "Contract draft") },
		Mail { to: "team@kite.example", ..Mail::new(5, "Weekly notes") },
		Mail { folder: "spam", ..Mail::new(6, "Invoice overdue") },
		Mail { mailbox: 2, ..Mail::new(7, "Invoice from the other box") },
		Mail { folder: "trash", ..Mail::new(8, "Old invoice") },
		Mail { received_at: 2_000_000_000, ..Mail::new(9, "Invoice from the future") },
	];
	for mail in &mails {
		mail.insert(&store);
	}
	store
}

fn search(store: &Store, text: &str, scope: &SearchScope) -> Vec<i64> {
	store.search_keys(&SearchQuery::parse(text), scope, &[]).expect("search")
}

#[test]
fn operators_are_read_and_the_rest_is_words() {
	let query = SearchQuery::parse(
		"Kite from:robin to:Team@kite subject:\"weekly notes\" has:attachment is:unread is:starred \"the plan\" \
		 before:2026-12-15 after:2026/12/01 foo:bar before:someday",
	);
	assert_eq!(query.words, ["kite", "foo", "bar", "before", "someday"]);
	assert_eq!(query.phrases, ["the plan"]);
	assert_eq!(query.from, ["robin"]);
	assert_eq!(query.to, ["team@kite"]);
	assert_eq!(query.subject, ["weekly notes"]);
	assert!(query.has_attachment && query.unread && query.starred);
	assert_eq!(query.before, crate::dates::local_day_start("2026-12-15"));
	assert_eq!(query.after, crate::dates::local_day_start("2026-12-01"));
	assert_eq!(SearchQuery::parse("from:\"Robin Smith\"").from, ["robin smith"]);
	// An open quote runs to the end; an empty operator is a word.
	assert_eq!(SearchQuery::parse("\"kite la").phrases, ["kite la"]);
	assert_eq!(SearchQuery::parse("from:").words, ["from"]);
	assert!(SearchQuery::parse("  ").is_empty());
	assert!(SearchQuery::parse("k").is_empty(), "one letter is not searched");
	assert!(!SearchQuery::parse("is:unread").is_empty());
}

#[test]
fn the_index_expression_quotes_every_term() {
	let query = SearchQuery::parse("kite l from:ada@example \"near and\" subject:or");
	assert_eq!(
		query.fts_expression().as_deref(),
		Some("{from_name from_addr} : \"ada example\"* subject : \"or\"* \"kite\"* \"near and\"")
	);
	let many = "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi";
	assert_eq!(SearchQuery::parse(many).fts_expression().unwrap().split(" ").count(), MAX_TERMS);
	// A long paste is cut short in its free words, never in a field's filter.
	let filtered = SearchQuery::parse(&format!("{many} subject:invoice")).fts_expression().unwrap();
	assert!(filtered.starts_with("subject : \"invoice\"*"), "{filtered}");
	assert_eq!(filtered.matches('*').count(), MAX_TERMS);
	// One letter is one letter however it is spelled: `é` alone, or `e` and a combining accent.
	for letter in ["\u{e9}", "e\u{301}"] {
		let query = SearchQuery::parse(&format!("{letter} subject:{letter}"));
		assert_eq!(query.fts_expression().as_deref(), Some(format!("subject : \"{letter}\"").as_str()));
		assert_eq!(query.jmap_filter(&[]), Some(json!({ "subject": letter })));
	}
}

#[test]
fn each_operator_narrows_the_local_search() {
	let dir = TempDir::new("operators");
	let store = store(&dir);
	let all = SearchScope::default();
	assert_eq!(search(&store, "invoice", &all), [9, 7, 3], "every mailbox, not Spam or Trash, newest first");
	assert_eq!(search(&store, "launch", &all), [1], "the body is searched");
	assert_eq!(search(&store, "kite lau", &all), [1], "every word, each a prefix");
	assert_eq!(search(&store, "\"kite launch\"", &all), [1]);
	assert!(search(&store, "\"launch kite\"", &all).is_empty(), "a phrase keeps its order");
	assert_eq!(search(&store, "from:robin", &all), [2]);
	assert_eq!(search(&store, "from:\"Robin Smith\"", &all), [2]);
	assert_eq!(search(&store, "from:smith.example", &all), [2], "the address too");
	assert!(search(&store, "from:coffee", &all).is_empty(), "only the sender");
	assert_eq!(search(&store, "to:team@kite", &all), [5]);
	assert_eq!(search(&store, "subject:contract", &all), [4]);
	assert_eq!(search(&store, "subject:plan for", &all), [1], "for is in the body");
	assert!(search(&store, "subject:for", &all).is_empty(), "but not in the subject");
	assert_eq!(search(&store, "has:attachment", &all), [4]);
	assert_eq!(search(&store, "is:unread", &all), [3]);
	assert_eq!(search(&store, "is:starred contract", &all), [4]);
	assert_eq!(search(&store, "invoice after:2030-01-01", &all), [9]);
	assert_eq!(search(&store, "invoice before:2030-01-01", &all), [7, 3]);
	assert!(search(&store, "is:unread contract", &all).is_empty());
}

#[test]
fn the_scope_is_one_mailbox_or_one_of_spam_and_trash() {
	let dir = TempDir::new("scope");
	let store = store(&dir);
	assert_eq!(search(&store, "invoice", &SearchScope { mailbox_key: Some(1), folder: None }), [9, 3]);
	assert_eq!(search(&store, "invoice", &SearchScope { mailbox_key: Some(2), folder: None }), [7]);
	assert_eq!(search(&store, "invoice", &SearchScope { mailbox_key: None, folder: Some("spam".into()) }), [6]);
	assert_eq!(search(&store, "invoice", &SearchScope { mailbox_key: Some(1), folder: Some("trash".into()) }), [8]);
}

#[test]
fn messages_the_server_found_are_listed_with_the_local_matches() {
	let dir = TempDir::new("extra");
	let store = store(&dir);
	let query = SearchQuery::parse("invoice");
	let all = SearchScope::default();
	// e2 matched on the server (in a body not fetched here), e6 is spam, e99 is not in the store.
	let extra = ["e2".to_string(), "e6".into(), "e99".into()];
	assert_eq!(store.search_keys(&query, &all, &extra).unwrap(), [9, 7, 3, 2]);
	let mailbox_two = SearchScope { mailbox_key: Some(2), folder: None };
	assert_eq!(store.search_keys(&query, &mailbox_two, &extra).unwrap(), [7]);
	// With nothing to search for locally, the server's alone.
	assert_eq!(store.search_keys(&SearchQuery::parse("x"), &all, &extra).unwrap(), [2]);
	// The server's hits are held to the flags too: e2 is read, so `is:unread` leaves it out.
	assert_eq!(store.search_keys(&SearchQuery::parse("is:unread"), &all, &extra).unwrap(), [3]);
	// And to the sender and subject as words, which the server matches by substring: its hit for `from:anna` sent
	// by Joanna is not listed, Anna's is.
	Mail { from: ("Joanna Berg", "joanna@berg.example"), ..Mail::new(11, "Lunch") }.insert(&store);
	Mail { from: ("Anna Berg", "anna@berg.example"), ..Mail::new(12, "Lunch too") }.insert(&store);
	let server = ["e11".to_string(), "e12".into()];
	assert_eq!(store.search_keys(&SearchQuery::parse("from:anna"), &all, &server).unwrap(), [12]);
	assert_eq!(store.search_keys(&SearchQuery::parse("subject:unch"), &all, &server).unwrap(), Vec::<i64>::new());
	assert_eq!(store.search_keys(&SearchQuery::parse("subject:lunch"), &all, &server).unwrap(), [12, 11]);
}

#[test]
fn one_letter_in_a_field_is_searched_as_a_word() {
	let dir = TempDir::new("letter");
	let store = store(&dir);
	Mail { from: ("Q", "q@example.org"), ..Mail::new(10, "A note") }.insert(&store);
	let all = SearchScope::default();
	assert_eq!(search(&store, "subject:a", &all), [10]);
	assert_eq!(search(&store, "from:q", &all), [10]);
	assert!(!SearchQuery::parse("subject:a").is_empty());
	// Free words still wait for a second letter.
	assert!(SearchQuery::parse("a").is_empty());
}

#[test]
fn a_result_carries_its_first_rows_in_order() {
	let dir = TempDir::new("rows");
	let store = store(&dir);
	let request = SearchRequest { generation: 4, text: "invoice".into(), ..SearchRequest::default() };
	let results = run(&store, &request).unwrap();
	assert_eq!(results.generation, 4);
	assert_eq!(results.keys, [9, 7, 3]);
	assert_eq!(results.rows.iter().map(|row| row.key).collect::<Vec<_>>(), [9, 7, 3]);
}

#[test]
fn the_server_filter_says_the_same() {
	let query = SearchQuery::parse("kite \"the plan\" from:robin to:team subject:notes has:attachment is:unread");
	assert_eq!(
		query.jmap_filter(&[json!({ "inMailbox": "m1" })]),
		Some(json!({ "operator": "AND", "conditions": [
			{ "text": "kite \"the plan\"" },
			{ "from": "robin" },
			{ "to": "team" },
			{ "subject": "notes" },
			{ "hasAttachment": true },
			{ "notKeyword": "$seen" },
			{ "inMailbox": "m1" },
		]}))
	);
	assert_eq!(SearchQuery::parse("kite").jmap_filter(&[]), Some(json!({ "text": "kite" })));
	// One letter is left out of the server's words, as the local index leaves it out.
	assert_eq!(SearchQuery::parse("invoice x").jmap_filter(&[]), Some(json!({ "text": "invoice" })));
	let dated = SearchQuery::parse("is:starred after:2026-12-01").jmap_filter(&[]).unwrap();
	assert_eq!(dated["conditions"][0], json!({ "hasKeyword": "$flagged" }));
	assert!(dated["conditions"][1]["after"].as_str().unwrap().starts_with("2026-1"));
	assert_eq!(SearchQuery::parse("k").jmap_filter(&[json!({ "inMailbox": "m1" })]), None);
	// The server matches fields by substring: each word goes alone, so "Build—plan" is among its hits.
	assert_eq!(
		SearchQuery::parse("subject:\"build plan\"").jmap_filter(&[]),
		Some(json!({ "operator": "AND", "conditions": [{ "subject": "build" }, { "subject": "plan" }] }))
	);
}

#[test]
fn the_worker_runs_the_newest_request_and_says_when_the_cache_is_missing() {
	let dir = TempDir::new("worker");
	let (sender, results) = mpsc::channel::<SearchResults>();
	let worker = SearchWorker::spawn(
		dir.database(),
		Arc::new(move |result| {
			sender.send(result).ok();
		}),
	)
	.expect("worker");
	worker.search(SearchRequest { generation: 1, text: "invoice".into(), ..SearchRequest::default() });
	let missing = results.recv_timeout(Duration::from_secs(5)).expect("an answer");
	assert_eq!(missing.generation, 1);
	assert!(missing.error.is_some(), "no cache yet");
	drop(store(&dir));
	for generation in 2..=20 {
		let text = if generation == 20 { "contract" } else { "invoice" };
		worker.search(SearchRequest { generation, text: text.into(), ..SearchRequest::default() });
	}
	let mut last = None;
	while let Ok(result) = results.recv_timeout(Duration::from_millis(500)) {
		assert!(result.error.is_none(), "{:?}", result.error);
		last = Some(result);
	}
	let last = last.expect("a result");
	assert_eq!((last.generation, last.keys.clone()), (20, vec![4]), "the newest request is answered last");
	drop(worker);
}

#[test]
fn the_match_limit_keeps_the_newest_mail_by_date_when_older_mail_holds_higher_keys() {
	let dir = TempDir::new("collide");
	let store = Store::open(&dir.database(), false).expect("open");
	// A message of second 5001 came first and took key 5001; then MATCH_LIMIT + 1 messages of second 5000 took
	// 5000 and the free keys above 5001. By key the newest would be older mail; by date it is the 5001 one.
	let newer = 5_001;
	let mut older: Vec<i64> = vec![5_000];
	older.extend((5_002..).take(MATCH_LIMIT as usize));
	for (key, received_at, read, starred) in
		std::iter::once((newer, 5_001, false, true)).chain(older.iter().map(|key| (*key, 5_000, false, true)))
	{
		Mail { received_at, read, starred, ..Mail::new(key, "Status report") }.insert(&store);
	}
	for text in ["report", "report is:unread", "is:unread", "report is:starred"] {
		let keys = search(&store, text, &SearchScope::default());
		assert!(keys.contains(&newer), "{text}: the newest message is listed");
		assert_eq!(keys.len(), MATCH_LIMIT as usize, "{text}");
	}
}
