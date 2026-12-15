//! Signing in and out of a Kite (PLAN.md, section 2.1), as two halves around the web sign-in sheet:
//!
//! 1. [`begin`]: the address the person typed → the server's OAuth metadata, a registered public client and the
//!    authorization URL (with PKCE and the app resource) the sheet opens.
//! 2. [`finish`]: the URL Kite redirected to → the code exchanged for tokens, the JMAP session read for the person's
//!    address, the tokens kept in the Keychain and the account listed in `accounts.json`.
//!
//! [`sign_out`] revokes the sign-in on the server (best effort), forgets the tokens and removes the account and its
//! local data. Both halves block on the network: the app runs them off the UI thread.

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

/// Discovers the server behind `address` and registers the app with it.
pub fn begin(transport: &dyn Transport, address: &str) -> Result<PendingSignIn, SignInError> {
	let origin = oauth::normalize_server(address)?;
	let info = oauth::discover(transport, &origin)?;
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

/// Completes a sign-in from the sheet's callback URL. Adding an account that is already listed replaces its tokens.
pub fn finish(
	transport: Arc<dyn Transport>,
	secrets: Arc<dyn SecretStore>,
	accounts: &mut Vec<AccountRecord>,
	pending: &PendingSignIn,
	callback: &str,
	now: i64,
) -> Result<SignedIn, SignInError> {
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
	accounts.retain(|account| account.id != record.id);
	accounts.push(record.clone());
	let credentials = Arc::new(OAuthCredentials::new(transport, secrets, record.secret_account(), stored));
	Ok(SignedIn { record, credentials, session_url })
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

/// Signs an account out: revokes and forgets its tokens, removes it from the list and deletes its local data
/// (cache and outbox). Revoking is best effort; the rest happens whatever the server says.
pub fn sign_out(
	signed_in: Option<&SignedIn>,
	secrets: &dyn SecretStore,
	accounts: &mut Vec<AccountRecord>,
	record: &AccountRecord,
) -> Result<(), AuthError> {
	match signed_in {
		Some(signed_in) => signed_in.credentials.sign_out()?,
		None => {
			secrets.delete(&record.secret_account()).map_err(AuthError::Keychain)?;
		}
	}
	accounts.retain(|account| account.id != record.id);
	let _ = std::fs::remove_dir_all(record.directory());
	Ok(())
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
		let signed_in = finish(server.clone(), secrets.clone(), &mut accounts, &pending, &callback, 1_000).unwrap();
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

		sign_out(Some(&signed_in), &*secrets, &mut accounts, &signed_in.record).unwrap();
		assert!(accounts.is_empty());
		assert!(secrets.get("ada@kite.example@https://kite.example").unwrap().is_none());
		assert_eq!(server.requests_to(&format!("{ORIGIN}/api/oauth/revoke")).len(), 1);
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
