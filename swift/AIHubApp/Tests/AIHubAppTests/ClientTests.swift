import Darwin
import Foundation
import Testing
@testable import AIHubAppCore

/// Records request lines and replies with a canned line.
private final class FakeTransport: RPCTransport, @unchecked Sendable {
    var lines: [Data] = []
    let reply: (Int) -> String
    init(reply: @escaping (Int) -> String) { self.reply = reply }
    func roundTrip(_ line: Data) async throws(HubClientError) -> Data {
        lines.append(line)
        let obj = try? JSONSerialization.jsonObject(with: line) as? [String: Any]
        return Data(reply(obj?["id"] as? Int ?? -1).utf8)
    }
}

private final class FakeCLI: CLIRunner, @unchecked Sendable {
    var runs: [[String]] = []
    let reply: (exitCode: Int32, stdout: String)
    init(_ code: Int32, _ out: String) { reply = (code, out) }
    func run(_ args: [String]) async throws(HubClientError) -> (exitCode: Int32, stdout: Data) {
        runs.append(args)
        return (reply.exitCode, Data(reply.stdout.utf8))
    }
}

private func envelope(_ id: Int, _ fn: String, _ data: String) -> String {
    #"{"v":1,"id":\#(id),"result":{"v":1,"fn":"\#(fn)","fnVersion":1,"data":\#(data),"meta":{"auditId":null,"caller":{"app":"unknown-agent","proven":false,"surface":"app"},"redactions":0,"truncated":false}}}"#
}

private func tempDir(_ name: String) throws -> URL {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("aihub-\(name)-\(getpid())-\(UInt32.random(in: 0...UInt32.max))")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dir.path)
    return dir
}

private func script(_ dir: URL, _ body: String, mode: Int = 0o700) throws -> String {
    let url = dir.appendingPathComponent("aihub")
    try ("#!/bin/sh\n" + body + "\n").write(to: url, atomically: true, encoding: .utf8)
    try FileManager.default.setAttributes([.posixPermissions: mode], ofItemAtPath: url.path)
    return url.path
}

@Suite("Client: M3 v6 transport, m10 v5 envelope, fn.* and agent-read names, routing")
struct ClientTests {
    @Test func rpcNamesFollowM10v5() {
        #expect(HubMethod.snapshotList.rpcMethod == "snapshots.list")
        #expect(HubMethod.snapshotReport.rpcMethod == "snapshots.report")
        #expect(HubMethod.whoami.rpcMethod == "whoami")
        #expect(HubMethod.searchHistory.rpcMethod == "fn.searchHistory")
        #expect(HubMethod.healthCheck.rpcMethod == "fn.healthCheck")
        #expect(HubMethod.worktreeStatus.rpcMethod == "fn.worktreeStatus")
        #expect(HubMethod.status.rpcMethod == "status")
        #expect(HubMethod.ping.rpcMethod == "ping")
    }

    @Test func tableRowsSendInputAndAnUnclaimedCaller() throws {
        let line = RPCEnvelope.encode(id: 7, method: .healthCheck, params: ["app": .string("codex"), "worktree": .string("/w")])
        #expect(line.last == 0x0A)
        let obj = try #require(try JSONSerialization.jsonObject(with: line.dropLast()) as? [String: Any])
        #expect(obj["v"] as? Int == 1)
        #expect(obj["id"] as? Int == 7)
        #expect(obj["method"] as? String == "fn.healthCheck")
        let params = try #require(obj["params"] as? [String: Any])
        #expect(Set(params.keys) == ["input", "caller"])
        #expect((params["input"] as? [String: Any])?["worktree"] as? String == "/w")
        let caller = try #require(params["caller"] as? [String: Any])
        #expect(caller["surface"] as? String == "app")
        #expect(caller["client"] is NSNull)   // claims nothing (m10 §1)
        #expect(caller["cwd"] is NSNull)
    }

    @Test func agentReadsAreRawNotEnveloped() throws {
        // m10 v5 §5a: `snapshots.*` are wrapped server-side but keep M6's own params and result shapes.
        let line = RPCEnvelope.encode(id: 2, method: .snapshotList, params: ["worktree": .string("/w")])
        let obj = try #require(try JSONSerialization.jsonObject(with: line.dropLast()) as? [String: Any])
        #expect(obj["method"] as? String == "snapshots.list")
        #expect((obj["params"] as? [String: Any])?["worktree"] as? String == "/w")
        #expect((obj["params"] as? [String: Any])?["input"] == nil)
        let out = try RPCEnvelope.decode(Data(#"{"v":1,"id":2,"result":[]}"#.utf8), expectedId: 2, method: .snapshotList)
        #expect(String(decoding: out, as: UTF8.self) == "[]")
    }

    @Test func remembersHowTheHubIdentifiedTheApp() async throws {
        let t = FakeTransport { id in envelope(id, "search_history", #"{"v":1,"hits":[],"truncated":false}"#) }
        let c = RoutingHubClient(transport: t, cli: FakeCLI(0, "{}"))
        #expect(await c.lastCaller() == nil)
        _ = try await c.call(.searchHistory, ["query": .string("x")], as: SearchResult.self)
        let caller = await c.lastCaller()
        #expect(caller?.app == "unknown-agent" && caller?.proven == false)
    }

    @Test func m3MethodsStayRaw() throws {
        let line = RPCEnvelope.encode(id: 1, method: .status, params: [:])
        let obj = try #require(try JSONSerialization.jsonObject(with: line.dropLast()) as? [String: Any])
        #expect((obj["params"] as? [String: Any])?.isEmpty == true)
        let out = try RPCEnvelope.decode(Data(#"{"v":1,"id":1,"result":{"pong":true}}"#.utf8), expectedId: 1, method: .ping)
        #expect(String(decoding: out, as: UTF8.self).contains("pong"))
    }

    @Test func tableResultsAreUnwrappedFromTheEnvelope() throws {
        let out = try RPCEnvelope.decode(Data(envelope(3, "search_history", #"{"v":1,"hits":[],"truncated":false}"#).utf8),
                                         expectedId: 3, method: .searchHistory)
        #expect(try JSONDecoder().decode(SearchResult.self, from: out).hits.isEmpty)
        #expect(throws: HubClientError.badReply) {
            try RPCEnvelope.decode(Data(#"{"v":1,"id":3,"result":{"hits":[],"truncated":false}}"#.utf8), expectedId: 3, method: .searchHistory)
        }
    }

    @Test func decodesErrorsAndRejectsForeignIds() {
        #expect(throws: HubClientError.function(code: "not-found", message: "not-found")) {
            try RPCEnvelope.decode(Data(#"{"v":1,"id":3,"error":{"code":"not-found","message":"not-found"}}"#.utf8), expectedId: 3, method: .healthCheck)
        }
        // an error reply for another request is not this request's answer (review Minor 9)
        #expect(throws: HubClientError.badReply) {
            try RPCEnvelope.decode(Data(#"{"v":1,"id":9,"error":{"code":"not-found","message":"x"}}"#.utf8), expectedId: 3, method: .healthCheck)
        }
        #expect(throws: HubClientError.badReply) { try RPCEnvelope.decode(Data(#"{"v":1,"id":4,"result":1}"#.utf8), expectedId: 3, method: .ping) }
        #expect(throws: HubClientError.badReply) { try RPCEnvelope.decode(Data("not json".utf8), expectedId: 3, method: .ping) }
        #expect(throws: HubClientError.badReply) { try RPCEnvelope.decode(Data(#"{"v":2,"id":3,"result":1}"#.utf8), expectedId: 3, method: .ping) }
    }

    @Test func routesReadsToSocketOrCLI() async throws {
        let t = FakeTransport { id in envelope(id, "health_check", StubFixtures.healthOK) }
        let cli = FakeCLI(0, StubFixtures.releasesText)
        let c = RoutingHubClient(transport: t, cli: cli)
        _ = try await c.call(.healthCheck, ["app": .string("claude"), "worktree": .string("/w")], as: HealthReport.self)
        let rels = try await c.call(.releaseList, as: [ReleaseInfo].self)
        #expect(t.lines.count == 1)
        #expect(cli.runs == [["release", "list"]])          // no `--json` exists on `aihub release list`
        #expect(rels.map(\.id) == ["01JREL1", "01JREL0"])
        #expect(rels.map(\.isActive) == [true, false])
        #expect(rels[0].session == .init(app: .codex, sessionId: "s-9") && rels[0].toApps == [.claude])
        #expect(rels[1].toApps == [.codex, .user])
    }

    @Test func humanOnlyMethodsNeverReachSocketOrCLI() async {
        let t = FakeTransport { id in #"{"v":1,"id":\#(id),"result":{}}"# }
        let cli = FakeCLI(0, "{}")
        let c = RoutingHubClient(transport: t, cli: cli)
        for m in HubMethod.allCases where m.isHumanOnly {
            await #expect(throws: HubClientError.refusedByApp(m)) { _ = try await c.call(m, [:]) }
        }
        #expect(t.lines.isEmpty)
        #expect(cli.runs.isEmpty)
    }

    @Test func cliExitCodesFollowTheM10Registry() {
        #expect(throws: HubClientError.daemonDown) {
            try RoutingHubClient.parseCLI(exitCode: 69, stdout: Data(), method: .releaseList)
        }
        #expect(throws: HubClientError.function(code: "unavailable", message: "unavailable: not-implemented")) {
            try RoutingHubClient.parseCLI(exitCode: 18, stdout: Data(#"{"error":{"code":"unavailable","message":"unavailable: not-implemented"}}"#.utf8), method: .daemonStatus)
        }
        #expect(throws: HubClientError.badReply) {
            try RoutingHubClient.parseCLI(exitCode: 1, stdout: Data("oops".utf8), method: .daemonStatus)
        }
    }

    @Test func releaseListTextIsParsedStrictly() throws {
        // packages/cli/src/security-cli.ts prints `<id> <app>:<session> → <apps> active|revoked`, one line per release.
        let ok = try RoutingHubClient.parseCLI(exitCode: 0, stdout: Data(StubFixtures.releasesText.utf8), method: .releaseList)
        #expect(try JSONDecoder().decode([ReleaseInfo].self, from: ok).count == 2)
        #expect(try JSONDecoder().decode([ReleaseInfo].self, from: RoutingHubClient.parseCLI(exitCode: 0, stdout: Data(), method: .releaseList)).isEmpty)
        for bad in ["release logs invalid: nothing is released until they are repaired\n", "01JREL1 codex:s-9 -> claude active\n",
                    "01JREL1 codex:s-9 → claude maybe\n", "01JREL1 codex:s-9; rm → claude active\n", "01JREL1 codex:--approve → claude active\n"] {
            #expect(throws: HubClientError.badReply) { try RoutingHubClient.parseCLI(exitCode: 0, stdout: Data(bad.utf8), method: .releaseList) }
        }
        #expect(throws: HubClientError.badReply) { try RoutingHubClient.parseCLI(exitCode: 1, stdout: Data("01JREL1 codex:s-9 → claude active\n".utf8), method: .releaseList) }
    }

    @Test func daemonStatusOnMainIsAUsageErrorNotJSON() {
        // `aihub daemon` only knows install and uninstall (main.ts): `daemon status --json` exits 64 with an empty stdout.
        // The app shows no diagnosis (request R3 stays open) and never crashes on it.
        #expect(throws: HubClientError.badReply) { try RoutingHubClient.parseCLI(exitCode: 64, stdout: Data(), method: .daemonStatus) }
    }

    @Test func daemonStatusIsUnavailableAndRunsNoCLI() async {
        let cli = FakeCLI(0, "{}")
        let c = RoutingHubClient(transport: FakeTransport { _ in "" }, cli: cli)
        await #expect(throws: HubClientError.function(code: "unavailable", message: "unavailable: daemon status needs request R3")) {
            _ = try await c.call(.daemonStatus, [:])
        }
        #expect(cli.runs.isEmpty)
    }

    @Test func processRunnerRunsTheTrustedCLIWithoutAShell() async throws {
        let dir = try tempDir("cli")
        let exe = try script(dir, #"printf '%s' "{\"args\":\"$*\"}""#)
        let (code, out) = try await ProcessCLIRunner(executable: exe).run(["release", "list"])
        #expect(code == 0)
        #expect(String(decoding: out, as: UTF8.self) == #"{"args":"release list"}"#)
        await #expect(throws: HubClientError.cliMissing) {
            _ = try await ProcessCLIRunner(executable: dir.appendingPathComponent("nope").path).run([])
        }
    }

    @Test func refusesACLIOthersCanWrite() async throws {
        // review Minor 6: a group/other-writable binary (or directory) is not run.
        let dir = try tempDir("cli-writable")
        let exe = try script(dir, "echo '{}'", mode: 0o722)
        #expect(!HubLocations.isTrustedExecutable(exe))
        await #expect(throws: HubClientError.cliMissing) { _ = try await ProcessCLIRunner(executable: exe).run([]) }
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: exe)
        #expect(HubLocations.isTrustedExecutable(exe))
        try FileManager.default.setAttributes([.posixPermissions: 0o777], ofItemAtPath: dir.path)
        #expect(!HubLocations.isTrustedExecutable(exe))
        try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dir.path)
    }

    @Test func runnerDoesNotHangOnAGrandchildHoldingThePipe() async throws {
        // review Minor 9: the child exits, a background grandchild keeps stdout open; the app must not wait for it.
        let dir = try tempDir("cli-grandchild")
        let exe = try script(dir, "sleep 20 &\nprintf '{}'")
        let start = Date()
        let (code, out) = try await ProcessCLIRunner(executable: exe, timeoutSeconds: 10).run([])
        #expect(code == 0)
        #expect(String(decoding: out, as: UTF8.self) == "{}")
        #expect(Date().timeIntervalSince(start) < 5)
    }

    @Test func runnerTimesOutReads() async throws {
        let dir = try tempDir("cli-slow")
        let exe = try script(dir, "sleep 20")
        await #expect(throws: HubClientError.timeout) { _ = try await ProcessCLIRunner(executable: exe, timeoutSeconds: 0.5).run([]) }
    }

    @Test func theAppRunsNoCLIWrites() {
        // review I5: only read-only CLI commands are ever run by the app, so no timeout or app crash can cut a write.
        let cliRoutes = HubMethod.allCases.filter { $0.route == .cliRead }
        #expect(Set(cliRoutes) == [.daemonStatus, .releaseList])
        for m in cliRoutes { #expect(m.cliArguments?.contains("list") == true || m.cliArguments?.contains("status") == true) }
    }

    @Test func missingSocketIsDaemonDown() async {
        let t = UnixSocketTransport(socketPath: NSTemporaryDirectory() + "aihub-none-\(getpid()).sock", timeoutSeconds: 1)
        await #expect(throws: HubClientError.daemonDown) { _ = try await t.roundTrip(Data("{}\n".utf8)) }
    }

    @Test func locationsUseOverridesOnlyInDebugBuilds() {
        #expect(HubLocations.overridesAllowed)   // tests run debug builds
        #expect(HubLocations.socketPath(environment: ["AIHUB_HOME": "/tmp/h"]) == "/tmp/h/run/aihubd.sock")
        #expect(HubLocations.socketPath(environment: [:]).hasSuffix("Library/Application Support/AIHub/run/aihubd.sock"))
        #expect(HubLocations.cliPath(environment: ["AIHUB_CLI": "/x/aihub"]) == "/x/aihub")
    }

    @Test func realUnixSocketRoundTrip() async throws {
        let path = "/tmp/aihub-app-test-\(getpid()).sock" // short: sun_path is 104 bytes
        unlink(path)
        let server = socket(AF_UNIX, SOCK_STREAM, 0)
        #expect(server >= 0)
        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        withUnsafeMutableBytes(of: &addr.sun_path) { raw in
            let b = Array(path.utf8); raw.copyBytes(from: b); raw[b.count] = 0
        }
        let bound = withUnsafePointer(to: &addr) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            bind(server, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) } }
        #expect(bound == 0)
        #expect(listen(server, 1) == 0)
        let thread = Thread {
            let c = accept(server, nil, nil)
            var buf = [UInt8](repeating: 0, count: 4096)
            let n = recv(c, &buf, buf.count, 0)
            let req = try? JSONSerialization.jsonObject(with: Data(buf[0..<max(n, 0)]).split(separator: 0x0A)[0]) as? [String: Any]
            let id = req?["id"] as? Int ?? 0
            let reply = #"{"v":1,"id":\#(id),"result":{"pong":true,"pid":1,"at":1}}"# + "\n"
            _ = reply.withCString { send(c, $0, strlen($0), 0) }
            close(c)
        }
        thread.start()
        defer { close(server); unlink(path) }
        struct Pong: Decodable { let pong: Bool }
        let client = RoutingHubClient(transport: UnixSocketTransport(socketPath: path, timeoutSeconds: 2), cli: FakeCLI(0, "{}"))
        let pong = try await client.call(.ping, as: Pong.self)
        #expect(pong.pong)
    }
}
