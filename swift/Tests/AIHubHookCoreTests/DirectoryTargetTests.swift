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
