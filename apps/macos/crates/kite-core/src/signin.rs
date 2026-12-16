//! Signing in and out of a Kite (PLAN.md, section 2.1), as two halves around the web sign-in sheet:
//!
//! 1. [`begin`]: the address the person typed → the server's OAuth metadata, a registered public client and the
//!    authorization URL (with PKCE and the app resource) the sheet opens.
//! 2. [`finish`]: the URL Kite redirected to → the code exchanged for tokens, the JMAP session read for the person's
//!    address, the tokens kept in the Keychain and the account listed in `accounts.json`.
//!
//! [`sign_out`] revokes the sign-in on the server (best effort), takes the account off the list, forgets the tokens
//! and deletes its local data. Everything here blocks: the app runs it off the UI thread.
//!
//! An account's folder (or the demo's) is only ever deleted through [`remove_folder`], which keeps it when its drafts
//! still hold a send that has not settled (waiting for its undo delay or a connection, or out with no answer yet) or
//! a draft whose latest version, its attachments included, Kite does not have yet: deleting `drafts.sqlite` would
//! drop that send or that writing unasked. Sign Out asks about such sends first; every other way (a sign-in as
//! someone else replacing the account, the demo made again) keeps the folder, with the waiting sends made drafts
//! again, so they come back when that account signs in again and never leave by themselves.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::account::{AccountRecord, AuthError, Credentials, OAuthCredentials, SecretStore, StoredCredentials};
use crate::compose::store::DraftStore;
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
/// best effort, when the Keychain still holds it) and its folder, kept when its drafts hold sends ([`remove_folder`]).
/// Both are tried whatever the other did; the first failure comes back.
pub fn forget(
	transport: Arc<dyn Transport>,
	secrets: Arc<dyn SecretStore>,
	record: &AccountRecord,
) -> Result<Folder, SignOutError> {
	forget_in(transport, secrets, record, &record.directory())
}

/// [`forget`], for the folder at `directory`.
fn forget_in(
	transport: Arc<dyn Transport>,
	secrets: Arc<dyn SecretStore>,
	record: &AccountRecord,
	directory: &Path,
) -> Result<Folder, SignOutError> {
	if let Ok(Some(signed_in)) = resume(transport, secrets.clone(), record) {
		signed_in.credentials.revoke();
	}
	wipe(&*secrets, record, directory, &Drafts::keep())
}

/// What signing out does with an account's drafts.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Drafts {
	/// Kept while they hold a send not settled or a draft Kite does not have ([`remove_folder`]). The sends listed,
	/// which the person chose to discard (Discard and Sign Out), are deleted first.
	Keep(Vec<String>),
	/// Deleted whatever they hold: they could not be read, and the person chose to sign out anyway.
	DeleteAll,
}

impl Drafts {
	/// Kept as they are, none discarded.
	pub fn keep() -> Drafts {
		Drafts::Keep(Vec::new())
	}
}

/// What became of an account's folder.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Folder {
	/// Deleted (or there was none).
	Removed,
	/// Kept: its drafts held this many sends not settled or drafts not saved on Kite. The waiting sends are drafts
	/// again; one out is checked, and a draft saved, when the account signs in again.
	Kept(usize),
}

/// The drafts' file in an account's folder.
const DRAFTS_FILE: &str = "drafts.sqlite";

/// Deletes the account folder at `directory` unless its drafts hold a send that has not settled: then the folder is
/// kept and its waiting sends are made drafts again (none leaves without the person sending it again). Drafts that
/// cannot be read keep the folder too, saying why: nothing is deleted on a guess. `discarded`: the sends the person
/// chose to discard on signing out (Discard and Sign Out), deleted first when they are drafts again, so they are never
/// kept as drafts not saved.
pub fn remove_folder(directory: &Path, discarded: &[String]) -> Result<Folder, SignOutError> {
	let drafts = directory.join(DRAFTS_FILE);
	if drafts.exists() {
		let held = DraftStore::open(&drafts)
			.and_then(|store| {
				for id in store.taken_back(discarded)? {
					store.forget(&id)?;
				}
				// Counted before the waiting sends become drafts again, so none is counted twice.
				let unsaved = store.unsaved_count()?;
				let held = store.held_sends()?;
				if !held.is_empty() {
					store.drop_waiting_sends()?;
				}
				Ok(held.count() + unsaved)
			})
			.map_err(|error| {
				SignOutError::Files(format!("its drafts could not be read, so nothing was deleted: {error}"))
			})?;
		if held > 0 {
			return Ok(Folder::Kept(held));
		}
	}
	remove_folder_anyway(directory).map(|()| Folder::Removed)
}

/// Deletes the folder at `directory` whatever its drafts hold: only for a person who was told so and chose it.
pub fn remove_folder_anyway(directory: &Path) -> Result<(), SignOutError> {
	match std::fs::remove_dir_all(directory) {
		Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(SignOutError::Files(error.to_string())),
		_ => Ok(()),
	}
}

/// Empties a folder [`remove_folder`] kept but for its drafts (the demo, made again around them).
pub fn clear_but_drafts(directory: &Path) -> std::io::Result<()> {
	let Ok(entries) = std::fs::read_dir(directory) else { return Ok(()) };
	for entry in entries {
		let entry = entry?;
		let name = entry.file_name();
		if name.to_string_lossy().starts_with(DRAFTS_FILE) {
			continue;
		}
		let path = entry.path();
		if entry.file_type()?.is_dir() { std::fs::remove_dir_all(&path)? } else { std::fs::remove_file(&path)? }
	}
	Ok(())
}

/// How long sign-out waits for the account's Drive downloads to stop (one read of a stalled connection ends within
/// a minute; a running one stops at its next write).
const DOWNLOADS_STOP: std::time::Duration = std::time::Duration::from_secs(15);

/// The tokens and the folder at `directory` (kept when it holds sends, as `drafts` says), each tried.
fn wipe(
	secrets: &dyn SecretStore,
	record: &AccountRecord,
	directory: &Path,
	drafts: &Drafts,
) -> Result<Folder, SignOutError> {
	let keychain = secrets.delete(&record.secret_account()).map(|_| ()).map_err(SignOutError::Keychain);
	// The account's folder, then its caches (Drive's downloads), which live in the caches folder instead: those are
	// only copies, gone whatever the folder holds.
	let remove = |folder: PathBuf| remove_folder_anyway(&folder);
	let files = match drafts {
		Drafts::DeleteAll => remove_folder_anyway(directory).map(|()| Folder::Removed),
		Drafts::Keep(discarded) => remove_folder(directory, discarded),
	};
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
	keychain.and(caches).and(files)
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
/// again to finish. The folder is kept when its drafts hold sends ([`remove_folder`]), as `drafts` says ([`Drafts`]).
pub fn sign_out(
	signed_in: Option<&SignedIn>,
	secrets: &dyn SecretStore,
	accounts: &mut Vec<AccountRecord>,
	record: &AccountRecord,
	save: &dyn Fn(&[AccountRecord]) -> std::io::Result<()>,
	drafts: &Drafts,
) -> Result<Folder, SignOutError> {
	sign_out_in(signed_in, secrets, accounts, record, save, &record.directory(), drafts)
}

/// [`sign_out`], for the folder at `directory`.
fn sign_out_in(
	signed_in: Option<&SignedIn>,
	secrets: &dyn SecretStore,
	accounts: &mut Vec<AccountRecord>,
	record: &AccountRecord,
	save: &dyn Fn(&[AccountRecord]) -> std::io::Result<()>,
	directory: &Path,
	drafts: &Drafts,
) -> Result<Folder, SignOutError> {
	if let Some(signed_in) = signed_in {
		signed_in.credentials.revoke();
	}
	accounts.retain(|account| account.id != record.id);
	save(accounts).map_err(|error| SignOutError::List(error.to_string()))?;
	wipe(secrets, record, directory, drafts)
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

		sign_out(Some(&signed_in), &*secrets, &mut accounts, &signed_in.record, &|_| Ok(()), &Drafts::keep()).unwrap();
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
		let refused = sign_out(
			Some(&signed_in),
			&*secrets,
			&mut accounts.clone(),
			&signed_in.record,
			&|_| Err(std::io::Error::other("disk full")),
			&Drafts::keep(),
		);
		assert!(matches!(refused, Err(SignOutError::List(_))));
		assert!(secrets.get(&signed_in.record.secret_account()).unwrap().is_some(), "still signed in");

		let saved = std::sync::Mutex::new(Vec::new());
		sign_out(
			Some(&signed_in),
			&*secrets,
			&mut accounts,
			&signed_in.record,
			&|list| {
				*saved.lock().unwrap() = list.to_vec();
				Ok(())
			},
			&Drafts::keep(),
		)
		.unwrap();
		assert_eq!(*saved.lock().unwrap(), vec![older]);
		assert!(secrets.get(&signed_in.record.secret_account()).unwrap().is_none());
	}

	/// A folder whose drafts hold sends: `waiting` waiting for their undo delay, and one out with no answer yet.
	fn folder_with_sends(name: &str, waiting: usize) -> (PathBuf, Vec<String>) {
		let directory = std::env::temp_dir().join(format!("kite-signin-{name}-{}", crate::compose::new_draft_id()));
		std::fs::create_dir_all(&directory).unwrap();
		std::fs::write(directory.join("mail.sqlite"), b"cache").unwrap();
		let store = DraftStore::open(&directory.join(DRAFTS_FILE)).unwrap();
		let mut ids = Vec::new();
		for _ in 0..=waiting {
			let draft = crate::compose::Draft::new("m1", "owner@example.com", 1);
			store.insert(&draft, None).unwrap();
			assert!(store.queue_send(&draft.id, i64::MAX, &[]).unwrap());
			ids.push(draft.id);
		}
		store.set_sending(ids.last().unwrap(), crate::compose::Sending::Unknown).unwrap();
		(directory, ids)
	}

	/// The one check every deletion goes through: a folder without sends goes; one with sends stays, its waiting
	/// sends drafts again (shown, never sent by themselves) and the one out still to be checked; drafts that cannot be
	/// read keep it too.
	#[test]
	fn a_folder_holding_sends_is_kept() {
		let empty = std::env::temp_dir().join(format!("kite-signin-empty-{}", crate::compose::new_draft_id()));
		std::fs::create_dir_all(&empty).unwrap();
		DraftStore::open(&empty.join(DRAFTS_FILE)).unwrap();
		assert_eq!(remove_folder(&empty, &[]).unwrap(), Folder::Removed);
		assert!(!empty.exists());
		assert_eq!(remove_folder(&empty, &[]).unwrap(), Folder::Removed, "no folder at all");

		let (directory, ids) = folder_with_sends("kept", 2);
		assert_eq!(remove_folder(&directory, &[]).unwrap(), Folder::Kept(3));
		assert!(directory.join("mail.sqlite").exists(), "the whole folder stays");
		let store = DraftStore::open(&directory.join(DRAFTS_FILE)).unwrap();
		let draft = store.get(&ids[0]).unwrap().unwrap();
		assert_eq!((draft.sending, draft.open), (crate::compose::Sending::No, true), "a draft again");
		let held = store.held_sends().unwrap();
		assert_eq!((held.waiting.len(), held.unsettled.as_slice()), (0, &ids[2..]), "the one out is still checked");
		assert_eq!(remove_folder(&directory, &[]).unwrap(), Folder::Kept(1), "kept while it is unsettled");
		std::fs::remove_dir_all(&directory).unwrap();

		let unreadable = std::env::temp_dir().join(format!("kite-signin-bad-{}", crate::compose::new_draft_id()));
		std::fs::create_dir_all(&unreadable).unwrap();
		std::fs::write(unreadable.join(DRAFTS_FILE), b"not a database, but long enough to be read as one...").unwrap();
		assert!(matches!(remove_folder(&unreadable, &[]), Err(SignOutError::Files(_))));
		assert!(unreadable.exists(), "nothing deleted on a guess");
		std::fs::remove_dir_all(&unreadable).unwrap();
	}

	/// A draft whose latest version Kite does not have yet (a file attached here, not uploaded) keeps the folder as a
	/// send does, file and all; once saved, the folder goes.
	#[test]
	fn a_draft_not_saved_on_kite_keeps_its_folder_with_its_files() {
		let directory = std::env::temp_dir().join(format!("kite-signin-unsaved-{}", crate::compose::new_draft_id()));
		std::fs::create_dir_all(&directory).unwrap();
		let store = DraftStore::open(&directory.join(DRAFTS_FILE)).unwrap();
		let draft = crate::compose::Draft::new("m1", "owner@example.com", 1);
		store.insert(&draft, None).unwrap();
		store.saved(&draft.id, draft.revision, "e1", &[]).unwrap();
		assert_eq!(store.unsaved_count().unwrap(), 0);
		let file = crate::compose::attachments::NewAttachment::file("plan.pdf", b"%PDF".to_vec());
		assert!(matches!(
			store.add_attachments(&draft.id, &[file], 2).unwrap(),
			crate::compose::store::Added::Files(_)
		));
		assert_eq!(remove_folder(&directory, &[]).unwrap(), Folder::Kept(1));
		let store = DraftStore::open(&directory.join(DRAFTS_FILE)).unwrap();
		let files = store.attachments(&draft.id).unwrap();
		assert_eq!(store.attachment_content(&files[0].id).unwrap().as_deref(), Some(&b"%PDF"[..]), "the file is kept");
		let revision = store.get(&draft.id).unwrap().unwrap().revision;
		store.saved(&draft.id, revision, "e2", &[]).unwrap();
		drop(store);
		assert_eq!(remove_folder(&directory, &[]).unwrap(), Folder::Removed, "Kite holds it all now");
		assert!(!directory.exists());
	}

	/// Discard and Sign Out: the sends the person discarded go with the drafts, though Kite never had them, while a
	/// draft of theirs not saved yet still keeps the folder.
	#[test]
	fn discarded_sends_are_not_kept_as_unsaved_drafts() {
		let (directory, ids) = folder_with_sends("discarded", 2);
		let store = DraftStore::open(&directory.join(DRAFTS_FILE)).unwrap();
		// Written offline, never saved on Kite; on Discard the engine settled the one out, and the waiting ones were
		// taken back.
		store.forget(&ids[2]).unwrap();
		store.drop_waiting_sends().unwrap();
		unsaved(&store, &ids[..2]);
		assert_eq!(store.unsaved_count().unwrap(), 2);
		drop(store);
		assert_eq!(remove_folder(&directory, &ids).unwrap(), Folder::Removed);
		assert!(!directory.exists());

		let (directory, ids) = folder_with_sends("discarded-other", 2);
		let store = DraftStore::open(&directory.join(DRAFTS_FILE)).unwrap();
		store.forget(&ids[2]).unwrap();
		store.drop_waiting_sends().unwrap();
		unsaved(&store, &ids[..2]);
		let other = crate::compose::Draft::new("m1", "owner@example.com", 1);
		store.insert(&other, None).unwrap();
		unsaved(&store, std::slice::from_ref(&other.id));
		drop(store);
		assert_eq!(remove_folder(&directory, &ids).unwrap(), Folder::Kept(1), "the other draft is not Kite's yet");
		let store = DraftStore::open(&directory.join(DRAFTS_FILE)).unwrap();
		assert!(store.get(&ids[0]).unwrap().is_none() && store.get(&ids[1]).unwrap().is_none(), "the discarded go");
		assert!(store.get(&other.id).unwrap().is_some());
		drop(store);
		std::fs::remove_dir_all(&directory).unwrap();
	}

	/// Gives each of `ids` a version Kite does not have: a subject written here.
	fn unsaved(store: &DraftStore, ids: &[String]) {
		for id in ids {
			let since = store.get(id).unwrap().unwrap().fields();
			let fields = crate::compose::Fields { subject: "Written offline".into(), ..since.clone() };
			store.write_changes(id, &since, &fields, 2).unwrap().unwrap();
		}
	}

	/// Signing in as someone else after the sign-in ended forgets the account it replaces, but keeps its folder while
	/// its drafts hold sends: they come back when it signs in again.
	#[test]
	fn a_replaced_account_with_sends_keeps_its_folder() {
		let server = server();
		let secrets: Arc<dyn SecretStore> = Arc::new(MemorySecrets::default());
		let older = AccountRecord::new("https://old.example", "bo@old.example", 1);
		secrets.set(&older.secret_account(), b"old tokens").unwrap();
		let (directory, _) = folder_with_sends("replaced", 1);
		assert_eq!(forget_in(server, secrets.clone(), &older, &directory).unwrap(), Folder::Kept(2));
		assert!(secrets.get(&older.secret_account()).unwrap().is_none(), "its sign-in is gone all the same");
		assert!(directory.join(DRAFTS_FILE).exists());
		std::fs::remove_dir_all(&directory).unwrap();
	}

	/// Sign Out asks about held sends first; should one still be held when the folder goes, it is kept. Only the
	/// person's own choice after being told deletes it anyway.
	#[test]
	fn signing_out_keeps_a_folder_with_sends_unless_told_otherwise() {
		let secrets = MemorySecrets::default();
		let record = AccountRecord::new("https://kite.example", "ada@kite.example", 1);
		let (directory, _) = folder_with_sends("sign-out", 0);
		let mut accounts = vec![record.clone()];
		let kept = sign_out_in(None, &secrets, &mut accounts, &record, &|_| Ok(()), &directory, &Drafts::keep());
		assert_eq!(kept.unwrap(), Folder::Kept(1));
		assert!(accounts.is_empty() && directory.exists());
		let gone = sign_out_in(None, &secrets, &mut accounts, &record, &|_| Ok(()), &directory, &Drafts::DeleteAll);
		assert_eq!(gone.unwrap(), Folder::Removed);
		assert!(!directory.exists());
	}

	/// The demo is made again around the drafts a kept folder holds.
	#[test]
	fn a_kept_folder_is_cleared_but_for_its_drafts() {
		let (directory, ids) = folder_with_sends("demo", 0);
		std::fs::create_dir_all(directory.join("sub")).unwrap();
		assert_eq!(remove_folder(&directory, &[]).unwrap(), Folder::Kept(1));
		clear_but_drafts(&directory).unwrap();
		assert!(!directory.join("mail.sqlite").exists() && !directory.join("sub").exists());
		assert!(DraftStore::open(&directory.join(DRAFTS_FILE)).unwrap().get(&ids[0]).unwrap().is_some());
		std::fs::remove_dir_all(&directory).unwrap();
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
