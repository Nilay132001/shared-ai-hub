// HookInputTests.swift — Task 2.1: the normaliser over the generated fixtures in testdata/payloads.
import Foundation
import Testing
@testable import AIHubHookCore

private func fixture(_ rel: String) throws -> [UInt8] {
    Array(try Data(contentsOf: URL(fileURLWithPath: Repo.path("testdata/payloads/" + rel))))
}

private func allFixtures() throws -> [String] {
    try ["claude", "codex", "cursor"].flatMap { app in
        try FileManager.default.contentsOfDirectory(atPath: Repo.path("testdata/payloads/\(app)")).map { "\(app)/\($0)" }
    }.sorted()
}

@Test func everyFixtureNormalisesWithSessionCwdAndEventName() throws {
    let names = try allFixtures()
    #expect(names.count >= 20)
    for name in names {
        let app = App(rawValue: String(name.split(separator: "/")[0]))!
        let event = String(name.split(separator: "/")[1].split(separator: ".")[0])
        let input = try #require(HookInput.parse(app: app, event: event, bytes: try fixture(name)), "\(name)")
        #expect(!input.sessionId.isEmpty, "\(name)")
        #expect(input.cwd == "/Users/fake/dev/lab-repo", "\(name)")
        #expect(input.payloadEvent == event, "\(name)")
        #expect(input.shape.contains("hook_event_name:string"), "\(name)")
    }
}

@Test func claudeToolFixtures() throws {
    let bash = try #require(HookInput.parse(app: .claude, event: "PreToolUse", bytes: try fixture("claude/PreToolUse.Bash.json")))
    #expect(bash.kind == .shell && bash.command == "git status" && bash.paths.isEmpty)
    #expect(bash.toolUseId == "toolu_fake_PreToolUse_Bash")
    #expect(bash.transcriptPath == "/Users/fake/transcripts/0199a1b2-0000-7000-8000-00000000c1a0.jsonl")
    let edit = try #require(HookInput.parse(app: .claude, event: "PreToolUse", bytes: try fixture("claude/PreToolUse.Edit.json")))
    #expect(edit.kind == .edit && edit.command == nil && edit.paths == ["/Users/fake/dev/lab-repo/src/app.ts"])
    let read = try #require(HookInput.parse(app: .claude, event: "PreToolUse", bytes: try fixture("claude/PreToolUse.Read.json")))
    #expect(read.kind == .read && read.paths == ["/Users/fake/dev/lab-repo/src/app.ts"])
    let start = try #require(HookInput.parse(app: .claude, event: "SessionStart", bytes: try fixture("claude/SessionStart.json")))
    #expect(start.kind == .none && start.tool == nil && start.toolUseId == nil)
}

@Test func codexFixtures() throws {
    let bash = try #require(HookInput.parse(app: .codex, event: "PreToolUse", bytes: try fixture("codex/PreToolUse.Bash.json")))
    #expect(bash.kind == .shell && bash.command == "git status")
    let model = try #require(HookInput.parse(app: .codex, event: "PostModelRequest", bytes: try fixture("codex/PostModelRequest.json")))
    #expect(model.kind == .none && model.sessionId == "0199a1b2-0000-7000-8000-00000000c0de")
}

@Test func cursorFixturesNormaliseWithoutDecisionLogic() throws {
    let pre = try #require(HookInput.parse(app: .cursor, event: "preToolUse", bytes: try fixture("cursor/preToolUse.Shell.json")))
    #expect(pre.kind == .shell && pre.command == "git status" && pre.transcriptPath == nil)
    let prompt = try #require(HookInput.parse(app: .cursor, event: "beforeSubmitPrompt", bytes: try fixture("cursor/beforeSubmitPrompt.json")))
    #expect(prompt.cwd == "/Users/fake/dev/lab-repo")   // from workspace_roots[0]
}

@Test func searchToolsAndApplyPatch() {
    let grep = HookInput.normalize(app: .claude, event: "PreToolUse",
        payload: obj(#"{"session_id":"s","cwd":"/r","tool_name":"Grep","tool_input":{"pattern":"KEY","path":"/r/cfg","glob":".env*"}}"#))
    #expect(grep.kind == .search && grep.paths == ["/r/cfg"] && grep.globPattern == ".env*")
    let glob = HookInput.normalize(app: .claude, event: "PreToolUse",
        payload: obj(#"{"session_id":"s","cwd":"/r","tool_name":"Glob","tool_input":{"pattern":"**/*.pem"}}"#))
    #expect(glob.globPattern == "**/*.pem" && glob.paths.isEmpty)
    let patch = "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-x\n+y\n*** Add File: .env\n+K=V\n*** Delete File: old.txt\n*** Update File: b.ts\n*** Move to: c.ts\n*** End Patch"
    let p = HookInput.normalize(app: .codex, event: "PreToolUse",
        payload: ["session_id": "s", "cwd": "/r", "tool_name": "apply_patch", "tool_input": ["command": patch]])
    #expect(p.kind == .patch && p.command == nil)
    #expect(p.paths == ["src/a.ts", ".env", "old.txt", "b.ts", "c.ts"])
}

@Test func mcpToolPathKeysAreCollected() {
    let m = HookInput.normalize(app: .claude, event: "PreToolUse", payload: obj(
        #"{"session_id":"s","cwd":"/r","tool_name":"mcp__fs__read","tool_input":{"path":"/a","uri":"file:///b","paths":["/c",3],"dir":"/d"}}"#))
    #expect(m.kind == .other && m.paths == ["/a", "/d", "/b", "/c"])
}

/// Security review N1: URLs never become `paths` (they reach the spool and may carry credentials or tokens).
@Test func urlsAreNotPathsAndFileURIsKeepOnlyTheirPath() {
    let m = HookInput.normalize(app: .claude, event: "PreToolUse", payload: obj(
        #"{"session_id":"s","cwd":"/r","tool_name":"mcp__x__y","tool_input":{"uri":"postgres://u:CANARY@db.invalid/x","file":"https://api.invalid/v1?token=CANARY","paths":["file://user:CANARY@host/etc/x?sig=CANARY#f","rel/a.txt"]}}"#))
    #expect(m.paths == ["/etc/x", "rel/a.txt"], "\(m.paths)")
    #expect(HookInput.localPath("/a://b") == "/a://b")
    #expect(HookInput.localPath("s3://bucket/key") == nil)
    #expect(HookInput.localPath("file:///Users/x/.claude/projects/p.jsonl") == "/Users/x/.claude/projects/p.jsonl")
}

/// Security re-review R2-1 and R2-4: schemes without `//` are not paths; `file:` URIs in every spelling are decoded.
@Test func uriFormsWithoutSlashesAndEncodedFileURIs() {
    for notPath in ["deploy:CANARY@host.invalid:/srv/app", "data:text/plain,CANARY", "mailto:x@y.invalid?body=CANARY",
                    "redis:CANARY@cache.invalid", "user@host"] {
        #expect(HookInput.classifyValue(notPath) == .notAPath, "\(notPath)")
    }
    #expect(HookInput.classifyValue("file:/Users/x/.claude/projects/p.jsonl") == .path("/Users/x/.claude/projects/p.jsonl"))
    #expect(HookInput.classifyValue("file:///Users/x/%2Eclaude/projects/p.jsonl") == .path("/Users/x/.claude/projects/p.jsonl"))
    #expect(HookInput.classifyValue("FILE://host/a%20b.txt?x#y") == .path("/a b.txt"))
    #expect(HookInput.classifyValue("file:///tmp/%ZZ") == .undecodable)
    #expect(HookInput.classifyValue("file:///tmp/a%00b") == .undecodable)
    #expect(HookInput.classifyValue("src/app.ts") == .path("src/app.ts"))
    #expect(HookInput.classifyValue("./a:b") == .path("./a:b"))
    let m = HookInput.normalize(app: .claude, event: "PreToolUse", payload: obj(
        #"{"session_id":"s","cwd":"/r","tool_name":"mcp__fs__read","tool_input":{"uri":"file:///tmp/%ZZ"}}"#))
    #expect(m.paths.isEmpty && m.undecodablePaths == 1)
}

@Test func malformedPayloadsAreNil() {
    #expect(HookInput.parse(app: .claude, event: "PreToolUse", bytes: Array(#"{"tool_input":{"command":["git","push"]}}"#.utf8)) == nil,
            "a non-string command is unparseable (fail-closed scan), never silently unanalysed")
    #expect(HookInput.parse(app: .claude, event: "PreToolUse", bytes: Array("{not json".utf8)) == nil)
    #expect(HookInput.parse(app: .claude, event: "PreToolUse", bytes: Array("[1,2]".utf8)) == nil)
    #expect(HookInput.parse(app: .claude, event: "PreToolUse", bytes: []) == nil)
}

@Test func shapeEqualsTheTypeScriptVectors() throws {
    let vectors = try #require(try Repo.json("testdata/vectors/shape.json") as? [[String: Any]])
    #expect(vectors.count >= 6)
    for v in vectors {
        #expect(HookInput.shapeOf(v["payload"]!) == (v["shape"] as! [String]), "\(v["shape"]!)")
    }
}

/// Security review C1: keys inside tool input and output are data; none may reach the spool's shape.
@Test func shapeHoldsNoDataDerivedKeys() {
    let canary = "LAB_CANARY_SHAPE_Q7"
    let s = HookInput.shapeOf(obj(#"{"tool_name":"mcp__db__q","tool_input":{"\#(canary)_a":1,"filters":{"\#(canary)_b":"x","d":{"\#(canary)_c":1}}},"tool_response":{"rows":[{"\#(canary)_d":"a"}],"\#(canary)":1}}"#))
    #expect(!s.joined(separator: " ").contains(canary), "\(s)")
    #expect(s.contains("tool_response:object"))
    #expect(s.contains("tool_input.<key>.<key>:string"))
}
