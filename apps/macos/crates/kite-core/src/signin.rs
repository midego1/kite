//! Signing in and out of a Kite (PLAN.md, section 2.1), as two halves around the web sign-in sheet:
//!
//! 1. [`begin`]: the address the person typed → the server's OAuth metadata, a registered public client and the
//!    authorization URL (with PKCE and the app resource) the sheet opens.
//! 2. [`finish`]: the URL Kite redirected to → the code exchanged for tokens, the JMAP session read for the person's
//!    address, the tokens kept in the Keychain and the account listed in `accounts.json`.
//!
//! [`sign_out`] revokes the sign-in on the server (best effort), takes the account off the list, forgets the tokens
//! and deletes its local data. Everything here blocks: the app runs it off the UI thread.

use std::path::PathBuf;
use std::sync::Arc;

use crate::account::{AccountRecord, AuthError, Credentials, OAuthCredentials, SecretStore, StoredCredentials};
use crate::http::Transport;
use crate::jmap::JmapClient;
use crate::oauth::{self, AuthorizationRequest, READ_SCOPE, ServerInfo, SignInError};

/// A sign-in waiting for the sheet's answer.
#[derive(Clone, Debug)]
pub struct PendingSignIn {
	pub info: ServerInfo,
	pub request: AuthorizationRequest,
}

impl PendingSignIn {
	/// The URL the sheet opens.
	pub fn url(&self) -> &str {
		&self.request.url
	}
}

/// A signed-in account, ready to sync.
#[derive(Clone)]
pub struct SignedIn {
	pub record: AccountRecord,
	pub credentials: Arc<OAuthCredentials>,
	pub session_url: String,
}

/// Discovers the server behind `address` (a server address, or an email address: its domain, then `mail.<domain>`)
/// and registers the app with it.
pub fn begin(transport: &dyn Transport, address: &str) -> Result<PendingSignIn, SignInError> {
	let mut first_error = None;
	let mut found = None;
	for origin in oauth::server_candidates(address)? {
		match oauth::discover(transport, &origin) {
			Ok(info) => {
				found = Some(info);
				break;
			}
			// The first place's answer says most (the domain itself); a later place only helps when it is Kite.
			Err(error) => {
				first_error.get_or_insert(error);
			}
		}
	}
	let Some(info) = found else {
		return Err(first_error.unwrap_or(SignInError::Address("nothing was typed".into())));
	};
	let client_id = oauth::register_client(transport, &info)?;
	let request = AuthorizationRequest::new(&info, &client_id);
	Ok(PendingSignIn { info, request })
}

/// A fixed token: what reads the session once, before the account (and so its Keychain item) is known.
struct FreshToken(String, Vec<String>);

impl Credentials for FreshToken {
	fn access_token(&self) -> Result<String, AuthError> {
		Ok(self.0.clone())
	}

	fn refresh_after_rejection(&self, _: &str) -> Result<String, AuthError> {
		Err(AuthError::SignedOut("the new token was refused".into()))
	}

	fn scopes(&self) -> Vec<String> {
		self.1.clone()
	}
}

/// A finished sign-in, and the accounts it took off the list.
pub struct Finished {
	pub signed_in: SignedIn,
	/// Other accounts that were listed. This version keeps one account: once the new list is saved, the caller
	/// deletes what this Mac holds of these with [`forget`], so a person signing in never sees another's mail.
	pub replaced: Vec<AccountRecord>,
}

/// Completes a sign-in from the sheet's callback URL: the list becomes this one account (signing in again as the
/// same person replaces its tokens; anyone else's account comes back in [`Finished::replaced`]).
pub fn finish(
	transport: Arc<dyn Transport>,
	secrets: Arc<dyn SecretStore>,
	accounts: &mut Vec<AccountRecord>,
	pending: &PendingSignIn,
	callback: &str,
	now: i64,
) -> Result<Finished, SignInError> {
	let code = pending.request.code_from_callback(callback, &pending.info)?;
	let tokens = oauth::exchange_code(&*transport, &pending.info, &pending.request, &code, now)?;
	if !tokens.has_scope(READ_SCOPE) {
		return Err(SignInError::Refused("the sign-in did not allow reading mail".into()));
	}
	let session_url = pending.info.session_url();
	let probe = Arc::new(FreshToken(tokens.access_token.clone(), tokens.scopes.clone()));
	let client = JmapClient::connect(transport.clone(), probe, &session_url)
		.map_err(|error| SignInError::NotKite(format!("its mail could not be read: {error}")))?;
	let record = AccountRecord::new(&pending.info.issuer, &client.session.username, now);
	let stored = StoredCredentials {
		client_id: pending.request.client_id.clone(),
		token_endpoint: pending.info.token_endpoint.clone(),
		revocation_endpoint: pending.info.revocation_endpoint.clone(),
		resource: pending.info.resource.clone(),
		tokens,
	};
	OAuthCredentials::save(&*secrets, &record.secret_account(), &stored)
		.map_err(|error| SignInError::Refused(error.to_string()))?;
	let replaced: Vec<AccountRecord> = accounts.drain(..).filter(|account| account.id != record.id).collect();
	accounts.push(record.clone());
	let credentials = Arc::new(OAuthCredentials::new(transport, secrets, record.secret_account(), stored));
	Ok(Finished { signed_in: SignedIn { record, credentials, session_url }, replaced })
}

/// Deletes what this Mac holds of an account that is no longer listed: its sign-in (revoked on the server first,
/// best effort, when the Keychain still holds it) and its folder. Both are tried whatever the other did; the first
/// failure comes back.
pub fn forget(
	transport: Arc<dyn Transport>,
	secrets: Arc<dyn SecretStore>,
	record: &AccountRecord,
) -> Result<(), SignOutError> {
	if let Ok(Some(signed_in)) = resume(transport, secrets.clone(), record) {
		signed_in.credentials.revoke();
	}
	wipe(&*secrets, record)
}

/// The tokens and the folder, each tried.
/// How long sign-out waits for the account's Drive downloads to stop (one read of a stalled connection ends within
/// a minute; a running one stops at its next write).
const DOWNLOADS_STOP: std::time::Duration = std::time::Duration::from_secs(15);

fn wipe(secrets: &dyn SecretStore, record: &AccountRecord) -> Result<(), SignOutError> {
	let keychain = secrets.delete(&record.secret_account()).map(|_| ()).map_err(SignOutError::Keychain);
	// The account's folder, then its caches (Drive's downloads), which live in the caches folder instead.
	let remove = |folder: PathBuf| match std::fs::remove_dir_all(folder) {
		Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(SignOutError::Files(error.to_string())),
		_ => Ok(()),
	};
	let files = remove(record.directory());
	let caches = crate::paths::account_cache(&record.id).map_or(Ok(()), |cache| {
		// Drive's downloads write there off the UI thread: stopped and waited for first, and kept out until the
		// folder is gone.
		let stopped = crate::drive::download::stop_downloads(&cache, DOWNLOADS_STOP);
		let removed = if stopped {
			remove(cache.clone())
		} else {
			Err(SignOutError::Files("a Drive download did not stop; try signing out again".into()))
		};
		crate::drive::download::reopen_downloads(&cache);
		removed
	});
	keychain.and(files).and(caches)
}

/// The listed account's credentials from the Keychain; None when it holds none (signed out meanwhile).
pub fn resume(
	transport: Arc<dyn Transport>,
	secrets: Arc<dyn SecretStore>,
	record: &AccountRecord,
) -> Result<Option<SignedIn>, AuthError> {
	Ok(OAuthCredentials::load(transport, secrets, record.secret_account())?.map(|credentials| SignedIn {
		record: record.clone(),
		credentials: Arc::new(credentials),
		session_url: format!("{}/jmap/session", record.server),
	}))
}

/// Why signing out did not finish. Each step can be run again: [`sign_out`] skips nothing and repeats nothing harmful.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SignOutError {
	/// `accounts.json` could not be written: the account is still listed.
	List(String),
	/// The Keychain kept the tokens (the account is no longer listed).
	Keychain(String),
	/// The account's folder (cache and outbox) could not be deleted.
	Files(String),
}

impl std::fmt::Display for SignOutError {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		match self {
			SignOutError::List(detail) => write!(f, "the account list could not be saved: {detail}"),
			SignOutError::Keychain(detail) => write!(f, "the Keychain kept the sign-in: {detail}"),
			SignOutError::Files(detail) => write!(f, "the account's mail on this Mac could not be deleted: {detail}"),
		}
	}
}

impl std::error::Error for SignOutError {}

/// Signs an account out, in an order that never leaves a listed account without its tokens: revoke on the server
/// (best effort), take it off the list and save the list with `save`, then forget the tokens and delete its local
/// data (cache and outbox), both tried even when the other fails. A list that cannot be saved stops it first; run it
/// again to finish.
pub fn sign_out(
	signed_in: Option<&SignedIn>,
	secrets: &dyn SecretStore,
	accounts: &mut Vec<AccountRecord>,
	record: &AccountRecord,
	save: &dyn Fn(&[AccountRecord]) -> std::io::Result<()>,
) -> Result<(), SignOutError> {
	if let Some(signed_in) = signed_in {
		signed_in.credentials.revoke();
	}
	accounts.retain(|account| account.id != record.id);
	save(accounts).map_err(|error| SignOutError::List(error.to_string()))?;
	wipe(secrets, record)
}

#[cfg(test)]
mod tests {
	use serde_json::json;

	use super::*;
	use crate::account::MemorySecrets;
	use crate::http::Method;
	use crate::http::fake::json as answer;
	use crate::oauth::tests::{ORIGIN, form, kite_server};

	fn server() -> Arc<crate::http::fake::FakeTransport> {
		let server = Arc::new(kite_server());
		server.on(Method::Post, &format!("{ORIGIN}/api/oauth/token"), |request| {
			assert_eq!(form(request)["code"], "the-code");
			Ok(answer(
				200,
				json!({ "access_token": "kite_at_1", "refresh_token": "kite_rt_1", "expires_in": 3600,
					"scope": "mail:read mail:organize", "token_type": "Bearer" }),
			))
		});
		server.on(Method::Get, &format!("{ORIGIN}/jmap/session"), |request| {
			assert!(request.headers.contains(&("Authorization".into(), "Bearer kite_at_1".into())));
			Ok(answer(
				200,
				json!({
					"capabilities": { crate::jmap::CORE: {}, crate::jmap::MAIL: {} },
					"accounts": { "u1": { "name": "ada@kite.example", "isReadOnly": false } },
					"primaryAccounts": { crate::jmap::MAIL: "u1" },
					"username": "ada@kite.example",
					"apiUrl": format!("{ORIGIN}/jmap/api"),
					"downloadUrl": format!("{ORIGIN}/jmap/download/{{accountId}}/{{blobId}}/{{name}}?type={{type}}"),
					"state": "s",
				}),
			))
		});
		server.on(Method::Post, &format!("{ORIGIN}/api/oauth/revoke"), |request| {
			assert_eq!(form(request)["token"], "kite_rt_1");
			Ok(answer(200, json!({})))
		});
		server
	}

	#[test]
	fn a_sign_in_lists_the_account_and_keeps_its_tokens() {
		let server = server();
		let secrets: Arc<dyn SecretStore> = Arc::new(MemorySecrets::default());
		let pending = begin(&*server, "kite.example").unwrap();
		assert!(pending.url().starts_with("https://kite.example/oauth/authorize?"));
		let callback = format!(
			"net.midego.kite:/oauth?code=the-code&state={}&iss={}",
			pending.request.state,
			url::form_urlencoded::byte_serialize(ORIGIN.as_bytes()).collect::<String>()
		);
		let mut accounts = Vec::new();
		let signed_in =
			finish(server.clone(), secrets.clone(), &mut accounts, &pending, &callback, 1_000).unwrap().signed_in;
		assert_eq!(signed_in.record.username, "ada@kite.example");
		assert_eq!(signed_in.record.server, ORIGIN);
		assert_eq!(signed_in.session_url, "https://kite.example/jmap/session");
		assert_eq!(accounts, vec![signed_in.record.clone()]);
		assert!(secrets.get("ada@kite.example@https://kite.example").unwrap().is_some());
		assert_eq!(signed_in.credentials.scopes(), vec!["mail:read", "mail:organize"]);

		// The next launch finds it again.
		let resumed = resume(server.clone(), secrets.clone(), &accounts[0]).unwrap().unwrap();
		assert_eq!(resumed.session_url, signed_in.session_url);

		// A callback for another attempt is refused.
		let stale = callback.replace(&pending.request.state, "other");
		assert!(matches!(
			finish(server.clone(), secrets.clone(), &mut accounts, &pending, &stale, 1_000),
			Err(SignInError::Mismatch(_))
		));

		sign_out(Some(&signed_in), &*secrets, &mut accounts, &signed_in.record, &|_| Ok(())).unwrap();
		assert!(accounts.is_empty());
		assert!(secrets.get("ada@kite.example@https://kite.example").unwrap().is_none());
		assert_eq!(server.requests_to(&format!("{ORIGIN}/api/oauth/revoke")).len(), 1);
	}

	#[test]
	fn an_email_address_signs_in_at_its_domain() {
		let server = server();
		let pending = begin(&*server, "ada@kite.example").unwrap();
		assert!(pending.url().starts_with("https://kite.example/oauth/authorize?"));
		// Neither nowhere.example nor mail.nowhere.example answers as Kite: the domain's own answer is said.
		assert!(begin(&*server, "ada@nowhere.example").is_err());
		let asked = server.requests_to("https://mail.nowhere.example").len();
		assert!(asked > 0, "mail.<domain> was tried too");
	}

	#[test]
	fn a_new_sign_in_replaces_the_list_and_a_failed_sign_out_can_be_finished() {
		let server = server();
		let secrets: Arc<dyn SecretStore> = Arc::new(MemorySecrets::default());
		let pending = begin(&*server, "kite.example").unwrap();
		let callback = format!(
			"net.midego.kite:/oauth?code=the-code&state={}&iss=https%3A%2F%2Fkite.example",
			pending.request.state
		);
		let older = AccountRecord::new("https://old.example", "bo@old.example", 1);
		secrets.set(&older.secret_account(), b"old tokens").unwrap();
		let mut accounts = vec![older.clone()];
		let Finished { signed_in, replaced } =
			finish(server.clone(), secrets.clone(), &mut accounts, &pending, &callback, 1_000).unwrap();
		assert_eq!(accounts, vec![signed_in.record.clone()], "one account");
		assert_eq!(replaced, vec![older.clone()]);
		forget(server.clone(), secrets.clone(), &older).unwrap();
		assert!(secrets.get(&older.secret_account()).unwrap().is_none(), "the replaced account's sign-in is gone");
		let mut accounts = vec![signed_in.record.clone(), older.clone()];

		// The list cannot be written: nothing else happens, and the reason comes back.
		let refused = sign_out(Some(&signed_in), &*secrets, &mut accounts.clone(), &signed_in.record, &|_| {
			Err(std::io::Error::other("disk full"))
		});
		assert!(matches!(refused, Err(SignOutError::List(_))));
		assert!(secrets.get(&signed_in.record.secret_account()).unwrap().is_some(), "still signed in");

		let saved = std::sync::Mutex::new(Vec::new());
		sign_out(Some(&signed_in), &*secrets, &mut accounts, &signed_in.record, &|list| {
			*saved.lock().unwrap() = list.to_vec();
			Ok(())
		})
		.unwrap();
		assert_eq!(*saved.lock().unwrap(), vec![older]);
		assert!(secrets.get(&signed_in.record.secret_account()).unwrap().is_none());
	}

	#[test]
	fn a_sign_in_without_reading_is_refused() {
		let server = server();
		server.on(Method::Post, &format!("{ORIGIN}/api/oauth/token"), |_| {
			Ok(answer(
				200,
				json!({ "access_token": "kite_at_1", "refresh_token": "kite_rt_1", "expires_in": 3600, "scope": "mail:send" }),
			))
		});
		let pending = begin(&*server, "https://kite.example").unwrap();
		let callback = format!(
			"net.midego.kite:/oauth?code=the-code&state={}&iss=https%3A%2F%2Fkite.example",
			pending.request.state
		);
		let result = finish(server, Arc::new(MemorySecrets::default()), &mut Vec::new(), &pending, &callback, 0);
		assert!(matches!(result, Err(SignInError::Refused(_))));
	}
}
