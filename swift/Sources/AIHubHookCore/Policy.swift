// Policy.swift — Task 2.2: reader for `config/policy.compiled.json` (written by the daemon/CLI from M3/M5; M2 ships only
// the golden fixture testdata/policy/golden.json). Strict: any missing key, unknown key, wrong type or unknown value
// rejects the whole file, and the hook then uses the built-in conservative default.
import Foundation

/// Reason classes the guard can produce. `policy.denyClasses` and `policy.riskyClasses` may name only these.
public enum GuardClass: String, CaseIterable, Sendable {
    case gitPushProtected = "git-push-protected"
    case gitForcePush = "git-force-push"
    case restrictedPath = "restricted-path"
    case gitResetHard = "git-reset-hard"
    case gitCleanForce = "git-clean-force"
    case gitCheckoutDiscard = "git-checkout-discard"
    case gitStashDrop = "git-stash-drop"
    case gitBranchForceDelete = "git-branch-force-delete"
    case gitWorktreeForceRemove = "git-worktree-force-remove"
    case gitHistoryRewrite = "git-history-rewrite"
    case massDelete = "mass-delete"
    case migration = "migration"
    case productionTool = "production-tool"
}

public enum RiskyAction: String, Sendable { case deny, allow }

public struct ProjectEntry: Equatable, Sendable {
    public let root: String
    public let access: String          // restricted | internal | open
    public let providers: [App]
    public init(root: String, access: String, providers: [App]) { self.root = root; self.access = access; self.providers = providers }
}

public struct Policy: Equatable, Sendable {
    public var version = 1
    public var editGate: Bool
    public var staleCheck: Bool
    public var riskyAction: RiskyAction
    public var denyClasses: Set<GuardClass>
    public var riskyClasses: Set<GuardClass>
    public var protectedBranches: [String]
    public var productionTools: [String]
    public var restrictedPaths: [String]
    public var secretPatterns: [String]
    public var leaseIdleMs: Int
    public var staleMaxBytes: Int
    public var packetMaxBytes: Int
    public var projects: [ProjectEntry]

    /// Used when the cache is missing or invalid: risky commands denied (no snapshot/recovery system exists yet), edit-gate
    /// enforcement off (Nilay, 2026-11-13: off until M9 Take Over works and is verified), default secret and restricted
    /// patterns, every project restricted.
    public static let builtInDefault = Policy(
        editGate: false, staleCheck: true, riskyAction: .deny,
        denyClasses: [.gitPushProtected, .gitForcePush, .restrictedPath],
        riskyClasses: [.gitResetHard, .gitCleanForce, .gitCheckoutDiscard, .gitStashDrop, .gitBranchForceDelete,
                       .gitWorktreeForceRemove, .gitHistoryRewrite, .massDelete, .migration],
        protectedBranches: ["main", "master"],
        productionTools: ["rds-connect", "cw-logs", "cp-read", "psql", "aws", "chamber"],
        restrictedPaths: PathClass.defaultRestrictedPaths, secretPatterns: PathClass.defaultSecretPatterns,
        leaseIdleMs: 15 * 60 * 1000, staleMaxBytes: 5 << 20, packetMaxBytes: 16 << 10, projects: [])

    /// Decision 6 (2026-11-13): context packets are at most 64 KB (packet file and emitted briefing alike).
    public static let packetCap = 64 << 10

    public static let keys: Set<String> = [
        "version", "editGate", "staleCheck", "riskyAction", "denyClasses", "riskyClasses", "protectedBranches", "productionTools",
        "restrictedPaths", "secretPatterns", "leaseIdleMs", "staleMaxBytes", "packetMaxBytes", "projects",
    ]

    public struct Invalid: Error, Equatable, CustomStringConvertible {
        public let reason: String
        public var description: String { reason }
    }

    /// The policy and, when the built-in default was used, why.
    public static func load(path: String) -> (policy: Policy, note: String?) {
        let bytes: [UInt8]
        do { bytes = try FS.read(path, limit: 1 << 20) } catch let e as FSError {
            return (builtInDefault, e.isNotFound ? "policy cache missing" : "policy cache unreadable: \(e)")
        } catch { return (builtInDefault, "policy cache unreadable") }
        do {
            let parsed = try parse(bytes)
            let floored = parsed.withFloors()
            return (floored, floored == parsed ? nil : "policy cache is below the built-in floors; floors applied")
        } catch let e as Invalid {
            return (builtInDefault, "policy cache invalid: \(e.reason)")
        } catch { return (builtInDefault, "policy cache invalid") }
    }

    /// Fix round 1 (security review I10): the hub home is writable by the agent's uid, so a policy file may add rules but
    /// never remove the built-in floors: always-deny classes, default stores and secret patterns, main/master protected.
    public static let floorDenyClasses: Set<GuardClass> = [.gitPushProtected, .gitForcePush, .restrictedPath]

    public func withFloors() -> Policy {
        var p = self
        p.denyClasses.formUnion(Self.floorDenyClasses)
        p.riskyClasses.subtract(Self.floorDenyClasses)
        func add(_ xs: [String], _ floor: [String]) -> [String] { xs + floor.filter { !xs.contains($0) } }
        p.restrictedPaths = add(p.restrictedPaths, PathClass.defaultRestrictedPaths)
        p.secretPatterns = add(p.secretPatterns, PathClass.defaultSecretPatterns)
        p.protectedBranches = add(p.protectedBranches, ["main", "master"])
        return p
    }

    public static func parse(_ bytes: [UInt8]) throws -> Policy {
        guard let any = try? JSONSerialization.jsonObject(with: Data(bytes)), let d = any as? [String: Any] else {
            throw Invalid(reason: "not a JSON object")
        }
        let extra = Set(d.keys).subtracting(keys), missing = keys.subtracting(d.keys)
        // the count only: key names come from a file the agent may write and must not reach the app (security minor 2)
        if !extra.isEmpty { throw Invalid(reason: "\(extra.count) unknown key(s)") }
        if !missing.isEmpty { throw Invalid(reason: "missing keys \(missing.sorted())") }
        guard int(d["version"]) == 1 else { throw Invalid(reason: "unsupported version") }
        guard let editGate = bool(d["editGate"]) else { throw Invalid(reason: "editGate") }
        guard let staleCheck = bool(d["staleCheck"]) else { throw Invalid(reason: "staleCheck") }
        guard let ra = d["riskyAction"] as? String, let riskyAction = RiskyAction(rawValue: ra) else { throw Invalid(reason: "riskyAction") }
        let deny = try classes(d["denyClasses"], "denyClasses"), risky = try classes(d["riskyClasses"], "riskyClasses")
        if !deny.isDisjoint(with: risky) { throw Invalid(reason: "a class is both deny and risky") }
        // decision 4: production tools are flagged and taint the session, never denied for that reason
        if deny.contains(.productionTool) || risky.contains(.productionTool) { throw Invalid(reason: "production-tool may not be denied") }
        let branches = try strings(d["protectedBranches"], "protectedBranches")
        let tools = try strings(d["productionTools"], "productionTools")
        let restricted = try strings(d["restrictedPaths"], "restrictedPaths")
        let secrets = try strings(d["secretPatterns"], "secretPatterns")
        guard let idle = int(d["leaseIdleMs"]), idle > 0 else { throw Invalid(reason: "leaseIdleMs") }
        guard let stale = int(d["staleMaxBytes"]), stale >= 0 else { throw Invalid(reason: "staleMaxBytes") }
        guard let packet = int(d["packetMaxBytes"]), (1024...packetCap).contains(packet) else { throw Invalid(reason: "packetMaxBytes") }
        guard let rawProjects = d["projects"] as? [Any] else { throw Invalid(reason: "projects") }
        var projects: [ProjectEntry] = []
        for p in rawProjects {
            guard let o = p as? [String: Any], Set(o.keys) == ["root", "access", "providers"],
                  let root = o["root"] as? String, root.utf8.first == UInt8(ascii: "/"),
                  let access = o["access"] as? String, ["restricted", "internal", "open"].contains(access),
                  let provs = o["providers"] as? [String] else { throw Invalid(reason: "project entry") }
            let apps = provs.compactMap(App.init(rawValue:))
            if apps.count != provs.count { throw Invalid(reason: "project provider") }
            projects.append(ProjectEntry(root: root, access: access, providers: apps))
        }
        return Policy(editGate: editGate, staleCheck: staleCheck, riskyAction: riskyAction, denyClasses: deny, riskyClasses: risky,
                      protectedBranches: branches, productionTools: tools, restrictedPaths: restricted, secretPatterns: secrets,
                      leaseIdleMs: idle, staleMaxBytes: stale, packetMaxBytes: packet, projects: projects)
    }

    /// The project whose root is the longest prefix of `root`; unknown projects are restricted with no providers.
    public func project(forRoot root: String?) -> ProjectEntry {
        let fallback = ProjectEntry(root: root ?? "", access: "restricted", providers: [])
        guard let r = root else { return fallback }
        let rb = Array(r.utf8)
        let matches = projects.filter { p in
            let pb = Array(p.root.utf8)
            return rb == pb || (rb.starts(with: pb) && (pb.last == UInt8(ascii: "/") || rb[pb.count] == UInt8(ascii: "/")))
        }
        return matches.max { $0.root.utf8.count < $1.root.utf8.count } ?? fallback
    }

    /// Classes that fail closed when the hook hits an internal error (spec §8: "guard fails closed only for the risky list").
    public var failClosed: Set<GuardClass> { denyClasses.union(riskyClasses) }

    private static func bool(_ v: Any?) -> Bool? {
        guard let n = v as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() else { return nil }
        return n.boolValue
    }

    private static func int(_ v: Any?) -> Int? {
        guard let n = v as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID() else { return nil }
        let d = n.doubleValue
        return d.rounded() == d && abs(d) < 9.0e15 ? Int(d) : nil
    }

    private static func strings(_ v: Any?, _ name: String) throws -> [String] {
        guard let a = v as? [Any], let s = a as? [String], s.allSatisfy({ !$0.isEmpty }) else { throw Invalid(reason: name) }
        return s
    }

    private static func classes(_ v: Any?, _ name: String) throws -> Set<GuardClass> {
        let s = try strings(v, name)
        let c = s.compactMap(GuardClass.init(rawValue:))
        if c.count != s.count { throw Invalid(reason: "\(name): unknown class") }
        return Set(c)
    }
}
