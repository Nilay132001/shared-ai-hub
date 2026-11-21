// HookCommandTests.swift — Task 2.12: hook command lines carry only fixed flags and are byte-stable.
import Foundation
import Testing
@testable import AIHubHookCore

private let bin = "/Users/fake/Library/Application Support/AIHub/bin/aihub-hook"

@Test func linesAreFixedAndByteStable() {
    #expect(HookCommand.lines(binary: bin, app: .claude) == [
        "'/Users/fake/Library/Application Support/AIHub/bin/aihub-hook' --app claude --event SessionStart",
        "'/Users/fake/Library/Application Support/AIHub/bin/aihub-hook' --app claude --event UserPromptSubmit",
        "'/Users/fake/Library/Application Support/AIHub/bin/aihub-hook' --app claude --event PreToolUse",
        "'/Users/fake/Library/Application Support/AIHub/bin/aihub-hook' --app claude --event PostToolUse",
        "'/Users/fake/Library/Application Support/AIHub/bin/aihub-hook' --app claude --event Stop",
        "'/Users/fake/Library/Application Support/AIHub/bin/aihub-hook' --app claude --event SessionEnd",
    ])
    #expect(HookCommand.lines(binary: bin, app: .codex).count == 8)
    #expect(HookCommand.lines(binary: bin, app: .codex) == HookCommand.lines(binary: bin, app: .codex))
    #expect(HookCommand.lines(binary: bin, app: .cursor).isEmpty, "Cursor is BLOCKED")
}

@Test func linesHoldNoSecretCanaryOrPerRunValue() {
    let all = App.allCases.flatMap { HookCommand.lines(binary: bin, app: $0) }
    let shape = try! NSRegularExpression(pattern: #"^'[^']+' --app (claude|codex) --event [A-Za-z]+$"#)
    for l in all {
        #expect(shape.firstMatch(in: l, range: NSRange(l.startIndex..., in: l)) != nil, "\(l)")
        for banned in ["LAB_CANARY", "AIHUB_HOME", "--log", "--deny", "--watch", "--context", "$", "`", "token", "="] {
            #expect(!l.contains(banned), "\(banned) in \(l)")
        }
    }
}

@Test func everyGeneratedArgvIsAcceptedAndNothingElseIs() {
    for app in App.allCases {
        for e in HookCommand.events[app]! {
            #expect(HookArgs.parse(Array(HookCommand.argv(binary: bin, app: app, event: e).dropFirst())) == HookArgs(app: app, event: e))
        }
    }
    #expect(HookCommand.line(binary: "aihub-hook", app: .claude, event: "Stop") == nil)
    #expect(HookCommand.line(binary: bin, app: .cursor, event: "preToolUse") == nil)
    #expect(HookCommand.quote("/a b/it's") == "'/a b/it'\\''s'")
}

@Test func theQuotedLineRunsTheBinaryThroughAShell() {
    // the line is valid sh: /bin/sh splits it back into exactly the argv the hook accepts
    let dir = makeTempDir("aihub cmd")
    let link = dir + "/aihub-hook"
    #expect(symlink(builtProduct("aihub-hook"), link) == 0)
    let line = HookCommand.line(binary: link, app: .codex, event: "Stop")!
    let r = run("/bin/sh", ["-c", line], env: ["HOME": dir, "AIHUB_HOME": dir + "/hub", "PATH": "/usr/bin:/bin"],
                stdin: Array(#"{"session_id":"s","cwd":"/","hook_event_name":"Stop"}"#.utf8))
    #expect(r.status == 0, "\(r.stderrText)")
    #expect(FS.exists(dir + "/hub/spool/events.ndjson"))
}
