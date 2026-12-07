//! Measurement plumbing shared by the view and the paint hook: pending probes (an action waiting for the frame that
//! shows its result), the last value of each metric for the HUD, and the timing log.
//!
//! "Drawn" means: the frame that shows the result has been painted. A `canvas` element is the window's last child,
//! so its paint callback runs after every list row and the reader were painted in that frame (the Swift spike stops
//! its clock when a table cell draws). Presenting the frame on screen follows within the same display refresh.

use std::sync::LazyLock;

use kite_spike_core::timing::{Metric, Span, TimingLog};

pub static LOG: LazyLock<TimingLog> = LazyLock::new(TimingLog::new);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Slot {
	OpenRendered,
	Search,
	Switch,
}

pub struct Probe {
	pub metric: Metric,
	pub span: Span,
	pub detail: String,
	pub slot: Slot,
}

#[derive(Default)]
pub struct Hud {
	pub launch_ms: Option<f64>,
	pub open_data_ms: Option<f64>,
	pub open_rendered_ms: Option<f64>,
	pub search_ms: Option<f64>,
	pub switch_ms: Option<f64>,
	pub scroll_fps: Option<f64>,
	pub scroll_worst_ms: Option<f64>,
	pub display_hz: f64,
	pub hidden: bool,
}

pub struct Instruments {
	pub probes: Vec<Probe>,
	pub hud: Hud,
	pub launch_kind: String,
	/// Set when the first rows are on screen and the launch time is waiting for the paint hook.
	pub launch_armed: bool,
	pub launch_recorded: bool,
	/// A conversation was opened and its reader is not drawn yet (the scripted run waits for it).
	pub render_pending: bool,
}

impl Instruments {
	pub fn new(launch_kind: String) -> Self {
		Self {
			probes: Vec::new(),
			hud: Hud { display_hz: 60.0, ..Hud::default() },
			launch_kind,
			launch_armed: false,
			launch_recorded: false,
			render_pending: false,
		}
	}

	/// Called from the paint hook: the frame that shows every pending result is drawn. Returns whether anything was
	/// recorded (the HUD then needs another frame), and whether this was the launch.
	pub fn painted(&mut self, launch_ms: f64) -> (bool, bool) {
		let mut changed = false;
		let mut launched = false;
		if self.launch_armed && !self.launch_recorded {
			self.launch_recorded = true;
			self.launch_armed = false;
			LOG.record(Metric::LaunchFirstRows, launch_ms, &format!("kind={}", self.launch_kind));
			self.hud.launch_ms = Some(launch_ms);
			changed = true;
			launched = true;
		}
		for probe in self.probes.drain(..) {
			let ms = probe.span.elapsed_ms();
			if ms >= 3000.0 {
				continue;
			}
			LOG.record(probe.metric, ms, &probe.detail);
			match probe.slot {
				Slot::OpenRendered => {
					self.hud.open_rendered_ms = Some(ms);
					self.render_pending = false;
				}
				Slot::Search => self.hud.search_ms = Some(ms),
				Slot::Switch => self.hud.switch_ms = Some(ms),
			}
			changed = true;
		}
		(changed, launched)
	}
}
