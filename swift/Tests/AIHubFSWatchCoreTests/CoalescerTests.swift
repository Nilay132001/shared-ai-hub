// CoalescerTests.swift — M7 Task 7.1a: path rules, flag mapping, coalescing, overflow, splitting, seq.
import Testing
import AIHubHookCore
@testable import AIHubFSWatchCore

private let root = "/Users/fake/dev/lab-repo"
private let B = FSEventBits.self
private func batches(_ ms: [FSMessage]) -> [(seq: Int, changes: [FSChange], part: Int, parts: Int, coalesced: Int)] {
    ms.compactMap { if case let .batch(_, seq, _, _, _, c, co, p, ps) = $0 { return (seq, c, p, ps, co) }; return nil }
}

@Test func pathRules() {
    #expect(PathRules.classify(root: root, absolute: root + "/src/a.ts") == .path("src/a.ts", gitMeta: false))
    #expect(PathRules.classify(root: root, absolute: root) == .drop)
    #expect(PathRules.classify(root: root, absolute: "/Users/fake/dev/lab-repo2/x") == .outside)
    #expect(PathRules.classify(root: root, absolute: root + "/.git/HEAD") == .path(".git/HEAD", gitMeta: true))
    #expect(PathRules.classify(root: root, absolute: root + "/.git/index") == .path(".git/index", gitMeta: true))
    #expect(PathRules.classify(root: root, absolute: root + "/.git/packed-refs") == .path(".git/packed-refs", gitMeta: true))
    #expect(PathRules.classify(root: root, absolute: root + "/.git/refs/heads/main") == .path(".git/refs/heads/main", gitMeta: true))
    #expect(PathRules.classify(root: root, absolute: root + "/.git/refs") == .drop)
    #expect(PathRules.classify(root: root, absolute: root + "/.git/objects/ab/cdef") == .drop)
    #expect(PathRules.classify(root: root, absolute: root + "/.git/index.lock") == .drop)
    #expect(PathRules.classify(root: root, absolute: root + "/.git") == .drop)
    #expect(PathRules.classify(root: root, absolute: root + "/.gitignore") == .path(".gitignore", gitMeta: false))
    #expect(PathRules.classify(root: root, absolute: root + "/" + String(repeating: "x", count: 1025)) == .tooLong)
}

@Test func flagMapping() {
    #expect(FlagMap.flags(B.itemCreated | B.itemModified | B.itemIsFile) == [.created, .modified, .isFile])
    #expect(FlagMap.flags(B.itemFinderInfoMod) == [.xattr])
    #expect(FlagMap.flags(B.itemRenamed | B.itemIsSymlink | B.itemChangeOwner | B.itemInodeMetaMod) == [.renamed, .isSymlink, .owner, .inodeMeta])
    #expect(FlagMap.rescan(B.mustScanSubDirs | B.userDropped) == .userDropped)
    #expect(FlagMap.rescan(B.rootChanged) == .rootChanged)
    #expect(FlagMap.rescan(B.itemModified) == nil)
}

@Test func coalescesRepeatedEventsIntoOneEntryWithMergedFlags() {
    let c = Coalescer(worktree: "w", root: root)
    for i in 0..<100 { c.add(path: root + "/a.txt", rawFlags: B.itemModified | B.itemIsFile, eventId: UInt64(10 + i)) }
    c.add(path: root + "/a.txt", rawFlags: B.itemCreated | B.itemIsFile, eventId: 200)
    c.add(path: root + "/.git/objects/x", rawFlags: B.itemCreated, eventId: 201)
    let out = batches(c.flush(nowMs: 5))
    #expect(out.count == 1)
    #expect(out[0].changes == [FSChange(path: "a.txt", flags: [.created, .modified, .isFile])])
    #expect(out[0].coalesced == 102)
    #expect(c.dropped == 1)
    #expect(c.flush(nowMs: 6).isEmpty)
}

@Test func sortsByUtf8BytesAndSplitsIntoPartsWithTheirOwnSeq() {
    let c = Coalescer(worktree: "w", root: root)
    for i in (0..<2_500).reversed() { c.add(path: root + "/f\(i)", rawFlags: B.itemCreated, eventId: UInt64(i + 1)) }
    let ms = c.flush(nowMs: 1)
    let b = batches(ms)
    #expect(b.map(\.seq) == [1, 2, 3])
    #expect(b.map(\.parts) == [3, 3, 3])
    #expect(b.map(\.changes.count) == [1_000, 1_000, 500])
    let all = b.flatMap(\.changes).map(\.path)
    #expect(all == all.sorted { Array($0.utf8).lexicographicallyPrecedes(Array($1.utf8)) })
    #expect(Set(all).count == 2_500)
    if case let .batch(_, _, from, to, _, _, _, _, _) = ms[0] { #expect(from == 2_500 && to == 2_500) }   // first seen / max id
}

@Test func moreThanTenThousandPathsBecomeOneOverflowRescan() {
    let c = Coalescer(worktree: "w", root: root)
    for i in 0..<10_001 { c.add(path: root + "/f\(i)", rawFlags: B.itemCreated, eventId: UInt64(i + 1)) }
    #expect(c.flush(nowMs: 1) == [.mustRescan(worktree: "w", seq: 1, path: "", reason: .overflow, eventIdTo: 10_001)])
    let d = Coalescer(worktree: "w", root: root)
    for i in 0..<10_000 { d.add(path: root + "/f\(i)", rawFlags: B.itemCreated, eventId: UInt64(i + 1)) }
    #expect(batches(d.flush(nowMs: 1)).count == 10)
}

@Test func streamConditionsBecomeRescansBeforeBatches() {
    let c = Coalescer(worktree: "w", root: root)
    c.add(path: root + "/a", rawFlags: B.itemModified, eventId: 1)
    c.add(path: root + "/build/out", rawFlags: B.mustScanSubDirs, eventId: 2)
    c.add(path: root, rawFlags: B.kernelDropped, eventId: 3)
    c.add(path: root, rawFlags: B.historyDone, eventId: 4)
    let ms = c.flush(nowMs: 9)
    #expect(ms.count == 3)
    #expect(ms[0] == .mustRescan(worktree: "w", seq: 1, path: "build/out", reason: .mustScanSubdirs, eventIdTo: 4))
    #expect(ms[1] == .mustRescan(worktree: "w", seq: 2, path: "", reason: .kernelDropped, eventIdTo: 4))
    #expect(batches([ms[2]]).first?.seq == 3)
}

@Test func tooLongPathOverflowsTheFlush() {
    let c = Coalescer(worktree: "w", root: root)
    c.add(path: root + "/ok", rawFlags: B.itemModified, eventId: 1)
    c.add(path: root + "/" + String(repeating: "y", count: 2_000), rawFlags: B.itemModified, eventId: 2)
    #expect(c.flush(nowMs: 1) == [.mustRescan(worktree: "w", seq: 1, path: "", reason: .overflow, eventIdTo: 2)])
}

@Test func everyBatchLineStaysUnderOneMiB() {
    let c = Coalescer(worktree: String(repeating: "a", count: 64), root: root)
    for i in 0..<10_000 { c.add(path: root + "/" + String(repeating: "p", count: 1_000) + "\(i)", rawFlags: 0x1F_FF00, eventId: UInt64(i)) }
    for m in c.flush(nowMs: 1) { #expect(m.line.count < FSWatchLimits.maxLineBytes) }
}
