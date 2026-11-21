// LeaseTests.swift — Task 2.5: held-by-active, held-by-idle, expired, missing, own, invalid.
import Testing
@testable import AIHubHookCore

private let wid = IDs.worktreeId(canonicalPath: "/Users/fake/dev/lab-repo")
private let now = 1_700_000_000_000
private let idle = 15 * 60 * 1000

private func hubWith(_ lease: LeaseRecord?) -> HubPaths {
    let p = HubPaths(home: makeTempDir("aihub-lease"))
    if let l = lease { writeBytes(p.leaseFile(worktreeId: wid)!, l.json) }
    return p
}

private func lease(app: App = .codex, session: String = "other", heartbeat: Int, expires: Int) -> LeaseRecord {
    LeaseRecord(worktree: "/Users/fake/dev/lab-repo", worktreeId: wid, app: app, sessionId: session,
                acquiredAt: now - 3_600_000, heartbeatAt: heartbeat, expiresAt: expires)
}

private func check(_ p: HubPaths) -> LeaseVerdict {
    Lease.check(paths: p, worktreeId: wid, app: .claude, sessionId: "me", nowMs: now, idleMs: idle)
}

@Test func heldByAnActiveSessionBlocks() {
    let v = check(hubWith(lease(heartbeat: now - 60_000, expires: now + 3_600_000)))
    #expect(v == .held(holder: .codex) && v.blocks)
    #expect(Lease.denyMessage(holder: .codex) == "AI Hub: this worktree is in use by codex; continue in a separate worktree.")
}

@Test func heldByAnIdleSessionDoesNotBlock() {
    let v = check(hubWith(lease(heartbeat: now - idle, expires: now + 3_600_000)))
    #expect(v == .idle(holder: .codex) && !v.blocks)
}

@Test func expiredLeaseDoesNotBlock() {
    let v = check(hubWith(lease(heartbeat: now - 1_000, expires: now)))
    #expect(v == .expired(holder: .codex) && !v.blocks)
}

@Test func missingLeaseDoesNotBlock() {
    #expect(check(hubWith(nil)) == .missing)
}

@Test func ownLeaseDoesNotBlock() {
    #expect(check(hubWith(lease(app: .claude, session: "me", heartbeat: now, expires: now + 1))) == .own)
    // same session id under another app is not "own"
    #expect(check(hubWith(lease(app: .codex, session: "me", heartbeat: now, expires: now + 1))) == .held(holder: .codex))
}

@Test func invalidLeaseFilesFailOpenWithAReason() {
    let p = hubWith(nil)
    for bad in ["", "{", "[]", #"{"v":2}"#, #"{"v":1,"worktree":"/x","worktreeId":"w","app":"vscode","sessionId":"s","acquiredAt":1,"heartbeatAt":1,"expiresAt":1}"#] {
        writeFile(p.leaseFile(worktreeId: wid)!, bad)
        let v = check(p)
        guard case .invalid = v else { Issue.record("\(bad) → \(v)"); continue }
        #expect(!v.blocks)
    }
    let other = LeaseRecord(worktree: "/x", worktreeId: String(repeating: "0", count: 64), app: .codex, sessionId: "s",
                            acquiredAt: 0, heartbeatAt: now, expiresAt: now + 1)
    writeBytes(p.leaseFile(worktreeId: wid)!, other.json)
    #expect(check(p) == .invalid("lease file names another worktree"))
}
