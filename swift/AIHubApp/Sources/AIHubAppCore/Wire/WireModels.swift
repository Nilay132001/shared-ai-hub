import Foundation

// Wire models the app decodes from daemon RPC results. Sources:
//   M3 `status`, `whoami`                -> contracts/m3-interfaces.md §1 (draft v7: PeerCred has pidversion and auditToken)
//   HealthReportV1, TakeoverResultV1, FreshnessResultV1 -> contracts/m9-takeover.md §1, §4 (draft v4)
//   task_status, search_history, timeline, worktree_status, envelope `meta.caller` -> contracts/m10-functions.md §2, §4.2 (draft v6) and the handlers on main (fn/views.ts, worktree/status.ts)
//   SnapshotRow (`snapshots.list`), CoverageReportV1 (`snapshots.report`), RestorePreview, RestoreResult
//                                        -> contracts/m6-snapshots.md §3, §4, §5, §8 (draft v6)
//   IsolationLabel, LayerStatus, Release -> contracts/m5-policy.md §5, §8 (draft v5)
//   install plan insertions              -> contracts/m12-install-manifest.md §5 (draft v1)
//   projects, approvals, alerts, quota, daemon diagnosis -> M13 requests (design doc §4.3), provisional
// Decoders keep only the fields the app shows; unknown fields are ignored (M10 §0: outputs gain optional fields).
// Rule for every security-relevant enum: an unknown value decodes to the SAFE value (degraded, failed,
// not isolated, metadata-only). The app never upgrades a claim it does not understand.

/// Decodes a string enum, falling back to `fallback` for any unknown or missing value.
public protocol SafeStringEnum: RawRepresentable, Codable, Sendable where RawValue == String {
    static var fallback: Self { get }
}
extension SafeStringEnum {
    public init(from decoder: Decoder) throws {
        let raw = (try? decoder.singleValueContainer().decode(String.self)) ?? ""
        self = Self(rawValue: raw) ?? Self.fallback
    }
}

public enum AppName: String, SafeStringEnum, CaseIterable {
    case claude, codex, cursor, user, unknown
    public static let fallback: AppName = .unknown
    public static let agents: [AppName] = [.claude, .codex, .cursor]
    public var display: String {
        switch self {
        case .claude: "Claude Code"; case .codex: "Codex"; case .cursor: "Cursor"
        case .user: "you (Terminal)"; case .unknown: "Unknown app"
        }
    }
}

// MARK: M3 status

public enum DiskMode: String, SafeStringEnum {
    case normal, thin, pinnedOnly = "pinned-only", readOnly = "read-only", unknown
    public static let fallback: DiskMode = .unknown
}

/// m3 v6 `whoami`: the caller's own kernel peer credentials (not the derived identity; that is `CallerMeta`).
public struct WhoAmI: Codable, Sendable, Equatable {
    public struct Peer: Codable, Sendable, Equatable { public var uid: Int; public var pid: Int; public var identity: String }
    public var peer: Peer?
    public var connectionId: Int
}

/// m10 v5 §2 envelope `meta.caller`: how AI Hub identified the caller (derived, never claimed).
public struct CallerMeta: Codable, Sendable, Equatable {
    public var app: String          // claude | codex | cursor | user | unknown-agent
    public var proven: Bool
    public var surface: String?
    public var isUnproven: Bool { !proven || app == "unknown-agent" }
}

public struct DaemonStatus: Codable, Sendable, Equatable {
    public struct RestartGuard: Codable, Sendable, Equatable { public var uncleanInWindow: Int?; public var limit: Int? }
    public struct Disk: Codable, Sendable, Equatable {
        public var state: String?
        public var mode: DiskMode?
        public var since: Double?
        public var enospc: Bool?
        public var quotaPct: Double?
        public var freeBytes: Double?
        public var totalBytes: Double?
    }
    public struct Ingest: Codable, Sendable, Equatable {
        public var state: String?
        public var lagBytes: Double?
        public var backlog: Bool?
        public var quarantined: Int?
        public var errors: Int?
        public var lastPassAt: Double?
    }
    public struct Components: Codable, Sendable, Equatable { public var disk: Disk?; public var ingest: Ingest? }
    public var version: String
    public var state: String
    public var startedAt: Double?
    public var logCapped: Bool?
    public var logDropped: Int?
    public var restartGuard: RestartGuard?
    public var components: Components?
}

// MARK: 9.9 health (interfaces §6.4)

public enum HealthOverall: String, SafeStringEnum { case ok, degraded; public static let fallback: HealthOverall = .degraded }
public enum CheckStatus: String, SafeStringEnum {
    case ok, failed, notApplicable = "not-applicable"
    public static let fallback: CheckStatus = .failed
}
public struct HealthCheck: Codable, Sendable, Equatable {
    public var id: String
    public var required: Bool
    public var status: CheckStatus
    public var evidence: String
    public var reason: String?
}
public struct HealthReport: Codable, Sendable, Equatable {
    public var app: AppName
    public var worktreeId: String?
    public var overall: HealthOverall
    public var checks: [HealthCheck]
    public var failed: [String]?
    public var checkedAt: Double
    /// Client-side re-derivation of the 9.9 rule (m9 §4): ok iff every required check is ok or not-applicable, the
    /// required checks are all present, and `failed[]` agrees. The app shows "ok" only when the daemon AND this agree.
    public static let requiredIds: Set<String> = ["hook-availability", "daemon-socket", "mcp-connectivity", "context-freshness"]
    public var effectiveOverall: HealthOverall {
        let required = checks.filter(\.required)
        let allRequiredPass = required.allSatisfy { $0.status != .failed }
        let present = Set(required.map(\.id)).isSuperset(of: Self.requiredIds)
        let failedAgrees = Set(failed ?? []) == Set(required.filter { $0.status == .failed }.map(\.id))
        return (overall == .ok && allRequiredPass && present && failedAgrees) ? .ok : .degraded
    }
}

// MARK: isolation layers (m5-policy §8)

public enum IsolationLabel: String, SafeStringEnum {
    case notRestricted = "not-restricted", isolated, hooksOnly = "hooks-only (not isolated)"
    public static let fallback: IsolationLabel = .hooksOnly
}
public enum AccessLevel: String, SafeStringEnum {
    case restricted, `internal`, open
    public static let fallback: AccessLevel = .restricted
}
public enum LayerState: String, SafeStringEnum { case active, missing, unknown; public static let fallback: LayerState = .unknown }
public struct LayerStatus: Codable, Sendable, Equatable {
    public var layer: String
    public var app: AppName?
    public var status: LayerState
    public var evidence: String
}
public struct ProjectEntry: Codable, Sendable, Equatable {
    public var root: String
    public var access: AccessLevel
    public var providers: [AppName]
    public var isolation: IsolationLabel
    public var required: [String]
    public var observed: [LayerStatus]
    /// m5 v3 §8, re-checked client-side: a restricted project is `isolated` only if, for EVERY app that can open it
    /// (`providers`; none listed → all three), every required layer is `active` for that app (a row with `app == nil`
    /// covers every app) AND L2 or L3 is required AND active for that app. `unknown` never counts. Otherwise
    /// `hooks-only (not isolated)`, whatever the daemon said. Never upgrades: daemon `hooks-only` stays `hooks-only`.
    public var effectiveIsolation: IsolationLabel {
        guard access == .restricted else { return isolation == .isolated ? .hooksOnly : .notRestricted }
        guard isolation == .isolated else { return .hooksOnly }
        let apps = providers.filter { AppName.agents.contains($0) }
        let openers = apps.isEmpty ? AppName.agents : apps
        func active(_ layer: String, for app: AppName) -> Bool {
            let rows = observed.filter { $0.layer == layer && ($0.app == nil || $0.app == app) }
            return !rows.isEmpty && rows.allSatisfy { $0.status == .active }
        }
        let strongRequired = required.filter { $0 == "L2-app-controls" || $0 == "L3-os-isolation" }
        guard !strongRequired.isEmpty else { return .hooksOnly }
        // With L2 or L3 among the required layers, "every required layer active for every opener" implies the
        // L2/L3 layer is active for every opener too.
        for app in openers where !required.allSatisfy({ active($0, for: app) }) { return .hooksOnly }
        return .isolated
    }
}

// MARK: takeover (interfaces §6.4, §6.1)

public enum TakeoverStatus: String, SafeStringEnum {
    case complete, degraded, refused
    public static let fallback: TakeoverStatus = .degraded
}
public enum Handoff: String, SafeStringEnum { case complete, incomplete; public static let fallback: Handoff = .incomplete }
public enum FreshnessStatus: String, SafeStringEnum {
    case fresh, changed, conflicting
    public static let fallback: FreshnessStatus = .conflicting
}
public struct Freshness: Codable, Sendable, Equatable {
    public struct Change: Codable, Sendable, Equatable { public var kind: String; public var path: String? }
    public struct NotRun: Codable, Sendable, Equatable { public var check: String; public var reason: String }
    public var status: FreshnessStatus
    public var checkedAt: Double
    public var changes: [Change]
    public var checksRun: [String]?
    public var checksNotRun: [NotRun]
    /// m9 v4 §1: `fresh` only if all six checks ran and found nothing; re-checked client-side.
    public static let allChecks: Set<String> = ["head", "branch", "tree-vs-snapshot", "files-since-ledger", "new-records", "lease"]
    public var effectiveStatus: FreshnessStatus {
        guard status == .fresh else { return status }
        let ran = Set(checksRun ?? [])
        return (ran == Self.allChecks && checksNotRun.isEmpty && changes.isEmpty) ? .fresh : .changed
    }
}
public struct TakeoverResult: Codable, Sendable, Equatable {
    public struct Briefing: Codable, Sendable, Equatable { public var text: String; public var sections: [String] }
    public struct Snapshot: Codable, Sendable, Equatable { public var pinned: String?; public var error: String? }
    public var status: TakeoverStatus
    public var handoff: Handoff
    public var refusedBecause: String?
    public var health: HealthReport
    public var freshness: Freshness?
    public var briefing: Briefing?
    public struct EditGate: Codable, Sendable, Equatable { public var enforcement: String; public var blockedBy: [String] }
    public struct Lease: Codable, Sendable, Equatable { public var granted: Bool }
    public var snapshot: Snapshot
    public var lease: Lease?
    public var editGate: EditGate?
    public var isolation: IsolationLabel
    public var auditId: String?
    /// m9 v4 §4: complete iff health ok AND freshness non-null AND lease granted AND snapshot pinned AND audit
    /// written; re-checked client-side. (The app itself never calls takeover_task: an unproven caller cannot write,
    /// m10 v5 §1. This rule is used for results the app is shown, e.g. a future `user` identity, R1.)
    public var isComplete: Bool {
        status == .complete && handoff == .complete && health.effectiveOverall == .ok
            && freshness != nil && snapshot.pinned != nil && lease?.granted == true && auditId != nil
    }
}

/// m10 §4.2 `worktree_status` data (strict, M11; `packages/daemon/src/worktree/status.ts`). The lease view carries the
/// holder's APP and a state (`held | idle | expired | ended | interrupted | invalid`), never a session id.
public struct WorktreeStatus: Codable, Sendable, Equatable {
    public struct Worktree: Codable, Sendable, Equatable {
        public struct Lease: Codable, Sendable, Equatable { public var app: AppName?; public var state: String }
        public var path: String
        public var worktreeId: String
        public var branch: String?
        public var dirty: Bool?
        public var task: String?
        public var lease: Lease?
    }
    public var worktrees: [Worktree]
}

public struct LeaseHolder: Codable, Sendable, Equatable {
    public var app: AppName
    public var sessionId: String
    public var heartbeatAt: Double?
}

/// m10 §4.2 `task_status` data, as `packages/daemon/src/fn/views.ts` returns it: the task is `{id, branch, status,
/// openedAt}` (no worktree, no ticket) and every item is a work item `{id, state, because, provenance, resolution, title,
/// decision, reason}`. `lease` is always null today (the view does not fill it): the lease comes from `worktree_status`.
public struct TaskStatus: Codable, Sendable, Equatable {
    public struct Task: Codable, Sendable, Equatable {
        public var id: String
        public var branch: String?
        public var status: String?
        public var openedAt: Double?
    }
    public struct Item: Codable, Sendable, Equatable {
        public struct Resolution: Codable, Sendable, Equatable { public var kind: String; public var at: Double? }
        public var id: String
        public var state: String          // done | probably-done | uncertain | remaining
        public var because: [String]?
        public var provenance: String     // recorded | declared | inferred
        public var resolution: Resolution?
        public var title: String?
        public var decision: ContentDecision
        public var reason: String?
    }
    public var task: Task
    public var items: [Item]
    public var lease: LeaseHolder?
}

// MARK: search, timeline

public enum ContentDecision: String, SafeStringEnum {
    case content, metadataOnly = "metadata-only"
    public static let fallback: ContentDecision = .metadataOnly
}
/// m10 §4.2 `search_history` data. Only content-decided hits come back; withheld hits are not counted.
public struct SearchResult: Codable, Sendable, Equatable {
    public var hits: [SearchHit]
    public var truncated: Bool
}
public struct SearchHit: Codable, Sendable, Equatable {
    public var app: AppName
    public var sessionId: String
    public var recordId: String
    public var at: Double
    public var atSource: String?
    public var kind: String
    public var snippet: String?
    /// Not in m10 v1 (only content hits are returned); honoured defensively if a daemon sends it.
    public var decision: ContentDecision?
}

/// m10 §4.2 `timeline` data: one entry per agent action. `changes` is an M13 request (optional field inside
/// the major): file changes with their M7 attribution source, so unknown sources can be listed too.
public struct TimelineResult: Codable, Sendable, Equatable {
    public var entries: [TimelineEntry]
    public var truncated: Bool
    public var changes: [FileChange]?
}
public struct TimelineEntry: Codable, Sendable, Equatable {
    public var at: Double
    public var atSource: String?
    /// m10 v6: both are null for an attribution without a session source (an editor, a script).
    public var app: AppName?
    public var sessionId: String?
    public var kind: String
    public var tool: String?
    public var paths: [String]
    public var summary: String?
    public var decision: ContentDecision
    public var reason: String?
}
/// m7 §2 AttributionV1 subset.
public struct FileChange: Codable, Sendable, Equatable {
    public struct Source: Codable, Sendable, Equatable {
        public var kind: String
        public var app: AppName?
        public var tool: String?
    }
    public var path: String
    public var at: Double
    public var change: String
    public var source: Source
    public var confidence: String
    public var revertOf: JSONValue?
    public var conflict: JSONValue?
}

// MARK: snapshots and restore (interfaces §3)

public enum CoverageClass: String, SafeStringEnum {
    case protected, excluded, excludedButTracked = "excluded-but-tracked", partial
    public static let fallback: CoverageClass = .partial
}
/// m6 v6 §5 SnapshotRow subset, as `snapshots.list` returns it (raw rows, no envelope).
public struct SnapshotSummary: Codable, Sendable, Equatable {
    public struct Pin: Codable, Sendable, Equatable { public var reason: String }
    public var id: String
    public var capturedAt: Double
    public var trigger: String
    public var branch: String?
    public var integrity: String
    public var pins: [Pin]
    public var pinned: Bool { !pins.isEmpty }
}
/// m6 v6 §3 CoverageReportV1, as `snapshots.report {id}` returns it: every non-protected path, never skipped.
public struct CoverageReport: Codable, Sendable, Equatable {
    public struct Counts: Codable, Sendable, Equatable {
        public var protected: Int
        public var excluded: Int
        public var excludedButTracked: Int
        public var partial: Int
        enum CodingKeys: String, CodingKey { case protected, excluded, excludedButTracked = "excluded-but-tracked", partial }
    }
    public struct Entry: Codable, Sendable, Equatable {
        public var path: String
        public var `class`: CoverageClass
        public var reasons: [String]
        public var note: String?
    }
    public var snapshot: String
    public var counts: Counts
    public var entries: [Entry]
    public var notes: [String]
}
/// m6 v6 §4 RestorePreview (human path only).
public struct RestorePreview: Codable, Sendable, Equatable {
    public struct File: Codable, Sendable, Equatable {
        public var path: String
        public var `class`: CoverageClass
        public var reasons: [String]
        public var action: String          // restore | create | unchanged | not-restorable | report-only | blocked
        public var diff: Diff?
    }
    public struct Diff: Codable, Sendable, Equatable { public var added: Int; public var removed: Int }
    public struct Target: Codable, Sendable, Equatable { public var kind: String }
    public var token: String
    public var snapshot: String
    public var target: Target?
    public var expiresAt: Double?
    public var files: [File]
}
/// m6 v6 §4 RestoreResult: `preRestoreSnapshot` is null for `new-branch` / `new-worktree` (with a `note`).
public struct RestoreResult: Codable, Sendable, Equatable {
    public var preRestoreSnapshot: String?
    public var note: String?
    public var restored: [String]
    public var blocked: [String]?
    public var branch: String?
}

// MARK: approvals, releases, alerts, quota

public struct ReleaseInfo: Codable, Sendable, Equatable {
    public struct SessionRef: Codable, Sendable, Equatable { public var app: AppName; public var sessionId: String }
    public var id: String
    public var session: SessionRef
    public var toApps: [AppName]
    /// Not in `aihub release list` output (plain text: id, session, apps, active|revoked); present in a JSON form (R8).
    public var grantedAt: Double?
    public var revokedAt: Double?
    public var revoked: Bool?
    public var isActive: Bool { revoked != true && revokedAt == nil }
}

public enum ApprovalKind: String, SafeStringEnum {
    case sessionRelease = "session-release", install, dependency, historyEnable = "history-enable", unknown
    public static let fallback: ApprovalKind = .unknown
}
/// M13 request R7 (structured, no free text the app would show as a command): the app renders the change lines and
/// BUILDS the Terminal command itself from these fields; anything it cannot validate is shown as unverifiable.
public struct ApprovalRequest: Codable, Sendable, Equatable {
    public struct Requester: Codable, Sendable, Equatable {
        public var app: String            // m10 §1 derived identity: claude|codex|cursor|user|unknown-agent
        public var proven: Bool
    }
    public struct SessionRef: Codable, Sendable, Equatable { public var app: AppName; public var sessionId: String }
    /// m12 `aihub install plan` output (install-cli.ts): `{token, insertions[{target, existedBefore, insertions[{pointer,
    /// text}]}]}`; `text` is AI Hub's own text. `home`, `hubHome` and `realHome` are part of request R7 (not in the CLI
    /// output): the approval is bound to them, so the app needs them to build the apply command.
    public struct InstallPlan: Codable, Sendable, Equatable {
        public struct Insertion: Codable, Sendable, Equatable { public var pointer: String; public var text: String }
        public struct File: Codable, Sendable, Equatable { public var target: String; public var existedBefore: Bool?; public var insertions: [Insertion] }
        public var token: String
        public var home: String?
        public var hubHome: String?
        public var realHome: Bool?
        public var insertions: [File]
    }
    public struct Dependency: Codable, Sendable, Equatable { public var name: String; public var version: String }
    public var id: String
    public var kind: ApprovalKind
    public var requestedAt: Double
    public var requestedBy: Requester
    public var session: SessionRef?
    public var toApps: [AppName]?
    public var install: InstallPlan?
    public var dependency: Dependency?
}

public enum AlertSeverity: String, SafeStringEnum {
    case info, warning, critical
    public static let fallback: AlertSeverity = .warning
}
public struct HubAlert: Codable, Sendable, Equatable {
    public var id: String
    public var at: Double
    public var severity: AlertSeverity
    public var kind: String
    public var title: String
    public var detail: String
    public var acknowledged: Bool
    /// R10: derived identity of whoever acknowledged it. Only `user` counts as seen; anything else (or missing)
    /// keeps a critical alert in the unacknowledged group.
    public var ackedBy: String?
    public var acknowledgedByUser: Bool { acknowledged && ackedBy == "user" }
}

/// M13 request: `aihub daemon status --json` (CLI reads run/ files; the app never does). Lets the app explain
/// "daemon down" (not installed, stopped, restart guard tripped) without reading hub files itself.
public struct DaemonDiagnosis: Codable, Sendable, Equatable {
    public var running: Bool
    public var restartGuardTripped: Bool
    public var launchdLoaded: Bool?
}

public struct QuotaStatus: Codable, Sendable, Equatable {
    public struct Repo: Codable, Sendable, Equatable {
        public var repo: String
        public var usedBytes: Double
        public var quotaBytes: Double
        public var pinnedBytes: Double
    }
    public var totalUsedBytes: Double
    public var totalQuotaBytes: Double
    public var repos: [Repo]
}
