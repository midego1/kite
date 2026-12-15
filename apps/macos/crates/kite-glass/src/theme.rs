//! A theme: the palette for the system's appearance and its Reduce transparency setting, the shapes, and what the
//! design derives from them (a sheet's fill at each depth, a mailbox swatch). Pure, so it is tested on Linux.

use crate::color::Color;
use crate::tokens::{self, Metrics, Numbers, Palette};

/// Light or dark, following the system (PLAN.md, section 3.1).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum Appearance {
	#[default]
	Light,
	Dark,
}

/// How deep a sheet of glass lies, far to near (the web's `GlassSheet` depths).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Depth {
	/// The rail: smoked, dark in both themes.
	Far,
	/// The list.
	Middle,
	/// The reader while something is open.
	Near,
	/// The reader with nothing open.
	Clear,
	/// Menus, popovers and dialogs above everything.
	Float,
}

/// How one sheet is drawn.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SheetStyle {
	pub fill: Color,
	pub edge: Color,
	/// The 1px line just inside the top edge.
	pub lit: Color,
	pub radius_px: u16,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Theme {
	pub appearance: Appearance,
	pub reduced_transparency: bool,
	pub palette: Palette,
	pub numbers: Numbers,
	pub metrics: Metrics,
}

impl Theme {
	pub fn new(appearance: Appearance, reduced_transparency: bool) -> Theme {
		let palette = match (appearance, reduced_transparency) {
			(Appearance::Light, false) => tokens::LIGHT,
			(Appearance::Dark, false) => tokens::NIGHT,
			(Appearance::Light, true) => tokens::LIGHT_OPAQUE,
			(Appearance::Dark, true) => tokens::NIGHT_OPAQUE,
		};
		let numbers = match appearance {
			Appearance::Light => tokens::LIGHT_NUMBERS,
			Appearance::Dark => tokens::NIGHT_NUMBERS,
		};
		Theme { appearance, reduced_transparency, palette, numbers, metrics: tokens::METRICS }
	}

	/// A sheet at a depth: the `[data-glass-sheet]` rules of glass.css.
	pub fn sheet(&self, depth: Depth) -> SheetStyle {
		let p = &self.palette;
		let (fill, edge, lit, radius) = match depth {
			Depth::Far => (p.glass_rail, p.edge_dark, p.lit_rail, self.metrics.r_pane),
			Depth::Middle => (p.glass_list, p.edge, p.lit, self.metrics.r_pane),
			Depth::Near => (p.glass_reader, p.edge, p.lit, self.metrics.r_pane),
			Depth::Clear => (p.glass_clear, p.edge_clear, p.lit_clear, self.metrics.r_pane),
			Depth::Float => (p.glass_float, p.edge, p.lit_float, self.metrics.r_float),
		};
		SheetStyle { fill, edge, lit, radius_px: radius.round() as u16 }
	}

	/// A mailbox swatch on a sheet: the label colour taken towards black (light) or white (night) so it holds 3:1
	/// on the glass (`color-mix(in srgb, <label> var(--swatch-share), var(--swatch-toward))`).
	pub fn swatch(&self, label: Color) -> Color {
		label.mix(self.palette.swatch_toward, self.numbers.swatch_share)
	}

	/// A swatch on the smoked rail, where the rest of the mix is white.
	pub fn rail_swatch(&self, label: Color) -> Color {
		label.mix(self.palette.rail_swatch_toward, self.numbers.rail_swatch_share)
	}

	/// The sky's gradient stops, in order (`--sky-1` to `--sky-7`).
	pub fn sky_stops(&self) -> [Color; 7] {
		let p = &self.palette;
		[p.sky_1, p.sky_2, p.sky_3, p.sky_4, p.sky_5, p.sky_6, p.sky_7]
	}

	/// The sky as bands from start to end, each a two-stop gradient: `(from, to, start, end)` with the positions of
	/// `--sky-gradient` (0, 20, 40, 58, 73, 89 and 100 %). GPUI's gradients take two stops, so the sky is six of them
	/// side by side; they meet exactly at each stop's colour.
	pub fn sky_bands(&self) -> [(Color, Color, f32, f32); 6] {
		let stops = self.sky_stops();
		let at = tokens::SKY_STOP_POSITIONS;
		std::array::from_fn(|i| (stops[i], stops[i + 1], at[i], at[i + 1]))
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn themes() -> Vec<Theme> {
		let mut all = Vec::new();
		for appearance in [Appearance::Light, Appearance::Dark] {
			for reduced in [false, true] {
				all.push(Theme::new(appearance, reduced));
			}
		}
		all
	}

	/// The web's contrast rule on the Rust tokens (tests/glass-contrast.test.mjs, cut down): ink on the list and
	/// the reader holds 4.5:1 over the brightest and darkest sky stops, and a swatch 3:1.
	#[test]
	fn text_and_swatches_hold_their_contrast_on_the_glass() {
		for theme in themes() {
			let stops = theme.sky_stops();
			for depth in [Depth::Middle, Depth::Near] {
				for sky in [stops[0], stops[6], theme.palette.sky_base] {
					let paper = theme.sheet(depth).fill.over(sky);
					let ink = theme.palette.ink.contrast(paper);
					assert!(ink >= 4.5, "{:?} {depth:?} ink {ink:.2}", theme.appearance);
					for (name, label) in tokens::LABEL_COLORS {
						let swatch = theme.swatch(label).contrast(paper);
						assert!(swatch >= 3.0, "{:?} {depth:?} {name} {swatch:.2}", theme.appearance);
					}
				}
			}
		}
	}

	#[test]
	fn reduced_transparency_fills_are_near_opaque() {
		for appearance in [Appearance::Light, Appearance::Dark] {
			let theme = Theme::new(appearance, true);
			for depth in [Depth::Far, Depth::Middle, Depth::Near] {
				assert!(theme.sheet(depth).fill.a() >= 0.9, "{appearance:?} {depth:?}");
			}
			assert!(Theme::new(appearance, false).sheet(Depth::Middle).fill.a() < 0.9);
		}
	}

	#[test]
	fn sky_bands_cover_the_window_and_meet_at_the_stops() {
		let theme = Theme::new(Appearance::Light, false);
		let bands = theme.sky_bands();
		assert_eq!(bands[0].2, 0.0);
		assert_eq!(bands[5].3, 1.0);
		for pair in bands.windows(2) {
			assert_eq!(pair[0].1, pair[1].0, "a band ends in the colour the next starts with");
			assert_eq!(pair[0].3, pair[1].2, "and where it starts");
		}
		assert_eq!(bands[0].0, tokens::LIGHT.sky_1);
		assert_eq!(bands[5].1, tokens::LIGHT.sky_7);
	}

	#[test]
	fn sheets_follow_the_tokens() {
		let light = Theme::new(Appearance::Light, false);
		assert_eq!(light.sheet(Depth::Far).fill, tokens::LIGHT.glass_rail);
		assert_eq!(light.sheet(Depth::Clear).edge, tokens::LIGHT.edge_clear);
		assert_eq!(light.sheet(Depth::Middle).radius_px, 18);
		assert_eq!(light.sheet(Depth::Float).radius_px, 14);
	}
}
