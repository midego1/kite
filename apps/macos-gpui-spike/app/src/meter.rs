//! Measures scrolling frame by frame: frame rate, the longest frame and the share of late frames, like the Swift
//! spike's display-link `ScrollMeter`. Each tick is a GPUI next-frame callback, which the platform's frame source
//! (CAMetalDisplayLink on macOS) delivers once per display refresh while the main thread keeps up; the meter asks for
//! a frame every tick, so a slow frame shows up as a long interval. The bench (key B, and the scripted run) scrolls
//! the list itself at 3,000 points a second for 5 s; live scrolls (trackpad, wheel) are measured from the first
//! scroll event until 250 ms after the last.

use std::time::{Duration, Instant};

use kite_spike_core::timing::Metric;

use crate::instruments::LOG;

pub const BENCH_SPEED: f32 = 3000.0;
pub const BENCH_SECONDS: f64 = 5.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Target {
	List,
	Lane(usize),
}

pub struct Meter {
	pub running: bool,
	pub kind: &'static str,
	pub target: Target,
	intervals: Vec<f64>,
	last_tick: Option<Instant>,
	pub bench_start: Option<Instant>,
	pub last_input: Instant,
}

pub struct Summary {
	pub fps: f64,
	pub worst_ms: f64,
}

impl Meter {
	pub fn new() -> Self {
		Self {
			running: false,
			kind: "live",
			target: Target::List,
			intervals: Vec::new(),
			last_tick: None,
			bench_start: None,
			last_input: Instant::now(),
		}
	}

	pub fn start(&mut self, kind: &'static str, target: Target) {
		self.running = true;
		self.kind = kind;
		self.target = target;
		self.intervals.clear();
		self.last_tick = None;
		self.bench_start = None;
		self.last_input = Instant::now();
	}

	/// One frame; returns the time since the bench started.
	pub fn tick(&mut self) -> f64 {
		let now = Instant::now();
		if let Some(last) = self.last_tick {
			self.intervals.push((now - last).as_secs_f64());
		}
		self.last_tick = Some(now);
		now.duration_since(*self.bench_start.get_or_insert(now)).as_secs_f64()
	}

	pub fn live_idle(&self) -> bool {
		self.last_input.elapsed() > Duration::from_millis(250)
	}

	/// Stops and records the three scroll metrics (at least ten frames).
	pub fn stop(&mut self, display_hz: f64, conditions: &str) -> Option<Summary> {
		self.running = false;
		if self.intervals.len() < 10 {
			return None;
		}
		let nominal = 1.0 / display_hz.max(1.0);
		let total: f64 = self.intervals.iter().sum();
		let fps = self.intervals.len() as f64 / total;
		let worst_ms = self.intervals.iter().cloned().fold(0.0, f64::max) * 1000.0;
		let late = self.intervals.iter().filter(|interval| **interval > nominal * 1.5).count();
		let hitch_percent = late as f64 / self.intervals.len() as f64 * 100.0;
		let detail = format!(
			"kind={};display_hz={};frames={};{conditions}",
			self.kind,
			display_hz.round() as i64,
			self.intervals.len()
		);
		LOG.record(Metric::ScrollFps, fps, &detail);
		LOG.record(Metric::ScrollWorstFrame, worst_ms, &detail);
		LOG.record(Metric::ScrollHitchPercent, hitch_percent, &detail);
		Some(Summary { fps, worst_ms })
	}
}
