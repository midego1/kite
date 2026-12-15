//! A synthetic calendar for the Agenda's budgets (PLAN.md 7.6): 5,000 events, 500 of them series, as the server
//! sends them, written through the sync task's own `calendar::store::upsert`. Events crowd around today (the
//! weeks a person looks at) and thin out across the sync window (a year back, two ahead); series mix every rule
//! and four zones, some with an end, some with dates left out.

use chrono::{DateTime, SecondsFormat};
use kite_core::calendar::{self, sync::WINDOW_AHEAD_DAYS, sync::WINDOW_BACK_DAYS, zone::DAY_MS};
use rusqlite::Connection;
use serde_json::{Value, json};

use crate::random::SeededRandom;

/// The benchmark's calendar.
pub const EVENTS: usize = 5_000;
pub const SERIES: usize = 500;
const SEED: u64 = 0x6b69_7465_6361_6c00;

const TITLES: [&str; 16] = [
	"Stand-up",
	"Planning",
	"Lunch with Anna",
	"Design review",
	"Dentist",
	"Rotterdam shipment call",
	"Invoice run",
	"One to one",
	"Kite launch sync",
	"Yoga",
	"Board meeting",
	"Retro",
	"Train to Utrecht",
	"Customer demo",
	"Focus time",
	"Dinner",
];
const PLACES: [&str; 6] = ["", "", "Room 4", "Café de Kaap", "Online", "Wilhelminakade 12, Rotterdam"];
const COLORS: [&str; 8] = ["blue", "purple", "pink", "red", "orange", "yellow", "green", "teal"];
const ZONES: [&str; 4] = ["Europe/Amsterdam", "Europe/Amsterdam", "America/New_York", "Asia/Tokyo"];

fn iso(ms: i64) -> String {
	DateTime::from_timestamp_millis(ms).map(|at| at.to_rfc3339_opts(SecondsFormat::Millis, true)).unwrap_or_default()
}

/// The `n`th event's server row, `now_ms` being today. Series are the first [`SERIES`].
pub fn row(random: &mut SeededRandom, n: usize, now_ms: i64) -> Value {
	let today = now_ms - now_ms.rem_euclid(DAY_MS);
	let day = if n < SERIES || random.chance(0.6) {
		// Near today: three months either side.
		random.int(-90, 90)
	} else {
		random.int(-WINDOW_BACK_DAYS + 1, WINDOW_AHEAD_DAYS - 1)
	};
	let whole_day = n >= SERIES && random.chance(0.05);
	let (starts_at, ends_at) = if whole_day {
		let start = today + day * DAY_MS - 3_600_000;
		(start, start + random.int(1, 3) * DAY_MS)
	} else {
		let start = today + day * DAY_MS + random.int(14, 38) * 1_800_000;
		(start, start + random.pick(&[15, 30, 45, 60, 60, 90, 120]) * 60_000)
	};
	let (repeat, days, until, excluded) = if n < SERIES {
		let repeat = random.pick(&["daily", "weekly", "weekly", "weekdays", "weekdays", "monthly"]);
		let days: Vec<i64> = if repeat == "weekdays" {
			let mut days: Vec<i64> = (1..=5).filter(|_| random.chance(0.5)).collect();
			if days.is_empty() {
				days.push(random.int(1, 5));
			}
			days
		} else {
			Vec::new()
		};
		let until = random.chance(0.4).then(|| iso(starts_at + random.int(20, 400) * DAY_MS));
		let excluded: Vec<String> =
			if repeat == "weekly" && random.chance(0.3) { vec![iso(starts_at + 14 * DAY_MS)] } else { Vec::new() };
		(repeat, days, until, excluded)
	} else {
		("none", Vec::new(), None, Vec::new())
	};
	let title = TITLES[random.int(0, TITLES.len() as i64 - 1) as usize];
	json!({
		"id": format!("evt_bench{n:05}"),
		"mailboxId": null,
		"title": title,
		"description": if random.chance(0.3) { "Agenda: the numbers, the plan, what is next." } else { "" },
		"location": random.pick(&PLACES),
		"attendees": if random.chance(0.2) { "[\"anna@example.com\",\"ben@example.com\"]" } else { "[]" },
		"color": random.pick(&COLORS),
		"repeat": repeat,
		"repeatDays": serde_json::to_string(&days).unwrap_or_default(),
		"repeatAnchorDay": null,
		"repeatUntil": until,
		"excludedOccurrences": serde_json::to_string(&excluded).unwrap_or_default(),
		"timeZone": random.pick(&ZONES),
		"startsAt": iso(starts_at),
		"endsAt": iso(ends_at),
		"status": if random.chance(0.05) { "tentative" } else { "confirmed" },
		"organizer": null,
		"updatedAt": iso(now_ms),
	})
}

/// Every row of the benchmark's calendar.
pub fn rows(now_ms: i64) -> Vec<Value> {
	let mut random = SeededRandom::new(SEED);
	(0..EVENTS).map(|n| row(&mut random, n, now_ms)).collect()
}

/// Writes the calendar into an account's cache in one transaction, as a first sync of the window does.
pub fn seed(db: &Connection, now_ms: i64) -> rusqlite::Result<usize> {
	let transaction = db.unchecked_transaction()?;
	let written = calendar::store::upsert(&transaction, &rows(now_ms))?;
	transaction.commit()?;
	Ok(written)
}

/// 200 of the events, changed as another device would change them (moved an hour, renamed), for the delta budget:
/// `round` picks which.
pub fn changed(rows: &[Value], round: usize) -> Vec<Value> {
	rows.iter()
		.skip((round * 37) % (rows.len() - 200).max(1))
		.take(200)
		.map(|row| {
			let mut row = row.clone();
			let shift =
				|text: &Value| calendar::parse_instant(text.as_str().unwrap_or_default()).map(|at| iso(at + 3_600_000));
			row["startsAt"] = json!(shift(&row["startsAt"]));
			row["endsAt"] = json!(shift(&row["endsAt"]));
			row["title"] = json!(format!("{} (moved)", row["title"].as_str().unwrap_or_default()));
			row
		})
		.collect()
}

#[cfg(test)]
mod tests {
	use super::*;
	use kite_core::calendar::store;

	#[test]
	fn the_calendar_seeds_and_changes() {
		let db = Connection::open_in_memory().unwrap();
		for migration in kite_core::schema::MIGRATIONS {
			db.execute_batch(migration).unwrap();
		}
		let now = 1_765_800_000_000;
		assert_eq!(seed(&db, now).unwrap(), EVENTS);
		assert_eq!(store::count(&db).unwrap(), EVENTS as i64);
		let series: i64 =
			db.query_row("SELECT count(*) FROM calendar_event WHERE repeat <> 'none'", [], |row| row.get(0)).unwrap();
		assert_eq!(series, SERIES as i64);
		// The same seed gives the same rows.
		assert_eq!(rows(now), rows(now));
		let all = rows(now);
		let moved = changed(&all, 3);
		assert_eq!(moved.len(), 200);
		assert_eq!(store::upsert(&db, &moved).unwrap(), 200);
		assert_eq!(store::upsert(&db, &moved).unwrap(), 0, "the same rows again change nothing");
	}
}
