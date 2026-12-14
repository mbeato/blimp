// Native SwiftUI sheets for channel top-bar and context-menu actions:
// ActiveThreadsSheet, PinnedThreadsSheet, MoveChannelSheet, and CoordinatorModelSheet.
import BlimpKit
import SwiftUI

struct ActiveThreadsSheet: View {
    let dir: String
    let channel: Channel
    let earlier: [Conversation]
    let onOpenSession: (String) -> Void
    let onArchive: (Session) -> Void

    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var scope: DeskScope = .all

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
        let groups = Channels.groupDeskSessions(
            store.sessions,
            state: store.channels,
            workspace: dir,
            scope: scope,
            activeChannelId: channel.id
        )
        NavigationStack {
            TimelineView(.everyMinute) { context in
                let nowMs = context.date.timeIntervalSince1970 * 1000
                VStack(spacing: 0) {
                    if groups.total == 0 {
                        ContentUnavailableView {
                            Label("No Active Threads", systemImage: "text.bubble")
                        } description: {
                            Text(scope == .channel || !hasMultipleChannels
                                ? "No active threads in #\(channel.name)."
                                : "No active threads in \(Drawer.name(of: dir)).")
                        }
                        .accessibilityIdentifier("activeThreadsEmpty")
                    } else {
                        List {
                            if !groups.needsYou.isEmpty {
                                Section("Needs you") {
                                    ForEach(groups.needsYou) { item in
                                        activeRow(item: item, now: nowMs)
                                    }
                                }
                            }
                            if !groups.working.isEmpty {
                                Section("Working") {
                                    ForEach(groups.working) { item in
                                        activeRow(item: item, now: nowMs)
                                    }
                                }
                            }
                            if !groups.ready.isEmpty {
                                Section("Ready") {
                                    ForEach(groups.ready) { item in
                                        activeRow(item: item, now: nowMs)
                                    }
                                }
                            }
                        }
                        .listStyle(.insetGrouped)
                    }
                }
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("activeThreadsSheet")
            }
            .safeAreaInset(edge: .top, spacing: 0) {
                if hasMultipleChannels {
                    VStack(spacing: 0) {
                        Picker("Scope", selection: $scope) {
                            Text("All").tag(DeskScope.all)
                            Text("#\(channel.name)").tag(DeskScope.channel)
                        }
                        .pickerStyle(.segmented)
                        .padding(.horizontal)
                        .padding(.vertical, 8)
                        .accessibilityIdentifier("activeThreadsScope")
                        Divider()
                    }
                    .background(.bar)
                }
            }
            .navigationTitle(scope == .channel || !hasMultipleChannels ? "Threads · #\(channel.name)" : "Active Threads")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                        .accessibilityIdentifier("activeThreadsDone")
                }
            }
        }
        .presentationDetents([.medium, .large])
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
        let pill = ChannelThreadPillHelper.pill(for: session)
        let overlap = OverlapText.badgeLabel(session.overlaps)
        let detail = detailText(for: session)
        let branch = (session.work?.branch ?? session.git?.branch)?.trimmingCharacters(in: .whitespacesAndNewlines)
        return HStack(spacing: 10) {
            Button {
                dismiss()
                onOpenSession(session.name)
            } label: {
                HStack(alignment: .top, spacing: 8) {
                    MarkView(mark: session.mark)
                        .padding(.top, 2)
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(alignment: .firstTextBaseline, spacing: 6) {
                            if let marker = session.marker {
                                MarkerBadge(marker: marker)
                            }
                            Text(item.title)
                                .font(.body)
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
                                    .background(.quaternary, in: Capsule())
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
                dismiss()
                onArchive(session)
            } label: {
                Image(systemName: "xmark.circle")
                    .font(.body)
                    .foregroundStyle(.secondary)
                    .frame(width: 28, height: 28)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.borderless)
            .accessibilityLabel("Archive \(item.title)")
            .accessibilityIdentifier("activeThreadArchive-\(session.name)")
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button("Archive", systemImage: "xmark.circle", role: .destructive) {
                dismiss()
                onArchive(session)
            }
        }
        .contextMenu {
            Button("Open", systemImage: "arrow.up.right.square") {
                dismiss()
                onOpenSession(session.name)
            }
            Button("Archive / Close", systemImage: "xmark.circle", role: .destructive) {
                dismiss()
                onArchive(session)
            }
        }
    }
}

struct PinnedThreadsSheet: View {
    let dir: String
    let channel: Channel
    let earlier: [Conversation]
    let onOpenSession: (String) -> Void
    let onOpenPast: (Conversation) -> Void
    let onUnpin: @MainActor (ChannelThreadItem) async throws -> Void

    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var unpinningIds: Set<String> = []
    @State private var error: String?

    private var pinnedThreads: [ChannelThreadItem] {
        Channels.buildChannelThreads(
            channelId: channel.id,
            sessions: store.sessions,
            conversations: earlier,
            state: store.channels,
            workspace: dir
        )
        .filter(\.pinned)
        .sorted { a, b in
            if a.isLive != b.isLive { return a.isLive }
            if a.updatedAt != b.updatedAt { return a.updatedAt > b.updatedAt }
            return a.id < b.id
        }
    }

    var body: some View {
        NavigationStack {
            Group {
                if pinnedThreads.isEmpty {
                    VStack(spacing: 12) {
                        if let error {
                            errorBanner(error)
                                .padding(.horizontal)
                                .padding(.top, 8)
                        }
                        ContentUnavailableView {
                            Label("No Pinned Threads", systemImage: "pin")
                        } description: {
                            Text("No pinned threads in #\(channel.name) yet.")
                        }
                        .accessibilityIdentifier("pinnedThreadsEmpty")
                    }
                } else {
                    List {
                        if let error {
                            Section {
                                errorBanner(error)
                            }
                        }
                        ForEach(pinnedThreads) { item in
                            pinnedRow(item)
                        }
                    }
                    .listStyle(.insetGrouped)
                }
            }
            .navigationTitle("Pinned · #\(channel.name)")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                        .accessibilityIdentifier("pinnedThreadsDone")
                }
            }
        }
        .presentationDetents([.medium, .large])
        .accessibilityIdentifier("pinnedThreadsSheet")
    }

    private func errorBanner(_ message: String) -> some View {
        HStack(spacing: 8) {
            Text(message)
                .font(.footnote)
                .foregroundStyle(.red)
            Spacer()
            Button {
                error = nil
            } label: {
                Image(systemName: "xmark.circle.fill")
                    .foregroundStyle(.secondary)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Dismiss error")
        }
        .accessibilityIdentifier("pinnedThreadsError")
    }

    @MainActor
    private func unpin(_ item: ChannelThreadItem) {
        guard !unpinningIds.contains(item.id) else { return }
        unpinningIds.insert(item.id)
        error = nil
        Task {
            defer { unpinningIds.remove(item.id) }
            do {
                try await onUnpin(item)
            } catch {
                self.error = Store.words(for: error)
            }
        }
    }

    private func pinnedRow(_ item: ChannelThreadItem) -> some View {
        let pill = ChannelThreadPillHelper.pill(for: item)
        let isUnpinning = unpinningIds.contains(item.id)
        return HStack(spacing: 10) {
            Button {
                dismiss()
                switch item.kind {
                case .live(let s): onOpenSession(s.name)
                case .archived(let c): onOpenPast(c)
                }
            } label: {
                HStack(spacing: 8) {
                    if let session = item.session {
                        MarkView(mark: session.mark)
                    } else {
                        Text("Archived")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(.quaternary, in: Capsule())
                    }
                    Text(item.title)
                        .font(.body)
                        .foregroundStyle(.primary)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                    Spacer(minLength: 4)
                    if let pill {
                        PillBadge(pill: pill)
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityElement(children: .combine)
            .accessibilityIdentifier("pinnedThreadRow-\(item.id)")

            Button {
                unpin(item)
            } label: {
                if isUnpinning {
                    ProgressView()
                        .controlSize(.mini)
                } else {
                    Text("Unpin")
                }
            }
            .font(.caption.weight(.medium))
            .buttonStyle(.bordered)
            .controlSize(.small)
            .tint(.orange)
            .disabled(isUnpinning)
            .accessibilityLabel("Unpin \(item.title)")
            .accessibilityIdentifier("pinnedThreadUnpin-\(item.id)")
        }
        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
            Button("Unpin", systemImage: "pin.slash") {
                unpin(item)
            }
            .tint(.orange)
            .disabled(isUnpinning)
        }
        .contextMenu {
            Button("Unpin", systemImage: "pin.slash") {
                unpin(item)
            }
            .disabled(isUnpinning)
        }
    }
}

struct MoveChannelSheet: View {
    let dir: String
    let item: ChannelThreadItem
    let onMove: @MainActor (String) async throws -> Void

    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var saving = false
    @State private var error: String?

    private var channels: [Channel] {
        Channels.channelsForWorkspace(store.channels, workspace: dir)
    }

    private var currentChannelId: String {
        switch item.kind {
        case .live(let session):
            Channels.sessionChannelId(session, state: store.channels, workspace: dir)
        case .archived(let conversation):
            Channels.convChannelId(conversation, state: store.channels, workspace: dir)
        }
    }

    var body: some View {
        NavigationStack {
            List {
                if let error {
                    Section {
                        HStack(spacing: 8) {
                            Text(error)
                                .font(.footnote)
                                .foregroundStyle(.red)
                            Spacer()
                            Button {
                                self.error = nil
                            } label: {
                                Image(systemName: "xmark.circle.fill")
                                    .foregroundStyle(.secondary)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Dismiss error")
                        }
                        .accessibilityIdentifier("moveChannelError")
                    }
                }
                Section {
                    ForEach(channels) { target in
                        let isCurrent = target.id == currentChannelId
                        Button {
                            if isCurrent {
                                dismiss()
                            } else {
                                move(to: target.id)
                            }
                        } label: {
                            HStack {
                                Text("#\(target.name)")
                                    .foregroundStyle(.primary)
                                Spacer()
                                if isCurrent {
                                    Image(systemName: "checkmark")
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(Color.accentColor)
                                }
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(saving)
                        .accessibilityAddTraits(isCurrent ? .isSelected : [])
                        .accessibilityIdentifier("moveChannelOption-\(target.id)")
                    }
                } header: {
                    Text(item.title)
                        .lineLimit(1)
                }
            }
            .listStyle(.insetGrouped)
            .navigationTitle("Move Thread")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if saving {
                    ToolbarItem(placement: .topBarLeading) {
                        ProgressView()
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                        .disabled(saving)
                        .accessibilityIdentifier("moveChannelDone")
                }
            }
        }
        .presentationDetents([.medium, .large])
        .interactiveDismissDisabled(saving)
        .accessibilityIdentifier("moveChannelSheet")
    }

    @MainActor
    private func move(to targetChannelId: String) {
        guard !saving else { return }
        saving = true
        error = nil
        Task {
            defer { saving = false }
            do {
                try await onMove(targetChannelId)
                dismiss()
            } catch {
                self.error = Store.words(for: error)
            }
        }
    }
}

struct CoordinatorModelSheet: View {
    let dir: String
    let channel: Channel
    let onSelect: @MainActor (String?) async throws -> Void

    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss

    @State private var busy = false
    @State private var error: String?

    private var coordSession: Session? {
        Channels.findChannelCoordinator(store.sessions, workspace: dir, channelId: channel.id)
    }

    private var activeModel: String? {
        guard let raw = Channels.coordinatorModel(
            for: store.channels,
            workspace: dir,
            channelId: channel.id,
            liveSession: coordSession
        )?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return nil
        }
        return raw
    }

    private var isCustomModelActive: Bool {
        guard activeModel != nil else { return false }
        return !Channels.coordinatorModelPresets.contains {
            Channels.isCoordinatorPresetSelected($0, activeModel: activeModel)
        }
    }

    var body: some View {
        NavigationStack {
            List {
                if let error {
                    Section {
                        Text(error)
                            .font(.footnote)
                            .foregroundStyle(.red)
                            .accessibilityIdentifier("coordinatorModelError")
                    }
                }

                Section {
                    ForEach(Channels.coordinatorModelPresets) { preset in
                        let isSelected = Channels.isCoordinatorPresetSelected(preset, activeModel: activeModel)
                        Button {
                            select(preset.model)
                        } label: {
                            HStack {
                                Text(preset.label)
                                    .foregroundStyle(.primary)
                                Spacer()
                                if isSelected {
                                    Image(systemName: "checkmark")
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(Color.accentColor)
                                }
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(busy)
                        .accessibilityAddTraits(isSelected ? .isSelected : [])
                        .accessibilityIdentifier("coordinatorModel-\(preset.id)")
                    }
                } header: {
                    Text("#\(channel.name)")
                } footer: {
                    if isCustomModelActive, let activeModel {
                        let friendly = ChatFormat.modelName(activeModel)
                        Text(friendly == activeModel
                            ? "Currently using custom model: \(activeModel)."
                            : "Currently using custom model: \(friendly) (\(activeModel)).")
                    } else {
                        Text("Used the next time the coordinator wakes or starts a fresh idle session.")
                    }
                }
            }
            .listStyle(.insetGrouped)
            .navigationTitle("Coordinator Model")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                        .disabled(busy)
                }
                if busy {
                    ToolbarItem(placement: .topBarTrailing) {
                        ProgressView()
                    }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .interactiveDismissDisabled(busy)
        .accessibilityIdentifier("coordinatorModelSheet")
    }

    private func select(_ model: String?) {
        guard !busy else { return }
        busy = true
        error = nil
        Task {
            defer { busy = false }
            do {
                try await onSelect(model)
                dismiss()
            } catch {
                self.error = Store.words(for: error)
            }
        }
    }
}

private enum ChannelThreadPillHelper {
    static func pill(for session: Session) -> SessionPill {
        if let pill = session.pill { return pill }
        let harness = session.harness ?? (session.kind == "shell" ? "shell" : "custom")
        let text = session.label ?? (session.kind == "shell"
            ? "Shell"
            : (session.model.map(ChatFormat.modelName) ?? OverlapText.harnessLabel(harness)))
        return SessionPill(harness: harness, text: text)
    }

    static func pill(for item: ChannelThreadItem) -> SessionPill? {
        switch item.kind {
        case .live(let s):
            return pill(for: s)
        case .archived(let c):
            if let pill = c.pill { return pill }
            guard let harness = c.harness, !harness.isEmpty else { return nil }
            let text = c.model.map(ChatFormat.modelName) ?? OverlapText.harnessLabel(harness)
            return SessionPill(harness: harness, text: text)
        }
    }
}
