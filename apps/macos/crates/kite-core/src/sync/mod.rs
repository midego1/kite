//! The sync engine (PLAN.md, sections 2.2 to 2.4). It runs on a thread of its own with its own write connection to
//! the account's cache, takes commands from the UI over a channel and tells the UI what changed through a callback;
//! the UI only ever reads the store. Nothing here waits on the UI, and the UI never waits on the network.
//!
//! - **First sync.** `Mailbox/get` of everything, then the newest 100 of every list (Inbox lists first) as
//!   `Email/query` with a back-referenced `Email/get`, 16 lists per request, so the list paints after the first
//!   request. Kite's JMAP Mailbox ids are only known after `Mailbox/get`, which is why this is two steps and not one.
//! - **Backfill.** Older mail in pages of 200 per list until the offline window is filled: 5,000 messages or 90 days,
//!   whichever holds more. Each page starts after the last message read (an anchor), so mail that leaves the list
//!   above it cannot make a page skip any. Paused in Low Power Mode and on a low battery (the app sends [`SyncCommand::SetPaused`]).
//! - **Bodies.** Fetched newest first, at most 50 or 8 MB of mail per request, the open conversation before
//!   anything else. A request that is too large or too slow is asked for again in halves, and a single message that
//!   still fails is marked unavailable, so background work never stalls on one batch. A body Kite cannot hand over
//!   just now (its storage is out of reach) is asked for again later. One its storage refuses comes as plain text, which
//!   is used like any other body, and the whole is asked for again a few times ([`STAND_IN_DELAYS`]).
//! - **Changes.** Every poll asks `Email/changes` first. Kite answers `cannotCalculateChanges` until its change log
//!   exists (B2), and then the revision fallback runs: the state string carries one revision per Kite mailbox, so
//!   only the lists of mailboxes whose revision moved are read again, newest 200 each. Every message held here
//!   beyond that window is then checked by id for where it is and its flags (`id`, `mailboxIds`, `keywords`, 200 per
//!   get): not found means deleted, another list means moved (read in full), else its read and star are updated.
//!   The Email state (for `Email/changes`) and the Mailbox state (for the revisions) are kept apart.
//! - **The outbox.** A local change (marking read or unread, a star, a move to Archive, Trash, Spam, Inbox or a
//!   folder, a deletion for good: [`SyncCommand::Mail`]) is queued in the outbox database, then written here at once
//!   in one transaction ([`triage`]), and sent as one `Email/set` of every change that is due; until the server has
//!   confirmed a field, a sync keeps the local state of it, and a message deleted here is never brought back. A
//!   request that never left (no connection) or was not answered never counts against an action, and one that may
//!   have been done is marked so; only a refusal counts, with its own backoff. A change the server refuses for good is
//!   dropped and the message read again from the server, and the person is told ([`SyncEvent::MailNotice`]). A
//!   message the server deleted meanwhile drops its waiting changes without a word.
//! - **Undo.** An action made with a token can be undone ([`SyncCommand::Undo`]): what has not gone out is dropped
//!   (read then unread cancel out), what went out gets the opposite change, for the messages that still have what
//!   the action gave them. A deletion for good waits [`crate::outbox::DESTROY_GRACE`] seconds before it goes, and
//!   until then comes back whole.
//! - **Other domains** (PLAN.md 7.7: calendar, drive) run as [`DomainSync`] tasks on this thread, with the same
//!   client, token and outbox, after mail's urgent work. One request is out at a time per account, within the plan's
//!   limit of four. A task's failure is its own: it backs off alone and mail goes on. A 401 that a fresh token does
//!   not cure signs the whole account out (the outbox stays); a 403 `insufficient_scope` hides the module only when
//!   the scope is its own; a 404 makes the engine read the JMAP session again before the task's next try.
//! - **Realtime.** For a server, a WebSocket to the account's hub ([`crate::realtime`]) turns the hub's word that
//!   something changed into commands: a mail sync now, or a module's change log now.
//! - **Answers.** A method error inside an HTTP 200 (Kite's `serverFail`), or an answer without the fields it must
//!   carry, fails the step before the cache changes; only the errors the engine expects (`cannotCalculateChanges`,
//!   `anchorNotFound`) are handled in place.

pub mod apply;
pub mod revision;
pub mod triage;

use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use apply::STAND_IN_TRIES;
pub use apply::{Applied, SyncList, Target};
pub use triage::MailAction;

use crate::account::{AuthError, Credentials};
use crate::http::{HttpError, Transport};
use crate::images;
use crate::jmap::{
	AUTH_WARNING, Answer, BODY_UNAVAILABLE, CORE, Call, EmailBody, EmailFlags, EmailSummary, FLAG_PROPERTIES,
	JmapClient, JmapError, JmapMailbox, KITE_APP, MAIL, MAILBOX_PROPERTIES, SUMMARY_PROPERTIES, auth_warning_of,
	body_get_args, result_ids,
};
use crate::models::Folder;
use crate::new_mail::NewMail;
use crate::oauth::ORGANIZE_SCOPE;
use crate::outbox::{
	Action, DESTROY_GRACE, MAIL_DESTROY, MAIL_FLAGGED, MAIL_MOVE, MAIL_SEEN, Outbox, SENT, field_value,
};
use crate::realtime::Realtime;
use crate::store::{OpenError, Store};

/// The newest messages of a list the first request reads.
pub const FIRST_PAGE: usize = 100;
/// A backfill page.
pub const PAGE: usize = 200;
/// How many of a changed list's newest messages the revision fallback compares.
pub const CHANGE_WINDOW: usize = 200;
/// How many messages held beyond a changed list's window one change checks by id (M5). The next change goes on
/// where this one stopped, so every message is checked in turn without one change reading thousands.
pub const RECONCILE_BATCH: usize = 500;
/// The prefix of a list's reconcile cursor in `sync_state`: `<received_at>:<key>` where its next batch starts,
/// [`RECONCILE_DONE`] once every held message of the list was checked for the change being worked through.
const RECONCILE_CURSOR: &str = "reconcile:";
/// A list's cursor once its held messages were all checked: it is skipped until the change is handled, when every
/// cursor is cleared, so lists that need different numbers of passes finish together after the longest.
const RECONCILE_DONE: &str = "done";
/// The mailbox state a reconcile round that takes several polls started from: saved as the handled state when the
/// round ends, so a change that came in meanwhile (which lists already done did not check) starts the next round.
const RECONCILE_FROM: &str = "reconcile_from";
/// How many times a server search that failed on the way is asked again before it ends with the cache's results.
const SEARCH_ATTEMPTS: u32 = 3;
/// How many triage actions can be undone (the newest).
pub const UNDO_DEPTH: usize = 20;
/// How long mail changes wait when the server asked for less (429), uncounted.
const WRITE_PAUSE: i64 = 30;
/// The `sync_state` name of the messages to read again ([`Engine::note_refetch`]).
const REFETCH: &str = "refetch";
/// How long an announced message ([`SyncCommand::NewMessage`]) is waited for: a sync brings it within seconds, and
/// one this account does not hold never comes.
const ANNOUNCED_FOR: Duration = Duration::from_secs(15 * 60);
/// The most announced messages waited for at once, and remembered as told.
const ANNOUNCED_MOST: usize = 500;
const TOLD_MOST: usize = 2_000;
/// The `sync_state` name of the Dock badge's number ([`Store::badge_unread`]).
pub const BADGE_UNREAD: &str = "badge_unread";
/// The `sync_state` name of the messages a local change was written to the cache for and the outbox may not hold
/// yet: written in the cache's transaction, cleared once the outbox has them, read again at the next start when it is
/// still there (the app stopped between the two writes). Without it, the change log would never bring them back.
pub const UNQUEUED: &str = "unqueued";
/// The outbox kinds mail sends.
const MAIL_KINDS: [&str; 4] = [MAIL_SEEN, MAIL_FLAGGED, MAIL_MOVE, MAIL_DESTROY];

/// What the person is told about mail ([`SyncEvent::MailNotice`]): `kind` and the `text` to show. Kinds:
/// `read_only` (this sign-in may not change mail), `refused` (the server did not take a change, which is put back),
/// `no_undo` (already done on the server, with no way back), `no_longer` (the engine no longer knows the action: it
/// started again since, or the action is older than the last [`UNDO_DEPTH`]), `changed_since` (changed again since,
/// so not undone),
/// `no_folder` (the folder is in another mailbox) and `drafts` (drafts are not moved).
pub fn mail_notice(kind: &str, detail: &str) -> Value {
	let text = match kind {
		"read_only" => "This sign-in can only read mail. Sign in again to allow changes.".to_string(),
		"refused" if detail.is_empty() => "Kite did not take a change, so it was put back".to_string(),
		"refused" => format!("Kite did not take a change, so it was put back: {detail}"),
		"no_undo" => "This was already done on the server and cannot be undone".to_string(),
		"maybe_done" => "This may already be done on the server, so it was not undone".to_string(),
		"no_longer" => "This can no longer be undone".to_string(),
		"changed_since" => "This changed again since, so it was not undone".to_string(),
		"no_folder" => "That folder is in another mailbox".to_string(),
		"drafts" => "Drafts stay in Drafts: delete them instead".to_string(),
		_ => detail.to_string(),
	};
	json!({ "kind": kind, "text": text })
}

/// What undoing a triage action takes back.
struct MailUndo {
	token: String,
	/// The outbox kind it queued.
	kind: &'static str,
	/// Per message: its id, the value of the field before and after (a read mark or star as a bool, a place as its
	/// JMAP mailbox id).
	changes: Vec<(String, Value, Value)>,
	/// A deletion for good: the rows taken out.
	snapshot: triage::Snapshot,
}

/// A search waiting for the server ([`SyncCommand::Search`]).
#[derive(Clone, Debug)]
struct PendingSearch {
	generation: u64,
	text: String,
	mailbox_key: Option<i64>,
	folder: Option<String>,
	/// Failed tries so far.
	attempts: u32,
}
/// Bodies per request.
pub const BODY_BATCH: usize = 50;
/// How long bodies Kite could not hand over (its mail storage was out of reach) wait before they are asked for again.
const BODIES_LATER: Duration = Duration::from_secs(10 * 60);
/// How long the plain text of a formatted mail stands in before the whole mail is asked for again, try by try; after the
/// last one the text stays. The app counts this from its start, so a try is never used up by starting it.
const STAND_IN_DELAYS: [Duration; STAND_IN_TRIES as usize] = [
	Duration::from_secs(10 * 60),
	Duration::from_secs(60 * 60),
	Duration::from_secs(6 * 60 * 60),
	Duration::from_secs(24 * 60 * 60),
];
/// The method error that asks to try again later (RFC 8620, section 3.6.2).
const SERVER_UNAVAILABLE: &str = "serverUnavailable";
/// How often one batch is split to find the bodies that are to be had beside those Kite cannot hand over now.
const BODY_SPLITS: usize = 16;
/// The offline window, per list: this many messages or this many days, whichever holds more.
pub const OFFLINE_MESSAGES: i64 = 5_000;
pub const OFFLINE_DAYS: i64 = 90;
/// Lists per request (two calls each, within Kite's 32 calls per request).
pub const LISTS_PER_REQUEST: usize = 16;
/// How often the server is asked for changes while nothing else asks.
pub const POLL_INTERVAL: Duration = Duration::from_secs(60);
/// How long the Dock badge's number goes unread at most ([`Engine::read_badge`]): it is read again once mail changed,
/// and otherwise only after this, for what changes it without a change to mail (a snooze that runs out).
pub const BADGE_REFRESH: Duration = Duration::from_secs(15 * 60);

/// The read mark and the place each message the outbox still holds a change for started from, by its id.
type UnsentChanges = HashMap<String, (Option<bool>, Option<String>)>;
const MAX_BACKOFF: Duration = Duration::from_secs(300);

/// The Email state `Email/changes` starts from.
pub const EMAIL_STATE: &str = "email_state";
/// The Mailbox/get state: Kite's per-mailbox revisions, compared by the revision fallback.
pub const MAILBOX_STATE: &str = "mailbox_state";
/// The most mail (by the server's sizes) one body request asks for.
pub const BODY_BYTES: i64 = 8 * 1024 * 1024;
/// How many messages the server's search fill-in asks for.
pub const SERVER_SEARCH_LIMIT: usize = 100;
/// How long a domain task waits after its first failure (doubling, at most [`MAX_BACKOFF`]).
const DOMAIN_BACKOFF: Duration = Duration::from_secs(5);
/// While a module is gone (off, or its scope refused), the session is read again this often, at a poll, to see
/// whether it came back.
pub const MODULE_RECHECK: Duration = Duration::from_secs(15 * 60);

/// What the UI asks the engine to do.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SyncCommand {
	/// Ask the server for changes now (the person asked, the window came forward, the Mac woke): mail and every
	/// domain task run as at a poll.
	SyncNow,
	/// The server said the mail changed (the realtime socket's `revision` or `agent_draft`): mail's changes are read
	/// now (once a backoff after a failure is over), and nothing else.
	MailChanged,
	/// The server announced a message delivered (the realtime socket's `new_message`, with its id): mail's changes are
	/// read as for [`SyncCommand::MailChanged`], and the message is told ([`SyncEvent::NewMail`]) once it is here,
	/// unread and in neither Spam nor Trash. This is the web's rule: it tells exactly the messages the hub announces,
	/// and the server announces none the Screener holds or shows as a new sender, no spam or trash and nothing already
	/// read where it came from. Mail that arrives otherwise (a sync, approval in the Screener) is never told.
	NewMessage(String),
	/// Whether the realtime socket is open. While it is, its word replaces mail's poll (PLAN.md 2.3, step 4: no
	/// polling while the socket is open); the domains keep their own timers. When it opens, mail's changes are read
	/// once (after any backoff), since nothing was announced while it was closed.
	Live(bool),
	/// A conversation was opened: fetch its bodies first, then inline its `cid:` images.
	Open(i64),
	/// Mark a conversation's messages read (the UI already shows them read).
	MarkRead(i64),
	/// A triage action on conversations (their keys), made here at once and queued for the server. With a token it
	/// can be undone ([`SyncCommand::Undo`]), and [`SyncEvent::Applied`] says when it is in the store.
	Mail {
		conversations: Vec<i64>,
		action: MailAction,
		token: Option<String>,
		/// The messages the person confirmed (a deletion for good is asked first, about what the conversation held
		/// then): the action touches none other, so mail that came in after the question is never deleted with it.
		/// A deletion for good without it does nothing.
		confirmed: Option<Vec<String>>,
	},
	/// A triage action on the conversation one message is in now (a notification's Archive or Mark as read,
	/// [`crate::new_mail`]), without Undo. Nothing happens when the message is no longer here.
	MessageAction {
		message_id: String,
		action: MailAction,
	},
	/// Undo the triage action made with this token.
	Undo(String),
	/// Load a conversation's remote images through Kite's proxy.
	LoadImages(i64),
	/// Pause or resume background work (backfill and bodies); what the person asks for still runs.
	SetPaused(bool),
	/// Ask the server what matches a search (the fill-in after 250 ms without typing, PLAN.md 3.1), within one
	/// mailbox (its key) or every one, and within one folder (`spam`, `trash`) or every folder but those two, as
	/// the local search. Messages it finds that are not here are fetched; the answer is [`SyncEvent::SearchHits`].
	/// Only the newest search waits: an older one not yet sent is dropped.
	Search {
		generation: u64,
		text: String,
		mailbox_key: Option<i64>,
		folder: Option<String>,
	},
	/// A command for another domain's sync ([`DomainSync::name`]).
	Domain {
		domain: &'static str,
		command: Value,
	},
	Shutdown,
}

/// What the engine tells the UI.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SyncEvent {
	Status(SyncStatus),
	/// The store changed: read the list and counts again.
	Changed,
	/// The bodies of an opened conversation are in the store.
	BodiesReady(i64),
	/// Mail that came in since the last sync, to tell the person about ([`crate::new_mail`]); sent after the
	/// `Changed` that put it in the store.
	NewMail(Vec<NewMail>),
	/// The triage action made with this token is in the store (or changed nothing): read the list and counts again.
	Applied(String),
	/// Something about mail the person is told ([`mail_notice`]: a change the server refused, a sign-in that may
	/// only read, an undo that came too late).
	MailNotice(Value),
	/// Images of a conversation, by their source in the HTML, as `data:` URIs.
	Images {
		conversation_key: i64,
		remote: bool,
		images: HashMap<String, String>,
		failed: usize,
	},
	/// The sign-in ended (revoked, expired): the account must sign in again. The engine has stopped.
	SignedOut(String),
	/// The engine could not start (its cache or outbox would not open) and has stopped; the account must be started
	/// again once the cause is gone.
	Stopped(String),
	/// A domain's module is gone: the session no longer offers it (turned off for this person), or a request was
	/// refused for lack of its own scope (a 403 `insufficient_scope`). It leaves the rail and its data here is wiped;
	/// the session is read again every [`MODULE_RECHECK`] to see whether it came back.
	ModuleHidden(&'static str),
	/// A module that was gone is offered again (turned back on, or a new grant): it comes back to the rail.
	ModuleShown(&'static str),
	/// Something a domain tells the person (a change that could not be saved, invitations that may not have gone
	/// out): its own JSON, which its view reads.
	DomainNotice(&'static str, Value),
	/// A domain's own data changed (its view and rail count read it again).
	DomainChanged(&'static str),
	/// The server's answer to [`SyncCommand::Search`]: the ids of the messages it found, newest first (at most
	/// [`SERVER_SEARCH_LIMIT`]), every one of them in the store now. Empty when it could not be asked (offline, or
	/// it refused the query).
	SearchHits {
		generation: u64,
		ids: Vec<String>,
	},
}

/// What the status line says.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SyncStatus {
	/// A request is out.
	pub syncing: bool,
	/// Nothing has been synced yet.
	pub first_sync: bool,
	/// Why the last attempt failed, while it keeps failing.
	pub offline: Option<String>,
	/// When the server was last read completely (Unix seconds).
	pub last_synced: Option<i64>,
	/// Background work is paused (Low Power Mode, battery).
	pub paused: bool,
	/// Mail changes waiting in the outbox for the server.
	pub waiting: i64,
	/// This sign-in may only read mail (no `mail:organize`, or a read-only session): the view offers no action that
	/// changes it, since the server would refuse every one.
	pub read_only: bool,
}

/// What the engine needs to run.
pub struct EngineConfig {
	/// The Kite origin (`https://mail.example.com`).
	pub server: String,
	pub session_url: String,
	pub database: PathBuf,
	pub outbox: PathBuf,
	pub transport: Arc<dyn Transport>,
	pub credentials: Arc<dyn Credentials>,
	pub poll_interval: Duration,
	/// Never reach the server: only local changes (the demo account and the smoke run).
	pub offline: bool,
	/// The other domains' sync tasks (calendar, drive), run on this thread with the same client and outbox.
	pub domains: Vec<Box<dyn DomainSync>>,
}

/// Another domain's sync (PLAN.md 7.7: calendar and drive): it runs on the engine's thread, with the engine's JMAP
/// client (one token, one session) and the one outbox (its own `kind`s), after mail's urgent work and before mail's
/// background work.
pub trait DomainSync: Send {
	/// Its name in logs, in [`SyncCommand::Domain`] and [`SyncEvent::ModuleHidden`], and its outbox domain (the
	/// part of its action kinds before the dot).
	fn name(&self) -> &'static str;
	/// The prefix of its own scopes (`calendar:`): a 403 for a missing scope with this prefix hides the module, one
	/// for any other scope (`mail:send` for an invitation) is the task's to handle.
	fn scope_prefix(&self) -> &'static str;
	/// Once, before its first step or command (read its state; its tables come with the shared migrations).
	fn start(&mut self, _context: &mut DomainContext<'_>) -> Outcome<()> {
		Ok(())
	}
	/// Whether the session offers it now (a module turned off for the person is not listed). A domain that is not
	/// available is not stepped, its data is wiped ([`DomainSync::forget`]) and its module leaves the rail until a
	/// later session offers it again.
	fn available(&self, _client: &JmapClient) -> bool {
		true
	}
	/// Wipes what the domain keeps here (its tables, its state, its waiting actions): its module is gone for this
	/// sign-in, and what it held must not stay readable on this Mac.
	fn forget(&mut self, _context: &mut DomainContext<'_>) -> Outcome<()> {
		Ok(())
	}
	/// One unit of work, most urgent first. `context.due` is set once per poll (and when a sync is asked for).
	/// False when there is nothing to do until then. An error backs this task off alone.
	fn step(&mut self, context: &mut DomainContext<'_>) -> Outcome<bool>;
	/// A command the UI sent to this domain (an edit: write it locally and queue it in the outbox).
	fn handle(&mut self, command: Value, context: &mut DomainContext<'_>) -> Outcome<()>;
}

/// What a domain task works with: the account's client, its cache's write connection (where the domain's tables
/// are), the one outbox, and how to tell the UI.
pub struct DomainContext<'a> {
	/// None while there is no session (offline, the demo, before the first connect): work that needs the server
	/// waits, local edits do not.
	pub client: Option<&'a JmapClient>,
	pub db: &'a rusqlite::Connection,
	pub outbox: &'a Outbox,
	pub notify: &'a Notify,
	/// Background work waits (Low Power Mode, a low battery).
	pub paused: bool,
	/// The poll interval has passed, or a sync was asked for.
	pub due: bool,
	/// Unix seconds, for the outbox.
	pub now: i64,
}

/// A domain task and how it is doing.
struct Domain {
	task: Box<dyn DomainSync>,
	started: bool,
	/// Its scope was refused, at this moment: it rests until the session was read again after
	/// [`MODULE_RECHECK`].
	refused_at: Option<Instant>,
	/// Whether the session offered it when last looked (None before the first look).
	shown: Option<bool>,
	retry_at: Option<Instant>,
	backoff: Duration,
	/// The session was read again for this task's last 404.
	session_reread: bool,
	/// A poll came while the task was backing off: its next step is told it is due.
	due: bool,
}

pub type Notify = Arc<dyn Fn(SyncEvent) + Send + Sync>;

/// Why a step failed.
#[derive(Debug)]
pub enum SyncError {
	Jmap(JmapError),
	Store(rusqlite::Error),
	Open(OpenError),
}

impl std::fmt::Display for SyncError {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		match self {
			SyncError::Jmap(error) => write!(f, "{error}"),
			SyncError::Store(error) => write!(f, "the local store failed: {error}"),
			SyncError::Open(error) => write!(f, "the local store could not be opened: {error}"),
		}
	}
}

impl std::error::Error for SyncError {}

impl From<JmapError> for SyncError {
	fn from(error: JmapError) -> Self {
		SyncError::Jmap(error)
	}
}

impl From<rusqlite::Error> for SyncError {
	fn from(error: rusqlite::Error) -> Self {
		SyncError::Store(error)
	}
}

impl SyncError {
	fn signed_out(&self) -> Option<String> {
		match self {
			SyncError::Jmap(JmapError::Auth(AuthError::SignedOut(detail))) => Some(detail.clone()),
			SyncError::Jmap(JmapError::Status(401, detail)) => Some(detail.clone()),
			_ => None,
		}
	}
}

pub type Outcome<T> = std::result::Result<T, SyncError>;

/// The running engine, from the UI's side.
pub struct SyncHandle {
	commands: Sender<SyncCommand>,
	thread: Option<JoinHandle<()>>,
	/// The realtime socket, which sends the engine commands when the server says something changed.
	realtime: Option<Realtime>,
}

impl SyncHandle {
	pub fn send(&self, command: SyncCommand) {
		let _ = self.commands.send(command);
	}

	/// A sender of commands for a view that outlives no account (each view of an account holds one).
	pub fn sender(&self) -> Sender<SyncCommand> {
		self.commands.clone()
	}

	/// Stops the engine and waits for it (at most one request's timeout).
	pub fn stop(mut self) {
		if let Some(realtime) = self.realtime.take() {
			realtime.stop();
		}
		let _ = self.commands.send(SyncCommand::Shutdown);
		if let Some(thread) = self.thread.take() {
			let _ = thread.join();
		}
	}
}

impl Drop for SyncHandle {
	fn drop(&mut self) {
		// Never wait here: the UI may be dropping it. The thread ends after its current request.
		let _ = self.commands.send(SyncCommand::Shutdown);
	}
}

/// Starts the engine on a thread of its own, and for a server its realtime socket ([`crate::realtime`]).
pub fn spawn(config: EngineConfig, notify: Notify) -> std::io::Result<SyncHandle> {
	let (commands, receiver) = mpsc::channel();
	let realtime = if config.offline {
		None
	} else {
		Realtime::spawn(&config.server, config.credentials.clone(), commands.clone())
			.map_err(|error| eprintln!("kite-sync: no realtime socket: {error}"))
			.ok()
	};
	let thread = std::thread::Builder::new().name("kite-sync".into()).spawn(move || {
		// A panic here must not leave the account looking alive with nothing syncing it: it is reported like a
		// failure to start, and the app starts the account again later.
		let run =
			std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| match Engine::open(config, notify.clone()) {
				Ok(mut engine) => engine.run(&receiver),
				Err(error) => notify(SyncEvent::Stopped(error.to_string())),
			}));
		if let Err(panic) = run {
			let detail = panic
				.downcast_ref::<&str>()
				.map(|text| text.to_string())
				.or_else(|| panic.downcast_ref::<String>().cloned())
				.unwrap_or_default();
			notify(SyncEvent::Stopped(format!("the sync stopped unexpectedly {detail}").trim_end().to_string()));
		}
	})?;
	Ok(SyncHandle { commands, thread: Some(thread), realtime })
}

/// The first of `waiting` (ids with their sizes), up to [`BODY_BYTES`] of mail and always at least one message.
fn one_batch(waiting: Vec<(String, i64)>) -> Vec<String> {
	let mut bytes = 0;
	waiting
		.into_iter()
		.enumerate()
		.take_while(|(index, (_, size))| {
			bytes += size.max(&0);
			*index == 0 || bytes <= BODY_BYTES
		})
		.map(|(_, (id, _))| id)
		.collect()
}

fn now() -> i64 {
	std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_secs() as i64)
}

/// One list's page as the server gave it.
struct Page {
	list: SyncList,
	ids: Vec<String>,
	emails: Vec<EmailSummary>,
}

/// Where a page starts.
enum Start {
	Position(usize),
	/// After this message (an `Email/query` anchor).
	After(String),
}

enum PageResult {
	Page(Page),
	/// The anchor is no longer in the list (deleted or moved).
	AnchorGone(SyncList),
}

impl PageResult {
	fn pages(results: Vec<PageResult>) -> Vec<Page> {
		results
			.into_iter()
			.filter_map(|result| match result {
				PageResult::Page(page) => Some(page),
				PageResult::AnchorGone(_) => None,
			})
			.collect()
	}
}

pub struct Engine {
	config: EngineConfig,
	notify: Notify,
	store: Store,
	outbox: Outbox,
	client: Option<JmapClient>,
	can_organize: bool,
	paused: bool,
	/// Mail's changes are to be read: at the start, at a poll while the realtime socket is closed, at its word, and
	/// after a failure.
	mail_due: bool,
	/// The poll is due: the domains' tasks get their turn ([`DomainContext::due`]).
	poll_due: bool,
	/// When the next poll comes.
	next_poll: Instant,
	/// No sync before this: the backoff after a failure (now, once the person or the socket asks).
	sync_at: Instant,
	backoff: Duration,
	/// The realtime socket is open ([`SyncCommand::Live`]): mail is not polled.
	live: bool,
	/// A round of checks of held mail is under way ([`RECONCILE_FROM`]): mail is polled to go on with it, also while
	/// the socket is open, since no word comes for it.
	reconciling: bool,
	/// Messages the hub announced ([`SyncCommand::NewMessage`]) and not yet here, oldest first, with when: told once a
	/// sync brings them, forgotten after [`ANNOUNCED_FOR`] (a message this account does not hold never comes).
	announced: VecDeque<(String, Instant)>,
	/// The messages told lately, oldest first, so an announcement heard twice is told once.
	told: VecDeque<String>,
	/// The mail state ([`EMAIL_STATE`]) the Dock badge was last read at: read again once a sync moves it.
	badge_state: Option<String>,
	/// When the Dock badge is read again with no change to mail ([`BADGE_REFRESH`]).
	badge_at: Instant,
	/// Single messages whose body request timed out once: a second time marks the body unavailable.
	body_timeouts: HashSet<String>,
	/// When the bodies Kite could not hand over just now are asked for again ([`BODIES_LATER`]); none while none wait.
	bodies_later_at: Option<Instant>,
	/// When bodies whose text stands in are asked for again, and at which step; none while there are none.
	stand_ins_at: Option<(Instant, i64)>,
	/// Whether the cache was asked for such bodies since the start; from then on `stand_ins_at` says it.
	stand_ins_known: bool,
	/// Bodies left for later are being asked for again: an open conversation shows their preview, so it hears of them.
	late_bodies: bool,
	opened: VecDeque<i64>,
	remote_images: VecDeque<i64>,
	/// The search the server is to be asked.
	search: Option<PendingSearch>,
	/// Triage actions that can be undone, the newest last.
	undo: VecDeque<MailUndo>,
	/// Messages whose waiting changes the server refused for good: read again from the server, to show its state.
	refetch: Vec<String>,
	/// Unix seconds until which no mail change is sent: the server answered 429 (counted from its answer, and kept
	/// whatever happens to the waiting changes meanwhile).
	mail_pause_until: i64,
	domains: Vec<Domain>,
	/// When the JMAP session was last read (connect), for [`MODULE_RECHECK`].
	session_read_at: Option<Instant>,
	status: SyncStatus,
	stop: bool,
	/// Tests: stop right after the cache's write of an action, as if the app ended before the outbox's.
	#[cfg(test)]
	stop_after_cache: bool,
}

impl Engine {
	pub fn open(mut config: EngineConfig, notify: Notify) -> Outcome<Engine> {
		let store = Store::open_cache(&config.database).map_err(SyncError::Open)?;
		let outbox = Outbox::open(&config.outbox)?;
		let first_sync = store.sync_value(MAILBOX_STATE)?.is_none() || store.sync_value(EMAIL_STATE)?.is_none();
		let domains = std::mem::take(&mut config.domains)
			.into_iter()
			.map(|task| Domain {
				task,
				started: false,
				refused_at: None,
				shown: None,
				retry_at: None,
				backoff: DOMAIN_BACKOFF,
				session_reread: false,
				due: false,
			})
			.collect();
		let last_synced = store.sync_value("last_synced")?.and_then(|value| value.parse().ok());
		let waiting = outbox.count("mail")?;
		// Messages to read again that a run before this one did not get to, and those whose change the cache showed
		// before the run ended without the outbox holding it.
		let mut refetch = store
			.sync_value(REFETCH)?
			.and_then(|value| serde_json::from_str::<Vec<String>>(&value).ok())
			.unwrap_or_default();
		let unqueued = store.unqueued()?;
		if !unqueued.is_empty() {
			for id in unqueued {
				if !refetch.contains(&id) {
					refetch.push(id);
				}
			}
			let transaction = store.conn.unchecked_transaction()?;
			store.set_sync_value(REFETCH, &json!(refetch).to_string())?;
			store.clear_sync_values(UNQUEUED)?;
			transaction.commit()?;
		}
		// The watermark of an earlier build, which told mail by its time.
		store.clear_sync_values("new_mail_after")?;
		// Known from the token's scopes before the session is read (which may add that it is read-only).
		let read_only = !config.offline && !config.credentials.scopes().iter().any(|scope| scope == ORGANIZE_SCOPE);
		let poll_interval = config.poll_interval;
		let reconciling = store.sync_value(RECONCILE_FROM)?.is_some();
		Ok(Engine {
			config,
			notify,
			store,
			outbox,
			client: None,
			can_organize: false,
			paused: false,
			mail_due: true,
			poll_due: true,
			next_poll: Instant::now() + poll_interval,
			sync_at: Instant::now(),
			backoff: Duration::from_secs(5),
			live: false,
			reconciling,
			announced: VecDeque::new(),
			told: VecDeque::new(),
			badge_state: None,
			badge_at: Instant::now(),
			body_timeouts: HashSet::new(),
			// Bodies left for later by a run of the app before this one are asked for again at once.
			bodies_later_at: Some(Instant::now()),
			stand_ins_at: None,
			stand_ins_known: false,
			late_bodies: false,
			opened: VecDeque::new(),
			remote_images: VecDeque::new(),
			search: None,
			undo: VecDeque::new(),
			refetch,
			mail_pause_until: 0,
			domains,
			session_read_at: None,
			status: SyncStatus { first_sync, last_synced, waiting, read_only, ..SyncStatus::default() },
			stop: false,
			#[cfg(test)]
			stop_after_cache: false,
		})
	}

	pub fn store(&self) -> &Store {
		&self.store
	}

	/// Whether this sign-in may change mail, also in the status the view reads.
	fn set_can_organize(&mut self, can_organize: bool) {
		self.can_organize = can_organize;
		self.set_status(|status| status.read_only = !can_organize);
	}

	fn set_status(&mut self, change: impl FnOnce(&mut SyncStatus)) {
		let before = self.status.clone();
		change(&mut self.status);
		if self.status != before {
			(self.notify)(SyncEvent::Status(self.status.clone()));
		}
	}

	pub fn run(&mut self, commands: &Receiver<SyncCommand>) {
		// What is known before connecting (a token without `mail:organize` is read-only), before any command.
		(self.notify)(SyncEvent::Status(self.status.clone()));
		while !self.stop {
			while let Ok(command) = commands.try_recv() {
				self.handle(command);
			}
			if self.stop {
				break;
			}
			match self.step() {
				Ok(true) => continue,
				// Nothing to do: a good moment to write the WAL back (`Store::checkpoint`).
				Ok(false) => self.checkpoint(),
				Err(error) => {
					if let Some(detail) = error.signed_out() {
						(self.notify)(SyncEvent::SignedOut(detail));
						return;
					}
					self.client = None;
					let message = error.to_string();
					self.set_status(|status| {
						status.syncing = false;
						status.offline = Some(message);
					});
					self.sync_at = Instant::now() + self.backoff;
					self.mail_due = true;
					self.poll_due = true;
					self.backoff = (self.backoff * 2).min(MAX_BACKOFF);
				}
			}
			if self.config.offline {
				// Nothing to poll: sleep until the UI asks for something (or the channel closes).
				match commands.recv() {
					Ok(command) => self.handle(command),
					Err(_) => self.stop = true,
				}
				continue;
			}
			let wake = self.next_wake();
			let wait = wake.saturating_duration_since(Instant::now());
			match commands.recv_timeout(wait) {
				Ok(command) => self.handle(command),
				Err(RecvTimeoutError::Timeout) => self.tick(),
				Err(RecvTimeoutError::Disconnected) => self.stop = true,
			}
		}
	}

	pub fn handle(&mut self, command: SyncCommand) {
		match command {
			SyncCommand::SyncNow => {
				self.mail_due = true;
				self.poll_due = true;
				self.sync_at = Instant::now();
				self.next_poll = Instant::now() + self.config.poll_interval;
				for domain in &mut self.domains {
					domain.retry_at = None;
				}
			}
			// A word never cuts a backoff short (`sync_at`): only the person does ([`SyncCommand::SyncNow`]).
			SyncCommand::MailChanged => self.mail_due = true,
			SyncCommand::NewMessage(id) => {
				self.mail_due = true;
				if !self.told.contains(&id) && !self.announced.iter().any(|(other, _)| *other == id) {
					if self.announced.len() == ANNOUNCED_MOST {
						self.announced.pop_front();
					}
					self.announced.push_back((id, Instant::now()));
				}
			}
			SyncCommand::Live(live) => {
				if live && !self.live {
					// Nothing was announced while it was closed.
					self.mail_due = true;
				}
				self.live = live;
			}
			SyncCommand::MessageAction { message_id, action } => {
				if let Err(error) = self.message_action(&message_id, &action) {
					eprintln!("kite-sync: an action from a notification failed: {error}");
				}
			}
			SyncCommand::Open(key) => {
				self.opened.retain(|other| *other != key);
				self.opened.push_front(key);
			}
			SyncCommand::MarkRead(key) => {
				if let Err(error) = self.mark_read(key) {
					eprintln!("kite-sync: marking read failed: {error}");
				}
			}
			SyncCommand::Mail { conversations, action, token, confirmed } => {
				if let Err(error) = self.mail_action(&conversations, &action, token, confirmed.as_deref()) {
					eprintln!("kite-sync: a mail action failed: {error}");
				}
			}
			SyncCommand::Undo(token) => {
				if let Err(error) = self.take_back(&token) {
					eprintln!("kite-sync: undo failed: {error}");
				}
			}
			SyncCommand::LoadImages(key) => {
				if !self.remote_images.contains(&key) {
					self.remote_images.push_back(key);
				}
			}
			SyncCommand::SetPaused(paused) => {
				self.paused = paused;
				self.set_status(|status| status.paused = paused);
			}
			SyncCommand::Search { generation, text, mailbox_key, folder } => {
				self.search = Some(PendingSearch { generation, text, mailbox_key, folder, attempts: 0 })
			}
			SyncCommand::Domain { domain, command } => {
				let now = now();
				let Some(state) = self.domains.iter_mut().find(|state| state.task.name() == domain) else { return };
				let mut context = DomainContext {
					client: self.client.as_ref(),
					db: &self.store.conn,
					outbox: &self.outbox,
					notify: &self.notify,
					paused: self.paused,
					due: false,
					now,
				};
				let result = (|| {
					if !state.started {
						state.task.start(&mut context)?;
						state.started = true;
					}
					state.task.handle(command, &mut context)
				})();
				if let Err(error) = result {
					eprintln!("kite-sync: {domain}: {error}");
				}
			}
			SyncCommand::Shutdown => self.stop = true,
		}
	}

	/// One unit of work, most urgent first. False when there is nothing to do until the next poll.
	pub fn step(&mut self) -> Outcome<bool> {
		if self.config.offline {
			// Everything is local: what was opened is there, remote images have nowhere to come from, and the
			// local search already has every message there is.
			if let Some(search) = self.search.take() {
				(self.notify)(SyncEvent::SearchHits { generation: search.generation, ids: Vec::new() });
				return Ok(true);
			}
			if let Some(key) = self.opened.pop_front() {
				(self.notify)(SyncEvent::BodiesReady(key));
				return Ok(true);
			}
			if let Some(key) = self.remote_images.pop_front() {
				let images = HashMap::new();
				(self.notify)(SyncEvent::Images { conversation_key: key, remote: true, images, failed: 0 });
				return Ok(true);
			}
			return self.step_domains(false);
		}
		if self.client.is_none() {
			self.connect()?;
		}
		// The person is waiting for this one.
		if let Some(search) = self.search.take() {
			if let Err(error) = self.server_search(&search) {
				// Asked again once the engine is back (unless a newer search came meanwhile), a few times; then
				// the search ends with what the cache has.
				if search.attempts + 1 < SEARCH_ATTEMPTS {
					if self.search.is_none() {
						self.search = Some(PendingSearch { attempts: search.attempts + 1, ..search });
					}
				} else {
					(self.notify)(SyncEvent::SearchHits { generation: search.generation, ids: Vec::new() });
				}
				return Err(error);
			}
			return Ok(true);
		}
		if (self.mail_due || self.poll_due) && Instant::now() >= self.sync_at {
			self.sync_due()?;
			return Ok(true);
		}
		if self.flush_outbox()? {
			return Ok(true);
		}
		if !self.refetch.is_empty() {
			// What the server has of changes it refused, so the list shows its state again. The note in the cache
			// goes only once that state is stored.
			let ids = std::mem::take(&mut self.refetch);
			let fetched = self.get_and_apply(&ids);
			if fetched.is_err() {
				self.refetch = ids;
			}
			fetched?;
			// The list shows the repaired state even when the note cannot be written (it is fetched again then).
			(self.notify)(SyncEvent::Changed);
			self.store_refetch()?;
			return Ok(true);
		}
		if let Some(key) = self.opened.pop_front() {
			self.open_conversation(key)?;
			return Ok(true);
		}
		if let Some(key) = self.remote_images.pop_front() {
			self.load_images(key, true)?;
			return Ok(true);
		}
		if self.step_domains(false)? {
			return Ok(true);
		}
		if self.paused {
			return Ok(false);
		}
		if self.backfill()? {
			return Ok(true);
		}
		if self.bodies_later_at.is_some_and(|at| at <= Instant::now()) {
			self.bodies_later_at = None;
			self.late_bodies = self.store.retry_later_bodies()? > 0;
		}
		let waiting = self.store.messages_without_body_sized(BODY_BATCH as i64)?;
		if !waiting.is_empty() {
			let ids = one_batch(waiting);
			// Once some were left for later, a batch in the background waits whole instead of being split again.
			let splits = if self.bodies_later_at.is_none() { BODY_SPLITS } else { 0 };
			let fetched = self.fetch_bodies(&ids, splits);
			// Also when a later part of the batch failed: what came before it is stored.
			if self.late_bodies {
				(self.notify)(SyncEvent::Changed);
			}
			fetched?;
			return Ok(true);
		}
		self.late_bodies = false;
		self.retry_stand_ins()
	}

	/// Asks again for whole mails whose plain text stands in, once their time has come. False when none is due.
	fn retry_stand_ins(&mut self) -> Outcome<bool> {
		if !std::mem::replace(&mut self.stand_ins_known, true) {
			// Those an earlier run of the app left.
			self.plan_stand_ins()?;
		}
		let Some((_, step)) = self.stand_ins_at.filter(|(at, _)| *at <= Instant::now()) else { return Ok(false) };
		let ids = one_batch(self.store.stand_ins_sized(step, BODY_BATCH as i64)?);
		if ids.is_empty() {
			self.stand_ins_at = None;
			self.plan_stand_ins()?;
			return Ok(false);
		}
		let arrived = self.fetch_bodies(&ids, 0)?;
		// Every answer counts, also that there is none, so this ends.
		self.store.count_stand_in_try(&ids, step)?;
		if !arrived.is_empty() {
			(self.notify)(SyncEvent::Changed);
		}
		Ok(true)
	}

	/// Sets the time of the next [`Engine::retry_stand_ins`], unless an earlier one is set.
	fn plan_stand_ins(&mut self) -> Outcome<()> {
		let Some(step) = self.store.stand_in_step()? else { return Ok(()) };
		let at = Instant::now() + STAND_IN_DELAYS[step as usize];
		if self.stand_ins_at.is_none_or(|(planned, _)| at < planned) {
			self.stand_ins_at = Some((at, step));
		}
		Ok(())
	}

	/// When the loop must look again without a command: the next poll, a domain's retry, or an outbox action
	/// coming due (a postponed or refused one).
	fn next_wake(&self) -> Instant {
		let mut wake = self.next_poll;
		// Without a connection they wait for the next try to connect, whose backoff they must not cut short.
		if !self.paused && self.client.is_some() {
			for at in [self.bodies_later_at, self.stand_ins_at.map(|(at, _)| at)].into_iter().flatten() {
				// Only a moment still to come: one already due waits for the next step that reaches it.
				if at > Instant::now() {
					wake = wake.min(at);
				}
			}
		}
		if self.mail_due || self.poll_due {
			wake = wake.min(self.sync_at);
		}
		let instant = Instant::now();
		let seconds = now();
		let mut domains = vec!["mail"];
		for domain in &self.domains {
			if domain.refused_at.is_some() || domain.shown == Some(false) {
				continue;
			}
			if let Some(at) = domain.retry_at {
				wake = wake.min(at);
			}
			domains.push(domain.task.name());
		}
		for domain in domains {
			// Only a moment still to come: one already due was offered to the step just now, which had no use for it.
			if let Ok(Some(due)) = self.outbox.next_due(domain)
				&& due > seconds
			{
				wake = wake.min(instant + Duration::from_secs((due - seconds) as u64));
			}
		}
		wake
	}

	/// Runs the other domains' tasks: one step of the first that has work (`due` false), or a step of each (`due`,
	/// at a poll). True when one did work.
	///
	/// A task's error is its own: it backs off alone and mail goes on, except a sign-out, which is the whole
	/// account's. A 403 for a missing scope of the task's own, or a session that no longer offers it, hides its
	/// module and wipes its data; at a poll [`MODULE_RECHECK`] later the session is read again, and a module offered
	/// again comes back ([`SyncEvent::ModuleShown`]). A 404 reads the JMAP session again (the routes may have moved,
	/// or the module was turned off) before the task's next try.
	fn step_domains(&mut self, due: bool) -> Outcome<bool> {
		let mut worked = false;
		let mut reread_session = false;
		let mut recheck = false;
		let instant = Instant::now();
		let session_read_at = self.session_read_at;
		for index in 0..self.domains.len() {
			let domain = &mut self.domains[index];
			if let Some(refused_at) = domain.refused_at {
				// Refused its scope: it tries again once the session was read after a while (a new grant shows there).
				let rested = instant.duration_since(refused_at) >= MODULE_RECHECK;
				if !(rested && session_read_at.is_some_and(|read| read > refused_at)) {
					recheck |= due && rested;
					continue;
				}
			}
			if let Some(client) = self.client.as_ref() {
				let available = domain.task.available(client);
				if !available {
					if domain.shown != Some(false) {
						domain.shown = Some(false);
						eprintln!("kite-sync: {} is not offered: hidden", domain.task.name());
						let mut context = DomainContext {
							client: self.client.as_ref(),
							db: &self.store.conn,
							outbox: &self.outbox,
							notify: &self.notify,
							paused: self.paused,
							due: false,
							now: now(),
						};
						if let Err(error) = domain.task.forget(&mut context) {
							eprintln!("kite-sync: {}: forgetting failed: {error}", domain.task.name());
						}
						(self.notify)(SyncEvent::ModuleHidden(domain.task.name()));
					}
					recheck |= due;
					continue;
				}
				if domain.shown == Some(false) && domain.refused_at.is_none() {
					(self.notify)(SyncEvent::ModuleShown(domain.task.name()));
				}
				domain.shown = Some(true);
			}
			// A poll is owed to a task that was backing off until it gets one.
			domain.due |= due;
			if domain.retry_at.is_some_and(|at| instant < at) {
				continue;
			}
			let mut context = DomainContext {
				client: self.client.as_ref(),
				db: &self.store.conn,
				outbox: &self.outbox,
				notify: &self.notify,
				paused: self.paused,
				due: domain.due,
				now: now(),
			};
			let result = (|| {
				if !domain.started {
					domain.task.start(&mut context)?;
					domain.started = true;
				}
				domain.task.step(&mut context)
			})();
			match result {
				Ok(did) => {
					if domain.refused_at.take().is_some() {
						eprintln!("kite-sync: {} is allowed again", domain.task.name());
						(self.notify)(SyncEvent::ModuleShown(domain.task.name()));
					}
					domain.due = false;
					domain.retry_at = None;
					domain.backoff = DOMAIN_BACKOFF;
					domain.session_reread = false;
					worked |= did;
					if did && !due {
						break;
					}
				}
				Err(error) if error.signed_out().is_some() => return Err(error),
				Err(SyncError::Jmap(JmapError::InsufficientScope(scopes)))
					if scopes.iter().any(|scope| scope.starts_with(domain.task.scope_prefix())) =>
				{
					eprintln!("kite-sync: {} hidden: missing {}", domain.task.name(), scopes.join(" "));
					let first = domain.refused_at.is_none();
					domain.refused_at = Some(instant);
					if first {
						let mut context = DomainContext {
							client: self.client.as_ref(),
							db: &self.store.conn,
							outbox: &self.outbox,
							notify: &self.notify,
							paused: self.paused,
							due: false,
							now: now(),
						};
						if let Err(error) = domain.task.forget(&mut context) {
							eprintln!("kite-sync: {}: forgetting failed: {error}", domain.task.name());
						}
						(self.notify)(SyncEvent::ModuleHidden(domain.task.name()));
					}
				}
				Err(SyncError::Jmap(JmapError::Status(404, _))) if !domain.session_reread => {
					domain.session_reread = true;
					reread_session = true;
				}
				Err(error) => {
					eprintln!("kite-sync: {}: {error}", domain.task.name());
					domain.retry_at = Some(instant + domain.backoff);
					domain.backoff = (domain.backoff * 2).min(MAX_BACKOFF);
				}
			}
		}
		// A module that is gone: the session is read again now and then, to see it come back.
		let stale = self.session_read_at.is_none_or(|at| instant.duration_since(at) >= MODULE_RECHECK);
		if (reread_session || (recheck && stale)) && !self.config.offline {
			// The next step connects again, which reads the session before anything else is sent.
			self.client = None;
		}
		Ok(worked)
	}

	fn client(&self) -> &JmapClient {
		self.client.as_ref().expect("connected before use")
	}

	fn connect(&mut self) -> Outcome<()> {
		self.set_status(|status| status.syncing = true);
		let client = JmapClient::connect(
			self.config.transport.clone(),
			self.config.credentials.clone(),
			&self.config.session_url,
		)?;
		self.store.save_account(&self.config.server, &client.session)?;
		self.set_can_organize(
			!client.session.read_only && self.config.credentials.scopes().iter().any(|scope| scope == ORGANIZE_SCOPE),
		);
		self.client = Some(client);
		self.session_read_at = Some(Instant::now());
		Ok(())
	}

	fn lists_per_request(&self) -> usize {
		(self.client().session.max_calls / 2).clamp(1, LISTS_PER_REQUEST)
	}

	/// Reads every JMAP Mailbox: the mailboxes, the Mailbox state they were read at, and the Email state then.
	fn read_mailboxes(&self) -> Outcome<Mailboxes> {
		let answers = self.client().call(mailbox_calls())?;
		Mailboxes::from_answers(&answers)
	}

	/// Reads pages of lists (`(list, start, limit)`), as many lists per request as allowed, and hands each
	/// request's pages to `each` as they arrive. A method error fails the step before anything of that request is
	/// applied, so the engine backs off and its next attempt starts with a sync (which drops a folder that went
	/// away: Kite answers `invalidArguments` for it). Only a gone anchor is about the page alone
	/// ([`PageResult::AnchorGone`]).
	fn read_pages(
		&mut self,
		requests: Vec<(SyncList, Start, usize)>,
		mut each: impl FnMut(&mut Engine, Vec<PageResult>) -> Outcome<()>,
	) -> Outcome<()> {
		let per_request = self.lists_per_request();
		let mut requests = requests.into_iter().peekable();
		while requests.peek().is_some() {
			let chunk: Vec<(SyncList, Start, usize)> = requests.by_ref().take(per_request).collect();
			let mut calls = Vec::with_capacity(chunk.len() * 2);
			for (index, (list, start, limit)) in chunk.iter().enumerate() {
				let query = format!("q{index}");
				let mut args = json!({
					"filter": { "inMailbox": list.id },
					"sort": [{ "property": "receivedAt", "isAscending": false }],
					"limit": limit,
				});
				match start {
					Start::Position(position) => args["position"] = json!(position),
					// The page after a message this list already holds: deletions further up cannot shift it.
					Start::After(id) => {
						args["anchor"] = json!(id);
						args["anchorOffset"] = json!(1);
					}
				}
				calls.push(Call::new("Email/query", args, query.clone()));
				calls.push(Call::new(
					"Email/get",
					json!({ "#ids": result_ids(&query, "Email/query"), "properties": SUMMARY_PROPERTIES }),
					format!("g{index}"),
				));
			}
			let answers = self.client().call(calls)?;
			let mut pages = Vec::with_capacity(chunk.len());
			for (index, (list, _, _)) in chunk.into_iter().enumerate() {
				let query = match method_answer(&answers, &format!("q{index}"), "Email/query")? {
					Ok(query) => query,
					Err(kind) if kind == "anchorNotFound" => {
						pages.push(PageResult::AnchorGone(list));
						continue;
					}
					Err(kind) => return Err(method_failed("Email/query", &kind)),
				};
				if query.args.get("ids").is_none_or(|ids| !ids.is_array()) {
					return Err(protocol("Email/query answered without ids".into()));
				}
				let get = expect_method(&answers, &format!("g{index}"), "Email/get", &["list"])?;
				pages.push(PageResult::Page(Page {
					list,
					ids: query.strings("ids"),
					emails: get.list().iter().filter_map(EmailSummary::parse).collect(),
				}));
			}
			each(self, pages)?;
		}
		Ok(())
	}

	fn apply_pages(&mut self, pages: &[Page]) -> Outcome<()> {
		let targets = self.store.targets()?;
		let pending = self.outbox.pending_mail()?;
		let emails: Vec<EmailSummary> = pages.iter().flat_map(|page| page.emails.iter().cloned()).collect();
		self.store.apply_summaries(&emails, &targets, &pending)?;
		Ok(())
	}

	/// A whole sync now, as at a poll: mail's first sync or its changes, then a step of every domain.
	pub fn sync(&mut self) -> Outcome<()> {
		self.mail_due = true;
		self.poll_due = true;
		self.sync_due()
	}

	/// At the poll's time: it is due, and mail with it unless the realtime socket is open (its word replaces mail's
	/// poll, PLAN.md 2.3).
	fn tick(&mut self) {
		if Instant::now() >= self.next_poll {
			self.poll_due = true;
			self.mail_due |= !self.live || self.reconciling;
			self.next_poll = Instant::now() + self.config.poll_interval;
		}
	}

	/// What is due of a sync: mail's first sync or its changes, and the domains' poll.
	fn sync_due(&mut self) -> Outcome<()> {
		let mut synced = None;
		if self.mail_due {
			self.set_status(|status| status.syncing = true);
			let result =
				if self.store.sync_value(MAILBOX_STATE)?.is_none() || self.store.sync_value(EMAIL_STATE)?.is_none() {
					self.first_sync()
				} else {
					self.changes()
				};
			// Told also when the sync failed part way: what it stored is here.
			let told = self.tell_announced();
			result?;
			told?;
			self.mail_due = false;
			let at = now();
			self.store.set_sync_value("last_synced", &at.to_string())?;
			synced = Some(at);
		}
		// Once mail changed, and now and then for what changes the count with no change to mail (a snooze that runs
		// out): never at every poll, since the server counts every message for it.
		let mail_moved = synced.is_some() && self.store.sync_value(EMAIL_STATE)? != self.badge_state;
		if mail_moved || (self.poll_due && Instant::now() >= self.badge_at) {
			self.read_badge();
		}
		if self.poll_due {
			self.step_domains(true)?;
			self.poll_due = false;
		}
		self.backoff = Duration::from_secs(5);
		self.set_status(|status| {
			status.syncing = false;
			status.offline = None;
			if let Some(at) = synced {
				status.first_sync = false;
				status.last_synced = Some(at);
			}
		});
		// The changes are announced; their write-back to the database file comes after, off that path.
		self.checkpoint();
		Ok(())
	}

	fn checkpoint(&self) {
		if let Err(error) = self.store.checkpoint() {
			eprintln!("kite-sync: checkpoint failed: {error}");
		}
	}

	fn first_sync(&mut self) -> Outcome<()> {
		self.set_status(|status| status.first_sync = true);
		let read = self.read_mailboxes()?;
		self.store.apply_mailboxes(&read.mailboxes)?;
		(self.notify)(SyncEvent::Changed);
		let requests =
			self.store.sync_lists()?.into_iter().map(|list| (list, Start::Position(0), FIRST_PAGE)).collect();
		self.read_pages(requests, |engine, results| {
			let pages = PageResult::pages(results);
			engine.apply_pages(&pages)?;
			for page in &pages {
				engine.store.set_list_progress(
					&page.list.id,
					page.ids.len() as i64,
					page.ids.last().map(String::as_str),
					page.ids.len() < FIRST_PAGE,
				)?;
			}
			(engine.notify)(SyncEvent::Changed);
			Ok(())
		})?;
		self.store.set_sync_value(EMAIL_STATE, &read.email_state)?;
		self.store.set_sync_value(MAILBOX_STATE, &read.mailbox_state)?;
		Ok(())
	}

	/// `Email/changes` with what changed (B2), the mailboxes beside it, in one request; the revision fallback when the
	/// server cannot answer from its log (`cannotCalculateChanges`: no log, a state from another epoch or one pruned
	/// away), which with Kite's opaque states reads every list again (a full sync that keeps the cache).
	fn changes(&mut self) -> Outcome<()> {
		let email_state = self.store.sync_value(EMAIL_STATE)?.unwrap_or_default();
		let mailbox_state = self.store.sync_value(MAILBOX_STATE)?.unwrap_or_default();
		let mut calls = self.change_calls(&email_state);
		calls.extend(mailbox_calls());
		let answers = self.client().call(calls)?;
		let read = Mailboxes::from_answers(&answers)?;
		let more_to_check = match method_answer(&answers, "c", "Email/changes")? {
			Ok(_) => self.apply_change_log(answers, &read)? || self.continue_reconcile()?,
			Err(kind) if kind == "cannotCalculateChanges" => {
				// Only a revision list (a server before B2) says which mailboxes moved; any other state cannot.
				let from =
					if revision::Revisions::parse(&mailbox_state).is_some() { mailbox_state.as_str() } else { "" };
				self.revision_fallback(from, &read)?
			}
			Err(kind) => return Err(method_failed("Email/changes", &kind)),
		};
		// While held messages of a changed mailbox are still to be checked, its change is not taken as handled: the
		// next poll compares with the same state and goes on from the saved cursors, with or without a new change.
		// Once it is, the cursors go: the next change checks every list from the top. A round of several polls counts
		// as handling the state it started from, so whatever changed during it is checked by the next round (the
		// revision fallback saved that state with its first cursors).
		self.reconciling = more_to_check;
		if !more_to_check {
			let handled = self.store.sync_value(RECONCILE_FROM)?.unwrap_or_else(|| read.mailbox_state.clone());
			self.store.set_sync_value(MAILBOX_STATE, &handled)?;
			self.store.clear_sync_values(RECONCILE_CURSOR)?;
			self.store.clear_sync_values(RECONCILE_FROM)?;
		}
		Ok(())
	}

	/// `Email/changes` from `state` (`c`) with an `Email/get` of what it says was created (`gc`) and updated (`gu`),
	/// back-referenced so one round trip brings the messages; at most as many as one get may hold.
	fn change_calls(&self, state: &str) -> Vec<Call> {
		let most = self.client().session.max_objects_in_get.clamp(1, 500);
		let get = |path: &str, id: &str| {
			Call::new(
				"Email/get",
				json!({ "#ids": { "resultOf": "c", "name": "Email/changes", "path": path }, "properties": SUMMARY_PROPERTIES }),
				id,
			)
		};
		vec![
			Call::new("Email/changes", json!({ "sinceState": state, "maxChanges": most }), "c"),
			get("/created", "gc"),
			get("/updated", "gu"),
		]
	}

	/// The change log's answers (B2), page by page: what was created or updated is stored as the gets brought it,
	/// what was destroyed (or is no longer in a mailbox this account reads) goes. True when the revision fallback
	/// took over and has more to check (see [`Engine::revision_fallback`]).
	fn apply_change_log(&mut self, answers: Vec<Answer>, read: &Mailboxes) -> Outcome<bool> {
		let result = self.change_log_pages(answers, read);
		// Also when a later page failed: what the pages before stored is shown.
		(self.notify)(SyncEvent::Changed);
		match result? {
			// The log no longer reaches back far enough: the changed lists are read again.
			true => self.revision_fallback("", read),
			false => Ok(false),
		}
	}

	/// Applies the change log's pages. True when the log cannot go on (`cannotCalculateChanges` on a later page).
	fn change_log_pages(&mut self, mut answers: Vec<Answer>, read: &Mailboxes) -> Outcome<bool> {
		self.store.apply_mailboxes(&read.mailboxes)?;
		let mut state = self.store.sync_value(EMAIL_STATE)?.unwrap_or_default();
		loop {
			let changes = expect_method(&answers, "c", "Email/changes", CHANGES_FIELDS)?;
			let created = expect_method(&answers, "gc", "Email/get", &["list"])?;
			let updated = expect_method(&answers, "gu", "Email/get", &["list"])?;
			let destroyed = changes.strings("destroyed");
			let new_state = changes.text("newState").unwrap_or_default().to_string();
			let more = changes.args.get("hasMoreChanges").and_then(Value::as_bool) == Some(true);
			let emails: Vec<EmailSummary> =
				created.list().iter().chain(updated.list()).filter_map(EmailSummary::parse).collect();
			let mut gone = created.strings("notFound");
			gone.extend(updated.strings("notFound"));
			let targets = self.store.targets()?;
			let pending = self.outbox.pending_mail()?;
			self.store.apply_summaries(&emails, &targets, &pending)?;
			gone.extend(
				emails
					.iter()
					.filter(|email| email.mailbox_id.as_ref().is_none_or(|id| !targets.contains_key(id)))
					.map(|email| email.id.clone()),
			);
			gone.extend(destroyed);
			self.remove_gone(&gone)?;
			self.store.set_sync_value(EMAIL_STATE, &new_state)?;
			if !more {
				return Ok(false);
			}
			if new_state == state {
				// More to come from the same state would ask the same page forever.
				return Err(protocol(format!("Email/changes has more changes but stays at state {new_state}")));
			}
			state = new_state;
			answers = self.client().call(self.change_calls(&state))?;
			match method_answer(&answers, "c", "Email/changes")? {
				Ok(_) => {}
				Err(kind) if kind == "cannotCalculateChanges" => return Ok(true),
				Err(kind) => return Err(method_failed("Email/changes", &kind)),
			}
		}
	}

	/// Reads the Dock badge's number ([`BADGE_UNREAD`]) at the mail state the last sync left: the web's count of unread
	/// Inbox mail (`kite:unreadEmails`, which leaves snoozed mail out), else, from a server before it, JMAP's
	/// (`unreadEmails`, snoozed mail in), with what the outbox has not sent yet counted as done
	/// ([`Engine::unsent_inbox_unread`]). Its own request: only it names Kite's capability, which would bring
	/// Screener mail into the mail requests. A failure keeps the number it had and is tried again at the next poll:
	/// the badge never holds mail's sync up.
	fn read_badge(&mut self) {
		let state = match self.store.sync_value(EMAIL_STATE) {
			Ok(state) => state,
			Err(error) => return eprintln!("kite-sync: badge state unreadable: {error}"),
		};
		match self.badge_unread() {
			Ok(unread) => {
				self.badge_state = state;
				self.badge_at = Instant::now() + BADGE_REFRESH;
				let stored = self.store.sync_value(BADGE_UNREAD).ok().flatten().and_then(|value| value.parse().ok());
				if stored != Some(unread) {
					match self.store.set_sync_value(BADGE_UNREAD, &unread.to_string()) {
						Ok(()) => (self.notify)(SyncEvent::Changed),
						Err(error) => eprintln!("kite-sync: badge not stored: {error}"),
					}
				}
			}
			Err(error) => {
				eprintln!("kite-sync: badge not read: {error}");
				self.badge_at = Instant::now();
			}
		}
	}

	/// The Dock badge's number from the server ([`Engine::read_badge`]). With Kite's capability the same request reads
	/// when the messages the outbox still holds are snoozed (`kite:snoozedUntil`): the server leaves those out of its
	/// count whatever is done to them here, so they leave the outbox's part too.
	fn badge_unread(&self) -> Outcome<i64> {
		let unsent = self.unsent_changes()?;
		let client = self.client();
		let kite = client.session.capabilities.iter().any(|capability| capability == KITE_APP);
		let using: &[&str] = if kite { &[CORE, MAIL, KITE_APP] } else { &[CORE, MAIL] };
		let properties = json!(["id", "role", "unreadEmails", "kite:unreadEmails"]);
		let mut calls = vec![Call::new("Mailbox/get", json!({ "ids": null, "properties": properties }), "b")];
		let most = client.session.max_objects_in_get.clamp(1, 500);
		let asked: Vec<&String> = unsent.keys().take(most).collect();
		if kite && !asked.is_empty() {
			calls.push(Call::new("Email/get", json!({ "ids": asked, "properties": ["id", "kite:snoozedUntil"] }), "s"));
		}
		let answers = client.call_using(using, calls)?;
		let answer = expect_method(&answers, "b", "Mailbox/get", &["list"])?;
		let server: i64 = answer
			.list()
			.iter()
			.filter(|mailbox| mailbox.get("role").and_then(Value::as_str) == Some("inbox"))
			.filter_map(|mailbox| mailbox.get("kite:unreadEmails").or_else(|| mailbox.get("unreadEmails")))
			.filter_map(Value::as_i64)
			.sum();
		let mut snoozed = HashSet::new();
		if kite && !asked.is_empty() {
			let instant = now();
			for email in expect_method(&answers, "s", "Email/get", &["list"])?.list() {
				let until =
					email.get("kite:snoozedUntil").and_then(Value::as_str).and_then(crate::dates::parse_rfc3339);
				if until.is_some_and(|until| until > instant)
					&& let Some(id) = email.get("id").and_then(Value::as_str)
				{
					snoozed.insert(id.to_string());
				}
			}
		}
		Ok((server + self.unsent_inbox_unread(unsent, &snoozed)?).max(0))
	}

	/// The read marks and moves the outbox has not sent yet, per message: the mark and the place each started from
	/// (the `from` its waiting changes keep), which the server still has.
	fn unsent_changes(&self) -> Outcome<UnsentChanges> {
		let mut started = UnsentChanges::new();
		for action in self.outbox.pending("mail")? {
			let from = action.payload.get("from");
			let entry = started.entry(action.entity_id.clone()).or_default();
			match action.kind.as_str() {
				MAIL_SEEN => entry.0 = entry.0.or(from.and_then(Value::as_bool)),
				MAIL_MOVE => entry.1 = entry.1.clone().or(from.and_then(Value::as_str).map(String::from)),
				_ => {}
			}
		}
		Ok(started)
	}

	/// How the read marks and moves the outbox has not sent yet ([`Engine::unsent_changes`]) change the Inboxes'
	/// unread mail: each message's place and mark here against the ones it started from. Snoozed messages are left
	/// out, as the server's count leaves them out.
	fn unsent_inbox_unread(&self, started: UnsentChanges, snoozed: &HashSet<String>) -> Outcome<i64> {
		let inbox = Folder::Inbox.raw();
		let mut delta = 0;
		for (id, (read_from, folder_from)) in started {
			if snoozed.contains(&id) {
				continue;
			}
			let Some(here) = self.store.message_state(&id)? else { continue };
			let was_inbox = match folder_from {
				Some(folder) => self.store.list_of_folder(&folder)?.is_some_and(|(_, list)| list == inbox),
				None => here.folder == inbox,
			};
			let was_unread = !read_from.unwrap_or(here.read);
			delta += i64::from(here.folder == inbox && !here.read) - i64::from(was_inbox && was_unread);
		}
		Ok(delta)
	}

	/// Tells the person about the announced messages that are here now ([`SyncCommand::NewMessage`]): those still
	/// unread and in neither Spam nor Trash. One that is here but no longer new (read, moved to Trash meanwhile) is
	/// let go untold, one not here yet waits for a later sync until [`ANNOUNCED_FOR`] is over.
	fn tell_announced(&mut self) -> Outcome<()> {
		let instant = Instant::now();
		self.announced.retain(|(_, at)| instant.duration_since(*at) < ANNOUNCED_FOR);
		if self.announced.is_empty() {
			return Ok(());
		}
		let ids: Vec<String> = self.announced.iter().map(|(id, _)| id.clone()).collect();
		let unknown: HashSet<String> = self.store.unknown_message_ids(&ids)?.into_iter().collect();
		let new = self.store.new_mail(&ids)?;
		self.announced.retain(|(id, _)| unknown.contains(id));
		for mail in &new {
			if self.told.len() == TOLD_MOST {
				self.told.pop_front();
			}
			self.told.push_back(mail.message_id.clone());
		}
		if !new.is_empty() {
			(self.notify)(SyncEvent::NewMail(new));
		}
		Ok(())
	}

	/// PLAN.md 2.3: compare the per-mailbox revisions, read the newest window of each changed mailbox's lists again,
	/// and check the messages held here beyond it (where they are, their flags), so nothing outside the window stays
	/// stale (M5): [`RECONCILE_BATCH`] of them per list and pass, newest first. A list's cursor is saved only once its
	/// batch was checked, so a failed request checks the same batch again; a list that reached its end is marked
	/// done and left alone while the others go on. True when some list has more to check, so the next poll goes on.
	fn revision_fallback(&mut self, old_state: &str, read: &Mailboxes) -> Outcome<bool> {
		let result = self.fallback_pass(old_state, read);
		if result.is_err() {
			(self.notify)(SyncEvent::Changed);
		}
		result
	}

	fn fallback_pass(&mut self, old_state: &str, read: &Mailboxes) -> Outcome<bool> {
		let mailboxes = &read.mailboxes;
		let all = mailboxes.iter().filter(|mailbox| mailbox.parent_id.is_none()).map(|mailbox| mailbox.id.clone());
		let change = revision::compare(old_state, &read.mailbox_state, all.collect::<Vec<_>>().into_iter());
		if change.is_empty() {
			self.store.set_sync_value(EMAIL_STATE, &read.email_state)?;
			return Ok(false);
		}
		self.store.apply_mailboxes(mailboxes)?;
		let ids_by_key: HashMap<i64, String> =
			self.store.mailboxes()?.into_iter().map(|mailbox| (mailbox.key, mailbox.id)).collect();
		let changed: BTreeSet<String> = change.changed;
		let requests: Vec<(SyncList, Start, usize)> = self
			.store
			.sync_lists()?
			.into_iter()
			.filter(|list| ids_by_key.get(&list.mailbox_key).is_some_and(|id| changed.contains(id)))
			.map(|list| (list, Start::Position(0), CHANGE_WINDOW))
			.collect();
		let mut beyond: Vec<String> = Vec::new();
		let mut cursors: Vec<(String, String)> = Vec::new();
		self.read_pages(requests, |engine, results| {
			let pages = PageResult::pages(results);
			engine.apply_pages(&pages)?;
			for page in &pages {
				let window: HashSet<&str> = page.ids.iter().map(String::as_str).collect();
				let cursor_name = format!("{RECONCILE_CURSOR}{}", page.list.id);
				let saved = engine.store.sync_value(&cursor_name)?;
				if saved.as_deref() != Some(RECONCILE_DONE) {
					let cursor: Option<(i64, i64)> = saved
						.and_then(|value| value.split_once(':').map(|(at, key)| (at.parse(), key.parse())))
						.and_then(|(at, key)| Some((at.ok()?, key.ok()?)));
					// A batch past the cursor, and room for the window's messages among them: fewer than a batch
					// left once those are skipped means the list's end.
					let held = engine.store.list_messages_newest_first(
						page.list.mailbox_key,
						&page.list.list,
						cursor,
						RECONCILE_BATCH + window.len(),
					)?;
					let mut taken = 0;
					let mut last = None;
					for (id, at, key) in held {
						if window.contains(id.as_str()) {
							continue;
						}
						if taken == RECONCILE_BATCH {
							break;
						}
						beyond.push(id);
						taken += 1;
						last = Some((at, key));
					}
					// Short of a whole batch: the end was reached, and the list waits for the others.
					let next = match last {
						Some((at, key)) if taken == RECONCILE_BATCH => format!("{at}:{key}"),
						_ => RECONCILE_DONE.to_string(),
					};
					cursors.push((cursor_name, next));
				}
				if page.list.fetched == 0 {
					// A list that is new here (a new mailbox or folder): its first page is read.
					engine.store.set_list_progress(
						&page.list.id,
						page.ids.len() as i64,
						page.ids.last().map(String::as_str),
						page.ids.len() < CHANGE_WINDOW,
					)?;
				}
			}
			Ok(())
		})?;
		self.reconcile(&beyond)?;
		// The state the round started from is saved with its first cursors, in one transaction: a restart never
		// finds cursors without it (`Engine::changes` takes it as handled once every list is done).
		let saving = self.store.conn.unchecked_transaction()?;
		if !cursors.is_empty() && self.store.sync_value(RECONCILE_FROM)?.is_none() {
			self.store.set_sync_value(RECONCILE_FROM, &read.mailbox_state)?;
		}
		let mut more = false;
		for (name, next) in &cursors {
			self.store.set_sync_value(name, next)?;
			more |= next != RECONCILE_DONE;
		}
		saving.commit()?;
		self.store.set_sync_value(EMAIL_STATE, &read.email_state)?;
		(self.notify)(SyncEvent::Changed);
		Ok(more)
	}

	/// Goes on with a round of checks a fallback started ([`Engine::revision_fallback`]) while the change log
	/// answers again: the next [`RECONCILE_BATCH`] held messages past each list's cursor are checked, as the
	/// fallback's next pass would, so mail held beyond the window is checked whole after a restore or a pruned
	/// state too. True while some list has more to check.
	fn continue_reconcile(&mut self) -> Outcome<bool> {
		if self.store.sync_value(RECONCILE_FROM)?.is_none() {
			return Ok(false);
		}
		let mut beyond: Vec<String> = Vec::new();
		let mut cursors: Vec<(String, String)> = Vec::new();
		for list in self.store.sync_lists()? {
			let name = format!("{RECONCILE_CURSOR}{}", list.id);
			let Some(saved) = self.store.sync_value(&name)? else { continue };
			if saved == RECONCILE_DONE {
				continue;
			}
			let cursor: Option<(i64, i64)> = saved
				.split_once(':')
				.map(|(at, key)| (at.parse(), key.parse()))
				.and_then(|(at, key)| Some((at.ok()?, key.ok()?)));
			let held = self.store.list_messages_newest_first(list.mailbox_key, &list.list, cursor, RECONCILE_BATCH)?;
			let next = match held.last() {
				Some((_, at, key)) if held.len() == RECONCILE_BATCH => format!("{at}:{key}"),
				_ => RECONCILE_DONE.to_string(),
			};
			beyond.extend(held.into_iter().map(|(id, _, _)| id));
			cursors.push((name, next));
		}
		self.reconcile(&beyond)?;
		let saving = self.store.conn.unchecked_transaction()?;
		let mut more = false;
		for (name, next) in &cursors {
			self.store.set_sync_value(name, next)?;
			more |= next != RECONCILE_DONE;
		}
		saving.commit()?;
		if !beyond.is_empty() {
			(self.notify)(SyncEvent::Changed);
		}
		Ok(more)
	}

	/// Checks messages held here by id for where they are and their flags (`id`, `mailboxIds`, `keywords`): as many
	/// gets per request as the session allows. Not found means deleted; another list means moved (read in full);
	/// otherwise the read mark (unless one waits in the outbox) and the star are the server's.
	fn reconcile(&mut self, ids: &[String]) -> Outcome<()> {
		let per_get = self.client().session.max_objects_in_get.max(1);
		let per_request = self.client().session.max_calls.max(1);
		let chunks: Vec<&[String]> = ids.chunks(per_get).collect();
		for group in chunks.chunks(per_request) {
			let calls = group
				.iter()
				.enumerate()
				.map(|(index, chunk)| {
					Call::new("Email/get", json!({ "ids": chunk, "properties": FLAG_PROPERTIES }), format!("f{index}"))
				})
				.collect();
			let answers = self.client().call(calls)?;
			let mut flags = Vec::new();
			let mut gone = Vec::new();
			for index in 0..group.len() {
				let answer = expect_method(&answers, &format!("f{index}"), "Email/get", &["list"])?;
				flags.extend(answer.list().iter().filter_map(EmailFlags::parse));
				gone.extend(answer.strings("notFound"));
			}
			let targets = self.store.targets()?;
			let pending = self.outbox.pending_mail()?;
			let (moved, elsewhere) = self.store.apply_flags(&flags, &targets, &pending)?;
			gone.extend(elsewhere);
			self.remove_gone(&gone)?;
			self.get_and_apply(&moved)?;
		}
		Ok(())
	}

	/// Asks the server for a search's matches ([`SyncCommand::Search`]), fetches the ones not here and says which
	/// they are. A query the server refuses answers no ids; a failed request is the engine's to retry.
	fn server_search(&mut self, search: &PendingSearch) -> Outcome<()> {
		let query = crate::search::SearchQuery::parse(&search.text);
		let scope = self.store.search_scope_filter(search.mailbox_key, search.folder.as_deref())?;
		let mut ids = Vec::new();
		if let Some(filter) = scope.and_then(|scope| query.jmap_filter(&scope)) {
			let answers = self.client().call(vec![Call::new(
				"Email/query",
				json!({
					"filter": filter,
					"sort": [{ "property": "receivedAt", "isAscending": false }],
					"limit": SERVER_SEARCH_LIMIT,
				}),
				"s",
			)])?;
			match method_answer(&answers, "s", "Email/query")? {
				Ok(answer) => ids = answer.strings("ids"),
				Err(kind) => eprintln!("kite-sync: the server refused a search ({kind})"),
			}
		}
		let missing = self.store.unknown_message_ids(&ids)?;
		if !missing.is_empty() {
			let fetched = self.get_and_apply(&missing);
			// What a failed request had already written is shown too (the list would otherwise not hear of it).
			if fetched.is_ok() || self.store.unknown_message_ids(&missing)?.len() < missing.len() {
				(self.notify)(SyncEvent::Changed);
			}
			fetched?;
		}
		(self.notify)(SyncEvent::SearchHits { generation: search.generation, ids });
		Ok(())
	}

	/// Gets messages by id and applies them: found ones where they are now, the rest removed (deleted, or moved
	/// where this account cannot see them).
	fn get_and_apply(&mut self, ids: &[String]) -> Outcome<()> {
		let per_get = self.client().session.max_objects_in_get.max(1);
		for chunk in ids.chunks(per_get) {
			let answers = self.client().call(vec![Call::new(
				"Email/get",
				json!({ "ids": chunk, "properties": SUMMARY_PROPERTIES }),
				"g",
			)])?;
			let answer = expect_method(&answers, "g", "Email/get", &["list"])?;
			let emails: Vec<EmailSummary> = answer.list().iter().filter_map(EmailSummary::parse).collect();
			let targets = self.store.targets()?;
			let pending = self.outbox.pending_mail()?;
			self.store.apply_summaries(&emails, &targets, &pending)?;
			let mut gone = answer.strings("notFound");
			gone.extend(
				emails
					.iter()
					.filter(|email| email.mailbox_id.as_ref().is_none_or(|id| !targets.contains_key(id)))
					.map(|email| email.id.clone()),
			);
			self.remove_gone(&gone)?;
		}
		Ok(())
	}

	/// Reads one page further back in the lists whose offline window is not filled. False when every list is.
	///
	/// A page starts after the last message the list read (an anchor), so mail deleted or moved further up cannot
	/// shift it past messages not read yet. When that message itself is gone, the list starts over from the newest:
	/// what is here already is only read again, never skipped.
	fn backfill(&mut self) -> Outcome<bool> {
		let open: Vec<SyncList> = self.store.sync_lists()?.into_iter().filter(|list| !list.complete).collect();
		if open.is_empty() {
			return Ok(false);
		}
		let per_request = self.lists_per_request();
		let requests: Vec<(SyncList, Start, usize)> = open
			.into_iter()
			.take(per_request)
			.map(|list| {
				let start = match &list.last {
					Some(id) if list.fetched > 0 => Start::After(id.clone()),
					_ => Start::Position(0),
				};
				(list, start, PAGE)
			})
			.collect();
		let horizon = now() - OFFLINE_DAYS * 86_400;
		self.read_pages(requests, |engine, results| {
			let mut pages = Vec::with_capacity(results.len());
			for result in results {
				match result {
					PageResult::Page(page) => pages.push(page),
					PageResult::AnchorGone(list) => engine.store.set_list_progress(&list.id, 0, None, false)?,
				}
			}
			engine.apply_pages(&pages)?;
			for page in &pages {
				let held = engine.store.list_message_count(page.list.mailbox_key, &page.list.list)?;
				let oldest = page.emails.iter().map(|email| email.received_at).min().unwrap_or(i64::MIN);
				let complete = page.ids.len() < PAGE || (held >= OFFLINE_MESSAGES && oldest < horizon);
				let last = page.ids.last().or(page.list.last.as_ref()).map(String::as_str);
				engine.store.set_list_progress(
					&page.list.id,
					page.list.fetched + page.ids.len() as i64,
					last,
					complete,
				)?;
			}
			(engine.notify)(SyncEvent::Changed);
			Ok(())
		})?;
		Ok(true)
	}

	/// Fetches the bodies of `ids` in batches. Answers the ids whose bodies arrived: the others were gone, too large,
	/// timed out twice (marked unavailable) or not to be had just now (asked for again later).
	fn fetch_bodies(&mut self, ids: &[String], mut splits: usize) -> Outcome<HashSet<String>> {
		let mut arrived = HashSet::new();
		for chunk in ids.chunks(BODY_BATCH) {
			arrived.extend(self.fetch_body_batch(chunk, &mut splits)?);
		}
		Ok(arrived)
	}

	/// One `Email/get` of bodies. An answer larger than the app reads, or one that does not come in time, is asked
	/// for again in halves. A single message that is still too large is marked unavailable at once, one that times
	/// out alone the second time, so background fetching never stalls on one message (and a dropped connection,
	/// which fails the halves too, does not mark a whole batch).
	///
	/// Kite answers `serverUnavailable` while its mail storage cannot be reached: those bodies are asked for again later,
	/// and the others are not held up. To find them the batch is asked for in halves, at most `splits` times; what is
	/// left then waits whole.
	fn fetch_body_batch(&mut self, ids: &[String], splits: &mut usize) -> Outcome<Vec<String>> {
		let warns = self.reads_auth_warnings();
		let marks = self.offers(BODY_UNAVAILABLE);
		let call = Call::new("Email/get", body_get_args(json!(ids), warns, marks), "b");
		let using: &[&str] = if warns || marks { &[CORE, MAIL, KITE_APP] } else { &[CORE, MAIL] };
		let answers = match self.client().call_using(using, vec![call]) {
			Ok(answers) => answers,
			Err(JmapError::Http(HttpError::TooLarge(_) | HttpError::Timeout(_))) if ids.len() > 1 => {
				let (first, second) = ids.split_at(ids.len() / 2);
				let mut arrived = self.fetch_body_batch(first, splits)?;
				arrived.extend(self.fetch_body_batch(second, splits)?);
				return Ok(arrived);
			}
			Err(JmapError::Http(HttpError::TooLarge(_))) => {
				self.store.mark_bodies_unavailable(ids)?;
				return Ok(Vec::new());
			}
			Err(error @ JmapError::Http(HttpError::Timeout(_))) => {
				if self.body_timeouts.remove(&ids[0]) {
					self.store.mark_bodies_unavailable(ids)?;
					return Ok(Vec::new());
				}
				self.body_timeouts.insert(ids[0].clone());
				return Err(error.into());
			}
			Err(error) => return Err(error.into()),
		};
		if matches!(method_answer(&answers, "b", "Email/get")?, Err(kind) if kind == SERVER_UNAVAILABLE) {
			if ids.len() > 1 && *splits > 0 {
				*splits -= 1;
				let (first, second) = ids.split_at(ids.len() / 2);
				let mut arrived = self.fetch_body_batch(first, splits)?;
				arrived.extend(self.fetch_body_batch(second, splits)?);
				return Ok(arrived);
			}
			self.leave_bodies_for_later(ids)?;
			return Ok(Vec::new());
		}
		let answer = expect_method(&answers, "b", "Email/get", &["list"])?;
		let mut bodies: Vec<EmailBody> = answer.list().iter().filter_map(EmailBody::parse).collect();
		let not_found = answer.strings("notFound");
		self.remove_gone(&not_found)?;
		if !not_found.is_empty() {
			(self.notify)(SyncEvent::Changed);
		}
		let answered: HashSet<&str> =
			bodies.iter().map(|body| body.id.as_str()).chain(not_found.iter().map(String::as_str)).collect();
		let unanswered: Vec<String> = ids.iter().filter(|id| !answered.contains(id.as_str())).cloned().collect();
		self.store.mark_bodies_unavailable(&unanswered)?;
		// The same text a second time is no news.
		let standing = self.store.standing_in(ids)?;
		bodies.retain(|body| !(body.text_stands_in && standing.contains(&body.id)));
		self.store.apply_bodies(&bodies)?;
		if bodies.iter().any(|body| body.text_stands_in) {
			self.plan_stand_ins()?;
		}
		Ok(bodies.into_iter().map(|body| body.id).collect())
	}

	/// Sets bodies aside that Kite cannot hand over just now; the preview stands in for them until they arrive.
	fn leave_bodies_for_later(&mut self, ids: &[String]) -> Outcome<()> {
		self.store.leave_bodies_for_later(ids)?;
		self.bodies_later_at.get_or_insert_with(|| Instant::now() + BODIES_LATER);
		Ok(())
	}

	/// Whether this Kite answers the reader's sender warning (B5): asked for with every body, and again as a
	/// conversation opens.
	fn reads_auth_warnings(&self) -> bool {
		self.offers(AUTH_WARNING)
	}

	fn offers(&self, capability: &str) -> bool {
		self.client().session.capabilities.iter().any(|name| name == capability)
	}

	fn open_conversation(&mut self, key: i64) -> Outcome<()> {
		let ids = self.store.conversation_messages_without_body(&[key])?;
		let arrived = if ids.is_empty() { HashSet::new() } else { self.fetch_bodies(&ids, BODY_SPLITS)? };
		if self.reads_auth_warnings() {
			// A body that arrived just now brought its warning; every other settled message is read again, also one
			// whose body turned out unavailable in this same open (it has none yet).
			let again: Vec<String> =
				self.store.conversation_received_settled(key)?.into_iter().filter(|id| !arrived.contains(id)).collect();
			// The reader shows what was kept meanwhile; a failure is tried again at the next open. A sign-in that has
			// ended is the run loop's to say, as for any other request.
			if let Err(error) = self.read_auth_warnings(&again) {
				if error.signed_out().is_some() {
					return Err(error);
				}
				eprintln!("kite-sync: the sender warnings of an opened conversation: {error}");
			}
		}
		(self.notify)(SyncEvent::BodiesReady(key));
		self.load_images(key, false)
	}

	/// Reads the sender warnings of messages whose bodies are here again, as the web reads them each time a message
	/// opens: Kite works the display-name part out from the mailbox's contacts as they are now, so a contact added or
	/// renamed since changes it without a change of the message.
	fn read_auth_warnings(&mut self, ids: &[String]) -> Outcome<()> {
		let chunk = self.client().session.max_objects_in_get;
		for ids in ids.chunks(chunk) {
			let call = Call::new(
				"Email/get",
				json!({ "ids": ids, "properties": ["id", crate::sender_warning::PROPERTY] }),
				"w",
			);
			let answers = self.client().call_using(&[CORE, MAIL, KITE_APP], vec![call])?;
			let answer = expect_method(&answers, "w", "Email/get", &["list"])?;
			let warnings: Vec<(String, Option<String>)> = answer
				.list()
				.iter()
				.filter_map(|email| Some((email.get("id")?.as_str()?.to_string(), auth_warning_of(email))))
				.collect();
			self.store.set_auth_warnings(&warnings)?;
		}
		Ok(())
	}

	/// Inlines a conversation's `cid:` images (`remote` false) or remote images (`remote` true).
	pub fn load_images(&mut self, key: i64, remote: bool) -> Outcome<()> {
		let mut found = HashMap::new();
		let mut failed = 0;
		let mut budget = images::MAX_CONVERSATION_IMAGE_BYTES;
		for message in self.store.thread(key)? {
			let Some(html) = message.html.as_deref() else { continue };
			let wanted: Vec<(String, Option<(String, &'static str)>)> = if remote {
				images::remote_sources(html).into_iter().map(|source| (source, None)).collect()
			} else {
				let attachments = self.store.attachments(message.key)?;
				images::cid_sources(html)
					.into_iter()
					.map(|(source, cid)| {
						// Kite answers a download with the type it was asked for, and only image types become a
						// `data:` URI, so a part that is not an image is not fetched at all.
						let blob = attachments
							.iter()
							.find(|file| file.cid.as_deref() == Some(cid.as_str()))
							.and_then(|file| Some((file.blob_id.clone(), images::image_type(&file.content_type)?)));
						(source, blob)
					})
					.collect()
			};
			for (source, blob) in wanted {
				if found.contains_key(&source) {
					continue;
				}
				let fetched = match (remote, blob) {
					(true, _) => self.client().get_bytes(&images::proxy_url(&self.config.server, &message.id, &source)),
					(false, Some((blob, content_type))) => {
						let url = self.client().session.blob_url(&blob, "image", content_type);
						self.client().get_bytes(&url)
					}
					(false, None) => {
						failed += 1;
						continue;
					}
				};
				match fetched {
					Ok((bytes, content_type)) => match images::data_uri(&bytes, &content_type) {
						Some(uri) if uri.len() <= budget => {
							budget -= uri.len();
							found.insert(source, uri);
						}
						_ => failed += 1,
					},
					Err(error @ JmapError::Auth(_)) => return Err(error.into()),
					Err(_) => failed += 1,
				}
			}
		}
		if remote || !found.is_empty() || failed > 0 {
			(self.notify)(SyncEvent::Images { conversation_key: key, remote, images: found, failed });
		}
		Ok(())
	}

	/// Marks a conversation read here and queues it for the server (only with `mail:organize` on a writable
	/// session; without, nothing changes, since the server would undo it).
	pub fn mark_read(&mut self, key: i64) -> Outcome<()> {
		if self.client.is_some() && !self.can_organize {
			return Ok(());
		}
		// The outbox first: once it holds the change, a failed local write only leaves the row unread until the
		// server's answer comes back with the next sync. The other way round, a failed queue would lose it for good.
		let ids = self.store.conversation_unread_ids(key)?;
		// A folder this account may only read (`myRights.maySetSeen` false): the server would refuse it.
		if ids.is_empty() || !self.store.conversation_may_set_seen(key)? {
			return Ok(());
		}
		if !self.config.offline {
			let changes: Vec<(String, Value, Value)> =
				ids.into_iter().map(|id| (id, Value::Bool(true), Value::Bool(false))).collect();
			self.outbox.queue_field(MAIL_SEEN, &changes, now())?;
		}
		self.store.mark_conversation_read(key)?;
		self.count_waiting()?;
		(self.notify)(SyncEvent::Changed);
		Ok(())
	}

	/// A triage action on conversations ([`MailAction`]): queued in the outbox, then made here in one transaction.
	/// The UI is told [`SyncEvent::Applied`] with the token (or `Changed` without one) whatever came of it, so a row
	/// it took out at once is read again.
	pub fn mail_action(
		&mut self,
		conversations: &[i64],
		action: &MailAction,
		token: Option<String>,
		confirmed: Option<&[String]>,
	) -> Outcome<()> {
		let result = self.make_mail_action(conversations, action, token.as_deref(), confirmed);
		let counted = self.count_waiting();
		(self.notify)(match token {
			Some(token) => SyncEvent::Applied(token),
			None => SyncEvent::Changed,
		});
		result.and(counted)
	}

	/// A triage action on the conversation `message_id` is in now ([`SyncCommand::MessageAction`]).
	fn message_action(&mut self, message_id: &str, action: &MailAction) -> Outcome<()> {
		let Some(conversation) = self.store.conversation_of_message(message_id)? else { return Ok(()) };
		self.mail_action(&[conversation], action, None, None)
	}

	fn make_mail_action(
		&mut self,
		conversations: &[i64],
		action: &MailAction,
		token: Option<&str>,
		confirmed: Option<&[String]>,
	) -> Outcome<()> {
		// Also before connecting: the token's scopes already say so (a command from the cached view).
		if self.status.read_only || (self.client.is_some() && !self.can_organize) {
			self.tell(mail_notice("read_only", ""));
			return Ok(());
		}
		let now = now();
		// The demo and the smoke run have no server: the change is only made here.
		let queue = !self.config.offline;
		let mut touched = self.store.conversation_messages(conversations, action.whole_thread())?;
		if let Some(confirmed) = confirmed {
			touched.retain(|message| confirmed.contains(&message.id));
		} else if *action == MailAction::DeleteForever {
			// Asked about what the conversation held then: without that, nothing is deleted for good.
			return Ok(());
		}
		// What the cache is about to show and the outbox does not hold yet is noted in the cache's own transaction
		// (`noted`): a stop between the two writes leaves the note, and the next start reads those messages from the
		// server. Each action clears only its own messages once the outbox holds them.
		let mut undo = MailUndo {
			token: token.unwrap_or_default().to_string(),
			kind: MAIL_SEEN,
			changes: Vec::new(),
			snapshot: triage::Snapshot::default(),
		};
		match action {
			MailAction::Read(read) => {
				// A folder this account may only read (`maySetSeen` false) keeps its marks: the server would refuse.
				let mut allowed = HashSet::new();
				for &conversation in conversations {
					if self.store.conversation_may_set_seen(conversation)? {
						allowed.insert(conversation);
					}
				}
				// Sent mail and drafts are always read (as the sync keeps them).
				let chosen: Vec<&triage::Touched> = touched
					.iter()
					.filter(|message| {
						message.read != *read
							&& allowed.contains(&message.conversation_key)
							&& !triage::outgoing(&message.folder)
					})
					.collect();
				undo.changes =
					chosen.iter().map(|message| (message.id.clone(), json!(message.read), json!(read))).collect();
				let flags: Vec<_> = chosen.iter().map(|message| (message.key, Some(*read), None)).collect();
				self.store.set_flags_local(&flags, &noted(queue, &undo.changes))?;
				if queue {
					self.queue_or_put_back(MAIL_SEEN, &undo.changes, now)?;
				}
			}
			MailAction::Star(star) => {
				undo.kind = MAIL_FLAGGED;
				let chosen: Vec<&triage::Touched> = if *star {
					// The newest message in each row's folder (`touched` holds only those for a star) of each row
					// that shows no star there: a row's star is its folder's, so a starred reply in Sent leaves
					// the Inbox row without one.
					let starred: HashSet<i64> = touched
						.iter()
						.filter(|message| message.starred)
						.map(|message| message.conversation_key)
						.collect();
					let mut newest: HashMap<i64, &triage::Touched> = HashMap::new();
					for message in touched.iter().filter(|message| !starred.contains(&message.conversation_key)) {
						newest.insert(message.conversation_key, message);
					}
					newest.into_values().collect()
				} else {
					touched.iter().filter(|message| message.starred).collect()
				};
				undo.changes =
					chosen.iter().map(|message| (message.id.clone(), json!(message.starred), json!(star))).collect();
				let flags: Vec<_> = chosen.iter().map(|message| (message.key, None, Some(*star))).collect();
				self.store.set_flags_local(&flags, &noted(queue, &undo.changes))?;
				if queue {
					self.queue_or_put_back(MAIL_FLAGGED, &undo.changes, now)?;
				}
			}
			MailAction::Move(list) => {
				undo.kind = MAIL_MOVE;
				let triage::Moves { changes, moves, drafts, elsewhere } = self.store.plan_moves(&touched, list)?;
				undo.changes = changes;
				if moves.is_empty() && drafts {
					self.tell(mail_notice("drafts", ""));
				} else if moves.is_empty() && elsewhere {
					self.tell(mail_notice("no_folder", ""));
				}
				self.store.move_local(&moves, &noted(queue, &undo.changes))?;
				if queue {
					self.queue_or_put_back(MAIL_MOVE, &undo.changes, now)?;
				}
			}
			MailAction::DeleteForever => {
				undo.kind = MAIL_DESTROY;
				let mut keys = Vec::new();
				let mut destroys = Vec::new();
				for message in touched.iter().filter(|message| triage::deletes_for_good(&message.folder)) {
					let from = self.store.folder_id(message.mailbox_key, &message.folder)?;
					// The server deletes only from Trash and Drafts and moves anything else to Trash
					// (`email-destroy.ts`): mail in Spam goes to Trash first, then is deleted from there.
					let trash = if message.folder == Folder::Spam.raw() {
						match self.store.folder_id(message.mailbox_key, Folder::Trash.raw())? {
							Some(trash) => Some(trash),
							None => continue,
						}
					} else {
						from.clone()
					};
					destroys.push((message.id.clone(), json!(trash), json!(from)));
					keys.push(message.key);
				}
				// Taken out here first, then every deletion queued at once: none can go out without what Undo
				// needs, and when queueing fails nothing is deleted and the messages come back.
				let note = noted(queue, &destroys);
				let snapshot = self.store.remove_local(&keys, &note)?;
				#[cfg(test)]
				if self.stop_after_cache {
					return Ok(());
				}
				// Its grace counts from the moment it is queued, not from when the action began.
				let queued_at = self::now();
				if queue && let Err(error) = self.outbox.queue_destroys(&destroys, queued_at, queued_at + DESTROY_GRACE)
				{
					if self.store.restore_local(&snapshot).is_err() {
						self.note_refetch(destroys.into_iter().map(|(id, _, _)| id))?;
					} else {
						self.queued(&note);
					}
					return Err(error.into());
				}
				self.queued(&note);
				// Where it was and where it is deleted from: an Undo moves it back when they differ.
				undo.changes = destroys.into_iter().map(|(id, trash, from)| (id, from, trash)).collect();
				undo.snapshot = snapshot;
			}
		}
		if token.is_some() && !undo.changes.is_empty() {
			self.undo.push_back(undo);
			while self.undo.len() > UNDO_DEPTH {
				self.undo.pop_front();
			}
		}
		Ok(())
	}

	/// Queues changes the cache already shows, each `(id, before, after)`. Written there first, so the outbox never
	/// holds a change the cache could not take (a sync keeps a waiting change's field as the cache has it); when
	/// queueing fails, the cache is set back.
	fn queue_or_put_back(&mut self, kind: &str, changes: &[(String, Value, Value)], now: i64) -> Outcome<()> {
		#[cfg(test)]
		if self.stop_after_cache {
			return Ok(());
		}
		let ids = noted(true, changes);
		let Err(error) = self.outbox.queue_field(kind, &field_changes(changes), now) else {
			self.queued(&ids);
			return Ok(());
		};
		let mut flags = Vec::new();
		let mut moves = Vec::new();
		for (id, before, _) in changes {
			let Some(state) = self.store.message_state(id)? else { continue };
			match kind {
				MAIL_SEEN => flags.push((state.key, before.as_bool(), None)),
				MAIL_FLAGGED => flags.push((state.key, None, before.as_bool())),
				_ => {
					if let Some((_, list)) = self.store.list_of_folder(before.as_str().unwrap_or_default())? {
						moves.push((state.key, list));
					}
				}
			}
		}
		// Set back as the server has it: nothing is left to read again. A put-back that fails leaves the note, so the
		// next start reads them from the server.
		self.store.set_flags_local(&flags, &[])?;
		self.store.move_local(&moves, &[])?;
		self.queued(&ids);
		Err(error.into())
	}

	/// The outbox holds what the cache shows of `ids` (or the cache was set back): they leave the cache's note of
	/// unqueued changes; another action's stay. When it cannot, the next start only reads them again.
	fn queued(&mut self, ids: &[String]) {
		if let Err(error) = self.store.clear_unqueued(ids) {
			eprintln!("kite-sync: the note of unqueued changes stayed: {error}");
		}
	}

	/// Undoes the triage action made with `token`. A deletion for good that has not gone out comes back whole; one
	/// that went out cannot. A read mark, star or move is set back for the messages that still have what the action
	/// gave them: a change still waiting cancels out, one that went out gets the opposite.
	pub fn take_back(&mut self, token: &str) -> Outcome<()> {
		let result = self.undo_action(token);
		let counted = self.count_waiting();
		(self.notify)(SyncEvent::Changed);
		result.and(counted)
	}

	fn undo_action(&mut self, token: &str) -> Outcome<()> {
		let Some(position) = self.undo.iter().position(|undo| undo.token == token) else {
			// Nothing is known of it here: whether it went out is not known either.
			self.tell(mail_notice("no_longer", ""));
			return Ok(());
		};
		// The record stays until what takes the action back is written: when that fails, it can be tried again.
		let undo = &self.undo[position];
		let (kind, changes) = (undo.kind, undo.changes.clone());
		let queue = !self.config.offline;
		if kind == MAIL_DESTROY {
			let mut back = HashSet::new();
			let mut cancelled = Vec::new();
			let mut moves_back = Vec::new();
			let (mut done, mut maybe) = (0, 0);
			for (id, before, after) in &changes {
				match self.outbox.waiting(MAIL_DESTROY, id)? {
					Some(action) if action.step.is_none() => {
						back.insert(id.clone());
						cancelled.push(action);
						if before != after {
							// Cancels the move to Trash still waiting, or sends it back from Trash.
							moves_back.push((id.clone(), before.clone(), after.clone()));
						}
					}
					// Sent with no answer yet: it may have gone through.
					Some(_) => maybe += 1,
					None if !queue => {
						back.insert(id.clone());
					}
					None => done += 1,
				}
			}
			// The outbox goes first here: noted before, so a stop before the messages are back here still reads them
			// from the server, which keeps them now; the note goes in the transaction that puts them back.
			if queue {
				self.store.note_unqueued(&back.iter().cloned().collect::<Vec<_>>())?;
			}
			// The deletions and their moves to Trash are taken back together, or not at all.
			self.outbox.take_back_destroys(&cancelled.iter().collect::<Vec<_>>(), &moves_back, now())?;
			let undo = self.undo.remove(position).expect("position");
			#[cfg(test)]
			if self.stop_after_cache {
				return Ok(());
			}
			if let Err(error) = self.store.restore_local(&undo.snapshot.only(&back)) {
				// Its deletion is cancelled, so the server still has it: it is read back from there.
				self.note_refetch(back)?;
				return Err(error.into());
			}
			// One of them may still wait for its body, and that moment may have passed while it was gone.
			self.stand_ins_known = false;
			self.bodies_later_at.get_or_insert_with(|| Instant::now() + BODIES_LATER);
			self.queued(&back.iter().cloned().collect::<Vec<_>>());
			if done > 0 {
				self.tell(mail_notice("no_undo", ""));
			} else if maybe > 0 {
				self.tell(mail_notice("maybe_done", ""));
			}
			return Ok(());
		}
		let mut taken_back = Vec::new();
		let mut flags = Vec::new();
		let mut moves = Vec::new();
		for (id, before, after) in &changes {
			let Some(state) = self.store.message_state(id)? else { continue };
			let current = match kind {
				MAIL_SEEN => json!(state.read),
				MAIL_FLAGGED => json!(state.starred),
				_ => json!(self.store.folder_id(state.mailbox_key, &state.folder)?),
			};
			// Changed again since (here or on the server): left as it is now.
			if current != *after {
				continue;
			}
			match kind {
				MAIL_SEEN => flags.push((state.key, before.as_bool(), None)),
				MAIL_FLAGGED => flags.push((state.key, None, before.as_bool())),
				_ => match self.store.list_of_folder(before.as_str().unwrap_or_default())? {
					Some((_, list)) => moves.push((state.key, list)),
					None => continue,
				},
			}
			// As an action of its own: from what it is now (`after`) back to `before`.
			taken_back.push((id.clone(), after.clone(), before.clone()));
		}
		if taken_back.is_empty() {
			self.undo.remove(position);
			self.tell(mail_notice("changed_since", ""));
			return Ok(());
		}
		// The cache first, then the outbox only with what the cache took (set back when queueing fails).
		let note = noted(queue, &taken_back);
		self.store.set_flags_local(&flags, &note)?;
		self.store.move_local(&moves, &note)?;
		if queue {
			self.queue_or_put_back(kind, &taken_back, now())?;
		}
		self.undo.remove(position);
		Ok(())
	}

	/// Messages the server no longer has (or this account no longer sees): gone here too, and whatever waited to be
	/// sent about them is dropped without a word (PLAN.md 2.4).
	fn remove_gone(&mut self, ids: &[String]) -> Outcome<()> {
		let mut dropped = 0;
		for id in ids {
			dropped += self.outbox.drop_entity("mail", id)?;
		}
		self.store.remove_messages(ids)?;
		if dropped > 0 {
			// The status no longer counts a change that will never be sent.
			self.count_waiting()?;
		}
		Ok(())
	}

	fn tell(&self, notice: Value) {
		(self.notify)(SyncEvent::MailNotice(notice));
	}

	/// Updates the status's count of mail changes waiting for the server.
	fn count_waiting(&mut self) -> Outcome<()> {
		let waiting = self.outbox.count("mail")?;
		self.set_status(|status| status.waiting = waiting);
		Ok(())
	}

	/// Drops changes the server will never take and reads their messages again, so the list shows its state.
	fn give_up_mail(&mut self, actions: &[&Action]) -> Outcome<()> {
		// Noted (in the cache too) before the changes go, so a restart in between still reads the messages again.
		self.note_refetch(actions.iter().map(|action| action.entity_id.clone()))?;
		// A deletion for good from Spam waits on its move to Trash: without that move the server would only move
		// the message to Trash, so it goes too (unless it may have gone out already).
		let mut destroys = Vec::new();
		for action in actions.iter().filter(|action| action.kind == MAIL_MOVE) {
			if let Some(destroy) = self.outbox.waiting(MAIL_DESTROY, &action.entity_id)?
				&& destroy.step.is_none()
			{
				destroys.push(destroy);
			}
		}
		self.outbox.drop_actions(actions)?;
		self.outbox.drop_actions(&destroys.iter().collect::<Vec<_>>())?;
		Ok(())
	}

	/// Messages to read again from the server (a change of theirs was refused, or could not be taken back here),
	/// kept in the cache until their state is stored, so a restart still reads them.
	fn note_refetch(&mut self, ids: impl IntoIterator<Item = String>) -> Outcome<()> {
		for id in ids {
			if !self.refetch.contains(&id) {
				self.refetch.push(id);
			}
		}
		self.store_refetch()
	}

	fn store_refetch(&mut self) -> Outcome<()> {
		self.store.set_sync_value(REFETCH, &json!(self.refetch).to_string())?;
		Ok(())
	}

	/// The changes of `actions` that this refusal would use up: noted to be read again before the outbox drops them.
	fn note_exhausted(&mut self, actions: &[&Action]) -> Outcome<()> {
		let last = actions.iter().filter(|action| action.attempts + 1 >= crate::outbox::MAX_ATTEMPTS);
		let ids: Vec<String> = last.map(|action| action.entity_id.clone()).collect();
		if ids.is_empty() { Ok(()) } else { self.note_refetch(ids) }
	}

	/// Sends the mail changes that are due as one `Email/set` (at most `maxObjectsInSet`): read marks and stars as
	/// keyword patches, moves as one `mailboxIds` each, deletions for good as `destroy`. False when there was nothing
	/// to send.
	///
	/// What the request came to decides: one that never left (no connection) or failed on the server (a 5xx: an
	/// outage must not use the changes up) waits uncounted, with the engine's backoff; one that may have been done
	/// (sent with the answer lost, or a 5xx) is marked [`SENT`], so undo never just drops it; a request the server
	/// refused as a whole (a 4xx such as 409 or 412) counts against its actions, since it would be refused again. Per message, the
	/// server's own answer: taken is done; not found means the message is gone (its changes go, and so does the
	/// message here, except a deletion, which is then done); refused for good (forbidden, invalid) is dropped, the
	/// message read again and the person told; anything else counts, and is given up after
	/// [`crate::outbox::MAX_ATTEMPTS`] the same way.
	fn flush_outbox(&mut self) -> Outcome<bool> {
		let now = now();
		if now < self.mail_pause_until {
			return Ok(false);
		}
		let actions: Vec<Action> = self
			.outbox
			.ready("mail", now)?
			.into_iter()
			.filter(|action| MAIL_KINDS.contains(&action.kind.as_str()))
			.collect();
		if actions.is_empty() {
			return Ok(false);
		}
		if !self.can_organize {
			// Signed in without `mail:organize` (or read-only): the server would refuse every one.
			self.give_up_mail(&actions.iter().collect::<Vec<_>>())?;
			self.tell(mail_notice("read_only", ""));
			self.count_waiting()?;
			return Ok(true);
		}
		let per_set = self.client().session.max_objects_in_set.max(1);
		let mut batch: Vec<Action> = actions.into_iter().take(per_set).collect();
		let mut update = serde_json::Map::new();
		let mut destroy = Vec::new();
		for action in &batch {
			let value = field_value(&action.payload);
			match action.kind.as_str() {
				MAIL_SEEN => {
					update
						.insert(action.entity_id.clone(), json!({ "keywords/$seen": value.as_bool().unwrap_or(true) }));
				}
				MAIL_FLAGGED => {
					update.insert(
						action.entity_id.clone(),
						json!({ "keywords/$flagged": value.as_bool().unwrap_or(false) }),
					);
				}
				MAIL_MOVE => {
					let mut to = serde_json::Map::new();
					to.insert(value.as_str().unwrap_or_default().to_string(), Value::Bool(true));
					update.insert(action.entity_id.clone(), json!({ "mailboxIds": to }));
				}
				_ => destroy.push(action.entity_id.clone()),
			}
		}
		let mut args = serde_json::Map::new();
		if !update.is_empty() {
			args.insert("update".into(), Value::Object(update));
		}
		if !destroy.is_empty() {
			args.insert("destroy".into(), json!(destroy));
		}
		// Marked as possibly done before the request leaves (Undo then sends the opposite rather than drop it, even
		// when nothing can be written after the answer), and unmarked only when it certainly did nothing.
		let fresh: Vec<usize> =
			batch.iter().enumerate().filter(|(_, action)| action.step.is_none()).map(|(index, _)| index).collect();
		self.outbox.set_steps(&fresh.iter().map(|&index| &batch[index]).collect::<Vec<_>>(), Some(SENT))?;
		let outcome = self.client().call(vec![Call::new("Email/set", Value::Object(args), "s")]);
		if may_have_been_done(&outcome) {
			for &index in &fresh {
				batch[index].step = Some(SENT.into());
			}
		} else {
			self.outbox.set_steps(&fresh.iter().map(|&index| &batch[index]).collect::<Vec<_>>(), None)?;
		}
		let batch: Vec<&Action> = batch.iter().collect();
		let delay = self.backoff.as_secs() as i64;
		let answers = match outcome {
			Ok(answers) => answers,
			Err(JmapError::Status(429, _)) => {
				self.mail_pause_until = self::now() + WRITE_PAUSE;
				self.outbox.postpone(&batch, "the server asked to wait", now, WRITE_PAUSE)?;
				return Ok(false);
			}
			Err(JmapError::InsufficientScope(scopes)) if scopes.iter().any(|scope| scope == ORGANIZE_SCOPE) => {
				self.set_can_organize(false);
				self.give_up_mail(&batch)?;
				self.tell(mail_notice("read_only", ""));
				self.count_waiting()?;
				return Ok(true);
			}
			// 401 is the sign-in's (refreshed in the client, or the account signed out), 408 a timeout and 429 above.
			Err(JmapError::Status(status, detail)) if (400..500).contains(&status) && !matches!(status, 401 | 408) => {
				// Refused as a whole: the same request would be refused again, so it counts.
				let reason = format!("the server answered {status}");
				self.count_refusal(&batch, &reason, now)?;
				eprintln!("kite-sync: Email/set refused ({status}): {detail}");
				return Ok(true);
			}
			Err(error) => {
				self.outbox.postpone(&batch, &error.to_string(), now, delay)?;
				return Err(error.into());
			}
		};
		let answer = match method_answer(&answers, "s", "Email/set")? {
			Ok(answer) => answer.clone(),
			Err(kind) if matches!(kind.as_str(), "forbidden" | "accountReadOnly") => {
				self.set_can_organize(false);
				self.give_up_mail(&batch)?;
				self.tell(mail_notice("read_only", ""));
				self.count_waiting()?;
				return Ok(true);
			}
			Err(kind) if matches!(kind.as_str(), "serverFail" | "serverUnavailable" | "serverPartialFail") => {
				self.outbox.postpone(&batch, &kind, now, delay)?;
				return Ok(false);
			}
			Err(kind) => {
				self.count_refusal(&batch, &kind, now)?;
				return Ok(true);
			}
		};
		let keys = |name: &str| -> HashSet<String> {
			match answer.args.get(name) {
				Some(Value::Object(map)) => map.keys().cloned().collect(),
				Some(Value::Array(ids)) => ids.iter().filter_map(Value::as_str).map(str::to_string).collect(),
				_ => HashSet::new(),
			}
		};
		let updated = keys("updated");
		let destroyed = keys("destroyed");
		let not_updated = answer.args.get("notUpdated").and_then(Value::as_object).cloned().unwrap_or_default();
		let not_destroyed = answer.args.get("notDestroyed").and_then(Value::as_object).cloned().unwrap_or_default();
		let mut done = Vec::new();
		let mut gone = Vec::new();
		let mut given_up = Vec::new();
		let mut refused: Vec<(&Action, String)> = Vec::new();
		let mut reasons = Vec::new();
		for action in &batch {
			let destroying = action.kind == MAIL_DESTROY;
			if (destroying && destroyed.contains(&action.entity_id))
				|| (!destroying && updated.contains(&action.entity_id))
			{
				done.push(*action);
				continue;
			}
			let error =
				if destroying { not_destroyed.get(&action.entity_id) } else { not_updated.get(&action.entity_id) };
			let kind = error.and_then(|error| error.get("type")).and_then(Value::as_str).unwrap_or("notUpdated");
			match kind {
				// Deleting what is gone is done; anything else of a message that is gone goes with it.
				"notFound" if destroying => done.push(*action),
				"notFound" => gone.push(action.entity_id.clone()),
				"forbidden" | "invalidPatch" | "invalidProperties" | "tooLarge" => {
					let description = error.and_then(|error| error.get("description")).and_then(Value::as_str);
					reasons.push(description.unwrap_or_default().to_string());
					given_up.push(*action);
				}
				_ => refused.push((*action, kind.to_string())),
			}
		}
		self.outbox.done(&done)?;
		self.remove_gone(&gone)?;
		for (action, kind) in &refused {
			self.note_exhausted(&[*action])?;
			let dropped = self.outbox.refused(&[*action], kind, now)?;
			if !dropped.is_empty() {
				given_up.push(*action);
				reasons.push(String::new());
			}
		}
		if !given_up.is_empty() {
			self.give_up_mail(&given_up)?;
			let reason = reasons.into_iter().find(|reason| !reason.is_empty()).unwrap_or_default();
			self.tell(mail_notice("refused", &reason));
		}
		if !gone.is_empty() {
			(self.notify)(SyncEvent::Changed);
		}
		self.count_waiting()?;
		Ok(true)
	}

	/// The server refused these changes (the request as a whole): each counts, and one refused
	/// [`crate::outbox::MAX_ATTEMPTS`] times is given up (dropped, its message read again, the person told).
	fn count_refusal(&mut self, batch: &[&Action], reason: &str, now: i64) -> Outcome<()> {
		self.note_exhausted(batch)?;
		let given_up = self.outbox.refused(batch, reason, now)?;
		if !given_up.is_empty() {
			self.give_up_mail(&given_up.iter().collect::<Vec<_>>())?;
			self.tell(mail_notice("refused", ""));
			self.count_waiting()?;
		}
		Ok(())
	}
}

/// The field changes an undo record holds, as [`Outbox::queue_field`] takes them: `(id, new value, value now)`.
fn field_changes(changes: &[(String, Value, Value)]) -> Vec<(String, Value, Value)> {
	changes.iter().map(|(id, before, after)| (id.clone(), after.clone(), before.clone())).collect()
}

/// Whether the server may have done what a request asked, from what it came to: an answer (whatever it says per
/// message), a server error, or a request sent whose answer was lost. One that never left (no connection, a name
/// that did not resolve), a refusal or a failed sign-in did nothing.
fn may_have_been_done(outcome: &Result<Vec<Answer>, JmapError>) -> bool {
	match outcome {
		Ok(_) => true,
		Err(JmapError::Status(status, _)) => *status >= 500,
		Err(JmapError::Protocol(_)) => true,
		Err(JmapError::Http(error)) => {
			matches!(error, HttpError::Dropped(_) | HttpError::Timeout(_) | HttpError::Body(_) | HttpError::TooLarge(_))
		}
		Err(_) => false,
	}
}

/// The calls that read the mailboxes (`m`) and the Email state at that moment (`e`, an `Email/get` of no ids).
fn mailbox_calls() -> Vec<Call> {
	vec![
		Call::new("Mailbox/get", json!({ "ids": null, "properties": MAILBOX_PROPERTIES }), "m"),
		Call::new("Email/get", json!({ "ids": [], "properties": ["id"] }), "e"),
	]
}

/// The mailboxes and both states, as [`mailbox_calls`] read them.
struct Mailboxes {
	mailboxes: Vec<JmapMailbox>,
	mailbox_state: String,
	email_state: String,
}

impl Mailboxes {
	fn from_answers(answers: &[Answer]) -> Outcome<Mailboxes> {
		let mailbox = expect_method(answers, "m", "Mailbox/get", &["list", "state"])?;
		let email = expect_method(answers, "e", "Email/get", &["state"])?;
		Ok(Mailboxes {
			mailboxes: mailbox.list().iter().filter_map(JmapMailbox::parse).collect(),
			mailbox_state: mailbox.text("state").unwrap_or_default().to_string(),
			email_state: email.text("state").unwrap_or_default().to_string(),
		})
	}
}

/// The messages of `changes` the cache notes as not yet in the outbox (none when nothing is queued: the demo).
fn noted(queue: bool, changes: &[(String, Value, Value)]) -> Vec<String> {
	if queue { changes.iter().map(|(id, _, _)| id.clone()).collect() } else { Vec::new() }
}

/// What an `Email/changes` answer must carry before anything is applied.
const CHANGES_FIELDS: &[&str] = &["newState", "created", "updated", "destroyed"];

fn protocol(detail: String) -> SyncError {
	SyncError::Jmap(JmapError::Protocol(detail))
}

fn method_failed(method: &str, kind: &str) -> SyncError {
	protocol(format!("{method} failed: {kind}"))
}

/// The answer to call `id`: `method`'s own (`Ok`), or the type of the error the server gave instead (`Err`), for a
/// caller that handles some errors itself. A missing answer, or one from another method, fails the step.
fn method_answer<'a>(answers: &'a [Answer], id: &str, method: &str) -> Outcome<Result<&'a Answer, String>> {
	let answer =
		answers.iter().find(|answer| answer.id == id).ok_or_else(|| protocol(format!("no answer to call {id}")))?;
	if answer.name == "error" {
		return Ok(Err(answer.text("type").unwrap_or("serverFail").to_string()));
	}
	if answer.name != method {
		return Err(protocol(format!("call {id} was answered by {} instead of {method}", answer.name)));
	}
	Ok(Ok(answer))
}

/// Fails unless the answer carries every one of `fields`: a server that answers without them must not read as
/// "nothing there", which would empty the cache.
fn check_fields(answer: &Answer, method: &str, fields: &[&str]) -> Outcome<()> {
	match fields.iter().find(|field| answer.args.get(**field).is_none_or(Value::is_null)) {
		Some(field) => Err(protocol(format!("{method} answered without {field}"))),
		None => Ok(()),
	}
}

/// `method`'s successful answer to call `id`, with `fields`; anything else fails the step before the cache changes.
fn expect_method<'a>(answers: &'a [Answer], id: &str, method: &str, fields: &[&str]) -> Outcome<&'a Answer> {
	let answer = method_answer(answers, id, method)?.map_err(|kind| method_failed(method, &kind))?;
	check_fields(answer, method, fields)?;
	Ok(answer)
}

#[cfg(test)]
mod tests;
