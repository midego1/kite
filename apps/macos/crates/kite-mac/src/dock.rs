//! The Dock badge (PLAN.md 5.4, phase 3): the app's Dock icon shows the unread conversations in the Inbox, over every
//! mailbox. What it says is `kite_core::new_mail::badge_label`'s; this only hands it to AppKit.

use std::ffi::CString;

use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2::{class, msg_send};

/// Sets the badge on the app's Dock icon (`NSApp.dockTile.badgeLabel`); None takes it away. Nothing off the main
/// thread, where AppKit may not be used.
pub fn set_badge(label: Option<&str>) {
	if !crate::on_main_thread() {
		return;
	}
	// SAFETY: AppKit on the main thread; the label is a valid NSString or nil.
	unsafe {
		let app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
		if app.is_null() {
			return;
		}
		let tile: *mut AnyObject = msg_send![app, dockTile];
		if tile.is_null() {
			return;
		}
		let label: Option<Retained<AnyObject>> = label.map(|label| {
			let text = CString::new(label.replace('\0', "")).unwrap_or_default();
			msg_send![class!(NSString), stringWithUTF8String: text.as_ptr()]
		});
		let pointer: *const AnyObject = label.as_deref().map_or(std::ptr::null(), |label| label as *const AnyObject);
		let _: () = msg_send![tile, setBadgeLabel: pointer];
	}
}
