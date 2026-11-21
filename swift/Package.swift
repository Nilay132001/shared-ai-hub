// swift-tools-version: 6.0
import PackageDescription

// M2: the M1 placeholder `AIHubHook` stays (nothing is deleted); all fast-path logic lives in `AIHubHookCore`.
let package = Package(
    name: "AIHub",
    platforms: [.macOS(.v14)],
    products: [
        .library(name: "AIHubHook", targets: ["AIHubHook"]),
        .library(name: "AIHubHookCore", targets: ["AIHubHookCore"]),
        .executable(name: "aihub-hook", targets: ["aihub-hook"]),
        .executable(name: "aihub-hook-bench", targets: ["aihub-hook-bench"]),
        .executable(name: "aihub-spool-stress", targets: ["aihub-spool-stress"]),
    ],
    targets: [
        .target(name: "AIHubHook"),
        .target(name: "AIHubHookCore"),
        .executableTarget(name: "aihub-hook", dependencies: ["AIHubHookCore"]),
        .executableTarget(name: "aihub-hook-bench", dependencies: ["AIHubHookCore"]),
        .executableTarget(name: "aihub-spool-stress", dependencies: ["AIHubHookCore"]),
        .testTarget(name: "AIHubHookTests", dependencies: ["AIHubHook"]),
        .testTarget(name: "AIHubHookCoreTests", dependencies: ["AIHubHookCore", "aihub-hook", "aihub-spool-stress"]),
    ]
)
