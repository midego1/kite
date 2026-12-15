//! Kite macOS spike, Rust + GPUI. See ../README.md.
//!
//! Environment: KITE_SPIKE_LAUNCH_KIND (cold, warm; default manual), KITE_SPIKE_AUTOBENCH=1 (the scripted run),
//! KITE_SPIKE_AUTOQUIT=1 (quit 1.2 s after the first rows), KITE_SPIKE_SEARCH=fast (the faster search query),
//! KITE_SPIKE_READER=native (the webview build's reader drawn natively instead), KITE_GPUI_SPIKE_DIR (data folder).

mod autobench;
mod instruments;
mod launch_clock;
mod meter;
mod source;
mod spike;
mod theme;
#[cfg(all(target_os = "macos", feature = "webview"))]
mod webkit;
#[cfg(all(target_os = "macos", feature = "webview"))]
mod webview;

use gpui::{
	App, AppContext as _, Bounds, KeyBinding, Menu, MenuItem, TitlebarOptions, WindowBounds, WindowOptions, actions,
	point, px, size,
};
use kite_spike_core::store::SearchMode;

use crate::spike::{Options, ReaderMode, Spike};

actions!(kite_spike, [Quit]);

fn main() {
	launch_clock::init();
	let env = |name: &str| std::env::var(name).unwrap_or_default();
	let reader_mode = if cfg!(all(target_os = "macos", feature = "webview")) && env("KITE_SPIKE_READER") != "native" {
		ReaderMode::WebView
	} else {
		ReaderMode::Native
	};
	let options = Options {
		launch_kind: Some(env("KITE_SPIKE_LAUNCH_KIND"))
			.filter(|kind| !kind.is_empty())
			.unwrap_or_else(|| "manual".into()),
		autobench: env("KITE_SPIKE_AUTOBENCH") == "1",
		autoquit: env("KITE_SPIKE_AUTOQUIT") == "1",
		search_mode: if env("KITE_SPIKE_SEARCH") == "fast" { SearchMode::Fast } else { SearchMode::Shared },
		reader_mode,
	};

	gpui_platform::application().run(move |cx: &mut App| {
		cx.on_action(|_: &Quit, cx| cx.quit());
		cx.bind_keys([KeyBinding::new("cmd-q", Quit, None)]);
		cx.set_menus(vec![Menu {
			name: "Kite spike".into(),
			items: vec![MenuItem::action("Quit", Quit)],
			disabled: false,
		}]);
		let bounds = Bounds::centered(None, size(px(1440.), px(900.)), cx);
		let window = cx.open_window(
			WindowOptions {
				window_bounds: Some(WindowBounds::Windowed(bounds)),
				titlebar: Some(TitlebarOptions {
					title: Some("Kite spike (GPUI)".into()),
					appears_transparent: true,
					traffic_light_position: Some(point(px(22.), px(22.))),
				}),
				window_min_size: Some(size(px(1100.), px(680.))),
				focus: true,
				show: true,
				// GPUI caps a window at about 30 fps while it is not the key window and while macOS is in Low Power
				// Mode (both default to 33.3 ms), and at 60 fps under thermal pressure. The Swift spike's display
				// link has no such cap, and the scripted bench window launched from a terminal is often not key, so
				// these caps measured GPUI's policy instead of its speed: a steady 30.0 fps. Turn them off so both
				// spikes run at the display's own rate. A real app would choose its own policy here.
				inactive_frame_interval: None,
				low_power_frame_interval: None,
				thermal_frame_interval: None,
				..Default::default()
			},
			move |window, cx| cx.new(|cx| Spike::new(options, window, cx)),
		);
		if let Err(error) = window {
			eprintln!("Could not open the window: {error:#}");
			cx.quit();
			return;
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
