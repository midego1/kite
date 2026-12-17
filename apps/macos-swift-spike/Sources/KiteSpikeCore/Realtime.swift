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

/// One open connection to the hub.
public protocol RealtimeConnection: AnyObject, Sendable {
	func send(_ text: String) async throws
	/// The next text message (nil for a frame that is not text); throws when the connection is lost.
	func receive() async throws -> String?
	func close()
}

public enum RealtimeConnectError: Error, Equatable {
	/// The hub refused the token (HTTP 401).
	case refused
	case failed(String)
}

/// Opens connections; URLSession's WebSocket on the Mac, a script in tests.
public protocol RealtimeConnector: Sendable {
	/// An open connection: the handshake is done and a first `ping` went out.
	func connect(url: URL, token: String) async throws -> RealtimeConnection
}

public struct URLSessionRealtimeConnector: RealtimeConnector {
	private let session = URLSession(configuration: .ephemeral)

	public init() {}

	public func connect(url: URL, token: String) async throws -> RealtimeConnection {
		var request = URLRequest(url: url)
		request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
		let task = session.webSocketTask(with: request)
		task.resume()
		do {
			try await task.send(.string("ping"))
		} catch {
			let status = (task.response as? HTTPURLResponse)?.statusCode
			task.cancel(with: .goingAway, reason: nil)
			throw status == 401 ? RealtimeConnectError.refused : RealtimeConnectError.failed(error.localizedDescription)
		}
		return WebSocketConnection(task: task)
	}
}

final class WebSocketConnection: RealtimeConnection, @unchecked Sendable {
	let task: URLSessionWebSocketTask

	init(task: URLSessionWebSocketTask) { self.task = task }

	func send(_ text: String) async throws { try await task.send(.string(text)) }

	func receive() async throws -> String? {
		if case .string(let text) = try await task.receive() { return text }
		return nil
	}

	func close() { task.cancel(with: .goingAway, reason: nil) }
}

/// The realtime socket: a WebSocket to the account's hub, signed in with the app token as a Bearer (docs/app-sign-in.md).
/// While it is open, mail is not polled. It keeps trying: a lost connection is made again after 2 s, doubling to
/// 5 minutes. Every 25 s it sends the hub's keep-alive `ping` (answered `pong`); 70 s without a word counts as lost.
/// A refused token is refreshed once (not again while the hub keeps refusing the refreshed one); a sign-in that is
/// over stops it.
public final class RealtimeSocket: @unchecked Sendable {
	static let keepAlive: Duration = .seconds(25)
	static let silence: TimeInterval = 70
	static let firstRetry: Duration = .seconds(2)
	static let maxRetry: Duration = .seconds(300)

	private let url: URL
	private let credentials: CredentialProvider
	private let connector: RealtimeConnector
	private let sleep: @Sendable (Duration) async -> Void
	private let onSignal: @Sendable (RealtimeSignal) -> Void
	private let onLive: @Sendable (Bool) -> Void
	private let lock = NSLock()
	private var loop: Task<Void, Never>?
	private var stopped = false
	/// The open connection, closed by `stop` (a pending receive does not end on cancellation).
	private var current: RealtimeConnection?
	private var heard = Date()

	public init?(
		origin: String, credentials: CredentialProvider, connector: RealtimeConnector = URLSessionRealtimeConnector(),
		sleep: @escaping @Sendable (Duration) async -> Void = { try? await Task.sleep(for: $0) },
		onSignal: @escaping @Sendable (RealtimeSignal) -> Void, onLive: @escaping @Sendable (Bool) -> Void
	) {
		guard let url = RealtimeSignal.url(origin: origin) else { return nil }
		self.url = url
		self.credentials = credentials
		self.connector = connector
		self.sleep = sleep
		self.onSignal = onSignal
		self.onLive = onLive
	}

	public func start() {
		lock.lock()
		defer { lock.unlock() }
		guard loop == nil else { return }
		stopped = false
		loop = Task.detached { [self] in await self.run() }
	}

	public func stop() {
		lock.lock()
		let running = loop
		let open = current
		loop = nil
		current = nil
		stopped = true
		lock.unlock()
		running?.cancel()
		open?.close()
	}

	/// Keeps the connection to close on `stop`; false (and closes it) when the socket was stopped meanwhile.
	private func adopt(_ connection: RealtimeConnection) -> Bool {
		lock.lock()
		let keep = !stopped
		if keep { current = connection }
		lock.unlock()
		if !keep { connection.close() }
		return keep
	}

	private func release(_ connection: RealtimeConnection) {
		lock.lock()
		if current.map({ $0 === connection }) == true { current = nil }
		lock.unlock()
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
		// The token the last refresh gave: when the hub refuses that one too, it is not refreshed again (a hub that
		// refuses every token does not spend a refresh each time); only a token renewed elsewhere is tried.
		var refreshed: String?
		while !Task.isCancelled {
			switch await connection() {
			case .stop:
				return
			case .refused(let token):
				if token != refreshed {
					do {
						refreshed = try await credentials.refreshAfterRejection(token)
						continue
					} catch AuthError.signedOut {
						return
					} catch {}
				}
			case .lost(let wasOpen):
				if wasOpen { retry = Self.firstRetry }
			}
			if Task.isCancelled { return }
			await sleep(retry)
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
		let socket: RealtimeConnection
		do {
			socket = try await connector.connect(url: url, token: token)
		} catch RealtimeConnectError.refused {
			return .refused(token: token)
		} catch {
			return .lost(wasOpen: false)
		}
		guard adopt(socket) else { return .stop }
		defer { release(socket) }
		markHeard()
		onLive(true)
		defer { onLive(false) }

		let keepAlive = Task { [self] in
			while !Task.isCancelled {
				try? await Task.sleep(for: Self.keepAlive)
				if Task.isCancelled { return }
				if quietFor > Self.silence {
					socket.close()
					return
				}
				try? await socket.send("ping")
			}
		}
		defer { keepAlive.cancel() }

		while !Task.isCancelled {
			do {
				let text = try await socket.receive()
				markHeard()
				if let text, let signal = RealtimeSignal.parse(text) { onSignal(signal) }
			} catch {
				socket.close()
				return .lost(wasOpen: true)
			}
		}
		socket.close()
		return .stop
	}
}
