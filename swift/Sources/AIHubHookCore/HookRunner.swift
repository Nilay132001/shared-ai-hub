// HookRunner.swift — Task 2.9: the whole fast path for one hook call. Reads only small files under the hub home and the
// worktree's `.git/HEAD`; writes only under the hub home (state/seen, state/taint, clones, spool). The spool gets reason
// classes, hashes, decisions and paths (secret-pattern paths as hashes), never command text, secret values or output. Never opens SQLite, never talks to
// a daemon (there is none yet), never uses the network.
//
// Output contract (M0, Claude and Codex): deny = exit 2 + one reason line on stderr; context = JSON on stdout, exit 0;
// allow = exit 0 (notes on stderr). Failure rule (spec §8): an internal error allows, except when the command matched a
// fail-closed class (deny or risky list), which denies. Cursor: BLOCKED — allow with a note, nothing else.
import Darwin
import Foundation

public struct HookOutcome: Equatable, Sendable {
    public var exitCode: Int32
    public var stdout: [UInt8]
    public var stderr: String
}

public struct HookArgs: Equatable, Sendable {
    public let app: App
    public let event: String

    /// Exactly `--app <claude|codex|cursor> --event <Name>` in either order; nothing else (Task 2.12).
    public static func parse(_ argv: [String]) -> HookArgs? {
        guard argv.count == 4 else { return nil }
        var app: App?, event: String?
        var i = 0
        while i < 4 {
            switch argv[i] {
            case "--app" where app == nil: app = App(rawValue: argv[i + 1])
            case "--event" where event == nil:
                let e = argv[i + 1]
                event = !e.isEmpty && e.utf8.count <= 64 && e.utf8.allSatisfy({ ($0 >= 65 && $0 <= 90) || ($0 >= 97 && $0 <= 122) }) ? e : nil
            default: return nil
            }
            i += 2
        }
        guard let a = app, let e = event else { return nil }
        return HookArgs(app: a, event: e)
    }
}

public struct HookRunner {
    public var env: [String: String]
    public var now: () -> Int
    public var pid: Int
    public var spoolWriter: SpoolWriter
    /// The agent process of this hook call (Task 2.14; spool `agent`, contract draft v7). Injectable for tests.
    public var agent: () -> AgentProcess?

    public init(env: [String: String], now: @escaping () -> Int = IDs.nowMs, pid: Int = Int(getpid()),
                spoolWriter: SpoolWriter = SystemSpoolWriter(), agent: @escaping () -> AgentProcess? = { AgentIdentity.agent() }) {
        self.env = env; self.now = now; self.pid = pid; self.spoolWriter = spoolWriter; self.agent = agent
    }

    static let cursorNote = "AI Hub: cursor support blocked on M0 Cursor phases; allowing"
    static let argsNote = "AI Hub: hook arguments invalid (only --app and --event are accepted); allowing"
    /// Raw-text markers used only when the payload cannot be parsed: fail closed if it might be a risky command.
    /// Matched case-insensitively on the first 1 MB, only for PreToolUse (fix round 1: plan review I1, security minor 4).
    static let riskyMarkers = ["git push", "push -f", "push --f", "reset --hard", "git clean", "rm -r", "rm -f", "stash drop",
                               "stash clear", "branch -d", "rebase", "filter-branch", "filter-repo", "migrate", "--force", ".env",
                               ".pem", "id_rsa", "id_ed25519", ".claude/projects", ".claude.json", "history.jsonl", ".codex/",
                               "agent-transcripts", ".cursor/", "application support/aihub", "aihub_home", "\\u"]

    public func run(argv: [String], stdin: [UInt8]) -> HookOutcome {
        let started = now()
        guard let args = HookArgs.parse(argv) else { return HookOutcome(exitCode: 0, stdout: [], stderr: Self.argsNote + "\n") }
        if args.app == .cursor { return HookOutcome(exitCode: 0, stdout: [], stderr: Self.cursorNote + "\n") }

        var notes: [String] = []
        let paths: HubPaths?
        do { paths = HubPaths(home: try HubPaths.hubHome(env: env)) } catch {
            paths = nil
            notes.append("AIHUB_HOME is not absolute; hub state and spool are off for this call")
        }
        let policy: Policy
        if let p = paths {
            let loaded = Policy.load(path: p.policyCompiled)
            policy = loaded.policy
            if let n = loaded.note { notes.append(loaded.policy == .builtInDefault ? "\(n); using the built-in conservative default" : n) }
        } else {
            policy = .builtInDefault
        }

        guard let input = HookInput.parse(app: args.app, event: args.event, bytes: stdin) else {
            // fail closed only where a deny means "do not run this tool call": PreToolUse. On UserPromptSubmit, Stop, … an
            // exit 2 would erase the prompt or keep the agent running (spec §8, §11: never block an app except guard denies).
            let text = String(decoding: stdin.prefix(1 << 20), as: UTF8.self).lowercased()
            if args.event == "PreToolUse" && Self.riskyMarkers.contains(where: { text.contains($0) }) {
                return deny("internal-error", "AI Hub: the hook payload could not be read and may be a risky command; blocked.")
            }
            notes.append("hook payload could not be read; allowing")
            return allow(notes)
        }

        var ctx = Context(args: args, input: input, paths: paths, policy: policy, notes: notes)
        let decision = decide(&ctx)
        if let p = paths {
            let rec = record(ctx, decision: decision, hub: p, durMs: now() - started)
            let r = Spool.append(rec.line, file: p.spoolFile, writer: spoolWriter)
            if let n = r.note { ctx.notes.append(n) }
        }
        switch decision {
        case .deny(let reason, let message): return deny(reason, message)
        case .context(let text): return HookOutcome(exitCode: 0, stdout: Packet.output(event: args.event, text: text), stderr: noteText(ctx.notes))
        case .allow: return allow(ctx.notes)
        }
    }

    enum Outcome: Equatable { case allow, deny(String, String), context(String) }

    struct Context {
        let args: HookArgs
        let input: HookInput
        let paths: HubPaths?
        let policy: Policy
        var notes: [String]
        var flags: [String] = []
        var cloneDir: String?
        var worktreeRoot: String?
        var worktreeId: String?
        var sessionKey: String?

        init(args: HookArgs, input: HookInput, paths: HubPaths?, policy: Policy, notes: [String]) {
            self.args = args; self.input = input; self.paths = paths; self.policy = policy; self.notes = notes
            let cwd = input.cwd.isEmpty ? (FS.realpath(".") ?? "/") : input.cwd
            worktreeRoot = IDs.worktreeRoot(cwd: cwd)
            worktreeId = worktreeRoot.map { IDs.worktreeId(canonicalPath: $0) }
            sessionKey = IDs.sessionKey(app: input.app, sessionId: input.sessionId)
        }
    }

    func decide(_ ctx: inout Context) -> Outcome {
        switch ctx.args.event {
        case "PreToolUse": return preToolUse(&ctx)
        case "PostToolUse": postToolUse(&ctx); return .allow
        case "SessionStart": return sessionStart(&ctx)
        default: return .allow
        }
    }

    func guardContext(_ ctx: Context) -> GuardContext {
        let root = ctx.worktreeRoot
        let home = FS.userHome(env)
        var vars: [String: String] = [:]
        for k in ["USER", "LOGNAME"] { if let v = env[k], !v.isEmpty { vars[k] = v } }
        // with a relative AIHUB_HOME state is off, but the default hub home stays restricted (plan review M6)
        return GuardContext(cwd: ctx.input.cwd.isEmpty ? (root ?? "/") : ctx.input.cwd, home: home,
                            hubHome: ctx.paths?.home ?? home + "/Library/Application Support/AIHub", policy: ctx.policy, vars: vars,
                            currentBranch: { dir in Self.branch(at: dir) })
    }

    /// The branch checked out where `dir` points: a git dir (has HEAD, no .git) or any directory inside a work tree.
    /// nil (unknown → protected) when nothing readable is found (security review C2).
    public static func branch(at dir: String) -> String? {
        let d = FS.realpath(dir) ?? dir
        if FS.isRegularFile(d + "/HEAD") && !FS.exists(d + "/.git") { return headBranch(gitDir: d) }
        guard let root = IDs.worktreeRoot(cwd: d) else { return nil }
        return currentBranch(root: root)
    }

    func preToolUse(_ ctx: inout Context) -> Outcome {
        let analysis = Guard.analyze(input: ctx.input, ctx: guardContext(ctx))
        let decision = Guard.decide(analysis, policy: ctx.policy)
        // taint first, so a production-tool command denied by another rule still marks the session (review S2 M2)
        let tools = analysis.findings.filter { $0.cls == .productionTool }.map { "production-tool:\($0.detail)" }
        if !tools.isEmpty, let p = ctx.paths, let key = ctx.sessionKey, let file = p.taintFile(sessionKey: key) {
            do { try Taint.mark(file, app: ctx.input.app, sessionId: ctx.input.sessionId, reasons: tools, nowMs: now()) } catch {
                ctx.notes.append("could not write the session taint marker (\(error))")
                ctx.flags.append("note:taint-write")
            }
        }
        if case .deny(let reason, let message) = decision { return .deny(reason, message) }
        if case .allow(let flags) = decision { ctx.flags += flags }
        guard analysis.writeIntent else { return .allow }
        let failClosed = analysis.findings.contains { ctx.policy.failClosed.contains($0.cls) }
        do {
            return try editChecks(&ctx)
        } catch {
            if failClosed { return .deny("internal-error", "AI Hub: an internal error occurred while checking a risky command; blocked.") }
            ctx.notes.append("internal error during edit checks (\(error)); allowing")
            ctx.flags.append("note:internal-error")
            return .allow
        }
    }

    func editChecks(_ ctx: inout Context) throws -> Outcome {
        let now = self.now()
        if let p = ctx.paths, let wid = ctx.worktreeId {
            switch Lease.check(paths: p, worktreeId: wid, app: ctx.input.app, sessionId: ctx.input.sessionId, nowMs: now,
                               idleMs: ctx.policy.leaseIdleMs) {
            case .held(let holder): return .deny("lease-held", Lease.denyMessage(holder: holder))
            case .invalid(let why): ctx.notes.append(why); ctx.flags.append("note:lease-invalid")
            case .idle(let holder): ctx.flags.append("lease-idle:\(holder.rawValue)")
            default: break
            }
        }
        let verified = ctx.paths.flatMap { p in ctx.sessionKey.flatMap { p.verifiedFile(sessionKey: $0) } }
        // the gate's verification is scoped to this worktree and the current lease epoch (M9 review I4; contract v7)
        var lease: LeaseRecord?
        if ctx.policy.editGate, let p = ctx.paths, let wid = ctx.worktreeId, let f = p.leaseFile(worktreeId: wid),
           let b = try? FS.read(f, limit: 64 << 10) { lease = Lease.parse(b) }
        switch EditGate.check(verifiedFile: verified, app: ctx.input.app, sessionId: ctx.input.sessionId,
                              worktreeId: ctx.worktreeId, lease: lease, enabled: ctx.policy.editGate) {
        case .unverified: return .deny("edit-gate", EditGate.denyMessage)
        case .ioError(let why): ctx.notes.append(why); ctx.flags.append("note:edit-gate-io")
        default: break
        }
        // The files this call edits: an edit tool's paths, or (fix round 1, plan review C1) the literal write targets of a
        // shell command — Codex and Claude both edit through the shell. Unnamed shell writes are flagged, not checked.
        var files: [String] = []
        let cwd = ctx.input.cwd.isEmpty ? (ctx.worktreeRoot ?? "/") : ctx.input.cwd
        if ctx.input.kind.isEdit { files = ctx.input.paths } else if ctx.input.kind == .shell, let c = ctx.input.command {
            let w = Stale.shellWriteTargets(c, home: FS.userHome(env), cwd: cwd)
            files = w.targets
            // safety net (plan review R1): the guard saw write intent but no target was named → never silent
            if w.unnamed || w.targets.isEmpty { ctx.flags.append("stale-unchecked") }
        }
        guard !files.isEmpty, let p = ctx.paths else { return .allow }
        guard let key = ctx.sessionKey, let seen = p.seenFile(sessionKey: key) else {
            // no session id: no view can exist, so the safer fallback is the deny (plan review M14)
            if ctx.policy.staleCheck && files.contains(where: { FS.fileStat(PathClass.normalize($0, cwd: cwd)) != nil }) {
                return .deny("stale-not-read", "AI Hub: the hook payload has no session id, so no read of this file can be on record; "
                    + "edits of existing files are blocked.")
            }
            return .allow
        }
        let stale = try Stale.check(seenFile: seen, files: files, cwd: cwd, maxBytes: ctx.policy.staleMaxBytes)
        if let reason = stale.reason {
            if ctx.policy.staleCheck { return .deny(reason, Stale.denyMessage(stale)) }
            // the controlled off switch (Nilay, 2026-11-13) is visible: spool flag + stderr note on every edit it lets through
            ctx.flags.append("stale-unenforced:\(reason.dropFirst("stale-".count))")
            ctx.notes.append("stale-file protection is off (policy staleCheck=false); this edit would have been denied (\(reason))")
        }
        if stale == .freshByStat { ctx.flags.append("stale-stat-only") }
        let ulid = IDs.ulid(nowMs: now)
        if let dir = p.cloneDir(sessionKey: key, ulid: ulid) {
            let r = try Clone.before(files: files, cwd: cwd, dir: dir, secretPatterns: ctx.policy.secretPatterns)
            ctx.cloneDir = "clones/\(key)/\(ulid)"
            if r.entries.contains(where: { $0.skipped != nil }) { ctx.flags.append("clone-skipped") }
        }
        return .allow
    }

    /// Records the session's own views (Task 2.6): edit/read tools by their paths, Bash by a recognised whole-path reader.
    /// A production-tool command is never a view: a view needs the whole command to be one reader (`cat`, `sed -n`, …),
    /// and the hook never reads tool output (decision 4).
    func postToolUse(_ ctx: inout Context) {
        guard let p = ctx.paths, let key = ctx.sessionKey, let seen = p.seenFile(sessionKey: key) else { return }
        var files: [String] = []
        switch ctx.input.kind {
        case .read, .edit, .patch: files = ctx.input.paths
        case .shell:
            // a recognised whole-path read, or the literal targets of the session's own shell write (plan review C1:
            // without this, its own `sed -i` would make its next edit fail with stale-changed)
            if let c = ctx.input.command,
               !Guard.analyze(command: c, ctx: guardContext(ctx)).findings.contains(where: { $0.cls == .productionTool }) {
                let home = FS.userHome(env)
                let base = ctx.input.cwd.isEmpty ? (ctx.worktreeRoot ?? "/") : ctx.input.cwd
                files = Stale.shellReadPaths(c, home: home) + Stale.shellWriteTargets(c, home: home, cwd: base).targets
            }
        default: break
        }
        if files.isEmpty { return }
        let cwd = ctx.input.cwd.isEmpty ? (ctx.worktreeRoot ?? "/") : ctx.input.cwd
        do { try Stale.record(seenFile: seen, files: files, cwd: cwd, nowMs: now(), maxBytes: ctx.policy.staleMaxBytes) } catch {
            ctx.notes.append("could not record what the session read (\(error))")
            ctx.flags.append("note:seen-write")
        }
    }

    func sessionStart(_ ctx: inout Context) -> Outcome {
        guard let p = ctx.paths, let wid = ctx.worktreeId, let file = p.packetFile(worktreeId: wid) else { return .allow }
        switch Packet.read(file: file, worktreeId: wid) {
        case .missing: return .allow
        case .invalid(let why): ctx.notes.append(why); ctx.flags.append("note:packet-invalid"); return .allow
        case .ok(let r):
            let project = ctx.policy.project(forRoot: ctx.worktreeRoot)
            return .context(Packet.render(r, project: project, app: ctx.input.app, maxBytes: ctx.policy.packetMaxBytes))
        }
    }

    func record(_ ctx: Context, decision: Outcome, hub: HubPaths, durMs: Int) -> HubEventRecord {
        let i = ctx.input
        let source: EventSource = i.toolUseId.map { .recordId($0) } ?? .recordId("ulid:" + IDs.ulid(nowMs: now()))
        let id = IDs.eventId(app: i.app, sessionId: i.sessionId, event: ctx.args.event, source: source)
            ?? FS.sha256Hex("invalid:" + IDs.ulid(nowMs: now()))
        let (d, reason): (String, String?) = {
            switch decision {
            case .allow: return ("allow", nil)
            case .deny(let r, _): return ("deny", r)
            case .context: return ("context", nil)
            }
        }()
        var flags = ctx.flags
        if let key = ctx.sessionKey, let file = hub.taintFile(sessionKey: key), Taint.isTainted(file) { flags.append("tainted") }
        if !ctx.notes.isEmpty && !flags.contains(where: { $0.hasPrefix("note:") }) { flags.append("note:see-stderr") }
        if i.payloadEvent != "" && i.payloadEvent != ctx.args.event { flags.append("event-mismatch") }
        let home = FS.userHome(env), cwd = i.cwd.isEmpty ? "/" : i.cwd
        let storablePaths = i.paths.map { Privacy.storablePath($0, cwd: cwd, home: home, secretPatterns: ctx.policy.secretPatterns) }
        return HubEventRecord(id: id, at: now(), app: i.app, sessionId: i.sessionId, transcriptPath: i.transcriptPath,
                              event: ctx.args.event, worktree: ctx.worktreeId, cwd: i.cwd, tool: i.tool, shape: i.shape,
                              decision: d, reason: reason, paths: storablePaths, clone: ctx.cloneDir, flags: flags, pid: pid, durMs: durMs,
                              agent: agent())
    }

    func deny(_ reason: String, _ message: String) -> HookOutcome {
        HookOutcome(exitCode: 2, stdout: [], stderr: message + "\n")
    }

    func allow(_ notes: [String]) -> HookOutcome { HookOutcome(exitCode: 0, stdout: [], stderr: noteText(notes)) }

    func noteText(_ notes: [String]) -> String { notes.map { "AI Hub: \($0)\n" }.joined() }

    /// The branch named by `<root>/.git/HEAD` (following a `gitdir:` file for linked worktrees); nil if detached/unknown.
    public static func currentBranch(root: String) -> String? {
        var gitDir = root + "/.git"
        if FS.isRegularFile(gitDir), let b = try? FS.read(gitDir, limit: 4096) {
            let s = String(decoding: b, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
            guard s.hasPrefix("gitdir: ") else { return nil }
            let d = String(s.dropFirst("gitdir: ".count))
            gitDir = d.hasPrefix("/") ? d : root + "/" + d
        }
        return headBranch(gitDir: gitDir)
    }

    static func headBranch(gitDir: String) -> String? {
        guard let head = try? FS.read(gitDir + "/HEAD", limit: 4096) else { return nil }
        let s = String(decoding: head, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        guard s.hasPrefix("ref: refs/heads/") else { return nil }
        return String(s.dropFirst("ref: refs/heads/".count))
    }
}
