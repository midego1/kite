import Foundation

/// Kite's Mailbox state string, ported from the Rust app's `sync/revision.rs`. A Kite without its mail change log
/// (or one whose change log is not migrated yet) answers every `Email/changes` with `cannotCalculateChanges`, and its
/// state is a JSON list with one entry per Kite mailbox the account can read: `[id, permission, localPart,
/// hostname, displayName, revision]`. Every message and folder write bumps its mailbox's revision, so comparing two
/// states says which mailboxes changed. Any other state is opaque: then every mailbox counts as changed.
public struct Revisions: Equatable, Sendable {
	struct Entry: Equatable, Sendable {
		/// Permission, address and display name: a change there changes the mailbox list.
		let shape: String
		let revision: Int64
	}

	let entries: [String: Entry]

	/// Nil when the state is not Kite's revision list (another server, or an opaque state of the change log).
	public static func parse(_ state: String) -> Revisions? {
		guard let list = JSONValue.parse(Data(state.utf8))?.arrayValue else { return nil }
		var entries: [String: Entry] = [:]
		for entry in list {
			guard let fields = entry.arrayValue, fields.count >= 2, let id = fields.first?.stringValue,
				let revision = fields.last?.intValue
			else { return nil }
			let shape = String(decoding: JSONValue.array(Array(fields[1..<(fields.count - 1)])).encoded(), as: UTF8.self)
			entries[id] = Entry(shape: shape, revision: revision)
		}
		return Revisions(entries: entries)
	}

	/// What changed between two states.
	public struct Change: Equatable, Sendable {
		/// The Kite mailboxes (JMAP ids of the top-level Mailboxes) whose mail changed, or that are new.
		public var changed: Set<String> = []
		/// A mailbox appeared, left, or changed its address, name or permission.
		public var mailboxes = false
		/// Both states were revision lists, so `changed` names exactly what moved; false means everything counts.
		public var precise = true

		public var isEmpty: Bool { changed.isEmpty && !mailboxes }
	}

	/// What changed from `old` to `new`; when either is not a revision list, every mailbox in `all` counts as changed.
	public static func compare(_ old: String, _ new: String, all: [String]) -> Change {
		if old == new { return Change() }
		guard let older = parse(old), let newer = parse(new) else {
			return Change(changed: Set(all), mailboxes: true, precise: false)
		}
		var change = Change()
		for (id, entry) in newer.entries {
			guard let previous = older.entries[id] else {
				change.mailboxes = true
				change.changed.insert(id)
				continue
			}
			if previous.shape != entry.shape { change.mailboxes = true }
			if previous.revision != entry.revision { change.changed.insert(id) }
		}
		if older.entries.keys.contains(where: { newer.entries[$0] == nil }) { change.mailboxes = true }
		return change
	}
}
