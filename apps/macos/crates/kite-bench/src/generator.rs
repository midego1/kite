//! Seeds the benchmark database with synthetic mail. A line-by-line port of the Swift spike's `Generator.swift`: the same
//! seed (0x4B495445), the same random calls in the same order and the same word lists, so both spikes get the same
//! 50,000 messages (only the dates move with the clock, as they do in Swift). Three mailboxes, Kite's folders
//! (statuses), threads of one to six messages, personal mail, support tickets, newsletters, receipts and
//! notifications, with realistic HTML bodies. All names, addresses and companies are invented.

use std::time::{Instant, SystemTime, UNIX_EPOCH};

use rusqlite::params;

use crate::corpus::{
	self, BRANDS, DOMAINS, FIRST_NAMES, HEADLINES, LAST_NAMES, NOTIFICATIONS, SHOPS, SUPPORT_SUBJECTS, TOPICS,
};
use crate::html_bodies;
use crate::random::SeededRandom;
use kite_core::models::{Folder, MailboxInfo};
use kite_core::store::{Result, Store};

pub const SEED: u64 = 0x4B49_5445;

pub struct Report {
	pub messages: usize,
	pub threads: i64,
	pub seconds: f64,
	pub bytes: u64,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
	Personal,
	Support,
	Newsletter,
	Receipt,
	Notification,
}

pub fn mailboxes() -> Vec<MailboxInfo> {
	[("me@example.com", "Personal"), ("support@example.com", "Support"), ("founders@example.org", "Founders")]
		.into_iter()
		.enumerate()
		.map(|(index, (address, name))| MailboxInfo {
			key: index as i64 + 1,
			id: server_id(0xb0, index as i64 + 1),
			address: address.into(),
			name: name.into(),
			color: index as i64,
		})
		.collect()
}

/// A server id shaped like Kite's (a UUID), from a kind byte and a number.
fn server_id(kind: u8, number: i64) -> String {
	format!("{kind:02x}{:06x}-0000-4000-8000-{number:012x}", number >> 24)
}

/// A thread id shaped like Kite's (the Message-ID of the thread's first message).
fn thread_server_id(thread: i64) -> String {
	format!("<{thread:010x}.kite-bench@example.com>")
}

struct Person {
	first: &'static str,
	last: &'static str,
	domain: &'static str,
}

impl Person {
	fn make(random: &mut SeededRandom) -> Person {
		let first = random.pick(FIRST_NAMES);
		let last = random.pick(LAST_NAMES);
		let domain = random.pick(DOMAINS);
		Person { first, last, domain }
	}

	fn name(&self) -> String {
		format!("{} {}", self.first, self.last)
	}

	fn address(&self, kind: Kind) -> String {
		match kind {
			Kind::Newsletter => format!("news@{}", self.domain),
			Kind::Receipt => format!("receipts@{}", self.domain),
			Kind::Notification => format!("no-reply@{}", self.domain),
			_ => format!("{}.{}@{}", self.first.to_lowercase(), self.last.to_lowercase(), self.domain),
		}
	}
}

/// One generated message. The ids are the spike's numbers, which the fingerprint hashes as the Swift spike does: `id`
/// and `thread_id` become the local keys of the message and the conversation, `mailbox_id` the mailbox's key, and the
/// server ids stored beside them are made from them (`server_id`, `thread_server_id`).
struct Draft {
	id: i64,
	thread_id: i64,
	mailbox_id: i64,
	folder: Folder,
	outbound: bool,
	from_name: String,
	from_addr: String,
	to_addr: String,
	subject: String,
	text: String,
	html: Option<String>,
	received_at: i64,
	read: bool,
	starred: bool,
	has_attachment: bool,
}

fn capitalized_first(text: &str) -> String {
	let mut characters = text.chars();
	match characters.next() {
		Some(first) => first.to_uppercase().collect::<String>() + characters.as_str(),
		None => String::new(),
	}
}

fn snippet_of(text: &str) -> String {
	text.replace('\n', " ").chars().take(160).collect()
}

pub fn seed(
	store: &Store,
	path: &std::path::Path,
	message_count: usize,
	mut progress: impl FnMut(usize),
) -> Result<Report> {
	let started = Instant::now();
	let mut random = SeededRandom::new(SEED);
	let now = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
	let mut next_message_id: i64 = 1;
	let mut next_thread_id: i64 = 1;
	let boxes = mailboxes();

	for mailbox in &boxes {
		store.conn.execute(
			"INSERT INTO mailbox (key, id, address, name, color, position) VALUES (?, ?, ?, ?, ?, ?)",
			params![mailbox.key, mailbox.id, mailbox.address, mailbox.name, mailbox.color, mailbox.key],
		)?;
		// Its folders, as a first sync records them from Mailbox/get (the JMAP id ends with the role).
		for (position, folder) in Folder::ALL.into_iter().enumerate() {
			store.conn.execute(
				"INSERT INTO folder (id, mailbox_key, role, name, list, position, complete) VALUES (?, ?, ?, ?, ?, ?, 1)",
				params![
					format!("{}~{}", mailbox.id, folder.role()),
					mailbox.key,
					folder.role(),
					folder.title(),
					folder.raw(),
					position as i64
				],
			)?;
		}
	}

	let mut produced = 0usize;
	let mut batch: Vec<Vec<Draft>> = Vec::new();
	let mut batch_size = 0usize;
	while produced < message_count {
		let thread = make_thread(&mut random, &boxes, next_thread_id, next_message_id, now, message_count - produced);
		next_thread_id += 1;
		next_message_id += thread.len() as i64;
		produced += thread.len();
		batch_size += thread.len();
		batch.push(thread);
		if batch_size >= 2500 {
			insert(&batch, store)?;
			batch.clear();
			batch_size = 0;
			progress(produced);
		}
	}
	if !batch.is_empty() {
		insert(&batch, store)?;
	}
	progress(produced);

	store.conn.execute_batch(
		"INSERT INTO message_fts(message_fts) VALUES('optimize');
		 ANALYZE;",
	)?;
	store.conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))?;
	let bytes = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
	Ok(Report { messages: produced, threads: next_thread_id - 1, seconds: started.elapsed().as_secs_f64(), bytes })
}

fn make_thread(
	random: &mut SeededRandom,
	boxes: &[MailboxInfo],
	thread_id: i64,
	first_message_id: i64,
	now: i64,
	limit: usize,
) -> Vec<Draft> {
	let roll = random.int(0, 99);
	let mailbox = if roll < 50 {
		&boxes[0]
	} else if roll < 80 {
		&boxes[1]
	} else {
		&boxes[2]
	};
	let kind_roll = random.int(0, 99);
	let kind = if mailbox.key == 2 {
		if kind_roll < 75 { Kind::Support } else { Kind::Notification }
	} else if kind_roll < 40 {
		Kind::Personal
	} else if kind_roll < 62 {
		Kind::Newsletter
	} else if kind_roll < 80 {
		Kind::Receipt
	} else {
		Kind::Notification
	};

	let folder_roll = random.int(0, 99);
	let mut folder = if folder_roll < 45 {
		Folder::Inbox
	} else if folder_roll < 83 {
		Folder::Archived
	} else if folder_roll < 92 {
		Folder::Sent
	} else if folder_roll < 96 {
		Folder::Spam
	} else {
		Folder::Trash
	};
	if folder == Folder::Sent && kind != Kind::Personal && kind != Kind::Support {
		folder = Folder::Archived;
	}
	if folder == Folder::Spam && (kind == Kind::Personal || kind == Kind::Support) {
		folder = Folder::Inbox;
	}

	let conversational = kind == Kind::Personal || kind == Kind::Support;
	let mut size: usize = if conversational { random.pick(&[1, 1, 2, 2, 3, 3, 4, 5, 6]) } else { 1 };
	size = size.min(limit);

	let person = Person::make(random);
	let me_name = "Michiel de Vries";
	let me_address = mailbox.address.clone();
	let topic = random.pick(TOPICS);
	let base_subject = match kind {
		Kind::Personal => capitalized_first(topic),
		Kind::Support => {
			let ticket = random.int(1000, 99999);
			format!("[#{ticket}] {}", random.pick(SUPPORT_SUBJECTS))
		}
		Kind::Newsletter => {
			let brand = random.pick(BRANDS);
			format!("{brand}: {}", random.pick(HEADLINES))
		}
		Kind::Receipt => {
			let shop = random.pick(SHOPS);
			format!("Your receipt from {shop} (invoice {})", random.int(10000, 99999))
		}
		Kind::Notification => random.pick(NOTIFICATIONS).to_string(),
	};

	let age = random.int(0, 730 * 24 * 60) * 60;
	let mut at = now - age;
	let starts_outbound = folder == Folder::Sent;
	let mut drafts: Vec<Draft> = Vec::with_capacity(size);
	let mut previous_text = String::new();
	for index in 0..size {
		let outbound = if conversational { (index % 2 == 0) == starts_outbound } else { false };
		let (from_name, from_addr) =
			if outbound { (me_name.to_string(), me_address.clone()) } else { (person.name(), person.address(kind)) };
		let to = if outbound { person.address(kind) } else { me_address.clone() };
		let subject = if index == 0 { base_subject.clone() } else { format!("Re: {base_subject}") };
		let count = if conversational { random.int(1, 4) } else { random.int(3, 6) };
		let text = corpus::paragraphs(random, topic, count) + "\n\n" + if outbound { "Michiel" } else { person.first };
		let html = match kind {
			Kind::Personal => {
				if random.chance(0.3) {
					None
				} else {
					Some(html_bodies::personal(&text, &previous_text, drafts.last().map(|d| d.from_name.as_str())))
				}
			}
			Kind::Support => Some(html_bodies::support(&text, &previous_text, &base_subject)),
			Kind::Newsletter => Some(html_bodies::newsletter(random, first_message_id, &base_subject, &text)),
			Kind::Receipt => Some(html_bodies::receipt(random, first_message_id, &base_subject, &text)),
			Kind::Notification => Some(html_bodies::notification(&text, &base_subject)),
		};
		let recent = now - at < 10 * 24 * 3600;
		let unread =
			!outbound && folder == Folder::Inbox && if recent { random.chance(0.5) } else { random.chance(0.02) };
		let starred = random.chance(0.03);
		let has_attachment = kind == Kind::Receipt || random.chance(0.08);
		previous_text = text.clone();
		drafts.push(Draft {
			id: first_message_id + index as i64,
			thread_id,
			mailbox_id: mailbox.key,
			folder,
			outbound,
			from_name,
			from_addr,
			to_addr: to,
			subject,
			text,
			html,
			received_at: at,
			read: !unread,
			starred,
			has_attachment,
		});
		at += random.int(5, 3 * 24 * 60) * 60;
		if at > now {
			at = now - random.int(0, 600);
		}
	}
	drafts
}

/// The name a Sent row shows: the first recipient's name, else address.
fn counterpart(to: &str) -> String {
	let first = to.split(',').next().unwrap_or_default().trim();
	match first.find('<') {
		Some(open) if open > 0 => first[..open].trim().to_string(),
		_ => first.trim_matches(['<', '>']).to_string(),
	}
}

fn insert(threads: &[Vec<Draft>], store: &Store) -> Result<()> {
	let transaction = store.conn.unchecked_transaction()?;
	{
		// Keys follow dates, as the sync gives them (the threads are generated one after another, not in date
		// order).
		let mut message = transaction.prepare_cached(&format!(
			"INSERT INTO message (key, id, mailbox_key, thread_id, folder, direction, from_name, from_addr, to_addr,
			   subject, snippet, received_at, read, starred, has_attachment, counterpart, body_state)
			 VALUES ({}, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, 1) RETURNING key",
			kite_core::schema::new_message_key_sql(1)
		))?;
		let mut body = transaction.prepare_cached("INSERT INTO body (message_key, html, text) VALUES (?, ?, ?)")?;
		let mut fts = transaction.prepare_cached(
			"INSERT INTO message_fts (rowid, subject, from_name, from_addr, snippet, body) VALUES (?, ?, ?, ?, ?, ?)",
		)?;
		let mut conversation = transaction.prepare_cached(
			"INSERT INTO conversation (key, mailbox_key, thread_id, folder, subject, sender, snippet, latest_at,
			   message_count, unread_count, starred, has_attachment)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
		)?;
		let mut hints = kite_core::schema::KeyHints::default();
		for thread in threads {
			let (Some(first), Some(last)) = (thread.first(), thread.last()) else { continue };
			let thread_id = thread_server_id(first.thread_id);
			for draft in thread {
				let snippet = snippet_of(&draft.text);
				let key: i64 = message.query_row(
					params![
						hints.start(draft.received_at),
						server_id(0xa0, draft.id),
						draft.mailbox_id,
						thread_id,
						draft.folder.raw(),
						if draft.outbound { "outbound" } else { "inbound" },
						draft.from_name,
						draft.from_addr,
						draft.to_addr,
						draft.subject,
						snippet,
						draft.received_at,
						draft.read,
						draft.starred,
						draft.has_attachment,
						if draft.outbound { counterpart(&draft.to_addr) } else { draft.from_name.clone() },
					],
					|row| row.get(0),
				)?;
				hints.taken(draft.received_at, key);
				body.execute(params![key, draft.html, draft.text])?;
				fts.execute(params![key, draft.subject, draft.from_name, draft.from_addr, snippet, draft.text])?;
			}
			// The clamp to "now" can put a later message before an earlier one, so the row shows the newest.
			let newest = thread.iter().max_by_key(|d| d.received_at).unwrap_or(last);
			let sender = match thread.iter().rev().find(|d| !d.outbound) {
				Some(inbound) => inbound.from_name.clone(),
				None => format!("To: {}", last.to_addr),
			};
			// Every message of a generated thread is in one folder, so a thread is one row.
			conversation.execute(params![
				first.thread_id,
				first.mailbox_id,
				thread_id,
				first.folder.raw(),
				first.subject,
				sender,
				snippet_of(&newest.text),
				newest.received_at,
				thread.len() as i64,
				thread.iter().filter(|d| !d.read).count() as i64,
				thread.iter().any(|d| d.starred),
				thread.iter().any(|d| d.has_attachment),
			])?;
		}
	}
	transaction.commit()
}

/// FNV-1a over every generated field (with a separator after each), for a fixed clock, without a database. The
/// Swift spike's generator, compiled with the same loop, prints the same number: that is how the two spikes are
/// known to seed identical mail. `kite-seed --fingerprint` prints it.
pub fn fingerprint(message_count: usize, now: i64) -> (usize, i64, u64) {
	let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
	let mut feed = |text: &str| {
		for byte in text.bytes() {
			hash ^= byte as u64;
			hash = hash.wrapping_mul(0x100_0000_01b3);
		}
		hash ^= 0x1f;
		hash = hash.wrapping_mul(0x100_0000_01b3);
	};
	let mut random = SeededRandom::new(SEED);
	let boxes = mailboxes();
	let (mut produced, mut next_message_id, mut next_thread_id) = (0usize, 1i64, 1i64);
	let flag = |value: bool| if value { "1" } else { "0" };
	while produced < message_count {
		let thread = make_thread(&mut random, &boxes, next_thread_id, next_message_id, now, message_count - produced);
		next_thread_id += 1;
		next_message_id += thread.len() as i64;
		produced += thread.len();
		for d in &thread {
			for field in [
				d.id.to_string().as_str(),
				&d.thread_id.to_string(),
				&d.mailbox_id.to_string(),
				d.folder.raw(),
				flag(d.outbound),
				&d.from_name,
				&d.from_addr,
				&d.to_addr,
				&d.subject,
				&d.text,
				d.html.as_deref().unwrap_or("nil"),
				&d.received_at.to_string(),
				flag(d.read),
				flag(d.starred),
				flag(d.has_attachment),
			] {
				feed(field);
			}
		}
	}
	(produced, next_thread_id - 1, hash)
}

#[cfg(test)]
mod tests {
	/// The spikes' published fingerprint (apps/macos-gpui-spike/README.md): the app benchmarks the same mail.
	#[test]
	fn seeds_the_spikes_mail() {
		let (messages, threads, hash) = super::fingerprint(50_000, 1_765_000_000);
		assert_eq!((messages, threads, format!("{hash:x}")), (50_000, 24_907, "6c4d7e54320d40ae".to_string()));
	}
}
