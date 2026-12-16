//! The app's own log (PLAN.md 5.3: no reports leave the Mac, only a local log and Help > Open Log File). Whatever
//! the app writes to standard error goes to [`crate::paths::log_file`] when it was not started from a terminal.
//! A log past [`MAX_BYTES`] is moved aside to `kite.old.log` when the app starts, so the two never hold more than
//! about twice that.

use std::fs::{File, OpenOptions};
use std::io::Write as _;
use std::path::{Path, PathBuf};

/// A log larger than this at start is moved aside.
pub const MAX_BYTES: u64 = 2 * 1024 * 1024;

/// The log before the last one moved aside: `kite.old.log` beside `kite.log`.
pub fn old_path(path: &Path) -> PathBuf {
	path.with_extension("old.log")
}

/// Opens the log at `path` for appending, moving a log past [`MAX_BYTES`] aside first, and writes the line that
/// says a run started (`version`, the time).
pub fn open(path: &Path, version: &str) -> std::io::Result<File> {
	crate::paths::ensure_parent(path)?;
	if std::fs::metadata(path).is_ok_and(|metadata| metadata.len() > MAX_BYTES) {
		std::fs::rename(path, old_path(path))?;
	}
	let mut file = OpenOptions::new().create(true).append(true).open(path)?;
	writeln!(file, "--- {} Kite {version} started", crate::timing::iso_now())?;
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
}
