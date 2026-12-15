import Foundation

/// A key press reduced to what the bindings need, so the table below has no AppKit in it and is unit-tested.
/// `characters` is what the key types with the modifiers applied (Shift gives "J", "/" stays "/" on a layout where it
/// needs Shift); only Shift is let through to the letter keys, as in the GPUI spike.
public struct KeyChord: Equatable, Sendable {
	public var keyCode: UInt16
	public var characters: String
	public var command: Bool
	public var control: Bool
	public var option: Bool
	public var shift: Bool

	public init(
		keyCode: UInt16, characters: String, command: Bool = false, control: Bool = false, option: Bool = false,
		shift: Bool = false
	) {
		self.keyCode = keyCode
		self.characters = characters
		self.command = command
		self.control = control
		self.option = option
		self.shift = shift
	}
}

/// What a key does. The same set as the GPUI spike (`spike.rs`, `key_down`).
public enum KeyCommand: Equatable, Sendable {
	case next
	case previous
	case open
	case toggleLayout
	case scrollBench
	case toggleHUD
	case toggleSearchMode
	case focusSearch
	case laneLeft
	case laneRight
	/// Escape in the search field: back to the list.
	case leaveSearch
	/// Enter in the search field: back to the list, and open the selected conversation or the first result.
	case submitSearch
}

/// Hardware key codes (`NSEvent.keyCode`, ANSI and ISO layouts alike: these keys do not move).
public enum KeyCode {
	public static let `return`: UInt16 = 36
	public static let escape: UInt16 = 53
	public static let keypadEnter: UInt16 = 76
	public static let left: UInt16 = 123
	public static let right: UInt16 = 124
	public static let down: UInt16 = 125
	public static let up: UInt16 = 126
}

public enum KeyBindings {
	/// The command a key press runs, or nil when the key is not ours and goes on to the focused view.
	///
	/// - `searching`: the search field has the keyboard. Typing, arrows, Backspace and the ⌘ shortcuts are the field's
	///   own; only Escape and Enter are ours (the GPUI spike's search field takes Escape, Enter and Backspace and
	///   types the rest).
	/// - `lanes`: Side by side is showing, where Left and Right move between lanes.
	///
	/// Without the search field: ⌘ and Ctrl pass through (menu shortcuts, system keys), and so does Option, as in
	/// GPUI. Shift is allowed, so `Shift+J` is `j`.
	public static func command(for chord: KeyChord, searching: Bool, lanes: Bool) -> KeyCommand? {
		if searching {
			guard !chord.command, !chord.control, !chord.option else { return nil }
			switch chord.keyCode {
			case KeyCode.escape: return .leaveSearch
			case KeyCode.return, KeyCode.keypadEnter: return .submitSearch
			default: return nil
			}
		}
		guard !chord.command, !chord.control, !chord.option else { return nil }
		switch chord.keyCode {
		case KeyCode.down: return .next
		case KeyCode.up: return .previous
		case KeyCode.return, KeyCode.keypadEnter: return .open
		case KeyCode.left: return lanes ? .laneLeft : nil
		case KeyCode.right: return lanes ? .laneRight : nil
		default: break
		}
		switch chord.characters.lowercased() {
		case "j": return .next
		case "k": return .previous
		case "v": return .toggleLayout
		case "b": return .scrollBench
		case "h": return .toggleHUD
		case "f": return .toggleSearchMode
		case "/": return .focusSearch
		default: return nil
		}
	}

	/// The lane that Left or Right moves to, kept in range (GPUI: `saturating_sub` and `min`).
	public static func lane(after command: KeyCommand, from lane: Int, count: Int) -> Int {
		guard count > 0 else { return 0 }
		switch command {
		case .laneLeft: return max(0, min(count - 1, lane - 1))
		case .laneRight: return max(0, min(count - 1, lane + 1))
		default: return max(0, min(count - 1, lane))
		}
	}

	/// The row that Down and Up move to: from no selection, the first row (GPUI: `move_selection`), else one step,
	/// clamped to the list. Nil for an empty list.
	public static func row(after command: KeyCommand, from selected: Int?, count: Int) -> Int? {
		guard count > 0 else { return nil }
		guard let selected, selected >= 0 else { return 0 }
		switch command {
		case .next: return min(count - 1, selected + 1)
		case .previous: return max(0, selected - 1)
		default: return min(count - 1, selected)
		}
	}
}

/// Which search query runs, as in the GPUI spike: `shared` is the query both spikes have always run (FTS5 ordered by
/// bm25, then the newest conversations among the best 2,000); `fast` takes the newest 2,000 matches by rowid, leaves
/// out one-letter words and waits for a word of two letters.
public enum SearchMode: String, Sendable {
	case shared
	case fast

	public var toggled: SearchMode { self == .shared ? .fast : .shared }

	/// The suffix on the timing's kind: `auto-fast`, `live-fast`.
	public func kind(_ base: String) -> String { self == .fast ? "\(base)-fast" : base }
}
