// ProcessSupport.swift — spawning the package's built executables from tests (Task 2.8 onwards).
import Darwin
import Foundation
@testable import AIHubHookCore

/// <repo>/swift/.build/debug/<name> (swift test builds the executables the test target depends on).
func builtProduct(_ name: String) -> String { Repo.path("swift/.build/debug/\(name)") }

struct RunResult {
    let status: Int32
    let stdout: [UInt8]
    let stderr: [UInt8]
    var stderrText: String { String(decoding: stderr, as: UTF8.self) }
}

struct Spawned { let pid: pid_t; let out: Int32; let err: Int32 }

/// posix_spawn with stdin from a temp file and stdout/stderr through pipes (drained with poll(2), so a 64 KB+ output
/// cannot deadlock). `env` replaces the environment entirely.
func spawn(_ path: String, _ args: [String], env: [String: String], stdin: [UInt8] = []) -> Spawned? {
    let io = makeTempDir("aihub-io")
    writeBytes(io + "/in", stdin)
    var outPipe: [Int32] = [0, 0], errPipe: [Int32] = [0, 0]
    guard pipe(&outPipe) == 0, pipe(&errPipe) == 0 else { return nil }
    var fa: posix_spawn_file_actions_t? = nil
    posix_spawn_file_actions_init(&fa)
    posix_spawn_file_actions_addopen(&fa, 0, io + "/in", O_RDONLY, 0)
    posix_spawn_file_actions_adddup2(&fa, outPipe[1], 1)
    posix_spawn_file_actions_adddup2(&fa, errPipe[1], 2)
    posix_spawn_file_actions_addclose(&fa, outPipe[0])
    posix_spawn_file_actions_addclose(&fa, errPipe[0])
    defer { posix_spawn_file_actions_destroy(&fa) }
    var cargs = ([path] + args).map { strdup($0) } + [nil]
    var cenv = env.map { strdup("\($0.key)=\($0.value)") } + [nil]
    defer { cargs.forEach { free($0) }; cenv.forEach { free($0) } }
    var pid: pid_t = 0
    let rc = posix_spawn(&pid, path, &fa, nil, &cargs, &cenv)
    close(outPipe[1]); close(errPipe[1])
    guard rc == 0 else { close(outPipe[0]); close(errPipe[0]); return nil }
    return Spawned(pid: pid, out: outPipe[0], err: errPipe[0])
}

func wait(_ s: Spawned) -> RunResult {
    var out: [UInt8] = [], err: [UInt8] = []
    var fds = [pollfd(fd: s.out, events: Int16(POLLIN), revents: 0), pollfd(fd: s.err, events: Int16(POLLIN), revents: 0)]
    var open = 2
    var buf = [UInt8](repeating: 0, count: 1 << 16)
    while open > 0 {
        if poll(&fds, 2, -1) < 0 { if errno == EINTR { continue }; break }
        for k in 0..<2 where fds[k].fd >= 0 && fds[k].revents != 0 {
            let n = buf.withUnsafeMutableBytes { read(fds[k].fd, $0.baseAddress, $0.count) }
            if n > 0 { if k == 0 { out += buf[0..<n] } else { err += buf[0..<n] } } else { close(fds[k].fd); fds[k].fd = -1; open -= 1 }
        }
    }
    var status: Int32 = 0
    while waitpid(s.pid, &status, 0) < 0 && errno == EINTR {}
    let code: Int32 = (status & 0x7f) == 0 ? (status >> 8) & 0xff : 128 + (status & 0x7f)
    return RunResult(status: code, stdout: out, stderr: err)
}

func run(_ path: String, _ args: [String], env: [String: String], stdin: [UInt8] = []) -> RunResult {
    guard let s = spawn(path, args, env: env, stdin: stdin) else { return RunResult(status: -1, stdout: [], stderr: []) }
    return wait(s)
}
