// Ancestry.swift — the helper checks WHO started it, from kernel data, before it reads or shows anything (review R3-C1).
// With Touch ID enabled for sudo, an agent can start `sudo … aihub-approvals` in a PTY it controls; sudo's fingerprint
// dialog does not say what it approves. So the helper itself requires: [/usr/bin/sudo] → at most one launcher (the
// `aihub` CLI process) → only allow-listed system shells → an allow-listed terminal emulator that is root-owned in a
// root-owned chain. `expect`, `script`, `tmux`, an agent app, launchd reached first, or an unreadable link → refused.
// Paths come from `proc_pidpath` (the real executable), parents from `proc_pidinfo(PROC_PIDTBSDINFO)`.
import Darwin
import Foundation

public let shellPaths: Set<String> = ["/bin/zsh", "/bin/bash", "/bin/sh", "/bin/dash", "/bin/ksh", "/bin/tcsh", "/bin/csh", "/usr/bin/login"]
public let launcherNames: Set<String> = ["node", "aihub"]
public let terminalPaths: Set<String> = [
    "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal", "/Applications/iTerm.app/Contents/MacOS/iTerm2",
    "/Applications/Ghostty.app/Contents/MacOS/ghostty", "/Applications/WezTerm.app/Contents/MacOS/wezterm-gui",
    "/Applications/kitty.app/Contents/MacOS/kitty", "/Applications/Alacritty.app/Contents/MacOS/alacritty",
]

/// The script a `node` launcher must be running: the aihub CLI entry (implementation review I1).
public let cliEntrySuffix = "/packages/cli/src/main.ts"

/// True when `argv` is `node [--flag …] <…/packages/cli/src/main.ts> …`. The first non-flag argument is the script, so an
/// agent's own node (`node …/claude-code/cli.js`, `node --no-warnings …/index.js main.ts`) never qualifies.
public func isCliLauncherArgv(_ argv: [String]?) -> Bool {
    guard let argv, argv.count >= 2 else { return false }
    guard let script = argv.dropFirst().first(where: { !$0.hasPrefix("-") }) else { return false }
    return script.hasSuffix(cliEntrySuffix)
}

/// `chain` = canonical executable paths from the helper's parent upwards; `argv(i)` = the argv of `chain[i]` (nil when the
/// kernel will not say). Returns nil when allowed, else the reason.
public func ancestryRefusal(_ chain: [String], argv: (Int) -> [String]?, rootOwned: (String) -> Bool) -> String? {
    var i = 0
    if i < chain.count, chain[i] == "/usr/bin/sudo" { i += 1 }
    // at most one launcher directly above sudo: the aihub CLI (`node`, or a future compiled `aihub`). Its executable lives
    // in a user-writable prefix, so the NAME proves nothing: a node-based agent whose tool shell ran `exec sudo …` is itself
    // a `node` directly above sudo (implementation review I1). A `node` launcher is therefore accepted only when its argv
    // runs the aihub CLI entry; then only system shells may stand between it and a real terminal. PTY drivers (expect,
    // script, unbuffer, tmux, screen) are never launchers. This narrows the agent path; the LocalAuthentication dialog that
    // names every item remains the control.
    if i < chain.count {
        let name = (chain[i] as NSString).lastPathComponent
        if name == "node" {
            guard isCliLauncherArgv(argv(i)) else { return "launcher is not the aihub CLI (node \(argv(i)?.dropFirst().first ?? "<unreadable argv>"))" }
            i += 1
        } else if launcherNames.contains(name) { i += 1 }
    }
    while i < chain.count {
        let p = chain[i]
        if terminalPaths.contains(p) { return rootOwned(p) ? nil : "terminal not root-owned: \(p)" }
        if !shellPaths.contains(p) { return "not started from a terminal (ancestor \((p as NSString).lastPathComponent))" }
        i += 1
    }
    return "not started from a terminal"
}

/// Every file and directory on the path is root-owned and not group/other-writable.
public func rootOwnedPath(_ path: String) -> Bool {
    guard let st = lstatOf(path), (st.st_mode & S_IFMT) == S_IFREG, st.st_uid == 0, st.st_mode & 0o022 == 0 else { return false }
    return dirChainTrusted((path as NSString).deletingLastPathComponent, uid: 0)
}

func exePath(_ pid: pid_t) -> String? {
    var buf = [CChar](repeating: 0, count: 4096)
    guard proc_pidpath(pid, &buf, UInt32(buf.count)) > 0 else { return nil }
    let p = String(cString: buf)
    guard let r = realpath(p, nil) else { return p }
    defer { free(r) }
    return String(cString: r)
}

func parentPid(_ pid: pid_t) -> pid_t? {
    var info = proc_bsdinfo()
    let size = Int32(MemoryLayout<proc_bsdinfo>.size)
    guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size else { return nil }
    return pid_t(info.pbi_ppid)
}

/// argv of a process, from `KERN_PROCARGS2` (nil when unreadable).
public func processArgv(_ pid: pid_t) -> [String]? {
    var mib: [Int32] = [CTL_KERN, KERN_PROCARGS2, pid]
    var size = 0
    guard sysctl(&mib, 3, nil, &size, nil, 0) == 0, size > 4 else { return nil }
    var buf = [UInt8](repeating: 0, count: size)
    guard sysctl(&mib, 3, &buf, &size, nil, 0) == 0, size > 4 else { return nil }
    let argc = Int(buf.withUnsafeBytes { $0.loadUnaligned(as: Int32.self) })
    var p = 4
    while p < size, buf[p] != 0 { p += 1 }                     // exec path
    while p < size, buf[p] == 0 { p += 1 }                     // padding
    var out: [String] = []
    while out.count < argc, p < size {
        let start = p
        while p < size, buf[p] != 0 { p += 1 }
        out.append(String(decoding: buf[start..<p], as: UTF8.self))
        p += 1
    }
    return out.count == argc ? out : nil
}

/// argv of the `index`-th ancestor of `pid` (0 = parent), matching `kernelAncestry`'s order.
public func kernelAncestorArgv(_ index: Int, of pid: pid_t = getpid()) -> [String]? {
    var cur = pid
    for _ in 0...index {
        guard let pp = parentPid(cur), pp > 0 else { return nil }
        cur = pp
    }
    return processArgv(cur)
}

/// Canonical executable paths of the ancestors of `pid`, nearest first, ending at launchd (or `<unknown>`).
public func kernelAncestry(of pid: pid_t = getpid(), max: Int = 64) -> [String] {
    var out: [String] = []
    var cur = pid
    for _ in 0..<max {
        guard let pp = parentPid(cur), pp > 0 else { out.append("<unknown>"); return out }
        out.append(exePath(pp) ?? "<unknown>")
        if pp == 1 { return out }
        cur = pp
    }
    out.append("<unknown>")
    return out
}
