// Packet.swift — Task 2.9: SessionStart reads the pre-built Take Over packet `packets/<worktree-id>.json` (written by the
// daemon in M9) and emits it as additional context, in the format M0 confirmed for Claude and Codex (H13). Cursor:
// BLOCKED (sessionStart did not fire in M0; the Cursor path is takeover_task / `aihub takeover`, verified in the Cursor
// lab). Restricted projects, and apps the project does not allow, get a metadata-only notice (spec §7.1).
import Darwin
import Foundation

public struct PacketRef: Equatable, Sendable {
    public let id: String            // e.g. "item:3", "decision:7", "test:last"
    public let title: String
    public init(id: String, title: String) { self.id = id; self.title = title }
}

public struct PacketRecord: Equatable, Sendable {
    public let worktree: String
    public let worktreeId: String
    public let verifiedAt: Int
    public let commit: String
    public let summary: String
    public let refs: [PacketRef]

    public init(worktree: String, worktreeId: String, verifiedAt: Int, commit: String, summary: String, refs: [PacketRef] = []) {
        self.worktree = worktree; self.worktreeId = worktreeId; self.verifiedAt = verifiedAt; self.commit = commit
        self.summary = summary; self.refs = refs
    }

    public var json: [UInt8] {
        JSONWriter.write(.object([("v", .int(1)), ("worktree", .string(worktree)), ("worktreeId", .string(worktreeId)),
                                  ("verifiedAt", .int(verifiedAt)), ("commit", .string(commit)), ("summary", .string(summary)),
                                  ("refs", .array(refs.map { .object([("id", .string($0.id)), ("title", .string($0.title))]) }))]))
    }
}

public enum PacketRead: Equatable, Sendable {
    case missing
    case invalid(String)
    case ok(PacketRecord)
}

public enum Packet {
    /// Decision 6 (2026-11-13): a packet file is at most 64 KB; the emitted briefing is shorter (policy.packetMaxBytes).
    public static let maxFileBytes = Policy.packetCap

    public static func read(file: String, worktreeId: String) -> PacketRead {
        let bytes: [UInt8]
        do { bytes = try FS.read(file, limit: maxFileBytes) } catch let e as FSError {
            if e.isNotFound { return .missing }
            if e.isTooLarge { return .invalid("packet larger than 64 KB") }
            return .invalid("packet unreadable: \(e)")
        } catch { return .invalid("packet unreadable") }
        guard let any = try? JSONSerialization.jsonObject(with: Data(bytes)), let d = any as? [String: Any],
              (d["v"] as? NSNumber)?.intValue == 1, let wt = d["worktree"] as? String, let wid = d["worktreeId"] as? String,
              let at = (d["verifiedAt"] as? NSNumber)?.intValue, let commit = d["commit"] as? String,
              let summary = d["summary"] as? String, let rawRefs = d["refs"] as? [[String: Any]] else {
            return .invalid("packet is not a valid packet record")
        }
        var refs: [PacketRef] = []
        for r in rawRefs {
            guard let id = r["id"] as? String, let title = r["title"] as? String else { return .invalid("packet ref is invalid") }
            refs.append(PacketRef(id: id, title: title))
        }
        if wid != worktreeId { return .invalid("packet names another worktree") }
        return .ok(PacketRecord(worktree: wt, worktreeId: wid, verifiedAt: at, commit: commit, summary: summary, refs: refs))
    }

    /// UTC ISO-8601 without fractions, e.g. 2023-11-14T22:13:20Z.
    public static func iso(_ ms: Int) -> String {
        var t = time_t(ms / 1000)
        var tm = tm()
        gmtime_r(&t, &tm)
        func p2(_ v: Int32) -> String { v < 10 ? "0\(v)" : "\(v)" }
        return "\(tm.tm_year + 1900)-\(p2(tm.tm_mon + 1))-\(p2(tm.tm_mday))T\(p2(tm.tm_hour)):\(p2(tm.tm_min)):\(p2(tm.tm_sec))Z"
    }

    public static let truncatedNote = "\n[packet truncated; call takeover_task or run `aihub takeover` for the full briefing]"

    /// The context text for `app`, or the metadata-only notice when the project policy does not allow it.
    public static func render(_ r: PacketRecord, project: ProjectEntry, app: App, maxBytes: Int) -> String {
        if project.access == "restricted" || !project.providers.contains(app) {
            return "AI Hub: a Take Over packet exists for this worktree (verified \(iso(r.verifiedAt))), but this project is "
                + "restricted for \(app.rawValue), so its content is withheld. Run `aihub takeover` to see what may be shared."
        }
        let header = "AI Hub Take Over packet, verified \(iso(r.verifiedAt)) at commit \(r.commit). "
            + "Call takeover_task (or run `aihub takeover`) before editing.\n\n"
        var full = header + r.summary
        if !r.refs.isEmpty {
            full += "\n\nDetails on demand (takeover_task with the ref, or `aihub show <ref>`):"
            for ref in r.refs { full += "\n- \(ref.id): \(ref.title)" }
        }
        if full.utf8.count <= maxBytes { return full }
        let budget = max(0, maxBytes - truncatedNote.utf8.count)
        var cut = Array(full.utf8.prefix(budget))
        while let last = cut.last, (last & 0xC0) == 0x80 { cut.removeLast() }       // drop a partial UTF-8 sequence
        if let last = cut.last, last >= 0xC0 { cut.removeLast() }
        return String(decoding: cut, as: UTF8.self) + truncatedNote
    }

    /// Claude and Codex SessionStart context output (lab/lib/extract.ts contextOutput, confirmed in M0 H13).
    public static func output(event: String, text: String) -> [UInt8] {
        JSONWriter.write(.object([("hookSpecificOutput", .object([("hookEventName", .string(event)),
                                                                  ("additionalContext", .string(text))]))]))
    }
}
