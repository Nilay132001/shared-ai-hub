// HookCommand.swift — Task 2.12: the exact hook command lines an installer (M12) will register. M0 measured that Claude
// shows a blocking hook's full command line to the model, and that Codex trust is tied to a hash of each hook command,
// so a line holds only the binary path and the fixed flags `--app` and `--event`: no secret, canary, per-run value,
// environment value or time, and the same inputs always give the same bytes.
public enum HookCommand {
    /// Events each app registers. From the M0 confirmed lists; Cursor is BLOCKED on the Cursor lab phases.
    public static let events: [App: [String]] = [
        .claude: ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "SessionEnd"],
        .codex: ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PreModelRequest", "PostModelRequest", "Stop", "SessionEnd"],
        .cursor: [],
    ]

    /// POSIX single quoting: 'a b' and 'it'\''s'.
    public static func quote(_ s: String) -> String { "'" + s.replacingOccurrences(of: "'", with: "'\\''") + "'" }

    public static func argv(binary: String, app: App, event: String) -> [String] { [binary, "--app", app.rawValue, "--event", event] }

    /// nil for a relative binary path, a Cursor event (BLOCKED) or an event not on the app's list.
    public static func line(binary: String, app: App, event: String) -> String? {
        guard binary.utf8.first == UInt8(ascii: "/"), events[app]?.contains(event) == true else { return nil }
        return "\(quote(binary)) --app \(app.rawValue) --event \(event)"
    }

    public static func lines(binary: String, app: App) -> [String] {
        (events[app] ?? []).compactMap { line(binary: binary, app: app, event: $0) }
    }
}
