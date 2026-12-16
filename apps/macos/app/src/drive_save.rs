//! Save to Drive from the mail reader (PLAN.md 7.4 and 7.7, S1), as the web's dialog (`save-to-drive-dialog.tsx`):
//! a folder of the person's own, from the top of My Drive (Drive's "Move to…" picker, `drive_move.rs`), then the
//! server copies each attachment there (`kite_core::drive::save`). A flagged file's warning (the web's rules) is
//! accepted first. Linked folders stay in the browser (PLAN.md 7.5).
//!
//! The saves are rows of Drive's uploads (`drive_uploads.rs`): once a folder is chosen, the sheet shows them with the
//! same rows as Drive's list of uploads (waiting, saved, failed with the server's words, Try Again, Save Anyway), and
//! closing it leaves them going; the list in Drive (`⌥⌘L`) shows them too. Saving needs `drive:write` (the uploader
//! runs only then), so without it the reader offers none of this.
//!
//! A save the server refused as risky (it also reads inside archives) offers "Save Anyway…", which shows the server's
//! own reasons with the "I understand the risk" box, as the web's dialog does, before it is sent again
//! ([`confirm_risk`]).

use std::sync::atomic::{AtomicU64, Ordering};

use gpui::{
	App, AppContext as _, Context, Entity, EventEmitter, FocusHandle, Focusable, FontWeight, InteractiveElement as _,
	IntoElement, ParentElement as _, Render, Role, SharedString, StatefulInteractiveElement as _, Styled as _,
	Subscription, Window, div, prelude::FluentBuilder as _, px,
};
use kite_core::drive::save::{self, Risk, Saveable};
use kite_core::drive::upload::Status;
use kite_glass::Depth;
use kite_glass::kit::{self, ButtonKind};

use crate::drive_move::{MoveEvent, MovePicker, SheetKey, sheet_key};
use crate::drive_uploads::{self, DriveUploads};
use crate::shell::{SheetClosed, theme};

/// Whether this account can save attachments to Drive now: Drive is on for it and the sign-in may write there.
pub fn available(cx: &App) -> bool {
	crate::shell::module_available(cx, kite_core::drive::NAME) && drive_uploads::api(cx).is_some()
}

/// Opens the sheet over the window for these attachments (one, or all of a conversation's).
pub fn open(attachments: Vec<Saveable>, window: &mut Window, cx: &mut App) {
	if attachments.is_empty() {
		return;
	}
	let (Some(api), Some(shell)) = (drive_uploads::api(cx), crate::shell::active_shell(cx)) else { return };
	let sheet = cx.new(|cx| SaveSheet::new(api, attachments, window, cx));
	shell.update(cx, |shell, cx| shell.show_sheet(sheet, window, cx));
}

/// The sheet's heading.
pub fn heading(attachments: &[Saveable]) -> String {
	match attachments {
		[one] => format!("Save {} to Drive", one.name),
		many => format!("Save {} attachments to Drive", many.len()),
	}
}

/// What the warning says of the flagged attachments (the web's rules), or None when none is flagged.
pub fn warning(attachments: &[Saveable]) -> Option<String> {
	let flagged: Vec<String> = attachments
		.iter()
		.filter_map(|attachment| attachment.risk.map(|why| format!("{}: {why}", attachment.name)))
		.collect();
	if flagged.is_empty() {
		return None;
	}
	Some(format!(
		"Kite flags {} ({}). Save it only if you trust it and its sender.",
		if flagged.len() == 1 { "this file" } else { "these files" },
		flagged.join("; ")
	))
}

pub struct SaveSheet {
	attachments: Vec<Saveable>,
	/// While a folder is picked.
	picker: Option<Entity<MovePicker>>,
	/// Once saving: the batch of its rows and the folder's name.
	saving: Option<(String, String)>,
	problem: Option<String>,
	focus: FocusHandle,
	_subscriptions: Vec<Subscription>,
}

impl EventEmitter<SheetClosed> for SaveSheet {}

impl SaveSheet {
	fn new(
		api: kite_core::drive::api::DriveApi,
		attachments: Vec<Saveable>,
		window: &mut Window,
		cx: &mut Context<Self>,
	) -> SaveSheet {
		let picker = cx.new(|cx| MovePicker::for_saving(api, heading(&attachments), warning(&attachments), window, cx));
		let chosen = cx.subscribe_in(
			&picker,
			window,
			|sheet: &mut SaveSheet, picker, event: &MoveEvent, window, cx| match event.clone() {
				MoveEvent::Cancel => cx.emit(SheetClosed),
				MoveEvent::Chosen { parent, name } => {
					let accepted = picker.read(cx).accepted();
					sheet.save(parent, name, accepted, window, cx);
				}
			},
		);
		let redraw = cx.observe_global::<DriveUploads>(|_, cx| cx.notify());
		SaveSheet {
			attachments,
			picker: Some(picker),
			saving: None,
			problem: None,
			focus: cx.focus_handle(),
			_subscriptions: vec![chosen, redraw],
		}
	}

	/// The folder is chosen: the saves go into Drive's uploads, and the sheet shows how they go.
	fn save(
		&mut self,
		parent: Option<String>,
		into: String,
		accepted: bool,
		window: &mut Window,
		cx: &mut Context<Self>,
	) {
		static SAVES: AtomicU64 = AtomicU64::new(0);
		let now = crate::drive_view::now_ms();
		let batch = format!("save-{now}-{}", SAVES.fetch_add(1, Ordering::Relaxed));
		let rows = save::plan(&self.attachments, parent.as_deref(), accepted, &batch, now);
		self.picker = None;
		self.saving = Some((batch, into));
		window.focus(&self.focus, cx);
		let added = drive_uploads::add(rows, cx);
		cx.spawn(async move |this, cx| {
			if let Err(why) = added.await {
				this.update(cx, |sheet, cx| {
					sheet.problem = Some(why);
					cx.notify();
				})
				.ok();
			}
		})
		.detach();
		cx.notify();
	}
}

impl Focusable for SaveSheet {
	fn focus_handle(&self, cx: &App) -> FocusHandle {
		match &self.picker {
			Some(picker) => picker.read(cx).focus_handle(cx),
			None => self.focus.clone(),
		}
	}
}

impl Render for SaveSheet {
	fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
		if let Some(picker) = &self.picker {
			return div().child(picker.clone());
		}
		let theme = theme(window, cx);
		let p = &theme.palette;
		let (batch, into) = self.saving.clone().unwrap_or_default();
		let uploads = cx.try_global::<DriveUploads>();
		let offline = uploads.is_some_and(|uploads| uploads.snapshot.waiting_for_network);
		let rows: Vec<_> = uploads
			.map(|uploads| uploads.snapshot.transfers.iter().filter(|shown| shown.batch == batch).cloned().collect())
			.unwrap_or_default();
		let finished = !rows.is_empty() && rows.iter().all(|shown| shown.status.finished());
		let saved = rows.iter().filter(|shown| shown.status == Status::Done).count();
		let heading = SharedString::from(if finished && saved == rows.len() {
			format!("Saved to {into}")
		} else {
			format!("Saving to {into}")
		});
		let mut list = div()
			.id("drive-save-list")
			.role(Role::List)
			.aria_label("Files")
			.flex()
			.flex_col()
			.gap(px(2.))
			.max_h(px(280.));
		list = list.overflow_y_scroll();
		for shown in &rows {
			list = list.child(crate::drive_view::transfer_row(&theme, shown, shown.sent, offline));
		}
		div().track_focus(&self.focus).child(
			kit::sheet(&theme, Depth::Float)
				.id("drive-save")
				.role(Role::Dialog)
				.aria_label(heading.clone())
				.w(px(400.))
				.p(px(18.))
				.flex()
				.flex_col()
				.gap(px(10.))
				.text_color(p.ink)
				.child(div().text_size(px(15.)).font_weight(FontWeight::BOLD).truncate().child(heading))
				.child(list)
				.when_some(self.problem.clone(), |sheet, problem| {
					sheet.child(
						div()
							.id("drive-save-problem")
							.role(Role::Status)
							.aria_label(SharedString::from(problem.clone()))
							.text_size(px(12.))
							.text_color(p.warn)
							.child(SharedString::from(problem)),
					)
				})
				.when(!finished, |sheet| {
					sheet.child(
						div()
							.text_size(px(12.))
							.text_color(p.ink_2)
							.child("Saving goes on when this is closed. Drive's list of uploads shows it too."),
					)
				})
				.child(
					div().flex().justify_end().child(
						kit::glass_button(
							&theme,
							"drive-save-close",
							if finished { "Done" } else { "Close" },
							ButtonKind::Primary,
						)
						.on_click(cx.listener(|_, _, _, cx| cx.emit(SheetClosed))),
					),
				),
		)
	}
}

/// Save Anyway for a save the server refused as risky: a sheet with its reasons and the box to tick before it is sent
/// again with the warning accepted.
pub fn confirm_risk(id: i64, name: String, risk: Option<Risk>, window: &mut Window, cx: &mut App) {
	let Some(shell) = crate::shell::active_shell(cx) else { return };
	let sheet = cx.new(|cx| RiskSheet::new(id, name, risk.unwrap_or_default(), window, cx));
	shell.update(cx, |shell, cx| shell.show_sheet(sheet, window, cx));
}

/// What [`confirm_risk`] shows.
pub struct RiskSheet {
	id: i64,
	name: String,
	risk: Risk,
	accepted: bool,
	focus: FocusHandle,
}

impl EventEmitter<SheetClosed> for RiskSheet {}

impl RiskSheet {
	fn new(id: i64, name: String, risk: Risk, window: &mut Window, cx: &mut Context<Self>) -> RiskSheet {
		let focus = cx.focus_handle();
		window.focus(&focus, cx);
		RiskSheet { id, name, risk, accepted: false, focus }
	}

	fn toggle(&mut self, cx: &mut Context<Self>) {
		self.accepted = !self.accepted;
		cx.notify();
	}

	/// Sends it again with the warning accepted; only once the box is ticked.
	fn save(&mut self, cx: &mut Context<Self>) {
		if !self.accepted {
			return;
		}
		if let Some(uploader) = drive_uploads::uploader(cx) {
			uploader.save_anyway(self.id);
		}
		cx.emit(SheetClosed);
	}
}

impl Focusable for RiskSheet {
	fn focus_handle(&self, _: &App) -> FocusHandle {
		self.focus.clone()
	}
}

impl Render for RiskSheet {
	fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
		let theme = theme(window, cx);
		let p = &theme.palette;
		let heading = SharedString::from(format!("Save {} anyway?", self.name));
		let accepted = self.accepted;
		let mut warning = div()
			.id("drive-risk-warning")
			.role(Role::Alert)
			.aria_label(SharedString::from(format!(
				"{} {} {}",
				self.risk.heading(),
				self.risk.reasons.join(" "),
				save::RISK_ADVICE
			)))
			.flex()
			.flex_col()
			.gap(px(6.))
			.p(px(10.))
			.rounded(px(theme.metrics.r_ctl))
			.bg(p.chip)
			.text_size(px(12.))
			.child(div().text_color(p.warn).font_weight(FontWeight::BOLD).child(self.risk.heading()));
		for reason in &self.risk.reasons {
			warning = warning.child(div().text_color(p.ink).child(SharedString::from(format!("• {reason}"))));
		}
		warning = warning.child(div().text_color(p.ink_2).child(save::RISK_ADVICE)).child(
			div()
				.id("drive-risk-accept")
				.role(Role::CheckBox)
				.aria_label("I understand the risk")
				.aria_toggled(if accepted { gpui::Toggled::True } else { gpui::Toggled::False })
				.flex()
				.items_center()
				.gap(px(6.))
				.cursor_pointer()
				.child(
					div()
						.size(px(14.))
						.rounded(px(3.))
						.border_1()
						.border_color(if accepted { p.kite_a } else { p.edge })
						.when(accepted, |tick| tick.bg(p.kite_a)),
				)
				.child("I understand the risk")
				.on_click(cx.listener(|sheet, _, _, cx| sheet.toggle(cx))),
		);
		div()
			.track_focus(&self.focus)
			.on_key_down(cx.listener(|sheet, event: &gpui::KeyDownEvent, _, cx| {
				let modifiers = &event.keystroke.modifiers;
				if modifiers.control || modifiers.alt || modifiers.shift {
					return;
				}
				match sheet_key(&event.keystroke.key, modifiers.platform) {
					Some(SheetKey::Toggle) => sheet.toggle(cx),
					Some(SheetKey::Choose) => sheet.save(cx),
					Some(SheetKey::Cancel) => cx.emit(SheetClosed),
					_ => return,
				}
				cx.stop_propagation();
			}))
			.child(
				kit::sheet(&theme, Depth::Float)
					.id("drive-risk")
					.role(Role::Dialog)
					.aria_label(heading.clone())
					.w(px(380.))
					.p(px(18.))
					.flex()
					.flex_col()
					.gap(px(10.))
					.text_color(p.ink)
					.child(div().text_size(px(15.)).font_weight(FontWeight::BOLD).truncate().child(heading))
					.child(warning)
					.child(
						div()
							.text_size(px(11.))
							.text_color(p.ink_2)
							.child("Space ticks the box, Return saves, Escape cancels."),
					)
					.child(
						div()
							.flex()
							.justify_end()
							.gap(px(8.))
							.child(
								kit::glass_button(&theme, "drive-risk-cancel", "Cancel", ButtonKind::Plain)
									.on_click(cx.listener(|_, _, _, cx| cx.emit(SheetClosed))),
							)
							.child(
								kit::glass_button(&theme, "drive-risk-save", "Save Anyway", ButtonKind::Primary)
									.when(!accepted, |button| button.opacity(0.5))
									.on_click(cx.listener(|sheet, _, _, cx| sheet.save(cx))),
							),
					),
			)
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn attachment(name: &str) -> Saveable {
		Saveable {
			id: name.into(),
			message_key: 1,
			name: name.into(),
			content_type: "application/octet-stream".into(),
			size: 1,
			risk: kite_core::drive::risk::risk(name, "application/octet-stream"),
		}
	}

	#[test]
	fn the_sheet_says_what_is_saved_and_why_a_file_is_flagged() {
		assert_eq!(heading(&[attachment("Invoice.pdf")]), "Save Invoice.pdf to Drive");
		assert_eq!(heading(&[attachment("a.pdf"), attachment("b.pdf")]), "Save 2 attachments to Drive");
		assert_eq!(warning(&[attachment("Invoice.pdf")]), None);
		assert_eq!(
			warning(&[attachment("Invoice.pdf"), attachment("setup.exe")]).as_deref(),
			Some(
				"Kite flags this file (setup.exe: it can run a program). Save it only if you trust it and its sender."
			)
		);
		let two = warning(&[attachment("setup.exe"), attachment("photos.zip")]).unwrap();
		assert!(two.starts_with("Kite flags these files (setup.exe: "), "{two}");
	}
}
