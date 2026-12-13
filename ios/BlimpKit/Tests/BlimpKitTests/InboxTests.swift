import Foundation
import Testing
@testable import BlimpKit

// The same cases as the Mac's (app/src/lib/inbox.test.ts).

private func s(_ name: String, state: SessionState = .done, updated: Double = 1000, unread: Bool? = nil, prompt: Prompt? = nil,
               note: Note? = nil) -> Session {
    var x = Session(name: name, created: 1, dir: "/p", kind: "claude", label: nil, sessionId: name + "-id", title: name.uppercased(),
                    updatedAt: updated, state: state, stateSince: nil, prompt: prompt, unread: unread)
    x.note = note
    return x
}

private func c(_ id: String, updated: Double = 500, unread: Bool? = nil, note: Note? = nil) -> Conversation {
    Conversation(sessionId: id, title: id.uppercased(), updatedAt: updated, unread: unread, note: note)
}

private func n(_ status: NoteStatus, _ text: String) -> Note { Note(status: status, text: text, at: 1) }

private func permission(_ summary: String) -> Prompt {
    Prompt(kind: .permission, at: 1, answerable: true, tool: "Bash", summary: summary, options: ["Yes", "No"], questions: nil)
}

private func question(_ q: String) -> Prompt {
    Prompt(kind: .question, at: 1, answerable: true, tool: nil, summary: nil, options: nil,
           questions: [Question(question: q, header: nil, multiSelect: false, options: [])])
}

private func lines(_ l: [InboxLine]) -> [String] { l.map { "\($0.title): \($0.words ?? "")" } }

@Test func waitingOnYouIsASessionThatWaitsWithWhatItAsksOrOneDoneWithAQuestionNote() {
    let i = Inbox(dir: "/p", sessions: [
        s("perm", state: .waiting, prompt: permission("Ran `bun test`"), note: n(.done, "old")),
        s("ask", state: .waiting, prompt: question("Which layout?")),
        s("other", state: .waiting, prompt: Prompt(kind: .other, at: 1, answerable: false, tool: nil, summary: nil, options: nil, questions: nil),
          note: n(.question, "release it?")),
        s("prose", note: n(.question, "ship v0.2.16?")),
    ], earlier: [])
    #expect(lines(i.waiting) == ["PERM: Ran `bun test`", "ASK: Which layout?", "OTHER: release it?", "PROSE: ship v0.2.16?"])
}

/// Work still going on is under Working, the longest-running first; a turn done mid-way (a progress note), even
/// unread, isn't news yet and folds with the project's other sessions.
@Test func workStillGoingOnIsUnderWorkingLongestFirstAndATurnDoneMidWayFolds() {
    let busy = Session(name: "busy", created: 1, dir: "/p", kind: "claude", label: nil, sessionId: "b", title: "BUSY", updatedAt: 9000,
                   state: .working, stateSince: 5000, prompt: nil, unread: true)
    let older = Session(name: "older", created: 1, dir: "/p", kind: "claude", label: nil, sessionId: "o", title: "OLDER", updatedAt: 9500,
                        state: .working, stateSince: 2000, prompt: nil)
    let i = Inbox(dir: "/p", sessions: [busy, older, s("part", unread: true, note: n(.progress, "fixing a flaky test"))], earlier: [])
    #expect(i.working.map(\.id) == ["session-older", "session-busy"])
    #expect(i.working.map(\.since) == [2000, 5000])
    #expect(i.other.map(\.id) == ["session-part"])
    #expect(i.waiting.isEmpty && i.done.isEmpty)
}

/// Shells, runs and sessions already read fold as the project's other sessions, newest first.
@Test func shellsRunsAndReadSessionsFoldAsOtherNewestFirst() {
    let sh = Session(name: "sh", created: 1, dir: "/p", kind: "shell", label: nil, sessionId: nil, title: "zsh", updatedAt: 3000,
                     state: .unknown, stateSince: nil, prompt: nil)
    let i = Inbox(dir: "/p", sessions: [s("read", updated: 2000, unread: false), sh], earlier: [])
    #expect(i.other.map(\.id) == ["session-sh", "session-read"])
    #expect(i.other.map(\.words) == [nil, nil])
}

@Test func doneIsASessionDoneAndUnreadWithItsNote() {
    let i = Inbox(dir: "/p", sessions: [s("new", unread: true, note: n(.done, "v0.2.16 out")), s("read", unread: false, note: n(.done, "x")),
                                        s("bare", unread: true)], earlier: [])
    #expect(lines(i.done) == ["NEW: v0.2.16 out", "BARE: "])
}

@Test func earlierConversationsOnlyUnreadUnderTheHeadingTheirNoteGives() {
    let i = Inbox(dir: "/p", sessions: [], earlier: [
        c("a", unread: true, note: n(.done, "fixed")), c("b", unread: true, note: n(.progress, "half way")),
        c("q", unread: true, note: n(.question, "which?")), c("d", unread: false, note: n(.done, "x")), c("e", unread: true),
    ])
    #expect(lines(i.waiting) == ["Q: which?"])
    #expect(lines(i.done) == ["A: fixed", "E: "])
}

@Test func newestFirstAndOnlyThisProjectAndNotAConversationARunningSessionHasOpen() {
    let other = Session(name: "elsewhere", created: 1, dir: "/q", kind: "claude", label: nil, sessionId: "x", title: "X", updatedAt: 2000,
                    state: .done, stateSince: nil, prompt: nil, unread: true)
    let i = Inbox(dir: "/p", sessions: [s("old", updated: 100_000, unread: true), s("newer", updated: 900_000, unread: true), other],
                  earlier: [c("mid", updated: 500_000, unread: true), c("newer-id", updated: 2_000_000, unread: true)])
    #expect(i.done.map(\.id) == ["session-newer", "past-mid", "session-old"])
    #expect(!i.isEmpty)
    #expect(Inbox(dir: "/p", sessions: [other], earlier: []).isEmpty)
}

@Test func decodesNotes() throws {
    let data = Data(#"{"sessionId":"a","title":"A","updatedAt":1,"unread":true,"note":{"status":"progress","text":"half way","at":2}}"#.utf8)
    let conv = try JSONDecoder().decode(Conversation.self, from: data)
    #expect(conv.note == Note(status: .progress, text: "half way", at: 2))
    let odd = try JSONDecoder().decode(Note.self, from: Data(#"{"status":"later","text":"x","at":1}"#.utf8))
    #expect(odd.status == .done)
}

// Needs you across projects: the shown project's lines, then every other project's running sessions that wait.

private func waits(_ name: String, dir: String, since: Double, state: SessionState = .waiting, note: Note? = nil) -> Session {
    var x = Session(name: name, created: 1, dir: dir, kind: "claude", label: nil, sessionId: name + "-id", title: name.uppercased(),
                    updatedAt: since, state: state, stateSince: since, prompt: state == .waiting ? permission("Ran `ls`") : nil)
    x.note = note
    return x
}

@Test func needsYouListsThisProjectsLinesFirstThenTheOtherProjectsOldestFirst() {
    let sessions = [
        waits("here-new", dir: "/p", since: 9000),
        waits("far-new", dir: "/r", since: 7000),
        waits("far-old", dir: "/q", since: 1000),
        waits("here-old", dir: "/p", since: 5000),
        waits("far-mid", dir: "/q", since: 3000),
    ]
    let past = c("asked", updated: 8000, unread: true, note: n(.question, "which?"))
    let band = Inbox.needsYou(sessions: sessions, dir: "/p", earlier: [past])
    // This project's first, even though the other projects' waits are older.
    #expect(band.map(\.id) == ["session-here-old", "past-asked", "session-here-new", "session-far-old", "session-far-mid", "session-far-new"])
    #expect(band.map(\.place) == [nil, nil, nil, "q", "q", "r"])
}

@Test func aHiddenProjectsWaitIsLeftOutButNeverTheShownProjects() {
    let sessions = [waits("here", dir: "/p", since: 1000), waits("hid", dir: "/h", since: 2000), waits("far", dir: "/q", since: 3000)]
    #expect(Inbox.needsYou(sessions: sessions, dir: "/p", earlier: [], hidden: ["/h"]).map(\.id) == ["session-here", "session-far"])
    // The project on screen is hidden: its own lines are still there.
    #expect(Inbox.needsYou(sessions: sessions, dir: "/p", earlier: [], hidden: ["/p", "/h"]).map(\.id) == ["session-here", "session-far"])
}

@Test func theAssistantsWaitAndAnotherProjectsQuestionNoteAreListedWithTheirPlace() {
    var assistant = waits("assistant", dir: "/home/u/.blimp/assistant", since: 2000)
    assistant.assistant = true
    let asks = waits("asks", dir: "/q", since: 1000, state: .done, note: n(.question, "ship it?"))
    // Done with a note that isn't a question, or working: not waiting on you.
    let fine = waits("fine", dir: "/q", since: 500, state: .done, note: n(.done, "shipped"))
    let busy = waits("busy", dir: "/q", since: 500, state: .working)
    let band = Inbox.needsYou(sessions: [assistant, asks, fine, busy], dir: "/p", earlier: [])
    #expect(band.map(\.id) == ["session-asks", "session-assistant"])
    #expect(band.map(\.place) == ["q", "Assistant"])
    #expect(band.map(\.words) == ["ship it?", "Ran `ls`"])
}

@Test func onlyTheShownProjectsPastConversationsAreListed() {
    // The phone fetches only the shown project's past conversations: each line from them is this project's, and
    // another project's running session that's done and read says nothing.
    var read = waits("read", dir: "/q", since: 500, state: .done)
    read.unread = false
    let band = Inbox.needsYou(sessions: [read, waits("far", dir: "/q", since: 100)], dir: "/p",
                              earlier: [c("asked", updated: 8000, unread: true, note: n(.question, "which?"))])
    #expect(band.map(\.id) == ["past-asked", "session-far"])
    #expect(band.map(\.place) == [nil, "q"])
}

@Test func aLineFromAnotherProjectNamesItsRepoAndBranch() {
    var sub = waits("sub", dir: "/home/u/web/app", since: 1000)
    sub.work = Work(branch: "feat-x", root: "/home/u/web")
    var tree = waits("tree", dir: "/home/u/web-eng-12", since: 1500)
    tree.work = Work(branch: "eng-12", root: "/home/u/web-eng-12", worktree: true, main: "/home/u/web")
    var here = waits("here", dir: "/p", since: 2000)
    here.work = Work(branch: "main", root: "/p")
    let band = Inbox.needsYou(sessions: [sub, tree, here], dir: "/p", earlier: [])
    #expect(band.map(\.place) == [nil, "web · feat-x", "web · eng-12"])
}

@Test func botAlertsFiltersQuietAndHiddenPostsAndSortsNewestFirst() {
    let okPost = BotPost(id: "post_ok", workspace: "/p", channelId: "general", jobId: "j1", jobName: "Green",
                         actionKind: "shell", status: .ok, startedAt: 900, summary: "ok", unread: true)
    let runningPost = BotPost(id: "post_run", workspace: "/p", channelId: "general", jobId: "j2", jobName: "Run",
                              actionKind: "shell", status: .running, startedAt: 950, summary: "running", unread: true)
    let seenErr = BotPost(id: "post_seen", workspace: "/p", channelId: "general", jobId: "j3", jobName: "Seen",
                          actionKind: "shell", status: .error, startedAt: 990, summary: "err", unread: nil, seenAt: 1000)
    let hiddenErr = BotPost(id: "post_hid", workspace: "/hid", channelId: "general", jobId: "j4", jobName: "Hid",
                            actionKind: "shell", status: .error, startedAt: 1200, summary: "err", unread: true)
    let olderAttn = BotPost(id: "post_old", workspace: "/p", channelId: "general", jobId: "j5", jobName: "Audit",
                            actionKind: "prompt", status: .attention, startedAt: 100, endedAt: 300, summary: "check", unread: true)
    let newerErr = BotPost(id: "post_new", workspace: "/q", channelId: "ch_bugs", jobId: "j6", jobName: "CI",
                           actionKind: "shell", status: .error, startedAt: 200, endedAt: 500, summary: "failed", unread: true)

    let alerts = Inbox.botAlerts(botPosts: [okPost, runningPost, seenErr, hiddenErr, olderAttn, newerErr], hidden: ["/hid/"])
    #expect(alerts.map(\.id) == ["post_new", "post_old"])
}

@Test func needsYouFormatsWaitingCoordinatorsWithChannelTitleAndWorkspacePlaceAndRespectsHidden() {
    let channels = ChannelsState(
        workspaces: [
            "/w/api": WorkspaceChannels(channels: [Channel(id: "ch_12345678", name: "bugs", createdAt: 1)])
        ],
        bindings: [:]
    )
    var hereCoord = waits("coord-111111111111-general", dir: "/home/u/.blimp/coordinators/111111111111/general", since: 1000)
    hereCoord.coordinator = SessionCoordinator(workspace: "/p", channelId: "general")

    var bugsCoord = waits("coord-222222222222-ch_12345678", dir: "/home/u/.blimp/coordinators/222222222222/ch_12345678", since: 2000)
    bugsCoord.coordinator = SessionCoordinator(workspace: "/w/api", channelId: "ch_12345678")

    var hiddenCoord = waits("coord-333333333333-general", dir: "/home/u/.blimp/coordinators/333333333333/general", since: 500)
    hiddenCoord.coordinator = SessionCoordinator(workspace: "/w/secret", channelId: "general")

    let band = Inbox.needsYou(
        sessions: [bugsCoord, hiddenCoord, hereCoord],
        dir: "/p",
        earlier: [],
        hidden: ["/w/secret"],
        channels: channels
    )
    #expect(band.map(\.title) == ["#general coordinator", "#bugs coordinator"])
    #expect(band.map(\.place) == ["p · #general", "api · #bugs"])
}
