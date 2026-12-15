//! kite-report [--last N] [--reset] [--log FILE] [--enforce]
//! kite-report --compare BASE.csv HEAD.csv [--max-regression 25] [--floor 1]
//!
//! Prints the timing table from timings.csv. --last N keeps only the newest N runs; --reset deletes the log;
//! --enforce exits 1 when a row of the table is over its budget (CI's launch check).
//! --compare prints main's run against a pull request's (both logs from the same machine) and exits 1 when a metric
//! got worse by more than --max-regression percent and more than --floor in its unit.

use std::path::PathBuf;

use kite_bench::{compare, results};
use kite_core::paths;
use results::Verdict;

fn read(path: &PathBuf) -> String {
	std::fs::read_to_string(path).unwrap_or_else(|error| {
		eprintln!("Could not read {}: {error}", path.display());
		std::process::exit(2);
	})
}

fn main() {
	let mut last: Option<usize> = None;
	let mut log = paths::timings();
	let mut pair: Option<(PathBuf, PathBuf)> = None;
	let mut max_regression = 25.0;
	let mut floor = 1.0;
	let mut enforce = false;
	let mut reset = false;
	let mut arguments = std::env::args().skip(1);
	let number = |value: Option<String>, name: &str| -> f64 {
		value.and_then(|v| v.parse().ok()).unwrap_or_else(|| {
			eprintln!("{name} needs a number");
			std::process::exit(2);
		})
	};
	while let Some(argument) = arguments.next() {
		match argument.as_str() {
			"--last" => last = arguments.next().and_then(|v| v.parse().ok()),
			"--log" => log = arguments.next().map(PathBuf::from).unwrap_or(log),
			"--compare" => match (arguments.next(), arguments.next()) {
				(Some(base), Some(head)) => pair = Some((base.into(), head.into())),
				_ => {
					eprintln!("--compare needs two files: main's log and the pull request's");
					std::process::exit(2);
				}
			},
			"--max-regression" => max_regression = number(arguments.next(), "--max-regression"),
			"--floor" => floor = number(arguments.next(), "--floor"),
			"--enforce" => enforce = true,
			"--reset" => reset = true,
			"-h" | "--help" => {
				println!(
					"usage: kite-report [--last N] [--reset] [--log FILE] [--enforce]\n       kite-report --compare BASE.csv HEAD.csv [--max-regression 25] [--floor 1]\n(log: {})",
					log.display()
				);
				return;
			}
			other => {
				eprintln!("unknown argument {other}; try --help");
				std::process::exit(2);
			}
		}
	}
	if reset {
		// After every argument is read, so `--reset --log FILE` deletes FILE.
		match std::fs::remove_file(&log) {
			Ok(()) => println!("Deleted {}", log.display()),
			Err(error) if error.kind() == std::io::ErrorKind::NotFound => println!("No log at {}", log.display()),
			Err(error) => {
				eprintln!("Could not delete {}: {error}", log.display());
				std::process::exit(1);
			}
		}
		return;
	}
	if let Some((base, head)) = pair {
		let base = results::summarize(&results::parse(&read(&base)), None);
		let head = results::summarize(&results::parse(&read(&head)), None);
		let found = compare::compare(&base, &head, max_regression / 100.0, floor);
		print!("{}", found.table);
		if !found.regressions.is_empty() {
			println!();
			for regression in &found.regressions {
				println!("- {regression}");
			}
			std::process::exit(1);
		}
		return;
	}
	let Ok(csv) = std::fs::read_to_string(&log) else {
		println!("No timings yet at {}. Run the app (or scripts/bench.sh) first.", log.display());
		std::process::exit(1);
	};
	let samples = results::parse(&csv);
	let runs = last.map(|count| results::last_runs(&samples, count));
	print!("{}", results::render(&samples, runs.as_ref()));
	if enforce {
		let failing: Vec<String> = results::summarize(&samples, runs.as_ref())
			.into_iter()
			.filter(|row| row.verdict == Verdict::Fail)
			.map(|row| format!("{}: {} (budget {})", row.key, results::format(row.judged()), row.budget))
			.collect();
		if !failing.is_empty() {
			println!();
			for row in &failing {
				println!("- over budget: {row}");
			}
			std::process::exit(1);
		}
	}
}
