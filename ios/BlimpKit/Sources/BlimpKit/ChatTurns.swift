// Chat row grouping, per-turn changed files, turn footers, model-change dividers, and human formatting
// matching the Mac app's Quiet Document rules (app/src/lib/chatrows.ts, app/src/lib/chatdoc.ts, usage.ts).
import Foundation

public enum ChatFormat {
    private static let posix = Locale(identifier: "en_US_POSIX")

    /// Human duration for step timings, agent cards, and turn footers ("0.4s", "41s", "2m 14s", "3m", "1h 05m").
    public static func duration(_ ms: Double) -> String {
        let clamped = max(0, ms)
        if clamped < 1000 {
            return String(format: "%.1fs", locale: posix, max(0.1, clamped / 1000))
        }
        let totalSec = Int((clamped / 1000).rounded())
        if totalSec < 60 { return "\(totalSec)s" }
        if totalSec < 3600 {
            let m = totalSec / 60
            let s = totalSec % 60
            return s == 0 ? "\(m)m" : String(format: "%dm %02ds", locale: posix, m, s)
        }
        let h = totalSec / 3600
        let m = (totalSec % 3600) / 60
        return String(format: "%dh %02dm", locale: posix, h, m)
    }

    /// Model display name for chat footers, model-change dividers, and the composer meta line.
    public static func modelName(_ id: String) -> String {
        var cleaned = id.trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.lowercased().hasSuffix("[1m]") {
            cleaned = String(cleaned.dropLast(4))
        }
        if cleaned.count > 9 {
            let tail = cleaned.suffix(9)
            if tail.first == "-", tail.dropFirst().allSatisfy({ $0.isASCII && $0.isNumber }) {
                cleaned = String(cleaned.dropLast(9))
            }
        }
        let parts = cleaned.split(separator: "-", omittingEmptySubsequences: false)
        guard let first = parts.first else { return cleaned }
        let head = first.lowercased()

        // claude-<family>-<maj>(-<min>)?
        if head == "claude", (parts.count == 3 || parts.count == 4),
           !parts[1].isEmpty, parts[1].allSatisfy({ $0.isASCII && $0.isLetter }),
           !parts[2].isEmpty, parts[2].allSatisfy({ $0.isASCII && $0.isNumber }) {
            let family = capitalizeWord(parts[1])
            if parts.count == 4 {
                if (1...2).contains(parts[3].count), parts[3].allSatisfy({ $0.isASCII && $0.isNumber }) {
                    return "\(family) \(parts[2]).\(parts[3])"
                }
            } else {
                return "\(family) \(parts[2])"
            }
        }

        // gpt-<ver>(-<word>)*
        if head == "gpt", parts.count >= 2, isVersionToken(parts[1]) {
            let rest = parts.dropFirst(2)
            if rest.allSatisfy(isWordToken) {
                let tail = rest.map { " " + capitalizeWord($0) }.joined()
                return "GPT-\(parts[1])\(tail)"
            }
        }

        // gemini-<ver>(-<word>)* (with optional trailing -tiered-(low|medium|high|xhigh))
        if head == "gemini", parts.count >= 2, isVersionToken(parts[1]) {
            var rest = Array(parts.dropFirst(2))
            if rest.allSatisfy(isWordToken) {
                if let last = rest.last?.lowercased(), ["low", "medium", "high", "xhigh"].contains(last) {
                    rest.removeLast()
                    if rest.last?.lowercased() == "tiered" {
                        rest.removeLast()
                    }
                }
                let joined = rest.map(capitalizeWord).joined(separator: " ")
                return joined.isEmpty ? "Gemini \(parts[1])" : "Gemini \(parts[1]) \(joined)"
            }
        }

        return cleaned
    }

    public static func effortLabel(_ effort: String?) -> String? {
        guard let raw = effort?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return nil }
        let lower = raw.lowercased()
        switch lower {
        case "low": return "Low effort"
        case "medium": return "Medium effort"
        case "high": return "High effort"
        case "xhigh": return "Extra high effort"
        case "max": return "Max effort"
        case "ultra": return "Ultra effort"
        case "persistent": return "Persistent effort"
        default:
            return "\(capitalizeWord(Substring(lower))) effort"
        }
    }

    public static func money(_ usd: Double) -> String {
        let value = max(0, usd)
        if value > 0 && value < 0.01 { return "<$0.01" }
        if value < 999.995 {
            return String(format: "$%.2f", locale: posix, value)
        }
        return "$" + withCommas(Int(value.rounded()))
    }

    /// Collapsed header label for a single non-agent tool step.
    public static func stepLabel(_ tool: ChatMessage) -> String {
        if let title = tool.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
            return title
        }
        switch tool.name {
        case "Read": return "Read 1 file"
        case "Edit", "MultiEdit", "NotebookEdit", "Write": return "Edited 1 file"
        case "Bash": return "Ran 1 command"
        case "Grep", "Glob": return "Searched 1 time"
        default: return "1 step"
        }
    }

    private static func capitalizeWord(_ s: Substring) -> String {
        guard let first = s.first else { return "" }
        return first.uppercased() + String(s.dropFirst())
    }

    private static func isVersionToken(_ s: Substring) -> Bool {
        guard !s.isEmpty else { return false }
        return s.split(separator: ".", omittingEmptySubsequences: false).allSatisfy { seg in
            !seg.isEmpty && seg.allSatisfy { $0.isASCII && $0.isNumber }
        }
    }

    private static func isWordToken(_ s: Substring) -> Bool {
        !s.isEmpty && s.allSatisfy { $0.isASCII && ($0.isLetter || $0.isNumber) }
    }

    private static func withCommas(_ n: Int) -> String {
        let digits = Array(String(n))
        var out = ""
        out.reserveCapacity(digits.count + digits.count / 3)
        for (i, ch) in digits.enumerated() {
            if i > 0 && (digits.count - i) % 3 == 0 { out.append(",") }
            out.append(ch)
        }
        return out
    }
}

public enum ChatRow: Sendable, Equatable, Identifiable {
    case message(ChatMessage)
    case steps(id: String, tools: [ChatMessage])
    case agent(ChatMessage)

    public var id: String {
        switch self {
        case .message(let m): m.id
        case .steps(let id, _): "steps-\(id)"
        case .agent(let m): m.id
        }
    }

    public func contains(messageId: String) -> Bool {
        switch self {
        case .message(let m): m.id == messageId
        case .steps(_, let tools): tools.contains { $0.id == messageId }
        case .agent(let m): m.id == messageId
        }
    }
}

public enum ChatRows {
    public static func isAgentTool(_ m: ChatMessage) -> Bool {
        m.role == .tool && (m.agent != nil || m.name == "Agent" || m.name == "Task")
    }

    /// Trailing tool calls with no output yet while the session is working: shown in WorkingRow, not in rows.
    public static func pendingToolIds(in messages: [ChatMessage], working: Bool) -> Set<String> {
        guard working else { return [] }
        var ids: Set<String> = []
        for m in messages.reversed() {
            guard m.role == .tool else { break }
            if m.output == nil { ids.insert(m.id) }
        }
        return ids
    }

    public static func build(messages: [ChatMessage], working: Bool) -> [ChatRow] {
        let pending = pendingToolIds(in: messages, working: working)
        var out: [ChatRow] = []
        var run: [ChatMessage] = []

        func flush() {
            guard let first = run.first else { return }
            out.append(.steps(id: first.id, tools: run))
            run.removeAll(keepingCapacity: true)
        }

        for m in messages {
            if pending.contains(m.id) { continue }
            if m.role == .tool {
                if isAgentTool(m) {
                    flush()
                    out.append(.agent(m))
                } else {
                    run.append(m)
                }
            } else {
                flush()
                out.append(.message(m))
            }
        }
        flush()
        return out
    }
}

public struct ChangedFile: Sendable, Equatable, Identifiable {
    public let file: String
    public let path: String
    public let added: Int
    public let removed: Int
    public let diffs: [DiffPreview]

    public var id: String { path }

    public init(file: String, path: String, added: Int, removed: Int, diffs: [DiffPreview]) {
        self.file = file
        self.path = path
        self.added = added
        self.removed = removed
        self.diffs = diffs
    }
}

public struct TurnFooterInfo: Sendable, Equatable {
    public let model: String?
    public let durationMs: Double?
    public let steps: Int

    public init(model: String? = nil, durationMs: Double? = nil, steps: Int = 0) {
        self.model = model
        self.durationMs = durationMs
        self.steps = steps
    }
}

public struct ModelChange: Sendable, Equatable {
    public let from: String
    public let to: String

    public init(from: String, to: String) {
        self.from = from
        self.to = to
    }
}

public struct TurnAnnotations: Sendable, Equatable {
    public let modelBefore: [String: ModelChange]
    public let filesAfter: [String: [ChangedFile]]
    public let footerAfter: [String: TurnFooterInfo]

    public init(
        modelBefore: [String: ModelChange] = [:],
        filesAfter: [String: [ChangedFile]] = [:],
        footerAfter: [String: TurnFooterInfo] = [:]
    ) {
        self.modelBefore = modelBefore
        self.filesAfter = filesAfter
        self.footerAfter = footerAfter
    }
}

public enum ChatTurns {
    private static func isSwitchNotice(_ m: ChatMessage) -> Bool {
        m.role == .notice && m.kind == "switch"
    }

    private static func isHumanUser(_ m: ChatMessage) -> Bool {
        m.role == .user && PeerMessage.parse(m.text ?? "") == nil
    }

    private static func isTurnStart(_ m: ChatMessage) -> Bool {
        isHumanUser(m) || m.role == .compacted || isSwitchNotice(m)
    }

    public static func analyze(messages: [ChatMessage], rows: [ChatRow], working: Bool) -> TurnAnnotations {
        let rowIds = Set(rows.map(\.id))

        var turns: [[ChatMessage]] = []
        for m in messages {
            if isTurnStart(m) || turns.isEmpty {
                turns.append([m])
            } else {
                turns[turns.count - 1].append(m)
            }
        }

        var modelBefore: [String: ModelChange] = [:]
        var filesAfter: [String: [ChangedFile]] = [:]
        var footerAfter: [String: TurnFooterInfo] = [:]
        var prevModel: String?

        for (ti, turn) in turns.enumerated() {
            let userMsg = turn.first.flatMap { isHumanUser($0) ? $0 : nil }
            let turnStartRowId = userMsg.flatMap { rowIds.contains($0.id) ? $0.id : nil }

            var sawModelInTurn = false
            var lastAssistant: ChatMessage?
            var lastModelName: String?
            var turnDurationMs: Double?
            var lastAt: Double = 0
            var steps = 0

            var fileOrder: [String] = []
            var fileAccum: [String: (file: String, added: Int, removed: Int, diffs: [DiffPreview])] = [:]

            for m in turn {
                if m.at > lastAt { lastAt = m.at }
                if isSwitchNotice(m) {
                    prevModel = nil
                } else if m.role == .tool {
                    steps += 1
                    if let doneAt = m.doneAt, doneAt > lastAt { lastAt = doneAt }
                    if let diff = m.diff, m.error != true {
                        if var existing = fileAccum[diff.path] {
                            existing.added += diff.added
                            existing.removed += diff.removed
                            existing.diffs.append(diff)
                            fileAccum[diff.path] = existing
                        } else {
                            fileOrder.append(diff.path)
                            fileAccum[diff.path] = (file: diff.file, added: diff.added, removed: diff.removed, diffs: [diff])
                        }
                    }
                } else if m.role == .assistant {
                    if rowIds.contains(m.id) { lastAssistant = m }
                    if let d = m.durationMs { turnDurationMs = d }
                    if let raw = m.model?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty {
                        let name = ChatFormat.modelName(raw)
                        lastModelName = name
                        if let prev = prevModel, name != prev {
                            let beforeRowId = (!sawModelInTurn ? turnStartRowId : nil) ?? (rowIds.contains(m.id) ? m.id : nil)
                            if let beforeRowId, modelBefore[beforeRowId] == nil {
                                modelBefore[beforeRowId] = ModelChange(from: prev, to: name)
                            }
                        }
                        prevModel = name
                        sawModelInTurn = true
                    }
                }
            }

            let isActiveTurn = working && ti == turns.count - 1
            if isActiveTurn { continue }
            guard let lastAssistant else { continue }

            let files: [ChangedFile] = fileOrder.compactMap { path in
                guard let acc = fileAccum[path] else { return nil }
                return ChangedFile(file: acc.file, path: path, added: acc.added, removed: acc.removed, diffs: acc.diffs)
            }
            if !files.isEmpty {
                filesAfter[lastAssistant.id] = files
            }

            let durationMs = lastAssistant.durationMs
                ?? turnDurationMs
                ?? userMsg.flatMap { $0.at > 0 && lastAt > $0.at ? lastAt - $0.at : nil }

            if lastModelName != nil || durationMs != nil || steps > 0 {
                footerAfter[lastAssistant.id] = TurnFooterInfo(model: lastModelName, durationMs: durationMs, steps: steps)
            }
        }

        return TurnAnnotations(modelBefore: modelBefore, filesAfter: filesAfter, footerAfter: footerAfter)
    }
}
