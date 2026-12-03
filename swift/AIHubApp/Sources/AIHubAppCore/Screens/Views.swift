import AppKit
import SwiftUI

// Views render a ScreenPresentation 1:1. They add no wording of their own beyond control chrome
// ("Cancel", "Copy command"), so every claim the user can read is covered by the presenter tests.

struct ToneIcon: View {
    let tone: Tone
    var body: some View {
        Image(systemName: tone.symbol)
            .foregroundStyle(color)
            .accessibilityHidden(true) // the row/banner text already says it
    }
    var color: Color {
        switch tone {
        case .neutral: .secondary
        case .info: .blue
        case .success: .green
        case .warning: .orange
        case .critical: .red
        }
    }
}

struct BannerView: View {
    let banner: Banner
    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            ToneIcon(tone: banner.tone)
            Text(banner.text).fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .padding(10)
        .background(.quaternary, in: RoundedRectangle(cornerRadius: 8))
        .accessibilityElement(children: .combine)
        .accessibilityLabel(banner.text)
        .accessibilityAddTraits(banner.tone == .critical ? .isHeader : [])
    }
}

struct RowView: View {
    let row: Row
    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            ToneIcon(tone: row.tone)
            VStack(alignment: .leading, spacing: 2) {
                Text(row.title).font(.body)
                if let d = row.detail { Text(d).font(.callout).foregroundStyle(.secondary).textSelection(.enabled) }
            }
            Spacer(minLength: 8)
            if let b = row.badge { Text(b).font(.caption).padding(.horizontal, 6).padding(.vertical, 2)
                .background(.quaternary, in: Capsule()) }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(row.accessibilityLabel)
    }
}

/// The generic screen: banners, body by state, action bar with confirmation and CLI hand-off sheets.
public struct ScreenView<Header: View>: View {
    let presentation: ScreenPresentation
    let footer: String?
    let header: Header
    let perform: (ActionItem) async -> Void
    @State private var confirming: ActionItem?
    @State private var handoff: ActionItem?

    public init(presentation: ScreenPresentation, footer: String? = nil, @ViewBuilder header: () -> Header,
                perform: @escaping (ActionItem) async -> Void) {
        self.presentation = presentation; self.footer = footer; self.header = header(); self.perform = perform
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(presentation.title).font(.title2).bold().accessibilityAddTraits(.isHeader)
            ForEach(presentation.banners) { BannerView(banner: $0) }
            header
            bodyView.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            if let footer { Text(footer).font(.callout).textSelection(.enabled) }
            actionBar
        }
        .padding()
        .confirmationDialog(confirming?.title ?? "", isPresented: Binding(get: { confirming != nil }, set: { if !$0 { confirming = nil } }),
                            presenting: confirming) { action in
            // Destructive and never the Return default; Cancel is the default (review Minor 5).
            Button(action.title, role: .destructive) { Task { await perform(action) } }
            Button("Cancel", role: .cancel) {}.keyboardShortcut(.defaultAction)
        } message: { action in
            if case .confirmInApp(let changes) = action.kind {
                Text((["This will:"] + changes.map { "• \($0)" } + ["Terminal: \(action.cli)"]).joined(separator: "\n"))
            }
        }
        .sheet(item: $handoff) { action in HandoffSheet(action: action) { handoff = nil } }
    }

    @ViewBuilder var bodyView: some View {
        switch presentation.body {
        case .loading(let s):
            ProgressView(s).accessibilityLabel(s)
        case .empty(let t, let m):
            ContentUnavailableView(t, systemImage: "tray", description: Text(m))
        case .error(let t, let m, let cli):
            ContentUnavailableView { Label(t, systemImage: "exclamationmark.triangle") }
                description: { Text(m) } actions: { Text("Terminal: \(cli)").font(.callout.monospaced()).textSelection(.enabled) }
        case .offline(let m, let cli):
            ContentUnavailableView { Label("AI Hub offline", systemImage: "bolt.horizontal.circle") }
                description: { Text(m) } actions: { Text("Terminal: \(cli)").font(.callout.monospaced()).textSelection(.enabled) }
        case .content(let sections):
            List {
                ForEach(sections) { s in
                    SwiftUI.Section(s.title) { ForEach(s.rows) { RowView(row: $0) } }
                }
            }
            .accessibilityElement(children: .contain)
        }
    }

    func trigger(_ action: ActionItem) {
        switch action.kind {
        case .readOnly: Task { await perform(action) }
        case .confirmInApp: confirming = action
        case .cliHandoff: handoff = action
        }
    }

    func hint(_ action: ActionItem) -> String {
        action.enabled ? "Also available in Terminal as \(action.cli)" : (action.disabledReason ?? "")
    }

    /// Ungrouped actions are buttons; grouped ones (per-file, per-snapshot, per-alert) sit in one menu per group,
    /// so the bar stays short for VoiceOver and Full Keyboard Access (review Minor 5).
    var actionBar: some View {
        let groups = presentation.actions.compactMap(\.group).reduce(into: [String]()) { if !$0.contains($1) { $0.append($1) } }
        return HStack {
            ForEach(presentation.actions.filter { $0.group == nil }) { action in
                Button(action.title) { trigger(action) }
                    .disabled(!action.enabled)
                    .help(action.enabled ? "Terminal: \(action.cli)" : (action.disabledReason ?? ""))
                    .accessibilityLabel(action.accessibilityLabel ?? action.title)
                    .accessibilityHint(hint(action))
            }
            ForEach(groups, id: \.self) { group in
                Menu(group) {
                    ForEach(presentation.actions.filter { $0.group == group }) { action in
                        Button(action.title) { trigger(action) }
                            .disabled(!action.enabled)
                            .accessibilityLabel(action.accessibilityLabel ?? action.title)
                            .accessibilityHint(hint(action))
                    }
                }
                .fixedSize()
            }
            Spacer(minLength: 0)
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Actions")
    }
}

extension ScreenView where Header == EmptyView {
    public init(presentation: ScreenPresentation, footer: String? = nil, perform: @escaping (ActionItem) async -> Void) {
        self.init(presentation: presentation, footer: footer, header: { EmptyView() }, perform: perform)
    }
}

/// Human-only operations: exactly what will change, the command the app built, a Copy button. No "Approve" button.
/// When the request could not be verified there is no command and nothing to copy.
struct HandoffSheet: View {
    let action: ActionItem
    let dismiss: () -> Void
    @State private var copied = false
    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(action.title).font(.headline).accessibilityAddTraits(.isHeader)
            if case .cliHandoff(let changes, let command) = action.kind {
                Text("What will change").font(.subheadline).bold()
                ForEach(changes, id: \.self) { Text("• \($0)").textSelection(.enabled) }
                if let command {
                    Text("Run in Terminal").font(.subheadline).bold()
                    Text(command).font(.body.monospaced()).textSelection(.enabled)
                        .accessibilityLabel("Command: \(command)")
                    if let note = TerminalCommand.notShippedNote(forCommand: command) {
                        Text(note).font(.callout).foregroundStyle(.secondary)
                    }
                    if copied { Text("Copied.").font(.callout).foregroundStyle(.secondary) }
                } else {
                    Text("This request cannot be verified, so no command is offered.").font(.subheadline).bold()
                }
                HStack {
                    Spacer()
                    if let command {
                        Button("Copy command") {
                            NSPasteboard.general.clearContents()
                            NSPasteboard.general.setString(command, forType: .string)
                            copied = true
                            AccessibilityNotification.Announcement("Command copied").post()
                        }
                    }
                    Button("Close", action: dismiss).keyboardShortcut(.cancelAction)
                }
            }
        }
        .padding()
        .frame(minWidth: 420)
    }
}

// MARK: Screens

public enum Screen: String, CaseIterable, Identifiable, Sendable {
    case status, takeOver, search, timeline, restore, approvals, restricted, disk, alerts
    public var id: String { rawValue }
    public var title: String {
        switch self {
        case .status: "Status & Health"
        case .takeOver: "Take Over"
        case .search: "Search"
        case .timeline: "Timeline"
        case .restore: "Restore"
        case .approvals: "Approvals"
        case .restricted: "Restricted Projects"
        case .disk: "Disk & Quota"
        case .alerts: "Alerts"
        }
    }
    public var symbol: String {
        switch self {
        case .status: "heart.text.square"
        case .takeOver: "arrow.triangle.swap"
        case .search: "magnifyingglass"
        case .timeline: "clock.arrow.circlepath"
        case .restore: "clock.badge.checkmark"
        case .approvals: "checkmark.seal"
        case .restricted: "lock.shield"
        case .disk: "externaldrive"
        case .alerts: "bell"
        }
    }
}

/// Holds one model per screen so state survives sidebar navigation.
@MainActor @Observable
public final class AppModels {
    public let hub: HubStore
    public let status: StatusModel, search: SearchModel, timeline: TimelineModel, takeOver: TakeOverModel
    public let restore: RestoreModel, approvals: ApprovalsModel, restricted: RestrictedModel, disk: DiskModel, alerts: AlertsModel
    /// Set by the menu-bar popover ("Take over…", "Alerts"); the window's sidebar follows it.
    public var requestedScreen: Screen? = nil

    public init(client: HubClient, humanPath: HumanPath? = nil, now: @escaping @MainActor () -> Date = { Date() },
                copyToClipboard: @escaping @MainActor (String) -> Void = { _ in }) {
        hub = HubStore(client: client)
        status = StatusModel(hub: hub); search = SearchModel(hub: hub); timeline = TimelineModel(hub: hub)
        takeOver = TakeOverModel(hub: hub, copyToClipboard: copyToClipboard)
        restore = RestoreModel(hub: hub, humanPath: humanPath, now: now); approvals = ApprovalsModel(hub: hub)
        restricted = RestrictedModel(hub: hub); disk = DiskModel(hub: hub); alerts = AlertsModel(hub: hub)
    }

    /// Status first, then the worktree list (scoped screens need a selection), then the screen's own data.
    public func load(_ screen: Screen) async {
        await hub.refresh()
        if case .loading = hub.worktrees { await hub.refreshWorktrees() }
        switch screen {
        case .status: await status.load()
        case .takeOver: await takeOver.load()
        case .search: break
        case .timeline: await timeline.load()
        case .restore: await restore.load()
        case .approvals: await approvals.load()
        case .restricted: await restricted.load()
        case .disk: await disk.load()
        case .alerts: await alerts.load()
        }
        await hub.refreshCaller()
    }
}

public struct ScreenHost: View {
    let screen: Screen
    let models: AppModels

    public init(screen: Screen, models: AppModels) { self.screen = screen; self.models = models }

    public var body: some View {
        content.task(id: "\(screen.rawValue)|\(models.hub.selectedWorktree ?? "")") { await models.load(screen) }
    }

    @ViewBuilder var content: some View {
        switch screen {
        case .status: ScreenView(presentation: models.status.presentation) { await models.status.perform($0) }
        case .takeOver: ScreenView(presentation: models.takeOver.presentation) { await models.takeOver.perform($0) }
        case .search:
            ScreenView(presentation: models.search.presentation, header: { SearchField(model: models.search) }) {
                await models.search.perform($0)
            }
        case .timeline:
            ScreenView(presentation: models.timeline.presentation, footer: models.timeline.explanation) { await models.timeline.perform($0) }
        case .restore: ScreenView(presentation: models.restore.presentation) { await models.restore.perform($0) }
        case .approvals: ScreenView(presentation: models.approvals.presentation) { await models.approvals.perform($0) }
        case .restricted: ScreenView(presentation: models.restricted.presentation) { await models.restricted.perform($0) }
        case .disk: ScreenView(presentation: models.disk.presentation) { await models.disk.perform($0) }
        case .alerts: ScreenView(presentation: models.alerts.presentation) { await models.alerts.perform($0) }
        }
    }
}

struct SearchField: View {
    @Bindable var model: SearchModel
    var body: some View {
        TextField("Search history", text: $model.query)
            .textFieldStyle(.roundedBorder)
            .onSubmit { Task { await model.search() } }
            .accessibilityLabel("Search history")
    }
}

/// The worktree every scoped request names (review C2). Fed by `worktree_status`.
public struct WorktreePicker: View {
    @Bindable var hub: HubStore
    public init(hub: HubStore) { self.hub = hub }
    public var body: some View {
        let list = hub.worktrees.value?.worktrees ?? []
        Picker("Worktree", selection: $hub.selectedWorktree) {
            if list.isEmpty { Text("No worktrees visible").tag(String?.none) }
            ForEach(list, id: \.path) { w in
                Text("\((w.path as NSString).lastPathComponent)\(w.branch.map { " · \($0)" } ?? "")").tag(Optional(w.path))
            }
        }
        .disabled(list.isEmpty)
        .help(list.isEmpty ? "AI Hub shows this app no worktrees yet" : "Every request from this app names this worktree")
        .accessibilityLabel("Worktree")
    }
}

/// Main window: sidebar of screens.
public struct RootView: View {
    @Bindable var models: AppModels
    @State private var selection: Screen? = .status

    public init(models: AppModels) { self.models = models }

    public var body: some View {
        NavigationSplitView {
            List(Screen.allCases, selection: $selection) { s in
                Label(s.title, systemImage: s.symbol).tag(s)
            }
            .navigationSplitViewColumnWidth(min: 180, ideal: 200)
        } detail: {
            ScreenHost(screen: selection ?? .status, models: models)
                .toolbar { ToolbarItem(placement: .automatic) { WorktreePicker(hub: models.hub) } }
        }
        .frame(minWidth: 760, minHeight: 480)
        .onChange(of: models.requestedScreen, initial: true) { _, new in
            if let new { selection = new; models.requestedScreen = nil }
        }
    }
}

/// Menu-bar popover: glance at status and jump to a screen. Keyboard: ⌘O opens the window.
public struct MenuBarContent: View {
    let models: AppModels
    let openWindow: (Screen) -> Void

    public init(models: AppModels, openWindow: @escaping (Screen) -> Void) { self.models = models; self.openWindow = openWindow }

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label(models.status.icon.accessibilityLabel, systemImage: models.status.icon.symbol)
                .font(.headline)
            WorktreePicker(hub: models.hub)
            ForEach(models.status.presentation.banners) { BannerView(banner: $0) }
            Divider()
            Button("Take over…") { openWindow(.takeOver) }
            Button("Search…") { openWindow(.search) }
            Button("Alerts") { openWindow(.alerts) }
            Divider()
            Button("Open AI Hub") { openWindow(.status) }.keyboardShortcut("o")
            Button("Quit AI Hub app") { NSApp.terminate(nil) }.keyboardShortcut("q")
                .help("Quits this app only; the daemon keeps running")
        }
        .padding(12)
        .frame(width: 320)
        .task { await models.load(.status) }
    }
}
