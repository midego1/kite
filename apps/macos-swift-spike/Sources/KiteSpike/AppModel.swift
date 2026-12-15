import AppKit
import KiteSpikeCore
import SwiftUI
import WebKit

enum LayoutMode: String {
	case list
	case lanes
}

/// The last value of each metric, for the on-screen HUD. Its own object so a new number redraws only the HUD.
@MainActor
final class HUDState: ObservableObject {
	@Published var launchMs: Double?
	@Published var openDataMs: Double?
	@Published var openRenderedMs: Double?
	@Published var searchMs: Double?
	@Published var switchMs: Double?
	@Published var scrollFPS: Double?
	@Published var scrollWorstMs: Double?
	@Published var displayHz: Double = 60
	@Published var visible = true
	@Published var searchMode: SearchMode = .shared
	@Published var note = ""
}

/// The open conversation, observed only by the reader pane.
@MainActor
final class ReaderState: ObservableObject {
	@Published var conversation: ConversationRow?
	@Published var messages: [MessageDetail] = []
	@Published var remoteImagesBlocked = false
	@Published var webViewReady = false
}

/// The search field's text, observed only by the field.
@MainActor
final class SearchState: ObservableObject {
	@Published var text = ""
}

/// Everything the window shows. The UI reads only the local store; nothing here touches the network.
@MainActor
final class AppModel: ObservableObject {
	static let shared = AppModel()

	@Published var loadError: String?
	@Published var mailboxes: [MailboxInfo] = []
	@Published var folder: Folder = .inbox
	@Published var mailboxFilter: Int64?
	@Published var layout: LayoutMode = .list
	@Published var counts = FolderCounts()
	@Published var laneSources: [ConversationSource] = []

	let hud = HUDState()
	let reader = ReaderState()
	let search = SearchState()
	let store: SpikeStore?
	let listSource: ConversationSource
	let launchKind: String
	let autoBench: Bool
	let autoQuit: Bool

	/// The tables on screen, so keys work wherever the focus is.
	weak var listTable: TableCoordinator?
	var laneTables: [Int: TableCoordinator] = [:]
	var focusedLane = 0
	var searchKind = "live"
	/// Key F switches it; KITE_SPIKE_SEARCH=fast starts with the faster query, as in the GPUI spike.
	private(set) var searchMode: SearchMode = .shared

	private var launchRecorded = false
	private var pendingProbe: (metric: Metric, span: Span, detail: String)?
	private(set) var renderPending = false

	init() {
		let environment = ProcessInfo.processInfo.environment
		launchKind = environment["KITE_SPIKE_LAUNCH_KIND"] ?? "manual"
		autoBench = environment["KITE_SPIKE_AUTOBENCH"] == "1"
		autoQuit = environment["KITE_SPIKE_AUTOQUIT"] == "1"
		if environment["KITE_SPIKE_SEARCH"] == "fast" { searchMode = .fast }

		let path = SpikePaths.database.path
		var opened: SpikeStore?
		var problem: String?
		if !FileManager.default.fileExists(atPath: path) {
			problem = "No database at \(path).\nSeed it first: swift run -c release kite-spike-seed"
		} else {
			do {
				opened = try SpikeStore(path: path)
			} catch {
				problem = "Could not open \(path): \(error)"
			}
		}
		store = opened
		listSource = ConversationSource(store: opened, mailboxId: nil)
		loadError = problem
		hud.searchMode = searchMode

		// The launch path: two indexed reads, then the first rows are drawn. No network, no counts, no WebKit yet.
		guard let store = opened else { return }
		do {
			mailboxes = try store.mailboxes()
			let ids = try store.conversationIDs(ListScope(folder: .inbox, mailboxId: nil))
			listSource.replace(ids: ids)
			listSource.preload(count: 60)
		} catch {
			loadError = "Could not read the database: \(error)"
		}
	}

	func mailbox(_ id: Int64) -> MailboxInfo? { mailboxes.first { $0.id == id } }

	// MARK: Measurement hooks

	/// Called by a row cell each time it draws real data. Completes the launch measurement and any pending probe.
	func rowsDrawn() {
		if !launchRecorded {
			launchRecorded = true
			let ms = LaunchClock.millisecondsSinceProcessStart()
			TimingLog.shared.record(.launchFirstRows, ms, detail: "kind=\(launchKind)")
			Task { @MainActor in
				self.hud.launchMs = ms
				self.afterLaunch()
			}
		}
		if let probe = pendingProbe {
			pendingProbe = nil
			let ms = probe.span.end()
			if ms < 3000 {
				TimingLog.shared.record(probe.metric, ms, detail: probe.detail)
				Task { @MainActor in self.hud.switchMs = ms }
			}
		}
	}

	func renderFinished(_ ms: Double) {
		renderPending = false
		hud.openRenderedMs = ms
	}

	private func afterLaunch() {
		let hz = Double(NSScreen.main?.maximumFramesPerSecond ?? 60)
		hud.displayHz = hz
		TimingLog.shared.record(name: "machine", 0, detail: MachineInfo.summary + ";display_hz=\(Int(hz))")
		reader.webViewReady = true
		focusList()
		_ = WebViewPool.shared
		if let store {
			Task.detached(priority: .utility) {
				let counts = (try? store.counts()) ?? FolderCounts()
				let messages = (try? store.messageCount()) ?? 0
				let conversations = counts.total.filter { $0.key.hasPrefix("all|") }.values.reduce(0, +)
				TimingLog.shared.record(name: "dataset", Double(messages), detail: "conversations=\(conversations)")
				await MainActor.run { self.counts = counts }
			}
		}
		if autoBench {
			Task { @MainActor in await AutoBench(model: self).run() }
		} else if autoQuit {
			Task { @MainActor in
				try? await Task.sleep(for: .milliseconds(1200))
				NSApp.terminate(nil)
			}
		}
	}

	// MARK: Navigation

	func scope(mailboxId: Int64?) -> ListScope { ListScope(folder: folder, mailboxId: mailboxId) }

	func setFolder(_ folder: Folder) {
		guard self.folder != folder else { return }
		pendingProbe = (.viewSwitch, Span.begin("view_switch"), "kind=folder;to=\(folder.rawValue)")
		self.folder = folder
		search.text = ""
		reloadLists()
	}

	func setMailboxFilter(_ mailboxId: Int64?) {
		pendingProbe = (.viewSwitch, Span.begin("view_switch"), "kind=mailbox")
		mailboxFilter = mailboxId
		if layout == .lanes && mailboxId != nil { layout = .list }
		search.text = ""
		reloadLists()
	}

	func setLayout(_ layout: LayoutMode) {
		guard self.layout != layout else { return }
		pendingProbe = (.viewSwitch, Span.begin("view_switch"), "kind=layout;to=\(layout.rawValue)")
		if layout == .lanes {
			mailboxFilter = nil
			laneSources = mailboxes.map { ConversationSource(store: store, mailboxId: $0.id) }
			laneTables = [:]
			focusedLane = 0
			reloadLanes()
		} else {
			laneSources = []
			laneTables = [:]
			reloadList()
		}
		self.layout = layout
	}

	func toggleLayout() { setLayout(layout == .list ? .lanes : .list) }

	private func reloadLists() {
		if layout == .list { reloadList() } else { reloadLanes() }
	}

	private func reloadList() {
		guard let store else { return }
		let ids = (try? store.conversationIDs(scope(mailboxId: mailboxFilter))) ?? []
		listSource.replace(ids: ids)
	}

	private func reloadLanes() {
		guard let store else { return }
		for source in laneSources {
			let ids = (try? store.conversationIDs(scope(mailboxId: source.mailboxId))) ?? []
			source.replace(ids: ids)
		}
	}

	// MARK: Search

	/// One keystroke: query FTS5, replace the visible lists and draw them, all measured as one interval.
	func runSearch(_ text: String) {
		guard let store else { return }
		let span = Span.begin("search_keystroke")
		let trimmed = text.trimmingCharacters(in: .whitespaces)
		var hits = 0
		if trimmed.isEmpty {
			reloadLists()
		} else if searchMode == .fast && SearchQuery.ftsExpressionFast(trimmed) == nil {
			// The faster query waits for a word of two letters; the list stays as it is and nothing is measured.
			return
		} else if layout == .list {
			let rows = (try? store.search(trimmed, mailboxId: mailboxFilter, mode: searchMode)) ?? []
			hits = rows.count
			listSource.replace(ids: rows.map(\.id), rows: rows)
		} else {
			for source in laneSources {
				let rows = (try? store.search(trimmed, mailboxId: source.mailboxId, mode: searchMode)) ?? []
				hits += rows.count
				source.replace(ids: rows.map(\.id), rows: rows)
			}
		}
		let ms = span.end()
		if !trimmed.isEmpty {
			TimingLog.shared.record(
				.searchKeystroke, ms,
				detail: "kind=\(searchMode.kind(searchKind));hits=\(hits);chars=\(trimmed.count);layout=\(layout.rawValue)")
			hud.searchMs = ms
		}
	}

	// MARK: Opening a conversation

	func open(_ conversation: ConversationRow, from source: ConversationSource) {
		guard let store else { return }
		let span = Span.begin("thread_open")
		guard let messages = try? store.thread(conversation.id), !messages.isEmpty else { return }
		let html = ThreadHTML.document(messages, mailbox: mailbox(conversation.mailboxId))
		let dataMs = span.elapsedMs
		TimingLog.shared.record(
			.threadOpenData, dataMs, detail: "messages=\(messages.count);html_kb=\(html.utf8.count / 1024)")
		hud.openDataMs = dataMs
		reader.conversation = conversation
		reader.messages = messages
		reader.remoteImagesBlocked = html.contains("src=\"http")
		renderPending = true
		WebViewPool.shared.load(html, span: span, detail: "messages=\(messages.count)")

		// Optimistic: the row shows read at once, the write follows in the background.
		if conversation.unreadCount > 0 {
			var updated = conversation
			updated.unreadCount = 0
			source.update(updated)
			let id = conversation.id
			Task.detached(priority: .utility) { try? store.markThreadRead(id) }
		}
	}

	// MARK: Keys (the same single keys as the web app, never while typing)

	var activeTable: TableCoordinator? {
		layout == .list ? listTable : laneTables[focusedLane]
	}

	/// Called by the key monitor for every key press in the app, before any view sees it. Returns true when the key
	/// was ours. The bindings are `KeyBindings` (KiteSpikeCore, unit-tested); this only finds out whether the search
	/// field has the keyboard and runs the command, which is the same work as the click that would do it.
	func handleKey(_ event: NSEvent) -> Bool {
		let responder = NSApp.keyWindow?.firstResponder
		let searching = responder is NSText
		// An input method is composing in the field: Escape and Enter belong to it.
		if searching, (responder as? NSTextView)?.hasMarkedText() == true { return false }
		let chord = KeyChord(event)
		guard let command = KeyBindings.command(for: chord, searching: searching, lanes: layout == .lanes) else {
			return false
		}
		perform(command)
		return true
	}

	func perform(_ command: KeyCommand) {
		switch command {
		case .next:
			activeTable?.moveSelection(by: 1)
		case .previous:
			activeTable?.moveSelection(by: -1)
		case .open:
			activeTable?.openSelectedOrFirst()
		case .toggleLayout:
			toggleLayout()
		case .scrollBench:
			activeTable?.meter.runBench(seconds: 5)
		case .toggleHUD:
			hud.visible.toggle()
		case .toggleSearchMode:
			searchMode = searchMode.toggled
			hud.searchMode = searchMode
		case .focusSearch:
			focusSearch()
		case .laneLeft, .laneRight:
			focusLane(KeyBindings.lane(after: command, from: focusedLane, count: laneSources.count))
		case .leaveSearch:
			focusList()
		case .submitSearch:
			focusList()
			activeTable?.openSelectedOrFirst()
		}
	}

	/// The list takes the keyboard (the search field gives it up).
	func focusList() {
		guard let table = activeTable?.table else { return }
		_ = (table.window ?? NSApp.keyWindow)?.makeFirstResponder(table)
	}

	/// `/` and ⌘F: the search field takes the keyboard. The text field is SwiftUI's, so it is found in the view tree
	/// (a walk of a few dozen views, skipping the tables and the reader, once per press).
	func focusSearch() {
		guard let window = NSApp.keyWindow, let root = window.contentView, let field = Self.searchField(in: root) else {
			return
		}
		_ = window.makeFirstResponder(field)
	}

	private static func searchField(in view: NSView) -> NSTextField? {
		if view is NSScrollView || view is WKWebView { return nil }
		if let field = view as? NSTextField, field.isEditable { return field }
		for subview in view.subviews {
			if let field = searchField(in: subview) { return field }
		}
		return nil
	}

	func focusLane(_ index: Int) {
		guard !laneSources.isEmpty else { return }
		focusedLane = max(0, min(laneSources.count - 1, index))
		if let table = laneTables[focusedLane] {
			_ = NSApp.keyWindow?.makeFirstResponder(table.table)
			if (table.table?.selectedRow ?? -1) < 0 { table.moveSelection(by: 1) }
		}
	}
}

extension KeyChord {
	init(_ event: NSEvent) {
		let flags = event.modifierFlags
		self.init(
			keyCode: event.keyCode, characters: event.characters ?? "", command: flags.contains(.command),
			control: flags.contains(.control), option: flags.contains(.option), shift: flags.contains(.shift))
	}
}
