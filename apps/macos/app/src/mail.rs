//! Mail (PLAN.md, sections 2.5 and 5.4): the conversation list and the reader, over the account's cache, which this
//! view only reads; the sync engine writes it and says when it changed. Choosing a conversation opens it at once
//! from the cache (the engine fetches what is missing and says when it is there), marks it read here first and asks
//! the engine to tell the server.
//!
//! The reader shows HTML mail in one WKWebView, reused for every conversation (macOS only; a strict CSP, no network,
//! links handed to the browser), and plain text natively. Remote images stay blocked until "Load images" asks the
//! engine for them through Kite's image proxy; `cid:` images are inlined as soon as the conversation opens. When the
//! engine changes the cache, the open conversation is read again only if what it shows changed
//! (`Store::thread_signature`), and then off the UI thread.
//!
//! Search (PLAN.md 3.1 and 4.3) sits in the list's header (`/`): every keystroke asks the search thread
//! (`kite_core::search::SearchWorker`) and only the newest answer is drawn, in place of the folder's list; after
//! 250 ms without typing the engine asks the server too, and what it finds is listed with the local matches.
//! Escape clears the search, and once empty returns to the list.
//!
//! Triage (PLAN.md 2.4 and 3.1: `e`, `#`, `!`, `s`, `⇧I`, `⇧U`, Move to…, Delete Forever) acts on the open
//! conversation, or the chosen row. The rules are the core's (`kite_core::sync::triage`), and the web's: what cannot
//! be taken back there (Delete Forever, deleting a draft) is asked first, in a sheet over the view (Return does it,
//! Escape does not). The view changes what it holds at once (the row leaves, or shows its new state; the reader goes
//! on to the next older conversation), hands the action to the engine with a token, and keeps the row so until the
//! engine says the action is in the store ([`SyncEvent::Applied`]). A toast says what was done, with Undo (⌘Z too);
//! what the engine has to say (a refusal, an undo that came too late) shows in the same toast. A sign-in that may
//! only read mail offers no action at all ([`SyncStatus::read_only`]).

use std::collections::{HashMap, HashSet};
use std::ops::Range;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::mpsc::Sender;
use std::time::{Duration, Instant};

use futures::StreamExt as _;
use gpui::{
	AnyElement, App, AppContext as _, Context, Entity, FocusHandle, Focusable, FontWeight, Global,
	InteractiveElement as _, IntoElement, ParentElement as _, Render, Role, ScrollStrategy, SharedString,
	StatefulInteractiveElement as _, Styled as _, Subscription, Task, WeakEntity, Window, canvas, div,
	prelude::FluentBuilder as _, px, uniform_list,
};
use kite_core::images;
use kite_core::list_density::Density;
use kite_core::models::{
	ConversationRow, Folder, FolderCounts, ListKind, ListScope, MailboxInfo, MessageDetail, OwnFolder,
};
use kite_core::reader_text::{self, Block, BlockKind, ReaderDoc};
use kite_core::search::{SearchQuery, SearchRequest, SearchResults, SearchScope, SearchWorker};
use kite_core::sender_warning;
use kite_core::store::Store;
use kite_core::sync::triage::{self, Allowed, Confirm, Intent, Planned};
use kite_core::sync::{MailAction, SyncCommand, SyncEvent, SyncStatus, UNDO_DEPTH};
use kite_core::timing::{Metric, TimingLog};
use kite_glass::kit::{self, ButtonKind};
use kite_glass::{Color, Depth, Theme};

use crate::launch_clock;
use crate::list_source::ListRow;
use crate::shell::{AppState, theme};
use crate::text_field::{TextField, TextFieldEvent};

/// The key context of the mail view: its commands' keys apply only inside it.
pub const CONTEXT: &str = "Mail";
/// The key context of the question asked before an action that cannot be taken back (Return and Escape answer it).
pub const CONFIRM_CONTEXT: &str = "MailConfirm";

/// A list row's height and padding at each density: the preview line is left out when compact, and comfortable
/// gives each row more room (the web's Density setting).
fn row_geometry(density: Density) -> (f32, f32) {
	match density {
		// One line less than the default.
		Density::Compact => (48., 8.),
		Density::Default => (68., 8.),
		// Four points more padding on each side and two between the lines.
		Density::Comfortable => (80., 12.),
	}
}

/// The list's density on this Mac (`kite_core::list_density`), read at launch.
pub struct ListDensity(pub Density);

impl Global for ListDensity {}

/// The density the mail list draws with now.
pub fn density(cx: &App) -> Density {
	cx.try_global::<ListDensity>().map(|density| density.0).unwrap_or_default()
}

/// Chooses the list's density (View > Density), keeps it for the next start and redraws the list.
pub fn set_density(density: Density, cx: &mut App) {
	cx.set_global(ListDensity(density));
	if let Err(error) = kite_core::list_density::save(&kite_core::paths::app_directory(), density) {
		eprintln!("[kite] the list density could not be kept: {error}");
	}
	crate::commands::refresh_menus(cx);
	let text = format!("Density: {}", density.name());
	if let (Some(mail), Some(window)) = (active(cx), cx.active_window()) {
		cx.defer(move |cx| {
			window.update(cx, |_, _, cx| mail.update(cx, |mail, cx| mail.tell(&text, cx))).ok();
		});
	}
	cx.refresh_windows();
}
/// How long typing must pause before the server is asked too (PLAN.md 3.1).
pub const SERVER_SEARCH_DELAY: Duration = Duration::from_millis(250);
/// How long a toast stays.
const TOAST_FOR: Duration = Duration::from_secs(8);

/// The mail view of the window, for commands run from a key or a menu, and what it shows, for their enabled
/// checks (read here, so a check never reads the view while it is being updated).
#[derive(Default)]
pub struct ActiveMail {
	view: Option<WeakEntity<MailView>>,
	state: MailState,
}

impl ActiveMail {
	pub fn of(view: Option<WeakEntity<MailView>>) -> ActiveMail {
		ActiveMail { view, state: MailState::default() }
	}
}

/// What the mail view shows, as of its last frame.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct MailState {
	/// Rows in the list (a folder's, or a search's).
	pub rows: usize,
	pub reader_open: bool,
	/// The open conversation has remote images not loaded yet.
	pub remote_images: bool,
	pub searching: bool,
	/// The triage actions the conversation acted on ([`MailView::target`]) allows (none for a sign-in that may only
	/// read mail).
	pub can: Allowed,
	/// An action can be undone.
	pub can_undo: bool,
	/// An action waits for its question to be answered: nothing else acts meanwhile.
	pub confirming: bool,
}

impl Global for ActiveMail {}

pub fn active(cx: &App) -> Option<gpui::Entity<MailView>> {
	cx.try_global::<ActiveMail>().and_then(|active| active.view.as_ref()).and_then(WeakEntity::upgrade)
}

/// What the window's mail view shows, or None without one.
pub fn state(cx: &App) -> Option<MailState> {
	let active = cx.try_global::<ActiveMail>()?;
	active.view.as_ref()?.upgrade()?;
	Some(active.state)
}

/// Runs `f` on the window's mail view once the current update is done (a key runs a command while its window is
/// being updated).
pub fn with_mail(cx: &mut App, f: fn(&mut MailView, &mut Window, &mut Context<MailView>)) {
	let (Some(mail), Some(window)) = (active(cx), cx.active_window()) else { return };
	cx.defer(move |cx| {
		window.update(cx, |_, window, cx| mail.update(cx, |mail, cx| f(mail, window, cx))).ok();
	});
}

/// A triage action made here ([`MailView::triage`]), until it drops off the undo list.
struct Done {
	token: String,
	/// What the toast said.
	text: String,
	action: MailAction,
	/// The row as it was, and where it was listed.
	before: ConversationRow,
	index: Option<usize>,
	/// It took the row out of the list.
	leaves: bool,
	/// The engine said it is in the store: the list read from the store shows it.
	applied: bool,
}

/// An action asked about before it is made ([`Planned::confirm`]), for the conversation it was asked for.
struct Asking {
	key: i64,
	/// The messages the question was about: asked again when the conversation holds others by the answer, and only
	/// these are acted on (a message come in meanwhile is never deleted for good unasked).
	messages: Vec<String>,
	intent: Intent,
	planned: Planned,
	confirm: Confirm,
}

/// What was just done, or what the engine had to say, with Undo when it can be taken back.
struct Toast {
	text: SharedString,
	undo: Option<String>,
	_hide: Task<()>,
}

/// Runs a triage action on the window's mail view once the current update is done.
pub fn with_mail_intent(cx: &mut App, intent: Intent) {
	let (Some(mail), Some(window)) = (active(cx), cx.active_window()) else { return };
	cx.defer(move |cx| {
		window.update(cx, |_, window, cx| mail.update(cx, |mail, cx| mail.triage(intent, window, cx))).ok();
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
	/// Bumped by every batch of images, also one that only replaces a source already there.
	images_revision: u64,
	/// It has remote images that were not asked for.
	pub remote_images: bool,
	pub loading_images: bool,
	/// Remote images were asked for and arrived (as far as they could).
	remote_loaded: bool,
	images_failed: usize,
	/// Earlier messages unfolded in the native reader (the newest is always open).
	unfolded: HashSet<i64>,
	/// The store's digest of the conversation this was built from (`Store::thread_signature`).
	signature: u64,
	/// Its attachments that can be saved to Drive (`mail_attachments.rs`), the newest message's first.
	pub attachments: Vec<kite_core::drive::save::Saveable>,
}

/// The list's search (PLAN.md 3.1 and 4.3).
struct Search {
	field: Entity<TextField>,
	/// Started at the first search.
	worker: Option<SearchWorker>,
	/// Where the worker's answers go (to `MailView::apply_results`, on the UI thread).
	results: futures::channel::mpsc::UnboundedSender<SearchResults>,
	/// Counts the changes of the text: an answer for an older one is dropped.
	generation: u64,
	/// The text of `generation`.
	text: String,
	/// A search's results are listed instead of the folder's.
	active: bool,
	/// The generation whose results are listed (a newer one starts at the top).
	shown: u64,
	/// When the keystroke of a generation came, until its results are drawn.
	typed_at: Option<(u64, Instant)>,
	/// Counts the cache's changes during a search: an answer read before the newest one is dropped, and the rows it
	/// lists are read again when the answer is from a newer one than the rows shown.
	revision: u64,
	/// The revision the listed rows were read at.
	rows_revision: u64,
	/// The messages the server found for `text`.
	server_ids: Vec<String>,
	/// Waits for typing to pause before asking the server.
	server_wait: Option<Task<()>>,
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
	log: std::rc::Rc<TimingLog>,
	#[cfg(target_os = "macos")]
	pub(crate) web: Option<web::Web>,
	launch_rows_recorded: bool,
	search: Search,
	/// Measurements that end when the next frame is drawn (metric, start, detail).
	frame_metrics: Vec<(Metric, Instant, String)>,
	/// Reads the open conversation again off the UI thread.
	reader_task: Option<Task<()>>,
	/// Counts the reader's refresh requests: a build applies only while it is the newest one asked for.
	reader_build: u64,
	/// Triage actions, newest last (at most [`UNDO_DEPTH`]): those not yet applied keep their rows as shown.
	done: Vec<Done>,
	/// Numbers the triage actions' tokens.
	actions: u64,
	toast: Option<Toast>,
	/// The question before an action that cannot be taken back, and the focus of its sheet.
	asking: Option<Asking>,
	confirm_focus: FocusHandle,
	_search_results: Task<()>,
	_search_field: Subscription,
	/// Publishes what the view shows whenever it changes, not only when a frame is drawn: a key pressed before the
	/// next frame (a fast `j` then `s`, or any key in a window that is not visible) checks the state it acts on.
	_published: Subscription,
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
		let field = cx.new(|cx| TextField::new("Search mail", "Search", cx).clearable());
		let search_field = cx.subscribe_in(&field, window, |mail: &mut MailView, _, event, window, cx| {
			mail.on_search_field(*event, window, cx);
		});
		let (results, mut answers) = futures::channel::mpsc::unbounded::<SearchResults>();
		let search_results = cx.spawn(async move |this, cx| {
			while let Some(mut latest) = answers.next().await {
				// Only the newest answer counts.
				while let Ok(newer) = answers.try_recv() {
					latest = newer;
				}
				if this.update(cx, |mail, cx| mail.apply_results(latest, cx)).is_err() {
					break;
				}
			}
		});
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
			search: Search {
				field,
				worker: None,
				results,
				generation: 0,
				text: String::new(),
				active: false,
				shown: 0,
				typed_at: None,
				revision: 0,
				rows_revision: 0,
				server_ids: Vec::new(),
				server_wait: None,
			},
			frame_metrics: Vec::new(),
			reader_task: None,
			reader_build: 0,
			done: Vec::new(),
			actions: 0,
			toast: None,
			asking: None,
			confirm_focus: cx.focus_handle(),
			_search_results: search_results,
			_search_field: search_field,
			_published: cx.observe_self(|mail: &mut MailView, cx| {
				mail.read_target();
				mail.publish_state(cx);
			}),
		};
		view.reload(true);
		view
	}

	/// The engine to send commands to (a view shown from the cache gets its engine once the sign-in is resumed, and
	/// a restarted engine replaces the one before). A restarted engine knows nothing of what was done before it, so
	/// nothing done before can be undone from here: Undo is taken away rather than answered with a wrong reason.
	/// The first engine (`adopts`) is handed what was done from the cache before it started, in order, so that
	/// stays undoable.
	pub fn set_commands(&mut self, commands: Sender<SyncCommand>, adopts: bool, cx: &mut Context<Self>) {
		self.commands = commands;
		if !adopts {
			self.forget_undo(cx);
		}
	}

	/// The engine this view sends to (the smoke run swaps it to check what a restart does).
	pub fn commands(&self) -> Sender<SyncCommand> {
		self.commands.clone()
	}

	/// Drops every action that could be undone, and the toast's Undo.
	fn forget_undo(&mut self, cx: &mut Context<Self>) {
		self.done.clear();
		if let Some(toast) = self.toast.as_mut() {
			toast.undo = None;
		}
		cx.notify();
	}

	/// Hands a command to the engine; false when no engine takes it (it stopped, and the shell is starting it again).
	fn send(&self, command: SyncCommand) -> bool {
		self.commands.send(command).is_ok()
	}

	/// Says that a change was not made because no engine took it.
	fn say_restarting(&mut self, cx: &mut Context<Self>) {
		self.say("Nothing changed: the sync is starting again. Try again in a moment.", None, cx);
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
		crate::new_mail::set_badge(store.badge_unread().unwrap_or(0));
		self.own_folders = store.own_folders().unwrap_or_default();
		self.capabilities = store.capabilities().unwrap_or_default();
		if self.scope.mailbox_key.is_some_and(|key| self.mailboxes.iter().all(|mailbox| mailbox.key != key)) {
			self.scope.mailbox_key = None;
		}
		let searching = !SearchQuery::parse(&self.search.text).is_empty();
		if searching {
			// Listed or on its way: it runs again over the new data, and an answer read before it is dropped (its
			// revision is older).
			self.search.revision += 1;
			self.request_search();
			return;
		}
		if self.search.active {
			// Too short to search (`search_waits`): the earlier results stay listed, dimmed.
			return;
		}
		let mut keys = store.conversation_ids(&self.scope).unwrap_or_default();
		self.without_held(&mut keys);
		if new_list {
			self.list.replace(keys);
		} else {
			self.list.refresh(keys, |row| store.conversation_key(row.mailbox_key, &row.thread_id, &row.folder).ok()?);
		}
	}

	/// What the engine reported.
	pub fn on_event(&mut self, event: SyncEvent, cx: &mut Context<Self>) {
		match event {
			SyncEvent::Status(status) => self.status = status,
			SyncEvent::Changed => {
				self.reload(false);
				if let Some(key) = self.reader.as_ref().map(|reader| reader.key) {
					self.reload_reader(key, cx);
				}
			}
			SyncEvent::BodiesReady(key) => {
				if self.reader.as_ref().is_some_and(|reader| reader.key == key) {
					self.reload_reader(key, cx);
				}
			}
			SyncEvent::SearchHits { generation, ids } => {
				// Also before the first local answer is listed: it takes these in when it runs again.
				if generation == self.search.generation
					&& !SearchQuery::parse(&self.search.text).is_empty()
					&& !ids.is_empty()
				{
					self.search.server_ids = ids;
					self.request_search();
				}
			}
			SyncEvent::Images { conversation_key, remote, images, failed } => {
				if let Some(reader) = self.reader.as_mut().filter(|reader| reader.key == conversation_key) {
					reader.images.extend(images);
					reader.images_revision += 1;
					reader.images_failed += failed;
					if remote {
						reader.loading_images = false;
						reader.remote_images = false;
						reader.remote_loaded = true;
					}
					self.show_reader_document();
				}
			}
			SyncEvent::Applied(token) => {
				if let Some(done) = self.done.iter_mut().find(|done| done.token == token) {
					done.applied = true;
				}
				self.reload(false);
				if let Some(key) = self.reader.as_ref().map(|reader| reader.key) {
					self.reload_reader(key, cx);
				}
			}
			SyncEvent::MailNotice(notice) => {
				if let Some(text) = notice["text"].as_str().filter(|text| !text.is_empty()) {
					self.say(text, None, cx);
				}
			}
			// The shell handles these.
			SyncEvent::SignedOut(_)
			| SyncEvent::Stopped(_)
			| SyncEvent::NewMail(_)
			| SyncEvent::ModuleHidden(_)
			| SyncEvent::ModuleShown(_)
			| SyncEvent::DomainNotice(..)
			| SyncEvent::DomainChanged(_) => {}
		}
		cx.notify();
	}

	// MARK: Lists

	/// Shows another list (a rail folder or `g` and a letter); a search ends.
	pub fn show(&mut self, list: ListKind, cx: &mut Context<Self>) {
		let started = Instant::now();
		self.scope.list = list;
		self.close_reader(cx);
		self.end_search(cx);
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
		// A search listed or on its way (its first answer not in yet): the same search, in the mailbox now chosen.
		if self.search.active || !SearchQuery::parse(&self.search.text).is_empty() {
			self.search.generation += 1;
			self.search.server_ids.clear();
			self.search.server_wait = None;
			self.request_search();
			self.reload(false);
			let (generation, text, folder) = (self.search.generation, self.search.text.clone(), self.search_folder());
			self.send(SyncCommand::Search { generation, text, mailbox_key, folder });
			cx.notify();
			return;
		}
		self.reload(true);
		self.record(Metric::ViewSwitch, started, "kind=data");
		cx.notify();
	}

	// MARK: Search

	/// `/`: the search field takes the focus.
	pub fn focus_search(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		let focus = self.search.field.read(cx).focus_handle(cx);
		window.focus(&focus, cx);
		cx.notify();
	}

	fn on_search_field(&mut self, event: TextFieldEvent, window: &mut Window, cx: &mut Context<Self>) {
		match event {
			TextFieldEvent::Changed => self.on_search_changed(cx),
			// Escape clears the search, then (once empty) gives the list the focus.
			TextFieldEvent::Cancel => {
				if self.search.field.read(cx).text().is_empty() {
					window.focus(&self.focus, cx);
				} else {
					self.search.field.update(cx, |field, cx| field.set_text("", cx));
					self.on_search_changed(cx);
				}
			}
			// Return or ↓: on to the results.
			TextFieldEvent::Submit | TextFieldEvent::Down => {
				window.focus(&self.focus, cx);
				if self.list.selected.is_none() && !self.list.is_empty() {
					self.list.selected = Some(0);
					self.list.scroll.scroll_to_item(0, ScrollStrategy::Nearest);
				}
			}
			TextFieldEvent::Up => {}
		}
		cx.notify();
	}

	/// The search text changed: ask the search thread at once, and the server once typing pauses. Text an input
	/// method is still composing is not searched (nor sent to the server): its end is a change of its own.
	fn on_search_changed(&mut self, cx: &mut Context<Self>) {
		let field = self.search.field.read(cx);
		if field.composing() {
			return;
		}
		let text = field.text().to_string();
		if text == self.search.text {
			return;
		}
		self.search.text = text.clone();
		self.search.generation += 1;
		self.search.server_ids.clear();
		self.search.server_wait = None;
		if text.trim().is_empty() {
			if self.search.active {
				self.search.active = false;
				self.search.typed_at = None;
				self.reload(true);
			}
			cx.notify();
			return;
		}
		if SearchQuery::parse(&text).is_empty() {
			// One letter: nothing worth searching yet; what is listed stays, dimmed, until a second letter
			// (`search_waits`).
			cx.notify();
			return;
		}
		let generation = self.search.generation;
		self.search.typed_at = Some((generation, Instant::now()));
		self.request_search();
		let (mailbox_key, folder) = (self.scope.mailbox_key, self.search_folder());
		self.search.server_wait = Some(cx.spawn(async move |this, cx| {
			cx.background_executor().timer(SERVER_SEARCH_DELAY).await;
			this.update(cx, |mail, _| {
				if mail.search.generation == generation {
					mail.send(SyncCommand::Search { generation, text, mailbox_key, folder });
				}
			})
			.ok();
		}));
	}

	/// The one folder a search covers (Spam or Trash, while it is open), or None for every other folder.
	fn search_folder(&self) -> Option<String> {
		match self.scope.list {
			ListKind::Folder(folder @ (Folder::Spam | Folder::Trash)) => Some(folder.raw().to_string()),
			_ => None,
		}
	}

	/// Asks the search thread for the current text (and what the server found for it).
	fn request_search(&mut self) {
		if self.search.worker.is_none() {
			let sender = self.search.results.clone();
			let deliver = Arc::new(move |results: SearchResults| {
				sender.unbounded_send(results).ok();
			});
			match SearchWorker::spawn(self.database.clone(), deliver) {
				Ok(worker) => self.search.worker = Some(worker),
				Err(error) => {
					eprintln!("[kite] the search thread could not start: {error}");
					return;
				}
			}
		}
		let folder = self.search_folder();
		if let Some(worker) = &self.search.worker {
			worker.search(SearchRequest {
				generation: self.search.generation,
				revision: self.search.revision,
				text: self.search.text.clone(),
				scope: SearchScope { mailbox_key: self.scope.mailbox_key, folder },
				extra_ids: self.search.server_ids.clone(),
			});
		}
	}

	/// The search thread's answer: listed when it is for the newest text.
	fn apply_results(&mut self, results: SearchResults, cx: &mut Context<Self>) {
		// Text too short to search lists nothing new: what is listed stays (`search_waits`).
		if results.generation != self.search.generation
			|| results.revision != self.search.revision
			|| SearchQuery::parse(&self.search.text).is_empty()
		{
			return;
		}
		if let Some(error) = &results.error {
			eprintln!("[kite] search: {error}");
			return;
		}
		let hits = results.keys.len();
		let from_top = self.search.shown != results.generation;
		let keep_rows = results.revision == self.search.rows_revision;
		self.search.rows_revision = results.revision;
		self.search.active = true;
		self.search.shown = results.generation;
		let mut keys = results.keys;
		self.without_held(&mut keys);
		self.list.show_results(keys, results.rows, from_top, keep_rows);
		if let Some((generation, typed)) = self.search.typed_at
			&& generation == results.generation
		{
			self.search.typed_at = None;
			let kind = cx.global::<AppState>().launch_kind.clone();
			self.frame_metrics.push((
				Metric::SearchKeystroke,
				typed,
				// ready_ms: the key to the results listed on the UI thread, before the frame. A window that is not
				// visible (a CI VM's) has no display link, so its frame waits for the next input; ready_ms does not.
				// query_cpu_ms: the CPU time within query_ms, the rest of it was the search thread waiting.
				format!(
					"kind={kind};hits={hits};chars={};query_ms={:.2};query_cpu_ms={:.2};ready_ms={:.2}",
					self.search.text.trim().chars().count(),
					results.query_ms,
					results.query_cpu_ms,
					typed.elapsed().as_secs_f64() * 1000.0
				),
			));
		}
		cx.notify();
	}

	/// Leaves the search: the field empties and the folder's list comes back.
	fn end_search(&mut self, cx: &mut Context<Self>) {
		if !self.search.text.is_empty() {
			self.search.field.update(cx, |field, cx| field.set_text("", cx));
		}
		self.search.text.clear();
		self.search.generation += 1;
		self.search.active = false;
		self.search.typed_at = None;
		self.search.server_ids.clear();
		self.search.server_wait = None;
	}

	/// The search text (the smoke run).
	pub fn search_text(&self) -> &str {
		&self.search.text
	}

	/// Whether a search's results are listed (the smoke run).
	pub fn searching(&self) -> bool {
		self.search.active
	}

	/// Whether the listed results are those of the text as it is now (the smoke run and the search benchmark).
	pub fn search_settled(&self) -> bool {
		self.search.active && self.search.shown == self.search.generation
	}

	/// Whether the listed results are an earlier text's, kept while the text is too short to search (deleting back
	/// to one letter): they are dimmed, and the count says so.
	fn search_waits(&self) -> bool {
		self.search.active && SearchQuery::parse(&self.search.text).is_empty()
	}

	/// The search field (the smoke run types into it as an input method would).
	pub fn search_field(&self) -> Entity<TextField> {
		self.search.field.clone()
	}

	/// Whether the search field has the focus (the smoke run).
	pub fn search_focused(&self, window: &Window, cx: &App) -> bool {
		self.search.field.read(cx).focus_handle(cx).is_focused(window)
	}

	pub fn title(&self) -> String {
		if self.search.active {
			return "Search".into();
		}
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
		// Rows are read as they are drawn: one opened before its first frame (a key pressed at once) is read here.
		self.list.ensure(store, index, index + 1);
		self.show_held();
		let Some(store) = self.store.as_ref() else { return };
		let (messages, signature) = store.thread_with_signature(key).unwrap_or_default();
		let unread = self.list.row(index).is_some_and(|row| row.unread_count > 0);
		self.reader_task = None;
		let mut reader = build_reader(key, messages, signature);
		reader.attachments = crate::mail_attachments::read(store, &reader.messages);
		self.reader = Some(reader);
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
		self.reader_task = None;
		cx.notify();
	}

	/// The store changed: when what the open conversation shows changed (one indexed read says), it is read and its
	/// document built again off the UI thread.
	fn reload_reader(&mut self, key: i64, cx: &mut Context<Self>) {
		// Any build still on its way read the store before this change: it must not be applied now.
		self.reader_build += 1;
		self.reader_task = None;
		let build = self.reader_build;
		let Some(store) = self.store.as_ref() else { return };
		let Some(reader) = self.reader.as_ref().filter(|reader| reader.key == key) else { return };
		if store.thread_signature(key).is_ok_and(|signature| signature == reader.signature) {
			return;
		}
		let database = self.database.clone();
		let images = reader.images.clone();
		let images_revision = reader.images_revision;
		self.reader_task = Some(cx.spawn(async move |this, cx| {
			let built = cx
				.background_executor()
				.spawn(async move {
					let store = Store::open(&database, true).ok()?;
					let (messages, signature) = store.thread_with_signature(key).ok()?;
					if messages.is_empty() {
						return Some(None);
					}
					let mut fresh = build_reader(key, messages, signature);
					fresh.attachments = crate::mail_attachments::read(&store, &fresh.messages);
					let html =
						fresh.html.then(|| kite_core::thread_html::document_with_images(&fresh.messages, &images));
					Some(Some((fresh, html)))
				})
				.await;
			this.update(cx, |mail, cx| mail.apply_reader(key, build, images_revision, built, cx)).ok();
		}));
	}

	/// The open conversation read again (`None`: it could not be read, so it stays as it is; `Some(None)`: it is
	/// gone). `build`: the refresh it answers, dropped when a newer one was asked for. `images_revision`: that of the
	/// images its document was built with; images that arrived meanwhile are put in.
	fn apply_reader(
		&mut self,
		key: i64,
		build: u64,
		images_revision: u64,
		built: Option<Option<(Reader, Option<String>)>>,
		cx: &mut Context<Self>,
	) {
		let Some(built) = built else { return };
		if build != self.reader_build || self.reader.as_ref().is_none_or(|reader| reader.key != key) {
			return;
		}
		let Some((fresh, html)) = built else {
			self.reader = None;
			cx.notify();
			return;
		};
		if let Some(reader) = self.reader.as_mut() {
			reader.subject = fresh.subject;
			reader.html = fresh.html;
			reader.doc = fresh.doc;
			reader.remote_images = fresh.remote_images && !reader.remote_loaded;
			reader.messages = fresh.messages;
			reader.signature = fresh.signature;
			reader.attachments = fresh.attachments;
		}
		// Images that came while it was built (Load images) stay: the document is made again with them, here.
		let html = match self.reader.as_ref() {
			Some(reader) if html.is_some() && reader.images_revision != images_revision => {
				Some(kite_core::thread_html::document_with_images(&reader.messages, &reader.images))
			}
			_ => html,
		};
		#[cfg(target_os = "macos")]
		if let (Some(html), Some(web)) = (html.as_deref(), self.web.as_mut()) {
			web.load(html);
		}
		#[cfg(not(target_os = "macos"))]
		let _ = html;
		cx.notify();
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

	// MARK: Triage

	/// The conversation a triage action acts on: the open one while it is listed, else the chosen row. Its index
	/// in the list and its row (read when it was drawn).
	pub fn target(&self) -> Option<(usize, &ConversationRow)> {
		let index = match self.reader.as_ref() {
			Some(reader) => self.list.index_of(reader.key)?,
			None => self.list.selected?,
		};
		Some((index, self.list.row(index)?))
	}

	/// Reads the row of [`Self::target`] when it has not been drawn yet (rows are read as they are drawn).
	fn read_target(&mut self) {
		let index = match self.reader.as_ref() {
			Some(reader) => self.list.index_of(reader.key),
			None => self.list.selected,
		};
		if let (Some(index), Some(store)) = (index, self.store.as_ref())
			&& self.list.row(index).is_none()
		{
			self.list.ensure(store, index, index + 1);
		}
	}

	/// A triage action (a key, a menu item, the palette) on [`Self::target`]: made here at once, then by the
	/// engine, which stores and sends it; the toast says what was done, with Undo. Measured to the frame that shows
	/// it (`mail_action`).
	pub fn triage(&mut self, intent: Intent, window: &mut Window, cx: &mut Context<Self>) {
		let started = Instant::now();
		if self.asking.is_some() || self.status.read_only {
			return;
		}
		self.read_target();
		let Some(row) = self.target().map(|(_, row)| row.clone()) else { return };
		let Some(planned) = triage::plan(&intent, &row) else { return };
		if let Some(confirm) = planned.confirm.clone() {
			let messages = self.asked_messages(row.key, &planned.action);
			self.asking = Some(Asking { key: row.key, messages, intent, planned, confirm });
			window.focus(&self.confirm_focus, cx);
			cx.notify();
			return;
		}
		self.act(&intent, planned, None, started, window, cx);
	}

	/// The ids of the messages `action` would touch in the conversation `key`, as the cache holds them now.
	fn asked_messages(&self, key: i64, action: &MailAction) -> Vec<String> {
		let Some(store) = self.store.as_ref() else { return Vec::new() };
		let messages = store.conversation_messages(&[key], action.whole_thread()).unwrap_or_default();
		let mut ids: Vec<String> = messages.into_iter().map(|message| message.id).collect();
		ids.sort();
		ids
	}

	/// The answer to the question asked before an action: `yes` makes it, on the conversation it was asked for.
	pub fn answer(&mut self, yes: bool, window: &mut Window, cx: &mut Context<Self>) {
		let started = Instant::now();
		let Some(asking) = self.asking.take() else { return };
		window.focus(&self.focus, cx);
		cx.notify();
		let Some(row) = self.target().map(|(_, row)| row.clone()).filter(|row| yes && row.key == asking.key) else {
			return;
		};
		if self.asked_messages(row.key, &asking.planned.action) != asking.messages {
			// The conversation changed while the question was open: asked again, about what it holds now.
			self.triage(asking.intent, window, cx);
			return;
		}
		self.act(&asking.intent, asking.planned, Some(asking.messages), started, window, cx);
	}

	/// A triage action chosen for one conversation (Move to…'s list was made for it): made only while that one is
	/// still the conversation acted on, never on another chosen meanwhile.
	pub fn triage_for(
		&mut self,
		chosen_for: &ConversationRow,
		intent: Intent,
		window: &mut Window,
		cx: &mut Context<Self>,
	) {
		if self.target().is_some_and(|(_, row)| triage::same_conversation(row, chosen_for)) {
			self.triage(intent, window, cx);
		} else {
			self.say("Nothing moved: another conversation is chosen now", None, cx);
		}
	}

	/// What the toast says now.
	pub fn toast_text(&self) -> Option<String> {
		self.toast.as_ref().map(|toast| toast.text.to_string())
	}

	/// A question waits for its answer.
	pub fn is_asking(&self) -> bool {
		self.asking.is_some()
	}

	/// Makes a planned action on [`Self::target`]; `confirmed`, the messages a question was answered about, limits it
	/// to them.
	fn act(
		&mut self,
		intent: &Intent,
		planned: Planned,
		confirmed: Option<Vec<String>>,
		started: Instant,
		window: &mut Window,
		cx: &mut Context<Self>,
	) {
		let Some((index, row)) = self.target().map(|(index, row)| (index, row.clone())) else { return };
		let Planned { action, done: text, .. } = planned;
		self.actions += 1;
		let token = format!("mail-{}", self.actions);
		// A search lists every folder: only what is gone for good leaves it.
		let leaves = match self.search.active {
			true => triage::leaves_search(self.search_folder().as_deref(), &action),
			false => triage::leaves(&self.scope.list, &action),
		};
		// Sent first: with no engine to take it, nothing changes here either.
		let sent = self.send(SyncCommand::Mail {
			conversations: vec![row.key],
			action: action.clone(),
			token: Some(token.clone()),
			confirmed,
		});
		if !sent {
			self.say_restarting(cx);
			return;
		}
		let open = self.reader.as_ref().is_some_and(|reader| reader.key == row.key);
		if leaves {
			self.list.remove(index);
			// The next older conversation, else the newer one (the web's auto-advance).
			let next = (!self.list.is_empty()).then(|| index.min(self.list.len() - 1));
			match (open, next) {
				(true, Some(next)) => self.open(next, window, cx),
				(true, None) => self.close_reader(cx),
				(false, next) => self.list.selected = next,
			}
			if let Some(next) = next {
				self.list.scroll.scroll_to_item(next, ScrollStrategy::Nearest);
			}
		} else {
			self.list.update_row(index, |row| {
				triage::shown(&action, row);
			});
		}
		let what = intent.name();
		self.done.push(Done {
			token: token.clone(),
			text: text.clone(),
			action,
			before: row,
			index: Some(index),
			leaves,
			applied: false,
		});
		if self.done.len() > UNDO_DEPTH {
			self.done.remove(0);
		}
		self.say(&text, Some(token), cx);
		let kind = cx.global::<AppState>().launch_kind.clone();
		self.frame_metrics.push((Metric::MailAction, started, format!("kind={kind};action={what};leaves={leaves}")));
		cx.notify();
	}

	/// Where Move to… offers to move [`Self::target`].
	pub fn move_choices(&self) -> Vec<(Intent, String)> {
		self.target().map(|(_, row)| triage::move_choices(row, &self.own_folders)).unwrap_or_default()
	}

	/// ⌘Z: takes back the newest triage action.
	pub fn undo(&mut self, _: &mut Window, cx: &mut Context<Self>) {
		if let Some(token) = self.done.last().map(|done| done.token.clone()) {
			self.take_back(&token, cx);
		}
	}

	/// Takes an action back: its row shows as it was at once, and the engine undoes it as far as it still can (a
	/// change made on the server since stays, and the toast says so).
	fn take_back(&mut self, token: &str, cx: &mut Context<Self>) {
		let started = Instant::now();
		let Some(position) = self.done.iter().position(|done| done.token == token) else { return };
		// Sent first: with no engine to take it, the action stays as it is, and can still be undone.
		if !self.send(SyncCommand::Undo(token.to_string())) {
			self.say_restarting(cx);
			return;
		}
		let done = self.done.remove(position);
		match self.list.index_of(done.before.key) {
			// Only the same conversation (its key may have been given to another since): anything else is left to
			// the engine's change.
			Some(index) => {
				let same = self.list.row(index).is_some_and(|row| {
					row.mailbox_key == done.before.mailbox_key && row.thread_id == done.before.thread_id
				});
				if same {
					self.list.update_row(index, |row| *row = done.before.clone());
				}
			}
			// Put back at once where it was listed; anywhere else the engine's change lists it, if it belongs.
			None if done.leaves && !self.search.active && triage::lists(&self.scope, &done.before) => {
				self.list.insert(done.index.unwrap_or(0), done.before.clone());
			}
			None => {}
		}
		self.say(&format!("Undone: {}", done.text.to_lowercase()), None, cx);
		let kind = cx.global::<AppState>().launch_kind.clone();
		self.frame_metrics.push((Metric::MailAction, started, format!("kind={kind};action=undo")));
		cx.notify();
	}

	/// Leaves out the rows that actions not yet in the store took out.
	fn without_held(&self, keys: &mut Vec<i64>) {
		let held: HashSet<i64> =
			self.done.iter().filter(|done| done.leaves && !done.applied).map(|done| done.before.key).collect();
		if !held.is_empty() {
			keys.retain(|key| !held.contains(key));
		}
	}

	/// Rows read from the store before an action was made there show what it gives them.
	fn show_held(&mut self) {
		for done in self.done.iter().filter(|done| !done.leaves && !done.applied) {
			if let Some(index) = self.list.index_of(done.before.key)
				&& let Some(row) = self.list.row(index)
			{
				let mut shown = row.clone();
				if triage::shown(&done.action, &mut shown) {
					self.list.update_row(index, |row| *row = shown);
				}
			}
		}
	}

	/// Tells the person something at the bottom, as a toast without Undo.
	pub fn tell(&mut self, text: &str, cx: &mut Context<Self>) {
		self.say(text, None, cx);
	}

	/// Shows a toast, replacing the one before.
	fn say(&mut self, text: &str, undo: Option<String>, cx: &mut Context<Self>) {
		let hide = cx.spawn(async move |this, cx| {
			cx.background_executor().timer(TOAST_FOR).await;
			this.update(cx, |view, cx| {
				view.toast = None;
				cx.notify();
			})
			.ok();
		});
		self.toast = Some(Toast { text: SharedString::from(text.to_string()), undo, _hide: hide });
		cx.notify();
	}

	/// What was just done, at the bottom, with Undo.
	fn toast(&self, theme: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
		let toast = self.toast.as_ref()?;
		let action = toast.undo.clone().map(|token| {
			kit::toast_action(theme, "mail-toast-undo", "Undo").on_click(cx.listener(move |mail, _, _, cx| {
				mail.toast = None;
				mail.take_back(&token, cx);
			}))
		});
		Some(kit::toast(theme, "mail-toast", toast.text.clone(), action).into_any_element())
	}

	/// The question before an action that cannot be taken back, over a scrim (the web's confirmation, in its words).
	fn question(&self, theme: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
		let confirm = &self.asking.as_ref()?.confirm;
		let p = &theme.palette;
		let sheet = kit::sheet(theme, Depth::Float)
			.id("mail-confirm")
			.key_context(CONFIRM_CONTEXT)
			.track_focus(&self.confirm_focus)
			.role(Role::AlertDialog)
			.aria_label(SharedString::from(confirm.title.clone()))
			.w(px(360.))
			.p(px(18.))
			.flex()
			.flex_col()
			.gap(px(10.))
			.text_color(p.ink)
			.child(
				div().text_size(px(15.)).font_weight(FontWeight::BOLD).child(SharedString::from(confirm.title.clone())),
			)
			.child(div().text_size(px(13.)).text_color(p.ink_2).child(SharedString::from(confirm.text.clone())))
			.child(
				div()
					.flex()
					.justify_end()
					.gap(px(8.))
					.child(
						kit::glass_button(theme, "mail-confirm-cancel", "Cancel", ButtonKind::Plain)
							.on_click(cx.listener(|mail, _, window, cx| mail.answer(false, window, cx))),
					)
					.child(
						kit::glass_button(
							theme,
							"mail-confirm-yes",
							SharedString::from(confirm.label.clone()),
							ButtonKind::Primary,
						)
						.on_click(cx.listener(|mail, _, window, cx| mail.answer(true, window, cx))),
					),
			);
		Some(
			div()
				.id("mail-scrim")
				.absolute()
				.inset_0()
				.flex()
				.justify_center()
				.items_center()
				.bg(p.scrim)
				.occlude()
				.child(sheet)
				.into_any_element(),
		)
	}

	// MARK: Drawing

	fn rows(&mut self, range: Range<usize>, window: &mut Window, cx: &mut Context<Self>) -> Vec<AnyElement> {
		if let Some(store) = self.store.as_ref() {
			self.list.ensure(store, range.start, range.end);
			self.show_held();
		}
		let theme = theme(window, cx);
		let density = density(cx);
		let show_mailbox = self.scope.mailbox_key.is_none() && self.mailboxes.len() > 1;
		let mut drew = false;
		let mut items = Vec::with_capacity(range.len());
		for index in range {
			let selected = self.list.selected == Some(index);
			let (element, label) = match self.list.list_row(index) {
				Some(row) => {
					drew = true;
					let mailbox = self.mailboxes.iter().find(|mailbox| mailbox.key == row.row.mailbox_key);
					(row_element(&theme, row, mailbox.filter(|_| show_mailbox), selected, density), row.label.clone())
				}
				None => (div().h(px(row_geometry(density).0)), SharedString::default()),
			};
			items.push(
				element
					.id(("row", index))
					.role(Role::ListItem)
					.aria_position_in_set(index + 1)
					.aria_size_of_set(self.list.len())
					.aria_selected(selected)
					.aria_label(label)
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
			return Some(match status.waiting {
				0 => format!("Offline: {problem}"),
				1 => format!("Offline: {problem}. 1 change waits"),
				waiting => format!("Offline: {problem}. {waiting} changes wait"),
			});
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
		if status.read_only {
			return Some("This sign-in can only read mail".into());
		}
		None
	}

	fn list_sheet(&self, theme: &Theme, cx: &mut Context<Self>) -> impl IntoElement {
		let p = &theme.palette;
		let unread = match &self.scope.list {
			_ if self.search.active => 0,
			ListKind::Folder(folder) => self.counts.unread(self.scope.mailbox_key, *folder),
			_ => 0,
		};
		let waits = self.search_waits();
		let found = self.search.active.then(|| match self.list.len() {
			_ if waits => "Type one more letter".to_string(),
			0 => "No matches".to_string(),
			1 => "1 conversation".to_string(),
			count => format!("{count} conversations"),
		});
		let header = div()
			.px(px(18.))
			.pt(px(12.))
			.pb(px(8.))
			.flex()
			.flex_col()
			.gap(px(6.))
			.child(div().id("search").child(self.search.field.clone()))
			.child(
				div()
					.flex()
					.items_center()
					.gap(px(8.))
					.child(
						div()
							.id("list-title")
							.role(Role::Heading)
							.aria_level(1)
							.aria_label(SharedString::from(match unread {
								0 => self.title(),
								unread => format!("{}, {unread} unread", self.title()),
							}))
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
					})
					.when_some(found, |row, found| {
						row.child(
							div()
								.id("search-count")
								.role(Role::Status)
								.aria_label(SharedString::from(found.clone()))
								.text_size(px(12.))
								.text_color(p.ink_2)
								.child(SharedString::from(found)),
						)
					}),
			)
			.when_some(self.status_text(), |header, text| {
				header.child(
					div()
						.id("sync-status")
						.role(Role::Status)
						.aria_label(SharedString::from(text.clone()))
						.text_size(px(12.))
						.text_color(p.ink_2)
						.truncate()
						.child(SharedString::from(text)),
				)
			});
		let body: AnyElement = if self.list.is_empty() {
			let (title, text) = if self.search.active {
				("No matches", "Nothing here matches. The server is asked too once you stop typing.")
			} else if self.store.is_none() || self.status.first_sync && self.status.syncing {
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
			.when(waits, |list| list.opacity(0.5))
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
					.id("reader-subject")
					.role(Role::Heading)
					.aria_level(2)
					.aria_label(SharedString::from(reader.subject.clone()))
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
		let sheet = sheet
			.child(toolbar)
			.children(sender_notice(theme, reader))
			.children(crate::mail_attachments::strip(theme, &reader.attachments, cx));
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
				let folded = !open;
				// Folded or not is said by the expanded state alone; the newest message's head is a heading under the
				// subject (level 2).
				let spoken = format!("{}, {}", message.from_name, message.date);
				let head = div()
					.id(("message-head", key as u64))
					.role(if index == last { Role::Heading } else { Role::Button })
					.aria_label(SharedString::from(spoken))
					.when(index == last, |head| head.aria_level(3))
					.when(index != last, |head| head.aria_expanded(!folded))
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
					// The open message says it in the notice above; an earlier one carries the web's badge.
					.when(
						index != last && reader.messages.get(index).is_some_and(|m| m.sender_warning.is_some()),
						|head| head.child(unverified_badge(theme, key)),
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

/// What Kite could not verify about the open (last) message's sender (`kite:authWarning`): the web's notice, red for a
/// failed domain check or a copied contact name, amber otherwise, with the reasons in the web's words.
fn sender_notice(theme: &Theme, reader: &Reader) -> Option<impl IntoElement> {
	let warning = reader.messages.last()?.sender_warning.as_ref()?;
	let tone = if warning.danger() { kit::NoticeTone::Danger } else { kit::NoticeTone::Caution };
	let notice = kit::notice(theme, "sender-warning", tone, sender_warning::TERM, warning.reasons(), warning.spoken());
	Some(div().px(px(20.)).pb(px(10.)).child(notice))
}

/// The web's "Unverified sender" badge on an earlier message of the conversation, its longer words spoken.
fn unverified_badge(theme: &Theme, key: i64) -> impl IntoElement {
	let p = &theme.palette;
	div()
		.id(("unverified-sender", key as u64))
		.role(Role::Image)
		.aria_label(sender_warning::BADGE_LABEL)
		.flex_none()
		.px(px(6.))
		.rounded(px(theme.metrics.r_swatch))
		.bg(p.caution_wash)
		.text_color(p.caution)
		.text_size(px(11.))
		.font_weight(FontWeight::SEMIBOLD)
		.child(sender_warning::BADGE)
}

fn build_reader(key: i64, messages: Vec<MessageDetail>, signature: u64) -> Reader {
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
		images_revision: 0,
		remote_images,
		loading_images: false,
		remote_loaded: false,
		images_failed: 0,
		unfolded: HashSet::new(),
		signature,
		attachments: Vec::new(),
	}
}

fn label_color(color: i64) -> Color {
	let colors = kite_glass::tokens::LABEL_COLORS;
	colors[color.rem_euclid(colors.len() as i64) as usize].1
}

fn row_element(
	theme: &Theme,
	list_row: &ListRow,
	mailbox: Option<&MailboxInfo>,
	selected: bool,
	density: Density,
) -> gpui::Div {
	let p = &theme.palette;
	let (height, padding) = row_geometry(density);
	let row = &list_row.row;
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
		div().flex_1().min_w_0().truncate().font_weight(weight).text_color(p.ink).child(list_row.sender.clone()),
	);
	if let Some(count) = &list_row.count {
		top = top.child(div().flex_none().text_size(px(11.)).text_color(p.ink_2).child(count.clone()));
	}
	top = top.child(div().flex_none().text_size(px(12.)).text_color(p.ink_2).child(list_row.date.clone()));
	div()
		.h(px(height))
		.flex()
		.gap(px(8.))
		.px(px(10.))
		.py(px(padding))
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
						.child(list_row.subject.clone()),
				)
				.when(density.shows_preview(), |lines| {
					lines.child(div().truncate().text_size(px(12.)).text_color(p.ink_2).child(list_row.snippet.clone()))
				})
				.when(density == Density::Comfortable, |lines| lines.gap(px(2.))),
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

impl MailView {
	/// What the registry's enabled checks read ([`state`]): published at every change of the view and every frame.
	fn publish_state(&self, cx: &mut Context<Self>) {
		let state = MailState {
			rows: self.list.len(),
			reader_open: self.reader.is_some(),
			remote_images: self.reader.as_ref().is_some_and(|reader| reader.remote_images && !reader.loading_images),
			searching: self.search.active,
			can: self
				.target()
				.map(|(_, row)| triage::allowed(row, &self.own_folders, !self.status.read_only))
				.unwrap_or_default(),
			can_undo: !self.done.is_empty(),
			confirming: self.asking.is_some(),
		};
		let id = cx.entity_id();
		if let Some(active) = cx.try_global::<ActiveMail>()
			&& active.view.as_ref().is_some_and(|view| view.entity_id() == id)
			&& active.state != state
		{
			cx.global_mut::<ActiveMail>().state = state;
		}
	}
}

impl Render for MailView {
	fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
		let theme = theme(window, cx);
		// A conversation that became HTML after it opened (its body arrived) gets the web view now.
		#[cfg(target_os = "macos")]
		if self.web.is_none() && self.reader.as_ref().is_some_and(|reader| reader.html) {
			self.prepare_web(window, cx);
			self.show_reader_document();
		}
		self.publish_state(cx);
		let measured = std::mem::take(&mut self.frame_metrics);
		let log = self.log.clone();
		let toast = self.toast(&theme, cx);
		let question = self.question(&theme, cx);
		div()
			.id("mail")
			.key_context(CONTEXT)
			.track_focus(&self.focus)
			.size_full()
			.flex()
			.gap(px(theme.metrics.gap))
			.child(self.list_sheet(&theme, cx))
			.child(self.reader_sheet(&theme, cx))
			.children(toast)
			.children(question)
			// Painted last: the measurements waiting for this frame end as it is drawn.
			.when(!measured.is_empty(), |mail| {
				mail.child(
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
