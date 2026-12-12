// Quiet Document chat cards: diff previews, changed-file chips, helper agent cards, folded step runs,
// turn footers, model-change dividers, and the composer's model/effort/cost meta line.
import BlimpKit
import Foundation
import SwiftUI

/// Inline diff preview for a single edit/write tool call or a file edited several times in one turn.
struct DiffPreviewBox: View {
    let diffs: [DiffPreview]

    private var combined: (lines: [String], more: Int) {
        var out: [String] = []
        var more = 0
        for (i, d) in diffs.enumerated() {
            if i > 0, let first = d.lines.first, !first.hasPrefix("@@") {
                out.append("@@ ... @@")
            }
            out.append(contentsOf: d.lines)
            if let m = d.more { more += m }
        }
        return (out, more)
    }

    var body: some View {
        let data = combined
        if !diffs.isEmpty {
            ScrollView(.horizontal, showsIndicators: true) {
                VStack(alignment: .leading, spacing: 1) {
                    ForEach(Array(data.lines.enumerated()), id: \.offset) { _, line in
                        diffLine(line)
                    }
                    if data.more > 0 {
                        Text("… \(data.more) more \(data.more == 1 ? "line" : "lines")")
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .padding(.horizontal, 6)
                            .padding(.top, 3)
                    }
                }
                .font(.system(.caption2, design: .monospaced))
                .textSelection(.enabled)
                .padding(.vertical, 6)
                .frame(minWidth: 260, alignment: .leading)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 8))
            .overlay(
                RoundedRectangle(cornerRadius: 8)
                    .strokeBorder(.quaternary, lineWidth: 1)
            )
            .scrollsSideways()
            .accessibilityIdentifier("diffPreviewBox")
        }
    }

    @ViewBuilder
    private func diffLine(_ line: String) -> some View {
        if line.hasPrefix("+") {
            HStack(alignment: .top, spacing: 4) {
                Text("+")
                Text(String(line.dropFirst()))
            }
            .foregroundStyle(Color.green)
            .padding(.horizontal, 6)
            .padding(.vertical, 1)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.green.opacity(0.12))
        } else if line.hasPrefix("-") {
            HStack(alignment: .top, spacing: 4) {
                Text("−")
                Text(String(line.dropFirst()))
            }
            .foregroundStyle(Color.red)
            .padding(.horizontal, 6)
            .padding(.vertical, 1)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.red.opacity(0.12))
        } else if line.hasPrefix("@@") {
            Text(line)
                .foregroundStyle(.secondary)
                .padding(.horizontal, 6)
                .padding(.vertical, 1)
                .frame(maxWidth: .infinity, alignment: .leading)
        } else {
            let content = line.hasPrefix(" ") ? String(line.dropFirst()) : line
            HStack(alignment: .top, spacing: 4) {
                Text(" ")
                Text(content)
            }
            .foregroundStyle(Color.primary.opacity(0.8))
            .padding(.horizontal, 6)
            .padding(.vertical, 1)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

/// End-of-turn changed files strip: pill chips (+N −M) that toggle an inline diff preview below.
struct ChangedFilesStrip: View {
    let files: [ChangedFile]
    @State private var openPath: String?

    var body: some View {
        if !files.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(files) { file in
                            let active = openPath == file.path
                            let lastPart = (file.file as NSString).lastPathComponent
                            let displayName = lastPart.isEmpty ? file.file : lastPart
                            Button {
                                openPath = active ? nil : file.path
                            } label: {
                                HStack(spacing: 4) {
                                    Image(systemName: "doc.text")
                                        .font(.caption2)
                                        .foregroundStyle(.secondary)
                                    Text(displayName)
                                        .font(.caption.weight(.medium))
                                        .foregroundStyle(.primary)
                                        .lineLimit(1)
                                    if file.added > 0 {
                                        Text("+\(file.added)")
                                            .font(.caption2.monospacedDigit())
                                            .foregroundStyle(.green)
                                    }
                                    if file.removed > 0 {
                                        Text("−\(file.removed)")
                                            .font(.caption2.monospacedDigit())
                                            .foregroundStyle(.red)
                                    }
                                }
                                .padding(.horizontal, 10)
                                .padding(.vertical, 5)
                                .background(
                                    active ? Color(.tertiarySystemFill) : Color(.secondarySystemBackground),
                                    in: Capsule()
                                )
                                .overlay(
                                    Capsule().strokeBorder(
                                        active ? Color.primary.opacity(0.25) : Color.primary.opacity(0.08),
                                        lineWidth: 1
                                    )
                                )
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.vertical, 1)
                }
                .scrollsSideways()

                if let openPath, let selected = files.first(where: { $0.path == openPath }) {
                    DiffPreviewBox(diffs: selected.diffs)
                }
            }
            .accessibilityIdentifier("changedFilesStrip")
        }
    }
}

/// Helper-agent card, cross-linked with the session's live Job state when present.
struct AgentCardView: View {
    let message: ChatMessage
    let job: Job?
    @State private var expanded = false

    private var title: String {
        if let summary = message.summary {
            let trimmed = summary.hasPrefix("Agent: ")
                ? String(summary.dropFirst("Agent: ".count)).trimmingCharacters(in: .whitespacesAndNewlines)
                : summary.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { return trimmed }
        }
        if let role = message.agent?.role, !role.isEmpty { return role }
        return "Helper agent"
    }

    private var running: Bool { job?.status == .running }
    private var failed: Bool { job?.status == .failed || (!running && message.error == true) }
    private var stopped: Bool { job?.status == .stopped }

    private var finishedDurationMs: Double? {
        if let job, let ended = job.endedAt, ended > job.startedAt {
            return ended - job.startedAt
        }
        if message.agent?.async != true, let doneAt = message.doneAt, message.at > 0, doneAt > message.at {
            return doneAt - message.at
        }
        return nil
    }

    private var finishedStatusText: String {
        let prefix: String
        if failed {
            prefix = finishedDurationMs.map { "Failed in \(ChatFormat.duration($0))" } ?? "Failed"
        } else if stopped {
            prefix = finishedDurationMs.map { "Stopped after \(ChatFormat.duration($0))" } ?? "Stopped"
        } else {
            prefix = finishedDurationMs.map { "Done in \(ChatFormat.duration($0))" } ?? "Done"
        }
        let summary = job?.summary ?? Self.firstOutputLine(message.output, isAsync: message.agent?.async == true)
        if let summary, !summary.isEmpty {
            return "\(prefix) · \(summary)"
        }
        return prefix
    }

    private var outputBody: String? {
        if let summary = job?.summary, !summary.isEmpty {
            if message.output == nil || Self.isAsyncBoilerplate(message.output ?? "") {
                return summary
            }
        }
        if let out = message.output, !out.isEmpty, !Self.isAsyncBoilerplate(out) {
            return out
        }
        return job?.summary
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                expanded.toggle()
            } label: {
                if running, let job {
                    TimelineView(.periodic(from: .now, by: 1)) { context in
                        let nowMs = context.date.timeIntervalSince1970 * 1000
                        let elapsed = ChatFormat.duration(max(1000, nowMs - job.startedAt))
                        let liveLine = job.lastLine.flatMap { $0.isEmpty ? nil : $0 } ?? "Working…"
                        headerRow(statusText: liveLine, trailingDuration: elapsed)
                    }
                } else {
                    headerRow(statusText: finishedStatusText, trailingDuration: nil)
                }
            }
            .buttonStyle(.plain)

            if expanded {
                let prompt = Self.promptText(from: message.input).flatMap { $0.isEmpty ? nil : $0 }
                let output = outputBody.flatMap { $0.isEmpty ? nil : $0 }
                if prompt != nil || output != nil {
                    Divider()
                }
                if let prompt {
                    Text(prompt)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                if let output {
                    Text(output)
                        .font(.system(.caption2, design: .monospaced))
                        .foregroundStyle(.primary)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 10))
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .strokeBorder(.quaternary, lineWidth: 1)
        )
        .accessibilityIdentifier("message.agent")
    }

    private func headerRow(statusText: String, trailingDuration: String?) -> some View {
        HStack(alignment: .top, spacing: 8) {
            statusIcon
                .padding(.top, 2)
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(.primary)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                HStack(spacing: 6) {
                    Text(statusText)
                        .font(.caption)
                        .foregroundStyle(failed ? Color.red : Color.secondary)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                    if let trailingDuration {
                        Spacer(minLength: 4)
                        Text(trailingDuration)
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(.secondary)
                    }
                }
            }
            Spacer(minLength: 0)
            Image(systemName: expanded ? "chevron.down" : "chevron.right")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(.tertiary)
                .padding(.top, 3)
        }
        .contentShape(Rectangle())
    }

    @ViewBuilder
    private var statusIcon: some View {
        if running {
            Image(systemName: "circle.inset.filled")
                .font(.footnote)
                .foregroundStyle(Color.accentColor)
        } else if failed {
            Image(systemName: "xmark.circle.fill")
                .font(.footnote)
                .foregroundStyle(Color.red)
        } else if stopped {
            Image(systemName: "stop.circle.fill")
                .font(.footnote)
                .foregroundStyle(.secondary)
        } else {
            Image(systemName: "checkmark.circle.fill")
                .font(.footnote)
                .foregroundStyle(Color.green)
        }
    }

    private static func isAsyncBoilerplate(_ text: String) -> Bool {
        let lower = text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return lower.hasPrefix("async agent launched") || lower.hasPrefix("workflow launched in background")
    }

    private static func firstOutputLine(_ output: String?, isAsync: Bool) -> String? {
        guard let output else { return nil }
        let line = output
            .split(separator: "\n", omittingEmptySubsequences: true)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .first { !$0.isEmpty }
        guard let line else { return nil }
        if isAsyncBoilerplate(line) { return nil }
        if isAsync && output.contains("agentId:") { return nil }
        if line.count > 160 { return String(line.prefix(159)) + "…" }
        return line
    }

    private static func promptText(from input: String?) -> String? {
        guard let input, !input.isEmpty else { return nil }
        if let data = input.data(using: .utf8),
           let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let prompt = obj["prompt"] as? String,
           !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return prompt
        }
        return input
    }
}

/// Folded run of non-agent tool steps with optional total duration; tapping reveals each step and any diff preview.
struct StepsFoldRow: View {
    let tools: [ChatMessage]
    @State private var expanded = false

    private var totalDurationMs: Double {
        tools.reduce(0) { acc, t in
            guard let doneAt = t.doneAt, t.at > 0, doneAt > t.at else { return acc }
            return acc + (doneAt - t.at)
        }
    }

    private var failedCount: Int {
        tools.filter { $0.error == true }.count
    }

    private var headerTitle: String {
        guard let first = tools.first else { return "0 steps" }
        return tools.count == 1 ? ChatFormat.stepLabel(first) : "\(tools.count) steps"
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Button {
                expanded.toggle()
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "wrench.and.screwdriver")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                    Text(headerTitle)
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                    if totalDurationMs > 0 {
                        Text("· \(ChatFormat.duration(totalDurationMs))")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(.tertiary)
                    }
                    if failedCount > 0 {
                        Text("· \(failedCount) failed")
                            .font(.caption)
                            .foregroundStyle(.red)
                    }
                    Spacer(minLength: 0)
                    Image(systemName: expanded ? "chevron.down" : "chevron.right")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(.tertiary)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if expanded {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(tools) { tool in
                        StepToolItem(tool: tool)
                    }
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 8))
            }
        }
        .accessibilityIdentifier("message.steps")
    }
}

private struct StepToolItem: View {
    let tool: ChatMessage
    @State private var showDiff = false

    private var durationText: String? {
        guard let doneAt = tool.doneAt, tool.at > 0, doneAt > tool.at else { return nil }
        return ChatFormat.duration(doneAt - tool.at)
    }

    private var label: AttributedString {
        if let title = tool.title?.trimmingCharacters(in: .whitespacesAndNewlines), !title.isEmpty {
            return AttributedString(title)
        }
        return Inline.summary(tool.summary ?? tool.name ?? "Step")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            if tool.diff != nil {
                Button {
                    showDiff.toggle()
                } label: {
                    rowContent
                }
                .buttonStyle(.plain)
            } else {
                rowContent
            }

            if showDiff, let diff = tool.diff {
                DiffPreviewBox(diffs: [diff])
            }
        }
    }

    private var rowContent: some View {
        HStack(alignment: .firstTextBaseline, spacing: 6) {
            if tool.error == true {
                Image(systemName: "exclamationmark.circle.fill")
                    .font(.caption2)
                    .foregroundStyle(.red)
            }
            Text(label)
                .font(.caption)
                .foregroundStyle(tool.error == true ? Color.red : Color.primary.opacity(0.85))
                .lineLimit(2)
                .multilineTextAlignment(.leading)
            if let diff = tool.diff, diff.added > 0 || diff.removed > 0 {
                HStack(spacing: 3) {
                    if diff.added > 0 {
                        Text("+\(diff.added)")
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(.green)
                    }
                    if diff.removed > 0 {
                        Text("−\(diff.removed)")
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(.red)
                    }
                }
            }
            Spacer(minLength: 4)
            if let durationText {
                Text(durationText)
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(.tertiary)
            }
            if tool.diff != nil {
                Image(systemName: showDiff ? "chevron.down" : "chevron.right")
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
            }
        }
        .contentShape(Rectangle())
    }
}

/// Quiet turn footer after a completed turn's final reply: model · Worked 2m 14s · 12 steps.
struct TurnFooterView: View {
    let footer: TurnFooterInfo

    private var line: String {
        var parts: [String] = []
        if let model = footer.model, !model.isEmpty { parts.append(model) }
        if let ms = footer.durationMs { parts.append("Worked \(ChatFormat.duration(ms))") }
        if footer.steps > 0 { parts.append("\(footer.steps) \(footer.steps == 1 ? "step" : "steps")") }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        if !line.isEmpty {
            Text(line)
                .font(.caption2)
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityIdentifier("turnFooter")
        }
    }
}

/// Quiet horizontal divider between turns when the answering model changed.
struct ModelChangeDivider: View {
    let change: ModelChange

    var body: some View {
        HStack(spacing: 8) {
            Rectangle().fill(.quaternary).frame(height: 1)
            HStack(spacing: 4) {
                Text(change.to)
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.primary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(.quaternary, in: Capsule())
                Text("answers from here")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                Text("· \(change.from) before")
                    .font(.caption2)
                    .foregroundStyle(.tertiary)
            }
            .lineLimit(1)
            .minimumScaleFactor(0.85)
            .layoutPriority(1)
            Rectangle().fill(.quaternary).frame(height: 1)
        }
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("modelChangeDivider")
    }
}

/// Thin caption line above the message box: active model · effort · session cost (interactive when switching is allowed).
struct ComposerMetaLine: View {
    let model: String?
    let effort: String?
    let cost: Double?
    var canSwitch: Bool = false
    var switching: Bool = false
    var showEffort: Bool = false
    var effortOptions: [String] = []
    var disabledReason: String? = nil
    var onTapModel: (() -> Void)? = nil
    var onPickEffort: ((String) -> Void)? = nil

    private var trimmedModel: String? {
        guard let model else { return nil }
        let t = model.trimmingCharacters(in: .whitespacesAndNewlines)
        return t.isEmpty ? nil : t
    }

    private var plainLine: String {
        var parts: [String] = []
        if let trimmedModel {
            parts.append(trimmedModel)
        }
        if let effortText = ChatFormat.effortLabel(effort) {
            parts.append(effortText)
        }
        if let cost, cost > 0 {
            parts.append("\(ChatFormat.money(cost)) this session")
        }
        return parts.joined(separator: " · ")
    }

    var body: some View {
        if canSwitch, onTapModel != nil || onPickEffort != nil {
            interactiveBody
        } else if !plainLine.isEmpty {
            Text(plainLine)
                .font(.caption2)
                .foregroundStyle(.secondary)
                .lineLimit(1)
                .truncationMode(.tail)
                .frame(maxWidth: .infinity, alignment: .leading)
                .accessibilityIdentifier("composerMetaLine")
        }
    }

    private var interactiveBody: some View {
        let modelLabel = trimmedModel ?? "Model"
        let effortText = ChatFormat.effortLabel(effort) ?? "Effort"
        let activeEffort = effort?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

        return HStack(spacing: 6) {
            if let onTapModel {
                Button(action: onTapModel) {
                    HStack(spacing: 3) {
                        Text(switching ? "Switching…" : modelLabel)
                            .lineLimit(1)
                            .truncationMode(.tail)
                        Image(systemName: "chevron.down")
                            .font(.system(size: 8, weight: .semibold))
                    }
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(.quaternary.opacity(0.7), in: Capsule())
                    .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .disabled(disabledReason != nil)
                .opacity(disabledReason != nil ? 0.5 : 1)
                .accessibilityLabel(switching ? "Switching model" : "Model: \(modelLabel)")
                .accessibilityIdentifier("composer.modelPicker")
            } else if let trimmedModel {
                Text(trimmedModel)
                    .lineLimit(1)
                    .truncationMode(.tail)
            }

            if showEffort, !effortOptions.isEmpty, let onPickEffort {
                Menu {
                    ForEach(effortOptions, id: \.self) { level in
                        let isActive = activeEffort == level.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                        Button {
                            onPickEffort(level)
                        } label: {
                            if isActive {
                                Label(SwitchHelper.effortMenuLabel(level), systemImage: "checkmark")
                            } else {
                                Text(SwitchHelper.effortMenuLabel(level))
                            }
                        }
                    }
                } label: {
                    HStack(spacing: 3) {
                        Text(effortText)
                            .lineLimit(1)
                            .truncationMode(.tail)
                        Image(systemName: "chevron.down")
                            .font(.system(size: 8, weight: .semibold))
                    }
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(.quaternary.opacity(0.7), in: Capsule())
                    .contentShape(Capsule())
                }
                .disabled(disabledReason != nil)
                .opacity(disabledReason != nil ? 0.5 : 1)
                .accessibilityLabel("Effort: \(effortText)")
                .accessibilityIdentifier("composer.effortPicker")
            }

            if let cost, cost > 0 {
                Text("\(ChatFormat.money(cost)) this session")
                    .lineLimit(1)
                    .truncationMode(.tail)
            }

            Spacer(minLength: 0)
        }
        .font(.caption2.weight(.medium))
        .foregroundStyle(.secondary)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("composerMetaLine")
    }
}

/// Progress or failure status banner rendered above `InputBar` while switching models or harnesses.
struct SwitchStatusBar: View {
    let switchView: SwitchView
    var busy: Bool = false
    let onRetry: () -> Void
    let onCancel: () -> Void

    var body: some View {
        Group {
            switch switchView.state {
            case "writing":
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Writing handoff for \(switchView.targetLabel)…")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                    Spacer(minLength: 0)
                    Button("Cancel", action: onCancel)
                        .buttonStyle(.bordered)
                        .buttonBorderShape(.capsule)
                        .controlSize(.small)
                        .disabled(busy)
                        .accessibilityIdentifier("chat.switchCancel")
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(.quaternary.opacity(0.5), in: RoundedRectangle(cornerRadius: 10))
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("chat.switchBar")

            case "swapping":
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Switching to \(switchView.targetLabel)…")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(.quaternary.opacity(0.5), in: RoundedRectangle(cornerRadius: 10))
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("chat.switchBar")

            case "failed":
                VStack(alignment: .leading, spacing: 8) {
                    Text(switchView.error ?? "Couldn't switch to \(switchView.targetLabel)")
                        .font(.footnote)
                        .foregroundStyle(.red)
                    HStack(spacing: 8) {
                        Button(switchView.mode == "handoff" ? "Switch without handoff" : "Retry", action: onRetry)
                            .buttonStyle(.bordered)
                            .buttonBorderShape(.capsule)
                            .controlSize(.small)
                            .disabled(busy)
                            .accessibilityIdentifier("chat.switchRetry")
                        Button("Cancel", action: onCancel)
                            .buttonStyle(.bordered)
                            .buttonBorderShape(.capsule)
                            .controlSize(.small)
                            .disabled(busy)
                            .accessibilityIdentifier("chat.switchCancel")
                        Spacer(minLength: 0)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(.quaternary.opacity(0.5), in: RoundedRectangle(cornerRadius: 10))
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("chat.switchBar")

            default:
                EmptyView()
            }
        }
    }
}
