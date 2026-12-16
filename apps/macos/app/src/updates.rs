//! Check for Updates… and the update channel (PLAN.md 5.2, docs/macos-release.md). Sparkle does the work
//! (`kite_mac::updater`); this keeps the channel (`kite_core::update_channel`) and gives the commands what they read.
//! Off a Mac, outside the bundle, or in a bundle without the release's feed and key, there is no updater: the
//! commands are then greyed.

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

/// "Check for Updates…". While a check runs, Sparkle brings its window forward instead of starting another.
pub fn check() {
	#[cfg(target_os = "macos")]
	kite_mac::updater::check();
}

/// "Get Beta Updates": turns Beta on or off, kept for this Mac; it applies at the next check.
pub fn toggle_beta(cx: &mut App) {
	let channel = if channel() == Channel::Beta { Channel::Stable } else { Channel::Beta };
	BETA.store(channel == Channel::Beta, Ordering::Relaxed);
	if let Err(error) = update_channel::save(&kite_core::paths::app_directory(), channel) {
		eprintln!("[kite] the update channel could not be kept: {error}");
	}
	crate::commands::refresh_menus(cx);
}
