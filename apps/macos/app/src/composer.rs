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
//!   reports (saved, refused, a reply all's Cc filled in) comes back as module notices.
//! - **Replies and forwards** start from the open conversation's last message, with the web's subject, recipients
//!   and quote (`kite_core::compose::reply`).
//!
//! Sending, the From choice, attachments and bounced addresses come with phase 4b.

use std::path::PathBuf;
use std::rc::Rc;
use std::sync::mpsc::Sender;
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

use crate::modules::{ModuleEvent, ModuleEvents};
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
	pub commands: Sender<SyncCommand>,
	pub events: Entity<ModuleEvents>,
}

/// The running account's host and its open composers.
#[derive(Default)]
pub struct Composers {
	host: Option<ComposeHost>,
	open: Vec<WeakEntity<Composer>>,
}

impl gpui::Global for Composers {}

/// Sets (or, with None, clears) the account composers write for. Clearing closes the open composers: their drafts
/// stay in the account's folder (or go with it when the account is signed out).
pub fn set_host(host: Option<ComposeHost>, cx: &mut App) {
	let closing = if host.is_none() { open_composers(cx) } else { Vec::new() };
	cx.default_global::<Composers>().host = host;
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

pub fn host(cx: &App) -> Option<ComposeHost> {
	cx.try_global::<Composers>()?.host.clone()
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
	let Some(host) = host(cx) else { return };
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
		|window, cx| cx.new(|cx| Composer::new(host, draft, kept, started, window, cx)),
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
	let Some(host) = host(cx) else { return };
	let path = host.drafts.clone();
	cx.spawn(async move |cx| {
		let kept = cx
			.background_executor()
			.spawn(async move { DraftStore::open(&path).and_then(|store| store.open_drafts()) })
			.await;
		match kept {
			Ok(drafts) => {
				cx.update(|cx| {
					// A draft already on screen (the engine started again under it) keeps its window.
					let shown: Vec<String> =
						open_composers(cx).iter().map(|composer| composer.read(cx).draft_id().to_string()).collect();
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
	/// The window closed.
	Close,
	/// Delete the draft, here and on Kite.
	Discard,
}

/// The draft's writer: one row, written in order off the UI thread. Each change written tells the sync task; a close
/// or a delete asks it to act at once. Ends when the composer is gone and everything it asked for is written.
fn writer(host: &ComposeHost, id: String, cx: &mut App) -> mpsc::UnboundedSender<Write> {
	let (sender, mut writes) = mpsc::unbounded::<Write>();
	let path = host.drafts.clone();
	let commands = host.commands.clone();
	let tell = move |command: serde_json::Value| {
		let _ = commands.send(SyncCommand::Domain { domain: compose::NAME, command });
	};
	cx.background_executor()
		.spawn(async move {
			let store = match DraftStore::open(&path) {
				Ok(store) => store,
				Err(error) => {
					eprintln!("[kite] the drafts could not be opened: {error}");
					return;
				}
			};
			while let Some(write) = writes.next().await {
				let now_ms = kite_core::dates::now() * 1000;
				let outcome = match write {
					Write::Open(draft, kept) => (|| {
						if !kept {
							store.insert(&draft, None)?;
						}
						store.set_open(&id, true)?;
						if draft.parent_id.is_some() && !draft.resolved {
							// A reply reads its parent's headers at once, before its Cc is changed by hand.
							tell(compose::sync::now(&id));
						}
						Ok(())
					})(),
					Write::Fields(fields) => store.write(&id, &fields, now_ms).map(|written| {
						if written.is_some_and(|draft| draft.unsaved()) {
							tell(compose::sync::changed(&id));
						}
					}),
					Write::Close => (|| {
						store.set_open(&id, false)?;
						let empty = store.get(&id)?.is_some_and(|draft| draft.is_empty() && draft.server_id.is_none());
						if empty && store.replaces(&id)?.is_none() {
							store.discard(&id, now_ms)?;
						}
						tell(compose::sync::now(&id));
						Ok(())
					})(),
					Write::Discard => store.discard(&id, now_ms).map(|waits| {
						if waits {
							tell(compose::sync::now(&id));
						}
					}),
				};
				if let Err(error) = outcome {
					eprintln!("[kite] the draft could not be written: {error}");
				}
			}
		})
		.detach();
	sender
}

/// How the draft stands, as the composer's footer says it.
#[derive(Clone, Debug, PartialEq)]
enum Status {
	/// Nothing written yet.
	New,
	/// Written on this Mac, not yet saved to Kite.
	Local,
	Saved,
	Refused(String),
}

/// Where closing is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Closing {
	Open,
	/// Waiting for the editor's last change (at most [`FLUSH_WAIT`]).
	Flushing,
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
	status: Status,
	closing: Closing,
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
		host: ComposeHost,
		draft: Draft,
		kept: bool,
		started: Instant,
		window: &mut Window,
		cx: &mut Context<Self>,
	) -> Composer {
		let writes = writer(&host, draft.id.clone(), cx);
		let _ = writes.unbounded_send(Write::Open(Box::new(draft.clone()), kept));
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
		let id = draft.id.clone();
		subscriptions.push(cx.subscribe(&host.events, move |composer: &mut Composer, _, event: &ModuleEvent, cx| {
			if let ModuleEvent::Notice(compose::NAME, notice) = event
				&& notice.get("draft").and_then(serde_json::Value::as_str) == Some(id.as_str())
			{
				composer.on_notice(notice, cx);
			}
		}));
		let this = cx.entity().downgrade();
		window.on_window_should_close(cx, move |_, cx| {
			this.update(cx, |composer, cx| composer.close(cx)).unwrap_or(true)
		});
		let show_copies = !draft.cc.is_empty() || !draft.bcc.is_empty();
		let status = if draft.server_id.is_some() && !draft.unsaved() { Status::Saved } else { Status::New };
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
			status,
			closing: Closing::Open,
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
				self.status = Status::Refused("The message editor could not be made.".into());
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
		if self.draft.apply(&fields) {
			// The store raises the revision with each change it writes, in the same order.
			self.draft.revision += 1;
			let _ = self.writes.unbounded_send(Write::Fields(fields));
			self.status = Status::Local;
			cx.notify();
		}
	}

	#[cfg_attr(not(target_os = "macos"), allow(dead_code, reason = "the editor exists only on macOS"))]
	fn on_editor(&mut self, message: EditorMessage, cx: &mut Context<Self>) {
		match message {
			EditorMessage::Ready { html, text } => {
				self.ready = true;
				// The editor gives the HTML back as it holds it; that is no change of the person's.
				self.draft.html = html;
				self.draft.text = text;
				cx.notify();
			}
			EditorMessage::Input { html, text } => {
				// Compared with the draft as last written, so the new body is never taken for no change.
				self.write_fields(Some((html, text)), cx);
				if self.closing == Closing::Flushing {
					self.finish_close(cx);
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
			self.status = Status::Refused(error.to_string());
		} else if let Some(revision) = notice.get("saved").and_then(serde_json::Value::as_i64) {
			// Saved, unless something was written since (its save is on its way).
			if revision >= self.draft.revision {
				self.status = Status::Saved;
			}
		} else if let Some(cc) = notice.get("cc").and_then(serde_json::Value::as_str) {
			// A reply all's Cc, read from the message answered: shown, and kept by the next write.
			self.draft.cc = cc.to_string();
			let cc = cc.to_string();
			self.cc.update(cx, |field, cx| field.set_text(&cc, cx));
			self.show_copies = true;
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
					composer.link = None;
					if let Some(address) = kite_core::compose::editor::link_address(&typed) {
						composer.format(Format::Link(address), window, cx);
					} else {
						composer.focus_body(window, cx);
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
			Closing::Flushing => false,
			Closing::Open => {
				self.closing = Closing::Flushing;
				#[cfg(target_os = "macos")]
				if let Some(editor) = &self.editor
					&& self.ready
				{
					editor.evaluate(kite_core::compose::editor::FLUSH);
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

	fn finish_close(&mut self, cx: &mut Context<Self>) {
		if self.closing == Closing::Done {
			return;
		}
		self.closing = Closing::Done;
		let _ = self.writes.unbounded_send(Write::Close);
		self.remove_window(cx);
	}

	/// Deletes the draft (here, and on Kite once the sync task gets to it) and closes the window.
	fn discard(&mut self, cx: &mut Context<Self>) {
		self.closing = Closing::Done;
		let _ = self.writes.unbounded_send(Write::Discard);
		self.remove_window(cx);
	}

	fn remove_window(&mut self, cx: &mut Context<Self>) {
		if let Some(window) = self.window.take() {
			cx.defer(move |cx| {
				window.update(cx, |_, window, _| window.remove_window()).ok();
			});
		}
	}

	fn status_text(&self) -> String {
		match &self.status {
			Status::New => String::new(),
			Status::Local => "Saved on this Mac".into(),
			Status::Saved => "Saved to Drafts".into(),
			Status::Refused(reason) => format!("Not saved to Drafts: {reason}"),
		}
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
					.text_color(if matches!(self.status, Status::Refused(_)) { p.warn } else { p.ink_2 })
					.child(SharedString::from(self.status_text())),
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
