// Codec.swift — CRC32 (IEEE, same as node:zlib crc32), the CRC-framed NDJSON line format of packages/core/src/frame.ts,
// and a JSON writer whose output is byte-identical to JavaScript's JSON.stringify for the values the hook writes.
import Foundation

public enum CRC32 {
    private static let table: [UInt32] = (0..<256).map { i -> UInt32 in
        var c = UInt32(i)
        for _ in 0..<8 { c = (c & 1) != 0 ? 0xEDB8_8320 ^ (c >> 1) : c >> 1 }
        return c
    }

    public static func checksum<S: Sequence>(_ bytes: S) -> UInt32 where S.Element == UInt8 {
        var c: UInt32 = 0xFFFF_FFFF
        for b in bytes { c = table[Int((c ^ UInt32(b)) & 0xFF)] ^ (c >> 8) }
        return c ^ 0xFFFF_FFFF
    }

    /// Lowercase, zero-padded 8 hex digits over the exact UTF-8 bytes.
    public static func hex8<S: Sequence>(_ bytes: S) -> String where S.Element == UInt8 {
        let s = String(checksum(bytes), radix: 16)
        return String(repeating: "0", count: 8 - s.count) + s
    }
}

public enum FrameVerdict: Equatable, Sendable {
    case ok
    case empty, truncated, badCrc, badJson, notObject

    /// The reason string used by packages/core/src/frame.ts.
    public var reason: String? {
        switch self {
        case .ok: return nil
        case .empty: return "empty"
        case .truncated: return "truncated"
        case .badCrc: return "bad-crc"
        case .badJson: return "bad-json"
        case .notObject: return "not-object"
        }
    }
}

public enum Frame {
    private static let tab = UInt8(ascii: "\t"), newline = UInt8(ascii: "\n"), cr = UInt8(ascii: "\r")

    /// `<json>\t<crc32 hex8>\n` — the caller passes the exact JSON bytes that will be written.
    public static func encode(json: [UInt8]) -> [UInt8] {
        var out = json
        out.reserveCapacity(json.count + 10)
        out.append(tab)
        out.append(contentsOf: Array(CRC32.hex8(json).utf8))
        out.append(newline)
        return out
    }

    private static func isLowerHex(_ b: UInt8) -> Bool { (b >= 48 && b <= 57) || (b >= 97 && b <= 102) }

    /// Same verdicts as decodeFrame in frame.ts (one line, optional trailing "\n" or "\r\n").
    public static func decode(line input: [UInt8]) -> FrameVerdict {
        var l = input[...]
        if l.last == newline { l = l.dropLast(); if l.last == cr { l = l.dropLast() } }
        if l.isEmpty { return .empty }
        guard let i = l.lastIndex(of: tab) else { return .truncated }
        let tail = l[(i + 1)...]
        if tail.count != 8 || !tail.allSatisfy(isLowerHex) {
            return tail.count <= 7 && tail.allSatisfy(isLowerHex) ? .badCrc : .truncated
        }
        let json = Array(l[l.startIndex..<i])
        if CRC32.hex8(json) != String(decoding: tail, as: UTF8.self) { return .badCrc }
        guard let v = try? JSONSerialization.jsonObject(with: Data(json), options: [.fragmentsAllowed]) else { return .badJson }
        return v is [String: Any] ? .ok : .notObject
    }
}

/// A JSON value written in insertion order, like JSON.stringify on a plain object literal.
public indirect enum JSONValue: Equatable, Sendable {
    case null
    case bool(Bool)
    case int(Int)
    case string(String)
    case array([JSONValue])
    case object([(String, JSONValue)])

    public static func == (a: JSONValue, b: JSONValue) -> Bool {
        switch (a, b) {
        case (.null, .null): return true
        case let (.bool(x), .bool(y)): return x == y
        case let (.int(x), .int(y)): return x == y
        case let (.string(x), .string(y)): return x == y
        case let (.array(x), .array(y)): return x == y
        case let (.object(x), .object(y)): return x.count == y.count && zip(x, y).allSatisfy { $0.0 == $1.0 && $0.1 == $1.1 }
        default: return false
        }
    }
}

public enum JSONWriter {
    private static let hex = Array("0123456789abcdef".utf8)

    public static func write(_ v: JSONValue) -> [UInt8] {
        var out: [UInt8] = []
        out.reserveCapacity(256)
        append(v, to: &out)
        return out
    }

    public static func append(_ v: JSONValue, to out: inout [UInt8]) {
        switch v {
        case .null: out.append(contentsOf: Array("null".utf8))
        case .bool(let b): out.append(contentsOf: Array((b ? "true" : "false").utf8))
        case .int(let n): out.append(contentsOf: Array(String(n).utf8))
        case .string(let s): appendString(s, to: &out)
        case .array(let items):
            out.append(UInt8(ascii: "["))
            for (i, item) in items.enumerated() {
                if i > 0 { out.append(UInt8(ascii: ",")) }
                append(item, to: &out)
            }
            out.append(UInt8(ascii: "]"))
        case .object(let fields):
            out.append(UInt8(ascii: "{"))
            for (i, (k, item)) in fields.enumerated() {
                if i > 0 { out.append(UInt8(ascii: ",")) }
                appendString(k, to: &out)
                out.append(UInt8(ascii: ":"))
                append(item, to: &out)
            }
            out.append(UInt8(ascii: "}"))
        }
    }

    /// JSON.stringify string escaping: `"` `\` and C0 controls only (\b \f \n \r \t short forms, others \u00xx lowercase).
    public static func appendString(_ s: String, to out: inout [UInt8]) {
        out.append(UInt8(ascii: "\""))
        for b in s.utf8 {
            switch b {
            case 0x22: out.append(contentsOf: [0x5C, 0x22])
            case 0x5C: out.append(contentsOf: [0x5C, 0x5C])
            case 0x08: out.append(contentsOf: [0x5C, UInt8(ascii: "b")])
            case 0x0C: out.append(contentsOf: [0x5C, UInt8(ascii: "f")])
            case 0x0A: out.append(contentsOf: [0x5C, UInt8(ascii: "n")])
            case 0x0D: out.append(contentsOf: [0x5C, UInt8(ascii: "r")])
            case 0x09: out.append(contentsOf: [0x5C, UInt8(ascii: "t")])
            case 0x00...0x1F:
                out.append(contentsOf: Array("\\u00".utf8))
                out.append(hex[Int(b >> 4)])
                out.append(hex[Int(b & 0xF)])
            default: out.append(b)
            }
        }
        out.append(UInt8(ascii: "\""))
    }
}
