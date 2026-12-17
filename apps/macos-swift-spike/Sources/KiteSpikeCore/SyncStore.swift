import Foundation
import GRDB

/// Where mail of one JMAP Mailbox (`<mailbox>~inbox`, ...) is kept locally.
public struct SyncTarget: Sendable, Equatable {
	public let mailboxId: Int64
	public let folder: Folder
}

/// One list the sync fills: a folder of a Kite mailbox.
public struct SyncList: Sendable, Equatable {
	public let jmapId: String
	public let mailboxId: Int64
	public let folder: Folder
	public let total: Int64
	/// How many of the newest the offline window has read so far.
	public let fetched: Int64
	public let complete: Bool
}

/// Writing what the server said into an account's store (the Rust app's `sync/apply.rs`, cut down to what this
/// step shows): the Kite mailboxes and their folders, message summaries and bodies, deletions, and the conversation
/// rows the list reads, one row per thread and folder. Only the sync engine writes, each batch in one transaction.
extension SpikeStore {
	/// A conversation row's id: its thread's key and its folder, so a row keeps its id across syncs.
	public static func conversationId(thread: Int64, folder: Folder) -> Int64 {
		thread * 8 + Int64(Folder.allCases.firstIndex(of: folder) ?? 7)
	}

	// MARK: Sync values

	public func syncValue(_ name: String) throws -> String? {
		try pool.read { db in try String.fetchOne(db, sql: "SELECT value FROM sync_value WHERE name = ?", arguments: [name]) }
	}

	public func setSyncValue(_ name: String, _ value: String?) throws {
		try pool.write { db in
			if let value {
				try db.execute(
					sql: "INSERT INTO sync_value (name, value) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value",
					arguments: [name, value])
			} else {
				try db.execute(sql: "DELETE FROM sync_value WHERE name = ?", arguments: [name])
			}
		}
	}

	/// Removes every sync value whose name starts with `prefix` (a round of checks' cursors).
	public func clearSyncValues(prefix: String) throws {
		try pool.write { db in
			try db.execute(
				sql: "DELETE FROM sync_value WHERE substr(name, 1, length(?)) = ?", arguments: [prefix, prefix])
		}
	}

	// MARK: Mailboxes

	/// The JMAP id of each Kite mailbox held, by its local id.
	public func mailboxJmapIds() throws -> [Int64: String] {
		try pool.read { db in
			var ids: [Int64: String] = [:]
			for row in try Row.fetchAll(db, sql: "SELECT id, jmap_id FROM mailbox WHERE jmap_id IS NOT NULL") {
				ids[row[0]] = row[1]
			}
			return ids
		}
	}

	/// Replaces the Kite mailboxes and their folders with the server's (`Mailbox/get` of everything). A mailbox the
	/// account lost takes its mail with it.
	public func applyMailboxes(_ mailboxes: [JMAPMailbox]) throws {
		try pool.write { db in
			let tops = mailboxes.filter { $0.parentId == nil }
			var keys: [String: Int64] = [:]
			for (position, mailbox) in tops.enumerated() {
				let parts = JMAPMailbox.nameParts(mailbox.name)
				let existing = try Int64.fetchOne(db, sql: "SELECT id FROM mailbox WHERE jmap_id = ?", arguments: [mailbox.id])
				if let existing {
					try db.execute(
						sql: "UPDATE mailbox SET address = ?, name = ?, color = ?, position = ? WHERE id = ?",
						arguments: [parts.address, parts.name, position % 3, position, existing])
					keys[mailbox.id] = existing
				} else {
					try db.execute(
						sql: "INSERT INTO mailbox (jmap_id, address, name, color, position) VALUES (?, ?, ?, ?, ?)",
						arguments: [mailbox.id, parts.address, parts.name, position % 3, position])
					keys[mailbox.id] = db.lastInsertedRowID
				}
			}
			let kept = Set(keys.values)
			for gone in try Int64.fetchAll(db, sql: "SELECT id FROM mailbox") where !kept.contains(gone) {
				try Self.deleteMailbox(db, gone)
			}

			var lists: Set<String> = []
			for mailbox in mailboxes {
				guard let parent = mailbox.parentId, let mailboxId = keys[parent], let folder = mailbox.folder else { continue }
				lists.insert(mailbox.id)
				try db.execute(
					sql: """
						INSERT INTO folder_list (jmap_id, mailbox_id, folder, position, total, unread) VALUES (?, ?, ?, ?, ?, ?)
						ON CONFLICT (jmap_id) DO UPDATE SET mailbox_id = excluded.mailbox_id, folder = excluded.folder,
						  position = excluded.position, total = excluded.total, unread = excluded.unread
						""",
					arguments: [
						mailbox.id, mailboxId, folder.rawValue, mailbox.sortOrder, mailbox.totalEmails, mailbox.unreadEmails,
					])
			}
			for gone in try String.fetchAll(db, sql: "SELECT jmap_id FROM folder_list") where !lists.contains(gone) {
				try db.execute(sql: "DELETE FROM folder_list WHERE jmap_id = ?", arguments: [gone])
			}
		}
	}

	private static func deleteMailbox(_ db: Database, _ id: Int64) throws {
		let messages = try Int64.fetchAll(db, sql: "SELECT id FROM message WHERE mailbox_id = ?", arguments: [id])
		for message in messages {
			try db.execute(sql: "DELETE FROM message_fts WHERE rowid = ?", arguments: [message])
			try db.execute(sql: "DELETE FROM body WHERE message_id = ?", arguments: [message])
		}
		try db.execute(sql: "DELETE FROM message WHERE mailbox_id = ?", arguments: [id])
		try db.execute(sql: "DELETE FROM conversation WHERE mailbox_id = ?", arguments: [id])
		try db.execute(sql: "DELETE FROM thread_key WHERE mailbox_id = ?", arguments: [id])
		try db.execute(sql: "DELETE FROM folder_list WHERE mailbox_id = ?", arguments: [id])
		try db.execute(sql: "DELETE FROM mailbox WHERE id = ?", arguments: [id])
	}

	/// Where mail of each JMAP Mailbox goes locally.
	public func targets() throws -> [String: SyncTarget] {
		try pool.read { db in
			var targets: [String: SyncTarget] = [:]
			for row in try Row.fetchAll(db, sql: "SELECT jmap_id, mailbox_id, folder FROM folder_list") {
				guard let folder = Folder(rawValue: row[2]) else { continue }
				targets[row[0]] = SyncTarget(mailboxId: row[1], folder: folder)
			}
			return targets
		}
	}

	/// The lists the sync fills, Inbox lists first (they paint first), then by mailbox and folder.
	public func syncLists() throws -> [SyncList] {
		try pool.read { db in
			try Row.fetchAll(
				db,
				sql: """
					SELECT f.jmap_id, f.mailbox_id, f.folder, f.total, f.fetched, f.complete
					FROM folder_list f JOIN mailbox m ON m.id = f.mailbox_id
					ORDER BY f.folder <> 'received', m.position, f.position, f.jmap_id
					"""
			).compactMap { (row: Row) -> SyncList? in
				guard let folder = Folder(rawValue: row[2]) else { return nil }
				return SyncList(
					jmapId: row[0], mailboxId: row[1], folder: folder, total: row[3], fetched: row[4], complete: row[5])
			}
		}
	}

	public func setListProgress(_ jmapId: String, fetched: Int64, complete: Bool) throws {
		try pool.write { db in
			try db.execute(
				sql: "UPDATE folder_list SET fetched = ?, complete = ? WHERE jmap_id = ?",
				arguments: [fetched, complete, jmapId])
		}
	}

	// MARK: Messages

	/// Inserts or updates messages from their summaries and rebuilds the conversations they touch. A message in a
	/// mailbox this store does not show (Drafts, an own folder, a mailbox shared since the last sync) is taken out.
	/// Returns the JMAP ids that were new here.
	@discardableResult
	public func applySummaries(_ emails: [EmailSummary]) throws -> [String] {
		guard !emails.isEmpty else { return [] }
		let targets = try targets()
		return try pool.write { db in
			var touched: Set<Int64> = []
			var inserted: [String] = []
			for email in emails {
				guard let mailboxId = email.mailboxId, let target = targets[mailboxId] else {
					touched.formUnion(try Self.removeMessage(db, jmapId: email.id))
					continue
				}
				try db.execute(
					sql: "INSERT INTO thread_key (mailbox_id, jmap_id) VALUES (?, ?) ON CONFLICT DO NOTHING",
					arguments: [target.mailboxId, email.threadId])
				let thread =
					try Int64.fetchOne(
						db, sql: "SELECT id FROM thread_key WHERE mailbox_id = ? AND jmap_id = ?",
						arguments: [target.mailboxId, email.threadId]) ?? 0
				let outgoing = target.folder == .sent
				let held = try Row.fetchOne(
					db, sql: "SELECT id, thread_id FROM message WHERE jmap_id = ?", arguments: [email.id])
				let key: Int64
				let arguments: StatementArguments = [
					target.mailboxId, thread, target.folder.rawValue, outgoing ? "out" : "in", email.fromName,
					email.fromAddr, email.to, email.subject, email.preview, email.receivedAt, email.seen, email.flagged,
					email.hasAttachment,
				]
				if let held {
					key = held[0]
					let oldThread: Int64 = held[1]
					if oldThread != thread { touched.insert(oldThread) }
					try db.execute(
						sql: """
							UPDATE message SET mailbox_id = ?, thread_id = ?, folder = ?, direction = ?, from_name = ?,
							  from_addr = ?, to_addr = ?, subject = ?, snippet = ?, received_at = ?, read = ?, starred = ?,
							  has_attachment = ?
							WHERE id = ?
							""",
						arguments: arguments + [key])
				} else {
					try db.execute(
						sql: """
							INSERT INTO message (mailbox_id, thread_id, folder, direction, from_name, from_addr, to_addr,
							  subject, snippet, received_at, read, starred, has_attachment, jmap_id)
							VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
							""",
						arguments: arguments + [email.id])
					key = db.lastInsertedRowID
					inserted.append(email.id)
				}
				try Self.index(db, key)
				touched.insert(thread)
			}
			try Self.refreshConversations(db, threads: touched)
			return inserted
		}
	}

	/// Takes messages out (destroyed on the server, or moved where this store does not follow).
	public func removeMessages(jmapIds: [String]) throws {
		guard !jmapIds.isEmpty else { return }
		try pool.write { db in
			var touched: Set<Int64> = []
			for id in jmapIds { touched.formUnion(try Self.removeMessage(db, jmapId: id)) }
			try Self.refreshConversations(db, threads: touched)
		}
	}

	private static func removeMessage(_ db: Database, jmapId: String) throws -> Set<Int64> {
		guard let row = try Row.fetchOne(db, sql: "SELECT id, thread_id FROM message WHERE jmap_id = ?", arguments: [jmapId])
		else { return [] }
		let key: Int64 = row[0]
		try db.execute(sql: "DELETE FROM message_fts WHERE rowid = ?", arguments: [key])
		try db.execute(sql: "DELETE FROM body WHERE message_id = ?", arguments: [key])
		try db.execute(sql: "DELETE FROM message WHERE id = ?", arguments: [key])
		return [row[1]]
	}

	/// (Re)writes a message's search row from what is stored: its fields and, once fetched, its body's text.
	private static func index(_ db: Database, _ key: Int64) throws {
		try db.execute(sql: "DELETE FROM message_fts WHERE rowid = ?", arguments: [key])
		try db.execute(
			sql: """
				INSERT INTO message_fts (rowid, subject, from_name, from_addr, snippet, body)
				SELECT m.id, m.subject, m.from_name, m.from_addr, m.snippet, coalesce(b.text, '')
				FROM message m LEFT JOIN body b ON b.message_id = m.id WHERE m.id = ?
				""",
			arguments: [key])
	}

	/// Rebuilds the conversation rows of threads from their messages: one row per folder the thread has mail in, with
	/// the newest message's subject and snippet, the newest sender who wrote in (else "To:" the newest recipient), the
	/// counts and the flags. A folder the thread left loses its row.
	static func refreshConversations(_ db: Database, threads: Set<Int64>) throws {
		for thread in threads {
			try db.execute(sql: "DELETE FROM conversation WHERE thread_id = ?", arguments: [thread])
			let groups = try Row.fetchAll(
				db,
				sql: """
					SELECT folder, mailbox_id, count(*), sum(read = 0), max(starred), max(has_attachment), max(received_at)
					FROM message WHERE thread_id = ? GROUP BY folder
					""",
				arguments: [thread])
			for group in groups {
				let folderRaw: String = group[0]
				guard let folder = Folder(rawValue: folderRaw) else { continue }
				guard
					let newest = try Row.fetchOne(
						db,
						sql: """
							SELECT subject, snippet, to_addr FROM message WHERE thread_id = ? AND folder = ?
							ORDER BY received_at DESC, id DESC LIMIT 1
							""",
						arguments: [thread, folderRaw])
				else { continue }
				let inbound = try Row.fetchOne(
					db,
					sql: """
						SELECT from_name, from_addr FROM message WHERE thread_id = ? AND folder = ? AND direction = 'in'
						ORDER BY received_at DESC, id DESC LIMIT 1
						""",
					arguments: [thread, folderRaw])
				let sender: String
				if let inbound {
					let name: String = inbound[0]
					let address: String = inbound[1]
					sender = name.isEmpty ? address : name
				} else {
					let to: String = newest[2]
					sender = "To: \(Self.firstRecipient(to))"
				}
				try db.execute(
					sql: """
						INSERT OR REPLACE INTO conversation (id, mailbox_id, folder, subject, sender, snippet, latest_at,
						  message_count, unread_count, starred, has_attachment, thread_id)
						VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
						""",
					arguments: [
						conversationId(thread: thread, folder: folder), group[1] as Int64, folderRaw,
						newest[0] as String, sender, newest[1] as String, group[6] as Int64, group[2] as Int,
						(group[3] as Int?) ?? 0, ((group[4] as Int?) ?? 0) > 0, ((group[5] as Int?) ?? 0) > 0, thread,
					])
			}
		}
	}

	/// `Ada <ada@example.com>, Bo <bo@example.com>` → `Ada`.
	static func firstRecipient(_ list: String) -> String {
		let first = list.components(separatedBy: ", ").first ?? list
		if let open = first.firstIndex(of: "<"), open > first.startIndex {
			return first[..<open].trimmingCharacters(in: .whitespaces)
		}
		return first.trimmingCharacters(in: CharacterSet(charactersIn: "<> "))
	}

	// MARK: Bodies

	public func applyBodies(_ bodies: [EmailBody]) throws {
		guard !bodies.isEmpty else { return }
		try pool.write { db in
			for body in bodies {
				guard let key = try Int64.fetchOne(db, sql: "SELECT id FROM message WHERE jmap_id = ?", arguments: [body.id])
				else { continue }
				try db.execute(
					sql: "INSERT OR REPLACE INTO body (message_id, html, text) VALUES (?, ?, ?)",
					arguments: [key, body.html, body.searchableText])
				try Self.index(db, key)
			}
		}
	}

	/// Messages without a body among the newest `within`, newest first (the background fetch's order).
	public func messagesWithoutBody(limit: Int, within: Int) throws -> [String] {
		try pool.read { db in
			try String.fetchAll(
				db,
				sql: """
					SELECT m.jmap_id FROM (
					  SELECT id, jmap_id, received_at FROM message WHERE jmap_id IS NOT NULL ORDER BY received_at DESC LIMIT ?
					) m LEFT JOIN body b ON b.message_id = m.id
					WHERE b.message_id IS NULL ORDER BY m.received_at DESC LIMIT ?
					""",
				arguments: [within, limit])
		}
	}

	/// The JMAP ids of a thread's messages that have no body yet (what opening it fetches first).
	public func threadMessagesWithoutBody(_ threadId: Int64) throws -> [String] {
		try pool.read { db in
			try String.fetchAll(
				db,
				sql: """
					SELECT m.jmap_id FROM message m LEFT JOIN body b ON b.message_id = m.id
					WHERE m.thread_id = ? AND b.message_id IS NULL AND m.jmap_id IS NOT NULL
					""",
				arguments: [threadId])
		}
	}

	/// A list's messages, newest first, past a cursor (the date and key of the last one checked): what a round of
	/// checks after a gap in the change log walks through, a batch at a time.
	public func listMessagesNewestFirst(
		mailboxId: Int64, folder: Folder, after cursor: (receivedAt: Int64, key: Int64)?, limit: Int
	) throws -> [(jmapId: String, receivedAt: Int64, key: Int64)] {
		try pool.read { db in
			var sql = "SELECT jmap_id, received_at, id FROM message WHERE mailbox_id = ? AND folder = ? AND jmap_id IS NOT NULL"
			var arguments: StatementArguments = [mailboxId, folder.rawValue]
			if let cursor {
				sql += " AND (received_at < ? OR (received_at = ? AND id < ?))"
				arguments += [cursor.receivedAt, cursor.receivedAt, cursor.key]
			}
			sql += " ORDER BY received_at DESC, id DESC LIMIT ?"
			arguments += [limit]
			return try Row.fetchAll(db, sql: sql, arguments: arguments).map { row in
				(jmapId: row[0] as String, receivedAt: row[1] as Int64, key: row[2] as Int64)
			}
		}
	}

	/// Every message held, by JMAP id.
	public func heldMessageIds() throws -> [String] {
		try pool.read { db in
			try String.fetchAll(db, sql: "SELECT jmap_id FROM message WHERE jmap_id IS NOT NULL ORDER BY received_at DESC")
		}
	}

	/// The thread keys of messages, to tell the reader which open conversation a change touched.
	public func threadIds(jmapIds: [String]) throws -> Set<Int64> {
		guard !jmapIds.isEmpty else { return [] }
		return try pool.read { db in
			var threads: Set<Int64> = []
			var start = 0
			while start < jmapIds.count {
				let chunk = Array(jmapIds[start..<min(start + 500, jmapIds.count)])
				var arguments = StatementArguments()
				for id in chunk { arguments += [id] }
				threads.formUnion(
					try Int64.fetchAll(
						db, sql: "SELECT thread_id FROM message WHERE jmap_id IN (\(questionMarks(chunk.count)))",
						arguments: arguments))
				start += 500
			}
			return threads
		}
	}
}
