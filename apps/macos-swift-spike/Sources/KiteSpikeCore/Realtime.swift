import Foundation

/// What a message from Kite's realtime hub asks of the sync (the Rust app's `kite_core::realtime::commands_for`, mail
/// only). The socket carries no data, only word that something changed.
public enum RealtimeSignal: Sendable, Equatable {
	/// `new_message`, `agent_draft`, or `revision` with `changed: true`: read mail's changes now.
	case mailChanged

	public static func parse(_ text: String) -> RealtimeSignal? {
		guard let message = JSONValue.parse(Data(text.utf8)) else { return nil }
		switch message["type"]?.stringValue {
		case "new_message", "agent_draft": return .mailChanged
		case "revision" where message["changed"]?.boolValue == true: return .mailChanged
		default: return nil
		}
	}

	/// `wss://host/api/realtime` for `https://host` (`ws://` for a development server on `http://`).
	public static func url(origin: String) -> URL? {
		var origin = origin
		while origin.hasSuffix("/") { origin.removeLast() }
		if origin.hasPrefix("https://") { return URL(string: "wss://\(origin.dropFirst(8))/api/realtime") }
		if origin.hasPrefix("http://") { return URL(string: "ws://\(origin.dropFirst(7))/api/realtime") }
		return nil
	}
}

/// The realtime socket: a WebSocket to the account's hub, signed in with the app token as a Bearer (docs/app-sign-in.md).
/// While it is open, mail is not polled. It keeps trying: a lost connection is made again after 2 s, doubling to
/// 5 minutes. Every 25 s it sends the hub's keep-alive `ping` (answered `pong`); 70 s without a word counts as lost.
/// A refused token is refreshed once; a sign-in that is over stops it.
public final class RealtimeSocket: @unchecked Sendable {
	static let keepAlive: Duration = .seconds(25)
	static let silence: TimeInterval = 70
	static let firstRetry: Duration = .seconds(2)
	static let maxRetry: Duration = .seconds(300)

	private let url: URL
	private let credentials: CredentialProvider
	private let onSignal: @Sendable (RealtimeSignal) -> Void
	private let onLive: @Sendable (Bool) -> Void
	private let session = URLSession(configuration: .ephemeral)
	private let lock = NSLock()
	private var loop: Task<Void, Never>?
	private var heard = Date()

	public init?(
		origin: String, credentials: CredentialProvider, onSignal: @escaping @Sendable (RealtimeSignal) -> Void,
		onLive: @escaping @Sendable (Bool) -> Void
	) {
		guard let url = RealtimeSignal.url(origin: origin) else { return nil }
		self.url = url
		self.credentials = credentials
		self.onSignal = onSignal
		self.onLive = onLive
	}

	public func start() {
		lock.lock()
		defer { lock.unlock() }
		guard loop == nil else { return }
		loop = Task.detached { [self] in await self.run() }
	}

	public func stop() {
		lock.lock()
		let running = loop
		loop = nil
		lock.unlock()
		running?.cancel()
	}

	private func markHeard() {
		lock.lock()
		heard = Date()
		lock.unlock()
	}

	private var quietFor: TimeInterval {
		lock.lock()
		defer { lock.unlock() }
		return Date().timeIntervalSince(heard)
	}

	private enum End {
		case lost(wasOpen: Bool)
		case refused(token: String)
		case stop
	}

	private func run() async {
		var retry = Self.firstRetry
		var refreshedFor: String?
		while !Task.isCancelled {
			switch await connection() {
			case .stop:
				return
			case .refused(let token):
				// Refreshed once per refused token: a hub that refuses every token does not spend a refresh each time.
				if refreshedFor != token {
					refreshedFor = token
					do {
						_ = try await credentials.refreshAfterRejection(token)
						continue
					} catch AuthError.signedOut {
						return
					} catch {}
				}
			case .lost(let wasOpen):
				if wasOpen { retry = Self.firstRetry }
			}
			try? await Task.sleep(for: retry)
			retry = min(retry * 2, Self.maxRetry)
		}
	}

	private func connection() async -> End {
		let token: String
		do {
			token = try await credentials.accessToken()
		} catch AuthError.signedOut {
			return .stop
		} catch {
			return .lost(wasOpen: false)
		}
		var request = URLRequest(url: url)
		request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
		let socket = session.webSocketTask(with: request)
		socket.resume()
		do {
			try await socket.send(.string("ping"))
		} catch {
			let status = (socket.response as? HTTPURLResponse)?.statusCode
			socket.cancel(with: .goingAway, reason: nil)
			return status == 401 ? .refused(token: token) : .lost(wasOpen: false)
		}
		markHeard()
		onLive(true)
		defer { onLive(false) }

		let keepAlive = Task { [self] in
			while !Task.isCancelled {
				try? await Task.sleep(for: Self.keepAlive)
				if Task.isCancelled { return }
				if quietFor > Self.silence {
					socket.cancel(with: .goingAway, reason: nil)
					return
				}
				try? await socket.send(.string("ping"))
			}
		}
		defer { keepAlive.cancel() }

		while !Task.isCancelled {
			do {
				let message = try await socket.receive()
				markHeard()
				if case .string(let text) = message, let signal = RealtimeSignal.parse(text) { onSignal(signal) }
			} catch {
				socket.cancel(with: .goingAway, reason: nil)
				return .lost(wasOpen: true)
			}
		}
		socket.cancel(with: .goingAway, reason: nil)
		return .stop
	}
}
