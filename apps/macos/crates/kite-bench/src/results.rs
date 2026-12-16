//! Reads `timings.csv` and sums it up per metric and `kind`: count, median, 95th percentile, worst, budget and a
//! verdict, printed as the spikes' Markdown table (a port of the Swift spike's `ResultsTable.swift`: the same
//! grouping, percentiles and verdicts).
//!
//! Samples measured in rounds spread over a run (a `round` in their detail, as `kite-bench-core`'s writes are) are
//! judged on the median of the rounds' p95s instead of the p95 of them all: a busy runner stalls for a stretch, which
//! covers several samples taken back to back and so decides one round, while a real slowdown moves every round.
//!
//! Samples that also say how long they waited (`wait_ms`: the part of the value their thread did not run, on the disk
//! or for a CPU) are judged on their work, the value less that wait, against the budget, and on the whole value against
//! [`WAIT_ALLOWANCE`] times it: a runner's disk can stall a write for a stretch of several samples, but a change that
//! waits in most of them still fails.

use std::collections::{HashMap, HashSet};

use kite_core::timing::Metric;

/// How far past its budget a group of samples that name their wait (`wait_ms`) may go in all, waiting included (its
/// work alone is held to the budget). A GitHub runner's disk has stalled a few of the calendar writes' commits for
/// 30–250 ms while the median sample took 9 ms, putting a round's p95 at 20–32 ms against a budget of 20 ms.
pub const WAIT_ALLOWANCE: f64 = 2.0;

#[derive(Clone, Debug)]
pub struct Sample {
	pub run: String,
	pub metric: String,
	pub value: f64,
	pub detail: HashMap<String, String>,
}

pub fn parse(csv: &str) -> Vec<Sample> {
	let mut samples = Vec::new();
	for line in csv.lines().skip(1) {
		let fields: Vec<&str> = line.splitn(5, ',').collect();
		if fields.len() < 4 {
			continue;
		}
		let Ok(value) = fields[3].parse::<f64>() else { continue };
		let mut detail = HashMap::new();
		if fields.len() == 5 {
			for pair in fields[4].split(';') {
				if let Some((key, value)) = pair.split_once('=') {
					detail.insert(key.trim().to_string(), value.to_string());
				}
			}
		}
		samples.push(Sample { run: fields[1].to_string(), metric: fields[2].to_string(), value, detail });
	}
	samples
}

pub fn percentile(sorted: &[f64], p: f64) -> f64 {
	if sorted.is_empty() {
		return f64::NAN;
	}
	let rank = p * (sorted.len() - 1) as f64;
	let low = rank.floor() as usize;
	let high = rank.ceil() as usize;
	sorted[low] + (sorted[high] - sorted[low]) * (rank - low as f64)
}

pub fn format(value: f64) -> String {
	if value.is_nan() {
		"–".into()
	} else if value >= 100.0 {
		format!("{value:.0}")
	} else {
		format!("{value:.1}")
	}
}

/// The newest `count` run ids in the order they first appear.
pub fn last_runs(samples: &[Sample], count: usize) -> HashSet<String> {
	let mut order: Vec<&str> = Vec::new();
	for sample in samples {
		if !order.contains(&sample.run.as_str()) {
			order.push(&sample.run);
		}
	}
	order.iter().rev().take(count).map(|run| run.to_string()).collect()
}

/// How a group compares with its budget.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Verdict {
	Pass,
	Fail,
	/// No budget: information only.
	Info,
}

impl Verdict {
	pub fn word(self) -> &'static str {
		match self {
			Verdict::Pass => "pass",
			Verdict::Fail => "FAIL",
			Verdict::Info => "info",
		}
	}
}

/// One metric and kind, summed up.
#[derive(Clone, Debug)]
pub struct Row {
	/// `metric (kind)`, or the metric's name without a kind.
	pub key: String,
	pub metric: Option<Metric>,
	pub n: usize,
	pub p50: f64,
	pub p95: f64,
	pub worst: f64,
	pub budget: String,
	pub verdict: Verdict,
	/// The p95 limit, for a budget that is one.
	pub limit: Option<f64>,
	/// Each round's p95, from the lowest, when the samples were measured in rounds (at least two); else empty. Of the
	/// work alone when the samples name their wait (`wait_ms`).
	pub rounds: Vec<f64>,
	/// Each round's p95 of the whole value, waiting included (the same as `rounds` when the samples name no wait).
	pub wall_rounds: Vec<f64>,
	/// The samples named their wait (`wait_ms`): `rounds` are of the work alone.
	pub waited: bool,
}

impl Row {
	/// Whether larger values are better (frames per second); everything else is a time or a share.
	pub fn higher_is_better(&self) -> bool {
		self.metric == Some(Metric::ScrollFps)
	}

	/// The value a budget and a comparison look at: the median for frame rates and hitches, else the 95th percentile,
	/// of each round apart and their median when the samples were measured in rounds; for an upload's memory, the
	/// most.
	pub fn judged(&self) -> f64 {
		match self.metric {
			Some(Metric::ScrollFps | Metric::ScrollHitchPercent) => self.p50,
			// Memory: the most any upload used.
			Some(Metric::DriveUploadMemory) => self.worst,
			_ if !self.rounds.is_empty() => percentile(&self.rounds, 0.5),
			_ => self.p95,
		}
	}

	/// [`Row::judged`] on the whole value, waiting included: what a row whose samples named their wait compares with
	/// one whose samples did not (a log from before `wait_ms`).
	pub fn judged_in_all(&self) -> f64 {
		if self.waited && !self.wall_rounds.is_empty() { percentile(&self.wall_rounds, 0.5) } else { self.judged() }
	}
}

const NOT_METRICS: [&str; 3] = ["machine", "dataset", "bench_done"];

fn select<'a>(samples: &'a [Sample], runs: Option<&HashSet<String>>) -> Vec<&'a Sample> {
	samples.iter().filter(|s| runs.is_none_or(|r| r.contains(&s.run))).collect()
}

/// The row a sample belongs to: `metric (kind)`, or the metric alone; a sample measured to an end of its own (a
/// keystroke to the frame, or only to the change when no frame came: `to`) gets a row of its own.
fn key_of(sample: &Sample) -> String {
	match (sample.detail.get("kind"), sample.detail.get("to")) {
		(Some(kind), Some(to)) => format!("{} ({kind}, to {to})", sample.metric),
		(Some(kind), None) => format!("{} ({kind})", sample.metric),
		(None, Some(to)) => format!("{} (to {to})", sample.metric),
		(None, None) => sample.metric.clone(),
	}
}

fn sorted(values: impl Iterator<Item = f64>) -> Vec<f64> {
	let mut values: Vec<f64> = values.collect();
	values.sort_by(|a, b| a.total_cmp(b));
	values
}

/// Each round's p95, from the lowest, when every sample names its round and there are at least two (rounds of
/// different runs apart); else empty.
fn round_p95s(group: &[&Sample], value: impl Fn(&Sample) -> f64) -> Vec<f64> {
	let mut rounds: HashMap<(&str, &str), Vec<f64>> = HashMap::new();
	for sample in group {
		let Some(round) = sample.detail.get("round") else { return Vec::new() };
		rounds.entry((&sample.run, round)).or_default().push(value(sample));
	}
	if rounds.len() < 2 {
		return Vec::new();
	}
	sorted(rounds.into_values().map(|values| percentile(&sorted(values.into_iter()), 0.95)))
}

/// A sample's work: its value less the time it says it waited (`wait_ms`), or None when it says none.
fn work(sample: &Sample) -> Option<f64> {
	let wait = sample.detail.get("wait_ms")?.parse::<f64>().ok()?;
	Some((sample.value - wait).max(0.0))
}

/// Every metric and kind in the samples, in the order of `Metric::ALL`.
pub fn summarize(samples: &[Sample], runs: Option<&HashSet<String>>) -> Vec<Row> {
	let selected = select(samples, runs);
	let mut groups: HashMap<String, Vec<&Sample>> = HashMap::new();
	let mut order: Vec<String> = Vec::new();
	for sample in selected.iter().filter(|s| !NOT_METRICS.contains(&s.metric.as_str())) {
		let key = key_of(sample);
		if !groups.contains_key(&key) {
			order.push(key.clone());
		}
		groups.entry(key).or_default().push(sample);
	}
	let preferred: Vec<&str> = Metric::ALL.iter().map(|m| m.name()).collect();
	let rank = |key: &str| {
		let name = key.split(' ').next().unwrap_or("");
		preferred.iter().position(|candidate| *candidate == name).unwrap_or(Metric::ALL.len() + 1)
	};
	// Known metrics in their order, then the rest (such as the steps of a launch) as they were first recorded.
	let unknown = Metric::ALL.len() + 1;
	order.sort_by(|a, b| {
		rank(a).cmp(&rank(b)).then_with(|| if rank(a) >= unknown { std::cmp::Ordering::Equal } else { a.cmp(b) })
	});

	order
		.into_iter()
		.map(|key| {
			let group = &groups[&key];
			let values = sorted(group.iter().map(|s| s.value));
			let p50 = percentile(&values, 0.5);
			let p95 = percentile(&values, 0.95);
			let metric = Metric::from_name(key.split(' ').next().unwrap_or(""));
			let kind = group.first().and_then(|s| s.detail.get("kind")).map(String::as_str);
			// A keystroke measured only to the change in the page (no frame came) says nothing of the frame the
			// budget is for: information.
			let to_change = group.first().and_then(|s| s.detail.get("to")).is_some_and(|to| to == "change");
			let waits = group.iter().all(|s| work(s).is_some());
			let wall_rounds = round_p95s(group, |s| s.value);
			let rounds = if waits { round_p95s(group, |s| work(s).unwrap_or(s.value)) } else { wall_rounds.clone() };
			let mut limit = None;
			let (budget, verdict) = match metric {
				Some(Metric::ScrollFps) => {
					let display = group
						.iter()
						.filter_map(|s| s.detail.get("display_hz").and_then(|v| v.parse::<f64>().ok()))
						.fold(f64::NAN, f64::max);
					let display = if display.is_nan() { 60.0 } else { display };
					let target = display * 0.97;
					(
						format!("≥ {} fps (display {} Hz)", format(target), format(display)),
						if p50 >= target { Verdict::Pass } else { Verdict::Fail },
					)
				}
				Some(Metric::ScrollHitchPercent) => {
					("≤ 1 %".to_string(), if p50 <= 1.0 { Verdict::Pass } else { Verdict::Fail })
				}
				// Memory, not time: every upload is held to it.
				Some(Metric::DriveUploadMemory) => {
					let budget = Metric::DriveUploadMemory.budget_ms().unwrap_or(f64::INFINITY);
					let most = values.last().copied().unwrap_or(f64::NAN);
					limit = Some(budget);
					(
						format!("≤ {} MB (every upload)", format(budget)),
						if most <= budget { Verdict::Pass } else { Verdict::Fail },
					)
				}
				Some(m) => match m.budget_for(kind).filter(|_| !to_change) {
					Some(budget) if rounds.is_empty() => {
						limit = Some(budget);
						(
							format!("≤ {} ms (p95)", format(budget)),
							if p95 <= budget { Verdict::Pass } else { Verdict::Fail },
						)
					}
					Some(budget) if waits => {
						limit = Some(budget);
						let median = percentile(&rounds, 0.5);
						let wall = percentile(&wall_rounds, 0.5);
						let allowed = budget * WAIT_ALLOWANCE;
						(
							format!(
								"≤ {} ms of work, {} ms in all (median of {} rounds' p95: {}, {})",
								format(budget),
								format(allowed),
								rounds.len(),
								format(median),
								format(wall)
							),
							if median <= budget && wall <= allowed { Verdict::Pass } else { Verdict::Fail },
						)
					}
					Some(budget) => {
						limit = Some(budget);
						let median = percentile(&rounds, 0.5);
						(
							format!(
								"≤ {} ms (median of {} rounds' p95: {})",
								format(budget),
								rounds.len(),
								format(median)
							),
							if median <= budget { Verdict::Pass } else { Verdict::Fail },
						)
					}
					None => ("–".to_string(), Verdict::Info),
				},
				None => ("–".to_string(), Verdict::Info),
			};
			let worst = if metric == Some(Metric::ScrollFps) {
				values.first().copied().unwrap_or(f64::NAN)
			} else {
				values.last().copied().unwrap_or(f64::NAN)
			};
			Row {
				key,
				metric,
				n: values.len(),
				p50,
				p95,
				worst,
				budget,
				verdict,
				limit,
				rounds,
				wall_rounds,
				waited: waits,
			}
		})
		.collect()
}

/// For every row measured in rounds with a round over its budget (in all, waiting included), whether or not the row
/// stays within it: the slowest `count` samples with their detail (a write's `write_ms` and `wait_ms` tell a stalled
/// disk from slow work). Empty when no round is over.
pub fn slow_rounds(samples: &[Sample], runs: Option<&HashSet<String>>, count: usize) -> String {
	let selected = select(samples, runs);
	let mut out = String::new();
	for row in summarize(samples, runs) {
		let Some(limit) = row.limit else { continue };
		let over = row.wall_rounds.iter().filter(|p95| **p95 > limit).count();
		if over == 0 {
			continue;
		}
		let mut slowest: Vec<&&Sample> = selected.iter().filter(|s| key_of(s) == row.key).collect();
		slowest.sort_by(|a, b| b.value.total_cmp(&a.value));
		let p95s = |rounds: &[f64]| rounds.iter().map(|p95| format(*p95)).collect::<Vec<_>>().join(", ");
		let within = if row.waited {
			format!("within it on the work (its p95s {}); the rest was waiting", p95s(&row.rounds))
		} else {
			"within it on the median".to_string()
		};
		out += &format!(
			"\n{}: {over} of {} rounds over {} ms (p95s {}), {}. Slowest samples:\n",
			row.key,
			row.wall_rounds.len(),
			format(limit),
			p95s(&row.wall_rounds),
			if row.verdict == Verdict::Fail { "over budget" } else { within.as_str() }
		);
		for sample in slowest.into_iter().take(count) {
			let mut detail: Vec<String> = sample
				.detail
				.iter()
				.filter(|(key, _)| key.as_str() != "kind")
				.map(|(key, value)| format!("{key}={value}"))
				.collect();
			detail.sort();
			out += &format!("- {} ms: {}\n", format(sample.value), detail.join(", "));
		}
	}
	out
}

/// The Markdown table. `runs` limits it to those run ids (None means every run in the file).
pub fn render(samples: &[Sample], runs: Option<&HashSet<String>>) -> String {
	let selected = select(samples, runs);
	let mut out = String::new();
	// The headless bench has no display, so prefer the last machine line of a windowed run: it is the one with the
	// display's refresh rate.
	let windowed =
		|s: &&&Sample| s.detail.get("display_hz").and_then(|hz| hz.parse::<f64>().ok()).is_some_and(|hz| hz > 0.0);
	let machine = selected
		.iter()
		.rev()
		.filter(|s| s.metric == "machine")
		.find(windowed)
		.or_else(|| selected.iter().rev().find(|s| s.metric == "machine"));
	if let Some(machine) = machine {
		let mut facts: Vec<(&String, &String)> = machine.detail.iter().collect();
		facts.sort();
		let facts: Vec<String> = facts.iter().map(|(k, v)| format!("{k}={v}")).collect();
		out += &format!("Machine: {}\n", facts.join(", "));
	}
	if let Some(data) = selected.iter().rev().find(|s| s.metric == "dataset") {
		out += &format!(
			"Dataset: {} messages, {} conversations\n",
			data.value as i64,
			data.detail.get("conversations").map(String::as_str).unwrap_or("?")
		);
	}
	let run_count = selected.iter().map(|s| s.run.as_str()).collect::<HashSet<_>>().len();
	out += &format!("Runs: {run_count}\n\n");
	out += "| Metric | n | p50 | p95 | worst | Budget | Verdict |\n|---|---:|---:|---:|---:|---|---|\n";
	for row in summarize(samples, runs) {
		out += &format!(
			"| {} | {} | {} | {} | {} | {} | {} |\n",
			row.key,
			row.n,
			format(row.p50),
			format(row.p95),
			format(row.worst),
			row.budget,
			row.verdict.word()
		);
	}
	out
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn renders_budget_verdicts() {
		let csv = "time,run,metric,value,detail\n\
			t,a,machine,0,model=X;display_hz=120\n\
			t,a,launch_first_rows,120,kind=warm\n\
			t,a,launch_first_rows,140,kind=warm\n\
			t,a,launch_first_frame,90,kind=ci\n\
			t,a,launch_first_frame,300,kind=cold\n\
			t,a,search_keystroke,12,kind=auto;hits=3\n\
			t,a,scroll_fps,119,kind=bench;display_hz=120\n";
		let table = render(&parse(csv), None);
		assert!(table.contains("Machine: display_hz=120, model=X"));
		assert!(
			table.contains("| launch_first_rows (warm) | 2 | 130 | 139 | 140 | ≤ 150 ms (p95) | pass |"),
			"{table}"
		);
		assert!(
			table.contains("| launch_first_frame (ci) | 1 | 90.0 | 90.0 | 90.0 | ≤ 150 ms (p95) | pass |"),
			"{table}"
		);
		assert!(
			table.contains("| launch_first_frame (cold) | 1 | 300 | 300 | 300 | ≤ 400 ms (p95) | pass |"),
			"{table}"
		);
		assert!(table.contains("| scroll_fps (bench) | 1 | 119 | 119 | 119 | ≥ 116 fps (display 120 Hz) | pass |"));
		let first = table.find("launch_first_frame").unwrap_or(usize::MAX);
		assert!(first < table.find("launch_first_rows").unwrap_or(0), "rows follow Metric::ALL");
	}

	#[test]
	fn keystrokes_to_the_frame_and_to_the_change_are_rows_of_their_own() {
		let csv = "time,run,metric,value,detail\n\
			t,a,composer_keystroke,10,kind=local;to=frame;handled_ms=1\n\
			t,a,composer_keystroke,2,kind=local;to=change;handled_ms=2\n";
		let table = render(&parse(csv), None);
		assert!(
			table
				.contains("| composer_keystroke (local, to frame) | 1 | 10.0 | 10.0 | 10.0 | ≤ 16.0 ms (p95) | pass |"),
			"{table}"
		);
		assert!(
			table.contains("| composer_keystroke (local, to change) | 1 | 2.0 | 2.0 | 2.0 | – | info |"),
			"{table}"
		);
	}

	#[test]
	fn machine_line_prefers_a_windowed_run() {
		// The headless bench writes its machine line last; the table still shows the display's rate.
		let csv = "time,run,metric,value,detail\n\
			t,a,machine,0,model=X;display_hz=120\n\
			t,b,machine,0,model=X;headless=1\n\
			t,c,machine,0,model=X;display_hz=0\n";
		let table = render(&parse(csv), None);
		assert!(table.contains("Machine: display_hz=120, model=X"), "{table}");
		let headless_only = render(&parse("time,run,metric,value,detail\nt,b,machine,0,model=X;headless=1\n"), None);
		assert!(headless_only.contains("Machine: headless=1, model=X"), "{headless_only}");
	}

	/// A stall that covers several samples of one round (the ten slowest here, a quarter of it) does not fail the
	/// budget, which the pooled p95 would; the round is reported with its slowest samples.
	#[test]
	fn a_stall_in_one_round_decides_that_round_only() {
		let mut csv = String::from("time,run,metric,value,detail\n");
		for round in 0..3 {
			for n in 0..40 {
				let ms = if round == 1 && n < 10 { 120.0 } else { 8.0 + (n % 5) as f64 };
				csv += &format!("t,a,calendar_delta_apply,{ms},kind=headless;round={round};write_ms={}\n", ms - 2.0);
			}
		}
		let samples = parse(&csv);
		let rows = summarize(&samples, None);
		assert_eq!(rows[0].verdict, Verdict::Pass, "{:?}", rows[0]);
		assert!(rows[0].p95 > 20.0, "the pooled p95 would fail: {:?}", rows[0]);
		assert_eq!(rows[0].rounds.len(), 3);
		assert!(rows[0].budget.contains("median of 3 rounds' p95: 12.0"), "{}", rows[0].budget);
		let report = slow_rounds(&samples, None, 3);
		assert!(report.contains("1 of 3 rounds over 20.0 ms"), "{report}");
		assert!(report.contains("within it on the median"), "{report}");
		assert!(report.contains("- 120 ms: round=1, write_ms=118"), "{report}");
	}

	/// A real slowdown moves every round, so it still fails; so does a stall over most rounds.
	#[test]
	fn a_slowdown_in_every_round_fails() {
		let mut csv = String::from("time,run,metric,value,detail\n");
		for round in 0..3 {
			for n in 0..40 {
				let ms = if round > 0 && n < 10 { 120.0 } else { 18.0 + (n % 5) as f64 };
				csv += &format!("t,a,calendar_delta_apply,{ms},kind=headless;round={round}\n");
			}
		}
		let samples = parse(&csv);
		let rows = summarize(&samples, None);
		assert_eq!(rows[0].verdict, Verdict::Fail, "{:?}", rows[0]);
		assert!(slow_rounds(&samples, None, 3).contains("3 of 3 rounds over 20.0 ms"));
		// Without rounds, the pooled p95 is judged, as before.
		let pooled = csv.replace(";round=0", "").replace(";round=1", "").replace(";round=2", "");
		let rows = summarize(&parse(&pooled), None);
		assert!(rows[0].rounds.is_empty() && rows[0].budget == "≤ 20.0 ms (p95)", "{:?}", rows[0]);
		assert!(slow_rounds(&parse(&pooled), None, 3).is_empty());
	}

	/// Samples that name their wait are held to the budget on their work: a few stalls on the disk in every round (as
	/// on a GitHub runner) pass, slower work fails, and so does waiting past the allowance in more samples.
	#[test]
	fn waiting_is_judged_apart_from_the_work() {
		let run = |work: f64, stalled: usize, stall: f64| {
			let mut csv = String::from("time,run,metric,value,detail\n");
			for round in 0..3 {
				for n in 0..40 {
					let wait = if n < stalled { stall } else { 0.3 };
					let ms = work + (n % 5) as f64 + wait;
					csv += &format!(
						"t,a,calendar_delta_apply,{ms},kind=headless;round={round};write_ms={};wait_ms={wait}\n",
						ms - 1.0
					);
				}
			}
			parse(&csv)
		};
		// Three samples of every round waiting 25 ms: judged in all alone (as before), every round would fail.
		let samples = run(8.0, 3, 25.0);
		let rows = summarize(&samples, None);
		assert_eq!(rows[0].verdict, Verdict::Pass, "{:?}", rows[0]);
		assert!(percentile(&rows[0].wall_rounds, 0.5) > 20.0, "{:?}", rows[0]);
		assert!(
			rows[0].budget.ends_with("≤ 20.0 ms of work, 40.0 ms in all (median of 3 rounds' p95: 12.0, 33.0)"),
			"{}",
			rows[0].budget
		);
		let report = slow_rounds(&samples, None, 2);
		assert!(report.contains("3 of 3 rounds over 20.0 ms"), "{report}");
		assert!(report.contains("within it on the work (its p95s 12.0, 12.0, 12.0)"), "{report}");
		assert!(report.contains("wait_ms=25"), "{report}");
		// Slower work fails whatever it waited.
		assert_eq!(summarize(&run(18.0, 0, 0.0), None)[0].verdict, Verdict::Fail);
		// Waiting 40 ms in a fifth of the samples (an fsync on every fifth commit, say) fails on the time in all.
		assert_eq!(summarize(&run(8.0, 8, 40.0), None)[0].verdict, Verdict::Fail);
		// So does a stall of 100 ms in three samples of every round: no runner has stalled that often.
		assert_eq!(summarize(&run(8.0, 3, 100.0), None)[0].verdict, Verdict::Fail);
	}

	#[test]
	fn an_over_budget_group_fails() {
		let csv = "time,run,metric,value,detail\nt,a,search_query,10,kind=headless-fast\nt,a,search_query,45,kind=headless-fast\n";
		let rows = summarize(&parse(csv), None);
		assert_eq!(rows.len(), 1);
		assert_eq!(rows[0].verdict, Verdict::Fail);
	}
}
