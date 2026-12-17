import Foundation

/// A JSON document as a value: what JMAP and OAuth answers are read as, and what requests are built from.
/// Sendable and Equatable, so it crosses actors and tests compare it directly.
public enum JSONValue: Sendable, Equatable, Codable {
	case null
	case bool(Bool)
	case number(Double)
	case string(String)
	case array([JSONValue])
	case object([String: JSONValue])

	public init(from decoder: Decoder) throws {
		let container = try decoder.singleValueContainer()
		if container.decodeNil() {
			self = .null
		} else if let value = try? container.decode(Bool.self) {
			self = .bool(value)
		} else if let value = try? container.decode(Double.self) {
			self = .number(value)
		} else if let value = try? container.decode(String.self) {
			self = .string(value)
		} else if let value = try? container.decode([JSONValue].self) {
			self = .array(value)
		} else {
			self = .object(try container.decode([String: JSONValue].self))
		}
	}

	public func encode(to encoder: Encoder) throws {
		var container = encoder.singleValueContainer()
		switch self {
		case .null: try container.encodeNil()
		case .bool(let value): try container.encode(value)
		case .number(let value):
			if value == value.rounded(), abs(value) < 9_007_199_254_740_992 {
				try container.encode(Int64(value))
			} else {
				try container.encode(value)
			}
		case .string(let value): try container.encode(value)
		case .array(let value): try container.encode(value)
		case .object(let value): try container.encode(value)
		}
	}

	public static func parse(_ data: Data) -> JSONValue? {
		try? JSONDecoder().decode(JSONValue.self, from: data)
	}

	public func encoded() -> Data {
		let encoder = JSONEncoder()
		encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
		return (try? encoder.encode(self)) ?? Data("null".utf8)
	}

	public subscript(key: String) -> JSONValue? {
		if case .object(let object) = self { return object[key] }
		return nil
	}

	public var stringValue: String? {
		if case .string(let value) = self { return value }
		return nil
	}

	public var boolValue: Bool? {
		if case .bool(let value) = self { return value }
		return nil
	}

	public var doubleValue: Double? {
		if case .number(let value) = self { return value }
		return nil
	}

	public var intValue: Int64? {
		guard case .number(let value) = self, value.isFinite, value == value.rounded() else { return nil }
		return Int64(value)
	}

	public var arrayValue: [JSONValue]? {
		if case .array(let value) = self { return value }
		return nil
	}

	public var objectValue: [String: JSONValue]? {
		if case .object(let value) = self { return value }
		return nil
	}

	public var strings: [String] {
		arrayValue?.compactMap(\.stringValue) ?? []
	}
}

extension JSONValue: ExpressibleByStringLiteral, ExpressibleByStringInterpolation, ExpressibleByBooleanLiteral, ExpressibleByIntegerLiteral,
	ExpressibleByArrayLiteral, ExpressibleByDictionaryLiteral, ExpressibleByNilLiteral
{
	public init(stringLiteral value: String) { self = .string(value) }
	public init(booleanLiteral value: Bool) { self = .bool(value) }
	public init(integerLiteral value: Int) { self = .number(Double(value)) }
	public init(arrayLiteral elements: JSONValue...) { self = .array(elements) }
	public init(dictionaryLiteral elements: (String, JSONValue)...) {
		self = .object(Dictionary(elements, uniquingKeysWith: { _, last in last }))
	}
	public init(nilLiteral: ()) { self = .null }
}

/// RFC 3339 dates as JMAP writes them (`2026-12-17T10:00:00.000Z`, with or without fractions), as Unix seconds.
public enum RFC3339 {
	// ISO8601DateFormatter is thread-safe; one of each, made once.
	nonisolated(unsafe) private static let withFractions: ISO8601DateFormatter = {
		let formatter = ISO8601DateFormatter()
		formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
		return formatter
	}()
	nonisolated(unsafe) private static let plain: ISO8601DateFormatter = {
		let formatter = ISO8601DateFormatter()
		formatter.formatOptions = [.withInternetDateTime]
		return formatter
	}()

	public static func seconds(_ text: String) -> Int64? {
		if let date = withFractions.date(from: text) { return Int64(date.timeIntervalSince1970.rounded(.down)) }
		if let date = plain.date(from: text) { return Int64(date.timeIntervalSince1970) }
		return nil
	}
}
