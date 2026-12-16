//! The metrics the app measures, with the budgets from docs/macos-app/PLAN.md (section 4.1), and the timing log. The
//! names, budgets and the `timings.csv` format (`iso_time,run,metric,value,detail`, detail `key=value;...`) are the
//! spikes', so `kite-report` prints the same table and the logs can be compared line by line.

use std::fs::{File, OpenOptions};
use std::io::Write;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use crate::paths;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Metric {
	/// Process start to the first frame of the window painted, before there is mail to show (phase 1's launch).
	/// `kind=warm`, `kind=cold` (after `sudo purge`) or `kind=ci`.
	LaunchFirstFrame,
	/// Process start to the first list rows drawn. `kind=cold` (after `sudo purge`) or `kind=warm`.
	LaunchFirstRows,
	/// Selection to the thread's rows and bodies read from SQLite and the reader content built.
	ThreadOpenData,
	/// Selection to the reader drawn: the frame with the thread presented (`kind=native`), or WebKit reporting the
	/// document loaded (`kind=webview`, the `webview` build only).
	ThreadOpenRendered,
	/// One keystroke: FTS5 query, list replaced and the visible rows drawn.
	SearchKeystroke,
	/// List or folder switch to the new rows drawn (V, a folder in the rail).
	ViewSwitch,
	/// Average frames per second during a scroll (bench or live), with the display's maximum in the detail.
	ScrollFps,
	/// The longest frame during that scroll, in milliseconds.
	ScrollWorstFrame,
	/// Frames that took longer than 1.5 display intervals, as a percentage of the frames in the scroll.
	ScrollHitchPercent,
	/// Headless (no UI): open the database and read the first screen of ids and rows (`kite-gpui-bench-core`).
	DbOpen,
	/// Headless: one FTS5 query for a prefix, as typed (`kite-gpui-bench-core`).
	SearchQuery,
	/// 200 changed messages written to the store with their conversations and search rows (the sync engine's
	/// thread; the UI only reads afterwards).
	DeltaApply,
	/// ⌘K to the frame with the command palette and its first results drawn.
	PaletteOpen,
	/// A keystroke in the palette to the frame with the filtered list drawn.
	PaletteFilter,
	/// ⌘2, `g c` or a click to the frame with the Agenda's period drawn (PLAN.md 7.6).
	CalendarOpen,
	/// `j`/`k`/`←`/`→`/`t` (or a view key) to the frame with the new period drawn.
	CalendarPeriod,
	/// Headless: a month grid's occurrences expanded and laid out from the events in the cache (5,000 events, 500
	/// of them series).
	CalendarExpand,
	/// Headless: 200 changed events written to the cache as the sync task writes them (its thread, never the UI's),
	/// then the period on screen read and laid out again as the view does once told (PLAN.md 7.6: "plus de UI
	/// bijgewerkt"). The write alone is in the detail.
	CalendarDeltaApply,
	/// Release of a drag, or Return in the editor or the quick field, to the frame with the event in its place (the
	/// view applies the change to what it holds before the sync task stores and sends it).
	CalendarWrite,
	/// `↩`, `c` or a double click to the frame with the editor ready to type in.
	CalendarEditorOpen,
	/// Headless: a change saved on the server reaching the screen: the realtime word to the change log read, written
	/// and the period read and laid out again (the network is in-process; its time on a real link is not in it).
	CalendarRemoteChange,
	/// Headless: new mail reaching the screen (PLAN.md 4.1, 5.4): the realtime word to the change log read with the
	/// message, written to the cache and told, and the Inbox read again (the network is in-process).
	MailNewMessage,
	/// A triage key (`e`, `#`, `!`, `s`, `⇧I`, `⇧U`), a menu item or Undo to the frame with the row changed or gone
	/// (the view changes what it holds before the engine stores and sends it, PLAN.md 2.4).
	MailAction,
	/// Headless: a triage action made in the cache as the engine makes it (its thread, never the UI's): the outbox
	/// rows and the store's one transaction, for a conversation in the 100,000-message cache; then undone.
	MailActionApply,
	/// ⌘3, `g f` or a click to the frame with Drive's place drawn (PLAN.md 7.6).
	DriveOpen,
	/// `⌘↓`, a double click or `⌘↑` to the frame with the folder's rows drawn from the cache.
	DriveFolder,
	/// A click on a column (or its command) to the frame with the folder sorted again.
	DriveSortFrame,
	/// Headless: a folder of 10,000 items sorted by a column (the sort alone).
	DriveSort,
	/// Space to the Quick Look panel on screen, for a file already downloaded.
	DriveQuickLook,
	/// A rename, move, trash or restore (a key, a button or a drop) to the frame with the row changed: the view lays
	/// the change over the rows it holds before the request goes out.
	DriveAction,
	/// Headless: the changes waiting for the server laid over a folder of 10,000 items and sorted again, as the view
	/// does on every change and every read of the cache while one is out.
	DriveOverlay,
	/// Headless: the most memory in use while a large file uploads (the engine streams it from disk), in MB.
	DriveUploadMemory,
	/// `c`, `r`, `a` or `f` to the composer's window with its editor ready to type in (PLAN.md 4.1: 100 ms). The
	/// editor's own load (`editor_ms`) is in the detail.
	ComposerOpen,
	/// A key typed in the composer's editor to the next frame the WKWebView draws (`to=frame`), measured in the page
	/// from the key's own event time; `handled_ms` in the detail is the key to the change made in the page. A window
	/// that draws no frame (a VM's, not on screen) records the key to the change instead (`to=change`).
	ComposerKeystroke,
}

impl Metric {
	pub const ALL: [Metric; 34] = [
		Metric::LaunchFirstFrame,
		Metric::LaunchFirstRows,
		Metric::ThreadOpenData,
		Metric::ThreadOpenRendered,
		Metric::SearchKeystroke,
		Metric::ViewSwitch,
		Metric::ScrollFps,
		Metric::ScrollWorstFrame,
		Metric::ScrollHitchPercent,
		Metric::DbOpen,
		Metric::SearchQuery,
		Metric::DeltaApply,
		Metric::PaletteOpen,
		Metric::PaletteFilter,
		Metric::CalendarOpen,
		Metric::CalendarPeriod,
		Metric::CalendarExpand,
		Metric::CalendarDeltaApply,
		Metric::CalendarWrite,
		Metric::CalendarEditorOpen,
		Metric::CalendarRemoteChange,
		Metric::MailNewMessage,
		Metric::MailAction,
		Metric::MailActionApply,
		Metric::DriveOpen,
		Metric::DriveFolder,
		Metric::DriveSortFrame,
		Metric::DriveSort,
		Metric::DriveQuickLook,
		Metric::DriveAction,
		Metric::DriveOverlay,
		Metric::DriveUploadMemory,
		Metric::ComposerOpen,
		Metric::ComposerKeystroke,
	];

	pub fn name(self) -> &'static str {
		match self {
			Metric::LaunchFirstFrame => "launch_first_frame",
			Metric::LaunchFirstRows => "launch_first_rows",
			Metric::ThreadOpenData => "thread_open_data",
			Metric::ThreadOpenRendered => "thread_open_rendered",
			Metric::SearchKeystroke => "search_keystroke",
			Metric::ViewSwitch => "view_switch",
			Metric::ScrollFps => "scroll_fps",
			Metric::ScrollWorstFrame => "scroll_worst_frame_ms",
			Metric::ScrollHitchPercent => "scroll_hitch_pct",
			Metric::DbOpen => "db_open_first_screen",
			Metric::SearchQuery => "search_query",
			Metric::DeltaApply => "delta_apply",
			Metric::PaletteOpen => "palette_open",
			Metric::PaletteFilter => "palette_filter",
			Metric::CalendarOpen => "calendar_open",
			Metric::CalendarPeriod => "calendar_period",
			Metric::CalendarExpand => "calendar_expand",
			Metric::CalendarDeltaApply => "calendar_delta_apply",
			Metric::CalendarWrite => "calendar_write",
			Metric::CalendarEditorOpen => "calendar_editor_open",
			Metric::CalendarRemoteChange => "calendar_remote_change",
			Metric::MailNewMessage => "mail_new_message",
			Metric::MailAction => "mail_action",
			Metric::MailActionApply => "mail_action_apply",
			Metric::DriveOpen => "drive_open",
			Metric::DriveFolder => "drive_folder",
			Metric::DriveSortFrame => "drive_sort_frame",
			Metric::DriveSort => "drive_sort",
			Metric::DriveQuickLook => "drive_quick_look",
			Metric::DriveAction => "drive_action",
			Metric::DriveOverlay => "drive_overlay",
			Metric::DriveUploadMemory => "drive_upload_memory_mb",
			Metric::ComposerOpen => "composer_open",
			Metric::ComposerKeystroke => "composer_keystroke",
		}
	}

	pub fn from_name(name: &str) -> Option<Metric> {
		Metric::ALL.into_iter().find(|metric| metric.name() == name)
	}

	/// Budget in milliseconds (lower is better), or None when it is not a time budget (fps, hitches, info rows). A
	/// launch's budget depends on its kind: see [`Metric::budget_for`].
	pub fn budget_ms(self) -> Option<f64> {
		match self {
			Metric::LaunchFirstFrame | Metric::LaunchFirstRows => Some(400.0),
			Metric::ThreadOpenData => Some(16.0),
			Metric::ThreadOpenRendered => Some(50.0),
			Metric::SearchKeystroke => Some(30.0),
			Metric::ViewSwitch => Some(100.0),
			Metric::ScrollWorstFrame => Some(25.0),
			Metric::SearchQuery => Some(30.0),
			Metric::DeltaApply => Some(50.0),
			// One frame at 120 Hz.
			Metric::PaletteOpen | Metric::PaletteFilter => Some(8.3),
			Metric::CalendarOpen => Some(100.0),
			// Two frames at 120 Hz.
			Metric::CalendarPeriod => Some(16.0),
			Metric::CalendarExpand => Some(2.0),
			Metric::CalendarDeltaApply => Some(20.0),
			// One frame at 120 Hz.
			Metric::CalendarWrite => Some(8.3),
			Metric::CalendarEditorOpen => Some(50.0),
			Metric::CalendarRemoteChange | Metric::MailNewMessage => Some(2000.0),
			Metric::MailAction => Some(8.3),
			Metric::MailActionApply => Some(16.0),
			Metric::DriveOpen | Metric::DriveQuickLook => Some(100.0),
			Metric::DriveFolder => Some(50.0),
			Metric::DriveSortFrame => Some(16.0),
			Metric::DriveSort => Some(5.0),
			// One frame at 120 Hz, like a mail action.
			Metric::DriveAction => Some(8.3),
			// Within that frame, with room for drawing.
			Metric::DriveOverlay => Some(4.0),
			// Megabytes, whatever the file's or a part's size.
			Metric::DriveUploadMemory => Some(64.0),
			Metric::ComposerOpen => Some(100.0),
			// Two frames at 120 Hz, like the Agenda's period keys: the time a typed letter may take to show.
			Metric::ComposerKeystroke => Some(16.0),
			Metric::DbOpen | Metric::ScrollFps | Metric::ScrollHitchPercent => None,
		}
	}
}

impl Metric {
	/// The budget for a group of measurements of one `kind`: a warm launch (or one on CI, which runs warm) has
	/// 150 ms, a cold one 400 ms; a launch on a virtual Mac (`vm`, GitHub's runners: no real GPU) has none, since it
	/// says nothing about a real one, and is compared with `main` instead. Every other metric has one budget.
	pub fn budget_for(self, kind: Option<&str>) -> Option<f64> {
		match (self, kind) {
			(Metric::LaunchFirstFrame | Metric::LaunchFirstRows, Some("warm" | "ci")) => Some(150.0),
			// A frame on a VM says nothing of a Mac's (no real GPU, and a window that is not visible draws only on
			// input): its keystroke-to-frame and palette times are information.
			(
				Metric::LaunchFirstFrame
				| Metric::LaunchFirstRows
				| Metric::SearchKeystroke
				| Metric::PaletteOpen
				| Metric::PaletteFilter
				| Metric::CalendarOpen
				| Metric::CalendarPeriod
				| Metric::CalendarWrite
				| Metric::CalendarEditorOpen
				| Metric::MailAction
				| Metric::DriveOpen
				| Metric::DriveFolder
				| Metric::DriveSortFrame
				| Metric::DriveQuickLook
				| Metric::DriveAction
				| Metric::ComposerOpen
				| Metric::ComposerKeystroke,
				Some("vm"),
			) => None,
			_ => self.budget_ms(),
		}
	}
}

/// One line per measurement in `timings.csv`. Safe from any thread.
pub struct TimingLog {
	pub run_id: String,
	file: Mutex<Option<File>>,
	/// Whether lines go to `timings.csv` (benchmarks and CI) or only to standard output.
	to_file: bool,
	quiet: bool,
	/// Set once a measurement could not be written to the file; never cleared, since that sample stays lost.
	lost: AtomicBool,
}

fn base36(mut value: u64) -> String {
	const DIGITS: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
	if value == 0 {
		return "0".into();
	}
	let mut out = Vec::new();
	while value > 0 {
		out.push(DIGITS[(value % 36) as usize]);
		value /= 36;
	}
	out.reverse();
	String::from_utf8(out).unwrap_or_default()
}

/// UTC time as `2026-12-07T10:15:30.123Z`, like Swift's ISO8601DateFormatter with fractional seconds.
pub fn iso_now() -> String {
	let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
	let seconds = now.as_secs() as i64;
	let millis = now.subsec_millis();
	let days = seconds.div_euclid(86_400);
	let rest = seconds.rem_euclid(86_400);
	// Civil-from-days (Howard Hinnant's algorithm).
	let z = days + 719_468;
	let era = z.div_euclid(146_097);
	let doe = z - era * 146_097;
	let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
	let y = yoe + era * 400;
	let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
	let mp = (5 * doy + 2) / 153;
	let d = doy - (153 * mp + 2) / 5 + 1;
	let m = if mp < 10 { mp + 3 } else { mp - 9 };
	let y = if m <= 2 { y + 1 } else { y };
	format!("{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{millis:03}Z", rest / 3600, (rest % 3600) / 60, rest % 60)
}

impl TimingLog {
	/// A log that appends to `timings.csv` (`paths::timings`). `KITE_QUIET=1` keeps it off standard output.
	pub fn new() -> TimingLog {
		TimingLog::with_file(true)
	}

	/// A log that only prints: what the app uses unless a benchmark asked for the file.
	pub fn console_only() -> TimingLog {
		TimingLog::with_file(false)
	}

	fn with_file(to_file: bool) -> TimingLog {
		let millis = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0);
		TimingLog {
			run_id: base36(millis & 0xFFFF_FFFF),
			file: Mutex::new(None),
			to_file,
			quiet: std::env::var("KITE_QUIET").is_ok_and(|v| v == "1"),
			lost: AtomicBool::new(false),
		}
	}

	fn open(slot: &mut Option<File>) -> Option<&mut File> {
		if slot.is_none() {
			let result = (|| -> std::io::Result<File> {
				let path = paths::timings();
				paths::ensure_parent(&path)?;
				let fresh = !path.exists();
				let mut file = OpenOptions::new().create(true).append(true).open(&path)?;
				if fresh {
					file.write_all(b"time,run,metric,value,detail\n")?;
				}
				Ok(file)
			})();
			match result {
				Ok(file) => *slot = Some(file),
				Err(error) => {
					eprintln!("timing log unavailable: {error}");
					return None;
				}
			}
		}
		slot.as_mut()
	}

	/// Whether a measurement meant for the file could not be written (a benchmark must not pass on missing data).
	pub fn lost_measurements(&self) -> bool {
		self.lost.load(Ordering::Relaxed)
	}

	pub fn record(&self, metric: Metric, value: f64, detail: &str) {
		self.record_name(metric.name(), value, detail);
	}

	pub fn record_name(&self, name: &str, value: f64, detail: &str) {
		let line = format!("{},{},{name},{value:.3},{}\n", iso_now(), self.run_id, detail.replace(',', " "));
		if self.to_file {
			let written = match self.file.lock() {
				Ok(mut slot) => Self::open(&mut slot).is_some_and(|file| file.write_all(line.as_bytes()).is_ok()),
				Err(_) => false,
			};
			if !written {
				self.lost.store(true, Ordering::Relaxed);
			}
		}
		if !self.quiet {
			println!("[kite] {name} = {value:.2} {detail}");
		}
	}
}

impl Default for TimingLog {
	fn default() -> Self {
		Self::new()
	}
}

/// A measured interval on the monotonic clock.
#[derive(Clone, Copy, Debug)]
pub struct Span {
	pub start: Instant,
}

impl Span {
	pub fn begin() -> Span {
		Span { start: Instant::now() }
	}

	pub fn elapsed_ms(&self) -> f64 {
		self.start.elapsed().as_secs_f64() * 1000.0
	}
}

/// The CPU time the calling thread has used, in milliseconds. Beside a `Span` on the same thread it tells work from
/// waiting: a wall time far above it was spent descheduled or on page faults, not in the work itself.
pub fn thread_cpu_ms() -> f64 {
	let mut time = libc::timespec { tv_sec: 0, tv_nsec: 0 };
	// SAFETY: `time` is a local the call only writes into; CLOCK_THREAD_CPUTIME_ID exists on macOS and Linux.
	let status = unsafe { libc::clock_gettime(libc::CLOCK_THREAD_CPUTIME_ID, &mut time) };
	if status != 0 {
		return 0.0;
	}
	time.tv_sec as f64 * 1000.0 + time.tv_nsec as f64 / 1_000_000.0
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn thread_cpu_time_counts_work_and_not_sleep() {
		let before = thread_cpu_ms();
		std::thread::sleep(std::time::Duration::from_millis(30));
		let slept = thread_cpu_ms() - before;
		assert!(slept < 10.0, "slept {slept}");
		// Work until the clock shows 20 ms of it (a busy machine may take longer in wall time, not forever).
		let started = Instant::now();
		let mut sum = 0u64;
		while thread_cpu_ms() - before - slept < 20.0 && started.elapsed().as_secs() < 5 {
			sum = sum.wrapping_add(std::hint::black_box(1));
		}
		assert!(sum > 0);
		assert!(thread_cpu_ms() - before - slept >= 20.0);
	}

	#[test]
	fn metric_names_round_trip() {
		for metric in Metric::ALL {
			assert_eq!(Metric::from_name(metric.name()), Some(metric));
		}
	}

	#[test]
	fn launch_budgets_follow_the_kind() {
		assert_eq!(Metric::LaunchFirstFrame.budget_for(Some("warm")), Some(150.0));
		assert_eq!(Metric::LaunchFirstFrame.budget_for(Some("ci")), Some(150.0));
		assert_eq!(Metric::LaunchFirstFrame.budget_for(Some("cold")), Some(400.0));
		assert_eq!(Metric::LaunchFirstFrame.budget_for(Some("vm")), None);
		assert_eq!(Metric::SearchKeystroke.budget_for(Some("vm")), None);
		assert_eq!(Metric::SearchKeystroke.budget_for(Some("warm")), Some(30.0));
		assert_eq!(Metric::PaletteOpen.budget_for(Some("vm")), None);
		assert_eq!(Metric::PaletteFilter.budget_for(Some("warm")), Some(8.3));
		assert_eq!(Metric::SearchQuery.budget_for(Some("headless")), Some(30.0));
		assert_eq!(Metric::DbOpen.budget_for(None), None);
	}

	#[test]
	fn iso_time_has_the_swift_shape() {
		let now = iso_now();
		assert_eq!(now.len(), 24, "{now}");
		assert!(now.ends_with('Z') && now.as_bytes()[10] == b'T', "{now}");
	}
}
