// The box you type into, the full width of the bar, with round buttons inside its end: the mic, always (so
// you can talk more onto what's typed), and Send once there's text (a spinner while sending). Return adds a
// line. The mic: hold to talk and let go, or tap to start and tap again to stop. Either way the words stay
// in the box to read, edit or add to, then Send; letting go never sends a message (held while Claude asks
// something, the chat may take the words as the answer). Above the box, while it's empty and nothing is
// asked: one-tap replies. A tap sends after a short Undo; a long press puts the words in the box instead.
// Stop is on the chat's working row, not here. What's typed is kept per chat (keepsDraft).
// "@" mentions: in channelMode, "@" suggests models/kinds (@opus, @glm, ...); in thread chats, "@" suggests
// repo files only; and "^" suggests workspace threads/sessions (^<name>) in both modes.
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
    /// Set: enables "@" file suggestions (when !channelMode) and "^" workspace thread suggestions.
    var mentionDir: String? = nil
    var mentionSessions: [Session] = []
    var currentSession: String? = nil
    var fetchFiles: (@MainActor (String) async -> [String])? = nil
    /// Set: disables typing, mic, attachments, and send (e.g. while switching models/harnesses).
    var disabled = false
    /// Slash commands and shell-mode capability for this session.
    var commands: SessionCommands = .none
    /// When non-nil and `commands.bang` is true, typing "!" into an empty box switches into shell mode.
    var shellMode: Binding<Bool>? = nil
    /// Running chats keep the model, effort and cost in the same surface as the draft.
    var meta: ComposerMetaLine? = nil
    /// True in channel composer so "@" suggests models/kinds instead of repo files.
    var channelMode = false
    /// Available model/kind mentions for channelMode "@".
    var modelOptions: [ModelMentionOption] = []

    @Environment(\.colorScheme) private var colorScheme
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
    /// Key ("<trigger>:<startOffset>") of a mention the user dismissed so it stays hidden while editing that token.
    @State private var dismissedMention: String?
    /// True after the user explicitly dismissed the "/" command menu for the current leading token.
    @State private var slashDismissed = false

    private static let tapTime: TimeInterval = 0.3
    private static let undoTime: Duration = .seconds(2)

    private var hasText: Bool { !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
    private var hasFiles: Bool { attachments?.isEmpty == false }
    private var isShellMode: Bool { commands.bang && shellMode?.wrappedValue == true }
    private var activeSlash: SlashMatch? {
        guard commands.slash, !isShellMode, !listening, !sending, !slashDismissed else { return nil }
        return ChatCommands.match(in: text, at: cursorIndex)
    }
    private var activeSlashInfo: SlashCommand? {
        guard commands.slash, !isShellMode, activeSlash == nil else { return nil }
        guard let name = ChatCommands.activeCommand(in: text) else { return nil }
        return commands.commands.first { $0.name.lowercased() == name }
    }
    private var isCommandMode: Bool { commands.slash && !isShellMode && text.hasPrefix("/") }
    private var canSend: Bool { isShellMode ? hasText : (hasText || hasFiles || allowEmptySend) }
    /// Send shows once there's text or a file (or empty send is allowed), not while listening (the words heard
    /// are still coming), or always for a box with no mic.
    private var showsSend: Bool { onMicDown == nil || (canSend && !listening) }

    // MARK: - Mode theme colors (matching app/src/styles/theme.css)

    private var isDark: Bool { colorScheme == .dark }
    private var shellForeground: Color {
        isDark ? Color(red: 240.0 / 255.0, green: 164.0 / 255.0, blue: 94.0 / 255.0)
               : Color(red: 180.0 / 255.0, green: 87.0 / 255.0, blue: 12.0 / 255.0)
    }
    private var shellBackground: Color {
        isDark ? Color(red: 235.0 / 255.0, green: 146.0 / 255.0, blue: 68.0 / 255.0).opacity(0.10)
               : Color(red: 196.0 / 255.0, green: 102.0 / 255.0, blue: 22.0 / 255.0).opacity(0.08)
    }
    private var shellBorder: Color {
        isDark ? Color(red: 235.0 / 255.0, green: 146.0 / 255.0, blue: 68.0 / 255.0).opacity(focused ? 0.78 : 0.45)
               : Color(red: 196.0 / 255.0, green: 102.0 / 255.0, blue: 22.0 / 255.0).opacity(focused ? 0.75 : 0.42)
    }
    private var shellBadgeBackground: Color {
        isDark ? Color(red: 235.0 / 255.0, green: 146.0 / 255.0, blue: 68.0 / 255.0).opacity(0.18)
               : Color(red: 196.0 / 255.0, green: 102.0 / 255.0, blue: 22.0 / 255.0).opacity(0.13)
    }
    private var shellRunBackground: Color {
        isDark ? Color(red: 224.0 / 255.0, green: 141.0 / 255.0, blue: 66.0 / 255.0)
               : Color(red: 196.0 / 255.0, green: 102.0 / 255.0, blue: 22.0 / 255.0)
    }
    private var shellRunForeground: Color {
        isDark ? Color(red: 24.0 / 255.0, green: 22.0 / 255.0, blue: 20.0 / 255.0)
               : Color.white
    }
    private var cmdForeground: Color {
        isDark ? Color(red: 138.0 / 255.0, green: 180.0 / 255.0, blue: 234.0 / 255.0)
               : Color(red: 38.0 / 255.0, green: 96.0 / 255.0, blue: 173.0 / 255.0)
    }
    private var cmdBackground: Color {
        isDark ? Color(red: 122.0 / 255.0, green: 167.0 / 255.0, blue: 224.0 / 255.0).opacity(0.08)
               : Color(red: 47.0 / 255.0, green: 111.0 / 255.0, blue: 196.0 / 255.0).opacity(0.07)
    }
    private var cmdBorder: Color {
        isDark ? Color(red: 122.0 / 255.0, green: 167.0 / 255.0, blue: 224.0 / 255.0).opacity(focused ? 0.72 : 0.42)
               : Color(red: 47.0 / 255.0, green: 111.0 / 255.0, blue: 196.0 / 255.0).opacity(focused ? 0.68 : 0.36)
    }
    private var boxStroke: Color {
        if isShellMode { return shellBorder }
        if isCommandMode { return cmdBorder }
        return Color.primary.opacity(focused ? 0.36 : 0.15)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !isShellMode, !chips.isEmpty, !listening, !sending, !disabled { chipRow }
            if !isShellMode, let attachments, !attachments.isEmpty { AttachRow(attachments: attachments) }
            if !disabled, isShellMode {
                shellModeBar
            } else if !disabled, let match = activeSlash {
                let items = ChatCommands.filter(commands.commands, query: match.query, limit: 12)
                if !items.isEmpty {
                    slashMenu(match: match, items: items)
                }
            } else if !disabled, let info = activeSlashInfo, !info.description.isEmpty {
                slashHint(info)
            }
            if !disabled, let token = activeMention {
                let items = mentionItems(for: token)
                if !items.isEmpty {
                    mentionStrip(token: token, items: items)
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
        .onChange(of: text) { old, now in
            if !now.hasPrefix("/") { slashDismissed = false }
            if commands.bang, let shellBinding = shellMode, !shellBinding.wrappedValue, old.isEmpty,
               let rest = ChatCommands.stripShellPrefix(now) {
                shellBinding.wrappedValue = true
                text = rest
                selection = TextSelection(insertionPoint: rest.endIndex)
                slashDismissed = false
                dismissedMention = nil
                return
            }
            clearDismissedMentionIfNeeded()
        }
        .onChange(of: cursorOffset) { _, _ in
            clearDismissedMentionIfNeeded()
        }
        .task(id: fileFetchDir) {
            guard let dir = fileFetchDir, cachedDir != dir, let fetchFiles else { return }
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

    private var inputRow: some View {
        HStack(alignment: .bottom, spacing: 0) {
            if isShellMode {
                Text("!")
                    .font(.system(.body, design: .monospaced).weight(.bold))
                    .foregroundStyle(shellForeground)
                    .frame(width: 36, height: 44)
                    .accessibilityHidden(true)
            } else if let attachments {
                attach(attachments)
            }
            TextField(isShellMode ? "Run a shell command" : placeholder, text: $text, selection: $selection, axis: .vertical)
                .font(isShellMode ? Font.system(.body, design: .monospaced) : Font.body)
                .textInputAutocapitalization(isShellMode || activeSlash != nil ? TextInputAutocapitalization.never : TextInputAutocapitalization.sentences)
                .autocorrectionDisabled(isShellMode || activeSlash != nil)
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
                .padding(.leading, (isShellMode || attachments != nil) ? 2 : 14)
                .padding(.vertical, 11)
                .accessibilityIdentifier("messageField")
            // The mic keeps its place while it listens, so the press never ends under the finger.
            HStack(spacing: 0) {
                if onMicDown != nil { mic }
                if sending {
                    ProgressView().frame(width: 44, height: 44)
                } else if showsSend {
                    send.disabled(!canSend)
                }
            }
        }
    }

    private var box: some View {
        let shape = RoundedRectangle(cornerRadius: 22, style: .continuous)
        return VStack(spacing: 0) {
            inputRow
            meta?.padding(.horizontal, 14)
        }
        .background {
            shape.fill(Brand.composer)
                .shadow(color: .black.opacity(isDark ? 0.20 : 0.08), radius: 8, y: 3)
            if isShellMode { shape.fill(shellBackground) }
            else if isCommandMode { shape.fill(cmdBackground) }
        }
        .overlay {
            shape.strokeBorder(boxStroke, lineWidth: focused ? 1.5 : 1)
        }
        // Hold on the words and drag to move the caret: that drag is the box's, and doesn't pull the drawer.
        .scrollsSideways()
        .onKeyPress(.escape) {
            if isShellMode {
                shellMode?.wrappedValue = false
                return .handled
            }
            if activeSlash != nil {
                slashDismissed = true
                return .handled
            }
            if let token = activeMention, !mentionItems(for: token).isEmpty {
                dismissedMention = mentionDismissKey(token)
                return .handled
            }
            return .ignored
        }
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
            .frame(width: 44, height: 44)
            .contentShape(Rectangle())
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
            .frame(width: 44, height: 44)
            .contentShape(Rectangle())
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

    @ViewBuilder private var send: some View {
        if isShellMode {
            Button(action: onSend) {
                Text("Run")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(shellRunForeground)
                    .padding(.horizontal, 12)
                    .frame(height: 32)
                    .background(shellRunBackground, in: Capsule())
                    .padding(.trailing, 6)
                    .frame(height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Run shell command")
            .accessibilityIdentifier("sendButton")
        } else {
            Button(action: onSend) {
                Image(systemName: "arrow.up")
                    .font(.body.weight(.semibold))
                    .foregroundStyle(Color(.systemBackground))
                    .frame(width: 32, height: 32)
                    .background(Color.primary, in: Circle())
                    .frame(width: 44, height: 44)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Send")
            .accessibilityIdentifier("sendButton")
        }
    }

    // MARK: - "/" commands & "!" shell mode

    private var shellModeBar: some View {
        HStack(spacing: 8) {
            HStack(spacing: 5) {
                Image(systemName: "terminal")
                    .font(.caption2.weight(.semibold))
                Text("Shell")
                    .font(.caption.weight(.semibold))
                Button {
                    shellMode?.wrappedValue = false
                } label: {
                    Image(systemName: "xmark")
                        .font(.caption2.weight(.bold))
                        .frame(width: 20, height: 20)
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Exit shell mode")
                .accessibilityIdentifier("exitShellMode")
            }
            .foregroundStyle(shellForeground)
            .padding(.leading, 9)
            .padding(.trailing, 4)
            .padding(.vertical, 3)
            .background(shellBadgeBackground, in: Capsule())
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("shellModeBadge")

            Text("Runs in the session shell")
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(1)
            Spacer(minLength: 0)
        }
    }

    private func slashHint(_ info: SlashCommand) -> some View {
        HStack(spacing: 6) {
            Text("/" + info.name)
                .font(.system(.caption, design: .monospaced).weight(.semibold))
                .foregroundStyle(cmdForeground)
            Text(info.description)
                .font(.caption)
                .foregroundStyle(.secondary)
                .lineLimit(1)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 4)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("slashHint")
    }

    private func slashMenu(match: SlashMatch, items: [SlashCommand]) -> some View {
        let cmds = items.filter { !$0.isSkill }
        let skills = items.filter(\.isSkill)
        let menuList = VStack(alignment: .leading, spacing: 0) {
            if !cmds.isEmpty {
                slashSectionHeader("COMMANDS", showDismiss: true)
                ForEach(cmds) { cmd in
                    slashRow(cmd, match: match)
                }
            }
            if !skills.isEmpty {
                if !cmds.isEmpty {
                    Divider().padding(.horizontal, 12).padding(.vertical, 2)
                }
                slashSectionHeader("SKILLS", showDismiss: cmds.isEmpty)
                ForEach(skills) { cmd in
                    slashRow(cmd, match: match)
                }
            }
        }
        .padding(.bottom, 4)

        return ViewThatFits(in: .vertical) {
            menuList
            ScrollView { menuList }
        }
        .frame(maxHeight: 220)
        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 14))
        .clipShape(RoundedRectangle(cornerRadius: 14))
        .overlay {
            RoundedRectangle(cornerRadius: 14)
                .strokeBorder(.quaternary, lineWidth: 1)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("slashMenu")
    }

    private func slashSectionHeader(_ title: String, showDismiss: Bool) -> some View {
        HStack(spacing: 6) {
            Text(title)
                .font(.caption2.weight(.semibold))
                .foregroundStyle(.secondary)
            Spacer(minLength: 0)
            if showDismiss {
                Button {
                    slashDismissed = true
                } label: {
                    Image(systemName: "xmark")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .frame(width: 24, height: 20)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Dismiss commands")
                .accessibilityIdentifier("dismissSlashMenu")
            }
        }
        .padding(.horizontal, 12)
        .padding(.top, 8)
        .padding(.bottom, 4)
    }

    private func slashRow(_ cmd: SlashCommand, match: SlashMatch) -> some View {
        Button {
            let next = ChatCommands.insert(in: text, match: match, name: cmd.name)
            text = next.text
            selection = TextSelection(insertionPoint: next.cursor)
            slashDismissed = false
        } label: {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                    Text("/" + cmd.name)
                        .font(.system(.subheadline, design: .monospaced).weight(.medium))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                    if cmd.isProject {
                        Text("project")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(.quaternary, in: Capsule())
                    }
                    Spacer(minLength: 0)
                }
                if !cmd.description.isEmpty {
                    Text(cmd.description)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityIdentifier("slashItem-" + cmd.name)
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

    // MARK: - "@" and "^" mentions

    private struct MentionItem: Identifiable {
        enum Kind { case model(harness: String), session, file }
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

    private var cursorOffset: Int {
        text.distance(from: text.startIndex, to: cursorIndex)
    }

    private var hasMentionSource: Bool {
        channelMode
            ? (!modelOptions.isEmpty || !mentionSessions.isEmpty)
            : (mentionDir != nil || !mentionSessions.isEmpty)
    }

    private func mentionDismissKey(_ token: MentionToken) -> String {
        "\(token.trigger.rawValue):\(token.startOffset)"
    }

    private func clearDismissedMentionIfNeeded() {
        guard let dismissedMention else { return }
        if let token = Channels.activeMention(in: text, cursorOffset: cursorOffset, allowedTriggers: [.at, .caret]) {
            if mentionDismissKey(token) != dismissedMention { self.dismissedMention = nil }
        } else {
            self.dismissedMention = nil
        }
    }

    private var activeMention: MentionToken? {
        guard hasMentionSource, !listening, !sending, activeSlash == nil else { return nil }
        guard let token = Channels.activeMention(in: text, cursorOffset: cursorOffset, allowedTriggers: [.at, .caret]) else {
            return nil
        }
        if dismissedMention == mentionDismissKey(token) { return nil }
        return token
    }

    private var fileFetchDir: String? {
        guard !channelMode, activeMention?.trigger == .at else { return nil }
        return mentionDir
    }

    private func mentionItems(for token: MentionToken) -> [MentionItem] {
        switch token.trigger {
        case .at:
            if channelMode {
                return filteredModelOptions(query: token.query).map { opt in
                    MentionItem(
                        id: "m:" + opt.id,
                        kind: .model(harness: opt.harness),
                        title: opt.label,
                        subtitle: "@\(opt.slug)",
                        insert: "@\(opt.slug)"
                    )
                }
            }
            let files = cachedDir == mentionDir ? cachedFiles : []
            return ChatMentions.filterFiles(files, query: token.query, limit: 6).map { path in
                let parts = path.split(separator: "/", omittingEmptySubsequences: true)
                let base = parts.last.map(String.init) ?? path
                let parent = parts.count > 1 ? parts.dropLast().joined(separator: "/") : nil
                return MentionItem(
                    id: "f:" + path,
                    kind: .file,
                    title: base,
                    subtitle: parent,
                    insert: "@" + path
                )
            }
        case .caret:
            let eligible = mentionSessions.filter {
                $0.name != currentSession && $0.assistant != true && !$0.isCoordinator
            }
            let query = token.query.trimmingCharacters(in: .whitespacesAndNewlines)
            let matchedSessions: [Session]
            if query.isEmpty {
                matchedSessions = Array(eligible.prefix(8))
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
                matchedSessions = Array(scored.prefix(8).map(\.session))
            }
            return matchedSessions.map { session in
                let label = session.title.isEmpty ? session.name : session.title
                return MentionItem(
                    id: "s:" + session.name,
                    kind: .session,
                    title: label,
                    subtitle: session.title.isEmpty ? nil : "^\(session.name)",
                    insert: "^" + session.name
                )
            }
        }
    }

    private func filteredModelOptions(query: String) -> [ModelMentionOption] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        if q.isEmpty { return modelOptions }
        let lowerQ = q.lowercased()
        var scored: [(index: Int, option: ModelMentionOption, score: Int)] = []
        for (idx, opt) in modelOptions.enumerated() {
            let slugScore = ChatMentions.fuzzyScore(q, target: opt.slug)
            let labelScore = ChatMentions.fuzzyScore(q, target: opt.label)
            guard let base = [slugScore, labelScore].compactMap({ $0 }).max() else { continue }
            let slugLower = opt.slug.lowercased()
            let labelLower = opt.label.lowercased()
            let bonus: Int
            if slugLower == lowerQ || labelLower == lowerQ {
                bonus = 300_000
            } else if slugLower.hasPrefix(lowerQ) || labelLower.hasPrefix(lowerQ) {
                bonus = 200_000
            } else if slugLower.contains(lowerQ) || labelLower.contains(lowerQ) {
                bonus = 100_000
            } else {
                bonus = 0
            }
            scored.append((idx, opt, base + bonus))
        }
        scored.sort { a, b in a.score != b.score ? a.score > b.score : a.index < b.index }
        return scored.map(\.option)
    }

    private func insertMention(_ value: String, token: MentionToken) {
        guard let range = token.range(in: text) else { return }
        let match = MentionMatch(range: range, query: token.query)
        let next = ChatMentions.insert(in: text, match: match, value: value)
        text = next.text
        selection = TextSelection(insertionPoint: next.cursor)
        dismissedMention = nil
    }

    private func mentionStrip(token: MentionToken, items: [MentionItem]) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                Button {
                    dismissedMention = mentionDismissKey(token)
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
                        insertMention(item.insert, token: token)
                    } label: {
                        HStack(spacing: 5) {
                            mentionIcon(for: item.kind)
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
                    .accessibilityIdentifier("mentionItem-\(item.id)")
                }
            }
            .padding(.vertical, 2)
        }
        .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
        .fixedSize(horizontal: false, vertical: true)
        .scrollsSideways()
        .accessibilityIdentifier("mentionStrip")
    }

    @ViewBuilder
    private func mentionIcon(for kind: MentionItem.Kind) -> some View {
        switch kind {
        case .model(let harness):
            if HarnessLogo.supports(harness) {
                HarnessLogo(harness: harness)
                    .foregroundStyle(.secondary)
            } else {
                Image(systemName: "sparkles")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
        case .session:
            Image(systemName: "bubble.left")
                .font(.caption2)
                .foregroundStyle(.secondary)
        case .file:
            Image(systemName: "doc")
                .font(.caption2)
                .foregroundStyle(.secondary)
        }
    }
}

/// What's typed in a box, kept in UserDefaults per chat (`key`), so it comes back after switching chats,
/// the lock or a cold launch. The box clears it by emptying (once blimpd took the message).
struct KeepsDraft: ViewModifier {
    @Binding var text: String
    let key: String
    var shellMode: Binding<Bool>? = nil

    private var savedText: String {
        (shellMode?.wrappedValue == true && !text.isEmpty) ? "!" + text : text
    }

    func body(content: Content) -> some View {
        content
            .onAppear { if text.isEmpty { text = DraftBox.text(for: key) } }
            .onChange(of: text) { _, _ in DraftBox.set(savedText, for: key) }
            .onChange(of: shellMode?.wrappedValue == true) { _, _ in DraftBox.set(savedText, for: key) }
    }
}

extension View {
    func keepsDraft(_ text: Binding<String>, key: String, shellMode: Binding<Bool>? = nil) -> some View {
        modifier(KeepsDraft(text: text, key: key, shellMode: shellMode))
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
