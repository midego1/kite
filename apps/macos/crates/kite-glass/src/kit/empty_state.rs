use gpui::{
	Div, ElementId, FontWeight, InteractiveElement as _, ParentElement as _, Role, SharedString, Stateful,
	StatefulInteractiveElement as _, Styled as _, div, px,
};

use crate::Theme;

/// An empty state (the web's `GlassEmptyState`): a title and one sentence, centred in its sheet, read as a status.
pub fn empty_state(
	theme: &Theme,
	id: impl Into<ElementId>,
	title: impl Into<SharedString>,
	body: impl Into<SharedString>,
) -> Stateful<Div> {
	let (title, body): (SharedString, SharedString) = (title.into(), body.into());
	let p = &theme.palette;
	div()
		.id(id)
		.role(Role::Status)
		.aria_label(SharedString::from(format!("{title} {body}")))
		.size_full()
		.flex()
		.flex_col()
		.items_center()
		.justify_center()
		.gap(px(6.0))
		.px(px(24.0))
		.child(div().text_size(px(15.0)).font_weight(FontWeight::SEMIBOLD).text_color(p.ink).child(title))
		.child(div().max_w(px(320.0)).text_size(px(13.0)).text_color(p.ink_2).text_center().child(body))
}
