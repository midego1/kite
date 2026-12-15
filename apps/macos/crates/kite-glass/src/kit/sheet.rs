use gpui::{BoxShadow, Div, Styled as _, div, point, px};

use crate::{Depth, Theme};

/// A pane of glass at a depth (the web's `GlassSheet`): the depth's fill over the sky, its edge, the lit line just
/// inside the top and the soft shadow under it (`0 22px 44px -22px var(--shade)`). GPUI has no backdrop blur, so the
/// fill is the token's translucent colour over our own sky; the blurred sky under each sheet comes with the moving
/// sky (PLAN.md, section 3.2). The caller adds the content, an id and its accessibility role.
pub fn sheet(theme: &Theme, depth: Depth) -> Div {
	let style = theme.sheet(depth);
	let shade = if depth == Depth::Float { theme.palette.shade_float } else { theme.palette.shade };
	div()
		.relative()
		.overflow_hidden()
		.bg(style.fill)
		.border_1()
		.border_color(style.edge)
		.rounded(px(f32::from(style.radius_px)))
		.shadow(vec![
			BoxShadow {
				color: shade.into(),
				offset: point(px(0.0), px(22.0)),
				blur_radius: px(44.0),
				spread_radius: px(-22.0),
				inset: false,
			},
			BoxShadow {
				color: style.lit.into(),
				offset: point(px(0.0), px(1.0)),
				blur_radius: px(0.0),
				spread_radius: px(0.0),
				inset: true,
			},
		])
}
