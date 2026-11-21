// HookInput.swift — Task 2.1: one normalised view of a hook payload, per app. Field names follow the M0 shapes
// (lab-results/m0-20261111, summary.events.*.shape). Cursor payloads are normalised (pure parsing) but Cursor has no
// decision, packet or output logic in M2 (BLOCKED on the Cursor lab phases).
import Foundation

public enum ToolKind: String, Equatable, Sendable {
    case shell      // Claude/Codex Bash, Cursor Shell
    case read       // Claude Read
    case search     // Claude Grep, Glob, LS
    case edit       // Claude Edit, Write, MultiEdit, NotebookEdit
    case patch      // Codex apply_patch (not exercised in M0; parsed from the documented patch envelope)
    case other
    case none       // the event carries no tool

    public var isEdit: Bool { self == .edit || self == .patch }

    public static func of(_ tool: String?) -> ToolKind {
        guard let t = tool, !t.isEmpty else { return .none }
        switch t {
        case "Bash", "Shell", "shell", "local_shell", "exec_command": return .shell
        case "Read": return .read
        case "Grep", "Glob", "LS": return .search
        case "Edit", "Write", "MultiEdit", "NotebookEdit": return .edit
        case "apply_patch", "ApplyPatch": return .patch
        default: return .other
        }
    }
}

public struct HookInput: Equatable, Sendable {
    public let app: App
    public let event: String            // from argv (authoritative, as in the M0 lab)
    public let payloadEvent: String     // hook_event_name in the payload ("" if absent)
    public let tool: String?
    public let kind: ToolKind
    public let command: String?
    public let paths: [String]          // as given by the app (absolute or relative to cwd)
    public let globPattern: String?     // Grep `glob` / Glob `pattern`
    public let sessionId: String
    public let transcriptPath: String?
    public let cwd: String
    public let toolUseId: String?
    public let shape: [String]          // key/type paths, never values (contract §1a)
    /// `file:` URIs that did not percent-decode (security re-review R2-4): the guard denies the call; nothing is stored.
    public var undecodablePaths = 0

    public init(app: App, event: String, payloadEvent: String = "", tool: String? = nil, command: String? = nil,
                paths: [String] = [], globPattern: String? = nil, sessionId: String, transcriptPath: String? = nil,
                cwd: String, toolUseId: String? = nil, shape: [String] = []) {
        self.app = app; self.event = event; self.payloadEvent = payloadEvent; self.tool = tool; self.kind = ToolKind.of(tool)
        self.command = command; self.paths = paths; self.globPattern = globPattern; self.sessionId = sessionId
        self.transcriptPath = transcriptPath; self.cwd = cwd; self.toolUseId = toolUseId; self.shape = shape
    }

    /// nil when the bytes are not a JSON object.
    public static func parse(app: App, event: String, bytes: [UInt8]) -> HookInput? {
        guard let any = try? JSONSerialization.jsonObject(with: Data(bytes)), let d = any as? [String: Any] else { return nil }
        // a command that is present but not a string (an argv array, say) cannot be analysed: treat the payload as
        // unparseable so the fail-closed marker scan runs (security review minor 3)
        let ti = (d["tool_input"] as? [String: Any]) ?? (d["toolInput"] as? [String: Any]) ?? [:]
        for k in ["command", "cmd"] where ti[k] != nil && !(ti[k] is String) { return nil }
        return normalize(app: app, event: event, payload: d)
    }

    public static func normalize(app: App, event: String, payload d: [String: Any]) -> HookInput {
        func str(_ v: Any?) -> String? { (v as? String).flatMap { $0.isEmpty ? nil : $0 } }
        let ti = (d["tool_input"] as? [String: Any]) ?? (d["toolInput"] as? [String: Any]) ?? [:]
        let tool = str(d["tool_name"]) ?? str(d["toolName"])
        let kind = ToolKind.of(tool)
        var paths: [String] = []
        // Fix round 2 (security review N1): only local file paths become `paths` (they reach the spool). A URL such as
        // `postgres://u:pw@host/db` or `https://api/v1?token=…` is not a file the hook can guard and may carry credentials:
        // it is dropped. A `file://` URI keeps only its path (no userinfo, host, query or fragment).
        var undecodable = 0
        func add(_ v: Any?) {
            guard let s = str(v) else { return }
            switch classifyValue(s) {
            case .path(let p): paths.append(p)
            case .undecodable: undecodable += 1
            case .notAPath: break
            }
        }
        for k in ["file_path", "path", "notebook_path", "target_file"] { add(ti[k]) }
        if kind == .other || kind == .search {
            // MCP and other tools name files under many keys (security review I9)
            for k in ["file", "filename", "directory", "dir", "root", "uri"] { add(ti[k]) }
            if let ps = ti["paths"] as? [Any] { ps.forEach(add) }
        }
        var command = str(ti["command"]) ?? str(ti["cmd"]) ?? str(d["command"])
        if kind == .patch {
            let patch = str(ti["patch"]) ?? str(ti["input"]) ?? command ?? ""
            paths.append(contentsOf: patchPaths(patch))
            command = nil
        }
        let roots = d["workspace_roots"] as? [Any] ?? []
        let cwd = str(d["cwd"]) ?? str(roots.first) ?? ""
        let sessionId = str(d["session_id"]) ?? str(d["conversation_id"]) ?? ""
        let glob = kind == .search ? (str(ti["glob"]) ?? (tool == "Glob" ? str(ti["pattern"]) : nil)) : nil
        var input = HookInput(app: app, event: event, payloadEvent: str(d["hook_event_name"]) ?? str(d["hookEventName"]) ?? "",
                              tool: tool, command: kind == .shell || kind == .other ? command : nil, paths: paths,
                              globPattern: glob, sessionId: sessionId, transcriptPath: str(d["transcript_path"]), cwd: cwd,
                              toolUseId: str(d["tool_use_id"]), shape: shapeOf(d))
        input.undecodablePaths = undecodable
        return input
    }

    /// A value as a local file path, or nil when it is a URL (scheme other than `file`). `file://[host]/p?q#f` → `/p`.
    public static func localPath(_ s: String) -> String? {
        if case .path(let p) = classifyValue(s) { return p }
        return nil
    }

    public enum PathValue: Equatable, Sendable { case path(String), notAPath, undecodable }

    /// Fix round 3 (security re-review R2-1, R2-4). A value is a local path only if it starts with `/`, `~` or `.`, or
    /// contains neither `:` nor `@`, or is a `file:` URI (`file:/p`, `file:///p`, `file://host/p`), which is reduced to
    /// its percent-decoded path without userinfo, host, query or fragment. Everything else (`scheme://…`, scp-style
    /// `user@host:/p`, `data:`, `mailto:`, `redis:pw@h`) is not a path: never stored, never guard-checked as a file. A
    /// `file:` URI that does not percent-decode is `undecodable` (the guard denies it).
    public static func classifyValue(_ s: String) -> PathValue {
        if s.hasPrefix("/") || s.hasPrefix("~") || s.hasPrefix(".") { return .path(s) }
        if s.lowercased().hasPrefix("file:") {
            var rest = Substring(s.dropFirst("file:".count))
            if rest.hasPrefix("//") {
                rest = rest.dropFirst(2)
                guard let slash = rest.firstIndex(of: "/") else { return .notAPath }   // drop authority (user:pw@host)
                rest = rest[slash...]
            }
            if let cut = rest.firstIndex(where: { $0 == "?" || $0 == "#" }) { rest = rest[..<cut] }
            guard !rest.isEmpty else { return .notAPath }
            guard let decoded = String(rest).removingPercentEncoding, !decoded.contains("\0") else { return .undecodable }
            return .path(decoded)
        }
        if s.contains(":") || s.contains("@") { return .notAPath }
        return .path(s)
    }

    /// File paths named by a Codex apply_patch envelope (`*** Add|Update|Delete File: p`, `*** Move to: p`).
    public static func patchPaths(_ patch: String) -> [String] {
        let prefixes = ["*** Add File: ", "*** Update File: ", "*** Delete File: ", "*** Move to: "]
        var out: [String] = []
        for raw in patch.split(separator: "\n", omittingEmptySubsequences: true) {
            let line = raw.hasSuffix("\r") ? raw.dropLast() : raw
            for p in prefixes where line.hasPrefix(p) {
                let path = line.dropFirst(p.count).trimmingCharacters(in: .whitespaces)
                if !path.isEmpty && !out.contains(path) { out.append(path) }
            }
        }
        return out
    }

    /// The spool `shape` (packages/core/src/shape.ts `hookShapeOf`, vectors in testdata/vectors/shape.json): sorted keys,
    /// depth ≤ 5, ≤ 200 entries. Fix round 1 (security review C1): tool output is recorded as its type only, and below the
    /// top level a key keeps its name only if it is on the allow-list for its parent — keys can be data (column names,
    /// tenant ids), so every other nested key is `<key>`.
    public static let outputKeys: Set<String> = ["tool_response", "tool_output", "toolResponse", "tool_result", "output"]
    public static let nestedKeys: [String: Set<String>] = [
        "tool_input": ["command", "cmd", "content", "cwd", "description", "edits", "file_path", "glob", "input", "limit", "new_string",
                       "notebook_path", "offset", "old_string", "path", "patch", "pattern", "prompt", "query", "replace_all",
                       "run_in_background", "target_file", "timeout", "url"],
        "effort": ["level"],
        "token_usage": ["cache_write_input_tokens", "cached_input_tokens", "input_tokens", "output_tokens", "reasoning_output_tokens",
                        "total_tokens"],
    ]

    public static func shapeOf(_ v: Any) -> [String] {
        var out: [String] = []
        walk(v, prefix: "", depth: 0, parent: nil, out: &out)
        return out
    }

    private static func plainKey(_ k: String) -> Bool {
        let b = Array(k.utf8)
        guard (1...41).contains(b.count) else { return false }
        func alpha(_ c: UInt8) -> Bool { (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95 }
        return alpha(b[0]) && b.dropFirst().allSatisfy { alpha($0) || ($0 >= 48 && $0 <= 57) }
    }

    private static func walk(_ v: Any, prefix: String, depth: Int, parent: String?, out: inout [String]) {
        if depth > 5 || out.count >= 200 { return }
        if let a = v as? [Any] {
            out.append("\(prefix):array")
            if let first = a.first { walk(first, prefix: "\(prefix)[]", depth: depth + 1, parent: nil, out: &out) }
            return
        }
        if let o = v as? [String: Any] {
            let allowed: Set<String>? = parent.map { nestedKeys[$0 == "toolInput" ? "tool_input" : $0] ?? [] }
            let top = prefix.isEmpty
            func display(_ k: String) -> String { top ? (plainKey(k) ? k : "<key>") : (allowed?.contains(k) == true ? k : "<key>") }
            func less(_ a: String, _ b: String) -> Bool { Array(a.utf16).lexicographicallyPrecedes(Array(b.utf16)) }
            // ordered by the displayed name first, so a hidden key's position does not hint at its spelling
            let keys = o.keys.map { (display($0), $0) }.sorted { $0.0 != $1.0 ? less($0.0, $1.0) : less($0.1, $1.1) }
            for (name, k) in keys {
                if out.count >= 200 { return }
                let path = top ? name : "\(prefix).\(name)"
                if top && outputKeys.contains(k) { out.append("\(path):\(typeName(o[k]!))"); continue }
                walk(o[k]!, prefix: path, depth: depth + 1, parent: top && name != "<key>" ? k : nil, out: &out)
            }
            return
        }
        out.append("\(prefix):\(typeName(v))")
    }

    private static func typeName(_ v: Any) -> String {
        if v is NSNull { return "null" }
        if let n = v as? NSNumber { return CFGetTypeID(n) == CFBooleanGetTypeID() ? "boolean" : "number" }
        if v is String { return "string" }
        if v is [Any] { return "array" }
        return "object"
    }
}
