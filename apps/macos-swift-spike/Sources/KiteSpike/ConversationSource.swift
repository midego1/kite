import Foundation
import KiteSpikeCore

/// The data behind one list or lane: every conversation id in order (cheap: integers) and the rows fetched by page.
/// A missing row is read synchronously by primary key (about a millisecond for a page of 100); the pages around it
/// are read ahead on a background reader so scrolling rarely waits.
@MainActor
final class ConversationSource {
	static let pageSize = 100

	/// The demo store or the account's; switched when the person signs in or out.
	var store: SpikeStore?
	let mailboxId: Int64?
	private(set) var ids: [Int64] = []
	private var cache: [Int64: ConversationRow] = [:]
	private var inFlight: Set<Int> = []
	private var generation = 0

	/// Set by the table showing this source: reload everything, or redraw some rows.
	var onReload: (() -> Void)?
	var onRowsChanged: ((IndexSet) -> Void)?
	/// A sync changed the list: the table keeps its selection and the row at its top (given the ids before).
	var onRefresh: (([Int64]) -> Void)?

	init(store: SpikeStore?, mailboxId: Int64?) {
		self.store = store
		self.mailboxId = mailboxId
	}

	var count: Int { ids.count }

	func replace(ids: [Int64], rows: [ConversationRow] = []) {
		self.ids = ids
		generation += 1
		inFlight = []
		cache = [:]
		cache.reserveCapacity(min(ids.count, 4096))
		for row in rows { cache[row.id] = row }
		onReload?()
	}

	/// New ids after a sync, without the jump of `replace`: the table keeps what is selected and what is in view.
	func refresh(ids: [Int64]) {
		let old = self.ids
		self.ids = ids
		generation += 1
		inFlight = []
		cache = [:]
		if let onRefresh { onRefresh(old) } else { onReload?() }
	}

	/// Reads the first rows synchronously, so the first frame has data.
	func preload(count: Int) {
		guard let store, !ids.isEmpty else { return }
		let wanted = Array(ids.prefix(count)).filter { cache[$0] == nil }
		if let rows = try? store.conversations(ids: wanted) { cache.merge(rows) { $1 } }
	}

	func row(at index: Int) -> ConversationRow? {
		guard index >= 0, index < ids.count else { return nil }
		let id = ids[index]
		if let row = cache[id] { return row }
		loadPage(Self.page(of: index))
		prefetch(around: index)
		return cache[id]
	}

	func index(of id: Int64) -> Int? { ids.firstIndex(of: id) }

	func update(_ row: ConversationRow) {
		cache[row.id] = row
		if let index = index(of: row.id) { onRowsChanged?(IndexSet(integer: index)) }
	}

	static func page(of index: Int) -> Int { index / pageSize }

	private func idsOfPage(_ page: Int) -> [Int64] {
		let start = page * Self.pageSize
		guard start >= 0, start < ids.count else { return [] }
		return Array(ids[start..<min(start + Self.pageSize, ids.count)])
	}

	private func loadPage(_ page: Int) {
		guard let store else { return }
		let wanted = idsOfPage(page).filter { cache[$0] == nil }
		guard !wanted.isEmpty else { return }
		if let rows = try? store.conversations(ids: wanted) { cache.merge(rows) { $1 } }
	}

	/// Reads the neighbouring pages in the background.
	func prefetch(around index: Int) {
		guard let store else { return }
		let page = Self.page(of: index)
		for neighbour in [page + 1, page + 2, page - 1] where neighbour >= 0 && !inFlight.contains(neighbour) {
			let wanted = idsOfPage(neighbour).filter { cache[$0] == nil }
			guard !wanted.isEmpty else { continue }
			inFlight.insert(neighbour)
			let generation = self.generation
			Task.detached(priority: .userInitiated) {
				let rows = (try? store.conversations(ids: wanted)) ?? [:]
				await MainActor.run {
					guard self.generation == generation else { return }
					self.inFlight.remove(neighbour)
					self.cache.merge(rows) { current, _ in current }
				}
			}
		}
	}
}
