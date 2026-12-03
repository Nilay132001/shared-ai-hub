import Foundation

/// Loading state shared by every screen model.
public enum Phase<T: Sendable>: Sendable {
    case loading
    case loaded(T)
    case failed(HubClientError)

    public var value: T? { if case .loaded(let v) = self { v } else { nil } }
    public var isLoading: Bool { if case .loading = self { true } else { false } }
}

public enum Tone: String, Sendable { case neutral, info, success, warning, critical }

/// Tone is never shown by colour alone: every tone has a symbol shape and the text says it too.
public extension Tone {
    var symbol: String {
        switch self {
        case .neutral: "circle"
        case .info: "info.circle"
        case .success: "checkmark.circle"
        case .warning: "exclamationmark.triangle"
        case .critical: "xmark.octagon"
        }
    }
}

public struct Banner: Equatable, Sendable, Identifiable {
    public var id: String { text }
    public var tone: Tone
    public var text: String
}

public struct Row: Equatable, Sendable, Identifiable {
    public var id: String
    public var title: String
    public var detail: String?
    public var badge: String?
    public var tone: Tone
    /// VoiceOver reads this instead of the visual parts (combined element).
    public var accessibilityLabel: String

    public init(id: String, title: String, detail: String? = nil, badge: String? = nil, tone: Tone = .neutral,
                accessibilityLabel: String? = nil) {
        self.id = id; self.title = title; self.detail = detail; self.badge = badge; self.tone = tone
        self.accessibilityLabel = accessibilityLabel
            ?? [badge, title, detail].compactMap { $0 }.joined(separator: ", ")
    }
}

public struct Section: Equatable, Sendable, Identifiable {
    public var id: String { title }
    public var title: String
    public var rows: [Row]
}

public enum ActionKind: Equatable, Sendable {
    /// Reads (refresh, search, explain) or local-only effects (copying a prompt). Runs on click.
    case readOnly
    /// A write that runs inside the app after a confirmation dialog listing every change. v1 has none against the hub
    /// (the app is an unproven caller); used only by the m10 §5b human path when it exists.
    case confirmInApp(changes: [String])
    /// Human-only: the app shows exactly what would change and the command it built; a human runs it in Terminal.
    /// `command == nil` → the request could not be verified; no command is offered.
    case cliHandoff(changes: [String], command: String?)
}

public struct ActionItem: Equatable, Sendable, Identifiable {
    public var id: String
    public var title: String
    public var method: HubMethod
    public var kind: ActionKind
    public var enabled: Bool
    public var disabledReason: String?
    /// Same operation from Terminal (parity: every action is also a concrete, runnable `aihub` command).
    public var cli: String
    /// Exactly what `perform` sends (review C2/I9: the confirmed action carries its parameters).
    public var params: [String: JSONValue]
    /// Actions with a group are shown inside one menu of that name (review Minor 5), not as separate buttons.
    public var group: String?
    /// VoiceOver label when the title alone is not enough (e.g. snapshot buttons say time and trigger).
    public var accessibilityLabel: String?

    public init(id: String, title: String, method: HubMethod, kind: ActionKind, enabled: Bool = true,
                disabledReason: String? = nil, cli: String, params: [String: JSONValue] = [:], group: String? = nil,
                accessibilityLabel: String? = nil) {
        self.id = id; self.title = title; self.method = method; self.kind = kind
        self.enabled = enabled; self.disabledReason = enabled ? nil : disabledReason; self.cli = cli
        self.params = params; self.group = group; self.accessibilityLabel = accessibilityLabel
    }

    public var isInAppWrite: Bool { if case .confirmInApp = kind { true } else { false } }
}

public enum Body: Equatable, Sendable {
    case loading(String)
    case empty(title: String, message: String)
    case error(title: String, message: String, cli: String)
    case offline(message: String, cli: String)
    case content([Section])
}

public struct ScreenPresentation: Equatable, Sendable {
    public var title: String
    public var banners: [Banner]
    public var body: Body
    public var actions: [ActionItem]

    public init(title: String, banners: [Banner] = [], body: Body, actions: [ActionItem] = []) {
        self.title = title; self.banners = banners; self.body = body; self.actions = actions
    }

    /// Every user-visible string, for the claim guard and accessibility tests.
    public var allText: [String] {
        var out = [title] + banners.map(\.text)
        switch body {
        case .loading(let s): out.append(s)
        case .empty(let t, let m): out += [t, m]
        case .error(let t, let m, let c): out += [t, m, c]
        case .offline(let m, let c): out += [m, c]
        case .content(let sections):
            for s in sections {
                out.append(s.title)
                for r in s.rows { out += [r.title, r.detail, r.badge, r.accessibilityLabel].compactMap { $0 } }
            }
        }
        for a in actions {
            out += [a.title, a.cli, a.disabledReason, a.group, a.accessibilityLabel].compactMap { $0 }
            switch a.kind {
            case .confirmInApp(let c): out += c
            case .cliHandoff(let c, let cmd): out += c + [cmd, cmd.flatMap { TerminalCommand.notShippedNote(forCommand: $0) }].compactMap { $0 }
            case .readOnly: break
            }
        }
        return out
    }
}

/// Failure → body. By code AND message (review I8); messages never include record content (m10 §3 templates).
public enum Failures {
    /// `aihub daemon` only has install/uninstall on main; `aihub health` is the read that still answers with the daemon down
    /// (fn-cli.ts prints "hub offline" and a local report, exit 20).
    public static let daemonCLI = "aihub health"

    public static func body(_ error: HubClientError, cli: String) -> Body {
        switch error {
        case .daemonDown:
            .offline(message: "The AI Hub daemon is not running. Hooks keep working from files and new events wait in the spool. This app does not start the daemon.",
                     cli: daemonCLI)
        case .timeout:
            .error(title: "No reply", message: "The daemon did not answer in time.", cli: cli)
        case .badReply:
            .error(title: "Unexpected reply", message: "The daemon's reply did not match what this app version expects.", cli: cli)
        case .function(let code, let message):
            functionBody(code: code, message: message, cli: cli)
        case .cliMissing:
            .error(title: "AI Hub CLI not found", message: "This screen runs the installed aihub command, which is missing or not owned by you.", cli: cli)
        case .refusedByApp:
            .error(title: "Needs you in Terminal", message: "This app never runs human-only operations.", cli: cli)
        }
    }

    static func functionBody(code: String, message: String, cli: String) -> Body {
        switch code {
        case "not-found":
            // m10 v5 §1/§3: an unproven caller (this app today) gets `not-found` for anything outside its derived
            // project, which it does not have. Say both possibilities; never claim the thing does not exist.
            .error(title: "Not found, or not visible to this app",
                   message: "AI Hub cannot identify this app yet, so it hides worktree data from it. The data may still exist: check in Terminal.",
                   cli: cli)
        case "no-task": .error(title: "No active task", message: "There is no active task in this worktree.", cli: cli)
        case "ambiguous-task": .error(title: "Several tasks match", message: "Choose the task in Terminal with --task.", cli: cli)
        case "policy-denied":
            message.contains("identity-unproven")
                ? .error(title: "Not allowed for this app", message: "AI Hub does not let an unidentified app change anything.", cli: cli)
                : .error(title: "Metadata only", message: "Hub policy allows metadata only here.", cli: cli)
        case "gate-closed": .error(title: "Real history is off", message: "The real-history gate is closed; only synthetic and lab data exist.", cli: cli)
        case "unknown-method": .error(title: "Not available yet", message: "This daemon does not provide this function yet.", cli: cli)
        case "unavailable":
            message.contains("read-only")
                ? .error(title: "Read-only mode", message: "The daemon is in read-only disk mode and cannot write.", cli: cli)
                : .error(title: "Not available yet", message: "This part of the daemon is not running or not built yet.", cli: cli)
        case "surface-not-allowed": .error(title: "Not allowed from this app", message: "This function cannot be called from the app.", cli: cli)
        case "audit-failed": .error(title: "Nothing returned", message: "AI Hub could not write its audit record, so it returned nothing.", cli: cli)
        case "invalid-input": .error(title: "Request rejected", message: "The daemon rejected this app's request (\(sanitizedLine(message, max: 60))). This app version may not match the daemon.", cli: cli)
        case "internal": .error(title: "Daemon error", message: "The daemon hit an internal error.", cli: cli)
        // m3 v7: a component call on a connection without kernel peer credentials (M10 maps it to `internal`, exit 70).
        case "unauthenticated": .error(title: "Connection not identified", message: "The daemon could not read this connection's credentials, so it refused the request.", cli: cli)
        default: .error(title: "Hub error", message: "The daemon returned \(sanitizedLine(code, max: 40)).", cli: cli)
        }
    }
}

/// Spec §11 and §7.4: words the app must never show as a claim. Tested over every presentation, and applied at
/// runtime to security-relevant text the daemon supplies (review Minor 1). User content (snippets, summaries) is not
/// rewritten: it is the user's words, not a hub claim.
public enum ClaimGuard {
    public static let forbidden = ["protected", "secure", "guaranteed", "safe", "fully isolated", "100%"]

    public static func violations(in texts: [String]) -> [String] {
        texts.filter(containsClaim)
    }

    public static func containsClaim(_ text: String) -> Bool {
        let lower = text.lowercased()
        return forbidden.contains { word in
            var search = lower.startIndex..<lower.endIndex
            while let r = lower.range(of: word, range: search) {
                let before = r.lowerBound == lower.startIndex ? nil : lower[lower.index(before: r.lowerBound)]
                let after = r.upperBound == lower.endIndex ? nil : lower[r.upperBound]
                if !(before?.isLetter ?? false) && !(after?.isLetter ?? false) { return true }
                search = r.upperBound..<lower.endIndex
            }
            return false
        }
    }

    /// Daemon text for a security row: shown as is, or withheld if it contains a forbidden claim.
    public static func screen(_ text: String, cli: String) -> String {
        containsClaim(text) ? "(wording withheld; see \(cli))" : sanitizedLine(text)
    }
}

/// POSIX-shell quoting for values shown inside commands (paths, queries).
public func shellQuote(_ s: String) -> String {
    if !s.isEmpty, s.range(of: "^[A-Za-z0-9._/:@%+=,-]+$", options: .regularExpression) != nil { return s }
    return "'" + s.replacingOccurrences(of: "'", with: "'\\''") + "'"
}

public enum Format {
    public static func time(_ epochMs: Double) -> String {
        let f = DateFormatter()
        f.dateStyle = .short
        f.timeStyle = .medium
        f.timeZone = TimeZone(identifier: "UTC")
        f.locale = Locale(identifier: "en_US_POSIX")
        return f.string(from: Date(timeIntervalSince1970: epochMs / 1000)) + " UTC"
    }
    public static func bytes(_ b: Double) -> String {
        ByteCountFormatter.string(fromByteCount: Int64(b), countStyle: .file)
    }
}

/// Hub-wide banners derived from the M3 `status` reply (daemon state, disk mode, log cap) and the stub flag.
public enum HubBanners {
    public static let stubText = "Stub data: not your hub. Every value on this screen is invented."

    public static func from(_ status: Phase<DaemonStatus>, isStub: Bool = false, refreshing: Bool = false) -> [Banner] {
        var out: [Banner] = isStub ? [Banner(tone: .critical, text: stubText)] : []
        if refreshing { out.append(Banner(tone: .info, text: "Refreshing: what is shown may be out of date.")) }
        switch status {
        case .loading: return out
        case .failed(.daemonDown):
            return out + [Banner(tone: .critical, text: "Hub offline: showing no live data. Hooks keep working; events wait in the spool.")]
        case .failed:
            return out + [Banner(tone: .warning, text: "Hub status unavailable: treat everything shown as possibly out of date.")]
        case .loaded(let s):
            switch s.components?.disk?.mode {
            case .thin?: out.append(Banner(tone: .info, text: "Disk: thin mode. Older unpinned snapshots are thinned early."))
            case .pinnedOnly?: out.append(Banner(tone: .warning, text: "Disk: pinned-only mode. Only pinned snapshots are taken."))
            case .readOnly?: out.append(Banner(tone: .critical, text: "Disk: read-only mode. Snapshots and indexing paused, database read-only; events wait in the spool. Nothing is deleted to free space."))
            case .unknown?: out.append(Banner(tone: .warning, text: "Disk mode unknown: treated as degraded."))
            case .normal?, nil: break
            }
            if s.logCapped == true {
                out.append(Banner(tone: .info, text: "Daemon log reached its 10 MiB cap; new lines are dropped and counted."))
            }
            if s.state != "running" {
                out.append(Banner(tone: .warning, text: "Daemon is \(sanitizedLine(s.state, max: 20))."))
            }
            return out
        }
    }

    public static func diskMode(_ status: Phase<DaemonStatus>) -> DiskMode? {
        status.value?.components?.disk?.mode
    }
}
