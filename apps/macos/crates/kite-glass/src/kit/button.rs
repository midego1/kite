use gpui::{
	Div, ElementId, FontWeight, InteractiveElement as _, ParentElement as _, Role, SharedString, Stateful,
	StatefulInteractiveElement as _, Styled as _, div, linear_color_stop, linear_gradient, px,
};

use crate::Theme;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ButtonKind {
	/// A chip of glass: most buttons.
	Plain,
	/// The one primary action of a screen, on the kite gradient.
	Primary,
	/// On the smoked rail.
	Rail,
}

/// A button (the web's `GlassButton`): one control height, the control radius, a label that is also its
/// accessibility name. The caller adds `on_click`.
pub fn glass_button(
	theme: &Theme,
	id: impl Into<ElementId>,
	label: impl Into<SharedString>,
	kind: ButtonKind,
) -> Stateful<Div> {
	let label: SharedString = label.into();
	let p = &theme.palette;
	let base = div()
		.id(id)
		.role(Role::Button)
		.aria_label(label.clone())
		.h(px(theme.metrics.control))
		.px(px(14.0))
		.flex()
		.items_center()
		.justify_center()
		.rounded(px(theme.metrics.r_ctl))
		.text_size(px(super::TEXT_SIZE))
		.font_weight(FontWeight::MEDIUM)
		.cursor_pointer();
	let styled = match kind {
		ButtonKind::Plain => {
			let hover = p.chip_hover;
			base.bg(p.chip).border_1().border_color(p.edge).text_color(p.ink).hover(move |style| style.bg(hover))
		}
		ButtonKind::Primary => base
			.bg(linear_gradient(135.0, linear_color_stop(p.kite_a, 0.0), linear_color_stop(p.kite_b, 1.0)))
			.border_1()
			.border_color(p.edge_primary)
			.text_color(p.on_kite),
		ButtonKind::Rail => {
			let hover = p.rail_chosen;
			base.bg(p.rail_fill).border_1().border_color(p.rail_line).text_color(p.on_dark).hover(move |s| s.bg(hover))
		}
	};
	styled.child(label)
}
