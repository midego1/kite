//! The Agenda's reminders (PLAN.md 7.4, decision 21): while an account runs, every [`EVERY`] the app looks at the
//! stretch of time since it last looked and hands each reminder that fell in it to macOS as a local notification
//! (`kite_mac::notifications`), once. On by default, 10 minutes before; the Agenda's commands change it per account
//! (`calendar-reminders.json` in the account's folder). The cache is read off the UI thread; nothing is asked of the
//! server, which keeps no alarms.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::Duration;

use gpui::{App, Task};
use kite_core::calendar::reminders::{self, Reminder, Settings};
use kite_core::calendar::{self, Zone};
use kite_core::store::Store;

/// How often the app looks.
const EVERY: Duration = Duration::from_secs(30);
/// A reminder that fell due longer ago than this (the Mac slept) is not told any more.
const STALE_AFTER_MS: i64 = 15 * 60_000;
/// Reminders told are remembered so one is never told twice; the list is cleared when it grows past this.
const TOLD_MAX: usize = 2_000;

/// The reminder loop of an account whose cache is `database` (its settings sit beside it).
pub fn run(database: PathBuf, cx: &mut App) -> Task<()> {
	cx.spawn(async move |cx| {
		let mut told: HashSet<String> = HashSet::new();
		let mut last = crate::calendar_view::now_ms();
		let mut asked = false;
		loop {
			cx.background_executor().timer(EVERY).await;
			let now = crate::calendar_view::now_ms();
			let database = database.clone();
			// After a sleep, reminders missed long ago are not told all at once.
			let from = last.max(now - STALE_AFTER_MS);
			let due = cx.background_executor().spawn(async move { due_between(&database, from, now) }).await;
			last = now;
			if told.len() > TOLD_MAX {
				told.clear();
			}
			for reminder in due {
				if !told.insert(reminder.id.clone()) {
					continue;
				}
				if !asked {
					asked = true;
					#[cfg(target_os = "macos")]
					kite_mac::notifications::request_permission();
				}
				tell(&reminder);
			}
		}
	})
}

/// The account's settings, from the folder its cache is in.
pub fn settings(database: &Path) -> Settings {
	database.parent().map(Settings::load).unwrap_or_default()
}

/// Saves the account's settings beside its cache.
pub fn save(database: &Path, settings: Settings) -> std::io::Result<()> {
	match database.parent() {
		Some(directory) => settings.save(directory),
		None => Ok(()),
	}
}

fn due_between(database: &Path, from: i64, to: i64) -> Vec<Reminder> {
	let settings = settings(database);
	if !settings.on {
		return Vec::new();
	}
	let Ok(store) = Store::open(database, true) else { return Vec::new() };
	let (start, end) = reminders::starts_range(settings, from, to);
	let events = calendar::store::events_in_range(&store.conn, start, end).unwrap_or_default();
	reminders::due(&events, settings, Zone::system(), from, to)
}

fn tell(reminder: &Reminder) {
	#[cfg(target_os = "macos")]
	if kite_mac::notifications::deliver(&reminder.id, &reminder.title, &reminder.body) {
		return;
	}
	// Outside Kite.app there is no notification center: say it where a developer sees it.
	eprintln!("[kite] reminder: {}, {}", reminder.title, reminder.body);
}
