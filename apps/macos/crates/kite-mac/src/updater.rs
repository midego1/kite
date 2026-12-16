//! Updates through Sparkle 2 (PLAN.md 5.2, docs/macos-release.md): `Sparkle.framework` in the bundle's
//! `Contents/Frameworks` checks the appcast named by `SUFeedURL`, verifies every update against `SUPublicEDKey` (and,
//! with `SURequireSignedFeed`, the feed itself), and installs it when the person agrees.
//!
//! The framework is loaded when the app starts, not linked, so `cargo run` and every build without it still start;
//! [`start`] then answers false and the app has no updater. Nor does it start in a bundle whose Info.plist has no
//! public key or feed yet (before the release is set up), because Sparkle would refuse every update. Which channels
//! it may offer is asked of the app at each check (`allowedChannelsForUpdater:`), so a change of channel applies at
//! the next one.

use std::ffi::{CStr, CString};
use std::sync::OnceLock;

use objc2::rc::{Allocated, Retained};
use objc2::runtime::{AnyClass, AnyObject, AnyProtocol, Bool, ClassBuilder, Sel};
use objc2::{class, msg_send, sel};

/// The channels the app allows now (`kite_core::update_channel::Channel::allowed`), asked at every check.
pub type Channels = Box<dyn Fn() -> Vec<&'static str> + Send + Sync>;

static CHANNELS: OnceLock<Channels> = OnceLock::new();
/// The `SPUStandardUpdaterController`, kept for the life of the process (its address: AppKit objects are not `Sync`).
static CONTROLLER: OnceLock<usize> = OnceLock::new();

fn ns_string(text: &str) -> Retained<AnyObject> {
	let text = CString::new(text.replace('\0', "")).unwrap_or_default();
	// SAFETY: a valid, nul-terminated UTF-8 string.
	unsafe { msg_send![class!(NSString), stringWithUTF8String: text.as_ptr()] }
}

/// A string of the main bundle's Info.plist, or None (no bundle, no such key, not a string, or empty).
pub fn info_string(key: &str) -> Option<String> {
	// SAFETY: Foundation getters that return nil or an object; a value is copied out at once.
	unsafe {
		let bundle: *mut AnyObject = msg_send![class!(NSBundle), mainBundle];
		if bundle.is_null() {
			return None;
		}
		let value: *mut AnyObject = msg_send![bundle, objectForInfoDictionaryKey: &*ns_string(key)];
		if value.is_null() {
			return None;
		}
		let is_string: Bool = msg_send![value, isKindOfClass: class!(NSString)];
		if !is_string.as_bool() {
			return None;
		}
		let bytes: *const std::ffi::c_char = msg_send![value, UTF8String];
		let text = if bytes.is_null() { String::new() } else { CStr::from_ptr(bytes).to_string_lossy().into_owned() };
		let text = text.trim().to_string();
		(!text.is_empty()).then_some(text)
	}
}

/// Loads `Contents/Frameworks/Sparkle.framework` of the main bundle; false when it is not there or does not load.
fn load_framework() -> bool {
	// SAFETY: Foundation calls on the main bundle; `load` runs the framework's initialisers once.
	unsafe {
		let main: *mut AnyObject = msg_send![class!(NSBundle), mainBundle];
		if main.is_null() {
			return false;
		}
		let frameworks: *mut AnyObject = msg_send![main, privateFrameworksPath];
		if frameworks.is_null() {
			return false;
		}
		let path: Retained<AnyObject> =
			msg_send![frameworks, stringByAppendingPathComponent: &*ns_string("Sparkle.framework")];
		let bundle: *mut AnyObject = msg_send![class!(NSBundle), bundleWithPath: &*path];
		if bundle.is_null() {
			return false;
		}
		let loaded: Bool = msg_send![bundle, load];
		loaded.as_bool()
	}
}

/// `-allowedChannelsForUpdater:`: the channels the app allows now, as an `NSSet` of strings.
extern "C" fn allowed_channels(_this: &AnyObject, _: Sel, _updater: *mut AnyObject) -> *mut AnyObject {
	let channels = CHANNELS.get().map(|channels| channels()).unwrap_or_default();
	// SAFETY: Foundation constructors; the set is autoreleased, as a getter's answer is.
	unsafe {
		let array: Retained<AnyObject> = msg_send![class!(NSMutableArray), array];
		for channel in channels {
			let _: () = msg_send![&*array, addObject: &*ns_string(channel)];
		}
		msg_send![class!(NSSet), setWithArray: &*array]
	}
}

/// Starts the updater, once, on the main thread: Sparkle then checks on its schedule (asking the person the first
/// time whether it may check by itself) and [`check`] works. False when the app has no updater: run outside its
/// bundle, without the framework, without a feed or a public key, or called off the main thread.
pub fn start(channels: Channels) -> bool {
	if CONTROLLER.get().is_some() {
		return true;
	}
	if !crate::on_main_thread() || info_string("SUFeedURL").is_none() || info_string("SUPublicEDKey").is_none() {
		return false;
	}
	if !load_framework() {
		return false;
	}
	let Some(controller_class) = AnyClass::get(c"SPUStandardUpdaterController") else { return false };
	if CHANNELS.set(channels).is_err() {
		return false;
	}
	let mut builder =
		ClassBuilder::new(c"KiteUpdaterDelegate", class!(NSObject)).expect("the class is only registered here");
	if let Some(protocol) = AnyProtocol::get(c"SPUUpdaterDelegate") {
		builder.add_protocol(protocol);
	}
	// SAFETY: the function matches `-allowedChannelsForUpdater:`.
	unsafe {
		builder.add_method(sel!(allowedChannelsForUpdater:), allowed_channels as extern "C" fn(_, _, _) -> _);
	}
	let delegate_class: &'static AnyClass = builder.register();
	// SAFETY: AppKit on the main thread. The controller holds its delegate weakly, so both are kept for the life of
	// the process, as the app delegate would keep them.
	unsafe {
		let delegate: Allocated<AnyObject> = msg_send![delegate_class, alloc];
		let delegate: Retained<AnyObject> = msg_send![delegate, init];
		let controller: Allocated<AnyObject> = msg_send![controller_class, alloc];
		let controller: Option<Retained<AnyObject>> = msg_send![
			controller,
			initWithStartingUpdater: Bool::YES,
			updaterDelegate: &*delegate,
			userDriverDelegate: std::ptr::null::<AnyObject>()
		];
		let Some(controller) = controller else { return false };
		CONTROLLER.set(Retained::into_raw(controller) as usize).ok();
		std::mem::forget(delegate);
	}
	true
}

/// Whether the updater runs.
pub fn started() -> bool {
	CONTROLLER.get().is_some()
}

/// Whether a check can start now (none is running): what the menu item follows.
pub fn can_check() -> bool {
	let Some(&controller) = CONTROLLER.get() else { return false };
	if !crate::on_main_thread() {
		return false;
	}
	// SAFETY: the controller kept by `start`, on the main thread.
	unsafe {
		let updater: *mut AnyObject = msg_send![controller as *mut AnyObject, updater];
		if updater.is_null() {
			return false;
		}
		let can: Bool = msg_send![updater, canCheckForUpdates];
		can.as_bool()
	}
}

/// "Check for Updates…": Sparkle's own window says what it found. Nothing without an updater, or off the main
/// thread.
pub fn check() {
	let Some(&controller) = CONTROLLER.get() else { return };
	if !crate::on_main_thread() {
		return;
	}
	// SAFETY: the controller kept by `start`, on the main thread; the sender may be nil.
	unsafe {
		let _: () = msg_send![controller as *mut AnyObject, checkForUpdates: std::ptr::null::<AnyObject>()];
	}
}
