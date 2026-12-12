// Pure formatting and selection helpers for V1 (live conflict/overlap radar), V2 (cross-model
// handoff targets), and V3 (smart cross-session heads-ups), matching the Mac app's exact rules.
import Foundation

public struct OverlapBannerModel: Equatable, Sendable {
    public let label: String
    public let detail: String
    public let files: String
    public let target: String
    public let isConflict: Bool
    public let signature: String

    public init(label: String, detail: String, files: String, target: String, isConflict: Bool, signature: String) {
        self.label = label
        self.detail = detail
        self.files = files
        self.target = target
        self.isConflict = isConflict
        self.signature = signature
    }
}

public enum OverlapText {
    private static func rank(_ kind: OverlapKind) -> Int {
        switch kind {
        case .mergeConflict: 0
        case .sameCheckout: 1
        case .fileOverlap: 2
        case .other: 3
        }
    }

    /// Human-readable harness label ("Claude", "GLM", "Codex", "Antigravity").
    public static func harnessLabel(_ harness: String) -> String {
        switch harness.lowercased() {
        case "claude": "Claude"
        case "glm": "GLM"
        case "codex": "Codex"
        case "antigravity": "Antigravity"
        default: harness.isEmpty ? "Agent" : harness.capitalized
        }
    }

    /// Highest-severity overlap first (merge-conflict > same-checkout > file-overlap), breaking ties by recency.
    public static func primary(_ overlaps: [SessionOverlap]?) -> SessionOverlap? {
        guard let overlaps, !overlaps.isEmpty else { return nil }
        return overlaps.min { a, b in
            let ra = rank(a.kind)
            let rb = rank(b.kind)
            if ra != rb { return ra < rb }
            return a.at > b.at
        }
    }

    /// Deterministic signature for per-session dismissal: a new overlap or changed file list re-shows the banner.
    public static func signature(_ overlaps: [SessionOverlap]?) -> String {
        guard let overlaps, !overlaps.isEmpty else { return "" }
        return overlaps
            .map { "\($0.with)|\($0.kind.rawValue)|\($0.files.sorted().joined(separator: ","))" }
            .sorted()
            .joined(separator: ";")
    }

    /// Short row pill label ("Conflict" or "Overlap"), or nil when there are no overlaps.
    public static func badgeLabel(_ overlaps: [SessionOverlap]?) -> String? {
        guard let top = primary(overlaps) else { return nil }
        return top.kind == .mergeConflict ? "Conflict" : "Overlap"
    }

    /// Banner model for an open chat, or nil when there are no overlaps (or the current signature was dismissed).
    public static func banner(_ overlaps: [SessionOverlap]?, dismissedSignature: String? = nil) -> OverlapBannerModel? {
        guard let overlaps, let top = primary(overlaps) else { return nil }
        let sig = signature(overlaps)
        if let dismissedSignature, dismissedSignature == sig { return nil }
        let whereParts = [harnessLabel(top.withHarness), top.withBranch].compactMap { s -> String? in
            guard let s, !s.isEmpty else { return nil }
            return s
        }.joined(separator: ", ")
        let peer = !top.withTitle.isEmpty && top.withTitle != top.with ? "\(top.withTitle) (\(top.with))" : top.with
        let verb: String
        switch top.kind {
        case .mergeConflict: verb = "Merge conflict with \(peer) (\(whereParts))"
        case .sameCheckout: verb = "Same-checkout edit with \(peer) (\(whereParts))"
        case .fileOverlap, .other: verb = "Also edited in \(peer) (\(whereParts))"
        }
        let extra = overlaps.count > 1 ? " (+\(overlaps.count - 1) more)" : ""
        let shownFiles = top.files.prefix(3).joined(separator: ", ") + (top.files.count > 3 ? " (+\(top.files.count - 3))" : "")
        let isConflict = top.kind == .mergeConflict
        return OverlapBannerModel(
            label: isConflict ? "Conflict" : "Overlap",
            detail: verb + extra,
            files: shownFiles,
            target: top.with,
            isConflict: isConflict,
            signature: sig
        )
    }
}

public struct PingBannerModel: Equatable, Sendable {
    public let ping: RelevancePing
    public let header: String
    public let body: String
    public let extra: Int
    public let canSwitch: Bool

    public init(ping: RelevancePing, header: String, body: String, extra: Int, canSwitch: Bool) {
        self.ping = ping
        self.header = header
        self.body = body
        self.extra = extra
        self.canSwitch = canSwitch
    }
}

public enum PingText {
    /// Non-dismissed pings not in `dismissedIds`, preserving server order (newest first).
    public static func visible(_ pings: [RelevancePing]?, dismissed: Set<String> = []) -> [RelevancePing] {
        (pings ?? []).filter { $0.dismissed != true && !dismissed.contains($0.id) }
    }

    /// Top visible heads-up banner for an open chat, omitting the Switch action when the source session has ended.
    public static func banner(
        _ pings: [RelevancePing]?,
        dismissed: Set<String> = [],
        liveSessions: Set<String>? = nil
    ) -> PingBannerModel? {
        let list = visible(pings, dismissed: dismissed)
        guard let top = list.first else { return nil }
        let whereParts = [OverlapText.harnessLabel(top.fromHarness), top.fromBranch].compactMap { s -> String? in
            guard let s, !s.isEmpty else { return nil }
            return s
        }.joined(separator: ", ")
        let peer = !top.fromTitle.isEmpty && top.fromTitle != top.from ? "\(top.fromTitle) (\(top.from))" : top.from
        let canSwitch = liveSessions.map { $0.contains(top.from) } ?? true
        return PingBannerModel(
            ping: top,
            header: "From \(peer) (\(whereParts))",
            body: top.text,
            extra: max(0, list.count - 1),
            canSwitch: canSwitch
        )
    }
}

public enum HandoffTargets {
    private static let builtInAgentKinds: Set<String> = ["claude", "claude-glm", "codex", "antigravity"]

    /// Available alternative built-in agent harnesses for cross-model handoff (excludes current kind,
    /// unavailable kinds, unsigned Codex, and non-agent/custom kinds).
    public static func available(kinds: [SessionKind], currentKind: String) -> [SessionKind] {
        kinds.filter { k in
            k.available
                && builtInAgentKinds.contains(k.id)
                && k.id != currentKind
                && !(k.id == "codex" && k.note == "not signed in")
        }
    }
}
