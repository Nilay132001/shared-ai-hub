// EditGate.swift — Task 2.10: the first edit of a session is denied until takeover_task / verify_context (M9/M10) has
// recorded `state/verified/<session-key>.json` for that session (spec §6 step 4). A missing, unparseable or mismatched
// record is "not verified" (deny); an I/O error other than "not found" is an internal error (allow + note, spec §8).
//
// Amendment 2026-11-13 (M9 review I4; contract draft v7): a verification is scoped. Record v2 names the worktree and the
// lease epoch it was granted for (`worktreeId`, `leaseAcquiredAt` = the `acquiredAt` of the lease M9 transferred to the
// session). The hook accepts it only in that worktree, and only while that same lease is held by that same session: once
// the lease moves to another app and comes back, its `acquiredAt` changes and the session must verify again. A v1 record
// (unscoped) never unlocks the gate.
import Foundation

public struct VerifiedRecord: Equatable, Sendable {
    public let app: App
    public let sessionId: String
    public let worktreeId: String       // 64 hex: the worktree this verification is for
    public let leaseAcquiredAt: Int      // the `acquiredAt` of the lease held when it was recorded (the lease epoch)
    public let at: Int
    public let via: String               // takeover_task | verify_context

    public init(app: App, sessionId: String, worktreeId: String, leaseAcquiredAt: Int, at: Int, via: String) {
        self.app = app; self.sessionId = sessionId; self.worktreeId = worktreeId; self.leaseAcquiredAt = leaseAcquiredAt
        self.at = at; self.via = via
    }

    public var json: [UInt8] {
        JSONWriter.write(.object([("v", .int(2)), ("app", .string(app.rawValue)), ("sessionId", .string(sessionId)),
                                  ("worktreeId", .string(worktreeId)), ("leaseAcquiredAt", .int(leaseAcquiredAt)),
                                  ("at", .int(at)), ("via", .string(via))]))
    }
}

public enum GateVerdict: Equatable, Sendable {
    case off
    case verified
    case unverified(String)
    case ioError(String)

    public var blocks: Bool { if case .unverified = self { return true }; return false }
}

public enum EditGate {
    /// - Parameters:
    ///   - worktreeId: the worktree of this hook call (nil: not in a git work tree → never verified)
    ///   - lease: the current lease of that worktree (`Lease.read`), or nil when there is none / it is unreadable
    public static func check(verifiedFile: String?, app: App, sessionId: String, worktreeId: String?, lease: LeaseRecord?,
                             enabled: Bool) -> GateVerdict {
        guard enabled else { return .off }
        guard let file = verifiedFile else { return .unverified("no session id") }
        let bytes: [UInt8]
        do { bytes = try FS.read(file, limit: 64 << 10) } catch let e as FSError {
            return e.isNotFound ? .unverified("no verification recorded") : .ioError("verification record unreadable: \(e)")
        } catch { return .ioError("verification record unreadable") }
        guard let any = try? JSONSerialization.jsonObject(with: Data(bytes)), let d = any as? [String: Any],
              (d["v"] as? NSNumber)?.intValue == 2, d["app"] as? String == app.rawValue, d["sessionId"] as? String == sessionId,
              let wid = d["worktreeId"] as? String, let epoch = (d["leaseAcquiredAt"] as? NSNumber)?.intValue,
              let via = d["via"] as? String, via == "takeover_task" || via == "verify_context" else {
            return .unverified("verification record invalid")
        }
        guard let current = worktreeId, wid == current else { return .unverified("verified for another worktree") }
        guard let l = lease, l.worktreeId == current, l.app == app, l.sessionId == sessionId, l.acquiredAt == epoch else {
            return .unverified("verified under an earlier lease")
        }
        return .verified
    }

    public static let denyMessage = "AI Hub: edits in this session are held until the task context is verified. "
        + "Call the AI Hub takeover_task tool or run `aihub takeover`, resolve or defer any uncertain items, then retry."
}
