import Foundation
import XCTest

@testable import KiteSpikeCore

/// A smoke test only: seed a small database, then read it the way the app does.
final class StoreSmokeTests: XCTestCase {
	func testSeedListThreadAndSearch() throws {
		let directory = FileManager.default.temporaryDirectory.appendingPathComponent("kite-spike-test-\(UUID().uuidString)")
		try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
		defer { try? FileManager.default.removeItem(at: directory) }

		let store = try SpikeStore(path: directory.appendingPathComponent("spike.sqlite").path)
		let report = try Generator().seed(store: store, messageCount: 600)
		XCTAssertEqual(report.messages, 600)
		XCTAssertEqual(try store.messageCount(), 600)
		XCTAssertEqual(try store.mailboxes().count, 3)

		let ids = try store.conversationIDs(ListScope(folder: .inbox, mailboxId: nil))
		XCTAssertFalse(ids.isEmpty)
		let rows = try store.conversations(ids: Array(ids.prefix(50)))
		XCTAssertEqual(rows.count, min(50, ids.count))
		let newest = try XCTUnwrap(rows[ids[0]])
		let second = try XCTUnwrap(rows[ids[1]])
		XCTAssertGreaterThanOrEqual(newest.latestAt, second.latestAt)

		let thread = try store.thread(newest.id)
		XCTAssertEqual(thread.count, newest.messageCount)
		XCTAssertTrue(thread.allSatisfy { !$0.text.isEmpty })

		let hits = try store.search("meet", mailboxId: nil)
		XCTAssertFalse(hits.isEmpty, "prefix search finds 'meeting'")
		XCTAssertTrue(try store.search("zzzzqqq", mailboxId: nil).isEmpty)

		let counts = try store.counts()
		XCTAssertEqual(counts.total[FolderCounts.key(mailboxId: nil, folder: .inbox)], ids.count)

		try store.markThreadRead(newest.id)
		XCTAssertEqual(try store.conversations(ids: [newest.id])[newest.id]?.unreadCount, 0)
	}

	func testSearchExpression() {
		XCTAssertEqual(SearchQuery.ftsExpression("Kite launch!"), "\"kite\"* \"launch\"*")
		XCTAssertNil(SearchQuery.ftsExpression("  -- "))
	}

	func testResultsTable() {
		let csv = """
			time,run,metric,value,detail
			t,r1,launch_first_rows,320.5,kind=cold
			t,r1,thread_open_rendered,42,messages=3
			t,r1,scroll_fps,119.2,kind=bench;display_hz=120;frames=600
			"""
		let table = ResultsTable.render(ResultsTable.parse(csv))
		XCTAssertTrue(table.contains("launch_first_rows (cold)"))
		XCTAssertTrue(table.contains("| pass |"))
	}
}
