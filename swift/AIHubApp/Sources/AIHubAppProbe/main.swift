import AIHubAppCore
import Foundation

// aihub-app-probe: a headless process that uses the app's own client code (RoutingHubClient + UnixSocketTransport)
// to loop the app's passive reads — `status`, and `health_check` for one worktree — so plan Task 6 can SIGKILL it
// mid-request and check that the daemon is unaffected. It reads nothing else and writes nothing.
// Usage: aihub-app-probe --socket <path> [--worktree <abs path>] [--loops N]

struct NoCLI: CLIRunner {
    func run(_ args: [String]) async throws(HubClientError) -> (exitCode: Int32, stdout: Data) { throw .cliMissing }
}

func arg(_ name: String) -> String? {
    let a = CommandLine.arguments
    guard let i = a.firstIndex(of: name), i + 1 < a.count else { return nil }
    return a[i + 1]
}

guard let socket = arg("--socket") else {
    FileHandle.standardError.write(Data("usage: aihub-app-probe --socket <path> [--worktree <path>] [--loops N]\n".utf8))
    exit(64)
}
let client = RoutingHubClient(transport: UnixSocketTransport(socketPath: socket), cli: NoCLI())
let loops = Int(arg("--loops") ?? "") ?? Int.max
var n = 0
while n < loops {
    let s = await client.phase(.status, as: DaemonStatus.self)
    var line = "status=\(s.value?.state ?? "failed")"
    if let wt = arg("--worktree") {
        let h = await client.phase(.healthCheck, ["app": .string("claude"), "worktree": .string(wt)], as: HealthReport.self)
        line += " health=\(h.value.map { $0.effectiveOverall.rawValue } ?? "failed")"
    }
    print(line)
    n += 1
}
