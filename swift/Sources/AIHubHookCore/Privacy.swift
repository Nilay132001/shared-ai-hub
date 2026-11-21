// Privacy.swift — what the fast path may write about a tool call (Nilay, 2026-11-13): reason classes, hashes, decisions
// and paths, never command text, secret values or tool output. A path that matches a secret pattern is written only as
// "secret:<sha256 of its canonical path>" (spool events and clone manifests).
public enum Privacy {
    public static func secretRef(_ canonicalPath: String) -> String { "secret:" + FS.sha256Hex(canonicalPath) }

    /// The form of `path` (as the app gave it) that may be stored.
    public static func storablePath(_ path: String, cwd: String, home: String, secretPatterns: [String]) -> String {
        let n = PathClass.normalize(PathClass.expandTilde(path, home: home), cwd: cwd)
        let real = FS.realpath(n) ?? n
        if PathClass.isSecret(n, patterns: secretPatterns) || PathClass.isSecret(real, patterns: secretPatterns) { return secretRef(real) }
        return path
    }
}
