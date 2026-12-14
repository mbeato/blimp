// The app's state: which server it's paired with, the live session list from /events, and how the link is
// (in words: "Connecting…" the first time, "Reconnecting…" after, "Tailscale looks off" when that's why).
import BlimpKit
import Foundation
import Observation

enum Connection: Equatable, Sendable {
    case connecting, online
    case offline(String)
    case unauthorized
}

@Observable @MainActor
final class Store {
    var server: ServerLink?
    var sessions: [Session] = []
    /// The server browser's tabs, every folder's (the drawer shows the project's).
    var browserTabs: [BrowserTab] = []
    /// The feed's switch and how many cards haven't been seen, from the events' feed message: the drawer's Feed
    /// button and its dot. Off until blimpd says (an older one never does).
    var feedOn = false
    var feedUnseen = 0
    /// The assistant's switch, from the events' assistant message: Settings' Assistant switch. Off until blimpd says
    /// (an older one never does).
    var assistantOn = false
    /// Available session kinds installed on the server (GET /kinds), refreshed on connect and drawer/chat open.
    var availableKinds: [SessionKind] = []
    /// Workspace channels, thread bindings, and coordinator metadata from /events (nil on older blimpd).
    var channels: ChannelsState? = nil
    /// Scheduled jobs from /events (nil on older blimpd).
    var schedules: [ScheduledJob]? = nil
    /// Ids of scheduled jobs currently running, from /events.
    var runningScheduleIds: [String] = []
    /// Scheduled bot posts from /events (nil on older blimpd).
    var botPosts: [BotPost]? = nil
    /// Switchable model groups and effort levels (GET /models; nil on older blimpd or before load).
    var modelsCatalog: SwitchModelsResponse? = nil
    /// Dismissed overlap banner signatures keyed by session name, persisted across chat navigation.
    var dismissedOverlaps: [String: String] = [:]
    /// Words for a chat's box from elsewhere (the browser's Send to Session): that chat adds them to its box
    /// and sets this back.
    var insert: DraftInsert?
    var connection: Connection = .connecting
    /// The events socket has been open since the server was paired or loaded: a new try is a reconnect.
    private(set) var everOnline = false
    /// blimpd can't be reached, the server is on the tailnet, and the phone has no tailnet address.
    private(set) var tailnetOff = false
    /// blimpd's version, from /health each time the events socket opens (an update restarts it); nil until then.
    private(set) var serverVersion: String?
    /// The server's home folder, from /health as serverVersion is: where the folder browser starts. nil until then.
    private(set) var serverHome: String?
    /// The project the chat is in, kept for the next launch.
    var dir: String? = UserDefaults.standard.string(forKey: "project") {
        didSet { UserDefaults.standard.set(dir, forKey: "project") }
    }
    private nonisolated static let selectedChannelsKey = "selectedChannels"
    /// Per-workspace selected channel id (normalized workspace path -> channel id), persisted in UserDefaults.
    var selectedChannels: [String: String] = Store.loadSelectedChannels() {
        didSet { UserDefaults.standard.set(selectedChannels, forKey: Self.selectedChannelsKey) }
    }

    @ObservationIgnored private var events: Socket?

    var api: API? { server.map { API(server: $0) } }

    /// The Keychain couldn't be read yet, so whether a server is saved isn't known: neither Pair nor
    /// Home shows until it can be (`loadServer` again once the app is active).
    private(set) var waitingForKeychain = false

    init() {
        loadServer()
        // A new network may be Tailscale coming on or going off: say again why it's offline.
        NetworkWatch.shared.onChange = { [weak self] in
            guard let self, case .offline = self.connection else { return }
            self.offline()
        }
    }

    func loadServer() {
        guard server == nil else { return }
        switch Keychain.load() {
        case .server(let link):
            waitingForKeychain = false
            server = link
            connect()
        case .none:
            waitingForKeychain = false
        case .unreadable:
            waitingForKeychain = true
        }
    }

    /// Checks the link against /health first, so a wrong token or address never gets saved.
    func pair(_ link: ServerLink) async throws {
        _ = try await API(server: link).health()
        try Keychain.save(link)
        server = link
        connect()
    }

    func connect() {
        events?.stop()
        events = nil
        guard let server else { return }
        connection = .connecting
        let socket = Socket(
            url: API(server: server).socketURL("/events"),
            onMessage: { [weak self] data in
                guard let self else { return }
                switch EventsMessage.decode(data) {
                case .sessions(let list):
                    self.sessions = list
                case .browser(let tabs):
                    self.browserTabs = tabs
                case .feed(let on, let unseen):
                    self.feedOn = on
                    self.feedUnseen = unseen
                case .assistant(let on):
                    self.assistantOn = on
                case .channels(let state):
                    self.channels = state
                    self.reconcileSelectedChannels(with: state)
                case .schedules(let list, let runningIds):
                    self.schedules = list
                    self.runningScheduleIds = runningIds
                case .botPosts(let posts):
                    self.botPosts = posts
                case .other:
                    break
                }
            },
            onState: { [weak self] state in self?.update(state) })
        events = socket
        socket.start()
    }

    /// Back from the background: the old link may be dead, so don't wait for the 20 s ping to find out.
    /// A link that answers within 3 s is kept.
    func reconnectNow() {
        events?.reconnectNow()
    }

    /// Notifications, unless off in Settings: the token iOS already gave goes to blimpd, and iOS is asked again
    /// (it shows its question only the first time), which gives the token again. Switched off, blimpd is told again
    /// instead: this runs each time the app is online and unlocked, and a stop sent while offline would be lost
    /// (a stop for a phone blimpd doesn't have is harmless).
    func startPush() {
        if Push.off { stopPush(); return }
        if let token = Push.shared.token { sendPushToken(token) }
        Task { await Push.shared.start() }
    }

    /// An older blimpd has no /push/device: this phone then just gets no notifications from it.
    func sendPushToken(_ token: String) {
        guard !Push.off, let api else { return }
        Task { try? await api.registerDevice(token: token, env: Push.env) }
    }

    /// The Settings switch turned off, or signing out: blimpd forgets this phone.
    func stopPush() {
        guard let token = Push.shared.token, let api else { return }
        Task { try? await api.unregisterDevice(token: token) }
    }

    func signOut() {
        stopPush()
        WidgetShare.forget(api: api)
        events?.stop()
        events = nil
        Keychain.clear()
        server = nil
        sessions = []
        browserTabs = []
        feedOn = false
        feedUnseen = 0
        assistantOn = false
        availableKinds = []
        channels = nil
        schedules = nil
        runningScheduleIds = []
        botPosts = nil
        modelsCatalog = nil
        dismissedOverlaps = [:]
        connection = .connecting
        everOnline = false
        tailnetOff = false
        serverVersion = nil
        serverHome = nil
    }

    /// Selected channel id for `dir`, falling back to `#general` if unselected or deleted.
    func channelId(for dir: String) -> String {
        let key = Self.workspaceKey(for: dir)
        guard !key.isEmpty else { return Channels.generalId }
        let candidate = selectedChannels[key]
            ?? selectedChannels.first(where: { Channels.sameDir($0.key, dir) })?.value
            ?? Channels.generalId
        guard let channels else { return candidate }
        let valid = Channels.channelsForWorkspace(channels, workspace: dir)
        return valid.contains(where: { $0.id == candidate }) ? candidate : Channels.generalId
    }

    /// Selects `id` for `dir` under its normalized workspace key (persisted in UserDefaults).
    func selectChannel(_ id: String, for dir: String) {
        let key = Self.workspaceKey(for: dir)
        guard !key.isEmpty else { return }
        let chosen = id.isEmpty ? Channels.generalId : id
        var next = selectedChannels.filter { !Channels.sameDir($0.key, dir) || $0.key == key }
        next[key] = chosen
        if next != selectedChannels {
            selectedChannels = next
        }
    }

    private func reconcileSelectedChannels(with state: ChannelsState) {
        guard !selectedChannels.isEmpty else { return }
        var next = selectedChannels
        for (ws, selectedId) in selectedChannels {
            guard selectedId != Channels.generalId else { continue }
            let valid = Channels.channelsForWorkspace(state, workspace: ws)
            if !valid.contains(where: { $0.id == selectedId }) {
                next[ws] = Channels.generalId
            }
        }
        if next != selectedChannels {
            selectedChannels = next
        }
    }

    private nonisolated static func workspaceKey(for dir: String) -> String {
        Channels.normalizeDir(dir)
    }

    private nonisolated static func loadSelectedChannels() -> [String: String] {
        guard let raw = UserDefaults.standard.dictionary(forKey: selectedChannelsKey) as? [String: String] else {
            return [:]
        }
        var out: [String: String] = [:]
        for (ws, ch) in raw where !ch.isEmpty {
            let key = workspaceKey(for: ws)
            if !key.isEmpty { out[key] = ch }
        }
        return out
    }

    /// Starts (or resumes) a session in `dir`, with `kind`, `prompt`, `channelId`, `model`, and `effort` if given; returns the new session's name.
    func start(
        dir: String,
        kind: String? = nil,
        resume: String? = nil,
        prompt: String? = nil,
        channelId: String? = nil,
        model: String? = nil,
        effort: String? = nil
    ) async throws -> String {
        guard let api else { throw APIError.offline }
        return try await api.start(
            dir: dir,
            kind: kind,
            resume: resume,
            prompt: prompt,
            channelId: channelId,
            model: model,
            effort: effort
        )
    }

    /// Session kinds blimpd can start (empty on an older server or error).
    func kinds() async -> [SessionKind] {
        guard let api else { return [] }
        let fetched = (try? await api.kinds()) ?? []
        if !fetched.isEmpty, server == api.server { availableKinds = fetched }
        return fetched
    }

    /// Refreshes `availableKinds` in the background for handoff and start menus.
    func refreshKinds() {
        guard api != nil else { return }
        Task { _ = await kinds() }
    }

    /// Live overlap awareness & smart heads-ups toggles (GET /siblings).
    func siblings() async throws -> SiblingsStatus {
        guard let api else { throw APIError.offline }
        return try await api.siblings()
    }

    /// Updates server-side overlap awareness and/or smart heads-ups toggles (PUT /siblings).
    func setSiblings(on: Bool? = nil, pings: Bool? = nil) async throws {
        guard let api else { throw APIError.offline }
        try await api.setSiblings(on: on, pings: pings)
    }

    /// Dismisses a smart cross-session heads-up ping on the server (POST /pings/:id/dismiss).
    func dismissPing(id: String) async throws {
        guard let api else { throw APIError.offline }
        try await api.dismissPing(id: id)
    }

    /// Files under `root` on the server, for @ mentions (empty on an older server or error).
    func files(root: String) async -> [String] {
        guard let api else { return [] }
        return (try? await api.files(root: root)) ?? []
    }

    /// Slash commands and shell-mode capability for a session (empty on an older server or error).
    func sessionCommands(name: String) async -> SessionCommands {
        guard let api else { return .none }
        return (try? await api.sessionCommands(name: name)) ?? .none
    }

    /// Sets a manual color dot or icon marker on a session or past conversation.
    func setMarker(key: String, marker: SessionMarker) {
        guard let api else { return }
        Task { try? await api.setMarker(key: key, marker: marker) }
    }

    /// Clears a manual marker on a session or past conversation.
    func clearMarker(key: String) {
        guard let api else { return }
        Task { try? await api.clearMarker(key: key) }
    }

    func end(name: String) async throws {
        guard let api else { throw APIError.offline }
        try await api.end(name: name)
    }

    /// Opens a server browser tab in `dir`; returns its id.
    func openTab(dir: String, url: String = BrowserAddress.home) async throws -> String {
        guard let api else { throw APIError.offline }
        return try await api.openTab(dir: dir, url: url)
    }

    func closeTab(_ id: String) async throws {
        guard let api else { throw APIError.offline }
        try await api.closeTab(id)
    }

    /// Wakes a sleeping tab; returns the new tab's id.
    func wakeTab(_ id: String) async throws -> String {
        guard let api else { throw APIError.offline }
        return try await api.wakeTab(id)
    }

    /// Settings' Assistant switch (PUT /assistant). The events' assistant message says it changed.
    func setAssistant(on: Bool) async throws {
        guard let api else { throw APIError.offline }
        try await api.setAssistant(on: on)
    }

    func models() async throws -> SwitchModelsResponse {
        guard let api else { throw APIError.offline }
        let fetched = try await api.models()
        if server == api.server { modelsCatalog = fetched }
        return fetched
    }

    func channels(dir: String? = nil) async throws -> ChannelsState {
        guard let api else { throw APIError.offline }
        return try await api.channels(dir: dir)
    }

    @discardableResult
    func createChannel(dir: String, name: String) async throws -> Channel {
        guard let api else { throw APIError.offline }
        let created = try await api.createChannel(dir: dir, name: name)
        if server == api.server, let cur = channels {
            var nextWorkspaces = cur.workspaces
            let wsKey = nextWorkspaces.keys.first(where: { Channels.sameDir($0, dir) }) ?? Self.workspaceKey(for: dir)
            let entry = nextWorkspaces[wsKey] ?? WorkspaceChannels(channels: [])
            if !entry.channels.contains(where: { $0.id == created.id }) {
                let nextOrder = entry.order.map { $0.contains(created.id) ? $0 : $0 + [created.id] }
                nextWorkspaces[wsKey] = WorkspaceChannels(channels: entry.channels + [created], order: nextOrder)
                channels = ChannelsState(workspaces: nextWorkspaces, bindings: cur.bindings, coordinators: cur.coordinators)
            }
        }
        return created
    }

    @discardableResult
    func renameChannel(id: String, dir: String, name: String) async throws -> Channel {
        guard let api else { throw APIError.offline }
        let renamed = try await api.renameChannel(id: id, dir: dir, name: name)
        if server == api.server, let cur = channels,
           let wsKey = cur.workspaces.keys.first(where: { Channels.sameDir($0, dir) }),
           let entry = cur.workspaces[wsKey] {
            var nextWorkspaces = cur.workspaces
            let nextChannels = entry.channels.map { $0.id == id ? renamed : $0 }
            nextWorkspaces[wsKey] = WorkspaceChannels(channels: nextChannels, order: entry.order)
            channels = ChannelsState(workspaces: nextWorkspaces, bindings: cur.bindings, coordinators: cur.coordinators)
        }
        return renamed
    }

    func deleteChannel(id: String, dir: String) async throws {
        guard let api else { throw APIError.offline }
        try await api.deleteChannel(id: id, dir: dir)
        if server == api.server, let cur = channels {
            var nextWorkspaces = cur.workspaces
            if let wsKey = nextWorkspaces.keys.first(where: { Channels.sameDir($0, dir) }),
               let entry = nextWorkspaces[wsKey] {
                nextWorkspaces[wsKey] = WorkspaceChannels(
                    channels: entry.channels.filter { $0.id != id },
                    order: entry.order?.filter { $0 != id }
                )
            }
            var nextBindings = cur.bindings
            for (k, b) in cur.bindings where Channels.sameDir(b.workspace, dir) && b.channelId == id {
                nextBindings[k] = ThreadBinding(
                    workspace: b.workspace,
                    channelId: Channels.generalId,
                    pinned: b.pinned,
                    pinnedAt: b.pinnedAt,
                    updatedAt: b.updatedAt
                )
            }
            var nextCoords = cur.coordinators
            if var coords = nextCoords {
                for (k, m) in coords where Channels.sameDir(m.workspace, dir) && m.channelId == id {
                    coords.removeValue(forKey: k)
                }
                nextCoords = coords.isEmpty ? nil : coords
            }
            let updated = ChannelsState(workspaces: nextWorkspaces, bindings: nextBindings, coordinators: nextCoords)
            channels = updated
            reconcileSelectedChannels(with: updated)
        } else if server == api.server, channelId(for: dir) == id {
            selectChannel(Channels.generalId, for: dir)
        }
    }

    @discardableResult
    func bindThread(
        dir: String,
        key: String,
        channelId: String,
        sessionName: String? = nil
    ) async throws -> ThreadBinding {
        guard let api else { throw APIError.offline }
        let binding = try await api.bindThread(dir: dir, key: key, channelId: channelId, sessionName: sessionName)
        recordBinding(binding, key: key, sessionName: sessionName, expectedServer: api.server)
        return binding
    }

    @discardableResult
    func pinThread(
        dir: String,
        key: String,
        pinned: Bool,
        channelId: String? = nil,
        sessionName: String? = nil
    ) async throws -> ThreadBinding {
        guard let api else { throw APIError.offline }
        let binding = try await api.pinThread(
            dir: dir,
            key: key,
            pinned: pinned,
            channelId: channelId,
            sessionName: sessionName
        )
        recordBinding(binding, key: key, sessionName: sessionName, expectedServer: api.server)
        return binding
    }

    private func recordBinding(_ binding: ThreadBinding, key: String, sessionName: String?, expectedServer: ServerLink) {
        guard server == expectedServer, let cur = channels else { return }
        var nextBindings = cur.bindings
        nextBindings[key] = binding
        if let sessionName, !sessionName.isEmpty {
            nextBindings["name:\(sessionName)"] = binding
        }
        channels = ChannelsState(workspaces: cur.workspaces, bindings: nextBindings, coordinators: cur.coordinators)
    }

    func coordinatorMessages(channelId: String, dir: String, limit: Int? = nil) async throws -> CoordinatorMessagesResponse {
        guard let api else { throw APIError.offline }
        return try await api.coordinatorMessages(channelId: channelId, dir: dir, limit: limit)
    }

    @discardableResult
    func wakeCoordinator(channelId: String, dir: String) async throws -> CoordinatorWakeResponse {
        guard let api else { throw APIError.offline }
        return try await api.wakeCoordinator(channelId: channelId, dir: dir)
    }

    @discardableResult
    func setCoordinatorModel(channelId: String, dir: String, model: String?) async throws -> CoordinatorModelResponse {
        guard let api else { throw APIError.offline }
        return try await api.setCoordinatorModel(channelId: channelId, dir: dir, model: model)
    }

    func schedules(dir: String? = nil, channelId: String? = nil) async throws -> SchedulesSnapshot {
        guard let api else { throw APIError.offline }
        return try await api.schedules(dir: dir, channelId: channelId)
    }

    @discardableResult
    func createSchedule(
        dir: String,
        channelId: String,
        name: String,
        enabled: Bool,
        schedule: JobSchedule,
        action: JobAction
    ) async throws -> ScheduledJob {
        guard let api else { throw APIError.offline }
        let created = try await api.createSchedule(
            dir: dir,
            channelId: channelId,
            name: name,
            enabled: enabled,
            schedule: schedule,
            action: action
        )
        if server == api.server, var list = schedules {
            if let idx = list.firstIndex(where: { $0.id == created.id }) {
                list[idx] = created
            } else {
                list.append(created)
            }
            schedules = list
        }
        return created
    }

    @discardableResult
    func updateSchedule(
        id: String,
        name: String? = nil,
        enabled: Bool? = nil,
        channelId: String? = nil,
        schedule: JobSchedule? = nil,
        action: JobAction? = nil
    ) async throws -> ScheduledJob {
        guard let api else { throw APIError.offline }
        let updated = try await api.updateSchedule(
            id: id,
            name: name,
            enabled: enabled,
            channelId: channelId,
            schedule: schedule,
            action: action
        )
        if server == api.server, var list = schedules, let idx = list.firstIndex(where: { $0.id == updated.id }) {
            list[idx] = updated
            schedules = list
        }
        return updated
    }

    func deleteSchedule(id: String) async throws {
        guard let api else { throw APIError.offline }
        try await api.deleteSchedule(id: id)
        if server == api.server {
            schedules?.removeAll { $0.id == id }
            runningScheduleIds.removeAll { $0 == id }
        }
    }

    @discardableResult
    func runSchedule(id: String) async throws -> BotPost {
        guard let api else { throw APIError.offline }
        let post = try await api.runSchedule(id: id)
        if server == api.server, var posts = botPosts {
            if let idx = posts.firstIndex(where: { $0.id == post.id }) {
                posts[idx] = post
            } else {
                posts.append(post)
            }
            botPosts = posts
        }
        return post
    }

    func botPosts(dir: String? = nil, channelId: String? = nil, limit: Int? = nil) async throws -> [BotPost] {
        guard let api else { throw APIError.offline }
        return try await api.botPosts(dir: dir, channelId: channelId, limit: limit)
    }

    @discardableResult
    func markBotPostsSeen(dir: String? = nil, channelId: String? = nil, ids: [String]? = nil) async throws -> Int {
        guard let api else { throw APIError.offline }
        return try await api.markBotPostsSeen(dir: dir, channelId: channelId, ids: ids)
    }

    func deleteBotPost(id: String) async throws {
        guard let api else { throw APIError.offline }
        try await api.deleteBotPost(id: id)
        if server == api.server {
            botPosts?.removeAll { $0.id == id }
        }
    }

    func switchSession(
        name: String,
        kind: String? = nil,
        model: String? = nil,
        effort: String? = nil,
        currentEffort: String? = nil,
        skipHandoff: Bool? = nil
    ) async throws -> SwitchResult {
        guard let api else { throw APIError.offline }
        return try await api.switchSession(
            name: name,
            kind: kind,
            model: model,
            effort: effort,
            currentEffort: currentEffort,
            skipHandoff: skipHandoff
        )
    }

    func cancelSwitch(name: String) async throws {
        guard let api else { throw APIError.offline }
        try await api.cancelSwitch(name: name)
    }

    func integrations() async throws -> [IntegrationView] {
        guard let api else { throw APIError.offline }
        return try await api.integrations()
    }

    func saveIntegration(id: String, input: IntegrationInput) async throws -> IntegrationView {
        guard let api else { throw APIError.offline }
        return try await api.saveIntegration(id: id, input: input)
    }

    func toggleIntegration(id: String, enabled: Bool) async throws -> IntegrationView {
        guard let api else { throw APIError.offline }
        return try await api.toggleIntegration(id: id, enabled: enabled)
    }

    func removeIntegration(id: String) async throws {
        guard let api else { throw APIError.offline }
        try await api.removeIntegration(id: id)
    }

    func testIntegration(id: String) async throws -> IntegrationTestResult {
        guard let api else { throw APIError.offline }
        return try await api.testIntegration(id: id)
    }

    /// An error in plain words for an alert.
    static func words(for error: Error) -> String {
        switch error as? APIError {
        case .offline: "Can't reach the server."
        case .unauthorized: "The server didn't accept this phone's token."
        case .notFound: "Update blimpd on the server."
        case .server(let message): message
        case .other(let message): message
        case nil: error.localizedDescription
        }
    }

    private func update(_ state: SocketState) {
        switch state {
        case .connecting:
            // keep showing why it's offline while it retries
            if case .offline = connection { return }
            connection = .connecting
        case .open:
            connection = .online
            everOnline = true
            tailnetOff = false
            Task { [weak self] in
                guard let api = self?.api, let health = try? await api.health() else { return }
                self?.serverVersion = health.version
                self?.serverHome = health.home
                await WidgetShare.update(api: api) { self?.server == api.server }
                if let fetched = try? await api.kinds(), !fetched.isEmpty, self?.server == api.server {
                    self?.availableKinds = fetched
                }
                if let catalog = try? await api.models(), self?.server == api.server {
                    self?.modelsCatalog = catalog
                }
            }
        case .waiting:
            break
        case .closed(code: 401):
            connection = .unauthorized
        case .closed:
            offline()
        }
    }

    private func offline() {
        tailnetOff = Tailnet.looksOff(server: server?.url.host(), interfaces: Interfaces.ipv4())
        connection = .offline(LinkText.offline(tailnetOff: tailnetOff))
    }
}

/// Words for one chat's box (Store.insert).
struct DraftInsert: Equatable {
    let chat: String
    let text: String
}
