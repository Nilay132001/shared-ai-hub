// Codec.swift — the byte formats the TypeScript readers parse (m5-policy.md §5, §7.1): sha256 hex, CRC-32 frames
// (`<json>\t<crc32 hex8>\n`, as packages/core/src/frame.ts), ULIDs, canonical JSON (sorted keys, unescaped slashes),
// and the TTY sanitiser that keeps agent-controlled text from forging the preview with control characters.
import CryptoKit
import Foundation

public func sha256Hex(_ d: Data) -> String { SHA256.hash(data: d).map { String(format: "%02x", $0) }.joined() }

/// Hash of an optional input file: its content hash, or the literal `absent` (same rule as the TypeScript readGate).
public func inputHash(_ d: Data?) -> String { d.map(sha256Hex) ?? "absent" }

private let crcTable: [UInt32] = (0..<256).map { i -> UInt32 in
    var c = UInt32(i)
    for _ in 0..<8 { c = (c & 1) != 0 ? 0xEDB8_8320 ^ (c >> 1) : c >> 1 }
    return c
}
public func crc32(_ d: Data) -> UInt32 {
    var c: UInt32 = 0xFFFF_FFFF
    for b in d { c = crcTable[Int((c ^ UInt32(b)) & 0xFF)] ^ (c >> 8) }
    return c ^ 0xFFFF_FFFF
}

/// Canonical JSON: keys sorted, slashes unescaped, no spaces.
public func canonicalJSON(_ v: Any) throws -> Data {
    try JSONSerialization.data(withJSONObject: v, options: [.sortedKeys, .withoutEscapingSlashes])
}

public func frame(_ v: Any) throws -> Data {
    let json = try canonicalJSON(v)
    var out = json
    out.append(contentsOf: Array("\t\(String(format: "%08x", crc32(json)))\n".utf8))
    return out
}

private let crockford = Array("0123456789ABCDEFGHJKMNPQRSTVWXYZ")
public func ulid(ms: Int64, random: () -> UInt64) -> String {
    var t = UInt64(ms)
    var time = [Character](repeating: "0", count: 10)
    for i in (0..<10).reversed() { time[i] = crockford[Int(t % 32)]; t /= 32 }
    var r1 = random(), r2 = random()
    var rand = [Character]()
    for i in 0..<16 {
        if i < 8 { rand.append(crockford[Int(r1 % 32)]); r1 /= 32 } else { rand.append(crockford[Int(r2 % 32)]); r2 /= 32 }
    }
    return String(time + rand)
}

/// Shown as-is only from an allow-list (review R5-I2): printable ASCII except `\\`, and Unicode letters (Lu/Ll/Lt/Lo) and
/// decimal digits that are not default-ignorable and not whitespace. Everything else — controls, U+2028/U+2029, format
/// characters (Cf: U+200B–U+200F, U+2060–U+2064, U+FEFF, U+061C, U+180E, bidi, tags U+E0000–E007F), variation selectors,
/// combining marks (Mn/Mc/Me), blank-looking letters (U+3164, U+115F), non-ASCII spaces and punctuation such as « » — is
/// escaped visibly as `\u{HEX}`. The backslash itself is escaped, so an escape can never be forged.
public func isShownAsIs(_ u: Unicode.Scalar) -> Bool {
    if u.value >= 0x20 && u.value <= 0x7E { return u != "\\" }
    let p = u.properties
    if p.isDefaultIgnorableCodePoint || p.isWhitespace { return false }
    switch p.generalCategory {
    case .uppercaseLetter, .lowercaseLetter, .titlecaseLetter, .otherLetter, .decimalNumber: return true
    default: return false
    }
}

public func ttySafe(_ s: String) -> String {
    var out = String.UnicodeScalarView()
    for u in s.unicodeScalars {
        if isShownAsIs(u) { out.append(u) } else { out.append(contentsOf: "\\u{\(String(u.value, radix: 16, uppercase: true))}".unicodeScalars) }
    }
    return String(out)
}

/// An input value in the dialog or summary: escaped, then put in « » — characters that are always escaped inside, so a
/// value can never close its quotes and pose as the helper's own labels (review R5-I2).
public func quoted(_ s: String) -> String { "«" + ttySafe(s) + "»" }
