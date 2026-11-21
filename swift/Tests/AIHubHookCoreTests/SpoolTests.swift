// SpoolTests.swift — Task 2.8: byte-identical lines (vector), 50 concurrent processes never interleave, ENOSPC and short
// writes are reported and never crash or block (injected writer; a real full disk needs Nilay's disk image — not run).
import Darwin
import Foundation
import Testing
@testable import AIHubHookCore

private struct HubEventVector: Decodable {
    struct Session: Decodable { let app: String; let sessionId: String; let transcriptPath: String? }
    struct Hook: Decodable { let pid: Int; let durMs: Int }
    struct Agent: Decodable { let pid: Int; let startMs: Int }
    struct Event: Decodable {
        let id: String; let at: Int; let app: String; let session: Session; let event: String; let worktree: String?
        let cwd: String; let tool: String?; let shape: [String]; let decision: String; let reason: String?
        let paths: [String]; let clone: String?; let flags: [String]; let hook: Hook; let agent: Agent?
    }
    let event: Event
    let line: String
}

@Test func spoolLinesMatchTheTypeScriptVector() throws {
    for v in try Repo.decode([HubEventVector].self, "testdata/vectors/hubevent.json") {
        let e = v.event
        let rec = HubEventRecord(id: e.id, at: e.at, app: App(rawValue: e.app)!, sessionId: e.session.sessionId,
                                 transcriptPath: e.session.transcriptPath, event: e.event, worktree: e.worktree, cwd: e.cwd,
                                 tool: e.tool, shape: e.shape, decision: e.decision, reason: e.reason, paths: e.paths,
                                 clone: e.clone, flags: e.flags, pid: e.hook.pid, durMs: e.hook.durMs,
                                 agent: e.agent.map { AgentProcess(pid: $0.pid, startMs: $0.startMs) })
        #expect(rec.line == Array(v.line.utf8))
        #expect(Frame.decode(line: rec.line) == .ok)
    }
}

private func sample(_ n: Int) -> HubEventRecord {
    HubEventRecord(id: "e\(n)", at: n, app: .codex, sessionId: "s", transcriptPath: nil, event: "Stop", worktree: nil, cwd: "/",
                   tool: nil, shape: [], decision: "allow", reason: nil, paths: [], clone: nil, flags: [], pid: 1, durMs: 0)
}

@Test func appendCreatesTheSpoolDirectoryAndFileWithOwnerOnlyMode() throws {
    let p = HubPaths(home: makeTempDir("aihub-spool"))
    #expect(Spool.append(sample(1).line, file: p.spoolFile) == .appended)
    #expect(Spool.append(sample(2).line, file: p.spoolFile) == .appended)
    let lines = try FS.read(p.spoolFile).split(separator: UInt8(ascii: "\n")).map(Array.init)
    #expect(lines.count == 2 && lines.allSatisfy { Frame.decode(line: $0) == .ok })
    var st = stat()
    #expect(stat(p.spoolFile, &st) == 0 && (st.st_mode & 0o777) == 0o600)
}

private struct FailingWriter: SpoolWriter {
    let code: Int32
    func write(fd: Int32, bytes: [UInt8]) -> Int { -Int(code) }
}

private final class ShortWriter: SpoolWriter {
    var calls: [[UInt8]] = []
    func write(fd: Int32, bytes: [UInt8]) -> Int {
        calls.append(bytes)
        let n = calls.count == 1 ? bytes.count / 2 : bytes.count
        return bytes.withUnsafeBytes { Darwin.write(fd, $0.baseAddress, n) }
    }
}

@Test func enospcIsReportedNotThrown() {
    let p = HubPaths(home: makeTempDir("aihub-spool"))
    let r = Spool.append(sample(1).line, file: p.spoolFile, writer: FailingWriter(code: ENOSPC))
    #expect(r == .failed(errno: ENOSPC))
    #expect(r.note == "spool append failed (ENOSPC); event not recorded")
}

@Test func shortWriteIsTerminatedSoTheNextLineStaysValid() throws {
    let p = HubPaths(home: makeTempDir("aihub-spool"))
    let w = ShortWriter()
    #expect(Spool.append(sample(1).line, file: p.spoolFile, writer: w) == .short(written: sample(1).line.count / 2))
    #expect(Spool.append(sample(2).line, file: p.spoolFile) == .appended)
    let lines = try FS.read(p.spoolFile).split(separator: UInt8(ascii: "\n")).map(Array.init)
    #expect(lines.count == 2)
    #expect(Frame.decode(line: lines[0]) != .ok)        // the partial line is quarantined by the reader
    #expect(Frame.decode(line: lines[1]) == .ok)        // and the next event is intact
}

@Test func unwritableSpoolIsReported() {
    let home = makeTempDir("aihub-spool")
    writeFile(home + "/spool", "a file where the directory should be")
    let r = Spool.append(sample(1).line, file: HubPaths(home: home).spoolFile)
    guard case .failed = r else { Issue.record("expected failure, got \(r)"); return }
}

/// Security review I10: a FIFO or a symlink planted at the spool path is never opened for writing (no hang, no redirect).
@Test func aFifoOrSymlinkAtTheSpoolPathIsRefused() throws {
    let fifoHome = makeTempDir("aihub-spool")
    let p = HubPaths(home: fifoHome)
    try FS.mkdirs(p.spool)
    #expect(mkfifo(p.spoolFile, 0o600) == 0)
    guard case .failed = Spool.append(sample(1).line, file: p.spoolFile) else { Issue.record("FIFO accepted"); return }
    let linkHome = makeTempDir("aihub-spool")
    let q = HubPaths(home: linkHome)
    try FS.mkdirs(q.spool)
    writeFile(linkHome + "/elsewhere.txt", "")
    #expect(symlink(linkHome + "/elsewhere.txt", q.spoolFile) == 0)
    guard case .failed(let e) = Spool.append(sample(1).line, file: q.spoolFile) else { Issue.record("symlink followed"); return }
    #expect(e == ELOOP)
    #expect(try FS.read(linkHome + "/elsewhere.txt").isEmpty)
}

@Test func fiftyConcurrentProcessesNeverInterleave() throws {
    let home = makeTempDir("aihub-spool-50")
    let tool = builtProduct("aihub-spool-stress")
    #expect(FS.exists(tool), "build the package first (swift build)")
    let perProcess = 40
    let procs = (0..<50).compactMap { k in
        spawn(tool, ["--home", home, "--count", String(perProcess), "--bytes", "4096", "--tag", "p\(k)"], env: [:])
    }
    #expect(procs.count == 50)
    for p in procs { #expect(wait(p).status == 0) }
    let lines = try FS.read(HubPaths(home: home).spoolFile, limit: 64 << 20).split(separator: UInt8(ascii: "\n"), omittingEmptySubsequences: false)
    let nonEmpty = lines.filter { !$0.isEmpty }.map(Array.init)
    #expect(nonEmpty.count == 50 * perProcess)
    #expect(nonEmpty.allSatisfy { Frame.decode(line: $0) == .ok }, "0 interleaved or corrupt lines")
    var perTag: [String: Int] = [:]
    for line in nonEmpty {
        let json = line[..<line.lastIndex(of: UInt8(ascii: "\t"))!]
        let o = try JSONSerialization.jsonObject(with: Data(json)) as! [String: Any]
        perTag[(o["session"] as! [String: Any])["sessionId"] as! String, default: 0] += 1
    }
    #expect(perTag.count == 50 && perTag.values.allSatisfy { $0 == perProcess })
}
