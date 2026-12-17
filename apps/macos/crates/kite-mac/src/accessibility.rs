//! What AppKit tells assistive apps about the app, read in-process, and the app delegate's opt-in to secure
//! restorable state (macOS only).
//!
//! [`window_elements`] walks `accessibilityChildren` from every window, the way VoiceOver or an accessibility
//! inspector does, but inside the app, so it needs no Accessibility permission. GPUI builds its tree through
//! AccessKit only once something asks (the first question activates it and gets the window alone; the next frame
//! sends the rest), so the smoke run asks, lets a frame be drawn and asks again (docs/voiceover.md).

use std::ffi::{CString, c_char};

use objc2::encode::Encode;
use objc2::runtime::{AnyClass, AnyObject, Bool, Imp, Sel};
use objc2::{class, msg_send, sel};

use crate::auth_session::rust_string;

/// One element of the accessibility tree: how deep it is (a window is 0), its role and what it is called.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AxElement {
	pub depth: usize,
	/// `AXWindow`, `AXButton`, `AXTextField`, `AXStaticText`, …
	pub role: String,
	/// The label, else the title, else the value when it is text.
	pub name: String,
}

/// The walk stops here, so a cycle or a huge list cannot hold the main thread.
const MAX_DEPTH: usize = 40;
const MAX_ELEMENTS: usize = 2_000;

/// Every window's accessibility elements, depth first. Main thread only (empty off it).
pub fn window_elements() -> Vec<AxElement> {
	if !crate::on_main_thread() {
		return Vec::new();
	}
	let mut found = Vec::new();
	// SAFETY: AppKit getters on the main thread; every element is checked to answer a selector before it is sent.
	unsafe {
		let app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
		if app.is_null() {
			return found;
		}
		let windows: *mut AnyObject = msg_send![app, windows];
		for window in array_items(windows) {
			visit(window, 0, &mut found);
		}
	}
	found
}

/// # Safety
/// `element` is nil or an object; main thread.
unsafe fn visit(element: *mut AnyObject, depth: usize, found: &mut Vec<AxElement>) {
	if element.is_null() || depth > MAX_DEPTH || found.len() >= MAX_ELEMENTS {
		return;
	}
	// SAFETY: the caller's promise; each getter is sent only when the element answers it.
	unsafe {
		let role = text_of(element, sel!(accessibilityRole));
		let mut name = text_of(element, sel!(accessibilityLabel));
		if name.is_empty() {
			name = text_of(element, sel!(accessibilityTitle));
		}
		if name.is_empty() {
			name = text_of(element, sel!(accessibilityValue));
		}
		found.push(AxElement { depth, role, name });
		if !answers(element, sel!(accessibilityChildren)) {
			return;
		}
		let children: *mut AnyObject = msg_send![element, accessibilityChildren];
		for child in array_items(children) {
			visit(child, depth + 1, found);
		}
	}
}

/// # Safety
/// `object` is an object; main thread.
unsafe fn answers(object: *mut AnyObject, selector: Sel) -> bool {
	// SAFETY: every NSObject answers respondsToSelector:.
	let answers: Bool = unsafe { msg_send![object, respondsToSelector: selector] };
	answers.as_bool()
}

/// The getter's answer when it is a string, else empty.
///
/// # Safety
/// `object` is an object whose `selector` takes no argument and returns an object or nil; main thread.
unsafe fn text_of(object: *mut AnyObject, selector: Sel) -> String {
	// SAFETY: the caller's promise; the answer is checked to be an NSString before it is read as one.
	unsafe {
		if !answers(object, selector) {
			return String::new();
		}
		let value: *mut AnyObject = msg_send![object, performSelector: selector];
		if value.is_null() {
			return String::new();
		}
		let is_string: Bool = msg_send![value, isKindOfClass: class!(NSString)];
		if is_string.as_bool() { rust_string(value) } else { String::new() }
	}
}

/// The items of an NSArray (none for nil or another object).
///
/// # Safety
/// `array` is nil or an object; main thread.
unsafe fn array_items(array: *mut AnyObject) -> Vec<*mut AnyObject> {
	// SAFETY: the caller's promise; the object is checked to be an NSArray before it is read as one.
	unsafe {
		if array.is_null() {
			return Vec::new();
		}
		let is_array: Bool = msg_send![array, isKindOfClass: class!(NSArray)];
		if !is_array.as_bool() {
			return Vec::new();
		}
		let count: usize = msg_send![array, count];
		(0..count.min(MAX_ELEMENTS)).map(|index| msg_send![array, objectAtIndex: index]).collect()
	}
}

/// `-applicationSupportsSecureRestorableState:`, answering YES.
extern "C" fn supports_secure_restorable_state(_this: &AnyObject, _cmd: Sel, _app: *mut AnyObject) -> Bool {
	Bool::YES
}

/// Opts the app into secure coding of its restorable state, which AppKit asks the app delegate about at launch
/// (and warns about when the delegate does not answer). GPUI registers its delegate class,
/// `GPUIApplicationDelegate`, before `main`, without this method, so it is added to that class here; call it
/// before the application runs. A class that already answers is left as it is. Whether it worked.
pub fn opt_into_secure_restorable_state() -> bool {
	let selector = sel!(applicationSupportsSecureRestorableState:);
	let Some(class) = AnyClass::get(c"GPUIApplicationDelegate") else {
		return false;
	};
	if class.instance_method(selector).is_some() {
		return true;
	}
	// The method's type: a BOOL (`B` on Apple silicon, `c` on Intel), then self, _cmd and the application.
	let Ok(types) = CString::new(format!("{}@:@", <Bool as Encode>::ENCODING)) else {
		return false;
	};
	let method: extern "C" fn(&AnyObject, Sel, *mut AnyObject) -> Bool = supports_secure_restorable_state;
	// SAFETY: the class is registered and the function matches the selector's signature and `types`; adding a
	// method to a registered class is allowed (it only fails when the class has one, which was checked above).
	unsafe {
		let imp: Imp = std::mem::transmute::<extern "C" fn(&AnyObject, Sel, *mut AnyObject) -> Bool, Imp>(method);
		let class = (class as *const AnyClass).cast_mut();
		objc2::ffi::class_addMethod(class, selector, imp, types.as_ptr().cast::<c_char>()).as_bool()
	}
}

/// What the app delegate answers to `-applicationSupportsSecureRestorableState:`; None when there is no delegate, it
/// does not answer, or this is not the main thread.
pub fn secure_restorable_state() -> Option<bool> {
	if !crate::on_main_thread() {
		return None;
	}
	// SAFETY: AppKit getters on the main thread; the delegate is asked only when it answers the selector, which takes
	// the application and returns a BOOL.
	unsafe {
		let app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
		if app.is_null() {
			return None;
		}
		let delegate: *mut AnyObject = msg_send![app, delegate];
		if delegate.is_null() || !answers(delegate, sel!(applicationSupportsSecureRestorableState:)) {
			return None;
		}
		let answer: Bool = msg_send![delegate, applicationSupportsSecureRestorableState: app];
		Some(answer.as_bool())
	}
}
