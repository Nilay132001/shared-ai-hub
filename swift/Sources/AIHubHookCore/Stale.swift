// Stale.swift — Task 2.6: stale-file check (Nilay's decision 3, 2026-11-13).
//
// An edit of an existing file is allowed only with evidence that this session read the file's current version: a
// recorded view in `state/seen/<session-key>.json` whose SHA-256 equals the file's current SHA-256. Otherwise the edit is
// denied with re-read guidance, every time (no "deny once, then allow"):
//   - no recorded view            → `stale-not-read`
//   - recorded view of other bytes → `stale-changed`
// A file that does not exist yet (the edit creates it) needs no view. Files above `policy.staleMaxBytes` are never
// hashed: the view stores size + mtime (ns) and the check compares those (flag `stale-stat-only`, weaker evidence).
//
// Views are recorded by PostToolUse only when the hook can attribute the read to this session: Claude Read/Edit/Write/
// MultiEdit/NotebookEdit, Codex apply_patch, and a shell command that is exactly one recognised whole-path reader
// (`cat`, `head`, `tail`, `nl`, `less`, `more`, `bat`, `sed -n`) of literal paths. Indirect reads (interpreters, pipelines,
// scripts, `rg`), most Codex shell variants and every Cursor read are not views; the safer fallback is the deny, which can
// loop for an agent that only reads through such paths (plan: "Unresolved technical risks"). A partial read (`head`,
// `sed -n '1,80p'`) counts as a view of the whole file — a known weakening, also listed there.
import Foundation

public struct SeenEntry: Equatable, Sendable {
    public let sha256: String?       // nil: the file was larger than the hash cap when it was read
    public let size: Int
    public let mtimeNs: Int          // stored as a decimal string: it exceeds 2^53 (JSON numbers in TS)
    public let at: Int

    public init(sha256: String?, size: Int, mtimeNs: Int, at: Int) {
        self.sha256 = sha256; self.size = size; self.mtimeNs = mtimeNs; self.at = at
    }
}

public enum StaleVerdict: Equatable, Sendable {
    case fresh                       // every existing file has a matching hash view
    case freshByStat                 // …and at least one matched only by size + mtime (large file)
    case newFile                     // no named file exists yet
    case notRead(path: String)
    case changed(path: String)

    public var blocks: Bool {
        switch self {
        case .notRead, .changed: return true
        default: return false
        }
    }

    /// The deny reason code (spool `reason`), nil when the verdict allows.
    public var reason: String? {
        switch self {
        case .notRead: return "stale-not-read"
        case .changed: return "stale-changed"
        default: return nil
        }
    }
}

public enum Stale {
    public static let maxEntries = 2000
    static let readers: Set<String> = ["cat", "head", "tail", "nl", "less", "more", "bat"]

    public static func load(_ file: String) -> [String: SeenEntry] {
        guard let bytes = try? FS.read(file, limit: 4 << 20),
              let any = try? JSONSerialization.jsonObject(with: Data(bytes)), let d = any as? [String: Any],
              (d["v"] as? NSNumber)?.intValue == 1, let files = d["files"] as? [String: Any] else { return [:] }
        var out: [String: SeenEntry] = [:]
        for (path, v) in files {
            guard let e = v as? [String: Any], let s = (e["size"] as? NSNumber)?.intValue,
                  let ms = e["mtimeNs"] as? String, let m = Int(ms), let at = (e["at"] as? NSNumber)?.intValue else { continue }
            let h: String?
            if e["sha256"] is NSNull { h = nil } else if let hs = e["sha256"] as? String, hs.utf8.count == 64 { h = hs } else { continue }
            out[path] = SeenEntry(sha256: h, size: s, mtimeNs: m, at: at)
        }
        return out
    }

    public static func save(_ file: String, _ entries: [String: SeenEntry]) throws {
        var kept = entries
        if kept.count > maxEntries {
            let drop = kept.sorted { $0.value.at < $1.value.at }.prefix(kept.count - maxEntries).map(\.key)
            for k in drop { kept.removeValue(forKey: k) }
        }
        let files: [(String, JSONValue)] = kept.keys.sorted().map { k in
            let e = kept[k]!
            return (k, .object([("sha256", e.sha256.map { .string($0) } ?? .null), ("size", .int(e.size)),
                                ("mtimeNs", .string(String(e.mtimeNs))), ("at", .int(e.at))]))
        }
        try FS.mkdirs((file as NSString).deletingLastPathComponent)
        try FS.atomicWrite(file, JSONWriter.write(.object([("v", .int(1)), ("files", .object(files))])))
    }

    static func canonical(_ path: String, cwd: String) -> String {
        let n = PathClass.normalize(path, cwd: cwd)
        return FS.realpath(n) ?? n
    }

    public struct LockTimeout: Error, CustomStringConvertible {
        public var description: String { "the session's view file is busy; this read was not recorded" }
    }

    /// Fix round 1 (plan review I2): concurrent PostToolUse hooks of one session (parallel Read calls) would lose each
    /// other's views with load → modify → rename. `record` holds an exclusive flock(2) on `<seen>.lock`, waiting at most
    /// `lockWaitMs`; on timeout it records nothing and throws `LockTimeout` (the next edit then asks for a re-read).
    public static let lockWaitMs = 20

    static func withLock<T>(_ seenFile: String, _ body: () throws -> T) throws -> T {
        try FS.mkdirs((seenFile as NSString).deletingLastPathComponent)
        let fd = open(seenFile + ".lock", O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0o600)
        if fd < 0 { throw FSError("open", seenFile + ".lock", errno) }
        defer { close(fd) }                                   // closing releases the lock
        var waited = 0
        while flock(fd, LOCK_EX | LOCK_NB) != 0 {
            if errno != EWOULDBLOCK && errno != EINTR { throw FSError("flock", seenFile + ".lock", errno) }
            if waited >= lockWaitMs * 1000 { throw LockTimeout() }
            usleep(250); waited += 250
        }
        return try body()
    }

    /// Record a view of `files` (their bytes as they are now). Missing and non-regular files are not recorded; files above
    /// `maxBytes` are recorded by size + mtime only.
    public static func record(seenFile: String, files: [String], cwd: String, nowMs: Int, maxBytes: Int) throws {
        try withLock(seenFile) { try recordLocked(seenFile: seenFile, files: files, cwd: cwd, nowMs: nowMs, maxBytes: maxBytes) }
    }

    static func recordLocked(seenFile: String, files: [String], cwd: String, nowMs: Int, maxBytes: Int) throws {
        var entries = load(seenFile)
        var changed = false
        for f in files {
            let c = canonical(f, cwd: cwd)
            guard let st = FS.fileStat(c) else { continue }
            let hash = st.size <= maxBytes ? try FS.sha256File(c) : nil
            entries[c] = SeenEntry(sha256: hash, size: st.size, mtimeNs: st.mtimeNs, at: nowMs)
            changed = true
        }
        if changed { try save(seenFile, entries) }
    }

    /// Before an edit of `files`. Read-only: it never records a view. The first blocking file decides.
    public static func check(seenFile: String, files: [String], cwd: String, maxBytes: Int) throws -> StaleVerdict {
        let entries = load(seenFile)
        var anyExisting = false, anyByStat = false
        for f in files {
            let c = canonical(f, cwd: cwd)
            guard let st = FS.fileStat(c) else { continue }                 // the edit creates it
            anyExisting = true
            guard let seen = entries[c] else { return .notRead(path: c) }
            if st.size <= maxBytes, let h = seen.sha256 {
                if st.size == seen.size, try FS.sha256File(c) == h { continue }
                return .changed(path: c)
            }
            if st.size == seen.size && st.mtimeNs == seen.mtimeNs { anyByStat = true; continue }
            return .changed(path: c)
        }
        if !anyExisting { return .newFile }
        return anyByStat ? .freshByStat : .fresh
    }

    /// Paths a Bash command read in full view of the agent: only a command that is exactly one recognised reader (no
    /// pipeline, list, substitution or redirection) with literal path arguments. Anything else yields [].
    public static func shellReadPaths(_ command: String, home: String) -> [String] {
        let p = Shell.parse(command, vars: ["HOME": home])
        guard p.commands.count == 1, p.nested.isEmpty, p.commands[0].redirects.isEmpty, let name0 = p.commands[0].words.first else { return [] }
        let words = Array(p.commands[0].words.dropFirst())
        let name = PathClass.basename(name0)
        var args: [String] = []
        if readers.contains(name) {
            var k = 0
            while k < words.count {
                let w = words[k]
                if (name == "head" || name == "tail") && (w == "-n" || w == "-c") { k += 2; continue }
                if w.hasPrefix("-") && w != "-" { k += 1; continue }
                args.append(w); k += 1
            }
        } else if name == "sed" {
            guard words.contains(where: { $0 == "-n" || $0 == "--quiet" || $0 == "--silent" }),
                  !words.contains(where: { $0.hasPrefix("-i") || $0.hasPrefix("--in-place") }) else { return [] }
            var k = 0, sawScript = words.contains("-e")
            while k < words.count {
                let w = words[k]
                if w == "-e" { k += 2; continue }
                if w.hasPrefix("-") { k += 1; continue }
                if !sawScript { sawScript = true; k += 1; continue }
                args.append(w); k += 1
            }
        } else {
            return []
        }
        return args.filter { !$0.contains("*") && !$0.contains("?") && !$0.contains("$") }.map { PathClass.expandTilde($0, home: home) }
    }

    /// Fix round 1 (plan review C1): the files a shell command writes, when the hook can name them — redirection targets
    /// (`>`, `>>`, `>|`, `<>`), `tee` files, `sed -i` / `perl -i` files, the destination of `cp`/`mv`/`install`/`ln`,
    /// `truncate` files and `dd of=`. `unnamed` is true when the command may write files the hook cannot name (an
    /// interpreter, a script, `git`, `npm`, a non-literal word): those writes get no stale check and no clone (flag
    /// `stale-unchecked`).
    /// Fix round 2 (plan review R1): the same walk as `Guard` — wrappers (`env`, `sudo`, `time`, `command`, `nohup`, `nice`,
    /// `timeout`, `xargs`, …) and package runners are unwrapped, `sh -c` scripts are followed, and `cd`/`pushd` move the
    /// directory relative targets resolve against. Targets are returned absolute and normalised. A `cd` the hook cannot
    /// follow (`cd "$X"`) makes later relative targets unnamed. `awk -i inplace` names its files.
    public static func shellWriteTargets(_ command: String, home: String, cwd: String) -> (targets: [String], unnamed: Bool) {
        var targets: [String] = [], unnamed = false
        walkWrites(command, home: home, cwd: cwd, depth: 0, targets: &targets, unnamed: &unnamed)
        return (targets, unnamed)
    }

    static func walkWrites(_ source: String, home: String, cwd startCwd: String, depth: Int, targets: inout [String], unnamed: inout Bool) {
        if depth > Guard.maxDepth { unnamed = true; return }
        let p = Shell.parse(source, vars: ["HOME": home, "PWD": startCwd])
        if !p.nested.isEmpty { unnamed = true }
        var cwd = startCwd
        for cmd in p.commands {
            func add(_ w: String) {
                if w.contains("$") || w.contains("*") || w.contains("?") || w.contains("`") { unnamed = true; return }
                let e = PathClass.expandTilde(w, home: home)
                if cwd == Guard.unknownCwd && !e.hasPrefix("/") { unnamed = true; return }
                let t = PathClass.normalize(e, cwd: cwd)
                if !targets.contains(t) { targets.append(t) }
            }
            for r in cmd.redirects where [">", ">>", ">|", "<>"].contains(r.op) {
                if !["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty"].contains(r.target) { add(r.target) }
            }
            var words = Guard.stripLeading(cmd.words)
            // unwrap wrappers and runners down to the command that runs
            while let f = words.first {
                let n = Guard.base(f), r = Array(words.dropFirst())
                if Guard.wrappers.contains(n) {
                    guard let inner = Guard.unwrap(n, r) else { words = []; break }
                    words = Guard.stripLeading(inner)
                } else if let verbs = Guard.runners[n], let v = r.first, verbs.contains(v) {
                    words = Array(r.dropFirst()).drop { $0.hasPrefix("-") }.map { $0 }
                } else { break }
            }
            guard let first = words.first else { continue }
            let name = Guard.base(first)
            let rest = Array(words.dropFirst())
            let positional = rest.filter { !$0.hasPrefix("-") }
            switch name {
            case "cd", "pushd":
                let t = rest.first(where: { !$0.hasPrefix("-") })
                if rest.contains("-") { cwd = Guard.unknownCwd } else if t == nil || t == "~" { cwd = home } else if let t, !t.contains("$") {
                    let e = PathClass.expandTilde(t, home: home)
                    cwd = cwd == Guard.unknownCwd && !e.hasPrefix("/") ? Guard.unknownCwd : PathClass.normalize(e, cwd: cwd)
                } else { cwd = Guard.unknownCwd }
            case _ where Guard.shells.contains(name):
                if let script = Guard.shellScript(rest) {
                    walkWrites(script, home: home, cwd: cwd, depth: depth + 1, targets: &targets, unnamed: &unnamed)
                } else { unnamed = true }
            case "awk", "gawk":
                // `awk -i inplace 'prog' f1 f2` (gawk): the files after the program are rewritten in place
                guard rest.contains(where: { $0 == "inplace" || $0 == "--inplace" }) else { break }
                var k = 0, sawProgram = rest.contains("-f")
                while k < rest.count {
                    let w = rest[k]
                    if ["-i", "-f", "-v", "-F", "--include", "--file", "--assign", "--field-separator"].contains(w) { k += 2; continue }
                    if w.hasPrefix("-") { k += 1; continue }
                    if !sawProgram { sawProgram = true; k += 1; continue }
                    add(w); k += 1
                }
            case "tee": positional.forEach(add)
            case "sed":
                guard rest.contains(where: { $0.hasPrefix("-i") || $0.hasPrefix("--in-place") }) else { break }
                var k = 0, sawScript = rest.contains("-e") || rest.contains("-f")
                while k < rest.count {
                    let w = rest[k]
                    if w == "-e" || w == "-f" { k += 2; continue }
                    if w == "-i" && k + 1 < rest.count && rest[k + 1].isEmpty { k += 2; continue }   // BSD `sed -i ''`
                    if w.hasPrefix("-") { k += 1; continue }
                    if !sawScript { sawScript = true; k += 1; continue }
                    add(w); k += 1
                }
            case "perl":
                guard rest.contains(where: { Guard.shortFlags($0)?.contains("i") ?? false || $0.hasPrefix("-pi") }) else { break }
                var k = 0, sawScript = false
                while k < rest.count {
                    let w = rest[k]
                    if w == "-e" || w == "-E" { sawScript = true; k += 2; continue }
                    if w.hasPrefix("-") { k += 1; continue }
                    if !sawScript { sawScript = true; k += 1; continue }
                    add(w); k += 1
                }
            case "cp", "mv", "install", "ln":
                var dest: String?, srcs: [String] = []
                if let t = rest.firstIndex(of: "-t").map({ $0 + 1 }), t < rest.count {
                    dest = rest[t]; srcs = positional.filter { $0 != rest[t] }
                } else if positional.count >= 2 { dest = positional.last; srcs = Array(positional.dropLast()) }
                guard let d = dest else { break }
                // a directory destination receives `<dir>/<basename src>` for each source (review S2 C1)
                let literal = !(d.contains("$") || d.contains("*") || d.contains("?") || d.contains("`"))
                let e = PathClass.expandTilde(d, home: home)
                if literal && !(cwd == Guard.unknownCwd && !e.hasPrefix("/")) && FS.isDirectory(PathClass.normalize(e, cwd: cwd)) {
                    if srcs.isEmpty { unnamed = true }
                    let base = d.hasSuffix("/") ? String(d.dropLast()) : d
                    for s in srcs {
                        let name = PathClass.basename(s.hasSuffix("/") ? String(s.dropLast()) : s)
                        if name.isEmpty || name == "." || name == ".." { unnamed = true } else { add(base + "/" + name) }
                    }
                } else { add(d) }
            case "truncate":
                var k = 0
                while k < rest.count { if rest[k] == "-s" { k += 2; continue }; if !rest[k].hasPrefix("-") { add(rest[k]) }; k += 1 }
            case "dd":
                for w in rest where w.hasPrefix("of=") { add(String(w.dropFirst(3))) }
            case "touch", "mkdir", "rm", "rmdir", "chmod", "chown", "cat", "echo", "printf", "true", ":": break
            default:
                if Guard.writeCommands.contains(name) || Guard.interpreters.contains(name)
                    || ["git", "npm", "pnpm", "yarn", "bun", "make", "patch", "unzip", "rsync", "npx", "bunx", "pnpx", "uvx"].contains(name) { unnamed = true }
            }
        }
    }

    /// Re-read guidance. Never includes file contents; the path is the one the agent is editing.
    public static func denyMessage(_ verdict: StaleVerdict) -> String {
        let tail = " Read the current file (Read tool, or cat / sed -n / head / tail / nl of this exact path as a single "
            + "command), then retry the edit."
        switch verdict {
        case .notRead(let path): return "AI Hub: this session has no recorded read of \(path)." + tail
        case .changed(let path): return "AI Hub: \(path) changed after this session last read it." + tail
        default: return ""
        }
    }
}
