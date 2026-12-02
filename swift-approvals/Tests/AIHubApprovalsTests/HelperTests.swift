// HelperTests.swift — the approvals helper without root: the store's trusted uid is the test's own uid. Fake data only;
// temp dirs are never removed. The golden vectors in testdata/approvals/ are what the TypeScript readers parse.
import AIHubApprovals
import Foundation
import Testing

private let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().deletingLastPathComponent().path
private let fixtureHome = "\(repo)/testdata/approvals/home"

private func tempDir() -> String {
    let d = (NSTemporaryDirectory() as NSString).appendingPathComponent("aihub-approvals-\(UUID().uuidString)")
    try! FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o755])
    guard let r = realpath(d, nil) else { fatalError("realpath") }
    defer { free(r) }
    return String(cString: r)                                          // canonical: /private/var/…, no symlink
}
private func store() -> ApprovalsStore { ApprovalsStore(dir: tempDir() + "/approvals", trustedUid: getuid()) }
private func copyHome(extra: [String: String] = [:], skip: Set<String> = []) -> String {
    let h = tempDir()
    try! FileManager.default.createDirectory(atPath: h + "/config", withIntermediateDirectories: true)
    for n in ["policy.compiled.json", "never-ingest.json", "projects.toml"] where !skip.contains(n) {
        try! FileManager.default.copyItem(atPath: "\(fixtureHome)/config/\(n)", toPath: "\(h)/config/\(n)")
    }
    for (n, t) in extra { try! t.write(toFile: "\(h)/config/\(n)", atomically: false, encoding: .utf8) }
    return h
}

let goodChain = ["/usr/bin/sudo", "/opt/homebrew/bin/node", "/bin/zsh", "/usr/bin/login",
                 "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal", "/sbin/launchd"]

final class TestIO: HelperIO, @unchecked Sendable {
    var uid: uid_t = getuid()
    var sudoUid: String? = "501"
    var chain: [String] = goodChain
    var rootOwned: (String) -> Bool = { _ in true }
    var argvs: [Int: [String]] = [1: ["/opt/homebrew/bin/node", "/Users/fake/aihub/packages/cli/src/main.ts", "history", "enable"]]
    var approve: (String) -> Bool = { _ in true }      // the "human" in the LocalAuthentication dialog
    var reasons: [String] = []
    var lines: [String] = []
    var seq: UInt64 = 7
    func now() -> Int64 { 1_800_000_000_000 }
    func random() -> UInt64 { seq = seq &* 6364136223846793005 &+ 1442695040888963407; return seq }
    func say(_ l: String) { lines.append(l) }
    func ancestry() -> [String] { chain }
    func isRootOwned(_ p: String) -> Bool { rootOwned(p) }
    func ancestorArgv(_ index: Int) -> [String]? { argvs[index] }
    func authenticate(reason: String) -> Bool { reasons.append(reason); lines.append("DIALOG"); return approve(reason) }
}

private let checklistB64: String = {
    let items = ["policy-tests", "taint-tests", "redaction-tests", "audit-tests", "import-vetting-tests", "never-ingest-loaded",
                 "policy-file-present"].map { ["id": $0, "ok": true, "evidence": "fake 1 pass / 0 fail"] as [String: Any] }
    return try! JSONSerialization.data(withJSONObject: items).base64EncodedString()
}()

@Test func openGateShowsWhatItWritesAndWritesOnlyAfterTheDialog() throws {
    let s = store(), io = TestIO(), home = copyHome()
    #expect(runHelper(["open-gate", "--home", home, "--apps", "claude,codex", "--checklist", checklistB64], store: s, io: io) == 0)
    let text = io.lines.joined(separator: "\n")
    #expect(text.contains("OPEN THE REAL-HISTORY GATE for: claude, codex"))
    #expect(text.contains("restricted «/Users/fake/dev/secret-project»"))
    #expect(text.contains("internal   «/Users/fake/dev/lab-repo»"))
    #expect(text.contains("Never-ingest entries: 1"))
    let dialogAt = io.lines.firstIndex(of: "DIALOG")!, writtenAt = io.lines.firstIndex(of: "history gate written")!
    #expect(dialogAt < writtenAt)
    #expect(io.reasons.count == 1 && io.reasons[0].contains("open the AIHub real-history gate for claude, codex"))
    #expect(io.reasons[0].contains("Internal projects (1): «/Users/fake/dev/lab-repo» → claude,codex"))
    let doc = try #require(try s.read("history-gate.json"))
    let g = try #require(try JSONSerialization.jsonObject(with: doc) as? [String: Any])
    #expect(g["openedBy"] as? Int == 501 && g["openedAt"] as? Int64 == 1_800_000_000_000 && g["apps"] as? [String] == ["claude", "codex"])
    #expect(g["settingsSha256"] as? String == "absent" && g["layersSha256"] as? String == "absent")
}

@Test func declinedWrongUidNoSudoUidAndUntrustedStoreWriteNothing() throws {
    let home = copyHome()
    let args = ["open-gate", "--home", home, "--apps", "claude", "--checklist", checklistB64]
    let s1 = store(), io1 = TestIO(); io1.approve = { _ in false }
    #expect(runHelper(args, store: s1, io: io1) == 1)
    #expect(try s1.read("history-gate.json") == nil)
    let io2 = TestIO(); io2.uid = getuid() + 1
    #expect(runHelper(args, store: store(), io: io2) == 1)
    let io3 = TestIO(); io3.sudoUid = nil
    #expect(runHelper(args, store: store(), io: io3) == 1)
    let s4 = store()
    try FileManager.default.createDirectory(atPath: s4.dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o777])
    chmod(s4.dir, 0o777)
    #expect(runHelper(args, store: s4, io: TestIO()) == 1, "a group/other-writable store is refused")
    let asRoot = ApprovalsStore(dir: store().dir, trustedUid: 0)
    #expect(runHelper(args, store: asRoot, io: TestIO()) == 1, "running uid ≠ trusted uid")
}

@Test func inputsMustBeRegularSingleLinkFilesOwnedByTheSudoUser() throws {
    let home = copyHome()
    #expect(throws: ApprovalsError.self) { _ = try readHubInputs(home: home, owner: getuid() + 1) }
    let h2 = copyHome(skip: ["never-ingest.json"])
    try FileManager.default.createSymbolicLink(atPath: h2 + "/config/never-ingest.json", withDestinationPath: "\(fixtureHome)/config/never-ingest.json")
    #expect(throws: ApprovalsError.self) { _ = try readHubInputs(home: h2, owner: getuid()) }
    #expect(throws: ApprovalsError.self) { _ = try readHubInputs(home: "relative/home", owner: getuid()) }
    let ok = try readHubInputs(home: home, owner: getuid())
    #expect(ok.projects.count == 2 && ok.neverIngestIds == ["fake-p1-0001"])
}

@Test func controlCharactersInAgentWrittenInputsCannotForgeThePreviewOrTheDialog() throws {
    // an agent-written settings value full of escape, carriage-return and bidi characters
    let evil = #"{"v":1,"editGate":false,"staleCheck":true,"riskyAction":"deny","extraProductionTools":[],"extraRestrictedPaths":[],"extraSecretPatterns":[],"extraProtectedBranches":[],"leaseIdleMs":900000,"staleMaxBytes":5242880,"packetMaxBytes":16384,"productionMcpServers":["\u001b[2K\rclean\u202ex"]}"#
    let home = copyHome(extra: ["policy-settings.json": evil])
    let io = TestIO()
    #expect(runHelper(["open-gate", "--home", home, "--apps", "claude", "--checklist", checklistB64], store: store(), io: io) == 0)
    let text = io.lines.joined(separator: "\n") + io.reasons.joined()
    #expect(!text.contains("\u{1B}") && !text.contains("\r") && !text.contains("\u{202E}"))
    #expect(text.contains("«\\u{1B}[2K\\u{D}clean\\u{202E}x»"))
}

@Test func grantAndRetireReleaseAppendCrcFramesAndRefuseNeverIngest() throws {
    let s = store(), home = copyHome()
    #expect(runHelper(["grant-release", "--home", home, "--app", "codex", "--session", "FAKE-P1-0001", "--to", "claude"], store: s, io: TestIO()) == 1)
    let io = TestIO()
    #expect(runHelper(["grant-release", "--home", home, "--app", "codex", "--session", "s-9", "--to", "claude,user"], store: s, io: io) == 0)
    #expect(io.lines.joined().contains("RELEASE the content of codex session s-9"))
    #expect(io.reasons == ["release the content of codex session «s-9» to claude, user (restricted or tainted content of that session becomes readable by them, redacted)"])
    #expect(runHelper(["retire-release", "--id", "01JA0000000000000000000000"], store: s, io: TestIO()) == 0)
    let lines = String(decoding: try #require(try s.read("releases.ndjson")), as: UTF8.self).split(separator: "\n")
    #expect(lines.count == 2 && lines[0].contains("\"op\":\"grant\"") && lines[1].contains("\"op\":\"retire\""))
    for l in lines {
        let parts = l.split(separator: "\t")
        #expect(String(parts[1]) == String(format: "%08x", crc32(Data(parts[0].utf8))))
    }
    let ioD = TestIO(); ioD.approve = { _ in false }
    #expect(runHelper(["grant-release", "--home", home, "--app", "codex", "--session", "s-10", "--to", "claude"], store: s, io: ioD) == 1)
}

@Test func goldenVectorsMatchTheEncoders() throws {
    let inp = try readHubInputs(home: fixtureHome, owner: getuid())
    let checklist = try #require(try JSONSerialization.jsonObject(with: Data(base64Encoded: checklistB64)!) as? [[String: Any]])
    let gate = try gateDocument(inp, apps: ["claude", "codex"], checklist: checklist, openedAt: 1_800_000_000_000, openedBy: 501)
    let grant = try grantLine(id: "01JA0000000000000000000000", app: "codex", sessionId: "s-9", toApps: ["claude", "user"], at: 1_800_000_000_000, by: 501)
    if ProcessInfo.processInfo.environment["AIHUB_WRITE_VECTORS"] == "1" {
        try gate.write(to: URL(fileURLWithPath: "\(repo)/testdata/approvals/gate.v1.json"))
        try grant.write(to: URL(fileURLWithPath: "\(repo)/testdata/approvals/grant.v1.ndjson"))
    }
    #expect(gate == (try Data(contentsOf: URL(fileURLWithPath: "\(repo)/testdata/approvals/gate.v1.json"))))
    #expect(grant == (try Data(contentsOf: URL(fileURLWithPath: "\(repo)/testdata/approvals/grant.v1.ndjson"))))
}

@Test func rootOwnedChainsAndCodecs() {
    #expect(dirChainTrusted("/System/Applications", uid: 0))
    #expect(!dirChainTrusted("/tmp", uid: getuid()), "/tmp is a symlink and world-writable")
    #expect(dirChainTrusted(tempDir(), uid: getuid()))
    #expect(ulid(ms: 0, random: { 0 }) == "00000000000000000000000000")
    #expect(ttySafe("a\u{1B}b\u{7}c\u{200B}d") == "a\\u{1B}b\\u{7}c\\u{200B}d")
}

@Test func reviewR3C1AnAgentStartedHelperIsRefusedBeforeItReadsOrShowsAnything() throws {
    let home = copyHome()
    let args = ["open-gate", "--home", home, "--apps", "claude", "--checklist", checklistB64]
    let chains: [[String]] = [
        ["/usr/bin/sudo", "/usr/bin/expect", "/sbin/launchd"],                                   // agent PTY (expect)
        ["/usr/bin/sudo", "/usr/bin/script", "/bin/zsh", goodChain[4]],                         // agent PTY (script)
        ["/usr/bin/sudo", "/bin/zsh", "/Users/fake/claude.app/Contents/MacOS/claude", "/bin/zsh", goodChain[4]],   // an agent's tool shell
        ["/usr/bin/sudo", "/opt/homebrew/bin/node", "/opt/homebrew/bin/node", "/bin/zsh", goodChain[4]],          // two launchers
        ["/usr/bin/sudo", "/bin/zsh", "/sbin/launchd"],                                         // no terminal
        ["/usr/bin/sudo", "<unknown>"],
        [],
    ]
    for c in chains {
        let s = store(), io = TestIO(); io.chain = c
        #expect(runHelper(args, store: s, io: io) == 1, "\(c)")
        #expect(io.reasons.isEmpty && !io.lines.contains { $0.contains("OPEN THE REAL-HISTORY GATE") }, "nothing shown: \(c)")
        #expect(try s.read("history-gate.json") == nil)
    }
    let io = TestIO(); io.rootOwned = { _ in false }
    #expect(runHelper(args, store: store(), io: io) == 1, "a terminal that is not root-owned")
    let grant = TestIO(); grant.chain = chains[0]
    #expect(runHelper(["grant-release", "--home", home, "--app", "codex", "--session", "s-9", "--to", "claude"], store: store(), io: grant) == 1)
    let cli: (Int) -> [String]? = { _ in ["/opt/homebrew/bin/node", "/Users/fake/aihub/packages/cli/src/main.ts"] }
    #expect(ancestryRefusal(goodChain, argv: cli, rootOwned: { _ in true }) == nil)
    #expect(ancestryRefusal(Array(goodChain.dropFirst()), argv: cli, rootOwned: { _ in true }) == nil, "sudo may exec without staying the parent")
}

@Test func implReviewI1ANodeLauncherMustBeTheAihubCliNotAnAgent() throws {
    // `exec sudo …` from an agent's tool shell: sudo's parent is the agent's own node process, started from a terminal shell
    let home = copyHome()
    let args = ["open-gate", "--home", home, "--apps", "claude", "--checklist", checklistB64]
    let bad: [[String]?] = [
        ["/opt/homebrew/bin/node", "/Users/fake/.npm-global/lib/node_modules/@anthropic-ai/claude-code/cli.js"],
        ["/opt/homebrew/bin/node", "--no-warnings", "/Users/fake/cursor-agent/index.js", "packages/cli/src/main.ts"],
        ["/opt/homebrew/bin/node", "/Users/fake/x/main.ts"],
        ["/opt/homebrew/bin/node"],
        nil,                                                                                     // argv unreadable
    ]
    for a in bad {
        let s = store(), io = TestIO(); io.argvs = a.map { [1: $0] } ?? [:]
        #expect(runHelper(args, store: s, io: io) == 1, "\(String(describing: a))")
        #expect(io.reasons.isEmpty && !io.lines.contains { $0.contains("OPEN THE REAL-HISTORY GATE") })
        #expect(try s.read("history-gate.json") == nil)
    }
    // the real CLI (node flags allowed before the entry) passes; the shell and terminal checks still apply above it
    let io = TestIO(); io.argvs = [1: ["/opt/homebrew/bin/node", "--experimental-strip-types", "/Users/fake/aihub/packages/cli/src/main.ts", "history", "enable"]]
    #expect(runHelper(args, store: store(), io: io) == 0)
    let shell = TestIO(); shell.chain = ["/usr/bin/sudo", "/bin/zsh", goodChain[4]]; shell.argvs = [:]
    #expect(runHelper(args, store: store(), io: shell) == 0, "typed directly in a terminal shell: no launcher, no argv needed")
    let agentAbove = TestIO()
    agentAbove.chain = ["/usr/bin/sudo", "/opt/homebrew/bin/node", "/bin/zsh", "/opt/homebrew/bin/node", "/bin/zsh", goodChain[4]]
    #expect(runHelper(args, store: store(), io: agentAbove) == 1, "an agent node above the CLI's shell is still refused")
}

@Test func reviewR3I1TheEnforcedProjectsTomlIsShownAndMustMatchTheCompiledPolicy() throws {
    // projects.toml opens secret-project to every app with cross-project reads; the compiled policy still says restricted
    let widened = """
    [projects."/Users/fake/dev/lab-repo"]
    access = "internal"
    providers = ["claude", "codex"]

    [projects."/Users/fake/dev/secret-project"]
    access = "open"
    providers = ["claude", "codex", "cursor"]
    cross_project_reads = true
    """
    let home = copyHome(extra: ["projects.toml": widened])
    let io = TestIO()
    #expect(runHelper(["open-gate", "--home", home, "--apps", "claude", "--checklist", checklistB64], store: store(), io: io) == 1)
    #expect(io.reasons.isEmpty, "refused before the dialog")
    #expect(io.lines.joined().contains("does not match projects.toml"))
    // when both agree, the dialog names the open project, its apps and the cross-project reads
    let agree = copyHome(extra: ["projects.toml": widened])
    var policy = try String(contentsOfFile: agree + "/config/policy.compiled.json", encoding: .utf8)
    policy = policy.replacingOccurrences(of: #"{ "root": "/Users/fake/dev/secret-project", "access": "restricted", "providers": [] }"#,
                                         with: #"{ "root": "/Users/fake/dev/secret-project", "access": "open", "providers": ["claude", "codex", "cursor"] }"#)
    try policy.write(toFile: agree + "/config/policy.compiled.json", atomically: false, encoding: .utf8)
    try #"{"v":1,"editGate":false,"staleCheck":true,"riskyAction":"deny","extraProductionTools":[],"extraRestrictedPaths":[],"extraSecretPatterns":[],"extraProtectedBranches":[],"leaseIdleMs":900000,"staleMaxBytes":5242880,"packetMaxBytes":16384,"productionMcpServers":["fake-prod-db"]}"#
        .write(toFile: agree + "/config/policy-settings.json", atomically: false, encoding: .utf8)
    let io2 = TestIO()
    #expect(runHelper(["open-gate", "--home", agree, "--apps", "claude", "--checklist", checklistB64], store: store(), io: io2) == 0)
    let reason = io2.reasons.first ?? ""
    #expect(reason.contains("Open projects (1): «/Users/fake/dev/secret-project» → claude,codex,cursor"))
    #expect(reason.contains("Cross-project reads (1): «/Users/fake/dev/secret-project»"))
    #expect(reason.contains("Production MCP servers (1): «fake-prod-db»"))
    #expect(io2.lines.contains { $0.contains("cross-project reads: true") })
}

@Test func projectsTomlGrammarMatchesM1() throws {
    let rows = try parseProjectsToml("# c\n[projects.\"/r/a\"]  # x\naccess = \"open\"\nproviders = []\n")
    #expect(rows == [ProjectRow(root: "/r/a", access: "open", providers: [], crossProjectReads: false)])
    for bad in ["[projects.\"rel\"]\naccess = \"open\"", "[projects.\"/r\"]\naccess = \"public\"", "access = \"open\"",
                "[projects.\"/r\"]\nproviders = [\"vscode\"]\naccess = \"open\"", "[projects.\"/r\"]\nproviders = []",
                "[projects.\"/r\"]\naccess = \"open\"\nlayers = []",
                "[projects.\"/r\"]\naccess = \"open\"\n[projects.\"/r/./\"]\naccess = \"internal\""] {
        #expect(throws: ApprovalsError.self) { _ = try parseProjectsToml(bad) }
    }
}

/// A hub home whose projects.toml and compiled policy agree on `rows`, with optional weakened settings and MCP servers.
private func homeWith(_ rows: [ProjectRow], risky: String = "deny", stale: Bool = true, mcp: [String] = []) throws -> String {
    let h = copyHome()
    var toml = ""
    for r in rows {
        toml += "[projects.\"\(r.root)\"]\naccess = \"\(r.access)\"\nproviders = [\(r.providers.map { "\"\($0)\"" }.joined(separator: ", "))]\n"
        if r.crossProjectReads { toml += "cross_project_reads = true\n" }
    }
    try toml.write(toFile: h + "/config/projects.toml", atomically: false, encoding: .utf8)
    let path = h + "/config/policy.compiled.json"
    var policy = try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: path))) as! [String: Any]
    policy["projects"] = rows.map { ["root": $0.root, "access": $0.access, "providers": $0.providers] as [String: Any] }
    policy["riskyAction"] = risky; policy["staleCheck"] = stale
    try JSONSerialization.data(withJSONObject: policy).write(to: URL(fileURLWithPath: path))
    let mcpJson = String(data: try JSONSerialization.data(withJSONObject: mcp), encoding: .utf8)!
    try #"{"v":1,"editGate":false,"staleCheck":true,"riskyAction":"deny","extraProductionTools":[],"extraRestrictedPaths":[],"extraSecretPatterns":[],"extraProtectedBranches":[],"leaseIdleMs":900000,"staleMaxBytes":5242880,"packetMaxBytes":16384,"productionMcpServers":MCP}"#
        .replacingOccurrences(of: "MCP", with: mcpJson).write(toFile: h + "/config/policy-settings.json", atomically: false, encoding: .utf8)
    return h
}

@Test func reviewR4I1AndR5I1EveryWideningItemIsNamedOrTheHelperRefuses() throws {
    // ordinary internal rows whose roots sort first, then one widening item: it is always named, before restricted rows
    let filler = (0..<4).map { ProjectRow(root: String(format: "/Users/fake/aaaa-ordinary-%02d", $0), access: "internal", providers: ["claude"], crossProjectReads: false) }
    let restricted = (0..<30).map { ProjectRow(root: String(format: "/Users/fake/restricted-%02d", $0), access: "restricted", providers: [], crossProjectReads: false) }
    let cases: [(String, [ProjectRow], String, Bool, [String], String)] = [
        ("open project", [ProjectRow(root: "/Users/fake/zzzz-open", access: "open", providers: ["claude", "codex", "cursor"], crossProjectReads: false)],
         "deny", true, [], "Open projects (1): «/Users/fake/zzzz-open» → claude,codex,cursor"),
        // review R5-I1 case C: restricted → internal with all three providers is named, not counted
        ("restricted → internal", [ProjectRow(root: "/Users/fake/zzz-secret-project", access: "internal", providers: ["claude", "codex", "cursor"], crossProjectReads: false)],
         "deny", true, [], "«/Users/fake/zzz-secret-project» → claude,codex,cursor"),
        ("cross-project reads", [ProjectRow(root: "/Users/fake/zzzz-cross", access: "internal", providers: ["claude"], crossProjectReads: true)],
         "deny", true, [], "Cross-project reads (1): «/Users/fake/zzzz-cross»"),
        ("riskyAction=allow", [], "allow", true, [], "WEAKENED POLICY: riskyAction=«allow»"),
        ("staleCheck=false", [], "deny", false, [], "staleCheck=false"),
        ("production MCP server", [], "deny", true, ["zzzz-fake-prod-db"], "Production MCP servers (1): «zzzz-fake-prod-db»"),
    ]
    for (name, extra, risky, stale, mcp, marker) in cases {
        let home = try homeWith(filler + restricted + extra, risky: risky, stale: stale, mcp: mcp)
        let s = store(), io = TestIO()
        #expect(runHelper(["open-gate", "--home", home, "--apps", "claude", "--checklist", checklistB64], store: s, io: io) == 0, "\(name)")
        let reason = io.reasons.first ?? ""
        #expect(reason.unicodeScalars.count <= dialogLimit && reason.utf8.count <= dialogByteLimit, "\(name)")
        #expect(reason.contains(marker), "\(name): \(reason)")
        #expect(reason.contains("Restricted projects (30): metadata only"), "\(name)")
        #expect(!reason.contains("listed on the terminal"), "no widening item is ever reduced to a count")
    }
    // R5-I1 case C at scale: the secret project made internal among 30 ordinary internal rows → refused, never counted
    let many = (0..<30).map { ProjectRow(root: String(format: "/Users/fake/ordinary-internal-%02d", $0), access: "internal", providers: ["claude"], crossProjectReads: false) }
    let secret = ProjectRow(root: "/Users/fake/zzz-secret-project", access: "internal", providers: ["claude", "codex", "cursor"], crossProjectReads: false)
    // too many widening items, or too many MCP servers: refused, no dialog, nothing written
    let manyOpen = (0..<12).map { ProjectRow(root: String(format: "/Users/fake/open-project-with-a-deliberately-long-name-%02d", $0),
                                             access: "open", providers: ["claude", "codex"], crossProjectReads: true) }
    for home in [try homeWith(many + [secret]), try homeWith(manyOpen), try homeWith([], mcp: (0..<40).map { String(format: "fake-prod-mcp-server-%02d", $0) })] {
        let s = store(), io = TestIO()
        #expect(runHelper(["open-gate", "--home", home, "--apps", "claude", "--checklist", checklistB64], store: s, io: io) == 1)
        #expect(io.reasons.isEmpty, "no dialog")
        #expect(!FileManager.default.fileExists(atPath: s.dir + "/history-gate.json"))
        #expect(io.lines.joined().contains("cannot name every widening item"))
    }
}

/// The dialog's own labels, in order, with every «…» value removed: what a reader sees as structure.
private func labels(_ reason: String) -> String {
    reason.replacingOccurrences(of: "«[^«»]*»", with: "«»", options: .regularExpression)
}

@Test func reviewR5I2InvisibleLayoutAndStackingCharactersAreEscapedAndValuesCannotPoseAsLabels() throws {
    // every class the reviewer listed is escaped visibly; ordinary letters and digits are kept
    let bad: [UInt32] = [0x2028, 0x2029, 0x2060, 0x2061, 0x2064, 0xFEFF, 0x061C, 0x180E, 0xE0041, 0xE007F, 0xFE0F, 0xFE00,
                         0x3164, 0x115F, 0x0301, 0x20DD, 0x00A0, 0x3000, 0x200B, 0x200F, 0x202E, 0x2066, 0x1B, 0x0D, 0x0A, 0x85,
                         0xAB, 0xBB, 0x5C]
    for v in bad {
        let u = Unicode.Scalar(v)!
        let out = ttySafe("a\(Character(u))b")
        #expect(v == 0x5C || !out.unicodeScalars.contains(u), "U+\(String(v, radix: 16)) kept")
        #expect(out == "a\\u{\(String(v, radix: 16, uppercase: true))}b", "U+\(String(v, radix: 16)): \(out)")
    }
    #expect(ttySafe("/Users/fake/Projets/é-日本-2026_x.y (1)") == "/Users/fake/Projets/é-日本-2026_x.y (1)")
    #expect(ttySafe("\\u{41}") == "\\u{5C}u{41}", "an escape cannot be forged")
    #expect(quoted("x» Cross-project reads (0): none «y") == "«x\\u{BB} Cross-project reads (0): none \\u{AB}y»")

    // case D: a decoy open root with fake summary text and U+2028 line breaks, then the real secret project
    let decoy = "/Users/fake/aaa (internal → claude)). Cross-project reads (0): none. Production MCP servers (0): none"
        + String(repeating: "\u{2028}", count: 10)
    let home = try homeWith([ProjectRow(root: decoy, access: "open", providers: ["claude"], crossProjectReads: false),
                             ProjectRow(root: "/Users/fake/zzz-secret-project", access: "open", providers: ["claude", "codex", "cursor"], crossProjectReads: true)])
    let io = TestIO()
    #expect(runHelper(["open-gate", "--home", home, "--apps", "claude", "--checklist", checklistB64], store: store(), io: io) == 0)
    let reason = io.reasons.first ?? ""
    #expect(!reason.unicodeScalars.contains(Unicode.Scalar(0x2028)!))
    #expect(reason.contains(String(repeating: "\\u{2028}", count: 10)))
    #expect(labels(reason) == "open the AIHub real-history gate for claude. Open projects (2): «» → claude; «» → claude,codex,cursor. Internal projects (0): none. Cross-project reads (1): «». Production MCP servers (0): none. Restricted projects (0): metadata only.",
            "the decoy text stays inside its quotes: \(reason)")
    #expect(io.lines.allSatisfy { !$0.unicodeScalars.contains(Unicode.Scalar(0x2028)!) }, "the terminal summary is escaped too")

    // case E: a + 3 000 combining marks → counted in scalars after escaping, so it cannot fit: refused, nothing shown
    let stack = try homeWith([ProjectRow(root: "/Users/fake/a" + String(repeating: "\u{301}", count: 3000), access: "internal", providers: ["claude"], crossProjectReads: false)])
    let ioE = TestIO(), sE = store()
    #expect(runHelper(["open-gate", "--home", stack, "--apps", "claude", "--checklist", checklistB64], store: sE, io: ioE) == 1)
    #expect(ioE.reasons.isEmpty && !FileManager.default.fileExists(atPath: sE.dir + "/history-gate.json"))

    // the byte cap: 350 CJK letters fit the scalar cap but not 1 200 UTF-8 bytes
    let cjk = try homeWith([ProjectRow(root: "/Users/fake/" + String(repeating: "日", count: 350), access: "open", providers: ["claude"], crossProjectReads: false)])
    let inp = try readHubInputs(home: cjk, owner: getuid())
    #expect(throws: ApprovalsError.self) { _ = try gateReason(inp, apps: ["claude"]) }
    let ascii = try homeWith([ProjectRow(root: "/Users/fake/" + String(repeating: "x", count: 350), access: "open", providers: ["claude"], crossProjectReads: false)])
    let fits = try gateReason(readHubInputs(home: ascii, owner: getuid()), apps: ["claude"])
    #expect(fits.unicodeScalars.count <= dialogLimit, "same scalar count fits, so the byte cap is what refuses the CJK root")
}

@Test func implReviewM3AMissingStoreParentIsNamedNotCreated() throws {
    let parent = tempDir() + "/missing-parent"
    let s = ApprovalsStore(dir: parent + "/approvals", trustedUid: getuid()), io = TestIO()
    #expect(runHelper(["open-gate", "--home", copyHome(), "--apps", "claude", "--checklist", checklistB64], store: s, io: io) == 1)
    #expect(io.lines.contains { $0.contains("parent directory") && $0.contains(parent) }, "\(io.lines)")
    #expect(FileManager.default.fileExists(atPath: parent) == false)
}
