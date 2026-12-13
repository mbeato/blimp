// The app's one screen, as chat apps have it: a project's inbox or a chat, and a drawer from the left (a swipe right
// anywhere, or ☰ on the inbox) with the projects' column (+ at its foot opens a folder on the computer), New session
// and the project's sessions, running and past. A chat's top left goes back to its project's inbox. A project opens
// to its inbox, where the box at the bottom starts a session; the drawer's New session opens it with the keyboard up.
// On any screen, a session in any project that starts waiting gives a double haptic, and away from a chat a banner
// that opens it (a chat has its own); one that finishes working gives a light tick. A row's actions (RowActions)
// live here: End's question, a failure's alert, and the new session a handoff started, which opens. A browser tab
// from the drawer opens full screen over all of it (BrowserView), and not under the lock's cover. The feed from the
// drawer's Feed button opens the same way (FeedView), and a page Claude showed, from its card in a chat (VisualView).
// The assistant's icon at the top of the strip opens its chat (its folder isn't a project, so the project stays), with
// its jobs bar (JobsBar) on top; a job opened there goes back to it. The inbox's Needs you also lists the other
// projects' sessions waiting on you (not the hidden projects'): opening one brings its project along, as a banner does.
import BlimpKit
import SwiftUI

/// What the chat shows.
enum Opened: Equatable {
    case inbox
    case session(String)
    case past(Conversation)
}

struct HomeView: View {
    @Environment(Store.self) private var store
    @Environment(\.covered) private var covered
    @Environment(\.scenePhase) private var scenePhase
    @State private var opened: Opened = .inbox
    @State private var drawer = false
    /// The server browser tab open over the chat (BrowserView), by id.
    @State private var browserTab: String?
    /// The feed, full screen over everything (FeedView), from the drawer's Feed button.
    @State private var showFeed = false
    /// A page Claude showed, full screen over everything (VisualView), from its card in a chat.
    @State private var openVisual = OpenVisual()
    /// The drawer's New session was tapped: the inbox's box takes the keyboard, and sets this back.
    @State private var newSession = false
    /// A swipe right that's pulling the drawer out: how far it has gone; nil while there's none.
    @State private var pull: CGFloat?
    /// Whether the swipe going on pulls the drawer (sideways and right, decided once at its start).
    @State private var pulling: Bool?
    /// Where the chat's sideways scrollers are, so a swipe that starts in one scrolls it and pulls no drawer.
    @State private var sideScrollers = SideScrollers()
    @State private var folders: [RecentFolder] = []
    /// The projects hidden from the strip (blimpd keeps the list), fetched again as the drawer opens.
    @State private var hidden: Set<String> = []
    /// Each project's past conversations, kept while another one shows, and fetched again as below.
    @State private var earlierBy: [String: [Conversation]] = [:]
    @State private var showSettings = false
    /// The drawer's +: the folder browser (FolderBrowserView), over the drawer.
    @State private var showFolders = false
    @State private var actions = RowActions()
    /// Each session's last title, for one that has ended.
    @State private var titles: [String: String] = [:]
    /// What the last session list said each one was doing, for the banner and the haptics.
    @State private var lastStates: [String: SessionState] = [:]
    @State private var banner: HomeBanner?
    @State private var waitingTicks = 0
    @State private var doneTicks = 0
    /// When the app last went to the background (ms), kept for the next launch; 0: not yet.
    @AppStorage("inboxLeftAt") private var leftAt: Double = 0
    /// Back after a while away: when it left. nil otherwise, and once a session opens.
    @State private var away: Double?
    /// The chat on screen is a job opened from the assistant's jobs bar: its back arrow goes back to the assistant.
    @State private var fromAssistant = false
    /// Active channel sheet presented from the top bar or thread context menus (replaced by Task 6 sheets).
    @State private var channelSheet: ChannelSheetKind?

    var body: some View {
        NavigationStack {
            chat
                .navigationBarTitleDisplayMode(.inline)
                .toolbar { toolbar }
                .safeAreaInset(edge: .top, spacing: 0) { ConnectionBar() }
                .overlay(alignment: .top) {
                    if let banner {
                        HomeBannerView(banner: banner) { show(.session(banner.name)) }
                            .transition(.move(edge: .top).combined(with: .opacity))
                    }
                }
                .animation(.snappy, value: banner)
        }
        // A swipe right anywhere pulls the drawer out, following the finger: one that starts mostly sideways, so
        // scrolling the chat never does. Let go past 120 points, or flung right: it opens; else back closed. While
        // the drawer is open this does nothing: a swipe on it closes it (DrawerView). Nor does one that starts in
        // something that scrolls sideways (a code box, the reply chips): it scrolls that instead, as this runs
        // while a scroll view in the chat scrolls too. Nor one in the message box: a hold and drag there moves the
        // caret. The keyboard goes as the drawer starts to come out.
        .simultaneousGesture(
            DragGesture(minimumDistance: 10, coordinateSpace: .global)
                .onChanged { v in
                    if drawer { return }
                    if pulling == nil {
                        let free = !sideScrollers.contain(v.startLocation)
                        pulling = free && v.translation.width > 0 && abs(v.translation.width) > abs(v.translation.height) * 1.5
                        if pulling == true { hideKeyboard() }
                    }
                    if pulling == true { pull = max(0, v.translation.width) }
                }
                .onEnded { v in
                    defer { pulling = nil }
                    guard pulling == true, !drawer else { return }
                    let open = v.translation.width > 120 || v.predictedEndTranslation.width > 260
                    withAnimation(.snappy) {
                        if open { drawer = true }
                        pull = nil
                    }
                }
        )
        .overlay {
            DrawerView(open: $drawer, pull: pull, dir: store.dir, projects: projects, onProject: pickProject, onHide: hideProject,
                       onOpenFolder: { showFolders = true },
                       rows: rows, selected: selected,
                       onPick: pick, onNewSession: startNew,
                       onSettings: { drawer = false; showSettings = true },
                       onFeed: { drawer = false; showFeed = true },
                       onAssistant: { show(.session(AssistantJobs.assistant)) },
                       actions: actions, onOpen: { show(.session($0)) },
                       tabs: store.dir.map { BrowserTab.inFolder(store.browserTabs, $0) } ?? [],
                       onTab: openTab, onNewTab: newTab, onCloseTab: closeTab,
                       channels: drawerChannels,
                       selectedChannelId: activeChannelId,
                       channelBadges: drawerChannelBadges,
                       onSelectChannel: selectChannel,
                       onCreateChannel: createChannel,
                       onRenameChannel: renameChannel,
                       onDeleteChannel: deleteChannel)
        }
        .overlay {
            if !covered, let browserTab, let tab = store.browserTabs.first(where: { $0.id == browserTab }) {
                BrowserView(tab: tab, onClose: { self.browserTab = nil }, onSend: sendToChat, onCloseTab: { closeTab(tab) })
                    .id(tab.id)
            }
        }
        .overlay {
            if !covered, showFeed {
                FeedView(onClose: { showFeed = false })
            }
        }
        .overlay {
            if !covered, let visual = openVisual.message {
                VisualView(message: visual, onClose: { openVisual.message = nil })
                    .id(visual.id)
            }
        }
        .environment(\.sideScrollers, sideScrollers)
        .environment(openVisual)
        .sheet(isPresented: $showSettings) { SettingsView() }
        .sheet(isPresented: $showFolders) {
            if let home = store.serverHome {
                FolderBrowserView(home: home, onOpen: openFolder)
            } else {
                ContentUnavailableView("Can't reach the server", systemImage: "wifi.slash")
            }
        }
        .sheet(item: $channelSheet) { kind in
            if let dir = store.dir {
                ChannelSheetPlaceholder(
                    kind: kind,
                    dir: dir,
                    channel: activeChannel(for: dir),
                    earlier: earlier,
                    actions: actions,
                    onOpenSession: { show(.session($0)) },
                    onOpenPast: { show(.past($0)) },
                    onTogglePin: { togglePin($0, dir: dir) },
                    onMoveThread: { item, targetChannelId in moveThread(item, dir: dir, to: targetChannelId) }
                )
            }
        }
        .modifier(KeepsPlace(opened: $opened, drawer: drawer))
        .endConfirmation(Binding(get: { actions.pendingEnd }, set: { actions.pendingEnd = $0 }), store: store)
        .plainAlert("Couldn't do that", message: Binding(get: { actions.failure }, set: { actions.failure = $0 }))
        .sensoryFeedback(.warning, trigger: waitingTicks)
        .sensoryFeedback(.impact(weight: .light), trigger: doneTicks)
        .task(id: store.connection == .online) {
            guard let api = store.api else { return }
            folders = (try? await api.folders()) ?? []
            hidden = Set((try? await api.hiddenFolders()) ?? [])
            if store.dir == nil { store.dir = projects.first?.dir }
        }
        // The drawer opens: the keyboard goes (☰ on the inbox), and available session kinds refresh for handoff menus.
        .onChange(of: drawer) { _, open in
            if open {
                hideKeyboard()
                store.refreshKinds()
            }
        }
        // The lock's cover is an overlay, and a sheet sits above it: close the folder browser as the cover goes on,
        // with animations off so it's gone before the app switcher's snapshot, or it shows the computer's folders.
        .onChange(of: covered) { _, c in
            guard c else { return }
            var t = Transaction()
            t.disablesAnimations = true
            withTransaction(t) { showFolders = false }
        }
        .task(id: drawer) {
            guard drawer, let api = store.api else { return }
            if let list = try? await api.hiddenFolders() { hidden = Set(list) }
            if let list = try? await api.folders() { folders = list }
        }
        // The project's past conversations: again when the drawer or the inbox opens, as its sessions start and end,
        // when scheduled AI bot threads finish, and after a Mark read here. The ones kept meanwhile show, so the
        // drawer's rows and channel cards are there as it opens.
        .task(id: EarlierKey(dir: store.dir,
                             channelId: store.channels != nil ? activeChannelId : nil,
                             drawer: drawer,
                             inbox: opened == .inbox,
                             online: store.connection == .online,
                             running: runningNamesForDir,
                             reads: actions.reads,
                             botSignature: botSignatureForDir)) {
            guard let dir = store.dir, let api = store.api else { return }
            if let list = try? await api.conversations(dir: dir) { earlierBy[dir] = list }
        }
        .task(id: banner) {
            guard banner != nil else { return }
            try? await Task.sleep(for: .seconds(4))
            if !Task.isCancelled { banner = nil }
        }
        .onChange(of: store.sessions) { _, sessions in
            // No project yet (a first launch): the most active one, once the sessions come.
            if store.dir == nil { store.dir = projects.first?.dir }
            changed(sessions)
        }
        // A tapped notification: its session's chat (or coordinator channel) once the session list has it, or
        // directly to a workspace channel for coordinator/bot notifications.
        .task(id: Push.shared.open) {
            guard let destination = Push.shared.open else { return }
            switch destination {
            case .session(let name):
                var online = 0
                while online < 40 {
                    if let s = store.sessions.first(where: { $0.name == name }) {
                        Push.shared.open = nil
                        closeOverlaysForDeepLink()
                        if let coord = s.coordinator {
                            let ws = canonicalProjectDir(coord.workspace)
                            store.dir = ws
                            store.selectChannel(coord.channelId, for: ws)
                            show(.inbox)
                            Task { await Push.clear(workspace: ws, channelId: coord.channelId) }
                        } else {
                            show(.session(name))
                        }
                        return
                    }
                    try? await Task.sleep(for: .milliseconds(250))
                    if Task.isCancelled { return }
                    if store.connection == .online { online += 1 }
                }
                Push.shared.open = nil
            case .channel(let workspace, let channelId):
                Push.shared.open = nil
                closeOverlaysForDeepLink()
                let ws = canonicalProjectDir(workspace)
                store.dir = ws
                store.selectChannel(channelId, for: ws)
                show(.inbox)
                Task { await Push.clear(workspace: ws, channelId: channelId) }
            }
        }
        // Opening a chat or viewing a channel in active foreground clears its delivered notifications.
        .task(id: ActivePushClearKey(
            active: scenePhase == .active && !covered,
            isInbox: opened == .inbox,
            hasChannels: store.channels != nil,
            dir: store.dir,
            channelId: store.channels != nil ? store.dir.map { activeChannel(for: $0).id } : nil,
            sessionName: onScreen
        )) {
            guard scenePhase == .active && !covered else { return }
            if let name = onScreen {
                await Push.clear(session: name)
            } else if opened == .inbox, store.channels != nil, let dir = store.dir {
                await Push.clear(workspace: dir, channelId: activeChannel(for: dir).id)
            }
        }
        .onAppear {
            lastStates = Arrivals.states(store.sessions)
            cameBack()
        }
        .onReturnFromBackground(cameBack)
        .onChange(of: scenePhase) { _, phase in
            if phase == .background { leftAt = Self.now() }
        }
    }

    @ViewBuilder private var chat: some View {
        switch opened {
        case .inbox:
            if let dir = store.dir {
                if store.channels != nil {
                    let channel = activeChannel(for: dir)
                    ChannelView(
                        dir: dir,
                        channel: channel,
                        earlier: earlier,
                        needs: needs,
                        botAlerts: liveBotAlerts,
                        actions: actions,
                        onOpenSession: { show(.session($0)) },
                        onOpenPast: { show(.past($0)) },
                        onJumpChannel: jumpToChannel,
                        onShowThreadsSheet: { channelSheet = .threads },
                        onShowPinsSheet: { channelSheet = .pins },
                        onShowJobsSheet: { channelSheet = .jobs },
                        onShowCoordinatorModelSheet: { channelSheet = .coordinatorModel },
                        onMoveThread: { channelSheet = .moveThread($0) },
                        onTogglePin: { togglePin($0, dir: dir) }
                    )
                    .id("\(dir)\0\(channel.id)")
                } else {
                    StartView(dir: dir, past: nil,
                              inbox: InboxView(dir: dir, inbox: Inbox(dir: dir, sessions: store.sessions, earlier: earlier), needs: needs,
                                               sessions: store.sessions, left: away, actions: actions,
                                               onPick: open, onOpen: { show(.session($0)) }),
                              takeFocus: $newSession) {
                        show(.session($0))
                    }
                    .id(dir)
                }
            } else {
                Text("No projects yet. Start Claude in a folder on the Mac first.").foregroundStyle(.secondary).padding()
            }
        case .session(let name):
            SessionView(
                name: name,
                onOpen: { show(.session($0)) },
                onTogglePin: (store.channels != nil && name != AssistantJobs.assistant) ? { session in
                    guard session.assistant != true, !session.isCoordinator else { return }
                    let ws = canonicalProjectDir(session.canonicalWorkspace)
                    togglePin(liveThreadItem(for: session, dir: ws), dir: ws)
                } : nil,
                onMoveChannel: (store.channels != nil && name != AssistantJobs.assistant) ? { session in
                    guard session.assistant != true, !session.isCoordinator else { return }
                    let ws = canonicalProjectDir(session.canonicalWorkspace)
                    if store.dir.map({ !Channels.sameDir($0, ws) }) ?? true {
                        store.dir = ws
                    }
                    channelSheet = .moveThread(liveThreadItem(for: session, dir: ws))
                } : nil
            )
            // The assistant's chat: its jobs bar on top (no job to show: none).
            .safeAreaInset(edge: .top, spacing: 0) {
                if name == AssistantJobs.assistant {
                    JobsBar(rows: AssistantJobs.rows(store.sessions)) { show(.session($0), fromAssistant: true) }
                }
            }
        case .past(let c):
            if let dir = store.dir {
                StartView(
                    dir: dir,
                    past: c,
                    onTogglePin: store.channels != nil ? {
                        togglePin(archivedThreadItem(for: c, dir: dir), dir: dir)
                    } : nil,
                    onMoveChannel: store.channels != nil ? {
                        channelSheet = .moveThread(archivedThreadItem(for: c, dir: dir))
                    } : nil
                ) {
                    show(.session($0))
                }
                .id(c.sessionId)
            }
        }
    }

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        ToolbarItem(placement: .topBarLeading) {
            if opened == .inbox {
                Button { drawer = true } label: {
                    Image(systemName: "line.3.horizontal")
                        .overlay(alignment: .topTrailing) { badge.offset(x: 5, y: -3) }
                }
                .accessibilityLabel(badgeLabel.map { "Sessions, \($0)" } ?? "Sessions")
                .accessibilityIdentifier("drawerButton")
                .accessibilityHidden(covered)
            } else {
                // In a chat: back to the thread's channel (or legacy project inbox), with the same mark; in a job opened
                // from the assistant's jobs bar, back to the assistant. A swipe right opens the drawer.
                Button {
                    if fromAssistant {
                        show(.session(AssistantJobs.assistant))
                    } else {
                        if store.channels != nil, let dir = store.dir, let ch = openedThreadChannel(for: dir) {
                            let targetDir: String
                            if case .session(let name) = opened,
                               let s = store.sessions.first(where: { $0.name == name }),
                               s.assistant != true,
                               !s.isCoordinator {
                                targetDir = canonicalProjectDir(s.canonicalWorkspace)
                                if store.dir.map({ !Channels.sameDir($0, targetDir) }) ?? true {
                                    store.dir = targetDir
                                }
                            } else {
                                targetDir = dir
                            }
                            store.selectChannel(ch.id, for: targetDir)
                        }
                        show(.inbox)
                    }
                } label: {
                    Image(systemName: "chevron.backward").font(.body.weight(.semibold))
                        .overlay(alignment: .topTrailing) { badge.offset(x: 6, y: -3) }
                }
                .accessibilityLabel(badgeLabel.map { "Back to \(backName), \($0)" } ?? "Back to \(backName)")
                .accessibilityIdentifier("inboxBack")
                .accessibilityHidden(covered)
            }
        }
        ToolbarItem(placement: .principal) { title }
        if opened == .inbox, let counts = activeChannelCounts {
            ToolbarItemGroup(placement: .topBarTrailing) {
                Button { channelSheet = .threads } label: {
                    HStack(spacing: 3) {
                        Image(systemName: "text.bubble")
                        if counts.liveThreads > 0 {
                            Text("\(counts.liveThreads)")
                                .font(.caption2.weight(.semibold))
                                .monospacedDigit()
                        }
                    }
                }
                .accessibilityLabel("Threads, \(counts.liveThreads) active")
                .accessibilityIdentifier("threadsButton")
                .accessibilityHidden(covered)

                Button { channelSheet = .pins } label: {
                    HStack(spacing: 3) {
                        Image(systemName: "pin")
                        if counts.pinned > 0 {
                            Text("\(counts.pinned)")
                                .font(.caption2.weight(.semibold))
                                .monospacedDigit()
                        }
                    }
                }
                .accessibilityLabel("Pins, \(counts.pinned) pinned")
                .accessibilityIdentifier("pinsButton")
                .accessibilityHidden(covered)

                if store.schedules != nil {
                    Button { channelSheet = .jobs } label: {
                        HStack(spacing: 3) {
                            Image(systemName: "clock")
                                .overlay(alignment: .topTrailing) {
                                    if counts.anyJobRunning {
                                        Circle()
                                            .fill(Color.accentColor)
                                            .frame(width: 6, height: 6)
                                            .offset(x: 3, y: -2)
                                    }
                                }
                            if counts.enabledJobs > 0 {
                                Text("\(counts.enabledJobs)")
                                    .font(.caption2.weight(.semibold))
                                    .monospacedDigit()
                            }
                        }
                    }
                    .accessibilityLabel(counts.anyJobRunning
                        ? "Jobs, \(counts.enabledJobs) enabled, running"
                        : "Jobs, \(counts.enabledJobs) enabled")
                    .accessibilityIdentifier("jobsButton")
                    .accessibilityHidden(covered)
                }
            }
        }
    }

    /// Keep the project under the title so the back button leaves room for long session names.
    private var title: some View {
        let isChannelTitle = opened == .inbox && store.channels != nil && store.dir != nil
        return VStack(spacing: 0) {
            if isChannelTitle, let dir = store.dir {
                let channel = activeChannel(for: dir)
                let coordSession = Channels.findChannelCoordinator(store.sessions, workspace: dir, channelId: channel.id)
                let showCoordPill = store.channels?.coordinators != nil || coordSession != nil
                HStack(spacing: 5) {
                    Text("#\(channel.name)")
                        .font(.headline)
                        .lineLimit(1)
                        .minimumScaleFactor(0.75)
                    if showCoordPill {
                        Button {
                            channelSheet = .coordinatorModel
                        } label: {
                            CoordinatorStatusPill(session: coordSession)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Coordinator: \(Channels.coordinatorStatusLabel(session: coordSession))")
                        .accessibilityIdentifier("coordinatorStatusPill")
                    }
                }
                Text(projectName)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            } else {
                // A long name (blimpd's go up to 40 characters) gets a little smaller to fit, rather than cut off.
                Text(subtitle).font(.headline).lineLimit(1).minimumScaleFactor(0.75)
                if onScreen != AssistantJobs.assistant {
                    Text(threadSubtitle).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
            }
        }
        .accessibilityElement(children: isChannelTitle ? .contain : .combine)
        .accessibilityIdentifier("screenTitle")
        .accessibilityHidden(covered)
    }

    private var projectName: String { store.dir.map(Drawer.name(of:)) ?? "blimp" }

    private var threadSubtitle: String {
        if store.channels != nil, let dir = store.dir, let ch = openedThreadChannel(for: dir) {
            return "\(projectName) · #\(ch.name)"
        }
        return projectName
    }

    /// VoiceOver names the back destination, including a job opened from the assistant or the thread's channel.
    private var backName: String {
        if fromAssistant { return "Assistant" }
        if store.channels != nil, let dir = store.dir, let ch = openedThreadChannel(for: dir) {
            return "#\(ch.name)"
        }
        return projectName
    }

    private func openedThreadChannel(for dir: String) -> Channel? {
        guard store.channels != nil else { return nil }
        switch opened {
        case .inbox:
            return activeChannel(for: dir)
        case .session(let name):
            if let s = store.sessions.first(where: { $0.name == name }), s.assistant != true, !s.isCoordinator {
                let ws = canonicalProjectDir(s.canonicalWorkspace)
                let wsChannels = Channels.channelsForWorkspace(store.channels, workspace: ws)
                let chId = Channels.sessionChannelId(s, state: store.channels, workspace: ws)
                return wsChannels.first(where: { $0.id == chId }) ?? wsChannels.first ?? Channels.generalChannel
            }
            return activeChannel(for: dir)
        case .past(let c):
            let list = Channels.channelsForWorkspace(store.channels, workspace: dir)
            let chId = Channels.convChannelId(c, state: store.channels, workspace: dir)
            return list.first(where: { $0.id == chId }) ?? list.first ?? Channels.generalChannel
        }
    }

    /// Needs you's rule (Drawer.badge), so the badge and the band agree: Needs you lists every project's waits but the
    /// hidden ones', so asking is exactly a line there that isn't on screen. Not a hidden project's sessions (but the
    /// one on screen's): nothing in the drawer would say where the mark comes from.
    private var mark: Mark {
        let visibleSessions = store.sessions.filter { s in
            let isCurrent = store.dir.map { Channels.sameDir(s.canonicalWorkspace, $0) || s.dir == $0 } ?? false
            if isCurrent { return true }
            return !hidden.contains(s.dir) && !hidden.contains { Channels.sameDir($0, s.canonicalWorkspace) }
        }
        let base = Drawer.badge(visibleSessions, needs: needs, onScreen: effectiveOnScreen)
        if base != .none { return base }
        if store.channels != nil, let dir = store.dir {
            let activeId = activeChannel(for: dir).id
            let hasOtherBotAlerts = liveBotAlerts.contains {
                !(Channels.sameDir($0.workspace, dir) && $0.channelId == activeId)
            }
            if hasOtherBotAlerts { return .unread }
        }
        return .none
    }

    @ViewBuilder private var badge: some View {
        switch mark {
        case .asking: Image(systemName: "questionmark").font(.system(size: 9, weight: .heavy)).foregroundStyle(Brand.waiting)
        case .unread: Circle().fill(.blue).frame(width: 8, height: 8)
        case .working, .none: EmptyView()
        }
    }

    private var badgeLabel: String? {
        switch mark {
        case .asking: "one is asking you something"
        case .unread: "new replies"
        case .working, .none: nil
        }
    }

    private var onScreen: String? {
        if case .session(let name) = opened { return name }
        return nil
    }

    private var effectiveOnScreen: String? {
        if let onScreen { return onScreen }
        if opened == .inbox, store.channels != nil, let dir = store.dir {
            let ch = activeChannel(for: dir)
            return Channels.findChannelCoordinator(store.sessions, workspace: dir, channelId: ch.id)?.name
        }
        return nil
    }

    private var subtitle: String {
        switch opened {
        case .inbox: "Inbox"
        case .session(let name): store.sessions.first { $0.name == name }?.title ?? titles[name] ?? "Starting…"
        case .past(let c): c.title
        }
    }

    private var liveBotPosts: [BotPost] {
        store.connection == .online ? (store.botPosts ?? []) : []
    }

    private var liveBotAlerts: [BotPost] {
        Inbox.botAlerts(botPosts: liveBotPosts, hidden: hidden)
    }

    private var projects: [ProjectChoice] {
        Drawer.projects(sessions: store.sessions, recent: folders, hidden: hidden, botPosts: liveBotPosts)
    }

    private var earlier: [Conversation] {
        guard let dir = store.dir else { return [] }
        return earlierBy[dir] ?? earlierBy.first(where: { Channels.sameDir($0.key, dir) })?.value ?? []
    }

    /// The project's sessions waiting on you, oldest first, then the other projects' (not the hidden ones'): the
    /// inbox's top, and the top-left button's mark.
    private var needs: [InboxLine] {
        store.dir.map {
            Inbox.needsYou(sessions: store.sessions, dir: $0, earlier: earlier, hidden: hidden, channels: store.channels)
        } ?? []
    }

    private var runningNamesForDir: Set<String> {
        guard let dir = store.dir else { return [] }
        if store.channels != nil {
            return Set(Channels.workspaceSessions(store.sessions, workspace: dir).map(\.name))
        }
        return Set(store.sessions.filter { $0.dir == dir }.map(\.name))
    }

    private var botSignatureForDir: String {
        guard let dir = store.dir, let posts = store.botPosts else { return "" }
        let matching = posts.filter { Channels.sameDir($0.workspace, dir) }
        let finished = matching
            .compactMap { p -> String? in
                guard p.status != .running, let sid = p.threadSessionId, !sid.isEmpty else { return nil }
                return "\(p.id):\(p.status.rawValue):\(sid)"
            }
            .sorted()
            .joined(separator: ",")
        return "\(matching.count)|\(finished)"
    }

    private var drawerChannels: [Channel]? {
        guard let state = store.channels, let dir = store.dir else { return nil }
        return Channels.channelsForWorkspace(state, workspace: dir)
    }

    private var activeChannelId: String {
        guard let dir = store.dir else { return Channels.generalId }
        return activeChannel(for: dir).id
    }

    private var drawerChannelBadges: [String: ChannelBadges] {
        guard let state = store.channels, let dir = store.dir else { return [:] }
        let list = Channels.channelsForWorkspace(state, workspace: dir)
        let convs = earlier
        let posts = liveBotPosts
        var map: [String: ChannelBadges] = [:]
        for ch in list {
            map[ch.id] = Channels.channelBadges(
                channelId: ch.id,
                sessions: store.sessions,
                conversations: convs,
                state: state,
                workspace: dir,
                botPosts: posts
            )
        }
        return map
    }

    private func activeChannel(for dir: String) -> Channel {
        let list = Channels.channelsForWorkspace(store.channels, workspace: dir)
        let targetId = store.channelId(for: dir)
        return list.first(where: { $0.id == targetId }) ?? list.first ?? Channels.generalChannel
    }

    private var activeChannelCounts: (liveThreads: Int, pinned: Int, enabledJobs: Int, anyJobRunning: Bool)? {
        guard store.channels != nil, let dir = store.dir else { return nil }
        return channelToolbarCounts(dir: dir, channelId: activeChannel(for: dir).id)
    }

    private func channelToolbarCounts(dir: String, channelId: String) -> (liveThreads: Int, pinned: Int, enabledJobs: Int, anyJobRunning: Bool) {
        let threads = Channels.buildChannelThreads(
            channelId: channelId,
            sessions: store.sessions,
            conversations: earlier,
            state: store.channels,
            workspace: dir
        )
        let liveThreads = threads.filter(\.isLive).count
        let pinned = threads.filter(\.pinned).count
        let schedules = Channels.schedulesForChannel(store.schedules, workspace: dir, channelId: channelId)
        let enabledJobs = schedules.filter(\.enabled).count
        let scheduleIds = Set(schedules.map(\.id))
        let anyJobRunning = store.connection == .online && store.runningScheduleIds.contains { scheduleIds.contains($0) }
        return (liveThreads, pinned, enabledJobs, anyJobRunning)
    }

    private func canonicalProjectDir(_ path: String) -> String {
        let norm = Channels.normalizeDir(path)
        if let existing = projects.first(where: { Channels.sameDir($0.dir, path) })?.dir {
            return existing
        }
        return norm.isEmpty ? path : norm
    }

    private func closeOverlaysForDeepLink() {
        drawer = false
        browserTab = nil
        showFeed = false
        openVisual.message = nil
        showSettings = false
        showFolders = false
        channelSheet = nil
    }

    private var rows: [DrawerRow] {
        guard let dir = store.dir else { return [] }
        return Drawer.rows(dir: dir, sessions: store.sessions, earlier: earlier)
    }

    private var selected: String? {
        switch opened {
        case .inbox: nil
        case .session(let name): "session-" + name
        case .past(let c): "past-" + c.sessionId
        }
    }

    private func pick(_ row: DrawerRow) { open(row.item) }

    private func open(_ item: DrawerRow.Item) {
        switch item {
        case .running(let s): show(.session(s.name))
        case .past(let c): show(.past(c))
        }
    }

    /// The drawer's New Tab: a tab at Google in this project, open full screen.
    private func newTab() {
        guard let dir = store.dir else { return }
        Task {
            do {
                browserTab = try await store.openTab(dir: dir)
                drawer = false
            } catch {
                actions.failure = Store.words(for: error)
            }
        }
    }

    /// A tab from the drawer, full screen. A sleeping one wakes first, as a tab with a new id: it shows once the list
    /// has that id.
    private func openTab(_ tab: BrowserTab) {
        drawer = false
        guard tab.isAsleep else { browserTab = tab.id; return }
        Task {
            do { browserTab = try await store.wakeTab(tab.id) } catch { actions.failure = Store.words(for: error) }
        }
    }

    private func closeTab(_ tab: BrowserTab) {
        if browserTab == tab.id { browserTab = nil }
        Task {
            do { try await store.closeTab(tab.id) } catch { actions.failure = Store.words(for: error) }
        }
    }

    /// The browser's Send to Session: the tab goes in the open session's box, and the chat comes back.
    private var sendToChat: ((String) -> Void)? {
        guard let name = onScreen else { return nil }
        return { text in
            store.insert = DraftInsert(chat: name, text: text)
            browserTab = nil
        }
    }

    /// The drawer's New session: the project's inbox, its box ready to type into.
    private func startNew() {
        show(.inbox)
        newSession = store.dir != nil
    }

    /// A project from the strip: its inbox, behind the drawer, which stays open with its sessions.
    private func pickProject(_ dir: String) {
        store.dir = dir
        opened = .inbox
    }

    /// Hide on a strip icon: it leaves the strip at once, and blimpd keeps the list (so the Mac's recent folders
    /// leave it out too). Hiding the project on screen shows the next one's inbox. If blimpd refuses, it comes back.
    private func hideProject(_ dir: String) {
        hidden.insert(dir)
        if store.dir.map({ Channels.sameDir($0, dir) }) ?? false {
            store.dir = projects.first?.dir
            opened = .inbox
        }
        Task {
            guard let api = store.api else {
                hidden.remove(dir)
                return
            }
            do {
                // Added to, not replaced: another hide may still be on its way.
                hidden.formUnion(try await api.setHidden(dir: dir, hidden: true))
            } catch {
                hidden.remove(dir)
                actions.failure = Store.words(for: error)
            }
        }
    }

    /// Open in the folder browser. blimpd shows the folder again if it was hidden and keeps it in the recent folders,
    /// so it stays in the column before Claude has run there. It then shows as if its icon was tapped: its inbox
    /// behind the drawer, which stays open, and first in the column (Strip.held). If blimpd refuses, this throws and
    /// the browser stays and says why.
    private func openFolder(_ dir: String) async throws {
        guard let api = store.api else { throw APIError.offline }
        folders = try await api.openFolder(dir: dir)
        hidden.remove(dir)
        showFolders = false
        pickProject(dir)
    }

    private func selectChannel(_ id: String) {
        guard let dir = store.dir else { return }
        store.selectChannel(id, for: dir)
        opened = .inbox
    }

    private func createChannel(_ name: String) async throws {
        guard let dir = store.dir else { throw APIError.offline }
        let created = try await store.createChannel(dir: dir, name: name)
        store.selectChannel(created.id, for: dir)
        opened = .inbox
    }

    private func renameChannel(_ channel: Channel, _ name: String) async throws {
        guard let dir = store.dir else { throw APIError.offline }
        _ = try await store.renameChannel(id: channel.id, dir: dir, name: name)
    }

    private func deleteChannel(_ channel: Channel) async throws {
        guard let dir = store.dir else { throw APIError.offline }
        try await store.deleteChannel(id: channel.id, dir: dir)
    }

    private func jumpToChannel(_ workspace: String, _ channelId: String) {
        let ws = canonicalProjectDir(workspace)
        store.dir = ws
        store.selectChannel(channelId, for: ws)
        show(.inbox)
    }

    private func togglePin(_ item: ChannelThreadItem, dir: String) {
        Task {
            do {
                try await store.pinThread(
                    dir: dir,
                    key: item.threadKey,
                    pinned: !item.pinned,
                    channelId: item.channelId,
                    sessionName: item.session?.name
                )
            } catch {
                actions.failure = Store.words(for: error)
            }
        }
    }

    private func liveThreadItem(for s: Session, dir: String) -> ChannelThreadItem {
        ChannelThreadItem(
            kind: .live(s),
            id: "live:\(s.name)",
            channelId: Channels.sessionChannelId(s, state: store.channels, workspace: dir),
            pinned: Channels.sessionPinned(s, state: store.channels, workspace: dir),
            createdAt: s.created * 1000,
            updatedAt: s.activity,
            title: s.title.isEmpty ? s.name : s.title
        )
    }

    private func archivedThreadItem(for c: Conversation, dir: String) -> ChannelThreadItem {
        ChannelThreadItem(
            kind: .archived(c),
            id: "archived:\(c.sessionId)",
            channelId: Channels.convChannelId(c, state: store.channels, workspace: dir),
            pinned: Channels.convPinned(c, state: store.channels, workspace: dir),
            createdAt: c.createdAt ?? c.updatedAt,
            updatedAt: c.updatedAt,
            title: c.title.isEmpty ? c.sessionId : c.title
        )
    }

    private func moveThread(_ item: ChannelThreadItem, dir: String, to targetChannelId: String) {
        Task {
            do {
                try await store.bindThread(
                    dir: dir,
                    key: item.threadKey,
                    channelId: targetChannelId,
                    sessionName: item.session?.name
                )
                if case .session(let name) = opened, item.session?.name == name {
                    store.selectChannel(targetChannelId, for: dir)
                } else if case .past(let c) = opened, item.conversation?.sessionId == c.sessionId {
                    store.selectChannel(targetChannelId, for: dir)
                }
            } catch {
                actions.failure = Store.words(for: error)
            }
        }
    }

    private func hideKeyboard() {
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }

    /// A session from another project (a banner's) brings its project along; the assistant's doesn't, as its folder
    /// isn't a project. Opening one ends "since you left". fromAssistant: a job opened from the assistant's jobs bar,
    /// whose back arrow then goes back to the assistant; opening anything any other way clears it.
    private func show(_ o: Opened, fromAssistant: Bool = false) {
        switch o {
        case .session(let name):
            away = nil
            if let s = store.sessions.first(where: { $0.name == name }) {
                if let coord = s.coordinator {
                    let ws = canonicalProjectDir(coord.workspace)
                    store.dir = ws
                    store.selectChannel(coord.channelId, for: ws)
                    self.fromAssistant = false
                    opened = .inbox
                    drawer = false
                    return
                }
                if s.assistant != true {
                    if store.channels != nil {
                        let ws = canonicalProjectDir(s.canonicalWorkspace)
                        if store.dir.map({ !Channels.sameDir($0, ws) }) ?? true {
                            store.dir = ws
                        }
                        let chId = Channels.sessionChannelId(s, state: store.channels, workspace: ws)
                        store.selectChannel(chId, for: ws)
                    } else if s.dir != store.dir {
                        store.dir = s.dir
                    }
                }
            }
        case .past(let c):
            away = nil
            if store.channels != nil, let dir = store.dir {
                let chId = Channels.convChannelId(c, state: store.channels, workspace: dir)
                store.selectChannel(chId, for: dir)
            }
        case .inbox:
            break
        }
        self.fromAssistant = fromAssistant
        opened = o
        drawer = false
    }

    /// A new session list: the titles kept, a banner and a haptic for what started waiting or finished (only while
    /// the app is in front and not under the lock cover), and the new session of a handoff asked for here.
    private func changed(_ sessions: [Session]) {
        for s in sessions where titles[s.name] != s.title { titles[s.name] = s.title }
        let news = scenePhase == .active && !covered
            ? Arrivals.news(before: lastStates, sessions: sessions, onScreen: effectiveOnScreen)
            : []
        lastStates = Arrivals.states(sessions)
        if let w = news.last(where: \.waiting) {
            waitingTicks += 1
            if effectiveOnScreen == nil { banner = HomeBanner(name: w.session.name, text: "\(w.session.title) is waiting") }
        } else if news.contains(where: { !$0.waiting }) {
            doneTicks += 1
        }
        if let child = actions.handoffNews(sessions).last { show(.session(child)) }
    }

    /// Back in front (or launched): after a while away, the inbox says what changed since.
    private func cameBack() {
        away = leftAt > 0 && Self.now() - leftAt >= InboxText.away ? leftAt : nil
    }

    private static func now() -> Double { Date().timeIntervalSince1970 * 1000 }
}

private struct EarlierKey: Equatable {
    let dir: String?
    let channelId: String?
    let drawer: Bool
    let inbox: Bool
    let online: Bool
    let running: Set<String>
    let reads: Int
    let botSignature: String
}

private struct ActivePushClearKey: Equatable {
    let active: Bool
    let isInbox: Bool
    let hasChannels: Bool
    let dir: String?
    let channelId: String?
    let sessionName: String?
}

enum ChannelSheetKind: Identifiable, Equatable {
    case threads
    case pins
    case jobs
    case moveThread(ChannelThreadItem)
    case coordinatorModel

    var id: String {
        switch self {
        case .threads: "threads"
        case .pins: "pins"
        case .jobs: "jobs"
        case .moveThread(let item): "move:\(item.id)"
        case .coordinatorModel: "coordinatorModel"
        }
    }
}

private struct CoordinatorStatusPill: View {
    let session: Session?

    private var label: String {
        Channels.coordinatorStatusLabel(session: session)
    }

    private var tint: Color {
        guard let session else { return .secondary }
        switch session.state {
        case .waiting: return Brand.waiting
        case .working: return .blue
        case .done, .unknown: return .green
        }
    }

    var body: some View {
        HStack(spacing: 4) {
            Circle()
                .fill(tint.opacity(session == nil ? 0.5 : 0.9))
                .frame(width: 6, height: 6)
            Text(label)
                .font(.caption2.weight(.medium))
                .foregroundStyle(session?.state == .waiting ? Brand.waiting : .secondary)
        }
        .padding(.horizontal, 6)
        .padding(.vertical, 2)
        .background(.quaternary.opacity(0.6), in: Capsule())
        .lineLimit(1)
        .fixedSize()
    }
}

// MARK: - Task 6 Placeholder Sheets

private struct ChannelSheetPlaceholder: View {
    let kind: ChannelSheetKind
    let dir: String
    let channel: Channel
    let earlier: [Conversation]
    let actions: RowActions
    let onOpenSession: (String) -> Void
    let onOpenPast: (Conversation) -> Void
    let onTogglePin: (ChannelThreadItem) -> Void
    let onMoveThread: (ChannelThreadItem, String) -> Void

    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var modelError: String?
    @State private var modelBusy = false

    private var threads: [ChannelThreadItem] {
        Channels.buildChannelThreads(
            channelId: channel.id,
            sessions: store.sessions,
            conversations: earlier,
            state: store.channels,
            workspace: dir
        )
    }

    var body: some View {
        NavigationStack {
            content
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("Done") { dismiss() }
                    }
                }
        }
        .presentationDetents([.medium, .large])
    }

    @ViewBuilder
    private var content: some View {
        switch kind {
        case .threads:
            threadsList
        case .pins:
            pinsList
        case .jobs:
            jobsList
        case .moveThread(let item):
            moveList(for: item)
        case .coordinatorModel:
            coordinatorModelList
        }
    }

    private var threadsList: some View {
        let active = threads.filter(\.isLive)
        return List {
            if active.isEmpty {
                Text("No active threads in #\(channel.name).")
                    .foregroundStyle(.secondary)
            } else {
                ForEach(active) { item in
                    Button {
                        if let s = item.session {
                            dismiss()
                            onOpenSession(s.name)
                        }
                    } label: {
                        HStack {
                            if let s = item.session { MarkView(mark: s.mark) }
                            Text(item.title).lineLimit(1)
                            Spacer()
                            if let pill = item.session?.pill { PillBadge(pill: pill) }
                        }
                    }
                    .foregroundStyle(.primary)
                    .swipeActions(edge: .trailing) {
                        if let s = item.session {
                            Button("Archive", systemImage: "xmark.circle", role: .destructive) {
                                actions.pendingEnd = s
                                dismiss()
                            }
                        }
                    }
                }
            }
        }
        .navigationTitle("Threads · #\(channel.name)")
    }

    private var pinsList: some View {
        let pinned = threads.filter(\.pinned).sorted { a, b in
            if a.isLive != b.isLive { return a.isLive }
            return a.updatedAt > b.updatedAt
        }
        return List {
            if pinned.isEmpty {
                Text("No pinned threads in #\(channel.name) yet.")
                    .foregroundStyle(.secondary)
            } else {
                ForEach(pinned) { item in
                    Button {
                        dismiss()
                        switch item.kind {
                        case .live(let s): onOpenSession(s.name)
                        case .archived(let c): onOpenPast(c)
                        }
                    } label: {
                        HStack {
                            if let s = item.session {
                                MarkView(mark: s.mark)
                            } else {
                                Text("Archived")
                                    .font(.caption2.weight(.medium))
                                    .foregroundStyle(.secondary)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(.quaternary, in: Capsule())
                            }
                            Text(item.title).lineLimit(1)
                            Spacer()
                            if let pill = item.session?.pill ?? item.conversation?.pill {
                                PillBadge(pill: pill)
                            }
                        }
                    }
                    .foregroundStyle(.primary)
                    .swipeActions(edge: .trailing) {
                        Button("Unpin", systemImage: "pin.slash") {
                            onTogglePin(item)
                        }
                        .tint(.orange)
                    }
                }
            }
        }
        .navigationTitle("Pinned · #\(channel.name)")
    }

    private var jobsList: some View {
        let jobs = Channels.schedulesForChannel(store.schedules, workspace: dir, channelId: channel.id)
        return List {
            if jobs.isEmpty {
                Text("No scheduled jobs in #\(channel.name) yet.")
                    .foregroundStyle(.secondary)
            } else {
                ForEach(jobs) { job in
                    VStack(alignment: .leading, spacing: 4) {
                        HStack {
                            Text(job.name).font(.headline)
                            Spacer()
                            Text(job.enabled ? "Enabled" : "Paused")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                        }
                        Text(Channels.formatScheduleSummary(job.schedule))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
            }
        }
        .navigationTitle("Jobs · #\(channel.name)")
    }

    private func moveList(for item: ChannelThreadItem) -> some View {
        let channels = Channels.channelsForWorkspace(store.channels, workspace: dir)
        return List(channels) { target in
            Button {
                dismiss()
                if target.id != item.channelId {
                    onMoveThread(item, target.id)
                }
            } label: {
                HStack {
                    Text("#\(target.name)")
                    Spacer()
                    if target.id == item.channelId {
                        Image(systemName: "checkmark")
                            .foregroundStyle(.secondary)
                    }
                }
            }
            .foregroundStyle(.primary)
        }
        .navigationTitle("Move Thread")
    }

    private var coordinatorModelList: some View {
        let coordSession = Channels.findChannelCoordinator(store.sessions, workspace: dir, channelId: channel.id)
        let activeModel = Channels.coordinatorModel(
            for: store.channels,
            workspace: dir,
            channelId: channel.id,
            liveSession: coordSession
        )
        let presets: [(label: String, value: String?)] = [
            ("Claude (default)", nil),
            ("Opus", "opus"),
            ("Sonnet", "sonnet"),
            ("Haiku", "haiku"),
        ]
        return List {
            if let modelError {
                Text(modelError)
                    .font(.footnote)
                    .foregroundStyle(.red)
            }
            ForEach(presets, id: \.label) { option in
                let isSelected = option.value == nil
                    ? activeModel == nil
                    : activeModel?.lowercased() == option.value?.lowercased()
                Button {
                    guard !modelBusy else { return }
                    modelBusy = true
                    modelError = nil
                    Task {
                        defer { modelBusy = false }
                        do {
                            _ = try await store.setCoordinatorModel(
                                channelId: channel.id,
                                dir: dir,
                                model: option.value
                            )
                            dismiss()
                        } catch {
                            modelError = Store.words(for: error)
                        }
                    }
                } label: {
                    HStack {
                        Text(option.label)
                        Spacer()
                        if isSelected {
                            Image(systemName: "checkmark")
                                .foregroundStyle(.secondary)
                        }
                    }
                }
                .disabled(modelBusy)
                .foregroundStyle(.primary)
            }
        }
        .navigationTitle("Coordinator Model")
    }
}

private struct HomeBanner: Equatable {
    let name: String
    let text: String
}

/// "<title> is waiting", sliding in at the top; a tap opens that session.
private struct HomeBannerView: View {
    let banner: HomeBanner
    let onTap: () -> Void

    var body: some View {
        Button(action: onTap) {
            HStack(spacing: 8) {
                Circle().fill(.orange).frame(width: 8, height: 8)
                Text(banner.text).font(.subheadline.weight(.semibold)).lineLimit(1)
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").font(.caption).foregroundStyle(.tertiary)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(.regularMaterial, in: Capsule())
            .shadow(color: .black.opacity(0.12), radius: 6, y: 2)
        }
        .buttonStyle(.plain)
        .padding(.horizontal)
        .padding(.top, 6)
        .accessibilityIdentifier("waitingBanner")
    }
}

/// Where the chat's sideways scrollers (a code box, the reply chips) and the message box are on screen, so a sideways
/// swipe that starts in one scrolls it, or moves the box's caret, instead of pulling a drawer out (HomeView's swipe).
/// Not observed: the frames change on every step of a scroll, and only the start of a swipe reads them.
@MainActor
final class SideScrollers {
    private var frames: [UUID: CGRect] = [:]

    func set(_ id: UUID, _ frame: CGRect?) { frames[id] = frame }

    func contain(_ point: CGPoint) -> Bool { frames.values.contains { $0.contains(point) } }
}

extension EnvironmentValues {
    /// HomeView's SideScrollers; nil outside it, where no drawer is pulled.
    @Entry var sideScrollers: SideScrollers? = nil
}

extension View {
    /// Marks a view that scrolls sideways (or the message box, where a drag moves the caret): a swipe that starts in
    /// it pulls no drawer (SideScrollers).
    func scrollsSideways() -> some View { modifier(SideScroller()) }
}

private struct SideScroller: ViewModifier {
    @Environment(\.sideScrollers) private var scrollers
    @State private var id = UUID()

    func body(content: Content) -> some View {
        content
            .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { scrollers?.set(id, $0) }
            .onDisappear { scrollers?.set(id, nil) }
    }
}
