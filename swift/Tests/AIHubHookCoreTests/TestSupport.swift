// TestSupport.swift — repo paths from #filePath (no bundle resources), JSON loading, temp dirs. Test temp dirs are
// left in $TMPDIR (the plan's tests never delete anything).
import Darwin
import Foundation
@testable import AIHubHookCore

enum Repo {
    /// <repo>/swift/Tests/AIHubHookCoreTests/TestSupport.swift → <repo>
    static let root: String = {
        var u = URL(fileURLWithPath: #filePath)
        for _ in 0..<4 { u.deleteLastPathComponent() }
        return u.path
    }()

    static func path(_ rel: String) -> String { root + "/" + rel }

    static func json(_ rel: String) throws -> Any {
        try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: path(rel))), options: [.fragmentsAllowed])
    }

    static func decode<T: Decodable>(_ type: T.Type, _ rel: String) throws -> T {
        try JSONDecoder().decode(T.self, from: Data(contentsOf: URL(fileURLWithPath: path(rel))))
    }
}

/// A fresh directory under $TMPDIR, canonicalised with realpath(3) (so /var → /private/var).
func makeTempDir(_ tag: String = "aihub") -> String {
    let base = FS.realpath(NSTemporaryDirectory()) ?? "/private/tmp"
    var template = Array("\(base)/\(tag)-XXXXXX".utf8CString)
    guard let p = mkdtemp(&template) else { fatalError("mkdtemp failed") }
    return String(cString: p)
}

func writeFile(_ path: String, _ text: String) {
    try! FS.mkdirs((path as NSString).deletingLastPathComponent)
    try! FS.atomicWrite(path, Array(text.utf8))
}

func writeBytes(_ path: String, _ bytes: [UInt8]) {
    try! FS.mkdirs((path as NSString).deletingLastPathComponent)
    try! FS.atomicWrite(path, bytes)
}

/// A JSON object literal as a [String: Any] for payload tests.
func obj(_ s: String) -> [String: Any] {
    try! JSONSerialization.jsonObject(with: Data(s.utf8)) as! [String: Any]
}
