import Foundation
import os

/// The metrics the spike measures, with the budgets from docs/notes/macos-app-plan.md section 3.
public enum Metric: String, CaseIterable, Sendable {
	/// Process start to the first list rows drawn. `kind=cold` (after `sudo purge`) or `kind=warm`.
	case launchFirstRows = "launch_first_rows"
	/// Selection to the thread's rows and bodies read from SQLite and the HTML built.
	case threadOpenData = "thread_open_data"
	/// Selection to WebKit reporting the thread document loaded (`didFinish`).
	case threadOpenRendered = "thread_open_rendered"
	/// One keystroke: FTS5 query, list replaced and the visible rows drawn.
	case searchKeystroke = "search_keystroke"
	/// List or folder switch to the new rows drawn (V, a folder in the rail).
	case viewSwitch = "view_switch"
	/// Average frames per second during a scroll (bench or live), with the display's maximum in the detail.
	case scrollFPS = "scroll_fps"
	/// The longest frame during that scroll, in milliseconds.
	case scrollWorstFrame = "scroll_worst_frame_ms"
	/// Frames that took longer than 1.5 display intervals, as a percentage of the frames in the scroll.
	case scrollHitchPercent = "scroll_hitch_pct"

	/// Budget in milliseconds (lower is better), or nil when the budget depends on the display (fps).
	public var budgetMs: Double? {
		switch self {
		case .launchFirstRows: 400
		case .threadOpenData: 16
		case .threadOpenRendered: 50
		case .searchKeystroke: 30
		case .viewSwitch: 100
		case .scrollWorstFrame: 25
		case .scrollFPS, .scrollHitchPercent: nil
		}
	}
}

/// One line per measurement in `timings.csv`: `iso_time,run,metric,value,detail` (detail is `key=value;key=value`).
/// Also emits an os_signpost event per measurement so Instruments shows them on the Points of Interest track.
public final class TimingLog: @unchecked Sendable {
	public static let shared = TimingLog()

	public let runId: String
	public let signposter = OSSignposter(subsystem: "net.midego.kite.spike", category: .pointsOfInterest)
	private let lock = NSLock()
	private var handle: FileHandle?
	private let formatter: ISO8601DateFormatter

	init() {
		runId = String(UInt32(truncatingIfNeeded: UInt64(Date().timeIntervalSince1970 * 1000)), radix: 36)
		formatter = ISO8601DateFormatter()
		formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
	}

	private func openHandle() -> FileHandle? {
		if let handle { return handle }
		do {
			try SpikePaths.ensureDirectory()
			let url = SpikePaths.timings
			if !FileManager.default.fileExists(atPath: url.path) {
				try Data("time,run,metric,value,detail\n".utf8).write(to: url)
			}
			let opened = try FileHandle(forWritingTo: url)
			_ = try opened.seekToEnd()
			handle = opened
			return opened
		} catch {
			FileHandle.standardError.write(Data("timing log unavailable: \(error)\n".utf8))
			return nil
		}
	}

	/// Records one value. Safe from any thread.
	public func record(_ metric: Metric, _ value: Double, detail: String = "") {
		record(name: metric.rawValue, value, detail: detail)
	}

	public func record(name: String, _ value: Double, detail: String = "") {
		let line = "\(formatter.string(from: Date())),\(runId),\(name),\(String(format: "%.3f", value)),\(detail.replacingOccurrences(of: ",", with: " "))\n"
		lock.lock()
		defer { lock.unlock() }
		openHandle()?.write(Data(line.utf8))
		print("[kite-spike] \(name) = \(String(format: "%.2f", value)) \(detail)")
	}
}

/// A measured interval: monotonic clock plus an os_signpost interval of the same name.
public struct Span {
	public let name: StaticString
	public let startNanos: UInt64
	let state: OSSignpostIntervalState

	public static func begin(_ name: StaticString) -> Span {
		let signposter = TimingLog.shared.signposter
		let state = signposter.beginInterval(name, id: signposter.makeSignpostID())
		return Span(name: name, startNanos: DispatchTime.now().uptimeNanoseconds, state: state)
	}

	/// Milliseconds since `begin`, without ending the signpost.
	public var elapsedMs: Double { Double(DispatchTime.now().uptimeNanoseconds - startNanos) / 1_000_000 }

	/// Ends the signpost interval and returns the milliseconds since `begin`.
	@discardableResult
	public func end() -> Double {
		TimingLog.shared.signposter.endInterval(name, state)
		return elapsedMs
	}
}

/// Machine facts written once per run, so the report can say what the numbers were measured on.
public enum MachineInfo {
	public static func sysctlString(_ name: String) -> String {
		var size = 0
		guard sysctlbyname(name, nil, &size, nil, 0) == 0, size > 0 else { return "unknown" }
		var buffer = [CChar](repeating: 0, count: size)
		guard sysctlbyname(name, &buffer, &size, nil, 0) == 0 else { return "unknown" }
		return String(cString: buffer)
	}

	public static var summary: String {
		let version = ProcessInfo.processInfo.operatingSystemVersion
		let memory = ProcessInfo.processInfo.physicalMemory / 1_073_741_824
		return "model=\(sysctlString("hw.model"));cpu=\(sysctlString("machdep.cpu.brand_string"));memory_gb=\(memory);macos=\(version.majorVersion).\(version.minorVersion).\(version.patchVersion)"
	}
}
