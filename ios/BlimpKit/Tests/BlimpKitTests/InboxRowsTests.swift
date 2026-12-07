import Foundation
import Testing
@testable import BlimpKit

// Needs you in a project, the inbox's ages, a row's caption, the banner's arrivals and following a handoff.

private func live(_ name: String, dir: String = "/p", state: SessionState = .done, since: Double? = nil, prompt: Prompt? = nil,
                  note: Note? = nil) -> Session {
    var x = Session(name: name, created: 1, dir: dir, kind: "claude", label: nil, sessionId: name + "-id", title: name.uppercased(),
                    updatedAt: since, state: state, stateSince: since, prompt: prompt)
    x.note = note
    return x
}

private let yesNo = Prompt(kind: .permission, at: 1, answerable: true, tool: "Bash", summary: "Ran `ls`", options: ["Yes", "No"], questions: nil)
private let minute = 60_000.0

@Test func needsYouIsThisProjectsWaitingSessionsOldestFirstWithItsPastQuestionsThenTheOtherProjects() {
    let sessions = [
        live("new", dir: "/p", state: .waiting, since: 9000, prompt: yesNo),
        live("far", dir: "/q", state: .waiting, since: 2000, prompt: yesNo),
        live("asks", dir: "/p", since: 5000, note: Note(status: .question, text: "ship it?", at: 1)),
        live("away", dir: "/q", since: 1000, note: Note(status: .question, text: "which one?", at: 1)),
        live("busy", dir: "/p", state: .working, since: 1000),
    ]
    let earlier = [Conversation(sessionId: "c1", title: "OLD Q", updatedAt: 4000, unread: true, note: Note(status: .question, text: "which?", at: 1)),
                   Conversation(sessionId: "c2", title: "DONE", updatedAt: 3000, unread: true, note: Note(status: .done, text: "x", at: 1))]
    let band = Inbox.needsYou(sessions: sessions, dir: "/p", earlier: earlier)
    #expect(band.map(\.id) == ["past-c1", "session-asks", "session-new", "session-away", "session-far"])
    #expect(band.map(\.words) == ["which?", "ship it?", "Ran `ls`", "which one?", "Ran `ls`"])
    // Another project's waits follow, in every project's inbox.
    #expect(Inbox.needsYou(sessions: sessions, dir: "/q", earlier: []).map(\.id) == ["session-away", "session-far", "session-asks", "session-new"])
    // This project's are the same as its Waiting on you, oldest first.
    #expect(band.filter { $0.place == nil }.map(\.id) == Inbox(dir: "/p", sessions: sessions, earlier: earlier).waiting.reversed().map(\.id))
}

@Test func comingBackShowsOnlyWhatChangedSinceButEveryWait() {
    let sessions = [live("w", state: .waiting, since: 2000, prompt: yesNo), live("old", since: 2000), live("new", since: 9000),
                    live("run", state: .working, since: 9500)]
    var withUnread = sessions
    withUnread[1].unread = true
    withUnread[2].unread = true
    let i = Inbox(dir: "/p", sessions: withUnread, earlier: []).changed(since: 5000)
    #expect(i.waiting.map(\.id) == ["session-w"])
    #expect(i.done.map(\.id) == ["session-new"])
    #expect(i.working.map(\.id) == ["session-run"])
}

@Test func theSinceLineCountsWhatShowTheseShows() {
    // finished: this project's unread ones since then (not read, not another project's); asking: Needs you,
    // another project's wait too, as Needs you lists it
    var read = live("read", since: 9000)
    read.unread = false
    var far = live("far", dir: "/q", since: 9000)
    far.unread = true
    var old = live("old", since: 2000)
    old.unread = true
    var new = live("new", since: 9000)
    new.unread = true
    let sessions = [live("w", state: .waiting, since: 2000, prompt: yesNo), live("elsewhere", dir: "/q", state: .waiting, since: 2000, prompt: yesNo),
                    old, new, read, far,
                    live("run", state: .working, since: 9500)]
    let earlier = [Conversation(sessionId: "c1", title: "PAST", updatedAt: 8000, unread: true, note: nil)]
    let inbox = Inbox(dir: "/p", sessions: sessions, earlier: earlier)
    let needs = Inbox.needsYou(sessions: sessions, dir: "/p", earlier: earlier)
    #expect(InboxText.since(5000, inbox: inbox, needs: needs) == "2 finished, 2 asking, 1 working")
    #expect(needs.count == 2)
    #expect(inbox.changed(since: 5000).done.count == 2)
    #expect(InboxText.since(5000, inbox: Inbox(dir: "/p", sessions: [old], earlier: []), needs: []) == nil)
}

@Test func agesReadShortAndJustNowUnderAMinute() {
    let now = 10_000_000.0
    #expect(InboxText.asked(since: now - 30_000, now: now) == "asked just now")
    #expect(InboxText.asked(since: now - 6 * minute, now: now) == "asked 6m ago")
    #expect(InboxText.finished(since: now - 65 * minute, now: now) == "finished 1h 5m ago")
    #expect(InboxText.working(since: now - 14 * minute, now: now) == "working 14m")
    #expect(InboxText.working(since: now - 10_000, now: now) == "working <1m")
    // the phone's clock a little behind the server's
    #expect(InboxText.ago(now + 5000, now: now) == "just now")
}

@Test func theDrawerButtonSaysAskingWhenNeedsYouHasALineNotOnScreen() {
    // a done session whose note is a question is in Needs you, so the badge asks too
    var asks = live("asks", since: 5000, note: Note(status: .question, text: "ship it?", at: 1))
    asks.unread = true
    let needs = Inbox.needsYou(sessions: [asks], dir: "/p", earlier: [])
    #expect(Drawer.others([asks], onScreen: nil) == .unread)
    #expect(Drawer.badge([asks], needs: needs, onScreen: nil) == .asking)
    #expect(Drawer.badge([asks], needs: needs, onScreen: "asks") == .none)
    // a past question counts wherever you are
    let past = Conversation(sessionId: "c1", title: "Q", updatedAt: 1, unread: true, note: Note(status: .question, text: "which?", at: 1))
    #expect(Drawer.badge([asks], needs: Inbox.needsYou(sessions: [], dir: "/p", earlier: [past]), onScreen: "asks") == .asking)
    // another project's wait is in Needs you, so the badge asks for it
    let far = live("far", dir: "/q", state: .waiting, since: 5000, prompt: yesNo)
    #expect(Drawer.badge([far], needs: Inbox.needsYou(sessions: [far], dir: "/p", earlier: []), onScreen: nil) == .asking)
    // nothing in Needs you: the unread rule
    var done = live("done", since: 5000)
    done.unread = true
    #expect(Drawer.badge([done], needs: [], onScreen: nil) == .unread)
}

@Test func aRowsCaptionHasTheHandoffTheBranchThePullRequestAndTheJobsAndItsParent() throws {
    guard case .sessions(let list) = EventsMessage.decode(Data(sessions03.utf8)) else { throw Failed() }
    let now = 1792624236489.0
    let web1 = RowCaption(list[0], all: list, now: now)
    // waiting: the handoff's words give way; its open PR, gh said nothing more; 1 job running for 18m (a running
    // one beats the failed one)
    #expect(web1.text == "feat-x · PR #42 · 1 job · 18m")
    #expect(web1.continued == nil)
    #expect(web1.branch == "On branch feat-x")
    #expect(RowCaption(list[1], all: list, now: now).branch == "On branch feat-x (worktree)")
    let child = RowCaption(list[3], all: list, now: now)
    #expect(child.continued == "Continued from Fix the phone login")
    #expect(child.text == nil)
    #expect(RowCaption(list[3], all: [], now: now).continued == "Continued from web-1")
    var writing = list[1]
    writing.handoff = Handoff(state: .writing)
    #expect(RowCaption(writing, all: list, now: now).text == "Writing handoff · feat-x · PR #42")
}

@Test func aBannerIsForASessionThatStartedWaitingOrFinishedWorkingNotTheOneOnScreen() {
    let before = Arrivals.states([live("a", state: .working), live("b", state: .working), live("c", state: .done), live("d", state: .waiting),
                                  live("e", state: .working)])
    let now = [live("a", state: .waiting), live("b", state: .done), live("c", state: .done), live("d", state: .done), live("e", state: .waiting),
               live("new", state: .waiting)]
    let news = Arrivals.news(before: before, sessions: now, onScreen: "e")
    #expect(news.map(\.session.name) == ["a", "b"])
    #expect(news.map(\.waiting) == [true, false])
}

@Test func aHandoffAskedForHereIsFollowedUntilItStartsOrFails() {
    var watch = HandoffWatch()
    watch.watch("p")
    watch.watch("q")
    // an older handoff's result, before this one was seen being written, says nothing
    #expect(watch.news([live("p").with(Handoff(state: .started, child: "old")), live("q")]).isEmpty)
    #expect(watch.news([live("p").with(Handoff(state: .writing)), live("q").with(Handoff(state: .writing))]).isEmpty)
    #expect(watch.news([live("p").with(Handoff(state: .started, child: "k", file: "/w/h.md")),
                        live("q").with(Handoff(state: .failed, error: "No handoff file came back"))]) == [
        .init(parent: "p", child: "k", error: nil), .init(parent: "q", child: nil, error: "No handoff file came back"),
    ])
    #expect(watch.isEmpty)
    // a session that ended while writing is no longer followed, and says nothing
    watch.watch("r")
    #expect(watch.news([]).isEmpty)
    #expect(watch.isEmpty)
}

private struct Failed: Error {}

extension Session {
    fileprivate func with(_ h: Handoff) -> Session {
        var s = self
        s.handoff = h
        return s
    }
}
