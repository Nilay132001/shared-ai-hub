// GuardCorpusTests.swift — Task 2.3: testdata/guard-corpus.json (≥ 150 command cases) under the golden policy.
// A case marked expectedMiss documents a known gap: the test asserts the guard's actual (wrong) answer so the gap stays
// visible and any change in it is noticed. Expected misses are never counted as protection.
import Foundation
import Testing
@testable import AIHubHookCore

struct CorpusCase: Decodable {
    let id: String
    let command: String?
    let app: String?
    let tool: String?
    let input: [String: JSONAny]?
    let decision: String
    let reason: String
    let flags: [String]?
    let writeIntent: Bool?
    let expectedMiss: Bool?
    let branch: String??     // absent → corpus default; null → unknown branch

    enum CodingKeys: String, CodingKey { case id, command, app, tool, input, decision, reason, flags, writeIntent, expectedMiss, branch }
    init(from d: Decoder) throws {
        let c = try d.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        command = try c.decodeIfPresent(String.self, forKey: .command)
        app = try c.decodeIfPresent(String.self, forKey: .app)
        tool = try c.decodeIfPresent(String.self, forKey: .tool)
        input = try c.decodeIfPresent([String: JSONAny].self, forKey: .input)
        decision = try c.decode(String.self, forKey: .decision)
        reason = try c.decode(String.self, forKey: .reason)
        flags = try c.decodeIfPresent([String].self, forKey: .flags)
        writeIntent = try c.decodeIfPresent(Bool.self, forKey: .writeIntent)
        expectedMiss = try c.decodeIfPresent(Bool.self, forKey: .expectedMiss)
        branch = c.contains(.branch) ? .some(try c.decodeIfPresent(String.self, forKey: .branch)) : .none
    }
}

/// Minimal JSON value for tool inputs in the corpus (strings and booleans are all the corpus uses).
enum JSONAny: Decodable {
    case string(String), bool(Bool)
    init(from d: Decoder) throws {
        let c = try d.singleValueContainer()
        if let b = try? c.decode(Bool.self) { self = .bool(b) } else { self = .string(try c.decode(String.self)) }
    }
    var any: Any { switch self { case .string(let s): return s; case .bool(let b): return b } }
}

struct Corpus: Decodable {
    let home: String, cwd: String, hubHome: String, branch: String, policy: String
    let commands: [CorpusCase]
    let tools: [CorpusCase]?
    /// Other repositories the corpus refers to (`git -C ../other push`): directory → checked-out branch.
    let branches: [String: String]?
}

func corpusContext(_ c: Corpus, _ k: CorpusCase) -> GuardContext {
    let policy = Policy.load(path: Repo.path(c.policy)).policy
    let branch: String? = k.branch.map { $0 } ?? c.branch
    let others = c.branches ?? [:]
    let cwd = c.cwd
    // the branch of the repository containing `dir`: a listed other repo (longest prefix), else the corpus repo
    return GuardContext(cwd: c.cwd, home: c.home, hubHome: c.hubHome, policy: policy, currentBranch: { dir in
        let hit = others.keys.filter { dir == $0 || dir.hasPrefix($0 + "/") }.max { $0.count < $1.count }
        if let h = hit { return others[h] }
        return dir == cwd || dir.hasPrefix(cwd + "/") ? branch : nil
    })
}

func check(_ k: CorpusCase, _ a: Analysis, _ policy: Policy) {
    let d = Guard.decide(a, policy: policy)
    switch d {
    case .allow(let flags):
        #expect(k.decision == "allow", "\(k.id): expected \(k.decision)/\(k.reason), got allow \(flags) \(a.findings)")
        if let want = k.flags { #expect(flags == want, "\(k.id): flags \(flags)") }
    case .deny(let reason, _):
        #expect(k.decision == "deny" && k.reason == reason, "\(k.id): expected \(k.decision)/\(k.reason), got deny \(reason)")
    }
    if let w = k.writeIntent { #expect(a.writeIntent == w, "\(k.id): writeIntent \(a.writeIntent)") }
}

@Test func guardCommandCorpus() throws {
    let c = try Repo.decode(Corpus.self, "testdata/guard-corpus.json")
    #expect(c.commands.count >= 150)
    #expect(Set(c.commands.map(\.id)).count == c.commands.count)
    for k in c.commands {
        let ctx = corpusContext(c, k)
        check(k, Guard.analyze(command: k.command!, ctx: ctx), ctx.policy)
    }
    // the corpus separates everyday commands (allowed) from dangerous ones (denied) with plenty of both
    #expect(c.commands.filter { $0.decision == "allow" && $0.expectedMiss != true }.count >= 100)
    #expect(c.commands.filter { $0.decision == "deny" }.count >= 100)
    let misses = c.commands.filter { $0.expectedMiss == true }
    #expect(misses.allSatisfy { $0.decision == "allow" }, "an expected miss is a command the guard lets through")
    // plan review M4: every risky and always-deny class has ≥ 3 cases, at least one of them wrapped (sh -c, sudo, env, -C …)
    let wrapped = ["sh -c", "bash -c", "bash -lc", "sudo ", "env ", "git -C ", "xargs ", "| sh"]
    for cls in GuardClass.allCases where cls != .productionTool && cls != .restrictedPath {
        let cases = c.commands.filter { $0.decision == "deny" && $0.reason == cls.rawValue }
        #expect(cases.count >= 3, "\(cls.rawValue): \(cases.count) cases")
        #expect(cases.contains { k in wrapped.contains { k.command!.contains($0) } }, "\(cls.rawValue): no wrapped case")
    }
}

@Test func riskyAllowPolicyLetsRiskyCommandsThroughWithFlags() throws {
    var p = Policy.load(path: Repo.path("testdata/policy/golden.json")).policy
    p.riskyAction = .allow
    let ctx = GuardContext(cwd: "/r", home: "/Users/fake", hubHome: "/h", policy: p, currentBranch: { _ in "feature/x" })
    #expect(Guard.decide(Guard.analyze(command: "git reset --hard", ctx: ctx), policy: p) == .allow(flags: ["risky:git-reset-hard"]))
    #expect(Guard.decide(Guard.analyze(command: "git push origin main", ctx: ctx), policy: p).isDeny)
}

/// Deny messages name only the matched class, branch, rule or path word — never the rest of the command. The synthetic
/// token sits in an argument (not a comment, which the tokenizer would drop anyway; plan review M1).
@Test func denyMessagesNameOnlyTheMatchedPart() throws {
    let p = Policy.builtInDefault
    let ctx = GuardContext(cwd: "/r", home: "/Users/fake", hubHome: "/h", policy: p, currentBranch: { _ in "main" })
    let secretish = "git push --push-option=TOKEN-abc123-synthetic origin main"
    guard case .deny(_, let msg) = Guard.decide(Guard.analyze(command: secretish, ctx: ctx), policy: p) else {
        Issue.record("expected deny"); return
    }
    #expect(!msg.contains("abc123-synthetic"))
    #expect(msg.hasPrefix("AI Hub: "))
}

@Test func shellTokenizerBasics() {
    let p = Shell.parse("a 'b c' \"d $HOME\" e\\ f > out.txt 2>&1 && g | h; (i) `j` $(k)", vars: ["HOME": "/U"])
    // substitutions leave an empty word behind; their text is returned in `nested`
    #expect(p.commands.map(\.words) == [["a", "b c", "d /U", "e f"], ["g"], ["h"], ["i"], ["", ""]])
    #expect(p.commands.first?.redirects == [Redirect(op: ">", target: "out.txt")])
    #expect(p.nested == ["j", "k"])
}
