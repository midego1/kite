//! The date and time picker's rules (PLAN.md 7.4: the Agenda's editor), as pure functions tested on Linux: the six
//! weeks a month shows, Monday first, and the times a person types (`9`, `930`, `9:30`, `9.30 pm`, `21:30`).

use chrono::{Datelike, Duration, NaiveDate, NaiveTime, Weekday};

/// The 42 days a month's page shows: from the Monday on or before its first day, six weeks, so every page has the
/// same height.
pub fn month_page(month: NaiveDate) -> Vec<NaiveDate> {
	let first = month.with_day(1).unwrap_or(month);
	let back = first.weekday().num_days_from_monday() as i64;
	let start = first - Duration::days(back);
	(0..42).map(|day| start + Duration::days(day)).collect()
}

/// The first day of the month before (-1) or after (1).
pub fn month_shifted(month: NaiveDate, by: i32) -> NaiveDate {
	let first = month.with_day(1).unwrap_or(month);
	let total = first.year() * 12 + first.month0() as i32 + by;
	NaiveDate::from_ymd_opt(total.div_euclid(12), total.rem_euclid(12) as u32 + 1, 1).unwrap_or(first)
}

/// The week's day names as the page heads them, Monday first.
pub const WEEKDAYS: [&str; 7] = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];

/// Monday first, as [`month_page`] lays the days out.
pub fn weekday_column(day: Weekday) -> usize {
	day.num_days_from_monday() as usize
}

/// A time as typed: `9`, `09`, `930`, `0930`, `9:30`, `9.30`, `9h30`, with `am`/`pm` (`9pm`, `9:30 p.m.`), `noon`
/// and `midnight`. None for anything else.
pub fn parse_time(text: &str) -> Option<NaiveTime> {
	let text = text.trim().to_lowercase().replace(['.', ' '], "");
	match text.as_str() {
		"noon" | "midday" => return NaiveTime::from_hms_opt(12, 0, 0),
		"midnight" => return NaiveTime::from_hms_opt(0, 0, 0),
		_ => {}
	}
	let (body, half) = if let Some(body) = text.strip_suffix("am") {
		(body, Some(false))
	} else if let Some(body) = text.strip_suffix("pm") {
		(body, Some(true))
	} else {
		(text.as_str(), None)
	};
	let (hour, minute) = match body.split_once([':', 'h']) {
		Some((hour, minute)) => (hour.parse::<u32>().ok()?, if minute.is_empty() { 0 } else { minute.parse().ok()? }),
		None if body.len() <= 2 => (body.parse().ok()?, 0),
		None if body.len() <= 4 => {
			let (hour, minute) = body.split_at(body.len() - 2);
			(hour.parse().ok()?, minute.parse().ok()?)
		}
		None => return None,
	};
	if !body.chars().all(|c| c.is_ascii_digit() || c == ':' || c == 'h') {
		return None;
	}
	let hour = match half {
		Some(_) if !(1..=12).contains(&hour) => return None,
		Some(false) => hour % 12,
		Some(true) => hour % 12 + 12,
		None => hour,
	};
	NaiveTime::from_hms_opt(hour, minute, 0)
}

/// A time as the picker shows it: `09:30`.
pub fn time_text(time: NaiveTime) -> String {
	time.format("%H:%M").to_string()
}

#[cfg(test)]
mod tests {
	use super::*;

	fn date(y: i32, m: u32, d: u32) -> NaiveDate {
		NaiveDate::from_ymd_opt(y, m, d).unwrap()
	}

	fn time(h: u32, m: u32) -> Option<NaiveTime> {
		NaiveTime::from_hms_opt(h, m, 0)
	}

	#[test]
	fn a_page_is_six_weeks_from_a_monday() {
		// March 2027 starts on a Monday.
		let page = month_page(date(2027, 3, 14));
		assert_eq!((page.len(), page[0], page[41]), (42, date(2027, 3, 1), date(2027, 4, 11)));
		// December 2026 starts on a Tuesday: the page starts the day before.
		assert_eq!(month_page(date(2026, 12, 15))[0], date(2026, 11, 30));
		assert_eq!(month_shifted(date(2026, 12, 15), 1), date(2027, 1, 1));
		assert_eq!(month_shifted(date(2027, 1, 31), -1), date(2026, 12, 1));
		assert_eq!(weekday_column(Weekday::Sun), 6);
	}

	#[test]
	fn times_are_read_as_typed() {
		for (typed, wanted) in [
			("9", time(9, 0)),
			("09", time(9, 0)),
			("930", time(9, 30)),
			("0930", time(9, 30)),
			("9:30", time(9, 30)),
			("9.30", time(9, 30)),
			("9h30", time(9, 30)),
			("21:30", time(21, 30)),
			("9pm", time(21, 0)),
			("9:30 p.m.", time(21, 30)),
			("12am", time(0, 0)),
			("12 pm", time(12, 0)),
			("noon", time(12, 0)),
			("midnight", time(0, 0)),
			("24:00", None),
			("13pm", None),
			("9:75", None),
			("nine", None),
			("", None),
			("-1", None),
		] {
			assert_eq!(parse_time(typed), wanted, "{typed}");
		}
		assert_eq!(time_text(time(9, 5).unwrap()), "09:05");
	}
}
