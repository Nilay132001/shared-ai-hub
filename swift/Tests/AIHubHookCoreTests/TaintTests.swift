// TaintTests.swift — decision 4 (2026-11-13): a production tool taints the session through a marker that holds only
// tool-name flags and a time, never the command, its arguments or its output.
import Testing
@testable import AIHubHookCore

@Test func markCreatesThenMergesWithoutDuplicates() throws {
    let file = makeTempDir("aihub-taint") + "/state/taint/" + String(repeating: "c", count: 64) + ".json"
    #expect(!Taint.isTainted(file))
    #expect(Taint.reasons(file) == nil)
    try Taint.mark(file, app: .codex, sessionId: "s-1", reasons: ["production-tool:aws"], nowMs: 1)
    #expect(Taint.isTainted(file))
    try Taint.mark(file, app: .codex, sessionId: "s-1", reasons: ["production-tool:psql", "production-tool:aws"], nowMs: 2)
    #expect(Taint.reasons(file) == ["production-tool:aws", "production-tool:psql"])
    let text = String(decoding: try FS.read(file), as: UTF8.self)
    #expect(text == #"{"v":1,"app":"codex","sessionId":"s-1","at":2,"reasons":["production-tool:aws","production-tool:psql"]}"#)
}

@Test func aSecondMarkWithNothingNewLeavesTheFileAsItIs() throws {
    let file = makeTempDir("aihub-taint") + "/t.json"
    try Taint.mark(file, app: .claude, sessionId: "s", reasons: ["production-tool:cw-logs"], nowMs: 5)
    let before = try FS.read(file)
    try Taint.mark(file, app: .claude, sessionId: "s", reasons: ["production-tool:cw-logs"], nowMs: 9)
    #expect(try FS.read(file) == before, "no rewrite on every production-tool call")
}

@Test func aCorruptMarkerStillCountsAsTainted() throws {
    let file = makeTempDir("aihub-taint") + "/t.json"
    writeFile(file, "{oops")
    #expect(Taint.isTainted(file), "existence is the taint; content is only detail")
    try Taint.mark(file, app: .claude, sessionId: "s", reasons: ["production-tool:aws"], nowMs: 1)
    #expect(Taint.reasons(file) == ["production-tool:aws"])
}
