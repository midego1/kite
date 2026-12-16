//! The modules beside mail (PLAN.md 7.7: Agenda and Drive): how one joins the app without changing the shell. The
//! Agenda (`calendar_view.rs`) and Drive (`drive_view.rs`).
//!
//! A module declares itself once in [`MODULES`]:
//! - the rail lists it in the fixed module group under the mail folders, with its `count` (read from the account's
//!   cache), while the account's JMAP session offers its `capability` (saved with the account,
//!   `Store::capabilities`) and the server has not refused it its own scope;
//! - choosing it puts the view its `open` builds where the list and reader are (the shell's host keeps the view, so
//!   switching back and forth does not rebuild it). `open` gets a [`ModuleHost`]: the account, its cache, its
//!   credentials, the engine's commands and the module's events (its data changed, it was shown or hidden: shown,
//!   it takes the focus; its sync task has something to say);
//! - its `sync`, when it has one, runs as a task of the account's sync engine with the same JMAP client and token
//!   ([`kite_core::sync::DomainSync`]): its own errors back it off alone, a 403 for its own scope hides it and wipes
//!   its data (it comes back, without a restart, once the session offers it again), a 404 reads the session again,
//!   a sign-out pauses it with its outbox kept. It queues its writes in the one outbox under
//!   its own `kind`s (in order per entity, with a client id for replay) and hears the UI through
//!   `SyncCommand::Domain`;
//! - its tables come with the shell's numbered migrations (`kite_core::schema`), added in the module's own pull
//!   request;
//! - its commands sit in the registry (`commands.rs`) with its own key `context`, which its view's root element sets,
//!   so its keys apply only while it is shown.
//!
//! `kite_core::example` with `example_view.rs` is the worked example ("Voorbeeld"): built into debug builds only, and
//! registered only when `KITE_EXAMPLE_MODULE=1` asks for it, since it calls the server's example routes and adds its
//! table to the account's real cache. Its tests (`kite_core::sync::tests`) run it against a fake server.

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::mpsc::Sender;

use gpui::{AnyView, App, Entity, EventEmitter, Task, Window};
use kite_core::account::{AccountRecord, Credentials};
use kite_core::store::Store;
use kite_core::sync::{DomainSync, SyncCommand};

/// Makes a module's sync task for the account with this id.
pub type MakeSync = fn(&str) -> Box<dyn DomainSync>;

/// One module.
pub struct Module {
	/// Stable (`calendar`, `drive`): the section's id, its sync task's name, its outbox kinds' prefix, its view's key
	/// context prefix, its commands' id prefix.
	pub id: &'static str,
	/// As the rail shows it.
	pub title: &'static str,
	/// The JMAP capability the server must offer (B8's for the calendar); None for the debug example.
	pub capability: Option<&'static str>,
	/// Builds its view the first time it is chosen.
	pub open: fn(&ModuleHost, &mut Window, &mut App) -> AnyView,
	/// Its sync, run on the account's engine.
	pub sync: Option<MakeSync>,
	/// The rail's count, read from the account's cache off the UI thread (None: no count, or not readable yet).
	pub count: Option<fn(&Store) -> Option<i64>>,
	/// Whether this run registers it at all (the example asks for an explicit flag).
	pub registered: fn() -> bool,
	/// Work of its own while the account runs, whether or not its view is open (the Agenda's reminders, Drive's
	/// uploads), given what a view gets.
	pub background: Option<fn(&ModuleHost, &mut App) -> Task<()>>,
}

/// What a module's view works with.
#[derive(Clone)]
pub struct ModuleHost {
	pub record: AccountRecord,
	/// The account's cache, where the module's tables are. Views open it read-only (`Store::open(.., true)`); only
	/// the sync task writes.
	pub database: PathBuf,
	/// The account's credentials, for a request the engine does not make (None for the demo).
	pub credentials: Option<Arc<dyn Credentials>>,
	pub commands: Sender<SyncCommand>,
	/// [`ModuleEvent`]s from the engine, on the UI thread.
	pub events: Entity<ModuleEvents>,
}

impl ModuleHost {
	/// Sends a command to the module's sync task.
	pub fn send(&self, domain: &'static str, command: serde_json::Value) {
		let _ = self.commands.send(SyncCommand::Domain { domain, command });
	}
}

/// The engine's word about the modules, carried to their views by the shell.
pub struct ModuleEvents;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ModuleEvent {
	/// The module's data changed in the cache: read it again.
	Changed(&'static str),
	/// The host shows the module's view now ([`crate::shell::Shell::set_section`]): it takes the focus and tells its
	/// sync it is on screen.
	Shown(&'static str),
	/// The host shows something else now.
	Hidden(&'static str),
	/// Something its sync task has to say (a change the server refused, an event deleted meanwhile): the view shows
	/// it. Its shape is the module's own.
	Notice(&'static str, serde_json::Value),
	/// The host has something to say while this module's view is on screen (the sends held when the app last quit):
	/// the view shows it as its toast.
	Tell(&'static str, String),
}

impl EventEmitter<ModuleEvent> for ModuleEvents {}

/// The Agenda (PLAN.md 7, A1 reading, A2 writing and reminders): listed while the account's app session names it in `urn:kite:app`
/// (`calendar:read` granted and the module on for the person), with a count of today's events that have not ended.
const CALENDAR: Module = Module {
	id: kite_core::calendar::NAME,
	title: "Calendar",
	capability: Some(kite_core::calendar::sync::CAPABILITY),
	open: crate::calendar_view::open,
	sync: Some(|_| Box::new(kite_core::calendar::sync::CalendarSync::default())),
	count: Some(|store| {
		let now = kite_core::dates::now() * 1000;
		kite_core::calendar::store::left_today(&store.conn, kite_core::calendar::Zone::system(), now).ok()
	}),
	registered: || true,
	background: Some(|host, cx| crate::calendar_reminders::run(host.database.clone(), cx)),
};

/// Drive (PLAN.md 7, D1 reading, D2 writing and uploads): listed while the account's app session names it in
/// `urn:kite:app` (`drive:read` granted and the module on for the person). No count: Drive has nothing waiting. Its
/// uploads run while the account does (`drive_uploads.rs`).
const DRIVE: Module = Module {
	id: kite_core::drive::NAME,
	title: "Drive",
	capability: Some(kite_core::drive::CAPABILITY),
	open: crate::drive_view::open,
	sync: Some(|account| Box::new(kite_core::drive::sync::DriveSync::new(kite_core::paths::drive_cache(account)))),
	count: None,
	registered: || true,
	background: Some(crate::drive_uploads::run),
};

#[cfg(debug_assertions)]
pub static MODULES: &[Module] = &[
	CALENDAR,
	DRIVE,
	Module {
		id: kite_core::example::NAME,
		title: "Voorbeeld",
		capability: None,
		open: crate::example_view::open,
		sync: Some(|_| Box::new(kite_core::example::ExampleSync)),
		count: Some(|store| kite_core::example::count(&store.conn).ok()),
		registered: || std::env::var("KITE_EXAMPLE_MODULE").as_deref() == Ok("1"),
		background: None,
	},
];

#[cfg(not(debug_assertions))]
pub static MODULES: &[Module] = &[CALENDAR, DRIVE];

/// The modules this run registers.
pub fn registered() -> impl Iterator<Item = &'static Module> {
	MODULES.iter().filter(|module| (module.registered)())
}

/// The modules the account's server offers and has not refused, in the rail's order.
pub fn available<'a>(
	capabilities: &'a [String],
	hidden: &'a std::collections::HashSet<&'static str>,
) -> impl Iterator<Item = &'static Module> + 'a {
	registered().filter(move |module| {
		!hidden.contains(module.id)
			&& module.capability.is_none_or(|wanted| capabilities.iter().any(|capability| capability == wanted))
	})
}

pub fn find(id: &str) -> Option<&'static Module> {
	registered().find(|module| module.id == id)
}

/// Every module's sync task for a new engine of the account `account` (its id). A task checks the session's
/// capabilities itself (`context.client.session.capabilities`), since the engine starts before the first session is
/// read.
pub fn domain_syncs(account: &str) -> Vec<Box<dyn DomainSync>> {
	registered().filter_map(|module| module.sync.map(|make| make(account))).collect()
}

/// Every module's work of its own for an account that starts running, kept until it stops.
pub fn background(host: &ModuleHost, cx: &mut App) -> Vec<Task<()>> {
	registered().filter_map(|module| module.background.map(|run| run(host, cx))).collect()
}

/// The rail's counts from the account's cache (blocking: run it off the UI thread).
pub fn counts(database: &std::path::Path) -> Vec<(&'static str, i64)> {
	let Ok(store) = Store::open(database, true) else { return Vec::new() };
	registered().filter_map(|module| Some((module.id, module.count.and_then(|count| count(&store))?))).collect()
}
