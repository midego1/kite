//! The scripted run behind `scripts/bench.sh` (KITE_SPIKE_AUTOBENCH=1), step for step the Swift spike's
//! `AutoBench`: opens 40 conversations one after another, types five searches a letter at a time, switches between
//! List and Side by side six times, runs the scroll bench in the list and in a lane, then quits. Every step is
//! recorded like a manual one (search as kind=auto).

use std::time::Duration;

use gpui::{AsyncWindowContext, Context, WeakEntity, Window};

use crate::instruments::LOG;
use crate::spike::{Layout, Spike};

const QUERIES: [&str; 5] = ["invoice", "kite launch", "meeting notes", "refund", "rotterdam shipment"];

pub fn start(window: &mut Window, cx: &mut Context<Spike>) {
	let task = cx.spawn_in(window, async move |this, cx| {
		let _ = run(this, cx).await;
	});
	task.detach();
}

async fn pause(cx: &mut AsyncWindowContext, milliseconds: u64) {
	cx.background_executor().timer(Duration::from_millis(milliseconds)).await;
}

async fn run(this: WeakEntity<Spike>, cx: &mut AsyncWindowContext) -> anyhow::Result<()> {
	pause(cx, 800).await;
	this.update(cx, |this, cx| this.set_layout(Layout::List, cx))?;
	pause(cx, 300).await;

	// Opening conversations, as holding j would.
	for _ in 0..40 {
		this.update_in(cx, |this, window, cx| this.move_selection(1, window, cx))?;
		let mut waited = 0;
		while waited < 1500 && this.read_with(cx, |this, _| this.inst.borrow().render_pending)? {
			pause(cx, 2).await;
			waited += 2;
		}
		pause(cx, 60).await;
	}

	// Searching, one keystroke at a time.
	this.update(cx, |this, _| this.search_kind = "auto")?;
	for query in QUERIES {
		let mut typed = String::new();
		for character in query.chars() {
			typed.push(character);
			let text = typed.clone();
			this.update(cx, |this, cx| this.set_search_text(text, cx))?;
			pause(cx, 90).await;
		}
		this.update(cx, |this, cx| this.set_search_text(String::new(), cx))?;
		pause(cx, 200).await;
	}
	this.update(cx, |this, _| this.search_kind = "live")?;

	// Switching views.
	for _ in 0..6 {
		this.update(cx, |this, cx| this.toggle_layout(cx))?;
		pause(cx, 700).await;
	}
	if this.read_with(cx, |this, _| this.layout != Layout::List)? {
		this.update(cx, |this, cx| this.set_layout(Layout::List, cx))?;
		pause(cx, 700).await;
	}

	// Scrolling the list, then the first lane.
	scroll_bench(&this, cx).await?;
	this.update(cx, |this, cx| this.set_layout(Layout::Lanes, cx))?;
	pause(cx, 800).await;
	scroll_bench(&this, cx).await?;
	this.update(cx, |this, cx| this.set_layout(Layout::List, cx))?;
	pause(cx, 500).await;

	let quit = this.read_with(cx, |this, _| this.options.autoquit || this.options.autobench)?;
	if quit {
		LOG.record_name("bench_done", 0.0, "ok=1");
		cx.update(|_, cx| cx.quit())?;
	}
	Ok(())
}

async fn scroll_bench(this: &WeakEntity<Spike>, cx: &mut AsyncWindowContext) -> anyhow::Result<()> {
	this.update_in(cx, |this, window, cx| this.start_scroll_bench(window, cx))?;
	let mut waited = 0;
	while waited < 8000 && this.read_with(cx, |this, _| this.meter.running)? {
		pause(cx, 50).await;
		waited += 50;
	}
	Ok(())
}
