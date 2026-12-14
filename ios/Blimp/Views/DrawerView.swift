// The drawer from the left. Down its left side, the projects in a column: two letters each, with the mark of the
// session there that needs you most. A tap shows that project's inbox behind the drawer and its sessions in it, and
// the drawer stays open; press and hold one to hide it. At the column's foot, + (open a folder on the computer as a
// project, FolderBrowserView), Feed (while the feed is on, with a dot while it has cards not seen) and Settings. Above
// the projects, while the assistant runs, its blimp icon with its mark opens its chat.
// Beside it the project's name, New session (the inbox's box, ready to type into), its running sessions, the
// project's browser tabs (a dot on ones a session opened, dimmed while one sleeps; a tap opens one full screen, waking
// it first if it sleeps; New Tab opens one, a swipe right closes one), then its past conversations folded under
// Earlier (each newest activity first, with its mark, and under its title its branch, jobs and handoff). A tap opens
// one; a swipe right on a row or press and hold has its actions (Stop, Mark read, End; Resume a past one). It follows
// the finger: a swipe right in the chat pulls it out (HomeView's `pull`), a swipe left anywhere on it or beside it
// pushes it back, and letting go settles it open or closed by where it is and how fast it went. A tap beside it
// closes it too.
import BlimpKit
import SwiftUI

struct DrawerView: View {
    @Binding var open: Bool
    /// How far a swipe in the chat that's opening it has gone (HomeView), nil while there's none.
    let pull: CGFloat?
    /// The project shown, and the ones the strip lists.
    let dir: String?
    let projects: [ProjectChoice]
    /// Shows a project's inbox behind the drawer, which stays open with its sessions.
    let onProject: (String) -> Void
    /// Hides a project from the strip (press and hold its icon).
    let onHide: (String) -> Void
    /// Opens the folder browser (+ at the column's foot, or the button when there's no project yet).
    let onOpenFolder: () -> Void
    let rows: [DrawerRow]
    /// The row of what the chat shows.
    let selected: String?
    let onPick: (DrawerRow) -> Void
    /// Opens the box that starts a session in this project.
    let onNewSession: () -> Void
    let onSettings: () -> Void
    /// Opens the feed (FeedView).
    let onFeed: () -> Void
    /// Opens the assistant's chat (its icon at the top of the strip).
    let onAssistant: () -> Void
    let actions: RowActions
    /// Opens a session: the one a row's Resume started.
    let onOpen: (String) -> Void
    /// The project's server browser tabs.
    let tabs: [BrowserTab]
    let onTab: (BrowserTab) -> Void
    let onNewTab: () -> Void
    let onCloseTab: (BrowserTab) -> Void
    var channels: [Channel]? = nil
    var selectedChannelId: String = Channels.generalId
    var channelBadges: [String: ChannelBadges] = [:]
    var sessionsByChannel: [String: [ChannelLiveSession]] = [:]
    var activeSessionName: String? = nil
    var onSelectChannel: (String) -> Void = { _ in }
    var onOpenSession: (Session, String) -> Void = { _, _ in }
    var onNewSessionInChannel: (String) -> Void = { _ in }
    var onTogglePinSession: (Session) -> Void = { _ in }
    var onMoveSessionToChannel: (Session, String) -> Void = { _, _ in }
    var onCreateChannel: @MainActor (String) async throws -> Void = { _ in }
    var onRenameChannel: @MainActor (Channel, String) async throws -> Void = { _, _ in }
    var onDeleteChannel: @MainActor (Channel) async throws -> Void = { _ in }
    @Environment(Store.self) private var store
    /// Earlier folds away (folded at first), as on the Mac; kept on this phone.
    @AppStorage("drawerEarlierOpen") private var earlierOpen = false
    /// Collapsed channel keys (`"<dir>\n<channelId>"`) stored as a JSON array; expanded by default.
    @AppStorage("drawerCollapsedChannels") private var collapsedChannelsData: String = "[]"
    /// A swipe left that's pushing it back: how far it has gone (at most 0), nil while there's none.
    @State private var push: CGFloat?
    /// Whether the swipe going on is sideways (decided once, at its start), so scrolling the list never moves it.
    @State private var sideways: Bool?
    /// The strip's order, read as the drawer comes out (Strip.held), so an icon never moves under a finger.
    @State private var order: [String] = []
    @State private var showCreateChannel = false
    @State private var newChannelName = ""
    @State private var renamingChannel: Channel?
    @State private var renameChannelName = ""
    @State private var deletingChannel: Channel?
    @State private var channelBusy = false
    @State private var channelErrorTitle = "Channel error"
    @State private var channelErrorMessage: String?

    var body: some View {
        GeometryReader { geo in
            let width = min(geo.size.width * 0.84, 340)
            // How far out it is, 0 (closed) to width (open): where the finger has it while one moves it.
            let out = pull.map { min(width, max(0, $0)) } ?? (open ? min(width, max(0, width + (push ?? 0))) : 0)
            let still = pull == nil && push == nil
            ZStack(alignment: .leading) {
                // Closed, it isn't there at all, not only off screen: VoiceOver and the tests would still find it.
                // While a swipe pulls it out it is, following the finger.
                if open || pull != nil {
                    Color.black.opacity(0.3 * out / width)
                        .ignoresSafeArea()
                        .onTapGesture { open = false }
                        .accessibilityHidden(true)
                        .transition(.opacity)
                    panel
                        .frame(width: width)
                        .background(Brand.workspace.ignoresSafeArea())
                        .offset(x: out - width)
                        .transition(.move(edge: .leading))
                }
            }
            .simultaneousGesture(closing(width: width), including: open ? .all : .none)
            .allowsHitTesting(open)
            .animation(.snappy, value: open)
            .animation(.snappy, value: still)
            .onChange(of: dir) { _, _ in
                showCreateChannel = false
                newChannelName = ""
                renamingChannel = nil
                renameChannelName = ""
                deletingChannel = nil
            }
            .alert("New channel", isPresented: $showCreateChannel) {
                TextField("channel-name", text: $newChannelName)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                Button("Create") { submitCreateChannel() }
                    .disabled(channelBusy || newChannelName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                Button("Cancel", role: .cancel) { newChannelName = "" }
            } message: {
                Text("Create a channel in \(dir.map(Drawer.name(of:)) ?? "this workspace").")
            }
            .alert(
                "Rename #\(renamingChannel?.name ?? "")",
                isPresented: Binding(get: { renamingChannel != nil }, set: { if !$0 { renamingChannel = nil } }),
                presenting: renamingChannel
            ) { channel in
                TextField("channel-name", text: $renameChannelName)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                Button("Save") { submitRenameChannel(channel) }
                    .disabled(channelBusy || renameChannelName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                Button("Cancel", role: .cancel) { renamingChannel = nil }
            }
            .alert(
                "Delete #\(deletingChannel?.name ?? "")?",
                isPresented: Binding(get: { deletingChannel != nil }, set: { if !$0 { deletingChannel = nil } }),
                presenting: deletingChannel
            ) { channel in
                Button("Delete", role: .destructive) { submitDeleteChannel(channel) }
                    .disabled(channelBusy)
                Button("Cancel", role: .cancel) { deletingChannel = nil }
            } message: { channel in
                Text("Threads and bot posts in #\(channel.name) will move to #general, and scheduled jobs in this channel will be deleted.")
            }
            .plainAlert(channelErrorTitle, message: $channelErrorMessage)
        }
    }

    private func closing(width: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: 10, coordinateSpace: .global)
            .onChanged { v in
                if sideways == nil {
                    sideways = abs(v.translation.width) > abs(v.translation.height)
                }
                if sideways == true { push = min(0, v.translation.width) }
            }
            .onEnded { v in
                defer { sideways = nil }
                guard sideways == true else { return }
                // Let go past a third of the way, or flung left: it closes; else back open.
                let close = v.translation.width < -width / 3 || v.predictedEndTranslation.width < -width * 0.6
                withAnimation(.snappy) {
                    if close { open = false }
                    push = nil
                }
            }
    }

    private var panel: some View {
        HStack(spacing: 0) {
            strip.background(Brand.sidebar.ignoresSafeArea())
            VStack(alignment: .leading, spacing: 0) {
                header.padding(.horizontal).padding(.top, 12).padding(.bottom, 8)
                if dir == nil {
                    empty
                } else if let channels {
                    channelsList(channels)
                } else {
                    newSession.padding(.horizontal).padding(.bottom, 8)
                    list
                }
            }
        }
        .onAppear { order = projects.map(\.dir) }
        .accessibilityAddTraits(.isModal)
    }

    private var list: some View {
        List {
            if rows.isEmpty {
                Text("No sessions here yet.")
                    .foregroundStyle(.secondary)
                    .listRowSeparator(.hidden)
                    .listRowBackground(Color.clear)
            }
            if !active.isEmpty {
                Section("Active") { ForEach(active) { rowButton($0) } }
            }
            Section("Browser") {
                browserRows
            }
            if !past.isEmpty {
                Section {
                    // A row, not the section's header: a header doesn't reliably take taps.
                    Button { earlierOpen.toggle() } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "chevron.right").font(.caption2.weight(.bold)).rotationEffect(.degrees(earlierOpen ? 90 : 0))
                            Text("Earlier")
                            Text("\(past.count)").foregroundStyle(.tertiary)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .foregroundStyle(.secondary)
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
                    .accessibilityLabel(earlierOpen ? "Earlier, \(past.count), open" : "Earlier, \(past.count), folded")
                    .accessibilityIdentifier("drawerEarlier")
                    if earlierOpen { ForEach(past) { rowButton($0) } }
                }
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
    }

    @ViewBuilder private var browserRows: some View {
        ForEach(tabs) { tabRow($0) }
        Button(action: onNewTab) {
            Label("New Tab", systemImage: "plus").frame(maxWidth: .infinity, alignment: .leading)
        }
        .foregroundStyle(.secondary)
        .listRowBackground(Color.clear)
        .accessibilityIdentifier("drawerNewTab")
    }

    private var collapsedKeys: Set<String> {
        guard let data = collapsedChannelsData.data(using: .utf8),
              let list = try? JSONDecoder().decode([String].self, from: data) else {
            return []
        }
        return Set(list)
    }

    private func collapseKey(_ channelId: String) -> String {
        "\(dir ?? "")\n\(channelId)"
    }

    private func toggleCollapsed(_ channelId: String) {
        var keys = collapsedKeys
        let key = collapseKey(channelId)
        if keys.contains(key) {
            keys.remove(key)
        } else {
            keys.insert(key)
        }
        if let data = try? JSONEncoder().encode(Array(keys).sorted()),
           let json = String(data: data, encoding: .utf8) {
            collapsedChannelsData = json
        }
    }

    private func channelsList(_ channels: [Channel]) -> some View {
        List {
            Section("Channels") {
                ForEach(channels) { ch in
                    let chSessions = sessionsByChannel[ch.id] ?? []
                    let hasSessions = !chSessions.isEmpty
                    let isCollapsed = hasSessions && collapsedKeys.contains(collapseKey(ch.id))
                    channelRow(ch, sessions: chSessions, isCollapsed: isCollapsed)
                    if hasSessions && !isCollapsed {
                        ForEach(chSessions) { item in
                            nestedSessionRow(item, channels: channels)
                        }
                    }
                }
                Button {
                    newChannelName = ""
                    showCreateChannel = true
                } label: {
                    Label("New channel", systemImage: "plus")
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .foregroundStyle(.secondary)
                .listRowSeparator(.hidden)
                .listRowBackground(Color.clear)
                .disabled(channelBusy)
                .accessibilityIdentifier("drawerNewChannel")
            }
            Section("Browser") {
                browserRows
            }
        }
        .listStyle(.plain)
        .scrollContentBackground(.hidden)
    }

    private func channelRow(_ ch: Channel, sessions: [ChannelLiveSession], isCollapsed: Bool) -> some View {
        let hasSessions = !sessions.isEmpty
        let expandedWithSessions = hasSessions && !isCollapsed
        let hasActiveLive = activeSessionName.map { name in
            sessions.contains { $0.session.name == name }
        } ?? false
        let channelIsSelected = hasActiveLive ? isCollapsed : (activeSessionName == nil && ch.id == selectedChannelId)
        let isCustom = ch.id != Channels.generalId
        let badges = channelBadges[ch.id] ?? ChannelBadges()
        let shownWaiting = expandedWithSessions ? badges.channelWaiting : badges.waiting
        let shownUnread = expandedWithSessions ? (badges.channelUnread || badges.botAlert) : (badges.unread || badges.botAlert)
        let shownActiveCount = isCollapsed && badges.activeCount > 0 ? badges.activeCount : 0

        return HStack(spacing: 4) {
            if hasSessions {
                Button {
                    toggleCollapsed(ch.id)
                } label: {
                    Image(systemName: "chevron.down")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .rotationEffect(.degrees(isCollapsed ? -90 : 0))
                        .frame(width: 20, height: 28)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(isCollapsed ? "Expand #\(ch.name)" : "Collapse #\(ch.name)")
                .accessibilityIdentifier("channelToggle-" + ch.id)
            } else {
                Color.clear.frame(width: 20, height: 1)
            }

            Button {
                onSelectChannel(ch.id)
                open = false
            } label: {
                HStack(spacing: 6) {
                    Text("#")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(channelIsSelected ? .primary : .secondary)
                    Text(ch.name)
                        .font(.subheadline.weight(channelIsSelected ? .semibold : .medium))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    if shownWaiting {
                        Image(systemName: "questionmark")
                            .font(.caption.weight(.heavy))
                            .foregroundStyle(Brand.waiting)
                            .accessibilityHidden(true)
                    }
                    if shownUnread {
                        Circle()
                            .fill(.blue)
                            .frame(width: 8, height: 8)
                            .accessibilityHidden(true)
                    }
                    if shownActiveCount > 0 {
                        Text("\(shownActiveCount)")
                            .font(.caption2.weight(.semibold).monospacedDigit())
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(.quaternary, in: Capsule())
                            .accessibilityHidden(true)
                    }
                }
                .frame(maxWidth: .infinity, minHeight: 28, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Self.channelLabel(
                ch,
                waiting: shownWaiting,
                unread: shownUnread,
                botAlert: badges.botAlert,
                activeCount: shownActiveCount
            ))
            .accessibilityAddTraits(channelIsSelected ? .isSelected : [])
            .accessibilityIdentifier("channel-" + ch.id)

            Button {
                onNewSessionInChannel(ch.id)
                open = false
            } label: {
                Image(systemName: "plus")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .frame(width: 26, height: 28)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("New session in #\(ch.name)")
            .accessibilityIdentifier("channelNewSession-" + ch.id)
        }
        .foregroundStyle(.primary)
        .listRowInsets(EdgeInsets(top: 6, leading: 12, bottom: 6, trailing: 12))
        .listRowSeparator(.hidden)
        .listRowBackground(
            RoundedRectangle(cornerRadius: 12)
                .fill(channelIsSelected ? Brand.selection : Color.clear)
                .padding(.horizontal, 8)
        )
        .swipeActions(edge: .leading, allowsFullSwipe: false) {
            if isCustom {
                Button("Delete", systemImage: "trash", role: .destructive) {
                    deletingChannel = ch
                }
                Button("Rename", systemImage: "pencil") {
                    renameChannelName = ch.name
                    renamingChannel = ch
                }
                .tint(.blue)
            }
        }
        .contextMenu {
            Button("New session in #\(ch.name)", systemImage: "square.and.pencil") {
                onNewSessionInChannel(ch.id)
                open = false
            }
            if isCustom {
                Divider()
                Button("Rename", systemImage: "pencil") {
                    renameChannelName = ch.name
                    renamingChannel = ch
                }
                Button("Delete", systemImage: "trash", role: .destructive) {
                    deletingChannel = ch
                }
            }
        }
    }

    private func nestedSessionRow(_ item: ChannelLiveSession, channels: [Channel]) -> some View {
        let session = item.session
        let isSelected = activeSessionName == session.name
        let isWaiting = session.state == .waiting
        let waitSummary = isWaiting ? Channels.waitingSummary(session) : nil
        let waitAttributed = waitSummary.map(Inline.summary)
        let waitPlain = waitAttributed.map { String($0.characters) }

        return Button {
            onOpenSession(session, item.channelId)
            open = false
        } label: {
            HStack(alignment: isWaiting ? .top : .center, spacing: 8) {
                nestedSessionMark(session.mark)
                    .padding(.top, isWaiting ? 2 : 0)
                VStack(alignment: .leading, spacing: 2) {
                    Text(item.title)
                        .font(.subheadline.weight(isSelected || session.unread == true ? .semibold : .regular))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                    if let waitAttributed {
                        Text(waitAttributed)
                            .font(.caption)
                            .foregroundStyle(Brand.waiting)
                            .lineLimit(1)
                    }
                }
                Spacer(minLength: 0)
            }
            .padding(.leading, 10)
            .overlay(alignment: .leading) {
                Rectangle()
                    .fill(Color(.separator).opacity(0.6))
                    .frame(width: 1.5)
            }
            .padding(.leading, 27)
            .frame(maxWidth: .infinity, minHeight: 24, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .foregroundStyle(.primary)
        .listRowInsets(EdgeInsets(top: 5, leading: 12, bottom: 5, trailing: 12))
        .listRowSeparator(.hidden)
        .listRowBackground(
            RoundedRectangle(cornerRadius: 12)
                .fill(isSelected ? Brand.selection : Color.clear)
                .padding(.horizontal, 8)
        )
        .accessibilityLabel(Self.nestedSessionLabel(item, waitingDetail: waitPlain))
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .accessibilityIdentifier("drawerSession-" + session.name)
        .swipeActions(edge: .leading, allowsFullSwipe: false) {
            if session.state == .working && session.isChatCapable {
                Button("Stop", systemImage: "stop.fill") {
                    Task { await actions.stop(session, api: store.api) }
                }
                .tint(.red)
            }
            if session.unread == true, let sid = session.sessionId {
                Button("Mark read", systemImage: "envelope.open") {
                    Task { await actions.markRead(sid, api: store.api) }
                }
                .tint(.blue)
            }
            Button("End", systemImage: "xmark.circle") {
                actions.pendingEnd = session
            }
            .tint(.gray)
        }
        .contextMenu {
            if session.state == .working && session.isChatCapable {
                Button("Stop", systemImage: "stop.fill") {
                    Task { await actions.stop(session, api: store.api) }
                }
            }
            if session.unread == true, let sid = session.sessionId {
                Button("Mark read", systemImage: "envelope.open") {
                    Task { await actions.markRead(sid, api: store.api) }
                }
            }
            Button(item.pinned ? "Unpin" : "Pin", systemImage: item.pinned ? "pin.slash" : "pin") {
                onTogglePinSession(session)
            }
            if channels.count > 1 {
                Menu("Move to channel", systemImage: "arrow.right.square") {
                    ForEach(channels) { dest in
                        Button {
                            if dest.id != item.channelId {
                                onMoveSessionToChannel(session, dest.id)
                            }
                        } label: {
                            if dest.id == item.channelId {
                                Label("#\(dest.name)", systemImage: "checkmark")
                            } else {
                                Text("#\(dest.name)")
                            }
                        }
                    }
                }
            }
            Divider()
            Button("End session", systemImage: "xmark.circle", role: .destructive) {
                actions.pendingEnd = session
            }
        }
    }

    @ViewBuilder
    private func nestedSessionMark(_ mark: Mark) -> some View {
        Group {
            switch mark {
            case .asking:
                Image(systemName: "questionmark")
                    .font(.caption.weight(.heavy))
                    .foregroundStyle(Brand.waiting)
            case .unread:
                Circle()
                    .fill(.blue)
                    .frame(width: 8, height: 8)
            case .working:
                ProgressView()
                    .controlSize(.mini)
            case .none:
                Circle()
                    .fill(Color.secondary.opacity(0.45))
                    .frame(width: 7, height: 7)
            }
        }
        .frame(width: 14, height: 14)
        .accessibilityHidden(true)
    }

    private static func nestedSessionLabel(_ item: ChannelLiveSession, waitingDetail: String?) -> String {
        var parts = [item.title]
        switch item.session.mark {
        case .asking:
            parts.append("Asking you something")
        case .unread:
            parts.append("New reply")
        case .working:
            parts.append("Working")
        case .none:
            break
        }
        if let waitingDetail, !waitingDetail.isEmpty {
            parts.append(waitingDetail)
        }
        return parts.joined(separator: ", ")
    }

    private static func channelLabel(
        _ ch: Channel,
        waiting: Bool,
        unread: Bool,
        botAlert: Bool,
        activeCount: Int
    ) -> String {
        var parts = ["#\(ch.name)"]
        if waiting { parts.append("asking you something") }
        if unread {
            parts.append(botAlert ? "scheduled job needs attention" : "unread replies")
        }
        if activeCount > 0 { parts.append("\(activeCount) active") }
        return parts.joined(separator: ", ")
    }

    private func submitCreateChannel() {
        let trimmed = newChannelName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !channelBusy else { return }
        channelBusy = true
        Task {
            defer { channelBusy = false }
            do {
                try await onCreateChannel(trimmed)
                newChannelName = ""
                open = false
            } catch {
                channelErrorTitle = "Couldn't create channel"
                channelErrorMessage = Store.words(for: error)
            }
        }
    }

    private func submitRenameChannel(_ channel: Channel) {
        let trimmed = renameChannelName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed != channel.name, !channelBusy else {
            renamingChannel = nil
            return
        }
        channelBusy = true
        Task {
            defer { channelBusy = false }
            do {
                try await onRenameChannel(channel, trimmed)
                renamingChannel = nil
            } catch {
                channelErrorTitle = "Couldn't rename channel"
                channelErrorMessage = Store.words(for: error)
            }
        }
    }

    private func submitDeleteChannel(_ channel: Channel) {
        guard !channelBusy else { return }
        channelBusy = true
        Task {
            defer { channelBusy = false }
            do {
                try await onDeleteChannel(channel)
                deletingChannel = nil
            } catch {
                channelErrorTitle = "Couldn't delete channel"
                channelErrorMessage = Store.words(for: error)
            }
        }
    }

    /// The projects in a column down the drawer's left side, two letters each with their mark, the one shown lit; the
    /// column scrolls when they don't all fit. Above it, while the assistant runs, the assistant's icon and a thin line.
    /// Its foot, always in sight: + (open a folder), Feed (while it's on) and Settings.
    private var strip: some View {
        VStack(spacing: 0) {
            if let assistant {
                assistantIcon(assistant)
                    .padding(.top, 12)
                    .padding(.bottom, 10)
                Divider().frame(width: 40)
            }
            ScrollView {
                VStack(spacing: 10) {
                    ForEach(Strip.held(projects, order: order, shown: dir)) { stripIcon($0) }
                }
                .padding(.vertical, 12)
                .frame(maxWidth: .infinity)
            }
            .scrollIndicators(.hidden)
            .scrollBounceBehavior(.basedOnSize)
            Button(action: onOpenFolder) {
                Image(systemName: "plus")
                    .font(.title3.weight(.semibold))
                    .frame(width: 40, height: 40)
                    .overlay(RoundedRectangle(cornerRadius: 10).strokeBorder(style: StrokeStyle(lineWidth: 1.5, dash: [4, 3])))
            }
            .foregroundStyle(.secondary)
            .accessibilityLabel("Open a folder")
            .accessibilityIdentifier("drawerOpenFolder")
            .padding(.vertical, 8)
            if store.feedOn {
                Button(action: onFeed) {
                    Image(systemName: "newspaper")
                        .font(.title3)
                        .frame(width: 44, height: 44)
                        .overlay(alignment: .topTrailing) {
                            if store.feedUnseen > 0 {
                                Circle().fill(.tint).frame(width: 8, height: 8).offset(x: -6, y: 8)
                            }
                        }
                }
                .foregroundStyle(.secondary)
                .accessibilityLabel(store.feedUnseen > 0 ? "Feed, new cards" : "Feed")
                .accessibilityIdentifier("feedButton")
            }
            Button(action: onSettings) {
                Image(systemName: "gearshape").font(.title3).frame(width: 44, height: 44)
            }
            .foregroundStyle(.secondary)
            .accessibilityLabel("Settings")
            .accessibilityIdentifier("settingsButton")
            .padding(.bottom, 8)
        }
        .frame(width: 60)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("drawerStrip")
    }

    private func stripIcon(_ p: ProjectChoice) -> some View {
        let isSelected = dir.map { Channels.sameDir(p.dir, $0) } ?? false
        return Button { onProject(p.dir) } label: {
            Text(Strip.letters(p.name))
                .font(.subheadline.weight(.semibold))
                .frame(width: 40, height: 40)
                .foregroundStyle(isSelected ? Brand.workspace : Color.secondary)
                .background(isSelected ? Color.primary : Color.clear, in: RoundedRectangle(cornerRadius: 12))
                .overlay(alignment: .topTrailing) { MarkView(mark: p.mark).offset(x: 4, y: -4) }
        }
        .foregroundStyle(.primary)
        .accessibilityLabel(Self.label(p))
        .accessibilityAddTraits(isSelected ? .isSelected : [])
        .accessibilityIdentifier("strip-" + p.name)
        .contextMenu {
            Button("Hide \(p.name)", systemImage: "eye.slash") { onHide(p.dir) }
        }
    }

    /// The assistant's session while it runs (blimpd marks it).
    private var assistant: Session? { store.sessions.first { $0.assistant == true } }

    /// The assistant: the blimp, with its session's mark. A tap opens its chat, with the drawer closed.
    private func assistantIcon(_ s: Session) -> some View {
        Button(action: onAssistant) {
            BlimpMark(width: 30)
                .frame(width: 40, height: 40)
                .background(Color.secondary.opacity(0.12), in: RoundedRectangle(cornerRadius: 10))
                .overlay(alignment: .topTrailing) { MarkView(mark: s.mark).offset(x: 4, y: -4) }
        }
        .accessibilityLabel(Self.assistantLabel(s.mark))
        .accessibilityIdentifier("assistantIcon")
    }

    /// "Assistant, asking you something", "Assistant, new reply", "Assistant".
    private static func assistantLabel(_ mark: Mark) -> String {
        switch mark {
        case .asking: "Assistant, asking you something"
        case .unread: "Assistant, new reply"
        case .working, .none: "Assistant"
        }
    }

    /// "blimp, asking you something", "mbeato, new reply", "api-server".
    private static func label(_ p: ProjectChoice) -> String {
        switch p.mark {
        case .asking: "\(p.name), asking you something"
        case .unread: "\(p.name), new reply"
        case .working, .none: p.name
        }
    }

    /// The project's name.
    private var header: some View {
        Text(dir.map(Drawer.name(of:)) ?? "Projects")
            .font(.title3.bold())
            .lineLimit(1)
            .accessibilityIdentifier("drawerProject")
    }

    /// New session: the project's inbox, its box ready to type into.
    private var newSession: some View {
        Button(action: onNewSession) {
            Label("New session", systemImage: "square.and.pencil")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(.primary)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 12)
                .frame(minHeight: 44)
                .background(Brand.sidebar, in: RoundedRectangle(cornerRadius: 12))
        }
        .accessibilityIdentifier("drawerNewSession")
    }

    /// No project yet (a fresh blimpd): where to start.
    private var empty: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text("Open a folder on the computer to start.").foregroundStyle(.secondary)
            Button("Open a Folder", systemImage: "folder.badge.plus", action: onOpenFolder)
                .buttonStyle(.borderedProminent)
                .foregroundStyle(Color(.systemBackground))
        }
        .padding()
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    private var active: [DrawerRow] { rows.filter { if case .running = $0.item { true } else { false } } }
    private var past: [DrawerRow] { rows.filter { if case .past = $0.item { true } else { false } } }

    private func rowButton(_ row: DrawerRow) -> some View {
        Button { onPick(row) } label: { RowLabel(row: row, sessions: store.sessions) }
            .foregroundStyle(.primary)
            .listRowSeparator(.hidden)
            .listRowBackground(
                RoundedRectangle(cornerRadius: 12)
                    .fill(row.id == selected ? Brand.selection : Color.clear)
                    .padding(.horizontal, 8)
            )
            .accessibilityAddTraits(row.id == selected ? .isSelected : [])
            .accessibilityIdentifier(row.id)
            // From the left: a swipe left closes the drawer.
            .modifier(RowMenu(item: row.item, edge: .leading, actions: actions, onOpen: onOpen))
    }

    /// A browser tab: a dot if a session opened it, its title, and under it its site. Dimmed while it sleeps.
    private func tabRow(_ tab: BrowserTab) -> some View {
        Button { onTab(tab) } label: {
            HStack(spacing: 10) {
                Circle().fill(tab.openedBy == nil ? Color.clear : Color.accentColor).frame(width: 8, height: 8)
                VStack(alignment: .leading, spacing: 2) {
                    Text(tab.label).lineLimit(1)
                    Text(BrowserAddress.host(of: tab.url)).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
                Spacer(minLength: 0)
            }
            .opacity(tab.isAsleep ? 0.5 : 1)
        }
        .foregroundStyle(.primary)
        .listRowBackground(Color.clear)
        .accessibilityLabel((tab.openedBy == nil ? tab.label : "\(tab.label), opened by a session") + (tab.isAsleep ? ", asleep" : ""))
        .accessibilityIdentifier("tab-" + tab.id)
        // From the left, as the sessions' rows: a swipe left closes the drawer.
        .swipeActions(edge: .leading) {
            Button(role: .destructive) { onCloseTab(tab) } label: { Label("Close", systemImage: "xmark") }
        }
        .contextMenu {
            Button(role: .destructive) { onCloseTab(tab) } label: { Label("Close Tab", systemImage: "xmark") }
        }
    }
}

/// A row: its mark, its title (a session a handoff started has an arrow before it), and under it how long ago,
/// then its handoff, branch and jobs.
struct RowLabel: View {
    let row: DrawerRow
    /// Every running session, for a handoff's parent.
    var sessions: [Session] = []

    var body: some View {
        // Each minute, for the jobs' running time.
        TimelineView(.everyMinute) { context in
            content(now: context.date.timeIntervalSince1970 * 1000)
        }
    }

    private var session: Session? {
        if case .running(let s) = row.item { return s }
        return nil
    }

    private var marker: SessionMarker? {
        switch row.item {
        case .running(let s): s.marker
        case .past(let c): c.marker
        }
    }

    private func content(now: Double) -> some View {
        let caption = session.map { RowCaption($0, all: sessions, now: now) }
        return HStack(alignment: .top, spacing: 6) {
            MarkView(mark: row.mark)
                .padding(.top, 3)
            VStack(alignment: .leading, spacing: 4) {
                HStack(alignment: .firstTextBaseline, spacing: 5) {
                    if let continued = caption?.continued {
                        Image(systemName: "arrow.turn.down.right").font(.caption).foregroundStyle(.secondary).accessibilityLabel(continued)
                    }
                    if let marker {
                        MarkerBadge(marker: marker)
                    }
                    // two lines for a long name, rather than cut off
                    Text(row.title).font(.subheadline.weight(.semibold)).lineLimit(2)
                }
                SessionDetails(item: row.item, age: ago(ms: row.activity))
                if let text = caption?.text {
                    Text(text).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }
}
