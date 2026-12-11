// Pure date-divider/timestamp formatting and "@" file-mention matching/filtering for iOS chat polish
// (matches app/src/lib/chatdoc.ts, app/src/lib/chatrules.ts, and app/src/lib/fuzzy.ts).
import Foundation

public enum ChatDates {
    /// Whether two millisecond timestamps fall on the same calendar day.
    public static func sameDay(_ a: Double, _ b: Double, calendar: Calendar = .current) -> Bool {
        calendar.isDate(Date(timeIntervalSince1970: a / 1000), inSameDayAs: Date(timeIntervalSince1970: b / 1000))
    }

    /// Day-divider label over a day's first message: "Today", "Yesterday", "MMM d" (same year), or "MMM d, yyyy".
    public static func dayLabel(
        _ ms: Double,
        now: Double,
        calendar: Calendar = .current,
        locale: Locale = .current
    ) -> String {
        let date = Date(timeIntervalSince1970: ms / 1000)
        let nowDate = Date(timeIntervalSince1970: now / 1000)
        if calendar.isDate(date, inSameDayAs: nowDate) {
            return "Today"
        }
        let startOfToday = calendar.startOfDay(for: nowDate)
        if let yesterday = calendar.date(byAdding: .day, value: -1, to: startOfToday),
           calendar.isDate(date, inSameDayAs: yesterday) {
            return "Yesterday"
        }
        let sameYear = calendar.component(.year, from: date) == calendar.component(.year, from: nowDate)
        let formatter = DateFormatter()
        formatter.calendar = calendar
        formatter.timeZone = calendar.timeZone
        formatter.locale = locale
        formatter.dateFormat = sameYear ? "MMM d" : "MMM d, yyyy"
        return formatter.string(from: date)
    }

    /// Short clock time for a message timestamp in milliseconds (e.g. "2:35 PM").
    public static func clockTime(
        _ ms: Double,
        locale: Locale = .current,
        timeZone: TimeZone = .current
    ) -> String {
        let formatter = DateFormatter()
        formatter.locale = locale
        formatter.timeZone = timeZone
        formatter.dateStyle = .none
        formatter.timeStyle = .short
        return formatter.string(from: Date(timeIntervalSince1970: ms / 1000))
    }
}

public struct MentionMatch: Sendable, Equatable {
    public let range: Range<String.Index>
    public let query: String

    public init(range: Range<String.Index>, query: String) {
        self.range = range
        self.query = query
    }
}

public enum ChatMentions {
    private static let contiguousBonus = 200_000
    private static let wordStartBonus = 100_000
    private static let scatteredCap = 89_900

    /// Detects an active "@" mention ending at `cursor`: the current whitespace-delimited token must start with "@".
    /// Ignores email addresses such as `user@example.com`.
    public static func match(in text: String, at cursor: String.Index) -> MentionMatch? {
        guard cursor > text.startIndex, cursor <= text.endIndex else { return nil }
        var i = cursor
        while i > text.startIndex {
            let prev = text.index(before: i)
            if text[prev].isWhitespace { break }
            i = prev
        }
        guard i < cursor, text[i] == "@" else { return nil }
        let queryStart = text.index(after: i)
        return MentionMatch(range: i..<cursor, query: String(text[queryStart..<cursor]))
    }

    /// Replaces `match.range` with `value` followed by a single space (reusing an existing trailing space if present).
    public static func insert(
        in text: String,
        match: MentionMatch,
        value: String
    ) -> (text: String, cursor: String.Index) {
        let before = String(text[..<match.range.lowerBound])
        let after = String(text[match.range.upperBound...])
        let hasTrailingSpace = after.first == " "
        let inserted = hasTrailingSpace ? value : value + " "
        let nextText = before + inserted + after
        let cursorOffset = min(before.count + value.count + 1, nextText.count)
        let cursor = nextText.index(nextText.startIndex, offsetBy: cursorOffset)
        return (text: nextText, cursor: cursor)
    }

    /// Case-insensitive fuzzy subsequence scorer preferring contiguous and path/word-boundary matches.
    /// Higher score is better; returns `nil` when `query` does not match `target`.
    public static func fuzzyScore(_ query: String, target: String) -> Int? {
        let trimmed = query.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
        let qNoSpaces = trimmed.filter { !$0.isWhitespace }
        guard !qNoSpaces.isEmpty else { return 0 }

        let collapsed = trimmed.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        let pieces = collapsed == qNoSpaces ? [qNoSpaces] : [collapsed, qNoSpaces]

        let rawChars = Array(target)
        let lowerChars = Array(target.lowercased())
        var best: Int? = nil

        for piece in pieces {
            let pChars = Array(piece)
            guard pChars.count <= lowerChars.count else { continue }
            let lastStart = lowerChars.count - pChars.count
            for i in 0...lastStart {
                var matches = true
                for j in 0..<pChars.count {
                    if lowerChars[i + j] != pChars[j] {
                        matches = false
                        break
                    }
                }
                if matches {
                    let boundary = isBoundaryAt(i, raw: rawChars, lower: lowerChars) ? wordStartBonus : 0
                    let s = contiguousBonus + boundary - min(i, 50) * 10
                    if let current = best {
                        if s > current { best = s }
                    } else {
                        best = s
                    }
                }
            }
        }

        if best == nil {
            let qChars = Array(qNoSpaces)
            var sc = 0
            var ti = 0
            var run = 0
            for ch in qChars {
                var found: Int?
                var k = ti
                while k < lowerChars.count {
                    if lowerChars[k] == ch {
                        found = k
                        break
                    }
                    k += 1
                }
                guard let idx = found else { return nil }
                run = (idx == ti && ti > 0) ? (run + 1) : 0
                sc += (1 + run * 2) * 100
                if isBoundaryAt(idx, raw: rawChars, lower: lowerChars) {
                    sc += 300
                }
                sc -= min(idx - ti, 5) * 10
                ti = idx + 1
            }
            best = min(sc, scatteredCap)
        }

        guard let score = best else { return nil }
        return score - min(lowerChars.count, 4000)
    }

    /// Returns up to `limit` files ranked by fuzzy match against `query` (or the first `limit` when `query` is empty).
    public static func filterFiles(_ files: [String], query: String, limit: Int = 8) -> [String] {
        guard limit > 0 else { return [] }
        if query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return Array(files.prefix(limit))
        }
        var scored: [(index: Int, file: String, score: Int)] = []
        scored.reserveCapacity(files.count)
        for (index, file) in files.enumerated() {
            if let score = fuzzyScore(query, target: file) {
                scored.append((index: index, file: file, score: score))
            }
        }
        scored.sort { a, b in
            if a.score != b.score { return a.score > b.score }
            return a.index < b.index
        }
        return scored.prefix(limit).map(\.file)
    }

    private static func isBoundary(_ ch: Character?) -> Bool {
        guard let ch else { return true }
        return ch.isWhitespace || ch == "/" || ch == "." || ch == "_" || ch == "-" || ch == "~" || ch == ":"
    }

    private static func isBoundaryAt(_ index: Int, raw: [Character], lower: [Character]) -> Bool {
        if index <= 0 { return true }
        if isBoundary(lower[index - 1]) { return true }
        if raw.count == lower.count, raw[index].isUppercase, raw[index - 1].isLowercase { return true }
        return false
    }
}
