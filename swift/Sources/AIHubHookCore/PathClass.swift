// PathClass.swift — the Swift side of packages/core/src/pathclass.ts (secret files, spec §5.1; restricted stores, §7.4).
// Lexical and pure; `PathClass.classifyResolved` adds one realpath(3) so a symlink into a store is caught too.

public enum PathKind: String, Equatable, Sendable { case store, secret, none }

public enum PathClass {
    public static let defaultSecretPatterns = [
        ".env*", "*.pem", "*.key", "*.p12", "*.pfx", "id_rsa*", "id_dsa*", "id_ecdsa*", "id_ed25519*",
        "credentials", "credentials.*", ".netrc", ".pgpass", ".npmrc", ".pypirc",
        ".git-credentials", "**/.docker/config.json", "**/.kube/config", "terraform.tfstate*", "*.keystore", "*.jks", "*.ppk",
        ".htpasswd", "**/.config/gh/hosts.yml", "service-account*.json",
    ]
    public static let defaultRestrictedPaths = [
        "~/.claude/projects", "~/.codex/sessions", "~/.codex/*.sqlite*", "~/.cursor/projects/*/agent-transcripts", "$AIHUB_HOME",
        "~/.codex/archived_sessions", "~/.codex/history.jsonl", "~/.claude/history.jsonl", "~/.claude.json",
        "~/.cursor/projects/*/terminals", "~/.cursor/plans", "~/Library/Application Support/Cursor/User/globalStorage/state.vscdb*",
    ]

    static func lowered(_ s: String) -> [UInt8] { s.utf8.map { $0 >= 65 && $0 <= 90 ? $0 + 32 : $0 } }

    static func matchAt(_ p: [UInt8], _ pi: Int, _ s: [UInt8], _ sj: Int) -> Bool {
        var i = pi, j = sj
        let star = UInt8(ascii: "*"), slash = UInt8(ascii: "/"), question = UInt8(ascii: "?")
        while i < p.count {
            if p[i] == star && i + 1 < p.count && p[i + 1] == star {
                var k = j
                while k <= s.count { if matchAt(p, i + 2, s, k) { return true }; k += 1 }
                return false
            }
            if p[i] == star {
                var k = j
                while k <= s.count {
                    if matchAt(p, i + 1, s, k) { return true }
                    if k < s.count && s[k] == slash { return false }
                    k += 1
                }
                return false
            }
            if j >= s.count { return false }
            if p[i] == question { if s[j] == slash { return false } } else if p[i] != s[j] { return false }
            i += 1; j += 1
        }
        return j == s.count
    }

    public static func globMatch(_ pattern: String, _ subject: String) -> Bool {
        matchAt(lowered(pattern), 0, lowered(subject), 0)
    }

    public static func normalize(_ path: String, cwd: String) -> String {
        let full = path.utf8.first == UInt8(ascii: "/") ? path : cwd + "/" + path
        // Split on the byte '/', like JavaScript's split('/'), so a combining mark after '/' cannot hide a separator.
        var out: [String] = []
        for part in full.utf8.split(separator: UInt8(ascii: "/"), omittingEmptySubsequences: true) {
            let s = String(decoding: part, as: UTF8.self)
            if s.utf8.elementsEqual(".".utf8) { continue }
            if s.utf8.elementsEqual("..".utf8) { if !out.isEmpty { out.removeLast() } } else { out.append(s) }
        }
        return "/" + out.joined(separator: "/")
    }

    public static func expandTilde(_ path: String, home: String) -> String {
        let b = Array(path.utf8)
        if b == [UInt8(ascii: "~")] { return home }
        if b.count >= 2 && b[0] == UInt8(ascii: "~") && b[1] == UInt8(ascii: "/") { return home + String(decoding: b[1...], as: UTF8.self) }
        return path
    }

    public static func basename(_ path: String) -> String {
        let b = Array(path.utf8)
        guard let i = b.lastIndex(of: UInt8(ascii: "/")) else { return path }
        return String(decoding: b[(i + 1)...], as: UTF8.self)
    }

    public static func isSecret(_ normalized: String, patterns: [String] = defaultSecretPatterns) -> Bool {
        let base = basename(normalized)
        return patterns.contains { $0.contains("/") ? globMatch($0, normalized) : globMatch($0, base) }
    }

    public static func expandRestricted(_ pattern: String, home: String, hubHome: String) -> String {
        let token = Array("$AIHUB_HOME".utf8), b = Array(pattern.utf8)
        if b == token || (b.starts(with: token) && b.count > token.count && b[token.count] == UInt8(ascii: "/")) {
            return hubHome + String(decoding: b[token.count...], as: UTF8.self)
        }
        return expandTilde(pattern, home: home)
    }

    public static func isRestrictedStore(_ normalized: String, home: String, hubHome: String,
                                         patterns: [String] = defaultRestrictedPaths) -> Bool {
        patterns.contains { p in
            let e = normalize(expandRestricted(p, home: home, hubHome: hubHome), cwd: "/")
            return globMatch(e, normalized) || globMatch(e + "/**", normalized)
        }
    }

    /// Lexical class; `store` wins over `secret`.
    public static func classify(_ path: String, cwd: String, home: String, hubHome: String,
                                restricted: [String] = defaultRestrictedPaths,
                                secrets: [String] = defaultSecretPatterns) -> PathKind {
        let n = normalize(expandTilde(path, home: home), cwd: cwd)
        if isRestrictedStore(n, home: home, hubHome: hubHome, patterns: restricted) { return .store }
        if isSecret(n, patterns: secrets) { return .secret }
        return .none
    }

    /// Lexical class, then the class of realpath(path) when the path exists (catches symlinks into a store or onto a
    /// secret file). The stricter of the two wins.
    public static func classifyResolved(_ path: String, cwd: String, home: String, hubHome: String,
                                        restricted: [String], secrets: [String]) -> PathKind {
        let lexical = classify(path, cwd: cwd, home: home, hubHome: hubHome, restricted: restricted, secrets: secrets)
        if lexical == .store { return .store }
        let n = normalize(expandTilde(path, home: home), cwd: cwd)
        guard let real = FS.realpath(n), real != n else { return lexical }
        // realpath gives the on-disk spelling; the store patterns use the user's spelling of home, so resolve home too.
        let realHome = FS.realpath(home) ?? home
        let realHub = FS.realpath(hubHome) ?? hubHome
        let resolved = classify(real, cwd: "/", home: realHome, hubHome: realHub, restricted: restricted, secrets: secrets)
        if resolved == .store { return .store }
        return lexical == .secret || resolved == .secret ? .secret : .none
    }
}
