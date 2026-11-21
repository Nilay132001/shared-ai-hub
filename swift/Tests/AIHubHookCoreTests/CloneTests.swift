// CloneTests.swift — Task 2.7: clone exists with identical bytes; O(1) on a 100 MB file (< 10 ms); secret files are
// never cloned and never hashed (size only); a new file is recorded as absent.
import Darwin
import Foundation
import Testing
@testable import AIHubHookCore

private func setup() -> (repo: String, dir: String) {
    let base = makeTempDir("aihub-clone")
    let repo = base + "/repo"
    try! FS.mkdirs(repo)
    return (repo, base + "/hub/clones/" + String(repeating: "b", count: 64) + "/" + IDs.ulid(nowMs: 1_700_000_000_000))
}

@Test func cloneHasIdenticalBytesAndAManifest() throws {
    let (repo, dir) = setup()
    writeFile(repo + "/src/app.ts", "export const x = 1\n")
    let r = try Clone.before(files: ["src/app.ts"], cwd: repo, dir: dir, secretPatterns: PathClass.defaultSecretPatterns)
    #expect(r.entries.count == 1 && r.entries[0].clone == "0" && !r.entries[0].secret)
    #expect(try FS.read(dir + "/0") == Array("export const x = 1\n".utf8))
    let m = try JSONSerialization.jsonObject(with: Data(try FS.read(dir + "/manifest.json"))) as! [String: Any]
    let files = m["files"] as! [[String: Any]]
    #expect(files[0]["path"] as? String == repo + "/src/app.ts")
    // editing the original later does not change the clone (copy-on-write)
    writeFile(repo + "/src/app.ts", "changed\n")
    #expect(try FS.read(dir + "/0") == Array("export const x = 1\n".utf8))
}

/// One 100 MB source shared by every test run (created once, reused while its size is right), so repeated `swift test`
/// runs do not leave a new 100 MB file each time (plan review I5). Its clones share its blocks (APFS copy-on-write).
func sharedBigFile() -> String {
    let path = (FS.realpath(NSTemporaryDirectory()) ?? "/private/tmp") + "/aihub-fixture-100mb.bin"
    if FS.fileSize(path) == 100 << 20 { return path }
    let tmp = path + ".\(getpid()).partial"
    let fd = open(tmp, O_WRONLY | O_CREAT | O_TRUNC, 0o600)
    var block = [UInt8](repeating: 0x5A, count: 1 << 20)
    for i in 0..<100 { block[0] = UInt8(i); _ = block.withUnsafeBytes { write(fd, $0.baseAddress!, $0.count) } }
    close(fd)
    rename(tmp, path)
    return path
}

@Test func cloneOf100MBIsConstantTime() throws {
    let big = sharedBigFile()
    var times: [Double] = []
    for _ in 0..<5 {
        let (repo, dir) = setup()
        let t0 = DispatchTime.now().uptimeNanoseconds
        let r = try Clone.before(files: [big], cwd: repo, dir: dir, secretPatterns: [])
        times.append(Double(DispatchTime.now().uptimeNanoseconds - t0) / 1e6)
        #expect(r.entries[0].clone == "0" && r.entries[0].size == 100 << 20)
        #expect(FS.fileSize(dir + "/0") == 100 << 20)
    }
    // median of 5 in a debug build under parallel tests: a loose bound that still rules out a byte copy (~50+ ms for
    // 100 MB); the 10 ms acceptance is measured by the release benchmark (Task 2.11)
    let median = times.sorted()[2]
    #expect(median < 50, "median clone \(median) ms of \(times)")
}

@Test func secretFilesAreNeverCloned() throws {
    let (repo, dir) = setup()
    writeFile(repo + "/.env", "K=fake-value\n")
    writeFile(repo + "/certs/x.pem", "fake pem\n")
    let r = try Clone.before(files: [".env", "certs/x.pem"], cwd: repo, dir: dir,
                             secretPatterns: PathClass.defaultSecretPatterns)
    #expect(r.entries.allSatisfy { $0.secret && $0.clone == nil && $0.size != nil })
    let names = try FileManager.default.contentsOfDirectory(atPath: dir)
    #expect(names == ["manifest.json"])
    let manifest = String(decoding: try FS.read(dir + "/manifest.json"), as: UTF8.self)
    #expect(!manifest.contains("fake-value") && !manifest.contains("fake pem"))
    // Nilay, 2026-11-13: "Store secret-file size only, not content hashes."
    #expect(!manifest.contains("sha256"), "no content hash of a secret file")
    #expect(!manifest.contains(FS.sha256Hex(Array("K=fake-value\n".utf8))))
    #expect(!manifest.contains(".env") && !manifest.contains("x.pem"), "secret paths are stored only as hashes")
    #expect(r.entries.allSatisfy { $0.path.hasPrefix("secret:") })
}

@Test func symlinkToASecretIsTreatedAsSecret() throws {
    let (repo, dir) = setup()
    writeFile(repo + "/.env", "K=V\n")
    #expect(symlink(repo + "/.env", repo + "/config.txt") == 0)
    let r = try Clone.before(files: ["config.txt"], cwd: repo, dir: dir, secretPatterns: PathClass.defaultSecretPatterns)
    #expect(r.entries[0].secret && r.entries[0].clone == nil)
}

@Test func newFilesAreRecordedAsAbsent() throws {
    let (repo, dir) = setup()
    let r = try Clone.before(files: ["src/new.ts"], cwd: repo, dir: dir, secretPatterns: [])
    #expect(r.entries[0].absent && r.entries[0].clone == nil)
}
