import Foundation

// Pure presenters: (phases) -> ScreenPresentation. All wording rules live here so tests can check them without a
// window. Views render presentations 1:1 and add no claims of their own.

/// What every screen shares: hub status, the stub flag, the selected worktree (review C2) and a refresh flag.
public struct ScreenContext: Sendable {
    public var status: Phase<DaemonStatus>
    public var isStub: Bool
    public var worktree: String?
    public var worktrees: Phase<WorktreeStatus>
    public var refreshing: Bool
    /// m10 v5 §2 `meta.caller` from the last `fn.*` reply: how AI Hub identified this app.
    public var caller: CallerMeta?

    public init(status: Phase<DaemonStatus>, isStub: Bool = false, worktree: String? = nil,
                worktrees: Phase<WorktreeStatus> = .loading, refreshing: Bool = false, caller: CallerMeta? = nil) {
        self.status = status; self.isStub = isStub; self.worktree = worktree; self.worktrees = worktrees
        self.refreshing = refreshing; self.caller = caller
    }

    static let unprovenText = "AI Hub identifies this app as an unproven caller (unknown-agent): it hides worktree data from it and lets it change nothing. Request R1 asks for an identity rule for the signed app."

    var banners: [Banner] {
        HubBanners.from(status, isStub: isStub, refreshing: refreshing)
            + (caller?.isUnproven == true ? [Banner(tone: .info, text: Self.unprovenText)] : [])
    }
    var daemonUp: Bool { status.value != nil }
}

private func offlineOrError<T>(_ phase: Phase<T>, cli: String) -> Body? {
    switch phase {
    case .loading: .loading("Loading…")
    case .failed(let e): Failures.body(e, cli: cli)
    case .loaded: nil
    }
}

/// Body for a worktree-scoped screen when no worktree is selected.
private func noWorktreeBody(_ ctx: ScreenContext) -> Body {
    if case .failed(let e) = ctx.worktrees { return Failures.body(e, cli: "aihub worktrees") }
    if ctx.worktrees.isLoading { return .loading("Loading worktrees…") }
    return .empty(title: "Choose a worktree", message: "Pick a worktree in the toolbar. Every request from this app names the worktree it is about.")
}

private func worktreeFlag(_ ctx: ScreenContext) -> String {
    ctx.worktree.map { " --worktree \(shellQuote($0))" } ?? ""
}

private extension String {
    var checkName: String {
        switch self {
        case "hook-availability": "Hook availability"
        case "daemon-socket": "Daemon socket"
        case "mcp-connectivity": "MCP connectivity"
        case "context-freshness": "Context freshness"
        case "isolation-layers": "Isolation layers"
        default: sanitizedLine(self, max: 40)
        }
    }
}

public extension IsolationLabel {
    var display: String {
        switch self {
        case .notRestricted: "Not restricted"
        case .isolated: "Isolated (L2/L3 layer active for every app that can open it)"
        case .hooksOnly: "hooks-only (not isolated)"
        }
    }
    var tone: Tone { self == .hooksOnly ? .warning : .neutral }
}

/// m9 §4 HealthFailReason codes in words. Unknown codes go through the claim guard.
public func healthReasonText(_ code: String?) -> String? {
    guard let code else { return nil }
    return switch code {
    case "no-hook-event": "no hook event from this session"
    case "hook-event-stale": "last hook event is too old"
    case "codex-hooks-untrusted-or-missing": "Codex hooks missing or not trusted; review them in Codex /hooks"
    case "cursor-blocked": "Cursor hooks not verified yet (Cursor lab phase not run)"
    case "socket-down": "daemon socket did not answer"
    case "socket-unexpected-reply": "daemon socket gave an unexpected reply"
    case "mcp-ping-failed": "aihub MCP server did not answer"
    case "packet-missing": "no Take Over packet for this worktree"
    case "packet-invalid": "Take Over packet is invalid"
    case "packet-behind-events": "Take Over packet is behind the latest events"
    case "packet-commit-not-head": "Take Over packet was verified against another commit"
    case "freshness-conflicting": "sources disagree about the task state"
    case "freshness-incomplete": "some freshness checks could not run"
    case "no-prior-context": "first takeover in this worktree: no earlier context"
    case "probe-error": "the check itself failed"
    default: ClaimGuard.screen(code, cli: "aihub health")
    }
}

// MARK: Menu-bar icon

public enum MenuBarIcon: Equatable, Sendable {
    case checking, ok, degraded, readOnlyDisk, offline

    public var symbol: String {
        switch self {
        case .checking: "ellipsis.circle"
        case .ok: "point.3.connected.trianglepath.dotted"
        case .degraded: "exclamationmark.triangle"
        case .readOnlyDisk: "externaldrive.badge.exclamationmark"
        case .offline: "bolt.horizontal.circle"
        }
    }
    public var accessibilityLabel: String {
        switch self {
        case .checking: "AI Hub: not checked yet"
        case .ok: "AI Hub: running, health checks passing"
        case .degraded: "AI Hub: degraded, open for details"
        case .readOnlyDisk: "AI Hub: disk read-only mode"
        case .offline: "AI Hub: daemon offline"
        }
    }

    /// `status` alone (cheap, no content, no audit) drives the passive icon; health refines it when known.
    public static func from(status: Phase<DaemonStatus>, health: [AppName: Phase<HealthReport>]) -> MenuBarIcon {
        switch status {
        case .loading: return .checking
        case .failed(.daemonDown): return .offline
        case .failed: return .degraded
        case .loaded(let s):
            if s.components?.disk?.mode == .readOnly { return .readOnlyDisk }
            if s.components?.disk?.mode == .unknown || s.state != "running" { return .degraded }
            let anyDegraded = health.values.contains { phase in
                if case .loaded(let h) = phase { return h.effectiveOverall == .degraded }
                if case .failed = phase { return true }
                return false
            }
            return anyDegraded ? .degraded : .ok
        }
    }
}

// MARK: 1. Status & health

public enum StatusPresenter {
    static func callerText(_ c: CallerMeta) -> String {
        let who: String = switch c.app {
        case "claude": "Claude Code"; case "codex": "Codex"; case "cursor": "Cursor"; case "user": "you"
        default: "an unidentified caller (unknown-agent)"
        }
        return "AI Hub identifies this app as \(who)\(c.proven ? "" : ", identity not proven")"
    }

    public static func present(ctx: ScreenContext, health: [AppName: Phase<HealthReport>],
                               projects: Phase<[ProjectEntry]>, diagnosis: Phase<DaemonDiagnosis>? = nil,
                               whoami: Phase<WhoAmI>? = nil) -> ScreenPresentation {
        var banners = ctx.banners
        if case .loaded(let d)? = diagnosis {
            if d.restartGuardTripped {
                banners.append(Banner(tone: .critical, text: "The daemon stopped restarting after repeated crashes (restart guard). Reset it from Terminal once the cause is fixed: aihubd --reset-restart-guard"))
            } else if d.launchdLoaded == false {
                banners.append(Banner(tone: .warning, text: "The daemon is not installed as a background service. Installing it is a separate, approval-gated step."))
            }
        }
        let healthCLI = "aihub health\(worktreeFlag(ctx))"
        let actions = [
            ActionItem(id: "refresh", title: "Refresh", method: .status, kind: .readOnly, cli: Failures.daemonCLI),
            ActionItem(id: "health", title: "Run health check", method: .healthCheck, kind: .readOnly,
                       enabled: ctx.daemonUp && ctx.worktree != nil,
                       disabledReason: ctx.daemonUp ? "Choose a worktree first." : "The daemon is not answering.", cli: healthCLI),
        ]
        if let body = offlineOrError(ctx.status, cli: Failures.daemonCLI) {
            return ScreenPresentation(title: "Status & Health", banners: banners, body: body, actions: actions)
        }
        let s = ctx.status.value!
        var sections: [Section] = []
        let ingest = s.components?.ingest
        sections.append(Section(title: "Daemon", rows: [
            Row(id: "state", title: "Daemon \(sanitizedLine(s.state, max: 20))", detail: "version \(sanitizedLine(s.version, max: 20))",
                tone: s.state == "running" ? .success : .warning),
            Row(id: "ingest", title: "Ingest",
                detail: "backlog \(ingest?.backlog == true ? "yes" : "no"), quarantined lines \(ingest?.quarantined ?? 0), errors \(ingest?.errors ?? 0)",
                tone: (ingest?.errors ?? 0) > 0 || (ingest?.quarantined ?? 0) > 0 ? .warning : .neutral),
        ]))
        var healthRows: [Row] = []
        if ctx.worktree == nil {
            healthRows.append(Row(id: "h-none", title: "Choose a worktree to run the Connection Health Check", tone: .info))
        }
        for app in AppName.agents where ctx.worktree != nil {
            switch health[app] ?? .loading {
            case .loading:
                healthRows.append(Row(id: "h-\(app.rawValue)", title: "\(app.display): checking…"))
            case .failed(let e):
                let why: String = switch e {
                case .daemonDown: "daemon offline"
                case .function("not-found", _): "not visible to this app (AI Hub cannot identify it yet)"
                default: "check could not run"
                }
                healthRows.append(Row(id: "h-\(app.rawValue)", title: "\(app.display): health unknown", detail: why, badge: "Degraded", tone: .warning))
            case .loaded(let h):
                let ok = h.effectiveOverall == .ok
                let firstFailure = h.checks.first { $0.required && $0.status == .failed }
                let detail: String? = firstFailure.map { "\($0.id.checkName) failed: \(healthReasonText($0.reason) ?? ClaimGuard.screen($0.evidence, cli: healthCLI))" }
                    ?? (ok ? nil : "AI Hub's answer was incomplete or inconsistent, so it is not shown as ok")
                healthRows.append(Row(id: "h-\(app.rawValue)", title: "\(app.display): \(ok ? "ok" : "degraded")", detail: detail,
                                      badge: ok ? "OK" : "Degraded", tone: ok ? .success : .warning))
                for c in h.checks {
                    let state = switch c.status { case .ok: "ok"; case .failed: "failed"; case .notApplicable: "not applicable" }
                    healthRows.append(Row(id: "h-\(app.rawValue)-\(c.id)",
                                          title: "  \(c.id.checkName): \(state)\(c.required ? "" : " (informational)")",
                                          detail: [healthReasonText(c.reason), "evidence: \(ClaimGuard.screen(c.evidence, cli: healthCLI))"].compactMap { $0 }.joined(separator: " — "),
                                          tone: c.status == .failed ? (c.required ? .warning : .info) : .neutral))
                }
            }
        }
        sections.append(Section(title: "Connection Health Check (9.9)", rows: healthRows))
        // This app as the hub sees it: m3 v6 `whoami` (kernel peer) + m10 v5 `meta.caller` (derived identity).
        var appRows: [Row] = []
        appRows.append(Row(id: "me-caller", title: ctx.caller.map(callerText)
                               ?? "Not known yet: AI Hub reports how it identifies this app only on a successful request (request R15)",
                           detail: ctx.caller?.isUnproven == true ? "So every worktree request returns not-found and the app can change nothing (m10 §1)" : nil,
                           tone: ctx.caller?.isUnproven == true ? .info : .neutral))
        switch whoami {
        case .loaded(let w)?:
            appRows.append(Row(id: "me-peer", title: w.peer.map { "Kernel peer seen by the daemon: pid \($0.pid), uid \($0.uid)" }
                               ?? "The daemon could not read this app's peer credentials"))
        case .failed?: appRows.append(Row(id: "me-peer", title: "Peer credentials not available from this daemon", tone: .info))
        default: break
        }
        sections.append(Section(title: "This app", rows: appRows))
        if case .loaded(let ps) = projects {
            let restricted = ps.filter { $0.access == .restricted }
            if !restricted.isEmpty {
                sections.append(Section(title: "Restricted projects", rows: restricted.map {
                    Row(id: "p-\($0.root)", title: ($0.root as NSString).lastPathComponent,
                        badge: $0.effectiveIsolation.display, tone: $0.effectiveIsolation.tone)
                }))
            }
        }
        return ScreenPresentation(title: "Status & Health", banners: banners, body: .content(sections), actions: actions)
    }
}

// MARK: 2. Take Over (read-only in v1: review I7, m10 v5 §1 — an unproven caller cannot write)

public enum TakeOverPresenter {
    /// m9 §7 `launchPlan` clipboard text.
    public static func prompt(worktree: String) -> String {
        "In \(worktree), call the AI Hub takeover_task tool (or run `aihub takeover`) before editing."
    }

    /// The write lease comes from `worktree_status` (`{app, state}` of the selected worktree), not from `task_status`,
    /// whose `lease` is always null on main (views.ts). Never says "nobody" for data it does not have.
    static func leaseRow(_ ctx: ScreenContext, worktree wt: String) -> Row {
        guard let list = ctx.worktrees.value?.worktrees, let row = list.first(where: { $0.path == wt }) else {
            return Row(id: "lease", title: "Write lease: unknown", detail: "The worktree list did not report it.", tone: .info)
        }
        guard let lease = row.lease else { return Row(id: "lease", title: "Write lease: nobody holds it") }
        let holder = lease.app?.display ?? "an app"
        switch lease.state {
        case "held": return Row(id: "lease", title: "Write lease: \(holder) (active)")
        case "idle": return Row(id: "lease", title: "Write lease: \(holder) (idle)",
                                detail: "An idle holder keeps the lease until its session ends; taking it over from here is not possible.", tone: .info)
        case "expired", "ended", "interrupted":
            return Row(id: "lease", title: "Write lease: free (last held by \(holder), \(lease.state))")
        default: return Row(id: "lease", title: "Write lease: unreadable", detail: "The lease file could not be read.", tone: .warning)
        }
    }

    public static func present(ctx: ScreenContext, task: Phase<TaskStatus>, readiness: [AppName: Phase<HealthReport>],
                               copiedFor: AppName?, copyRefused: AppName? = nil) -> ScreenPresentation {
        let banners = ctx.banners
        guard let wt = ctx.worktree else {
            return ScreenPresentation(title: "Take Over", banners: banners, body: noWorktreeBody(ctx))
        }
        let copyActions = AppName.agents.map { app in
            ActionItem(id: "prompt:\(app.rawValue)", title: "Copy takeover prompt for \(app.display)", method: .healthCheck,
                       kind: .readOnly, enabled: ctx.daemonUp, disabledReason: "The daemon is not answering; the prompt would send the agent to a hub that is down.",
                       cli: "aihub takeover --worktree \(shellQuote(wt)) --to \(app.rawValue)",
                       params: ["app": .string(app.rawValue), "worktree": .string(wt)])
        }
        if let body = offlineOrError(task, cli: "aihub status --worktree \(shellQuote(wt))") {
            return ScreenPresentation(title: "Take Over", banners: banners, body: body, actions: copyActions)
        }
        let t = task.value!
        var sections = [Section(title: "Task", rows: [
            Row(id: "task", title: "Task \(sanitizedLine(t.task.id, max: 64))",
                detail: "\(wt)\(t.task.branch.map { " · \($0)" } ?? "")"),
            leaseRow(ctx, worktree: wt),
        ] + t.items.map { item in
            Row(id: "item-\(item.id)", title: item.decision == .metadataOnly || item.title == nil
                    ? "Metadata only: \(sanitizedLine(item.reason ?? "policy", max: 64))" : item.title!,
                detail: ([item.provenance] + (item.because ?? []).prefix(2).map { sanitizedLine($0, max: 60) }).joined(separator: " · "),
                badge: item.state,
                tone: item.state == "uncertain" ? .warning : (item.title == nil ? .info : .neutral))
        })]
        sections.append(Section(title: "Ready to take over?", rows: AppName.agents.map { app in
            switch readiness[app] ?? .loading {
            case .loading: Row(id: "r-\(app.rawValue)", title: "\(app.display): checking…")
            case .failed: Row(id: "r-\(app.rawValue)", title: "\(app.display): unknown", detail: "the health check could not run", badge: "Degraded", tone: .warning)
            case .loaded(let h):
                h.effectiveOverall == .ok
                    ? Row(id: "r-\(app.rawValue)", title: "\(app.display): every required check passed", badge: "OK", tone: .success)
                    : Row(id: "r-\(app.rawValue)", title: "\(app.display): a takeover now would be degraded",
                          detail: h.checks.first { $0.required && $0.status == .failed }.map { "\($0.id.checkName) failed: \(healthReasonText($0.reason) ?? "see aihub health")" },
                          badge: "Degraded", tone: .warning)
            }
        } + [Row(id: "how", title: "The takeover itself runs in the target app, under that app's identity: it moves the lease, pins a snapshot and reports complete or degraded there. This app only checks readiness and copies the prompt.", tone: .info)]
            + (copiedFor.map { app in
                let verdict: String = switch readiness[app] {
                case .loaded(let h)?: h.effectiveOverall == .ok ? "readiness: every required check passed" : "readiness: degraded — the takeover will report which check failed"
                default: "readiness: unknown"
                }
                return [Row(id: "copied", title: "Prompt for \(app.display) copied to the clipboard; \(verdict)",
                            tone: verdict.hasPrefix("readiness: every") ? .success : .warning)]
            } ?? [])
            + (copyRefused.map { [Row(id: "not-copied", title: "Prompt for \($0.display) not copied: the daemon did not answer", tone: .critical)] } ?? [])))
        // m8 §5: promoting an inferred item to recorded is a user-only act; Terminal hand-off.
        let confirms = t.items.filter { $0.provenance == "inferred" }.map { item in
            let cmd = TerminalCommand.confirmItem(id: item.id).commandLine
            return ActionItem(id: "confirm:\(item.id)", title: "Confirm \"\(sanitizedLine(item.title ?? item.id, max: 40))\"…", method: .confirmItem,
                              kind: .cliHandoff(changes: ["Records this inferred item as confirmed by you (provenance becomes recorded, source user-confirmation)",
                                                          "Agents see it as recorded from then on"], command: cmd),
                              cli: cmd ?? "aihub confirm")
        }
        return ScreenPresentation(title: "Take Over", banners: banners, body: .content(sections), actions: copyActions + confirms)
    }
}

// MARK: 3. Search

public enum SearchPresenter {
    static let scopeNote = "Results come from all three apps. Sessions this app may not read (restricted projects, tainted sessions, apps without access) are not listed and not counted. AI Hub shows an unidentified app only what every app may see."

    public static func present(ctx: ScreenContext, query: String, results: Phase<SearchResult>?) -> ScreenPresentation {
        let trimmed = query.trimmingCharacters(in: .whitespaces)
        let cli = "aihub search \(shellQuote(trimmed.isEmpty ? "TEXT" : trimmed))"
        let action = ActionItem(id: "search", title: "Search", method: .searchHistory, kind: .readOnly,
                                enabled: !trimmed.isEmpty, disabledReason: "Type something to search for.", cli: cli,
                                params: ["query": .string(trimmed)])
        let banners = ctx.banners
        guard let results else {
            return ScreenPresentation(title: "Search", banners: banners, body: .empty(title: "Search history", message: scopeNote), actions: [action])
        }
        if let body = offlineOrError(results, cli: cli) {
            return ScreenPresentation(title: "Search", banners: banners, body: body, actions: [action])
        }
        let r = results.value!
        if r.hits.isEmpty {
            return ScreenPresentation(title: "Search", banners: banners,
                                      body: .empty(title: "No results", message: "Nothing you may read matched. " + scopeNote), actions: [action])
        }
        let rows = r.hits.enumerated().map { i, h -> Row in
            let head = "\(h.app.display) · \(sanitizedLine(h.kind, max: 30)) · \(Format.time(h.at))\(h.atSource == "fallback" ? " (time approximate)" : "")"
            if h.decision == .metadataOnly || h.snippet == nil {
                return Row(id: "\(i)", title: head, detail: "Session \(sanitizedLine(h.sessionId, max: 64)): metadata only", badge: "Metadata only", tone: .info)
            }
            return Row(id: "\(i)", title: head, detail: h.snippet, badge: "Redacted (best effort)")
        }
        var sections = [Section(title: "\(r.hits.count) results", rows: rows)]
        if r.truncated { sections.append(Section(title: "More", rows: [Row(id: "trunc", title: "More results exist; narrow the search")])) }
        return ScreenPresentation(title: "Search", banners: banners, body: .content(sections), actions: [action])
    }
}

// MARK: 4. Timeline

public enum TimelinePresenter {
    /// m7 §2 AttributionSource in words. Anything not matched to an agent tool event is unknown.
    public static func sourceText(_ s: FileChange.Source, confidence: String) -> String {
        switch s.kind {
        case "agent-edit-tool": "\(s.app?.display ?? "Agent") · \(sanitizedLine(s.tool ?? "edit tool", max: 30))\(confidence == "exact" ? " (exact match)" : "")"
        case "agent-shell-window": "\(s.app?.display ?? "Agent") · during a shell command (time window, not exact)"
        case "agent-mcp": "\(s.app?.display ?? "Agent") · through an MCP tool"
        case "hub-restore": "AI Hub restore"
        case "cursor-tab": "Unknown source (Cursor Tab attribution not verified yet)"
        default: "Unknown source (possibly you, a formatter or an editor)"
        }
    }

    public static func present(ctx: ScreenContext, _ phase: Phase<TimelineResult>) -> ScreenPresentation {
        let banners = ctx.banners
        guard let wt = ctx.worktree else {
            return ScreenPresentation(title: "Timeline", banners: banners, body: noWorktreeBody(ctx))
        }
        let cli = "aihub timeline --worktree \(shellQuote(wt))"
        let actions = [ActionItem(id: "refresh", title: "Refresh", method: .timeline, kind: .readOnly, cli: cli, params: ["worktree": .string(wt)])]
        if let body = offlineOrError(phase, cli: cli) {
            return ScreenPresentation(title: "Timeline", banners: banners, body: body, actions: actions)
        }
        let t = phase.value!
        if t.entries.isEmpty && (t.changes ?? []).isEmpty {
            return ScreenPresentation(title: "Timeline", banners: banners,
                                      body: .empty(title: "No activity yet", message: "Agent actions in this worktree appear here with the app that ran them; file changes no agent tool explains appear as unknown."),
                                      actions: actions)
        }
        var sections: [Section] = []
        sections.append(Section(title: "Agent actions", rows: t.entries.enumerated().map { i, e in
            let head = "\(e.app?.display ?? "Unknown app") · \(sanitizedLine(e.tool ?? e.kind, max: 30)) · \(Format.time(e.at))"
            let detail: String = e.decision == .metadataOnly
                ? "Metadata only: \(sanitizedLine(e.reason ?? "policy", max: 64))"
                : ([e.paths.isEmpty ? nil : e.paths.joined(separator: ", "), e.summary].compactMap { $0 }.joined(separator: " · "))
            return Row(id: "a\(i)", title: head, detail: detail.isEmpty ? nil : detail,
                       badge: e.decision == .metadataOnly ? "Metadata only" : nil, tone: e.decision == .metadataOnly ? .info : .neutral)
        }))
        if let changes = t.changes {
            sections.append(Section(title: "File changes and their source", rows: changes.sorted { $0.at < $1.at }.enumerated().map { i, c in
                var badge: String? = nil
                var tone: Tone = (c.source.kind == "unknown" || c.source.kind == "cursor-tab") ? .info : .neutral
                if c.revertOf != nil && c.revertOf != .null { badge = "Reverted an earlier change"; tone = .warning }
                if c.conflict != nil && c.conflict != .null { badge = "Conflict: several sources"; tone = .warning }
                return Row(id: "c\(i)", title: "\(c.path) (\(sanitizedLine(c.change, max: 20)))",
                           detail: "\(sourceText(c.source, confidence: c.confidence)) · \(Format.time(c.at))", badge: badge, tone: tone)
            }))
        } else {
            sections.append(Section(title: "File changes and their source", rows: [
                Row(id: "nochanges", title: "This daemon does not report file changes yet; changes from unknown sources are not listed here", tone: .info)]))
        }
        if t.truncated { sections.append(Section(title: "More", rows: [Row(id: "trunc", title: "Older entries exist")])) }
        let paths = Array(Set(t.entries.flatMap(\.paths) + (t.changes ?? []).map(\.path))).sorted().prefix(50)
        return ScreenPresentation(title: "Timeline", banners: banners, body: .content(sections),
                                  actions: actions + paths.map {
                                      ActionItem(id: "explain:\($0)", title: $0, method: .explainChange, kind: .readOnly,
                                                 cli: "aihub explain \(shellQuote($0)) --worktree \(shellQuote(wt))",
                                                 params: ["path": .string($0), "worktree": .string(wt)], group: "Explain a file…",
                                                 accessibilityLabel: "Explain \($0)")
                                  })
    }
}

// MARK: 5. Restore (human-only since m6 v6: review C1)

public extension CoverageClass {
    /// §5.1 classes, worded without claims. The §5.1 "protected" class is shown as "Exact restore".
    var display: String {
        switch self {
        case .protected: "Exact restore"
        case .partial: "Partially recoverable"
        case .excludedButTracked: "Not stored by AI Hub (git still has it)"
        case .excluded: "Never captured"
        }
    }
}

public enum RestorePresenter {
    static func reasonText(_ reasons: [String]) -> String {
        reasons.isEmpty ? "no reason given" : reasons.map { reasonText($0) }.joined(separator: "; ")
    }
    static func reasonText(_ r: String?) -> String {
        switch r {
        case "too-large": "larger than 50 MB: change detected, content not stored"
        case "unstable": "changed during capture"
        case "symlink": "link target text only"
        case "secret-pattern": "matches a secret pattern"
        case "gitignored": "gitignored"
        case "lfs-pointer": "Git LFS pointer only"
        case "submodule": "submodule commit only"
        case "nested-repo": "a nested repository"
        case "no-pre-edit-clone": "edited without a pre-edit copy: only as of the next capture point"
        case let r?: sanitizedLine(r, max: 40)
        case nil: "no reason given"
        }
    }

    static func snapshotLabel(_ s: SnapshotSummary) -> String { "\(Format.time(s.capturedAt)) · \(sanitizedLine(s.trigger, max: 30))" }

    /// m6 v6 §4 restore targets. The app offers only `newBranch`; the others are listed so the change list is always
    /// derived from the target kind (review N1).
    public enum TargetKind: String, Sendable { case newBranch = "new-branch", newWorktree = "new-worktree", files }

    /// Everything a restore changes, by target kind (m6 v6 §4): a pre-restore capture happens ONLY for `files`
    /// targets (it writes the source worktree); `new-branch` and `new-worktree` take none.
    public static func restoreChanges(target: TargetKind, snapshot: String, branch: String?, restorable: Int? = nil,
                                      notRestorable: [String] = [], unchanged: Int? = nil, blocked: [String] = []) -> [String] {
        var c: [String] = []
        switch target {
        case .newBranch:
            c.append("Creates the branch \(branch ?? "aihub-restore/<snapshot>-<time>") in the source repository, starting at the commit recorded with the snapshot")
            c.append("Writes the snapshot's objects into the source repository")
            c.append("No pre-restore snapshot is taken: your current branch and working tree are not written")
        case .newWorktree:
            c.append("Creates a new plain directory with the snapshot's files; the source repository is not written")
            c.append("No pre-restore snapshot is taken: your working tree is not written")
        case .files:
            c.append("Overwrites files in your working tree")
            c.append("Takes a pre-restore snapshot of the current worktree first, pinned for 30 days")
        }
        if let restorable { c.append("Restores \(restorable) file(s) exactly from snapshot \(snapshot)") }
        if let unchanged, unchanged > 0 { c.append("\(unchanged) file(s) are already identical and are left as they are") }
        if !notRestorable.isEmpty { c.append("Cannot restore: \(notRestorable.joined(separator: ", "))") }
        if !blocked.isEmpty { c.append("Will not be written (blocked by something in the way): \(blocked.joined(separator: ", "))") }
        c.append("Partially recoverable, not stored and never-captured files are reported by class, never restored exactly")
        return c
    }

    public static func present(ctx: ScreenContext, snapshots: Phase<[SnapshotSummary]>, coverage: Phase<CoverageReport>?,
                               hasHumanPath: Bool, preview: Phase<RestorePreview>?, previewBranch: String?,
                               applied: Phase<RestoreResult>?, busy: Bool, now: Date) -> ScreenPresentation {
        var banners = ctx.banners
        if !hasHumanPath {
            banners.append(Banner(tone: .info, text: "Restore, pin and unpin are human-only. This app shows exactly what would change and the command; you run it in Terminal, where the CLI shows every file's coverage class and asks for confirmation."))
        }
        guard let wt = ctx.worktree else {
            return ScreenPresentation(title: "Restore", banners: banners, body: noWorktreeBody(ctx))
        }
        let listCLI = "aihub snapshot list --worktree \(shellQuote(wt))"
        if let body = offlineOrError(snapshots, cli: listCLI) {
            return ScreenPresentation(title: "Restore", banners: banners, body: body)
        }
        let snaps = snapshots.value!
        if snaps.isEmpty {
            return ScreenPresentation(title: "Restore", banners: banners,
                                      body: .empty(title: "No snapshots", message: "Snapshots appear after the first capture point in this worktree."))
        }
        var sections = [Section(title: "Snapshots", rows: snaps.map { s in
            Row(id: s.id, title: snapshotLabel(s), detail: s.branch,
                badge: [s.pinned ? "Pinned" : nil, s.integrity == "ok" ? nil : "Integrity \(sanitizedLine(s.integrity, max: 20))"].compactMap { $0 }.joined(separator: " · "),
                tone: s.integrity == "failed" ? .critical : .neutral)
        })]
        var actions: [ActionItem] = []
        for s in snaps {
            let label = snapshotLabel(s)
            let branch = TerminalCommand.restoreBranch(snapshot: s.id, at: now)
            let integrityOK = s.integrity != "failed"
            // m6 v6 §8 `snapshots.report`: a read, so it runs in the app.
            actions.append(ActionItem(id: "coverage:\(s.id)", title: "Coverage of \(label)", method: .snapshotReport, kind: .readOnly,
                                      cli: "aihub snapshot report \(s.id)", params: ["id": .string(s.id)], group: "Coverage…"))
            if hasHumanPath {
                actions.append(ActionItem(id: "preview:\(s.id)", title: "Preview restore of \(label)", method: .restorePreview, kind: .readOnly,
                                          enabled: integrityOK && !busy, disabledReason: integrityOK ? "Another action is running." : "Integrity check failed for this snapshot.",
                                          cli: TerminalCommand.restore(snapshot: s.id, branch: branch).commandLine ?? "aihub restore",
                                          params: ["snapshot": .string(s.id), "branch": .string(branch)], group: "Restore…"))
            } else {
                let cmd = TerminalCommand.restore(snapshot: s.id, branch: branch).commandLine
                actions.append(ActionItem(id: "restore:\(s.id)", title: "Restore \(label)…", method: .restorePreview,
                                          kind: .cliHandoff(changes: restoreChanges(target: .newBranch, snapshot: s.id, branch: branch)
                                                            + ["The CLI lists every file's coverage class and any blocked path, then asks for confirmation"],
                                                            command: cmd),
                                          enabled: integrityOK, disabledReason: "Integrity check failed for this snapshot.",
                                          cli: cmd ?? "aihub restore", group: "Restore…"))
            }
            let pin = s.pinned ? TerminalCommand.snapshotUnpin(id: s.id) : TerminalCommand.snapshotPin(id: s.id)
            actions.append(ActionItem(id: "\(s.pinned ? "unpin" : "pin"):\(s.id)", title: "\(s.pinned ? "Unpin" : "Pin") \(label)…",
                                      method: s.pinned ? .snapshotUnpin : .snapshotPin,
                                      kind: .cliHandoff(changes: s.pinned
                                                        ? ["Removes your pin: retention may drop this snapshot later (automatic handoff pins stay)"]
                                                        : ["Keeps this snapshot until you unpin it; retention and quota never drop pinned snapshots, so it counts against the quota"],
                                                        command: pin.commandLine),
                                      cli: pin.commandLine ?? "aihub snapshot", group: "Pin or unpin…"))
        }
        switch coverage {
        case nil: break
        case .loading?: sections.append(Section(title: "Coverage", rows: [Row(id: "cov-loading", title: "Loading coverage…")]))
        case .failed?: sections.append(Section(title: "Coverage", rows: [Row(id: "cov-err", title: "Coverage could not be read", tone: .warning)]))
        case .loaded(let r)?:
            var rows = [Row(id: "cov-counts", title: "Snapshot \(sanitizedLine(r.snapshot, max: 32)): \(r.counts.protected) exact, \(r.counts.partial) partially recoverable, \(r.counts.excludedButTracked) not stored (git still has them), \(r.counts.excluded) never captured")]
            rows += r.entries.map { e in
                Row(id: "cov-\(e.path)", title: e.path, detail: reasonText(e.reasons), badge: e.class.display, tone: .info)
            }
            rows += r.notes.enumerated().map { i, n in Row(id: "cov-note-\(i)", title: ClaimGuard.screen(n, cli: "aihub snapshot report \(r.snapshot)"), tone: .neutral) }
            sections.append(Section(title: "Coverage (every file not restored exactly)", rows: rows))
        }
        switch preview {
        case nil: break
        case .loading?: sections.append(Section(title: "Preview", rows: [Row(id: "loading", title: "Building preview…")]))
        case .failed(let e)?:
            var stale = false
            if case .function("preview-stale", _) = e { stale = true }
            let refused: Bool = { if case .function("not-approved", _) = e { return true }; return false }()
            sections.append(Section(title: "Preview", rows: [Row(id: "err", title: stale ? "Preview out of date: preview again"
                                                                 : refused ? "Not approved: nothing was written" : "Preview failed", tone: .warning)]))
        case .loaded(let p)?:
            let blockedFiles = p.files.filter { $0.action == "blocked" }
            for cls in [CoverageClass.protected, .partial, .excludedButTracked, .excluded] {
                let files = p.files.filter { $0.class == cls && $0.action != "blocked" }
                guard !files.isEmpty else { continue }
                sections.append(Section(title: "\(cls.display) (\(files.count))", rows: files.map { f in
                    Row(id: "f-\(f.path)", title: f.path,
                        detail: cls == .protected ? (f.action == "unchanged" ? "already identical" : f.diff.map { "+\($0.added) −\($0.removed) lines" }) : reasonText(f.reasons),
                        badge: cls.display, tone: cls == .protected ? .neutral : .info)
                }))
            }
            if !blockedFiles.isEmpty {
                sections.append(Section(title: "Will not be written (\(blockedFiles.count))", rows: blockedFiles.map { f in
                    Row(id: "b-\(f.path)", title: f.path, detail: "blocked: something is in the way (a directory, a symlinked or non-directory parent)",
                        badge: "Blocked", tone: .warning)
                }))
            }
            let target = TargetKind(rawValue: p.target?.kind ?? "") ?? .newBranch
            let restorable = p.files.filter { $0.class == .protected && $0.action != "unchanged" && $0.action != "blocked" }.count
            let unchanged = p.files.filter { $0.action == "unchanged" }.count
            let notRestorable = p.files.filter { $0.action == "not-restorable" }.map(\.path)
            let readOnly = HubBanners.diskMode(ctx.status) == .readOnly
            actions.append(ActionItem(id: "apply:\(p.snapshot)", title: "Restore \(restorable) file(s)…", method: .restoreApply,
                                      kind: .confirmInApp(changes: restoreChanges(target: target, snapshot: p.snapshot, branch: previewBranch,
                                                                                 restorable: restorable, notRestorable: notRestorable,
                                                                                 unchanged: unchanged, blocked: blockedFiles.map(\.path))
                                                          + ["Asks for Touch ID or your password before writing"]),
                                      enabled: !readOnly && !busy,
                                      disabledReason: readOnly ? "The hub's disk is in read-only mode; the CLI uses the same disk mode and would refuse to restore." : "Another action is running.",
                                      cli: previewBranch.flatMap { TerminalCommand.restore(snapshot: p.snapshot, branch: $0).commandLine } ?? "aihub restore",
                                      params: ["token": .string(p.token)]))
        }
        if case .loaded(let r)? = applied {
            var rows = [Row(id: "done", title: "Restored \(r.restored.count) file(s)\(r.branch.map { " to branch \($0)" } ?? "")",
                            detail: r.preRestoreSnapshot.map { "Pre-restore snapshot \($0)" } ?? "No pre-restore snapshot (the working tree was not written)",
                            tone: .success)]
            if let note = r.note { rows.append(Row(id: "note", title: ClaimGuard.screen(note, cli: "aihub snapshot list"))) }
            if let b = r.blocked, !b.isEmpty {
                rows.append(Row(id: "blocked", title: "Not written (blocked): \(b.joined(separator: ", "))", tone: .warning))
            }
            sections.append(Section(title: "Restored", rows: rows))
        } else if case .failed? = applied {
            sections.append(Section(title: "Restored", rows: [Row(id: "fail", title: "Restore did not run", tone: .critical)]))
        }
        return ScreenPresentation(title: "Restore", banners: banners, body: .content(sections), actions: actions)
    }
}

// MARK: 6. Approvals (review I3: the app renders and builds everything from structured fields)

public enum ApprovalsPresenter {
    static func kindText(_ k: ApprovalKind) -> String {
        switch k {
        case .sessionRelease: "Session release"
        case .install: "Install"
        case .dependency: "Dependency"
        case .historyEnable: "Real-history gate"
        case .unknown: "Approval"
        }
    }

    static func requesterText(_ r: ApprovalRequest.Requester) -> String {
        let who: String = switch r.app {
        case "claude": "Claude Code"; case "codex": "Codex"; case "cursor": "Cursor"
        case "user": "you (Terminal)"; default: "an unidentified process"
        }
        return "Requested by \(who)\(r.proven ? "" : " (identity not proven)")"
    }

    /// Title, change lines and command for one request, or nil command when it cannot be verified.
    public static func describe(_ r: ApprovalRequest) -> (title: String, changes: [String], command: String?, note: String?) {
        switch r.kind {
        case .sessionRelease:
            guard let s = r.session, let to = r.toApps, !to.isEmpty,
                  let cmd = TerminalCommand.releaseGrant(app: s.app, sessionId: s.sessionId, to: to).commandLine else {
                return ("Session release (cannot verify this request)", [], nil, "The request is missing or has invalid fields; no command is offered.")
            }
            let targets = to.filter { AppName.agents.contains($0) }.map(\.display).joined(separator: ", ")
            return ("Release \(s.app.display) session \(s.sessionId) to \(targets)",
                    ["Content of \(s.app.display) session \(s.sessionId) (redacted, best effort) may be sent to \(targets)",
                     "Other apps still receive metadata only",
                     "Writes an audit record; you can revoke it later, but content already sent cannot be recalled"], cmd, nil)
        case .install:
            guard let plan = r.install, plan.insertions.contains(where: { !$0.insertions.isEmpty }),
                  let cmd = TerminalCommand.installApply(token: plan.token, home: plan.home ?? "", hubHome: plan.hubHome ?? "",
                                                         realHome: plan.realHome ?? false).commandLine else {
                return ("Install (cannot verify this request)", [], nil, "The request is missing or has invalid fields; no command is offered.")
            }
            return ("Add AI Hub entries to app configs",
                    plan.insertions.flatMap { f in f.insertions.map { "\(sanitizedLine(f.target, max: 40)): add at \(sanitizedLine($0.pointer, max: 80)): \(sanitizedLine($0.text, max: 120))" } }
                    + ["Backups are written first; a file that changed since this plan was made is refused",
                       "Codex hooks still need your review in Codex /hooks afterwards"], cmd, nil)
        case .historyEnable:
            return ("Open the real-history gate",
                    ["Lets AI Hub read real Claude, Codex and Cursor history",
                     "The first pass stores metadata only for projects not marked internal or open",
                     "Run it as shown first: without --approve it only prints the checklist and changes nothing (dry run, exit 2); rerun with --approve to open the gate (sudo asks for your password)"],
                    TerminalCommand.historyEnable.commandLine, nil)
        case .dependency:
            let name = r.dependency.map { "\(sanitizedLine($0.name, max: 60))@\(sanitizedLine($0.version, max: 30))" } ?? "a package"
            return ("Add dependency \(name)", ["Adds \(name) (exact version) to the project"], nil,
                    "Dependencies are approved by Nilay through the coordinator; this app never installs packages.")
        case .unknown:
            return ("Approval of an unknown kind (cannot verify this request)", [], nil, "This app does not know this kind of request; no command is offered.")
        }
    }

    public static func present(ctx: ScreenContext, approvals: Phase<[ApprovalRequest]>, releases: Phase<[ReleaseInfo]>) -> ScreenPresentation {
        let banners = ctx.banners + [Banner(tone: .info, text: "Approvals happen in Terminal. This app shows exactly what would change and a command it builds itself; it never runs a human-only operation.")]
        if let body = offlineOrError(approvals, cli: "aihub approvals") {
            return ScreenPresentation(title: "Approvals", banners: banners, body: body)
        }
        let reqs = approvals.value!
        var sections: [Section] = []
        var actions: [ActionItem] = []
        if !reqs.isEmpty {
            sections.append(Section(title: "Waiting for approval", rows: reqs.map { r in
                let d = describe(r)
                return Row(id: r.id, title: d.title,
                           detail: ([requesterText(r.requestedBy)] + d.changes + [d.note].compactMap { $0 }).joined(separator: "\n"),
                           badge: kindText(r.kind), tone: d.command == nil && r.kind != .dependency ? .critical : .warning)
            }))
            actions += reqs.map { r in
                let d = describe(r)
                return ActionItem(id: "review:\(r.id)", title: "Review: \(d.title)",
                                  method: r.kind == .sessionRelease ? .releaseGrant : r.kind == .historyEnable ? .historyEnable : .installApply,
                                  kind: .cliHandoff(changes: [requesterText(r.requestedBy)] + d.changes + [d.note].compactMap { $0 }, command: d.command),
                                  cli: d.command ?? "aihub approvals")
            }
        }
        if case .loaded(let rels) = releases {
            let active = rels.filter(\.isActive)
            if !active.isEmpty {
                sections.append(Section(title: "Active releases", rows: active.map {
                    Row(id: $0.id, title: "\($0.session.app.display) \(sanitizedLine($0.session.sessionId, max: 64)) → \($0.toApps.map(\.display).joined(separator: ", "))",
                        detail: $0.grantedAt.map { "since \(Format.time($0))" })
                }))
                actions += active.map { rel in
                    let cmd = TerminalCommand.releaseRevoke(id: rel.id).commandLine
                    return ActionItem(id: "revoke:\(rel.id)", title: "Revoke release of \(rel.session.app.display) \(sanitizedLine(rel.session.sessionId, max: 40))…",
                                      method: .releaseRevoke,
                                      kind: .cliHandoff(changes: [
                                        "Stops new content from \(rel.session.app.display) session \(sanitizedLine(rel.session.sessionId, max: 64)) reaching \(rel.toApps.map(\.display).joined(separator: ", "))",
                                        "Content already sent cannot be recalled",
                                        "Writes an audit record",
                                      ], command: cmd), cli: cmd ?? "aihub release revoke")
                }
            }
        }
        if sections.isEmpty {
            return ScreenPresentation(title: "Approvals", banners: banners,
                                      body: .empty(title: "Nothing waiting", message: "Install, release and dependency requests appear here before anything changes."))
        }
        return ScreenPresentation(title: "Approvals", banners: banners, body: .content(sections), actions: actions)
    }
}

// MARK: 7. Restricted projects

public enum RestrictedPresenter {
    static func layerText(_ l: LayerStatus) -> String {
        let name = switch l.layer {
        case "L1-hooks": "L1 hub hooks"
        case "L2-app-controls": "L2 app controls"
        case "L3-os-isolation": "L3 OS isolation"
        case "L4-hub-controls": "L4 hub controls"
        default: sanitizedLine(l.layer, max: 30)
        }
        let cursorNote = (l.app == .cursor && l.layer == "L2-app-controls" && l.status == .unknown) ? " (Cursor not measured yet)" : ""
        return "\(name)\(l.app.map { " · \($0.display)" } ?? ""): \(l.status.rawValue)\(cursorNote) — \(ClaimGuard.screen(l.evidence, cli: "aihub projects"))"
    }

    public static func present(ctx: ScreenContext, _ phase: Phase<[ProjectEntry]>) -> ScreenPresentation {
        let banners = ctx.banners
        let actions = [ActionItem(id: "refresh", title: "Refresh", method: .projectsList, kind: .readOnly, cli: "aihub projects")]
        if let body = offlineOrError(phase, cli: "aihub projects") {
            return ScreenPresentation(title: "Restricted Projects", banners: banners, body: body, actions: actions)
        }
        let ps = phase.value!
        if ps.isEmpty {
            return ScreenPresentation(title: "Restricted Projects", banners: banners,
                                      body: .empty(title: "No projects registered", message: "Unknown repositories are treated as restricted: metadata only."),
                                      actions: actions)
        }
        let restricted = ps.filter { $0.access == .restricted }
        let others = ps.filter { $0.access != .restricted }
        var sections: [Section] = []
        if !restricted.isEmpty {
            sections.append(Section(title: "Restricted (metadata only unless a session is released)", rows: restricted.map { p in
                Row(id: p.root, title: p.root,
                    detail: (["Required: \(p.required.map { sanitizedLine($0, max: 30) }.joined(separator: ", "))"] + p.observed.map(layerText)).joined(separator: "\n"),
                    badge: p.effectiveIsolation.display, tone: p.effectiveIsolation.tone)
            }))
        }
        if !others.isEmpty {
            sections.append(Section(title: "Other projects", rows: others.map { p in
                Row(id: p.root, title: p.root, detail: "Shared with: \(p.providers.map(\.display).joined(separator: ", "))",
                    badge: p.access.rawValue.capitalized)
            }))
        }
        return ScreenPresentation(title: "Restricted Projects", banners: banners, body: .content(sections), actions: actions)
    }
}

// MARK: 8. Disk & quota

public enum DiskPresenter {
    static func modeText(_ m: DiskMode) -> (String, String, Tone) {
        switch m {
        case .normal: ("Normal", "Snapshots and indexing run as usual.", .success)
        case .thin: ("Thin", "Quota ≥ 80 % or less than 10 GiB free: older unpinned snapshots are thinned early.", .info)
        case .pinnedOnly: ("Pinned only", "Quota ≥ 95 % or less than 2 GiB free: only pinned snapshots are taken.", .warning)
        case .readOnly: ("Read-only", "Less than 256 MiB free or a disk-full write: no database writes, ingest paused, events wait in the spool.", .critical)
        case .unknown: ("Unknown", "The daemon reported a mode this app does not know; treated as degraded.", .warning)
        }
    }

    public static func present(ctx: ScreenContext, quota: Phase<QuotaStatus>) -> ScreenPresentation {
        let banners = ctx.banners
        let actions = [ActionItem(id: "refresh", title: "Refresh", method: .status, kind: .readOnly, cli: Failures.daemonCLI)]
        if let body = offlineOrError(ctx.status, cli: Failures.daemonCLI) {
            return ScreenPresentation(title: "Disk & Quota", banners: banners, body: body, actions: actions)
        }
        let disk = ctx.status.value!.components?.disk
        let (name, explain, tone) = modeText(disk?.mode ?? .unknown)
        var sections = [Section(title: "Disk mode", rows: [
            Row(id: "mode", title: "Mode: \(name)", detail: explain, badge: name, tone: tone),
            Row(id: "free", title: "Free on hub volume: \(disk?.freeBytes.map(Format.bytes) ?? "unknown")",
                detail: disk?.enospc == true ? "A write failed with disk full" : nil, tone: disk?.enospc == true ? .critical : .neutral),
            Row(id: "rule", title: "Nothing is deleted to free space; pinned snapshots are kept."),
        ])]
        switch quota {
        case .loaded(let q):
            let pct = q.totalQuotaBytes > 0 ? Int((q.totalUsedBytes / q.totalQuotaBytes * 100).rounded()) : 0
            sections.append(Section(title: "Snapshot quota", rows: [
                Row(id: "total", title: "All repositories: \(Format.bytes(q.totalUsedBytes)) of \(Format.bytes(q.totalQuotaBytes)) (\(pct) %)"),
            ] + q.repos.map { r in
                Row(id: "r-\(r.repo)", title: sanitizedLine(r.repo, max: 80),
                    detail: "\(Format.bytes(r.usedBytes)) of \(Format.bytes(r.quotaBytes)); pinned \(Format.bytes(r.pinnedBytes))")
            }))
        case .failed(.function(code: "unknown-method", _)):
            sections.append(Section(title: "Snapshot quota", rows: [Row(id: "na", title: "Quota not reported by this daemon yet (arrives with M6)")]))
        case .failed:
            sections.append(Section(title: "Snapshot quota", rows: [Row(id: "err", title: "Quota could not be read", tone: .warning)]))
        case .loading:
            sections.append(Section(title: "Snapshot quota", rows: [Row(id: "loading", title: "Loading…")]))
        }
        return ScreenPresentation(title: "Disk & Quota", banners: banners, body: .content(sections), actions: actions)
    }
}

// MARK: 9. Alerts (review I4: only a `user` acknowledgement counts)

public enum AlertsPresenter {
    public static func present(ctx: ScreenContext, _ phase: Phase<[HubAlert]>) -> ScreenPresentation {
        let banners = ctx.banners
        let actions = [ActionItem(id: "refresh", title: "Refresh", method: .alertsList, kind: .readOnly, cli: "aihub alerts")]
        if let body = offlineOrError(phase, cli: "aihub alerts") {
            return ScreenPresentation(title: "Alerts", banners: banners, body: body, actions: actions)
        }
        let order: [AlertSeverity: Int] = [.critical: 0, .warning: 1, .info: 2]
        /// Seen = acknowledged by the user. A critical alert acknowledged by anyone else stays on top.
        func seen(_ a: HubAlert) -> Bool { a.acknowledgedByUser || (a.acknowledged && a.severity != .critical) }
        let alerts = phase.value!.sorted {
            (seen($0) ? 1 : 0, order[$0.severity]!, -$0.at) < (seen($1) ? 1 : 0, order[$1.severity]!, -$1.at)
        }
        if alerts.isEmpty {
            return ScreenPresentation(title: "Alerts", banners: banners,
                                      body: .empty(title: "No alerts", message: "Disk modes, reverts, health failures and format changes appear here."),
                                      actions: actions)
        }
        let rows = alerts.map { a -> Row in
            let byAgent = a.acknowledged && !a.acknowledgedByUser
            let badge = a.acknowledgedByUser ? "Seen" : byAgent ? "Marked seen by \(a.ackedBy.map { $0 == "unknown-agent" ? "an unidentified process" : sanitizedLine($0, max: 20) } ?? "someone unknown"), not you"
                : a.severity.rawValue.capitalized
            return Row(id: a.id, title: ClaimGuard.screen(a.title, cli: "aihub alerts"),
                       detail: "\(ClaimGuard.screen(a.detail, cli: "aihub alerts")) · \(Format.time(a.at))",
                       badge: badge,
                       tone: seen(a) ? .neutral : (a.severity == .critical ? .critical : a.severity == .warning ? .warning : .info))
        }
        let acks = alerts.filter { !$0.acknowledgedByUser }.map { a in
            let cmd = TerminalCommand.alertAck(id: a.id).commandLine
            return ActionItem(id: "ack:\(a.id)", title: "Mark \"\(sanitizedLine(ClaimGuard.screen(a.title, cli: "aihub alerts"), max: 40))\" as seen…", method: .alertAck,
                              kind: .cliHandoff(changes: ["Marks the alert as seen by you; it does not fix the cause"], command: cmd),
                              cli: cmd ?? "aihub alerts ack", group: "Mark as seen…")
        }
        return ScreenPresentation(title: "Alerts", banners: banners, body: .content([Section(title: "Alerts", rows: rows)]), actions: actions + acks)
    }
}
