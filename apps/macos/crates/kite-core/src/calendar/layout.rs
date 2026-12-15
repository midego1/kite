//! What the Agenda's views draw, worked out here so it is tested without a window (PLAN.md 7.4): the periods and
//! how they move (as the web's `navigateCalendar`), the blocks of a day column with overlapping events side by side,
//! the strip of events that take whole days, a month's cells, and the upcoming days. Dates are days of the zone the
//! grid draws in (the Mac's).

use chrono::{Datelike, Duration, NaiveDate, NaiveDateTime, Timelike};

use super::Occurrence;
use super::zone::{self, Clock, DAY_MS};

/// The shortest block the grid draws, in minutes: shorter events are laid out as if this long, so their blocks
/// never cover each other.
pub const MIN_BLOCK_MINUTES: f32 = 15.0;
/// The days of the month grid (six weeks, as on the web).
pub const MONTH_DAYS: u32 = 42;
/// "Upcoming" looks this far ahead.
pub const UPCOMING_DAYS: i64 = 90;
/// The first day of a week: 0 for Sunday, as the web's grid.
pub const WEEK_START: u32 = 0;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum View {
	Day,
	Week,
	Month,
}

impl View {
	pub fn name(&self) -> &'static str {
		match self {
			View::Day => "Day",
			View::Week => "Week",
			View::Month => "Month",
		}
	}
}

/// What the grid shows: a view around a chosen day.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Period {
	pub view: View,
	/// The chosen day (the first of the month for a month).
	pub anchor: NaiveDate,
	/// The first day drawn.
	pub first: NaiveDate,
	/// How many days are drawn: 1, 7 or 42.
	pub days: u32,
}

impl Period {
	pub fn new(view: View, anchor: NaiveDate) -> Period {
		match view {
			View::Day => Period { view, anchor, first: anchor, days: 1 },
			View::Week => Period { view, anchor, first: week_start(anchor), days: 7 },
			View::Month => {
				let anchor = anchor.with_day(1).unwrap_or(anchor);
				Period { view, anchor, first: week_start(anchor), days: MONTH_DAYS }
			}
		}
	}

	/// The period before (`-1`) or after (`1`): a day, a week, or a month.
	pub fn shifted(&self, direction: i32) -> Period {
		let anchor = match self.view {
			View::Day => self.anchor + Duration::days(direction as i64),
			View::Week => self.anchor + Duration::days(7 * direction as i64),
			View::Month => add_months(self.anchor, direction),
		};
		Period::new(self.view, anchor)
	}

	pub fn dates(&self) -> impl Iterator<Item = NaiveDate> + use<> {
		let first = self.first;
		(0..self.days).map(move |offset| first + Duration::days(offset as i64))
	}

	pub fn last(&self) -> NaiveDate {
		self.first + Duration::days(self.days as i64 - 1)
	}

	/// Its instants: the start of its first day to the start of the day after its last.
	pub fn range(&self, zone: impl Clock) -> (i64, i64) {
		(day_start(zone, self.first), day_start(zone, self.last() + Duration::days(1)))
	}

	pub fn contains(&self, date: NaiveDate) -> bool {
		date >= self.first && date <= self.last()
	}
}

/// The first day of the week a day is in.
pub fn week_start(date: NaiveDate) -> NaiveDate {
	let back = (date.weekday().num_days_from_sunday() + 7 - WEEK_START) % 7;
	date - Duration::days(back as i64)
}

/// The first of the month `months` on from a day's month.
pub fn add_months(date: NaiveDate, months: i32) -> NaiveDate {
	let total = date.year() * 12 + date.month0() as i32 + months;
	NaiveDate::from_ymd_opt(total.div_euclid(12), total.rem_euclid(12) as u32 + 1, 1).unwrap_or(date)
}

/// The instant a day begins (`startOfDay`: midnight, or the first moment after it on a day that skips it).
pub fn day_start(zone: impl Clock, date: NaiveDate) -> i64 {
	zone.instant_ms(zone::wall(date.and_hms_opt(0, 0, 0).unwrap_or_default()))
}

/// The day an instant falls on.
pub fn date_of(zone: impl Clock, at: i64) -> NaiveDate {
	zone::fields(zone.wall_ms(at)).date()
}

/// The wall clock at an instant.
pub fn wall_time(zone: impl Clock, at: i64) -> NaiveDateTime {
	zone::fields(zone.wall_ms(at))
}

/// Minutes since midnight of a wall clock, with seconds as a fraction (`eventPosition`).
fn minutes(fields: NaiveDateTime) -> f32 {
	fields.hour() as f32 * 60.0 + fields.minute() as f32 + fields.second() as f32 / 60.0
}

/// Whether an occurrence takes whole days, so the strip above the grid shows it instead of a column: a day or
/// more, or midnight to midnight.
pub fn is_all_day(occurrence: &Occurrence, zone: impl Clock) -> bool {
	if occurrence.ends_at - occurrence.starts_at >= DAY_MS {
		return true;
	}
	let (start, end) = (wall_time(zone, occurrence.starts_at), wall_time(zone, occurrence.ends_at));
	occurrence.ends_at > occurrence.starts_at
		&& start.time() == chrono::NaiveTime::MIN
		&& end.time() == chrono::NaiveTime::MIN
}

/// One block of a day column.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Block {
	/// Index into the occurrences given.
	pub occurrence: usize,
	/// Minutes from the day's midnight to its top and bottom (the bottom at least [`MIN_BLOCK_MINUTES`] below).
	pub top: f32,
	pub bottom: f32,
	/// Its column among the blocks it overlaps, and how many there are, so it is drawn `1 / columns` wide.
	pub column: usize,
	pub columns: usize,
	/// It begins on this day (else it carries on from an earlier one).
	pub starts_today: bool,
}

/// The blocks of one day's column: every occurrence that overlaps the day and does not take whole days, with
/// overlapping ones side by side. A group of blocks that overlap each other, directly or through others, shares one
/// number of columns; a block takes the first column free at its top.
pub fn day_blocks(occurrences: &[Occurrence], zone: impl Clock, date: NaiveDate) -> Vec<Block> {
	let day = day_start(zone, date);
	let next = day_start(zone, date + Duration::days(1));
	let mut blocks: Vec<Block> = occurrences
		.iter()
		.enumerate()
		.filter(|(_, occurrence)| {
			occurrence.starts_at < next && occurrence.ends_at > day && !is_all_day(occurrence, zone)
		})
		.map(|(index, occurrence)| {
			let top = if occurrence.starts_at > day { minutes(wall_time(zone, occurrence.starts_at)) } else { 0.0 };
			let bottom =
				if occurrence.ends_at >= next { 24.0 * 60.0 } else { minutes(wall_time(zone, occurrence.ends_at)) };
			// A repeated hour can put the end above the start on the wall-clock grid; a short one is drawn longer.
			let bottom = bottom.max(top + MIN_BLOCK_MINUTES);
			Block { occurrence: index, top, bottom, column: 0, columns: 1, starts_today: occurrence.starts_at >= day }
		})
		.collect();
	blocks.sort_by(|a, b| {
		a.top.total_cmp(&b.top).then(b.bottom.total_cmp(&a.bottom)).then(a.occurrence.cmp(&b.occurrence))
	});
	let mut group_start = 0;
	let mut group_bottom = f32::MIN;
	let mut column_bottoms: Vec<f32> = Vec::new();
	for index in 0..blocks.len() {
		if blocks[index].top >= group_bottom {
			finish_group(&mut blocks[group_start..index], column_bottoms.len());
			group_start = index;
			column_bottoms.clear();
		}
		let top = blocks[index].top;
		let column = match column_bottoms.iter().position(|bottom| *bottom <= top) {
			Some(column) => column,
			None => {
				column_bottoms.push(0.0);
				column_bottoms.len() - 1
			}
		};
		column_bottoms[column] = blocks[index].bottom;
		blocks[index].column = column;
		group_bottom = if index == group_start { blocks[index].bottom } else { group_bottom.max(blocks[index].bottom) };
	}
	let columns = column_bottoms.len();
	finish_group(&mut blocks[group_start..], columns);
	blocks
}

fn finish_group(blocks: &mut [Block], columns: usize) {
	for block in blocks {
		block.columns = columns.max(1);
	}
}

/// One bar of the all-day strip: an occurrence across the days it covers, in a lane.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Bar {
	pub occurrence: usize,
	/// The first and last day of the period it covers (0-based).
	pub first: usize,
	pub last: usize,
	pub lane: usize,
}

/// The strip above a day or week: the occurrences that take whole days, each in the first lane free across its days.
pub fn all_day_bars(occurrences: &[Occurrence], zone: impl Clock, period: &Period) -> Vec<Bar> {
	let starts: Vec<i64> =
		(0..=period.days).map(|day| day_start(zone, period.first + Duration::days(day as i64))).collect();
	let mut bars: Vec<Bar> = occurrences
		.iter()
		.enumerate()
		.filter(|(_, occurrence)| is_all_day(occurrence, zone))
		.filter_map(|(index, occurrence)| {
			let first = (0..period.days as usize)
				.find(|day| occurrence.ends_at > starts[*day] && occurrence.starts_at < starts[day + 1])?;
			let last = (first..period.days as usize)
				.take_while(|day| occurrence.starts_at < starts[day + 1] && occurrence.ends_at > starts[*day])
				.last()?;
			Some(Bar { occurrence: index, first, last, lane: 0 })
		})
		.collect();
	bars.sort_by_key(|bar| (bar.first, std::cmp::Reverse(bar.last), bar.occurrence));
	let mut lane_ends: Vec<usize> = Vec::new();
	for bar in &mut bars {
		bar.lane = match lane_ends.iter().position(|end| *end < bar.first) {
			Some(lane) => lane,
			None => {
				lane_ends.push(0);
				lane_ends.len() - 1
			}
		};
		lane_ends[bar.lane] = bar.last;
	}
	bars
}

/// A month's cells: for each of its days, the occurrences on it (those taking whole days first, then by start).
pub fn month_cells(occurrences: &[Occurrence], zone: impl Clock, period: &Period) -> Vec<Vec<usize>> {
	let starts: Vec<i64> =
		(0..=period.days).map(|day| day_start(zone, period.first + Duration::days(day as i64))).collect();
	let mut cells: Vec<Vec<usize>> = vec![Vec::new(); period.days as usize];
	let whole: Vec<bool> = occurrences.iter().map(|occurrence| is_all_day(occurrence, zone)).collect();
	for (index, occurrence) in occurrences.iter().enumerate() {
		// The first day it overlaps, found by binary search: the occurrences can be many.
		let first = starts[1..].partition_point(|start| *start <= occurrence.starts_at);
		for day in first..period.days as usize {
			if occurrence.starts_at >= starts[day + 1] {
				continue;
			}
			if occurrence.ends_at <= starts[day] {
				break;
			}
			cells[day].push(index);
		}
	}
	for cell in &mut cells {
		cell.sort_by_key(|index| (!whole[*index], occurrences[*index].starts_at, *index));
	}
	cells
}

/// "Upcoming": the occurrences from `now` grouped by the day they start (one under way is under today).
pub fn upcoming_days(occurrences: &[Occurrence], zone: impl Clock, now: i64) -> Vec<(NaiveDate, Vec<usize>)> {
	let today = date_of(zone, now);
	let mut days: Vec<(NaiveDate, Vec<usize>)> = Vec::new();
	for (index, occurrence) in occurrences.iter().enumerate() {
		if occurrence.ends_at <= now {
			continue;
		}
		let date = date_of(zone, occurrence.starts_at).max(today);
		match days.last_mut() {
			Some((last, items)) if *last == date => items.push(index),
			_ => days.push((date, vec![index])),
		}
	}
	days
}

/// The range "Upcoming" reads: from the start of today, 90 days.
pub fn upcoming_range(zone: impl Clock, now: i64) -> (i64, i64) {
	let today = date_of(zone, now);
	(day_start(zone, today), day_start(zone, today + Duration::days(UPCOMING_DAYS)))
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::calendar::Zone;

	fn date(text: &str) -> NaiveDate {
		NaiveDate::parse_from_str(text, "%Y-%m-%d").unwrap()
	}

	fn at(zone: Zone, text: &str) -> i64 {
		zone.instant_ms(zone::wall(NaiveDateTime::parse_from_str(text, "%Y-%m-%d %H:%M").unwrap()))
	}

	fn occurrence(zone: Zone, start: &str, end: &str) -> Occurrence {
		Occurrence { event: 0, starts_at: at(zone, start), ends_at: at(zone, end) }
	}

	#[test]
	fn periods_move_as_on_the_web() {
		let week = Period::new(View::Week, date("2026-12-16"));
		assert_eq!(week.first, date("2026-12-13"), "weeks start on Sunday");
		assert_eq!(week.shifted(1).first, date("2026-12-20"));
		let month = Period::new(View::Month, date("2027-01-31"));
		assert_eq!(month.anchor, date("2027-01-01"));
		assert_eq!(month.shifted(1).anchor, date("2027-02-01"));
		assert_eq!(month.shifted(-1).anchor, date("2026-12-01"));
		assert_eq!(month.first, date("2026-12-27"));
		assert_eq!(month.dates().count(), 42);
		assert_eq!(Period::new(View::Day, date("2026-12-31")).shifted(1).anchor, date("2027-01-01"));
		let zone = Zone::parse(Some("Europe/Amsterdam"));
		let (start, end) = Period::new(View::Day, date("2026-03-29")).range(zone);
		assert_eq!(end - start, 23 * 3_600_000, "the spring day is 23 hours");
	}

	#[test]
	fn overlapping_blocks_share_their_group_columns() {
		let zone = Zone::UTC;
		let occurrences = [
			occurrence(zone, "2026-12-16 09:00", "2026-12-16 10:00"),
			occurrence(zone, "2026-12-16 09:30", "2026-12-16 11:00"),
			occurrence(zone, "2026-12-16 10:00", "2026-12-16 10:30"),
			occurrence(zone, "2026-12-16 12:00", "2026-12-16 12:05"),
			occurrence(zone, "2026-12-16 12:10", "2026-12-16 13:00"),
			occurrence(zone, "2026-12-15 22:00", "2026-12-16 01:00"),
			occurrence(zone, "2026-12-16 00:00", "2026-12-17 00:00"),
		];
		let blocks = day_blocks(&occurrences, zone, date("2026-12-16"));
		let by = |index: usize| blocks.iter().find(|block| block.occurrence == index).copied().unwrap();
		assert_eq!(blocks.len(), 6, "the whole day goes to the strip");
		assert_eq!((by(0).column, by(0).columns), (0, 2));
		assert_eq!((by(1).column, by(1).columns), (1, 2));
		assert_eq!((by(2).column, by(2).columns), (0, 2), "the first column is free again at 10:00");
		// Five minutes are drawn as fifteen, so the next block cannot sit under it.
		assert_eq!((by(3).column, by(4).column, by(4).columns), (0, 1, 2));
		assert_eq!((by(5).top, by(5).bottom, by(5).starts_today), (0.0, 60.0, false));
	}

	#[test]
	fn whole_days_go_to_the_strip_in_lanes() {
		let zone = Zone::parse(Some("Europe/Amsterdam"));
		let occurrences = [
			occurrence(zone, "2026-12-14 00:00", "2026-12-16 00:00"),
			occurrence(zone, "2026-12-15 00:00", "2026-12-16 00:00"),
			occurrence(zone, "2026-12-16 00:00", "2026-12-17 00:00"),
			occurrence(zone, "2026-12-10 08:00", "2026-12-14 09:00"),
			occurrence(zone, "2026-12-16 09:00", "2026-12-16 10:00"),
		];
		let bars = all_day_bars(&occurrences, zone, &Period::new(View::Week, date("2026-12-16")));
		let by = |index: usize| bars.iter().find(|bar| bar.occurrence == index).copied().unwrap();
		assert_eq!(bars.len(), 4);
		assert_eq!((by(3).first, by(3).last, by(3).lane), (0, 1, 0), "from before the week, to Monday");
		assert_eq!((by(0).first, by(0).last, by(0).lane), (1, 2, 1));
		assert_eq!((by(1).first, by(1).last, by(1).lane), (2, 2, 0));
		assert_eq!((by(2).first, by(2).last, by(2).lane), (3, 3, 0));
	}

	#[test]
	fn month_cells_and_upcoming_days() {
		let zone = Zone::UTC;
		let period = Period::new(View::Month, date("2026-12-01"));
		let occurrences = [
			occurrence(zone, "2026-12-01 09:00", "2026-12-01 10:00"),
			occurrence(zone, "2026-12-01 00:00", "2026-12-03 00:00"),
			occurrence(zone, "2027-01-09 09:00", "2027-01-09 10:00"),
		];
		let cells = month_cells(&occurrences, zone, &period);
		let first = (date("2026-12-01") - period.first).num_days() as usize;
		assert_eq!(cells[first], vec![1, 0], "whole days first");
		assert_eq!(cells[first + 1], vec![1]);
		assert_eq!(cells[41], vec![2]);
		let now = at(zone, "2026-12-01 09:30");
		let days = upcoming_days(&occurrences, zone, now);
		assert_eq!(days, vec![(date("2026-12-01"), vec![0, 1]), (date("2027-01-09"), vec![2])]);
		let (start, end) = upcoming_range(zone, now);
		assert_eq!((end - start) / DAY_MS, 90);
	}
}
