import CryptoKit
import Foundation
import Security

/// A signed-in account, as the Rust app keeps it (`kite_core::account`): `accounts.json` in the app's folder names it
/// (server, user, the local folder; nothing secret), its tokens live in the login Keychain, and its mail in its own
/// database (`<app folder>/<id>/mail.sqlite`). One account at a time: signing in as someone else replaces it.
public struct AccountRecord: Codable, Equatable, Sendable {
	/// `a-` and 16 hex digits of the server and user: a safe folder name.
	public var id: String
	/// The server's origin (the OAuth issuer).
	public var server: String
	/// The JMAP username: the person's Kite address.
	public var username: String
	/// Unix seconds when it was added.
	public var addedAt: Int64

	public init(server: String, username: String, addedAt: Int64) {
		var trimmed = server
		while trimmed.hasSuffix("/") { trimmed.removeLast() }
		let digest = SHA256.hash(data: Data("\(trimmed)\n\(username.lowercased())".utf8))
		id = "a-" + digest.prefix(8).map { String(format: "%02x", $0) }.joined()
		self.server = trimmed
		self.username = username
		self.addedAt = addedAt
	}

	public var directory: URL { SpikePaths.directory.appendingPathComponent(id, isDirectory: true) }
	public var database: URL { directory.appendingPathComponent("mail.sqlite") }
	/// The Keychain item's account name.
	public var secretAccount: String { "\(username)@\(server)" }

	static func isSafeId(_ id: String) -> Bool {
		id.count == 18 && id.hasPrefix("a-") && id.dropFirst(2).allSatisfy { $0.isHexDigit && !$0.isUppercase }
	}
}

/// `accounts.json`.
public enum AccountList {
	struct File: Codable { var accounts: [AccountRecord] }

	public static var url: URL { SpikePaths.directory.appendingPathComponent("accounts.json") }

	/// The accounts, the one signed in last first. A missing or unreadable file is no accounts.
	public static func load(from url: URL = AccountList.url) -> [AccountRecord] {
		guard let data = try? Data(contentsOf: url), let file = try? JSONDecoder().decode(File.self, from: data) else {
			return []
		}
		return file.accounts.filter { AccountRecord.isSafeId($0.id) }
	}

	/// Written atomically.
	public static func save(_ accounts: [AccountRecord], to url: URL = AccountList.url) throws {
		try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
		let encoder = JSONEncoder()
		encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
		try encoder.encode(File(accounts: accounts)).write(to: url, options: .atomic)
	}
}

/// What the Keychain holds for an account: the tokens and what is needed to renew and revoke them.
public struct StoredCredentials: Codable, Equatable, Sendable {
	public var clientId: String
	public var tokenEndpoint: String
	public var revocationEndpoint: String?
	public var resource: String
	public var tokens: Tokens

	public init(clientId: String, tokenEndpoint: String, revocationEndpoint: String?, resource: String, tokens: Tokens) {
		self.clientId = clientId
		self.tokenEndpoint = tokenEndpoint
		self.revocationEndpoint = revocationEndpoint
		self.resource = resource
		self.tokens = tokens
	}
}

/// Where secrets are kept: the Keychain on a Mac, memory in tests.
public protocol SecretStore: Sendable {
	func set(_ account: String, _ secret: Data) throws
	func get(_ account: String) throws -> Data?
	@discardableResult func delete(_ account: String) throws -> Bool
}

public struct KeychainError: Error, LocalizedError {
	public let status: OSStatus
	public var errorDescription: String? {
		"the Keychain refused (\(status): \(SecCopyErrorMessageString(status, nil) as String? ?? "unknown"))"
	}
}

/// Generic password items in the login Keychain, one per server and user, under the app's own service name.
public struct KeychainSecretStore: SecretStore {
	public let service: String

	public init(service: String = "net.midego.kite.spike.swift") { self.service = service }

	private func query(_ account: String) -> [String: Any] {
		[kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: service, kSecAttrAccount as String: account]
	}

	public func set(_ account: String, _ secret: Data) throws {
		let status = SecItemUpdate(query(account) as CFDictionary, [kSecValueData as String: secret] as CFDictionary)
		if status == errSecSuccess { return }
		guard status == errSecItemNotFound else { throw KeychainError(status: status) }
		var item = query(account)
		item[kSecValueData as String] = secret
		item[kSecAttrLabel as String] = "Kite (Swift prototype): \(account)"
		let added = SecItemAdd(item as CFDictionary, nil)
		guard added == errSecSuccess else { throw KeychainError(status: added) }
	}

	public func get(_ account: String) throws -> Data? {
		var item = query(account)
		item[kSecReturnData as String] = true
		item[kSecMatchLimit as String] = kSecMatchLimitOne
		var result: CFTypeRef?
		let status = SecItemCopyMatching(item as CFDictionary, &result)
		if status == errSecItemNotFound { return nil }
		guard status == errSecSuccess else { throw KeychainError(status: status) }
		return result as? Data
	}

	@discardableResult public func delete(_ account: String) throws -> Bool {
		let status = SecItemDelete(query(account) as CFDictionary)
		if status == errSecItemNotFound { return false }
		guard status == errSecSuccess else { throw KeychainError(status: status) }
		return true
	}
}

/// Secrets in memory, for tests.
public final class MemorySecretStore: SecretStore, @unchecked Sendable {
	private let lock = NSLock()
	private var items: [String: Data] = [:]

	public init() {}

	public func set(_ account: String, _ secret: Data) throws {
		lock.lock()
		defer { lock.unlock() }
		items[account] = secret
	}

	public func get(_ account: String) throws -> Data? {
		lock.lock()
		defer { lock.unlock() }
		return items[account]
	}

	@discardableResult public func delete(_ account: String) throws -> Bool {
		lock.lock()
		defer { lock.unlock() }
		return items.removeValue(forKey: account) != nil
	}
}

/// Why no access token could be had.
public enum AuthError: Error, Equatable, LocalizedError {
	/// The sign-in is over: the person signs in again.
	case signedOut(String)
	/// The server could not be asked; the same tokens work later.
	case unavailable(String)
	/// The Keychain refused.
	case keychain(String)

	public var errorDescription: String? {
		switch self {
		case .signedOut(let detail): "Signed out: \(detail)"
		case .unavailable(let detail): "Could not renew the sign-in now: \(detail)"
		case .keychain(let detail): "The Keychain refused: \(detail)"
		}
	}
}

/// Hands out access tokens to the JMAP client and the realtime socket.
public protocol CredentialProvider: Sendable {
	/// A token that should work now.
	func accessToken() async throws -> String
	/// The server refused `token` (401): a new one, refreshed unless someone else already did.
	func refreshAfterRejection(_ token: String) async throws -> String
}

/// A fixed token, for tests.
public struct StaticCredentials: CredentialProvider {
	public let token: String
	public init(_ token: String) { self.token = token }
	public func accessToken() async throws -> String { token }
	public func refreshAfterRejection(_ token: String) async throws -> String {
		throw AuthError.signedOut("the server refused the token")
	}
}

/// The account's credentials: renews the access token a minute before it runs out or when a server refused it,
/// one refresh at a time (a replaced refresh token presented again signs the app out on the server), and keeps every
/// new pair in the Keychain before using it.
public actor OAuthCredentials: CredentialProvider {
	private let client: OAuthClient
	private let secrets: SecretStore
	public let account: String
	private var stored: StoredCredentials
	/// A refresh rotated the pair but the Keychain did not take it: saved again before anything uses it.
	private var unsaved = false
	private var refreshing: Task<String, Error>?
	private let now: @Sendable () -> Int64

	public init(
		client: OAuthClient, secrets: SecretStore, account: String, stored: StoredCredentials,
		now: @escaping @Sendable () -> Int64 = { Int64(Date().timeIntervalSince1970) }
	) {
		self.client = client
		self.secrets = secrets
		self.account = account
		self.stored = stored
		self.now = now
	}

	/// The account's credentials from the Keychain; nil when there are none (signed out).
	public static func load(client: OAuthClient, secrets: SecretStore, account: String) throws -> OAuthCredentials? {
		guard let data = try secrets.get(account),
			let stored = try? JSONDecoder().decode(StoredCredentials.self, from: data)
		else { return nil }
		return OAuthCredentials(client: client, secrets: secrets, account: account, stored: stored)
	}

	public static func save(_ stored: StoredCredentials, secrets: SecretStore, account: String) throws {
		do {
			try secrets.set(account, try JSONEncoder().encode(stored))
		} catch {
			throw AuthError.keychain(error.localizedDescription)
		}
	}

	public var current: StoredCredentials { stored }

	private func saveIfNeeded() throws {
		guard unsaved else { return }
		try Self.save(stored, secrets: secrets, account: account)
		unsaved = false
	}

	public func accessToken() async throws -> String {
		try saveIfNeeded()
		if let refreshing { return try await refreshing.value }
		if stored.tokens.accessExpired(now: now()) { return try await refresh() }
		return stored.tokens.accessToken
	}

	public func refreshAfterRejection(_ token: String) async throws -> String {
		try saveIfNeeded()
		if let refreshing { return try await refreshing.value }
		if stored.tokens.accessToken != token { return stored.tokens.accessToken }
		return try await refresh()
	}

	private func refresh() async throws -> String {
		let snapshot = stored
		let client = client
		let time = now()
		let task = Task { () throws -> Tokens in
			do {
				return try await client.refresh(
					tokenEndpoint: snapshot.tokenEndpoint, clientId: snapshot.clientId, resource: snapshot.resource,
					refreshToken: snapshot.tokens.refreshToken, now: time)
			} catch OAuthClient.RefreshError.signedOut(let detail) {
				throw AuthError.signedOut(detail)
			} catch OAuthClient.RefreshError.unavailable(let detail) {
				throw AuthError.unavailable(detail)
			}
		}
		let wrapped = Task { () throws -> String in try await task.value.accessToken }
		refreshing = wrapped
		defer { refreshing = nil }
		let fresh = try await task.value
		stored.tokens = fresh
		do {
			try Self.save(stored, secrets: secrets, account: account)
		} catch {
			unsaved = true
			throw error
		}
		return fresh.accessToken
	}

	/// Revokes the refresh token on the server, best effort.
	public func revoke() async {
		guard let endpoint = stored.revocationEndpoint else { return }
		await client.revoke(endpoint: endpoint, clientId: stored.clientId, token: stored.tokens.refreshToken)
	}
}
