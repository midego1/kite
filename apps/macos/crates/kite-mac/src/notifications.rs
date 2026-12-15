//! Local notifications (`UNUserNotificationCenter`), for the Agenda's reminders (PLAN.md 7.4, decision 21): the app
//! asks once for leave to show alerts with a sound, then hands each reminder to the system, which shows it also when
//! the window is in the background. The server keeps no alarms, so these exist only on this Mac.
//!
//! The notification center needs the app's bundle: a binary run outside `Kite.app` (`cargo run`) has none, and then
//! nothing here touches it ([`available`] is false), so the caller shows the reminder in the window instead.

use std::ffi::CString;

use block2::RcBlock;
use objc2::rc::{Allocated, Retained};
use objc2::runtime::{AnyObject, Bool};
use objc2::{class, msg_send};

#[link(name = "UserNotifications", kind = "framework")]
unsafe extern "C" {}

/// `UNAuthorizationOptionSound | UNAuthorizationOptionAlert`.
const SOUND_AND_ALERT: usize = (1 << 1) | (1 << 2);

fn ns_string(text: &str) -> Retained<AnyObject> {
	let text = CString::new(text.replace('\0', "")).unwrap_or_default();
	// SAFETY: a valid, nul-terminated UTF-8 string.
	unsafe { msg_send![class!(NSString), stringWithUTF8String: text.as_ptr()] }
}

/// Whether the app runs from its bundle, so the notification center may be used.
pub fn available() -> bool {
	// SAFETY: Foundation getters that return nil or an object.
	unsafe {
		let bundle: *mut AnyObject = msg_send![class!(NSBundle), mainBundle];
		if bundle.is_null() {
			return false;
		}
		let identifier: *mut AnyObject = msg_send![bundle, bundleIdentifier];
		!identifier.is_null()
	}
}

fn center() -> Option<*mut AnyObject> {
	if !available() {
		return None;
	}
	// SAFETY: the shared center of a bundled app.
	let center: *mut AnyObject = unsafe { msg_send![class!(UNUserNotificationCenter), currentNotificationCenter] };
	(!center.is_null()).then_some(center)
}

/// Asks once for leave to show alerts with a sound (the system remembers the answer and asks only the first time).
pub fn request_permission() {
	let Some(center) = center() else { return };
	let done = RcBlock::new(|_granted: Bool, _error: *mut AnyObject| {});
	// SAFETY: a live center; the block is copied by the call.
	unsafe {
		let _: () = msg_send![center, requestAuthorizationWithOptions: SOUND_AND_ALERT, completionHandler: &*done];
	}
}

/// Shows a notification now. `id` names it, so the same reminder handed over twice shows once. False when there is
/// no notification center (no bundle).
pub fn deliver(id: &str, title: &str, body: &str) -> bool {
	let Some(center) = center() else { return false };
	// SAFETY: UserNotifications objects made and retained here; the request is handed to a live center.
	unsafe {
		let content: Allocated<AnyObject> = msg_send![class!(UNMutableNotificationContent), alloc];
		let content: Retained<AnyObject> = msg_send![content, init];
		let _: () = msg_send![&*content, setTitle: &*ns_string(title)];
		let _: () = msg_send![&*content, setBody: &*ns_string(body)];
		let sound: *mut AnyObject = msg_send![class!(UNNotificationSound), defaultSound];
		let _: () = msg_send![&*content, setSound: sound];
		let request: *mut AnyObject = msg_send![
			class!(UNNotificationRequest),
			requestWithIdentifier: &*ns_string(id),
			content: &*content,
			trigger: std::ptr::null_mut::<AnyObject>()
		];
		if request.is_null() {
			return false;
		}
		let _: () = msg_send![center, addNotificationRequest: request, withCompletionHandler: std::ptr::null_mut::<AnyObject>()];
	}
	true
}
