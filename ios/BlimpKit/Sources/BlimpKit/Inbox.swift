// A project's inbox (docs/DESIGN.md, "Inbox"): its sessions and unread past conversations sorted under Waiting
// on you, Done (finished, not read yet) and Working, each with a few words from what it asks or Haiku's note on
// its last turn, and the rest folded as "other". Needs you: this project's sessions waiting on you, oldest first,
// then every other project's running sessions that wait, oldest first, each with its place (not a hidden
// project's; the assistant's are in), which the phone shows on top with its answers. The Mac builds the same
// (app/src/lib/inbox.ts), by the same rules.
import Foundation

public struct InboxLine: Equatable, Identifiable, Sendable {
    public let item: DrawerRow.Item
    public let title: String
    public let words: String?
    /// Milliseconds: its newest activity, which Done and the folded rest sort by.
    public let activity: Double
    /// Milliseconds: when it started waiting or working (its state's start), else its activity.
    public let since: Double
    /// A line of another project's, in Needs you: where it is ("web · feat-x", WorkText.place). nil: the shown project's.
    public let place: String?

    public var id: String {
        switch item {
        case .running(let s): "session-" + s.name
        case .past(let c): "past-" + c.sessionId
        }
    }

    public var session: Session? {
        if case .running(let s) = item { return s }
        return nil
    }

    init(_ s: Session, words: String?, place: String? = nil, title: String? = nil) {
        item = .running(s)
        self.title = title ?? s.title
        self.words = words
        activity = s.activity
        since = s.stateSince ?? s.activity
        self.place = place
    }

    init(_ c: Conversation) {
        item = .past(c)
        title = c.title
        words = c.note?.text
        activity = c.updatedAt
        since = c.updatedAt
        place = nil
    }
}

public struct Inbox: Equatable, Sendable {
    public private(set) var waiting: [InboxLine] = []
    public private(set) var done: [InboxLine] = []
    /// Claude working on it now, the longest-running first.
    public private(set) var working: [InboxLine] = []
    /// The project's other running sessions (shells, runs, ones read or done mid-way), newest first: folded.
    public private(set) var other: [InboxLine] = []

    public var isEmpty: Bool { waiting.isEmpty && done.isEmpty && working.isEmpty && other.isEmpty }

    /// What a waiting session asks: a permission's summary, or its first question.
    public static func asked(_ p: Prompt?) -> String? {
        switch p?.kind {
        case .permission: p?.summary
        case .question: p?.questions?.first?.question
        default: nil
        }
    }

    /// A running session that waits on you: what it asks, or a question in its note. nil: it doesn't.
    static func waitingLine(_ s: Session, place: String? = nil, title: String? = nil) -> InboxLine? {
        if s.state == .waiting { return InboxLine(s, words: asked(s.prompt) ?? s.note?.text, place: place, title: title) }
        if s.state == .done, s.note?.status == .question { return InboxLine(s, words: s.note?.text, place: place, title: title) }
        return nil
    }

    /// dir's running sessions, and its past conversations that no running session has open.
    public init(dir: String, sessions: [Session], earlier: [Conversation]) {
        for s in sessions where s.dir == dir {
            let n = s.note
            if let w = Self.waitingLine(s) { waiting.append(w) }
            else if s.state == .done, s.unread == true, n?.status != .progress { done.append(InboxLine(s, words: n?.text)) }
            else if s.state == .working { working.append(InboxLine(s, words: nil)) }
            else { other.append(InboxLine(s, words: nil)) }
        }
        for c in Self.unreadPast(dir: dir, sessions: sessions, earlier: earlier) {
            if c.note?.status == .question { waiting.append(InboxLine(c)) } else { done.append(InboxLine(c)) }
        }
        waiting = Self.newestFirst(waiting)
        done = Self.newestFirst(done)
        other = Self.newestFirst(other)
        working = Self.oldestFirst(working)
    }

    /// Unread attention or error scheduled-job bot posts for non-hidden workspaces, newest first.
    public static func botAlerts(botPosts: [BotPost], hidden: Set<String> = []) -> [BotPost] {
        botPosts
            .filter { post in
                guard Channels.isBotAlert(post) else { return false }
                return !hidden.contains(post.workspace) && !hidden.contains { Channels.sameDir($0, post.workspace) }
            }
            .sorted { a, b in
                let aAt = a.endedAt ?? a.startedAt
                let bAt = b.endedAt ?? b.startedAt
                if aAt != bAt { return aAt > bAt }
                if a.startedAt != b.startedAt { return a.startedAt > b.startedAt }
                return a.id < b.id
            }
    }

    /// Needs you, in dir: each of its running sessions that waits on you (as Waiting on you has them), and its
    /// unread past conversations with a question, the oldest wait first; then each running session of another
    /// folder that waits on you, the oldest wait first, with its place. Not one whose folder is hidden (dir's own
    /// never is); the assistant's is listed, as its questions need you too. Only dir's past conversations: the
    /// phone fetches no other project's. Waiting channel coordinators display `#<channel> coordinator` and `<workspace> · #<channel>`.
    public static func needsYou(
        sessions: [Session],
        dir: String,
        earlier: [Conversation],
        hidden: Set<String> = [],
        channels: ChannelsState? = nil
    ) -> [InboxLine] {
        let past = unreadPast(dir: dir, sessions: sessions, earlier: earlier)
            .filter { $0.note?.status == .question }
            .map { InboxLine($0) }

        var here: [InboxLine] = []
        var away: [InboxLine] = []
        for s in sessions {
            let isHere = Channels.sameDir(s.canonicalWorkspace, dir) || s.dir == dir
            if isHere {
                if let coord = s.coordinator {
                    let display = coordinatorDisplay(for: coord, channels: channels)
                    if let line = waitingLine(s, place: display.place, title: display.title) {
                        here.append(line)
                    }
                } else if let line = waitingLine(s) {
                    here.append(line)
                }
            } else {
                let isHidden = hidden.contains(s.dir)
                    || hidden.contains { Channels.sameDir($0, s.canonicalWorkspace) }
                guard !isHidden else { continue }
                if let coord = s.coordinator {
                    let display = coordinatorDisplay(for: coord, channels: channels)
                    if let line = waitingLine(s, place: display.place, title: display.title) {
                        away.append(line)
                    }
                } else if let line = waitingLine(s, place: WorkText.place(s)) {
                    away.append(line)
                }
            }
        }
        return oldestFirst(here + past) + oldestFirst(away)
    }

    private static func coordinatorDisplay(
        for coord: SessionCoordinator,
        channels: ChannelsState?
    ) -> (title: String, place: String) {
        let channelName: String
        if coord.channelId == Channels.generalId {
            channelName = "general"
        } else {
            channelName = Channels.channelsForWorkspace(channels, workspace: coord.workspace)
                .first(where: { $0.id == coord.channelId })?.name ?? coord.channelId
        }
        let normWs = Channels.normalizeDir(coord.workspace)
        let workspaceName = Drawer.name(of: normWs.isEmpty ? coord.workspace : normWs)
        return (title: "#\(channelName) coordinator", place: "\(workspaceName) · #\(channelName)")
    }

    /// Only what changed since `since` (ms): the lines with activity from then on. Waiting on you stays whole.
    public func changed(since: Double) -> Inbox {
        var i = self
        i.done = done.filter { $0.activity >= since }
        i.working = working.filter { $0.activity >= since }
        i.other = other.filter { $0.activity >= since }
        return i
    }

    // dir's unread past conversations that no running session has open, and not still in progress.
    private static func unreadPast(dir: String, sessions: [Session], earlier: [Conversation]) -> [Conversation] {
        var open: Set<String> = []
        for s in sessions where Channels.sameDir(s.canonicalWorkspace, dir) || s.dir == dir {
            if let sid = s.sessionId { open.insert(sid) }
            for seg in s.segmentIds ?? [] { open.insert(seg) }
        }
        return earlier.filter { $0.unread == true && !open.contains($0.sessionId) && $0.note?.status != .progress }
    }

    // Ties keep the list's order.
    private static func newestFirst(_ l: [InboxLine]) -> [InboxLine] {
        l.enumerated().sorted { $0.element.activity != $1.element.activity ? $0.element.activity > $1.element.activity : $0.offset < $1.offset }.map(\.element)
    }

    private static func oldestFirst(_ l: [InboxLine]) -> [InboxLine] {
        l.enumerated().sorted { $0.element.since != $1.element.since ? $0.element.since < $1.element.since : $0.offset < $1.offset }.map(\.element)
    }
}

/// The inbox's ages and its line for coming back, in short words. Times are ms.
public enum InboxText {
    /// Working this long, a session gets a clock: "how long has the deploy been running".
    public static let long: Double = 30 * 60_000
    /// Away this long (the app in the background), the inbox says what changed since.
    public static let away: Double = 30 * 60_000

    /// "asked just now", "asked 6m ago".
    public static func asked(since: Double, now: Double) -> String { "asked " + ago(since, now: now) }
    /// "finished just now", "finished 3m ago".
    public static func finished(since: Double, now: Double) -> String { "finished " + ago(since, now: now) }
    /// "working <1m", "working 14m".
    public static func working(since: Double, now: Double) -> String { "working " + JobsText.duration(now - since) }

    /// "just now" under a minute, else "6m ago", "1h 5m ago", "2d ago".
    public static func ago(_ at: Double, now: Double) -> String {
        now - at < 60_000 ? "just now" : JobsText.duration(now - at) + " ago"
    }

    /// Coming back after a while: "4 finished, 1 asking, 2 working", leaving out a count of none. The rows that
    /// "Show these" shows (inbox.changed(since:)): the project's finished and working since then, and Needs you
    /// (other projects' waits too), so the counts and the list agree. nil: nothing to say.
    public static func since(_ since: Double, inbox: Inbox, needs: [InboxLine]) -> String? {
        let shown = inbox.changed(since: since)
        let finished = shown.done.count
        let asking = needs.count
        let working = shown.working.count
        let parts = [(finished, "finished"), (asking, "asking"), (working, "working")].filter { $0.0 > 0 }.map { "\($0.0) \($0.1)" }
        return parts.isEmpty ? nil : parts.joined(separator: ", ")
    }
}
