// HubPaths.swift — the Swift side of packages/core/src/paths.ts. Pure: creates nothing.
public struct HubPaths: Equatable, Sendable {
    public let home, config, projectsFile, policyCompiled, spool, spoolFile, db, dbFile: String
    public let snapshots, clones, packets, audit, logs, state, leases, seen, verified, taint: String

    public init(home: String) {
        self.home = home
        // like node's path.join: trailing slashes of the home do not double up (plan review M5; vector paths.json)
        var base = home
        while base.count > 1 && base.hasSuffix("/") { base.removeLast() }
        let root = base == "/" ? "" : base
        func d(_ parts: String...) -> String { ([root] + parts).joined(separator: "/") }
        config = d("config"); projectsFile = d("config", "projects.toml"); policyCompiled = d("config", "policy.compiled.json")
        spool = d("spool"); spoolFile = d("spool", "events.ndjson"); db = d("db"); dbFile = d("db", "aihub.sqlite")
        snapshots = d("snapshots"); clones = d("clones"); packets = d("packets"); audit = d("audit"); logs = d("logs")
        state = d("state"); leases = d("state", "leases"); seen = d("state", "seen"); verified = d("state", "verified")
        taint = d("state", "taint")
    }

    public enum HomeError: Error, Equatable { case notAbsolute(String) }

    /// AIHUB_HOME if set and non-empty (must be absolute), else `<user home>/Library/Application Support/AIHub`.
    public static func hubHome(env: [String: String]) throws -> String {
        if let v = env["AIHUB_HOME"], !v.isEmpty {
            guard v.utf8.first == UInt8(ascii: "/") else { throw HomeError.notAbsolute(v) }
            return v
        }
        return FS.userHome(env) + "/Library/Application Support/AIHub"
    }

    static func isHex64(_ s: String) -> Bool {
        s.utf8.count == 64 && s.utf8.allSatisfy { ($0 >= 48 && $0 <= 57) || ($0 >= 97 && $0 <= 102) }
    }

    static func isUlid(_ s: String) -> Bool {
        s.utf8.count == 26 && s.utf8.allSatisfy { IDs.crockford.contains($0) }
    }

    public func leaseFile(worktreeId w: String) -> String? { Self.isHex64(w) ? "\(leases)/\(w).json" : nil }
    public func seenFile(sessionKey k: String) -> String? { Self.isHex64(k) ? "\(seen)/\(k).json" : nil }
    public func verifiedFile(sessionKey k: String) -> String? { Self.isHex64(k) ? "\(verified)/\(k).json" : nil }
    public func taintFile(sessionKey k: String) -> String? { Self.isHex64(k) ? "\(taint)/\(k).json" : nil }
    public func packetFile(worktreeId w: String) -> String? { Self.isHex64(w) ? "\(packets)/\(w).json" : nil }
    public func cloneDir(sessionKey k: String, ulid u: String) -> String? {
        Self.isHex64(k) && Self.isUlid(u) ? "\(clones)/\(k)/\(u)" : nil
    }
}
