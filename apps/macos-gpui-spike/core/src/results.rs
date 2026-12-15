//! Reads `timings.csv` and prints one row per metric: count, median, 95th percentile, worst, budget and a verdict.
//! A port of the Swift spike's `ResultsTable.swift`: the same grouping (metric plus `kind`), percentiles, verdicts
//! and Markdown, so the two spikes' tables can be put side by side.

use std::collections::{HashMap, HashSet};

use crate::timing::Metric;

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

fn percentile(sorted: &[f64], p: f64) -> f64 {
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

/// The Markdown table. `runs` limits it to those run ids (None means every run in the file).
pub fn render(samples: &[Sample], runs: Option<&HashSet<String>>) -> String {
	let selected: Vec<&Sample> = samples.iter().filter(|s| runs.is_none_or(|r| r.contains(&s.run))).collect();
	let mut out = String::new();
	// The headless bench runs last and has no display, so prefer the last machine line of a windowed run: it is the
	// one with the display's refresh rate.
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

	let mut groups: HashMap<String, Vec<&Sample>> = HashMap::new();
	let mut order: Vec<String> = Vec::new();
	for sample in selected.iter().filter(|s| s.metric != "machine" && s.metric != "dataset" && s.metric != "bench_done")
	{
		let mut key = sample.metric.clone();
		if let Some(kind) = sample.detail.get("kind") {
			key += &format!(" ({kind})");
		}
		if !groups.contains_key(&key) {
			order.push(key.clone());
		}
		groups.entry(key).or_default().push(sample);
	}
	let preferred: Vec<&str> = Metric::ALL.iter().map(|m| m.name()).collect();
	let rank = |key: &str| preferred.iter().position(|name| key.starts_with(name)).unwrap_or(99);
	order.sort_by(|a, b| rank(a).cmp(&rank(b)).then_with(|| a.cmp(b)));

	for key in order {
		let group = &groups[&key];
		let mut values: Vec<f64> = group.iter().map(|s| s.value).collect();
		values.sort_by(|a, b| a.total_cmp(b));
		let p50 = percentile(&values, 0.5);
		let p95 = percentile(&values, 0.95);
		let metric_name = key.split(' ').next().unwrap_or("");
		let metric = Metric::from_name(metric_name);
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
					if p50 >= target { "pass" } else { "FAIL" },
				)
			}
			Some(Metric::ScrollHitchPercent) => ("≤ 1 %".to_string(), if p50 <= 1.0 { "pass" } else { "FAIL" }),
			Some(m) if m.budget_ms().is_some() => {
				let limit = m.budget_ms().unwrap_or(0.0);
				let effective = if m == Metric::LaunchFirstRows && key.contains("warm") { 150.0 } else { limit };
				(format!("≤ {} ms (p95)", format(effective)), if p95 <= effective { "pass" } else { "FAIL" })
			}
			_ => ("–".to_string(), "info"),
		};
		let worst = if metric == Some(Metric::ScrollFps) {
			values.first().copied().unwrap_or(f64::NAN)
		} else {
			values.last().copied().unwrap_or(f64::NAN)
		};
		out += &format!(
			"| {key} | {} | {} | {} | {} | {budget} | {verdict} |\n",
			values.len(),
			format(p50),
			format(p95),
			format(worst)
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
			t,a,search_keystroke,12,kind=auto;hits=3\n\
			t,a,scroll_fps,119,kind=bench;display_hz=120\n";
		let table = render(&parse(csv), None);
		assert!(table.contains("Machine: display_hz=120, model=X"));
		assert!(table.contains("| launch_first_rows (warm) | 2 | 130 | 139 | 140 | ≤ 150 ms (p95) | pass |"));
		assert!(table.contains("| scroll_fps (bench) | 1 | 119 | 119 | 119 | ≥ 116 fps (display 120 Hz) | pass |"));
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
}
