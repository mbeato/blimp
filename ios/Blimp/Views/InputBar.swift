// The box you type into, the full width of the bar, with round buttons inside its end: the mic, always (so
// you can talk more onto what's typed), and Send once there's text (a spinner while sending). Return adds a
// line. The mic: hold to talk and let go, or tap to start and tap again to stop. Either way the words stay
// in the box to read, edit or add to, then Send; letting go never sends a message (held while Claude asks
// something, the chat may take the words as the answer). Above the box, while it's empty and nothing is
// asked: one-tap replies. A tap sends after a short Undo; a long press puts the words in the box instead.
// Stop is on the chat's working row, not here. What's typed is kept per chat (keepsDraft).
// In a chat, + at the box's start adds photos and videos to the next message (Attachments): from the photo
// library or the camera. What's picked sits in a row above the box (AttachRow), and Send shows for files alone.
import BlimpKit
import PhotosUI
import SwiftUI

/// How a press on the mic ended.
enum MicRelease {
    /// Let go after holding: an answer to what Claude asked, if it asked; else only words in the box.
    case held
    /// Tapped off, or cut short (an alert, the app leaving): only words in the box.
    case keep
}

struct InputBar: View {
    @Binding var text: String
    let sending: Bool
    /// The mic is on: from the press until the words are in the box.
    let listening: Bool
    let onSend: () -> Void
    /// nil: no mic; Send shows from the start, off while the box is empty.
    let onMicDown: (() -> Void)?
    let onMicUp: ((MicRelease) -> Void)?
    var placeholder = "Message"
    /// One-tap replies above the box (ReplyChips.row); none hides the row.
    var chips: [String] = []
    /// Sends a chip's words, once its Undo time has passed.
    var onChip: ((String) -> Void)? = nil
    /// Set: the box takes the keyboard (now, or as it appears) and sets it back (the drawer's New session).
    var takeFocus: Binding<Bool>? = nil
    /// Set: + adds photos and videos to the next message, shown above the box. nil: no +.
    var attachments: Attachments? = nil
    /// Set: Send stays visible and enabled even when the box is empty (starting non-Claude kinds).
    var allowEmptySend = false
    /// Set: enables "@" mention suggestions for files in this folder and running sessions.
    var mentionDir: String? = nil
    var mentionSessions: [Session] = []
    var currentSession: String? = nil
    var fetchFiles: (@MainActor (String) async -> [String])? = nil
    /// Set: disables typing, mic, attachments, and send (e.g. while switching models/harnesses).
    var disabled = false

    @State private var pressedAt: Date?
    /// A tap started it: it listens until the next tap.
    @State private var latched = false
    // Resets by itself when the system cancels the press (an alert, a call), where onEnded never comes.
    @GestureState private var pressing = false
    /// A chip tapped and waiting out its Undo.
    @State private var pendingChip: String?
    /// This box asked Listener to load an analyzer ahead of a press.
    @State private var warmed = false
    /// Where the caret is: at the end when the words arrive from outside (a chip's long press, a kept draft),
    /// so a tap on the box carries on after them instead of typing in front.
    @State private var selection: TextSelection?
    @FocusState private var focused: Bool
    /// The photo library's picker is up, and what it handed back; the camera is up.
    @State private var picking = false
    @State private var picked: [PhotosPickerItem] = []
    @State private var camera = false
    /// Cached project files for "@" mentions, loaded lazily once per folder.
    @State private var cachedDir: String?
    @State private var cachedFiles: [String] = []
    /// Character offset of a "@" mention the user dismissed so it stays hidden while editing that token.
    @State private var dismissedOffset: Int?

    private static let tapTime: TimeInterval = 0.3
    private static let undoTime: Duration = .seconds(2)

    private var hasText: Bool { !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var hasFiles: Bool { attachments?.isEmpty == false }
    private var canSend: Bool { hasText || hasFiles || allowEmptySend }
    /// Send shows once there's text or a file (or empty send is allowed), not while listening (the words heard
    /// are still coming), or always for a box with no mic.
    private var showsSend: Bool { onMicDown == nil || (canSend && !listening) }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !chips.isEmpty, !listening, !sending, !disabled { chipRow }
            if let attachments, !attachments.isEmpty { AttachRow(attachments: attachments) }
            if !disabled, let match = activeMention {
                let items = mentionItems(for: match)
                if !items.isEmpty {
                    mentionStrip(match: match, items: items)
                }
            }
            box
        }
        .disabled(disabled)
        .opacity(disabled ? 0.55 : 1)
        // A tapped chip is sent only from the row it was tapped on: text in the box, a prompt or a new reply
        // changes the chips, and the mic or a send hides them; each cancels it, so it isn't sent when the row comes back.
        .onChange(of: chips) { pendingChip = nil }
        .onChange(of: listening || sending) { _, busy in if busy { pendingChip = nil } }
        .onChange(of: disabled) { _, isDisabled in
            if isDisabled {
                focused = false
                pendingChip = nil
            }
        }
        .onChange(of: text) { _, _ in
            guard let dismissedOffset else { return }
            if let m = ChatMentions.match(in: text, at: cursorIndex) {
                let offset = text.distance(from: text.startIndex, to: m.range.lowerBound)
                if offset != dismissedOffset { self.dismissedOffset = nil }
            } else {
                self.dismissedOffset = nil
            }
        }
        .task(id: activeMention != nil ? mentionDir : nil) {
            guard let dir = mentionDir, activeMention != nil, cachedDir != dir, let fetchFiles else { return }
            let loaded = await fetchFiles(dir)
            guard !Task.isCancelled else { return }
            cachedDir = dir
            cachedFiles = loaded
        }
        .onAppear {
            guard onMicDown != nil, !warmed else { return }
            warmed = true
            Listener.warm()
        }
        .onDisappear {
            guard warmed else { return }
            warmed = false
            Listener.cool()
        }
    }

    private var box: some View {
        HStack(alignment: .bottom, spacing: 4) {
            if let attachments { attach(attachments) }
            TextField(placeholder, text: $text, selection: $selection, axis: .vertical)
                .focused($focused)
                .onChange(of: text, initial: true) { _, now in
                    if !focused { selection = TextSelection(insertionPoint: now.endIndex) }
                }
                .onChange(of: takeFocus?.wrappedValue == true, initial: true) { _, take in
                    guard take, let takeFocus else { return }
                    focused = true
                    takeFocus.wrappedValue = false
                }
                .lineLimit(1...6)
                .padding(.leading, attachments == nil ? 14 : 2)
                .padding(.vertical, 9)
                .accessibilityIdentifier("messageField")
            // The mic keeps its place while it listens, so the press never ends under the finger.
            HStack(spacing: 2) {
                if onMicDown != nil { mic }
                if sending {
                    ProgressView().frame(width: 32, height: 32)
                } else if showsSend {
                    send.disabled(!canSend)
                }
            }
            .padding(.trailing, 4)
            .padding(.bottom, 4)
        }
        .background(.quaternary, in: RoundedRectangle(cornerRadius: 20))
        // Hold on the words and drag to move the caret: that drag is the box's, and doesn't pull the drawer.
        .scrollsSideways()
        .overlay(alignment: .topTrailing) {
            if let hint {
                Text(hint)
                    .font(.footnote.weight(.semibold))
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                    .background(.regularMaterial, in: Capsule())
                    .offset(y: -40)
                    .allowsHitTesting(false)
            }
        }
        .onChange(of: listening) { _, on in
            if !on { latched = false }
        }
        .onChange(of: pressing) { _, now in
            // A press that ended without onEnded was cancelled: keep what was heard.
            guard !now, pressedAt != nil else { return }
            pressedAt = nil
            if !latched { onMicUp?(.keep) }
        }
    }

    /// + at the box's start: the photo library (photos and videos, several at once; the system's picker, which
    /// needs no permission) or the camera. Off once the message has its 10 files.
    @ViewBuilder private func attach(_ attachments: Attachments) -> some View {
        let plus = Image(systemName: "plus")
            .font(.body.weight(.medium))
            .frame(width: 32, height: 32)
            .contentShape(Circle())
        Group {
            if Attachments.demo {
                // The UI tests: the picker can't be driven, so + adds a picture made here.
                Button { attachments.add(.photo(Attachments.demoPhoto())) } label: { plus }
            } else {
                Menu {
                    Button("Photo Library", systemImage: "photo.on.rectangle") { picking = true }
                    if UIImagePickerController.isSourceTypeAvailable(.camera) {
                        Button("Camera", systemImage: "camera") { camera = true }
                    }
                } label: { plus }
            }
        }
        .buttonStyle(.plain)
        .foregroundStyle(Color.primary)
        .disabled(attachments.room == 0)
        .padding(.leading, 4)
        .padding(.bottom, 4)
        .accessibilityLabel("Add photos or videos")
        .accessibilityIdentifier("attachButton")
        .photosPicker(isPresented: $picking, selection: $picked, maxSelectionCount: max(1, attachments.room), matching: .any(of: [.images, .videos]))
        .onChange(of: picked) { _, now in
            guard !now.isEmpty else { return }
            attachments.add(now)
            picked = []
        }
        .fullScreenCover(isPresented: $camera) {
            CameraPicker { taken in
                camera = false
                if let taken { attachments.add(taken) }
            }
            .ignoresSafeArea()
        }
    }

    private var hint: String? {
        guard listening, latched else { return nil }
        return "Tap the mic to stop"
    }

    private var mic: some View {
        Image(systemName: listening ? "mic.fill" : "mic")
            .font(.body.weight(.medium))
            .foregroundStyle(listening ? Color(.systemBackground) : Color.primary)
            .frame(width: 32, height: 32)
            .background(listening ? Color.primary : Color.clear, in: Circle())
            .contentShape(Circle())
            .gesture(
                DragGesture(minimumDistance: 0, coordinateSpace: .global)
                    .updating($pressing) { _, state, _ in state = true }
                    .onChanged { _ in
                        if pressedAt == nil {
                            pressedAt = .now
                            if !latched { onMicDown?() }
                        }
                    }
                    .onEnded { _ in
                        let held = pressedAt.map { Date.now.timeIntervalSince($0) } ?? 0
                        pressedAt = nil
                        if latched {
                            latched = false
                            onMicUp?(.keep)
                        } else if held < Self.tapTime {
                            latched = listening  // a press the screen refused (still stopping) doesn't latch
                        } else {
                            onMicUp?(.held)
                        }
                    }
            )
            .accessibilityLabel(listening ? "Stop listening" : "Talk")
            .accessibilityAddTraits(.isButton)
            .accessibilityAction {
                if listening {
                    latched = false
                    onMicUp?(.keep)
                } else {
                    latched = true
                    onMicDown?()
                }
            }
    }

    private var send: some View {
        Button(action: onSend) {
            Image(systemName: "arrow.up")
                .font(.body.weight(.semibold))
                .foregroundStyle(Color(.systemBackground))
                .frame(width: 32, height: 32)
                .background(Color.primary, in: Circle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Send")
        .accessibilityIdentifier("sendButton")
    }

    // MARK: - One-tap replies

    private var chipRow: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 8) {
                if let pendingChip {
                    Text("Sending “\(pendingChip)”…").font(.footnote).foregroundStyle(.secondary)
                    Button("Undo") { self.pendingChip = nil }
                        .font(.footnote.weight(.semibold))
                        .accessibilityIdentifier("chipUndo")
                } else {
                    ForEach(chips, id: \.self) { chipView($0) }
                }
            }
            .padding(.vertical, 2)
        }
        .scrollIndicators(.hidden)
        .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
        .fixedSize(horizontal: false, vertical: true)
        // A swipe on the chips scrolls them and doesn't pull the drawer.
        .scrollsSideways()
        // Sent once the Undo time has passed; Undo, typing, a prompt or leaving the chat cancels it (see body).
        .task(id: pendingChip) {
            guard let chip = pendingChip else { return }
            try? await Task.sleep(for: Self.undoTime)
            guard !Task.isCancelled, pendingChip == chip else { return }
            pendingChip = nil
            onChip?(chip)
        }
        .sensoryFeedback(.selection, trigger: pendingChip) { _, chip in chip != nil }
    }

    private func chipView(_ chip: String) -> some View {
        Text(chip)
            .font(.subheadline.weight(.medium))
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(.quaternary, in: Capsule())
            .contentShape(Capsule())
            .onTapGesture { pendingChip = chip }
            .onLongPressGesture { text = chip }
            .accessibilityAddTraits(.isButton)
            .accessibilityIdentifier("chip-" + chip)
            .accessibilityAction { pendingChip = chip }
            .accessibilityAction(named: "Edit before sending") { text = chip }
    }

    // MARK: - "@" mentions

    private struct MentionItem: Identifiable {
        enum Kind { case session, file }
        let id: String
        let kind: Kind
        let title: String
        let subtitle: String?
        let insert: String
    }

    private var cursorIndex: String.Index {
        guard let selection else { return text.endIndex }
        let raw: String.Index
        switch selection.indices {
        case .selection(let range):
            raw = range.upperBound
        case .multiSelection(let ranges):
            raw = ranges.ranges.last?.upperBound ?? text.endIndex
        @unknown default:
            return text.endIndex
        }
        guard raw >= text.startIndex, raw <= text.endIndex else { return text.endIndex }
        if raw == text.endIndex { return raw }
        return raw.samePosition(in: text) ?? text.endIndex
    }

    private var activeMention: MentionMatch? {
        guard mentionDir != nil || !mentionSessions.isEmpty, !listening, !sending else { return nil }
        guard let match = ChatMentions.match(in: text, at: cursorIndex) else { return nil }
        let offset = text.distance(from: text.startIndex, to: match.range.lowerBound)
        if dismissedOffset == offset { return nil }
        return match
    }

    private func mentionItems(for match: MentionMatch) -> [MentionItem] {
        var items: [MentionItem] = []

        let eligible = mentionSessions.filter { $0.name != currentSession }
        let query = match.query.trimmingCharacters(in: .whitespacesAndNewlines)
        let matchedSessions: [Session]
        if query.isEmpty {
            matchedSessions = Array(eligible.prefix(3))
        } else {
            var scored: [(index: Int, session: Session, score: Int)] = []
            for (idx, session) in eligible.enumerated() {
                let titleScore = ChatMentions.fuzzyScore(query, target: session.title)
                let nameScore = ChatMentions.fuzzyScore(query, target: session.name)
                if let best = [titleScore, nameScore].compactMap({ $0 }).max() {
                    scored.append((idx, session, best))
                }
            }
            scored.sort { a, b in a.score != b.score ? a.score > b.score : a.index < b.index }
            matchedSessions = Array(scored.prefix(3).map(\.session))
        }
        for session in matchedSessions {
            let label = session.title.isEmpty ? session.name : session.title
            items.append(MentionItem(
                id: "s:" + session.name,
                kind: .session,
                title: label,
                subtitle: session.title.isEmpty ? nil : session.name,
                insert: session.name
            ))
        }

        for path in ChatMentions.filterFiles(cachedFiles, query: match.query, limit: 6) {
            let parts = path.split(separator: "/", omittingEmptySubsequences: true)
            let base = parts.last.map(String.init) ?? path
            let parent = parts.count > 1 ? parts.dropLast().joined(separator: "/") : nil
            items.append(MentionItem(
                id: "f:" + path,
                kind: .file,
                title: base,
                subtitle: parent,
                insert: "@" + path
            ))
        }
        return items
    }

    private func mentionStrip(match: MentionMatch, items: [MentionItem]) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                Button {
                    dismissedOffset = text.distance(from: text.startIndex, to: match.range.lowerBound)
                } label: {
                    Image(systemName: "xmark")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .frame(width: 24, height: 24)
                        .background(.quaternary, in: Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Dismiss suggestions")

                ForEach(items) { item in
                    Button {
                        let next = ChatMentions.insert(in: text, match: match, value: item.insert)
                        text = next.text
                        selection = TextSelection(insertionPoint: next.cursor)
                        dismissedOffset = nil
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: item.kind == .session ? "bubble.left" : "doc")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                            VStack(alignment: .leading, spacing: 0) {
                                Text(item.title)
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(.primary)
                                    .lineLimit(1)
                                if let subtitle = item.subtitle {
                                    Text(subtitle)
                                        .font(.caption2)
                                        .foregroundStyle(.tertiary)
                                        .lineLimit(1)
                                }
                            }
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(.quaternary, in: RoundedRectangle(cornerRadius: 10))
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.vertical, 2)
        }
        .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
        .fixedSize(horizontal: false, vertical: true)
        .scrollsSideways()
        .accessibilityIdentifier("mentionStrip")
    }
}

/// What's typed in a box, kept in UserDefaults per chat (`key`), so it comes back after switching chats,
/// the lock or a cold launch. The box clears it by emptying (once blimpd took the message).
struct KeepsDraft: ViewModifier {
    @Binding var text: String
    let key: String

    func body(content: Content) -> some View {
        content
            .onAppear { if text.isEmpty { text = DraftBox.text(for: key) } }
            .onChange(of: text) { _, now in DraftBox.set(now, for: key) }
    }
}

extension View {
    func keepsDraft(_ text: Binding<String>, key: String) -> some View {
        modifier(KeepsDraft(text: text, key: key))
    }
}

/// The drafts as saved: one UserDefaults entry, read once.
@MainActor
enum DraftBox {
    private static let key = "drafts"
    private static var cache: Drafts?

    static func text(for chat: String) -> String { load().text(for: chat) }

    static func set(_ text: String, for chat: String) {
        var drafts = load()
        guard drafts.text(for: chat) != text else { return }
        let now = Date.now.timeIntervalSince1970 * 1000
        drafts.set(text, for: chat, now: now)
        drafts = drafts.pruned(now: now)
        cache = drafts
        if let data = try? JSONEncoder().encode(drafts) { UserDefaults.standard.set(data, forKey: key) }
    }

    private static func load() -> Drafts {
        if let cache { return cache }
        let saved = UserDefaults.standard.data(forKey: key).flatMap { try? JSONDecoder().decode(Drafts.self, from: $0) }
        let drafts = saved ?? Drafts()
        cache = drafts
        return drafts
    }
}
