//! The window's frame (phase 1, PLAN.md section 5.4): the still sky, the smoked rail, the list and the reader as
//! sheets of glass, with empty states until sign-in and sync arrive in phase 2. Its last element is the paint hook
//! that stops the launch clock.

use std::cell::Cell;
use std::rc::Rc;
use std::time::Duration;

use gpui::{
	App, AppContext as _, Bounds, Context, FocusHandle, Focusable, FontWeight, Global, InteractiveElement as _,
	IntoElement, ParentElement as _, Render, Role, SharedString, StatefulInteractiveElement as _, Styled as _,
	TitlebarOptions, Window, WindowAppearance, WindowBounds, WindowOptions, canvas, div, point, prelude::FluentBuilder,
	px, size,
};
use kite_core::models::Folder;
use kite_core::timing::{Metric, TimingLog};
use kite_glass::kit::{self, ButtonKind};
use kite_glass::{Appearance, Depth, Theme};

use crate::launch_clock;
use crate::smoke::Smoke;

/// How this run was started (environment variables, see main.rs).
#[derive(Clone, Debug)]
pub struct Options {
	/// `kind` of the launch measurement: `warm`, `cold`, `ci` or `manual`.
	pub launch_kind: String,
	/// Quit shortly after the first frame (the launch benchmark).
	pub autoquit: bool,
	/// Run the smoke checks after the first frame and exit with their result.
	pub smoke: bool,
	/// Milliseconds since the process started at the steps before the first frame (`launch_main`: `main` runs,
	/// `launch_app`: GPUI's application is ready), recorded with it, so a slow launch shows where the time went.
	pub launch_marks: Vec<(&'static str, f64)>,
}

/// What every window reads: the theme override, the accessibility setting and the timing log.
pub struct AppState {
	/// Set by "Switch Light and Dark"; None follows the system.
	pub appearance_override: Option<Appearance>,
	/// The system's Reduce Transparency, read at launch and whenever a window becomes active again (the setting is
	/// changed in System Settings, so Kite is not the active app meanwhile).
	pub reduce_transparency: bool,
	pub platform: Rc<dyn kite_mac::Platform>,
	pub log: Rc<TimingLog>,
}

impl Global for AppState {}

fn system_appearance(appearance: WindowAppearance) -> Appearance {
	match appearance {
		WindowAppearance::Dark | WindowAppearance::VibrantDark => Appearance::Dark,
		WindowAppearance::Light | WindowAppearance::VibrantLight => Appearance::Light,
	}
}

/// The theme a window draws with now.
pub fn theme(window: &Window, cx: &App) -> Theme {
	let state = cx.global::<AppState>();
	let appearance = state.appearance_override.unwrap_or_else(|| system_appearance(window.appearance()));
	Theme::new(appearance, state.reduce_transparency)
}

/// "Switch Light and Dark": flips what the windows show, from whatever they show now (the last choice, else the
/// system's). It reads no window: a key runs this while its window is being updated, so the window cannot be read.
pub fn toggle_appearance(cx: &mut App) {
	let state = cx.global::<AppState>();
	let current = state.appearance_override.unwrap_or_else(|| system_appearance(cx.window_appearance()));
	let next = match current {
		Appearance::Light => Appearance::Dark,
		Appearance::Dark => Appearance::Light,
	};
	cx.global_mut::<AppState>().appearance_override = Some(next);
	cx.refresh_windows();
}

/// "About Kite": a small window with the version and where the source is.
pub fn show_about(cx: &mut App) {
	let bounds = Bounds::centered(None, size(px(360.), px(220.)), cx);
	let opened = cx.open_window(
		WindowOptions {
			window_bounds: Some(WindowBounds::Windowed(bounds)),
			titlebar: Some(TitlebarOptions {
				title: Some("About Kite".into()),
				appears_transparent: true,
				traffic_light_position: Some(point(px(14.), px(14.))),
			}),
			is_resizable: false,
			..Default::default()
		},
		|_, cx| cx.new(|_| About),
	);
	if let Err(error) = opened {
		eprintln!("[kite] could not open About: {error:#}");
	}
}

struct About;

impl Render for About {
	fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
		let theme = theme(window, cx);
		div().size_full().relative().child(kit::sky(&theme)).child(
			div().absolute().inset_0().p(px(theme.metrics.gap)).pt(px(36.)).flex().child(
				kit::sheet(&theme, Depth::Float)
					.size_full()
					.p(px(20.))
					.flex()
					.flex_col()
					.gap(px(6.))
					.text_color(theme.palette.ink)
					.child(div().text_size(px(20.)).font_weight(FontWeight::BOLD).child("Kite"))
					.child(
						div()
							.text_size(px(13.))
							.text_color(theme.palette.ink_2)
							.child(SharedString::from(format!("Version {}", env!("CARGO_PKG_VERSION")))),
					)
					.child(
						div()
							.text_size(px(13.))
							.text_color(theme.palette.ink_2)
							.child("Free software under the AGPL-3.0. Source: github.com/midego1/kite"),
					),
			),
		)
	}
}

pub struct Shell {
	options: Options,
	focus: FocusHandle,
	/// The launch time, set by the paint hook when the first frame is drawn.
	launched: Rc<Cell<Option<f64>>>,
	pub(crate) smoke: Option<Smoke>,
}

impl Shell {
	pub fn new(options: Options, window: &mut Window, cx: &mut Context<Self>) -> Shell {
		let focus = cx.focus_handle();
		window.focus(&focus, cx);
		// Follow the system's light and dark until the person picks one.
		cx.observe_window_appearance(window, |_, _, cx| cx.notify()).detach();
		cx.observe_window_activation(window, |_, window, cx| {
			if !window.is_window_active() {
				return;
			}
			let now = cx.global::<AppState>().platform.reduce_transparency();
			if now != cx.global::<AppState>().reduce_transparency {
				cx.global_mut::<AppState>().reduce_transparency = now;
				cx.refresh_windows();
			}
		})
		.detach();
		let mut options = options;
		options.launch_marks.push(("launch_window", launch_clock::ms_since_process_start()));
		Shell { options, focus, launched: Rc::new(Cell::new(None)), smoke: None }
	}

	/// The first frame is on screen: record the launch, then quit (benchmark) or run the smoke checks.
	fn after_first_frame(&mut self, ms: f64, window: &mut Window, cx: &mut Context<Self>) {
		let log = cx.global::<AppState>().log.clone();
		let kind = format!("kind={}", self.options.launch_kind);
		for (mark, at) in &self.options.launch_marks {
			log.record_name(mark, *at, &kind);
		}
		log.record(Metric::LaunchFirstFrame, ms, &kind);
		let hz = window
			.display(cx)
			.and_then(|display| display.refresh_interval())
			.map(|interval| 1.0 / interval.as_secs_f64())
			.unwrap_or(0.0);
		log.record_name(
			"machine",
			0.0,
			&format!(
				"{};display_hz={};window_key={}",
				kite_core::machine::summary(),
				hz.round() as i64,
				u8::from(window.is_window_active())
			),
		);
		if self.options.smoke {
			Smoke::start(self, window, cx);
		} else if self.options.autoquit {
			cx.spawn(async move |_, cx| {
				// Long enough for the frame to be presented, short enough for many launches in a row.
				cx.background_executor().timer(Duration::from_millis(250)).await;
				cx.update(|cx| cx.quit());
			})
			.detach();
		}
	}

	fn rail(&self, theme: &Theme) -> impl IntoElement {
		let p = &theme.palette;
		kit::sheet(theme, Depth::Far)
			.id("rail")
			.role(Role::Navigation)
			.aria_label("Folders")
			.w(px(220.))
			.h_full()
			.flex_none()
			.flex()
			.flex_col()
			.gap(px(2.))
			// The traffic lights sit on the rail's top.
			.pt(px(48.))
			.px(px(10.))
			.child(
				div()
					.px(px(10.))
					.pb(px(10.))
					.text_size(px(17.))
					.font_weight(FontWeight::BOLD)
					.text_color(p.on_dark)
					.child("Kite"),
			)
			.children([Folder::Inbox, Folder::Archived, Folder::Sent, Folder::Spam, Folder::Trash].into_iter().map(
				|folder| {
					let current = folder == Folder::Inbox;
					div()
						.id(SharedString::from(format!("folder-{}", folder.raw())))
						.role(Role::Link)
						.aria_label(folder.title())
						.h(px(32.))
						.px(px(10.))
						.flex()
						.items_center()
						.rounded(px(theme.metrics.r_ctl))
						.text_size(px(kit::TEXT_SIZE))
						.when(current, |item| {
							item.bg(p.rail_pill).text_color(p.rail_pill_ink).font_weight(FontWeight::MEDIUM)
						})
						.when(!current, |item| item.text_color(p.on_dark_2))
						.child(folder.title())
				},
			))
	}

	fn list(&self, theme: &Theme) -> impl IntoElement {
		kit::sheet(theme, Depth::Middle)
			.id("list")
			.role(Role::Region)
			.aria_label("Message list")
			.w(px(336.))
			.h_full()
			.flex_none()
			.flex()
			.flex_col()
			.child(
				div()
					.h(px(56.))
					.px(px(18.))
					.flex()
					.items_center()
					.justify_between()
					.child(
						div()
							.text_size(px(17.))
							.font_weight(FontWeight::BOLD)
							.text_color(theme.palette.ink)
							.child("Inbox"),
					)
					.child(kit::glass_button(theme, "sign-in", "Sign in", ButtonKind::Primary)),
			)
			.child(kit::empty_state(
				theme,
				"list-empty",
				"No mail yet",
				"Sign in to your Kite to see your mail here. Signing in comes in the next version of the app.",
			))
	}

	fn reader(&self, theme: &Theme) -> impl IntoElement {
		let showing = self.smoke.as_ref().and_then(Smoke::reader_view);
		let depth = if showing.is_some() { Depth::Near } else { Depth::Clear };
		kit::sheet(theme, depth)
			.id("reader")
			.role(Role::Region)
			.aria_label("Reading pane")
			.flex_1()
			.h_full()
			.min_w(px(320.))
			.flex()
			.flex_col()
			.when_some(showing, |sheet, view| sheet.child(div().flex_1().min_h_0().p(px(2.)).child(view)))
	}
}

impl Focusable for Shell {
	fn focus_handle(&self, _: &App) -> FocusHandle {
		self.focus.clone()
	}
}

impl Render for Shell {
	fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
		let theme = theme(window, cx);
		let launched = self.launched.clone();
		let entity = cx.entity().downgrade();
		div()
			.id("kite")
			.role(Role::Application)
			.aria_label("Kite")
			.track_focus(&self.focus)
			.size_full()
			.relative()
			.font_family(".SystemUIFont")
			.text_size(px(kit::TEXT_SIZE))
			.child(kit::sky(&theme))
			.child(
				div()
					.absolute()
					.inset_0()
					.flex()
					.gap(px(theme.metrics.gap))
					.p(px(theme.metrics.gap))
					.child(self.rail(&theme))
					.child(self.list(&theme))
					.child(self.reader(&theme)),
			)
			// Painted last: everything above is drawn when this runs.
			.child(
				canvas(
					|_, _, _| {},
					move |_, _, window, _| {
						if launched.get().is_some() {
							return;
						}
						// The clock stops here, as the frame is drawn; it is presented within the same refresh.
						let ms = launch_clock::ms_since_process_start();
						launched.set(Some(ms));
						let entity = entity.clone();
						window.on_next_frame(move |window, cx| {
							entity.update(cx, |this, cx| this.after_first_frame(ms, window, cx)).ok();
						});
					},
				)
				.absolute()
				.size_0(),
			)
	}
}
