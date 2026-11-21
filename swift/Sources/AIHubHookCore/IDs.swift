// IDs.swift — the Swift side of packages/core/src/ids.ts (event ids, session keys, worktree ids, ULIDs).
import Darwin

public enum App: String, CaseIterable, Sendable { case claude, codex, cursor }

public enum EventSource: Equatable, Sendable {
    case recordId(String)
    case hookSeq(Int)
}

public enum IDs {
    static let crockford = Array("0123456789ABCDEFGHJKMNPQRSTVWXYZ".utf8)

    /// sha256(app NUL sessionId NUL event NUL ("record:" id | "hook:" seq)); nil where ids.ts throws.
    public static func eventId(app: App, sessionId: String, event: String, source: EventSource) -> String? {
        if sessionId.contains("\0") || event.isEmpty || event.contains("\0") { return nil }
        let tail: String
        switch source {
        case .recordId(let r):
            if r.contains("\0") { return nil }
            tail = "record:\(r)"
        case .hookSeq(let n):
            if n < 0 || n > 9_007_199_254_740_991 { return nil }
            tail = "hook:\(n)"
        }
        return FS.sha256Hex("\(app.rawValue)\0\(sessionId)\0\(event)\0\(tail)")
    }

    /// sha256(app NUL sessionId): the file-name key for per-session state. nil for an empty or NUL-containing id.
    public static func sessionKey(app: App, sessionId: String) -> String? {
        if sessionId.isEmpty || sessionId.contains("\0") { return nil }
        return FS.sha256Hex("\(app.rawValue)\0\(sessionId)")
    }

    public static func worktreeId(canonicalPath: String) -> String { FS.sha256Hex(canonicalPath) }

    /// realpath(cwd), then the nearest ancestor (or itself) that contains `.git`; nil if none or unresolvable.
    public static func worktreeRoot(cwd: String) -> String? {
        guard var d = FS.realpath(cwd) else { return nil }
        while true {
            if FS.exists(d == "/" ? "/.git" : d + "/.git") { return d }
            if d == "/" { return nil }
            let up = parent(d)
            d = up
        }
    }

    static func parent(_ p: String) -> String {
        let b = Array(p.utf8)
        guard let i = b.lastIndex(of: UInt8(ascii: "/")), i > 0 else { return "/" }
        return String(decoding: b[0..<i], as: UTF8.self)
    }

    public static func ulidTimePrefix(_ ms: Int) -> String? {
        if ms < 0 || ms > (1 << 48) - 1 { return nil }
        var t = ms
        var out = [UInt8](repeating: 0, count: 10)
        for i in stride(from: 9, through: 0, by: -1) { out[i] = crockford[t % 32]; t /= 32 }
        return String(decoding: out, as: UTF8.self)
    }

    public static func ulidTime(_ id: String) -> Int? {
        var t = 0
        for c in id.utf8.prefix(10) {
            guard let v = crockford.firstIndex(of: c) else { return nil }
            t = t * 32 + v
        }
        return t
    }

    /// A fresh ULID: time prefix + 16 random Crockford digits (arc4random_buf). One per hook call, so no monotonic state.
    public static func ulid(nowMs: Int) -> String {
        var rnd = [UInt8](repeating: 0, count: 16)
        arc4random_buf(&rnd, 16)
        let prefix = ulidTimePrefix(min(max(nowMs, 0), (1 << 48) - 1))!
        return prefix + String(decoding: rnd.map { crockford[Int($0 % 32)] }, as: UTF8.self)
    }

    public static func nowMs() -> Int {
        var tv = timeval()
        gettimeofday(&tv, nil)
        return Int(tv.tv_sec) * 1000 + Int(tv.tv_usec) / 1000
    }
}
