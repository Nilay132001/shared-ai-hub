// Clone.swift — Task 2.7: pre-edit APFS clones (clonefile(2), O(1)) into `clones/<session-key>/<ulid>/` with a
// manifest. Files matching a secret pattern (spec §5.1) are never cloned and never hashed: only their size is recorded
// (Nilay, 2026-11-13: "Store secret-file size only, not content hashes."). A file on another volume or a non-APFS volume is skipped and recorded (no byte copy inside the hook).
import Darwin
import Foundation

public struct CloneEntry: Equatable, Sendable {
    public let path: String          // canonical path; for a secret file only "secret:<sha256 of the path>"
    public let clone: String?        // file name inside the clone directory
    public let size: Int?
    public let secret: Bool
    public let absent: Bool          // the edit creates the file
    public let skipped: String?      // why no clone was made (errno name)
}

public struct CloneResult: Equatable, Sendable {
    public let dir: String
    public let entries: [CloneEntry]
}

public enum Clone {
    /// Test seam only: runs after the regular-file check and before the clone, to simulate a swap race.
    @TaskLocal public static var afterCheckForTesting: (@Sendable (String) -> Void)?

    public static func before(files: [String], cwd: String, dir: String, secretPatterns: [String]) throws -> CloneResult {
        try FS.mkdirs(dir)
        var entries: [CloneEntry] = []
        for (i, f) in files.enumerated() {
            let lexical = PathClass.normalize(f, cwd: cwd)
            let real = FS.realpath(lexical)
            let path = real ?? lexical
            let secret = PathClass.isSecret(lexical, patterns: secretPatterns) || PathClass.isSecret(path, patterns: secretPatterns)
            if real != nil, FS.fileSize(path) == nil {
                // exists but is not a regular file (a directory, FIFO, device): never cloned; clonefile(2) would copy a whole
                // directory tree, secret files included (review S2 C1)
                entries.append(CloneEntry(path: secret ? Privacy.secretRef(path) : path, clone: nil, size: nil, secret: secret, absent: false, skipped: "not-regular"))
                continue
            }
            guard real != nil, let size = FS.fileSize(path) else {
                entries.append(CloneEntry(path: secret ? Privacy.secretRef(path) : path, clone: nil, size: nil, secret: secret, absent: true, skipped: nil))
                continue
            }
            if secret {
                // size only: no content hash, so a weak secret cannot be brute-forced from the manifest
                entries.append(CloneEntry(path: Privacy.secretRef(path), clone: nil, size: size, secret: true, absent: false, skipped: nil))
                continue
            }
            afterCheckForTesting?(path)
            let name = String(i)
            // clone through a descriptor opened without following a final symlink and re-checked as a regular file, so a
            // path swapped for a directory or symlink after the check above is never cloned (coordinator re-review TOCTOU)
            let fd = open(path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC)
            if fd < 0 {
                let e = errno
                entries.append(CloneEntry(path: path, clone: nil, size: size, secret: false, absent: false,
                                          skipped: e == ELOOP ? "not-regular" : errnoName(e)))
                continue
            }
            defer { close(fd) }
            var st = stat()
            guard fstat(fd, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG else {
                entries.append(CloneEntry(path: path, clone: nil, size: nil, secret: false, absent: false, skipped: "not-regular"))
                continue
            }
            if fclonefileat(fd, AT_FDCWD, dir + "/" + name, 0) == 0 {
                // post-clone check: the clone must itself be a regular file
                let ok = FS.isRegularFile(dir + "/" + name)
                entries.append(CloneEntry(path: path, clone: ok ? name : nil, size: Int(st.st_size), secret: false, absent: false,
                                          skipped: ok ? nil : "not-regular"))
            } else {
                let e = errno
                entries.append(CloneEntry(path: path, clone: nil, size: Int(st.st_size), secret: false, absent: false,
                                          skipped: errnoName(e)))
            }
        }
        try FS.atomicWrite(dir + "/manifest.json", manifest(entries))
        return CloneResult(dir: dir, entries: entries)
    }

    static func errnoName(_ e: Int32) -> String {
        switch e {
        case EXDEV: return "EXDEV"
        case ENOTSUP: return "ENOTSUP"
        case ENOSPC: return "ENOSPC"
        case EACCES: return "EACCES"
        case EEXIST: return "EEXIST"
        default: return "errno \(e)"
        }
    }

    static func manifest(_ entries: [CloneEntry]) -> [UInt8] {
        let files: [JSONValue] = entries.map { e in
            var o: [(String, JSONValue)] = [("path", .string(e.path))]
            if let c = e.clone { o.append(("clone", .string(c))) }
            if let s = e.size { o.append(("size", .int(s))) }
            o.append(("secret", .bool(e.secret)))
            if e.absent { o.append(("absent", .bool(true))) }
            if let s = e.skipped { o.append(("skipped", .string(s))) }
            return .object(o)
        }
        return JSONWriter.write(.object([("v", .int(1)), ("files", .array(files))]))
    }
}
