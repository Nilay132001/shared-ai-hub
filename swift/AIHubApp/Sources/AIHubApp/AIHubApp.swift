import AIHubAppCore
import AppKit
import SwiftUI

/// AIHub.app entry point. `--stub` runs against canned replies (no daemon needed; every screen says "Stub data");
/// otherwise it talks to the daemon socket and the installed `aihub` CLI (read-only commands only). The app never
/// starts, stops or installs the daemon, never reads hub files, and runs no human-only operation.
@main
struct AIHubApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var delegate
    @State private var models: AppModels

    init() {
        let client: HubClient = CommandLine.arguments.contains("--stub")
            ? StubFixtures.withRequestedShapes()
            : RoutingHubClient(transport: UnixSocketTransport(socketPath: HubLocations.socketPath()),
                               cli: ProcessCLIRunner(executable: HubLocations.cliPath()))
        // humanPath: nil — the m10 §5b in-app human path is not built (needs the signed bundle, plan Task 7).
        _models = State(initialValue: AppModels(client: client, humanPath: nil, copyToClipboard: { text in
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(text, forType: .string)
        }))
    }

    var body: some Scene {
        MenuBarExtra {
            MenuBarLauncher(models: models)
        } label: {
            Image(systemName: models.status.icon.symbol)
                .accessibilityLabel(models.status.icon.accessibilityLabel)
                .task { await models.hub.pollStatus() }   // status only: no content, no audit (review Minor 2)
        }
        .menuBarExtraStyle(.window)

        Window("AI Hub", id: "main") {
            RootView(models: models)
        }
        .defaultLaunchBehavior(.suppressed)   // opens only when asked (review Minor 4)
    }
}

/// Menu-bar only: no Dock icon even when run from SwiftPM without an Info.plist (review Minor 4).
final class AppDelegate: NSObject, NSApplicationDelegate {
    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
    }
}

private struct MenuBarLauncher: View {
    let models: AppModels
    @Environment(\.openWindow) private var openWindow
    var body: some View {
        MenuBarContent(models: models) { screen in
            models.requestedScreen = screen
            openWindow(id: "main")
            NSApp.activate()
        }
    }
}
