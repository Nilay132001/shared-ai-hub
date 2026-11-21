// FS.swift — the few filesystem and hashing primitives the fast path uses. Darwin calls only (realpath(3), open(2),
// read(2), write(2), rename(2), clonefile(2)); SHA-256 from CommonCrypto (part of libSystem). No network, no SQLite.
import CommonCrypto
import Darwin
import Foundation

public struct FSError: Error, Equatable, CustomStringConvertible {
    public let op: String
    public let path: String
    public let code: Int32
    public init(_ op: String, _ path: String, _ code: Int32) { self.op = op; self.path = path; self.code = code }
    public var isNotFound: Bool { code == ENOENT || code == ENOTDIR }
    public var isTooLarge: Bool { code == EFBIG }
    public var description: String { "\(op) \(path): \(String(cString: strerror(code))) (errno \(code))" }
}

public enum FS {
    /// Darwin realpath(3): resolves symlinks, `/var` → `/private/var`, and returns the on-disk case of every component.
    public static func realpath(_ path: String) -> String? {
        guard let p = Darwin.realpath(path, nil) else { return nil }
        defer { free(p) }
        return String(cString: p)
    }

    public static func exists(_ path: String) -> Bool { access(path, F_OK) == 0 }

    /// Size of a regular file (following symlinks); nil for anything else, directories included (review S2 M3).
    public static func fileSize(_ path: String) -> Int? { fileStat(path)?.size }

    public static func isDirectory(_ path: String) -> Bool {
        var st = stat()
        return stat(path, &st) == 0 && (st.st_mode & S_IFMT) == S_IFDIR
    }

    /// Size and modification time (ns since the epoch) of a regular file, following symlinks; nil otherwise.
    public static func fileStat(_ path: String) -> (size: Int, mtimeNs: Int)? {
        var st = stat()
        guard stat(path, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG else { return nil }
        return (Int(st.st_size), Int(st.st_mtimespec.tv_sec) * 1_000_000_000 + Int(st.st_mtimespec.tv_nsec))
    }

    public static func isRegularFile(_ path: String) -> Bool {
        var st = stat()
        return lstat(path, &st) == 0 && (st.st_mode & S_IFMT) == S_IFREG
    }

    /// Whole regular file, refusing anything larger than `limit` bytes (EFBIG). Fix round 1 (security review I10): opened
    /// with O_NONBLOCK and O_NOFOLLOW so a FIFO or a symlink planted in the hub home cannot hang or redirect the hook;
    /// anything but a regular file is EINVAL.
    public static func read(_ path: String, limit: Int = 16 << 20) throws -> [UInt8] {
        let fd = open(path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW | O_CLOEXEC)
        if fd < 0 { throw FSError("open", path, errno) }
        defer { close(fd) }
        var st = stat()
        if fstat(fd, &st) != 0 { throw FSError("fstat", path, errno) }
        if (st.st_mode & S_IFMT) != S_IFREG { throw FSError("read", path, EINVAL) }
        if Int(st.st_size) > limit { throw FSError("read", path, EFBIG) }
        if st.st_size == 0 { return [] }
        var out = [UInt8](repeating: 0, count: Int(st.st_size))
        var got = 0
        while got < out.count {
            let n = out.withUnsafeMutableBytes { Darwin.read(fd, $0.baseAddress! + got, $0.count - got) }
            if n < 0 { if errno == EINTR { continue }; throw FSError("read", path, errno) }
            if n == 0 { break }
            got += n
        }
        return Array(out[0..<got])
    }

    public static func mkdirs(_ path: String, mode: mode_t = 0o700) throws {
        if path.isEmpty || path == "/" { return }
        var st = stat()
        if stat(path, &st) == 0 { return }
        let parent = (path as NSString).deletingLastPathComponent
        try mkdirs(parent, mode: mode)
        if mkdir(path, mode) != 0 && errno != EEXIST { throw FSError("mkdir", path, errno) }
    }

    /// Write to `<path>.<pid>.tmp` then rename(2) over `path`: readers see the old or the new file, never a mix.
    public static func atomicWrite(_ path: String, _ bytes: [UInt8], mode: mode_t = 0o600) throws {
        // a fresh name each time, created exclusively and never through a symlink (security review note on atomicWrite)
        let tmp = "\(path).\(getpid()).\(UInt32.random(in: 0...UInt32.max)).tmp"
        let fd = open(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, mode)
        if fd < 0 { throw FSError("open", tmp, errno) }
        var off = 0
        while off < bytes.count {
            let n = bytes.withUnsafeBytes { write(fd, $0.baseAddress! + off, $0.count - off) }
            if n < 0 {
                if errno == EINTR { continue }
                let e = errno; close(fd); unlink(tmp); throw FSError("write", tmp, e)
            }
            off += n
        }
        close(fd)
        if rename(tmp, path) != 0 { let e = errno; unlink(tmp); throw FSError("rename", path, e) }
    }

    public static func sha256Hex(_ bytes: [UInt8]) -> String {
        var digest = [UInt8](repeating: 0, count: Int(CC_SHA256_DIGEST_LENGTH))
        bytes.withUnsafeBytes { _ = CC_SHA256($0.baseAddress, CC_LONG($0.count), &digest) }
        return hex(digest)
    }

    public static func sha256Hex(_ s: String) -> String { sha256Hex(Array(s.utf8)) }

    /// Streams the file through SHA-256 in 1 MB chunks.
    public static func sha256File(_ path: String) throws -> String {
        let fd = open(path, O_RDONLY | O_CLOEXEC)
        if fd < 0 { throw FSError("open", path, errno) }
        defer { close(fd) }
        var ctx = CC_SHA256_CTX()
        CC_SHA256_Init(&ctx)
        var buf = [UInt8](repeating: 0, count: 1 << 20)
        while true {
            let n = buf.withUnsafeMutableBytes { Darwin.read(fd, $0.baseAddress!, $0.count) }
            if n < 0 { if errno == EINTR { continue }; throw FSError("read", path, errno) }
            if n == 0 { break }
            buf.withUnsafeBytes { _ = CC_SHA256_Update(&ctx, $0.baseAddress, CC_LONG(n)) }
        }
        var digest = [UInt8](repeating: 0, count: Int(CC_SHA256_DIGEST_LENGTH))
        CC_SHA256_Final(&digest, &ctx)
        return hex(digest)
    }

    static func hex(_ bytes: [UInt8]) -> String {
        let digits = Array("0123456789abcdef".utf8)
        var out = [UInt8]()
        out.reserveCapacity(bytes.count * 2)
        for b in bytes { out.append(digits[Int(b >> 4)]); out.append(digits[Int(b & 0xF)]) }
        return String(decoding: out, as: UTF8.self)
    }

    /// The user's home: $HOME, else the password database (the same order as Node's os.homedir()).
    public static func userHome(_ env: [String: String]) -> String {
        if let h = env["HOME"], !h.isEmpty { return h }
        if let pw = getpwuid(getuid()), let dir = pw.pointee.pw_dir { return String(cString: dir) }
        return "/"
    }
}
