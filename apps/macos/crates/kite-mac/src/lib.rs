//! The Kite macOS app's native glue (docs/macos-app/PLAN.md, section 1.2). Everything that talks to Apple's
//! frameworks through `objc2` lives in this one crate; the rest of the app sees only the [`Platform`] trait, which
//! has an in-memory stand-in ([`MemoryPlatform`]) so the core and the app's logic test on Linux.
//!
//! Phase 1 has the Keychain (secrets per Kite server and user) and the reader's WKWebView ([`webview`], macOS only,
//! composited into the GPUI window by the app through `gpui::NativeView`). Phase 2 adds the web sign-in sheet
//! (`ASWebAuthenticationSession`) and the power state that pauses background sync. The Agenda adds local
//! notifications for its reminders ([`notifications`], macOS only), and Drive (D1) Quick Look. Phase 3 gives new mail
//! its notifications, with the actions Archive and Mark as read, and the Dock badge ([`dock`], macOS only). Phase 5
//! adds updates through Sparkle ([`updater`], macOS only); sharing follows later.

#[cfg(target_os = "macos")]
pub mod accessibility;
#[cfg(target_os = "macos")]
mod auth_session;
#[cfg(target_os = "macos")]
pub mod dock;
#[cfg(target_os = "macos")]
pub mod editor;
mod keychain;
#[cfg(target_os = "macos")]
pub mod notifications;
pub mod power;
#[cfg(target_os = "macos")]
mod quick_look;
#[cfg(target_os = "macos")]
pub mod updater;
#[cfg(target_os = "macos")]
pub mod webview;

pub use keychain::{KEYCHAIN_SERVICE, Keychain, KeychainError, MemoryKeychain, token_account};
pub use power::PowerState;

/// Why the sign-in sheet gave no callback URL.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AuthSessionError {
	/// The person closed the sheet.
	Cancelled,
	/// The sheet could not open, or the system reported an error.
	Failed(String),
}

impl std::fmt::Display for AuthSessionError {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		match self {
			AuthSessionError::Cancelled => write!(f, "the sign-in was cancelled"),
			AuthSessionError::Failed(detail) => write!(f, "{detail}"),
		}
	}
}

impl std::error::Error for AuthSessionError {}

/// What the sign-in sheet answers with: the callback URL.
pub type AuthSessionDone = Box<dyn FnOnce(Result<String, AuthSessionError>) + Send>;

/// What the app needs from the operating system. One implementation per platform; [`platform`] picks it.
pub trait Platform: Send + Sync {
	/// A short name for logs (`macos` or `memory`).
	fn name(&self) -> &'static str;
	/// Where secrets are kept.
	fn keychain(&self) -> &dyn Keychain;
	/// Whether the person asked for less transparency (Accessibility, Display): the glass then uses its
	/// near-opaque fills (PLAN.md, section 3.2).
	fn reduce_transparency(&self) -> bool;
	/// Whether the Mac is saving energy (Low Power Mode, the battery).
	fn power(&self) -> PowerState;
	/// Opens `url` in the system's web sign-in sheet on the app's window; `done` gets the URL Kite redirected to on
	/// `callback_scheme`. Main thread only. Starting another closes one that is open.
	fn web_sign_in(&self, url: &str, callback_scheme: &str, done: AuthSessionDone);
	/// Closes an open sign-in sheet.
	fn cancel_web_sign_in(&self);
	/// Shows `files` in the Quick Look panel, starting at `index`; false when it cannot (no panel here, no file, or
	/// called off the main thread, where AppKit may not be used).
	fn quick_look(&self, files: &[std::path::PathBuf], index: usize) -> bool;
	/// Whether the Quick Look panel is on screen (false off the main thread).
	fn quick_look_visible(&self) -> bool;
	/// Closes the Quick Look panel (nothing off the main thread).
	fn close_quick_look(&self);
	/// What the Quick Look panel and the app's windows are like, for diagnostics (on the main thread).
	fn quick_look_report(&self) -> String {
		String::new()
	}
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

	fn power(&self) -> PowerState {
		PowerState::default()
	}

	fn web_sign_in(&self, _url: &str, _callback_scheme: &str, done: AuthSessionDone) {
		done(Err(AuthSessionError::Failed("there is no web sign-in sheet on this platform".into())));
	}

	fn cancel_web_sign_in(&self) {}

	fn quick_look(&self, _files: &[std::path::PathBuf], _index: usize) -> bool {
		false
	}

	fn quick_look_visible(&self) -> bool {
		false
	}

	fn close_quick_look(&self) {}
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

	fn power(&self) -> PowerState {
		power::read()
	}

	fn web_sign_in(&self, url: &str, callback_scheme: &str, done: AuthSessionDone) {
		// SAFETY: the trait's contract: called on the main thread.
		unsafe { auth_session::start(url, callback_scheme, done) }
	}

	fn cancel_web_sign_in(&self) {
		auth_session::cancel();
	}

	fn quick_look(&self, files: &[std::path::PathBuf], index: usize) -> bool {
		// SAFETY: checked to be the main thread.
		on_main_thread() && unsafe { quick_look::show(files, index) }
	}

	fn quick_look_visible(&self) -> bool {
		// SAFETY: as above.
		on_main_thread() && unsafe { quick_look::is_visible() }
	}

	fn close_quick_look(&self) {
		if on_main_thread() {
			// SAFETY: as above.
			unsafe { quick_look::close() }
		}
	}

	fn quick_look_report(&self) -> String {
		if !on_main_thread() {
			return "asked off the main thread".into();
		}
		// SAFETY: as above.
		unsafe { quick_look::report() }
	}
}

/// Whether this is the main thread, the only one AppKit's panels may be used from.
#[cfg(target_os = "macos")]
fn on_main_thread() -> bool {
	objc2::MainThreadMarker::new().is_some()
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
