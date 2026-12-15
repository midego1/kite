import AppKit
import KiteSpikeCore
import QuartzCore

/// Measures scrolling with a display link: frame rate, the longest frame and the share of late frames.
/// Live scrolls (trackpad, wheel, scroller) are measured between NSScrollView's live-scroll notifications; the bench
/// (key B) scrolls the list itself at a steady speed so runs on different machines and stacks compare.
@MainActor
final class ScrollMeter: NSObject {
	private weak var scrollView: NSScrollView?
	private var link: CADisplayLink?
	private var lastTimestamp: CFTimeInterval = 0
	private var intervals: [Double] = []
	private var kind = "live"
	private var benchStart: CFTimeInterval = 0
	private var benchSeconds: Double = 0
	private var benchSpeed: CGFloat = 0
	private var benchY: CGFloat = 0
	private var benchDone: (() -> Void)?

	func attach(scrollView: NSScrollView) {
		self.scrollView = scrollView
		NotificationCenter.default.addObserver(
			self, selector: #selector(liveScrollStarted(_:)), name: NSScrollView.willStartLiveScrollNotification,
			object: scrollView)
		NotificationCenter.default.addObserver(
			self, selector: #selector(liveScrollEnded(_:)), name: NSScrollView.didEndLiveScrollNotification, object: scrollView)
	}

	var isRunning: Bool { link != nil }

	@objc private func liveScrollStarted(_ notification: Notification) {
		guard link == nil else { return }
		start(kind: "live")
	}

	@objc private func liveScrollEnded(_ notification: Notification) {
		guard kind == "live" else { return }
		stop()
	}

	/// Scrolls from the top at 3,000 points a second (about 50 rows) for `seconds`, then reports.
	func runBench(seconds: Double, completion: (() -> Void)? = nil) {
		guard let scrollView, link == nil else { return }
		scrollView.contentView.scroll(to: .zero)
		scrollView.reflectScrolledClipView(scrollView.contentView)
		benchSeconds = seconds
		benchSpeed = 3000
		benchY = 0
		benchStart = 0
		benchDone = completion
		start(kind: "bench")
	}

	private func start(kind: String) {
		guard let scrollView else { return }
		self.kind = kind
		intervals.removeAll(keepingCapacity: true)
		lastTimestamp = 0
		let link = scrollView.displayLink(target: self, selector: #selector(tick(_:)))
		link.preferredFrameRateRange = CAFrameRateRange(minimum: 60, maximum: 120, preferred: 120)
		link.add(to: .main, forMode: .common)
		self.link = link
	}

	@objc private func tick(_ link: CADisplayLink) {
		let now = link.timestamp
		if lastTimestamp > 0 { intervals.append(now - lastTimestamp) }
		lastTimestamp = now
		guard kind == "bench", let scrollView else { return }
		if benchStart == 0 { benchStart = now }
		let elapsed = now - benchStart
		let documentHeight = scrollView.documentView?.bounds.height ?? 0
		let maxY = max(0, documentHeight - scrollView.contentView.bounds.height)
		if elapsed >= benchSeconds || benchY >= maxY {
			stop()
			return
		}
		benchY = min(maxY, CGFloat(elapsed) * benchSpeed)
		scrollView.contentView.scroll(to: NSPoint(x: 0, y: benchY))
		scrollView.reflectScrolledClipView(scrollView.contentView)
	}

	private func stop() {
		link?.invalidate()
		link = nil
		let done = benchDone
		benchDone = nil
		defer { done?() }
		guard intervals.count >= 10 else { return }
		let hz = Double(scrollView?.window?.screen?.maximumFramesPerSecond ?? NSScreen.main?.maximumFramesPerSecond ?? 60)
		let nominal = 1.0 / hz
		let total = intervals.reduce(0, +)
		let fps = Double(intervals.count) / total
		let worst = (intervals.max() ?? 0) * 1000
		let late = intervals.filter { $0 > nominal * 1.5 }.count
		let hitchPercent = Double(late) / Double(intervals.count) * 100
		let detail = "kind=\(kind);display_hz=\(Int(hz));frames=\(intervals.count)"
		TimingLog.shared.record(.scrollFPS, fps, detail: detail)
		TimingLog.shared.record(.scrollWorstFrame, worst, detail: detail)
		TimingLog.shared.record(.scrollHitchPercent, hitchPercent, detail: detail)
		let hud = AppModel.shared.hud
		hud.scrollFPS = fps
		hud.scrollWorstMs = worst
		hud.displayHz = hz
	}
}
