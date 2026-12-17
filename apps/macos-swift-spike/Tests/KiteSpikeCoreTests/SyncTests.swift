import Foundation
import XCTest

@testable import KiteSpikeCore

/// Sign-in, the JMAP client and the sync engine against an in-memory fake Kite (no network, no Keychain).
final class SignInTests: XCTestCase {
	func testAddressesBecomeOrigins() throws {
		XCTAssertEqual(try ServerAddress.normalize("kite.example.com"), "https://kite.example.com")
		XCTAssertEqual(try ServerAddress.normalize(" https://KITE.example.com/inbox?x=1 "), "https://kite.example.com")
		XCTAssertEqual(try ServerAddress.normalize("https://kite.example.com:8443/"), "https://kite.example.com:8443")
		XCTAssertEqual(try ServerAddress.normalize("https://kite.example.com:443"), "https://kite.example.com")
		XCTAssertEqual(try ServerAddress.normalize("http://localhost:3000"), "http://localhost:3000")
		XCTAssertThrowsError(try ServerAddress.normalize("http://kite.example.com"))
		XCTAssertThrowsError(try ServerAddress.normalize("ftp://kite.example.com"))
		XCTAssertThrowsError(try ServerAddress.normalize("https://me:pw@kite.example.com"))
		XCTAssertThrowsError(try ServerAddress.normalize("   "))

		XCTAssertEqual(
			try ServerAddress.candidates("ada@example.com"), ["https://example.com", "https://mail.example.com"])
		XCTAssertEqual(try ServerAddress.candidates(" ada@mail.example.com "), ["https://mail.example.com"])
		XCTAssertEqual(try ServerAddress.candidates("kite.example.com/inbox"), ["https://kite.example.com"])
		XCTAssertThrowsError(try ServerAddress.candidates("@example.com"))
	}

	func testThePKCEChallengeIsRFC7636s() {
		let pkce = PKCE(verifier: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")
		XCTAssertEqual(pkce.challenge, "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM")
		XCTAssertEqual(PKCE().verifier.count, 43)
		XCTAssertFalse("\(pkce)".contains(pkce.verifier))
	}

	static func kiteServer() -> FakeTransport {
		let origin = FakeKite.origin
		let server = FakeTransport()
		server.on("GET", "\(origin)/.well-known/oauth-protected-resource/app") { _ in
			jsonResponse(
				200,
				[
					"resource": .string("\(origin)/app"), "authorization_servers": [.string(origin)],
					"scopes_supported": ["mail:read", "mail:organize", "mail:send"],
				])
		}
		server.on("GET", "\(origin)/.well-known/oauth-authorization-server") { _ in
			jsonResponse(
				200,
				[
					"issuer": .string(origin), "authorization_endpoint": .string("\(origin)/oauth/authorize"),
					"token_endpoint": .string("\(origin)/api/oauth/token"),
					"registration_endpoint": .string("\(origin)/api/oauth/register"),
					"revocation_endpoint": .string("\(origin)/api/oauth/revoke"), "code_challenge_methods_supported": ["S256"],
				])
		}
		server.on("POST", "\(origin)/api/oauth/register") { request in
			let body = JSONValue.parse(request.body ?? Data())
			XCTAssertEqual(body?["redirect_uris"], [.string(KiteOAuth.redirectURI)])
			XCTAssertEqual(body?["token_endpoint_auth_method"], "none")
			return jsonResponse(201, ["client_id": "client-1"])
		}
		return server
	}

	func testTheWholeSignIn() async throws {
		let server = Self.kiteServer()
		server.on("POST", "\(FakeKite.origin)/api/oauth/token") { request in
			let fields = request.formFields
			XCTAssertEqual(fields["grant_type"], "authorization_code")
			XCTAssertEqual(fields["code"], "the-code")
			XCTAssertEqual(fields["redirect_uri"], KiteOAuth.redirectURI)
			XCTAssertEqual(fields["resource"], "https://kite.example.com/app")
			XCTAssertEqual(fields["code_verifier"]?.count, 43)
			return jsonResponse(
				200,
				[
					"access_token": "kite_at_fake_1", "refresh_token": "kite_rt_fake_1", "expires_in": 3600,
					"scope": "mail:read", "token_type": "Bearer",
				])
		}
		let oauth = OAuthClient(transport: server)
		let info = try await oauth.discover(candidates: try ServerAddress.candidates("ada@kite.example.com"))
		XCTAssertEqual(info.issuer, FakeKite.origin)
		XCTAssertEqual(info.sessionURL, "https://kite.example.com/jmap/session")
		let clientId = try await oauth.registerClient(info)
		XCTAssertEqual(clientId, "client-1")

		let request = try AuthorizationRequest(info: info, clientId: clientId)
		let components = try XCTUnwrap(URLComponents(url: request.url, resolvingAgainstBaseURL: false))
		var query: [String: String] = [:]
		for item in components.queryItems ?? [] { query[item.name] = item.value }
		XCTAssertEqual(components.path, "/oauth/authorize")
		XCTAssertEqual(query["code_challenge_method"], "S256")
		XCTAssertEqual(query["code_challenge"], request.pkce.challenge)
		XCTAssertEqual(query["resource"], "https://kite.example.com/app")
		XCTAssertEqual(query["scope"], "mail:read")
		XCTAssertEqual(query["redirect_uri"], KiteOAuth.redirectURI)

		let iss = "iss=https%3A%2F%2Fkite.example.com"
		let callback = try XCTUnwrap(URL(string: "\(KiteOAuth.redirectURI)?code=the-code&state=\(request.state)&\(iss)"))
		let code = try request.code(fromCallback: callback, info: info)
		let tokens = try await oauth.exchangeCode(code, request: request, info: info, now: 1_000)
		XCTAssertEqual(tokens.accessToken, "kite_at_fake_1")
		XCTAssertEqual(tokens.expiresAt, 4_600)
		XCTAssertTrue(tokens.hasScope("mail:read"))
		XCTAssertFalse(tokens.accessExpired(now: 4_500))
		XCTAssertTrue(tokens.accessExpired(now: 4_541))
		XCTAssertFalse("\(tokens)".contains("kite_at"))
	}

	func testCallbacksMustBeOurs() async throws {
		let info = try await OAuthClient(transport: Self.kiteServer()).discover(origin: FakeKite.origin)
		let request = try AuthorizationRequest(info: info, clientId: "c", state: "s1", pkce: PKCE(verifier: String(repeating: "v", count: 43)))
		let iss = "iss=https%3A%2F%2Fkite.example.com"
		func code(_ text: String) throws -> String { try request.code(fromCallback: URL(string: text)!, info: info) }
		let scheme = KiteOAuth.callbackScheme
		XCTAssertThrowsError(try code("\(scheme):/oauth?code=x&state=s2&\(iss)")) {
			XCTAssertEqual($0 as? SignInError, .mismatch("state"))
		}
		XCTAssertThrowsError(try code("\(scheme):/oauth?code=x&state=s1&iss=https%3A%2F%2Fevil.example.com")) {
			XCTAssertEqual($0 as? SignInError, .mismatch("issuer"))
		}
		XCTAssertThrowsError(try code("\(scheme):/oauth?error=access_denied&state=s1&\(iss)")) {
			XCTAssertEqual($0 as? SignInError, .denied)
		}
		XCTAssertEqual(try code("\(scheme):/oauth?code=x&state=s1&\(iss)"), "x")
		for other in [
			"other.app:/oauth?code=x&state=s1&\(iss)", "\(scheme):/oauthx?code=x&state=s1&\(iss)",
			"\(scheme)://evil/oauth?code=x&state=s1&\(iss)",
		] {
			XCTAssertThrowsError(try code(other)) { XCTAssertEqual($0 as? SignInError, .mismatch("another redirect")) }
		}
	}

	func testDiscoveryRefusesMetadataPointingElsewhere() async {
		let server = Self.kiteServer()
		server.on("GET", "\(FakeKite.origin)/.well-known/oauth-protected-resource/app") { _ in
			jsonResponse(
				200,
				[
					"resource": "https://evil.example.net/app", "authorization_servers": ["https://evil.example.net"],
					"scopes_supported": ["mail:read"],
				])
		}
		do {
			_ = try await OAuthClient(transport: server).discover(origin: FakeKite.origin)
			XCTFail("discovery should refuse")
		} catch {
			guard case SignInError.notKite = error else { return XCTFail("\(error)") }
		}
	}

	func testCredentialsRefreshOnceAndKeepTheNewPair() async throws {
		let server = FakeTransport()
		let url = "\(FakeKite.origin)/api/oauth/token"
		server.on("POST", url) { request in
			XCTAssertEqual(request.formFields["refresh_token"], "kite_rt_fake_1")
			return jsonResponse(
				200, ["access_token": "kite_at_fake_2", "refresh_token": "kite_rt_fake_2", "expires_in": 3600, "scope": "mail:read"])
		}
		let secrets = MemorySecretStore()
		let stored = StoredCredentials(
			clientId: "c", tokenEndpoint: url, revocationEndpoint: nil, resource: "\(FakeKite.origin)/app",
			tokens: Tokens(accessToken: "kite_at_fake_1", refreshToken: "kite_rt_fake_1", expiresAt: 100, scopes: ["mail:read"]))
		let credentials = OAuthCredentials(
			client: OAuthClient(transport: server), secrets: secrets, account: "ada@example.com@\(FakeKite.origin)",
			stored: stored, now: { 1_000 })
		async let first = credentials.accessToken()
		async let second = credentials.accessToken()
		let tokens = try await [first, second]
		XCTAssertEqual(tokens, ["kite_at_fake_2", "kite_at_fake_2"])
		XCTAssertEqual(server.requests.count, 1, "one refresh for two callers")
		let kept = try XCTUnwrap(try secrets.get("ada@example.com@\(FakeKite.origin)"))
		XCTAssertEqual(try JSONDecoder().decode(StoredCredentials.self, from: kept).tokens.refreshToken, "kite_rt_fake_2")

		server.on("POST", url) { _ in jsonResponse(400, ["error": "invalid_grant", "error_description": "revoked"]) }
		do {
			_ = try await credentials.refreshAfterRejection("kite_at_fake_2")
			XCTFail("a revoked sign-in")
		} catch {
			XCTAssertEqual(error as? AuthError, .signedOut("revoked (invalid_grant)"))
		}
	}

	func testAccountRecordsAreSafeFolderNames() throws {
		let record = AccountRecord(server: "https://kite.example.com/", username: "Ada@Example.com", addedAt: 1)
		XCTAssertEqual(record.server, "https://kite.example.com")
		XCTAssertTrue(AccountRecord.isSafeId(record.id), record.id)
		XCTAssertEqual(record.id, AccountRecord(server: "https://kite.example.com", username: "ada@example.com", addedAt: 2).id)
		XCTAssertEqual(record.secretAccount, "Ada@Example.com@https://kite.example.com")

		let file = FileManager.default.temporaryDirectory.appendingPathComponent("kite-accounts-\(UUID().uuidString).json")
		defer { try? FileManager.default.removeItem(at: file) }
		XCTAssertEqual(AccountList.load(from: file), [])
		try AccountList.save([record], to: file)
		XCTAssertEqual(AccountList.load(from: file), [record])
	}
}

final class JMAPTests: XCTestCase {
	func testObjectsParse() {
		let email: JSONValue = [
			"id": "e1", "threadId": "t1", "mailboxIds": ["m1~inbox": true, "m1~sent": false],
			"keywords": ["$seen": true], "from": [["name": " Bo Example ", "email": "bo@example.com"]],
			"to": [["name": "", "email": "ada@example.com"], ["name": "Cy", "email": "cy@example.com"]],
			"subject": "Hello", "receivedAt": "2026-12-17T10:00:00.000Z", "preview": "Hi there", "hasAttachment": true,
		]
		let summary = EmailSummary.parse(email)
		XCTAssertEqual(summary?.mailboxId, "m1~inbox")
		XCTAssertEqual(summary?.seen, true)
		XCTAssertEqual(summary?.fromName, "Bo Example")
		XCTAssertEqual(summary?.to, "ada@example.com, Cy <cy@example.com>")
		XCTAssertEqual(summary?.toFirst, "ada@example.com")
		XCTAssertEqual(summary?.receivedAt, 1_797_501_600)
		XCTAssertEqual(RFC3339.seconds("2026-12-17T10:00:00Z"), 1_797_501_600)

		let body = EmailBody.parse([
			"id": "e1", "bodyValues": ["1": ["value": "Plain", "isTruncated": true], "2": ["value": "<p>Rich</p>"]],
			"textBody": [["partId": "1", "type": "text/plain"]], "htmlBody": [["partId": "2", "type": "text/html"]],
		])
		XCTAssertEqual(body?.html, "<p>Rich</p>")
		XCTAssertTrue(body?.text?.hasPrefix("Plain\n\n[This message is longer") == true)
		XCTAssertEqual(
			HTMLText.readable("<style>p{}</style><p>One &amp; two</p><p>Three</p>"), "One & two\n Three")

		XCTAssertEqual(JMAPMailbox.nameParts("Ada <ada@example.com>").name, "Ada")
		XCTAssertEqual(JMAPMailbox.nameParts("team@example.com").address, "team@example.com")
		XCTAssertEqual(JMAPMailbox.parse(["id": "m1~junk", "name": "Spam", "parentId": "m1", "role": "junk"])?.folder, .spam)
		XCTAssertNil(JMAPMailbox.parse(["id": "m1~drafts", "name": "Drafts", "parentId": "m1", "role": "drafts"])?.folder)
	}

	func testRealtimeSignals() {
		XCTAssertEqual(RealtimeSignal.parse(#"{"type":"new_message","messageId":"e9"}"#), .mailChanged)
		XCTAssertEqual(RealtimeSignal.parse(#"{"type":"revision","revision":"r2","changed":true}"#), .mailChanged)
		XCTAssertNil(RealtimeSignal.parse(#"{"type":"revision","revision":"r2"}"#))
		XCTAssertNil(RealtimeSignal.parse(#"{"type":"module_changed","moduleId":"drive"}"#))
		XCTAssertNil(RealtimeSignal.parse("pong"))
		XCTAssertEqual(RealtimeSignal.url(origin: "https://kite.example.com/")?.absoluteString, "wss://kite.example.com/api/realtime")
		XCTAssertEqual(RealtimeSignal.url(origin: "http://localhost:3000")?.absoluteString, "ws://localhost:3000/api/realtime")
	}

	func testTheSessionAndARefusedToken() async throws {
		let kite = FakeKite()
		let client = try await kite.client()
		XCTAssertEqual(client.session.accountId, "u1")
		XCTAssertEqual(client.session.username, "ada@example.com")
		XCTAssertEqual(client.origin, FakeKite.origin)
		do {
			_ = try await JMAPClient.connect(
				transport: kite.transport, credentials: StaticCredentials("kite_at_wrong"),
				sessionURL: "\(FakeKite.origin)/jmap/session")
			XCTFail("a refused token")
		} catch let error as JMAPError {
			XCTAssertNotNil(error.signedOut)
		}
	}
}

final class SyncEngineTests: XCTestCase {
	var directory: URL!

	override func setUpWithError() throws {
		directory = FileManager.default.temporaryDirectory.appendingPathComponent("kite-sync-test-\(UUID().uuidString)")
		try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
	}

	override func tearDownWithError() throws {
		try? FileManager.default.removeItem(at: directory)
	}

	static func makeKite() -> FakeKite {
		let kite = FakeKite()
		kite.addMailbox("m1", "Ada Example <ada@example.com>", roles: ["inbox", "sent", "drafts", "archive", "junk", "trash"])
		kite.addMailbox("m2", "team@example.com", roles: ["inbox", "sent", "archive", "junk", "trash"])
		let day: Int64 = 1_797_000_000
		kite.addEmail("e1", thread: "t1", mailbox: "m1~inbox", from: ("Bo Example", "bo@example.com"), subject: "Lunch on Friday", at: day, text: "Shall we meet at noon?")
		kite.addEmail("e2", thread: "t1", mailbox: "m1~sent", from: ("Ada Example", "ada@example.com"), subject: "Re: Lunch on Friday", at: day + 60, seen: true, text: "Noon works.")
		kite.addEmail("e3", thread: "t1", mailbox: "m1~inbox", from: ("Bo Example", "bo@example.com"), subject: "Re: Lunch on Friday", at: day + 120, text: "See you there.")
		kite.addEmail("e4", thread: "t2", mailbox: "m2~inbox", from: ("Cy Example", "cy@example.net"), subject: "Invoice 42", at: day + 30, seen: true, html: "<p>Your <b>invoice</b> is attached.</p>")
		kite.addEmail("e5", thread: "t3", mailbox: "m1~drafts", from: ("Ada Example", "ada@example.com"), subject: "Draft", at: day + 10)
		return kite
	}

	func makeEngine(_ kite: FakeKite) async throws -> (SyncEngine, SpikeStore) {
		let store = try SpikeStore(path: directory.appendingPathComponent("mail.sqlite").path, kind: .account)
		let engine = SyncEngine(client: try await kite.client(), store: store) { _ in }
		return (engine, store)
	}

	static func inbox(_ store: SpikeStore, mailbox: Int64? = nil) throws -> [ConversationRow] {
		let ids = try store.conversationIDs(ListScope(folder: .inbox, mailboxId: mailbox))
		let rows = try store.conversations(ids: ids)
		return ids.compactMap { rows[$0] }
	}

	func testFirstSyncFillsMailboxesListsAndConversations() async throws {
		let kite = Self.makeKite()
		let (engine, store) = try await makeEngine(kite)
		try await engine.firstSync()

		let mailboxes = try store.mailboxes()
		XCTAssertEqual(mailboxes.map(\.name), ["Ada Example", "team@example.com"])
		XCTAssertEqual(mailboxes.map(\.address), ["ada@example.com", "team@example.com"])
		XCTAssertEqual(try store.syncLists().first?.folder, .inbox, "Inbox lists are read first")

		let rows = try Self.inbox(store)
		XCTAssertEqual(rows.map(\.subject), ["Re: Lunch on Friday", "Invoice 42"])
		let lunch = rows[0]
		XCTAssertEqual(lunch.messageCount, 2, "the Inbox row counts the thread's Inbox messages")
		XCTAssertEqual(lunch.unreadCount, 2)
		XCTAssertEqual(lunch.sender, "Bo Example")
		XCTAssertEqual(try store.thread(lunch.threadId).count, 3, "the reader shows the whole thread")
		let sent = try store.conversationIDs(ListScope(folder: .sent, mailboxId: nil))
		XCTAssertEqual(sent.count, 1)
		XCTAssertEqual(try store.conversations(ids: sent)[sent[0]]?.sender, "To: Ada Example")
		XCTAssertEqual(try store.heldMessageIds().count, 4, "a draft is not kept in this step")

		let counts = try store.counts()
		XCTAssertEqual(counts.unread[FolderCounts.key(mailboxId: nil, folder: .inbox)], 1)
		XCTAssertEqual(counts.total[FolderCounts.key(mailboxId: nil, folder: .inbox)], 2)
		XCTAssertEqual(try store.search("invoice", mailboxId: nil).map(\.subject), ["Invoice 42"])
	}

	func testChangesAddUpdateAndRemove() async throws {
		let kite = Self.makeKite()
		let (engine, store) = try await makeEngine(kite)
		try await engine.firstSync()
		let lunchId = try XCTUnwrap(try Self.inbox(store).first?.id)

		kite.addEmail("e6", thread: "t4", mailbox: "m2~inbox", from: ("Di Example", "di@example.org"), subject: "New hire", at: 1_797_100_000)
		kite.update("e1") { $0["keywords"] = ["$seen": true] }
		kite.update("e3") { $0["keywords"] = ["$seen": true] }
		kite.destroy("e4")
		try await engine.changes()

		let rows = try Self.inbox(store)
		XCTAssertEqual(rows.map(\.subject), ["New hire", "Re: Lunch on Friday"])
		XCTAssertEqual(rows[1].id, lunchId, "a conversation keeps its id across syncs")
		XCTAssertEqual(rows[1].unreadCount, 0)
		XCTAssertTrue(try store.search("invoice", mailboxId: nil).isEmpty, "a destroyed message leaves the index")

		// A move to a folder this step does not show takes the message out.
		kite.update("e6") { $0["mailboxIds"] = ["m2~drafts": true] }
		try await engine.changes()
		XCTAssertEqual(try Self.inbox(store).map(\.subject), ["Re: Lunch on Friday"])
	}

	func testChangesArePagedUntilTheLogIsRead() async throws {
		let kite = Self.makeKite()
		let (engine, store) = try await makeEngine(kite)
		try await engine.firstSync()
		kite.pageSize = 2
		for index in 0..<5 {
			kite.addEmail("n\(index)", thread: "n\(index)", mailbox: "m1~inbox", from: ("Ed Example", "ed@example.com"), subject: "Note \(index)", at: 1_797_200_000 + Int64(index))
		}
		try await engine.changes()
		XCTAssertEqual(try Self.inbox(store, mailbox: nil).count, 7)
		XCTAssertEqual(try store.syncValue(SyncEngine.emailState), String(kite.state))
	}

	func testAGapInTheChangeLogChecksEverythingHeld() async throws {
		let kite = Self.makeKite()
		let (engine, store) = try await makeEngine(kite)
		try await engine.firstSync()
		kite.destroy("e4", logged: false)
		kite.forgetChanges = true
		try await engine.changes()
		XCTAssertEqual(try Self.inbox(store).map(\.subject), ["Re: Lunch on Friday"])
		XCTAssertEqual(try store.heldMessageIds().sorted(), ["e1", "e2", "e3"])
	}

	func testBodiesArriveAndAreSearchable() async throws {
		let kite = Self.makeKite()
		let (engine, store) = try await makeEngine(kite)
		try await engine.firstSync()
		let lunch = try XCTUnwrap(try Self.inbox(store).first)
		XCTAssertFalse(try store.thread(lunch.threadId).contains { $0.bodyLoaded })
		XCTAssertEqual(try store.threadMessagesWithoutBody(lunch.threadId).count, 3)

		try await engine.fetchBodies(try store.messagesWithoutBody(limit: 50, within: 500))
		let thread = try store.thread(lunch.threadId)
		XCTAssertTrue(thread.allSatisfy(\.bodyLoaded))
		XCTAssertEqual(thread.first?.text, "Shall we meet at noon?")
		XCTAssertEqual(try store.search("attached", mailboxId: nil).map(\.subject), ["Invoice 42"])
		XCTAssertTrue(try store.messagesWithoutBody(limit: 50, within: 500).isEmpty)
	}

	func testTheDemoDatabaseTakesTheNewSchema() throws {
		let store = try SpikeStore(path: directory.appendingPathComponent("spike.sqlite").path)
		_ = try Generator().seed(store: store, messageCount: 200)
		let ids = try store.conversationIDs(ListScope(folder: .inbox, mailboxId: nil))
		let row = try XCTUnwrap(try store.conversations(ids: [ids[0]])[ids[0]])
		XCTAssertEqual(row.threadId, row.id)
		XCTAssertTrue(try store.thread(row.threadId).allSatisfy(\.bodyLoaded))
	}
}
