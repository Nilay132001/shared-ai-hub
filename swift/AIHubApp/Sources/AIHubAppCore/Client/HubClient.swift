import Foundation

public enum HubClientError: Error, Sendable, Equatable {
    /// Socket missing, refused or reset (ENOENT / ECONNREFUSED / ECONNRESET / EPIPE), or CLI exit 69.
    case daemonDown
    case timeout
    /// Reply was not a valid RPC envelope / CLI JSON, or did not decode into the expected model.
    case badReply
    /// RPC `error.code` + `error.message` (m10 v5 §3 registry; M3 transport codes).
    case function(code: String, message: String)
    /// The `aihub` CLI is not installed where the app looks for it, or fails the ownership check.
    case cliMissing
    /// The app refused to run this method: human-only (m10 §5), Terminal hand-off only.
    case refusedByApp(HubMethod)
}

/// The only way the app reaches the hub. Implementations: `RoutingHubClient` (socket + read-only CLI) and
/// `StubHubClient`. Every implementation MUST throw `.refusedByApp` for `method.isHumanOnly` without sending
/// anything, and MUST return the function's output (`data` of the m10 envelope), not the envelope.
public protocol HubClient: Sendable {
    func call(_ method: HubMethod, _ params: [String: JSONValue]) async throws(HubClientError) -> Data
    /// True only for the stub: every screen then shows "Stub data: not your hub".
    var isStub: Bool { get }
    /// How AI Hub identified this app on the last `fn.*` reply (m10 v5 §2 `meta.caller`), nil before any.
    func lastCaller() async -> CallerMeta?
}

extension HubClient {
    public var isStub: Bool { false }
    public func lastCaller() async -> CallerMeta? { nil }

    public func call<T: Decodable>(_ method: HubMethod, _ params: [String: JSONValue] = [:], as type: T.Type)
        async throws(HubClientError) -> T
    {
        // The gate is enforced inside each client (after the stub records the attempt), so tests can prove that
        // no screen even tries a human-only method.
        let data = try await call(method, params)
        do { return try JSONDecoder().decode(T.self, from: data) } catch { throw .badReply }
    }
}
