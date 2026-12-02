// HelperProcessTests.swift — M7 Task 7.1b: the real aihub-fswatch process against a temp tree. Burst of 10 000
// created files + 1 000 rewrites of one file: no crash, every file reported (or one whole-tree rescan), coalesced.
import Darwin
import Foundation
import Testing
import AIHubHookCore
@testable import AIHubFSWatchCore

private final class Helper: @unchecked Sendable {
    let p = Process()
    let inPipe = Pipe(), outPipe = Pipe(), errPipe = Pipe()
    private let lock = NSLock()
    private var buffer: [UInt8] = []
    private var lines: [[String: Any]] = []
    private(set) var badLines = 0

    init() throws {
        p.executableURL = URL(fileURLWithPath: repoRoot + "/swift/.build/debug/aihub-fswatch")
        p.standardInput = inPipe; p.standardOutput = outPipe; p.standardError = errPipe
        outPipe.fileHandleForReading.readabilityHandler = { [weak self] h in self?.take(Array(h.availableData)) }
        try p.run()
    }
    private func take(_ data: [UInt8]) {
        lock.lock(); defer { lock.unlock() }
        buffer += data
        while let nl = buffer.firstIndex(of: 10) {
            let line = Array(buffer[...nl]); buffer.removeSubrange(...nl)
            guard Frame.decode(line: line) == .ok, let tab = line.lastIndex(of: 9),
                  let o = try? JSONSerialization.jsonObject(with: Data(line[..<tab])) as? [String: Any] else { badLines += 1; continue }
            lines.append(o)
        }
    }
    var messages: [[String: Any]] { lock.lock(); defer { lock.unlock() }; return lines }
    func send(_ json: String) { inPipe.fileHandleForWriting.write(Data(Frame.encode(json: Array(json.utf8)))) }
    func waitFor(_ timeout: Double, _ cond: ([[String: Any]]) -> Bool) -> Bool {
        let end = Date().addingTimeInterval(timeout)
        while Date() < end { if cond(messages) { return true }; usleep(50_000) }
        return cond(messages)
    }
}

private func tempRoot() -> String {
    let base = NSTemporaryDirectory() + "aihub-fswatch-\(getpid())-\(UInt32.random(in: 0...UInt32.max))"
    try! FileManager.default.createDirectory(atPath: base, withIntermediateDirectories: true)
    // realpath(3), not URL.resolvingSymlinksInPath (which strips "/private" and so is not canonical)
    let r = realpath(base, nil)!; defer { free(r) }
    return String(cString: r)
}

@Test(.timeLimit(.minutes(2))) func burstOfFiveThousandFilesIsDeliveredInFullAndCoalesced() throws {
    // 5 001 distinct paths stay under the 10 000-path flush limit, so the helper must deliver every one (no overflow
    // allowed here); 1 000 rewrites of one file must collapse into a few entries.
    let root = tempRoot()
    let wid = worktreeIdOf(canonicalRoot: root)
    let h = try Helper()
    #expect(h.waitFor(5) { $0.contains { $0["t"] as? String == "hello" } })
    h.send("{\"v\":1,\"t\":\"watch\",\"worktree\":\"\(wid)\",\"root\":\"\(root)\",\"sinceEventId\":null}")
    #expect(h.waitFor(5) { $0.contains { $0["t"] as? String == "watching" && $0["deviceUuid"] is String } })
    usleep(300_000)
    try FileManager.default.createDirectory(atPath: root + "/d", withIntermediateDirectories: true)
    for i in 0..<5_000 { FileManager.default.createFile(atPath: root + "/d/f\(i)", contents: Data("x".utf8)) }
    for i in 0..<1_000 { try Data("v\(i)".utf8).write(to: URL(fileURLWithPath: root + "/hot.txt")) }

    // FSEvents itself may coalesce a burst into MustScanSubDirs (or drop events): the helper must then send a rescan
    // covering the files. What it must NOT do is overflow (5 001 < 10 000) or lose a file without any rescan.
    func reported(_ ms: [[String: Any]]) -> (paths: Set<String>, hot: Int, overflow: Bool, coveredDirs: Set<String>, reasons: [String]) {
        var s = Set<String>(), hot = 0, overflow = false, dirs = Set<String>(), reasons: [String] = []
        for m in ms {
            if m["t"] as? String == "must-rescan" {
                reasons.append("\(m["reason"] ?? "?"):\(m["path"] ?? "?")")
                if m["reason"] as? String == "overflow" { overflow = true }
                dirs.insert(m["path"] as? String ?? "")
            }
            for c in (m["changes"] as? [[String: Any]]) ?? [] { let p = c["path"] as! String; s.insert(p); if p == "hot.txt" { hot += 1 } }
        }
        return (s, hot, overflow, dirs, reasons)
    }
    func covered(_ r: (paths: Set<String>, hot: Int, overflow: Bool, coveredDirs: Set<String>, reasons: [String])) -> Bool {
        r.coveredDirs.contains("") || r.coveredDirs.contains("d") || (0..<5_000).allSatisfy { r.paths.contains("d/f\($0)") }
    }
    #expect(h.waitFor(60) { ms in let r = reported(ms); return covered(r) && (r.hot > 0 || r.coveredDirs.contains("")) })
    #expect(h.p.isRunning)
    let r = reported(h.messages)
    #expect(!r.overflow, "5 001 paths must not overflow; rescans seen: \(r.reasons)")
    #expect(covered(r), "every file reported or covered by a rescan; rescans seen: \(r.reasons)")
    #expect(r.hot <= 10, "1 000 rewrites of one file are coalesced into a few batch entries, got \(r.hot)")
    let seqs = h.messages.filter { ($0["worktree"] as? String) == wid }.compactMap { $0["seq"] as? Int }
    #expect(seqs == Array(1...max(1, seqs.count)).prefix(seqs.count).map { $0 })
    #expect(h.badLines == 0)
    for m in h.messages { for c in (m["changes"] as? [[String: Any]]) ?? [] { #expect(Set(c.keys) == ["path", "flags"]) } }
    h.send("{\"v\":1,\"t\":\"shutdown\"}")
    #expect(h.waitFor(10) { $0.contains { $0["t"] as? String == "bye" } })
    h.p.waitUntilExit()
    #expect(h.p.terminationStatus == 0)
}

private final class Sink: @unchecked Sendable {
    private let lock = NSLock(); private var lines: [[String: Any]] = []
    func add(_ bytes: [UInt8]) {
        guard let tab = bytes.lastIndex(of: 9), let o = try? JSONSerialization.jsonObject(with: Data(bytes[..<tab])) as? [String: Any] else { return }
        lock.lock(); lines.append(o); lock.unlock()
    }
    var all: [[String: Any]] { lock.lock(); defer { lock.unlock() }; return lines }
    func waitFor(_ t: Double, _ f: ([[String: Any]]) -> Bool) -> Bool {
        let end = Date().addingTimeInterval(t); while Date() < end { if f(all) { return true }; usleep(50_000) }; return f(all)
    }
}

@Test(.timeLimit(.minutes(1))) func overflowingTheFlushLimitWithRealFSEventsSendsOneWholeTreeRescan() throws {
    // Same code path as > 10 000 paths, with the limit lowered to 100 so FSEvents reliably exceeds it in one flush.
    let root = tempRoot(), wid = worktreeIdOf(canonicalRoot: root), sink = Sink()
    let w = Watcher(flushMs: 2_000, maxFlushPaths: 100, emit: { sink.add($0) })
    w.start()
    w.handle(line: Frame.encode(json: Array("{\"v\":1,\"t\":\"watch\",\"worktree\":\"\(wid)\",\"root\":\"\(root)\",\"sinceEventId\":null}".utf8)))
    usleep(300_000)
    for i in 0..<500 { FileManager.default.createFile(atPath: root + "/g\(i)", contents: Data("x".utf8)) }
    #expect(sink.waitFor(10) { $0.contains { $0["t"] as? String == "must-rescan" && $0["reason"] as? String == "overflow" && $0["path"] as? String == "" } })
    w.shutdown()
    #expect(sink.all.last?["t"] as? String == "bye")
}

@Test(.timeLimit(.minutes(1))) func resumingFromAnEventIdNewerThanTheVolumeSendsAHistoryGapRescan() throws {
    let root = tempRoot(), wid = worktreeIdOf(canonicalRoot: root), sink = Sink()
    let w = Watcher(flushMs: 200, emit: { sink.add($0) })
    w.start()
    w.handle(line: Frame.encode(json: Array("{\"v\":1,\"t\":\"watch\",\"worktree\":\"\(wid)\",\"root\":\"\(root)\",\"sinceEventId\":\"18446744073709551000\"}".utf8)))
    #expect(sink.waitFor(5) { $0.contains { $0["t"] as? String == "must-rescan" && $0["reason"] as? String == "history-done-gap" } })
    let watching = sink.all.first { $0["t"] as? String == "watching" }
    #expect(watching?["deviceUuid"] is String)
    #expect(UInt64(watching?["currentEventId"] as? String ?? "") ?? UInt64.max < 18446744073709551000)
    w.shutdown()
}

@Test(.timeLimit(.minutes(1))) func badCommandsAreAnsweredAndEofShutsDown() throws {
    let h = try Helper()
    h.inPipe.fileHandleForWriting.write(Data("not a frame\n".utf8))
    h.send("{\"v\":1,\"t\":\"watch\",\"worktree\":\"\(String(repeating: "0", count: 64))\",\"root\":\"/nonexistent-aihub-root\",\"sinceEventId\":null}")
    let root = tempRoot()
    h.send("{\"v\":1,\"t\":\"watch\",\"worktree\":\"\(String(repeating: "0", count: 64))\",\"root\":\"\(root)\",\"sinceEventId\":null}")
    #expect(h.waitFor(5) { ms in ms.filter { $0["t"] as? String == "error" }.count == 3 })
    let codes = h.messages.filter { $0["t"] as? String == "error" }.compactMap { $0["code"] as? String }
    #expect(codes == ["bad-command", "root-missing", "bad-command"])
    try h.inPipe.fileHandleForWriting.close()
    h.p.waitUntilExit()
    #expect(h.p.terminationStatus == 0)
    #expect(h.messages.last?["t"] as? String == "bye")
}

@Test(.timeLimit(.minutes(1))) func gitMetadataIsReportedAndObjectsAreDropped() throws {
    let root = tempRoot()
    try FileManager.default.createDirectory(atPath: root + "/.git/refs/heads", withIntermediateDirectories: true)
    try FileManager.default.createDirectory(atPath: root + "/.git/objects/ab", withIntermediateDirectories: true)
    let wid = worktreeIdOf(canonicalRoot: root)
    let h = try Helper()
    h.send("{\"v\":1,\"t\":\"watch\",\"worktree\":\"\(wid)\",\"root\":\"\(root)\",\"sinceEventId\":null}")
    usleep(500_000)
    try Data("ref: refs/heads/x\n".utf8).write(to: URL(fileURLWithPath: root + "/.git/HEAD"))
    try Data("0".utf8).write(to: URL(fileURLWithPath: root + "/.git/refs/heads/x"))
    try Data("o".utf8).write(to: URL(fileURLWithPath: root + "/.git/objects/ab/cd"))
    try Data("w".utf8).write(to: URL(fileURLWithPath: root + "/work.txt"))
    func paths() -> [String: [String]] {
        var d: [String: [String]] = [:]
        for m in h.messages { for c in (m["changes"] as? [[String: Any]]) ?? [] { d[c["path"] as! String] = c["flags"] as? [String] } }
        return d
    }
    #expect(h.waitFor(10) { _ in let p = paths(); return p[".git/HEAD"] != nil && p[".git/refs/heads/x"] != nil && p["work.txt"] != nil })
    let p = paths()
    #expect(p[".git/HEAD"]?.contains("git-meta") == true)
    #expect(p["work.txt"]?.contains("git-meta") == false)
    #expect(p[".git/objects/ab/cd"] == nil)
    h.send("{\"v\":1,\"t\":\"shutdown\"}")
    h.p.waitUntilExit()
}

// Review M5: a re-watch continues the seq (no false seq gap); a resume never re-delivers events at or before sinceEventId.
@Test(.timeLimit(.minutes(1))) func reWatchContinuesTheSeqAndResumeDropsTheBoundaryEvent() throws {
    let root = tempRoot(), wid = worktreeIdOf(canonicalRoot: root), sink = Sink()
    let w = Watcher(flushMs: 200, emit: { sink.add($0) })
    w.start()
    func watch(_ since: String?) {
        let s = since.map { "\"\($0)\"" } ?? "null"
        w.handle(line: Frame.encode(json: Array("{\"v\":1,\"t\":\"watch\",\"worktree\":\"\(wid)\",\"root\":\"\(root)\",\"sinceEventId\":\(s)}".utf8)))
    }
    func batches() -> [[String: Any]] { sink.all.filter { $0["t"] as? String == "batch" } }
    func has(_ p: String, in bs: [[String: Any]]) -> Bool { bs.contains { (($0["changes"] as? [[String: Any]]) ?? []).contains { $0["path"] as? String == p } } }
    watch(nil)
    usleep(300_000)
    FileManager.default.createFile(atPath: root + "/one", contents: Data("1".utf8))
    #expect(sink.waitFor(10) { _ in has("one", in: batches()) })
    let first = batches().last!
    let to = first["eventIdTo"] as! String
    let n = batches().count
    watch(to)                                         // re-watch of a watched worktree, resuming from the last batch
    usleep(1_500_000)
    #expect(!has("one", in: Array(batches().dropFirst(n))), "the boundary event is not re-delivered")
    FileManager.default.createFile(atPath: root + "/two", contents: Data("2".utf8))
    #expect(sink.waitFor(10) { _ in has("two", in: batches()) })
    let seqs = sink.all.compactMap { m -> Int? in ["batch", "must-rescan"].contains(m["t"] as? String ?? "") ? (m["seq"] as? Int) : nil }
    #expect(seqs == Array(1...seqs.count), "seq continues across the re-watch: \(seqs)")
    w.shutdown()
}
