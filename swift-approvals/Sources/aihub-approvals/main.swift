// main.swift — `aihub-approvals`, installed root:wheel 0755 at /Library/PrivilegedHelperTools/aihub-approvals by the
// Nilay-approved M12 install step, and run only as `sudo -k -- /Library/PrivilegedHelperTools/aihub-approvals …`.
// Binds `runHelper` to the real uid, SUDO_UID, the clock, SecRandom, the kernel's view of the process ancestry
// (`kernelAncestry`), the terminal for information only, and a LocalAuthentication dialog as the ONLY confirmation.
// If the dialog cannot be shown (no GUI session, policy unavailable) nothing is written: there is no typed fallback.
import AIHubApprovals
import Foundation
import LocalAuthentication
import Security

struct RealIO: HelperIO {
    let tty: FileHandle?
    var uid: uid_t { getuid() }
    var sudoUid: String? { ProcessInfo.processInfo.environment["SUDO_UID"] }
    func now() -> Int64 { Int64(Date().timeIntervalSince1970 * 1000) }
    func random() -> UInt64 {
        var v: UInt64 = 0
        _ = withUnsafeMutableBytes(of: &v) { SecRandomCopyBytes(kSecRandomDefault, 8, $0.baseAddress!) }
        return v
    }
    func say(_ line: String) { tty?.write(Data((line + "\n").utf8)) }
    func ancestry() -> [String] { kernelAncestry() }
    func isRootOwned(_ path: String) -> Bool { rootOwnedPath(path) }
    func ancestorArgv(_ index: Int) -> [String]? { kernelAncestorArgv(index) }
    func authenticate(reason: String) -> Bool {
        let ctx = LAContext()
        var error: NSError?
        guard ctx.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else { return false }
        let done = DispatchSemaphore(value: 0)
        nonisolated(unsafe) var ok = false
        ctx.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { success, _ in
            ok = success
            done.signal()
        }
        guard done.wait(timeout: .now() + 300) == .success else { ctx.invalidate(); return false }
        return ok
    }
}

let tty = FileHandle(forWritingAtPath: "/dev/tty")
exit(runHelper(Array(CommandLine.arguments.dropFirst()), store: .system, io: RealIO(tty: tty)))
