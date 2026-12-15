//! SplitMix64, bit for bit the same as `SeededRandom` in the Swift spike, so the same seed gives the same mail.

pub struct SeededRandom {
	state: u64,
}

impl SeededRandom {
	pub fn new(seed: u64) -> Self {
		Self { state: seed }
	}

	pub fn next_u64(&mut self) -> u64 {
		self.state = self.state.wrapping_add(0x9E37_79B9_7F4A_7C15);
		let mut z = self.state;
		z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
		z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
		z ^ (z >> 31)
	}

	/// A number in `low..=high`, like Swift's `int(_ range: ClosedRange<Int>)`.
	pub fn int(&mut self, low: i64, high: i64) -> i64 {
		low + (self.next_u64() % ((high - low + 1) as u64)) as i64
	}

	pub fn chance(&mut self, probability: f64) -> bool {
		((self.next_u64() % 1_000_000) as f64) / 1_000_000.0 < probability
	}

	pub fn pick<T: Copy>(&mut self, items: &[T]) -> T {
		items[self.int(0, items.len() as i64 - 1) as usize]
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn splitmix_reference_values() {
		// SplitMix64 reference output for seed 0 (Vigna's splitmix64.c).
		let mut random = SeededRandom::new(0);
		assert_eq!(random.next_u64(), 0xE220_A839_7B1D_CDAF);
		assert_eq!(random.next_u64(), 0x6E78_9E6A_A1B9_65F4);
	}
}
