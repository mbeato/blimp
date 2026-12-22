// Channels, channel thread aggregation, timeline interleaving, quiet-when-green bot post rollups,
// schedule formatting & preset validation, and @/^ mention helpers (Swift parity with app/src/lib/channels.ts,
// app/src/components/JobsManager.tsx, and app/src/lib/chatrules.ts).
import Foundation

public struct ChannelThreadItem: Sendable, Equatable, Identifiable {
    public enum Kind: Sendable, Equatable {
        case live(Session)
        case archived(Conversation)
    }

    public let kind: Kind
    public let id: String
    public let channelId: String
    public let pinned: Bool
    public let createdAt: Double
    public let updatedAt: Double
    public let title: String

    public var isLive: Bool {
        if case .live = kind { return true }
        return false
    }

    public var threadKey: String {
        switch kind {
        case .live(let session): session.markerKey
        case .archived(let conv): conv.sessionId
        }
    }

    public var session: Session? {
        if case .live(let session) = kind { return session }
        return nil
    }

    public var conversation: Conversation? {
        if case .archived(let conv) = kind { return conv }
        return nil
    }

    public init(
        kind: Kind,
        id: String,
        channelId: String,
        pinned: Bool,
        createdAt: Double,
        updatedAt: Double,
        title: String
    ) {
        self.kind = kind
        self.id = id
        self.channelId = channelId
        self.pinned = pinned
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.title = title
    }
}

public enum ChannelTimelineEntry: Sendable, Equatable, Identifiable {
    case row(key: String, at: Double, message: ChatMessage)
    case thread(ChannelThreadItem)
    case bot(BotPost)

    public var id: String {
        switch self {
        case .row(let key, _, _): key
        case .thread(let item): item.id
        case .bot(let post): "bot:\(post.id)"
        }
    }

    public var at: Double {
        switch self {
        case .row(_, let at, _): at
        case .thread(let item): item.createdAt
        case .bot(let post): post.startedAt
        }
    }
}

public struct ChannelBadges: Sendable, Equatable {
    public let waiting: Bool
    public let unread: Bool
    public let channelWaiting: Bool
    public let channelUnread: Bool
    public let botAlert: Bool
    public let activeCount: Int
    public let pinnedCount: Int

    public init(
        waiting: Bool = false,
        unread: Bool = false,
        channelWaiting: Bool = false,
        channelUnread: Bool = false,
        botAlert: Bool = false,
        activeCount: Int = 0,
        pinnedCount: Int = 0
    ) {
        self.waiting = waiting
        self.unread = unread
        self.channelWaiting = channelWaiting
        self.channelUnread = channelUnread
        self.botAlert = botAlert
        self.activeCount = activeCount
        self.pinnedCount = pinnedCount
    }
}

public enum SchedulePresetKind: String, CaseIterable, Sendable, Equatable, Hashable, Identifiable {
    case every, daily, weekdays, once, cron
    public var id: String { rawValue }
}

public enum EveryUnit: String, CaseIterable, Sendable, Equatable, Hashable, Identifiable {
    case minutes, hours
    public var id: String { rawValue }
}

public struct ScheduleFormState: Sendable, Equatable {
    public var preset: SchedulePresetKind
    public var everyAmount: Int
    public var everyUnit: EveryUnit
    public var time: Date
    public var onceDate: Date
    public var cronExpr: String

    public init(
        preset: SchedulePresetKind = .every,
        everyAmount: Int = 30,
        everyUnit: EveryUnit = .minutes,
        time: Date = Date(),
        onceDate: Date = Date(),
        cronExpr: String = "0 9 * * *"
    ) {
        self.preset = preset
        self.everyAmount = everyAmount
        self.everyUnit = everyUnit
        self.time = time
        self.onceDate = onceDate
        self.cronExpr = cronExpr
    }
}

public struct ScheduleValidationError: Error, LocalizedError, Sendable, Equatable {
    public let message: String
    public var errorDescription: String? { message }

    public init(_ message: String) {
        self.message = message
    }
}

public enum MentionTrigger: String, CaseIterable, Sendable, Equatable, Hashable {
    case at = "@"
    case caret = "^"
}

public struct MentionToken: Sendable, Equatable {
    public let trigger: MentionTrigger
    public let startOffset: Int
    public let endOffset: Int
    public let query: String

    public init(trigger: MentionTrigger, startOffset: Int, endOffset: Int, query: String) {
        self.trigger = trigger
        self.startOffset = startOffset
        self.endOffset = endOffset
        self.query = query
    }

    public func range(in text: String) -> Range<String.Index>? {
        guard startOffset >= 0, endOffset >= startOffset, endOffset <= text.count,
              let start = text.index(text.startIndex, offsetBy: startOffset, limitedBy: text.endIndex),
              let end = text.index(text.startIndex, offsetBy: endOffset, limitedBy: text.endIndex) else {
            return nil
        }
        return start..<end
    }
}

public struct ModelMentionOption: Sendable, Equatable, Identifiable {
    public let id: String
    public let slug: String
    public let label: String
    public let kind: String
    public let model: String?
    public let harness: String

    public init(
        id: String,
        slug: String,
        label: String,
        kind: String,
        model: String? = nil,
        harness: String
    ) {
        self.id = id
        self.slug = slug
        self.label = label
        self.kind = kind
        self.model = model
        self.harness = harness
    }
}

public struct CoordinatorModelPreset: Identifiable, Sendable, Equatable {
    public let id: String
    public let label: String
    public let model: String?

    public init(id: String, label: String, model: String?) {
        self.id = id
        self.label = label
        self.model = model
    }
}

public struct ChannelLiveSession: Identifiable, Sendable, Equatable {
    public let session: Session
    public let channelId: String
    public let pinned: Bool
    public let title: String
    public let createdAt: Double
    public let updatedAt: Double
    public var id: String { session.name }

    public init(
        session: Session,
        channelId: String,
        pinned: Bool,
        title: String,
        createdAt: Double,
        updatedAt: Double
    ) {
        self.session = session
        self.channelId = channelId
        self.pinned = pinned
        self.title = title
        self.createdAt = createdAt
        self.updatedAt = updatedAt
    }
}

public enum ChannelLinkRef: Sendable, Equatable {
    case live(String)
    case archived(Conversation)
}

public struct ChannelLinkTarget: Sendable, Equatable {
    public let id: String
    public let title: String
    public let ref: ChannelLinkRef

    public init(id: String, title: String, ref: ChannelLinkRef) {
        self.id = id
        self.title = title
        self.ref = ref
    }
}

public enum Channels {
    public static let generalId = "general"
    public static let generalChannel = Channel(id: "general", name: "general", createdAt: 0)
    public static let defaultCoordinatorModelId = "gemini-4-neon-low"
    public static let coordinatorModelPresets: [CoordinatorModelPreset] = [
        CoordinatorModelPreset(id: "default", label: "Neon (Low)", model: nil),
        CoordinatorModelPreset(id: "neon-medium", label: "Neon (Medium)", model: "gemini-4-neon-medium"),
        CoordinatorModelPreset(id: "neon-high", label: "Neon (High)", model: "gemini-4-neon-high"),
        CoordinatorModelPreset(id: "carbon-low", label: "Carbon (Low)", model: "gemini-4-carbon-low"),
        CoordinatorModelPreset(id: "haiku", label: "Haiku", model: "haiku"),
        CoordinatorModelPreset(id: "sonnet", label: "Sonnet", model: "sonnet"),
        CoordinatorModelPreset(id: "fable", label: "Fable", model: "fable"),
        CoordinatorModelPreset(id: "opus", label: "Opus", model: "opus"),
        CoordinatorModelPreset(id: "claude-opus-5-6", label: "Opus 5.6", model: "claude-opus-5-6"),
        CoordinatorModelPreset(id: "claude-sonnet-5-6", label: "Sonnet 5.6", model: "claude-sonnet-5-6"),
    ]

    private static let monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
    private static let maxEveryMinutes = 43_200
    private static let takesModelKinds: Set<String> = ["claude", "antigravity", "codex"]
    private static let excludedPromptKinds: Set<String> = ["shell", "run", "codex-login", "kinds.json"]
    private static let builtinPromptKinds: Set<String> = ["claude", "claude-glm", "codex", "antigravity"]
    private static let supportedCustomPromptHarnesses: Set<String> = ["claude", "glm", "antigravity"]

    // MARK: - Path Normalization

    public static func normalizeDir(_ path: String) -> String {
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        if trimmed.hasPrefix("/") {
            var parts: [Substring] = []
            for seg in trimmed.split(separator: "/", omittingEmptySubsequences: true) {
                if seg == "." { continue }
                if seg == ".." {
                    if !parts.isEmpty { parts.removeLast() }
                } else {
                    parts.append(seg)
                }
            }
            return "/" + parts.joined(separator: "/")
        }
        return trimmed.split(separator: "/", omittingEmptySubsequences: true).joined(separator: "/")
    }

    public static func sameDir(_ a: String, _ b: String) -> Bool {
        let na = normalizeDir(a)
        let nb = normalizeDir(b)
        guard !na.isEmpty, !nb.isEmpty else { return false }
        if na == nb { return true }
        return stripPrivatePrefix(na) == stripPrivatePrefix(nb)
    }

    private static func stripPrivatePrefix(_ path: String) -> String {
        if path == "/private/tmp" || path.hasPrefix("/private/tmp/")
            || path == "/private/var" || path.hasPrefix("/private/var/") {
            return String(path.dropFirst("/private".count))
        }
        return path
    }

    // MARK: - Workspace Channels, Sessions & Bindings

    public static func channelsForWorkspace(_ state: ChannelsState?, workspace: String) -> [Channel] {
        guard let workspaces = state?.workspaces else { return [generalChannel] }
        let entry = workspaces[workspace] ?? workspaces.first(where: { sameDir($0.key, workspace) })?.value
        guard let entry, !entry.channels.isEmpty else { return [generalChannel] }

        var byId: [String: Channel] = [:]
        for ch in entry.channels where ch.id != generalId {
            byId[ch.id] = ch
        }

        var ordered: [Channel] = []
        for id in entry.order ?? [] {
            if let ch = byId.removeValue(forKey: id) {
                ordered.append(ch)
            }
        }
        let remaining = entry.channels
            .enumerated()
            .filter { byId[$0.element.id] != nil }
            .sorted { a, b in
                if a.element.createdAt != b.element.createdAt { return a.element.createdAt < b.element.createdAt }
                return a.offset < b.offset
            }
            .map(\.element)
        ordered.append(contentsOf: remaining)
        return [generalChannel] + ordered
    }

    public static func workspaceSessions(_ sessions: [Session], workspace: String) -> [Session] {
        sessions.filter { $0.assistant != true && $0.coordinator == nil && sameDir($0.canonicalWorkspace, workspace) }
    }

    public static func findChannelCoordinator(_ sessions: [Session], workspace: String, channelId: String) -> Session? {
        sessions.first { session in
            guard let coord = session.coordinator else { return false }
            return sameDir(coord.workspace, workspace) && coord.channelId == channelId
        }
    }

    public static func coordinatorModel(
        for channels: ChannelsState?,
        workspace: String,
        channelId: String,
        liveSession: Session? = nil
    ) -> String? {
        if let coordinators = channels?.coordinators {
            for meta in coordinators.values {
                if sameDir(meta.workspace, workspace) && meta.channelId == channelId {
                    if let model = meta.model?.trimmingCharacters(in: .whitespacesAndNewlines), !model.isEmpty {
                        return model
                    }
                }
            }
        }
        if let model = liveSession?.model?.trimmingCharacters(in: .whitespacesAndNewlines), !model.isEmpty {
            return model
        }
        return nil
    }

    public static func coordinatorModelLabel(_ raw: String?) -> String {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return "Neon (Low)"
        }
        let lower = trimmed.lowercased()
        if lower == defaultCoordinatorModelId {
            return "Neon (Low)"
        }
        if let preset = coordinatorModelPresets.first(where: { $0.model?.lowercased() == lower }) {
            return preset.label
        }
        return ChatFormat.modelName(trimmed)
    }

    public static func isCoordinatorPresetSelected(_ preset: CoordinatorModelPreset, activeModel: String?) -> Bool {
        let trimmed = activeModel?.trimmingCharacters(in: .whitespacesAndNewlines)
        let norm = (trimmed?.isEmpty == false) ? trimmed?.lowercased() : nil
        if let presetModel = preset.model {
            return norm == presetModel.lowercased()
        }
        return norm == nil || norm == defaultCoordinatorModelId
    }

    public static func sessionChannelId(_ s: Session, state: ChannelsState?, workspace: String) -> String {
        let keys = ([s.sessionId, "name:\(s.name)"].compactMap { $0 }) + (s.segmentIds ?? [])
        if let binding = bindingFor(state: state, workspace: workspace, keys: keys) {
            return binding.channelId
        }
        return resolveChannelFallback(s.channelId, state: state, workspace: workspace)
    }

    public static func convChannelId(_ c: Conversation, state: ChannelsState?, workspace: String) -> String {
        if let binding = bindingFor(state: state, workspace: workspace, keys: [c.sessionId]) {
            return binding.channelId
        }
        return resolveChannelFallback(c.channelId, state: state, workspace: workspace)
    }

    public static func sessionPinned(_ s: Session, state: ChannelsState?, workspace: String) -> Bool {
        let keys = ([s.sessionId, "name:\(s.name)"].compactMap { $0 }) + (s.segmentIds ?? [])
        if let binding = bindingFor(state: state, workspace: workspace, keys: keys) {
            return binding.pinned
        }
        return s.pinned == true
    }

    public static func convPinned(_ c: Conversation, state: ChannelsState?, workspace: String) -> Bool {
        if let binding = bindingFor(state: state, workspace: workspace, keys: [c.sessionId]) {
            return binding.pinned
        }
        return c.pinned == true
    }

    private static func bindingFor(
        state: ChannelsState?,
        workspace: String,
        keys: [String]
    ) -> (channelId: String, pinned: Bool)? {
        guard let bindings = state?.bindings else { return nil }
        let validIds = Set(channelsForWorkspace(state, workspace: workspace).map(\.id))
        for key in keys where !key.isEmpty {
            if let b = bindings[key] {
                let channelId = validIds.contains(b.channelId) ? b.channelId : generalId
                return (channelId: channelId, pinned: b.pinned == true)
            }
        }
        return nil
    }

    private static func resolveChannelFallback(_ rawChannelId: String?, state: ChannelsState?, workspace: String) -> String {
        let fallback = rawChannelId ?? generalId
        guard let state, fallback != generalId else { return fallback }
        return channelsForWorkspace(state, workspace: workspace).contains(where: { $0.id == fallback }) ? fallback : generalId
    }

    // MARK: - Bot Posts & Schedules Filtering

    public static func botPostsForChannel(_ posts: [BotPost]?, workspace: String, channelId: String) -> [BotPost] {
        guard let posts, !posts.isEmpty else { return [] }
        return posts
            .filter { sameDir($0.workspace, workspace) && $0.channelId == channelId }
            .sorted { a, b in
                if a.startedAt != b.startedAt { return a.startedAt < b.startedAt }
                return a.id < b.id
            }
    }

    public static func schedulesForChannel(_ schedules: [ScheduledJob]?, workspace: String, channelId: String) -> [ScheduledJob] {
        guard let schedules, !schedules.isEmpty else { return [] }
        return schedules.filter { sameDir($0.workspace, workspace) && $0.channelId == channelId }
    }

    public static func isBotAlert(_ post: BotPost) -> Bool {
        post.unread == true && (post.status == .attention || post.status == .error)
    }

    // MARK: - Channel Threads, Timeline & Badges

    public static func buildChannelThreads(
        channelId: String,
        sessions: [Session],
        conversations: [Conversation],
        state: ChannelsState?,
        workspace: String
    ) -> [ChannelThreadItem] {
        let wsLive = workspaceSessions(sessions, workspace: workspace)
        var liveIds: Set<String> = []
        for s in wsLive {
            if let sid = s.sessionId { liveIds.insert(sid) }
            for seg in s.segmentIds ?? [] { liveIds.insert(seg) }
        }

        var items: [ChannelThreadItem] = []
        for s in wsLive {
            let ch = sessionChannelId(s, state: state, workspace: workspace)
            guard ch == channelId else { continue }
            items.append(ChannelThreadItem(
                kind: .live(s),
                id: "live:\(s.name)",
                channelId: ch,
                pinned: sessionPinned(s, state: state, workspace: workspace),
                createdAt: s.created * 1000,
                updatedAt: s.activity,
                title: s.title.isEmpty ? s.name : s.title
            ))
        }

        for c in conversations {
            if liveIds.contains(c.sessionId) { continue }
            let ch = convChannelId(c, state: state, workspace: workspace)
            guard ch == channelId else { continue }
            items.append(ChannelThreadItem(
                kind: .archived(c),
                id: "archived:\(c.sessionId)",
                channelId: ch,
                pinned: convPinned(c, state: state, workspace: workspace),
                createdAt: c.createdAt ?? c.updatedAt,
                updatedAt: c.updatedAt,
                title: c.title.isEmpty ? c.sessionId : c.title
            ))
        }

        return items.sorted { a, b in
            if a.createdAt != b.createdAt { return a.createdAt < b.createdAt }
            if a.updatedAt != b.updatedAt { return a.updatedAt < b.updatedAt }
            return a.id < b.id
        }
    }

    public static func buildChannelTimeline(
        coordMessages: [ChatMessage],
        threads: [ChannelThreadItem],
        botPosts: [BotPost] = []
    ) -> [ChannelTimelineEntry] {
        let botOwnedSessionIds = Set(botPosts.compactMap(\.threadSessionId).filter { !$0.isEmpty })
        var entries: [(entry: ChannelTimelineEntry, order: Int)] = []
        var order = 0
        var lastRowAt: Double = 0

        for m in coordMessages {
            let at = m.at > 0 ? m.at : lastRowAt
            if at > 0 { lastRowAt = at }
            entries.append((entry: .row(key: "row:\(m.id)", at: at, message: m), order: order))
            order += 1
        }

        for item in threads {
            if case .archived(let conv) = item.kind, !item.pinned, botOwnedSessionIds.contains(conv.sessionId) {
                continue
            }
            entries.append((entry: .thread(item), order: order))
            order += 1
        }

        for post in botPosts {
            entries.append((entry: .bot(post), order: order))
            order += 1
        }

        entries.sort { a, b in
            if a.entry.at != b.entry.at { return a.entry.at < b.entry.at }
            return a.order < b.order
        }
        return entries.map(\.entry)
    }

    public static func channelBadges(
        channelId: String,
        sessions: [Session],
        conversations: [Conversation],
        state: ChannelsState?,
        workspace: String,
        botPosts: [BotPost]? = nil
    ) -> ChannelBadges {
        let items = buildChannelThreads(
            channelId: channelId,
            sessions: sessions,
            conversations: conversations,
            state: state,
            workspace: workspace
        )
        let channelBotPosts = botPostsForChannel(botPosts, workspace: workspace, channelId: channelId)
        let botOwnedSessionIds = Set(channelBotPosts.compactMap(\.threadSessionId).filter { !$0.isEmpty })

        var waiting = false
        var unread = false
        var channelWaiting = false
        var channelUnread = false
        var activeCount = 0
        var pinnedCount = 0

        for item in items {
            if item.pinned { pinnedCount += 1 }
            switch item.kind {
            case .live(let s):
                activeCount += 1
                if s.state == .waiting { waiting = true }
                if s.unread == true { unread = true }
            case .archived(let c):
                if c.unread == true && (item.pinned || !botOwnedSessionIds.contains(c.sessionId)) {
                    unread = true
                    channelUnread = true
                }
            }
        }

        if let coord = findChannelCoordinator(sessions, workspace: workspace, channelId: channelId) {
            if coord.state == .waiting {
                waiting = true
                channelWaiting = true
            }
            if coord.unread == true {
                unread = true
                channelUnread = true
            }
        }

        var botAlert = false
        for post in channelBotPosts where isBotAlert(post) {
            unread = true
            channelUnread = true
            botAlert = true
        }

        return ChannelBadges(
            waiting: waiting,
            unread: unread,
            channelWaiting: channelWaiting,
            channelUnread: channelUnread,
            botAlert: botAlert,
            activeCount: activeCount,
            pinnedCount: pinnedCount
        )
    }

    public static func coordinatorStatusLabel(session: Session?, waking: Bool = false) -> String {
        if waking { return "Waking…" }
        guard let session else { return "Asleep" }
        switch session.state {
        case .waiting: return "Needs you"
        case .working: return "Working"
        case .done, .unknown: return "Ready"
        }
    }

    // MARK: - Nested Channel Live Sessions & Link Targets

    public static func liveSessionsByChannel(
        _ sessions: [Session],
        state: ChannelsState?,
        workspace: String
    ) -> [String: [ChannelLiveSession]] {
        var byChannel: [String: [ChannelLiveSession]] = [:]
        for s in workspaceSessions(sessions, workspace: workspace) {
            let channelId = sessionChannelId(s, state: state, workspace: workspace)
            let trimmedTitle = s.title.trimmingCharacters(in: .whitespacesAndNewlines)
            let item = ChannelLiveSession(
                session: s,
                channelId: channelId,
                pinned: sessionPinned(s, state: state, workspace: workspace),
                title: trimmedTitle.isEmpty ? s.name : trimmedTitle,
                createdAt: s.created * 1000,
                updatedAt: s.activity
            )
            byChannel[channelId, default: []].append(item)
        }
        for key in byChannel.keys {
            byChannel[key]?.sort { a, b in
                let aw = a.session.state == .waiting
                let bw = b.session.state == .waiting
                if aw != bw { return aw }
                if aw {
                    if a.updatedAt != b.updatedAt { return a.updatedAt < b.updatedAt }
                    return a.session.name < b.session.name
                }
                if a.session.created != b.session.created { return a.session.created > b.session.created }
                return a.session.name < b.session.name
            }
        }
        return byChannel
    }

    public static func waitingSummary(_ session: Session) -> String {
        if let asked = Inbox.asked(session.prompt)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !asked.isEmpty {
            return asked
        }
        if let prompt = session.prompt, prompt.kind == .trust {
            if let folder = prompt.folder?.trimmingCharacters(in: .whitespacesAndNewlines),
               !folder.isEmpty {
                let name = Drawer.name(of: folder)
                if !name.isEmpty {
                    return "Trust \(name)?"
                }
            }
            return "Trust folder?"
        }
        if let summary = session.prompt?.summary?.trimmingCharacters(in: .whitespacesAndNewlines),
           !summary.isEmpty {
            return summary
        }
        if let noteText = session.note?.text.trimmingCharacters(in: .whitespacesAndNewlines),
           !noteText.isEmpty {
            return noteText
        }
        return "Waiting for answer"
    }

    public static func buildChannelLinkTargets(
        sessions: [Session],
        earlier: [Conversation],
        workspace: String
    ) -> [String: ChannelLinkTarget] {
        var out: [String: ChannelLinkTarget] = [:]
        let wsLive = workspaceSessions(sessions, workspace: workspace)

        let targets: [(session: Session, target: ChannelLinkTarget)] = wsLive.map { s in
            let trimmed = s.title.trimmingCharacters(in: .whitespacesAndNewlines)
            let title = trimmed.isEmpty ? s.name : s.title
            return (s, ChannelLinkTarget(id: s.name, title: title, ref: .live(s.name)))
        }

        for (s, target) in targets where !s.name.isEmpty {
            if out[s.name] == nil {
                out[s.name] = target
            }
        }
        for (s, target) in targets {
            if let sid = s.sessionId, !sid.isEmpty, out[sid] == nil {
                out[sid] = target
            }
            for seg in s.segmentIds ?? [] where !seg.isEmpty {
                if out[seg] == nil {
                    out[seg] = target
                }
            }
        }

        for c in earlier where !c.sessionId.isEmpty {
            guard out[c.sessionId] == nil else { continue }
            let trimmed = c.title.trimmingCharacters(in: .whitespacesAndNewlines)
            let title = trimmed.isEmpty ? c.sessionId : c.title
            out[c.sessionId] = ChannelLinkTarget(id: c.sessionId, title: title, ref: .archived(c))
        }

        return out
    }

    // MARK: - Schedule Formatting & Form Helpers

    public static func formatScheduleSummary(
        _ schedule: JobSchedule,
        now: Double = Date().timeIntervalSince1970 * 1000,
        calendar: Calendar = .current
    ) -> String {
        switch schedule {
        case .every(let m):
            if m >= 1440 && m % 1440 == 0 { return "Every \(m / 1440)d" }
            if m >= 60 && m % 60 == 0 { return "Every \(m / 60)h" }
            return "Every \(m)m"
        case .cron(let rawExpr):
            let expr = rawExpr.split(whereSeparator: \.isWhitespace).joined(separator: " ")
            let parts = expr.split(separator: " ").map(String.init)
            if parts.count == 5 {
                let (minField, hourField, dom, mon, dow) = (parts[0], parts[1], parts[2], parts[3], parts[4])
                let min = isDigits(minField) ? Int(minField) : nil
                let hour = isDigits(hourField) ? Int(hourField) : nil
                if dom == "*", mon == "*", let min, (0...59).contains(min) {
                    if let hour, (0...23).contains(hour) {
                        let hm = "\(pad2(hour)):\(pad2(min))"
                        if dow == "*" { return "Daily \(hm)" }
                        if dow == "1-5" { return "Weekdays \(hm)" }
                    }
                    if hourField == "*", dow == "*" {
                        return "Hourly :\(pad2(min))"
                    }
                }
            }
            return "Cron: \(expr)"
        case .at(let at):
            let date = Date(timeIntervalSince1970: at / 1000)
            let nowDate = Date(timeIntervalSince1970: now / 1000)
            let comps = calendar.dateComponents([.month, .day, .hour, .minute], from: date)
            let hm = "\(pad2(comps.hour ?? 0)):\(pad2(comps.minute ?? 0))"
            if calendar.isDate(date, inSameDayAs: nowDate) {
                return "Once \(hm)"
            }
            let monthName = monthNames[max(0, min(11, (comps.month ?? 1) - 1))]
            return "Once \(monthName) \(comps.day ?? 1) \(hm)"
        }
    }

    public static func formatNextRun(
        nextRunAt: Double?,
        enabled: Bool,
        running: Bool,
        now: Double = Date().timeIntervalSince1970 * 1000,
        calendar: Calendar = .current
    ) -> String {
        if running { return "Running now" }
        if !enabled { return "Paused" }
        guard let nextRunAt, nextRunAt.isFinite else { return "Completed" }

        let diffMs = nextRunAt - now
        if diffMs <= 0 { return "Due now" }
        if diffMs < 60_000 { return "Next in <1m" }

        let totalMins = Int(floor(diffMs / 60_000))
        if totalMins < 60 { return "Next in \(totalMins)m" }

        let hours = totalMins / 60
        let remMins = totalMins % 60
        if hours < 6 {
            return remMins > 0 ? "Next in \(hours)h \(remMins)m" : "Next in \(hours)h"
        }

        let date = Date(timeIntervalSince1970: nextRunAt / 1000)
        let nowDate = Date(timeIntervalSince1970: now / 1000)
        let comps = calendar.dateComponents([.month, .day, .hour, .minute], from: date)
        let hm = "\(pad2(comps.hour ?? 0)):\(pad2(comps.minute ?? 0))"
        if calendar.isDate(date, inSameDayAs: nowDate) {
            return "Next at \(hm)"
        }
        let monthName = monthNames[max(0, min(11, (comps.month ?? 1) - 1))]
        return "Next \(monthName) \(comps.day ?? 1) \(hm)"
    }

    public static func scheduleToForm(
        _ schedule: JobSchedule? = nil,
        now: Double = Date().timeIntervalSince1970 * 1000,
        calendar: Calendar = .current
    ) -> ScheduleFormState {
        let nowDate = Date(timeIntervalSince1970: now / 1000)
        let defaultTime = calendar.date(bySettingHour: 9, minute: 0, second: 0, of: nowDate) ?? nowDate
        let roundedNextHourMs = ceil((now + 60 * 60_000) / 60_000) * 60_000
        let defaultOnce = Date(timeIntervalSince1970: roundedNextHourMs / 1000)

        var state = ScheduleFormState(
            preset: .every,
            everyAmount: 30,
            everyUnit: .minutes,
            time: defaultTime,
            onceDate: defaultOnce,
            cronExpr: "0 9 * * *"
        )
        guard let schedule else { return state }

        switch schedule {
        case .every(let minutes):
            state.preset = .every
            if minutes >= 60 && minutes % 60 == 0 {
                state.everyAmount = minutes / 60
                state.everyUnit = .hours
            } else {
                state.everyAmount = minutes
                state.everyUnit = .minutes
            }
            return state
        case .at(let at):
            state.preset = .once
            state.onceDate = Date(timeIntervalSince1970: at / 1000)
            return state
        case .cron(let rawExpr):
            let expr = rawExpr.split(whereSeparator: \.isWhitespace).joined(separator: " ")
            let parts = expr.split(separator: " ").map(String.init)
            if parts.count == 5 {
                let (minField, hourField, dom, mon, dow) = (parts[0], parts[1], parts[2], parts[3], parts[4])
                if dom == "*", mon == "*",
                   isDigits(minField), let min = Int(minField), (0...59).contains(min),
                   isDigits(hourField), let hour = Int(hourField), (0...23).contains(hour) {
                    let parsedTime = calendar.date(bySettingHour: hour, minute: min, second: 0, of: nowDate) ?? defaultTime
                    if dow == "*" {
                        state.preset = .daily
                        state.time = parsedTime
                        state.cronExpr = expr
                        return state
                    }
                    if dow == "1-5" {
                        state.preset = .weekdays
                        state.time = parsedTime
                        state.cronExpr = expr
                        return state
                    }
                }
            }
            state.preset = .cron
            state.cronExpr = expr
            return state
        }
    }

    public static func formToSchedule(
        _ form: ScheduleFormState,
        now: Double = Date().timeIntervalSince1970 * 1000,
        calendar: Calendar = .current
    ) -> Result<JobSchedule, ScheduleValidationError> {
        switch form.preset {
        case .every:
            if form.everyAmount < 1 {
                return .failure(ScheduleValidationError(
                    form.everyUnit == .hours
                        ? "Interval must be a whole number of hours (at least 1)."
                        : "Interval must be a whole number of minutes (at least 1)."
                ))
            }
            let (minutes, overflow) = form.everyUnit == .hours
                ? form.everyAmount.multipliedReportingOverflow(by: 60)
                : (form.everyAmount, false)
            if overflow || minutes > maxEveryMinutes {
                return .failure(ScheduleValidationError(
                    form.everyUnit == .hours
                        ? "Interval must be at most 720 hours (30 days)."
                        : "Interval must be at most 43,200 minutes (30 days)."
                ))
            }
            return .success(.every(minutes: minutes))
        case .daily, .weekdays:
            let comps = calendar.dateComponents([.hour, .minute], from: form.time)
            guard let hour = comps.hour, (0...23).contains(hour),
                  let min = comps.minute, (0...59).contains(min) else {
                return .failure(ScheduleValidationError("Choose a valid time between 00:00 and 23:59."))
            }
            let dow = form.preset == .weekdays ? "1-5" : "*"
            return .success(.cron(expr: "\(min) \(hour) * * \(dow)"))
        case .once:
            var comps = calendar.dateComponents([.year, .month, .day, .hour, .minute], from: form.onceDate)
            comps.second = 0
            comps.nanosecond = 0
            guard let date = calendar.date(from: comps) else {
                return .failure(ScheduleValidationError("Choose a valid date and time for a one-shot job."))
            }
            let at = (date.timeIntervalSince1970 * 1000).rounded()
            if at <= now {
                return .failure(ScheduleValidationError("One-shot date and time must be in the future."))
            }
            return .success(.at(at: at))
        case .cron:
            switch validateCronExpression(form.cronExpr) {
            case .success(let expr):
                return .success(.cron(expr: expr))
            case .failure(let error):
                return .failure(error)
            }
        }
    }

    public static func resolveEditorSchedule(
        form: ScheduleFormState,
        enabled: Bool,
        initial: ScheduledJob?,
        now: Double = Date().timeIntervalSince1970 * 1000,
        calendar: Calendar = .current
    ) -> Result<JobSchedule, ScheduleValidationError> {
        if let initial,
           case .at(let initialAt) = initial.schedule,
           form.preset == .once,
           sameMinute(form.onceDate, Date(timeIntervalSince1970: initialAt / 1000), calendar: calendar),
           (!enabled || initialAt > now) {
            return .success(initial.schedule)
        }
        return formToSchedule(form, now: now, calendar: calendar)
    }

    public static func isExpiredOneShot(_ job: ScheduledJob, now: Double = Date().timeIntervalSince1970 * 1000) -> Bool {
        guard !job.enabled, case .at(let at) = job.schedule else { return false }
        return at <= now
    }

    private static func sameMinute(_ a: Date, _ b: Date, calendar: Calendar) -> Bool {
        let ac = calendar.dateComponents([.year, .month, .day, .hour, .minute], from: a)
        let bc = calendar.dateComponents([.year, .month, .day, .hour, .minute], from: b)
        return ac.year == bc.year && ac.month == bc.month && ac.day == bc.day && ac.hour == bc.hour && ac.minute == bc.minute
    }

    private static func validateCronExpression(_ raw: String) -> Result<String, ScheduleValidationError> {
        let expr = raw.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        let fields = expr.split(separator: " ").map(String.init)
        guard fields.count == 5 else {
            return .failure(ScheduleValidationError(
                "Cron expression must have 5 fields (minute hour day-of-month month day-of-week)."
            ))
        }
        let (minField, hourField, domField, monField, dowField) = (fields[0], fields[1], fields[2], fields[3], fields[4])
        if case .failure(let err) = validateCronField(minField, min: 0, max: 59, label: "minute") {
            return .failure(err)
        }
        if case .failure(let err) = validateCronField(hourField, min: 0, max: 23, label: "hour") {
            return .failure(err)
        }
        let dom: Set<Int>
        switch validateCronField(domField, min: 1, max: 31, label: "day-of-month") {
        case .success(let set): dom = set
        case .failure(let err): return .failure(err)
        }
        let months: Set<Int>
        switch validateCronField(monField, min: 1, max: 12, label: "month") {
        case .success(let set): months = set
        case .failure(let err): return .failure(err)
        }
        if case .failure(let err) = validateCronField(dowField, min: 0, max: 7, label: "day-of-week") {
            return .failure(err)
        }

        if domField != "*", dowField == "*" {
            var anyMatch = false
            for m in months {
                let cap = maxDaysForMonth(m)
                if dom.contains(where: { $0 <= cap }) {
                    anyMatch = true
                    break
                }
            }
            if !anyMatch {
                return .failure(ScheduleValidationError("That day of month does not occur in the selected month."))
            }
        }
        return .success(expr)
    }

    private static func validateCronField(
        _ field: String,
        min: Int,
        max: Int,
        label: String
    ) -> Result<Set<Int>, ScheduleValidationError> {
        var out: Set<Int> = []
        for partSub in field.split(separator: ",", omittingEmptySubsequences: false) {
            let part = String(partSub)
            if part.isEmpty {
                return .failure(ScheduleValidationError("Invalid \(label) field in cron expression."))
            }
            let slashParts = part.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
            if slashParts.count > 2 {
                return .failure(ScheduleValidationError("Invalid \(label) field in cron expression."))
            }

            let base = slashParts[0]
            var step = 1
            if slashParts.count == 2 {
                let stepStr = slashParts[1]
                guard isDigits(stepStr), let parsed = Int(stepStr) else {
                    return .failure(ScheduleValidationError("Invalid step in cron \(label) field."))
                }
                guard parsed > 0 else {
                    return .failure(ScheduleValidationError("Cron \(label) step must be greater than 0."))
                }
                step = parsed
            }

            let start: Int
            let end: Int
            if base == "*" {
                start = min
                end = max
            } else if let dash = base.firstIndex(of: "-"),
                      base[..<dash].allSatisfy({ $0.isASCII && $0.isNumber }),
                      base[base.index(after: dash)...].allSatisfy({ $0.isASCII && $0.isNumber }),
                      !base[..<dash].isEmpty,
                      !base[base.index(after: dash)...].isEmpty {
                guard let a = Int(base[..<dash]), let b = Int(base[base.index(after: dash)...]),
                      a >= min, b <= max, a <= b else {
                    return .failure(ScheduleValidationError("Cron \(label) range must be within \(min)–\(max)."))
                }
                start = a
                end = b
            } else if slashParts.count == 1, isDigits(base) {
                guard let val = Int(base), val >= min, val <= max else {
                    return .failure(ScheduleValidationError("Cron \(label) value must be between \(min) and \(max)."))
                }
                start = val
                end = val
            } else {
                return .failure(ScheduleValidationError("Invalid \(label) field in cron expression."))
            }

            var v = start
            while v <= end {
                out.insert(v)
                let (next, overflow) = v.addingReportingOverflow(step)
                if overflow { break }
                v = next
            }
        }
        if out.isEmpty {
            return .failure(ScheduleValidationError("Invalid \(label) field in cron expression."))
        }
        return .success(out)
    }

    private static func maxDaysForMonth(_ month: Int) -> Int {
        switch month {
        case 2: 29
        case 4, 6, 9, 11: 30
        default: 31
        }
    }

    private static func isDigits(_ s: String) -> Bool {
        !s.isEmpty && s.allSatisfy { $0.isASCII && $0.isNumber }
    }

    private static func pad2(_ n: Int) -> String {
        n < 10 ? "0\(n)" : "\(n)"
    }

    // MARK: - @ / ^ Mentions & Model Catalog

    public static func activeMention(
        in text: String,
        cursorOffset: Int,
        allowedTriggers: Set<MentionTrigger> = [.at, .caret]
    ) -> MentionToken? {
        guard !text.isEmpty, cursorOffset > 0, !allowedTriggers.isEmpty else { return nil }
        let chars = Array(text)
        let end = min(cursorOffset, chars.count)
        var i = end
        while i > 0, !chars[i - 1].isWhitespace {
            i -= 1
        }
        guard i < end else { return nil }
        var start = i
        while start < end, chars[start] == "(" || chars[start] == "[" || chars[start] == "{" {
            start += 1
        }
        guard start < end,
              let trigger = MentionTrigger(rawValue: String(chars[start])),
              allowedTriggers.contains(trigger) else {
            return nil
        }
        let query = String(chars[(start + 1)..<end])
        return MentionToken(trigger: trigger, startOffset: start, endOffset: end, query: query)
    }

    public static func isSupportedPromptKind(_ kind: SessionKind) -> Bool {
        if kind.id.isEmpty || excludedPromptKinds.contains(kind.id) { return false }
        if !builtinPromptKinds.contains(kind.id), let harness = kind.harness {
            return supportedCustomPromptHarnesses.contains(harness)
        }
        return true
    }

    public static func buildModelMentionCatalog(
        kinds: [SessionKind],
        models: SwitchModelsResponse?
    ) -> [ModelMentionOption] {
        var out: [ModelMentionOption] = []
        var seenSlugs: Set<String> = []
        let kindById = Dictionary(kinds.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })

        func isAvailable(_ k: SessionKind) -> Bool {
            k.available && !(k.id == "codex" && k.note == "not signed in")
        }

        func add(slug rawSlug: String, label: String, kind: String, model: String?, harness: String) {
            let slug = rawSlug.lowercased()
            guard !slug.isEmpty, seenSlugs.insert(slug).inserted else { return }
            out.append(ModelMentionOption(
                id: slug,
                slug: slug,
                label: label,
                kind: kind,
                model: model,
                harness: harness
            ))
        }

        if let groups = models?.groups {
            for g in groups {
                for opt in g.options {
                    if let k = kindById[opt.kind], !isAvailable(k) { continue }
                    let model = takesModelKinds.contains(opt.kind) ? opt.model : nil
                    let slug = normalizeMentionSlug(opt.label)
                    add(slug: slug, label: opt.label, kind: opt.kind, model: model, harness: g.harness)
                }
            }
        } else if let claudeKind = kindById["claude"], isAvailable(claudeKind) {
            for (slug, label) in [("opus", "Opus"), ("sonnet", "Sonnet"), ("haiku", "Haiku")] {
                add(slug: slug, label: label, kind: "claude", model: slug, harness: "claude")
            }
        }

        for k in kinds {
            if k.id == "codex-login" || k.id == "kinds.json" { continue }
            guard isAvailable(k) else { continue }
            let slug = k.id == "claude-glm" ? "glm" : k.id
            let harness = k.harness ?? harnessForKindId(k.id)
            add(slug: slug, label: k.label, kind: k.id, model: nil, harness: harness)
        }

        return out
    }

    public static func leadingModelMention(
        in text: String,
        catalog: [ModelMentionOption]
    ) -> (option: ModelMentionOption, prompt: String)? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix("@") else { return nil }
        let afterAt = trimmed.dropFirst()
        let tokenEnd = afterAt.firstIndex(where: { !isMentionSlugChar($0) }) ?? afterAt.endIndex
        guard tokenEnd > afterAt.startIndex else { return nil }
        if tokenEnd < afterAt.endIndex, !afterAt[tokenEnd].isWhitespace {
            return nil
        }
        let token = String(afterAt[..<tokenEnd]).lowercased()
        let prompt = String(afterAt[tokenEnd...]).trimmingCharacters(in: .whitespacesAndNewlines)
        guard let option = catalog.first(where: {
            $0.slug.lowercased() == token || $0.model?.lowercased() == token
        }) else {
            return nil
        }
        return (option: option, prompt: prompt)
    }

    private static func isMentionSlugChar(_ ch: Character) -> Bool {
        ch.isASCII && (ch.isLetter || ch.isNumber || ch == "." || ch == "_" || ch == "-")
    }

    private static func normalizeMentionSlug(_ label: String) -> String {
        var out = ""
        var prevDash = false
        for ch in label.lowercased() {
            if isMentionSlugChar(ch) {
                out.append(ch)
                prevDash = false
            } else if !prevDash {
                out.append("-")
                prevDash = true
            }
        }
        while out.hasPrefix("-") { out.removeFirst() }
        while out.hasSuffix("-") { out.removeLast() }
        return out
    }

    private static func harnessForKindId(_ id: String) -> String {
        switch id {
        case "claude": "claude"
        case "claude-glm": "glm"
        case "antigravity": "antigravity"
        case "codex": "codex"
        case "shell": "shell"
        default: "custom"
        }
    }
}
