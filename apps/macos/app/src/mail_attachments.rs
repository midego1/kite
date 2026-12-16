//! The reader's attachments (S1, PLAN.md 7.4): the files of the open conversation, newest message first, under its
//! subject, each with its size and, when the web's rules flag it, why. Their menu holds Save to Drive… (`drive_save.rs`),
//! and Save All to Drive… takes every one; the command "Save Attachments to Drive…" does the same from the keyboard
//! and the palette. Without Drive, or with a sign-in that may not write to it, none of that is offered.

use gpui::{
	App, Context, InteractiveElement as _, IntoElement, ParentElement as _, Role, SharedString,
	StatefulInteractiveElement as _, Styled as _, Window, div, prelude::FluentBuilder as _, px,
};
use kite_core::drive::save::{self, Saveable};
use kite_core::models::MessageDetail;
use kite_core::store::Store;
use kite_glass::Theme;
use kite_glass::kit::{self, ButtonKind};

use crate::mail::MailView;

/// The attachments the reader lists for these messages (oldest first, as the reader has them): the newest message's
/// first.
pub fn read(store: &Store, messages: &[MessageDetail]) -> Vec<Saveable> {
	let keys: Vec<i64> = messages.iter().rev().map(|message| message.key).collect();
	save::saveable(&store.conn, &keys).unwrap_or_else(|error| {
		eprintln!("[kite] reading the attachments: {error}");
		Vec::new()
	})
}

/// The open conversation's attachments, when it has any and they can be saved to Drive now (the command's check).
pub fn saveable(cx: &App) -> Option<Vec<Saveable>> {
	if !crate::drive_save::available(cx) {
		return None;
	}
	let mail = crate::mail::active(cx)?;
	let reader = mail.read(cx).reader.as_ref()?;
	(!reader.attachments.is_empty()).then(|| reader.attachments.clone())
}

/// "Save Attachments to Drive…": every attachment of the open conversation.
pub fn save_all(mail: &mut MailView, window: &mut Window, cx: &mut Context<MailView>) {
	let Some(reader) = mail.reader.as_ref() else { return };
	if crate::drive_save::available(cx) {
		crate::drive_save::open(reader.attachments.clone(), window, cx);
	}
}

/// The strip under the subject, or None without attachments.
pub fn strip(theme: &Theme, attachments: &[Saveable], cx: &mut Context<MailView>) -> Option<impl IntoElement> {
	if attachments.is_empty() {
		return None;
	}
	let p = &theme.palette;
	let can_save = crate::drive_save::available(cx);
	let count = attachments.len();
	let head = div()
		.flex()
		.items_center()
		.gap(px(8.))
		.text_size(px(12.))
		.text_color(p.ink_2)
		.child(div().flex_1().child(SharedString::from(match count {
			1 => "1 attachment".to_string(),
			count => format!("{count} attachments"),
		})))
		.when(can_save && count > 1, |head| {
			head.child(
				kit::glass_button(theme, "save-all-to-drive", "Save All to Drive…", ButtonKind::Plain)
					.on_click(cx.listener(|mail, _, window, cx| save_all(mail, window, cx))),
			)
		});
	let mut chips = div().flex().flex_wrap().gap(px(6.));
	for (index, attachment) in attachments.iter().enumerate() {
		let size = kite_core::drive::size_text(attachment.size);
		let label = match attachment.risk {
			Some(why) => format!("{}, {size}, flagged: {why}", attachment.name),
			None => format!("{}, {size}", attachment.name),
		};
		let one = attachment.clone();
		chips = chips.child(
			div()
				.id(("reader-attachment", index))
				.role(Role::Group)
				.aria_label(SharedString::from(label))
				.max_w(px(320.))
				.h(px(30.))
				.pl(px(10.))
				.pr(px(4.))
				.flex()
				.items_center()
				.gap(px(6.))
				.rounded(px(theme.metrics.r_ctl))
				.bg(p.chip)
				.text_size(px(12.))
				.child(div().min_w_0().truncate().text_color(p.ink).child(SharedString::from(attachment.name.clone())))
				.child(div().flex_none().text_color(p.ink_2).child(SharedString::from(size)))
				.when(attachment.risk.is_some(), |chip| {
					chip.child(div().flex_none().text_color(p.warn).child("Flagged"))
				})
				.when(can_save, |chip| {
					chip.child(
						kit::glass_button(theme, ("save-to-drive", index), "Save to Drive…", ButtonKind::Plain)
							.on_click(cx.listener(move |_, _, window, cx| {
								crate::drive_save::open(vec![one.clone()], window, cx);
							})),
					)
				}),
		);
	}
	Some(
		div()
			.id("reader-attachments")
			.role(Role::Region)
			.aria_label("Attachments")
			.px(px(20.))
			.pb(px(10.))
			.flex()
			.flex_col()
			.gap(px(6.))
			.child(head)
			.child(chips),
	)
}
