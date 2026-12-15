import Foundation
import GRDB

/// Deterministic pseudo-random numbers (SplitMix64), so every seed run produces the same mail.
struct SeededRandom {
	private var state: UInt64

	init(seed: UInt64) { state = seed }

	mutating func next() -> UInt64 {
		state &+= 0x9E37_79B9_7F4A_7C15
		var z = state
		z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
		z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
		return z ^ (z >> 31)
	}

	mutating func int(_ range: ClosedRange<Int>) -> Int {
		range.lowerBound + Int(next() % UInt64(range.upperBound - range.lowerBound + 1))
	}

	mutating func chance(_ probability: Double) -> Bool {
		Double(next() % 1_000_000) / 1_000_000 < probability
	}

	mutating func pick<T>(_ items: [T]) -> T { items[int(0...(items.count - 1))] }
}

/// Seeds the spike database with synthetic mail shaped like Kite's: three mailboxes, Kite's folders (statuses),
/// threads of one to six messages, personal mail, support tickets, newsletters, receipts and notifications,
/// with realistic HTML bodies (tables, inline styles, remote images that the reader must block, quoted replies).
/// All names, addresses and companies are invented (example.com, example.org, example.net).
public struct Generator {
	public struct Report: Sendable {
		public let messages: Int
		public let threads: Int
		public let seconds: Double
		public let bytes: Int64
	}

	enum Kind { case personal, support, newsletter, receipt, notification }

	let mailboxes = [
		MailboxInfo(id: 1, address: "me@example.com", name: "Personal", color: 0),
		MailboxInfo(id: 2, address: "support@example.com", name: "Support", color: 1),
		MailboxInfo(id: 3, address: "founders@example.org", name: "Founders", color: 2),
	]

	public init() {}

	public func seed(store: SpikeStore, messageCount: Int, progress: ((Int) -> Void)? = nil) throws -> Report {
		let started = Date()
		var random = SeededRandom(seed: 0x4B49_5445)
		let now = Int64(Date().timeIntervalSince1970)
		var nextMessageId: Int64 = 1
		var nextThreadId: Int64 = 1

		try store.pool.write { db in
			for mailbox in mailboxes {
				try db.execute(
					sql: "INSERT INTO mailbox (id, address, name, color) VALUES (?, ?, ?, ?)",
					arguments: [mailbox.id, mailbox.address, mailbox.name, mailbox.color])
			}
		}

		var produced = 0
		var batch: [[Draft]] = []
		var batchSize = 0
		while produced < messageCount {
			let thread = makeThread(
				random: &random, threadId: nextThreadId, firstMessageId: nextMessageId, now: now,
				limit: messageCount - produced)
			nextThreadId += 1
			nextMessageId += Int64(thread.count)
			produced += thread.count
			batch.append(thread)
			batchSize += thread.count
			if batchSize >= 2500 {
				try insert(batch, store: store)
				batch.removeAll(keepingCapacity: true)
				batchSize = 0
				progress?(produced)
			}
		}
		if !batch.isEmpty { try insert(batch, store: store) }
		progress?(produced)

		try store.pool.writeWithoutTransaction { db in
			try db.execute(sql: "INSERT INTO message_fts(message_fts) VALUES('optimize')")
			try db.execute(sql: "ANALYZE")
			try db.execute(sql: "PRAGMA wal_checkpoint(TRUNCATE)")
		}
		let size = (try? FileManager.default.attributesOfItem(atPath: store.path)[.size] as? NSNumber)?.int64Value ?? 0
		return Report(
			messages: produced, threads: Int(nextThreadId - 1), seconds: Date().timeIntervalSince(started), bytes: size)
	}

	// MARK: Building threads

	struct Draft {
		let id: Int64
		let threadId: Int64
		let mailboxId: Int64
		let folder: Folder
		let outbound: Bool
		let fromName: String
		let fromAddr: String
		let toAddr: String
		let subject: String
		let text: String
		let html: String?
		let receivedAt: Int64
		let read: Bool
		let starred: Bool
		let hasAttachment: Bool
	}

	func makeThread(random: inout SeededRandom, threadId: Int64, firstMessageId: Int64, now: Int64, limit: Int) -> [Draft] {
		let roll = random.int(0...99)
		let mailbox: MailboxInfo = roll < 50 ? mailboxes[0] : (roll < 80 ? mailboxes[1] : mailboxes[2])
		let kindRoll = random.int(0...99)
		let kind: Kind
		if mailbox.id == 2 {
			kind = kindRoll < 75 ? .support : .notification
		} else if kindRoll < 40 {
			kind = .personal
		} else if kindRoll < 62 {
			kind = .newsletter
		} else if kindRoll < 80 {
			kind = .receipt
		} else {
			kind = .notification
		}

		let folderRoll = random.int(0...99)
		var folder: Folder =
			folderRoll < 45 ? .inbox : (folderRoll < 83 ? .archived : (folderRoll < 92 ? .sent : (folderRoll < 96 ? .spam : .trash)))
		if folder == .sent && kind != .personal && kind != .support { folder = .archived }
		if folder == .spam && (kind == .personal || kind == .support) { folder = .inbox }

		let conversational = kind == .personal || kind == .support
		var size = conversational ? random.pick([1, 1, 2, 2, 3, 3, 4, 5, 6]) : 1
		size = min(size, limit)

		let person = Person.make(random: &random)
		let me = (name: "Michiel de Vries", address: mailbox.address)
		let topic = random.pick(Corpus.topics)
		let baseSubject: String
		switch kind {
		case .personal: baseSubject = topic.capitalizedFirst
		case .support: baseSubject = "[#\(random.int(1000...99999))] \(random.pick(Corpus.supportSubjects))"
		case .newsletter: baseSubject = "\(random.pick(Corpus.brands)): \(random.pick(Corpus.headlines))"
		case .receipt: baseSubject = "Your receipt from \(random.pick(Corpus.shops)) (invoice \(random.int(10000...99999)))"
		case .notification: baseSubject = random.pick(Corpus.notifications)
		}

		let age = Int64(random.int(0...(730 * 24 * 60))) * 60
		var at = now - age
		let startsOutbound = folder == .sent
		var drafts: [Draft] = []
		var previousText = ""
		for index in 0..<size {
			let outbound = conversational ? ((index % 2 == 0) == startsOutbound) : false
			let from = outbound ? me : (name: person.name, address: person.address(kind: kind))
			let to = outbound ? person.address(kind: kind) : me.address
			let subject = index == 0 ? baseSubject : "Re: \(baseSubject)"
			let text = Corpus.paragraphs(random: &random, topic: topic, count: conversational ? random.int(1...4) : random.int(3...6))
				+ "\n\n" + (outbound ? "Michiel" : person.first)
			let html: String?
			switch kind {
			case .personal:
				html = random.chance(0.3) ? nil : HTMLBodies.personal(text: text, quoted: previousText, quotedFrom: drafts.last?.fromName)
			case .support:
				html = HTMLBodies.support(text: text, quoted: previousText, ticket: baseSubject)
			case .newsletter:
				html = HTMLBodies.newsletter(random: &random, id: firstMessageId, headline: baseSubject, text: text)
			case .receipt:
				html = HTMLBodies.receipt(random: &random, id: firstMessageId, shop: baseSubject, text: text)
			case .notification:
				html = HTMLBodies.notification(text: text, title: baseSubject)
			}
			let recent = now - at < 10 * 24 * 3600
			let unread = !outbound && folder == .inbox && (recent ? random.chance(0.5) : random.chance(0.02))
			drafts.append(
				Draft(
					id: firstMessageId + Int64(index), threadId: threadId, mailboxId: mailbox.id, folder: folder,
					outbound: outbound, fromName: from.name, fromAddr: from.address, toAddr: to, subject: subject, text: text,
					html: html, receivedAt: at, read: !unread, starred: random.chance(0.03),
					hasAttachment: kind == .receipt || random.chance(0.08)))
			previousText = text
			at += Int64(random.int(5...(3 * 24 * 60))) * 60
			if at > now { at = now - Int64(random.int(0...600)) }
		}
		return drafts
	}

	func insert(_ threads: [[Draft]], store: SpikeStore) throws {
		try store.pool.write { db in
			let message = try db.makeStatement(
				sql: """
					INSERT INTO message (id, mailbox_id, thread_id, folder, direction, from_name, from_addr, to_addr, subject,
					  snippet, received_at, read, starred, has_attachment)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
					""")
			let body = try db.makeStatement(sql: "INSERT INTO body (message_id, html, text) VALUES (?, ?, ?)")
			let fts = try db.makeStatement(
				sql: "INSERT INTO message_fts (rowid, subject, from_name, from_addr, snippet, body) VALUES (?, ?, ?, ?, ?, ?)")
			let conversation = try db.makeStatement(
				sql: """
					INSERT INTO conversation (id, mailbox_id, folder, subject, sender, snippet, latest_at, message_count,
					  unread_count, starred, has_attachment)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
					""")
			for thread in threads {
				guard let first = thread.first, let last = thread.last else { continue }
				for draft in thread {
					let snippet = String(draft.text.replacingOccurrences(of: "\n", with: " ").prefix(160))
					try message.execute(arguments: [
						draft.id, draft.mailboxId, draft.threadId, draft.folder.rawValue, draft.outbound ? "outbound" : "inbound",
						draft.fromName, draft.fromAddr, draft.toAddr, draft.subject, snippet, draft.receivedAt, draft.read,
						draft.starred, draft.hasAttachment,
					])
					try body.execute(arguments: [draft.id, draft.html, draft.text])
					try fts.execute(arguments: [draft.id, draft.subject, draft.fromName, draft.fromAddr, snippet, draft.text])
				}
				let lastInbound = thread.last(where: { !$0.outbound })
				let sender = lastInbound?.fromName ?? "To: \(last.toAddr)"
				try conversation.execute(arguments: [
					first.threadId, first.mailboxId, first.folder.rawValue, first.subject, sender,
					String(last.text.replacingOccurrences(of: "\n", with: " ").prefix(160)), last.receivedAt, thread.count,
					thread.filter { !$0.read }.count, thread.contains { $0.starred }, thread.contains { $0.hasAttachment },
				])
			}
		}
	}
}

extension String {
	var capitalizedFirst: String { prefix(1).uppercased() + dropFirst() }
}

struct Person {
	let first: String
	let last: String
	let domain: String

	var name: String { "\(first) \(last)" }

	func address(kind: Generator.Kind) -> String {
		switch kind {
		case .newsletter: "news@\(domain)"
		case .receipt: "receipts@\(domain)"
		case .notification: "no-reply@\(domain)"
		default: "\(first.lowercased()).\(last.lowercased())@\(domain)"
		}
	}

	static func make(random: inout SeededRandom) -> Person {
		Person(first: random.pick(Corpus.firstNames), last: random.pick(Corpus.lastNames), domain: random.pick(Corpus.domains))
	}
}
