//! The calendar's sync task (PLAN.md 7.3), run by the account's engine like every module's ([`DomainSync`]).
//!
//! - **The window.** The first sync reads the change log's state first (`GET /api/calendar/changes` without
//!   `since`, B9) and then every event from a year back to two years ahead in one request (`/api/calendar/events`;
//!   a series comes whole however long ago it began). A change between the two is in the log after that state, so
//!   the next check gets it again: nothing is missed.
//! - **Changes.** Each check reads the log from the state held (`?since=`), a page at a time while it says
//!   `hasMore`, and writes each page with its new state in one transaction. When the log cannot answer (410
//!   `cannotCalculateChanges`: older than the log, or a restore) or the server has none (409, before its database
//!   update), the window is read in full again and compared row by row by a hash of the whole row; what the answer
//!   lacks is deleted. The window is also read again once it has slid a month.
//! - **When.** At once when the Agenda opens, when the realtime socket says the calendar changed (`module_changed`),
//!   and on a sync asked for (waking, the network back); otherwise at a poll, every 60 s while the Agenda is on screen
//!   and no socket is open, else every 15 minutes (the reminders of A2 want it fresh).
//! - **Outside the window.** A month the person browses to beyond it is fetched once asked for (`fetch`), and kept
//!   with the range in the state, until the next full read.
//!
//! - **Reading in parts.** A full read asks for the window half a year at a time, starting with the half year around
//!   today, one request per step: mail's own work goes on between them (a three-year read in one request held it up
//!   for as long as the request took). What is held and was in none of the answers is deleted at the end.
//! - **Writing** (A2, [`super::write`]): a change is made here at once, in one transaction, and queued in the outbox
//!   (`calendar.create`, `calendar.update`, `calendar.occurrence`, `calendar.delete`), which this task sends before
//!   anything else, one action per step. Until the server has taken every change of an event, the sync leaves that
//!   event's local copy alone; the server's answer to the last one replaces it. A retry carries the same ids, so the
//!   server answers it with what the first made (`replayed`). The answers it acts on: `ID_TAKEN` (a new id), the
//!   event gone (it goes here too, with its waiting changes, and the person is told), the occurrence gone (done), a
//!   refused invitation (saved without, and told), a 404 without a code (the session is read again).
//! - **Undo.** A change made with a token can be undone: before it is sent by dropping it and putting the rows back,
//!   after by the opposite change where there is one (an event made is deleted, an edit is changed back, a deleted
//!   event is made again with its id).
//! - **Gone.** When the session no longer offers the calendar (turned off, or its scope refused), everything held
//!   here goes, waiting changes too ([`DomainSync::forget`]).
//!
//! The view tells it what it needs with commands (`calendar::sync::visible`, `fetch`, `refresh`, `write`, `undo`,
//! `resend`); it answers with `SyncEvent::DomainChanged("calendar")` after every write and
//! `SyncEvent::DomainNotice("calendar", ..)` ([`notice`]) for what the person is to be told.

use std::collections::{HashSet, VecDeque};

use chrono::{DateTime, SecondsFormat};
use serde_json::{Value, json};

use super::store::{self, Held, HeldRow};
use super::write::{self, Change, Fields, LocalWrite, Refusal, Scope};
use super::zone::DAY_MS;
use super::{NAME, Zone, layout};
use crate::http::{HttpError, Method};
use crate::jmap::{JmapClient, JmapError};
use crate::outbox::Action;
use crate::sync::{DomainContext, DomainSync, Outcome, SyncError, SyncEvent};

pub const SCOPE_PREFIX: &str = "calendar:";
/// The session names the Agenda in `urn:kite:app` (`jmap::capabilities` lists it under this name): the person's
/// grant has `calendar:read` and the module is on for them.
pub const CAPABILITY: &str = "urn:kite:app#calendar";
pub const EVENTS_PATH: &str = "/api/calendar/events";
pub const CHANGES_PATH: &str = "/api/calendar/changes";
/// How far back and ahead the window reaches.
pub const WINDOW_BACK_DAYS: i64 = 365;
pub const WINDOW_AHEAD_DAYS: i64 = 730;
/// One request of a full read covers this much of the window.
pub const READ_PART_DAYS: i64 = 183;
/// The window is read again once its end is this much nearer than [`WINDOW_AHEAD_DAYS`].
const WINDOW_SLIDE_DAYS: i64 = 30;
/// Seconds between checks while the Agenda is on screen without a socket, and otherwise.
pub const VISIBLE_INTERVAL: i64 = 60;
pub const BACKGROUND_INTERVAL: i64 = 15 * 60;
/// A check this little early still counts as on time (polls drift by the time their requests take).
const SLACK: i64 = 5;
/// How many changes can be undone (the newest).
const UNDO_DEPTH: usize = 20;

/// The Agenda is on screen (true) or not.
pub fn visible(on: bool) -> Value {
	json!({ "visible": on })
}

/// The view needs `[from, to)` (Unix milliseconds), which may lie outside the window.
pub fn fetch(from: i64, to: i64) -> Value {
	json!({ "fetch": [from, to] })
}

/// Check the change log now.
pub fn refresh() -> Value {
	json!({ "refresh": true })
}

/// Make a change; `token` names it for [`undo`].
pub fn write(change: &Change, token: Option<&str>) -> Value {
	json!({ "write": change, "token": token })
}

/// Undo the change made with `token`.
pub fn undo(token: &str) -> Value {
	json!({ "undo": token })
}

/// Send an event's invitations again, from `from` (its mailbox's address), after they may not have gone out.
pub fn resend(id: &str, from: &str) -> Value {
	json!({ "resend": { "id": id, "from": from } })
}

/// What the person is told, as [`SyncEvent::DomainNotice`] carries it: `kind` (`gone`, `invites_left_out`,
/// `invites_maybe`, `failed`, `not_saved`, `no_undo`, `changed_since`, `changed_elsewhere`, `read_only`, `dropped`),
/// `text` to show, and for `invites_maybe` the event's `id` and `from`, for **Resend**.
pub fn notice(kind: &str, title: &str, detail: &str) -> Value {
	let name = if title.trim().is_empty() { "This event".to_string() } else { format!("“{}”", title.trim()) };
	let text = match kind {
		"gone" => format!("{name} was deleted meanwhile"),
		"invites_left_out" => format!("{name} was saved without invitations: {detail}"),
		"invites_maybe" => format!("Invitations for {name} may not have been sent"),
		"failed" => format!("{name} could not be saved: {detail}"),
		"not_saved" => detail.to_string(),
		"no_undo" => "This change was saved and can no longer be undone".to_string(),
		// The undo is used up either way (here and in the view), so the text offers nothing more to do.
		"changed_since" => format!("{name} was changed again since, so this change can no longer be undone"),
		"changed_elsewhere" => format!("{name} was changed elsewhere since, so this change can no longer be undone"),
		"dropped" => format!("{detail} not sent: the Agenda is no longer available to this sign-in"),
		"read_only" => "This sign-in can only read the Agenda. Sign in again to allow changes.".to_string(),
		_ => detail.to_string(),
	};
	json!({ "kind": kind, "title": title, "text": text })
}

/// What undoing a change takes back.
struct Undo {
	token: String,
	/// The client id of the action that sends it (unique for good: an outbox key is used again once its row is gone).
	action: String,
	/// The rows it changed, as they were.
	rows: Vec<(String, Option<HeldRow>)>,
	/// The opposite change, for when it was sent already.
	inverse: Option<Change>,
	/// For an edit, what the server made of it, once it answered: undoing it after someone changed the event again
	/// elsewhere would overwrite that, so it is refused then.
	after: Option<Fields>,
}

/// The `step` of an action whose request went out at least once: undoing it can no longer just drop it.
const SENT: &str = "sent";
/// The `step` of an action whose first request was taken and whose second ([`write::Plan::then`]) is to go.
const THEN: &str = "then";
/// How long a write waits after the server asked for less (429) or did not answer, uncounted: what else there is to
/// read goes on meanwhile.
const WRITE_PAUSE: i64 = 30;

/// A full read of the window under way.
struct Reading {
	state: Option<String>,
	from: i64,
	to: i64,
	/// The parts still to ask for, the next last.
	parts: Vec<(i64, i64)>,
	/// The ids the answers named so far.
	seen: HashSet<String>,
	changed: usize,
	now_ms: i64,
}

/// The task.
#[derive(Default)]
pub struct CalendarSync {
	held: Option<Held>,
	visible: bool,
	/// The realtime socket is open, so a change is announced.
	live: bool,
	/// A check is asked for.
	refresh: bool,
	/// When the last check was done (Unix seconds).
	checked_at: Option<i64>,
	/// Ranges outside what is held, to fetch.
	wanted: Vec<(i64, i64)>,
	/// A full read under way, a part per step.
	reading: Option<Reading>,
	/// What is held may differ from the server's in a way the change log will not tell (a change dropped after the
	/// sync skipped the server's copy of its event): the window is read in full next.
	stale: bool,
	/// Ids whose server copy the sync skipped while a change of theirs waited.
	skipped: HashSet<String>,
	undo: VecDeque<Undo>,
}

impl DomainSync for CalendarSync {
	fn name(&self) -> &'static str {
		NAME
	}

	fn scope_prefix(&self) -> &'static str {
		SCOPE_PREFIX
	}

	fn available(&self, client: &JmapClient) -> bool {
		offered(client)
	}

	fn start(&mut self, context: &mut DomainContext<'_>) -> Outcome<()> {
		self.held = store::held(context.db)?;
		Ok(())
	}

	fn forget(&mut self, context: &mut DomainContext<'_>) -> Outcome<()> {
		let transaction = context.db.unchecked_transaction()?;
		store::clear(&transaction)?;
		transaction.commit()?;
		let dropped = context.outbox.drop_domain(NAME)?;
		if dropped > 0 {
			let what = if dropped == 1 { "A change".to_string() } else { format!("{dropped} changes") };
			Self::tell(context, notice("dropped", "", &what));
		}
		*self = CalendarSync { visible: self.visible, live: self.live, ..CalendarSync::default() };
		(context.notify)(SyncEvent::DomainChanged(NAME));
		Ok(())
	}

	fn handle(&mut self, command: Value, context: &mut DomainContext<'_>) -> Outcome<()> {
		if command["refresh"] == json!(true) {
			self.refresh = true;
		}
		if let Some(on) = command["visible"].as_bool() {
			// Opening the Agenda checks it.
			self.refresh |= on && !self.visible;
			self.visible = on;
		}
		if let Some(live) = command["live"].as_bool() {
			self.live = live;
		}
		if let (Some(from), Some(to)) = (command["fetch"][0].as_i64(), command["fetch"][1].as_i64())
			&& from < to
		{
			let range = month_bounds(from, to);
			if !self.held.as_ref().is_some_and(|held| held.covers(range.0, range.1)) && !self.wanted.contains(&range) {
				self.wanted.push(range);
			}
		}
		if let Some(change) = command.get("write") {
			match serde_json::from_value::<Change>(change.clone()) {
				Ok(change) => self.make(change, command["token"].as_str().map(str::to_string), context)?,
				Err(error) => eprintln!("kite-sync: calendar: an unreadable change: {error}"),
			}
		}
		if let Some(token) = command["undo"].as_str() {
			self.take_back(token, context)?;
		}
		if let (Some(id), Some(from)) = (command["resend"]["id"].as_str(), command["resend"]["from"].as_str()) {
			match store::event(context.db, id)? {
				Some(event) => {
					let fields = Fields { from: Some(from.to_string()), ..Fields::of(&event) };
					self.make(Change::update(id, None, Scope::All, fields), None, context)?;
				}
				None => (context.notify)(SyncEvent::DomainNotice(NAME, notice("gone", "", ""))),
			}
		}
		Ok(())
	}

	fn step(&mut self, context: &mut DomainContext<'_>) -> Outcome<bool> {
		let Some(client) = context.client else { return Ok(false) };
		if !offered(client) {
			return Ok(false);
		}
		// What the person changed goes first.
		if self.send(client, context)? {
			return Ok(true);
		}
		let now_ms = context.now.saturating_mul(1000);
		if self.reading.is_some() {
			self.read_part(client, context)?;
			return Ok(true);
		}
		let Some(held) = self.held.clone() else {
			self.begin_read(client, now_ms)?;
			return Ok(true);
		};
		let (_, to) = window(now_ms);
		if self.stale || held.to < to - WINDOW_SLIDE_DAYS * DAY_MS {
			self.stale = false;
			self.begin_read(client, now_ms)?;
			return Ok(true);
		}
		if let Some(&(from, to)) = self.wanted.first() {
			self.fetch_range(client, context, from, to)?;
			self.wanted.remove(0);
			return Ok(true);
		}
		let interval = if self.visible && !self.live { VISIBLE_INTERVAL } else { BACKGROUND_INTERVAL };
		let on_time = self.checked_at.is_none_or(|at| context.now - at >= interval - SLACK);
		if self.refresh || (context.due && on_time) {
			self.check(client, context, now_ms)?;
			self.refresh = false;
			self.checked_at = Some(context.now);
			return Ok(true);
		}
		Ok(false)
	}
}

/// Whether the server offers the calendar to this token (B8: its app capability names it).
pub fn offered(client: &JmapClient) -> bool {
	client.session.capabilities.iter().any(|capability| capability == CAPABILITY)
}

/// The window for a moment: whole UTC days from a year back to two years ahead.
pub fn window(now_ms: i64) -> (i64, i64) {
	let today = now_ms.div_euclid(DAY_MS) * DAY_MS;
	(today - WINDOW_BACK_DAYS * DAY_MS, today + WINDOW_AHEAD_DAYS * DAY_MS)
}

/// The parts a full read asks for, in the order asked: the one holding `now_ms` first, then outwards, the nearer
/// side first (a later part before an earlier one at the same distance).
pub fn read_parts(from: i64, to: i64, now_ms: i64) -> Vec<(i64, i64)> {
	let size = READ_PART_DAYS * DAY_MS;
	let mut parts = Vec::new();
	let mut start = from;
	while start < to {
		parts.push((start, (start + size).min(to)));
		start += size;
	}
	let middle = parts.iter().position(|(_, end)| now_ms < *end).unwrap_or(parts.len().saturating_sub(1));
	let mut ordered = Vec::with_capacity(parts.len());
	ordered.push(parts[middle]);
	for distance in 1..parts.len() {
		if middle + distance < parts.len() {
			ordered.push(parts[middle + distance]);
		}
		if distance <= middle {
			ordered.push(parts[middle - distance]);
		}
	}
	ordered
}

/// A range widened to whole UTC months, so browsing week by week asks once a month.
fn month_bounds(from: i64, to: i64) -> (i64, i64) {
	let start = layout::date_of(super::Zone::UTC, from);
	let end = layout::date_of(super::Zone::UTC, to - 1);
	let first = layout::add_months(start, 0);
	let after = layout::add_months(end, 1);
	(layout::day_start(super::Zone::UTC, first), layout::day_start(super::Zone::UTC, after))
}

pub fn iso(ms: i64) -> String {
	DateTime::from_timestamp_millis(ms).unwrap_or_default().to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn events_path(from: i64, to: i64) -> String {
	let query: String = url::form_urlencoded::Serializer::new(String::new())
		.append_pair("start", &iso(from))
		.append_pair("end", &iso(to))
		.finish();
	format!("{EVENTS_PATH}?{query}")
}

fn unreadable(what: &str) -> SyncError {
	SyncError::Jmap(JmapError::Http(HttpError::Body(format!("the calendar answered without {what}"))))
}

/// Writes one page of the change log: its changed rows and removed ids. Returns how many rows changed here. Call it
/// inside a transaction (with the state saved in the same one).
pub fn apply_changes(db: &rusqlite::Connection, changed: &[Value], removed: &[String]) -> rusqlite::Result<usize> {
	Ok(store::upsert(db, changed)? + store::remove(db, removed)?)
}

/// The ids whose local copy waits for the server: every waiting calendar action's event and the rows it makes.
pub fn held_ids(outbox: &crate::outbox::Outbox) -> crate::outbox::Result<HashSet<String>> {
	Ok(outbox.pending(NAME)?.iter().flat_map(|action| write::held_ids(&action.entity_id, &action.payload)).collect())
}

fn method_of(name: &str) -> Method {
	match name {
		"PATCH" => Method::Patch,
		"DELETE" => Method::Delete,
		_ => Method::Post,
	}
}

impl CalendarSync {
	fn get(&self, client: &JmapClient, path: &str) -> Outcome<Value> {
		Ok(client.api(Method::Get, path, None)?.json().map_err(JmapError::Http)?)
	}

	fn tell(context: &DomainContext<'_>, notice: Value) {
		(context.notify)(SyncEvent::DomainNotice(NAME, notice));
	}

	/// Server rows written while changes wait: those of the events they are about are left alone (and noted, so a
	/// change dropped later reads them again).
	fn apply_rows(
		&mut self,
		db: &rusqlite::Connection,
		outbox: &crate::outbox::Outbox,
		rows: &[Value],
		removed: &[String],
	) -> Outcome<usize> {
		let held = held_ids(outbox)?;
		if !held.is_empty() {
			let named = rows.iter().filter_map(|row| row["id"].as_str()).chain(removed.iter().map(String::as_str));
			self.skipped.extend(named.filter(|id| held.contains(*id)).map(str::to_string));
		}
		Ok(store::upsert_except(db, rows, &held)? + store::remove_except(db, removed, &held)?)
	}

	// ---- Reading ----

	/// The change log's current state, None while the server has none (409: its database update is pending).
	fn current_state(&self, client: &JmapClient) -> Outcome<Option<String>> {
		match self.get(client, CHANGES_PATH) {
			Ok(answer) => Ok(Some(answer["state"].as_str().ok_or_else(|| unreadable("a state"))?.to_string())),
			Err(SyncError::Jmap(JmapError::Status(409, _))) => Ok(None),
			Err(error) => Err(error),
		}
	}

	/// Starts a full read of the window: the log's state first (a change after it comes again at the next check),
	/// then the parts, one per step.
	fn begin_read(&mut self, client: &JmapClient, now_ms: i64) -> Outcome<()> {
		let state = self.current_state(client)?;
		let (from, to) = window(now_ms);
		let mut parts = read_parts(from, to, now_ms);
		parts.reverse();
		self.reading = Some(Reading { state, from, to, parts, seen: HashSet::new(), changed: 0, now_ms });
		Ok(())
	}

	/// Reads the next part of a full read; after the last, deletes what none of them named and saves the state.
	fn read_part(&mut self, client: &JmapClient, context: &DomainContext<'_>) -> Outcome<()> {
		let Some((from, to)) = self.reading.as_ref().and_then(|reading| reading.parts.last().copied()) else {
			return Ok(());
		};
		let answer = match self.get(client, &events_path(from, to)) {
			Ok(answer) => answer,
			Err(error) => {
				// Started again from the state at the next step (the parts read are kept, and a newer state is fine).
				self.reading = None;
				return Err(error);
			}
		};
		let rows = answer["events"].as_array().ok_or_else(|| unreadable("events"))?;
		let transaction = context.db.unchecked_transaction()?;
		let changed = self.apply_rows(&transaction, context.outbox, rows, &[])?;
		let reading = self.reading.as_mut().expect("reading");
		reading.parts.pop();
		reading.changed += changed;
		reading.seen.extend(rows.iter().filter_map(|row| row["id"].as_str().map(str::to_string)));
		let done = reading.parts.is_empty();
		if done {
			let reading = self.reading.take().expect("reading");
			// What is held and in none of the answers is gone (rows fetched beyond the window too: they are fetched
			// again when shown).
			let gone: Vec<String> = {
				let mut statement = transaction.prepare("SELECT id FROM calendar_event")?;
				let ids = statement.query_map([], |row| row.get::<_, String>(0))?;
				ids.filter_map(Result::ok).filter(|id| !reading.seen.contains(id)).collect()
			};
			let removed = self.apply_rows(&transaction, context.outbox, &[], &gone)?;
			let held = Held {
				state: reading.state,
				from: reading.from,
				to: reading.to,
				extra: Vec::new(),
				read_at: reading.now_ms,
			};
			store::save_held(&transaction, &held)?;
			transaction.commit()?;
			self.held = Some(held);
			self.checked_at = Some(context.now);
			self.wanted.retain(|(from, to)| !self.held.as_ref().is_some_and(|held| held.covers(*from, *to)));
			if changed + removed > 0 || reading.changed > 0 {
				(context.notify)(SyncEvent::DomainChanged(NAME));
			}
		} else {
			transaction.commit()?;
			if changed > 0 {
				(context.notify)(SyncEvent::DomainChanged(NAME));
			}
		}
		Ok(())
	}

	/// Reads the log from the state held, page by page; reads the window again when the log cannot answer.
	fn check(&mut self, client: &JmapClient, context: &DomainContext<'_>, now_ms: i64) -> Outcome<()> {
		let Some(mut held) = self.held.clone() else { return self.begin_read(client, now_ms) };
		let Some(mut state) = held.state.clone() else {
			// No log when the window was read: read it again (the server may have one now).
			return self.begin_read(client, now_ms);
		};
		let mut changed = 0;
		loop {
			let path = format!(
				"{CHANGES_PATH}?since={}",
				url::form_urlencoded::byte_serialize(state.as_bytes()).collect::<String>()
			);
			let answer = match self.get(client, &path) {
				Ok(answer) => answer,
				Err(SyncError::Jmap(JmapError::Status(410 | 409, _))) => {
					if changed > 0 {
						(context.notify)(SyncEvent::DomainChanged(NAME));
					}
					return self.begin_read(client, now_ms);
				}
				Err(error) => {
					if changed > 0 {
						(context.notify)(SyncEvent::DomainChanged(NAME));
					}
					return Err(error);
				}
			};
			let next = answer["state"].as_str().ok_or_else(|| unreadable("a state"))?.to_string();
			let rows = answer["changed"].as_array().ok_or_else(|| unreadable("changed events"))?;
			let removed: Vec<String> = answer["removed"]
				.as_array()
				.ok_or_else(|| unreadable("removed events"))?
				.iter()
				.filter_map(|id| id.as_str().map(str::to_string))
				.collect();
			let transaction = context.db.unchecked_transaction()?;
			changed += self.apply_rows(&transaction, context.outbox, rows, &removed)?;
			held.state = Some(next.clone());
			store::save_held(&transaction, &held)?;
			transaction.commit()?;
			self.held = Some(held.clone());
			if answer["hasMore"] != json!(true) || next == state {
				break;
			}
			state = next;
		}
		if changed > 0 {
			(context.notify)(SyncEvent::DomainChanged(NAME));
		}
		Ok(())
	}

	/// Fetches a range beyond the window and keeps it, with the range in the state.
	fn fetch_range(&mut self, client: &JmapClient, context: &DomainContext<'_>, from: i64, to: i64) -> Outcome<()> {
		let answer = self.get(client, &events_path(from, to))?;
		let rows = answer["events"].as_array().ok_or_else(|| unreadable("events"))?;
		let transaction = context.db.unchecked_transaction()?;
		let mut gone = store::hashes_in(&transaction, from, to)?;
		for row in rows {
			if let Some(id) = row["id"].as_str() {
				gone.remove(id);
			}
		}
		let gone: Vec<String> = gone.into_keys().collect();
		let changed = self.apply_rows(&transaction, context.outbox, rows, &gone)?;
		let mut held = self.held.clone().unwrap_or_default();
		held.extra.push((from, to));
		store::save_held(&transaction, &held)?;
		transaction.commit()?;
		self.held = Some(held);
		if changed > 0 {
			(context.notify)(SyncEvent::DomainChanged(NAME));
		}
		Ok(())
	}

	// ---- Writing ----

	/// Makes a change here and queues it: the outbox first, so a local write that fails only hides the change until
	/// the server's answer comes back.
	fn make(&mut self, change: Change, token: Option<String>, context: &DomainContext<'_>) -> Outcome<()> {
		let change = change.with_ids();
		let stored = match &change {
			Change::Create { .. } => None,
			Change::Update { id, .. } | Change::Delete { id, .. } => store::event(context.db, id)?,
		};
		let plan = match write::plan(&change, stored.as_ref(), Zone::system(), true) {
			Ok(plan) => plan,
			Err(error) => {
				Self::tell(context, notice("not_saved", "", &error.to_string()));
				return Ok(());
			}
		};
		let title = match &change {
			Change::Create { fields, .. } | Change::Update { fields, .. } => fields.title.clone(),
			Change::Delete { .. } => stored.as_ref().map(|event| event.title.clone()).unwrap_or_default(),
		};
		let ids: Vec<String> = plan
			.local
			.iter()
			.map(|write| match write {
				LocalWrite::Put(event) => event.id.clone(),
				LocalWrite::Remove(id) => id.clone(),
			})
			.collect();
		let rows = store::snapshot(context.db, &ids)?;
		let action = context.outbox.push(plan.kind, &plan.entity, &write::payload(&plan, &title), context.now)?;
		let transaction = context.db.unchecked_transaction()?;
		for local in &plan.local {
			match local {
				LocalWrite::Put(event) => store::put_local(&transaction, event)?,
				LocalWrite::Remove(id) => {
					store::remove(&transaction, std::slice::from_ref(id))?;
				}
			}
		}
		transaction.commit()?;
		if let Some(token) = token {
			let inverse = inverse(&change, stored.as_ref(), &plan);
			self.undo.push_back(Undo { token, action: action.client_id.clone(), rows, inverse, after: None });
			while self.undo.len() > UNDO_DEPTH {
				self.undo.pop_front();
			}
		}
		(context.notify)(SyncEvent::DomainChanged(NAME));
		Ok(())
	}

	/// Undoes the change made with `token`: still waiting, it is dropped and the rows put back; sent, its opposite
	/// is made, where there is one.
	fn take_back(&mut self, token: &str, context: &DomainContext<'_>) -> Outcome<()> {
		let Some(position) = self.undo.iter().position(|undo| undo.token == token) else {
			Self::tell(context, notice("no_undo", "", ""));
			return Ok(());
		};
		let undo = self.undo.remove(position).expect("position");
		let waiting = context.outbox.by_client_id(&undo.action)?;
		// Never sent: dropped, and the rows put back. Sent (even if no answer came back), it may have gone through:
		// it stays, and its opposite goes after it.
		if let Some(action) = waiting.as_ref().filter(|action| action.step.is_none()) {
			context.outbox.drop_keys(&[action.key])?;
			let transaction = context.db.unchecked_transaction()?;
			store::restore(&transaction, &undo.rows)?;
			transaction.commit()?;
			// The server's copy of these was skipped meanwhile: read it again.
			if undo.rows.iter().any(|(id, _)| self.skipped.contains(id)) {
				self.stale = true;
			}
			(context.notify)(SyncEvent::DomainChanged(NAME));
			return Ok(());
		}
		match undo.inverse {
			Some(Change::Update { id, fields, .. }) if waiting.is_none() => {
				// The edit was taken: changed back only while the event is still what the server made of it.
				let current = store::event(context.db, &id)?;
				match (&undo.after, current) {
					(Some(after), Some(current)) if same_fields(after, &Fields::of(&current)) => {
						self.make(Change::update(id, None, Scope::All, fields), None, context)
					}
					(_, current) => {
						// Changed again since: by a later change made here (still on the undo stack), or elsewhere.
						let here =
							self.undo.iter().skip(position).any(|later| later.rows.iter().any(|(row, _)| *row == id));
						let kind = if here { "changed_since" } else { "changed_elsewhere" };
						let title = current.map(|event| event.title).unwrap_or(fields.title);
						Self::tell(context, notice(kind, &title, ""));
						Ok(())
					}
				}
			}
			Some(change) => self.make(change, None, context),
			None => {
				Self::tell(context, notice("no_undo", "", ""));
				Ok(())
			}
		}
	}

	/// Sends the first waiting change, if any. True when one was handled (sent, or answered for good).
	fn send(&mut self, client: &JmapClient, context: &DomainContext<'_>) -> Outcome<bool> {
		let Some(mut action) = context.outbox.ready(NAME, context.now)?.into_iter().next() else { return Ok(false) };
		let title = action.payload["title"].as_str().unwrap_or_default().to_string();
		let scopes = client.credentials().scopes();
		if !scopes.iter().any(|scope| scope == crate::oauth::CALENDAR_WRITE_SCOPE) {
			return self.give_up(&action, context, notice("read_only", &title, ""));
		}
		// Invitations need leave to send mail: without it the event is saved without them.
		if action.payload["invites"] == json!(true) && !scopes.iter().any(|scope| scope == crate::oauth::SEND_SCOPE) {
			self.leave_out_invites(&mut action, context, "this sign-in may not send mail")?;
		}
		let then = write::then_of(&action.payload);
		let second = action.step.as_deref() == Some(THEN) && then.is_some();
		let request = if second { then.clone().expect("then") } else { write::request_of(&action.payload) };
		let body = (request.method != "DELETE" || request.body.as_object().is_some_and(|body| !body.is_empty()))
			.then_some(&request.body);
		let outcome = client.api_answer(method_of(request.method), &write::path_of(&request), body);
		if action.step.is_none() && may_have_been_done(&outcome) {
			// It may have gone through: undoing it can no longer just drop it.
			context.outbox.set_step(&action, SENT)?;
			action.step = Some(SENT.into());
		}
		let response = match outcome {
			Ok(response) => response,
			Err(JmapError::InsufficientScope(scopes)) if scopes.iter().any(|scope| scope == "calendar:write") => {
				return self.give_up(&action, context, notice("read_only", &title, ""));
			}
			Err(JmapError::Status(429, _)) => {
				// Asked to send less: it waits, uncounted, and reading goes on.
				context.outbox.postpone(&[&action], "the server asked to wait", context.now, WRITE_PAUSE)?;
				return Ok(false);
			}
			Err(JmapError::Status(status, _)) if status >= 500 => {
				return self.server_failed(&mut action, context, &format!("the server answered {status}"));
			}
			Err(JmapError::Http(error @ (HttpError::Dropped(_) | HttpError::Timeout(_) | HttpError::Body(_)))) => {
				// Sent, but the answer was lost (the connection dropped, or no answer in time): sending it again is
				// safe when the server knows it by its id, and otherwise it goes again without invitations, which may
				// have gone out already.
				if !second && !write::replay_safe(&action.payload) {
					self.maybe_invited(&mut action, context)?;
				}
				context.outbox.postpone(&[&action], &error.to_string(), context.now, WRITE_PAUSE)?;
				return Err(JmapError::Http(error).into());
			}
			Err(error) => {
				// Not through (no connection was made) or refused as a whole: it waits, uncounted, and the engine
				// backs the task off.
				// Once it tries again, what there is to read goes first while this one waits.
				context.outbox.postpone(&[&action], &error.to_string(), context.now, WRITE_PAUSE)?;
				return Err(error.into());
			}
		};
		if response.is_success() {
			let answer = response.json().map_err(JmapError::Http)?;
			if then.is_some() && !second {
				// The event is made; its guests are given to it next, without invitations.
				context.outbox.set_step(&action, THEN)?;
				return Ok(true);
			}
			self.confirmed(&action, &answer, context)?;
			return Ok(true);
		}
		let body = String::from_utf8_lossy(&response.body).to_string();
		match write::refusal(response.status, &body, &request) {
			Refusal::IdTaken(old) if !old.is_empty() => {
				// Another account's event has the id (almost never): the change and its local rows take a new one.
				let new = write::new_event_id();
				context.outbox.rename_entity(NAME, &old, &new)?;
				context.db.execute("UPDATE calendar_event SET id = ?2 WHERE id = ?1", rusqlite::params![old, new])?;
				Ok(true)
			}
			Refusal::EventGone
				if request.method == "DELETE" && request.target.as_deref() == Some(action.entity_id.as_str()) =>
			{
				// Deleting an event that is gone: done (a retry of one that went through without an answer).
				context.outbox.drop_actions(&[&action])?;
				self.released(&action, context)?;
				Ok(true)
			}
			Refusal::EventGone => {
				let mut ids = vec![action.entity_id.clone()];
				for waiting in context.outbox.pending(NAME)?.iter().filter(|other| other.entity_id == action.entity_id)
				{
					ids.extend(write::held_ids(&waiting.entity_id, &waiting.payload));
				}
				context.outbox.drop_entity(NAME, &action.entity_id)?;
				let transaction = context.db.unchecked_transaction()?;
				store::remove(&transaction, &ids)?;
				transaction.commit()?;
				Self::tell(context, notice("gone", &title, ""));
				(context.notify)(SyncEvent::DomainChanged(NAME));
				Ok(true)
			}
			Refusal::OccurrenceGone => {
				// Done: there is nothing left to change. What is held of the series may be off, so read it again.
				context.outbox.drop_actions(&[&action])?;
				self.released(&action, context)?;
				Ok(true)
			}
			Refusal::Invites(reason) => {
				self.leave_out_invites(&mut action, context, &reason)?;
				Ok(true)
			}
			Refusal::Unknown404 => {
				context.outbox.postpone(&[&action], "not found", context.now, WRITE_PAUSE)?;
				Err(SyncError::Jmap(JmapError::Status(404, body)))
			}
			Refusal::IdTaken(_) | Refusal::Other(_) => {
				let reason = match write::refusal(response.status, &body, &request) {
					Refusal::Other(reason) => reason,
					_ => format!("the server answered {}", response.status),
				};
				let given_up = context.outbox.refused(&[&action], &reason, context.now)?;
				if !given_up.is_empty() {
					self.released(&action, context)?;
					Self::tell(context, notice("failed", &title, &reason));
				}
				Ok(true)
			}
		}
	}

	/// The server failed on a write (5xx): it may have done it all, part or nothing. An action that sends invitations
	/// goes again without them (and the person is told they may not have gone out); every one is counted, and given
	/// up after [`crate::outbox::MAX_ATTEMPTS`], when the window is read again. Reading goes on meanwhile.
	fn server_failed(&mut self, action: &mut Action, context: &DomainContext<'_>, reason: &str) -> Outcome<bool> {
		if action.payload["invites"] == json!(true) {
			self.maybe_invited(action, context)?;
		}
		let given_up = context.outbox.refused(&[action], reason, context.now)?;
		if !given_up.is_empty() {
			self.released(action, context)?;
			let title = action.payload["title"].as_str().unwrap_or_default();
			Self::tell(context, notice("failed", title, reason));
		}
		Ok(false)
	}

	/// An action whose invitations may have gone out with a request whose outcome is unknown: it goes on without
	/// them, so nobody is invited twice, and the person can send them again (**Resend**).
	fn maybe_invited(&mut self, action: &mut Action, context: &DomainContext<'_>) -> Outcome<()> {
		let from = action.payload["body"]["from"].clone();
		let payload = write::without_invites(&action.payload);
		context.outbox.replace_payload(action, &payload)?;
		action.payload = payload;
		let title = action.payload["title"].as_str().unwrap_or_default();
		let mut told = notice("invites_maybe", title, "");
		let body = &action.payload["body"];
		told["id"] = json!(body["id"].as_str().or(body["newId"].as_str()).unwrap_or(&action.entity_id));
		told["from"] = from;
		Self::tell(context, told);
		Ok(())
	}

	/// Drops an action the server will never take, reads the window again, and tells the person.
	fn give_up(&mut self, action: &Action, context: &DomainContext<'_>, notice: Value) -> Outcome<bool> {
		context.outbox.drop_actions(&[action])?;
		self.released(action, context)?;
		Self::tell(context, notice);
		Ok(true)
	}

	/// After an action was dropped without the server's answer: once its event has nothing waiting, what is held
	/// of it is read again from the server (a full read: there is no request for one event).
	fn released(&mut self, action: &Action, context: &DomainContext<'_>) -> Outcome<()> {
		if !context.outbox.has_entity(NAME, &action.entity_id)? {
			self.stale = true;
		}
		Ok(())
	}

	fn leave_out_invites(&mut self, action: &mut Action, context: &DomainContext<'_>, reason: &str) -> Outcome<()> {
		let payload = write::without_invites(&action.payload);
		context.outbox.replace_payload(action, &payload)?;
		let title = payload["title"].as_str().unwrap_or_default().to_string();
		action.payload = payload;
		Self::tell(context, notice("invites_left_out", &title, reason));
		Ok(())
	}

	/// The server took a change: the action is done, and once its event has nothing else waiting the answer's rows
	/// replace the local copy.
	fn confirmed(&mut self, action: &Action, answer: &Value, context: &DomainContext<'_>) -> Outcome<()> {
		let (changed, removed, replayed) = write::answer_rows(answer);
		context.outbox.done(&[action])?;
		if replayed && action.payload["invites"] == json!(true) {
			// A retry of a change that went through before: its invitations may or may not have gone out.
			let title = action.payload["title"].as_str().unwrap_or_default();
			let mut told = notice("invites_maybe", title, "");
			let id = changed
				.iter()
				.find_map(|row| row["id"].as_str())
				.map(str::to_string)
				.unwrap_or_else(|| action.entity_id.clone());
			told["id"] = json!(id);
			told["from"] = action.payload["body"]["from"].clone();
			Self::tell(context, told);
		}
		if let Some(undo) = self.undo.iter_mut().find(|undo| undo.action == action.client_id) {
			undo.after = changed
				.iter()
				.filter(|row| row["id"].as_str() == Some(action.entity_id.as_str()))
				.find_map(super::Event::from_server)
				.map(|event| Fields::of(&event));
		}
		if context.outbox.has_entity(NAME, &action.entity_id)? {
			return Ok(());
		}
		let held = held_ids(context.outbox)?;
		let transaction = context.db.unchecked_transaction()?;
		let written =
			store::upsert_except(&transaction, &changed, &held)? + store::remove_except(&transaction, &removed, &held)?;
		transaction.commit()?;
		for id in write::held_ids(&action.entity_id, &action.payload) {
			self.skipped.remove(&id);
		}
		if written > 0 {
			(context.notify)(SyncEvent::DomainChanged(NAME));
		}
		Ok(())
	}
}

/// The opposite of a change, for undoing it once it was sent: an event made is deleted, an edit of a whole event or
/// series is changed back, a deleted event (without moved or left-out occurrences) is made again with its id. A
/// change to part of a series has none (the server cannot give an occurrence back to its series).
fn inverse(change: &Change, stored: Option<&super::Event>, plan: &write::Plan) -> Option<Change> {
	match change {
		Change::Create { .. } => Some(Change::Delete { id: plan.entity.clone(), at: None, scope: Scope::All }),
		Change::Update { .. } if plan.request.target.as_deref() == Some(plan.entity.as_str()) => {
			let before = stored?;
			Some(Change::update(before.id.clone(), None, Scope::All, Fields::of(before)))
		}
		// Made again without a sender: the guests get no second invitation ([`write::Plan::then`]).
		Change::Delete { .. } if plan.local == vec![LocalWrite::Remove(plan.entity.clone())] => {
			let before = stored?;
			(before.excluded.is_empty() && before.repeat_until.is_none()).then(|| Change::Create {
				id: Some(before.id.clone()),
				fields: Fields { from: None, ..Fields::of(before) },
			})
		}
		_ => None,
	}
}

/// Whether the server may have done a write, from what its request came to: taken, failed on (5xx), or sent
/// with the answer lost. A connection never made, a refusal, or a sign-in that failed did nothing.
fn may_have_been_done(outcome: &Result<crate::http::Response, JmapError>) -> bool {
	match outcome {
		Ok(response) => response.is_success(),
		Err(JmapError::Status(status, _)) => *status >= 500,
		Err(JmapError::Http(error)) => {
			matches!(error, HttpError::Dropped(_) | HttpError::Timeout(_) | HttpError::Body(_) | HttpError::TooLarge(_))
		}
		Err(_) => false,
	}
}

/// Whether an event still has what an edit gave it (what a person can change, not the server's bookkeeping).
fn same_fields(a: &Fields, b: &Fields) -> bool {
	(&a.title, &a.description, &a.location, &a.attendees, &a.color, &a.repeat, &a.repeat_days, a.starts_at, a.ends_at)
		== (
			&b.title,
			&b.description,
			&b.location,
			&b.attendees,
			&b.color,
			&b.repeat,
			&b.repeat_days,
			b.starts_at,
			b.ends_at,
		)
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn the_capability_is_the_one_the_session_lists() {
		assert_eq!(CAPABILITY, format!("{}#{NAME}", crate::jmap::KITE_APP));
	}

	#[test]
	fn windows_and_months() {
		let now = crate::calendar::parse_instant("2026-12-15T15:00:00.000Z").unwrap();
		let (from, to) = window(now);
		assert_eq!(iso(from), "2025-12-15T00:00:00.000Z");
		assert_eq!(iso(to), "2028-12-14T00:00:00.000Z");
		let start = crate::calendar::parse_instant("2029-02-25T00:00:00.000Z").unwrap();
		let end = crate::calendar::parse_instant("2029-04-08T00:00:00.000Z").unwrap();
		let (first, after) = month_bounds(start, end);
		assert_eq!(
			(iso(first).as_str(), iso(after).as_str()),
			("2029-02-01T00:00:00.000Z", "2029-05-01T00:00:00.000Z")
		);
		assert_eq!(
			events_path(from, to),
			"/api/calendar/events?start=2025-12-15T00%3A00%3A00.000Z&end=2028-12-14T00%3A00%3A00.000Z"
		);
	}
}
