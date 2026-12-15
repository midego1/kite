import Foundation
import XCTest

@testable import KiteSpikeCore

/// The key map of the Swift spike is the GPUI spike's (`spike.rs`, `key_down`): these tests are its contract.
final class KeyBindingsTests: XCTestCase {
	private func chord(_ characters: String, code: UInt16 = 0, command: Bool = false, control: Bool = false,
		option: Bool = false, shift: Bool = false) -> KeyChord
	{
		KeyChord(keyCode: code, characters: characters, command: command, control: control, option: option, shift: shift)
	}

	private func command(_ chord: KeyChord, searching: Bool = false, lanes: Bool = false) -> KeyCommand? {
		KeyBindings.command(for: chord, searching: searching, lanes: lanes)
	}

	func testLetterKeysOfTheList() {
		XCTAssertEqual(command(chord("j")), .next)
		XCTAssertEqual(command(chord("k")), .previous)
		XCTAssertEqual(command(chord("v")), .toggleLayout)
		XCTAssertEqual(command(chord("b")), .scrollBench)
		XCTAssertEqual(command(chord("h")), .toggleHUD)
		XCTAssertEqual(command(chord("f")), .toggleSearchMode)
		XCTAssertEqual(command(chord("/")), .focusSearch)
		XCTAssertNil(command(chord("x")))
		XCTAssertNil(command(chord("")))
	}

	func testShiftAndCapsLockStillMakeTheLetterKey() {
		XCTAssertEqual(command(chord("J", shift: true)), .next)
		XCTAssertEqual(command(chord("V", shift: true)), .toggleLayout)
		XCTAssertEqual(command(chord("K")), .previous)
	}

	func testArrowsAndEnterWorkWhateverHasFocus() {
		XCTAssertEqual(command(chord("", code: KeyCode.down)), .next)
		XCTAssertEqual(command(chord("", code: KeyCode.up)), .previous)
		XCTAssertEqual(command(chord("\r", code: KeyCode.return)), .open)
		XCTAssertEqual(command(chord("\u{3}", code: KeyCode.keypadEnter)), .open)
		// Escape does nothing outside the search field.
		XCTAssertNil(command(chord("\u{1b}", code: KeyCode.escape)))
	}

	func testLeftAndRightMoveLanesOnlyInSideBySide() {
		XCTAssertNil(command(chord("", code: KeyCode.left)))
		XCTAssertNil(command(chord("", code: KeyCode.right)))
		XCTAssertEqual(command(chord("", code: KeyCode.left), lanes: true), .laneLeft)
		XCTAssertEqual(command(chord("", code: KeyCode.right), lanes: true), .laneRight)
	}

	func testCommandControlAndOptionPassThrough() {
		for key in ["j", "k", "v", "b", "h", "f", "/"] {
			XCTAssertNil(command(chord(key, command: true)), "⌘\(key) is the menu's")
			XCTAssertNil(command(chord(key, control: true)), "⌃\(key)")
			XCTAssertNil(command(chord(key, option: true)), "⌥\(key)")
		}
		XCTAssertNil(command(chord("", code: KeyCode.down, command: true)))
		XCTAssertNil(command(chord("", code: KeyCode.down, option: true)))
		XCTAssertNil(command(chord("\r", code: KeyCode.return, command: true)))
	}

	func testSearchFieldTakesEverythingButEscapeAndEnter() {
		for key in ["j", "k", "v", "b", "h", "f", "/", "x"] {
			XCTAssertNil(command(chord(key), searching: true), "\(key) is typed into the field")
		}
		XCTAssertNil(command(chord("", code: KeyCode.down), searching: true))
		XCTAssertNil(command(chord("", code: KeyCode.left), searching: true, lanes: true))
		XCTAssertEqual(command(chord("\u{1b}", code: KeyCode.escape), searching: true), .leaveSearch)
		XCTAssertEqual(command(chord("\r", code: KeyCode.return), searching: true), .submitSearch)
		XCTAssertEqual(command(chord("\u{3}", code: KeyCode.keypadEnter), searching: true), .submitSearch)
		// ⌘A, ⌘V and friends are the field's.
		XCTAssertNil(command(chord("a", command: true), searching: true))
		XCTAssertNil(command(chord("\u{1b}", code: KeyCode.escape, command: true), searching: true))
	}

	func testRowMovementStartsAtTheFirstRowAndClamps() {
		XCTAssertEqual(KeyBindings.row(after: .next, from: nil, count: 5), 0)
		XCTAssertEqual(KeyBindings.row(after: .previous, from: nil, count: 5), 0)
		XCTAssertEqual(KeyBindings.row(after: .next, from: 0, count: 5), 1)
		XCTAssertEqual(KeyBindings.row(after: .next, from: 4, count: 5), 4)
		XCTAssertEqual(KeyBindings.row(after: .previous, from: 0, count: 5), 0)
		XCTAssertEqual(KeyBindings.row(after: .previous, from: 3, count: 5), 2)
		XCTAssertNil(KeyBindings.row(after: .next, from: nil, count: 0))
		XCTAssertEqual(KeyBindings.row(after: .next, from: 7, count: 5), 4, "a stale selection is clamped")
	}

	func testLaneMovementClamps() {
		XCTAssertEqual(KeyBindings.lane(after: .laneLeft, from: 0, count: 3), 0)
		XCTAssertEqual(KeyBindings.lane(after: .laneRight, from: 0, count: 3), 1)
		XCTAssertEqual(KeyBindings.lane(after: .laneRight, from: 2, count: 3), 2)
		XCTAssertEqual(KeyBindings.lane(after: .laneLeft, from: 2, count: 3), 1)
		XCTAssertEqual(KeyBindings.lane(after: .laneRight, from: 0, count: 0), 0)
	}

	func testSearchModeToggleAndKind() {
		XCTAssertEqual(SearchMode.shared.toggled, .fast)
		XCTAssertEqual(SearchMode.fast.toggled, .shared)
		XCTAssertEqual(SearchMode.shared.kind("auto"), "auto")
		XCTAssertEqual(SearchMode.fast.kind("live"), "live-fast")
	}

	func testFastExpressionLeavesOutOneLetterWords() {
		XCTAssertEqual(SearchQuery.ftsExpressionFast("kite l"), "\"kite\"*")
		XCTAssertEqual(SearchQuery.ftsExpressionFast("kite launch"), "\"kite\"* \"launch\"*")
		XCTAssertNil(SearchQuery.ftsExpressionFast("i"))
		XCTAssertNil(SearchQuery.ftsExpressionFast(" -- "))
		XCTAssertEqual(SearchQuery.ftsExpressionFast("in"), "\"in\"*")
	}

	func testFastSearchOnAStore() throws {
		let directory = FileManager.default.temporaryDirectory.appendingPathComponent("kite-spike-keys-\(UUID().uuidString)")
		try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
		defer { try? FileManager.default.removeItem(at: directory) }
		let store = try SpikeStore(path: directory.appendingPathComponent("spike.sqlite").path)
		_ = try Generator().seed(store: store, messageCount: 600)

		XCTAssertTrue(try store.search("m", mailboxId: nil, mode: .fast).isEmpty, "waits for a second letter")
		XCTAssertFalse(try store.search("m", mailboxId: nil, mode: .shared).isEmpty)
		let fast = try store.search("meet", mailboxId: nil, mode: .fast)
		XCTAssertFalse(fast.isEmpty)
		XCTAssertEqual(fast.map(\.latestAt), fast.map(\.latestAt).sorted(by: >), "newest first")
		XCTAssertTrue(try store.search("zzzzqqq", mailboxId: nil, mode: .fast).isEmpty)
	}
}
