import Foundation
import Testing
@testable import AIHubAppCore

private func decode<T: Decodable>(_ json: String, as: T.Type = T.self) throws -> T {
    try JSONDecoder().decode(T.self, from: Data(json.utf8))
}

@Suite("Wire models: safe decoding and contract-exact client checks")
struct WireTests {
    @Test func unknownSecurityEnumsFallBackSafe() throws {
        #expect(try decode(#""fully-protected""#, as: IsolationLabel.self) == .hooksOnly)
        #expect(try decode(#""great""#, as: HealthOverall.self) == .degraded)
        #expect(try decode(#""maybe""#, as: CheckStatus.self) == .failed)
        #expect(try decode(#""shiny""#, as: DiskMode.self) == .unknown)
        #expect(try decode(#""whatever""#, as: ContentDecision.self) == .metadataOnly)
        #expect(try decode(#""done""#, as: TakeoverStatus.self) == .degraded)
        #expect(try decode(#""new-class""#, as: CoverageClass.self) == .partial)
        #expect(try decode(#""superuser""#, as: AccessLevel.self) == .restricted)
        #expect(try decode(#""user""#, as: AppName.self) == .user)        // M5 toApps may hold 'user' (Minor 10)
    }

    @Test func m3StatusDecodesIncludingStartingComponents() throws {
        let s = try decode(StubFixtures.statusNormal, as: DaemonStatus.self)
        #expect(s.components?.disk?.mode == .normal)
        let starting = try decode(#"{"version":"0.3.0","pid":1,"state":"starting","components":{"disk":{"state":"starting"}}}"#, as: DaemonStatus.self)
        #expect(starting.components?.disk?.mode == nil)
    }

    @Test func healthOkNeedsEveryRequiredCheckAndAgreeingFailedList() throws {
        var h = try decode(StubFixtures.healthOK, as: HealthReport.self)
        #expect(h.effectiveOverall == .ok)
        h.checks[0].status = .failed                    // daemon still says ok
        #expect(h.effectiveOverall == .degraded)
        h = try decode(StubFixtures.healthOK, as: HealthReport.self)
        h.failed = ["daemon-socket"]                    // failed[] disagrees with checks (Minor 10)
        #expect(h.effectiveOverall == .degraded)
        h = try decode(StubFixtures.healthOK, as: HealthReport.self)
        h.checks.removeAll { $0.id == "daemon-socket" } // a required m9 check is missing
        #expect(h.effectiveOverall == .degraded)
    }

    @Test func isolatedFollowsM5Section8Exactly() throws {
        // Reviewer probe p1: required [L1], L3 active for Claude only, daemon says isolated → hooks-only.
        let p1 = try decode(#"{"root":"/x","access":"restricted","providers":["claude","codex"],"isolation":"isolated","required":["L1-hooks"],"observed":[{"layer":"L1-hooks","app":null,"status":"active","evidence":"e"},{"layer":"L3-os-isolation","app":"claude","status":"active","evidence":"e"}]}"#, as: ProjectEntry.self)
        #expect(p1.effectiveIsolation == .hooksOnly)    // L2/L3 not required
        var p = p1
        p.required = ["L1-hooks", "L3-os-isolation"]
        #expect(p.effectiveIsolation == .hooksOnly)     // L3 active for Claude only, Codex can open it too
        p.observed[1].app = nil
        #expect(p.effectiveIsolation == .isolated)      // L3 active for every opener
        p.observed[1].status = .unknown
        #expect(p.effectiveIsolation == .hooksOnly)     // unknown never counts
        var noisy = p1
        noisy.isolation = .hooksOnly
        noisy.required = ["L1-hooks", "L3-os-isolation"]
        noisy.observed[1].app = nil
        #expect(noisy.effectiveIsolation == .hooksOnly) // never upgrades the daemon's label
    }

    @Test func freshNeedsAllSixChecksRun() throws {
        let missing = try decode(#"{"status":"fresh","checkedAt":1,"changes":[],"checksRun":["head","branch"],"checksNotRun":[]}"#, as: Freshness.self)
        #expect(missing.effectiveStatus == .changed)
        let notRun = try decode(#"{"status":"fresh","checkedAt":1,"changes":[],"checksRun":["head","branch","tree-vs-snapshot","files-since-ledger","new-records","lease"],"checksNotRun":[{"check":"lease","reason":"blocked"}]}"#, as: Freshness.self)
        #expect(notRun.effectiveStatus == .changed)
        let all = try decode(#"{"status":"fresh","checkedAt":1,"changes":[],"checksRun":["head","branch","tree-vs-snapshot","files-since-ledger","new-records","lease"],"checksNotRun":[]}"#, as: Freshness.self)
        #expect(all.effectiveStatus == .fresh)
    }

    @Test func handoffCompleteNeedsLeaseAndAuditToo() throws {
        let ok = try decode(StubFixtures.takeoverComplete, as: TakeoverResult.self)
        #expect(ok.isComplete)
        var noLease = ok; noLease.lease = nil                 // reviewer probe p2
        #expect(!noLease.isComplete)
        var refused = ok; refused.lease = .init(granted: false)
        #expect(!refused.isComplete)
        var noAudit = ok; noAudit.auditId = nil               // reviewer probe p2
        #expect(!noAudit.isComplete)
        var noSnap = ok; noSnap.snapshot.pinned = nil
        #expect(!noSnap.isComplete)
        var noFresh = ok; noFresh.freshness = nil
        #expect(!noFresh.isComplete)
    }

    @Test func m6v6RestoreResultForNewBranchHasNoPreRestoreSnapshot() throws {
        // review N1: a real v6 result with `preRestoreSnapshot: null` must decode (not badReply).
        let r = try decode(StubFixtures.restoreResultNewBranch, as: RestoreResult.self)
        #expect(r.preRestoreSnapshot == nil)
        #expect(r.note?.contains("no pre-restore snapshot") == true)
        #expect(r.blocked == ["docs/link/guide.md"])
        let p = try decode(StubFixtures.restorePreview, as: RestorePreview.self)
        #expect(p.target?.kind == "new-branch")
        #expect(p.files.contains { $0.action == "blocked" })
    }

    @Test func agentReadsAndWhoamiDecode() throws {
        // review N2: m6 v6 `snapshots.list` rows, `snapshots.report`, m3 v6 `whoami`, m10 v5 `meta.caller`.
        let rows = try decode(StubFixtures.snapshots, as: [SnapshotSummary].self)
        #expect(rows.count == 3 && rows[0].pinned)
        let report = try decode(StubFixtures.coverageReport, as: CoverageReport.self)
        #expect(report.counts.excludedButTracked == 1 && report.entries.count == 3)
        let w = try decode(StubFixtures.whoami, as: WhoAmI.self)
        #expect(w.peer?.pid == 4242 && w.connectionId == 7)
        #expect(try decode(#"{"peer":null,"connectionId":1}"#, as: WhoAmI.self).peer == nil)
        let c = try decode(#"{"app":"unknown-agent","proven":false,"surface":"app"}"#, as: CallerMeta.self)
        #expect(c.isUnproven)
        #expect(!StubFixtures.r1Caller.isUnproven)
    }

    @Test func rowsAsMainReturnsThemDecode() throws {
        // packages/daemon/src: worktree/status.ts (lease = {state, app}, no sessionId), fn/views.ts (task_status task and items,
        // `lease: null`; timeline entries with null app/sessionId), m3 v7 whoami (pidversion, auditToken).
        let wt = try decode(#"{"v":1,"worktrees":[{"path":"/Users/fake/w","worktreeId":"wt-1","branch":null,"head":null,"dirty":true,"task":null,"lease":{"state":"invalid","app":null},"overlaps":[]},{"path":"/Users/fake/w2","worktreeId":"wt-2","branch":"b","head":"abc","dirty":false,"task":"01JT","lease":{"state":"interrupted","app":"codex"},"overlaps":["src/a.ts"]}]}"#, as: WorktreeStatus.self)
        #expect(wt.worktrees[0].lease?.app == nil && wt.worktrees[1].lease?.state == "interrupted" && wt.worktrees[1].lease?.app == .codex)
        let t = try decode(StubFixtures.taskStatus, as: TaskStatus.self)
        #expect(t.task.id == "01JTASK" && t.lease == nil && t.items.map(\.id) == ["01JITEM1", "01JITEM2", "01JITEM3"])
        #expect(t.items[2].title == nil && t.items[2].decision == .metadataOnly && t.items[0].because == ["edit tool event for src/a.ts"])
        let tl = try decode(StubFixtures.timeline, as: TimelineResult.self)
        #expect(tl.entries.count == 2 && tl.entries[1].app == nil && tl.entries[1].sessionId == nil && tl.entries[1].kind == "modified")
        let ex = try decode(StubFixtures.explain, as: ExplainShape.self)
        #expect(ex.changes.first?.source.kind == "unknown")
        #expect(try decode(StubFixtures.whoami, as: WhoAmI.self).peer?.identity == "4242@v9")
        let st = try decode(StubFixtures.statusNormal, as: DaemonStatus.self)
        #expect(st.components?.disk?.quotaPct == 12)
    }
    @Test func theRepositoryGoldenForSnapshotReportsDecodes() throws {
        // testdata/contracts/snapshot/v1/report-valid.json is M6's own golden (synthetic). Read-only; skipped outside the repo layout.
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        let golden = root.appendingPathComponent("testdata/contracts/snapshot/v1/report-valid.json")
        guard let data = try? Data(contentsOf: golden) else { return }
        let r = try JSONDecoder().decode(CoverageReport.self, from: data)
        #expect(r.counts.protected == 3 && r.counts.partial == 12 && r.entries.contains { $0.class == .excludedButTracked })
    }
    struct ExplainShape: Decodable { struct Change: Decodable { let at: Double; let change: String; let source: FileChange.Source; let confidence: String }; let changes: [Change] }

    @Test func structuredApprovalsAndAlertAcksDecode() throws {
        let a = try decode(StubFixtures.approvals, as: [ApprovalRequest].self)
        #expect(a.map(\.kind) == [.install, .sessionRelease, .dependency])
        #expect(a[1].requestedBy.app == "codex")
        let alerts = try decode(StubFixtures.alerts, as: [HubAlert].self)
        #expect(alerts[2].acknowledged && !alerts[2].acknowledgedByUser)
    }
}
