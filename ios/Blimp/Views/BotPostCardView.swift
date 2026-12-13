// Compact feed card for a scheduled-job bot post in a channel timeline.
// Enforces quiet-when-green styling: `ok` cards are calm and neutral with no unread dot,
// `attention` uses amber (`Brand.waiting`), and `error` uses red.
import BlimpKit
import SwiftUI

struct BotPostCardView: View {
    let post: BotPost
    var connected: Bool = true
    var now: Double = Date().timeIntervalSince1970 * 1000
    var deleting: Bool = false
    let onOpenThread: (BotPost) -> Void
    let onDismiss: (BotPost) -> Void

    @State private var showOutput = false

    private var isUnreadAlert: Bool {
        connected && post.unread == true && (post.status == .attention || post.status == .error)
    }

    private var hasShellOutput: Bool {
        post.actionKind == "shell" && (
            !(post.command?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
                || !(post.output?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
                || post.exitCode != nil
        )
    }

    private var hasThreadLink: Bool {
        guard let sid = post.threadSessionId else { return false }
        return !sid.isEmpty
    }

    private var durationText: String? {
        guard let endedAt = post.endedAt, endedAt >= post.startedAt else { return nil }
        return ChatFormat.duration(endedAt - post.startedAt)
    }

    private var timestampLine: String {
        let relative = InboxText.ago(post.endedAt ?? post.startedAt, now: now)
        if let durationText {
            return "\(relative) · \(durationText)"
        }
        return relative
    }

    private var formattedOutput: String {
        var lines: [String] = []
        if let command = post.command, !command.isEmpty {
            lines.append("$ \(command)")
        }
        if let exitCode = post.exitCode {
            lines.append("exit \(exitCode)")
        }
        if let output = post.output, !output.isEmpty {
            lines.append(output)
        }
        return lines.joined(separator: "\n")
    }

    private var cardBackground: Color {
        switch post.status {
        case .attention: Brand.waiting.opacity(0.06)
        case .error: Color.red.opacity(0.05)
        case .ok, .running: Color(.secondarySystemBackground)
        }
    }

    private var cardStroke: Color {
        switch post.status {
        case .attention: Brand.waiting.opacity(isUnreadAlert ? 0.5 : 0.28)
        case .error: Color.red.opacity(isUnreadAlert ? 0.5 : 0.28)
        case .ok, .running: Color.primary.opacity(0.08)
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            header
            if !post.summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(post.summary)
                    .font(.subheadline)
                    .foregroundStyle(.primary)
                    .lineLimit(3)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            if hasShellOutput || hasThreadLink {
                footerButtons
            }
            if showOutput && hasShellOutput {
                outputBox
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(cardBackground, in: RoundedRectangle(cornerRadius: 12))
        .overlay(
            RoundedRectangle(cornerRadius: 12)
                .strokeBorder(cardStroke, lineWidth: 1)
        )
        .contextMenu {
            if hasThreadLink {
                Button("View thread", systemImage: "bubble.left.and.bubble.right") {
                    onOpenThread(post)
                }
            }
            if hasShellOutput {
                Button(showOutput ? "Hide output" : "Show output", systemImage: "terminal") {
                    withAnimation(.snappy) { showOutput.toggle() }
                }
            }
            Button("Delete", systemImage: "trash", role: .destructive) {
                onDismiss(post)
            }
            .disabled(deleting)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("botPost-\(post.id)")
    }

    private var header: some View {
        HStack(alignment: .center, spacing: 6) {
            Text("BOT")
                .font(.system(size: 10, weight: .bold))
                .tracking(0.4)
                .foregroundStyle(.secondary)
                .padding(.horizontal, 6)
                .padding(.vertical, 2)
                .background(.quaternary, in: Capsule())

            Text(post.jobName)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(.primary)
                .lineLimit(1)

            statusPill

            if isUnreadAlert {
                Circle()
                    .fill(.blue)
                    .frame(width: 7, height: 7)
                    .accessibilityLabel("Unread")
            }

            Spacer(minLength: 4)

            Text(timestampLine)
                .font(.caption2)
                .foregroundStyle(.tertiary)
                .monospacedDigit()
                .lineLimit(1)

            Button {
                onDismiss(post)
            } label: {
                Image(systemName: "xmark")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(.secondary)
                    .frame(width: 24, height: 24)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(deleting)
            .opacity(deleting ? 0.4 : 1)
            .accessibilityLabel("Dismiss \(post.jobName)")
            .accessibilityIdentifier("botPostDismiss-\(post.id)")
        }
    }

    private var statusPill: some View {
        HStack(spacing: 4) {
            switch post.status {
            case .running:
                if connected {
                    ProgressView().controlSize(.mini)
                } else {
                    Circle().fill(Color.secondary).frame(width: 6, height: 6)
                }
                Text(connected ? "Running" : "Running (offline)")
                    .foregroundStyle(.secondary)
            case .ok:
                Circle().fill(Color.green.opacity(0.75)).frame(width: 6, height: 6)
                Text("OK")
                    .foregroundStyle(Color.green.opacity(0.85))
            case .attention:
                Circle().fill(Brand.waiting).frame(width: 6, height: 6)
                Text("Needs look")
                    .foregroundStyle(Brand.waiting)
            case .error:
                Circle().fill(Color.red).frame(width: 6, height: 6)
                Text("Failed")
                    .foregroundStyle(Color.red)
            }
        }
        .font(.caption2.weight(.semibold))
        .padding(.horizontal, 7)
        .padding(.vertical, 2)
        .background(statusBackground, in: Capsule())
        .lineLimit(1)
        .fixedSize()
    }

    private var statusBackground: Color {
        switch post.status {
        case .running: Color.secondary.opacity(0.12)
        case .ok: Color.green.opacity(0.10)
        case .attention: Brand.waiting.opacity(0.14)
        case .error: Color.red.opacity(0.12)
        }
    }

    private var footerButtons: some View {
        HStack(spacing: 8) {
            if hasShellOutput {
                Button(showOutput ? "Hide output" : "Show output") {
                    withAnimation(.snappy) { showOutput.toggle() }
                }
                .font(.caption.weight(.semibold))
                .buttonStyle(.bordered)
                .buttonBorderShape(.capsule)
                .controlSize(.small)
                .accessibilityIdentifier("botPostOutput-\(post.id)")
            }
            if hasThreadLink {
                Button("View thread") {
                    onOpenThread(post)
                }
                .font(.caption.weight(.semibold))
                .buttonStyle(.bordered)
                .buttonBorderShape(.capsule)
                .controlSize(.small)
                .accessibilityIdentifier("botPostThread-\(post.id)")
            }
            Spacer(minLength: 0)
        }
    }

    private var outputContent: some View {
        ScrollView(.horizontal) {
            Text(formattedOutput)
                .font(.system(.caption2, design: .monospaced))
                .foregroundStyle(.primary)
                .textSelection(.enabled)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(10)
        }
        .scrollsSideways()
    }

    private var outputBox: some View {
        ViewThatFits(in: .vertical) {
            outputContent
            ScrollView(.vertical) {
                outputContent
            }
        }
        .frame(maxHeight: 200)
        .background(Color(.tertiarySystemBackground), in: RoundedRectangle(cornerRadius: 8))
        .overlay(
            RoundedRectangle(cornerRadius: 8)
                .strokeBorder(.quaternary, lineWidth: 1)
        )
        .accessibilityIdentifier("botPostOutputBox-\(post.id)")
    }
}
