// Helper.swift — the approvals helper's whole flow (m5-policy.md §7.0), with injectable I/O so it is unit-tested without
// root. Run as `sudo -k -- /Library/PrivilegedHelperTools/aihub-approvals <op> …`. For a grant (`open-gate`,
// `grant-release`) it (1) checks its own process ancestry from kernel data and refuses anything not started from a real
// terminal through system shells (review R3-C1); (2) re-reads the hub-home inputs itself and refuses when the enforced
// `projects.toml` and the compiled policy disagree (R3-I1); (3) prints the full summary on the terminal for reference;
// (4) asks for confirmation ONLY through its own LocalAuthentication dialog, whose text names the action, the projects or
// the session — a channel an agent's PTY cannot answer (typed terminal input never counts); then writes. Retiring (the
// safe direction) needs no confirmation.
import Foundation

public protocol HelperIO {
    var uid: uid_t { get }
    var sudoUid: String? { get }
    func now() -> Int64
    func random() -> UInt64
    func say(_ line: String)                         // to /dev/tty (information only; nothing is read from it)
    func ancestry() -> [String]                      // kernel: canonical executable paths, parent first
    func isRootOwned(_ path: String) -> Bool
    func ancestorArgv(_ index: Int) -> [String]?         // kernel: argv of ancestry()[index] (nil when unreadable)
    /// The human confirmation: a LocalAuthentication dialog (Touch ID or the account password) showing `reason`.
    /// Returns true only when the person authenticated in that dialog. Never answered from the terminal.
    func authenticate(reason: String) -> Bool
}

public let checklistIds: Set<String> = ["policy-tests", "taint-tests", "redaction-tests", "audit-tests", "import-vetting-tests",
                                        "never-ingest-loaded", "policy-file-present"]

func opt(_ args: [String], _ name: String) -> String? {
    guard let i = args.firstIndex(of: name), i + 1 < args.count else { return nil }
    return args[i + 1]
}

func requireTerminalAncestry(_ io: HelperIO) throws {
    if let why = ancestryRefusal(io.ancestry(), argv: io.ancestorArgv, rootOwned: io.isRootOwned) { throw ApprovalsError.refused(why) }
}

func confirmByDialog(_ io: HelperIO, _ reason: String) throws {
    guard io.authenticate(reason: reason) else { throw ApprovalsError.declined }
}

/// Dialog text (LocalAuthentication shows it under "aihub-approvals is trying to …"). Reviews R4-I1 and R5-I1: every
/// item that widens access is named individually, risk first — weakened settings, open projects, internal projects
/// (restricted → internal is a widening: content is stored and served to the listed providers), cross-project reads,
/// production MCP servers. Only restricted projects (metadata only, the default) are counted. Review R5-I2: every input
/// value is escaped by allow-list and quoted (`quoted`), and the cap is measured in Unicode scalars AND UTF-8 bytes. If the
/// text does not fit, the helper REFUSES — nothing is shown or written; it never truncates.
public let dialogLimit = 600            // Unicode scalars
public let dialogByteLimit = 1200       // UTF-8 bytes

public func gateReason(_ inp: HubInputs, apps: [String]) throws -> String {
    func list(_ xs: [String]) -> String { xs.isEmpty ? "none" : xs.joined(separator: "; ") }
    func row(_ p: ProjectRow) -> String { "\(quoted(p.root)) → \(p.providers.isEmpty ? "no app" : p.providers.joined(separator: ","))" }
    let open = inp.projects.filter { $0.access == "open" }, internalRows = inp.projects.filter { $0.access == "internal" }
    let restricted = inp.projects.filter { $0.access == "restricted" }.count
    let cross = inp.projects.filter(\.crossProjectReads).map { quoted($0.root) }
    var r = "open the AIHub real-history gate for \(apps.joined(separator: ", "))."
    if inp.riskyAction != "deny" || !inp.staleCheck { r += " WEAKENED POLICY: riskyAction=\(quoted(inp.riskyAction)) staleCheck=\(inp.staleCheck)." }
    r += " Open projects (\(open.count)): \(list(open.map(row)))."
    r += " Internal projects (\(internalRows.count)): \(list(internalRows.map(row)))."
    r += " Cross-project reads (\(cross.count)): \(list(cross))."
    r += " Production MCP servers (\(inp.productionMcpServers.count)): \(list(inp.productionMcpServers.map(quoted)))."
    r += " Restricted projects (\(restricted)): metadata only."
    guard r.unicodeScalars.count <= dialogLimit, r.utf8.count <= dialogByteLimit else {
        throw ApprovalsError.refused("the system dialog cannot name every widening item (weakened settings, open and internal projects, cross-project reads, production MCP servers) within \(dialogLimit) characters / \(dialogByteLimit) bytes — nothing shown or written; narrow projects.toml or policy-settings.json and run `aihub policy compile`")
    }
    return r
}

/// A release names one app, one safe id (≤ 128 characters, [A-Za-z0-9._:-]) and at most four recipients, so it always fits.
public func releaseReason(app: String, session: String, to: [String]) -> String {
    "release the content of \(app) session \(quoted(session)) to \(to.joined(separator: ", ")) (restricted or tainted content of that session becomes readable by them, redacted)"
}

func appsArg(_ s: String?) throws -> [String] {
    guard let s, !s.isEmpty else { throw ApprovalsError.invalid("apps") }
    let apps = s.split(separator: ",").map(String.init)
    guard apps.allSatisfy(validApps.contains), Set(apps).count == apps.count else { throw ApprovalsError.invalid("apps") }
    return apps
}

/// The gate document (the TypeScript `HistoryGateV1`), canonical JSON + "\n".
public func gateDocument(_ inp: HubInputs, apps: [String], checklist: [[String: Any]], openedAt: Int64, openedBy: Int) throws -> Data {
    var d = try canonicalJSON([
        "v": 1, "openedAt": openedAt, "openedBy": openedBy, "openedVia": "sudo", "checklist": checklist,
        "policySha256": inp.policySha256, "neverIngestSha256": inp.neverIngestSha256, "projectsSha256": inp.projectsSha256,
        "settingsSha256": inp.settingsSha256, "layersSha256": inp.layersSha256, "firstPass": "metadata-only", "apps": apps,
    ] as [String: Any])
    d.append(0x0A)
    return d
}

public func grantLine(id: String, app: String, sessionId: String, toApps: [String], at: Int64, by: Int) throws -> Data {
    try frame(["v": 1, "op": "grant", "release": ["v": 1, "id": id, "session": ["app": app, "sessionId": sessionId],
        "toApps": toApps, "grantedAt": at, "grantedBy": by, "grantedVia": "sudo"] as [String: Any]] as [String: Any])
}

public func retireLine(id: String, at: Int64) throws -> Data { try frame(["v": 1, "op": "retire", "id": id, "at": at] as [String: Any]) }

let safeId = try! NSRegularExpression(pattern: "^[A-Za-z0-9._:-]{1,128}$")
func isSafeId(_ s: String) -> Bool { safeId.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)) != nil }

/// Returns the process exit status: 0 done, 1 refused / declined / failed.
public func runHelper(_ argv: [String], store: ApprovalsStore, io: HelperIO) -> Int32 {
    do {
        guard io.uid == store.trustedUid else { throw ApprovalsError.notTrustedUid }
        guard let su = io.sudoUid, let by = Int(su), by >= 0, su.count <= 10 else { throw ApprovalsError.noSudoUid }
        let op = argv.first ?? ""
        let args = Array(argv.dropFirst())
        switch op {
        case "open-gate":
            guard let home = opt(args, "--home") else { throw ApprovalsError.invalid("--home") }
            let apps = try appsArg(opt(args, "--apps"))
            guard let b64 = opt(args, "--checklist"), let raw = Data(base64Encoded: b64),
                  let items = try? JSONSerialization.jsonObject(with: raw) as? [[String: Any]] else { throw ApprovalsError.invalid("checklist") }
            let checklist = try items.map { c -> [String: Any] in
                guard let id = c["id"] as? String, checklistIds.contains(id), c["ok"] as? Bool == true,
                      let ev = c["evidence"] as? String, ev.count <= 200 else { throw ApprovalsError.invalid("checklist item") }
                return ["id": id, "ok": true, "evidence": ev]
            }
            guard Set(checklist.compactMap { $0["id"] as? String }) == checklistIds else { throw ApprovalsError.invalid("checklist incomplete") }
            try requireTerminalAncestry(io)
            let inp = try readHubInputs(home: home, owner: uid_t(by))
            io.say("AIHub — OPEN THE REAL-HISTORY GATE for: \(apps.joined(separator: ", "))")
            io.say("Hub home: \(quoted(home))")
            io.say("Projects as enforced (projects.toml; the compiled policy matches it):")
            if inp.projects.isEmpty { io.say("  (none: every project restricted)") }
            for p in inp.projects {
                io.say("  \(ttySafe(p.access).padding(toLength: 10, withPad: " ", startingAt: 0)) \(quoted(p.root))  providers: \(p.providers.joined(separator: ","))  cross-project reads: \(p.crossProjectReads)")
            }
            io.say("Policy: riskyAction=\(quoted(inp.riskyAction)) staleCheck=\(inp.staleCheck) editGate=\(inp.editGate)  sha256 \(inp.policySha256.prefix(12))")
            io.say("Production MCP servers: \(inp.productionMcpServers.isEmpty ? "none" : inp.productionMcpServers.map(quoted).joined(separator: ", "))  extra production tools: \(inp.extraProductionTools.isEmpty ? "none" : inp.extraProductionTools.map(quoted).joined(separator: ", "))")
            for l in inp.layers { io.say("Layers required for \(quoted(l.root)): \(l.required.map(quoted).joined(separator: ", "))") }
            io.say("Never-ingest entries: \(inp.neverIngestCount)  sha256 \(inp.neverIngestSha256.prefix(12))")
            io.say("projects.toml \(inp.projectsSha256.prefix(12))  policy-settings.json \(inp.settingsSha256.prefix(12))  layers.json \(inp.layersSha256.prefix(12))")
            io.say("Checklist (recorded by the CLI from the working tree; a record, not verified here):")
            for c in checklist { io.say("  ok \(c["id"]!): \(quoted(c["evidence"] as! String))") }
            let reason = try gateReason(inp, apps: apps)          // refuses before the dialog if any widening item would not fit
            io.say("Confirm in the system dialog (Touch ID or password). Nothing typed here counts.")
            try confirmByDialog(io, reason)
            let doc = try gateDocument(inp, apps: apps, checklist: checklist, openedAt: io.now(), openedBy: by)
            try store.write("history-gate.json", doc, runningAs: io.uid, random: io.random)
            io.say("history gate written")
        case "retire-gate":
            let done = try store.retire("history-gate.json", suffix: String(io.now()), runningAs: io.uid)
            io.say(done ? "history gate retired" : "no gate to retire")
        case "grant-release":
            guard let home = opt(args, "--home"), let app = opt(args, "--app"), validApps.contains(app),
                  let session = opt(args, "--session"), isSafeId(session) else { throw ApprovalsError.invalid("release target") }
            let to = (opt(args, "--to") ?? "").split(separator: ",").map(String.init)
            guard !to.isEmpty, to.allSatisfy({ validApps.contains($0) || $0 == "user" }), Set(to).count == to.count else { throw ApprovalsError.invalid("--to") }
            try requireTerminalAncestry(io)
            let inp = try readHubInputs(home: home, owner: uid_t(by))
            guard !inp.neverIngestIds.contains(session.lowercased()) else { throw ApprovalsError.refused("session is on the never-ingest list") }
            if let cur = try store.read("releases.ndjson"), !validFrames(cur) { throw ApprovalsError.refused("existing grants are corrupt") }
            io.say("AIHub — RELEASE the content of \(app) session \(session)")
            io.say("to: \(to.joined(separator: ", "))   (restricted and tainted content of that session becomes readable by them, redacted)")
            io.say("Confirm in the system dialog (Touch ID or password). Nothing typed here counts.")
            try confirmByDialog(io, releaseReason(app: app, session: session, to: to))
            let at = io.now()
            try store.append("releases.ndjson", grantLine(id: ulid(ms: at, random: io.random), app: app, sessionId: session, toApps: to, at: at, by: by), runningAs: io.uid)
            io.say("release granted")
        case "retire-release":
            guard let id = opt(args, "--id"), id.count == 26, isSafeId(id) else { throw ApprovalsError.invalid("--id") }
            try store.append("releases.ndjson", retireLine(id: id, at: io.now()), runningAs: io.uid)
            io.say("release \(id) retired")
        default:
            throw ApprovalsError.invalid("usage: aihub-approvals open-gate|retire-gate|grant-release|retire-release …")
        }
        return 0
    } catch {
        io.say("aihub-approvals: \(error)")
        return 1
    }
}

/// Every line of an existing grants file is a well-formed CRC frame.
func validFrames(_ d: Data) -> Bool {
    for line in d.split(separator: 0x0A, omittingEmptySubsequences: true) {
        guard let tab = line.lastIndex(of: 0x09) else { return false }
        let json = Data(line[line.startIndex..<tab]), crc = String(decoding: line[(tab + 1)...], as: UTF8.self)
        guard crc == String(format: "%08x", crc32(json)) else { return false }
    }
    return true
}
