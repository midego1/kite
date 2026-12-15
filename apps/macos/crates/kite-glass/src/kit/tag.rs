use gpui::{Div, ParentElement as _, SharedString, Styled as _, div, px};

use crate::{Color, Theme};

/// A mailbox swatch on a sheet: the label colour mixed towards the theme's ink so it holds 3:1 on the glass.
pub fn swatch(theme: &Theme, label: Color) -> Div {
	div().size(px(8.0)).flex_none().rounded(px(theme.metrics.r_swatch)).bg(theme.swatch(label))
}

/// A tag (the web's `GlassTag`): the swatch and a short name, in the secondary ink.
pub fn tag(theme: &Theme, label: Color, name: impl Into<SharedString>) -> Div {
	div()
		.flex()
		.items_center()
		.gap(px(6.0))
		.text_size(px(12.0))
		.text_color(theme.palette.ink_2)
		.child(swatch(theme, label))
		.child(name.into())
}
