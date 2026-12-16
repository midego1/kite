//! Save to Drive from the mail reader (PLAN.md 7.4 and 7.7, S1): a copy of a mail attachment as a file of Drive, made
//! by the server (`POST /api/drive/attachments/<id>/save`, as the web's Save to Drive), so nothing is downloaded to the
//! Mac first.
//!
//! - **Which attachments.** Those of the open conversation that are not shown inside the message (not `inline`) and
//!   that Kite keeps as attachments: their JMAP blob id is `att~<id>` ([`attachment_id`]), the id the route takes.
//! - **Where.** A folder of the person's own in My Drive (the picker lists only those, as the web's does), never a
//!   linked folder: those stay in the browser (PLAN.md 7.5), and the server refuses an app that names one (403).
//! - **The risk warning.** The web's rules, unchanged: a file they flag ([`super::risk::risk`], the web's
//!   `needsRiskReview`) is saved only once the person has read why and accepted it, which the request says
//!   (`acknowledge`). Should the server flag one the app did not (it also reads inside archives), the save fails with
//!   [`RISK_REFUSED`], the row keeps the server's own assessment ([`Risk`]), and Save Anyway shows it with the same
//!   "I understand the risk" box before the save is sent again.
//! - **How.** Each attachment is a row of Drive's uploads ([`super::upload::TransferKind::Attachment`]), in the same
//!   list as the files from Finder, with the same waiting, failures and Try Again. The row names the file it asks for
//!   ([`new_item_id`], the route's `id`): the server makes it under that id, answers it again to a request sent once
//!   more, and answers 409 `SAVE_IN_PROGRESS` while its first copy is still running, so a lost answer or a timeout
//!   never makes a second copy, however slow the copy is.
//! - **Undo.** Like the web, a save is not undone with ⌘Z: the copy is an ordinary file, moved to the Trash in Drive.

use rusqlite::{Connection, params};
use serde_json::{Value, json};

use super::Item;
use super::api::{ApiError, DriveApi, item_of, judge, upload_name};
use super::risk;
use super::upload::{Status, Transfer, TransferKind};
use crate::http::Method;

/// The prefix of an attachment's JMAP blob id (`att~<id>`, `src/lib/jmap/ids.ts`).
const BLOB_PREFIX: &str = "att~";
/// A row's `fingerprint` once its risk warning was accepted.
pub const ACKNOWLEDGED: &str = "acknowledged";
/// What a save the server refused for its risk says; the list then offers Save Anyway.
pub const RISK_REFUSED: &str = "Kite flags this file as risky. Choose Save Anyway once you are sure of it.";
/// What a save says when the attachment (or the folder) went meanwhile.
pub const GONE: &str = "The attachment or the folder it was going to is no longer there.";
/// What a save shows when the server says another file already has the id the app chose for it (409 `ID_TAKEN`):
/// the row gets a fresh id at once, so Try Again saves it as a new file.
pub const ID_TAKEN: &str = "Kite could not save this file under the name the app gave it. Choose Try Again to save it.";

/// A new id for the file a save asks for: `drv_` and 32 hex digits, which the route accepts from a client (`drv_` and
/// 21 to 36 letters, digits, `_` or `-`).
pub fn new_item_id() -> String {
	format!("drv_{}", crate::outbox::new_client_id())
}

/// Why the server would not save an attachment without the warning accepted: its own assessment (the web's
/// `AttachmentRisk`), which also reads inside archives.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Risk {
	/// `danger` (it can harm the computer) rather than `warning` (be careful with it).
	pub danger: bool,
	pub reasons: Vec<String>,
}

impl Risk {
	/// The `risk` of a 409 `ATTACHMENT_RISK` (an answer without one is a warning with no reasons).
	pub fn of(value: &Value) -> Risk {
		let reasons = value["reasons"].as_array().map(Vec::as_slice).unwrap_or_default();
		Risk {
			danger: value["level"].as_str() == Some("danger"),
			reasons: reasons.iter().filter_map(Value::as_str).map(str::to_string).collect(),
		}
	}

	/// As the row keeps it.
	pub fn to_text(&self) -> String {
		json!({ "level": if self.danger { "danger" } else { "warning" }, "reasons": self.reasons }).to_string()
	}

	/// What a row kept; None for nothing kept.
	pub fn parse(text: Option<&str>) -> Option<Risk> {
		text.and_then(|text| serde_json::from_str::<Value>(text).ok()).map(|value| Risk::of(&value))
	}

	/// The heading of the warning, the web's words (`AttachmentRiskNotice`).
	pub fn heading(&self) -> &'static str {
		if self.danger { "This file can harm your computer." } else { "Be careful with this file." }
	}
}

/// What the web says under a risk's reasons.
pub const RISK_ADVICE: &str = "Open it only if you expected it from someone you trust.";

/// An attachment that can be saved to Drive.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Saveable {
	/// Kite's id of the attachment (what the route takes).
	pub id: String,
	pub message_key: i64,
	pub name: String,
	pub content_type: String,
	pub size: i64,
	/// Why the web's rules flag it, or None.
	pub risk: Option<&'static str>,
}

/// Kite's attachment id in a JMAP blob id, or None for a blob that is not a stored attachment.
pub fn attachment_id(blob_id: &str) -> Option<&str> {
	blob_id.strip_prefix(BLOB_PREFIX).filter(|id| !id.is_empty())
}

/// The attachments of these messages that can be saved, in the order given and then as the message lists them.
pub fn saveable(db: &Connection, message_keys: &[i64]) -> rusqlite::Result<Vec<Saveable>> {
	let mut statement = db.prepare_cached(
		"SELECT blob_id, name, type, size FROM attachment WHERE message_key = ?1 AND inline = 0 ORDER BY key",
	)?;
	let mut found = Vec::new();
	for &key in message_keys {
		let rows = statement.query_map(params![key], |row| {
			Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, String>(2)?, row.get::<_, i64>(3)?))
		})?;
		for row in rows {
			let (blob, name, content_type, size) = row?;
			let Some(id) = attachment_id(&blob) else { continue };
			let name = if name.trim().is_empty() { "Attachment".to_string() } else { name };
			found.push(Saveable {
				id: id.to_string(),
				message_key: key,
				risk: risk::risk(&name, &content_type),
				name,
				content_type,
				size: size.max(0),
			});
		}
	}
	Ok(found)
}

/// The rows that save `attachments` into `parent` (None: the top of My Drive), as batch `batch`. `acknowledged`: the
/// person accepted the risk warning of those that have one.
pub fn plan(
	attachments: &[Saveable],
	parent: Option<&str>,
	acknowledged: bool,
	batch: &str,
	now: i64,
) -> Vec<Transfer> {
	attachments
		.iter()
		.map(|attachment| Transfer {
			id: 0,
			batch: batch.to_string(),
			kind: TransferKind::Attachment,
			source: attachment.id.clone().into(),
			folder: String::new(),
			parent_id: parent.map(str::to_string),
			name: upload_name(&attachment.name),
			size: attachment.size,
			fingerprint: if acknowledged && attachment.risk.is_some() { ACKNOWLEDGED.into() } else { String::new() },
			content_type: attachment.content_type.clone(),
			upload_id: None,
			mode: None,
			part_size: 0,
			parts: 0,
			done_parts: Vec::new(),
			started_at: None,
			status: Status::Waiting,
			error: None,
			item_id: Some(new_item_id()),
			risk: None,
			created_at: now,
			updated_at: now,
		})
		.collect()
}

/// Why a save did not go through.
#[derive(Debug)]
pub enum Refusal {
	/// It will not go through by trying again (the words to show).
	Failed(String),
	/// The server flags it: it goes through only with the warning accepted (Save Anyway).
	Risky(Risk),
	/// The server is still copying it (a request sent before, whose answer was lost): ask again later.
	Busy,
	/// Another file already has the id the row names (409 `ID_TAKEN`): no copy was made, and the row needs a fresh id.
	Taken,
	/// As any other request of Drive's (it may wait, fail or be tried again).
	Api(ApiError),
}

/// Asks the server for the copy, as the file the row names (`item_id`): safe to send again.
pub fn send(api: &DriveApi, row: &Transfer, parent: Option<&str>) -> Result<Item, Refusal> {
	let id = row.source.to_string_lossy();
	let path = format!("/api/drive/attachments/{}/save", encode(&id));
	let body = json!({
		"parentId": parent,
		"name": row.name,
		"acknowledge": row.fingerprint == ACKNOWLEDGED,
		"id": row.item_id,
	});
	let response = api.answer(Method::Post, &path, Some(&body)).map_err(Refusal::Api)?;
	match judge(&response).and_then(|answer| item_of(&answer)) {
		Ok(item) => Ok(item),
		Err(ApiError::Refused { status: 409, code: Some(code), .. }) if code == "ATTACHMENT_RISK" => {
			let answer: Value = serde_json::from_slice(&response.body).unwrap_or(Value::Null);
			Err(Refusal::Risky(Risk::of(&answer["risk"])))
		}
		Err(ApiError::Refused { status: 409, code: Some(code), .. }) if code == "SAVE_IN_PROGRESS" => {
			Err(Refusal::Busy)
		}
		Err(ApiError::Refused { status: 409, code: Some(code), .. }) if code == "ID_TAKEN" => Err(Refusal::Taken),
		Err(ApiError::Gone(_)) => Err(Refusal::Failed(GONE.into())),
		Err(error) => Err(Refusal::Api(error)),
	}
}

fn encode(id: &str) -> String {
	url::form_urlencoded::byte_serialize(id.as_bytes()).collect()
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn only_stored_attachments_can_be_saved() {
		assert_eq!(attachment_id("att~a1"), Some("a1"));
		assert_eq!(attachment_id("att~"), None);
		assert_eq!(attachment_id("msg~m1"), None, "the message itself");
		assert_eq!(attachment_id("up~u1"), None, "an upload");
	}

	#[test]
	fn the_reader_lists_the_files_a_message_carries() {
		let scratch = crate::drive::testing::Scratch::new("save-list");
		let store = scratch.store();
		store
			.conn
			.execute_batch(
				"INSERT INTO mailbox (key, id, address, name, color, position) VALUES (1, 'm1', 'me@x', 'Me', 0, 0);
				 INSERT INTO message (key, id, mailbox_key, thread_id, folder, direction, from_name, from_addr, to_addr,
				   subject, snippet, received_at, read, starred, has_attachment)
				 VALUES (10, 'old', 1, 't1', 'received', 'inbound', 'Ada', 'a@x', 'me@x', 'Plan', 's', 1000, 1, 0, 1),
				   (20, 'new', 1, 't1', 'received', 'inbound', 'Bo', 'b@x', 'me@x', 'Re: Plan', 's', 2000, 1, 0, 1);
				 INSERT INTO attachment (message_key, blob_id, name, type, size, cid, inline) VALUES
				   (10, 'att~a1', 'Plan.pdf', 'application/pdf', 10, NULL, 0),
				   (10, 'att~a2', 'logo.png', 'image/png', 3, 'logo@x', 1),
				   (20, 'att~a3', 'setup.exe', 'application/octet-stream', 4, NULL, 0),
				   (20, 'msg~m9', 'forwarded.eml', 'message/rfc822', 7, NULL, 0),
				   (20, 'att~a4', '', 'text/plain', -1, NULL, 0);",
			)
			.expect("rows");
		let listed = saveable(&store.conn, &[20, 10]).expect("listed");
		let ids: Vec<&str> = listed.iter().map(|attachment| attachment.id.as_str()).collect();
		assert_eq!(ids, ["a3", "a4", "a1"], "the newest message's first; no inline image, no other blob");
		assert_eq!(listed[0].risk, Some("it can run a program"));
		assert_eq!(listed[1].name, "Attachment", "a file without a name gets one");
		assert_eq!(listed[1].size, 0);
		assert_eq!(listed[2].risk, None);
		assert_eq!(listed[2].message_key, 10);
	}

	#[test]
	fn a_plan_marks_the_accepted_warnings_only() {
		let file = |name: &str| Saveable {
			id: format!("id-{name}"),
			message_key: 1,
			name: name.into(),
			content_type: "application/octet-stream".into(),
			size: 4,
			risk: risk::risk(name, "application/octet-stream"),
		};
		let attachments = [file("notes.pdf"), file("setup.exe"), file(".hidden.txt")];
		let rows = plan(&attachments, Some("f1"), true, "b1", 7);
		assert_eq!(rows.iter().map(|row| row.kind).collect::<Vec<_>>(), [TransferKind::Attachment; 3]);
		assert_eq!(rows.iter().map(|row| row.fingerprint.as_str()).collect::<Vec<_>>(), ["", ACKNOWLEDGED, ""]);
		assert_eq!(rows[2].name, "hidden.txt", "the name a download would have");
		assert_eq!(rows[1].source.to_string_lossy(), "id-setup.exe");
		assert!(plan(&attachments, None, false, "b1", 7).iter().all(|row| row.fingerprint.is_empty()));
	}
}
