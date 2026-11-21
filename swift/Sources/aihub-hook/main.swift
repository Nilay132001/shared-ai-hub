// aihub-hook — the compiled fast-path hook (M2). Usage (the only accepted argv, Task 2.12):
//   aihub-hook --app <claude|codex|cursor> --event <EventName>     (payload JSON on stdin)
// Exit 0 = allow (stdout may carry context JSON), exit 2 = deny (reason on stderr).
import AIHubHookCore
import Darwin

signal(SIGPIPE, SIG_IGN)     // the app may close our stdout early
signal(SIGXFSZ, SIG_IGN)     // a file-size limit turns into EFBIG on write instead of killing the hook

func readStdin(limit: Int) -> [UInt8] {
    var out: [UInt8] = []
    var buf = [UInt8](repeating: 0, count: 1 << 16)
    while out.count <= limit {
        let n = buf.withUnsafeMutableBytes { read(0, $0.baseAddress, $0.count) }
        if n < 0 { if errno == EINTR { continue }; break }
        if n == 0 { break }
        out.append(contentsOf: buf[0..<n])
    }
    // An oversized payload is cut to `limit` bytes: it no longer parses as JSON, so HookRunner's raw-text risky-marker
    // scan runs on those bytes (fail closed if they look risky, else allow with a note).
    return out.count > limit ? Array(out.prefix(limit)) : out
}

func writeAll(_ fd: Int32, _ bytes: [UInt8]) {
    var off = 0
    while off < bytes.count {
        let n = bytes.withUnsafeBytes { write(fd, $0.baseAddress! + off, $0.count - off) }
        if n <= 0 { if n < 0 && errno == EINTR { continue }; return }
        off += n
    }
}

var env: [String: String] = [:]
var e = environ
while let p = e.pointee {
    let kv = String(cString: p)
    if let i = kv.firstIndex(of: "=") { env[String(kv[..<i])] = String(kv[kv.index(after: i)...]) }
    e += 1
}

let outcome = HookRunner(env: env).run(argv: Array(CommandLine.arguments.dropFirst()), stdin: readStdin(limit: 16 << 20))
writeAll(1, outcome.stdout)
writeAll(2, Array(outcome.stderr.utf8))
exit(outcome.exitCode)
