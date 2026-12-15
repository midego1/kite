//! The launch measurement starts when the kernel created the process, not when our code first runs, so dyld, the
//! Rust runtime and GPUI's own setup all count (PLAN.md, section 4.2; the spikes' `LaunchClock`).

use std::sync::OnceLock;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

/// The process start as an `Instant`, worked out once from the wall clock difference.
static START: OnceLock<Instant> = OnceLock::new();

#[cfg(target_os = "macos")]
fn process_start_unix() -> Option<Duration> {
	// SAFETY: proc_bsdinfo is plain data; all zeroes is a valid value.
	let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
	let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
	// SAFETY: proc_pidinfo fills the struct we own, of the size we pass, with this process's BSD info.
	let written = unsafe {
		libc::proc_pidinfo(
			libc::getpid(),
			libc::PROC_PIDTBSDINFO,
			0,
			(&mut info as *mut libc::proc_bsdinfo).cast(),
			size,
		)
	};
	if written != size {
		return None;
	}
	Some(Duration::from_secs(info.pbi_start_tvsec) + Duration::from_micros(info.pbi_start_tvusec))
}

#[cfg(target_os = "linux")]
fn process_start_unix() -> Option<Duration> {
	// Field 22 of /proc/self/stat is the start time in clock ticks after boot; /proc/stat's btime is the boot time.
	let stat = std::fs::read_to_string("/proc/self/stat").ok()?;
	let after_name = &stat[stat.rfind(')')? + 2..];
	let ticks: u64 = after_name.split_whitespace().nth(19)?.parse().ok()?;
	let boot: u64 = std::fs::read_to_string("/proc/stat")
		.ok()?
		.lines()
		.find_map(|line| line.strip_prefix("btime ").and_then(|v| v.trim().parse().ok()))?;
	// SAFETY: sysconf has no preconditions.
	let hertz = unsafe { libc::sysconf(libc::_SC_CLK_TCK) }.max(1) as u64;
	Some(Duration::from_secs(boot) + Duration::from_millis(ticks * 1000 / hertz))
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn process_start_unix() -> Option<Duration> {
	None
}

/// Call first thing in `main`.
pub fn init() {
	START.get_or_init(|| {
		let now_instant = Instant::now();
		let now_unix = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
		match process_start_unix() {
			Some(start) if start <= now_unix => now_instant.checked_sub(now_unix - start).unwrap_or(now_instant),
			_ => now_instant,
		}
	});
}

pub fn ms_since_process_start() -> f64 {
	START.get_or_init(Instant::now).elapsed().as_secs_f64() * 1000.0
}
