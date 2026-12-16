//! The app's own log (PLAN.md 5.3: no reports leave the Mac, only a local log and Help > Open Log File). Whatever
//! the app writes to standard error goes to [`crate::paths::log_file`] when it was not started from a terminal.
//! A log past [`MAX_BYTES`] is moved aside to `kite.old.log` when the app starts and, while it runs, at the next check
//! ([`CHECK_EVERY`], [`rotate_if_full`]), so the two never hold much more than twice that.

use std::fs::{File, OpenOptions};
use std::io::Write as _;
use std::path::{Path, PathBuf};

/// A log larger than this is moved aside.
pub const MAX_BYTES: u64 = 2 * 1024 * 1024;

/// How often a running app looks at the log's size.
pub const CHECK_EVERY: std::time::Duration = std::time::Duration::from_secs(60);

/// The log before the last one moved aside: `kite.old.log` beside `kite.log`.
pub fn old_path(path: &Path) -> PathBuf {
	path.with_extension("old.log")
}

/// Opens the log at `path` for appending, moving a log past [`MAX_BYTES`] aside first, and writes the line that
/// says a run started (`version`, the time).
pub fn open(path: &Path, version: &str) -> std::io::Result<File> {
	crate::paths::ensure_parent(path)?;
	if is_full(path) {
		std::fs::rename(path, old_path(path))?;
	}
	start(path, &format!("Kite {version} started"))
}

/// While the app runs: when the log at `path` has grown past [`MAX_BYTES`], moves it aside and answers a new one to
/// write to (the caller points standard error at it), which says it goes on from `kite.old.log`. None while it is
/// not full.
pub fn rotate_if_full(path: &Path, version: &str) -> std::io::Result<Option<File>> {
	if !is_full(path) {
		return Ok(None);
	}
	std::fs::rename(path, old_path(path))?;
	start(path, &format!("Kite {version} goes on from kite.old.log")).map(Some)
}

fn is_full(path: &Path) -> bool {
	std::fs::metadata(path).is_ok_and(|metadata| metadata.len() > MAX_BYTES)
}

/// The log opened for appending, with a first line (`--- <time> <what>`).
fn start(path: &Path, what: &str) -> std::io::Result<File> {
	let mut file = OpenOptions::new().create(true).append(true).open(path)?;
	writeln!(file, "--- {} {what}", crate::timing::iso_now())?;
	Ok(file)
}

#[cfg(test)]
mod tests {
	use std::io::Read as _;

	use super::*;

	#[test]
	fn a_long_log_is_moved_aside_at_start() {
		let dir = std::env::temp_dir().join(format!("kite-log-{}", std::process::id()));
		let _ = std::fs::remove_dir_all(&dir);
		let path = dir.join("Logs").join("kite.log");
		drop(open(&path, "0.1.0").unwrap());
		let mut file = open(&path, "0.1.0").unwrap();
		writeln!(file, "a line").unwrap();
		drop(file);
		let mut text = String::new();
		File::open(&path).unwrap().read_to_string(&mut text).unwrap();
		assert_eq!(text.matches("Kite 0.1.0 started").count(), 2, "{text}");
		assert!(text.ends_with("a line\n"));
		assert!(!old_path(&path).exists());

		std::fs::write(&path, vec![b'x'; MAX_BYTES as usize + 1]).unwrap();
		drop(open(&path, "0.1.1").unwrap());
		assert_eq!(std::fs::metadata(old_path(&path)).unwrap().len(), MAX_BYTES + 1);
		let text = std::fs::read_to_string(&path).unwrap();
		assert!(text.starts_with("--- ") && text.trim_end().ends_with("Kite 0.1.1 started"), "{text}");
		assert_eq!(old_path(&path).file_name().unwrap(), "kite.old.log");
		let _ = std::fs::remove_dir_all(&dir);
	}

	#[test]
	fn a_log_that_fills_during_a_run_is_moved_aside_too() {
		let dir = std::env::temp_dir().join(format!("kite-log-run-{}", std::process::id()));
		let _ = std::fs::remove_dir_all(&dir);
		let path = dir.join("kite.log");
		let mut file = open(&path, "0.1.0").unwrap();
		assert!(rotate_if_full(&path, "0.1.0").unwrap().is_none(), "not full yet");
		file.write_all(&vec![b'x'; MAX_BYTES as usize]).unwrap();
		let mut next = rotate_if_full(&path, "0.1.0").unwrap().expect("full: moved aside");
		writeln!(next, "a line").unwrap();
		assert!(std::fs::metadata(old_path(&path)).unwrap().len() > MAX_BYTES);
		let text = std::fs::read_to_string(&path).unwrap();
		assert!(text.contains("Kite 0.1.0 goes on from kite.old.log") && text.ends_with("a line\n"), "{text}");
		// The descriptor the run still wrote to before the switch writes into the old log, not the new one.
		writeln!(file, "late").unwrap();
		assert!(std::fs::read_to_string(old_path(&path)).unwrap().ends_with("late\n"));
		assert!(rotate_if_full(&path, "0.1.0").unwrap().is_none());
		let _ = std::fs::remove_dir_all(&dir);
	}
}
