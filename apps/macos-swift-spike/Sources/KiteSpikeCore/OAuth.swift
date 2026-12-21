import CryptoKit
import Foundation

/// Signing in to Kite as an app (docs/app-sign-in.md), ported from the Rust app's `kite_core::oauth`: OAuth 2.1 with
/// PKCE against Kite's app resource (`<origin>/app`). The app registers itself as a public client, the system's web
/// sign-in sheet shows Kite's own page, and the private-use redirect brings the code back.
public enum KiteOAuth {
	/// The app's own scheme (its bundle identifier, lower case), so the sheet returns to this app and no other.
	public static let callbackScheme = "net.midego.kite.spike.swift"
	public static let redirectURI = "\(callbackScheme):/oauth"
	public static let clientName = "Kite for Mac (Swift prototype)"
	/// Step 1 only reads mail. Organizing and sending come with the steps that use them (a new sign-in then).
	public static let scopes = ["mail:read"]
	public static let readScope = "mail:read"
}

public enum SignInError: Error, Equatable, LocalizedError {
	case address(String)
	case unreachable(String)
	case notKite(String)
	case needsUpdate
	case denied
	case cancelled
	case mismatch(String)
	case refused(String)

	public var errorDescription: String? {
		switch self {
		case .address(let detail): "That is not a server address (\(detail))."
		case .unreachable(let detail): "Kite could not reach the server: \(detail)."
		case .notKite(let detail): "That server does not answer as Kite does (\(detail))."
		case .needsUpdate: "This Kite needs to be updated first: it does not let apps sign in yet."
		case .denied: "Signing in was not allowed."
		case .cancelled: "Signing in was cancelled."
		case .mismatch(let detail): "The answer from the browser did not match (\(detail))."
		case .refused(let detail): "The server refused: \(detail)"
		}
	}
}

/// What the server's metadata says, checked to belong to one origin.
public struct ServerInfo: Codable, Equatable, Sendable {
	public var issuer: String
	public var authorizationEndpoint: String
	public var tokenEndpoint: String
	public var registrationEndpoint: String
	public var revocationEndpoint: String?
	public var resource: String
	public var scopes: [String]

	public var sessionURL: String { "\(issuer)/jmap/session" }
}

public struct Tokens: Codable, Equatable, Sendable, CustomStringConvertible {
	public var accessToken: String
	public var refreshToken: String
	/// Unix seconds.
	public var expiresAt: Int64
	public var scopes: [String]

	public init(accessToken: String, refreshToken: String, expiresAt: Int64, scopes: [String]) {
		self.accessToken = accessToken
		self.refreshToken = refreshToken
		self.expiresAt = expiresAt
		self.scopes = scopes
	}

	public func hasScope(_ scope: String) -> Bool { scopes.contains(scope) }

	/// Renewed a minute before it runs out.
	public func accessExpired(now: Int64) -> Bool { now >= expiresAt - 60 }

	/// Never prints a token.
	public var description: String { "Tokens(expiresAt: \(expiresAt), scopes: \(scopes))" }
}

public struct PKCE: Sendable, CustomStringConvertible {
	public let verifier: String
	public let challenge: String

	public init() { self.init(verifier: Base64URL.random(bytes: 32)) }

	public init(verifier: String) {
		self.verifier = verifier
		challenge = Base64URL.encode(Data(SHA256.hash(data: Data(verifier.utf8))))
	}

	public var description: String { "PKCE(challenge: \(challenge))" }
}

public enum Base64URL {
	public static func encode(_ data: Data) -> String {
		data.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_")
			.replacingOccurrences(of: "=", with: "")
	}

	public static func random(bytes: Int) -> String {
		var generator = SystemRandomNumberGenerator()
		return encode(Data((0..<bytes).map { _ in UInt8.random(in: .min ... .max, using: &generator) }))
	}
}

public enum ServerAddress {
	static func isLoopback(_ host: String) -> Bool {
		["localhost", "127.0.0.1", "::1", "[::1]"].contains(host)
	}

	/// The origin of what was typed: `kite.example.com`, `https://kite.example.com/inbox` → `https://kite.example.com`.
	/// Kite is reached over https; plain http only on this Mac (a development server).
	public static func normalize(_ input: String) throws -> String {
		let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
		if trimmed.isEmpty { throw SignInError.address("nothing was typed") }
		let withScheme = trimmed.contains("://") ? trimmed : "https://\(trimmed)"
		guard let components = URLComponents(string: withScheme), let scheme = components.scheme?.lowercased() else {
			throw SignInError.address("it cannot be read as an address")
		}
		guard let rawHost = components.host, !rawHost.isEmpty else { throw SignInError.address("no host") }
		if components.user != nil || components.password != nil {
			throw SignInError.address("a user name does not belong in the address")
		}
		let host = rawHost.lowercased()
		switch scheme {
		case "https": break
		case "http" where isLoopback(host): break
		case "http": throw SignInError.address("Kite is reached over https")
		default: throw SignInError.address("\(scheme) is not a web address")
		}
		let defaultPort = scheme == "https" ? 443 : 80
		let shownHost = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
		if let port = components.port, port != defaultPort { return "\(scheme)://\(shownHost):\(port)" }
		return "\(scheme)://\(shownHost)"
	}

	/// Where to look for Kite: the address typed, or for an email address its domain and then `mail.<domain>`.
	public static func candidates(_ input: String) throws -> [String] {
		let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
		if !trimmed.contains("://"), !trimmed.contains("/"), let at = trimmed.lastIndex(of: "@") {
			let local = trimmed[..<at]
			let domain = String(trimmed[trimmed.index(after: at)...])
			if local.isEmpty || domain.isEmpty || domain.contains(":") {
				throw SignInError.address("that is not an email address")
			}
			let origin = try normalize(domain)
			let host = origin.replacingOccurrences(of: "https://", with: "")
			var candidates = [origin]
			if !host.hasPrefix("mail.") { candidates.append("https://mail.\(host)") }
			return candidates
		}
		return [try normalize(trimmed)]
	}
}

/// The steps of a sign-in that talk to the server. The sheet in between is the app's.
public struct OAuthClient: Sendable {
	public let transport: HTTPTransport

	public init(transport: HTTPTransport) { self.transport = transport }

	private func getJSON(_ url: String) async throws -> (Int, JSONValue?) {
		guard let parsed = URL(string: url) else { throw SignInError.address(url) }
		do {
			let response = try await transport.send(.get(parsed))
			return (response.status, response.json)
		} catch let error as SignInError {
			throw error
		} catch {
			throw SignInError.unreachable(error.localizedDescription)
		}
	}

	/// Reads and checks the protected resource and authorization server metadata (capabilities, not versions).
	public func discover(origin: String) async throws -> ServerInfo {
		let (status, resource) = try await getJSON("\(origin)/.well-known/oauth-protected-resource/app")
		guard status == 200, let resource else {
			if status == 404 {
				let (mcp, _) = try await getJSON("\(origin)/.well-known/oauth-protected-resource/mcp")
				throw mcp == 200 ? SignInError.needsUpdate : SignInError.notKite("HTTP \(status)")
			}
			throw SignInError.notKite("HTTP \(status)")
		}
		let scopes = resource["scopes_supported"]?.strings ?? []
		guard scopes.contains(KiteOAuth.readScope) else { throw SignInError.needsUpdate }
		guard let resourceURL = resource["resource"]?.stringValue else { throw SignInError.notKite("its metadata has no resource") }
		guard var issuer = resource["authorization_servers"]?.arrayValue?.first?.stringValue else {
			throw SignInError.notKite("no authorization server")
		}
		while issuer.hasSuffix("/") { issuer.removeLast() }
		let normalized = try? ServerAddress.normalize(issuer)
		if normalized != issuer { throw SignInError.notKite("its issuer is not https") }
		if trimSlash(resourceURL) != "\(issuer)/app" {
			throw SignInError.notKite("its app resource does not belong to its issuer")
		}

		let (metadataStatus, metadataValue) = try await getJSON("\(issuer)/.well-known/oauth-authorization-server")
		guard metadataStatus == 200, let metadata = metadataValue else {
			throw SignInError.notKite("authorization server metadata: HTTP \(metadataStatus)")
		}
		if metadata["issuer"]?.stringValue.map(trimSlash) != issuer {
			throw SignInError.notKite("its metadata names another issuer")
		}
		guard metadata["code_challenge_methods_supported"]?.strings.contains("S256") == true else {
			throw SignInError.notKite("no PKCE with S256")
		}
		func require(_ name: String) throws -> String {
			guard let value = metadata[name]?.stringValue else { throw SignInError.notKite("its metadata has no \(name)") }
			return value
		}
		guard let registration = metadata["registration_endpoint"]?.stringValue else { throw SignInError.needsUpdate }
		let info = ServerInfo(
			issuer: issuer, authorizationEndpoint: try require("authorization_endpoint"),
			tokenEndpoint: try require("token_endpoint"), registrationEndpoint: registration,
			revocationEndpoint: metadata["revocation_endpoint"]?.stringValue, resource: "\(issuer)/app", scopes: scopes)
		let endpoints = [info.authorizationEndpoint, info.tokenEndpoint, info.registrationEndpoint]
			+ (info.revocationEndpoint.map { [$0] } ?? [])
		for endpoint in endpoints where !endpoint.hasPrefix("\(issuer)/") {
			throw SignInError.notKite("an endpoint is on another origin")
		}
		return info
	}

	/// Tries each candidate origin in turn; the first that answers as Kite wins.
	public func discover(candidates: [String]) async throws -> ServerInfo {
		var lastError: Error = SignInError.address("nothing was typed")
		for origin in candidates {
			do {
				return try await discover(origin: origin)
			} catch let error as SignInError where error == .needsUpdate {
				throw error
			} catch {
				lastError = error
			}
		}
		throw lastError
	}

	public func registerClient(_ info: ServerInfo) async throws -> String {
		guard let url = URL(string: info.registrationEndpoint) else { throw SignInError.notKite("registration endpoint") }
		let body: JSONValue = [
			"client_name": .string(KiteOAuth.clientName),
			"redirect_uris": [.string(KiteOAuth.redirectURI)],
			"token_endpoint_auth_method": "none",
			"grant_types": ["authorization_code", "refresh_token"],
			"response_types": ["code"],
		]
		let response = try await sendForSignIn(.postJSON(url, body))
		guard response.isSuccess else { throw SignInError.refused(Self.oauthError(response)) }
		guard let clientId = response.json?["client_id"]?.stringValue else {
			throw SignInError.notKite("the registration has no client_id")
		}
		return clientId
	}

	public func exchangeCode(_ code: String, request: AuthorizationRequest, info: ServerInfo, now: Int64) async throws
		-> Tokens
	{
		guard let url = URL(string: info.tokenEndpoint) else { throw SignInError.notKite("token endpoint") }
		let response = try await sendForSignIn(
			.postForm(
				url,
				[
					("grant_type", "authorization_code"), ("code", code), ("client_id", request.clientId),
					("redirect_uri", KiteOAuth.redirectURI), ("code_verifier", request.pkce.verifier),
					("resource", info.resource),
				]))
		guard response.isSuccess else { throw SignInError.refused(Self.oauthError(response)) }
		guard let tokens = Self.tokens(from: response, now: now) else { throw SignInError.notKite("no tokens in the answer") }
		return tokens
	}

	public enum RefreshError: Error, Equatable {
		/// The sign-in is over: sign in again.
		case signedOut(String)
		/// The server could not be asked now; the same refresh token works later.
		case unavailable(String)
	}

	public func refresh(tokenEndpoint: String, clientId: String, resource: String, refreshToken: String, now: Int64)
		async throws -> Tokens
	{
		guard let url = URL(string: tokenEndpoint) else { throw RefreshError.signedOut("no token endpoint") }
		let response: HTTPResponse
		do {
			response = try await transport.send(
				.postForm(
					url,
					[
						("grant_type", "refresh_token"), ("refresh_token", refreshToken), ("client_id", clientId),
						("resource", resource),
					]))
		} catch {
			throw RefreshError.unavailable(error.localizedDescription)
		}
		if response.isSuccess {
			// Kite rotates the refresh token on every refresh; a server that does not keeps the one it had.
			guard let tokens = Self.tokens(from: response, now: now, keeping: refreshToken) else {
				throw RefreshError.unavailable("no access token in the answer")
			}
			return tokens
		}
		switch response.json?["error"]?.stringValue ?? "" {
		case "invalid_grant", "invalid_client", "unauthorized_client", "invalid_target", "invalid_scope":
			throw RefreshError.signedOut(Self.oauthError(response))
		default:
			throw RefreshError.unavailable(Self.oauthError(response))
		}
	}

	/// Best effort: signing out goes on whatever the server says.
	public func revoke(endpoint: String, clientId: String, token: String) async {
		guard let url = URL(string: endpoint) else { return }
		_ = try? await transport.send(.postForm(url, [("token", token), ("client_id", clientId)]))
	}

	private func sendForSignIn(_ request: HTTPRequest) async throws -> HTTPResponse {
		do {
			return try await transport.send(request)
		} catch {
			throw SignInError.unreachable(error.localizedDescription)
		}
	}

	/// The tokens of an answer; `keeping` is the refresh token to keep when a refresh answer brings none.
	static func tokens(from response: HTTPResponse, now: Int64, keeping: String? = nil) -> Tokens? {
		guard let body = response.json, let access = body["access_token"]?.stringValue,
			let refresh = body["refresh_token"]?.stringValue ?? keeping
		else { return nil }
		let expiresIn = body["expires_in"]?.intValue ?? 3600
		let scopes = (body["scope"]?.stringValue ?? "").split(separator: " ").map(String.init)
		return Tokens(accessToken: access, refreshToken: refresh, expiresAt: now + expiresIn, scopes: scopes)
	}

	static func oauthError(_ response: HTTPResponse) -> String {
		guard let body = response.json else { return "HTTP \(response.status)" }
		let code = body["error"]?.stringValue ?? "error"
		if let description = body["error_description"]?.stringValue { return "\(description) (\(code))" }
		return code
	}
}

private func trimSlash(_ text: String) -> String {
	var text = text
	while text.hasSuffix("/") { text.removeLast() }
	return text
}

/// One authorization: the URL the sheet opens, and what the answer must match.
public struct AuthorizationRequest: Sendable, CustomStringConvertible {
	public let url: URL
	public let state: String
	public let pkce: PKCE
	public let clientId: String

	public init(info: ServerInfo, clientId: String, state: String = Base64URL.random(bytes: 24), pkce: PKCE = PKCE())
		throws
	{
		self.state = state
		self.pkce = pkce
		self.clientId = clientId
		let scopes = KiteOAuth.scopes.filter { info.scopes.contains($0) }
		let query: [(String, String)] = [
			("response_type", "code"), ("client_id", clientId), ("redirect_uri", KiteOAuth.redirectURI),
			("code_challenge", pkce.challenge), ("code_challenge_method", "S256"), ("state", state),
			("scope", scopes.joined(separator: " ")), ("resource", info.resource),
		]
		let separator = info.authorizationEndpoint.contains("?") ? "&" : "?"
		guard let url = URL(string: info.authorizationEndpoint + separator + FormEncoding.encode(query)) else {
			throw SignInError.notKite("authorization endpoint")
		}
		self.url = url
	}

	/// The code from the URL the sheet came back with, after checking it is our redirect, our state and our issuer.
	public func code(fromCallback callback: URL, info: ServerInfo) throws -> String {
		guard let components = URLComponents(url: callback, resolvingAgainstBaseURL: false) else {
			throw SignInError.mismatch("another redirect")
		}
		if components.scheme?.lowercased() != KiteOAuth.callbackScheme || components.host != nil
			|| components.path != "/oauth" || components.fragment != nil
		{
			throw SignInError.mismatch("another redirect")
		}
		var fields: [String: String] = [:]
		for item in components.queryItems ?? [] { fields[item.name] = item.value ?? "" }
		if fields["state"] != state { throw SignInError.mismatch("state") }
		if fields["iss"].map(trimSlash) != info.issuer { throw SignInError.mismatch("issuer") }
		if let error = fields["error"] {
			if error == "access_denied" { throw SignInError.denied }
			throw SignInError.refused(fields["error_description"] ?? error)
		}
		guard let code = fields["code"], !code.isEmpty else { throw SignInError.mismatch("no code") }
		return code
	}

	public var description: String { "AuthorizationRequest(clientId: \(clientId))" }
}
