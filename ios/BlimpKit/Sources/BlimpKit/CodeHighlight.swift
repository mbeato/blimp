// Lightweight, linear-time syntax tokenizer for Markdown code blocks on iOS.
// Produces merged CodeToken spans whose concatenated text always equals the input code.
import Foundation

public enum CodeTokenKind: Sendable, Equatable {
    case plain
    case keyword
    case string
    case number
    case function
    case type
    case comment
    case diffAdd
    case diffDel
}

public struct CodeToken: Sendable, Equatable {
    public let kind: CodeTokenKind
    public let text: String

    public init(kind: CodeTokenKind, text: String) {
        self.kind = kind
        self.text = text
    }
}

public enum CodeHighlight {
    private static let maxLength = 50_000

    /// Human-readable display label for a fenced code block's language tag (matches app/src/lib/chatdoc.ts).
    public static func label(for language: String) -> String {
        let trimmed = language.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        let first = String(trimmed.prefix { !$0.isWhitespace })
        switch first.lowercased() {
        case "ts", "typescript": return "TypeScript"
        case "tsx": return "TSX"
        case "js", "javascript": return "JavaScript"
        case "jsx": return "JSX"
        case "sh", "bash", "zsh", "shell", "console": return "Shell"
        case "py", "python": return "Python"
        case "rs", "rust": return "Rust"
        case "swift": return "Swift"
        case "go", "golang": return "Go"
        case "json": return "JSON"
        case "html": return "HTML"
        case "xml", "svg": return "XML"
        case "css": return "CSS"
        case "md", "markdown": return "Markdown"
        case "yaml", "yml": return "YAML"
        case "sql": return "SQL"
        case "diff", "patch": return "Diff"
        case "c": return "C"
        case "cpp", "c++", "cc", "h", "hpp": return "C++"
        default: return first
        }
    }

    /// Tokenizes `code` for `language`, preserving every character identically (`tokens.map(\.text).joined() == code`).
    public static func tokenize(_ code: String, language: String) -> [CodeToken] {
        guard !code.isEmpty else { return [] }
        let lang = normalizedLanguage(language)
        guard !lang.isEmpty, code.count <= maxLength else {
            return [CodeToken(kind: .plain, text: code)]
        }

        let scalars = Array(code.unicodeScalars)
        switch lang {
        case "diff", "patch":
            return tokenizeDiff(scalars)
        case "json":
            return tokenizeJSON(scalars)
        case "yaml", "yml":
            return tokenizeYAML(scalars)
        case "sh", "bash", "zsh", "shell", "console":
            return tokenizeShell(scalars)
        case "sql":
            return tokenizeSQL(scalars)
        case "html", "xml", "svg":
            return tokenizeMarkup(scalars)
        case "css":
            return tokenizeCSS(scalars)
        case "swift":
            return tokenizeCFamily(scalars, spec: swiftSpec)
        case "ts", "typescript", "tsx", "js", "javascript", "jsx":
            return tokenizeCFamily(scalars, spec: jsSpec)
        case "py", "python":
            return tokenizeCFamily(scalars, spec: pythonSpec)
        case "rs", "rust":
            return tokenizeCFamily(scalars, spec: rustSpec)
        case "go", "golang":
            return tokenizeCFamily(scalars, spec: goSpec)
        case "c", "cpp", "c++", "cc", "h", "hpp":
            return tokenizeCFamily(scalars, spec: cppSpec)
        default:
            return [CodeToken(kind: .plain, text: code)]
        }
    }

    private static func normalizedLanguage(_ language: String) -> String {
        let trimmed = language.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        return String(trimmed.prefix { !$0.isWhitespace }).lowercased()
    }

    // MARK: - Token builder

    private struct TokenBuilder {
        let scalars: [Unicode.Scalar]
        private var spans: [(kind: CodeTokenKind, start: Int, end: Int)] = []

        init(scalars: [Unicode.Scalar]) {
            self.scalars = scalars
        }

        mutating func emit(_ kind: CodeTokenKind, _ start: Int, _ end: Int) {
            guard start < end else { return }
            if let last = spans.last, last.kind == kind, last.end == start {
                spans[spans.count - 1].end = end
            } else {
                spans.append((kind, start, end))
            }
        }

        func build() -> [CodeToken] {
            spans.map { span in
                var view = String.UnicodeScalarView()
                view.reserveCapacity(span.end - span.start)
                view.append(contentsOf: scalars[span.start..<span.end])
                return CodeToken(kind: span.kind, text: String(view))
            }
        }
    }

    // MARK: - Scalar helpers

    private static func isAsciiDigit(_ s: Unicode.Scalar) -> Bool { s.value >= 48 && s.value <= 57 }
    private static func isAsciiUpper(_ s: Unicode.Scalar) -> Bool { s.value >= 65 && s.value <= 90 }
    private static func isAsciiLower(_ s: Unicode.Scalar) -> Bool { s.value >= 97 && s.value <= 122 }
    private static func isAsciiAlpha(_ s: Unicode.Scalar) -> Bool { isAsciiUpper(s) || isAsciiLower(s) }
    private static func isAsciiHex(_ s: Unicode.Scalar) -> Bool {
        isAsciiDigit(s) || (s.value >= 65 && s.value <= 70) || (s.value >= 97 && s.value <= 102)
    }
    private static func isIdentStart(_ s: Unicode.Scalar) -> Bool { isAsciiAlpha(s) || s == "_" }
    private static func isIdentPart(_ s: Unicode.Scalar) -> Bool { isIdentStart(s) || isAsciiDigit(s) }
    private static func isSpaceOrTab(_ s: Unicode.Scalar) -> Bool { s == " " || s == "\t" }
    private static func isWhitespace(_ s: Unicode.Scalar) -> Bool { s == " " || s == "\t" || s == "\n" || s == "\r" }

    private static func sliceString(_ scalars: [Unicode.Scalar], _ start: Int, _ end: Int) -> String {
        var view = String.UnicodeScalarView()
        view.reserveCapacity(end - start)
        view.append(contentsOf: scalars[start..<end])
        return String(view)
    }

    private static func hasPrefix(_ scalars: [Unicode.Scalar], at i: Int, _ prefix: String) -> Bool {
        var j = i
        for p in prefix.unicodeScalars {
            guard j < scalars.count, scalars[j] == p else { return false }
            j += 1
        }
        return true
    }

    // MARK: - Diff

    private static func tokenizeDiff(_ scalars: [Unicode.Scalar]) -> [CodeToken] {
        var out = TokenBuilder(scalars: scalars)
        let n = scalars.count
        var i = 0
        while i < n {
            let lineStart = i
            while i < n, scalars[i] != "\n" { i += 1 }
            let lineEnd = i
            let kind: CodeTokenKind
            if hasPrefix(scalars, at: lineStart, "+++")
                || hasPrefix(scalars, at: lineStart, "---")
                || hasPrefix(scalars, at: lineStart, "diff ") {
                kind = .comment
            } else if hasPrefix(scalars, at: lineStart, "@@") {
                kind = .keyword
            } else if lineStart < lineEnd, scalars[lineStart] == "+" {
                kind = .diffAdd
            } else if lineStart < lineEnd, scalars[lineStart] == "-" {
                kind = .diffDel
            } else {
                kind = .plain
            }
            out.emit(kind, lineStart, lineEnd)
            if i < n {
                out.emit(.plain, i, i + 1)
                i += 1
            }
        }
        return out.build()
    }

    // MARK: - JSON

    private static func tokenizeJSON(_ scalars: [Unicode.Scalar]) -> [CodeToken] {
        var out = TokenBuilder(scalars: scalars)
        let n = scalars.count
        var i = 0
        while i < n {
            let s = scalars[i]
            if s == "\"" {
                let start = i
                i += 1
                while i < n {
                    if scalars[i] == "\\", i + 1 < n {
                        i += 2
                    } else if scalars[i] == "\"" {
                        i += 1
                        break
                    } else {
                        i += 1
                    }
                }
                var k = i
                while k < n, isWhitespace(scalars[k]) { k += 1 }
                let isKey = k < n && scalars[k] == ":"
                out.emit(isKey ? .number : .string, start, i)
            } else if isAsciiDigit(s) || (s == "-" && i + 1 < n && isAsciiDigit(scalars[i + 1])) {
                let start = i
                if s == "-" { i += 1 }
                while i < n, isAsciiDigit(scalars[i]) { i += 1 }
                if i + 1 < n, scalars[i] == ".", isAsciiDigit(scalars[i + 1]) {
                    i += 1
                    while i < n, isAsciiDigit(scalars[i]) { i += 1 }
                }
                if i < n, scalars[i] == "e" || scalars[i] == "E" {
                    var e = i + 1
                    if e < n, scalars[e] == "+" || scalars[e] == "-" { e += 1 }
                    if e < n, isAsciiDigit(scalars[e]) {
                        i = e
                        while i < n, isAsciiDigit(scalars[i]) { i += 1 }
                    }
                }
                out.emit(.number, start, i)
            } else if isAsciiAlpha(s) {
                let start = i
                while i < n, isAsciiAlpha(scalars[i]) { i += 1 }
                let word = sliceString(scalars, start, i)
                let kind: CodeTokenKind = (word == "true" || word == "false" || word == "null") ? .keyword : .plain
                out.emit(kind, start, i)
            } else {
                out.emit(.plain, i, i + 1)
                i += 1
            }
        }
        return out.build()
    }

    // MARK: - YAML

    private static let yamlKeywords: Set<String> = ["true", "false", "null", "yes", "no", "~"]

    private static func isYAMLNumber(_ word: String) -> Bool {
        let scalars = Array(word.unicodeScalars)
        guard !scalars.isEmpty else { return false }
        var i = 0
        if scalars[i] == "-" || scalars[i] == "+" { i += 1 }
        guard i < scalars.count, isAsciiDigit(scalars[i]) else { return false }
        while i < scalars.count, isAsciiDigit(scalars[i]) || scalars[i] == "_" { i += 1 }
        if i < scalars.count, scalars[i] == "." {
            i += 1
            guard i < scalars.count, isAsciiDigit(scalars[i]) else { return false }
            while i < scalars.count, isAsciiDigit(scalars[i]) || scalars[i] == "_" { i += 1 }
        }
        return i == scalars.count
    }

    private static func tokenizeYAML(_ scalars: [Unicode.Scalar]) -> [CodeToken] {
        var out = TokenBuilder(scalars: scalars)
        let n = scalars.count
        var pos = 0
        while pos < n {
            let lineStart = pos
            while pos < n, scalars[pos] != "\n" { pos += 1 }
            let lineEnd = pos
            var i = lineStart

            // Leading indentation and optional list marker "- "
            let indentStart = i
            while i < lineEnd, isSpaceOrTab(scalars[i]) { i += 1 }
            out.emit(.plain, indentStart, i)

            if i + 1 < lineEnd, scalars[i] == "-", isSpaceOrTab(scalars[i + 1]) {
                let dashStart = i
                i += 1
                while i < lineEnd, isSpaceOrTab(scalars[i]) { i += 1 }
                out.emit(.plain, dashStart, i)
            }

            // Full-line comment
            if i < lineEnd, scalars[i] == "#" {
                out.emit(.comment, i, lineEnd)
                i = lineEnd
            }

            // Optional mapping key before ":"
            if i < lineEnd, scalars[i] != "\"", scalars[i] != "'", scalars[i] != "-", scalars[i] != "#" {
                var k = i
                var colonIndex: Int?
                while k < lineEnd {
                    let c = scalars[k]
                    if c == ":", k + 1 == lineEnd || isSpaceOrTab(scalars[k + 1]) || scalars[k + 1] == "\r" {
                        colonIndex = k
                        break
                    }
                    if c == "\"" || c == "'" || c == "{" || c == "[" || (c == "#" && k > i && isSpaceOrTab(scalars[k - 1])) {
                        break
                    }
                    k += 1
                }
                if let colon = colonIndex, colon > i {
                    out.emit(.number, i, colon)
                    out.emit(.plain, colon, colon + 1)
                    i = colon + 1
                }
            }

            // Remainder of line
            while i < lineEnd {
                let s = scalars[i]
                if s == "#", i == lineStart || isSpaceOrTab(scalars[i - 1]) {
                    out.emit(.comment, i, lineEnd)
                    i = lineEnd
                } else if s == "\"" {
                    let start = i
                    i += 1
                    while i < lineEnd {
                        if scalars[i] == "\\", i + 1 < lineEnd {
                            i += 2
                        } else if scalars[i] == "\"" {
                            i += 1
                            break
                        } else {
                            i += 1
                        }
                    }
                    out.emit(.string, start, i)
                } else if s == "'" {
                    let start = i
                    i += 1
                    while i < lineEnd {
                        if scalars[i] == "'" {
                            if i + 1 < lineEnd, scalars[i + 1] == "'" {
                                i += 2
                            } else {
                                i += 1
                                break
                            }
                        } else {
                            i += 1
                        }
                    }
                    out.emit(.string, start, i)
                } else if !isWhitespace(s), s != ",", s != "[", s != "]", s != "{", s != "}", s != ":" {
                    let start = i
                    while i < lineEnd {
                        let c = scalars[i]
                        if isWhitespace(c) || c == "," || c == "]" || c == "}" { break }
                        if c == "#", i > start, isSpaceOrTab(scalars[i - 1]) { break }
                        i += 1
                    }
                    let word = sliceString(scalars, start, i)
                    if yamlKeywords.contains(word.lowercased()) {
                        out.emit(.keyword, start, i)
                    } else if isYAMLNumber(word) {
                        out.emit(.number, start, i)
                    } else {
                        out.emit(.plain, start, i)
                    }
                } else {
                    out.emit(.plain, i, i + 1)
                    i += 1
                }
            }

            if pos < n {
                out.emit(.plain, pos, pos + 1)
                pos += 1
            }
        }
        return out.build()
    }

    // MARK: - Shell

    private static let shellKeywords: Set<String> = [
        "if", "then", "else", "elif", "fi", "for", "in", "do", "done",
        "while", "until", "case", "esac", "function", "local", "export",
        "return", "exit", "set", "true", "false",
    ]

    private static func tokenizeShell(_ scalars: [Unicode.Scalar]) -> [CodeToken] {
        var out = TokenBuilder(scalars: scalars)
        let n = scalars.count
        var i = 0
        while i < n {
            let s = scalars[i]
            if s == "#", i == 0 || isWhitespace(scalars[i - 1]) || scalars[i - 1] == ";" || scalars[i - 1] == "|" || scalars[i - 1] == "&" {
                let start = i
                while i < n, scalars[i] != "\n" { i += 1 }
                out.emit(.comment, start, i)
            } else if s == "\"" {
                let start = i
                i += 1
                while i < n {
                    if scalars[i] == "\\", i + 1 < n {
                        i += 2
                    } else if scalars[i] == "\"" {
                        i += 1
                        break
                    } else {
                        i += 1
                    }
                }
                out.emit(.string, start, i)
            } else if s == "'" {
                let start = i
                i += 1
                while i < n {
                    if scalars[i] == "'" {
                        i += 1
                        break
                    }
                    i += 1
                }
                out.emit(.string, start, i)
            } else if s == "$" {
                let start = i
                if i + 1 < n, scalars[i + 1] == "{" {
                    i += 2
                    while i < n, scalars[i] != "}", scalars[i] != "\n" { i += 1 }
                    if i < n, scalars[i] == "}" { i += 1 }
                    out.emit(.type, start, i)
                } else if i + 1 < n, isIdentStart(scalars[i + 1]) {
                    i += 2
                    while i < n, isIdentPart(scalars[i]) { i += 1 }
                    out.emit(.type, start, i)
                } else if i + 1 < n, isAsciiDigit(scalars[i + 1]) || scalars[i + 1] == "?" || scalars[i + 1] == "#"
                            || scalars[i + 1] == "$" || scalars[i + 1] == "!" || scalars[i + 1] == "@" || scalars[i + 1] == "*" {
                    i += 2
                    out.emit(.type, start, i)
                } else {
                    out.emit(.plain, i, i + 1)
                    i += 1
                }
            } else if isAsciiDigit(s), i == 0 || !isIdentPart(scalars[i - 1]) {
                let start = i
                while i < n, isAsciiDigit(scalars[i]) { i += 1 }
                out.emit(.number, start, i)
            } else if isIdentStart(s) {
                let start = i
                let precededByFlagOrPath = start > 0 && (scalars[start - 1] == "-" || scalars[start - 1] == "/")
                while i < n, isIdentPart(scalars[i]) { i += 1 }
                let word = sliceString(scalars, start, i)
                if !precededByFlagOrPath, shellKeywords.contains(word) {
                    out.emit(.keyword, start, i)
                } else {
                    out.emit(.plain, start, i)
                }
            } else {
                out.emit(.plain, i, i + 1)
                i += 1
            }
        }
        return out.build()
    }

    // MARK: - SQL

    private static let sqlKeywords: Set<String> = [
        "SELECT", "FROM", "WHERE", "AND", "OR", "NOT", "IN", "IS", "NULL", "AS", "ON",
        "JOIN", "LEFT", "RIGHT", "INNER", "OUTER", "FULL", "CROSS", "GROUP", "BY",
        "ORDER", "ASC", "DESC", "LIMIT", "OFFSET", "HAVING", "UNION", "ALL", "DISTINCT",
        "INSERT", "INTO", "VALUES", "UPDATE", "SET", "DELETE", "CREATE", "ALTER", "DROP",
        "TABLE", "INDEX", "VIEW", "DATABASE", "SCHEMA", "IF", "EXISTS", "PRIMARY", "KEY",
        "FOREIGN", "REFERENCES", "UNIQUE", "CHECK", "DEFAULT", "CONSTRAINT", "CASE", "WHEN",
        "THEN", "ELSE", "END", "LIKE", "ILIKE", "BETWEEN", "CAST", "COALESCE", "COUNT",
        "SUM", "AVG", "MIN", "MAX", "BEGIN", "COMMIT", "ROLLBACK", "TRANSACTION", "WITH",
        "RECURSIVE", "RETURNING", "TRUE", "FALSE", "INT", "INTEGER", "BIGINT", "TEXT",
        "VARCHAR", "BOOLEAN", "BOOL", "TIMESTAMP", "DATE", "JSON", "JSONB", "UUID",
        "FLOAT", "DOUBLE", "NUMERIC", "DECIMAL",
    ]

    private static func tokenizeSQL(_ scalars: [Unicode.Scalar]) -> [CodeToken] {
        var out = TokenBuilder(scalars: scalars)
        let n = scalars.count
        var i = 0
        while i < n {
            let s = scalars[i]
            if s == "-", i + 1 < n, scalars[i + 1] == "-" {
                let start = i
                while i < n, scalars[i] != "\n" { i += 1 }
                out.emit(.comment, start, i)
            } else if s == "/", i + 1 < n, scalars[i + 1] == "*" {
                let start = i
                i += 2
                while i < n {
                    if scalars[i] == "*", i + 1 < n, scalars[i + 1] == "/" {
                        i += 2
                        break
                    }
                    i += 1
                }
                out.emit(.comment, start, i)
            } else if s == "'" {
                let start = i
                i += 1
                while i < n {
                    if scalars[i] == "\\", i + 1 < n {
                        i += 2
                    } else if scalars[i] == "'" {
                        if i + 1 < n, scalars[i + 1] == "'" {
                            i += 2
                        } else {
                            i += 1
                            break
                        }
                    } else {
                        i += 1
                    }
                }
                out.emit(.string, start, i)
            } else if isAsciiDigit(s) {
                let start = i
                while i < n, isAsciiDigit(scalars[i]) { i += 1 }
                if i + 1 < n, scalars[i] == ".", isAsciiDigit(scalars[i + 1]) {
                    i += 1
                    while i < n, isAsciiDigit(scalars[i]) { i += 1 }
                }
                out.emit(.number, start, i)
            } else if isIdentStart(s) {
                let start = i
                while i < n, isIdentPart(scalars[i]) { i += 1 }
                let word = sliceString(scalars, start, i)
                out.emit(sqlKeywords.contains(word.uppercased()) ? .keyword : .plain, start, i)
            } else {
                out.emit(.plain, i, i + 1)
                i += 1
            }
        }
        return out.build()
    }

    // MARK: - HTML / XML / SVG

    private static func tokenizeMarkup(_ scalars: [Unicode.Scalar]) -> [CodeToken] {
        var out = TokenBuilder(scalars: scalars)
        let n = scalars.count
        var i = 0
        while i < n {
            if hasPrefix(scalars, at: i, "<!--") {
                let start = i
                i += 4
                while i < n {
                    if hasPrefix(scalars, at: i, "-->") {
                        i += 3
                        break
                    }
                    i += 1
                }
                out.emit(.comment, start, i)
            } else if scalars[i] == "<", i + 1 < n,
                      isAsciiAlpha(scalars[i + 1]) || scalars[i + 1] == "/" || scalars[i + 1] == "!" || scalars[i + 1] == "?" {
                let openStart = i
                i += 1
                if i < n, scalars[i] == "/" || scalars[i] == "!" || scalars[i] == "?" { i += 1 }
                out.emit(.plain, openStart, i)

                let tagStart = i
                while i < n, isIdentPart(scalars[i]) || scalars[i] == "-" || scalars[i] == ":" { i += 1 }
                out.emit(.keyword, tagStart, i)

                while i < n, scalars[i] != ">" {
                    let c = scalars[i]
                    if c == "\"" || c == "'" {
                        let quote = c
                        let start = i
                        i += 1
                        while i < n {
                            if scalars[i] == quote {
                                i += 1
                                break
                            }
                            i += 1
                        }
                        out.emit(.string, start, i)
                    } else if isAsciiAlpha(c) || c == "_" || c == ":" {
                        let start = i
                        while i < n, isIdentPart(scalars[i]) || scalars[i] == "-" || scalars[i] == ":" || scalars[i] == "." { i += 1 }
                        out.emit(.number, start, i)
                    } else {
                        out.emit(.plain, i, i + 1)
                        i += 1
                    }
                }
                if i < n, scalars[i] == ">" {
                    out.emit(.plain, i, i + 1)
                    i += 1
                }
            } else {
                out.emit(.plain, i, i + 1)
                i += 1
            }
        }
        return out.build()
    }

    // MARK: - CSS

    private static func tokenizeCSS(_ scalars: [Unicode.Scalar]) -> [CodeToken] {
        var out = TokenBuilder(scalars: scalars)
        let n = scalars.count
        var i = 0
        while i < n {
            let s = scalars[i]
            if s == "/", i + 1 < n, scalars[i + 1] == "*" {
                let start = i
                i += 2
                while i < n {
                    if scalars[i] == "*", i + 1 < n, scalars[i + 1] == "/" {
                        i += 2
                        break
                    }
                    i += 1
                }
                out.emit(.comment, start, i)
            } else if s == "\"" || s == "'" {
                let quote = s
                let start = i
                i += 1
                while i < n, scalars[i] != "\n" {
                    if scalars[i] == "\\", i + 1 < n {
                        i += 2
                    } else if scalars[i] == quote {
                        i += 1
                        break
                    } else {
                        i += 1
                    }
                }
                out.emit(.string, start, i)
            } else if s == "@", i + 1 < n, isAsciiAlpha(scalars[i + 1]) {
                let start = i
                i += 1
                while i < n, isAsciiAlpha(scalars[i]) || scalars[i] == "-" { i += 1 }
                out.emit(.keyword, start, i)
            } else if (isAsciiDigit(s) || (s == "." && i + 1 < n && isAsciiDigit(scalars[i + 1]))),
                      i == 0 || !isIdentPart(scalars[i - 1]) {
                let start = i
                while i < n, isAsciiDigit(scalars[i]) { i += 1 }
                if i + 1 < n, scalars[i] == ".", isAsciiDigit(scalars[i + 1]) {
                    i += 1
                    while i < n, isAsciiDigit(scalars[i]) { i += 1 }
                }
                if i < n, scalars[i] == "%" {
                    i += 1
                } else {
                    while i < n, isAsciiAlpha(scalars[i]) { i += 1 }
                }
                out.emit(.number, start, i)
            } else {
                out.emit(.plain, i, i + 1)
                i += 1
            }
        }
        return out.build()
    }

    // MARK: - C-family & modern languages

    private struct LangSpec: Sendable {
        let keywords: Set<String>
        let hashComment: Bool
        let slashComment: Bool
        let nestedBlockComment: Bool
        let singleQuoteString: Bool
        let charLiteral: Bool
        let backtickString: Bool
        let rawBacktick: Bool
        let tripleDoubleQuote: Bool
        let tripleSingleQuote: Bool
    }

    private static let knownTypes: Set<String> = [
        "URL", "ID", "UIView", "UUID", "CGFloat", "CGPoint", "CGSize", "CGRect",
        "JSON", "DOM", "HTML", "HTTP", "API", "SQL", "UTF8", "EOF",
    ]

    private static let swiftSpec = LangSpec(
        keywords: [
            "associatedtype", "class", "deinit", "enum", "extension", "fileprivate", "func",
            "import", "init", "inout", "internal", "let", "open", "operator", "private",
            "precedencegroup", "protocol", "public", "rethrows", "static", "struct",
            "subscript", "typealias", "var", "break", "case", "catch", "continue", "default",
            "defer", "do", "else", "fallthrough", "for", "guard", "if", "in", "repeat",
            "return", "switch", "throw", "where", "while", "as", "Any", "false", "is", "nil",
            "self", "Self", "super", "throws", "true", "try", "async", "await", "actor",
            "nonisolated", "isolated", "some", "any", "mutating", "nonmutating", "override",
            "final", "weak", "unowned", "lazy", "required", "convenience", "indirect",
            "package", "sending", "borrowing", "consuming",
        ],
        hashComment: false, slashComment: true, nestedBlockComment: true,
        singleQuoteString: false, charLiteral: false, backtickString: false, rawBacktick: false,
        tripleDoubleQuote: true, tripleSingleQuote: false
    )

    private static let jsSpec = LangSpec(
        keywords: [
            "async", "await", "break", "case", "catch", "class", "const", "continue",
            "debugger", "default", "delete", "do", "else", "enum", "export", "extends",
            "false", "finally", "for", "from", "function", "get", "if", "implements",
            "import", "in", "instanceof", "interface", "let", "new", "null", "of", "package",
            "private", "protected", "public", "readonly", "return", "set", "static", "super",
            "switch", "this", "throw", "true", "try", "type", "typeof", "undefined", "var",
            "void", "while", "with", "yield", "as", "is", "keyof", "namespace", "declare",
            "abstract", "override", "satisfies", "infer", "never", "unknown",
        ],
        hashComment: false, slashComment: true, nestedBlockComment: false,
        singleQuoteString: true, charLiteral: false, backtickString: true, rawBacktick: false,
        tripleDoubleQuote: false, tripleSingleQuote: false
    )

    private static let pythonSpec = LangSpec(
        keywords: [
            "False", "None", "True", "and", "as", "assert", "async", "await", "break",
            "class", "continue", "def", "del", "elif", "else", "except", "finally", "for",
            "from", "global", "if", "import", "in", "is", "lambda", "nonlocal", "not", "or",
            "pass", "raise", "return", "try", "while", "with", "yield", "match", "case", "self",
        ],
        hashComment: true, slashComment: false, nestedBlockComment: false,
        singleQuoteString: true, charLiteral: false, backtickString: false, rawBacktick: false,
        tripleDoubleQuote: true, tripleSingleQuote: true
    )

    private static let rustSpec = LangSpec(
        keywords: [
            "as", "async", "await", "break", "const", "continue", "crate", "dyn", "else",
            "enum", "extern", "false", "fn", "for", "if", "impl", "in", "let", "loop",
            "match", "mod", "move", "mut", "pub", "ref", "return", "self", "Self", "static",
            "struct", "super", "trait", "true", "type", "unsafe", "use", "where", "while",
        ],
        hashComment: false, slashComment: true, nestedBlockComment: true,
        singleQuoteString: false, charLiteral: true, backtickString: false, rawBacktick: false,
        tripleDoubleQuote: false, tripleSingleQuote: false
    )

    private static let goSpec = LangSpec(
        keywords: [
            "break", "case", "chan", "const", "continue", "default", "defer", "else",
            "fallthrough", "for", "func", "go", "goto", "if", "import", "interface", "map",
            "package", "range", "return", "select", "struct", "switch", "type", "var",
            "true", "false", "nil", "iota",
        ],
        hashComment: false, slashComment: true, nestedBlockComment: false,
        singleQuoteString: false, charLiteral: true, backtickString: true, rawBacktick: true,
        tripleDoubleQuote: false, tripleSingleQuote: false
    )

    private static let cppSpec = LangSpec(
        keywords: [
            "auto", "break", "case", "char", "const", "continue", "default", "do", "double",
            "else", "enum", "extern", "float", "for", "goto", "if", "inline", "int", "long",
            "register", "restrict", "return", "short", "signed", "sizeof", "static", "struct",
            "switch", "typedef", "union", "unsigned", "void", "volatile", "while", "bool",
            "true", "false", "NULL", "nullptr", "class", "namespace", "using", "template",
            "typename", "public", "private", "protected", "virtual", "override", "final",
            "new", "delete", "try", "catch", "throw", "this", "constexpr", "noexcept",
            "explicit", "friend", "operator", "mutable", "static_cast", "dynamic_cast",
            "const_cast", "reinterpret_cast",
        ],
        hashComment: false, slashComment: true, nestedBlockComment: false,
        singleQuoteString: false, charLiteral: true, backtickString: false, rawBacktick: false,
        tripleDoubleQuote: false, tripleSingleQuote: false
    )

    private static func isPascalType(_ word: String) -> Bool {
        if knownTypes.contains(word) { return true }
        let scalars = Array(word.unicodeScalars)
        guard let first = scalars.first, isAsciiUpper(first) else { return false }
        return scalars.dropFirst().contains(where: isAsciiLower)
    }

    private static func scanCharLiteral(_ scalars: [Unicode.Scalar], from start: Int) -> Int? {
        let n = scalars.count
        guard start + 2 < n, scalars[start] == "'" else { return nil }
        if scalars[start + 1] == "\\" {
            var j = start + 2
            let limit = min(n, start + 14)
            if j < limit { j += 1 }
            while j < limit, scalars[j] != "\n" {
                if scalars[j] == "'" { return j + 1 }
                j += 1
            }
            return nil
        }
        if scalars[start + 1] != "\n", scalars[start + 1] != "'", scalars[start + 2] == "'" {
            return start + 3
        }
        return nil
    }

    private static func tokenizeCFamily(_ scalars: [Unicode.Scalar], spec: LangSpec) -> [CodeToken] {
        var out = TokenBuilder(scalars: scalars)
        let n = scalars.count
        var i = 0
        while i < n {
            let s = scalars[i]

            // Line comments
            if spec.slashComment, s == "/", i + 1 < n, scalars[i + 1] == "/" {
                let start = i
                while i < n, scalars[i] != "\n" { i += 1 }
                out.emit(.comment, start, i)
                continue
            }
            if spec.hashComment, s == "#" {
                let start = i
                while i < n, scalars[i] != "\n" { i += 1 }
                out.emit(.comment, start, i)
                continue
            }

            // Block comments
            if spec.slashComment, s == "/", i + 1 < n, scalars[i + 1] == "*" {
                let start = i
                i += 2
                var depth = 1
                while i < n, depth > 0 {
                    if spec.nestedBlockComment, scalars[i] == "/", i + 1 < n, scalars[i + 1] == "*" {
                        depth += 1
                        i += 2
                    } else if scalars[i] == "*", i + 1 < n, scalars[i + 1] == "/" {
                        depth -= 1
                        i += 2
                    } else {
                        i += 1
                    }
                }
                out.emit(.comment, start, i)
                continue
            }

            // Triple-quoted strings
            if spec.tripleDoubleQuote, hasPrefix(scalars, at: i, "\"\"\"") {
                let start = i
                i += 3
                while i < n {
                    if scalars[i] == "\\", i + 1 < n {
                        i += 2
                    } else if hasPrefix(scalars, at: i, "\"\"\"") {
                        i += 3
                        break
                    } else {
                        i += 1
                    }
                }
                out.emit(.string, start, i)
                continue
            }
            if spec.tripleSingleQuote, hasPrefix(scalars, at: i, "'''") {
                let start = i
                i += 3
                while i < n {
                    if scalars[i] == "\\", i + 1 < n {
                        i += 2
                    } else if hasPrefix(scalars, at: i, "'''") {
                        i += 3
                        break
                    } else {
                        i += 1
                    }
                }
                out.emit(.string, start, i)
                continue
            }

            // Double-quoted strings
            if s == "\"" {
                let start = i
                i += 1
                while i < n, scalars[i] != "\n" {
                    if scalars[i] == "\\", i + 1 < n {
                        i += 2
                    } else if scalars[i] == "\"" {
                        i += 1
                        break
                    } else {
                        i += 1
                    }
                }
                out.emit(.string, start, i)
                continue
            }

            // Single-quoted strings or char literals
            if s == "'" {
                if spec.singleQuoteString {
                    let start = i
                    i += 1
                    while i < n, scalars[i] != "\n" {
                        if scalars[i] == "\\", i + 1 < n {
                            i += 2
                        } else if scalars[i] == "'" {
                            i += 1
                            break
                        } else {
                            i += 1
                        }
                    }
                    out.emit(.string, start, i)
                    continue
                } else if spec.charLiteral, let end = scanCharLiteral(scalars, from: i) {
                    out.emit(.string, i, end)
                    i = end
                    continue
                }
            }

            // Backtick template/raw strings
            if spec.backtickString, s == "`" {
                let start = i
                i += 1
                while i < n {
                    if !spec.rawBacktick, scalars[i] == "\\", i + 1 < n {
                        i += 2
                    } else if scalars[i] == "`" {
                        i += 1
                        break
                    } else {
                        i += 1
                    }
                }
                out.emit(.string, start, i)
                continue
            }

            // Numbers
            if isAsciiDigit(s) {
                let start = i
                if s == "0", i + 1 < n, scalars[i + 1] == "x" || scalars[i + 1] == "X" {
                    i += 2
                    while i < n, isAsciiHex(scalars[i]) || scalars[i] == "_" { i += 1 }
                } else if s == "0", i + 1 < n, scalars[i + 1] == "b" || scalars[i + 1] == "B" {
                    i += 2
                    while i < n, scalars[i] == "0" || scalars[i] == "1" || scalars[i] == "_" { i += 1 }
                } else if s == "0", i + 1 < n, scalars[i + 1] == "o" || scalars[i + 1] == "O" {
                    i += 2
                    while i < n, (scalars[i].value >= 48 && scalars[i].value <= 55) || scalars[i] == "_" { i += 1 }
                } else {
                    while i < n, isAsciiDigit(scalars[i]) || scalars[i] == "_" { i += 1 }
                    if i + 1 < n, scalars[i] == ".", isAsciiDigit(scalars[i + 1]) {
                        i += 1
                        while i < n, isAsciiDigit(scalars[i]) || scalars[i] == "_" { i += 1 }
                    }
                    if i < n, scalars[i] == "e" || scalars[i] == "E" {
                        var e = i + 1
                        if e < n, scalars[e] == "+" || scalars[e] == "-" { e += 1 }
                        if e < n, isAsciiDigit(scalars[e]) {
                            i = e
                            while i < n, isAsciiDigit(scalars[i]) || scalars[i] == "_" { i += 1 }
                        }
                    }
                }
                out.emit(.number, start, i)
                continue
            }

            // Identifiers: keywords, PascalCase/known types, function calls
            if isIdentStart(s) {
                let start = i
                while i < n, isIdentPart(scalars[i]) { i += 1 }
                let word = sliceString(scalars, start, i)
                let kind: CodeTokenKind
                if spec.keywords.contains(word) {
                    kind = .keyword
                } else if isPascalType(word) {
                    kind = .type
                } else if i < n, scalars[i] == "(" {
                    kind = .function
                } else {
                    kind = .plain
                }
                out.emit(kind, start, i)
                continue
            }

            out.emit(.plain, i, i + 1)
            i += 1
        }
        return out.build()
    }
}
