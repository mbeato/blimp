// Native SwiftUI sheets for channel top-bar and context-menu actions:
// PinnedThreadsSheet, MoveChannelSheet, and CoordinatorModelSheet.
import BlimpKit
import SwiftUI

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

enum ChannelThreadPillHelper {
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
