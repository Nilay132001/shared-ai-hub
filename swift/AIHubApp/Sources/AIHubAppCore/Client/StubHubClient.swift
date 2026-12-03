import Foundation

/// Scripted client for UI tests and `AIHubApp --stub`. Replies are JSON strings in the contract shapes, so the same
/// decoding path runs as against the real daemon. It behaves like the daemon where the contracts are specific
/// (review I6): it validates every input against the m10 §4.1 schema (unknown key or missing required key →
/// `invalid-input`), answers a worktree-scoped read without `worktree` with `not-found` (the app has no derived cwd,
/// m10 v5 §1), refuses human-only methods, and records every call it was asked to make.
public actor StubHubClient: HubClient {
    public enum Reply: Sendable { case json(String), error(HubClientError) }

    private var replies: [HubMethod: Reply]
    private var defaultReply: Reply
    private var caller: CallerMeta?
    private var answeredTable = false
    public private(set) var calls: [(HubMethod, [String: JSONValue])] = []

    public init(replies: [HubMethod: Reply] = [:], defaultReply: Reply = .error(.daemonDown), caller: CallerMeta? = nil) {
        self.replies = replies
        self.defaultReply = defaultReply
        self.caller = caller
    }

    public nonisolated var isStub: Bool { true }
    public func set(_ method: HubMethod, _ reply: Reply) { replies[method] = reply }
    /// The `meta.caller` the stub reports once it has answered an `fn.*` row (like the real envelope).
    public func setCaller(_ c: CallerMeta?) { caller = c }
    public func lastCaller() async -> CallerMeta? { answeredTable ? caller : nil }
    public func setDefault(_ reply: Reply) { defaultReply = reply }
    public func calledMethods() -> [HubMethod] { calls.map(\.0) }

    public func call(_ method: HubMethod, _ params: [String: JSONValue]) async throws(HubClientError) -> Data {
        calls.append((method, params))
        if method.isHumanOnly { throw .refusedByApp(method) }
        let (allowed, required) = method.inputSchema
        if let bad = params.keys.sorted().first(where: { !allowed.contains($0) }) {
            throw .function(code: "invalid-input", message: "invalid-input: /\(bad)")
        }
        if let missing = required.sorted().first(where: { params[$0] == nil }) {
            throw .function(code: "invalid-input", message: "invalid-input: /\(missing)")
        }
        if method.isWorktreeScoped && params["worktree"] == nil {
            throw .function(code: "not-found", message: "not-found")
        }
        switch replies[method] ?? defaultReply {
        case .json(let s):
            if method.route == .table { answeredTable = true }
            return Data(s.utf8)
        case .error(let e): throw e
        }
    }
}

/// Canned replies (the function OUTPUT, i.e. the m10 envelope's `data`). Synthetic values only. Three hubs (review N4):
/// - `publishedHub()`: what an m10 v5 / m6 v6 daemon answers THIS app today. The app is an unproven `unknown-agent`
///   with no caller project, so every worktree input and both `snapshots.*` reads are `not-found`; only `ping`,
///   `status`, `whoami` and `search_history` answer; every M13 request is `unknown-method`.
/// - `publishedWithR1()`: published contracts plus request R1 (an identity rule for the signed app): scoped reads answer.
/// - `withRequestedShapes()`: R1 plus the shapes M13 asked for (design §4.3) — proposals, not contracts.
public enum StubFixtures {
    public static let worktree = "/Users/fake/dev/lab-open"

    public static let statusNormal = """
    {"version":"0.3.0","pid":1,"state":"running","startedAt":1700000000000,"uptimeMs":60000,"home":"/Users/fake/.aihub","logCapped":false,"logDropped":0,
     "peerCredentials":{"reader":true,"selfTest":true,"anonymousConnections":0},
     "restartGuard":{"uncleanInWindow":0,"limit":5,"windowMs":600000,"uncleanInLongWindow":0,"longLimit":20,"longWindowMs":86400000},
     "components":{"disk":{"mode":"normal","since":1700000000000,"enospc":false,"quotaPct":12,"freeBytes":53687091200,"totalBytes":494384795648},
                   "ingest":{"lagBytes":0,"backlog":false,"quarantined":0,"errors":0,"lastPassAt":1700000000000}}}
    """
    public static func status(diskMode: String) -> String {
        statusNormal.replacingOccurrences(of: "\"mode\":\"normal\"", with: "\"mode\":\"\(diskMode)\"")
    }
    public static let whoami = #"{"peer":{"uid":501,"gid":20,"groups":[20],"pid":4242,"pidversion":9,"auditToken":[501,501,20,501,20,4242,0,9],"identity":"4242@v9"},"connectionId":7}"#
    public static let unprovenCaller = CallerMeta(app: "unknown-agent", proven: false, surface: "app")
    /// What R1 would give the signed app (proposal).
    public static let r1Caller = CallerMeta(app: "user", proven: true, surface: "app")

    public static let worktrees = """
    {"v":1,"worktrees":[
     {"path":"/Users/fake/dev/lab-open","worktreeId":"wt-1","branch":"feat/f","head":"abc123","dirty":true,"task":"01JTASK","lease":{"app":"claude","state":"held"},"overlaps":[]},
     {"path":"/Users/fake/dev/lab-open-wt2","worktreeId":"wt-2","branch":"feat/g","head":"def456","dirty":false,"task":null,"lease":null,"overlaps":[]}]}
    """
    public static let healthOK = """
    {"v":1,"app":"codex","worktreeId":"wt-1","overall":"ok","checkedAt":1700000000000,"failed":[],"checks":[
     {"id":"hook-availability","required":true,"status":"ok","evidence":"PreToolUse from this session at 10:02","reason":null},
     {"id":"daemon-socket","required":true,"status":"ok","evidence":"ping pong","reason":null},
     {"id":"mcp-connectivity","required":true,"status":"not-applicable","evidence":"cli-fallback: daemon-socket","reason":null},
     {"id":"context-freshness","required":true,"status":"ok","evidence":"packet 3 s behind latest event; commit = HEAD","reason":null},
     {"id":"isolation-layers","required":false,"status":"ok","evidence":"not-restricted","reason":null}]}
    """
    public static let healthDegraded = """
    {"v":1,"app":"codex","worktreeId":"wt-1","overall":"degraded","checkedAt":1700000000000,"failed":["hook-availability"],"checks":[
     {"id":"hook-availability","required":true,"status":"failed","evidence":"no Codex spool event in this worktree","reason":"codex-hooks-untrusted-or-missing"},
     {"id":"daemon-socket","required":true,"status":"ok","evidence":"ping pong","reason":null},
     {"id":"mcp-connectivity","required":true,"status":"ok","evidence":"call via aihub-mcp","reason":null},
     {"id":"context-freshness","required":true,"status":"ok","evidence":"packet current","reason":null},
     {"id":"isolation-layers","required":false,"status":"ok","evidence":"hooks-only (not isolated)","reason":null}]}
    """
    public static let takeoverComplete = """
    {"v":1,"status":"complete","handoff":"complete","refusedBecause":null,"health":\(healthOK),
     "freshness":{"v":1,"status":"fresh","checkedAt":1700000000000,"changes":[],"conflicts":[],
                  "checksRun":["head","branch","tree-vs-snapshot","files-since-ledger","new-records","lease"],"checksNotRun":[]},"recovery":null,
     "briefing":{"text":"Last request: add feature F. 2 confirmed edits, 1 uncertain.","bytes":60,"sections":["request","plan","items"],"refs":[],"truncated":false},
     "lease":{"granted":true,"worktreeId":"wt-1","holder":{"app":"codex","sessionId":"s-2","acquiredAt":1,"heartbeatAt":1,"expiresAt":2},"previous":null,"via":"idle"},
     "snapshot":{"pinned":"01JABCDEF0123456789ABCDEFG","error":null},
     "editGate":{"enforcement":"off","verifiedWritten":true,"blockedBy":[]},
     "isolation":"not-restricted","handoffId":"01JHANDOFF","auditId":"01JAUDIT"}
    """
    public static let taskStatus = """
    {"v":1,"task":{"id":"01JTASK","branch":"feat/f","status":"active","openedAt":1699990000000},
     "items":[{"id":"01JITEM1","state":"done","because":["edit tool event for src/a.ts"],"provenance":"recorded","resolution":null,"title":"edit src/a.ts","decision":"content","reason":null},
              {"id":"01JITEM2","state":"uncertain","because":["no test run seen"],"provenance":"inferred","resolution":null,"title":"run tests","decision":"content","reason":null},
              {"id":"01JITEM3","state":"remaining","because":[],"provenance":"recorded","resolution":null,"title":null,"decision":"metadata-only","reason":"withheld"}],
     "counts":{"done":1,"probablyDone":0,"uncertain":1,"remaining":1},
     "lease":null}
    """
    public static let searchHits = """
    {"v":1,"truncated":false,"hits":[
     {"app":"claude","sessionId":"s-1","recordId":"r-1","offset":10,"at":1700000000000,"atSource":"recorded","kind":"prompt","snippet":"add feature F to the parser"},
     {"app":"codex","sessionId":"s-2","recordId":"r-7","offset":3,"at":1700000100000,"atSource":"fallback","kind":"reply","snippet":"parser now handles F"}]}
    """
    /// What `fn.timeline` returns on main (views.ts, M7 attributions): `kind` is the change, one path per entry, `app` and
    /// `sessionId` null for a sourceless attribution, and the summary is always null / metadata-only until M7 produces
    /// one. No `changes` (that optional field is request R5).
    public static let timeline = """
    {"v":1,"truncated":false,"nextCursor":null,"entries":[
     {"at":1700000000000,"atSource":"recorded","app":"claude","sessionId":"s-1","kind":"modified","tool":"Edit","paths":["src/a.ts"],"summary":null,"decision":"metadata-only","reason":"summary-unavailable"},
     {"at":1700000050000,"atSource":"recorded","app":null,"sessionId":null,"kind":"modified","tool":null,"paths":["src/c.ts"],"summary":null,"decision":"metadata-only","reason":"summary-unavailable"}]}
    """
    public static let explain = """
    {"v":1,"path":"src/c.ts","truncated":false,"changes":[{"at":1700000090000,"change":"modified","source":{"kind":"unknown","app":null,"sessionId":null,"tool":null},"confidence":"none","revertOf":null,"conflict":null,"snapshot":null,"diff":null,"decision":"metadata-only","reason":"diff-unavailable"}]}
    """

    // MARK: M13-requested shapes (design §4.3) — proposals, not contracts.

    /// R5: `timeline` with the optional `changes[]`.
    public static let timelineWithChanges = """
    {"v":1,"truncated":false,"nextCursor":null,"entries":[
     {"at":1700000000000,"atSource":"recorded","app":"claude","sessionId":"s-1","kind":"tool-call","tool":"Edit","paths":["src/a.ts"],"summary":"edit parser","decision":"content","reason":null},
     {"at":1700000050000,"atSource":"recorded","app":"codex","sessionId":"s-2","kind":"tool-call","tool":"Bash","paths":[],"summary":null,"decision":"metadata-only","reason":"tainted"}],
     "changes":[
     {"path":"src/c.ts","at":1700000090000,"change":"modified","source":{"kind":"unknown"},"confidence":"none","revertOf":null,"conflict":{"otherSources":[],"windowMs":2000}},
     {"path":"src/d.ts","at":1700000095000,"change":"modified","source":{"kind":"cursor-tab","sessionId":null},"confidence":"none","revertOf":{"snapshot":"01JSNAP","snapshotAt":1,"overwrote":{"kind":"unknown"}},"conflict":null},
     {"path":"src/b.ts","at":1700000060000,"change":"modified","source":{"kind":"agent-shell-window","app":"codex","sessionId":"s-2","spoolEventId":"e","tool":"Bash"},"confidence":"window","revertOf":null,"conflict":null}]}
    """
    public static let projects = """
    [{"root":"/Users/fake/dev/lab-restricted","access":"restricted","providers":["claude"],"isolation":"hooks-only (not isolated)",
      "required":["L1-hooks","L3-os-isolation"],"observed":[{"layer":"L1-hooks","app":null,"status":"active","evidence":"hook deny seen"},
      {"layer":"L3-os-isolation","app":null,"status":"missing","evidence":"no separate account"}]},
     {"root":"/Users/fake/dev/lab-open","access":"open","providers":["claude","codex","cursor"],"isolation":"not-restricted","required":[],"observed":[]}]
    """
    /// m6 v6 §8 `snapshots.list` rows (published agent-read).
    public static let snapshots = """
    [{"v":1,"id":"01JSNAPA","repoId":"r1","worktree":"wt-1","worktreePath":"/Users/fake/dev/lab-open","capturedAt":1700000000000,"trigger":"takeover","branch":"feat/f","status":"partial","integrity":"ok","pins":[{"reason":"handoff","task":"01JTASK","until":null}]},
     {"v":1,"id":"01JSNAPB","repoId":"r1","worktree":"wt-1","worktreePath":"/Users/fake/dev/lab-open","capturedAt":1699990000000,"trigger":"periodic-dirty","branch":"feat/f","status":"ok","integrity":"unverified","pins":[]},
     {"v":1,"id":"01JSNAPC","repoId":"r1","worktree":"wt-1","worktreePath":"/Users/fake/dev/lab-open","capturedAt":1699980000000,"trigger":"periodic-dirty","branch":"feat/f","status":"ok","integrity":"failed","pins":[]}]
    """
    /// m6 v6 §3 `snapshots.report` (published agent-read): every non-protected path.
    public static let coverageReport = """
    {"v":1,"snapshot":"01JSNAPA","worktree":"wt-1","capturedAt":1700000000000,
     "counts":{"protected":42,"excluded":1,"excluded-but-tracked":1,"partial":1},
     "entries":[{"path":".env.example","class":"excluded-but-tracked","reasons":["secret-pattern"],"stored":false,"size":120,"sha256":null,"linkText":null,"mode":null,"note":"git still has this file"},
                {"path":"big.bin","class":"partial","reasons":["too-large"],"stored":false,"size":60000000,"sha256":null,"linkText":null,"mode":null,"note":null},
                {"path":"node_modules/","class":"excluded","reasons":["gitignored"],"stored":false,"size":null,"sha256":null,"linkText":null,"mode":null,"note":null}],
     "notes":["git-internal: .git internals (refs, index, stash, hooks, config) are never captured"]}
    """
    /// m6 v6 §4 RestorePreview — only ever produced by the human path (m10 §5b), never by the socket.
    public static let restorePreview = """
    {"token":"\(String(repeating: "a", count: 64))","snapshot":"01JSNAPA","expiresAt":1700000600000,"target":{"kind":"new-branch","name":"aihub-restore/01JSNAPA-20231114221320"},"files":[
     {"path":"src/a.ts","class":"protected","reasons":[],"action":"restore","diff":{"added":3,"removed":1}},
     {"path":"src/same.ts","class":"protected","reasons":[],"action":"unchanged","diff":null},
     {"path":"big.bin","class":"partial","reasons":["too-large"],"action":"not-restorable","diff":null},
     {"path":".env.example","class":"excluded-but-tracked","reasons":["secret-pattern"],"action":"report-only","diff":null},
     {"path":"node_modules/","class":"excluded","reasons":["gitignored"],"action":"report-only","diff":null},
     {"path":"docs/link/guide.md","class":"protected","reasons":[],"action":"blocked","diff":null}]}
    """
    /// m6 v6 §4 RestoreResult for a new-branch target: no pre-restore snapshot, a note, blocked paths listed.
    public static let restoreResultNewBranch = """
    {"preRestoreSnapshot":null,"note":"new-branch restore: the working tree is not written, so no pre-restore snapshot is taken","restored":["src/a.ts"],"blocked":["docs/link/guide.md"],"reported":[],"branch":"aihub-restore/01JSNAPA-20231114221320"}
    """
    /// What `aihub release list` prints on main (plain text, no `--json`), for the client's parser.
    public static let releasesText = "01JREL1 codex:s-9 → claude active\n01JREL0 claude:s-3 → codex,user revoked\n"
    public static let releases = """
    [{"v":1,"id":"01JREL1","session":{"app":"codex","sessionId":"s-9"},"toApps":["claude"],"grantedAt":1700000000000,"grantedVia":"cli-interactive","revokedAt":null}]
    """
    /// R7 (structured): the app builds every command and change line itself.
    public static let approvals = """
    [{"id":"01JAPR1","kind":"install","requestedAt":1700000000000,"requestedBy":{"app":"user","proven":true},
      "install":{"token":"0123456789abcdef","home":"/Users/fake","hubHome":"/Users/fake/.aihub","realHome":false,"insertions":[
        {"target":"claude-settings","existedBefore":true,"insertions":[{"pointer":"/hooks/PreToolUse/-","text":"aihub-hook pre-tool-use"},{"pointer":"/mcpServers/aihub","text":"aihub-mcp --client claude"}]}]}},
     {"id":"01JAPR2","kind":"session-release","requestedAt":1700000000000,"requestedBy":{"app":"codex","proven":true},
      "session":{"app":"codex","sessionId":"s-9"},"toApps":["claude"]},
     {"id":"01JAPR3","kind":"dependency","requestedAt":1700000000000,"requestedBy":{"app":"unknown-agent","proven":false},
      "dependency":{"name":"@modelcontextprotocol/sdk","version":"1.0.0"}}]
    """
    public static let alerts = """
    [{"id":"01JAL1","at":1700000000000,"severity":"critical","kind":"disk-mode","title":"Disk read-only mode","detail":"Snapshots and indexing paused; events wait in the spool.","acknowledged":false,"ackedBy":null},
     {"id":"01JAL2","at":1700000100000,"severity":"warning","kind":"revert-detected","title":"Claude reverted a Codex change in src/a.ts","detail":"Restore is available from snapshot 01JSNAPA.","acknowledged":false,"ackedBy":null},
     {"id":"01JAL3","at":1700000200000,"severity":"critical","kind":"exfil-suspected","title":"Restricted content may have been written to a repo file","detail":"See the audit log.","acknowledged":true,"ackedBy":"codex"}]
    """
    public static let quota = """
    {"totalUsedBytes":2147483648,"totalQuotaBytes":21474836480,"repos":[{"repo":"lab-open","usedBytes":2147483648,"quotaBytes":5368709120,"pinnedBytes":536870912}]}
    """
    public static let daemonStatusRunning = #"{"running":true,"restartGuardTripped":false,"launchdLoaded":true}"#

    /// Published contracts, assuming R1 (scoped reads answer).
    static let publishedR1: [HubMethod: StubHubClient.Reply] = [
        .ping: .json(#"{"pong":true,"pid":1,"at":1700000000000}"#), .status: .json(statusNormal), .whoami: .json(whoami),
        .worktreeStatus: .json(worktrees), .healthCheck: .json(healthOK), .taskStatus: .json(taskStatus),
        .searchHistory: .json(searchHits), .timeline: .json(timeline), .explainChange: .json(explain),
        .snapshotList: .json(snapshots), .snapshotReport: .json(coverageReport),
    ]
    static let requested: [HubMethod: StubHubClient.Reply] = [
        .timeline: .json(timelineWithChanges), .projectsList: .json(projects),
        .releaseList: .json(releases), .approvalsPending: .json(approvals), .alertsList: .json(alerts),
        .snapshotQuota: .json(quota), .daemonStatus: .json(daemonStatusRunning),
    ]

    static func withoutRequests(_ base: [HubMethod: StubHubClient.Reply]) -> [HubMethod: StubHubClient.Reply] {
        var r = base
        for m in HubMethod.allCases where m.isM13Request {
            r[m] = m.route == .cliRead ? .error(.cliMissing) : .error(.function(code: "unknown-method", message: "unknown method"))
        }
        return r
    }

    /// What a published (m10 v5, m6 v6) daemon answers this app TODAY: unproven, no caller project.
    public static func publishedHub() -> StubHubClient {
        var r = withoutRequests(publishedR1)
        for m in HubMethod.allCases where m.isWorktreeScoped || m == .worktreeStatus || m == .snapshotReport {
            r[m] = .error(.function(code: "not-found", message: "not-found"))
        }
        return StubHubClient(replies: r, caller: unprovenCaller)
    }

    /// Published contracts plus R1 (requested identity rule): scoped reads answer; M13 row requests still unknown.
    public static func publishedWithR1() -> StubHubClient {
        StubHubClient(replies: withoutRequests(publishedR1), caller: r1Caller)
    }

    /// R1 plus the M13-requested shapes (proposals). Used by `--stub` and the screens that only exist on requested rows.
    public static func withRequestedShapes() -> StubHubClient {
        StubHubClient(replies: publishedR1.merging(requested) { _, new in new }, caller: r1Caller)
    }
}
