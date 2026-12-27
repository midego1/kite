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
//! - **Sending** (⌘↩ or Send): the From must be one of the addresses Kite lets this user send as from the mailbox
//!   (`Identity/get`, offered as a choice), and recipients on the bounced list are named under the fields and confirmed
//!   once, as on the web. The window then shows "Sending…" with Undo for the web's undo-send delay and closes; the
//!   sync task sends after it ([`kite_core::compose::send`]), at most once. A send that did not go out, or may not have,
//!   opens the draft again with why, also when its window had already closed ([`notice`]).
//!
//! - **Attachments** (Attach…, ⇧⌘A, or files dropped on the window outside the text): kept with the draft on this
//!   Mac, within Kite's limits (refused with the web's words before anything is read), each with the web's warning
//!   when it is a kind of file that can hide a program. The sync task uploads each once and names it in every save
//!   (`kite_core::compose::attachments`); a forward carries the original's files on.

use std::path::PathBuf;
use std::rc::Rc;
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex, PoisonError, RwLock, RwLockReadGuard};
use std::time::{Duration, Instant};

use futures::StreamExt as _;
use futures::channel::{mpsc, oneshot};
use gpui::{
	App, AppContext as _, Bounds, Context, Entity, ExternalPaths, FocusHandle, Focusable, FontWeight,
	InteractiveElement as _, IntoElement, KeyBinding, ParentElement as _, PathPromptOptions, Render, Role,
	SharedString, StatefulInteractiveElement as _, Styled as _, Subscription, TitlebarOptions, WeakEntity, Window,
	WindowBounds, WindowOptions, actions, canvas, div, point, prelude::FluentBuilder as _, px, size,
};
use kite_core::compose::attachments::{self as files, Attachment, Limits, NewAttachment};
use kite_core::compose::editor::{EditorMessage, Format};
use kite_core::compose::store::{Added, DraftStore};
use kite_core::compose::{self, Bounced, Draft, Fields, Identity, Kind, reply};
use kite_core::sync::SyncCommand;
use kite_core::timing::{Metric, TimingLog};
use kite_glass::kit::{self, ButtonKind};

use crate::shell::{AppState, theme};
use crate::text_field::{TextField, TextFieldEvent};

/// The key context of a composer window.
pub const CONTEXT: &str = "Composer";

actions!(composer, [CloseComposer, SendMessage, AttachFiles]);

/// Binds the composer's own keys: ⌘W closes it once the editor has handed its last change over, ⌘↩ sends.
pub fn bind_keys(cx: &mut App) {
	cx.bind_keys([
		KeyBinding::new("cmd-w", CloseComposer, Some(CONTEXT)),
		KeyBinding::new("cmd-enter", SendMessage, Some(CONTEXT)),
		KeyBinding::new("cmd-shift-a", AttachFiles, Some(CONTEXT)),
	]);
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
struct Line(Arc<Mutex<LineState>>, SendGate);

/// Whether the account's composers may queue a send. Signing out closes it before it reads which sends this Mac
/// holds, so no send is queued after that reading and deleted with the drafts unasked; closing waits for a send being
/// queued to be written. Opened again when signing out stops.
#[derive(Clone, Default)]
pub struct SendGate(Arc<RwLock<bool>>);

impl SendGate {
	/// No send is queued from now on; returns once a send being queued is written. Blocks: off the UI thread.
	pub fn close(&self) {
		*self.0.write().unwrap_or_else(PoisonError::into_inner) = true;
	}

	pub fn open(&self) {
		*self.0.write().unwrap_or_else(PoisonError::into_inner) = false;
	}

	/// Held while a send is queued: None when the gate is closed.
	fn enter(&self) -> Option<RwLockReadGuard<'_, bool>> {
		let open = self.0.read().unwrap_or_else(PoisonError::into_inner);
		(!*open).then_some(open)
	}
}

/// Why a send pressed while signing out is not queued.
const SIGNING_OUT: &str = "you are signing out. Cancel signing out to send it";

/// The gate of the running account's composers ([`SendGate`]).
pub fn send_gate(cx: &App) -> Option<SendGate> {
	line(cx).map(|line| line.1)
}

struct LineState {
	sender: Sender<SyncCommand>,
	held: Vec<SyncCommand>,
}

impl Line {
	fn new(sender: Sender<SyncCommand>) -> Line {
		Line(Arc::new(Mutex::new(LineState { sender, held: Vec::new() })), SendGate::default())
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
	/// The drafts whose sends held across a quit were said ([`held_at_start`]): once each while the app runs.
	told_held: Vec<PathBuf>,
	/// The drafts this app sent while it runs: held when a sync task starts, they are not from before a quit.
	queued_here: Vec<String>,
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
/// [`FLUSH_WAIT`]) and its window goes, its draft still marked shown, so it comes back with the account. One the
/// person was already closing finishes that close instead. Signing out does not wait for this: the account's drafts
/// go with it.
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

/// A notice of the sync task's compose work: for the composer of the draft it names. A draft whose send did not go
/// out (or may not have) and that no composer shows is opened again (`{"draft", "error", "reopen": true}`).
pub fn notice(notice: &serde_json::Value, cx: &mut App) {
	let Some(id) = notice.get("draft").and_then(serde_json::Value::as_str).map(String::from) else { return };
	if let Some(composer) = showing(&id, cx) {
		composer.update(cx, |composer, cx| composer.on_notice(notice, cx));
		return;
	}
	if notice.get("reopen").and_then(serde_json::Value::as_bool) != Some(true) {
		return;
	}
	let Some(path) = host(cx).map(|host| host.drafts) else { return };
	cx.spawn(async move |cx| {
		let read_from = path.clone();
		let draft = cx
			.background_executor()
			.spawn(async move { DraftStore::open(&read_from).and_then(|store| store.get(&id)) })
			.await;
		match draft {
			Ok(Some(draft)) => cx.update(|cx| {
				// Another account started meanwhile: the draft is this one's, and opens when it is back (it is
				// marked open).
				if writes_to(host(cx).as_ref(), &path) {
					open(Start::Returned(Box::new(draft)), cx);
				}
			}),
			Ok(None) => {}
			Err(error) => eprintln!("[kite] a draft that was not sent could not be read: {error}"),
		}
	})
	.detach();
}

/// Whether the composers write to the drafts at `path` (the account they were read for is still the one open).
fn writes_to(host: Option<&ComposeHost>, path: &std::path::Path) -> bool {
	host.is_some_and(|host| host.drafts == path)
}

/// What the composers offer changed (the identities, the bounced list or the undo delay, as Kite says): each open
/// one reads it again.
pub fn offers_changed(cx: &mut App) {
	for composer in open_composers(cx) {
		composer.update(cx, |composer, cx| composer.read_offers(cx));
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

/// The open composer showing a draft, if any.
fn showing(id: &str, cx: &App) -> Option<Entity<Composer>> {
	open_composers(cx).into_iter().find(|composer| {
		let composer = composer.read(cx);
		composer.draft.id == id && composer.window.is_some()
	})
}

/// What a composer starts from.
pub enum Start {
	/// A new message from the mailbox the mail view shows (else the first).
	New { mailbox_key: Option<i64> },
	/// A reply, reply all or forward of a message in the cache.
	Answer { kind: Kind, message_id: String },
	/// A draft kept on this Mac (one that was open when the app quit).
	Kept(Box<Draft>),
	/// A draft whose send did not go out, or may not have: shown with why.
	Returned(Box<Draft>),
}

/// Opens a composer for `start`. Reading the cache and laying out the window stay within the composer's open budget
/// (PLAN.md 4.1: 100 ms to a window ready to type in); writing the draft is the writer task's.
pub fn open(start: Start, cx: &mut App) {
	let started = Instant::now();
	let (Some(host), Some(line)) = (host(cx), line(cx)) else { return };
	if let Start::Kept(draft) | Start::Returned(draft) = &start
		&& let Some(shown) = showing(&draft.id, cx)
	{
		if let Some(window) = shown.read(cx).window {
			window.update(cx, |_, window, _| window.activate_window()).ok();
		}
		return;
	}
	let kept = matches!(start, Start::Kept(_) | Start::Returned(_));
	let returned = matches!(start, Start::Returned(_));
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
		|window, cx| cx.new(|cx| Composer::new(&host, line, draft, Opening { kept, returned, started }, window, cx)),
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

/// Opens every composer that was open when the app last stopped (and is not open now). The sends this Mac held when
/// it stopped, which go (or are checked) without a composer of their own, are said as the sync task starts
/// ([`held_at_start`]).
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
					if !writes_to(host(cx).as_ref(), &path) {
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

/// The sync task's word of the sends held in the account's drafts as it started, before it could send any
/// ([`kite_core::compose::sync::held_at_start`]): what to say of those held when the app last quit, once per drafts
/// while the app runs (an engine started again says nothing). Sends this app queued since it started are its own.
pub fn held_at_start(notice: &serde_json::Value, cx: &mut App) -> Option<String> {
	let mut held = kite_core::compose::sync::held_at_start(notice)?;
	let path = host(cx)?.drafts;
	let composers = cx.default_global::<Composers>();
	if composers.told_held.contains(&path) {
		return None;
	}
	composers.told_held.push(path);
	held.waiting.retain(|id| !composers.queued_here.contains(id));
	held.unsettled.retain(|id| !composers.queued_here.contains(id));
	held_at_start_text(&held)
}

/// What is said of the sends this Mac held when the app stopped (PLAN.md 2.4: a send closed during its undo delay
/// goes at the next start, and the app says so). A send that was out may have gone, so none is called unsent.
pub(crate) fn held_at_start_text(held: &kite_core::compose::store::HeldSends) -> Option<String> {
	let count = |n: usize| if n == 1 { "1 message".to_string() } else { format!("{n} messages") };
	let mut parts = Vec::new();
	if !held.waiting.is_empty() {
		let is = if held.waiting.len() == 1 { "is" } else { "are" };
		parts.push(format!("{} waiting to be sent when Kite quit {is} sent now.", count(held.waiting.len())));
	}
	if !held.unsettled.is_empty() {
		let is = if held.unsettled.len() == 1 { "is" } else { "are" };
		parts.push(format!(
			"{} sent as Kite quit {is} being checked; you hear if one did not go out.",
			count(held.unsettled.len())
		));
	}
	(!parts.is_empty()).then(|| parts.join(" "))
}

/// What is said of a forward's files that were not carried over, by why (the sync task's `tooLarge`, `gone` and
/// `unreadable` lists of names). None when every file was.
pub(crate) fn left_out_text(notice: &serde_json::Value) -> Option<String> {
	let names = |key: &str| -> Vec<&str> {
		notice
			.get(key)
			.and_then(serde_json::Value::as_array)
			.map(|names| names.iter().filter_map(serde_json::Value::as_str).collect())
			.unwrap_or_default()
	};
	let parts: Vec<String> = [
		("tooLarge", "over Kite's attachment limits"),
		("gone", "no longer on Kite"),
		("unreadable", "Kite would not hand them over"),
	]
	.into_iter()
	.filter_map(|(key, why)| {
		let names = names(key);
		(!names.is_empty()).then(|| format!("{} ({why})", names.join(", ")))
	})
	.collect();
	(!parts.is_empty()).then(|| format!("Not carried over: {}.", parts.join("; ")))
}

/// Builds the draft a composer starts with. None: there is nothing to answer (the message left the cache).
fn prepare(host: &ComposeHost, start: Start) -> Result<Option<Draft>, String> {
	let now_ms = kite_core::dates::now() * 1000;
	if let Start::Kept(draft) | Start::Returned(draft) = start {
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
			if parent.later && kind == compose::Kind::Forward {
				return Err("Kite cannot hand over this message just now; try again later".into());
			}
			let own = reply::own_addresses(&cache.conn).map_err(|error| error.to_string())?;
			Ok(Some(reply::start(kind, &parent, &own, &mailbox, &address, now_ms)))
		}
		Start::Kept(_) | Start::Returned(_) => unreachable!("answered above"),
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
	/// Send it after the undo delay, with the bounced recipients the person confirmed: the composer's send number
	/// `generation`.
	Send(Vec<String>, u64),
	/// Take a waiting send back; answers whether it was in time, or why Undo could not be written (the send still
	/// waits, so Undo can be tried again).
	Undo(oneshot::Sender<Result<bool, String>>),
	/// Put files on the draft; answers with its files as they are now, or why they were not added (over a limit with
	/// the files the draft holds, or it is being sent or is gone).
	Attach(Vec<NewAttachment>, oneshot::Sender<Result<Vec<Attachment>, String>>),
	/// Take a file off; answers with the draft's files as they are now, or why it was not taken off.
	Detach(String, oneshot::Sender<Result<Vec<Attachment>, String>>),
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
	/// The send is queued, and leaves at `send_at` (milliseconds) unless taken back.
	Queued { generation: u64, send_at: i64 },
	/// The send could not be queued (why): the window stays, with the draft.
	NotQueued { generation: u64, error: String },
	/// The files changed: the row has this revision now (no write of the fields was waiting on it).
	Revised(i64),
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
					if let Written::Failed(error)
					| Written::Closed(Err(error))
					| Written::Discarded(Err(error))
					| Written::NotQueued { error, .. } = &answer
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

/// Why files were not put on the draft, or taken off, when the drafts' store says no more.
const NOT_ATTACHED: &str = "The files could not be added to this draft.";
const NOT_DETACHED: &str = "The file could not be taken off.";
/// Why Send waits.
const STILL_ATTACHING: &str = "Files are still being added to this message. Send it once they are in.";

/// What the composer offers, read from the drafts' store (the sync task keeps it as Kite says), and the draft's
/// files as they are there. The undo delay is not here: the writer reads it when it queues a send, and says when the
/// send leaves.
#[derive(Clone, Debug, Default)]
struct Offers {
	identities: Vec<Identity>,
	bounced: Vec<Bounced>,
	limits: Limits,
	attachments: Vec<Attachment>,
}

fn read_offers(path: &std::path::Path, draft_id: &str) -> kite_core::compose::store::Result<Offers> {
	let store = DraftStore::open(path)?;
	Ok(Offers {
		identities: store.identities()?,
		bounced: store.bounced()?,
		limits: store.limits()?,
		attachments: store.attachments(draft_id)?,
	})
}

/// Reads files the person attached (off the UI thread): each one's name and bytes, or why they cannot go. A file is
/// measured before it is read, so one far over the limits is never read at all.
fn read_files(paths: &[PathBuf], current: &[u64], limits: Limits) -> Result<Vec<NewAttachment>, String> {
	let mut sizes = Vec::with_capacity(paths.len());
	for path in paths {
		let meta = std::fs::metadata(path).map_err(|_| format!("{} could not be read.", shown_name(path)))?;
		if !meta.is_file() {
			return Err(format!("{} is a folder: attach the files inside it.", shown_name(path)));
		}
		sizes.push(meta.len());
	}
	if let Some(refusal) = limits.refusal(current, &sizes) {
		return Err(refusal);
	}
	let read: Vec<NewAttachment> = paths
		.iter()
		.map(|path| {
			// Never more than one file may be, and a byte to tell: a file that grew since it was measured is not
			// read whole.
			let mut bytes = Vec::new();
			std::fs::File::open(path)
				.and_then(|file| {
					std::io::Read::read_to_end(&mut std::io::Read::take(file, limits.per_file() + 1), &mut bytes)
				})
				.map_err(|_| format!("{} could not be read.", shown_name(path)))?;
			Ok(NewAttachment::file(&path.to_string_lossy(), bytes))
		})
		.collect::<Result<_, String>>()?;
	// Measured again as read: a file that grew meanwhile is held to the same limits.
	let read_sizes: Vec<u64> = read.iter().map(|file| file.bytes.len() as u64).collect();
	match limits.refusal(current, &read_sizes) {
		Some(refusal) => Err(refusal),
		None => Ok(read),
	}
}

fn shown_name(path: &std::path::Path) -> String {
	path.file_name().map_or_else(|| path.to_string_lossy().into_owned(), |name| name.to_string_lossy().into_owned())
}

/// A send on its way: the window says so, with Undo, until the undo delay is over (then it closes; the send is the
/// sync task's).
struct SendState {
	/// Which of the composer's sends: an answer about an earlier one (Undo, then Send again) is not this one's.
	generation: u64,
	/// Undo was asked for and not answered yet.
	undoing: bool,
	/// Closes the window when the send leaves: started once the writer says when that is (None until then).
	_close: Option<gpui::Task<()>>,
	/// The window was closed before the writer queued the send: it goes once the send is queued, and stays, saying
	/// why, when it could not be.
	close_asked: bool,
}

/// The send on its way, if it is the composer's send `generation`.
fn current_send(sending: &mut Option<SendState>, generation: u64) -> Option<&mut SendState> {
	sending.as_mut().filter(|sending| sending.generation == generation)
}

/// What stops a send of a draft now: a problem to say, or bounced recipients to ask about first.
#[derive(Debug, PartialEq, Eq)]
enum Hold {
	Problem(String),
	Ask(Vec<String>),
}

/// Checks a draft (as the fields show it, with what was confirmed) before it is sent, as the web does.
fn send_hold(draft: &Draft, offers: &Offers) -> Option<Hold> {
	if let Some(problem) = compose::send_problem(draft, &offers.identities) {
		return Some(Hold::Problem(problem));
	}
	let listed = compose::unconfirmed_bounced(draft, &offers.bounced);
	(!listed.is_empty()).then_some(Hold::Ask(listed))
}

/// Why a draft that opens was not sent, said from the start: a send gave it back (just now, or before the app
/// stopped), never a save Kite refused.
fn not_sent_on_open(draft: &Draft, returned: bool) -> Option<String> {
	draft.error.clone().filter(|_| returned || draft.not_sent)
}

/// The footer's words for a send given back: Kite's reason after "Not sent:", or the words of a check that could not
/// tell, which say themselves what is known.
fn not_sent_text(reason: &str) -> String {
	if uncertain(reason) { reason.to_string() } else { format!("Not sent: {reason}") }
}

/// Whether a send given back may have gone out: said until the next send, whatever is edited meanwhile (a refusal is
/// answered by the edit, so it goes then).
fn uncertain(reason: &str) -> bool {
	[compose::send::MAY_NOT_HAVE_BEEN_SENT, compose::send::PROBABLY_SENT, compose::send::DELIVERY_UNKNOWN]
		.contains(&reason)
}

/// Why a send is refused on macOS when the editor cannot hand its text over (it did not open, or is not ready).
#[cfg_attr(not(target_os = "macos"), allow(dead_code, reason = "the editor exists only on macOS"))]
const EDITOR_NOT_READY: &str = "the editor is not ready, so its text could not be read. Press Send again in a moment.";

/// Whether the editor's answer to a flush (or the end of its wait) is the one the composer waits for: each flush has
/// its own number, so the wait of an earlier one never finishes a later.
fn answers_flush(token: u64, current: u64) -> bool {
	token == current
}

/// When a send queued at `now_ms` with an undo delay of `delay` seconds may leave: the whole delay from this
/// millisecond (the engine rounds a deadline up to its next second, so Undo never gets less), or at once for no
/// delay.
fn send_deadline(now_ms: i64, delay: i64) -> i64 {
	if delay <= 0 { now_ms.div_euclid(1000) * 1000 } else { now_ms + delay * 1000 }
}

/// Whether a send goes on once its flush is over: only with the editor's answer, since without it the last words
/// typed may be missing from the body. The draft stays open, as the person left it, to be sent again.
fn send_after_flush(editor_answered: bool) -> Result<(), &'static str> {
	if editor_answered {
		Ok(())
	} else {
		Err("the editor did not hand over its last change in time. Press Send again.")
	}
}

/// How a composer opens.
struct Opening {
	/// A draft kept on this Mac (its row exists).
	kept: bool,
	/// A draft given back by a send that did not go out.
	returned: bool,
	started: Instant,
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
			Write::Send(confirmed, generation) => {
				// Held until the send is written: signing out waits for it before reading what this Mac holds.
				let gate = self.line.1.clone();
				let open = gate.enter();
				let queued = match self.unwritten.take() {
					Some(fields) => self.write(fields, now_ms).map(|_| ()),
					None => Ok(()),
				}
				.and_then(|()| {
					if open.is_none() {
						return Err(SIGNING_OUT.to_string());
					}
					let delay = self.store.undo_send_seconds().map_err(|error| error.to_string())?;
					let send_at = send_deadline(kite_core::dates::now_millis(), delay);
					let queued =
						self.store.queue_send(&self.id, send_at, &confirmed).map_err(|error| error.to_string())?;
					Ok(queued.then_some(send_at))
				});
				Some(match queued {
					Ok(Some(send_at)) => {
						self.tell(compose::sync::send_command(&self.id));
						Written::Queued { generation, send_at }
					}
					Ok(None) => Written::NotQueued { generation, error: "the draft is no longer on this Mac".into() },
					Err(error) => Written::NotQueued { generation, error },
				})
			}
			Write::Undo(answer) => {
				let undone = self.store.undo_send(&self.id).map_err(|error| {
					eprintln!("[kite] the send could not be taken back: {error}");
					error.to_string()
				});
				answer.send(undone).ok();
				None
			}
			Write::Attach(files, answer) => {
				let attached = self.reopen_row().and_then(|()| {
					match self.store.add_attachments(&self.id, &files, now_ms).map_err(|error| error.to_string())? {
						Added::Files(_) => {}
						Added::Refused(refusal) => return Ok(Err(refusal)),
						Added::Gone => return Ok(Err(NOT_ATTACHED.into())),
					}
					self.tell(compose::sync::changed(&self.id));
					self.store.attachments(&self.id).map(Ok).map_err(|error| error.to_string())
				});
				self.answer_files(attached, NOT_ATTACHED, answer)
			}
			Write::Detach(file, answer) => {
				let detached = self.reopen_row().and_then(|()| {
					let removed =
						self.store.remove_attachment(&self.id, &file, now_ms).map_err(|error| error.to_string())?;
					if !removed {
						return Ok(Err(NOT_DETACHED.into()));
					}
					self.tell(compose::sync::changed(&self.id));
					self.store.attachments(&self.id).map(Ok).map_err(|error| error.to_string())
				});
				self.answer_files(detached, NOT_DETACHED, answer)
			}
		}
	}

	/// Answers an attach or a detach with the draft's files, or why nothing changed (`failed` when the store could
	/// not be written, which is logged).
	fn answer_files(
		&self,
		files: Result<Result<Vec<Attachment>, String>, String>,
		failed: &str,
		answer: oneshot::Sender<Result<Vec<Attachment>, String>>,
	) -> Option<Written> {
		let files = files.unwrap_or_else(|error| {
			eprintln!("[kite] the draft's files could not be written: {error}");
			Err(failed.into())
		});
		let changed = files.is_ok();
		answer.send(files).ok();
		let revision = self.store.get(&self.id).ok().flatten().map(|draft| draft.revision);
		revision.filter(|_| changed).map(Written::Revised)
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

impl Closing {
	/// Whether the account's sign-in ending puts the window away ([`put_away`]). Only an open one: a window already
	/// closing (the person closed it) finishes that close, so the draft does not come back with the account; one
	/// writing, put away or closed has nothing left to hand over.
	fn puts_away(self) -> bool {
		self == Closing::Open
	}
}

/// Why a send could not be handed to the writer.
const WRITER_GONE: &str = "the drafts on this Mac could not be opened";

/// How long closing waits for the editor's last change.
#[cfg_attr(not(target_os = "macos"), allow(dead_code, reason = "the editor exists only on macOS"))]
const FLUSH_WAIT: Duration = Duration::from_millis(300);

pub struct Composer {
	draft: Draft,
	/// The From as chosen (the draft's until it is written).
	from: String,
	offers: Offers,
	drafts: PathBuf,
	/// The bounced recipients the person confirmed sending to (kept with the send).
	confirmed: Vec<String>,
	/// Bounced recipients asked about before sending.
	asking: Option<Vec<String>>,
	/// Send was pressed: waiting for the editor's last change, with what was confirmed.
	pending_send: Option<Vec<String>>,
	/// The window was closed while Send waited for the editor's text ([`Composer::close`]).
	close_when_sent: bool,
	/// The body the editor handed over while a send was on its way, written once Undo gives the draft back.
	unwritten_body: Option<(String, String)>,
	/// Why files could not be attached (or were left out of a forward), until the next attempt.
	attach_problem: Option<String>,
	/// Attaches started (files being read, or with the writer) and not answered yet: Send waits for them, and a close
	/// asked for meanwhile happens once they are in ([`Composer::close`]).
	attaching: usize,
	/// The window was closed while files were being attached.
	close_when_attached: bool,
	/// Raised by every attach or detach answered: a read of the files started before one is older than what the
	/// composer shows, and is not shown ([`Composer::read_offers`]).
	files_version: u64,
	/// Reads of what the composer offers started, and the number of the newest one shown: an older read that ends
	/// later is not shown over it.
	offers_asked: u64,
	offers_shown: u64,
	sending: Option<SendState>,
	/// The number of the composer's last send.
	send_generation: u64,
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
	/// What went wrong on this Mac (a write, close or delete), or what stops a send, said as it is.
	problem: Option<String>,
	/// Why the send did not go out, or may not have.
	not_sent: Option<String>,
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
		opening: Opening,
		window: &mut Window,
		cx: &mut Context<Self>,
	) -> Composer {
		let Opening { kept, returned, started } = opening;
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
		let not_sent = not_sent_on_open(&draft, returned);
		let mut composer = Composer {
			from: draft.from.clone(),
			offers: Offers::default(),
			drafts: host.drafts.clone(),
			confirmed: draft.confirmed.clone(),
			asking: None,
			pending_send: None,
			close_when_sent: false,
			unwritten_body: None,
			// A forward's files not carried over, said again whenever it opens (also when that was settled while no
			// composer showed it).
			attach_problem: draft
				.left_out
				.as_deref()
				.and_then(|kept| serde_json::from_str::<serde_json::Value>(kept).ok())
				.and_then(|kept| left_out_text(&kept)),
			attaching: 0,
			close_when_attached: false,
			files_version: 0,
			offers_asked: 0,
			offers_shown: 0,
			sending: None,
			send_generation: 0,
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
			not_sent,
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
		composer.read_offers(cx);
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

	/// Sets To as if typed (the smoke run).
	pub fn set_to(&mut self, to: &str, cx: &mut Context<Self>) {
		self.to.update(cx, |field, cx| field.set_text(to, cx));
		self.changed(cx);
	}

	/// A send is on its way (the window shows Sending… and Undo).
	pub fn is_sending(&self) -> bool {
		self.sending.is_some()
	}

	/// The names of the draft's files, as its chips show them (the smoke run).
	pub fn attachment_names(&self) -> Vec<&str> {
		self.offers.attachments.iter().map(|file| file.name.as_str()).collect()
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
			from: self.from.clone(),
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

	/// Writes the fields as they are now, with the body the editor last handed over (`body`: HTML and text) when
	/// there is one, if anything differs from the draft as last written. Not while a send is on its way: what is typed
	/// meanwhile is kept here and written once Undo gives the draft back.
	fn write_fields(&mut self, body: Option<(String, String)>, cx: &mut Context<Self>) {
		if body.is_some() {
			self.unwritten_body = body;
		}
		if self.sending.is_some() {
			cx.notify();
			return;
		}
		let mut fields = self.fields(cx);
		if let Some((html, text)) = self.unwritten_body.take() {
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
			Written::Revised(revision) => {
				self.written = Some(self.written.map_or(revision, |written| written.max(revision)));
			}
			Written::Fields(revision) => {
				self.writing = self.writing.saturating_sub(1);
				self.written = Some(revision);
				self.refused = None;
				self.problem = None;
				self.not_sent = self.not_sent.take().filter(|reason| uncertain(reason));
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
			Written::Queued { generation, send_at } => {
				let wait = Duration::from_millis((send_at - kite_core::dates::now_millis()).max(0) as u64);
				if current_send(&mut self.sending, generation).is_some_and(|sending| sending.close_asked) {
					// Closed while it was being queued: it is, so the window goes.
					self.closing = Closing::Done;
					self.remove_window(cx);
					return;
				}
				if let Some(sending) = current_send(&mut self.sending, generation) {
					sending._close = Some(cx.spawn(async move |this, cx| {
						cx.background_executor().timer(wait + Duration::from_secs(1)).await;
						this.update(cx, |composer, cx| {
							if current_send(&mut composer.sending, generation).is_some_and(|sending| !sending.undoing) {
								composer.closing = Closing::Done;
								composer.remove_window(cx);
							}
						})
						.ok();
					}));
				}
			}
			Written::NotQueued { generation, error } => {
				if current_send(&mut self.sending, generation).is_some() {
					self.sending = None;
					self.not_sent = Some(error);
				}
			}
		}
		cx.notify();
	}

	/// The writer is gone (the drafts could not be opened): said, and a close waiting for it closes.
	fn writer_ended(&mut self, cx: &mut Context<Self>) {
		self.writer_gone = true;
		// A send the writer never said it queued was not: the window stays, with the draft.
		if self.sending.as_ref().is_some_and(|sending| sending._close.is_none()) {
			self.sending = None;
			self.not_sent = Some(WRITER_GONE.into());
		}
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
				self.flushed(token, true, cx);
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

	/// Asks the editor for its last change. What waits for it goes on at the editor's answer or after [`FLUSH_WAIT`],
	/// whichever comes first, and only for this ask ([`answers_flush`]): Undo then Send again, or a close tried again,
	/// has a wait of its own. False without an editor ready to answer.
	#[cfg(target_os = "macos")]
	fn flush(&mut self, cx: &mut Context<Self>) -> bool {
		let Some(editor) = self.editor.as_ref().filter(|_| self.ready) else { return false };
		self.flush_token += 1;
		let token = self.flush_token;
		editor.evaluate(&kite_core::compose::editor::flush_script(token));
		cx.spawn(async move |this, cx| {
			cx.background_executor().timer(FLUSH_WAIT).await;
			this.update(cx, |composer, cx| composer.flushed(token, false, cx)).ok();
		})
		.detach();
		true
	}

	/// The editor answered the flush `token` (`answered`), or its wait is over: the close or the put-away waiting for
	/// it goes on (each only once: a second call finds nothing waiting). A send goes on only with the editor's answer,
	/// which has written the body as the person left it ([`send_after_flush`]).
	#[cfg_attr(not(target_os = "macos"), allow(dead_code, reason = "the editor exists only on macOS"))]
	fn flushed(&mut self, token: u64, answered: bool, cx: &mut Context<Self>) {
		if !answers_flush(token, self.flush_token) {
			return;
		}
		match self.closing {
			Closing::Flushing => self.finish_close(cx),
			Closing::PuttingAway => self.finish_put_away(cx),
			_ => {}
		}
		if self.pending_send.is_some() {
			match send_after_flush(answered) {
				Ok(()) => self.finish_send(cx),
				Err(problem) => {
					self.pending_send = None;
					self.close_when_sent = false;
					self.not_sent = Some(problem.into());
					cx.notify();
				}
			}
		}
	}

	fn on_notice(&mut self, notice: &serde_json::Value, cx: &mut Context<Self>) {
		if notice.get("sent").and_then(serde_json::Value::as_bool) == Some(true) {
			self.closing = Closing::Done;
			self.remove_window(cx);
			return;
		}
		if notice.get("reopen").and_then(serde_json::Value::as_bool) == Some(true) {
			let error = notice.get("error").and_then(serde_json::Value::as_str).unwrap_or("The message was not sent.");
			self.sending = None;
			self.not_sent = Some(error.to_string());
			if notice.get("bounced").is_some() {
				self.read_offers(cx);
			}
			// Anything typed while it was on its way.
			self.changed(cx);
			cx.notify();
			return;
		}
		if let Some(error) = notice.get("error").and_then(serde_json::Value::as_str) {
			self.refused = Some(error.to_string());
		} else if let Some(revision) = notice.get("saved").and_then(serde_json::Value::as_i64) {
			// The row as it was when the save started is on Kite; a change written since stays "Saved on this Mac"
			// until its own save (the sync task saves it next).
			self.refused = None;
			self.saved = Some(revision);
		} else if notice.get("attachments").is_some() {
			// A forward's files, read from the message forwarded.
			if let Some(text) = left_out_text(notice) {
				self.attach_problem = Some(text);
			}
			self.read_offers(cx);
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
			// From, and so does the From choice unless the person chose another (written through for the same reason
			// as the Cc).
			let was = notice.get("was").and_then(serde_json::Value::as_str).unwrap_or_default();
			if self.from == was && self.sending.is_none() {
				self.from = from.to_string();
				self.changed(cx);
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

	/// Reads what the composer offers (identities, bounced list) off the UI thread.
	fn read_offers(&mut self, cx: &mut Context<Self>) {
		let path = self.drafts.clone();
		let id = self.draft.id.clone();
		self.offers_asked += 1;
		let (asked, version) = (self.offers_asked, self.files_version);
		cx.spawn(async move |this, cx| {
			let offers = cx.background_executor().spawn(async move { read_offers(&path, &id) }).await;
			match offers {
				Ok(offers) => {
					this.update(cx, |composer, cx| {
						if asked < composer.offers_shown {
							return;
						}
						composer.offers_shown = asked;
						// Files attached or taken off since this read began are newer than what it found.
						let attachments = if composer.files_version == version {
							offers.attachments
						} else {
							std::mem::take(&mut composer.offers.attachments)
						};
						composer.offers = Offers { attachments, ..offers };
						// A From this user may not send as (a reply starts from the address the message answered
						// was sent from): the mailbox's first identity instead.
						if composer.sending.is_none()
							&& let Some(from) = compose::allowed_from(
								&composer.from,
								&composer.draft.mailbox_id,
								&composer.offers.identities,
							) {
							composer.set_from(from, cx);
						}
						cx.notify();
					})
					.ok();
				}
				Err(error) => eprintln!("[kite] the composer's addresses could not be read: {error}"),
			}
		})
		.detach();
	}

	/// Attach…: the Mac's file panel, then [`Self::attach_paths`].
	pub fn choose_files(&mut self, cx: &mut Context<Self>) {
		if self.sending.is_some() {
			return;
		}
		let chosen = cx.prompt_for_paths(PathPromptOptions {
			files: true,
			directories: false,
			multiple: true,
			prompt: Some("Attach".into()),
		});
		cx.spawn(async move |this, cx| {
			let Ok(Ok(Some(paths))) = chosen.await else { return };
			this.update(cx, |composer, cx| composer.attach_paths(paths, cx)).ok();
		})
		.detach();
	}

	/// Puts files on the draft: measured against the limits, read off the UI thread and kept with the draft.
	/// Send and a close wait for them ([`Composer::attaching`]); the store measures them again against the files the
	/// draft holds when it adds them, so two attaches started together cannot pass the limits between them.
	pub fn attach_paths(&mut self, paths: Vec<PathBuf>, cx: &mut Context<Self>) {
		if self.sending.is_some() || self.pending_send.is_some() || self.closing != Closing::Open || paths.is_empty() {
			return;
		}
		let current: Vec<u64> = self.offers.attachments.iter().map(|file| file.size).collect();
		let limits = self.offers.limits;
		let writes = self.writes.clone();
		self.attaching += 1;
		cx.spawn(async move |this, cx| {
			let read = cx.background_executor().spawn(async move { read_files(&paths, &current, limits) }).await;
			let added = match read {
				Ok(new) => {
					let (answer, added) = oneshot::channel();
					let _ = writes.unbounded_send(Write::Attach(new, answer));
					added.await.unwrap_or_else(|_| Err(NOT_ATTACHED.into()))
				}
				Err(problem) => Err(problem),
			};
			this.update(cx, |composer, cx| {
				composer.attaching -= 1;
				let attached = added.is_ok();
				composer.files_changed(added, cx);
				// A close asked for meanwhile goes on once the files are in; when they are not, the window stays to
				// say why.
				let close = std::mem::take(&mut composer.close_when_attached);
				if composer.attaching > 0 {
					composer.close_when_attached = close;
				} else if close && attached {
					composer.close_window(cx);
				}
			})
			.ok();
		})
		.detach();
	}

	/// Takes a file off the draft.
	fn detach(&mut self, file: String, cx: &mut Context<Self>) {
		if self.sending.is_some() {
			return;
		}
		let (answer, removed) = oneshot::channel();
		let _ = self.writes.unbounded_send(Write::Detach(file, answer));
		cx.spawn(async move |this, cx| {
			let removed = removed.await.unwrap_or_else(|_| Err(NOT_DETACHED.into()));
			this.update(cx, |composer, cx| composer.files_changed(removed, cx)).ok();
		})
		.detach();
	}

	fn files_changed(&mut self, outcome: Result<Vec<Attachment>, String>, cx: &mut Context<Self>) {
		match outcome {
			Ok(attachments) => {
				self.offers.attachments = attachments;
				self.files_version += 1;
				self.attach_problem = None;
				// The store raised the revision (the writer says to which); the next save carries the files.
			}
			Err(problem) => self.attach_problem = Some(problem),
		}
		cx.notify();
	}

	/// The draft's files as chips: name, size, the web's warning for a risky kind, and a way to take each off.
	fn attachment_chips(&self, theme: &kite_glass::Theme, cx: &mut Context<Self>) -> Option<gpui::Div> {
		let p = &theme.palette;
		if self.offers.attachments.is_empty() && self.attach_problem.is_none() {
			return None;
		}
		let mut chips =
			div().id("composer-attachments").role(Role::List).aria_label("Attachments").flex().flex_wrap().gap(px(6.));
		for (index, file) in self.offers.attachments.iter().enumerate() {
			let risk = file.risk();
			let label = format!("{} ({})", file.name, files::size_text(file.size));
			let spoken = match risk {
				Some(risk) => format!("{label}: be careful, {risk}"),
				None => label.clone(),
			};
			let id = file.id.clone();
			chips = chips.child(
				div()
					.id(("composer-attachment", index))
					.role(Role::ListItem)
					.aria_label(SharedString::from(spoken))
					.flex()
					.items_center()
					.gap(px(6.))
					.px(px(8.))
					.py(px(3.))
					.rounded(px(theme.metrics.r_ctl))
					.bg(p.glass_float)
					.text_size(px(12.))
					.child(SharedString::from(label))
					.when_some(risk, |chip, risk| {
						chip.child(div().text_color(p.warn).child(SharedString::from(format!("Be careful: {risk}"))))
					})
					.when(self.sending.is_none(), |chip| {
						chip.child(
							kit::glass_button(theme, ("composer-detach", index), "Remove", ButtonKind::Plain)
								.px(px(6.))
								.aria_label(SharedString::from(format!("Remove {}", file.name)))
								.on_click(cx.listener(move |composer, _, _, cx| composer.detach(id.clone(), cx))),
						)
					}),
			);
		}
		Some(div().flex().flex_col().gap(px(4.)).child(chips).children(self.attach_problem.clone().map(|problem| {
			div()
				.id("composer-attach-problem")
				.role(Role::Alert)
				.aria_label(SharedString::from(problem.clone()))
				.text_size(px(12.))
				.text_color(p.warn)
				.child(SharedString::from(problem))
		})))
	}

	/// The identities of the draft's mailbox: the From choices.
	fn own_identities(&self) -> Vec<&Identity> {
		self.offers.identities.iter().filter(|identity| identity.mailbox_id == self.draft.mailbox_id).collect()
	}

	/// The From chosen.
	fn set_from(&mut self, from: String, cx: &mut Context<Self>) {
		if self.sending.is_some() || from == self.from {
			return;
		}
		self.from = from;
		self.changed(cx);
	}

	/// The draft as the fields show it now, with what was confirmed.
	fn current(&self, cx: &App) -> Draft {
		let mut draft = self.draft.clone();
		draft.apply(&self.fields(cx));
		draft.confirmed = self.confirmed.clone();
		draft
	}

	/// The bounced recipients not yet confirmed, as the fields show them.
	fn unconfirmed(&self, cx: &App) -> Vec<String> {
		compose::unconfirmed_bounced(&self.current(cx), &self.offers.bounced)
	}

	/// Send (⌘↩): checks the draft as the web does, asks about bounced recipients once, then sends once the editor has
	/// handed its last change over.
	pub fn send(&mut self, cx: &mut Context<Self>) {
		if self.sending.is_some() || self.pending_send.is_some() || self.closing != Closing::Open {
			return;
		}
		if self.attaching > 0 {
			// The files would be added after the send took the draft: refused there, and sent without them.
			self.hold(Hold::Problem(STILL_ATTACHING.into()), cx);
			return;
		}
		if let Some(hold) = send_hold(&self.current(cx), &self.offers) {
			self.hold(hold, cx);
			return;
		}
		self.pending_send = Some(self.confirmed.clone());
		// On macOS the text is the editor's: sent only once it handed it over ([`Composer::flushed`]).
		#[cfg(target_os = "macos")]
		if !self.flush(cx) {
			self.pending_send = None;
			self.close_when_sent = false;
			self.not_sent = Some(EDITOR_NOT_READY.into());
			cx.notify();
		}
		#[cfg(not(target_os = "macos"))]
		self.finish_send(cx);
	}

	/// A send held back: the problem said, or the question about bounced recipients asked.
	fn hold(&mut self, hold: Hold, cx: &mut Context<Self>) {
		match hold {
			Hold::Problem(problem) => self.problem = Some(problem),
			Hold::Ask(listed) => self.asking = Some(listed),
		}
		cx.notify();
	}

	/// The answer to the question about bounced recipients: Send Anyway confirms them and sends.
	fn answer_bounced(&mut self, send: bool, cx: &mut Context<Self>) {
		let Some(listed) = self.asking.take() else { return };
		if send {
			self.confirmed.extend(listed);
			self.send(cx);
		}
		cx.notify();
	}

	/// Writes the draft as it is and hands it to the sync task, which sends it after the undo delay. The fields are
	/// checked again first: they stay editable while the editor hands its last change over. The window says Sending…
	/// at once, and closes when the writer's answer says the send leaves ([`Written::Queued`]); a send the writer could
	/// not queue leaves it open.
	fn finish_send(&mut self, cx: &mut Context<Self>) {
		let Some(confirmed) = self.pending_send.take() else { return };
		// A close asked for while the editor handed its text over goes with the send: once it is queued.
		let close_asked = std::mem::take(&mut self.close_when_sent);
		let mut draft = self.current(cx);
		draft.confirmed = confirmed.clone();
		if let Some(hold) = send_hold(&draft, &self.offers) {
			self.hold(hold, cx);
			return;
		}
		self.changed(cx);
		self.send_generation += 1;
		let generation = self.send_generation;
		// Held when a sync task starts, this send is not one from before a quit ([`held_at_start`]).
		cx.default_global::<Composers>().queued_here.push(self.draft.id.clone());
		if self.writer_gone || self.writes.unbounded_send(Write::Send(confirmed, generation)).is_err() {
			self.not_sent = Some(WRITER_GONE.into());
			cx.notify();
			return;
		}
		self.sending = Some(SendState { generation, undoing: false, _close: None, close_asked });
		self.problem = None;
		self.not_sent = None;
		cx.notify();
	}

	/// Undo: the send is taken back when it has not left yet, and the draft can be written again.
	pub fn undo_send(&mut self, cx: &mut Context<Self>) {
		let Some(sending) = &mut self.sending else { return };
		if sending.undoing {
			return;
		}
		sending.undoing = true;
		let generation = sending.generation;
		let (answer, undone) = oneshot::channel();
		let _ = self.writes.unbounded_send(Write::Undo(answer));
		cx.spawn(async move |this, cx| {
			let undone = undone.await.unwrap_or_else(|_| Err(WRITER_GONE.into()));
			this.update(cx, |composer, cx| {
				// The send came back meanwhile (Kite refused it, which says why), or another took its place: this
				// answer is not theirs.
				let Some(sending) = current_send(&mut composer.sending, generation) else { return };
				match undone {
					Ok(true) => {
						composer.sending = None;
						composer.changed(cx);
					}
					Ok(false) => {
						// It has left: the window closes when Kite says it was sent.
						sending.undoing = false;
						composer.problem = Some("Too late to undo: the message is on its way.".into());
					}
					Err(error) => {
						// Nothing was written: the send still waits, and Undo can be tried again.
						sending.undoing = false;
						composer.problem = Some(format!("Undo did not work ({error}): try again."));
					}
				}
				cx.notify();
			})
			.ok();
		})
		.detach();
	}

	/// Closes the window once the editor has handed its last change over (or after [`FLUSH_WAIT`]). Answers whether
	/// the window may close now.
	fn close(&mut self, cx: &mut Context<Self>) -> bool {
		if self.pending_send.is_some() {
			// Send waits for the editor's text: the window goes once the send is queued, and stays to say why when
			// it is not.
			self.close_when_sent = true;
			return false;
		}
		if self.attaching > 0 {
			// Files being read go to the writer first, so closing (which deletes a draft left empty) never comes
			// before them: the window goes once they are in, or stays to say why they are not.
			self.close_when_attached = true;
			return false;
		}
		if let Some(sending) = &mut self.sending {
			if sending._close.is_none() {
				// Not queued yet: the window goes once it is, and stays to say why when it cannot be.
				sending.close_asked = true;
				return false;
			}
			// The send goes on; there is nothing else to write. The window goes now, so a send that comes back opens
			// a new one.
			self.closing = Closing::Done;
			self.remove_window(cx);
			return false;
		}
		match self.closing {
			Closing::Done => true,
			Closing::Flushing | Closing::PuttingAway | Closing::Writing => false,
			Closing::Open => {
				self.closing = Closing::Flushing;
				#[cfg(target_os = "macos")]
				if self.flush(cx) {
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
		if !self.closing.puts_away() {
			return;
		}
		self.closing = Closing::PuttingAway;
		#[cfg(target_os = "macos")]
		if self.flush(cx) {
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
		if let Some(reason) = &self.not_sent {
			return (not_sent_text(reason), true);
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

impl Composer {
	/// The From: the address alone, or a choice among the addresses Kite lets this user send as from the mailbox.
	fn sender_choice(&self, theme: &kite_glass::Theme, cx: &mut Context<Self>) -> gpui::Div {
		let own = self.own_identities();
		let chosen = compose::address_of(&self.from);
		if own.len() < 2 {
			return div().text_size(px(13.)).child(SharedString::from(self.from.clone()));
		}
		let mut choice =
			div().id("composer-from").role(Role::RadioGroup).aria_label("From").flex().flex_wrap().gap(px(4.));
		for (index, identity) in own.into_iter().enumerate() {
			let selected = identity.email.eq_ignore_ascii_case(&chosen);
			let display = identity.display();
			let label = if selected { format!("✓ {display}") } else { display.clone() };
			choice = choice.child(
				kit::glass_button(theme, ("composer-from-choice", index), SharedString::from(label), ButtonKind::Plain)
					.px(px(10.))
					.role(Role::RadioButton)
					// The address alone: the checkmark drawn in front is said as the toggled state.
					.aria_label(SharedString::from(display.clone()))
					.aria_toggled(if selected { gpui::Toggled::True } else { gpui::Toggled::False })
					.on_click(cx.listener(move |composer, _, _, cx| composer.set_from(display.clone(), cx))),
			);
		}
		div().child(choice)
	}

	/// A line for each bounced recipient not yet confirmed, in the web's words.
	fn bounced_notes(&self, theme: &kite_glass::Theme, cx: &App) -> Vec<gpui::Div> {
		let listed = self.unconfirmed(cx);
		self.offers
			.bounced
			.iter()
			.filter(|entry| listed.contains(&entry.address))
			.map(|entry| {
				div()
					.pl(px(64.))
					.text_size(px(12.))
					.text_color(theme.palette.warn)
					.child(SharedString::from(entry.note()))
			})
			.collect()
	}

	/// The question before sending to bounced recipients, as the web asks it once.
	fn question(&self, theme: &kite_glass::Theme, cx: &mut Context<Self>) -> Option<gpui::Stateful<gpui::Div>> {
		let listed = self.asking.as_ref()?;
		let text = format!("Mail to {} bounced before or was marked as spam. Send anyway?", listed.join(", "));
		Some(
			div()
				.id("composer-bounced-question")
				.role(Role::AlertDialog)
				.aria_label(SharedString::from(text.clone()))
				.flex()
				.items_center()
				.gap(px(8.))
				.child(div().flex_1().text_size(px(13.)).child(SharedString::from(text)))
				.child(
					kit::glass_button(theme, "composer-bounced-cancel", "Cancel", ButtonKind::Plain)
						.on_click(cx.listener(|composer, _, _, cx| composer.answer_bounced(false, cx))),
				)
				.child(
					kit::glass_button(theme, "composer-bounced-send", "Send Anyway", ButtonKind::Primary)
						.on_click(cx.listener(|composer, _, _, cx| composer.answer_bounced(true, cx))),
				),
		)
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
			.child(header_line(&theme, "From", self.sender_choice(&theme, cx)))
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
			.child(header_line(&theme, "Subject", self.subject.clone()))
			.children(self.bounced_notes(&theme, cx));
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
		let status = if self.sending.is_some() && !warning { "Sending…".to_string() } else { status };
		let footer = div()
			.flex()
			.items_center()
			.gap(px(8.))
			.child(
				div()
					.id("composer-status")
					.role(Role::Status)
					.aria_label(SharedString::from(status.clone()))
					.flex_1()
					.text_size(px(12.))
					.text_color(if warning { p.warn } else { p.ink_2 })
					.child(SharedString::from(status)),
			)
			.when(self.sending.is_none(), |footer| {
				footer
					.child(
						kit::glass_button(&theme, "composer-attach", "Attach…", ButtonKind::Plain)
							.on_click(cx.listener(|composer, _, _, cx| composer.choose_files(cx))),
					)
					.child(
						kit::glass_button(&theme, "composer-delete", "Delete Draft", ButtonKind::Plain)
							.on_click(cx.listener(|composer, _, _, cx| composer.discard(cx))),
					)
					.child(
						kit::glass_button(&theme, "composer-send", "Send", ButtonKind::Primary)
							.on_click(cx.listener(|composer, _, _, cx| composer.send(cx))),
					)
			})
			.when(self.sending.is_some(), |footer| {
				footer.child(
					kit::glass_button(&theme, "composer-undo", "Undo", ButtonKind::Plain)
						.on_click(cx.listener(|composer, _, _, cx| composer.undo_send(cx))),
				)
			});
		div()
			.id("composer")
			.key_context(CONTEXT)
			.track_focus(&self.focus)
			.on_action(cx.listener(|composer, _: &CloseComposer, _, cx| composer.close_window(cx)))
			.on_action(cx.listener(|composer, _: &SendMessage, _, cx| composer.send(cx)))
			.on_action(cx.listener(|composer, _: &AttachFiles, _, cx| composer.choose_files(cx)))
			.on_drop(
				cx.listener(|composer, paths: &ExternalPaths, _, cx| composer.attach_paths(paths.paths().to_vec(), cx)),
			)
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
						.children(self.attachment_chips(&theme, cx))
						.child(toolbar)
						.child(body)
						.children(self.question(&theme, cx))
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

	use super::{AttachFiles, CloseComposer, Composer, SendMessage};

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
			// ⌘W and ⌘↩ must reach the composer before the editor; every other key is the editor's first (typing).
			view.reserve_action::<CloseComposer>();
			view.reserve_action::<SendMessage>();
			view.reserve_action::<AttachFiles>();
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
	#[test]
	fn only_an_open_window_is_put_away() {
		use super::Closing;
		assert!(Closing::Open.puts_away());
		// The person closed it: that close finishes (the row is closed), and the draft is not opened again later.
		assert!(!Closing::Flushing.puts_away());
		for closing in [Closing::PuttingAway, Closing::Writing, Closing::Done] {
			assert!(!closing.puts_away(), "{closing:?}");
		}
	}

	use std::sync::mpsc::channel;

	use super::*;

	#[test]
	fn files_not_carried_over_are_named_by_why() {
		let notice = |value: serde_json::Value| left_out_text(&value);
		assert_eq!(notice(serde_json::json!({ "attachments": 2, "tooLarge": [], "gone": [] })), None);
		assert_eq!(
			notice(serde_json::json!({ "tooLarge": ["film.mov", "big.zip"] })).unwrap(),
			"Not carried over: film.mov, big.zip (over Kite's attachment limits)."
		);
		assert_eq!(
			notice(serde_json::json!({ "tooLarge": ["film.mov"], "gone": ["old.txt"], "unreadable": ["x.pdf"] }))
				.unwrap(),
			"Not carried over: film.mov (over Kite's attachment limits); old.txt (no longer on Kite); x.pdf (Kite would \
			 not hand them over)."
		);
	}

	#[test]
	fn sends_held_across_a_quit_are_said() {
		use kite_core::compose::store::HeldSends;
		assert_eq!(held_at_start_text(&HeldSends::default()), None);
		let held = HeldSends { waiting: vec!["a".into()], unsettled: vec!["b".into(), "c".into()] };
		assert_eq!(
			held_at_start_text(&held).unwrap(),
			"1 message waiting to be sent when Kite quit is sent now. 2 messages sent as Kite quit are being checked; \
			 you hear if one did not go out."
		);
		let waiting = HeldSends { waiting: vec!["a".into(), "b".into()], unsettled: Vec::new() };
		assert_eq!(held_at_start_text(&waiting).unwrap(), "2 messages waiting to be sent when Kite quit are sent now.");
	}

	fn row(path: &std::path::Path, id: &str) -> Row {
		let (sender, _engine) = channel();
		Row {
			store: DraftStore::open(path).unwrap(),
			line: Line::new(sender),
			id: id.to_string(),
			unopened: None,
			since: Fields::default(),
			unwritten: None,
		}
	}

	/// The writer answers a send with when it leaves (the delay it read itself, so the window's close never runs on
	/// a delay the composer had not read yet), and says so when it could not queue it.
	#[test]
	fn the_writer_says_when_a_send_leaves() {
		let directory = std::env::temp_dir().join(format!("kite-composer-send-{}", compose::new_draft_id()));
		std::fs::create_dir_all(&directory).unwrap();
		let path = directory.join("drafts.sqlite");
		DraftStore::open(&path).unwrap().set_undo_send_seconds(30).unwrap();
		let mut draft = Draft::new("m1", "owner@example.com", 1);
		draft.to = "sam@x.test".into();
		let mut row = row(&path, &draft.id);
		assert!(row.apply(Write::Open(Box::new(draft.clone()), false)).is_none());
		let before = kite_core::dates::now_millis();
		let Some(Written::Queued { generation, send_at }) = row.apply(Write::Send(Vec::new(), 3)) else {
			panic!("queued")
		};
		assert_eq!(generation, 3);
		assert!((before + 30_000..=kite_core::dates::now_millis() + 30_000).contains(&send_at), "{send_at}");
		assert!(
			matches!(row.apply(Write::Send(Vec::new(), 4)), Some(Written::NotQueued { generation: 4, .. })),
			"already on its way"
		);
		std::fs::remove_dir_all(&directory).ok();
	}

	/// Files are measured against the limits before they are read, a folder is refused, and what is read is kept
	/// with the draft through the writer, which raises the draft's revision so the next save carries it; a file is
	/// taken off the same way, and none is put on a send already on its way.
	#[test]
	fn files_are_checked_read_and_kept_with_the_draft() {
		let directory = std::env::temp_dir().join(format!("kite-composer-files-{}", compose::new_draft_id()));
		std::fs::create_dir_all(directory.join("folder")).unwrap();
		let small = directory.join("plan.pdf");
		std::fs::write(&small, b"%PDF").unwrap();
		let large = directory.join("film.mov");
		std::fs::write(&large, vec![0; 2_000]).unwrap();
		let limits = Limits { max_count: 2, max_bytes: 1_000, max_upload: 10_000 };
		let read = read_files(std::slice::from_ref(&small), &[], limits).unwrap();
		assert_eq!((read[0].name.as_str(), read[0].bytes.as_slice()), ("plan.pdf", &b"%PDF"[..]));
		assert_eq!(read_files(&[large], &[], limits).unwrap_err(), "Each attachment must be 1 MB or smaller");
		assert_eq!(
			read_files(std::slice::from_ref(&small), &[1, 1], limits).unwrap_err(),
			"A message can include at most 2 attachments"
		);
		assert!(read_files(&[directory.join("folder")], &[], limits).unwrap_err().contains("is a folder"));

		let path = directory.join("drafts.sqlite");
		let mut draft = Draft::new("m1", "owner@example.com", 1);
		draft.to = "sam@x.test".into();
		let mut row = row(&path, &draft.id);
		assert!(row.apply(Write::Open(Box::new(draft.clone()), false)).is_none());
		let (answer, mut files) = oneshot::channel();
		let Some(Written::Revised(revision)) = row.apply(Write::Attach(read, answer)) else { panic!("revised") };
		let files = files.try_recv().unwrap().unwrap().unwrap();
		assert_eq!(files.len(), 1);
		let store = DraftStore::open(&path).unwrap();
		let kept = store.get(&draft.id).unwrap().unwrap();
		assert!(kept.revision == revision && kept.unsaved(), "a change to save");
		let (answer, mut left) = oneshot::channel();
		assert!(matches!(row.apply(Write::Detach(files[0].id.clone(), answer)), Some(Written::Revised(_))));
		assert_eq!(left.try_recv().unwrap(), Some(Ok(Vec::new())));
		// The store measures again, against the files the draft holds: two attaches started together cannot pass
		// the limits between them.
		DraftStore::open(&path).unwrap().set_limits(&Limits { max_count: 1, ..limits }).unwrap();
		let (answer, mut first) = oneshot::channel();
		let one = || vec![NewAttachment::file("one.txt", b"1".to_vec())];
		assert!(matches!(row.apply(Write::Attach(one(), answer)), Some(Written::Revised(_))));
		assert!(first.try_recv().unwrap().unwrap().is_ok());
		let (answer, mut second) = oneshot::channel();
		assert!(row.apply(Write::Attach(one(), answer)).is_none());
		assert_eq!(second.try_recv().unwrap(), Some(Err("A message can include at most 1 attachments".into())));
		assert!(matches!(row.apply(Write::Send(Vec::new(), 1)), Some(Written::Queued { .. })));
		let (answer, mut refused) = oneshot::channel();
		let file = NewAttachment::file("late.txt", b"late".to_vec());
		assert!(row.apply(Write::Attach(vec![file], answer)).is_none());
		assert_eq!(refused.try_recv().unwrap(), Some(Err(NOT_ATTACHED.into())), "not on a send on its way");
		std::fs::remove_dir_all(&directory).ok();
	}

	/// While signing out reads and deletes what this Mac holds, no send is queued (the text is still written), and
	/// one is again once signing out stopped. Undo says when it could not be written, apart from too late.
	#[test]
	fn no_send_is_queued_while_signing_out() {
		let directory = std::env::temp_dir().join(format!("kite-composer-gate-{}", compose::new_draft_id()));
		std::fs::create_dir_all(&directory).unwrap();
		let path = directory.join("drafts.sqlite");
		let mut draft = Draft::new("m1", "owner@example.com", 1);
		draft.to = "sam@x.test".into();
		let mut row = row(&path, &draft.id);
		assert!(row.apply(Write::Open(Box::new(draft.clone()), false)).is_none());
		row.line.1.close();
		row.unwritten = Some(Fields { text: "Typed last".into(), html: "<p>Typed last</p>".into(), ..draft.fields() });
		let Some(Written::NotQueued { error, .. }) = row.apply(Write::Send(Vec::new(), 1)) else { panic!("refused") };
		assert_eq!(error, SIGNING_OUT);
		let store = DraftStore::open(&path).unwrap();
		assert!(store.held_sends().unwrap().is_empty(), "nothing for signing out to delete unasked");
		assert_eq!(store.get(&draft.id).unwrap().unwrap().text, "Typed last", "the text is kept");
		row.line.1.open();
		assert!(matches!(row.apply(Write::Send(Vec::new(), 2)), Some(Written::Queued { generation: 2, .. })));
		let (answer, mut undone) = oneshot::channel();
		assert!(row.apply(Write::Undo(answer)).is_none());
		assert_eq!(undone.try_recv().unwrap(), Some(Ok(true)));
		std::fs::remove_dir_all(&directory).ok();
	}

	/// An answer about a send (Undo's, the writer's) counts only for that send: not for one that came back meanwhile,
	/// nor for the next one.
	#[test]
	fn answers_count_only_for_their_own_send() {
		let mut sending = Some(SendState { generation: 2, undoing: true, _close: None, close_asked: false });
		assert!(current_send(&mut sending, 1).is_none(), "an earlier send's");
		assert!(current_send(&mut sending, 2).is_some());
		assert!(current_send(&mut None, 2).is_none(), "the send came back meanwhile");
	}

	/// The undo delay counts from the moment of Send, not from the start of its second; no delay sends at once.
	#[test]
	fn a_send_waits_the_whole_undo_delay() {
		assert_eq!(send_deadline(100_900, 5), 105_900, "the engine leaves it at 106 s, never 105 s");
		assert_eq!(send_deadline(100_900, 0), 100_000, "the engine's second has come");
	}

	/// A send never leaves with a body the editor has not handed over: the wait running out keeps the draft open.
	#[test]
	fn a_send_waits_for_the_editors_own_answer() {
		assert!(send_after_flush(true).is_ok());
		assert!(not_sent_text(send_after_flush(false).unwrap_err()).starts_with("Not sent: the editor"));
	}

	/// The wait for the editor's last change ends only the flush it was started for.
	#[test]
	fn a_flushs_wait_ends_only_that_flush() {
		assert!(answers_flush(2, 2));
		assert!(!answers_flush(1, 2), "Send, Undo, Send: the first wait is over, the second flush is not");
	}

	/// What is sent is what the fields show when the send is queued: a recipient made unreadable or a bounced address
	/// added while the editor handed its last change over stops it.
	#[test]
	fn a_send_is_checked_as_it_is_queued() {
		let identity = Identity {
			id: "m1~owner@example.com".into(),
			mailbox_id: "m1".into(),
			name: "Owner".into(),
			email: "owner@example.com".into(),
		};
		let bounced = Bounced { address: "bo@x.test".into(), reason: "bounce".into(), detail: None };
		let offers = Offers {
			identities: vec![identity],
			bounced: vec![bounced],
			limits: Limits::default(),
			attachments: Vec::new(),
		};
		let mut draft = Draft::new("m1", "owner@example.com", 1);
		draft.to = "sam@x.test".into();
		assert_eq!(send_hold(&draft, &offers), None);
		draft.to = "sam@x.test, nobody".into();
		assert!(matches!(send_hold(&draft, &offers), Some(Hold::Problem(_))));
		draft.to = "sam@x.test, bo@x.test".into();
		assert_eq!(send_hold(&draft, &offers), Some(Hold::Ask(vec!["bo@x.test".into()])));
		draft.confirmed = vec!["bo@x.test".into()];
		assert_eq!(send_hold(&draft, &offers), None, "confirmed");
	}

	/// A draft a send gave back says why when it opens, after a restart too; a save Kite refused is not a send.
	#[test]
	fn a_draft_given_back_says_why_when_it_opens() {
		let mut draft = Draft::new("m1", "owner@example.com", 1);
		draft.error = Some("Refused".into());
		assert_eq!(not_sent_on_open(&draft, false), None, "a refused save");
		assert_eq!(not_sent_on_open(&draft, true).as_deref(), Some("Refused"));
		draft.not_sent = true;
		assert_eq!(not_sent_on_open(&draft, false).as_deref(), Some("Refused"), "kept on this Mac across a restart");
		assert_eq!(not_sent_text("Kite refused it."), "Not sent: Kite refused it.");
		assert_eq!(not_sent_text(compose::send::DELIVERY_UNKNOWN), compose::send::DELIVERY_UNKNOWN, "no refusal");
		// An edit answers a refusal, never the question whether a send went out.
		assert!(uncertain(compose::send::PROBABLY_SENT) && uncertain(compose::send::MAY_NOT_HAVE_BEEN_SENT));
		assert!(!uncertain("Kite refused it."));
		assert_eq!(not_sent_text(compose::send::PROBABLY_SENT), compose::send::PROBABLY_SENT, "not \"Not sent\"");
	}

	/// A draft given back while another account is open is not shown in its windows.
	#[test]
	fn a_draft_given_back_opens_only_with_its_own_account() {
		let (commands, _engine) = channel();
		let host = ComposeHost { database: "a/mail.sqlite".into(), drafts: "a/drafts.sqlite".into(), commands };
		assert!(writes_to(Some(&host), std::path::Path::new("a/drafts.sqlite")));
		assert!(!writes_to(Some(&host), std::path::Path::new("b/drafts.sqlite")));
		assert!(!writes_to(None, std::path::Path::new("a/drafts.sqlite")));
	}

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
		let mut draft = Draft::new("m1", "owner@example.com", 1);
		let id = draft.id.clone();
		draft.cc = "ann@x.test".into();
		draft.resolved = false;
		let mut row = row(&path, &id);
		assert!(row.apply(Write::Open(Box::new(draft.clone()), false)).is_none());
		let sync = DraftStore::open(&path).unwrap();
		assert!(sync.resolve(&id, None, &[], Some(("ann@x.test, bo@x.test", "ann@x.test")), &[]).unwrap().cc);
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
