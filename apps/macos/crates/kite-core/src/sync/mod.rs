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
//! - **Bodies.** Fetched 50 per request, newest first, the open conversation before anything else.
//! - **Changes.** Every poll asks `Email/changes` first. Kite answers `cannotCalculateChanges` until its change log
//!   exists (B2), and then the revision fallback runs: the state string carries one revision per Kite mailbox, so
//!   only the lists of mailboxes whose revision moved are read again, newest 200 each, and any message here that is
//!   missing from that window is asked for by id: not found means deleted, found means moved.
//! - **The outbox.** A local change (marking read) is queued in the outbox database, then written here at once, and
//!   sent as `Email/set`; until the server has confirmed it, a sync keeps the local state.
//! - **Answers.** A method error inside an HTTP 200 (Kite's `serverFail`), or an answer without the fields it must
//!   carry, fails the step before the cache changes; only the errors the engine expects (`cannotCalculateChanges`,
//!   `anchorNotFound`) are handled in place.

pub mod apply;
pub mod revision;

use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

pub use apply::{Applied, SyncList, Target};

use crate::account::{AuthError, Credentials};
use crate::http::{HttpError, Transport};
use crate::images;
use crate::jmap::{
	Answer, Call, EmailBody, EmailSummary, JmapClient, JmapError, JmapMailbox, MAILBOX_PROPERTIES, SUMMARY_PROPERTIES,
	body_get_args, result_ids,
};
use crate::oauth::ORGANIZE_SCOPE;
use crate::outbox::{Action, MAIL_SEEN, Outbox};
use crate::store::{OpenError, Store};

/// The newest messages of a list the first request reads.
pub const FIRST_PAGE: usize = 100;
/// A backfill page.
pub const PAGE: usize = 200;
/// How many of a changed list's newest messages the revision fallback compares.
pub const CHANGE_WINDOW: usize = 200;
/// Bodies per request.
pub const BODY_BATCH: usize = 50;
/// The offline window: this many messages or this many days, whichever holds more.
pub const OFFLINE_MESSAGES: i64 = 5_000;
pub const OFFLINE_DAYS: i64 = 90;
/// Lists per request (two calls each, within Kite's 32 calls per request).
pub const LISTS_PER_REQUEST: usize = 16;
/// How often the server is asked for changes while nothing else asks.
pub const POLL_INTERVAL: Duration = Duration::from_secs(60);
const MAX_BACKOFF: Duration = Duration::from_secs(300);

const STATE_KEY: &str = "email_state";

/// What the UI asks the engine to do.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SyncCommand {
	/// Ask the server for changes now.
	SyncNow,
	/// A conversation was opened: fetch its bodies first, then inline its `cid:` images.
	Open(i64),
	/// Mark a conversation's messages read (the UI already shows them read).
	MarkRead(i64),
	/// Load a conversation's remote images through Kite's proxy.
	LoadImages(i64),
	/// Pause or resume background work (backfill and bodies); what the person asks for still runs.
	SetPaused(bool),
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
	/// Its name in logs and in [`SyncCommand::Domain`].
	fn name(&self) -> &'static str;
	/// One unit of work, most urgent first. `context.due` is set once per poll (and when a sync is asked for). False
	/// when there is nothing to do until then.
	fn step(&mut self, context: &mut DomainContext<'_>) -> Outcome<bool>;
	/// A command the UI sent to this domain.
	fn handle(&mut self, command: Value);
}

/// What a domain's step works with.
pub struct DomainContext<'a> {
	pub client: &'a JmapClient,
	pub outbox: &'a Outbox,
	pub notify: &'a Notify,
	/// Background work waits (Low Power Mode, a low battery).
	pub paused: bool,
	/// The poll interval has passed, or a sync was asked for.
	pub due: bool,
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

type Outcome<T> = std::result::Result<T, SyncError>;

/// The running engine, from the UI's side.
pub struct SyncHandle {
	commands: Sender<SyncCommand>,
	thread: Option<JoinHandle<()>>,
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

/// Starts the engine on a thread of its own.
pub fn spawn(config: EngineConfig, notify: Notify) -> std::io::Result<SyncHandle> {
	let (commands, receiver) = mpsc::channel();
	let thread = std::thread::Builder::new().name("kite-sync".into()).spawn(move || {
		match Engine::open(config, notify.clone()) {
			Ok(mut engine) => engine.run(&receiver),
			Err(error) => notify(SyncEvent::Stopped(error.to_string())),
		}
	})?;
	Ok(SyncHandle { commands, thread: Some(thread) })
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
	sync_due: bool,
	next_poll: Instant,
	backoff: Duration,
	outbox_retry_at: Option<Instant>,
	opened: VecDeque<i64>,
	remote_images: VecDeque<i64>,
	status: SyncStatus,
	stop: bool,
}

impl Engine {
	pub fn open(config: EngineConfig, notify: Notify) -> Outcome<Engine> {
		let store = Store::open_cache(&config.database).map_err(SyncError::Open)?;
		let outbox = Outbox::open(&config.outbox)?;
		let first_sync = store.sync_value(STATE_KEY)?.is_none();
		let last_synced = store.sync_value("last_synced")?.and_then(|value| value.parse().ok());
		Ok(Engine {
			config,
			notify,
			store,
			outbox,
			client: None,
			can_organize: false,
			paused: false,
			sync_due: true,
			next_poll: Instant::now(),
			backoff: Duration::from_secs(5),
			outbox_retry_at: None,
			opened: VecDeque::new(),
			remote_images: VecDeque::new(),
			status: SyncStatus { first_sync, last_synced, ..SyncStatus::default() },
			stop: false,
		})
	}

	pub fn store(&self) -> &Store {
		&self.store
	}

	fn set_status(&mut self, change: impl FnOnce(&mut SyncStatus)) {
		let before = self.status.clone();
		change(&mut self.status);
		if self.status != before {
			(self.notify)(SyncEvent::Status(self.status.clone()));
		}
	}

	pub fn run(&mut self, commands: &Receiver<SyncCommand>) {
		while !self.stop {
			while let Ok(command) = commands.try_recv() {
				self.handle(command);
			}
			if self.stop {
				break;
			}
			match self.step() {
				Ok(true) => continue,
				Ok(false) => {}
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
					self.next_poll = Instant::now() + self.backoff;
					self.sync_due = true;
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
			let wait = self.next_poll.saturating_duration_since(Instant::now());
			match commands.recv_timeout(wait) {
				Ok(command) => self.handle(command),
				Err(RecvTimeoutError::Timeout) => self.sync_due = true,
				Err(RecvTimeoutError::Disconnected) => self.stop = true,
			}
		}
	}

	pub fn handle(&mut self, command: SyncCommand) {
		match command {
			SyncCommand::SyncNow => {
				self.sync_due = true;
				self.next_poll = Instant::now();
				self.outbox_retry_at = None;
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
			SyncCommand::LoadImages(key) => {
				if !self.remote_images.contains(&key) {
					self.remote_images.push_back(key);
				}
			}
			SyncCommand::SetPaused(paused) => {
				self.paused = paused;
				self.set_status(|status| status.paused = paused);
			}
			SyncCommand::Domain { domain, command } => {
				if let Some(task) = self.config.domains.iter_mut().find(|task| task.name() == domain) {
					task.handle(command);
				}
			}
			SyncCommand::Shutdown => self.stop = true,
		}
	}

	/// One unit of work, most urgent first. False when there is nothing to do until the next poll.
	pub fn step(&mut self) -> Outcome<bool> {
		if self.config.offline {
			// Everything is local: what was opened is there, and remote images have nowhere to come from.
			if let Some(key) = self.opened.pop_front() {
				(self.notify)(SyncEvent::BodiesReady(key));
				return Ok(true);
			}
			if let Some(key) = self.remote_images.pop_front() {
				let images = HashMap::new();
				(self.notify)(SyncEvent::Images { conversation_key: key, remote: true, images, failed: 0 });
				return Ok(true);
			}
			return Ok(false);
		}
		if self.client.is_none() {
			self.connect()?;
		}
		if self.sync_due && Instant::now() >= self.next_poll {
			self.sync()?;
			return Ok(true);
		}
		if self.flush_outbox()? {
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
		let ids = self.store.messages_without_body(BODY_BATCH as i64)?;
		if !ids.is_empty() {
			self.fetch_bodies(&ids)?;
			return Ok(true);
		}
		Ok(false)
	}

	/// Runs one step of each other domain; true when one did work.
	fn step_domains(&mut self, due: bool) -> Outcome<bool> {
		let Some(client) = self.client.as_ref() else { return Ok(false) };
		let mut context =
			DomainContext { client, outbox: &self.outbox, notify: &self.notify, paused: self.paused, due };
		let mut worked = false;
		for task in &mut self.config.domains {
			worked |= task.step(&mut context)?;
			if worked && !due {
				break;
			}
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
		self.can_organize =
			!client.session.read_only && self.config.credentials.scopes().iter().any(|scope| scope == ORGANIZE_SCOPE);
		self.client = Some(client);
		Ok(())
	}

	fn lists_per_request(&self) -> usize {
		(self.client().session.max_calls / 2).clamp(1, LISTS_PER_REQUEST)
	}

	/// Reads every JMAP Mailbox: the mailboxes and the state they were read at.
	fn read_mailboxes(&self) -> Outcome<(Vec<JmapMailbox>, String)> {
		let answers = self.client().call(vec![Call::new(
			"Mailbox/get",
			json!({ "ids": null, "properties": MAILBOX_PROPERTIES }),
			"m",
		)])?;
		let answer = expect_method(&answers, "m", "Mailbox/get", &["list", "state"])?;
		Ok((
			answer.list().iter().filter_map(JmapMailbox::parse).collect(),
			answer.text("state").unwrap_or_default().to_string(),
		))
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
		let pending = self.outbox.pending_targets(MAIL_SEEN)?;
		let emails: Vec<EmailSummary> = pages.iter().flat_map(|page| page.emails.iter().cloned()).collect();
		self.store.apply_summaries(&emails, &targets, &pending)?;
		Ok(())
	}

	/// The first sync, or the changes since the last one.
	pub fn sync(&mut self) -> Outcome<()> {
		self.set_status(|status| status.syncing = true);
		match self.store.sync_value(STATE_KEY)? {
			None => self.first_sync()?,
			Some(state) => self.changes(&state)?,
		}
		self.step_domains(true)?;
		self.sync_due = false;
		self.backoff = Duration::from_secs(5);
		self.next_poll = Instant::now() + self.config.poll_interval;
		let synced = now();
		self.store.set_sync_value("last_synced", &synced.to_string())?;
		self.set_status(|status| {
			status.syncing = false;
			status.first_sync = false;
			status.offline = None;
			status.last_synced = Some(synced);
		});
		Ok(())
	}

	fn first_sync(&mut self) -> Outcome<()> {
		self.set_status(|status| status.first_sync = true);
		let (mailboxes, state) = self.read_mailboxes()?;
		self.store.apply_mailboxes(&mailboxes)?;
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
		self.store.set_sync_value(STATE_KEY, &state)?;
		Ok(())
	}

	/// `Email/changes` when the server keeps a change log; the revision fallback otherwise.
	fn changes(&mut self, old_state: &str) -> Outcome<()> {
		let answers = self.client().call(vec![
			Call::new("Email/changes", json!({ "sinceState": old_state, "maxChanges": 500 }), "c"),
			Call::new("Mailbox/get", json!({ "ids": null, "properties": MAILBOX_PROPERTIES }), "m"),
		])?;
		let mailbox_answer = expect_method(&answers, "m", "Mailbox/get", &["list", "state"])?;
		let mailboxes: Vec<JmapMailbox> = mailbox_answer.list().iter().filter_map(JmapMailbox::parse).collect();
		let new_state = mailbox_answer.text("state").unwrap_or_default().to_string();
		match method_answer(&answers, "c", "Email/changes")? {
			Ok(changes) => {
				check_fields(changes, "Email/changes", CHANGES_FIELDS)?;
				self.apply_change_log(changes, &mailboxes)
			}
			Err(kind) if kind == "cannotCalculateChanges" => self.revision_fallback(old_state, &new_state, &mailboxes),
			Err(kind) => Err(method_failed("Email/changes", &kind)),
		}
	}

	/// The change log's answer (B2): get what was created or updated, delete what was destroyed.
	fn apply_change_log(&mut self, first: &Answer, mailboxes: &[JmapMailbox]) -> Outcome<()> {
		self.store.apply_mailboxes(mailboxes)?;
		let mut answer = first.clone();
		loop {
			let mut ids = answer.strings("created");
			ids.extend(answer.strings("updated"));
			let destroyed = answer.strings("destroyed");
			self.get_and_apply(&ids)?;
			self.store.remove_messages(&destroyed)?;
			let new_state = answer.text("newState").unwrap_or_default().to_string();
			self.store.set_sync_value(STATE_KEY, &new_state)?;
			if answer.args.get("hasMoreChanges").and_then(Value::as_bool) != Some(true) {
				break;
			}
			let answers = self.client().call(vec![Call::new(
				"Email/changes",
				json!({ "sinceState": new_state, "maxChanges": 500 }),
				"c",
			)])?;
			answer = match method_answer(&answers, "c", "Email/changes")? {
				Ok(answer) => {
					check_fields(answer, "Email/changes", CHANGES_FIELDS)?;
					answer.clone()
				}
				// The log no longer reaches back far enough: read the changed lists again.
				Err(kind) if kind == "cannotCalculateChanges" => {
					return self.revision_fallback("", &new_state, mailboxes);
				}
				Err(kind) => return Err(method_failed("Email/changes", &kind)),
			};
		}
		(self.notify)(SyncEvent::Changed);
		Ok(())
	}

	/// PLAN.md 2.3: compare the per-mailbox revisions, read the newest window of each changed mailbox's lists again,
	/// and ask for anything here that left the window.
	fn revision_fallback(&mut self, old_state: &str, new_state: &str, mailboxes: &[JmapMailbox]) -> Outcome<()> {
		let all = mailboxes.iter().filter(|mailbox| mailbox.parent_id.is_none()).map(|mailbox| mailbox.id.clone());
		let change = revision::compare(old_state, new_state, all.collect::<Vec<_>>().into_iter());
		if change.is_empty() {
			return Ok(());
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
		let mut missing: Vec<String> = Vec::new();
		self.read_pages(requests, |engine, results| {
			let pages = PageResult::pages(results);
			engine.apply_pages(&pages)?;
			for page in &pages {
				let window: HashSet<&str> = page.ids.iter().map(String::as_str).collect();
				let since = if page.ids.len() >= CHANGE_WINDOW {
					page.emails.iter().map(|email| email.received_at).min()
				} else {
					None
				};
				for id in engine.store.list_message_ids(page.list.mailbox_key, &page.list.list, since)? {
					if !window.contains(id.as_str()) {
						missing.push(id);
					}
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
		self.get_and_apply(&missing)?;
		self.store.set_sync_value(STATE_KEY, new_state)?;
		(self.notify)(SyncEvent::Changed);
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
			let pending = self.outbox.pending_targets(MAIL_SEEN)?;
			self.store.apply_summaries(&emails, &targets, &pending)?;
			let mut gone = answer.strings("notFound");
			gone.extend(
				emails
					.iter()
					.filter(|email| email.mailbox_id.as_ref().is_none_or(|id| !targets.contains_key(id)))
					.map(|email| email.id.clone()),
			);
			self.store.remove_messages(&gone)?;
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
			let held = engine.store.message_count()?;
			for page in &pages {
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

	fn fetch_bodies(&mut self, ids: &[String]) -> Outcome<()> {
		for chunk in ids.chunks(BODY_BATCH) {
			self.fetch_body_batch(chunk)?;
		}
		Ok(())
	}

	/// One `Email/get` of bodies. An answer larger than the app reads is asked for again in halves, and a single
	/// message that is still too large is marked unavailable, so background fetching never stalls on one batch.
	fn fetch_body_batch(&mut self, ids: &[String]) -> Outcome<()> {
		let answers = match self.client().call(vec![Call::new("Email/get", body_get_args(json!(ids)), "b")]) {
			Ok(answers) => answers,
			Err(JmapError::Http(HttpError::TooLarge(_))) if ids.len() > 1 => {
				let (first, second) = ids.split_at(ids.len() / 2);
				self.fetch_body_batch(first)?;
				return self.fetch_body_batch(second);
			}
			Err(JmapError::Http(HttpError::TooLarge(_))) => {
				self.store.mark_bodies_unavailable(ids)?;
				return Ok(());
			}
			Err(error) => return Err(error.into()),
		};
		let answer = expect_method(&answers, "b", "Email/get", &["list"])?;
		let bodies: Vec<EmailBody> = answer.list().iter().filter_map(EmailBody::parse).collect();
		let not_found = answer.strings("notFound");
		self.store.apply_bodies(&bodies)?;
		self.store.remove_messages(&not_found)?;
		let answered: HashSet<&str> =
			bodies.iter().map(|body| body.id.as_str()).chain(not_found.iter().map(String::as_str)).collect();
		let unanswered: Vec<String> = ids.iter().filter(|id| !answered.contains(id.as_str())).cloned().collect();
		self.store.mark_bodies_unavailable(&unanswered)?;
		Ok(())
	}

	fn open_conversation(&mut self, key: i64) -> Outcome<()> {
		let ids = self.store.conversation_messages_without_body(&[key])?;
		if !ids.is_empty() {
			self.fetch_bodies(&ids)?;
		}
		(self.notify)(SyncEvent::BodiesReady(key));
		self.load_images(key, false)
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
		if ids.is_empty() {
			return Ok(());
		}
		if !self.config.offline {
			let changes: Vec<(String, Value)> = ids.into_iter().map(|id| (id, Value::Bool(true))).collect();
			self.outbox.queue(MAIL_SEEN, &changes, now())?;
			self.outbox_retry_at = None;
		}
		self.store.mark_conversation_read(key)?;
		(self.notify)(SyncEvent::Changed);
		Ok(())
	}

	/// Sends waiting actions as one `Email/set`. False when there was nothing to send (or it waits for a retry).
	fn flush_outbox(&mut self) -> Outcome<bool> {
		if self.outbox_retry_at.is_some_and(|at| Instant::now() < at) {
			return Ok(false);
		}
		let actions: Vec<Action> =
			self.outbox.pending()?.into_iter().filter(|action| action.kind == MAIL_SEEN).collect();
		if actions.is_empty() {
			return Ok(false);
		}
		if !self.can_organize {
			// Signed in without `mail:organize` (or read-only): the server would refuse every one.
			self.outbox.done(&actions.iter().collect::<Vec<_>>())?;
			return Ok(false);
		}
		let per_set = self.client().session.max_objects_in_get.max(1);
		let batch: Vec<&Action> = actions.iter().take(per_set).collect();
		let mut update = serde_json::Map::new();
		for action in &batch {
			update.insert(action.target.clone(), json!({ "keywords/$seen": action.payload.as_bool().unwrap_or(true) }));
		}
		let answers = match self.client().call(vec![Call::new("Email/set", json!({ "update": update }), "s")]) {
			Ok(answers) => answers,
			Err(error) => {
				if !error.is_transient() && !matches!(error, JmapError::Auth(_)) {
					self.outbox.failed(&batch, &error.to_string())?;
				}
				return Err(error.into());
			}
		};
		let answer = match method_answer(&answers, "s", "Email/set")? {
			Ok(answer) => answer,
			Err(kind) => {
				self.outbox.failed(&batch, &kind)?;
				self.outbox_retry_at = Some(Instant::now() + self.backoff);
				return Ok(false);
			}
		};
		let updated: HashSet<String> = answer
			.args
			.get("updated")
			.and_then(Value::as_object)
			.map(|map| map.keys().cloned().collect())
			.unwrap_or_default();
		let refused = answer.args.get("notUpdated").and_then(Value::as_object).cloned().unwrap_or_default();
		let mut done = Vec::new();
		let mut retry = Vec::new();
		for action in &batch {
			if updated.contains(&action.target) {
				done.push(*action);
			} else if let Some(error) = refused.get(&action.target) {
				let kind = error.get("type").and_then(Value::as_str).unwrap_or_default();
				// The message is gone or this account may not change it: the next sync shows the server's state.
				if matches!(kind, "notFound" | "forbidden" | "invalidPatch" | "invalidProperties") {
					done.push(*action);
				} else {
					retry.push(*action);
				}
			} else {
				retry.push(*action);
			}
		}
		self.outbox.done(&done)?;
		if !retry.is_empty() {
			self.outbox.failed(&retry, "not updated")?;
			self.outbox_retry_at = Some(Instant::now() + self.backoff);
		}
		Ok(!done.is_empty())
	}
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
