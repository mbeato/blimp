// Detects running session names inside chat message text and encodes/decodes blimp-session: URLs
// (Swift port of app/src/lib/chatdoc.ts:findSessionNames).
import Foundation

public struct SessionMatch: Sendable, Equatable {
    public let range: Range<String.Index>
    public let name: String

    public init(range: Range<String.Index>, name: String) {
        self.range = range
        self.name = name
    }
}

public struct ExactSessionMatch: Sendable, Equatable {
    public let name: String
    public let hadCaret: Bool

    public init(name: String, hadCaret: Bool) {
        self.name = name
        self.hadCaret = hadCaret
    }
}

public enum SessionLinks {
    private static let minNameLength = 4
    private static let scheme = "blimp-session"
    // RFC 3986 unreserved characters so "/", "?", "#", "%", and whitespace always percent-encode cleanly.
    private static let allowedChars: CharacterSet = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))

    /// Finds every whole-word occurrence of any session name (length >= 4) in `text`, longest-first at each position,
    /// consuming an optional leading `^` into `SessionMatch.range`.
    /// Excludes names embedded in identifiers or file paths (`atlas-web.ts`, `path/atlas-web`, `.atlas-web`) while
    /// still matching a name followed by sentence punctuation (`atlas-web.`).
    public static func find(in text: String, names: [String]) -> [SessionMatch] {
        guard !text.isEmpty else { return [] }
        var seen: Set<String> = []
        var list: [String] = []
        for n in names where n.count >= minNameLength {
            if seen.insert(n).inserted {
                list.append(n)
            }
        }
        guard !list.isEmpty else { return [] }
        list.sort { a, b in
            if a.count != b.count { return a.count > b.count }
            return a < b
        }

        var byFirst: [Character: [String]] = [:]
        for n in list {
            if let first = n.first {
                byFirst[first, default: []].append(n)
            }
        }

        var out: [SessionMatch] = []
        var i = text.startIndex
        while i < text.endIndex {
            guard let candidates = byFirst[text[i]] else {
                i = text.index(after: i)
                continue
            }
            let matchStart: String.Index
            if i > text.startIndex, text[text.index(before: i)] == "^" {
                matchStart = text.index(before: i)
            } else {
                matchStart = i
            }
            if !isValidBefore(in: text, at: matchStart) {
                i = text.index(after: i)
                continue
            }
            var matched = false
            for name in candidates {
                if text[i...].hasPrefix(name),
                   let end = text.index(i, offsetBy: name.count, limitedBy: text.endIndex),
                   text[i..<end] == name,
                   isValidAfter(in: text, at: end) {
                    out.append(SessionMatch(range: matchStart..<end, name: name))
                    i = end
                    matched = true
                    break
                }
            }
            if !matched {
                i = text.index(after: i)
            }
        }
        return out
    }

    /// Matches a string whose trimmed contents are solely a whole-word session name (with an optional leading `^`).
    public static func exact(in raw: String, names: [String]) -> ExactSessionMatch? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let matches = find(in: trimmed, names: names)
        guard matches.count == 1,
              let match = matches.first,
              match.range.lowerBound == trimmed.startIndex,
              match.range.upperBound == trimmed.endIndex else {
            return nil
        }
        return ExactSessionMatch(name: match.name, hadCaret: trimmed.hasPrefix("^"))
    }

    /// True when `text` ends with a standalone `^` that can serve as a session-reference prefix before a code span.
    public static func hasTrailingStandaloneCaret(in text: String) -> Bool {
        guard text.hasSuffix("^") else { return false }
        return isValidBefore(in: text, at: text.index(before: text.endIndex))
    }

    /// Encodes a session name as a `blimp-session:<percent-encoded>` URL that round-trips losslessly.
    public static func url(for name: String) -> URL? {
        guard !name.isEmpty,
              let encoded = name.addingPercentEncoding(withAllowedCharacters: allowedChars) else {
            return nil
        }
        return URL(string: "\(scheme):\(encoded)")
    }

    /// Extracts the session name from a `blimp-session:` URL.
    public static func sessionName(from url: URL) -> String? {
        guard url.scheme?.lowercased() == scheme else { return nil }
        let raw = url.absoluteString
        guard let colon = raw.firstIndex(of: ":") else { return nil }
        var payload = String(raw[raw.index(after: colon)...])
        if payload.hasPrefix("//") {
            payload = String(payload.dropFirst(2))
        }
        guard let decoded = payload.removingPercentEncoding, !decoded.isEmpty else { return nil }
        return decoded
    }

    // Matches WORDISH = /[\p{L}\p{N}_\-/]/u from app/src/lib/chatdoc.ts.
    private static func isWordish(_ ch: Character) -> Bool {
        ch.isLetter || ch.isNumber || ch == "_" || ch == "-" || ch == "/"
    }

    private static func isValidBefore(in text: String, at start: String.Index) -> Bool {
        guard start > text.startIndex else { return true }
        let prev = text[text.index(before: start)]
        return !(isWordish(prev) || prev == ".")
    }

    private static func isValidAfter(in text: String, at end: String.Index) -> Bool {
        guard end < text.endIndex else { return true }
        let next = text[end]
        if isWordish(next) { return false }
        if next == "." {
            let afterDot = text.index(after: end)
            if afterDot < text.endIndex, isWordish(text[afterDot]) {
                return false
            }
        }
        return true
    }
}
