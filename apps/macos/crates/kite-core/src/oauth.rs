//! Signing in to a Kite server (PLAN.md, section 2.5; the server side is `docs/app-sign-in.md`): OAuth 2.1 for a
//! native app (RFC 8252) with PKCE, against Kite's app resource `<origin>/app`. Everything here is protocol and pure
//! enough to test on Linux; the browser sheet (`ASWebAuthenticationSession`) is in `kite-mac` and the app joins the
//! two.
//!
//! The steps: [`normalize_server`] turns what the person typed into an origin, [`discover`] reads the server's
//! metadata and checks its capabilities (never a version number: a deploy can run ahead of its database updates),
//! [`register_client`] registers the app as a public client with its private-use redirect, [`AuthorizationRequest`]
//! builds the URL the sheet opens and checks the answer it comes back with, and [`exchange_code`] turns the code into
//! tokens. [`refresh_tokens`] and [`revoke_token`] keep and end a sign-in.

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::http::{HttpError, Request, Response, Transport};

/// The app's private-use redirect (RFC 8252 §7.1): the bundle id as scheme, so `ASWebAuthenticationSession` hands the
/// answer back to this app with `callbackURLScheme` `net.midego.kite`.
pub const REDIRECT_URI: &str = "net.midego.kite:/oauth";
pub const CALLBACK_SCHEME: &str = "net.midego.kite";
/// The name the consent screen shows (Kite marks it unverified: the app picks its own name).
pub const CLIENT_NAME: &str = "Kite for Mac";
/// The app scopes the app asks for: reading always, organizing for marking as read (and the triage of phase 3),
/// sending for the composer of phase 4 (and the Agenda's invitations), reading and writing the Agenda (B8, A2), and
/// reading Drive (B8; writing it is D2's). The person can untick all but the first on the consent screen. A server
/// that does not offer a scope is not asked for it.
pub const APP_SCOPES: [&str; 7] =
	["mail:read", "mail:organize", "mail:send", "calendar:read", "calendar:write", "drive:read", "drive:write"];
/// The scope an Agenda write needs; without it the Agenda reads only.
pub const CALENDAR_WRITE_SCOPE: &str = "calendar:write";
/// The scope invitations need (the server sends them as mail).
pub const SEND_SCOPE: &str = "mail:send";
pub const READ_SCOPE: &str = "mail:read";
pub const ORGANIZE_SCOPE: &str = "mail:organize";

/// Why signing in did not work, in terms the sign-in screen can say plainly.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum SignInError {
	/// What was typed is not a server address.
	Address(String),
	/// No answer from the server.
	Unreachable(HttpError),
	/// It answered, but not as Kite does.
	NotKite(String),
	/// It is Kite, but too old for apps to sign in (no app resource yet).
	NeedsUpdate,
	/// The person chose Deny.
	Denied,
	/// The browser sheet was closed.
	Cancelled,
	/// The answer that came back does not belong to the request we made (`state` or `iss` differ).
	Mismatch(String),
	/// The server refused a step (`error` and `error_description`).
	Refused(String),
}

impl std::fmt::Display for SignInError {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		match self {
			SignInError::Address(detail) => write!(f, "That is not a server address ({detail})."),
			SignInError::Unreachable(error) => write!(f, "Kite could not reach the server: {error}."),
			SignInError::NotKite(detail) => write!(f, "That server does not answer as Kite does ({detail})."),
			SignInError::NeedsUpdate => {
				write!(f, "This Kite needs to be updated first: it does not let apps sign in yet.")
			}
			SignInError::Denied => write!(f, "Signing in was not allowed."),
			SignInError::Cancelled => write!(f, "Signing in was cancelled."),
			SignInError::Mismatch(detail) => write!(f, "The answer from the browser did not match ({detail})."),
			SignInError::Refused(detail) => write!(f, "The server refused: {detail}"),
		}
	}
}

impl std::error::Error for SignInError {}

fn is_loopback(host: &str) -> bool {
	matches!(host, "localhost" | "127.0.0.1" | "[::1]" | "::1")
}

/// Where to look for the Kite behind what the person typed, in order. A server address gives its origin
/// ([`normalize_server`]). An email address (`ada@example.com`) gives its domain and then `mail.<domain>`, the two
/// places a Kite for that domain usually answers; the sign-in itself then says who the person is.
pub fn server_candidates(input: &str) -> Result<Vec<String>, SignInError> {
	let trimmed = input.trim();
	if !trimmed.contains("://")
		&& !trimmed.contains('/')
		&& let Some((local, domain)) = trimmed.rsplit_once('@')
	{
		if local.is_empty() || domain.is_empty() || domain.contains(':') {
			return Err(SignInError::Address("that is not an email address".into()));
		}
		let domain = normalize_server(domain)?;
		let host = domain.trim_start_matches("https://");
		let mut candidates = vec![domain.clone()];
		if !host.starts_with("mail.") {
			candidates.push(format!("https://mail.{host}"));
		}
		return Ok(candidates);
	}
	Ok(vec![normalize_server(trimmed)?])
}

/// The origin of the server the person typed: `kite.example.com`, `https://kite.example.com/inbox` and
/// `KITE.example.com/` all become `https://kite.example.com`. Plain http is only for a server on this Mac (loopback),
/// as the server itself allows only https or loopback redirects.
pub fn normalize_server(input: &str) -> Result<String, SignInError> {
	let trimmed = input.trim();
	if trimmed.is_empty() {
		return Err(SignInError::Address("nothing was typed".into()));
	}
	let with_scheme = if trimmed.contains("://") { trimmed.to_string() } else { format!("https://{trimmed}") };
	let url = url::Url::parse(&with_scheme).map_err(|error| SignInError::Address(error.to_string()))?;
	let host = url.host_str().ok_or_else(|| SignInError::Address("no host".into()))?;
	if !url.username().is_empty() || url.password().is_some() {
		return Err(SignInError::Address("a user name does not belong in the address".into()));
	}
	match url.scheme() {
		"https" => {}
		"http" if is_loopback(host) => {}
		"http" => return Err(SignInError::Address("Kite is reached over https".into())),
		other => return Err(SignInError::Address(format!("{other} is not a web address"))),
	}
	Ok(url.origin().ascii_serialization())
}

/// What the app learns from the server before it signs in.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServerInfo {
	/// The authorization server's issuer: Kite's origin (its `APP_URL` when set). Every URL below starts with it.
	pub issuer: String,
	pub authorization_endpoint: String,
	pub token_endpoint: String,
	pub registration_endpoint: String,
	pub revocation_endpoint: Option<String>,
	/// `<issuer>/app`, what every token of the app is bound to.
	pub resource: String,
	/// The app scopes the server offers.
	pub scopes: Vec<String>,
}

impl ServerInfo {
	/// The JMAP session document (RFC 8620 §2.2).
	pub fn session_url(&self) -> String {
		format!("{}/jmap/session", self.issuer)
	}
}

fn string_field(document: &Value, name: &str) -> Option<String> {
	document.get(name).and_then(Value::as_str).map(String::from)
}

fn require(document: &Value, name: &str) -> Result<String, SignInError> {
	string_field(document, name).ok_or_else(|| SignInError::NotKite(format!("its metadata has no {name}")))
}

fn get_json(transport: &dyn Transport, url: &str) -> Result<(u16, Option<Value>), SignInError> {
	let response =
		transport.send(Request::get(url).header("Accept", "application/json")).map_err(SignInError::Unreachable)?;
	Ok((response.status, response.json().ok()))
}

/// Reads the app resource's metadata (RFC 9728) and the authorization server's (RFC 8414), and checks that this
/// Kite lets apps sign in: an app resource with reading among its scopes, PKCE with S256, a registration endpoint.
pub fn discover(transport: &dyn Transport, origin: &str) -> Result<ServerInfo, SignInError> {
	let (status, resource) = get_json(transport, &format!("{origin}/.well-known/oauth-protected-resource/app"))?;
	let resource = match (status, resource) {
		(200, Some(document)) => document,
		// A Kite from before apps could sign in answers 404 here, but has the MCP resource.
		(404, _) => {
			let (mcp, _) = get_json(transport, &format!("{origin}/.well-known/oauth-protected-resource/mcp"))?;
			return Err(if mcp == 200 {
				SignInError::NeedsUpdate
			} else {
				SignInError::NotKite(format!("HTTP {status}"))
			});
		}
		(status, _) => return Err(SignInError::NotKite(format!("HTTP {status}"))),
	};
	let scopes: Vec<String> = resource
		.get("scopes_supported")
		.and_then(Value::as_array)
		.map(|list| list.iter().filter_map(Value::as_str).map(String::from).collect())
		.unwrap_or_default();
	if !scopes.iter().any(|scope| scope == READ_SCOPE) {
		return Err(SignInError::NeedsUpdate);
	}
	let resource_url = require(&resource, "resource")?;
	let issuer = resource
		.get("authorization_servers")
		.and_then(Value::as_array)
		.and_then(|list| list.first())
		.and_then(Value::as_str)
		.map(|issuer| issuer.trim_end_matches('/').to_string())
		.ok_or_else(|| SignInError::NotKite("no authorization server".into()))?;
	// The issuer must be an origin we would have accepted typed, and the resource its `/app`.
	let normalized = normalize_server(&issuer).map_err(|_| SignInError::NotKite("its issuer is not https".into()))?;
	if normalized != issuer || resource_url.trim_end_matches('/') != format!("{issuer}/app") {
		return Err(SignInError::NotKite("its app resource does not belong to its issuer".into()));
	}

	let (status, metadata) = get_json(transport, &format!("{issuer}/.well-known/oauth-authorization-server"))?;
	let metadata = match (status, metadata) {
		(200, Some(document)) => document,
		(status, _) => return Err(SignInError::NotKite(format!("authorization server metadata: HTTP {status}"))),
	};
	if string_field(&metadata, "issuer").as_deref().map(|value| value.trim_end_matches('/')) != Some(issuer.as_str()) {
		return Err(SignInError::NotKite("its metadata names another issuer".into()));
	}
	let s256 = metadata
		.get("code_challenge_methods_supported")
		.and_then(Value::as_array)
		.is_some_and(|methods| methods.iter().any(|method| method == "S256"));
	if !s256 {
		return Err(SignInError::NotKite("no PKCE with S256".into()));
	}
	let info = ServerInfo {
		authorization_endpoint: require(&metadata, "authorization_endpoint")?,
		token_endpoint: require(&metadata, "token_endpoint")?,
		registration_endpoint: string_field(&metadata, "registration_endpoint").ok_or(SignInError::NeedsUpdate)?,
		revocation_endpoint: string_field(&metadata, "revocation_endpoint"),
		resource: format!("{issuer}/app"),
		issuer,
		scopes,
	};
	// The token goes to every one of these (revocation included): all must be the issuer's own.
	let endpoints = [&info.authorization_endpoint, &info.token_endpoint, &info.registration_endpoint];
	for endpoint in endpoints.into_iter().chain(info.revocation_endpoint.as_ref()) {
		if !endpoint.starts_with(&format!("{}/", info.issuer)) {
			return Err(SignInError::NotKite("an endpoint is on another origin".into()));
		}
	}
	Ok(info)
}

/// The error of an OAuth endpoint's answer (`error`, `error_description`), or the status.
fn oauth_error(response: &Response) -> String {
	match response.json() {
		Ok(body) => {
			let code = body.get("error").and_then(Value::as_str).unwrap_or("error");
			match body.get("error_description").and_then(Value::as_str) {
				Some(description) => format!("{description} ({code})"),
				None => code.to_string(),
			}
		}
		Err(_) => format!("HTTP {}", response.status),
	}
}

/// Registers the app as a public client (RFC 7591) and returns its `client_id`. There is no secret.
pub fn register_client(transport: &dyn Transport, info: &ServerInfo) -> Result<String, SignInError> {
	let body = json!({
		"client_name": CLIENT_NAME,
		"redirect_uris": [REDIRECT_URI],
		"token_endpoint_auth_method": "none",
		"grant_types": ["authorization_code", "refresh_token"],
		"response_types": ["code"],
	});
	let response =
		transport.send(Request::post_json(&info.registration_endpoint, &body)).map_err(SignInError::Unreachable)?;
	if !response.is_success() {
		return Err(SignInError::Refused(oauth_error(&response)));
	}
	let document = response.json().map_err(|error| SignInError::NotKite(error.to_string()))?;
	string_field(&document, "client_id").ok_or_else(|| SignInError::NotKite("the registration has no client_id".into()))
}

/// `n` random bytes from the system, as base64url without padding.
fn random_token(bytes: usize) -> String {
	let mut buffer = vec![0u8; bytes];
	getrandom::fill(&mut buffer).expect("the system's random number generator");
	URL_SAFE_NO_PAD.encode(buffer)
}

/// The PKCE pair (RFC 7636): a 43-character verifier and its S256 challenge.
#[derive(Clone)]
pub struct Pkce {
	pub verifier: String,
	pub challenge: String,
}

impl Pkce {
	pub fn new() -> Pkce {
		Pkce::from_verifier(random_token(32))
	}

	pub fn from_verifier(verifier: String) -> Pkce {
		let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
		Pkce { verifier, challenge }
	}
}

impl std::fmt::Debug for Pkce {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		f.debug_struct("Pkce").field("verifier", &"…").field("challenge", &self.challenge).finish()
	}
}

impl Default for Pkce {
	fn default() -> Self {
		Pkce::new()
	}
}

/// One sign-in attempt: the URL the browser sheet opens, and what its answer must carry. Its `Debug` leaves the
/// state and the verifier out (logs must never hold what finishes a sign-in).
#[derive(Clone)]
pub struct AuthorizationRequest {
	pub url: String,
	pub state: String,
	pub pkce: Pkce,
	pub client_id: String,
}

impl std::fmt::Debug for AuthorizationRequest {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		f.debug_struct("AuthorizationRequest")
			.field("client_id", &self.client_id)
			.field("state", &"…")
			.field("pkce", &self.pkce)
			.finish_non_exhaustive()
	}
}

impl AuthorizationRequest {
	pub fn new(info: &ServerInfo, client_id: &str) -> AuthorizationRequest {
		AuthorizationRequest::with(info, client_id, random_token(24), Pkce::new())
	}

	pub fn with(info: &ServerInfo, client_id: &str, state: String, pkce: Pkce) -> AuthorizationRequest {
		let scopes: Vec<&str> =
			APP_SCOPES.iter().copied().filter(|scope| info.scopes.iter().any(|s| s == scope)).collect();
		let mut url = url::Url::parse(&info.authorization_endpoint).expect("checked by discover");
		url.query_pairs_mut()
			.append_pair("response_type", "code")
			.append_pair("client_id", client_id)
			.append_pair("redirect_uri", REDIRECT_URI)
			.append_pair("code_challenge", &pkce.challenge)
			.append_pair("code_challenge_method", "S256")
			.append_pair("state", &state)
			.append_pair("scope", &scopes.join(" "))
			.append_pair("resource", &info.resource);
		AuthorizationRequest { url: url.into(), state, pkce, client_id: client_id.into() }
	}

	/// The code from the URL the browser came back with (`net.midego.kite:/oauth?code=…&state=…&iss=…`), once it is
	/// exactly our redirect, its `state` is ours and its `iss` (RFC 9207, which Kite always sends) is the server we
	/// asked.
	pub fn code_from_callback(&self, callback: &str, info: &ServerInfo) -> Result<String, SignInError> {
		let url = url::Url::parse(callback).map_err(|error| SignInError::Mismatch(error.to_string()))?;
		let ours = url::Url::parse(REDIRECT_URI).expect("a valid redirect");
		if url.scheme() != ours.scheme()
			|| url.host().is_some()
			|| url.path() != ours.path()
			|| url.fragment().is_some()
		{
			return Err(SignInError::Mismatch("another redirect".into()));
		}
		let mut state = None;
		let mut code = None;
		let mut issuer = None;
		let mut error = None;
		let mut description = None;
		for (name, value) in url.query_pairs() {
			match name.as_ref() {
				"state" => state = Some(value.into_owned()),
				"code" => code = Some(value.into_owned()),
				"iss" => issuer = Some(value.into_owned()),
				"error" => error = Some(value.into_owned()),
				"error_description" => description = Some(value.into_owned()),
				_ => {}
			}
		}
		if state.as_deref() != Some(self.state.as_str()) {
			return Err(SignInError::Mismatch("state".into()));
		}
		if issuer.as_deref().map(|issuer| issuer.trim_end_matches('/')) != Some(info.issuer.as_str()) {
			return Err(SignInError::Mismatch("issuer".into()));
		}
		match (error.as_deref(), code) {
			(Some("access_denied"), _) => Err(SignInError::Denied),
			(Some(error), _) => Err(SignInError::Refused(description.unwrap_or_else(|| error.to_string()))),
			(None, Some(code)) if !code.is_empty() => Ok(code),
			(None, _) => Err(SignInError::Mismatch("no code".into())),
		}
	}
}

/// An app sign-in's tokens (RFC 6749 §5.1). Its `Debug` leaves both tokens out.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Tokens {
	pub access_token: String,
	pub refresh_token: String,
	/// Unix seconds when the access token stops working.
	pub expires_at: i64,
	pub scopes: Vec<String>,
}

impl std::fmt::Debug for Tokens {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		f.debug_struct("Tokens")
			.field("access_token", &"…")
			.field("refresh_token", &"…")
			.field("expires_at", &self.expires_at)
			.field("scopes", &self.scopes)
			.finish()
	}
}

impl Tokens {
	pub fn has_scope(&self, scope: &str) -> bool {
		self.scopes.iter().any(|held| held == scope)
	}

	/// Whether the access token should be renewed before use: a minute before it expires.
	pub fn access_expired(&self, now: i64) -> bool {
		now >= self.expires_at - 60
	}
}

fn tokens_from(response: &Response, now: i64) -> Result<Tokens, String> {
	let body = response.json().map_err(|error| error.to_string())?;
	let access_token = string_field(&body, "access_token").ok_or("no access_token")?;
	let refresh_token = string_field(&body, "refresh_token").ok_or("no refresh_token")?;
	let expires_in = body.get("expires_in").and_then(Value::as_i64).unwrap_or(3600);
	let scopes = string_field(&body, "scope")
		.unwrap_or_default()
		.split(' ')
		.filter(|s| !s.is_empty())
		.map(String::from)
		.collect();
	Ok(Tokens { access_token, refresh_token, expires_at: now + expires_in, scopes })
}

/// Exchanges the code for tokens (the authorization-code grant with the PKCE verifier and the app resource).
pub fn exchange_code(
	transport: &dyn Transport,
	info: &ServerInfo,
	request: &AuthorizationRequest,
	code: &str,
	now: i64,
) -> Result<Tokens, SignInError> {
	let form = Request::post_form(
		&info.token_endpoint,
		&[
			("grant_type", "authorization_code"),
			("code", code),
			("client_id", &request.client_id),
			("redirect_uri", REDIRECT_URI),
			("code_verifier", &request.pkce.verifier),
			("resource", &info.resource),
		],
	);
	let response = transport.send(form).map_err(SignInError::Unreachable)?;
	if !response.is_success() {
		return Err(SignInError::Refused(oauth_error(&response)));
	}
	tokens_from(&response, now).map_err(SignInError::NotKite)
}

/// Why a refresh did not give new tokens.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RefreshError {
	/// The sign-in is over (revoked in Settings, expired after 30 days unused, a password change): sign in again.
	SignedOut(String),
	/// No answer, or a temporary refusal: try again later with the same refresh token.
	Unavailable(String),
}

/// A new token pair for a refresh token (RFC 6749 §6). The old pair is retired by the server, so the caller must
/// keep the new one before using it: presenting a replaced refresh token again revokes the whole sign-in.
pub fn refresh_tokens(
	transport: &dyn Transport,
	token_endpoint: &str,
	client_id: &str,
	resource: &str,
	refresh_token: &str,
	now: i64,
) -> Result<Tokens, RefreshError> {
	let form = Request::post_form(
		token_endpoint,
		&[
			("grant_type", "refresh_token"),
			("refresh_token", refresh_token),
			("client_id", client_id),
			("resource", resource),
		],
	);
	let response = transport.send(form).map_err(|error| RefreshError::Unavailable(error.to_string()))?;
	if response.is_success() {
		return tokens_from(&response, now).map_err(RefreshError::Unavailable);
	}
	let code = response.json().ok().and_then(|body| string_field(&body, "error")).unwrap_or_default();
	match code.as_str() {
		"invalid_grant" | "invalid_client" | "unauthorized_client" | "invalid_target" | "invalid_scope" => {
			Err(RefreshError::SignedOut(oauth_error(&response)))
		}
		_ => Err(RefreshError::Unavailable(oauth_error(&response))),
	}
}

/// Revokes a token (RFC 7009); a refresh token signs the app out entirely. Best effort: the server answers 200 for
/// tokens it does not know, and the app forgets its tokens either way.
pub fn revoke_token(transport: &dyn Transport, endpoint: &str, client_id: &str, token: &str) -> Result<(), HttpError> {
	let response = transport.send(Request::post_form(endpoint, &[("token", token), ("client_id", client_id)]))?;
	if response.is_success() { Ok(()) } else { Err(HttpError::Body(format!("HTTP {}", response.status))) }
}

#[cfg(test)]
pub mod tests {
	use super::*;
	use crate::http::Method;
	use crate::http::fake::{FakeTransport, json};

	pub const ORIGIN: &str = "https://kite.example";

	/// A Kite with the app resource, as `src/lib/mcp/oauth/utils.ts` describes it.
	pub fn kite_server() -> FakeTransport {
		let server = FakeTransport::default();
		server.on(Method::Get, &format!("{ORIGIN}/.well-known/oauth-protected-resource/app"), |_| {
			Ok(json(
				200,
				json!({
					"resource": format!("{ORIGIN}/app"),
					"authorization_servers": [ORIGIN],
					"scopes_supported": ["mail:read", "mail:organize", "mail:send", "calendar:read", "calendar:write", "drive:read", "drive:write"],
					"bearer_methods_supported": ["header"],
				}),
			))
		});
		server.on(Method::Get, &format!("{ORIGIN}/.well-known/oauth-authorization-server"), |_| {
			Ok(json(
				200,
				json!({
					"issuer": ORIGIN,
					"authorization_endpoint": format!("{ORIGIN}/oauth/authorize"),
					"token_endpoint": format!("{ORIGIN}/api/oauth/token"),
					"registration_endpoint": format!("{ORIGIN}/api/oauth/register"),
					"revocation_endpoint": format!("{ORIGIN}/api/oauth/revoke"),
					"code_challenge_methods_supported": ["S256"],
				}),
			))
		});
		server.on(Method::Post, &format!("{ORIGIN}/api/oauth/register"), |request| {
			let body: Value = serde_json::from_slice(request.body.as_deref().unwrap_or_default()).unwrap();
			assert_eq!(body["redirect_uris"], json!([REDIRECT_URI]));
			assert_eq!(body["token_endpoint_auth_method"], "none");
			Ok(json(201, json!({ "client_id": "client-1" })))
		});
		server
	}

	pub fn form(request: &Request) -> std::collections::HashMap<String, String> {
		url::form_urlencoded::parse(request.body.as_deref().unwrap_or_default()).into_owned().collect()
	}

	#[test]
	fn addresses_become_origins() {
		assert_eq!(normalize_server("kite.example.com").unwrap(), "https://kite.example.com");
		assert_eq!(normalize_server(" https://KITE.example.com/inbox?x=1 ").unwrap(), "https://kite.example.com");
		assert_eq!(normalize_server("https://kite.example.com:8443/").unwrap(), "https://kite.example.com:8443");
		assert_eq!(normalize_server("http://localhost:3000").unwrap(), "http://localhost:3000");
		assert_eq!(normalize_server("http://127.0.0.1:3000/x").unwrap(), "http://127.0.0.1:3000");
		assert!(matches!(normalize_server("http://kite.example.com"), Err(SignInError::Address(_))));
		assert!(matches!(normalize_server("ftp://kite.example.com"), Err(SignInError::Address(_))));
		assert!(matches!(normalize_server("https://me:pw@kite.example.com"), Err(SignInError::Address(_))));
		assert!(matches!(normalize_server("   "), Err(SignInError::Address(_))));
	}

	#[test]
	fn discovery_checks_capabilities_not_versions() {
		let server = kite_server();
		let info = discover(&server, ORIGIN).expect("discover");
		assert_eq!(info.issuer, ORIGIN);
		assert_eq!(info.resource, "https://kite.example/app");
		assert_eq!(info.session_url(), "https://kite.example/jmap/session");
		assert_eq!(info.revocation_endpoint.as_deref(), Some("https://kite.example/api/oauth/revoke"));

		// A Kite from before apps: the MCP resource only.
		let old = FakeTransport::default();
		old.on(Method::Get, &format!("{ORIGIN}/.well-known/oauth-protected-resource/mcp"), |_| {
			Ok(json(200, json!({})))
		});
		assert_eq!(discover(&old, ORIGIN), Err(SignInError::NeedsUpdate));
		// Something else altogether.
		assert!(matches!(discover(&FakeTransport::default(), ORIGIN), Err(SignInError::NotKite(_))));
	}

	#[test]
	fn discovery_refuses_metadata_pointing_elsewhere() {
		let server = kite_server();
		server.on(Method::Get, &format!("{ORIGIN}/.well-known/oauth-protected-resource/app"), |_| {
			Ok(json(
				200,
				json!({ "resource": "https://evil.example/app", "authorization_servers": ["https://evil.example"], "scopes_supported": ["mail:read"] }),
			))
		});
		assert!(matches!(discover(&server, ORIGIN), Err(SignInError::NotKite(_))));
	}

	#[test]
	fn the_whole_sign_in() {
		let server = kite_server();
		server.on(Method::Post, &format!("{ORIGIN}/api/oauth/token"), |request| {
			let fields = form(request);
			assert_eq!(fields["grant_type"], "authorization_code");
			assert_eq!(fields["code"], "the-code");
			assert_eq!(fields["redirect_uri"], REDIRECT_URI);
			assert_eq!(fields["resource"], "https://kite.example/app");
			assert_eq!(Pkce::from_verifier(fields["code_verifier"].clone()).challenge.len(), 43);
			Ok(json(
				200,
				json!({ "access_token": "kite_at_1", "refresh_token": "kite_rt_1", "expires_in": 3600, "scope": "mail:read mail:organize", "token_type": "Bearer" }),
			))
		});
		let info = discover(&server, ORIGIN).unwrap();
		let client_id = register_client(&server, &info).unwrap();
		assert_eq!(client_id, "client-1");
		let request = AuthorizationRequest::new(&info, &client_id);
		let url = url::Url::parse(&request.url).unwrap();
		let query: std::collections::HashMap<String, String> = url.query_pairs().into_owned().collect();
		assert_eq!(url.path(), "/oauth/authorize");
		assert_eq!(query["code_challenge_method"], "S256");
		assert_eq!(query["code_challenge"], request.pkce.challenge);
		assert_eq!(query["resource"], "https://kite.example/app");
		assert_eq!(
			query["scope"],
			"mail:read mail:organize mail:send calendar:read calendar:write drive:read drive:write"
		);
		assert_eq!(query["redirect_uri"], REDIRECT_URI);

		let callback = format!("{REDIRECT_URI}?code=the-code&state={}&iss=https%3A%2F%2Fkite.example", request.state);
		let code = request.code_from_callback(&callback, &info).unwrap();
		let tokens = exchange_code(&server, &info, &request, &code, 1_000).unwrap();
		assert_eq!(tokens.access_token, "kite_at_1");
		assert_eq!(tokens.expires_at, 4_600);
		assert!(tokens.has_scope("mail:organize") && !tokens.has_scope("mail:send"));
		assert!(!tokens.access_expired(4_500) && tokens.access_expired(4_541));
	}

	#[test]
	fn callbacks_must_be_ours() {
		let info = discover(&kite_server(), ORIGIN).unwrap();
		let request = AuthorizationRequest::with(&info, "c", "s1".into(), Pkce::from_verifier("v".repeat(43)));
		assert_eq!(
			request.code_from_callback(&format!("{REDIRECT_URI}?code=x&state=s2"), &info),
			Err(SignInError::Mismatch("state".into()))
		);
		assert_eq!(
			request
				.code_from_callback(&format!("{REDIRECT_URI}?code=x&state=s1&iss=https%3A%2F%2Fevil.example"), &info),
			Err(SignInError::Mismatch("issuer".into()))
		);
		let iss = "iss=https%3A%2F%2Fkite.example";
		assert_eq!(
			request.code_from_callback(&format!("{REDIRECT_URI}?error=access_denied&state=s1&{iss}"), &info),
			Err(SignInError::Denied)
		);
		assert_eq!(request.code_from_callback(&format!("{REDIRECT_URI}?code=x&state=s1&{iss}"), &info), Ok("x".into()));
		assert_eq!(
			request.code_from_callback(&format!("{REDIRECT_URI}?code=x&state=s1"), &info),
			Err(SignInError::Mismatch("issuer".into())),
			"no iss"
		);
		for other in [
			format!("other.app:/oauth?code=x&state=s1&{iss}"),
			format!("net.midego.kite:/oauthx?code=x&state=s1&{iss}"),
			format!("net.midego.kite:/oauth/more?code=x&state=s1&{iss}"),
			format!("net.midego.kite://evil/oauth?code=x&state=s1&{iss}"),
		] {
			assert_eq!(
				request.code_from_callback(&other, &info),
				Err(SignInError::Mismatch("another redirect".into())),
				"{other}"
			);
		}
	}

	#[test]
	fn email_addresses_point_at_their_domain() {
		assert_eq!(server_candidates("ada@example.com").unwrap(), ["https://example.com", "https://mail.example.com"]);
		assert_eq!(server_candidates(" ada@mail.example.com ").unwrap(), ["https://mail.example.com"]);
		assert_eq!(server_candidates("kite.example.com/inbox").unwrap(), ["https://kite.example.com"]);
		assert!(server_candidates("@example.com").is_err());
		assert!(server_candidates("https://me@kite.example.com").is_err(), "a URL with a user name is not an address");
	}

	#[test]
	fn debug_output_holds_no_secret() {
		let tokens = Tokens {
			access_token: "kite_at_secret".into(),
			refresh_token: "kite_rt_secret".into(),
			expires_at: 1,
			scopes: vec!["mail:read".into()],
		};
		let pkce = Pkce::from_verifier("v".repeat(43));
		let request = AuthorizationRequest {
			url: "https://kite.example/oauth/authorize".into(),
			state: "state-secret".into(),
			pkce,
			client_id: "c".into(),
		};
		let printed = format!("{tokens:?} {request:?}");
		assert!(!printed.contains("secret") && !printed.contains(&"v".repeat(43)), "{printed}");
	}

	#[test]
	fn the_pkce_challenge_is_rfc_7636s() {
		// RFC 7636, appendix B.
		let pkce = Pkce::from_verifier("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk".into());
		assert_eq!(pkce.challenge, "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
		assert_eq!(Pkce::new().verifier.len(), 43);
	}

	#[test]
	fn refresh_tells_signed_out_from_unavailable() {
		let server = FakeTransport::default();
		let url = format!("{ORIGIN}/api/oauth/token");
		server.on(Method::Post, &url, |_| {
			Ok(json(400, json!({ "error": "invalid_grant", "error_description": "revoked" })))
		});
		assert!(matches!(refresh_tokens(&server, &url, "c", "r", "rt", 0), Err(RefreshError::SignedOut(_))));
		server.on(Method::Post, &url, |_| Ok(json(429, json!({ "error": "temporarily_unavailable" }))));
		assert!(matches!(refresh_tokens(&server, &url, "c", "r", "rt", 0), Err(RefreshError::Unavailable(_))));
		server.on(Method::Post, &url, |request| {
			assert_eq!(form(request)["refresh_token"], "rt");
			Ok(json(
				200,
				json!({ "access_token": "a2", "refresh_token": "r2", "expires_in": 60, "scope": "mail:read" }),
			))
		});
		assert_eq!(refresh_tokens(&server, &url, "c", "r", "rt", 10).unwrap().refresh_token, "r2");
	}
}
