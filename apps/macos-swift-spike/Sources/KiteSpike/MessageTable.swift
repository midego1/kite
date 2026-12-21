import AppKit
import KiteSpikeCore
import SwiftUI

enum RowStyle {
	/// Two lines: read mark, sender, time; subject and preview, mailbox tag.
	case list
	/// Stacked, for a lane: sender and time, subject, two lines of preview.
	case lane

	var height: CGFloat { self == .list ? 60 : 92 }
}

/// The conversation list: an NSTableView (cell reuse, fixed row heights) inside SwiftUI.
struct MessageTable: NSViewRepresentable {
	let source: ConversationSource
	let style: RowStyle
	let laneIndex: Int?
	let model: AppModel

	func makeCoordinator() -> TableCoordinator {
		TableCoordinator(model: model, style: style, laneIndex: laneIndex)
	}

	func makeNSView(context: Context) -> NSScrollView {
		let table = KeyTableView()
		let column = NSTableColumn(identifier: NSUserInterfaceItemIdentifier("conversation"))
		column.resizingMask = .autoresizingMask
		column.width = 400
		table.addTableColumn(column)
		table.headerView = nil
		table.style = .plain
		table.rowHeight = style.height
		table.usesAutomaticRowHeights = false
		table.intercellSpacing = .zero
		table.gridStyleMask = []
		table.backgroundColor = .clear
		table.focusRingType = .none
		table.allowsEmptySelection = true
		table.allowsMultipleSelection = false
		table.selectionHighlightStyle = .regular
		table.columnAutoresizingStyle = .uniformColumnAutoresizingStyle

		let scroll = NSScrollView()
		scroll.documentView = table
		scroll.drawsBackground = false
		scroll.contentView.drawsBackground = false
		scroll.hasVerticalScroller = true
		scroll.hasHorizontalScroller = false
		scroll.autohidesScrollers = true
		scroll.scrollerStyle = .overlay

		context.coordinator.attach(table: table, scrollView: scroll, source: source)
		return scroll
	}

	func updateNSView(_ nsView: NSScrollView, context: Context) {
		context.coordinator.bind(source: source)
	}
}

/// The conversation table. When it joins a window that has no focus yet (the first launch, or a lane table after
/// Side by side), it takes the keyboard, so the keys are the list's and not the search field's. The keys themselves
/// are handled by the app's key monitor (`AppModel.handleKey`), which sees them before any view does.
final class KeyTableView: NSTableView {
	override func viewDidMoveToWindow() {
		super.viewDidMoveToWindow()
		guard let window else { return }
		let responder = window.firstResponder
		if responder == nil || responder === window {
			window.initialFirstResponder = self
			_ = window.makeFirstResponder(self)
		}
	}
}

@MainActor
final class TableCoordinator: NSObject, NSTableViewDataSource, NSTableViewDelegate {
	let model: AppModel
	let style: RowStyle
	let laneIndex: Int?
	weak var table: NSTableView?
	private(set) var source: ConversationSource?
	let meter = ScrollMeter()
	private static let cellIdentifier = NSUserInterfaceItemIdentifier("conversation-cell")
	private var suppressOpen = false

	init(model: AppModel, style: RowStyle, laneIndex: Int?) {
		self.model = model
		self.style = style
		self.laneIndex = laneIndex
	}

	func attach(table: NSTableView, scrollView: NSScrollView, source: ConversationSource) {
		self.table = table
		table.dataSource = self
		table.delegate = self
		meter.attach(scrollView: scrollView)
		if let laneIndex {
			model.laneTables[laneIndex] = self
		} else {
			model.listTable = self
		}
		bind(source: source)
	}

	func bind(source: ConversationSource) {
		guard self.source !== source else { return }
		self.source = source
		source.onReload = { [weak self] in self?.reload() }
		source.onRowsChanged = { [weak self] rows in
			self?.table?.reloadData(forRowIndexes: rows, columnIndexes: IndexSet(integer: 0))
		}
		source.onRefresh = { [weak self] old in self?.refresh(oldIds: old) }
		reload()
	}

	/// After a sync: the same conversation stays selected (without opening it again) and the row at the top of the
	/// view stays where it was, so new mail arriving above does not move what is being read.
	func refresh(oldIds: [Int64]) {
		guard let table, let source else { return }
		let selectedRow = table.selectedRow
		let selectedId = selectedRow >= 0 && selectedRow < oldIds.count ? oldIds[selectedRow] : nil
		let visible = table.rows(in: table.visibleRect)
		let anchorRow = visible.location
		let anchorId = anchorRow >= 0 && anchorRow < oldIds.count ? oldIds[anchorRow] : nil
		let offset = anchorId == nil ? 0 : table.visibleRect.minY - table.rect(ofRow: anchorRow).minY
		suppressOpen = true
		table.reloadData()
		if let selectedId, let index = source.index(of: selectedId) {
			table.selectRowIndexes(IndexSet(integer: index), byExtendingSelection: false)
		} else {
			table.deselectAll(nil)
		}
		suppressOpen = false
		if let anchorId, let index = source.index(of: anchorId), let clip = table.enclosingScrollView?.contentView {
			clip.scroll(to: NSPoint(x: clip.bounds.minX, y: table.rect(ofRow: index).minY + offset))
			table.enclosingScrollView?.reflectScrolledClipView(clip)
		}
	}

	/// Reloads and draws at once, so a search or a switch is measured up to drawn rows.
	func reload() {
		guard let table else { return }
		suppressOpen = true
		table.reloadData()
		// A new list has no selection, as in the GPUI spike: Enter then opens its first row.
		table.deselectAll(nil)
		suppressOpen = false
		table.scrollRowToVisible(0)
		table.layoutSubtreeIfNeeded()
		table.displayIfNeeded()
	}

	// MARK: Keys

	func moveSelection(by delta: Int) {
		guard let table, let source else { return }
		let current = table.selectedRow
		guard
			let next = KeyBindings.row(
				after: delta < 0 ? .previous : .next, from: current < 0 ? nil : current, count: source.count)
		else { return }
		table.selectRowIndexes(IndexSet(integer: next), byExtendingSelection: false)
		table.scrollRowToVisible(next)
		if table.window?.firstResponder !== table { _ = table.window?.makeFirstResponder(table) }
	}

	func openSelectedOrFirst() {
		guard let table else { return }
		if table.selectedRow < 0 { moveSelection(by: 1); return }
		openRow(table.selectedRow)
	}

	private func openRow(_ index: Int) {
		guard let source, let row = source.row(at: index) else { return }
		if let laneIndex { model.focusedLane = laneIndex }
		model.open(row, from: source)
	}

	// MARK: Data source and delegate

	func numberOfRows(in tableView: NSTableView) -> Int { source?.count ?? 0 }

	func tableView(_ tableView: NSTableView, viewFor tableColumn: NSTableColumn?, row: Int) -> NSView? {
		let cell =
			(tableView.makeView(withIdentifier: Self.cellIdentifier, owner: self) as? ConversationCellView)
			?? {
				let view = ConversationCellView()
				view.identifier = Self.cellIdentifier
				return view
			}()
		cell.style = style
		cell.conversation = source?.row(at: row)
		if let conversation = cell.conversation, let mailbox = model.mailbox(conversation.mailboxId) {
			cell.mailboxName = mailbox.name
			cell.swatch = Palette.swatch(mailbox.color)
		}
		cell.showsMailbox = style == .list
		cell.needsDisplay = true
		return cell
	}

	func tableView(_ tableView: NSTableView, rowViewForRow row: Int) -> NSTableRowView? {
		GlassRowView()
	}

	func tableViewSelectionDidChange(_ notification: Notification) {
		guard !suppressOpen, let table, table.selectedRow >= 0 else { return }
		// A reading pane: moving the selection (j, k, arrows, a click) opens the conversation.
		openRow(table.selectedRow)
	}
}

/// Draws the selected conversation as lifted white glass instead of the system accent colour.
final class GlassRowView: NSTableRowView {
	override func drawSelection(in dirtyRect: NSRect) {
		let rect = bounds.insetBy(dx: 6, dy: 2)
		NSColor.white.withAlphaComponent(0.94).setFill()
		NSBezierPath(roundedRect: rect, xRadius: 10, yRadius: 10).fill()
		NSColor.white.setStroke()
		let edge = NSBezierPath(roundedRect: rect.insetBy(dx: 0.5, dy: 0.5), xRadius: 10, yRadius: 10)
		edge.lineWidth = 1
		edge.stroke()
	}

	override func drawBackground(in dirtyRect: NSRect) {}

	override var isEmphasized: Bool {
		get { false }
		set {}
	}
}

/// One conversation row, drawn directly (no stack of text fields): cheap to reuse and to draw while scrolling.
final class ConversationCellView: NSView {
	var conversation: ConversationRow?
	var style: RowStyle = .list
	var mailboxName = ""
	var swatch: NSColor = .gray
	var showsMailbox = true

	override var isFlipped: Bool { true }
	override var isOpaque: Bool { false }

	override func draw(_ dirtyRect: NSRect) {
		guard let conversation else {
			drawSkeleton()
			return
		}
		AppModel.shared.rowsDrawn()
		let unread = conversation.unreadCount > 0
		let width = bounds.width
		let inset: CGFloat = 16
		let markSize: CGFloat = 14
		let textX = inset + markSize + 10

		ReadMark.draw(
			in: NSRect(x: inset, y: 13, width: markSize, height: markSize), unread: conversation.unreadCount,
			total: conversation.messageCount)

		let time = Formatters.time(conversation.latestAt)
		let timeAttributes = unread ? Typography.timeUnread : Typography.time
		let timeSize = (time as NSString).size(withAttributes: timeAttributes)
		(time as NSString).draw(
			at: NSPoint(x: width - inset - timeSize.width, y: 11), withAttributes: timeAttributes)

		var sender = conversation.sender
		if conversation.messageCount > 1 { sender += "  \(conversation.messageCount)" }
		draw(sender, attributes: unread ? Typography.senderUnread : Typography.sender,
			in: NSRect(x: textX, y: 9, width: width - textX - timeSize.width - inset - 8, height: 20))

		switch style {
		case .list:
			let tagWidth: CGFloat = showsMailbox ? 96 : 0
			let line = NSMutableAttributedString(
				string: conversation.subject, attributes: unread ? Typography.subjectUnread : Typography.subject)
			line.append(NSAttributedString(string: "  " + conversation.snippet, attributes: Typography.preview))
			line.draw(
				with: NSRect(x: textX, y: 31, width: width - textX - inset - tagWidth, height: 20),
				options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine])
			if showsMailbox {
				swatch.setFill()
				NSBezierPath(roundedRect: NSRect(x: width - inset - tagWidth + 10, y: 37, width: 8, height: 8), xRadius: 2, yRadius: 2)
					.fill()
				draw(mailboxName, attributes: Typography.tag,
					in: NSRect(x: width - inset - tagWidth + 22, y: 32, width: tagWidth - 22, height: 18))
			}
		case .lane:
			draw(conversation.subject, attributes: unread ? Typography.subjectUnread : Typography.subject,
				in: NSRect(x: textX, y: 30, width: width - textX - inset, height: 20))
			(conversation.snippet as NSString).draw(
				with: NSRect(x: textX, y: 50, width: width - textX - inset, height: 36),
				options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine], attributes: Typography.preview, context: nil)
		}
		if conversation.starred {
			Palette.star.setFill()
			NSBezierPath(ovalIn: NSRect(x: width - inset - 7, y: bounds.height - 16, width: 7, height: 7)).fill()
		}
	}

	private func draw(_ text: String, attributes: [NSAttributedString.Key: Any], in rect: NSRect) {
		(text as NSString).draw(
			with: rect, options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine], attributes: attributes, context: nil)
	}

	private func drawSkeleton() {
		Palette.skeleton.setFill()
		NSBezierPath(ovalIn: NSRect(x: 16, y: 13, width: 14, height: 14)).fill()
		NSBezierPath(roundedRect: NSRect(x: 40, y: 12, width: bounds.width * 0.35, height: 10), xRadius: 4, yRadius: 4).fill()
		NSBezierPath(roundedRect: NSRect(x: 40, y: 34, width: bounds.width * 0.6, height: 10), xRadius: 4, yRadius: 4).fill()
	}
}

/// The read mark: an empty ring when read, a full disc when unread, and a sector in eighths when partly read.
enum ReadMark {
	static func draw(in rect: NSRect, unread: Int, total: Int) {
		let ring = NSBezierPath(ovalIn: rect.insetBy(dx: 0.75, dy: 0.75))
		ring.lineWidth = 1.5
		if unread <= 0 {
			Palette.mark.setStroke()
			ring.stroke()
			return
		}
		Palette.indigo.setFill()
		Palette.indigo.setStroke()
		if unread >= total {
			NSBezierPath(ovalIn: rect).fill()
			return
		}
		ring.stroke()
		let eighths = max(1, min(7, Int((Double(unread) / Double(max(total, 1)) * 8).rounded())))
		let center = NSPoint(x: rect.midX, y: rect.midY)
		let sector = NSBezierPath()
		sector.move(to: center)
		// Flipped view: -90 degrees is the top; clockwise on screen.
		sector.appendArc(
			withCenter: center, radius: rect.width / 2, startAngle: -90, endAngle: -90 + CGFloat(eighths) * 45, clockwise: false)
		sector.close()
		sector.fill()
	}
}

enum Palette {
	static let ink = NSColor(srgbRed: 0.11, green: 0.13, blue: 0.28, alpha: 1)
	static let ink2 = NSColor(srgbRed: 0.24, green: 0.27, blue: 0.44, alpha: 1)
	static let indigo = NSColor(srgbRed: 0.20, green: 0.25, blue: 0.66, alpha: 1)
	static let mark = NSColor(srgbRed: 0.20, green: 0.22, blue: 0.40, alpha: 0.7)
	static let star = NSColor(srgbRed: 0.96, green: 0.74, blue: 0.25, alpha: 1)
	static let skeleton = NSColor(srgbRed: 0.11, green: 0.13, blue: 0.28, alpha: 0.14)
	static let swatches = [
		NSColor(srgbRed: 0.66, green: 0.45, blue: 0.16, alpha: 1),
		NSColor(srgbRed: 0.12, green: 0.54, blue: 0.56, alpha: 1),
		NSColor(srgbRed: 0.54, green: 0.25, blue: 0.77, alpha: 1),
	]

	static func swatch(_ index: Int) -> NSColor { swatches[abs(index) % swatches.count] }
	static func swatchColor(_ index: Int) -> Color { Color(nsColor: swatch(index)) }
}

enum Typography {
	static func paragraph() -> NSParagraphStyle {
		let style = NSMutableParagraphStyle()
		style.lineBreakMode = .byTruncatingTail
		return style
	}

	static let sender: [NSAttributedString.Key: Any] = [
		.font: NSFont.systemFont(ofSize: 13.5, weight: .regular), .foregroundColor: Palette.ink, .paragraphStyle: paragraph(),
	]
	static let senderUnread: [NSAttributedString.Key: Any] = [
		.font: NSFont.systemFont(ofSize: 13.5, weight: .bold), .foregroundColor: Palette.ink, .paragraphStyle: paragraph(),
	]
	static let subject: [NSAttributedString.Key: Any] = [
		.font: NSFont.systemFont(ofSize: 13, weight: .regular), .foregroundColor: Palette.ink, .paragraphStyle: paragraph(),
	]
	static let subjectUnread: [NSAttributedString.Key: Any] = [
		.font: NSFont.systemFont(ofSize: 13, weight: .bold), .foregroundColor: Palette.ink, .paragraphStyle: paragraph(),
	]
	static let preview: [NSAttributedString.Key: Any] = [
		.font: NSFont.systemFont(ofSize: 13, weight: .regular), .foregroundColor: Palette.ink2, .paragraphStyle: paragraph(),
	]
	static let time: [NSAttributedString.Key: Any] = [
		.font: NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .regular), .foregroundColor: Palette.ink2,
	]
	static let timeUnread: [NSAttributedString.Key: Any] = [
		.font: NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .medium), .foregroundColor: Palette.ink,
	]
	static let tag: [NSAttributedString.Key: Any] = [
		.font: NSFont.systemFont(ofSize: 11.5, weight: .medium), .foregroundColor: Palette.ink2, .paragraphStyle: paragraph(),
	]
}

enum Formatters {
	private static let sameDay: DateFormatter = {
		let formatter = DateFormatter()
		formatter.dateFormat = "HH:mm"
		return formatter
	}()
	private static let sameYear: DateFormatter = {
		let formatter = DateFormatter()
		formatter.setLocalizedDateFormatFromTemplate("d MMM")
		return formatter
	}()
	private static let older: DateFormatter = {
		let formatter = DateFormatter()
		formatter.setLocalizedDateFormatFromTemplate("d MMM yyyy")
		return formatter
	}()
	static let full: DateFormatter = {
		let formatter = DateFormatter()
		formatter.dateStyle = .medium
		formatter.timeStyle = .short
		return formatter
	}()

	static func time(_ unix: Int64) -> String {
		let date = Date(timeIntervalSince1970: TimeInterval(unix))
		let calendar = Calendar.current
		if calendar.isDateInToday(date) { return sameDay.string(from: date) }
		if calendar.isDate(date, equalTo: Date(), toGranularity: .year) { return sameYear.string(from: date) }
		return older.string(from: date)
	}
}
