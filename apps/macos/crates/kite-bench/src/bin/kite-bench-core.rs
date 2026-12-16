//! kite-bench-core [--rounds 3] [--ranked] [--enforce]
//!
//! The UI-free half of the budgets, on any OS (CI's first layer runs it on Linux): opening the database and reading
//! the first screen, reading a thread and building the reader content, one FTS5 query per keystroke, and switching
//! lists. Records into timings.csv as its own run (kind=headless...) and prints that run's table.
//!
//! The search is the fast query (newest matches first, words of two letters or more), which phase 2 builds on;
//! `--ranked` also runs the spikes' bm25-ranked query for comparison (kind=headless-ranked, information only).
//! Then the app's own search (`kite_core::search::run`, kind=headless-app): the query with its operators, every
//! listed conversation's key and the first 60 rows, as the search thread does on each keystroke (PLAN.md 4.3); its
//! first round on a connection opened for it, as the app's first queries are, is kind=headless-app-first.
//! Then the Agenda (PLAN.md 7.6), on the seeded calendar (5,000 events, 500 series): a month grid and a week
//! expanded and laid out from the events the app holds around them (`calendar_expand`, the read itself as the
//! information row `calendar_read`). Last, a change saved on the server reaching the screen
//! (`calendar_remote_change`): the realtime word handed to the Agenda's sync task, which reads the change log from
//! an in-process server, writes it, and the week read and laid out again. Then new mail (`mail_new_message`): the
//! hub's `new_message` word handed to the sync engine, which reads the change log with the message from an in-process
//! server, writes it to a copy of the cache and tells it, and the Inbox read again (`kite_bench::mail_remote`).
//!
//! Between those, in rounds spread over the run (`round=` in the detail), the two writes ([`Deltas`]): applying a
//! delta (`delta_apply`), 200 changed messages written as the sync engine writes them (on its own thread), then
//! written back, so the database ends as it was; after each, the WAL is checkpointed outside the measured time, as
//! the engine does once it has announced a change (`checkpoint_ms` in the detail); and 200 changed events applied as
//! the sync task applies a page of the change log (`calendar_delta_apply`), each followed by the week on screen read
//! and laid out again, as the view does once told, then 200 more, so the next run starts from rows that differ
//! again. The rounds run where no read after them shares a connection with an earlier one (a write empties
//! every other connection's page cache, which would make the next read a cold one), at least [`ROUND_GAP`] apart.
//! Their budgets look at the median of the rounds' p95s (`results::summarize`): a busy runner's disk stalls for a
//! stretch, which covers several samples taken back to back, so it decides one round at most, while a real slowdown
//! moves every round. The calendar writes also record how long each sample waited (`wait_ms`, from the thread's CPU
//! time), and their budget holds the work apart from the whole time (`results::WAIT_ALLOWANCE`). When a round is over
//! its budget, its slowest samples are printed with their detail (`write_ms` and `wait_ms` tell a stalled disk from a
//! slow layout).
//!
//! Then Drive (PLAN.md 7.6), on the seeded folder of 10,000 items: read from the cache as the view reads it
//! with what sorting needs (`drive_read`, information), and sorted by each column both ways (`drive_sort`); then
//! three changes waiting for the server (a rename, one moved in, one to the Trash) laid over it and sorted again, as
//! the view does on every change (`drive_overlay`); last, a 2 GB file uploaded by the upload engine to an
//! in-process Drive, with the most memory in use meanwhile (`drive_upload_memory_mb`, counted by the allocator).
//! `--enforce` exits 1 when a row of this run is over its budget.

use std::collections::HashSet;
use std::path::Path;

use std::sync::Arc;
use std::time::{Duration, Instant};

use kite_bench::results::{self, Verdict};
use kite_core::calendar::layout::{Period, View};
use kite_core::calendar::screen::{self, Screen};
use kite_core::calendar::{self, Zone};
use kite_core::jmap::EmailSummary;
use kite_core::models::{Folder, ListScope};
use kite_core::outbox::{MAIL_MOVE, Outbox};
use kite_core::store::{SearchMode, Store};
use kite_core::timing::{Metric, Span, TimingLog};
use kite_core::{machine, paths, reader_text, search, thread_html};

/// Counts the heap for Drive's upload budget.
#[global_allocator]
static ALLOCATOR: kite_bench::upload_memory::Counting = kite_bench::upload_memory::Counting;

const QUERIES: [&str; 5] = ["invoice", "kite launch", "meeting notes", "refund", "rotterdam shipment"];
/// The app's search with its operators, typed after the plain queries.
const OPERATOR_QUERIES: [&str; 4] = ["from:anna invoice", "is:unread refund", "subject:launch", "has:attachment notes"];

fn main() {
	let mut rounds = 3;
	let mut ranked = false;
	let mut enforce = false;
	let mut arguments = std::env::args().skip(1);
	while let Some(argument) = arguments.next() {
		match argument.as_str() {
			"--rounds" => match arguments.next().and_then(|v| v.parse::<usize>().ok()).filter(|n| *n > 0) {
				Some(n) => rounds = n,
				None => {
					eprintln!("--rounds needs a whole number above 0");
					std::process::exit(2);
				}
			},
			"--ranked" => ranked = true,
			"--enforce" => enforce = true,
			"-h" | "--help" => {
				println!(
					"usage: kite-bench-core [--rounds N] [--ranked] [--enforce]   (database: {})",
					paths::bench_database().display()
				);
				return;
			}
			other => {
				eprintln!("unknown argument {other}; try --help");
				std::process::exit(2);
			}
		}
	}
	let path = paths::bench_database();
	if !path.exists() {
		eprintln!("No database at {}. Seed it first: cargo run --release --bin kite-seed", path.display());
		std::process::exit(1);
	}
	let log = TimingLog::new();
	// No window, so no display rate: the report takes the Machine line of a windowed run when there is one.
	log.record_name("machine", 0.0, &(machine::summary() + ";headless=1"));

	let mut deltas = Deltas::new(&path, rounds);

	// Opening the database and reading the first screen, as the launch path does (a new connection each time).
	for _ in 0..20 * rounds {
		let span = Span::begin();
		let store = Store::open(&path, true).expect("open");
		let mailboxes = store.mailboxes().expect("mailboxes");
		let ids = store.conversation_ids(&ListScope::folder(Folder::Inbox, None)).expect("ids");
		let rows = store.conversations(&ids[..ids.len().min(60)]).expect("rows");
		let ms = span.elapsed_ms();
		log.record(
			Metric::DbOpen,
			ms,
			&format!("kind=headless;mailboxes={};ids={};rows={}", mailboxes.len(), ids.len(), rows.len()),
		);
	}

	// Before the connection the reads below share is opened.
	deltas.due(1, &log);

	let store = Store::open(&path, true).expect("open");
	let messages = store.message_count().unwrap_or(0);
	let counts = store.counts().expect("counts");
	let conversations: i64 = Folder::ALL.iter().map(|folder| counts.total(None, *folder)).sum();
	log.record_name("dataset", messages as f64, &format!("conversations={conversations}"));

	// Switching lists: every folder, all mailboxes and each mailbox, ids plus the first screen of rows.
	let mailboxes = store.mailboxes().expect("mailboxes");
	for _ in 0..rounds {
		for folder in Folder::ALL {
			let scopes = std::iter::once(None).chain(mailboxes.iter().map(|m| Some(m.key)));
			for mailbox_key in scopes {
				let span = Span::begin();
				let ids = store.conversation_ids(&ListScope::folder(folder, mailbox_key)).expect("ids");
				let rows = store.conversations(&ids[..ids.len().min(60)]).expect("rows");
				log.record(
					Metric::ViewSwitch,
					span.elapsed_ms(),
					&format!("kind=headless;folder={};ids={};rows={}", folder.raw(), ids.len(), rows.len()),
				);
			}
		}
	}

	// Opening conversations: 200 spread over the inbox, the thread read plus the native blocks (what a GPUI reader
	// draws), and separately plus the HTML document (what the WKWebView reader loads).
	let inbox = store.conversation_ids(&ListScope::folder(Folder::Inbox, None)).expect("ids");
	let step = (inbox.len() / 200).max(1);
	for _ in 0..rounds {
		for id in inbox.iter().step_by(step).take(200) {
			let span = Span::begin();
			let thread = store.thread(*id).expect("thread");
			let doc = reader_text::build(*id, &thread);
			log.record(
				Metric::ThreadOpenData,
				span.elapsed_ms(),
				&format!(
					"kind=headless-native;messages={};blocks={}",
					thread.len(),
					doc.messages.iter().map(|m| m.blocks.len()).sum::<usize>()
				),
			);
			let span = Span::begin();
			let thread = store.thread(*id).expect("thread");
			let html = thread_html::document(&thread);
			log.record(
				Metric::ThreadOpenData,
				span.elapsed_ms(),
				&format!("kind=headless-html;messages={};html_kb={}", thread.len(), html.len() / 1024),
			);
		}
	}

	// Searching as typed, one prefix per keystroke, every mailbox, 300 conversations at most.
	let mut modes = vec![(SearchMode::Fast, "headless-fast")];
	if ranked {
		modes.push((SearchMode::Shared, "headless-ranked"));
	}
	for (mode, kind) in modes {
		for _ in 0..rounds {
			for query in QUERIES {
				let mut typed = String::new();
				for character in query.chars() {
					typed.push(character);
					if typed.trim().is_empty() {
						continue;
					}
					let span = Span::begin();
					let hits = store.search_with(mode, &typed, None, 300).expect("search");
					log.record(
						Metric::SearchQuery,
						span.elapsed_ms(),
						&format!("kind={kind};hits={};chars={}", hits.len(), typed.trim().chars().count()),
					);
				}
			}
		}
	}

	// The app's search: the same keystrokes and the operators, through the search thread's one call. The first round
	// runs on a connection of its own, opened for it, as the search thread's first queries do: nothing compiled yet
	// and SQLite's page cache empty (the OS keeps the file's pages, as it does for the app right after a sync). It is
	// its own kind, so the warm rounds after it do not average it away.
	for round in 0..=rounds {
		let fresh;
		let (store, kind) = if round == 0 {
			fresh = Store::open(&path, true).expect("open");
			(&fresh, "headless-app-first")
		} else {
			(&store, "headless-app")
		};
		for query in QUERIES.iter().chain(&OPERATOR_QUERIES) {
			let mut typed = String::new();
			for character in query.chars() {
				typed.push(character);
				if search::SearchQuery::parse(&typed).is_empty() {
					continue;
				}
				let request = search::SearchRequest {
					generation: 0,
					revision: 0,
					text: typed.clone(),
					scope: search::SearchScope { mailbox_key: None, folder: None },
					extra_ids: Vec::new(),
				};
				let span = Span::begin();
				let results = search::run(store, &request).expect("search");
				log.record(
					Metric::SearchQuery,
					span.elapsed_ms(),
					&format!(
						"kind={kind};hits={};rows={};chars={};q={}",
						results.keys.len(),
						results.rows.len(),
						typed.trim().chars().count(),
						typed.replace(' ', "_")
					),
				);
			}
		}
	}

	// The shared connection is not read again.
	deltas.due(2, &log);
	let calendar = measure_calendar(&path, rounds, &log);
	deltas.due(STOPS, &log);
	drop(deltas);
	if calendar {
		kite_bench::remote::measure(&path, rounds, &log);
	}
	kite_bench::mail_remote::measure(&path, rounds, &log);
	measure_drive(&path, rounds, &log);
	kite_bench::upload_memory::measure(&paths::bench_directory(), rounds, &log);

	println!();
	let csv = std::fs::read_to_string(paths::timings()).unwrap_or_else(|error| {
		eprintln!("Could not read {}: {error}", paths::timings().display());
		std::process::exit(1);
	});
	let samples = results::parse(&csv);
	let runs: HashSet<String> = [log.run_id.clone()].into();
	print!("{}", results::render(&samples, Some(&runs)));
	print!("{}", results::slow_rounds(&samples, Some(&runs), 5));
	if enforce {
		if log.lost_measurements() || !samples.iter().any(|sample| runs.contains(&sample.run)) {
			eprintln!("\nSome measurements of this run were not saved, so its budgets cannot be checked.");
			std::process::exit(1);
		}
		let failed: Vec<String> = results::summarize(&samples, Some(&runs))
			.into_iter()
			// The ranked query is the spikes' reference, not the app's; it is known to be over budget.
			.filter(|row| row.verdict == Verdict::Fail && !row.key.contains("ranked"))
			.map(|row| format!("{}: {} ms, budget {}", row.key, results::format(row.judged()), row.budget))
			.collect();
		if !failed.is_empty() {
			eprintln!("\nOver budget:\n- {}", failed.join("\n- "));
			std::process::exit(1);
		}
	}
}

/// How many points of the run [`Deltas::due`] is called at: the rounds are spread evenly over them.
const STOPS: usize = 3;
/// The least time between the end of a round and the start of the next.
const ROUND_GAP: Duration = Duration::from_secs(1);

/// The two writes, in `rounds` rounds spread over the run rather than back to back (see the module's comment).
struct Deltas<'a> {
	path: &'a Path,
	rounds: usize,
	/// Rounds measured so far.
	done: usize,
	/// When the last round ended.
	ended: Option<Instant>,
	/// The calendar to write, when the database has one: the seeded rows, the zone and the day on screen.
	calendar: Option<(Vec<serde_json::Value>, Zone, chrono::NaiveDate)>,
}

impl<'a> Deltas<'a> {
	/// Messages applied a round (each written back as well).
	const MAIL_BATCHES: usize = 10;
	/// Conversations archived a round (each moved back as well).
	const TRIAGE_ACTIONS: usize = 20;
	/// Calendar changes applied a round (each written back as well): 40 samples, so a round's p95 does not rest on
	/// its slowest one.
	const CALENDAR_CHANGES: usize = 20;

	fn new(path: &'a Path, rounds: usize) -> Deltas<'a> {
		let reader = Store::open(path, true).expect("open");
		let calendar = (calendar::store::count(&reader.conn).unwrap_or(0) > 0).then(|| {
			let zone = Zone::system();
			let now = kite_core::dates::now() * 1000;
			(kite_bench::calendar::rows(now), zone, calendar::layout::date_of(zone, now))
		});
		Deltas { path, rounds, done: 0, ended: None, calendar }
	}

	/// Measures the rounds due once `stop` of the [`STOPS`] points of the run is reached.
	fn due(&mut self, stop: usize, log: &TimingLog) {
		while self.done < (stop * self.rounds).div_ceil(STOPS) {
			if let Some(ended) = self.ended {
				std::thread::sleep(ROUND_GAP.saturating_sub(ended.elapsed()));
			}
			let writer = Store::open(self.path, false).expect("open for writing");
			self.mail(&writer, log);
			self.triage(&writer, log);
			if let Some((rows, zone, today)) = &self.calendar {
				calendar_round(&writer, rows, *zone, *today, self.done, log);
			}
			self.done += 1;
			self.ended = Some(Instant::now());
		}
	}

	/// 200 messages spread over the database, as the server would describe them after a change elsewhere (read and
	/// starred flipped, a quarter moved between Inbox and Archive), applied in one batch; then the original state
	/// applied back. Both count. Changes to the indexed text (subject, sender, preview) are rare in a delta and not
	/// part of it.
	fn mail(&self, writer: &Store, log: &TimingLog) {
		let targets = writer.targets().expect("targets");
		let pending = kite_core::outbox::PendingMail::default();
		for batch_index in 0..Self::MAIL_BATCHES {
			let picked = self.done * Self::MAIL_BATCHES + batch_index;
			let mut statement = writer
				.conn
				.prepare(
					"SELECT m.id, m.thread_id, f.id, m.read, m.starred, m.from_name, m.from_addr, m.to_addr, m.counterpart,
					   m.subject, m.received_at, m.snippet, m.has_attachment, m.size
					 FROM message m JOIN folder f ON f.mailbox_key = m.mailbox_key AND f.list = m.folder
					 WHERE m.key % 499 = ?1 LIMIT 200",
				)
				.expect("select");
			let original: Vec<EmailSummary> = statement
				.query_map([picked as i64 % 499], |row| {
					Ok(EmailSummary {
						id: row.get(0)?,
						thread_id: row.get(1)?,
						mailbox_id: row.get(2)?,
						seen: row.get(3)?,
						flagged: row.get(4)?,
						from_name: row.get(5)?,
						from_addr: row.get(6)?,
						to: row.get(7)?,
						to_first: row.get(8)?,
						subject: row.get(9)?,
						received_at: row.get(10)?,
						preview: row.get(11)?,
						has_attachment: row.get(12)?,
						size: row.get(13)?,
					})
				})
				.expect("rows")
				.collect::<Result<_, _>>()
				.expect("rows");
			let changed: Vec<EmailSummary> = original
				.iter()
				.cloned()
				.enumerate()
				.map(|(index, mut email)| {
					email.seen = !email.seen;
					email.flagged = !email.flagged;
					// A quarter archived (or moved back to the Inbox), which moves their conversations between lists.
					if index % 4 == 0
						&& let Some(folder) = email.mailbox_id.take()
					{
						email.mailbox_id = Some(match folder.strip_suffix("~inbox") {
							Some(mailbox) => format!("{mailbox}~archive"),
							None => folder.replace("~archive", "~inbox"),
						});
					}
					email
				})
				.collect();
			for (batch, label) in [(&changed, "changed"), (&original, "restored")] {
				let span = Span::begin();
				let applied = writer.apply_summaries(batch, &targets, &pending).expect("apply");
				let elapsed = span.elapsed_ms();
				// The engine checkpoints once the change is announced (`Engine::sync`): its time is in the detail.
				let checkpoint = Span::begin();
				writer.checkpoint().expect("checkpoint");
				log.record(
					Metric::DeltaApply,
					elapsed,
					&format!(
						"kind=headless;round={};messages={};updated={};step={label};checkpoint_ms={:.1}",
						self.done,
						batch.len(),
						applied.updated,
						checkpoint.elapsed_ms()
					),
				);
			}
		}
	}
}

impl Deltas<'_> {
	/// A conversation of the inbox archived as the engine archives it (`Engine::mail_action`): its messages read, the
	/// move worked out, queued in the outbox and made in the cache in one transaction; then moved back the same way
	/// (which also takes the outbox row out again: a change and its opposite cancel). Both count (`mail_action_apply`).
	fn triage(&self, writer: &Store, log: &TimingLog) {
		let outbox_path = self.path.with_extension("bench-outbox.sqlite");
		let outbox = Outbox::open(&outbox_path).expect("outbox");
		let inbox = writer.conversation_ids(&ListScope::folder(Folder::Inbox, None)).expect("ids");
		let step = (inbox.len() / (Self::TRIAGE_ACTIONS * self.rounds).max(1)).max(1);
		let now = kite_core::dates::now();
		for index in 0..Self::TRIAGE_ACTIONS {
			let Some(&key) = inbox.get((self.done * Self::TRIAGE_ACTIONS + index) * step % inbox.len().max(1)) else {
				return;
			};
			let mut moved = Vec::new();
			for (label, list) in [("archive", Folder::Archived.raw()), ("back", Folder::Inbox.raw())] {
				let span = Span::begin();
				let touched = if moved.is_empty() {
					writer.conversation_messages(&[key], false).expect("messages")
				} else {
					moved.iter().filter_map(|id: &String| writer.message_state(id).ok().flatten()).collect()
				};
				let planned = writer.plan_moves(&touched, list).expect("plan");
				let changes: Vec<_> =
					planned.changes.iter().map(|(id, from, to)| (id.clone(), to.clone(), from.clone())).collect();
				// As the engine: the cache's write notes what the outbox does not hold yet, cleared once it does.
				let note: Vec<String> = planned.changes.iter().map(|(id, _, _)| id.clone()).collect();
				writer.move_local(&planned.moves, &note).expect("move");
				outbox.queue_field(MAIL_MOVE, &changes, now).expect("queue");
				writer.clear_unqueued(&note).expect("note");
				let elapsed = span.elapsed_ms();
				writer.checkpoint().expect("checkpoint");
				log.record(
					Metric::MailActionApply,
					elapsed,
					&format!("kind=headless;round={};messages={};step={label}", self.done, planned.moves.len()),
				);
				moved = planned.changes.into_iter().map(|(id, _, _)| id).collect();
			}
		}
		drop(outbox);
		for suffix in ["", "-wal", "-shm"] {
			std::fs::remove_file(format!("{}{suffix}", outbox_path.display())).ok();
		}
	}
}

/// The Agenda's grid: its expansion and layout. Whether the database has a calendar.
fn measure_calendar(path: &Path, rounds: usize, log: &TimingLog) -> bool {
	let store = Store::open(path, true).expect("open");
	let events = calendar::store::count(&store.conn).unwrap_or(0);
	if events == 0 {
		eprintln!("The benchmark database has no calendar; seed it again (kite-seed) to measure the Agenda.");
		return false;
	}
	let zone = Zone::system();
	let now = kite_core::dates::now() * 1000;
	let today = calendar::layout::date_of(zone, now);
	for _ in 0..rounds {
		// Two months back to three ahead, each read as the app reads around the period on screen.
		for months in -2..=3 {
			for view in [View::Month, View::Week] {
				let anchor = calendar::layout::add_months(today, months);
				let period =
					Period::new(view, if view == View::Week { anchor + chrono::Duration::days(10) } else { anchor });
				let (start, end) = screen::span(zone, &period);
				let span = Span::begin();
				let held = Arc::new(calendar::store::events_in_range(&store.conn, start, end).expect("events"));
				log.record_name(
					"calendar_read",
					span.elapsed_ms(),
					&format!("kind=headless;events={};view={}", held.len(), view.name().to_lowercase()),
				);
				for _ in 0..10 {
					let span = Span::begin();
					let built = Screen::build(held.clone(), zone, period);
					let ms = span.elapsed_ms();
					log.record(
						Metric::CalendarExpand,
						ms,
						&format!(
							"kind=headless-{};events={};occurrences={}",
							view.name().to_lowercase(),
							held.len(),
							built.occurrences.len()
						),
					);
				}
			}
		}
	}
	true
}

/// One round of a page of the change log applied (`round` of [`Deltas`]): [`Deltas::CALENDAR_CHANGES`] pages of 200
/// changed events, each written back.
fn calendar_round(
	writer: &Store,
	rows: &[serde_json::Value],
	zone: Zone,
	today: chrono::NaiveDate,
	round: usize,
	log: &TimingLog,
) {
	for change in 0..Deltas::CALENDAR_CHANGES {
		let moved = kite_bench::calendar::changed(rows, round * Deltas::CALENDAR_CHANGES + change);
		let back: Vec<serde_json::Value> =
			rows.iter().filter(|row| moved.iter().any(|m| m["id"] == row["id"])).cloned().collect();
		for (batch, label) in [(&moved, "changed"), (&back, "restored")] {
			let span = Span::begin();
			let cpu = kite_core::timing::thread_cpu_ms();
			let transaction = writer.conn.unchecked_transaction().expect("transaction");
			let written = calendar::sync::apply_changes(&transaction, batch, &[]).expect("apply");
			transaction.commit().expect("commit");
			let write_ms = span.elapsed_ms();
			// The UI's part: the view is told and lays its week out from the cache again.
			let shown = show_week(writer, zone, today);
			let elapsed = span.elapsed_ms();
			// What of it this thread did not run (all of the work is on it): waiting on the disk or for a CPU. The
			// budget holds the rest, the work (`results::summarize`).
			let wait_ms = (elapsed - (kite_core::timing::thread_cpu_ms() - cpu)).max(0.0);
			writer.checkpoint().expect("checkpoint");
			log.record(
				Metric::CalendarDeltaApply,
				elapsed,
				&format!(
					"kind=headless;round={round};events={};written={written};step={label};write_ms={write_ms:.1};\
					 wait_ms={wait_ms:.1};occurrences={shown}",
					batch.len()
				),
			);
		}
	}
}

/// The week the Agenda opens on, read from the cache and laid out, as the view does first once told of a change
/// (the period on screen alone; the months around it, which keep moving on instant, follow in a read of their own).
/// Its occurrences.
fn show_week(store: &Store, zone: Zone, today: chrono::NaiveDate) -> usize {
	let period = Period::new(View::Week, today);
	let (start, end) = period.range(zone);
	let held = Arc::new(calendar::store::events_in_range(&store.conn, start, end).expect("events"));
	Screen::build(held, zone, period).occurrences.len()
}

/// Drive's budget: the folder of 10,000 items sorted by each column, both ways, from the rows the view holds (read
/// with their ranks by name and owner, as the view reads them off the UI thread).
fn measure_drive(path: &Path, rounds: usize, log: &TimingLog) {
	use kite_core::drive::sort::{self, Column, Order};
	use kite_core::drive::{Place, store as drive_store};
	let store = Store::open(path, true).expect("open");
	let place = Place::Folder(kite_bench::drive::FOLDER_ID.into());
	let span = Span::begin();
	let Some(listing) = drive_store::listing(&store.conn, &place).expect("the folder") else {
		eprintln!("The benchmark database has no Drive; seed it again (kite-seed) to measure Drive.");
		return;
	};
	// As the view reads a list: the rows, then what sorting them needs.
	let ranks = sort::Ranks::new(&listing.items);
	log.record_name("drive_read", span.elapsed_ms(), &format!("kind=headless;items={}", listing.items.len()));
	for _ in 0..rounds {
		for column in Column::ALL {
			for descending in [false, true] {
				let span = Span::begin();
				let order = sort::sorted(&listing.items, &ranks, Order { column, descending });
				let ms = span.elapsed_ms();
				assert_eq!(order.len(), listing.items.len());
				log.record(
					Metric::DriveSort,
					ms,
					&format!(
						"kind=headless;items={};column={};descending={descending}",
						listing.items.len(),
						column.title().to_lowercase()
					),
				);
			}
		}
	}
	// Changes under way, laid over the folder as the view lays them: a rename, one moved in, one to the Trash.
	use kite_core::drive::edit::{self, Edit};
	let (Some(first), Some(last)) = (listing.items.first(), listing.items.last()) else { return };
	let renamed =
		kite_core::drive::Item { name: "Renamed.pdf".into(), name_folded: "renamed.pdf".into(), ..first.clone() };
	let trashed = kite_core::drive::Item { trashed_at: Some(1), ..last.clone() };
	let moved_in = kite_core::drive::Item {
		id: "drv_bench_moved".into(),
		parent_id: Some(kite_bench::drive::FOLDER_ID.into()),
		..first.clone()
	};
	let edits = [
		Edit { serial: 1, id: renamed.id.clone(), after: Some(renamed), confirmed_at: None },
		Edit { serial: 2, id: trashed.id.clone(), after: Some(trashed), confirmed_at: None },
		Edit { serial: 3, id: moved_in.id.clone(), after: Some(moved_in), confirmed_at: None },
	];
	let order = Order { column: Column::Name, descending: false };
	for _ in 0..rounds {
		for count in 1..=edits.len() {
			let span = Span::begin();
			let laid = edit::relist(&listing.items, &ranks, &place, &edits[..count], order);
			let ms = span.elapsed_ms();
			let rows = laid.map_or(0, |(_, _, rows)| rows.len());
			log.record(
				Metric::DriveOverlay,
				ms,
				&format!("kind=headless;items={};changes={count};rows={rows}", listing.items.len()),
			);
		}
	}
}
