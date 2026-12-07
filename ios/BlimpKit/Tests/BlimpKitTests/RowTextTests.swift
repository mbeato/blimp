import Foundation
import Testing
@testable import BlimpKit

// The same cases as the Mac's (app/src/lib/jobs.test.ts, handoff.test.ts, work.test.ts), plus the phone's
// running time in the jobs caption.

private let minute: Double = 60_000
private let now: Double = 1_000_000_000

private func job(_ id: String, _ status: JobStatus = .running, started: Double = now - 5 * minute, ended: Double? = nil, exit: Int? = nil) -> Job {
    Job(id: id, kind: .bash, label: "Job \(id)", startedAt: started, status: status, endedAt: ended, exit: exit)
}

private func row(_ name: String, state: SessionState = .done, title: String? = nil, id: String? = "s", handoff: Handoff? = nil,
                 work: Work? = nil, run: Run? = nil) -> Session {
    var s = Session(name: name, created: 1, dir: "/w", kind: "claude", label: nil, sessionId: id, title: title ?? name.uppercased(),
                    updatedAt: nil, state: state, stateSince: nil, prompt: nil)
    s.handoff = handoff
    s.work = work
    s.run = run
    return s
}

@Test func aSessionWithoutJobsHasNoJobsCaption() {
    #expect(JobsText.caption(nil, now: now) == nil)
    #expect(JobsText.caption([], now: now) == nil)
}

@Test func theJobsCaptionCountsTheJobsThatRunAndHowLongTheOldestHas() {
    #expect(JobsText.caption([job("a")], now: now) == "1 job · 5m")
    #expect(JobsText.caption([job("a", started: now - 14 * minute), job("b"), job("c", .done, ended: now - minute)], now: now) == "2 jobs · 14m")
    #expect(JobsText.caption([job("a", started: now - 20_000)], now: now) == "1 job · <1m")
}

@Test func withNoneRunningAJobThatFinishedInTheLast30MinutesIsJobDone() {
    #expect(JobsText.caption([job("a", .done, ended: now - 29 * minute, exit: 0)], now: now) == "job done")
    #expect(JobsText.caption([job("a", .failed, ended: now - minute, exit: 1)], now: now) == "job done")
}

@Test func aJobThatFinishedOver30MinutesAgoOrWasStoppedIsntMentioned() {
    #expect(JobsText.caption([job("a", .done, ended: now - 31 * minute)], now: now) == nil)
    #expect(JobsText.caption([job("a", .stopped, ended: now - minute)], now: now) == nil)
}

@Test func howLongAJobHasRunReadsAsMinutesThenHoursAndMinutesThenDays() {
    #expect(JobsText.duration(20_000) == "<1m")
    #expect(JobsText.duration(12 * minute + 59_000) == "12m")
    #expect(JobsText.duration(65 * minute) == "1h 5m")
    #expect(JobsText.duration(120 * minute) == "2h")
    #expect(JobsText.duration(50 * 60 * minute) == "2d")
    #expect(JobsText.duration(-5) == "<1m")
}

@Test func aJobsStateIsItsRunningTimeOrHowItEndedWithItsExitCode() {
    #expect(JobsText.state(job("a", started: now - 12 * minute), now: now) == "12m")
    #expect(JobsText.state(job("a", .done, exit: 0), now: now) == "done · exit 0")
    #expect(JobsText.state(job("a", .done), now: now) == "done")
    #expect(JobsText.state(job("a", .failed, exit: 1), now: now) == "failed · exit 1")
    #expect(JobsText.state(job("a", .failed), now: now) == "failed")
    #expect(JobsText.state(job("a", .stopped), now: now) == "stopped")
    #expect(JobsText.kindWord(.bash) == "Command" && JobsText.kindWord(.monitor) == "Monitor")
    #expect(JobsText.kindWord(.agent) == "Agent" && JobsText.kindWord(.workflow) == "Workflow")
}

@Test func tokenCountsReadAs950And620kAnd1M() {
    let shown = [950, 620_000, 255_009, 200_000, 1_000_000, 1_048_576, 1_500_000].map(ContextText.tokens)
    #expect(shown == ["950", "620k", "255k", "200k", "1M", "1M", "1.5M"])
}

@Test func theContextMeterShowsFromHalfFullAndInRedFrom80Percent() {
    #expect(ContextText.meter(nil) == nil)
    #expect(ContextText.meter(ContextWindow(used: 499_000, limit: 1_000_000)) == nil)
    #expect(ContextText.meter(ContextWindow(used: 10, limit: 0)) == nil)
    #expect(ContextText.meter(ContextWindow(used: 620_000, limit: 1_000_000))
        == ContextMeter(percent: 62, fraction: 0.62, high: false, label: "Context 62% (620k of 1M tokens)"))
    // Shown as 80%, so red too.
    #expect(ContextText.meter(ContextWindow(used: 795_000, limit: 1_000_000))
        == ContextMeter(percent: 80, fraction: 0.795, high: true, label: "Context 80% (795k of 1M tokens)"))
    #expect(ContextText.meter(ContextWindow(used: 160_000, limit: 200_000))?.label == "Context 80% (160k of 200k tokens)")
    // Over the window (an old limit for a model): the gauge stops at full.
    #expect(ContextText.meter(ContextWindow(used: 250_000, limit: 200_000))
        == ContextMeter(percent: 125, fraction: 1, high: true, label: "Context 125% (250k of 200k tokens)"))
}

@Test func aRowSaysWritingHandoffThenHandedOffOnceItsIdleAndWaitingWins() {
    #expect(HandoffText.words(row("a")) == nil)
    #expect(HandoffText.words(row("a", state: .working, handoff: Handoff(state: .writing))) == "Writing handoff")
    #expect(HandoffText.words(row("a", state: .working, handoff: Handoff(state: .started, child: "b"))) == nil)
    #expect(HandoffText.words(row("a", handoff: Handoff(state: .started, child: "b"))) == "Handed off")
    #expect(HandoffText.words(row("a", state: .waiting, handoff: Handoff(state: .writing))) == nil)
    #expect(HandoffText.words(row("a", handoff: Handoff(state: .failed, error: "x"))) == nil)
}

@Test func aHandoffAnOlderBlimpdCantDoSaysToUpdateIt() {
    #expect(HandoffText.failure("not found") == "This server's blimpd is too old to continue in a new session. Update it first.")
    #expect(HandoffText.failure("no session named x") == "Couldn't continue in a new session: no session named x")
}

@Test func theBranchCaptionAndLineSayWhichBranchAndAWorktree() {
    #expect(WorkText.branch(row("a")) == nil)
    #expect(WorkText.branchLine(row("a", work: Work(root: "/w"))) == nil)
    #expect(WorkText.branch(row("a", work: Work(branch: "feat-x"))) == "feat-x")
    #expect(WorkText.branchLine(row("a", work: Work(branch: "feat-x"))) == "On branch feat-x")
    #expect(WorkText.branchLine(row("a", work: Work(branch: "feat-x", worktree: true))) == "On branch feat-x (worktree)")
}

@Test func theRealListsJobsAndContextReadAsTheMacsDo() throws {
    guard case .sessions(let list) = EventsMessage.decode(Data(sessions03.utf8)) else { Issue.record("no sessions"); return }
    #expect(JobsText.caption(list[0].jobs, now: 1792624236489) == "1 job · 18m")
    #expect(ContextText.meter(list[0].context)?.label == "Context 62% (621k of 1M tokens)")
    #expect(ContextText.meter(list[1].context) == nil)
}

private func pr(_ number: Int, _ state: String, checks: String? = nil, review: String? = nil, conflict: Bool? = nil) -> PullRequest {
    PullRequest(number: number, title: "PR \(number)", state: state, url: "https://github.com/x/y/pull/\(number)", checks: checks, review: review,
                conflict: conflict)
}

@Test func aPullRequestsWordsAreItsChecksItsReviewAndAConflictInThatOrder() {
    let words = { (p: PullRequest) in WorkText.pr(row("a", work: Work(prs: [p]))) }
    #expect(words(pr(14, "OPEN")) == "PR #14")
    #expect(words(pr(14, "OPEN", checks: "fail", review: "required")) == "PR #14 · checks fail · review waits")
    #expect(words(pr(14, "open", checks: "pass", review: "approved", conflict: true)) == "PR #14 · checks pass · approved · conflicts")
    #expect(words(pr(14, "OPEN", checks: "pending", review: "changes")) == "PR #14 · checks running · changes asked")
    #expect(words(pr(14, "OPEN", conflict: false)) == "PR #14")
    // A word this app doesn't know adds nothing.
    #expect(words(pr(14, "OPEN", checks: "skipped", review: "dismissed")) == "PR #14")
    #expect(words(pr(14, "MERGED", checks: "pass")) == "PR #14 merged")
    #expect(words(pr(14, "Closed")) == "PR #14 closed")
}

@Test func theRowNamesTheFirstOpenPullRequestElseTheNewestAndNoneWithoutAny() {
    #expect(WorkText.pr(row("a")) == nil)
    #expect(WorkText.pr(row("a", work: Work(branch: "feat-x", prs: []))) == nil)
    #expect(WorkText.pr(row("a", work: Work(prs: [pr(15, "MERGED"), pr(14, "OPEN", checks: "fail")]))) == "PR #14 · checks fail")
    #expect(WorkText.pr(row("a", work: Work(prs: [pr(15, "CLOSED"), pr(14, "MERGED")]))) == "PR #15 closed")
}

private let berlin = TimeZone(identifier: "Europe/Berlin")!
// 2026-12-07 13:05:00 in Berlin (12:05 UTC).
private let at1305: Double = 1_796_645_100_000

@Test func aLimitStopSaysWhenItResumesOrWhenItReset() {
    #expect(WorkText.limit(Limit(), now: at1305, zone: berlin) == "stopped by a limit")
    #expect(WorkText.limit(Limit(until: at1305 + 60 * minute), now: at1305, zone: berlin) == "resumes 14:05")
    #expect(WorkText.limit(Limit(until: at1305 - 65 * minute), now: at1305, zone: berlin) == "limit reset at 12:00")
    // Not today in that zone: with the day.
    #expect(WorkText.limit(Limit(until: at1305 + 3 * 24 * 60 * minute - 5 * minute), now: at1305, zone: berlin) == "resumes Dec 10 13:00")
    #expect(WorkText.limit(Limit(until: at1305 - 14 * 60 * minute), now: at1305, zone: berlin) == "limit reset at Dec 6 23:05")
}

@Test func aSessionsPlaceIsItsProjectAndBranchAndTheAssistantsIsAssistant() {
    #expect(WorkText.place(row("a")) == "w")
    #expect(WorkText.place(row("a", work: Work(branch: "feat-x"))) == "w · feat-x")
    // Named by its checkout's top folder, not the folder it started in.
    var sub = Session(name: "a", created: 1, dir: "/home/u/web/app", kind: "claude", label: nil, sessionId: "s", title: "A", updatedAt: nil,
                      state: .done, stateSince: nil, prompt: nil)
    sub.work = Work(branch: "feat-x", root: "/home/u/web")
    #expect(WorkText.place(sub) == "web · feat-x")
    // In a linked worktree its checkout's top folder is the worktree's: named by the repo's main folder instead.
    var worktree = Session(name: "a", created: 1, dir: "/home/u/web-eng-12", kind: "claude", label: nil, sessionId: "s", title: "A",
                           updatedAt: nil, state: .done, stateSince: nil, prompt: nil)
    worktree.work = Work(branch: "eng-12", root: "/home/u/web-eng-12", worktree: true, main: "/home/u/web")
    #expect(WorkText.place(worktree) == "web · eng-12")
    // An older blimpd sends no main: the worktree's own folder.
    worktree.work?.main = nil
    #expect(WorkText.place(worktree) == "web-eng-12 · eng-12")
    var assistant = row("assistant")
    assistant.assistant = true
    #expect(WorkText.place(assistant) == "Assistant")
}

@Test func aRowsCaptionIsTheLimitTheHandoffTheBranchThePullRequestAndTheJobs() {
    var s = row("a", work: Work(branch: "feat-x", prs: [pr(14, "OPEN", checks: "fail")]))
    s.jobs = [job("j1", started: now - 3 * minute), job("j2")]
    s.limit = Limit(until: now + 60 * minute)
    let zone = TimeZone(identifier: "UTC")!
    // now is 1970-01-12 13:46:40 UTC.
    #expect(RowCaption(s, all: [], now: now, zone: zone).text == "resumes 14:46 · feat-x · PR #14 · checks fail · 2 jobs · 5m")
    // The limit only on a done row.
    var working = row("a", state: .working, work: s.work)
    working.limit = s.limit
    #expect(RowCaption(working, all: [], now: now, zone: zone).text == "feat-x · PR #14 · checks fail")
    var stopped = row("a")
    stopped.limit = Limit()
    #expect(RowCaption(stopped, all: [], now: now).text == "stopped by a limit")
    #expect(RowCaption(row("a", work: Work(prs: [pr(3, "MERGED")])), all: [], now: now).text == "PR #3 merged")
    #expect(RowCaption(row("a", handoff: Handoff(state: .started, child: "b")), all: [], now: now).text == "Handed off")
    #expect(RowCaption(row("a"), all: [], now: now).text == nil)
}
