// Native SwiftUI scheduled jobs sheet and job editor form for a workspace channel:
// ChannelJobsSheet (list, status dots, run now, pause/resume, edit, confirmed delete)
// and JobEditorSheet (schedule presets, AI prompt vs shell command, safety & history controls).
import BlimpKit
import SwiftUI

struct ChannelJobsSheet: View {
    let dir: String
    let channel: Channel

    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss

    @State private var editorTarget: JobEditorTarget?
    @State private var pendingDelete: ScheduledJob?
    @State private var pendingRunIds: Set<String> = []
    @State private var togglingIds: Set<String> = []
    @State private var deletingIds: Set<String> = []
    @State private var actionError: String?

    private enum JobEditorTarget: Identifiable {
        case create
        case edit(ScheduledJob)

        var id: String {
            switch self {
            case .create: "create"
            case .edit(let job): "edit:\(job.id)"
            }
        }

        var initial: ScheduledJob? {
            switch self {
            case .create: nil
            case .edit(let job): job
            }
        }
    }

    private var jobs: [ScheduledJob] {
        Channels.schedulesForChannel(store.schedules, workspace: dir, channelId: channel.id)
    }

    var body: some View {
        NavigationStack {
            Group {
                if jobs.isEmpty {
                    emptyView
                } else {
                    TimelineView(.everyMinute) { context in
                        let nowMs = context.date.timeIntervalSince1970 * 1000
                        jobsList(now: nowMs)
                    }
                }
            }
            .navigationTitle("Jobs · #\(channel.name)")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done") { dismiss() }
                        .accessibilityIdentifier("jobsSheet.done")
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        editorTarget = .create
                    } label: {
                        Image(systemName: "plus")
                    }
                    .accessibilityLabel("New scheduled job")
                    .accessibilityIdentifier("jobsSheet.new")
                }
            }
            .sheet(item: $editorTarget) { target in
                JobEditorSheet(dir: dir, channel: channel, initial: target.initial)
            }
            .confirmationDialog(
                "Delete \"\(pendingDelete?.name ?? "job")\"?",
                isPresented: Binding(
                    get: { pendingDelete != nil },
                    set: { if !$0 { pendingDelete = nil } }
                ),
                titleVisibility: .visible,
                presenting: pendingDelete
            ) { job in
                Button("Delete", role: .destructive) {
                    deleteJob(job)
                }
                Button("Cancel", role: .cancel) {
                    pendingDelete = nil
                }
            } message: { _ in
                Text("This removes the scheduled job. Existing bot posts in #\(channel.name) stay.")
            }
            .onChange(of: jobs.map(\.id)) { _, ids in
                if let pendingDelete, !ids.contains(pendingDelete.id) {
                    self.pendingDelete = nil
                }
            }
            .onAppear {
                store.refreshKinds()
                if store.modelsCatalog == nil && store.connection == .online {
                    let storeRef = store
                    Task { _ = try? await storeRef.models() }
                }
            }
        }
        .presentationDetents([.medium, .large])
        .accessibilityIdentifier("jobsSheet")
    }

    private var emptyView: some View {
        VStack(spacing: 12) {
            if let actionError {
                Text(actionError)
                    .font(.footnote)
                    .foregroundStyle(.red)
                    .padding(.horizontal)
                    .padding(.top, 8)
            }
            ContentUnavailableView {
                Label("No Scheduled Jobs", systemImage: "clock")
            } description: {
                Text("No scheduled jobs in #\(channel.name) yet.")
            } actions: {
                Button("New Scheduled Job") {
                    editorTarget = .create
                }
                .buttonStyle(.borderedProminent)
                .accessibilityIdentifier("jobsSheet.emptyCreate")
            }
        }
        .accessibilityIdentifier("jobsSheet.empty")
    }

    private func jobsList(now: Double) -> some View {
        List {
            if let actionError {
                Section {
                    HStack(alignment: .top, spacing: 8) {
                        Text(actionError)
                            .font(.footnote)
                            .foregroundStyle(.red)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        Button {
                            self.actionError = nil
                        } label: {
                            Image(systemName: "xmark")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(.secondary)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("Dismiss error")
                    }
                    .accessibilityIdentifier("jobsSheet.error")
                }
            }

            Section {
                ForEach(jobs) { job in
                    let isRunning = store.connection == .online
                        && (store.runningScheduleIds.contains(job.id) || pendingRunIds.contains(job.id))
                    let isToggling = togglingIds.contains(job.id)
                    let isDeleting = deletingIds.contains(job.id)
                    JobRowView(
                        job: job,
                        now: now,
                        isRunning: isRunning,
                        isToggling: isToggling,
                        isDeleting: isDeleting,
                        onRunNow: { runNow(job) },
                        onToggleEnabled: { toggleEnabled(job, now: now) },
                        onEdit: { editorTarget = .edit(job) },
                        onRequestDelete: { pendingDelete = job }
                    )
                    .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                        Button("Delete", systemImage: "trash", role: .destructive) {
                            pendingDelete = job
                        }
                        .disabled(isDeleting)
                    }
                    .contextMenu {
                        Button(isRunning ? "Running…" : "Run now", systemImage: "play.fill") {
                            runNow(job)
                        }
                        .disabled(isRunning || isDeleting)
                        Button(
                            job.enabled ? "Pause" : "Resume",
                            systemImage: job.enabled ? "pause.fill" : "play.circle"
                        ) {
                            toggleEnabled(job, now: now)
                        }
                        .disabled(isToggling || isDeleting || Channels.isExpiredOneShot(job, now: now))
                        Button("Edit", systemImage: "pencil") {
                            editorTarget = .edit(job)
                        }
                        .disabled(isDeleting)
                        Divider()
                        Button("Delete", systemImage: "trash", role: .destructive) {
                            pendingDelete = job
                        }
                        .disabled(isDeleting)
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
    }

    private func runNow(_ job: ScheduledJob) {
        guard !pendingRunIds.contains(job.id), !deletingIds.contains(job.id) else { return }
        actionError = nil
        pendingRunIds.insert(job.id)
        Task {
            defer { pendingRunIds.remove(job.id) }
            do {
                _ = try await store.runSchedule(id: job.id)
            } catch {
                actionError = Store.words(for: error)
            }
        }
    }

    private func toggleEnabled(_ job: ScheduledJob, now: Double) {
        guard !togglingIds.contains(job.id), !deletingIds.contains(job.id) else { return }
        if !job.enabled && Channels.isExpiredOneShot(job, now: now) {
            return
        }
        actionError = nil
        togglingIds.insert(job.id)
        Task {
            defer { togglingIds.remove(job.id) }
            do {
                _ = try await store.updateSchedule(id: job.id, enabled: !job.enabled)
            } catch {
                actionError = Store.words(for: error)
            }
        }
    }

    private func deleteJob(_ job: ScheduledJob) {
        guard !deletingIds.contains(job.id) else { return }
        pendingDelete = nil
        actionError = nil
        deletingIds.insert(job.id)
        Task {
            defer { deletingIds.remove(job.id) }
            do {
                try await store.deleteSchedule(id: job.id)
            } catch {
                actionError = Store.words(for: error)
            }
        }
    }
}

private struct JobRowView: View {
    let job: ScheduledJob
    let now: Double
    let isRunning: Bool
    let isToggling: Bool
    let isDeleting: Bool
    let onRunNow: () -> Void
    let onToggleEnabled: () -> Void
    let onEdit: () -> Void
    let onRequestDelete: () -> Void

    private enum DotState {
        case running, ok, attention, error, idle
    }

    private var dotState: DotState {
        if isRunning { return .running }
        switch job.lastStatus {
        case .ok: return .ok
        case .attention: return .attention
        case .error: return .error
        case .running, nil: return .idle
        }
    }

    private var dotAccessibilityLabel: String {
        switch dotState {
        case .running: "Running"
        case .ok: "Last run OK"
        case .attention: "Needs look"
        case .error: "Last run failed"
        case .idle: "Not run yet"
        }
    }

    private var isExpiredOneShot: Bool {
        Channels.isExpiredOneShot(job, now: now)
    }

    private var kindBadgeText: String {
        switch job.action {
        case .prompt: "AI"
        case .shell: "Shell"
        }
    }

    private var scheduleSummaryText: String {
        Channels.formatScheduleSummary(job.schedule, now: now)
    }

    private var nextRunText: String {
        Channels.formatNextRun(nextRunAt: job.nextRunAt, enabled: job.enabled, running: isRunning, now: now)
    }

    private var nextRunTint: Color {
        switch dotState {
        case .attention: Brand.waiting
        case .error: .red
        case .running, .ok, .idle: .secondary
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .center, spacing: 8) {
                statusDot
                Text(job.name)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(job.enabled ? .primary : .secondary)
                    .lineLimit(2)
                Spacer(minLength: 4)
                Text(kindBadgeText)
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(.quaternary, in: Capsule())
            }

            HStack(spacing: 6) {
                Text(scheduleSummaryText)
                    .foregroundStyle(.secondary)
                Text("·")
                    .foregroundStyle(.tertiary)
                    .accessibilityHidden(true)
                Text(nextRunText)
                    .foregroundStyle(nextRunTint)
            }
            .font(.caption)
            .lineLimit(1)

            if isExpiredOneShot {
                Text("Edit schedule time to run again")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }

            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) {
                    primaryActions
                    secondaryActions
                }
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 8) {
                        primaryActions
                    }
                    HStack(spacing: 8) {
                        secondaryActions
                    }
                }
            }
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("jobRow-\(job.id)")
    }

    @ViewBuilder
    private var statusDot: some View {
        Group {
            switch dotState {
            case .running:
                ProgressView()
                    .controlSize(.mini)
            case .ok:
                Circle()
                    .fill(Color.green.opacity(0.75))
                    .frame(width: 8, height: 8)
            case .attention:
                Circle()
                    .fill(Brand.waiting)
                    .frame(width: 8, height: 8)
            case .error:
                Circle()
                    .fill(Color.red)
                    .frame(width: 8, height: 8)
            case .idle:
                Circle()
                    .fill(Color.secondary.opacity(0.45))
                    .frame(width: 8, height: 8)
            }
        }
        .frame(width: 14, height: 14)
        .accessibilityLabel(dotAccessibilityLabel)
    }

    @ViewBuilder
    private var primaryActions: some View {
        Button(isRunning ? "Running…" : "Run now", action: onRunNow)
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(isRunning || isDeleting)
            .accessibilityIdentifier("jobRun-\(job.id)")

        Button(job.enabled ? "Pause" : "Resume", action: onToggleEnabled)
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(isToggling || isDeleting || isExpiredOneShot)
            .accessibilityIdentifier("jobToggle-\(job.id)")
    }

    @ViewBuilder
    private var secondaryActions: some View {
        Button("Edit", action: onEdit)
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(isDeleting)
            .accessibilityIdentifier("jobEdit-\(job.id)")

        Button(isDeleting ? "Deleting…" : "Delete", role: .destructive, action: onRequestDelete)
            .buttonStyle(.bordered)
            .controlSize(.small)
            .disabled(isDeleting)
            .accessibilityIdentifier("jobDelete-\(job.id)")
    }
}

struct JobEditorSheet: View {
    let dir: String
    let channel: Channel
    let initial: ScheduledJob?

    @Environment(Store.self) private var store
    @Environment(\.dismiss) private var dismiss

    @State private var name: String
    @State private var enabled: Bool
    @State private var scheduleForm: ScheduleFormState
    @State private var everyAmountText: String
    @State private var actionKind: JobActionKind
    @State private var harnessKind: String
    @State private var userChangedHarness = false
    @State private var selectedModel: String
    @State private var useCustomModel: Bool
    @State private var customModel: String
    @State private var promptText: String
    @State private var permission: JobPermission
    @State private var mode: JobMode
    @State private var command: String
    @State private var saving = false
    @State private var error: String?

    private enum JobActionKind: String, CaseIterable, Identifiable {
        case prompt
        case shell
        var id: String { rawValue }
    }

    private static let customModelTag = "__custom__"
    private static let maxEveryMinutes = 43_200
    private static let maxEveryHours = 720

    private var initialPrompt: (prompt: String, harnessKind: String, model: String?, effort: String?, mode: JobMode, permission: JobPermission)? {
        guard let initial, case .prompt(let p, let hk, let m, let e, let md, let perm) = initial.action else {
            return nil
        }
        return (prompt: p, harnessKind: hk, model: m, effort: e, mode: md, permission: perm)
    }

    init(dir: String, channel: Channel, initial: ScheduledJob?) {
        self.dir = dir
        self.channel = channel
        self.initial = initial

        let now = Date().timeIntervalSince1970 * 1000
        let form = Channels.scheduleToForm(initial?.schedule, now: now)
        _name = State(initialValue: initial?.name ?? "")
        _enabled = State(initialValue: initial?.enabled ?? true)
        _scheduleForm = State(initialValue: form)
        _everyAmountText = State(initialValue: String(form.everyAmount))

        switch initial?.action {
        case .shell(let cmd):
            _actionKind = State(initialValue: .shell)
            _harnessKind = State(initialValue: "claude")
            _selectedModel = State(initialValue: "")
            _useCustomModel = State(initialValue: false)
            _customModel = State(initialValue: "")
            _promptText = State(initialValue: "")
            _permission = State(initialValue: .readonly)
            _mode = State(initialValue: .fresh)
            _command = State(initialValue: cmd)
        case .prompt(let p, let hk, let m, _, let md, let perm):
            _actionKind = State(initialValue: .prompt)
            _harnessKind = State(initialValue: hk)
            _selectedModel = State(initialValue: m?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "")
            _useCustomModel = State(initialValue: false)
            _customModel = State(initialValue: "")
            _promptText = State(initialValue: p)
            _permission = State(initialValue: perm)
            _mode = State(initialValue: md)
            _command = State(initialValue: "")
        case nil:
            _actionKind = State(initialValue: .prompt)
            _harnessKind = State(initialValue: "claude")
            _selectedModel = State(initialValue: "")
            _useCustomModel = State(initialValue: false)
            _customModel = State(initialValue: "")
            _promptText = State(initialValue: "")
            _permission = State(initialValue: .readonly)
            _mode = State(initialValue: .fresh)
            _command = State(initialValue: "")
        }
    }

    private var harnessOptions: [JobEditorSupport.HarnessOption] {
        JobEditorSupport.buildHarnessOptions(
            kinds: store.availableKinds,
            models: store.modelsCatalog,
            preservedKind: initialPrompt?.harnessKind
        )
    }

    private var modelOptions: [JobEditorSupport.ModelOption] {
        JobEditorSupport.buildModelOptions(
            harnessKind: harnessKind,
            models: store.modelsCatalog,
            preservedKind: initialPrompt?.harnessKind,
            preservedModel: initialPrompt?.model
        )
    }

    var body: some View {
        NavigationStack {
            Form {
                errorSection
                nameSection
                scheduleSection
                actionSection
                enabledSection
            }
            .scrollDismissesKeyboard(.interactively)
            .navigationTitle(initial == nil ? "New Scheduled Job" : "Edit Scheduled Job")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                        .disabled(saving)
                        .accessibilityIdentifier("jobEditor.cancel")
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(saving ? "Saving…" : (initial == nil ? "Create" : "Save")) {
                        submit()
                    }
                    .disabled(saving)
                    .accessibilityIdentifier("jobEditor.save")
                }
            }
            .onAppear {
                applyDefaultHarnessIfNeeded()
                store.refreshKinds()
                if store.modelsCatalog == nil && store.connection == .online {
                    let storeRef = store
                    Task { _ = try? await storeRef.models() }
                }
            }
            .onChange(of: store.availableKinds) { _, _ in
                applyDefaultHarnessIfNeeded()
            }
            .onChange(of: harnessKind) { _, nextKind in
                handleHarnessChange(to: nextKind)
            }
        }
        .interactiveDismissDisabled(saving)
        .accessibilityIdentifier("jobEditorSheet")
    }

    // MARK: - Form Sections

    @ViewBuilder
    private var errorSection: some View {
        if let error {
            Section {
                Text(error)
                    .font(.footnote)
                    .foregroundStyle(.red)
                    .accessibilityIdentifier("jobEditor.error")
            }
        }
    }

    @ViewBuilder
    private var nameSection: some View {
        Section {
            TextField("Nightly test check", text: $name)
                .disabled(saving)
                .accessibilityIdentifier("jobEditor.name")
        } header: {
            Text("Name")
        } footer: {
            Text("In #\(channel.name)")
        }
    }

    @ViewBuilder
    private var scheduleSection: some View {
        Section {
            Picker("Repeat", selection: $scheduleForm.preset) {
                Text("Every").tag(SchedulePresetKind.every)
                Text("Daily").tag(SchedulePresetKind.daily)
                Text("Weekdays").tag(SchedulePresetKind.weekdays)
                Text("One-shot").tag(SchedulePresetKind.once)
                Text("Custom cron").tag(SchedulePresetKind.cron)
            }
            .disabled(saving)
            .accessibilityIdentifier("jobEditor.preset")

            switch scheduleForm.preset {
            case .every:
                everyFields
            case .daily, .weekdays:
                DatePicker("Run time", selection: $scheduleForm.time, displayedComponents: .hourAndMinute)
                    .disabled(saving)
                    .accessibilityIdentifier("jobEditor.time")
                Text("Server local time")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            case .once:
                DatePicker("Date & time", selection: $scheduleForm.onceDate, displayedComponents: [.date, .hourAndMinute])
                    .disabled(saving)
                    .accessibilityIdentifier("jobEditor.onceDate")
                Text("Runs once, then pauses")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            case .cron:
                TextField("0 9 * * *", text: $scheduleForm.cronExpr)
                    .font(.system(.body, design: .monospaced))
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .disabled(saving)
                    .accessibilityIdentifier("jobEditor.cronExpr")
                Text("5 fields: minute hour day-of-month month day-of-week (local time)")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        } header: {
            Text("Schedule")
        } footer: {
            SchedulePreviewFooter(form: scheduleForm, enabled: enabled, initial: initial)
        }
    }

    @ViewBuilder
    private var everyFields: some View {
        let maxAmount = scheduleForm.everyUnit == .hours ? Self.maxEveryHours : Self.maxEveryMinutes
        HStack(spacing: 10) {
            Text("Interval")
            Spacer(minLength: 8)
            TextField("30", text: $everyAmountText)
                .keyboardType(.numberPad)
                .multilineTextAlignment(.trailing)
                .monospacedDigit()
                .frame(width: 72)
                .disabled(saving)
                .accessibilityLabel("Interval amount")
                .accessibilityIdentifier("jobEditor.everyAmount")
                .onChange(of: everyAmountText) { _, raw in
                    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !trimmed.isEmpty && trimmed.allSatisfy({ $0.isASCII && $0.isNumber }) {
                        scheduleForm.everyAmount = Int(trimmed) ?? .max
                    } else {
                        scheduleForm.everyAmount = 0
                    }
                }
            Stepper {
                EmptyView()
            } onIncrement: {
                let next = min(maxAmount, max(0, scheduleForm.everyAmount) + 1)
                scheduleForm.everyAmount = next
                everyAmountText = String(next)
            } onDecrement: {
                let next = max(1, min(maxAmount + 1, scheduleForm.everyAmount) - 1)
                scheduleForm.everyAmount = next
                everyAmountText = String(next)
            }
            .labelsHidden()
            .disabled(saving)
        }

        Picker("Unit", selection: $scheduleForm.everyUnit) {
            Text("Minutes").tag(EveryUnit.minutes)
            Text("Hours").tag(EveryUnit.hours)
        }
        .pickerStyle(.segmented)
        .disabled(saving)
        .accessibilityIdentifier("jobEditor.everyUnit")
    }

    @ViewBuilder
    private var actionSection: some View {
        Section {
            Picker("What to run", selection: $actionKind) {
                Text("AI Prompt").tag(JobActionKind.prompt)
                Text("Shell Command").tag(JobActionKind.shell)
            }
            .pickerStyle(.segmented)
            .disabled(saving)
            .accessibilityIdentifier("jobEditor.actionKind")

            if actionKind == .prompt {
                aiPromptFields
            } else {
                shellFields
            }
        } header: {
            Text("What to run")
        } footer: {
            if actionKind == .prompt {
                Text(permission == .readonly
                    ? "Inspects files without modifying code."
                    : "Runs unattended with safe guardrails — blocks git push, PR merges, and secrets.")
            }
        }
    }

    @ViewBuilder
    private var aiPromptFields: some View {
        Picker("Harness", selection: harnessPickerBinding) {
            ForEach(harnessOptions) { opt in
                Text(opt.available ? opt.label : "\(opt.label) (\(opt.note ?? "unavailable"))")
                    .tag(opt.id)
            }
        }
        .disabled(saving)
        .accessibilityIdentifier("jobEditor.harness")

        Picker("Model", selection: modelPickerBinding) {
            Text("Default").tag("")
            ForEach(modelOptions) { opt in
                Text(opt.label).tag(opt.model)
            }
            Text("Custom model…").tag(Self.customModelTag)
        }
        .disabled(saving)
        .accessibilityIdentifier("jobEditor.model")

        if useCustomModel {
            TextField("e.g. claude-sonnet-4-6", text: $customModel)
                .font(.system(.body, design: .monospaced))
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .disabled(saving)
                .accessibilityLabel("Custom model ID")
                .accessibilityIdentifier("jobEditor.customModel")
        }

        ZStack(alignment: .topLeading) {
            if promptText.isEmpty {
                Text("Inspect failing tests or review changes since the last run…")
                    .foregroundStyle(.tertiary)
                    .padding(.top, 8)
                    .padding(.leading, 5)
                    .allowsHitTesting(false)
            }
            TextEditor(text: $promptText)
                .frame(minHeight: 100)
                .disabled(saving)
                .accessibilityLabel("Prompt")
                .accessibilityIdentifier("jobEditor.prompt")
        }

        Picker("Safety", selection: $permission) {
            Text("Read-only").tag(JobPermission.readonly)
            Text("Allow edits").tag(JobPermission.worker)
        }
        .pickerStyle(.segmented)
        .disabled(saving)
        .accessibilityIdentifier("jobEditor.permission")

        Picker("Thread history", selection: $mode) {
            Text("Fresh run each time").tag(JobMode.fresh)
            Text("Reuse one thread").tag(JobMode.reuse)
        }
        .disabled(saving)
        .accessibilityIdentifier("jobEditor.mode")
    }

    @ViewBuilder
    private var shellFields: some View {
        ZStack(alignment: .topLeading) {
            if command.isEmpty {
                Text("bun test")
                    .font(.system(.body, design: .monospaced))
                    .foregroundStyle(.tertiary)
                    .padding(.top, 8)
                    .padding(.leading, 5)
                    .allowsHitTesting(false)
            }
            TextEditor(text: $command)
                .font(.system(.body, design: .monospaced))
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .frame(minHeight: 88)
                .disabled(saving)
                .accessibilityLabel("Shell command")
                .accessibilityIdentifier("jobEditor.command")
        }
    }

    @ViewBuilder
    private var enabledSection: some View {
        if initial != nil {
            Section {
                Toggle("Enabled", isOn: $enabled)
                    .tint(.green)
                    .disabled(saving)
                    .accessibilityIdentifier("jobEditor.enabled")
            }
        }
    }

    // MARK: - Bindings & State Transitions

    private var harnessPickerBinding: Binding<String> {
        Binding(
            get: { harnessKind },
            set: { next in
                userChangedHarness = true
                harnessKind = next
            }
        )
    }

    private var modelPickerBinding: Binding<String> {
        Binding(
            get: { useCustomModel ? Self.customModelTag : selectedModel },
            set: { next in
                if next == Self.customModelTag {
                    useCustomModel = true
                    selectedModel = ""
                } else {
                    useCustomModel = false
                    selectedModel = next
                    customModel = ""
                }
            }
        )
    }

    private func applyDefaultHarnessIfNeeded() {
        guard initialPrompt == nil, !userChangedHarness else { return }
        let preferred = JobEditorSupport.defaultHarnessKind(harnessOptions)
        if harnessKind != preferred {
            harnessKind = preferred
        }
    }

    private func handleHarnessChange(to nextKind: String) {
        let activeModel = (useCustomModel ? customModel : selectedModel).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !activeModel.isEmpty else { return }
        let targetOptions = JobEditorSupport.buildModelOptions(
            harnessKind: nextKind,
            models: store.modelsCatalog,
            preservedKind: initialPrompt?.harnessKind,
            preservedModel: initialPrompt?.model
        )
        if !targetOptions.contains(where: { $0.model == activeModel }) {
            selectedModel = ""
            useCustomModel = false
            customModel = ""
        }
    }

    // MARK: - Validation & Submission

    private func submit() {
        guard !saving else { return }
        let nowMs = Date().timeIntervalSince1970 * 1000
        let built = JobEditorSupport.validateAndBuild(
            name: name,
            enabled: enabled,
            scheduleForm: scheduleForm,
            actionKind: actionKind == .prompt ? .prompt : .shell,
            harnessKind: harnessKind,
            selectedModel: selectedModel,
            customModel: customModel,
            useCustomModel: useCustomModel,
            promptText: promptText,
            permission: permission,
            mode: mode,
            command: command,
            kinds: store.availableKinds,
            models: store.modelsCatalog,
            initial: initial,
            now: nowMs
        )

        switch built {
        case .failure(let validationError):
            error = validationError.message
        case .success(let payload):
            saving = true
            error = nil
            Task {
                defer { saving = false }
                do {
                    if let initial {
                        _ = try await store.updateSchedule(
                            id: initial.id,
                            name: payload.name,
                            enabled: payload.enabled,
                            schedule: payload.schedule,
                            action: payload.action
                        )
                    } else {
                        _ = try await store.createSchedule(
                            dir: dir,
                            channelId: channel.id,
                            name: payload.name,
                            enabled: payload.enabled,
                            schedule: payload.schedule,
                            action: payload.action
                        )
                    }
                    dismiss()
                } catch {
                    self.error = Store.words(for: error)
                }
            }
        }
    }
}

private struct SchedulePreviewFooter: View {
    let form: ScheduleFormState
    let enabled: Bool
    let initial: ScheduledJob?

    var body: some View {
        TimelineView(.everyMinute) { context in
            let nowMs = context.date.timeIntervalSince1970 * 1000
            switch Channels.resolveEditorSchedule(form: form, enabled: enabled, initial: initial, now: nowMs) {
            case .success(let schedule):
                Text("Preview: \(Channels.formatScheduleSummary(schedule, now: nowMs))")
                    .foregroundStyle(.secondary)
            case .failure(let error):
                Text(error.message)
                    .foregroundStyle(.red)
            }
        }
    }
}

private enum JobEditorSupport {
    enum ActionKind {
        case prompt, shell
    }

    struct HarnessOption: Identifiable, Equatable {
        let id: String
        let label: String
        let available: Bool
        let note: String?
        let preserved: Bool
    }

    struct ModelOption: Identifiable, Equatable {
        let model: String
        let label: String
        let preserved: Bool
        var id: String { model }
    }

    struct Payload {
        let name: String
        let enabled: Bool
        let schedule: JobSchedule
        let action: JobAction
    }

    struct ValidationError: Error {
        let message: String
    }

    private static let excludedKinds: Set<String> = ["shell", "run", "codex-login", "kinds.json"]
    private static let builtinHarnessKinds: Set<String> = ["claude", "claude-glm", "codex", "antigravity"]

    static func buildHarnessOptions(
        kinds: [SessionKind],
        models: SwitchModelsResponse?,
        preservedKind: String?
    ) -> [HarnessOption] {
        var out: [HarnessOption] = []
        var seen: Set<String> = []

        for kind in kinds {
            guard Channels.isSupportedPromptKind(kind), seen.insert(kind.id).inserted else { continue }
            let available = kind.available && !(kind.id == "codex" && kind.note == "not signed in")
            out.append(HarnessOption(
                id: kind.id,
                label: kind.label.isEmpty ? defaultLabel(for: kind.id) : kind.label,
                available: available,
                note: kind.note,
                preserved: false
            ))
        }

        for group in models?.groups ?? [] {
            for opt in group.options {
                guard !opt.kind.isEmpty,
                      !excludedKinds.contains(opt.kind),
                      seen.insert(opt.kind).inserted else { continue }
                out.append(HarnessOption(
                    id: opt.kind,
                    label: defaultLabel(for: opt.kind),
                    available: true,
                    note: nil,
                    preserved: false
                ))
            }
        }

        if out.isEmpty {
            out.append(HarnessOption(
                id: "claude",
                label: "Claude Code",
                available: true,
                note: nil,
                preserved: false
            ))
            seen.insert("claude")
        }

        if let trimmed = preservedKind?.trimmingCharacters(in: .whitespacesAndNewlines),
           !trimmed.isEmpty,
           !excludedKinds.contains(trimmed),
           !seen.contains(trimmed) {
            out.append(HarnessOption(
                id: trimmed,
                label: "\(trimmed) (not in catalog)",
                available: true,
                note: nil,
                preserved: true
            ))
        }

        return out
    }

    static func defaultHarnessKind(_ options: [HarnessOption]) -> String {
        if let claude = options.first(where: { $0.id == "claude" && $0.available }) {
            return claude.id
        }
        if let available = options.first(where: \.available) {
            return available.id
        }
        return options.first?.id ?? "claude"
    }

    static func buildModelOptions(
        harnessKind: String,
        models: SwitchModelsResponse?,
        preservedKind: String?,
        preservedModel: String?
    ) -> [ModelOption] {
        var out: [ModelOption] = []
        var seen: Set<String> = []

        for group in models?.groups ?? [] {
            for opt in group.options {
                guard opt.kind == harnessKind,
                      let model = opt.model?.trimmingCharacters(in: .whitespacesAndNewlines),
                      !model.isEmpty,
                      seen.insert(model).inserted else { continue }
                out.append(ModelOption(
                    model: model,
                    label: opt.label.isEmpty ? model : opt.label,
                    preserved: false
                ))
            }
        }

        if let saved = preservedModel?.trimmingCharacters(in: .whitespacesAndNewlines),
           !saved.isEmpty,
           preservedKind == harnessKind,
           !seen.contains(saved) {
            out.append(ModelOption(
                model: saved,
                label: "\(saved) (saved)",
                preserved: true
            ))
        }

        return out
    }

    static func validateAndBuild(
        name rawName: String,
        enabled: Bool,
        scheduleForm: ScheduleFormState,
        actionKind: ActionKind,
        harnessKind rawHarnessKind: String,
        selectedModel: String,
        customModel: String,
        useCustomModel: Bool,
        promptText rawPrompt: String,
        permission: JobPermission,
        mode: JobMode,
        command rawCommand: String,
        kinds: [SessionKind],
        models: SwitchModelsResponse?,
        initial: ScheduledJob?,
        now: Double
    ) -> Result<Payload, ValidationError> {
        if hasControlChars(rawName) {
            return .failure(ValidationError(message: "Job name contains invalid control characters."))
        }
        let cleanName = rawName.trimmingCharacters(in: .whitespacesAndNewlines)
        if cleanName.isEmpty || cleanName.count > 80 {
            return .failure(ValidationError(message: "Job name must be 1 to 80 characters."))
        }

        let resolvedSchedule: JobSchedule
        switch Channels.resolveEditorSchedule(form: scheduleForm, enabled: enabled, initial: initial, now: now) {
        case .success(let schedule):
            resolvedSchedule = schedule
        case .failure(let err):
            return .failure(ValidationError(message: err.message))
        }

        if actionKind == .shell {
            let normalized = rawCommand
                .replacingOccurrences(of: "\r\n", with: "\n")
                .replacingOccurrences(of: "\r", with: "\n")
            if hasMultilineControlChars(normalized) {
                return .failure(ValidationError(message: "Shell command contains invalid control characters."))
            }
            let cleanCommand = normalized.trimmingCharacters(in: .whitespacesAndNewlines)
            if cleanCommand.isEmpty || cleanCommand.count > 4000 {
                return .failure(ValidationError(message: "Shell command must be 1 to 4,000 characters."))
            }
            return .success(Payload(
                name: cleanName,
                enabled: enabled,
                schedule: resolvedSchedule,
                action: .shell(command: cleanCommand)
            ))
        }

        let harnessKind = rawHarnessKind.trimmingCharacters(in: .whitespacesAndNewlines)
        if harnessKind.isEmpty || excludedKinds.contains(harnessKind) {
            return .failure(ValidationError(message: "Choose an AI harness."))
        }

        var initialHarnessKind: String?
        var initialModel: String?
        var initialEffort: String?
        if let initial, case .prompt(_, let ihk, let im, let ie, _, _) = initial.action {
            initialHarnessKind = ihk
            initialModel = im
            initialEffort = ie
        }

        let harnessOptions = buildHarnessOptions(kinds: kinds, models: models, preservedKind: initialHarnessKind)
        if let selectedOption = harnessOptions.first(where: { $0.id == harnessKind }),
           !selectedOption.available,
           harnessKind != initialHarnessKind {
            return .failure(ValidationError(
                message: "\(selectedOption.label) isn't available: \(selectedOption.note ?? "unavailable")"
            ))
        }

        let normalizedPrompt = rawPrompt
            .replacingOccurrences(of: "\r\n", with: "\n")
            .replacingOccurrences(of: "\r", with: "\n")
        if hasMultilineControlChars(normalizedPrompt) {
            return .failure(ValidationError(message: "Prompt contains invalid control characters."))
        }
        let cleanPrompt = normalizedPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        if cleanPrompt.isEmpty || cleanPrompt.count > 16_000 {
            return .failure(ValidationError(message: "Prompt must be 1 to 16,000 characters."))
        }

        let resolvedModel: String?
        if useCustomModel {
            let m = customModel.trimmingCharacters(in: .whitespacesAndNewlines)
            if m.isEmpty {
                resolvedModel = nil
            } else if !isValidModelId(m) {
                return .failure(ValidationError(
                    message: "Model ID may only contain letters, digits, ., _, -, [, ] and cannot start with '-'."
                ))
            } else if !isModelCompatible(
                harnessKind: harnessKind,
                model: m,
                models: models,
                preservedKind: initialHarnessKind,
                preservedModel: initialModel
            ) {
                return .failure(ValidationError(
                    message: "Model \"\(m)\" does not match the selected harness (\(harnessKind))."
                ))
            } else {
                resolvedModel = m
            }
        } else {
            let trimmed = selectedModel.trimmingCharacters(in: .whitespacesAndNewlines)
            let allowed = buildModelOptions(
                harnessKind: harnessKind,
                models: models,
                preservedKind: initialHarnessKind,
                preservedModel: initialModel
            )
            if trimmed.isEmpty || !allowed.contains(where: { $0.model == trimmed }) {
                resolvedModel = nil
            } else if isModelCompatible(
                harnessKind: harnessKind,
                model: trimmed,
                models: models,
                preservedKind: initialHarnessKind,
                preservedModel: initialModel
            ) {
                resolvedModel = trimmed
            } else {
                resolvedModel = nil
            }
        }

        let preservedEffort: String? = (initialHarnessKind == harnessKind && harnessKind != "claude-glm")
            ? initialEffort
            : nil

        return .success(Payload(
            name: cleanName,
            enabled: enabled,
            schedule: resolvedSchedule,
            action: .prompt(
                prompt: cleanPrompt,
                harnessKind: harnessKind,
                model: resolvedModel,
                effort: preservedEffort,
                mode: mode,
                permission: permission
            )
        ))
    }

    private static func isModelCompatible(
        harnessKind: String,
        model: String,
        models: SwitchModelsResponse?,
        preservedKind: String?,
        preservedModel: String?
    ) -> Bool {
        let m = model.trimmingCharacters(in: .whitespacesAndNewlines)
        if m.isEmpty { return true }
        guard isValidModelId(m) else { return false }

        let lower = m.lowercased()
        var listedForChosen = false
        var listedElsewhere = false
        for group in models?.groups ?? [] {
            for opt in group.options {
                guard let optModel = opt.model?.trimmingCharacters(in: .whitespacesAndNewlines),
                      !optModel.isEmpty,
                      optModel.lowercased() == lower else { continue }
                if opt.kind == harnessKind {
                    listedForChosen = true
                } else {
                    listedElsewhere = true
                }
            }
        }
        if listedForChosen { return true }
        if preservedKind == harnessKind,
           preservedModel?.trimmingCharacters(in: .whitespacesAndNewlines) == m {
            return true
        }
        if listedElsewhere { return false }

        if builtinHarnessKinds.contains(harnessKind), let inferred = inferredBuiltinHarness(m), inferred != harnessKind {
            return false
        }
        return true
    }

    private static func inferredBuiltinHarness(_ model: String) -> String? {
        let lower = model.lowercased()
        let base = lower.hasSuffix("[1m]") ? String(lower.dropLast(4)) : lower
        if base == "fable" || base == "opus" || base == "sonnet" || base == "haiku" || lower.hasPrefix("claude-") {
            return "claude"
        }
        if lower.hasPrefix("glm-") {
            return "claude-glm"
        }
        if lower.hasPrefix("gemini-") {
            return "antigravity"
        }
        if lower.hasPrefix("gpt-") || lower.hasPrefix("codex-") || isCodexShortPrefix(lower) {
            return "codex"
        }
        return nil
    }

    private static func isCodexShortPrefix(_ lower: String) -> Bool {
        for prefix in ["o1", "o3", "o4"] where lower.hasPrefix(prefix) {
            if lower.count == prefix.count { return true }
            let next = lower[lower.index(lower.startIndex, offsetBy: prefix.count)]
            if next == "-" || next == "_" { return true }
        }
        return false
    }

    private static func isValidModelId(_ model: String) -> Bool {
        guard !model.isEmpty, model.count <= 60, !model.hasPrefix("-") else { return false }
        return model.unicodeScalars.allSatisfy { scalar in
            let v = scalar.value
            return (v >= 0x41 && v <= 0x5A) // A-Z
                || (v >= 0x61 && v <= 0x7A) // a-z
                || (v >= 0x30 && v <= 0x39) // 0-9
                || v == 0x2E // .
                || v == 0x5F // _
                || v == 0x5B // [
                || v == 0x5D // ]
                || v == 0x2D // -
        }
    }

    private static func hasControlChars(_ text: String) -> Bool {
        text.unicodeScalars.contains { scalar in
            let v = scalar.value
            return v <= 0x1F || (v >= 0x7F && v <= 0x9F)
        }
    }

    private static func hasMultilineControlChars(_ text: String) -> Bool {
        text.unicodeScalars.contains { scalar in
            let v = scalar.value
            return v <= 0x08 || v == 0x0B || v == 0x0C || (v >= 0x0E && v <= 0x1F) || (v >= 0x7F && v <= 0x9F)
        }
    }

    private static func defaultLabel(for kindId: String) -> String {
        switch kindId {
        case "claude": "Claude Code"
        case "claude-glm": "Claude Code on GLM"
        case "codex": "Codex"
        case "antigravity": "Antigravity"
        default: kindId
        }
    }
}
