// aihub-hook-bench — Task 2.11: every fast-path operation measured separately (spec §4.1), plus the whole hook end to end
// per event type, at 1 / 10 / 50 concurrent, cold and warm. Writes <out>/ops.json and <out>/ops.md.
//   swift build -c release && .build/release/aihub-hook-bench --out ../bench [--n 1000] [--quick]
// Exit 1 if any end-to-end event type misses 50 ms p99 warm at concurrency 1. Every other cell over 50 ms is listed by
// name with its numbers and its fallback; nothing is averaged away. Disk-pressure cells need Nilay's approved disk image
// and the risky-command snapshot row needs M6: both are reported as "not run".
// Works only inside a temp directory it creates (temp HOME and AIHUB_HOME); never touches the real hub home.
import AIHubHookCore
import Darwin
import Foundation

struct Row: Codable {
    var cell: String
    var mode: String           // warm | cold
    var concurrency: Int
    var n: Int
    var p50: Double, p95: Double, p99: Double, max: Double
    var status: String         // ok | over-50ms | not-run
    var fallback: String?
    var note: String?
}

final class Samples: @unchecked Sendable {
    private var v: [Double] = []
    private let lock = NSLock()
    func add(_ x: Double) { lock.lock(); v.append(x); lock.unlock() }
    var all: [Double] { lock.lock(); defer { lock.unlock() }; return v }
}

func ms(_ t0: UInt64) -> Double { Double(DispatchTime.now().uptimeNanoseconds - t0) / 1e6 }

func pct(_ xs: [Double], _ p: Double) -> Double {
    let s = xs.sorted()
    guard !s.isEmpty else { return 0 }
    let i = Swift.min(s.count - 1, Swift.max(0, Int((p / 100 * Double(s.count)).rounded(.up)) - 1))
    return (s[i] * 1000).rounded() / 1000
}

func row(_ cell: String, _ mode: String, _ c: Int, _ xs: [Double], fallback: String?, note: String? = nil) -> Row {
    let p99 = pct(xs, 99)
    return Row(cell: cell, mode: mode, concurrency: c, n: xs.count, p50: pct(xs, 50), p95: pct(xs, 95), p99: p99,
               max: pct(xs, 100), status: p99 > 50 ? "over-50ms" : "ok", fallback: p99 > 50 ? fallback : nil, note: note)
}

/// Runs `op` n times in total, spread over `c` concurrent threads; one sample per call.
func measure(_ n: Int, _ c: Int, _ op: @escaping @Sendable () -> Void) -> [Double] {
    let s = Samples()
    let per = Swift.max(1, n / c)
    DispatchQueue.concurrentPerform(iterations: c) { _ in
        for _ in 0..<per { let t0 = DispatchTime.now().uptimeNanoseconds; op(); s.add(ms(t0)) }
    }
    return s.all
}

// MARK: arguments

var outDir = "bench", n = 1000, quick = false
var hookPath = (CommandLine.arguments[0] as NSString).deletingLastPathComponent + "/aihub-hook"
var argv = CommandLine.arguments.dropFirst()
while let a = argv.popFirst() {
    switch a {
    case "--out": outDir = argv.popFirst() ?? outDir
    case "--n": n = Int(argv.popFirst() ?? "") ?? n
    case "--quick": quick = true
    case "--hook": hookPath = argv.popFirst() ?? hookPath
    default: fputs("unknown argument \(a)\n", stderr); exit(2)
    }
}
guard FS.exists(hookPath) else { fputs("aihub-hook not found at \(hookPath); build it first\n", stderr); exit(2) }

func runBench(outDir: String, n: Int, quick: Bool, hookPath: String) throws -> Int32 {
    // MARK: fixture tree

    let root: String = {
        var t = Array("\(FS.realpath(NSTemporaryDirectory()) ?? "/private/tmp")/aihub-bench-XXXXXX".utf8CString)
        return String(cString: mkdtemp(&t)!)
    }()
    let home = root + "/home", hubHome = root + "/hub", repo = home + "/dev/repo"
    let hub = HubPaths(home: hubHome)
    try FS.mkdirs(repo + "/.git"); try FS.mkdirs(repo + "/src"); try FS.mkdirs(hub.config)
    try FS.atomicWrite(repo + "/.git/HEAD", Array("ref: refs/heads/feature/x\n".utf8))
    try FS.atomicWrite(repo + "/src/app.ts", Array("export const x = 1\n".utf8))

    func writeFileOfSize(_ path: String, _ size: Int) {
        let fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0o600)
        var block = [UInt8](repeating: 0x41, count: Swift.min(size, 1 << 20))
        var left = size, i = 0
        while left > 0 {
            block[0] = UInt8(i & 0xFF); i += 1
            let k = Swift.min(left, block.count)
            _ = block.withUnsafeBytes { write(fd, $0.baseAddress!, k) }
            left -= k
        }
        close(fd)
    }

    /// Large inputs (1 MB … 1 GB) live at fixed paths under $TMPDIR and are reused across runs, so repeated benchmarks do not
    /// leave a new 1.15 GB each time (plan review I5). Clones of them share their blocks (APFS copy-on-write).
    func fixture(_ size: Int) -> String {
        let path = (FS.realpath(NSTemporaryDirectory()) ?? "/private/tmp") + "/aihub-bench-fixture-\(size).bin"
        if FS.fileSize(path) != size { writeFileOfSize(path, size) }
        return path
    }

    let goldenPolicy: [UInt8] = {
        let editGate = false
        let p = Policy.builtInDefault
        func arr(_ xs: [String]) -> JSONValue { .array(xs.map { .string($0) }) }
        return JSONWriter.write(.object([
            ("version", .int(1)), ("editGate", .bool(editGate)), ("staleCheck", .bool(true)), ("riskyAction", .string("deny")),
            ("denyClasses", arr(p.denyClasses.map(\.rawValue).sorted())), ("riskyClasses", arr(p.riskyClasses.map(\.rawValue).sorted())),
            ("protectedBranches", arr(p.protectedBranches)), ("productionTools", arr(p.productionTools)),
            ("restrictedPaths", arr(p.restrictedPaths)), ("secretPatterns", arr(p.secretPatterns)),
            ("leaseIdleMs", .int(p.leaseIdleMs)), ("staleMaxBytes", .int(p.staleMaxBytes)), ("packetMaxBytes", .int(p.packetMaxBytes)),
            ("projects", .array([.object([("root", .string(repo)), ("access", .string("internal")),
                                          ("providers", arr(["claude", "codex"]))])])),
        ]))
    }()
    try FS.atomicWrite(hub.policyCompiled, goldenPolicy)
    let policy = Policy.load(path: hub.policyCompiled).policy
    let ctx = GuardContext(cwd: repo, home: home, hubHome: hubHome, policy: policy, currentBranch: { _ in "feature/x" })
    let wid = IDs.worktreeId(canonicalPath: repo)
    let key = IDs.sessionKey(app: .claude, sessionId: "bench-session")!
    let now = IDs.nowMs()
    try FS.mkdirs(hub.leases)
    try FS.atomicWrite(hub.leaseFile(worktreeId: wid)!, LeaseRecord(worktree: repo, worktreeId: wid, app: .codex, sessionId: "other",
                                                                   acquiredAt: now, heartbeatAt: now, expiresAt: now + 3_600_000).json)
    try FS.mkdirs(hub.verified)
    try FS.atomicWrite(hub.verifiedFile(sessionKey: key)!, VerifiedRecord(app: .claude, sessionId: "bench-session", worktreeId: wid,
                                                                          leaseAcquiredAt: now, at: now, via: "takeover_task").json)

    var rows: [Row] = []
    let concurrencies = [1, 10, 50]
    let fallbackSkip = "skip and log (flag in the spool event)"

    // MARK: operation cells

    let fourKB = "git status && " + String(repeating: "echo aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa && ", count: 80) + "git push origin feature/x"
    let guardCells: [(String, String)] = [
        ("guard decide: simple", "git status"),
        ("guard decide: sh -c nested", "bash -lc \"sh -c 'git push origin main'\""),
        ("guard decide: 4 KB command", fourKB),
        // distinct words defeat the per-analysis word cache: one realpath(3) per word (the honest worst case)
        ("guard decide: 4 KB of distinct words", "echo " + (0..<500).map { "w\($0)x" }.joined(separator: " ") + "; git push origin feature/x"),
        ("restricted-path deny: simple", "cat .env"),
        ("restricted-path deny: nested shell reader", "bash -c \"head ~/.claude/projects/x/y.jsonl\""),
    ]
    for (cell, cmd) in guardCells {
        for c in concurrencies {
            rows.append(row(cell, "warm", c, measure(n, c) { _ = Guard.decide(Guard.analyze(command: cmd, ctx: ctx), policy: policy) },
                            fallback: "deny (fail closed for deny/risky classes) and log"))
        }
    }

    for c in concurrencies {
        rows.append(row("policy load", "warm", c, measure(n, c) { _ = Policy.load(path: hub.policyCompiled) }, fallback: "built-in default policy"))
    }
    rows.append(row("policy load", "cold", 1, measure(n, 1) {
        try? FS.atomicWrite(hub.policyCompiled, goldenPolicy)          // rewrite = "first load after a policy change"
        _ = Policy.load(path: hub.policyCompiled)
    }, fallback: "built-in default policy", note: "cold = right after a rewrite; the OS file cache is not purged (needs sudo purge)"))

    for c in concurrencies {
        rows.append(row("lease read", "warm", c, measure(n, c) {
            _ = Lease.check(paths: hub, worktreeId: wid, app: .claude, sessionId: "bench-session", nowMs: now, idleMs: 900_000)
        }, fallback: fallbackSkip))
        rows.append(row("edit-gate check", "warm", c, measure(n, c) {
            // as the hook does it: read the lease (the epoch the verification is scoped to), then check the record
            let l = (try? FS.read(hub.leaseFile(worktreeId: wid)!, limit: 64 << 10)).flatMap(Lease.parse)
            _ = EditGate.check(verifiedFile: hub.verifiedFile(sessionKey: key), app: .claude, sessionId: "bench-session",
                               worktreeId: wid, lease: l, enabled: true)
        }, fallback: fallbackSkip))
    }

    let seenFile = hub.seenFile(sessionKey: key)!
    let hashSizes: [(String, Int)] = quick ? [("1 KB", 1 << 10), ("1 MB", 1 << 20), ("5 MB", 5 << 20)]
                                           : [("1 KB", 1 << 10), ("1 MB", 1 << 20), ("5 MB", 5 << 20), ("50 MB", 50 << 20)]
    for (label, size) in hashSizes {
        let f = size >= 1 << 20 ? fixture(size) : repo + "/src/hash-\(size).bin"
        if size < 1 << 20 { writeFileOfSize(f, size) }
        try Stale.record(seenFile: seenFile, files: [f], cwd: "/", nowMs: now, maxBytes: policy.staleMaxBytes)
        for c in concurrencies {
            let r = row("stale-view hash \(label)", "warm", c, measure(Swift.min(n, size >= 5 << 20 ? 200 : n), c) {
                _ = try? Stale.check(seenFile: seenFile, files: [f], cwd: "/", maxBytes: policy.staleMaxBytes)
            }, fallback: "deny with re-read guidance (decision 3)",
               note: size > policy.staleMaxBytes ? "above 5 MB: size + mtime evidence only, never hashed" : nil)
            rows.append(r)
        }
    }

    let cloneSizes: [(String, Int)] = quick ? [("1 KB", 1 << 10)] : [("1 KB", 1 << 10), ("100 MB", 100 << 20), ("1 GB", 1 << 30)]
    for (label, size) in cloneSizes {
        let f = size >= 1 << 20 ? fixture(size) : repo + "/src/clone-\(size).bin"
        if size < 1 << 20 { writeFileOfSize(f, size) }
        for c in concurrencies {
            rows.append(row("APFS clone \(label)", "warm", c, measure(Swift.min(n, 300), c) {
                let dir = hub.cloneDir(sessionKey: key, ulid: IDs.ulid(nowMs: IDs.nowMs()))!
                _ = try? Clone.before(files: [f], cwd: "/", dir: dir, secretPatterns: [])
            }, fallback: fallbackSkip))
        }
    }

    // plan review M13: the cost of a full seen file (2 000 entries) — load (every edit) and record (every read)
    let fullSeen = hub.seenFile(sessionKey: IDs.sessionKey(app: .codex, sessionId: "bench-full")!)!
    var many: [String: SeenEntry] = [:]
    for k in 0..<Stale.maxEntries { many["/bench/full/file-\(k).ts"] = SeenEntry(sha256: String(repeating: "a", count: 64), size: k, mtimeNs: k, at: k) }
    try Stale.save(fullSeen, many)
    // amendment 2026-11-13 (M10): the agent process lookup done once per hook call (one proc_pidinfo per ancestor hop)
    for c in concurrencies {
        rows.append(row("agent identity (proc_pidinfo walk)", "warm", c, measure(n, c) { _ = AgentIdentity.agent(startingAt: getpid()) },
                        fallback: "record agent: null"))
    }
    rows.append(row("seen file load (2 000 entries)", "warm", 1, measure(Swift.min(n, 300), 1) { _ = Stale.load(fullSeen) },
                    fallback: "deny with re-read guidance (decision 3)"))
    rows.append(row("seen file record (2 000 entries)", "warm", 1, measure(Swift.min(n, 300), 1) {
        try? Stale.record(seenFile: fullSeen, files: [repo + "/src/app.ts"], cwd: "/", nowMs: now, maxBytes: policy.staleMaxBytes)
    }, fallback: "skip recording, note (the next edit asks for a re-read)"))

    // security review I11: a 100 KB command is refused by the word cap before any per-word realpath(3)
    let longCommand = "git push --force origin main; echo " + Array(repeating: "x", count: 50_000).joined(separator: " ")
    rows.append(row("guard decide: 100 KB command (word cap)", "warm", 1, measure(Swift.min(n, 200), 1) {
        _ = Guard.decide(Guard.analyze(command: longCommand, ctx: ctx), policy: policy)
    }, fallback: "deny guard-limit"))

    let line = HubEventRecord(id: String(repeating: "a", count: 64), at: now, app: .claude, sessionId: "bench-session", transcriptPath: nil,
                              event: "PreToolUse", worktree: wid, cwd: repo, tool: "Bash", shape: ["tool_name:string"], decision: "allow",
                              reason: nil, paths: [], clone: nil, flags: [], pid: 1, durMs: 1).line
    for c in concurrencies {
        rows.append(row("spool append", "warm", c, measure(n, c) { _ = Spool.append(line, file: hub.spoolFile) }, fallback: fallbackSkip))
    }

    // Packet files: 1 KB, just under the 64 KB file cap, and 1 MB (rejected by the cap: measures the reject path).
    for (label, size) in [("1 KB", 1 << 10), ("64 KB", (64 << 10) - 512), ("1 MB (over cap, rejected)", 1 << 20)] {
        let pfile = hub.packetFile(worktreeId: wid)!
        try FS.mkdirs(hub.packets)
        try FS.atomicWrite(pfile, PacketRecord(worktree: repo, worktreeId: wid, verifiedAt: now, commit: "abc",
                                               summary: String(repeating: "s", count: size)).json)
        let project = policy.project(forRoot: repo)
        for c in concurrencies {
            rows.append(row("packet emit \(label)", "warm", c, measure(Swift.min(n, 300), c) {
                if case .ok(let r) = Packet.read(file: pfile, worktreeId: wid) {
                    _ = Packet.output(event: "SessionStart", text: Packet.render(r, project: project, app: .claude, maxBytes: policy.packetMaxBytes))
                }
            }, fallback: "emit nothing and note it; the agent calls takeover_task"))
        }
    }

    // MARK: end to end (spawned binary)

    func payload(_ d: [String: Any]) -> [UInt8] { Array(try! JSONSerialization.data(withJSONObject: d)) }
    let base: [String: Any] = ["session_id": "bench-session", "cwd": repo, "transcript_path": root + "/t.jsonl"]
    func with(_ extra: [String: Any]) -> [UInt8] { payload(base.merging(extra) { $1 }) }
    let e2e: [(String, String, String, [UInt8])] = [
        ("claude", "SessionStart", "claude SessionStart", with(["hook_event_name": "SessionStart", "source": "startup"])),
        ("claude", "UserPromptSubmit", "claude UserPromptSubmit", with(["hook_event_name": "UserPromptSubmit", "prompt": "hi"])),
        ("claude", "PreToolUse", "claude PreToolUse Bash", with(["hook_event_name": "PreToolUse", "tool_name": "Bash", "tool_input": ["command": "git status"], "tool_use_id": "t"])),
        ("claude", "PreToolUse", "claude PreToolUse Edit", with(["hook_event_name": "PreToolUse", "tool_name": "Edit", "tool_input": ["file_path": repo + "/src/app.ts", "old_string": "1", "new_string": "2"], "tool_use_id": "t"])),
        ("claude", "PreToolUse", "claude PreToolUse Edit of a 5 MB file (hash + clone)", with(["hook_event_name": "PreToolUse", "tool_name": "Edit", "tool_input": ["file_path": repo + "/src/five-mb.bin", "old_string": "A", "new_string": "B"], "tool_use_id": "t"])),
        ("claude", "PostToolUse", "claude PostToolUse Read", with(["hook_event_name": "PostToolUse", "tool_name": "Read", "tool_input": ["file_path": repo + "/src/app.ts"], "tool_use_id": "t"])),
        ("claude", "Stop", "claude Stop", with(["hook_event_name": "Stop"])),
        ("claude", "SessionEnd", "claude SessionEnd", with(["hook_event_name": "SessionEnd", "reason": "exit"])),
        ("codex", "SessionStart", "codex SessionStart", with(["hook_event_name": "SessionStart"])),
        ("codex", "PreToolUse", "codex PreToolUse Bash", with(["hook_event_name": "PreToolUse", "tool_name": "Bash", "tool_input": ["command": "git push origin main"], "tool_use_id": "t"])),
        ("codex", "PostToolUse", "codex PostToolUse Bash", with(["hook_event_name": "PostToolUse", "tool_name": "Bash", "tool_input": ["command": "cat src/app.ts"], "tool_use_id": "t"])),
        ("codex", "PreModelRequest", "codex PreModelRequest", with(["hook_event_name": "PreModelRequest", "turn_id": "x"])),
        ("codex", "PostModelRequest", "codex PostModelRequest", with(["hook_event_name": "PostModelRequest", "turn_id": "x"])),
    ]
    // The bench session holds the lease itself (the realistic allow path; plan review M11: not an invalid lease) and has a
    // recorded view of src/app.ts and of a 5 MB file, so edits are measured on the allow path (stale check passes, the clone
    // is taken). The PostToolUse Read cell re-records the same view each time, so it stays fresh.
    try FS.atomicWrite(hub.leaseFile(worktreeId: wid)!, LeaseRecord(worktree: repo, worktreeId: wid, app: .claude, sessionId: "bench-session",
                                                                   acquiredAt: now, heartbeatAt: now, expiresAt: now + 86_400_000).json)
    let fiveMB = repo + "/src/five-mb.bin"
    writeFileOfSize(fiveMB, 5 << 20)
    try Stale.record(seenFile: seenFile, files: [repo + "/src/app.ts", fiveMB], cwd: "/", nowMs: now, maxBytes: policy.staleMaxBytes)
    let env = ["HOME": home, "AIHUB_HOME": hubHome, "PATH": "/usr/bin:/bin"]

    func spawnHook(_ app: String, _ event: String, _ input: String) -> pid_t {
        var fa: posix_spawn_file_actions_t? = nil
        posix_spawn_file_actions_init(&fa)
        posix_spawn_file_actions_addopen(&fa, 0, input, O_RDONLY, 0)
        posix_spawn_file_actions_addopen(&fa, 1, "/dev/null", O_WRONLY, 0)
        posix_spawn_file_actions_addopen(&fa, 2, "/dev/null", O_WRONLY, 0)
        defer { posix_spawn_file_actions_destroy(&fa) }
        var cargs = [hookPath, "--app", app, "--event", event].map { strdup($0) } + [nil]
        var cenv = env.map { strdup("\($0.key)=\($0.value)") } + [nil]
        defer { cargs.forEach { free($0) }; cenv.forEach { free($0) } }
        var pid: pid_t = 0
        precondition(posix_spawn(&pid, hookPath, &fa, nil, &cargs, &cenv) == 0)
        return pid
    }

    func e2eSamples(_ app: String, _ event: String, _ input: String, total: Int, c: Int) -> [Double] {
        var out: [Double] = []
        while out.count < total {
            var start: [pid_t: UInt64] = [:]
            for _ in 0..<c { let t0 = DispatchTime.now().uptimeNanoseconds; start[spawnHook(app, event, input)] = t0 }
            for _ in 0..<c {
                var st: Int32 = 0
                let pid = waitpid(-1, &st, 0)
                if let t0 = start[pid] { out.append(ms(t0)) }
            }
        }
        return Array(out.prefix(total))
    }

    var e2eGateFailures: [String] = []
    for (k, (app, event, cell, bytes)) in e2e.enumerated() {
        let input = root + "/payload-\(k).json"
        try FS.atomicWrite(input, bytes)
        let first = e2eSamples(app, event, input, total: 1, c: 1)
        rows.append(row("end-to-end \(cell)", "cold", 1, first, fallback: "the hook is the fallback: fail open except fail-closed classes",
                        note: k == 0 ? "first call after build (n = 1); later rows are warm" : "first call of this event type (n = 1)"))
        for c in concurrencies {
            let r = row("end-to-end \(cell)", "warm", c, e2eSamples(app, event, input, total: n, c: c),
                        fallback: "investigate: the whole hook must meet 50 ms p99 warm at concurrency 1")
            if c == 1 && r.p99 > 50 { e2eGateFailures.append(cell) }
            rows.append(r)
        }
    }

    // MARK: not run

    for cell in ["disk pressure 95 % full (all operations)", "disk pressure 100 % full (all operations)"] {
        rows.append(Row(cell: cell, mode: "warm", concurrency: 1, n: 0, p50: 0, p95: 0, p99: 0, max: 0, status: "not-run", fallback: nil,
                        note: "needs a dedicated small disk image created only with Nilay's approval"))
    }
    rows.append(Row(cell: "risky-command synchronous snapshot (target 1.5 s p99)", mode: "warm", concurrency: 1, n: 0, p50: 0, p95: 0,
                    p99: 0, max: 0, status: "not-run", fallback: nil, note: "needs the M6 snapshot engine (Task 6.2); M2 denies risky commands"))
    if quick {
        rows.append(Row(cell: "stale-view hash 50 MB, APFS clone 100 MB and 1 GB", mode: "warm", concurrency: 1, n: 0, p50: 0, p95: 0,
                        p99: 0, max: 0, status: "not-run", fallback: nil, note: "--quick run"))
    }

    // MARK: report

    try FS.mkdirs(outDir)
    let enc = JSONEncoder()
    enc.outputFormatting = [.prettyPrinted, .sortedKeys]
    try enc.encode(["n": n, "quick": quick ? 1 : 0] as [String: Int]).write(to: URL(fileURLWithPath: outDir + "/ops-meta.json"))
    try enc.encode(rows).write(to: URL(fileURLWithPath: outDir + "/ops.json"))
    var md = "# Fast-path operation benchmark\n\nn = \(n) per cell unless stated; times in ms; nearest-rank percentiles.\n\n"
    md += "| Cell | Mode | Conc. | n | p50 | p95 | p99 | max | Status | Fallback / note |\n|---|---|---|---|---|---|---|---|---|---|\n"
    for r in rows {
        md += "| \(r.cell) | \(r.mode) | \(r.concurrency) | \(r.n) | \(r.p50) | \(r.p95) | \(r.p99) | \(r.max) | \(r.status) | "
            + "\([r.fallback, r.note].compactMap { $0 }.joined(separator: "; ")) |\n"
    }
    let over = rows.filter { $0.status == "over-50ms" }
    md += "\n## Cells over 50 ms p99 (\(over.count))\n\n" + (over.isEmpty ? "None.\n" : over.map { "- \($0.cell), \($0.mode), concurrency \($0.concurrency): p99 \($0.p99) ms — fallback: \($0.fallback ?? "-")" }.joined(separator: "\n") + "\n")
    md += "\n## Not run\n\n" + rows.filter { $0.status == "not-run" }.map { "- \($0.cell): \($0.note ?? "")" }.joined(separator: "\n") + "\n"
    try md.write(toFile: outDir + "/ops.md", atomically: true, encoding: .utf8)
    print("rows=\(rows.count) over50ms=\(over.count) e2eGateFailures=\(e2eGateFailures.count) tmp=\(root)")
    return e2eGateFailures.isEmpty ? 0 : 1
}

exit(try runBench(outDir: outDir, n: n, quick: quick, hookPath: hookPath))
