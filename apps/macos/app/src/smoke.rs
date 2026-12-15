//! The smoke run (`KITE_SMOKE=1`, CI's second layer, PLAN.md section 4.4): after the first frame it presses a key
//! bound through the command registry and checks the command ran, and on macOS it puts the reader's WKWebView into
//! the window with `gpui::NativeView`, loads a message document and waits for WebKit to finish it. Then it prints
//! one line per step and exits 0 when all passed, 1 when one failed, or 2 when it hangs past the watchdog.

use std::time::Duration;

use gpui::{App, Context, Keystroke, Window};
use kite_core::timing::TimingLog;

use crate::shell::{AppState, Shell, theme};

/// How long the whole run may take on a slow CI machine before it counts as hung.
const WATCHDOG: Duration = Duration::from_secs(90);

pub struct Smoke {
	results: Vec<(&'static str, Result<String, String>)>,
	#[cfg(target_os = "macos")]
	web: Option<web::WebReader>,
}

impl Smoke {
	/// Starts the run. Called while the shell is being updated, so the keys are pressed from a deferred callback:
	/// a dispatched key reaches the shell's own listeners, and GPUI refuses to update an entity twice at once.
	pub fn start(_shell: &mut Shell, window: &mut Window, cx: &mut Context<Shell>) {
		cx.spawn(async move |_, cx| {
			cx.background_executor().timer(WATCHDOG).await;
			eprintln!("[kite] smoke: timed out after {} s", WATCHDOG.as_secs());
			std::process::exit(2);
		})
		.detach();

		let shell = cx.entity();
		window.defer(cx, move |window, cx| {
			let keys = check_keys(window, cx);
			shell.update(cx, |shell, cx| Smoke::continue_with(keys, shell, window, cx));
		});
	}

	fn continue_with(
		keys: Result<String, String>,
		shell: &mut Shell,
		#[cfg_attr(not(target_os = "macos"), allow(unused_variables))] window: &mut Window,
		cx: &mut Context<Shell>,
	) {
		#[cfg_attr(not(target_os = "macos"), allow(unused_mut))]
		let mut smoke = Smoke {
			results: vec![("keys", keys)],
			#[cfg(target_os = "macos")]
			web: None,
		};

		#[cfg(target_os = "macos")]
		{
			match web::WebReader::new(window, cx) {
				Ok(reader) => {
					smoke.web = Some(reader);
					shell.smoke = Some(smoke);
					cx.notify();
					return;
				}
				Err(error) => smoke.results.push(("webview", Err(error))),
			}
		}
		shell.smoke = Some(smoke);
		finish(shell, cx);
	}

	/// The reader's web view while the smoke run shows it.
	pub fn reader_view(&self) -> Option<gpui::NativeView> {
		#[cfg(target_os = "macos")]
		{
			self.web.as_ref().map(|web| web.view.clone())
		}
		#[cfg(not(target_os = "macos"))]
		{
			None
		}
	}
}

/// "Switch Light and Dark" is bound to ⇧⌘L by the registry: pressing it must flip the theme, and pressing it again
/// must flip it back.
fn check_keys(window: &mut Window, cx: &mut App) -> Result<String, String> {
	let key = crate::commands::find("view.toggle_appearance").and_then(|command| command.key).ok_or("no key")?;
	let keystroke = Keystroke::parse(key).map_err(|error| format!("{key} does not parse: {error:?}"))?;
	let before = theme(window, cx).appearance;
	if !window.dispatch_keystroke(keystroke.clone(), cx) {
		return Err(format!("{key} was not handled"));
	}
	let flipped = theme(window, cx).appearance;
	window.dispatch_keystroke(keystroke, cx);
	let back = theme(window, cx).appearance;
	if flipped != before && back == before {
		Ok(format!("{key} switched {before:?} to {flipped:?} and back"))
	} else {
		Err(format!("{key} left the theme {before:?} → {flipped:?} → {back:?}"))
	}
}

fn finish(shell: &mut Shell, cx: &mut Context<Shell>) {
	let Some(smoke) = shell.smoke.as_ref() else { return };
	let log: std::rc::Rc<TimingLog> = cx.global::<AppState>().log.clone();
	let mut failed = false;
	for (step, result) in &smoke.results {
		match result {
			Ok(detail) => println!("[kite] smoke {step}: ok ({detail})"),
			Err(detail) => {
				failed = true;
				println!("[kite] smoke {step}: FAILED ({detail})");
			}
		}
	}
	log.record_name("smoke", if failed { 0.0 } else { 1.0 }, &format!("steps={}", smoke.results.len()));
	std::process::exit(i32::from(failed));
}

#[cfg(target_os = "macos")]
mod web {
	use std::time::Instant;

	use futures::StreamExt as _;
	use futures::channel::mpsc;
	use gpui::{Context, NativeView, Task, Window};
	use kite_core::models::MessageDetail;
	use kite_core::thread_html;
	use kite_mac::webview::WebView;

	use super::{Shell, finish};
	use crate::shell::AppState;

	pub struct WebReader {
		pub view: NativeView,
		/// Owns the WKWebView the NativeView shows; declared after `view`, so it is dropped after it.
		_web: WebView,
		/// The navigation of the message document and when it was asked for.
		pending: Option<(usize, Instant)>,
		_finished: Task<()>,
	}

	fn sample() -> Vec<MessageDetail> {
		let message = |id: i64, text: &str, html: Option<&str>| MessageDetail {
			key: id,
			id: format!("m{id}"),
			thread_id: "<t1@example.com>".into(),
			mailbox_key: 1,
			from_name: "Ada Lovelace".into(),
			from_addr: "ada@example.net".into(),
			to_addr: "me@example.com".into(),
			subject: "The launch plan".into(),
			received_at: 1_765_000_000 + id * 3600,
			read: true,
			html: html.map(String::from),
			text: text.into(),
			body_fetched: true,
		};
		vec![
			message(1, "Shall we look at the plan on Tuesday?", None),
			message(
				2,
				"Here it is.",
				Some(
					"<p>Here it is. <img src=\"https://tracker.example/pixel.gif\" alt=\"\"> Remote images stay blocked.</p>",
				),
			),
		]
	}

	impl WebReader {
		pub fn new(window: &mut Window, cx: &mut Context<Shell>) -> Result<WebReader, String> {
			let (sender, mut finished) = mpsc::unbounded::<usize>();
			// SAFETY: called on the main thread, from a window callback.
			let web = unsafe {
				WebView::new(
					&thread_html::blank(),
					Box::new(move |navigation| {
						sender.unbounded_send(navigation).ok();
					}),
				)
			};
			// SAFETY: `web` is a live WKWebView in no other view hierarchy, and it outlives the NativeView (both are
			// fields of this reader, the view dropped first).
			let view = unsafe { NativeView::new(web.ns_view(), window, cx) }.map_err(|error| format!("{error:#}"))?;
			crate::commands::reserve_keys(&view);
			let task = cx.spawn(async move |this, cx| {
				while let Some(navigation) = finished.next().await {
					if this.update(cx, |shell, cx| finished_loading(shell, navigation, cx)).is_err() {
						break;
					}
				}
			});
			// SAFETY: main thread.
			let navigation = unsafe { web.load(&thread_html::document(&sample())) };
			Ok(WebReader { view, _web: web, pending: Some((navigation, Instant::now())), _finished: task })
		}
	}

	fn finished_loading(shell: &mut Shell, navigation: usize, cx: &mut Context<Shell>) {
		let Some(smoke) = shell.smoke.as_mut() else { return };
		let Some(reader) = smoke.web.as_mut() else { return };
		let Some((pending, asked)) = reader.pending else { return };
		if pending != navigation {
			return;
		}
		reader.pending = None;
		let ms = asked.elapsed().as_secs_f64() * 1000.0;
		cx.global::<AppState>().log.record_name("webview_first_load", ms, "kind=smoke");
		smoke.results.push(("webview", Ok(format!("document loaded in {ms:.1} ms"))));
		cx.notify();
		finish(shell, cx);
	}
}
