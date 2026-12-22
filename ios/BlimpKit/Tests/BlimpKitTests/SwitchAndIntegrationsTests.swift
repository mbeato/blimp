import Foundation
import Testing
@testable import BlimpKit

@Test func decodesSessionSwitchEffortWorkerAndCodexFlags() throws {
    let codexJSON = """
    {"name":"cx-1","created":1792617036,"dir":"/home/u/web","kind":"codex","harness":"codex","chat":true,
     "sessionId":"019d-codex","pill":{"harness":"codex","text":"Codex · GPT-6.2-Astra"},
     "model":"gpt-6.2-astra","effort":"ultra","title":"Add picker","state":"done"}
    """
    let codex = try JSONDecoder().decode(Session.self, from: Data(codexJSON.utf8))
    #expect(codex.isCodex)
    #expect(codex.isChatCapable)
    #expect(codex.canSwitchModel)
    #expect(codex.supportsHandoff)
    #expect(!codex.isSwitching)
    #expect(codex.agentName == "Codex")
    #expect(codex.effort == "ultra")
    #expect(codex.worker == nil)
    #expect(codex.switchView == nil)

    let switchingJSON = """
    {"name":"c-1","created":1,"dir":"/w","kind":"claude","harness":"claude","chat":true,"sessionId":"sid-1",
     "title":"Work","state":"working","effort":"high",
     "switch":{"state":"writing","targetKind":"codex","targetModel":"gpt-6.2-astra","targetEffort":"high","targetLabel":"Codex · GPT-6.2-Astra","mode":"handoff"}}
    """
    let switching = try JSONDecoder().decode(Session.self, from: Data(switchingJSON.utf8))
    #expect(!switching.isCodex)
    #expect(switching.isChatCapable)
    #expect(switching.canSwitchModel)
    #expect(switching.isSwitching)
    #expect(switching.effort == "high")
    #expect(switching.switchView == SwitchView(
        state: "writing",
        targetKind: "codex",
        targetModel: "gpt-6.2-astra",
        targetEffort: "high",
        targetLabel: "Codex · GPT-6.2-Astra",
        mode: "handoff"
    ))

    var swapping = switching
    swapping.switchView = SwitchView(state: "swapping", targetKind: "claude", targetLabel: "Claude · Opus", mode: "in-place")
    #expect(swapping.isSwitching)

    var failed = switching
    failed.switchView = SwitchView(state: "failed", targetKind: "codex", targetLabel: "Codex", mode: "handoff", error: "Timed out")
    #expect(!failed.isSwitching)
    #expect(failed.switchView?.error == "Timed out")

    let workerJSON = """
    {"name":"w-1","created":1,"dir":"/w","kind":"claude","harness":"claude","chat":true,"worker":true,"title":"Worker","state":"done"}
    """
    let worker = try JSONDecoder().decode(Session.self, from: Data(workerJSON.utf8))
    #expect(worker.worker == true)
    #expect(worker.isChatCapable)
    #expect(!worker.canSwitchModel)

    let loginJSON = """
    {"name":"login-1","created":1,"dir":"/w","kind":"codex-login","harness":"codex","label":"Codex Sign-In","title":"Sign in","state":"done"}
    """
    let login = try JSONDecoder().decode(Session.self, from: Data(loginJSON.utf8))
    #expect(!login.isCodex)
    #expect(!login.isChatCapable)
    #expect(!login.canSwitchModel)
    #expect(login.agentName == "Codex Sign-In")

    // Malformed switch, effort, or worker fields decode as nil instead of dropping the session.
    let badJSON = """
    {"name":"bad","created":1,"dir":"/w","kind":"claude","title":"t","state":"done","effort":7,"worker":"yes","switch":"bad"}
    """
    let bad = try JSONDecoder().decode(Session.self, from: Data(badJSON.utf8))
    #expect(bad.name == "bad" && bad.effort == nil && bad.worker == nil && bad.switchView == nil)
}

@Test func decodesSwitchNoticeMessagesWithFileAndInPlace() {
    let json = """
    {"type":"history","messages":[
      {"id":"n-handoff","at":1000,"role":"notice","kind":"switch","text":"Switched to Codex · GPT-6.2-Astra","file":"notes/2026-12-12/HANDOFF-a.md"},
      {"id":"n-effort","at":2000,"role":"notice","kind":"switch","text":"Effort set to High","inPlace":true}
    ]}
    """
    let event = ChatEvent.decode(Data(json.utf8))
    guard case .history(let messages) = event else {
        Issue.record("expected history, got \(event)")
        return
    }
    #expect(messages.count == 2)
    #expect(messages[0].role == .notice)
    #expect(messages[0].kind == "switch")
    #expect(messages[0].file == "notes/2026-12-12/HANDOFF-a.md")
    #expect(messages[0].inPlace == nil)

    #expect(messages[1].role == .notice)
    #expect(messages[1].kind == "switch")
    #expect(messages[1].text == "Effort set to High")
    #expect(messages[1].file == nil)
    #expect(messages[1].inPlace == true)
}

@Test func decodesSwitchModelsSwitchResultAndIntegrationsModels() throws {
    let modelsJSON = """
    {
      "groups": [
        {
          "harness": "claude",
          "label": "Claude",
          "options": [
            {"kind": "claude", "model": "opus", "label": "Opus", "pill": "Claude · Opus"}
          ]
        },
        {
          "harness": "codex",
          "label": "OpenAI",
          "options": [
            {"kind": "codex", "model": "gpt-6.3-astra", "label": "GPT-6.3-Astra", "pill": "Codex · GPT-6.3-Astra",
             "efforts": ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]},
            {"kind": "codex", "model": "gpt-6.2-astra", "label": "GPT-6.2-Astra", "pill": "Codex · GPT-6.2-Astra",
             "efforts": ["low", "medium", "high", "xhigh", "max", "ultra"]},
            {"kind": "codex", "model": "gpt-6-luna", "label": "GPT-6-Luna", "pill": "Codex · GPT-6-Luna",
             "efforts": ["low", "medium", "high", "xhigh", "max"]}
          ]
        }
      ],
      "efforts": {
        "claude": ["low", "medium", "high", "xhigh", "max"],
        "antigravity": ["low", "medium", "high", "xhigh", "max"],
        "codex": ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
        "glm": []
      }
    }
    """
    let models = try JSONDecoder().decode(SwitchModelsResponse.self, from: Data(modelsJSON.utf8))
    #expect(models.groups.map(\.id) == ["claude", "codex"])
    #expect(models.groups[1].options.map(\.id) == ["codex:gpt-6.3-astra", "codex:gpt-6.2-astra", "codex:gpt-6-luna"])
    #expect(models.groups[1].options[0].efforts == SwitchHelper.allEfforts)
    #expect(models.groups[1].options[1].efforts == ["low", "medium", "high", "xhigh", "max", "ultra"])
    #expect(models.efforts?["glm"] == [])

    let unchanged = try JSONDecoder().decode(SwitchResult.self, from: Data(#"{"status":"unchanged"}"#.utf8))
    #expect(unchanged.status == "unchanged" && unchanged.state == nil)

    let started = try JSONDecoder().decode(SwitchResult.self, from: Data(
        #"{"state":"writing","targetKind":"codex","targetModel":"gpt-6.2-astra","targetEffort":"high","targetLabel":"Codex · GPT-6.2-Astra","mode":"handoff"}"#.utf8
    ))
    #expect(started.status == nil && started.state == "writing" && started.mode == "handoff" && started.targetEffort == "high")

    let integListJSON = """
    {
      "integrations": [
        {"id": "zapier", "kind": "http", "enabled": true, "url": "https://mcp.zapier.com/mcp", "hasBearerToken": true, "headerNames": ["X-Api-Key"], "updatedAt": 1000},
        {"id": "memory", "kind": "stdio", "enabled": false, "command": "npx", "args": ["-y", "@modelcontextprotocol/server-memory"], "envNames": ["API_KEY"], "updatedAt": 2000}
      ]
    }
    """
    let resp = try JSONDecoder().decode(IntegrationsResponse.self, from: Data(integListJSON.utf8))
    #expect(resp.integrations.count == 2)
    #expect(resp.integrations[0].hasBearerToken == true)
    #expect(resp.integrations[0].headerNames == ["X-Api-Key"])
    #expect(resp.integrations[1].command == "npx")
    #expect(resp.integrations[1].args == ["-y", "@modelcontextprotocol/server-memory"])
    #expect(resp.integrations[1].envNames == ["API_KEY"])

    let testOk = try JSONDecoder().decode(IntegrationTestResult.self, from: Data(#"{"ok":true,"tools":3,"names":["search","create","list"]}"#.utf8))
    #expect(testOk == IntegrationTestResult(ok: true, tools: 3, names: ["search", "create", "list"]))
    let testFail = try JSONDecoder().decode(IntegrationTestResult.self, from: Data(#"{"ok":false,"error":"HTTP 401 Unauthorized"}"#.utf8))
    #expect(testFail == IntegrationTestResult(ok: false, error: "HTTP 401 Unauthorized"))

    let input = IntegrationInput(kind: "http", enabled: true, url: "https://mcp.example.com/mcp")
    let enc = JSONEncoder()
    enc.outputFormatting = .sortedKeys
    let encoded = String(decoding: try enc.encode(input), as: UTF8.self)
    #expect(encoded == #"{"enabled":true,"kind":"http","url":"https:\/\/mcp.example.com\/mcp"}"#)
}

@Test func chatFormatSupportsUltraAndPersistentEffort() {
    #expect(ChatFormat.effortLabel("ultra") == "Ultra effort")
    #expect(ChatFormat.effortLabel("  ULTRA ") == "Ultra effort")
    #expect(ChatFormat.effortLabel("persistent") == "Persistent effort")
    #expect(ChatFormat.effortLabel("  PERSISTENT ") == "Persistent effort")
}

@Test func switchHelperHarnessFamilyHandoffAndOrdering() {
    let claude = Session(name: "c", created: 1, dir: "/w", kind: "claude", label: nil, sessionId: "s", title: "c", updatedAt: nil, state: .done, stateSince: nil, prompt: nil, harness: "claude")
    let glm = Session(name: "g", created: 1, dir: "/w", kind: "claude-glm", label: nil, sessionId: nil, title: "g", updatedAt: nil, state: .done, stateSince: nil, prompt: nil)
    let agy = Session(name: "a", created: 1, dir: "/w", kind: "antigravity", label: nil, sessionId: nil, title: "a", updatedAt: nil, state: .done, stateSince: nil, prompt: nil)
    let codex = Session(name: "x", created: 1, dir: "/w", kind: "codex", label: nil, sessionId: nil, title: "x", updatedAt: nil, state: .done, stateSince: nil, prompt: nil)

    #expect(SwitchHelper.harness(for: claude) == "claude")
    #expect(SwitchHelper.harness(for: glm) == "glm")
    #expect(SwitchHelper.harness(for: agy) == "antigravity")
    #expect(SwitchHelper.harness(for: codex) == "codex")

    #expect(SwitchHelper.harnessFamily("claude") == "claude")
    #expect(SwitchHelper.harnessFamily("glm") == "claude")
    #expect(SwitchHelper.harnessFamily("antigravity") == "antigravity")
    #expect(SwitchHelper.harnessFamily("codex") == "codex")

    #expect(!SwitchHelper.viaHandoff(currentHarness: "claude", targetHarness: "glm", hasMessages: true))
    #expect(!SwitchHelper.viaHandoff(currentHarness: "glm", targetHarness: "claude", hasMessages: true))
    #expect(SwitchHelper.viaHandoff(currentHarness: "claude", targetHarness: "antigravity", hasMessages: true))
    #expect(SwitchHelper.viaHandoff(currentHarness: "claude", targetHarness: "codex", hasMessages: true))
    #expect(SwitchHelper.viaHandoff(currentHarness: "antigravity", targetHarness: "codex", hasMessages: true))
    #expect(!SwitchHelper.viaHandoff(currentHarness: "claude", targetHarness: "antigravity", hasMessages: false))
    #expect(!SwitchHelper.viaHandoff(currentHarness: "claude", targetHarness: "codex", hasMessages: false))

    let groups = [
        SwitchModelGroup(harness: "claude", label: "Claude", options: []),
        SwitchModelGroup(harness: "antigravity", label: "Antigravity", options: []),
        SwitchModelGroup(harness: "glm", label: "GLM", options: []),
        SwitchModelGroup(harness: "codex", label: "OpenAI", options: []),
    ]
    #expect(SwitchHelper.orderGroups(groups, currentHarness: "codex").map(\.harness) == ["codex", "claude", "antigravity", "glm"])
    #expect(SwitchHelper.orderGroups(groups, currentHarness: "glm").map(\.harness) == ["glm", "claude", "antigravity", "codex"])
}

@Test func switchHelperActiveModelAndEffortOptions() {
    let claudeOpus = SwitchModelOption(kind: "claude", model: "opus", label: "Opus", pill: "Claude · Opus")
    let claudeSonnet = SwitchModelOption(kind: "claude", model: "sonnet", label: "Sonnet", pill: "Claude · Sonnet")
    let agyNeon = SwitchModelOption(kind: "antigravity", model: "gemini-4-neon", label: "Neon", pill: "AGY · Neon")
    let ultraEfforts = ["low", "medium", "high", "xhigh", "max", "ultra"]
    let astra63 = SwitchModelOption(kind: "codex", model: "gpt-6.3-astra", label: "GPT-6.3-Astra", pill: "Codex · GPT-6.3-Astra", efforts: SwitchHelper.allEfforts)
    let astra = SwitchModelOption(kind: "codex", model: "gpt-6.2-astra", label: "GPT-6.2-Astra", pill: "Codex · GPT-6.2-Astra", efforts: ultraEfforts)
    let terra = SwitchModelOption(kind: "codex", model: "gpt-6.1-terra", label: "GPT-6.1 Terra", pill: "Codex · GPT-6.1 Terra", efforts: ultraEfforts)
    let luna = SwitchModelOption(kind: "codex", model: "gpt-6-luna", label: "GPT-6-Luna", pill: "Codex · GPT-6-Luna", efforts: SwitchHelper.defaultEfforts)
    let glmMain = SwitchModelOption(kind: "claude-glm", model: "GLM-5.4", label: "GLM-5.4", pill: "GLM-5.4")

    var claudeSession = Session(name: "c", created: 1, dir: "/w", kind: "claude", label: nil, sessionId: "s1", title: "c", updatedAt: nil, state: .done, stateSince: nil, prompt: nil)
    claudeSession.harness = "claude"
    claudeSession.model = "claude-opus-5-5-20260501[1m]"
    #expect(SwitchHelper.isOptionActive(session: claudeSession, label: "Claude · Opus", option: claudeOpus))
    #expect(!SwitchHelper.isOptionActive(session: claudeSession, label: "Claude · Opus", option: claudeSonnet))

    let pinned = SwitchModelOption(kind: "claude", model: "claude-opus-5-6", label: "Opus 5.6", pill: "Claude · Opus 5.6")
    #expect(!SwitchHelper.isOptionActive(session: claudeSession, label: "Opus", option: pinned))
    claudeSession.model = "claude-opus-5-6[1m]"
    #expect(SwitchHelper.isOptionActive(session: claudeSession, label: "Opus 5.6", option: pinned))
    #expect(!SwitchHelper.isOptionActive(session: claudeSession, label: "Opus 5.6", option: claudeOpus))

    var agySession = Session(name: "a", created: 1, dir: "/w", kind: "antigravity", label: nil, sessionId: nil, title: "a", updatedAt: nil, state: .done, stateSince: nil, prompt: nil)
    agySession.harness = "antigravity"
    agySession.model = "gemini-4-neon-tiered-high"
    #expect(SwitchHelper.isOptionActive(session: agySession, label: "AGY · Neon", option: agyNeon))
    agySession.model = "gemini-4-neon-low"
    #expect(SwitchHelper.isOptionActive(session: agySession, label: "AGY · Neon", option: agyNeon))

    var codexSession = Session(name: "x", created: 1, dir: "/w", kind: "codex", label: nil, sessionId: "cx1", title: "x", updatedAt: nil, state: .done, stateSince: nil, prompt: nil)
    codexSession.harness = "codex"
    codexSession.model = "GPT-6.2-Astra"
    #expect(SwitchHelper.isOptionActive(session: codexSession, label: "Codex · GPT-6.2-Astra", option: astra))
    #expect(!SwitchHelper.isOptionActive(session: codexSession, label: "Codex · GPT-6.2-Astra", option: luna))

    codexSession.model = "GPT-6.1 Terra"
    #expect(SwitchHelper.isOptionActive(session: codexSession, label: "Codex · GPT-6.1 Terra", option: terra))

    // Pill fallback when model id is nil.
    var codexPillOnly = Session(name: "xp", created: 1, dir: "/w", kind: "codex", label: nil, sessionId: nil, title: "xp", updatedAt: nil, state: .done, stateSince: nil, prompt: nil)
    codexPillOnly.harness = "codex"
    codexPillOnly.pill = SessionPill(harness: "codex", text: "Codex · GPT-6-Luna")
    #expect(SwitchHelper.isOptionActive(session: codexPillOnly, label: "Codex · GPT-6-Luna", option: luna))

    var glmSession = Session(name: "g", created: 1, dir: "/w", kind: "claude-glm", label: nil, sessionId: nil, title: "g", updatedAt: nil, state: .done, stateSince: nil, prompt: nil)
    glmSession.harness = "glm"
    glmSession.model = "GLM-5.4"
    #expect(SwitchHelper.isOptionActive(session: glmSession, label: "GLM-5.4", option: glmMain))

    let response = SwitchModelsResponse(
        groups: [
            SwitchModelGroup(harness: "claude", label: "Claude", options: [claudeOpus, claudeSonnet]),
            SwitchModelGroup(harness: "codex", label: "OpenAI", options: [astra63, astra, terra, luna]),
            SwitchModelGroup(harness: "glm", label: "GLM", options: [glmMain]),
        ],
        efforts: [
            "claude": ["low", "high"],
            "antigravity": SwitchHelper.defaultEfforts,
            "codex": SwitchHelper.allEfforts,
            "glm": [],
        ]
    )

    #expect(SwitchHelper.allEfforts == ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"])

    codexSession.model = "gpt-6.3-astra"
    #expect(SwitchHelper.effortOptions(response: response, session: codexSession, label: "Codex · GPT-6.3-Astra") == SwitchHelper.allEfforts)

    codexSession.model = "gpt-6.2-astra"
    #expect(SwitchHelper.effortOptions(response: response, session: codexSession, label: "Codex · GPT-6.2-Astra") == ultraEfforts)

    codexSession.model = "gpt-6-luna"
    #expect(SwitchHelper.effortOptions(response: response, session: codexSession, label: "Codex · GPT-6-Luna") == SwitchHelper.defaultEfforts)
    #expect(SwitchHelper.effortOptions(response: response, session: codexPillOnly, label: "") == SwitchHelper.defaultEfforts)

    codexSession.model = "gpt-unknown"
    #expect(SwitchHelper.effortOptions(response: response, session: codexSession, label: "Codex") == SwitchHelper.allEfforts)

    #expect(SwitchHelper.effortOptions(response: response, session: claudeSession, label: "Claude · Opus") == ["low", "high"])
    #expect(SwitchHelper.effortOptions(response: response, session: glmSession, label: "GLM-5.4") == [])
    #expect(SwitchHelper.effortOptions(response: nil, session: glmSession, label: "GLM-5.4") == [])
    #expect(SwitchHelper.effortOptions(response: nil, session: claudeSession, label: "Claude · Opus") == SwitchHelper.defaultEfforts)

    let olderServerResponse = SwitchModelsResponse(groups: [SwitchModelGroup(harness: "codex", label: "OpenAI", options: [luna])], efforts: nil)
    #expect(SwitchHelper.effortOptions(response: olderServerResponse, session: codexSession, label: "Codex") == SwitchHelper.defaultEfforts)

    #expect(SwitchHelper.effortMenuLabel("low") == "Low")
    #expect(SwitchHelper.effortMenuLabel("medium") == "Medium")
    #expect(SwitchHelper.effortMenuLabel("high") == "High")
    #expect(SwitchHelper.effortMenuLabel("xhigh") == "Extra high")
    #expect(SwitchHelper.effortMenuLabel("max") == "Max")
    #expect(SwitchHelper.effortMenuLabel("ultra") == "Ultra")
    #expect(SwitchHelper.effortMenuLabel("persistent") == "Persistent")
    #expect(SwitchHelper.effortMenuLabel(" HIGH ") == "High")
    #expect(SwitchHelper.effortMenuLabel("") == "")
}

@Test func switchHelperArgsFormattingTestSummaryAndIntegrationInput() throws {
    #expect(SwitchHelper.parseArgs("") == [])
    #expect(SwitchHelper.parseArgs("   \t\n  ") == [])
    #expect(SwitchHelper.parseArgs("-y @modelcontextprotocol/server-memory") == ["-y", "@modelcontextprotocol/server-memory"])
    #expect(SwitchHelper.parseArgs(#"--root "/tmp/my dir" --tag 'hello world'"#) == ["--root", "/tmp/my dir", "--tag", "hello world"])
    #expect(SwitchHelper.parseArgs(#"--mode="hello world" --single='a b'"#) == ["--mode=hello world", "--single=a b"])
    #expect(SwitchHelper.parseArgs(#"--escaped\ space "a\"b\\c""#) == ["--escaped space", #"a"b\c"#])
    #expect(SwitchHelper.parseArgs(#""" ''"#) == ["", ""])

    let roundTripCases: [[String]] = [
        [],
        ["-y", "@scope/pkg"],
        ["--dir", "/tmp/my dir", #"a"b"#, "c'd", ""],
    ]
    for args in roundTripCases {
        #expect(SwitchHelper.parseArgs(SwitchHelper.formatArgs(args)) == args)
    }

    #expect(SwitchHelper.formatTestSummary(IntegrationTestResult(ok: true, tools: 0, names: [])) == "Connected — 0 tools")
    #expect(SwitchHelper.formatTestSummary(IntegrationTestResult(ok: true, tools: 1, names: ["only"])) == "Connected — 1 tool")
    #expect(SwitchHelper.formatTestSummary(IntegrationTestResult(ok: true, tools: 14, names: ["a", "b"])) == "Connected — 14 tools")
    #expect(SwitchHelper.formatTestSummary(IntegrationTestResult(ok: false, error: "Connection refused")) == "Connection refused")
    #expect(SwitchHelper.formatTestSummary(IntegrationTestResult(ok: false, error: nil)) == "Connection test failed")

    // Editing HTTP URL without touching secrets omits bearerToken, clearBearerToken, headers, removeHeaders.
    let keepSecrets = SwitchHelper.buildIntegrationInput(
        kind: "http",
        enabled: true,
        url: " https://mcp.example.com/v2 ",
        bearerToken: "",
        clearBearerToken: false,
        existingHeaderNames: ["X-Auth", "X-Region"],
        removedHeaders: [],
        newHeaders: [("", "")],
        command: "",
        argsText: "",
        existingEnvNames: [],
        removedEnv: [],
        newEnv: []
    )
    #expect(keepSecrets == IntegrationInput(kind: "http", enabled: true, url: "https://mcp.example.com/v2"))

    let enc = JSONEncoder()
    enc.outputFormatting = .sortedKeys
    let keepJSON = String(decoding: try enc.encode(keepSecrets), as: UTF8.self)
    #expect(!keepJSON.contains("bearerToken"))
    #expect(!keepJSON.contains("clearBearerToken"))
    #expect(!keepJSON.contains("headers"))
    #expect(!keepJSON.contains("removeHeaders"))

    // Clearing bearer token and removing one header while replacing another.
    let updatedHTTP = SwitchHelper.buildIntegrationInput(
        kind: "http",
        enabled: false,
        url: "https://mcp.example.com/v1",
        bearerToken: "ignored-when-cleared",
        clearBearerToken: true,
        existingHeaderNames: ["X-Auth", "X-Region"],
        removedHeaders: ["X-Auth", "X-Region"],
        newHeaders: [(" X-Region ", "eu-west-1")],
        command: "",
        argsText: "",
        existingEnvNames: [],
        removedEnv: [],
        newEnv: []
    )
    #expect(updatedHTTP == IntegrationInput(
        kind: "http",
        enabled: false,
        url: "https://mcp.example.com/v1",
        bearerToken: nil,
        clearBearerToken: true,
        headers: ["X-Region": "eu-west-1"],
        removeHeaders: ["X-Auth"]
    ))

    // Stdio payload parses args and removes deleted env while keeping untouched env names.
    let stdioInput = SwitchHelper.buildIntegrationInput(
        kind: "stdio",
        enabled: true,
        url: "",
        bearerToken: "",
        clearBearerToken: false,
        existingHeaderNames: [],
        removedHeaders: [],
        newHeaders: [],
        command: " bun ",
        argsText: #"server.ts --label "hello world""#,
        existingEnvNames: ["OLD_KEY", "KEEP_KEY"],
        removedEnv: ["OLD_KEY"],
        newEnv: [("NEW_KEY", "val-1"), ("EMPTY_VAL", "")]
    )
    #expect(stdioInput == IntegrationInput(
        kind: "stdio",
        enabled: true,
        command: "bun",
        args: ["server.ts", "--label", "hello world"],
        env: ["NEW_KEY": "val-1"],
        removeEnv: ["OLD_KEY"]
    ))
}
