//! Check for Updates… and the update channel (PLAN.md 5.2, docs/macos-release.md). Sparkle does the work
//! (`kite_mac::updater`); this keeps the channel (`kite_core::update_channel`) and gives the commands what they read.
//! Off a Mac, outside the bundle, or in a bundle without the release's feed and key, there is no updater: the
//! commands are then disabled (the palette leaves them out and they do nothing).

use std::sync::atomic::{AtomicBool, Ordering};

use gpui::App;
use kite_core::update_channel::{self, Channel};

/// Whether Beta updates are allowed now; read by Sparkle's delegate at every check, from any thread.
static BETA: AtomicBool = AtomicBool::new(false);

/// The channel in effect.
pub fn channel() -> Channel {
	if BETA.load(Ordering::Relaxed) { Channel::Beta } else { Channel::Stable }
}

/// At launch, on the main thread: the channel chosen on this Mac (else the build's own), then Sparkle. Not for runs
/// the app makes of itself (the smoke run, the benchmarks), which must not open Sparkle's windows.
pub fn start(automated: bool) {
	let chosen = update_channel::load(&kite_core::paths::app_directory());
	BETA.store(chosen.unwrap_or_else(build_channel) == Channel::Beta, Ordering::Relaxed);
	#[cfg(target_os = "macos")]
	if !automated {
		kite_mac::updater::start(Box::new(|| channel().allowed().to_vec()));
	}
	#[cfg(not(target_os = "macos"))]
	let _ = automated;
}

/// The channel this build was made for (`KiteUpdateChannel` in its Info.plist).
fn build_channel() -> Channel {
	#[cfg(target_os = "macos")]
	return Channel::of_build(kite_mac::updater::info_string("KiteUpdateChannel").as_deref());
	#[cfg(not(target_os = "macos"))]
	Channel::Stable
}

/// Whether the updater runs.
pub fn available() -> bool {
	#[cfg(target_os = "macos")]
	return kite_mac::updater::started();
	#[cfg(not(target_os = "macos"))]
	false
}

/// Whether "Check for Updates…" can start a check now: the updater runs and Sparkle has no session that its window
/// does not show (a check or download it started by itself), during which it would ignore the request.
pub fn can_check() -> bool {
	#[cfg(target_os = "macos")]
	return kite_mac::updater::can_check();
	#[cfg(not(target_os = "macos"))]
	false
}

/// "Check for Updates…". While a check runs, Sparkle brings its window forward instead of starting another.
pub fn check() {
	#[cfg(target_os = "macos")]
	kite_mac::updater::check();
}

/// "Get Beta Updates": turns Beta on or off, kept for this Mac; it applies at the next check. The choice is saved
/// first: when it cannot be, the previous one stays in effect and an alert says so.
pub fn toggle_beta(cx: &mut App) {
	if let Err(error) = switch_channel(&kite_core::paths::app_directory()) {
		eprintln!("[kite] the update channel could not be kept: {error}");
		if let Some(window) = cx.active_window() {
			let detail = format!("Kite keeps the updates it had: {}. ({error})", channel_name(channel()));
			// Once the current update is done: the palette or a key runs a command while its window is being updated.
			cx.defer(move |cx| {
				let shown = window.update(cx, |_, window, cx| {
					drop(window.prompt(
						gpui::PromptLevel::Warning,
						"The update channel could not be changed",
						Some(&detail),
						&["OK"],
						cx,
					));
				});
				if shown.is_err() {
					eprintln!("[kite] the window was gone before the update channel's alert could be shown");
				}
			});
		}
	}
	crate::commands::refresh_menus(cx);
}

/// Saves the other channel in `directory`, then uses it; on a failed save nothing changes.
fn switch_channel(directory: &std::path::Path) -> std::io::Result<Channel> {
	let next = if channel() == Channel::Beta { Channel::Stable } else { Channel::Beta };
	update_channel::save(directory, next)?;
	BETA.store(next == Channel::Beta, Ordering::Relaxed);
	Ok(next)
}

fn channel_name(channel: Channel) -> &'static str {
	match channel {
		Channel::Stable => "Stable",
		Channel::Beta => "Beta",
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	/// The only test that changes the channel, so no other one sees it move.
	#[test]
	fn a_channel_that_cannot_be_saved_is_not_used() {
		let directory = std::env::temp_dir().join(format!("kite-channel-switch-{}", std::process::id()));
		let _ = std::fs::remove_dir_all(&directory);
		BETA.store(false, Ordering::Relaxed);

		assert_eq!(switch_channel(&directory).unwrap(), Channel::Beta);
		assert_eq!(channel(), Channel::Beta);
		assert_eq!(update_channel::load(&directory), Some(Channel::Beta));

		// Where the file goes is now a folder: saving fails, and Beta stays, on disk and in effect.
		std::fs::remove_file(directory.join(update_channel::FILE)).unwrap();
		std::fs::create_dir(directory.join(update_channel::FILE)).unwrap();
		assert!(switch_channel(&directory).is_err());
		assert_eq!(channel(), Channel::Beta, "the previous choice stays in effect");

		std::fs::remove_dir(directory.join(update_channel::FILE)).unwrap();
		assert_eq!(switch_channel(&directory).unwrap(), Channel::Stable);
		assert_eq!(channel(), Channel::Stable);
		assert_eq!(update_channel::load(&directory), Some(Channel::Stable));
		let _ = std::fs::remove_dir_all(&directory);
	}
}
