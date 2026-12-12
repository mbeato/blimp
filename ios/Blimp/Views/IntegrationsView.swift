// Settings → Integrations: list, toggle, live-test, add, edit, and delete shared MCP integrations.
import BlimpKit
import SwiftUI

struct IntegrationsView: View {
    @Environment(Store.self) private var store

    @State private var items: [IntegrationView]?
    @State private var loading = false
    @State private var unsupported = false
    @State private var error: String?
    @State private var editorTarget: EditorTarget?
    @State private var busyIds: Set<String> = []
    @State private var testingIds: Set<String> = []
    @State private var testResults: [String: IntegrationTestResult] = [:]
    @State private var testGeneration: [String: Int] = [:]

    private static let unsupportedMessage = "Update the server to manage shared integrations."
    private static let footerMessage = "Shared across Claude, GLM, Antigravity, and Codex. Running chats pick up changes on their next start or model switch."

    var body: some View {
        Group {
            if loading && items == nil {
                ProgressView()
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if unsupported {
                ContentUnavailableView {
                    Label("Integrations Unavailable", systemImage: "puzzlepiece.extension")
                } description: {
                    Text(Self.unsupportedMessage)
                }
            } else {
                List {
                    if let error {
                        Section {
                            Text(error)
                                .font(.footnote)
                                .foregroundStyle(.red)
                                .accessibilityIdentifier("integrations.error")
                        }
                    }

                    Section {
                        if let items {
                            if items.isEmpty {
                                Text("No integrations yet.")
                                    .foregroundStyle(.secondary)
                            } else {
                                ForEach(items) { item in
                                    integrationRow(item)
                                        .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                                            Button("Delete", role: .destructive) {
                                                remove(item.id)
                                            }
                                        }
                                }
                            }
                        }
                    } footer: {
                        Text(Self.footerMessage)
                    }
                }
                .accessibilityIdentifier("integrations.list")
                .refreshable { await load() }
            }
        }
        .navigationTitle("Integrations")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    editorTarget = .add
                } label: {
                    Image(systemName: "plus")
                }
                .disabled(unsupported)
                .accessibilityLabel("Add integration")
                .accessibilityIdentifier("integrations.add")
            }
        }
        .sheet(item: $editorTarget) { target in
            IntegrationEditorSheet(existing: target.existing) { saved in
                bumpTestGeneration(saved.id)
                testResults.removeValue(forKey: saved.id)
                let rest = (items ?? []).filter { $0.id != saved.id }
                items = (rest + [saved]).sorted { $0.id < $1.id }
            }
        }
        .task(id: store.connection == .online) { await load() }
    }

    @ViewBuilder
    private func integrationRow(_ item: IntegrationView) -> some View {
        let isBusy = busyIds.contains(item.id)
        let isTesting = testingIds.contains(item.id)
        let sum = summary(for: item)
        let secrets = secretLabels(for: item)

        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .top, spacing: 10) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(spacing: 6) {
                        Text(item.id)
                            .font(.headline)
                            .lineLimit(1)
                        Text(item.kind == "http" ? "Remote" : "Local")
                            .font(.caption2.weight(.medium))
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(.quaternary, in: Capsule())
                    }
                    if !sum.isEmpty {
                        Text(sum)
                            .font(.caption)
                            .foregroundStyle(.secondary)
                            .lineLimit(2)
                    }
                }
                Spacer(minLength: 8)
                Toggle("Enable \(item.id)", isOn: Binding(
                    get: { item.enabled },
                    set: { next in toggle(item, enabled: next) }
                ))
                .labelsHidden()
                .tint(.green)
                .disabled(isBusy)
                .accessibilityIdentifier("integration.toggle.\(item.id)")
            }

            if !secrets.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(secrets, id: \.self) { label in
                            Text(label)
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 3)
                                .background(.quaternary.opacity(0.6), in: Capsule())
                        }
                    }
                }
            }

            HStack(spacing: 8) {
                Button {
                    runTest(item.id)
                } label: {
                    HStack(spacing: 5) {
                        if isTesting {
                            ProgressView().controlSize(.mini)
                        }
                        Text(isTesting ? "Testing…" : "Test")
                    }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(isTesting || isBusy)
                .accessibilityIdentifier("integration.test.\(item.id)")

                Button("Edit") {
                    editorTarget = .edit(item)
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(isBusy)
                .accessibilityIdentifier("integration.edit.\(item.id)")
            }

            if let res = testResults[item.id] {
                if res.ok {
                    Text(testResultLine(res))
                        .font(.caption)
                        .foregroundStyle(.green)
                        .accessibilityIdentifier("integration.testResult.\(item.id)")
                } else {
                    Text(SwitchHelper.formatTestSummary(res))
                        .font(.caption)
                        .foregroundStyle(.red)
                        .accessibilityIdentifier("integration.testResult.\(item.id)")
                }
            }
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("integration.row.\(item.id)")
    }

    private func summary(for item: IntegrationView) -> String {
        if item.kind == "http" {
            return item.url ?? ""
        }
        let parts = ([item.command].compactMap { $0 } + (item.args ?? [])).filter { !$0.isEmpty }
        return parts.joined(separator: " ")
    }

    private func secretLabels(for item: IntegrationView) -> [String] {
        if item.kind == "http" {
            var labels: [String] = []
            if item.hasBearerToken == true {
                labels.append("Bearer token: Set")
            }
            for name in item.headerNames ?? [] {
                labels.append("\(name): Set")
            }
            return labels
        }
        return (item.envNames ?? []).map { "\($0): Set" }
    }

    private func testResultLine(_ res: IntegrationTestResult) -> String {
        let base = SwitchHelper.formatTestSummary(res)
        guard let names = res.names, !names.isEmpty else { return base }
        let total = res.tools ?? names.count
        let preview = names.prefix(4).joined(separator: ", ")
        let extra = total > 4 ? ", +\(total - 4) more" : ""
        return "\(base) (\(preview)\(extra))"
    }

    @discardableResult
    private func bumpTestGeneration(_ id: String) -> Int {
        let next = (testGeneration[id] ?? 0) + 1
        testGeneration[id] = next
        return next
    }

    private func load() async {
        loading = true
        error = nil
        unsupported = false
        defer { loading = false }
        do {
            let list = try await store.integrations()
            if !Task.isCancelled {
                items = list.sorted { $0.id < $1.id }
            }
        } catch APIError.notFound {
            if !Task.isCancelled {
                unsupported = true
                items = nil
            }
        } catch {
            if !Task.isCancelled {
                self.error = Store.words(for: error)
            }
        }
    }

    private func setLocalEnabled(id: String, enabled: Bool) {
        guard let idx = items?.firstIndex(where: { $0.id == id }) else { return }
        let cur = items![idx]
        items![idx] = IntegrationView(
            id: cur.id,
            kind: cur.kind,
            enabled: enabled,
            url: cur.url,
            hasBearerToken: cur.hasBearerToken,
            headerNames: cur.headerNames,
            command: cur.command,
            args: cur.args,
            envNames: cur.envNames,
            updatedAt: cur.updatedAt
        )
    }

    private func toggle(_ item: IntegrationView, enabled: Bool) {
        guard busyIds.insert(item.id).inserted else { return }
        error = nil
        setLocalEnabled(id: item.id, enabled: enabled)
        Task {
            defer { busyIds.remove(item.id) }
            do {
                let updated = try await store.toggleIntegration(id: item.id, enabled: enabled)
                if let idx = items?.firstIndex(where: { $0.id == item.id }) {
                    items?[idx] = updated
                }
            } catch APIError.notFound {
                setLocalEnabled(id: item.id, enabled: item.enabled)
                unsupported = true
            } catch {
                setLocalEnabled(id: item.id, enabled: item.enabled)
                self.error = Store.words(for: error)
            }
        }
    }

    private func runTest(_ id: String) {
        let gen = bumpTestGeneration(id)
        testingIds.insert(id)
        error = nil
        testResults.removeValue(forKey: id)
        Task {
            defer {
                if testGeneration[id] == gen {
                    testingIds.remove(id)
                }
            }
            do {
                let result = try await store.testIntegration(id: id)
                guard testGeneration[id] == gen else { return }
                testResults[id] = result
            } catch {
                guard testGeneration[id] == gen else { return }
                testResults[id] = IntegrationTestResult(ok: false, error: Store.words(for: error))
            }
        }
    }

    private func remove(_ id: String) {
        guard busyIds.insert(id).inserted else { return }
        error = nil
        bumpTestGeneration(id)
        Task {
            defer { busyIds.remove(id) }
            do {
                try await store.removeIntegration(id: id)
                items?.removeAll { $0.id == id }
                testResults.removeValue(forKey: id)
            } catch APIError.notFound {
                unsupported = true
            } catch {
                self.error = Store.words(for: error)
            }
        }
    }
}

private enum EditorTarget: Identifiable {
    case add
    case edit(IntegrationView)

    var id: String {
        switch self {
        case .add: "add"
        case .edit(let item): "edit:\(item.id)"
        }
    }

    var existing: IntegrationView? {
        switch self {
        case .add: nil
        case .edit(let item): item
        }
    }
}

private struct KeyValueDraft: Identifiable {
    let id = UUID()
    var name = ""
    var value = ""
}

private struct IntegrationEditorSheet: View {
    let existing: IntegrationView?
    let onSaved: (IntegrationView) -> Void

    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss

    @State private var kind: String
    @State private var id: String
    @State private var enabled: Bool
    @State private var url: String
    @State private var bearerToken = ""
    @State private var clearBearerToken = false
    @State private var removedHeaders: Set<String> = []
    @State private var newHeaders: [KeyValueDraft] = []
    @State private var command: String
    @State private var argsText: String
    @State private var removedEnv: Set<String> = []
    @State private var newEnv: [KeyValueDraft] = []
    @State private var saving = false
    @State private var error: String?

    init(existing: IntegrationView?, onSaved: @escaping (IntegrationView) -> Void) {
        self.existing = existing
        self.onSaved = onSaved
        _kind = State(initialValue: existing?.kind ?? "http")
        _id = State(initialValue: existing?.id ?? "")
        _enabled = State(initialValue: existing?.enabled ?? true)
        _url = State(initialValue: existing?.url ?? "")
        _command = State(initialValue: existing?.command ?? "")
        _argsText = State(initialValue: existing?.args.map { SwitchHelper.formatArgs($0) } ?? "")
    }

    var body: some View {
        NavigationStack {
            Form {
                if let error {
                    Section {
                        Text(error)
                            .font(.footnote)
                            .foregroundStyle(.red)
                            .accessibilityIdentifier("integration.editor.error")
                    }
                }

                Section {
                    Picker("Type", selection: $kind) {
                        Text("Remote MCP (URL)").tag("http")
                        Text("Local MCP (Command)").tag("stdio")
                    }
                    .pickerStyle(.segmented)
                    .disabled(saving)
                    .accessibilityIdentifier("integration.editor.kind")

                    VStack(alignment: .leading, spacing: 4) {
                        Text("Name")
                            .font(.caption)
                            .foregroundStyle(.secondary)
                        TextField("zapier", text: $id)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .disabled(existing != nil || saving)
                            .accessibilityIdentifier("integration.editor.id")
                    }
                }

                if kind == "http" {
                    Section("Endpoint") {
                        VStack(alignment: .leading, spacing: 4) {
                            Text("Endpoint URL")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            TextField("https://mcp.example.com/mcp", text: $url)
                                .keyboardType(.URL)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .disabled(saving)
                                .accessibilityIdentifier("integration.editor.url")
                        }
                        VStack(alignment: .leading, spacing: 4) {
                            Text("Bearer token")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            SecureField(
                                existing?.hasBearerToken == true ? "Leave blank to keep saved" : "Optional bearer token",
                                text: $bearerToken
                            )
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .disabled(saving || clearBearerToken)
                            .accessibilityIdentifier("integration.editor.bearerToken")
                        }
                        if existing?.hasBearerToken == true {
                            Toggle("Clear saved token", isOn: $clearBearerToken)
                                .disabled(saving)
                                .onChange(of: clearBearerToken) { _, cleared in
                                    if cleared { bearerToken = "" }
                                }
                        }
                    }

                    Section("Custom headers") {
                        let savedHeaders = (existing?.headerNames ?? []).filter { !removedHeaders.contains($0) }
                        ForEach(savedHeaders, id: \.self) { name in
                            HStack {
                                Text("\(name): Set")
                                    .foregroundStyle(.secondary)
                                Spacer()
                                Button("Remove", role: .destructive) {
                                    removedHeaders.insert(name)
                                }
                                .buttonStyle(.borderless)
                                .disabled(saving)
                            }
                        }

                        ForEach($newHeaders) { $row in
                            VStack(alignment: .leading, spacing: 6) {
                                TextField("Header name (e.g. X-Api-Key)", text: $row.name)
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                                    .disabled(saving)
                                SecureField("Secret value", text: $row.value)
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                                    .disabled(saving)
                                Button("Remove header", role: .destructive) {
                                    newHeaders.removeAll { $0.id == row.id }
                                }
                                .font(.caption)
                                .buttonStyle(.borderless)
                                .disabled(saving)
                            }
                            .padding(.vertical, 2)
                        }

                        Button("Add header", systemImage: "plus") {
                            newHeaders.append(KeyValueDraft())
                        }
                        .disabled(saving)
                    }
                } else {
                    Section("Command") {
                        VStack(alignment: .leading, spacing: 4) {
                            Text("Command")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            TextField("npx", text: $command)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .disabled(saving)
                                .accessibilityIdentifier("integration.editor.command")
                        }
                        VStack(alignment: .leading, spacing: 4) {
                            Text("Arguments")
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            TextField("-y @modelcontextprotocol/server-memory", text: $argsText)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                                .disabled(saving)
                                .accessibilityIdentifier("integration.editor.args")
                        }
                    }

                    Section("Environment variables") {
                        let savedEnv = (existing?.envNames ?? []).filter { !removedEnv.contains($0) }
                        ForEach(savedEnv, id: \.self) { name in
                            HStack {
                                Text("\(name): Set")
                                    .foregroundStyle(.secondary)
                                Spacer()
                                Button("Remove", role: .destructive) {
                                    removedEnv.insert(name)
                                }
                                .buttonStyle(.borderless)
                                .disabled(saving)
                            }
                        }

                        ForEach($newEnv) { $row in
                            VStack(alignment: .leading, spacing: 6) {
                                TextField("Variable name (e.g. API_KEY)", text: $row.name)
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                                    .disabled(saving)
                                SecureField("Secret value", text: $row.value)
                                    .textInputAutocapitalization(.never)
                                    .autocorrectionDisabled()
                                    .disabled(saving)
                                Button("Remove variable", role: .destructive) {
                                    newEnv.removeAll { $0.id == row.id }
                                }
                                .font(.caption)
                                .buttonStyle(.borderless)
                                .disabled(saving)
                            }
                            .padding(.vertical, 2)
                        }

                        Button("Add variable", systemImage: "plus") {
                            newEnv.append(KeyValueDraft())
                        }
                        .disabled(saving)
                    }
                }
            }
            .accessibilityIdentifier("integration.editor")
            .navigationTitle(existing == nil ? "Add Integration" : "Edit \(existing?.id ?? "")")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                        .disabled(saving)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(saving ? "Saving…" : "Save") { save() }
                        .disabled(saving)
                        .accessibilityIdentifier("integration.editor.save")
                }
            }
        }
    }

    private func validateRows(_ rows: [KeyValueDraft], label: String) -> String? {
        for row in rows {
            let name = row.name.trimmingCharacters(in: .whitespacesAndNewlines)
            let value = row.value
            if name.isEmpty && value.isEmpty { continue }
            if name.isEmpty { return "Enter a name for every \(label)." }
            if value.isEmpty { return "Enter a value for \(label) \"\(name)\"." }
        }
        return nil
    }

    private func save() {
        guard !saving else { return }
        let trimmedId = id.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedId.isEmpty {
            error = "Integration name is required."
            return
        }

        if kind == "http" {
            if url.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                error = "Endpoint URL is required."
                return
            }
            if let rowError = validateRows(newHeaders, label: "header") {
                error = rowError
                return
            }
        } else {
            if command.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                error = "Command is required."
                return
            }
            if let rowError = validateRows(newEnv, label: "environment variable") {
                error = rowError
                return
            }
        }

        let input = SwitchHelper.buildIntegrationInput(
            kind: kind,
            enabled: enabled,
            url: url,
            bearerToken: bearerToken,
            clearBearerToken: clearBearerToken,
            existingHeaderNames: existing?.headerNames ?? [],
            removedHeaders: removedHeaders,
            newHeaders: newHeaders.map { ($0.name, $0.value) },
            command: command,
            argsText: argsText,
            existingEnvNames: existing?.envNames ?? [],
            removedEnv: removedEnv,
            newEnv: newEnv.map { ($0.name, $0.value) }
        )

        saving = true
        error = nil
        Task {
            defer { saving = false }
            do {
                let saved = try await store.saveIntegration(id: trimmedId, input: input)
                onSaved(saved)
                dismiss()
            } catch APIError.notFound {
                error = "Update the server to manage shared integrations."
            } catch {
                self.error = Store.words(for: error)
            }
        }
    }
}
