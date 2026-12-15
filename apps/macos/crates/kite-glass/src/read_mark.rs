//! The read mark: a disc filled in eighths, the same rules as the web's `glass-row-utils.ts` (and its test cases),
//! so a conversation looks the same in both.

/// The share of the read mark that is filled, in eighths: nothing when read, all of it when everything is unread,
/// and otherwise from one to seven, so a partly read conversation never looks like either.
pub fn read_mark_share(unread: i64, total: i64) -> u8 {
	if unread <= 0 {
		return 0;
	}
	if unread >= total {
		return 8;
	}
	((unread as f64 / total as f64) * 8.0).round().clamp(1.0, 7.0) as u8
}

/// The read mark in words, for VoiceOver.
pub fn read_mark_label(unread: i64, total: i64) -> String {
	if unread <= 0 {
		"Read.".into()
	} else if unread >= total {
		"Unread.".into()
	} else {
		format!("{unread} of {total} unread.")
	}
}

/// Where the sector of one to seven eighths ends, clockwise from the top of a 16×16 box with a radius of 6 (the
/// web's `readMarkSector`): the point on the circle, and whether the arc is the large one.
pub fn read_mark_sector_end(eighths: u8) -> ((f32, f32), bool) {
	let angle = (f32::from(eighths) / 8.0) * std::f32::consts::TAU;
	((8.0 + 6.0 * angle.sin(), 8.0 - 6.0 * angle.cos()), eighths > 4)
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn shares_match_the_web() {
		assert_eq!(read_mark_share(0, 5), 0);
		assert_eq!(read_mark_share(5, 5), 8);
		assert_eq!(read_mark_share(6, 5), 8);
		assert_eq!(read_mark_share(1, 100), 1, "never empty while something is unread");
		assert_eq!(read_mark_share(99, 100), 7, "never full while something is read");
		assert_eq!(read_mark_share(1, 2), 4);
		assert_eq!(read_mark_share(1, 3), 3);
	}

	#[test]
	fn labels_and_sectors() {
		assert_eq!(read_mark_label(0, 3), "Read.");
		assert_eq!(read_mark_label(3, 3), "Unread.");
		assert_eq!(read_mark_label(1, 3), "1 of 3 unread.");
		let ((x, y), large) = read_mark_sector_end(2);
		assert!((x - 14.0).abs() < 0.001 && (y - 8.0).abs() < 0.001 && !large);
		assert!(read_mark_sector_end(5).1);
	}
}
