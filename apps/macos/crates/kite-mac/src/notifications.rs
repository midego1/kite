//! Local notifications (`UNUserNotificationCenter`), for the Agenda's reminders (PLAN.md 7.4, decision 21) and new
//! mail (PLAN.md 5.4, phase 3): the app asks once for leave to show alerts with a sound, then hands each one to the
//! system, which shows it also when the window is in the background. The server keeps no alarms, so these exist only
//! on this Mac.
//!
//! Mail notifications carry a category with two actions ([`register_category`]); what the person does with a
//! notification reaches the app through [`listen`], whose delegate also decides whether one shows while the app is in
//! front. The rules (what to tell, what an answer means) are `kite_core::new_mail`'s; this only talks to the system.
//!
//! The notification center needs the app's bundle: a binary run outside `Kite.app` (`cargo run`) has none, and then
//! nothing here touches it ([`available`] is false), so the caller shows the reminder in the window instead.

use std::ffi::CString;
use std::sync::mpsc;
use std::sync::{Mutex, OnceLock, PoisonError};
use std::time::Duration;

use block2::{Block, RcBlock};
use objc2::rc::{Allocated, Retained};
use objc2::runtime::{AnyClass, AnyObject, AnyProtocol, Bool, ClassBuilder, Sel};
use objc2::{class, msg_send, sel};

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
	request_permission_then(|_| {});
}

/// As [`request_permission`], and `done` learns whether it was given (false without a notification center). The
/// system calls back on a queue of its own.
pub fn request_permission_then(done: impl FnOnce(bool) + Send + 'static) {
	let Some(center) = center() else {
		done(false);
		return;
	};
	let done = Mutex::new(Some(done));
	let block = RcBlock::new(move |granted: Bool, _error: *mut AnyObject| {
		if let Some(done) = done.lock().unwrap_or_else(PoisonError::into_inner).take() {
			done(granted.as_bool());
		}
	});
	// SAFETY: a live center; the block is copied by the call.
	unsafe {
		let _: () = msg_send![center, requestAuthorizationWithOptions: SOUND_AND_ALERT, completionHandler: &*block];
	}
}

/// What the person allowed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Authorization {
	/// Not asked yet.
	NotDetermined,
	Denied,
	/// Allowed (also provisionally).
	Allowed,
	/// No notification center (no bundle), or it did not answer in time.
	Unavailable,
}

/// `UNAuthorizationStatus` values.
const NOT_DETERMINED: isize = 0;
const DENIED: isize = 1;

/// Reads what the person allowed. Waits for the system's answer (at most two seconds), so call it off the UI thread.
pub fn authorization() -> Authorization {
	let Some(center) = center() else { return Authorization::Unavailable };
	let (sender, receiver) = mpsc::channel();
	let block = RcBlock::new(move |settings: *mut AnyObject| {
		let status: isize = if settings.is_null() {
			-1
		} else {
			// SAFETY: the system passes a UNNotificationSettings.
			unsafe { msg_send![settings, authorizationStatus] }
		};
		sender.send(status).ok();
	});
	// SAFETY: a live center; the block is copied by the call.
	unsafe {
		let _: () = msg_send![center, getNotificationSettingsWithCompletionHandler: &*block];
	}
	match receiver.recv_timeout(Duration::from_secs(2)) {
		Ok(NOT_DETERMINED) => Authorization::NotDetermined,
		Ok(DENIED) => Authorization::Denied,
		Ok(status) if status > DENIED => Authorization::Allowed,
		_ => Authorization::Unavailable,
	}
}

fn array(objects: &[&AnyObject]) -> Retained<AnyObject> {
	let pointers: Vec<*const AnyObject> = objects.iter().map(|object| *object as *const AnyObject).collect();
	// SAFETY: `count` live objects, which the array retains.
	unsafe { msg_send![class!(NSArray), arrayWithObjects: pointers.as_ptr(), count: pointers.len()] }
}

/// Registers the category `id` with one action per `(identifier, title)`, replacing the app's categories (only mail
/// has one). The actions need no unlock and do not open the app.
pub fn register_category(id: &str, actions: &[(&str, &str)]) {
	let Some(center) = center() else { return };
	// SAFETY: UserNotifications class constructors; the objects are retained by the arrays and the set.
	unsafe {
		let made: Vec<Retained<AnyObject>> = actions
			.iter()
			.map(|(identifier, title)| {
				msg_send![
					class!(UNNotificationAction),
					actionWithIdentifier: &*ns_string(identifier),
					title: &*ns_string(title),
					options: 0usize
				]
			})
			.collect();
		let refs: Vec<&AnyObject> = made.iter().map(|action| &**action).collect();
		let category: Retained<AnyObject> = msg_send![
			class!(UNNotificationCategory),
			categoryWithIdentifier: &*ns_string(id),
			actions: &*array(&refs),
			intentIdentifiers: &*array(&[]),
			options: 0usize
		];
		let set: Retained<AnyObject> = msg_send![class!(NSSet), setWithObject: &*category];
		let _: () = msg_send![center, setNotificationCategories: &*set];
	}
}

/// A notification to show.
#[derive(Clone, Debug, Default)]
pub struct Note<'a> {
	/// Names it: handing over the same id again replaces it.
	pub id: &'a str,
	pub title: &'a str,
	pub subtitle: &'a str,
	pub body: &'a str,
	/// A category registered with [`register_category`], for its actions.
	pub category: Option<&'a str>,
	/// Groups notifications in Notification Center (an account's mail).
	pub thread: Option<&'a str>,
}

/// Shows a notification now. `id` names it, so the same reminder handed over twice shows once. False when there is
/// no notification center (no bundle).
pub fn deliver(id: &str, title: &str, body: &str) -> bool {
	deliver_note(&Note { id, title, body, ..Note::default() })
}

/// Shows `note` now; false when there is no notification center (no bundle).
pub fn deliver_note(note: &Note) -> bool {
	let Some(center) = center() else { return false };
	let id = note.id;
	// SAFETY: UserNotifications objects made and retained here; the request is handed to a live center.
	unsafe {
		let content: Allocated<AnyObject> = msg_send![class!(UNMutableNotificationContent), alloc];
		let content: Retained<AnyObject> = msg_send![content, init];
		let _: () = msg_send![&*content, setTitle: &*ns_string(note.title)];
		if !note.subtitle.is_empty() {
			let _: () = msg_send![&*content, setSubtitle: &*ns_string(note.subtitle)];
		}
		let _: () = msg_send![&*content, setBody: &*ns_string(note.body)];
		if let Some(category) = note.category {
			let _: () = msg_send![&*content, setCategoryIdentifier: &*ns_string(category)];
		}
		if let Some(thread) = note.thread {
			let _: () = msg_send![&*content, setThreadIdentifier: &*ns_string(thread)];
		}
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

/// What the app does with the notification center's word.
pub struct Listener {
	/// The person acted on a notification: its id and the action's identifier (a click is
	/// `com.apple.UNNotificationDefaultActionIdentifier`). Called on whatever queue the system chose.
	pub answered: Box<dyn Fn(String, String) + Send + Sync>,
	/// Whether the notification with this id shows while the app is in front (as a banner with its sound);
	/// otherwise it only goes to Notification Center.
	pub in_front: Box<dyn Fn(&str) -> bool + Send + Sync>,
}

static LISTENER: OnceLock<Listener> = OnceLock::new();

/// `UNNotificationPresentationOption`: sound, list and banner.
const SOUND: usize = 1 << 1;
const LIST: usize = 1 << 3;
const BANNER: usize = 1 << 4;

/// `-userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:`.
extern "C" fn did_receive(
	_this: &AnyObject,
	_: Sel,
	_center: *mut AnyObject,
	response: *mut AnyObject,
	done: &Block<dyn Fn()>,
) {
	// SAFETY: the system passes a UNNotificationResponse; its strings are copied.
	let (id, action) = unsafe {
		let action: *mut AnyObject = msg_send![response, actionIdentifier];
		let notification: *mut AnyObject = msg_send![response, notification];
		let request: *mut AnyObject = msg_send![notification, request];
		let id: *mut AnyObject = msg_send![request, identifier];
		(crate::auth_session::rust_string(id), crate::auth_session::rust_string(action))
	};
	if let Some(listener) = LISTENER.get() {
		(listener.answered)(id, action);
	}
	done.call(());
}

/// `-userNotificationCenter:willPresentNotification:withCompletionHandler:`: asked only while the app is in front.
extern "C" fn will_present(
	_this: &AnyObject,
	_: Sel,
	_center: *mut AnyObject,
	notification: *mut AnyObject,
	done: &Block<dyn Fn(usize)>,
) {
	// SAFETY: the system passes a UNNotification; its id is copied.
	let id = unsafe {
		let request: *mut AnyObject = msg_send![notification, request];
		let id: *mut AnyObject = msg_send![request, identifier];
		crate::auth_session::rust_string(id)
	};
	let in_front = LISTENER.get().is_some_and(|listener| (listener.in_front)(&id));
	done.call((if in_front { BANNER | LIST | SOUND } else { LIST },));
}

/// Becomes the notification center's delegate, once: later calls change nothing. Call it early in the launch, so a
/// click that started the app is not lost. Nothing without a notification center.
pub fn listen(listener: Listener) {
	let Some(center) = center() else { return };
	if LISTENER.set(listener).is_err() {
		return;
	}
	let mut builder =
		ClassBuilder::new(c"KiteNotificationDelegate", class!(NSObject)).expect("the class is only registered here");
	if let Some(protocol) = AnyProtocol::get(c"UNUserNotificationCenterDelegate") {
		builder.add_protocol(protocol);
	}
	// SAFETY: the functions match the two delegate methods.
	unsafe {
		builder.add_method(
			sel!(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:),
			did_receive as extern "C" fn(_, _, _, _, _),
		);
		builder.add_method(
			sel!(userNotificationCenter:willPresentNotification:withCompletionHandler:),
			will_present as extern "C" fn(_, _, _, _, _),
		);
	}
	let class: &'static AnyClass = builder.register();
	// SAFETY: a plain NSObject subclass; the center holds its delegate weakly, so the object is kept for the life of
	// the process.
	unsafe {
		let object: Allocated<AnyObject> = msg_send![class, alloc];
		let object: Retained<AnyObject> = msg_send![object, init];
		let _: () = msg_send![center, setDelegate: &*object];
		std::mem::forget(object);
	}
}
