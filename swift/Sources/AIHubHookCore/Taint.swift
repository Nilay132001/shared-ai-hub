// Taint.swift — Nilay's decision 4 (2026-11-13): a production tool (rds-connect, cw-logs, cp-read, psql, aws, chamber) is
// allowed but flagged. The hook writes a session taint marker `state/taint/<session-key>.json`; from then on every spool
// event of that session carries the flag `tainted`, and M5 keeps the session's content out of shared context (spec §7.1
// step 2). The marker holds only the tool names and times, never the command or its output.
import Foundation

public enum Taint {
    public static func reasons(_ file: String) -> [String]? {
        guard let bytes = try? FS.read(file, limit: 64 << 10),
              let any = try? JSONSerialization.jsonObject(with: Data(bytes)), let d = any as? [String: Any],
              (d["v"] as? NSNumber)?.intValue == 1, let r = d["reasons"] as? [String] else { return nil }
        return r
    }

    public static func isTainted(_ file: String) -> Bool { FS.exists(file) }

    public static func mark(_ file: String, app: App, sessionId: String, reasons new: [String], nowMs: Int) throws {
        let old = reasons(file) ?? []
        let merged = old + new.filter { !old.contains($0) }
        if merged == old && FS.exists(file) { return }
        try FS.mkdirs((file as NSString).deletingLastPathComponent)
        try FS.atomicWrite(file, JSONWriter.write(.object([
            ("v", .int(1)), ("app", .string(app.rawValue)), ("sessionId", .string(sessionId)), ("at", .int(nowMs)),
            ("reasons", .array(merged.map { .string($0) })),
        ])))
    }
}
