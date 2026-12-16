//! Which updates the app takes (PLAN.md 5.2, docs/macos-release.md): Stable, the `macos-v*` releases only, or Beta,
//! which adds the builds made from `main`. Sparkle reads it at every check through its delegate, so a change applies
//! at the next one. The choice is kept for this Mac in `<app folder>/updates.json`; until one is made, a build
//! follows the channel it was made for (`KiteUpdateChannel` in its Info.plist: a Beta build stays on Beta).

use std::path::Path;

use serde::{Deserialize, Serialize};

/// The file in the app's folder.
pub const FILE: &str = "updates.json";

/// The appcast's channel name for Beta items (`<sparkle:channel>beta</sparkle:channel>`). Stable items have none, so
/// every installation sees them.
pub const BETA: &str = "beta";

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Channel {
	#[default]
	Stable,
	Beta,
}

impl Channel {
	/// A build's own channel, as its Info.plist names it (`stable` or `beta`); anything else is Stable.
	pub fn of_build(name: Option<&str>) -> Channel {
		match name.map(str::trim) {
			Some(BETA) => Channel::Beta,
			_ => Channel::Stable,
		}
	}

	/// The appcast channels Sparkle may offer besides the unnamed one.
	pub fn allowed(self) -> &'static [&'static str] {
		match self {
			Channel::Stable => &[],
			Channel::Beta => &[BETA],
		}
	}
}

#[derive(Serialize, Deserialize)]
struct UpdatesFile {
	channel: Channel,
}

/// The channel chosen on this Mac, or None when none was (or the file cannot be read).
pub fn load(directory: &Path) -> Option<Channel> {
	let bytes = std::fs::read(directory.join(FILE)).ok()?;
	serde_json::from_slice::<UpdatesFile>(&bytes).ok().map(|file| file.channel)
}

/// Keeps `channel` in `directory`, written whole or not at all.
pub fn save(directory: &Path, channel: Channel) -> std::io::Result<()> {
	std::fs::create_dir_all(directory)?;
	let path = directory.join(FILE);
	let temporary = path.with_extension("tmp");
	std::fs::write(&temporary, serde_json::to_vec(&UpdatesFile { channel }).unwrap_or_default())?;
	std::fs::rename(temporary, path)
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn a_build_follows_its_own_channel_until_one_is_chosen() {
		let dir = std::env::temp_dir().join(format!("kite-updates-{}", std::process::id()));
		let _ = std::fs::remove_dir_all(&dir);
		assert_eq!(load(&dir), None, "nothing chosen yet");
		assert_eq!(Channel::of_build(Some("beta")), Channel::Beta);
		assert_eq!(Channel::of_build(Some("stable")), Channel::Stable);
		assert_eq!(Channel::of_build(Some("@CHANNEL@")), Channel::Stable, "a placeholder is Stable");
		assert_eq!(Channel::of_build(None), Channel::Stable);
		for channel in [Channel::Beta, Channel::Stable] {
			save(&dir, channel).unwrap();
			assert_eq!(load(&dir), Some(channel));
		}
		std::fs::write(dir.join(FILE), br#"{"channel":"nightly"}"#).unwrap();
		assert_eq!(load(&dir), None, "a value it does not know");
		assert_eq!(Channel::Beta.allowed(), [BETA]);
		assert!(Channel::Stable.allowed().is_empty());
		let _ = std::fs::remove_dir_all(&dir);
	}
}
