import Foundation

/// A Kite mailbox: one address, the unit the rail filters by and the lanes split by.
public struct MailboxInfo: Hashable, Sendable, Identifiable {
	public let id: Int64
	public let address: String
	public let name: String
	/// Index into the swatch palette (0 sepia, 1 teal, 2 violet), as the glass design's three mailbox colours.
	public let color: Int

	public init(id: Int64, address: String, name: String, color: Int) {
		self.id = id
		self.address = address
		self.name = name
		self.color = color
	}
}

/// The folders the spike seeds. Raw values are Kite's `messages.status` values, so the shape matches Kite's data.
public enum Folder: String, CaseIterable, Sendable, Identifiable {
	case inbox = "received"
	case archived
	case sent
	case spam
	case trash

	public var id: String { rawValue }

	public var title: String {
		switch self {
		case .inbox: "Inbox"
		case .archived: "Archive"
		case .sent: "Sent"
		case .spam: "Spam"
		case .trash: "Trash"
		}
	}
}

/// One row of the conversation list: a thread in one mailbox and folder, materialised so the list is one indexed read.
public struct ConversationRow: Sendable, Equatable {
	public let id: Int64
	public let mailboxId: Int64
	public let folder: String
	public let subject: String
	public let sender: String
	public let snippet: String
	/// Unix seconds of the newest message.
	public let latestAt: Int64
	public let messageCount: Int
	public var unreadCount: Int
	public let starred: Bool
	public let hasAttachment: Bool
	/// The thread the row shows (its messages, in every folder). The demo's conversation id is its thread id; a
	/// synced thread has one row per folder it has mail in.
	public let threadId: Int64

	public init(
		id: Int64, mailboxId: Int64, folder: String, subject: String, sender: String, snippet: String, latestAt: Int64,
		messageCount: Int, unreadCount: Int, starred: Bool, hasAttachment: Bool, threadId: Int64? = nil
	) {
		self.id = id
		self.mailboxId = mailboxId
		self.folder = folder
		self.subject = subject
		self.sender = sender
		self.snippet = snippet
		self.latestAt = latestAt
		self.messageCount = messageCount
		self.unreadCount = unreadCount
		self.starred = starred
		self.hasAttachment = hasAttachment
		self.threadId = threadId ?? id
	}
}

/// One message of an open thread, with its stored body (sanitized HTML as Kite stores it, or plain text).
public struct MessageDetail: Sendable {
	public let id: Int64
	public let threadId: Int64
	public let mailboxId: Int64
	public let fromName: String
	public let fromAddr: String
	public let toAddr: String
	public let subject: String
	public let receivedAt: Int64
	public let read: Bool
	public let html: String?
	public let text: String
	/// The list's preview of the message, shown while its body is still on its way.
	public let snippet: String
	/// False for a synced message whose body has not been fetched yet.
	public let bodyLoaded: Bool
}

/// Which conversations a list shows.
public struct ListScope: Hashable, Sendable {
	public var folder: Folder
	/// nil means every mailbox ("All mailboxes").
	public var mailboxId: Int64?

	public init(folder: Folder, mailboxId: Int64?) {
		self.folder = folder
		self.mailboxId = mailboxId
	}
}

/// Unread and total conversation counts per mailbox and folder, for the rail and the lane heads.
public struct FolderCounts: Sendable {
	public var unread: [String: Int] = [:]
	public var total: [String: Int] = [:]

	public init() {}

	public static func key(mailboxId: Int64?, folder: Folder) -> String {
		"\(mailboxId.map(String.init) ?? "all")|\(folder.rawValue)"
	}
}
