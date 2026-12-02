// Files.swift — file-system trust checks and the trusted-store writer (m5-policy.md §7.0).
// Reads of the hub home (owned by the human who ran sudo) never follow a symlink in the last component, accept only
// regular, single-link files owned by that uid, and cap the size. The store is written only when every directory from
// `/` down to it is owned by the trusted uid or root and is not group/other-writable.
import Foundation

public enum ApprovalsError: Error, Equatable, CustomStringConvertible {
    case notTrustedUid, noSudoUid, untrustedDir(String), untrustedFile(String), missing(String), tooLarge(String)
    case io(String), invalid(String), refused(String), declined
    public var description: String {
        switch self {
        case .notTrustedUid: return "must run as root (through sudo)"
        case .noSudoUid: return "SUDO_UID is missing"
        case .untrustedDir(let p): return "untrusted directory: \(p)"
        case .untrustedFile(let p): return "untrusted file: \(p)"
        case .missing(let p): return "missing: \(p)"
        case .tooLarge(let p): return "too large: \(p)"
        case .io(let w): return "i/o error: \(w)"
        case .invalid(let w): return "invalid input: \(w)"
        case .refused(let w): return "refused: \(w)"
        case .declined: return "not confirmed"
        }
    }
}

func lstatOf(_ path: String) -> stat? {
    var st = stat()
    return lstat(path, &st) == 0 ? st : nil
}

/// Every directory from `/` to `dir` (inclusive) is a real directory (no symlink), owned by `uid` or root, and not
/// group- or other-writable.
public func dirChainTrusted(_ dir: String, uid: uid_t) -> Bool {
    guard dir.hasPrefix("/") else { return false }
    var path = ""
    let parts = dir.split(separator: "/", omittingEmptySubsequences: true)
    for p in [""] + parts.map(String.init) {
        path = p.isEmpty ? "/" : (path == "/" ? "/\(p)" : "\(path)/\(p)")
        guard let st = lstatOf(path), (st.st_mode & S_IFMT) == S_IFDIR else { return false }
        if st.st_uid != uid && st.st_uid != 0 { return false }
        if st.st_mode & 0o022 != 0 { return false }
    }
    return true
}

/// Read a regular file owned by `owner` (no symlink, one link, ≤ maxBytes). `nil` when it does not exist.
public func readOwnedFile(_ path: String, owner: uid_t, maxBytes: Int = 1 << 20) throws -> Data? {
    let fd = open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
    if fd < 0 {
        if errno == ENOENT { return nil }
        throw ApprovalsError.untrustedFile(path)
    }
    defer { close(fd) }
    var st = stat()
    guard fstat(fd, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG, st.st_nlink == 1, st.st_uid == owner else {
        throw ApprovalsError.untrustedFile(path)
    }
    guard Int(st.st_size) <= maxBytes else { throw ApprovalsError.tooLarge(path) }
    var data = Data(count: Int(st.st_size))
    let n = data.withUnsafeMutableBytes { read(fd, $0.baseAddress, Int(st.st_size)) }
    guard n == Int(st.st_size) else { throw ApprovalsError.io("short read: \(path)") }
    return data
}

/// The trusted approvals store (root-owned in production).
public struct ApprovalsStore: Sendable {
    public let dir: String
    public let trustedUid: uid_t
    public init(dir: String, trustedUid: uid_t) { self.dir = dir; self.trustedUid = trustedUid }
    public static let system = ApprovalsStore(dir: "/Library/Application Support/AIHub/approvals", trustedUid: 0)

    func prepare(runningAs uid: uid_t) throws {
        guard uid == trustedUid else { throw ApprovalsError.notTrustedUid }
        if lstatOf(dir) == nil {
            // only the last component is created; the parent (root:wheel 0755) comes from the M12 install step (review M3)
            let parent = (dir as NSString).deletingLastPathComponent
            guard lstatOf(parent) != nil else {
                throw ApprovalsError.io("store parent directory \(parent) is missing — the install step creates it (root:wheel 0755)")
            }
            guard mkdir(dir, 0o755) == 0 || errno == EEXIST else { throw ApprovalsError.io("mkdir \(dir)") }
        }
        guard dirChainTrusted(dir, uid: trustedUid) else { throw ApprovalsError.untrustedDir(dir) }
    }

    public func write(_ name: String, _ data: Data, runningAs uid: uid_t, random: () -> UInt64) throws {
        try prepare(runningAs: uid)
        let tmp = "\(dir)/.\(String(random(), radix: 16)).tmp"
        let fd = open(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o644)
        guard fd >= 0 else { throw ApprovalsError.io("create temp") }
        let ok = data.withUnsafeBytes { Darwin.write(fd, $0.baseAddress, data.count) } == data.count && fsync(fd) == 0
        close(fd)
        guard ok, rename(tmp, "\(dir)/\(name)") == 0 else { throw ApprovalsError.io("write \(name)") }
        syncDir()
    }

    public func append(_ name: String, _ line: Data, runningAs uid: uid_t) throws {
        try prepare(runningAs: uid)
        let fd = open("\(dir)/\(name)", O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW, 0o644)
        guard fd >= 0 else { throw ApprovalsError.io("open \(name)") }
        defer { close(fd) }
        var st = stat()
        guard fstat(fd, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG, st.st_nlink == 1, st.st_uid == trustedUid else {
            throw ApprovalsError.untrustedFile(name)
        }
        guard line.withUnsafeBytes({ Darwin.write(fd, $0.baseAddress, line.count) }) == line.count, fsync(fd) == 0 else {
            throw ApprovalsError.io("append \(name)")
        }
    }

    /// Rename `name` to `name.retired-<suffix>`; nothing is deleted. False when there was nothing to retire.
    public func retire(_ name: String, suffix: String, runningAs uid: uid_t) throws -> Bool {
        try prepare(runningAs: uid)
        if rename("\(dir)/\(name)", "\(dir)/\(name).retired-\(suffix)") != 0 {
            if errno == ENOENT { return false }
            throw ApprovalsError.io("retire \(name)")
        }
        syncDir()
        return true
    }

    public func read(_ name: String) throws -> Data? {
        if lstatOf(dir) == nil { return nil }                          // no store yet: nothing granted
        guard dirChainTrusted(dir, uid: trustedUid) else { throw ApprovalsError.untrustedDir(dir) }
        return try readOwnedFile("\(dir)/\(name)", owner: trustedUid, maxBytes: 1 << 26)
    }

    func syncDir() {
        let fd = open(dir, O_RDONLY)
        if fd >= 0 { _ = fsync(fd); close(fd) }
    }
}
