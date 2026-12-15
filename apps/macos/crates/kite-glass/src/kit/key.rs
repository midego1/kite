use gpui::{Div, ParentElement as _, SharedString, Styled as _, div, px};

use crate::Theme;

/// A key cap (the web's `GlassKey`), for the keys a command is bound to.
pub fn key_cap(theme: &Theme, key: impl Into<SharedString>) -> Div {
	let p = &theme.palette;
	div()
		.min_w(px(20.0))
		.h(px(20.0))
		.px(px(5.0))
		.flex()
		.items_center()
		.justify_center()
		.rounded(px(theme.metrics.r_key))
		.bg(p.key_fill)
		.border_1()
		.border_color(p.hair)
		.text_size(px(12.0))
		.text_color(p.ink_2)
		.child(key.into())
}
