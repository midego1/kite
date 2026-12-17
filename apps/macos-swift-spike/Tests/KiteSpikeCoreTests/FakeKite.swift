import Foundation

@testable import KiteSpikeCore

func jsonResponse(_ status: Int, _ value: JSONValue) -> HTTPResponse {
	HTTPResponse(status: status, headers: ["Content-Type": "application/json"], body: value.encoded())
}

/// Answers requests from handlers keyed by method and URL; records every request.
final class FakeTransport: HTTPTransport, @unchecked Sendable {
	private let lock = NSLock()
	private var handlers: [String: (HTTPRequest) -> HTTPResponse] = [:]
	private var sent: [HTTPRequest] = []

	func on(_ method: String, _ url: String, _ handler: @escaping (HTTPRequest) -> HTTPResponse) {
		lock.lock()
		defer { lock.unlock() }
		handlers["\(method) \(url)"] = handler
	}

	var requests: [HTTPRequest] {
		lock.lock()
		defer { lock.unlock() }
		return sent
	}

	func send(_ request: HTTPRequest) async throws -> HTTPResponse {
		let handler: ((HTTPRequest) -> HTTPResponse)? = {
			lock.lock()
			defer { lock.unlock() }
			sent.append(request)
			return handlers["\(request.method) \(request.url.absoluteString)"]
		}()
		guard let handler else { return jsonResponse(404, ["error": "not_found"]) }
		return handler(request)
	}
}

/// A tiny Kite: OAuth metadata, a JMAP session and the mail methods the sync uses, over in-memory mailboxes and
/// emails with a change log. Invented names and example.com addresses only; tokens are obviously fake.
final class FakeKite: @unchecked Sendable {
	static let origin = "https://kite.example.com"
	let transport = FakeTransport()
	private let lock = NSLock()
	var mailboxes: [JSONValue] = []
	private(set) var emails: [String: JSONValue] = [:]
	private var bodies: [String: (text: String?, html: String?)] = [:]
	private(set) var state = 1
	private var log: [(state: Int, id: String, kind: String)] = []
	/// Answer `cannotCalculateChanges` to every `Email/changes` (a restore, or a pruned log).
	var forgetChanges = false
	/// How many changes one `Email/changes` answers at most (`hasMoreChanges` beyond).
	var pageSize = 1000

	/// The Mailbox state: Kite's revision list (one revision per Kite mailbox, bumped by every write to its mail),
	/// or an opaque string that changes with every write (a state the app cannot compare).
	enum StateStyle { case revisions, opaque }
	var stateStyle = StateStyle.revisions
	private var revisions: [String: Int] = [:]
	private var apiRequests = 0

	/// How many JMAP API requests were made.
	var apiCount: Int {
		lock.lock()
		defer { lock.unlock() }
		return apiRequests
	}

	/// The method calls of every API request, in order: (method, args).
	var calls: [[(String, JSONValue)]] {
		transport.requests.filter { $0.url.path == "/jmap/api" }.map { request in
			(JSONValue.parse(request.body ?? Data())?["methodCalls"]?.arrayValue ?? []).compactMap { call in
				guard let parts = call.arrayValue, parts.count == 3, let name = parts[0].stringValue else { return nil }
				return (name, parts[1])
			}
		}
	}

	private func tops(_ object: JSONValue?) -> [String] {
		(object?["mailboxIds"]?.objectValue ?? [:]).keys.compactMap { $0.split(separator: "~").first.map(String.init) }
	}

	private func bump(_ tops: [String]) {
		for top in tops { revisions[top, default: 0] += 1 }
	}

	var mailboxState: String {
		switch stateStyle {
		case .opaque:
			return "o\(state)"
		case .revisions:
			var entries: [(String, JSONValue)] = []
			for mailbox in mailboxes where mailbox["parentId"]?.stringValue == nil {
				guard let id = mailbox["id"]?.stringValue else { continue }
				let name = mailbox["name"]?.stringValue ?? ""
				let revision = Double(revisions[id] ?? 0)
				let entry: JSONValue = [.string(id), "full", .string(name), "example.com", .string(name), .number(revision)]
				entries.append((id, entry))
			}
			let list = JSONValue.array(entries.sorted { $0.0 < $1.0 }.map { $0.1 })
			return String(decoding: list.encoded(), as: UTF8.self)
		}
	}

	/// The account loses a Kite mailbox (its mail stays on the server, out of reach).
	func removeMailbox(_ id: String) {
		lock.lock()
		defer { lock.unlock() }
		mailboxes.removeAll { $0["id"]?.stringValue == id || $0["parentId"]?.stringValue == id }
		state += 1
	}

	init() {
		let origin = Self.origin
		transport.on("GET", "\(origin)/jmap/session") { request in
			guard request.headers["Authorization"] == "Bearer kite_at_fake_1" else {
				return jsonResponse(401, ["error": "invalid_token"])
			}
			return jsonResponse(
				200,
				[
					"capabilities": [
						JMAP.core: ["maxCallsInRequest": 16, "maxObjectsInGet": 200], JMAP.mail: [:],
					],
					"accounts": ["u1": ["name": "ada@example.com", "isPersonal": true, "isReadOnly": false]],
					"primaryAccounts": [JMAP.mail: "u1"],
					"username": "ada@example.com",
					"apiUrl": "\(origin)/jmap/api",
					"downloadUrl": "\(origin)/jmap/download/{accountId}/{blobId}/{name}?type={type}",
					"state": "s1",
				])
		}
		transport.on("POST", "\(origin)/jmap/api") { [unowned self] request in
			guard request.headers["Authorization"] == "Bearer kite_at_fake_1" else {
				return jsonResponse(401, ["error": "invalid_token"])
			}
			return jsonResponse(200, self.answer(JSONValue.parse(request.body ?? Data()) ?? .null))
		}
	}

	func client() async throws -> JMAPClient {
		try await JMAPClient.connect(
			transport: transport, credentials: StaticCredentials("kite_at_fake_1"), sessionURL: "\(Self.origin)/jmap/session")
	}

	// MARK: Mail

	func addMailbox(_ id: String, _ name: String, roles: [String]) {
		mailboxes.append(["id": .string(id), "name": .string(name), "parentId": .null, "role": .null])
		for (index, role) in roles.enumerated() {
			mailboxes.append([
				"id": .string("\(id)~\(role)"), "name": .string(role.capitalized), "parentId": .string(id),
				"role": .string(role), "sortOrder": .number(Double(index)),
			])
		}
	}

	private func record(_ id: String, _ kind: String) {
		state += 1
		log.append((state, id, kind))
	}

	func addEmail(
		_ id: String, thread: String, mailbox: String, from: (String, String), subject: String, at: Int64,
		seen: Bool = false, text: String? = nil, html: String? = nil
	) {
		lock.lock()
		defer { lock.unlock() }
		let date = ISO8601DateFormatter().string(from: Date(timeIntervalSince1970: TimeInterval(at)))
		emails[id] = [
			"id": .string(id), "threadId": .string(thread), "mailboxIds": .object([mailbox: true]),
			"keywords": seen ? .object(["$seen": true]) : .object([:]),
			"from": [["name": .string(from.0), "email": .string(from.1)]],
			"to": [["name": "Ada Example", "email": "ada@example.com"]], "subject": .string(subject),
			"receivedAt": .string(date), "preview": .string(String((text ?? subject).prefix(80))), "hasAttachment": false,
		]
		bodies[id] = (text, html)
		bump([String(mailbox.split(separator: "~").first ?? "")])
		record(id, "created")
	}

	func update(_ id: String, _ change: (inout [String: JSONValue]) -> Void) {
		lock.lock()
		defer { lock.unlock() }
		guard var object = emails[id]?.objectValue else { return }
		let before = tops(emails[id])
		change(&object)
		emails[id] = .object(object)
		bump(before + tops(.object(object)))
		record(id, "updated")
	}

	func destroy(_ id: String, logged: Bool = true) {
		lock.lock()
		defer { lock.unlock() }
		bump(tops(emails[id]))
		emails[id] = nil
		if logged { record(id, "destroyed") } else { state += 1 }
	}

	// MARK: JMAP

	private func answer(_ request: JSONValue) -> JSONValue {
		lock.lock()
		defer { lock.unlock() }
		apiRequests += 1
		var responses: [JSONValue] = []
		for call in request["methodCalls"]?.arrayValue ?? [] {
			guard let parts = call.arrayValue, parts.count == 3, let name = parts[0].stringValue,
				let id = parts[2].stringValue
			else { continue }
			var args = parts[1].objectValue ?? [:]
			if let reference = args.removeValue(forKey: "#ids") {
				args["ids"] = resolve(reference, responses)
			}
			let result = method(name, args)
			responses.append([.string(result.0), result.1, .string(id)])
		}
		return ["methodResponses": .array(responses), "sessionState": "s1"]
	}

	private func resolve(_ reference: JSONValue, _ responses: [JSONValue]) -> JSONValue {
		guard let callId = reference["resultOf"]?.stringValue, let path = reference["path"]?.stringValue,
			let response = responses.first(where: { $0.arrayValue?[2].stringValue == callId })?.arrayValue?[1]
		else { return [] }
		return response[String(path.dropFirst())] ?? []
	}

	private func method(_ name: String, _ args: [String: JSONValue]) -> (String, JSONValue) {
		switch name {
		case "Mailbox/get":
			return (name, ["accountId": "u1", "state": .string(mailboxState), "list": .array(mailboxes), "notFound": []])
		case "Email/get":
			let ids = args["ids"]?.strings ?? []
			let properties = args["properties"]?.strings ?? []
			var list: [JSONValue] = []
			var notFound: [JSONValue] = []
			for id in ids {
				guard var object = emails[id]?.objectValue else {
					notFound.append(.string(id))
					continue
				}
				if properties.contains("bodyValues") {
					let body = bodies[id] ?? (nil, nil)
					var values: [String: JSONValue] = [:]
					if let text = body.text { values["1"] = ["value": .string(text), "isTruncated": false] }
					if let html = body.html { values["2"] = ["value": .string(html), "isTruncated": false] }
					object["bodyValues"] = .object(values)
					let textPart: JSONValue = ["partId": "1", "type": "text/plain"]
					let htmlPart: JSONValue = ["partId": "2", "type": "text/html"]
					object["textBody"] = body.text == nil ? .array([]) : .array([textPart])
					if body.html == nil {
						object["htmlBody"] = object["textBody"]
					} else {
						object["htmlBody"] = .array([htmlPart])
					}
				}
				list.append(.object(object))
			}
			return (
				name, ["accountId": "u1", "state": .string(String(state)), "list": .array(list), "notFound": .array(notFound)]
			)
		case "Email/query":
			let mailbox = args["filter"]?["inMailbox"]?.stringValue ?? ""
			let position = Int(args["position"]?.intValue ?? 0)
			let limit = Int(args["limit"]?.intValue ?? 100)
			let ids = emails.values
				.filter { $0["mailboxIds"]?[mailbox]?.boolValue == true }
				.sorted { ($0["receivedAt"]?.stringValue ?? "") > ($1["receivedAt"]?.stringValue ?? "") }
				.compactMap { $0["id"]?.stringValue }
			let page = ids.dropFirst(position).prefix(limit)
			return (name, ["accountId": "u1", "ids": .array(page.map(JSONValue.string)), "position": .number(Double(position))])
		case "Email/changes":
			if forgetChanges { return ("error", ["type": "cannotCalculateChanges"]) }
			let since = Int(args["sinceState"]?.stringValue ?? "") ?? 0
			let entries = log.filter { $0.state > since }.prefix(pageSize)
			let until = entries.last?.state ?? state
			var created: [String] = []
			var updated: [String] = []
			var destroyed: [String] = []
			for entry in entries {
				switch entry.kind {
				case "created":
					created.append(entry.id)
				case "updated":
					if !created.contains(entry.id) && !updated.contains(entry.id) { updated.append(entry.id) }
				default:
					if created.contains(entry.id) {
						created.removeAll { $0 == entry.id }
					} else {
						updated.removeAll { $0 == entry.id }
						destroyed.append(entry.id)
					}
				}
			}
			let more = log.contains { $0.state > until }
			return (
				name,
				[
					"accountId": "u1", "oldState": .string(String(since)), "newState": .string(String(more ? until : state)),
					"hasMoreChanges": .bool(more), "created": .array(created.map(JSONValue.string)),
					"updated": .array(updated.map(JSONValue.string)), "destroyed": .array(destroyed.map(JSONValue.string)),
				]
			)
		default:
			return ("error", ["type": "unknownMethod"])
		}
	}
}
