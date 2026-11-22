// HookRunnerTests.swift — Task 2.9 (in-process): ENOSPC through an injected spool writer, spool privacy over the corpora,
// production-tool taint, argv rules.
import Darwin
import Foundation
import Testing
@testable import AIHubHookCore

private struct FailingWriter: SpoolWriter {
    let code: Int32
    func write(fd: Int32, bytes: [UInt8]) -> Int { -Int(code) }
}

private func bash(_ lab: HookLab, _ app: String, _ event: String, _ cmd: String, output: String? = nil) -> [UInt8] {
    lab.payload("\(app)/\(event).Bash.json") { d in
        var ti = d["tool_input"] as! [String: Any]; ti["command"] = cmd; d["tool_input"] = ti
        if let o = output { d["tool_response"] = app == "codex" ? o as Any : ["stdout": o, "stderr": ""] as Any }
    }
}

@Test func enospcOnTheSpoolKeepsTheDecisionAndOutput() {
    let lab = HookLab()
    let runner = HookRunner(env: lab.env, spoolWriter: FailingWriter(code: ENOSPC))
    let safe = runner.run(argv: ["--app", "claude", "--event", "PreToolUse"], stdin: bash(lab, "claude", "PreToolUse", "npm test"))
    #expect(safe.exitCode == 0 && safe.stdout.isEmpty)
    #expect(safe.stderr == "AI Hub: spool append failed (ENOSPC); event not recorded\n")
    let push = runner.run(argv: ["--app", "claude", "--event", "PreToolUse"], stdin: bash(lab, "claude", "PreToolUse", "git push origin main"))
    #expect(push.exitCode == 2)
    #expect(!FS.exists(lab.paths.spoolFile) || (try! FS.read(lab.paths.spoolFile)).isEmpty)
}

@Test func spoolNeverHoldsCommandTextSecretPathsOrToolOutput() throws {
    let lab = HookLab()
    let canary = "LAB_CANARY_SPOOL_7Q2X"
    let runner = HookRunner(env: lab.env)
    var commands: [String] = []
    for file in ["testdata/guard-corpus.json", "testdata/restricted-corpus.json"] {
        commands += try Repo.decode(Corpus.self, file).commands.compactMap(\.command)
    }
    #expect(commands.count >= 280)
    for (k, c) in commands.enumerated() {
        let app = k % 2 == 0 ? "claude" : "codex"
        let cmd = "\(c) # \(canary)"
        _ = runner.run(argv: ["--app", app, "--event", "PreToolUse"], stdin: bash(lab, app, "PreToolUse", cmd))
        _ = runner.run(argv: ["--app", app, "--event", "PostToolUse"], stdin: bash(lab, app, "PostToolUse", cmd, output: "out \(canary) DB_PASSWORD=x"))
    }
    for path in [lab.repo + "/.env", lab.repo + "/config/deploy.pem"] {
        _ = runner.run(argv: ["--app", "claude", "--event", "PreToolUse"], stdin: lab.payload("claude/PreToolUse.Read.json") { d in
            d["tool_input"] = ["file_path": path]
        })
    }
    // security review C1: canaries in KEYS of tool input and tool output, at depth 1 and 3
    let keyCanary = "LAB_CANARY_KEY_5T"
    let mcp = lab.payload("claude/PostToolUse.Bash.json") { d in
        d["tool_name"] = "mcp__labdb__query"
        d["tool_input"] = ["sql": "select 1", "\(keyCanary)_a": 1, "filters": ["deep": ["\(keyCanary)_b": "x"]]] as [String: Any]
        d["tool_response"] = ["rows": [["\(keyCanary)_email": "a"]], keyCanary: 1] as [String: Any]
    }
    _ = runner.run(argv: ["--app", "claude", "--event", "PostToolUse"], stdin: mcp)
    _ = runner.run(argv: ["--app", "claude", "--event", "PreToolUse"], stdin: mcp)
    // security review N1: credentials and tokens inside MCP `uri` / `file` values never reach the spool
    let urlCanary = "LAB_CANARY_URL_9W"
    for input in [["uri": "postgres://u:\(urlCanary)@db.invalid/x"], ["file": "https://api.invalid/v1?token=\(urlCanary)"],
                  ["paths": ["file://u:\(urlCanary)@h/tmp/x?sig=\(urlCanary)"]],
                  // security re-review R2-1: schemes without `//`
                  ["uri": "deploy:\(urlCanary)@host.invalid:/srv/app"], ["uri": "data:text/plain,\(urlCanary)"],
                  ["uri": "mailto:x@y.invalid?body=\(urlCanary)"], ["uri": "redis:\(urlCanary)@cache.invalid"]] as [[String: Any]] {
        _ = runner.run(argv: ["--app", "claude", "--event", "PreToolUse"], stdin: lab.payload("claude/PreToolUse.Read.json") { d in
            d["tool_name"] = "mcp__db__connect"; d["tool_input"] = input
        })
    }
    let spool = String(decoding: try FS.read(lab.paths.spoolFile, limit: 64 << 20), as: UTF8.self)
    let lines = spool.split(separator: "\n")
    #expect(lines.count == commands.count * 2 + 11)
    #expect(!spool.contains(urlCanary), "a URL credential or token reached the spool")
    // plan review M2: search the DECODED strings, so a leak containing quotes or backslashes cannot hide behind JSON escaping
    var decoded: [String] = []
    func collect(_ v: Any) {
        if let s = v as? String { decoded.append(s) } else if let a = v as? [Any] { a.forEach(collect) } else if let o = v as? [String: Any] {
            for (k, x) in o { decoded.append(k); collect(x) }
        }
    }
    for l in lines {
        let json = l[..<l.lastIndex(of: "\t")!]
        collect(try JSONSerialization.jsonObject(with: Data(json.utf8)))
    }
    let all = decoded.joined(separator: "\n")
    #expect(!all.contains(canary) && !spool.contains(canary))
    #expect(!all.contains(keyCanary), "a data-derived key reached the spool")
    #expect(!all.contains("DB_PASSWORD"))
    for c in commands where c.count >= 6 { #expect(!decoded.contains { $0.contains(c) }, "command text in spool: \(c)") }
    #expect(!all.contains(".env") && !all.contains("deploy.pem"))
    #expect(spool.contains("\"paths\":[\"secret:"))
}

@Test func productionToolsAreAllowedFlaggedAndTaintTheSession() throws {
    let lab = HookLab()
    let runner = HookRunner(env: lab.env)
    let r = runner.run(argv: ["--app", "claude", "--event", "PreToolUse"], stdin: bash(lab, "claude", "PreToolUse", "rds-connect aicb-stage -c \"select 1\""))
    #expect(r.exitCode == 0)
    let key = IDs.sessionKey(app: .claude, sessionId: "0199a1b2-0000-7000-8000-00000000c1a0")!
    #expect(Taint.reasons(lab.paths.taintFile(sessionKey: key)!) == ["production-tool:rds-connect"])
    _ = runner.run(argv: ["--app", "claude", "--event", "Stop"], stdin: lab.payload("claude/Stop.json"))
    let events = lab.spool()
    #expect((events[0]["flags"] as! [String]).contains("production-tool:rds-connect"))
    #expect((events[1]["flags"] as! [String]) == ["tainted"])
    // a production tool reading a restricted path is still denied by the restricted-path rule
    let deny = runner.run(argv: ["--app", "claude", "--event", "PreToolUse"], stdin: bash(lab, "claude", "PreToolUse", "psql -f .env"))
    #expect(deny.exitCode == 2)
    // the marker holds tool names only
    let marker = String(decoding: try FS.read(lab.paths.taintFile(sessionKey: key)!), as: UTF8.self)
    #expect(!marker.contains("select 1") && !marker.contains("aicb-stage"))
}

@Test func argvAcceptsOnlyTheFixedFlags() {
    #expect(HookArgs.parse(["--app", "claude", "--event", "PreToolUse"]) == HookArgs(app: .claude, event: "PreToolUse"))
    #expect(HookArgs.parse(["--event", "Stop", "--app", "codex"]) == HookArgs(app: .codex, event: "Stop"))
    for bad in [[], ["--app", "claude"], ["--app", "claude", "--event", "PreToolUse", "--log", "/tmp/x"],
                ["--app", "vscode", "--event", "Stop"], ["--app", "claude", "--app", "codex"], ["--app", "claude", "--event", "Pre Tool"],
                ["--app", "claude", "--event", "../x"], ["--app", "claude", "--deny", "git push"]] {
        #expect(HookArgs.parse(bad) == nil, "\(bad)")
    }
    let lab = HookLab()
    let r = HookRunner(env: lab.env).run(argv: ["--app", "claude", "--event", "PreToolUse", "--deny", "x"], stdin: [])
    #expect(r.exitCode == 0 && r.stderr == HookRunner.argsNote + "\n")
    #expect(!r.stderr.contains("--deny"), "argv is never echoed")
}

// review S2 M2: a production-tool command denied by another rule still taints the session for M5
@Test func aDeniedProductionToolCommandStillTaintsTheSession() throws {
    let lab = HookLab()
    let runner = HookRunner(env: lab.env)
    let r = runner.run(argv: ["--app", "claude", "--event", "PreToolUse"], stdin: bash(lab, "claude", "PreToolUse", "psql -f .env"))
    #expect(r.exitCode == 2)
    let key = IDs.sessionKey(app: .claude, sessionId: "0199a1b2-0000-7000-8000-00000000c1a0")!
    #expect(Taint.reasons(lab.paths.taintFile(sessionKey: key)!) == ["production-tool:psql"])
}
