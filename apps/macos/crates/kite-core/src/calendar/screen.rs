//! One screen of the Agenda, worked out from the events in the cache: the occurrences of the period and how each
//! view lays them out. The app builds one off the UI thread when it reads the cache, and on the UI thread when it
//! moves to a period inside the span it already holds (a period jump within one frame, PLAN.md 7.6); the headless
//! benchmark times the same function.

use std::sync::Arc;

use chrono::Duration;

use super::layout::{self, Bar, Block, Period, View};
use super::zone::{DAY_MS, Offsets};
use super::{Event, Occurrence, Zone, expand};

/// The most occurrences one screen expands: a month of 500 daily series is 21,000, which the grid can still draw
/// (a month cell shows three and a count).
pub const SCREEN_MAX: usize = 25_000;
/// The span the app reads around the period on screen, so moving a few periods on needs no read.
pub const SPAN_BACK_DAYS: i64 = 70;
pub const SPAN_AHEAD_DAYS: i64 = 100;

pub struct Screen {
	pub period: Period,
	pub zone: Zone,
	/// The events read for it (and around it): occurrences index into these.
	pub events: Arc<Vec<Event>>,
	pub occurrences: Vec<Occurrence>,
	/// Day and week: each day's blocks (occurrences that do not take whole days).
	pub columns: Vec<Vec<Block>>,
	/// Day and week: the strip of occurrences that take whole days.
	pub bars: Vec<Bar>,
	/// Month: each of the 42 days' occurrences.
	pub cells: Vec<Vec<usize>>,
}

impl Screen {
	/// Expands the events over the period and lays them out for its view.
	pub fn build(events: Arc<Vec<Event>>, zone: Zone, period: Period) -> Screen {
		let (start, end) = period.range(zone);
		let occurrences = expand(&events, start, end, SCREEN_MAX);
		// The grid's zone read once for the screen: an occurrence can begin before it and end after it.
		let clock = &Offsets::new(zone, start - 2 * DAY_MS, end + 2 * DAY_MS);
		let (mut columns, mut bars, mut cells) = (Vec::new(), Vec::new(), Vec::new());
		match period.view {
			View::Month => cells = layout::month_cells(&occurrences, clock, &period),
			View::Day | View::Week => {
				bars = layout::all_day_bars(&occurrences, clock, &period);
				columns = period.dates().map(|date| layout::day_blocks(&occurrences, clock, date)).collect();
			}
		}
		Screen { period, zone, events, occurrences, columns, bars, cells }
	}

	pub fn event(&self, occurrence: &Occurrence) -> &Event {
		&self.events[occurrence.event]
	}

	/// The occurrences in the order keys walk them (`↓`/`↑`): by start, then by event.
	pub fn order(&self) -> Vec<usize> {
		let mut order: Vec<usize> = (0..self.occurrences.len()).collect();
		order.sort_by_key(|index| (self.occurrences[*index].starts_at, self.occurrences[*index].event));
		order
	}

	/// The occurrence with this id ([`Occurrence::id`]).
	pub fn find(&self, id: &str) -> Option<usize> {
		self.occurrences.iter().position(|occurrence| occurrence.id(&self.events) == id)
	}
}

/// The instants the app reads around a period: [`SPAN_BACK_DAYS`] before its first day to [`SPAN_AHEAD_DAYS`]
/// after its last.
pub fn span(zone: Zone, period: &Period) -> (i64, i64) {
	(
		layout::day_start(zone, period.first - Duration::days(SPAN_BACK_DAYS)),
		layout::day_start(zone, period.last() + Duration::days(SPAN_AHEAD_DAYS)),
	)
}

/// Whether a span read before holds everything a period needs.
pub fn span_holds(span: (i64, i64), zone: Zone, period: &Period) -> bool {
	let (start, end) = period.range(zone);
	span.0 <= start && end <= span.1
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::calendar::{EventFields, Repeat, parse_instant};
	use chrono::NaiveDate;

	fn event(key: i64, start: &str, end: &str, repeat: Repeat) -> Event {
		Event::new(EventFields {
			key,
			id: format!("evt_{key}"),
			mailbox_id: None,
			title: format!("Event {key}"),
			description: String::new(),
			location: String::new(),
			attendees: Vec::new(),
			color: "blue".into(),
			repeat,
			repeat_days: Vec::new(),
			repeat_anchor_day: None,
			repeat_until: None,
			excluded: Vec::new(),
			time_zone: Some("Europe/Amsterdam".into()),
			starts_at: parse_instant(start).unwrap(),
			ends_at: parse_instant(end).unwrap(),
			status: "confirmed".into(),
			organizer: None,
		})
	}

	#[test]
	fn a_screen_lays_out_its_view() {
		let zone = Zone::parse(Some("Europe/Amsterdam"));
		let events = Arc::new(vec![
			event(1, "2026-12-14T08:00:00Z", "2026-12-14T09:00:00Z", Repeat::Daily),
			event(2, "2026-12-15T23:00:00Z", "2026-12-16T23:00:00Z", Repeat::None),
		]);
		let today = NaiveDate::from_ymd_opt(2026, 12, 15).unwrap();
		let week = Screen::build(events.clone(), zone, Period::new(View::Week, today));
		// The daily series from Monday to Saturday, and the all-day event on Wednesday.
		assert_eq!(week.occurrences.len(), 7);
		assert_eq!(week.columns.len(), 7);
		assert_eq!(week.columns.iter().map(Vec::len).sum::<usize>(), 6);
		assert_eq!(week.bars.len(), 1);
		assert_eq!(week.bars[0].first, 3);
		assert!(week.cells.is_empty());
		let month = Screen::build(events, zone, Period::new(View::Month, today));
		assert_eq!(month.cells.len(), 42);
		assert!(month.columns.is_empty());
		let order = month.order();
		assert!(
			order.windows(2).all(|pair| month.occurrences[pair[0]].starts_at <= month.occurrences[pair[1]].starts_at)
		);
		let id = month.occurrences[order[1]].id(&month.events);
		assert_eq!(month.find(&id), Some(order[1]));
	}

	#[test]
	fn the_span_holds_nearby_periods() {
		let zone = Zone::parse(Some("Europe/Amsterdam"));
		let week = Period::new(View::Week, NaiveDate::from_ymd_opt(2026, 12, 15).unwrap());
		let span = span(zone, &week);
		assert!(span_holds(span, zone, &week));
		assert!(span_holds(span, zone, &week.shifted(-9)));
		assert!(span_holds(span, zone, &week.shifted(13)));
		assert!(!span_holds(span, zone, &week.shifted(16)));
		assert!(span_holds(span, zone, &Period::new(View::Month, NaiveDate::from_ymd_opt(2027, 1, 1).unwrap())));
	}
}
