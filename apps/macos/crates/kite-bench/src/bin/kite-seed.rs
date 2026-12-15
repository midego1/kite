//! kite-seed [--count 50000] [--fingerprint]
//! Deletes the benchmark database (only that file, in KITE_BENCH_DIR or the default folder) and seeds it with the
//! spikes' synthetic mail.

use kite_bench::generator;
use kite_core::{paths, store};

fn main() {
	let mut count: usize = 50_000;
	let mut fingerprint = false;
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
	let path = paths::bench_database();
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
}
