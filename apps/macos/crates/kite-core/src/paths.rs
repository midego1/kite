//! Where the app keeps its files (PLAN.md, section 2.2).
//!
//! - The app's own folder: `~/Library/Application Support/Kite` on macOS, `$XDG_DATA_HOME/kite` (or
//!   `~/.local/share/kite`) elsewhere. `KITE_DATA_DIR` overrides it, which tests and CI use.
//! - One database per account: `<app folder>/<account>/mail.sqlite`.
//! - Caches the app can always fetch again (Drive's downloaded files): `~/Library/Caches/Kite` on macOS,
//!   `$XDG_CACHE_HOME/kite` (or `~/.cache/kite`) elsewhere, one folder per account. `KITE_CACHE_DIR` overrides it;
//!   with only `KITE_DATA_DIR` set it is `Caches` in there, so a test never writes to the person's caches.
//! - The app's log (`log_file`): `~/Library/Logs/Kite/kite.log` on macOS, where Console finds it, and `kite.log`
//!   in the app's folder elsewhere or with `KITE_DATA_DIR` set.
//! - The benchmark's database and timing log: `<app folder>/bench/` (`KITE_BENCH_DIR` overrides it), so a
//!   benchmark never touches an account's mail.

use std::path::{Path, PathBuf};

fn from_env(name: &str) -> Option<PathBuf> {
	match std::env::var(name) {
		Ok(value) if !value.is_empty() => Some(expand_tilde(&value)),
		_ => None,
	}
}

fn expand_tilde(path: &str) -> PathBuf {
	match (path.strip_prefix("~/"), std::env::var("HOME")) {
		(Some(rest), Ok(home)) => PathBuf::from(home).join(rest),
		_ => PathBuf::from(path),
	}
}

/// The app's own folder.
pub fn app_directory() -> PathBuf {
	if let Some(custom) = from_env("KITE_DATA_DIR") {
		return custom;
	}
	let home = std::env::var("HOME").map(PathBuf::from).unwrap_or_else(|_| PathBuf::from("."));
	if cfg!(target_os = "macos") {
		return home.join("Library/Application Support/Kite");
	}
	match from_env("XDG_DATA_HOME") {
		Some(data) => data.join("kite"),
		None => home.join(".local/share/kite"),
	}
}

/// Whether an account id is safe as one folder name: letters, digits, `-`, `_` and `.`, not starting with a dot.
pub fn is_account_id(account: &str) -> bool {
	!account.is_empty()
		&& account.len() <= 128
		&& !account.starts_with('.')
		&& account.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// An account's database, or None for an id that is not a safe folder name.
pub fn account_database(account: &str) -> Option<PathBuf> {
	is_account_id(account).then(|| app_directory().join(account).join("mail.sqlite"))
}

/// The app's caches folder.
pub fn cache_directory() -> PathBuf {
	if let Some(custom) = from_env("KITE_CACHE_DIR") {
		return custom;
	}
	if let Some(data) = from_env("KITE_DATA_DIR") {
		return data.join("Caches");
	}
	let home = std::env::var("HOME").map(PathBuf::from).unwrap_or_else(|_| PathBuf::from("."));
	if cfg!(target_os = "macos") {
		return home.join("Library/Caches/Kite");
	}
	match from_env("XDG_CACHE_HOME") {
		Some(cache) => cache.join("kite"),
		None => home.join(".cache/kite"),
	}
}

/// An account's caches (its Drive downloads among them), removed when it signs out, or None for an id that is not a
/// safe folder name.
pub fn account_cache(account: &str) -> Option<PathBuf> {
	is_account_id(account).then(|| cache_directory().join(account))
}

/// An account's Drive downloads (PLAN.md 7.3), or None for an id that is not a safe folder name.
pub fn drive_cache(account: &str) -> Option<PathBuf> {
	account_cache(account).map(|cache| cache.join("drive"))
}

/// The app's log ([`crate::log_file`]).
pub fn log_file() -> PathBuf {
	if from_env("KITE_DATA_DIR").is_none() && cfg!(target_os = "macos") {
		let home = std::env::var("HOME").map(PathBuf::from).unwrap_or_else(|_| PathBuf::from("."));
		return home.join("Library/Logs/Kite/kite.log");
	}
	app_directory().join("kite.log")
}

/// The benchmark's folder.
pub fn bench_directory() -> PathBuf {
	from_env("KITE_BENCH_DIR").unwrap_or_else(|| app_directory().join("bench"))
}

/// The benchmark's seeded database.
pub fn bench_database() -> PathBuf {
	bench_directory().join("bench.sqlite")
}

/// The timing log every measurement is appended to (the spikes' `timings.csv` format).
pub fn timings() -> PathBuf {
	bench_directory().join("timings.csv")
}

/// Creates a file's folder.
pub fn ensure_parent(file: &Path) -> std::io::Result<()> {
	match file.parent() {
		Some(parent) if !parent.as_os_str().is_empty() => std::fs::create_dir_all(parent),
		_ => Ok(()),
	}
}

#[cfg(test)]
mod tests {
	use super::is_account_id;

	#[test]
	fn account_ids_stay_one_folder() {
		assert!(is_account_id("acc-1.kite_example"));
		for bad in ["", ".", "..", "../x", "a/b", ".hidden", "a b", "ä"] {
			assert!(!is_account_id(bad), "{bad}");
		}
		assert!(!is_account_id(&"a".repeat(129)));
	}
}
