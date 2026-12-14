// blimpd's API types (docs/DESIGN.md). Decoding is lenient: a state or kind this app doesn't
// know yet decodes as unknown/other instead of failing the whole list.
import Foundation

public enum SessionState: String, Codable, Sendable, Equatable {
    case working, waiting, done, unknown
    public init(from decoder: Decoder) throws {
        self = SessionState(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .unknown
    }
}

public enum PromptKind: String, Codable, Sendable, Equatable {
    case permission, question, other
    /// Claude Code asks whether to trust the session's folder, before anything else (blimpd reads it off the screen).
    case trust
    public init(from decoder: Decoder) throws {
        self = PromptKind(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .other
    }
}

public struct QuestionOption: Codable, Sendable, Equatable {
    public let label: String
    public let description: String?
}

public struct Question: Codable, Sendable, Equatable {
    public let question: String
    public let header: String?
    public let multiSelect: Bool
    public let options: [QuestionOption]
    /// Single-choice question whose options have previews on the Mac; blimpd refuses a typed answer on it.
    public let preview: Bool?

    public init(question: String, header: String? = nil, multiSelect: Bool, options: [QuestionOption], preview: Bool? = nil) {
        self.question = question
        self.header = header
        self.multiSelect = multiSelect
        self.options = options
        self.preview = preview
    }
}

public struct Prompt: Codable, Sendable, Equatable {
    public let kind: PromptKind
    public let at: Double
    public let answerable: Bool
    public let tool: String?
    public let summary: String?
    public let options: [String]?
    public let questions: [Question]?
    /// The folder a trust prompt asks about.
    public var folder: String?
    /// A permission's command, file, address or search, so it can be judged away from the terminal (at most
    /// 2000 characters, secrets taken out). Older blimpd: nil.
    public var input: String? = nil
    /// ExitPlanMode's plan, as Markdown (at most 8000 characters). Older blimpd: nil.
    public var plan: String? = nil
    /// The command pushes, deploys, deletes, forces or hard-resets: a Yes there is a careful one. Older blimpd: nil.
    public var risky: Bool? = nil

    /// What the buttons say, in order; the index is what `answer` sends as `pick`.
    public var choices: [String] {
        switch kind {
        case .permission, .trust: options ?? []
        case .question: questions?.first?.options.map(\.label) ?? []
        case .other: []
        }
    }

    /// One set of choices a single pick answers, by a tap or by voice: a permission, or one single-choice
    /// question. Anything more is answered a question at a time (QuestionDraft), by tap only.
    public var singleChoice: Bool {
        guard answerable, !choices.isEmpty else { return false }
        switch kind {
        case .permission, .trust: return true
        case .question: return questions?.count == 1 && questions?.first?.multiSelect == false
        case .other: return false
        }
    }

    /// What the phone reads aloud, naming `agent` ("Claude", "Antigravity", …).
    public func spoken(agent: String) -> String {
        switch kind {
        case .permission:
            var head = "\(agent) wants to continue"
            if let s = summary, let said = Prompt.spokenSummary(s) { head = "\(agent) wants to " + said }
            return (head + ". " + Prompt.askAloud(choices.map(PromptChoices.label(for:)))).trimmingCharacters(in: .whitespaces)
        case .question:
            return (questions ?? []).map { q in
                // SpokenText adds a full stop to a question that has none, which is the break before the options.
                (Prompt.say(q.question) + " " + Prompt.askAloud(q.options.map(\.label))).trimmingCharacters(in: .whitespaces)
            }.joined(separator: " ")
        case .trust:
            let name = folder.map { " " + URL(fileURLWithPath: $0).lastPathComponent } ?? ""
            let who = agent == "Claude" ? "Claude Code" : agent
            return "\(who) asks if you trust the folder\(name). Yes or no?"
        case .other:
            return "\(agent) is asking something. Open it on the Mac."
        }
    }

    /// What the phone reads aloud.
    public var spoken: String { spoken(agent: "Claude") }

    private static func say(_ s: String) -> String { SpokenText.from(markdown: s) }

    // The summary as speech, without reading a long command or a full path.
    private static func spokenSummary(_ s: String) -> String? {
        let verbs: [(String, String, Bool)] = [("Ran ", "run ", false), ("Edited ", "edit ", true), ("Wrote ", "write ", true),
                                                ("Read ", "read ", true), ("Searched for ", "search for ", false)]
        var text = s
        if let v = verbs.first(where: { s.hasPrefix($0.0) }) {
            let parts = String(s.dropFirst(v.0.count)).components(separatedBy: "`")
            let code = parts.indices.filter { $0 % 2 == 1 && $0 < parts.count - 1 }.map { parts[$0] }
            if v.0 == "Ran ", code.contains(where: { $0.count > 40 }) { return "run a command" }
            let joined = parts.enumerated().map { i, p in
                v.2 && i % 2 == 1 ? String(p.split(separator: "/").last ?? Substring(p)) : p
            }.joined()
            text = v.1 + joined
        }
        var said = say(text)
        while let l = said.last, ".!?:".contains(l) { said.removeLast() }
        return said.isEmpty ? nil : said
    }

    // "A, B, or C?" (two: "A or B?"). A long label is cut at " for " or at a comma after its first word.
    private static func askAloud(_ labels: [String]) -> String {
        let short = labels.map { label -> String in
            var cut = label
            if let sp = label.firstIndex(where: { $0.isWhitespace }) {
                let ends = [label.range(of: " for ", range: sp..<label.endIndex)?.lowerBound,
                            label[label.index(after: sp)...].firstIndex(of: ",")].compactMap { $0 }
                if let e = ends.min() { cut = String(label[..<e]) }
            }
            var t = say(cut)
            while let l = t.last, ".!?:".contains(l) { t.removeLast() }
            return t
        }
        switch short.count {
        case 0: return ""
        case 1: return short[0] + "?"
        case 2: return short[0] + " or " + short[1] + "?"
        default: return short.dropLast().joined(separator: ", ") + ", or " + short[short.count - 1] + "?"
        }
    }
}

/// The small model/harness badge blimpd sends for a session (0.3+).
public struct SessionPill: Codable, Sendable, Equatable {
    public let harness: String
    public let text: String

    public init(harness: String, text: String) {
        self.harness = harness
        self.text = text
    }
}

/// Manual color dot or icon marker on a session or past conversation (src/markers.ts).
public struct SessionMarker: Codable, Sendable, Equatable {
    public let kind: String
    public let value: String

    public init(kind: String, value: String) {
        self.kind = kind
        self.value = value
    }

    public static let colors: [String] = ["red", "orange", "yellow", "green", "blue", "purple"]
    public static let icons: [String] = ["star", "bolt", "bug", "lock", "flask", "palette", "rocket", "pin"]
}

/// A kind of session blimpd can start (GET /kinds, src/kinds.ts).
public struct SessionKind: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let label: String
    public let available: Bool
    public let note: String?
    public let harness: String?

    public init(id: String, label: String, available: Bool, note: String? = nil, harness: String? = nil) {
        self.id = id
        self.label = label
        self.available = available
        self.note = note
        self.harness = harness
    }

    private enum CodingKeys: String, CodingKey {
        case id, label, available, note, harness
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        label = try c.decode(String.self, forKey: .label)
        available = try c.decode(Bool.self, forKey: .available)
        note = try? c.decodeIfPresent(String.self, forKey: .note)
        harness = try? c.decodeIfPresent(String.self, forKey: .harness)
    }
}

/// In-chat model or harness switch progress (blimpd's switcher.ts).
public struct SwitchView: Codable, Equatable, Sendable {
    public let state: String
    public let targetKind: String
    public let targetModel: String?
    public let targetEffort: String?
    public let targetLabel: String
    public let mode: String
    public let error: String?

    public init(
        state: String,
        targetKind: String,
        targetModel: String? = nil,
        targetEffort: String? = nil,
        targetLabel: String,
        mode: String,
        error: String? = nil
    ) {
        self.state = state
        self.targetKind = targetKind
        self.targetModel = targetModel
        self.targetEffort = targetEffort
        self.targetLabel = targetLabel
        self.mode = mode
        self.error = error
    }
}

/// A selectable model option inside a harness group (GET /models, src/models.ts).
public struct SwitchModelOption: Codable, Equatable, Sendable, Identifiable {
    public let kind: String
    public let model: String?
    public let label: String
    public let pill: String
    public let efforts: [String]?

    public var id: String { "\(kind):\(model ?? "")" }

    public init(kind: String, model: String? = nil, label: String, pill: String, efforts: [String]? = nil) {
        self.kind = kind
        self.model = model
        self.label = label
        self.pill = pill
        self.efforts = efforts
    }
}

/// A harness group of switchable models (GET /models, src/models.ts).
public struct SwitchModelGroup: Codable, Equatable, Sendable, Identifiable {
    public let harness: String
    public let label: String
    public let options: [SwitchModelOption]

    public var id: String { harness }

    public init(harness: String, label: String, options: [SwitchModelOption]) {
        self.harness = harness
        self.label = label
        self.options = options
    }
}

/// Response from `GET /models`: available model groups and supported effort levels per harness.
public struct SwitchModelsResponse: Codable, Equatable, Sendable {
    public let groups: [SwitchModelGroup]
    public let efforts: [String: [String]]?

    public init(groups: [SwitchModelGroup], efforts: [String: [String]]? = nil) {
        self.groups = groups
        self.efforts = efforts
    }
}

/// Response from `POST /sessions/:name/switch`: either 200 `{ status: "unchanged" }` or 202 `SwitchView`.
public struct SwitchResult: Codable, Equatable, Sendable {
    public let status: String?
    public let state: String?
    public let targetKind: String?
    public let targetModel: String?
    public let targetEffort: String?
    public let targetLabel: String?
    public let mode: String?
    public let error: String?

    public init(
        status: String? = nil,
        state: String? = nil,
        targetKind: String? = nil,
        targetModel: String? = nil,
        targetEffort: String? = nil,
        targetLabel: String? = nil,
        mode: String? = nil,
        error: String? = nil
    ) {
        self.status = status
        self.state = state
        self.targetKind = targetKind
        self.targetModel = targetModel
        self.targetEffort = targetEffort
        self.targetLabel = targetLabel
        self.mode = mode
        self.error = error
    }
}

/// Redacted public view of a shared MCP integration (GET /integrations, src/integrations/store.ts).
public struct IntegrationView: Identifiable, Codable, Equatable, Sendable {
    public let id: String
    public let kind: String
    public let enabled: Bool
    public let url: String?
    public let hasBearerToken: Bool?
    public let headerNames: [String]?
    public let command: String?
    public let args: [String]?
    public let envNames: [String]?
    public let updatedAt: Double

    public init(
        id: String,
        kind: String,
        enabled: Bool,
        url: String? = nil,
        hasBearerToken: Bool? = nil,
        headerNames: [String]? = nil,
        command: String? = nil,
        args: [String]? = nil,
        envNames: [String]? = nil,
        updatedAt: Double
    ) {
        self.id = id
        self.kind = kind
        self.enabled = enabled
        self.url = url
        self.hasBearerToken = hasBearerToken
        self.headerNames = headerNames
        self.command = command
        self.args = args
        self.envNames = envNames
        self.updatedAt = updatedAt
    }
}

/// Wrapper returned by `GET /integrations`.
public struct IntegrationsResponse: Codable, Equatable, Sendable {
    public let integrations: [IntegrationView]

    public init(integrations: [IntegrationView]) {
        self.integrations = integrations
    }
}

/// Write-only payload sent to `PUT /integrations/:id` (omitted optional secrets are preserved by the server).
public struct IntegrationInput: Codable, Equatable, Sendable {
    public let kind: String
    public let enabled: Bool?
    public let url: String?
    public let bearerToken: String?
    public let clearBearerToken: Bool?
    public let headers: [String: String]?
    public let removeHeaders: [String]?
    public let command: String?
    public let args: [String]?
    public let env: [String: String]?
    public let removeEnv: [String]?

    public init(
        kind: String,
        enabled: Bool? = nil,
        url: String? = nil,
        bearerToken: String? = nil,
        clearBearerToken: Bool? = nil,
        headers: [String: String]? = nil,
        removeHeaders: [String]? = nil,
        command: String? = nil,
        args: [String]? = nil,
        env: [String: String]? = nil,
        removeEnv: [String]? = nil
    ) {
        self.kind = kind
        self.enabled = enabled
        self.url = url
        self.bearerToken = bearerToken
        self.clearBearerToken = clearBearerToken
        self.headers = headers
        self.removeHeaders = removeHeaders
        self.command = command
        self.args = args
        self.env = env
        self.removeEnv = removeEnv
    }
}

/// Live MCP connection test result from `POST /integrations/:id/test`.
public struct IntegrationTestResult: Codable, Equatable, Sendable {
    public let ok: Bool
    public let tools: Int?
    public let names: [String]?
    public let error: String?

    public init(ok: Bool, tools: Int? = nil, names: [String]? = nil, error: String? = nil) {
        self.ok = ok
        self.tools = tools
        self.names = names
        self.error = error
    }
}

/// A `/` slash command or skill returned by `GET /sessions/:name/commands` (src/commands.ts).
public struct SlashCommand: Codable, Hashable, Sendable, Identifiable {
    public let name: String
    public let description: String
    /// "command" (built-in) or "skill" (project/user/plugin skill).
    public let group: String
    /// Optional origin tag: "project", "user", "plugin", or nil for built-ins.
    public let source: String?

    public var id: String { "\(group):\(name)" }
    public var isSkill: Bool { group == "skill" }
    public var isProject: Bool { source == "project" }

    public init(name: String, description: String, group: String, source: String? = nil) {
        self.name = name
        self.description = description
        self.group = group
        self.source = source
    }
}

/// Slash commands and `!` shell-mode capability for a session (`GET /sessions/:name/commands`, src/commands.ts).
public struct SessionCommands: Codable, Hashable, Sendable {
    public let slash: Bool
    public let bang: Bool
    public let commands: [SlashCommand]

    public static let none = SessionCommands(slash: false, bang: false, commands: [])

    public init(slash: Bool, bang: Bool, commands: [SlashCommand]) {
        self.slash = slash
        self.bang = bang
        self.commands = commands
    }
}

/// Channel coordinator identity carried on a live coordinator session (src/coordinator.ts).
public struct SessionCoordinator: Codable, Sendable, Equatable {
    public let workspace: String
    public let channelId: String

    public init(workspace: String, channelId: String) {
        self.workspace = workspace
        self.channelId = channelId
    }
}

public struct Session: Codable, Sendable, Equatable, Identifiable {
    public let name: String
    public let created: Double
    public let dir: String
    public let kind: String
    public let label: String?
    public let sessionId: String?
    public let title: String
    public let updatedAt: Double?
    public let state: SessionState
    public let stateSince: Double?
    public let prompt: Prompt?
    /// Claude replied since the phone or the Mac last had it on screen (nil from an older blimpd).
    public var unread: Bool? = nil
    /// Haiku's note on its last turn (nil from an older blimpd, or with names off).
    public var note: Note? = nil
    // blimpd 0.3's, each only when there is some (nil from an older blimpd). One that doesn't decode is
    // nil, not a dropped session.
    /// Background work Claude started: running, or finished in the last 30 minutes.
    public var jobs: [Job]? = nil
    /// How full Claude's context window is, in tokens.
    public var context: ContextWindow? = nil
    /// The folder of Claude's latest line, and the branch checked out there.
    public var git: Git? = nil
    /// On a session that handed off (Continue in new session): how that goes.
    public var handoff: Handoff? = nil
    /// On a session a handoff started: the zmx name of the one it came from.
    public var parent: String? = nil
    /// The commands in Claude's latest reply, newest first: what Run offers (RunnableCommand).
    public var runnable: [String]? = nil
    /// Milliseconds: when that reply began. A run started before it is for an older reply.
    public var runnableAt: Double? = nil
    /// On a run session (kind "run"): its command, the Claude session it's for, and how it ended.
    public var run: Run? = nil
    /// Its checkout, branch and pull requests.
    public var work: Work? = nil
    /// On the assistant's own session (blimpd's assistant.ts): true.
    public var assistant: Bool? = nil
    /// On a session the assistant started or messaged: why, and when.
    public var job: AssistantJob? = nil
    /// Its last turn stopped on a usage limit: when the limit resets, if known.
    public var limit: Limit? = nil
    /// Whether blimpd can serve this session over the chat socket (0.3+; nil from an older blimpd).
    public var chat: Bool? = nil
    /// The session's harness ("claude", "glm", "antigravity", "codex", "shell", "run", "custom").
    public var harness: String? = nil
    /// The compact badge text and harness blimpd computes for this session.
    public var pill: SessionPill? = nil
    /// The active model id, if known.
    public var model: String? = nil
    /// Manual color dot or icon marker, if set.
    public var marker: SessionMarker? = nil
    /// Current reasoning/effort level, if set.
    public var effort: String? = nil
    /// Whether this session is an isolated worker (cannot switch models).
    public var worker: Bool? = nil
    /// Active or failed in-chat model/harness switch state, decoded from `"switch"`.
    public var switchView: SwitchView? = nil
    /// Number of other active sibling sessions in the same git repository (blimpd's siblings.ts).
    public var siblingCount: Int? = nil
    /// Live file overlaps or branch merge conflicts with sibling sessions (blimpd's siblings.ts).
    public var overlaps: [SessionOverlap]? = nil
    /// Targeted semantic relevance heads-ups from related sibling sessions (blimpd's pings.ts).
    public var pings: [RelevancePing]? = nil
    /// Parent repo root for linked git worktrees (src/sessions.ts).
    public var workspaceDir: String? = nil
    /// Workspace channel id (src/channels.ts).
    public var channelId: String? = nil
    /// Whether this thread is pinned inside its channel (src/channels.ts).
    public var pinned: Bool? = nil
    /// Prior session IDs from in-chat model switches (src/channels.ts).
    public var segmentIds: [String]? = nil
    /// Present on on-demand channel coordinator sessions (src/coordinator.ts).
    public var coordinator: SessionCoordinator? = nil

    public init(
        name: String,
        created: Double,
        dir: String,
        kind: String,
        label: String? = nil,
        sessionId: String? = nil,
        title: String,
        updatedAt: Double? = nil,
        state: SessionState,
        stateSince: Double? = nil,
        prompt: Prompt? = nil,
        unread: Bool? = nil,
        note: Note? = nil,
        jobs: [Job]? = nil,
        context: ContextWindow? = nil,
        git: Git? = nil,
        handoff: Handoff? = nil,
        parent: String? = nil,
        runnable: [String]? = nil,
        runnableAt: Double? = nil,
        run: Run? = nil,
        work: Work? = nil,
        assistant: Bool? = nil,
        job: AssistantJob? = nil,
        limit: Limit? = nil,
        chat: Bool? = nil,
        harness: String? = nil,
        pill: SessionPill? = nil,
        model: String? = nil,
        marker: SessionMarker? = nil,
        effort: String? = nil,
        worker: Bool? = nil,
        switchView: SwitchView? = nil,
        siblingCount: Int? = nil,
        overlaps: [SessionOverlap]? = nil,
        pings: [RelevancePing]? = nil,
        workspaceDir: String? = nil,
        channelId: String? = nil,
        pinned: Bool? = nil,
        segmentIds: [String]? = nil,
        coordinator: SessionCoordinator? = nil
    ) {
        self.name = name
        self.created = created
        self.dir = dir
        self.kind = kind
        self.label = label
        self.sessionId = sessionId
        self.title = title
        self.updatedAt = updatedAt
        self.state = state
        self.stateSince = stateSince
        self.prompt = prompt
        self.unread = unread
        self.note = note
        self.jobs = jobs
        self.context = context
        self.git = git
        self.handoff = handoff
        self.parent = parent
        self.runnable = runnable
        self.runnableAt = runnableAt
        self.run = run
        self.work = work
        self.assistant = assistant
        self.job = job
        self.limit = limit
        self.chat = chat
        self.harness = harness
        self.pill = pill
        self.model = model
        self.marker = marker
        self.effort = effort
        self.worker = worker
        self.switchView = switchView
        self.siblingCount = siblingCount
        self.overlaps = overlaps
        self.pings = pings
        self.workspaceDir = workspaceDir
        self.channelId = channelId
        self.pinned = pinned
        self.segmentIds = segmentIds
        self.coordinator = coordinator
    }

    public var id: String { name }
    public var canonicalWorkspace: String { workspaceDir ?? coordinator?.workspace ?? dir }
    public var isCoordinator: Bool { coordinator != nil }
    /// Key used by blimpd's marker routes: conversation UUID when known, else `name:<zmx name>`.
    public var markerKey: String { sessionId ?? "name:\(name)" }
    /// blimpd can show a session as chat only when Claude Code runs in it.
    public var isClaude: Bool { sessionId != nil }
    /// Whether this session runs Antigravity.
    public var isAntigravity: Bool { harness == "antigravity" || kind == "antigravity" }
    /// Whether this session runs Codex (excluding the `codex-login` sign-in helper).
    public var isCodex: Bool { kind != "codex-login" && (harness == "codex" || kind == "codex") }
    /// Whether this session can be shown and used as a chat (Claude, GLM, Antigravity, Codex, or server-marked `chat`).
    public var isChatCapable: Bool { chat == true || isClaude || isAntigravity || isCodex || kind == "claude" || kind.hasPrefix("claude-") }
    /// Whether "Continue in new session" / cross-model handoff is supported (any non-worker agent session with a conversation).
    public var supportsHandoff: Bool { isChatCapable && sessionId != nil && worker != true }
    /// Whether in-chat model/effort switching is allowed for this session.
    public var canSwitchModel: Bool { isChatCapable && worker != true }
    /// Whether a model/effort switch is currently writing a handoff or swapping sessions.
    public var isSwitching: Bool { switchView?.state == "writing" || switchView?.state == "swapping" }
    /// The agent name used in chat copy ("Antigravity", "Codex", "Claude", …).
    public var agentName: String {
        if isAntigravity { return "Antigravity" }
        if isCodex { return "Codex" }
        if harness == "claude" || harness == "glm" || kind == "claude" || kind.hasPrefix("claude-") || isClaude { return "Claude" }
        return label ?? "Claude"
    }
    /// Milliseconds: the latest thing that happened in it.
    public var activity: Double { max(updatedAt ?? 0, stateSince ?? 0, created * 1000) }
}

extension Session {
    private enum CodingKeys: String, CodingKey {
        case name, created, dir, kind, label, sessionId, title, updatedAt, state, stateSince, prompt, unread, note
        case jobs, context, git, handoff, parent, runnable, runnableAt, run, work, assistant, job, limit
        case chat, harness, pill, model, marker, effort, worker
        case switchView = "switch"
        case siblingCount, overlaps, pings
        case workspaceDir, channelId, pinned, segmentIds, coordinator
    }

    // The fields before blimpd 0.3 as the synthesized decoding had them; the newer ones each on their own.
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        name = try c.decode(String.self, forKey: .name)
        created = try c.decode(Double.self, forKey: .created)
        dir = try c.decode(String.self, forKey: .dir)
        kind = try c.decode(String.self, forKey: .kind)
        label = try c.decodeIfPresent(String.self, forKey: .label)
        sessionId = try c.decodeIfPresent(String.self, forKey: .sessionId)
        title = try c.decode(String.self, forKey: .title)
        updatedAt = try c.decodeIfPresent(Double.self, forKey: .updatedAt)
        state = try c.decode(SessionState.self, forKey: .state)
        stateSince = try c.decodeIfPresent(Double.self, forKey: .stateSince)
        prompt = try c.decodeIfPresent(Prompt.self, forKey: .prompt)
        unread = try c.decodeIfPresent(Bool.self, forKey: .unread)
        note = try c.decodeIfPresent(Note.self, forKey: .note)
        // A job this app can't read is left out, not all of them.
        jobs = (try? c.decodeIfPresent([Each<Job>].self, forKey: .jobs))?.compactMap(\.value)
        context = try? c.decodeIfPresent(ContextWindow.self, forKey: .context)
        git = try? c.decodeIfPresent(Git.self, forKey: .git)
        handoff = try? c.decodeIfPresent(Handoff.self, forKey: .handoff)
        parent = try? c.decodeIfPresent(String.self, forKey: .parent)
        runnable = try? c.decodeIfPresent([String].self, forKey: .runnable)
        runnableAt = try? c.decodeIfPresent(Double.self, forKey: .runnableAt)
        run = try? c.decodeIfPresent(Run.self, forKey: .run)
        work = try? c.decodeIfPresent(Work.self, forKey: .work)
        assistant = try? c.decodeIfPresent(Bool.self, forKey: .assistant)
        job = try? c.decodeIfPresent(AssistantJob.self, forKey: .job)
        limit = try? c.decodeIfPresent(Limit.self, forKey: .limit)
        chat = try? c.decodeIfPresent(Bool.self, forKey: .chat)
        harness = try? c.decodeIfPresent(String.self, forKey: .harness)
        pill = try? c.decodeIfPresent(SessionPill.self, forKey: .pill)
        model = try? c.decodeIfPresent(String.self, forKey: .model)
        marker = try? c.decodeIfPresent(SessionMarker.self, forKey: .marker)
        effort = try? c.decodeIfPresent(String.self, forKey: .effort)
        worker = try? c.decodeIfPresent(Bool.self, forKey: .worker)
        switchView = try? c.decodeIfPresent(SwitchView.self, forKey: .switchView)
        siblingCount = try? c.decodeIfPresent(Int.self, forKey: .siblingCount)
        overlaps = (try? c.decodeIfPresent([Each<SessionOverlap>].self, forKey: .overlaps))?.compactMap(\.value)
        pings = (try? c.decodeIfPresent([Each<RelevancePing>].self, forKey: .pings))?.compactMap(\.value)
        workspaceDir = try? c.decodeIfPresent(String.self, forKey: .workspaceDir)
        channelId = try? c.decodeIfPresent(String.self, forKey: .channelId)
        pinned = try? c.decodeIfPresent(Bool.self, forKey: .pinned)
        segmentIds = (try? c.decodeIfPresent([Each<String>].self, forKey: .segmentIds))?.compactMap(\.value)
        coordinator = try? c.decodeIfPresent(SessionCoordinator.self, forKey: .coordinator)
    }
}

// One element of a list, nil when it doesn't decode.
private struct Each<T: Decodable>: Decodable {
    let value: T?
    init(from decoder: Decoder) throws { value = try? T(from: decoder) }
}

public enum JobKind: String, Codable, Sendable, Equatable {
    case bash, monitor, agent, workflow, other
    public init(from decoder: Decoder) throws {
        self = JobKind(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .other
    }
}

public enum JobStatus: String, Codable, Sendable, Equatable {
    case running, done, failed, stopped, unknown
    public init(from decoder: Decoder) throws {
        self = JobStatus(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .unknown
    }
}

/// Background work Claude started (blimpd's activity.ts). Times in ms: the app works out how long it ran.
public struct Job: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let kind: JobKind
    /// What it does: the command's description, the Monitor's, the agent's or workflow's summary.
    public let label: String
    public let startedAt: Double
    public let status: JobStatus
    public var outputFile: String? = nil
    public var endedAt: Double? = nil
    public var exit: Int? = nil
    /// A running command's or Monitor's last output line, at most 10 s old.
    public var lastLine: String? = nil
    /// Short summary of what a finished job did, if available.
    public var summary: String? = nil
}

/// On a session the assistant started or messaged (blimpd's jobs.ts): why, in a few words, and when it last acted on
/// it (ms).
public struct AssistantJob: Codable, Sendable, Equatable {
    public let reason: String
    public let at: Double
}

public struct ContextWindow: Codable, Sendable, Equatable {
    /// Tokens in Claude's context window now, and how many it holds.
    public let used: Int
    public let limit: Int
}

public struct Git: Codable, Sendable, Equatable {
    public let cwd: String
    public var branch: String? = nil
}

public enum HandoffState: String, Codable, Sendable, Equatable {
    case writing, started, failed, unknown
    public init(from decoder: Decoder) throws {
        self = HandoffState(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .unknown
    }
}

/// Continue in new session (blimpd's handoff.ts): agent writes a handoff file, then a new session reads it.
public struct Handoff: Codable, Sendable, Equatable {
    public let state: HandoffState
    /// Once started: the new session's zmx name, and the handoff file.
    public var child: String? = nil
    public var file: String? = nil
    /// Once failed: why, in words for the user.
    public var error: String? = nil
    /// Cross-model handoff target kind when continuing on a different harness (e.g. "codex", "antigravity").
    public var targetKind: String? = nil
}

/// Kind of live overlap between two active sessions in the same git repository (blimpd's siblings.ts).
public enum OverlapKind: String, Codable, Sendable, Equatable {
    case sameCheckout = "same-checkout"
    case fileOverlap = "file-overlap"
    case mergeConflict = "merge-conflict"
    case other

    public init(from decoder: Decoder) throws {
        self = OverlapKind(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .other
    }
}

/// A live file overlap or branch merge conflict with another active sibling session (blimpd's siblings.ts).
public struct SessionOverlap: Codable, Sendable, Equatable {
    public let with: String
    public let withTitle: String
    public let withHarness: String
    public var withBranch: String? = nil
    public let kind: OverlapKind
    public let files: [String]
    public let at: Double

    public init(
        with: String,
        withTitle: String,
        withHarness: String,
        withBranch: String? = nil,
        kind: OverlapKind,
        files: [String],
        at: Double
    ) {
        self.with = with
        self.withTitle = withTitle
        self.withHarness = withHarness
        self.withBranch = withBranch
        self.kind = kind
        self.files = files
        self.at = at
    }
}

/// A targeted cross-session heads-up generated when a related sibling session finishes a turn (blimpd's pings.ts).
public struct RelevancePing: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let from: String
    public let fromTitle: String
    public let fromHarness: String
    public var fromBranch: String? = nil
    public let to: String
    public let text: String
    public let at: Double
    public var injectedAt: Double? = nil
    public var dismissed: Bool? = nil

    public init(
        id: String,
        from: String,
        fromTitle: String,
        fromHarness: String,
        fromBranch: String? = nil,
        to: String,
        text: String,
        at: Double,
        injectedAt: Double? = nil,
        dismissed: Bool? = nil
    ) {
        self.id = id
        self.from = from
        self.fromTitle = fromTitle
        self.fromHarness = fromHarness
        self.fromBranch = fromBranch
        self.to = to
        self.text = text
        self.at = at
        self.injectedAt = injectedAt
        self.dismissed = dismissed
    }
}

/// Response from `GET /siblings`: server-side toggles for overlap awareness and smart cross-session heads-ups.
public struct SiblingsStatus: Codable, Sendable, Equatable {
    public let on: Bool
    public let pings: Bool?

    public init(on: Bool, pings: Bool? = nil) {
        self.on = on
        self.pings = pings
    }
}

/// A command Claude handed over, run in a session of its own (blimpd's runs.ts). Times in ms.
public struct Run: Codable, Sendable, Equatable {
    public let command: String
    /// The zmx name of the Claude session it's for.
    public let parent: String
    public var cwd: String? = nil
    public let startedAt: Double
    /// Both set once it ended.
    public var endedAt: Double? = nil
    public var exit: Int? = nil

    public var ended: Bool { exit != nil }
}

public struct PullRequest: Codable, Sendable, Equatable {
    public let number: Int
    public let title: String
    /// OPEN, MERGED, CLOSED, as gh says it.
    public let state: String
    /// Always http(s): blimpd drops any other.
    public let url: String
    // An open one's, as gh says them (blimpd's work.ts), each only when known. Plain words, so one this app doesn't
    // know yet still decodes (WorkText.pr says nothing for it).
    /// "pass", "fail", "pending".
    public var checks: String? = nil
    /// "approved", "changes", "required".
    public var review: String? = nil
    /// true: it conflicts with its base branch.
    public var conflict: Bool? = nil
}

/// A session whose last turn stopped on a usage limit (blimpd's sessions.ts, limitStop): it reads as done, but waits
/// for the limit to reset. until: ms, when it resets, if the message said; it can be past.
public struct Limit: Codable, Sendable, Equatable {
    public var until: Double? = nil
}

/// Which session is on what (blimpd's work.ts). blimpd 0.3 also sent `clash`: not read, so it decodes all the same.
public struct Work: Codable, Sendable, Equatable {
    public var branch: String? = nil
    public var root: String? = nil
    /// The checkout is a linked worktree, not the repo's main folder.
    public var worktree: Bool? = nil
    /// A linked worktree's repo's main folder (where its common .git is). nil: not a worktree, or an older blimpd.
    public var main: String? = nil
    public var prs: [PullRequest]? = nil
}

/// Where a Claude session stands after its last turn, in Haiku's words (blimpd's notes.ts).
public enum NoteStatus: String, Codable, Sendable, Equatable {
    case done, progress, question
    public init(from decoder: Decoder) throws {
        self = NoteStatus(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .done
    }
}

public struct Note: Codable, Sendable, Equatable {
    public let status: NoteStatus
    public let text: String
    public let at: Double
}

public struct DiffPreview: Codable, Sendable, Equatable {
    public let file: String
    public let path: String
    public let added: Int
    public let removed: Int
    public let lines: [String]
    public let more: Int?

    public init(file: String, path: String, added: Int, removed: Int, lines: [String], more: Int? = nil) {
        self.file = file
        self.path = path
        self.added = added
        self.removed = removed
        self.lines = lines
        self.more = more
    }
}

public struct AgentInfo: Codable, Sendable, Equatable {
    public let id: String?
    public let role: String?
    public let async: Bool?

    public init(id: String? = nil, role: String? = nil, async: Bool? = nil) {
        self.id = id
        self.role = role
        self.async = async
    }
}

public enum ChatRole: String, Codable, Sendable, Equatable {
    case user, assistant, tool, compacted, shell, visual, file, notice
    public init(from decoder: Decoder) throws {
        self = ChatRole(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .tool
    }
}

public struct ChatMessage: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let at: Double
    public let role: ChatRole
    public let text: String?
    public let name: String?
    public let summary: String?
    public let input: String?
    public let output: String?
    public let error: Bool?
    /// A visual's (role visual, a page Claude showed): its title, its copy's id, and true once the copy is no longer
    /// kept. Defaults, so the other roles' messages are made without them.
    public var title: String? = nil
    public var visual: String? = nil
    public var gone: Bool? = nil
    /// A file you sent's (role file, a photo or a video from blimp's uploads folder): its path on the server, and
    /// true for a picture Claude Code attached. Its `name` is the file's name; `gone` once it is no longer kept.
    public var file: String? = nil
    public var image: Bool? = nil
    /// A notice's (role notice): its kind ("error", "peer", "switch") and optional Markdown body (for "peer").
    public var kind: String? = nil
    public var body: String? = nil
    /// Tool completion timestamp (ms), edit/write diff preview, and helper-agent metadata (0.3+).
    public var doneAt: Double? = nil
    public var diff: DiffPreview? = nil
    public var agent: AgentInfo? = nil
    /// Assistant reply metadata: model id and server-measured turn duration in ms (0.3+).
    public var model: String? = nil
    public var durationMs: Double? = nil
    /// Switch notice metadata: true when switched in-place (renders as a compact caption rather than a divider).
    public var inPlace: Bool? = nil
}

public enum ChatEvent: Sendable, Equatable {
    case history([ChatMessage]), append([ChatMessage]), reset, unreadable
    case ack(id: String), failed(id: String, error: String)
    case draft(String), queued([String]), unqueued(id: String, text: String)
    case meta(effort: String?, cost: Double?)
    case other

    private struct TypeOnly: Decodable { let type: String }
    private struct MessagesWire: Decodable { let messages: [ChatMessage]? }
    private struct IdWire: Decodable { let id: String? }
    private struct ErrorWire: Decodable { let id: String?; let error: String? }
    private struct DraftWire: Decodable { let text: String? }
    private struct QueuedWire: Decodable { let messages: [String]? }
    private struct UnqueuedWire: Decodable { let id: String?; let text: String? }
    private struct MetaWire: Decodable { let effort: String?; let cost: Double? }

    public static func decode(_ data: Data) -> ChatEvent {
        let dec = JSONDecoder()
        guard let t = try? dec.decode(TypeOnly.self, from: data) else { return .other }
        switch t.type {
        case "history":
            guard let w = try? dec.decode(MessagesWire.self, from: data) else { return .other }
            return .history(w.messages ?? [])
        case "append":
            guard let w = try? dec.decode(MessagesWire.self, from: data) else { return .other }
            return .append(w.messages ?? [])
        case "reset": return .reset
        case "unreadable": return .unreadable
        case "ack":
            guard let id = (try? dec.decode(IdWire.self, from: data))?.id else { return .other }
            return .ack(id: id)
        case "error":
            guard let w = try? dec.decode(ErrorWire.self, from: data) else { return .other }
            return .failed(id: w.id ?? "", error: w.error ?? "")
        case "draft":
            guard let w = try? dec.decode(DraftWire.self, from: data) else { return .other }
            return .draft(w.text ?? "")
        case "queued":
            guard let w = try? dec.decode(QueuedWire.self, from: data) else { return .other }
            return .queued(w.messages ?? [])
        case "unqueued":
            guard let w = try? dec.decode(UnqueuedWire.self, from: data), let id = w.id else { return .other }
            return .unqueued(id: id, text: w.text ?? "")
        case "meta":
            guard let w = try? dec.decode(MetaWire.self, from: data) else { return .other }
            return .meta(effort: w.effort, cost: w.cost)
        default: return .other
        }
    }
}

public enum EventsMessage: Sendable, Equatable {
    /// The server browser's tabs (Browser.swift), every folder's. The feed's switch and how many cards haven't been
    /// seen (Feed.swift). Whether the assistant is on (Settings' switch). Channels, scheduled jobs, and bot posts.
    case sessions([Session]), browser([BrowserTab]), feed(on: Bool, unseen: Int), assistant(on: Bool)
    case channels(ChannelsState), schedules([ScheduledJob], runningIds: [String]), botPosts([BotPost]), other

    private struct TypeOnly: Decodable { let type: String }
    // One malformed session, tab, schedule, or bot post must not blank the whole list, so each element decodes on its own.
    private struct Lenient<T: Decodable>: Decodable {
        let value: T?
        init(from decoder: Decoder) throws { value = try? T(from: decoder) }
    }
    private struct Wire: Decodable {
        let type: String
        let sessions: [Lenient<Session>]?
        let tabs: [Lenient<BrowserTab>]?
        let on: Bool?
        let unseen: Int?
        let schedules: [Lenient<ScheduledJob>]?
        let runningIds: [Lenient<String>]?
        let posts: [Lenient<BotPost>]?
    }
    private struct ChannelsWire: Decodable {
        let workspaces: [String: Each<WorkspaceChannels>]?
        let bindings: [String: Each<ThreadBinding>]?
        let coordinators: [String: Each<CoordinatorMeta>]?
    }

    public static func decode(_ data: Data) -> EventsMessage {
        let dec = JSONDecoder()
        guard let t = try? dec.decode(TypeOnly.self, from: data) else { return .other }
        switch t.type {
        case "sessions":
            guard let w = try? dec.decode(Wire.self, from: data), let s = w.sessions else { return .other }
            return .sessions(s.compactMap(\.value))
        case "browser":
            guard let w = try? dec.decode(Wire.self, from: data), let tabs = w.tabs else { return .other }
            return .browser(tabs.compactMap(\.value))
        case "feed":
            guard let w = try? dec.decode(Wire.self, from: data), let on = w.on else { return .other }
            return .feed(on: on, unseen: max(0, w.unseen ?? 0))
        case "assistant":
            guard let w = try? dec.decode(Wire.self, from: data), let on = w.on else { return .other }
            return .assistant(on: on)
        case "channels":
            guard let w = try? dec.decode(ChannelsWire.self, from: data),
                  let ws = w.workspaces, let bs = w.bindings else { return .other }
            return .channels(ChannelsState(
                workspaces: ws.compactMapValues(\.value),
                bindings: bs.compactMapValues(\.value),
                coordinators: w.coordinators?.compactMapValues(\.value)
            ))
        case "schedules":
            guard let w = try? dec.decode(Wire.self, from: data), let list = w.schedules else { return .other }
            return .schedules(list.compactMap(\.value), runningIds: (w.runningIds ?? []).compactMap(\.value))
        case "bot-posts":
            guard let w = try? dec.decode(Wire.self, from: data), let posts = w.posts else { return .other }
            return .botPosts(posts.compactMap(\.value))
        default:
            return .other
        }
    }
}

public enum ChatCommand: Encodable, Sendable, Equatable {
    /// `files`: photos and videos uploaded for this message (API.upload), by their paths on the server.
    case input(id: String, text: String, files: [String] = [])
    /// `label` is the choice's text as shown at `pick`: blimpd refuses the answer if that's changed.
    case answer(id: String, at: Double, pick: Int, label: String)
    case interrupt(id: String)
    /// Esc for the prompt that waited since `at`: blimpd presses it only while that prompt is still up.
    case dismiss(id: String, at: Double)
    /// Every question of a dialog at once; `labels` are each question's picked options as shown.
    case answers(id: String, at: Double, answers: [QuestionAnswer], labels: [[String]])
    /// Pulls queued messages back out of the agent's input box so they can be edited.
    case unqueue(id: String)

    /// What blimpd's ack or error names.
    public var id: String {
        switch self {
        case let .input(id, _, _), let .answer(id, _, _, _), let .interrupt(id), let .dismiss(id, _), let .answers(id, _, _, _), let .unqueue(id): id
        }
    }

    private enum Key: String, CodingKey { case type, id, text, at, pick, label, answers, labels, files }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Key.self)
        switch self {
        case let .input(id, text, files):
            try c.encode("input", forKey: .type); try c.encode(id, forKey: .id); try c.encode(text, forKey: .text)
            // Left out when there are none: a blimpd from before files reads the message as it always did.
            if !files.isEmpty { try c.encode(files, forKey: .files) }
        case let .answer(id, at, pick, label):
            try c.encode("answer", forKey: .type); try c.encode(id, forKey: .id); try c.encode(at, forKey: .at); try c.encode(pick, forKey: .pick)
            try c.encode(label, forKey: .label)
        case let .interrupt(id):
            try c.encode("interrupt", forKey: .type); try c.encode(id, forKey: .id)
        case let .dismiss(id, at):
            try c.encode("interrupt", forKey: .type); try c.encode(id, forKey: .id); try c.encode(at, forKey: .at)
        case let .answers(id, at, answers, labels):
            try c.encode("answer", forKey: .type); try c.encode(id, forKey: .id); try c.encode(at, forKey: .at)
            try c.encode(answers, forKey: .answers); try c.encode(labels, forKey: .labels)
        case let .unqueue(id):
            try c.encode("unqueue", forKey: .type); try c.encode(id, forKey: .id)
        }
    }
}

public struct RecentFolder: Codable, Sendable, Equatable { public let dir: String; public let lastUsed: Double }
/// One name in a folder on the computer (GET /fs/list): "dir" or "file", its size and when it last changed (ms).
public struct DirEntry: Codable, Sendable, Equatable, Identifiable {
    public let name: String
    public let kind: String
    public let size: Double
    public let mtime: Double
    public var id: String { name }
    public var isFolder: Bool { kind == "dir" }
}
/// A folder on the computer and what's in it, folders first, A to Z (GET /fs/list).
public struct DirListing: Codable, Sendable, Equatable { public let path: String; public let entries: [DirEntry] }
public struct Conversation: Codable, Sendable, Equatable, Identifiable {
    public let sessionId: String
    public let title: String
    public let updatedAt: Double
    public var unread: Bool? = nil
    public var note: Note? = nil
    public var harness: String? = nil
    public var model: String? = nil
    public var pill: SessionPill? = nil
    public var marker: SessionMarker? = nil
    public var channelId: String? = nil
    public var pinned: Bool? = nil
    public var createdAt: Double? = nil
    public var replyCount: Int? = nil
    public var openingPrompt: String? = nil
    public var id: String { sessionId }

    public init(
        sessionId: String,
        title: String,
        updatedAt: Double,
        unread: Bool? = nil,
        note: Note? = nil,
        harness: String? = nil,
        model: String? = nil,
        pill: SessionPill? = nil,
        marker: SessionMarker? = nil,
        channelId: String? = nil,
        pinned: Bool? = nil,
        createdAt: Double? = nil,
        replyCount: Int? = nil,
        openingPrompt: String? = nil
    ) {
        self.sessionId = sessionId
        self.title = title
        self.updatedAt = updatedAt
        self.unread = unread
        self.note = note
        self.harness = harness
        self.model = model
        self.pill = pill
        self.marker = marker
        self.channelId = channelId
        self.pinned = pinned
        self.createdAt = createdAt
        self.replyCount = replyCount
        self.openingPrompt = openingPrompt
    }
}

extension Conversation {
    private enum CodingKeys: String, CodingKey {
        case sessionId, title, updatedAt, unread, note, harness, model, pill, marker
        case channelId, pinned, createdAt, replyCount, openingPrompt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        sessionId = try c.decode(String.self, forKey: .sessionId)
        title = try c.decode(String.self, forKey: .title)
        updatedAt = try c.decode(Double.self, forKey: .updatedAt)
        unread = try c.decodeIfPresent(Bool.self, forKey: .unread)
        note = try c.decodeIfPresent(Note.self, forKey: .note)
        harness = try? c.decodeIfPresent(String.self, forKey: .harness)
        model = try? c.decodeIfPresent(String.self, forKey: .model)
        pill = try? c.decodeIfPresent(SessionPill.self, forKey: .pill)
        marker = try? c.decodeIfPresent(SessionMarker.self, forKey: .marker)
        channelId = try? c.decodeIfPresent(String.self, forKey: .channelId)
        pinned = try? c.decodeIfPresent(Bool.self, forKey: .pinned)
        createdAt = try? c.decodeIfPresent(Double.self, forKey: .createdAt)
        replyCount = try? c.decodeIfPresent(Int.self, forKey: .replyCount)
        openingPrompt = try? c.decodeIfPresent(String.self, forKey: .openingPrompt)
    }
}

// MARK: - Channels, Coordinators, Schedules & Bot Posts (src/channels.ts, src/coordinator.ts, src/schedules.ts)

public struct Channel: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let name: String
    public let createdAt: Double

    public init(id: String, name: String, createdAt: Double) {
        self.id = id
        self.name = name
        self.createdAt = createdAt
    }
}

public struct WorkspaceChannels: Codable, Sendable, Equatable {
    public let channels: [Channel]
    public let order: [String]?

    public init(channels: [Channel], order: [String]? = nil) {
        self.channels = channels
        self.order = order
    }
}

public struct ThreadBinding: Codable, Sendable, Equatable {
    public let workspace: String
    public let channelId: String
    public let pinned: Bool?
    public let pinnedAt: Double?
    public let updatedAt: Double

    public init(workspace: String, channelId: String, pinned: Bool? = nil, pinnedAt: Double? = nil, updatedAt: Double) {
        self.workspace = workspace
        self.channelId = channelId
        self.pinned = pinned
        self.pinnedAt = pinnedAt
        self.updatedAt = updatedAt
    }
}

public struct CoordinatorMeta: Codable, Sendable, Equatable {
    public let workspace: String
    public let channelId: String
    public let model: String?
    public let updatedAt: Double

    public init(workspace: String, channelId: String, model: String? = nil, updatedAt: Double) {
        self.workspace = workspace
        self.channelId = channelId
        self.model = model
        self.updatedAt = updatedAt
    }
}

public struct ChannelsState: Codable, Sendable, Equatable {
    public let workspaces: [String: WorkspaceChannels]
    public let bindings: [String: ThreadBinding]
    public let coordinators: [String: CoordinatorMeta]?

    public init(
        workspaces: [String: WorkspaceChannels] = [:],
        bindings: [String: ThreadBinding] = [:],
        coordinators: [String: CoordinatorMeta]? = nil
    ) {
        self.workspaces = workspaces
        self.bindings = bindings
        self.coordinators = coordinators
    }

    private enum CodingKeys: String, CodingKey {
        case workspaces, bindings, coordinators
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        if let ws = try c.decodeIfPresent([String: Each<WorkspaceChannels>].self, forKey: .workspaces) {
            workspaces = ws.compactMapValues(\.value)
        } else {
            workspaces = [:]
        }
        if let bs = try c.decodeIfPresent([String: Each<ThreadBinding>].self, forKey: .bindings) {
            bindings = bs.compactMapValues(\.value)
        } else {
            bindings = [:]
        }
        if let cs = try? c.decodeIfPresent([String: Each<CoordinatorMeta>].self, forKey: .coordinators) {
            coordinators = cs.compactMapValues(\.value)
        } else {
            coordinators = nil
        }
    }
}

public struct CoordinatorMessagesResponse: Codable, Sendable, Equatable {
    public let name: String
    public let running: Bool
    public let model: String?
    public let messages: [ChatMessage]

    public init(name: String, running: Bool, model: String? = nil, messages: [ChatMessage]) {
        self.name = name
        self.running = running
        self.model = model
        self.messages = messages
    }
}

public struct CoordinatorWakeResponse: Codable, Sendable, Equatable {
    public let name: String
    public let woke: Bool
    public let model: String?

    public init(name: String, woke: Bool, model: String? = nil) {
        self.name = name
        self.woke = woke
        self.model = model
    }
}

public struct CoordinatorModelResponse: Codable, Sendable, Equatable {
    public let name: String?
    public let model: String?
    public let restarted: Bool?

    public init(name: String? = nil, model: String? = nil, restarted: Bool? = nil) {
        self.name = name
        self.model = model
        self.restarted = restarted
    }
}

public enum JobSchedule: Codable, Sendable, Equatable {
    case every(minutes: Int)
    case cron(expr: String)
    case at(at: Double)

    private enum CodingKeys: String, CodingKey {
        case kind, minutes, expr, at
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try c.decode(String.self, forKey: .kind)
        switch kind {
        case "every":
            self = .every(minutes: try c.decode(Int.self, forKey: .minutes))
        case "cron":
            self = .cron(expr: try c.decode(String.self, forKey: .expr))
        case "at":
            self = .at(at: try c.decode(Double.self, forKey: .at))
        default:
            throw DecodingError.dataCorruptedError(
                forKey: .kind,
                in: c,
                debugDescription: "Unknown JobSchedule kind: \(kind)"
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .every(let minutes):
            try c.encode("every", forKey: .kind)
            try c.encode(minutes, forKey: .minutes)
        case .cron(let expr):
            try c.encode("cron", forKey: .kind)
            try c.encode(expr, forKey: .expr)
        case .at(let at):
            try c.encode("at", forKey: .kind)
            try c.encode(at, forKey: .at)
        }
    }
}

public enum JobMode: String, Codable, Sendable, Equatable {
    case fresh, reuse
    public init(from decoder: Decoder) throws {
        self = JobMode(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .fresh
    }
}

public enum JobPermission: String, Codable, Sendable, Equatable {
    case readonly, worker
    public init(from decoder: Decoder) throws {
        self = JobPermission(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .readonly
    }
}

public enum JobAction: Codable, Sendable, Equatable {
    case shell(command: String)
    case prompt(prompt: String, harnessKind: String, model: String?, effort: String?, mode: JobMode, permission: JobPermission)

    private enum CodingKeys: String, CodingKey {
        case kind, command, prompt, harnessKind, model, effort, mode, permission
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let kind = try c.decode(String.self, forKey: .kind)
        switch kind {
        case "shell":
            self = .shell(command: try c.decode(String.self, forKey: .command))
        case "prompt":
            self = .prompt(
                prompt: try c.decode(String.self, forKey: .prompt),
                harnessKind: try c.decode(String.self, forKey: .harnessKind),
                model: try? c.decodeIfPresent(String.self, forKey: .model),
                effort: try? c.decodeIfPresent(String.self, forKey: .effort),
                mode: (try? c.decodeIfPresent(JobMode.self, forKey: .mode)) ?? .fresh,
                permission: (try? c.decodeIfPresent(JobPermission.self, forKey: .permission)) ?? .readonly
            )
        default:
            throw DecodingError.dataCorruptedError(
                forKey: .kind,
                in: c,
                debugDescription: "Unknown JobAction kind: \(kind)"
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .shell(let command):
            try c.encode("shell", forKey: .kind)
            try c.encode(command, forKey: .command)
        case let .prompt(prompt, harnessKind, model, effort, mode, permission):
            try c.encode("prompt", forKey: .kind)
            try c.encode(prompt, forKey: .prompt)
            try c.encode(harnessKind, forKey: .harnessKind)
            try c.encodeIfPresent(model, forKey: .model)
            try c.encodeIfPresent(effort, forKey: .effort)
            try c.encode(mode, forKey: .mode)
            try c.encode(permission, forKey: .permission)
        }
    }
}

/// Outcome/state of a scheduled job run or bot post (distinct from `JobStatus` on Claude's `Job`).
public enum ScheduledJobStatus: String, Codable, Sendable, Equatable {
    case running, ok, attention, error
    public init(from decoder: Decoder) throws {
        self = ScheduledJobStatus(rawValue: try decoder.singleValueContainer().decode(String.self)) ?? .ok
    }
}

public struct ScheduledJob: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let workspace: String
    public let channelId: String
    public let name: String
    public let enabled: Bool
    public let schedule: JobSchedule
    public let action: JobAction
    public let threadSessionId: String?
    public let threadHarness: String?
    public let createdAt: Double
    public let updatedAt: Double
    public let lastRunAt: Double?
    public let lastStatus: ScheduledJobStatus?
    public let nextRunAt: Double?

    public init(
        id: String,
        workspace: String,
        channelId: String,
        name: String,
        enabled: Bool,
        schedule: JobSchedule,
        action: JobAction,
        threadSessionId: String? = nil,
        threadHarness: String? = nil,
        createdAt: Double,
        updatedAt: Double,
        lastRunAt: Double? = nil,
        lastStatus: ScheduledJobStatus? = nil,
        nextRunAt: Double? = nil
    ) {
        self.id = id
        self.workspace = workspace
        self.channelId = channelId
        self.name = name
        self.enabled = enabled
        self.schedule = schedule
        self.action = action
        self.threadSessionId = threadSessionId
        self.threadHarness = threadHarness
        self.createdAt = createdAt
        self.updatedAt = updatedAt
        self.lastRunAt = lastRunAt
        self.lastStatus = lastStatus
        self.nextRunAt = nextRunAt
    }
}

public struct SchedulesSnapshot: Codable, Sendable, Equatable {
    public let schedules: [ScheduledJob]
    public let runningIds: [String]

    public init(schedules: [ScheduledJob], runningIds: [String] = []) {
        self.schedules = schedules
        self.runningIds = runningIds
    }
}

public struct BotPost: Codable, Sendable, Equatable, Identifiable {
    public let id: String
    public let workspace: String
    public let channelId: String
    public let jobId: String
    public let jobName: String
    public let actionKind: String
    public let status: ScheduledJobStatus
    public let startedAt: Double
    public let endedAt: Double?
    public let summary: String
    public let command: String?
    public let output: String?
    public let exitCode: Int?
    public let threadSessionId: String?
    public let threadHarness: String?
    public let unread: Bool?
    public let seenAt: Double?

    public init(
        id: String,
        workspace: String,
        channelId: String,
        jobId: String,
        jobName: String,
        actionKind: String,
        status: ScheduledJobStatus,
        startedAt: Double,
        endedAt: Double? = nil,
        summary: String,
        command: String? = nil,
        output: String? = nil,
        exitCode: Int? = nil,
        threadSessionId: String? = nil,
        threadHarness: String? = nil,
        unread: Bool? = nil,
        seenAt: Double? = nil
    ) {
        self.id = id
        self.workspace = workspace
        self.channelId = channelId
        self.jobId = jobId
        self.jobName = jobName
        self.actionKind = actionKind
        self.status = status
        self.startedAt = startedAt
        self.endedAt = endedAt
        self.summary = summary
        self.command = command
        self.output = output
        self.exitCode = exitCode
        self.threadSessionId = threadSessionId
        self.threadHarness = threadHarness
        self.unread = unread
        self.seenAt = seenAt
    }
}

public struct Started: Codable, Sendable, Equatable { public let name: String }
public struct Health: Codable, Sendable, Equatable { public let version: String; public let home: String }
