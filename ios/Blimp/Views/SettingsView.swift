// Settings: which server this phone is paired with, notifications, the assistant's switch, the voice replies are read
// in, and sign out.
import AVFoundation
import BlimpKit
import SwiftUI

struct SettingsView: View {
    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss
    @State private var voices: [AVSpeechSynthesisVoice] = []
    /// The picked voice's identifier; nil is the best one installed.
    @State private var chosen = UserDefaults.standard.string(forKey: Speaker.voiceKey)
    /// Notifications from this server (Push.off is the opposite).
    @State private var notify = !Push.off
    /// The Assistant switch going off asks first (its chat ends); a refusal from blimpd shows in an alert.
    @State private var confirmOff = false
    @State private var assistantFailure: String?
    /// Live conflict radar & smart cross-session heads-ups (GET/PUT /siblings); nil on older blimpd servers.
    @State private var siblingsOn: Bool?
    @State private var pingsOn: Bool?
    @State private var savingSiblings = false
    @State private var savingPings = false
    @State private var siblingsFailure: String?

    var body: some View {
        NavigationStack {
            Form {
                Section("Server") {
                    Text(store.server?.url.absoluteString ?? "Not paired").textSelection(.enabled)
                }
                Section {
                    Toggle("Notifications", isOn: $notify)
                        .tint(.green)
                        .accessibilityIdentifier("pushSwitch")
                        .onChange(of: notify) { _, on in
                            Push.off = !on
                            if on { store.startPush() } else { store.stopPush() }
                        }
                } footer: {
                    Text(Push.shared.denied
                        ? "iOS has them off for blimp: Settings > Notifications > blimp."
                        : "When a session waits on you or a long turn ends, even with blimp closed. The server needs its push key first (blimpd push-key).")
                }
                Section {
                    Toggle("Assistant", isOn: Binding(get: { store.assistantOn }, set: { on in
                        if on { setAssistant(true) } else { confirmOff = true }
                    }))
                    .tint(.green)
                    .accessibilityIdentifier("assistantSwitch")
                    .confirmationDialog("Turn off the assistant? Its chat ends; its folder and conversations stay.",
                                        isPresented: $confirmOff, titleVisibility: .visible) {
                        Button("Turn Off", role: .destructive) { setAssistant(false) }
                        Button("Cancel", role: .cancel) {}
                    }
                } footer: {
                    Text("One Claude chat that isn't a project. It can look at every project and asks before it acts.")
                }
                if let on = siblingsOn {
                    Section {
                        Toggle("Cross-session overlap awareness", isOn: Binding(get: { on }, set: { setSiblings($0) }))
                            .tint(.green)
                            .disabled(savingSiblings)
                            .accessibilityIdentifier("siblingsSwitch")
                        if let pings = pingsOn {
                            Toggle("Smart cross-session heads-ups", isOn: Binding(get: { on && pings }, set: { setPings($0) }))
                                .tint(.green)
                                .disabled(!on || savingSiblings || savingPings)
                                .accessibilityIdentifier("pingsSwitch")
                        }
                    } footer: {
                        Text(pingsOn != nil
                            ? "Warns sessions when two live sessions edit the same files or branches, and checks finished turns with a fast background model to share relevant findings."
                            : "Warns sessions and shows badges when two live sessions edit the same files or branches in a repo.")
                    }
                }
                Section {
                    NavigationLink {
                        IntegrationsView()
                    } label: {
                        Label("Integrations", systemImage: "puzzlepiece.extension")
                    }
                    .accessibilityIdentifier("settings.integrations")
                } footer: {
                    Text("Shared MCP tools across Claude, GLM, Antigravity, and Codex.")
                }
                Section {
                    voiceRow("Automatic", detail: "The best one installed", id: nil)
                    ForEach(voices, id: \.identifier) { voice in
                        voiceRow(voice.name, detail: Self.quality(voice), id: voice.identifier)
                    }
                } header: {
                    Text("Voice")
                } footer: {
                    Text("Better voices: Settings > Accessibility > Spoken Content > Voices, then download a Premium voice.")
                }
                Section {
                    Button("Sign out", role: .destructive) {
                        store.signOut()
                        dismiss()
                    }
                } footer: {
                    Text("Forgets this server on this phone and stops its notifications. The token stays valid on the server.")
                }
            }
            .navigationTitle("Settings")
            .toolbar { Button("Done") { dismiss() } }
            .onAppear { voices = Speaker.installed }
            .task { await loadSiblings() }
            .onDisappear { Speaker.shared.stop() }
            .plainAlert("Couldn't change the assistant", message: $assistantFailure)
            .plainAlert("Couldn't update cross-session settings", message: $siblingsFailure)
        }
    }

    private func loadSiblings() async {
        do {
            let status = try await store.siblings()
            if !Task.isCancelled {
                siblingsOn = status.on
                pingsOn = status.pings
            }
        } catch {
            // Older server without /siblings or offline: keep hidden.
        }
    }

    private func setSiblings(_ on: Bool) {
        guard !savingSiblings else { return }
        savingSiblings = true
        let prev = siblingsOn
        siblingsOn = on
        Task {
            defer { savingSiblings = false }
            do {
                try await store.setSiblings(on: on)
            } catch {
                siblingsOn = prev
                siblingsFailure = Store.words(for: error)
                return
            }
            if on, let status = try? await store.siblings(), let pings = status.pings {
                pingsOn = pings
            }
        }
    }

    private func setPings(_ on: Bool) {
        guard !savingPings && !savingSiblings else { return }
        savingPings = true
        let prev = pingsOn
        pingsOn = on
        Task {
            defer { savingPings = false }
            do {
                try await store.setSiblings(pings: on)
            } catch {
                pingsOn = prev
                siblingsFailure = Store.words(for: error)
            }
        }
    }

    /// The switch shows its new place at once, and goes back if blimpd refused, saying why. The events' assistant
    /// message then says the same.
    private func setAssistant(_ on: Bool) {
        store.assistantOn = on
        Task {
            do { try await store.setAssistant(on: on) } catch {
                store.assistantOn = !on
                assistantFailure = Store.words(for: error)
            }
        }
    }

    private func voiceRow(_ name: String, detail: String, id: String?) -> some View {
        Button {
            chosen = id
            if let id { UserDefaults.standard.set(id, forKey: Speaker.voiceKey) } else { UserDefaults.standard.removeObject(forKey: Speaker.voiceKey) }
            Speaker.shared.stop()
            Speaker.shared.say("This is how replies will sound.", id: "sample")
        } label: {
            HStack {
                VStack(alignment: .leading) {
                    Text(name).foregroundStyle(.primary)
                    Text(detail).font(.caption).foregroundStyle(.secondary)
                }
                Spacer()
                if chosen == id { Image(systemName: "checkmark").foregroundStyle(Color.accentColor) }
            }
        }
    }

    private static func quality(_ voice: AVSpeechSynthesisVoice) -> String {
        switch voice.quality {
        case .premium: "Premium"
        case .enhanced: "Enhanced"
        default: "Standard"
        }
    }
}
