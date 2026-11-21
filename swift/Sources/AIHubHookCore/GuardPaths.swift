// GuardPaths.swift — Task 2.4: restricted-path denies for tool reads/edits and shell readers (spec §7.4). Every word,
// `--opt=value` value, `ref:path` tail and redirection target is classified (lexically and through realpath(3)), plus
// the string literals inside `python -c` / `node -e` style code. Best effort: indirect reads (an interpreter building a
// path at run time, globs the shell expands, scripts on disk) are not seen. testdata/restricted-corpus.json lists those
// as expected-miss; nothing here is complete protection.
// Fix round 1 (security review I8, I9, I11): `-X<value>` tails, `~user/`, ancestors of stores for recursive readers and
// search/MCP tools; each distinct word is resolved once per command (repeated words cost nothing extra).
import Foundation

extension Guard {
    static let codeFlags: [String: Set<String>] = [
        "python": ["-c"], "python3": ["-c"], "node": ["-e", "-p", "--eval", "--print"], "ruby": ["-e"],
        "perl": ["-e", "-E"], "bun": ["-e", "--eval"], "php": ["-r"], "osascript": ["-e"],
    ]

    /// The strings a word may name a path with: itself, the value of `--opt=value`, the tail of `rev:path`, and the
    /// name after curl-style `@file`.
    static func candidates(_ w: String) -> [String] {
        var out = [w]
        if w.hasPrefix("@") { out.append(String(w.dropFirst())) }
        if let eq = w.firstIndex(of: "="), w.hasPrefix("-") || isAssignment(w) { out.append(String(w[w.index(after: eq)...])) }
        // a value attached to a short option: `-f.env`, `-d@.env` (security review I8)
        if w.hasPrefix("-") && !w.hasPrefix("--") && w.count > 2 {
            let tail = String(w.dropFirst(2))
            out.append(tail.hasPrefix("@") ? String(tail.dropFirst()) : tail)
        }
        if !w.contains("://"), let colon = w.lastIndex(of: ":"), colon != w.startIndex {
            out.append(String(w[w.index(after: colon)...]))
        }
        return out.filter { !$0.isEmpty }
    }

    /// `~name/…` → `<parent of home>/name/…` (macOS keeps homes side by side under /Users).
    static func expandUserTilde(_ p: String, home: String) -> String {
        guard p.hasPrefix("~"), !p.hasPrefix("~/"), p != "~" else { return p }
        let body = p.dropFirst()
        let name = body.prefix { $0 != "/" }
        guard !name.isEmpty, name.allSatisfy({ $0.isLetter || $0.isNumber || $0 == "_" || $0 == "-" || $0 == "." }) else { return p }
        return (home as NSString).deletingLastPathComponent + "/" + body
    }

    static func pathFinding(_ raw0: String, ctx: GuardContext, cwd: String) -> Finding? {
        let raw = expandUserTilde(raw0, home: ctx.home)
        let kind = PathClass.classifyResolved(raw, cwd: cwd, home: ctx.home, hubHome: ctx.hubHome,
                                              restricted: ctx.policy.restrictedPaths, secrets: ctx.policy.secretPatterns)
        return kind == .none ? nil : Finding(cls: .restrictedPath, detail: "\(raw0) (\(kind.rawValue))")
    }

    /// A directory a recursive reader or search tool walks that contains a store: inside `~/.claude`, `~/.codex`,
    /// `~/.cursor` or the hub home (so `rg x ~` stays allowed but `rg x ~/.codex` does not; security review I9).
    static func ancestorFinding(_ raw0: String, ctx: GuardContext, cwd: String) -> Finding? {
        guard cwd != unknownCwd || raw0.hasPrefix("/") || raw0.hasPrefix("~") else { return nil }
        let raw = expandUserTilde(raw0, home: ctx.home)
        let n = PathClass.normalize(PathClass.expandTilde(raw, home: ctx.home), cwd: cwd)
        let real = FS.realpath(n) ?? n
        let realHome = FS.realpath(ctx.home) ?? ctx.home
        var roots = [".claude", ".codex", ".cursor"].map { ctx.home + "/" + $0 } + [ctx.hubHome]
        roots += [".claude", ".codex", ".cursor"].map { realHome + "/" + $0 } + [FS.realpath(ctx.hubHome) ?? ctx.hubHome]
        for r in roots {
            let rl = r.lowercased()
            for cand in [n.lowercased(), real.lowercased()] where cand == rl || cand.hasPrefix(rl + "/") {
                return Finding(cls: .restrictedPath, detail: "\(raw0) (contains a store)")
            }
        }
        return nil
    }

    /// Quoted string literals inside interpreter code ('…', "…", `…`).
    static func literals(_ code: String) -> [String] {
        var out: [String] = []
        let c = Array(code.unicodeScalars)
        var k = 0
        while k < c.count {
            let q = c[k]
            if q == "'" || q == "\"" || q == "`" {
                var s = ""
                k += 1
                while k < c.count && c[k] != q {
                    if c[k] == "\\" && k + 1 < c.count { s.unicodeScalars.append(c[k + 1]); k += 2; continue }
                    s.unicodeScalars.append(c[k]); k += 1
                }
                out.append(s)
            }
            k += 1
        }
        return out
    }

    static func analyzePaths(_ cmd: ShellCommand, ctx: GuardContext, cwd: String, into a: inout Analysis) {
        // each distinct (cwd, word) is classified once per analysis: repeated words cost nothing (security review I11)
        for w in cmd.words where a.checkedWords.insert(cwd + "\u{0}" + w).inserted {
            for cand in candidates(w) {
                if let f = pathFinding(cand, ctx: ctx, cwd: cwd) { a.findings.append(f); break }
            }
        }
        for r in cmd.redirects where r.op != "<<<" {
            if let f = pathFinding(r.target, ctx: ctx, cwd: cwd) { a.findings.append(f) }
        }
        guard let first = cmd.words.first, let flags = codeFlags[base(first)] else { return }
        var k = 1
        while k < cmd.words.count {
            if flags.contains(cmd.words[k]), k + 1 < cmd.words.count {
                for lit in literals(cmd.words[k + 1]) {
                    if let f = pathFinding(lit, ctx: ctx, cwd: cwd) { a.findings.append(f) }
                }
                k += 1
            }
            k += 1
        }
    }

    static func toolPathAnalysis(_ input: HookInput, ctx: GuardContext) -> Analysis {
        var a = Analysis()
        let cwd = input.cwd.isEmpty ? ctx.cwd : input.cwd
        if input.undecodablePaths > 0 {     // a file: URI the hook cannot decode could name any file (R2-4): fail closed
            a.findings.append(Finding(cls: .restrictedPath, detail: "a file: URI that cannot be decoded"))
        }
        for p in input.paths {
            if let f = pathFinding(p, ctx: ctx, cwd: cwd) { a.findings.append(f) } else if (input.kind == .search && input.tool != "LS") || input.kind == .other,   // LS is not recursive (N7)
                let f = ancestorFinding(p, ctx: ctx, cwd: cwd) { a.findings.append(f) }
        }
        if let g0 = input.globPattern {
            // A search glob that targets secret files (`.env*`, `**/*.pem`, `**/*.{pem,key}`) or a store reads restricted content.
            for g in expandBraces(g0) where PathClass.isSecret(PathClass.basename(g), patterns: ctx.policy.secretPatterns)
                || PathClass.classify(g, cwd: cwd, home: ctx.home, hubHome: ctx.hubHome,
                                      restricted: ctx.policy.restrictedPaths, secrets: []) == .store {
                a.findings.append(Finding(cls: .restrictedPath, detail: "\(g0) (glob)"))
                break
            }
        }
        return a
    }
}
