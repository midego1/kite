import AppKit
import KiteSpikeCore
import SwiftUI

@main
struct KiteSpikeApp: App {
	@NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate

	var body: some Scene {
		WindowGroup("Kite spike") {
			RootView(model: AppModel.shared)
				.frame(minWidth: 1100, minHeight: 680)
		}
		.defaultSize(width: 1440, height: 900)
		.windowStyle(.hiddenTitleBar)
	}
}

final class AppDelegate: NSObject, NSApplicationDelegate {
	private var keyMonitor: Any?

	func applicationWillFinishLaunching(_ notification: Notification) {
		// Also needed when the binary runs outside an .app bundle (swift run).
		NSApp.setActivationPolicy(.regular)
	}

	func applicationDidFinishLaunching(_ notification: Notification) {
		NSApp.activate()
		// WebKit is warmed up after the first rows are drawn (AppModel.afterLaunch), so it does not slow the launch.
		keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
			// The monitor runs on the main thread; the event never leaves it.
			nonisolated(unsafe) let key = event
			let handled = MainActor.assumeIsolated { AppModel.shared.handleKey(key) }
			return handled ? nil : event
		}
	}

	func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
}
