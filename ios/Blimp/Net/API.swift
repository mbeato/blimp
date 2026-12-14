// blimpd's HTTP API (docs/DESIGN.md "blimpd API"). Every request carries the token and gives up after 10 s.
import BlimpKit
import Foundation

enum APIError: Error, Equatable {
    case unauthorized
    case notFound
    case server(String)
    case offline
    case other(String)
}

struct API {
    let server: ServerLink

    init(server: ServerLink) { self.server = server }

    func health() async throws -> Health {
        try await decode(call("GET", "/health"))
    }

    func folders() async throws -> [RecentFolder] {
        try await decode(call("GET", "/folders/recent"))
    }

    /// The projects hidden from the strip, by folder.
    func hiddenFolders() async throws -> [String] {
        try await decode(call("GET", "/folders/hidden"))
    }

    /// Hides a project from the strip, or shows it again; the folders hidden now.
    func setHidden(dir: String, hidden: Bool) async throws -> [String] {
        struct Body: Encodable { let dir: String; let hidden: Bool }
        return try await decode(call("POST", "/folders/hidden", body: JSONEncoder().encode(Body(dir: dir, hidden: hidden))))
    }

    /// A folder on the computer, inside home: its folders and files.
    func list(path: String) async throws -> DirListing {
        try await decode(call("GET", "/fs/list", query: [URLQueryItem(name: "path", value: path)]))
    }

    /// Makes a folder. One there already: blimpd's "that name is taken".
    func makeFolder(path: String) async throws {
        struct Body: Encodable { let path: String }
        _ = try await call("POST", "/fs/mkdir", body: JSONEncoder().encode(Body(path: path)))
    }

    /// Opens a folder as a project: blimpd shows it again if it was hidden and keeps it in the recent folders, which
    /// it answers with.
    func openFolder(dir: String) async throws -> [RecentFolder] {
        struct Body: Encodable { let dir: String }
        return try await decode(call("POST", "/folders/opened", body: JSONEncoder().encode(Body(dir: dir))))
    }

    /// Notifications to this phone: its device token, and which of Apple's services it's on (development for a build
    /// from Xcode, production for TestFlight). Sending it again is harmless. An older blimpd answers 404.
    func registerDevice(token: String, env: String) async throws {
        struct Body: Encodable { let token: String; let env: String }
        _ = try await call("POST", "/push/device", body: JSONEncoder().encode(Body(token: token, env: env)))
    }

    /// No more notifications to this phone from this server.
    func unregisterDevice(token: String) async throws {
        struct Body: Encodable { let token: String }
        _ = try await call("DELETE", "/push/device", body: JSONEncoder().encode(Body(token: token)))
    }

    /// The widget key: it reads only GET /widget, so the widgets can read it while the phone is locked. An older
    /// blimpd has no such route: "not found".
    func widgetKey() async throws -> String {
        struct Key: Decodable { let key: String }
        let k: Key = try await decode(call("GET", "/widget/key"))
        return k.key
    }

    /// blimpd's widget pings to this phone's widgets: their push token from WidgetKit, and which of Apple's services.
    func registerWidget(token: String, env: String) async throws {
        struct Body: Encodable { let token: String; let env: String }
        _ = try await call("POST", "/push/widget", body: JSONEncoder().encode(Body(token: token, env: env)))
    }

    func unregisterWidget(token: String) async throws {
        struct Body: Encodable { let token: String }
        _ = try await call("DELETE", "/push/widget", body: JSONEncoder().encode(Body(token: token)))
    }

    /// The visual key: it reads visuals' pages and blimp's kit, and nothing else (VisualView). An older blimpd has no
    /// such route: "not found".
    func visualKey() async throws -> String {
        struct Key: Decodable { let key: String }
        let k: Key = try await decode(call("GET", "/visuals/key"))
        return k.key
    }

    func conversations(dir: String) async throws -> [Conversation] {
        try await decode(call("GET", "/conversations", query: [URLQueryItem(name: "dir", value: dir)]))
    }

    /// Session kinds blimpd can start (GET /kinds).
    func kinds() async throws -> [SessionKind] {
        try await decode(call("GET", "/kinds"))
    }

    /// Available switchable model groups and per-harness/per-model effort levels (GET /models).
    func models() async throws -> SwitchModelsResponse {
        try await decode(call("GET", "/models"))
    }

    /// Switches a chat session's model, effort, or harness (POST /sessions/<enc>/switch).
    func switchSession(
        name: String,
        kind: String?,
        model: String?,
        effort: String?,
        currentEffort: String?,
        skipHandoff: Bool?
    ) async throws -> SwitchResult {
        struct Body: Encodable {
            let kind: String?
            let model: String?
            let effort: String?
            let currentEffort: String?
            let skipHandoff: Bool?
        }
        let body = try JSONEncoder().encode(Body(
            kind: kind,
            model: model,
            effort: effort,
            currentEffort: currentEffort,
            skipHandoff: skipHandoff
        ))
        return try await decode(call("POST", "/sessions/\(Self.encodeSegment(name))/switch", encodedPath: true, body: body))
    }

    /// Cancels an active or failed in-chat model/harness switch (DELETE /sessions/<enc>/switch).
    func cancelSwitch(name: String) async throws {
        _ = try await call("DELETE", "/sessions/\(Self.encodeSegment(name))/switch", encodedPath: true)
    }

    /// Shared MCP integrations (GET /integrations).
    func integrations() async throws -> [IntegrationView] {
        let response: IntegrationsResponse = try await decode(call("GET", "/integrations"))
        return response.integrations
    }

    /// Creates or updates a shared MCP integration (PUT /integrations/<enc>).
    func saveIntegration(id: String, input: IntegrationInput) async throws -> IntegrationView {
        let body = try JSONEncoder().encode(input)
        return try await decode(call("PUT", "/integrations/\(Self.encodeSegment(id))", encodedPath: true, body: body))
    }

    /// Enables or disables a shared MCP integration (PATCH /integrations/<enc>).
    func toggleIntegration(id: String, enabled: Bool) async throws -> IntegrationView {
        struct Body: Encodable { let enabled: Bool }
        let body = try JSONEncoder().encode(Body(enabled: enabled))
        return try await decode(call("PATCH", "/integrations/\(Self.encodeSegment(id))", encodedPath: true, body: body))
    }

    /// Removes a shared MCP integration (DELETE /integrations/<enc>).
    func removeIntegration(id: String) async throws {
        _ = try await call("DELETE", "/integrations/\(Self.encodeSegment(id))", encodedPath: true)
    }

    /// Runs a live MCP connection test against a saved integration (POST /integrations/<enc>/test).
    func testIntegration(id: String) async throws -> IntegrationTestResult {
        try await decode(call("POST", "/integrations/\(Self.encodeSegment(id))/test", encodedPath: true, timeout: 20))
    }

    /// Starts a session in `dir` (with `kind`, `resume`, `prompt`, `channelId`, `model`, and `effort` if given);
    /// returns the new session's name.
    func start(
        dir: String,
        kind: String? = nil,
        resume: String? = nil,
        prompt: String? = nil,
        channelId: String? = nil,
        model: String? = nil,
        effort: String? = nil
    ) async throws -> String {
        struct Body: Encodable {
            let dir: String
            let kind: String?
            let resume: String?
            let prompt: String?
            let channelId: String?
            let model: String?
            let effort: String?
        }
        let body = try JSONEncoder().encode(Body(
            dir: dir,
            kind: kind,
            resume: resume,
            prompt: prompt,
            channelId: channelId,
            model: model,
            effort: effort
        ))
        let started: Started = try await decode(call("POST", "/sessions", body: body))
        return started.name
    }

    /// Workspace channels, thread bindings, and coordinator metadata (GET /channels).
    func channels(dir: String? = nil) async throws -> ChannelsState {
        let query = dir.map { [URLQueryItem(name: "dir", value: $0)] } ?? []
        return try await decode(call("GET", "/channels", query: query))
    }

    /// Creates a custom channel in `dir` (POST /channels).
    func createChannel(dir: String, name: String) async throws -> Channel {
        struct Body: Encodable { let dir: String; let name: String }
        let body = try JSONEncoder().encode(Body(dir: dir, name: name))
        return try await decode(call("POST", "/channels", body: body))
    }

    /// Renames a custom channel in `dir` (PATCH /channels/<enc>).
    func renameChannel(id: String, dir: String, name: String) async throws -> Channel {
        struct Body: Encodable { let dir: String; let name: String }
        let body = try JSONEncoder().encode(Body(dir: dir, name: name))
        return try await decode(call("PATCH", "/channels/\(Self.encodeSegment(id))", encodedPath: true, body: body))
    }

    /// Deletes a custom channel in `dir` (DELETE /channels/<enc>?dir=...).
    func deleteChannel(id: String, dir: String) async throws {
        _ = try await call(
            "DELETE",
            "/channels/\(Self.encodeSegment(id))",
            encodedPath: true,
            query: [URLQueryItem(name: "dir", value: dir)]
        )
    }

    /// Assigns a live or archived thread to a channel (PUT /threads/channel).
    @discardableResult
    func bindThread(dir: String, key: String, channelId: String, sessionName: String? = nil) async throws -> ThreadBinding {
        struct Body: Encodable {
            let dir: String
            let key: String
            let channelId: String
            let sessionName: String?
        }
        let body = try JSONEncoder().encode(Body(dir: dir, key: key, channelId: channelId, sessionName: sessionName))
        return try await decode(call("PUT", "/threads/channel", body: body))
    }

    /// Pins or unpins a thread inside its channel (PUT /threads/pin).
    @discardableResult
    func pinThread(
        dir: String,
        key: String,
        pinned: Bool,
        channelId: String? = nil,
        sessionName: String? = nil
    ) async throws -> ThreadBinding {
        struct Body: Encodable {
            let dir: String
            let key: String
            let pinned: Bool
            let channelId: String?
            let sessionName: String?
        }
        let body = try JSONEncoder().encode(Body(
            dir: dir,
            key: key,
            pinned: pinned,
            channelId: channelId,
            sessionName: sessionName
        ))
        return try await decode(call("PUT", "/threads/pin", body: body))
    }

    /// Reads a channel coordinator's history without waking it (GET /channels/<enc>/coordinator/messages?dir=...).
    func coordinatorMessages(channelId: String, dir: String, limit: Int? = nil) async throws -> CoordinatorMessagesResponse {
        var query = [URLQueryItem(name: "dir", value: dir)]
        if let limit { query.append(URLQueryItem(name: "limit", value: String(limit))) }
        return try await decode(call(
            "GET",
            "/channels/\(Self.encodeSegment(channelId))/coordinator/messages",
            encodedPath: true,
            query: query
        ))
    }

    /// Wakes a channel coordinator on demand (POST /channels/<enc>/coordinator/wake).
    @discardableResult
    func wakeCoordinator(channelId: String, dir: String) async throws -> CoordinatorWakeResponse {
        struct Body: Encodable { let dir: String }
        let body = try JSONEncoder().encode(Body(dir: dir))
        return try await decode(call(
            "POST",
            "/channels/\(Self.encodeSegment(channelId))/coordinator/wake",
            encodedPath: true,
            body: body
        ))
    }

    /// Sets or resets (when `model == nil`, encoded as explicit JSON `null`) a channel coordinator's model (PUT /channels/<enc>/coordinator/model).
    @discardableResult
    func setCoordinatorModel(channelId: String, dir: String, model: String?) async throws -> CoordinatorModelResponse {
        struct Body: Encodable {
            let dir: String
            let model: String?

            private enum CodingKeys: String, CodingKey { case dir, model }

            func encode(to encoder: Encoder) throws {
                var c = encoder.container(keyedBy: CodingKeys.self)
                try c.encode(dir, forKey: .dir)
                if let model {
                    try c.encode(model, forKey: .model)
                } else {
                    try c.encodeNil(forKey: .model)
                }
            }
        }
        let body = try JSONEncoder().encode(Body(dir: dir, model: model))
        return try await decode(call(
            "PUT",
            "/channels/\(Self.encodeSegment(channelId))/coordinator/model",
            encodedPath: true,
            body: body
        ))
    }

    /// Scheduled jobs and currently running job ids (GET /schedules).
    func schedules(dir: String? = nil, channelId: String? = nil) async throws -> SchedulesSnapshot {
        var query: [URLQueryItem] = []
        if let dir { query.append(URLQueryItem(name: "dir", value: dir)) }
        if let channelId { query.append(URLQueryItem(name: "channelId", value: channelId)) }
        return try await decode(call("GET", "/schedules", query: query))
    }

    /// Creates a scheduled job in a workspace channel (POST /schedules).
    func createSchedule(
        dir: String,
        channelId: String,
        name: String,
        enabled: Bool,
        schedule: JobSchedule,
        action: JobAction
    ) async throws -> ScheduledJob {
        struct Body: Encodable {
            let dir: String
            let channelId: String
            let name: String
            let enabled: Bool
            let schedule: JobSchedule
            let action: JobAction
        }
        let body = try JSONEncoder().encode(Body(
            dir: dir,
            channelId: channelId,
            name: name,
            enabled: enabled,
            schedule: schedule,
            action: action
        ))
        return try await decode(call("POST", "/schedules", body: body))
    }

    /// Updates fields on a scheduled job (PATCH /schedules/<enc>).
    func updateSchedule(
        id: String,
        name: String? = nil,
        enabled: Bool? = nil,
        channelId: String? = nil,
        schedule: JobSchedule? = nil,
        action: JobAction? = nil
    ) async throws -> ScheduledJob {
        struct Body: Encodable {
            let name: String?
            let enabled: Bool?
            let channelId: String?
            let schedule: JobSchedule?
            let action: JobAction?
        }
        let body = try JSONEncoder().encode(Body(
            name: name,
            enabled: enabled,
            channelId: channelId,
            schedule: schedule,
            action: action
        ))
        return try await decode(call("PATCH", "/schedules/\(Self.encodeSegment(id))", encodedPath: true, body: body))
    }

    /// Deletes a scheduled job (DELETE /schedules/<enc>).
    func deleteSchedule(id: String) async throws {
        _ = try await call("DELETE", "/schedules/\(Self.encodeSegment(id))", encodedPath: true)
    }

    /// Triggers a scheduled job immediately and returns its initial bot post (POST /schedules/<enc>/run).
    @discardableResult
    func runSchedule(id: String) async throws -> BotPost {
        struct Response: Decodable { let post: BotPost }
        let response: Response = try await decode(call("POST", "/schedules/\(Self.encodeSegment(id))/run", encodedPath: true))
        return response.post
    }

    /// Lists scheduled bot posts, optionally filtered by workspace, channel, and limit (GET /bot-posts).
    func botPosts(dir: String? = nil, channelId: String? = nil, limit: Int? = nil) async throws -> [BotPost] {
        struct Response: Decodable { let posts: [BotPost] }
        var query: [URLQueryItem] = []
        if let dir { query.append(URLQueryItem(name: "dir", value: dir)) }
        if let channelId { query.append(URLQueryItem(name: "channelId", value: channelId)) }
        if let limit { query.append(URLQueryItem(name: "limit", value: String(limit))) }
        let response: Response = try await decode(call("GET", "/bot-posts", query: query))
        return response.posts
    }

    /// Marks bot posts seen by workspace/channel or explicit ids (POST /bot-posts/seen).
    @discardableResult
    func markBotPostsSeen(dir: String? = nil, channelId: String? = nil, ids: [String]? = nil) async throws -> Int {
        struct Body: Encodable {
            let dir: String?
            let channelId: String?
            let ids: [String]?
        }
        struct Response: Decodable { let count: Int }
        let body = try JSONEncoder().encode(Body(dir: dir, channelId: channelId, ids: ids))
        let response: Response = try await decode(call("POST", "/bot-posts/seen", body: body))
        return response.count
    }

    /// Deletes a bot post (DELETE /bot-posts/<enc>).
    func deleteBotPost(id: String) async throws {
        _ = try await call("DELETE", "/bot-posts/\(Self.encodeSegment(id))", encodedPath: true)
    }

    /// Sets a manual color dot or icon marker on a session or past conversation (PUT /markers/<key>).
    func setMarker(key: String, marker: SessionMarker) async throws {
        _ = try await call("PUT", "/markers/" + key, body: JSONEncoder().encode(marker))
    }

    /// Clears a manual marker on a session or past conversation (DELETE /markers/<key>).
    func clearMarker(key: String) async throws {
        _ = try await call("DELETE", "/markers/" + key)
    }

    /// Lists project files under `root` on the server (GET /fs/files?root=<root>), for @ mentions.
    func files(root: String) async throws -> [String] {
        struct FilesResponse: Decodable { let files: [String] }
        let response: FilesResponse = try await decode(call("GET", "/fs/files", query: [URLQueryItem(name: "root", value: root)]))
        return response.files
    }

    /// Available `/` slash commands, skills, and `!` shell-mode capability for a session (GET /sessions/<enc>/commands).
    func sessionCommands(name: String) async throws -> SessionCommands {
        try await decode(call("GET", "/sessions/\(Self.encodeSegment(name))/commands", encodedPath: true))
    }

    /// A past conversation's last messages, read without starting Claude.
    func messages(dir: String, conversation: String) async throws -> [ChatMessage] {
        try await decode(call("GET", "/conversations/\(conversation)/messages", query: [URLQueryItem(name: "dir", value: dir)]))
    }

    /// The conversation is on screen: its replies so far are read, here and on the Mac.
    func seen(_ conversation: String) async throws {
        struct Body: Encodable { let sessionId: String }
        _ = try await call("POST", "/seen", body: JSONEncoder().encode(Body(sessionId: conversation)))
    }

    func end(name: String) async throws {
        _ = try await call("DELETE", "/sessions/" + name)
    }

    /// Answers what the session asks without a chat open: a pick, every question, Esc, or no and why. blimpd
    /// types it only while that prompt is still up; otherwise APIError.server says why ("the question changed").
    func answer(name: String, _ request: AnswerRequest) async throws {
        _ = try await call("POST", "/sessions/" + name + "/answer", body: JSONEncoder().encode(request))
    }

    /// Continue in new session: the agent writes a handoff, then a new linked session (same kind by default, or
    /// `kind` for cross-model handoff) reads it. Returns the handoff as it starts (writing).
    /// An older blimpd: APIError.server("not found"), which HandoffText.failure turns into "update it".
    func handoff(name: String, kind: String? = nil) async throws -> Handoff {
        var body: Data? = nil
        if let kind {
            struct Body: Encodable { let kind: String }
            body = try JSONEncoder().encode(Body(kind: kind))
        }
        return try await decode(call("POST", "/sessions/\(Self.encodeSegment(name))/handoff", encodedPath: true, body: body))
    }

    /// Live conflict radar & smart cross-session heads-ups toggles (GET /siblings; older blimpd: 404).
    func siblings() async throws -> SiblingsStatus {
        try await decode(call("GET", "/siblings"))
    }

    /// Updates server-side overlap awareness and/or smart cross-session heads-ups toggles (PUT /siblings).
    func setSiblings(on: Bool? = nil, pings: Bool? = nil) async throws {
        struct Body: Encodable { let on: Bool?; let pings: Bool? }
        _ = try await call("PUT", "/siblings", body: JSONEncoder().encode(Body(on: on, pings: pings)))
    }

    /// Dismisses a smart cross-session heads-up ping on the server (POST /pings/<enc>/dismiss).
    func dismissPing(id: String) async throws {
        _ = try await call("POST", "/pings/\(Self.encodeSegment(id))/dismiss", encodedPath: true)
    }

    /// Runs a command Claude handed over (one of Session.runnable) for that Claude session, in a run session
    /// of its own; returns the run session's name.
    func run(session: String, command: String) async throws -> String {
        struct Body: Encodable { let session: String; let command: String }
        let started: Started = try await decode(call("POST", "/runs", body: JSONEncoder().encode(Body(session: session, command: command))))
        return started.name
    }

    /// Types an ended run's exit code and last output lines into its Claude session.
    func sendRunResult(name: String) async throws {
        _ = try await call("POST", "/runs/" + name + "/send")
    }

    /// Opens a server browser tab at `url` in `dir`; returns its id.
    func openTab(dir: String, url: String) async throws -> String {
        struct Body: Encodable { let dir: String; let url: String }
        struct Opened: Decodable { let id: String }
        let opened: Opened = try await decode(call("POST", "/browser/tabs", body: JSONEncoder().encode(Body(dir: dir, url: url))))
        return opened.id
    }

    func closeTab(_ id: String) async throws {
        _ = try await call("DELETE", "/browser/tabs/" + id)
    }

    /// Wakes a sleeping tab: blimpd opens its address again, as a tab with a new id; returns that id.
    func wakeTab(_ id: String) async throws -> String {
        struct Woken: Decodable { let id: String }
        let woken: Woken = try await decode(call("POST", "/browser/tabs/" + id + "/wake"))
        return woken.id
    }

    /// The feed: its unseen cards in order, the saved ones, each source's last run, and when the next run starts.
    func feed() async throws -> Feed {
        try await decode(call("GET", "/feed"))
    }

    /// Cards the phone showed and moved past: they don't come back.
    func feedSeen(ids: [String]) async throws {
        struct Body: Encodable { let ids: [String] }
        _ = try await call("POST", "/feed/seen", body: JSONEncoder().encode(Body(ids: ids)))
    }

    func feedSaved(id: String, saved: Bool) async throws {
        struct Body: Encodable { let id: String; let saved: Bool }
        _ = try await call("POST", "/feed/saved", body: JSONEncoder().encode(Body(id: id, saved: saved)))
    }

    /// The assistant's switch: on, blimpd keeps its chat running; off ends it (its folder and conversations stay). An
    /// older blimpd has no such route: "not found".
    func setAssistant(on: Bool) async throws {
        struct Body: Encodable { let on: Bool }
        _ = try await call("PUT", "/assistant", body: JSONEncoder().encode(Body(on: on)))
    }

    /// A WebSocket address on this server: ws for http, wss for https, the token in the query
    /// (a WebSocket handshake can't carry the Authorization header here).
    /// Hands a photo or a video to blimpd for a session (POST /uploads): where blimpd saved it, to send with a
    /// message (ChatCommand.input's files). The file goes up from disk, and is given 10 minutes between two
    /// packets, not 10 s in all. An older blimpd has no such route: "not found".
    func upload(file: URL, name: String) async throws -> String {
        var c = components("/uploads")
        c.queryItems = [URLQueryItem(name: "name", value: name)]
        guard let url = c.url else { throw APIError.other("bad address") }
        var req = URLRequest(url: url, timeoutInterval: 600)
        req.httpMethod = "POST"
        req.setValue("Bearer \(server.token)", forHTTPHeaderField: "Authorization")
        req.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        let data: Data, response: URLResponse
        do {
            (data, response) = try await URLSession.shared.upload(for: req, fromFile: file)
        } catch let e as URLError where e.code == .cancelled {
            throw CancellationError()
        } catch let e as URLError where API.offlineCodes.contains(e.code) {
            throw APIError.offline
        } catch {
            throw APIError.other(error.localizedDescription)
        }
        struct Saved: Decodable { let path: String }
        let saved: Saved = try decode(try Self.checked(data, response))
        return saved.path
    }

    /// A file under the home folder as blimpd sends it (GET /fs/file, at most 50 MB): a picture you sent, for
    /// the chat (SentFile).
    func file(path: String) async throws -> Data {
        try await call("GET", "/fs/file", query: [URLQueryItem(name: "path", value: path)])
    }

    func socketURL(_ path: String, query: [URLQueryItem] = []) -> URL {
        var c = components(path)
        c.scheme = c.scheme?.lowercased() == "https" ? "wss" : "ws"
        c.queryItems = [URLQueryItem(name: "token", value: server.token)] + query
        return c.url!
    }

    private static let pathSegmentAllowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))

    private static func encodeSegment(_ value: String) -> String {
        value.addingPercentEncoding(withAllowedCharacters: pathSegmentAllowed) ?? value
    }

    private func components(_ path: String, encoded: Bool = false) -> URLComponents {
        var c = URLComponents(url: server.url, resolvingAgainstBaseURL: false)!
        if encoded {
            c.percentEncodedPath += path
        } else {
            c.path += path
        }
        return c
    }

    private func call(
        _ method: String,
        _ path: String,
        encodedPath: Bool = false,
        query: [URLQueryItem] = [],
        body: Data? = nil,
        timeout: TimeInterval = 10
    ) async throws -> Data {
        var c = components(path, encoded: encodedPath)
        if !query.isEmpty {
            c.queryItems = query
            // URLComponents leaves "+" as is, and blimpd reads it as a space
            c.percentEncodedQuery = c.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
        }
        guard let url = c.url else { throw APIError.other("bad address") }
        var req = URLRequest(url: url, timeoutInterval: timeout)
        req.httpMethod = method
        req.setValue("Bearer \(server.token)", forHTTPHeaderField: "Authorization")
        if let body {
            req.httpBody = body
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let data: Data, response: URLResponse
        do {
            (data, response) = try await URLSession.shared.data(for: req)
        } catch let e as URLError where API.offlineCodes.contains(e.code) {
            throw APIError.offline
        } catch {
            throw APIError.other(error.localizedDescription)
        }
        return try Self.checked(data, response)
    }

    /// The reply's body, or what went wrong: a refused token, blimpd's own reason, or its status.
    private static func checked(_ data: Data, _ response: URLResponse) throws -> Data {
        guard let http = response as? HTTPURLResponse else { throw APIError.other("not an HTTP reply") }
        if http.statusCode == 401 { throw APIError.unauthorized }
        if http.statusCode == 404 {
            struct Failure: Decodable { let error: String }
            if let f = try? JSONDecoder().decode(Failure.self, from: data),
               !f.error.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
               f.error != "not found" {
                throw APIError.server(f.error)
            }
            throw APIError.notFound
        }
        guard (200..<300).contains(http.statusCode) else {
            struct Failure: Decodable { let error: String }
            if let f = try? JSONDecoder().decode(Failure.self, from: data) { throw APIError.server(f.error) }
            throw APIError.other("blimpd answered \(http.statusCode)")
        }
        return data
    }

    private static let offlineCodes: Set<URLError.Code> = [
        .notConnectedToInternet, .cannotFindHost, .cannotConnectToHost, .dnsLookupFailed,
        .timedOut, .networkConnectionLost,
    ]

    private func decode<T: Decodable>(_ data: Data) throws -> T {
        do { return try JSONDecoder().decode(T.self, from: data) } catch { throw APIError.other("blimpd sent something this app can't read") }
    }
}
