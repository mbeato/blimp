// In-chat model and harness picker sheet opened from the composer's model pill.
import BlimpKit
import SwiftUI

struct ModelPickerSheet: View {
    let session: Session
    let label: String
    let hasMessages: Bool
    let currentEffort: String?
    let onSwitched: () -> Void

    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss

    @State private var response: SwitchModelsResponse?
    @State private var loading = false
    @State private var switching = false
    @State private var loadError: String?
    @State private var switchError: String?

    private static let unsupportedMessage = "Update the server to switch models."

    var body: some View {
        let curHarness = SwitchHelper.harness(for: session)
        let orderedGroups = response.map { SwitchHelper.orderGroups($0.groups, currentHarness: curHarness) } ?? []

        NavigationStack {
            Group {
                if loading && response == nil {
                    ProgressView()
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                } else if let loadError, response == nil {
                    ContentUnavailableView {
                        Label("Can't load models", systemImage: "cpu")
                    } description: {
                        Text(loadError)
                    } actions: {
                        if loadError != Self.unsupportedMessage {
                            Button("Try Again") { Task { await load() } }
                        }
                    }
                } else if orderedGroups.isEmpty {
                    ContentUnavailableView("No models available", systemImage: "cpu")
                } else {
                    List {
                        if let switchError {
                            Section {
                                Text(switchError)
                                    .font(.footnote)
                                    .foregroundStyle(.red)
                                    .accessibilityIdentifier("model.picker.error")
                            }
                        }
                        ForEach(orderedGroups) { group in
                            Section {
                                ForEach(group.options) { opt in
                                    let active = SwitchHelper.isOptionActive(session: session, label: label, option: opt)
                                    Button {
                                        pick(opt, active: active)
                                    } label: {
                                        HStack {
                                            Text(opt.label)
                                                .foregroundStyle(.primary)
                                            Spacer()
                                            if active {
                                                Image(systemName: "checkmark")
                                                    .font(.subheadline.weight(.semibold))
                                                    .foregroundStyle(Color.accentColor)
                                            }
                                        }
                                        .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                    .disabled(switching)
                                    .accessibilityIdentifier("model.option.\(opt.kind).\(opt.model ?? "")")
                                }
                            } header: {
                                HStack(spacing: 6) {
                                    Text(group.label)
                                    if SwitchHelper.viaHandoff(currentHarness: curHarness, targetHarness: group.harness, hasMessages: hasMessages) {
                                        Text("via handoff")
                                            .font(.caption2.weight(.medium))
                                            .foregroundStyle(.secondary)
                                            .textCase(nil)
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 2)
                                            .background(.quaternary, in: Capsule())
                                    }
                                }
                            }
                        }
                    }
                    .listStyle(.insetGrouped)
                }
            }
            .accessibilityIdentifier("model.picker.sheet")
            .navigationTitle("Model")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                if switching {
                    ToolbarItem(placement: .topBarTrailing) {
                        ProgressView()
                    }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .task { await load() }
    }

    private func load() async {
        loading = true
        loadError = nil
        defer { loading = false }
        do {
            let fetched = try await store.models()
            if !Task.isCancelled {
                response = fetched
            }
        } catch APIError.notFound {
            if !Task.isCancelled {
                loadError = Self.unsupportedMessage
            }
        } catch {
            if !Task.isCancelled {
                loadError = Store.words(for: error)
            }
        }
    }

    private func pick(_ opt: SwitchModelOption, active: Bool) {
        if active {
            dismiss()
            return
        }
        guard !switching else { return }
        switching = true
        switchError = nil
        Task {
            defer { switching = false }
            do {
                _ = try await store.switchSession(
                    name: session.name,
                    kind: opt.kind,
                    model: opt.model,
                    effort: nil,
                    currentEffort: currentEffort,
                    skipHandoff: nil
                )
                onSwitched()
                dismiss()
            } catch APIError.notFound {
                switchError = Self.unsupportedMessage
            } catch {
                switchError = Store.words(for: error)
            }
        }
    }
}
