//! kite-gpui-seed [--count 50000] [--fingerprint]
//! Deletes the spike database (only the spike's own file, in KITE_GPUI_SPIKE_DIR or the default folder) and seeds it
//! with the same synthetic mail as the Swift spike's kite-spike-seed.

use kite_spike_core::{generator, paths, store::Store};

fn main() {
	let mut count: usize = 50_000;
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
			"--fingerprint" => {
				// Same clock as the Swift check, so the dates (and the hash) do not depend on today.
				let (messages, threads, hash) = generator::fingerprint(count, 1_765_000_000);
				println!("rust messages={messages} threads={threads} fnv={hash:x}");
				return;
			}
			"-h" | "--help" => {
				println!(
					"usage: kite-gpui-seed [--count N]   (default 50000; database: {})",
					paths::database().display()
				);
				return;
			}
			other => {
				eprintln!("unknown argument {other}; try --help");
				std::process::exit(2);
			}
		}
	}
	if let Err(error) = paths::ensure_directory() {
		eprintln!("Could not create {}: {error}", paths::directory().display());
		std::process::exit(1);
	}
	let path = paths::database();
	for suffix in ["", "-wal", "-shm"] {
		let _ = std::fs::remove_file(format!("{}{suffix}", path.display()));
	}
	println!("Seeding {count} messages into {}", path.display());
	let result = Store::open(&path, false)
		.and_then(|store| generator::seed(&store, &path, count, |done| println!("  {done} / {count}")));
	match result {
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
