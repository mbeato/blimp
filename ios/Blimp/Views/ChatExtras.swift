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

/// Compact opaque neutral chips shown in a single tidy row at the top of a chat when sibling overlaps
/// or cross-session heads-ups exist. Tapping a chip opens a clean detail sheet with Switch and Dismiss.
struct SessionStatusChipsBar: View {
    let overlap: OverlapBannerModel?
    let onSwitchOverlap: (() -> Void)?
    let onDismissOverlap: (() -> Void)?
    let ping: PingBannerModel?
    let onSwitchPing: (() -> Void)?
    let onDismissPing: (() -> Void)?

    @State private var detail: DetailKind?

    private enum DetailKind: Identifiable {
        case overlap(OverlapBannerModel)
        case ping(PingBannerModel)

        var id: String {
            switch self {
            case .overlap(let b): "overlap:\(b.signature)"
            case .ping(let p): "ping:\(p.ping.id)"
            }
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            if overlap != nil || ping != nil {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        if let overlap {
                            overlapChip(overlap)
                        }
                        if let ping {
                            pingChip(ping)
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 6)
                }
                .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
                .fixedSize(horizontal: false, vertical: true)
                .scrollsSideways()
            }
        }
        .sheet(item: $detail) { kind in
            switch kind {
            case .overlap(let snapshot):
                OverlapDetailSheet(
                    banner: snapshot,
                    onSwitch: {
                        detail = nil
                        onSwitchOverlap?()
                    },
                    onDismiss: {
                        detail = nil
                        onDismissOverlap?()
                    }
                )
            case .ping(let snapshot):
                PingDetailSheet(
                    banner: snapshot,
                    onSwitch: {
                        detail = nil
                        onSwitchPing?()
                    },
                    onDismiss: {
                        detail = nil
                        onDismissPing?()
                    }
                )
            }
        }
    }

    private func overlapChip(_ banner: OverlapBannerModel) -> some View {
        let dot: Color = banner.isConflict ? .red : Brand.waiting
        return Button {
            detail = .overlap(banner)
        } label: {
            HStack(spacing: 6) {
                Circle()
                    .fill(dot)
                    .frame(width: 7, height: 7)
                Text(banner.label)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.primary)
                if !banner.files.isEmpty {
                    Text(banner.files)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .frame(maxWidth: 120, alignment: .leading)
                }
                Image(systemName: "chevron.right")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(.tertiary)
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 6)
            .background(Brand.panel, in: Capsule())
            .overlay {
                Capsule().strokeBorder(Color(.separator).opacity(0.6), lineWidth: 0.5)
            }
            .shadow(color: .black.opacity(0.18), radius: 5, y: 2)
        }
        .buttonStyle(.plain)
        .contextMenu {
            if let onSwitchOverlap {
                Button("Switch to \(banner.target)", systemImage: "arrow.right.circle", action: onSwitchOverlap)
            }
            if let onDismissOverlap {
                Button("Dismiss", systemImage: "xmark", action: onDismissOverlap)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("\(banner.label), \(banner.detail)")
        .accessibilityIdentifier("overlapBanner")
    }

    private func pingChip(_ banner: PingBannerModel) -> some View {
        Button {
            detail = .ping(banner)
        } label: {
            HStack(spacing: 6) {
                Circle()
                    .fill(Color.blue)
                    .frame(width: 7, height: 7)
                Text("Heads-up")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.primary)
                Text(banner.header)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .frame(maxWidth: 130, alignment: .leading)
                if banner.extra > 0 {
                    Text("+\(banner.extra)")
                        .font(.caption2.weight(.semibold).monospacedDigit())
                        .foregroundStyle(.secondary)
                }
                Image(systemName: "chevron.right")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(.tertiary)
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 6)
            .background(Brand.panel, in: Capsule())
            .overlay {
                Capsule().strokeBorder(Color(.separator).opacity(0.6), lineWidth: 0.5)
            }
            .shadow(color: .black.opacity(0.18), radius: 5, y: 2)
        }
        .buttonStyle(.plain)
        .contextMenu {
            if banner.canSwitch, let onSwitchPing {
                Button("Switch to \(banner.ping.from)", systemImage: "arrow.right.circle", action: onSwitchPing)
            }
            if let onDismissPing {
                Button("Dismiss", systemImage: "xmark", action: onDismissPing)
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Heads-up, \(banner.header)")
        .accessibilityIdentifier("pingBanner")
    }
}

private struct OverlapDetailSheet: View {
    let banner: OverlapBannerModel
    let onSwitch: () -> Void
    let onDismiss: () -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let dot: Color = banner.isConflict ? .red : Brand.waiting
        NavigationStack {
            VStack(alignment: .leading, spacing: 14) {
                HStack(spacing: 8) {
                    Circle().fill(dot).frame(width: 9, height: 9)
                    Text(banner.label)
                        .font(.headline)
                }
                Text(banner.detail)
                    .font(.subheadline)
                    .foregroundStyle(.primary)
                if !banner.files.isEmpty {
                    Text(banner.files)
                        .font(.system(.footnote, design: .monospaced))
                        .foregroundStyle(.secondary)
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Brand.panel, in: RoundedRectangle(cornerRadius: 8))
                }
                Spacer(minLength: 8)
                HStack(spacing: 10) {
                    Button(action: onDismiss) {
                        Text("Dismiss").frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.bordered)
                    .accessibilityIdentifier("overlapDismiss")
                    Button(action: onSwitch) {
                        Text("Switch session").frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .foregroundStyle(Color(.systemBackground))
                    .accessibilityLabel("Switch to \(banner.target)")
                    .accessibilityIdentifier("overlapSwitch")
                }
            }
            .padding()
            .navigationTitle(banner.label)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }
                }
            }
        }
        .presentationDetents([.fraction(0.38), .medium])
    }
}

private struct PingDetailSheet: View {
    let banner: PingBannerModel
    let onSwitch: () -> Void
    let onDismiss: () -> Void
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 14) {
                HStack(spacing: 8) {
                    Circle().fill(Color.blue).frame(width: 9, height: 9)
                    Text(banner.header + (banner.extra > 0 ? " (+\(banner.extra) more)" : ""))
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.secondary)
                }
                ScrollView {
                    Text(banner.body)
                        .font(.body)
                        .foregroundStyle(.primary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .textSelection(.enabled)
                }
                HStack(spacing: 10) {
                    Button(action: onDismiss) {
                        Text("Dismiss").frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.bordered)
                    .accessibilityIdentifier("pingDismiss")
                    if banner.canSwitch {
                        Button(action: onSwitch) {
                            Text("Switch session").frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.borderedProminent)
                        .foregroundStyle(Color(.systemBackground))
                        .accessibilityLabel("Switch to \(banner.ping.from)")
                        .accessibilityIdentifier("pingSwitch")
                    }
                }
            }
            .padding()
            .navigationTitle("Heads-up")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }
                }
            }
        }
        .presentationDetents([.fraction(0.42), .medium])
    }
}
