//! The modules beside mail (PLAN.md 7.7: Agenda and Drive): how one joins the app without changing the shell.
//!
//! A module declares itself once in [`MODULES`]:
//! - the rail lists it in the fixed module group under the mail folders, while the account's JMAP session offers
//!   its `capability` (saved with the account, `Store::capabilities`);
//! - choosing it puts the view its `open` builds where the list and reader are (the shell's host keeps the view, so
//!   switching back and forth does not rebuild it);
//! - its `sync`, when it has one, runs on the account's sync engine with the same JMAP client and token
//!   ([`kite_core::sync::DomainSync`]), queues its writes in the one outbox under its own `kind`s, and hears the UI
//!   through `SyncCommand::Domain`;
//! - its commands sit in the registry (`commands.rs`) with its own key `context`, which its view's root element sets,
//!   so its keys apply only while it is shown.
//!
//! Phase 2a ships the hooks and no module.

use gpui::{AnyView, App, Window};
use kite_core::sync::DomainSync;

/// One module.
pub struct Module {
	/// Stable (`calendar`, `drive`): the section's id, its view's key context prefix, its commands' id prefix.
	pub id: &'static str,
	/// As the rail shows it.
	pub title: &'static str,
	/// The JMAP capability the server must offer (B8's for the calendar).
	pub capability: &'static str,
	/// Builds its view the first time it is chosen.
	pub open: fn(&mut Window, &mut App) -> AnyView,
	/// Its sync, run on the account's engine.
	pub sync: Option<fn() -> Box<dyn DomainSync>>,
}

pub static MODULES: &[Module] = &[];

/// The modules the account's server offers, in the rail's order.
pub fn available(capabilities: &[String]) -> impl Iterator<Item = &'static Module> {
	MODULES.iter().filter(|module| capabilities.iter().any(|capability| capability == module.capability))
}

pub fn find(id: &str) -> Option<&'static Module> {
	MODULES.iter().find(|module| module.id == id)
}

/// Every module's sync task for a new engine. A task checks the session's capabilities itself
/// (`context.client.session.capabilities`), since the engine starts before the first session is read.
pub fn domain_syncs() -> Vec<Box<dyn DomainSync>> {
	MODULES.iter().filter_map(|module| module.sync.map(|make| make())).collect()
}
