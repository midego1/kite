//! Whether the Mac is saving energy (PLAN.md, section 2.2): background sync work (backfill, bodies) pauses in Low
//! Power Mode and on a battery below 20 %. On macOS this reads `NSProcessInfo` and IOKit's power sources; elsewhere
//! nothing saves energy.

/// The Mac's power state.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct PowerState {
	pub low_power_mode: bool,
	/// Running on the battery (not plugged in).
	pub on_battery: bool,
	/// The internal battery's charge, when there is one.
	pub battery_percent: Option<u8>,
}

/// Below this charge, on the battery, background work waits.
pub const LOW_BATTERY_PERCENT: u8 = 20;

impl PowerState {
	/// Whether background work should wait.
	pub fn saves_energy(&self) -> bool {
		self.low_power_mode
			|| (self.on_battery && self.battery_percent.is_some_and(|percent| percent < LOW_BATTERY_PERCENT))
	}
}

#[cfg(target_os = "macos")]
pub fn read() -> PowerState {
	use std::ffi::c_void;

	use objc2::runtime::{AnyObject, Bool};
	use objc2::{class, msg_send, sel};

	#[link(name = "IOKit", kind = "framework")]
	unsafe extern "C" {
		fn IOPSCopyPowerSourcesInfo() -> *const c_void;
		fn IOPSCopyPowerSourcesList(blob: *const c_void) -> *const c_void;
		fn IOPSGetPowerSourceDescription(blob: *const c_void, source: *const c_void) -> *const c_void;
		fn IOPSGetProvidingPowerSourceType(blob: *const c_void) -> *const c_void;
	}
	#[link(name = "CoreFoundation", kind = "framework")]
	unsafe extern "C" {
		fn CFRelease(object: *const c_void);
	}

	let mut state = PowerState::default();
	// SAFETY: Foundation and IOKit getters, safe from any thread. The power source info is a CFTypeRef, the list a
	// CFArrayRef and the descriptions CFDictionaryRefs, toll-free bridged to their Foundation classes; the two copies
	// are released, the rest are borrowed from them.
	unsafe {
		let info: *mut AnyObject = msg_send![class!(NSProcessInfo), processInfo];
		let responds: Bool = msg_send![info, respondsToSelector: sel!(isLowPowerModeEnabled)];
		if responds.as_bool() {
			let low: Bool = msg_send![info, isLowPowerModeEnabled];
			state.low_power_mode = low.as_bool();
		}

		let blob = IOPSCopyPowerSourcesInfo();
		if blob.is_null() {
			return state;
		}
		let providing = IOPSGetProvidingPowerSourceType(blob) as *mut AnyObject;
		state.on_battery = crate::auth_session::rust_string(providing) == "Battery Power";
		let list = IOPSCopyPowerSourcesList(blob);
		if !list.is_null() {
			let array = list as *mut AnyObject;
			let count: usize = msg_send![array, count];
			for index in 0..count {
				let source: *const c_void = msg_send![array, objectAtIndex: index];
				let description = IOPSGetPowerSourceDescription(blob, source) as *mut AnyObject;
				if description.is_null() {
					continue;
				}
				let number = |key: &str| -> Option<i64> {
					let key = std::ffi::CString::new(key).ok()?;
					let key: *mut AnyObject = msg_send![class!(NSString), stringWithUTF8String: key.as_ptr()];
					let value: *mut AnyObject = msg_send![description, objectForKey: key];
					if value.is_null() {
						return None;
					}
					let number: i64 = msg_send![value, longLongValue];
					Some(number)
				};
				if let (Some(current), Some(max)) = (number("Current Capacity"), number("Max Capacity"))
					&& max > 0
				{
					state.battery_percent = Some((current * 100 / max).clamp(0, 100) as u8);
					break;
				}
			}
			CFRelease(list);
		}
		CFRelease(blob);
	}
	state
}

#[cfg(not(target_os = "macos"))]
pub fn read() -> PowerState {
	PowerState::default()
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn background_work_waits_in_low_power_and_on_a_low_battery() {
		assert!(!PowerState::default().saves_energy());
		assert!(PowerState { low_power_mode: true, ..PowerState::default() }.saves_energy());
		let battery =
			|percent| PowerState { on_battery: true, battery_percent: Some(percent), ..PowerState::default() };
		assert!(battery(19).saves_energy());
		assert!(!battery(20).saves_energy());
		let plugged = PowerState { on_battery: false, battery_percent: Some(5), ..PowerState::default() };
		assert!(!plugged.saves_energy(), "charging");
		let _ = read();
	}
}
