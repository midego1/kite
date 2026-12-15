//! The Kite macOS app's native glue (docs/macos-app/PLAN.md, section 1.2). Everything that talks to Apple's
//! frameworks through `objc2` lives in this one crate; the rest of the app sees only the [`Platform`] trait, which
//! has an in-memory stand-in ([`MemoryPlatform`]) so the core and the app's logic test on Linux.
//!
//! Phase 1 has the Keychain (secrets per Kite server and user) and the reader's WKWebView ([`webview`], macOS only,
//! composited into the GPUI window by the app through `gpui::NativeView`). Notifications, the Dock badge, Sparkle,
//! Quick Look, sharing and the sign-in session follow in later phases, each behind the same trait.

mod keychain;
#[cfg(target_os = "macos")]
pub mod webview;

pub use keychain::{KEYCHAIN_SERVICE, Keychain, KeychainError, MemoryKeychain, token_account};

/// What the app needs from the operating system. One implementation per platform; [`platform`] picks it.
pub trait Platform: Send + Sync {
	/// A short name for logs (`macos` or `memory`).
	fn name(&self) -> &'static str;
	/// Where secrets are kept.
	fn keychain(&self) -> &dyn Keychain;
	/// Whether the person asked for less transparency (Accessibility, Display): the glass then uses its
	/// near-opaque fills (PLAN.md, section 3.2).
	fn reduce_transparency(&self) -> bool;
}

/// The stand-in: secrets in memory, nothing persisted. For tests and for running the core on Linux.
#[derive(Default)]
pub struct MemoryPlatform {
	keychain: MemoryKeychain,
}

impl Platform for MemoryPlatform {
	fn name(&self) -> &'static str {
		"memory"
	}

	fn keychain(&self) -> &dyn Keychain {
		&self.keychain
	}

	fn reduce_transparency(&self) -> bool {
		false
	}
}

/// The real thing on macOS: the login Keychain.
#[cfg(target_os = "macos")]
#[derive(Default)]
pub struct MacPlatform {
	keychain: keychain::SystemKeychain,
}

#[cfg(target_os = "macos")]
impl Platform for MacPlatform {
	fn name(&self) -> &'static str {
		"macos"
	}

	fn keychain(&self) -> &dyn Keychain {
		&self.keychain
	}

	fn reduce_transparency(&self) -> bool {
		appkit::reduce_transparency()
	}
}

#[cfg(target_os = "macos")]
mod appkit {
	use objc2::runtime::{AnyObject, Bool};
	use objc2::{class, msg_send};

	#[link(name = "AppKit", kind = "framework")]
	unsafe extern "C" {}

	/// `NSWorkspace.sharedWorkspace.accessibilityDisplayShouldReduceTransparency`.
	pub fn reduce_transparency() -> bool {
		// SAFETY: class methods and a BOOL getter of AppKit's shared workspace, which is safe from any thread.
		unsafe {
			let workspace: *mut AnyObject = msg_send![class!(NSWorkspace), sharedWorkspace];
			if workspace.is_null() {
				return false;
			}
			let reduce: Bool = msg_send![workspace, accessibilityDisplayShouldReduceTransparency];
			reduce.as_bool()
		}
	}
}

/// The platform this build runs on: [`MacPlatform`] on macOS, [`MemoryPlatform`] elsewhere.
pub fn platform() -> Box<dyn Platform> {
	#[cfg(target_os = "macos")]
	{
		Box::new(MacPlatform::default())
	}
	#[cfg(not(target_os = "macos"))]
	{
		Box::new(MemoryPlatform::default())
	}
}
