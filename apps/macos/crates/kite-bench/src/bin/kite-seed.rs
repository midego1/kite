//! kite-seed [--count 50000] [--fingerprint] [--account]
//! Deletes the benchmark database (only that file, in KITE_BENCH_DIR or the default folder) and seeds it with the
//! spikes' synthetic mail. `--account` seeds a listed account's cache in the app's data folder instead
//! (`KITE_DATA_DIR`, which must be set): what the launch benchmark (scripts/bench.sh) opens, so it measures the first
//! rows from the cache as a returning person sees them. Either way the database also gets the benchmark's calendar
//! (5,000 events, 500 series, around today: `kite_bench::calendar`) and Drive (10,000 items in one folder:
//! `kite_bench::drive`; for an account, with one file downloaded to its cache for Quick Look).

use kite_bench::{calendar, drive, generator};
use kite_core::account::{AccountRecord, save_accounts};
use kite_core::{paths, store};

fn main() {
	let mut count: usize = 50_000;
	let mut fingerprint = false;
	let mut account = false;
	let mut arguments = std::env::args().skip(1);
	while let Some(argument) = arguments.next() {
		match argument.as_str() {
			"--count" => match arguments.next().and_then(|v| v.parse::<usize>().ok()) {
				Some(value) if value > 0 => count = value,
				_ => {
					eprintln!("--count needs a positive number");
					std::process::exit(2);
				}
			},
			"--fingerprint" => fingerprint = true,
			"--account" => account = true,
			"-h" | "--help" => {
				println!(
					"usage: kite-seed [--count N] [--fingerprint]   (default 50000; database: {})",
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
	if fingerprint {
		// A fixed clock, so the dates (and the hash) do not depend on today.
		let (messages, threads, hash) = generator::fingerprint(count, 1_765_000_000);
		println!("rust messages={messages} threads={threads} fnv={hash:x}");
		return;
	}
	let mut drive_cache = None;
	let path = if account {
		if std::env::var_os("KITE_DATA_DIR").is_none() {
			eprintln!("--account writes into the app's data folder: set KITE_DATA_DIR to a scratch folder");
			std::process::exit(2);
		}
		let record = AccountRecord::new("https://bench.invalid", "bench@example.com", 0);
		if let Err(error) = save_accounts(std::slice::from_ref(&record)) {
			eprintln!("Could not write the account list: {error}");
			std::process::exit(1);
		}
		drive_cache = paths::drive_cache(&record.id);
		if let Some(cache) = &drive_cache {
			let _ = std::fs::remove_dir_all(cache);
		}
		record.database()
	} else {
		paths::bench_database()
	};
	if let Err(error) = paths::ensure_parent(&path) {
		eprintln!("Could not create the folder of {}: {error}", path.display());
		std::process::exit(1);
	}
	store::remove_database(&path);
	println!("Seeding {count} messages into {}", path.display());
	let store = match store::Store::open(&path, false) {
		Ok(store) => store,
		Err(error) => {
			eprintln!("Could not create the database: {error}");
			std::process::exit(1);
		}
	};
	match generator::seed(&store, &path, count, |done| println!("  {done} / {count}")) {
		Ok(report) => println!(
			"Done: {} messages in {} threads, {:.1} s, {:.0} MB",
			report.messages,
			report.threads,
			report.seconds,
			report.bytes as f64 / 1_048_576.0
		),
		Err(error) => {
			eprintln!("Seeding failed: {error}");
			std::process::exit(1);
		}
	}
	let now_ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64);
	match calendar::seed(&store.conn, now_ms) {
		Ok(events) => println!("Calendar: {events} events ({} series)", calendar::SERIES),
		Err(error) => {
			eprintln!("Seeding the calendar failed: {error}");
			std::process::exit(1);
		}
	}
	match drive::seed(&store.conn, now_ms, drive_cache.as_deref()) {
		Ok(items) => println!("Drive: {items} items ({} in {})", drive::FOLDER_ITEMS, drive::FOLDER_NAME),
		Err(error) => {
			eprintln!("Seeding Drive failed: {error}");
			std::process::exit(1);
		}
	}
}
