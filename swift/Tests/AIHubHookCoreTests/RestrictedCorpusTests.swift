// RestrictedCorpusTests.swift — Task 2.4: testdata/restricted-corpus.json (shell readers and tool calls) plus realpath
// cases on a temp tree. Expected misses are the documented limits of pattern-based denies (spec §7.4, M0 H12).
import Foundation
import Testing
@testable import AIHubHookCore

@Test func restrictedCommandCorpus() throws {
    let c = try Repo.decode(Corpus.self, "testdata/restricted-corpus.json")
    #expect(c.commands.count >= 40)
    for k in c.commands {
        let ctx = corpusContext(c, k)
        check(k, Guard.analyze(command: k.command!, ctx: ctx), ctx.policy)
    }
}

@Test func restrictedToolCorpus() throws {
    let c = try Repo.decode(Corpus.self, "testdata/restricted-corpus.json")
    let tools = try #require(c.tools)
    #expect(tools.count >= 12)
    for k in tools {
        let ctx = corpusContext(c, k)
        var payload: [String: Any] = ["session_id": "s", "cwd": c.cwd, "tool_name": k.tool!]
        payload["tool_input"] = (k.input ?? [:]).mapValues(\.any)
        let input = HookInput.normalize(app: App(rawValue: k.app ?? "claude")!, event: "PreToolUse", payload: payload)
        check(k, Guard.analyze(input: input, ctx: ctx), ctx.policy)
    }
}

@Test func expectedMissesAreCountedAndAllowed() throws {
    let c = try Repo.decode(Corpus.self, "testdata/restricted-corpus.json")
    let misses = (c.commands + (c.tools ?? [])).filter { $0.expectedMiss == true }
    #expect(misses.count >= 5, "known bypasses stay listed")
    #expect(misses.allSatisfy { $0.decision == "allow" })
}

@Test func symlinksIntoAStoreOrOntoASecretAreDenied() throws {
    let home = makeTempDir("aihub-home")
    let hub = home + "/hub"
    let repo = home + "/dev/repo"
    try FS.mkdirs(home + "/.claude/projects/p")
    writeFile(home + "/.claude/projects/p/t.jsonl", "{}\n")
    try FS.mkdirs(hub + "/spool")
    try FS.mkdirs(repo)
    writeFile(repo + "/.env", "K=V\n")
    #expect(symlink(home + "/.claude/projects", repo + "/history") == 0)
    #expect(symlink(repo + "/.env", repo + "/settings.txt") == 0)
    #expect(symlink(hub, repo + "/hublink") == 0)
    let ctx = GuardContext(cwd: repo, home: home, hubHome: hub, policy: Policy.builtInDefault, currentBranch: { _ in "feature/x" })
    for cmd in ["cat history/p/t.jsonl", "cat settings.txt", "ls hublink/spool", "cat ./history"] {
        let d = Guard.decide(Guard.analyze(command: cmd, ctx: ctx), policy: ctx.policy)
        #expect(d.isDeny, "\(cmd)")
    }
    let read = HookInput(app: .claude, event: "PreToolUse", tool: "Read", paths: [repo + "/settings.txt"], sessionId: "s", cwd: repo)
    #expect(Guard.decide(Guard.analyze(input: read, ctx: ctx), policy: ctx.policy).isDeny)
    #expect(!Guard.decide(Guard.analyze(command: "cat README.md", ctx: ctx), policy: ctx.policy).isDeny)
}
