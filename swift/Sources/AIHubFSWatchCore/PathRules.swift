// PathRules.swift — turn an FSEvents absolute path into a worktree-relative path, keeping only git metadata that
// matters for freshness (HEAD, index, packed-refs, refs/**) and dropping every other .git internal.
public enum RelPath: Equatable, Sendable {
    case path(String, gitMeta: Bool)
    case drop          // .git internals, the root itself
    case outside       // not under the root (should not happen; counted)
    case tooLong       // > maxPathBytes: the flush becomes an overflow
}

public enum PathRules {
    public static func classify(root: String, absolute: String) -> RelPath {
        let r = root.hasSuffix("/") ? String(root.dropLast()) : root
        guard absolute.hasPrefix(r + "/") else { return absolute == r ? .drop : .outside }
        var rel = String(absolute.dropFirst(r.count + 1))
        while rel.hasSuffix("/") { rel.removeLast() }
        let parts = rel.split(separator: "/", omittingEmptySubsequences: false)
        if rel.isEmpty || parts.contains(where: { $0.isEmpty || $0 == "." || $0 == ".." }) { return .drop }
        if rel.utf8.count > FSWatchLimits.maxPathBytes { return .tooLong }
        if parts[0] == ".git" {
            if rel == ".git/HEAD" || rel == ".git/index" || rel == ".git/packed-refs" { return .path(rel, gitMeta: true) }
            if parts.count >= 3 && parts[1] == "refs" { return .path(rel, gitMeta: true) }
            return .drop
        }
        return .path(rel, gitMeta: false)
    }
}
