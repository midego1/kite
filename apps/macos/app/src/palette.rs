//! The command palette (⌘K, PLAN.md 3.1): every command of the registry (`commands.rs`) that can run now, found by
//! typing, each with its key. The commands of the view that had the focus (the mail list and the open
//! conversation, later a module's) come first, the app's after; a command that cannot run now (nothing open, no
//! rows) is left out. Return runs the chosen one, ↑ and ↓ choose, Escape or a click outside closes it, and the
//! focus goes back where it was.
//!
//! The same sheet also asks for one of a few choices (Move to… lists the folders, [`Palette::choose`]): typing
//! filters them alike, and Return hands the chosen one's index back ([`PaletteEvent::Chose`]).
//!
//! Opening it and each keystroke in it are measured to the frame they draw (`palette_open`, `palette_filter`;
//! budget: one frame at 120 Hz, PLAN.md 4.1).

use std::rc::Rc;
use std::time::Instant;

use gpui::{
	AnyElement, App, AppContext as _, Context, Entity, EventEmitter, FocusHandle, Focusable, FontWeight,
	InteractiveElement as _, IntoElement, KeyContext, MouseButton, ParentElement as _, Render, Role, ScrollStrategy,
	SharedString, StatefulInteractiveElement as _, Styled as _, Subscription, UniformListScrollHandle, Window, canvas,
	div, prelude::FluentBuilder as _, px, uniform_list,
};
use kite_core::timing::{Metric, TimingLog};
use kite_glass::Depth;
use kite_glass::kit;

use crate::commands::{self, COMMANDS, Command};
use crate::shell::{AppState, theme};
use crate::text_field::{TextField, TextFieldEvent};

/// The palette's own command, which it does not list.
const OWN_ID: &str = "view.command_palette";
const ROW_HEIGHT: f32 = 36.;
const VISIBLE_ROWS: usize = 10;

/// What the palette tells the shell.
pub enum PaletteEvent {
	/// Close it, running nothing.
	Dismiss,
	/// Close it and run this command.
	Run(&'static Command),
	/// Close it: this choice (its index) was chosen.
	Chose(usize),
}

/// What an entry does when chosen.
#[derive(Clone, Copy)]
enum Does {
	Run(&'static Command),
	Choose(usize),
}

/// What the palette's parts are called: the sheet, its field and placeholder, its list, and when nothing matches.
pub struct Words {
	pub sheet: &'static str,
	pub field: &'static str,
	pub placeholder: &'static str,
	pub list: &'static str,
	pub nothing: &'static str,
}

const COMMAND_WORDS: Words = Words {
	sheet: "Command palette",
	field: "Command",
	placeholder: "Type a command",
	list: "Commands",
	nothing: "No command matches",
};

struct Entry {
	does: Does,
	key: Option<SharedString>,
	name: SharedString,
}

pub struct Palette {
	field: Entity<TextField>,
	words: Words,
	/// Every command it can offer, the view's own first.
	entries: Vec<Entry>,
	/// The entries that answer the query, best first.
	shown: Vec<usize>,
	selected: usize,
	scroll: UniformListScrollHandle,
	log: Rc<TimingLog>,
	/// Measurements that end when the next frame is drawn.
	frame_metrics: Vec<(Metric, Instant, String)>,
	_field: Subscription,
}

impl EventEmitter<PaletteEvent> for Palette {}

impl Palette {
	/// `contexts`: the key contexts where the focus was (outermost first); `opened`: when ⌘K was pressed.
	pub fn new(contexts: &[KeyContext], opened: Instant, window: &mut Window, cx: &mut Context<Self>) -> Palette {
		let mut entries: Vec<(bool, Entry)> = COMMANDS
			.iter()
			.filter(|command| command.id != OWN_ID && commands::applies_in(command, contexts) && command.is_enabled(cx))
			.map(|command| {
				(
					command.context.is_none(),
					Entry {
						does: Does::Run(command),
						key: command.key.map(|key| commands::key_label(key).into()),
						name: command.name.into(),
					},
				)
			})
			.collect();
		// The view's own commands first, each group in the registry's order.
		entries.sort_by_key(|(app, _)| *app);
		let entries: Vec<Entry> = entries.into_iter().map(|(_, entry)| entry).collect();
		let detail = format!("kind={};commands={}", cx.global::<AppState>().launch_kind, entries.len());
		Palette::build(entries, COMMAND_WORDS, (opened, detail), window, cx)
	}

	/// Asks for one of `choices`.
	pub fn choose(choices: Vec<String>, words: Words, window: &mut Window, cx: &mut Context<Self>) -> Palette {
		let entries = choices
			.into_iter()
			.enumerate()
			.map(|(index, name)| Entry { does: Does::Choose(index), key: None, name: name.into() })
			.collect();
		let detail = format!("kind={};choices", cx.global::<AppState>().launch_kind);
		let mut palette = Palette::build(entries, words, (Instant::now(), detail), window, cx);
		palette.frame_metrics.clear();
		palette
	}

	fn build(
		entries: Vec<Entry>,
		words: Words,
		(opened, detail): (Instant, String),
		window: &mut Window,
		cx: &mut Context<Self>,
	) -> Palette {
		let field = cx.new(|cx| TextField::new(words.field, words.placeholder, cx));
		let subscription = cx.subscribe_in(&field, window, |palette: &mut Palette, _, event, _, cx| {
			palette.on_field(*event, cx);
		});
		field.read(cx).focus_handle(cx).focus(window, cx);
		let shown = (0..entries.len()).collect();
		let log = cx.global::<AppState>().log.clone();
		Palette {
			field,
			words,
			entries,
			shown,
			selected: 0,
			scroll: UniformListScrollHandle::new(),
			log,
			frame_metrics: vec![(Metric::PaletteOpen, opened, detail)],
			_field: subscription,
		}
	}

	fn on_field(&mut self, event: TextFieldEvent, cx: &mut Context<Self>) {
		match event {
			TextFieldEvent::Changed => {
				let started = Instant::now();
				self.filter(cx);
				let detail = format!(
					"kind={};shown={};chars={}",
					cx.global::<AppState>().launch_kind,
					self.shown.len(),
					self.field.read(cx).text().chars().count()
				);
				self.frame_metrics.push((Metric::PaletteFilter, started, detail));
			}
			TextFieldEvent::Down => self.select(self.selected.saturating_add(1)),
			TextFieldEvent::Up => self.select(self.selected.saturating_sub(1)),
			TextFieldEvent::Submit => self.run(self.selected, cx),
			TextFieldEvent::Cancel => cx.emit(PaletteEvent::Dismiss),
		}
		cx.notify();
	}

	/// Keeps the entries that answer the query, best first (ties in the registry's order).
	fn filter(&mut self, cx: &mut Context<Self>) {
		let query = self.field.read(cx).text().to_string();
		let mut scored: Vec<(u32, usize)> = self
			.entries
			.iter()
			.enumerate()
			.filter_map(|(index, entry)| commands::rank(&query, &entry.name).map(|score| (score, index)))
			.collect();
		scored.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.cmp(&b.1)));
		self.shown = scored.into_iter().map(|(_, index)| index).collect();
		self.selected = 0;
		self.scroll.scroll_to_item(0, ScrollStrategy::Top);
	}

	fn select(&mut self, index: usize) {
		if self.shown.is_empty() {
			return;
		}
		self.selected = index.min(self.shown.len() - 1);
		self.scroll.scroll_to_item(self.selected, ScrollStrategy::Nearest);
	}

	fn run(&mut self, index: usize, cx: &mut Context<Self>) {
		if let Some(entry) = self.shown.get(index).and_then(|entry| self.entries.get(*entry)) {
			cx.emit(match entry.does {
				Does::Run(command) => PaletteEvent::Run(command),
				Does::Choose(choice) => PaletteEvent::Chose(choice),
			});
		}
	}

	/// The query typed so far (the smoke run).
	pub fn query<'a>(&self, cx: &'a App) -> &'a str {
		self.field.read(cx).text()
	}

	/// The ids of the commands listed, in order, or the choices' names (the smoke run).
	pub fn listed(&self) -> Vec<&str> {
		self.shown
			.iter()
			.map(|index| match self.entries[*index].does {
				Does::Run(command) => command.id,
				Does::Choose(_) => &self.entries[*index].name,
			})
			.collect()
	}

	fn rows(&self, range: std::ops::Range<usize>, window: &mut Window, cx: &mut Context<Self>) -> Vec<AnyElement> {
		let theme = theme(window, cx);
		let p = &theme.palette;
		range
			.filter_map(|row| {
				let entry = self.entries.get(*self.shown.get(row)?)?;
				let selected = row == self.selected;
				let label: SharedString = match &entry.key {
					Some(key) => format!("{}, {key}", entry.name).into(),
					None => entry.name.clone(),
				};
				Some(
					div()
						.id(("command", row))
						.role(Role::ListItem)
						.aria_position_in_set(row + 1)
						.aria_size_of_set(self.shown.len())
						.aria_selected(selected)
						.aria_label(label)
						.h(px(ROW_HEIGHT))
						.px(px(12.))
						.flex()
						.items_center()
						.justify_between()
						.gap(px(12.))
						.rounded(px(theme.metrics.r_ctl))
						.cursor_pointer()
						.when(selected, |row| row.bg(p.row_open))
						.when(!selected, |row| {
							let hover = p.row_hover;
							row.hover(move |style| style.bg(hover))
						})
						.on_click(cx.listener(move |palette, _, _, cx| palette.run(row, cx)))
						.child(div().flex_1().min_w_0().truncate().text_color(p.ink).child(entry.name.clone()))
						.when_some(entry.key.clone(), |row, key| {
							row.child(
								div()
									.flex_none()
									.px(px(6.))
									.rounded(px(4.))
									.border_1()
									.border_color(p.hair)
									.text_size(px(12.))
									.text_color(p.ink_2)
									.child(key),
							)
						})
						.into_any_element(),
				)
			})
			.collect()
	}
}

impl Focusable for Palette {
	fn focus_handle(&self, cx: &App) -> FocusHandle {
		self.field.read(cx).focus_handle(cx)
	}
}

impl Render for Palette {
	fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
		let theme = theme(window, cx);
		let p = &theme.palette;
		let measured = std::mem::take(&mut self.frame_metrics);
		let log = self.log.clone();
		let rows = self.shown.len().clamp(1, VISIBLE_ROWS);
		let list: AnyElement = if self.shown.is_empty() {
			div()
				.id("palette-empty")
				.role(Role::Status)
				.aria_label(self.words.nothing)
				.h(px(ROW_HEIGHT))
				.px(px(12.))
				.flex()
				.items_center()
				.text_color(p.ink_2)
				.child(self.words.nothing)
				.into_any_element()
		} else {
			uniform_list(
				"palette-commands",
				self.shown.len(),
				cx.processor(|this: &mut Palette, range, window, cx| this.rows(range, window, cx)),
			)
			.track_scroll(&self.scroll)
			.h(px(ROW_HEIGHT * rows as f32))
			.into_any_element()
		};
		kit::sheet(&theme, Depth::Float)
			.id("palette")
			.key_context("Palette")
			.role(Role::Dialog)
			.aria_label(self.words.sheet)
			.w(px(560.))
			.p(px(10.))
			.flex()
			.flex_col()
			.gap(px(8.))
			// A click inside is the palette's, not the backdrop's.
			.on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
			.child(self.field.clone())
			.child(
				div()
					.id("palette-list")
					.role(Role::List)
					.aria_label(self.words.list)
					.font_weight(FontWeight::NORMAL)
					.child(list),
			)
			.when(!measured.is_empty(), |sheet| {
				sheet.child(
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
