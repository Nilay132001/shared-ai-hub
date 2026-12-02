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

/// `chain` = canonical executable paths from the helper's parent upwards. Returns nil when allowed, else the reason.
public func ancestryRefusal(_ chain: [String], rootOwned: (String) -> Bool) -> String? {
    var i = 0
    if i < chain.count, chain[i] == "/usr/bin/sudo" { i += 1 }
    // at most one launcher directly above sudo: the aihub CLI (`node`, or a future compiled `aihub`). Its executable lives
    // in a user-writable prefix, so it proves nothing by itself; what matters is that only system shells stand between it
    // and a real terminal. PTY drivers (expect, script, unbuffer, tmux, screen) are never launchers.
    if i < chain.count, launcherNames.contains((chain[i] as NSString).lastPathComponent) { i += 1 }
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
