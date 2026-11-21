// aihub-spool-stress — test/load tool for Task 2.8 (not installed anywhere, never run by an app): appends --count framed
// events of about --bytes bytes each to <home>/spool/events.ndjson using the same Spool.append as aihub-hook.
import AIHubHookCore
import Darwin

var home = "", count = 1, bytes = 256, tag = "t"
var args = CommandLine.arguments.dropFirst()
while let a = args.popFirst() {
    switch a {
    case "--home": home = args.popFirst() ?? ""
    case "--count": count = Int(args.popFirst() ?? "") ?? 1
    case "--bytes": bytes = Int(args.popFirst() ?? "") ?? 256
    case "--tag": tag = args.popFirst() ?? "t"
    default: break
    }
}
guard home.hasPrefix("/") else { fputs("usage: aihub-spool-stress --home <abs> [--count N] [--bytes N] [--tag T]\n", stderr); exit(2) }
let file = HubPaths(home: home).spoolFile
var failures = 0
for i in 0..<count {
    let rec = HubEventRecord(id: "\(tag)-\(i)", at: IDs.nowMs(), app: .claude, sessionId: tag, transcriptPath: nil,
                             event: "PostToolUse", worktree: nil, cwd: "/", tool: nil, shape: [], decision: "allow", reason: nil,
                             paths: [String(repeating: "p", count: max(0, bytes - 250))], clone: nil, flags: [],
                             pid: Int(getpid()), durMs: 0)
    if Spool.append(rec.line, file: file) != .appended { failures += 1 }
}
exit(failures == 0 ? 0 : 1)
