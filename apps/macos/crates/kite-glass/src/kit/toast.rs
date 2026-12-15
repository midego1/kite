use gpui::{
	Div, ElementId, FontWeight, InteractiveElement as _, IntoElement, ParentElement as _, Role, SharedString, Stateful,
	StatefulInteractiveElement as _, Styled as _, div, prelude::FluentBuilder as _, px,
};

use crate::Theme;

/// A toast (the web's `kite-toast`): what was just done, at the bottom of its view, read as a status, with at most one
/// action (Undo, Send Again) the caller makes with [`toast_action`] and gives its click.
pub fn toast(
	theme: &Theme,
	id: impl Into<ElementId>,
	text: impl Into<SharedString>,
	action: Option<Stateful<Div>>,
) -> Div {
	let text: SharedString = text.into();
	let p = &theme.palette;
	div().absolute().bottom(px(16.0)).left_0().right_0().flex().justify_center().child(
		div()
			.id(id)
			.role(Role::Status)
			.aria_label(text.clone())
			.max_w(px(520.0))
			.px(px(14.0))
			.py(px(8.0))
			.rounded(px(theme.metrics.r_ctl))
			.bg(p.glass_toast)
			.text_color(p.on_dark)
			.text_size(px(13.0))
			.flex()
			.items_center()
			.gap(px(12.0))
			.occlude()
			.child(div().min_w_0().child(text))
			.when_some(action, |row, action| row.child(action.into_any_element())),
	)
}

/// The action of a [`toast`]: a word that is a button.
pub fn toast_action(theme: &Theme, id: impl Into<ElementId>, label: impl Into<SharedString>) -> Stateful<Div> {
	let label: SharedString = label.into();
	div()
		.id(id)
		.role(Role::Button)
		.aria_label(label.clone())
		.cursor_pointer()
		.font_weight(FontWeight::SEMIBOLD)
		.text_color(theme.palette.on_dark)
		.child(label)
}
