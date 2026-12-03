import Foundation
import Observation

extension HubClient {
    /// One call as a `Phase`. Never throws: every failure becomes a visible state.
    public func phase<T: Decodable & Sendable>(_ method: HubMethod, _ params: [String: JSONValue] = [:],
                                               as type: T.Type) async -> Phase<T> {
        do throws(HubClientError) {
            return .loaded(try await call(method, params, as: type))
        } catch {
            return .failed(error)
        }
    }
}

/// Hub-wide state every screen reads: M3 `status`, the worktree list and the selected worktree (review C2).
@MainActor @Observable
public final class HubStore {
    public let client: HubClient
    public private(set) var status: Phase<DaemonStatus> = .loading
    public private(set) var worktrees: Phase<WorktreeStatus> = .loading
    /// Every scoped call names this worktree explicitly; the app claims no cwd (m10 v5 §1).
    public var selectedWorktree: String?
    /// How AI Hub identified this app on the last `fn.*` reply (m10 v5 §2 `meta.caller`).
    public private(set) var caller: CallerMeta?

    public init(client: HubClient) { self.client = client }

    public func refresh() async { status = await client.phase(.status, as: DaemonStatus.self) }

    public func refreshCaller() async { caller = await client.lastCaller() }

    public func refreshWorktrees() async {
        worktrees = await client.phase(.worktreeStatus, as: WorktreeStatus.self)
        await refreshCaller()
        if let list = worktrees.value?.worktrees {
            if selectedWorktree == nil || !list.contains(where: { $0.path == selectedWorktree }) {
                selectedWorktree = list.first?.path
            }
        }
    }

    public func context(refreshing: Bool = false) -> ScreenContext {
        ScreenContext(status: status, isStub: client.isStub, worktree: selectedWorktree, worktrees: worktrees,
                      refreshing: refreshing, caller: caller)
    }

    /// Passive menu-bar refresh: M3 `status` only (no content, no audit), every `interval` seconds, while `isActive`.
    public func pollStatus(every interval: Duration = .seconds(60)) async {
        while !Task.isCancelled {
            await refresh()
            try? await Task.sleep(for: interval)
        }
    }
}

@MainActor @Observable
public final class StatusModel {
    let hub: HubStore
    public private(set) var health: [AppName: Phase<HealthReport>] = [:]
    public private(set) var projects: Phase<[ProjectEntry]> = .loading
    /// Only asked for when the socket is down: the CLI (not the app) reads the daemon's run/ files (R3).
    public private(set) var diagnosis: Phase<DaemonDiagnosis>? = nil
    public private(set) var whoami: Phase<WhoAmI>? = nil
    public private(set) var refreshing = false

    public init(hub: HubStore) { self.hub = hub }

    public func load() async {
        refreshing = true
        defer { refreshing = false }
        await hub.refresh()
        if case .failed(.daemonDown) = hub.status {
            diagnosis = await hub.client.phase(.daemonStatus, as: DaemonDiagnosis.self)
        } else { diagnosis = nil }
        whoami = await hub.client.phase(.whoami, as: WhoAmI.self)
        await loadHealth()
        projects = await hub.client.phase(.projectsList, as: [ProjectEntry].self)
        await hub.refreshCaller()
    }

    func loadHealth() async {
        guard let wt = hub.selectedWorktree else { health = [:]; return }
        for app in AppName.agents { health[app] = .loading }
        for app in AppName.agents {
            health[app] = await hub.client.phase(.healthCheck, ["app": .string(app.rawValue), "worktree": .string(wt)], as: HealthReport.self)
        }
    }

    public var presentation: ScreenPresentation {
        StatusPresenter.present(ctx: hub.context(refreshing: refreshing), health: health, projects: projects, diagnosis: diagnosis,
                                whoami: whoami)
    }
    public var icon: MenuBarIcon { MenuBarIcon.from(status: hub.status, health: health) }

    public func perform(_ a: ActionItem) async {
        if a.id == "health" { await loadHealth() } else { await load() }
    }
}

@MainActor @Observable
public final class SearchModel {
    let hub: HubStore
    public var query = ""
    public private(set) var results: Phase<SearchResult>? = nil

    public init(hub: HubStore) { self.hub = hub }

    public func search() async {
        let q = query.trimmingCharacters(in: .whitespaces)
        guard !q.isEmpty else { return }
        results = .loading
        results = await hub.client.phase(.searchHistory, ["query": .string(q)], as: SearchResult.self)
        await hub.refreshCaller()   // any successful fn.* reply tells the app how the hub identified it
    }

    public var presentation: ScreenPresentation { SearchPresenter.present(ctx: hub.context(), query: query, results: results) }

    public func perform(_ a: ActionItem) async {
        guard case .string(let q)? = a.params["query"], !q.isEmpty else { return }
        results = .loading
        results = await hub.client.phase(.searchHistory, ["query": .string(q)], as: SearchResult.self)
        await hub.refreshCaller()
    }
}

@MainActor @Observable
public final class TimelineModel {
    let hub: HubStore
    public private(set) var entries: Phase<TimelineResult> = .loading
    public private(set) var explanation: String? = nil

    public init(hub: HubStore) { self.hub = hub }

    public func load() async {
        entries = .loading
        explanation = nil
        guard let wt = hub.selectedWorktree else { return }
        entries = await hub.client.phase(.timeline, ["worktree": .string(wt)], as: TimelineResult.self)
    }

    public var presentation: ScreenPresentation { TimelinePresenter.present(ctx: hub.context(), entries) }

    public func perform(_ a: ActionItem) async {
        guard a.method == .explainChange, case .string(let path)? = a.params["path"] else { await load(); return }
        // m10 §4.2 explain_change data: {v, path, changes: [{at, change, source, confidence, diff, decision, reason}]}
        struct Explain: Decodable, Sendable {
            struct Change: Decodable, Sendable { let at: Double; let change: String; let source: FileChange.Source; let confidence: String }
            let changes: [Change]
        }
        switch await hub.client.phase(.explainChange, a.params, as: Explain.self) {
        case .loaded(let e):
            explanation = e.changes.isEmpty ? "\(path): no recorded changes." : e.changes.map {
                "\(path) \(sanitizedLine($0.change, max: 20)) at \(Format.time($0.at)): \(TimelinePresenter.sourceText($0.source, confidence: $0.confidence))"
            }.joined(separator: "\n")
        case .failed: explanation = "\(path): explanation not available."
        case .loading: break
        }
    }
}

/// Take Over is read-only in v1 (review I7): task status + per-app readiness (`health_check {app, worktree}`) and a
/// copied prompt. The takeover runs in the target app under its own identity.
@MainActor @Observable
public final class TakeOverModel {
    let hub: HubStore
    public private(set) var task: Phase<TaskStatus> = .loading
    public private(set) var readiness: [AppName: Phase<HealthReport>] = [:]
    public private(set) var copiedFor: AppName? = nil
    public private(set) var copyRefused: AppName? = nil
    let copyToClipboard: @MainActor (String) -> Void

    public init(hub: HubStore, copyToClipboard: @escaping @MainActor (String) -> Void = { _ in }) {
        self.hub = hub
        self.copyToClipboard = copyToClipboard
    }

    public func load() async {
        task = .loading
        readiness = [:]
        copiedFor = nil
        copyRefused = nil
        guard let wt = hub.selectedWorktree else { return }
        task = await hub.client.phase(.taskStatus, ["worktree": .string(wt)], as: TaskStatus.self)
        for app in AppName.agents {
            readiness[app] = await hub.client.phase(.healthCheck, ["app": .string(app.rawValue), "worktree": .string(wt)], as: HealthReport.self)
        }
    }

    public var presentation: ScreenPresentation {
        TakeOverPresenter.present(ctx: hub.context(), task: task, readiness: readiness, copiedFor: copiedFor, copyRefused: copyRefused)
    }

    /// Copies the m9 prompt for the worktree named IN THE ACTION (not the model's current selection), after
    /// re-checking that app's readiness for that worktree, and shows the verdict next to "copied". If the daemon does
    /// not answer, nothing is copied: the prompt would send the agent to a hub that is down (review N5).
    /// Writes nothing to the hub.
    public func perform(_ a: ActionItem) async {
        guard a.id.hasPrefix("prompt:"), case .string(let appRaw)? = a.params["app"], let app = AppName(rawValue: appRaw),
              case .string(let wt)? = a.params["worktree"] else { return }
        let check = await hub.client.phase(.healthCheck, a.params, as: HealthReport.self)
        readiness[app] = check
        if case .failed(let e) = check, e == .daemonDown || e == .timeout {
            copiedFor = nil
            copyRefused = app
            return
        }
        copyToClipboard(TakeOverPresenter.prompt(worktree: wt))
        copyRefused = nil
        copiedFor = app
    }
}

/// Restore: list (read) + human-only actions. With no `HumanPath` (v1) every action is a Terminal hand-off; with one
/// (m10 §5b, not built yet) preview and apply run through it, one at a time.
@MainActor @Observable
public final class RestoreModel {
    let hub: HubStore
    let humanPath: HumanPath?
    let now: @MainActor () -> Date
    public private(set) var snapshots: Phase<[SnapshotSummary]> = .loading
    public private(set) var coverage: Phase<CoverageReport>? = nil
    public private(set) var preview: Phase<RestorePreview>? = nil
    public private(set) var previewBranch: String? = nil
    public private(set) var applied: Phase<RestoreResult>? = nil
    public private(set) var busy = false

    public init(hub: HubStore, humanPath: HumanPath? = nil, now: @escaping @MainActor () -> Date = { Date() }) {
        self.hub = hub
        self.humanPath = humanPath
        self.now = now
    }

    public func load() async {
        snapshots = .loading
        coverage = nil
        guard let wt = hub.selectedWorktree else { return }
        // m6 v6 §8 agent-read `snapshots.list`, filtered by M10 to the caller project.
        snapshots = await hub.client.phase(.snapshotList, ["worktree": .string(wt)], as: [SnapshotSummary].self)
    }

    public var presentation: ScreenPresentation {
        RestorePresenter.present(ctx: hub.context(), snapshots: snapshots, coverage: coverage, hasHumanPath: humanPath != nil,
                                 preview: preview, previewBranch: previewBranch, applied: applied, busy: busy, now: now())
    }

    public func perform(_ a: ActionItem) async {
        if a.method == .snapshotReport {   // a read: m6 v6 §8 `snapshots.report {id}`
            coverage = .loading
            coverage = await hub.client.phase(.snapshotReport, a.params, as: CoverageReport.self)
            return
        }
        guard let path = humanPath, !busy else { return }   // v1: hand-offs never reach perform
        busy = true
        defer { busy = false }
        if a.id.hasPrefix("preview:"), case .string(let snap)? = a.params["snapshot"], case .string(let branch)? = a.params["branch"] {
            applied = nil
            preview = .loading
            previewBranch = branch
            do throws(HubClientError) { preview = .loaded(try await path.restorePreview(snapshot: snap, branch: branch)) }
            catch { preview = .failed(error) }
        } else if a.id.hasPrefix("apply:"), case .string(let token)? = a.params["token"] {
            // Only the token of the preview on screen (review I9).
            guard case .loaded(let p)? = preview, p.token == token else { return }
            applied = .loading
            do throws(HubClientError) { applied = .loaded(try await path.restoreApply(token: token)) }
            catch {
                applied = .failed(error)
                if case .function("preview-stale", _) = error { preview = nil }
            }
        }
    }
}

@MainActor @Observable
public final class ApprovalsModel {
    let hub: HubStore
    public private(set) var approvals: Phase<[ApprovalRequest]> = .loading
    public private(set) var releases: Phase<[ReleaseInfo]> = .loading

    public init(hub: HubStore) { self.hub = hub }

    public func load() async {
        approvals = .loading
        releases = .loading
        await hub.refresh()
        approvals = await hub.client.phase(.approvalsPending, as: [ApprovalRequest].self)
        releases = await hub.client.phase(.releaseList, as: [ReleaseInfo].self)
    }

    public var presentation: ScreenPresentation {
        ApprovalsPresenter.present(ctx: hub.context(), approvals: approvals, releases: releases)
    }

    /// Every action on this screen is a Terminal hand-off; nothing reaches the hub from here.
    public func perform(_ a: ActionItem) async {}
}

@MainActor @Observable
public final class RestrictedModel {
    let hub: HubStore
    public private(set) var projects: Phase<[ProjectEntry]> = .loading
    public init(hub: HubStore) { self.hub = hub }
    public func load() async {
        projects = .loading
        projects = await hub.client.phase(.projectsList, as: [ProjectEntry].self)
    }
    public var presentation: ScreenPresentation { RestrictedPresenter.present(ctx: hub.context(), projects) }
    public func perform(_ a: ActionItem) async { await load() }
}

@MainActor @Observable
public final class DiskModel {
    let hub: HubStore
    public private(set) var quota: Phase<QuotaStatus> = .loading
    public private(set) var refreshing = false
    public init(hub: HubStore) { self.hub = hub }
    public func load() async {
        refreshing = true
        defer { refreshing = false }
        quota = .loading
        await hub.refresh()
        quota = await hub.client.phase(.snapshotQuota, as: QuotaStatus.self)
    }
    public var presentation: ScreenPresentation { DiskPresenter.present(ctx: hub.context(refreshing: refreshing), quota: quota) }
    public func perform(_ a: ActionItem) async { await load() }
}

@MainActor @Observable
public final class AlertsModel {
    let hub: HubStore
    public private(set) var alerts: Phase<[HubAlert]> = .loading
    public init(hub: HubStore) { self.hub = hub }
    public func load() async {
        alerts = .loading
        alerts = await hub.client.phase(.alertsList, as: [HubAlert].self)
    }
    public var presentation: ScreenPresentation { AlertsPresenter.present(ctx: hub.context(), alerts) }
    /// Acknowledging is human-only (R10): hand-off; only Refresh reaches here.
    public func perform(_ a: ActionItem) async { if a.kind == .readOnly { await load() } }
}
