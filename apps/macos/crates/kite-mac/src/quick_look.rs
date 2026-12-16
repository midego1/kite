//! Quick Look (PLAN.md 7.4): the system's preview panel (`QLPreviewPanel`) for files Drive downloaded, which shows
//! more than the web can (Office, Keynote, code). Plain objc2 messaging, no Quartz bindings crate.
//!
//! The panel asks the responder chain for a controller (`-acceptsPreviewPanelControl:`) when it opens and gives it
//! the panel to fill (`-beginPreviewPanelControl:`); without one it ignores its data source and does not open. It
//! walks the chain from the main window's first responder through its views to the window, so those three methods
//! are added to the class of the app's own window (GPUI's), and to `NSApplication` as well; they hand the panel this
//! module's data source. The files on show are kept here, on the main thread.

use std::cell::RefCell;
use std::collections::HashSet;
use std::ffi::{CString, c_char};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use objc2::rc::{Allocated, Retained};
use objc2::runtime::{AnyClass, AnyObject, AnyProtocol, Bool, ClassBuilder, Imp, Sel};
use objc2::{class, msg_send, sel};

#[link(name = "Quartz", kind = "framework")]
unsafe extern "C" {}

thread_local! {
	/// The files on show, as `NSURL`s.
	static ITEMS: RefCell<Vec<Retained<AnyObject>>> = const { RefCell::new(Vec::new()) };
	static SOURCE: RefCell<Option<Retained<AnyObject>>> = const { RefCell::new(None) };
	/// The classes the controller's methods were added to.
	static CONTROLLERS: RefCell<HashSet<usize>> = RefCell::new(HashSet::new());
	/// How often the panel asked for a controller, and how often one took it (for [`report`]).
	static ASKED: std::cell::Cell<(u32, u32)> = const { std::cell::Cell::new((0, 0)) };
	/// Ends of control, closes asked for here, and what the last `show` saw right after ordering the panel front
	/// (app active, panel visible) (for [`report`]).
	static ENDS: std::cell::Cell<(u32, u32)> = const { std::cell::Cell::new((0, 0)) };
	static LAST_SHOW: std::cell::Cell<Option<(bool, bool)>> = const { std::cell::Cell::new(None) };
	/// How often [`show`] gave a controlled panel the data source itself (for [`report`]).
	static SOURCED: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
	/// What each opening found, in order: the panel's controller after looking for one, and whether the main window
	/// had to be made key first (for [`report`]).
	static OPENINGS: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
}

fn ns_url(path: &Path) -> Option<Retained<AnyObject>> {
	let text = CString::new(path.to_string_lossy().as_bytes()).ok()?;
	// SAFETY: Foundation class methods with a NUL-terminated UTF-8 string; both results are retained.
	unsafe {
		let string: *mut AnyObject = msg_send![class!(NSString), stringWithUTF8String: text.as_ptr()];
		if string.is_null() {
			return None;
		}
		let url: *mut AnyObject = msg_send![class!(NSURL), fileURLWithPath: string];
		Retained::retain(url)
	}
}

/// `-numberOfPreviewItemsInPreviewPanel:`.
extern "C" fn item_count(_: &AnyObject, _: Sel, _panel: *mut AnyObject) -> isize {
	ITEMS.with(|items| items.borrow().len() as isize)
}

/// `-previewPanel:previewItemAtIndex:`: an `NSURL`, which is a `QLPreviewItem`.
extern "C" fn item_at(_: &AnyObject, _: Sel, _panel: *mut AnyObject, index: isize) -> *mut AnyObject {
	ITEMS.with(|items| {
		items.borrow().get(index.max(0) as usize).map_or(std::ptr::null_mut(), |url| Retained::as_ptr(url).cast_mut())
	})
}

fn source_object() -> Retained<AnyObject> {
	SOURCE.with(|source| {
		source
			.borrow_mut()
			.get_or_insert_with(|| {
				static CLASS: OnceLock<&'static AnyClass> = OnceLock::new();
				let class = CLASS.get_or_init(|| {
					let mut builder = ClassBuilder::new(c"KiteQuickLookSource", class!(NSObject))
						.expect("the class is only registered here");
					if let Some(protocol) = AnyProtocol::get(c"QLPreviewPanelDataSource") {
						builder.add_protocol(protocol);
					}
					// SAFETY: the functions match the data source's two methods.
					unsafe {
						builder.add_method(
							sel!(numberOfPreviewItemsInPreviewPanel:),
							item_count as extern "C" fn(_, _, _) -> _,
						);
						builder.add_method(
							sel!(previewPanel:previewItemAtIndex:),
							item_at as extern "C" fn(_, _, _, _) -> _,
						);
					}
					builder.register()
				});
				// SAFETY: a plain NSObject subclass.
				unsafe {
					let object: Allocated<AnyObject> = msg_send![*class, alloc];
					msg_send![object, init]
				}
			})
			.clone()
	})
}

/// `-acceptsPreviewPanelControl:`: only while this module has files to show.
extern "C" fn accepts(_: &AnyObject, _: Sel, _panel: *mut AnyObject) -> Bool {
	ASKED.with(|asked| asked.set((asked.get().0 + 1, asked.get().1)));
	Bool::new(ITEMS.with(|items| !items.borrow().is_empty()))
}

/// `-beginPreviewPanelControl:`: the panel is ours to fill.
extern "C" fn begin(_: &AnyObject, _: Sel, panel: *mut AnyObject) {
	ASKED.with(|asked| asked.set((asked.get().0, asked.get().1 + 1)));
	let source = source_object();
	// SAFETY: the panel the system passes, and a data source that lives in SOURCE for the app's life.
	unsafe {
		let _: () = msg_send![panel, setDataSource: &*source];
	}
}

/// `-endPreviewPanelControl:`.
extern "C" fn end(_: &AnyObject, _: Sel, panel: *mut AnyObject) {
	ENDS.with(|ends| ends.set((ends.get().0 + 1, ends.get().1)));
	// SAFETY: the panel the system passes.
	unsafe {
		let _: () = msg_send![panel, setDataSource: std::ptr::null_mut::<AnyObject>()];
	}
}

/// Adds the controller's methods to `class`, once per class.
fn install_controller(class: &AnyClass) {
	let key = class as *const AnyClass as usize;
	if !CONTROLLERS.with(|done| done.borrow_mut().insert(key)) {
		return;
	}
	let class = class as *const AnyClass as *mut AnyClass;
	// `BOOL` is `bool` on Apple silicon and a signed char on Intel.
	let returns_bool: &std::ffi::CStr = if cfg!(target_arch = "aarch64") { c"B@:@" } else { c"c@:@" };
	type Takes = extern "C" fn(&AnyObject, Sel, *mut AnyObject);
	type Answers = extern "C" fn(&AnyObject, Sel, *mut AnyObject) -> Bool;
	// SAFETY: `Imp` is the untyped form of a method's function pointer; the runtime calls it with the arguments
	// these functions take.
	let accepts = unsafe { std::mem::transmute::<Answers, Imp>(accepts) };
	// SAFETY: as above.
	let begin = unsafe { std::mem::transmute::<Takes, Imp>(begin) };
	// SAFETY: as above.
	let end = unsafe { std::mem::transmute::<Takes, Imp>(end) };
	let methods: [(Sel, Imp, *const c_char); 3] = [
		(sel!(acceptsPreviewPanelControl:), accepts, returns_bool.as_ptr()),
		(sel!(beginPreviewPanelControl:), begin, c"v@:@".as_ptr()),
		(sel!(endPreviewPanelControl:), end, c"v@:@".as_ptr()),
	];
	for (name, imp, types) in methods {
		// SAFETY: adds a method the class does not have (an existing one is left as it is); the types match.
		unsafe {
			objc2::ffi::class_addMethod(class, name, imp, types);
		}
	}
}

/// Makes the app's main window (else its key window) and `NSApplication` controllers of the panel.
///
/// # Safety
/// Main thread only.
unsafe fn install_controllers() {
	install_controller(class!(NSApplication));
	// SAFETY: NSApp's windows, read on the main thread; the class of a live object.
	unsafe {
		let app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
		let mut window: *mut AnyObject = msg_send![app, mainWindow];
		if window.is_null() {
			window = msg_send![app, keyWindow];
		}
		if let Some(window) = window.as_ref() {
			let class = window.class();
			install_controller(class);
			// Key-value observing swaps a window's class for a subclass of it, and back: the class it came from
			// gets the methods too, so they stay whichever of the two the window has.
			if class.name().to_bytes().starts_with(b"NSKVONotifying_")
				&& let Some(base) = class.superclass()
			{
				install_controller(base);
			}
		}
	}
}

/// Gives the panel this module's data source when one of the controllers controls it and it has none: a panel
/// whose control ended (`-endPreviewPanelControl:` cleared it) and that the same controller took back without
/// another `-beginPreviewPanelControl:` would otherwise open empty and close again.
///
/// # Safety
/// Main thread only, with the shared panel.
unsafe fn give_source(panel: *mut AnyObject) {
	// SAFETY: the caller's promise.
	unsafe {
		let controller: *mut AnyObject = msg_send![panel, currentController];
		let source: *mut AnyObject = msg_send![panel, dataSource];
		if controller.is_null() || !source.is_null() {
			return;
		}
		let ours = source_object();
		let _: () = msg_send![panel, setDataSource: &*ours];
		let _: () = msg_send![panel, reloadData];
	}
	SOURCED.with(|sourced| sourced.set(sourced.get() + 1));
}

fn shared_panel() -> *mut AnyObject {
	// SAFETY: a class method of Quartz's QLPreviewPanel, main thread.
	unsafe { msg_send![class!(QLPreviewPanel), sharedPreviewPanel] }
}

/// Shows `files` in the Quick Look panel, starting at `index` (it moves to that file when the panel is open).
/// Returns false when there is nothing to show.
///
/// # Safety
/// Main thread only.
pub unsafe fn show(files: &[PathBuf], index: usize) -> bool {
	let urls: Vec<Retained<AnyObject>> = files.iter().filter_map(|path| ns_url(path)).collect();
	if urls.is_empty() {
		return false;
	}
	let index = index.min(urls.len() - 1) as isize;
	// SAFETY: the caller's promise: the main thread.
	unsafe { install_controllers() };
	ITEMS.with(|items| *items.borrow_mut() = urls);
	let panel = shared_panel();
	if panel.is_null() {
		return false;
	}
	// SAFETY: the shared panel, on the main thread (the caller's promise).
	unsafe {
		// Whether the panel says it is on screen does not decide anything: one closed a moment ago can still say so
		// (CI's VM kept saying it), and then had lost its controller. Each opening finds the controller (`begin`
		// sets the data source, which reads ITEMS), gives the panel the source when a controller kept it from
		// before without beginning again (`give_source`), and orders it front.
		let visible: Bool = msg_send![panel, isVisible];
		let _: () = msg_send![panel, updateController];
		let mut controller: *mut AnyObject = msg_send![panel, currentController];
		let found_first = !controller.is_null();
		if controller.is_null() {
			// The panel looks from the key window's first responder: start it from the app's own window.
			let app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
			let window: *mut AnyObject = msg_send![app, mainWindow];
			if !window.is_null() {
				let _: () = msg_send![window, makeKeyWindow];
			}
			let _: () = msg_send![panel, updateController];
			controller = msg_send![panel, currentController];
		}
		let found = controller
			.as_ref()
			.map_or_else(|| "none".to_string(), |object| object.class().name().to_string_lossy().into_owned());
		let opening = match (visible.as_bool(), found_first) {
			(true, true) => format!("{found} (said visible)"),
			(true, false) => format!("{found} after making the window key (said visible)"),
			(false, true) => found,
			(false, false) => format!("{found} after making the window key"),
		};
		OPENINGS.with(|openings| openings.borrow_mut().push(opening));
		give_source(panel);
		let _: () = msg_send![panel, makeKeyAndOrderFront: std::ptr::null_mut::<AnyObject>()];
		give_source(panel);
		let _: () = msg_send![panel, reloadData];
		let _: () = msg_send![panel, setCurrentPreviewItemIndex: index];
		let app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
		let active: Bool = msg_send![app, isActive];
		let shown: Bool = msg_send![panel, isVisible];
		LAST_SHOW.with(|last| last.set(Some((active.as_bool(), shown.as_bool()))));
	}
	true
}

/// Whether the panel is on screen.
///
/// # Safety
/// Main thread only.
pub unsafe fn is_visible() -> bool {
	// SAFETY: the shared panel exists once asked for; `+sharedPreviewPanelExists` avoids making it.
	unsafe {
		let exists: Bool = msg_send![class!(QLPreviewPanel), sharedPreviewPanelExists];
		if !exists.as_bool() {
			return false;
		}
		let visible: Bool = msg_send![shared_panel(), isVisible];
		visible.as_bool()
	}
}

/// What the panel and the app's windows are like, for a run that waited in vain for the panel.
///
/// # Safety
/// Main thread only.
pub unsafe fn report() -> String {
	fn class_name(object: *mut AnyObject) -> String {
		// SAFETY: a live object or null.
		unsafe { object.as_ref() }
			.map_or_else(|| "none".into(), |object| object.class().name().to_string_lossy().into())
	}
	let (asked, taken) = ASKED.with(std::cell::Cell::get);
	let (ended, closed) = ENDS.with(std::cell::Cell::get);
	let last = LAST_SHOW.with(std::cell::Cell::get);
	let sourced = SOURCED.with(std::cell::Cell::get);
	let openings = OPENINGS.with(|openings| openings.borrow().join("; "));
	// SAFETY: NSApp and the panel, read on the main thread (the caller's promise).
	unsafe {
		let app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
		let active: Bool = msg_send![app, isActive];
		let main: *mut AnyObject = msg_send![app, mainWindow];
		let key: *mut AnyObject = msg_send![app, keyWindow];
		let exists: Bool = msg_send![class!(QLPreviewPanel), sharedPreviewPanelExists];
		let (visible, source, controller) = if exists.as_bool() {
			let panel = shared_panel();
			let visible: Bool = msg_send![panel, isVisible];
			let source: *mut AnyObject = msg_send![panel, dataSource];
			let controller: *mut AnyObject = msg_send![panel, currentController];
			(visible.as_bool(), !source.is_null(), class_name(controller))
		} else {
			(false, false, "none".into())
		};
		format!(
			"app active {}, main window {}, key window {}, panel exists {}, visible {visible}, data source {source}, \
			 controller {controller}, asked for a controller {asked} times, taken {taken}, ended {ended}, given the \
			 source here {sourced}, closed here {closed}, controllers {}, right after ordering it front (app active, \
			 visible) {last:?}, controllers found at each opening [{openings}]",
			active.as_bool(),
			class_name(main),
			class_name(key),
			exists.as_bool(),
			CONTROLLERS.with(|done| done.borrow().len()),
		)
	}
}

/// Closes the panel when it is open.
///
/// # Safety
/// Main thread only.
pub unsafe fn close() {
	// SAFETY: as in `is_visible`.
	unsafe {
		if is_visible() {
			ENDS.with(|ends| ends.set((ends.get().0, ends.get().1 + 1)));
			let _: () = msg_send![shared_panel(), orderOut: std::ptr::null_mut::<AnyObject>()];
		}
	}
}
