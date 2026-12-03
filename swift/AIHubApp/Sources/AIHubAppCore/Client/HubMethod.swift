import Foundation

/// Every hub operation the app knows, and how it reaches the hub. Names follow contracts/m10-functions.md draft v6 (v7 pending: `request_lease` `force`, reserved root `worktree`);
/// `route` is the ONE place that decides socket vs CLI vs Terminal hand-off.
///
/// m10 v5 facts this table encodes:
/// - the app uses only these §5a socket methods: `ping`, `status`, `whoami` (M3), the `fn.<camelVerb>` rows of §4 it reads,
///   and the M6 agent-reads `snapshots.list` / `snapshots.report` (wrapped by M10, raw M6 shapes). Never
///   `snapshots.capture` (agent-write; the app is unproven), `snapshots.sync` or `takeover.*`;
/// - every m10 §5 name (restore, pin, unpin, release, history, confirm, install) is human-only and runs in the CLI after
///   M5 `requireHumanApproval`; AIHub.app has no path to them except the §5b proposal, which is NOT built yet, so the
///   app hands them to Terminal;
/// - the app is an unproven caller (`unknown-agent`): it may read, never write (§1), so it calls no writes rows.
public enum HubMethod: String, CaseIterable, Sendable {
    // M3 transport methods (m3-interfaces v6 §1): raw params and result.
    case ping, status, whoami
    // m10 §4 rows the app reads (RPC `fn.<camelVerb>`, envelope).
    case healthCheck = "health_check"
    case taskStatus = "task_status"
    case searchHistory = "search_history"
    case timeline
    case explainChange = "explain_change"
    case worktreeStatus = "worktree_status"
    // M6 agent-reads on the socket (m10 v5 §5a, m6 v6 §8): wrapped by M10, raw params and raw M6 result.
    case snapshotList = "snapshots.list"
    case snapshotReport = "snapshots.report"
    // M13 requests for new read rows (design §4.3): table rows once M10 adds them, `unknown-method` until then.
    case snapshotQuota = "snapshot_quota"      // R9
    case projectsList = "projects_list"        // R2
    case approvalsPending = "approvals_pending" // R7
    case alertsList = "alerts_list"            // R10
    // M13 requests for read-only CLI commands (the CLI may read run/ and config/ files; the app may not).
    case daemonStatus = "daemon_status"        // R3
    case releaseList = "release_list"          // R8
    // Human-only (m10 §5, m6 v6 §8, m8 §5, m12 §5; alert ack requested human-only, R10): Terminal hand-off only.
    case restorePreview = "restore_preview"
    case restoreApply = "restore_apply"
    case snapshotPin = "snapshot_pin"
    case snapshotUnpin = "snapshot_unpin"
    case releaseGrant = "release_grant"
    case releaseRevoke = "release_revoke"
    case historyEnable = "history_enable"
    case historyDisable = "history_disable"
    case confirmItem = "confirm_item"
    case installApply = "install_apply"
    case alertAck = "alert_ack"

    public enum Route: Sendable, Equatable {
        case m3Raw                // RPC, raw (M3 built-ins)
        case componentRead        // RPC agent-read of another component (m10 §5a), raw params and result
        case table                // RPC `fn.*`, m10 envelope
        case cliRead              // `aihub … --json` subprocess; read-only commands only
        case terminalHandoff      // human-only: never executed by the app
    }

    public var route: Route {
        switch self {
        case .ping, .status, .whoami: .m3Raw
        case .snapshotList, .snapshotReport: .componentRead
        case .healthCheck, .taskStatus, .searchHistory, .timeline, .explainChange, .worktreeStatus,
             .snapshotQuota, .projectsList, .approvalsPending, .alertsList: .table
        case .daemonStatus, .releaseList: .cliRead
        case .restorePreview, .restoreApply, .snapshotPin, .snapshotUnpin, .releaseGrant, .releaseRevoke,
             .historyEnable, .historyDisable, .confirmItem, .installApply, .alertAck: .terminalHandoff
        }
    }

    public var isHumanOnly: Bool { route == .terminalHandoff }

    /// RPC method name: m10 §0 `rpcMethodOf` (`search_history` → `fn.searchHistory`); M3 and M6 names unchanged.
    public var rpcMethod: String {
        guard route == .table else { return rawValue }
        let parts = rawValue.split(separator: "_")
        return "fn." + parts[0] + parts.dropFirst().map { $0.prefix(1).uppercased() + $0.dropFirst() }.joined()
    }

    /// True for rows/commands not yet in any published contract.
    public var isM13Request: Bool {
        switch self {
        case .snapshotQuota, .projectsList, .approvalsPending, .alertsList, .daemonStatus, .releaseList, .alertAck: true
        default: false
        }
    }

    /// Scoped reads: the app always sends the selected `worktree` (it claims no cwd, m10 §1).
    public var isWorktreeScoped: Bool {
        switch self {
        case .healthCheck, .taskStatus, .timeline, .explainChange, .snapshotList: true
        default: false
        }
    }

    /// m10 §4.1 input keys (strict) — allowed and required; requested rows use the shapes in design §4.3.
    public var inputSchema: (allowed: Set<String>, required: Set<String>) {
        switch self {
        case .ping, .status, .whoami, .snapshotQuota, .projectsList, .approvalsPending, .alertsList, .daemonStatus, .releaseList:
            ([], [])
        case .healthCheck: (["app", "worktree"], [])
        case .taskStatus: (["worktree", "taskId"], [])
        case .searchHistory: (["query", "app", "sessionId", "since", "limit"], ["query"])
        case .timeline: (["worktree", "since", "until", "limit", "cursor"], [])
        case .explainChange: (["path", "worktree", "since", "limit"], ["path"])
        case .worktreeStatus: (["repo"], [])
        case .snapshotList: (["worktree", "repoId", "since", "limit"], ["worktree"])   // m6 v6 §8
        case .snapshotReport: (["id"], ["id"])
        default: ([], [])   // human-only: never sent
        }
    }

    /// Generic CLI form (m10 v5 §4/§5 grammar; requested commands per design §4.3). Actions show the concrete command.
    public var cli: String {
        switch self {
        case .ping, .status, .whoami: "aihub health"       // `aihub daemon status` does not exist on main; `health` answers offline too (exit 20)
        case .healthCheck: "aihub health --app APP --worktree P"
        case .taskStatus: "aihub status --worktree P"
        case .searchHistory: "aihub search QUERY"
        case .timeline: "aihub timeline --worktree P"
        case .explainChange: "aihub explain PATH --worktree P"
        case .worktreeStatus: "aihub worktrees"
        case .snapshotList: "aihub snapshot list --worktree P"
        case .snapshotReport: "aihub snapshot report SNAPSHOT"
        case .snapshotQuota: "aihub snapshot quota"
        case .projectsList: "aihub projects"
        case .approvalsPending: "aihub approvals"
        case .alertsList: "aihub alerts"
        case .daemonStatus: "aihub daemon status"
        case .releaseList: "aihub release list"
        case .restorePreview, .restoreApply: "aihub restore --preview SNAPSHOT --branch NAME"
        case .snapshotPin: "aihub snapshot pin SNAPSHOT"
        case .snapshotUnpin: "aihub snapshot unpin SNAPSHOT"
        case .releaseGrant: "aihub release grant APP SESSION --to APPS"
        case .releaseRevoke: "aihub release revoke RELEASE"
        case .historyEnable: "aihub history enable"
        case .historyDisable: "aihub history disable"
        case .confirmItem: "aihub confirm ITEM"
        case .installApply: "aihub install apply --home H --hub-home HH --token TOKEN"
        case .alertAck: "aihub alerts ack ALERT"
        }
    }

    /// argv (after `aihub`) for `.cliRead` routes. `daemon status` does not exist on main (R3): `aihub daemon` only knows
    /// install and uninstall, so the run exits 64 with no JSON and the client reports a bad reply (no diagnosis shown).
    public var cliArguments: [String]? {
        switch self {
        case .daemonStatus: ["daemon", "status", "--json"]
        case .releaseList: ["release", "list"]     // plain text (security-cli.ts): no `--json` exists; parsed by RoutingHubClient
        default: nil
        }
    }
}
