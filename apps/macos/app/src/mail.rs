//! Mail (PLAN.md, sections 2.5 and 5.4): the conversation list and the reader, over the account's cache, which this
//! view only reads; the sync engine writes it and says when it changed. Choosing a conversation opens it at once
//! from the cache (the engine fetches what is missing and says when it is there), marks it read here first and asks
//! the engine to tell the server.
//!
//! The reader shows HTML mail in one WKWebView, reused for every conversation (macOS only; a strict CSP, no network,
//! links handed to the browser), and plain text natively. Remote images stay blocked until "Load images" asks the
//! engine for them through Kite's image proxy; `cid:` images are inlined as soon as the conversation opens.

use std::collections::{HashMap, HashSet};
use std::ops::Range;
use std::path::PathBuf;
use std::sync::mpsc::Sender;
use std::time::Instant;

use gpui::{
	AnyElement, App, Context, FocusHandle, Focusable, FontWeight, Global, InteractiveElement as _, IntoElement,
	ParentElement as _, Render, Role, ScrollStrategy, SharedString, StatefulInteractiveElement as _, Styled as _,
	WeakEntity, Window, div, prelude::FluentBuilder as _, px, uniform_list,
};
use kite_core::models::{
	ConversationRow, Folder, FolderCounts, ListKind, ListScope, MailboxInfo, MessageDetail, OwnFolder,
};
use kite_core::reader_text::{self, Block, BlockKind, ReaderDoc};
use kite_core::store::Store;
use kite_core::sync::{SyncCommand, SyncEvent, SyncStatus};
use kite_core::timing::Metric;
use kite_core::{dates, images};
use kite_glass::kit::{self, ButtonKind};
use kite_glass::{Color, Depth, Theme};

use crate::launch_clock;
use crate::shell::{AppState, theme};

/// The key context of the mail view: its commands' keys apply only inside it.
pub const CONTEXT: &str = "Mail";
const ROW_HEIGHT: f32 = 68.;

/// The mail view of the window, for commands run from a key or a menu.
#[derive(Default)]
pub struct ActiveMail(pub Option<WeakEntity<MailView>>);

impl Global for ActiveMail {}

pub fn active(cx: &App) -> Option<gpui::Entity<MailView>> {
	cx.try_global::<ActiveMail>().and_then(|active| active.0.as_ref()).and_then(WeakEntity::upgrade)
}

/// Runs `f` on the window's mail view once the current update is done (a key runs a command while its window is
/// being updated).
pub fn with_mail(cx: &mut App, f: fn(&mut MailView, &mut Window, &mut Context<MailView>)) {
	let (Some(mail), Some(window)) = (active(cx), cx.active_window()) else { return };
	cx.defer(move |cx| {
		window.update(cx, |_, window, cx| mail.update(cx, |mail, cx| f(mail, window, cx))).ok();
	});
}

/// The open conversation.
pub struct Reader {
	pub key: i64,
	pub subject: String,
	pub messages: Vec<MessageDetail>,
	doc: ReaderDoc,
	/// Shown in the web view (some message has HTML) or natively.
	pub html: bool,
	/// Images found so far (`src` → `data:` URI).
	images: HashMap<String, String>,
	/// It has remote images that were not asked for.
	pub remote_images: bool,
	pub loading_images: bool,
	/// Remote images were asked for and arrived (as far as they could).
	remote_loaded: bool,
	images_failed: usize,
	/// Earlier messages unfolded in the native reader (the newest is always open).
	unfolded: HashSet<i64>,
}

pub struct MailView {
	database: PathBuf,
	store: Option<Store>,
	commands: Sender<SyncCommand>,
	pub mailboxes: Vec<MailboxInfo>,
	pub counts: FolderCounts,
	pub own_folders: Vec<OwnFolder>,
	pub capabilities: Vec<String>,
	pub scope: ListScope,
	pub list: crate::list_source::ConversationSource,
	pub reader: Option<Reader>,
	pub status: SyncStatus,
	focus: FocusHandle,
	log: std::rc::Rc<kite_core::timing::TimingLog>,
	#[cfg(target_os = "macos")]
	pub(crate) web: Option<web::Web>,
	launch_rows_recorded: bool,
}

impl MailView {
	pub fn new(
		database: PathBuf,
		commands: Sender<SyncCommand>,
		window: &mut Window,
		cx: &mut gpui::Context<Self>,
	) -> MailView {
		let focus = cx.focus_handle();
		window.focus(&focus, cx);
		let mut view = MailView {
			database,
			store: None,
			commands,
			mailboxes: Vec::new(),
			counts: FolderCounts::default(),
			own_folders: Vec::new(),
			capabilities: Vec::new(),
			scope: ListScope::folder(Folder::Inbox, None),
			list: crate::list_source::ConversationSource::new(),
			reader: None,
			status: SyncStatus { first_sync: true, ..SyncStatus::default() },
			focus,
			log: cx.global::<AppState>().log.clone(),
			#[cfg(target_os = "macos")]
			web: None,
			launch_rows_recorded: false,
		};
		view.reload(true);
		view
	}

	/// The engine to send commands to (a view shown from the cache gets its engine once the sign-in is resumed).
	pub fn set_commands(&mut self, commands: Sender<SyncCommand>) {
		self.commands = commands;
	}

	fn send(&self, command: SyncCommand) {
		self.commands.send(command).ok();
	}

	/// Opens the cache once the engine has created it (read only: the engine is its only writer).
	fn ensure_store(&mut self) -> bool {
		if self.store.is_none() && self.database.exists() {
			self.store = Store::open(&self.database, true)
				.ok()
				.filter(|store| store.schema_version().ok() == Some(kite_core::schema::latest_version()));
		}
		self.store.is_some()
	}

	/// Reads the rail's data and the list again. `new_list`: a different list, back to its top.
	fn reload(&mut self, new_list: bool) {
		if !self.ensure_store() {
			return;
		}
		let Some(store) = self.store.as_ref() else { return };
		self.mailboxes = store.mailboxes().unwrap_or_default();
		self.counts = store.counts().unwrap_or_default();
		self.own_folders = store.own_folders().unwrap_or_default();
		self.capabilities = store.capabilities().unwrap_or_default();
		if self.scope.mailbox_key.is_some_and(|key| self.mailboxes.iter().all(|mailbox| mailbox.key != key)) {
			self.scope.mailbox_key = None;
		}
		let keys = store.conversation_ids(&self.scope).unwrap_or_default();
		if new_list {
			self.list.replace(keys);
		} else {
			self.list.refresh(keys);
		}
	}

	/// What the engine reported.
	pub fn on_event(&mut self, event: SyncEvent, cx: &mut Context<Self>) {
		match event {
			SyncEvent::Status(status) => self.status = status,
			SyncEvent::Changed => {
				self.reload(false);
				if let Some(key) = self.reader.as_ref().map(|reader| reader.key) {
					self.reload_reader(key);
				}
			}
			SyncEvent::BodiesReady(key) => {
				if self.reader.as_ref().is_some_and(|reader| reader.key == key) {
					self.reload_reader(key);
				}
			}
			SyncEvent::Images { conversation_key, remote, images, failed } => {
				if let Some(reader) = self.reader.as_mut().filter(|reader| reader.key == conversation_key) {
					reader.images.extend(images);
					reader.images_failed += failed;
					if remote {
						reader.loading_images = false;
						reader.remote_images = false;
						reader.remote_loaded = true;
					}
					self.show_reader_document();
				}
			}
			// The shell handles these.
			SyncEvent::SignedOut(_)
			| SyncEvent::Stopped(_)
			| SyncEvent::ModuleHidden(_)
			| SyncEvent::DomainChanged(_) => {}
		}
		cx.notify();
	}

	// MARK: Lists

	/// Shows another list (a rail folder or `g` and a letter).
	pub fn show(&mut self, list: ListKind, cx: &mut Context<Self>) {
		let started = Instant::now();
		self.scope.list = list;
		self.close_reader(cx);
		self.reload(true);
		self.record(Metric::ViewSwitch, started, "kind=data");
		cx.notify();
	}

	/// Filters by one mailbox, or shows every mailbox (None).
	pub fn filter_mailbox(&mut self, mailbox_key: Option<i64>, cx: &mut Context<Self>) {
		let started = Instant::now();
		self.scope.mailbox_key = mailbox_key;
		if let ListKind::Own(list) = &self.scope.list
			&& mailbox_key.is_some_and(|key| {
				!self.own_folders.iter().any(|folder| folder.mailbox_key == key && &folder.list == list)
			}) {
			self.scope.list = ListKind::INBOX;
		}
		self.close_reader(cx);
		self.reload(true);
		self.record(Metric::ViewSwitch, started, "kind=data");
		cx.notify();
	}

	pub fn title(&self) -> String {
		match &self.scope.list {
			ListKind::Folder(folder) => folder.title().into(),
			ListKind::Starred => "Starred".into(),
			ListKind::Own(list) => self
				.own_folders
				.iter()
				.find(|folder| &folder.list == list)
				.map_or_else(|| "Folder".into(), |folder| folder.name.clone()),
		}
	}

	fn record(&self, metric: Metric, started: Instant, detail: &str) {
		self.log.record(metric, started.elapsed().as_secs_f64() * 1000.0, detail);
	}

	// MARK: Selection

	pub fn select_next(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		self.step_selection(1, window, cx);
	}

	pub fn select_previous(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		self.step_selection(-1, window, cx);
	}

	fn step_selection(&mut self, by: isize, window: &mut Window, cx: &mut Context<Self>) {
		if self.list.is_empty() {
			return;
		}
		let next = match self.list.selected {
			Some(index) => index.saturating_add_signed(by).min(self.list.len() - 1),
			None => 0,
		};
		self.list.selected = Some(next);
		self.list.scroll.scroll_to_item(next, ScrollStrategy::Nearest);
		// With a conversation open, j and k read the next one; otherwise they only move the selection.
		if self.reader.is_some() {
			self.open(next, window, cx);
		}
		cx.notify();
	}

	pub fn open_selected(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		if let Some(index) = self.list.selected.or(if self.list.is_empty() { None } else { Some(0) }) {
			self.open(index, window, cx);
		}
	}

	/// Opens the conversation at `index` of the list: from the cache at once, marked read here first.
	pub fn open(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) {
		let Some(key) = self.list.key(index) else { return };
		let started = Instant::now();
		self.list.selected = Some(index);
		let Some(store) = self.store.as_ref() else { return };
		let messages = store.thread(key).unwrap_or_default();
		let unread = self.list.row(index).is_some_and(|row| row.unread_count > 0);
		self.reader = Some(build_reader(key, messages));
		self.record(Metric::ThreadOpenData, started, "kind=cache");
		self.send(SyncCommand::Open(key));
		if unread {
			self.list.update_row(index, |row| row.unread_count = 0);
			self.send(SyncCommand::MarkRead(key));
		}
		self.prepare_web(window, cx);
		self.show_reader_document();
		cx.notify();
	}

	pub fn close_reader(&mut self, cx: &mut Context<Self>) {
		self.reader = None;
		cx.notify();
	}

	fn reload_reader(&mut self, key: i64) {
		let Some(store) = self.store.as_ref() else { return };
		let messages = store.thread(key).unwrap_or_default();
		if messages.is_empty() {
			self.reader = None;
			return;
		}
		let Some(reader) = self.reader.as_mut() else { return };
		let fresh = build_reader(key, messages);
		reader.subject = fresh.subject;
		reader.html = fresh.html;
		reader.doc = fresh.doc;
		reader.remote_images = fresh.remote_images && !reader.remote_loaded;
		reader.messages = fresh.messages;
		self.show_reader_document();
	}

	pub fn load_images(&mut self, _window: &mut Window, cx: &mut Context<Self>) {
		let Some(reader) = self.reader.as_mut().filter(|reader| reader.remote_images && !reader.loading_images) else {
			return;
		};
		reader.loading_images = true;
		let key = reader.key;
		self.send(SyncCommand::LoadImages(key));
		cx.notify();
	}

	pub fn sync_now(&mut self, _window: &mut Window, cx: &mut Context<Self>) {
		self.send(SyncCommand::SyncNow);
		cx.notify();
	}

	/// The web view, made the first time an HTML conversation opens.
	#[cfg_attr(not(target_os = "macos"), allow(unused_variables))]
	fn prepare_web(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		#[cfg(target_os = "macos")]
		if self.web.is_none() && self.reader.as_ref().is_some_and(|reader| reader.html) {
			match web::Web::new(window, cx) {
				Ok(web) => self.web = Some(web),
				Err(error) => eprintln!("[kite] the reader's web view could not open: {error}"),
			}
		}
	}

	/// Loads the open conversation into the web view, when it is shown there.
	fn show_reader_document(&mut self) {
		#[cfg(target_os = "macos")]
		if let (Some(reader), Some(web)) = (self.reader.as_ref(), self.web.as_mut())
			&& reader.html
		{
			web.load(&kite_core::thread_html::document_with_images(&reader.messages, &reader.images));
		}
	}

	// MARK: Drawing

	fn rows(&mut self, range: Range<usize>, window: &mut Window, cx: &mut Context<Self>) -> Vec<AnyElement> {
		if let Some(store) = self.store.as_ref() {
			self.list.ensure(store, range.start, range.end);
		}
		let theme = theme(window, cx);
		let now = dates::now();
		let show_mailbox = self.scope.mailbox_key.is_none() && self.mailboxes.len() > 1;
		let mut drew = false;
		let mut items = Vec::with_capacity(range.len());
		for index in range {
			let selected = self.list.selected == Some(index);
			let (element, label) = match self.list.row(index) {
				Some(row) => {
					drew = true;
					let mailbox = self.mailboxes.iter().find(|mailbox| mailbox.key == row.mailbox_key);
					let label = format!(
						"{}, {}, {}{}",
						row.sender,
						row.subject,
						dates::list_date(row.latest_at, now),
						if row.unread_count > 0 { ", unread" } else { "" }
					);
					(row_element(&theme, row, mailbox.filter(|_| show_mailbox), selected, now), label)
				}
				None => (div().h(px(ROW_HEIGHT)), String::new()),
			};
			items.push(
				element
					.id(("row", index))
					.role(Role::ListItem)
					.aria_selected(selected)
					.aria_label(SharedString::from(label))
					.on_click(cx.listener(move |this, _, window, cx| this.open(index, window, cx)))
					.into_any_element(),
			);
		}
		if drew && !self.launch_rows_recorded {
			self.launch_rows_recorded = true;
			let kind = format!("kind={}", cx.global::<AppState>().launch_kind);
			self.log.record(Metric::LaunchFirstRows, launch_clock::ms_since_process_start(), &kind);
		}
		items
	}

	fn status_text(&self) -> Option<String> {
		let status = &self.status;
		if let Some(problem) = &status.offline {
			return Some(format!("Offline: {problem}"));
		}
		if status.syncing && status.first_sync {
			return Some("Reading your mail for the first time…".into());
		}
		if status.syncing {
			return Some("Checking for mail…".into());
		}
		if status.paused {
			return Some("Saving energy: older mail waits".into());
		}
		None
	}

	fn list_sheet(&self, theme: &Theme, cx: &mut Context<Self>) -> impl IntoElement {
		let p = &theme.palette;
		let unread = match &self.scope.list {
			ListKind::Folder(folder) => self.counts.unread(self.scope.mailbox_key, *folder),
			_ => 0,
		};
		let header = div()
			.h(px(56.))
			.px(px(18.))
			.flex()
			.flex_col()
			.justify_center()
			.child(
				div()
					.flex()
					.items_center()
					.gap(px(8.))
					.child(
						div()
							.text_size(px(17.))
							.font_weight(FontWeight::BOLD)
							.text_color(p.ink)
							.child(SharedString::from(self.title())),
					)
					.when(unread > 0, |row| {
						row.child(
							div()
								.text_size(px(12.))
								.text_color(p.ink_2)
								.child(SharedString::from(format!("{unread} unread"))),
						)
					}),
			)
			.when_some(self.status_text(), |header, text| {
				header.child(
					div()
						.id("sync-status")
						.role(Role::Status)
						.text_size(px(12.))
						.text_color(p.ink_2)
						.truncate()
						.child(SharedString::from(text)),
				)
			});
		let body: AnyElement = if self.list.is_empty() {
			let (title, text) = if self.store.is_none() || self.status.first_sync && self.status.syncing {
				(
					"Reading your mail",
					"The newest mail of every folder comes first; the rest follows in the background.",
				)
			} else {
				("Nothing here", "This list is empty.")
			};
			kit::empty_state(theme, "list-empty", title, text).into_any_element()
		} else {
			uniform_list(
				"conversations",
				self.list.len(),
				cx.processor(|this: &mut MailView, range: Range<usize>, window, cx| this.rows(range, window, cx)),
			)
			.track_scroll(&self.list.scroll)
			.flex_1()
			.min_h_0()
			.px(px(6.))
			.into_any_element()
		};
		kit::sheet(theme, Depth::Middle)
			.id("list")
			.role(Role::Region)
			.aria_label("Message list")
			.w(px(336.))
			.h_full()
			.flex_none()
			.flex()
			.flex_col()
			.child(header)
			.child(body)
	}

	fn reader_sheet(&self, theme: &Theme, cx: &mut Context<Self>) -> impl IntoElement {
		let depth = if self.reader.is_some() { Depth::Near } else { Depth::Clear };
		let sheet = kit::sheet(theme, depth)
			.id("reader")
			.role(Role::Region)
			.aria_label("Reading pane")
			.flex_1()
			.h_full()
			.min_w(px(320.))
			.flex()
			.flex_col();
		let Some(reader) = self.reader.as_ref() else {
			return sheet;
		};
		let p = &theme.palette;
		let toolbar = div()
			.px(px(20.))
			.pt(px(16.))
			.pb(px(10.))
			.flex()
			.items_start()
			.gap(px(10.))
			.child(
				div()
					.flex_1()
					.min_w_0()
					.text_size(px(20.))
					.font_weight(FontWeight::BOLD)
					.text_color(p.ink)
					.child(SharedString::from(reader.subject.clone())),
			)
			.when(reader.remote_images, |bar| {
				bar.child(
					kit::glass_button(
						theme,
						"load-images",
						if reader.loading_images { "Loading images…" } else { "Load images" },
						ButtonKind::Plain,
					)
					.on_click(cx.listener(|this, _, window, cx| this.load_images(window, cx))),
				)
			})
			.child(
				kit::glass_button(theme, "close-reader", "Close", ButtonKind::Plain)
					.on_click(cx.listener(|this, _, _, cx| this.close_reader(cx))),
			);
		let sheet = sheet.child(toolbar);
		#[cfg(target_os = "macos")]
		if reader.html
			&& let Some(web) = self.web.as_ref()
		{
			return sheet.child(div().flex_1().min_h_0().p(px(2.)).child(web.view.clone()));
		}
		sheet.child(self.native_reader(theme, reader, cx))
	}

	fn native_reader(&self, theme: &Theme, reader: &Reader, cx: &mut Context<Self>) -> impl IntoElement {
		let p = &theme.palette;
		let last = reader.doc.messages.len().saturating_sub(1);
		div()
			.id("native-reader")
			.flex_1()
			.min_h_0()
			.overflow_y_scroll()
			.px(px(20.))
			.pb(px(20.))
			.flex()
			.flex_col()
			.gap(px(10.))
			.children(reader.doc.messages.iter().enumerate().map(|(index, message)| {
				let open = index == last || reader.unfolded.contains(&message.key);
				let key = message.key;
				let head = div()
					.id(("message-head", key as u64))
					.flex()
					.items_center()
					.gap(px(8.))
					.cursor_pointer()
					.when(index != last, |head| {
						head.on_click(cx.listener(move |this, _, _, cx| {
							if let Some(reader) = this.reader.as_mut()
								&& !reader.unfolded.remove(&key)
							{
								reader.unfolded.insert(key);
							}
							cx.notify();
						}))
					})
					.child(
						div()
							.flex_none()
							.font_weight(FontWeight::SEMIBOLD)
							.text_color(p.ink)
							.child(SharedString::from(message.from_name.clone())),
					)
					.child(div().flex_1().min_w_0().truncate().text_size(px(13.)).text_color(p.ink_2).child(
						SharedString::from(if open {
							format!("<{}>", message.from_addr)
						} else {
							message.preview.clone()
						}),
					))
					.child(
						div()
							.flex_none()
							.text_size(px(12.))
							.text_color(p.ink_2)
							.child(SharedString::from(message.date.clone())),
					);
				let card = kit::sheet(theme, Depth::Float).p(px(14.)).flex().flex_col().gap(px(8.)).child(head);
				if open {
					card.child(
						div()
							.text_size(px(12.))
							.text_color(p.ink_2)
							.child(SharedString::from(format!("To {}", message.to_addr))),
					)
					.children(message.blocks.iter().map(|block| block_element(theme, block)))
				} else {
					card
				}
			}))
	}
}

fn build_reader(key: i64, messages: Vec<MessageDetail>) -> Reader {
	let doc = reader_text::build(key, &messages);
	let html = messages.iter().any(|message| message.html.is_some());
	let remote_images = messages.iter().any(|message| message.html.as_deref().is_some_and(images::has_remote_images));
	Reader {
		key,
		subject: messages.last().map(|message| message.subject.clone()).unwrap_or_default(),
		messages,
		doc,
		html,
		images: HashMap::new(),
		remote_images,
		loading_images: false,
		remote_loaded: false,
		images_failed: 0,
		unfolded: HashSet::new(),
	}
}

fn label_color(color: i64) -> Color {
	let colors = kite_glass::tokens::LABEL_COLORS;
	colors[color.rem_euclid(colors.len() as i64) as usize].1
}

fn row_element(
	theme: &Theme,
	row: &ConversationRow,
	mailbox: Option<&MailboxInfo>,
	selected: bool,
	now: i64,
) -> gpui::Div {
	let p = &theme.palette;
	let unread = row.unread_count > 0;
	let partly = unread && row.unread_count < row.message_count;
	let mark = div()
		.flex_none()
		.mt(px(5.))
		.size(px(9.))
		.rounded(px(5.))
		.border_1()
		.border_color(if unread { p.kite_a } else { p.hair_strong })
		.when(unread && !partly, |mark| mark.bg(p.kite_a))
		.when(partly, |mark| mark.bg(p.mark));
	let weight = if unread { FontWeight::BOLD } else { FontWeight::NORMAL };
	let mut top = div().flex().items_center().gap(px(6.));
	if let Some(mailbox) = mailbox {
		top = top.child(kit::swatch(theme, label_color(mailbox.color)));
	}
	top = top.child(
		div()
			.flex_1()
			.min_w_0()
			.truncate()
			.font_weight(weight)
			.text_color(p.ink)
			.child(SharedString::from(row.sender.clone())),
	);
	if row.message_count > 1 {
		top = top.child(
			div()
				.flex_none()
				.text_size(px(11.))
				.text_color(p.ink_2)
				.child(SharedString::from(row.message_count.to_string())),
		);
	}
	top = top.child(
		div()
			.flex_none()
			.text_size(px(12.))
			.text_color(p.ink_2)
			.child(SharedString::from(dates::list_date(row.latest_at, now))),
	);
	div()
		.h(px(ROW_HEIGHT))
		.flex()
		.gap(px(8.))
		.px(px(10.))
		.py(px(8.))
		.rounded(px(theme.metrics.r_ctl))
		.when(selected, |row| row.bg(p.row_open))
		.when(!selected, |row| {
			let hover = p.row_hover;
			row.hover(move |style| style.bg(hover))
		})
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
						.text_color(p.ink)
						.child(SharedString::from(row.subject.clone())),
				)
				.child(
					div()
						.truncate()
						.text_size(px(12.))
						.text_color(p.ink_2)
						.child(SharedString::from(row.snippet.clone())),
				),
		)
}

fn block_element(theme: &Theme, block: &Block) -> gpui::Div {
	let p = &theme.palette;
	let base = div().when(block.quote_depth > 0, |quote| {
		quote
			.ml(px(((block.quote_depth - 1) as f32) * 12.))
			.pl(px(10.))
			.border_l_2()
			.border_color(p.hair_strong)
			.text_color(p.ink_2)
	});
	match block.kind {
		BlockKind::Heading => base
			.pt(px(4.))
			.text_size(px(18.))
			.font_weight(FontWeight::SEMIBOLD)
			.text_color(p.ink)
			.child(SharedString::from(block.text.clone())),
		BlockKind::Paragraph => base
			.text_size(px(15.))
			.line_height(px(23.))
			.when(block.quote_depth == 0, |paragraph| paragraph.text_color(p.ink))
			.child(SharedString::from(block.text.clone())),
		BlockKind::Link => base
			.text_size(px(15.))
			.font_weight(FontWeight::SEMIBOLD)
			.text_color(p.indigo)
			.child(SharedString::from(block.text.clone())),
		BlockKind::Image => base
			.px(px(8.))
			.py(px(4.))
			.rounded(px(6.))
			.border_1()
			.border_color(p.hair)
			.text_size(px(12.))
			.text_color(p.ink_2)
			.child(SharedString::from(format!("Image: {} (not loaded)", block.text))),
	}
}

impl Focusable for MailView {
	fn focus_handle(&self, _: &App) -> FocusHandle {
		self.focus.clone()
	}
}

impl Render for MailView {
	fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
		let theme = theme(window, cx);
		div()
			.id("mail")
			.key_context(CONTEXT)
			.track_focus(&self.focus)
			.size_full()
			.flex()
			.gap(px(theme.metrics.gap))
			.child(self.list_sheet(&theme, cx))
			.child(self.reader_sheet(&theme, cx))
	}
}

#[cfg(target_os = "macos")]
mod web {
	use futures::StreamExt as _;
	use futures::channel::mpsc;
	use gpui::{Context, NativeView, Task, Window};
	use kite_mac::webview::WebView;

	use super::MailView;

	/// The reader's one WKWebView, shown in the window through `gpui::NativeView`.
	pub struct Web {
		pub view: NativeView,
		/// Owns the WKWebView the NativeView shows; declared after `view`, so it is dropped after it.
		web: WebView,
		/// Documents loaded, and how many of them WebKit has finished: equal once the last one is on screen. (Counted,
		/// not compared by navigation address: WebKit's addresses say nothing about order.)
		pub loads: u64,
		pub loaded: u64,
		/// The navigation of the last load, to tell its finish from an older one's.
		current: usize,
		/// A digest of the document on screen: the same document is not loaded again (a sync that changed nothing in
		/// this conversation would otherwise reload it, losing the scroll and flashing).
		shown: Option<u64>,
		_tasks: Vec<Task<()>>,
	}

	impl Web {
		pub fn new(window: &mut Window, cx: &mut Context<MailView>) -> Result<Web, String> {
			let (finished_sender, mut finished) = mpsc::unbounded::<usize>();
			let (link_sender, mut links) = mpsc::unbounded::<String>();
			// SAFETY: called on the main thread, from a window callback.
			let web = unsafe {
				WebView::new(
					&kite_core::thread_html::blank(),
					Box::new(move |navigation| {
						finished_sender.unbounded_send(navigation).ok();
					}),
					Box::new(move |url| {
						link_sender.unbounded_send(url).ok();
					}),
				)
			};
			// SAFETY: `web` is a live WKWebView in no other view hierarchy, and it outlives the NativeView (both are
			// fields of this struct, the view dropped first).
			let view = unsafe { NativeView::new(web.ns_view(), window, cx) }.map_err(|error| format!("{error:#}"))?;
			crate::commands::reserve_keys(&view);
			let finished_task = cx.spawn(async move |this, cx| {
				while let Some(navigation) = finished.next().await {
					let updated = this.update(cx, |mail, cx| {
						if let Some(web) = mail.web.as_mut()
							&& navigation == web.current
						{
							web.loaded = web.loads;
						}
						cx.notify();
					});
					if updated.is_err() {
						break;
					}
				}
			});
			let links_task = cx.spawn(async move |_, cx| {
				while let Some(url) = links.next().await {
					// Only the web and mail addresses leave the app; anything else a message links to is dropped.
					if ["https://", "http://", "mailto:"].iter().any(|scheme| url.starts_with(scheme)) {
						cx.update(|cx| cx.open_url(&url));
					}
				}
			});
			Ok(Web { view, web, loads: 0, loaded: 0, current: 0, shown: None, _tasks: vec![finished_task, links_task] })
		}

		pub fn load(&mut self, html: &str) {
			use std::hash::{Hash as _, Hasher as _};
			let mut hasher = std::collections::hash_map::DefaultHasher::new();
			html.hash(&mut hasher);
			let digest = hasher.finish();
			if self.shown == Some(digest) {
				return;
			}
			self.shown = Some(digest);
			self.loads += 1;
			// SAFETY: main thread (MailView is only updated there).
			self.current = unsafe { self.web.load(html) };
		}
	}
}
