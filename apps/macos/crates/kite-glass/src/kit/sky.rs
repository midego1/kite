use gpui::{Div, ParentElement as _, Styled as _, div, linear_color_stop, linear_gradient, relative};

use crate::Theme;

/// The still sky behind every sheet: `--sky-gradient` as six two-stop bands side by side, on `--sky-base`. Painted
/// once per frame that changes, never animated (PLAN.md, section 3.1: a still sky in v1). The web's 112° tilt is
/// left out: GPUI fills each band on its own box, so a tilted band would not meet the next at its edges.
pub fn sky(theme: &Theme) -> Div {
	let bands = theme.sky_bands();
	div().absolute().inset_0().flex().flex_row().bg(theme.palette.sky_base).children(bands.into_iter().map(
		|(from, to, start, end)| {
			div().h_full().w(relative(end - start)).bg(linear_gradient(
				90.0,
				linear_color_stop(from, 0.0),
				linear_color_stop(to, 1.0),
			))
		},
	))
}
