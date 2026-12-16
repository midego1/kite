//! Drive's writes (PLAN.md 7.3, D2): the routes the web's Drive calls to change it, made from the app with its token
//! (`drive:write`), blocking (run them off the UI thread). The view makes them at once, not through the outbox: Drive
//! has no client ids, so a write is never sent again on its own unless it is safe to repeat.
//!
//! - **What a failure means** ([`ApiError`]): a request that never left the Mac ([`ApiError::NotSent`]: offline, a
//!   name that does not resolve, a refused connection, as `http.rs` tells them apart) changed nothing; one whose answer
//!   was lost ([`ApiError::MaybeSent`]) may have. A rename, a move, a trash or a restore is the same when done twice, so
//!   [`DriveApi::update`] and [`DriveApi::bulk`] send it once more then; a new folder is not, so
//!   [`DriveApi::create_folder`] looks for it in its folder first ([`DriveApi::find_recent`]) and makes it only when
//!   it is not there.
//! - **Refusals** keep the server's own words (`{ error, code }`), which the view shows: 403 (not allowed, links
//!   turned off), 409 (not in the trash, a database update pending), 412 and the like, 413 (over the quota).
//! - **Read only.** A 403 for a missing scope is [`ApiError::ReadOnly`] here, never the engine's "the module is
//!   gone": a token with `drive:read` alone reads Drive and only its writes are off.
//! - **Names** go as the server keeps them ([`normalize_name`]); an upload's name also loses what a download's would
//!   ([`upload_name`]: the same safe-name rules both ways).

use std::sync::Arc;

use serde_json::{Value, json};

use super::{Item, Kind, download};
use crate::account::{AuthError, Credentials};
use crate::http::{HttpError, Method, Request, Response, Transport};
use crate::jmap::{JmapError, insufficient_scope, send_authorized};

/// The scope a write needs.
pub const WRITE_SCOPE: &str = "drive:write";
/// The longest name the server keeps (`DRIVE_MAX_NAME_LENGTH`, in UTF-16 units).
pub const MAX_NAME: usize = 255;
/// The most ids one bulk request takes.
pub const BULK_MAX: usize = 100;

/// Why a write did not go through.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ApiError {
	/// The request never left the Mac: nothing changed. Offline, most of the time.
	NotSent(HttpError),
	/// It may have reached the server, and the answer was lost: it may have been done.
	MaybeSent(HttpError),
	/// This sign-in may read Drive but not change it (`drive:write` not granted).
	ReadOnly,
	/// The sign-in is over.
	SignedOut(String),
	/// Not there, or not the person's to change (404): deleted, moved out of reach or no longer shared.
	Gone(String),
	/// Refused, with the server's words and code.
	Refused { status: u16, message: String, code: Option<String> },
	/// The server failed (5xx) or asked to wait (429).
	Server(u16),
}

impl ApiError {
	/// What the person is told: the server's own words for a refusal.
	pub fn text(&self) -> String {
		match self {
			ApiError::NotSent(_) => "Kite could not be reached. Check the connection and try again.".into(),
			ApiError::MaybeSent(_) => "The connection was lost before Kite answered.".into(),
			ApiError::ReadOnly => {
				"This sign-in can only read Drive. Sign in again and allow changes to files to change it here.".into()
			}
			ApiError::SignedOut(_) => "Sign in again to change Drive.".into(),
			ApiError::Gone(message) if !message.is_empty() => sentence(message),
			ApiError::Gone(_) => "It is no longer in Drive, or no longer shared with you.".into(),
			ApiError::Refused { status: 413, message, .. } if message.is_empty() => {
				"There is not enough room left in Drive.".into()
			}
			ApiError::Refused { message, .. } if !message.is_empty() => sentence(message),
			ApiError::Refused { status, .. } => format!("Kite refused the change ({status})."),
			ApiError::Server(429) => "Kite asked to wait a moment. Try again shortly.".into(),
			ApiError::Server(status) => format!("Kite could not do it just now ({status}). Try again shortly."),
		}
	}

	/// Whether it changed nothing for sure (never sent, or refused), so it can be taken back on screen.
	pub fn changed_nothing(&self) -> bool {
		!matches!(self, ApiError::MaybeSent(_))
	}

	/// The Mac seems offline.
	pub fn offline(&self) -> bool {
		matches!(self, ApiError::NotSent(_))
	}

	fn of_http(error: HttpError) -> ApiError {
		match error {
			HttpError::Network(_) | HttpError::Tls(_) | HttpError::InvalidUrl(_) => ApiError::NotSent(error),
			HttpError::Dropped(_) | HttpError::Timeout(_) | HttpError::Body(_) | HttpError::TooLarge(_) => {
				ApiError::MaybeSent(error)
			}
		}
	}

	fn of_jmap(error: JmapError) -> ApiError {
		match error {
			JmapError::Http(error) => ApiError::of_http(error),
			JmapError::Auth(AuthError::SignedOut(reason)) => ApiError::SignedOut(reason),
			JmapError::Auth(error) => ApiError::NotSent(HttpError::Network(error.to_string())),
			other => ApiError::MaybeSent(HttpError::Body(other.to_string())),
		}
	}
}

impl std::fmt::Display for ApiError {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		match self {
			ApiError::NotSent(error) | ApiError::MaybeSent(error) => write!(f, "{error}"),
			other => write!(f, "{}", other.text()),
		}
	}
}

impl std::error::Error for ApiError {}

fn sentence(text: &str) -> String {
	let text = text.trim();
	if text.ends_with(['.', '!', '?']) { text.to_string() } else { format!("{text}.") }
}

/// The answer to a request that was answered: its JSON, or the refusal it is.
pub fn judge(response: &Response) -> Result<Value, ApiError> {
	if response.is_success() {
		if response.body.is_empty() {
			return Ok(Value::Null);
		}
		return response.json().map_err(ApiError::MaybeSent);
	}
	let body: Value = serde_json::from_slice(&response.body).unwrap_or(Value::Null);
	let message = body["error"].as_str().unwrap_or_default().to_string();
	let code = body["code"].as_str().map(str::to_string);
	match response.status {
		403 if insufficient_scope(response).is_some() => Err(ApiError::ReadOnly),
		401 => Err(ApiError::SignedOut("the server refused the token".into())),
		404 => Err(ApiError::Gone(message)),
		429 => Err(ApiError::Server(429)),
		status if status >= 500 => Err(ApiError::Server(status)),
		status => Err(ApiError::Refused { status, message, code }),
	}
}

/// A name as the server keeps it (`normalizeDriveName`): control characters and slashes become spaces, runs of
/// spaces one, trimmed, at most [`MAX_NAME`] UTF-16 units; None when nothing is left or it is `.` or `..`.
pub fn normalize_name(name: &str) -> Option<String> {
	let spaced: String = name.chars().map(|c| if c.is_control() || c == '/' || c == '\\' { ' ' } else { c }).collect();
	let collapsed = spaced.split_whitespace().collect::<Vec<_>>().join(" ");
	let mut out = String::new();
	let mut units = 0;
	for c in collapsed.chars() {
		units += c.len_utf16();
		if units > MAX_NAME {
			break;
		}
		out.push(c);
	}
	let out = out.trim().to_string();
	(!out.is_empty() && out != "." && out != "..").then_some(out)
}

/// The name a file or folder from the Mac is uploaded under: what a download of it would be called
/// ([`download::safe_name`]: no bidi or hidden characters, no slashes, not hidden, at most 200 bytes), as the server
/// keeps it.
pub fn upload_name(name: &str) -> String {
	normalize_name(&download::safe_name(name)).unwrap_or_else(|| "file".into())
}

/// A person an item is shared with.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Share {
	pub id: String,
	pub user_id: String,
	pub name: String,
	pub email: String,
	/// `view` or `edit`.
	pub role: String,
}

/// Someone the item can be shared with (an account with Drive).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Candidate {
	pub id: String,
	pub name: String,
	pub email: String,
}

/// Who has access to an item, as `GET …/shares` says.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Sharing {
	pub shares: Vec<Share>,
	pub candidates: Vec<Candidate>,
	/// The viewer's role on the item.
	pub role: String,
}

/// A public link.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Link {
	pub id: String,
	/// The address, when the server can say it again (it always can right after making the link).
	pub url: Option<String>,
	pub has_password: bool,
	/// Unix milliseconds.
	pub expires_at: Option<i64>,
	pub revoked: bool,
	pub downloads: i64,
	pub active: bool,
}

/// An item's public links, and how long a new one may last (0: an admin turned them off).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Links {
	pub links: Vec<Link>,
	pub max_days: i64,
}

/// The rows a folder list for "Move to…" reads.
pub const FOLDERS_MAX: usize = 500;

/// A place's folders, as "Move to…" shows them.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Folders {
	pub folders: Vec<Item>,
	/// The place's crumbs (empty at the top of My Drive).
	pub path: Vec<super::Crumb>,
	/// The viewer's role in the place.
	pub role: String,
}

/// The bulk actions (`POST /api/drive/items/bulk`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Bulk {
	Trash,
	Restore,
	Delete,
	Move,
}

impl Bulk {
	fn key(self) -> &'static str {
		match self {
			Bulk::Trash => "trash",
			Bulk::Restore => "restore",
			Bulk::Delete => "delete",
			Bulk::Move => "move",
		}
	}
}

fn text(value: &Value, name: &str) -> String {
	value[name].as_str().unwrap_or_default().to_string()
}

fn parse_share(value: &Value) -> Option<Share> {
	Some(Share {
		id: value["id"].as_str()?.to_string(),
		user_id: text(value, "userId"),
		name: text(value, "name"),
		email: text(value, "email"),
		role: value["role"].as_str().unwrap_or("view").to_string(),
	})
}

fn parse_shares(value: &Value) -> Vec<Share> {
	value["shares"].as_array().map(|rows| rows.iter().filter_map(parse_share).collect()).unwrap_or_default()
}

fn parse_link(value: &Value) -> Option<Link> {
	Some(Link {
		id: value["id"].as_str()?.to_string(),
		url: value["url"].as_str().filter(|url| !url.is_empty()).map(str::to_string),
		has_password: value["hasPassword"].as_bool().unwrap_or(false),
		expires_at: value["expiresAt"].as_str().and_then(super::parse_instant),
		revoked: !value["revokedAt"].is_null(),
		downloads: value["downloadCount"].as_i64().unwrap_or(0),
		active: value["active"].as_bool().unwrap_or(false),
	})
}

fn path_id(id: &str) -> String {
	url::form_urlencoded::byte_serialize(id.as_bytes()).collect()
}

pub(crate) fn item_of(answer: &Value) -> Result<Item, ApiError> {
	Item::from_server(&answer["item"])
		.ok_or_else(|| ApiError::MaybeSent(HttpError::Body("no item in the answer".into())))
}

/// What Drive's writes need: the server, the account's credentials and a transport.
#[derive(Clone)]
pub struct DriveApi {
	pub origin: String,
	pub credentials: Arc<dyn Credentials>,
	pub transport: Arc<dyn Transport>,
}

impl DriveApi {
	/// Whether the sign-in was granted `drive:write`.
	pub fn may_write(credentials: &dyn Credentials) -> bool {
		credentials.scopes().iter().any(|scope| scope == WRITE_SCOPE)
	}

	pub fn url(&self, path: &str) -> String {
		format!("{}{path}", self.origin.trim_end_matches('/'))
	}

	/// One request to a Drive route, with the token (renewed once when refused).
	pub fn call(&self, method: Method, path: &str, body: Option<&Value>) -> Result<Value, ApiError> {
		let url = self.url(path);
		let response =
			send_authorized(&*self.transport, &*self.credentials, &|| Request::json(method, url.clone(), body))
				.map_err(ApiError::of_jmap)?;
		judge(&response)
	}

	/// A request that is the same when done twice: sent once more when its answer was lost.
	fn call_twice(&self, method: Method, path: &str, body: Option<&Value>) -> Result<Value, ApiError> {
		match self.call(method, path, body) {
			Err(ApiError::MaybeSent(_)) => self.call(method, path, body),
			other => other,
		}
	}

	/// An item as the server has it now, with the viewer's role.
	pub fn item(&self, id: &str) -> Result<Item, ApiError> {
		let answer = self.call(Method::Get, &format!("/api/drive/items/{}", path_id(id)), None)?;
		let mut item = item_of(&answer)?;
		if let Some(role) = answer["role"].as_str() {
			item.role = role.to_string();
		}
		Ok(item)
	}

	/// A new folder in `parent` (None: the top of My Drive). Not repeated blindly: when the answer was lost, the
	/// folder is looked for first and made only when it is not there ([`DriveApi::find_recent`]).
	pub fn create_folder(&self, name: &str, parent: Option<&str>, now_ms: i64) -> Result<Item, ApiError> {
		let name = normalize_name(name).ok_or_else(|| ApiError::Refused {
			status: 400,
			message: "Enter a folder name".into(),
			code: None,
		})?;
		let body = json!({ "name": name, "parentId": parent });
		match self.call(Method::Post, "/api/drive/folders", Some(&body)) {
			Ok(answer) => item_of(&answer),
			Err(ApiError::MaybeSent(lost)) => {
				match self.find_recent(parent, &name, Kind::Folder, None, now_ms) {
					Ok(Some(item)) => Ok(item),
					// Not made: it can be made now.
					Ok(None) => {
						self.call(Method::Post, "/api/drive/folders", Some(&body)).and_then(|answer| item_of(&answer))
					}
					// Still no answer: say what is known, which is that it may be there.
					Err(_) => Err(ApiError::MaybeSent(lost)),
				}
			}
			Err(error) => Err(error),
		}
	}

	/// The newest item named `name` of this kind (and size, for a file) in `parent` that changed at `since_ms` or
	/// later: what a request whose answer was lost made, if it made anything.
	pub fn find_recent(
		&self,
		parent: Option<&str>,
		name: &str,
		kind: Kind,
		size: Option<i64>,
		since_ms: i64,
	) -> Result<Option<Item>, ApiError> {
		let found = self.recent(parent, name, kind, since_ms)?;
		Ok(found.into_iter().find(|item| size.is_none_or(|size| item.size == size)))
	}

	/// The items named `name` of this kind in `parent` (of the person's own) that changed at `since_ms` or later, as
	/// the list gives them.
	pub(crate) fn recent(
		&self,
		parent: Option<&str>,
		name: &str,
		kind: Kind,
		since_ms: i64,
	) -> Result<Vec<Item>, ApiError> {
		let mut query = url::form_urlencoded::Serializer::new(String::new());
		query.append_pair("view", "my");
		match parent {
			Some(parent) => query.append_pair("parent", parent),
			None => query.append_pair("q", name),
		};
		query.append_pair("limit", "100");
		let answer = self.call(Method::Get, &format!("{}?{}", super::ITEMS_PATH, query.finish()), None)?;
		let rows = answer["items"].as_array().cloned().unwrap_or_default();
		Ok(rows
			.iter()
			.filter_map(Item::from_server)
			.filter(|item| {
				item.kind == kind
					&& item.name == name
					&& item.parent_id.as_deref() == parent
					&& item.trashed_at.is_none()
					// Times are kept to the millisecond on the server, but its clock and this one differ: a minute of
					// slack.
					&& item.updated_at >= since_ms - 60_000
			})
			.collect())
	}

	/// Renames an item, moves it (`parent`: Some(None) is the top of My Drive), or both.
	pub fn update(&self, id: &str, name: Option<&str>, parent: Option<Option<&str>>) -> Result<Item, ApiError> {
		let mut body = serde_json::Map::new();
		if let Some(name) = name {
			let name = normalize_name(name).ok_or_else(|| ApiError::Refused {
				status: 400,
				message: "Enter a name".into(),
				code: None,
			})?;
			body.insert("name".into(), Value::String(name));
		}
		if let Some(parent) = parent {
			body.insert("parentId".into(), parent.map_or(Value::Null, |parent| Value::String(parent.into())));
		}
		let answer =
			self.call_twice(Method::Patch, &format!("/api/drive/items/{}", path_id(id)), Some(&Value::Object(body)))?;
		item_of(&answer)
	}

	/// Trash, restore, delete forever or move (to `parent`; None is the top of My Drive) up to [`BULK_MAX`] items at
	/// once. Every one must be allowed, or none is done (404). Delete forever is not repeated after a lost answer: a
	/// second try answers 404 for what the first one deleted, which says nothing of the rest.
	pub fn bulk(&self, ids: &[String], action: Bulk, parent: Option<&str>) -> Result<i64, ApiError> {
		let mut body = json!({ "ids": ids, "action": action.key() });
		if action == Bulk::Move {
			body["parentId"] = parent.map_or(Value::Null, |parent| Value::String(parent.into()));
		}
		let answer = if action == Bulk::Delete {
			self.call(Method::Post, "/api/drive/items/bulk", Some(&body))?
		} else {
			self.call_twice(Method::Post, "/api/drive/items/bulk", Some(&body))?
		};
		Ok(answer["count"].as_i64().unwrap_or(ids.len() as i64))
	}

	/// The folders in a place (My Drive's top, or a folder) that items can be moved into, newest first (the first
	/// [`FOLDERS_MAX`] of the place), with the place's crumbs and the viewer's role there: what "Move to…" offers.
	pub fn folders(&self, place: &super::Place) -> Result<Folders, ApiError> {
		let answer = self.call(Method::Get, &place.query(None, FOLDERS_MAX, None), None)?;
		let folders = answer["items"]
			.as_array()
			.map(|rows| {
				rows.iter()
					.filter_map(Item::from_server)
					.filter(|item| item.is_folder() && item.trashed_at.is_none())
					.collect()
			})
			.unwrap_or_default();
		Ok(Folders {
			folders,
			path: super::parse_crumbs(&answer["path"]),
			role: answer["role"].as_str().unwrap_or("owner").to_string(),
		})
	}

	pub fn sharing(&self, id: &str) -> Result<Sharing, ApiError> {
		let answer = self.call(Method::Get, &format!("/api/drive/items/{}/shares", path_id(id)), None)?;
		let candidates = answer["candidates"]
			.as_array()
			.map(|rows| {
				rows.iter()
					.filter_map(|row| {
						Some(Candidate {
							id: row["id"].as_str()?.to_string(),
							name: text(row, "name"),
							email: text(row, "email"),
						})
					})
					.collect()
			})
			.unwrap_or_default();
		Ok(Sharing { shares: parse_shares(&answer), candidates, role: text(&answer, "role") })
	}

	/// Shares an item with the account at `email` (`view` or `edit`; only the owner gives `edit`), or changes the
	/// role of a share it has. The same when done twice.
	pub fn share(&self, id: &str, email: &str, role: &str) -> Result<Vec<Share>, ApiError> {
		let body = json!({ "email": email.trim(), "role": role });
		let answer = self.call_twice(Method::Post, &format!("/api/drive/items/{}/shares", path_id(id)), Some(&body))?;
		Ok(parse_shares(&answer))
	}

	/// Takes a share back. A 404 says the share or the item is gone, not which: a share taken back by a request whose
	/// answer was lost (and asked again), or elsewhere, is what that usually is, so the shares are read again and say
	/// it (the item gone answers 404 then too).
	pub fn unshare(&self, id: &str, share_id: &str) -> Result<Vec<Share>, ApiError> {
		let path = format!("/api/drive/items/{}/shares?shareId={}", path_id(id), path_id(share_id));
		match self.call_twice(Method::Delete, &path, None) {
			Ok(answer) => Ok(parse_shares(&answer)),
			Err(ApiError::Gone(_)) => self.sharing(id).map(|sharing| sharing.shares),
			Err(error) => Err(error),
		}
	}

	pub fn links(&self, id: &str) -> Result<Links, ApiError> {
		let answer = self.call(Method::Get, &format!("/api/drive/items/{}/links", path_id(id)), None)?;
		let links =
			answer["links"].as_array().map(|rows| rows.iter().filter_map(parse_link).collect()).unwrap_or_default();
		Ok(Links { links, max_days: answer["linkMaxDays"].as_i64().unwrap_or(0) })
	}

	/// A new public link that lasts `days` (1 to the install's most) and needs `password` when one is given. Not
	/// repeated: a second try would make a second link.
	pub fn create_link(&self, id: &str, days: i64, password: Option<&str>) -> Result<Link, ApiError> {
		let mut body = json!({ "expiresInDays": days });
		if let Some(password) = password.filter(|password| !password.is_empty()) {
			body["password"] = Value::String(password.into());
		}
		let answer = self.call(Method::Post, &format!("/api/drive/items/{}/links", path_id(id)), Some(&body))?;
		parse_link(&answer["link"]).ok_or_else(|| ApiError::MaybeSent(HttpError::Body("no link in the answer".into())))
	}

	pub fn revoke_link(&self, link_id: &str) -> Result<(), ApiError> {
		self.call_twice(Method::Delete, &format!("/api/drive/links/{}", path_id(link_id)), None).map(|_| ())
	}
}

/// What the view may do with an item, as the web's Drive allows it (`driveRowActions`, the share dialog).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Allowed {
	pub rename: bool,
	pub move_it: bool,
	pub trash: bool,
	pub restore: bool,
	pub delete_forever: bool,
	/// Open the share dialog (owners and editors).
	pub share: bool,
	/// Its public links (the owner only).
	pub links: bool,
	/// Give edit rights, and take any share back (the owner only; an editor gives and takes view only).
	pub grant_edit: bool,
}

impl Allowed {
	pub fn of(item: &Item) -> Allowed {
		let owner = item.role == "owner";
		let edit = owner || item.role == "edit";
		if item.trashed_at.is_some() {
			return Allowed { restore: owner, delete_forever: owner, ..Allowed::default() };
		}
		Allowed {
			rename: edit,
			move_it: edit,
			trash: edit,
			share: edit,
			links: owner,
			grant_edit: owner,
			..Allowed::default()
		}
	}
}

/// Whether new files and folders can go into a place: My Drive's top, or a folder the viewer owns or may edit
/// (`takesUploads`).
pub fn takes_new_items(place: &super::Place, role: &str) -> bool {
	match place {
		super::Place::View(super::View::Mine) => true,
		super::Place::Folder(_) => role == "owner" || role == "edit",
		_ => false,
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::drive::Place;
	use crate::http::fake::{FakeTransport, json as answer};
	use std::sync::Mutex;

	/// A sign-in with a fixed token and the scopes given.
	pub(crate) struct Token(pub Vec<&'static str>);

	impl Credentials for Token {
		fn access_token(&self) -> Result<String, AuthError> {
			Ok("tok".into())
		}

		fn refresh_after_rejection(&self, _: &str) -> Result<String, AuthError> {
			Err(AuthError::SignedOut("refused".into()))
		}

		fn scopes(&self) -> Vec<String> {
			self.0.iter().map(|scope| scope.to_string()).collect()
		}
	}

	pub(crate) fn row(id: &str, kind: &str, name: &str, parent: Option<&str>) -> Value {
		json!({
			"id": id, "kind": kind, "name": name, "size": if kind == "file" { 5 } else { 0 },
			"contentType": "", "parentId": parent, "ownerId": "u1", "ownerName": "Ada", "role": "owner",
			"shared": false, "trashedAt": null, "updatedAt": "2026-12-16T10:00:00.000Z",
		})
	}

	fn api(transport: Arc<FakeTransport>) -> DriveApi {
		DriveApi {
			origin: "https://kite.example".into(),
			credentials: Arc::new(Token(vec!["drive:read", "drive:write"])),
			transport,
		}
	}

	const NOW: i64 = 1_797_415_200_000; // 2026-12-16T10:00:00Z

	#[test]
	fn refusals_keep_the_servers_words() {
		let refused = |status: u16, body: Value| judge(&answer(status, body)).unwrap_err();
		assert_eq!(refused(403, json!({ "error": "insufficient_scope", "scope": "drive:write" })), ApiError::ReadOnly);
		let not_allowed = refused(403, json!({ "error": "Public links are turned off" }));
		assert_eq!(not_allowed.text(), "Public links are turned off.");
		assert!(not_allowed.changed_nothing());
		let conflict = refused(409, json!({ "error": "Move the item to the trash first" }));
		assert!(matches!(conflict, ApiError::Refused { status: 409, .. }));
		let pending = refused(409, json!({ "error": "Drive needs a database update", "code": "MIGRATION_PENDING" }));
		assert!(matches!(pending, ApiError::Refused { code: Some(ref code), .. } if code == "MIGRATION_PENDING"));
		// No Drive route answers 412, but a proxy in front may: refused, with what can be said.
		assert_eq!(refused(412, Value::Null).text(), "Kite refused the change (412).");
		assert_eq!(
			refused(413, json!({ "error": "Not enough Drive storage left" })).text(),
			"Not enough Drive storage left."
		);
		assert_eq!(refused(413, Value::Null).text(), "There is not enough room left in Drive.");
		assert!(matches!(refused(404, json!({ "error": "Item not found" })), ApiError::Gone(_)));
		assert_eq!(refused(429, Value::Null), ApiError::Server(429));
		assert_eq!(refused(502, Value::Null), ApiError::Server(502));
		assert!(!ApiError::MaybeSent(HttpError::Dropped("x".into())).changed_nothing());
		assert!(ApiError::NotSent(HttpError::Network("x".into())).offline());
	}

	#[test]
	fn names_go_as_the_server_keeps_them() {
		assert_eq!(normalize_name("  Plans\t2027/Q1  ").as_deref(), Some("Plans 2027 Q1"));
		assert_eq!(normalize_name(".."), None);
		assert_eq!(normalize_name(" \n "), None);
		assert_eq!(normalize_name(&"é".repeat(300)).map(|name| name.chars().count()), Some(255));
		assert_eq!(normalize_name(&"😀".repeat(200)).map(|name| name.chars().count()), Some(127));
		// The same rules as a download's name: no bidi override, no hidden name, no slash.
		assert_eq!(upload_name("invoice\u{202E}fdp.exe"), "invoicefdp.exe");
		assert_eq!(upload_name(".secret"), "secret");
		assert_eq!(upload_name("a/b:c"), "a_b_c");
		assert_eq!(upload_name("   "), "file");
	}

	#[test]
	fn a_read_only_sign_in_is_told_apart_from_a_gone_module() {
		let transport = Arc::new(FakeTransport::default());
		transport.on(Method::Patch, "https://kite.example/api/drive/items/f1", |_| {
			Ok(answer(403, json!({ "error": "insufficient_scope", "scope": "drive:write" })))
		});
		let error = api(transport).update("f1", Some("New"), None).unwrap_err();
		assert_eq!(error, ApiError::ReadOnly);
		assert!(!DriveApi::may_write(&Token(vec!["drive:read"])));
		assert!(DriveApi::may_write(&Token(vec!["drive:read", "drive:write"])));
	}

	/// A rename is the same when done twice: sent again once its answer was lost. One that never left is not
	/// repeated here (the view says the Mac is offline).
	#[test]
	fn a_rename_whose_answer_was_lost_goes_once_more() {
		let transport = Arc::new(FakeTransport::default());
		let tries = Arc::new(Mutex::new(0));
		let counted = tries.clone();
		transport.on(Method::Patch, "https://kite.example/api/drive/items/f1", move |request| {
			let mut tries = counted.lock().unwrap();
			*tries += 1;
			let body: Value = serde_json::from_slice(request.body.as_deref().unwrap()).unwrap();
			assert_eq!(body, json!({ "name": "Q1 plans" }));
			if *tries == 1 {
				return Err(HttpError::Dropped("reset".into()));
			}
			Ok(answer(200, json!({ "item": row("f1", "file", "Q1 plans", None) })))
		});
		let item = api(transport.clone()).update("f1", Some("Q1  plans"), None).unwrap();
		assert_eq!(item.name, "Q1 plans");
		assert_eq!(*tries.lock().unwrap(), 2);

		let offline = Arc::new(FakeTransport::default());
		offline.on(Method::Patch, "https://kite.example/api/drive/items/f1", |_| {
			Err(HttpError::Network("offline".into()))
		});
		let error = api(offline.clone()).update("f1", Some("x"), None).unwrap_err();
		assert!(error.offline());
		assert_eq!(offline.requests_to("https://kite.example/api/drive/items/f1").len(), 1);
	}

	/// A new folder is not the same when done twice: after a lost answer the folder is looked for, and made only
	/// when it is not there.
	#[test]
	fn a_lost_new_folder_is_looked_for_before_it_is_made_again() {
		// Made the first time: found, not made again.
		let transport = Arc::new(FakeTransport::default());
		transport
			.on(Method::Post, "https://kite.example/api/drive/folders", |_| Err(HttpError::Timeout("slow".into())));
		transport.on(Method::Get, "https://kite.example/api/drive/items", |request| {
			assert!(request.url.contains("parent=p1"), "{}", request.url);
			Ok(answer(
				200,
				json!({ "items": [row("old", "folder", "Plans", Some("p1")), row("d9", "folder", "Plans", Some("p1"))] }),
			))
		});
		let made = api(transport.clone()).create_folder("Plans", Some("p1"), NOW).unwrap();
		assert_eq!(made.id, "old", "the newest of that name, first in the server's order");
		assert_eq!(transport.requests_to("https://kite.example/api/drive/folders").len(), 1);

		// Not made: made now, once.
		let transport = Arc::new(FakeTransport::default());
		let posts = Arc::new(Mutex::new(0));
		let counted = posts.clone();
		transport.on(Method::Post, "https://kite.example/api/drive/folders", move |_| {
			let mut posts = counted.lock().unwrap();
			*posts += 1;
			if *posts == 1 {
				return Err(HttpError::Dropped("reset".into()));
			}
			Ok(answer(201, json!({ "item": row("d2", "folder", "Plans", None) })))
		});
		transport.on(Method::Get, "https://kite.example/api/drive/items", |request| {
			assert!(request.url.contains("q=Plans"), "{}", request.url);
			Ok(answer(200, json!({ "items": [row("f7", "file", "Plans", None)] })))
		});
		assert_eq!(api(transport.clone()).create_folder("Plans", None, NOW).unwrap().id, "d2");
		assert_eq!(*posts.lock().unwrap(), 2);

		// The look cannot be made either: may be there, not made again.
		let transport = Arc::new(FakeTransport::default());
		transport
			.on(Method::Post, "https://kite.example/api/drive/folders", |_| Err(HttpError::Dropped("reset".into())));
		transport
			.on(Method::Get, "https://kite.example/api/drive/items", |_| Err(HttpError::Network("offline".into())));
		assert!(matches!(api(transport.clone()).create_folder("Plans", None, NOW), Err(ApiError::MaybeSent(_))));
		assert_eq!(transport.requests_to("https://kite.example/api/drive/folders").len(), 1);

		// Never sent: nothing to look for.
		let transport = Arc::new(FakeTransport::default());
		transport
			.on(Method::Post, "https://kite.example/api/drive/folders", |_| Err(HttpError::Network("offline".into())));
		assert!(matches!(api(transport.clone()).create_folder("Plans", None, NOW), Err(ApiError::NotSent(_))));
		assert!(transport.requests_to("https://kite.example/api/drive/items").is_empty());
	}

	#[test]
	fn move_to_lists_the_folders_of_a_place() {
		let transport = Arc::new(FakeTransport::default());
		transport.on(Method::Get, "https://kite.example/api/drive/items", |request| {
			assert!(request.url.contains("view=my&parent=d1&limit=500"), "{}", request.url);
			let mut trashed = row("d3", "folder", "Old", Some("d1"));
			trashed["trashedAt"] = json!("2026-12-16T10:00:00.000Z");
			Ok(answer(
				200,
				json!({
					"items": [row("d2", "folder", "Sub", Some("d1")), row("f1", "file", "a.txt", Some("d1")), trashed],
					"path": [{ "id": "d1", "name": "Plans" }],
					"role": "edit",
				}),
			))
		});
		let listed = api(transport).folders(&Place::Folder("d1".into())).unwrap();
		assert_eq!(listed.folders.iter().map(|item| item.id.as_str()).collect::<Vec<_>>(), ["d2"]);
		assert_eq!(listed.path.len(), 1);
		assert_eq!(listed.role, "edit");
	}

	#[test]
	fn bulk_and_quota_and_links() {
		let transport = Arc::new(FakeTransport::default());
		transport.on(Method::Post, "https://kite.example/api/drive/items/bulk", |request| {
			let body: Value = serde_json::from_slice(request.body.as_deref().unwrap()).unwrap();
			match body["action"].as_str() {
				Some("move") => {
					assert_eq!(body["parentId"], Value::Null);
					Ok(answer(200, json!({ "count": 2 })))
				}
				Some("delete") => Err(HttpError::Dropped("reset".into())),
				_ => Ok(answer(404, json!({ "error": "Item not found" }))),
			}
		});
		let api = api(transport.clone());
		let ids = vec!["a".to_string(), "b".to_string()];
		assert_eq!(api.bulk(&ids, Bulk::Move, None).unwrap(), 2);
		assert!(matches!(api.bulk(&ids, Bulk::Trash, None), Err(ApiError::Gone(_))));
		// Delete forever is not repeated after a lost answer.
		assert!(matches!(api.bulk(&ids, Bulk::Delete, None), Err(ApiError::MaybeSent(_))));
		let deletes = transport
			.requests_to("https://kite.example/api/drive/items/bulk")
			.iter()
			.filter(|request| String::from_utf8_lossy(request.body.as_deref().unwrap()).contains("delete"))
			.count();
		assert_eq!(deletes, 1);

		transport.on(Method::Post, "https://kite.example/api/drive/items/f1/links", |request| {
			let body: Value = serde_json::from_slice(request.body.as_deref().unwrap()).unwrap();
			assert_eq!(body, json!({ "expiresInDays": 7, "password": "pw" }));
			Ok(answer(
				201,
				json!({ "link": {
				"id": "l1", "itemId": "f1", "url": "https://kite.example/d/tok", "hasPassword": true,
				"expiresAt": "2026-12-23T10:00:00.000Z", "revokedAt": null, "downloadCount": 0, "active": true,
			} }),
			))
		});
		let link = api.create_link("f1", 7, Some("pw")).unwrap();
		assert_eq!(link.url.as_deref(), Some("https://kite.example/d/tok"));
		assert!(link.active && link.has_password);
		transport.on(Method::Get, "https://kite.example/api/drive/items/f1/links", |_| {
			Ok(answer(403, json!({ "error": "Only the owner can manage links" })))
		});
		assert_eq!(api.links("f1").unwrap_err().text(), "Only the owner can manage links.");
	}

	/// A share taken back whose answer was lost: asked again, the server answers 404 (it is gone). The shares are read
	/// again, so the sheet shows it taken back instead of saying the item is gone; an item really gone still says so.
	#[test]
	fn a_share_taken_back_twice_reads_the_shares_again() {
		let transport = Arc::new(FakeTransport::default());
		let deletes = Arc::new(Mutex::new(0));
		let counted = deletes.clone();
		transport.on(Method::Delete, "https://kite.example/api/drive/items/f1/shares", move |_| {
			let mut count = counted.lock().unwrap();
			*count += 1;
			match *count {
				// Done on the server, the answer lost.
				1 => Err(HttpError::Dropped("reset".into())),
				_ => Ok(answer(404, json!({ "error": "Not found" }))),
			}
		});
		transport.on(Method::Get, "https://kite.example/api/drive/items/f1/shares", |_| {
			Ok(answer(
				200,
				json!({ "shares": [{ "id": "s2", "userId": "u2", "name": "Ben", "email": "ben@example.com", "role": "view" }],
					"candidates": [], "role": "owner" }),
			))
		});
		let api = api(transport.clone());
		let shares = api.unshare("f1", "s1").expect("taken back");
		assert_eq!(shares.iter().map(|share| share.id.as_str()).collect::<Vec<_>>(), ["s2"]);
		assert_eq!(*deletes.lock().unwrap(), 2);
		// The item itself gone: the read again says so.
		transport.on(Method::Get, "https://kite.example/api/drive/items/f1/shares", |_| {
			Ok(answer(404, json!({ "error": "Not found" })))
		});
		assert!(matches!(api.unshare("f1", "s1"), Err(ApiError::Gone(_))));
	}

	#[test]
	fn what_the_web_allows() {
		let item = |role: &str, trashed: bool| {
			let mut value = row("f1", "file", "a", None);
			value["role"] = json!(role);
			if trashed {
				value["trashedAt"] = json!("2026-12-16T10:00:00.000Z");
			}
			Item::from_server(&value).unwrap()
		};
		let owner = Allowed::of(&item("owner", false));
		assert!(owner.rename && owner.move_it && owner.trash && owner.share && owner.links && owner.grant_edit);
		assert!(!owner.restore && !owner.delete_forever);
		let editor = Allowed::of(&item("edit", false));
		assert!(editor.rename && editor.share && !editor.links && !editor.grant_edit);
		assert_eq!(Allowed::of(&item("view", false)), Allowed::default());
		let trashed = Allowed::of(&item("owner", true));
		assert!(trashed.restore && trashed.delete_forever && !trashed.rename && !trashed.share);
		assert_eq!(Allowed::of(&item("edit", true)), Allowed::default());
		assert!(takes_new_items(&super::super::Place::View(super::super::View::Mine), "owner"));
		assert!(takes_new_items(&super::super::Place::Folder("d".into()), "edit"));
		assert!(!takes_new_items(&super::super::Place::Folder("d".into()), "view"));
		assert!(!takes_new_items(&super::super::Place::View(super::super::View::Shared), "owner"));
	}
}
