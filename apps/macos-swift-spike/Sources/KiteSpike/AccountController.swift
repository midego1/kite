import AppKit
import AuthenticationServices
import KiteSpikeCore
import SwiftUI

/// The signed-in account: signing in (Kite's own page in the system's web sign-in sheet), the tokens in the login
/// Keychain, the sync engine and the realtime socket, and signing out. The window reads only the store; what the sync
/// writes reaches it as `AppModel.storeChanged` and `AppModel.bodiesArrived`.
@MainActor
final class AccountController: ObservableObject {
	enum Phase: Equatable {
		/// Demo data, no account.
		case none
		case signingIn(String)
		case signedIn
		/// The account's mail is shown from the cache, but its sign-in is over (or its tokens are gone).
		case needsSignIn(String)
	}

	/// Shown in the empty field.
	static let placeholder = "kite.example.com"
	/// The address last signed in to, so it is typed once.
	private static let lastAddressKey = "kite-spike-last-address"

	@Published var phase: Phase = .none
	@Published private(set) var record: AccountRecord?
	@Published private(set) var status = SyncStatus()
	@Published var signInError: String?
	@Published var showingSignIn = false
	@Published var address: String

	weak var model: AppModel?
	private let transport = URLSessionTransport()
	private let secrets = KeychainSecretStore()
	private var credentials: OAuthCredentials?
	private var engine: SyncEngine?
	private var socket: RealtimeSocket?
	private var connecting: Task<Void, Never>?
	private var authSession: ASWebAuthenticationSession?
	private let anchor = SignInAnchor()
	private var refreshScheduled = false
	private var observers: [NSObjectProtocol] = []

	init() {
		// KITE_SPIKE_SERVER fills the field for a test run; otherwise the address last signed in to, else nothing.
		let override = ProcessInfo.processInfo.environment["KITE_SPIKE_SERVER"].flatMap { $0.isEmpty ? nil : $0 }
		address = override ?? UserDefaults.standard.string(forKey: Self.lastAddressKey) ?? ""
		let center = NotificationCenter.default
		observers.append(
			center.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { _ in
				MainActor.assumeIsolated { AppModel.shared.account.engine?.syncNow() }
			})
		observers.append(
			NSWorkspace.shared.notificationCenter.addObserver(
				forName: NSWorkspace.didWakeNotification, object: nil, queue: .main
			) { _ in
				MainActor.assumeIsolated { AppModel.shared.account.engine?.syncNow() }
			})
	}

	var oauth: OAuthClient { OAuthClient(transport: transport) }

	/// One line under the address in the rail.
	var statusLine: String {
		if case .needsSignIn = phase { return "Signed out. Sign in again to get new mail." }
		if case .signingIn(let step) = phase { return step }
		if status.firstSync { return "Fetching your mail…" }
		if let problem = status.problem { return "Offline, trying again (\(problem))" }
		if status.syncing && status.lastSynced == nil { return "Connecting…" }
		guard let last = status.lastSynced else { return "Connecting…" }
		let time = Formatters.time(Int64(last.timeIntervalSince1970))
		return status.live ? "Up to date, new mail arrives live" : "Up to date (checked \(time))"
	}

	// MARK: Launch

	/// At launch with an account in `accounts.json`: its tokens from the Keychain, then sync. Its cached mail is
	/// already on screen (AppModel opened its store before the first frame).
	func resume(_ record: AccountRecord, store: SpikeStore) {
		self.record = record
		let stored: OAuthCredentials?
		do {
			stored = try OAuthCredentials.load(client: oauth, secrets: secrets, account: record.secretAccount)
		} catch {
			phase = .needsSignIn(error.localizedDescription)
			return
		}
		guard let stored else {
			phase = .needsSignIn("no sign-in in the Keychain")
			return
		}
		start(record: record, store: store, credentials: stored)
	}

	private func start(record: AccountRecord, store: SpikeStore, credentials: OAuthCredentials) {
		self.record = record
		self.credentials = credentials
		phase = .signedIn
		let transport = transport
		connecting?.cancel()
		connecting = Task { [weak self] in
			// The session is read before syncing; offline at launch, it is asked again every 30 s.
			var client: JMAPClient?
			while client == nil && !Task.isCancelled {
				do {
					client = try await JMAPClient.connect(
						transport: transport, credentials: credentials, sessionURL: "\(record.server)/jmap/session")
				} catch let error as JMAPError where error.signedOut != nil {
					self?.phase = .needsSignIn(error.signedOut ?? "")
					return
				} catch {
					var status = SyncStatus()
					status.problem = error.localizedDescription
					self?.status = status
					try? await Task.sleep(for: .seconds(30))
				}
			}
			guard let client, let self, !Task.isCancelled else { return }
			self.startEngine(client: client, store: store, credentials: credentials, origin: record.server)
		}
	}

	private func startEngine(client: JMAPClient, store: SpikeStore, credentials: OAuthCredentials, origin: String) {
		let engine = SyncEngine(client: client, store: store) { event in
			Task { @MainActor in AppModel.shared.account.handle(event) }
		}
		self.engine = engine
		Task.detached { await engine.run() }
		let socket = RealtimeSocket(
			origin: origin, credentials: credentials,
			onSignal: { _ in engine.syncNow() },
			onLive: { live in engine.send(.live(live)) })
		self.socket = socket
		socket?.start()
	}

	private func stopSync() {
		connecting?.cancel()
		connecting = nil
		socket?.stop()
		socket = nil
		engine?.send(.stop)
		engine = nil
		status = SyncStatus()
	}

	func handle(_ event: SyncEvent) {
		switch event {
		case .changed:
			// Several batches in a row become one refresh of the window.
			guard !refreshScheduled else { return }
			refreshScheduled = true
			Task { @MainActor in
				try? await Task.sleep(for: .milliseconds(120))
				self.refreshScheduled = false
				self.model?.storeChanged()
			}
		case .bodies(let threads):
			model?.bodiesArrived(threads)
		case .status(let status):
			self.status = status
			if let detail = status.signedOut {
				phase = .needsSignIn(detail)
				socket?.stop()
				socket = nil
			}
		}
	}

	func syncNow() { engine?.syncNow() }

	/// Opening a conversation fetches the bodies it lacks first.
	func fetchBodies(_ ids: [String]) {
		guard let engine, !ids.isEmpty else { return }
		Task.detached {
			do {
				try await engine.fetchBodies(ids)
			} catch {
				AccountController.log("could not fetch bodies: \(error.localizedDescription)")
			}
		}
	}

	// MARK: Signing in and out

	func signIn() {
		let typed = address
		signInError = nil
		phase = .signingIn("Looking for Kite…")
		Task {
			do {
				try await self.signIn(address: typed)
				UserDefaults.standard.set(typed, forKey: Self.lastAddressKey)
				self.showingSignIn = false
			} catch {
				self.signInError = error.localizedDescription
				self.phase = self.record == nil ? .none : .needsSignIn("signing in again failed")
			}
		}
	}

	func cancelSignIn() {
		authSession?.cancel()
		authSession = nil
		showingSignIn = false
		signInError = nil
		if case .signingIn = phase { phase = record == nil ? .none : .needsSignIn("not signed in") }
	}

	private func signIn(address: String) async throws {
		let oauth = oauth
		let candidates = try ServerAddress.candidates(address)
		let info = try await oauth.discover(candidates: candidates)
		phase = .signingIn("Opening Kite's sign-in…")
		let clientId = try await oauth.registerClient(info)
		let request = try AuthorizationRequest(info: info, clientId: clientId)
		let callback = try await webSignIn(request.url)
		let code = try request.code(fromCallback: callback, info: info)
		phase = .signingIn("Signing in…")
		let now = Int64(Date().timeIntervalSince1970)
		let tokens = try await oauth.exchangeCode(code, request: request, info: info, now: now)
		guard tokens.hasScope(KiteOAuth.readScope) else { throw SignInError.refused("reading mail was not allowed") }
		let stored = StoredCredentials(
			clientId: clientId, tokenEndpoint: info.tokenEndpoint, revocationEndpoint: info.revocationEndpoint,
			resource: info.resource, tokens: tokens)
		// The address comes from the JMAP session.
		let session = try await JMAPClient.connect(
			transport: transport, credentials: StaticCredentials(tokens.accessToken), sessionURL: info.sessionURL)
		let record = AccountRecord(server: info.issuer, username: session.session.username, addedAt: now)

		// One account at a time: the one before goes, with its mail and tokens. Its grant is revoked also when it is
		// the same account signing in again: every sign-in registers a new client, and the server replaces only a
		// grant of the same client, so the old refresh token would otherwise stay valid.
		stopSync()
		let previous = self.record ?? AccountList.load().first
		if let previous {
			let previousCredentials =
				credentials ?? (try? OAuthCredentials.load(client: oauth, secrets: secrets, account: previous.secretAccount))
			await previousCredentials?.revoke()
			deleteSecret(previous.secretAccount)
			if previous.id != record.id { removeFiles(previous) }
		}
		credentials = nil
		try OAuthCredentials.save(stored, secrets: secrets, account: record.secretAccount)
		try AccountList.save([record])

		try FileManager.default.createDirectory(at: record.directory, withIntermediateDirectories: true)
		let store = try SpikeStore(path: record.database.path, kind: .account)
		model?.useStore(store, mode: .account)
		start(
			record: record, store: store,
			credentials: OAuthCredentials(client: oauth, secrets: secrets, account: record.secretAccount, stored: stored))
	}

	/// Kite's sign-in page in the system's web sign-in sheet; the redirect to the app's own scheme ends it.
	private func webSignIn(_ url: URL) async throws -> URL {
		try await withCheckedThrowingContinuation { continuation in
			let session = ASWebAuthenticationSession(url: url, callbackURLScheme: KiteOAuth.callbackScheme) {
				callback, error in
				if let callback {
					continuation.resume(returning: callback)
				} else if let error = error as? ASWebAuthenticationSessionError, error.code == .canceledLogin {
					continuation.resume(throwing: SignInError.cancelled)
				} else {
					continuation.resume(throwing: SignInError.refused(error?.localizedDescription ?? "no answer"))
				}
			}
			session.presentationContextProvider = anchor
			session.prefersEphemeralWebBrowserSession = false
			authSession = session
			phase = .signingIn("Waiting for the browser sheet…")
			if !session.start() {
				continuation.resume(throwing: SignInError.refused("the sign-in sheet did not open"))
			}
		}
	}

	/// Signs out: the sync stops, the account's tokens leave the Keychain and its mail leaves the Mac at once, the
	/// window goes back to the demo data, and then the refresh token is revoked on the server (best effort). A
	/// folder left behind (the app quit, the disk refused) is removed at the next launch.
	func signOut() {
		guard let record else { return }
		let credentials = credentials ?? (try? OAuthCredentials.load(client: oauth, secrets: secrets, account: record.secretAccount))
		stopSync()
		self.credentials = nil
		self.record = nil
		phase = .none
		do {
			try AccountList.save([])
		} catch {
			Self.log("could not update accounts.json: \(error.localizedDescription)")
		}
		deleteSecret(record.secretAccount)
		model?.useDemoStore()
		removeFiles(record)
		Task { await credentials?.revoke() }
	}

	private func deleteSecret(_ account: String) {
		do {
			try secrets.delete(account)
		} catch {
			Self.log("could not remove the tokens from the Keychain: \(error.localizedDescription)")
		}
	}

	private func removeFiles(_ record: AccountRecord) {
		do {
			try AccountFiles.remove(record)
		} catch {
			Self.log("could not remove \(record.id); it goes at the next launch: \(error.localizedDescription)")
		}
	}

	nonisolated static func log(_ text: String) {
		FileHandle.standardError.write(Data("kite-account: \(text)\n".utf8))
	}
}

/// The window the web sign-in sheet attaches to.
final class SignInAnchor: NSObject, ASWebAuthenticationPresentationContextProviding {
	func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
		MainActor.assumeIsolated { NSApp.keyWindow ?? NSApp.windows.first ?? ASPresentationAnchor() }
	}
}

// MARK: Views

/// The bottom of the rail: the account, or a way to sign in from the demo data.
struct AccountFooter: View {
	@ObservedObject var account: AccountController

	var body: some View {
		VStack(alignment: .leading, spacing: 6) {
			if let record = account.record {
				Text(record.username)
					.font(.system(size: 12, weight: .semibold))
					.foregroundStyle(Color.onDark)
					.lineLimit(1)
				Text(account.statusLine)
					.font(.system(size: 11))
					.foregroundStyle(Color.onDark2)
					.lineLimit(2)
				HStack(spacing: 8) {
					if case .needsSignIn = account.phase {
						railButton("Sign in again") { account.showingSignIn = true }
					}
					railButton("Sign out") { account.signOut() }
				}
			} else {
				Text("Demo data: invented mail, nothing leaves the Mac.")
					.font(.system(size: 11))
					.foregroundStyle(Color.onDark2)
				railButton("Sign in to Kite…") { account.showingSignIn = true }
			}
		}
		.padding(10)
	}

	private func railButton(_ title: String, action: @escaping () -> Void) -> some View {
		Button(action: action) {
			Text(title)
				.font(.system(size: 12, weight: .medium))
				.foregroundStyle(Color.onDark)
				.padding(.horizontal, 10)
				.frame(height: 26)
				.background(RoundedRectangle(cornerRadius: 8).fill(Color.white.opacity(0.16)))
				.overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Color.white.opacity(0.3), lineWidth: 1))
				.contentShape(Rectangle())
		}
		.buttonStyle(.plain)
	}
}

struct SignInSheet: View {
	@ObservedObject var account: AccountController

	private var busy: Bool {
		if case .signingIn = account.phase { return true }
		return false
	}

	var body: some View {
		VStack(alignment: .leading, spacing: 14) {
			Text("Sign in to Kite").font(.system(size: 20, weight: .bold))
			Text(
				"Type the address of your Kite, or your email address on it. Kite's own sign-in page opens in a browser sheet; the app keeps only its token, in your login Keychain. This prototype only reads mail."
			)
			.font(.system(size: 13))
			.foregroundStyle(.secondary)
			.fixedSize(horizontal: false, vertical: true)
			TextField(AccountController.placeholder, text: $account.address)
				.textFieldStyle(.roundedBorder)
				.disabled(busy)
				.onSubmit { if !busy { account.signIn() } }
			if case .signingIn(let step) = account.phase {
				HStack(spacing: 8) {
					ProgressView().controlSize(.small)
					Text(step).font(.system(size: 12)).foregroundStyle(.secondary)
				}
			}
			if let error = account.signInError {
				Text(error).font(.system(size: 12)).foregroundStyle(.red).fixedSize(horizontal: false, vertical: true)
			}
			HStack {
				Spacer()
				Button("Cancel") { account.cancelSignIn() }
					.keyboardShortcut(.cancelAction)
				Button("Sign in") { account.signIn() }
					.keyboardShortcut(.defaultAction)
					.disabled(busy || account.address.trimmingCharacters(in: .whitespaces).isEmpty)
			}
		}
		.padding(24)
		.frame(width: 480)
	}
}
