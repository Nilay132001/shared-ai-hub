// swift-tools-version: 6.0
// AIHub.app (M13). A separate package from swift/Package.swift (the M2 hook shim) so the two milestones
// never edit the same manifest. No dependencies: SwiftUI, AppKit and Foundation only.
import PackageDescription

let package = Package(
    name: "AIHubApp",
    platforms: [.macOS(.v15)],
    products: [
        .library(name: "AIHubAppCore", targets: ["AIHubAppCore"]),
    ],
    targets: [
        .target(name: "AIHubAppCore"),
        .testTarget(name: "AIHubAppTests", dependencies: ["AIHubAppCore"]),
    ]
)
