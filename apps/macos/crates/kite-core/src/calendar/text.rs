//! The Agenda's words: a period's title, times, how a series repeats, the date typed into "Go to Date…" and the
//! web address of a day. English, as the rest of the app (PLAN.md 3.1); times on the 24-hour clock.

use chrono::{Datelike, Duration, NaiveDate, NaiveDateTime, Weekday};

use super::layout::{self, Period, View};
use super::zone::Zone;
use super::{Event, Repeat};

const MONTHS: [&str; 12] = [
	"January",
	"February",
	"March",
	"April",
	"May",
	"June",
	"July",
	"August",
	"September",
	"October",
	"November",
	"December",
];
const WEEKDAYS: [&str; 7] = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

pub fn month_name(date: NaiveDate) -> &'static str {
	MONTHS[date.month0() as usize]
}

fn short_month(date: NaiveDate) -> &'static str {
	&MONTHS[date.month0() as usize][..3]
}

pub fn weekday_name(date: NaiveDate) -> &'static str {
	WEEKDAYS[date.weekday().num_days_from_sunday() as usize]
}

pub fn short_weekday(date: NaiveDate) -> &'static str {
	&weekday_name(date)[..3]
}

/// "Tuesday 15 December 2026".
pub fn long_date(date: NaiveDate) -> String {
	format!("{} {} {} {}", weekday_name(date), date.day(), month_name(date), date.year())
}

/// "15 Dec 2026".
pub fn short_date(date: NaiveDate) -> String {
	format!("{} {} {}", date.day(), short_month(date), date.year())
}

/// The toolbar's title: "Tuesday 15 December 2026", "13 – 19 December 2026" (or across months and years), or
/// "December 2026".
pub fn period_title(period: &Period) -> String {
	match period.view {
		View::Day => long_date(period.anchor),
		View::Month => format!("{} {}", month_name(period.anchor), period.anchor.year()),
		View::Week => {
			let (first, last) = (period.first, period.last());
			if first.year() != last.year() {
				format!("{} – {}", short_date(first), short_date(last))
			} else if first.month() != last.month() {
				format!("{} {} – {} {} {}", first.day(), short_month(first), last.day(), short_month(last), last.year())
			} else {
				format!("{} – {} {} {}", first.day(), last.day(), month_name(last), last.year())
			}
		}
	}
}

/// "09:30".
pub fn clock(at: NaiveDateTime) -> String {
	at.format("%H:%M").to_string()
}

/// An occurrence's time as the grid's zone sees it: "09:30 – 10:00", "All day", "All day, 3 days", or with the day
/// it ends on when that is another ("22:00 – Wed 01:00").
pub fn time_range(zone: Zone, starts_at: i64, ends_at: i64) -> String {
	let occurrence = super::Occurrence { event: 0, starts_at, ends_at };
	let (start, end) = (layout::wall_time(zone, starts_at), layout::wall_time(zone, ends_at));
	if layout::is_all_day(&occurrence, zone) {
		let last = if end.time() == chrono::NaiveTime::MIN { end.date() - Duration::days(1) } else { end.date() };
		let days = (last - start.date()).num_days() + 1;
		return if days <= 1 { "All day".to_string() } else { format!("All day, {days} days") };
	}
	if start.date() == end.date() || ends_at <= starts_at {
		format!("{} – {}", clock(start), clock(end))
	} else {
		format!("{} – {} {}", clock(start), short_weekday(end.date()), clock(end))
	}
}

/// How a series repeats, in words: "Every week", "Every Monday and Thursday", "Every day until 3 Mar 2027"; None
/// for a single event. `until` is read in the event's own zone, as the server does.
pub fn repeat_text(event: &Event) -> Option<String> {
	let rule = match event.repeat {
		Repeat::None => return None,
		Repeat::Daily => "Every day".to_string(),
		Repeat::Weekly => "Every week".to_string(),
		Repeat::Monthly => "Every month".to_string(),
		Repeat::Weekdays => {
			let mut days: Vec<u8> = event.repeat_days.clone();
			days.sort_unstable();
			days.dedup();
			let names: Vec<&str> = days.iter().filter_map(|day| WEEKDAYS.get(*day as usize).copied()).collect();
			match names.as_slice() {
				[] => "Every week".to_string(),
				[one] => format!("Every {one}"),
				[rest @ .., last] => format!("Every {} and {last}", rest.join(", ")),
			}
		}
	};
	Some(match event.repeat_until {
		Some(until) => format!("{rule} until {}", short_date(layout::date_of(event.zone(), until))),
		None => rule,
	})
}

/// A zone's name as a person reads it: "Europe/Amsterdam" is "Amsterdam", "America/Argentina/Buenos_Aires" is
/// "Buenos Aires".
pub fn zone_label(name: &str) -> String {
	name.rsplit('/').next().unwrap_or(name).replace('_', " ")
}

/// What "Go to Date…" understands, relative to `today`: `2027-03-14`, `14-03-2027`, `14/3/2027`, `14 March 2027`,
/// `March 14 2027`, `14 Mar` and `Mar 14` (this year), a month alone (`march 2027`, its first day), `today`,
/// `tomorrow`, `yesterday` and a weekday (the next one, today counting). Case and commas are ignored.
pub fn parse_date(text: &str, today: NaiveDate) -> Option<NaiveDate> {
	let text = text.trim().to_lowercase().replace(',', " ");
	let words: Vec<&str> =
		text.split(|c: char| c.is_whitespace() || c == '/' || c == '.').filter(|w| !w.is_empty()).collect();
	match words.as_slice() {
		["today"] => return Some(today),
		["tomorrow"] => return Some(today + Duration::days(1)),
		["yesterday"] => return Some(today - Duration::days(1)),
		_ => {}
	}
	if let [word] = words.as_slice()
		&& let Some(day) = weekday(word)
	{
		let ahead = (day.num_days_from_sunday() + 7 - today.weekday().num_days_from_sunday()) % 7;
		return Some(today + Duration::days(ahead as i64));
	}
	if let Ok(date) = NaiveDate::parse_from_str(&text, "%Y-%m-%d") {
		return Some(date);
	}
	let number = |word: &str| word.parse::<u32>().ok();
	let year = |word: &str| word.parse::<i32>().ok().filter(|year| (1900..=2200).contains(year));
	let dashed: Vec<&str> = text.split('-').collect();
	let parts: Vec<&str> = if words.len() == 1 && dashed.len() == 3 { dashed } else { words };
	match parts.as_slice() {
		// 14-03-2027, 14/3/2027, 14 3 2027 (day first, as everywhere but the US).
		[day, month, y] if number(day).is_some() && number(month).is_some() => {
			NaiveDate::from_ymd_opt(year(y)?, number(month)?, number(day)?)
		}
		[day, month, y] if number(day).is_some() => NaiveDate::from_ymd_opt(year(y)?, month_of(month)?, number(day)?),
		[month, day, y] if number(day).is_some() => NaiveDate::from_ymd_opt(year(y)?, month_of(month)?, number(day)?),
		[month, y] if year(y).is_some() && month_of(month).is_some() => {
			NaiveDate::from_ymd_opt(year(y)?, month_of(month)?, 1)
		}
		[day, month] if number(day).is_some() && month_of(month).is_some() => {
			NaiveDate::from_ymd_opt(today.year(), month_of(month)?, number(day)?)
		}
		[month, day] if number(day).is_some() && month_of(month).is_some() => {
			NaiveDate::from_ymd_opt(today.year(), month_of(month)?, number(day)?)
		}
		[month] => NaiveDate::from_ymd_opt(today.year(), month_of(month)?, 1),
		_ => None,
	}
}

fn month_of(word: &str) -> Option<u32> {
	if word.len() < 3 {
		return None;
	}
	MONTHS.iter().position(|month| month.to_lowercase().starts_with(word)).map(|index| index as u32 + 1)
}

fn weekday(word: &str) -> Option<Weekday> {
	if word.len() < 3 {
		return None;
	}
	WEEKDAYS
		.iter()
		.position(|day| day.to_lowercase().starts_with(word))
		.and_then(|index| Weekday::try_from(((index + 6) % 7) as u8).ok())
}

/// The web Agenda's address for a day, and an event on it (`use-url-actions.ts`): `/calendar?date=2026-12-15`.
pub fn browser_path(date: NaiveDate, event_id: Option<&str>) -> String {
	let mut path = format!("/calendar?date={}", date.format("%Y-%m-%d"));
	if let Some(id) = event_id {
		path.push_str("&event=");
		path.push_str(&percent_encode(id));
	}
	path
}

fn percent_encode(text: &str) -> String {
	text.bytes()
		.map(|byte| match byte {
			b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (byte as char).to_string(),
			other => format!("%{other:02X}"),
		})
		.collect()
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::calendar::{EventFields, parse_instant};

	fn date(text: &str) -> NaiveDate {
		NaiveDate::parse_from_str(text, "%Y-%m-%d").unwrap()
	}

	fn event(repeat: Repeat, days: Vec<u8>, until: Option<&str>) -> Event {
		Event::new(EventFields {
			key: 1,
			id: "evt_1".into(),
			mailbox_id: None,
			title: "Stand-up".into(),
			description: String::new(),
			location: String::new(),
			attendees: Vec::new(),
			color: "blue".into(),
			repeat,
			repeat_days: days,
			repeat_anchor_day: None,
			repeat_until: until.and_then(parse_instant),
			excluded: Vec::new(),
			time_zone: Some("Europe/Amsterdam".into()),
			starts_at: parse_instant("2026-12-01T08:00:00.000Z").unwrap(),
			ends_at: parse_instant("2026-12-01T08:15:00.000Z").unwrap(),
			status: "confirmed".into(),
			organizer: None,
		})
	}

	#[test]
	fn titles_name_the_period() {
		let today = date("2026-12-15");
		assert_eq!(period_title(&Period::new(View::Day, today)), "Tuesday 15 December 2026");
		assert_eq!(period_title(&Period::new(View::Week, today)), "13 – 19 December 2026");
		assert_eq!(period_title(&Period::new(View::Week, date("2026-12-30"))), "27 Dec 2026 – 2 Jan 2027");
		assert_eq!(period_title(&Period::new(View::Week, date("2026-11-30"))), "29 Nov – 5 Dec 2026");
		assert_eq!(period_title(&Period::new(View::Month, today)), "December 2026");
	}

	#[test]
	fn times_read_in_the_grid_zone() {
		let zone = Zone::parse(Some("Europe/Amsterdam"));
		let at = |text| parse_instant(text).unwrap();
		assert_eq!(time_range(zone, at("2026-12-15T08:30:00Z"), at("2026-12-15T09:00:00Z")), "09:30 – 10:00");
		assert_eq!(time_range(zone, at("2026-12-15T21:00:00Z"), at("2026-12-16T00:00:00Z")), "22:00 – Wed 01:00");
		assert_eq!(time_range(zone, at("2026-12-14T23:00:00Z"), at("2026-12-15T23:00:00Z")), "All day");
		assert_eq!(time_range(zone, at("2026-12-14T23:00:00Z"), at("2026-12-17T23:00:00Z")), "All day, 3 days");
	}

	#[test]
	fn series_say_how_they_repeat() {
		assert_eq!(repeat_text(&event(Repeat::None, vec![], None)), None);
		assert_eq!(repeat_text(&event(Repeat::Weekly, vec![], None)).as_deref(), Some("Every week"));
		assert_eq!(
			repeat_text(&event(Repeat::Weekdays, vec![4, 1, 1], None)).as_deref(),
			Some("Every Monday and Thursday")
		);
		assert_eq!(
			repeat_text(&event(Repeat::Weekdays, vec![1, 3, 5], None)).as_deref(),
			Some("Every Monday, Wednesday and Friday")
		);
		// The end is the event's own day: 23:30 UTC is already the 4th in Amsterdam.
		assert_eq!(
			repeat_text(&event(Repeat::Daily, vec![], Some("2027-03-03T23:30:00.000Z"))).as_deref(),
			Some("Every day until 4 Mar 2027")
		);
		assert_eq!(zone_label("America/Argentina/Buenos_Aires"), "Buenos Aires");
	}

	#[test]
	fn typed_dates_parse() {
		let today = date("2026-12-15");
		for (typed, expected) in [
			("2027-03-14", "2027-03-14"),
			("14-03-2027", "2027-03-14"),
			("14/3/2027", "2027-03-14"),
			("14 March 2027", "2027-03-14"),
			("March 14, 2027", "2027-03-14"),
			("14 mar", "2026-03-14"),
			("Mar 14", "2026-03-14"),
			("march 2027", "2027-03-01"),
			("feb", "2026-02-01"),
			("Today", "2026-12-15"),
			("tomorrow", "2026-12-16"),
			("yesterday", "2026-12-14"),
			("tue", "2026-12-15"),
			("friday", "2026-12-18"),
			("sun", "2026-12-20"),
		] {
			assert_eq!(parse_date(typed, today), Some(date(expected)), "{typed}");
		}
		for typed in ["", "31 February 2027", "hello", "14 13 2027", "ma 14"] {
			assert_eq!(parse_date(typed, today), None, "{typed}");
		}
	}

	#[test]
	fn the_web_address_names_the_day_and_event() {
		assert_eq!(browser_path(date("2026-12-15"), None), "/calendar?date=2026-12-15");
		assert_eq!(
			browser_path(date("2026-12-15"), Some("evt_1@1765800000000")),
			"/calendar?date=2026-12-15&event=evt_1%401765800000000"
		);
	}
}
