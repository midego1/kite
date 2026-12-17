import Foundation

/// The JMAP client (RFC 8620/8621) as the Rust app's `kite_core::jmap` uses Kite: the session, batched method calls
/// with back-references, and the Mailbox and Email objects the sync reads.
public enum JMAP {
	public static let core = "urn:ietf:params:jmap:core"
	public static let mail = "urn:ietf:params:jmap:mail"
}

public enum JMAPError: Error, LocalizedError {
	case auth(AuthError)
	case network(String)
	case status(Int, String)
	case protocolError(String)

	/// Worth trying again later with the same sign-in.
	public var isTransient: Bool {
		switch self {
		case .auth(.unavailable), .network: true
		case .status(let status, _): status == 429 || status >= 500
		default: false
		}
	}

	public var signedOut: String? {
		if case .auth(.signedOut(let detail)) = self { return detail }
		return nil
	}

	public var errorDescription: String? {
		switch self {
		case .auth(let error): error.localizedDescription
		case .network(let detail): detail
		case .status(let status, let detail): "the server answered \(status): \(detail)"
		case .protocolError(let detail): "unexpected JMAP answer: \(detail)"
		}
	}
}

public struct JMAPSession: Sendable, Equatable {
	public var apiURL: String
	public var downloadURL: String
	public var accountId: String
	public var username: String
	public var readOnly: Bool
	public var maxCalls: Int
	public var maxObjectsInGet: Int
	public var state: String

	public static func parse(_ document: JSONValue) throws -> JMAPSession {
		func missing(_ name: String) -> JMAPError { .protocolError("the session has no \(name)") }
		guard let accountId = document["primaryAccounts"]?[JMAP.mail]?.stringValue else { throw missing("mail account") }
		guard let account = document["accounts"]?[accountId] else { throw missing("account") }
		guard let core = document["capabilities"]?[JMAP.core] else { throw missing("core") }
		func limit(_ name: String, _ fallback: Int, _ range: ClosedRange<Int>) -> Int {
			min(max(core[name]?.intValue.map(Int.init) ?? fallback, range.lowerBound), range.upperBound)
		}
		guard let apiURL = document["apiUrl"]?.stringValue else { throw missing("apiUrl") }
		guard let username = document["username"]?.stringValue else { throw missing("username") }
		return JMAPSession(
			apiURL: apiURL, downloadURL: document["downloadUrl"]?.stringValue ?? "", accountId: accountId, username: username,
			readOnly: account["isReadOnly"]?.boolValue ?? false, maxCalls: limit("maxCallsInRequest", 16, 1...64),
			maxObjectsInGet: limit("maxObjectsInGet", 200, 1...1000), state: document["state"]?.stringValue ?? "")
	}
}

public struct JMAPCall: Sendable, Equatable {
	public var name: String
	public var args: [String: JSONValue]
	public var id: String

	public init(_ name: String, _ args: [String: JSONValue], id: String) {
		self.name = name
		self.args = args
		self.id = id
	}

	/// A back-reference to another call's result (`#ids`).
	public static func resultOf(_ callId: String, _ method: String, path: String = "/ids") -> JSONValue {
		["resultOf": .string(callId), "name": .string(method), "path": .string(path)]
	}
}

public struct JMAPAnswer: Sendable, Equatable {
	public var name: String
	public var args: JSONValue
	public var id: String

	public var errorType: String? { name == "error" ? args["type"]?.stringValue : nil }
	public var list: [JSONValue] { args["list"]?.arrayValue ?? [] }
	public func strings(_ name: String) -> [String] { args[name]?.strings ?? [] }
	public func text(_ name: String) -> String? { args[name]?.stringValue }
}

/// The scheme, host and port of a URL, as `https://host[:port]`.
public func originOf(_ url: String) -> String? {
	guard let components = URLComponents(string: url), let scheme = components.scheme?.lowercased(),
		let host = components.host?.lowercased(), !host.isEmpty
	else { return nil }
	let defaultPort = scheme == "https" ? 443 : (scheme == "http" ? 80 : nil)
	if let port = components.port, port != defaultPort { return "\(scheme)://\(host):\(port)" }
	return "\(scheme)://\(host)"
}

public final class JMAPClient: Sendable {
	public let transport: HTTPTransport
	public let credentials: CredentialProvider
	public let origin: String
	public let session: JMAPSession

	public init(transport: HTTPTransport, credentials: CredentialProvider, origin: String, session: JMAPSession) {
		self.transport = transport
		self.credentials = credentials
		self.origin = origin
		self.session = session
	}

	/// Sends with the current token; a 401 refreshes it once and tries again.
	public static func sendAuthorized(
		transport: HTTPTransport, credentials: CredentialProvider, _ request: HTTPRequest
	) async throws -> HTTPResponse {
		func send(_ token: String) async throws -> HTTPResponse {
			do {
				return try await transport.send(request.bearer(token))
			} catch {
				throw JMAPError.network(error.localizedDescription)
			}
		}
		let token: String
		do { token = try await credentials.accessToken() } catch let error as AuthError { throw JMAPError.auth(error) }
		let response = try await send(token)
		guard response.status == 401 else { return response }
		let fresh: String
		do {
			fresh = try await credentials.refreshAfterRejection(token)
		} catch let error as AuthError {
			throw JMAPError.auth(error)
		}
		let again = try await send(fresh)
		if again.status == 401 { throw JMAPError.auth(.signedOut("the server refused a fresh token")) }
		return again
	}

	/// Reads the session and checks that its URLs are on the server it came from.
	public static func connect(transport: HTTPTransport, credentials: CredentialProvider, sessionURL: String)
		async throws -> JMAPClient
	{
		guard let url = URL(string: sessionURL), let origin = originOf(sessionURL) else {
			throw JMAPError.protocolError("the session URL has no origin")
		}
		let response = try await sendAuthorized(transport: transport, credentials: credentials, .get(url))
		guard response.isSuccess else { throw JMAPError.status(response.status, response.excerpt()) }
		guard let document = response.json else { throw JMAPError.protocolError("the session is not JSON") }
		let session = try JMAPSession.parse(document)
		for (name, url) in [("apiUrl", session.apiURL), ("downloadUrl", session.downloadURL)]
		where !url.isEmpty && originOf(url) != origin {
			throw JMAPError.protocolError("the session's \(name) is on another server")
		}
		return JMAPClient(transport: transport, credentials: credentials, origin: origin, session: session)
	}

	/// One request with these method calls (at most `maxCalls`), each given the account id.
	public func call(_ calls: [JMAPCall]) async throws -> [JMAPAnswer] {
		if calls.isEmpty { return [] }
		guard let url = URL(string: session.apiURL) else { throw JMAPError.protocolError("no apiUrl") }
		let methodCalls: [JSONValue] = calls.map { call in
			var args = call.args
			if args["accountId"] == nil { args["accountId"] = .string(session.accountId) }
			return [.string(call.name), .object(args), .string(call.id)]
		}
		let body: JSONValue = ["using": [.string(JMAP.core), .string(JMAP.mail)], "methodCalls": .array(methodCalls)]
		let response = try await Self.sendAuthorized(
			transport: transport, credentials: credentials, .postJSON(url, body))
		guard response.isSuccess else { throw JMAPError.status(response.status, response.excerpt(300)) }
		guard let answers = response.json?["methodResponses"]?.arrayValue else {
			throw JMAPError.protocolError("no methodResponses")
		}
		return try answers.map { answer in
			guard let parts = answer.arrayValue, parts.count == 3, let name = parts[0].stringValueValue, let id = parts[2].stringValueValue else {
				throw JMAPError.protocolError("a malformed method response")
			}
			return JMAPAnswer(name: name, args: parts[1], id: id)
		}
	}
}

/// The answer to call `id`, which must be `method` (an `error` answer is returned as its type).
public func methodAnswer(_ answers: [JMAPAnswer], id: String, method: String) throws -> Result<JMAPAnswer, MethodFailure> {
	guard let answer = answers.first(where: { $0.id == id }) else {
		throw JMAPError.protocolError("no answer to \(method)")
	}
	if let kind = answer.errorType { return .failure(MethodFailure(method: method, type: kind)) }
	guard answer.name == method else { throw JMAPError.protocolError("\(method) answered as \(answer.name)") }
	return .success(answer)
}

/// The answer to call `id`, failing on a method error.
public func expectAnswer(_ answers: [JMAPAnswer], id: String, method: String) throws -> JMAPAnswer {
	switch try methodAnswer(answers, id: id, method: method) {
	case .success(let answer): return answer
	case .failure(let failure): throw JMAPError.protocolError("\(method) failed: \(failure.type)")
	}
}

public struct MethodFailure: Error, Equatable {
	public let method: String
	public let type: String
}

// MARK: Objects

public struct JMAPMailbox: Sendable, Equatable {
	public var id: String
	public var name: String
	public var parentId: String?
	public var role: String?
	public var sortOrder: Int64
	public var totalEmails: Int64
	public var unreadEmails: Int64

	public static let properties: JSONValue = ["id", "name", "parentId", "role", "sortOrder", "totalEmails", "unreadEmails"]

	public init(
		id: String, name: String, parentId: String? = nil, role: String? = nil, sortOrder: Int64 = 0,
		totalEmails: Int64 = 0, unreadEmails: Int64 = 0
	) {
		self.id = id
		self.name = name
		self.parentId = parentId
		self.role = role
		self.sortOrder = sortOrder
		self.totalEmails = totalEmails
		self.unreadEmails = unreadEmails
	}

	public static func parse(_ value: JSONValue) -> JMAPMailbox? {
		guard let id = value["id"]?.stringValue else { return nil }
		return JMAPMailbox(
			id: id, name: value["name"]?.stringValue ?? "", parentId: value["parentId"]?.stringValue, role: value["role"]?.stringValue,
			sortOrder: value["sortOrder"]?.intValue ?? 0, totalEmails: value["totalEmails"]?.intValue ?? 0,
			unreadEmails: value["unreadEmails"]?.intValue ?? 0)
	}

	/// The folder a role's mail shows in. Drafts and own folders are not shown in this step.
	public var folder: Folder? {
		switch role {
		case "inbox": .inbox
		case "archive": .archived
		case "sent": .sent
		case "junk": .spam
		case "trash": .trash
		default: nil
		}
	}

	/// A Kite mailbox's JMAP name is `Display <me@x>` or just `me@x`: (display name, address).
	public static func nameParts(_ name: String) -> (name: String, address: String) {
		if name.hasSuffix(">"), let open = name.lastIndex(of: "<") {
			let address = name[name.index(after: open)..<name.index(before: name.endIndex)]
				.trimmingCharacters(in: .whitespaces)
			let display = name[..<open].trimmingCharacters(in: .whitespaces)
			return (display.isEmpty ? address : display, address)
		}
		return (name, name)
	}
}

public struct EmailSummary: Sendable, Equatable {
	public var id: String
	public var threadId: String
	public var mailboxId: String?
	public var seen: Bool
	public var flagged: Bool
	public var fromName: String
	public var fromAddr: String
	/// Every recipient, `Name <address>, …`.
	public var to: String
	/// The first recipient's name, else address (a Sent row's counterpart).
	public var toFirst: String
	public var subject: String
	/// Unix seconds.
	public var receivedAt: Int64
	public var preview: String
	public var hasAttachment: Bool

	public static let properties: JSONValue = [
		"id", "threadId", "mailboxIds", "keywords", "from", "to", "subject", "receivedAt", "preview", "hasAttachment",
	]

	public static func parse(_ value: JSONValue) -> EmailSummary? {
		guard let id = value["id"]?.stringValue else { return nil }
		let from = addresses(value["from"])
		let to = addresses(value["to"])
		let first = to.first.map { $0.name.isEmpty ? $0.email : $0.name } ?? ""
		return EmailSummary(
			id: id, threadId: value["threadId"]?.stringValue ?? id, mailboxId: oneMailbox(value),
			seen: value["keywords"]?["$seen"]?.boolValue ?? false, flagged: value["keywords"]?["$flagged"]?.boolValue ?? false,
			fromName: from.first?.name ?? "", fromAddr: from.first?.email ?? "",
			to: to.map { $0.name.isEmpty ? $0.email : "\($0.name) <\($0.email)>" }.joined(separator: ", "),
			toFirst: first, subject: value["subject"]?.stringValue ?? "",
			receivedAt: value["receivedAt"]?.stringValue.flatMap(RFC3339.seconds) ?? 0, preview: value["preview"]?.stringValue ?? "",
			hasAttachment: value["hasAttachment"]?.boolValue ?? false)
	}

	static func oneMailbox(_ value: JSONValue) -> String? {
		guard let ids = value["mailboxIds"]?.objectValue else { return nil }
		return ids.filter { $0.value.boolValue == true }.keys.sorted().first
	}

	static func addresses(_ value: JSONValue?) -> [(name: String, email: String)] {
		(value?.arrayValue ?? []).map { entry in
			(
				(entry["name"]?.stringValue ?? "").trimmingCharacters(in: .whitespaces),
				(entry["email"]?.stringValue ?? "").trimmingCharacters(in: .whitespaces)
			)
		}
	}
}

public struct EmailBody: Sendable, Equatable {
	public var id: String
	public var text: String?
	public var html: String?

	public static let properties: JSONValue = ["id", "bodyValues", "textBody", "htmlBody"]

	static let truncatedText = "\n\n[This message is longer than the app shows. Open it in Kite in your browser to read the rest.]"
	static let truncatedHTML =
		"<p><em>This message is longer than the app shows. Open it in Kite in your browser to read the rest.</em></p>"

	public static func getArgs(_ ids: [String]) -> [String: JSONValue] {
		[
			"ids": .array(ids.map(JSONValue.string)), "properties": properties, "fetchTextBodyValues": true,
			"fetchHTMLBodyValues": true, "maxBodyValueBytes": 2_000_000,
		]
	}

	public static func parse(_ value: JSONValue) -> EmailBody? {
		guard let id = value["id"]?.stringValue else { return nil }
		func part(_ list: String, _ type: String) -> String? {
			guard let part = value[list]?.arrayValue?.first(where: { $0["type"]?.stringValue == type }),
				let partId = part["partId"]?.stringValue, let body = value["bodyValues"]?[partId],
				var text = body["value"]?.stringValue
			else { return nil }
			if body["isTruncated"]?.boolValue == true { text += type == "text/html" ? truncatedHTML : truncatedText }
			return text
		}
		return EmailBody(id: id, text: part("textBody", "text/plain"), html: part("htmlBody", "text/html"))
	}

	/// The text a body is searched and previewed by: the text part, else the HTML's readable text.
	public var searchableText: String {
		if let text, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return text }
		if let html { return HTMLText.readable(html) }
		return text ?? ""
	}
}

/// A rough readable text of HTML for search: no script or style, tags gone, the common entities decoded.
public enum HTMLText {
	public static func readable(_ html: String) -> String {
		var text = html
		for tag in ["script", "style", "head"] {
			text = text.replacingOccurrences(
				of: "<\(tag)\\b[^>]*>[\\s\\S]*?</\(tag)>", with: " ", options: [.regularExpression, .caseInsensitive])
		}
		text = text.replacingOccurrences(
			of: "<(br|/p|/div|/tr|/li|/h[1-6])\\b[^>]*>", with: "\n", options: [.regularExpression, .caseInsensitive])
		text = text.replacingOccurrences(of: "<[^>]*>", with: " ", options: .regularExpression)
		for (entity, character) in [
			("&nbsp;", " "), ("&lt;", "<"), ("&gt;", ">"), ("&quot;", "\""), ("&#39;", "'"), ("&amp;", "&"),
		] {
			text = text.replacingOccurrences(of: entity, with: character)
		}
		text = text.replacingOccurrences(of: "[ \\t]+", with: " ", options: .regularExpression)
		text = text.replacingOccurrences(of: "\\n\\s*\\n+", with: "\n\n", options: .regularExpression)
		return text.trimmingCharacters(in: .whitespacesAndNewlines)
	}
}
