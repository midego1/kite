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
//! The view tells it what it needs with commands (`calendar::sync::visible`, `fetch`, `refresh`); it answers
//! with `SyncEvent::DomainChanged("calendar")` after every write.

use chrono::{DateTime, SecondsFormat};
use serde_json::{Value, json};

use super::store::{self, Held};
use super::zone::DAY_MS;
use super::{NAME, layout};
use crate::http::{HttpError, Method};
use crate::jmap::{JmapClient, JmapError};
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
/// The window is read again once its end is this much nearer than [`WINDOW_AHEAD_DAYS`].
const WINDOW_SLIDE_DAYS: i64 = 30;
/// Seconds between checks while the Agenda is on screen without a socket, and otherwise.
pub const VISIBLE_INTERVAL: i64 = 60;
pub const BACKGROUND_INTERVAL: i64 = 15 * 60;
/// A check this little early still counts as on time (polls drift by the time their requests take).
const SLACK: i64 = 5;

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
}

impl DomainSync for CalendarSync {
	fn name(&self) -> &'static str {
		NAME
	}

	fn scope_prefix(&self) -> &'static str {
		SCOPE_PREFIX
	}

	fn start(&mut self, context: &mut DomainContext<'_>) -> Outcome<()> {
		self.held = store::held(context.db)?;
		Ok(())
	}

	fn handle(&mut self, command: Value, _context: &mut DomainContext<'_>) -> Outcome<()> {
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
		Ok(())
	}

	fn step(&mut self, context: &mut DomainContext<'_>) -> Outcome<bool> {
		let Some(client) = context.client else { return Ok(false) };
		if !offered(client) {
			return Ok(false);
		}
		let now_ms = context.now.saturating_mul(1000);
		let Some(held) = self.held.clone() else {
			self.read_window(client, context, now_ms)?;
			return Ok(true);
		};
		let (_, to) = window(now_ms);
		if held.to < to - WINDOW_SLIDE_DAYS * DAY_MS {
			self.read_window(client, context, now_ms)?;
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

/// A range widened to whole UTC months, so browsing week by week asks once a month.
fn month_bounds(from: i64, to: i64) -> (i64, i64) {
	let start = layout::date_of(super::Zone::UTC, from);
	let end = layout::date_of(super::Zone::UTC, to - 1);
	let first = layout::add_months(start, 0);
	let after = layout::add_months(end, 1);
	(layout::day_start(super::Zone::UTC, first), layout::day_start(super::Zone::UTC, after))
}

fn iso(ms: i64) -> String {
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

impl CalendarSync {
	fn get(&self, client: &JmapClient, path: &str) -> Outcome<Value> {
		Ok(client.api(Method::Get, path, None)?.json().map_err(JmapError::Http)?)
	}

	/// The change log's current state, None while the server has none (409: its database update is pending).
	fn current_state(&self, client: &JmapClient) -> Outcome<Option<String>> {
		match self.get(client, CHANGES_PATH) {
			Ok(answer) => Ok(Some(answer["state"].as_str().ok_or_else(|| unreadable("a state"))?.to_string())),
			Err(SyncError::Jmap(JmapError::Status(409, _))) => Ok(None),
			Err(error) => Err(error),
		}
	}

	/// Reads the whole window again: the state first, then the rows. What is held and not in the answer goes
	/// (rows fetched beyond the window too: they are fetched again when shown).
	fn read_window(&mut self, client: &JmapClient, context: &DomainContext<'_>, now_ms: i64) -> Outcome<()> {
		let state = self.current_state(client)?;
		let (from, to) = window(now_ms);
		let answer = self.get(client, &events_path(from, to))?;
		let rows = answer["events"].as_array().ok_or_else(|| unreadable("events"))?;
		let transaction = context.db.unchecked_transaction()?;
		let mut gone: std::collections::HashSet<String> = {
			let mut statement = transaction.prepare("SELECT id FROM calendar_event")?;
			let ids = statement.query_map([], |row| row.get::<_, String>(0))?;
			ids.collect::<rusqlite::Result<_>>()?
		};
		for row in rows {
			if let Some(id) = row["id"].as_str() {
				gone.remove(id);
			}
		}
		let gone: Vec<String> = gone.into_iter().collect();
		let changed = store::upsert(&transaction, rows)? + store::remove(&transaction, &gone)?;
		let held = Held { state, from, to, extra: Vec::new(), read_at: now_ms };
		store::save_held(&transaction, &held)?;
		transaction.commit()?;
		self.held = Some(held);
		self.checked_at = Some(context.now);
		self.wanted.retain(|(from, to)| !self.held.as_ref().is_some_and(|held| held.covers(*from, *to)));
		if changed > 0 {
			(context.notify)(SyncEvent::DomainChanged(NAME));
		}
		Ok(())
	}

	/// Reads the log from the state held, page by page; reads the window again when the log cannot answer.
	fn check(&mut self, client: &JmapClient, context: &DomainContext<'_>, now_ms: i64) -> Outcome<()> {
		let Some(mut held) = self.held.clone() else { return self.read_window(client, context, now_ms) };
		let Some(mut state) = held.state.clone() else {
			// No log when the window was read: read it again (the server may have one now).
			return self.read_window(client, context, now_ms);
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
					return self.read_window(client, context, now_ms);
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
			changed += apply_changes(&transaction, rows, &removed)?;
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
		let changed = store::upsert(&transaction, rows)? + store::remove(&transaction, &gone)?;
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
