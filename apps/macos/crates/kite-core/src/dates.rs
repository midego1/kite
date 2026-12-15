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
