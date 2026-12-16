//! The composer (PLAN.md 1.2, 3.1 and phase 4): a window of its own per message being written, with GPUI fields for
//! To, Cc, Bcc and the subject and the body in a WKWebView editor (`kite_mac::editor`), so typing gets the Mac's
//! input methods, spelling and dictation.
//!
//! - **Never losing text.** Every change goes to the draft's row in `drafts.sqlite` (`kite_core::compose::store`)
//!   on a writer task of its own, off the UI thread, a moment after it is made (the editor hands its body over 200 ms
//!   after the last key, and at once before the window closes). A composer still open when the app quit or crashed
//!   is opened again at the next start ([`reopen`]).
//! - **Saving on Kite** is the sync task's (`kite_core::compose::sync`): each local write tells it, and it saves the
//!   draft to the mailbox's Drafts a few seconds after the last change, and at once when the window closes. What it
//!   reports (saved, refused, a reply all's Cc filled in) comes back as notices the shell hands to the composer of
//!   that draft ([`notice`]). The writers tell the task through one line per account, which the next engine takes
//!   over when the sync starts again, so a composer open across a restart keeps being saved.
//! - **What the footer says** follows the writer's answers: "Saved on this Mac" once the row holds the change, and
//!   a write, close or delete that failed keeps the window open and says why.
//! - **Replies and forwards** start from the open conversation's last message, with the web's subject, recipients
//!   and quote (`kite_core::compose::reply`).
//!
//! Sending, the From choice, attachments and bounced addresses come with phase 4b.

use std::path::PathBuf;
use std::rc::Rc;
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use futures::StreamExt as _;
use futures::channel::mpsc;
use gpui::{
	App, AppContext as _, Bounds, Context, Entity, FocusHandle, Focusable, FontWeight, InteractiveElement as _,
	IntoElement, KeyBinding, ParentElement as _, Render, Role, SharedString, StatefulInteractiveElement as _,
	Styled as _, Subscription, TitlebarOptions, WeakEntity, Window, WindowBounds, WindowOptions, actions, canvas, div,
	point, prelude::FluentBuilder as _, px, size,
};
use kite_core::compose::editor::{EditorMessage, Format};
use kite_core::compose::store::DraftStore;
use kite_core::compose::{self, Draft, Fields, Kind, reply};
use kite_core::sync::SyncCommand;
use kite_core::timing::{Metric, TimingLog};
use kite_glass::kit::{self, ButtonKind};

use crate::shell::{AppState, theme};
use crate::text_field::{TextField, TextFieldEvent};

/// The key context of a composer window.
pub const CONTEXT: &str = "Composer";

actions!(composer, [CloseComposer]);

/// Binds the composer's own keys: ⌘W closes it once the editor has handed its last change over.
pub fn bind_keys(cx: &mut App) {
	cx.bind_keys([KeyBinding::new("cmd-w", CloseComposer, Some(CONTEXT))]);
}

/// What composers of the running account work with, set by the shell while an account runs.
#[derive(Clone)]
pub struct ComposeHost {
	/// The account's cache (read-only here): the message a reply answers, the mailboxes.
	pub database: PathBuf,
	/// The account's drafts (`drafts.sqlite`).
	pub drafts: PathBuf,
	/// The engine's commands (before it runs, the cache's channel to it).
	pub commands: Sender<SyncCommand>,
}

/// Where the writers of an account's composers tell the sync task. One line for as long as the account is open: the
/// engine started again (or after the cache) gives it its sender, and what could not be sent meanwhile (the engine
/// had stopped) is held and sent on that one.
#[derive(Clone)]
struct Line(Arc<Mutex<LineState>>);

struct LineState {
	sender: Sender<SyncCommand>,
	held: Vec<SyncCommand>,
}

impl Line {
	fn new(sender: Sender<SyncCommand>) -> Line {
		Line(Arc::new(Mutex::new(LineState { sender, held: Vec::new() })))
	}

	fn send(&self, command: SyncCommand) {
		let mut line = self.0.lock().unwrap_or_else(PoisonError::into_inner);
		if let Err(unsent) = line.sender.send(command) {
			line.held.push(unsent.0);
		}
	}

	fn rebind(&self, sender: Sender<SyncCommand>) {
		let mut line = self.0.lock().unwrap_or_else(PoisonError::into_inner);
		line.sender = sender;
		for command in std::mem::take(&mut line.held) {
			if let Err(unsent) = line.sender.send(command) {
				line.held.push(unsent.0);
			}
		}
	}
}

/// The running account's host and its open composers.
#[derive(Default)]
pub struct Composers {
	host: Option<ComposeHost>,
	line: Option<Line>,
	open: Vec<WeakEntity<Composer>>,
}

impl gpui::Global for Composers {}

/// Sets (or, with None, clears) the account composers write for. The same account again (its engine started after
/// the cache, or again after it stopped) keeps its composers and gives their line the new engine. Clearing, or
/// another account, closes the open composers: their drafts stay in the account's folder (or go with it when the
/// account is signed out).
pub fn set_host(host: Option<ComposeHost>, cx: &mut App) {
	let current =
		cx.try_global::<Composers>().and_then(|composers| composers.host.as_ref().map(|host| host.drafts.clone()));
	let same = matches!((&host, &current), (Some(host), Some(drafts)) if host.drafts == *drafts);
	let closing = if same { Vec::new() } else { open_composers(cx) };
	let composers = cx.default_global::<Composers>();
	composers.line = match (&host, composers.line.take()) {
		(Some(host), Some(line)) if same => {
			line.rebind(host.commands.clone());
			Some(line)
		}
		(Some(host), _) => Some(Line::new(host.commands.clone())),
		(None, _) => None,
	};
	composers.host = host;
	for composer in closing {
		let window = composer.update(cx, |composer, _| {
			composer.closing = Closing::Done;
			composer.window.take()
		});
		if let Some(window) = window {
			window.update(cx, |_, window, _| window.remove_window()).ok();
		}
	}
}

/// The account's sign-in ended: each composer hands its last change to the writer (the editor asked at once, at most
/// [`FLUSH_WAIT`]) and its window goes, its draft still marked shown, so it comes back with the account. Signing out
/// does not wait for this: the account's drafts go with it.
pub fn put_away(cx: &mut App) {
	let composers = open_composers(cx);
	if cx.has_global::<Composers>() {
		cx.global_mut::<Composers>().open.clear();
	}
	for composer in composers {
		composer.update(cx, |composer, cx| composer.put_away(cx));
	}
}

pub fn host(cx: &App) -> Option<ComposeHost> {
	cx.try_global::<Composers>()?.host.clone()
}

fn line(cx: &App) -> Option<Line> {
	cx.try_global::<Composers>()?.line.clone()
}

/// A notice of the sync task's compose work: for the composer of the draft it names, if one is open.
pub fn notice(notice: &serde_json::Value, cx: &mut App) {
	let Some(id) = notice.get("draft").and_then(serde_json::Value::as_str) else { return };
	for composer in open_composers(cx) {
		if composer.read(cx).draft_id() == id {
			composer.update(cx, |composer, cx| composer.on_notice(notice, cx));
		}
	}
}

/// The composers on screen, oldest first: a composer whose window was removed is not, even while something still
/// holds it.
pub fn open_composers(cx: &App) -> Vec<Entity<Composer>> {
	cx.try_global::<Composers>()
		.map(|composers| {
			composers
				.open
				.iter()
				.filter_map(WeakEntity::upgrade)
				.filter(|composer| composer.read(cx).window.is_some())
				.collect()
		})
		.unwrap_or_default()
}

/// What a composer starts from.
pub enum Start {
	/// A new message from the mailbox the mail view shows (else the first).
	New { mailbox_key: Option<i64> },
	/// A reply, reply all or forward of a message in the cache.
	Answer { kind: Kind, message_id: String },
	/// A draft kept on this Mac (one that was open when the app quit).
	Kept(Box<Draft>),
}

/// Opens a composer for `start`. Reading the cache and laying out the window stay within the composer's open budget
/// (PLAN.md 4.1: 100 ms to a window ready to type in); writing the draft is the writer task's.
pub fn open(start: Start, cx: &mut App) {
	let started = Instant::now();
	let (Some(host), Some(line)) = (host(cx), line(cx)) else { return };
	let kept = matches!(start, Start::Kept(_));
	let draft = match prepare(&host, start) {
		Ok(Some(draft)) => draft,
		Ok(None) => return,
		Err(error) => {
			eprintln!("[kite] the composer could not start: {error}");
			return;
		}
	};
	let bounds = Bounds::centered(None, size(px(680.), px(560.)), cx);
	let title = window_title(&draft.subject);
	let opened = cx.open_window(
		WindowOptions {
			window_bounds: Some(WindowBounds::Windowed(bounds)),
			titlebar: Some(TitlebarOptions {
				title: Some(title.into()),
				appears_transparent: true,
				traffic_light_position: Some(point(px(14.), px(14.))),
			}),
			..Default::default()
		},
		|window, cx| cx.new(|cx| Composer::new(&host, line, draft, kept, started, window, cx)),
	);
	match opened {
		Ok(handle) => {
			if let Ok(composer) = handle.entity(cx) {
				let open = &mut cx.default_global::<Composers>().open;
				open.retain(|composer| composer.upgrade().is_some());
				open.push(composer.downgrade());
			}
		}
		Err(error) => eprintln!("[kite] the composer window could not open: {error:#}"),
	}
}

/// Opens every composer that was open when the app last stopped (and is not open now).
pub fn reopen(cx: &mut App) {
	let Some(path) = host(cx).map(|host| host.drafts) else { return };
	let shown = |cx: &App| -> Vec<String> {
		open_composers(cx).iter().map(|composer| composer.read(cx).draft_id().to_string()).collect()
	};
	// A draft on screen when the read starts is that window's, even if it is closed or deleted before the read is
	// back: the read's copy of it is old by then.
	let shown_before = shown(cx);
	cx.spawn(async move |cx| {
		let read_from = path.clone();
		let kept = cx
			.background_executor()
			.spawn(async move { DraftStore::open(&read_from).and_then(|store| store.open_drafts()) })
			.await;
		match kept {
			Ok(drafts) => {
				cx.update(|cx| {
					// Another account started meanwhile: its composers write elsewhere, so these stay for when this
					// one is back.
					if host(cx).is_none_or(|host| host.drafts != path) {
						return;
					}
					// A draft already on screen (the engine started again under it) keeps its window.
					let mut shown = shown(cx);
					shown.extend(shown_before);
					for draft in drafts.into_iter().filter(|draft| !shown.contains(&draft.id)) {
						open(Start::Kept(Box::new(draft)), cx);
					}
				});
			}
			Err(error) => eprintln!("[kite] the drafts kept on this Mac could not be read: {error}"),
		}
	})
	.detach();
}

/// Builds the draft a composer starts with. None: there is nothing to answer (the message left the cache).
fn prepare(host: &ComposeHost, start: Start) -> Result<Option<Draft>, String> {
	let now_ms = kite_core::dates::now() * 1000;
	if let Start::Kept(draft) = start {
		return Ok(Some(*draft));
	}
	let cache = kite_core::store::Store::open(&host.database, true).map_err(|error| error.to_string())?;
	match start {
		Start::New { mailbox_key } => {
			let mailboxes = cache.mailboxes().map_err(|error| error.to_string())?;
			let mailbox = mailboxes
				.iter()
				.find(|mailbox| Some(mailbox.key) == mailbox_key)
				.or_else(|| mailboxes.first())
				.ok_or("there is no mailbox to write from")?;
			let from = compose::Address { name: mailbox.name.clone(), email: mailbox.address.clone() };
			Ok(Some(Draft::new(&mailbox.id, &from.display(), now_ms)))
		}
		Start::Answer { kind, message_id } => {
			let Some((parent, mailbox, address)) =
				reply::load_parent(&cache.conn, &message_id).map_err(|error| error.to_string())?
			else {
				return Ok(None);
			};
			if parent.pending {
				// Its quote would be empty: the command waits for the body (`commands::answered`).
				return Err("the message's body is not downloaded yet".into());
			}
			let own = reply::own_addresses(&cache.conn).map_err(|error| error.to_string())?;
			Ok(Some(reply::start(kind, &parent, &own, &mailbox, &address, now_ms)))
		}
		Start::Kept(_) => unreachable!("answered above"),
	}
}

fn window_title(subject: &str) -> String {
	if subject.trim().is_empty() { "New Message".into() } else { subject.trim().to_string() }
}

/// What the writer task does with the draft's row, in order.
enum Write {
	/// The composer opened: the draft's row (a new draft, or one kept here: then only marked open).
	Open(Box<Draft>, bool),
	/// The fields as they are now.
	Fields(Fields),
	/// The window closes.
	Close,
	/// Delete the draft, here and on Kite.
	Discard,
}

/// What the writer did, told back to its composer in order.
#[derive(Debug)]
enum Written {
	/// The change is in the draft's row, which has this revision now.
	Fields(i64),
	/// The change could not be written: it goes with the next one, and is tried again before the window closes.
	Failed(String),
	/// The last change is in the row and the window may close (else why not: it stays open).
	Closed(Result<(), String>),
	/// Deleted here (else why not: the window stays open).
	Discarded(Result<(), String>),
}

/// The draft's writer: one row, written in order off the UI thread, each write answered. Each change written tells
/// the sync task; a close or a delete asks it to act at once. Ends when the composer is gone and everything it asked
/// for is written; a writer that could not open the drafts ends at once, which closes its answers.
fn writer(
	path: PathBuf,
	line: Line,
	id: String,
	cx: &mut App,
) -> (mpsc::UnboundedSender<Write>, mpsc::UnboundedReceiver<Written>) {
	let (sender, mut writes) = mpsc::unbounded::<Write>();
	let (answers, answered) = mpsc::unbounded::<Written>();
	cx.background_executor()
		.spawn(async move {
			let store = match DraftStore::open(&path) {
				Ok(store) => store,
				Err(error) => {
					eprintln!("[kite] the drafts could not be opened: {error}");
					return;
				}
			};
			let mut row = Row { store, line, id, unopened: None, since: Fields::default(), unwritten: None };
			while let Some(write) = writes.next().await {
				if let Some(answer) = row.apply(write) {
					if let Written::Failed(error) | Written::Closed(Err(error)) | Written::Discarded(Err(error)) =
						&answer
					{
						eprintln!("[kite] the draft could not be written: {error}");
					}
					let _ = answers.unbounded_send(answer);
				}
			}
		})
		.detach();
	(sender, answered)
}

/// One composer's draft row, as its writer keeps it.
struct Row {
	store: DraftStore,
	line: Line,
	id: String,
	/// The row is not opened yet (its first write failed): it is, before the next change. With whether it was kept
	/// here (then it is only marked open).
	unopened: Option<(Box<Draft>, bool)>,
	/// The fields as the row last took them from this composer: only what changed since is written, so what the
	/// sync task filled in meanwhile (a reply all's Cc) is never written back over.
	since: Fields,
	/// A change that could not be written yet.
	unwritten: Option<Fields>,
}

impl Row {
	fn tell(&self, command: serde_json::Value) {
		self.line.send(SyncCommand::Domain { domain: compose::NAME, command });
	}

	fn apply(&mut self, write: Write) -> Option<Written> {
		let now_ms = kite_core::dates::now() * 1000;
		match write {
			Write::Open(draft, kept) => {
				self.since = draft.fields();
				match self.open_row(&draft, kept) {
					Ok(()) => {
						if draft.parent_id.is_some() && !draft.resolved {
							// A reply reads its parent's headers at once, before its Cc is changed by hand.
							self.tell(compose::sync::now(&self.id));
						}
						None
					}
					Err(error) => {
						self.unopened = Some((draft, kept));
						Some(Written::Failed(error.to_string()))
					}
				}
			}
			Write::Fields(fields) => Some(match self.write(fields, now_ms) {
				Ok(revision) => Written::Fields(revision),
				Err(error) => Written::Failed(error),
			}),
			Write::Close => {
				// What is still unwritten goes first, and a row never opened is opened before it is closed.
				let closed = match self.unwritten.take() {
					Some(fields) => self.write(fields, now_ms).map(|_| ()),
					None => self.reopen_row(),
				}
				.and_then(|()| self.store.close(&self.id, now_ms).map_err(|error| error.to_string()));
				if closed.is_ok() {
					self.tell(compose::sync::now(&self.id));
				}
				Some(Written::Closed(closed))
			}
			Write::Discard => Some(Written::Discarded(match self.store.discard(&self.id, now_ms) {
				Ok(waits) => {
					if waits {
						self.tell(compose::sync::now(&self.id));
					}
					Ok(())
				}
				Err(error) => Err(error.to_string()),
			})),
		}
	}

	/// Opens the row: a new draft is inserted (shown, as it starts), a draft kept here is marked shown. Each is one
	/// write, so a retry never inserts twice.
	fn open_row(&self, draft: &Draft, kept: bool) -> kite_core::compose::store::Result<()> {
		if kept { self.store.set_open(&self.id, true) } else { self.store.insert(draft, None) }
	}

	/// Opens the row now when its first try failed.
	fn reopen_row(&mut self) -> Result<(), String> {
		let Some((draft, kept)) = self.unopened.take() else { return Ok(()) };
		self.open_row(&draft, kept).map_err(|error| {
			self.unopened = Some((draft, kept));
			error.to_string()
		})
	}

	/// Writes what changed; answers the row's revision.
	fn write(&mut self, fields: Fields, now_ms: i64) -> Result<i64, String> {
		if let Err(error) = self.reopen_row() {
			self.unwritten = Some(fields);
			return Err(error);
		}
		match self.store.write_changes(&self.id, &self.since, &fields, now_ms) {
			Ok(Some(written)) => {
				if written.unsaved() {
					self.tell(compose::sync::changed(&self.id));
				}
				self.since = fields;
				self.unwritten = None;
				Ok(written.revision)
			}
			Ok(None) => Err("the draft is no longer on this Mac".into()),
			Err(error) => {
				self.unwritten = Some(fields);
				Err(error.to_string())
			}
		}
	}
}

/// Where closing is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Closing {
	Open,
	/// Waiting for the editor's last change (at most [`FLUSH_WAIT`]).
	Flushing,
	/// Waiting for the editor's last change before the window goes with the account ([`put_away`]); the draft stays
	/// shown.
	PuttingAway,
	/// Waiting for the writer to answer the close or the delete.
	Writing,
	Done,
}

/// How long closing waits for the editor's last change.
#[cfg_attr(not(target_os = "macos"), allow(dead_code, reason = "the editor exists only on macOS"))]
const FLUSH_WAIT: Duration = Duration::from_millis(300);

pub struct Composer {
	draft: Draft,
	focus: FocusHandle,
	window: Option<gpui::AnyWindowHandle>,
	to: Entity<TextField>,
	cc: Entity<TextField>,
	bcc: Entity<TextField>,
	subject: Entity<TextField>,
	/// The address field of a link being added, while it is.
	link: Option<Entity<TextField>>,
	show_copies: bool,
	writes: mpsc::UnboundedSender<Write>,
	/// Changes sent to the writer and not yet answered.
	writing: usize,
	/// The row's revision after the composer's last change written (None: none this session).
	written: Option<i64>,
	/// The newest revision Kite holds, as the sync task last said.
	saved: Option<i64>,
	/// Why Kite refused the draft (its last answer).
	refused: Option<String>,
	/// What went wrong on this Mac (a write, close or delete), said as it is.
	problem: Option<String>,
	/// The writer ended (the drafts could not be opened): nothing more is written.
	writer_gone: bool,
	closing: Closing,
	/// The number the last flush asked with: closing finishes on the editor's answer carrying it, never on a change
	/// it handed over before.
	#[cfg_attr(not(target_os = "macos"), allow(dead_code, reason = "the editor exists only on macOS"))]
	flush_token: u64,
	/// When the window was asked for, until the editor can be typed in (`composer_open`).
	opened_at: Option<Instant>,
	/// The editor has the draft and can be typed in.
	pub ready: bool,
	log: Rc<TimingLog>,
	#[cfg(target_os = "macos")]
	editor: Option<web::Web>,
	_subscriptions: Vec<Subscription>,
}

impl Composer {
	fn new(
		host: &ComposeHost,
		line: Line,
		draft: Draft,
		kept: bool,
		started: Instant,
		window: &mut Window,
		cx: &mut Context<Self>,
	) -> Composer {
		let (writes, mut answers) = writer(host.drafts.clone(), line, draft.id.clone(), cx);
		let _ = writes.unbounded_send(Write::Open(Box::new(draft.clone()), kept));
		cx.spawn(async move |this, cx| {
			while let Some(answer) = answers.next().await {
				if this.update(cx, |composer, cx| composer.on_written(answer, cx)).is_err() {
					return;
				}
			}
			this.update(cx, |composer, cx| composer.writer_ended(cx)).ok();
		})
		.detach();
		let field = |label: &str, placeholder: &str, value: &str, cx: &mut Context<Self>| {
			let (label, placeholder, value) = (label.to_string(), placeholder.to_string(), value.to_string());
			cx.new(move |cx| {
				let mut field = TextField::new(&label, &placeholder, cx);
				field.set_text(&value, cx);
				field
			})
		};
		let to = field("To", "Addresses, separated by commas", &draft.to, cx);
		let cc = field("Cc", "", &draft.cc, cx);
		let bcc = field("Bcc", "", &draft.bcc, cx);
		let subject = field("Subject", "Subject", &draft.subject, cx);
		let mut subscriptions = Vec::new();
		for each in [&to, &cc, &bcc, &subject] {
			subscriptions.push(cx.subscribe_in(each, window, |composer: &mut Composer, _, event, _, cx| {
				if *event == TextFieldEvent::Changed {
					composer.changed(cx);
				}
			}));
		}
		let this = cx.entity().downgrade();
		window.on_window_should_close(cx, move |_, cx| {
			this.update(cx, |composer, cx| composer.close(cx)).unwrap_or(true)
		});
		let show_copies = !draft.cc.is_empty() || !draft.bcc.is_empty();
		let saved = (draft.server_id.is_some() && !draft.unsaved()).then_some(draft.revision);
		let mut composer = Composer {
			focus: cx.focus_handle(),
			window: Some(window.window_handle()),
			to,
			cc,
			bcc,
			subject,
			link: None,
			show_copies,
			writes,
			writing: 0,
			written: None,
			saved,
			refused: None,
			problem: None,
			writer_gone: false,
			closing: Closing::Open,
			flush_token: 0,
			opened_at: Some(started),
			ready: false,
			log: cx.global::<AppState>().log.clone(),
			#[cfg(target_os = "macos")]
			editor: None,
			_subscriptions: subscriptions,
			draft,
		};
		composer.attach_editor(window, cx);
		// A new message starts at To, an answer in its body (where the caret is before the quote).
		if composer.draft.kind == Kind::New && composer.draft.to.is_empty() {
			let focus = composer.to.read(cx).focus_handle(cx);
			window.focus(&focus, cx);
		} else {
			composer.focus_body(window, cx);
		}
		composer
	}

	pub fn draft_id(&self) -> &str {
		&self.draft.id
	}

	/// The draft as the composer holds it.
	pub fn draft(&self) -> &Draft {
		&self.draft
	}

	pub fn window_handle(&self) -> Option<gpui::AnyWindowHandle> {
		self.window
	}

	/// Closes the window as ⌘W does: once the editor has handed its last change over.
	pub fn close_window(&mut self, cx: &mut Context<Self>) {
		if self.close(cx) {
			self.remove_window(cx);
		}
	}

	/// Deletes the draft and closes the window, as Delete Draft does.
	pub fn delete_draft(&mut self, cx: &mut Context<Self>) {
		self.discard(cx);
	}

	/// The body as the editor last handed it over.
	pub fn body_text(&self) -> &str {
		&self.draft.text
	}

	#[cfg(target_os = "macos")]
	fn attach_editor(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		match web::Web::new(&self.draft.html, window, cx) {
			Ok(editor) => self.editor = Some(editor),
			Err(error) => {
				eprintln!("[kite] the composer's editor could not be made: {error}");
				self.problem = Some("The message editor could not be made.".into());
			}
		}
	}

	#[cfg(not(target_os = "macos"))]
	fn attach_editor(&mut self, _: &mut Window, _: &mut Context<Self>) {}

	/// Puts the focus (and the caret) in the body.
	pub fn focus_body(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		#[cfg(target_os = "macos")]
		if let Some(editor) = &self.editor {
			window.focus(&editor.view.focus_handle(cx), cx);
			editor.evaluate(kite_core::compose::editor::FOCUS);
			return;
		}
		window.focus(&self.focus, cx);
	}

	/// Types `text` into the body as a keyboard would (the smoke run and the benchmark). False without an editor.
	pub fn type_into_body(&self, text: &str) -> bool {
		#[cfg(target_os = "macos")]
		if let Some(editor) = &self.editor {
			return editor.type_keys(text);
		}
		let _ = text;
		false
	}

	fn fields(&self, cx: &App) -> Fields {
		Fields {
			from: self.draft.from.clone(),
			to: self.to.read(cx).text().to_string(),
			cc: self.cc.read(cx).text().to_string(),
			bcc: self.bcc.read(cx).text().to_string(),
			subject: self.subject.read(cx).text().to_string(),
			html: self.draft.html.clone(),
			text: self.draft.text.clone(),
		}
	}

	/// A field changed: the writer writes it (in order) and tells the sync task.
	fn changed(&mut self, cx: &mut Context<Self>) {
		self.write_fields(None, cx);
	}

	/// Writes the fields as they are now, with the body the editor just handed over (`body`: HTML and text) when
	/// there is one, if anything differs from the draft as last written.
	fn write_fields(&mut self, body: Option<(String, String)>, cx: &mut Context<Self>) {
		let mut fields = self.fields(cx);
		if let Some((html, text)) = body {
			fields.html = html;
			fields.text = text;
		}
		self.send_fields(fields);
	}

	/// Hands `fields` to the writer if they differ from the draft as last written.
	fn send_fields(&mut self, fields: Fields) {
		if self.draft.apply(&fields) && !self.writer_gone && self.writes.unbounded_send(Write::Fields(fields)).is_ok() {
			// What the footer says waits for the writer's answer.
			self.writing += 1;
		}
	}

	/// The writer answered.
	fn on_written(&mut self, answer: Written, cx: &mut Context<Self>) {
		match answer {
			Written::Fields(revision) => {
				self.writing = self.writing.saturating_sub(1);
				self.written = Some(revision);
				self.refused = None;
				self.problem = None;
			}
			Written::Failed(error) => {
				self.writing = self.writing.saturating_sub(1);
				self.problem = Some(format!("Not saved on this Mac: {error}"));
			}
			Written::Closed(Ok(())) | Written::Discarded(Ok(())) => {
				self.closing = Closing::Done;
				self.remove_window(cx);
			}
			Written::Closed(Err(error)) => {
				// The window stays, with the text, and closing tries again.
				self.closing = Closing::Open;
				self.problem = Some(format!("Not saved on this Mac: {error}"));
			}
			Written::Discarded(Err(error)) => {
				self.closing = Closing::Open;
				self.problem = Some(format!("Not deleted: {error}"));
			}
		}
		cx.notify();
	}

	/// The writer is gone (the drafts could not be opened): said, and a close waiting for it closes.
	fn writer_ended(&mut self, cx: &mut Context<Self>) {
		self.writer_gone = true;
		match self.closing {
			Closing::Writing | Closing::PuttingAway => {
				self.closing = Closing::Done;
				self.remove_window(cx);
			}
			Closing::Done => {}
			Closing::Open | Closing::Flushing => {
				self.problem = Some("Not saved on this Mac: the drafts could not be opened.".into());
			}
		}
		cx.notify();
	}

	#[cfg_attr(not(target_os = "macos"), allow(dead_code, reason = "the editor exists only on macOS"))]
	fn on_editor(&mut self, message: EditorMessage, cx: &mut Context<Self>) {
		match message {
			EditorMessage::Ready { html, text } => {
				self.ready = true;
				// The editor gives the HTML back as it rebuilt it (from the web's allowlist). A draft still to be
				// saved (an answer's quote, say) is saved as the editor holds it; for one Kite holds as it is, the
				// rebuilt copy is no change of the person's.
				if self.draft.unsaved() {
					self.write_fields(Some((html, text)), cx);
				} else {
					self.draft.html = html;
					self.draft.text = text;
				}
				cx.notify();
			}
			EditorMessage::Input { html, text } => {
				// Compared with the draft as last written, so the new body is never taken for no change.
				self.write_fields(Some((html, text)), cx);
			}
			EditorMessage::Flushed { token, html, text } => {
				self.write_fields(Some((html, text)), cx);
				if token == self.flush_token {
					match self.closing {
						Closing::Flushing => self.finish_close(cx),
						Closing::PuttingAway => self.finish_put_away(cx),
						_ => {}
					}
				}
			}
			EditorMessage::Latency { handled, frame } => {
				let kind = cx.global::<AppState>().launch_kind.clone();
				let (value, to) = match frame {
					Some(frame) => (frame, "frame"),
					None => (handled, "change"),
				};
				self.log.record(
					Metric::ComposerKeystroke,
					value,
					&format!("kind={kind};to={to};handled_ms={handled:.2}"),
				);
			}
		}
	}

	fn on_notice(&mut self, notice: &serde_json::Value, cx: &mut Context<Self>) {
		if let Some(error) = notice.get("error").and_then(serde_json::Value::as_str) {
			self.refused = Some(error.to_string());
		} else if let Some(revision) = notice.get("saved").and_then(serde_json::Value::as_i64) {
			// The row as it was when the save started is on Kite; a change written since stays "Saved on this Mac"
			// until its own save (the sync task saves it next).
			self.refused = None;
			self.saved = Some(revision);
		} else if let Some(cc) = notice.get("cc").and_then(serde_json::Value::as_str) {
			// A reply all's Cc, read from the message answered: shown only while the field still has the Cc the
			// composer opened with (the row took it on the same condition). The row has it already.
			let opened = notice.get("opened").and_then(serde_json::Value::as_str).unwrap_or_default();
			if self.cc.read(cx).text() == opened && self.draft.cc == opened {
				let cc = cc.to_string();
				self.cc.update(cx, |field, cx| field.set_text(&cc, cx));
				self.show_copies = true;
				// Written through (the row has it already): the writer's baseline moves to it, so changing the Cc back
				// to the one it opened with is a change of the person's, and written.
				self.write_fields(None, cx);
			}
		} else if let Some(from) = notice.get("from").and_then(serde_json::Value::as_str) {
			// Kite refused the From a reply started with: the row took the mailbox's address while it still had that
			// From, and so does the composer (written through for the same reason as the Cc).
			let was = notice.get("was").and_then(serde_json::Value::as_str).unwrap_or_default();
			if self.draft.from == was {
				let mut fields = self.fields(cx);
				fields.from = from.to_string();
				self.send_fields(fields);
			}
		}
		cx.notify();
	}

	fn format(&mut self, format: Format, window: &mut Window, cx: &mut Context<Self>) {
		#[cfg(target_os = "macos")]
		if let Some(editor) = &self.editor {
			window.focus(&editor.view.focus_handle(cx), cx);
			editor.evaluate(&format.script());
		}
		#[cfg(not(target_os = "macos"))]
		let _ = (format, window, cx);
	}

	fn ask_link(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		let field = cx.new(|cx| TextField::new("Link address", "example.com", cx));
		let subscription =
			cx.subscribe_in(&field, window, |composer: &mut Composer, field, event, window, cx| match event {
				TextFieldEvent::Submit => {
					let typed = field.read(cx).text().to_string();
					if let Some(address) = kite_core::compose::editor::link_address(&typed) {
						composer.link = None;
						composer.format(Format::Link(address), window, cx);
					} else {
						// The field stays open to be corrected: the editor would refuse the link.
						composer.problem = Some("Type a web address (example.com) or an email address.".into());
					}
					cx.notify();
				}
				TextFieldEvent::Cancel => {
					composer.link = None;
					composer.focus_body(window, cx);
					cx.notify();
				}
				_ => {}
			});
		self._subscriptions.push(subscription);
		window.focus(&field.read(cx).focus_handle(cx), cx);
		self.link = Some(field);
		cx.notify();
	}

	/// Closes the window once the editor has handed its last change over (or after [`FLUSH_WAIT`]). Answers whether
	/// the window may close now.
	fn close(&mut self, cx: &mut Context<Self>) -> bool {
		match self.closing {
			Closing::Done => true,
			Closing::Flushing | Closing::PuttingAway | Closing::Writing => false,
			Closing::Open => {
				self.closing = Closing::Flushing;
				#[cfg(target_os = "macos")]
				if let Some(editor) = &self.editor
					&& self.ready
				{
					self.flush_token += 1;
					editor.evaluate(&kite_core::compose::editor::flush_script(self.flush_token));
					cx.spawn(async move |this, cx| {
						cx.background_executor().timer(FLUSH_WAIT).await;
						this.update(cx, |composer, cx| composer.finish_close(cx)).ok();
					})
					.detach();
					return false;
				}
				self.finish_close(cx);
				false
			}
		}
	}

	/// The editor's last change is in (or the wait is over): the writer closes the row, and the window closes once
	/// it answered.
	fn finish_close(&mut self, cx: &mut Context<Self>) {
		if self.closing != Closing::Flushing {
			return;
		}
		self.ask_writer(Write::Close, cx);
	}

	/// Deletes the draft (here, and on Kite once the sync task gets to it) and closes the window once the writer
	/// answered.
	fn discard(&mut self, cx: &mut Context<Self>) {
		if matches!(self.closing, Closing::Writing | Closing::PuttingAway | Closing::Done) {
			return;
		}
		self.ask_writer(Write::Discard, cx);
	}

	/// The account's sign-in ended ([`put_away`]): the editor's last change goes to the writer, then the window
	/// goes without closing the row.
	fn put_away(&mut self, cx: &mut Context<Self>) {
		if !matches!(self.closing, Closing::Open | Closing::Flushing) {
			return;
		}
		self.closing = Closing::PuttingAway;
		#[cfg(target_os = "macos")]
		if let Some(editor) = &self.editor
			&& self.ready
		{
			self.flush_token += 1;
			editor.evaluate(&kite_core::compose::editor::flush_script(self.flush_token));
			cx.spawn(async move |this, cx| {
				cx.background_executor().timer(FLUSH_WAIT).await;
				this.update(cx, |composer, cx| composer.finish_put_away(cx)).ok();
			})
			.detach();
			return;
		}
		self.finish_put_away(cx);
	}

	/// The last change is with the writer (which writes what it was given even once the window is gone).
	fn finish_put_away(&mut self, cx: &mut Context<Self>) {
		if self.closing != Closing::PuttingAway {
			return;
		}
		self.closing = Closing::Done;
		self.remove_window(cx);
	}

	/// A close or delete: the window waits for the writer's answer; with no writer to answer it closes now.
	fn ask_writer(&mut self, write: Write, cx: &mut Context<Self>) {
		if self.writer_gone || self.writes.unbounded_send(write).is_err() {
			self.closing = Closing::Done;
			self.remove_window(cx);
		} else {
			self.closing = Closing::Writing;
			cx.notify();
		}
	}

	fn remove_window(&mut self, cx: &mut Context<Self>) {
		if let Some(window) = self.window.take() {
			cx.defer(move |cx| {
				window.update(cx, |_, window, _| window.remove_window()).ok();
			});
		}
	}

	/// What the footer says, and whether it is a warning.
	fn status(&self) -> (String, bool) {
		if let Some(problem) = &self.problem {
			return (problem.clone(), true);
		}
		if let Some(reason) = &self.refused {
			return (format!("Not saved to Drafts: {reason}"), true);
		}
		let on_kite = self.saved.is_some_and(|saved| self.writing == 0 && self.written.is_none_or(|row| saved >= row));
		let text = if on_kite {
			"Saved to Drafts"
		} else if self.written.is_some() {
			"Saved on this Mac"
		} else {
			""
		};
		(text.into(), false)
	}
}

impl Focusable for Composer {
	fn focus_handle(&self, _: &App) -> FocusHandle {
		self.focus.clone()
	}
}

/// One header line: its label and its field.
fn header_line(theme: &kite_glass::Theme, label: &'static str, field: impl IntoElement) -> gpui::Div {
	div()
		.flex()
		.items_center()
		.gap(px(8.))
		.child(div().w(px(56.)).text_size(px(13.)).text_color(theme.palette.ink_2).child(label))
		.child(div().flex_1().min_w_0().child(field))
}

impl Render for Composer {
	fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
		let theme = theme(window, cx);
		let p = &theme.palette;
		let open_metric = if self.ready { self.opened_at.take() } else { None };
		let log = self.log.clone();
		let kind = cx.global::<AppState>().launch_kind.clone();
		let detail = format!("kind={kind};start={}", self.draft.kind.raw());
		window.set_window_title(&window_title(self.subject.read(cx).text()));
		let tool = |id: &'static str, label: &'static str, format: Format, cx: &mut Context<Self>| {
			kit::glass_button(&theme, id, label, ButtonKind::Plain)
				.px(px(10.))
				.on_click(cx.listener(move |composer, _, window, cx| composer.format(format.clone(), window, cx)))
		};
		let toolbar = div()
			.id("composer-format")
			.role(Role::Toolbar)
			.aria_label("Formatting")
			.flex()
			.items_center()
			.gap(px(4.))
			.child(tool("composer-bold", "Bold", Format::Bold, cx).font_weight(FontWeight::BOLD))
			.child(tool("composer-italic", "Italic", Format::Italic, cx).italic())
			.child(tool("composer-underline", "Underline", Format::Underline, cx).underline())
			.child(tool("composer-bullets", "Bullets", Format::Bullets, cx))
			.child(tool("composer-numbers", "Numbers", Format::Numbers, cx))
			.child(tool("composer-quote", "Quote", Format::Quote, cx))
			.child(
				kit::glass_button(&theme, "composer-link", "Link", ButtonKind::Plain)
					.px(px(10.))
					.on_click(cx.listener(|composer, _, window, cx| composer.ask_link(window, cx))),
			)
			.children(self.link.clone().map(|field| div().w(px(220.)).child(field)));
		let headers = div()
			.flex()
			.flex_col()
			.gap(px(6.))
			.child(header_line(&theme, "From", div().text_size(px(13.)).child(self.draft.from.clone())))
			.child(
				div()
					.flex()
					.items_center()
					.gap(px(6.))
					.child(div().flex_1().child(header_line(&theme, "To", self.to.clone())))
					.when(!self.show_copies, |line| {
						line.child(
							kit::glass_button(&theme, "composer-copies", "Cc, Bcc", ButtonKind::Plain)
								.px(px(10.))
								.on_click(cx.listener(|composer, _, window, cx| {
									composer.show_copies = true;
									window.focus(&composer.cc.read(cx).focus_handle(cx), cx);
									cx.notify();
								})),
						)
					}),
			)
			.when(self.show_copies, |headers| {
				headers.child(header_line(&theme, "Cc", self.cc.clone())).child(header_line(
					&theme,
					"Bcc",
					self.bcc.clone(),
				))
			})
			.child(header_line(&theme, "Subject", self.subject.clone()));
		#[cfg(target_os = "macos")]
		let body = match &self.editor {
			Some(editor) => {
				editor.view.set_background(theme.palette.glass_float, cx);
				div().flex_1().min_h_0().rounded(px(theme.metrics.r_ctl)).overflow_hidden().child(editor.view.clone())
			}
			None => div().flex_1(),
		};
		#[cfg(not(target_os = "macos"))]
		let body = div().flex_1().text_color(p.ink_2).child("The message body is written in the Mac app's editor.");
		let (status, warning) = self.status();
		let footer = div()
			.flex()
			.items_center()
			.gap(px(8.))
			.child(
				div()
					.id("composer-status")
					.role(Role::Status)
					.flex_1()
					.text_size(px(12.))
					.text_color(if warning { p.warn } else { p.ink_2 })
					.child(SharedString::from(status)),
			)
			.child(
				kit::glass_button(&theme, "composer-delete", "Delete Draft", ButtonKind::Plain)
					.on_click(cx.listener(|composer, _, _, cx| composer.discard(cx))),
			);
		div()
			.id("composer")
			.key_context(CONTEXT)
			.track_focus(&self.focus)
			.on_action(cx.listener(|composer, _: &CloseComposer, _, cx| composer.close_window(cx)))
			.size_full()
			.relative()
			.child(kit::sky(&theme))
			.child(
				div().absolute().inset_0().p(px(theme.metrics.gap)).pt(px(36.)).flex().child(
					kit::sheet(&theme, kite_glass::Depth::Float)
						.size_full()
						.p(px(14.))
						.flex()
						.flex_col()
						.gap(px(10.))
						.text_color(p.ink)
						.child(headers)
						.child(toolbar)
						.child(body)
						.child(footer),
				),
			)
			.when_some(open_metric, |root, started| {
				root.child(
					canvas(
						|_, _, _| {},
						move |_, _, _, _| {
							log.record(Metric::ComposerOpen, started.elapsed().as_secs_f64() * 1000.0, &detail);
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
	use kite_core::compose::editor::{EditorMessage, EditorTheme, document};
	use kite_mac::editor::Editor;

	use super::{CloseComposer, Composer};

	/// The composer's editor, shown in its window through `gpui::NativeView`.
	pub struct Web {
		pub view: NativeView,
		/// Owns the WKWebView the NativeView shows; declared after `view`, so it is dropped after it.
		editor: Editor,
		_messages: Task<()>,
	}

	/// A CSS colour of a token, opaque (the web view is drawn opaque).
	fn css(color: kite_glass::Color) -> String {
		let channel = |value: f32| (value * 255.0).round() as u8;
		format!("rgb({}, {}, {})", channel(color.r()), channel(color.g()), channel(color.b()))
	}

	impl Web {
		pub fn new(html: &str, window: &mut Window, cx: &mut Context<Composer>) -> Result<Web, String> {
			let theme = crate::shell::theme(window, cx);
			let p = &theme.palette;
			let colors = EditorTheme {
				background: css(p.glass_float),
				ink: css(p.ink),
				muted: css(p.ink_2),
				link: css(p.indigo),
				dark: theme.appearance == kite_glass::Appearance::Dark,
			};
			let page = document(html, &colors);
			let (sender, mut messages) = mpsc::unbounded::<String>();
			// SAFETY: called on the main thread, from a window callback.
			let editor = unsafe {
				Editor::new(
					&page,
					Box::new(move |message| {
						sender.unbounded_send(message).ok();
					}),
					Box::new(|| {}),
				)
			};
			// SAFETY: `editor` is a live WKWebView in no other view hierarchy, and it outlives the NativeView (both
			// are fields of this struct, the view dropped first).
			let view =
				unsafe { NativeView::new(editor.ns_view(), window, cx) }.map_err(|error| format!("{error:#}"))?;
			// ⌘W must reach the composer before the editor; every other key is the editor's first (typing).
			view.reserve_action::<CloseComposer>();
			let task = cx.spawn(async move |this, cx| {
				while let Some(message) = messages.next().await {
					let Some(message) = EditorMessage::parse(&message) else { continue };
					if this.update(cx, |composer, cx| composer.on_editor(message, cx)).is_err() {
						break;
					}
				}
			});
			Ok(Web { view, editor, _messages: task })
		}

		pub fn evaluate(&self, script: &str) {
			// SAFETY: main thread (the composer is only updated there).
			unsafe { self.editor.evaluate(script) }
		}

		pub fn type_keys(&self, text: &str) -> bool {
			// SAFETY: main thread (the composer is only updated there).
			unsafe { self.editor.type_keys(text) }
		}
	}
}

#[cfg(test)]
mod tests {
	use std::sync::mpsc::channel;

	use super::*;

	fn changed(id: &str) -> SyncCommand {
		SyncCommand::Domain { domain: compose::NAME, command: compose::sync::changed(id) }
	}

	/// The engine stops under an open composer: what its writer tells meanwhile is held, and the next engine gets it
	/// with what follows, on the same line.
	#[test]
	fn a_line_hands_what_it_holds_to_the_next_engine() {
		let (first, stopped) = channel();
		let line = Line::new(first);
		line.send(changed("a"));
		assert_eq!(stopped.try_iter().collect::<Vec<_>>(), [changed("a")]);
		drop(stopped);
		line.send(changed("b"));
		let (next, engine) = channel();
		line.clone().rebind(next);
		line.send(changed("c"));
		assert_eq!(engine.try_iter().collect::<Vec<_>>(), [changed("b"), changed("c")]);
	}

	/// A reply all's Cc filled in by the sync task: a body change queued before the composer took it keeps it, and
	/// once the composer took it (written through), changing the Cc back to the one it opened with removes the people
	/// added, in the row too.
	#[test]
	fn a_filled_in_cc_is_kept_by_older_changes_and_can_be_undone() {
		let directory = std::env::temp_dir().join(format!("kite-composer-row-{}", compose::new_draft_id()));
		std::fs::create_dir_all(&directory).unwrap();
		let path = directory.join("drafts.sqlite");
		let (sender, _engine) = channel();
		let mut draft = Draft::new("m1", "owner@example.com", 1);
		let id = draft.id.clone();
		draft.cc = "ann@x.test".into();
		draft.resolved = false;
		let mut row = Row {
			store: DraftStore::open(&path).unwrap(),
			line: Line::new(sender),
			id: id.clone(),
			unopened: None,
			since: Fields::default(),
			unwritten: None,
		};
		assert!(row.apply(Write::Open(Box::new(draft.clone()), false)).is_none());
		let sync = DraftStore::open(&path).unwrap();
		assert!(sync.resolve(&id, None, &[], Some(("ann@x.test, bo@x.test", "ann@x.test"))).unwrap());
		let mut typed = draft.fields();
		typed.text = "Yes".into();
		assert!(matches!(row.apply(Write::Fields(typed.clone())), Some(Written::Fields(_))));
		assert_eq!(sync.get(&id).unwrap().unwrap().cc, "ann@x.test, bo@x.test", "kept by the older change");
		let mut shown = typed.clone();
		shown.cc = "ann@x.test, bo@x.test".into();
		row.apply(Write::Fields(shown.clone()));
		let mut undone = shown;
		undone.cc = "ann@x.test".into();
		row.apply(Write::Fields(undone));
		assert_eq!(sync.get(&id).unwrap().unwrap().cc, "ann@x.test", "the people removed are gone");
		std::fs::remove_dir_all(&directory).ok();
	}
}
