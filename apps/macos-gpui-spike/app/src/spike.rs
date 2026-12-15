//! The window: everything it shows comes from the local store; nothing here touches the network.
//! Layout (the glass design, roughly): a sky, a smoked rail, the frosted list (or one lane per mailbox), and a
//! bright reader that is clear while nothing is open; the timing HUD sits at the bottom right.

use std::cell::RefCell;
use std::collections::HashSet;
use std::ops::Range;
use std::rc::Rc;
use std::sync::mpsc;

use gpui::{
	AnyElement, App, ClickEvent, Context, FocusHandle, FontWeight, KeyDownEvent, Rgba, ScrollEvent, ScrollHandle,
	ScrollStrategy, SharedString, Window, canvas, div, linear_color_stop, linear_gradient, point, prelude::*, px, rgba,
	uniform_list,
};
use kite_spike_core::dates;
use kite_spike_core::models::{ConversationRow, Folder, FolderCounts, ListScope, MailboxInfo};
use kite_spike_core::reader_text::{self, BlockKind, ReaderDoc};
use kite_spike_core::store::{SearchMode, Store};
use kite_spike_core::timing::{Metric, Span};

use crate::instruments::{Instruments, LOG, Probe, Slot};
use crate::meter::{BENCH_SECONDS, BENCH_SPEED, Meter, Target};
use crate::source::ConversationSource;
use crate::theme;

pub const ROW_HEIGHT: f32 = 66.0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Layout {
	List,
	Lanes,
}

impl Layout {
	fn name(self) -> &'static str {
		match self {
			Layout::List => "list",
			Layout::Lanes => "lanes",
		}
	}
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReaderMode {
	/// Plain text and simplified HTML, drawn by GPUI.
	Native,
	/// HTML in a WKWebView composited into the window (the `webview` build on macOS).
	#[allow(dead_code)]
	WebView,
}

pub struct Options {
	pub launch_kind: String,
	pub autobench: bool,
	pub autoquit: bool,
	pub search_mode: SearchMode,
	pub reader_mode: ReaderMode,
}

pub struct Spike {
	pub store: Option<Store>,
	pub load_error: Option<String>,
	writer: Option<mpsc::Sender<i64>>,
	pub mailboxes: Vec<MailboxInfo>,
	counts: FolderCounts,
	folder: Folder,
	mailbox_filter: Option<i64>,
	pub layout: Layout,
	pub list: ConversationSource,
	pub lanes: Vec<ConversationSource>,
	focused_lane: usize,
	reader: Option<ReaderDoc>,
	#[cfg_attr(not(all(target_os = "macos", feature = "webview")), allow(dead_code))]
	reader_title: Option<(String, i64)>,
	expanded: HashSet<i64>,
	reader_scroll: ScrollHandle,
	search: String,
	search_focused: bool,
	pub search_kind: &'static str,
	search_mode: SearchMode,
	pub reader_mode: ReaderMode,
	focus: FocusHandle,
	pub inst: Rc<RefCell<Instruments>>,
	pub meter: Meter,
	pub options: Options,
	after_launch_done: bool,
	#[cfg(all(target_os = "macos", feature = "webview"))]
	pub web: Option<crate::webview::WebReader>,
	pub tasks: Vec<gpui::Task<()>>,
}

impl Spike {
	pub fn new(options: Options, window: &mut Window, cx: &mut Context<Self>) -> Self {
		let path = kite_spike_core::paths::database();
		let mut load_error = None;
		let mut store = None;
		if !path.exists() {
			load_error = Some(format!(
				"No database at {}.\nSeed it first: cargo run --release --bin kite-gpui-seed",
				path.display()
			));
		} else {
			match Store::open(&path, false) {
				Ok(opened) => store = Some(opened),
				Err(error) => load_error = Some(format!("Could not open {}: {error}", path.display())),
			}
		}

		// The launch path: two indexed reads, then the first rows are drawn. No counts, no WebKit, no writer yet.
		let mut mailboxes = Vec::new();
		let mut list = ConversationSource::new(None);
		if let Some(store) = &store {
			match (store.mailboxes(), store.conversation_ids(ListScope { folder: Folder::Inbox, mailbox_id: None })) {
				(Ok(boxes), Ok(ids)) => {
					mailboxes = boxes;
					list.replace(ids);
					list.ensure(store, 0, 60);
				}
				(Err(error), _) | (_, Err(error)) => load_error = Some(format!("Could not read the database: {error}")),
			}
		}

		let focus = cx.focus_handle();
		window.focus(&focus, cx);
		let inst = Rc::new(RefCell::new(Instruments::new(options.launch_kind.clone())));
		Spike {
			store,
			load_error,
			writer: None,
			mailboxes,
			counts: FolderCounts::default(),
			folder: Folder::Inbox,
			mailbox_filter: None,
			layout: Layout::List,
			list,
			lanes: Vec::new(),
			focused_lane: 0,
			reader: None,
			reader_title: None,
			expanded: HashSet::new(),
			reader_scroll: ScrollHandle::new(),
			search: String::new(),
			search_focused: false,
			search_kind: "live",
			search_mode: options.search_mode,
			reader_mode: options.reader_mode,
			focus,
			inst,
			meter: Meter::new(),
			options,
			after_launch_done: false,
			#[cfg(all(target_os = "macos", feature = "webview"))]
			web: None,
			tasks: Vec::new(),
		}
	}

	fn mailbox(&self, id: i64) -> Option<&MailboxInfo> {
		self.mailboxes.iter().find(|mailbox| mailbox.id == id)
	}

	fn probe(&self, metric: Metric, span: Span, detail: String, slot: Slot) {
		self.inst.borrow_mut().probes.push(Probe { metric, span, detail, slot });
	}

	// MARK: After the first rows are drawn

	/// Runs in the frame after the launch was recorded: machine facts, counts and the dataset size on a background
	/// thread, the writer thread, WebKit (webview build), then the scripted run or the auto-quit.
	pub fn after_launch(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		if self.after_launch_done {
			return;
		}
		self.after_launch_done = true;
		let hz = window
			.display(cx)
			.and_then(|display| display.refresh_interval())
			.map(|interval| 1.0 / interval.as_secs_f64())
			.unwrap_or(60.0);
		self.inst.borrow_mut().hud.display_hz = hz;
		LOG.record_name(
			"machine",
			0.0,
			&format!(
				"{};display_hz={};{}",
				kite_spike_core::machine::summary(),
				hz.round() as i64,
				frame_conditions(window, cx)
			),
		);

		let (sender, receiver) = mpsc::channel::<i64>();
		self.writer = Some(sender);
		std::thread::Builder::new()
			.name("kite-writer".into())
			.spawn(move || {
				let Ok(store) = Store::open(&kite_spike_core::paths::database(), false) else { return };
				while let Ok(thread_id) = receiver.recv() {
					let _ = store.mark_thread_read(thread_id);
				}
			})
			.ok();

		let counts_task = cx.background_executor().spawn(async move {
			let store = Store::open(&kite_spike_core::paths::database(), false).ok()?;
			let counts = store.counts().ok()?;
			let messages = store.message_count().unwrap_or(0);
			Some((counts, messages))
		});
		self.tasks.push(cx.spawn(async move |this, cx| {
			if let Some((counts, messages)) = counts_task.await {
				let conversations: i64 = Folder::ALL.iter().map(|folder| counts.total(None, *folder)).sum();
				LOG.record_name("dataset", messages as f64, &format!("conversations={conversations}"));
				this.update(cx, |this, cx| {
					this.counts = counts;
					cx.notify();
				})
				.ok();
			}
		}));

		#[cfg(all(target_os = "macos", feature = "webview"))]
		if self.reader_mode == ReaderMode::WebView {
			self.web = crate::webview::WebReader::new(window, cx);
		}

		if self.options.autobench {
			crate::autobench::start(window, cx);
		} else if self.options.autoquit {
			self.tasks.push(cx.spawn(async move |_, cx| {
				cx.background_executor().timer(std::time::Duration::from_millis(1200)).await;
				cx.update(|cx| cx.quit());
			}));
		}
	}

	// MARK: Navigation

	fn source_mut(&mut self, lane: Option<usize>) -> Option<&mut ConversationSource> {
		match lane {
			None => Some(&mut self.list),
			Some(index) => self.lanes.get_mut(index),
		}
	}

	pub fn active_lane(&self) -> Option<usize> {
		match self.layout {
			Layout::List => None,
			Layout::Lanes => Some(self.focused_lane),
		}
	}

	pub fn set_folder(&mut self, folder: Folder, cx: &mut Context<Self>) {
		if self.folder == folder {
			return;
		}
		self.probe(Metric::ViewSwitch, Span::begin(), format!("kind=folder;to={}", folder.raw()), Slot::Switch);
		self.folder = folder;
		self.search.clear();
		self.reload_lists();
		cx.notify();
	}

	fn set_mailbox_filter(&mut self, mailbox_id: Option<i64>, cx: &mut Context<Self>) {
		self.probe(Metric::ViewSwitch, Span::begin(), "kind=mailbox".into(), Slot::Switch);
		self.mailbox_filter = mailbox_id;
		if self.layout == Layout::Lanes && mailbox_id.is_some() {
			self.layout = Layout::List;
			self.lanes.clear();
		}
		self.search.clear();
		self.reload_lists();
		cx.notify();
	}

	pub fn set_layout(&mut self, layout: Layout, cx: &mut Context<Self>) {
		if self.layout == layout {
			return;
		}
		self.probe(Metric::ViewSwitch, Span::begin(), format!("kind=layout;to={}", layout.name()), Slot::Switch);
		self.layout = layout;
		if layout == Layout::Lanes {
			self.mailbox_filter = None;
			self.lanes = self.mailboxes.iter().map(|mailbox| ConversationSource::new(Some(mailbox.id))).collect();
			self.focused_lane = 0;
		} else {
			self.lanes.clear();
		}
		self.search.clear();
		self.reload_lists();
		cx.notify();
	}

	pub fn toggle_layout(&mut self, cx: &mut Context<Self>) {
		let next = if self.layout == Layout::List { Layout::Lanes } else { Layout::List };
		self.set_layout(next, cx);
	}

	fn reload_lists(&mut self) {
		let Some(store) = &self.store else { return };
		match self.layout {
			Layout::List => {
				let scope = ListScope { folder: self.folder, mailbox_id: self.mailbox_filter };
				self.list.replace(store.conversation_ids(scope).unwrap_or_default());
			}
			Layout::Lanes => {
				for lane in &mut self.lanes {
					let scope = ListScope { folder: self.folder, mailbox_id: lane.mailbox_id };
					lane.replace(store.conversation_ids(scope).unwrap_or_default());
				}
			}
		}
	}

	// MARK: Search

	/// One keystroke: query FTS5 and replace the visible lists; the time is taken when the frame showing them is
	/// drawn.
	pub fn run_search(&mut self, text: &str, cx: &mut Context<Self>) {
		let span = Span::begin();
		let trimmed = text.trim();
		let mut hits = 0;
		let mut searched = true;
		if trimmed.is_empty() {
			self.reload_lists();
		} else if self.search_mode == SearchMode::Fast
			&& kite_spike_core::schema::fts_expression_fast(trimmed).is_none()
		{
			// Fast mode waits for a second letter; the list stays as it is.
			searched = false;
		} else if let Some(store) = &self.store {
			match self.layout {
				Layout::List => {
					let rows =
						store.search_with(self.search_mode, trimmed, self.mailbox_filter, 300).unwrap_or_default();
					hits = rows.len();
					self.list.replace_with_rows(rows);
				}
				Layout::Lanes => {
					for lane in &mut self.lanes {
						let rows =
							store.search_with(self.search_mode, trimmed, lane.mailbox_id, 300).unwrap_or_default();
						hits += rows.len();
						lane.replace_with_rows(rows);
					}
				}
			}
		}
		if !trimmed.is_empty() && searched {
			let kind = match self.search_mode {
				SearchMode::Shared => self.search_kind.to_string(),
				SearchMode::Fast => format!("{}-fast", self.search_kind),
			};
			self.probe(
				Metric::SearchKeystroke,
				span,
				format!("kind={kind};hits={hits};chars={};layout={}", trimmed.chars().count(), self.layout.name()),
				Slot::Search,
			);
		}
		cx.notify();
	}

	pub fn set_search_text(&mut self, text: String, cx: &mut Context<Self>) {
		self.search = text;
		let text = self.search.clone();
		self.run_search(&text, cx);
	}

	// MARK: Opening a conversation

	pub fn move_selection(&mut self, delta: isize, window: &mut Window, cx: &mut Context<Self>) {
		let lane = self.active_lane();
		let Some(source) = self.source_mut(lane) else { return };
		if source.len() == 0 {
			return;
		}
		let next = match source.selected {
			None => 0,
			Some(current) => (current as isize + delta).clamp(0, source.len() as isize - 1) as usize,
		};
		self.open(lane, next, window, cx);
	}

	fn open_selected_or_first(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		let lane = self.active_lane();
		let index = self.source_mut(lane).and_then(|source| source.selected).unwrap_or(0);
		self.open(lane, index, window, cx);
	}

	pub fn open(&mut self, lane: Option<usize>, index: usize, window: &mut Window, cx: &mut Context<Self>) {
		let span = Span::begin();
		let Some(store) = &self.store else { return };
		let source = match lane {
			None => &mut self.list,
			Some(lane) => match self.lanes.get_mut(lane) {
				Some(source) => source,
				None => return,
			},
		};
		source.ensure(store, index, index + 1);
		let Some(row) = source.row(index).cloned() else { return };
		source.selected = Some(index);
		source.scroll.scroll_to_item(index, ScrollStrategy::Nearest);
		let Ok(messages) = store.thread(row.id) else { return };
		if messages.is_empty() {
			return;
		}

		match self.reader_mode {
			ReaderMode::Native => {
				let doc = reader_text::build(row.id, &messages);
				let data_ms = span.elapsed_ms();
				let blocks: usize = doc.messages.iter().map(|message| message.blocks.len()).sum();
				LOG.record(
					Metric::ThreadOpenData,
					data_ms,
					&format!(
						"kind=native;messages={};blocks={blocks};body_kb={}",
						messages.len(),
						doc.body_bytes / 1024
					),
				);
				self.inst.borrow_mut().hud.open_data_ms = Some(data_ms);
				self.expanded.clear();
				self.reader = Some(doc);
				self.reader_scroll.set_offset(point(px(0.), px(0.)));
				self.probe(
					Metric::ThreadOpenRendered,
					span,
					format!("kind=native;messages={}", messages.len()),
					Slot::OpenRendered,
				);
				self.inst.borrow_mut().render_pending = true;
			}
			ReaderMode::WebView => {
				#[cfg(all(target_os = "macos", feature = "webview"))]
				{
					let html = kite_spike_core::thread_html::document(&messages);
					let data_ms = span.elapsed_ms();
					LOG.record(
						Metric::ThreadOpenData,
						data_ms,
						&format!("kind=webview;messages={};html_kb={}", messages.len(), html.len() / 1024),
					);
					self.inst.borrow_mut().hud.open_data_ms = Some(data_ms);
					self.reader_title = Some((row.subject.clone(), row.mailbox_id));
					if let Some(web) = &mut self.web {
						web.load(&html, span, format!("kind=webview;messages={}", messages.len()));
						self.inst.borrow_mut().render_pending = true;
					}
				}
			}
		}
		let _ = window;

		// Optimistic: the row shows read at once, the write follows on the writer thread.
		if row.unread_count > 0 {
			if let Some(source) = self.source_mut(lane) {
				source.update_row(index, |row| row.unread_count = 0);
			}
			if let Some(writer) = &self.writer {
				let _ = writer.send(row.id);
			}
		}
		cx.notify();
	}

	// MARK: Scrolling, measured

	pub fn start_scroll_bench(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		if self.meter.running {
			return;
		}
		let target = match self.layout {
			Layout::List => Target::List,
			Layout::Lanes => Target::Lane(self.focused_lane),
		};
		if let Some(source) = self.target_source(target) {
			source.scroll.0.borrow().base_handle.set_offset(point(px(0.), px(0.)));
		}
		self.meter.start("bench", target);
		self.schedule_meter_tick(window, cx);
	}

	fn target_source(&self, target: Target) -> Option<&ConversationSource> {
		match target {
			Target::List => Some(&self.list),
			Target::Lane(index) => self.lanes.get(index),
		}
	}

	fn schedule_meter_tick(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		let entity = cx.entity().downgrade();
		window.on_next_frame(move |window, cx| {
			entity.update(cx, |this, cx| this.meter_tick(window, cx)).ok();
		});
		cx.notify();
	}

	fn meter_tick(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		if !self.meter.running {
			return;
		}
		let elapsed = self.meter.tick();
		let mut finished = false;
		if self.meter.kind == "bench" {
			match self.target_source(self.meter.target) {
				Some(source) => {
					let handle = source.scroll.0.borrow();
					let max_y = handle.base_handle.max_offset().y.as_f32();
					let y = (elapsed as f32 * BENCH_SPEED).min(max_y.max(0.));
					handle.base_handle.set_offset(point(px(0.), px(-y)));
					if elapsed >= BENCH_SECONDS || (max_y > 0. && y >= max_y) {
						finished = true;
					}
				}
				None => finished = true,
			}
		} else if self.meter.live_idle() {
			finished = true;
		}
		if finished {
			let hz = self.inst.borrow().hud.display_hz;
			if let Some(summary) = self.meter.stop(hz, &frame_conditions(window, cx)) {
				let mut inst = self.inst.borrow_mut();
				inst.hud.scroll_fps = Some(summary.fps);
				inst.hud.scroll_worst_ms = Some(summary.worst_ms);
			}
			cx.notify();
			return;
		}
		self.schedule_meter_tick(window, cx);
	}

	fn on_list_scroll(&mut self, target: Target, window: &mut Window, cx: &mut Context<Self>) {
		self.meter.last_input = std::time::Instant::now();
		if !self.meter.running {
			self.meter.start("live", target);
			self.meter.last_input = std::time::Instant::now();
			self.schedule_meter_tick(window, cx);
		}
	}

	// MARK: Keys (the web app's single keys, never while typing in search)

	fn key_down(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
		let keystroke = &event.keystroke;
		let modifiers = keystroke.modifiers;
		if modifiers.platform || modifiers.control {
			return;
		}
		if self.search_focused {
			match keystroke.key.as_str() {
				"escape" => self.search_focused = false,
				"enter" => {
					self.search_focused = false;
					self.open_selected_or_first(window, cx);
				}
				"backspace" => {
					let mut text = self.search.clone();
					text.pop();
					self.set_search_text(text, cx);
				}
				_ => {
					if let Some(typed) = &keystroke.key_char
						&& !typed.chars().any(char::is_control)
					{
						let text = format!("{}{typed}", self.search);
						self.set_search_text(text, cx);
					}
				}
			}
			cx.stop_propagation();
			cx.notify();
			return;
		}
		if modifiers.alt {
			return;
		}
		match keystroke.key.as_str() {
			"j" | "down" => self.move_selection(1, window, cx),
			"k" | "up" => self.move_selection(-1, window, cx),
			"enter" => self.open_selected_or_first(window, cx),
			"v" => self.toggle_layout(cx),
			"b" => self.start_scroll_bench(window, cx),
			"h" => {
				let mut inst = self.inst.borrow_mut();
				inst.hud.hidden = !inst.hud.hidden;
				drop(inst);
				cx.notify();
			}
			"f" => {
				self.search_mode =
					if self.search_mode == SearchMode::Shared { SearchMode::Fast } else { SearchMode::Shared };
				cx.notify();
			}
			"/" => {
				self.search_focused = true;
				cx.notify();
			}
			"left" if self.layout == Layout::Lanes => {
				self.focused_lane = self.focused_lane.saturating_sub(1);
				cx.notify();
			}
			"right" if self.layout == Layout::Lanes => {
				self.focused_lane = (self.focused_lane + 1).min(self.lanes.len().saturating_sub(1));
				cx.notify();
			}
			_ => return,
		}
		cx.stop_propagation();
	}

	// MARK: Rendering

	fn render_rail(&self, cx: &mut Context<Self>) -> impl IntoElement {
		let mut rail = div()
			.flex_none()
			.w(px(212.))
			.h_full()
			.flex()
			.flex_col()
			.gap_1()
			.pt(px(40.))
			.px_3()
			.pb_3()
			.rounded(px(18.))
			.bg(theme::rail())
			.border_1()
			.border_color(theme::edge_dark())
			.text_color(theme::on_dark())
			.text_size(px(13.))
			.child(div().px_2().pb_2().text_size(px(17.)).font_weight(FontWeight::SEMIBOLD).child("Kite"));

		for folder in Folder::ALL {
			let unread = self.counts.unread(self.mailbox_filter, folder);
			let selected = folder == self.folder;
			rail = rail.child(
				div()
					.id(SharedString::from(format!("folder-{}", folder.raw())))
					.flex()
					.items_center()
					.justify_between()
					.px_2()
					.py(px(5.))
					.rounded(px(8.))
					.when(selected, |row| row.bg(rgba(0xffffff26)))
					.cursor_pointer()
					.on_click(cx.listener(move |this, _: &ClickEvent, _, cx| this.set_folder(folder, cx)))
					.child(folder.title())
					.when(unread > 0, |row| row.child(div().text_color(theme::on_dark2()).child(unread.to_string()))),
			);
		}

		rail =
			rail.child(div().pt_3().px_2().pb_1().text_size(px(11.)).text_color(theme::on_dark2()).child("MAILBOXES"));
		let entries: Vec<(Option<i64>, String, i64)> = std::iter::once((None, "All mailboxes".to_string(), -1))
			.chain(self.mailboxes.iter().map(|mailbox| (Some(mailbox.id), mailbox.name.clone(), mailbox.color)))
			.collect();
		for (mailbox_id, name, color) in entries {
			let selected = self.mailbox_filter == mailbox_id && self.layout == Layout::List;
			rail = rail.child(
				div()
					.id(SharedString::from(format!("mailbox-{}", mailbox_id.unwrap_or(0))))
					.flex()
					.items_center()
					.gap_2()
					.px_2()
					.py(px(5.))
					.rounded(px(8.))
					.when(selected, |row| row.bg(rgba(0xffffff26)))
					.cursor_pointer()
					.on_click(cx.listener(move |this, _: &ClickEvent, _, cx| this.set_mailbox_filter(mailbox_id, cx)))
					.child(div().size(px(8.)).rounded(px(2.)).bg(if color < 0 {
						rgba(0xffffff80)
					} else {
						theme::swatch(color)
					}))
					.child(name),
			);
		}

		let pill = |id: &'static str, label: &'static str, active: bool, layout: Layout, cx: &mut Context<Self>| {
			div()
				.id(id)
				.flex_1()
				.flex()
				.justify_center()
				.py(px(4.))
				.rounded(px(7.))
				.cursor_pointer()
				.when(active, |pill| pill.bg(rgba(0xffffff33)))
				.on_click(cx.listener(move |this, _: &ClickEvent, _, cx| this.set_layout(layout, cx)))
				.child(label)
		};
		rail.child(div().flex_1())
			.child(
				div()
					.flex()
					.gap_1()
					.p(px(3.))
					.rounded(px(10.))
					.bg(rgba(0x00000033))
					.text_size(px(12.))
					.child(pill("layout-list", "List", self.layout == Layout::List, Layout::List, cx))
					.child(pill("layout-lanes", "Side by side", self.layout == Layout::Lanes, Layout::Lanes, cx)),
			)
			.child(div().pt_2().px_1().text_size(px(11.)).text_color(theme::on_dark2()).child(format!(
				"search: {} (F) · reader: {}",
				self.search_mode.name(),
				if self.reader_mode == ReaderMode::Native { "native" } else { "webview" }
			)))
	}

	fn render_search(&self, cx: &mut Context<Self>) -> impl IntoElement {
		let placeholder = self.search.is_empty();
		div()
			.id("search")
			.flex_none()
			.flex()
			.items_center()
			.gap_2()
			.h(px(34.))
			.px_3()
			.rounded(px(10.))
			.bg(if self.search_focused { rgba(0xffffffee) } else { rgba(0xffffffa6) })
			.border_1()
			.border_color(if self.search_focused { theme::accent() } else { theme::edge() })
			.text_size(px(13.))
			.cursor_text()
			.on_click(cx.listener(|this, _: &ClickEvent, _, cx| {
				this.search_focused = true;
				cx.notify();
			}))
			.child(div().text_color(theme::ink3()).child("⌕"))
			.child(div().flex_1().text_color(if placeholder { theme::ink3() } else { theme::ink() }).child(
				if placeholder {
					SharedString::from("Search all mail  /")
				} else if self.search_focused {
					SharedString::from(format!("{}▏", self.search))
				} else {
					SharedString::from(self.search.clone())
				},
			))
	}

	fn rows(&mut self, lane: Option<usize>, range: Range<usize>, cx: &mut Context<Self>) -> Vec<AnyElement> {
		let now = dates::now();
		let Some(store) = &self.store else { return Vec::new() };
		let source = match lane {
			None => &mut self.list,
			Some(index) => match self.lanes.get_mut(index) {
				Some(source) => source,
				None => return Vec::new(),
			},
		};
		source.ensure(store, range.start, range.end);
		let mut drew_rows = false;
		let mut items = Vec::with_capacity(range.len());
		for index in range {
			let selected = source.selected == Some(index);
			let element = match source.row(index) {
				Some(row) => {
					drew_rows = true;
					let mailbox = self.mailboxes.iter().find(|mailbox| mailbox.id == row.mailbox_id);
					row_element(row, mailbox, selected, lane.is_none() && self.mailbox_filter.is_none(), now)
				}
				None => div().h(px(ROW_HEIGHT)),
			};
			items.push(
				element
					.id(index)
					.on_click(cx.listener(move |this, _: &ClickEvent, window, cx| this.open(lane, index, window, cx)))
					.into_any_element(),
			);
		}
		if drew_rows {
			let mut inst = self.inst.borrow_mut();
			if !inst.launch_recorded {
				inst.launch_armed = true;
			}
		}
		items
	}

	fn list_element(&self, lane: Option<usize>, cx: &mut Context<Self>) -> impl IntoElement {
		let source = match lane {
			None => &self.list,
			Some(index) => &self.lanes[index],
		};
		let target = match lane {
			None => Target::List,
			Some(index) => Target::Lane(index),
		};
		let id = SharedString::from(match lane {
			None => "list".to_string(),
			Some(index) => format!("lane-{index}"),
		});
		div()
			.id(SharedString::from(format!("{id}-scroll")))
			.flex_1()
			.min_h_0()
			.on_scroll(cx.listener(move |this, _: &ScrollEvent, window, cx| this.on_list_scroll(target, window, cx)))
			.child(
				uniform_list(
					id,
					source.len(),
					cx.processor(move |this: &mut Spike, range: Range<usize>, _window, cx| this.rows(lane, range, cx)),
				)
				.track_scroll(&source.scroll)
				.size_full(),
			)
	}

	fn render_middle(&self, cx: &mut Context<Self>) -> AnyElement {
		match self.layout {
			Layout::List => {
				let count = self.list.len();
				div()
					.flex_none()
					.w(px(430.))
					.h_full()
					.flex()
					.flex_col()
					.gap_2()
					.p_2()
					.rounded(px(18.))
					.bg(theme::list())
					.border_1()
					.border_color(theme::edge())
					.text_color(theme::ink())
					.child(self.render_search(cx))
					.child(
						div()
							.px_2()
							.flex()
							.justify_between()
							.text_size(px(12.))
							.text_color(theme::ink2())
							.child(SharedString::from(match self.mailbox_filter.and_then(|id| self.mailbox(id)) {
								Some(mailbox) => format!("{} · {}", self.folder.title(), mailbox.name),
								None => format!("{} · All mailboxes", self.folder.title()),
							}))
							.child(format!("{count} conversations")),
					)
					.child(self.list_element(None, cx))
					.into_any_element()
			}
			Layout::Lanes => {
				let mut lanes = div().flex_1().min_w_0().h_full().flex().gap_3();
				for (index, lane) in self.lanes.iter().enumerate() {
					let mailbox = lane.mailbox_id.and_then(|id| self.mailbox(id));
					let unread = self.counts.unread(lane.mailbox_id, self.folder);
					let focused = index == self.focused_lane;
					lanes = lanes.child(
						div()
							.flex_1()
							.min_w(px(220.))
							.h_full()
							.flex()
							.flex_col()
							.gap_1()
							.p_2()
							.rounded(px(18.))
							.bg(theme::list())
							.border_1()
							.border_color(if focused { theme::accent() } else { theme::edge() })
							.text_color(theme::ink())
							.child(
								div()
									.px_2()
									.py_1()
									.flex()
									.items_center()
									.gap_2()
									.child(
										div()
											.size(px(9.))
											.rounded(px(2.))
											.bg(theme::swatch(mailbox.map_or(0, |m| m.color))),
									)
									.child(
										div().flex_1().font_weight(FontWeight::SEMIBOLD).text_size(px(14.)).child(
											SharedString::from(mailbox.map_or(String::new(), |m| m.name.clone())),
										),
									)
									.child(div().text_size(px(12.)).text_color(theme::ink2()).child(if unread > 0 {
										format!("{unread} unread")
									} else {
										"All read".to_string()
									})),
							)
							.child(self.list_element(Some(index), cx)),
					);
				}
				div()
					.flex_1()
					.min_w_0()
					.h_full()
					.flex()
					.flex_col()
					.gap_2()
					.child(div().w(px(430.)).child(self.render_search(cx)))
					.child(lanes)
					.into_any_element()
			}
		}
	}

	fn render_reader(&self, cx: &mut Context<Self>) -> AnyElement {
		let width_rule = |reader: gpui::Div| match self.layout {
			Layout::List => reader.flex_1().min_w_0(),
			Layout::Lanes => reader.flex_none().w(px(400.)),
		};

		#[cfg(all(target_os = "macos", feature = "webview"))]
		if self.reader_mode == ReaderMode::WebView {
			let reader = width_rule(div()).h_full().flex().flex_col().rounded(px(18.)).overflow_hidden();
			return match (&self.web, &self.reader_title) {
				(Some(web), Some((subject, _))) => reader
					.bg(theme::reader())
					.border_1()
					.border_color(theme::edge())
					.child(
						div()
							.px(px(28.))
							.pt(px(18.))
							.pb_2()
							.text_size(px(20.))
							.font_weight(FontWeight::SEMIBOLD)
							.text_color(theme::ink())
							.child(SharedString::from(subject.clone())),
					)
					.child(div().flex_1().min_h_0().child(web.view.clone()))
					.into_any_element(),
				_ => reader
					.bg(theme::clear())
					.border_1()
					.border_color(theme::edge_dark())
					.child(empty_hint())
					.into_any_element(),
			};
		}

		let Some(doc) = &self.reader else {
			return width_rule(div())
				.h_full()
				.rounded(px(18.))
				.bg(theme::clear())
				.border_1()
				.border_color(theme::edge_dark())
				.child(empty_hint())
				.into_any_element();
		};
		let mailbox = self.list_mailbox_of(doc.thread_id);
		let mut body = div().flex().flex_col().px(px(28.)).pt(px(18.)).pb(px(40.)).gap_1();
		body = body.child(
			div()
				.flex()
				.items_center()
				.gap_2()
				.pb_2()
				.child(div().size(px(9.)).rounded(px(2.)).bg(theme::swatch(mailbox.map_or(0, |m| m.color))))
				.child(
					div()
						.text_size(px(12.))
						.text_color(theme::ink2())
						.child(SharedString::from(mailbox.map_or(String::new(), |m| m.name.clone()))),
				)
				.child(
					div()
						.text_size(px(12.))
						.text_color(theme::ink3())
						.child(format!("{} messages", doc.messages.len())),
				),
		);
		body = body.child(
			div()
				.text_size(px(21.))
				.font_weight(FontWeight::SEMIBOLD)
				.text_color(theme::ink())
				.pb_2()
				.child(SharedString::from(doc.subject.clone())),
		);
		if doc.remote_images_blocked > 0 {
			body = body.child(
				div()
					.mb_2()
					.px_3()
					.py(px(6.))
					.rounded(px(8.))
					.bg(rgba(0x3341a814))
					.text_size(px(12.))
					.text_color(theme::ink2())
					.child(format!(
						"{} remote images blocked. HTML is shown simplified: text, headings, quotes and links only.",
						doc.remote_images_blocked
					)),
			);
		}
		let last = doc.messages.len().saturating_sub(1);
		for (index, message) in doc.messages.iter().enumerate() {
			let open = index == last || self.expanded.contains(&message.id);
			let id = message.id;
			if !open {
				body = body.child(
					div()
						.id(SharedString::from(format!("fold-{id}")))
						.flex()
						.gap_3()
						.py(px(10.))
						.border_b_1()
						.border_color(rgba(0x28326e1a))
						.text_size(px(13.5))
						.cursor_pointer()
						.on_click(cx.listener(move |this, _: &ClickEvent, _, cx| {
							this.expanded.insert(id);
							cx.notify();
						}))
						.child(
							div()
								.w(px(130.))
								.flex_none()
								.font_weight(FontWeight::SEMIBOLD)
								.text_color(theme::ink())
								.truncate()
								.child(SharedString::from(message.from_name.clone())),
						)
						.child(
							div()
								.flex_1()
								.min_w_0()
								.text_color(theme::ink2())
								.truncate()
								.child(SharedString::from(message.preview.clone())),
						)
						.child(
							div().flex_none().text_color(theme::ink3()).child(SharedString::from(message.date.clone())),
						),
				);
				continue;
			}
			let mut section = div().flex().flex_col().gap(px(10.)).py_3().border_b_1().border_color(rgba(0x28326e1a));
			section = section.child(
				div()
					.flex()
					.flex_col()
					.text_size(px(13.))
					.text_color(theme::ink2())
					.child(
						div()
							.flex()
							.gap_2()
							.child(
								div()
									.font_weight(FontWeight::SEMIBOLD)
									.text_color(theme::ink())
									.child(SharedString::from(message.from_name.clone())),
							)
							.child(SharedString::from(format!("<{}>", message.from_addr))),
					)
					.child(SharedString::from(format!("To {} · {}", message.to_addr, message.date))),
			);
			for block in &message.blocks {
				section = section.child(block_element(block));
			}
			body = body.child(section);
		}
		width_rule(div())
			.h_full()
			.rounded(px(18.))
			.bg(theme::reader())
			.border_1()
			.border_color(theme::edge())
			.overflow_hidden()
			.child(
				div().id("reader-scroll").size_full().overflow_y_scroll().track_scroll(&self.reader_scroll).child(body),
			)
			.into_any_element()
	}

	fn list_mailbox_of(&self, thread_id: i64) -> Option<&MailboxInfo> {
		let from_list = self.list.ids.iter().position(|id| *id == thread_id).and_then(|index| self.list.row(index));
		let from_lanes = || {
			self.lanes
				.iter()
				.find_map(|lane| lane.ids.iter().position(|id| *id == thread_id).and_then(|index| lane.row(index)))
		};
		from_list.or_else(from_lanes).and_then(|row| self.mailbox(row.mailbox_id))
	}

	fn render_hud(&self) -> impl IntoElement {
		let inst = self.inst.borrow();
		let hud = &inst.hud;
		let line = |label: &str, value: Option<f64>, budget: f64, unit: &str| {
			let (text, color): (String, Rgba) = match value {
				Some(value) => (
					format!("{value:.1} {unit}"),
					if (unit == "fps" && value >= budget) || (unit != "fps" && value <= budget) {
						theme::good()
					} else {
						theme::over()
					},
				),
				None => ("–".into(), theme::on_dark2()),
			};
			div()
				.flex()
				.justify_between()
				.gap_4()
				.child(div().text_color(theme::on_dark2()).child(SharedString::from(label.to_string())))
				.child(div().text_color(color).child(SharedString::from(text)))
		};
		div()
			.absolute()
			.bottom(px(18.))
			.right(px(18.))
			.w(px(250.))
			.p_3()
			.rounded(px(12.))
			.bg(theme::hud())
			.border_1()
			.border_color(theme::edge_dark())
			.text_size(px(11.5))
			.flex()
			.flex_col()
			.gap(px(2.))
			.child(div().text_color(theme::on_dark()).font_weight(FontWeight::SEMIBOLD).child("GPUI spike · H hides"))
			.child(line("launch → first rows", hud.launch_ms, 400., "ms"))
			.child(line("open: data", hud.open_data_ms, 16., "ms"))
			.child(line("open: drawn", hud.open_rendered_ms, 50., "ms"))
			.child(line("search keystroke", hud.search_ms, 30., "ms"))
			.child(line("view switch", hud.switch_ms, 100., "ms"))
			.child(line("scroll", hud.scroll_fps, hud.display_hz * 0.97, "fps"))
			.child(line("scroll worst frame", hud.scroll_worst_ms, 25., "ms"))
			.child(
				div().text_color(theme::on_dark2()).child(format!("display {:.0} Hz · B scroll bench", hud.display_hz)),
			)
	}
}

fn empty_hint() -> impl IntoElement {
	div().size_full().flex().items_center().justify_center().child(
		div()
			.p_4()
			.rounded(px(14.))
			.bg(rgba(0xffffff26))
			.border_1()
			.border_color(theme::edge_dark())
			.text_color(theme::on_dark())
			.text_size(px(13.))
			.flex()
			.flex_col()
			.gap_1()
			.child("Nothing open")
			.child(
				div().text_color(theme::on_dark2()).child("j / k move · Enter opens · V switches view · / searches"),
			),
	)
}

fn row_element(
	row: &ConversationRow,
	mailbox: Option<&MailboxInfo>,
	selected: bool,
	show_mailbox: bool,
	now: i64,
) -> gpui::Div {
	let unread = row.unread_count > 0;
	let partly = unread && row.unread_count < row.message_count;
	let mark = div()
		.flex_none()
		.mt(px(5.))
		.size(px(9.))
		.rounded(px(5.))
		.border_1()
		.border_color(if unread { theme::accent() } else { rgba(0x3d447066) })
		.when(unread && !partly, |mark| mark.bg(theme::accent()))
		.when(partly, |mark| mark.bg(rgba(0x3341a866)));
	let weight = if unread { FontWeight::BOLD } else { FontWeight::NORMAL };
	let mut top = div()
		.flex()
		.items_center()
		.gap(px(6.))
		.child(div().flex_none().size(px(7.)).rounded(px(2.)).bg(theme::swatch(mailbox.map_or(0, |m| m.color))))
		.child(
			div()
				.flex_1()
				.min_w_0()
				.truncate()
				.font_weight(weight)
				.text_color(theme::ink())
				.child(SharedString::from(row.sender.clone())),
		);
	if row.message_count > 1 {
		top = top
			.child(div().flex_none().text_size(px(11.)).text_color(theme::ink3()).child(row.message_count.to_string()));
	}
	if show_mailbox && let Some(mailbox) = mailbox {
		top = top.child(
			div()
				.flex_none()
				.text_size(px(11.))
				.text_color(theme::ink3())
				.child(SharedString::from(mailbox.name.clone())),
		);
	}
	top = top.child(
		div().flex_none().text_size(px(12.)).text_color(theme::ink2()).child(dates::list_date(row.latest_at, now)),
	);
	div()
		.h(px(ROW_HEIGHT))
		.flex()
		.gap(px(8.))
		.px_2()
		.py(px(7.))
		.rounded(px(10.))
		.when(selected, |row| row.bg(theme::selection()))
		.cursor_pointer()
		.text_size(px(13.))
		.child(mark)
		.child(
			div()
				.flex_1()
				.min_w_0()
				.flex()
				.flex_col()
				.child(top)
				.child(
					div()
						.truncate()
						.font_weight(if unread { FontWeight::SEMIBOLD } else { FontWeight::NORMAL })
						.text_color(theme::ink())
						.child(SharedString::from(row.subject.clone())),
				)
				.child(
					div()
						.truncate()
						.text_size(px(12.))
						.text_color(theme::ink3())
						.child(SharedString::from(row.snippet.clone())),
				),
		)
}

fn block_element(block: &reader_text::Block) -> gpui::Div {
	let base = div().when(block.quote_depth > 0, |quote| {
		quote
			.ml(px(((block.quote_depth - 1) as f32) * 12.))
			.pl_3()
			.border_l_2()
			.border_color(rgba(0xc9cce0ff))
			.text_color(rgba(0x4a4e66ff))
	});
	match block.kind {
		BlockKind::Heading => base
			.pt_1()
			.text_size(px(18.))
			.font_weight(FontWeight::SEMIBOLD)
			.text_color(theme::ink())
			.child(SharedString::from(block.text.clone())),
		BlockKind::Paragraph => base
			.text_size(px(15.))
			.line_height(px(23.))
			.when(block.quote_depth == 0, |p| p.text_color(theme::ink()))
			.child(SharedString::from(block.text.clone())),
		BlockKind::Link => base
			.text_size(px(15.))
			.font_weight(FontWeight::SEMIBOLD)
			.text_color(theme::accent())
			.child(SharedString::from(block.text.clone())),
		BlockKind::Image => base.child(
			div()
				.px_2()
				.py_1()
				.rounded(px(6.))
				.bg(rgba(0x28326e0f))
				.border_1()
				.border_color(rgba(0x28326e1f))
				.text_size(px(12.))
				.text_color(theme::ink3())
				.child(SharedString::from(format!("▧ {} (remote, not loaded)", block.text))),
		),
	}
}

impl Render for Spike {
	fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
		let _ = window;
		let root = div()
			.id("root")
			.size_full()
			.relative()
			.track_focus(&self.focus)
			.on_key_down(cx.listener(Self::key_down))
			.bg(linear_gradient(
				160.,
				linear_color_stop(gpui::rgb(theme::SKY_TOP), 0.),
				linear_color_stop(gpui::rgb(theme::SKY_LOW), 1.),
			))
			.font_family(".SystemUIFont")
			// The sky's warm field, low on the right, and a cooler middle band.
			.child(div().absolute().inset_0().bg(linear_gradient(
				200.,
				linear_color_stop(rgba(theme::SKY_MID << 8), 0.35),
				linear_color_stop(rgba((theme::SKY_MID << 8) | 0x66), 1.),
			)))
			.child(div().absolute().inset_0().bg(linear_gradient(
				135.,
				linear_color_stop(rgba(theme::SKY_WARM << 8), 0.55),
				linear_color_stop(rgba((theme::SKY_WARM << 8) | 0x99), 1.),
			)));

		let content: AnyElement = match &self.load_error {
			Some(error) => div()
				.size_full()
				.flex()
				.items_center()
				.justify_center()
				.text_color(theme::on_dark())
				.child(div().p_4().rounded(px(12.)).bg(theme::hud()).child(SharedString::from(error.clone())))
				.into_any_element(),
			None => div()
				.absolute()
				.inset_0()
				.flex()
				.gap_3()
				.p_3()
				.child(self.render_rail(cx))
				.child(self.render_middle(cx))
				.child(self.render_reader(cx))
				.into_any_element(),
		};

		let inst = self.inst.clone();
		let entity = cx.entity().downgrade();
		let hidden = self.inst.borrow().hud.hidden;
		root.child(content)
			.when(!hidden, |root| root.child(self.render_hud()))
			// Painted last: everything above is drawn when this runs.
			.child(
				canvas(
					|_, _, _| {},
					move |_, _, window, _cx| {
						let launch_ms = crate::launch_clock::ms_since_process_start();
						let (changed, launched) = inst.borrow_mut().painted(launch_ms);
						if changed || launched {
							window.on_next_frame(move |window, cx| {
								entity
									.update(cx, |this, cx| {
										if launched {
											this.after_launch(window, cx);
										}
										cx.notify();
									})
									.ok();
							});
						}
					},
				)
				.absolute()
				.size_0(),
			)
	}
}

/// What GPUI's frame pacing depends on, recorded with the machine facts and every scroll measurement so a slow
/// result can be told apart from a throttled one: whether the window is key (GPUI would cap an inactive window at
/// 30 fps by default), Low Power Mode and the thermal state. The spike turns those caps off (main.rs).
fn frame_conditions(window: &Window, cx: &App) -> String {
	format!(
		"window_key={};low_power={};thermal={:?}",
		u8::from(window.is_window_active()),
		u8::from(cx.power_mode() == gpui::PowerMode::LowPower),
		cx.thermal_state()
	)
}

impl gpui::Focusable for Spike {
	fn focus_handle(&self, _cx: &App) -> FocusHandle {
		self.focus.clone()
	}
}
