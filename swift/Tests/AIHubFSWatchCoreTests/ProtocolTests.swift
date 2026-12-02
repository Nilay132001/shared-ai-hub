// ProtocolTests.swift — M7 Task 7.1a: Swift encodes the golden messages byte-for-byte like the TS encodeFrame, and
// parses the golden commands (testdata/contracts/fswatch/v1/messages.json).
import Foundation
import Testing
import AIHubHookCore
@testable import AIHubFSWatchCore

let repoRoot = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
    .deletingLastPathComponent().deletingLastPathComponent().path

private struct Golden: Decodable { struct Entry: Decodable { let name: String; let line: String }; let messages: [Entry]; let commands: [Entry] }
private func golden() throws -> Golden {
    try JSONDecoder().decode(Golden.self, from: Data(contentsOf: URL(fileURLWithPath: repoRoot + "/testdata/contracts/fswatch/v1/messages.json")))
}
private let W = "990cb2f9da5250c11e2ecc6613769d82d9423d3bff4d4cb396a202746b7c32ad"

@Test func encodesEveryGoldenMessageByteExactly() throws {
    let g = try golden()
    let built: [String: FSMessage] = [
        "hello": .hello(helperVersion: "0.7.0", pid: 4242),
        "watching": .watching(worktree: W, deviceUuid: "6B29FC40-CA47-1067-B31D-00DD010662DA", currentEventId: 18446744073709551000),
        "batch": .batch(worktree: W, seq: 1, eventIdFrom: 18446744073709551000, eventIdTo: UInt64.max, at: 1700000000000,
                        changes: [FSChange(path: ".git/HEAD", flags: [.gitMeta, .isFile, .modified]),
                                  FSChange(path: "src/ünïcode \"q\".ts", flags: [.isFile, .modified, .created])],
                        coalesced: 7, part: 1, parts: 1),
        "must-rescan-overflow": .mustRescan(worktree: W, seq: 2, path: "", reason: .overflow, eventIdTo: 99),
        "must-rescan-subdir": .mustRescan(worktree: W, seq: 3, path: "build/out", reason: .mustScanSubdirs, eventIdTo: nil),
        "error": .error(worktree: nil, code: "bad-command", message: "unknown t"),
        "heartbeat": .heartbeat(at: 1700000010000),
        "bye": .bye,
    ]
    #expect(built.count == g.messages.count)
    for e in g.messages {
        let m = try #require(built[e.name], "\(e.name)")
        #expect(String(decoding: m.line, as: UTF8.self) == e.line, "\(e.name)")
    }
}

@Test func parsesEveryGoldenCommand() throws {
    let g = try golden()
    let want: [String: FSCommand] = [
        "watch": .watch(worktree: W, root: "/Users/fake/dev/lab-repo", sinceEventId: 123456789012345678),
        "watch-now": .watch(worktree: W, root: "/Users/fake/dev/lab-repo", sinceEventId: nil),
        "unwatch": .unwatch(worktree: W),
        "shutdown": .shutdown,
    ]
    for e in g.commands { #expect(try FSCommand.parse(line: Array(e.line.utf8)).get() == want[e.name], "\(e.name)") }
}

@Test func rejectsBadCommands() {
    func frame(_ s: String) -> [UInt8] { Frame.encode(json: Array(s.utf8)) }
    #expect(FSCommand.parse(line: Array("{\"v\":1,\"t\":\"shutdown\"}\t00000000\n".utf8)) == .failure(.frame("bad-crc")))
    #expect(FSCommand.parse(line: frame("{\"v\":2,\"t\":\"shutdown\"}")) == .failure(.shape("not a v1 command")))
    #expect(FSCommand.parse(line: frame("{\"v\":1,\"t\":\"shutdown\",\"x\":1}")) == .failure(.shape("shutdown fields")))
    #expect(FSCommand.parse(line: frame("{\"v\":1,\"t\":\"watch\",\"worktree\":\"\(W)\",\"root\":\"rel\",\"sinceEventId\":null}")) == .failure(.shape("watch fields")))
    #expect(FSCommand.parse(line: frame("{\"v\":1,\"t\":\"watch\",\"worktree\":\"\(W)\",\"root\":\"/r\",\"sinceEventId\":\"007\"}")) == .failure(.shape("sinceEventId")))
    #expect(FSCommand.parse(line: frame("{\"v\":1,\"t\":\"cat\"}")) == .failure(.shape("unknown t")))
}

@Test func worktreeIdMatchesTheM2Rule() {
    // M2 vector (m2-formats §1 example): sha256("/Users/fake/dev/lab-repo")
    #expect(worktreeIdOf(canonicalRoot: "/Users/fake/dev/lab-repo") == W)
}
