// swift-tools-version: 6.0
// swift-approvals — the privileged approvals helper (m5-policy.md §7.0). A separate package so it shares no code with
// the hub checkout at run time: the installed binary is self-contained, root-owned and never built from an agent-writable
// tree at the moment of use. Installing it is a Nilay STOP (M12 install item); tests never install or run it as root.
import PackageDescription

let package = Package(
    name: "AIHubApprovals",
    platforms: [.macOS(.v14)],
    products: [.executable(name: "aihub-approvals", targets: ["aihub-approvals"])],
    targets: [
        .target(name: "AIHubApprovals"),
        .executableTarget(name: "aihub-approvals", dependencies: ["AIHubApprovals"]),
        .testTarget(name: "AIHubApprovalsTests", dependencies: ["AIHubApprovals"]),
    ]
)
