// A chat with nothing running: the project's inbox (Send starts Claude in the project with your message), or a
// past conversation to read (Send resumes it with your message). Nothing starts until Send. The box has the mic
// (the words stay in it to read before Send), and what's typed is kept per project and per past conversation.
import BlimpKit
import SwiftUI

struct StartView: View {
    let dir: String
    /// nil: the project's inbox, above the box.
    let past: Conversation?
    var inbox: InboxView? = nil
    /// Set: the box takes the keyboard (the drawer's New session), and it's set back.
    var takeFocus: Binding<Bool>? = nil
    var onTogglePin: (() -> Void)? = nil
    var onMoveChannel: (() -> Void)? = nil
    /// The session Send started: the chat becomes it.
    let onStarted: (String) -> Void
    @Environment(Store.self) private var store
    @Environment(\.scenePhase) private var scenePhase
    @State private var draft = ""
    @State private var dictation = Dictation()
    @State private var starting = false
    @State private var failure: String?
    @State private var messages: [ChatMessage] = []
    @State private var loaded = false
    @State private var kinds: [SessionKind] = []
    @State private var selectedKind = "claude"

    private static let bottom = "bottom"

    var body: some View {
        content
            .safeAreaInset(edge: .bottom, spacing: 0) {
                VStack(alignment: .leading, spacing: 8) {
                    if past == nil, kinds.count > 1 {
                        kindPicker
                    }
                    if dictation.preparing {
                        Text("Getting speech ready…").font(.caption).foregroundStyle(.secondary)
                    } else if let note = dictation.note {
                        Text(note).font(.caption).foregroundStyle(.secondary)
                    }
                    if let failure { Text(failure).font(.caption).foregroundStyle(.red) }
                    InputBar(text: $draft, sending: starting, listening: dictation.listening, onSend: send,
                             onMicDown: { dictation.down(text: draft, vocabulary: vocabulary) },
                             onMicUp: { _ in micUp() },
                             placeholder: placeholderText,
                             takeFocus: takeFocus,
                             allowEmptySend: past == nil && !isClaudeKind,
                             mentionDir: dir,
                             mentionSessions: Channels.workspaceSessions(store.sessions, workspace: dir),
                             fetchFiles: { root in await store.files(root: root) },
                             channelMode: false)
                }
                .padding(.horizontal)
                .padding(.vertical, 10)
                .frame(maxWidth: .infinity)
                .background(Brand.workspace)
            }
            .background(Brand.workspace)
            .toolbar {
                if let past, store.channels != nil, onTogglePin != nil || onMoveChannel != nil {
                    ToolbarItem(placement: .topBarTrailing) {
                        let pinned = Channels.convPinned(past, state: store.channels, workspace: dir)
                        Menu {
                            if let onTogglePin {
                                Button(pinned ? "Unpin" : "Pin", systemImage: pinned ? "pin.slash" : "pin", action: onTogglePin)
                            }
                            if let onMoveChannel {
                                Button("Move to channel…", systemImage: "arrow.right.square", action: onMoveChannel)
                            }
                        } label: {
                            Image(systemName: "ellipsis.circle")
                        }
                        .accessibilityLabel("Thread actions")
                        .accessibilityIdentifier("threadActionsMenu")
                    }
                }
            }
            .environment(\.sessionLinks, sessionLinks)
            .environment(\.openURL, OpenURLAction { url in
                if let target = SessionLinks.sessionName(from: url) {
                    onStarted(target)
                    return .handled
                }
                return Inline.safe(url) ? .systemAction : .discarded
            })
            .task { await load() }
            .task(id: store.connection == .online) {
                guard past == nil, kinds.isEmpty else { return }
                let available = await store.kinds().filter(\.available)
                kinds = available
                if !available.isEmpty, !available.contains(where: { $0.id == selectedKind }) {
                    selectedKind = available.first?.id ?? "claude"
                }
            }
            .keepsDraft($draft, key: draftKey)
            .onChange(of: dictation.live) { _, live in if dictation.on { draft = live } }
            // Leaving the screen or the app stops the mic; the words stay in the box.
            .onDisappear { micUp() }
            .onChange(of: scenePhase) { _, phase in if phase == .background { micUp() } }
    }

    private var sessionLinks: [String: String] {
        Dictionary(
            store.sessions.filter { !$0.isCoordinator }.map { ($0.name, $0.title.isEmpty ? $0.name : $0.title) },
            uniquingKeysWith: { a, _ in a }
        )
    }

    private var isClaudeKind: Bool {
        selectedKind == "claude" || selectedKind.hasPrefix("claude-")
    }

    private var selectedKindLabel: String {
        kinds.first { $0.id == selectedKind }?.label ?? "Claude"
    }

    private var placeholderText: String {
        if past != nil { return "Message to pick it up again" }
        let folder = Drawer.name(of: dir)
        if selectedKind == "claude" { return "Ask Claude in \(folder)" }
        return isClaudeKind ? "Ask \(selectedKindLabel) in \(folder)" : "Start \(selectedKindLabel) in \(folder)"
    }

    private var kindPicker: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(kinds) { kind in
                    let active = kind.id == selectedKind
                    Button {
                        selectedKind = kind.id
                    } label: {
                        Text(kind.label)
                            .font(.caption.weight(active ? .semibold : .medium))
                            .foregroundStyle(active ? Color(.systemBackground) : Color.secondary)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(active ? Color.primary : Color.secondary.opacity(0.14), in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityAddTraits(active ? .isSelected : [])
                    .accessibilityIdentifier("kind-" + kind.id)
                }
            }
            .padding(.vertical, 1)
        }
        .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
        .fixedSize(horizontal: false, vertical: true)
        .scrollsSideways()
        .accessibilityIdentifier("kindPicker")
    }

    private var draftKey: String { past.map { "past:" + $0.sessionId } ?? "inbox:" + dir }

    private var vocabulary: [String] {
        [Drawer.name(of: dir)] + store.sessions.map(\.title)
    }

    private func micUp() {
        Task { if let text = await dictation.up() { draft = text } }
    }

    @ViewBuilder private var content: some View {
        if let inbox {
            inbox.scrollDismissesKeyboard(.interactively)
        } else {
            messageList
        }
    }

    private var messageList: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 14) {
                    ForEach(messages.filter { $0.role != .tool }) { MessageRow(message: $0) }
                    Color.clear.frame(height: 1).id(Self.bottom)
                }
                .padding(.horizontal)
                .padding(.top, 12)
            }
            .scrollDismissesKeyboard(.interactively)
            // The messages come after the screen has laid out: open at the newest.
            .onChange(of: messages) { Task { @MainActor in proxy.scrollTo(Self.bottom, anchor: .bottom) } }
            .overlay { empty }
        }
    }

    @ViewBuilder private var empty: some View {
        if !loaded {
            ProgressView()
        } else if messages.isEmpty {
            Text("No messages to show.").foregroundStyle(.secondary)
        }
    }

    /// A past conversation's messages; opening it counts as reading it, here and on the Mac.
    private func load() async {
        guard let past, let api = store.api else { return }
        messages = (try? await api.messages(dir: dir, conversation: past.sessionId)) ?? []
        loaded = true
        if past.unread == true { try? await api.seen(past.sessionId) }
    }

    /// The box clears only once the session started (keeping anything typed since); a failure says why and
    /// keeps the words.
    private func send() {
        let sent = draft
        let text = sent.trimmingCharacters(in: .whitespacesAndNewlines)
        let acceptsPrompt = past != nil ? past?.harness != "antigravity" : isClaudeKind
        guard (!text.isEmpty || (past == nil && !isClaudeKind)), !starting else { return }
        starting = true
        failure = nil
        let chosenKind: String? = (past == nil && selectedKind != "claude") ? selectedKind : nil
        let convChannelId = store.channels != nil
            ? past.map { Channels.convChannelId($0, state: store.channels, workspace: dir) }
            : nil
        Task {
            defer { starting = false }
            do {
                let name = try await store.start(
                    dir: dir,
                    kind: chosenKind,
                    resume: past?.sessionId,
                    prompt: acceptsPrompt && !text.isEmpty ? text : nil,
                    channelId: convChannelId
                )
                if !acceptsPrompt && !text.isEmpty {
                    store.insert = DraftInsert(chat: name, text: text)
                }
                let left = DraftText.afterSend(draft, sent: sent)
                draft = left
                // Saved here: the chat becomes the new session at once, so keepsDraft never sees the box empty.
                DraftBox.set(left, for: draftKey)
                onStarted(name)
            } catch {
                failure = Store.words(for: error)
            }
        }
    }
}
