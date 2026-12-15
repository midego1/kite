//! Reminders (A2, PLAN.md 7.4 and decision 21): local notifications before an event, on by default 10 minutes
//! before, set or turned off per account on this Mac. The server keeps no alarms, so they hold only here.
//!
//! The app looks every so often at the stretch of time since it last looked ([`due`]): an occurrence whose reminder
//! time fell in it is told once. A stretch is at most [`CATCH_UP_MS`] long, so a Mac that slept through the
//! afternoon does not bring up every reminder it missed, only those of the last few minutes. Whole-day events get
//! none (they have no time to be reminded before).

use std::path::Path;

use serde::{Deserialize, Serialize};

use super::{Event, Zone, expand, layout};

/// How long before an event a reminder comes when nothing was set.
pub const DEFAULT_MINUTES: i64 = 10;
/// The choices the setting offers (minutes before).
pub const CHOICES: [i64; 6] = [0, 5, 10, 15, 30, 60];
/// The longest stretch looked at once: missed reminders older than this are not told.
pub const CATCH_UP_MS: i64 = 5 * 60_000;
/// The file the setting is kept in, in the account's directory.
pub const FILE: &str = "calendar-reminders.json";

/// The setting.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Settings {
	pub on: bool,
	/// Minutes before the start.
	pub minutes: i64,
}

impl Default for Settings {
	fn default() -> Self {
		Settings { on: true, minutes: DEFAULT_MINUTES }
	}
}

impl Settings {
	/// The setting kept in an account's directory, the default when there is none (or it cannot be read).
	pub fn load(directory: &Path) -> Settings {
		std::fs::read(directory.join(FILE))
			.ok()
			.and_then(|bytes| serde_json::from_slice::<Settings>(&bytes).ok())
			.map(|settings| Settings { minutes: settings.minutes.clamp(0, 24 * 60), ..settings })
			.unwrap_or_default()
	}

	pub fn save(&self, directory: &Path) -> std::io::Result<()> {
		std::fs::create_dir_all(directory)?;
		let path = directory.join(FILE);
		let temporary = path.with_extension("tmp");
		std::fs::write(&temporary, serde_json::to_vec(self).unwrap_or_default())?;
		std::fs::rename(temporary, path)
	}

	/// The next choice (the setting's menu steps through them, then off, then the first again).
	pub fn next(&self) -> Settings {
		if !self.on {
			return Settings { on: true, minutes: CHOICES[0] };
		}
		match CHOICES.iter().position(|minutes| *minutes == self.minutes) {
			Some(index) if index + 1 < CHOICES.len() => Settings { on: true, minutes: CHOICES[index + 1] },
			_ => Settings { on: false, ..*self },
		}
	}

	/// The setting in words ("10 minutes before", "At the start", "Off").
	pub fn text(&self) -> String {
		match (self.on, self.minutes) {
			(false, _) => "Off".into(),
			(true, 0) => "At the start".into(),
			(true, 1) => "1 minute before".into(),
			(true, 60) => "1 hour before".into(),
			(true, minutes) => format!("{minutes} minutes before"),
		}
	}
}

/// One reminder to show.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Reminder {
	/// The occurrence's id (`<series>@<start>` for a series): what a reminder is told once by.
	pub id: String,
	pub title: String,
	/// "09:30 – 10:00, Room 4".
	pub body: String,
	pub starts_at: i64,
}

/// The range of event starts whose reminders fall in `(from, to]`, for reading the events that can have them.
pub fn starts_range(settings: Settings, from: i64, to: i64) -> (i64, i64) {
	let lead = settings.minutes * 60_000;
	let from = from.max(to - CATCH_UP_MS);
	(from + lead + 1, to + lead + 1)
}

/// The reminders whose time fell in `(from, to]` (Unix milliseconds), soonest first. `events` are those that can
/// have an occurrence starting in [`starts_range`]; `zone` is the Mac's, for the times in the text.
pub fn due(events: &[Event], settings: Settings, zone: Zone, from: i64, to: i64) -> Vec<Reminder> {
	if !settings.on || to <= from {
		return Vec::new();
	}
	let (start, end) = starts_range(settings, from, to);
	let mut reminders: Vec<Reminder> = expand(events, start, end, 1_000)
		.into_iter()
		.filter(|occurrence| occurrence.starts_at >= start && occurrence.starts_at < end)
		.filter(|occurrence| !layout::is_all_day(occurrence, zone))
		.map(|occurrence| {
			let event = &events[occurrence.event];
			let time = super::text::time_range(zone, occurrence.starts_at, occurrence.ends_at);
			let body = if event.location.trim().is_empty() { time } else { format!("{time}, {}", event.location) };
			let title = if event.title.trim().is_empty() { "(No title)".to_string() } else { event.title.clone() };
			Reminder { id: occurrence.id(events), title, body, starts_at: occurrence.starts_at }
		})
		.collect();
	reminders.sort_by_key(|reminder| reminder.starts_at);
	reminders
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::calendar::{EventFields, Repeat, parse_instant};

	fn event(id: &str, start: &str, end: &str, repeat: Repeat) -> Event {
		Event::new(EventFields {
			key: 0,
			id: id.into(),
			mailbox_id: None,
			title: "Standup".into(),
			description: String::new(),
			location: "Room 4".into(),
			attendees: Vec::new(),
			color: String::new(),
			repeat,
			repeat_days: Vec::new(),
			repeat_anchor_day: None,
			repeat_until: None,
			excluded: Vec::new(),
			time_zone: Some("UTC".into()),
			starts_at: parse_instant(start).unwrap(),
			ends_at: parse_instant(end).unwrap(),
			status: "confirmed".into(),
			organizer: None,
		})
	}

	#[test]
	fn reminders_come_once_before_their_time() {
		let at = |text: &str| parse_instant(text).unwrap();
		let events = vec![
			event("a", "2026-12-15T09:30:00.000Z", "2026-12-15T10:00:00.000Z", Repeat::Daily),
			event("b", "2026-12-15T00:00:00.000Z", "2026-12-16T00:00:00.000Z", Repeat::None),
		];
		let settings = Settings::default();
		// 09:20 is ten minutes before: told in the stretch that holds it, not in the one before or after.
		let told = due(&events, settings, Zone::UTC, at("2026-12-15T09:19:00.000Z"), at("2026-12-15T09:20:00.000Z"));
		assert_eq!(told.len(), 1);
		assert_eq!(told[0].id, format!("a@{}", at("2026-12-15T09:30:00.000Z")));
		assert_eq!(told[0].body, "09:30 – 10:00, Room 4");
		assert!(
			due(&events, settings, Zone::UTC, at("2026-12-15T09:20:00.000Z"), at("2026-12-15T09:21:00.000Z"))
				.is_empty()
		);
		// The next day's, after a sleep: only the last five minutes count.
		let late = due(&events, settings, Zone::UTC, at("2026-12-15T12:00:00.000Z"), at("2026-12-16T09:26:00.000Z"));
		assert!(late.is_empty(), "missed by more than five minutes");
		let caught = due(&events, settings, Zone::UTC, at("2026-12-16T09:00:00.000Z"), at("2026-12-16T09:21:00.000Z"));
		assert_eq!(caught.len(), 1);
		// Off: nothing.
		let off = Settings { on: false, ..settings };
		assert!(
			due(&events, off, Zone::UTC, at("2026-12-15T09:19:00.000Z"), at("2026-12-15T09:20:00.000Z")).is_empty()
		);
	}

	#[test]
	fn the_setting_steps_and_is_kept() {
		let mut settings = Settings::default();
		assert_eq!(settings.text(), "10 minutes before");
		let mut seen = Vec::new();
		for _ in 0..8 {
			settings = settings.next();
			seen.push(settings.text());
		}
		assert_eq!(seen[..4], ["15 minutes before", "30 minutes before", "1 hour before", "Off"]);
		assert_eq!(seen[4], "At the start");
		let directory = std::env::temp_dir().join(format!("kite-reminders-{}", std::process::id()));
		let _ = std::fs::remove_dir_all(&directory);
		assert_eq!(Settings::load(&directory), Settings::default());
		let chosen = Settings { on: true, minutes: 30 };
		chosen.save(&directory).unwrap();
		assert_eq!(Settings::load(&directory), chosen);
		let _ = std::fs::remove_dir_all(directory);
	}
}
