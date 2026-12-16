//! The composer's WKWebView (PLAN.md 1.2: the body of a message is written in a web view, so typing gets the Mac's
//! input methods, spelling, autocorrection, dictation and Services). Unlike the reader's ([`crate::webview`]) it runs
//! JavaScript: the editor's own script, which the document allows by its nonce (`kite_core::compose::editor`). The
//! rest is the reader's: a non-persistent data store, the rule list that blocks every network load, and a navigation
//! policy that lets only the document's own load through.
//!
//! The script talks back through one `WKScriptMessageHandler` named `kite`, one JSON string a message, handed to the
//! callback on the main thread. The app shows the view in the composer's window through `gpui::NativeView`.

use std::ffi::{CStr, c_void};
use std::ptr;
use std::sync::OnceLock;

use block2::Block;
use objc2::rc::{Allocated, Retained};
use objc2::runtime::{AnyClass, AnyObject, AnyProtocol, Bool, ClassBuilder, Sel};
use objc2::{class, msg_send, sel};
use objc2_core_foundation::{CGPoint, CGRect, CGSize};

use crate::webview::{add_block_rules, ns_string};

/// Called with each message the editor's script posts (its JSON string), on the main thread.
pub type MessageCallback = Box<dyn Fn(String) + 'static>;
/// Called once WebKit has finished loading the document, on the main thread.
pub type LoadedCallback = Box<dyn Fn() + 'static>;

struct Callbacks {
	message: MessageCallback,
	loaded: LoadedCallback,
}

/// The name the script posts to: `window.webkit.messageHandlers.kite`.
const HANDLER: &str = "kite";
const CALLBACK: &CStr = c"callback";
const CANCEL: isize = 0;
const ALLOW: isize = 1;
/// `NSEventTypeKeyDown` and `NSEventTypeKeyUp`.
const KEY_DOWN: usize = 10;
const KEY_UP: usize = 11;

fn callbacks(this: &AnyObject) -> Option<&Callbacks> {
	let ivar = this.class().instance_variable(CALLBACK)?;
	// SAFETY: the ivar holds the pointer `delegate` wrote (or null) until `dealloc`.
	unsafe {
		let pointer = *ivar.load::<*mut c_void>(this);
		pointer.cast::<Callbacks>().as_ref()
	}
}

/// `-userContentController:didReceiveScriptMessage:`: the message's body, a string, to the callback. This is the
/// editor's only bridge: it carries the editor's text and timings, which the app parses as data
/// (`kite_core::compose::editor::EditorMessage`) and acts on only as the draft's own text; nothing it says can send,
/// open or load anything. Only the editor's own document (the main frame; its CSP allows no frames) is heard.
extern "C" fn did_receive(this: &AnyObject, _: Sel, _controller: *mut AnyObject, message: *mut AnyObject) {
	// SAFETY: WebKit passes a WKScriptMessage; its frame is asked whether it is the main frame, and its body is read
	// and copied only when it is a string.
	let body = unsafe {
		let frame: *mut AnyObject = if message.is_null() { ptr::null_mut() } else { msg_send![message, frameInfo] };
		let main_frame: bool = !frame.is_null() && msg_send![frame, isMainFrame];
		let body: *mut AnyObject = if main_frame { msg_send![message, body] } else { ptr::null_mut() };
		let is_string: bool = !body.is_null() && msg_send![body, isKindOfClass: class!(NSString)];
		if is_string { Some(crate::auth_session::rust_string(body)) } else { None }
	};
	if let (Some(body), Some(callbacks)) = (body, callbacks(this)) {
		(callbacks.message)(body);
	}
}

extern "C" fn did_finish(this: &AnyObject, _: Sel, _web_view: *mut AnyObject, _navigation: *mut AnyObject) {
	if let Some(callbacks) = callbacks(this) {
		(callbacks.loaded)();
	}
}

/// Only the document's own load: nothing in a message being written navigates the editor.
extern "C" fn decide_policy(
	_this: &AnyObject,
	_: Sel,
	_web_view: *mut AnyObject,
	action: *mut AnyObject,
	decision: &Block<dyn Fn(isize)>,
) {
	// SAFETY: WebKit passes a WKNavigationAction; its request's URL is read and copied.
	let url = unsafe {
		let request: *mut AnyObject = msg_send![action, request];
		let url: *mut AnyObject = if request.is_null() { ptr::null_mut() } else { msg_send![request, URL] };
		let text: *mut AnyObject = if url.is_null() { ptr::null_mut() } else { msg_send![url, absoluteString] };
		crate::auth_session::rust_string(text)
	};
	decision.call((if url.starts_with("about:") { ALLOW } else { CANCEL },));
}

extern "C" fn dealloc(this: &mut AnyObject, _: Sel) {
	if let Some(ivar) = this.class().instance_variable(CALLBACK) {
		// SAFETY: the ivar is the pointer `delegate` wrote (or null), and nothing reads it after dealloc.
		unsafe {
			let slot = ivar.load_ptr::<*mut c_void>(this);
			let callback = *slot;
			if !callback.is_null() {
				drop(Box::from_raw(callback.cast::<Callbacks>()));
				*slot = ptr::null_mut();
			}
		}
	}
	// SAFETY: calling NSObject's dealloc last, as every dealloc override must.
	unsafe {
		let _: () = msg_send![super(this, class!(NSObject)), dealloc];
	}
}

fn delegate(callbacks: Callbacks) -> Retained<AnyObject> {
	static CLASS: OnceLock<&'static AnyClass> = OnceLock::new();
	let class = CLASS.get_or_init(|| {
		let mut builder =
			ClassBuilder::new(c"KiteEditorDelegate", class!(NSObject)).expect("the class is only registered here");
		builder.add_ivar::<*mut c_void>(CALLBACK);
		for name in [c"WKScriptMessageHandler", c"WKNavigationDelegate"] {
			if let Some(protocol) = AnyProtocol::get(name) {
				builder.add_protocol(protocol);
			}
		}
		// SAFETY: the functions match the selectors they are added for.
		unsafe {
			builder.add_method(
				sel!(userContentController:didReceiveScriptMessage:),
				did_receive as extern "C" fn(_, _, _, _),
			);
			builder.add_method(sel!(webView:didFinishNavigation:), did_finish as extern "C" fn(_, _, _, _));
			builder.add_method(
				sel!(webView:decidePolicyForNavigationAction:decisionHandler:),
				decide_policy as extern "C" fn(_, _, _, _, _),
			);
			builder.add_method(sel!(dealloc), dealloc as extern "C" fn(_, _));
		}
		builder.register()
	});
	// SAFETY: the class derives from NSObject; the ivar takes ownership of the boxed callbacks.
	unsafe {
		let object: Allocated<AnyObject> = msg_send![*class, alloc];
		let object: Retained<AnyObject> = msg_send![object, init];
		if let Some(ivar) = class.instance_variable(CALLBACK) {
			ivar.load_ptr::<*mut c_void>(&object).write(Box::into_raw(Box::new(callbacks)).cast());
		}
		object
	}
}

/// The composer's WKWebView, its delegate and its message handler. Main thread only.
pub struct Editor {
	view: Retained<AnyObject>,
	controller: Retained<AnyObject>,
	/// WKWebView holds its navigation delegate weakly; the content controller holds the handler until [`Drop`].
	_delegate: Retained<AnyObject>,
}

impl Editor {
	/// Creates an editor showing `document` (`kite_core::compose::editor::document`).
	///
	/// # Safety
	/// Main thread only.
	pub unsafe fn new(document: &str, message: MessageCallback, loaded: LoadedCallback) -> Editor {
		let delegate = delegate(Callbacks { message, loaded });
		// SAFETY: plain WebKit setup on the main thread (the caller's promise); every object is retained.
		let (view, controller) = unsafe {
			let configuration: Retained<AnyObject> = msg_send![class!(WKWebViewConfiguration), new];
			let store: Retained<AnyObject> = msg_send![class!(WKWebsiteDataStore), nonPersistentDataStore];
			let _: () = msg_send![&*configuration, setWebsiteDataStore: &*store];
			let controller: Retained<AnyObject> = msg_send![&*configuration, userContentController];
			add_block_rules(controller.clone());
			let name = ns_string(HANDLER);
			let _: () = msg_send![&*controller, addScriptMessageHandler: &*delegate, name: &*name];
			let frame = CGRect::new(CGPoint::new(0., 0.), CGSize::new(600., 400.));
			let view: Allocated<AnyObject> = msg_send![class!(WKWebView), alloc];
			let view: Retained<AnyObject> = msg_send![view, initWithFrame: frame, configuration: &*configuration];
			let _: () = msg_send![&*view, setNavigationDelegate: &*delegate];
			let _: () = msg_send![&*view, setAllowsBackForwardNavigationGestures: Bool::NO];
			let _: () = msg_send![&*view, setAllowsMagnification: Bool::NO];
			let html = ns_string(document);
			let _: *mut AnyObject = msg_send![&*view, loadHTMLString: &*html, baseURL: ptr::null::<AnyObject>()];
			(view, controller)
		};
		Editor { view, controller, _delegate: delegate }
	}

	/// Runs a script in the editor's page (a formatting command, `kite.flush()`); its answer is not read.
	///
	/// # Safety
	/// Main thread only.
	pub unsafe fn evaluate(&self, script: &str) {
		let script = ns_string(script);
		// SAFETY: `view` is a WKWebView, on the main thread; a nil completion handler is allowed.
		unsafe {
			let _: () = msg_send![
				&*self.view,
				evaluateJavaScript: &*script,
				completionHandler: ptr::null::<Block<dyn Fn(*mut AnyObject, *mut AnyObject)>>()
			];
		}
	}

	/// Types `text` the way a keyboard does, for the smoke run and the benchmark: a key down and up per character,
	/// sent to the window the editor is in (so the editor must have the focus). False when it is in no window.
	///
	/// # Safety
	/// Main thread only.
	pub unsafe fn type_keys(&self, text: &str) -> bool {
		// SAFETY: AppKit calls on the main thread (the caller's promise); every object read is checked for nil.
		unsafe {
			let window: *mut AnyObject = msg_send![&*self.view, window];
			if window.is_null() {
				return false;
			}
			let number: isize = msg_send![window, windowNumber];
			let info: *mut AnyObject = msg_send![class!(NSProcessInfo), processInfo];
			for character in text.chars() {
				let characters = ns_string(&character.to_string());
				for kind in [KEY_DOWN, KEY_UP] {
					let uptime: f64 = msg_send![info, systemUptime];
					let event: *mut AnyObject = msg_send![
						class!(NSEvent),
						keyEventWithType: kind,
						location: CGPoint::new(0., 0.),
						modifierFlags: 0usize,
						timestamp: uptime,
						windowNumber: number,
						context: ptr::null::<AnyObject>(),
						characters: &*characters,
						charactersIgnoringModifiers: &*characters,
						isARepeat: Bool::NO,
						keyCode: 0u16
					];
					if !event.is_null() {
						let _: () = msg_send![window, sendEvent: event];
					}
				}
			}
			true
		}
	}

	/// The NSView, for `gpui::NativeView::new`. It stays alive as long as this `Editor`.
	pub fn ns_view(&self) -> std::ptr::NonNull<c_void> {
		std::ptr::NonNull::from(&*self.view).cast()
	}
}

impl Drop for Editor {
	fn drop(&mut self) {
		let name = ns_string(HANDLER);
		// SAFETY: the editor lives on the main thread; this lets the content controller release the handler.
		unsafe {
			let _: () = msg_send![&*self.controller, removeScriptMessageHandlerForName: &*name];
		}
	}
}
