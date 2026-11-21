// EditGateTests.swift — Task 2.10: the gate denies, then allows once a verification is recorded for that session — in the
// worktree it was granted for and under the lease it was granted with (amendment 2026-11-13, M9 review I4).
import Testing
@testable import AIHubHookCore

private let w1 = String(repeating: "1", count: 64)
private let w2 = String(repeating: "2", count: 64)

private func lease(_ app: App, _ session: String, worktree: String = w1, acquiredAt: Int = 1_000) -> LeaseRecord {
    LeaseRecord(worktree: "/r", worktreeId: worktree, app: app, sessionId: session, acquiredAt: acquiredAt,
                heartbeatAt: acquiredAt, expiresAt: acquiredAt + 3_600_000)
}

private func record(_ app: App, _ session: String, worktree: String = w1, epoch: Int = 1_000, via: String = "takeover_task") -> [UInt8] {
    VerifiedRecord(app: app, sessionId: session, worktreeId: worktree, leaseAcquiredAt: epoch, at: 1, via: via).json
}

@Test func gateDeniesThenAllowsAfterVerification() {
    let p = HubPaths(home: makeTempDir("aihub-gate"))
    let file = p.verifiedFile(sessionKey: IDs.sessionKey(app: .claude, sessionId: "s-1")!)!
    let own = lease(.claude, "s-1")
    #expect(EditGate.check(verifiedFile: file, app: .claude, sessionId: "s-1", worktreeId: w1, lease: own, enabled: true)
            == .unverified("no verification recorded"))
    writeBytes(file, record(.claude, "s-1"))
    #expect(EditGate.check(verifiedFile: file, app: .claude, sessionId: "s-1", worktreeId: w1, lease: own, enabled: true) == .verified)
}

@Test func gateOffAllows() {
    #expect(EditGate.check(verifiedFile: nil, app: .codex, sessionId: "s", worktreeId: nil, lease: nil, enabled: false) == .off)
}

/// M9 review I4: a verification is not reusable in another worktree, without the lease, or under a later lease.
@Test func aVerificationIsScopedToItsWorktreeAndLeaseEpoch() {
    let p = HubPaths(home: makeTempDir("aihub-gate"))
    let file = p.verifiedFile(sessionKey: IDs.sessionKey(app: .claude, sessionId: "s-1")!)!
    writeBytes(file, record(.claude, "s-1", worktree: w1, epoch: 1_000))
    func check(_ wid: String?, _ l: LeaseRecord?) -> GateVerdict {
        EditGate.check(verifiedFile: file, app: .claude, sessionId: "s-1", worktreeId: wid, lease: l, enabled: true)
    }
    #expect(check(w1, lease(.claude, "s-1")) == .verified)
    #expect(check(w2, lease(.claude, "s-1", worktree: w2)) == .unverified("verified for another worktree"))
    #expect(check(nil, nil) == .unverified("verified for another worktree"))
    #expect(check(w1, nil) == .unverified("verified under an earlier lease"), "no lease: the verification cannot be tied to one")
    #expect(check(w1, lease(.codex, "x")) == .unverified("verified under an earlier lease"), "the lease is someone else's")
    #expect(check(w1, lease(.claude, "s-1", acquiredAt: 9_999)) == .unverified("verified under an earlier lease"),
            "the lease moved away and came back: verify again")
}

@Test func recordsForAnotherSessionOrAppOrViaOrVersionDoNotCount() {
    let p = HubPaths(home: makeTempDir("aihub-gate"))
    let file = p.verifiedFile(sessionKey: IDs.sessionKey(app: .codex, sessionId: "s-2")!)!
    let own = lease(.codex, "s-2")
    for r in [record(.claude, "s-2"), record(.codex, "other"), record(.codex, "s-2", via: "guess"),
              // an unscoped v1 record (the pre-amendment format) never unlocks the gate
              JSONWriter.write(.object([("v", .int(1)), ("app", .string("codex")), ("sessionId", .string("s-2")),
                                        ("at", .int(1)), ("via", .string("takeover_task"))]))] {
        writeBytes(file, r)
        #expect(EditGate.check(verifiedFile: file, app: .codex, sessionId: "s-2", worktreeId: w1, lease: own, enabled: true).blocks)
    }
    writeFile(file, "{oops")
    #expect(EditGate.check(verifiedFile: file, app: .codex, sessionId: "s-2", worktreeId: w1, lease: own, enabled: true)
            == .unverified("verification record invalid"))
}

@Test func noSessionIdIsNotVerifiableAndIOErrorsFailOpen() {
    #expect(EditGate.check(verifiedFile: nil, app: .claude, sessionId: "", worktreeId: w1, lease: nil, enabled: true).blocks)
    let dir = makeTempDir("aihub-gate")
    try! FS.mkdirs(dir + "/x.json")       // a directory: read fails (not a regular file), not ENOENT
    let v = EditGate.check(verifiedFile: dir + "/x.json", app: .claude, sessionId: "s", worktreeId: w1, lease: nil, enabled: true)
    guard case .ioError = v else { Issue.record("expected ioError, got \(v)"); return }
    #expect(!v.blocks)
}
