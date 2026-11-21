// StaleTests.swift — Task 2.6 (decision 3): an edit of an existing file is allowed only when the session's recorded view
// has the file's current SHA-256; otherwise deny (`stale-not-read` / `stale-changed`) on every retry until a new recorded
// view matches. New files need no view. Files above the hash cap are compared by size + mtime (weaker; flagged).
import Darwin
import Foundation
import Testing
@testable import AIHubHookCore

private let now = 1_700_000_000_000
private let cap = 5 << 20

private struct Fixture {
    let dir = makeTempDir("aihub-stale")
    var seen: String { dir + "/hub/state/seen/" + String(repeating: "a", count: 64) + ".json" }
    var file: String { dir + "/repo/src/app.ts" }
    func check(_ files: [String]? = nil, maxBytes: Int = cap) throws -> StaleVerdict {
        try Stale.check(seenFile: seen, files: files ?? [file], cwd: "/", maxBytes: maxBytes)
    }
    func view(_ files: [String]? = nil, at: Int = now, maxBytes: Int = cap) throws {
        try Stale.record(seenFile: seen, files: files ?? [file], cwd: "/", nowMs: at, maxBytes: maxBytes)
    }
}

/// Sets a file's mtime to an exact second so size+mtime comparisons are deterministic.
private func setMtime(_ path: String, seconds: Int) {
    var times = [timespec(tv_sec: seconds, tv_nsec: 0), timespec(tv_sec: seconds, tv_nsec: 0)]
    #expect(utimensat(AT_FDCWD, path, &times, 0) == 0)
}

@Test func changedFileIsDeniedUntilARecordedReReadMatches() throws {
    let f = Fixture()
    writeFile(f.file, "v1\n")
    try f.view()
    #expect(try f.check() == .fresh)
    writeFile(f.file, "v2 from another agent\n")
    #expect(try f.check() == .changed(path: f.file))
    #expect(try f.check() == .changed(path: f.file), "a retry without a re-read is still denied (no deny-once)")
    try f.view(at: now + 1)                                  // the re-read is recorded
    #expect(try f.check() == .fresh)
}

@Test func anExistingFileWithNoRecordedReadIsDenied() throws {
    let f = Fixture()
    writeFile(f.file, "v1\n")
    #expect(try f.check() == .notRead(path: f.file))
    #expect(try f.check().reason == "stale-not-read")
    #expect(try f.check() == .notRead(path: f.file), "still denied on retry")
}

@Test func aFileTheEditCreatesNeedsNoView() throws {
    let f = Fixture()
    #expect(try f.check([f.dir + "/repo/new.ts"]) == .newFile)
    #expect(!(try f.check([f.dir + "/repo/new.ts"]).blocks))
}

@Test func oneUnreadFileAmongSeveralBlocksTheEdit() throws {
    let f = Fixture()
    let other = f.dir + "/repo/src/other.ts"
    writeFile(f.file, "v1\n")
    writeFile(other, "o1\n")
    try f.view([f.file])
    #expect(try f.check([f.file, other]) == .notRead(path: other))
    #expect(try f.check([f.file, f.dir + "/repo/new.ts"]) == .fresh)
}

@Test func aViewOfAnOlderVersionDoesNotCount() throws {
    let f = Fixture()
    writeFile(f.file, "v1\n")
    try f.view()
    writeFile(f.file, "v2\n")
    try f.view()                                             // view of v2
    writeFile(f.file, "v3\n")                                // changed again after that view
    #expect(try f.check().blocks)
}

@Test func sameSizeDifferentBytesIsDetected() throws {
    let f = Fixture()
    writeFile(f.file, "aaaa")
    try f.view()
    writeFile(f.file, "bbbb")
    #expect(try f.check() == .changed(path: f.file))
}

@Test func largeFilesAreComparedBySizeAndMtimeNeverHashed() throws {
    let f = Fixture()
    writeFile(f.file, String(repeating: "x", count: 100))
    setMtime(f.file, seconds: 1_700_000_000)
    try f.view(maxBytes: 50)
    #expect(Stale.load(f.seen)[f.file]?.sha256 == nil, "above the cap the view stores no hash")
    #expect(try f.check(maxBytes: 50) == .freshByStat)
    writeFile(f.file, String(repeating: "y", count: 100))   // same size, new bytes
    setMtime(f.file, seconds: 1_700_000_100)
    #expect(try f.check(maxBytes: 50) == .changed(path: f.file))
    writeFile(f.file, String(repeating: "z", count: 100))   // same size AND same mtime: the known blind spot
    setMtime(f.file, seconds: 1_700_000_000)
    #expect(try f.check(maxBytes: 50) == .freshByStat, "size+mtime evidence cannot see this change (documented risk)")
}

@Test func viewFileRoundTripsMtimeAsADecimalString() throws {
    let f = Fixture()
    writeFile(f.file, "v1\n")
    setMtime(f.file, seconds: 1_700_000_000)
    try f.view()
    let text = String(decoding: try FS.read(f.seen), as: UTF8.self)
    #expect(text.contains("\"mtimeNs\":\"1700000000000000000\""), "\(text)")
    #expect(Stale.load(f.seen)[f.file]?.mtimeNs == 1_700_000_000_000_000_000)
}

@Test func relativePathsUseTheCanonicalPath() throws {
    let f = Fixture()
    writeFile(f.file, "v1\n")
    try Stale.record(seenFile: f.seen, files: ["src/app.ts"], cwd: f.dir + "/repo", nowMs: now, maxBytes: cap)
    #expect(Array(Stale.load(f.seen).keys) == [f.file])
}

@Test func corruptSeenFileReadsAsNoViewSoTheEditIsDenied() throws {
    let f = Fixture()
    writeFile(f.seen, "{oops")
    writeFile(f.file, "v1\n")
    #expect(try f.check() == .notRead(path: f.file))
}

@Test func denyMessagesGiveReReadGuidance() {
    #expect(Stale.denyMessage(.notRead(path: "/r/a.ts")) == "AI Hub: this session has no recorded read of /r/a.ts. Read the current "
        + "file (Read tool, or cat / sed -n / head / tail / nl of this exact path as a single command), then retry the edit.")
    #expect(Stale.denyMessage(.changed(path: "/r/a.ts")).hasPrefix("AI Hub: /r/a.ts changed after this session last read it. Read"))
}

/// Plan review C1: the shell edits Codex makes name their files; the stale check and the clone run on them.
@Test func shellWriteTargetsAreNamedWhenLiteral() {
    let h = "/Users/fake", r = "/r"
    func t(_ c: String) -> [String] { Stale.shellWriteTargets(c, home: h, cwd: r).targets }
    func unnamed(_ c: String) -> Bool { Stale.shellWriteTargets(c, home: h, cwd: r).unnamed }
    #expect(t("echo y > src/app.ts") == ["/r/src/app.ts"])
    #expect(t("printf x >> a.txt 2>/dev/null") == ["/r/a.txt"])
    #expect(t("cat > f.ts <<EOF\nx\nEOF") == ["/r/f.ts"])
    #expect(t("sed -i '' 's/1/2/' src/app.ts") == ["/r/src/app.ts"])
    #expect(t("sed -i.bak -e 's/a/b/' a.ts b.ts") == ["/r/a.ts", "/r/b.ts"])
    #expect(t("perl -pi -e 's/a/b/' x.pl") == ["/r/x.pl"])
    #expect(t("tee -a log.txt out.txt") == ["/r/log.txt", "/r/out.txt"])
    #expect(t("cp new.ts src/app.ts") == ["/r/src/app.ts"])
    #expect(t("mv -f tmp ~/x.txt") == ["/Users/fake/x.txt"])
    #expect(t("dd if=/dev/zero of=disk.img bs=1 count=1") == ["/r/disk.img"])
    #expect(t("truncate -s 0 a.log") == ["/r/a.log"])
    #expect(t("ls > /dev/null") == [] && !unnamed("ls > /dev/null"))
    for c in ["python3 gen.py", "git commit -am x", "npm run build", "echo x > $OUT", "echo x > *.ts", "make", "cat $(ls) > a",
              "cd \"$D\" && sed -i '' 's/1/2/' app.ts", "bash script.sh"] {
        #expect(unnamed(c), "\(c)")
    }
}

/// Plan review R1: wrapped and cd-relative shell writes are named, never silently unchecked.
@Test func wrappedAndCdRelativeShellWritesAreNamed() {
    let h = "/Users/fake", r = "/r"
    func t(_ c: String) -> [String] { Stale.shellWriteTargets(c, home: h, cwd: r).targets }
    #expect(t("env FOO=1 sed -i '' 's/1/2/' src/app.ts") == ["/r/src/app.ts"])
    #expect(t("sudo tee src/app.ts") == ["/r/src/app.ts"])
    #expect(t("time sed -i 's/a/b/' src/app.ts") == ["/r/src/app.ts"])
    #expect(t("command sed -i 's/a/b/' src/app.ts") == ["/r/src/app.ts"])
    #expect(t("nohup tee src/app.ts") == ["/r/src/app.ts"])
    #expect(t("echo x | xargs sed -i 's/a/b/' src/app.ts") == ["/r/src/app.ts"])
    #expect(t("timeout 5 cp a src/app.ts") == ["/r/src/app.ts"])
    #expect(t("awk -i inplace '{print}' src/app.ts") == ["/r/src/app.ts"])
    #expect(t("bash -c \"sed -i 's/a/b/' src/app.ts\"") == ["/r/src/app.ts"])
    #expect(t("bundle exec sed -i 's/a/b/' src/app.ts") == ["/r/src/app.ts"])
    #expect(t("cd src && sed -i '' 's/1/2/' app.ts") == ["/r/src/app.ts"])
    #expect(t("cd /other; echo y > f.txt") == ["/other/f.txt"])
}

/// Plan review I2: parallel PostToolUse hooks of one session must not lose each other's views. A writer that cannot get
/// the lock within `lockWaitMs` records nothing and reports it (LockTimeout); what must never happen is a silent loss.
@Test func concurrentRecordsNeverLoseAViewSilently() throws {
    let f = Fixture()
    let files = (0..<20).map { f.dir + "/repo/f\($0).ts" }
    for p in files { writeFile(p, p) }
    final class Count: @unchecked Sendable { var timeouts = 0; let lock = NSLock() }
    let c = Count()
    DispatchQueue.concurrentPerform(iterations: 20) { k in
        do { try Stale.record(seenFile: f.seen, files: [files[k]], cwd: "/", nowMs: now + k, maxBytes: cap) } catch is Stale.LockTimeout {
            c.lock.lock(); c.timeouts += 1; c.lock.unlock()
        } catch { Issue.record("unexpected \(error)") }
    }
    #expect(Stale.load(f.seen).count + c.timeouts == 20, "recorded \(Stale.load(f.seen).count), timed out \(c.timeouts)")
    #expect(c.timeouts < 20, "the lock is not stuck")
}

@Test func recognisedShellReadsAreViewsAndOthersAreNot() {
    let h = "/Users/fake"
    #expect(Stale.shellReadPaths("cat src/app.ts", home: h) == ["src/app.ts"])
    #expect(Stale.shellReadPaths("head -n 50 src/app.ts", home: h) == ["src/app.ts"])
    #expect(Stale.shellReadPaths("tail -20 a.ts b.ts", home: h) == ["a.ts", "b.ts"])
    #expect(Stale.shellReadPaths("nl -ba src/app.ts", home: h) == ["src/app.ts"])
    #expect(Stale.shellReadPaths("sed -n '1,80p' src/app.ts", home: h) == ["src/app.ts"])
    #expect(Stale.shellReadPaths("sed -n -e '1p' src/app.ts", home: h) == ["src/app.ts"])
    #expect(Stale.shellReadPaths("cat ~/x.txt", home: h) == ["/Users/fake/x.txt"])
    for none in ["cat src/app.ts | grep x", "cat a && cat b", "sed -i 's/a/b/' a.ts", "sed 's/a/b/' a.ts", "cat $(ls)",
                 "cat *.ts", "grep x a.ts", "python3 -c \"open('a.ts')\"", "cat a.ts > b.ts", "bash -c 'cat a.ts'",
                 "rds-connect aicb-stage -c 'select 1'", "aws s3 cp s3://b/k a.ts"] {
        #expect(Stale.shellReadPaths(none, home: h).isEmpty, "\(none)")
    }
}
