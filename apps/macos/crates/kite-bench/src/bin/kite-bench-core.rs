//! kite-bench-core [--rounds 3] [--ranked] [--enforce]
//!
//! The UI-free half of the budgets, on any OS (CI's first layer runs it on Linux): opening the database and reading
//! the first screen, reading a thread and building the reader content, one FTS5 query per keystroke, and switching
//! lists. Records into timings.csv as its own run (kind=headless...) and prints that run's table.
//!
//! The search is the fast query (newest matches first, words of two letters or more), which phase 2 builds on;
//! `--ranked` also runs the spikes' bm25-ranked query for comparison (kind=headless-ranked, information only).
//! `--enforce` exits 1 when a row of this run is over its budget.

use std::collections::HashSet;

use kite_bench::results::{self, Verdict};
use kite_core::models::{Folder, ListScope};
use kite_core::store::{SearchMode, Store};
use kite_core::timing::{Metric, Span, TimingLog};
use kite_core::{machine, paths, reader_text, thread_html};

const QUERIES: [&str; 5] = ["invoice", "kite launch", "meeting notes", "refund", "rotterdam shipment"];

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

	// Opening the database and reading the first screen, as the launch path does (a new connection each time).
	for _ in 0..20 * rounds {
		let span = Span::begin();
		let store = Store::open(&path, true).expect("open");
		let mailboxes = store.mailboxes().expect("mailboxes");
		let ids = store.conversation_ids(ListScope { folder: Folder::Inbox, mailbox_key: None }).expect("ids");
		let rows = store.conversations(&ids[..ids.len().min(60)]).expect("rows");
		let ms = span.elapsed_ms();
		log.record(
			Metric::DbOpen,
			ms,
			&format!("kind=headless;mailboxes={};ids={};rows={}", mailboxes.len(), ids.len(), rows.len()),
		);
	}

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
				let ids = store.conversation_ids(ListScope { folder, mailbox_key }).expect("ids");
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
	let inbox = store.conversation_ids(ListScope { folder: Folder::Inbox, mailbox_key: None }).expect("ids");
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

	println!();
	let csv = std::fs::read_to_string(paths::timings()).unwrap_or_else(|error| {
		eprintln!("Could not read {}: {error}", paths::timings().display());
		std::process::exit(1);
	});
	let samples = results::parse(&csv);
	let runs: HashSet<String> = [log.run_id.clone()].into();
	print!("{}", results::render(&samples, Some(&runs)));
	if enforce {
		if log.lost_measurements() || !samples.iter().any(|sample| runs.contains(&sample.run)) {
			eprintln!("\nSome measurements of this run were not saved, so its budgets cannot be checked.");
			std::process::exit(1);
		}
		let failed: Vec<String> = results::summarize(&samples, Some(&runs))
			.into_iter()
			// The ranked query is the spikes' reference, not the app's; it is known to be over budget.
			.filter(|row| row.verdict == Verdict::Fail && !row.key.contains("ranked"))
			.map(|row| format!("{}: p95 {} ms, budget {}", row.key, results::format(row.p95), row.budget))
			.collect();
		if !failed.is_empty() {
			eprintln!("\nOver budget:\n- {}", failed.join("\n- "));
			std::process::exit(1);
		}
	}
}
