import Darwin
import Foundation

/// The launch measurement starts when the kernel created the process, not when our code first runs,
/// so dyld, Swift runtime start and SwiftUI's own setup all count.
enum LaunchClock {
	static let processStart: Date = {
		var info = kinfo_proc()
		var size = MemoryLayout<kinfo_proc>.stride
		var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
		let result = mib.withUnsafeMutableBufferPointer { buffer in
			sysctl(buffer.baseAddress, u_int(buffer.count), &info, &size, nil, 0)
		}
		guard result == 0 else { return Date() }
		let start = info.kp_proc.p_un.__p_starttime
		return Date(timeIntervalSince1970: TimeInterval(start.tv_sec) + TimeInterval(start.tv_usec) / 1_000_000)
	}()

	static func millisecondsSinceProcessStart() -> Double {
		Date().timeIntervalSince(processStart) * 1000
	}
}
