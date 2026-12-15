//! A signed-in account (PLAN.md, sections 2.2 and 2.5): which server and user, where its database lives, and its
//! tokens in the Keychain. v1 holds one account; the list is a list so more can come without a new format.
//!
//! - `accounts.json` in the app's folder lists the accounts (server, user, the local folder id, the OAuth client).
//!   It holds nothing secret.
//! - The tokens live in the Keychain ([`SecretStore`]), one item per server and user, as JSON
//!   ([`StoredCredentials`]).
//! - [`OAuthCredentials`] hands out a current access token, refreshing it when it is about to expire or a server
//!   refused it, and keeps every new pair in the Keychain before using it (a replaced refresh token presented again
//!   signs the app out on the server).
//!
//! The Keychain item's account name is `<user>@<server origin>` (`kite_mac::token_account`), mirrored here as
//! [`secret_account`] so the core does not depend on the Mac glue.

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::http::Transport;
use crate::oauth::{self, RefreshError, Tokens};
use crate::paths;

/// Where secrets are kept: the Keychain on a Mac, memory in tests. Same shape as `kite_mac::Keychain`.
pub trait SecretStore: Send + Sync {
	fn set(&self, account: &str, secret: &[u8]) -> Result<(), String>;
	fn get(&self, account: &str) -> Result<Option<Vec<u8>>, String>;
	fn delete(&self, account: &str) -> Result<bool, String>;
}

/// The Keychain account of a server and user.
pub fn secret_account(server: &str, user: &str) -> String {
	format!("{user}@{}", server.trim_end_matches('/'))
}

/// One account in `accounts.json`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct AccountRecord {
	/// The local folder name (`paths::is_account_id`): `a-` and 16 hex digits of the server and user.
	pub id: String,
	/// The server's origin (the OAuth issuer).
	pub server: String,
	/// The JMAP username: the person's Kite address.
	pub username: String,
	/// Unix seconds when it was added.
	pub added_at: i64,
}

impl AccountRecord {
	pub fn new(server: &str, username: &str, now: i64) -> AccountRecord {
		let digest =
			Sha256::digest(format!("{}\n{}", server.trim_end_matches('/'), username.to_lowercase()).as_bytes());
		let hex: String = digest.iter().take(8).map(|byte| format!("{byte:02x}")).collect();
		AccountRecord { id: format!("a-{hex}"), server: server.into(), username: username.into(), added_at: now }
	}

	pub fn database(&self) -> PathBuf {
		paths::account_database(&self.id).expect("account ids are made safe in AccountRecord::new")
	}

	/// The account's own folder (its database and, later, its caches).
	pub fn directory(&self) -> PathBuf {
		paths::app_directory().join(&self.id)
	}

	pub fn secret_account(&self) -> String {
		secret_account(&self.server, &self.username)
	}
}

/// `accounts.json`.
pub fn accounts_file() -> PathBuf {
	paths::app_directory().join("accounts.json")
}

#[derive(Default, Serialize, Deserialize)]
struct AccountsFile {
	accounts: Vec<AccountRecord>,
}

/// The accounts, the one signed in last first. A missing or unreadable file is no accounts.
pub fn load_accounts() -> Vec<AccountRecord> {
	load_accounts_from(&accounts_file())
}

fn load_accounts_from(file: &std::path::Path) -> Vec<AccountRecord> {
	std::fs::read(file)
		.ok()
		.and_then(|bytes| serde_json::from_slice::<AccountsFile>(&bytes).ok())
		.map(|file| file.accounts.into_iter().filter(|account| paths::is_account_id(&account.id)).collect())
		.unwrap_or_default()
}

/// Writes the list atomically (a temporary file renamed over the old one).
pub fn save_accounts(accounts: &[AccountRecord]) -> std::io::Result<()> {
	save_accounts_to(&accounts_file(), accounts)
}

fn save_accounts_to(file: &std::path::Path, accounts: &[AccountRecord]) -> std::io::Result<()> {
	paths::ensure_parent(file)?;
	let body =
		serde_json::to_vec_pretty(&AccountsFile { accounts: accounts.to_vec() }).map_err(std::io::Error::other)?;
	let temporary = file.with_extension("json.tmp");
	std::fs::write(&temporary, body)?;
	std::fs::rename(temporary, file)
}

/// What the Keychain holds for an account: the tokens and what is needed to renew and revoke them.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoredCredentials {
	pub client_id: String,
	pub token_endpoint: String,
	pub revocation_endpoint: Option<String>,
	pub resource: String,
	pub tokens: Tokens,
}

/// Why no access token could be had.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AuthError {
	/// The sign-in is over: the person signs in again.
	SignedOut(String),
	/// The server could not be asked; the same tokens work later.
	Unavailable(String),
	/// The Keychain refused.
	Keychain(String),
}

impl std::fmt::Display for AuthError {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		match self {
			AuthError::SignedOut(detail) => write!(f, "signed out: {detail}"),
			AuthError::Unavailable(detail) => write!(f, "could not renew the sign-in now: {detail}"),
			AuthError::Keychain(detail) => write!(f, "the Keychain refused: {detail}"),
		}
	}
}

impl std::error::Error for AuthError {}

/// Hands out access tokens. The JMAP client and any other Kite API the app calls (Agenda, Drive) use this.
pub trait Credentials: Send + Sync {
	/// A token that should work now.
	fn access_token(&self) -> Result<String, AuthError>;
	/// The server refused `token` (401): a new one, refreshed unless someone else already did.
	fn refresh_after_rejection(&self, token: &str) -> Result<String, AuthError>;
	/// The scopes the person approved.
	fn scopes(&self) -> Vec<String>;
}

/// The app's credentials for one account.
pub struct OAuthCredentials {
	transport: Arc<dyn Transport>,
	secrets: Arc<dyn SecretStore>,
	account: String,
	state: Mutex<State>,
	now: fn() -> i64,
}

struct State {
	stored: StoredCredentials,
	/// A refresh rotated the pair but the Keychain did not take it. The server has already retired the old refresh
	/// token, so this pair is kept and saved again before anything uses it.
	unsaved: bool,
}

impl OAuthCredentials {
	pub fn new(
		transport: Arc<dyn Transport>,
		secrets: Arc<dyn SecretStore>,
		account: String,
		credentials: StoredCredentials,
	) -> OAuthCredentials {
		OAuthCredentials {
			transport,
			secrets,
			account,
			state: Mutex::new(State { stored: credentials, unsaved: false }),
			now: crate::dates::now,
		}
	}

	/// Reads the account's credentials from the Keychain; None when there are none (signed out).
	pub fn load(
		transport: Arc<dyn Transport>,
		secrets: Arc<dyn SecretStore>,
		account: String,
	) -> Result<Option<OAuthCredentials>, AuthError> {
		let Some(bytes) = secrets.get(&account).map_err(AuthError::Keychain)? else { return Ok(None) };
		let Ok(stored) = serde_json::from_slice::<StoredCredentials>(&bytes) else { return Ok(None) };
		Ok(Some(OAuthCredentials::new(transport, secrets, account, stored)))
	}

	/// Keeps new credentials in the Keychain.
	pub fn save(secrets: &dyn SecretStore, account: &str, credentials: &StoredCredentials) -> Result<(), AuthError> {
		let bytes = serde_json::to_vec(credentials).map_err(|error| AuthError::Keychain(error.to_string()))?;
		secrets.set(account, &bytes).map_err(AuthError::Keychain)
	}

	#[cfg(test)]
	fn with_clock(mut self, now: fn() -> i64) -> OAuthCredentials {
		self.now = now;
		self
	}

	/// The state, with a rotated pair the Keychain did not take saved first: nothing uses a pair that is not kept.
	fn lock(&self) -> Result<std::sync::MutexGuard<'_, State>, AuthError> {
		let mut state = self.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
		if state.unsaved {
			OAuthCredentials::save(&*self.secrets, &self.account, &state.stored)?;
			state.unsaved = false;
		}
		Ok(state)
	}

	/// Refreshes under the lock, so two threads never present the same refresh token. The new pair is kept in the
	/// Keychain before anything uses it; when the Keychain refuses, it stays in memory and is saved again first.
	fn refresh(&self, state: &mut State) -> Result<String, AuthError> {
		let stored = &state.stored;
		let fresh = oauth::refresh_tokens(
			&*self.transport,
			&stored.token_endpoint,
			&stored.client_id,
			&stored.resource,
			&stored.tokens.refresh_token,
			(self.now)(),
		)
		.map_err(|error| match error {
			RefreshError::SignedOut(detail) => AuthError::SignedOut(detail),
			RefreshError::Unavailable(detail) => AuthError::Unavailable(detail),
		})?;
		state.stored.tokens = fresh;
		if let Err(error) = OAuthCredentials::save(&*self.secrets, &self.account, &state.stored) {
			state.unsaved = true;
			return Err(error);
		}
		Ok(state.stored.tokens.access_token.clone())
	}

	/// Revokes the refresh token on the server, best effort: signing out goes on whatever the server says.
	pub fn revoke(&self) {
		let state = self.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner).stored.clone();
		if let Some(endpoint) = &state.revocation_endpoint {
			let _ = oauth::revoke_token(&*self.transport, endpoint, &state.client_id, &state.tokens.refresh_token);
		}
	}
}

impl Credentials for OAuthCredentials {
	fn access_token(&self) -> Result<String, AuthError> {
		let mut state = self.lock()?;
		if state.stored.tokens.access_expired((self.now)()) {
			return self.refresh(&mut state);
		}
		Ok(state.stored.tokens.access_token.clone())
	}

	fn refresh_after_rejection(&self, token: &str) -> Result<String, AuthError> {
		let mut state = self.lock()?;
		if state.stored.tokens.access_token != token {
			return Ok(state.stored.tokens.access_token.clone());
		}
		self.refresh(&mut state)
	}

	fn scopes(&self) -> Vec<String> {
		self.state.lock().unwrap_or_else(std::sync::PoisonError::into_inner).stored.tokens.scopes.clone()
	}
}

/// Secrets in memory, for tests and for the demo account.
#[derive(Default)]
pub struct MemorySecrets(Mutex<std::collections::HashMap<String, Vec<u8>>>);

impl SecretStore for MemorySecrets {
	fn set(&self, account: &str, secret: &[u8]) -> Result<(), String> {
		self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner).insert(account.into(), secret.to_vec());
		Ok(())
	}

	fn get(&self, account: &str) -> Result<Option<Vec<u8>>, String> {
		Ok(self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner).get(account).cloned())
	}

	fn delete(&self, account: &str) -> Result<bool, String> {
		Ok(self.0.lock().unwrap_or_else(std::sync::PoisonError::into_inner).remove(account).is_some())
	}
}

/// A fixed token: tests, and the demo mailbox's engine, which never reaches a server.
pub struct StaticCredentials(pub String);

impl Credentials for StaticCredentials {
	fn access_token(&self) -> Result<String, AuthError> {
		Ok(self.0.clone())
	}

	fn refresh_after_rejection(&self, _: &str) -> Result<String, AuthError> {
		Err(AuthError::SignedOut("static".into()))
	}

	fn scopes(&self) -> Vec<String> {
		oauth::APP_SCOPES.iter().map(|scope| scope.to_string()).collect()
	}
}

#[cfg(test)]
mod tests {
	use serde_json::json;

	use super::*;
	use crate::http::Method;
	use crate::http::fake::{FakeTransport, json};

	fn stored(access: &str, refresh: &str, expires_at: i64) -> StoredCredentials {
		StoredCredentials {
			client_id: "c1".into(),
			token_endpoint: "https://kite.example/api/oauth/token".into(),
			revocation_endpoint: Some("https://kite.example/api/oauth/revoke".into()),
			resource: "https://kite.example/app".into(),
			tokens: Tokens {
				access_token: access.into(),
				refresh_token: refresh.into(),
				expires_at,
				scopes: vec!["mail:read".into()],
			},
		}
	}

	#[test]
	fn account_ids_are_safe_folder_names() {
		let a = AccountRecord::new("https://kite.example/", "Ada@Example.com", 1);
		let b = AccountRecord::new("https://kite.example", "ada@example.com", 2);
		assert_eq!(a.id, b.id, "the same server and user, however typed");
		assert!(paths::is_account_id(&a.id));
		assert_ne!(a.id, AccountRecord::new("https://other.example", "ada@example.com", 1).id);
		assert_eq!(a.secret_account(), "Ada@Example.com@https://kite.example");
	}

	#[test]
	fn the_account_list_survives_a_restart() {
		let dir = std::env::temp_dir().join(format!("kite-accounts-{}", std::process::id()));
		let _ = std::fs::remove_dir_all(&dir);
		let file = dir.join("accounts.json");
		assert!(load_accounts_from(&file).is_empty());
		let account = AccountRecord::new("https://kite.example", "ada@example.com", 5);
		save_accounts_to(&file, std::slice::from_ref(&account)).unwrap();
		assert_eq!(load_accounts_from(&file), vec![account]);
		std::fs::write(&file, b"not json").unwrap();
		assert!(load_accounts_from(&file).is_empty());
		let _ = std::fs::remove_dir_all(&dir);
	}

	#[test]
	fn tokens_renew_once_and_are_kept_before_use() {
		let server = Arc::new(FakeTransport::default());
		let calls = Arc::new(Mutex::new(0));
		let counter = calls.clone();
		server.on(Method::Post, "https://kite.example/api/oauth/token", move |request| {
			*counter.lock().unwrap() += 1;
			assert_eq!(crate::oauth::tests::form(request)["refresh_token"], "rt1");
			Ok(json(
				200,
				json!({ "access_token": "at2", "refresh_token": "rt2", "expires_in": 3600, "scope": "mail:read" }),
			))
		});
		let secrets = Arc::new(MemorySecrets::default());
		let credentials =
			OAuthCredentials::new(server.clone(), secrets.clone(), "acct".into(), stored("at1", "rt1", 10_000))
				.with_clock(|| 1_000);
		assert_eq!(credentials.access_token().unwrap(), "at1", "still valid");
		assert_eq!(credentials.refresh_after_rejection("at1").unwrap(), "at2");
		// A second rejection of the old token (a request that was in flight) does not refresh again.
		assert_eq!(credentials.refresh_after_rejection("at1").unwrap(), "at2");
		assert_eq!(*calls.lock().unwrap(), 1);
		let kept: StoredCredentials = serde_json::from_slice(&secrets.get("acct").unwrap().unwrap()).unwrap();
		assert_eq!(kept.tokens.refresh_token, "rt2");
		assert_eq!(kept.tokens.expires_at, 4_600);
	}

	/// A Keychain that refuses writes while `refuse` is set.
	#[derive(Default)]
	struct FlakySecrets {
		inner: MemorySecrets,
		refuse: Mutex<bool>,
	}

	impl SecretStore for FlakySecrets {
		fn set(&self, account: &str, secret: &[u8]) -> Result<(), String> {
			if *self.refuse.lock().unwrap() {
				return Err("the keychain is locked".into());
			}
			self.inner.set(account, secret)
		}

		fn get(&self, account: &str) -> Result<Option<Vec<u8>>, String> {
			self.inner.get(account)
		}

		fn delete(&self, account: &str) -> Result<bool, String> {
			self.inner.delete(account)
		}
	}

	#[test]
	fn a_rotated_pair_the_keychain_refused_is_kept_and_saved_before_use() {
		let server = Arc::new(FakeTransport::default());
		let calls = Arc::new(Mutex::new(0));
		let counter = calls.clone();
		server.on(Method::Post, "https://kite.example/api/oauth/token", move |_| {
			*counter.lock().unwrap() += 1;
			Ok(json(
				200,
				json!({ "access_token": "at2", "refresh_token": "rt2", "expires_in": 3600, "scope": "mail:read" }),
			))
		});
		let secrets = Arc::new(FlakySecrets::default());
		*secrets.refuse.lock().unwrap() = true;
		let credentials =
			OAuthCredentials::new(server.clone(), secrets.clone(), "acct".into(), stored("at1", "rt1", 100))
				.with_clock(|| 1_000);
		assert!(matches!(credentials.access_token(), Err(AuthError::Keychain(_))), "not handed out unsaved");
		assert!(matches!(credentials.access_token(), Err(AuthError::Keychain(_))));
		assert_eq!(*calls.lock().unwrap(), 1, "the retired refresh token is never presented again");

		*secrets.refuse.lock().unwrap() = false;
		assert_eq!(credentials.access_token().unwrap(), "at2");
		assert_eq!(*calls.lock().unwrap(), 1);
		let kept: StoredCredentials = serde_json::from_slice(&secrets.get("acct").unwrap().unwrap()).unwrap();
		assert_eq!(kept.tokens.refresh_token, "rt2");
	}

	#[test]
	fn an_expired_token_is_renewed_before_use_and_a_revoked_sign_in_says_so() {
		let server = Arc::new(FakeTransport::default());
		server.on(Method::Post, "https://kite.example/api/oauth/token", |_| {
			Ok(json(400, json!({ "error": "invalid_grant" })))
		});
		server.on(Method::Post, "https://kite.example/api/oauth/revoke", |_| Ok(json(200, json!({}))));
		let secrets = Arc::new(MemorySecrets::default());
		OAuthCredentials::save(&*secrets, "acct", &stored("at1", "rt1", 100)).unwrap();
		let credentials = OAuthCredentials::load(server.clone(), secrets.clone(), "acct".into())
			.unwrap()
			.unwrap()
			.with_clock(|| 1_000);
		assert!(matches!(credentials.access_token(), Err(AuthError::SignedOut(_))));
		credentials.revoke();
		let revoked = server.requests_to("https://kite.example/api/oauth/revoke");
		assert_eq!(crate::oauth::tests::form(&revoked[0])["token"], "rt1");
	}
}
