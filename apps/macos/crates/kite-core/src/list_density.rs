//! The mail list's density (PLAN.md 3.1: three, as on the web's Density setting): kept for this Mac in
//! `<app folder>/view.json`, so every account's list follows it. A missing or unreadable file is the default.

use std::path::Path;

use serde::{Deserialize, Serialize};

/// The file in the app's folder.
pub const FILE: &str = "view.json";

/// How much room each row of the mail list gets.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Density {
	/// Fit more mail on screen: the sender and subject, no preview line.
	Compact,
	/// The sender, the subject and a preview line.
	#[default]
	Default,
	/// The same lines with more room around each row.
	Comfortable,
}

impl Density {
	pub const ALL: [Density; 3] = [Density::Compact, Density::Default, Density::Comfortable];

	/// As the web names it.
	pub fn name(self) -> &'static str {
		match self {
			Density::Compact => "Compact",
			Density::Default => "Default",
			Density::Comfortable => "Comfortable",
		}
	}

	/// Whether a row shows the preview line.
	pub fn shows_preview(self) -> bool {
		self != Density::Compact
	}
}

#[derive(Default, Serialize, Deserialize)]
struct ViewFile {
	#[serde(default)]
	density: Density,
}

/// The density kept in `directory`, or the default.
pub fn load(directory: &Path) -> Density {
	std::fs::read(directory.join(FILE))
		.ok()
		.and_then(|bytes| serde_json::from_slice::<ViewFile>(&bytes).ok())
		.map(|file| file.density)
		.unwrap_or_default()
}

/// Keeps `density` in `directory`, written whole or not at all.
pub fn save(directory: &Path, density: Density) -> std::io::Result<()> {
	std::fs::create_dir_all(directory)?;
	let path = directory.join(FILE);
	let temporary = path.with_extension("tmp");
	std::fs::write(&temporary, serde_json::to_vec(&ViewFile { density }).unwrap_or_default())?;
	std::fs::rename(temporary, path)
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn the_choice_is_kept_and_anything_else_is_the_default() {
		let dir = std::env::temp_dir().join(format!("kite-density-{}", std::process::id()));
		let _ = std::fs::remove_dir_all(&dir);
		assert_eq!(load(&dir), Density::Default, "no file yet");
		for density in Density::ALL {
			save(&dir, density).unwrap();
			assert_eq!(load(&dir), density);
		}
		std::fs::write(dir.join(FILE), br#"{"density":"roomy"}"#).unwrap();
		assert_eq!(load(&dir), Density::Default, "a value it does not know");
		std::fs::write(dir.join(FILE), b"{}").unwrap();
		assert_eq!(load(&dir), Density::Default);
		assert!(!Density::Compact.shows_preview() && Density::Comfortable.shows_preview());
		let _ = std::fs::remove_dir_all(&dir);
	}
}
