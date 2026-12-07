//! The `webview` build's reader: one WKWebView composited into the GPUI window with `gpui::NativeView` (macOS only
//! at this GPUI version), loaded with the same HTML document as the Swift spike. The open time is taken when WebKit
//! reports the document loaded (`didFinishNavigation`), as in the Swift spike.

use std::ptr::NonNull;

use futures::StreamExt as _;
use futures::channel::mpsc;
use gpui::{Context, NativeView, Task, Window};
use kite_spike_core::timing::{Metric, Span};

use crate::instruments::LOG;
use crate::spike::Spike;
use crate::webkit;

pub struct WebReader {
	pub view: NativeView,
	web: webkit::WebKitView,
	pending: Option<(usize, Span, String)>,
	_finished: Task<()>,
}

impl WebReader {
	pub fn new(window: &mut Window, cx: &mut Context<Spike>) -> Option<WebReader> {
		let (sender, mut finished) = mpsc::unbounded::<usize>();
		// SAFETY: called on the main thread, from a window callback.
		let web = unsafe { webkit::create(sender) };
		// SAFETY: `web.view` is a live WKWebView (an NSView) in no other view hierarchy.
		let view = match unsafe { NativeView::new(NonNull::from(&*web.view).cast(), window, cx) } {
			Ok(view) => view,
			Err(error) => {
				eprintln!("[kite-gpui-spike] no native views here: {error:#}");
				return None;
			}
		};
		let task = cx.spawn(async move |this, cx| {
			while let Some(navigation) = finished.next().await {
				if this.update(cx, |this, cx| this.web_finished(navigation, cx)).is_err() {
					break;
				}
			}
		});
		Some(WebReader { view, web, pending: None, _finished: task })
	}

	pub fn load(&mut self, html: &str, span: Span, detail: String) {
		// SAFETY: a live WKWebView, on the main thread.
		let navigation = unsafe { webkit::load(&self.web.view, html) };
		self.pending = Some((navigation, span, detail));
	}

	/// The navigation `load` returned has finished: returns the time since the selection.
	pub fn finished(&mut self, navigation: usize) -> Option<f64> {
		match &self.pending {
			Some((pending, span, detail)) if *pending == navigation => {
				let ms = span.elapsed_ms();
				LOG.record(Metric::ThreadOpenRendered, ms, detail);
				self.pending = None;
				Some(ms)
			}
			_ => None,
		}
	}
}

impl Spike {
	fn web_finished(&mut self, navigation: usize, cx: &mut Context<Self>) {
		let Some(web) = &mut self.web else { return };
		if let Some(ms) = web.finished(navigation) {
			let mut inst = self.inst.borrow_mut();
			inst.hud.open_rendered_ms = Some(ms);
			inst.render_pending = false;
			drop(inst);
			cx.notify();
		}
	}
}
