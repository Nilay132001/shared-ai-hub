// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "AIHub",
    platforms: [.macOS(.v14)],
    products: [.library(name: "AIHubHook", targets: ["AIHubHook"])],
    targets: [
        .target(name: "AIHubHook"),
        .testTarget(name: "AIHubHookTests", dependencies: ["AIHubHook"]),
    ]
)
