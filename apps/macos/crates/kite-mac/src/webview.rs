//! The reader's WKWebView (PLAN.md, sections 1.2 and 2.2), set up like the spikes': JavaScript off, a non-persistent
//! data store, no back and forward gestures, and documents whose Content-Security-Policy refuses every remote load
//! (`kite_core::thread_html`). Two more lines of defence:
//!
//! - a navigation policy that lets only the document's own load through (`about:`): a clicked link is cancelled and
//!   handed to the app (which opens it in the browser), and anything else is cancelled;
//! - a `WKContentRuleList` that blocks every `http`, `https`, `ws`, `wss` and `ftp` load, compiled once when the first
//!   view is made.
//!
//! The app composites the view into its GPUI window with `gpui::NativeView` and reuses one view for every message.
//! Plain objc2 messaging, no WebKit bindings crate: the few calls needed are listed here.

use std::ffi::{CString, c_void};
use std::ptr;
use std::sync::OnceLock;

use block2::{Block, RcBlock};
use objc2::rc::{Allocated, Retained};
use objc2::runtime::{AnyClass, AnyObject, Bool, ClassBuilder, Sel};
use objc2::{class, msg_send, sel};
use objc2_core_foundation::{CGPoint, CGRect, CGSize};

#[link(name = "WebKit", kind = "framework")]
unsafe extern "C" {}

/// Called with the address of each finished navigation (as [`WebView::load`] returned it), on the main thread.
pub type FinishedCallback = Box<dyn Fn(usize) + 'static>;
/// Called with the URL of a clicked link (never followed in the view), on the main thread.
pub type LinkCallback = Box<dyn Fn(String) + 'static>;

/// What the delegate calls back.
struct Callbacks {
	finished: FinishedCallback,
	link: LinkCallback,
}

/// The rules every view loads with: no network load of any kind.
pub const BLOCK_RULES: &str = r#"[{"trigger":{"url-filter":"^(https?|wss?|ftp)://"},"action":{"type":"block"}}]"#;
const RULE_LIST_ID: &str = "net.midego.kite.reader-block-remote";
/// `WKNavigationTypeLinkActivated`.
const LINK_ACTIVATED: isize = 0;
/// `WKNavigationActionPolicyCancel` and `...Allow`.
const CANCEL: isize = 0;
const ALLOW: isize = 1;

/// A WKWebView and its navigation delegate. Main thread only.
pub struct WebView {
	view: Retained<AnyObject>,
	/// WKWebView holds its navigation delegate weakly, so it is kept here.
	_delegate: Retained<AnyObject>,
}

const CALLBACK: &std::ffi::CStr = c"callback";

/// The callbacks boxed in `delegate`, which are freed only in `dealloc` below.
fn callbacks(this: &AnyObject) -> Option<&Callbacks> {
	let ivar = this.class().instance_variable(CALLBACK)?;
	// SAFETY: the ivar holds the pointer `delegate` wrote (or null) until `dealloc`.
	unsafe {
		let pointer = *ivar.load::<*mut c_void>(this);
		pointer.cast::<Callbacks>().as_ref()
	}
}

/// `-webView:didFinishNavigation:` hands the navigation's address to the callback.
extern "C" fn did_finish(this: &AnyObject, _: Sel, _web_view: *mut AnyObject, navigation: *mut AnyObject) {
	if let Some(callbacks) = callbacks(this) {
		(callbacks.finished)(navigation as usize);
	}
}

/// `-webView:decidePolicyForNavigationAction:decisionHandler:`: the document's own load only; a clicked link goes to
/// the app.
extern "C" fn decide_policy(
	this: &AnyObject,
	_: Sel,
	_web_view: *mut AnyObject,
	action: *mut AnyObject,
	decision: &Block<dyn Fn(isize)>,
) {
	// SAFETY: WebKit passes a WKNavigationAction; its request and URL are read, and the string copied.
	let (url, kind) = unsafe {
		let request: *mut AnyObject = msg_send![action, request];
		let url: *mut AnyObject = if request.is_null() { ptr::null_mut() } else { msg_send![request, URL] };
		let text: *mut AnyObject = if url.is_null() { ptr::null_mut() } else { msg_send![url, absoluteString] };
		let kind: isize = msg_send![action, navigationType];
		(crate::auth_session::rust_string(text), kind)
	};
	if url.starts_with("about:") {
		decision.call((ALLOW,));
		return;
	}
	decision.call((CANCEL,));
	if kind == LINK_ACTIVATED
		&& let Some(callbacks) = callbacks(this)
	{
		(callbacks.link)(url);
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
			ClassBuilder::new(c"KiteNavigationDelegate", class!(NSObject)).expect("the class is only registered here");
		builder.add_ivar::<*mut c_void>(CALLBACK);
		// SAFETY: the functions match `-webView:didFinishNavigation:`,
		// `-webView:decidePolicyForNavigationAction:decisionHandler:` and `-dealloc`.
		unsafe {
			builder.add_method(sel!(webView:didFinishNavigation:), did_finish as extern "C" fn(_, _, _, _));
			builder.add_method(
				sel!(webView:decidePolicyForNavigationAction:decisionHandler:),
				decide_policy as extern "C" fn(_, _, _, _, _),
			);
			builder.add_method(sel!(dealloc), dealloc as extern "C" fn(_, _));
		}
		builder.register()
	});
	// SAFETY: the class derives from NSObject; the ivar takes ownership of the boxed callback.
	unsafe {
		let object: Allocated<AnyObject> = msg_send![*class, alloc];
		let object: Retained<AnyObject> = msg_send![object, init];
		if let Some(ivar) = class.instance_variable(CALLBACK) {
			ivar.load_ptr::<*mut c_void>(&object).write(Box::into_raw(Box::new(callbacks)).cast());
		}
		object
	}
}

pub(crate) fn ns_string(text: &str) -> Retained<AnyObject> {
	let text = CString::new(text.replace('\0', "")).unwrap_or_default();
	// SAFETY: a valid, nul-terminated UTF-8 string.
	unsafe { msg_send![class!(NSString), stringWithUTF8String: text.as_ptr()] }
}

/// Compiles [`BLOCK_RULES`] (WebKit caches it by id) and adds it to a view's content controller when ready.
///
/// # Safety
/// Main thread only; `controller` is a WKUserContentController.
pub(crate) unsafe fn add_block_rules(controller: Retained<AnyObject>) {
	let completion = RcBlock::new(move |list: *mut AnyObject, _error: *mut AnyObject| {
		if !list.is_null() {
			// SAFETY: WebKit calls this on the main thread with a WKContentRuleList.
			unsafe {
				let _: () = msg_send![&*controller, addContentRuleList: list];
			}
		}
	});
	// SAFETY: the caller's promise; WebKit copies the block.
	unsafe {
		let store: *mut AnyObject = msg_send![class!(WKContentRuleListStore), defaultStore];
		if store.is_null() {
			return;
		}
		let id = ns_string(RULE_LIST_ID);
		let rules = ns_string(BLOCK_RULES);
		let _: () = msg_send![
			store,
			compileContentRuleListForIdentifier: &*id,
			encodedContentRuleList: &*rules,
			completionHandler: &*completion
		];
	}
}

impl WebView {
	/// Creates a web view showing `initial_html`.
	///
	/// # Safety
	/// Main thread only.
	pub unsafe fn new(initial_html: &str, finished: FinishedCallback, link: LinkCallback) -> WebView {
		// SAFETY: plain WebKit setup on the main thread (the caller's promise); every object is retained.
		let (view, delegate) = unsafe {
			let configuration: Retained<AnyObject> = msg_send![class!(WKWebViewConfiguration), new];
			let store: Retained<AnyObject> = msg_send![class!(WKWebsiteDataStore), nonPersistentDataStore];
			let _: () = msg_send![&*configuration, setWebsiteDataStore: &*store];
			let controller: Retained<AnyObject> = msg_send![&*configuration, userContentController];
			add_block_rules(controller);
			let preferences: Retained<AnyObject> = msg_send![&*configuration, defaultWebpagePreferences];
			let _: () = msg_send![&*preferences, setAllowsContentJavaScript: Bool::NO];
			let frame = CGRect::new(CGPoint::new(0., 0.), CGSize::new(600., 600.));
			let view: Allocated<AnyObject> = msg_send![class!(WKWebView), alloc];
			let view: Retained<AnyObject> = msg_send![view, initWithFrame: frame, configuration: &*configuration];
			let delegate = delegate(Callbacks { finished, link });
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
