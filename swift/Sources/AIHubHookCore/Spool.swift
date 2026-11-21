// Spool.swift — Task 2.8: one CRC-framed line per hook call, appended to `spool/events.ndjson` with a single write(2) on
// an O_APPEND descriptor (concurrent hooks never interleave inside a line). The line format and key order equal
// packages/core HubEvent + frame.ts (testdata/vectors/hubevent.json). A failed or short write never blocks the hook:
// it returns a note for stderr; a short write is terminated with "\n" so the partial line is quarantined alone (spec §8).
import Darwin

/// The agent process a hook call belongs to (contract draft v7; requested by M10 to bind sessions to real processes):
/// the hook's nearest non-shell ancestor, its pid and its start time in epoch ms (`AgentIdentity`, Task 2.14). Process
/// metadata only — never a command line, an executable path, the environment or any output (decision 5).
public struct AgentProcess: Equatable, Sendable {
    public let pid: Int
    public let startMs: Int
    public init(pid: Int, startMs: Int) { self.pid = pid; self.startMs = startMs }
}

public struct HubEventRecord: Equatable, Sendable {
    public var id: String
    public var at: Int
    public var app: App
    public var sessionId: String
    public var transcriptPath: String?
    public var event: String
    public var worktree: String?
    public var cwd: String
    public var tool: String?
    public var shape: [String]
    public var decision: String          // allow | deny | context
    public var reason: String?
    public var paths: [String]
    public var clone: String?
    public var flags: [String]
    public var pid: Int
    public var durMs: Int
    public var agent: AgentProcess?

    public init(id: String, at: Int, app: App, sessionId: String, transcriptPath: String?, event: String, worktree: String?,
                cwd: String, tool: String?, shape: [String], decision: String, reason: String?, paths: [String],
                clone: String?, flags: [String], pid: Int, durMs: Int, agent: AgentProcess? = nil) {
        self.id = id; self.at = at; self.app = app; self.sessionId = sessionId; self.transcriptPath = transcriptPath
        self.event = event; self.worktree = worktree; self.cwd = cwd; self.tool = tool; self.shape = shape
        self.decision = decision; self.reason = reason; self.paths = paths; self.clone = clone; self.flags = flags
        self.pid = pid; self.durMs = durMs; self.agent = agent
    }

    private static func opt(_ s: String?) -> JSONValue { s.map { .string($0) } ?? .null }

    public var json: JSONValue {
        .object([
            ("v", .int(1)), ("id", .string(id)), ("at", .int(at)), ("app", .string(app.rawValue)),
            ("session", .object([("app", .string(app.rawValue)), ("sessionId", .string(sessionId)),
                                 ("transcriptPath", Self.opt(transcriptPath))])),
            ("event", .string(event)), ("worktree", Self.opt(worktree)), ("cwd", .string(cwd)), ("tool", Self.opt(tool)),
            ("shape", .array(shape.map { .string($0) })), ("decision", .string(decision)), ("reason", Self.opt(reason)),
            ("paths", .array(paths.map { .string($0) })), ("clone", Self.opt(clone)), ("flags", .array(flags.map { .string($0) })),
            ("hook", .object([("pid", .int(pid)), ("durMs", .int(durMs))])),
            ("agent", agent.map { .object([("pid", .int($0.pid)), ("startMs", .int($0.startMs))]) } ?? .null),
        ])
    }

    public var line: [UInt8] { Frame.encode(json: JSONWriter.write(json)) }
}

/// The system call, injectable so tests can simulate ENOSPC and short writes without a full disk.
public protocol SpoolWriter {
    /// Bytes written, or -errno.
    func write(fd: Int32, bytes: [UInt8]) -> Int
}

public struct SystemSpoolWriter: SpoolWriter {
    public init() {}
    public func write(fd: Int32, bytes: [UInt8]) -> Int {
        while true {
            let n = bytes.withUnsafeBytes { Darwin.write(fd, $0.baseAddress, $0.count) }
            if n >= 0 { return n }
            if errno != EINTR { return -Int(errno) }
        }
    }
}

public enum SpoolResult: Equatable, Sendable {
    case appended
    case failed(errno: Int32)
    case short(written: Int)

    public var note: String? {
        switch self {
        case .appended: return nil
        case .failed(let e): return "spool append failed (\(e == ENOSPC ? "ENOSPC" : e == EFBIG ? "EFBIG" : "errno \(e)")); event not recorded"
        case .short(let n): return "spool append was cut short after \(n) bytes; the partial line will be quarantined"
        }
    }
}

public enum Spool {
    public static func append(_ line: [UInt8], file: String, writer: SpoolWriter = SystemSpoolWriter()) -> SpoolResult {
        var fd = open(file, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC, 0o600)
        if fd < 0 && errno == ENOENT {
            let dir = String(file[..<(file.lastIndex(of: "/") ?? file.endIndex)])
            try? FS.mkdirs(dir)
            fd = open(file, O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC, 0o600)
        }
        if fd < 0 { return .failed(errno: errno) }
        defer { close(fd) }
        // only a regular file: never block on, or write into, a FIFO/device planted at the spool path (security review I10)
        var st = stat()
        if fstat(fd, &st) != 0 || (st.st_mode & S_IFMT) != S_IFREG { return .failed(errno: EINVAL) }
        let n = writer.write(fd: fd, bytes: line)
        if n < 0 { return .failed(errno: Int32(-n)) }
        if n < line.count {
            _ = writer.write(fd: fd, bytes: [UInt8(ascii: "\n")])
            return .short(written: n)
        }
        return .appended
    }
}
