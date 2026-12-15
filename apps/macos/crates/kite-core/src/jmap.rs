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
use crate::http::{HttpError, Request, Response, Transport};

pub const CORE: &str = "urn:ietf:params:jmap:core";
pub const MAIL: &str = "urn:ietf:params:jmap:mail";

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
}

impl std::fmt::Display for JmapError {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		match self {
			JmapError::Auth(error) => write!(f, "{error}"),
			JmapError::Http(error) => write!(f, "{error}"),
			JmapError::Status(status, detail) => write!(f, "the server answered {status}: {detail}"),
			JmapError::Protocol(detail) => write!(f, "unexpected JMAP answer: {detail}"),
		}
	}
}

impl std::error::Error for JmapError {}

impl JmapError {
	/// Whether trying again later can help (no connection, a server hiccup), as opposed to being signed out.
	pub fn is_transient(&self) -> bool {
		match self {
			JmapError::Auth(AuthError::Unavailable(_)) | JmapError::Http(HttpError::Network(_)) => true,
			JmapError::Status(status, _) => *status == 429 || *status >= 500,
			_ => false,
		}
	}
}

/// The JMAP session (RFC 8620 §2), cut to what the app uses.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Session {
	pub api_url: String,
	pub download_url: String,
	pub account_id: String,
	pub username: String,
	/// A token that may only read (`isReadOnly`).
	pub read_only: bool,
	pub max_calls: usize,
	pub max_objects_in_get: usize,
	pub state: String,
	/// The capabilities the server offers (`urn:ietf:params:jmap:mail`, and later Kite's calendar and drive ones),
	/// which tell the app which domains it can sync.
	pub capabilities: Vec<String>,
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
			username: text("username").ok_or_else(|| missing("username"))?,
			read_only: account.get("isReadOnly").and_then(Value::as_bool).unwrap_or(false),
			max_calls: limit("maxCallsInRequest", 16).clamp(1, 64),
			max_objects_in_get: limit("maxObjectsInGet", 200).clamp(1, 1000),
			state: text("state").unwrap_or_default(),
			capabilities: document
				.get("capabilities")
				.and_then(Value::as_object)
				.map(|map| map.keys().cloned().collect())
				.unwrap_or_default(),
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
	pub session: Session,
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
		Ok(JmapClient { transport, credentials, session })
	}

	/// A client for a session already known (tests, or a session read earlier).
	pub fn with_session(
		transport: Arc<dyn Transport>,
		credentials: Arc<dyn Credentials>,
		session: Session,
	) -> JmapClient {
		JmapClient { transport, credentials, session }
	}

	pub fn credentials(&self) -> &Arc<dyn Credentials> {
		&self.credentials
	}

	/// Sends method calls in one request (at most [`Session::max_calls`]) and returns the answers in order.
	pub fn call(&self, calls: Vec<Call>) -> Result<Vec<Answer>, JmapError> {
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
		let body = json!({ "using": [CORE, MAIL], "methodCalls": method_calls });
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

	/// Downloads a blob.
	pub fn download(&self, blob_id: &str, name: &str, content_type: &str) -> Result<Vec<u8>, JmapError> {
		let url = self.session.blob_url(blob_id, name, content_type);
		self.get_bytes(&url).map(|(bytes, _)| bytes)
	}

	/// GETs a URL of the same server with the account's token: bytes and content type.
	pub fn get_bytes(&self, url: &str) -> Result<(Vec<u8>, String), JmapError> {
		let response = send_authorized(&*self.transport, &*self.credentials, &|| Request::get(url))?;
		if !response.is_success() {
			return Err(JmapError::Status(response.status, response.text_excerpt(200)));
		}
		let content_type = response.header("content-type").unwrap_or("application/octet-stream").to_string();
		Ok((response.body, content_type))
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
}

pub const MAILBOX_PROPERTIES: [&str; 7] =
	["id", "name", "parentId", "role", "sortOrder", "totalEmails", "unreadEmails"];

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
}

pub const SUMMARY_PROPERTIES: [&str; 10] =
	["id", "threadId", "mailboxIds", "keywords", "from", "to", "subject", "receivedAt", "preview", "hasAttachment"];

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
		let mailbox_id = value
			.get("mailboxIds")
			.and_then(Value::as_object)
			.and_then(|ids| ids.iter().find(|(_, on)| on.as_bool() == Some(true)).map(|(id, _)| id.clone()));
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
}

pub const BODY_PROPERTIES: [&str; 5] = ["id", "bodyValues", "textBody", "htmlBody", "attachments"];

impl EmailBody {
	pub fn parse(value: &Value) -> Option<EmailBody> {
		let id = value.get("id").and_then(Value::as_str)?.to_string();
		let part_value = |list: &str, wanted: &str| -> Option<String> {
			let parts = value.get(list)?.as_array()?;
			let part = parts.iter().find(|part| part.get("type").and_then(Value::as_str) == Some(wanted))?;
			let part_id = part.get("partId")?.as_str()?;
			value.pointer(&format!("/bodyValues/{part_id}/value")).and_then(Value::as_str).map(String::from)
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
			id,
		})
	}
}

/// `Email/get` arguments for bodies: both parts' values, each at most 2 MB (a longer one is cut, which the reader
/// says).
pub fn body_get_args(ids: Value) -> Value {
	json!({
		"ids": ids,
		"properties": BODY_PROPERTIES,
		"fetchTextBodyValues": true,
		"fetchHTMLBodyValues": true,
		"maxBodyValueBytes": 2_000_000,
	})
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::account::StaticCredentials;
	use crate::http::Method;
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
