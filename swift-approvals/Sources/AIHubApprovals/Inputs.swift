// Inputs.swift — the helper reads the hub-home inputs ITSELF (never from the unprivileged CLI), exactly once: the bytes it
// shows are the bytes it hashes into the gate (review R-C1, R-I1). It shows what the runtime ENFORCES (review R3-I1): the
// project table comes from `projects.toml` (the runtime's `policyView` source, parsed with M1's grammar), and the helper
// refuses when `policy.compiled.json` (what the M2 hook enforces) disagrees with it. Every widening field is surfaced:
// access, providers, cross-project reads, production MCP servers and risky/stale settings, layer requirements.
import Foundation

public struct ProjectRow: Equatable, Sendable {
    public let root: String; public let access: String; public let providers: [String]; public let crossProjectReads: Bool
    public init(root: String, access: String, providers: [String], crossProjectReads: Bool) {
        self.root = root; self.access = access; self.providers = providers; self.crossProjectReads = crossProjectReads
    }
}

public struct HubInputs: Sendable {
    public let policySha256: String, neverIngestSha256: String, projectsSha256: String, settingsSha256: String, layersSha256: String
    public let projects: [ProjectRow]                 // from projects.toml, sorted by root
    public let riskyAction: String, staleCheck: Bool, editGate: Bool
    public let productionMcpServers: [String], extraProductionTools: [String]
    public let layers: [(root: String, required: [String])]
    public let neverIngestIds: Set<String>          // lower-cased ids
    public let neverIngestCount: Int
}

let validApps: Set<String> = ["claude", "codex", "cursor"]

/// Lexical normalisation like Node's `path.resolve` for an absolute path (M1 keys projects by realpath, else resolve).
func normalizeAbsolute(_ p: String) -> String {
    var out: [Substring] = []
    for part in p.split(separator: "/", omittingEmptySubsequences: true) {
        if part == "." { continue }
        if part == ".." { _ = out.popLast() } else { out.append(part) }
    }
    return "/" + out.joined(separator: "/")
}
func canonicalRoot(_ p: String) -> String {
    if let r = realpath(p, nil) { defer { free(r) }; return String(cString: r) }
    return normalizeAbsolute(p)
}

/// M1 `parseProjectsToml` grammar (packages/core/src/config.ts): `[projects."<abs path>"]` tables with `access`,
/// `providers`, `cross_project_reads`; `#` comments; any error rejects the whole file.
public func parseProjectsToml(_ text: String) throws -> [ProjectRow] {
    var rows: [String: (access: String?, providers: [String]?, cross: Bool?)] = [:]
    var current: String? = nil
    let header = try! NSRegularExpression(pattern: #"^\[projects\."((?:[^"\\]|\\.)*)"\]$"#)
    let kv = try! NSRegularExpression(pattern: #"^([a-z_]+)\s*=\s*(.+)$"#)
    func groups(_ re: NSRegularExpression, _ s: String) -> [String]? {
        guard let m = re.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)) else { return nil }
        return (1..<m.numberOfRanges).map { String(s[Range(m.range(at: $0), in: s)!]) }
    }
    func unescape(_ s: String) -> String { s.replacingOccurrences(of: #"\\(["\\])"#, with: "$1", options: .regularExpression) }
    func str(_ v: String) -> String? {
        let t = v.trimmingCharacters(in: .whitespaces)
        guard t.count >= 2, t.hasPrefix("\""), t.hasSuffix("\"") else { return nil }
        return unescape(String(t.dropFirst().dropLast()))
    }
    for (n, raw) in text.components(separatedBy: "\n").enumerated() {
        var line = raw
        if let r = line.range(of: #"\s+#.*$|^#.*$"#, options: .regularExpression) { line.removeSubrange(r) }
        line = line.trimmingCharacters(in: .whitespaces)
        if line.isEmpty { continue }
        if let h = groups(header, line) {
            let p = unescape(h[0])
            guard p.hasPrefix("/") else { throw ApprovalsError.invalid("projects.toml line \(n + 1): project path must be absolute") }
            let key = canonicalRoot(p)
            guard rows[key] == nil else { throw ApprovalsError.invalid("projects.toml line \(n + 1): duplicate project") }
            rows[key] = (nil, nil, nil); current = key; continue
        }
        guard let g = groups(kv, line), let cur = current else { throw ApprovalsError.invalid("projects.toml line \(n + 1): cannot parse") }
        let value = g[1].trimmingCharacters(in: .whitespaces)
        switch g[0] {
        case "access":
            guard rows[cur]!.access == nil, let a = str(value), ["restricted", "internal", "open"].contains(a) else { throw ApprovalsError.invalid("projects.toml line \(n + 1): access") }
            rows[cur]!.access = a
        case "providers":
            guard rows[cur]!.providers == nil, value.hasPrefix("["), value.hasSuffix("]") else { throw ApprovalsError.invalid("projects.toml line \(n + 1): providers") }
            let inner = String(value.dropFirst().dropLast()).trimmingCharacters(in: .whitespaces)
            let items = inner.isEmpty ? [] : inner.split(separator: ",").map { str(String($0)) }
            guard items.allSatisfy({ $0 != nil && validApps.contains($0!) }) else { throw ApprovalsError.invalid("projects.toml line \(n + 1): providers") }
            rows[cur]!.providers = items.map { $0! }
        case "cross_project_reads":
            guard rows[cur]!.cross == nil, value == "true" || value == "false" else { throw ApprovalsError.invalid("projects.toml line \(n + 1): cross_project_reads") }
            rows[cur]!.cross = value == "true"
        default:
            throw ApprovalsError.invalid("projects.toml line \(n + 1): unknown key")
        }
    }
    return try rows.keys.sorted().map { k in
        let r = rows[k]!
        guard let a = r.access else { throw ApprovalsError.invalid("projects.toml: access is required") }
        return ProjectRow(root: k, access: a, providers: r.providers ?? [], crossProjectReads: r.cross ?? false)
    }
}

public func readHubInputs(home: String, owner: uid_t) throws -> HubInputs {
    guard home.hasPrefix("/"), !home.contains("/../"), !home.hasSuffix("/..") else { throw ApprovalsError.invalid("hub home") }
    let cfg = "\(home)/config"
    func get(_ n: String) throws -> Data? { try readOwnedFile("\(cfg)/\(n)", owner: owner) }
    guard let policy = try get("policy.compiled.json") else { throw ApprovalsError.missing("config/policy.compiled.json") }
    guard let never = try get("never-ingest.json") else { throw ApprovalsError.missing("config/never-ingest.json") }
    let projectsToml = try get("projects.toml"), settings = try get("policy-settings.json"), layers = try get("layers.json")

    guard let p = try? JSONSerialization.jsonObject(with: policy) as? [String: Any], p["version"] as? Int == 1,
          let rows = p["projects"] as? [[String: Any]], let risky = p["riskyAction"] as? String,
          let stale = p["staleCheck"] as? Bool, let edit = p["editGate"] as? Bool else { throw ApprovalsError.invalid("policy.compiled.json") }
    let compiled = try rows.map { r -> (String, String, [String]) in
        guard let root = r["root"] as? String, let access = r["access"] as? String, let prov = r["providers"] as? [String] else {
            throw ApprovalsError.invalid("policy.compiled.json project row")
        }
        return (root, access, prov)
    }
    // The enforced table: projects.toml (absent = no projects = every project restricted)
    let projects = try projectsToml.map { try parseProjectsToml(String(decoding: $0, as: UTF8.self)) } ?? []
    let fromToml = projects.map { "\($0.root)\u{0}\($0.access)\u{0}\($0.providers.joined(separator: ","))" }.sorted()
    let fromCompiled = compiled.map { "\($0.0)\u{0}\($0.1)\u{0}\($0.2.joined(separator: ","))" }.sorted()
    guard fromToml == fromCompiled else {
        throw ApprovalsError.refused("policy.compiled.json does not match projects.toml — run `aihub policy compile` and read the result")
    }
    var mcp: [String] = [], extraTools: [String] = []
    if let s = settings {
        guard let o = try? JSONSerialization.jsonObject(with: s) as? [String: Any], o["v"] as? Int == 1,
              let m = o["productionMcpServers"] as? [String], let t = o["extraProductionTools"] as? [String] else {
            throw ApprovalsError.invalid("policy-settings.json")
        }
        mcp = m; extraTools = t
    }
    var layerRows: [(root: String, required: [String])] = []
    if let l = layers {
        guard let o = try? JSONSerialization.jsonObject(with: l) as? [String: Any], o["v"] as? Int == 1,
              let ps = o["projects"] as? [[String: Any]] else { throw ApprovalsError.invalid("layers.json") }
        layerRows = try ps.map { r in
            guard let root = r["root"] as? String, let req = r["required"] as? [String] else { throw ApprovalsError.invalid("layers.json row") }
            return (root, req)
        }
    }
    guard let n = try? JSONSerialization.jsonObject(with: never) as? [String: Any], n["v"] as? Int == 1,
          let entries = n["entries"] as? [[String: Any]] else { throw ApprovalsError.invalid("never-ingest.json") }
    let ids = try Set(entries.map { e -> String in
        guard let id = e["sessionId"] as? String, !id.isEmpty else { throw ApprovalsError.invalid("never-ingest entry") }
        return id.lowercased()
    })
    return HubInputs(policySha256: sha256Hex(policy), neverIngestSha256: sha256Hex(never), projectsSha256: inputHash(projectsToml),
                     settingsSha256: inputHash(settings), layersSha256: inputHash(layers), projects: projects,
                     riskyAction: risky, staleCheck: stale, editGate: edit, productionMcpServers: mcp, extraProductionTools: extraTools,
                     layers: layerRows, neverIngestIds: ids, neverIngestCount: entries.count)
}
