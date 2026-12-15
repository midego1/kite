//! Signing in through the system's web sign-in sheet (`ASWebAuthenticationSession`, PLAN.md, section 2.1): Kite's
//! own sign-in page opens in a sheet on the app's window, with the browser's cookies (so a session there is reused),
//! and the sheet closes when Kite redirects to the app's private-use scheme. The app never sees the password.
//!
//! Main thread only. The session is kept alive here until it finishes, so the caller holds nothing.

use std::cell::RefCell;
use std::ffi::{CStr, CString};
use std::sync::{Mutex, OnceLock};

use block2::RcBlock;
use objc2::rc::{Allocated, Retained};
use objc2::runtime::{AnyClass, AnyObject, AnyProtocol, Bool, ClassBuilder, Sel};
use objc2::{class, msg_send, sel};

use crate::AuthSessionError;

#[link(name = "AuthenticationServices", kind = "framework")]
unsafe extern "C" {}

/// `ASWebAuthenticationSessionErrorCodeCanceledLogin`.
const CANCELED_LOGIN: isize = 1;

/// A running session: its generation, the session and its presentation provider (the session holds the provider
/// weakly).
type Running = (u64, Retained<AnyObject>, Retained<AnyObject>);

thread_local! {
	static RUNNING: RefCell<Option<Running>> = const { RefCell::new(None) };
	/// Counts sessions, so a session's late completion (a cancelled one finishes after the next has started) clears
	/// only itself.
	static GENERATION: std::cell::Cell<u64> = const { std::cell::Cell::new(0) };
}

/// Forgets the running session if it is still generation `generation`.
fn clear(generation: u64) {
	RUNNING.with(|running| {
		let mut running = running.borrow_mut();
		if running.as_ref().is_some_and(|(current, _, _)| *current == generation) {
			running.take();
		}
	});
}

fn ns_string(text: &str) -> Retained<AnyObject> {
	let text = CString::new(text.replace('\0', "")).unwrap_or_default();
	// SAFETY: a valid, nul-terminated UTF-8 string.
	unsafe { msg_send![class!(NSString), stringWithUTF8String: text.as_ptr()] }
}

/// The text of an NSString (or an empty string for nil).
///
/// # Safety
/// `string` is nil or an NSString.
pub(crate) unsafe fn rust_string(string: *mut AnyObject) -> String {
	if string.is_null() {
		return String::new();
	}
	// SAFETY: the caller's promise; UTF8String lives as long as the string, and it is copied at once.
	unsafe {
		let bytes: *const std::ffi::c_char = msg_send![string, UTF8String];
		if bytes.is_null() { String::new() } else { CStr::from_ptr(bytes).to_string_lossy().into_owned() }
	}
}

/// `-presentationAnchorForWebAuthenticationSession:`: the key window, else the main window, else any window.
extern "C" fn anchor(_this: &AnyObject, _: Sel, _session: *mut AnyObject) -> *mut AnyObject {
	// SAFETY: AppKit getters on the main thread, where the session asks.
	unsafe {
		let app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
		let key: *mut AnyObject = msg_send![app, keyWindow];
		if !key.is_null() {
			return key;
		}
		let main: *mut AnyObject = msg_send![app, mainWindow];
		if !main.is_null() {
			return main;
		}
		let windows: *mut AnyObject = msg_send![app, windows];
		let count: usize = msg_send![windows, count];
		if count == 0 { std::ptr::null_mut() } else { msg_send![windows, objectAtIndex: 0usize] }
	}
}

fn provider() -> Retained<AnyObject> {
	static CLASS: OnceLock<&'static AnyClass> = OnceLock::new();
	let class = CLASS.get_or_init(|| {
		let mut builder =
			ClassBuilder::new(c"KiteSignInPresenter", class!(NSObject)).expect("the class is only registered here");
		if let Some(protocol) = AnyProtocol::get(c"ASWebAuthenticationPresentationContextProviding") {
			builder.add_protocol(protocol);
		}
		// SAFETY: the function matches `-presentationAnchorForWebAuthenticationSession:`.
		unsafe {
			builder.add_method(
				sel!(presentationAnchorForWebAuthenticationSession:),
				anchor as extern "C" fn(_, _, _) -> _,
			);
		}
		builder.register()
	});
	// SAFETY: a plain NSObject subclass.
	unsafe {
		let object: Allocated<AnyObject> = msg_send![*class, alloc];
		msg_send![object, init]
	}
}

type Done = Box<dyn FnOnce(Result<String, AuthSessionError>) + Send>;

/// Opens `url` in the sign-in sheet; `done` gets the callback URL (on `callback_scheme`) or why there is none.
///
/// # Safety
/// Main thread only, with the app's window open.
pub unsafe fn start(url: &str, callback_scheme: &str, done: Done) {
	cancel();
	let generation = GENERATION.with(|counter| {
		counter.set(counter.get() + 1);
		counter.get()
	});
	let done = Mutex::new(Some(done));
	let finish = move |result: Result<String, AuthSessionError>| {
		if let Some(done) = done.lock().unwrap_or_else(std::sync::PoisonError::into_inner).take() {
			done(result);
		}
	};
	let finish = std::sync::Arc::new(finish);
	let on_complete = finish.clone();
	let completion = RcBlock::new(move |callback: *mut AnyObject, error: *mut AnyObject| {
		// SAFETY: the session calls this with an NSURL or nil and an NSError or nil.
		let result = unsafe {
			if !callback.is_null() {
				let text: *mut AnyObject = msg_send![callback, absoluteString];
				Ok(rust_string(text))
			} else if error.is_null() {
				Err(AuthSessionError::Failed("the sign-in ended without an answer".into()))
			} else {
				let code: isize = msg_send![error, code];
				if code == CANCELED_LOGIN {
					Err(AuthSessionError::Cancelled)
				} else {
					let text: *mut AnyObject = msg_send![error, localizedDescription];
					Err(AuthSessionError::Failed(rust_string(text)))
				}
			}
		};
		clear(generation);
		on_complete(result);
	});
	// SAFETY: AuthenticationServices on the main thread (the caller's promise); every object is retained.
	unsafe {
		let address = ns_string(url);
		let ns_url: *mut AnyObject = msg_send![class!(NSURL), URLWithString: &*address];
		if ns_url.is_null() {
			finish(Err(AuthSessionError::Failed(format!("not a URL: {url}"))));
			return;
		}
		let scheme = ns_string(callback_scheme);
		let session: Allocated<AnyObject> = msg_send![class!(ASWebAuthenticationSession), alloc];
		let session: Retained<AnyObject> =
			msg_send![session, initWithURL: ns_url, callbackURLScheme: &*scheme, completionHandler: &*completion];
		let presenter = provider();
		let _: () = msg_send![&*session, setPresentationContextProvider: &*presenter];
		// The browser's session is shared, so someone already signed in to Kite there only approves.
		let _: () = msg_send![&*session, setPrefersEphemeralWebBrowserSession: Bool::NO];
		RUNNING.with(|running| *running.borrow_mut() = Some((generation, session.clone(), presenter)));
		let started: Bool = msg_send![&*session, start];
		if !started.as_bool() {
			clear(generation);
			finish(Err(AuthSessionError::Failed("the sign-in sheet could not open".into())));
		}
	}
}

/// Closes a sign-in sheet that is open (its `done` gets [`AuthSessionError::Cancelled`]).
pub fn cancel() {
	if let Some((_, session, _)) = RUNNING.with(|running| running.borrow_mut().take()) {
		// SAFETY: a live ASWebAuthenticationSession, on the main thread (RUNNING is thread-local to it).
		unsafe {
			let _: () = msg_send![&*session, cancel];
		}
	}
}
