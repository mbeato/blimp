// The drawer from the right: active sessions ("Desk") for the current workspace.
// A swipe left anywhere in a channel or chat pulls it out, following the finger (HomeView's `rightPull`);
// a swipe right anywhere on it or beside it pushes it back, and a tap beside it closes it.
import BlimpKit
import SwiftUI

struct ActiveSessionsDrawerView: View {
    @Binding var open: Bool
    /// How far a swipe left in the chat that's opening it has gone (HomeView, <= 0), nil while there's none.
    let pull: CGFloat?
    let dir: String
    let channel: Channel
    /// Currently open live session name (highlighted in the list), if any.
    let activeSessionName: String?
    let onOpenSession: (String) -> Void
    let onArchive: (Session) -> Void
    let onNewSession: () -> Void

    @Environment(Store.self) private var store
    @Environment(\.covered) private var covered
    @Environment(\.scenePhase) private var scenePhase
    @State private var scope: DeskScope = .all
    /// A swipe right that's pushing it back (>= 0), nil while there's none.
    @State private var push: CGFloat?
    /// Whether the swipe going on is sideways (decided once at its start), so scrolling the list never moves it.
    @State private var sideways: Bool?
    /// Segmented control bounds in global coordinates so dragging the picker thumb never closes the drawer.
    @State private var pickerFrame: CGRect = .zero

    private var workspaceChannels: [Channel] {
        Channels.channelsForWorkspace(store.channels, workspace: dir)
    }

    private var channelNamesById: [String: String] {
        Dictionary(workspaceChannels.map { ($0.id, $0.name) }, uniquingKeysWith: { a, _ in a })
    }

    private var hasMultipleChannels: Bool {
        workspaceChannels.count > 1
    }

    private var showChannelBadge: Bool {
        hasMultipleChannels && scope == .all
    }

    var body: some View {
        GeometryReader { geo in
            let width = min(geo.size.width * 0.84, 340)
            // How far out it is, 0 (closed) to width (open): where the finger has it while one moves it.
            let out = pull.map { min(width, max(0, -$0)) } ?? (open ? min(width, max(0, width - (push ?? 0))) : 0)
            let still = pull == nil && push == nil
            ZStack(alignment: .trailing) {
                // Closed, it isn't there at all, so VoiceOver and tests don't see off-screen rows.
                if open || pull != nil {
                    Color.black.opacity(0.3 * out / width)
                        .ignoresSafeArea()
                        .onTapGesture { open = false }
                        .accessibilityHidden(true)
                        .transition(.opacity)
                    panel
                        .frame(width: width)
                        .background(Brand.workspace.ignoresSafeArea())
                        .overlay(alignment: .leading) {
                            Divider()
                        }
                        .offset(x: width - out)
                        .transition(.move(edge: .trailing))
                }
            }
            .simultaneousGesture(closing(width: width), including: open ? .all : .none)
            .allowsHitTesting(open)
            .animation(.snappy, value: open)
            .animation(.snappy, value: still)
            .onChange(of: open) { _, _ in
                push = nil
                sideways = nil
            }
            .onChange(of: covered) { _, isCovered in
                if isCovered {
                    push = nil
                    sideways = nil
                }
            }
            .onChange(of: scenePhase) { _, phase in
                if phase != .active {
                    push = nil
                    sideways = nil
                }
            }
        }
    }

    private func closing(width: CGFloat) -> some Gesture {
        DragGesture(minimumDistance: 10, coordinateSpace: .global)
            .onChanged { v in
                if sideways == nil {
                    let onPicker = hasMultipleChannels && pickerFrame.contains(v.startLocation)
                    sideways = !onPicker && abs(v.translation.width) > abs(v.translation.height)
                }
                if sideways == true { push = max(0, v.translation.width) }
            }
            .onEnded { v in
                let wasSideways = sideways == true
                sideways = nil
                withAnimation(.snappy) {
                    if wasSideways {
                        // Let go past a third of the way, or flung right: it closes; else back open.
                        let close = v.translation.width > width / 3 || v.predictedEndTranslation.width > width * 0.6
                        if close { open = false }
                    }
                    push = nil
                }
            }
    }

    private var panel: some View {
        let groups = Channels.groupDeskSessions(
            store.sessions,
            state: store.channels,
            workspace: dir,
            scope: hasMultipleChannels ? scope : .all,
            activeChannelId: channel.id
        )
        return VStack(alignment: .leading, spacing: 0) {
            header(total: groups.total)
            if hasMultipleChannels {
                Picker("Scope", selection: $scope) {
                    Text("All").tag(DeskScope.all)
                    Text("#\(channel.name)").tag(DeskScope.channel)
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(Brand.sidebar)
                .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { pickerFrame = $0 }
                .accessibilityIdentifier("activeThreadsScope")
            }
            Divider()
            TimelineView(.everyMinute) { context in
                let nowMs = context.date.timeIntervalSince1970 * 1000
                if groups.total == 0 {
                    VStack(spacing: 10) {
                        Spacer()
                        Image(systemName: "text.bubble")
                            .font(.title2)
                            .foregroundStyle(.tertiary)
                        Text("No Active Sessions")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.secondary)
                        Text(hasMultipleChannels && scope == .channel
                            ? "No active sessions in #\(channel.name)."
                            : "No active sessions in \(Drawer.name(of: dir)).")
                            .font(.footnote)
                            .foregroundStyle(.tertiary)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal, 20)
                        Button {
                            open = false
                            onNewSession()
                        } label: {
                            Label("New session", systemImage: "square.and.pencil")
                                .font(.footnote.weight(.semibold))
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .padding(.top, 4)
                        Spacer()
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .accessibilityIdentifier("activeThreadsEmpty")
                } else {
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 14) {
                            if !groups.needsYou.isEmpty {
                                section(title: "Needs you", tint: Brand.waiting, items: groups.needsYou, now: nowMs)
                            }
                            if !groups.working.isEmpty {
                                section(title: "Working", tint: .secondary, items: groups.working, now: nowMs)
                            }
                            if !groups.ready.isEmpty {
                                section(title: "Ready", tint: .secondary, items: groups.ready, now: nowMs)
                            }
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 12)
                    }
                }
            }
        }
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.isModal)
        .accessibilityIdentifier("activeSessionsDrawer")
    }

    private func header(total: Int) -> some View {
        HStack(alignment: .center, spacing: 8) {
            VStack(alignment: .leading, spacing: 1) {
                HStack(spacing: 6) {
                    Text("Active Sessions")
                        .font(.headline)
                        .lineLimit(1)
                    if total > 0 {
                        Text("\(total)")
                            .font(.caption2.weight(.semibold).monospacedDigit())
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(Color(.tertiarySystemFill), in: Capsule())
                    }
                }
                Text(Drawer.name(of: dir))
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            Spacer(minLength: 4)
            Button {
                open = false
                onNewSession()
            } label: {
                Image(systemName: "square.and.pencil")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .frame(width: 30, height: 30)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("New session")
            .accessibilityIdentifier("rightDrawerNewSession")

            Button {
                open = false
            } label: {
                Image(systemName: "xmark")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .frame(width: 30, height: 30)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Close active sessions")
            .accessibilityIdentifier("activeThreadsDone")
        }
        .padding(.horizontal, 14)
        .padding(.top, 12)
        .padding(.bottom, 10)
        .background(Brand.sidebar)
    }

    private func section(title: String, tint: Color, items: [DeskSessionItem], now: Double) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(title.uppercased())
                .font(.caption2.weight(.semibold))
                .foregroundStyle(tint)
                .padding(.horizontal, 6)
            VStack(spacing: 4) {
                ForEach(items) { item in
                    activeRow(item: item, now: now)
                }
            }
        }
    }

    private func channelName(for id: String) -> String {
        channelNamesById[id] ?? id
    }

    private func detailText(for session: Session) -> String? {
        if session.state == .waiting {
            if let asked = Inbox.asked(session.prompt)?.trimmingCharacters(in: .whitespacesAndNewlines), !asked.isEmpty {
                return asked
            }
            if session.prompt?.kind == .trust {
                if let folder = session.prompt?.folder, !folder.isEmpty {
                    return "Trust \(Drawer.name(of: folder))?"
                }
                return "Trust folder?"
            }
            if let note = session.note?.text.trimmingCharacters(in: .whitespacesAndNewlines), !note.isEmpty {
                return note
            }
            if session.prompt != nil {
                return "Waiting on Mac"
            }
            return nil
        }
        if let note = session.note?.text.trimmingCharacters(in: .whitespacesAndNewlines), !note.isEmpty {
            return note
        }
        if let cmd = session.run?.command.trimmingCharacters(in: .whitespacesAndNewlines), !cmd.isEmpty {
            return cmd
        }
        return nil
    }

    private func activeRow(item: DeskSessionItem, now: Double) -> some View {
        let session = item.session
        let isSelected = activeSessionName == session.name
        let pill = ChannelThreadPillHelper.pill(for: session)
        let overlap = OverlapText.badgeLabel(session.overlaps)
        let detail = detailText(for: session)
        let branch = (session.work?.branch ?? session.git?.branch)?.trimmingCharacters(in: .whitespacesAndNewlines)

        return HStack(alignment: .top, spacing: 8) {
            Button {
                open = false
                onOpenSession(session.name)
            } label: {
                HStack(alignment: .top, spacing: 8) {
                    MarkView(mark: session.mark)
                        .padding(.top, 3)
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(alignment: .firstTextBaseline, spacing: 6) {
                            if let marker = session.marker {
                                MarkerBadge(marker: marker)
                            }
                            Text(item.title)
                                .font(.subheadline.weight(isSelected || session.unread == true ? .semibold : .regular))
                                .foregroundStyle(.primary)
                                .lineLimit(2)
                                .multilineTextAlignment(.leading)
                            Spacer(minLength: 4)
                            PillBadge(pill: pill)
                        }
                        if let detail {
                            Text(Inline.summary(detail))
                                .font(.caption)
                                .foregroundStyle(session.state == .waiting ? Brand.waiting : .secondary)
                                .lineLimit(1)
                        }
                        HStack(spacing: 6) {
                            if showChannelBadge {
                                Text("#\(channelName(for: item.channelId))")
                                    .font(.caption2.weight(.medium))
                                    .foregroundStyle(.secondary)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 2)
                                    .background(Brand.workspace, in: Capsule())
                                    .lineLimit(1)
                            }
                            if let branch, !branch.isEmpty {
                                Label(branch, systemImage: "arrow.triangle.branch")
                                    .font(.caption2)
                                    .foregroundStyle(.secondary)
                                    .lineLimit(1)
                            }
                            if let overlap {
                                OverlapBadge(label: overlap, isConflict: overlap == "Conflict")
                            }
                            Spacer(minLength: 4)
                            Text(InboxText.ago(item.updatedAt, now: now))
                                .font(.caption2)
                                .foregroundStyle(.tertiary)
                                .monospacedDigit()
                                .layoutPriority(1)
                        }
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("activeThreadRow-\(session.name)")

            Button {
                open = false
                onArchive(session)
            } label: {
                Image(systemName: "xmark")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .frame(width: 26, height: 26)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Archive \(item.title)")
            .accessibilityIdentifier("activeThreadArchive-\(session.name)")
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(isSelected ? Brand.selection : Brand.panel, in: RoundedRectangle(cornerRadius: 10))
        .contextMenu {
            Button {
                open = false
                onOpenSession(session.name)
            } label: {
                Label("Open session", systemImage: "bubble.left")
            }
            Button(role: .destructive) {
                open = false
                onArchive(session)
            } label: {
                Label("Archive session", systemImage: "xmark.circle")
            }
        }
    }
}
