import Foundation
import XCTest

@testable import KiteSpikeCore

/// A clock the tests move.
final class TestClock: @unchecked Sendable {
	private let lock = NSLock()
	private var current = Date(timeIntervalSince1970: 1_797_500_000)

	var now: Date {
		lock.lock()
		defer { lock.unlock() }
		return current
	}

	func advance(_ seconds: TimeInterval) {
		lock.lock()
		defer { lock.unlock() }
		current += seconds
	}
}

/// `cannotCalculateChanges` (a Kite without its change log, a restore): what moved is read again, nothing more,
/// and a full round runs at most every 15 minutes.
final class FallbackTests: XCTestCase {
	var directory: URL!

	override func setUpWithError() throws {
		directory = FileManager.default.temporaryDirectory.appendingPathComponent("kite-fallback-test-\(UUID().uuidString)")
		try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
	}

	override func tearDownWithError() throws {
		try? FileManager.default.removeItem(at: directory)
	}

	func makeKite() -> FakeKite { SyncEngineTests.makeKite() }

	func inbox(_ store: SpikeStore) throws -> [ConversationRow] { try SyncEngineTests.inbox(store) }

	func makeEngine(
		_ kite: FakeKite, clock: TestClock = TestClock(), window: Int = SyncEngine.changeWindow, batch: Int = 500
	)
		async throws -> (SyncEngine, SpikeStore)
	{
		let store = try SpikeStore(path: directory.appendingPathComponent("mail.sqlite").path, kind: .account)
		let engine = SyncEngine(
			client: try await kite.client(), store: store, window: window, reconcileBatch: batch, now: { clock.now }
		) { _ in }
		return (engine, store)
	}

	func list(_ store: SpikeStore, _ jmapId: String) throws -> SyncList {
		try XCTUnwrap(try store.syncLists().first { $0.jmapId == jmapId })
	}

	func queriedLists(_ kite: FakeKite, since request: Int) -> [String] {
		kite.calls.dropFirst(request).flatMap { $0 }.filter { $0.0 == "Email/query" }
			.compactMap { $0.1["filter"]?["inMailbox"]?.stringValue }
	}

	func testRevisionsSayWhichMailboxesMoved() {
		let old = #"[["m1","full","ada","example.com","Ada",4],["m2","full","team","example.com","Team",9]]"#
		let moved = #"[["m1","full","ada","example.com","Ada",5],["m2","full","team","example.com","Team",9]]"#
		XCTAssertEqual(Revisions.compare(old, moved, all: ["m1", "m2"]).changed, ["m1"])
		XCTAssertFalse(Revisions.compare(old, moved, all: ["m1", "m2"]).mailboxes)
		XCTAssertTrue(Revisions.compare(old, old, all: ["m1", "m2"]).isEmpty)
		let renamed = #"[["m1","full","ada","example.com","Ada E.",4],["m2","full","team","example.com","Team",9]]"#
		XCTAssertTrue(Revisions.compare(old, renamed, all: []).mailboxes)
		let opaque = Revisions.compare("s1", "s2", all: ["m1", "m2"])
		XCTAssertEqual(opaque.changed, ["m1", "m2"])
		XCTAssertFalse(opaque.precise)
	}

	func testAPersistingCannotCalculateChangesReadsOnlyWhatMoved() async throws {
		let kite = makeKite()
		let clock = TestClock()
		let (engine, store) = try await makeEngine(kite, clock: clock)
		try await engine.firstSync()
		try store.setListProgress("m1~inbox", fetched: 1_500, complete: false)
		kite.forgetChanges = true

		// Nothing changed: one request a sync, nothing read again, older pages kept.
		for _ in 0..<3 {
			let before = kite.apiCount
			try await engine.changes()
			XCTAssertEqual(kite.apiCount, before + 1)
		}
		XCTAssertEqual(try list(store, "m1~inbox").fetched, 1_500)

		// New mail in the second mailbox: only its lists are read again.
		let before = kite.calls.count
		kite.addEmail(
			"e6", thread: "t6", mailbox: "m2~inbox", from: ("Di Example", "di@example.org"), subject: "New hire",
			at: 1_797_100_000)
		try await engine.changes()
		let lists = queriedLists(kite, since: before)
		XCTAssertFalse(lists.isEmpty)
		XCTAssertTrue(lists.allSatisfy { $0.hasPrefix("m2~") }, "\(lists)")
		XCTAssertEqual(try inbox(store).first?.subject, "New hire")
		XCTAssertEqual(try list(store, "m1~inbox").fetched, 1_500)
		let reconciling = await engine.reconciling
		XCTAssertFalse(reconciling)

		// And the next sync, with nothing new, reads nothing again.
		let after = kite.apiCount
		try await engine.changes()
		XCTAssertEqual(kite.apiCount, after + 1)
	}

	func testAnOpaqueStateRunsAFullCheckAtMostEveryFifteenMinutes() async throws {
		let kite = makeKite()
		kite.stateStyle = .opaque
		let clock = TestClock()
		let (engine, store) = try await makeEngine(kite, clock: clock)
		try await engine.firstSync()
		try store.setListProgress("m1~inbox", fetched: 1_500, complete: false)
		kite.forgetChanges = true

		kite.destroy("e4", logged: false)
		try await engine.changes()
		XCTAssertFalse(try store.heldMessageIds().contains("e4"), "the first full check runs")
		XCTAssertEqual(try list(store, "m1~inbox").fetched, 1_500, "reading the newest page again keeps older pages")

		kite.destroy("e2", logged: false)
		let emailState = try store.syncValue(SyncEngine.emailState)
		for _ in 0..<3 {
			clock.advance(60)
			let before = kite.apiCount
			try await engine.changes()
			XCTAssertEqual(kite.apiCount, before + 1, "within 15 minutes nothing is read again")
		}
		XCTAssertTrue(try store.heldMessageIds().contains("e2"))
		XCTAssertEqual(try store.syncValue(SyncEngine.emailState), emailState, "the stored state is kept")

		clock.advance(SyncEngine.fullCheckInterval)
		try await engine.changes()
		XCTAssertFalse(try store.heldMessageIds().contains("e2"), "after 15 minutes the next full check runs")
	}

	func testTheRoundOfChecksGoesOnInBatches() async throws {
		let kite = makeKite()
		let clock = TestClock()
		let (engine, store) = try await makeEngine(kite, clock: clock, window: 1, batch: 1)
		try await engine.firstSync()
		kite.addEmail(
			"e0", thread: "t0", mailbox: "m1~inbox", from: ("Fay Example", "fay@example.com"), subject: "Old note",
			at: 1_796_000_000)
		try await engine.changes()
		XCTAssertEqual(try store.heldMessageIds().count, 5)
		kite.forgetChanges = true
		kite.destroy("e1", logged: false)
		kite.destroy("e0", logged: false)

		// The window holds the newest message; one held message past it is checked per sync.
		try await engine.changes()
		var reconciling = await engine.reconciling
		XCTAssertTrue(reconciling)
		XCTAssertFalse(try store.heldMessageIds().contains("e1"))
		XCTAssertTrue(try store.heldMessageIds().contains("e0"))

		try await engine.changes()
		reconciling = await engine.reconciling
		XCTAssertFalse(try store.heldMessageIds().contains("e0"))
		try await engine.changes()
		reconciling = await engine.reconciling
		XCTAssertFalse(reconciling, "every list was checked")
		XCTAssertNil(try store.syncValue(SyncEngine.reconcileFrom))
	}

	func testALostMailboxTakesItsMail() async throws {
		let kite = makeKite()
		let (engine, store) = try await makeEngine(kite)
		try await engine.firstSync()
		kite.removeMailbox("m2")
		try await engine.changes()
		XCTAssertEqual(try store.mailboxes().map(\.address), ["ada@example.com"])
		XCTAssertEqual(try inbox(store).map(\.subject), ["Re: Lunch on Friday"])
		XCTAssertTrue(try store.search("invoice", mailboxId: nil).isEmpty)
		XCTAssertFalse(try store.heldMessageIds().contains("e4"))
	}

	func testAMoveToAnOwnFolderTakesTheMessageOut() async throws {
		let kite = makeKite()
		let (engine, store) = try await makeEngine(kite)
		try await engine.firstSync()
		kite.update("e4") { $0["mailboxIds"] = ["m2~f~receipts": true] }
		try await engine.changes()
		XCTAssertEqual(try inbox(store).map(\.subject), ["Re: Lunch on Friday"])
		XCTAssertFalse(try store.heldMessageIds().contains("e4"))
	}
}

final class AccountFilesTests: XCTestCase {
	func testSignOutAndLaunchRemoveAccountFolders() throws {
		let directory = FileManager.default.temporaryDirectory.appendingPathComponent("kite-files-\(UUID().uuidString)")
		defer { try? FileManager.default.removeItem(at: directory) }
		let kept = AccountRecord(server: "https://kite.example.com", username: "ada@example.com", addedAt: 1)
		let signedOut = AccountRecord(server: "https://kite.example.com", username: "bo@example.com", addedAt: 1)
		let left = AccountRecord(server: "https://mail.example.org", username: "cy@example.org", addedAt: 1)
		for record in [kept, signedOut, left] {
			let folder = directory.appendingPathComponent(record.id)
			try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
			try Data("mail".utf8).write(to: folder.appendingPathComponent("mail.sqlite"))
		}
		try FileManager.default.createDirectory(
			at: directory.appendingPathComponent("not-an-account"), withIntermediateDirectories: true)
		try Data().write(to: directory.appendingPathComponent("spike.sqlite"))

		try AccountFiles.remove(signedOut, in: directory)
		XCTAssertFalse(FileManager.default.fileExists(atPath: directory.appendingPathComponent(signedOut.id).path))
		XCTAssertNoThrow(try AccountFiles.remove(signedOut, in: directory), "removing twice is fine")

		XCTAssertEqual(AccountFiles.removeOrphans(keeping: [kept], in: directory), [left.id])
		let names = Set(try FileManager.default.contentsOfDirectory(atPath: directory.path))
		XCTAssertEqual(names, [kept.id, "not-an-account", "spike.sqlite"])
	}

	func testADamagedAccountListRemovesNothing() throws {
		let directory = FileManager.default.temporaryDirectory.appendingPathComponent("kite-files-\(UUID().uuidString)")
		defer { try? FileManager.default.removeItem(at: directory) }
		let record = AccountRecord(server: "https://kite.example.com", username: "ada@example.com", addedAt: 1)
		let other = AccountRecord(server: "https://kite.example.com", username: "bo@example.com", addedAt: 1)
		for account in [record, other] {
			try FileManager.default.createDirectory(
				at: directory.appendingPathComponent(account.id), withIntermediateDirectories: true)
		}
		let file = directory.appendingPathComponent("accounts.json")

		try Data("{\"accounts\": [".utf8).write(to: file)
		XCTAssertThrowsError(try AccountFiles.removeOrphans(listedIn: file, in: directory))
		XCTAssertEqual(AccountList.load(from: file), [], "the app itself reads a damaged list as no account")
		for account in [record, other] {
			XCTAssertTrue(FileManager.default.fileExists(atPath: directory.appendingPathComponent(account.id).path))
		}

		try AccountList.save([record], to: file)
		XCTAssertEqual(try AccountFiles.removeOrphans(listedIn: file, in: directory), [other.id])

		try FileManager.default.removeItem(at: file)
		XCTAssertEqual(try AccountFiles.removeOrphans(listedIn: file, in: directory), [record.id], "no list: no accounts")
	}
}

final class RefreshAndReaderTests: XCTestCase {
	func testARefreshWithoutARefreshTokenKeepsTheOldOne() async throws {
		let server = FakeTransport()
		let url = "\(FakeKite.origin)/api/oauth/token"
		server.on("POST", url) { _ in jsonResponse(200, ["access_token": "kite_at_fake_3", "expires_in": 60]) }
		let tokens = try await OAuthClient(transport: server).refresh(
			tokenEndpoint: url, clientId: "c", resource: "\(FakeKite.origin)/app", refreshToken: "kite_rt_fake_1", now: 10)
		XCTAssertEqual(tokens.accessToken, "kite_at_fake_3")
		XCTAssertEqual(tokens.refreshToken, "kite_rt_fake_1")
		XCTAssertEqual(tokens.expiresAt, 70)
	}

	func testTheReaderLoadsOnlyItsOwnDocuments() {
		XCTAssertTrue(ReaderPolicy.allows(url: URL(string: "about:blank"), mainFrame: true, linkActivated: false))
		XCTAssertFalse(ReaderPolicy.allows(url: URL(string: "about:blank"), mainFrame: false, linkActivated: false))
		XCTAssertFalse(ReaderPolicy.allows(url: URL(string: "about:blank"), mainFrame: true, linkActivated: true))
		XCTAssertFalse(
			ReaderPolicy.allows(url: URL(string: "https://example.com/refresh"), mainFrame: true, linkActivated: false))
		XCTAssertFalse(ReaderPolicy.allows(url: URL(string: "data:text/html,x"), mainFrame: true, linkActivated: false))
		XCTAssertFalse(ReaderPolicy.allows(url: nil, mainFrame: true, linkActivated: false))
	}
}

// MARK: Realtime

/// Scripted connections: each attempt takes the next step.
final class ScriptedConnector: RealtimeConnector, @unchecked Sendable {
	enum Step {
		case refuse
		case fail
		/// Open, deliver these messages, then lose the connection.
		case open([String])
	}

	private let lock = NSLock()
	private var steps: [Step]
	private(set) var tokens: [String] = []
	var onAttempt: ((Int) -> Void)?

	init(_ steps: [Step]) { self.steps = steps }

	func connect(url: URL, token: String) async throws -> RealtimeConnection {
		let (step, attempt): (Step, Int) = {
			lock.lock()
			defer { lock.unlock() }
			tokens.append(token)
			return (steps.isEmpty ? .fail : steps.removeFirst(), tokens.count)
		}()
		onAttempt?(attempt)
		switch step {
		case .refuse: throw RealtimeConnectError.refused
		case .fail: throw RealtimeConnectError.failed("unreachable")
		case .open(let messages): return ScriptedConnection(messages)
		}
	}
}

final class ScriptedConnection: RealtimeConnection, @unchecked Sendable {
	private let lock = NSLock()
	private var messages: [String]

	init(_ messages: [String]) { self.messages = messages }

	func send(_ text: String) async throws {}

	func receive() async throws -> String? {
		let next: String? = {
			lock.lock()
			defer { lock.unlock() }
			return messages.isEmpty ? nil : messages.removeFirst()
		}()
		guard let next else { throw RealtimeConnectError.failed("closed") }
		return next
	}

	func close() {}
}

/// A connection whose receive waits until it is closed, as a quiet WebSocket does (cancelling the task does not end it).
final class QuietConnection: RealtimeConnection, @unchecked Sendable {
	private let lock = NSLock()
	private var waiting: CheckedContinuation<String?, Error>?
	private var isClosed = false
	let closed: XCTestExpectation

	init(closed: XCTestExpectation) { self.closed = closed }

	func send(_ text: String) async throws {}

	func receive() async throws -> String? {
		try await withCheckedThrowingContinuation { continuation in
			lock.lock()
			if isClosed {
				lock.unlock()
				continuation.resume(throwing: RealtimeConnectError.failed("closed"))
				return
			}
			waiting = continuation
			lock.unlock()
		}
	}

	func close() {
		lock.lock()
		let first = !isClosed
		isClosed = true
		let pending = waiting
		waiting = nil
		lock.unlock()
		pending?.resume(throwing: RealtimeConnectError.failed("closed"))
		if first { closed.fulfill() }
	}
}

struct QuietConnector: RealtimeConnector {
	let connection: QuietConnection
	func connect(url: URL, token: String) async throws -> RealtimeConnection { connection }
}

/// Hands out `kite_at_fake_1`, then `kite_at_fake_2` once refreshed; counts refreshes.
actor CountingCredentials: CredentialProvider {
	private(set) var refreshes = 0
	private var token = "kite_at_fake_1"

	func accessToken() async throws -> String { token }

	func refreshAfterRejection(_ rejected: String) async throws -> String {
		refreshes += 1
		token = "kite_at_fake_2"
		return token
	}
}

final class Recorder: @unchecked Sendable {
	private let lock = NSLock()
	private var items: [String] = []

	func add(_ item: String) {
		lock.lock()
		defer { lock.unlock() }
		items.append(item)
	}

	var all: [String] {
		lock.lock()
		defer { lock.unlock() }
		return items
	}
}

final class RealtimeSocketTests: XCTestCase {
	func testStopClosesTheOpenConnection() async throws {
		let closed = expectation(description: "the open connection is closed")
		let open = expectation(description: "the socket is open")
		let connection = QuietConnection(closed: closed)
		let events = Recorder()
		let socket = try XCTUnwrap(
			RealtimeSocket(
				origin: FakeKite.origin, credentials: StaticCredentials("kite_at_fake_1"),
				connector: QuietConnector(connection: connection), sleep: { _ in },
				onSignal: { _ in },
				onLive: { live in
					events.add("live \(live)")
					if live { open.fulfill() }
				}))
		socket.start()
		await fulfillment(of: [open], timeout: 5)
		socket.stop()
		await fulfillment(of: [closed], timeout: 5)
	}

	func testRefusedTokenRefreshesOnceThenReconnectsWithBackoff() async throws {
		let connector = ScriptedConnector([
			.refuse, .open([#"{"type":"new_message","messageId":"e9"}"#, "pong"]), .fail, .fail, .refuse, .refuse,
		])
		let credentials = CountingCredentials()
		let events = Recorder()
		let attempts = expectation(description: "seven connection attempts")
		connector.onAttempt = { if $0 == 7 { attempts.fulfill() } }
		let socket = try XCTUnwrap(
			RealtimeSocket(
				origin: FakeKite.origin, credentials: credentials, connector: connector,
				sleep: { duration in events.add("sleep \(duration.components.seconds)") },
				onSignal: { _ in events.add("signal") }, onLive: { events.add("live \($0)") }))
		socket.start()
		await fulfillment(of: [attempts], timeout: 5)
		socket.stop()

		XCTAssertEqual(Array(connector.tokens.prefix(2)), ["kite_at_fake_1", "kite_at_fake_2"])
		let refreshes = await credentials.refreshes
		XCTAssertEqual(refreshes, 1, "a refused fresh token is not refreshed again")
		XCTAssertEqual(
			Array(events.all.prefix(8)),
			[
				"live true", "signal", "live false",
				// Lost after it was open: from 2 s again, then doubling.
				"sleep 2", "sleep 4", "sleep 8",
				// Refused again with the refreshed token: no second refresh, the wait goes on doubling.
				"sleep 16", "sleep 32",
			])
	}
}
