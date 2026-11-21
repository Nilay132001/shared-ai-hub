// Guard.swift — Task 2.3: git and command rules over parsed shell commands, unwrapping `sh -c`, `bash -lc`, `env`,
// `sudo`, `xargs`, `npx`, package runners (`bundle exec`, `uv run`, `poetry run`, …), zsh precommand modifiers, `eval`,
// `$(…)` substitutions, simple brace expansion and `echo … | sh` (depth ≤ 8). Pure apart from the lazy branch lookup and,
// from Task 2.4, realpath(3) in path checks. Pattern-based: never complete protection.
// Fix round 1 (2026-11-13, security review C2/C3/I1–I6/I11, minor 7): the branch is looked up in the directory git acts on
// (`-C`, `--git-dir`, `--work-tree`, tracked `cd`); migrations behind package runners and options; command names are
// matched case-insensitively (case-insensitive APFS); git long options match unambiguous prefixes like git does; `@`,
// wildcard and `--prune` pushes; `-c alias.*` / `-c remote.*.push`; more mass-delete forms; a word cap.

public struct GuardContext: Sendable {
    public var cwd: String
    public var home: String
    public var hubHome: String
    public var policy: Policy
    /// The branch checked out in the repository that contains `dir` (a work tree or a git dir); nil = unknown, which the
    /// guard treats as a protected branch. Called only for `git push` without a usable refspec.
    public var currentBranch: @Sendable (_ dir: String) -> String?
    /// Variables the shell parser may expand besides HOME/PWD/AIHUB_HOME (USER, LOGNAME).
    public var vars: [String: String]

    public init(cwd: String, home: String, hubHome: String, policy: Policy, vars: [String: String] = [:],
                currentBranch: @escaping @Sendable (_ dir: String) -> String?) {
        self.cwd = cwd; self.home = home; self.hubHome = hubHome; self.policy = policy; self.currentBranch = currentBranch
        var v = vars
        let user = PathClass.basename(home)
        if v["USER"] == nil { v["USER"] = user }
        if v["LOGNAME"] == nil { v["LOGNAME"] = v["USER"] }
        self.vars = v
    }
}

public struct Finding: Equatable, Sendable {
    public let cls: GuardClass
    public let detail: String
}

public struct Analysis: Equatable, Sendable {
    public var findings: [Finding] = []
    public var writeIntent = false      // the command or tool may change files in the worktree (lease and edit gate apply)
    public var limitHit = false         // nesting deeper than Guard.maxDepth, or more words than Guard.maxWords
    public var limitWhy = ""
    var checkedWords = Set<String>()    // (cwd, word) pairs already path-classified in this analysis
    var gitEnvExported = false          // an `export GIT_*` earlier in the command: later git dirs/config are unknown
    var allexport = false               // `set -a` / `setopt allexport` seen: plain assignments are exported
    var gitEnvInherited: [String: String] = [:]   // GIT_* assignments in front of an enclosing `sh -c` / `eval` / runner
    public init() {}

    public static func == (l: Analysis, r: Analysis) -> Bool {
        l.findings == r.findings && l.writeIntent == r.writeIntent && l.limitHit == r.limitHit && l.limitWhy == r.limitWhy
    }
}

public enum Decision: Equatable, Sendable {
    case allow(flags: [String])
    case deny(reason: String, message: String)

    public var isDeny: Bool { if case .deny = self { return true }; return false }
}

public enum Guard {
    public static let maxDepth = 8
    /// Above this many words the command is not analysed (each word may cost one realpath(3)); it is denied `guard-limit`.
    public static let maxWords = 8000
    /// A cwd the guard cannot know (`cd "$X"`): branch unknown (protected), relative paths unresolvable.
    public static let unknownCwd = "/.aihub-unknown-cwd"

    static let wrappers: Set<String> = ["sudo", "doas", "env", "command", "builtin", "exec", "nohup", "time", "nice", "timeout",
                                        "stdbuf", "caffeinate", "xargs", "parallel", "npx", "bunx", "pnpx", "uvx", "noglob",
                                        "nocorrect", "coproc", "arch", "script", "dotenv"]
    /// `<runner> <verb> cmd …` package runners: the command after the verb runs.
    static let runners: [String: Set<String>] = ["bundle": ["exec"], "uv": ["run"], "poetry": ["run"], "pipenv": ["run"],
                                                 "pdm": ["run"], "rye": ["run"], "hatch": ["run"]]
    static let shells: Set<String> = ["sh", "bash", "zsh", "dash", "ksh", "fish"]
    static let keywords: Set<String> = ["if", "then", "else", "elif", "fi", "do", "done", "while", "until", "for", "case", "esac",
                                        "!", "{", "}", "select", "in"]
    static let writeCommands: Set<String> = ["tee", "mv", "cp", "rm", "rmdir", "truncate", "touch", "mkdir", "ln", "chmod", "chown",
                                             "install", "patch", "unzip", "rsync", "dd"]
    static let gitWrites: Set<String> = ["commit", "merge", "rebase", "reset", "checkout", "switch", "restore", "stash", "apply", "am",
                                         "cherry-pick", "revert", "pull", "clean", "mv", "rm", "add", "worktree", "branch"]
    static let interpreters: Set<String> = ["python", "python3", "node", "ruby", "perl", "deno", "bun", "php", "osascript"]
    /// Readers that walk a directory tree: given an ancestor of a store they read the store (security review I9).
    static let recursiveReaders: Set<String> = ["rg", "ag", "fd", "find", "tar", "zip", "du", "rsync"]

    // MARK: entry points

    static func shellVars(_ ctx: GuardContext, cwd: String) -> [String: String] {
        ctx.vars.merging(["HOME": ctx.home, "PWD": cwd, "AIHUB_HOME": ctx.hubHome]) { $1 }
    }

    public static func analyze(command: String, ctx: GuardContext) -> Analysis {
        var a = Analysis()
        var cwd = ctx.cwd
        analyzeSource(command, depth: 0, ctx: ctx, cwd: &cwd, into: &a)
        return a
    }

    public static func analyze(input: HookInput, ctx: GuardContext) -> Analysis {
        switch input.kind {
        case .shell:
            guard let cmd = input.command else { return Analysis() }
            return analyze(command: cmd, ctx: ctx)
        case .other:
            // MCP and other tools: their command (if any) and every path-like input value (security review I9)
            var a = input.command.map { analyze(command: $0, ctx: ctx) } ?? Analysis()
            let t = toolPathAnalysis(input, ctx: ctx)
            a.findings += t.findings
            return a
        case .read, .search, .edit, .patch:
            var a = toolPathAnalysis(input, ctx: ctx)              // Task 2.4
            a.writeIntent = input.kind.isEdit
            return a
        case .none:
            return Analysis()
        }
    }

    public static func decide(_ a: Analysis, policy: Policy) -> Decision {
        if a.limitHit {
            return .deny(reason: "guard-limit", message: "AI Hub: \(a.limitWhy); blocked. Split it into smaller commands.")
        }
        if let f = a.findings.first(where: { policy.denyClasses.contains($0.cls) }) {
            return .deny(reason: f.cls.rawValue, message: message(f))
        }
        var flags: [String] = []
        if let f = a.findings.first(where: { policy.riskyClasses.contains($0.cls) }) {
            if policy.riskyAction == .deny {
                return .deny(reason: f.cls.rawValue, message: "AI Hub: '\(f.cls.rawValue)' (\(f.detail)) is on the risky-command list. "
                    + "The hub cannot take a pre-command snapshot yet, so it is blocked. Run it yourself if it is intended.")
            }
            flags.append(contentsOf: a.findings.filter { policy.riskyClasses.contains($0.cls) }.map { "risky:\($0.cls.rawValue)" })
        }
        var seen = Set<String>()
        for f in a.findings where f.cls == .productionTool {
            let flag = "production-tool:\(f.detail)"
            if seen.insert(flag).inserted { flags.append(flag) }
        }
        return .allow(flags: flags)
    }

    /// Messages name only the matched class and the matched branch, path word or rule — never the rest of the command.
    static func message(_ f: Finding) -> String {
        switch f.cls {
        case .gitPushProtected:
            return "AI Hub: pushing to a protected branch (\(f.detail)) is blocked. Push a feature branch and open a pull request."
        case .gitForcePush:
            return "AI Hub: force push is blocked (\(f.detail))."
        case .restrictedPath:
            return "AI Hub: \(f.detail) is restricted (another app's history, the hub's own store, or a secret file); "
                + "the hook blocks it. Hooks are basic protection, not isolation."
        default:
            return "AI Hub: '\(f.cls.rawValue)' (\(f.detail)) is blocked by policy."
        }
    }

    // MARK: shell analysis

    static func analyzeSource(_ source: String, depth: Int, ctx: GuardContext, cwd: inout String, into a: inout Analysis) {
        if depth > maxDepth { a.limitHit = true; a.limitWhy = "the command nests shells more than \(maxDepth) levels deep"; return }
        let parsed = Shell.parse(source, vars: shellVars(ctx, cwd: cwd))
        let words = parsed.commands.reduce(0) { $0 + $1.words.count }
        if words > maxWords { a.limitHit = true; a.limitWhy = "the command is too long to check (\(words) words)"; return }
        for (k, cmd) in parsed.commands.enumerated() {
            analyzeCommand(cmd, depth: depth, ctx: ctx, cwd: &cwd, into: &a)
            // `echo 'git push …' | sh`: a shell reading the script from a pipe fed by echo/printf (security review I5)
            if cmd.pipedFrom, k > 0, isStdinShell(cmd.words), let prev = parsed.commands[k - 1].words.first,
               ["echo", "printf"].contains(base(prev)) {
                let text = parsed.commands[k - 1].words.dropFirst().filter { !$0.hasPrefix("-") }.joined(separator: " ")
                var inner = cwd
                analyzeSource(text, depth: depth + 1, ctx: ctx, cwd: &inner, into: &a)
            }
        }
        for inner in parsed.nested {
            var innerCwd = cwd
            analyzeSource(inner, depth: depth + 1, ctx: ctx, cwd: &innerCwd, into: &a)
        }
    }

    /// Lowercased basename: macOS's default APFS is case-insensitive, so `GIT` and `/usr/bin/RM` run git and rm.
    static func base(_ w: String) -> String { PathClass.basename(w).lowercased() }

    static func isAssignment(_ w: String) -> Bool {
        guard let eq = w.firstIndex(of: "="), eq != w.startIndex else { return false }
        return w[w.startIndex..<eq].unicodeScalars.allSatisfy { $0 == "_" || ($0.value < 128 && ($0.properties.isAlphabetic || ($0 >= "0" && $0 <= "9"))) }
    }

    /// Short-flag cluster letters (`-fdx` → f, d, x); nil for anything else.
    static func shortFlags(_ w: String) -> Set<Character>? {
        guard w.count >= 2, w.first == "-", w.dropFirst().first != "-" else { return nil }
        let letters = w.dropFirst()
        return letters.allSatisfy({ $0.isLetter }) ? Set(letters) : nil
    }

    /// `--name` or an unambiguous abbreviation of it as git's parse-options accepts (at least 3 letters after `--`).
    static func isLong(_ w: String, _ names: [String]) -> Bool {
        let n = w.split(separator: "=", maxSplits: 1).first.map(String.init) ?? w
        guard n.hasPrefix("--") else { return false }
        if names.contains(n) { return true }
        return n.count >= 5 && names.contains { $0.hasPrefix(n) }
    }

    /// Leading assignments and keywords, and `function NAME` (security review I5: `function f { git push …; }`).
    static func stripLeading(_ input: [String]) -> [String] {
        var words = input
        while let w = words.first, isAssignment(w) || keywords.contains(w) || w == "function" {
            if w == "function" { words.removeFirst(min(2, words.count)) } else { words.removeFirst() }
        }
        return words
    }

    /// A shell that reads its script from stdin: no `-c` and no script-file argument.
    static func isStdinShell(_ words: [String]) -> Bool {
        guard let first = words.first, shells.contains(base(first)) else { return false }
        let rest = Array(words.dropFirst())
        if shellScript(rest) != nil { return false }
        var k = 0
        while k < rest.count {
            let w = rest[k]
            if w == "-O" || w == "+O" || w == "-o" { k += 2; continue }
            if w.hasPrefix("-") || w.hasPrefix("+") { k += 1; continue }
            return false                                     // a script file
        }
        return true
    }

    /// Fix round 2 (security review N5, N6): bash semantics — one word with `{a,b}` groups becomes the consecutive words
    /// it expands to (`{git,push} origin` → `git push origin`; `a{b,c}{d,e}` → `abd abe acd ace`), empty results dropped.
    /// Only simple groups (no nesting). The number of words is computed before anything is built: more than
    /// `maxBraceWords` → nil (the caller denies `guard-limit`), so a brace "bomb" costs nothing.
    public static let maxBraceWords = 64

    static func braceWords(_ w: String) -> [String]? {
        // split into literal segments and alternative groups
        var segments: [[String]] = []
        let s = Array(w)
        var lit = "", k = 0, total = 1
        while k < s.count {
            if s[k] == "{", let close = s[(k + 1)...].firstIndex(of: "}") {
                let inner = String(s[(k + 1)..<close])
                if inner.contains(","), !inner.contains("{") {
                    segments.append([lit]); lit = ""
                    let opts = inner.split(separator: ",", omittingEmptySubsequences: false).map(String.init)
                    total *= opts.count
                    if total > maxBraceWords { return nil }
                    segments.append(opts)
                    k = close + 1
                    continue
                }
            }
            lit.append(s[k]); k += 1
        }
        segments.append([lit])
        if segments.count == 1 { return [w] }
        var out = [""]
        for seg in segments { out = out.flatMap { prefix in seg.map { prefix + $0 } } }
        return out.filter { !$0.isEmpty }
    }

    /// Alternatives for a search glob (`**/*.{pem,key}` → both); over budget → the glob as given.
    static func expandBraces(_ w: String) -> [String] { braceWords(w) ?? [w] }

    static func analyzeCommand(_ cmd: ShellCommand, depth: Int, ctx: GuardContext, cwd: inout String, into a: inout Analysis) {
        for r in cmd.redirects where r.op == ">" || r.op == ">>" || r.op == ">|" || r.op == "<>" {
            if !["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty"].contains(r.target) { a.writeIntent = true }
        }
        // `bash <<< 'git push …'`: a herestring is the script of a shell that reads stdin
        if isStdinShell(stripLeading(cmd.words)) {
            for r in cmd.redirects where r.op == "<<<" {
                var inner = cwd
                analyzeSource(r.target, depth: depth + 1, ctx: ctx, cwd: &inner, into: &a)
            }
        }
        var words: [String] = []
        for w in cmd.words {
            guard let e = braceWords(w) else {
                a.limitHit = true; a.limitWhy = "a brace expansion is too large to check (over \(maxBraceWords) words)"; return
            }
            words += e
        }
        if words.count > maxWords { a.limitHit = true; a.limitWhy = "the command is too long to check (\(words.count) words)"; return }
        var c = cmd
        c.words = words                                    // assignment values (`X=.env`) are path-checked too
        analyzePaths(c, ctx: ctx, cwd: cwd, into: &a)      // Task 2.4
        analyzeWords(words, depth: depth, ctx: ctx, cwd: &cwd, into: &a)
    }

    static func analyzeWords(_ input: [String], depth: Int, ctx: GuardContext, cwd: inout String, into a: inout Analysis) {
        if depth > maxDepth { a.limitHit = true; a.limitWhy = "the command nests shells more than \(maxDepth) levels deep"; return }
        // leading `NAME=value` words apply to this command only (security review N2: GIT_DIR, GIT_CONFIG_*)
        var assigns: [String: String] = [:]
        for w in input {
            if keywords.contains(w) || w == "function" { continue }
            guard isAssignment(w), let eq = w.firstIndex(of: "=") else { break }
            assigns[String(w[..<eq])] = String(w[w.index(after: eq)...])
        }
        let words = stripLeading(input)
        let gitAssigns = assigns.filter { $0.key.hasPrefix("GIT_") }
        guard var first = words.first else {
            // an assignment-only command (`GIT_DIR=x;`) is exported under `set -a` / `setopt allexport` (R2-2)
            if a.allexport && !gitAssigns.isEmpty { a.gitEnvExported = true }
            return
        }
        if first.hasPrefix("=") && first.count > 1 { first.removeFirst() }      // zsh `=cmd` expansion
        let name = base(first)
        let rest = Array(words.dropFirst())
        // `export GIT_DIR=…` / `declare -x GIT_CONFIG_COUNT=…`: every later git in this command acts somewhere unknown
        if ["export", "declare", "typeset"].contains(name), rest.contains(where: { $0.hasPrefix("GIT_") }) { a.gitEnvExported = true }
        // `set -a`, `set -o allexport`, `setopt allexport`: later plain assignments are exported too (R2-2)
        let setA = name == "set" && rest.contains { $0 == "allexport" || (shortFlags($0)?.contains("a") ?? false) }
        let setoptA = name == "setopt" && rest.contains { $0.lowercased().replacingOccurrences(of: "_", with: "") == "allexport" }
        if setA || setoptA { a.allexport = true }
        // re-attach the assignments to the wrapped command (`env GIT_DIR=x git push`, `sudo GIT_DIR=x git push`)
        func carry(_ inner: [String]) -> [String] {
            let own = rest.prefix(while: { $0.hasPrefix("-") || isAssignment($0) }).filter(isAssignment)
            return assigns.map { "\($0.key)=\($0.value)" }.sorted() + own + inner
        }
        // GIT_* assignments in front of a shell, `eval` or a runner reach every git inside it (R2-2):
        // `GIT_DIR=../o/.git sh -c 'git push'`
        func inherited(_ body: (inout Analysis) -> Void) {
            let saved = a.gitEnvInherited
            a.gitEnvInherited.merge(gitAssigns) { $1 }
            body(&a)
            a.gitEnvInherited = saved
        }

        if name == "npx" || name == "bunx" || name == "pnpx" || name == "uvx" {
            // `npx prisma@5 migrate …`: the package version is not part of the command name
            if let inner = unwrap(name, rest) {
                var w = inner
                if let at = w[0].lastIndex(of: "@"), at != w[0].startIndex { w[0] = String(w[0][..<at]) }
                analyzeWords(w, depth: depth + 1, ctx: ctx, cwd: &cwd, into: &a)
            }
            return
        }
        if wrappers.contains(name) {
            if let inner = unwrap(name, rest) {
                if (name == "xargs" || name == "parallel"), let f = inner.first, base(f) == "rm" {
                    a.findings.append(Finding(cls: .massDelete, detail: "\(name) rm"))
                }
                analyzeWords(carry(inner), depth: depth + 1, ctx: ctx, cwd: &cwd, into: &a)
            }
            if name == "env", let i = rest.firstIndex(where: { $0 == "-S" || $0.hasPrefix("--split-string") }), i + 1 < rest.count {
                analyzeSource(rest[i + 1], depth: depth + 1, ctx: ctx, cwd: &cwd, into: &a)
            }
            return
        }
        if let verbs = runners[name], let verb = rest.first, verbs.contains(verb) {
            var r = Array(rest.dropFirst())
            while let f = r.first, f.hasPrefix("-") { r.removeFirst(); if ["--with", "--python", "-p", "--env-file"].contains(f) { _ = r.isEmpty ? nil : r.removeFirst() } }
            var c = cwd
            inherited { analyzeWords(r, depth: depth + 1, ctx: ctx, cwd: &c, into: &$0) }
            cwd = c
            return
        }
        if shells.contains(name) {
            if let script = shellScript(rest) {
                var c = cwd
                inherited { analyzeSource(script, depth: depth + 1, ctx: ctx, cwd: &c, into: &$0) }
                cwd = c
            }
            return
        }
        if name == "eval" {
            var c = cwd
            inherited { analyzeSource(rest.joined(separator: " "), depth: depth + 1, ctx: ctx, cwd: &c, into: &$0) }
            cwd = c
            return
        }
        if name == "cd" || name == "pushd" {
            let t = rest.first(where: { !$0.hasPrefix("-") })
            if rest.contains("-") { cwd = unknownCwd } else if t == nil || t == "~" { cwd = ctx.home } else if let t, !t.contains("$") {
                cwd = cwd == unknownCwd && !t.hasPrefix("/") && !t.hasPrefix("~") ? unknownCwd
                    : PathClass.normalize(PathClass.expandTilde(t, home: ctx.home), cwd: cwd)
            } else { cwd = unknownCwd }
            return
        }
        if name == "python" || name == "python3" {
            // `python -u -W ignore -m alembic upgrade head`: the module runs like the command of the same name
            var k = 0
            while k < rest.count, rest[k].hasPrefix("-"), rest[k] != "-c" {
                if rest[k] == "-m" {
                    if k + 1 < rest.count { analyzeWords(Array(rest[(k + 1)...]), depth: depth + 1, ctx: ctx, cwd: &cwd, into: &a) }
                    return
                }
                k += ["-W", "-X"].contains(rest[k]) ? 2 : 1
            }
        }
        if name == "docker" || name == "podman" || name == "docker-compose" {
            // `docker compose exec web rails db:migrate`, `docker run --rm -e X=1 img python manage.py migrate` (N4)
            var r = rest[...]
            if name != "docker-compose", r.first == "compose" { r = r.dropFirst() }
            while let f = r.first, f.hasPrefix("-") { r = r.dropFirst(); if ["-f", "--file", "-p", "--project-name"].contains(f) { r = r.dropFirst() } }
            if let verb = r.first, verb == "exec" || verb == "run" {
                r = r.dropFirst()
                let withValue: Set<String> = ["-e", "-w", "-u", "--env", "--workdir", "--user", "--name", "-p", "--publish", "-v",
                                              "--volume", "--entrypoint", "--env-file", "--network", "-l", "--label", "--platform"]
                while let f = r.first, f.hasPrefix("-") { r = r.dropFirst(); if withValue.contains(f) { r = r.dropFirst() } }
                r = r.dropFirst()                                   // the service, container or image
                if !r.isEmpty { analyzeWords(Array(r), depth: depth + 1, ctx: ctx, cwd: &cwd, into: &a) }
            }
            return
        }
        if ctx.policy.productionTools.contains(name) { a.findings.append(Finding(cls: .productionTool, detail: name)) }
        if writeCommands.contains(name) { a.writeIntent = true }
        let positional = rest.filter { !$0.hasPrefix("-") }
        switch name {
        case "git": analyzeGit(rest, depth: depth, ctx: ctx, cwd: cwd, env: assigns, into: &a)
        case "rm":
            let recursive = rest.contains { w in
                w == "--recursive" || (shortFlags(w).map { $0.contains("r") || $0.contains("R") } ?? false)
            }
            if recursive { a.findings.append(Finding(cls: .massDelete, detail: "rm -r")) }
            // `rm -f -- *`, `rm *.log`, `rm .`: a glob or a whole directory spelling deletes many files at once
            var afterDashes = false
            for w in rest {
                if w == "--" { afterDashes = true; continue }
                if !afterDashes && w.hasPrefix("-") { continue }
                if w.contains("*") || w.contains("?") || [".", "..", "/", "~"].contains(w) {
                    a.findings.append(Finding(cls: .massDelete, detail: "rm glob")); break
                }
            }
        case "rsync":
            if rest.contains(where: { $0.hasPrefix("--delete") || $0 == "--remove-source-files" }) {
                a.findings.append(Finding(cls: .massDelete, detail: "rsync --delete"))
            }
        case "find":
            if rest.contains("-delete") { a.findings.append(Finding(cls: .massDelete, detail: "find -delete")) }
            var k = 0
            while k < rest.count {
                if ["-exec", "-execdir", "-ok", "-okdir"].contains(rest[k]) {
                    var sub: [String] = []
                    k += 1
                    while k < rest.count && rest[k] != ";" && rest[k] != "+" { sub.append(rest[k]); k += 1 }
                    if let s = sub.first, base(s) == "rm" { a.findings.append(Finding(cls: .massDelete, detail: "find -exec rm")) }
                    analyzeWords(sub.filter { $0 != "{}" }, depth: depth + 1, ctx: ctx, cwd: &cwd, into: &a)
                }
                k += 1
            }
        case "sed":
            if rest.contains(where: { $0 == "-i" || $0.hasPrefix("-i") || $0.hasPrefix("--in-place") }) { a.writeIntent = true }
        case "perl":
            if rest.contains(where: { shortFlags($0)?.contains("i") ?? false || $0.hasPrefix("-pi") }) { a.writeIntent = true }
        case "awk", "gawk":
            if rest.contains(where: { $0 == "inplace" || $0 == "--inplace" }) { a.writeIntent = true }   // plan review R1
        case "pnpm", "yarn", "npm", "bun":
            // `pnpm --filter api exec prisma …`, `pnpm -C apps/api prisma …`, `yarn workspace api prisma …` (N4)
            var r = rest[...]
            func skipOptions() {
                while let f = r.first, f.hasPrefix("-") {
                    r = r.dropFirst()
                    if ["--filter", "-F", "-C", "--dir", "--cwd", "-w", "--workspace", "--prefix"].contains(f) { r = r.dropFirst() }
                }
            }
            skipOptions()
            if name == "yarn", r.first == "workspace" { r = r.dropFirst(2) }
            let verb = r.first
            if let f = verb, ["exec", "dlx", "x", "run"].contains(f) { r = r.dropFirst() }
            skipOptions()
            if !r.isEmpty && (name != "npm" || verb == "exec" || verb == "x") { analyzeWords(Array(r), depth: depth + 1, ctx: ctx, cwd: &cwd, into: &a) }
        default: break
        }
        if recursiveReaders.contains(name) || ((name == "grep" || name == "egrep") && rest.contains(where: { $0 == "--recursive" || (shortFlags($0).map { $0.contains("r") || $0.contains("R") } ?? false) }))
            || ((name == "cp" || name == "ls") && rest.contains(where: { shortFlags($0).map { $0.contains("r") || $0.contains("R") } ?? false })) {
            for p in positional { if let f = ancestorFinding(p, ctx: ctx, cwd: cwd) { a.findings.append(f); break } }
        }
        if let m = migration(name, rest) { a.findings.append(Finding(cls: .migration, detail: m)) }
    }

    /// Words after a wrapper's own options; nil if the wrapper runs nothing (`env` alone, `command -v x`).
    static func unwrap(_ name: String, _ rest: [String]) -> [String]? {
        var r = rest[...]
        switch name {
        case "env":
            while let w = r.first {
                if w == "-i" || w == "-" || w == "--ignore-environment" || w == "-0" { r = r.dropFirst() } else if w == "-u" || w == "-C" || w == "-P" { r = r.dropFirst(2) } else if w == "-S" || w.hasPrefix("--split-string") { return nil } else if w.hasPrefix("-") && !isAssignment(w) { r = r.dropFirst() } else if isAssignment(w) { r = r.dropFirst() } else { break }
            }
        case "sudo", "doas":
            while let w = r.first, w.hasPrefix("-") {
                r = r.dropFirst()
                if ["-u", "-g", "-C", "-D", "-h", "-p", "-r", "-t", "-U"].contains(w) { r = r.dropFirst() }
            }
        case "command", "builtin":
            if r.first == "-v" || r.first == "-V" { return nil }
            while let w = r.first, w.hasPrefix("-") { r = r.dropFirst() }
        case "exec":
            while let w = r.first, w.hasPrefix("-") { r = r.dropFirst(); if w == "-a" { r = r.dropFirst() } }
        case "time", "nohup", "caffeinate", "stdbuf", "noglob", "nocorrect", "coproc", "arch":
            while let w = r.first, w.hasPrefix("-") { r = r.dropFirst() }
        case "script":
            while let w = r.first, w.hasPrefix("-") { r = r.dropFirst(); if w == "-t" || w == "-T" { r = r.dropFirst() } }
            r = r.dropFirst()     // the typescript file
        case "dotenv":
            guard let dd = r.firstIndex(of: "--") else { return nil }
            r = r[(dd + 1)...]
        case "nice":
            while let w = r.first, w.hasPrefix("-") { r = r.dropFirst(); if w == "-n" { r = r.dropFirst() } }
        case "timeout":
            while let w = r.first, w.hasPrefix("-") { r = r.dropFirst(); if w == "-s" || w == "-k" { r = r.dropFirst() } }
            r = r.dropFirst()     // the duration
        case "xargs", "parallel":
            let longWithValue: Set<String> = ["--max-args", "--max-procs", "--delimiter", "--replace", "--max-lines", "--arg-file",
                                              "--eof", "--max-chars", "--process-slot-var", "--jobs"]
            while let w = r.first, w.hasPrefix("-") {
                r = r.dropFirst()
                if ["-I", "-n", "-P", "-L", "-d", "-E", "-s", "-J", "-R", "-a", "-j"].contains(w) || longWithValue.contains(w) { r = r.dropFirst() }
            }
        case "npx", "bunx", "pnpx", "uvx":
            while let w = r.first, w.hasPrefix("-") { r = r.dropFirst(); if w == "-p" || w == "--package" || w == "--from" { r = r.dropFirst() } }
        default: break
        }
        return r.isEmpty ? nil : Array(r)
    }

    /// The script of `sh -c SCRIPT` / `bash -lc SCRIPT` / `zsh -ec SCRIPT` / `bash -O extglob -c SCRIPT`; nil without -c.
    static func shellScript(_ rest: [String]) -> String? {
        var k = 0
        var sawC = false
        while k < rest.count {
            let w = rest[k]
            if w == "--" { k += 1; break }
            if w == "-c" || w == "--command" { sawC = true; k += 1; continue }
            if w == "-O" || w == "+O" || w == "-o" || w == "+o" { k += 2; continue }
            if let f = shortFlags(w) { if f.contains("c") { sawC = true }; k += 1; continue }
            if w.hasPrefix("--") || w.hasPrefix("+") { k += 1; continue }
            break
        }
        return sawC && k < rest.count ? rest[k] : nil
    }

    /// Options (with their values) before a migration tool's subcommand.
    static let migrationValueOptions: Set<String> = ["-c", "-x", "-n", "-e", "-u", "-d", "--config", "--name", "--knexfile", "--env",
                                                    "--url", "--schema", "--database", "--database-url", "--path", "--source", "--dir",
                                                    "--migrations-dir", "-path", "-database", "-source", "--defaults-file", "-W", "-X"]

    static func migration(_ name: String, _ rawRest: [String]) -> String? {
        var rest: [String] = []
        var k = 0
        // python's own flags (`-u`, `-B`, …) take no value except -W and -X (security review N4: `python -u manage.py flush`)
        let valueOptions: Set<String> = name == "python" || name == "python3" ? ["-W", "-X"] : migrationValueOptions
        while k < rawRest.count {
            let w = rawRest[k]
            if w.hasPrefix("-") && w.count > 1 {
                if !w.contains("=") && valueOptions.contains(w) { k += 1 }
                k += 1; continue
            }
            rest.append(w); k += 1
        }
        let a0 = rest.first ?? "", a1 = rest.count > 1 ? rest[1] : ""
        switch name {
        case "prisma":
            if a0 == "migrate" && ["deploy", "dev", "reset", "resolve"].contains(a1) { return "prisma migrate \(a1)" }
            if a0 == "db" && (a1 == "push" || a1 == "execute") { return "prisma db \(a1)" }
        case "alembic": if ["upgrade", "downgrade", "stamp"].contains(a0) { return "alembic \(a0)" }
        case "rails", "rake":
            if a0.hasPrefix("db:") && !["db:version", "db:migrate:status"].contains(a0) { return "\(name) \(a0)" }
        case "python", "python3":
            if base(a0) == "manage.py" && ["migrate", "flush"].contains(a1) { return "manage.py \(a1)" }
        case "manage.py", "django-admin":
            if ["migrate", "flush"].contains(a0) { return "\(name) \(a0)" }
        case "php":
            if base(a0) == "artisan", a1.hasPrefix("migrate") || a1 == "db:wipe" { return "artisan \(a1)" }
        case "artisan":
            if a0.hasPrefix("migrate") || a0 == "db:wipe" { return "artisan \(a0)" }
        case "knex": if a0.hasPrefix("migrate:") && a0 != "migrate:status" && a0 != "migrate:list" { return "knex \(a0)" }
        case "sequelize", "sequelize-cli": if a0.hasPrefix("db:migrate") || a0.hasPrefix("db:seed") { return "sequelize \(a0)" }
        case "flyway": if ["migrate", "clean", "undo", "repair", "baseline"].contains(a0) { return "flyway \(a0)" }
        case "dbmate": if ["up", "down", "rollback", "drop", "migrate"].contains(a0) { return "dbmate \(a0)" }
        case "typeorm": if a0 == "migration:run" || a0 == "migration:revert" || a0 == "schema:drop" { return "typeorm \(a0)" }
        case "drizzle-kit": if a0.hasPrefix("push") || a0.hasPrefix("migrate") || a0.hasPrefix("drop") { return "drizzle-kit \(a0)" }
        case "supabase":
            if a0 == "db" && ["reset", "push"].contains(a1) { return "supabase db \(a1)" }
            if a0 == "migration" && ["up", "repair"].contains(a1) { return "supabase migration \(a1)" }
        case "goose": if rest.contains(where: { ["up", "down", "reset", "redo", "up-to", "down-to"].contains($0) }) { return "goose" }
        case "diesel":
            if a0 == "migration" && ["run", "revert", "redo"].contains(a1) { return "diesel migration \(a1)" }
            if a0 == "database" && ["reset", "setup"].contains(a1) { return "diesel database \(a1)" }
        case "sqlx":
            if a0 == "migrate" && ["run", "revert"].contains(a1) { return "sqlx migrate \(a1)" }
            if a0 == "database" && ["drop", "reset"].contains(a1) { return "sqlx database \(a1)" }
        case "mix": if ["ecto.migrate", "ecto.rollback", "ecto.reset", "ecto.drop"].contains(a0) { return "mix \(a0)" }
        case "liquibase": if a0 == "update" || a0.hasPrefix("rollback") || a0 == "drop-all" { return "liquibase \(a0)" }
        case "migrate": if rest.contains(where: { ["up", "down", "drop", "force", "goto"].contains($0) }) { return "migrate" }
        case "atlas":
            if a0 == "migrate" && a1 == "apply" { return "atlas migrate apply" }
            if a0 == "schema" && (a1 == "apply" || a1 == "clean") { return "atlas schema \(a1)" }
        default: break
        }
        return nil
    }

    // MARK: git

    static let gitGlobalWithArg: Set<String> = ["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path", "--config-env"]

    static func analyzeGit(_ input: [String], depth: Int, ctx: GuardContext, cwd: String, env: [String: String] = [:],
                           into a: inout Analysis) {
        var r = input[...]
        var dir = cwd                          // the directory git acts on
        var config: [(String, String)] = []    // `-c key=value`
        var configEnvKeys: [String] = []
        func at(_ p: String) -> String {
            if p.contains("$") || p.contains("`") || dir == unknownCwd && !p.hasPrefix("/") { return unknownCwd }
            return PathClass.normalize(PathClass.expandTilde(p, home: ctx.home), cwd: dir)
        }
        // security review N2: the environment git reads, from `NAME=v git …` / `env NAME=v git …`; an exported GIT_* makes
        // both the repository and the configuration unknown
        let env = a.gitEnvInherited.merging(env) { $1 }   // fix round 3 (R2-2): inherited through sh -c / eval / runners
        if a.gitEnvExported { dir = unknownCwd; configEnvKeys.append("push.default") }
        // a config file chosen in the command can set remote.*.push or aliases (R2-7): the push destination is unknown
        if env["GIT_CONFIG_GLOBAL"] != nil || env["GIT_CONFIG_SYSTEM"] != nil || env["GIT_CONFIG"] != nil {
            configEnvKeys.append("push.default")
        }
        if let d = env["GIT_DIR"] { dir = at(d) }
        if let w = env["GIT_WORK_TREE"], env["GIT_DIR"] == nil { dir = at(w) }
        if let n = env["GIT_CONFIG_COUNT"] {
            if let count = Int(n), (0...64).contains(count) {
                for i in 0..<count {
                    if let k = env["GIT_CONFIG_KEY_\(i)"] { config.append((k.lowercased(), env["GIT_CONFIG_VALUE_\(i)"] ?? "")) } else { configEnvKeys.append("push.default") }
                }
            } else { configEnvKeys.append("push.default") }   // unreadable count: treat the push destination as unknown
        }
        if let params = env["GIT_CONFIG_PARAMETERS"] {
            for w in Shell.parse(params).commands.flatMap(\.words) {
                if let eq = w.firstIndex(of: "=") { config.append((String(w[..<eq]).lowercased(), String(w[w.index(after: eq)...]))) }
            }
        }
        while let w = r.first, w.hasPrefix("-") {
            r = r.dropFirst()
            var value: String?
            if gitGlobalWithArg.contains(w) { value = r.first; r = r.dropFirst() } else if let eq = w.firstIndex(of: "="),
                      gitGlobalWithArg.contains(String(w[..<eq])) { value = String(w[w.index(after: eq)...]) }
            let opt = w.split(separator: "=", maxSplits: 1).first.map(String.init) ?? w
            guard let v = value else { continue }
            switch opt {
            case "-C": dir = at(v)
            case "--git-dir", "--work-tree": dir = at(v)
            case "-c":
                if let eq = v.firstIndex(of: "=") { config.append((String(v[..<eq]).lowercased(), String(v[v.index(after: eq)...]))) } else { config.append((v.lowercased(), "true")) }
            case "--config-env":
                configEnvKeys.append((v.split(separator: "=", maxSplits: 1).first.map(String.init) ?? v).lowercased())
            default: break
            }
        }
        guard let sub = r.first else { return }
        var args = Array(r.dropFirst())
        // `git -c alias.p='push --force' p …` / `git -c alias.p='!git push origin main' p`
        if let alias = config.last(where: { $0.0 == "alias.\(sub.lowercased())" }) {
            if depth >= maxDepth { a.limitHit = true; a.limitWhy = "the command nests aliases too deeply"; return }
            if alias.1.hasPrefix("!") {
                var c = dir
                analyzeSource(String(alias.1.dropFirst()) + " " + args.joined(separator: " "), depth: depth + 1, ctx: ctx, cwd: &c, into: &a)
            } else {
                let expanded = (Shell.parse(alias.1).commands.first?.words ?? []) + args
                let globals = config.filter { !$0.0.hasPrefix("alias.") }.flatMap { ["-c", "\($0.0)=\($0.1)"] }
                analyzeGit(["-C", dir] + globals + expanded, depth: depth + 1, ctx: ctx, cwd: cwd, into: &a)
            }
            return
        }
        if gitWrites.contains(sub) { a.writeIntent = true }
        func flag(_ long: String, _ short: Character?) -> Bool {
            args.contains { isLong($0, [long]) || (short != nil && (shortFlags($0)?.contains(short!) ?? false)) }
        }
        let pushConfig = config.contains { ($0.0.hasPrefix("remote.") && $0.0.hasSuffix(".push")) || $0.0 == "push.default" }
            || configEnvKeys.contains { ($0.hasPrefix("remote.") && $0.hasSuffix(".push")) || $0 == "push.default" }
        switch sub {
        case "push", "send-pack":
            if pushConfig { a.findings.append(Finding(cls: .gitPushProtected, detail: "push destination set by -c")) }
            if sub == "send-pack" && !args.contains(where: { !$0.hasPrefix("-") }) { args.append("HEAD") }
            analyzePush(args, ctx: ctx, dir: dir, sendPack: sub == "send-pack", into: &a)
        case "reset":
            if args.contains(where: { isLong($0, ["--hard"]) }) { a.findings.append(Finding(cls: .gitResetHard, detail: "git reset --hard")) }
        case "clean":
            if flag("--force", "f") && !flag("--dry-run", "n") {
                a.findings.append(Finding(cls: .gitCleanForce, detail: "git clean -f"))
            }
        case "checkout":
            let positional = args.filter { !$0.hasPrefix("-") }
            let creates = args.contains { $0 == "-b" || $0 == "-B" || isLong($0, ["--orphan"]) }
            if args.contains("--") || args.contains(".") || flag("--force", "f") || (!creates && positional.count >= 2) {
                a.findings.append(Finding(cls: .gitCheckoutDiscard, detail: "git checkout (discards changes)"))
            }
        case "restore":
            let staged = flag("--staged", "S"), worktree = flag("--worktree", "W")
            if !staged || worktree { a.findings.append(Finding(cls: .gitCheckoutDiscard, detail: "git restore")) }
        case "switch":
            if flag("--force", "f") || args.contains(where: { isLong($0, ["--discard-changes"]) }) {
                a.findings.append(Finding(cls: .gitCheckoutDiscard, detail: "git switch --discard-changes"))
            }
        case "rm":
            // `git rm -rf .`: -f removes files with uncommitted changes
            if flag("--force", "f") { a.findings.append(Finding(cls: .gitCheckoutDiscard, detail: "git rm -f")) }
        case "stash":
            if let op = args.first, op == "drop" || op == "clear" {
                a.findings.append(Finding(cls: .gitStashDrop, detail: "git stash \(op)"))
            }
        case "branch":
            let forceDelete = args.contains { shortFlags($0)?.contains("D") ?? false }
                || ((flag("--delete", "d")) && flag("--force", "f"))
            if forceDelete { a.findings.append(Finding(cls: .gitBranchForceDelete, detail: "git branch -D")) }
        case "worktree":
            if args.first == "remove" && (args.contains { isLong($0, ["--force"]) } || args.contains("-f")) {
                a.findings.append(Finding(cls: .gitWorktreeForceRemove, detail: "git worktree remove --force"))
            }
        case "rebase", "filter-branch", "filter-repo":
            a.findings.append(Finding(cls: .gitHistoryRewrite, detail: "git \(sub)"))
        case "reflog":
            if let op = args.first, op == "expire" || op == "delete" {
                a.findings.append(Finding(cls: .gitHistoryRewrite, detail: "git reflog \(op)"))
            }
        case "update-ref":
            if args.contains("-d") || args.contains(where: { isLong($0, ["--delete"]) }) {
                a.findings.append(Finding(cls: .gitHistoryRewrite, detail: "git update-ref -d"))
            } else if let ref = args.first(where: { !$0.hasPrefix("-") }) {
                let b = ref.hasPrefix("refs/heads/") ? String(ref.dropFirst("refs/heads/".count)) : ref
                if ctx.policy.protectedBranches.contains(b) {
                    a.findings.append(Finding(cls: .gitHistoryRewrite, detail: "git update-ref \(b)"))
                }
            }
        default: break
        }
    }

    static func analyzePush(_ args: [String], ctx: GuardContext, dir: String, sendPack: Bool, into a: inout Analysis) {
        var positional: [String] = []
        var force = false, all = false, delete = false
        var k = 0
        while k < args.count {
            let w = args[k]
            if w == "--" { positional.append(contentsOf: args[(k + 1)...]); break }
            if w.hasPrefix("--") {
                if isLong(w, ["--force", "--force-with-lease", "--force-if-includes"]) { force = true } else if isLong(w, ["--all", "--mirror", "--branches", "--prune"]) { all = true } else if isLong(w, ["--delete"]) { delete = true } else if isLong(w, ["--repo", "--push-option", "--receive-pack", "--exec"]) && !w.contains("=") { k += 1 }
            } else if let f = shortFlags(w) {
                if f.contains("f") { force = true }
                if f.contains("d") { delete = true }
                if f.contains("o") { k += 1 }        // -o <push option>
            } else {
                positional.append(w)
            }
            k += 1
        }
        let refspecs = Array(positional.dropFirst())
        if refspecs.contains(where: { $0.hasPrefix("+") }) { force = true }
        if force { a.findings.append(Finding(cls: .gitForcePush, detail: "git push --force")) }
        let protected = Set(ctx.policy.protectedBranches)
        func branchHere() -> String? { dir == unknownCwd ? nil : ctx.currentBranch(dir) }
        func dest(_ spec: String) -> String {
            var s = spec.hasPrefix("+") ? String(spec.dropFirst()) : spec
            if let colon = s.lastIndex(of: ":") { s = String(s[s.index(after: colon)...]) }
            if s == "HEAD" || s == "@" || s.isEmpty { return branchHere() ?? "<unknown branch>" }
            for p in ["refs/heads/"] where s.hasPrefix(p) { s = String(s.dropFirst(p.count)) }
            if s.hasPrefix("heads/") { s = String(s.dropFirst("heads/".count)) }   // git's DWIM: `HEAD:heads/main` → main (N3)
            return s
        }
        // `git push origin :` / `+:` pushes every matching branch, `main` included (security review N3)
        if refspecs.contains(where: { $0 == ":" || $0 == "+:" }) {
            a.findings.append(Finding(cls: .gitPushProtected, detail: "matching push (:)"))
            return
        }
        if all {
            a.findings.append(Finding(cls: .gitPushProtected, detail: "git push --all/--mirror/--prune"))
            return
        }
        if refspecs.isEmpty {
            let b = branchHere()
            if b == nil || protected.contains(b!) {
                a.findings.append(Finding(cls: .gitPushProtected, detail: b ?? "current branch unknown"))
            }
            return
        }
        for spec in refspecs {
            let d = delete ? spec : dest(spec)
            if protected.contains(d) || d == "<unknown branch>" || d.contains("*") || d.contains("?") || d.contains("[") {
                a.findings.append(Finding(cls: .gitPushProtected, detail: d.contains("*") ? "wildcard refspec" : d))
                return
            }
        }
    }
}
