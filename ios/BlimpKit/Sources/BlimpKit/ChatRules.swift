// Rules for a chat open on the phone: which reply never folds, where the "since you left" line goes, which
// session to answer next, what a code block's Run button says (feature 2: blimpd runs a command Claude
// handed over in a run session of its own, then can type its result back to Claude).
import Foundation

public enum ChatFold {
    /// Claude's newest reply in what the chat shows. It never folds: its end is usually the part you want.
    public static func newest(_ shown: [ChatMessage]) -> String? {
        shown.last { $0.role == .assistant && !($0.text ?? "").isEmpty }?.id
    }
}

public enum SinceYouLeft {
    /// The message the "since you left" line goes above: the first one newer than when this phone last had the
    /// chat on screen (lastShown, ms), when Claude replied since and neither app has shown that yet (unread).
    /// nil for no line: never on screen here, nothing new, only your own messages new, or all of it new.
    public static func first(_ shown: [ChatMessage], lastShown: Double?, unread: Bool) -> String? {
        guard unread, let lastShown, let i = shown.firstIndex(where: { $0.at > lastShown }), i > 0,
              shown[i...].contains(where: { $0.role == .assistant }) else { return nil }
        return shown[i].id
    }
}

/// After you answer in one chat, the next session in its project waiting on you, so a backlog clears in a row.
public struct NextWaiting: Equatable, Sendable {
    public let session: Session
    /// How many other sessions wait, this one included.
    public let count: Int

    public var words: String {
        count > 1 ? "Next: \(session.title) is waiting (\(count) left)" : "Next: \(session.title) is waiting"
    }

    /// The session other than `name` the inbox lists first under Needs you, in dir (the chat's project): by its
    /// rule (it waits, or it's done with a question for you) and in its order (the oldest wait first, ties in the
    /// list's order). Only those with Claude (or Claude Code's folder trust question) in them: the chip opens it
    /// to answer. Only dir's: Needs you's lines from other projects aren't this chat's. nil when none waits.
    public static func after(_ name: String, in sessions: [Session], dir: String) -> NextWaiting? {
        let others = Inbox.needsYou(sessions: sessions, dir: dir, earlier: []).compactMap(\.session).filter { s in
            s.dir == dir && s.name != name && (s.isClaude || s.prompt != nil)
        }
        guard let first = others.first else { return nil }
        return NextWaiting(session: first, count: others.count)
    }
}

/// Where a command Claude handed over stands, for the Run button under its code block.
public enum RunStatus: Equatable, Sendable {
    case ready
    /// The phone asked blimpd to start it.
    case starting
    /// Each with the run session's name.
    case running(String)
    case ended(String, exit: Int)
    case sending(String)
    case sent(String)

    /// The commands blimpd offers to run for `message`: Session.runnable, for Claude's latest reply only (from
    /// when it began, runnableAt). nil for anything else.
    public static func offers(_ message: ChatMessage, in session: Session?) -> [String]? {
        guard message.role == .assistant, let s = session, let r = s.runnable, !r.isEmpty, message.at >= (s.runnableAt ?? 0) else { return nil }
        return r
    }

    /// `command`'s newest run for `session` since its latest reply began (Session.latestRun). starting: commands
    /// the phone is starting; sending, sent: run sessions whose result is going, or went, to Claude.
    public static func of(_ command: String, for session: Session, in sessions: [Session], starting: Set<String> = [],
                          sending: Set<String> = [], sent: Set<String> = []) -> RunStatus {
        guard let run = session.latestRun(of: command, in: sessions), let r = run.run else { return starting.contains(command) ? .starting : .ready }
        if sent.contains(run.name) { return .sent(run.name) }
        if sending.contains(run.name) { return .sending(run.name) }
        if let exit = r.exit { return .ended(run.name, exit: exit) }
        return .running(run.name)
    }

    /// What shows beside the button; nil before it's run.
    public var words: String? {
        switch self {
        case .ready: nil
        case .starting: "Starting…"
        case .running: "Running…"
        case .ended(_, let exit): exit == 0 ? "Finished · exit 0" : "Failed · exit \(exit)"
        case .sending: "Sending…"
        case .sent: "Result sent to Claude"
        }
    }

    /// It ended and its result hasn't gone to Claude: "Send result to Claude" shows.
    public var canSend: Bool {
        if case .ended = self { return true }
        return false
    }
}

/// A message delivered from another session (either `[from <name>]` / `blimpd send` or Claude Code's
/// `<teammate-message>` wrapper): folded in the chat instead of showing as a user bubble.
public struct PeerMessage: Sendable, Equatable {
    public let from: String
    public let body: String

    public init(from: String, body: String) {
        self.from = from
        self.body = body
    }

    public static func parse(_ text: String) -> PeerMessage? {
        if let bracket = parseBracket(text) { return bracket }
        return parseTeammate(text)
    }

    // Matches `[from <name>]\n<body>`, `[from <name>] <body>`, and blimpd send's
    // `[from blimp session <name>; reply with: ...]\n<body>`.
    private static func parseBracket(_ text: String) -> PeerMessage? {
        guard text.hasPrefix("[from ") else { return nil }
        let afterPrefix = text.index(text.startIndex, offsetBy: 6)
        guard let close = text[afterPrefix...].firstIndex(of: "]") else { return nil }
        let header = text[afterPrefix..<close]
        guard !header.contains("\n") else { return nil }
        let afterClose = text.index(after: close)
        guard afterClose < text.endIndex, text[afterClose] == "\n" || text[afterClose] == " " else { return nil }
        var sender = header.trimmingCharacters(in: .whitespaces)
        if sender.hasPrefix("blimp session ") {
            let rest = sender.dropFirst("blimp session ".count)
            sender = String(rest.split(separator: ";", maxSplits: 1).first ?? rest).trimmingCharacters(in: .whitespaces)
        }
        guard !sender.isEmpty else { return nil }
        let body = text[text.index(after: afterClose)...].trimmingCharacters(in: .whitespacesAndNewlines)
        guard !body.isEmpty else { return nil }
        return PeerMessage(from: sender, body: body)
    }

    // Matches Claude Code's teammate wrapper (app/src/lib/chatrows.ts peerMessage):
    // `Another Claude session sent a message:` + `<teammate-message ...>...</teammate-message>`.
    private static func parseTeammate(_ text: String) -> PeerMessage? {
        let trimmed = text.drop(while: { $0.isWhitespace })
        guard trimmed.hasPrefix("Another Claude session sent a message:") else { return nil }
        guard let openTag = trimmed.range(of: "<teammate-message") else { return nil }
        let afterTag = openTag.upperBound
        guard afterTag < trimmed.endIndex, trimmed[afterTag].isWhitespace || trimmed[afterTag] == ">" else { return nil }
        guard let tagEnd = trimmed[afterTag...].firstIndex(of: ">") else { return nil }
        let attrs = trimmed[afterTag..<tagEnd]
        let contentStart = trimmed.index(after: tagEnd)
        let contentEnd = trimmed[contentStart...].range(of: "</teammate-message>")?.lowerBound ?? trimmed.endIndex
        let inner = trimmed[contentStart..<contentEnd].trimmingCharacters(in: .whitespacesAndNewlines)

        var sender = "another session"
        if let attr = attrs.range(of: "teammate_id=\""),
           attr.lowerBound == attrs.startIndex || attrs[attrs.index(before: attr.lowerBound)].isWhitespace {
            let idStart = attr.upperBound
            if let idEnd = attrs[idStart...].firstIndex(of: "\"") {
                let id = String(attrs[idStart..<idEnd])
                if !id.isEmpty { sender = id }
            }
        }
        if let data = inner.data(using: .utf8),
           let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let result = obj["result"] as? String {
            return PeerMessage(from: sender, body: result)
        }
        return PeerMessage(from: sender, body: inner)
    }
}

/// When each chat was last on screen on this phone, for "since you left" (ChatModel.lastShown).
public enum LastShown {
    /// A chat not on screen for this long is forgotten.
    static let keep: Double = 30 * 24 * 60 * 60_000

    /// last, with `shown` on screen until now; ones not on screen for a month are dropped.
    public static func markShown(_ last: [String: Double], _ shown: [String], now: Double) -> [String: Double] {
        var out = last.filter { now - $0.value < keep }
        for k in shown { out[k] = now }
        return out
    }
}
