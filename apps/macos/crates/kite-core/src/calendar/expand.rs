//! `calendar::expand`: the occurrences of events in a range, a port of `expandToolEvents` in
//! `src/lib/calendar/tool-occurrences.ts` (PLAN.md 7.3, decision 20). A series repeats in its own zone: a weekly
//! meeting at 09:00 in Amsterdam stays at 09:00 Amsterdam time across the clock change, wherever the Mac is. Nothing
//! of it is stored; the view asks for the range it draws.
//!
//! The port keeps the web's rules exactly, quirks included, and `apps/macos/scripts/gen-calendar-fixtures.mjs` has
//! the web's code write the cases the tests compare against (`tests/fixtures/calendar-occurrences.json`):
//! - the first occurrence is the event's own start; the `n`th is the start's wall-clock time `n` days, weeks or
//!   months on, in the event's zone (a monthly series on the 31st falls on the last day of shorter months, and on
//!   its `repeatAnchorDay` when it has one);
//! - an occurrence starting at or after the range's end or the series' `repeatUntil` ends the series; one ending at
//!   or before the range's start, or whose start is excluded, is skipped; `weekdays` keeps only its days (0 is
//!   Sunday) in the event's zone;
//! - at most 400 steps per series from just before the range, and at most `max` occurrences in all (the web stops
//!   the moment it has `max`, so which events fill it follows their order);
//! - sorted by start, stable.

use chrono::{Datelike, Duration, NaiveDate};

use super::zone::{self, Clock, DAY_MS, Offsets};
use super::{Event, Repeat};

/// The web's cap for its assistant tool; the views ask for more.
pub const TOOL_MAX: usize = 500;
/// The most steps one series takes from where the range begins (the web's 400).
const STEPS: i64 = 400;

/// One occurrence: which event (an index into the slice given to [`expand`]) and when.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Occurrence {
	pub event: usize,
	/// Unix milliseconds.
	pub starts_at: i64,
	pub ends_at: i64,
}

impl Occurrence {
	/// The web's id: the event's own for a single event, `<id>@<start ms>` for an occurrence of a series.
	pub fn id(&self, events: &[Event]) -> String {
		let event = &events[self.event];
		if event.repeat == Repeat::None { event.id.clone() } else { format!("{}@{}", event.id, self.starts_at) }
	}
}

/// The occurrences of `events` that overlap `[start, end)` (Unix milliseconds), at most `max`.
pub fn expand(events: &[Event], start: i64, end: i64, max: usize) -> Vec<Occurrence> {
	let mut result = Vec::new();
	// Each zone's offsets over the stretch the steps look at (a month before the range for a monthly series), once.
	let mut zones: Vec<Offsets> = Vec::new();
	for (index, event) in events.iter().enumerate() {
		let zone = event.zone();
		let offsets = match zones.iter().position(|offsets| offsets.zone() == zone) {
			Some(position) => &zones[position],
			None => {
				zones.push(Offsets::new(zone, start - 40 * DAY_MS, end + 2 * DAY_MS));
				&zones[zones.len() - 1]
			}
		};
		if expand_event(index, event, offsets, start, end, max, &mut result) {
			break;
		}
	}
	// Stable, as the web's sort of ISO strings is for the same instants.
	result.sort_by_key(|occurrence| occurrence.starts_at);
	result
}

/// One event's occurrences into `result`. True when `result` reached `max`.
fn expand_event(
	index: usize,
	event: &Event,
	zone: &Offsets,
	start: i64,
	end: i64,
	max: usize,
	result: &mut Vec<Occurrence>,
) -> bool {
	let duration = event.ends_at - event.starts_at;
	if event.repeat == Repeat::None {
		let at = event.starts_at;
		if at >= end || event.repeat_until.is_some_and(|until| at >= until) {
			return false;
		}
		if at + duration <= start || event.is_excluded(at) {
			return false;
		}
		result.push(Occurrence { event: index, starts_at: at, ends_at: at + duration });
		return result.len() >= max;
	}
	let first = zone.wall_ms(event.starts_at);
	let target = zone.wall_ms(start - duration);
	let initial = if event.repeat == Repeat::Monthly {
		let (first, target) = (zone::fields(first), zone::fields(target));
		(((target.year() - first.year()) as i64) * 12 + target.month() as i64 - first.month() as i64 - 1).max(0)
	} else {
		let step = if event.repeat == Repeat::Weekly { 7 } else { 1 };
		((target - first).div_euclid(DAY_MS * step) - 1).max(0)
	};
	for step in initial..initial + STEPS {
		let (at, wall) = occurrence_start(event, zone, first, step);
		if at >= end || event.repeat_until.is_some_and(|until| at >= until) {
			break;
		}
		if at + duration <= start || event.is_excluded(at) {
			continue;
		}
		if event.repeat == Repeat::Weekdays {
			// The day it falls on in its zone (a start moved out of a skipped hour can change the day).
			let day = zone::weekday(wall.unwrap_or_else(|| zone.wall_ms(at)));
			if !event.repeat_days.contains(&(day as u8)) {
				continue;
			}
		}
		result.push(Occurrence { event: index, starts_at: at, ends_at: at + duration });
		if result.len() >= max {
			return true;
		}
	}
	false
}

/// `occurrenceStart`: the `step`th start, with its wall-clock time when that is certainly what the instant reads as
/// (so the weekday check need not convert it back).
fn occurrence_start(event: &Event, zone: impl Clock, first_wall: i64, step: i64) -> (i64, Option<i64>) {
	if step == 0 {
		return (event.starts_at, Some(first_wall));
	}
	let wall = if event.repeat == Repeat::Monthly {
		let fields = zone::fields(first_wall);
		let day = event.repeat_anchor_day.unwrap_or(fields.day() as i64);
		let months = fields.year() as i64 * 12 + fields.month0() as i64 + step;
		let (year, month) = (months.div_euclid(12) as i32, months.rem_euclid(12) as u32 + 1);
		let Some(first_of_month) = NaiveDate::from_ymd_opt(year, month, 1) else { return (i64::MAX, None) };
		// `setUTCDate(min(day, last))`: a day below 1 counts back from the month's first, as a `Date` does.
		let day = day.min(zone::days_in_month(year, month) as i64);
		let date = first_of_month + Duration::days(day - 1);
		zone::wall(date.and_time(fields.time()))
	} else {
		let days = step * if event.repeat == Repeat::Weekly { 7 } else { 1 };
		first_wall + days * DAY_MS
	};
	let at = zone.instant_ms(wall);
	(at, (zone.wall_ms(at) == wall).then_some(wall))
}

#[cfg(test)]
mod tests {
	use super::*;
	use serde_json::Value;

	/// The web's answers (`gen-calendar-fixtures.mjs`): every case's events, range, cap and occurrences.
	const FIXTURES: &str = include_str!("../../tests/fixtures/calendar-occurrences.json");

	#[test]
	fn expand_matches_the_web() {
		let fixtures: Value = serde_json::from_str(FIXTURES).unwrap();
		let cases = fixtures["cases"].as_array().unwrap();
		assert!(cases.len() >= 20, "{} cases", cases.len());
		for case in cases {
			let name = case["name"].as_str().unwrap();
			let events: Vec<Event> = case["events"]
				.as_array()
				.unwrap()
				.iter()
				.map(|row| Event::from_server(row).unwrap_or_else(|| panic!("{name}: unreadable row {row}")))
				.collect();
			let start = super::super::parse_instant(case["start"].as_str().unwrap()).unwrap();
			let end = super::super::parse_instant(case["end"].as_str().unwrap()).unwrap();
			let max = case["max"].as_u64().unwrap() as usize;
			let got: Vec<(String, i64, i64)> = expand(&events, start, end, max)
				.iter()
				.map(|occurrence| (occurrence.id(&events), occurrence.starts_at, occurrence.ends_at))
				.collect();
			let want: Vec<(String, i64, i64)> = case["occurrences"]
				.as_array()
				.unwrap()
				.iter()
				.map(|occurrence| {
					(
						occurrence["id"].as_str().unwrap().to_string(),
						super::super::parse_instant(occurrence["startsAt"].as_str().unwrap()).unwrap(),
						super::super::parse_instant(occurrence["endsAt"].as_str().unwrap()).unwrap(),
					)
				})
				.collect();
			assert_eq!(got, want, "{name}");
		}
	}
}
