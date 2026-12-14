// Interleaved channel timeline view: cross-channel urgent strip, chronological coordinator messages,
// live/archived thread cards, quiet-when-green bot post cards, asleep/live coordinator lifecycle
// with inline PromptBar & Stop, auto-seen bot posts, and InputBar composer.
import BlimpKit
import SwiftUI
import UIKit

struct ChannelView: View {
    let dir: String
    let channel: Channel
    let earlier: [Conversation]
    let needs: [InboxLine]
    let botAlerts: [BotPost]
    let actions: RowActions
    let onOpenSession: (String) -> Void
    let onOpenPast: (Conversation) -> Void
    let onJumpChannel: (String, String) -> Void
    let onShowPinsSheet: () -> Void
    let onShowJobsSheet: () -> Void
    let onShowCoordinatorModelSheet: () -> Void
    let onMoveThread: (ChannelThreadItem) -> Void
    let onTogglePin: (ChannelThreadItem) -> Void
    var takeFocus: Binding<Bool>? = nil

    @Environment(Store.self) private var store
    @Environment(Lock.self) private var lock
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.covered) private var covered

    @State private var coordModel: ChatModel?
    @State private var coordBaselineHistories = 0
    @State private var wokenCoordName: String?
    @State private var waking = false
    @State private var coordinatorUnsupported = false
    @State private var asleepMessages: [ChatMessage] = []
    @State private var asleepModel: String?
    @State private var asleepLoading = false
    @State private var asleepAttachments: Attachments?
    @State private var isVisible = false

    @State private var draft = ""
    @State private var sending = false
    @State private var sendingFiles = false
    @State private var sendError: String?
    @State private var dictation = Dictation()

    @State private var urgentExpanded = false
    @State private var deletingBotIds: Set<String> = []
    @State private var lastSeenBotSig: BotSeenStamp?
    @State private var markingBotSeenKey: String?

    @State private var atBottom = true
    @State private var unseen = false
    @State private var placed = false
    @State private var screenHeight: CGFloat = 0

    private static let bottomId = "channelBottom"

    private var channelKey: String {
        "\(Channels.normalizeDir(dir))\0\(channel.id)"
    }

    private var draftKey: String {
        "channel:\(Channels.normalizeDir(dir)):\(channel.id)"
    }

    private var coordSession: Session? {
        Channels.findChannelCoordinator(store.sessions, workspace: dir, channelId: channel.id)
    }

    private var activeCoordName: String? {
        coordSession?.name ?? wokenCoordName
    }

    private var coordinatorEnabled: Bool {
        store.channels != nil && !coordinatorUnsupported
    }

    private var activeAttachments: Attachments? {
        guard coordinatorEnabled else { return nil }
        if let asleep = asleepAttachments, !asleep.isEmpty, coordModel?.attachments.isEmpty ?? true {
            return asleep
        }
        return coordModel?.attachments ?? asleepAttachments
    }

    private var displayedCoordMessages: [ChatMessage] {
        if let coordModel, !coordModel.ended {
            if coordModel.histories <= coordBaselineHistories, !asleepMessages.isEmpty {
                return asleepMessages
            }
            if coordModel.log.messages.isEmpty && !coordModel.loaded {
                return asleepMessages
            }
            return coordModel.log.messages
        }
        return asleepMessages
    }

    private var channelThreads: [ChannelThreadItem] {
        Channels.buildChannelThreads(
            channelId: channel.id,
            sessions: store.sessions,
            conversations: earlier,
            state: store.channels,
            workspace: dir
        )
    }

    private var channelBotPosts: [BotPost] {
        Channels.botPostsForChannel(store.botPosts, workspace: dir, channelId: channel.id)
    }

    private var unreadBotSig: String {
        guard store.connection == .online else { return "" }
        return channelBotPosts
            .filter { $0.unread == true }
            .map(\.id)
            .sorted()
            .joined(separator: ",")
    }

    private var urgentNeeds: [InboxLine] {
        needs.filter { line in
            if let coord = line.session?.coordinator {
                return !(Channels.sameDir(coord.workspace, dir) && coord.channelId == channel.id)
            }
            return true
        }
    }

    private var urgentBotAlerts: [BotPost] {
        botAlerts.filter { post in
            !(Channels.sameDir(post.workspace, dir) && post.channelId == channel.id)
        }
    }

    private var coordWorking: Bool {
        coordSession?.state == .working
    }

    private var coordPrompt: Prompt? {
        coordModel?.prompt
    }

    private var showsCoordWorking: Bool {
        guard let coordModel, !coordModel.ended else { return false }
        return coordModel.working || coordModel.waitingUnknown
    }

    private var channelLinkTargets: [String: ChannelLinkTarget] {
        Channels.buildChannelLinkTargets(sessions: store.sessions, earlier: earlier, workspace: dir)
    }

    private var sessionLinks: [String: String] {
        channelLinkTargets.mapValues(\.title)
    }

    private var hasCoordinatorMeta: Bool {
        store.channels?.coordinators?.values.contains {
            Channels.sameDir($0.workspace, dir) && $0.channelId == channel.id
        } == true
    }

    private var effectiveCoordModelName: String? {
        if let configured = Channels.coordinatorModel(
            for: store.channels,
            workspace: dir,
            channelId: channel.id,
            liveSession: coordSession
        ) {
            return configured
        }
        if hasCoordinatorMeta || coordSession != nil {
            return nil
        }
        return asleepModel
    }

    private var coordinatorModelChipLabel: String {
        Channels.coordinatorModelLabel(effectiveCoordModelName)
    }

    private var modelOptions: [ModelMentionOption] {
        Channels.buildModelMentionCatalog(kinds: store.availableKinds, models: store.modelsCatalog)
    }

    private var placeholderText: String {
        if coordinatorEnabled {
            return "Message #\(channel.name) or @model to start a thread…"
        }
        return "Ask @model in #\(channel.name)…"
    }

    private var vocabulary: [String] {
        let ws = Channels.workspaceSessions(store.sessions, workspace: dir)
        return [Drawer.name(of: dir), channel.name] + ws.map(\.title)
    }

    var body: some View {
        let base = TimelineView(.everyMinute) { context in
            let nowMs = context.date.timeIntervalSince1970 * 1000
            scrollFeed(now: nowMs)
        }
        let env = withEnvironment(base)
        let lifecycle = withChannelLifecycle(env)
        let coord = withCoordinatorObservers(lifecycle)
        let voiceAndConn = withConnectionAndVoice(coord)
        withSeenAndFetchTasks(voiceAndConn)
    }

    private func withEnvironment<V: View>(_ content: V) -> some View {
        content
            .background(Brand.workspace)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { screenHeight = $0 }
            .environment(\.sessionLinks, sessionLinks)
            .environment(\.openURL, OpenURLAction { url in
                if let target = SessionLinks.sessionName(from: url) {
                    if let resolved = channelLinkTargets[target] {
                        switch resolved.ref {
                        case .live(let name):
                            onOpenSession(name)
                        case .archived(let conv):
                            onOpenPast(conv)
                        }
                    } else {
                        onOpenSession(target)
                    }
                    return .handled
                }
                return Inline.safe(url) ? .systemAction : .discarded
            })
    }

    private func withChannelLifecycle<V: View>(_ content: V) -> some View {
        content
            .onAppear {
                isVisible = true
                if asleepAttachments == nil {
                    let storeRef = store
                    asleepAttachments = Attachments { [weak storeRef] in storeRef?.api }
                }
                if store.channels?.coordinators != nil {
                    coordinatorUnsupported = false
                }
                syncCoordinatorModel()
                store.refreshKinds()
                if store.modelsCatalog == nil && store.connection == .online {
                    let storeRef = store
                    Task { _ = try? await storeRef.models() }
                }
            }
            .onDisappear {
                isVisible = false
                coordModel?.onUnqueued = nil
                coordModel?.close()
                coordModel = nil
                micUp()
            }
            .onChange(of: channelKey) { _, _ in
                urgentExpanded = false
                sendError = nil
                placed = false
                unseen = false
                asleepMessages = []
                asleepModel = nil
                wokenCoordName = nil
                waking = false
                sending = false
                sendingFiles = false
                coordBaselineHistories = 0
                coordModel?.onUnqueued = nil
                coordModel?.close()
                coordModel = nil
                syncCoordinatorModel()
            }
            .onChange(of: urgentNeeds.count + urgentBotAlerts.count) { _, total in
                if total == 0 { urgentExpanded = false }
            }
            .keepsDraft($draft, key: draftKey)
    }

    private func withCoordinatorObservers<V: View>(_ content: V) -> some View {
        content
            .onChange(of: store.server) { _, _ in
                coordinatorUnsupported = false
            }
            .onChange(of: store.channels?.coordinators != nil) { _, hasCatalog in
                if hasCatalog { coordinatorUnsupported = false }
            }
            .onChange(of: store.channels?.coordinators) { _, _ in
                asleepModel = nil
            }
            .onChange(of: coordSession?.name) { _, liveName in
                if let liveName, liveName == wokenCoordName {
                    wokenCoordName = nil
                }
            }
            .onChange(of: activeCoordName) { _, _ in
                syncCoordinatorModel()
            }
            .onChange(of: coordModel?.ended) { _, ended in
                guard ended == true else { return }
                if let msgs = coordModel?.log.messages, !msgs.isEmpty {
                    asleepMessages = msgs
                }
                coordModel?.onUnqueued = nil
                coordModel?.close()
                coordModel = nil
                coordBaselineHistories = 0
                wokenCoordName = nil
                waking = false
            }
    }

    private func withConnectionAndVoice<V: View>(_ content: V) -> some View {
        content
            .onChange(of: store.connection) { _, conn in
                if conn == .online, coordModel?.reconnecting == true {
                    coordModel?.reconnectNow()
                }
            }
            .onReturnFromBackground {
                if !lock.locked {
                    coordModel?.reconnectNow()
                }
            }
            .onChange(of: dictation.live) { _, live in
                if dictation.on { draft = live }
            }
            .onChange(of: scenePhase) { _, phase in
                if phase == .background { micUp() }
            }
    }

    private func withSeenAndFetchTasks<V: View>(_ content: V) -> some View {
        let fetchKey = CoordFetchKey(
            dir: Channels.normalizeDir(dir),
            channelId: channel.id,
            online: store.connection == .online,
            hasCoord: activeCoordName != nil,
            unsupported: coordinatorUnsupported
        )
        let botKey = BotSeenKey(
            dir: Channels.normalizeDir(dir),
            channelId: channel.id,
            sig: unreadBotSig,
            looking: scenePhase == .active && !covered && store.connection == .online
        )
        let coordKey = CoordSeenKey(
            conversation: coordSession?.sessionId,
            unread: coordSession?.unread == true,
            looking: scenePhase == .active && !covered && store.connection == .online
        )
        return content
            .task(id: fetchKey) { await fetchAsleepMessages() }
            .task(id: botKey) { await markBotPostsSeenIfNeeded() }
            .task(id: coordKey) { await markCoordinatorSeenIfNeeded() }
    }

    private func markCoordinatorSeenIfNeeded() async {
        guard let id = coordSession?.sessionId,
              coordSession?.unread == true,
              scenePhase == .active,
              !covered,
              store.connection == .online else { return }
        try? await store.api?.seen(id)
    }

    // MARK: - Main Scroll Feed

    @ViewBuilder
    private func scrollFeed(now: Double) -> some View {
        let messages = displayedCoordMessages
        let rawEntries = Channels.buildChannelTimeline(
            coordMessages: messages,
            threads: channelThreads,
            botPosts: channelBotPosts
        )
        let pendingIds = ChatRows.pendingToolIds(
            in: messages,
            working: coordWorking && coordPrompt == nil
        )
        let displayItems = DisplayTimelineItem.build(from: rawEntries, pendingToolIds: pendingIds)
        let dayBefore = DisplayTimelineItem.dayBefore(displayItems, now: now)
        let newestReplyId = DisplayTimelineItem.newestReplyId(displayItems)
        let jobsById = Dictionary((coordSession?.jobs ?? []).map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })
        let hasLiveActivity = waking || !(coordModel?.liveDraft.isEmpty ?? true) || showsCoordWorking || coordPrompt != nil || !(coordModel?.queued.isEmpty ?? true)
        let isEmpty = displayItems.isEmpty && !hasLiveActivity

        ScrollViewReader { proxy in
            let list = scrollListContent(
                displayItems: displayItems,
                dayBefore: dayBefore,
                newestReplyId: newestReplyId,
                jobsById: jobsById,
                now: now
            )
            let observed = withScrollObservers(list, displayCount: displayItems.count, proxy: proxy)
            withScrollOverlays(observed, now: now, isEmpty: isEmpty, proxy: proxy)
        }
    }

    private func scrollListContent(
        displayItems: [DisplayTimelineItem],
        dayBefore: [String: String],
        newestReplyId: String?,
        jobsById: [String: Job],
        now: Double
    ) -> some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 12) {
                ForEach(displayItems) { item in
                    VStack(alignment: .leading, spacing: 10) {
                        if let day = dayBefore[item.id] {
                            ChannelDayDivider(label: day)
                        }
                        timelineRow(item, now: now, newestReplyId: newestReplyId, jobsById: jobsById)
                    }
                }

                if waking {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text("Waking coordinator…")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                    .padding(.vertical, 4)
                    .accessibilityIdentifier("wakingCoordinator")
                }

                if let coordModel, !coordModel.ended {
                    CoordinatorLiveDraftRow(model: coordModel)
                }

                Color.clear.frame(height: 1).id(Self.bottomId)
            }
            .padding(.horizontal)
            .padding(.top, 12)
            .padding(.bottom, 8)
        }
        .defaultScrollAnchor(.bottom, for: .initialOffset)
        .scrollDismissesKeyboard(.interactively)
        .simultaneousGesture(TapGesture().onEnded { hideKeyboard() })
    }

    private func withScrollObservers<V: View>(
        _ content: V,
        displayCount: Int,
        proxy: ScrollViewProxy
    ) -> some View {
        content
            .onScrollGeometryChange(for: Bool.self) { g in
                g.visibleRect.maxY >= g.contentSize.height - 40
            } action: { _, bottom in
                atBottom = bottom
                if bottom { unseen = false }
            }
            .onChange(of: displayCount, initial: true) { oldCount, newCount in
                if !placed && newCount > 0 {
                    placed = true
                    atBottom = true
                    unseen = false
                    Task { @MainActor in proxy.scrollTo(Self.bottomId, anchor: .bottom) }
                } else if placed && newCount > oldCount {
                    if atBottom {
                        Task { @MainActor in proxy.scrollTo(Self.bottomId, anchor: .bottom) }
                    } else {
                        unseen = true
                    }
                }
            }
            .onChange(of: coordModel?.histories ?? 0) { _, _ in
                if !placed || atBottom {
                    placed = true
                    atBottom = true
                    unseen = false
                    Task { @MainActor in proxy.scrollTo(Self.bottomId, anchor: .bottom) }
                }
            }
            .onChange(of: waking) { _, isWaking in
                if isWaking && atBottom {
                    Task { @MainActor in proxy.scrollTo(Self.bottomId, anchor: .bottom) }
                }
            }
            .onChange(of: showsCoordWorking) { _, working in
                if working && atBottom {
                    Task { @MainActor in proxy.scrollTo(Self.bottomId, anchor: .bottom) }
                }
            }
    }

    private func withScrollOverlays<V: View>(
        _ content: V,
        now: Double,
        isEmpty: Bool,
        proxy: ScrollViewProxy
    ) -> some View {
        content
            .background {
                if let coordModel {
                    CoordinatorDraftScrollObserver(model: coordModel, atBottom: atBottom, proxy: proxy, bottomId: Self.bottomId)
                }
            }
            .overlay {
                if isEmpty {
                    emptyOverlay
                }
            }
            .safeAreaInset(edge: .top, spacing: 0) {
                topInset(now: now)
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                VStack(spacing: 8) {
                    if unseen {
                        Button {
                            withAnimation(.snappy) { proxy.scrollTo(Self.bottomId, anchor: .bottom) }
                            unseen = false
                        } label: {
                            Label("New", systemImage: "arrow.down")
                                .font(.footnote.weight(.semibold))
                        }
                        .buttonStyle(.bordered)
                        .buttonBorderShape(.capsule)
                        .background(.regularMaterial, in: Capsule())
                        .accessibilityIdentifier("channelScrollBottom")
                    }
                    composerPanel
                }
            }
    }

    @ViewBuilder
    private func timelineRow(
        _ item: DisplayTimelineItem,
        now: Double,
        newestReplyId: String?,
        jobsById: [String: Job]
    ) -> some View {
        switch item {
        case .message(_, _, let message):
            MessageRow(message: message, fold: message.id != newestReplyId)
        case .steps(_, _, let tools):
            StepsFoldRow(tools: tools)
        case .agent(_, _, let message):
            AgentCardView(message: message, job: message.agent?.id.flatMap { jobsById[$0] })
        case .thread(let thread, _):
            ChannelThreadCard(
                dir: dir,
                item: thread,
                now: now,
                actions: actions,
                onOpenSession: onOpenSession,
                onOpenPast: onOpenPast,
                onMoveThread: onMoveThread,
                onTogglePin: onTogglePin
            )
        case .bot(let post, _):
            BotPostCardView(
                post: post,
                connected: store.connection == .online,
                now: now,
                deleting: deletingBotIds.contains(post.id),
                onOpenThread: openBotThread,
                onDismiss: dismissBotPost
            )
        }
    }

    @ViewBuilder
    private var emptyOverlay: some View {
        if asleepLoading {
            ProgressView()
        } else {
            VStack(spacing: 8) {
                FlightPath()
                Text("#\(channel.name)")
                    .font(.title2.bold())
                Text(coordinatorEnabled
                    ? "Message the coordinator or type @model to start a thread."
                    : "Start a thread in #\(channel.name) below.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 28)
            }
        }
    }

    // MARK: - Top Inset (Reconnecting + Collapsible Urgent Strip)

    @ViewBuilder
    private func topInset(now: Double) -> some View {
        VStack(spacing: 0) {
            if let coordModel, coordModel.reconnecting && !coordModel.ended {
                CoordinatorReconnectingBar(retryAt: coordModel.retryAt) {
                    coordModel.reconnectNow()
                }
            }
            if !urgentNeeds.isEmpty || !urgentBotAlerts.isEmpty {
                urgentStrip(now: now)
            }
        }
    }

    private func urgentStrip(now: Double) -> some View {
        let total = urgentNeeds.count + urgentBotAlerts.count
        return VStack(alignment: .leading, spacing: 6) {
            HStack {
                Button {
                    withAnimation(.snappy) { urgentExpanded.toggle() }
                } label: {
                    HStack(spacing: 6) {
                        Circle()
                            .fill(Brand.waiting)
                            .frame(width: 7, height: 7)
                        Text(urgentHeaderText(total: total))
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                        if total > 1 {
                            Text("\(total)")
                                .font(.caption2.weight(.bold).monospacedDigit())
                                .foregroundStyle(.secondary)
                        }
                        Image(systemName: urgentExpanded ? "chevron.up" : "chevron.down")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(.secondary)
                    }
                    .padding(.horizontal, 11)
                    .padding(.vertical, 6)
                    .background(Brand.panel, in: Capsule())
                    .overlay {
                        Capsule().strokeBorder(Color(.separator).opacity(0.6), lineWidth: 0.5)
                    }
                    .shadow(color: .black.opacity(0.18), radius: 5, y: 2)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("channelUrgentHeader")
                Spacer(minLength: 0)
            }

            if urgentExpanded {
                let rows = VStack(alignment: .leading, spacing: 6) {
                    ForEach(urgentNeeds) { line in
                        urgentNeedRow(line, now: now)
                    }
                    ForEach(urgentBotAlerts) { post in
                        urgentBotRow(post, now: now)
                    }
                }
                .padding(10)

                Group {
                    if total > 3 {
                        ScrollView { rows }
                            .frame(maxHeight: 220)
                    } else {
                        rows
                    }
                }
                .background(Brand.panel, in: RoundedRectangle(cornerRadius: 12))
                .overlay {
                    RoundedRectangle(cornerRadius: 12).strokeBorder(Color(.separator).opacity(0.6), lineWidth: 0.5)
                }
                .shadow(color: .black.opacity(0.22), radius: 8, y: 3)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("channelUrgentStrip")
    }

    private func urgentHeaderText(total: Int) -> String {
        if total == 1 {
            if let need = urgentNeeds.first {
                return "Needs you: \(need.title)"
            }
            if let alert = urgentBotAlerts.first {
                return "\(alert.jobName) \(alert.status == .error ? "failed" : "needs a look")"
            }
        }
        return "Needs attention across threads"
    }

    private func urgentNeedRow(_ line: InboxLine, now: Double) -> some View {
        Button {
            if let coord = line.session?.coordinator {
                onJumpChannel(coord.workspace, coord.channelId)
            } else if let session = line.session {
                onOpenSession(session.name)
            } else if case .past(let conv) = line.item {
                onOpenPast(conv)
            }
        } label: {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: "questionmark")
                    .font(.caption.weight(.heavy))
                    .foregroundStyle(Brand.waiting)
                    .padding(.top, 2)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(line.title)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        Text(InboxText.ago(line.since, now: now))
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .monospacedDigit()
                    }
                    if let place = line.place {
                        Text(place)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    if let words = line.words, !words.isEmpty {
                        Text(Inline.summary(words))
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                }
            }
            .padding(8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Brand.workspace, in: RoundedRectangle(cornerRadius: 8))
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("urgentNeed-\(line.id)")
    }

    private func urgentBotRow(_ post: BotPost, now: Double) -> some View {
        let isError = post.status == .error
        let chName = channelName(workspace: post.workspace, channelId: post.channelId)
        let wsName = Drawer.name(of: Channels.normalizeDir(post.workspace).isEmpty ? post.workspace : Channels.normalizeDir(post.workspace))
        return Button {
            onJumpChannel(post.workspace, post.channelId)
        } label: {
            HStack(alignment: .top, spacing: 8) {
                Circle()
                    .fill(isError ? Color.red : Brand.waiting)
                    .frame(width: 8, height: 8)
                    .padding(.top, 4)
                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(post.jobName)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                        Text(isError ? "Failed" : "Needs look")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(isError ? Color.red : Brand.waiting)
                        Spacer(minLength: 4)
                        Text(InboxText.ago(post.endedAt ?? post.startedAt, now: now))
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .monospacedDigit()
                    }
                    Text("\(wsName) · #\(chName)")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                    if !post.summary.isEmpty {
                        Text(post.summary)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                }
            }
            .padding(8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Brand.workspace, in: RoundedRectangle(cornerRadius: 8))
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("urgentBot-\(post.id)")
    }

    private func channelName(workspace: String, channelId: String) -> String {
        Channels.channelsForWorkspace(store.channels, workspace: workspace)
            .first(where: { $0.id == channelId })?.name ?? channelId
    }

    // MARK: - Bottom Composer Panel

    private var composerPanel: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let coordModel, !coordModel.ended {
                if let prompt = coordModel.prompt {
                    PromptBar(
                        prompt: prompt,
                        busy: coordModel.answering || coordModel.answered || coordModel.stopping,
                        maxHeight: max(260, screenHeight * 0.5),
                        sending: coordModel.answering,
                        answered: coordModel.answered,
                        folder: coordSession?.git?.cwd,
                        agent: coordModel.agentName,
                        onDeny: { text, shown in
                            await RowActions.deny(name: coordModel.name, shown, text, api: store.api)
                        },
                        onDismiss: prompt.kind == .trust ? nil : {
                            Task { await coordModel.dismiss(prompt) }
                        },
                        onPick: { pick, shown in
                            Task { await coordModel.answer(pick, to: shown) }
                        },
                        onAnswers: { qDraft, shown in
                            Task { await coordModel.answer(qDraft, to: shown) }
                        }
                    )
                    Divider()
                } else if coordModel.waitingUnknown {
                    Text("\(coordModel.agentName) is waiting. Open it on the Mac to answer.")
                        .font(.callout)
                        .foregroundStyle(.secondary)
                    Divider()
                }

                if showsCoordWorking {
                    let canStop = coordSession?.isChatCapable == true
                    let hasDraft = !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    WorkingRow(
                        waiting: !coordModel.working,
                        step: coordModel.log.latestStep,
                        stopping: coordModel.stopping || coordModel.redirecting,
                        onStop: canStop ? { Task { await coordModel.stop() } } : nil,
                        onStopAndSend: (canStop && coordModel.working && hasDraft) ? { stopAndSendCoordinator(coordModel) } : nil
                    )
                }

                if !coordModel.queued.isEmpty {
                    CoordinatorQueuedStrip(messages: coordModel.queued, busy: coordModel.unqueuing) {
                        Task { await coordModel.unqueue() }
                    }
                }
            }

            if coordinatorEnabled {
                HStack(spacing: 8) {
                    Button {
                        hideKeyboard()
                        onShowCoordinatorModelSheet()
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "cpu")
                                .font(.caption2)
                            Text(coordinatorModelChipLabel)
                                .lineLimit(1)
                            Image(systemName: "chevron.down")
                                .font(.system(size: 8, weight: .semibold))
                        }
                        .font(.caption.weight(.medium))
                        .foregroundStyle(.secondary)
                        .padding(.horizontal, 9)
                        .padding(.vertical, 4)
                        .background(.quaternary.opacity(0.7), in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Coordinator model: \(coordinatorModelChipLabel)")
                    .accessibilityIdentifier("coordinatorModelChip")

                    Spacer(minLength: 0)
                }
            }

            if dictation.preparing {
                Text("Getting speech ready…")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            } else if let note = dictation.note {
                Text(note)
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }

            if let error = sendError ?? coordModel?.lastError {
                Text(error)
                    .font(.caption)
                    .foregroundStyle(.red)
                    .accessibilityIdentifier("channelError")
            }

            InputBar(
                text: $draft,
                sending: waking || sending || sendingFiles || (coordModel?.sendingText ?? false) || (coordModel?.redirecting ?? false),
                listening: dictation.listening,
                onSend: send,
                onMicDown: { dictation.down(text: draft, vocabulary: vocabulary) },
                onMicUp: { _ in micUp() },
                placeholder: placeholderText,
                takeFocus: takeFocus,
                attachments: activeAttachments,
                mentionDir: dir,
                mentionSessions: Channels.workspaceSessions(store.sessions, workspace: dir),
                fetchFiles: { root in await store.files(root: root) },
                disabled: coordSession?.isSwitching == true,
                channelMode: true,
                modelOptions: modelOptions
            )
        }
        .padding(.horizontal)
        .padding(.vertical, 10)
        .frame(maxWidth: .infinity)
        .background(Brand.workspace)
    }

    // MARK: - Actions & Coordinator Lifecycle

    private func attachCoordinatorModel(name: String) -> ChatModel {
        if let existing = coordModel, existing.name == name, !existing.ended {
            existing.onUnqueued = { text in
                draft = draft.isEmpty ? text : draft + "\n" + text
            }
            existing.open()
            return existing
        }
        coordModel?.onUnqueued = nil
        coordModel?.close()
        let warmed = ChatModel.warm(name, store: store)
        let model = warmed.ended ? ChatModel(name: name, store: store) : warmed
        coordBaselineHistories = model.histories
        model.onUnqueued = { text in
            draft = draft.isEmpty ? text : draft + "\n" + text
        }
        model.open()
        coordModel = model
        return model
    }

    private func syncCoordinatorModel() {
        if let name = activeCoordName {
            _ = attachCoordinatorModel(name: name)
        } else if let existing = coordModel {
            if !existing.log.messages.isEmpty {
                asleepMessages = existing.log.messages
            }
            existing.onUnqueued = nil
            existing.close()
            coordModel = nil
            coordBaselineHistories = 0
        }
    }

    private func fetchAsleepMessages() async {
        guard activeCoordName == nil,
              store.connection == .online,
              store.channels != nil,
              !coordinatorUnsupported else {
            asleepLoading = false
            return
        }
        let reqKey = channelKey
        asleepLoading = true
        defer {
            if channelKey == reqKey {
                asleepLoading = false
            }
        }
        do {
            let res = try await store.coordinatorMessages(channelId: channel.id, dir: dir)
            guard !Task.isCancelled, channelKey == reqKey else { return }
            asleepMessages = res.messages
            asleepModel = res.model
        } catch APIError.notFound {
            guard !Task.isCancelled, channelKey == reqKey else { return }
            if store.channels?.coordinators == nil {
                coordinatorUnsupported = true
            }
        } catch {
            // Transient offline or server error (including "no such channel"): never latch coordinatorUnsupported.
        }
    }

    private func markBotPostsSeenIfNeeded() async {
        let sig = unreadBotSig
        guard !sig.isEmpty,
              scenePhase == .active,
              !covered,
              store.connection == .online else {
            if sig.isEmpty, lastSeenBotSig?.key == channelKey {
                lastSeenBotSig = nil
            }
            return
        }
        let reqKey = channelKey
        let sigKey = "\(reqKey)\0\(sig)"
        if markingBotSeenKey == sigKey { return }
        if let prev = lastSeenBotSig,
           prev.key == reqKey,
           prev.sig == sig,
           Date().timeIntervalSince(prev.at) < 3 {
            return
        }
        lastSeenBotSig = BotSeenStamp(key: reqKey, sig: sig, at: Date())
        markingBotSeenKey = sigKey
        defer {
            if markingBotSeenKey == sigKey {
                markingBotSeenKey = nil
            }
        }
        do {
            _ = try await store.markBotPostsSeen(dir: dir, channelId: channel.id)
        } catch {
            if lastSeenBotSig?.key == reqKey && lastSeenBotSig?.sig == sig {
                lastSeenBotSig = nil
            }
        }
    }

    private func send() {
        let raw = draft
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        let attachments = activeAttachments
        let hasFiles = attachments?.isEmpty == false

        if let match = Channels.leadingModelMention(in: raw, catalog: modelOptions) {
            let isChatable = match.option.harness != "shell" && match.option.harness != "run" && match.option.harness != "custom"
            guard !sending, !sendingFiles, !waking else { return }
            if !isChatable {
                if !match.prompt.isEmpty || hasFiles {
                    sendError = "@\(match.option.slug) opens a terminal without an initial message or attachments — send @\(match.option.slug) by itself."
                    return
                }
                sending = true
                sendError = nil
                let reqKey = channelKey
                let reqDraftKey = draftKey
                Task {
                    defer {
                        if channelKey == reqKey { sending = false }
                    }
                    do {
                        let name = try await store.start(
                            dir: dir,
                            kind: match.option.kind,
                            channelId: channel.id
                        )
                        guard !Task.isCancelled, isVisible, channelKey == reqKey else { return }
                        clearSentDraft(raw, expectedChannelKey: reqKey, draftKey: reqDraftKey)
                        onOpenSession(name)
                    } catch {
                        guard !Task.isCancelled, isVisible, channelKey == reqKey else { return }
                        sendError = Store.words(for: error)
                    }
                }
                return
            }

            sending = true
            sendingFiles = hasFiles
            sendError = nil
            let reqKey = channelKey
            let reqDraftKey = draftKey
            Task {
                defer {
                    if channelKey == reqKey {
                        sending = false
                        sendingFiles = false
                    }
                }
                let files: [String]
                if let attachments, !attachments.isEmpty {
                    guard let uploaded = await attachments.paths() else { return }
                    files = uploaded
                } else {
                    files = []
                }
                guard !Task.isCancelled, isVisible, channelKey == reqKey else { return }
                let fileRefs = files.map { "@\($0)" }.joined(separator: " ")
                let composedPrompt: String?
                if !fileRefs.isEmpty && !match.prompt.isEmpty {
                    composedPrompt = "\(fileRefs)\n\(match.prompt)"
                } else if !fileRefs.isEmpty {
                    composedPrompt = fileRefs
                } else {
                    composedPrompt = match.prompt.isEmpty ? nil : match.prompt
                }
                do {
                    let name = try await store.start(
                        dir: dir,
                        kind: match.option.kind,
                        prompt: composedPrompt,
                        channelId: channel.id,
                        model: match.option.model
                    )
                    guard !Task.isCancelled, isVisible, channelKey == reqKey else { return }
                    clearSentDraft(raw, expectedChannelKey: reqKey, draftKey: reqDraftKey)
                    attachments?.sent(files)
                    onOpenSession(name)
                } catch {
                    guard !Task.isCancelled, isVisible, channelKey == reqKey else { return }
                    sendError = Store.words(for: error)
                }
            }
            return
        }

        if !coordinatorEnabled {
            guard !trimmed.isEmpty, !sending, !waking else { return }
            sending = true
            sendError = nil
            let reqKey = channelKey
            let reqDraftKey = draftKey
            Task {
                defer { sending = false }
                do {
                    let name = try await store.start(dir: dir, prompt: trimmed, channelId: channel.id)
                    guard !Task.isCancelled, isVisible, channelKey == reqKey else { return }
                    clearSentDraft(raw, expectedChannelKey: reqKey, draftKey: reqDraftKey)
                    onOpenSession(name)
                } catch {
                    guard !Task.isCancelled, isVisible, channelKey == reqKey else { return }
                    sendError = Store.words(for: error)
                }
            }
            return
        }

        guard !trimmed.isEmpty || hasFiles, !sending, !sendingFiles, !waking, coordSession?.isSwitching != true else { return }
        sendError = nil
        let reqKey = channelKey
        let reqDraftKey = draftKey

        if let existing = coordModel, !existing.ended {
            sending = true
            sendingFiles = hasFiles
            let baseline = coordBaselineHistories
            Task {
                defer {
                    if channelKey == reqKey {
                        sending = false
                        sendingFiles = false
                    }
                }
                let files: [String]
                if let attachments, !attachments.isEmpty {
                    guard let uploaded = await attachments.paths() else { return }
                    files = uploaded
                } else {
                    files = []
                }
                guard !Task.isCancelled, isVisible, channelKey == reqKey else { return }
                if existing.histories <= baseline || existing.starting {
                    let status = await waitForCoordinatorSocket(existing, baselineHistories: baseline)
                    guard !Task.isCancelled, isVisible, channelKey == reqKey else { return }
                    switch status {
                    case .ready:
                        break
                    case .blockedOnPrompt:
                        return
                    case .failed:
                        if sendError == nil && existing.lastError == nil {
                            sendError = ChatModel.notSent
                        }
                        return
                    }
                }
                let sentOk = await existing.send(raw, files: files)
                guard !Task.isCancelled, isVisible, channelKey == reqKey else { return }
                if sentOk {
                    clearSentDraft(raw, expectedChannelKey: reqKey, draftKey: reqDraftKey)
                    attachments?.sent(files)
                }
            }
            return
        }

        waking = true
        sendingFiles = hasFiles
        Task {
            defer {
                if channelKey == reqKey {
                    waking = false
                    sendingFiles = false
                }
            }
            let files: [String]
            if let attachments, !attachments.isEmpty {
                guard let uploaded = await attachments.paths() else { return }
                files = uploaded
            } else {
                files = []
            }
            guard !Task.isCancelled, isVisible, channelKey == reqKey else { return }
            do {
                let res = try await store.wakeCoordinator(channelId: channel.id, dir: dir)
                guard !Task.isCancelled, isVisible, channelKey == reqKey else { return }
                wokenCoordName = res.name
                let model = attachCoordinatorModel(name: res.name)
                let baseline = coordBaselineHistories
                let status = await waitForCoordinatorSocket(model, baselineHistories: baseline)
                guard !Task.isCancelled, isVisible, channelKey == reqKey else { return }
                switch status {
                case .ready:
                    break
                case .blockedOnPrompt:
                    return
                case .failed:
                    if sendError == nil && model.lastError == nil {
                        sendError = ChatModel.notSent
                    }
                    return
                }
                let sentOk = await model.send(raw, files: files)
                guard !Task.isCancelled, isVisible, channelKey == reqKey else { return }
                if sentOk {
                    clearSentDraft(raw, expectedChannelKey: reqKey, draftKey: reqDraftKey)
                    attachments?.sent(files)
                }
            } catch APIError.notFound {
                guard !Task.isCancelled, isVisible, channelKey == reqKey else { return }
                if store.channels?.coordinators == nil {
                    coordinatorUnsupported = true
                    if files.isEmpty && !trimmed.isEmpty {
                        do {
                            let name = try await store.start(dir: dir, prompt: trimmed, channelId: channel.id)
                            guard !Task.isCancelled, isVisible, channelKey == reqKey else { return }
                            clearSentDraft(raw, expectedChannelKey: reqKey, draftKey: reqDraftKey)
                            onOpenSession(name)
                        } catch {
                            guard !Task.isCancelled, isVisible, channelKey == reqKey else { return }
                            sendError = Store.words(for: error)
                        }
                    } else {
                        sendError = "Channel coordinators aren't supported on this server. Send again to start a thread."
                    }
                } else {
                    sendError = Store.words(for: APIError.notFound)
                }
            } catch {
                guard !Task.isCancelled, isVisible, channelKey == reqKey else { return }
                sendError = Store.words(for: error)
            }
        }
    }

    private func stopAndSendCoordinator(_ model: ChatModel) {
        guard coordSession?.isChatCapable == true, coordSession?.isSwitching != true else { return }
        let raw = draft
        guard !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        let reqKey = channelKey
        let reqDraftKey = draftKey
        Task {
            let sentOk = await model.stopAndSend(raw)
            guard !Task.isCancelled, isVisible, channelKey == reqKey else { return }
            if sentOk {
                clearSentDraft(raw, expectedChannelKey: reqKey, draftKey: reqDraftKey)
            }
        }
    }

    private enum CoordinatorSocketWaitResult {
        case ready
        case blockedOnPrompt
        case failed
    }

    private func waitForCoordinatorSocket(_ model: ChatModel, baselineHistories: Int) async -> CoordinatorSocketWaitResult {
        let deadline = Date.now.addingTimeInterval(12)
        while (model.histories <= baselineHistories || model.starting)
            && model.prompt == nil
            && !model.ended
            && !model.noChat
            && Date.now < deadline {
            if Task.isCancelled || !isVisible { return .failed }
            try? await Task.sleep(for: .milliseconds(50))
        }
        if model.ended || model.noChat { return .failed }
        if model.prompt != nil { return .blockedOnPrompt }
        if model.histories > baselineHistories && !model.starting {
            return .ready
        }
        return .failed
    }

    private func clearSentDraft(_ sent: String, expectedChannelKey: String, draftKey: String) {
        if channelKey == expectedChannelKey {
            let left = DraftText.afterSend(draft, sent: sent)
            draft = left
            DraftBox.set(left, for: draftKey)
        } else {
            let saved = DraftBox.text(for: draftKey)
            let left = DraftText.afterSend(saved, sent: sent)
            DraftBox.set(left, for: draftKey)
        }
    }

    private func openBotThread(_ post: BotPost) {
        guard let sid = post.threadSessionId, !sid.isEmpty else { return }
        let wsSessions = Channels.workspaceSessions(store.sessions, workspace: dir)
        if let live = wsSessions.first(where: { $0.sessionId == sid || ($0.segmentIds ?? []).contains(sid) }) {
            onOpenSession(live.name)
            return
        }
        if let conv = earlier.first(where: { $0.sessionId == sid }) {
            onOpenPast(conv)
            return
        }
        let fallback = Conversation(
            sessionId: sid,
            title: post.jobName,
            updatedAt: post.endedAt ?? post.startedAt,
            unread: post.unread,
            harness: post.threadHarness ?? "claude",
            channelId: post.channelId,
            createdAt: post.startedAt
        )
        onOpenPast(fallback)
    }

    private func dismissBotPost(_ post: BotPost) {
        guard !deletingBotIds.contains(post.id) else { return }
        deletingBotIds.insert(post.id)
        Task {
            defer { deletingBotIds.remove(post.id) }
            do {
                try await store.deleteBotPost(id: post.id)
            } catch APIError.notFound {
                // Already deleted on server.
            } catch APIError.server(let message) where message == "no such bot post" {
                // Already deleted on server.
            } catch {
                actions.failure = "Couldn't dismiss \(post.jobName). " + Store.words(for: error)
            }
        }
    }

    private func micUp() {
        Task {
            if let text = await dictation.up() {
                draft = text
            }
        }
    }

    private func hideKeyboard() {
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }
}

// MARK: - Thread Card

private struct ChannelThreadCard: View {
    let dir: String
    let item: ChannelThreadItem
    let now: Double
    let actions: RowActions
    let onOpenSession: (String) -> Void
    let onOpenPast: (Conversation) -> Void
    let onMoveThread: (ChannelThreadItem) -> Void
    let onTogglePin: (ChannelThreadItem) -> Void
    var takeFocus: Binding<Bool>? = nil

    @Environment(Store.self) private var store

    private var session: Session? { item.session }
    private var conversation: Conversation? { item.conversation }

    private var isWaiting: Bool {
        session?.state == .waiting
    }

    private var isUnread: Bool {
        if let session { return session.unread == true }
        if let conversation { return conversation.unread == true }
        return false
    }

    private var pill: SessionPill? {
        session?.pill ?? conversation?.pill
    }

    private var marker: SessionMarker? {
        session?.marker ?? conversation?.marker
    }

    private var preview: String? {
        if let session {
            let raw = Inbox.asked(session.prompt) ?? session.note?.text ?? session.run?.command
            let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed?.isEmpty == false ? trimmed : nil
        }
        if let conversation {
            let raw = conversation.note?.text ?? conversation.openingPrompt
            let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines)
            return trimmed?.isEmpty == false ? trimmed : nil
        }
        return nil
    }

    private var branch: String? {
        guard let session else { return nil }
        return session.work?.branch ?? session.git?.branch
    }

    private var prSummary: String? {
        session.flatMap(WorkText.pr)
    }

    private var overlapBadge: String? {
        session.flatMap { OverlapText.badgeLabel($0.overlaps) }
    }

    var body: some View {
        Button {
            switch item.kind {
            case .live(let s): onOpenSession(s.name)
            case .archived(let c): onOpenPast(c)
            }
        } label: {
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .center, spacing: 6) {
                    statusGlyph
                    if let marker {
                        MarkerBadge(marker: marker)
                    }
                    Text(item.title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.primary)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                    if item.pinned {
                        Image(systemName: "pin.fill")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .accessibilityLabel("Pinned")
                    }
                    Spacer(minLength: 4)
                    if let pill {
                        PillBadge(pill: pill)
                    }
                }

                if let preview {
                    Text(Inline.summary(preview))
                        .font(.footnote)
                        .foregroundStyle(isWaiting ? Brand.waiting : .secondary)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                }

                HStack(spacing: 6) {
                    if !item.isLive {
                        Text("Archived")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(.quaternary, in: Capsule())
                    }
                    if let branch, !branch.isEmpty {
                        Label(branch, systemImage: "arrow.triangle.branch")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    if let prSummary {
                        Text(prSummary)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    if let overlapBadge {
                        OverlapBadge(label: overlapBadge, isConflict: overlapBadge == "Conflict")
                    }
                    if let replies = conversation?.replyCount, replies > 0 {
                        Text("\(replies) \(replies == 1 ? "reply" : "replies")")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                    }
                    Spacer(minLength: 4)
                    Text(InboxText.ago(item.updatedAt, now: now))
                        .font(.caption2)
                        .foregroundStyle(.tertiary)
                        .monospacedDigit()
                    if isUnread && session == nil {
                        Circle()
                            .fill(.blue)
                            .frame(width: 7, height: 7)
                            .accessibilityLabel("Unread")
                    }
                }
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                isWaiting ? Brand.waiting.opacity(0.06) : Color(.secondarySystemBackground),
                in: RoundedRectangle(cornerRadius: 12)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 12)
                    .strokeBorder(
                        isWaiting ? Brand.waiting.opacity(0.4) : Color.primary.opacity(0.08),
                        lineWidth: 1
                    )
            )
            .contentShape(RoundedRectangle(cornerRadius: 12))
        }
        .buttonStyle(.plain)
        .contextMenu { menu }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("threadCard-\(item.id)")
    }

    @ViewBuilder
    private var statusGlyph: some View {
        if let session {
            switch session.mark {
            case .asking:
                Image(systemName: "questionmark")
                    .font(.caption.weight(.heavy))
                    .foregroundStyle(Brand.waiting)
                    .frame(width: 14, height: 14)
                    .accessibilityLabel("Asking you something")
            case .unread:
                Circle()
                    .fill(.blue)
                    .frame(width: 8, height: 8)
                    .frame(width: 14, height: 14)
                    .accessibilityLabel("Unread")
            case .working:
                ProgressView()
                    .controlSize(.mini)
                    .frame(width: 14, height: 14)
                    .accessibilityLabel("Working")
            case .none:
                Circle()
                    .fill(Color.green.opacity(0.7))
                    .frame(width: 7, height: 7)
                    .frame(width: 14, height: 14)
                    .accessibilityLabel("Active")
            }
        } else {
            Image(systemName: "archivebox")
                .font(.caption2)
                .foregroundStyle(.tertiary)
                .frame(width: 14, height: 14)
                .accessibilityLabel("Archived")
        }
    }

    @ViewBuilder
    private var menu: some View {
        Button(item.pinned ? "Unpin" : "Pin", systemImage: item.pinned ? "pin.slash" : "pin") {
            onTogglePin(item)
        }
        Button("Move to channel…", systemImage: "arrow.right.square") {
            onMoveThread(item)
        }
        Divider()
        switch item.kind {
        case .live(let s):
            if s.state == .working && s.isChatCapable {
                Button("Stop", systemImage: "stop.fill") {
                    Task { await actions.stop(s, api: store.api) }
                }
            }
            if s.unread == true, let sid = s.sessionId {
                Button("Mark read", systemImage: "envelope.open") {
                    Task { await actions.markRead(sid, api: store.api) }
                }
            }
            if s.supportsHandoff {
                let writing = s.handoff?.state == .writing
                Button("Continue in new session", systemImage: "arrow.turn.down.right") {
                    Task { await actions.handoff(s, api: store.api) }
                }
                .disabled(writing)
            }
            MarkerMenu(
                current: s.marker,
                onSet: { store.setMarker(key: s.markerKey, marker: $0) },
                onClear: { store.clearMarker(key: s.markerKey) }
            )
            Button("Archive / Close", systemImage: "xmark.circle", role: .destructive) {
                actions.pendingEnd = s
            }
        case .archived(let c):
            Button("Resume", systemImage: "arrow.clockwise") {
                Task {
                    do {
                        let name = try await store.start(dir: dir, resume: c.sessionId, channelId: item.channelId)
                        onOpenSession(name)
                    } catch {
                        actions.failure = "Couldn't resume it. " + Store.words(for: error)
                    }
                }
            }
            if c.unread == true {
                Button("Mark read", systemImage: "envelope.open") {
                    Task { await actions.markRead(c.sessionId, api: store.api) }
                }
            }
            MarkerMenu(
                current: c.marker,
                onSet: { store.setMarker(key: c.sessionId, marker: $0) },
                onClear: { store.clearMarker(key: c.sessionId) }
            )
        }
    }
}

// MARK: - Supporting Views & Models

private enum DisplayTimelineItem: Identifiable {
    case message(key: String, at: Double, message: ChatMessage)
    case steps(key: String, at: Double, tools: [ChatMessage])
    case agent(key: String, at: Double, message: ChatMessage)
    case thread(ChannelThreadItem, at: Double)
    case bot(BotPost, at: Double)

    var id: String {
        switch self {
        case .message(let key, _, _): key
        case .steps(let key, _, _): key
        case .agent(let key, _, _): key
        case .thread(let item, _): item.id
        case .bot(let post, _): "bot:\(post.id)"
        }
    }

    var at: Double {
        switch self {
        case .message(_, let at, _): at
        case .steps(_, let at, _): at
        case .agent(_, let at, _): at
        case .thread(_, let at): at
        case .bot(_, let at): at
        }
    }

    static func build(from entries: [ChannelTimelineEntry], pendingToolIds: Set<String>) -> [DisplayTimelineItem] {
        var out: [DisplayTimelineItem] = []
        var toolRun: [(key: String, at: Double, message: ChatMessage)] = []

        func flush() {
            guard let first = toolRun.first else { return }
            out.append(.steps(key: "steps-\(first.key)", at: first.at, tools: toolRun.map(\.message)))
            toolRun.removeAll(keepingCapacity: true)
        }

        for entry in entries {
            switch entry {
            case .row(let key, let at, let message):
                if pendingToolIds.contains(message.id) { continue }
                if message.role == .tool {
                    if ChatRows.isAgentTool(message) {
                        flush()
                        out.append(.agent(key: key, at: at, message: message))
                    } else {
                        toolRun.append((key: key, at: at, message: message))
                    }
                } else {
                    flush()
                    out.append(.message(key: key, at: at, message: message))
                }
            case .thread(let item):
                flush()
                let stamp = item.createdAt > 0 ? item.createdAt : item.updatedAt
                out.append(.thread(item, at: stamp))
            case .bot(let post):
                flush()
                out.append(.bot(post, at: post.startedAt))
            }
        }
        flush()
        return out
    }

    static func dayBefore(_ items: [DisplayTimelineItem], now: Double) -> [String: String] {
        var out: [String: String] = [:]
        var prevAt: Double = 0
        for item in items {
            let stamp = item.at
            if stamp > 0 {
                if prevAt == 0 || !ChatDates.sameDay(prevAt, stamp) {
                    out[item.id] = ChatDates.dayLabel(stamp, now: now)
                }
                prevAt = stamp
            }
        }
        return out
    }

    static func newestReplyId(_ items: [DisplayTimelineItem]) -> String? {
        for item in items.reversed() {
            if case .message(_, _, let message) = item,
               message.role == .assistant,
               !(message.text ?? "").isEmpty {
                return message.id
            }
        }
        return nil
    }
}

private struct ChannelDayDivider: View {
    let label: String

    var body: some View {
        HStack(spacing: 8) {
            Rectangle().fill(.quaternary).frame(height: 1)
            Text(label)
                .font(.caption2.weight(.medium))
                .foregroundStyle(.tertiary)
                .fixedSize()
            Rectangle().fill(.quaternary).frame(height: 1)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 2)
        .accessibilityIdentifier("dayDivider")
    }
}

private struct CoordinatorLiveDraftRow: View {
    let model: ChatModel

    var body: some View {
        if !model.liveDraft.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                Text(model.liveDraft)
                    .font(.callout)
                    .foregroundStyle(.primary.opacity(0.85))
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text("Writing…")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            .accessibilityIdentifier("coordinator.draft")
        }
    }
}

private struct CoordinatorDraftScrollObserver: View {
    let model: ChatModel
    let atBottom: Bool
    let proxy: ScrollViewProxy
    let bottomId: String

    var body: some View {
        Color.clear
            .allowsHitTesting(false)
            .accessibilityHidden(true)
            .onChange(of: model.liveDraft) { _, text in
                if !text.isEmpty, atBottom {
                    proxy.scrollTo(bottomId, anchor: .bottom)
                }
            }
    }
}

private struct CoordinatorReconnectingBar: View {
    let retryAt: Date?
    let onTryNow: () -> Void

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            let secs = retryAt.map { Int($0.timeIntervalSince(context.date).rounded(.up)) } ?? 0
            HStack(spacing: 8) {
                Text("Reconnecting…")
                    .font(.footnote)
                if secs > 0 {
                    Text("Trying again in \(secs)s")
                        .font(.footnote.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
                Button("Try now", action: onTryNow)
                    .font(.footnote.weight(.semibold))
                    .buttonStyle(.borderless)
            }
            .padding(.horizontal)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity)
            .background(Brand.sidebar)
            .overlay(alignment: .bottom) { Divider() }
        }
    }
}

private struct CoordinatorQueuedStrip: View {
    let messages: [String]
    let busy: Bool
    let onEdit: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Image(systemName: "clock")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Text("Queued, sends when this reply ends")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Spacer(minLength: 0)
                Button("Edit", action: onEdit)
                    .font(.caption.weight(.semibold))
                    .buttonStyle(.borderless)
                    .disabled(busy)
            }
            ForEach(Array(messages.enumerated()), id: \.offset) { _, text in
                Text(text)
                    .font(.footnote)
                    .foregroundStyle(.primary)
                    .lineLimit(3)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(.quaternary.opacity(0.6), in: RoundedRectangle(cornerRadius: 8))
                    .overlay(
                        RoundedRectangle(cornerRadius: 8)
                            .strokeBorder(.tertiary, style: StrokeStyle(lineWidth: 1, dash: [4, 3]))
                    )
            }
        }
    }
}

private struct CoordFetchKey: Equatable {
    let dir: String
    let channelId: String
    let online: Bool
    let hasCoord: Bool
    let unsupported: Bool
}

private struct BotSeenKey: Equatable {
    let dir: String
    let channelId: String
    let sig: String
    let looking: Bool
}

private struct CoordSeenKey: Equatable {
    let conversation: String?
    let unread: Bool
    let looking: Bool
}

private struct BotSeenStamp: Equatable {
    let key: String
    let sig: String
    let at: Date
}
