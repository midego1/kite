//! Machine facts written once per run, so the report says what the numbers were measured on.

#[cfg(target_os = "macos")]
fn sysctl_string(name: &str) -> String {
	use std::ffi::CString;
	let Ok(name) = CString::new(name) else { return "unknown".into() };
	let mut size: libc::size_t = 0;
	// SAFETY: sysctlbyname with a null buffer only reports the size.
	if unsafe { libc::sysctlbyname(name.as_ptr(), std::ptr::null_mut(), &mut size, std::ptr::null_mut(), 0) } != 0
		|| size == 0
	{
		return "unknown".into();
	}
	let mut buffer = vec![0u8; size];
	// SAFETY: the buffer has the size sysctlbyname asked for.
	if unsafe { libc::sysctlbyname(name.as_ptr(), buffer.as_mut_ptr().cast(), &mut size, std::ptr::null_mut(), 0) } != 0
	{
		return "unknown".into();
	}
	let end = buffer.iter().position(|b| *b == 0).unwrap_or(buffer.len());
	String::from_utf8_lossy(&buffer[..end]).into_owned()
}

#[cfg(target_os = "macos")]
fn memory_gb() -> u64 {
	let mut value: u64 = 0;
	let mut size = std::mem::size_of::<u64>();
	// SAFETY: hw.memsize is a 64-bit integer.
	let ok = unsafe {
		libc::sysctlbyname(c"hw.memsize".as_ptr(), (&mut value as *mut u64).cast(), &mut size, std::ptr::null_mut(), 0)
	} == 0;
	if ok { value / 1_073_741_824 } else { 0 }
}

/// `model=...;cpu=...;memory_gb=...;macos=...` (the Swift spike's keys), plus `stack=gpui`.
#[cfg(target_os = "macos")]
pub fn summary() -> String {
	format!(
		"stack=gpui;model={};cpu={};memory_gb={};macos={}",
		sysctl_string("hw.model"),
		sysctl_string("machdep.cpu.brand_string"),
		memory_gb(),
		sysctl_string("kern.osproductversion")
	)
}

#[cfg(not(target_os = "macos"))]
pub fn summary() -> String {
	let cpu = std::fs::read_to_string("/proc/cpuinfo")
		.ok()
		.and_then(|info| {
			info.lines()
				.find(|l| l.starts_with("model name"))
				.and_then(|l| l.split_once(':'))
				.map(|(_, v)| v.trim().to_string())
		})
		.unwrap_or_else(|| "unknown".into());
	let memory_gb = std::fs::read_to_string("/proc/meminfo")
		.ok()
		.and_then(|info| {
			info.lines()
				.find(|l| l.starts_with("MemTotal"))
				.and_then(|l| l.split_whitespace().nth(1))
				.and_then(|kb| kb.parse::<u64>().ok())
		})
		.map(|kb| kb / 1_048_576)
		.unwrap_or(0);
	let kernel =
		std::fs::read_to_string("/proc/sys/kernel/osrelease").map(|s| s.trim().to_string()).unwrap_or_default();
	let cpus = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(0);
	format!("stack=gpui;cpu={cpu};cpus={cpus};memory_gb={memory_gb};os={}-{kernel}", std::env::consts::OS)
}
