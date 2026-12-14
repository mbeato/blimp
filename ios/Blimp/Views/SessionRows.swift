// Small pieces shared by the chat screen, the inbox and the drawer: a row's mark, its swipe and press-and-hold actions,
// "2 min. ago", the "end it?" question, a plain-words alert.
import BlimpKit
import SwiftUI

/// A row's mark: Claude asks you something (an amber question mark), a reply you haven't seen (a blue dot),
/// working (a spinner), or nothing.
struct MarkView: View {
    let mark: Mark

    var body: some View {
        Group {
            switch mark {
            case .asking:
                Image(systemName: "questionmark").font(.caption.weight(.heavy)).foregroundStyle(Brand.waiting)
                    .accessibilityLabel("Asking you something")
            case .unread:
                Circle().fill(.blue).frame(width: 9, height: 9).accessibilityLabel("New reply")
            case .working: ProgressView().controlSize(.small)
            case .none: Color.clear
            }
        }
        .frame(width: 14, height: 14)
        .frame(width: 20)
    }
}

/// A row's actions without opening it, as a swipe from `edge` and in its press-and-hold menu (which also says its
/// branch): Stop while Claude works, Mark read, Continue in new session, End (after a question); a past
/// conversation's Resume, with no first message.
struct RowMenu: ViewModifier {
    let item: DrawerRow.Item
    /// The inbox swipes from the right; the drawer from the left, as a swipe left closes it.
    let edge: HorizontalEdge
    let actions: RowActions
    /// Opens a session: the one Resume started.
    let onOpen: (String) -> Void
    var onTogglePin: ((DrawerRow.Item) -> Void)? = nil
    var onMoveChannel: ((DrawerRow.Item) -> Void)? = nil
    @Environment(Store.self) private var store

    func body(content: Content) -> some View {
        content
            .swipeActions(edge: edge, allowsFullSwipe: false) { swipe }
            .contextMenu { menu }
    }

    @ViewBuilder private var swipe: some View {
        switch item {
        case .running(let s):
            if s.state == .working && s.isChatCapable { stop(s) }
            if s.unread == true, let id = s.sessionId { markRead(id) }
            if canManageChannel {
                pinSwipe
                if let onMoveChannel {
                    Button("Move", systemImage: "arrow.right.square") { onMoveChannel(item) }
                        .tint(.indigo)
                }
            }
            Button("End", systemImage: "xmark.circle") { actions.pendingEnd = s }
                .tint(.gray)
        case .past(let c):
            resume(c)
            if c.unread == true { markRead(c.sessionId) }
            if canManageChannel {
                pinSwipe
                if let onMoveChannel {
                    Button("Move", systemImage: "arrow.right.square") { onMoveChannel(item) }
                        .tint(.indigo)
                }
            }
        }
    }

    @ViewBuilder private var menu: some View {
        switch item {
        case .running(let s):
            ForEach(notes(s), id: \.self) { Text($0) }
            if canManageChannel {
                channelMenuItems
                Divider()
            }
            if s.state == .working && s.isChatCapable { stop(s) }
            if s.unread == true, let id = s.sessionId { markRead(id) }
            if s.supportsHandoff {
                let writing = s.handoff?.state == .writing
                Button("Continue in new session", systemImage: "arrow.turn.down.right") {
                    Task { await actions.handoff(s, api: store.api) }
                }
                .disabled(writing)
                let targets = HandoffTargets.available(kinds: store.availableKinds, currentKind: s.kind)
                if !targets.isEmpty {
                    Menu("Hand off to…", systemImage: "arrow.triangle.branch") {
                        ForEach(targets) { target in
                            Button(target.label) {
                                Task { await actions.handoff(s, kind: target.id, api: store.api) }
                            }
                            .disabled(writing)
                        }
                    }
                }
            }
            MarkerMenu(
                current: s.marker,
                onSet: { store.setMarker(key: s.markerKey, marker: $0) },
                onClear: { store.clearMarker(key: s.markerKey) }
            )
            Button("End session", systemImage: "xmark.circle", role: .destructive) { actions.pendingEnd = s }
        case .past(let c):
            if canManageChannel {
                channelMenuItems
                Divider()
            }
            resume(c)
            if c.unread == true { markRead(c.sessionId) }
            MarkerMenu(
                current: c.marker,
                onSet: { store.setMarker(key: c.sessionId, marker: $0) },
                onClear: { store.clearMarker(key: c.sessionId) }
            )
        }
    }

    private var threadWorkspace: String? {
        switch item {
        case .running(let s): s.canonicalWorkspace
        case .past: store.dir
        }
    }

    private var canManageChannel: Bool {
        guard store.channels != nil, threadWorkspace != nil else { return false }
        switch item {
        case .running(let s): return s.assistant != true && !s.isCoordinator
        case .past: return true
        }
    }

    private var isPinned: Bool {
        guard let ws = threadWorkspace else { return false }
        switch item {
        case .running(let s): return Channels.sessionPinned(s, state: store.channels, workspace: ws)
        case .past(let c): return Channels.convPinned(c, state: store.channels, workspace: ws)
        }
    }

    private var currentChannelId: String {
        guard let ws = threadWorkspace else { return Channels.generalId }
        switch item {
        case .running(let s): return Channels.sessionChannelId(s, state: store.channels, workspace: ws)
        case .past(let c): return Channels.convChannelId(c, state: store.channels, workspace: ws)
        }
    }

    private var pinSwipe: some View {
        Button(isPinned ? "Unpin" : "Pin", systemImage: isPinned ? "pin.slash" : "pin") {
            triggerPin()
        }
        .tint(.orange)
    }

    @ViewBuilder
    private var channelMenuItems: some View {
        Button(isPinned ? "Unpin" : "Pin", systemImage: isPinned ? "pin.slash" : "pin") {
            triggerPin()
        }
        if let onMoveChannel {
            Button("Move to channel…", systemImage: "arrow.right.square") {
                onMoveChannel(item)
            }
        } else if let ws = threadWorkspace {
            let channels = Channels.channelsForWorkspace(store.channels, workspace: ws)
            let currentId = currentChannelId
            Menu("Move to channel…", systemImage: "arrow.right.square") {
                ForEach(channels) { ch in
                    Button {
                        if ch.id != currentId { moveDirectly(to: ch.id) }
                    } label: {
                        if ch.id == currentId {
                            Label("#\(ch.name)", systemImage: "checkmark")
                        } else {
                            Text("#\(ch.name)")
                        }
                    }
                }
            }
        }
    }

    private func triggerPin() {
        if let onTogglePin {
            onTogglePin(item)
            return
        }
        guard let ws = threadWorkspace else { return }
        let key: String
        let chId: String
        let sessionName: String?
        switch item {
        case .running(let s):
            key = s.markerKey
            chId = Channels.sessionChannelId(s, state: store.channels, workspace: ws)
            sessionName = s.name
        case .past(let c):
            key = c.sessionId
            chId = Channels.convChannelId(c, state: store.channels, workspace: ws)
            sessionName = nil
        }
        let nextPinned = !isPinned
        Task {
            do {
                try await store.pinThread(
                    dir: ws,
                    key: key,
                    pinned: nextPinned,
                    channelId: chId,
                    sessionName: sessionName
                )
            } catch {
                actions.failure = Store.words(for: error)
            }
        }
    }

    private func moveDirectly(to targetChannelId: String) {
        guard let ws = threadWorkspace else { return }
        let key: String
        let sessionName: String?
        switch item {
        case .running(let s):
            key = s.markerKey
            sessionName = s.name
        case .past(let c):
            key = c.sessionId
            sessionName = nil
        }
        Task {
            do {
                try await store.bindThread(
                    dir: ws,
                    key: key,
                    channelId: targetChannelId,
                    sessionName: sessionName
                )
            } catch {
                actions.failure = Store.words(for: error)
            }
        }
    }

    /// Its branch, as a line at the top of the menu.
    private func notes(_ s: Session) -> [String] {
        let c = RowCaption(s, all: store.sessions, now: Date().timeIntervalSince1970 * 1000)
        return c.branch.map { [$0] } ?? []
    }

    private func stop(_ s: Session) -> some View {
        Button("Stop", systemImage: "stop.fill") { Task { await actions.stop(s, api: store.api) } }
            .tint(.red)
    }

    private func markRead(_ conversation: String) -> some View {
        Button("Mark read", systemImage: "envelope.open") { Task { await actions.markRead(conversation, api: store.api) } }
            .tint(.blue)
    }

    private func resume(_ c: Conversation) -> some View {
        Button("Resume", systemImage: "arrow.clockwise") {
            guard let dir = store.dir else { return }
            Task {
                if store.channels != nil {
                    let chId = Channels.convChannelId(c, state: store.channels, workspace: dir)
                    do {
                        let name = try await store.start(dir: dir, resume: c.sessionId, channelId: chId)
                        onOpen(name)
                    } catch {
                        actions.failure = "Couldn't resume it. " + Store.words(for: error)
                    }
                } else if let name = await actions.resume(c, dir: dir, store: store) {
                    onOpen(name)
                }
            }
        }
        .tint(.green)
    }
}

@MainActor private let relativeFormatter: RelativeDateTimeFormatter = {
    let f = RelativeDateTimeFormatter()
    f.unitsStyle = .short
    return f
}()

// Never reads "in 1 sec" if the phone's clock is a little behind the server's.
@MainActor func ago(ms: Double) -> String {
    let now = Date()
    let then = min(Date(timeIntervalSince1970: ms / 1000), now)
    return relativeFormatter.localizedString(for: then, relativeTo: now)
}

extension View {
    /// "End this session?" and the call itself; failures show in an alert.
    func endConfirmation(_ pending: Binding<Session?>, store: Store) -> some View {
        modifier(EndConfirmation(pending: pending, store: store))
    }

    func plainAlert(_ title: String, message: Binding<String?>) -> some View {
        alert(title, isPresented: Binding(get: { message.wrappedValue != nil }, set: { if !$0 { message.wrappedValue = nil } })) {
            Button("OK") {}
        } message: {
            Text(message.wrappedValue ?? "")
        }
    }
}

private struct EndConfirmation: ViewModifier {
    @Binding var pending: Session?
    let store: Store
    @State private var failure: String?

    func body(content: Content) -> some View {
        content
            .confirmationDialog(
                "End this session? \(pending?.agentName ?? "Claude")'s conversation is kept and can be resumed.",
                isPresented: Binding(get: { pending != nil }, set: { if !$0 { pending = nil } }),
                titleVisibility: .visible,
                presenting: pending
            ) { session in
                Button("End", role: .destructive) {
                    Task {
                        do { try await store.end(name: session.name) } catch { failure = Store.words(for: error) }
                    }
                }
                Button("Cancel", role: .cancel) { pending = nil }
            }
            .plainAlert("Couldn't end it", message: $failure)
    }
}
