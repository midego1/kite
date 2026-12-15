//! The Agenda's tables (migration 5): writing what the server sends, and what the views read. The sync task writes
//! on the account's cache connection; the views read on their own read-only connection.

use std::collections::{HashMap, HashSet};

use rusqlite::{Connection, OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{Event, EventFields, Repeat, Zone, expand, layout, parse_attendees, parse_excluded, parse_repeat_days};

/// The `sync_state` row the calendar keeps its state in.
const STATE_ROW: &str = "calendar";

/// Where the calendar's copy stands (`sync_state`'s `calendar` row, JSON).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Held {
	/// The change log's state (B9) the copy is at, None while the server has no log (it is read in full instead).
	pub state: Option<String>,
	/// The window read in full, Unix milliseconds `[from, to)`.
	pub from: i64,
	pub to: i64,
	/// Months fetched on demand outside the window, `[from, to)` each.
	#[serde(default)]
	pub extra: Vec<(i64, i64)>,
	/// When the window was last read in full (Unix milliseconds).
	#[serde(default)]
	pub read_at: i64,
}

impl Held {
	/// Whether the copy holds every event overlapping `[start, end)`.
	pub fn covers(&self, start: i64, end: i64) -> bool {
		let mut ranges: Vec<(i64, i64)> =
			std::iter::once((self.from, self.to)).chain(self.extra.iter().copied()).collect();
		ranges.sort_unstable();
		let mut reached = start;
		for (from, to) in ranges {
			if from > reached {
				break;
			}
			reached = reached.max(to);
			if reached >= end {
				return true;
			}
		}
		reached >= end
	}
}

/// The copy's state, None before its first sync (or after a reset).
pub fn held(db: &Connection) -> rusqlite::Result<Option<Held>> {
	let value: Option<String> = db
		.query_row("SELECT value FROM sync_state WHERE name = ?1", params![STATE_ROW], |row| row.get(0))
		.optional()?;
	Ok(value.and_then(|value| serde_json::from_str(&value).ok()))
}

pub fn save_held(db: &Connection, held: &Held) -> rusqlite::Result<()> {
	let value = serde_json::to_string(held).unwrap_or_default();
	db.execute(
		"INSERT INTO sync_state (name, value) VALUES (?1, ?2) ON CONFLICT(name) DO UPDATE SET value = excluded.value",
		params![STATE_ROW, value],
	)?;
	Ok(())
}

/// Writes server rows: new ones are added, changed ones (by their hash) replaced, unchanged ones left alone. A row
/// this app cannot read (no id it can use, or no start and end) removes the copy held of it, so a stale copy never
/// stays on screen. Returns how many were written or removed. Call it inside a transaction.
pub fn upsert(db: &Connection, rows: &[Value]) -> rusqlite::Result<usize> {
	upsert_except(db, rows, &HashSet::new())
}

/// [`upsert`], leaving alone the ids in `held`: events with changes made here that the server has not taken yet
/// (their local copy is newer than what the server sends until then).
pub fn upsert_except(db: &Connection, rows: &[Value], held: &HashSet<String>) -> rusqlite::Result<usize> {
	let mut write = db.prepare_cached(
		"INSERT INTO calendar_event (id, mailbox_id, title, description, location, attendees, color, repeat, repeat_days,
		   repeat_anchor_day, repeat_until, excluded, time_zone, starts_at, ends_at, status, organizer, hash)
		 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18)
		 ON CONFLICT(id) DO UPDATE SET mailbox_id = excluded.mailbox_id, title = excluded.title,
		   description = excluded.description, location = excluded.location, attendees = excluded.attendees,
		   color = excluded.color, repeat = excluded.repeat, repeat_days = excluded.repeat_days,
		   repeat_anchor_day = excluded.repeat_anchor_day, repeat_until = excluded.repeat_until,
		   excluded = excluded.excluded, time_zone = excluded.time_zone, starts_at = excluded.starts_at,
		   ends_at = excluded.ends_at, status = excluded.status, organizer = excluded.organizer, hash = excluded.hash,
		   local_state = 0
		 WHERE calendar_event.hash <> excluded.hash
		 RETURNING key",
	)?;
	let mut index = db.prepare_cached(
		"INSERT OR REPLACE INTO calendar_fts (rowid, title, location, description) VALUES (?1, ?2, ?3, ?4)",
	)?;
	let mut written = 0;
	let mut unreadable = Vec::new();
	for row in rows {
		if row["id"].as_str().is_some_and(|id| held.contains(id)) {
			continue;
		}
		let Some(event) = Event::from_server(row) else {
			if let Some(id) = row["id"].as_str() {
				unreadable.push(id.to_string());
			}
			continue;
		};
		let text = |name: &str, fallback: &'static str| -> String {
			row.get(name).and_then(Value::as_str).unwrap_or(fallback).to_string()
		};
		let key: Option<i64> = write
			.query_row(
				params![
					event.id,
					event.mailbox_id,
					event.title,
					event.description,
					event.location,
					text("attendees", "[]"),
					event.color,
					event.repeat.as_str(),
					text("repeatDays", "[]"),
					event.repeat_anchor_day,
					event.repeat_until,
					text("excludedOccurrences", "[]"),
					event.time_zone,
					event.starts_at,
					event.ends_at,
					event.status,
					event.organizer,
					super::row_hash(row),
				],
				|row| row.get(0),
			)
			.optional()?;
		if let Some(key) = key {
			index.execute(params![key, event.title, event.location, event.description])?;
			written += 1;
		}
	}
	if !unreadable.is_empty() {
		eprintln!("kite-sync: calendar: {} unreadable rows, not kept", unreadable.len());
		written += remove(db, &unreadable)?;
	}
	Ok(written)
}

/// Removes events by id. Returns how many there were.
pub fn remove(db: &Connection, ids: &[String]) -> rusqlite::Result<usize> {
	remove_except(db, ids, &HashSet::new())
}

/// [`remove`], leaving the ids in `held` (see [`upsert_except`]).
pub fn remove_except(db: &Connection, ids: &[String], held: &HashSet<String>) -> rusqlite::Result<usize> {
	let mut statement = db.prepare_cached("DELETE FROM calendar_event WHERE id = ?1")?;
	let mut removed = 0;
	for id in ids.iter().filter(|id| !held.contains(*id)) {
		removed += statement.execute(params![id])?;
	}
	Ok(removed)
}

/// The hash a row written here carries until the server's copy replaces it (no server row hashes to it).
pub const LOCAL_HASH: &str = "local";

/// A row as held, with what says where it came from: what undoing a change puts back.
#[derive(Clone, Debug, PartialEq)]
pub struct HeldRow {
	pub event: Event,
	pub hash: String,
	pub local_state: i64,
}

/// Writes an event changed here (`local_state` 1, [`LOCAL_HASH`]): new or replacing the row with its id.
pub fn put_local(db: &Connection, event: &Event) -> rusqlite::Result<()> {
	put_row(db, &HeldRow { event: event.clone(), hash: LOCAL_HASH.into(), local_state: 1 })
}

/// Writes a row as it was (undo puts back what a change replaced).
pub fn put_row(db: &Connection, row: &HeldRow) -> rusqlite::Result<()> {
	let event = &row.event;
	let key: i64 = db.query_row(
		"INSERT INTO calendar_event (id, mailbox_id, title, description, location, attendees, color, repeat, repeat_days,
		   repeat_anchor_day, repeat_until, excluded, time_zone, starts_at, ends_at, status, organizer, hash, local_state)
		 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)
		 ON CONFLICT(id) DO UPDATE SET mailbox_id = excluded.mailbox_id, title = excluded.title,
		   description = excluded.description, location = excluded.location, attendees = excluded.attendees,
		   color = excluded.color, repeat = excluded.repeat, repeat_days = excluded.repeat_days,
		   repeat_anchor_day = excluded.repeat_anchor_day, repeat_until = excluded.repeat_until,
		   excluded = excluded.excluded, time_zone = excluded.time_zone, starts_at = excluded.starts_at,
		   ends_at = excluded.ends_at, status = excluded.status, organizer = excluded.organizer, hash = excluded.hash,
		   local_state = excluded.local_state
		 RETURNING key",
		params![
			event.id,
			event.mailbox_id,
			event.title,
			event.description,
			event.location,
			serde_json::to_string(&event.attendees).unwrap_or_else(|_| "[]".into()),
			event.color,
			event.repeat.as_str(),
			serde_json::to_string(&event.repeat_days).unwrap_or_else(|_| "[]".into()),
			event.repeat_anchor_day,
			event.repeat_until,
			serde_json::to_string(&event.excluded).unwrap_or_else(|_| "[]".into()),
			event.time_zone,
			event.starts_at,
			event.ends_at,
			event.status,
			event.organizer,
			row.hash,
			row.local_state,
		],
		|row| row.get(0),
	)?;
	db.prepare_cached(
		"INSERT OR REPLACE INTO calendar_fts (rowid, title, location, description) VALUES (?1, ?2, ?3, ?4)",
	)?
	.execute(params![key, event.title, event.location, event.description])?;
	Ok(())
}

/// The rows of these ids as held now (None for an id not held): what undoing a change puts back.
pub fn snapshot(db: &Connection, ids: &[String]) -> rusqlite::Result<Vec<(String, Option<HeldRow>)>> {
	let sql = format!("SELECT {COLUMNS}, hash, local_state FROM calendar_event WHERE id = ?1");
	let mut statement = db.prepare_cached(&sql)?;
	ids.iter()
		.map(|id| {
			let row = statement
				.query_row(params![id], |row| {
					Ok(HeldRow { event: event_from_row(row)?, hash: row.get(18)?, local_state: row.get(19)? })
				})
				.optional()?;
			Ok((id.clone(), row))
		})
		.collect()
}

/// Puts back what [`snapshot`] read.
pub fn restore(db: &Connection, rows: &[(String, Option<HeldRow>)]) -> rusqlite::Result<()> {
	for (id, row) in rows {
		match row {
			Some(row) => put_row(db, row)?,
			None => {
				remove(db, std::slice::from_ref(id))?;
			}
		}
	}
	Ok(())
}

/// Forgets the calendar: every event and the sync state (the module is gone for this sign-in).
pub fn clear(db: &Connection) -> rusqlite::Result<()> {
	db.execute("DELETE FROM calendar_event", [])?;
	db.execute("DELETE FROM sync_state WHERE name = ?1", params![STATE_ROW])?;
	Ok(())
}

/// The ids of the events held that a full read of `[from, to)` would answer (the server's filter: starting before
/// its end, and ending at or after its start or repeating), with their hashes.
pub fn hashes_in(db: &Connection, from: i64, to: i64) -> rusqlite::Result<HashMap<String, String>> {
	let mut statement = db.prepare_cached(
		"SELECT id, hash FROM calendar_event WHERE starts_at < ?2 AND (ends_at >= ?1 OR repeat <> 'none')",
	)?;
	let rows = statement.query_map(params![from, to], |row| Ok((row.get(0)?, row.get(1)?)))?;
	rows.collect()
}

pub fn count(db: &Connection) -> rusqlite::Result<i64> {
	db.query_row("SELECT count(*) FROM calendar_event", [], |row| row.get(0))
}

const COLUMNS: &str = "key, id, mailbox_id, title, description, location, attendees, color, repeat, repeat_days,
	repeat_anchor_day, repeat_until, excluded, time_zone, starts_at, ends_at, status, organizer";

fn event_from_row(row: &Row<'_>) -> rusqlite::Result<Event> {
	let repeat = Repeat::parse(&row.get::<_, String>(8)?);
	Ok(Event::new(EventFields {
		key: row.get(0)?,
		id: row.get(1)?,
		mailbox_id: row.get(2)?,
		title: row.get(3)?,
		description: row.get(4)?,
		location: row.get(5)?,
		attendees: parse_attendees(&row.get::<_, String>(6)?),
		color: row.get(7)?,
		repeat,
		repeat_days: if repeat == Repeat::Weekdays { parse_repeat_days(&row.get::<_, String>(9)?) } else { Vec::new() },
		repeat_anchor_day: row.get(10)?,
		repeat_until: row.get(11)?,
		excluded: parse_excluded(&row.get::<_, String>(12)?),
		time_zone: row.get(13)?,
		starts_at: row.get(14)?,
		ends_at: row.get(15)?,
		status: row.get(16)?,
		organizer: row.get(17)?,
	}))
}

/// The events that can have an occurrence overlapping `[start, end)`: single events overlapping it (from the time
/// index alone), and series begun before its end that had not ended before it. In start order.
pub fn events_in_range(db: &Connection, start: i64, end: i64) -> rusqlite::Result<Vec<Event>> {
	let sql = format!(
		"SELECT {COLUMNS} FROM calendar_event WHERE repeat = 'none' AND starts_at < ?2 AND ends_at > ?1
		 UNION ALL
		 SELECT {COLUMNS} FROM calendar_event WHERE repeat <> 'none' AND starts_at < ?2
		   AND (repeat_until IS NULL OR repeat_until + (ends_at - starts_at) > ?1)
		 ORDER BY 15, 1"
	);
	let mut statement = db.prepare_cached(&sql)?;
	let rows = statement.query_map(params![start, end], event_from_row)?;
	rows.collect()
}

/// One event by id.
pub fn event(db: &Connection, id: &str) -> rusqlite::Result<Option<Event>> {
	let sql = format!("SELECT {COLUMNS} FROM calendar_event WHERE id = ?1");
	db.query_row(&sql, params![id], event_from_row).optional()
}

/// The events whose title, location or description match what was typed (every word, each as a prefix), at most
/// `limit`, those nearest to `now` first.
pub fn search(db: &Connection, text: &str, now: i64, limit: usize) -> rusqlite::Result<Vec<Event>> {
	let Some(expression) = crate::schema::fts_expression(text) else { return Ok(Vec::new()) };
	let sql = format!(
		"SELECT {COLUMNS} FROM calendar_event
		 WHERE key IN (SELECT rowid FROM calendar_fts WHERE calendar_fts MATCH ?1)
		 ORDER BY abs(starts_at - ?2), key LIMIT ?3"
	);
	let mut statement = db.prepare_cached(&sql)?;
	let rows = statement.query_map(params![expression, now, limit as i64], event_from_row)?;
	rows.collect()
}

/// The rail's count: today's occurrences that have not ended.
pub fn left_today(db: &Connection, zone: Zone, now: i64) -> rusqlite::Result<i64> {
	let today = layout::date_of(zone, now);
	let end = layout::day_start(zone, today + chrono::Duration::days(1));
	let events = events_in_range(db, now, end)?;
	Ok(expand(&events, now, end, usize::MAX).len() as i64)
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::calendar::parse_instant;
	use serde_json::json;

	fn database() -> Connection {
		let db = Connection::open_in_memory().unwrap();
		for migration in crate::schema::MIGRATIONS {
			db.execute_batch(migration).unwrap();
		}
		db
	}

	fn row(id: &str, title: &str, start: &str, end: &str, repeat: &str) -> Value {
		json!({ "id": id, "title": title, "description": "", "location": "Room 4", "attendees": "[]", "color": "blue",
			"repeat": repeat, "repeatDays": "[]", "repeatAnchorDay": null, "repeatUntil": null,
			"excludedOccurrences": "[]", "timeZone": "Europe/Amsterdam", "startsAt": start, "endsAt": end,
			"status": "confirmed", "updatedAt": "2026-12-01T00:00:00.000Z" })
	}

	#[test]
	fn rows_are_written_once_and_found_by_range_and_words() {
		let db = database();
		let rows = vec![
			row("a", "Design review", "2026-12-16T09:00:00.000Z", "2026-12-16T10:00:00.000Z", "none"),
			row("b", "Standup", "2026-01-05T08:00:00.000Z", "2026-01-05T08:15:00.000Z", "daily"),
			row("c", "Old lunch", "2025-01-05T12:00:00.000Z", "2025-01-05T13:00:00.000Z", "none"),
		];
		assert_eq!(upsert(&db, &rows).unwrap(), 3);
		assert_eq!(upsert(&db, &rows).unwrap(), 0, "unchanged rows are left alone");
		let mut changed = rows[0].clone();
		changed["title"] = json!("Design review (moved)");
		assert_eq!(upsert(&db, &[changed]).unwrap(), 1);
		let start = parse_instant("2026-12-16T00:00:00.000Z").unwrap();
		let end = parse_instant("2026-12-17T00:00:00.000Z").unwrap();
		let events = events_in_range(&db, start, end).unwrap();
		assert_eq!(events.iter().map(|event| event.id.as_str()).collect::<Vec<_>>(), vec!["b", "a"]);
		assert_eq!(expand(&events, start, end, usize::MAX).len(), 2);
		let found = search(&db, "revi mov", start, 10).unwrap();
		assert_eq!(found.len(), 1);
		assert_eq!(found[0].title, "Design review (moved)");
		assert!(search(&db, "review", start, 10).unwrap().len() == 1, "the old title is out of the index");
		assert_eq!(search(&db, "room", start, 10).unwrap().len(), 3);
		let window = hashes_in(&db, start, end).unwrap();
		assert_eq!(window.len(), 2, "the series and the event that day");
		assert_eq!(remove(&db, &["a".into(), "x".into()]).unwrap(), 1);
		assert!(search(&db, "design", start, 10).unwrap().is_empty());
		assert_eq!(count(&db).unwrap(), 2);
	}

	#[test]
	fn the_state_says_what_it_covers() {
		let db = database();
		assert_eq!(held(&db).unwrap(), None);
		let state =
			Held { state: Some("00000000000000ab-4".into()), from: 100, to: 200, extra: vec![(250, 300)], read_at: 5 };
		save_held(&db, &state).unwrap();
		assert_eq!(held(&db).unwrap(), Some(state.clone()));
		assert!(state.covers(120, 200));
		assert!(!state.covers(120, 201));
		assert!(state.covers(250, 280));
		assert!(!state.covers(50, 120));
		let joined = Held { extra: vec![(200, 300)], ..state };
		assert!(joined.covers(150, 300));
	}
}
