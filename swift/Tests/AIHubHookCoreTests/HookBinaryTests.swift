// HookBinaryTests.swift — Task 2.9: the built `aihub-hook` binary end to end, with a temp HOME and a temp AIHUB_HOME.
// No app is launched; payloads are the generated fixtures from testdata/payloads with paths pointed at a temp repo.
import Darwin
import Foundation
import Testing
@testable import AIHubHookCore

struct HookLab {
    let root = makeTempDir("aihub-e2e")
    var home: String { root + "/home" }
    var hub: String { root + "/hub" }
    var repo: String { home + "/dev/repo" }
    var paths: HubPaths { HubPaths(home: hub) }
    var env: [String: String] { ["HOME": home, "AIHUB_HOME": hub, "PATH": "/usr/bin:/bin"] }
    var binary: String { builtProduct("aihub-hook") }

    init(branch: String = "feature/x", access: String = "internal", policy: Bool = true, editGate: Bool = false,
         staleCheck: Bool = true) {
        try! FS.mkdirs(repo + "/.git")
        try! FS.mkdirs(repo + "/src")
        writeFile(repo + "/.git/HEAD", "ref: refs/heads/\(branch)\n")
        writeFile(repo + "/src/app.ts", "export const x = 1\n")
        writeFile(repo + "/.env", "K=fake-value\n")
        if policy {
            var g = try! Repo.json("testdata/policy/golden.json") as! [String: Any]
            g["projects"] = [["root": repo, "access": access, "providers": ["claude", "codex"]]]
            g["editGate"] = editGate
            g["staleCheck"] = staleCheck
            writeBytes(paths.policyCompiled, Array(try! JSONSerialization.data(withJSONObject: g)))
        }
    }

    func payload(_ fixture: String, _ edit: (inout [String: Any]) -> Void = { _ in }) -> [UInt8] {
        var d = try! Repo.json("testdata/payloads/" + fixture) as! [String: Any]
        d["cwd"] = repo
        if var ti = d["tool_input"] as? [String: Any], ti["file_path"] != nil {
            ti["file_path"] = repo + "/src/app.ts"
            d["tool_input"] = ti
        }
        edit(&d)
        return Array(try! JSONSerialization.data(withJSONObject: d))
    }

    func hook(_ app: String, _ event: String, _ stdin: [UInt8], extraEnv: [String: String] = [:]) -> RunResult {
        run(binary, ["--app", app, "--event", event], env: env.merging(extraEnv) { $1 }, stdin: stdin)
    }

    func spool() -> [[String: Any]] {
        guard let b = try? FS.read(paths.spoolFile, limit: 64 << 20) else { return [] }
        return b.split(separator: UInt8(ascii: "\n")).map { line in
            #expect(Frame.decode(line: Array(line)) == .ok)
            let json = line[..<line.lastIndex(of: UInt8(ascii: "\t"))!]
            return try! JSONSerialization.jsonObject(with: Data(json)) as! [String: Any]
        }
    }

    /// Claude reads src/app.ts (PostToolUse Read): the recorded view the stale check needs before an edit.
    func readView() {
        #expect(hook("claude", "PostToolUse", payload("claude/PostToolUse.Read.json")).status == 0)
    }

    /// What M9's takeover does for the gate: the session gets the worktree's lease (epoch `acquiredAt`) and a verified
    /// record scoped to that worktree and epoch (contract draft v7).
    func verify(_ app: App, _ session: String, acquiredAt: Int = 1_000) {
        let key = IDs.sessionKey(app: app, sessionId: session)!
        let wid = IDs.worktreeId(canonicalPath: repo)
        let now = IDs.nowMs()
        writeBytes(paths.leaseFile(worktreeId: wid)!, LeaseRecord(worktree: repo, worktreeId: wid, app: app, sessionId: session,
                                                                  acquiredAt: acquiredAt, heartbeatAt: now, expiresAt: now + 3_600_000).json)
        writeBytes(paths.verifiedFile(sessionKey: key)!, VerifiedRecord(app: app, sessionId: session, worktreeId: wid,
                                                                        leaseAcquiredAt: acquiredAt, at: 1, via: "takeover_task").json)
    }
}

private let claudeSession = "0199a1b2-0000-7000-8000-00000000c1a0"
private let codexSession = "0199a1b2-0000-7000-8000-00000000c0de"

private func command(_ c: String) -> (inout [String: Any]) -> Void {
    { d in var ti = d["tool_input"] as! [String: Any]; ti["command"] = c; d["tool_input"] = ti }
}

@Test func safeCommandIsAllowedAndSpooled() {
    let lab = HookLab()
    let r = lab.hook("claude", "PreToolUse", lab.payload("claude/PreToolUse.Bash.json"))
    #expect(r.status == 0 && r.stdout.isEmpty)
    #expect(r.stderrText.isEmpty, "\(r.stderrText)")
    let ev = lab.spool()
    #expect(ev.count == 1)
    #expect(ev[0]["decision"] as? String == "allow" && ev[0]["event"] as? String == "PreToolUse")
    #expect(ev[0]["worktree"] as? String == IDs.worktreeId(canonicalPath: lab.repo))
    #expect(ev[0]["id"] as? String == IDs.eventId(app: .claude, sessionId: claudeSession, event: "PreToolUse",
                                                   source: .recordId("toolu_fake_PreToolUse_Bash")))
    let text = String(decoding: try! FS.read(lab.paths.spoolFile), as: UTF8.self)
    #expect(!text.contains("git status"), "command text is never spooled")
}

@Test func protectedPushIsDeniedWithExit2InClaudeAndCodex() {
    let lab = HookLab()
    for (app, fixture) in [("claude", "claude/PreToolUse.Bash.json"), ("codex", "codex/PreToolUse.Bash.json")] {
        let r = lab.hook(app, "PreToolUse", lab.payload(fixture, command("git push origin main")))
        #expect(r.status == 2, "\(app)")
        #expect(r.stderrText.hasPrefix("AI Hub: pushing to a protected branch (main) is blocked."), "\(r.stderrText)")
        #expect(r.stdout.isEmpty)
    }
    #expect(lab.spool().map { $0["reason"] as? String } == ["git-push-protected", "git-push-protected"])
}

@Test func barePushReadsTheBranchFromGitHead() {
    let lab = HookLab(branch: "main")
    #expect(lab.hook("claude", "PreToolUse", lab.payload("claude/PreToolUse.Bash.json", command("git push"))).status == 2)
    let feature = HookLab(branch: "feature/x")
    #expect(feature.hook("claude", "PreToolUse", feature.payload("claude/PreToolUse.Bash.json", command("git push"))).status == 0)
}

@Test func restrictedReadIsDenied() {
    let lab = HookLab()
    let r = lab.hook("claude", "PreToolUse", lab.payload("claude/PreToolUse.Read.json") { d in
        d["tool_input"] = ["file_path": lab.repo + "/.env"]
    })
    #expect(r.status == 2 && r.stderrText.contains("restricted"))
    #expect(!r.stderrText.contains("fake-value"))
    let store = lab.hook("codex", "PreToolUse", lab.payload("codex/PreToolUse.Bash.json", command("cat ~/.claude/projects/x/y.jsonl")))
    #expect(store.status == 2)
}

@Test func editGateOffByDefaultAllowsNormalEditing() {
    let lab = HookLab()                                         // golden policy: editGate false
    lab.readView()
    let r = lab.hook("claude", "PreToolUse", lab.payload("claude/PreToolUse.Edit.json"))
    #expect(r.status == 0, "\(r.stderrText)")
    #expect(lab.hook("codex", "PreToolUse", lab.payload("codex/PreToolUse.Bash.json", command("echo x > notes.txt"))).status == 0)
}

@Test func editGateOnDeniesUntilVerifiedThenAllows() {
    let lab = HookLab(editGate: true)
    let edit = lab.payload("claude/PreToolUse.Edit.json")
    let first = lab.hook("claude", "PreToolUse", edit)
    #expect(first.status == 2 && first.stderrText.contains("held until the task context is verified"))
    let shellWrite = lab.hook("codex", "PreToolUse", lab.payload("codex/PreToolUse.Bash.json", command("echo x > notes.txt")))
    #expect(shellWrite.status == 2, "shell writes count as edits for the gate")
    #expect(lab.hook("codex", "PreToolUse", lab.payload("codex/PreToolUse.Bash.json")).status == 0, "reads are never gated")
    lab.verify(.claude, claudeSession)
    lab.readView()
    #expect(lab.hook("claude", "PreToolUse", edit).status == 0)
    #expect(lab.spool().map { $0["reason"] as? String } == ["edit-gate", "edit-gate", nil, nil, nil])
    // M9 review I4: the lease moves to Codex and back (new epoch) → the old verification no longer unlocks the gate
    let wid = IDs.worktreeId(canonicalPath: lab.repo)
    let now = IDs.nowMs()
    writeBytes(lab.paths.leaseFile(worktreeId: wid)!, LeaseRecord(worktree: lab.repo, worktreeId: wid, app: .claude,
                                                                  sessionId: claudeSession, acquiredAt: 2_000, heartbeatAt: now,
                                                                  expiresAt: now + 3_600_000).json)
    let again = lab.hook("claude", "PreToolUse", edit)
    #expect(again.status == 2 && again.stderrText.contains("held until the task context is verified"))
    lab.verify(.claude, claudeSession, acquiredAt: 2_000)
    #expect(lab.hook("claude", "PreToolUse", edit).status == 0)
}

@Test func editClonesTheFileFirst() throws {
    let lab = HookLab()
    lab.readView()
    #expect(lab.hook("claude", "PreToolUse", lab.payload("claude/PreToolUse.Edit.json")).status == 0)
    let cloneRel = try #require(lab.spool().last?["clone"] as? String)
    #expect(try FS.read(lab.hub + "/" + cloneRel + "/0") == Array("export const x = 1\n".utf8))
}

@Test func staleFileIsDeniedUntilTheSessionReReadsIt() {
    let lab = HookLab()
    let edit = lab.payload("claude/PreToolUse.Edit.json")
    #expect(lab.hook("claude", "PostToolUse", lab.payload("claude/PostToolUse.Read.json")).status == 0)   // recorded view
    #expect(lab.hook("claude", "PreToolUse", edit).status == 0)
    writeFile(lab.repo + "/src/app.ts", "changed by someone else\n")
    let stale = lab.hook("claude", "PreToolUse", edit)
    #expect(stale.status == 2 && stale.stderrText.contains("changed after this session last read it"))
    #expect(lab.hook("claude", "PreToolUse", edit).status == 2, "still denied: no re-read was recorded")
    // a Bash read through a pipeline is not a recognised view
    #expect(lab.hook("claude", "PostToolUse", lab.payload("claude/PostToolUse.Bash.json", command("cat src/app.ts | head"))).status == 0)
    #expect(lab.hook("claude", "PreToolUse", edit).status == 2)
    // a recognised whole-path shell read is
    #expect(lab.hook("claude", "PostToolUse", lab.payload("claude/PostToolUse.Bash.json", command("cat src/app.ts"))).status == 0)
    #expect(lab.hook("claude", "PreToolUse", edit).status == 0)
}

@Test func editWithoutARecordedReadIsDeniedButANewFileIsNot() {
    let lab = HookLab()
    let edit = lab.hook("claude", "PreToolUse", lab.payload("claude/PreToolUse.Edit.json"))
    #expect(edit.status == 2 && edit.stderrText.contains("has no recorded read of"), "\(edit.stderrText)")
    #expect(edit.stderrText.contains("then retry the edit"))
    let create = lab.hook("claude", "PreToolUse", lab.payload("claude/PreToolUse.Write.json") { d in
        d["tool_input"] = ["file_path": lab.repo + "/src/new.ts", "content": "x"]
    })
    #expect(create.status == 0, "\(create.stderrText)")
    #expect(lab.spool().map { $0["reason"] as? String } == ["stale-not-read", nil])
}

@Test func staleCheckOffAllowsButRecordsWhatItWouldHaveDenied() {
    let lab = HookLab(staleCheck: false)
    let r = lab.hook("claude", "PreToolUse", lab.payload("claude/PreToolUse.Edit.json"))
    #expect(r.status == 0)
    #expect(r.stderrText.contains("stale-file protection is off (policy staleCheck=false)"), "the off switch is visible")
    #expect((lab.spool().last?["flags"] as? [String])?.contains("stale-unenforced:not-read") == true)
    // a missing policy file falls back to the built-in default, which is on
    let fallback = HookLab(policy: false)
    #expect(fallback.hook("claude", "PreToolUse", fallback.payload("claude/PreToolUse.Edit.json")).status == 2)
}

@Test func codexShellReadIsAViewForApplyPatch() {
    let lab = HookLab()
    let patch = lab.payload("codex/PreToolUse.Bash.json") { d in
        d["tool_name"] = "apply_patch"
        d["tool_input"] = ["command": "*** Begin Patch\n*** Update File: src/app.ts\n@@\n-a\n+b\n*** End Patch"]
    }
    #expect(lab.hook("codex", "PostToolUse", lab.payload("codex/PostToolUse.Bash.json", command("sed -n '1,40p' src/app.ts"))).status == 0)
    writeFile(lab.repo + "/src/app.ts", "changed\n")
    #expect(lab.hook("codex", "PreToolUse", patch).status == 2)
    #expect(lab.hook("codex", "PostToolUse", lab.payload("codex/PostToolUse.Bash.json", command("nl -ba src/app.ts"))).status == 0)
    #expect(lab.hook("codex", "PreToolUse", patch).status == 0)
}

@Test func secretEditIsDeniedBeforeAnyClone() {
    let lab = HookLab()
    let r = lab.hook("claude", "PreToolUse", lab.payload("claude/PreToolUse.Edit.json") { d in
        var ti = d["tool_input"] as! [String: Any]; ti["file_path"] = lab.repo + "/.env"; d["tool_input"] = ti
    })
    #expect(r.status == 2)
    #expect(!FS.exists(lab.paths.clones))
}

@Test func leaseHeldByAnotherActiveAppBlocksEdits() {
    let lab = HookLab()
    let wid = IDs.worktreeId(canonicalPath: lab.repo)
    let now = IDs.nowMs()
    writeBytes(lab.paths.leaseFile(worktreeId: wid)!, LeaseRecord(worktree: lab.repo, worktreeId: wid, app: .codex, sessionId: codexSession,
                                                                  acquiredAt: now - 1000, heartbeatAt: now, expiresAt: now + 3_600_000).json)
    let r = lab.hook("claude", "PreToolUse", lab.payload("claude/PreToolUse.Edit.json"))
    #expect(r.status == 2 && r.stderrText == "AI Hub: this worktree is in use by codex; continue in a separate worktree.\n")
    // reads are not blocked by a lease
    #expect(lab.hook("claude", "PreToolUse", lab.payload("claude/PreToolUse.Read.json")).status == 0)
}

@Test func sessionStartEmitsThePacketForClaudeAndCodex() throws {
    let lab = HookLab()
    let wid = IDs.worktreeId(canonicalPath: lab.repo)
    writeBytes(lab.paths.packetFile(worktreeId: wid)!, PacketRecord(worktree: lab.repo, worktreeId: wid, verifiedAt: 1_700_000_000_000,
                                                                    commit: "abc1234", summary: "Remaining: fix login test",
                                                                    refs: [PacketRef(id: "item:1", title: "login test")]).json)
    for (app, fixture) in [("claude", "claude/SessionStart.json"), ("codex", "codex/SessionStart.json")] {
        let r = lab.hook(app, "SessionStart", lab.payload(fixture))
        #expect(r.status == 0)
        let d = try JSONSerialization.jsonObject(with: Data(r.stdout)) as! [String: [String: String]]
        #expect(d["hookSpecificOutput"]?["hookEventName"] == "SessionStart")
        #expect(d["hookSpecificOutput"]?["additionalContext"]?.contains("Remaining: fix login test") == true)
    }
    #expect(lab.spool().map { $0["decision"] as? String } == ["context", "context"])
}

@Test func restrictedProjectPacketIsWithheld() throws {
    let lab = HookLab(access: "restricted")
    let wid = IDs.worktreeId(canonicalPath: lab.repo)
    writeBytes(lab.paths.packetFile(worktreeId: wid)!, PacketRecord(worktree: lab.repo, worktreeId: wid, verifiedAt: 0,
                                                                    commit: "c", summary: "SECRET-PLAN-TEXT").json)
    let r = lab.hook("claude", "SessionStart", lab.payload("claude/SessionStart.json"))
    let text = String(decoding: r.stdout, as: UTF8.self)
    #expect(r.status == 0 && text.contains("withheld") && !text.contains("SECRET-PLAN-TEXT"))
}

@Test func packetOver64KBIsNotEmitted() {
    let lab = HookLab()
    let wid = IDs.worktreeId(canonicalPath: lab.repo)
    writeBytes(lab.paths.packetFile(worktreeId: wid)!, PacketRecord(worktree: lab.repo, worktreeId: wid, verifiedAt: 0, commit: "c",
                                                                    summary: String(repeating: "s", count: 70_000)).json)
    let r = lab.hook("claude", "SessionStart", lab.payload("claude/SessionStart.json"))
    #expect(r.status == 0 && r.stdout.isEmpty)
    #expect(r.stderrText.contains("packet larger than 64 KB"), "\(r.stderrText)")
}

@Test func cursorIsBlockedAndAllowed() {
    let lab = HookLab()
    let r = lab.hook("cursor", "preToolUse", lab.payload("cursor/preToolUse.Shell.json", command("git push origin main")))
    #expect(r.status == 0 && r.stdout.isEmpty)
    #expect(r.stderrText == "AI Hub: cursor support blocked on M0 Cursor phases; allowing\n")
    #expect(!FS.exists(lab.paths.spoolFile))
}

@Test func malformedPayloadsFailOpenUnlessTheyLookRisky() {
    let lab = HookLab()
    let safe = lab.hook("claude", "PreToolUse", Array("{not json".utf8))
    #expect(safe.status == 0 && safe.stderrText.contains("payload could not be read"))
    let risky = lab.hook("claude", "PreToolUse", Array("{\"tool_input\":{\"command\":\"git push origin main\"".utf8))
    #expect(risky.status == 2)
}

@Test func missingPolicyUsesTheConservativeDefault() {
    let lab = HookLab(policy: false)
    let r = lab.hook("codex", "PreToolUse", lab.payload("codex/PreToolUse.Bash.json", command("rm -rf build")))
    #expect(r.status == 2)
    let ok = lab.hook("codex", "PreToolUse", lab.payload("codex/PreToolUse.Bash.json"))
    #expect(ok.status == 0 && ok.stderrText.contains("policy cache missing; using the built-in conservative default"))
}

@Test func spoolWriteFailureNeverBlocksASafeCommandOrHidesADeny() {
    // A real write failure on the spool path only: `spool` is a regular file, so opening spool/events.ndjson fails
    // (ENOTDIR). The hook's own stdout/stderr are pipes and unaffected. ENOSPC itself is covered in-process with an
    // injected writer (HookRunnerTests); a real full disk needs Nilay's approved disk image and is reported as not run.
    let lab = HookLab()
    writeFile(lab.hub + "/spool", "not a directory")
    let safe = lab.hook("claude", "PreToolUse", lab.payload("claude/PreToolUse.Bash.json"))
    #expect(safe.status == 0 && safe.stdout.isEmpty)
    #expect(safe.stderrText.contains("spool append failed (errno \(ENOTDIR))"), "\(safe.stderrText)")
    let push = lab.hook("claude", "PreToolUse", lab.payload("claude/PreToolUse.Bash.json", command("git push origin main")))
    #expect(push.status == 2 && push.stderrText.hasPrefix("AI Hub: pushing to a protected branch"))
    let wid = IDs.worktreeId(canonicalPath: lab.repo)
    writeBytes(lab.paths.packetFile(worktreeId: wid)!, PacketRecord(worktree: lab.repo, worktreeId: wid, verifiedAt: 0, commit: "c",
                                                                    summary: "S").json)
    let start = lab.hook("codex", "SessionStart", lab.payload("codex/SessionStart.json"))
    #expect(start.status == 0 && String(decoding: start.stdout, as: UTF8.self).contains("hookSpecificOutput"))
}

@Test func theHookWritesOnlyInsideTheHubHome() throws {
    let lab = HookLab()
    func snapshot(_ dir: String) -> [String: [UInt8]] {
        var out: [String: [UInt8]] = [:]
        let e = FileManager.default.enumerator(atPath: dir)!
        while let rel = e.nextObject() as? String {
            let p = dir + "/" + rel
            if FS.isRegularFile(p) { out[rel] = try? FS.read(p) }
        }
        return out
    }
    let before = snapshot(lab.home)
    for (event, fixture) in [("SessionStart", "claude/SessionStart.json"), ("UserPromptSubmit", "claude/UserPromptSubmit.json"),
                             ("PreToolUse", "claude/PreToolUse.Bash.json"), ("PostToolUse", "claude/PostToolUse.Read.json"),
                             ("PreToolUse", "claude/PreToolUse.Edit.json"), ("PostToolUse", "claude/PostToolUse.Write.json"),
                             ("Stop", "claude/Stop.json"), ("SessionEnd", "claude/SessionEnd.json")] {
        #expect(lab.hook("claude", event, lab.payload(fixture)).status == 0, "\(event)")
    }
    #expect(snapshot(lab.home) == before, "nothing outside the hub home changed")
    #expect(lab.spool().count == 8)
}

@Test func fiftyConcurrentHooksAppendIntactLines() {
    let lab = HookLab()
    let payload = lab.payload("codex/PostToolUse.Bash.json")
    let procs = (0..<50).compactMap { _ in spawn(lab.binary, ["--app", "codex", "--event", "PostToolUse"], env: lab.env, stdin: payload) }
    #expect(procs.count == 50)
    for p in procs { #expect(wait(p).status == 0) }
    #expect(lab.spool().count == 50)
}

@Test func theBinaryLinksNoSQLiteOrNetworkFramework() {
    let otool = "/usr/bin/otool"
    guard FS.exists(otool) else { return }
    let r = run(otool, ["-L", builtProduct("aihub-hook")], env: ["PATH": "/usr/bin:/bin"])
    let libs = String(decoding: r.stdout, as: UTF8.self)
    #expect(r.status == 0 && libs.contains("libSystem"))
    for banned in ["sqlite", "Network.framework", "CFNetwork"] { #expect(!libs.contains(banned), "\(banned)") }
}

/// Plan review I3: `otool -L` cannot see plain socket(2)/connect(2) (a daemon call over a Unix socket). The undefined
/// symbols and the sources must not reference sockets, name resolution, SQLite, URLSession or Network.framework.
@Test func theBinaryAndSourcesUseNoSocketsSQLiteOrNetwork() throws {
    let nm = "/usr/bin/nm"
    if FS.exists(nm) {
        let r = run(nm, ["-u", builtProduct("aihub-hook")], env: ["PATH": "/usr/bin:/bin"])
        #expect(r.status == 0, "\(r.stderrText)")
        let syms = String(decoding: r.stdout, as: UTF8.self).split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }
        #expect(syms.count > 10, "nm listed the undefined symbols")
        let exact: Set<String> = ["_socket", "_connect", "_getaddrinfo", "_OBJC_CLASS_$_NSURLSession"]
        for s in syms {
            #expect(!exact.contains(s) && !s.hasPrefix("_sqlite3_") && !s.hasPrefix("_nw_"), "undefined symbol \(s)")
        }
    }
    let pattern = try NSRegularExpression(pattern: #"URLSession|socket\(|connect\(|sqlite3|import Network|getaddrinfo"#)
    for dir in ["swift/Sources/AIHubHookCore", "swift/Sources/aihub-hook"] {
        for f in try FileManager.default.contentsOfDirectory(atPath: Repo.path(dir)) where f.hasSuffix(".swift") {
            let text = try String(contentsOfFile: Repo.path(dir + "/" + f), encoding: .utf8)
            #expect(pattern.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) == nil, "\(dir)/\(f)")
        }
    }
}

// MARK: fix round 1 — shell edits (plan review C1), event scope of the fail-closed scan (I1), concurrency (I2), …

@Test func shellEditsNeedARecordedReadAndAreCloned() throws {
    let lab = HookLab()
    let sedEdit = lab.payload("codex/PreToolUse.Bash.json", command("sed -i '' 's/1/2/' src/app.ts"))
    let noView = lab.hook("codex", "PreToolUse", sedEdit)
    #expect(noView.status == 2 && noView.stderrText.contains("has no recorded read of"), "\(noView.stderrText)")
    #expect(lab.hook("codex", "PostToolUse", lab.payload("codex/PostToolUse.Bash.json", command("cat src/app.ts"))).status == 0)
    #expect(lab.hook("codex", "PreToolUse", sedEdit).status == 0)
    let clone = try #require(lab.spool().last?["clone"] as? String)
    #expect(try FS.read(lab.hub + "/" + clone + "/0") == Array("export const x = 1\n".utf8))
    writeFile(lab.repo + "/src/app.ts", "changed by another writer\n")
    let echo = lab.hook("codex", "PreToolUse", lab.payload("codex/PreToolUse.Bash.json", command("echo y > src/app.ts")))
    #expect(echo.status == 2 && echo.stderrText.contains("changed after this session last read it"))
    #expect(lab.hook("codex", "PreToolUse", lab.payload("codex/PreToolUse.Bash.json", command("echo y > new.txt"))).status == 0)
    #expect(lab.spool().map { $0["reason"] as? String } == ["stale-not-read", nil, nil, "stale-changed", nil])
}

/// Plan review R1: wrapper-prefixed and cd-relative shell edits get the same check end to end.
@Test func wrappedAndCdRelativeShellEditsNeedARecordedRead() {
    let lab = HookLab()
    for c in ["env FOO=1 sed -i '' 's/1/2/' src/app.ts", "sudo tee src/app.ts", "echo x | xargs sed -i 's/1/2/' src/app.ts",
              "cd src && sed -i '' 's/1/2/' app.ts", "awk -i inplace '{print}' src/app.ts"] {
        let r = lab.hook("codex", "PreToolUse", lab.payload("codex/PreToolUse.Bash.json", command(c)))
        #expect(r.status == 2 && r.stderrText.contains("has no recorded read of"), "\(c): \(r.stderrText)")
    }
    // a write-intent command with no nameable target is flagged, never silent
    #expect(lab.hook("codex", "PreToolUse", lab.payload("codex/PreToolUse.Bash.json", command("mkdir -p build"))).status == 0)
    #expect((lab.spool().last?["flags"] as? [String])?.contains("stale-unchecked") == true)
}

/// Amendment 2026-11-13 (M10 request, contract draft v7): every spool line carries the agent process — the hook's nearest
/// non-shell ancestor — as `agent {pid, startMs}`, also when the app starts the hook through a shell.
@Test func spoolLinesCarryTheAgentProcess() throws {
    let lab = HookLab()
    let me = try #require(AgentIdentity.info(getpid()))
    #expect(lab.hook("claude", "Stop", lab.payload("claude/Stop.json")).status == 0)            // spawned directly by us
    let line = "'\(lab.binary)' --app claude --event Stop; true"                              // through a real shell
    let viaShell = run("/bin/sh", ["-c", line], env: lab.env, stdin: lab.payload("claude/Stop.json"))
    #expect(viaShell.status == 0, "\(viaShell.stderrText)")
    let agents = lab.spool().map { $0["agent"] as? [String: Any] }
    #expect(agents.count == 2)
    for a in agents {
        #expect(a?["pid"] as? Int == Int(getpid()) && a?["startMs"] as? Int == me.startMs, "\(String(describing: a))")
        #expect(a?.keys.sorted() == ["pid", "startMs"], "process metadata only")
    }
}

@Test func theSessionsOwnShellWriteIsAView() {
    let lab = HookLab()
    lab.readView()
    let sed = command("sed -i '' 's/1/2/' src/app.ts")
    #expect(lab.hook("claude", "PreToolUse", lab.payload("claude/PreToolUse.Bash.json", sed)).status == 0)
    writeFile(lab.repo + "/src/app.ts", "export const x = 2\n")          // what the sed did
    #expect(lab.hook("claude", "PostToolUse", lab.payload("claude/PostToolUse.Bash.json", sed)).status == 0)
    #expect(lab.hook("claude", "PreToolUse", lab.payload("claude/PreToolUse.Edit.json")).status == 0,
            "its own shell write must not make its next edit stale")
}

@Test func unnamedShellWritesAreFlaggedNotChecked() {
    let lab = HookLab()
    #expect(lab.hook("codex", "PreToolUse", lab.payload("codex/PreToolUse.Bash.json", command("git commit -am wip"))).status == 0)
    #expect((lab.spool().last?["flags"] as? [String])?.contains("stale-unchecked") == true)
}

@Test func malformedPayloadsFailClosedOnlyOnPreToolUse() {
    let lab = HookLab()
    let risky = Array("{\"prompt\":\"please git push origin main\"".utf8)
    for event in ["UserPromptSubmit", "Stop", "PostToolUse", "SessionStart"] {
        let r = lab.hook("claude", event, risky)
        #expect(r.status == 0, "\(event): a malformed payload never blocks a non-tool event")
    }
    #expect(lab.hook("claude", "PreToolUse", risky).status == 2)
    #expect(lab.hook("claude", "PreToolUse", Array("{\"tool_input\":{\"command\":\"GIT PUSH origin main\"".utf8)).status == 2,
            "markers match case-insensitively")
}

@Test func twentyParallelReadsOfOneSessionLoseNoViewSilently() {
    let lab = HookLab()
    let files = (0..<20).map { lab.repo + "/src/f\($0).ts" }
    for f in files { writeFile(f, f) }
    let procs = files.compactMap { f in
        spawn(lab.binary, ["--app", "claude", "--event", "PostToolUse"], env: lab.env,
              stdin: lab.payload("claude/PostToolUse.Read.json") { d in d["tool_input"] = ["file_path": f] })
    }
    #expect(procs.count == 20)
    var busy = 0
    for p in procs {
        let r = wait(p)
        #expect(r.status == 0)
        if r.stderrText.contains("view file is busy") { busy += 1 }        // reported, never silent (Stale.LockTimeout)
    }
    let key = IDs.sessionKey(app: .claude, sessionId: claudeSession)!
    #expect(Stale.load(lab.paths.seenFile(sessionKey: key)!).count + busy == 20, "no view is lost silently (busy: \(busy))")
    #expect(busy < 20)
}

@Test func anEditCheckFailureAllowsWithANote() {
    let lab = HookLab()
    lab.readView()
    writeFile(lab.hub + "/clones", "a regular file where the clone directory should be")
    let r = lab.hook("claude", "PreToolUse", lab.payload("claude/PreToolUse.Edit.json"))
    #expect(r.status == 0 && r.stderrText.contains("internal error during edit checks"), "\(r.stderrText)")
    #expect((lab.spool().last?["flags"] as? [String])?.contains("note:internal-error") == true)
}

@Test func anEditWithoutASessionIdIsDenied() {
    let lab = HookLab()
    let r = lab.hook("claude", "PreToolUse", lab.payload("claude/PreToolUse.Edit.json") { d in d["session_id"] = "" })
    #expect(r.status == 2 && r.stderrText.contains("no session id"), "\(r.stderrText)")
}

@Test func aRelativeAIHubHomeStillRestrictsTheDefaultHubHome() {
    let lab = HookLab()
    let r = lab.hook("claude", "PreToolUse", lab.payload("claude/PreToolUse.Bash.json",
                                                         command("cat ~/Library/Application\\ Support/AIHub/spool/events.ndjson")),
                     extraEnv: ["AIHUB_HOME": "relative/hub"])
    #expect(r.status == 2, "\(r.stderrText)")
}

/// Security review I10: a FIFO planted at the policy path must not hang the hook; a weakened policy keeps the floors.
@Test func plantedHubFilesCannotHangOrWeakenTheHook() throws {
    let lab = HookLab(policy: false)
    try FS.mkdirs(lab.paths.config)
    #expect(mkfifo(lab.paths.policyCompiled, 0o600) == 0)
    let r = lab.hook("codex", "PreToolUse", lab.payload("codex/PreToolUse.Bash.json", command("git push --force origin feature/x")))
    #expect(r.status == 2 && r.stderrText.contains("force push"), "\(r.stderrText)")
    let weak = HookLab()
    var g = try Repo.json("testdata/policy/golden.json") as! [String: Any]
    g["denyClasses"] = []; g["restrictedPaths"] = []; g["secretPatterns"] = []; g["protectedBranches"] = ["nothing"]
    g["riskyClasses"] = []
    writeBytes(weak.paths.policyCompiled, Array(try JSONSerialization.data(withJSONObject: g)))
    let w = weak.hook("codex", "PreToolUse", weak.payload("codex/PreToolUse.Bash.json", command("git push --force origin feature/x")))
    #expect(w.status == 2)
    let read = weak.hook("claude", "PreToolUse", weak.payload("claude/PreToolUse.Read.json") { d in d["tool_input"] = ["file_path": weak.repo + "/.env"] })
    #expect(read.status == 2 && read.stderrText.contains("restricted"))
}
