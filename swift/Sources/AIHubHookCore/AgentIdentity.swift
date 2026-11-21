// AgentIdentity.swift — Task 2.14 (amendment 2026-11-13, requested by M10, contract draft v7): which agent process a hook
// call belongs to, so the hub can bind a session to a real process (`agentPid` / `agentStartMs` on every spool line).
//
// The agent process is the hook's nearest ancestor that is not a shell: the apps may start a hook through `sh -c`, so
// shells (`sh`, `bash`, `zsh`, `dash`, `ksh`, `fish`, `tcsh`, `csh`, also login forms like `-zsh`) are skipped, at most
// `maxHops` of them. Its start time comes from the kernel (`proc_pidinfo` PROC_PIDTBSDINFO, `pbi_start_tvsec` and
// `pbi_start_tvusec`) as `startMs = tvsec * 1000 + tvusec / 1000` (integer division) — the same formula M10 must use for
// a socket peer, so the two match exactly. Unknown (nil) when an ancestor cannot be read, the chain reaches launchd
// (pid 1), or there are more than `maxHops` shells.
//
// Only process metadata is read and recorded: the pid and the start time. No command line, executable path, environment
// or output is read or stored (decision 5). One proc_pidinfo call per hop (≈ microseconds; bench cell "agent identity").
import Darwin

public enum AgentIdentity {
    public struct ProcInfo: Equatable, Sendable {
        public let pid: Int32
        public let ppid: Int32
        public let comm: String          // used only to recognise shells; never stored
        public let startMs: Int
        public init(pid: Int32, ppid: Int32, comm: String, startMs: Int) {
            self.pid = pid; self.ppid = ppid; self.comm = comm; self.startMs = startMs
        }
    }

    public static let shells: Set<String> = ["sh", "bash", "zsh", "dash", "ksh", "fish", "tcsh", "csh"]
    public static let maxHops = 8

    /// One process from the kernel, or nil if it cannot be read (gone, other user, sandbox).
    public static func info(_ pid: Int32) -> ProcInfo? {
        guard pid > 0 else { return nil }
        var bsd = proc_bsdinfo()
        let size = Int32(MemoryLayout<proc_bsdinfo>.size)
        guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &bsd, size) == size else { return nil }
        let comm = withUnsafeBytes(of: bsd.pbi_comm) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
        let startMs = Int(bsd.pbi_start_tvsec) * 1000 + Int(bsd.pbi_start_tvusec) / 1000
        return ProcInfo(pid: pid, ppid: Int32(bsd.pbi_ppid), comm: comm, startMs: startMs)
    }

    static func isShell(_ comm: String) -> Bool {
        var c = comm.lowercased()
        if c.hasPrefix("-") { c.removeFirst() }
        return shells.contains(c)
    }

    /// The nearest non-shell process at or above `pid` (default: the hook's parent).
    public static func agent(startingAt pid: Int32 = getppid(), lookup: (Int32) -> ProcInfo? = info) -> AgentProcess? {
        var current = pid
        for _ in 0...maxHops {
            guard current > 1, let p = lookup(current) else { return nil }
            if !isShell(p.comm) { return AgentProcess(pid: Int(p.pid), startMs: p.startMs) }
            current = p.ppid
        }
        return nil
    }
}
