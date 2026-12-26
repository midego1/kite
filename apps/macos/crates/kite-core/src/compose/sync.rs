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
//!   destroyed would, on an older Kite, run the destroy even when the create is refused, losing the version before.)
//!   The copies to destroy are written into the draft's row with the new version's id, in one write, and stay there until Kite
//!   confirms each gone (destroyed, or not found); what it refuses is tried again with the outbox's backoff and at the
//!   next start. A request whose answer was lost is simply made again, and whatever it left is found by the next
//!   save's query. On a Kite without [`crate::jmap::DRAFT_MESSAGE_ID`] the copy last saved is destroyed by its id
//!   instead.
//! - **Replies.** Before the first save of a reply or forward the headers of the message it answers are read
//!   ([`reply::HEADER_PROPERTIES`]); a reply all's Cc is filled in then, only while the draft still has the Cc it
//!   opened with, and the composer told (`DomainNotice("compose", {"draft", "cc", "opened"})`).
//! - **Refusals.** A draft Kite refuses keeps its text here; the composer says why (`{"draft", "error"}`), and the save
//!   is tried again with the outbox's backoff, given up after [`crate::outbox::MAX_ATTEMPTS`] (the next change tries
//!   again). A request that did not get through backs the task off without counting.
//!   A reply goes from the address the message answered was sent from; refused as `forbidden` (this user may no
//!   longer send as it), it takes the mailbox's own address and is saved again at once, and the composer is told
//!   (`{"draft", "from", "was"}`).
//! - **Deleting.** A deleted draft that Kite may hold is destroyed there the same way, then forgotten here once Kite
//!   confirmed every destroy. A create is claimed on the draft's row first ([`DraftStore::attempted`]), so a draft
//!   deleted before that claim never reaches Kite, and one deleted after it is destroyed there.
//! - **Sending** ([`super::send`]). A sent draft's action is due when its undo-send delay ends (it is saved at once,
//!   so Kite holds the version sent). Then the draft is claimed ([`DraftStore::claim_send`], which Undo can no longer
//!   win, and only for the send and version checked) before `EmailSubmission/set` leaves. A request that never reached
//!   Kite puts it back to wait. One whose answer was lost, or that Kite answered with `serverFail`, is never sent again:
//!   the copy handed to it is looked up by its id later, and the draft comes back to the person with what the check
//!   found (gone from Drafts: most likely sent; still there: maybe not), because Kite keeps no record of a send that
//!   could prove either. A refusal opens the draft again with why (`{"draft", "error", "reopen": true}`), and a send
//!   refused for bounced recipients says which (`"bounced"`). A sent draft is forgotten (`{"draft", "sent": true}`).
//!   Each of these is said once the draft's row says it, before the outbox is tidied.
//! - **What the composer offers** (`Identity/get`, the bounced list, the undo-send delay from the session read again)
//!   is read when the task starts and every [`REFRESH_EVERY`] seconds, or at once on `{"refresh": true}`;
//!   `DomainChanged("compose")` follows. A reading that fails is tried again after [`REFRESH_RETRY`] seconds, and the
//!   drafts' work goes on meanwhile.

use std::path::PathBuf;

use serde_json::{Map, Value, json};

use super::attachments::{Attachment, Limits, NewAttachment, megabytes};
use super::reply::{self, ParentHeaders};
use super::send::{self, Submitted, Verified};
use super::store::{Discarded, DraftStore, HeldSends, LeftOut};
use super::{Draft, Kind, NAME, SAVE_AFTER_MS, Sending, address_of, parse_list};
use crate::account::AuthError;
use crate::http::Request;
use crate::jmap::{Answer, Call, DRAFT_MESSAGE_ID, JmapClient, JmapError, origin_of, result_ids, send_authorized};
use crate::outbox::{Action, Outbox};
use crate::sync::{DomainContext, DomainSync, Outcome, SyncError, SyncEvent};

/// The outbox kind of a draft's waiting save (or deletion on Kite).
pub const SAVE: &str = "compose.save";

/// Seconds between readings of what the composer offers (identities, bounced list, undo delay).
pub const REFRESH_EVERY: i64 = 30 * 60;
/// Seconds before a reading of what the composer offers that failed is tried again.
pub const REFRESH_RETRY: i64 = 60;
/// Seconds before a send whose answer was lost is checked.
const VERIFY_AFTER: i64 = 15;
/// Checks of a lost send's outcome before the draft is given back to the person (fewer than the outbox's
/// [`crate::outbox::MAX_ATTEMPTS`], so the action is never dropped with the send unsettled).
const VERIFY_TRIES: i64 = 4;

/// The sign-in is over (the engine shows sign-in), as opposed to one that cannot be renewed just now, which is tried
/// again like any request that did not get through.
fn signed_out(error: &JmapError) -> bool {
	matches!(error, JmapError::Auth(AuthError::SignedOut(_)) | JmapError::Status(401, _))
}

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

/// Signing out waits for the sends held here: every waiting send leaves now, not at the end of its undo delay.
pub fn send_now_command() -> Value {
	json!({ "send_now": true })
}

/// Signing out discards the sends held here (`true`; `false` once it stopped): a send that never reached Kite is
/// taken back instead of waiting for the engine's next try. Kept only while the engine runs.
pub fn discard_sends_command(discard: bool) -> Value {
	json!({ "discard_sends": discard })
}

/// What the task tells once, before it first runs: the sends held in its drafts as it starts, before it can send any
/// (one closed during its undo delay when the app quit goes now). The app says so once ([`held_at_start`]).
fn held_notice(held: &HeldSends) -> Value {
	json!({ "heldAtStart": { "waiting": held.waiting, "unsettled": held.unsettled } })
}

/// The sends held as the task started, from its notice; None for any other notice.
pub fn held_at_start(notice: &Value) -> Option<HeldSends> {
	let held = notice.get("heldAtStart")?;
	let ids = |key: &str| -> Vec<String> {
		held.get(key)
			.and_then(Value::as_array)
			.map(|ids| ids.iter().filter_map(Value::as_str).map(String::from).collect())
			.unwrap_or_default()
	};
	Some(HeldSends { waiting: ids("waiting"), unsettled: ids("unsettled") })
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
	/// Signing out discards the sends ([`discard_sends_command`]).
	discarding: bool,
	/// The sends held as it started were told ([`held_at_start`]).
	told_held: bool,
}

impl ComposeSync {
	/// The task for the drafts kept at `path` (`drafts.sqlite` in the account's folder).
	pub fn new(path: PathBuf) -> ComposeSync {
		ComposeSync { path, store: None, refreshed_at: None, discarding: false, told_held: false }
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
		// Before anything can be sent: what was held here when the task started (with no connection too).
		if !self.told_held {
			let held = self.store()?.held_sends()?;
			(context.notify)(SyncEvent::DomainNotice(NAME, held_notice(&held)));
			self.told_held = true;
		}
		let Some(client) = context.client else { return Ok(false) };
		if self.refreshed_at.is_none_or(|at| context.now - at >= REFRESH_EVERY) {
			let store = self.store()?;
			match refresh_offers(store, client, context) {
				Ok(()) => {
					self.refreshed_at = Some(context.now);
					return Ok(true);
				}
				// Signed out: the engine's to handle.
				Err(SyncError::Jmap(error)) if signed_out(&error) => return Err(error.into()),
				// Tried again on its own schedule; a due save or send does not wait for it.
				Err(error) => {
					eprintln!("kite-sync: compose: what the composer offers: {error}");
					self.refreshed_at = Some(context.now - REFRESH_EVERY + REFRESH_RETRY);
				}
			}
		}
		let ready = context.outbox.ready(NAME, context.now)?;
		let Some(action) = ready.into_iter().find(|action| action.kind == SAVE) else { return Ok(false) };
		let discarding = self.discarding;
		let store = self.store()?;
		run(store, client, context, &action, discarding)?;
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
		} else if let Some(discard) = command.get("discard_sends").and_then(Value::as_bool) {
			self.discarding = discard;
		} else if command.get("send_now").is_some() {
			for id in self.store()?.send_now(now * 1000)? {
				schedule(context.outbox, &id, now, now)?;
			}
		}
		Ok(())
	}
}

/// Reads the undo-send delay (from the session read again: it is the person's setting, which can change while this
/// client stays connected), the identities and the bounced list into the store, then tells the composers. A
/// connection problem is an error, which [`ComposeSync::step`] tries again after [`REFRESH_RETRY`]; anything else is
/// logged and tried again at the next refresh. Neither holds up saving and sending. What was stored before a failure is
/// said all the same, so an open composer checks Send against the identities stored.
fn refresh_offers(store: &DraftStore, client: &JmapClient, context: &DomainContext<'_>) -> Outcome<()> {
	let mut stored = false;
	let read = read_offers(store, client, &mut stored);
	if stored {
		(context.notify)(SyncEvent::DomainChanged(NAME));
	}
	read
}

/// [`refresh_offers`]'s reading: `stored` is set once anything was written to the store.
fn read_offers(store: &DraftStore, client: &JmapClient, stored: &mut bool) -> Outcome<()> {
	let facts = match client.compose_facts() {
		Ok(facts) => facts,
		Err(error) if error.is_transient() || matches!(error, JmapError::Auth(_)) => return Err(error.into()),
		Err(error) => {
			eprintln!("kite-sync: compose: the session: {error}");
			client.session.compose.clone()
		}
	};
	let undo = facts.as_ref().map_or(super::DEFAULT_UNDO_SEND_SECONDS, |facts| i64::from(facts.undo_send_seconds));
	store.set_undo_send_seconds(undo)?;
	store.set_limits(&Limits::of(facts.as_ref(), client.session.max_size_upload))?;
	*stored = true;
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
fn run(
	store: &DraftStore,
	client: &JmapClient,
	context: &DomainContext<'_>,
	action: &Action,
	discarding: bool,
) -> Outcome<()> {
	let id = &action.entity_id;
	let supports = client.session.capabilities.iter().any(|name| name == DRAFT_MESSAGE_ID);
	if let Some(discarded) = store.discarded(id)? {
		// A deletion has tries of its own: refusals counted while it was a save do not use them up.
		let deleting = json!({ "deleting": true });
		let action = &if action.payload == deleting {
			action.clone()
		} else {
			context.outbox.restart(action, &deleting)?;
			Action { attempts: 0, payload: deleting, ..action.clone() }
		};
		let calls = destroy_request(&discarded, supports);
		// Nothing to name (a Kite without the Message-ID lookup, whose only create answer was lost): no request can
		// find that copy, so there is nothing to wait for.
		if calls.is_empty() || all_gone(&client.call(calls.clone())?, &calls) {
			store.forget(id)?;
			context.outbox.done(&[action])?;
		} else {
			// Kept: tried again with the outbox's backoff, and at the next start after that.
			context.outbox.refused(&[action], "Kite did not delete every copy of this draft", context.now)?;
		}
		return Ok(());
	}
	let tidy = store.tidy(id)?;
	if !tidy.is_empty()
		&& let Err(error) = tidy_now(store, client, id, &tidy)
	{
		return tidy_failed(store, context, action, id, error);
	}
	let mut unreadable = Vec::new();
	if store.get(id)?.is_some_and(|draft| !draft.resolved) {
		let Some(mut draft) = store.get(id)? else { return Ok(()) };
		let last_try = action.attempts + 1 >= crate::outbox::MAX_ATTEMPTS;
		match resolve(store, client, context, &mut draft, last_try)? {
			Resolving::Done => {}
			Resolving::Failed(reason) => return file_failed(store, context, action, &draft, &reason),
			Resolving::LeftOut(names) => unreadable = names,
		}
	}
	// As written now: resolving may have counted a new Cc, or files carried over.
	let Some(draft) = store.get(id)? else {
		context.outbox.drop_actions(&[action])?;
		return Ok(());
	};
	// Left out after their tries: a send waiting for them goes only once the person has seen that (given back as the
	// draft is now, so the check that it is still that send holds).
	if !unreadable.is_empty() && draft.sending == Sending::Waiting {
		let them = if unreadable.len() == 1 { "it" } else { "them" };
		let reason =
			format!("Not carried over, Kite would not hand {them} over: {}. {NOT_SENT}", unreadable.join(", "));
		return wait_refused(store, context, action, &draft, &reason);
	}
	match draft.sending {
		// The app stopped while the request was out: its answer is lost.
		Sending::Out => {
			store.set_sending(id, Sending::Unknown)?;
			return verify(store, client, context, action, &draft);
		}
		Sending::Unknown => return verify(store, client, context, action, &draft),
		Sending::No | Sending::Waiting => {}
	}
	let replaces = store.replaces(id)?;
	let takes_over = replaces.is_some() && draft.server_id.is_none();
	if !draft.unsaved() && !takes_over {
		return settle(store, client, context, action, id, discarding);
	}
	if !store.attempted(id)? {
		// Deleted meanwhile: the next run destroys whatever Kite holds instead.
		context.outbox.postpone(&[action], "", context.now, 0)?;
		return Ok(());
	}
	let (saved, answers) = match upload(store, client, &draft)? {
		Uploaded::Ready(files) => {
			let answers = client.call(replace_request(&draft, &files, supports))?;
			(judge_save(&answers, files.len()), answers)
		}
		Uploaded::Refused(reason) => (Saved::Refused(reason), Vec::new()),
		Uploaded::Failed(reason) => return file_failed(store, context, action, &draft, &reason),
	};
	match saved {
		Saved::Created { server_id, found, complete } => {
			// The lookup failed while the create went through: asked again on its own, so copies a lost answer left
			// are still found (the one saved before is destroyed by its id either way).
			let found = match found {
				Some(found) => found,
				None if supports => lookup_copies(client, &draft).unwrap_or_default(),
				None => Vec::new(),
			};
			let earlier = earlier_copies(&draft, &server_id, found, replaces.as_deref());
			// The new id and the copies it replaces in one write: a crash after it still destroys them. A copy
			// without all its files stays on Kite until the next save replaces it, but does not count.
			store.saved(id, if complete { draft.revision } else { draft.saved_revision }, &server_id, &earlier)?;
			// Said once it is written, before the copies are tidied: a tidy that fails still leaves it saved.
			if complete {
				(context.notify)(SyncEvent::DomainNotice(NAME, json!({ "draft": id, "saved": draft.revision })));
			}
			if !earlier.is_empty()
				&& let Err(error) = tidy_now(store, client, id, &earlier)
			{
				return tidy_failed(store, context, action, id, error);
			}
			if !complete {
				store.forget_blobs(id)?;
				return refuse(store, context, action, &draft, LOST_UPLOAD);
			}
			settle(store, client, context, action, id, discarding)?;
		}
		Saved::LostUpload => {
			store.forget_blobs(id)?;
			refuse(store, context, action, &draft, LOST_UPLOAD)?;
		}
		Saved::Refused(_)
			if draft.sending != Sending::Waiting && from_refused(&answers) && own_from(store, context, &draft)? =>
		{
			// Saved again at once, from the mailbox's own address.
			context.outbox.postpone(&[action], "", context.now, 0)?;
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
		return wait_refused(store, context, action, draft, reason);
	}
	store.set_error(&draft.id, Some(reason))?;
	context.outbox.refused(&[action], reason, context.now)?;
	(context.notify)(SyncEvent::DomainNotice(NAME, json!({ "draft": draft.id, "error": reason })));
	Ok(())
}

/// Kite no longer has a file that was uploaded before (it refused the draft, or an older Kite saved it without the
/// file): each file goes up again.
pub const LOST_UPLOAD: &str =
	"Kite no longer had an attachment of this draft. It is uploaded again with the next save.";

/// A draft's files, ready to be named by a save.
enum Uploaded {
	Ready(Vec<Attachment>),
	/// A file Kite will not take, in plain words.
	Refused(String),
	/// Kite answered a file's upload with an error of its own (busy, a server error), in plain words: this draft
	/// waits, not every other one.
	Failed(String),
}

/// A file of this draft that Kite answered with an error of its own (an upload it failed, a forward's original it
/// would not hand over): only this draft waits, with the outbox's backoff, and the person is told why. A send is
/// given back once it has used its tries. No connection, or a sign-in Kite refused, is not this: every draft would
/// fail alike, and the engine backs the task off.
fn file_failed(
	store: &DraftStore,
	context: &DomainContext<'_>,
	action: &Action,
	draft: &Draft,
	reason: &str,
) -> Outcome<()> {
	let last = action.attempts + 1 >= crate::outbox::MAX_ATTEMPTS;
	if draft.sending == Sending::Waiting && last {
		return wait_refused(store, context, action, draft, &format!("{reason} {FILES_KEPT_FAILING}"));
	}
	// The outbox gives the save up with this try: the next change, or the next start, tries again.
	let reason = format!("{reason} {}", if last { TRIED_AT_NEXT_CHANGE } else { "It is tried again." });
	store.set_error(&draft.id, Some(&reason))?;
	context.outbox.refused(&[action], &reason, context.now)?;
	(context.notify)(SyncEvent::DomainNotice(NAME, json!({ "draft": draft.id, "error": reason })));
	Ok(())
}

/// Added to why a send was given back.
const NOT_SENT: &str = "It was not sent. Try sending it again.";

/// Added to why a send whose file kept failing was given back. A send without files waits for Kite as long as it
/// takes, because a request that did not get through is never counted; a file Kite answers with an error of its own
/// may be this draft's alone (a forward's original Kite will not hand over), so after about twenty minutes of
/// tries ([`crate::outbox::MAX_ATTEMPTS`]) the send is handed back rather than held without end, and says so.
const FILES_KEPT_FAILING: &str =
	"Kite kept failing to take its files for about twenty minutes, so it was not sent. Try sending it again.";

/// Added to why a draft's file kept failing once the outbox stopped trying.
const TRIED_AT_NEXT_CHANGE: &str = "It is tried again when you change the draft, or when the app starts again.";

/// A file request Kite answered with an error of its own: a status other than a refused sign-in.
fn kite_failed(error: &JmapError) -> Option<u16> {
	match error {
		JmapError::Status(status, _) if *status != 401 => Some(*status),
		_ => None,
	}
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
			Err(JmapError::Status(status, _)) if !(status == 429 || status >= 500) && status != 401 => {
				return Ok(Uploaded::Refused(format!("Kite refused the attachment {} ({status}).", file.name)));
			}
			Err(error) => match kite_failed(&error) {
				Some(status) => {
					let reason = format!("Kite could not take the attachment {} ({status}).", file.name);
					return Ok(Uploaded::Failed(reason));
				}
				None => return Err(error.into()),
			},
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
	discarding: bool,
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
	if !store.claim_send(id, draft.send_at, draft.revision)? {
		// Undone meanwhile, maybe changed and sent again: the next run reads the draft as it is now, a draft being
		// written (whose next change saves it) or a send with its own time and version.
		context.outbox.postpone(&[action], "", context.now, 0)?;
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
		// Nothing reached Kite, and signing out discards the sends: taken back, never tried again.
		if discarding && store.drop_send(id)? {
			context.outbox.done(&[action])?;
			return Ok(());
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
			(context.notify)(SyncEvent::DomainNotice(
				NAME,
				json!({ "draft": id, "error": reason, "bounced": addresses, "reopen": true }),
			));
			(context.notify)(SyncEvent::DomainChanged(NAME));
			context.outbox.done(&[action])?;
			Ok(())
		}
		Submitted::Refused(reason) => send_failed(store, context, action, id, &reason),
		Submitted::Unknown => {
			store.set_sending(id, Sending::Unknown)?;
			context.outbox.postpone(&[action], "the send's answer did not say", context.now, VERIFY_AFTER)?;
			Ok(())
		}
	}
}

/// After an answer that did not say: looks for the copy handed to the send, and gives the draft back with what that
/// found. Never sends, and never forgets the draft: neither finding proves the outcome. The copy gone gives it back at
/// once; the copy still there is looked for again (Kite takes it out of Drafts only once its send returned, which for
/// a connected account can take minutes), as is an answer that cannot tell or a check that fails (but for a sign-in
/// that ended), up to [`VERIFY_TRIES`] checks of its own: the tries the save used before do not count.
fn verify(
	store: &DraftStore,
	client: &JmapClient,
	context: &DomainContext<'_>,
	action: &Action,
	draft: &Draft,
) -> Outcome<()> {
	let checking = json!({ "checking": true });
	let action = &if action.payload == checking {
		action.clone()
	} else {
		context.outbox.restart(action, &checking)?;
		Action { attempts: 0, payload: checking, ..action.clone() }
	};
	let last = action.attempts + 1 >= VERIFY_TRIES;
	let Some(server_id) = draft.server_id.as_deref() else {
		return send_failed(store, context, action, &draft.id, send::MAY_NOT_HAVE_BEEN_SENT);
	};
	let answers = match client.call(send::verify_request(server_id)) {
		Ok(answers) => answers,
		Err(error) if signed_out(&error) => return Err(error.into()),
		// A sign-in that cannot be renewed now (no connection, the Keychain) counts as a check that could not tell.
		Err(_) if last => return send_failed(store, context, action, &draft.id, send::MAY_NOT_HAVE_BEEN_SENT),
		Err(error) => {
			context.outbox.refused(&[action], &error.to_string(), context.now)?;
			return Err(error.into());
		}
	};
	match send::judge_verify(&answers, server_id) {
		Verified::Gone => {
			store.send_gone(&draft.id, send::PROBABLY_SENT)?;
			given_back(context, action, &draft.id, send::PROBABLY_SENT)
		}
		Verified::Still | Verified::Unknown if last => {
			send_failed(store, context, action, &draft.id, send::MAY_NOT_HAVE_BEEN_SENT)
		}
		Verified::Still => {
			context.outbox.refused(
				&[action],
				"Kite still has the draft: its send may still be running",
				context.now,
			)?;
			Ok(())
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
	(context.notify)(SyncEvent::DomainNotice(NAME, json!({ "draft": id, "sent": true })));
	context.outbox.done(&[action])?;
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
	given_back(context, action, id, reason)
}

/// A waiting send that cannot go (its save refused, an earlier copy Kite keeps) is given back with why, only when it
/// is still the send that was read (`draft`): one that Undo took back meanwhile, maybe sent again, is not, and the
/// next run reads it as it is now.
fn wait_refused(
	store: &DraftStore,
	context: &DomainContext<'_>,
	action: &Action,
	draft: &Draft,
	reason: &str,
) -> Outcome<()> {
	if !store.send_failed_for(&draft.id, draft.send_at, draft.revision, reason)? {
		context.outbox.postpone(&[action], "", context.now, 0)?;
		return Ok(());
	}
	given_back(context, action, &draft.id, reason)
}

/// Says a draft given back (its row says so already), then tidies the outbox: a failing tidy never keeps the person
/// from hearing it.
fn given_back(context: &DomainContext<'_>, action: &Action, id: &str, reason: &str) -> Outcome<()> {
	(context.notify)(SyncEvent::DomainNotice(NAME, json!({ "draft": id, "error": reason, "reopen": true })));
	context.outbox.done(&[action])?;
	Ok(())
}

/// Kite refused the draft's From itself: a `forbidden` SetError whose description is about the address (Kite's
/// "Sender address does not match the selected mailbox", or a connected account's "choose another From"). A method
/// error (a scope this app lacks) and a refusal of the mailbox itself (no permission to send from it) are not: another
/// From would not help.
pub fn from_refused(answers: &[Answer]) -> bool {
	let Some(set) = answers.iter().find(|answer| answer.id == "s" && answer.name != "error") else { return false };
	let Some(error) = set.args.pointer("/notCreated/d") else { return false };
	let description = error.get("description").and_then(Value::as_str).unwrap_or_default();
	error.get("type").and_then(Value::as_str) == Some("forbidden")
		&& (description.contains("address") || description.contains("From"))
}

/// Kite refused the draft as `forbidden`: when its From is not the mailbox's own address (a reply goes from the
/// address the message answered was sent from, which Kite may no longer let this user send as), it takes the
/// mailbox's address instead, and the composer is told. Answers whether it did.
fn own_from(store: &DraftStore, context: &DomainContext<'_>, draft: &Draft) -> Outcome<bool> {
	use rusqlite::OptionalExtension as _;
	let mailbox: Option<(String, String)> = context
		.db
		.query_row("SELECT name, address FROM mailbox WHERE id = ?1", [&draft.mailbox_id], |row| {
			Ok((row.get(0)?, row.get(1)?))
		})
		.optional()?;
	let Some((name, address)) = mailbox else { return Ok(false) };
	if address.is_empty() || crate::compose::address_of(&draft.from).eq_ignore_ascii_case(&address) {
		return Ok(false);
	}
	let own = crate::compose::Address { name: name.trim().to_string(), email: address }.display();
	if !store.set_from(&draft.id, &draft.from, &own)? {
		return Ok(false);
	}
	(context.notify)(SyncEvent::DomainNotice(NAME, json!({ "draft": draft.id, "from": own, "was": draft.from })));
	Ok(true)
}

/// What is left of a draft's work once Kite holds its newest version: a version written meanwhile (saved after the
/// usual pause), a delete meanwhile (made now), earlier copies Kite did not confirm gone (tried again with the
/// outbox's backoff), or nothing.
fn settle(
	store: &DraftStore,
	client: &JmapClient,
	context: &DomainContext<'_>,
	action: &Action,
	id: &str,
	discarding: bool,
) -> Outcome<()> {
	match store.get(id)? {
		Some(now) if now.unsaved() => context.outbox.postpone(&[action], "", context.now, save_after())?,
		None if store.discarded(id)?.is_some() => context.outbox.postpone(&[action], "", context.now, 0)?,
		// A send waits for these too, and is given back when Kite never lets them go.
		Some(now)
			if now.sending == Sending::Waiting
				&& action.attempts + 1 >= crate::outbox::MAX_ATTEMPTS
				&& !store.tidy(id)?.is_empty() =>
		{
			return wait_refused(store, context, action, &now, EARLIER_COPY_KEPT);
		}
		_ if !store.tidy(id)?.is_empty() => {
			context.outbox.refused(&[action], "Kite kept an earlier copy of this draft", context.now)?;
		}
		// Only now: the check after a lost send answer looks for the draft's copies in Drafts.
		Some(now) if now.sending == Sending::Waiting => {
			return submit(store, client, context, action, &now, discarding);
		}
		_ => context.outbox.done(&[action])?,
	}
	Ok(())
}

/// Why a send waiting for an earlier copy to go was given back.
pub const EARLIER_COPY_KEPT: &str =
	"Kite kept an earlier copy of this draft, so it was not sent. Try sending it again.";

/// The request destroying earlier copies failed as a whole. For a send waiting on them, an answer Kite gave (a server
/// error, one it could not read) counts as a refusal does, so a Kite that keeps failing gives the draft back after
/// [`crate::outbox::MAX_ATTEMPTS`]; no connection (as for the send itself) and anything else backs the engine off
/// without counting.
fn tidy_failed(
	store: &DraftStore,
	context: &DomainContext<'_>,
	action: &Action,
	id: &str,
	error: SyncError,
) -> Outcome<()> {
	let answered = matches!(&error, SyncError::Jmap(JmapError::Status(status, _)) if *status != 401)
		|| matches!(&error, SyncError::Jmap(JmapError::Protocol(_)));
	let Some(draft) = store.get(id)?.filter(|draft| answered && draft.sending == Sending::Waiting) else {
		return Err(error);
	};
	if action.attempts + 1 >= crate::outbox::MAX_ATTEMPTS {
		return wait_refused(store, context, action, &draft, EARLIER_COPY_KEPT);
	}
	context.outbox.refused(&[action], &error.to_string(), context.now)?;
	Err(error)
}

/// Destroys `ids` (earlier copies) on Kite; what it does not confirm gone stays in the draft's row.
fn tidy_now(store: &DraftStore, client: &JmapClient, id: &str, ids: &[String]) -> Outcome<()> {
	let answers = client.call(tidy_request(ids))?;
	store.tidied(id, ids, &still_there(&answers, ids))?;
	Ok(())
}

/// How reading the message a reply or forward answers went.
enum Resolving {
	Done,
	/// Kite would not hand over one of the original's files (a server error, a refusal other than "gone"), in plain
	/// words: the draft is not filled in yet, and is tried again with the outbox's backoff.
	Failed(String),
	/// Filled in, after its last try, without the files Kite would not hand over (named).
	LeftOut(Vec<String>),
}

/// Reads the headers of the message a reply or forward answers, and fills them in. On its `last_try`, a forward's
/// file Kite will not hand over is left out (the person is told) rather than holding the draft any longer.
fn resolve(
	store: &DraftStore,
	client: &JmapClient,
	context: &DomainContext<'_>,
	draft: &mut Draft,
	last_try: bool,
) -> Outcome<Resolving> {
	let Some(parent_id) = draft.parent_id.clone() else {
		store.resolve(&draft.id, None, &[], None, &[])?;
		draft.resolved = true;
		return Ok(Resolving::Done);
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
	let carried = match email {
		Some(email) if forward => {
			let held: Vec<u64> = store.attachments(&draft.id)?.iter().map(|file| file.size).collect();
			match carried_files(client, email, &store.limits()?, held, last_try)? {
				Ok(carried) => carried,
				Err(reason) => return Ok(Resolving::Failed(reason)),
			}
		}
		_ => Carried::default(),
	};
	let own = reply::own_addresses(context.db)?;
	let parent = reply::load_parent(context.db, &parent_id)?.map(|(parent, _, _)| parent).unwrap_or_default();
	let cc = reply::resolve(draft, &parent, &headers, &own);
	// Files the person added meanwhile may take the room (the store measures again, in its write); what is left out is
	// kept with the draft, so a composer opened later says so too.
	let resolved = store.resolve_leaving_out(
		&draft.id,
		draft.in_reply_to.as_deref(),
		&draft.references,
		cc.as_ref().map(|cc| (cc.cc.as_str(), cc.opened.as_str())),
		&carried.files,
		carried.left_out,
	)?;
	draft.resolved = true;
	if let Some(cc) = cc.filter(|_| resolved.cc) {
		// `opened`: the composer shows it only while it still has that Cc.
		(context.notify)(SyncEvent::DomainNotice(NAME, json!({ "draft": draft.id, "cc": cc.cc, "opened": cc.opened })));
	}
	if resolved.carried > 0 || !resolved.left_out.is_empty() {
		let mut notice = resolved.left_out.json();
		notice["draft"] = json!(draft.id);
		notice["attachments"] = json!(resolved.carried);
		(context.notify)(SyncEvent::DomainNotice(NAME, notice));
	}
	let unreadable = resolved.left_out.unreadable;
	Ok(if unreadable.is_empty() { Resolving::Done } else { Resolving::LeftOut(unreadable) })
}

/// What a forward carries on of the original's files, and the names of those it leaves out, by why.
#[derive(Default)]
struct Carried {
	files: Vec<NewAttachment>,
	left_out: LeftOut,
}

/// The files a forward carries on, as the web does: each of the original's attachments, read from Kite and kept
/// with the draft, while they fit the limits beside the files the draft holds (`held`, their sizes); the names of
/// those that do not, or that Kite no longer has. A file Kite answers with an error of its own fails the whole read
/// (in plain words), unless this is the `last_try`, when it is left out instead.
fn carried_files(
	client: &JmapClient,
	email: &Value,
	limits: &Limits,
	held: Vec<u64>,
	last_try: bool,
) -> Outcome<Result<Carried, String>> {
	let mut carried = Carried::default();
	let files = &mut carried.files;
	for part in email.get("attachments").and_then(Value::as_array).into_iter().flatten() {
		let text = |name: &str| part.get(name).and_then(Value::as_str);
		let Some(blob_id) = text("blobId") else { continue };
		let name = super::attachments::clean_name(text("name").unwrap_or_default());
		let content_type = text("type").unwrap_or("application/octet-stream").to_string();
		let size = part.get("size").and_then(Value::as_u64).unwrap_or(0);
		let sizes: Vec<u64> = held.iter().copied().chain(files.iter().map(|file| file.bytes.len() as u64)).collect();
		if limits.refusal(&sizes, &[size]).is_some() {
			carried.left_out.too_large.push(name);
			continue;
		}
		// Read no further than one file may be: the size Kite listed is not trusted with the memory.
		// An original Kite no longer has (deleted meanwhile) is left out, so the forward still gets the rest and says
		// so; one Kite answers with another error holds only this draft, tried again with the outbox's backoff, and
		// no connection backs the engine off.
		let bytes = match client.download(blob_id, &name, &content_type, limits.per_file()) {
			Ok(Some(bytes)) => bytes,
			// Larger than one file may be, whatever Kite listed.
			Ok(None) => {
				carried.left_out.too_large.push(name);
				continue;
			}
			Err(JmapError::Status(404 | 410, _)) => {
				carried.left_out.gone.push(name);
				continue;
			}
			Err(error) => match kite_failed(&error) {
				Some(_) if last_try => {
					carried.left_out.unreadable.push(name);
					continue;
				}
				Some(status) => {
					return Ok(Err(format!("Kite would not hand over {name} from the original ({status}).")));
				}
				None => return Err(error.into()),
			},
		};
		if limits.refusal(&sizes, &[bytes.len() as u64]).is_some() {
			carried.left_out.too_large.push(name);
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
	Ok(Ok(carried))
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

/// The copies a save replaces: what its query found, the copy saved before (by its id: the query may have failed,
/// or Kite may not keep the Message-ID) and the message of Drafts the draft took over, never the new copy.
pub fn earlier_copies(draft: &Draft, server_id: &str, found: Vec<String>, replaces: Option<&str>) -> Vec<String> {
	let mut earlier = found;
	earlier.extend(draft.server_id.clone());
	earlier.extend(replaces.map(String::from));
	earlier.retain(|id| id != server_id);
	earlier.sort();
	earlier.dedup();
	earlier
}

/// A draft's copies on Kite, found by its Message-ID alone; None when Kite did not answer it.
fn lookup_copies(client: &JmapClient, draft: &Draft) -> Option<Vec<String>> {
	let answers = client.call(vec![copies_query(&draft.drafts_mailbox(), &draft.message_id)]).ok()?;
	answers.iter().find(|answer| answer.id == "q" && answer.error_type().is_none()).map(|answer| answer.strings("ids"))
}

/// The query that finds a draft's copies on Kite by its Message-ID.
fn copies_query(mailbox: &str, message_id: &str) -> Call {
	Call::new("Email/query", json!({ "filter": { "inMailbox": mailbox, "header": ["Message-ID", message_id] } }), "q")
}

/// One save's first request: the copies on Kite found by the Message-ID (when Kite keeps it), then the new version
/// created, and with files, the files the new copy holds (an older Kite leaves out an upload it no longer has). Nothing is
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

/// The ids of a [`tidy_request`] Kite did not confirm gone (destroyed, or not found): all of them when it answered
/// with an error.
pub fn still_there(answers: &[Answer], ids: &[String]) -> Vec<String> {
	let Some(answer) = answers.iter().find(|answer| answer.id == "x" && answer.name != "error") else {
		return ids.to_vec();
	};
	let destroyed = answer.strings("destroyed");
	ids.iter().filter(|id| !destroyed.contains(id) && !not_found(answer, id)).cloned().collect()
}

fn not_found(answer: &Answer, id: &str) -> bool {
	answer.args.get("notDestroyed").and_then(|failed| failed.get(id)).and_then(|error| error.get("type"))
		== Some(&json!("notFound"))
}

/// Whether every call of a deleted draft's [`destroy_request`] was answered and nothing it named is left on Kite.
pub fn all_gone(answers: &[Answer], calls: &[Call]) -> bool {
	calls.iter().all(|call| {
		let Some(answer) = answers.iter().find(|answer| answer.id == call.id) else { return false };
		if answer.name == "error" {
			return false;
		}
		match answer.args.get("notDestroyed").and_then(Value::as_object) {
			Some(failed) => failed.keys().all(|id| not_found(answer, id)),
			None => true,
		}
	})
}

/// Destroys every copy of a deleted draft on Kite, and what a save left to destroy (`tidy`).
pub fn destroy_request(discarded: &Discarded, supports: bool) -> Vec<Call> {
	let mut calls = Vec::new();
	if supports {
		calls.push(copies_query(&format!("{}~drafts", discarded.mailbox_id), &discarded.message_id));
		calls.push(Call::new("Email/set", json!({ "#destroy": result_ids("q", "Email/query") }), "s"));
	}
	let mut others: Vec<&str> = discarded
		.server_id
		.iter()
		.chain(discarded.replaces.iter())
		.chain(discarded.tidy.iter())
		.map(String::as_str)
		.collect();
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
	/// The new copy's id, the copies the query found before it (to destroy now; None when the query failed or was
	/// not asked), and whether it holds every file.
	Created { server_id: String, found: Option<Vec<String>>, complete: bool },
	/// Kite no longer has a file the draft names, and saved nothing.
	LostUpload,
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
		let found = answers
			.iter()
			.find(|answer| answer.id == "q" && answer.error_type().is_none())
			.map(|answer| answer.strings("ids"));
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
		Some(error) if error.get("type").and_then(Value::as_str) == Some("blobNotFound") => Saved::LostUpload,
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
