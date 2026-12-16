//! Kite for macOS (docs/macos-app/PLAN.md). Phase 1 made the window's frame in the glass design, the command
//! registry, the launch measurement and the smoke run; phase 2a adds sign-in, the sync engine, the rail, the list and
//! the reader; phase 2b search, `KiteTextField` and the command palette. Beside mail, the Agenda (A1: reading,
//! `calendar_view.rs`) and Drive (D1: reading, `drive_view.rs`).
//!
//! Environment:
//! - `KITE_LAUNCH_KIND`: the `kind` of the launch measurement (`warm`, `cold`, `ci`; default `manual`).
//! - `KITE_AUTOQUIT=1`: quit shortly after the first frame (the launch benchmark).
//! - `KITE_SMOKE=1`: run the smoke checks after the first frame (on the demo mailbox) and exit with their result.
//! - `KITE_DEMO=1`: open an invented demo mailbox instead of an account; nothing reaches a server.
//! - `KITE_EXAMPLE_MODULE=1` (debug builds only): register the example module "Voorbeeld" (`modules.rs`), which
//!   reaches the server's example routes and adds its table to the account's cache.
//! - `KITE_BENCH_SEARCH=1`: after the first rows, type the search benchmark's queries into the search field one
//!   keystroke at a time, record each (`search_keystroke`) and quit (`scripts/bench.sh --search`).
//! - `KITE_TIMINGS=1`: append measurements to `timings.csv` (`kite_core::paths::timings`); otherwise they are only
//!   printed (`KITE_QUIET=1` keeps them off standard output too).

#[cfg(test)]
mod a11y_tests;
mod account;
mod calendar_edit;
mod calendar_reminders;
mod calendar_view;
mod commands;
mod composer;
mod drive_move;
mod drive_save;
mod drive_share;
mod drive_uploads;
mod drive_view;
#[cfg(debug_assertions)]
mod example_view;
mod launch_clock;
mod list_source;
mod mail;
mod mail_attachments;
mod modules;
mod new_mail;
mod palette;
mod shell;
mod signin_view;
mod smoke;
mod text_field;

use std::rc::Rc;
use std::sync::Arc;

use gpui::{App, AppContext as _, Bounds, TitlebarOptions, WindowBounds, WindowOptions, point, px, size};
use kite_core::timing::TimingLog;

use crate::shell::{AppState, Options, Shell};

/// Marks a build that compiles its shaders at launch, so `scripts/bundle.sh` can refuse to bundle it.
#[cfg(feature = "runtime-shaders")]
#[used]
static RUNTIME_SHADERS_MARK: [u8; 26] = *b"kite:runtime-shaders-build";

/// One frame at 60 fps.
const SIXTY_FPS: std::time::Duration = std::time::Duration::from_micros(16_667);

fn main() {
	launch_clock::init();
	let at_main = launch_clock::ms_since_process_start();
	let env = |name: &str| std::env::var(name).unwrap_or_default();
	let options = Options {
		launch_kind: Some(env("KITE_LAUNCH_KIND")).filter(|kind| !kind.is_empty()).unwrap_or_else(|| "manual".into()),
		autoquit: env("KITE_AUTOQUIT") == "1",
		smoke: env("KITE_SMOKE") == "1",
		demo: env("KITE_DEMO") == "1",
		bench_search: env("KITE_BENCH_SEARCH") == "1",
		launch_marks: vec![("launch_main", at_main)],
	};
	let log = Rc::new(if env("KITE_TIMINGS") == "1" { TimingLog::new() } else { TimingLog::console_only() });
	let platform: Arc<dyn kite_mac::Platform> = Arc::from(kite_mac::platform());
	let transport: Arc<dyn kite_core::http::Transport> = Arc::new(kite_core::http::UreqTransport::new());

	gpui_platform::application().run(move |cx: &mut App| {
		let mut options = options;
		options.launch_marks.push(("launch_app", launch_clock::ms_since_process_start()));
		cx.set_global(AppState {
			appearance_override: None,
			reduce_transparency: platform.reduce_transparency(),
			platform,
			transport,
			log,
			launch_kind: options.launch_kind.clone(),
		});
		commands::install(cx);
		new_mail::install(cx);
		text_field::bind_keys(cx);
		composer::bind_keys(cx);
		let bounds = Bounds::centered(None, size(px(1280.), px(800.)), cx);
		let window = cx.open_window(
			WindowOptions {
				window_bounds: Some(WindowBounds::Windowed(bounds)),
				titlebar: Some(TitlebarOptions {
					title: Some("Kite".into()),
					appears_transparent: true,
					traffic_light_position: Some(point(px(26.), px(26.))),
				}),
				window_min_size: Some(size(px(960.), px(600.))),
				focus: true,
				show: true,
				// GPUI's frame limiter caps an inactive window and Low Power Mode at about 30 fps and thermal
				// pressure at 60. Our policy (PLAN.md, section 1.3) is the display's full rate while the window is
				// focused (or while input arrives fast, which GPUI already lifts the cap for) and at most 60 fps
				// without focus, in Low Power Mode and under thermal pressure. GPUI draws only on a change, so a
				// still window costs nothing either way.
				inactive_frame_interval: Some(SIXTY_FPS),
				low_power_frame_interval: Some(SIXTY_FPS),
				thermal_frame_interval: Some(SIXTY_FPS),
				..Default::default()
			},
			move |window, cx| cx.new(|cx| Shell::new(options, window, cx)),
		);
		if let Err(error) = window {
			// Exit with an error, so a smoke run or a benchmark without a window fails instead of passing.
			eprintln!("[kite] could not open the window: {error:#}");
			std::process::exit(1);
		}
		cx.on_window_closed(|cx, _| {
			if cx.windows().is_empty() {
				cx.quit();
			}
		})
		.detach();
		cx.activate(true);
	});
}
