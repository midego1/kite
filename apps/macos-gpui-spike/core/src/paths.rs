//! Where the spike keeps its database and timing log.
//!
//! `KITE_GPUI_SPIKE_DIR` overrides the default: `~/Library/Application Support/KiteGpuiSpike` on macOS,
//! `$XDG_DATA_HOME/kite-gpui-spike` (or `~/.local/share/kite-gpui-spike`) elsewhere. It is a separate folder from the
//! Swift spike's, so the two never overwrite each other's database or log.

use std::path::PathBuf;

pub fn directory() -> PathBuf {
	if let Ok(custom) = std::env::var("KITE_GPUI_SPIKE_DIR")
		&& !custom.is_empty()
	{
		return expand_tilde(&custom);
	}
	let home = std::env::var("HOME").map(PathBuf::from).unwrap_or_else(|_| PathBuf::from("."));
	if cfg!(target_os = "macos") {
		return home.join("Library/Application Support/KiteGpuiSpike");
	}
	match std::env::var("XDG_DATA_HOME") {
		Ok(data) if !data.is_empty() => PathBuf::from(data).join("kite-gpui-spike"),
		_ => home.join(".local/share/kite-gpui-spike"),
	}
}

fn expand_tilde(path: &str) -> PathBuf {
	match (path.strip_prefix("~/"), std::env::var("HOME")) {
		(Some(rest), Ok(home)) => PathBuf::from(home).join(rest),
		_ => PathBuf::from(path),
	}
}

pub fn database() -> PathBuf {
	directory().join("spike.sqlite")
}

pub fn timings() -> PathBuf {
	directory().join("timings.csv")
}

pub fn ensure_directory() -> std::io::Result<()> {
	std::fs::create_dir_all(directory())
}
