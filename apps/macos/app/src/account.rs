//! The signed-in account as the window sees it (PLAN.md, sections 2.1 and 2.2, and 7.7 for the modules): where its
//! cache is, its credentials for whoever needs the server (mail, and later the calendar and drive modules), and the
//! one sync engine that runs every domain on one thread with one token. Events from the engine arrive on the UI
//! thread through [`Account::events`].

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use futures::channel::mpsc;
use kite_core::account::{AccountRecord, Credentials, SecretStore, StaticCredentials};
use kite_core::http::Transport;
use kite_core::signin::SignedIn;
use kite_core::sync::{self, EngineConfig, SyncCommand, SyncEvent, SyncHandle};
use kite_mac::{KEYCHAIN_SERVICE, Platform};

/// The Keychain as kite-core's secret store: one generic password per server and user, under Kite's service.
pub struct KeychainSecrets(pub Arc<dyn Platform>);

impl SecretStore for KeychainSecrets {
	fn set(&self, account: &str, secret: &[u8]) -> Result<(), String> {
		self.0.keychain().set(KEYCHAIN_SERVICE, account, secret).map_err(|error| error.to_string())
	}

	fn get(&self, account: &str) -> Result<Option<Vec<u8>>, String> {
		self.0.keychain().get(KEYCHAIN_SERVICE, account).map_err(|error| error.to_string())
	}

	fn delete(&self, account: &str) -> Result<bool, String> {
		self.0.keychain().delete(KEYCHAIN_SERVICE, account).map_err(|error| error.to_string())
	}
}

/// Where an account's data comes from.
#[derive(Clone)]
pub enum Source {
	/// A Kite server, signed in.
	Server(SignedIn),
	/// The invented demo mailbox (`KITE_DEMO=1`, the smoke run): no server, nothing leaves the Mac.
	Demo,
}

/// An open account: its cache, its sync engine and its credentials.
pub struct Account {
	pub record: AccountRecord,
	pub source: Source,
	/// The account's folder (its cache and outbox).
	pub directory: PathBuf,
	/// The account's cache, which the UI only reads.
	pub database: PathBuf,
	sync: SyncHandle,
}

impl Account {
	/// Starts the account's engine. `events` receives what it reports, on any thread.
	pub fn start(
		record: AccountRecord,
		source: Source,
		directory: PathBuf,
		transport: Arc<dyn Transport>,
		events: mpsc::UnboundedSender<SyncEvent>,
	) -> std::io::Result<Account> {
		std::fs::create_dir_all(&directory)?;
		let database = directory.join("mail.sqlite");
		let (credentials, session_url, offline): (Arc<dyn Credentials>, String, bool) = match &source {
			Source::Server(signed_in) => (signed_in.credentials.clone(), signed_in.session_url.clone(), false),
			Source::Demo => (Arc::new(StaticCredentials(String::new())), String::new(), true),
		};
		let config = EngineConfig {
			server: record.server.clone(),
			session_url,
			database: database.clone(),
			outbox: directory.join("outbox.sqlite"),
			transport,
			credentials,
			poll_interval: sync::POLL_INTERVAL,
			offline,
			domains: {
				let mut domains = crate::modules::domain_syncs(&record.id);
				// Drafts are saved to Kite by a task of their own: they are mail's, not a module's.
				domains.push(Box::new(kite_core::compose::sync::ComposeSync::new(directory.join("drafts.sqlite"))));
				domains
			},
		};
		let sync = sync::spawn(
			config,
			Arc::new(move |event| {
				events.unbounded_send(event).ok();
			}),
		)?;
		Ok(Account { record, source, directory, database, sync })
	}

	pub fn send(&self, command: SyncCommand) {
		self.sync.send(command);
	}

	pub fn sender(&self) -> std::sync::mpsc::Sender<SyncCommand> {
		self.sync.sender()
	}

	/// The account's credentials, for a module that talks to the server itself (the engine already shares them).
	pub fn credentials(&self) -> Option<Arc<dyn Credentials>> {
		match &self.source {
			Source::Server(signed_in) => Some(signed_in.credentials.clone()),
			Source::Demo => None,
		}
	}

	/// Stops the engine and waits for it, so nothing writes to the account's folder afterwards. Blocks for at most
	/// one request: call it off the UI thread.
	pub fn stop(self) -> (AccountRecord, Source, PathBuf) {
		self.sync.stop();
		(self.record, self.source, self.directory)
	}

	pub fn is_demo(&self) -> bool {
		matches!(self.source, Source::Demo)
	}
}

/// How often the power state is read for pausing background sync.
pub const POWER_CHECK: Duration = Duration::from_secs(30);
