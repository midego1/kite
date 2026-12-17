//! The window's frame (PLAN.md section 5.4): the still sky, the smoked rail and the host beside it, which shows mail
//! (the list and the reader as sheets of glass) or a module's view (section 7.7). Before an account is open the host
//! shows the sign-in screen instead. The shell owns the account: it starts its sync engine, carries the engine's
//! events to the views, pauses background sync while the Mac saves energy, and signs out. Its last element is the
//! paint hook that stops the launch clock.

use std::cell::Cell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use futures::FutureExt as _;
use futures::StreamExt as _;
use futures::channel::mpsc;
use futures::future::Shared;
use gpui::{
	AnyElement, AnyView, App, AppContext as _, Bounds, Context, Entity, FocusHandle, Focusable, FontWeight, Global,
	InteractiveElement as _, IntoElement, ParentElement as _, Render, Role, SharedString,
	StatefulInteractiveElement as _, Styled as _, Task, TitlebarOptions, WeakEntity, Window, WindowAppearance,
	WindowBounds, WindowOptions, canvas, div, point, prelude::FluentBuilder, px, size,
};
use kite_core::account::{AccountRecord, SecretStore, load_accounts, save_accounts};
use kite_core::compose::store::{DraftStore, HeldSends};
use kite_core::http::Transport;
use kite_core::models::{Folder, ListKind};
use kite_core::signin;
use kite_core::sync::{SyncCommand, SyncEvent, SyncStatus};
use kite_core::timing::{Metric, TimingLog};
use kite_glass::kit::{self, ButtonKind};
use kite_glass::{Appearance, Depth, Theme};

use crate::account::{Account, KeychainSecrets, POWER_CHECK, Source};
use crate::launch_clock;
use crate::mail::{ActiveMail, MailView};
use crate::modules::{self, ModuleEvent, ModuleEvents, ModuleHost};
use crate::palette::{Palette, PaletteEvent};
use crate::signin_view::{SignInEvent, SignInView};
use crate::smoke::Smoke;

/// How this run was started (environment variables, see main.rs).
#[derive(Clone, Debug)]
pub struct Options {
	/// `kind` of the launch measurement: `warm`, `cold`, `ci` or `manual`.
	pub launch_kind: String,
	/// Quit shortly after the first frame (the launch benchmark).
	pub autoquit: bool,
	/// Run the smoke checks after the first frame and exit with their result (on the demo mailbox).
	pub smoke: bool,
	/// Open the invented demo mailbox instead of an account (`KITE_DEMO=1`).
	pub demo: bool,
	/// Type the search benchmark's queries after the first rows, then quit (`KITE_BENCH_SEARCH=1`).
	pub bench_search: bool,
	/// Milliseconds since the process started at the steps before the first frame (`launch_main`: `main` runs,
	/// `launch_app`: GPUI's application is ready), recorded with it, so a slow launch shows where the time went.
	pub launch_marks: Vec<(&'static str, f64)>,
}

/// What every window reads: the theme override, the accessibility setting and the timing log.
pub struct AppState {
	/// Set by "Switch Light and Dark"; None follows the system.
	pub appearance_override: Option<Appearance>,
	/// The system's Reduce Transparency, read at launch and whenever a window becomes active again (the setting is
	/// changed in System Settings, so Kite is not the active app meanwhile).
	pub reduce_transparency: bool,
	pub platform: Arc<dyn kite_mac::Platform>,
	/// The network, for sign-in and sync (`UreqTransport`).
	pub transport: Arc<dyn Transport>,
	pub log: Rc<TimingLog>,
	/// The launch measurement's `kind` (`Options::launch_kind`), for measurements taken outside the shell.
	pub launch_kind: String,
}

impl Global for AppState {}

fn system_appearance(appearance: WindowAppearance) -> Appearance {
	match appearance {
		WindowAppearance::Dark | WindowAppearance::VibrantDark => Appearance::Dark,
		WindowAppearance::Light | WindowAppearance::VibrantLight => Appearance::Light,
	}
}

/// The theme a window draws with now.
pub fn theme(window: &Window, cx: &App) -> Theme {
	let state = cx.global::<AppState>();
	let appearance = state.appearance_override.unwrap_or_else(|| system_appearance(window.appearance()));
	Theme::new(appearance, state.reduce_transparency)
}

/// "Switch Light and Dark": flips what the windows show, from whatever they show now (the last choice, else the
/// system's). It reads no window: a key runs this while its window is being updated, so the window cannot be read.
pub fn toggle_appearance(cx: &mut App) {
	let state = cx.global::<AppState>();
	let current = state.appearance_override.unwrap_or_else(|| system_appearance(cx.window_appearance()));
	let next = match current {
		Appearance::Light => Appearance::Dark,
		Appearance::Dark => Appearance::Light,
	};
	cx.global_mut::<AppState>().appearance_override = Some(next);
	cx.refresh_windows();
}

/// "About Kite": a small window with the version and where the source is.
pub fn show_about(cx: &mut App) {
	let bounds = Bounds::centered(None, size(px(360.), px(220.)), cx);
	let opened = cx.open_window(
		WindowOptions {
			window_bounds: Some(WindowBounds::Windowed(bounds)),
			titlebar: Some(TitlebarOptions {
				title: Some("About Kite".into()),
				appears_transparent: true,
				traffic_light_position: Some(point(px(14.), px(14.))),
			}),
			is_resizable: false,
			..Default::default()
		},
		|_, cx| cx.new(|_| About),
	);
	if let Err(error) = opened {
		eprintln!("[kite] could not open About: {error:#}");
	}
}

struct About;

impl Render for About {
	fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
		let theme = theme(window, cx);
		div().size_full().relative().child(kit::sky(&theme)).child(
			div().absolute().inset_0().p(px(theme.metrics.gap)).pt(px(36.)).flex().child(
				kit::sheet(&theme, Depth::Float)
					.size_full()
					.p(px(20.))
					.flex()
					.flex_col()
					.gap(px(6.))
					.text_color(theme.palette.ink)
					.child(div().text_size(px(20.)).font_weight(FontWeight::BOLD).child("Kite"))
					.child(
						div()
							.text_size(px(13.))
							.text_color(theme.palette.ink_2)
							.child(SharedString::from(format!("Version {}", env!("CARGO_PKG_VERSION")))),
					)
					.child(
						div()
							.text_size(px(13.))
							.text_color(theme.palette.ink_2)
							.child("Free software under the AGPL-3.0. Source: github.com/midego1/kite"),
					),
			),
		)
	}
}

/// The window's shell, for commands run from a key or a menu (sign out), and whether an account is open, which a
/// command's enabled check reads here: the menus are rebuilt while the shell is being updated, when the shell itself
/// cannot be read.
#[derive(Default)]
pub struct ActiveShell {
	pub shell: Option<WeakEntity<Shell>>,
	pub has_account: bool,
	/// The modules the rail lists (the server offers them and has not refused them), as of the last frame.
	pub modules: Vec<&'static str>,
	/// What the host shows, as of the last frame.
	pub section: Option<Section>,
}

impl Global for ActiveShell {}

pub fn active_shell(cx: &App) -> Option<Entity<Shell>> {
	cx.try_global::<ActiveShell>().and_then(|active| active.shell.as_ref()).and_then(WeakEntity::upgrade)
}

pub fn has_account(cx: &App) -> bool {
	cx.try_global::<ActiveShell>().is_some_and(|active| active.has_account)
}

/// Whether the rail lists a module (`⌘2` and `g c` check this).
pub fn module_available(cx: &App, id: &str) -> bool {
	cx.try_global::<ActiveShell>().is_some_and(|active| active.modules.contains(&id))
}

/// Whether the host shows mail (`⌘1`) or a module.
pub fn shows(cx: &App, section: Section) -> bool {
	cx.try_global::<ActiveShell>().is_some_and(|active| active.section == Some(section))
}

fn set_has_account(has_account: bool, cx: &mut App) {
	cx.global_mut::<ActiveShell>().has_account = has_account;
	crate::commands::refresh_menus(cx);
}

/// What the host beside the rail shows.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Section {
	Mail,
	/// A module's view ([`modules::Module::id`]).
	Module(&'static str),
}

/// The account's running parts, dropped together on sign-out.
struct Running {
	account: Account,
	/// The engine's word about the modules, for their views.
	module_events: Entity<ModuleEvents>,
	_events: Task<()>,
	_power: Task<()>,
	/// The modules' own work while the account runs (the Agenda's reminders).
	_background: Vec<Task<()>>,
}

/// The cached account on screen before its engine runs (its sign-in is being resumed, or never is: the launch and
/// search benchmarks): a module opens from the cache through it, its commands wait for the engine.
struct Cached {
	record: AccountRecord,
	commands: std::sync::mpsc::Sender<SyncCommand>,
	module_events: Entity<ModuleEvents>,
}

/// The window coming forward asks for a sync at most this often.
const FOCUS_SYNC: Duration = Duration::from_secs(30);

/// How long a stopped engine waits before it is started again.
const RESTART_DELAY: Duration = Duration::from_secs(15);

/// What signing out still has to do: the account's engine has stopped, its listing, tokens and folder go.
struct Forget {
	record: AccountRecord,
	source: Source,
	directory: std::path::PathBuf,
	/// What becomes of the drafts: kept while they hold sends ([`signin::remove_folder`]) but for those the person
	/// discarded, or deleted whatever they hold when they could not be read and the person chose so.
	drafts: signin::Drafts,
}

impl Forget {
	/// Runs off the UI thread. Each step can run again after a failure.
	fn run(&self, platform: Arc<dyn kite_mac::Platform>) -> Result<signin::Folder, String> {
		match &self.source {
			Source::Demo => forget_demo(&self.directory, &self.drafts),
			Source::Server(signed_in) => {
				let mut accounts = load_accounts();
				let secrets = KeychainSecrets(platform);
				let save = |list: &[AccountRecord]| save_accounts(list);
				signin::sign_out(Some(signed_in), &secrets, &mut accounts, &self.record, &save, &self.drafts)
					.map_err(|error| error.to_string())
			}
		}
	}
}

/// Signing out of the demo: its folder goes as an account's does, kept while its drafts hold sends.
fn forget_demo(directory: &std::path::Path, drafts: &signin::Drafts) -> Result<signin::Folder, String> {
	let removed = match drafts {
		signin::Drafts::DeleteAll => signin::remove_folder_anyway(directory).map(|()| signin::Folder::Removed),
		signin::Drafts::Keep(discarded) => signin::remove_folder(directory, discarded),
	};
	removed.map_err(|error| format!("the demo mailbox could not be deleted: {error}"))
}

/// Makes the demo mailbox at `folder` afresh, around the drafts of one kept for the sends they held.
fn reseed_demo(folder: &std::path::Path) -> Result<(), String> {
	match signin::remove_folder(folder, &[]).map_err(|error| error.to_string())? {
		signin::Folder::Removed => {}
		signin::Folder::Kept(_) => signin::clear_but_drafts(folder).map_err(|error| error.to_string())?,
	}
	std::fs::create_dir_all(folder).map_err(|error| error.to_string())?;
	let store = kite_core::store::Store::open(&folder.join("mail.sqlite"), false).map_err(|error| error.to_string())?;
	kite_core::demo::seed(&store, kite_core::dates::now()).map_err(|error| error.to_string())
}

/// What the sign-in screen says once a folder was kept for the sends its drafts held, or drafts Kite does not have
/// yet: a send may have gone out, so none is called unsent.
pub(crate) fn kept_text(count: usize) -> String {
	let (messages, was, they) = if count == 1 {
		("1 message".to_string(), "was", "It comes")
	} else {
		(format!("{count} messages"), "were", "They come")
	};
	format!(
		"{messages} still being sent, checked or saved to Kite {was} kept on this Mac. {they} back when that account \
		 signs in again."
	)
}

/// Signing out, while it runs and when a step of it failed (the person tries again or goes on).
struct SigningOut {
	/// Why the last attempt did not finish.
	error: Option<String>,
	/// What is left to do, once the engine has stopped.
	forget: Option<Arc<Forget>>,
}

/// Sign Out found sends this Mac still holds (waiting for their undo delay or a connection, or out with no answer
/// yet): signing out deletes `drafts.sqlite`, so it asks first, and waits while they go out or are checked.
struct HeldAtSignOut {
	held: HeldSends,
	/// The drafts held when Sign Out was pressed: one a send gives back meanwhile stops the sign-out, so the person
	/// sees it.
	ids: Vec<String>,
	/// Waiting for them to settle (Send Now, or what is out being checked); false: asking.
	settling: bool,
	/// Discard was chosen: what waits (or comes back to wait) is taken back, and comes back to its window should
	/// signing out stop.
	discarding: bool,
	/// What stopped it, or why the held sends could not be read.
	note: Option<String>,
}

/// What a draft taken back by Discard says when signing out stopped after all.
const DISCARD_STOPPED: &str = "signing out stopped, so it was not discarded. It is a draft again.";

/// Why signing out stopped: a send came back. What it found (refused, sent or not) is the composer's to say.
fn came_back_text(back: usize) -> String {
	format!(
		"{} came back, so you are still signed in. {} what happened.",
		messages(back),
		if back == 1 { "Its window says" } else { "Their windows say" }
	)
}

/// Looks at the sends held in the drafts at `path`: what is held now, and how many of `ids` (those held when Sign Out
/// asked) a send gave back. With Discard chosen, what waits again is taken back first.
fn look_at_held(path: &std::path::Path, ids: &[String], discarding: bool) -> Result<(HeldSends, usize), String> {
	let look = || -> kite_core::compose::store::Result<(HeldSends, usize)> {
		let store = DraftStore::open(path)?;
		if discarding {
			store.drop_waiting_sends()?;
		}
		Ok((store.held_sends()?, store.given_back(ids)?))
	};
	look().map_err(|error| error.to_string())
}

/// How often Sign Out looks whether the held sends have settled.
const HELD_POLL: Duration = Duration::from_secs(1);

/// The sends held in the drafts at `path`.
fn read_held(path: &std::path::Path) -> Result<HeldSends, String> {
	DraftStore::open(path).and_then(|store| store.held_sends()).map_err(|error| error.to_string())
}

/// "1 message", "2 messages".
fn messages(count: usize) -> String {
	if count == 1 { "1 message".into() } else { format!("{count} messages") }
}

/// What Sign Out says about the sends it holds.
fn held_text(held: &HeldSends, settling: bool) -> String {
	if settling {
		return format!(
			"Waiting for {} to be sent or checked. You are signed out once {}.",
			messages(held.count()),
			if held.count() == 1 { "it is" } else { "they are" }
		);
	}
	let mut text = Vec::new();
	if !held.waiting.is_empty() {
		let it = if held.waiting.len() == 1 { "it" } else { "them" };
		text.push(format!(
			"{} not sent yet. Signing out deletes what this Mac holds: send {it} now, or discard {it}.",
			messages(held.waiting.len())
		));
	}
	if !held.unsettled.is_empty() {
		text.push(format!(
			"{} may have gone out, and Kite is checking. Signing out waits for the answer.",
			messages(held.unsettled.len())
		));
	}
	text.join(" ")
}

/// The most notification answers kept for an engine that does not run yet.
const EARLY_ANSWERS: usize = 32;

pub struct Shell {
	options: Options,
	focus: FocusHandle,
	/// The launch time, set by the paint hook when the first frame is drawn.
	launched: Rc<Cell<Option<f64>>>,
	pub(crate) smoke: Option<Smoke>,
	running: Option<Running>,
	/// The record of the account being resumed, while its credentials are read.
	resuming: Option<AccountRecord>,
	/// Starts a stopped engine again ([`SyncEvent::Stopped`]).
	restart: Option<Task<()>>,
	/// Signing out: no sign-in is offered until it is done, so it never deletes what a new sign-in wrote.
	signing_out: Option<SigningOut>,
	/// Sign Out waiting on sends this Mac still holds.
	held: Option<HeldAtSignOut>,
	/// Reads the held sends for Sign Out.
	held_check: Option<Task<()>>,
	/// Closed by Sign Out while it reads and deletes what this Mac holds; opened again when it stops.
	send_gate: Option<crate::composer::SendGate>,
	cleanup: Option<Task<()>>,
	pub(crate) sign_in: Option<Entity<SignInView>>,
	_sign_in_events: Option<gpui::Subscription>,
	pub(crate) mail: Option<Entity<MailView>>,
	/// Commands the mail view sent before its engine ran (shown from the cache while the sign-in is resumed).
	early_commands: Option<std::sync::mpsc::Receiver<SyncCommand>>,
	/// Notification answers given before any engine ran (a notification answered as the app starts), by account:
	/// sent to the engine of that account once it runs, dropped for any other.
	early_answers: Vec<(String, SyncCommand)>,
	/// The account shown from its cache before its engine runs.
	cached: Option<Cached>,
	pub section: Section,
	/// Frames the shell was drawn in (for a smoke run that waited in vain).
	pub(crate) frames: u32,
	module_views: HashMap<&'static str, AnyView>,
	/// The rail's module counts, read from the cache off the UI thread.
	module_counts: HashMap<&'static str, i64>,
	/// Modules the server refused their own scope (a 403 `insufficient_scope`), until the next sign-in.
	hidden_modules: HashSet<&'static str>,
	counting: Option<Task<()>>,
	/// When the window's coming forward last asked for a sync.
	last_focus_sync: Option<Instant>,
	task: Option<Task<()>>,
	/// An engine stopping after its sign-in ended ([`Shell::close_account`]): a new sign-in waits for it before it
	/// touches the accounts' folders.
	stopping: Option<Shared<Task<()>>>,
	/// The command palette, while it is open, and where the focus goes back to.
	pub(crate) palette: Option<Entity<Palette>>,
	palette_return: Option<FocusHandle>,
	_palette_events: Option<gpui::Subscription>,
	/// A sheet over the whole window (Save to Drive from mail), its events, and where the focus goes back to.
	sheet: Option<(AnyView, gpui::Subscription)>,
	sheet_return: Option<FocusHandle>,
}

/// A sheet over the window ([`Shell::show_sheet`]) is done.
pub struct SheetClosed;

impl Shell {
	pub fn new(options: Options, window: &mut Window, cx: &mut Context<Self>) -> Shell {
		let focus = cx.focus_handle();
		window.focus(&focus, cx);
		// Follow the system's light and dark until the person picks one.
		cx.observe_window_appearance(window, |_, _, cx| cx.notify()).detach();
		cx.observe_window_activation(window, |shell: &mut Shell, window, cx| {
			if !window.is_window_active() {
				return;
			}
			// Coming back to Kite is when fresh mail matters (PLAN.md 7.7's focus trigger), at most twice a minute.
			if let Some(running) = &shell.running
				&& shell.last_focus_sync.is_none_or(|at| at.elapsed() >= FOCUS_SYNC)
			{
				shell.last_focus_sync = Some(Instant::now());
				running.account.send(SyncCommand::SyncNow);
			}
			let now = cx.global::<AppState>().platform.reduce_transparency();
			if now != cx.global::<AppState>().reduce_transparency {
				cx.global_mut::<AppState>().reduce_transparency = now;
				cx.refresh_windows();
			}
		})
		.detach();
		let weak = cx.entity().downgrade();
		cx.set_global(ActiveShell { shell: Some(weak), ..ActiveShell::default() });
		let mut options = options;
		options.launch_marks.push(("launch_window", launch_clock::ms_since_process_start()));
		let demo = options.demo || options.smoke;
		let mut shell = Shell {
			options,
			focus,
			launched: Rc::new(Cell::new(None)),
			smoke: None,
			running: None,
			early_answers: Vec::new(),
			resuming: None,
			restart: None,
			signing_out: None,
			held: None,
			held_check: None,
			send_gate: None,
			cleanup: None,
			sign_in: None,
			_sign_in_events: None,
			mail: None,
			early_commands: None,
			cached: None,
			section: Section::Mail,
			frames: 0,
			module_views: HashMap::new(),
			module_counts: HashMap::new(),
			hidden_modules: HashSet::new(),
			counting: None,
			last_focus_sync: None,
			task: None,
			stopping: None,
			palette: None,
			palette_return: None,
			_palette_events: None,
			sheet: None,
			sheet_return: None,
		};
		if demo {
			shell.start_demo(window, cx);
		} else {
			let accounts = load_accounts();
			if accounts.is_empty() {
				shell.show_sign_in(None, window, cx);
			} else {
				shell.resume(accounts, window, cx);
			}
		}
		shell
	}

	// MARK: The account

	/// Opens the first listed account that still has its sign-in (the one signed in last comes first): its cached
	/// mail at once, its sync once the Keychain gave its credentials. An account the Keychain holds nothing for is
	/// passed over; a Keychain that cannot be read is said as such, not taken for a sign-out.
	fn resume(&mut self, accounts: Vec<AccountRecord>, window: &mut Window, cx: &mut Context<Self>) {
		let Some(first) = accounts.first().cloned() else { return };
		if first.database().exists() {
			let (sender, receiver) = std::sync::mpsc::channel();
			self.early_commands = Some(receiver);
			let module_events = cx.new(|_| ModuleEvents);
			// Writing works from the cache too: what the composers tell the sync waits for the engine, as the
			// modules' commands do, and the drafts open when the app quit come back at once.
			crate::composer::set_host(
				Some(crate::composer::ComposeHost {
					database: first.database(),
					drafts: first.directory().join("drafts.sqlite"),
					commands: sender.clone(),
				}),
				cx,
			);
			crate::composer::reopen(cx);
			self.cached = Some(Cached { record: first.clone(), commands: sender.clone(), module_events });
			self.open_mail(first.database(), sender, window, cx);
		}
		if self.options.autoquit {
			// The launch benchmark: it measures the cache's first rows and quits before any sync, so it never reads
			// the Keychain (its data folder names an account the Keychain does not hold).
			return;
		}
		self.resuming = Some(first.clone());
		let state = cx.global::<AppState>();
		let (transport, platform) = (state.transport.clone(), state.platform.clone());
		self.task = Some(cx.spawn_in(window, async move |this, cx| {
			let resumed = cx
				.background_executor()
				.spawn(async move {
					let secrets: Arc<dyn SecretStore> = Arc::new(KeychainSecrets(platform));
					for record in &accounts {
						if let Some(signed_in) = signin::resume(transport.clone(), secrets.clone(), record)? {
							return Ok(Some(signed_in));
						}
					}
					Ok::<_, kite_core::account::AuthError>(None)
				})
				.await;
			this.update_in(cx, |shell, window, cx| {
				shell.resuming = None;
				match resumed {
					Ok(Some(signed_in)) => {
						if signed_in.record.id != first.id {
							// The mail on screen is another account's cache.
							shell.close_views(cx);
						}
						let directory = signed_in.record.directory();
						shell.start(signed_in.record.clone(), Source::Server(signed_in), directory, window, cx);
					}
					Ok(None) => shell.show_sign_in(None, window, cx),
					Err(error) => {
						shell.show_sign_in(Some(format!("Your sign-in could not be read: {error}")), window, cx)
					}
				}
			})
			.ok();
		}));
	}

	fn start_demo(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		let directory = if self.options.smoke {
			std::env::temp_dir().join(format!("kite-smoke-{}", std::process::id()))
		} else {
			kite_core::paths::app_directory().join("demo")
		};
		// Writing the demo mailbox takes a few hundred milliseconds of disk: never on the UI thread.
		self.task = Some(cx.spawn_in(window, async move |this, cx| {
			let folder = directory.clone();
			let seeded = cx.background_executor().spawn(async move { reseed_demo(&folder) }).await;
			this.update_in(cx, |shell, window, cx| match seeded {
				Ok(()) => {
					let record =
						AccountRecord::new("https://demo.invalid", "robin@example.com", kite_core::dates::now());
					shell.start(record, Source::Demo, directory, window, cx);
				}
				Err(error) => {
					shell.show_sign_in(Some(format!("The demo mailbox could not be made: {error}")), window, cx)
				}
			})
			.ok();
		}));
	}

	/// Starts an account's engine and shows its mail.
	fn start(
		&mut self,
		record: AccountRecord,
		source: Source,
		directory: std::path::PathBuf,
		window: &mut Window,
		cx: &mut Context<Self>,
	) {
		let (events_sender, mut events) = mpsc::unbounded::<SyncEvent>();
		let transport = cx.global::<AppState>().transport.clone();
		let account = match Account::start(record, source, directory, transport, events_sender) {
			Ok(account) => account,
			Err(error) => {
				self.show_sign_in(Some(format!("The account could not open: {error}")), window, cx);
				return;
			}
		};
		// The first engine of the account shown from the cache is handed what was done there meanwhile (below).
		let adopts = self.early_commands.is_some()
			&& self.cached.as_ref().is_some_and(|cached| cached.record.id == account.record.id);
		match &self.mail {
			Some(mail) => {
				let sender = account.sender();
				mail.update(cx, |mail, cx| mail.set_commands(sender, adopts, cx));
			}
			None => self.open_mail(account.database.clone(), account.sender(), window, cx),
		}
		// A module opened from the cache keeps its view (and the events it listens to); what it sends now reaches the
		// engine through the cache's channel for as long as the view holds it.
		let cached = self.cached.take().filter(|cached| cached.record.id == account.record.id);
		// Its composers are on screen already: they were opened from the cache.
		let composers_open = cached.is_some();
		// Views built against an engine that is gone (this is a restart) are built again against this one, the one on
		// screen at once: theirs would send to the old engine and listen to its events.
		let reopen = if cached.is_none() && !self.module_views.is_empty() {
			self.module_views.clear();
			match self.section {
				Section::Module(id) => {
					self.section = Section::Mail;
					Some(id)
				}
				Section::Mail => None,
			}
		} else {
			None
		};
		if let Some(early) = self.early_commands.take() {
			for command in early.try_iter() {
				account.send(command);
			}
			// What a module view or a composer opened from the cache still sends reaches the engine; the thread ends
			// once the last of them is gone.
			if cached.is_some() {
				let engine = account.sender();
				std::thread::Builder::new()
					.name("kite-cached-commands".into())
					.spawn(move || {
						while let Ok(command) = early.recv() {
							if engine.send(command).is_err() {
								break;
							}
						}
					})
					.ok();
			}
		}
		let event_task = cx.spawn_in(window, async move |this, cx| {
			while let Some(first) = events.next().await {
				let mut batch = vec![first];
				while let Ok(event) = events.try_recv() {
					batch.push(event);
				}
				if this.update_in(cx, |shell, window, cx| shell.on_events(batch, window, cx)).is_err() {
					break;
				}
				// Reading the lists again costs a few milliseconds on the UI thread: at most four times a second.
				cx.background_executor().timer(Duration::from_millis(250)).await;
			}
		});
		let platform = cx.global::<AppState>().platform.clone();
		let power_task = cx.spawn(async move |this, cx| {
			let mut paused = None;
			let mut last = (Instant::now(), SystemTime::now());
			loop {
				// IOKit's read can take a while: off the UI thread.
				let reading = platform.clone();
				let saving = cx.background_executor().spawn(async move { reading.power().saves_energy() }).await;
				// The wall clock runs on while the Mac sleeps and the monotonic one does not: a gap between them
				// means it woke (PLAN.md 7.7's wake trigger).
				let (instant, wall) = (Instant::now(), SystemTime::now());
				let slept = wall.duration_since(last.1).unwrap_or_default().saturating_sub(instant - last.0);
				last = (instant, wall);
				let woke = slept > POWER_CHECK;
				let changed = paused != Some(saving);
				paused = Some(saving);
				if changed || woke {
					let sent = this.update(cx, |shell, cx| {
						if let Some(running) = shell.running.as_ref() {
							if changed {
								running.account.send(SyncCommand::SetPaused(saving));
							}
							if woke {
								running.account.send(SyncCommand::SyncNow);
								// Uploads that wait for the network try again too.
								if let Some(uploads) = crate::drive_uploads::uploader(cx) {
									uploads.wake();
								}
							}
						}
					});
					if sent.is_err() {
						break;
					}
				}
				cx.background_executor().timer(POWER_CHECK).await;
			}
		});
		self.sign_in = None;
		self._sign_in_events = None;
		let module_events = match cached {
			Some(cached) => cached.module_events,
			None => cx.new(|_| ModuleEvents),
		};
		self.hidden_modules.clear();
		self.module_counts.clear();
		let host = ModuleHost {
			record: account.record.clone(),
			database: account.database.clone(),
			credentials: account.credentials(),
			commands: account.sender(),
			events: module_events.clone(),
		};
		let background = modules::background(&host, cx);
		crate::composer::set_host(
			Some(crate::composer::ComposeHost {
				database: account.database.clone(),
				drafts: account.directory.join("drafts.sqlite"),
				commands: account.sender(),
			}),
			cx,
		);
		if !composers_open {
			crate::composer::reopen(cx);
		}
		for (answered_for, command) in std::mem::take(&mut self.early_answers) {
			if answered_for == account.record.id {
				account.send(command);
			}
		}
		self.running =
			Some(Running { account, module_events, _events: event_task, _power: power_task, _background: background });
		if let Some(id) = reopen {
			self.show_module(id, window, cx);
		}
		self.count_modules(cx);
		set_has_account(true, cx);
		cx.notify();
	}

	/// Reads the rail's module counts again, off the UI thread.
	fn count_modules(&mut self, cx: &mut Context<Self>) {
		let Some(running) = &self.running else { return };
		if modules::registered().next().is_none() {
			return;
		}
		let database = running.account.database.clone();
		self.counting = Some(cx.spawn(async move |this, cx| {
			let counts = cx.background_executor().spawn(async move { modules::counts(&database) }).await;
			this.update(cx, |shell, cx| {
				shell.module_counts = counts.into_iter().collect();
				cx.notify();
			})
			.ok();
		}));
	}

	fn open_mail(
		&mut self,
		database: std::path::PathBuf,
		commands: std::sync::mpsc::Sender<SyncCommand>,
		window: &mut Window,
		cx: &mut Context<Self>,
	) {
		let mail = cx.new(|cx| MailView::new(database, commands, window, cx));
		cx.set_global(ActiveMail::of(Some(mail.downgrade())));
		self.mail = Some(mail);
		self.section = Section::Mail;
	}

	fn on_events(&mut self, events: Vec<SyncEvent>, window: &mut Window, cx: &mut Context<Self>) {
		let mut changed = false;
		for event in events {
			match event {
				SyncEvent::Changed => changed = true,
				SyncEvent::SignedOut(reason) => {
					self.close_account(cx);
					self.show_sign_in(Some(format!("Your sign-in ended ({reason}). Sign in again.")), window, cx);
					return;
				}
				SyncEvent::DomainChanged(module) => {
					if module == kite_core::compose::NAME {
						// What the composers offer (identities, the bounced list, the undo delay).
						crate::composer::offers_changed(cx);
					}
					if let Some(running) = &self.running {
						running.module_events.update(cx, |_, cx| cx.emit(ModuleEvent::Changed(module)));
					}
					self.count_modules(cx);
				}
				SyncEvent::ModuleShown(module) => {
					// Offered again (turned back on, or the scope granted): the rail lists it from the session the
					// mail view reads again.
					self.hidden_modules.remove(module);
					if let Some(mail) = &self.mail {
						mail.update(cx, |mail, cx| mail.on_event(SyncEvent::Changed, cx));
					}
					self.count_modules(cx);
				}
				SyncEvent::DomainNotice(module, notice) => {
					if module == kite_core::compose::NAME {
						// The sends held when the app last quit, said once as the sync task starts, on the page shown.
						// Counted as said only while the account's views are open to say it: an engine started again
						// says it then.
						if self.mail.is_some()
							&& let Some(text) = crate::composer::held_at_start(&notice, cx)
						{
							self.tell(text, cx);
						}
						// For the composer of the draft it names, whichever engine it was opened under.
						crate::composer::notice(&notice, cx);
					}
					if let Some(running) = &self.running {
						running.module_events.update(cx, |_, cx| cx.emit(ModuleEvent::Notice(module, notice)));
					}
				}
				SyncEvent::ModuleHidden(module) => {
					self.hidden_modules.insert(module);
					if self.section == Section::Module(module) {
						self.set_section(Section::Mail, window, cx);
					}
					self.module_views.remove(module);
				}
				SyncEvent::NewMail(mail) => {
					if let Some(running) = &self.running {
						crate::new_mail::tell(running.account.record.id.clone(), mail, cx);
					}
				}
				SyncEvent::Stopped(reason) => {
					// Its cache or outbox would not open: say so, and start it again in a while.
					let status = SyncStatus {
						offline: Some(format!("Sync stopped ({reason}); trying again shortly")),
						..SyncStatus::default()
					};
					if let Some(mail) = &self.mail {
						mail.update(cx, |mail, cx| mail.on_event(SyncEvent::Status(status), cx));
					}
					self.restart_later(window, cx);
				}
				other => {
					if let SyncEvent::Status(status) = &other {
						crate::drive_uploads::set_offline(status.offline.clone(), cx);
					}
					if let Some(mail) = &self.mail {
						mail.update(cx, |mail, cx| mail.on_event(other, cx));
					}
				}
			}
		}
		if changed && let Some(mail) = &self.mail {
			mail.update(cx, |mail, cx| mail.on_event(SyncEvent::Changed, cx));
		}
		cx.notify();
	}

	/// What the person did with a notification (`kite_core::new_mail`): a click brings the app forward; Archive and
	/// Mark as read go to the engine of the account the notification is about, and to nothing once another one runs
	/// (signed out meanwhile). Answered before any engine runs (the app was started by the answer), they wait for it.
	pub fn on_notification(&mut self, id: &str, action: &str, cx: &mut Context<Self>) {
		let answer = kite_core::new_mail::answer(action);
		if answer == kite_core::new_mail::Answer::Open {
			cx.activate(true);
			return;
		}
		let Some((account, message)) = kite_core::new_mail::parse_alert_id(id) else { return };
		let Some(command) = kite_core::new_mail::command(message, answer) else { return };
		match self.running.as_ref() {
			Some(running) if running.account.record.id == account => running.account.send(command),
			Some(_) => {}
			None if self.early_answers.len() < EARLY_ANSWERS => self.early_answers.push((account.to_string(), command)),
			None => {}
		}
	}

	/// After [`SyncEvent::Stopped`]: starts the account's engine again in a while (the mail view stays and gets the
	/// new engine's commands).
	fn restart_later(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		self.restart = Some(cx.spawn_in(window, async move |this, cx| {
			cx.background_executor().timer(RESTART_DELAY).await;
			this.update_in(cx, |shell, window, cx| {
				let Some(running) = shell.running.as_ref() else { return };
				let account = &running.account;
				let (record, source, directory) =
					(account.record.clone(), account.source.clone(), account.directory.clone());
				shell.start(record, source, directory, window, cx);
			})
			.ok();
		}));
	}

	/// Signs out, once no send is held on this Mac: one waiting (for its undo delay or a connection) would be deleted
	/// with the drafts, and one out would never be checked. With any, the window asks first ([`HeldAtSignOut`]).
	pub fn sign_out(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		if self.signing_out.is_some() || self.held.is_some() {
			return;
		}
		let Some(running) = self.running.as_ref() else { return };
		let path = running.account.directory.join("drafts.sqlite");
		// No send is queued once this reading starts (one being queued is written first), so none is deleted unasked.
		let gate = crate::composer::send_gate(cx).unwrap_or_default();
		self.send_gate = Some(gate.clone());
		self.held_check = Some(cx.spawn_in(window, async move |this, cx| {
			let held = cx
				.background_executor()
				.spawn(async move {
					gate.close();
					read_held(&path)
				})
				.await;
			this.update_in(cx, |shell, window, cx| match held {
				Ok(held) if held.is_empty() => shell.sign_out_now(signin::Drafts::keep(), window, cx),
				Ok(held) => {
					let ids = held.waiting.iter().chain(&held.unsettled).cloned().collect();
					shell.held = Some(HeldAtSignOut { held, ids, settling: false, discarding: false, note: None });
					cx.notify();
				}
				Err(error) => {
					let note = format!("The messages waiting to be sent could not be read: {error}.");
					let held = HeldSends::default();
					shell.held = Some(HeldAtSignOut {
						held,
						ids: Vec::new(),
						settling: false,
						discarding: false,
						note: Some(note),
					});
					cx.notify();
				}
			})
			.ok();
		}));
	}

	/// Send Now: the held sends leave at once; signing out follows once they settled.
	fn send_held_now(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		if let Some(running) = &self.running {
			let command = kite_core::compose::sync::send_now_command();
			running.account.send(SyncCommand::Domain { domain: kite_core::compose::NAME, command });
		}
		self.settle_held(window, cx);
	}

	/// Discard: the waiting sends are taken back (deleted with the drafts); one already out is still checked first,
	/// and one that comes back to wait (it never reached Kite) is taken back too, by the engine and by each look.
	fn discard_held(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		let Some(running) = self.running.as_ref() else { return };
		let path = running.account.directory.join("drafts.sqlite");
		let command = kite_core::compose::sync::discard_sends_command(true);
		running.account.send(SyncCommand::Domain { domain: kite_core::compose::NAME, command });
		if let Some(held) = &mut self.held {
			held.discarding = true;
		}
		self.held_check = Some(cx.spawn_in(window, async move |this, cx| {
			let dropped = cx
				.background_executor()
				.spawn(async move {
					DraftStore::open(&path)
						.and_then(|store| store.drop_waiting_sends())
						.map_err(|error| error.to_string())
				})
				.await;
			this.update_in(cx, |shell, window, cx| match dropped {
				Ok(_) => shell.settle_held(window, cx),
				Err(error) => {
					// Nothing was taken back (one write): the choice is open again, so the engine no longer discards.
					shell.end_discarding();
					if let Some(held) = &mut shell.held {
						held.note = Some(format!("The messages could not be discarded: {error}."));
					}
					cx.notify();
				}
			})
			.ok();
		}));
	}

	/// Waits until no send is held, then signs out; a send given back meanwhile stops it, and its window says why.
	fn settle_held(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		let Some(held) = &mut self.held else { return };
		held.settling = true;
		held.note = None;
		let Some(running) = self.running.as_ref() else { return };
		let path = running.account.directory.join("drafts.sqlite");
		let ids = held.ids.clone();
		let discarding = held.discarding;
		self.held_check = Some(cx.spawn_in(window, async move |this, cx| {
			loop {
				let (path, looked) = (path.clone(), ids.clone());
				let read =
					cx.background_executor().spawn(async move { look_at_held(&path, &looked, discarding) }).await;
				let done = this
					.update_in(cx, |shell, window, cx| {
						let Some(state) = &mut shell.held else { return true };
						match read {
							Ok((_, back)) if back > 0 => {
								state.settling = false;
								state.held = HeldSends::default();
								state.note = Some(came_back_text(back));
								shell.stop_signing_out(cx);
							}
							Ok((held, _)) if held.is_empty() => {
								// Discard chose these sends' fate: they go with the drafts, never kept as unsaved.
								let discarded = if discarding { ids.clone() } else { Vec::new() };
								shell.held = None;
								shell.sign_out_now(signin::Drafts::Keep(discarded), window, cx);
								return true;
							}
							Ok((held, _)) => {
								state.held = held;
								cx.notify();
								return false;
							}
							Err(error) => {
								// Sends may be queued again from here on: this question is over (only OK is left),
								// and Sign Out asks again with what is held then.
								state.settling = false;
								state.held = HeldSends::default();
								state.note = Some(format!(
									"The messages waiting to be sent could not be read: {error}. You are still signed \
									 in; Sign Out again to try again."
								));
								shell.stop_signing_out(cx);
							}
						}
						cx.notify();
						true
					})
					.unwrap_or(true);
				if done {
					return;
				}
				cx.background_executor().timer(HELD_POLL).await;
			}
		}));
		cx.notify();
	}

	/// Leaves the held sends as they are, signed in.
	fn cancel_sign_out(&mut self, cx: &mut Context<Self>) {
		self.stop_signing_out(cx);
		self.held = None;
		self.held_check = None;
		cx.notify();
	}

	/// Discard is no longer chosen: the engine tries a send that never reached Kite again, as it does normally.
	fn end_discarding(&mut self) {
		let Some(held) = self.held.as_mut().filter(|held| held.discarding) else { return };
		held.discarding = false;
		if let Some(running) = &self.running {
			let command = kite_core::compose::sync::discard_sends_command(false);
			running.account.send(SyncCommand::Domain { domain: kite_core::compose::NAME, command });
		}
	}

	/// Signing out stopped with the account still here: its composers may queue sends again, the engine no longer
	/// discards them, and each draft Discard took back that is a draft again comes back to its window with why. Each
	/// only once.
	fn stop_signing_out(&mut self, cx: &mut Context<Self>) {
		if let Some(gate) = self.send_gate.take() {
			gate.open();
		}
		let Some(held) = self.held.as_mut().filter(|held| held.discarding) else { return };
		held.discarding = false;
		let Some(running) = &self.running else { return };
		let command = kite_core::compose::sync::discard_sends_command(false);
		running.account.send(SyncCommand::Domain { domain: kite_core::compose::NAME, command });
		let (path, ids) = (running.account.directory.join("drafts.sqlite"), held.ids.clone());
		cx.spawn(async move |_, cx| {
			let taken_back = cx
				.background_executor()
				.spawn(async move { DraftStore::open(&path).and_then(|store| store.taken_back(&ids)) })
				.await;
			match taken_back {
				Ok(taken_back) => cx.update(|cx| {
					for id in taken_back {
						let notice = serde_json::json!({ "draft": id, "reopen": true, "error": DISCARD_STOPPED });
						crate::composer::notice(&notice, cx);
					}
				}),
				Err(error) => eprintln!("[kite] the drafts Discard took back could not be read: {error}"),
			}
		})
		.detach();
	}

	/// Signs out after reading the drafts could not be done: what this Mac holds is deleted.
	fn sign_out_anyway(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		self.held = None;
		self.held_check = None;
		self.sign_out_now(signin::Drafts::DeleteAll, window, cx);
	}

	/// Signs out: the engine stops, then the account leaves the list and its sign-in and local data are deleted (but
	/// for a folder whose drafts still hold sends, as `drafts` says: [`Forget::drafts`]). The sign-in screen comes once
	/// that is done; until then (and when a step fails) the window says so.
	fn sign_out_now(&mut self, drafts: signin::Drafts, window: &mut Window, cx: &mut Context<Self>) {
		if self.signing_out.is_some() {
			return;
		}
		self.restart = None;
		self.close_views(cx);
		let Some(Running { account, .. }) = self.running.take() else { return };
		set_has_account(false, cx);
		crate::composer::set_host(None, cx);
		let uploads = crate::drive_uploads::take(cx);
		self.signing_out = Some(SigningOut { error: None, forget: None });
		self.cleanup = Some(cx.spawn_in(window, async move |this, cx| {
			let (record, source, directory) = cx
				.background_executor()
				.spawn(async move {
					if let Some(uploads) = uploads {
						uploads.stop();
					}
					account.stop()
				})
				.await;
			let forget = Arc::new(Forget { record, source, directory, drafts });
			this.update_in(cx, |shell, window, cx| shell.forget(forget, window, cx)).ok();
		}));
		cx.notify();
	}

	/// Runs (or runs again) what signing out has left to do.
	fn forget(&mut self, forget: Arc<Forget>, window: &mut Window, cx: &mut Context<Self>) {
		self.signing_out = Some(SigningOut { error: None, forget: None });
		let platform = cx.global::<AppState>().platform.clone();
		self.cleanup = Some(cx.spawn_in(window, async move |this, cx| {
			let job = forget.clone();
			let result = cx.background_executor().spawn(async move { job.run(platform) }).await;
			this.update_in(cx, |shell, window, cx| match result {
				Ok(folder) => {
					shell.signing_out = None;
					let kept = match folder {
						signin::Folder::Kept(count) => Some(kept_text(count)),
						signin::Folder::Removed => None,
					};
					shell.show_sign_in(kept, window, cx);
				}
				Err(error) => {
					eprintln!("[kite] signing out: {error}");
					shell.signing_out = Some(SigningOut { error: Some(error), forget: Some(forget) });
					cx.notify();
				}
			})
			.ok();
		}));
		cx.notify();
	}

	fn retry_sign_out(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		if let Some(forget) = self.signing_out.as_mut().and_then(|state| state.forget.take()) {
			self.forget(forget, window, cx);
		}
	}

	/// Leaves a sign-out that did not finish as it is and offers the sign-in again.
	fn skip_sign_out(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		let Some(SigningOut { error: Some(error), .. }) = self.signing_out.take() else { return };
		self.show_sign_in(Some(format!("Signing out did not finish: {error}.")), window, cx);
	}

	/// Stops the open account without forgetting it (its sign-in ended): the engine stops off the UI thread.
	fn close_account(&mut self, cx: &mut Context<Self>) {
		self.restart = None;
		// A Sign Out still asking or waiting ends with the account: its drafts are kept for when it is back.
		self.held = None;
		self.held_check = None;
		if let Some(gate) = self.send_gate.take() {
			gate.open();
		}
		// The composers keep what was typed last before their windows go (their drafts come back with the account).
		crate::composer::put_away(cx);
		self.close_views(cx);
		let Some(Running { account, .. }) = self.running.take() else { return };
		set_has_account(false, cx);
		let uploads = crate::drive_uploads::take(cx);
		// Kept (not detached), so the sign-in that follows can wait for it: a new sign-in deletes the folders of the
		// accounts it replaces, maybe this one's, which its engine and uploads must no longer be writing to.
		self.stopping = Some(
			cx.background_executor()
				.spawn(async move {
					if let Some(uploads) = uploads {
						uploads.stop();
					}
					account.stop();
				})
				.shared(),
		);
		cx.notify();
	}

	/// Takes the account's views away (mail shown from the cache included).
	fn close_views(&mut self, cx: &mut Context<Self>) {
		// The composers write into this account's drafts: they close with its views (a draft open when they did
		// comes back with the account).
		crate::composer::set_host(None, cx);
		self.sheet = None;
		self.mail = None;
		crate::new_mail::set_badge(0);
		self.early_commands = None;
		self.early_answers.clear();
		self.cached = None;
		self.module_views.clear();
		self.section = Section::Mail;
		cx.set_global(ActiveMail::of(None));
		if cx.has_global::<ActiveShell>() {
			let active = cx.global_mut::<ActiveShell>();
			active.modules.clear();
			active.section = None;
		}
	}

	pub(crate) fn show_sign_in(&mut self, message: Option<String>, window: &mut Window, cx: &mut Context<Self>) {
		self.close_views(cx);
		let stopping = self.stopping.clone();
		let view = cx.new(|cx| SignInView::new(message, stopping, window, cx));
		self._sign_in_events =
			Some(cx.subscribe_in(&view, window, |shell, _, event: &SignInEvent, window, cx| match event {
				SignInEvent::SignedIn(signed_in, kept) => {
					let signed_in = signed_in.clone();
					let directory = signed_in.record.directory();
					shell.start(signed_in.record.clone(), Source::Server(signed_in), directory, window, cx);
					// What became of the account replaced (kept for what it held, or not removed): said once the new mail
					// shows.
					if let (Some(text), Some(mail)) = (kept.clone(), &shell.mail) {
						mail.update(cx, |mail, cx| mail.tell(&text, cx));
					}
				}
				SignInEvent::Demo => shell.start_demo(window, cx),
			}));
		self.sign_in = Some(view);
		cx.notify();
	}

	// MARK: Sections

	/// What the host shows. A module hears that it was shown or hidden ([`ModuleEvent::Shown`], `Hidden`): it takes
	/// the focus itself when shown and tells its sync whether it is on screen. Back to mail, the mail view takes it.
	pub fn set_section(&mut self, section: Section, window: &mut Window, cx: &mut Context<Self>) {
		let previous = std::mem::replace(&mut self.section, section);
		let events = self
			.running
			.as_ref()
			.map(|running| running.module_events.clone())
			.or_else(|| self.cached.as_ref().map(|cached| cached.module_events.clone()));
		if previous != section
			&& let Some(events) = events
		{
			events.update(cx, |_, cx| {
				if let Section::Module(id) = previous {
					cx.emit(ModuleEvent::Hidden(id));
				}
				if let Section::Module(id) = section {
					cx.emit(ModuleEvent::Shown(id));
				}
			});
		}
		if previous != section
			&& section == Section::Mail
			&& let Some(mail) = &self.mail
		{
			let focus = mail.read(cx).focus_handle(cx);
			window.focus(&focus, cx);
		}
		cx.notify();
	}

	/// Says something on the page shown: a module's view shows it as its toast, the mail view otherwise.
	fn tell(&mut self, text: String, cx: &mut Context<Self>) {
		let events = self
			.running
			.as_ref()
			.map(|running| running.module_events.clone())
			.or_else(|| self.cached.as_ref().map(|cached| cached.module_events.clone()));
		if let Section::Module(id) = self.section
			&& self.module_views.contains_key(id)
			&& let Some(events) = events
		{
			events.update(cx, |_, cx| cx.emit(ModuleEvent::Tell(id, text)));
		} else if let Some(mail) = &self.mail {
			mail.update(cx, |mail, cx| mail.tell(&text, cx));
		}
	}

	/// Shows a mail list, from the rail or a key.
	pub fn show_list(&mut self, list: ListKind, window: &mut Window, cx: &mut Context<Self>) {
		self.set_section(Section::Mail, window, cx);
		if let Some(mail) = &self.mail {
			mail.update(cx, |mail, cx| mail.show(list, cx));
		}
		cx.notify();
	}

	// MARK: The command palette

	/// ⌘K: opens the palette over the window, or closes it.
	pub fn toggle_palette(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		if self.palette.is_some() {
			self.close_palette(window, cx);
			return;
		}
		let opened = Instant::now();
		// Where the focus is says which view's commands come first.
		let contexts = window.context_stack();
		self.palette_return = window.focused(cx);
		let palette = cx.new(|cx| Palette::new(&contexts, opened, window, cx));
		self._palette_events =
			Some(cx.subscribe_in(&palette, window, |shell, _, event: &PaletteEvent, window, cx| match event {
				PaletteEvent::Dismiss => shell.close_palette(window, cx),
				PaletteEvent::Chose(_) => shell.close_palette(window, cx),
				PaletteEvent::Run(command) => {
					let command = *command;
					shell.close_palette(window, cx);
					// Once the focus is back where the command expects it.
					cx.defer(move |cx| {
						if command.is_enabled(cx) {
							(command.perform)(cx);
						}
					});
				}
			}));
		self.palette = Some(palette);
		cx.notify();
	}

	/// Move to… (`v`): asks where the open conversation or the chosen row goes, then moves it there.
	pub fn choose_folder(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		let Some(mail) = self.mail.clone() else { return };
		if self.palette.is_some() {
			self.close_palette(window, cx);
		}
		let (choices, chosen_for) = {
			let mail = mail.read(cx);
			(mail.move_choices(), mail.target().map(|(_, row)| row.clone()))
		};
		let Some(chosen_for) = chosen_for.filter(|_| !choices.is_empty()) else { return };
		self.palette_return = window.focused(cx);
		let names = choices.iter().map(|(_, name)| name.clone()).collect();
		let words = crate::palette::Words {
			sheet: "Move to",
			field: "Folder",
			placeholder: "Move to…",
			list: "Folders",
			nothing: "No folder matches",
		};
		let palette = cx.new(|cx| Palette::choose(names, words, window, cx));
		self._palette_events =
			Some(cx.subscribe_in(&palette, window, move |shell, _, event: &PaletteEvent, window, cx| match event {
				PaletteEvent::Chose(index) => {
					let intent = choices.get(*index).map(|(intent, _)| intent.clone());
					shell.close_palette(window, cx);
					// For the conversation the list was made for, even if another was chosen meanwhile (a menu
					// item runs while the list is open).
					if let Some(intent) = intent {
						mail.update(cx, |mail, cx| mail.triage_for(&chosen_for, intent, window, cx));
					}
				}
				PaletteEvent::Dismiss | PaletteEvent::Run(_) => shell.close_palette(window, cx),
			}));
		self.palette = Some(palette);
		cx.notify();
	}

	fn close_palette(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		self.palette = None;
		self._palette_events = None;
		let focus = self.palette_return.take().unwrap_or_else(|| self.focus.clone());
		window.focus(&focus, cx);
		cx.notify();
	}

	// MARK: Sheets over the window

	/// Shows a sheet over the whole window, on a scrim, whatever is on screen (Save to Drive from the mail reader);
	/// Escape, or the sheet's [`SheetClosed`], closes it and the focus goes back where it was.
	pub fn show_sheet<V: Render + gpui::EventEmitter<SheetClosed>>(
		&mut self,
		sheet: Entity<V>,
		window: &mut Window,
		cx: &mut Context<Self>,
	) {
		if self.sheet.is_none() {
			self.sheet_return = window.focused(cx);
		}
		let subscription = cx.subscribe_in(&sheet, window, |shell, _, _: &SheetClosed, window, cx| {
			shell.close_sheet(window, cx);
		});
		self.sheet = Some((sheet.into(), subscription));
		cx.notify();
	}

	/// Whether a sheet is over the window.
	pub fn has_sheet(&self) -> bool {
		self.sheet.is_some()
	}

	/// Whether the running account's sign-in was granted `scope`. Without credentials (the demo, a cached account
	/// before its engine runs) everything is, as the Agenda's own check has it.
	pub fn granted(&self, scope: &str) -> bool {
		self.running
			.as_ref()
			.and_then(|running| running.account.credentials())
			.is_none_or(|credentials| credentials.scopes().iter().any(|granted| granted == scope))
	}

	/// Whether the sheet over the window is a `V` (a second `?` closes the shortcuts sheet).
	pub fn sheet_is<V: 'static>(&self) -> bool {
		self.sheet.as_ref().is_some_and(|(sheet, _)| sheet.clone().downcast::<V>().is_ok())
	}

	pub fn close_sheet(&mut self, window: &mut Window, cx: &mut Context<Self>) {
		self.sheet = None;
		let focus = self.sheet_return.take().unwrap_or_else(|| self.focus.clone());
		window.focus(&focus, cx);
		cx.notify();
	}

	/// Shows a module's view, building it the first time (`⌘2`, the rail).
	pub fn show_module(&mut self, id: &'static str, window: &mut Window, cx: &mut Context<Self>) {
		if self.hidden_modules.contains(id) {
			return;
		}
		if !self.module_views.contains_key(id)
			&& let Some(module) = modules::find(id)
		{
			let host = if let Some(running) = &self.running {
				let account = &running.account;
				ModuleHost {
					record: account.record.clone(),
					database: account.database.clone(),
					credentials: account.credentials(),
					commands: account.sender(),
					events: running.module_events.clone(),
				}
			} else if let Some(cached) = &self.cached {
				ModuleHost {
					record: cached.record.clone(),
					database: cached.record.database(),
					credentials: None,
					commands: cached.commands.clone(),
					events: cached.module_events.clone(),
				}
			} else {
				return;
			};
			let view = (module.open)(&host, window, cx);
			self.module_views.insert(id, view);
		}
		if self.module_views.contains_key(id) {
			self.set_section(Section::Module(id), window, cx);
		}
	}

	// MARK: The first frame

	/// The first frame is on screen: record the launch, then quit (benchmark) or run the smoke checks.
	fn after_first_frame(&mut self, ms: f64, window: &mut Window, cx: &mut Context<Self>) {
		let log = cx.global::<AppState>().log.clone();
		let kind = format!("kind={}", self.options.launch_kind);
		for (mark, at) in &self.options.launch_marks {
			log.record_name(mark, *at, &kind);
		}
		log.record(Metric::LaunchFirstFrame, ms, &kind);
		let hz = window
			.display(cx)
			.and_then(|display| display.refresh_interval())
			.map(|interval| 1.0 / interval.as_secs_f64())
			.unwrap_or(0.0);
		log.record_name(
			"machine",
			0.0,
			&format!(
				"{};display_hz={};window_key={}",
				kite_core::machine::summary(),
				hz.round() as i64,
				u8::from(window.is_window_active())
			),
		);
		if self.options.smoke {
			Smoke::start(self, window, cx);
		} else if self.options.bench_search {
			crate::smoke::bench_search(window, cx);
		} else if self.options.autoquit {
			cx.spawn(async move |_, cx| {
				// Long enough for the frame to be presented, short enough for many launches in a row.
				cx.background_executor().timer(Duration::from_millis(250)).await;
				cx.update(|cx| cx.quit());
			})
			.detach();
		}
	}

	// MARK: Drawing

	fn rail(&self, theme: &Theme, cx: &mut Context<Self>) -> impl IntoElement {
		let p = &theme.palette;
		let mail = self.mail.as_ref().map(|mail| mail.read(cx));
		let account_name = self
			.running
			.as_ref()
			.map(|running| {
				if running.account.is_demo() { "Demo mailbox".into() } else { running.account.record.username.clone() }
			})
			.or_else(|| self.resuming.as_ref().map(|record| record.username.clone()));
		let (scope, counts, mailboxes, own_folders, capabilities) = match mail {
			Some(mail) => (
				Some(mail.scope.clone()),
				Some(mail.counts.clone()),
				mail.mailboxes.clone(),
				mail.own_folders.clone(),
				mail.capabilities.clone(),
			),
			None => (None, None, Vec::new(), Vec::new(), Vec::new()),
		};
		let in_mail = self.section == Section::Mail;
		let item = |id: SharedString, label: SharedString, count: i64, current: bool| {
			div()
				.id(id)
				.role(Role::Link)
				.aria_label(if count > 0 {
					SharedString::from(format!("{label}, {count} unread"))
				} else {
					label.clone()
				})
				.aria_selected(current)
				.h(px(30.))
				.px(px(10.))
				.flex()
				.items_center()
				.justify_between()
				.rounded(px(theme.metrics.r_ctl))
				.text_size(px(kit::TEXT_SIZE))
				.cursor_pointer()
				.when(current, |item| item.bg(p.rail_pill).text_color(p.rail_pill_ink).font_weight(FontWeight::MEDIUM))
				.when(!current, |item| {
					let hover = p.rail_chosen;
					item.text_color(p.on_dark_2).hover(move |style| style.bg(hover))
				})
				.child(div().truncate().child(label))
				.when(count > 0, |item| {
					item.child(div().text_size(px(12.)).child(SharedString::from(count.to_string())))
				})
		};
		let heading = |text: &'static str| {
			div()
				.px(px(10.))
				.pt(px(12.))
				.pb(px(4.))
				.text_size(px(11.))
				.font_weight(FontWeight::SEMIBOLD)
				.text_color(p.on_dark_2)
				.child(text)
		};
		let mailbox_key = scope.as_ref().and_then(|scope| scope.mailbox_key);
		let folders = [
			ListKind::Folder(Folder::Inbox),
			ListKind::Starred,
			ListKind::Folder(Folder::Drafts),
			ListKind::Folder(Folder::Sent),
			ListKind::Folder(Folder::Archived),
			ListKind::Folder(Folder::Spam),
			ListKind::Folder(Folder::Trash),
		];
		let mut list =
			div().id("rail-scroll").flex_1().min_h_0().overflow_y_scroll().flex().flex_col().gap(px(2.)).when(
				mail.is_some(),
				|list| {
					list.children(folders.into_iter().map(|kind| {
						let (id, title, count) = match &kind {
							ListKind::Folder(folder) => (
								folder.raw(),
								folder.title(),
								counts.as_ref().map_or(0, |counts| match folder {
									Folder::Drafts => counts.total(mailbox_key, *folder),
									Folder::Sent | Folder::Archived | Folder::Trash => 0,
									_ => counts.unread(mailbox_key, *folder),
								}),
							),
							_ => ("starred", "Starred", 0),
						};
						let current = in_mail && scope.as_ref().is_some_and(|scope| scope.list == kind);
						item(format!("folder-{id}").into(), title.into(), count, current).on_click(
							cx.listener(move |shell, _, window, cx| shell.show_list(kind.clone(), window, cx)),
						)
					}))
				},
			);
		let shown_folders: Vec<_> = own_folders
			.iter()
			.filter(|folder| mailbox_key.is_none_or(|key| key == folder.mailbox_key))
			.cloned()
			.collect();
		if !shown_folders.is_empty() {
			list = list.child(heading("Folders")).children(shown_folders.into_iter().map(|folder| {
				let kind = ListKind::Own(folder.list.clone());
				let current = in_mail && scope.as_ref().is_some_and(|scope| scope.list == kind);
				item(format!("own-{}", folder.key).into(), folder.name.into(), folder.unread, current)
					.on_click(cx.listener(move |shell, _, window, cx| shell.show_list(kind.clone(), window, cx)))
			}));
		}
		if mailboxes.len() > 1 {
			list = list
				.child(heading("Mailboxes"))
				.child(
					item("mailbox-all".into(), "All mailboxes".into(), 0, mailbox_key.is_none())
						.on_click(cx.listener(|shell, _, window, cx| shell.filter_mailbox(None, window, cx))),
				)
				.children(mailboxes.into_iter().map(|mailbox| {
					let key = mailbox.key;
					let unread = counts.as_ref().map_or(0, |counts| counts.unread(Some(key), Folder::Inbox));
					item(format!("mailbox-{key}").into(), mailbox.name.into(), unread, mailbox_key == Some(key))
						.on_click(cx.listener(move |shell, _, window, cx| shell.filter_mailbox(Some(key), window, cx)))
				}));
		}
		// The fixed module group (PLAN.md 7.7), under the mail folders: the modules the server offers and has not
		// refused, each with its count.
		let available: Vec<&'static modules::Module> = if self.running.is_some() {
			modules::available(&capabilities, &self.hidden_modules).collect()
		} else {
			Vec::new()
		};
		// For the commands' enabled checks, which cannot read the shell while it is being updated.
		let ids: Vec<&'static str> = available.iter().map(|module| module.id).collect();
		if cx
			.try_global::<ActiveShell>()
			.is_some_and(|active| active.modules != ids || active.section != Some(self.section))
		{
			let active = cx.global_mut::<ActiveShell>();
			active.modules = ids;
			active.section = Some(self.section);
		}
		let module_group =
			div().id("rail-modules").role(Role::Group).aria_label("Apps").flex().flex_col().gap(px(2.)).children(
				available.into_iter().map(|module| {
					let id = module.id;
					let count = self.module_counts.get(id).copied().unwrap_or(0);
					item(format!("module-{id}").into(), module.title.into(), count, self.section == Section::Module(id))
						.on_click(cx.listener(move |shell, _, window, cx| shell.show_module(id, window, cx)))
				}),
			);
		kit::sheet(theme, Depth::Far)
			.id("rail")
			.role(Role::Navigation)
			.aria_label("Folders")
			.w(px(220.))
			.h_full()
			.flex_none()
			.flex()
			.flex_col()
			.gap(px(2.))
			// The traffic lights sit on the rail's top.
			.pt(px(48.))
			.px(px(10.))
			.pb(px(10.))
			.child(
				div()
					.px(px(10.))
					.pb(px(10.))
					.flex()
					.flex_col()
					.child(div().text_size(px(17.)).font_weight(FontWeight::BOLD).text_color(p.on_dark).child("Kite"))
					.when_some(account_name, |header, name| {
						header.child(
							div().text_size(px(12.)).text_color(p.on_dark_2).truncate().child(SharedString::from(name)),
						)
					}),
			)
			.child(list)
			.child(module_group)
			.when(self.running.is_some(), |rail| {
				let demo = self.running.as_ref().is_some_and(|running| running.account.is_demo());
				rail.child(
					div().pt(px(8.)).child(
						kit::glass_button(
							theme,
							"sign-out",
							if demo { "Leave the demo" } else { "Sign out" },
							ButtonKind::Rail,
						)
						.w_full()
						.on_click(cx.listener(|shell, _, window, cx| shell.sign_out(window, cx))),
					),
				)
			})
	}

	fn filter_mailbox(&mut self, mailbox_key: Option<i64>, window: &mut Window, cx: &mut Context<Self>) {
		self.set_section(Section::Mail, window, cx);
		if let Some(mail) = &self.mail {
			mail.update(cx, |mail, cx| mail.filter_mailbox(mailbox_key, cx));
		}
		cx.notify();
	}

	/// Sign Out's question about the sends this Mac holds, or its wait for them.
	fn held_sheet(&self, state: &HeldAtSignOut, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
		let p = &theme.palette;
		let mut sheet = kit::sheet(theme, Depth::Float)
			.id("held-sends")
			.role(Role::AlertDialog)
			.aria_label("Messages not sent yet")
			.w(px(420.))
			.p(px(28.))
			.flex()
			.flex_col()
			.gap(px(14.))
			.child(
				div().text_size(px(20.)).font_weight(FontWeight::BOLD).text_color(p.ink).child("Messages not sent yet"),
			);
		if !state.held.is_empty() {
			sheet = sheet.child(
				div()
					.id("held-sends-status")
					.role(Role::Status)
					.aria_label(SharedString::from(held_text(&state.held, state.settling)))
					.text_size(px(13.))
					.text_color(p.ink_2)
					.child(SharedString::from(held_text(&state.held, state.settling))),
			);
		}
		if let Some(note) = &state.note {
			sheet = sheet.child(
				div()
					.id("held-sends-note")
					.role(Role::Alert)
					.aria_label(SharedString::from(note.clone()))
					.text_size(px(13.))
					.text_color(p.warn)
					.child(SharedString::from(note.clone())),
			);
		}
		let unreadable = state.held.is_empty() && state.ids.is_empty() && state.note.is_some();
		let mut buttons = div().flex().justify_end().gap(px(8.)).child(
			kit::glass_button(
				theme,
				"held-cancel",
				if state.held.is_empty() { "OK" } else { "Cancel" },
				ButtonKind::Plain,
			)
			.on_click(cx.listener(|shell, _, _, cx| shell.cancel_sign_out(cx))),
		);
		if unreadable {
			buttons = buttons.child(
				kit::glass_button(theme, "held-sign-out", "Sign Out Anyway", ButtonKind::Primary)
					.on_click(cx.listener(|shell, _, window, cx| shell.sign_out_anyway(window, cx))),
			);
		} else if !state.settling && !state.held.waiting.is_empty() {
			buttons = buttons
				.child(
					kit::glass_button(theme, "held-discard", "Discard and Sign Out", ButtonKind::Plain)
						.on_click(cx.listener(|shell, _, window, cx| shell.discard_held(window, cx))),
				)
				.child(
					kit::glass_button(theme, "held-send", "Send Now", ButtonKind::Primary)
						.on_click(cx.listener(|shell, _, window, cx| shell.send_held_now(window, cx))),
				);
		} else if !state.settling && !state.held.is_empty() {
			buttons = buttons.child(
				kit::glass_button(theme, "held-wait", "Sign Out When Checked", ButtonKind::Primary)
					.on_click(cx.listener(|shell, _, window, cx| shell.settle_held(window, cx))),
			);
		}
		div()
			.id("held-sends-scrim")
			.absolute()
			.inset_0()
			.flex()
			.justify_center()
			.items_center()
			.bg(p.scrim)
			.occlude()
			.child(sheet.child(buttons))
			.into_any_element()
	}

	/// "Signing out…", or why it did not finish with Try again.
	fn signing_out_sheet(&self, state: &SigningOut, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
		let p = &theme.palette;
		let sheet = kit::sheet(theme, Depth::Float)
			.id("signing-out")
			.role(Role::Dialog)
			.aria_label("Signing out")
			.w(px(400.))
			.p(px(28.))
			.flex()
			.flex_col()
			.gap(px(14.))
			.child(div().text_size(px(22.)).font_weight(FontWeight::BOLD).text_color(p.ink).child("Signing out"));
		let sheet = match &state.error {
			None => sheet.child(
				div()
					.id("signing-out-status")
					.role(Role::Status)
					.aria_label("Stopping sync and removing this account from your Mac…")
					.text_size(px(13.))
					.text_color(p.ink_2)
					.child("Stopping sync and removing this account from your Mac…"),
			),
			Some(error) => sheet
				.child(
					div()
						.id("signing-out-status")
						.role(Role::Alert)
						.aria_label(SharedString::from(format!("Signing out did not finish: {error}.")))
						.text_size(px(13.))
						.text_color(p.warn)
						.child(SharedString::from(format!("Signing out did not finish: {error}."))),
				)
				.child(
					div()
						.flex()
						.justify_between()
						.items_center()
						.child(
							kit::glass_button(theme, "sign-out-skip", "Continue", ButtonKind::Plain)
								.on_click(cx.listener(|shell, _, window, cx| shell.skip_sign_out(window, cx))),
						)
						.child(
							kit::glass_button(theme, "sign-out-retry", "Try again", ButtonKind::Primary)
								.on_click(cx.listener(|shell, _, window, cx| shell.retry_sign_out(window, cx))),
						),
				),
		};
		div().size_full().flex().items_center().justify_center().child(sheet).into_any_element()
	}

	fn host(&self, theme: &Theme) -> AnyElement {
		match self.section {
			Section::Module(id) if let Some(view) = self.module_views.get(id) => {
				div().flex_1().h_full().min_w_0().child(view.clone()).into_any_element()
			}
			_ => match &self.mail {
				Some(mail) => div().flex_1().h_full().min_w_0().child(mail.clone()).into_any_element(),
				None => kit::sheet(theme, Depth::Clear).flex_1().h_full().into_any_element(),
			},
		}
	}
}

impl Focusable for Shell {
	fn focus_handle(&self, _: &App) -> FocusHandle {
		self.focus.clone()
	}
}

impl Render for Shell {
	fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
		let theme = theme(window, cx);
		self.frames = self.frames.wrapping_add(1);
		let launched = self.launched.clone();
		let entity = cx.entity().downgrade();
		let frame: AnyElement = match (&self.signing_out, &self.sign_in) {
			(Some(state), _) => div()
				.absolute()
				.inset_0()
				.p(px(theme.metrics.gap))
				.child(self.signing_out_sheet(state, &theme, cx))
				.into_any_element(),
			(None, Some(sign_in)) => {
				div().absolute().inset_0().p(px(theme.metrics.gap)).child(sign_in.clone()).into_any_element()
			}
			_ => div()
				.absolute()
				.inset_0()
				.flex()
				.gap(px(theme.metrics.gap))
				.p(px(theme.metrics.gap))
				.child(self.rail(&theme, cx))
				.child(self.host(&theme))
				.into_any_element(),
		};
		div()
			.id("kite")
			.role(Role::Application)
			.aria_label("Kite")
			.track_focus(&self.focus)
			.size_full()
			.relative()
			.font_family(".SystemUIFont")
			.text_size(px(kit::TEXT_SIZE))
			.child(kit::sky(&theme))
			.child(frame)
			.when_some(self.palette.clone(), |root, palette| {
				root.child(
					div()
						.id("palette-backdrop")
						.absolute()
						.inset_0()
						.flex()
						.justify_center()
						.items_start()
						.pt(px(96.))
						.occlude()
						.on_mouse_down(
							gpui::MouseButton::Left,
							cx.listener(|shell, _, window, cx| shell.close_palette(window, cx)),
						)
						.child(palette),
				)
			})
			.when_some(self.held.as_ref().map(|state| self.held_sheet(state, &theme, cx)), |root, sheet| {
				root.child(sheet)
			})
			.when_some(self.sheet.as_ref().map(|(sheet, _)| sheet.clone()), |root, sheet| {
				root.child(
					div()
						.id("sheet-scrim")
						.absolute()
						.inset_0()
						.flex()
						.justify_center()
						.items_center()
						.bg(theme.palette.scrim)
						.occlude()
						.on_key_down(cx.listener(|shell, event: &gpui::KeyDownEvent, window, cx| {
							if event.keystroke.key == "escape" {
								cx.stop_propagation();
								shell.close_sheet(window, cx);
							}
						}))
						.child(sheet),
				)
			})
			// Painted last: everything above is drawn when this runs.
			.child(
				canvas(
					|_, _, _| {},
					move |_, _, window, _| {
						if launched.get().is_some() {
							return;
						}
						// The clock stops here, as the frame is drawn; it is presented within the same refresh.
						let ms = launch_clock::ms_since_process_start();
						launched.set(Some(ms));
						let entity = entity.clone();
						window.on_next_frame(move |window, cx| {
							entity.update(cx, |this, cx| this.after_first_frame(ms, window, cx)).ok();
						});
					},
				)
				.absolute()
				.size_0(),
			)
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	/// A send queued in the drafts (its window already closed as if sent) is found before Sign Out deletes them, so
	/// it is never dropped unasked; so is one out with no answer yet.
	#[test]
	fn sign_out_finds_a_queued_send_before_deleting_the_drafts() {
		let directory = std::env::temp_dir().join(format!("kite-sign-out-{}", kite_core::compose::new_draft_id()));
		std::fs::create_dir_all(&directory).unwrap();
		let path = directory.join("drafts.sqlite");
		assert!(read_held(&path).unwrap().is_empty(), "nothing held: Sign Out goes ahead");
		let store = DraftStore::open(&path).unwrap();
		let draft = kite_core::compose::Draft::new("m1", "owner@example.com", 1);
		store.insert(&draft, None).unwrap();
		assert!(store.queue_send(&draft.id, i64::MAX, &[]).unwrap());
		let held = read_held(&path).unwrap();
		assert_eq!(held.waiting, std::slice::from_ref(&draft.id));
		assert_eq!(
			held_text(&held, false),
			"1 message not sent yet. Signing out deletes what this Mac holds: send it now, or discard it."
		);
		store.set_sending(&draft.id, kite_core::compose::Sending::Unknown).unwrap();
		let held = read_held(&path).unwrap();
		assert_eq!(held.unsettled.len(), 1, "out: still to be checked");
		assert_eq!(
			held_text(&held, false),
			"1 message may have gone out, and Kite is checking. Signing out waits for the answer."
		);
		std::fs::remove_dir_all(&directory).ok();
	}

	/// With Discard chosen, each look takes back what waits, also a send that came back to wait (it never reached
	/// Kite); a send given back with why stops signing out, and says only that it came back.
	#[test]
	fn discard_takes_back_what_comes_back_to_wait() {
		let directory = std::env::temp_dir().join(format!("kite-discard-{}", kite_core::compose::new_draft_id()));
		std::fs::create_dir_all(&directory).unwrap();
		let path = directory.join("drafts.sqlite");
		let store = DraftStore::open(&path).unwrap();
		let mut ids = Vec::new();
		for _ in 0..3 {
			let draft = kite_core::compose::Draft::new("m1", "owner@example.com", 1);
			store.insert(&draft, None).unwrap();
			assert!(store.queue_send(&draft.id, i64::MAX, &[]).unwrap());
			ids.push(draft.id);
		}
		store.set_sending(&ids[1], kite_core::compose::Sending::Out).unwrap();
		store.set_sending(&ids[2], kite_core::compose::Sending::Unknown).unwrap();
		let (held, back) = look_at_held(&path, &ids, true).unwrap();
		assert_eq!((held.waiting.len(), held.unsettled.len(), back), (0, 2, 0));
		store.set_sending(&ids[1], kite_core::compose::Sending::Waiting).unwrap();
		let (held, back) = look_at_held(&path, &ids, true).unwrap();
		assert_eq!((held.waiting.len(), held.unsettled.len(), back), (0, 1, 0), "never sent after Discard");
		store.send_failed(&ids[2], kite_core::compose::send::PROBABLY_SENT).unwrap();
		let (held, back) = look_at_held(&path, &ids, true).unwrap();
		assert_eq!((held.count(), back), (0, 1), "came back: signing out stops");
		assert_eq!(
			came_back_text(back),
			"1 message came back, so you are still signed in. Its window says what happened."
		);
		assert_eq!(store.taken_back(&ids).unwrap(), &ids[..2], "these come back to their windows");
		std::fs::remove_dir_all(&directory).ok();
	}

	/// A demo folder whose drafts hold a send waiting for its undo delay.
	fn demo_with_a_send(name: &str) -> (std::path::PathBuf, String) {
		let directory = std::env::temp_dir().join(format!("kite-{name}-{}", kite_core::compose::new_draft_id()));
		reseed_demo(&directory).unwrap();
		let store = DraftStore::open(&directory.join("drafts.sqlite")).unwrap();
		let draft = kite_core::compose::Draft::new("m1", "robin@example.com", 1);
		store.insert(&draft, None).unwrap();
		assert!(store.queue_send(&draft.id, i64::MAX, &[]).unwrap());
		(directory, draft.id)
	}

	/// Making the demo again keeps the drafts of one whose sends were held (made drafts again), and the mail is new.
	#[test]
	fn the_demo_is_made_again_around_held_sends() {
		let (directory, id) = demo_with_a_send("demo-reseed");
		reseed_demo(&directory).unwrap();
		let draft = DraftStore::open(&directory.join("drafts.sqlite")).unwrap().get(&id).unwrap().unwrap();
		assert_eq!((draft.sending, draft.open), (kite_core::compose::Sending::No, true), "a draft again, not sent");
		assert!(directory.join("mail.sqlite").exists(), "seeded again");
		reseed_demo(&directory).unwrap();
		assert!(
			DraftStore::open(&directory.join("drafts.sqlite")).unwrap().get(&id).unwrap().is_none(),
			"nothing held any more: made afresh"
		);
		std::fs::remove_dir_all(&directory).ok();
	}

	/// Signing out of the demo keeps its folder while a send is held, unless the person chose to delete it.
	#[test]
	fn signing_out_of_the_demo_keeps_held_sends() {
		let (directory, _) = demo_with_a_send("demo-sign-out");
		assert_eq!(forget_demo(&directory, &signin::Drafts::keep()).unwrap(), signin::Folder::Kept(1));
		assert!(directory.exists());
		let (other, _) = demo_with_a_send("demo-anyway");
		assert_eq!(forget_demo(&other, &signin::Drafts::DeleteAll).unwrap(), signin::Folder::Removed);
		assert!(!other.exists());
		assert_eq!(
			forget_demo(&directory, &signin::Drafts::keep()).unwrap(),
			signin::Folder::Removed,
			"drafts only: it goes"
		);
		assert!(!directory.exists());
	}

	/// Every file that deletes files or folders outside its tests, with why it never takes unsent mail with it. A new
	/// one fails here until it is reviewed: an account's folder (or the demo's) goes only through
	/// `signin::remove_folder`, which keeps it while its drafts hold sends or writing Kite does not have yet.
	const DELETES: &[(&str, &str)] = &[
		("crates/kite-core/src/signin.rs", "the held-send check itself, and the deletion a person chose after it"),
		("crates/kite-core/src/store.rs", "the mail cache's own database file, which holds no drafts"),
		("crates/kite-core/src/drive/sync.rs", "Drive's downloads, in the caches folder"),
		("crates/kite-core/src/drive/download.rs", "Drive's downloads, in the caches folder"),
		("app/src/smoke.rs", "the smoke run's own folder in the temporary folder"),
		("crates/kite-bench/src/mail_remote.rs", "a benchmark's scratch folder"),
		("crates/kite-bench/src/remote.rs", "a benchmark's scratch folder"),
		("crates/kite-bench/src/upload_memory.rs", "a benchmark's scratch database"),
		("crates/kite-bench/src/bin/kite-seed.rs", "a benchmark's seeded database, under KITE_DATA_DIR only"),
		("crates/kite-bench/src/bin/kite-bench-core.rs", "a benchmark's outbox"),
		("crates/kite-bench/src/bin/kite-report.rs", "a benchmark's log"),
	];

	/// Every file whose SQL deletes rows of a draft or its files (`draft` and `attachment`, the drafts' tables), with
	/// why none is mail the person still needs.
	const ROW_DELETES: &[(&str, &str)] = &[
		(
			"crates/kite-core/src/compose/store.rs",
			"a draft forgotten once it was sent or its copies on Kite are gone, Delete Draft of one never on Kite, and \
			 a file the person took off",
		),
		("crates/kite-core/src/sync/apply.rs", "a message's attachment list in the mail cache, not a draft's files"),
	];

	/// The calls that delete files, and the SQL that deletes the drafts' rows.
	const FILE_CALLS: &[&str] = &["remove_dir_all(", "remove_file(", "remove_database("];
	const ROW_SQL: &[&str] =
		&["delete from draft", "delete from attachment", "drop table draft", "drop table attachment", "drop table if"];

	/// The source without its `#[cfg(test)]` items (a test module or a test helper, wherever it is in the file), so
	/// what follows one is still read.
	fn without_tests(text: &str) -> String {
		let mut code = String::with_capacity(text.len());
		let mut rest = text;
		while let Some(at) = rest.find("#[cfg(test)]") {
			code.push_str(&rest[..at]);
			rest = skip_item(&rest[at + "#[cfg(test)]".len()..]);
		}
		code.push_str(rest);
		code
	}

	/// What follows the item at the start of `text`: up to its `;`, or its block's closing brace (strings, raw
	/// strings and character literals skipped, so a brace in one does not count).
	fn skip_item(text: &str) -> &str {
		let mut depth = 0usize;
		let mut chars = text.char_indices();
		while let Some((index, character)) = chars.next() {
			match character {
				// A raw string (`r"…"`, `r#"…"#`): to the quote followed by as many hashes.
				'r' if !text[..index].ends_with(|c: char| c.is_alphanumeric() || c == '_')
					&& text[index + 1..].trim_start_matches('#').starts_with('"') =>
				{
					let hashes = text[index + 1..].len() - text[index + 1..].trim_start_matches('#').len();
					let body = index + 2 + hashes;
					let end = format!("\"{}", "#".repeat(hashes));
					let Some(close) = text[body..].find(&end) else { return "" };
					let resume = body + close + end.len();
					while chars.next().is_some_and(|(at, _)| at + 1 < resume) {}
				}
				'"' => {
					while let Some((_, inner)) = chars.next() {
						match inner {
							'\\' => {
								chars.next();
							}
							'"' => break,
							_ => {}
						}
					}
				}
				'\'' => {
					// A character literal ('{', '\\'', '\\u{2028}'), not a lifetime ('a): to its closing quote.
					let after = &text[index + 1..];
					// An escape's closing quote comes after the escaped character, which may be a quote itself.
					let length = match after.strip_prefix('\\') {
						Some(escape) => escape.get(1..).and_then(|rest| rest.find('\'')).map(|at| at + 3),
						None => after
							.chars()
							.next()
							.map(char::len_utf8)
							.filter(|width| after[*width..].starts_with('\''))
							.map(|width| width + 1),
					};
					if let Some(length) = length {
						let resume = index + 1 + length;
						while chars.next().is_some_and(|(at, _)| at + 1 < resume) {}
					}
				}
				';' if depth == 0 => return &text[index + 1..],
				'{' => depth += 1,
				'}' => {
					depth = depth.saturating_sub(1);
					if depth == 0 {
						return &text[index + 1..];
					}
				}
				_ => {}
			}
		}
		""
	}

	#[test]
	fn test_items_are_left_out_wherever_they_are() {
		let text = "fn a() {}\n#[cfg(test)]\nfn helper() { let x = \"}\"; let c = '{'; let q = '\\''; let u = '\\u{7d}'; let \
		            r = r#\"}\"#; }\nfn b<'a>(x: &'a str) { remove_file(p); }\n\
		            #[cfg(test)]\nmod tests { fn t() { remove_dir_all(q); } }\n#[cfg(test)]\nuse x::y;\nfn c() {}";
		let code = without_tests(text);
		assert!(code.contains("remove_file(p)"), "a delete after a test helper is read: {code}");
		assert!(!code.contains("remove_dir_all") && !code.contains("helper") && !code.contains("x::y"), "{code}");
		assert!(code.contains("fn c()"));
	}

	#[test]
	fn every_deletion_of_files_is_reviewed_for_unsent_mail() {
		fn files(directory: &std::path::Path, found: &mut Vec<std::path::PathBuf>) {
			for entry in std::fs::read_dir(directory).unwrap() {
				let path = entry.unwrap().path();
				if path.is_dir() {
					if !path.ends_with("tests") {
						files(&path, found);
					}
				} else if path.extension().is_some_and(|extension| extension == "rs") {
					found.push(path);
				}
			}
		}
		let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
		let mut found = Vec::new();
		files(&root.join("app/src"), &mut found);
		for crate_directory in std::fs::read_dir(root.join("crates")).unwrap() {
			let source = crate_directory.unwrap().path().join("src");
			if source.is_dir() {
				files(&source, &mut found);
			}
		}
		let mut unreviewed = Vec::new();
		let mut reviewed = Vec::new();
		for path in found {
			let name = path.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/");
			// Test modules of their own (`sync_tests.rs`), included under `#[cfg(test)]`.
			if name.ends_with("tests.rs") {
				continue;
			}
			let code = without_tests(&std::fs::read_to_string(&path).unwrap());
			// Every test left out, none of the code after one: a test module read to its end and no further.
			assert!(
				!code.contains("#[test]"),
				"{name}: a test module was not read to its end: {}",
				&code[code.find("#[test]").unwrap_or(0).saturating_sub(300)..]
			);
			let lower = code.to_lowercase();
			for (calls, listed, kind) in [(FILE_CALLS, DELETES, "files"), (ROW_SQL, ROW_DELETES, "drafts' rows")] {
				let haystack = if kind == "files" { &code } else { &lower };
				if !calls.iter().any(|call| haystack.contains(call)) {
					continue;
				}
				if listed.iter().any(|(file, _)| *file == name) {
					reviewed.push((name.clone(), kind));
				} else {
					unreviewed.push(format!("{name} ({kind})"));
				}
			}
		}
		assert!(unreviewed.is_empty(), "deletions not reviewed for unsent mail: {unreviewed:?}");
		let stale: Vec<_> = [(DELETES, "files"), (ROW_DELETES, "drafts' rows")]
			.iter()
			.flat_map(|(listed, kind)| listed.iter().map(move |(file, _)| (*file, *kind)))
			.filter(|(file, kind)| !reviewed.iter().any(|(name, seen)| name == file && seen == kind))
			.collect();
		assert!(stale.is_empty(), "listed but no longer deleting anything: {stale:?}");
	}

	#[test]
	fn a_kept_folder_is_said() {
		assert_eq!(
			kept_text(1),
			"1 message still being sent, checked or saved to Kite was kept on this Mac. It comes back when that \
			 account signs in again."
		);
		assert!(kept_text(2).starts_with("2 messages still being sent, checked or saved to Kite were kept"));
		assert!(!kept_text(1).contains("not sent"), "a send that may have gone out is never called unsent");
	}

	#[test]
	fn sign_out_counts_what_it_waits_for() {
		let held = HeldSends { waiting: vec!["a".into(), "b".into()], unsettled: vec!["c".into()] };
		assert_eq!(
			held_text(&held, false),
			"2 messages not sent yet. Signing out deletes what this Mac holds: send them now, or discard them. \
			 1 message may have gone out, and Kite is checking. Signing out waits for the answer."
		);
		assert_eq!(
			held_text(&held, true),
			"Waiting for 3 messages to be sent or checked. You are signed out once they are."
		);
	}
}
