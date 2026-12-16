//! Dates for the list and the reader, in local time (libc `localtime_r`, no date library).

use std::time::{SystemTime, UNIX_EPOCH};

const WEEKDAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

#[derive(Clone, Copy)]
struct Local {
	year: i32,
	month: usize,
	day: i32,
	weekday: usize,
	hour: i32,
	minute: i32,
	day_number: i64,
}

fn local(timestamp: i64) -> Local {
	let time = timestamp as libc::time_t;
	// SAFETY: `tm` is plain old data (integers and, on some platforms, a pointer), so all zeroes is a valid value.
	let mut tm: libc::tm = unsafe { std::mem::zeroed() };
	// SAFETY: both pointers come from references to locals that outlive the call; localtime_r is the reentrant
	// variant and writes only into `tm`.
	unsafe { libc::localtime_r(&time, &mut tm) };
	let offset = tm.tm_gmtoff;
	Local {
		year: tm.tm_year + 1900,
		month: tm.tm_mon.clamp(0, 11) as usize,
		day: tm.tm_mday,
		weekday: tm.tm_wday.clamp(0, 6) as usize,
		hour: tm.tm_hour,
		minute: tm.tm_min,
		day_number: (timestamp + offset as i64).div_euclid(86_400),
	}
}

pub fn now() -> i64 {
	SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

/// Unix milliseconds, for a deadline that must not lose the part of a second already gone.
pub fn now_millis() -> i64 {
	SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// Unix seconds of an RFC 3339 UTC date as JMAP sends them (`2026-12-15T09:30:00Z`, with or without fractions or
/// an offset). None when it does not parse.
pub fn parse_rfc3339(text: &str) -> Option<i64> {
	let bytes = text.as_bytes();
	if bytes.len() < 19 || bytes[4] != b'-' || bytes[7] != b'-' || !matches!(bytes[10], b'T' | b't' | b' ') {
		return None;
	}
	let number = |range: std::ops::Range<usize>| text.get(range)?.parse::<i64>().ok();
	let (year, month, day) = (number(0..4)?, number(5..7)?, number(8..10)?);
	let (hour, minute, second) = (number(11..13)?, number(14..16)?, number(17..19)?);
	if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || minute > 59 || second > 60 {
		return None;
	}
	let mut rest = &text[19..];
	if let Some(fraction) = rest.strip_prefix('.') {
		rest = fraction.trim_start_matches(|c: char| c.is_ascii_digit());
	}
	let offset = match rest {
		"Z" | "z" | "" => 0,
		// `get`, not slicing: a zone with a multibyte character must not panic (it is the server's text).
		zone if zone.len() == 6 && (zone.starts_with('+') || zone.starts_with('-')) && zone.get(3..4) == Some(":") => {
			let hours: i64 = zone.get(1..3)?.parse().ok()?;
			let minutes: i64 = zone.get(4..6)?.parse().ok()?;
			let sign = if zone.starts_with('-') { -1 } else { 1 };
			sign * (hours * 3600 + minutes * 60)
		}
		_ => return None,
	};
	Some(days_from_civil(year, month, day) * 86_400 + hour * 3600 + minute * 60 + second - offset)
}

/// Days from 1970-01-01 to a date (Howard Hinnant's `days_from_civil`).
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
	let y = if month <= 2 { year - 1 } else { year };
	let era = y.div_euclid(400);
	let year_of_era = y - era * 400;
	let day_of_year = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
	let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
	era * 146_097 + day_of_era - 719_468
}

/// Unix seconds of the start of a day in local time (search's `before:` and `after:`), from `2026-12-15` or
/// `2026/12/15`. None when it is not such a date (also `2026-02-31`).
pub fn local_day_start(text: &str) -> Option<i64> {
	let mut parts = text.split(['-', '/']);
	let year: i64 = parts.next()?.parse().ok()?;
	let month: i64 = parts.next()?.parse().ok()?;
	let day: i64 = parts.next()?.parse().ok()?;
	if parts.next().is_some()
		|| !(1000..=9999).contains(&year)
		|| !(1..=12).contains(&month)
		|| !(1..=days_in_month(year, month)).contains(&day)
	{
		return None;
	}
	Some(first_local_instant(days_from_civil(year, month, day) * 86_400))
}

fn days_in_month(year: i64, month: i64) -> i64 {
	match month {
		2 if year % 4 == 0 && (year % 100 != 0 || year % 400 == 0) => 29,
		2 => 28,
		4 | 6 | 9 | 11 => 30,
		_ => 31,
	}
}

/// The first moment whose local wall clock reads `wall` (a midnight, as Unix seconds of that wall time in UTC) or
/// later. Midnight twice (clocks going back): the earlier. Midnight skipped (clocks going forward at midnight):
/// the moment the day begins, such as 01:00.
fn first_local_instant(wall: i64) -> i64 {
	first_instant_reading(wall, offset_at)
}

/// How far around a wall time its moment can be: every zone's offset is within 16 hours of UTC.
const OFFSET_SPAN: i64 = 16 * 3600;
/// The step offsets are read at while looking for their changes: a zone changes its offset far less often.
const OFFSET_STEP: i64 = 900;

/// `first_local_instant` with the zone's offsets from `offset_at`. The moments around `wall` are cut where the
/// offset changes (each change found to the second), so any number of changes that day count; in a stretch of one
/// offset the wall clock only moves forward, and the first stretch whose clock reaches `wall` gives the answer: the
/// moment it reads `wall`, or the stretch's own start when the clock jumped past it there.
fn first_instant_reading(wall: i64, offset_at: impl Fn(i64) -> i64) -> i64 {
	let end = wall + OFFSET_SPAN;
	let mut start = wall - OFFSET_SPAN;
	while start <= end {
		let offset = offset_at(start);
		let next = next_offset_change(start, offset, end, &offset_at);
		let candidate = (wall - offset).max(start);
		if candidate < next {
			return candidate;
		}
		start = next;
	}
	wall - offset_at(wall)
}

/// The first moment after `from` with an offset other than `offset`, or past `end` when there is none by then.
fn next_offset_change(from: i64, offset: i64, end: i64, offset_at: &impl Fn(i64) -> i64) -> i64 {
	let mut probe = from;
	while probe < end {
		let ahead = (probe + OFFSET_STEP).min(end);
		if offset_at(ahead) != offset {
			let (mut same, mut other) = (probe, ahead);
			while other - same > 1 {
				let middle = same + (other - same) / 2;
				if offset_at(middle) == offset { same = middle } else { other = middle }
			}
			return other;
		}
		probe = ahead;
	}
	end + 1
}

/// The local zone's offset from UTC at a moment, in seconds.
fn offset_at(timestamp: i64) -> i64 {
	let time = timestamp as libc::time_t;
	// SAFETY: as in `local`.
	let mut tm: libc::tm = unsafe { std::mem::zeroed() };
	// SAFETY: as in `local`.
	unsafe { libc::localtime_r(&time, &mut tm) };
	tm.tm_gmtoff as i64
}

/// A moment as JMAP takes it (`2026-12-15T09:30:00Z`).
pub fn rfc3339(timestamp: i64) -> String {
	let days = timestamp.div_euclid(86_400);
	let seconds = timestamp.rem_euclid(86_400);
	// Howard Hinnant's civil_from_days.
	let z = days + 719_468;
	let era = z.div_euclid(146_097);
	let day_of_era = z - era * 146_097;
	let year_of_era = (day_of_era - day_of_era / 1460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
	let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
	let mp = (5 * day_of_year + 2) / 153;
	let day = day_of_year - (153 * mp + 2) / 5 + 1;
	let month = if mp < 10 { mp + 3 } else { mp - 9 };
	let year = year_of_era + era * 400 + i64::from(month <= 2);
	format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z", seconds / 3600, seconds % 3600 / 60, seconds % 60)
}

/// The list's date column: `14:05` today, `Mon` this week, `12 Mar` this year, `12 Mar 2025` before.
pub fn list_date(timestamp: i64, now: i64) -> String {
	let then = local(timestamp);
	let today = local(now);
	if then.day_number == today.day_number {
		format!("{:02}:{:02}", then.hour, then.minute)
	} else if today.day_number - then.day_number < 7 && today.day_number > then.day_number {
		WEEKDAYS[then.weekday].to_string()
	} else if then.year == today.year {
		format!("{} {}", then.day, MONTHS[then.month])
	} else {
		format!("{} {} {}", then.day, MONTHS[then.month], then.year)
	}
}

/// The reader's date: `Mon 12 Mar 2026, 14:05`.
pub fn full_date(timestamp: i64) -> String {
	let then = local(timestamp);
	format!(
		"{} {} {} {}, {:02}:{:02}",
		WEEKDAYS[then.weekday], then.day, MONTHS[then.month], then.year, then.hour, then.minute
	)
}

/// A quoted message's date, as the web's reply quote writes it (`Tue, Dec 15, 2026, 2:05 PM`, local time).
pub fn quote_date(timestamp: i64) -> String {
	let then = local(timestamp);
	let (hour, half) = match then.hour {
		0 => (12, "AM"),
		hour @ 1..=11 => (hour, "AM"),
		12 => (12, "PM"),
		hour => (hour - 12, "PM"),
	};
	format!(
		"{}, {} {}, {}, {}:{:02} {}",
		WEEKDAYS[then.weekday], MONTHS[then.month], then.day, then.year, hour, then.minute, half
	)
}

#[cfg(test)]
mod rfc3339_tests {
	#[test]
	fn jmap_dates_parse() {
		assert_eq!(super::parse_rfc3339("1970-01-01T00:00:00Z"), Some(0));
		assert_eq!(super::parse_rfc3339("2026-12-15T09:30:00.123Z"), Some(1_797_327_000));
		assert_eq!(super::parse_rfc3339("2026-12-15T10:30:00+01:00"), Some(1_797_327_000));
		assert_eq!(super::parse_rfc3339("2000-02-29T00:00:00Z"), Some(951_782_400));
		assert_eq!(super::parse_rfc3339("yesterday"), None);
		assert_eq!(super::parse_rfc3339("2026-13-01T00:00:00Z"), None);
		// Text from the server that would split a character must not panic.
		assert_eq!(super::parse_rfc3339("2026-12-15T09:30:00+0é00"), None);
		assert_eq!(super::parse_rfc3339("2026-12-15T09:30:00+é:00"), None);
		assert_eq!(super::parse_rfc3339("2026-12-15T09:30:é0Z"), None);
	}

	#[test]
	fn a_day_starts_at_its_first_moment_through_any_offset_changes() {
		const HOUR: i64 = 3600;
		// 2026-12-22 00:00 as a wall time, in UTC seconds.
		let wall = super::days_from_civil(2026, 12, 22) * 86_400;
		// A fixed offset (UTC-5): midnight is 05:00 UTC.
		assert_eq!(super::first_instant_reading(wall, |_| -5 * HOUR), wall + 5 * HOUR);
		// Two changes in a day (EST5EDT,M12.3.1/23:30,M12.4.2/2): summer time from Monday 23:30 skips midnight, so the
		// day begins at 00:30 EDT (04:30 UTC); it ends at 02:00 EDT. Three samples a day apart saw only EST.
		let summer_from = wall - 30 * 60 + 5 * HOUR;
		let summer_to = wall + 2 * HOUR + 4 * HOUR;
		let twice = |moment: i64| if (summer_from..summer_to).contains(&moment) { -4 * HOUR } else { -5 * HOUR };
		assert_eq!(super::first_instant_reading(wall, twice), wall + 4 * HOUR + 30 * 60);
		// Clocks back from 01:00 to 00:00 (UTC+1 to UTC+0 at 00:00 UTC): midnight twice, the earlier counts.
		let back = |moment: i64| if moment < wall { HOUR } else { 0 };
		assert_eq!(super::first_instant_reading(wall, back), wall - HOUR);
		// Clocks forward at midnight (UTC+0 to UTC+1 at 00:00 UTC): the day begins at 01:00, the change itself.
		let forward = |moment: i64| if moment < wall { 0 } else { HOUR };
		assert_eq!(super::first_instant_reading(wall, forward), wall);
	}

	#[test]
	fn dates_go_back_to_jmap_and_days_start_locally() {
		for timestamp in [0, 951_782_400, 1_797_327_000, -86_400] {
			assert_eq!(super::parse_rfc3339(&super::rfc3339(timestamp)), Some(timestamp));
		}
		assert_eq!(super::rfc3339(1_797_327_000), "2026-12-15T09:30:00Z");
		let start = super::local_day_start("2026-12-15").expect("a date");
		assert_eq!(super::local_day_start("2026/12/15"), Some(start));
		// It is the start of that day where the Mac is: local midnight.
		let local = super::local(start);
		assert_eq!((local.year, local.month, local.day, local.hour, local.minute), (2026, 11, 15, 0, 0));
		assert!(super::local_day_start("2028-02-29").is_some(), "a leap day");
		for text in
			["2026-13-01", "26-12-15", "2026-12", "2026-12-15-1", "today", "2026-é-01", "2026-02-31", "2026-02-29"]
		{
			assert_eq!(super::local_day_start(text), None, "{text}");
		}
	}
}
