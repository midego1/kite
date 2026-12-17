import Foundation
import GRDB

/// Where the spike keeps its database and timing log.
/// `KITE_SPIKE_DIR` overrides the default `~/Library/Application Support/KiteSpike`.
public enum SpikePaths {
	public static var directory: URL {
		if let custom = ProcessInfo.processInfo.environment["KITE_SPIKE_DIR"], !custom.isEmpty {
			return URL(fileURLWithPath: (custom as NSString).expandingTildeInPath, isDirectory: true)
		}
		let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
			?? URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Library/Application Support")
		return base.appendingPathComponent("KiteSpike", isDirectory: true)
	}

	public static var database: URL { directory.appendingPathComponent("spike.sqlite") }
	public static var timings: URL { directory.appendingPathComponent("timings.csv") }

	public static func ensureDirectory() throws {
		try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
	}
}

/// GRDB arguments from a list of ids, built one by one so no initializer overload is ambiguous.
func idArguments(_ ids: [Int64]) -> StatementArguments {
	var arguments = StatementArguments()
	for id in ids { arguments += [id] }
	return arguments
}

func questionMarks(_ count: Int) -> String {
	Array(repeating: "?", count: count).joined(separator: ",")
}

/// The local store. The UI reads only from here; in the real app a sync engine would write to it in the background.
/// Reads run on the calling thread (a `DatabasePool` reader, so they never wait for a writer).
public final class SpikeStore: @unchecked Sendable {
	/// The seeded demo data, or a signed-in account's synced mail (its search index keeps its text).
	public enum Kind: Sendable {
		case demo
		case account
	}

	public let pool: DatabasePool
	public let path: String
	public let kind: Kind

	public init(path: String = SpikePaths.database.path, readonly: Bool = false, kind: Kind = .demo) throws {
		self.path = path
		self.kind = kind
		var config = Configuration()
		config.readonly = readonly
		config.maximumReaderCount = 4
		config.prepareDatabase { db in
			// 64 MB page cache and memory-mapped reads: the list and thread queries never touch the disk once warm.
			try db.execute(sql: "PRAGMA cache_size = -65536")
			try db.execute(sql: "PRAGMA mmap_size = 268435456")
			try db.execute(sql: "PRAGMA temp_store = MEMORY")
		}
		pool = try DatabasePool(path: path, configuration: config)
		if !readonly { try Self.migrator(kind).migrate(pool) }
	}

	static func migrator(_ kind: Kind) -> DatabaseMigrator {
		var migrator = DatabaseMigrator()
		migrator.registerMigration("v1") { db in
			try db.execute(sql: Schema.v1)
		}
		migrator.registerMigration("v2") { db in
			try db.execute(sql: Schema.v2)
		}
		if kind == .account {
			migrator.registerMigration("account-search") { db in
				try db.execute(sql: Schema.accountSearch)
			}
		}
		return migrator
	}

	// MARK: Reads

	public func mailboxes() throws -> [MailboxInfo] {
		try pool.read { db in
			try Row.fetchAll(db, sql: "SELECT id, address, name, color FROM mailbox ORDER BY id").map { row in
				MailboxInfo(id: row[0], address: row[1], name: row[2], color: row[3])
			}
		}
	}

	public func messageCount() throws -> Int {
		try pool.read { db in try Int.fetchOne(db, sql: "SELECT count(*) FROM message") ?? 0 }
	}

	/// Every conversation id of a list, newest first. 50,000 integers from a covering index: a few milliseconds.
	public func conversationIDs(_ scope: ListScope) throws -> [Int64] {
		try pool.read { db in
			if let mailboxId = scope.mailboxId {
				return try Int64.fetchAll(
					db.cachedStatement(
						sql: "SELECT id FROM conversation WHERE mailbox_id = ? AND folder = ? ORDER BY latest_at DESC"),
					arguments: [mailboxId, scope.folder.rawValue])
			}
			return try Int64.fetchAll(
				db.cachedStatement(sql: "SELECT id FROM conversation WHERE folder = ? ORDER BY latest_at DESC"),
				arguments: [scope.folder.rawValue])
		}
	}

	static let conversationColumns =
		"id, mailbox_id, folder, subject, sender, snippet, latest_at, message_count, unread_count, starred, has_attachment, coalesce(thread_id, id)"

	static func conversation(_ row: Row) -> ConversationRow {
		ConversationRow(
			id: row[0], mailboxId: row[1], folder: row[2], subject: row[3], sender: row[4], snippet: row[5],
			latestAt: row[6], messageCount: row[7], unreadCount: row[8], starred: row[9], hasAttachment: row[10],
			threadId: row[11])
	}

	/// The rows for a set of ids (a page of the list), by primary key.
	public func conversations(ids: [Int64]) throws -> [Int64: ConversationRow] {
		guard !ids.isEmpty else { return [:] }
		return try pool.read { db in
			var result: [Int64: ConversationRow] = [:]
			result.reserveCapacity(ids.count)
			var start = 0
			while start < ids.count {
				let chunk = Array(ids[start..<min(start + 500, ids.count)])
				let rows = try Row.fetchAll(
					db,
					sql: "SELECT \(Self.conversationColumns) FROM conversation WHERE id IN (\(questionMarks(chunk.count)))",
					arguments: idArguments(chunk))
				for row in rows {
					let item = Self.conversation(row)
					result[item.id] = item
				}
				start += 500
			}
			return result
		}
	}

	/// Every message of a thread, oldest first, with its body. One indexed read.
	public func thread(_ threadId: Int64) throws -> [MessageDetail] {
		try pool.read { db in
			try Row.fetchAll(
				db.cachedStatement(
					sql: """
						SELECT m.id, m.thread_id, m.mailbox_id, m.from_name, m.from_addr, m.to_addr, m.subject, m.received_at,
						       m.read, b.html, b.text, m.snippet, b.message_id IS NOT NULL
						FROM message m LEFT JOIN body b ON b.message_id = m.id
						WHERE m.thread_id = ? ORDER BY m.received_at
						"""),
				arguments: [threadId]
			).map { row in
				MessageDetail(
					id: row[0], threadId: row[1], mailboxId: row[2], fromName: row[3], fromAddr: row[4], toAddr: row[5],
					subject: row[6], receivedAt: row[7], read: row[8], html: row[9], text: (row[10] as String?) ?? "",
					snippet: row[11], bodyLoaded: row[12])
			}
		}
	}

	/// Full-text search over subject, sender, snippet and body text (FTS5, prefix match per word, every word required),
	/// returned as conversations of the scope's mailbox (every folder), newest first. `shared` takes the best 2,000
	/// matches by `rank` (bm25 scores every match); `fast` the newest 2,000 by rowid and skips one-letter words.
	public func search(
		_ text: String, mailboxId: Int64?, limit: Int = 300, mode: SearchMode = .shared
	) throws -> [ConversationRow] {
		let expression = mode == .fast ? SearchQuery.ftsExpressionFast(text) : SearchQuery.ftsExpression(text)
		guard let match = expression else { return [] }
		let order = mode == .fast ? "rowid DESC" : "rank"
		// The demo's conversation id is its thread id (a primary key lookup); a synced thread's rows share theirs.
		let threadColumn = kind == .demo ? "c.id" : "c.thread_id"
		return try pool.read { db in
			let mailboxFilter = mailboxId == nil ? "" : "AND c.mailbox_id = ?"
			var arguments: StatementArguments = [match]
			if let mailboxId { arguments += [mailboxId] }
			arguments += [limit]
			let rows = try Row.fetchAll(
				db.cachedStatement(
					sql: """
						SELECT c.id, c.mailbox_id, c.folder, c.subject, c.sender, c.snippet, c.latest_at, c.message_count,
						       c.unread_count, c.starred, c.has_attachment, coalesce(c.thread_id, c.id)
						FROM conversation c
						WHERE \(threadColumn) IN (
						  SELECT m.thread_id FROM message m
						  WHERE m.id IN (SELECT rowid FROM message_fts WHERE message_fts MATCH ? ORDER BY \(order) LIMIT 2000)
						) \(mailboxFilter)
						ORDER BY c.latest_at DESC LIMIT ?
						"""),
				arguments: arguments)
			return rows.map(Self.conversation)
		}
	}

	/// Unread and total conversation counts for every mailbox and folder, plus "all" per folder.
	public func counts() throws -> FolderCounts {
		try pool.read { db in
			var counts = FolderCounts()
			let rows = try Row.fetchAll(
				db,
				sql: """
					SELECT mailbox_id, folder, count(*), sum(unread_count > 0)
					FROM conversation GROUP BY mailbox_id, folder
					""")
			for row in rows {
				let mailboxId: Int64 = row[0]
				let folderRaw: String = row[1]
				let total: Int = row[2]
				let unread: Int = row[3]
				guard let folder = Folder(rawValue: folderRaw) else { continue }
				let one = FolderCounts.key(mailboxId: mailboxId, folder: folder)
				let all = FolderCounts.key(mailboxId: nil, folder: folder)
				counts.total[one] = total
				counts.unread[one] = unread
				counts.total[all, default: 0] += total
				counts.unread[all, default: 0] += unread
			}
			return counts
		}
	}

	// MARK: Writes (optimistic in the UI, written here in the background)

	public func markThreadRead(_ threadId: Int64) throws {
		try pool.write { db in
			try db.execute(sql: "UPDATE message SET read = 1 WHERE thread_id = ? AND read = 0", arguments: [threadId])
			try db.execute(sql: "UPDATE conversation SET unread_count = 0 WHERE id = ?", arguments: [threadId])
		}
	}
}
