// FSWatchProtocol.swift — the aihub-fswatch <-> daemon stream (contract m7-attribution.md §1, draft v1).
// Messages are built as JSONValue in contract key order and CRC-framed with AIHubHookCore.Frame, so the bytes equal
// encodeFrame() in packages/core/src/frame.ts (golden: testdata/contracts/fswatch/v1/messages.json).
import CryptoKit
import Foundation
import AIHubHookCore

public enum FSWatchLimits {
    public static let maxFlushPaths = 10_000
    public static let maxBatchChanges = 1_000
    public static let maxPathBytes = 1_024
    public static let maxLineBytes = 1_048_576
}

/// Vocabulary order is significant: a change's flags are emitted in this order.
public enum FSFlag: String, CaseIterable, Sendable, Comparable {
    case created, removed, renamed, modified
    case inodeMeta = "inode-meta", xattr, owner
    case isDir = "is-dir", isFile = "is-file", isSymlink = "is-symlink", gitMeta = "git-meta"
    var rank: Int { FSFlag.allCases.firstIndex(of: self)! }
    public static func < (a: FSFlag, b: FSFlag) -> Bool { a.rank < b.rank }
}

public enum RescanReason: String, Sendable {
    case mustScanSubdirs = "must-scan-subdirs", userDropped = "user-dropped", kernelDropped = "kernel-dropped"
    case rootChanged = "root-changed", eventIdWrapped = "event-id-wrapped", overflow, historyDoneGap = "history-done-gap"
}

public struct FSChange: Equatable, Sendable {
    public let path: String
    public let flags: [FSFlag]
    public init(path: String, flags: [FSFlag]) { self.path = path; self.flags = flags.sorted() }
}

public enum FSMessage: Equatable, Sendable {
    case hello(helperVersion: String, pid: Int)
    case watching(worktree: String, deviceUuid: String?, currentEventId: UInt64)
    case batch(worktree: String, seq: Int, eventIdFrom: UInt64, eventIdTo: UInt64, at: Int, changes: [FSChange], coalesced: Int, part: Int, parts: Int)
    case mustRescan(worktree: String, seq: Int, path: String, reason: RescanReason, eventIdTo: UInt64?)
    case error(worktree: String?, code: String, message: String)
    case heartbeat(at: Int)
    case bye

    public var json: JSONValue {
        switch self {
        case let .hello(v, pid):
            return .object([("v", .int(1)), ("t", .string("hello")), ("helperVersion", .string(v)), ("pid", .int(pid))])
        case let .watching(w, uuid, current):
            return .object([("v", .int(1)), ("t", .string("watching")), ("worktree", .string(w)),
                            ("deviceUuid", uuid.map { .string($0) } ?? .null), ("currentEventId", .string(String(current)))])
        case let .batch(w, seq, from, to, at, changes, coalesced, part, parts):
            let cs: [JSONValue] = changes.map { .object([("path", .string($0.path)), ("flags", .array($0.flags.map { .string($0.rawValue) }))]) }
            return .object([("v", .int(1)), ("t", .string("batch")), ("worktree", .string(w)), ("seq", .int(seq)),
                            ("eventIdFrom", .string(String(from))), ("eventIdTo", .string(String(to))), ("at", .int(at)),
                            ("changes", .array(cs)), ("coalesced", .int(coalesced)), ("part", .int(part)), ("parts", .int(parts))])
        case let .mustRescan(w, seq, path, reason, to):
            return .object([("v", .int(1)), ("t", .string("must-rescan")), ("worktree", .string(w)), ("seq", .int(seq)),
                            ("path", .string(path)), ("reason", .string(reason.rawValue)), ("eventIdTo", to.map { .string(String($0)) } ?? .null)])
        case let .error(w, code, message):
            return .object([("v", .int(1)), ("t", .string("error")), ("worktree", w.map { .string($0) } ?? .null),
                            ("code", .string(code)), ("message", .string(message))])
        case let .heartbeat(at):
            return .object([("v", .int(1)), ("t", .string("heartbeat")), ("at", .int(at))])
        case .bye:
            return .object([("v", .int(1)), ("t", .string("bye"))])
        }
    }

    /// One CRC-framed line, `<json>\t<crc32>\n`.
    public var line: [UInt8] { Frame.encode(json: JSONWriter.write(json)) }
}

public enum FSCommand: Equatable, Sendable {
    case watch(worktree: String, root: String, sinceEventId: UInt64?)
    case unwatch(worktree: String)
    case shutdown

    public enum ParseError: Error, Equatable { case frame(String), shape(String) }

    /// Parse one framed line from the daemon. Strict: unknown keys or types are rejected.
    public static func parse(line: [UInt8]) -> Result<FSCommand, ParseError> {
        let verdict = Frame.decode(line: line)
        guard verdict == .ok else { return .failure(.frame(verdict.reason ?? "?")) }
        var body = line
        if body.last == UInt8(ascii: "\n") { body.removeLast() }
        if body.last == UInt8(ascii: "\r") { body.removeLast() }
        let json = Array(body[..<body.lastIndex(of: UInt8(ascii: "\t"))!])
        guard let o = try? JSONSerialization.jsonObject(with: Data(json)) as? [String: Any],
              (o["v"] as? NSNumber)?.intValue == 1, let t = o["t"] as? String else { return .failure(.shape("not a v1 command")) }
        func keys(_ k: Set<String>) -> Bool { Set(o.keys) == k }
        switch t {
        case "watch":
            guard keys(["v", "t", "worktree", "root", "sinceEventId"]), let w = o["worktree"] as? String, isWorktreeId(w),
                  let root = o["root"] as? String, root.hasPrefix("/") else { return .failure(.shape("watch fields")) }
            if o["sinceEventId"] is NSNull { return .success(.watch(worktree: w, root: root, sinceEventId: nil)) }
            guard let s = o["sinceEventId"] as? String, let id = UInt64(s), String(id) == s else { return .failure(.shape("sinceEventId")) }
            return .success(.watch(worktree: w, root: root, sinceEventId: id))
        case "unwatch":
            guard keys(["v", "t", "worktree"]), let w = o["worktree"] as? String, isWorktreeId(w) else { return .failure(.shape("unwatch fields")) }
            return .success(.unwatch(worktree: w))
        case "shutdown":
            return keys(["v", "t"]) ? .success(.shutdown) : .failure(.shape("shutdown fields"))
        default:
            return .failure(.shape("unknown t"))
        }
    }

    static func isWorktreeId(_ s: String) -> Bool {
        s.utf8.count == 64 && s.utf8.allSatisfy { ($0 >= 48 && $0 <= 57) || ($0 >= 97 && $0 <= 102) }
    }
}

/// M2 rule: worktreeId = lowercase hex sha256 of the UTF-8 bytes of the canonical root.
public func worktreeIdOf(canonicalRoot: String) -> String {
    SHA256.hash(data: Data(canonicalRoot.utf8)).map { String(format: "%02x", $0) }.joined()
}
