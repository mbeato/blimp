// The parts of a chat beyond its messages: Run under a command Claude handed over (with a sheet that shows
// the whole command before it runs, then "Send result to Claude" once it ended), the context gauge, the "since
// you left" line and the chip to the next session waiting. The rules are in BlimpKit (ChatRules, ContextText).
import BlimpKit
import SwiftUI

// MARK: - Run

/// What Claude's latest reply needs for Run on its code blocks: blimpd's commands for it, the chat, and how
/// to ask before running one (the confirm sheet).
struct RunContext {
    let offered: [String]
    let chat: ChatModel
    let onAsk: (String) -> Void
}

/// Under a code block blimpd offers to run: Run, then how the run goes, then Send result to Claude.
struct RunControls: View {
    let command: String
    let chat: ChatModel
    let onAsk: (String) -> Void

    var body: some View {
        let status = chat.runStatus(command)
        let agent = chat.agentName
        HStack(spacing: 10) {
            switch status {
            case .ready:
                Button("Run", systemImage: "play.fill") { onAsk(command) }
                    .buttonStyle(.bordered)
                    .buttonBorderShape(.capsule)
                    .controlSize(.small)
                    .accessibilityIdentifier("runButton")
            case .ended(let run, let exit):
                Text(status.words ?? "").foregroundStyle(exit == 0 ? Color.secondary : Color.red)
                Button("Send result to \(agent)") { Task { await chat.sendResult(of: run) } }
                    .buttonStyle(.bordered)
                    .buttonBorderShape(.capsule)
                    .controlSize(.small)
                    .accessibilityIdentifier("sendRunResult")
            case .starting, .running, .sending, .sent:
                Text(status.words ?? "").foregroundStyle(.secondary).accessibilityIdentifier("runStatus")
            }
        }
        .font(.footnote)
        .sensoryFeedback(trigger: status) { _, new in
            if case .running = new { return .start }
            if case .sent = new { return .success }
            return nil
        }
    }
}

/// The command a Run tap is for, until the sheet runs it or is cancelled.
struct RunConfirm: Identifiable {
    let command: String
    var id: String { command }
}

/// Run is a command on your server: the whole command, and the folder it runs in, before it does.
struct RunConfirmSheet: View {
    let command: String
    let folder: String
    var agent: String = "Claude"
    let onRun: () -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 12) {
                Text("It runs on your server, in \(folder). \(agent) gets its result only if you send it.")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                ScrollView {
                    Text(command)
                        .font(.system(.footnote, design: .monospaced))
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(10)
                        .accessibilityIdentifier("runCommand")
                }
                .background(.quaternary, in: RoundedRectangle(cornerRadius: 8))
                Button {
                    onRun()
                    dismiss()
                } label: {
                    Text("Run").frame(maxWidth: .infinity)
                }
                .buttonStyle(.borderedProminent)
                .foregroundStyle(Color(.systemBackground))
                .controlSize(.large)
                .accessibilityIdentifier("runConfirm")
            }
            .padding()
            .navigationTitle("Run this command?")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }.accessibilityIdentifier("runCancel")
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

// MARK: - Small parts

/// The toolbar's context gauge: a ring filling up, and the percent (red from 80%).
struct ContextRing: View {
    let meter: ContextMeter

    var body: some View {
        HStack(spacing: 4) {
            ZStack {
                Circle().stroke(.quaternary, lineWidth: 3)
                Circle()
                    .trim(from: 0, to: meter.fraction)
                    .stroke(meter.high ? Color.red : Color.secondary, style: StrokeStyle(lineWidth: 3, lineCap: .round))
                    .rotationEffect(.degrees(-90))
            }
            .frame(width: 16, height: 16)
            Text("\(meter.percent)%").font(.caption.monospacedDigit())
        }
        .foregroundStyle(meter.high ? Color.red : Color.primary)
    }
}

/// Above the first message that came while you were away.
struct SinceYouLeftLine: View {
    var body: some View {
        HStack(spacing: 8) {
            Rectangle().fill(Color.blue.opacity(0.5)).frame(height: 1)
            Text("Since you left").font(.caption.weight(.semibold)).foregroundStyle(.blue).fixedSize()
            Rectangle().fill(Color.blue.opacity(0.5)).frame(height: 1)
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("sinceYouLeft")
    }
}

/// Compact dismissible warning strip shown over a chat ONLY when another live session overlaps on files or conflicts.
struct SessionOverlapBanner: View {
    let banner: OverlapBannerModel
    let onSwitch: () -> Void
    let onDismiss: () -> Void

    var body: some View {
        let tint: Color = banner.isConflict ? .red : .orange
        HStack(alignment: .top, spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 4) {
                    Text(banner.label)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(tint)
                    Text("· \(banner.detail)")
                        .font(.caption)
                        .foregroundStyle(.primary)
                        .lineLimit(2)
                }
                if !banner.files.isEmpty {
                    Text(banner.files)
                        .font(.system(.caption2, design: .monospaced))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
            }
            Spacer(minLength: 4)
            Button("Switch", action: onSwitch)
                .font(.caption.weight(.semibold))
                .foregroundStyle(tint)
                .buttonStyle(.borderless)
                .accessibilityLabel("Switch to \(banner.target)")
                .accessibilityIdentifier("overlapSwitch")
            Button(action: onDismiss) {
                Image(systemName: "xmark")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .frame(width: 24, height: 24)
            }
            .buttonStyle(.borderless)
            .accessibilityLabel("Dismiss overlap warning")
            .accessibilityIdentifier("overlapDismiss")
        }
        .padding(.horizontal)
        .padding(.vertical, 7)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(tint.opacity(0.10))
        .overlay(alignment: .bottom) { Divider() }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("overlapBanner")
    }
}

/// Calm dismissible heads-up strip shown over a chat ONLY when a related sibling session shared a relevant finding.
struct SessionPingBanner: View {
    let banner: PingBannerModel
    let onSwitch: () -> Void
    let onDismiss: () -> Void

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 4) {
                    Text("Heads-up")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.blue)
                    Text("· \(banner.header)\(banner.extra > 0 ? " (+\(banner.extra) more)" : "")")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                Text(banner.body)
                    .font(.caption)
                    .foregroundStyle(.primary)
                    .lineLimit(3)
            }
            Spacer(minLength: 4)
            if banner.canSwitch {
                Button("Switch", action: onSwitch)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.blue)
                    .buttonStyle(.borderless)
                    .accessibilityLabel("Switch to \(banner.ping.from)")
                    .accessibilityIdentifier("pingSwitch")
            }
            Button(action: onDismiss) {
                Image(systemName: "xmark")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .frame(width: 24, height: 24)
            }
            .buttonStyle(.borderless)
            .accessibilityLabel("Dismiss sibling heads-up")
            .accessibilityIdentifier("pingDismiss")
        }
        .padding(.horizontal)
        .padding(.vertical, 7)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.blue.opacity(0.08))
        .overlay(alignment: .bottom) { Divider() }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("pingBanner")
    }
}
