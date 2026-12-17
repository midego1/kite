import Foundation

/// One HTTP request, as the OAuth and JMAP code builds it. Plain values, so tests answer it with a fake transport.
public struct HTTPRequest: Sendable, Equatable {
	public var method: String
	public var url: URL
	public var headers: [String: String]
	public var body: Data?

	public init(method: String, url: URL, headers: [String: String] = [:], body: Data? = nil) {
		self.method = method
		self.url = url
		self.headers = headers
		self.body = body
	}

	public static func get(_ url: URL) -> HTTPRequest {
		HTTPRequest(method: "GET", url: url, headers: ["Accept": "application/json"])
	}

	public static func postJSON(_ url: URL, _ body: JSONValue) -> HTTPRequest {
		HTTPRequest(
			method: "POST", url: url, headers: ["Content-Type": "application/json", "Accept": "application/json"],
			body: body.encoded())
	}

	public static func postForm(_ url: URL, _ fields: [(String, String)]) -> HTTPRequest {
		HTTPRequest(
			method: "POST", url: url,
			headers: ["Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json"],
			body: Data(FormEncoding.encode(fields).utf8))
	}

	public func bearer(_ token: String) -> HTTPRequest {
		var copy = self
		copy.headers["Authorization"] = "Bearer \(token)"
		return copy
	}

	/// The form fields of a form-encoded body (tests read what was sent).
	public var formFields: [String: String] {
		guard let body, let text = String(data: body, encoding: .utf8) else { return [:] }
		return FormEncoding.decode(text)
	}
}

public struct HTTPResponse: Sendable {
	public let status: Int
	/// Header names in lower case.
	public let headers: [String: String]
	public let body: Data

	public init(status: Int, headers: [String: String] = [:], body: Data = Data()) {
		self.status = status
		self.headers = Dictionary(headers.map { ($0.key.lowercased(), $0.value) }, uniquingKeysWith: { _, last in last })
		self.body = body
	}

	public var isSuccess: Bool { (200..<300).contains(status) }
	public var json: JSONValue? { JSONValue.parse(body) }

	public func excerpt(_ limit: Int = 200) -> String {
		String(decoding: body.prefix(limit), as: UTF8.self)
	}
}

/// Sends requests. URLSession on the Mac; a scripted fake in tests.
public protocol HTTPTransport: Sendable {
	func send(_ request: HTTPRequest) async throws -> HTTPResponse
}

/// The real transport: an ephemeral URLSession (no cookies, no cache), 30 s per request, redirects not followed.
public final class URLSessionTransport: NSObject, HTTPTransport, URLSessionTaskDelegate, @unchecked Sendable {
	private var session: URLSession!

	public override init() {
		super.init()
		let configuration = URLSessionConfiguration.ephemeral
		configuration.timeoutIntervalForRequest = 30
		configuration.httpCookieStorage = nil
		configuration.urlCache = nil
		configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
		session = URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
	}

	public func send(_ request: HTTPRequest) async throws -> HTTPResponse {
		var urlRequest = URLRequest(url: request.url)
		urlRequest.httpMethod = request.method
		for (name, value) in request.headers { urlRequest.setValue(value, forHTTPHeaderField: name) }
		urlRequest.httpBody = request.body
		let (data, response) = try await session.data(for: urlRequest)
		guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
		var headers: [String: String] = [:]
		for (key, value) in http.allHeaderFields {
			if let key = key as? String, let value = value as? String { headers[key] = value }
		}
		return HTTPResponse(status: http.statusCode, headers: headers, body: data)
	}

	/// A redirect is answered as it is: a Kite API never redirects, and a token must not follow one elsewhere.
	public func urlSession(
		_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
		newRequest request: URLRequest
	) async -> URLRequest? {
		nil
	}
}

/// `application/x-www-form-urlencoded` as OAuth uses it, and the strict percent-encoding of query values.
public enum FormEncoding {
	static let unreserved = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")

	public static func escape(_ value: String) -> String {
		value.addingPercentEncoding(withAllowedCharacters: unreserved) ?? value
	}

	public static func encode(_ fields: [(String, String)]) -> String {
		fields.map { "\(escape($0.0))=\(escape($0.1))" }.joined(separator: "&")
	}

	public static func decode(_ text: String) -> [String: String] {
		var fields: [String: String] = [:]
		for pair in text.split(separator: "&") {
			let parts = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
			let name = String(parts[0]).replacingOccurrences(of: "+", with: " ").removingPercentEncoding ?? ""
			let value =
				parts.count > 1
				? (String(parts[1]).replacingOccurrences(of: "+", with: " ").removingPercentEncoding ?? "") : ""
			fields[name] = value
		}
		return fields
	}
}

/// What the reader's web view may load: its own documents only (`loadHTMLString` without a base URL is about:blank
/// in the main frame), never a link, a refresh, a form or a frame.
public enum ReaderPolicy {
	public static func allows(url: URL?, mainFrame: Bool, linkActivated: Bool) -> Bool {
		guard mainFrame, !linkActivated, let url else { return false }
		return url.scheme == "about" && url.absoluteString.hasPrefix("about:blank")
	}
}
