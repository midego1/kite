//! A JMAP client (RFC 8620, RFC 8621) for Kite's `/jmap` (PLAN.md, section 2.3): the session, method calls with
//! back-references, blob downloads, and the shapes of the objects the sync engine reads. Blocking; the sync engine
//! calls it from its own thread.
//!
//! Kite's model shows through the ids (`src/lib/jmap/ids.ts`): every Kite mailbox (an address) is a top-level JMAP
//! Mailbox whose id is the Kite mailbox id; its system folders are children `<id>~inbox`, `<id>~sent`, ... and its own
//! folders `<id>~f~<folder id>`. A message is in exactly one of those children.
//!
//! Every request carries the account's access token; a `401` renews it once ([`Credentials::refresh_after_rejection`])
//! and repeats the request. Kite allows 32 calls per request and 200 objects per `get` ([`Session::max_calls`],
//! [`Session::max_objects_in_get`]).

use std::sync::Arc;

use serde_json::{Map, Value, json};

use crate::account::{AuthError, Credentials};
use crate::dates;
use crate::http::{HttpError, Method, Request, Response, Transport};

pub const CORE: &str = "urn:ietf:params:jmap:core";
pub const MAIL: &str = "urn:ietf:params:jmap:mail";
/// `Identity/*` and `EmailSubmission/*` (RFC 8621 §6, §7): named in `using` by a request that calls them.
pub const SUBMISSION: &str = "urn:ietf:params:jmap:submission";

/// What a request failed with.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum JmapError {
	/// No usable token: [`AuthError::SignedOut`] means signing in again.
	Auth(AuthError),
	/// No answer.
	Http(HttpError),
	/// An answer with an error status (after renewing the token once for a `401`).
	Status(u16, String),
	/// An answer that is not JMAP.
	Protocol(String),
	/// A 403 for a missing scope (RFC 6750 `insufficient_scope`): the scopes the server named.
	InsufficientScope(Vec<String>),
}

impl std::fmt::Display for JmapError {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		match self {
			JmapError::Auth(error) => write!(f, "{error}"),
			JmapError::Http(error) => write!(f, "{error}"),
			JmapError::Status(status, detail) => write!(f, "the server answered {status}: {detail}"),
			JmapError::Protocol(detail) => write!(f, "unexpected JMAP answer: {detail}"),
			JmapError::InsufficientScope(scopes) => write!(f, "this app may not do that (needs {})", scopes.join(" ")),
		}
	}
}

impl std::error::Error for JmapError {}

impl JmapError {
	/// Whether trying again later can help (no connection, a server hiccup), as opposed to being signed out.
	pub fn is_transient(&self) -> bool {
		match self {
			JmapError::Auth(AuthError::Unavailable(_))
			| JmapError::Http(HttpError::Network(_) | HttpError::Dropped(_) | HttpError::Timeout(_)) => true,
			JmapError::Status(status, _) => *status == 429 || *status >= 500,
			_ => false,
		}
	}
}

/// Kite's own capability for its native app (B8), whose `modules` lists the modules the token can reach.
pub const KITE_APP: &str = "urn:kite:app";

/// Listed in [`Session::capabilities`] when the server keeps a draft's `messageId`, so a save can replace its earlier
/// copies by it (`compose.draftMessageId` in `urn:kite:app`).
pub const DRAFT_MESSAGE_ID: &str = "urn:kite:app#compose.draftMessageId";

/// Listed in [`Session::capabilities`] when the server answers the reader's sender warning (`kite:authWarning` in
/// `urn:kite:app`'s `mail.emailProperties`, B5).
pub const AUTH_WARNING: &str = "urn:kite:app#mail.authWarning";

/// The Email property that says the body is the plain text of a formatted mail whose HTML Kite could not read now.
const BODY_UNAVAILABLE_PROPERTY: &str = "kite:bodyUnavailable";

/// Listed in [`Session::capabilities`] when the server answers [`BODY_UNAVAILABLE_PROPERTY`].
pub const BODY_UNAVAILABLE: &str = "urn:kite:app#mail.bodyUnavailable";

/// The session's capability names, plus `urn:kite:app#<module>` for each module Kite's app capability names,
/// [`DRAFT_MESSAGE_ID`] when its `compose` says so, and [`AUTH_WARNING`] and [`BODY_UNAVAILABLE`] when its `mail` does.
fn capabilities(document: &Value) -> Vec<String> {
	let Some(map) = document.get("capabilities").and_then(Value::as_object) else { return Vec::new() };
	let mut names: Vec<String> = map.keys().cloned().collect();
	let app = map.get(KITE_APP);
	if let Some(modules) = app.and_then(|app| app.get("modules")).and_then(Value::as_array) {
		names.extend(modules.iter().filter_map(Value::as_str).map(|module| format!("{KITE_APP}#{module}")));
	}
	if app.and_then(|app| app.pointer("/compose/draftMessageId")).and_then(Value::as_bool) == Some(true) {
		names.push(DRAFT_MESSAGE_ID.into());
	}
	let email_properties = app.and_then(|app| app.pointer("/mail/emailProperties")).and_then(Value::as_array);
	for (property, name) in
		[(crate::sender_warning::PROPERTY, AUTH_WARNING), (BODY_UNAVAILABLE_PROPERTY, BODY_UNAVAILABLE)]
	{
		if email_properties.is_some_and(|list| list.iter().any(|listed| listed == property)) {
			names.push(name.into());
		}
	}
	names
}

/// `maxSizeUpload` when the session leaves it out: Kite's own (10 MiB).
pub const DEFAULT_MAX_SIZE_UPLOAD: u64 = 10 * 1024 * 1024;

/// The JMAP session (RFC 8620 §2), cut to what the app uses.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Session {
	pub api_url: String,
	pub download_url: String,
	/// Where files go before a draft names them (`uploadUrl`); empty from a server without one.
	pub upload_url: String,
	/// The largest file one upload takes (`maxSizeUpload`).
	pub max_size_upload: u64,
	pub account_id: String,
	pub username: String,
	/// A token that may only read (`isReadOnly`).
	pub read_only: bool,
	pub max_calls: usize,
	pub max_objects_in_get: usize,
	pub max_objects_in_set: usize,
	pub state: String,
	/// The capabilities the server offers (`urn:ietf:params:jmap:mail`, Kite's `urn:kite:app`), which tell the app
	/// which domains it can sync. Each module Kite's app capability names (B8: on for the user, and a scope of the
	/// grant reads it) is listed as `urn:kite:app#<module>`, so a module asks for that one entry.
	pub capabilities: Vec<String>,
	/// What the composer follows (`urn:kite:app` → `compose`, given to a sign-in that may send): None from a Kite
	/// before it, or for a sign-in that may not send.
	pub compose: Option<ComposeFacts>,
}

/// The composer's rules, as Kite gives them to an app that may send.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ComposeFacts {
	/// The person's undo-send delay (Settings on the web): a send waits this long, and can be taken back meanwhile.
	pub undo_send_seconds: u32,
	/// Attachments a message may carry, and their bytes together.
	pub max_attachments: u32,
	pub max_attachment_bytes: u64,
	/// Kite sends to a bounced address once the send names it in `confirmedSuppressed`.
	pub confirm_suppressed: bool,
}

impl ComposeFacts {
	fn parse(document: &Value) -> Option<ComposeFacts> {
		let compose = document.pointer(&format!("/capabilities/{}/compose", KITE_APP.replace('/', "~1")))?;
		let number = |name: &str| compose.get(name).and_then(Value::as_u64);
		Some(ComposeFacts {
			// Missing or not a whole number: the app's fallback, never no delay at all. An explicit 0 is the person's.
			undo_send_seconds: number("undoSendSeconds")
				.map_or(crate::compose::DEFAULT_UNDO_SEND_SECONDS as u64, |seconds| seconds.min(30))
				as u32,
			max_attachments: number("maxAttachments").unwrap_or(10).min(100) as u32,
			max_attachment_bytes: number("maxAttachmentBytes").unwrap_or(25_000_000),
			confirm_suppressed: compose.get("confirmSuppressed").and_then(Value::as_bool) == Some(true),
		})
	}
}

impl Session {
	pub fn parse(document: &Value) -> Result<Session, JmapError> {
		let text = |name: &str| document.get(name).and_then(Value::as_str).map(String::from);
		let missing = |name: &str| JmapError::Protocol(format!("the session has no {name}"));
		let account_id = document
			.pointer(&format!("/primaryAccounts/{}", MAIL.replace('/', "~1")))
			.and_then(Value::as_str)
			.ok_or_else(|| missing("mail account"))?
			.to_string();
		let account = document.pointer(&format!("/accounts/{account_id}")).ok_or_else(|| missing("account"))?;
		let core =
			document.pointer(&format!("/capabilities/{}", CORE.replace('/', "~1"))).ok_or_else(|| missing("core"))?;
		let limit =
			|name: &str, fallback: usize| core.get(name).and_then(Value::as_u64).map_or(fallback, |n| n as usize);
		Ok(Session {
			api_url: text("apiUrl").ok_or_else(|| missing("apiUrl"))?,
			download_url: text("downloadUrl").ok_or_else(|| missing("downloadUrl"))?,
			upload_url: text("uploadUrl").unwrap_or_default(),
			max_size_upload: core.get("maxSizeUpload").and_then(Value::as_u64).unwrap_or(DEFAULT_MAX_SIZE_UPLOAD),
			username: text("username").ok_or_else(|| missing("username"))?,
			read_only: account.get("isReadOnly").and_then(Value::as_bool).unwrap_or(false),
			max_calls: limit("maxCallsInRequest", 16).clamp(1, 64),
			max_objects_in_get: limit("maxObjectsInGet", 200).clamp(1, 1000),
			max_objects_in_set: limit("maxObjectsInSet", 100).clamp(1, 1000),
			state: text("state").unwrap_or_default(),
			capabilities: capabilities(document),
			compose: ComposeFacts::parse(document),
			account_id,
		})
	}

	/// The URL of a blob, from the session's template.
	pub fn blob_url(&self, blob_id: &str, name: &str, content_type: &str) -> String {
		let encode = |value: &str| url::form_urlencoded::byte_serialize(value.as_bytes()).collect::<String>();
		self.download_url
			.replace("{accountId}", &encode(&self.account_id))
			.replace("{blobId}", &encode(blob_id))
			.replace("{name}", &encode(if name.is_empty() { "file" } else { name }))
			.replace("{type}", &encode(content_type))
	}
}

/// One method call.
#[derive(Clone, Debug, PartialEq)]
pub struct Call {
	pub name: String,
	pub args: Value,
	pub id: String,
}

impl Call {
	pub fn new(name: &str, args: Value, id: impl Into<String>) -> Call {
		Call { name: name.into(), args, id: id.into() }
	}
}

/// A back-reference to the `ids` of an earlier call's result (RFC 8620 §3.7).
pub fn result_ids(call_id: &str, method: &str) -> Value {
	json!({ "resultOf": call_id, "name": method, "path": "/ids" })
}

/// One method response. `name == "error"` for a method error, whose type is [`Answer::error_type`].
#[derive(Clone, Debug, PartialEq)]
pub struct Answer {
	pub name: String,
	pub args: Value,
	pub id: String,
}

impl Answer {
	pub fn error_type(&self) -> Option<&str> {
		if self.name == "error" { self.args.get("type").and_then(Value::as_str) } else { None }
	}

	pub fn list(&self) -> &[Value] {
		self.args.get("list").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default()
	}

	pub fn strings(&self, name: &str) -> Vec<String> {
		self.args
			.get(name)
			.and_then(Value::as_array)
			.map(|list| list.iter().filter_map(Value::as_str).map(String::from).collect())
			.unwrap_or_default()
	}

	pub fn text(&self, name: &str) -> Option<&str> {
		self.args.get(name).and_then(Value::as_str)
	}
}

pub struct JmapClient {
	transport: Arc<dyn Transport>,
	credentials: Arc<dyn Credentials>,
	/// The server's origin (`https://mail.example.com`): the session, the API and Kite's own routes are all here,
	/// and the token goes nowhere else.
	pub origin: String,
	/// Where the session document was read, to read it again for what may change while connected.
	session_url: String,
	pub session: Session,
}

/// The origin of a URL (`scheme://host[:port]`), or None when it has none.
pub fn origin_of(url: &str) -> Option<String> {
	let url = url::Url::parse(url).ok()?;
	let origin = url.origin();
	origin.is_tuple().then(|| origin.ascii_serialization())
}

/// The scopes a 403 says are missing: `WWW-Authenticate: Bearer error="insufficient_scope", scope="a b"` (RFC 6750
/// §3), else a JSON body `{ "error": "insufficient_scope", "scope": "a b" }`. None for any other 403.
pub fn insufficient_scope(response: &Response) -> Option<Vec<String>> {
	let split = |scope: &str| scope.split_whitespace().map(String::from).collect::<Vec<_>>();
	if let Some(header) = response.header("www-authenticate")
		&& header.contains("insufficient_scope")
	{
		let scope = header.split("scope=\"").nth(1).and_then(|rest| rest.split('"').next()).unwrap_or_default();
		return Some(split(scope));
	}
	let body: Value = serde_json::from_slice(&response.body).ok()?;
	(body.get("error").and_then(Value::as_str) == Some("insufficient_scope"))
		.then(|| split(body.get("scope").and_then(Value::as_str).unwrap_or_default()))
}

/// Sends a request with the current token, renewing it once when the server refuses it.
pub fn send_authorized(
	transport: &dyn Transport,
	credentials: &dyn Credentials,
	build: &dyn Fn() -> Request,
) -> Result<Response, JmapError> {
	let token = credentials.access_token().map_err(JmapError::Auth)?;
	let response = transport.send(build().bearer(&token)).map_err(JmapError::Http)?;
	if response.status != 401 {
		return Ok(response);
	}
	let token = credentials.refresh_after_rejection(&token).map_err(JmapError::Auth)?;
	let response = transport.send(build().bearer(&token)).map_err(JmapError::Http)?;
	if response.status == 401 {
		return Err(JmapError::Auth(AuthError::SignedOut("the server refused a fresh token".into())));
	}
	Ok(response)
}

impl JmapClient {
	/// Reads the session document and checks it offers mail.
	pub fn connect(
		transport: Arc<dyn Transport>,
		credentials: Arc<dyn Credentials>,
		session_url: &str,
	) -> Result<JmapClient, JmapError> {
		let response = send_authorized(&*transport, &*credentials, &|| {
			Request::get(session_url).header("Accept", "application/json")
		})?;
		if !response.is_success() {
			return Err(JmapError::Status(response.status, response.text_excerpt(200)));
		}
		let document = response.json().map_err(|error| JmapError::Protocol(error.to_string()))?;
		let session = Session::parse(&document)?;
		let origin =
			origin_of(session_url).ok_or_else(|| JmapError::Protocol("the session URL has no origin".into()))?;
		// The token goes only to the server it was issued by.
		for (name, url) in
			[("apiUrl", &session.api_url), ("downloadUrl", &session.download_url), ("uploadUrl", &session.upload_url)]
		{
			if !url.is_empty() && origin_of(url).as_deref() != Some(origin.as_str()) {
				return Err(JmapError::Protocol(format!("the session's {name} is on another server")));
			}
		}
		Ok(JmapClient { transport, credentials, origin, session_url: session_url.to_string(), session })
	}

	/// A client for a session already known (tests, or a session read earlier).
	pub fn with_session(
		transport: Arc<dyn Transport>,
		credentials: Arc<dyn Credentials>,
		session: Session,
	) -> JmapClient {
		let origin = origin_of(&session.api_url).unwrap_or_default();
		let session_url = format!("{origin}/jmap/session");
		JmapClient { transport, credentials, origin, session_url, session }
	}

	/// What the composer follows now: the session document read again, because the undo-send delay is the person's
	/// own setting, which can change on the web while this client stays connected. None for a sign-in Kite gives none.
	pub fn compose_facts(&self) -> Result<Option<ComposeFacts>, JmapError> {
		let response = send_authorized(&*self.transport, &*self.credentials, &|| {
			Request::get(self.session_url.clone()).header("Accept", "application/json")
		})?;
		if !response.is_success() {
			return Err(JmapError::Status(response.status, response.text_excerpt(200)));
		}
		let document = response.json().map_err(|error| JmapError::Protocol(error.to_string()))?;
		Ok(ComposeFacts::parse(&document))
	}

	/// Calls one of Kite's own routes beside JMAP (`/api/calendar/events`) with the account's token: what a module's
	/// sync reads and writes with. A 403 for a missing scope comes back as [`JmapError::InsufficientScope`], any
	/// other error status as [`JmapError::Status`] (a 404 included, which the engine answers by reading the session
	/// again).
	pub fn api(&self, method: Method, path: &str, body: Option<&Value>) -> Result<Response, JmapError> {
		if !path.starts_with('/') || path.starts_with("//") {
			return Err(JmapError::Protocol(format!("not a path of this server: {path}")));
		}
		let url = format!("{}{path}", self.origin);
		let response =
			send_authorized(&*self.transport, &*self.credentials, &|| Request::json(method, url.clone(), body))?;
		if response.status == 403
			&& let Some(scopes) = insufficient_scope(&response)
		{
			return Err(JmapError::InsufficientScope(scopes));
		}
		if !response.is_success() {
			return Err(JmapError::Status(response.status, response.text_excerpt(300)));
		}
		Ok(response)
	}

	/// A `GET` of one of Kite's own routes that revalidates what the app holds: with `etag`, it asks with
	/// `If-None-Match`, and a 304 is an answer like a 2xx (its status says which). Errors as [`JmapClient::api`].
	pub fn revalidate(&self, path: &str, etag: Option<&str>) -> Result<Response, JmapError> {
		if !path.starts_with('/') || path.starts_with("//") {
			return Err(JmapError::Protocol(format!("not a path of this server: {path}")));
		}
		let url = format!("{}{path}", self.origin);
		let response = send_authorized(&*self.transport, &*self.credentials, &|| {
			let request = Request::json(Method::Get, url.clone(), None);
			match etag {
				Some(etag) => request.header("If-None-Match", etag),
				None => request,
			}
		})?;
		if response.status == 403
			&& let Some(scopes) = insufficient_scope(&response)
		{
			return Err(JmapError::InsufficientScope(scopes));
		}
		if !response.is_success() && response.status != 304 {
			return Err(JmapError::Status(response.status, response.text_excerpt(300)));
		}
		Ok(response)
	}

	/// [`JmapClient::api`] for a write whose refusals carry a code to act on (`ID_TAKEN`, `EVENT_NOT_FOUND`): a 4xx
	/// answer comes back whole, as the response, instead of an error. A missing scope, a 5xx or a 429 is still an
	/// error, as there.
	pub fn api_answer(&self, method: Method, path: &str, body: Option<&Value>) -> Result<Response, JmapError> {
		if !path.starts_with('/') || path.starts_with("//") {
			return Err(JmapError::Protocol(format!("not a path of this server: {path}")));
		}
		let url = format!("{}{path}", self.origin);
		let response =
			send_authorized(&*self.transport, &*self.credentials, &|| Request::json(method, url.clone(), body))?;
		if response.status == 403
			&& let Some(scopes) = insufficient_scope(&response)
		{
			return Err(JmapError::InsufficientScope(scopes));
		}
		if response.status == 429 || response.status >= 500 || response.status == 401 {
			return Err(JmapError::Status(response.status, response.text_excerpt(300)));
		}
		Ok(response)
	}

	/// The transport, for a request the client does not make itself (a Drive download, which streams).
	pub fn transport(&self) -> &Arc<dyn Transport> {
		&self.transport
	}

	pub fn credentials(&self) -> &Arc<dyn Credentials> {
		&self.credentials
	}

	/// Sends method calls in one request (at most [`Session::max_calls`]) and returns the answers in order.
	pub fn call(&self, calls: Vec<Call>) -> Result<Vec<Answer>, JmapError> {
		self.call_using(&[CORE, MAIL], calls)
	}

	/// [`JmapClient::call`] with the capabilities the request names (`using`): a request that names Kite's
	/// [`KITE_APP`] gets its properties, and with them Screener mail in its mail methods, so only a request that
	/// needs them names it.
	pub fn call_using(&self, using: &[&str], calls: Vec<Call>) -> Result<Vec<Answer>, JmapError> {
		if calls.is_empty() {
			return Ok(Vec::new());
		}
		debug_assert!(calls.len() <= self.session.max_calls, "{} calls in one request", calls.len());
		let account = Value::String(self.session.account_id.clone());
		let method_calls: Vec<Value> = calls
			.into_iter()
			.map(|call| {
				let mut args = match call.args {
					Value::Object(map) => map,
					_ => Map::new(),
				};
				args.entry("accountId").or_insert_with(|| account.clone());
				json!([call.name, Value::Object(args), call.id])
			})
			.collect();
		let submits = method_calls.iter().any(|call| {
			call[0].as_str().is_some_and(|name| name.starts_with("Identity/") || name.starts_with("EmailSubmission/"))
		});
		let mut using = using.to_vec();
		if submits && !using.contains(&SUBMISSION) {
			using.push(SUBMISSION);
		}
		let body = json!({ "using": using, "methodCalls": method_calls });
		let response = send_authorized(&*self.transport, &*self.credentials, &|| {
			Request::post_json(&self.session.api_url, &body)
		})?;
		if !response.is_success() {
			return Err(JmapError::Status(response.status, response.text_excerpt(300)));
		}
		let document = response.json().map_err(|error| JmapError::Protocol(error.to_string()))?;
		let answers = document
			.get("methodResponses")
			.and_then(Value::as_array)
			.ok_or_else(|| JmapError::Protocol("no methodResponses".into()))?;
		answers
			.iter()
			.map(|answer| match answer.as_array().map(Vec::as_slice) {
				Some([Value::String(name), args, Value::String(id)]) => {
					Ok(Answer { name: name.clone(), args: args.clone(), id: id.clone() })
				}
				_ => Err(JmapError::Protocol("a malformed method response".into())),
			})
			.collect()
	}

	/// Uploads a file (RFC 8620 §6.1): its blob id, which a draft's `attachments` then names.
	pub fn upload(&self, content_type: &str, bytes: Vec<u8>) -> Result<String, JmapError> {
		if self.session.upload_url.is_empty() {
			return Err(JmapError::Protocol("the server takes no uploads".into()));
		}
		let encode = |value: &str| url::form_urlencoded::byte_serialize(value.as_bytes()).collect::<String>();
		let url = self.session.upload_url.replace("{accountId}", &encode(&self.session.account_id));
		if origin_of(&url).as_deref() != Some(self.origin.as_str()) {
			return Err(JmapError::Protocol("an upload to another server".into()));
		}
		let content_type = if content_type.is_empty() { "application/octet-stream" } else { content_type };
		// Through the transport's uploads (as Drive's parts go): a file takes as long as the link needs, and only a
		// connection that stops taking bytes ends it, where an ordinary request's minute would cut off a large file on
		// a slow link every time.
		let length = bytes.len() as u64;
		let response = self.authorized(&|| Request::post(&url, content_type, Vec::new()), &mut |request| {
			self.transport.upload(request, &mut bytes.as_slice(), length)
		})?;
		if !response.is_success() {
			return Err(JmapError::Status(response.status, response.text_excerpt(200)));
		}
		let document = response.json().map_err(|error| JmapError::Protocol(error.to_string()))?;
		document
			.get("blobId")
			.and_then(Value::as_str)
			.map(String::from)
			.ok_or_else(|| JmapError::Protocol("the upload has no blobId".into()))
	}

	/// Sends a request built by `build` through `run` with the current token, renewing it once when the server
	/// refuses it ([`send_authorized`] for the transport's other ways of sending).
	fn authorized(
		&self,
		build: &dyn Fn() -> Request,
		run: &mut dyn FnMut(Request) -> Result<Response, HttpError>,
	) -> Result<Response, JmapError> {
		let token = self.credentials.access_token().map_err(JmapError::Auth)?;
		let response = run(build().bearer(&token)).map_err(JmapError::Http)?;
		if response.status != 401 {
			return Ok(response);
		}
		let token = self.credentials.refresh_after_rejection(&token).map_err(JmapError::Auth)?;
		let response = run(build().bearer(&token)).map_err(JmapError::Http)?;
		if response.status == 401 {
			return Err(JmapError::Auth(AuthError::SignedOut("the server refused a fresh token".into())));
		}
		Ok(response)
	}

	/// Downloads a blob of at most `ceiling` bytes into memory, through the transport's downloads: as long as the
	/// link needs, but never more than `ceiling` bytes read (whatever the answer says its length is, and after any
	/// decompression), so a blob larger than asked for ends the download instead of filling the memory: None.
	pub fn download(
		&self,
		blob_id: &str,
		name: &str,
		content_type: &str,
		ceiling: u64,
	) -> Result<Option<Vec<u8>>, JmapError> {
		let url = self.session.blob_url(blob_id, name, content_type);
		if origin_of(&url).as_deref() != Some(self.origin.as_str()) {
			return Err(JmapError::Protocol("a download from another server".into()));
		}
		let mut sink = CappedSink { bytes: Vec::new(), ceiling, over: false };
		let answer = self.authorized(&|| Request::get(&url), &mut |request| {
			sink.bytes.clear();
			self.transport.download(request, &mut sink)
		});
		if sink.over {
			return Ok(None);
		}
		let response = answer?;
		if !response.is_success() {
			return Err(JmapError::Status(response.status, response.text_excerpt(200)));
		}
		Ok(Some(sink.bytes))
	}

	/// GETs a URL of the same server with the account's token: bytes and content type.
	pub fn get_bytes(&self, url: &str) -> Result<(Vec<u8>, String), JmapError> {
		if origin_of(url).as_deref() != Some(self.origin.as_str()) {
			return Err(JmapError::Protocol("a download from another server".into()));
		}
		let response = send_authorized(&*self.transport, &*self.credentials, &|| Request::get(url))?;
		if !response.is_success() {
			return Err(JmapError::Status(response.status, response.text_excerpt(200)));
		}
		let content_type = response.header("content-type").unwrap_or("application/octet-stream").to_string();
		Ok((response.body, content_type))
	}
}

/// A download kept in memory, refused past its ceiling.
struct CappedSink {
	bytes: Vec<u8>,
	ceiling: u64,
	/// The ceiling was passed.
	over: bool,
}

impl std::io::Write for CappedSink {
	fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
		if (self.bytes.len() + buf.len()) as u64 > self.ceiling {
			self.over = true;
			return Err(std::io::Error::other(format!("larger than {} bytes", self.ceiling)));
		}
		self.bytes.extend_from_slice(buf);
		Ok(buf.len())
	}

	fn flush(&mut self) -> std::io::Result<()> {
		Ok(())
	}
}

impl crate::http::DownloadSink for CappedSink {
	fn begin(&mut self, _: &Response) -> std::io::Result<()> {
		Ok(())
	}
}

/// A JMAP Mailbox as Kite shows them: a Kite mailbox (no parent), or one of its system folders or own folders.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct JmapMailbox {
	pub id: String,
	pub name: String,
	pub parent_id: Option<String>,
	pub role: Option<String>,
	pub sort_order: i64,
	pub total_emails: i64,
	pub unread_emails: i64,
	/// `myRights.maySetSeen`: false in a mailbox shared read-only, where marking read is not offered.
	pub may_set_seen: bool,
}

pub const MAILBOX_PROPERTIES: [&str; 8] =
	["id", "name", "parentId", "role", "sortOrder", "totalEmails", "unreadEmails", "myRights"];

impl JmapMailbox {
	pub fn parse(value: &Value) -> Option<JmapMailbox> {
		let text = |name: &str| value.get(name).and_then(Value::as_str).map(String::from);
		let number = |name: &str| value.get(name).and_then(Value::as_i64).unwrap_or(0);
		Some(JmapMailbox {
			id: text("id")?,
			name: text("name").unwrap_or_default(),
			parent_id: text("parentId"),
			role: text("role"),
			sort_order: number("sortOrder"),
			total_emails: number("totalEmails"),
			unread_emails: number("unreadEmails"),
			may_set_seen: value.pointer("/myRights/maySetSeen").and_then(Value::as_bool).unwrap_or(true),
		})
	}
}

/// The list's fields of an Email: what a row and the conversation it belongs to need.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EmailSummary {
	pub id: String,
	pub thread_id: String,
	/// The one JMAP Mailbox it is in (Kite puts a message in exactly one).
	pub mailbox_id: Option<String>,
	pub seen: bool,
	pub flagged: bool,
	pub from_name: String,
	pub from_addr: String,
	/// The recipients as `Name <address>, ...`.
	pub to: String,
	/// The first recipient's name, else address: what a Sent row shows.
	pub to_first: String,
	pub subject: String,
	pub received_at: i64,
	pub preview: String,
	pub has_attachment: bool,
	/// The message's size in bytes, which body requests are batched by.
	pub size: i64,
}

pub const SUMMARY_PROPERTIES: [&str; 11] = [
	"id",
	"threadId",
	"mailboxIds",
	"keywords",
	"from",
	"to",
	"subject",
	"receivedAt",
	"preview",
	"hasAttachment",
	"size",
];

/// What a check of messages already here asks for: where each is and its flags, nothing else.
pub const FLAG_PROPERTIES: [&str; 3] = ["id", "mailboxIds", "keywords"];

/// Where a message is and its flags (`Email/get` with [`FLAG_PROPERTIES`]).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EmailFlags {
	pub id: String,
	pub mailbox_id: Option<String>,
	pub seen: bool,
	pub flagged: bool,
}

impl EmailFlags {
	pub fn parse(value: &Value) -> Option<EmailFlags> {
		let keyword =
			|name: &str| value.pointer(&format!("/keywords/{name}")).and_then(Value::as_bool).unwrap_or(false);
		Some(EmailFlags {
			id: value.get("id").and_then(Value::as_str)?.to_string(),
			mailbox_id: one_mailbox(value),
			seen: keyword("$seen"),
			flagged: keyword("$flagged"),
		})
	}
}

/// The one JMAP Mailbox an Email is in (Kite puts a message in exactly one).
fn one_mailbox(value: &Value) -> Option<String> {
	value
		.get("mailboxIds")
		.and_then(Value::as_object)
		.and_then(|ids| ids.iter().find(|(_, on)| on.as_bool() == Some(true)).map(|(id, _)| id.clone()))
}

fn addresses(value: Option<&Value>) -> Vec<(String, String)> {
	value
		.and_then(Value::as_array)
		.map(|list| {
			list.iter()
				.map(|entry| {
					let name = entry.get("name").and_then(Value::as_str).unwrap_or_default().trim().to_string();
					let email = entry.get("email").and_then(Value::as_str).unwrap_or_default().trim().to_string();
					(name, email)
				})
				.collect()
		})
		.unwrap_or_default()
}

fn display_addresses(list: &[(String, String)]) -> String {
	list.iter()
		.map(|(name, email)| if name.is_empty() { email.clone() } else { format!("{name} <{email}>") })
		.collect::<Vec<_>>()
		.join(", ")
}

impl EmailSummary {
	pub fn parse(value: &Value) -> Option<EmailSummary> {
		let text = |name: &str| value.get(name).and_then(Value::as_str).unwrap_or_default().to_string();
		let id = value.get("id").and_then(Value::as_str)?.to_string();
		let keyword =
			|name: &str| value.pointer(&format!("/keywords/{name}")).and_then(Value::as_bool).unwrap_or(false);
		let mailbox_id = one_mailbox(value);
		let from = addresses(value.get("from"));
		let to = addresses(value.get("to"));
		let (from_name, from_addr) = from.first().cloned().unwrap_or_default();
		let to_first = to
			.first()
			.map(|(name, email)| if name.is_empty() { email.clone() } else { name.clone() })
			.unwrap_or_default();
		Some(EmailSummary {
			thread_id: value.get("threadId").and_then(Value::as_str).map(String::from).unwrap_or_else(|| id.clone()),
			mailbox_id,
			seen: keyword("$seen"),
			flagged: keyword("$flagged"),
			from_name,
			from_addr,
			to: display_addresses(&to),
			to_first,
			subject: text("subject"),
			received_at: value.get("receivedAt").and_then(Value::as_str).and_then(dates::parse_rfc3339).unwrap_or(0),
			preview: text("preview"),
			has_attachment: value.get("hasAttachment").and_then(Value::as_bool).unwrap_or(false),
			size: value.get("size").and_then(Value::as_i64).unwrap_or(0),
			id,
		})
	}
}

/// An attachment's metadata (the bytes stay on the server until asked for).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AttachmentInfo {
	pub blob_id: String,
	pub name: String,
	pub content_type: String,
	pub size: i64,
	/// The Content-ID without angle brackets, for `cid:` images in the HTML.
	pub cid: Option<String>,
	pub inline: bool,
}

/// An Email's content: the text part, the HTML part (as Kite stores it, sanitized) and the attachments.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EmailBody {
	pub id: String,
	pub text: Option<String>,
	pub html: Option<String>,
	pub attachments: Vec<AttachmentInfo>,
	/// The sender warning, as the cache keeps it ([`crate::sender_warning::SenderWarning::stored`]): None for a clean
	/// message, and from a Kite that does not answer it.
	pub auth_warning: Option<String>,
	/// The text stands in for HTML Kite could not read now; asking again later may bring the whole mail.
	pub text_stands_in: bool,
}

pub const BODY_PROPERTIES: [&str; 5] = ["id", "bodyValues", "textBody", "htmlBody", "attachments"];

impl EmailBody {
	pub fn parse(value: &Value) -> Option<EmailBody> {
		let id = value.get("id").and_then(Value::as_str)?.to_string();
		// A value cut at `maxBodyValueBytes` (`isTruncated`) says so at its end, so the reader never passes a part
		// of a message off as the whole.
		let part_value = |list: &str, wanted: &str| -> Option<String> {
			let parts = value.get(list)?.as_array()?;
			let part = parts.iter().find(|part| part.get("type").and_then(Value::as_str) == Some(wanted))?;
			let part_id = part.get("partId")?.as_str()?;
			let body = value.pointer(&format!("/bodyValues/{part_id}"))?;
			let mut text = body.get("value")?.as_str()?.to_string();
			if body.get("isTruncated").and_then(Value::as_bool) == Some(true) {
				text.push_str(if wanted == "text/html" { TRUNCATED_HTML } else { TRUNCATED_TEXT });
			}
			Some(text)
		};
		let attachments = value
			.get("attachments")
			.and_then(Value::as_array)
			.map(|list| {
				list.iter()
					.filter_map(|part| {
						Some(AttachmentInfo {
							blob_id: part.get("blobId")?.as_str()?.to_string(),
							name: part.get("name").and_then(Value::as_str).unwrap_or_default().to_string(),
							content_type: part
								.get("type")
								.and_then(Value::as_str)
								.unwrap_or("application/octet-stream")
								.to_string(),
							size: part.get("size").and_then(Value::as_i64).unwrap_or(0),
							cid: part
								.get("cid")
								.and_then(Value::as_str)
								.map(|cid| cid.trim_matches(['<', '>']).to_string()),
							inline: part.get("disposition").and_then(Value::as_str) == Some("inline"),
						})
					})
					.collect()
			})
			.unwrap_or_default();
		Some(EmailBody {
			text: part_value("textBody", "text/plain"),
			html: part_value("htmlBody", "text/html"),
			attachments,
			auth_warning: auth_warning_of(value),
			text_stands_in: value.get(BODY_UNAVAILABLE_PROPERTY).and_then(Value::as_bool) == Some(true),
			id,
		})
	}
}

const TRUNCATED_TEXT: &str =
	"\n\n[This message is longer than Kite for Mac shows. Open it in Kite in your browser to read the rest.]";
const TRUNCATED_HTML: &str =
	"<p><em>This message is longer than Kite for Mac shows. Open it in Kite in your browser to read the rest.</em></p>";

/// An Email's `kite:authWarning` as the cache keeps it: None when it says nothing (or was not asked for).
pub fn auth_warning_of(email: &Value) -> Option<String> {
	use crate::sender_warning::{PROPERTY, SenderWarning};
	SenderWarning::parse(email.get(PROPERTY)?).map(|warning| warning.stored())
}

/// `Email/get` arguments for bodies: both parts' values, each at most 2 MB (a longer one is cut, which the reader
/// says), with `auth_warning` the sender warning and with `stand_in` whether the text stands in for HTML (both only in a
/// request that names [`KITE_APP`]).
pub fn body_get_args(ids: Value, auth_warning: bool, stand_in: bool) -> Value {
	let mut properties: Vec<&str> = BODY_PROPERTIES.to_vec();
	if auth_warning {
		properties.push(crate::sender_warning::PROPERTY);
	}
	if stand_in {
		properties.push(BODY_UNAVAILABLE_PROPERTY);
	}
	json!({
		"ids": ids,
		"properties": properties,
		"fetchTextBodyValues": true,
		"fetchHTMLBodyValues": true,
		"maxBodyValueBytes": 2_000_000,
	})
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::account::StaticCredentials;
	use crate::http::fake::{FakeTransport, json as answer};

	pub fn session_document() -> Value {
		json!({
			"capabilities": { CORE: { "maxCallsInRequest": 32, "maxObjectsInGet": 200 }, MAIL: {} },
			"accounts": { "u1": { "name": "ada@kite.example", "isPersonal": true, "isReadOnly": false } },
			"primaryAccounts": { MAIL: "u1" },
			"username": "ada@kite.example",
			"apiUrl": "https://kite.example/jmap/api",
			"downloadUrl": "https://kite.example/jmap/download/{accountId}/{blobId}/{name}?type={type}",
			"uploadUrl": "https://kite.example/jmap/upload/{accountId}",
			"state": "s1",
		})
	}

	#[test]
	fn the_app_capability_lists_its_modules() {
		let mut document = session_document();
		document["capabilities"][KITE_APP] = json!({ "modules": ["calendar", 7] });
		let session = Session::parse(&document).unwrap();
		assert!(session.capabilities.contains(&KITE_APP.to_string()));
		assert!(session.capabilities.contains(&format!("{KITE_APP}#calendar")));
		assert_eq!(session.capabilities.iter().filter(|name| name.contains('#')).count(), 1);
		assert!(!session.capabilities.contains(&DRAFT_MESSAGE_ID.to_string()));
		document["capabilities"][KITE_APP]["compose"] = json!({ "draftMessageId": true, "undoSendSeconds": 10 });
		let session = Session::parse(&document).unwrap();
		assert!(
			session.capabilities.contains(&DRAFT_MESSAGE_ID.to_string()),
			"a server that keeps a draft's Message-ID"
		);
		assert!(!session.capabilities.contains(&AUTH_WARNING.to_string()));
		document["capabilities"][KITE_APP]["mail"] = json!({ "emailProperties": ["kite:snoozedUntil"] });
		assert!(!Session::parse(&document).unwrap().capabilities.contains(&AUTH_WARNING.to_string()));
		document["capabilities"][KITE_APP]["mail"] = json!({ "emailProperties": ["kite:authWarning"] });
		let session = Session::parse(&document).unwrap();
		assert!(session.capabilities.contains(&AUTH_WARNING.to_string()), "a server that judges senders");
		assert!(!session.capabilities.contains(&BODY_UNAVAILABLE.to_string()));
		document["capabilities"][KITE_APP]["mail"] = json!({ "emailProperties": ["kite:bodyUnavailable"] });
		let session = Session::parse(&document).unwrap();
		assert!(session.capabilities.contains(&BODY_UNAVAILABLE.to_string()), "a server that marks a stand-in text");
	}

	#[test]
	fn a_missing_undo_delay_is_the_default_and_an_explicit_zero_is_kept() {
		let undo = |compose: Value| {
			let mut document = session_document();
			document["capabilities"][KITE_APP] = json!({ "modules": [], "compose": compose });
			Session::parse(&document).unwrap().compose.unwrap().undo_send_seconds
		};
		let default = crate::compose::DEFAULT_UNDO_SEND_SECONDS as u32;
		assert_eq!(undo(json!({})), default);
		assert_eq!(undo(json!({ "undoSendSeconds": "ten" })), default);
		assert_eq!(undo(json!({ "undoSendSeconds": -1 })), default);
		assert_eq!(undo(json!({ "undoSendSeconds": 0 })), 0);
		assert_eq!(undo(json!({ "undoSendSeconds": 300 })), 30);
	}

	#[test]
	fn the_session_and_a_call_with_a_back_reference() {
		let server = Arc::new(FakeTransport::default());
		server.on(Method::Get, "https://kite.example/jmap/session", |request| {
			assert!(request.headers.contains(&("Authorization".into(), "Bearer at".into())));
			Ok(answer(200, session_document()))
		});
		server.on(Method::Post, "https://kite.example/jmap/api", |request| {
			let body: Value = serde_json::from_slice(request.body.as_deref().unwrap()).unwrap();
			assert_eq!(body["methodCalls"][0][1]["accountId"], "u1");
			assert_eq!(body["methodCalls"][1][1]["#ids"]["resultOf"], "q");
			Ok(answer(
				200,
				json!({ "methodResponses": [
					["Email/query", { "ids": ["e1"] }, "q"],
					["error", { "type": "cannotCalculateChanges" }, "c"],
				]}),
			))
		});
		let client = JmapClient::connect(
			server.clone(),
			Arc::new(StaticCredentials("at".into())),
			"https://kite.example/jmap/session",
		)
		.unwrap();
		assert_eq!(client.session.account_id, "u1");
		assert_eq!(client.session.max_calls, 32);
		assert!(!client.session.read_only);
		assert_eq!(
			client.session.blob_url("att~x y", "a b.pdf", "application/pdf"),
			"https://kite.example/jmap/download/u1/att%7Ex+y/a+b.pdf?type=application%2Fpdf"
		);
		let answers = client
			.call(vec![
				Call::new("Email/query", json!({}), "q"),
				Call::new("Email/get", json!({ "#ids": result_ids("q", "Email/query") }), "g"),
			])
			.unwrap();
		assert_eq!(answers[0].strings("ids"), vec!["e1"]);
		assert_eq!(answers[1].error_type(), Some("cannotCalculateChanges"));
	}

	/// A file goes to the session's upload URL with its own type, and the blob id comes back; the session's limit is
	/// read, and an upload URL on another server is refused like the other URLs.
	#[test]
	fn a_file_is_uploaded_to_the_sessions_server() {
		let server = Arc::new(FakeTransport::default());
		let mut document = session_document();
		document["capabilities"][CORE]["maxSizeUpload"] = json!(5_000);
		let session = Session::parse(&document).unwrap();
		assert_eq!(session.max_size_upload, 5_000);
		assert_eq!(Session::parse(&session_document()).unwrap().max_size_upload, DEFAULT_MAX_SIZE_UPLOAD);
		server.on(Method::Post, "https://kite.example/jmap/upload/u1", |request| {
			assert!(request.headers.contains(&("Content-Type".into(), "application/pdf".into())));
			assert_eq!(request.body.as_deref(), Some(&b"%PDF"[..]));
			Ok(answer(200, json!({ "accountId": "u1", "blobId": "up~upl_1", "type": "application/pdf", "size": 4 })))
		});
		let client = JmapClient::with_session(server.clone(), Arc::new(StaticCredentials("at".into())), session);
		assert_eq!(client.upload("application/pdf", b"%PDF".to_vec()).unwrap(), "up~upl_1");

		let mut elsewhere = session_document();
		elsewhere["uploadUrl"] = json!("https://files.example/upload/{accountId}");
		server.on(Method::Get, "https://kite.example/jmap/session", move |_| Ok(answer(200, elsewhere.clone())));
		let refused = JmapClient::connect(
			server.clone(),
			Arc::new(StaticCredentials("at".into())),
			"https://kite.example/jmap/session",
		);
		assert!(matches!(refused, Err(JmapError::Protocol(message)) if message.contains("uploadUrl")));
	}

	/// A file goes up through the transport's uploads and comes down through its downloads, never as one ordinary
	/// request (whose minute would cut a large file off on a slow link), with the token renewed as for any request;
	/// a download stops at its ceiling.
	#[test]
	fn files_go_through_the_transports_streams() {
		struct Streams {
			calls: std::sync::Mutex<Vec<&'static str>>,
		}
		impl Transport for Streams {
			fn send(&self, _: Request) -> Result<Response, HttpError> {
				panic!("a file never goes as an ordinary request");
			}
			fn upload(
				&self,
				request: Request,
				body: &mut dyn std::io::Read,
				length: u64,
			) -> Result<Response, HttpError> {
				self.calls.lock().unwrap().push("upload");
				let mut bytes = Vec::new();
				body.read_to_end(&mut bytes).unwrap();
				assert_eq!((bytes.as_slice(), length), (&b"%PDF"[..], 4));
				let fresh = request.headers.contains(&("Authorization".into(), "Bearer t1".into()));
				let body = json!({ "blobId": "up~upl_1" }).to_string().into_bytes();
				Ok(Response { status: if fresh { 201 } else { 401 }, headers: Vec::new(), body })
			}
			fn download(&self, _: Request, sink: &mut dyn crate::http::DownloadSink) -> Result<Response, HttpError> {
				self.calls.lock().unwrap().push("download");
				let head = Response { status: 200, headers: Vec::new(), body: Vec::new() };
				sink.begin(&head).unwrap();
				for _ in 0..3 {
					sink.write_all(&[7; 100]).map_err(|error| HttpError::Body(error.to_string()))?;
				}
				Ok(head)
			}
		}
		struct Renewing(std::sync::Mutex<u32>);
		impl Credentials for Renewing {
			fn access_token(&self) -> Result<String, AuthError> {
				Ok(format!("t{}", self.0.lock().unwrap()))
			}
			fn refresh_after_rejection(&self, _: &str) -> Result<String, AuthError> {
				*self.0.lock().unwrap() += 1;
				self.access_token()
			}
			fn scopes(&self) -> Vec<String> {
				Vec::new()
			}
		}
		let streams = Arc::new(Streams { calls: std::sync::Mutex::new(Vec::new()) });
		let session = Session::parse(&session_document()).unwrap();
		let client = JmapClient::with_session(streams.clone(), Arc::new(Renewing(std::sync::Mutex::new(0))), session);
		assert_eq!(client.upload("application/pdf", b"%PDF".to_vec()).unwrap(), "up~upl_1");
		assert_eq!(client.download("b1", "a.bin", "application/octet-stream", 300).unwrap(), Some(vec![7; 300]));
		assert_eq!(client.download("b1", "a.bin", "application/octet-stream", 299).unwrap(), None);
		assert_eq!(*streams.calls.lock().unwrap(), ["upload", "upload", "download", "download"]);
	}

	#[test]
	fn a_refused_token_is_renewed_once() {
		struct Renewing(std::sync::Mutex<u32>);
		impl Credentials for Renewing {
			fn access_token(&self) -> Result<String, AuthError> {
				Ok(format!("t{}", self.0.lock().unwrap()))
			}
			fn refresh_after_rejection(&self, _: &str) -> Result<String, AuthError> {
				*self.0.lock().unwrap() += 1;
				self.access_token()
			}
			fn scopes(&self) -> Vec<String> {
				Vec::new()
			}
		}
		let server = FakeTransport::default();
		server.on(Method::Get, "https://kite.example/x", |request| {
			let ok = request.headers.contains(&("Authorization".into(), "Bearer t1".into()));
			Ok(Response { status: if ok { 200 } else { 401 }, headers: Vec::new(), body: b"ok".to_vec() })
		});
		let credentials = Renewing(std::sync::Mutex::new(0));
		let response = send_authorized(&server, &credentials, &|| Request::get("https://kite.example/x")).unwrap();
		assert_eq!(response.status, 200);
		assert_eq!(server.requests.lock().unwrap().len(), 2);
	}

	#[test]
	fn objects_parse() {
		let email = EmailSummary::parse(&json!({
			"id": "e1", "threadId": "t1", "mailboxIds": { "m1~inbox": true },
			"keywords": { "$seen": true }, "from": [{ "name": "Ada", "email": "ada@example.net" }],
			"to": [{ "name": null, "email": "me@kite.example" }, { "name": "Bo", "email": "bo@example.net" }],
			"subject": "Hello", "receivedAt": "1970-01-01T00:01:40Z", "preview": "Hi", "hasAttachment": true,
		}))
		.unwrap();
		assert_eq!(email.mailbox_id.as_deref(), Some("m1~inbox"));
		assert!(email.seen && !email.flagged && email.has_attachment);
		assert_eq!(email.received_at, 100);
		assert_eq!(email.to, "me@kite.example, Bo <bo@example.net>");
		assert_eq!(email.to_first, "me@kite.example");
		assert_eq!((email.from_name.as_str(), email.from_addr.as_str()), ("Ada", "ada@example.net"));

		// Kite's body structure: text part "1", HTML part "2"; htmlBody falls back to the text part without HTML.
		let body = EmailBody::parse(&json!({
			"id": "e1",
			"textBody": [{ "partId": "1", "type": "text/plain" }],
			"htmlBody": [{ "partId": "2", "type": "text/html" }],
			"bodyValues": { "1": { "value": "plain" }, "2": { "value": "<p>rich</p>" } },
			"attachments": [{ "blobId": "att~a1", "name": "logo.png", "type": "image/png", "size": 10, "cid": "logo@x", "disposition": "inline" }],
		}))
		.unwrap();
		assert_eq!(body.text.as_deref(), Some("plain"));
		assert_eq!(body.html.as_deref(), Some("<p>rich</p>"));
		assert_eq!(body.attachments[0].cid.as_deref(), Some("logo@x"));
		assert!(body.attachments[0].inline);
		let plain_only = EmailBody::parse(&json!({
			"id": "e2",
			"textBody": [{ "partId": "1", "type": "text/plain" }],
			"htmlBody": [{ "partId": "1", "type": "text/plain" }],
			"bodyValues": { "1": { "value": "only text" } },
		}))
		.unwrap();
		assert_eq!(plain_only.html, None);

		let mailbox = JmapMailbox::parse(
			&json!({ "id": "m1~inbox", "name": "Inbox", "parentId": "m1", "role": "inbox", "unreadEmails": 3 }),
		)
		.unwrap();
		assert_eq!(mailbox.role.as_deref(), Some("inbox"));
		assert_eq!(mailbox.unread_emails, 3);
	}
}
