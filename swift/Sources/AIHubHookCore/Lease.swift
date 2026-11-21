// Lease.swift — Task 2.5: the write lease of a worktree, read from `state/leases/<worktree-id>.json` (spec §9). The
// daemon/CLI write leases (M9/M11); the fast path only reads one small file. A lease blocks edits only while its holder
// is active: heartbeat younger than `policy.leaseIdleMs` and not past `expiresAt`.
import Foundation

public struct LeaseRecord: Equatable, Sendable {
    public let worktree: String
    public let worktreeId: String
    public let app: App
    public let sessionId: String
    public let acquiredAt: Int
    public let heartbeatAt: Int
    public let expiresAt: Int

    public init(worktree: String, worktreeId: String, app: App, sessionId: String, acquiredAt: Int, heartbeatAt: Int, expiresAt: Int) {
        self.worktree = worktree; self.worktreeId = worktreeId; self.app = app; self.sessionId = sessionId
        self.acquiredAt = acquiredAt; self.heartbeatAt = heartbeatAt; self.expiresAt = expiresAt
    }

    /// The on-disk form (key order fixed; the daemon writes the same keys).
    public var json: [UInt8] {
        JSONWriter.write(.object([
            ("v", .int(1)), ("worktree", .string(worktree)), ("worktreeId", .string(worktreeId)), ("app", .string(app.rawValue)),
            ("sessionId", .string(sessionId)), ("acquiredAt", .int(acquiredAt)), ("heartbeatAt", .int(heartbeatAt)),
            ("expiresAt", .int(expiresAt)),
        ]))
    }
}

public enum LeaseVerdict: Equatable, Sendable {
    case missing
    case own
    case expired(holder: App)
    case idle(holder: App)
    case held(holder: App)
    case invalid(String)

    public var blocks: Bool { if case .held = self { return true }; return false }
}

public enum Lease {
    public static func parse(_ bytes: [UInt8]) -> LeaseRecord? {
        guard let any = try? JSONSerialization.jsonObject(with: Data(bytes)), let d = any as? [String: Any],
              (d["v"] as? NSNumber)?.intValue == 1,
              let worktree = d["worktree"] as? String, let wid = d["worktreeId"] as? String,
              let appRaw = d["app"] as? String, let app = App(rawValue: appRaw),
              let sid = d["sessionId"] as? String, !sid.isEmpty,
              let acq = (d["acquiredAt"] as? NSNumber)?.intValue, let hb = (d["heartbeatAt"] as? NSNumber)?.intValue,
              let exp = (d["expiresAt"] as? NSNumber)?.intValue else { return nil }
        return LeaseRecord(worktree: worktree, worktreeId: wid, app: app, sessionId: sid, acquiredAt: acq, heartbeatAt: hb, expiresAt: exp)
    }

    public static func check(paths: HubPaths, worktreeId: String, app: App, sessionId: String, nowMs: Int, idleMs: Int) -> LeaseVerdict {
        guard let file = paths.leaseFile(worktreeId: worktreeId) else { return .invalid("bad worktree id") }
        let bytes: [UInt8]
        do { bytes = try FS.read(file, limit: 64 << 10) } catch let e as FSError {
            return e.isNotFound ? .missing : .invalid("lease unreadable: \(e)")
        } catch { return .invalid("lease unreadable") }
        guard let l = parse(bytes) else { return .invalid("lease file is not a valid lease record") }
        if l.worktreeId != worktreeId { return .invalid("lease file names another worktree") }
        if l.app == app && l.sessionId == sessionId { return .own }
        if nowMs >= l.expiresAt { return .expired(holder: l.app) }
        if nowMs - l.heartbeatAt >= idleMs { return .idle(holder: l.app) }
        return .held(holder: l.app)
    }

    public static func denyMessage(holder: App) -> String {
        "AI Hub: this worktree is in use by \(holder.rawValue); continue in a separate worktree."
    }
}
