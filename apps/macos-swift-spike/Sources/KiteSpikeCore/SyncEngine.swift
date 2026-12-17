import Foundation

/// What the window hears from the sync.
public enum SyncEvent: Sendable {
	/// Mailboxes, lists or counts changed in the store.
	case changed
	/// Bodies arrived for these threads (a reader showing one of them draws it again).
	case bodies(Set<Int64>)
	case status(SyncStatus)
}

public struct SyncStatus: Sendable, Equatable {
	public var syncing = false
	/// The first sync has not finished yet (the lists are still filling).
	public var firstSync = false
	/// The realtime socket is open: new mail is announced, not polled.
	public var live = false
	public var lastSynced: Date?
	/// The last sync failed and is tried again after a pause.
	public var problem: String?
	/// The sign-in is over; the person signs in again.
	public var signedOut: String?

	public init() {}
}

/// The sync engine, ported from the Rust app's `kite_core::sync` (mail only, read only): it runs on its own task and
/// writes into the account's store, which the window only reads.
///
/// - The first sync asks for the mailboxes, then the newest 100 conversations of every list, Inbox lists first, so the
///   list paints after the second request. Older mail, up to `offlineMessages` per list, and the bodies of the newest
///   `prefetchBodies` messages follow in the background, one request at a time between other work.
/// - Changes come from `Email/changes` from the state the store holds, with an `Email/get` of what was created and
///   updated (back-references, one round trip) and the Mailbox list beside them, page after page while
///   `hasMoreChanges`. A state is opaque to the app.
/// - When Kite cannot go on from the state (`cannotCalculateChanges`), every list's newest 200 are read again without
///   dropping what is held, and every held message is checked by id (gone ones are taken out).
/// - A failed request waits its backoff (5 s, doubling to 5 minutes); a sign-in that is over stops the engine.
public actor SyncEngine {
	public static let firstPage = 100
	public static let page = 200
	public static let offlineMessages: Int64 = 2_000
	public static let prefetchBodies = 500
	public static let bodyBatch = 50
	public static let pollInterval: Duration = .seconds(60)
	static let emailState = "email_state"
	static let mailboxState = "mailbox_state"

	public enum Command: Sendable {
		/// Sync now (asked at this time: a sync finished since then answers it).
		case sync(ContinuousClock.Instant)
		/// The poll's minute: a sync unless the socket is open.
		case tick
		/// The realtime socket opened or closed.
		case live(Bool)
		/// One step of background work (older mail, bodies).
		case work
		case stop
	}

	public nonisolated let client: JMAPClient
	public nonisolated let store: SpikeStore
	private nonisolated let onEvent: @Sendable (SyncEvent) -> Void
	private nonisolated let commands: AsyncStream<Command>
	private nonisolated let continuation: AsyncStream<Command>.Continuation
	private var status = SyncStatus()
	private var lastFinished: ContinuousClock.Instant?
	private var backoff: Duration = .seconds(5)
	private var retryPending = false
	private var workPending = false
	private var stopped = false
	private var ticker: Task<Void, Never>?

	public init(client: JMAPClient, store: SpikeStore, onEvent: @escaping @Sendable (SyncEvent) -> Void) {
		self.client = client
		self.store = store
		self.onEvent = onEvent
		let stream = AsyncStream.makeStream(of: Command.self)
		commands = stream.stream
		continuation = stream.continuation
	}

	public nonisolated func send(_ command: Command) {
		continuation.yield(command)
	}

	public nonisolated func syncNow() {
		send(.sync(ContinuousClock.now))
	}

	/// Runs until `.stop` or a sign-in that is over. Starts with a sync.
	public func run() async {
		let continuation = continuation
		ticker = Task {
			while !Task.isCancelled {
				try? await Task.sleep(for: SyncEngine.pollInterval)
				continuation.yield(.tick)
			}
		}
		syncNow()
		for await command in commands {
			if stopped { break }
			switch command {
			case .stop:
				stopped = true
			case .sync(let asked):
				if let lastFinished, lastFinished > asked { continue }
				retryPending = false
				await runSync()
			case .tick:
				if !status.live && !retryPending { await runSync() }
			case .live(let open):
				status.live = open
				publish()
				// Whatever changed while it was closed was not announced.
				if open && !retryPending { await runSync() }
			case .work:
				workPending = false
				await workStep()
			}
			if stopped { break }
		}
		ticker?.cancel()
		continuation.finish()
	}

	private func publish() {
		onEvent(.status(status))
	}

	private func runSync() async {
		status.syncing = true
		publish()
		do {
			if try store.syncValue(Self.emailState) == nil || store.syncValue(Self.mailboxState) == nil {
				status.firstSync = true
				publish()
				try await firstSync()
			} else {
				try await changes()
			}
			status.syncing = false
			status.firstSync = false
			status.problem = nil
			status.lastSynced = Date()
			backoff = .seconds(5)
			lastFinished = ContinuousClock.now
			publish()
			scheduleWork()
		} catch {
			fail(error)
		}
	}

	private func fail(_ error: Error) {
		status.syncing = false
		if let detail = (error as? JMAPError)?.signedOut ?? (error as? AuthError).flatMap(Self.signedOutDetail) {
			status.signedOut = detail
			status.problem = nil
			stopped = true
			publish()
			return
		}
		status.problem = error.localizedDescription
		publish()
		guard !retryPending else { return }
		retryPending = true
		let wait = backoff
		backoff = min(backoff * 2, .seconds(300))
		let continuation = continuation
		Task {
			try? await Task.sleep(for: wait)
			continuation.yield(.sync(ContinuousClock.now))
		}
	}

	private static func signedOutDetail(_ error: AuthError) -> String? {
		if case .signedOut(let detail) = error { return detail }
		return nil
	}

	private func scheduleWork() {
		guard !workPending, !stopped else { return }
		workPending = true
		send(.work)
	}

	// MARK: Mail's first sync and its changes

	struct MailboxRead {
		var mailboxes: [JMAPMailbox]
		var mailboxState: String
		var emailState: String
	}

	static func mailboxCalls() -> [JMAPCall] {
		[
			JMAPCall("Mailbox/get", ["ids": .null, "properties": JMAPMailbox.properties], id: "m"),
			JMAPCall("Email/get", ["ids": [], "properties": ["id"]], id: "e"),
		]
	}

	static func mailboxRead(_ answers: [JMAPAnswer]) throws -> MailboxRead {
		let mailbox = try expectAnswer(answers, id: "m", method: "Mailbox/get")
		let email = try expectAnswer(answers, id: "e", method: "Email/get")
		return MailboxRead(
			mailboxes: mailbox.list.compactMap(JMAPMailbox.parse), mailboxState: mailbox.text("state") ?? "",
			emailState: email.text("state") ?? "")
	}

	private var listsPerRequest: Int { max(1, min(16, client.session.maxCalls / 2)) }

	/// Reads a page of each list (`position`, `limit`), as many lists per request as allowed, and stores each request's
	/// pages as they arrive. Returns how many ids each list's query answered.
	@discardableResult
	func readPages(_ requests: [(list: SyncList, position: Int64, limit: Int)]) async throws -> [String: Int] {
		var counts: [String: Int] = [:]
		var start = 0
		while start < requests.count {
			let chunk = Array(requests[start..<min(start + listsPerRequest, requests.count)])
			start += listsPerRequest
			var calls: [JMAPCall] = []
			for (index, request) in chunk.enumerated() {
				calls.append(
					JMAPCall(
						"Email/query",
						[
							"filter": ["inMailbox": .string(request.list.jmapId)],
							"sort": [["property": "receivedAt", "isAscending": false]],
							"position": .number(Double(request.position)), "limit": .number(Double(request.limit)),
						], id: "q\(index)"))
				calls.append(
					JMAPCall(
						"Email/get",
						["#ids": JMAPCall.resultOf("q\(index)", "Email/query"), "properties": EmailSummary.properties],
						id: "g\(index)"))
			}
			let answers = try await client.call(calls)
			var emails: [EmailSummary] = []
			for (index, request) in chunk.enumerated() {
				let query = try expectAnswer(answers, id: "q\(index)", method: "Email/query")
				let get = try expectAnswer(answers, id: "g\(index)", method: "Email/get")
				counts[request.list.jmapId] = query.strings("ids").count
				emails += get.list.compactMap(EmailSummary.parse)
			}
			try store.applySummaries(emails)
			for request in chunk {
				let read = Int64(counts[request.list.jmapId] ?? 0)
				let fetched = request.position + read
				try store.setListProgress(
					request.list.jmapId, fetched: fetched,
					complete: read < Int64(request.limit) || fetched >= Self.offlineMessages)
			}
			onEvent(.changed)
		}
		return counts
	}

	func firstSync() async throws {
		let read = try Self.mailboxRead(try await client.call(Self.mailboxCalls()))
		try store.applyMailboxes(read.mailboxes)
		onEvent(.changed)
		let lists = try store.syncLists()
		try await readPages(lists.map { (list: $0, position: 0, limit: Self.firstPage) })
		try store.setSyncValue(Self.emailState, read.emailState)
		try store.setSyncValue(Self.mailboxState, read.mailboxState)
	}

	func changeCalls(_ state: String) -> [JMAPCall] {
		let most = min(max(client.session.maxObjectsInGet, 1), 500)
		func get(_ path: String, _ id: String) -> JMAPCall {
			JMAPCall(
				"Email/get",
				["#ids": JMAPCall.resultOf("c", "Email/changes", path: path), "properties": EmailSummary.properties], id: id)
		}
		return [
			JMAPCall("Email/changes", ["sinceState": .string(state), "maxChanges": .number(Double(most))], id: "c"),
			get("/created", "gc"), get("/updated", "gu"),
		]
	}

	func changes() async throws {
		var state = try store.syncValue(Self.emailState) ?? ""
		var answers = try await client.call(changeCalls(state) + Self.mailboxCalls())
		let read = try Self.mailboxRead(answers)
		try store.applyMailboxes(read.mailboxes)
		while true {
			switch try methodAnswer(answers, id: "c", method: "Email/changes") {
			case .failure(let failure) where failure.type == "cannotCalculateChanges":
				try await fullCheck(read)
				try store.setSyncValue(Self.mailboxState, read.mailboxState)
				onEvent(.changed)
				return
			case .failure(let failure):
				throw JMAPError.protocolError("Email/changes failed: \(failure.type)")
			case .success(let changes):
				let created = try expectAnswer(answers, id: "gc", method: "Email/get")
				let updated = try expectAnswer(answers, id: "gu", method: "Email/get")
				let emails = (created.list + updated.list).compactMap(EmailSummary.parse)
				try store.applySummaries(emails)
				try store.removeMessages(
					jmapIds: changes.strings("destroyed") + created.strings("notFound") + updated.strings("notFound"))
				let newState = changes.text("newState") ?? state
				try store.setSyncValue(Self.emailState, newState)
				onEvent(.changed)
				guard changes.args["hasMoreChanges"]?.boolValue == true else {
					try store.setSyncValue(Self.mailboxState, read.mailboxState)
					return
				}
				// More to come from the same state would ask the same page forever.
				if newState == state {
					throw JMAPError.protocolError("Email/changes has more changes but stays at state \(newState)")
				}
				state = newState
				answers = try await client.call(changeCalls(state))
			}
		}
	}

	/// After a gap in the change log: every list's newest page again, then every held message checked by id.
	func fullCheck(_ read: MailboxRead) async throws {
		let lists = try store.syncLists()
		try await readPages(lists.map { (list: $0, position: 0, limit: Self.page) })
		let held = try store.heldMessageIds()
		let most = min(max(client.session.maxObjectsInGet, 1), 500)
		var start = 0
		while start < held.count {
			let chunk = Array(held[start..<min(start + most, held.count)])
			start += most
			let answers = try await client.call([
				JMAPCall(
					"Email/get", ["ids": .array(chunk.map(JSONValue.string)), "properties": EmailSummary.properties],
					id: "g")
			])
			let get = try expectAnswer(answers, id: "g", method: "Email/get")
			try store.applySummaries(get.list.compactMap(EmailSummary.parse))
			try store.removeMessages(jmapIds: get.strings("notFound"))
		}
		try store.setSyncValue(Self.emailState, read.emailState)
	}

	// MARK: Background work

	/// One request of background work: the next pages of lists not yet filled, else a batch of bodies of the newest
	/// messages. Schedules the next step while there is more.
	func workStep() async {
		do {
			let open = try store.syncLists().filter { !$0.complete && $0.fetched < Self.offlineMessages }
			if !open.isEmpty {
				let chunk = open.prefix(listsPerRequest).map { list in
					(list: list, position: list.fetched, limit: Int(min(Int64(Self.page), Self.offlineMessages - list.fetched)))
				}
				try await readPages(chunk)
				scheduleWork()
				return
			}
			let missing = try store.messagesWithoutBody(limit: Self.bodyBatch, within: Self.prefetchBodies)
			if !missing.isEmpty {
				try await fetchBodies(missing)
				scheduleWork()
			}
		} catch {
			// Background work stops here; the next sync starts it again.
			FileHandle.standardError.write(Data("kite-sync: background step failed: \(error.localizedDescription)\n".utf8))
		}
	}

	/// Fetches bodies (at most `bodyBatch` per request) and stores them. Callable at any time, also while a sync runs:
	/// it only writes bodies. Messages the server no longer has are taken out.
	public nonisolated func fetchBodies(_ ids: [String]) async throws {
		var start = 0
		while start < ids.count {
			let chunk = Array(ids[start..<min(start + Self.bodyBatch, ids.count)])
			start += Self.bodyBatch
			let answers = try await client.call([JMAPCall("Email/get", EmailBody.getArgs(chunk), id: "b")])
			let get = try expectAnswer(answers, id: "b", method: "Email/get")
			let bodies = get.list.compactMap(EmailBody.parse)
			try store.applyBodies(bodies)
			let gone = get.strings("notFound")
			if !gone.isEmpty {
				try store.removeMessages(jmapIds: gone)
				onEvent(.changed)
			}
			onEvent(.bodies(try store.threadIds(jmapIds: bodies.map(\.id))))
		}
	}
}
