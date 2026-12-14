import Foundation
import Testing
@testable import BlimpKit

// MARK: - Models: SessionMarker, SessionKind, Session.marker/markerKey, Conversation

@Test func sessionMarkerAndKindConstantsAndCodable() throws {
    #expect(SessionMarker.colors == ["red", "orange", "yellow", "green", "blue", "purple"])
    #expect(SessionMarker.icons == ["star", "bolt", "bug", "lock", "flask", "palette", "rocket", "pin"])

    let marker = SessionMarker(kind: "icon", value: "rocket")
    let markerData = try JSONEncoder().encode(marker)
    #expect(try JSONDecoder().decode(SessionMarker.self, from: markerData) == marker)

    let kind = SessionKind(id: "claude-glm", label: "Claude Code on GLM", available: false, note: "Add a Z.ai key in Settings")
    let kindData = try JSONEncoder().encode(kind)
    let decodedKind = try JSONDecoder().decode(SessionKind.self, from: kindData)
    #expect(decodedKind == kind)
    #expect(decodedKind.id == "claude-glm")

    let bareKindJSON = #"{"id":"shell","label":"Shell","available":true}"#
    let bareKind = try JSONDecoder().decode(SessionKind.self, from: Data(bareKindJSON.utf8))
    #expect(bareKind == SessionKind(id: "shell", label: "Shell", available: true, note: nil))
    #expect(bareKind.harness == nil)

    let customKindJSON = #"{"id":"my-claude","label":"My Claude","available":true,"harness":"claude"}"#
    let customKind = try JSONDecoder().decode(SessionKind.self, from: Data(customKindJSON.utf8))
    #expect(customKind.harness == "claude")
    #expect(customKind == SessionKind(id: "my-claude", label: "My Claude", available: true, note: nil, harness: "claude"))
}

@Test func sessionDecodesMarkerLenientlyAndComputesMarkerKey() throws {
    let withMarkerJSON = """
    {"name":"atlas-web","created":1792445000,"dir":"/home/u/atlas","kind":"claude",
     "sessionId":"66bbb378-8c7d-45cc-ac77-41d3bfa10bf0","title":"Ship polish","state":"done",
     "marker":{"kind":"color","value":"blue"}}
    """
    let s1 = try JSONDecoder().decode(Session.self, from: Data(withMarkerJSON.utf8))
    #expect(s1.marker == SessionMarker(kind: "color", value: "blue"))
    #expect(s1.markerKey == "66bbb378-8c7d-45cc-ac77-41d3bfa10bf0")

    // Without sessionId -> markerKey falls back to "name:<zmx name>"
    let noIdJSON = #"{"name":"shell-1","created":1,"dir":"/","kind":"shell","title":"zsh","state":"done"}"#
    let s2 = try JSONDecoder().decode(Session.self, from: Data(noIdJSON.utf8))
    #expect(s2.marker == nil)
    #expect(s2.markerKey == "name:shell-1")

    // Malformed marker is nil instead of failing Session decoding
    let badMarkerJSON = #"{"name":"bad-m","created":1,"dir":"/","kind":"claude","title":"t","state":"done","marker":"blue"}"#
    let s3 = try JSONDecoder().decode(Session.self, from: Data(badMarkerJSON.utf8))
    #expect(s3.name == "bad-m")
    #expect(s3.marker == nil)
}

@Test func conversationDecodesWithWithoutAndWithMalformedOptionalFields() throws {
    let richJSON = """
    {"sessionId":"conv-1","title":"Refactor chat","updatedAt":1792445820000,"unread":true,
     "note":{"status":"done","text":"All green","at":1792445820000},
     "harness":"claude","model":"claude-opus-5-5","pill":{"harness":"claude","text":"Claude · Opus"},
     "marker":{"kind":"icon","value":"star"}}
    """
    let rich = try JSONDecoder().decode(Conversation.self, from: Data(richJSON.utf8))
    #expect(rich.sessionId == "conv-1")
    #expect(rich.id == "conv-1")
    #expect(rich.unread == true)
    #expect(rich.note?.status == .done)
    #expect(rich.harness == "claude")
    #expect(rich.model == "claude-opus-5-5")
    #expect(rich.pill == SessionPill(harness: "claude", text: "Claude · Opus"))
    #expect(rich.marker == SessionMarker(kind: "icon", value: "star"))

    let legacyJSON = #"{"sessionId":"conv-2","title":"Older","updatedAt":1000}"#
    let legacy = try JSONDecoder().decode(Conversation.self, from: Data(legacyJSON.utf8))
    #expect(legacy.sessionId == "conv-2")
    #expect(legacy.unread == nil)
    #expect(legacy.note == nil)
    #expect(legacy.harness == nil)
    #expect(legacy.model == nil)
    #expect(legacy.pill == nil)
    #expect(legacy.marker == nil)

    let malformedJSON = #"{"sessionId":"conv-3","title":"Bad opt","updatedAt":2000,"harness":42,"model":false,"pill":"oops","marker":[]}"#
    let lenient = try JSONDecoder().decode(Conversation.self, from: Data(malformedJSON.utf8))
    #expect(lenient.sessionId == "conv-3")
    #expect(lenient.harness == nil)
    #expect(lenient.model == nil)
    #expect(lenient.pill == nil)
    #expect(lenient.marker == nil)

    // Existing memberwise call sites remain intact
    let constructed = Conversation(sessionId: "conv-4", title: "Built", updatedAt: 3000, unread: false)
    #expect(constructed.harness == nil && constructed.marker == nil)

    let channelConvJSON = """
    {"sessionId":"conv-5","title":"Channel thread","updatedAt":5000,"createdAt":1000,
     "channelId":"ch_12345678","pinned":true,"replyCount":12,"openingPrompt":"Fix auth flow"}
    """
    let channelConv = try JSONDecoder().decode(Conversation.self, from: Data(channelConvJSON.utf8))
    #expect(channelConv.channelId == "ch_12345678")
    #expect(channelConv.pinned == true)
    #expect(channelConv.createdAt == 1000)
    #expect(channelConv.replyCount == 12)
    #expect(channelConv.openingPrompt == "Fix auth flow")
}

// MARK: - CodeHighlight

private func assertValidTokens(_ code: String, language: String) -> [CodeToken] {
    let tokens = CodeHighlight.tokenize(code, language: language)
    #expect(tokens.map(\.text).joined() == code)
    // Adjacent tokens must be merged (no two consecutive tokens share a kind).
    for i in 1..<tokens.count {
        #expect(tokens[i - 1].kind != tokens[i].kind)
    }
    return tokens
}

@Test func codeHighlightMapsLabelsForKnownAndUnknownLanguages() {
    #expect(CodeHighlight.label(for: "") == "")
    #expect(CodeHighlight.label(for: "   \n ") == "")
    #expect(CodeHighlight.label(for: "ts") == "TypeScript")
    #expect(CodeHighlight.label(for: "TypeScript title=foo.ts") == "TypeScript")
    #expect(CodeHighlight.label(for: "tsx") == "TSX")
    #expect(CodeHighlight.label(for: "js") == "JavaScript")
    #expect(CodeHighlight.label(for: "javascript") == "JavaScript")
    #expect(CodeHighlight.label(for: "jsx") == "JSX")
    #expect(CodeHighlight.label(for: "bash") == "Shell")
    #expect(CodeHighlight.label(for: "zsh") == "Shell")
    #expect(CodeHighlight.label(for: "console") == "Shell")
    #expect(CodeHighlight.label(for: "py") == "Python")
    #expect(CodeHighlight.label(for: "rs") == "Rust")
    #expect(CodeHighlight.label(for: "swift") == "Swift")
    #expect(CodeHighlight.label(for: "golang") == "Go")
    #expect(CodeHighlight.label(for: "json") == "JSON")
    #expect(CodeHighlight.label(for: "html") == "HTML")
    #expect(CodeHighlight.label(for: "svg") == "XML")
    #expect(CodeHighlight.label(for: "css") == "CSS")
    #expect(CodeHighlight.label(for: "md") == "Markdown")
    #expect(CodeHighlight.label(for: "yml") == "YAML")
    #expect(CodeHighlight.label(for: "sql") == "SQL")
    #expect(CodeHighlight.label(for: "patch") == "Diff")
    #expect(CodeHighlight.label(for: "c") == "C")
    #expect(CodeHighlight.label(for: "cpp") == "C++")
    #expect(CodeHighlight.label(for: "hpp") == "C++")
    #expect(CodeHighlight.label(for: "Zig extra") == "Zig")
}

@Test func codeHighlightTokenizesSwiftTypeScriptPythonShellJSONAndDiff() {
    let swiftCode = """
    // Load URL
    public func load(id: URL) -> Int {
        let count = 42
        return compute("ok", count)
    }
    """
    let swiftTokens = assertValidTokens(swiftCode, language: "swift")
    #expect(swiftTokens.contains(CodeToken(kind: .comment, text: "// Load URL")))
    #expect(swiftTokens.contains(CodeToken(kind: .keyword, text: "func")))
    #expect(swiftTokens.contains(CodeToken(kind: .function, text: "load")))
    #expect(swiftTokens.contains(CodeToken(kind: .type, text: "URL")))
    #expect(swiftTokens.contains(CodeToken(kind: .type, text: "Int")))
    #expect(swiftTokens.contains(CodeToken(kind: .number, text: "42")))
    #expect(swiftTokens.contains(CodeToken(kind: .function, text: "compute")))
    #expect(swiftTokens.contains(CodeToken(kind: .string, text: "\"ok\"")))

    let tsCode = "export const greet = (name: UserProfile) => `hi ${name}`;\n"
    let tsTokens = assertValidTokens(tsCode, language: "ts")
    #expect(tsTokens.contains(CodeToken(kind: .keyword, text: "export")))
    #expect(tsTokens.contains(CodeToken(kind: .keyword, text: "const")))
    #expect(tsTokens.contains(CodeToken(kind: .type, text: "UserProfile")))
    #expect(tsTokens.contains(CodeToken(kind: .string, text: "`hi ${name}`")))

    let pyCode = "# sum\ndef add(a, b):\n    return a + 3.14 # pi\n"
    let pyTokens = assertValidTokens(pyCode, language: "py")
    #expect(pyTokens.contains(CodeToken(kind: .comment, text: "# sum")))
    #expect(pyTokens.contains(CodeToken(kind: .keyword, text: "def")))
    #expect(pyTokens.contains(CodeToken(kind: .function, text: "add")))
    #expect(pyTokens.contains(CodeToken(kind: .number, text: "3.14")))
    #expect(pyTokens.contains(CodeToken(kind: .comment, text: "# pi")))

    let shCode = "# run\nfor f in \"$HOME\"/*.swift; do echo ${f}; done\n"
    let shTokens = assertValidTokens(shCode, language: "bash")
    #expect(shTokens.contains(CodeToken(kind: .comment, text: "# run")))
    #expect(shTokens.contains(CodeToken(kind: .keyword, text: "for")))
    #expect(shTokens.contains(CodeToken(kind: .string, text: "\"$HOME\"")))
    #expect(shTokens.contains(CodeToken(kind: .type, text: "${f}")))
    #expect(shTokens.contains(CodeToken(kind: .keyword, text: "done")))

    let jsonCode = #"{"name": "blimp", "port": 3000, "ok": true, "err": null}"#
    let jsonTokens = assertValidTokens(jsonCode, language: "json")
    #expect(jsonTokens.contains(CodeToken(kind: .number, text: "\"name\"")))
    #expect(jsonTokens.contains(CodeToken(kind: .string, text: "\"blimp\"")))
    #expect(jsonTokens.contains(CodeToken(kind: .number, text: "3000")))
    #expect(jsonTokens.contains(CodeToken(kind: .keyword, text: "true")))
    #expect(jsonTokens.contains(CodeToken(kind: .keyword, text: "null")))

    let diffCode = """
    diff --git a/a.swift b/a.swift
    --- a/a.swift
    +++ b/a.swift
    @@ -1,2 +1,2 @@
    -let old = 1
    +let new = 2
     let same = 3
    """
    let diffTokens = assertValidTokens(diffCode, language: "diff")
    #expect(diffTokens.contains(CodeToken(kind: .comment, text: "diff --git a/a.swift b/a.swift")))
    #expect(diffTokens.contains(CodeToken(kind: .comment, text: "--- a/a.swift")))
    #expect(diffTokens.contains(CodeToken(kind: .comment, text: "+++ b/a.swift")))
    #expect(diffTokens.contains(CodeToken(kind: .keyword, text: "@@ -1,2 +1,2 @@")))
    #expect(diffTokens.contains(CodeToken(kind: .diffDel, text: "-let old = 1")))
    #expect(diffTokens.contains(CodeToken(kind: .diffAdd, text: "+let new = 2")))
}

@Test func codeHighlightHandlesOtherLanguagesUnknownAndOversizedInput() {
    let yamlCode = "# cfg\nname: \"blimp\"\ncount: 7\nenabled: true\n"
    let yamlTokens = assertValidTokens(yamlCode, language: "yaml")
    #expect(yamlTokens.contains(CodeToken(kind: .comment, text: "# cfg")))
    #expect(yamlTokens.contains(CodeToken(kind: .number, text: "name")))
    #expect(yamlTokens.contains(CodeToken(kind: .string, text: "\"blimp\"")))
    #expect(yamlTokens.contains(CodeToken(kind: .number, text: "7")))
    #expect(yamlTokens.contains(CodeToken(kind: .keyword, text: "true")))

    let sqlCode = "SELECT id FROM users WHERE name = 'Max' -- filter"
    let sqlTokens = assertValidTokens(sqlCode, language: "sql")
    #expect(sqlTokens.contains(CodeToken(kind: .keyword, text: "SELECT")))
    #expect(sqlTokens.contains(CodeToken(kind: .string, text: "'Max'")))
    #expect(sqlTokens.contains(CodeToken(kind: .comment, text: "-- filter")))

    let htmlCode = "<!-- hi --><div class=\"card\">ok</div>"
    let htmlTokens = assertValidTokens(htmlCode, language: "html")
    #expect(htmlTokens.contains(CodeToken(kind: .comment, text: "<!-- hi -->")))
    #expect(htmlTokens.contains(CodeToken(kind: .keyword, text: "div")))
    #expect(htmlTokens.contains(CodeToken(kind: .number, text: "class")))
    #expect(htmlTokens.contains(CodeToken(kind: .string, text: "\"card\"")))

    let cssCode = "/* rule */\n@media screen { .a { width: 12px; } }"
    let cssTokens = assertValidTokens(cssCode, language: "css")
    #expect(cssTokens.contains(CodeToken(kind: .comment, text: "/* rule */")))
    #expect(cssTokens.contains(CodeToken(kind: .keyword, text: "@media")))
    #expect(cssTokens.contains(CodeToken(kind: .number, text: "12px")))

    let rustCode = "fn f<'a>(s: &'a str) -> char { 'x' }"
    let rustTokens = assertValidTokens(rustCode, language: "rust")
    #expect(rustTokens.contains(CodeToken(kind: .keyword, text: "fn")))
    #expect(rustTokens.contains(CodeToken(kind: .string, text: "'x'")))

    // Unknown and empty languages fall back to a single plain token
    #expect(CodeHighlight.tokenize("hello world", language: "") == [CodeToken(kind: .plain, text: "hello world")])
    #expect(CodeHighlight.tokenize("hello world", language: "brainfuck") == [CodeToken(kind: .plain, text: "hello world")])
    #expect(CodeHighlight.tokenize("", language: "swift").map(\.text).joined() == "")

    // Oversized input (> 50_000) falls back to a single plain token
    let huge = String(repeating: "let x = 1\n", count: 5_001)
    #expect(CodeHighlight.tokenize(huge, language: "swift") == [CodeToken(kind: .plain, text: huge)])
}

// MARK: - SessionLinks

@Test func sessionLinksFindsWholeWordNamesLongestFirstAndRespectsDotRules() {
    let names = ["api", "atlas-web", "atlas-web-2", "atlas-web", "worker"]
    let text = "Check atlas-web-2 and atlas-web. Ignore atlas-web.ts, .atlas-web, dir/atlas-web, my-atlas-web, and api."
    let matches = SessionLinks.find(in: text, names: names)

    #expect(matches.map(\.name) == ["atlas-web-2", "atlas-web"])
    #expect(matches.map { String(text[$0.range]) } == ["atlas-web-2", "atlas-web"])

    // Adjacent punctuation like parentheses and commas still match
    let parenText = "See (worker), or atlas-web!"
    let parenMatches = SessionLinks.find(in: parenText, names: names)
    #expect(parenMatches.map(\.name) == ["worker", "atlas-web"])
    #expect(parenMatches.map { String(parenText[$0.range]) } == ["worker", "atlas-web"])

    // Short names (< 4 chars) are ignored
    #expect(SessionLinks.find(in: "api foo bar", names: ["api", "foo", "bar"]).isEmpty)
}

@Test func sessionLinksConsumesOptionalLeadingCaretWhileRespectingBoundaries() {
    let text = "see ^blimp-1 and blimp-2"
    let matches = SessionLinks.find(in: text, names: ["blimp-1", "blimp-2"])
    #expect(matches.map(\.name) == ["blimp-1", "blimp-2"])
    #expect(matches.map { String(text[$0.range]) } == ["^blimp-1", "blimp-2"])

    let longestText = "^atlas-web and ^atlas"
    let longestMatches = SessionLinks.find(in: longestText, names: ["atlas", "atlas-web"])
    #expect(longestMatches.map(\.name) == ["atlas-web", "atlas"])
    #expect(longestMatches.map { String(longestText[$0.range]) } == ["^atlas-web", "^atlas"])

    let punctText = "(^blimp-1), then ^blimp-1."
    let punctMatches = SessionLinks.find(in: punctText, names: ["blimp-1"])
    #expect(punctMatches.map(\.name) == ["blimp-1", "blimp-1"])
    #expect(punctMatches.map { String(punctText[$0.range]) } == ["^blimp-1", "^blimp-1"])

    let invalid = "foo^blimp-1 .^blimp-1 ^blimp-1.ts ^blimp-1-extra"
    #expect(SessionLinks.find(in: invalid, names: ["blimp-1"]).isEmpty)
}

@Test func sessionLinksUrlAndSessionNameRoundTrip() throws {
    let cases = [
        "atlas-web",
        "blimp-120301",
        "feat/my session #1?a=b&c=100%",
        "//double-slash",
        "café-🚀",
    ]
    for name in cases {
        let url = try #require(SessionLinks.url(for: name))
        #expect(url.scheme == "blimp-session")
        #expect(SessionLinks.sessionName(from: url) == name)
    }

    #expect(SessionLinks.url(for: "") == nil)
    #expect(SessionLinks.sessionName(from: try #require(URL(string: "https://example.com/atlas-web"))) == nil)
    #expect(SessionLinks.sessionName(from: try #require(URL(string: "blimp-session:"))) == nil)
}

@Test func sessionLinksExactMatchesWholeTokenAndRejectsCommandsOrMultiMatches() {
    let uuid = "66bbb378-8c7d-45cc-ac77-41d3bfa10bf0"
    let names = ["api", "blimp", "blimp-1", "blimp-2", uuid]

    #expect(SessionLinks.exact(in: "^blimp-1", names: names) == ExactSessionMatch(name: "blimp-1", hadCaret: true))
    #expect(SessionLinks.exact(in: "blimp-1", names: names) == ExactSessionMatch(name: "blimp-1", hadCaret: false))
    #expect(SessionLinks.exact(in: "  ^blimp-1 \n", names: names) == ExactSessionMatch(name: "blimp-1", hadCaret: true))
    #expect(SessionLinks.exact(in: "\tblimp-1  ", names: names) == ExactSessionMatch(name: "blimp-1", hadCaret: false))
    #expect(SessionLinks.exact(in: uuid, names: names) == ExactSessionMatch(name: uuid, hadCaret: false))
    #expect(SessionLinks.exact(in: "^\(uuid)", names: names) == ExactSessionMatch(name: uuid, hadCaret: true))

    #expect(SessionLinks.exact(in: "", names: names) == nil)
    #expect(SessionLinks.exact(in: "   \n\t ", names: names) == nil)
    #expect(SessionLinks.exact(in: "^api", names: names) == nil)
    #expect(SessionLinks.exact(in: "zmx attach blimp-1", names: names) == nil)
    #expect(SessionLinks.exact(in: "^blimp-1 --status", names: names) == nil)
    #expect(SessionLinks.exact(in: "blimp-1.", names: names) == nil)
    #expect(SessionLinks.exact(in: "^^blimp-1", names: names) == nil)
    #expect(SessionLinks.exact(in: "blimp-1 blimp-2", names: names) == nil)
    #expect(SessionLinks.exact(in: "^blimp-1 and ^blimp-2", names: names) == nil)
    #expect(SessionLinks.exact(in: "unknown-session", names: names) == nil)
}

@Test func sessionLinksHasTrailingStandaloneCaretChecksBoundary() {
    #expect(!SessionLinks.hasTrailingStandaloneCaret(in: ""))
    #expect(!SessionLinks.hasTrailingStandaloneCaret(in: "see blimp"))
    #expect(!SessionLinks.hasTrailingStandaloneCaret(in: "see ^ "))
    #expect(SessionLinks.hasTrailingStandaloneCaret(in: "^"))
    #expect(SessionLinks.hasTrailingStandaloneCaret(in: "see ^"))
    #expect(SessionLinks.hasTrailingStandaloneCaret(in: "see (^"))
    #expect(SessionLinks.hasTrailingStandaloneCaret(in: "line\n^"))
    #expect(!SessionLinks.hasTrailingStandaloneCaret(in: "foo^"))
    #expect(!SessionLinks.hasTrailingStandaloneCaret(in: "1^"))
    #expect(!SessionLinks.hasTrailingStandaloneCaret(in: "a-^"))
    #expect(!SessionLinks.hasTrailingStandaloneCaret(in: "a_^"))
    #expect(!SessionLinks.hasTrailingStandaloneCaret(in: "a/^"))
    #expect(!SessionLinks.hasTrailingStandaloneCaret(in: "a.^"))
}

// MARK: - ChatDates

private func makeUTCCalendar() -> Calendar {
    var cal = Calendar(identifier: .gregorian)
    cal.timeZone = TimeZone(secondsFromGMT: 0) ?? .current
    return cal
}

private func utcMs(_ cal: Calendar, year: Int, month: Int, day: Int, hour: Int = 12, minute: Int = 0) -> Double {
    let comps = DateComponents(calendar: cal, timeZone: cal.timeZone, year: year, month: month, day: day, hour: hour, minute: minute)
    return (cal.date(from: comps)?.timeIntervalSince1970 ?? 0) * 1000
}

@Test func chatDatesFormatsSameDayDayLabelAndClockTime() {
    let cal = makeUTCCalendar()
    let enUS = Locale(identifier: "en_US")
    let utc = cal.timeZone

    let todayMorning = utcMs(cal, year: 2026, month: 10, day: 15, hour: 8, minute: 0)
    let todayAfternoon = utcMs(cal, year: 2026, month: 10, day: 15, hour: 14, minute: 35)
    let yesterday = utcMs(cal, year: 2026, month: 10, day: 14, hour: 23, minute: 50)
    let sameYearEarlier = utcMs(cal, year: 2026, month: 5, day: 3, hour: 9, minute: 0)
    let prevYear = utcMs(cal, year: 2025, month: 12, day: 20, hour: 18, minute: 15)

    #expect(ChatDates.sameDay(todayMorning, todayAfternoon, calendar: cal))
    #expect(!ChatDates.sameDay(todayMorning, yesterday, calendar: cal))

    #expect(ChatDates.dayLabel(todayMorning, now: todayAfternoon, calendar: cal, locale: enUS) == "Today")
    #expect(ChatDates.dayLabel(yesterday, now: todayAfternoon, calendar: cal, locale: enUS) == "Yesterday")
    #expect(ChatDates.dayLabel(sameYearEarlier, now: todayAfternoon, calendar: cal, locale: enUS) == "May 3")
    #expect(ChatDates.dayLabel(prevYear, now: todayAfternoon, calendar: cal, locale: enUS) == "Dec 20, 2025")

    let clock = ChatDates.clockTime(todayAfternoon, locale: enUS, timeZone: utc)
        .replacingOccurrences(of: "\u{202F}", with: " ")
        .replacingOccurrences(of: "\u{00A0}", with: " ")
    #expect(clock == "2:35 PM")
}

// MARK: - ChatMentions

@Test func chatMentionsMatchesValidTriggersAndIgnoresEmails() throws {
    let bare = "@"
    let bareMatch = try #require(ChatMentions.match(in: bare, at: bare.endIndex))
    #expect(bareMatch.query == "")
    #expect(String(bare[bareMatch.range]) == "@")

    let mid = "Open @chat and check"
    let afterChat = mid.index(mid.startIndex, offsetBy: 10)
    let midMatch = try #require(ChatMentions.match(in: mid, at: afterChat))
    #expect(midMatch.query == "chat")
    #expect(String(mid[midMatch.range]) == "@chat")
    #expect(ChatMentions.match(in: mid, at: mid.endIndex) == nil)

    let afterNewline = "first line\n@src/app"
    let nlMatch = try #require(ChatMentions.match(in: afterNewline, at: afterNewline.endIndex))
    #expect(nlMatch.query == "src/app")

    let email = "ping user@example.com"
    #expect(ChatMentions.match(in: email, at: email.endIndex) == nil)
    #expect(ChatMentions.match(in: "", at: "".startIndex) == nil)
}

@Test func chatMentionsInsertReplacesMatchWithoutDoubleSpace() throws {
    let atEnd = "Check @ch"
    let m1 = try #require(ChatMentions.match(in: atEnd, at: atEnd.endIndex))
    let r1 = ChatMentions.insert(in: atEnd, match: m1, value: "src/chat.ts")
    #expect(r1.text == "Check src/chat.ts ")
    #expect(r1.cursor == r1.text.endIndex)

    let beforeSpace = "Check @ch please"
    let endOfToken = beforeSpace.index(beforeSpace.startIndex, offsetBy: 9)
    let m2 = try #require(ChatMentions.match(in: beforeSpace, at: endOfToken))
    let r2 = ChatMentions.insert(in: beforeSpace, match: m2, value: "src/chat.ts")
    #expect(r2.text == "Check src/chat.ts please")
    #expect(String(r2.text[r2.cursor...]) == "please")
}

@Test func chatMentionsFuzzyScoreAndFilterFiles() throws {
    #expect(ChatMentions.fuzzyScore("", target: "src/app.swift") == 0)
    #expect(ChatMentions.fuzzyScore("zzz", target: "src/app.swift") == nil)

    let boundary = try #require(ChatMentions.fuzzyScore("chat", target: "src/ChatView.swift"))
    let midWord = try #require(ChatMentions.fuzzyScore("chat", target: "src/mychat.swift"))
    let scattered = try #require(ChatMentions.fuzzyScore("chat", target: "src/c_h_a_t.swift"))
    #expect(boundary > midWord)
    #expect(midWord > scattered)

    let shorter = try #require(ChatMentions.fuzzyScore("app", target: "app.ts"))
    let longer = try #require(ChatMentions.fuzzyScore("app", target: "packages/web/src/app.ts"))
    #expect(shorter > longer)

    let files = [
        "README.md",
        "src/mychat.swift",
        "src/c_h_a_t.swift",
        "src/ChatView.swift",
        "src/ChatPolish.swift",
        "src/index.ts",
    ]
    #expect(ChatMentions.filterFiles(files, query: "", limit: 3) == ["README.md", "src/mychat.swift", "src/c_h_a_t.swift"])
    let filtered = ChatMentions.filterFiles(files, query: "chat", limit: 3)
    #expect(filtered.count == 3)
    #expect(filtered[0] == "src/ChatView.swift")
    #expect(filtered[1] == "src/ChatPolish.swift")
    #expect(filtered[2] == "src/mychat.swift")
}

// MARK: - SlashCommand / SessionCommands & ChatCommands

@Test func slashCommandAndSessionCommandsDecodeWithAndWithoutSource() throws {
    let json = """
    {
      "slash": true,
      "bang": true,
      "commands": [
        {"name": "compact", "description": "Summarize conversation", "group": "command"},
        {"name": "deploy-check", "description": "Check deploy config", "group": "skill", "source": "project"},
        {"name": "gsd-debug", "description": "Debug systematically", "group": "skill", "source": "user"}
      ]
    }
    """
    let decoded = try JSONDecoder().decode(SessionCommands.self, from: Data(json.utf8))
    #expect(decoded.slash == true)
    #expect(decoded.bang == true)
    #expect(decoded.commands.count == 3)

    let cmd = decoded.commands[0]
    #expect(cmd == SlashCommand(name: "compact", description: "Summarize conversation", group: "command"))
    #expect(cmd.id == "command:compact")
    #expect(!cmd.isSkill)
    #expect(!cmd.isProject)
    #expect(cmd.source == nil)

    let projSkill = decoded.commands[1]
    #expect(projSkill == SlashCommand(name: "deploy-check", description: "Check deploy config", group: "skill", source: "project"))
    #expect(projSkill.id == "skill:deploy-check")
    #expect(projSkill.isSkill)
    #expect(projSkill.isProject)

    let userSkill = decoded.commands[2]
    #expect(userSkill.isSkill)
    #expect(!userSkill.isProject)
    #expect(userSkill.source == "user")

    let roundTripped = try JSONDecoder().decode(SessionCommands.self, from: JSONEncoder().encode(decoded))
    #expect(roundTripped == decoded)

    #expect(SessionCommands.none == SessionCommands(slash: false, bang: false, commands: []))
}

@Test func chatCommandsMatchDetectsLeadingTokenAndIgnoresInvalidPositions() throws {
    let bare = "/"
    let bareMatch = try #require(ChatCommands.match(in: bare, at: bare.endIndex))
    #expect(bareMatch.query == "")
    #expect(String(bare[bareMatch.range]) == "/")

    let typing = "/com"
    let typingMatch = try #require(ChatCommands.match(in: typing, at: typing.endIndex))
    #expect(typingMatch.query == "com")
    #expect(String(typing[typingMatch.range]) == "/com")

    let withArgs = "/com foo"
    let tokenEnd = withArgs.index(withArgs.startIndex, offsetBy: 4)
    let midToken = withArgs.index(withArgs.startIndex, offsetBy: 2)
    let afterSpace = withArgs.index(withArgs.startIndex, offsetBy: 5)

    let endMatch = try #require(ChatCommands.match(in: withArgs, at: tokenEnd))
    #expect(endMatch.query == "com")
    #expect(String(withArgs[endMatch.range]) == "/com")

    let midMatch = try #require(ChatCommands.match(in: withArgs, at: midToken))
    #expect(midMatch.query == "com")
    #expect(String(withArgs[midMatch.range]) == "/com")

    #expect(ChatCommands.match(in: withArgs, at: afterSpace) == nil)
    #expect(ChatCommands.match(in: withArgs, at: withArgs.endIndex) == nil)

    let withNewline = "/com\nfoo"
    let nlEnd = withNewline.index(withNewline.startIndex, offsetBy: 4)
    let afterNl = withNewline.index(withNewline.startIndex, offsetBy: 5)
    #expect(ChatCommands.match(in: withNewline, at: nlEnd)?.query == "com")
    #expect(ChatCommands.match(in: withNewline, at: afterNl) == nil)

    #expect(ChatCommands.match(in: "", at: "".startIndex) == nil)
    #expect(ChatCommands.match(in: "/", at: "/".startIndex) == nil)
    #expect(ChatCommands.match(in: "/com", at: "/com".startIndex) == nil)
    #expect(ChatCommands.match(in: "/com ", at: "/com ".endIndex) == nil)
    #expect(ChatCommands.match(in: " /com", at: " /com".endIndex) == nil)
    #expect(ChatCommands.match(in: "hello /com", at: "hello /com".endIndex) == nil)
}

@Test func chatCommandsInsertAddsOrReusesTrailingSpaceAndPlacesCursor() throws {
    let bare = "/"
    let m1 = try #require(ChatCommands.match(in: bare, at: bare.endIndex))
    let r1 = ChatCommands.insert(in: bare, match: m1, name: "compact")
    #expect(r1.text == "/compact ")
    #expect(r1.cursor == r1.text.endIndex)

    let partial = "/co"
    let m2 = try #require(ChatCommands.match(in: partial, at: partial.endIndex))
    let r2 = ChatCommands.insert(in: partial, match: m2, name: "compact")
    #expect(r2.text == "/compact ")
    #expect(r2.cursor == r2.text.endIndex)

    let withArgs = "/com foo"
    let midToken = withArgs.index(withArgs.startIndex, offsetBy: 2)
    let m3 = try #require(ChatCommands.match(in: withArgs, at: midToken))
    let r3 = ChatCommands.insert(in: withArgs, match: m3, name: "compact")
    #expect(r3.text == "/compact foo")
    #expect(String(r3.text[r3.cursor...]) == "foo")

    let withNewline = "/com\nfoo"
    let nlEnd = withNewline.index(withNewline.startIndex, offsetBy: 4)
    let m4 = try #require(ChatCommands.match(in: withNewline, at: nlEnd))
    let r4 = ChatCommands.insert(in: withNewline, match: m4, name: "compact")
    #expect(r4.text == "/compact \nfoo")
    #expect(String(r4.text[r4.cursor...]) == "\nfoo")
}

@Test func chatCommandsActiveCommandExtractsLowercasedLeadingName() {
    #expect(ChatCommands.activeCommand(in: "/compact focus") == "compact")
    #expect(ChatCommands.activeCommand(in: "/plan") == "plan")
    #expect(ChatCommands.activeCommand(in: "/COMPACT ") == "compact")
    #expect(ChatCommands.activeCommand(in: "/gsd-debug\nmore") == "gsd-debug")

    #expect(ChatCommands.activeCommand(in: "") == nil)
    #expect(ChatCommands.activeCommand(in: "/") == nil)
    #expect(ChatCommands.activeCommand(in: "/ foo") == nil)
    #expect(ChatCommands.activeCommand(in: " /plan") == nil)
    #expect(ChatCommands.activeCommand(in: "hello /plan") == nil)
}

@Test func chatCommandsFilterRanksTiersGroupsCommandsFirstAndPreservesSkillSlots() {
    let catalog: [SlashCommand] = [
        SlashCommand(name: "deploy-check", description: "Check compact deployment config", group: "skill", source: "project"),
        SlashCommand(name: "recommit", description: "Amend previous commit", group: "command"),
        SlashCommand(name: "compact", description: "Compact conversation history", group: "command"),
        SlashCommand(name: "plan", description: "Enter planning mode", group: "command"),
        SlashCommand(name: "gsd-debug", description: "Systematic debugging workflow", group: "skill", source: "user"),
        SlashCommand(name: "comp", description: "Short exact match", group: "command"),
    ]

    // Empty query groups commands before skills while preserving relative order.
    let all = ChatCommands.filter(catalog, query: "")
    #expect(all.map(\.group) == ["command", "command", "command", "command", "skill", "skill"])
    #expect(all.map(\.name) == ["recommit", "compact", "plan", "comp", "deploy-check", "gsd-debug"])

    // Exact > prefix > fuzzy name > description; commands remain grouped before skills.
    let qComp = ChatCommands.filter(catalog, query: "comp")
    #expect(qComp.map(\.name) == ["comp", "compact", "deploy-check"])

    let qCom = ChatCommands.filter(catalog, query: "com")
    #expect(qCom.map(\.name) == ["comp", "compact", "recommit", "deploy-check"])
    #expect(ChatCommands.filter(catalog, query: "com", limit: 3).map(\.name) == ["comp", "compact", "recommit"])

    // Description-only matches work across both commands and skills.
    #expect(ChatCommands.filter(catalog, query: "history").map(\.name) == ["compact"])
    #expect(ChatCommands.filter(catalog, query: "debugging").map(\.name) == ["gsd-debug"])

    // No matches and zero limit return empty.
    #expect(ChatCommands.filter(catalog, query: "zzzzzz").isEmpty)
    #expect(ChatCommands.filter(catalog, query: "", limit: 0).isEmpty)

    // Empty query preserves skill slots when built-in commands exceed limit.
    var many: [SlashCommand] = (0..<14).map { i in
        SlashCommand(name: "cmd-\(i)", description: "Built-in command \(i)", group: "command")
    }
    many.append(SlashCommand(name: "project-skill", description: "Project-specific skill", group: "skill", source: "project"))

    let limited = ChatCommands.filter(many, query: "", limit: 12)
    #expect(limited.count == 12)
    #expect(limited.last?.name == "project-skill")
    #expect(limited.filter { !$0.isSkill }.count == 11)
    #expect(limited.filter(\.isSkill).count == 1)

    // With many skills as well, reserves at least 4 (or limit/3) slots for skills.
    let manyBoth = many + (0..<6).map { i in
        SlashCommand(name: "skill-\(i)", description: "Extra skill \(i)", group: "skill", source: "user")
    }
    let balanced = ChatCommands.filter(manyBoth, query: "", limit: 12)
    #expect(balanced.count == 12)
    #expect(balanced.filter { !$0.isSkill }.count == 8)
    #expect(balanced.filter(\.isSkill).count == 4)
}

@Test func chatCommandsShellPrefixAndPayloadHelpers() {
    #expect(ChatCommands.stripShellPrefix("") == nil)
    #expect(ChatCommands.stripShellPrefix("ls") == nil)
    #expect(ChatCommands.stripShellPrefix(" !ls") == nil)
    #expect(ChatCommands.stripShellPrefix("!") == "")
    #expect(ChatCommands.stripShellPrefix("!   ") == "")
    #expect(ChatCommands.stripShellPrefix("! ls -la") == "ls -la")
    #expect(ChatCommands.stripShellPrefix("!\t\techo hi") == "echo hi")
    #expect(ChatCommands.stripShellPrefix("!echo hi") == "echo hi")
    #expect(ChatCommands.stripShellPrefix("!\necho hi") == "\necho hi")

    #expect(ChatCommands.shellPayload(for: "") == nil)
    #expect(ChatCommands.shellPayload(for: "   \n\t ") == nil)
    #expect(ChatCommands.shellPayload(for: "ls -la") == "!ls -la")
    #expect(ChatCommands.shellPayload(for: "  git status\n") == "!git status")
}
