//! Colours as the tokens give them: gamma-encoded sRGB with alpha, packed as `0xRRGGBBAA` (the form GPUI's `rgba()`
//! takes), and the arithmetic the design rules need: a mailbox swatch's `color-mix`, compositing a sheet over the
//! sky, and WCAG contrast. The same formulas as tests/support/css-color.mjs, so the contrast rules can be checked on
//! the Rust tokens too (PLAN.md, section 3.2).

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Color(pub u32);

fn channel(value: f32) -> u32 {
	(value.clamp(0.0, 1.0) * 255.0).round() as u32
}

impl Color {
	pub const fn rgb(hex: u32) -> Color {
		Color((hex << 8) | 0xff)
	}

	pub fn from_channels(r: f32, g: f32, b: f32, a: f32) -> Color {
		Color((channel(r) << 24) | (channel(g) << 16) | (channel(b) << 8) | channel(a))
	}

	pub fn r(self) -> f32 {
		((self.0 >> 24) & 0xff) as f32 / 255.0
	}

	pub fn g(self) -> f32 {
		((self.0 >> 16) & 0xff) as f32 / 255.0
	}

	pub fn b(self) -> f32 {
		((self.0 >> 8) & 0xff) as f32 / 255.0
	}

	pub fn a(self) -> f32 {
		(self.0 & 0xff) as f32 / 255.0
	}

	pub fn with_alpha(self, alpha: f32) -> Color {
		Color((self.0 & 0xffff_ff00) | channel(alpha))
	}

	/// CSS `color-mix(in srgb, self share, other)`: `share` of this colour, the rest of `other`.
	pub fn mix(self, other: Color, share: f32) -> Color {
		let share = share.clamp(0.0, 1.0);
		let blend = |a: f32, b: f32| a * share + b * (1.0 - share);
		Color::from_channels(
			blend(self.r(), other.r()),
			blend(self.g(), other.g()),
			blend(self.b(), other.b()),
			blend(self.a(), other.a()),
		)
	}

	/// This colour laid over an opaque `bottom`, as a browser composites (in gamma-encoded sRGB).
	pub fn over(self, bottom: Color) -> Color {
		let a = self.a();
		let blend = |top: f32, under: f32| top * a + under * (1.0 - a);
		Color::from_channels(blend(self.r(), bottom.r()), blend(self.g(), bottom.g()), blend(self.b(), bottom.b()), 1.0)
	}

	/// Relative luminance (WCAG 2), of the colour as if it were opaque.
	pub fn luminance(self) -> f32 {
		let decode = |v: f32| if v <= 0.04045 { v / 12.92 } else { ((v + 0.055) / 1.055).powf(2.4) };
		0.2126 * decode(self.r()) + 0.7152 * decode(self.g()) + 0.0722 * decode(self.b())
	}

	/// WCAG contrast of `self` (opaque or translucent) on an opaque `paper`.
	pub fn contrast(self, paper: Color) -> f32 {
		let ink = self.over(paper).luminance();
		let paper = paper.luminance();
		let (lighter, darker) = if ink > paper { (ink, paper) } else { (paper, ink) };
		(lighter + 0.05) / (darker + 0.05)
	}
}

#[cfg(feature = "gpui")]
impl From<Color> for gpui::Rgba {
	fn from(color: Color) -> Self {
		gpui::rgba(color.0)
	}
}

#[cfg(feature = "gpui")]
impl From<Color> for gpui::Hsla {
	fn from(color: Color) -> Self {
		gpui::rgba(color.0).into()
	}
}

#[cfg(feature = "gpui")]
impl From<Color> for gpui::Fill {
	fn from(color: Color) -> Self {
		gpui::Hsla::from(color).into()
	}
}

#[cfg(test)]
mod tests {
	use super::Color;

	#[test]
	fn channels_round_trip() {
		let color = Color(0x3341a826);
		assert_eq!(Color::from_channels(color.r(), color.g(), color.b(), color.a()), color);
		assert_eq!(Color::rgb(0x112233), Color(0x112233ff));
		assert_eq!(Color(0x112233ff).with_alpha(0.5), Color(0x11223380));
	}

	#[test]
	fn mixes_like_css_color_mix() {
		// color-mix(in srgb, #ff0000 72%, #000) = rgb(184 0 0)
		assert_eq!(Color::rgb(0xff0000).mix(Color::rgb(0x000000), 0.72), Color::rgb(0xb80000));
	}

	#[test]
	fn contrast_matches_wcag() {
		let black = Color::rgb(0x000000);
		let white = Color::rgb(0xffffff);
		assert!((black.contrast(white) - 21.0).abs() < 0.01);
		assert!((white.contrast(white) - 1.0).abs() < 0.001);
		// Translucent white over black is a grey.
		assert_eq!(Color(0xffffff80).over(black), Color::rgb(0x808080));
	}
}
