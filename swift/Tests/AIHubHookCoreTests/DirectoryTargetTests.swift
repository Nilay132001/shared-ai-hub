// DirectoryTargetTests.swift — review S2 C1/M3: a directory is never cloned (clonefile(2) would copy the whole tree,
// secret files included); `cp`/`mv`/`install`/`ln` into a directory target the files that get written inside it.
import Darwin
import Foundation
import Testing
@testable import AIHubHookCore

@Test func fileSizeIsForRegularFilesOnly() {
    let d = makeTempDir("aihub-dirsize")
    writeFile(d + "/f", "abc")
    #expect(FS.fileSize(d + "/f") == 3)
    #expect(FS.fileSize(d) == nil)
}

@Test func aDirectoryIsNeverClonedAndIsRecordedAsSkipped() throws {
    let base = makeTempDir("aihub-dirclone")
    writeFile(base + "/repo/src/.env", "SECRETVAL\n")
    let dir = base + "/hub/clones/" + String(repeating: "c", count: 64) + "/" + IDs.ulid(nowMs: 1_700_000_000_000)
    let r = try Clone.before(files: [base + "/repo/src"], cwd: base, dir: dir, secretPatterns: PathClass.defaultSecretPatterns)
    #expect(r.entries.count == 1 && r.entries[0].clone == nil && r.entries[0].skipped != nil && !r.entries[0].absent)
    #expect(!FS.exists(dir + "/0"))
}

private func command(_ c: String) -> (inout [String: Any]) -> Void {
    { d in d["tool_input"] = ["command": c] }
}

private func filesUnder(_ root: String) -> [String] {
    (FileManager.default.enumerator(atPath: root)?.allObjects as? [String]) ?? []
}

@Test func cpIntoADirectoryWithASecretClonesNothingFromTheDirectory() throws {
    let lab = HookLab()
    writeFile(lab.repo + "/src/.env", "SECRETVAL\n")
    writeFile(lab.repo + "/new.txt", "n\n")
    let r = lab.hook("codex", "PreToolUse", lab.payload("codex/PreToolUse.Bash.json", command("cp new.txt src")))
    #expect(r.status == 0, "\(r.stderrText)")
    for f in filesUnder(lab.hub + "/clones") {
        #expect(!f.hasSuffix(".env"), "\(f)")
        if f != "." , let b = try? FS.read(lab.hub + "/clones/" + f) { #expect(!String(decoding: b, as: UTF8.self).contains("SECRETVAL")) }
    }
}

@Test func cpIntoADirectoryChecksTheFileItOverwrites() {
    let lab = HookLab()
    writeFile(lab.repo + "/new.txt", "n\n")
    writeFile(lab.repo + "/src/new.txt", "old\n")
    let r = lab.hook("codex", "PreToolUse", lab.payload("codex/PreToolUse.Bash.json", command("cp new.txt src")))
    #expect(r.status == 2 && r.stderrText.contains("src/new.txt"), "\(r.stderrText)")
}

// coordinator re-review: a path swapped from a regular file to a directory between the check and the clone is never cloned
@Test func aFileSwappedForADirectoryAfterTheCheckIsNotCloned() throws {
    let base = makeTempDir("aihub-toctou")
    writeFile(base + "/repo/f.txt", "x\n")
    writeFile(base + "/swap/.env", "SECRETVAL\n")
    let dir = base + "/hub/clones/" + String(repeating: "c", count: 64) + "/" + IDs.ulid(nowMs: 1_700_000_000_000)
    let r = try Clone.$afterCheckForTesting.withValue({ p in
        _ = rename(p, base + "/old.txt")
        _ = rename(base + "/swap", p)
    }) {
        try Clone.before(files: [base + "/repo/f.txt"], cwd: base, dir: dir, secretPatterns: PathClass.defaultSecretPatterns)
    }
    #expect(filesUnder(dir).allSatisfy { !$0.hasSuffix(".env") }, "\(filesUnder(dir))")
    #expect(r.entries[0].clone == nil || FS.isRegularFile(dir + "/" + r.entries[0].clone!))
}

// a symlink to a directory as the target is skipped, not followed into a tree clone
@Test func aSymlinkedDirectoryTargetIsNotCloned() throws {
    let lab = HookLab()
    writeFile(lab.repo + "/real/.env", "SECRETVAL\n")
    #expect(symlink(lab.repo + "/real", lab.repo + "/link") == 0)
    let r = lab.hook("codex", "PreToolUse", lab.payload("codex/PreToolUse.Bash.json", command("echo hi > link")))
    #expect(r.status == 0, "\(r.stderrText)")
    for f in filesUnder(lab.hub + "/clones") { #expect(!f.hasSuffix(".env"), "\(f)") }
}

// a redirect into a directory clones nothing from the directory
@Test func aRedirectIntoADirectoryClonesNothing() throws {
    let lab = HookLab()
    writeFile(lab.repo + "/src/.env", "SECRETVAL\n")
    for c in ["echo hi > src", "echo hi >> src/", "echo hi | tee src"] {
        let r = lab.hook("codex", "PreToolUse", lab.payload("codex/PreToolUse.Bash.json", command(c)))
        #expect(r.status == 0, "\(c): \(r.stderrText)")
    }
    for f in filesUnder(lab.hub + "/clones") { #expect(!f.hasSuffix(".env"), "\(f)") }
}
