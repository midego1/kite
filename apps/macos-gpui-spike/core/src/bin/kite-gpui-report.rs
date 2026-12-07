//! kite-gpui-report [--last N] [--reset]
//! Prints the timing table from timings.csv, in the Swift spike's format. --last N keeps only the newest N runs;
//! --reset deletes the log.

use kite_spike_core::{paths, results};

fn main() {
	let mut last: Option<usize> = None;
	let mut arguments = std::env::args().skip(1);
	while let Some(argument) = arguments.next() {
		match argument.as_str() {
			"--last" => last = arguments.next().and_then(|v| v.parse().ok()),
			"--reset" => {
				let _ = std::fs::remove_file(paths::timings());
				println!("Deleted {}", paths::timings().display());
				return;
			}
			"-h" | "--help" => {
				println!("usage: kite-gpui-report [--last N] [--reset]   (log: {})", paths::timings().display());
				return;
			}
			other => {
				eprintln!("unknown argument {other}; try --help");
				std::process::exit(2);
			}
		}
	}
	let Ok(csv) = std::fs::read_to_string(paths::timings()) else {
		println!("No timings yet at {}. Run the app (or scripts/bench.sh) first.", paths::timings().display());
		std::process::exit(1);
	};
	let samples = results::parse(&csv);
	let runs = last.map(|count| results::last_runs(&samples, count));
	print!("{}", results::render(&samples, runs.as_ref()));
}
