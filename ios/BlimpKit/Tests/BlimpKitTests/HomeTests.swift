import Testing
@testable import BlimpKit

func session(_ name: String, dir: String, created: Double, state: SessionState = .done, since: Double? = nil,
             updated: Double? = nil, id: String? = "s", unread: Bool? = nil) -> Session {
    Session(name: name, created: created, dir: dir, kind: "claude", label: nil, sessionId: id, title: name,
            updatedAt: updated, state: state, stateSince: since, prompt: nil, unread: unread)
}

func conversation(_ id: String, updated: Double, unread: Bool? = nil) -> Conversation {
    Conversation(sessionId: id, title: "past \(id)", updatedAt: updated, unread: unread)
}

@Test func askingBeatsUnreadBeatsWorking() {
    #expect(session("a", dir: "/", created: 1, state: .waiting, unread: true).mark == .asking)
    #expect(session("a", dir: "/", created: 1, state: .working, unread: true).mark == .unread)
    #expect(session("a", dir: "/", created: 1, state: .working).mark == .working)
    #expect(session("a", dir: "/", created: 1, unread: false).mark == .none)
    #expect(Mark.top([.working, .unread, .none]) == .unread)
    #expect(Mark.top([.unread, .asking]) == .asking)
    #expect(Mark.top([.working]) == .none)
}

@Test func drawerIsTheProjectsRunningAndPastNewestActivityFirst() {
    let sessions = [
        session("a1", dir: "/h/alpha", created: 1, updated: 5_000, id: "c1"),
        session("a2", dir: "/h/alpha", created: 2, updated: 1_000, id: "c2"),
        session("b1", dir: "/h/beta", created: 3, updated: 9_000, id: "c3"),
    ]
    // c1 is open in a1, so it's listed once, as running
    let earlier = [conversation("c1", updated: 5_000), conversation("p1", updated: 3_000, unread: true), conversation("p2", updated: 500)]
    let rows = Drawer.rows(dir: "/h/alpha", sessions: sessions, earlier: earlier)
    #expect(rows.map(\.id) == ["session-a1", "past-p1", "session-a2", "past-p2"])
    #expect(rows.map(\.mark) == [.none, .unread, .none, .none])
}

@Test func pickerHasRunningProjectsAndRecentFoldersNewestFirstWithTheirTopMark() {
    let sessions = [
        session("a1", dir: "/h/alpha", created: 1, updated: 5_000, unread: true),
        session("a2", dir: "/h/alpha", created: 2, state: .working, updated: 1_000),
        session("b1", dir: "/h/beta", created: 3, updated: 2_000),
    ]
    let recent = [RecentFolder(dir: "/h/alpha", lastUsed: 99_000), RecentFolder(dir: "/h/gamma", lastUsed: 4_000)]
    let projects = Drawer.projects(sessions: sessions, recent: recent)
    #expect(projects.map(\.name) == ["alpha", "gamma", "beta"])
    #expect(projects.map(\.mark) == [.unread, .none, .none])
    #expect(Drawer.name(of: "/") == "/")
}

@Test func aHiddenProjectLeavesTheStripEvenWithSessionsRunningThere() {
    let sessions = [session("a1", dir: "/h/alpha", created: 1, updated: 5_000), session("b1", dir: "/h/beta", created: 3, updated: 2_000)]
    let recent = [RecentFolder(dir: "/h/gamma", lastUsed: 4_000)]
    #expect(Drawer.projects(sessions: sessions, recent: recent, hidden: ["/h/alpha", "/h/gamma"]).map(\.name) == ["beta"])
    #expect(Drawer.projects(sessions: sessions, recent: recent, hidden: []).map(\.name) == ["alpha", "gamma", "beta"])
}

@Test func theAssistantsFolderIsntAProjectInTheStrip() {
    var assistant = session("assistant", dir: "/h/.blimp/assistant", created: 4, state: .waiting, updated: 9_000)
    assistant.assistant = true
    let sessions = [session("a1", dir: "/h/alpha", created: 1, updated: 5_000), assistant]
    let recent = [RecentFolder(dir: "/h/.blimp/assistant", lastUsed: 99_000)]
    #expect(Drawer.projects(sessions: sessions, recent: recent).map(\.name) == ["alpha"])
}

@Test func drawerButtonShowsWhatNeedsYouOutsideTheChatOnScreen() {
    let sessions = [
        session("a1", dir: "/h/alpha", created: 1, state: .waiting),
        session("b1", dir: "/h/beta", created: 2, unread: true),
    ]
    #expect(Drawer.others(sessions, onScreen: nil) == .asking)
    #expect(Drawer.others(sessions, onScreen: "a1") == .unread)
    #expect(Drawer.others(Array(sessions.prefix(1)), onScreen: "a1") == .none)
}

@Test func projectsGroupWorktreesAndCoordinatorsAndRollUpBotAlertsQuietly() {
    var worktree = session("wt1", dir: "/h/alpha/.claude/worktrees/wt1", created: 2, state: .waiting, updated: 6_000)
    worktree.workspaceDir = "/h/alpha"

    var coordBeta = session("coord-beta-general", dir: "/h/.blimp/coordinators/bbbbbbbbbbbb/general", created: 3, state: .waiting, updated: 8_000)
    coordBeta.coordinator = SessionCoordinator(workspace: "/h/beta", channelId: "general")

    var coordHidden = session("coord-hid-general", dir: "/h/.blimp/coordinators/cccccccccccc/general", created: 4, state: .waiting, updated: 9_000)
    coordHidden.coordinator = SessionCoordinator(workspace: "/h/hidden", channelId: "general")

    let sessions = [
        session("a1", dir: "/h/alpha", created: 1, updated: 5_000),
        worktree,
        coordBeta,
        coordHidden,
    ]
    let recent = [
        RecentFolder(dir: "/h/gamma", lastUsed: 7_000),
        RecentFolder(dir: "/h/delta", lastUsed: 3_000),
        RecentFolder(dir: "/h/hidden", lastUsed: 10_000),
    ]
    let botPosts = [
        BotPost(
            id: "post_ok",
            workspace: "/h/delta",
            channelId: "general",
            jobId: "job_1",
            jobName: "Green check",
            actionKind: "shell",
            status: .ok,
            startedAt: 100,
            summary: "All good",
            unread: true
        ),
        BotPost(
            id: "post_run",
            workspace: "/h/delta",
            channelId: "general",
            jobId: "job_2",
            jobName: "Running check",
            actionKind: "shell",
            status: .running,
            startedAt: 150,
            summary: "Running",
            unread: true
        ),
        BotPost(
            id: "post_seen_err",
            workspace: "/h/delta",
            channelId: "general",
            jobId: "job_3",
            jobName: "Old failure",
            actionKind: "shell",
            status: .error,
            startedAt: 200,
            summary: "Failed earlier",
            unread: nil,
            seenAt: 250
        ),
        BotPost(
            id: "post_gamma_attn",
            workspace: "/h/gamma/",
            channelId: "general",
            jobId: "job_4",
            jobName: "Audit",
            actionKind: "prompt",
            status: .attention,
            startedAt: 300,
            summary: "Needs look",
            unread: true
        ),
        BotPost(
            id: "post_hidden_err",
            workspace: "/h/hidden",
            channelId: "general",
            jobId: "job_5",
            jobName: "Hidden fail",
            actionKind: "shell",
            status: .error,
            startedAt: 400,
            summary: "Fail",
            unread: true
        ),
    ]

    let projects = Drawer.projects(sessions: sessions, recent: recent, hidden: ["/h/hidden/"], botPosts: botPosts)
    #expect(projects.map(\.dir) == ["/h/beta", "/h/gamma", "/h/alpha", "/h/delta"])
    #expect(projects.map(\.mark) == [.asking, .unread, .asking, .none])
}
