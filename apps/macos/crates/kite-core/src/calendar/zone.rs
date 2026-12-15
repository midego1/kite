//! Time zones as the web reads them (`src/lib/time/utils.ts`): a zone name is what `Intl.DateTimeFormat` accepts
//! (an IANA name in any case, or a fixed offset such as `+01:00`), and anything else, or nothing, is UTC
//! (`normalizeTimeZone`). Wall-clock fields are a `NaiveDateTime` (the web keeps them in a `Date` read as UTC).

use chrono::{DateTime, Datelike, NaiveDate, NaiveDateTime, Offset, TimeZone};
use chrono_tz::Tz;

/// A zone an event repeats in, or the one the grid draws in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Zone {
	Named(Tz),
	/// A fixed offset east of UTC, in seconds.
	Fixed(i32),
}

impl Zone {
	pub const UTC: Zone = Zone::Named(Tz::UTC);

	/// `normalizeTimeZone`: the zone a name stands for, UTC when it names none.
	pub fn parse(name: Option<&str>) -> Zone {
		let name = name.unwrap_or("").trim();
		if name.is_empty() {
			return Zone::UTC;
		}
		if let Some(seconds) = fixed_offset(name) {
			return Zone::Fixed(seconds);
		}
		// `Intl` ignores case; the exact name is the usual case, so the slower look comes second.
		name.parse::<Tz>()
			.ok()
			.or_else(|| chrono_tz::TZ_VARIANTS.iter().copied().find(|tz| tz.name().eq_ignore_ascii_case(name)))
			.map(Zone::Named)
			.unwrap_or(Zone::UTC)
	}

	/// The zone's name as the web writes it back.
	pub fn name(&self) -> String {
		match self {
			Zone::Named(tz) => tz.name().to_string(),
			Zone::Fixed(seconds) => {
				let sign = if *seconds < 0 { '-' } else { '+' };
				let minutes = seconds.unsigned_abs() / 60;
				format!("{sign}{:02}:{:02}", minutes / 60, minutes % 60)
			}
		}
	}

	/// The offset from UTC at an instant, in milliseconds.
	pub fn offset_ms(&self, utc_ms: i64) -> i64 {
		match self {
			Zone::Fixed(seconds) => *seconds as i64 * 1000,
			Zone::Named(tz) => match DateTime::from_timestamp_millis(utc_ms) {
				Some(at) => tz.offset_from_utc_datetime(&at.naive_utc()).fix().local_minus_utc() as i64 * 1000,
				None => 0,
			},
		}
	}

	/// `zonedDateFields`: the wall clock at an instant, as milliseconds of a UTC calendar (what the web's field
	/// `Date` holds). Seconds and milliseconds come along.
	pub fn wall_ms(&self, utc_ms: i64) -> i64 {
		utc_ms + self.offset_ms(utc_ms)
	}

	/// `dateFromZonedFields`: the instant a wall-clock time names. A repeated time is the earlier instant; a time
	/// that does not exist (the hour skipped in spring) moves forward. The same three samples as the web, so a series
	/// lands on the same instants in both.
	pub fn instant_ms(&self, wall_ms: i64) -> i64 {
		if let Zone::Fixed(seconds) = self {
			return wall_ms - *seconds as i64 * 1000;
		}
		instant_with(|at| self.offset_ms(at), wall_ms)
	}

	/// The Mac's own zone (System Settings), UTC when it cannot be read.
	pub fn system() -> Zone {
		if let Ok(name) = std::env::var("TZ")
			&& !name.is_empty()
		{
			return Zone::parse(Some(name.trim_start_matches(':')));
		}
		iana_time_zone::get_timezone().map(|name| Zone::parse(Some(&name))).unwrap_or(Zone::UTC)
	}
}

pub const DAY_MS: i64 = 86_400_000;

/// `dateFromZonedFields` over any way of reading the offset at an instant.
fn instant_with(offset_ms: impl Fn(i64) -> i64, wall_ms: i64) -> i64 {
	let before = offset_ms(wall_ms - DAY_MS);
	let at = offset_ms(wall_ms);
	let after = offset_ms(wall_ms + DAY_MS);
	// One offset around it: the one candidate is the answer, whatever it reads as.
	if before == at && at == after {
		return wall_ms - at;
	}
	let mut candidates: Vec<i64> = Vec::with_capacity(3);
	for offset in [before, at, after] {
		let candidate = wall_ms - offset;
		if !candidates.contains(&candidate) {
			candidates.push(candidate);
		}
	}
	candidates.sort_unstable();
	let wall = |candidate: i64| candidate + offset_ms(candidate);
	candidates
		.iter()
		.copied()
		.find(|candidate| wall(*candidate) == wall_ms)
		.or_else(|| candidates.iter().copied().find(|candidate| wall(*candidate) > wall_ms))
		.unwrap_or(candidates[candidates.len() - 1])
}

/// Reading a zone's wall clock: [`Zone`] itself, or its [`Offsets`] over a stretch of time.
pub trait Clock: Copy {
	fn wall_ms(self, utc_ms: i64) -> i64;
	fn instant_ms(self, wall_ms: i64) -> i64;
}

impl Clock for Zone {
	fn wall_ms(self, utc_ms: i64) -> i64 {
		Zone::wall_ms(&self, utc_ms)
	}

	fn instant_ms(self, wall_ms: i64) -> i64 {
		Zone::instant_ms(&self, wall_ms)
	}
}

/// The longest stretch [`Offsets`] works out ahead; a longer one reads the zone each time.
const OFFSETS_MAX_SPAN: i64 = 400 * DAY_MS;
/// How often [`Offsets`] samples the zone: no zone changes its offset twice within this.
const OFFSETS_SAMPLE: i64 = DAY_MS / 2;

/// A zone's offsets over a stretch of time, worked out once (a screen of the grid, the range a series is expanded
/// over), so converting thousands of occurrences costs a comparison each instead of a look into the zone database.
/// Each change of offset inside the stretch is found to the millisecond; outside it, or for a stretch too long,
/// the zone is read as usual. The answers are the zone's own.
#[derive(Clone, Debug)]
pub struct Offsets {
	zone: Zone,
	from: i64,
	to: i64,
	/// From which instant on each offset holds, in order; empty: read the zone.
	steps: Vec<(i64, i64)>,
}

impl Offsets {
	pub fn new(zone: Zone, from: i64, to: i64) -> Offsets {
		let mut steps = Vec::new();
		if matches!(zone, Zone::Named(_)) && to > from && to - from <= OFFSETS_MAX_SPAN {
			let mut offset = zone.offset_ms(from);
			steps.push((from, offset));
			let mut at = from;
			while at < to {
				let next = (at + OFFSETS_SAMPLE).min(to);
				let next_offset = zone.offset_ms(next);
				if next_offset != offset {
					// The first millisecond of the new offset.
					let (mut low, mut high) = (at, next);
					while high - low > 1 {
						let middle = low + (high - low) / 2;
						if zone.offset_ms(middle) == offset {
							low = middle;
						} else {
							high = middle;
						}
					}
					steps.push((high, next_offset));
					offset = next_offset;
				}
				at = next;
			}
		}
		Offsets { zone, from, to, steps }
	}

	pub fn zone(&self) -> Zone {
		self.zone
	}

	pub fn offset_ms(&self, utc_ms: i64) -> i64 {
		if self.steps.is_empty() || utc_ms < self.from || utc_ms > self.to {
			return self.zone.offset_ms(utc_ms);
		}
		let index = self.steps.partition_point(|(start, _)| *start <= utc_ms);
		self.steps[index.saturating_sub(1)].1
	}
}

impl Clock for &Offsets {
	fn wall_ms(self, utc_ms: i64) -> i64 {
		utc_ms + self.offset_ms(utc_ms)
	}

	fn instant_ms(self, wall_ms: i64) -> i64 {
		match self.zone {
			Zone::Fixed(seconds) => wall_ms - seconds as i64 * 1000,
			Zone::Named(_) => instant_with(|at| self.offset_ms(at), wall_ms),
		}
	}
}

/// `±HH:MM`, `±HHMM` or `±HH`, as `Intl` accepts it.
fn fixed_offset(name: &str) -> Option<i32> {
	let (sign, rest) = match name.as_bytes().first()? {
		b'+' => (1, &name[1..]),
		b'-' => (-1, &name[1..]),
		_ => return None,
	};
	let digits: String = rest.chars().filter(|c| *c != ':').collect();
	if !digits.chars().all(|c| c.is_ascii_digit()) || rest.matches(':').count() > 1 {
		return None;
	}
	let (hours, minutes) = match (digits.len(), rest.contains(':')) {
		(2, false) => (digits.parse::<i32>().ok()?, 0),
		(4, colon) if !colon || rest.find(':') == Some(2) => (digits[..2].parse().ok()?, digits[2..].parse().ok()?),
		_ => return None,
	};
	if hours > 23 || minutes > 59 {
		return None;
	}
	Some(sign * (hours * 3600 + minutes * 60))
}

/// Wall-clock milliseconds as fields.
pub fn fields(wall_ms: i64) -> NaiveDateTime {
	DateTime::from_timestamp_millis(wall_ms).map(|at| at.naive_utc()).unwrap_or_default()
}

/// Fields as wall-clock milliseconds.
pub fn wall(fields: NaiveDateTime) -> i64 {
	fields.and_utc().timestamp_millis()
}

/// The day of the week of wall-clock milliseconds, 0 for Sunday (`getUTCDay`).
pub fn weekday(wall_ms: i64) -> u32 {
	fields(wall_ms).weekday().num_days_from_sunday()
}

/// The days in a month (`month` 1 to 12).
pub fn days_in_month(year: i32, month: u32) -> u32 {
	let (next_year, next_month) = if month == 12 { (year + 1, 1) } else { (year, month + 1) };
	match (NaiveDate::from_ymd_opt(year, month, 1), NaiveDate::from_ymd_opt(next_year, next_month, 1)) {
		(Some(first), Some(next)) => (next - first).num_days() as u32,
		_ => 30,
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn utc(text: &str) -> i64 {
		DateTime::parse_from_rfc3339(text).unwrap().timestamp_millis()
	}

	#[test]
	fn names_parse_as_intl_reads_them() {
		assert_eq!(Zone::parse(None), Zone::UTC);
		assert_eq!(Zone::parse(Some("")), Zone::UTC);
		assert_eq!(Zone::parse(Some("bogus")), Zone::UTC);
		assert_eq!(Zone::parse(Some("europe/amsterdam")), Zone::Named(Tz::Europe__Amsterdam));
		assert_eq!(Zone::parse(Some("+01:00")), Zone::Fixed(3600));
		assert_eq!(Zone::parse(Some("-0530")), Zone::Fixed(-19800));
		assert_eq!(Zone::parse(Some("+05")), Zone::Fixed(18000));
		assert_eq!(Zone::parse(Some("+5")), Zone::UTC);
		assert_eq!(Zone::parse(Some("+24:00")), Zone::UTC);
		assert_eq!(Zone::Fixed(-19800).name(), "-05:30");
	}

	#[test]
	fn wall_times_in_gaps_move_forward_and_repeats_take_the_earlier() {
		let amsterdam = Zone::parse(Some("Europe/Amsterdam"));
		// 2026-03-29 02:30 does not exist: 03:30 CEST.
		let gap = wall(NaiveDate::from_ymd_opt(2026, 3, 29).unwrap().and_hms_opt(2, 30, 0).unwrap());
		assert_eq!(amsterdam.instant_ms(gap), utc("2026-03-29T01:30:00Z"));
		// 2026-10-25 02:30 happens twice: the first, in CEST.
		let repeated = wall(NaiveDate::from_ymd_opt(2026, 10, 25).unwrap().and_hms_opt(2, 30, 0).unwrap());
		assert_eq!(amsterdam.instant_ms(repeated), utc("2026-10-25T00:30:00Z"));
		assert_eq!(
			amsterdam.wall_ms(utc("2026-07-01T10:00:00Z")),
			wall(NaiveDate::from_ymd_opt(2026, 7, 1).unwrap().and_hms_opt(12, 0, 0).unwrap())
		);
		assert_eq!(days_in_month(2028, 2), 29);
		assert_eq!(weekday(utc("2026-12-13T12:00:00Z")), 0);
	}

	#[test]
	fn offsets_worked_out_once_read_as_the_zone() {
		for name in ["Europe/Amsterdam", "America/Santiago", "Australia/Lord_Howe", "Asia/Tokyo", "+05:30"] {
			let zone = Zone::parse(Some(name));
			let (from, to) = (utc("2026-09-01T00:00:00Z"), utc("2027-05-01T00:00:00Z"));
			let offsets = Offsets::new(zone, from, to);
			// Every 7 minutes and 13 seconds across both clock changes, and a little outside the stretch.
			let mut at = from - 3 * DAY_MS;
			while at < to + 3 * DAY_MS {
				assert_eq!((&offsets).wall_ms(at), zone.wall_ms(at), "{name} at {at}");
				let wall = zone.wall_ms(at);
				assert_eq!((&offsets).instant_ms(wall), zone.instant_ms(wall), "{name} wall {wall}");
				// The hour skipped in spring and the one repeated in autumn, from the wall clock's side.
				assert_eq!((&offsets).instant_ms(wall + 1_800_000), zone.instant_ms(wall + 1_800_000), "{name}");
				at += 433_000;
			}
		}
	}
}
