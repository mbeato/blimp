// How each chat message looks: your prompts as bubbles, Claude's replies as native Markdown (a long
// one folded, with Show more, except the newest), a page Claude showed as a card that opens it (VisualCard), and a
// photo or a video you sent on your side of the chat (SentFile, AttachViews.swift). Tool steps aren't shown; the
// working row says the latest one. In Claude's latest reply, a code block blimpd offers to run has Run under it (ChatExtras.swift).
import BlimpKit
import SwiftUI
import UIKit

/// Bounded FIFO cache for parsed Markdown blocks and syntax-highlighted code spans.
@MainActor
private struct BoundedCache<Key: Hashable, Value> {
    private let limit: Int
    private var storage: [Key: Value]
    private var order: [Key]
    private var head = 0

    init(limit: Int = 256) {
        let cap = max(1, limit)
        self.limit = cap
        self.storage = Dictionary(minimumCapacity: cap)
        self.order = []
        self.order.reserveCapacity(cap)
    }

    mutating func value(for key: Key, compute: @MainActor () -> Value) -> Value {
        if let hit = storage[key] {
            return hit
        }
        let value = compute()
        if storage.count >= limit {
            let evicted = order[head]
            storage.removeValue(forKey: evicted)
            order[head] = key
            head = (head + 1) % limit
        } else {
            order.append(key)
        }
        storage[key] = value
        return value
    }
}

/// Main-actor cache for expensive pure parsing/tokenizing done during SwiftUI message rendering.
@MainActor
private enum MessageRenderCache {
    private static var markdown = BoundedCache<String, [MarkdownBlock]>(limit: 256)
    private static var codeTokens = BoundedCache<String, [CodeToken]>(limit: 256)
    private static var highlightedCode = BoundedCache<String, AttributedString>(limit: 256)

    static func blocks(for text: String) -> [MarkdownBlock] {
        markdown.value(for: text) { MarkdownBlock.parse(text) }
    }

    static func tokens(for code: String, language: String) -> [CodeToken] {
        codeTokens.value(for: "\(language)\0\(code)") {
            CodeHighlight.tokenize(code, language: language)
        }
    }

    static func highlighted(
        code: String,
        language: String,
        dark: Bool,
        render: @MainActor ([CodeToken]) -> AttributedString
    ) -> AttributedString {
        let key = "\(dark ? "D" : "L")\0\(language)\0\(code)"
        return highlightedCode.value(for: key) {
            render(tokens(for: code, language: language))
        }
    }
}

private struct SessionLinksKey: EnvironmentKey {
    static let defaultValue: [String: String] = [:]
}

extension EnvironmentValues {
    /// Running session names mapped to their display titles, for inline session chips in chat text.
    var sessionLinks: [String: String] {
        get { self[SessionLinksKey.self] }
        set { self[SessionLinksKey.self] = newValue }
    }
}

struct MessageRow: View {
    let message: ChatMessage
    /// A long reply folds; the chat's newest reply doesn't.
    var fold = true
    /// For Claude's latest reply in an open chat: Run on its commands.
    var runs: RunContext?

    var body: some View {
        switch message.role {
        case .user:
            if let text = message.text, let peer = PeerMessage.parse(text) {
                PeerNoticeRow(title: "Message from \(peer.from)", body: peer.body)
            } else {
                UserBubble(text: message.text ?? "", at: message.at)
            }
        case .assistant: AssistantText(text: message.text ?? "", at: message.at, fold: fold, runs: runs)
        case .tool: EmptyView()
        case .compacted:
            Text("Session compacted")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity)
                .accessibilityIdentifier("message.compacted")
        case .shell: ShellRun(command: message.input ?? "", output: message.output)
        case .visual: VisualCard(message: message)
        case .file: SentFile(message: message)
        case .notice: NoticeRow(message: message)
        }
    }
}

/// A non-chat line from the server: peer/background-task notice (folded), model/tool switch divider, or error note.
private struct NoticeRow: View {
    let message: ChatMessage

    var body: some View {
        switch message.kind {
        case "peer":
            PeerNoticeRow(title: message.text ?? "Message from another session", body: message.body ?? "")
        case "switch":
            if message.inPlace == true {
                Text(message.text ?? "")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity)
                    .multilineTextAlignment(.center)
                    .accessibilityIdentifier("message.notice.switch.inline")
            } else {
                HStack(spacing: 8) {
                    Rectangle().fill(.quaternary).frame(height: 1)
                    Text(message.text ?? "")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .fixedSize()
                    Rectangle().fill(.quaternary).frame(height: 1)
                }
                .frame(maxWidth: .infinity)
                .accessibilityIdentifier("message.notice.switch")
            }
        default:
            Text(message.text ?? "")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .textSelection(.enabled)
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(.quaternary.opacity(0.5), in: RoundedRectangle(cornerRadius: 8))
                .accessibilityIdentifier("message.notice")
        }
    }
}

/// A message from another session (or a background task update): one folded line showing title, line count,
/// and chevron; tapping expands its Markdown body.
private struct PeerNoticeRow: View {
    let title: String
    private let content: String
    @State private var open = false

    init(title: String, body: String) {
        self.title = title
        self.content = body
    }

    private var lineCount: Int {
        content.split(separator: "\n", omittingEmptySubsequences: true).filter { !$0.allSatisfy(\.isWhitespace) }.count
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                open.toggle()
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "bubble.left.and.bubble.right")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                    Text(title)
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                    if lineCount > 0 {
                        Text(lineCount == 1 ? "1 line" : "\(lineCount) lines")
                            .font(.caption)
                            .foregroundStyle(.tertiary)
                    }
                    Spacer(minLength: 0)
                    Image(systemName: open ? "chevron.down" : "chevron.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.tertiary)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if open && !content.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(Array(MessageRenderCache.blocks(for: content).enumerated()), id: \.offset) { _, block in
                        BlockView(block: block)
                    }
                }
                .font(.callout)
                .textSelection(.enabled)
                .tint(.blue)
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(.quaternary.opacity(0.5), in: RoundedRectangle(cornerRadius: 8))
            }
        }
        .accessibilityIdentifier("message.peer")
    }
}

/// A ! command you ran: the command as a monospace shell bubble, what it printed under it in monospace (more
/// than 12 lines fold, with Show more). No output yet: it's still running.
struct ShellRun: View {
    let command: String
    let output: String?
    @Environment(\.colorScheme) private var colorScheme
    @State private var open = false

    private var isDark: Bool { colorScheme == .dark }
    private var prefixColor: Color {
        isDark ? Color(red: 240.0 / 255.0, green: 164.0 / 255.0, blue: 94.0 / 255.0)
               : Color(red: 180.0 / 255.0, green: 87.0 / 255.0, blue: 12.0 / 255.0)
    }
    private var bubbleFill: Color {
        isDark ? Color(red: 235.0 / 255.0, green: 146.0 / 255.0, blue: 68.0 / 255.0).opacity(0.16)
               : Color(red: 196.0 / 255.0, green: 102.0 / 255.0, blue: 22.0 / 255.0).opacity(0.10)
    }
    private var bubbleBorder: Color {
        isDark ? Color(red: 235.0 / 255.0, green: 146.0 / 255.0, blue: 68.0 / 255.0).opacity(0.45)
               : Color(red: 196.0 / 255.0, green: 102.0 / 255.0, blue: 22.0 / 255.0).opacity(0.38)
    }

    var body: some View {
        VStack(alignment: .trailing, spacing: 6) {
            HStack {
                Spacer(minLength: 48)
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text("!")
                        .font(.system(.callout, design: .monospaced).weight(.bold))
                        .foregroundStyle(prefixColor)
                    Text(command)
                        .font(.system(.callout, design: .monospaced))
                        .foregroundStyle(.primary)
                        .textSelection(.enabled)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 9)
                .background(bubbleFill, in: RoundedRectangle(cornerRadius: 18))
                .overlay {
                    RoundedRectangle(cornerRadius: 18)
                        .strokeBorder(bubbleBorder, lineWidth: 1)
                }
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("message.shell.command")
            }
            if let output, !output.isEmpty {
                let long = output.split(separator: "\n", omittingEmptySubsequences: false).count > 12
                VStack(alignment: .leading, spacing: 6) {
                    Text(output)
                        .font(.system(.footnote, design: .monospaced))
                        .lineLimit(long && !open ? 12 : nil)
                        .textSelection(.enabled)
                        .accessibilityIdentifier("message.shell.output")
                    if long {
                        Button(open ? "Show less" : "Show more") { open.toggle() }
                            .font(.footnote.weight(.semibold))
                            .buttonStyle(.plain)
                            .foregroundStyle(Color.accentColor)
                    }
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(.quaternary, in: RoundedRectangle(cornerRadius: 8))
            }
        }
    }
}

/// A page Claude showed (blimp's show tool): its title and Tap to open (a tap only, not a swipe), which opens it full screen (VisualView). One
/// whose copy is no longer kept (after 30 days) is greyed and opens nothing.
struct VisualCard: View {
    let message: ChatMessage
    @Environment(OpenVisual.self) private var open: OpenVisual?

    var body: some View {
        let gone = message.gone == true
        Button { open?.message = message } label: {
            HStack(spacing: 12) {
                Image(systemName: "chart.bar.xaxis")
                    .font(.title3)
                    .frame(width: 40, height: 40)
                    .background(.quaternary, in: RoundedRectangle(cornerRadius: 8))
                VStack(alignment: .leading, spacing: 2) {
                    Text(message.title ?? "Visual").font(.subheadline.weight(.semibold)).lineLimit(2)
                    Text(gone ? "No longer kept" : "Tap to open").font(.footnote).foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
                if !gone {
                    Image(systemName: "chevron.right").font(.footnote.weight(.semibold)).foregroundStyle(.tertiary)
                }
            }
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(.quaternary.opacity(0.5), in: RoundedRectangle(cornerRadius: 12))
            .contentShape(RoundedRectangle(cornerRadius: 12))
        }
        .buttonStyle(TapOnlyButtonStyle())
        .disabled(gone)
        .opacity(gone ? 0.5 : 1)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("message.visual")
    }
}

/// A button that fires only on a tap: a swipe that starts on it (the drawer's, from anywhere in the chat) doesn't press
/// it, as it can a plain button. Disabled, a tap does nothing.
private struct TapOnlyButtonStyle: PrimitiveButtonStyle {
    func makeBody(configuration: Configuration) -> some View { Tapped(configuration: configuration) }

    private struct Tapped: View {
        let configuration: PrimitiveButtonStyleConfiguration
        @Environment(\.isEnabled) private var enabled

        var body: some View {
            configuration.label.onTapGesture { if enabled { configuration.trigger() } }
        }
    }
}

struct UserBubble: View {
    let text: String
    var at: Double = 0
    @Environment(\.sessionLinks) private var sessionLinks

    var body: some View {
        VStack(alignment: .trailing, spacing: 2) {
            HStack {
                Spacer(minLength: 48)
                (sessionLinks.isEmpty
                    ? Text(text)
                    : Text(Inline.plainWithSessions(text, sessions: sessionLinks, onInvertedBubble: true)))
                    .accessibilityIdentifier("message.user")
                    .textSelection(.enabled)
                    .foregroundStyle(Color(.systemBackground))
                    .tint(Color(.systemBackground))
                    .padding(.horizontal, 14)
                    .padding(.vertical, 9)
                    .background(Color.primary, in: RoundedRectangle(cornerRadius: 18))
            }
            if at > 0 {
                Text(ChatDates.clockTime(at))
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
                    .padding(.trailing, 4)
            }
        }
    }
}

/// A step smaller than your bubbles. A reply taller than about 12 lines folds to that height, with
/// Show more (unless fold is off: the newest reply); read aloud still reads all of it.
struct AssistantText: View {
    let text: String
    var at: Double = 0
    var fold = true
    var runs: RunContext?
    @State private var open = false
    @State private var height: CGFloat = 0
    @ScaledMetric(relativeTo: .callout) private var foldHeight: CGFloat = 250

    var body: some View {
        // a little over the fold, so folding never hides just a line or two
        let long = fold && height > foldHeight * 1.2
        let folded = long && !open
        VStack(alignment: .leading, spacing: 6) {
            VStack(alignment: .leading, spacing: 10) {
                ForEach(Array(MessageRenderCache.blocks(for: text).enumerated()), id: \.offset) { _, block in
                    BlockView(block: block, runs: runs)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height = $0 }
            .frame(maxHeight: folded ? foldHeight : nil, alignment: .top)
            .clipped()
            .mask {
                if folded {
                    LinearGradient(stops: [.init(color: .black, location: 0.7), .init(color: .clear, location: 1)],
                                   startPoint: .top, endPoint: .bottom)
                } else {
                    Color.black
                }
            }
            if long {
                Button(open ? "Show less" : "Show more") { open.toggle() }
                    .font(.footnote.weight(.semibold))
                    .buttonStyle(.plain)
                    .foregroundStyle(Color.accentColor)
            }
            if at > 0 {
                Text(ChatDates.clockTime(at))
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
            }
        }
        .font(.callout)
        .textSelection(.enabled)
        .frame(maxWidth: .infinity, alignment: .leading)
        // Links in a reply stay blue under the app's monochrome tint.
        .tint(.blue)
        .contextMenu {
            Button("Copy", systemImage: "doc.on.doc") {
                UIPasteboard.general.string = Inline.plainText(text)
            }
            Button("Copy as Markdown", systemImage: "chevron.left.forwardslash.chevron.right") {
                UIPasteboard.general.string = text
            }
        }
    }
}

struct BlockView: View {
    let block: MarkdownBlock
    var runs: RunContext?
    @Environment(\.sessionLinks) private var sessionLinks

    var body: some View {
        switch block {
        case .paragraph(let s):
            Text(Inline.text(s, sessions: sessionLinks)).accessibilityIdentifier("message.assistant")
        case .heading(let level, let s):
            Text(Inline.text(s, sessions: sessionLinks)).font(Self.font(level)).bold()
        case .bullets(let items):
            ListView(markers: items.map { _ in "•" }, items: items)
        case .numbered(let start, let items):
            ListView(markers: items.indices.map { "\(start + $0)." }, items: items)
        case .code(let language, let s):
            if let runs, let command = RunnableCommand.offered(language: language, text: s, runnable: runs.offered) {
                VStack(alignment: .leading, spacing: 6) {
                    HighlightedCodeBox(language: language, code: s)
                    RunControls(command: command, chat: runs.chat, onAsk: runs.onAsk)
                        .tint(Color.primary)
                }
            } else {
                HighlightedCodeBox(language: language, code: s)
            }
        case .table(let s):
            CodeBox { Text(s) }
        case .quote(let s):
            Text(Inline.text(s, sessions: sessionLinks))
                .foregroundStyle(.secondary)
                .padding(.leading, 12)
                .overlay(alignment: .leading) {
                    RoundedRectangle(cornerRadius: 1.5).fill(.tertiary).frame(width: 3)
                }
        case .rule:
            Divider()
        }
    }

    private static func font(_ level: Int) -> Font {
        switch level {
        case 1: .title2
        case 2: .title3
        case 3: .headline
        default: .subheadline
        }
    }
}

private struct ListView: View {
    let markers: [String]
    let items: [String]
    @Environment(\.sessionLinks) private var sessionLinks

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(items.indices, id: \.self) { i in
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(markers[i]).foregroundStyle(.secondary).monospacedDigit()
                    Text(Inline.text(items[i], sessions: sessionLinks))
                }
            }
        }
    }
}

/// Syntax-highlighted fenced code block with a language label and one-tap Copy header.
struct HighlightedCodeBox: View {
    let language: String
    let code: String
    @Environment(\.colorScheme) private var scheme
    @State private var copied = false

    var body: some View {
        let label = CodeHighlight.label(for: language)
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 8) {
                if !label.isEmpty {
                    Text(label)
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                Spacer(minLength: 0)
                Button {
                    UIPasteboard.general.string = code
                    copied = true
                } label: {
                    Image(systemName: copied ? "checkmark" : "doc.on.doc")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(copied ? Color.green : Color.secondary)
                        .frame(width: 24, height: 20, alignment: .trailing)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(copied ? "Copied" : "Copy code")
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            Divider().opacity(0.4)
            ScrollView(.horizontal) {
                Text(highlighted)
                    .font(.system(.footnote, design: .monospaced))
                    .textSelection(.enabled)
                    .padding(10)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .scrollsSideways()
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.quaternary, in: RoundedRectangle(cornerRadius: 8))
        .task(id: copied) {
            guard copied else { return }
            try? await Task.sleep(for: .milliseconds(1500))
            if !Task.isCancelled { copied = false }
        }
    }

    private var highlighted: AttributedString {
        let dark = scheme == .dark
        return MessageRenderCache.highlighted(code: code, language: language, dark: dark) { tokens in
            Self.render(tokens: tokens, dark: dark)
        }
    }

    private static func render(tokens: [CodeToken], dark: Bool) -> AttributedString {
        var out = AttributedString()
        for token in tokens {
            var part = AttributedString(token.text)
            switch token.kind {
            case .plain:
                break
            case .keyword:
                part.foregroundColor = dark
                    ? Color(red: 0.780, green: 0.573, blue: 0.918)
                    : Color(red: 0.604, green: 0.247, blue: 0.722)
            case .string:
                part.foregroundColor = dark
                    ? Color(red: 0.549, green: 0.780, blue: 0.478)
                    : Color(red: 0.231, green: 0.541, blue: 0.165)
            case .number:
                part.foregroundColor = dark
                    ? Color(red: 0.898, green: 0.753, blue: 0.482)
                    : Color(red: 0.604, green: 0.416, blue: 0.000)
            case .function:
                part.foregroundColor = dark
                    ? Color(red: 0.435, green: 0.659, blue: 0.910)
                    : Color(red: 0.165, green: 0.388, blue: 0.769)
            case .type:
                part.foregroundColor = dark
                    ? Color(red: 0.373, green: 0.769, blue: 0.769)
                    : Color(red: 0.110, green: 0.522, blue: 0.518)
            case .comment:
                part.foregroundColor = dark
                    ? Color(red: 0.439, green: 0.443, blue: 0.475)
                    : Color(red: 0.557, green: 0.561, blue: 0.588)
            case .diffAdd:
                part.foregroundColor = dark
                    ? Color(red: 0.651, green: 0.867, blue: 0.576)
                    : Color(red: 0.184, green: 0.478, blue: 0.133)
                part.backgroundColor = dark
                    ? Color(red: 0.549, green: 0.780, blue: 0.478, opacity: 0.12)
                    : Color(red: 0.231, green: 0.541, blue: 0.165, opacity: 0.09)
            case .diffDel:
                part.foregroundColor = dark
                    ? Color(red: 1.000, green: 0.541, blue: 0.541)
                    : Color(red: 0.722, green: 0.188, blue: 0.176)
                part.backgroundColor = dark
                    ? Color(red: 0.878, green: 0.424, blue: 0.424, opacity: 0.12)
                    : Color(red: 0.769, green: 0.196, blue: 0.184, opacity: 0.08)
            }
            out.append(part)
        }
        return out
    }
}

/// Monospace text in a rounded box that scrolls sideways, so long lines keep their shape. A swipe in it scrolls it
/// and doesn't pull the drawer.
struct CodeBox<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        ScrollView(.horizontal) {
            VStack(alignment: .leading, spacing: 8) { content }
                .font(.system(.footnote, design: .monospaced))
                .textSelection(.enabled)
                .padding(10)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(.quaternary, in: RoundedRectangle(cornerRadius: 8))
        .scrollsSideways()
    }
}

/// While Claude works, or waits on something only the Mac can answer: Stop presses Esc. Pinned above the box
/// where the phone can type into the session, else at the end of the chat.
struct WorkingRow: View {
    let waiting: Bool
    /// The newest tool step, said after "working…".
    let step: ChatMessage?
    let stopping: Bool
    /// nil where the phone can't type into the session (Open on Mac): no Stop.
    let onStop: (() -> Void)?
    /// With text in the box while Claude works: Esc, then the text as a new message.
    var onStopAndSend: (() -> Void)?

    var body: some View {
        HStack(spacing: 8) {
            if waiting {
                Circle().fill(.orange).frame(width: 8, height: 8)
            } else {
                ProgressView().controlSize(.small)
            }
            Text(waiting ? "waiting…" : "working…").foregroundStyle(.secondary)
            if !waiting, let step {
                Text(Inline.summary(step.summary ?? step.name ?? "Tool"))
                    .foregroundStyle(step.error == true ? Color.red : Color.secondary)
                    .lineLimit(1)
            }
            Spacer(minLength: 0)
            if let onStop {
                Button("Stop", systemImage: "stop.fill", action: onStop)
                    .buttonStyle(.bordered)
                    .buttonBorderShape(.capsule)
                    .controlSize(.small)
                    .tint(.red)
                    .disabled(stopping)
                    .fixedSize()
            }
            if let onStopAndSend {
                Button("Stop and send", systemImage: "arrow.uturn.right", action: onStopAndSend)
                    .buttonStyle(.bordered)
                    .buttonBorderShape(.capsule)
                    .controlSize(.small)
                    .disabled(stopping)
                    .fixedSize()
                    .accessibilityIdentifier("stopAndSend")
            }
        }
        .font(.footnote)
    }
}

/// Inline Markdown (bold, code, links) for one block. Only http and https links stay links.
enum Inline {
    static func text(_ s: String, sessions: [String: String] = [:]) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        var a = (try? AttributedString(markdown: s, options: options)) ?? AttributedString(s)
        var unsafe: [Range<AttributedString.Index>] = []
        for run in a.runs {
            if let link = run.link, !safe(link) { unsafe.append(run.range) }
        }
        for range in unsafe { a[range].link = nil }
        guard !sessions.isEmpty else { return a }
        let names = Array(sessions.keys)
        var out = AttributedString()
        for run in a.runs {
            let slice = a[run.range]
            if run.link != nil {
                out.append(slice)
                continue
            }
            let runText = String(slice.characters)
            if run.inlinePresentationIntent?.contains(.code) == true {
                if let exact = SessionLinks.exact(in: runText, names: names),
                   exact.hadCaret || SessionLinks.hasTrailingStandaloneCaret(in: String(out.characters)) {
                    if !exact.hadCaret {
                        let start = out.characters.index(before: out.endIndex)
                        out.removeSubrange(start..<out.endIndex)
                    }
                    var attrs = run.attributes
                    if var intent = attrs.inlinePresentationIntent {
                        intent.remove(.code)
                        attrs.inlinePresentationIntent = intent.isEmpty ? nil : intent
                    }
                    out.append(sessionChip(name: exact.name, sessions: sessions, attributes: attrs))
                    continue
                }
                out.append(slice)
                continue
            }
            out.append(replacingSessionMatches(
                in: runText,
                names: names,
                sessions: sessions,
                baseAttributes: run.attributes
            ))
        }
        return out
    }

    static func plainWithSessions(
        _ text: String,
        sessions: [String: String],
        onInvertedBubble: Bool = false
    ) -> AttributedString {
        guard !sessions.isEmpty, !text.isEmpty else { return AttributedString(text) }
        return replacingSessionMatches(
            in: text,
            names: Array(sessions.keys),
            sessions: sessions,
            onInvertedBubble: onInvertedBubble
        )
    }

    private static func replacingSessionMatches(
        in text: String,
        names: [String],
        sessions: [String: String],
        baseAttributes: AttributeContainer = AttributeContainer(),
        onInvertedBubble: Bool = false
    ) -> AttributedString {
        let matches = SessionLinks.find(in: text, names: names)
        guard !matches.isEmpty else {
            return AttributedString(text, attributes: baseAttributes)
        }
        var out = AttributedString()
        var cursor = text.startIndex
        for match in matches {
            if cursor < match.range.lowerBound {
                out.append(AttributedString(String(text[cursor..<match.range.lowerBound]), attributes: baseAttributes))
            }
            out.append(sessionChip(
                name: match.name,
                sessions: sessions,
                attributes: baseAttributes,
                onInvertedBubble: onInvertedBubble
            ))
            cursor = match.range.upperBound
        }
        if cursor < text.endIndex {
            out.append(AttributedString(String(text[cursor..<text.endIndex]), attributes: baseAttributes))
        }
        return out
    }

    private static func sessionChip(
        name: String,
        sessions: [String: String],
        attributes: AttributeContainer,
        onInvertedBubble: Bool = false
    ) -> AttributedString {
        let label = sessions[name] ?? name
        var chip = AttributedString(label, attributes: attributes)
        chip.link = SessionLinks.url(for: name)
        if onInvertedBubble {
            chip.foregroundColor = Color(.systemBackground)
            chip.backgroundColor = Color(.systemBackground).opacity(0.18)
            chip.underlineStyle = Text.LineStyle.single
        } else {
            chip.foregroundColor = .accentColor
            chip.backgroundColor = Color.accentColor.opacity(0.12)
        }
        return chip
    }

    /// Plain text extracted from Markdown blocks for clipboard Copy (keeps code blocks verbatim).
    static func plainText(_ markdown: String) -> String {
        MarkdownBlock.parse(markdown).compactMap { block -> String? in
            switch block {
            case .paragraph(let s), .heading(_, let s), .quote(let s):
                return String(text(s).characters)
            case .bullets(let items):
                return items.map { "• " + String(text($0).characters) }.joined(separator: "\n")
            case .numbered(let start, let items):
                return items.enumerated().map { "\(start + $0.offset). " + String(text($0.element).characters) }.joined(separator: "\n")
            case .code(_, let s), .table(let s):
                return s
            case .rule:
                return "---"
            }
        }.joined(separator: "\n\n")
    }

    /// A tool's one-line summary from blimpd ("Ran `ls`"): what's in backticks as code, without the
    /// backticks; nothing else is Markdown (a glob's `**` isn't bold).
    static func summary(_ s: String) -> AttributedString {
        let parts = s.components(separatedBy: "`")
        guard parts.count >= 3, parts.count % 2 == 1 else { return AttributedString(s) }
        var out = AttributedString()
        for (i, p) in parts.enumerated() {
            var a = AttributedString(p)
            if i % 2 == 1 { a.inlinePresentationIntent = .code }
            out += a
        }
        return out
    }

    static func safe(_ url: URL) -> Bool {
        ["http", "https"].contains(url.scheme?.lowercased() ?? "")
    }
}
