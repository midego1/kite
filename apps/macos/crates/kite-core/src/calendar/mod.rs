//! The Agenda (PLAN.md 7.3): the calendar's local copy, its sync and the pure parts its views draw with.
//!
//! - [`Event`]: one row of Kite's `calendar_events` as `GET /api/calendar/events` and `/changes` send it.
//! - [`expand`]: a series' occurrences in a range, in the event's own zone (decision 20).
//! - [`layout`]: the periods (day, week, month), the columns of overlapping blocks, the all-day strip.
//! - [`store`]: the `calendar_event` table and its full-text index (migration 5), what the views read.
//! - [`sync`]: the sync task: the window from a year back to two years ahead, then the change log (B9).

pub mod expand;
pub mod layout;
pub mod reminders;
pub mod screen;
pub mod store;
pub mod sync;
pub mod text;
pub mod write;
pub mod zone;

use chrono::DateTime;
use serde_json::Value;
use sha2::{Digest, Sha256};

pub use expand::{Occurrence, expand};
pub use zone::Zone;

/// The module's name: its sync task, its section, its commands' prefix.
pub const NAME: &str = "calendar";
/// The JMAP capability whose `modules` must name the calendar (B8).
pub const APP_CAPABILITY: &str = "urn:kite:app";
/// The scope that reads it.
pub const READ_SCOPE: &str = "calendar:read";

/// How an event repeats (Kite's five rules).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Repeat {
	None,
	Daily,
	Weekly,
	Monthly,
	/// On the days of [`Event::repeat_days`].
	Weekdays,
}

impl Repeat {
	/// `normalizeCalendarRepeat`: anything else is none.
	pub fn parse(value: &str) -> Repeat {
		match value {
			"daily" => Repeat::Daily,
			"weekly" => Repeat::Weekly,
			"monthly" => Repeat::Monthly,
			"weekdays" => Repeat::Weekdays,
			_ => Repeat::None,
		}
	}

	pub fn as_str(&self) -> &'static str {
		match self {
			Repeat::None => "none",
			Repeat::Daily => "daily",
			Repeat::Weekly => "weekly",
			Repeat::Monthly => "monthly",
			Repeat::Weekdays => "weekdays",
		}
	}
}

/// An event as the views and [`expand`] use it. Times are Unix milliseconds.
#[derive(Clone, Debug, PartialEq)]
pub struct Event {
	/// The local key (the full-text index's rowid); 0 for a row not stored.
	pub key: i64,
	pub id: String,
	pub mailbox_id: Option<String>,
	pub title: String,
	pub description: String,
	pub location: String,
	pub attendees: Vec<String>,
	pub color: String,
	pub repeat: Repeat,
	/// Sorted, unique, 0 (Sunday) to 6.
	pub repeat_days: Vec<u8>,
	pub repeat_anchor_day: Option<i64>,
	pub repeat_until: Option<i64>,
	/// Sorted starts of occurrences left out of the series.
	pub excluded: Vec<i64>,
	pub time_zone: Option<String>,
	pub starts_at: i64,
	pub ends_at: i64,
	/// `confirmed` or `tentative`.
	pub status: String,
	pub organizer: Option<String>,
	zone: Zone,
}

impl Event {
	/// Reads a row of the server's (camelCase, dates as ISO strings, lists as JSON text). None without an id or a
	/// readable start and end.
	pub fn from_server(row: &Value) -> Option<Event> {
		let text = |name: &str| row.get(name).and_then(Value::as_str).unwrap_or_default().to_string();
		let optional = |name: &str| row.get(name).and_then(Value::as_str).map(str::to_string);
		let id = row.get("id")?.as_str()?.to_string();
		let starts_at = parse_instant(row.get("startsAt")?.as_str()?)?;
		let ends_at = parse_instant(row.get("endsAt")?.as_str()?)?;
		Some(Event::new(EventFields {
			key: 0,
			id,
			mailbox_id: optional("mailboxId"),
			title: text("title"),
			description: text("description"),
			location: text("location"),
			attendees: parse_attendees(row.get("attendees").and_then(Value::as_str).unwrap_or("[]")),
			color: text("color"),
			repeat: Repeat::parse(row.get("repeat").and_then(Value::as_str).unwrap_or("none")),
			repeat_days: parse_repeat_days(row.get("repeatDays").and_then(Value::as_str).unwrap_or("[]")),
			repeat_anchor_day: row.get("repeatAnchorDay").and_then(Value::as_i64),
			repeat_until: row.get("repeatUntil").and_then(Value::as_str).and_then(parse_instant),
			excluded: parse_excluded(row.get("excludedOccurrences").and_then(Value::as_str).unwrap_or("[]")),
			time_zone: optional("timeZone"),
			starts_at,
			ends_at,
			status: row.get("status").and_then(Value::as_str).unwrap_or("confirmed").to_string(),
			organizer: optional("organizer"),
		}))
	}

	pub fn new(fields: EventFields) -> Event {
		let zone = Zone::parse(fields.time_zone.as_deref());
		Event {
			key: fields.key,
			id: fields.id,
			mailbox_id: fields.mailbox_id,
			title: fields.title,
			description: fields.description,
			location: fields.location,
			attendees: fields.attendees,
			color: fields.color,
			repeat: fields.repeat,
			repeat_days: fields.repeat_days,
			repeat_anchor_day: fields.repeat_anchor_day,
			repeat_until: fields.repeat_until,
			excluded: fields.excluded,
			time_zone: fields.time_zone,
			starts_at: fields.starts_at,
			ends_at: fields.ends_at,
			status: fields.status,
			organizer: fields.organizer,
			zone,
		}
	}

	/// The zone it repeats in.
	pub fn zone(&self) -> Zone {
		self.zone
	}

	pub fn is_excluded(&self, at: i64) -> bool {
		!self.excluded.is_empty() && self.excluded.binary_search(&at).is_ok()
	}

	pub fn tentative(&self) -> bool {
		self.status == "tentative"
	}

	/// Its colour as an index into the label colours (`kite_glass::tokens::LABEL_COLORS`).
	pub fn color_index(&self) -> usize {
		color_index(&self.color)
	}
}

/// Everything [`Event::new`] takes.
pub struct EventFields {
	pub key: i64,
	pub id: String,
	pub mailbox_id: Option<String>,
	pub title: String,
	pub description: String,
	pub location: String,
	pub attendees: Vec<String>,
	pub color: String,
	pub repeat: Repeat,
	pub repeat_days: Vec<u8>,
	pub repeat_anchor_day: Option<i64>,
	pub repeat_until: Option<i64>,
	pub excluded: Vec<i64>,
	pub time_zone: Option<String>,
	pub starts_at: i64,
	pub ends_at: i64,
	pub status: String,
	pub organizer: Option<String>,
}

/// Unix milliseconds of an ISO date (`2026-12-15T09:30:00.000Z`).
pub fn parse_instant(text: &str) -> Option<i64> {
	DateTime::parse_from_rfc3339(text).ok().map(|at| at.timestamp_millis())
}

/// `parseCalendarRepeatDays`: whole numbers 0 to 6, unique and sorted; anything unreadable is none.
pub fn parse_repeat_days(json: &str) -> Vec<u8> {
	let Ok(Value::Array(items)) = serde_json::from_str::<Value>(json) else { return Vec::new() };
	let mut days: Vec<u8> =
		items.iter().filter_map(whole_number).filter(|day| (0..=6).contains(day)).map(|day| day as u8).collect();
	days.sort_unstable();
	days.dedup();
	days
}

/// `parseExcludedOccurrences`: safe whole numbers from 0 (sorted here, for the lookup).
pub fn parse_excluded(json: &str) -> Vec<i64> {
	let Ok(Value::Array(items)) = serde_json::from_str::<Value>(json) else { return Vec::new() };
	let mut excluded: Vec<i64> =
		items.iter().filter_map(whole_number).filter(|at| (0..=MAX_SAFE_INTEGER).contains(at)).collect();
	excluded.sort_unstable();
	excluded
}

/// The attendees' addresses; old malformed data reads as none, as on the web.
pub fn parse_attendees(json: &str) -> Vec<String> {
	match serde_json::from_str::<Value>(json) {
		Ok(Value::Array(items)) => items.iter().filter_map(|item| item.as_str().map(str::to_string)).collect(),
		_ => Vec::new(),
	}
}

const MAX_SAFE_INTEGER: i64 = (1 << 53) - 1;

/// A JSON number that `Number.isInteger` (and, within its range, `isSafeInteger`) accepts.
fn whole_number(value: &Value) -> Option<i64> {
	if let Some(number) = value.as_i64() {
		return Some(number);
	}
	let number = value.as_f64()?;
	(number.fract() == 0.0 && number.abs() <= MAX_SAFE_INTEGER as f64).then_some(number as i64)
}

/// The web's event colours (`FOLDER_COLOR_VALUES`), in the order of the label colours: what an event is saved with.
pub const COLORS: [&str; 8] = ["#2563eb", "#7c3aed", "#db2777", "#dc2626", "#ea580c", "#d97706", "#16a34a", "#0d9488"];

/// An event colour's place in [`COLORS`], also for the names the first calendar used (`normalizeCalendarColor`);
/// anything else is the first.
pub fn color_index(color: &str) -> usize {
	const LEGACY: [(&str, usize); 5] = [("blue", 0), ("violet", 1), ("rose", 2), ("orange", 4), ("emerald", 6)];
	COLORS
		.iter()
		.position(|value| *value == color)
		.or_else(|| LEGACY.iter().find(|(name, _)| *name == color).map(|(_, index)| *index))
		.unwrap_or(0)
}

/// A digest of a whole server row, to tell a changed row from an unchanged one when the window is read again
/// (PLAN.md 7.3: not `updatedAt`, which has whole seconds). Keys are taken in sorted order.
pub fn row_hash(row: &Value) -> String {
	fn write(value: &Value, hasher: &mut Sha256) {
		match value {
			Value::Object(map) => {
				let mut keys: Vec<&String> = map.keys().collect();
				keys.sort();
				hasher.update(b"{");
				for key in keys {
					hasher.update(serde_json::to_string(key).unwrap_or_default().as_bytes());
					hasher.update(b":");
					write(&map[key], hasher);
					hasher.update(b",");
				}
				hasher.update(b"}");
			}
			Value::Array(items) => {
				hasher.update(b"[");
				for item in items {
					write(item, hasher);
					hasher.update(b",");
				}
				hasher.update(b"]");
			}
			other => hasher.update(other.to_string().as_bytes()),
		}
	}
	let mut hasher = Sha256::new();
	write(row, &mut hasher);
	hasher.finalize().iter().take(16).map(|byte| format!("{byte:02x}")).collect()
}

#[cfg(test)]
mod tests {
	use super::*;
	use serde_json::json;

	#[test]
	fn rows_parse_as_the_web_reads_them() {
		let row = json!({
			"id": "e1", "title": "Standup", "startsAt": "2026-12-14T08:00:00.000Z", "endsAt": "2026-12-14T08:15:00.000Z",
			"repeat": "weekdays", "repeatDays": "[5, 1, 1, 7, 2.0, \"3\"]", "excludedOccurrences": "[3, -1, 1.5, 1]",
			"attendees": "not json", "timeZone": "Europe/Amsterdam", "color": "violet", "repeatUntil": null,
		});
		let event = Event::from_server(&row).unwrap();
		assert_eq!(event.repeat, Repeat::Weekdays);
		assert_eq!(event.repeat_days, vec![1, 2, 5]);
		assert_eq!(event.excluded, vec![1, 3]);
		assert!(event.attendees.is_empty());
		assert_eq!(event.color_index(), 1);
		assert_eq!(event.repeat_until, None);
		assert_eq!(event.zone(), Zone::parse(Some("Europe/Amsterdam")));
		assert_eq!(Repeat::parse("yearly"), Repeat::None);
		assert!(Event::from_server(&json!({ "id": "x", "startsAt": "soon" })).is_none());
	}

	#[test]
	fn hashes_ignore_key_order_and_see_every_value() {
		let a = json!({ "id": "e", "title": "A", "updatedAt": "2026-01-01T00:00:00.000Z" });
		let b = json!({ "title": "A", "updatedAt": "2026-01-01T00:00:00.000Z", "id": "e" });
		let c = json!({ "id": "e", "title": "B", "updatedAt": "2026-01-01T00:00:00.000Z" });
		assert_eq!(row_hash(&a), row_hash(&b));
		assert_ne!(row_hash(&a), row_hash(&c));
		assert_eq!(color_index("#0d9488"), 7);
		assert_eq!(color_index("mauve"), 0);
	}
}
