import Darwin
import Foundation

/// One request line out, one reply line back. M3 §1: NDJSON over `run/aihubd.sock`.
public protocol RPCTransport: Sendable {
    func roundTrip(_ line: Data) async throws(HubClientError) -> Data
}

/// M3 v6 §1 transport envelope `{"v":1,"id","method","params"}` → `{"v":1,"id","result"}` | `{…,"error":{code,message}}`,
/// plus the m10 v5 §0/§2 function envelope: `fn.*` rows send `params = {input, caller}` and get
/// `result = {v, fn, fnVersion, data, meta}`; M3 `ping`/`status`/`whoami` and the M6 agent-reads `snapshots.*` stay raw.
public enum RPCEnvelope {
    struct Request: Encodable { let v = 1; let id: Int; let method: String; let params: [String: JSONValue] }
    struct ReplyError: Decodable { let code: String; let message: String }
    struct Reply: Decodable { let v: Int; let id: Int?; let result: JSONValue?; let error: ReplyError? }

    /// The app claims nothing about itself (m10 §1: claims only narrow; identity and cwd are derived from the peer).
    /// `client: null` avoids an `identity-mismatch` audit note on every call.
    static let caller: JSONValue = .object(["surface": .string("app"), "client": .null, "sessionId": .null, "cwd": .null])

    public static func params(for method: HubMethod, _ input: [String: JSONValue]) -> [String: JSONValue] {
        method.route == .table ? ["input": .object(input), "caller": caller] : input
    }

    public static func encode(id: Int, method: HubMethod, params: [String: JSONValue]) -> Data {
        // Encoding strings and JSONValue cannot fail.
        var data = (try? JSONEncoder().encode(Request(id: id, method: method.rpcMethod, params: Self.params(for: method, params)))) ?? Data()
        data.append(0x0A)
        return data
    }

    /// Returns the function output (`data` for table rows, the raw `result` otherwise) as JSON, or throws.
    /// A reply (error or result) whose `id` is not the request's id is rejected.
    public static func decode(_ line: Data, expectedId: Int, method: HubMethod) throws(HubClientError) -> Data {
        try decodeWithCaller(line, expectedId: expectedId, method: method).data
    }

    /// As `decode`, plus the envelope's `meta.caller` for `fn.*` rows.
    public static func decodeWithCaller(_ line: Data, expectedId: Int, method: HubMethod)
        throws(HubClientError) -> (data: Data, caller: CallerMeta?)
    {
        guard let reply = try? JSONDecoder().decode(Reply.self, from: line), reply.v == 1 else { throw .badReply }
        if let e = reply.error {
            guard reply.id == nil || reply.id == expectedId else { throw .badReply }   // M3: id null only for unparseable requests
            throw .function(code: e.code, message: e.message)
        }
        guard reply.id == expectedId, let result = reply.result else { throw .badReply }
        var caller: CallerMeta? = nil
        if method.route == .table, case .object(let o) = result, case .object(let meta)? = o["meta"], let c = meta["caller"],
           let d = try? JSONEncoder().encode(c) {
            caller = try? JSONDecoder().decode(CallerMeta.self, from: d)
        }
        return (try output(of: result, method: method), caller)
    }

    static func output(of result: JSONValue, method: HubMethod) throws(HubClientError) -> Data {
        var value = result
        if method.route == .table {
            guard case .object(let o) = result, o["fn"] != nil, let data = o["data"] else { throw .badReply }
            value = data
        } else if method.route == .cliRead, case .object(let o) = result, o["fn"] != nil, let data = o["data"] {
            value = data
        }
        guard let data = try? JSONEncoder().encode(value) else { throw .badReply }
        return data
    }
}

/// Runs `aihub <args>` (read-only commands only) and returns its exit code and stdout.
public protocol CLIRunner: Sendable {
    func run(_ args: [String]) async throws(HubClientError) -> (exitCode: Int32, stdout: Data)
}

/// The real client: RPC over the daemon socket for `.m3Raw` / `.componentRead` / `.table`, the `aihub` CLI for
/// `.cliRead`, refusal for `.terminalHandoff`. It never sends a writes row: the app is an unproven caller (m10 v5 §1) and has no writes rows
/// in its method table.
public final class RoutingHubClient: HubClient {
    private let transport: RPCTransport
    private let cli: CLIRunner
    private let counter = Counter()
    private let callerBox = CallerBox()

    public init(transport: RPCTransport, cli: CLIRunner) { self.transport = transport; self.cli = cli }

    public func lastCaller() async -> CallerMeta? { callerBox.value }

    public func call(_ method: HubMethod, _ params: [String: JSONValue]) async throws(HubClientError) -> Data {
        switch method.route {
        case .terminalHandoff:
            throw .refusedByApp(method)
        case .m3Raw, .componentRead, .table:
            let id = counter.next()
            let reply = try await transport.roundTrip(RPCEnvelope.encode(id: id, method: method, params: params))
            let (data, caller) = try RPCEnvelope.decodeWithCaller(reply, expectedId: id, method: method)
            if let caller { callerBox.value = caller }
            return data
        case .cliRead:
            // Review Minor 2: `aihub daemon status` does not exist on main (R3 is open); show it as unavailable and run nothing.
            if method == .daemonStatus { throw .function(code: "unavailable", message: "unavailable: daemon status needs request R3") }
            guard let args = method.cliArguments else { throw .function(code: "invalid-input", message: "invalid-input") }
            let (code, out) = try await cli.run(args)
            return try Self.parseCLI(exitCode: code, stdout: out, method: method)
        }
    }

    /// m10 §3: exit 0 → JSON output; 69 → daemon down; other → `{"error":{code,message}}` on stdout.
    static func parseCLI(exitCode: Int32, stdout: Data, method: HubMethod) throws(HubClientError) -> Data {
        if exitCode == 69 { throw .daemonDown }
        if method == .releaseList { return try parseReleaseList(exitCode: exitCode, stdout: stdout) }
        guard let json = try? JSONDecoder().decode(JSONValue.self, from: stdout) else { throw .badReply }
        if exitCode != 0 && exitCode != 20 {
            if case .object(let o) = json, case .object(let e)? = o["error"], case .string(let code)? = e["code"] {
                var message = ""
                if case .string(let m)? = e["message"] { message = m }
                throw .function(code: code, message: message)
            }
            throw .badReply
        }
        return try RPCEnvelope.output(of: json, method: method)
    }

    /// `aihub release list` (security-cli.ts) prints one plain-text line per release and has no `--json`:
    /// `<id> <app>:<sessionId> → <app|user>[,…] active|revoked`. Nothing else is accepted: a line that does not match
    /// exactly, or any exit other than 0, is a bad reply (never a guess). Result: the JSON array `[ReleaseInfo]`.
    static func parseReleaseList(exitCode: Int32, stdout: Data) throws(HubClientError) -> Data {
        guard exitCode == 0, let text = String(data: stdout, encoding: .utf8) else { throw .badReply }
        var rows: [JSONValue] = []
        for raw in text.split(separator: "\n", omittingEmptySubsequences: true) {
            let line = String(raw)
            guard line.range(of: "^[0-9A-Za-z]{6,32} [a-z]+:[A-Za-z0-9][A-Za-z0-9._:-]{0,127} → [a-z]+(,[a-z]+)* (active|revoked)$",
                             options: .regularExpression) != nil else { throw .badReply }
            let parts = line.split(separator: " ").map(String.init)      // id, app:session, →, apps, state
            guard parts.count == 5, let colon = parts[1].firstIndex(of: ":") else { throw .badReply }
            rows.append(.object([
                "id": .string(parts[0]),
                "session": .object(["app": .string(String(parts[1][..<colon])), "sessionId": .string(String(parts[1][parts[1].index(after: colon)...]))]),
                "toApps": .array(parts[3].split(separator: ",").map { .string(String($0)) }),
                "revoked": .bool(parts[4] == "revoked"),
            ]))
        }
        guard let data = try? JSONEncoder().encode(JSONValue.array(rows)) else { throw .badReply }
        return data
    }

    private final class CallerBox: @unchecked Sendable {
        private var stored: CallerMeta?
        private let lock = NSLock()
        var value: CallerMeta? {
            get { lock.lock(); defer { lock.unlock() }; return stored }
            set { lock.lock(); stored = newValue; lock.unlock() }
        }
    }

    private final class Counter: @unchecked Sendable {
        private var value = 0
        private let lock = NSLock()
        func next() -> Int { lock.lock(); defer { lock.unlock() }; value += 1; return value }
    }
}

/// Where the app's doors are. Environment overrides (`AIHUB_HOME`, `AIHUB_CLI`) are honoured only in debug builds
/// (tests, lab); a release build always uses the fixed locations (review Minor 6).
public enum HubLocations {
    public static var overridesAllowed: Bool {
        #if DEBUG
        true
        #else
        false
        #endif
    }

    static func env(_ key: String, _ environment: [String: String]) -> String? {
        overridesAllowed ? environment[key] : nil
    }

    /// `$AIHUB_HOME/run/aihubd.sock`, default home `~/Library/Application Support/AIHub` (M3 §0).
    public static func socketPath(environment: [String: String] = ProcessInfo.processInfo.environment) -> String {
        let home = env("AIHUB_HOME", environment)
            ?? (NSHomeDirectory() as NSString).appendingPathComponent("Library/Application Support/AIHub")
        return (home as NSString).appendingPathComponent("run/aihubd.sock")
    }

    /// Installed `aihub` (M12 location, provisional R12).
    public static func cliPath(environment: [String: String] = ProcessInfo.processInfo.environment) -> String {
        env("AIHUB_CLI", environment)
            ?? (NSHomeDirectory() as NSString).appendingPathComponent("Library/Application Support/AIHub/bin/aihub")
    }

    /// The binary the app runs must be a regular file owned by the user, executable, and not writable by group or
    /// others (the same for its directory), so another account cannot swap it.
    public static func isTrustedExecutable(_ path: String) -> Bool {
        func ok(_ p: String, file: Bool) -> Bool {
            var st = stat()
            guard lstat(p, &st) == 0, st.st_uid == getuid(), st.st_mode & 0o022 == 0 else { return false }
            return file ? (st.st_mode & S_IFMT) == S_IFREG : (st.st_mode & S_IFMT) == S_IFDIR
        }
        return ok(path, file: true) && FileManager.default.isExecutableFile(atPath: path)
            && ok((path as NSString).deletingLastPathComponent, file: false)
    }
}

/// Runs the installed `aihub` binary for READ-ONLY commands (`HubMethod.route == .cliRead`) with a timeout. No shell,
/// no TTY on stdin (human-only commands would refuse anyway), stderr discarded. On timeout only the child is
/// terminated; the app stops waiting even if a grandchild keeps the pipe open. The app runs no CLI writes, so a
/// timeout or an app crash cannot cut a hub write part-way (review I5).
public struct ProcessCLIRunner: CLIRunner {
    public let executable: String
    public let timeoutSeconds: Double

    public init(executable: String, timeoutSeconds: Double = 30) {
        self.executable = executable
        self.timeoutSeconds = timeoutSeconds
    }

    public func run(_ args: [String]) async throws(HubClientError) -> (exitCode: Int32, stdout: Data) {
        guard HubLocations.isTrustedExecutable(executable) else { throw .cliMissing }
        let exe = executable, timeout = timeoutSeconds
        let result: Result<(Int32, Data), HubClientError> = await withCheckedContinuation { cont in
            DispatchQueue.global(qos: .userInitiated).async {
                cont.resume(returning: Self.runBlocking(exe: exe, args: args, timeout: timeout))
            }
        }
        return try result.get()
    }

    static func runBlocking(exe: String, args: [String], timeout: Double) -> Result<(Int32, Data), HubClientError> {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: exe)
        p.arguments = args
        let out = Pipe()
        p.standardOutput = out
        p.standardError = FileHandle.nullDevice
        p.standardInput = FileHandle.nullDevice
        let buffer = Buffer()
        out.fileHandleForReading.readabilityHandler = { h in buffer.append(h.availableData) }
        let exited = DispatchSemaphore(value: 0)
        p.terminationHandler = { _ in exited.signal() }
        do { try p.run() } catch { return .failure(.cliMissing) }
        if exited.wait(timeout: .now() + timeout) == .timedOut {
            p.terminate()
            _ = exited.wait(timeout: .now() + 2)
            out.fileHandleForReading.readabilityHandler = nil
            return .failure(.timeout)
        }
        // Drain what the child wrote, without waiting for EOF (a grandchild may hold the pipe open).
        Thread.sleep(forTimeInterval: 0.05)
        out.fileHandleForReading.readabilityHandler = nil
        if p.terminationReason == .uncaughtSignal { return .failure(.badReply) }
        return .success((p.terminationStatus, buffer.data))
    }

    private final class Buffer: @unchecked Sendable {
        private var bytes = Data()
        private let lock = NSLock()
        func append(_ d: Data) { lock.lock(); bytes.append(d); lock.unlock() }
        var data: Data { lock.lock(); defer { lock.unlock() }; return bytes }
    }
}

/// Unix-socket transport: one connection per request, closed after the reply; the app holds no long-lived state in
/// the daemon, so quitting or crashing the app leaves the daemon unchanged. Never reads hub files.
public struct UnixSocketTransport: RPCTransport {
    public let socketPath: String
    public let timeoutSeconds: Int

    public init(socketPath: String, timeoutSeconds: Int = 5) {
        self.socketPath = socketPath
        self.timeoutSeconds = timeoutSeconds
    }

    public func roundTrip(_ line: Data) async throws(HubClientError) -> Data {
        let path = socketPath, timeout = timeoutSeconds
        let result: Result<Data, HubClientError> = await withCheckedContinuation { cont in
            DispatchQueue.global(qos: .userInitiated).async {
                cont.resume(returning: Self.blockingRoundTrip(path: path, line: line, timeout: timeout))
            }
        }
        return try result.get()
    }

    static func blockingRoundTrip(path: String, line: Data, timeout: Int) -> Result<Data, HubClientError> {
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { return .failure(.daemonDown) }
        defer { close(fd) }
        var tv = timeval(tv_sec: timeout, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
        var one: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))

        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let pathBytes = Array(path.utf8)
        guard pathBytes.count < MemoryLayout.size(ofValue: addr.sun_path) else { return .failure(.daemonDown) }
        withUnsafeMutableBytes(of: &addr.sun_path) { raw in
            raw.copyBytes(from: pathBytes)
            raw[pathBytes.count] = 0
        }
        let connected = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard connected == 0 else { return .failure(.daemonDown) }

        // Send the whole line; a short send is retried, a send timeout is `timeout`.
        var offset = 0
        while offset < line.count {
            let n = line.withUnsafeBytes { send(fd, $0.baseAddress! + offset, line.count - offset, 0) }
            if n > 0 { offset += n; continue }
            if n < 0 && errno == EINTR { continue }
            return .failure(n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK) ? .timeout : .daemonDown)
        }

        var reply = Data()
        var buffer = [UInt8](repeating: 0, count: 64 * 1024)
        while true {
            let n = recv(fd, &buffer, buffer.count, 0)
            if n > 0 {
                reply.append(contentsOf: buffer[0..<n])
                if let nl = reply.firstIndex(of: 0x0A) { return .success(reply[reply.startIndex..<nl]) }
                if reply.count > 16 * 1024 * 1024 { return .failure(.badReply) }
            } else if n == 0 {
                return .failure(.daemonDown)   // closed before a full reply line
            } else if errno == EINTR {
                continue
            } else {
                return .failure(errno == EAGAIN || errno == EWOULDBLOCK ? .timeout : .daemonDown)
            }
        }
    }
}
