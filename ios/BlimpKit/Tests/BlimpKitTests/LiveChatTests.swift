import Foundation
import Testing
@testable import BlimpKit

@Test func decodesSessionChatHarnessPillModelAndComputedFlags() throws {
    let agyJSON = """
    {"name":"agy-1","created":1792617036,"dir":"/home/u/web","kind":"antigravity","harness":"antigravity","chat":true,
     "pill":{"harness":"antigravity","text":"Gemini 2.5 Pro"},"model":"gemini-2.5-pro","title":"Build login","state":"working"}
    """
    let agy = try JSONDecoder().decode(Session.self, from: Data(agyJSON.utf8))
    #expect(agy.chat == true)
    #expect(agy.harness == "antigravity")
    #expect(agy.pill == SessionPill(harness: "antigravity", text: "Gemini 2.5 Pro"))
    #expect(agy.model == "gemini-2.5-pro")
    #expect(!agy.isClaude)
    #expect(agy.isAntigravity)
    #expect(agy.isChatCapable)
    #expect(!agy.supportsHandoff)
    #expect(agy.agentName == "Antigravity")

    let claudeJSON = """
    {"name":"c-1","created":1,"dir":"/w","kind":"claude","harness":"claude","chat":true,"sessionId":"sid-1",
     "pill":{"harness":"claude","text":"Opus 4"},"model":"claude-opus-4","title":"Fix bug","state":"done"}
    """
    let claude = try JSONDecoder().decode(Session.self, from: Data(claudeJSON.utf8))
    #expect(claude.isClaude)
    #expect(!claude.isAntigravity)
    #expect(claude.isChatCapable)
    #expect(claude.supportsHandoff)
    #expect(claude.agentName == "Claude")

    let glmJSON = #"{"name":"g-1","created":1,"dir":"/w","kind":"claude-glm","harness":"glm","chat":true,"title":"GLM","state":"done"}"#
    let glm = try JSONDecoder().decode(Session.self, from: Data(glmJSON.utf8))
    #expect(!glm.isAntigravity)
    #expect(glm.isChatCapable)
    #expect(glm.agentName == "Claude")

    let codexJSON = #"{"name":"x-1","created":1,"dir":"/w","kind":"codex","harness":"codex","title":"Codex","state":"done"}"#
    let codex = try JSONDecoder().decode(Session.self, from: Data(codexJSON.utf8))
    #expect(codex.isCodex)
    #expect(codex.isChatCapable)
    #expect(!codex.supportsHandoff)
    #expect(codex.agentName == "Codex")

    let codexLoginJSON = #"{"name":"xl-1","created":1,"dir":"/w","kind":"codex-login","harness":"codex","label":"Codex Sign-In","title":"Sign in","state":"done"}"#
    let codexLogin = try JSONDecoder().decode(Session.self, from: Data(codexLoginJSON.utf8))
    #expect(!codexLogin.isCodex)
    #expect(!codexLogin.isChatCapable)

    let customJSON = #"{"name":"k-1","created":1,"dir":"/w","kind":"custom","label":"MyAgent","title":"Custom","state":"done"}"#
    let custom = try JSONDecoder().decode(Session.self, from: Data(customJSON.utf8))
    #expect(custom.agentName == "MyAgent")

    let shellJSON = #"{"name":"s-1","created":1,"dir":"/w","kind":"shell","title":"zsh","state":"unknown"}"#
    let shell = try JSONDecoder().decode(Session.self, from: Data(shellJSON.utf8))
    #expect(!shell.isChatCapable)
    #expect(shell.agentName == "Claude")

    // Malformed new fields decode as nil rather than dropping the session.
    let badJSON = #"{"name":"bad","created":1,"dir":"/w","kind":"claude","title":"t","state":"done","chat":"yes","harness":7,"pill":"nope","model":true}"#
    let bad = try JSONDecoder().decode(Session.self, from: Data(badJSON.utf8))
    #expect(bad.name == "bad" && bad.chat == nil && bad.harness == nil && bad.pill == nil && bad.model == nil)
}

@Test func decodesJobSummary() throws {
    let withSummary = #"{"id":"j1","kind":"agent","label":"Review PR","startedAt":1000,"status":"done","endedAt":5000,"summary":"Found 2 issues"}"#
    let job = try JSONDecoder().decode(Job.self, from: Data(withSummary.utf8))
    #expect(job.summary == "Found 2 issues")

    let withoutSummary = #"{"id":"j2","kind":"bash","label":"Run tests","startedAt":1000,"status":"running"}"#
    let bare = try JSONDecoder().decode(Job.self, from: Data(withoutSummary.utf8))
    #expect(bare.summary == nil)
}

@Test func decodesNoticeMessagesAndChatLogHandlesThem() {
    let json = """
    {"type":"history","messages":[
      {"id":"u1","at":1,"role":"user","text":"hi"},
      {"id":"t1","at":2,"role":"tool","name":"Bash","summary":"Ran `bun test`","input":"bun test"},
      {"id":"n1","at":3,"role":"notice","kind":"error","text":"Gemini blocked this reply (safety filter)"},
      {"id":"n2","at":4,"role":"notice","kind":"peer","text":"Message from another session","body":"All **done**."},
      {"id":"n3","at":5,"role":"notice","kind":"peer","text":"Background task update","body":"Tests passed."},
      {"id":"n4","at":6,"role":"notice","kind":"switch","text":"Switched to Opus 4"}
    ]}
    """
    let event = ChatEvent.decode(Data(json.utf8))
    guard case .history(let messages) = event else {
        Issue.record("expected history, got \(event)")
        return
    }
    #expect(messages.count == 6)
    #expect(messages[2].role == .notice && messages[2].kind == "error" && messages[2].text == "Gemini blocked this reply (safety filter)" && messages[2].body == nil)
    #expect(messages[3].role == .notice && messages[3].kind == "peer" && messages[3].text == "Message from another session" && messages[3].body == "All **done**.")
    #expect(messages[4].role == .notice && messages[4].kind == "peer" && messages[4].text == "Background task update" && messages[4].body == "Tests passed.")
    #expect(messages[5].role == .notice && messages[5].kind == "switch" && messages[5].text == "Switched to Opus 4")

    var log = ChatLog()
    log.apply(event)
    // Notices are kept in shown; tool steps are omitted.
    #expect(log.shown.map(\.id) == ["u1", "n1", "n2", "n3", "n4"])
    // Notices after a tool step do not clear latestStep.
    #expect(log.latestStep?.id == "t1")
}

@Test func decodesLiveChatEventsDraftQueuedUnqueuedMeta() {
    #expect(ChatEvent.decode(Data(#"{"type":"draft","text":"Thinking through it"}"#.utf8)) == .draft("Thinking through it"))
    #expect(ChatEvent.decode(Data(#"{"type":"draft","text":""}"#.utf8)) == .draft(""))
    #expect(ChatEvent.decode(Data(#"{"type":"queued","messages":["first","second"]}"#.utf8)) == .queued(["first", "second"]))
    #expect(ChatEvent.decode(Data(#"{"type":"queued","messages":[]}"#.utf8)) == .queued([]))
    #expect(ChatEvent.decode(Data(#"{"type":"unqueued","id":"q1","text":"first\nsecond"}"#.utf8)) == .unqueued(id: "q1", text: "first\nsecond"))
    #expect(ChatEvent.decode(Data(#"{"type":"meta","effort":"high","cost":0.42}"#.utf8)) == .meta(effort: "high", cost: 0.42))
    #expect(ChatEvent.decode(Data(#"{"type":"meta","cost":0.15}"#.utf8)) == .meta(effort: nil, cost: 0.15))

    // Existing history and append still decode cleanly alongside queued's [String].
    let hist = ChatEvent.decode(Data(#"{"type":"history","messages":[{"id":"a1","at":1,"role":"assistant","text":"hello"}]}"#.utf8))
    guard case .history(let hm) = hist else { Issue.record("not history"); return }
    #expect(hm.map(\.id) == ["a1"])

    let app = ChatEvent.decode(Data(#"{"type":"append","messages":[{"id":"a2","at":2,"role":"assistant","text":"world"}]}"#.utf8))
    guard case .append(let am) = app else { Issue.record("not append"); return }
    #expect(am.map(\.id) == ["a2"])
}

@Test func encodesUnqueueCommand() throws {
    let enc = JSONEncoder()
    enc.outputFormatting = .sortedKeys
    let cmd = ChatCommand.unqueue(id: "uq-1")
    #expect(cmd.id == "uq-1")
    let raw = String(decoding: try enc.encode(cmd), as: UTF8.self)
    #expect(raw == #"{"id":"uq-1","type":"unqueue"}"#)
}

@Test func promptSpokenUsesAgentName() throws {
    let perm = try JSONDecoder().decode(Prompt.self, from: Data(
        #"{"kind":"permission","tool":"Bash","summary":"Ran `bun test`","options":["Yes, run command","No, cancel"],"answerable":true,"at":1}"#.utf8))
    #expect(perm.spoken == "Claude wants to run bun test. Run or Don't run?")
    #expect(perm.spoken(agent: "Claude") == perm.spoken)
    #expect(perm.spoken(agent: "Antigravity") == "Antigravity wants to run bun test. Run or Don't run?")

    let trust = try JSONDecoder().decode(Prompt.self, from: Data(
        #"{"kind":"trust","folder":"/home/u/blimp","options":["Yes, I trust this folder","No, exit"],"answerable":true,"at":1}"#.utf8))
    #expect(trust.spoken == "Claude Code asks if you trust the folder blimp. Yes or no?")
    #expect(trust.spoken(agent: "Antigravity") == "Antigravity asks if you trust the folder blimp. Yes or no?")

    let other = try JSONDecoder().decode(Prompt.self, from: Data(
        #"{"kind":"other","answerable":false,"at":1}"#.utf8))
    #expect(other.spoken == "Claude is asking something. Open it on the Mac.")
    #expect(other.spoken(agent: "Antigravity") == "Antigravity is asking something. Open it on the Mac.")
}

@Test func peerMessageParsesPeerFormatsAndIgnoresRegularMessages() {
    #expect(PeerMessage.parse("[from worker-1]\nAll tests pass.") == PeerMessage(from: "worker-1", body: "All tests pass."))
    #expect(PeerMessage.parse("[from worker-1] Quick update") == PeerMessage(from: "worker-1", body: "Quick update"))
    #expect(
        PeerMessage.parse(#"[from blimp session api-2; reply with: blimpd send api-2 "<message>"]"# + "\nBuild is green.")
            == PeerMessage(from: "api-2", body: "Build is green.")
    )

    let teammateJSON = """
    Another Claude session sent a message:
    <teammate-message teammate_id="chat-builder" summary="done">
    {"result":"## Done\\n\\nShipped."}
    </teammate-message>
    """
    #expect(PeerMessage.parse(teammateJSON) == PeerMessage(from: "chat-builder", body: "## Done\n\nShipped."))

    let teammatePlain = """
    Another Claude session sent a message:
    <teammate-message teammate_id="team-lead">
    Build the plan
    </teammate-message>
    """
    #expect(PeerMessage.parse(teammatePlain) == PeerMessage(from: "team-lead", body: "Build the plan"))

    #expect(PeerMessage.parse("Hello, please fix the tests") == nil)
    #expect(PeerMessage.parse("[from worker-1]") == nil)
    #expect(PeerMessage.parse("[from ]\nhello") == nil)
    #expect(PeerMessage.parse("Another Claude session sent a message: but nothing else") == nil)
    #expect(PeerMessage.parse(#"Why does the log have <teammate-message teammate_id="x"> in it?"#) == nil)
}
