//! The Agenda's view (PLAN.md 7.4, A1: reading). The middle sheet draws the period, week first, then day and month:
//! hour lines, a strip for events that take whole days, blocks in the event's colour side by side where they
//! overlap, and a line for now. The right sheet shows the chosen event, or what was found, or the next 90 days.
//!
//! Everything comes from the account's cache (`kite_core::calendar::store`), read off the UI thread: the events of a
//! span around the period (screen::span), so moving a few periods on is laid out on the UI thread at once, within a
//! frame (PLAN.md 7.6). A series is expanded in its own zone and drawn in the Mac's. The view tells its sync task
//! when it is on screen (a check at once, then every minute) and asks for a range the window does not hold.
//!
//! Its commands are in the registry (`commands.rs`) under the key context [`CONTEXT`]; they reach the view through
//! [`with_calendar`] and read [`state`] for their enabled checks.

use std::rc::Rc;
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::{Datelike, NaiveDate};
use gpui::{
	AnyView, App, AppContext as _, Context, Entity, FocusHandle, Focusable, FontWeight, Global, Hsla,
	InteractiveElement as _, IntoElement, ParentElement as _, Render, Role, ScrollHandle, SharedString,
	StatefulInteractiveElement as _, Styled as _, Subscription, Task, WeakEntity, Window, canvas, div, point,
	prelude::FluentBuilder as _, px, relative,
};
use kite_core::calendar::layout::{self, Period, View};
use kite_core::calendar::screen::{self, Screen};
use kite_core::calendar::{self, Event, Occurrence, Zone, store, sync, text};
use kite_core::store::Store;
use kite_core::timing::{Metric, TimingLog};
use kite_glass::kit::{self, ButtonKind};
use kite_glass::tokens::LABEL_COLORS;
use kite_glass::{Depth, Theme};

use crate::modules::{ModuleEvent, ModuleHost};
use crate::shell::{AppState, theme};
use crate::text_field::{TextField, TextFieldEvent};

/// The key context of the Agenda: its commands' keys apply only inside it.
pub const CONTEXT: &str = "Calendar";
/// One hour of the day and week grid.
const HOUR: f32 = 44.;
/// The column of hours on the grid's start side.
const GUTTER: f32 = 52.;
/// One lane of the all-day strip.
const LANE: f32 = 22.;
/// Events a month cell lists before "N more".
const CELL_ROWS: usize = 3;
/// Upcoming lists at most this many occurrences.
const UPCOMING_MAX: usize = 200;
const SEARCH_MAX: usize = 50;
/// Frames the grid waits for its hours to be laid out before it scrolls to the morning.
const SCROLL_FRAMES: u8 = 3;
/// A range asked of the sync task that the cache still does not hold is asked for again after this long.
const ASK_AGAIN: Duration = Duration::from_secs(60);
/// How often the line for now and the upcoming days move on.
const TICK: Duration = Duration::from_secs(30);

pub fn open(host: &ModuleHost, window: &mut Window, cx: &mut App) -> AnyView {
	let host = host.clone();
	let view = cx.new(|cx| CalendarView::new(host, window, cx));
	cx.set_global(ActiveCalendar { view: Some(view.downgrade()), state: CalendarState::default() });
	view.into()
}

/// The window's Agenda, for commands run from a key, the menu or the palette, and what it shows for their enabled
/// checks (read here, so a check never reads the view while it is being updated).
#[derive(Default)]
pub struct ActiveCalendar {
	view: Option<WeakEntity<CalendarView>>,
	state: CalendarState,
}

impl Global for ActiveCalendar {}

/// What the Agenda shows: its last period laid out, its chosen event.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct CalendarState {
	/// An event is chosen (`↓`/`↑` or a click).
	pub chosen: bool,
	/// The chosen event's details are open.
	pub open: bool,
	/// Something was typed into its search.
	pub searching: bool,
	/// Occurrences in the period.
	pub occurrences: usize,
	/// The period asked for is laid out (no read of the cache pending for it).
	pub ready: bool,
}

fn active(cx: &App) -> Option<Entity<CalendarView>> {
	cx.try_global::<ActiveCalendar>().and_then(|active| active.view.as_ref()).and_then(WeakEntity::upgrade)
}

/// What the window's Agenda shows, or None without one.
pub fn state(cx: &App) -> Option<CalendarState> {
	let active = cx.try_global::<ActiveCalendar>()?;
	active.view.as_ref()?.upgrade()?;
	Some(active.state)
}

/// Runs `f` on the window's Agenda once the current update is done (a key runs a command while its window is being
/// updated).
pub fn with_calendar(cx: &mut App, f: fn(&mut CalendarView, &mut Window, &mut Context<CalendarView>)) {
	let (Some(view), Some(window)) = (active(cx), cx.active_window()) else { return };
	cx.defer(move |cx| {
		window.update(cx, |_, window, cx| view.update(cx, |view, cx| f(view, window, cx))).ok();
	});
}

/// Counts of the reads of the cache.
#[derive(Default)]
struct ReadLog {
	asked: u32,
	done: u32,
	/// Frames the view was drawn in.
	renders: u32,
	applied: u32,
	last_ms: f64,
	error: Option<String>,
}

/// What the window's Agenda read and holds, said for a smoke run that waited in vain.
pub fn diagnostics(cx: &App) -> String {
	let Some(view) = active(cx) else { return "no Agenda".into() };
	let view = view.read(cx);
	let reads = &view.reads;
	format!(
		"zone {}, period {:?} from {}, reads asked {} done {} applied {} (last {:.0} ms){}, screen {:?}, held {}, drawn {} times, \
		 shown {}",
		view.zone.name(),
		view.period.view,
		view.period.first,
		reads.asked,
		reads.done,
		reads.applied,
		reads.last_ms,
		reads.error.as_deref().map(|error| format!(", error {error}")).unwrap_or_default(),
		view.screen.as_ref().map(|screen| (screen.period.first, screen.occurrences.len())),
		view.held.as_ref().map_or(0, |held| held.events.len()),
		reads.renders,
		view.shown,
	)
}

/// The events read from the cache around a period.
struct Held {
	span: (i64, i64),
	events: Arc<Vec<Event>>,
}

/// "Upcoming": the next 90 days.
struct Upcoming {
	events: Arc<Vec<Event>>,
	occurrences: Vec<Occurrence>,
}

/// What one read of the cache brings back.
struct Read {
	period: Period,
	held: Held,
	screen: Screen,
	upcoming: Upcoming,
	window: Option<store::Held>,
	/// The chosen event as the cache has it now (None: it is gone).
	chosen: Option<Option<Event>>,
}

/// The chosen occurrence, kept whole so its details stay while the grid moves elsewhere.
#[derive(Clone)]
struct Chosen {
	id: String,
	event: Event,
	occurrence: Occurrence,
}

pub struct CalendarView {
	host: ModuleHost,
	focus: FocusHandle,
	log: Rc<TimingLog>,
	zone: Zone,
	now: i64,
	period: Period,
	held: Option<Held>,
	screen: Option<Screen>,
	upcoming: Option<Upcoming>,
	/// What the sync task holds (its window and the ranges fetched beyond it), as of the last read.
	window: Option<store::Held>,
	/// Ranges asked of the sync task and not yet held, with when: asked once, and again after [`ASK_AGAIN`] (a fetch
	/// that failed) or once the cache stops holding them (a full resync drops what lies outside the window).
	asked: Vec<(i64, i64, Instant)>,
	chosen: Option<Chosen>,
	open: bool,
	search: Entity<TextField>,
	results: Vec<Event>,
	result_index: usize,
	date: Entity<TextField>,
	date_open: bool,
	date_problem: Option<&'static str>,
	scroll: ScrollHandle,
	/// The grid still has to scroll to the morning (or to now): for this many more frames, until its hours are laid
	/// out taller than the sheet (a window tall enough for the whole day never scrolls).
	scroll_pending: u8,
	shown: bool,
	reading: Option<Task<()>>,
	/// What the reads of the cache did, for a smoke run that waited in vain.
	reads: ReadLog,
	/// Counts reads: one applies only while it is the newest asked for.
	read_generation: u64,
	searching: Option<Task<()>>,
	/// When the Agenda was asked for (⌘2, `g c`, a click), until its period is drawn.
	opened_at: Option<Instant>,
	/// When a period was asked for that the held span did not have, until it is drawn.
	period_at: Option<(Instant, &'static str)>,
	/// Measurements that end when the next frame is drawn (metric, start, detail).
	frame_metrics: Vec<(Metric, Instant, String)>,
	_subscriptions: Vec<Subscription>,
	_clock: Task<()>,
}

impl CalendarView {
	fn new(host: ModuleHost, window: &mut Window, cx: &mut Context<Self>) -> CalendarView {
		let zone = Zone::system();
		let now = now_ms();
		let today = layout::date_of(zone, now);
		let search = cx.new(|cx| TextField::new("Search events", "Search events", cx).clearable());
		let date = cx.new(|cx| TextField::new("Go to date", "14 March 2027, friday, 2027-03-14", cx));
		let subscriptions = vec![
			cx.subscribe_in(&host.events, window, |view: &mut CalendarView, _, event: &ModuleEvent, window, cx| {
				match *event {
					ModuleEvent::Changed(calendar::NAME) => view.read(cx),
					ModuleEvent::Shown(calendar::NAME) => view.on_shown(window, cx),
					ModuleEvent::Hidden(calendar::NAME) => view.on_hidden(cx),
					_ => {}
				}
			}),
			cx.subscribe_in(&search, window, |view: &mut CalendarView, _, event: &TextFieldEvent, window, cx| {
				view.on_search_field(*event, window, cx);
			}),
			cx.subscribe_in(&date, window, |view: &mut CalendarView, _, event: &TextFieldEvent, window, cx| {
				view.on_date_field(*event, window, cx);
			}),
		];
		let clock = cx.spawn(async move |this, cx| {
			loop {
				cx.background_executor().timer(TICK).await;
				if this.update(cx, |view, cx| view.tick(cx)).is_err() {
					break;
				}
			}
		});
		let mut view = CalendarView {
			log: cx.global::<AppState>().log.clone(),
			host,
			focus: cx.focus_handle(),
			zone,
			now,
			period: Period::new(View::Week, today),
			held: None,
			screen: None,
			upcoming: None,
			window: None,
			asked: Vec::new(),
			chosen: None,
			open: false,
			search,
			results: Vec::new(),
			result_index: 0,
			date,
			date_open: false,
			date_problem: None,
			scroll: ScrollHandle::new(),
			scroll_pending: SCROLL_FRAMES,
			shown: false,
			reading: None,
			reads: ReadLog::default(),
			read_generation: 0,
			searching: None,
			opened_at: Some(Instant::now()),
			period_at: None,
			frame_metrics: Vec::new(),
			_subscriptions: subscriptions,
			_clock: clock,
		};
		view.read(cx);
		view
	}

	// MARK: Shown and hidden

	fn on_shown(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		self.shown = true;
		self.opened_at.get_or_insert_with(Instant::now);
		window.focus(&self.focus, cx);
		// A check at once, then every minute while it is on screen.
		self.host.send(calendar::NAME, sync::visible(true));
		cx.notify();
	}

	fn on_hidden(&mut self, cx: &mut Context<Self>) {
		self.shown = false;
		self.opened_at = None;
		self.host.send(calendar::NAME, sync::visible(false));
		cx.notify();
	}

	fn tick(&mut self, cx: &mut Context<Self>) {
		self.now = now_ms();
		if self.shown {
			cx.notify();
		}
	}

	// MARK: Reading the cache

	/// Reads the period's span, the next 90 days and the chosen event off the UI thread.
	fn read(&mut self, cx: &mut Context<Self>) {
		self.read_generation += 1;
		let generation = self.read_generation;
		let (database, zone, period, now) = (self.host.database.clone(), self.zone, self.period, now_ms());
		let chosen_id = self.chosen.as_ref().map(|chosen| chosen.event.id.clone());
		self.reads.asked += 1;
		self.reading = Some(cx.spawn(async move |this, cx| {
			let read = cx
				.background_executor()
				.spawn(async move {
					let started = Instant::now();
					let read = read_cache(&database, zone, period, now, chosen_id.as_deref());
					(read, started.elapsed().as_secs_f64() * 1000.0)
				})
				.await;
			this.update(cx, |view, cx| {
				let (read, ms) = read;
				view.reads.done += 1;
				view.reads.last_ms = ms;
				match read {
					Ok(read) if generation == view.read_generation => {
						view.reads.applied += 1;
						view.apply(read, cx);
					}
					Ok(_) => {}
					Err(error) => {
						eprintln!("kite-calendar: {error}");
						view.reads.error = Some(error);
					}
				}
			})
			.ok();
		}));
	}

	fn apply(&mut self, read: Read, cx: &mut Context<Self>) {
		self.now = now_ms();
		self.window = read.window;
		match read.chosen {
			Some(None) => {
				self.chosen = None;
				self.open = false;
			}
			Some(Some(event)) => {
				if let Some(chosen) = &mut self.chosen {
					chosen.event = event;
				}
			}
			None => {}
		}
		self.upcoming = Some(read.upcoming);
		let screen = if read.period == self.period {
			read.screen
		} else {
			// The period moved on while the cache was read: lay it out from the span read, when it holds it.
			Screen::build(read.held.events.clone(), self.zone, self.period)
		};
		if !screen::span_holds(read.held.span, self.zone, &self.period) {
			self.held = Some(read.held);
			self.read(cx);
			return;
		}
		self.held = Some(read.held);
		self.screen = Some(screen);
		if let Some((started, key)) = self.period_at.take() {
			let detail = self.detail(&format!("from=read;key={key}"), cx);
			self.frame_metrics.push((Metric::CalendarPeriod, started, detail));
		}
		self.refresh_chosen();
		self.ask_for_period();
		// Said now, not only when drawn: a window the system is not redrawing (hidden, or a CI machine's) would
		// otherwise keep the commands' checks on the period before.
		self.publish_state(cx);
		cx.notify();
	}

	/// Keeps the chosen occurrence current after a read (its event may have moved).
	fn refresh_chosen(&mut self) {
		let (Some(chosen), Some(screen)) = (&mut self.chosen, &self.screen) else { return };
		if let Some(index) = screen.find(&chosen.id) {
			chosen.occurrence = screen.occurrences[index];
			chosen.event = screen.event(&screen.occurrences[index]).clone();
		}
	}

	/// Asks the sync task for the period's range when the cache holds no copy of it (a month beyond the window).
	fn ask_for_period(&mut self) {
		let range = self.period.range(self.zone);
		let Some(window) = &self.window else { return };
		let now = Instant::now();
		self.asked.retain(|(from, to, at)| now.duration_since(*at) < ASK_AGAIN && !window.covers(*from, *to));
		if window.covers(range.0, range.1) || self.asked.iter().any(|(from, to, _)| *from <= range.0 && range.1 <= *to)
		{
			return;
		}
		self.asked.push((range.0, range.1, now));
		self.host.send(calendar::NAME, sync::fetch(range.0, range.1));
	}

	fn detail(&self, extra: &str, cx: &App) -> String {
		let kind = &cx.global::<AppState>().launch_kind;
		let occurrences = self.screen.as_ref().map_or(0, |screen| screen.occurrences.len());
		format!("kind={kind};view={};occurrences={occurrences};{extra}", self.period.view.name().to_lowercase())
	}

	// MARK: Periods

	/// Shows another period: laid out at once from the span held, else after a read.
	fn set_period(&mut self, period: Period, key: &'static str, cx: &mut Context<Self>) {
		let started = Instant::now();
		if period.view != self.period.view {
			self.scroll_pending = SCROLL_FRAMES;
		}
		self.period = period;
		match &self.held {
			Some(held) if screen::span_holds(held.span, self.zone, &period) => {
				self.screen = Some(Screen::build(held.events.clone(), self.zone, period));
				let detail = self.detail(&format!("from=held;key={key}"), cx);
				self.frame_metrics.push((Metric::CalendarPeriod, started, detail));
				// Near the span's edge: read the next span now, so the next move is laid out at once too.
				if !screen::span_holds(held.span, self.zone, &period.shifted(2))
					|| !screen::span_holds(held.span, self.zone, &period.shifted(-2))
				{
					self.read(cx);
				}
			}
			_ => {
				self.period_at = Some((started, key));
				self.read(cx);
			}
		}
		self.ask_for_period();
		self.publish_state(cx);
		cx.notify();
	}

	pub fn previous(&mut self, _: &mut Window, cx: &mut Context<Self>) {
		self.set_period(self.period.shifted(-1), "previous", cx);
	}

	pub fn next(&mut self, _: &mut Window, cx: &mut Context<Self>) {
		self.set_period(self.period.shifted(1), "next", cx);
	}

	pub fn today(&mut self, _: &mut Window, cx: &mut Context<Self>) {
		self.now = now_ms();
		self.scroll_pending = SCROLL_FRAMES;
		let today = layout::date_of(self.zone, self.now);
		self.set_period(Period::new(self.period.view, today), "today", cx);
	}

	fn show_view(&mut self, view: View, cx: &mut Context<Self>) {
		if view == self.period.view {
			return;
		}
		// Keep the day in focus: the chosen event's, else today when it is in the period, else the period's anchor.
		let today = layout::date_of(self.zone, self.now);
		let day = match &self.chosen {
			Some(chosen) if self.period.contains(layout::date_of(self.zone, chosen.occurrence.starts_at)) => {
				layout::date_of(self.zone, chosen.occurrence.starts_at)
			}
			_ if self.period.contains(today) => today,
			_ => self.period.anchor,
		};
		self.set_period(Period::new(view, day), view.name(), cx);
	}

	pub fn show_day(&mut self, _: &mut Window, cx: &mut Context<Self>) {
		self.show_view(View::Day, cx);
	}

	pub fn show_week(&mut self, _: &mut Window, cx: &mut Context<Self>) {
		self.show_view(View::Week, cx);
	}

	pub fn show_month(&mut self, _: &mut Window, cx: &mut Context<Self>) {
		self.show_view(View::Month, cx);
	}

	fn show_date(&mut self, date: NaiveDate, view: View, cx: &mut Context<Self>) {
		self.scroll_pending = SCROLL_FRAMES;
		self.set_period(Period::new(view, date), "date", cx);
	}

	// MARK: Choosing events

	fn choose(&mut self, index: usize, open: bool, cx: &mut Context<Self>) {
		let Some(screen) = &self.screen else { return };
		let Some(occurrence) = screen.occurrences.get(index).copied() else { return };
		let event = screen.event(&occurrence).clone();
		self.chosen = Some(Chosen { id: occurrence.id(&screen.events), event, occurrence });
		self.open = open || self.open;
		cx.notify();
	}

	fn choose_upcoming(&mut self, index: usize, cx: &mut Context<Self>) {
		let Some(upcoming) = &self.upcoming else { return };
		let Some(occurrence) = upcoming.occurrences.get(index).copied() else { return };
		let event = upcoming.events[occurrence.event].clone();
		let id = occurrence.id(&upcoming.events);
		let date = layout::date_of(self.zone, occurrence.starts_at);
		self.chosen = Some(Chosen { id, event, occurrence });
		self.open = true;
		if !self.period.contains(date) {
			self.show_date(date, self.period.view, cx);
		}
		cx.notify();
	}

	/// `↓`/`↑`: the next or previous event of the period, in start order.
	fn step_event(&mut self, forward: bool, cx: &mut Context<Self>) {
		let Some(screen) = &self.screen else { return };
		let order = screen.order();
		if order.is_empty() {
			return;
		}
		let current = self.chosen.as_ref().and_then(|chosen| screen.find(&chosen.id));
		let position = current.and_then(|index| order.iter().position(|candidate| *candidate == index));
		let next = match (position, forward) {
			(None, true) => 0,
			(None, false) => order.len() - 1,
			(Some(at), true) => (at + 1).min(order.len() - 1),
			(Some(at), false) => at.saturating_sub(1),
		};
		self.choose(order[next], false, cx);
	}

	pub fn next_event(&mut self, _: &mut Window, cx: &mut Context<Self>) {
		self.step_event(true, cx);
	}

	pub fn previous_event(&mut self, _: &mut Window, cx: &mut Context<Self>) {
		self.step_event(false, cx);
	}

	/// `↩`: the chosen event's details (the first of the period when none is chosen).
	pub fn open_event(&mut self, _: &mut Window, cx: &mut Context<Self>) {
		if self.chosen.is_none() {
			self.step_event(true, cx);
		}
		self.open = self.chosen.is_some();
		cx.notify();
	}

	/// `⎋`: closes the details, or the search, back to Upcoming.
	pub fn close(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		if self.date_open {
			self.close_date(window, cx);
		} else if self.open {
			self.open = false;
		} else if !self.search.read(cx).text().is_empty() {
			self.search.update(cx, |field, cx| field.set_text("", cx));
			self.results.clear();
		} else {
			self.chosen = None;
		}
		cx.notify();
	}

	/// Opens the web Agenda on the period's day (and the chosen event).
	pub fn open_in_browser(&mut self, _: &mut Window, cx: &mut Context<Self>) {
		let (date, id) = match &self.chosen {
			Some(chosen) if self.open => {
				(layout::date_of(self.zone, chosen.occurrence.starts_at), Some(chosen.id.as_str()))
			}
			_ => (self.period.anchor, None),
		};
		let url = format!("{}{}", self.host.record.server.trim_end_matches('/'), text::browser_path(date, id));
		if url.starts_with("https://") || url.starts_with("http://") {
			cx.open_url(&url);
		}
	}

	pub fn refresh(&mut self, _: &mut Window, _: &mut Context<Self>) {
		self.host.send(calendar::NAME, sync::refresh());
	}

	// MARK: Search

	pub fn focus_search(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		self.close_date(window, cx);
		let focus = self.search.read(cx).focus_handle(cx);
		window.focus(&focus, cx);
		cx.notify();
	}

	fn on_search_field(&mut self, event: TextFieldEvent, window: &mut Window, cx: &mut Context<Self>) {
		match event {
			TextFieldEvent::Changed => {
				if !self.search.read(cx).composing() {
					self.run_search(cx);
				}
			}
			TextFieldEvent::Submit => self.choose_result(window, cx),
			TextFieldEvent::Cancel => {
				if self.search.read(cx).text().is_empty() {
					window.focus(&self.focus, cx);
				} else {
					self.search.update(cx, |field, cx| field.set_text("", cx));
					self.results.clear();
				}
				cx.notify();
			}
			TextFieldEvent::Down => {
				self.result_index = (self.result_index + 1).min(self.results.len().saturating_sub(1));
				cx.notify();
			}
			TextFieldEvent::Up => {
				self.result_index = self.result_index.saturating_sub(1);
				cx.notify();
			}
		}
	}

	fn run_search(&mut self, cx: &mut Context<Self>) {
		let text = self.search.read(cx).text().to_string();
		if text.trim().is_empty() {
			self.results.clear();
			self.searching = None;
			cx.notify();
			return;
		}
		let (database, now) = (self.host.database.clone(), now_ms());
		self.searching = Some(cx.spawn(async move |this, cx| {
			let results = cx
				.background_executor()
				.spawn(async move {
					Store::open(&database, true)
						.ok()
						.and_then(|store| store::search(&store.conn, &text, now, SEARCH_MAX).ok())
						.unwrap_or_default()
				})
				.await;
			this.update(cx, |view, cx| {
				view.results = results;
				view.result_index = 0;
				cx.notify();
			})
			.ok();
		}));
	}

	/// Return in the search: the grid goes to the found event's next time (or its last), and its details open.
	fn choose_result(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		let Some(event) = self.results.get(self.result_index).cloned() else { return };
		self.show_event(event, cx);
		window.focus(&self.focus, cx);
	}

	fn show_event(&mut self, event: Event, cx: &mut Context<Self>) {
		let now = now_ms();
		let one = std::slice::from_ref(&event);
		let occurrence = calendar::expand(one, now, now + 400 * layout_day(), 1)
			.first()
			.copied()
			.or_else(|| calendar::expand(one, event.starts_at, event.starts_at + layout_day(), 1).first().copied())
			.unwrap_or(Occurrence { event: 0, starts_at: event.starts_at, ends_at: event.ends_at });
		let id = occurrence.id(one);
		let date = layout::date_of(self.zone, occurrence.starts_at);
		self.chosen = Some(Chosen { id, event, occurrence });
		self.open = true;
		self.show_date(date, self.period.view, cx);
	}

	// MARK: Go to date

	pub fn go_to_date(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		self.date_open = true;
		self.date_problem = None;
		self.date.update(cx, |field, cx| field.set_text("", cx));
		let focus = self.date.read(cx).focus_handle(cx);
		window.focus(&focus, cx);
		cx.notify();
	}

	fn close_date(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		if self.date_open {
			self.date_open = false;
			self.date_problem = None;
			window.focus(&self.focus, cx);
			cx.notify();
		}
	}

	fn on_date_field(&mut self, event: TextFieldEvent, window: &mut Window, cx: &mut Context<Self>) {
		match event {
			TextFieldEvent::Submit => {
				let today = layout::date_of(self.zone, now_ms());
				match text::parse_date(self.date.read(cx).text(), today) {
					Some(date) => {
						self.close_date(window, cx);
						self.show_date(date, self.period.view, cx);
					}
					None => {
						self.date_problem = Some("Type a date such as 14 March 2027, 2027-03-14 or friday.");
						cx.notify();
					}
				}
			}
			TextFieldEvent::Cancel => self.close_date(window, cx),
			TextFieldEvent::Changed => {
				if self.date_problem.take().is_some() {
					cx.notify();
				}
			}
			TextFieldEvent::Up | TextFieldEvent::Down => {}
		}
	}

	/// What the registry's enabled checks read ([`state`]): published as it changes and with every frame.
	fn publish_state(&self, cx: &mut Context<Self>) {
		let state = CalendarState {
			chosen: self.chosen.is_some(),
			open: self.open && self.chosen.is_some(),
			searching: !self.results.is_empty(),
			occurrences: self.screen.as_ref().map_or(0, |screen| screen.occurrences.len()),
			ready: self.screen.as_ref().is_some_and(|screen| screen.period == self.period),
		};
		let id = cx.entity_id();
		if let Some(active) = cx.try_global::<ActiveCalendar>()
			&& active.view.as_ref().is_some_and(|view| view.entity_id() == id)
			&& active.state != state
		{
			cx.global_mut::<ActiveCalendar>().state = state;
		}
	}
}

/// One read of the cache: the span around the period, laid out; the next 90 days; the sync's ranges; the chosen
/// event again.
fn read_cache(
	database: &std::path::Path,
	zone: Zone,
	period: Period,
	now: i64,
	chosen: Option<&str>,
) -> Result<Read, String> {
	let store = Store::open(database, true).map_err(|error| format!("opening the cache: {error}"))?;
	let span = screen::span(zone, &period);
	let events = Arc::new(
		store::events_in_range(&store.conn, span.0, span.1).map_err(|error| format!("reading the period: {error}"))?,
	);
	let built = Screen::build(events.clone(), zone, period);
	let (start, end) = layout::upcoming_range(zone, now);
	let upcoming_events = Arc::new(
		store::events_in_range(&store.conn, now, end).map_err(|error| format!("reading the next 90 days: {error}"))?,
	);
	let mut occurrences = calendar::expand(&upcoming_events, start.max(now), end, screen::SCREEN_MAX);
	occurrences.retain(|occurrence| occurrence.ends_at > now);
	occurrences.truncate(UPCOMING_MAX);
	let chosen = chosen.map(|id| store::event(&store.conn, id).ok().flatten());
	Ok(Read {
		period,
		held: Held { span, events },
		screen: built,
		upcoming: Upcoming { events: upcoming_events, occurrences },
		window: store::held(&store.conn).ok().flatten(),
		chosen,
	})
}

fn now_ms() -> i64 {
	std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |since| since.as_millis() as i64)
}

fn layout_day() -> i64 {
	calendar::zone::DAY_MS
}

/// An event's colour: its label colour, mixed as a swatch is.
fn event_color(theme: &Theme, event: &Event) -> Hsla {
	theme.swatch(LABEL_COLORS[event.color_index() % LABEL_COLORS.len()].1).into()
}

/// What VoiceOver reads for an event: "title, day, from, to" (PLAN.md 7.4).
fn spoken(zone: Zone, event: &Event, occurrence: &Occurrence) -> SharedString {
	let date = layout::date_of(zone, occurrence.starts_at);
	let title = if event.title.is_empty() { "No title" } else { event.title.as_str() };
	SharedString::from(format!(
		"{title}, {}, {}",
		text::long_date(date),
		text::time_range(zone, occurrence.starts_at, occurrence.ends_at)
	))
}

fn title_of(event: &Event) -> SharedString {
	if event.title.is_empty() { "No title".into() } else { SharedString::from(event.title.clone()) }
}

// MARK: Drawing

impl CalendarView {
	fn toolbar(&self, theme: &Theme, cx: &mut Context<Self>) -> impl IntoElement {
		let p = &theme.palette;
		let views = [View::Day, View::Week, View::Month];
		let segments = div()
			.id("calendar-views")
			.role(Role::Group)
			.aria_label("View")
			.flex()
			.p(px(2.))
			.gap(px(2.))
			.rounded(px(theme.metrics.r_seg))
			.bg(p.segment_track)
			.children(views.into_iter().map(|view| {
				let on = view == self.period.view;
				div()
					.id(SharedString::from(format!("calendar-view-{}", view.name().to_lowercase())))
					.role(Role::Button)
					.aria_label(view.name())
					.aria_selected(on)
					.px(px(12.))
					.h(px(theme.metrics.control - 4.))
					.flex()
					.items_center()
					.rounded(px(theme.metrics.r_seg - 2.))
					.text_size(px(13.))
					.cursor_pointer()
					.text_color(if on { p.ink } else { p.ink_2 })
					.when(on, |segment| segment.bg(p.segment_on).font_weight(FontWeight::MEDIUM))
					.child(view.name())
					.on_click(cx.listener(move |calendar, _, _, cx| calendar.show_view(view, cx)))
			}));
		div()
			.px(px(18.))
			.pt(px(14.))
			.pb(px(10.))
			.flex()
			.flex_col()
			.gap(px(8.))
			.child(
				div()
					.flex()
					.items_center()
					.gap(px(8.))
					.child(
						div()
							.id("calendar-title")
							.role(Role::Status)
							.flex_1()
							.min_w_0()
							.truncate()
							.text_size(px(17.))
							.font_weight(FontWeight::BOLD)
							.text_color(p.ink)
							.child(SharedString::from(text::period_title(&self.period))),
					)
					.child(
						kit::glass_button(theme, "calendar-previous", "‹", ButtonKind::Plain)
							.aria_label("Previous")
							.on_click(cx.listener(|calendar, _, window, cx| calendar.previous(window, cx))),
					)
					.child(
						kit::glass_button(theme, "calendar-today", "Today", ButtonKind::Plain)
							.on_click(cx.listener(|calendar, _, window, cx| calendar.today(window, cx))),
					)
					.child(
						kit::glass_button(theme, "calendar-next", "›", ButtonKind::Plain)
							.aria_label("Next")
							.on_click(cx.listener(|calendar, _, window, cx| calendar.next(window, cx))),
					)
					.child(segments),
			)
			.when(self.date_open, |toolbar| {
				toolbar.child(
					div()
						.flex()
						.flex_col()
						.gap(px(4.))
						.child(div().id("calendar-date").child(self.date.clone()))
						.when_some(self.date_problem, |field, problem| {
							field.child(
								div()
									.id("calendar-date-problem")
									.role(Role::Alert)
									.text_size(px(12.))
									.text_color(p.warn)
									.child(problem),
							)
						}),
				)
			})
	}

	fn grid(&mut self, theme: &Theme, cx: &mut Context<Self>) -> gpui::AnyElement {
		let Some(screen) = &self.screen else {
			return div().flex_1().into_any_element();
		};
		match screen.period.view {
			View::Month => self.month(theme, cx).into_any_element(),
			View::Day | View::Week => self.days(theme, cx).into_any_element(),
		}
	}

	/// Day and week: the day heads, the all-day strip and the hours.
	fn days(&mut self, theme: &Theme, cx: &mut Context<Self>) -> impl IntoElement {
		let p = &theme.palette;
		let zone = self.zone;
		let today = layout::date_of(zone, self.now);
		let chosen = self.chosen.as_ref().map(|chosen| chosen.id.clone());
		let Some(screen) = &self.screen else { return div() };
		let dates: Vec<NaiveDate> = screen.period.dates().collect();
		let count = dates.len() as f32;
		let heads = div().flex().pl(px(GUTTER)).border_b_1().border_color(p.hair).children(dates.iter().map(|date| {
			let is_today = *date == today;
			let date = *date;
			div()
				.id(SharedString::from(format!("calendar-head-{date}")))
				.role(Role::Button)
				.aria_label(SharedString::from(text::long_date(date)))
				.flex_1()
				.min_w_0()
				.py(px(6.))
				.flex()
				.justify_center()
				.items_center()
				.gap(px(6.))
				.cursor_pointer()
				.text_size(px(13.))
				.text_color(p.ink_2)
				.child(text::short_weekday(date))
				.child(
					div()
						.px(px(6.))
						.rounded(px(theme.metrics.r_ctl))
						.font_weight(FontWeight::SEMIBOLD)
						.when(is_today, |day| day.bg(p.kite_a).text_color(p.on_kite))
						.when(!is_today, |day| day.text_color(p.ink))
						.child(SharedString::from(date.day().to_string())),
				)
				.on_click(cx.listener(move |calendar, _, _, cx| calendar.show_date(date, View::Day, cx)))
		}));
		let lanes = screen.bars.iter().map(|bar| bar.lane + 1).max().unwrap_or(0);
		let strip = div()
			.id("calendar-all-day")
			.role(Role::List)
			.aria_label("All day")
			.relative()
			.ml(px(GUTTER))
			.h(px(lanes as f32 * LANE + if lanes > 0 { 4. } else { 0. }))
			.border_b_1()
			.border_color(p.hair)
			.children(screen.bars.iter().map(|bar| {
				let occurrence = &screen.occurrences[bar.occurrence];
				let event = screen.event(occurrence);
				let color = event_color(theme, event);
				let index = bar.occurrence;
				let is_chosen = chosen.as_deref() == Some(occurrence.id(&screen.events).as_str());
				div()
					.id(("calendar-bar", index))
					.role(Role::ListItem)
					.aria_label(spoken(zone, event, occurrence))
					.aria_selected(is_chosen)
					.absolute()
					.top(px(2. + bar.lane as f32 * LANE))
					.left(relative(bar.first as f32 / count))
					.w(relative((bar.last - bar.first + 1) as f32 / count))
					.h(px(LANE - 2.))
					.px(px(6.))
					.flex()
					.items_center()
					.rounded(px(4.))
					.bg(color.opacity(if is_chosen { 0.45 } else { 0.22 }))
					.border_l_2()
					.border_color(color)
					.text_size(px(12.))
					.text_color(p.ink)
					.truncate()
					.cursor_pointer()
					.child(title_of(event))
					.on_click(cx.listener(move |calendar, _, _, cx| calendar.choose(index, true, cx)))
			}));
		let hours = div().w(px(GUTTER)).flex_none().children((0..24).map(|hour| {
			div()
				.h(px(HOUR))
				.pr(px(8.))
				.flex()
				.justify_end()
				.text_size(px(11.))
				.text_color(p.ink_2)
				.when(hour > 0, |label| label.child(SharedString::from(format!("{hour:02}:00"))))
		}));
		let now_minutes = {
			let wall = layout::wall_time(zone, self.now);
			wall.time().signed_duration_since(chrono::NaiveTime::MIN).num_seconds() as f32 / 60.
		};
		let columns =
			div().flex_1().flex().relative().children(dates.iter().enumerate().map(|(day, date)| {
				let blocks = screen.columns.get(day).cloned().unwrap_or_default();
				div()
					.id(("calendar-day", day))
					.role(Role::List)
					.aria_label(SharedString::from(text::long_date(*date)))
					.flex_1()
					.min_w_0()
					.relative()
					.h(px(24. * HOUR))
					.border_l_1()
					.border_color(p.hair)
					// Hour lines.
					.children((1..24).map(|hour| {
						div().absolute().left_0().right_0().top(px(hour as f32 * HOUR)).h(px(1.)).bg(p.hair)
					}))
					.children(blocks.into_iter().map(|block| {
						let occurrence = &screen.occurrences[block.occurrence];
						let event = screen.event(occurrence);
						let color = event_color(theme, event);
						let index = block.occurrence;
						let is_chosen = chosen.as_deref() == Some(occurrence.id(&screen.events).as_str());
						let height = (block.bottom - block.top) / 60. * HOUR;
						let width = 1. / block.columns as f32;
						div()
							.id(("calendar-block", index * 8 + day))
							.role(Role::ListItem)
							.aria_label(spoken(zone, event, occurrence))
							.aria_selected(is_chosen)
							.absolute()
							.top(px(block.top / 60. * HOUR))
							.h(px((height - 1.).max(10.)))
							.left(relative(block.column as f32 * width))
							.w(relative(width))
							.pr(px(2.))
							.cursor_pointer()
							.child(
								div()
									.size_full()
									.px(px(6.))
									.py(px(2.))
									.overflow_hidden()
									.rounded(px(5.))
									.bg(color.opacity(if is_chosen { 0.5 } else { 0.24 }))
									.border_l_2()
									.border_color(color)
									.when(event.tentative(), |block| block.opacity(0.7))
									.text_size(px(12.))
									.text_color(p.ink)
									.child(div().truncate().font_weight(FontWeight::MEDIUM).child(title_of(event)))
									.when(height >= 34., |block| {
										block.child(div().truncate().text_color(p.ink_2).child(SharedString::from(
											text::time_range(zone, occurrence.starts_at, occurrence.ends_at),
										)))
									}),
							)
							.on_click(cx.listener(move |calendar, _, _, cx| calendar.choose(index, true, cx)))
					}))
					.when(*date == today, |column| {
						column.child(
							div()
								.id("calendar-now")
								.absolute()
								.left_0()
								.right_0()
								.top(px(now_minutes / 60. * HOUR))
								.h(px(2.))
								.bg(p.kite_b),
						)
					})
			}));
		if self.scroll_pending > 0 && self.scroll.max_offset().y > px(0.) {
			self.scroll_pending = 0;
			// The morning, or an hour before now when today is shown.
			let hour = if screen.period.contains(today) { (now_minutes / 60. - 1.).clamp(0., 16.) } else { 7.5 };
			self.scroll.set_offset(point(px(0.), px(-hour * HOUR)));
		} else if self.scroll_pending > 0 {
			self.scroll_pending -= 1;
			cx.notify();
		}
		div().flex_1().min_h_0().flex().flex_col().child(heads).child(strip).child(
			div()
				.id("calendar-hours")
				.flex_1()
				.min_h_0()
				.overflow_y_scroll()
				.track_scroll(&self.scroll)
				.child(div().flex().child(hours).child(columns)),
		)
	}

	fn month(&self, theme: &Theme, cx: &mut Context<Self>) -> impl IntoElement {
		let p = &theme.palette;
		let zone = self.zone;
		let today = layout::date_of(zone, self.now);
		let chosen = self.chosen.as_ref().map(|chosen| chosen.id.clone());
		let Some(screen) = &self.screen else { return div() };
		let month = screen.period.anchor.month();
		let dates: Vec<NaiveDate> = screen.period.dates().collect();
		let heads = div().flex().border_b_1().border_color(p.hair).children(dates.iter().take(7).map(|date| {
			div()
				.flex_1()
				.py(px(6.))
				.text_center()
				.text_size(px(12.))
				.text_color(p.ink_2)
				.child(text::short_weekday(*date))
		}));
		let rows = dates.chunks(7).enumerate().map(|(row, week)| {
			div().flex_1().min_h_0().flex().border_b_1().border_color(p.hair).children(week.iter().enumerate().map(
				|(column, date)| {
					let day = row * 7 + column;
					let date = *date;
					let items = screen.cells.get(day).cloned().unwrap_or_default();
					let more = items.len().saturating_sub(CELL_ROWS);
					let is_today = date == today;
					div()
						.id(("calendar-cell", day))
						.role(Role::List)
						.aria_label(SharedString::from(text::long_date(date)))
						.flex_1()
						.min_w_0()
						.p(px(4.))
						.flex()
						.flex_col()
						.gap(px(2.))
						.border_l_1()
						.border_color(p.hair)
						.child(
							div()
								.id(("calendar-cell-day", day))
								.role(Role::Button)
								.aria_label(SharedString::from(format!("Show {}", text::long_date(date))))
								.flex()
								.child(
									div()
										.px(px(6.))
										.rounded(px(theme.metrics.r_ctl))
										.text_size(px(12.))
										.font_weight(FontWeight::SEMIBOLD)
										.cursor_pointer()
										.text_color(if date.month() == month { p.ink } else { p.ink_2 })
										.when(is_today, |day| day.bg(p.kite_a).text_color(p.on_kite))
										.child(SharedString::from(date.day().to_string())),
								)
								.on_click(
									cx.listener(move |calendar, _, _, cx| calendar.show_date(date, View::Day, cx)),
								),
						)
						.children(items.into_iter().take(CELL_ROWS).map(|index| {
							let occurrence = &screen.occurrences[index];
							let event = screen.event(occurrence);
							let color = event_color(theme, event);
							let is_chosen = chosen.as_deref() == Some(occurrence.id(&screen.events).as_str());
							let whole = layout::is_all_day(occurrence, zone);
							div()
								.id(("calendar-item", index * 64 + day))
								.role(Role::ListItem)
								.aria_label(spoken(zone, event, occurrence))
								.aria_selected(is_chosen)
								.flex()
								.items_center()
								.gap(px(4.))
								.px(px(4.))
								.rounded(px(4.))
								.text_size(px(12.))
								.text_color(p.ink)
								.cursor_pointer()
								.when(whole, |item| item.bg(color.opacity(0.22)))
								.when(is_chosen, |item| item.bg(color.opacity(0.45)))
								.child(div().size(px(6.)).flex_none().rounded(px(3.)).bg(color))
								.when(!whole, |item| {
									item.child(div().flex_none().text_color(p.ink_2).child(SharedString::from(
										text::clock(layout::wall_time(zone, occurrence.starts_at)),
									)))
								})
								.child(div().truncate().child(title_of(event)))
								.on_click(cx.listener(move |calendar, _, _, cx| calendar.choose(index, true, cx)))
						}))
						.when(more > 0, |cell| {
							cell.child(
								div()
									.id(("calendar-more", day))
									.role(Role::Button)
									.px(px(4.))
									.text_size(px(11.))
									.text_color(p.ink_2)
									.cursor_pointer()
									.child(SharedString::from(format!("{more} more")))
									.on_click(
										cx.listener(move |calendar, _, _, cx| calendar.show_date(date, View::Day, cx)),
									),
							)
						})
				},
			))
		});
		div().flex_1().min_h_0().flex().flex_col().child(heads).children(rows)
	}

	/// The right sheet: the search field, then what was found, the chosen event, or Upcoming.
	fn side(&self, theme: &Theme, cx: &mut Context<Self>) -> impl IntoElement {
		let p = &theme.palette;
		let typed = !self.search.read(cx).text().trim().is_empty();
		let body: gpui::AnyElement = if typed {
			self.results_list(theme, cx).into_any_element()
		} else if let Some(chosen) = self.chosen.as_ref().filter(|_| self.open) {
			self.details(chosen, theme, cx).into_any_element()
		} else {
			self.upcoming_list(theme, cx).into_any_element()
		};
		kit::sheet(theme, Depth::Near)
			.id("calendar-side")
			.role(Role::Region)
			.aria_label("Event")
			.w(px(320.))
			.h_full()
			.flex_none()
			.flex()
			.flex_col()
			.text_color(p.ink)
			.child(div().id("calendar-search").px(px(16.)).pt(px(14.)).pb(px(8.)).child(self.search.clone()))
			.child(div().id("calendar-side-body").flex_1().min_h_0().overflow_y_scroll().child(body))
	}

	fn results_list(&self, theme: &Theme, cx: &mut Context<Self>) -> gpui::AnyElement {
		let p = &theme.palette;
		if self.results.is_empty() {
			return div()
				.h(px(200.))
				.child(kit::empty_state(
					theme,
					"calendar-no-results",
					"No events match",
					"Search looks in titles, places and descriptions.",
				))
				.into_any_element();
		}
		div()
			.id("calendar-results")
			.role(Role::List)
			.aria_label("Events found")
			.px(px(10.))
			.flex()
			.flex_col()
			.children(self.results.iter().enumerate().map(|(index, event)| {
				let on = index == self.result_index;
				let event_owned = event.clone();
				let when = match text::repeat_text(event) {
					Some(repeat) => repeat,
					None => text::long_date(layout::date_of(self.zone, event.starts_at)),
				};
				div()
					.id(("calendar-result", index))
					.role(Role::ListItem)
					.aria_label(SharedString::from(format!("{}, {when}", title_of(event))))
					.aria_selected(on)
					.px(px(8.))
					.py(px(6.))
					.rounded(px(theme.metrics.r_ctl))
					.cursor_pointer()
					.when(on, |row| row.bg(p.row_open))
					.flex()
					.gap(px(8.))
					.items_center()
					.child(div().size(px(8.)).flex_none().rounded(px(4.)).bg(event_color(theme, event)))
					.child(
						div()
							.min_w_0()
							.flex()
							.flex_col()
							.child(div().truncate().font_weight(FontWeight::MEDIUM).child(title_of(event)))
							.child(
								div().truncate().text_size(px(12.)).text_color(p.ink_2).child(SharedString::from(when)),
							),
					)
					.on_click(cx.listener(move |calendar, _, window, cx| {
						calendar.show_event(event_owned.clone(), cx);
						window.focus(&calendar.focus, cx);
					}))
			}))
			.into_any_element()
	}

	fn details(&self, chosen: &Chosen, theme: &Theme, cx: &mut Context<Self>) -> impl IntoElement {
		let p = &theme.palette;
		let (zone, event, occurrence) = (self.zone, &chosen.event, &chosen.occurrence);
		let date = layout::date_of(zone, occurrence.starts_at);
		let event_zone = event.zone();
		let line = |text: String| div().text_size(px(13.)).text_color(p.ink_2).child(SharedString::from(text));
		let mut card = div()
			.id("calendar-details")
			.role(Role::Group)
			.aria_label(spoken(zone, event, occurrence))
			.px(px(18.))
			.pb(px(18.))
			.flex()
			.flex_col()
			.gap(px(6.))
			.child(
				div()
					.flex()
					.items_center()
					.gap(px(8.))
					.child(div().size(px(10.)).flex_none().rounded(px(5.)).bg(event_color(theme, event)))
					.child(div().text_size(px(17.)).font_weight(FontWeight::BOLD).child(title_of(event))),
			)
			.child(div().text_size(px(13.)).child(SharedString::from(text::long_date(date))))
			.child(line(text::time_range(zone, occurrence.starts_at, occurrence.ends_at)));
		// Kept in its own zone: say when that is there too.
		if event_zone.name() != zone.name() && !layout::is_all_day(occurrence, zone) {
			card = card.child(line(format!(
				"{} in {}",
				text::time_range(event_zone, occurrence.starts_at, occurrence.ends_at),
				text::zone_label(&event_zone.name())
			)));
		}
		if let Some(repeat) = text::repeat_text(event) {
			card = card.child(line(repeat));
		}
		if event.tentative() {
			card = card.child(line("Tentative".to_string()));
		}
		if !event.location.is_empty() {
			card = card.child(div().pt(px(6.)).text_size(px(13.)).child(SharedString::from(event.location.clone())));
		}
		if !event.description.is_empty() {
			card = card.child(
				div()
					.pt(px(6.))
					.text_size(px(13.))
					.text_color(p.ink)
					.child(SharedString::from(event.description.clone())),
			);
		}
		if !event.attendees.is_empty() {
			card = card
				.child(
					div()
						.pt(px(8.))
						.text_size(px(12.))
						.font_weight(FontWeight::SEMIBOLD)
						.text_color(p.ink_2)
						.child("Guests"),
				)
				.children(event.attendees.iter().map(|guest| line(guest.clone())));
		}
		if let Some(organizer) = &event.organizer {
			card = card.child(line(format!("Organized by {organizer}")));
		}
		card.child(
			div()
				.pt(px(10.))
				.flex()
				.gap(px(8.))
				.child(
					kit::glass_button(theme, "calendar-browser", "Open in Browser", ButtonKind::Plain)
						.on_click(cx.listener(|calendar, _, window, cx| calendar.open_in_browser(window, cx))),
				)
				.child(kit::glass_button(theme, "calendar-close", "Close", ButtonKind::Plain).on_click(cx.listener(
					|calendar, _, _, cx| {
						calendar.open = false;
						cx.notify();
					},
				))),
		)
	}

	fn upcoming_list(&self, theme: &Theme, cx: &mut Context<Self>) -> impl IntoElement {
		let p = &theme.palette;
		let zone = self.zone;
		let header = div().px(px(18.)).pb(px(6.)).text_size(px(15.)).font_weight(FontWeight::BOLD).child("Upcoming");
		let Some(upcoming) = &self.upcoming else { return div().child(header) };
		if upcoming.occurrences.is_empty() {
			return div().child(header).child(div().h(px(200.)).child(kit::empty_state(
				theme,
				"calendar-upcoming-empty",
				"Nothing planned",
				"Nothing in the next 90 days.",
			)));
		}
		let today = layout::date_of(zone, self.now);
		let days = layout::upcoming_days(&upcoming.occurrences, zone, self.now);
		div().child(header).child(
			div().id("calendar-upcoming").role(Role::List).aria_label("Upcoming").px(px(10.)).children(
				days.into_iter().map(|(date, items)| {
					let heading = match (date - today).num_days() {
						0 => "Today".to_string(),
						1 => "Tomorrow".to_string(),
						_ => text::long_date(date),
					};
					div()
						.pt(px(8.))
						.child(
							div()
								.px(px(8.))
								.pb(px(2.))
								.text_size(px(12.))
								.font_weight(FontWeight::SEMIBOLD)
								.text_color(p.ink_2)
								.child(SharedString::from(heading)),
						)
						.children(items.into_iter().map(|index| {
							let occurrence = &upcoming.occurrences[index];
							let event = &upcoming.events[occurrence.event];
							div()
								.id(("calendar-upcoming", index))
								.role(Role::ListItem)
								.aria_label(spoken(zone, event, occurrence))
								.px(px(8.))
								.py(px(4.))
								.rounded(px(theme.metrics.r_ctl))
								.flex()
								.items_center()
								.gap(px(8.))
								.cursor_pointer()
								.hover(|row| row.bg(p.row_hover))
								.child(div().size(px(8.)).flex_none().rounded(px(4.)).bg(event_color(theme, event)))
								.child(div().w(px(92.)).flex_none().text_size(px(12.)).text_color(p.ink_2).child(
									SharedString::from(text::time_range(
										zone,
										occurrence.starts_at,
										occurrence.ends_at,
									)),
								))
								.child(div().min_w_0().truncate().text_size(px(13.)).child(title_of(event)))
								.on_click(cx.listener(move |calendar, _, _, cx| calendar.choose_upcoming(index, cx)))
						}))
				}),
			),
		)
	}
}

impl Focusable for CalendarView {
	fn focus_handle(&self, _: &App) -> FocusHandle {
		self.focus.clone()
	}
}

impl Render for CalendarView {
	fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
		let theme = theme(window, cx);
		self.reads.renders += 1;
		self.publish_state(cx);
		if self.screen.is_some()
			&& let Some(started) = self.opened_at.take()
		{
			let detail = self.detail("from=open", cx);
			self.frame_metrics.push((Metric::CalendarOpen, started, detail));
		}
		let measured = std::mem::take(&mut self.frame_metrics);
		let log = self.log.clone();
		let grid = self.grid(&theme, cx);
		let main = kit::sheet(&theme, Depth::Near)
			.id("calendar-grid")
			.role(Role::Region)
			.aria_label(SharedString::from(format!("Calendar, {}", text::period_title(&self.period))))
			.flex_1()
			.min_w_0()
			.h_full()
			.flex()
			.flex_col()
			.text_color(theme.palette.ink)
			.child(self.toolbar(&theme, cx))
			.child(grid);
		div()
			.id("calendar")
			.key_context(CONTEXT)
			.track_focus(&self.focus)
			.size_full()
			.flex()
			.gap(px(theme.metrics.gap))
			.child(main)
			.child(self.side(&theme, cx))
			// Painted last: the measurements waiting for this frame end as it is drawn.
			.when(!measured.is_empty(), |calendar| {
				calendar.child(
					canvas(
						|_, _, _| {},
						move |_, _, _, _| {
							for (metric, started, detail) in &measured {
								log.record(*metric, started.elapsed().as_secs_f64() * 1000.0, detail);
							}
						},
					)
					.absolute()
					.size_0(),
				)
			})
	}
}
