//! The glass design's tokens (src/app/glass.css), as plain colours. GPUI has no in-window backdrop blur, so the
//! sheets are translucent fills over a painted sky: the depth reads, the frosting does not.

use gpui::{Rgba, rgb, rgba};

pub const SKY_TOP: u32 = 0x141c52;
pub const SKY_MID: u32 = 0x4a6ade;
pub const SKY_LOW: u32 = 0x8690f4;
pub const SKY_WARM: u32 = 0xffc8a2;

/// `--glass-rail`: smoked, far.
pub fn rail() -> Rgba {
	rgba(0x1c2156b3)
}
/// `--glass-list`: frosted, middle (white at 0.72; a touch more here since nothing blurs behind it).
pub fn list() -> Rgba {
	rgba(0xffffffcc)
}
/// `--glass-reader`: bright, near.
pub fn reader() -> Rgba {
	rgba(0xfbfbfee6)
}
/// `--glass-clear`: the reader with nothing open.
pub fn clear() -> Rgba {
	rgba(0xffffff1a)
}
pub fn edge() -> Rgba {
	rgba(0xffffff9e)
}
pub fn edge_dark() -> Rgba {
	rgba(0xffffff2e)
}
pub fn ink() -> Rgba {
	rgb(0x1c2147)
}
pub fn ink2() -> Rgba {
	rgb(0x3d4470)
}
pub fn ink3() -> Rgba {
	rgb(0x6b6f85)
}
pub fn on_dark() -> Rgba {
	rgb(0xf2f4ff)
}
pub fn on_dark2() -> Rgba {
	rgb(0xccd3f2)
}
pub fn accent() -> Rgba {
	rgb(0x3341a8)
}
pub fn selection() -> Rgba {
	rgba(0x3341a826)
}
pub fn hud() -> Rgba {
	rgba(0x141c52d9)
}
pub fn good() -> Rgba {
	rgb(0x7ee2a8)
}
pub fn over() -> Rgba {
	rgb(0xffb46b)
}

/// The three mailbox swatches: sepia, teal, violet.
pub fn swatch(color: i64) -> Rgba {
	match color {
		0 => rgb(0xb07a4a),
		1 => rgb(0x2f9c95),
		_ => rgb(0x7b5cd6),
	}
}
