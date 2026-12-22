import Foundation
import Testing
@testable import BlimpKit

private func makeUTCCalendar() -> Calendar {
    var cal = Calendar(identifier: .gregorian)
    cal.timeZone = TimeZone(secondsFromGMT: 0) ?? .current
    return cal
}

private func utcMs(_ cal: Calendar, year: Int, month: Int, day: Int, hour: Int = 10, minute: Int = 0, second: Int = 0) -> Double {
    let comps = DateComponents(calendar: cal, timeZone: cal.timeZone, year: year, month: month, day: day, hour: hour, minute: minute, second: second)
    return (cal.date(from: comps)?.timeIntervalSince1970 ?? 0) * 1000
}

private func mkSession(
    name: String = "repo-1",
    created: Double = 100,
    dir: String = "/w/repo",
    kind: String = "claude",
    sessionId: String? = nil,
    title: String = "Fix auth",
    updatedAt: Double? = nil,
    state: SessionState = .done,
    stateSince: Double? = nil,
    prompt: Prompt? = nil,
    unread: Bool? = nil,
    note: Note? = nil,
    workspaceDir: String? = nil,
    channelId: String? = nil,
    pinned: Bool? = nil,
    segmentIds: [String]? = nil,
    coordinator: SessionCoordinator? = nil,
    assistant: Bool? = nil,
    model: String? = nil
) -> Session {
    Session(
        name: name,
        created: created,
        dir: dir,
        kind: kind,
        sessionId: sessionId,
        title: title,
        updatedAt: updatedAt,
        state: state,
        stateSince: stateSince,
        prompt: prompt,
        unread: unread,
        note: note,
        assistant: assistant,
        model: model,
        workspaceDir: workspaceDir,
        channelId: channelId,
        pinned: pinned,
        segmentIds: segmentIds,
        coordinator: coordinator
    )
}

private func mkConv(
    sessionId: String = "11111111-1111-1111-1111-111111111111",
    title: String = "Old fix",
    updatedAt: Double = 50_000,
    createdAt: Double? = nil,
    channelId: String? = nil,
    pinned: Bool? = nil,
    unread: Bool? = nil
) -> Conversation {
    Conversation(
        sessionId: sessionId,
        title: title,
        updatedAt: updatedAt,
        unread: unread,
        channelId: channelId,
        pinned: pinned,
        createdAt: createdAt
    )
}

private func mkMessage(id: String, at: Double, role: ChatRole = .user, text: String? = "hi") -> ChatMessage {
    ChatMessage(
        id: id,
        at: at,
        role: role,
        text: text,
        name: nil,
        summary: nil,
        input: nil,
        output: nil,
        error: nil
    )
}

private func mkBotPost(
    id: String = "post_11111111",
    workspace: String = "/w/repo",
    channelId: String = "general",
    status: ScheduledJobStatus = .ok,
    startedAt: Double = 1_000,
    endedAt: Double? = 1_500,
    threadSessionId: String? = nil,
    unread: Bool? = nil
) -> BotPost {
    BotPost(
        id: id,
        workspace: workspace,
        channelId: channelId,
        jobId: "job_11111111",
        jobName: "Nightly check",
        actionKind: "shell",
        status: status,
        startedAt: startedAt,
        endedAt: endedAt,
        summary: "Summary",
        threadSessionId: threadSessionId,
        unread: unread
    )
}

private func mkSchedule(
    id: String = "job_11111111",
    workspace: String = "/w/repo",
    channelId: String = "general",
    enabled: Bool = true,
    schedule: JobSchedule = .every(minutes: 30),
    action: JobAction = .shell(command: "bun test"),
    lastStatus: ScheduledJobStatus? = .ok,
    nextRunAt: Double? = nil
) -> ScheduledJob {
    ScheduledJob(
        id: id,
        workspace: workspace,
        channelId: channelId,
        name: "Nightly check",
        enabled: enabled,
        schedule: schedule,
        action: action,
        createdAt: 100,
        updatedAt: 100,
        lastStatus: lastStatus,
        nextRunAt: nextRunAt
    )
}

@Test func normalizeDirAndSameDirHandleTrailingSlashesDotsAndPrivatePrefixes() {
    #expect(Channels.normalizeDir("") == "")
    #expect(Channels.normalizeDir("   ") == "")
    #expect(Channels.normalizeDir("/") == "/")
    #expect(Channels.normalizeDir("/w//repo/./") == "/w/repo")
    #expect(Channels.normalizeDir("/w/other/../repo/") == "/w/repo")
    #expect(Channels.normalizeDir("rel//path/") == "rel/path")

    #expect(Channels.sameDir("/w/repo/", "/w/repo"))
    #expect(Channels.sameDir("/w//repo/./", "/w/other/../repo"))
    #expect(Channels.sameDir("/private/tmp/repo/", "/tmp/repo"))
    #expect(Channels.sameDir("/private/var/folders/x", "/var/folders/x/"))
    #expect(!Channels.sameDir("/w/repo", "/w/other"))
    #expect(!Channels.sameDir("", "/w/repo"))
}

@Test func channelsForWorkspaceOrdersGeneralFirstThenOrderThenRemainingByCreatedAt() {
    #expect(Channels.channelsForWorkspace(nil, workspace: "/w/repo") == [Channels.generalChannel])
    #expect(Channels.channelsForWorkspace(ChannelsState(), workspace: "/w/repo") == [Channels.generalChannel])

    let chA = Channel(id: "ch_aaaaaaaa", name: "bugs", createdAt: 10)
    let chB = Channel(id: "ch_bbbbbbbb", name: "infra", createdAt: 20)
    let chC = Channel(id: "ch_cccccccc", name: "docs", createdAt: 30)
    let state = ChannelsState(
        workspaces: [
            "/w/repo": WorkspaceChannels(
                channels: [chC, chB, chA],
                order: ["ch_cccccccc", "ch_missing", "ch_aaaaaaaa"]
            )
        ]
    )
    #expect(Channels.channelsForWorkspace(state, workspace: "/w/repo/") == [Channels.generalChannel, chC, chA, chB])
}

@Test func workspaceSessionsFindCoordinatorAndCoordinatorModel() {
    let main = mkSession(name: "main", dir: "/w/repo")
    let wt = mkSession(name: "wt1", dir: "/w/repo/.claude/worktrees/wt1", workspaceDir: "/w/repo")
    let assistant = mkSession(name: "assistant", dir: "/w/repo", assistant: true)
    let coordGeneral = mkSession(
        name: "coord-111111111111-general",
        dir: "/home/u/.blimp/coordinators/111111111111/general",
        coordinator: SessionCoordinator(workspace: "/w/repo", channelId: "general"),
        model: "sonnet"
    )
    let coordBugs = mkSession(
        name: "coord-111111111111-ch_12345678",
        dir: "/home/u/.blimp/coordinators/111111111111/ch_12345678",
        coordinator: SessionCoordinator(workspace: "/w/repo", channelId: "ch_12345678"),
        model: "haiku"
    )
    let other = mkSession(name: "other", dir: "/w/other")

    let all = [main, wt, assistant, coordGeneral, coordBugs, other]
    #expect(Channels.workspaceSessions(all, workspace: "/w/repo").map(\.name) == ["main", "wt1"])
    #expect(Channels.workspaceSessions([wt], workspace: "/w/repo/.claude/worktrees/wt1").isEmpty)

    #expect(Channels.findChannelCoordinator(all, workspace: "/w/repo/", channelId: "general")?.name == "coord-111111111111-general")
    #expect(Channels.findChannelCoordinator(all, workspace: "/w/repo", channelId: "ch_missing") == nil)

    let state = ChannelsState(
        coordinators: [
            "coord-111111111111-ch_12345678": CoordinatorMeta(
                workspace: "/w/repo",
                channelId: "ch_12345678",
                model: "opus",
                updatedAt: 100
            )
        ]
    )
    #expect(Channels.coordinatorModel(for: state, workspace: "/w/repo", channelId: "ch_12345678", liveSession: coordBugs) == "opus")
    #expect(Channels.coordinatorModel(for: state, workspace: "/w/repo", channelId: "general", liveSession: coordGeneral) == "sonnet")
    #expect(Channels.coordinatorModel(for: nil, workspace: "/w/repo", channelId: "general", liveSession: nil) == nil)
}

@Test func bindingsAndBuildChannelThreadsDedupAndSortChronologically() {
    let state = ChannelsState(
        workspaces: [
            "/w/repo": WorkspaceChannels(channels: [Channel(id: "ch_12345678", name: "bugs", createdAt: 1)])
        ],
        bindings: [
            "name:s-moved": ThreadBinding(workspace: "/w/repo", channelId: "ch_12345678", pinned: true, updatedAt: 100),
            "44444444-4444-4444-4444-444444444444": ThreadBinding(workspace: "/w/repo", channelId: "ch_12345678", updatedAt: 100),
            "55555555-5555-5555-5555-555555555555": ThreadBinding(workspace: "/w/repo", channelId: "ch_deleted", updatedAt: 100),
        ]
    )
    let liveSwitched = mkSession(
        name: "s-moved",
        created: 30,
        sessionId: "22222222-2222-2222-2222-222222222222",
        updatedAt: 40_000,
        channelId: "general",
        segmentIds: ["11111111-1111-1111-1111-111111111111"]
    )
    let liveOlder = mkSession(name: "s-older", created: 10, updatedAt: 90_000, channelId: "ch_12345678")
    let liveDeleted = mkSession(name: "s-del", created: 5, sessionId: "55555555-5555-5555-5555-555555555555", updatedAt: 5_000)

    let prevSegment = mkConv(sessionId: "11111111-1111-1111-1111-111111111111", channelId: "ch_12345678")
    let archivedEarly = mkConv(sessionId: "44444444-4444-4444-4444-444444444444", updatedAt: 35_000, createdAt: 30_000, channelId: "general")

    #expect(Channels.sessionChannelId(liveSwitched, state: state, workspace: "/w/repo") == "ch_12345678")
    #expect(Channels.sessionPinned(liveSwitched, state: state, workspace: "/w/repo"))
    #expect(Channels.convChannelId(archivedEarly, state: state, workspace: "/w/repo") == "ch_12345678")
    #expect(!Channels.convPinned(archivedEarly, state: state, workspace: "/w/repo"))
    #expect(Channels.sessionChannelId(liveDeleted, state: state, workspace: "/w/repo") == Channels.generalId)

    let bugsItems = Channels.buildChannelThreads(
        channelId: "ch_12345678",
        sessions: [liveSwitched, liveOlder, liveDeleted],
        conversations: [prevSegment, archivedEarly],
        state: state,
        workspace: "/w/repo"
    )
    #expect(bugsItems.map(\.id) == [
        "live:s-older",
        "archived:44444444-4444-4444-4444-444444444444",
        "live:s-moved",
    ])
    #expect(bugsItems[0].isLive && bugsItems[0].threadKey == "name:s-older")
    #expect(!bugsItems[1].isLive && bugsItems[1].threadKey == "44444444-4444-4444-4444-444444444444")
    #expect(bugsItems[2].pinned && bugsItems[2].threadKey == "22222222-2222-2222-2222-222222222222")

    let generalItems = Channels.buildChannelThreads(
        channelId: Channels.generalId,
        sessions: [liveSwitched, liveOlder, liveDeleted],
        conversations: [prevSegment, archivedEarly],
        state: state,
        workspace: "/w/repo"
    )
    #expect(generalItems.map(\.id) == ["live:s-del"])
}

@Test func buildChannelTimelineCarriesLastRowAtAndSuppressesUnpinnedArchivedBotThreads() {
    let m0 = mkMessage(id: "c0", at: 0, role: .compacted, text: nil)
    let m1 = mkMessage(id: "u1", at: 200, role: .user, text: "status?")
    let mZero = mkMessage(id: "c1", at: 0, role: .compacted, text: nil)
    let m2 = mkMessage(id: "a1", at: 400, role: .assistant, text: "Done.")

    let botUnpinned = mkBotPost(id: "post_1", status: .ok, startedAt: 150, threadSessionId: "sess-bot-unpinned")
    let botPinned = mkBotPost(id: "post_2", status: .attention, startedAt: 250, threadSessionId: "sess-bot-pinned", unread: true)
    let botLive = mkBotPost(id: "post_3", status: .ok, startedAt: 350, threadSessionId: "sess-bot-live")

    let tSuppressed = ChannelThreadItem(
        kind: .archived(mkConv(sessionId: "sess-bot-unpinned", updatedAt: 170, createdAt: 160)),
        id: "archived:sess-bot-unpinned",
        channelId: "general",
        pinned: false,
        createdAt: 160,
        updatedAt: 170,
        title: "Suppressed"
    )
    let tPinned = ChannelThreadItem(
        kind: .archived(mkConv(sessionId: "sess-bot-pinned", updatedAt: 270, createdAt: 260, pinned: true)),
        id: "archived:sess-bot-pinned",
        channelId: "general",
        pinned: true,
        createdAt: 260,
        updatedAt: 270,
        title: "Pinned"
    )
    let tLive = ChannelThreadItem(
        kind: .live(mkSession(name: "bot-live", created: 0.36, sessionId: "sess-bot-live", updatedAt: 370)),
        id: "live:bot-live",
        channelId: "general",
        pinned: false,
        createdAt: 360,
        updatedAt: 370,
        title: "Bot live"
    )

    let timeline = Channels.buildChannelTimeline(
        coordMessages: [m0, m1, mZero, m2],
        threads: [tSuppressed, tPinned, tLive],
        botPosts: [botUnpinned, botPinned, botLive]
    )

    #expect(timeline.map(\.id) == [
        "row:c0",
        "bot:post_1",
        "row:u1",
        "row:c1",
        "bot:post_2",
        "archived:sess-bot-pinned",
        "bot:post_3",
        "live:bot-live",
        "row:a1",
    ])
    #expect(timeline.map(\.at) == [0, 150, 200, 200, 250, 260, 350, 360, 400])
}

@Test func channelBadgesEnforceQuietWhenGreenAndRollUpCoordinatorAndBotAlerts() {
    let ownedId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"
    let pinnedOwnedId = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"
    let state = ChannelsState(
        workspaces: [
            "/w/repo": WorkspaceChannels(channels: [Channel(id: "ch_12345678", name: "bugs", createdAt: 1)])
        ],
        bindings: [
            pinnedOwnedId: ThreadBinding(workspace: "/w/repo", channelId: "general", pinned: true, updatedAt: 100),
        ]
    )

    let okPost = mkBotPost(id: "post_ok", status: .ok, threadSessionId: ownedId, unread: true)
    let runningPost = mkBotPost(id: "post_run", status: .running, unread: true)
    let seenError = mkBotPost(id: "post_seen", status: .error, unread: nil)
    let unpinnedBotConv = mkConv(sessionId: ownedId, unread: true)

    let quiet = Channels.channelBadges(
        channelId: "general",
        sessions: [],
        conversations: [unpinnedBotConv],
        state: state,
        workspace: "/w/repo",
        botPosts: [okPost, runningPost, seenError]
    )
    #expect(quiet == ChannelBadges(waiting: false, unread: false, channelWaiting: false, channelUnread: false, botAlert: false, activeCount: 0, pinnedCount: 0))

    let pinnedBotConv = mkConv(sessionId: pinnedOwnedId, unread: true)
    let pinnedOwnedPost = mkBotPost(id: "post_ok2", status: .ok, threadSessionId: pinnedOwnedId)
    let pinnedBadges = Channels.channelBadges(
        channelId: "general",
        sessions: [],
        conversations: [pinnedBotConv],
        state: state,
        workspace: "/w/repo",
        botPosts: [pinnedOwnedPost]
    )
    #expect(pinnedBadges == ChannelBadges(waiting: false, unread: true, channelWaiting: false, channelUnread: true, botAlert: false, activeCount: 0, pinnedCount: 1))

    let coordBugs = mkSession(
        name: "coord-111111111111-ch_12345678",
        dir: "/home/u/.blimp/coordinators/111111111111/ch_12345678",
        state: .waiting,
        unread: true,
        pinned: true,
        coordinator: SessionCoordinator(workspace: "/w/repo", channelId: "ch_12345678")
    )
    let attnPost = mkBotPost(id: "post_attn", workspace: "/w/repo/", channelId: "ch_12345678", status: .attention, unread: true)
    let bugsBadges = Channels.channelBadges(
        channelId: "ch_12345678",
        sessions: [coordBugs],
        conversations: [],
        state: state,
        workspace: "/w/repo",
        botPosts: [attnPost]
    )
    #expect(bugsBadges == ChannelBadges(waiting: true, unread: true, channelWaiting: true, channelUnread: true, botAlert: true, activeCount: 0, pinnedCount: 0))
}

@Test func channelBadgesDistinguishesChannelOwnFromLiveSessions() {
    let state = ChannelsState(
        workspaces: [
            "/w/repo": WorkspaceChannels(channels: [Channel(id: "ch_12345678", name: "bugs", createdAt: 1)])
        ]
    )

    // Live child sessions set rolled-up waiting/unread only, never channelWaiting/channelUnread.
    let liveWaiting = mkSession(name: "s-wait", state: .waiting, channelId: "ch_12345678", pinned: true)
    let liveUnread = mkSession(name: "s-unread", state: .done, unread: true, channelId: "ch_12345678")
    #expect(
        Channels.channelBadges(
            channelId: "ch_12345678",
            sessions: [liveWaiting, liveUnread],
            conversations: [],
            state: state,
            workspace: "/w/repo"
        ) == ChannelBadges(
            waiting: true,
            unread: true,
            channelWaiting: false,
            channelUnread: false,
            botAlert: false,
            activeCount: 2,
            pinnedCount: 1
        )
    )

    // Coordinator waiting only -> channelWaiting true, channelUnread false.
    let coordWaiting = mkSession(
        name: "coord-111111111111-ch_12345678",
        dir: "/home/u/.blimp/coordinators/111111111111/ch_12345678",
        state: .waiting,
        unread: false,
        coordinator: SessionCoordinator(workspace: "/w/repo", channelId: "ch_12345678")
    )
    #expect(
        Channels.channelBadges(
            channelId: "ch_12345678",
            sessions: [coordWaiting],
            conversations: [],
            state: state,
            workspace: "/w/repo"
        ) == ChannelBadges(
            waiting: true,
            unread: false,
            channelWaiting: true,
            channelUnread: false,
            botAlert: false,
            activeCount: 0,
            pinnedCount: 0
        )
    )

    // Coordinator unread only -> channelUnread true, channelWaiting false.
    let coordUnread = mkSession(
        name: "coord-111111111111-ch_12345678",
        dir: "/home/u/.blimp/coordinators/111111111111/ch_12345678",
        state: .done,
        unread: true,
        coordinator: SessionCoordinator(workspace: "/w/repo", channelId: "ch_12345678")
    )
    #expect(
        Channels.channelBadges(
            channelId: "ch_12345678",
            sessions: [coordUnread],
            conversations: [],
            state: state,
            workspace: "/w/repo"
        ) == ChannelBadges(
            waiting: false,
            unread: true,
            channelWaiting: false,
            channelUnread: true,
            botAlert: false,
            activeCount: 0,
            pinnedCount: 0
        )
    )

    // Unread attention/error bot post -> channelUnread true and botAlert true.
    let errPost = mkBotPost(id: "post_err_ch", channelId: "ch_12345678", status: .error, unread: true)
    #expect(
        Channels.channelBadges(
            channelId: "ch_12345678",
            sessions: [],
            conversations: [],
            state: state,
            workspace: "/w/repo",
            botPosts: [errPost]
        ) == ChannelBadges(
            waiting: false,
            unread: true,
            channelWaiting: false,
            channelUnread: true,
            botAlert: true,
            activeCount: 0,
            pinnedCount: 0
        )
    )

    // Unread non-bot-owned archived conversation -> channelUnread true.
    let archivedUnread = mkConv(sessionId: "66666666-6666-6666-6666-666666666666", channelId: "ch_12345678", unread: true)
    #expect(
        Channels.channelBadges(
            channelId: "ch_12345678",
            sessions: [],
            conversations: [archivedUnread],
            state: state,
            workspace: "/w/repo"
        ) == ChannelBadges(
            waiting: false,
            unread: true,
            channelWaiting: false,
            channelUnread: true,
            botAlert: false,
            activeCount: 0,
            pinnedCount: 0
        )
    )

    // Unread unpinned bot-owned archived conversation -> stays quiet (channelUnread false).
    let botOwnedId = "77777777-7777-7777-7777-777777777777"
    let okBotPost = mkBotPost(id: "post_ok_ch", channelId: "ch_12345678", status: .ok, threadSessionId: botOwnedId)
    let botArchived = mkConv(sessionId: botOwnedId, channelId: "ch_12345678", unread: true)
    #expect(
        Channels.channelBadges(
            channelId: "ch_12345678",
            sessions: [],
            conversations: [botArchived],
            state: state,
            workspace: "/w/repo",
            botPosts: [okBotPost]
        ) == ChannelBadges(
            waiting: false,
            unread: false,
            channelWaiting: false,
            channelUnread: false,
            botAlert: false,
            activeCount: 0,
            pinnedCount: 0
        )
    )
}

@Test func coordinatorStatusLabelAndBotFilteringHelpers() {
    #expect(Channels.coordinatorStatusLabel(session: nil, waking: true) == "Waking…")
    #expect(Channels.coordinatorStatusLabel(session: mkSession(state: .done), waking: true) == "Waking…")
    #expect(Channels.coordinatorStatusLabel(session: nil, waking: false) == "Asleep")
    #expect(Channels.coordinatorStatusLabel(session: mkSession(state: .waiting), waking: false) == "Needs you")
    #expect(Channels.coordinatorStatusLabel(session: mkSession(state: .working), waking: false) == "Working")
    #expect(Channels.coordinatorStatusLabel(session: mkSession(state: .done), waking: false) == "Ready")

    #expect(!Channels.isBotAlert(mkBotPost(status: .ok, unread: true)))
    #expect(!Channels.isBotAlert(mkBotPost(status: .running, unread: true)))
    #expect(!Channels.isBotAlert(mkBotPost(status: .error, unread: nil)))
    #expect(Channels.isBotAlert(mkBotPost(status: .attention, unread: true)))
    #expect(Channels.isBotAlert(mkBotPost(status: .error, unread: true)))

    let p1 = mkBotPost(id: "p1", workspace: "/w/repo/", channelId: "general", startedAt: 200)
    let p2 = mkBotPost(id: "p2", workspace: "/w/repo", channelId: "general", startedAt: 100)
    let p3 = mkBotPost(id: "p3", workspace: "/w/other", channelId: "general", startedAt: 50)
    #expect(Channels.botPostsForChannel([p1, p2, p3], workspace: "/w/repo", channelId: "general").map(\.id) == ["p2", "p1"])

    let j1 = mkSchedule(id: "j1", workspace: "/w/repo/", channelId: "ch_bugs")
    let j2 = mkSchedule(id: "j2", workspace: "/w/repo", channelId: "general")
    #expect(Channels.schedulesForChannel([j1, j2], workspace: "/w/repo", channelId: "ch_bugs").map(\.id) == ["j1"])
}

@Test func formatScheduleSummaryAndFormatNextRunMatchMacFormatting() {
    let cal = makeUTCCalendar()
    let now = utcMs(cal, year: 2026, month: 12, day: 13, hour: 10, minute: 0)

    #expect(Channels.formatScheduleSummary(.every(minutes: 30), now: now, calendar: cal) == "Every 30m")
    #expect(Channels.formatScheduleSummary(.every(minutes: 90), now: now, calendar: cal) == "Every 90m")
    #expect(Channels.formatScheduleSummary(.every(minutes: 120), now: now, calendar: cal) == "Every 2h")
    #expect(Channels.formatScheduleSummary(.every(minutes: 1440), now: now, calendar: cal) == "Every 1d")
    #expect(Channels.formatScheduleSummary(.cron(expr: "0 9 * * *"), now: now, calendar: cal) == "Daily 09:00")
    #expect(Channels.formatScheduleSummary(.cron(expr: "30 9 * * 1-5"), now: now, calendar: cal) == "Weekdays 09:30")
    #expect(Channels.formatScheduleSummary(.cron(expr: "15 * * * *"), now: now, calendar: cal) == "Hourly :15")
    #expect(Channels.formatScheduleSummary(.cron(expr: "0  */2  *  *  1"), now: now, calendar: cal) == "Cron: 0 */2 * * 1")

    let sameDay = utcMs(cal, year: 2026, month: 12, day: 13, hour: 17, minute: 5)
    let otherDay = utcMs(cal, year: 2026, month: 12, day: 15, hour: 9, minute: 0)
    #expect(Channels.formatScheduleSummary(.at(at: sameDay), now: now, calendar: cal) == "Once 17:05")
    #expect(Channels.formatScheduleSummary(.at(at: otherDay), now: now, calendar: cal) == "Once Dec 15 09:00")

    #expect(Channels.formatNextRun(nextRunAt: now + 60_000, enabled: false, running: true, now: now, calendar: cal) == "Running now")
    #expect(Channels.formatNextRun(nextRunAt: now + 60_000, enabled: false, running: false, now: now, calendar: cal) == "Paused")
    #expect(Channels.formatNextRun(nextRunAt: nil, enabled: true, running: false, now: now, calendar: cal) == "Completed")
    #expect(Channels.formatNextRun(nextRunAt: now - 5_000, enabled: true, running: false, now: now, calendar: cal) == "Due now")
    #expect(Channels.formatNextRun(nextRunAt: now + 25_000, enabled: true, running: false, now: now, calendar: cal) == "Next in <1m")
    #expect(Channels.formatNextRun(nextRunAt: now + 12 * 60_000, enabled: true, running: false, now: now, calendar: cal) == "Next in 12m")
    #expect(Channels.formatNextRun(nextRunAt: now + 2 * 3_600_000, enabled: true, running: false, now: now, calendar: cal) == "Next in 2h")
    #expect(Channels.formatNextRun(nextRunAt: now + (2 * 60 + 15) * 60_000, enabled: true, running: false, now: now, calendar: cal) == "Next in 2h 15m")
    #expect(Channels.formatNextRun(nextRunAt: utcMs(cal, year: 2026, month: 12, day: 13, hour: 18, minute: 0), enabled: true, running: false, now: now, calendar: cal) == "Next at 18:00")
    #expect(Channels.formatNextRun(nextRunAt: utcMs(cal, year: 2026, month: 12, day: 15, hour: 9, minute: 0), enabled: true, running: false, now: now, calendar: cal) == "Next Dec 15 09:00")
}

@Test func scheduleFormValidationAndEditorOneShotResolution() throws {
    let cal = makeUTCCalendar()
    let now = utcMs(cal, year: 2026, month: 12, day: 13, hour: 10, minute: 0)

    let hoursForm = Channels.scheduleToForm(.every(minutes: 120), now: now, calendar: cal)
    #expect(hoursForm.preset == .every && hoursForm.everyAmount == 2 && hoursForm.everyUnit == .hours)
    #expect(try Channels.formToSchedule(hoursForm, now: now, calendar: cal).get() == .every(minutes: 120))

    var badEvery = hoursForm
    badEvery.everyAmount = 0
    if case .success = Channels.formToSchedule(badEvery, now: now, calendar: cal) {
        Issue.record("expected 0 hours to fail")
    }
    badEvery.everyAmount = 721
    if case .success = Channels.formToSchedule(badEvery, now: now, calendar: cal) {
        Issue.record("expected >43200 minutes to fail")
    }

    let weekdaysForm = Channels.scheduleToForm(.cron(expr: "30 9 * * 1-5"), now: now, calendar: cal)
    #expect(weekdaysForm.preset == .weekdays)
    #expect(try Channels.formToSchedule(weekdaysForm, now: now, calendar: cal).get() == .cron(expr: "30 9 * * 1-5"))

    let cronForm = Channels.scheduleToForm(.cron(expr: "0  */2  *  *  1,3"), now: now, calendar: cal)
    #expect(cronForm.preset == .cron && cronForm.cronExpr == "0 */2 * * 1,3")
    #expect(try Channels.formToSchedule(cronForm, now: now, calendar: cal).get() == .cron(expr: "0 */2 * * 1,3"))

    for badExpr in ["0 9 * *", "60 9 * * *", "5/2 9 * * *", "10-5 9 * * *", "0 9 31 2 *", "0 9 * * mon"] {
        var f = cronForm
        f.cronExpr = badExpr
        if case .success = Channels.formToSchedule(f, now: now, calendar: cal) {
            Issue.record("expected invalid cron \(badExpr) to fail")
        }
    }

    // Paused expired one-shot preserves unchanged timestamp; re-enabling rejects expired timestamp.
    let expiredAt = now - 3_600_000
    let pausedExpired = mkSchedule(enabled: false, schedule: .at(at: expiredAt))
    #expect(Channels.isExpiredOneShot(pausedExpired, now: now))
    let pausedForm = Channels.scheduleToForm(pausedExpired.schedule, now: now, calendar: cal)
    #expect(try Channels.resolveEditorSchedule(form: pausedForm, enabled: false, initial: pausedExpired, now: now, calendar: cal).get() == .at(at: expiredAt))
    if case .success = Channels.resolveEditorSchedule(form: pausedForm, enabled: true, initial: pausedExpired, now: now, calendar: cal) {
        Issue.record("expected re-enabled expired one-shot to fail")
    }

    // Same-minute future one-shot preserves sub-minute timestamp.
    let sameMinNow = now + 10_000
    let sameMinFuture = now + 45_000
    let sameMinJob = mkSchedule(enabled: true, schedule: .at(at: sameMinFuture))
    let sameMinForm = Channels.scheduleToForm(sameMinJob.schedule, now: sameMinNow, calendar: cal)
    #expect(try Channels.resolveEditorSchedule(form: sameMinForm, enabled: true, initial: sameMinJob, now: sameMinNow, calendar: cal).get() == .at(at: sameMinFuture))
    #expect(!Channels.isExpiredOneShot(sameMinJob, now: sameMinNow))
}

@Test func validateCronFieldHandlesIntMaxStepWithoutOverflow() throws {
    let cal = makeUTCCalendar()
    let now = utcMs(cal, year: 2026, month: 12, day: 13, hour: 10, minute: 0)

    for expr in ["* * */9223372036854775807 * *", "1-59/9223372036854775807 * * * *", "0 0 1-31/9223372036854775807 1-12/9223372036854775807 1-7/9223372036854775807"] {
        let form = ScheduleFormState(preset: .cron, cronExpr: expr)
        #expect(try Channels.formToSchedule(form, now: now, calendar: cal).get() == .cron(expr: expr))
    }
}

@Test func activeMentionSplitsAtAndCaretWithOpenBracketBoundaries() {
    #expect(Channels.activeMention(in: "@", cursorOffset: 1) == MentionToken(trigger: .at, startOffset: 0, endOffset: 1, query: ""))
    #expect(Channels.activeMention(in: "see (@opus", cursorOffset: 10) == MentionToken(trigger: .at, startOffset: 5, endOffset: 10, query: "opus"))
    #expect(Channels.activeMention(in: "check @img/icon@2x.png", cursorOffset: 22) == MentionToken(trigger: .at, startOffset: 6, endOffset: 22, query: "img/icon@2x.png"))
    #expect(Channels.activeMention(in: "check ^blimp", cursorOffset: 12) == MentionToken(trigger: .caret, startOffset: 6, endOffset: 12, query: "blimp"))
    #expect(Channels.activeMention(in: "ask (^blimp", cursorOffset: 11) == MentionToken(trigger: .caret, startOffset: 5, endOffset: 11, query: "blimp"))
    #expect(Channels.activeMention(in: "see @opus", cursorOffset: 9, allowedTriggers: [.caret]) == nil)
    #expect(Channels.activeMention(in: "user@example.com", cursorOffset: 16) == nil)
    #expect(Channels.activeMention(in: "a^b", cursorOffset: 3) == nil)
    #expect(Channels.activeMention(in: "foo(@opus", cursorOffset: 9) == nil)
    #expect(Channels.activeMention(in: "@foo ", cursorOffset: 5) == nil)
    #expect(Channels.activeMention(in: "@foo bar", cursorOffset: 8) == nil)
    #expect(Channels.activeMention(in: "@foo", cursorOffset: 0) == nil)
}

@Test func modelMentionCatalogLeadingMentionAndSupportedPromptKind() throws {
    let models = SwitchModelsResponse(
        groups: [
            SwitchModelGroup(harness: "claude", label: "Claude", options: [
                SwitchModelOption(kind: "claude", model: "opus", label: "Opus", pill: "Opus"),
                SwitchModelOption(kind: "claude", model: "sonnet", label: "Sonnet", pill: "Sonnet"),
            ]),
            SwitchModelGroup(harness: "antigravity", label: "Antigravity", options: [
                SwitchModelOption(kind: "antigravity", model: "gemini-4-neon", label: "Neon", pill: "AGY · Neon"),
            ]),
            SwitchModelGroup(harness: "glm", label: "GLM", options: [
                SwitchModelOption(kind: "claude-glm", model: "GLM-5.3", label: "GLM 5.3", pill: "GLM 5.3"),
            ]),
            SwitchModelGroup(harness: "codex", label: "OpenAI", options: [
                SwitchModelOption(kind: "codex", model: "gpt-5.3-codex", label: "GPT-5.3 Codex", pill: "Codex · 5.3"),
            ]),
        ]
    )
    let kinds: [SessionKind] = [
        SessionKind(id: "claude", label: "Claude Code", available: true),
        SessionKind(id: "antigravity", label: "Antigravity", available: true),
        SessionKind(id: "claude-glm", label: "Claude Code on GLM", available: true),
        SessionKind(id: "codex", label: "Codex", available: true, note: "not signed in"),
        SessionKind(id: "aider-fast", label: "Aider Fast", available: true, harness: "custom"),
        SessionKind(id: "disabled-custom", label: "Broken", available: false),
        SessionKind(id: "shell", label: "Shell", available: true),
        SessionKind(id: "codex-login", label: "Codex Sign-In", available: true),
        SessionKind(id: "kinds.json", label: "Your kinds", available: false),
    ]

    let catalog = Channels.buildModelMentionCatalog(kinds: kinds, models: models)
    let slugs = catalog.map(\.slug)
    #expect(slugs.contains("opus"))
    #expect(slugs.contains("sonnet"))
    #expect(slugs.contains("neon"))
    #expect(slugs.contains("glm-5.3"))
    #expect(slugs.contains("glm"))
    #expect(slugs.contains("aider-fast"))
    #expect(slugs.contains("shell"))
    #expect(!slugs.contains("codex"))
    #expect(!slugs.contains("gpt-5.3-codex"))
    #expect(!slugs.contains("disabled-custom"))
    #expect(!slugs.contains("codex-login"))
    #expect(!slugs.contains("kinds.json"))

    let neonMatch = try #require(Channels.leadingModelMention(in: "@NEON fix timeout", catalog: catalog))
    #expect(neonMatch.option.kind == "antigravity" && neonMatch.option.model == "gemini-4-neon" && neonMatch.prompt == "fix timeout")

    let modelIdMatch = try #require(Channels.leadingModelMention(in: "@gemini-4-neon\ncheck", catalog: catalog))
    #expect(modelIdMatch.option.slug == "neon" && modelIdMatch.prompt == "check")

    let glmMatch = try #require(Channels.leadingModelMention(in: "@glm fix tests", catalog: catalog))
    #expect(glmMatch.option.kind == "claude-glm" && glmMatch.option.model == nil && glmMatch.prompt == "fix tests")

    let shellMatch = try #require(Channels.leadingModelMention(in: "@shell", catalog: catalog))
    #expect(shellMatch.option.kind == "shell" && shellMatch.prompt == "")

    #expect(Channels.leadingModelMention(in: "@app/src/App.tsx check", catalog: catalog) == nil)
    #expect(Channels.leadingModelMention(in: "plain text with @opus", catalog: catalog) == nil)
    #expect(Channels.leadingModelMention(in: "@codex review PR", catalog: catalog) == nil)

    // Fallback when models catalog hasn't loaded yet.
    let fallback = Channels.buildModelMentionCatalog(kinds: [SessionKind(id: "claude", label: "Claude", available: true)], models: nil)
    #expect(fallback.map(\.slug) == ["opus", "sonnet", "haiku", "claude"])

    // Supported prompt kinds filter for scheduled jobs.
    #expect(Channels.isSupportedPromptKind(SessionKind(id: "claude", label: "Claude", available: true)))
    #expect(Channels.isSupportedPromptKind(SessionKind(id: "codex", label: "Codex", available: true)))
    #expect(Channels.isSupportedPromptKind(SessionKind(id: "my-claude", label: "My Claude", available: true, harness: "claude")))
    #expect(Channels.isSupportedPromptKind(SessionKind(id: "my-agy", label: "My AGY", available: true, harness: "antigravity")))
    #expect(!Channels.isSupportedPromptKind(SessionKind(id: "shell", label: "Shell", available: true)))
    #expect(!Channels.isSupportedPromptKind(SessionKind(id: "run", label: "Run", available: true)))
    #expect(!Channels.isSupportedPromptKind(SessionKind(id: "codex-login", label: "Codex Login", available: true)))
    #expect(!Channels.isSupportedPromptKind(SessionKind(id: "kinds.json", label: "Kinds", available: false)))
    #expect(!Channels.isSupportedPromptKind(SessionKind(id: "aider", label: "Aider", available: true, harness: "custom")))
}

@Test func coordinatorModelPresetsLabelsAndSelection() {
    #expect(Channels.coordinatorModelPresets.map(\.id) == [
        "default",
        "neon-medium",
        "neon-high",
        "carbon-low",
        "haiku",
        "sonnet",
        "fable",
        "opus",
        "claude-opus-5-6",
        "claude-sonnet-5-6",
    ])
    #expect(Channels.coordinatorModelLabel(nil) == "Neon (Low)")
    #expect(Channels.coordinatorModelLabel("   \n ") == "Neon (Low)")
    #expect(Channels.coordinatorModelLabel("gemini-4-neon-low") == "Neon (Low)")
    #expect(Channels.coordinatorModelLabel("GEMINI-4-NEON-LOW") == "Neon (Low)")
    #expect(Channels.coordinatorModelLabel("gemini-4-neon-medium") == "Neon (Medium)")
    #expect(Channels.coordinatorModelLabel("GEMINI-4-NEON-HIGH") == "Neon (High)")
    #expect(Channels.coordinatorModelLabel("gemini-4-carbon-low") == "Carbon (Low)")
    #expect(Channels.coordinatorModelLabel("haiku") == "Haiku")
    #expect(Channels.coordinatorModelLabel("sonnet") == "Sonnet")
    #expect(Channels.coordinatorModelLabel("fable") == "Fable")
    #expect(Channels.coordinatorModelLabel("OPUS") == "Opus")
    #expect(Channels.coordinatorModelLabel("claude-opus-5-5") == "Opus 5.5")
    #expect(Channels.coordinatorModelLabel("gemini-4-hydrogen") == "Gemini 4 Hydrogen")

    let defaultPreset = Channels.coordinatorModelPresets[0]
    let mediumPreset = Channels.coordinatorModelPresets[1]
    let opusPreset = Channels.coordinatorModelPresets[7]

    #expect(Channels.isCoordinatorPresetSelected(defaultPreset, activeModel: nil))
    #expect(Channels.isCoordinatorPresetSelected(defaultPreset, activeModel: "  "))
    #expect(Channels.isCoordinatorPresetSelected(defaultPreset, activeModel: "gemini-4-neon-low"))
    #expect(Channels.isCoordinatorPresetSelected(defaultPreset, activeModel: " GEMINI-4-NEON-LOW "))
    #expect(!Channels.isCoordinatorPresetSelected(defaultPreset, activeModel: "gemini-4-neon-medium"))

    #expect(Channels.isCoordinatorPresetSelected(mediumPreset, activeModel: "GEMINI-4-NEON-MEDIUM"))
    #expect(!Channels.isCoordinatorPresetSelected(mediumPreset, activeModel: nil))
    #expect(Channels.isCoordinatorPresetSelected(opusPreset, activeModel: "opus"))
    #expect(!Channels.isCoordinatorPresetSelected(opusPreset, activeModel: "claude-opus-5-5"))
}

@Test func liveSessionsByChannelGroupsSortsAndExcludes() throws {
    let state = ChannelsState(
        workspaces: [
            "/w/repo": WorkspaceChannels(channels: [Channel(id: "ch_bugs", name: "bugs", createdAt: 1)])
        ],
        bindings: [
            "name:s-moved": ThreadBinding(workspace: "/w/repo", channelId: "ch_bugs", pinned: true, updatedAt: 10),
            "name:s-deleted": ThreadBinding(workspace: "/w/repo", channelId: "ch_gone", updatedAt: 10),
        ]
    )

    let moved = mkSession(
        name: "s-moved",
        created: 50,
        title: "  Fix login  ",
        updatedAt: 90_000,
        state: .working,
        channelId: "general"
    )
    let worktree = mkSession(
        name: "s-wt",
        created: 20,
        dir: "/w/repo/.claude/worktrees/wt1",
        title: "Worktree fix",
        updatedAt: 25_000,
        state: .done,
        workspaceDir: "/w/repo",
        channelId: "ch_bugs",
        pinned: false
    )
    let deletedBinding = mkSession(
        name: "s-deleted",
        created: 40,
        title: "Orphaned channel",
        state: .done,
        stateSince: 45_000
    )
    let emptyTitle = mkSession(
        name: "s-empty-title",
        created: 60,
        title: "   ",
        state: .unknown,
        channelId: "ch_missing",
        pinned: true
    )

    let coord = mkSession(
        name: "coord-111111111111-ch_bugs",
        created: 1,
        dir: "/home/u/.blimp/coordinators/111111111111/ch_bugs",
        state: .waiting,
        coordinator: SessionCoordinator(workspace: "/w/repo", channelId: "ch_bugs")
    )
    let assistant = mkSession(name: "assistant", created: 1, dir: "/w/repo", state: .waiting, assistant: true)
    let otherRepo = mkSession(name: "other", created: 1, dir: "/w/other", state: .waiting)

    let grouped = Channels.liveSessionsByChannel(
        [worktree, deletedBinding, moved, emptyTitle, coord, assistant, otherRepo],
        state: state,
        workspace: "/w/repo/"
    )
    #expect(Set(grouped.keys) == ["ch_bugs", "general"])

    let bugs = try #require(grouped["ch_bugs"])
    #expect(bugs == [
        ChannelLiveSession(
            session: moved,
            channelId: "ch_bugs",
            pinned: true,
            title: "Fix login",
            createdAt: 50_000,
            updatedAt: 90_000
        ),
        ChannelLiveSession(
            session: worktree,
            channelId: "ch_bugs",
            pinned: false,
            title: "Worktree fix",
            createdAt: 20_000,
            updatedAt: 25_000
        ),
    ])

    let general = try #require(grouped["general"])
    #expect(general == [
        ChannelLiveSession(
            session: emptyTitle,
            channelId: "general",
            pinned: true,
            title: "s-empty-title",
            createdAt: 60_000,
            updatedAt: 60_000
        ),
        ChannelLiveSession(
            session: deletedBinding,
            channelId: "general",
            pinned: false,
            title: "Orphaned channel",
            createdAt: 40_000,
            updatedAt: 45_000
        ),
    ])

    // Ordering within a channel: waiting oldest-activity-first (tie-break name), then non-waiting newest-created-first (tie-break name) regardless of state/unread.
    let wOld = mkSession(name: "w-old", created: 5, updatedAt: 10_000, state: .waiting)
    let wTieB = mkSession(name: "w-b", created: 1, updatedAt: 20_000, state: .waiting)
    let wTieA = mkSession(name: "w-a", created: 9, updatedAt: 20_000, state: .waiting)
    let doneNewest = mkSession(name: "d-new", created: 400, updatedAt: 400_000, state: .done, unread: false)
    let workingMid = mkSession(name: "r-mid", created: 300, updatedAt: 999_000, state: .working, unread: false)
    let unreadTieB = mkSession(name: "u-b", created: 200, updatedAt: 999_999, state: .done, unread: true)
    let unreadTieA = mkSession(name: "u-a", created: 200, updatedAt: 201_000, state: .working, unread: true)
    let unknownOldest = mkSession(name: "z-old", created: 100, updatedAt: 900_000, state: .unknown, unread: true)

    let ordered = Channels.liveSessionsByChannel(
        [unknownOldest, unreadTieB, wTieB, workingMid, wOld, doneNewest, unreadTieA, wTieA],
        state: nil,
        workspace: "/w/repo"
    )
    #expect(ordered["general"]?.map(\.id) == [
        "w-old",
        "w-a",
        "w-b",
        "d-new",
        "r-mid",
        "u-a",
        "u-b",
        "z-old",
    ])
}

@Test func waitingSummaryFallsBackCleanly() {
    let permPrompt = Prompt(
        kind: .permission,
        at: 1,
        answerable: true,
        tool: "Bash",
        summary: "  Ran `bun test`  ",
        options: ["Yes", "No"],
        questions: nil
    )
    #expect(
        Channels.waitingSummary(mkSession(state: .waiting, prompt: permPrompt, note: Note(status: .question, text: "Old note", at: 1)))
            == "Ran `bun test`"
    )

    let questionPrompt = Prompt(
        kind: .question,
        at: 1,
        answerable: true,
        tool: nil,
        summary: "Fallback summary",
        options: nil,
        questions: [Question(question: "  Which branch?  ", multiSelect: false, options: [])]
    )
    #expect(
        Channels.waitingSummary(mkSession(state: .waiting, prompt: questionPrompt, note: Note(status: .question, text: "Old note", at: 1)))
            == "Which branch?"
    )

    let trustWithFolder = Prompt(
        kind: .trust,
        at: 1,
        answerable: true,
        tool: nil,
        summary: nil,
        options: ["Yes", "No"],
        questions: nil,
        folder: " /Users/max/blimp/ "
    )
    #expect(Channels.waitingSummary(mkSession(state: .waiting, prompt: trustWithFolder)) == "Trust blimp?")

    let trustNoFolder = Prompt(
        kind: .trust,
        at: 1,
        answerable: true,
        tool: nil,
        summary: "Should not win over trust",
        options: ["Yes", "No"],
        questions: nil,
        folder: "   "
    )
    #expect(
        Channels.waitingSummary(mkSession(state: .waiting, prompt: trustNoFolder, note: Note(status: .question, text: "Old note", at: 1)))
            == "Trust folder?"
    )

    let otherWithSummary = Prompt(
        kind: .other,
        at: 1,
        answerable: false,
        tool: nil,
        summary: "  Approve deployment plan  ",
        options: nil,
        questions: nil
    )
    #expect(
        Channels.waitingSummary(mkSession(state: .waiting, prompt: otherWithSummary, note: Note(status: .question, text: "Old note", at: 1)))
            == "Approve deployment plan"
    )

    let blankQuestionWithSummary = Prompt(
        kind: .question,
        at: 1,
        answerable: true,
        tool: nil,
        summary: "  Pick target env  ",
        options: nil,
        questions: [Question(question: "   ", multiSelect: false, options: [])]
    )
    #expect(Channels.waitingSummary(mkSession(state: .waiting, prompt: blankQuestionWithSummary)) == "Pick target env")

    let blankSummary = Prompt(
        kind: .permission,
        at: 1,
        answerable: true,
        tool: "Bash",
        summary: "  \n ",
        options: ["Yes"],
        questions: nil
    )
    #expect(
        Channels.waitingSummary(mkSession(state: .waiting, prompt: blankSummary, note: Note(status: .question, text: "  Ship release?  ", at: 1)))
            == "Ship release?"
    )

    #expect(
        Channels.waitingSummary(mkSession(state: .waiting, prompt: blankSummary, note: Note(status: .question, text: "   ", at: 1)))
            == "Waiting for answer"
    )
    #expect(Channels.waitingSummary(mkSession(state: .waiting)) == "Waiting for answer")
}

@Test func buildChannelLinkTargetsMapsLiveAliasesArchivedAndLivePrecedence() {
    let livePrimary = mkSession(
        name: "blimp-1",
        dir: "/w/repo",
        sessionId: "sess-live-2",
        title: "Live thread",
        segmentIds: ["sess-seg-1", ""]
    )
    let liveEmptyTitle = mkSession(
        name: "blimp-2",
        dir: "/w/repo",
        sessionId: "",
        title: "   "
    )
    let coord = mkSession(
        name: "coord-111111111111-general",
        dir: "/home/u/.blimp/coordinators/111111111111/general",
        sessionId: "sess-coord",
        title: "Coordinator",
        coordinator: SessionCoordinator(workspace: "/w/repo", channelId: "general")
    )
    let assistant = mkSession(name: "assistant", dir: "/w/repo", sessionId: "sess-assist", assistant: true)
    let otherWs = mkSession(name: "other-1", dir: "/w/other", sessionId: "sess-other")

    let archivedShadowedBySessionId = mkConv(sessionId: "sess-live-2", title: "Stale live")
    let archivedShadowedBySegment = mkConv(sessionId: "sess-seg-1", title: "Stale segment")
    let archivedOnly = mkConv(sessionId: "sess-arch-1", title: "Past PR fix")
    let archivedEmptyTitle = mkConv(sessionId: "sess-arch-2", title: "  ")

    let targets = Channels.buildChannelLinkTargets(
        sessions: [livePrimary, liveEmptyTitle, coord, assistant, otherWs],
        earlier: [archivedShadowedBySessionId, archivedShadowedBySegment, archivedOnly, archivedEmptyTitle],
        workspace: "/w/repo/"
    )

    #expect(targets["blimp-1"] == ChannelLinkTarget(id: "blimp-1", title: "Live thread", ref: .live("blimp-1")))
    #expect(targets["sess-live-2"] == ChannelLinkTarget(id: "blimp-1", title: "Live thread", ref: .live("blimp-1")))
    #expect(targets["sess-seg-1"] == ChannelLinkTarget(id: "blimp-1", title: "Live thread", ref: .live("blimp-1")))
    #expect(targets["blimp-2"] == ChannelLinkTarget(id: "blimp-2", title: "blimp-2", ref: .live("blimp-2")))
    #expect(targets[""] == nil)
    #expect(targets["coord-111111111111-general"] == nil)
    #expect(targets["sess-coord"] == nil)
    #expect(targets["assistant"] == nil)
    #expect(targets["other-1"] == nil)
    #expect(targets["sess-arch-1"] == ChannelLinkTarget(id: "sess-arch-1", title: "Past PR fix", ref: .archived(archivedOnly)))
    #expect(targets["sess-arch-2"] == ChannelLinkTarget(id: "sess-arch-2", title: "sess-arch-2", ref: .archived(archivedEmptyTitle)))
}
