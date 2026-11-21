// AgentIdentityTests.swift — Task 2.14: the agent process of a hook call is its nearest non-shell ancestor; pid and start
// time come from the kernel with the contract's formula (startMs = tvsec * 1000 + tvusec / 1000).
import Darwin
import Testing
@testable import AIHubHookCore

private func chain(_ procs: [AgentIdentity.ProcInfo]) -> (Int32) -> AgentIdentity.ProcInfo? {
    { pid in procs.first { $0.pid == pid } }
}

@Test func shellsAreSkippedUpToTheAgent() {
    let lookup = chain([
        .init(pid: 30, ppid: 20, comm: "sh", startMs: 3), .init(pid: 20, ppid: 10, comm: "-zsh", startMs: 2),
        .init(pid: 10, ppid: 1, comm: "node", startMs: 1_700_000_000_123),
    ])
    #expect(AgentIdentity.agent(startingAt: 30, lookup: lookup) == AgentProcess(pid: 10, startMs: 1_700_000_000_123))
    #expect(AgentIdentity.agent(startingAt: 10, lookup: lookup) == AgentProcess(pid: 10, startMs: 1_700_000_000_123))
}

@Test func unknownWhenTheChainCannotBeFollowed() {
    // only shells up to launchd, an unreadable ancestor, too many shells: never a guess
    let toLaunchd = chain([.init(pid: 5, ppid: 1, comm: "bash", startMs: 1)])
    #expect(AgentIdentity.agent(startingAt: 5, lookup: toLaunchd) == nil)
    #expect(AgentIdentity.agent(startingAt: 7, lookup: { _ in nil }) == nil)
    #expect(AgentIdentity.agent(startingAt: 1, lookup: { _ in .init(pid: 1, ppid: 0, comm: "launchd", startMs: 0) }) == nil)
    let deep = chain((2...40).map { AgentIdentity.ProcInfo(pid: Int32($0), ppid: Int32($0 - 1), comm: "sh", startMs: 0) }
                     + [.init(pid: 1, ppid: 0, comm: "launchd", startMs: 0)])
    #expect(AgentIdentity.agent(startingAt: 40, lookup: deep) == nil)
}

@Test func theKernelValuesForThisProcess() throws {
    let me = try #require(AgentIdentity.info(getpid()))
    #expect(me.pid == getpid() && me.ppid == getppid())
    #expect(me.startMs > 1_600_000_000_000 && me.startMs <= IDs.nowMs())
    // the test runner is not a shell, so it is its own agent
    #expect(AgentIdentity.agent(startingAt: getpid()) == AgentProcess(pid: Int(getpid()), startMs: me.startMs))
    #expect(AgentIdentity.info(-1) == nil)
}
