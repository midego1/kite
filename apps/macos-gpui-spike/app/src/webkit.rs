//! The reader's WKWebView, set up like the Swift spike's `WebViewPool`: JavaScript off, a non-persistent data store,
//! and the document's Content-Security-Policy refusing every remote load (`thread_html`). One web view is created
//! after the first rows are drawn and reused for every conversation. Plain objc2 messaging, no WebKit bindings
//! crate: the few calls needed are listed here.

use std::ffi::{CString, c_void};
use std::ptr;
use std::sync::OnceLock;

use futures::channel::mpsc::UnboundedSender;
use objc2::rc::{Allocated, Retained};
use objc2::runtime::{AnyClass, AnyObject, Bool, ClassBuilder, Sel};
use objc2::{class, msg_send, sel};
use objc2_core_foundation::{CGPoint, CGRect, CGSize};

#[link(name = "WebKit", kind = "framework")]
unsafe extern "C" {}

pub struct WebKitView {
	pub view: Retained<AnyObject>,
	/// WKWebView holds its navigation delegate weakly, so it is kept here.
	_delegate: Retained<AnyObject>,
}

const SENDER: &std::ffi::CStr = c"sender";

/// `-webView:didFinishNavigation:` sends the navigation's address, which `load` returned, to the channel.
extern "C" fn did_finish(this: &AnyObject, _: Sel, _web_view: *mut AnyObject, navigation: *mut AnyObject) {
	let Some(ivar) = this.class().instance_variable(SENDER) else { return };
	// SAFETY: the ivar holds the sender leaked in `delegate`, which lives as long as the delegate.
	unsafe {
		let sender = *ivar.load::<*mut c_void>(this);
		if sender.is_null() {
			return;
		}
		let sender = &*sender.cast::<UnboundedSender<usize>>();
		sender.unbounded_send(navigation as usize).ok();
	}
}

fn delegate(sender: UnboundedSender<usize>) -> Retained<AnyObject> {
	static CLASS: OnceLock<&'static AnyClass> = OnceLock::new();
	let class = CLASS.get_or_init(|| {
		let mut builder = ClassBuilder::new(c"KiteSpikeNavigationDelegate", class!(NSObject))
			.expect("the class is only registered here");
		builder.add_ivar::<*mut c_void>(SENDER);
		// SAFETY: the function matches `-webView:didFinishNavigation:`.
		unsafe {
			builder.add_method(sel!(webView:didFinishNavigation:), did_finish as extern "C" fn(_, _, _, _));
		}
		builder.register()
	});
	// SAFETY: the class derives from NSObject; the sender is leaked for the life of the process (one reader).
	unsafe {
		let object: Allocated<AnyObject> = msg_send![*class, alloc];
		let object: Retained<AnyObject> = msg_send![object, init];
		if let Some(ivar) = class.instance_variable(SENDER) {
			ivar.load_ptr::<*mut c_void>(&object).write(Box::into_raw(Box::new(sender)).cast());
		}
		object
	}
}

fn ns_string(text: &str) -> Retained<AnyObject> {
	let text = CString::new(text.replace('\0', "")).unwrap_or_default();
	// SAFETY: a valid, nul-terminated UTF-8 string.
	unsafe { msg_send![class!(NSString), stringWithUTF8String: text.as_ptr()] }
}

/// # Safety
/// Main thread only.
pub unsafe fn create(finished: UnboundedSender<usize>) -> WebKitView {
	unsafe {
		let configuration: Retained<AnyObject> = msg_send![class!(WKWebViewConfiguration), new];
		let store: Retained<AnyObject> = msg_send![class!(WKWebsiteDataStore), nonPersistentDataStore];
		let _: () = msg_send![&*configuration, setWebsiteDataStore: &*store];
		let preferences: Retained<AnyObject> = msg_send![&*configuration, defaultWebpagePreferences];
		let _: () = msg_send![&*preferences, setAllowsContentJavaScript: Bool::NO];
		let _: () = msg_send![&*configuration, setSuppressesIncrementalRendering: Bool::NO];
		let frame = CGRect::new(CGPoint::new(0., 0.), CGSize::new(600., 600.));
		let view: Allocated<AnyObject> = msg_send![class!(WKWebView), alloc];
		let view: Retained<AnyObject> = msg_send![view, initWithFrame: frame, configuration: &*configuration];
		let delegate = delegate(finished);
		let _: () = msg_send![&*view, setNavigationDelegate: &*delegate];
		let _: () = msg_send![&*view, setAllowsBackForwardNavigationGestures: Bool::NO];
		load(&view, &kite_spike_core::thread_html::blank());
		WebKitView { view, _delegate: delegate }
	}
}

/// Loads a document; returns the WKNavigation's address, which `-webView:didFinishNavigation:` reports.
///
/// # Safety
/// `view` is a WKWebView; main thread only.
pub unsafe fn load(view: &AnyObject, html: &str) -> usize {
	let html = ns_string(html);
	unsafe {
		let navigation: *mut AnyObject = msg_send![view, loadHTMLString: &*html, baseURL: ptr::null::<AnyObject>()];
		navigation as usize
	}
}
