// PacketTests.swift — Task 2.9 (library part): read, render (policy, truncation) and the per-app output format.
import Foundation
import Testing
@testable import AIHubHookCore

private let wid = IDs.worktreeId(canonicalPath: "/Users/fake/dev/lab-repo")
private let rec = PacketRecord(worktree: "/Users/fake/dev/lab-repo", worktreeId: wid, verifiedAt: 1_700_000_000_000,
                               commit: "abc1234", summary: "Last request: fix the login test.\nRemaining: 2 items.",
                               refs: [PacketRef(id: "item:1", title: "login test fails on CI"), PacketRef(id: "test:last", title: "npm test exit 1")])
private let open = ProjectEntry(root: "/Users/fake/dev/lab-repo", access: "internal", providers: [.claude, .codex])

@Test func readsAValidPacketAndRejectsOthers() {
    let p = HubPaths(home: makeTempDir("aihub-packet"))
    let file = p.packetFile(worktreeId: wid)!
    #expect(Packet.read(file: file, worktreeId: wid) == .missing)
    writeBytes(file, rec.json)
    #expect(Packet.read(file: file, worktreeId: wid) == .ok(rec))
    #expect(Packet.read(file: file, worktreeId: String(repeating: "0", count: 64)) == .invalid("packet names another worktree"))
    writeFile(file, "{oops")
    guard case .invalid = Packet.read(file: file, worktreeId: wid) else { Issue.record("expected invalid"); return }
}

@Test func packetFilesOver64KBAreRejected() {
    let p = HubPaths(home: makeTempDir("aihub-packet"))
    let file = p.packetFile(worktreeId: wid)!
    let exact = PacketRecord(worktree: "/w", worktreeId: wid, verifiedAt: 0, commit: "c", summary: "")
    let pad = Packet.maxFileBytes - exact.json.count
    writeBytes(file, PacketRecord(worktree: "/w", worktreeId: wid, verifiedAt: 0, commit: "c", summary: String(repeating: "s", count: pad)).json)
    guard case .ok = Packet.read(file: file, worktreeId: wid) else { Issue.record("exactly 64 KB must be accepted"); return }
    writeBytes(file, PacketRecord(worktree: "/w", worktreeId: wid, verifiedAt: 0, commit: "c", summary: String(repeating: "s", count: pad + 1)).json)
    #expect(Packet.read(file: file, worktreeId: wid) == .invalid("packet larger than 64 KB"))
}

@Test func theDefaultBriefingIsShorterThanTheFileCap() {
    let big = PacketRecord(worktree: "/w", worktreeId: wid, verifiedAt: 0, commit: "c", summary: String(repeating: "a", count: 60_000))
    let t = Packet.render(big, project: open, app: .claude, maxBytes: Policy.builtInDefault.packetMaxBytes)
    #expect(t.utf8.count <= 16384)
    #expect(t.hasSuffix(Packet.truncatedNote))
}

@Test func rendersWithTimeAndCommitForAllowedApps() {
    let t = Packet.render(rec, project: open, app: .codex, maxBytes: 65536)
    #expect(t.hasPrefix("AI Hub Take Over packet, verified 2023-11-14T22:13:20Z at commit abc1234."))
    #expect(t.contains("Remaining: 2 items."))
    #expect(t.hasSuffix("- item:1: login test fails on CI\n- test:last: npm test exit 1"))
}

@Test func restrictedProjectsAndDisallowedAppsGetMetadataOnly() {
    for (project, app) in [(ProjectEntry(root: "/r", access: "restricted", providers: [.claude]), App.claude),
                           (ProjectEntry(root: "/r", access: "internal", providers: [.claude]), App.codex)] {
        let t = Packet.render(rec, project: project, app: app, maxBytes: 65536)
        #expect(!t.contains("fix the login test"))
        #expect(t.contains("content is withheld"))
    }
}

@Test func largePacketsAreTruncatedOnACharacterBoundary() {
    let big = PacketRecord(worktree: "/w", worktreeId: wid, verifiedAt: 0, commit: "c", summary: String(repeating: "é", count: 40_000))
    let t = Packet.render(big, project: open, app: .claude, maxBytes: 65536)
    #expect(t.utf8.count <= 65536)
    #expect(t.hasSuffix(Packet.truncatedNote))
    #expect(String(validatingUTF8: t) != nil)
}

@Test func outputIsTheConfirmedHookSpecificOutputShape() throws {
    let out = Packet.output(event: "SessionStart", text: "hi \"there\"\n")
    #expect(String(decoding: out, as: UTF8.self) == #"{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":"hi \"there\"\n"}}"#)
    let d = try JSONSerialization.jsonObject(with: Data(out)) as! [String: [String: String]]
    #expect(d["hookSpecificOutput"]?["additionalContext"] == "hi \"there\"\n")
}
