//! The compose sync task: saves drafts on Kite, as a [`DomainSync`] on the account's engine (one client, one token,
//! one request at a time with mail).
//!
//! - **When.** Each draft that has something to do has one action `compose.save` in the outbox (its entity is the draft
//!   id), due [`super::SAVE_AFTER_MS`] after the last change, at once when the composer closes or deletes it. The outbox
//!   is what wakes the engine at that moment, and keeps the work across a restart; at start the task queues every
//!   draft that still waits ([`DraftStore::waiting`]), in case the app stopped between the two writes.
//! - **Saving** ([`replace_request`]) is create first: one request finds the drafts on Kite with this draft's
//!   Message-ID and creates the new version; only once that version exists does a second ([`tidy_request`]) destroy
//!   what the query found, plus the message of Kite's Drafts the draft took over. (One `Email/set` that created and
//!   destroyed would run the destroy even when the create is refused, losing the version before.) A destroy that did
//!   not get through is kept in the action's payload (`tidy`) and made before anything else; a request whose answer
//!   was lost is simply made again, and whatever it left is found by the next save's query. On a Kite without
//!   [`crate::jmap::DRAFT_MESSAGE_ID`] the copy last saved is destroyed by its id instead.
//! - **Replies.** Before the first save of a reply or forward the headers of the message it answers are read
//!   ([`reply::HEADER_PROPERTIES`]); a reply all's Cc is filled in then and the composer told
//!   (`DomainNotice("compose", {"draft", "cc"})`).
//! - **Refusals.** A draft Kite refuses keeps its text here; the composer says why (`{"draft", "error"}`), and the save
//!   is tried again with the outbox's backoff, given up after [`crate::outbox::MAX_ATTEMPTS`] (the next change tries
//!   again). A request that did not get through backs the task off without counting.
//! - **Deleting.** A deleted draft that Kite may hold is destroyed there the same way, then forgotten here.
//! - **Sending** ([`super::send`]). A sent draft's action is due when its undo-send delay ends (it is saved at once,
//!   so Kite holds the version sent). Then the draft is claimed ([`DraftStore::claim_send`], which Undo can no longer
//!   win) before `EmailSubmission/set` leaves. A request that never reached Kite puts it back to wait; one whose answer
//!   was lost is checked later by looking for the draft in Drafts, never sent again; a refusal or a lost answer that
//!   cannot be settled opens the draft again with why (`{"draft", "error", "reopen": true}`), and a send refused for
//!   bounced recipients says which (`"bounced"`). A sent draft is forgotten (`{"draft", "sent": true}`).
//! - **What the composer offers** (`Identity/get`, the bounced list, the undo-send delay) is read when the task starts
//!   and every [`REFRESH_EVERY`] seconds, or at once on `{"refresh": true}`; `DomainChanged("compose")` follows.

use std::path::PathBuf;

use serde_json::{Map, Value, json};

use super::attachments::{Attachment, Limits, NewAttachment, megabytes};
use super::reply::{self, ParentHeaders};
use super::send::{self, Submitted, Verified};
use super::store::{Discarded, DraftStore};
use super::{Draft, Kind, NAME, SAVE_AFTER_MS, Sending, address_of, parse_list};
use crate::http::Request;
use crate::jmap::{Answer, Call, DRAFT_MESSAGE_ID, JmapClient, JmapError, origin_of, result_ids, send_authorized};
use crate::outbox::{Action, Outbox};
use crate::sync::{DomainContext, DomainSync, Outcome, SyncError, SyncEvent};

/// The outbox kind of a draft's waiting save (or deletion on Kite).
pub const SAVE: &str = "compose.save";

/// Seconds between readings of what the composer offers (identities, bounced list, undo delay).
pub const REFRESH_EVERY: i64 = 30 * 60;
/// Seconds before a send whose answer was lost is checked.
const VERIFY_AFTER: i64 = 15;
/// Checks of a lost send's outcome before the draft is given back to the person (fewer than the outbox's
/// [`crate::outbox::MAX_ATTEMPTS`], so the action is never dropped with the send unsettled).
const VERIFY_TRIES: i64 = 4;

/// Seconds a save waits after a change (the outbox counts in seconds).
fn save_after() -> i64 {
	(SAVE_AFTER_MS / 1000).max(1)
}

/// What the composer tells the task (`SyncCommand::Domain { domain: "compose", command }`).
pub fn changed(id: &str) -> Value {
	json!({ "changed": id })
}

/// Save now (the composer closed), or destroy a deleted draft's copies now, or read a reply's headers now.
pub fn now(id: &str) -> Value {
	json!({ "now": id })
}

/// Send was pressed (the draft is [`Sending::Waiting`] in the store): save it now and send it at its `send_at`.
pub fn send_command(id: &str) -> Value {
	json!({ "send": id })
}

/// Read what the composer offers again now.
pub fn refresh() -> Value {
	json!({ "refresh": true })
}

pub struct ComposeSync {
	path: PathBuf,
	store: Option<DraftStore>,
	/// When identities and the bounced list were last read (Unix seconds); None: not since the task started.
	refreshed_at: Option<i64>,
}

impl ComposeSync {
	/// The task for the drafts kept at `path` (`drafts.sqlite` in the account's folder).
	pub fn new(path: PathBuf) -> ComposeSync {
		ComposeSync { path, store: None, refreshed_at: None }
	}

	fn store(&mut self) -> Outcome<&DraftStore> {
		if self.store.is_none() {
			self.store = Some(DraftStore::open(&self.path)?);
		}
		Ok(self.store.as_ref().expect("opened just now"))
	}
}

/// Puts a draft's save at `due` (Unix seconds): its waiting action moved, or a new one.
pub fn schedule(outbox: &Outbox, id: &str, now: i64, due: i64) -> crate::outbox::Result<()> {
	match outbox.waiting(SAVE, id)? {
		Some(action) => outbox.postpone(&[&action], "", now, due - now),
		None => outbox.push_due(SAVE, id, &json!({}), now, due).map(|_| ()),
	}
}

impl DomainSync for ComposeSync {
	fn name(&self) -> &'static str {
		NAME
	}

	/// No scope of its own: a refused `mail:send` is the draft's to show, never a reason to hide anything.
	fn scope_prefix(&self) -> &'static str {
		"compose:"
	}

	fn start(&mut self, context: &mut DomainContext<'_>) -> Outcome<()> {
		let waiting = self.store()?.waiting()?;
		for id in waiting {
			if context.outbox.waiting(SAVE, &id)?.is_none() {
				context.outbox.push_due(SAVE, &id, &json!({}), context.now, context.now)?;
			}
		}
		Ok(())
	}

	fn step(&mut self, context: &mut DomainContext<'_>) -> Outcome<bool> {
		let Some(client) = context.client else { return Ok(false) };
		if self.refreshed_at.is_none_or(|at| context.now - at >= REFRESH_EVERY) {
			let store = self.store()?;
			refresh_offers(store, client, context)?;
			self.refreshed_at = Some(context.now);
			return Ok(true);
		}
		let ready = context.outbox.ready(NAME, context.now)?;
		let Some(action) = ready.into_iter().find(|action| action.kind == SAVE) else { return Ok(false) };
		let store = self.store()?;
		run(store, client, context, &action)?;
		Ok(true)
	}

	fn handle(&mut self, command: Value, context: &mut DomainContext<'_>) -> Outcome<()> {
		let now = context.now;
		if let Some(id) = command.get("changed").and_then(Value::as_str) {
			schedule(context.outbox, id, now, now + save_after())?;
		} else if let Some(id) = command.get("now").and_then(Value::as_str) {
			schedule(context.outbox, id, now, now)?;
		} else if let Some(id) = command.get("send").and_then(Value::as_str) {
			// Saved at once; `run` holds the send itself until its time.
			schedule(context.outbox, id, now, now)?;
		} else if command.get("refresh").is_some() {
			self.refreshed_at = None;
		}
		Ok(())
	}
}

/// Reads the undo-send delay, the identities and the bounced list into the store, then tells the composers. A
/// connection problem backs the task off; anything else is logged and tried again at the next refresh, so it never
/// holds up saving and sending.
fn refresh_offers(store: &DraftStore, client: &JmapClient, context: &DomainContext<'_>) -> Outcome<()> {
	let facts = client.session.compose.as_ref();
	let undo = facts.map_or(super::DEFAULT_UNDO_SEND_SECONDS, |facts| i64::from(facts.undo_send_seconds));
	store.set_undo_send_seconds(undo)?;
	store.set_limits(&Limits::of(facts, client.session.max_size_upload))?;
	match client.call(send::identities_request()) {
		Ok(answers) => match send::parse_identities(&answers) {
			Some(identities) => store.set_identities(&identities)?,
			None => eprintln!("kite-sync: compose: Kite did not list the identities"),
		},
		Err(error) if error.is_transient() || matches!(error, JmapError::Auth(_)) => return Err(error.into()),
		Err(error) => eprintln!("kite-sync: compose: identities: {error}"),
	}
	// Only a Kite that describes its composer to apps lets an app token read the bounced list.
	if facts.is_some() {
		match bounced_list(client) {
			Ok(Some(bounced)) => store.set_bounced(&bounced)?,
			Ok(None) => {}
			Err(error) if error.is_transient() || matches!(error, JmapError::Auth(_)) => return Err(error.into()),
			Err(error) => eprintln!("kite-sync: compose: bounced addresses: {error}"),
		}
	}
	(context.notify)(SyncEvent::DomainChanged(NAME));
	Ok(())
}

/// `GET /api/suppressions` on the account's server.
fn bounced_list(client: &JmapClient) -> Result<Option<Vec<super::Bounced>>, JmapError> {
	let origin = origin_of(&client.session.api_url).ok_or_else(|| JmapError::Protocol("no origin".into()))?;
	let url = format!("{origin}/api/suppressions");
	let response = send_authorized(&**client.transport(), &**client.credentials(), &|| {
		Request::get(url.clone()).header("Accept", "application/json")
	})?;
	if !response.is_success() {
		return Err(JmapError::Status(response.status, response.text_excerpt(200)));
	}
	let body = response.json().map_err(|error| JmapError::Protocol(error.to_string()))?;
	Ok(send::parse_bounced(&body))
}

/// One draft's waiting work.
fn run(store: &DraftStore, client: &JmapClient, context: &DomainContext<'_>, action: &Action) -> Outcome<()> {
	let id = &action.entity_id;
	let supports = client.session.capabilities.iter().any(|name| name == DRAFT_MESSAGE_ID);
	let tidy = pending_tidy(action);
	if let Some(discarded) = store.discarded(id)? {
		client.call(destroy_request(&discarded, supports, &tidy))?;
		store.forget(id)?;
		context.outbox.done(&[action])?;
		return Ok(());
	}
	if !tidy.is_empty() {
		let replaces = store.replaces(id)?;
		let answers = client.call(tidy_request(&tidy))?;
		if judge_tidy(&answers, replaces.as_deref()) {
			store.replaced(id)?;
		}
		context.outbox.replace_payload(action, &json!({}))?;
	}
	let Some(mut draft) = store.get(id)? else {
		context.outbox.drop_actions(&[action])?;
		return Ok(());
	};
	match draft.sending {
		// The app stopped while the request was out: its answer is lost.
		Sending::Out => {
			store.set_sending(id, Sending::Unknown)?;
			return verify(store, client, context, action, &draft, supports);
		}
		Sending::Unknown => return verify(store, client, context, action, &draft, supports),
		Sending::No | Sending::Waiting => {}
	}
	if !draft.resolved {
		resolve(store, client, context, &mut draft)?;
		// As it is now: resolving may have added a Cc or a forward's files.
		match store.get(id)? {
			Some(now) => draft = now,
			None => {
				context.outbox.drop_actions(&[action])?;
				return Ok(());
			}
		}
	}
	let replaces = store.replaces(id)?;
	if !draft.unsaved() && replaces.is_none() {
		if draft.sending == Sending::Waiting {
			return submit(store, client, context, action, &draft);
		}
		context.outbox.done(&[action])?;
		return Ok(());
	}
	let saved = match upload(store, client, &draft)? {
		Uploaded::Ready(files) => {
			store.attempted(id)?;
			let answers = client.call(replace_request(&draft, &files, supports))?;
			judge_save(&answers, files.len())
		}
		Uploaded::Refused(reason) => Saved::Refused(reason),
	};
	match saved {
		Saved::Created { server_id, found, complete } => {
			// A copy without all its files stays on Kite until the next save replaces it, but does not count.
			store.saved(id, if complete { draft.revision } else { draft.saved_revision }, &server_id)?;
			let earlier = earlier_copies(&draft, &server_id, found, replaces.as_deref(), supports);
			if !earlier.is_empty() {
				// Kept until it went through: the next run makes it first.
				context.outbox.replace_payload(action, &json!({ "tidy": earlier }))?;
				let answers = client.call(tidy_request(&earlier))?;
				if judge_tidy(&answers, replaces.as_deref()) {
					store.replaced(id)?;
				}
				context.outbox.replace_payload(action, &json!({}))?;
			}
			if !complete {
				store.forget_blobs(id)?;
				return refuse(store, context, action, &draft, LOST_UPLOAD);
			}
			if draft.sending == Sending::Waiting {
				draft.server_id = Some(server_id);
				draft.saved_revision = draft.revision;
				return submit(store, client, context, action, &draft);
			}
			// Changed while the request was out: the newer version goes after the usual pause.
			match store.get(id)? {
				Some(now) if now.unsaved() => {
					context.outbox.postpone(&[action], "", context.now, save_after())?;
				}
				_ => context.outbox.done(&[action])?,
			}
			(context.notify)(SyncEvent::DomainNotice(NAME, json!({ "draft": id, "saved": draft.revision })));
		}
		Saved::Refused(reason) => refuse(store, context, action, &draft, &reason)?,
	}
	Ok(())
}

/// What a save that failed leaves: a send is given back with why; a draft keeps its text, says why, and is saved
/// again with the outbox's backoff.
fn refuse(
	store: &DraftStore,
	context: &DomainContext<'_>,
	action: &Action,
	draft: &Draft,
	reason: &str,
) -> Outcome<()> {
	if draft.sending == Sending::Waiting {
		return send_failed(store, context, action, &draft.id, reason);
	}
	store.set_error(&draft.id, Some(reason))?;
	context.outbox.refused(&[action], reason, context.now)?;
	(context.notify)(SyncEvent::DomainNotice(NAME, json!({ "draft": draft.id, "error": reason })));
	Ok(())
}

/// Kite saved a draft without a file it was uploaded before (the upload is gone): each file goes up again.
pub const LOST_UPLOAD: &str =
	"Kite no longer had an attachment of this draft. It is uploaded again with the next save.";

/// A draft's files, ready to be named by a save.
enum Uploaded {
	Ready(Vec<Attachment>),
	/// A file Kite will not take, in plain words.
	Refused(String),
}

/// Uploads each file of the draft that Kite does not hold yet, once: the blob id is kept and named by every later
/// save. A request that did not get through backs the task off; its upload, if it arrived, is simply not used.
fn upload(store: &DraftStore, client: &JmapClient, draft: &Draft) -> Outcome<Uploaded> {
	let mut files = store.attachments(&draft.id)?;
	let largest = client.session.max_size_upload;
	for file in files.iter_mut().filter(|file| file.blob_id.is_none()) {
		if file.size > largest {
			let reason = format!("{} is larger than Kite takes ({}).", file.name, megabytes(largest));
			return Ok(Uploaded::Refused(reason));
		}
		// Taken off meanwhile: that change is saved next.
		let Some(bytes) = store.attachment_content(&file.id)? else { continue };
		match client.upload(&file.content_type, bytes) {
			Ok(blob_id) => {
				store.set_blob(&file.id, &blob_id)?;
				file.blob_id = Some(blob_id);
			}
			Err(JmapError::Status(413, _)) => {
				return Ok(Uploaded::Refused(format!("{} is larger than Kite takes.", file.name)));
			}
			Err(JmapError::Status(status, _)) if !(status == 429 || status >= 500) => {
				return Ok(Uploaded::Refused(format!("Kite refused the attachment {} ({status}).", file.name)));
			}
			Err(error) => return Err(error.into()),
		}
	}
	files.retain(|file| file.blob_id.is_some());
	Ok(Uploaded::Ready(files))
}

/// A waiting send whose time has come: claimed, then handed to Kite once.
fn submit(
	store: &DraftStore,
	client: &JmapClient,
	context: &DomainContext<'_>,
	action: &Action,
	draft: &Draft,
) -> Outcome<()> {
	let id = &draft.id;
	let due = draft.send_at.map_or(context.now, |at| (at + 999).div_euclid(1000));
	if due > context.now {
		context.outbox.postpone(&[action], "", context.now, due - context.now)?;
		return Ok(());
	}
	let Some(server_id) = draft.server_id.as_deref() else {
		return send_failed(store, context, action, id, send::NOT_ON_KITE);
	};
	if !store.claim_send(id)? {
		// Undone meanwhile: a draft being written again, which its next change saves.
		context.outbox.done(&[action])?;
		return Ok(());
	}
	let outcome = client.call(send::submit_request(draft, server_id));
	if !send::may_have_been_done(&outcome) {
		let error = outcome.expect_err("an answer may have been done");
		if let JmapError::InsufficientScope(_) = error {
			return send_failed(store, context, action, id, "This app may not send mail. Sign in again to allow it.");
		}
		if let JmapError::Status(status, _) = error
			&& status != 429
		{
			return send_failed(store, context, action, id, &format!("Kite refused the send ({status})."));
		}
		// Nothing reached Kite: it waits again, and goes with the engine's next try.
		store.set_sending(id, Sending::Waiting)?;
		return Err(error.into());
	}
	let answers = match outcome {
		Ok(answers) => answers,
		Err(error) => {
			store.set_sending(id, Sending::Unknown)?;
			context.outbox.postpone(&[action], &error.to_string(), context.now, VERIFY_AFTER)?;
			return Err(error.into());
		}
	};
	match send::judge_submit(&answers) {
		Submitted::Sent => sent(store, context, action, id),
		Submitted::Bounced(addresses, reason) => {
			store.add_bounced(&addresses)?;
			store.send_failed(id, &reason)?;
			context.outbox.done(&[action])?;
			(context.notify)(SyncEvent::DomainNotice(
				NAME,
				json!({ "draft": id, "error": reason, "bounced": addresses, "reopen": true }),
			));
			(context.notify)(SyncEvent::DomainChanged(NAME));
			Ok(())
		}
		Submitted::Refused(reason) => send_failed(store, context, action, id, &reason),
	}
}

/// After a lost answer: whether the draft is still in Kite's Drafts says whether the send happened. Never sends.
fn verify(
	store: &DraftStore,
	client: &JmapClient,
	context: &DomainContext<'_>,
	action: &Action,
	draft: &Draft,
	supports: bool,
) -> Outcome<()> {
	let answers = client.call(send::verify_request(draft, draft.server_id.as_deref(), supports))?;
	match send::judge_verify(&answers) {
		Verified::Sent => sent(store, context, action, &draft.id),
		Verified::NotSent => send_failed(store, context, action, &draft.id, send::MAY_NOT_HAVE_BEEN_SENT),
		Verified::Unknown if action.attempts + 1 >= VERIFY_TRIES => {
			send_failed(store, context, action, &draft.id, send::MAY_NOT_HAVE_BEEN_SENT)
		}
		Verified::Unknown => {
			context.outbox.refused(&[action], "the check after a lost send was not answered", context.now)?;
			Ok(())
		}
	}
}

/// The send went out: the draft is forgotten here.
fn sent(store: &DraftStore, context: &DomainContext<'_>, action: &Action, id: &str) -> Outcome<()> {
	store.forget(id)?;
	context.outbox.done(&[action])?;
	(context.notify)(SyncEvent::DomainNotice(NAME, json!({ "draft": id, "sent": true })));
	Ok(())
}

/// The send did not go out, or may not have: the draft is opened again with why.
fn send_failed(
	store: &DraftStore,
	context: &DomainContext<'_>,
	action: &Action,
	id: &str,
	reason: &str,
) -> Outcome<()> {
	store.send_failed(id, reason)?;
	context.outbox.done(&[action])?;
	(context.notify)(SyncEvent::DomainNotice(NAME, json!({ "draft": id, "error": reason, "reopen": true })));
	Ok(())
}

/// Reads the headers of the message a reply or forward answers, and fills them in.
fn resolve(store: &DraftStore, client: &JmapClient, context: &DomainContext<'_>, draft: &mut Draft) -> Outcome<()> {
	let Some(parent_id) = draft.parent_id.clone() else {
		store.resolve(&draft.id, None, &[], None, &[])?;
		draft.resolved = true;
		return Ok(());
	};
	let forward = draft.kind == Kind::Forward;
	let mut properties = reply::HEADER_PROPERTIES.to_vec();
	if forward {
		properties.push("attachments");
	}
	let answers =
		client.call(vec![Call::new("Email/get", json!({ "ids": [parent_id], "properties": properties }), "h")])?;
	let answer = answers.iter().find(|answer| answer.id == "h");
	if let Some(error) = answer.and_then(Answer::error_type) {
		return Err(SyncError::Jmap(JmapError::Protocol(format!("Email/get answered {error}"))));
	}
	let email = answer.and_then(|answer| answer.list().first());
	let headers = email.map(ParentHeaders::parse).unwrap_or_default();
	let (files, left_out) = match email {
		Some(email) if forward => carried_files(client, email, &store.limits()?)?,
		_ => (Vec::new(), Vec::new()),
	};
	let own = reply::own_addresses(context.db)?;
	let parent = reply::load_parent(context.db, &parent_id)?.map(|(parent, _, _)| parent).unwrap_or_default();
	let cc = reply::resolve(draft, &parent, &headers, &own);
	store.resolve(&draft.id, draft.in_reply_to.as_deref(), &draft.references, cc.as_deref(), &files)?;
	if let Some(cc) = cc {
		(context.notify)(SyncEvent::DomainNotice(NAME, json!({ "draft": draft.id, "cc": cc })));
	}
	if !files.is_empty() || !left_out.is_empty() {
		(context.notify)(SyncEvent::DomainNotice(
			NAME,
			json!({ "draft": draft.id, "attachments": files.len(), "leftOut": left_out }),
		));
	}
	Ok(())
}

/// The files a forward carries on, as the web does: each of the original's attachments, read from Kite and kept
/// with the draft, while they fit the limits; the names of those that do not.
fn carried_files(client: &JmapClient, email: &Value, limits: &Limits) -> Outcome<(Vec<NewAttachment>, Vec<String>)> {
	let mut files: Vec<NewAttachment> = Vec::new();
	let mut left_out = Vec::new();
	for part in email.get("attachments").and_then(Value::as_array).into_iter().flatten() {
		let text = |name: &str| part.get(name).and_then(Value::as_str);
		let Some(blob_id) = text("blobId") else { continue };
		let name = super::attachments::clean_name(text("name").unwrap_or_default());
		let content_type = text("type").unwrap_or("application/octet-stream").to_string();
		let size = part.get("size").and_then(Value::as_u64).unwrap_or(0);
		let sizes: Vec<u64> = files.iter().map(|file| file.bytes.len() as u64).collect();
		if limits.refusal(&sizes, &[size]).is_some() {
			left_out.push(name);
			continue;
		}
		let bytes = client.download(blob_id, &name, &content_type)?;
		if limits.refusal(&sizes, &[bytes.len() as u64]).is_some() {
			left_out.push(name);
			continue;
		}
		files.push(NewAttachment {
			name,
			content_type,
			bytes,
			inline: text("disposition") == Some("inline"),
			cid: text("cid").map(String::from),
		});
	}
	Ok((files, left_out))
}

/// The addresses of a typed list as JMAP takes them; entries that are not addresses stay only in the composer.
fn jmap_addresses(list: &str) -> Value {
	let (good, _) = parse_list(list);
	Value::Array(good.into_iter().map(|address| json!({ "name": address.name, "email": address.email })).collect())
}

/// The Email a draft is saved as.
pub fn email_object(draft: &Draft, files: &[Attachment]) -> Value {
	let from = super::parse_address(&draft.from)
		.unwrap_or(super::Address { name: String::new(), email: address_of(&draft.from) });
	let mut email = Map::new();
	email.insert("mailboxIds".into(), json!({ draft.drafts_mailbox(): true }));
	email.insert("keywords".into(), json!({ "$draft": true, "$seen": true }));
	email.insert("from".into(), json!([{ "name": from.name, "email": from.email }]));
	email.insert("to".into(), jmap_addresses(&draft.to));
	email.insert("cc".into(), jmap_addresses(&draft.cc));
	email.insert("bcc".into(), jmap_addresses(&draft.bcc));
	email.insert("subject".into(), json!(draft.subject));
	email.insert("messageId".into(), json!([draft.message_id]));
	if let Some(parent) = &draft.in_reply_to {
		email.insert("inReplyTo".into(), json!([parent]));
	}
	if !draft.references.is_empty() {
		email.insert("references".into(), json!(draft.references));
	}
	email.insert("textBody".into(), json!([{ "partId": "text", "type": "text/plain" }]));
	email.insert("htmlBody".into(), json!([{ "partId": "html", "type": "text/html" }]));
	email.insert("bodyValues".into(), json!({ "text": { "value": draft.text }, "html": { "value": draft.html } }));
	let parts: Vec<Value> = files.iter().filter_map(Attachment::email_part).collect();
	if !parts.is_empty() {
		email.insert("attachments".into(), Value::Array(parts));
	}
	Value::Object(email)
}

/// The destroy a save left to make (the action's `tidy`).
fn pending_tidy(action: &Action) -> Vec<String> {
	action
		.payload
		.get("tidy")
		.and_then(Value::as_array)
		.map(|ids| ids.iter().filter_map(Value::as_str).map(String::from).collect())
		.unwrap_or_default()
}

/// The copies a save replaces: what its query found (or, on a Kite that does not keep the Message-ID, the copy saved
/// before) and the message of Drafts the draft took over, never the new copy.
pub fn earlier_copies(
	draft: &Draft,
	server_id: &str,
	found: Vec<String>,
	replaces: Option<&str>,
	supports: bool,
) -> Vec<String> {
	let mut earlier = found;
	if !supports {
		earlier.extend(draft.server_id.clone());
	}
	earlier.extend(replaces.map(String::from));
	earlier.retain(|id| id != server_id);
	earlier.sort();
	earlier.dedup();
	earlier
}

/// The query that finds a draft's copies on Kite by its Message-ID.
fn copies_query(mailbox: &str, message_id: &str) -> Call {
	Call::new("Email/query", json!({ "filter": { "inMailbox": mailbox, "header": ["Message-ID", message_id] } }), "q")
}

/// One save's first request: the copies on Kite found by the Message-ID (when Kite keeps it), then the new version
/// created, and with files, the files the new copy holds (Kite leaves out an upload it no longer has). Nothing is
/// destroyed here: that waits for the create ([`tidy_request`]).
pub fn replace_request(draft: &Draft, files: &[Attachment], supports: bool) -> Vec<Call> {
	let mut calls = Vec::new();
	if supports {
		calls.push(copies_query(&draft.drafts_mailbox(), &draft.message_id));
	}
	calls.push(Call::new("Email/set", json!({ "create": { "d": email_object(draft, files) } }), "s"));
	if !files.is_empty() {
		calls.push(Call::new("Email/get", json!({ "ids": ["#d"], "properties": ["attachments"] }), "g"));
	}
	calls
}

/// A save's second request, once the new version exists: the earlier copies destroyed.
pub fn tidy_request(ids: &[String]) -> Vec<Call> {
	vec![Call::new("Email/set", json!({ "destroy": ids }), "x")]
}

/// Whether the message the draft took over (`replaces`) is gone after [`tidy_request`] (destroyed, or not found).
pub fn judge_tidy(answers: &[Answer], replaces: Option<&str>) -> bool {
	let Some(old) = replaces else { return true };
	answers.iter().find(|answer| answer.id == "x").is_some_and(|answer| {
		answer.strings("destroyed").iter().any(|id| id == old)
			|| answer.args.pointer(&format!("/notDestroyed/{old}/type")).and_then(Value::as_str) == Some("notFound")
	})
}

/// Destroys every copy of a deleted draft on Kite, and what a save left to destroy (`tidy`).
pub fn destroy_request(discarded: &Discarded, supports: bool, tidy: &[String]) -> Vec<Call> {
	let mut calls = Vec::new();
	if supports {
		calls.push(copies_query(&format!("{}~drafts", discarded.mailbox_id), &discarded.message_id));
		calls.push(Call::new("Email/set", json!({ "#destroy": result_ids("q", "Email/query") }), "s"));
	}
	let mut others: Vec<&str> =
		discarded.server_id.iter().chain(discarded.replaces.iter()).chain(tidy.iter()).map(String::as_str).collect();
	others.sort_unstable();
	others.dedup();
	if !others.is_empty() {
		calls.push(Call::new("Email/set", json!({ "destroy": others }), "x"));
	}
	calls
}

/// What a save's first request says.
#[derive(Debug, PartialEq, Eq)]
pub enum Saved {
	/// The new copy's id, the copies the query found before it (to destroy now), and whether it holds every file.
	Created { server_id: String, found: Vec<String>, complete: bool },
	/// Kite refused the draft: why, in its words. Nothing was destroyed.
	Refused(String),
}

/// Reads a save's first request, for a draft with `files` attachments.
pub fn judge_save(answers: &[Answer], files: usize) -> Saved {
	let set = answers.iter().find(|answer| answer.id == "s");
	let Some(set) = set else { return Saved::Refused("Kite did not answer the save".into()) };
	if set.name == "error" {
		return Saved::Refused(describe(&set.args));
	}
	if let Some(id) = set.args.pointer("/created/d/id").and_then(Value::as_str) {
		let found =
			answers.iter().find(|answer| answer.id == "q").map(|answer| answer.strings("ids")).unwrap_or_default();
		let held = answers
			.iter()
			.find(|answer| answer.id == "g")
			.and_then(|answer| answer.list().first().cloned())
			.and_then(|email| email.get("attachments").and_then(Value::as_array).map(Vec::len));
		// Only a list that holds fewer says a file is missing; no answer cannot tell.
		let complete = !matches!(held, Some(held) if held < files);
		return Saved::Created { server_id: id.to_string(), found, complete };
	}
	match set.args.pointer("/notCreated/d") {
		Some(error) => Saved::Refused(describe(error)),
		None => Saved::Refused("Kite did not save the draft".into()),
	}
}

/// A SetError or method error in plain words.
fn describe(error: &Value) -> String {
	if let Some(description) = error.get("description").and_then(Value::as_str).filter(|text| !text.is_empty()) {
		return description.to_string();
	}
	match error.get("type").and_then(Value::as_str) {
		Some("forbidden") => "Kite does not let this app save drafts here.".into(),
		Some("tooLarge") => "The draft is too large.".into(),
		Some("invalidProperties") => "Kite could not read this draft.".into(),
		Some(other) => format!("Kite refused the draft ({other})."),
		None => "Kite refused the draft.".into(),
	}
}

#[cfg(test)]
#[path = "sync_tests.rs"]
mod tests;
