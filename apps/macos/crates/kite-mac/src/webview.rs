//! The reader's WKWebView (PLAN.md, section 1.2), set up like the spikes': JavaScript off, a non-persistent data
//! store, no back and forward gestures, and documents whose Content-Security-Policy refuses every remote load
//! (`kite_core::thread_html`). The app composites the view into its GPUI window with `gpui::NativeView` and keeps
//! two warm (the pool comes with the reader in phase 2). Plain objc2 messaging, no WebKit bindings crate: the few
//! calls needed are listed here.
//!
//! Still to come with the reader: a `WKContentRuleList` blocking remote content as a second line of defence, and a
//! navigation policy that hands link clicks to the browser instead of the CSS that makes links inert now.

use std::ffi::{CString, c_void};
use std::ptr;
use std::sync::OnceLock;

use objc2::rc::{Allocated, Retained};
use objc2::runtime::{AnyClass, AnyObject, Bool, ClassBuilder, Sel};
use objc2::{class, msg_send, sel};
use objc2_core_foundation::{CGPoint, CGRect, CGSize};

#[link(name = "WebKit", kind = "framework")]
unsafe extern "C" {}

/// Called with the address of each finished navigation (as [`WebView::load`] returned it), on the main thread.
pub type FinishedCallback = Box<dyn Fn(usize) + 'static>;

/// A WKWebView and its navigation delegate. Main thread only.
pub struct WebView {
	view: Retained<AnyObject>,
	/// WKWebView holds its navigation delegate weakly, so it is kept here.
	_delegate: Retained<AnyObject>,
}

const CALLBACK: &std::ffi::CStr = c"callback";

/// `-webView:didFinishNavigation:` hands the navigation's address to the callback.
extern "C" fn did_finish(this: &AnyObject, _: Sel, _web_view: *mut AnyObject, navigation: *mut AnyObject) {
	let Some(ivar) = this.class().instance_variable(CALLBACK) else { return };
	// SAFETY: the ivar holds the callback boxed in `delegate`, which is freed only in `dealloc` below.
	unsafe {
		let callback = *ivar.load::<*mut c_void>(this);
		if callback.is_null() {
			return;
		}
		let callback = &*callback.cast::<FinishedCallback>();
		callback(navigation as usize);
	}
}

/// Frees the callback with the delegate.
extern "C" fn dealloc(this: &mut AnyObject, _: Sel) {
	if let Some(ivar) = this.class().instance_variable(CALLBACK) {
		// SAFETY: the ivar is the pointer `delegate` wrote (or null), and nothing reads it after dealloc.
		unsafe {
			let slot = ivar.load_ptr::<*mut c_void>(this);
			let callback = *slot;
			if !callback.is_null() {
				drop(Box::from_raw(callback.cast::<FinishedCallback>()));
				*slot = ptr::null_mut();
			}
		}
	}
	// SAFETY: calling NSObject's dealloc last, as every dealloc override must.
	unsafe {
		let _: () = msg_send![super(this, class!(NSObject)), dealloc];
	}
}

fn delegate(finished: FinishedCallback) -> Retained<AnyObject> {
	static CLASS: OnceLock<&'static AnyClass> = OnceLock::new();
	let class = CLASS.get_or_init(|| {
		let mut builder =
			ClassBuilder::new(c"KiteNavigationDelegate", class!(NSObject)).expect("the class is only registered here");
		builder.add_ivar::<*mut c_void>(CALLBACK);
		// SAFETY: the functions match `-webView:didFinishNavigation:` and `-dealloc`.
		unsafe {
			builder.add_method(sel!(webView:didFinishNavigation:), did_finish as extern "C" fn(_, _, _, _));
			builder.add_method(sel!(dealloc), dealloc as extern "C" fn(_, _));
		}
		builder.register()
	});
	// SAFETY: the class derives from NSObject; the ivar takes ownership of the boxed callback.
	unsafe {
		let object: Allocated<AnyObject> = msg_send![*class, alloc];
		let object: Retained<AnyObject> = msg_send![object, init];
		if let Some(ivar) = class.instance_variable(CALLBACK) {
			ivar.load_ptr::<*mut c_void>(&object).write(Box::into_raw(Box::new(finished)).cast());
		}
		object
	}
}

fn ns_string(text: &str) -> Retained<AnyObject> {
	let text = CString::new(text.replace('\0', "")).unwrap_or_default();
	// SAFETY: a valid, nul-terminated UTF-8 string.
	unsafe { msg_send![class!(NSString), stringWithUTF8String: text.as_ptr()] }
}

impl WebView {
	/// Creates a web view showing `initial_html`.
	///
	/// # Safety
	/// Main thread only.
	pub unsafe fn new(initial_html: &str, finished: FinishedCallback) -> WebView {
		// SAFETY: plain WebKit setup on the main thread (the caller's promise); every object is retained.
		let (view, delegate) = unsafe {
			let configuration: Retained<AnyObject> = msg_send![class!(WKWebViewConfiguration), new];
			let store: Retained<AnyObject> = msg_send![class!(WKWebsiteDataStore), nonPersistentDataStore];
			let _: () = msg_send![&*configuration, setWebsiteDataStore: &*store];
			let preferences: Retained<AnyObject> = msg_send![&*configuration, defaultWebpagePreferences];
			let _: () = msg_send![&*preferences, setAllowsContentJavaScript: Bool::NO];
			let frame = CGRect::new(CGPoint::new(0., 0.), CGSize::new(600., 600.));
			let view: Allocated<AnyObject> = msg_send![class!(WKWebView), alloc];
			let view: Retained<AnyObject> = msg_send![view, initWithFrame: frame, configuration: &*configuration];
			let delegate = delegate(finished);
			let _: () = msg_send![&*view, setNavigationDelegate: &*delegate];
			let _: () = msg_send![&*view, setAllowsBackForwardNavigationGestures: Bool::NO];
			(view, delegate)
		};
		let web = WebView { view, _delegate: delegate };
		// SAFETY: a live WKWebView, on the main thread.
		unsafe { web.load(initial_html) };
		web
	}

	/// Loads a document with no base URL; returns the WKNavigation's address, which the callback reports.
	///
	/// # Safety
	/// Main thread only.
	pub unsafe fn load(&self, html: &str) -> usize {
		let html = ns_string(html);
		// SAFETY: `view` is a WKWebView, on the main thread.
		unsafe {
			let navigation: *mut AnyObject =
				msg_send![&*self.view, loadHTMLString: &*html, baseURL: ptr::null::<AnyObject>()];
			navigation as usize
		}
	}

	/// The NSView, for `gpui::NativeView::new`. It stays alive as long as this `WebView`.
	pub fn ns_view(&self) -> std::ptr::NonNull<c_void> {
		std::ptr::NonNull::from(&*self.view).cast()
	}
}
