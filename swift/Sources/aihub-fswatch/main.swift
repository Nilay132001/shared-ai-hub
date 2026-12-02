// aihub-fswatch — FSEvents helper for aihubd (contract m7-attribution.md §1). Commands on stdin, messages on stdout,
// both CRC-framed NDJSON. Never reads file contents; never logs paths. Exit 0 after `shutdown` or stdin EOF.
import Darwin
import Foundation
import AIHubFSWatchCore

signal(SIGPIPE, SIG_IGN)
let out = FileHandle.standardOutput
let watcher = Watcher(emit: { bytes in
    // A failed write means the daemon is gone: exit quietly (it restarts us if it wants to).
    do { try out.write(contentsOf: Data(bytes)) } catch { exit(0) }
})
watcher.start()

var pending: [UInt8] = []
var buf = [UInt8](repeating: 0, count: 1 << 16)
loop: while true {
    let n = buf.withUnsafeMutableBytes { read(0, $0.baseAddress, $0.count) }
    if n < 0 { if errno == EINTR { continue }; break }
    if n == 0 { break }
    pending += buf[0..<n]
    while let nl = pending.firstIndex(of: UInt8(ascii: "\n")) {
        let line = Array(pending[...nl])
        pending.removeSubrange(...nl)
        if line.count > FSWatchLimits.maxLineBytes { continue }
        if !watcher.handle(line: line) { break loop }
    }
    if pending.count > FSWatchLimits.maxLineBytes { pending.removeAll() }   // garbage without newline: drop
}
watcher.shutdown()
exit(0)
