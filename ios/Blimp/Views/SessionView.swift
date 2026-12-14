// A session as a chat: the messages, what Claude is waiting on as buttons, and a box to type into.
// Voice: the mic types (or answers the prompt), the speaker toggle reads new replies and prompts aloud,
// and a banner says when another session starts waiting or finishes. While Claude works, Stop (and Stop and
// send, with text in the box) is pinned above the box. Opened (or come back to) after time away: a "since you
// left" line. The toolbar has the context gauge (from half full), then the speaker; Run is under the commands of
// Claude's latest reply (ChatExtras.swift).
import AudioToolbox
import BlimpKit
import SwiftUI

struct SessionView: View {
    let name: String
    /// Shows another session in this one's place: the one Resume started, or a banner's.
    let onOpen: (String) -> Void
    var onTogglePin: ((Session) -> Void)? = nil
    var onMoveChannel: ((Session) -> Void)? = nil

    var body: some View {
        ChatScreen(name: name, onResumed: onOpen, onTogglePin: onTogglePin, onMoveChannel: onMoveChannel)
            .id(name)
    }
}

/// Owns the ChatModel: one still loaded from a recent visit, or a new one, when the screen first appears;
/// its socket closed when the screen goes.
private struct ChatScreen: View {
    let name: String
    let onResumed: (String) -> Void
    let onTogglePin: ((Session) -> Void)?
    let onMoveChannel: ((Session) -> Void)?
    @Environment(Store.self) private var store
    @State private var model: ChatModel?

    var body: some View {
        Group {
            if let model {
                ChatContent(model: model, onResumed: onResumed, onTogglePin: onTogglePin, onMoveChannel: onMoveChannel)
            } else {
                Color.clear
            }
        }
        .onAppear {
            let m = model ?? ChatModel.warm(name, store: store)
            model = m
            m.open()
        }
        .onDisappear { model?.close() }
    }
}

private struct ChatContent: View {
    let model: ChatModel
    let onResumed: (String) -> Void
    let onTogglePin: ((Session) -> Void)?
    let onMoveChannel: ((Session) -> Void)?
    @Environment(Store.self) private var store
    @Environment(Lock.self) private var lock
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.covered) private var covered
    @State private var draft = ""
    /// Send was tapped with files still uploading: it waits for them (the box shows it's sending).
    @State private var sendingFiles = false
    @State private var atBottom = true
    @State private var unseen = false
    @State private var resuming = false
    // Voice
    @State private var listener = Listener()
    @State private var micOn = false
    /// The last press's stop() is still finishing: a new press waits for it, so nothing is sent twice.
    @State private var micStopping = false
    /// Bumped by each press, so a late failure of an earlier one changes nothing.
    @State private var micRound = 0
    /// Prompts already showing or read: one is read aloud only when it's new (or its choices changed).
    @State private var promptsSeen: [Prompt] = []
    /// What was in the box when the mic started; the words heard go after it.
    @State private var micBase = ""
    /// The answerable prompt showing when the mic started: the words answer it instead of being sent.
    @State private var micPrompt: Prompt?
    @State private var guess: Guess?
    @State private var voiceNote: String?
    @State private var readAloud = false
    @State private var lastStates: [String: SessionState] = [:]
    @State private var banner: Banner?
    @State private var onScreen = false
    /// Claude has been starting for 20 s: it's likely stuck on a screen no hook reports.
    @State private var startStuck = false
    /// This visit's first history has been scrolled to: the end, or the "since you left" line.
    @State private var placed = false
    /// The message the "since you left" line is above, for this visit.
    @State private var since: String?
    /// This visit is a return to a chat that stayed open: with nothing new, it stays where it was.
    @State private var returned = false
    /// It opened under the lock (a cold launch back into it): the first unlock is its first look, not a return.
    @State private var openedLocked = false
    @State private var confirming: RunConfirm?
    @State private var showModelPicker = false
    @State private var modelsCache: SwitchModelsResponse?
    @State private var switchBusy = false
    @State private var sessionCommands: SessionCommands = .none
    @State private var shellMode = false
    /// Optimistically dismissed relevance ping ids while POST /pings/:id/dismiss settles.
    @State private var dismissedPings: Set<String> = []

    private static let bottom = "bottom"
    /// The screen's height (less the keyboard), so Claude's questions can take most of it.
    @State private var screenHeight: CGFloat = 0

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 14) {
                    messages
                    Color.clear.frame(height: 1).id(Self.bottom)
                }
                .padding(.horizontal)
                .padding(.top, 12)
            }
            .defaultScrollAnchor(.bottom, for: .initialOffset)
            // The keyboard goes as Messages' does: drag the chat down, or tap it (taps on tool lines and
            // links still work).
            .scrollDismissesKeyboard(.interactively)
            .simultaneousGesture(TapGesture().onEnded { hideKeyboard() })
            .onScrollGeometryChange(for: Bool.self) { g in
                g.visibleRect.maxY >= g.contentSize.height - 40
            } action: { _, bottom in
                atBottom = bottom
                if bottom { unseen = false }
            }
            // A history comes after the screen has laid out, empty (or with a recent visit's messages), so the
            // initial anchor misses it, and the jump in content height reads as "scrolled up". Open at the end,
            // or at "since you left"; after a reconnect, stay at the end only if you were there.
            .onChange(of: model.histories) { old, _ in
                if !placed {
                    place(proxy)
                    return
                }
                guard old == 0 || atBottom else { return }
                atBottom = true
                unseen = false
                Task { @MainActor in proxy.scrollTo(Self.bottom, anchor: .bottom) }
            }
            // Back, and the link was still up: no history comes, so the messages there are placed.
            .onChange(of: model.linkKept) {
                if !placed { place(proxy) }
            }
            // a new or longer last message: follow it if you're at the bottom, else say so
            .onChange(of: model.log.shown.last) { _, last in
                guard last != nil else { return }
                if atBottom { proxy.scrollTo(Self.bottom, anchor: .bottom) } else { unseen = true }
            }
            .onChange(of: showsWorking) {
                if atBottom { proxy.scrollTo(Self.bottom, anchor: .bottom) }
            }
            .background {
                LiveDraftScrollObserver(model: model, atBottom: atBottom, proxy: proxy, bottomId: Self.bottom)
            }
            .overlay { EmptyChatOverlay(model: model, showsWorking: showsWorking) }
            .safeAreaInset(edge: .top, spacing: 0) { top }
            .overlay(alignment: .top) {
                if let banner {
                    BannerView(banner: banner) { onResumed(banner.name) }.transition(.move(edge: .top).combined(with: .opacity))
                }
            }
            .animation(.snappy, value: banner)
            .safeAreaInset(edge: .bottom, spacing: 0) {
                VStack(spacing: 8) {
                    if unseen {
                        Button {
                            withAnimation { proxy.scrollTo(Self.bottom, anchor: .bottom) }
                            unseen = false
                        } label: {
                            Label("New", systemImage: "arrow.down").font(.footnote.weight(.semibold))
                        }
                        .buttonStyle(.bordered)
                        .buttonBorderShape(.capsule)
                        .background(.regularMaterial, in: Capsule())
                    }
                    controls
                        .padding(.horizontal)
                        .padding(.vertical, 10)
                        .frame(maxWidth: .infinity)
                        .background(Brand.workspace)
                }
            }
        }
        .background(Brand.workspace)
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { screenHeight = $0 }
        .toolbar {
            // The context gauge, then the speaker.
            ToolbarItemGroup(placement: .topBarTrailing) {
                if let meter = ContextText.meter(model.session?.context) {
                    Menu {
                        Section(meter.label) {
                            if canHandoff, let session = model.session {
                                let writing = session.handoff?.state == .writing
                                Button("Continue in New Session", systemImage: "arrow.forward.circle") {
                                    Task { await model.handOff() }
                                }
                                .disabled(writing)
                                ForEach(HandoffTargets.available(kinds: store.availableKinds, currentKind: session.kind)) { target in
                                    Button("Hand off to \(target.label)", systemImage: "arrow.triangle.branch") {
                                        Task { await model.handOff(kind: target.id) }
                                    }
                                    .disabled(writing)
                                }
                            }
                        }
                    } label: {
                        ContextRing(meter: meter)
                    }
                    .accessibilityLabel(meter.label)
                    .accessibilityIdentifier("contextGauge")
                }
                Button(readAloud ? "Stop reading aloud" : "Read aloud",
                       systemImage: readAloud ? "speaker.wave.2" : "speaker.slash") { setReadAloud(!readAloud) }
                if store.channels != nil,
                   let session = model.session ?? model.lastSeen,
                   session.assistant != true,
                   !session.isCoordinator,
                   onTogglePin != nil || onMoveChannel != nil {
                    let pinned = Channels.sessionPinned(session, state: store.channels, workspace: session.canonicalWorkspace)
                    Menu {
                        if let onTogglePin {
                            Button(pinned ? "Unpin" : "Pin", systemImage: pinned ? "pin.slash" : "pin") {
                                onTogglePin(session)
                            }
                        }
                        if let onMoveChannel {
                            Button("Move to channel…", systemImage: "arrow.right.square") {
                                onMoveChannel(session)
                            }
                        }
                    } label: {
                        Image(systemName: "ellipsis.circle")
                    }
                    .accessibilityLabel("Thread actions")
                    .accessibilityIdentifier("threadActionsMenu")
                }
            }
        }
        // Back with this chat up. After 5 minutes away the lock comes first (Root sets it as the app comes back,
        // so it's read a moment later): then this waits for the unlock, if the chat is still there by then.
        .onReturnFromBackground {
            Task { @MainActor in if !lock.locked, onScreen { cameBack() } }
        }
        .onChange(of: lock.locked) { _, locked in
            guard !locked, onScreen else { return }
            if openedLocked { openedLocked = false } else { cameBack() }
        }
        // On screen with the app in front, not under the lock cover: Claude's replies are read, here and on the Mac.
        .task(id: SeenKey(conversation: model.session?.sessionId, unread: model.session?.unread == true,
                          looking: onScreen && scenePhase == .active && !covered)) {
            guard let id = model.session?.sessionId, model.session?.unread == true, onScreen, scenePhase == .active, !covered else { return }
            try? await store.api?.seen(id)
        }
        .onAppear(perform: appeared)
        .keepsDraft($draft, key: model.name, shellMode: $shellMode)
        .task(id: commandsKey) {
            let loaded = await store.sessionCommands(name: model.name)
            guard !Task.isCancelled else { return }
            sessionCommands = loaded
            if !loaded.bang {
                shellMode = false
            } else if !shellMode, let rest = ChatCommands.stripShellPrefix(draft) {
                shellMode = true
                draft = rest
            }
        }
        // Words from elsewhere for this box (the browser's Send to Session): after what's typed.
        .onChange(of: store.insert, initial: true) { _, insert in
            guard let insert, insert.chat == model.name else { return }
            draft = DraftText.joined(draft, insert.text)
            store.insert = nil
        }
        .onDisappear(perform: disappeared)
        .onChange(of: listener.partial) { _, heard in
            if micOn { draft = Self.joined(micBase, heard) }
        }
        // A new prompt, or new choices for the same one: drop the old guess and note, and read it aloud
        // when that's on.
        .onChange(of: model.prompt) { _, prompt in
            guess = nil
            voiceNote = nil
            guard let prompt, !promptsSeen.contains(prompt) else { return }
            promptsSeen.append(prompt)
            if readAloud { Speaker.shared.say(prompt.spoken(agent: agent), id: Self.promptId) }
        }
        .onChange(of: store.sessions) { _, sessions in noticeOthers(sessions) }
        // Leaving the app or locking the phone stops the mic; the words stay in the box, unsent. Not on
        // .inactive: the first-use permission alert makes the app inactive while it waits for an answer.
        .onChange(of: scenePhase) { _, phase in
            if phase == .background, micOn { micUp(.keep) }
            if phase == .background, onScreen, !lock.locked { ChatModel.markShown(model.name) }
        }
        .sheet(item: $confirming) { c in
            RunConfirmSheet(command: c.command, folder: runFolder, agent: agent) { Task { await model.run(c.command) } }
        }
        .sheet(isPresented: $showModelPicker) {
            if let session = model.session ?? model.lastSeen {
                ModelPickerSheet(
                    session: session,
                    label: activeModelLabel ?? session.agentName,
                    hasMessages: !model.log.shown.isEmpty,
                    currentEffort: activeEffort
                ) {
                    model.lastError = nil
                }
            }
        }
        .onChange(of: model.ended) { _, ended in
            if ended { showModelPicker = false }
        }
        .onChange(of: OverlapText.signature(model.session?.overlaps)) { _, sig in
            if sig.isEmpty { store.dismissedOverlaps.removeValue(forKey: model.name) }
        }
        .task(id: ModelsKey(
            canSwitch: model.session?.canSwitchModel == true,
            harness: model.session?.harness,
            model: model.session?.model,
            online: store.connection == .online
        )) {
            guard model.session?.canSwitchModel == true, store.connection == .online else { return }
            do {
                let fetched = try await store.models()
                if !Task.isCancelled { modelsCache = fetched }
            } catch APIError.notFound {
                // Older server without /models: keep nil so SwitchHelper uses fallback efforts.
            } catch {
                // Transient offline or server error: keep previous cache or fallback efforts.
            }
        }
        .task(id: banner) {
            guard banner != nil else { return }
            try? await Task.sleep(for: .seconds(4))
            if !Task.isCancelled { banner = nil }
        }
        .task(id: model.starting) {
            startStuck = false
            guard model.starting else { return }
            try? await Task.sleep(for: .seconds(20))
            if !Task.isCancelled { startStuck = true }
        }
        .environment(\.sessionLinks, sessionLinks)
        // Links in Claude's replies: session chips open that session, http/https open in Safari, anything else does nothing.
        .environment(\.openURL, OpenURLAction { url in
            if let target = SessionLinks.sessionName(from: url) {
                onResumed(target)
                return .handled
            }
            return Inline.safe(url) ? .systemAction : .discarded
        })
    }

    private var sessionLinks: [String: String] {
        Dictionary(
            store.sessions.filter { !$0.isCoordinator }.map { ($0.name, $0.title.isEmpty ? $0.name : $0.title) },
            uniquingKeysWith: { a, _ in a }
        )
    }

    /// The messages, folded steps, helper agent cards, turn footers, changed-file strips, and model-change
    /// dividers; the newest reply unfolded, the "since you left" line above the first new one; and the working
    /// row where it isn't pinned.
    @ViewBuilder private var messages: some View {
        let layout = model.layout
        let jobsById = Dictionary((model.session?.jobs ?? []).map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })
        ForEach(layout.rows) { row in
            VStack(alignment: .leading, spacing: 10) {
                if let day = layout.dayBefore[row.id] {
                    DayDivider(label: day)
                }
                if let change = layout.turns.modelBefore[row.id] {
                    ModelChangeDivider(change: change)
                }
                if let since, row.contains(messageId: since) {
                    SinceYouLeftLine()
                }
                switch row {
                case .message(let message):
                    MessageRow(message: message, fold: message.id != layout.newestId, runs: runs(for: message))
                        .modifier(BeingRead(reading: Speaker.shared.speakingId == message.id))
                case .steps(_, let tools):
                    StepsFoldRow(tools: tools)
                case .agent(let message):
                    AgentCardView(message: message, job: message.agent?.id.flatMap { jobsById[$0] })
                }
                if let files = layout.turns.filesAfter[row.id] {
                    ChangedFilesStrip(files: files)
                }
                if let footer = layout.turns.footerAfter[row.id] {
                    TurnFooterView(footer: footer)
                }
            }
        }
        LiveDraftRow(model: model)
        if !typable { workingRow }
    }

    /// Over the top of the chat: Reconnecting bar and compact opaque chips for sibling overlap or heads-ups.
    @ViewBuilder private var top: some View {
        let overlap = model.ended
            ? nil
            : OverlapText.banner(model.session?.overlaps, dismissedSignature: store.dismissedOverlaps[model.name])
        let ping = model.ended
            ? nil
            : PingText.banner(
                model.session?.pings,
                dismissed: dismissedPings,
                liveSessions: Set(store.sessions.map(\.name))
            )
        VStack(spacing: 0) {
            if model.reconnecting && !model.ended {
                ReconnectingBar(retryAt: model.retryAt) { model.reconnectNow() }
            }
            SessionStatusChipsBar(
                overlap: overlap,
                onSwitchOverlap: overlap.map { b in { onResumed(b.target) } },
                onDismissOverlap: overlap.map { b in { store.dismissedOverlaps[model.name] = b.signature } },
                ping: ping,
                onSwitchPing: ping.map { p in { onResumed(p.ping.from) } },
                onDismissPing: ping.map { p in { dismissPing(p.ping.id) } }
            )
        }
    }

    private func dismissPing(_ id: String) {
        guard store.api != nil else {
            model.lastError = Store.words(for: APIError.offline)
            return
        }
        dismissedPings.insert(id)
        Task {
            do {
                try await store.dismissPing(id: id)
            } catch APIError.notFound {
                // Already pruned on server: keep dismissed locally.
            } catch APIError.server(let message) where message == "no such ping" {
                // Already pruned on server: keep dismissed locally.
            } catch {
                dismissedPings.remove(id)
                model.lastError = Store.words(for: error)
            }
        }
    }

    /// What sits under the chat: the end of it, a pointer to the Mac, or the prompt and the input box.
    @ViewBuilder private var controls: some View {
        if model.ended {
            VStack(spacing: 8) {
                Text("Session ended").font(.headline)
                if model.canResume {
                    Button("Resume") { Task { await resume() } }
                        .buttonStyle(.borderedProminent)
                        .foregroundStyle(Color(.systemBackground))
                        .disabled(resuming)
                }
                errorLine
            }
        } else if model.noChat {
            Text("This server's blimpd can't show chats yet. Update it (see the README).").foregroundStyle(.secondary)
        } else if model.starting && startStuck {
            Text("\(agent) hasn't started. It may be waiting on a screen only the Mac can answer, like trusting this folder or signing in. Open it on the Mac.")
                .foregroundStyle(.secondary)
        } else if model.starting {
            ProgressView()
        } else if model.macOnly {
            Text("Open on Mac to use this session").foregroundStyle(.secondary)
        } else {
            VStack(alignment: .leading, spacing: 8) {
                if let prompt = model.prompt {
                    PromptBar(prompt: prompt, busy: model.answering || model.answered || model.stopping,
                              highlight: guess?.prompt == prompt ? guess?.pick : nil,
                              maxHeight: max(320, screenHeight * 0.6),
                              sending: model.answering, answered: model.answered, folder: model.session?.git?.cwd, agent: agent, onDeny: { text, shown in await RowActions.deny(name: model.name, shown, text, api: store.api) },
                              onDismiss: prompt.kind == .trust ? nil : { Task { await model.dismiss(prompt) } }) { pick, shown in
                        guess = nil
                        Task { await model.answer(pick, to: shown) }
                    } onAnswers: { draft, shown in
                        Task { await model.answer(draft, to: shown) }
                    }
                    Divider()
                } else if model.waitingUnknown {
                    Text("\(agent) is waiting. Open it on the Mac to answer.").font(.callout).foregroundStyle(.secondary)
                    Divider()
                }
                workingRow
                if !model.queued.isEmpty {
                    QueuedStrip(messages: model.queued, busy: model.unqueuing) {
                        Task { await model.unqueue() }
                    }
                }
                chip
                if model.session.flatMap(HandoffText.words) == "Writing handoff" {
                    Text("Writing handoff…").font(.caption).foregroundStyle(.secondary)
                }
                if listener.preparing {
                    Text("Getting speech ready…").font(.caption).foregroundStyle(.secondary)
                } else if let voiceNote {
                    Text(voiceNote).font(.caption).foregroundStyle(.secondary)
                }
                errorLine
                let runningJobs = (model.session?.jobs ?? []).filter { $0.status == .running }
                if !runningJobs.isEmpty {
                    RunningJobsStrip(jobs: runningJobs)
                }
                if let switchView = model.session?.switchView {
                    SwitchStatusBar(
                        switchView: switchView,
                        busy: switchBusy,
                        onRetry: { retrySwitch(switchView) },
                        onCancel: { cancelSwitch() }
                    )
                }
                let canSwitch = model.session?.canSwitchModel == true
                let showEffort = canSwitch && (model.session.map { SwitchHelper.harness(for: $0) != "glm" } ?? false)
                let effortOptions = model.session.map {
                    SwitchHelper.effortOptions(response: modelsCache, session: $0, label: activeModelLabel ?? "")
                } ?? []
                let meta = ComposerMetaLine(
                    model: activeModelLabel ?? (canSwitch ? model.session?.agentName : nil),
                    effort: canSwitch ? activeEffort : model.effort,
                    cost: model.cost,
                    canSwitch: canSwitch,
                    switching: model.session?.isSwitching == true,
                    showEffort: showEffort,
                    effortOptions: effortOptions,
                    disabledReason: switchDisabledReason,
                    onTapModel: canSwitch ? { showModelPicker = true } : nil,
                    onPickEffort: canSwitch ? { level in pickEffort(level) } : nil
                )
                InputBar(
                    text: $draft, sending: model.sendingText || model.redirecting || sendingFiles, listening: micOn || micStopping, onSend: send,
                    onMicDown: micDown, onMicUp: micUp,
                    placeholder: "Message \(agent)",
                    chips: ReplyChips.row(after: model.log.shown, draft: draft, asking: model.prompt != nil || model.waitingUnknown),
                    onChip: { chip in
                        guard model.session?.isSwitching != true else { return }
                        Task { _ = await model.send(chip) }
                    },
                    attachments: model.attachments,
                    mentionDir: runFolder,
                    mentionSessions: Channels.workspaceSessions(store.sessions, workspace: workspaceDir),
                    currentSession: model.name,
                    fetchFiles: { dir in await store.files(root: dir) },
                    disabled: model.session?.isSwitching == true,
                    commands: sessionCommands,
                    shellMode: $shellMode,
                    meta: meta,
                    channelMode: false)
            }
        }
    }

    private var activeModelLabel: String? {
        if let text = model.session?.pill?.text, !text.isEmpty { return text }
        return model.session?.model.map(ChatFormat.modelName)
    }

    private var activeEffort: String? {
        guard let session = model.session else { return nil }
        if SwitchHelper.harness(for: session) == "glm" { return nil }
        let raw = (model.effort ?? session.effort)?.trimmingCharacters(in: .whitespacesAndNewlines)
        return raw?.isEmpty == false ? raw : nil
    }

    private var switchDisabledReason: String? {
        guard let session = model.session else { return nil }
        if session.isSwitching || switchBusy { return "Switching models…" }
        if session.state == .working { return "Wait for the reply to finish" }
        if session.prompt != nil || session.state == .waiting { return "Answer the prompt first" }
        return nil
    }

    private func pickEffort(_ level: String) {
        guard let session = model.session, !switchBusy else { return }
        let current = activeEffort?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let target = level.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if current == target { return }
        switchBusy = true
        model.lastError = nil
        Task {
            defer { switchBusy = false }
            do {
                _ = try await store.switchSession(
                    name: session.name,
                    kind: session.kind,
                    model: nil,
                    effort: level,
                    currentEffort: activeEffort,
                    skipHandoff: nil
                )
            } catch APIError.notFound {
                model.lastError = "Update the server to switch effort."
            } catch {
                model.lastError = Store.words(for: error)
            }
        }
    }

    private func retrySwitch(_ sw: SwitchView) {
        guard !switchBusy else { return }
        switchBusy = true
        model.lastError = nil
        Task {
            defer { switchBusy = false }
            do {
                _ = try await store.switchSession(
                    name: model.name,
                    kind: sw.targetKind,
                    model: sw.targetModel,
                    effort: sw.targetEffort,
                    currentEffort: activeEffort,
                    skipHandoff: sw.mode == "handoff" ? true : nil
                )
            } catch APIError.notFound {
                model.lastError = "Update the server to switch models."
            } catch {
                model.lastError = Store.words(for: error)
            }
        }
    }

    private func cancelSwitch() {
        guard !switchBusy else { return }
        switchBusy = true
        model.lastError = nil
        Task {
            defer { switchBusy = false }
            do {
                try await store.cancelSwitch(name: model.name)
            } catch APIError.notFound {
                model.lastError = "Update the server to cancel switching."
            } catch {
                model.lastError = Store.words(for: error)
            }
        }
    }

    /// The working row: while Claude works, or waits on something only the Mac can answer.
    private var showsWorking: Bool { model.working || (typable && model.waitingUnknown) }
    /// The input box shows (controls' last case), and so does Stop on the working row.
    private var typable: Bool { !model.ended && !model.noChat && !model.starting && !model.macOnly }

    private var agent: String { model.agentName }
    /// A chat-capable session runs in it and the phone can type into it: Stop, Run.
    private var canAct: Bool { typable && model.session?.isChatCapable == true }
    /// Continue in New Session / cross-model handoff (any non-worker agent session with a conversation).
    private var canHandoff: Bool { typable && model.session?.supportsHandoff == true }

    /// In the scroll where the phone can't type into the session (no Stop); pinned above the box where it can.
    @ViewBuilder private var workingRow: some View {
        if showsWorking {
            let onStop: (() -> Void)? = canAct ? { Task { await model.stop() } } : nil
            let redirect = canAct && model.working && !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            let onRedirect: (() -> Void)? = redirect ? { stopAndSend() } : nil
            WorkingRow(waiting: !model.working, step: model.log.latestStep, stopping: model.stopping || model.redirecting,
                       onStop: onStop, onStopAndSend: onRedirect)
        }
    }

    /// Where to go next: the session a handoff started, or after an answer here, the next one in this project
    /// waiting on you.
    @ViewBuilder private var chip: some View {
        if let s = model.session, s.handoff?.state == .started, let child = s.handoff?.child, s.state != .working {
            ChipButton(words: "Handed off. Open the new session", id: "openHandoff") { onResumed(child) }
        } else if model.answeredHere, model.prompt == nil, let dir = model.session?.dir,
                  let next = NextWaiting.after(model.name, in: store.sessions, dir: dir) {
            ChipButton(words: next.words, id: "nextWaiting") { onResumed(next.session.name) }
        }
    }

    /// Run for Claude's latest reply, where Claude runs and the phone can type to it.
    private func runs(for message: ChatMessage) -> RunContext? {
        guard canAct, let offered = RunStatus.offers(message, in: model.session) else { return nil }
        return RunContext(offered: offered, chat: model) { confirming = RunConfirm(command: $0) }
    }

    /// Where blimpd runs a command: the folder of Claude's latest line, else the session's.
    private var runFolder: String { model.session?.git?.cwd ?? model.session?.dir ?? model.folder }
    private var workspaceDir: String { model.session?.canonicalWorkspace ?? model.folder }
    private var commandsKey: String { "\(model.name):\(model.session?.harness ?? ""):\(runFolder)" }

    /// This visit's first history: at "since you left" (and New, to jump to the end) when there's one, else the end.
    private func place(_ proxy: ScrollViewProxy) {
        placed = true
        let line = SinceYouLeft.first(model.log.shown, lastShown: model.visitFrom, unread: model.unreadAtOpen)
        since = line
        defer { returned = false }
        if line == nil, returned {
            // Back with nothing new: where it was (the lock keeps the chat, scrolled as you left it), or the end.
            if atBottom { Task { @MainActor in proxy.scrollTo(Self.bottom, anchor: .bottom) } }
            return
        }
        atBottom = line == nil
        unseen = line != nil
        Task { @MainActor in
            if let line {
                proxy.scrollTo(line, anchor: .top)
                unseen = true
            } else {
                proxy.scrollTo(Self.bottom, anchor: .bottom)
            }
        }
    }

    /// Back to this chat from the background or the lock: a new visit from when it was last on screen, so the
    /// reconnect's history (or, with the link still up, the messages there) places it again ("since you left").
    private func cameBack() {
        let last = ChatModel.lastShown(model.name)
        ChatModel.markShown(model.name)
        model.newVisit(from: last)
        placed = false
        returned = true
        since = nil
        model.reconnectNow()
    }

    private func hideKeyboard() {
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
    }

    @ViewBuilder private var errorLine: some View {
        if let error = model.lastError {
            Text(error).font(.caption).foregroundStyle(.red)
        }
    }

    /// Stop and send: the same, after Esc.
    private func stopAndSend() {
        guard model.session?.isSwitching != true else { return }
        if shellMode {
            guard let payload = ChatCommands.shellPayload(for: draft) else { return }
            let raw = draft
            Task {
                if await model.stopAndSend(payload) {
                    if draft.hasPrefix(raw) { draft.removeFirst(raw.count) }
                    shellMode = false
                }
            }
            return
        }
        let text = draft
        Task {
            if await model.stopAndSend(text), draft.hasPrefix(text) {
                draft.removeFirst(text.count)
            }
        }
    }

    /// The box clears only once blimpd has the text; anything typed meanwhile stays.
    /// The box's words with the files picked for them. Files still uploading are waited for first; if one failed,
    /// nothing is sent (the row says why). The words and the files go once blimpd has the message.
    private func send() {
        guard !sendingFiles, model.session?.isSwitching != true else { return }
        if shellMode {
            guard let payload = ChatCommands.shellPayload(for: draft) else { return }
            let raw = draft
            Task {
                if await model.send(payload, files: []) {
                    if draft.hasPrefix(raw) { draft.removeFirst(raw.count) }
                    shellMode = false
                }
            }
            return
        }
        let text = draft
        sendingFiles = !model.attachments.isEmpty
        Task {
            defer { sendingFiles = false }
            guard let files = await model.attachments.paths() else { return }
            if await model.send(text, files: files) {
                if draft.hasPrefix(text) { draft.removeFirst(text.count) }
                model.attachments.sent(files)
            }
        }
    }

    // MARK: - Voice

    private static let promptId = "prompt"
    private var readAloudKey: String { "readAloud.\(model.name)" }

    private func appeared() {
        onScreen = true
        openedLocked = lock.locked
        store.refreshKinds()
        readAloud = UserDefaults.standard.bool(forKey: readAloudKey)
        if let prompt = model.prompt { promptsSeen.append(prompt) }
        lastStates = Dictionary(store.sessions.map { ($0.name, $0.state) }, uniquingKeysWith: { a, _ in a })
        let key = readAloudKey
        model.onReply = { message in
            guard UserDefaults.standard.bool(forKey: key) else { return }
            Speaker.shared.say(SpokenText.from(markdown: message.text ?? ""), id: message.id)
        }
        model.onUnqueued = { text in
            if draft.isEmpty && sessionCommands.bang, let rest = ChatCommands.stripShellPrefix(text) {
                shellMode = true
                draft = rest
            } else {
                draft = draft.isEmpty ? text : draft + "\n" + text
            }
        }
    }

    /// Only the session on screen speaks or listens. Gone while you can see it: on screen until now. Not when
    /// the lock takes its place (or it goes with the app in the background): the time it went to the background
    /// stays the last time it was on screen.
    private func disappeared() {
        onScreen = false
        if scenePhase == .active, !lock.locked { ChatModel.markShown(model.name) }
        model.onReply = nil
        model.onUnqueued = nil
        Speaker.shared.stop()
        if micOn { micUp(.keep) }
    }

    private func setReadAloud(_ on: Bool) {
        readAloud = on
        UserDefaults.standard.set(on, forKey: readAloudKey)
        if !on { Speaker.shared.stop() }
    }

    private var vocabulary: [String] {
        [model.folder] + store.sessions.flatMap { [$0.title, URL(fileURLWithPath: $0.dir).lastPathComponent] }
    }

    private func micDown() {
        guard !micOn, !micStopping, model.session?.isSwitching != true else { return }
        Speaker.shared.hushed = true
        voiceNote = nil
        guess = nil
        micOn = true
        micRound += 1
        let round = micRound
        micBase = draft
        if let p = model.prompt, p.singleChoice { micPrompt = p } else { micPrompt = nil }
        let words = vocabulary
        Task {
            do {
                try await listener.start(vocabulary: words)
            } catch is CancellationError {
                // let go before it was ready
            } catch {
                // The note shows even if the press already ended (the first denial comes after the alert).
                voiceNote = (error as? ListenError) == .denied
                    ? "Turn on Microphone and Speech Recognition for blimp in Settings > Apps > blimp."
                    : "This iPhone can't listen right now."
                guard micOn, round == micRound else { return }
                micOn = false
                Speaker.shared.hushed = false
                draft = micBase
            }
        }
    }

    private func micUp(_ release: MicRelease) {
        guard micOn else { return }
        micOn = false
        let base = micBase
        let asked = micPrompt
        micPrompt = nil
        micStopping = true
        Task {
            let heard = await listener.stop()
            micStopping = false
            Speaker.shared.hushed = false
            let words = Self.joined(base, heard)
            if release == .keep {
                draft = words
            } else if let now = model.prompt, now.at != asked?.at {
                // Claude asked something that isn't what the words answer (it came up while listening, or
                // the phone can't answer it): typing now would land on its prompt. Keep the words, send nothing.
                draft = words
                if !heard.isEmpty { voiceNote = "\(agent) asked something. Nothing was sent." }
            } else if let asked {
                draft = base
                if !heard.isEmpty { answerByVoice(heard, to: asked) }
            } else {
                draft = words  // to read before Send: letting go never sends
            }
        }
    }

    /// Only a clear match is sent, and never for a risky command. A guess is marked and waits for a tap;
    /// anything else asks again.
    /// The words are matched against the choices as they were when the mic started, and only while
    /// the prompt is still exactly that (the options can change under the same wait).
    private func answerByVoice(_ heard: String, to asked: Prompt) {
        guard model.prompt == asked else {
            voiceNote = "The question changed. Nothing was sent."
            return
        }
        switch VoiceAnswer.match(heard, choices: asked.choices).needingTap(risky: asked.risky == true) {
        case .clear(let pick):
            Task { await model.answer(pick, to: asked) }
        case .guess(let pick):
            guess = Guess(prompt: asked, pick: pick)
        case .none:
            voiceNote = "Didn't catch which one. Tap a button or try again."
        }
    }

    private static func joined(_ base: String, _ heard: String) -> String {
        guard !base.isEmpty, !heard.isEmpty else { return base + heard }
        return base.last!.isWhitespace ? base + heard : base + " " + heard
    }

    /// Another session newly waiting or finished, while this screen is up and the app is open (not under the
    /// lock cover): a banner and a sound.
    private func noticeOthers(_ sessions: [Session]) {
        var next: [String: SessionState] = [:]
        for s in sessions where s.name != model.name {
            next[s.name] = s.state
            guard onScreen, scenePhase == .active, !covered, let before = lastStates[s.name], before != s.state else { continue }
            switch s.state {
            case .waiting: show(Banner(name: s.name, text: "\(s.title) is waiting", waiting: true))
            case .done: show(Banner(name: s.name, text: "\(s.title) finished", waiting: false))
            case .working, .unknown: break
            }
        }
        lastStates = next
    }

    private func show(_ b: Banner) {
        banner = b
        AudioServicesPlaySystemSound(1007)
    }

    private func resume() async {
        resuming = true
        defer { resuming = false }
        if let name = await model.resume() { onResumed(name) }
    }
}

/// Streaming draft preview isolated in its own View so `ChatContent` does not observe `model.liveDraft`.
private struct LiveDraftRow: View {
    let model: ChatModel

    var body: some View {
        if !model.liveDraft.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                Text(model.liveDraft)
                    .font(.callout)
                    .foregroundStyle(.primary.opacity(0.85))
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text("Writing…")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            .accessibilityIdentifier("message.draft")
        }
    }
}

/// Auto-scrolls on live draft updates while at the bottom, without causing `ChatContent` to observe `liveDraft`.
private struct LiveDraftScrollObserver: View {
    let model: ChatModel
    let atBottom: Bool
    let proxy: ScrollViewProxy
    let bottomId: String

    var body: some View {
        Color.clear
            .allowsHitTesting(false)
            .accessibilityHidden(true)
            .onChange(of: model.liveDraft) { _, text in
                if !text.isEmpty, atBottom { proxy.scrollTo(bottomId, anchor: .bottom) }
            }
    }
}

/// Empty-state overlay isolated so `ChatContent` does not observe `model.liveDraft`.
private struct EmptyChatOverlay: View {
    let model: ChatModel
    let showsWorking: Bool

    var body: some View {
        if model.log.shown.isEmpty && model.liveDraft.isEmpty && !showsWorking && !model.ended && !model.macOnly && !model.noChat && !model.starting {
            if !model.loaded {
                ProgressView()
            } else {
                Text("No messages yet.").foregroundStyle(.secondary)
            }
        }
    }
}

/// Quiet centered date divider above the first message of a calendar day.
private struct DayDivider: View {
    let label: String

    var body: some View {
        HStack(spacing: 8) {
            Rectangle().fill(.quaternary).frame(height: 1)
            Text(label)
                .font(.caption2.weight(.medium))
                .foregroundStyle(.tertiary)
                .fixedSize()
            Rectangle().fill(.quaternary).frame(height: 1)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 2)
        .accessibilityIdentifier("dayDivider")
    }
}

/// A one-line way to another session, above the box.
private struct ChipButton: View {
    let words: String
    let id: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 6) {
                Text(words).lineLimit(1)
                Image(systemName: "chevron.right").font(.caption2)
            }
            .font(.footnote.weight(.semibold))
        }
        .buttonStyle(.bordered)
        .buttonBorderShape(.capsule)
        .controlSize(.small)
        .accessibilityIdentifier(id)
    }
}

private struct ReconnectingBar: View {
    let retryAt: Date?
    let onTryNow: () -> Void

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            let secs = retryAt.map { Int($0.timeIntervalSince(context.date).rounded(.up)) } ?? 0
            HStack(spacing: 8) {
                Text("Reconnecting…")
                    .font(.footnote)
                if secs > 0 {
                    Text("Trying again in \(secs)s")
                        .font(.footnote.monospacedDigit())
                        .foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
                Button("Try now", action: onTryNow)
                    .font(.footnote.weight(.semibold))
                    .buttonStyle(.borderless)
                    .accessibilityIdentifier("reconnectTryNow")
            }
            .padding(.horizontal)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity)
            .background(Brand.sidebar)
            .overlay(alignment: .bottom) { Divider() }
        }
    }
}

/// Messages held queued while the agent finishes its current reply; Edit pulls them back into the input box.
private struct QueuedStrip: View {
    let messages: [String]
    let busy: Bool
    let onEdit: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Image(systemName: "clock")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Text("Queued, sends when this reply ends")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                Spacer(minLength: 0)
                Button("Edit", action: onEdit)
                    .font(.caption.weight(.semibold))
                    .buttonStyle(.borderless)
                    .disabled(busy)
                    .accessibilityIdentifier("unqueueButton")
            }
            ForEach(Array(messages.enumerated()), id: \.offset) { _, text in
                Text(text)
                    .font(.footnote)
                    .foregroundStyle(.primary)
                    .lineLimit(3)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(.quaternary.opacity(0.6), in: RoundedRectangle(cornerRadius: 8))
                    .overlay(
                        RoundedRectangle(cornerRadius: 8)
                            .strokeBorder(.tertiary, style: StrokeStyle(lineWidth: 1, dash: [4, 3]))
                    )
            }
        }
        .accessibilityIdentifier("queuedStrip")
    }
}

/// Active background jobs running for this session, with live elapsed duration.
private struct RunningJobsStrip: View {
    let jobs: [Job]

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            let now = context.date.timeIntervalSince1970 * 1000
            VStack(alignment: .leading, spacing: 6) {
                ForEach(jobs) { job in
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            ProgressView().controlSize(.mini)
                            Text(JobsText.kindWord(job.kind))
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.secondary)
                            Text(job.label)
                                .font(.caption)
                                .lineLimit(1)
                            Spacer(minLength: 0)
                            Text(JobsText.duration(now - job.startedAt))
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(.secondary)
                        }
                        if let line = job.lastLine, !line.isEmpty {
                            Text(line)
                                .font(.system(.caption2, design: .monospaced))
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                                .truncationMode(.tail)
                        }
                    }
                }
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(.quaternary.opacity(0.5), in: RoundedRectangle(cornerRadius: 8))
        }
        .accessibilityIdentifier("runningJobsStrip")
    }
}

private struct SeenKey: Equatable {
    let conversation: String?
    let unread: Bool
    let looking: Bool
}

private struct ModelsKey: Equatable {
    let canSwitch: Bool
    let harness: String?
    let model: String?
    let online: Bool
}

/// A spoken answer's guess, for the prompt it was heard for: shown only while that prompt is.
private struct Guess: Equatable {
    let prompt: Prompt
    let pick: Int
}

private struct Banner: Equatable, Hashable {
    let name: String
    let text: String
    let waiting: Bool
}

/// Slides in at the top as a crisp opaque notification pill; a tap opens that session.
private struct BannerView: View {
    let banner: Banner
    let onTap: () -> Void

    var body: some View {
        Button(action: onTap) {
            HStack(spacing: 8) {
                if banner.waiting { Circle().fill(Brand.waiting).frame(width: 8, height: 8) }
                Text(banner.text).font(.subheadline.weight(.semibold)).foregroundStyle(.primary).lineLimit(1)
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").font(.caption).foregroundStyle(.tertiary)
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(Brand.panel, in: Capsule())
            .overlay {
                Capsule().strokeBorder(Color(.separator).opacity(0.6), lineWidth: 0.5)
            }
            .shadow(color: .black.opacity(0.22), radius: 8, y: 3)
        }
        .buttonStyle(.plain)
        .padding(.horizontal)
        .padding(.top, 6)
    }
}

/// The reply being read aloud is marked; a tap on it stops the reading.
private struct BeingRead: ViewModifier {
    let reading: Bool

    func body(content: Content) -> some View {
        if reading {
            content
                .background(Color.accentColor.opacity(0.08), in: RoundedRectangle(cornerRadius: 12).inset(by: -6))
                .overlay(alignment: .topTrailing) {
                    Image(systemName: "speaker.wave.2.fill").font(.caption).foregroundStyle(.secondary).offset(x: 4, y: -4)
                }
                .contentShape(Rectangle())
                .onTapGesture { Speaker.shared.stop() }
                .accessibilityHint("Being read aloud. Tap to stop.")
        } else {
            content
        }
    }
}
