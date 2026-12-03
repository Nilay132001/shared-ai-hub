import Foundation

/// Human-only actions (m10 v5 §5, m6 v6 §8, m8 §5, m12 §5). The app never runs them in v1: it shows exactly what
/// would change and a Terminal command it BUILDS ITSELF from validated fields (review I3) — never a command string or
/// change text supplied by the daemon. Every argument matches a strict pattern, so the command has no shell
/// metacharacters, spaces or quotes; anything that does not validate yields `nil` and the UI shows
/// "cannot verify this request" with no command.
public enum TerminalCommand: Equatable, Sendable {
    case releaseGrant(app: AppName, sessionId: String, to: [AppName])
    case releaseRevoke(id: String)
    case historyEnable
    case historyDisable
    case confirmItem(id: String)
    case restore(snapshot: String, branch: String)
    case snapshotPin(id: String)
    case snapshotUnpin(id: String)
    /// `aihub install apply --home H --hub-home HH --token T [--real-home]` (packages/cli/src/install-cli.ts): the
    /// approval is bound to home + hub home + token, so the command must name all three; the token comes from `plan`.
    case installApply(token: String, home: String, hubHome: String, realHome: Bool)
    case alertAck(id: String)

    static func matches(_ s: String, _ pattern: String) -> Bool {
        s.range(of: "^(?:\(pattern))$", options: .regularExpression) != nil
    }
    static let ulid = "[0-9A-Za-z]{6,32}"
    static let session = "[A-Za-z0-9][A-Za-z0-9._:-]{0,127}"   // leading letter/digit: never a flag (M13 impl review I1)
    static let branch = "aihub-restore/[0-9A-Za-z-]{1,64}"
    static let installToken = "[0-9a-f]{16}"
    /// An absolute path with no space, quote or shell metacharacter and no `..` segment; anything else yields no command.
    static let absPath = "/[A-Za-z0-9._/-]{1,255}"
    static func isAbsPath(_ s: String) -> Bool {
        matches(s, absPath) && !s.split(separator: "/").contains("..")
    }

    public var method: HubMethod {
        switch self {
        case .releaseGrant: .releaseGrant
        case .releaseRevoke: .releaseRevoke
        case .historyEnable: .historyEnable
        case .historyDisable: .historyDisable
        case .confirmItem: .confirmItem
        case .restore: .restorePreview
        case .snapshotPin: .snapshotPin
        case .snapshotUnpin: .snapshotUnpin
        case .installApply: .installApply
        case .alertAck: .alertAck
        }
    }

    /// The exact command line, or nil if any field fails validation.
    public var commandLine: String? {
        switch self {
        case .releaseGrant(let app, let sid, let to):
            let apps = Array(Set(to)).filter { AppName.agents.contains($0) && $0 != app }.map(\.rawValue).sorted()
            guard AppName.agents.contains(app), Self.matches(sid, Self.session), !apps.isEmpty else { return nil }
            // packages/cli/src/security-cli.ts: `aihub release grant <app> <sessionId> --to <app|user>[,…]` (two words, not APP:ID)
            return "aihub release grant \(app.rawValue) \(sid) --to \(apps.joined(separator: ","))"
        case .releaseRevoke(let id): return Self.matches(id, Self.ulid) ? "aihub release revoke \(id)" : nil
        case .historyEnable: return "aihub history enable"
        case .historyDisable: return "aihub history disable"
        case .confirmItem(let id): return Self.matches(id, Self.ulid) ? "aihub confirm \(id)" : nil
        case .restore(let snap, let branch):
            guard Self.matches(snap, Self.ulid), Self.matches(branch, Self.branch) else { return nil }
            return "aihub restore --preview \(snap) --branch \(branch)"
        case .snapshotPin(let id): return Self.matches(id, Self.ulid) ? "aihub snapshot pin \(id)" : nil
        case .snapshotUnpin(let id): return Self.matches(id, Self.ulid) ? "aihub snapshot unpin \(id)" : nil
        case .installApply(let t, let home, let hubHome, let realHome):
            guard Self.matches(t, Self.installToken), Self.isAbsPath(home), Self.isAbsPath(hubHome) else { return nil }
            return "aihub install apply --home \(home) --hub-home \(hubHome) --token \(t)" + (realHome ? " --real-home" : "")
        case .alertAck(let id): return Self.matches(id, Self.ulid) ? "aihub alerts ack \(id)" : nil
        }
    }

    /// False while the installed `aihub` has no dispatcher for the command's root: `restore`, `snapshot` and `confirm`
    /// are reserved CLI roots with no handler on main (they exit 64), `alerts` is request R10. The hand-off sheet says so.
    public var isShippedInCLI: Bool {
        switch self {
        case .restore, .snapshotPin, .snapshotUnpin, .confirmItem, .alertAck: false
        default: true
        }
    }

    /// Same answer from a built command line (`aihub <root> …`), for the sheet and the text scan.
    public static func notShippedNote(forCommand command: String) -> String? {
        let words = command.split(separator: " ")
        guard words.count >= 2, words[0] == "aihub", ["restore", "snapshot", "confirm", "alerts"].contains(String(words[1])) else { return nil }
        return "The installed aihub does not have this command yet (it exits with a usage error), so running it will not change anything. It is shown so you can see what the hub will offer."
    }

    /// Unique restore branch per attempt (review Minor 7: a fixed name fails the second time with `target-exists`).
    public static func restoreBranch(snapshot: String, at date: Date) -> String {
        let f = DateFormatter()
        f.dateFormat = "yyyyMMddHHmmss"
        f.timeZone = TimeZone(identifier: "UTC")
        f.locale = Locale(identifier: "en_US_POSIX")
        return "aihub-restore/\(snapshot)-\(f.string(from: date))"
    }
}

/// Plain text from the daemon shown inside an approval: single line, printable, capped. Never used as a command.
public func sanitizedLine(_ s: String, max: Int = 200) -> String {
    let cleaned = String(s.unicodeScalars.map { CharacterSet.controlCharacters.contains($0) ? " " : Character($0) })
    return cleaned.count > max ? String(cleaned.prefix(max)) + "…" : cleaned
}

/// The m10 §5b in-app human path (M10-Q7). NOT built in v1: it needs the signed app bundle (plan Task 7), the
/// `aihub-peercred` signature check and M5 `requireHumanApproval` method `app`. When it exists, each call asks for user
/// presence (LocalAuthentication) and runs `aihub … --via app` with a one-time nonce on fd 3. `AppModels` takes an
/// optional `HumanPath`; with `nil` (v1) every human-only action is a Terminal hand-off.
public protocol HumanPath: Sendable {
    func restorePreview(snapshot: String, branch: String) async throws(HubClientError) -> RestorePreview
    func restoreApply(token: String) async throws(HubClientError) -> RestoreResult
}
