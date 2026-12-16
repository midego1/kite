//! A pull request's measurements against `main`'s, taken in the same CI job on the same machine (PLAN.md, section
//! 4.4): every metric and kind both runs have, compared on the value its budget looks at (p95, or the median for
//! frame rates and hitches). A change worse than the allowed share, and by more than a small absolute floor so
//! sub-millisecond noise never fails a build, is a regression.

use crate::results::{Row, format};

/// What a comparison found.
pub struct Comparison {
	/// The Markdown table, one line per metric both runs have.
	pub table: String,
	/// The keys that regressed, with a sentence each.
	pub regressions: Vec<String>,
}

/// A relative change as a signed percentage; a change from zero is unbounded.
fn percent(change: f64) -> String {
	if change.is_infinite() {
		if change > 0.0 { "+∞ %".into() } else { "−∞ %".into() }
	} else {
		format!("{:+.0} %", change * 100.0)
	}
}

/// Compares `head` with `base`: `max_share` is the allowed change (0.25 for 25 %), `floor` the absolute change in
/// the metric's unit below which nothing counts.
pub fn compare(base: &[Row], head: &[Row], max_share: f64, floor: f64) -> Comparison {
	let mut table = String::from("| Metric | main | this PR | change | Verdict |\n|---|---:|---:|---:|---|\n");
	let mut regressions = Vec::new();
	for row in head {
		let Some(before) = base.iter().find(|candidate| candidate.key == row.key) else { continue };
		// The work alone only when both name their wait; a log from before `wait_ms` is compared in all.
		let (was, now) = if before.waited == row.waited {
			(before.judged(), row.judged())
		} else {
			(before.judged_in_all(), row.judged_in_all())
		};
		if was.is_nan() || now.is_nan() {
			continue;
		}
		// From zero, any change is unbounded: shown as ±∞ rather than as +0 %.
		let change =
			if was == 0.0 { if now == 0.0 { 0.0 } else { f64::INFINITY.copysign(now) } } else { (now - was) / was };
		let worse = if row.higher_is_better() { was - now } else { now - was };
		// Only the named metrics are judged; the rest (the steps of a launch) are there to explain them.
		let judged = row.metric.is_some();
		let regressed = judged && worse > floor && worse > was.abs() * max_share;
		let verdict = if regressed {
			"REGRESSED"
		} else if judged {
			"ok"
		} else {
			"info"
		};
		if regressed {
			regressions.push(format!(
				"{} went from {} to {} ({}, more than {:.0} %)",
				row.key,
				format(was),
				format(now),
				percent(change),
				max_share * 100.0
			));
		}
		table += &format!("| {} | {} | {} | {} | {verdict} |\n", row.key, format(was), format(now), percent(change));
	}
	Comparison { table, regressions }
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::results::{parse, summarize};

	fn rows(lines: &str) -> Vec<Row> {
		summarize(&parse(&format!("time,run,metric,value,detail\n{lines}")), None)
	}

	#[test]
	fn a_change_from_zero_is_unbounded() {
		let base = rows("t,a,search_query,0,kind=headless\n");
		let head = rows("t,b,search_query,40,kind=headless\n");
		let found = compare(&base, &head, 0.25, 1.0);
		assert!(found.regressions[0].contains("+∞ %"), "{:?}", found.regressions);
	}

	#[test]
	fn steps_without_a_metric_are_shown_but_not_judged() {
		let base = rows("t,a,launch_main,10,kind=vm\n");
		let head = rows("t,b,launch_main,30,kind=vm\n");
		let found = compare(&base, &head, 0.25, 1.0);
		assert!(found.regressions.is_empty());
		assert!(found.table.contains("| info |"));
	}

	#[test]
	fn a_slower_launch_beyond_the_share_and_floor_regresses() {
		let base = rows("t,a,launch_first_frame,100,kind=ci\n");
		let head = rows("t,b,launch_first_frame,130,kind=ci\n");
		let found = compare(&base, &head, 0.25, 1.0);
		assert_eq!(found.regressions.len(), 1, "{}", found.table);
		assert!(found.table.contains("| launch_first_frame (ci) | 100 | 130 | +30 % | REGRESSED |"), "{}", found.table);
	}

	#[test]
	fn small_or_absolute_noise_does_not() {
		let base = rows("t,a,launch_first_frame,100,kind=ci\nt,a,search_query,0.2,kind=headless-fast\n");
		let head = rows("t,b,launch_first_frame,120,kind=ci\nt,b,search_query,0.4,kind=headless-fast\n");
		assert!(compare(&base, &head, 0.25, 1.0).regressions.is_empty());
	}

	/// A head that names its wait against a base that did not is compared on the whole time, as the base was: 22 ms
	/// against 16 ms is a regression, though its work alone (14 ms) is below the base.
	#[test]
	fn a_log_without_waits_is_compared_in_all() {
		let lines = |run: &str, ms: f64, wait: Option<f64>| {
			(0..3)
				.flat_map(|round| {
					let wait = wait.map(|wait| format!(";wait_ms={wait}")).unwrap_or_default();
					(0..4)
						.map(move |_| format!("t,{run},calendar_delta_apply,{ms},kind=headless;round={round}{wait}\n"))
				})
				.collect::<String>()
		};
		let base = rows(&lines("a", 16.0, None));
		let head = rows(&lines("b", 22.0, Some(8.0)));
		let found = compare(&base, &head, 0.25, 1.0);
		assert_eq!(found.regressions.len(), 1, "{}", found.table);
		assert!(found.table.contains("| 16.0 | 22.0 |"), "{}", found.table);
		// Both with their waits: the work is compared.
		let base = rows(&lines("a", 16.0, Some(2.0)));
		assert!(compare(&base, &head, 0.25, 1.0).table.contains("| 14.0 | 14.0 |"));
	}

	#[test]
	fn frame_rates_regress_downwards_and_missing_metrics_are_skipped() {
		let base = rows("t,a,scroll_fps,60,kind=bench;display_hz=60\nt,a,view_switch,5,kind=headless\n");
		let head = rows("t,b,scroll_fps,40,kind=bench;display_hz=60\n");
		let found = compare(&base, &head, 0.25, 1.0);
		assert_eq!(found.regressions.len(), 1);
		assert!(!found.table.contains("view_switch"));
	}
}
