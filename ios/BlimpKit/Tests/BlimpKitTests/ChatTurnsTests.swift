import Foundation
import Testing
@testable import BlimpKit

private func makeMessage(
    id: String,
    at: Double = 0,
    role: ChatRole,
    text: String? = nil,
    name: String? = nil,
    summary: String? = nil,
    input: String? = nil,
    output: String? = nil,
    error: Bool? = nil,
    title: String? = nil,
    kind: String? = nil,
    doneAt: Double? = nil,
    diff: DiffPreview? = nil,
    agent: AgentInfo? = nil,
    model: String? = nil,
    durationMs: Double? = nil
) -> ChatMessage {
    ChatMessage(
        id: id,
        at: at,
        role: role,
        text: text,
        name: name,
        summary: summary,
        input: input,
        output: output,
        error: error,
        title: title,
        kind: kind,
        doneAt: doneAt,
        diff: diff,
        agent: agent,
        model: model,
        durationMs: durationMs
    )
}

@Test func decodesRichToolAndAssistantMetadataOnChatMessage() throws {
    let json = """
    {"type":"history","messages":[
      {"id":"t1","at":1000,"doneAt":2500,"role":"tool","name":"Edit","summary":"Edited `src/chat.ts`","input":"{}","output":"ok",
       "diff":{"file":"chat.ts","path":"/repo/src/chat.ts","added":3,"removed":1,"lines":["@@ -1,2 +1,4 @@","-old","+new"],"more":5}},
      {"id":"t2","at":3000,"doneAt":9000,"role":"tool","name":"Agent","summary":"Agent: Review diff","input":"{\\"prompt\\":\\"Check it\\"}","output":"Looks good",
       "agent":{"id":"job-1","role":"reviewer","async":true}},
      {"id":"a1","at":10000,"role":"assistant","text":"All set.","model":"claude-opus-5-5-20260501[1m]","durationMs":14500},
      {"id":"a2","at":11000,"role":"assistant","text":"Legacy reply."}
    ]}
    """
    let event = ChatEvent.decode(Data(json.utf8))
    guard case .history(let messages) = event else {
        Issue.record("expected history, got \(event)")
        return
    }
    #expect(messages.count == 4)
    #expect(messages[0].doneAt == 2500)
    #expect(messages[0].diff == DiffPreview(
        file: "chat.ts",
        path: "/repo/src/chat.ts",
        added: 3,
        removed: 1,
        lines: ["@@ -1,2 +1,4 @@", "-old", "+new"],
        more: 5
    ))
    #expect(messages[1].agent == AgentInfo(id: "job-1", role: "reviewer", async: true))
    #expect(messages[2].model == "claude-opus-5-5-20260501[1m]")
    #expect(messages[2].durationMs == 14500)
    #expect(messages[3].model == nil && messages[3].durationMs == nil && messages[3].diff == nil && messages[3].agent == nil && messages[3].doneAt == nil)
}

@Test func chatFormatFormatsDurationsModelsEffortsAndMoney() {
    #expect(ChatFormat.duration(0) == "0.1s")
    #expect(ChatFormat.duration(400) == "0.4s")
    #expect(ChatFormat.duration(1000) == "1s")
    #expect(ChatFormat.duration(41_000) == "41s")
    #expect(ChatFormat.duration(60_000) == "1m")
    #expect(ChatFormat.duration(134_000) == "2m 14s")
    #expect(ChatFormat.duration(180_000) == "3m")
    #expect(ChatFormat.duration(3_600_000) == "1h 00m")
    #expect(ChatFormat.duration(3_900_000) == "1h 05m")

    #expect(ChatFormat.modelName("claude-fable-5-2") == "Fable 5.2")
    #expect(ChatFormat.modelName("claude-opus-5-5-20260501[1m]") == "Opus 5.5")
    #expect(ChatFormat.modelName("claude-sonnet-5-5") == "Sonnet 5.5")
    #expect(ChatFormat.modelName("claude-haiku-4-5-20251001") == "Haiku 4.5")
    #expect(ChatFormat.modelName("claude-opus-4") == "Opus 4")
    #expect(ChatFormat.modelName("gpt-6-astra") == "GPT-6 Astra")
    #expect(ChatFormat.modelName("gpt-5.6-terra") == "GPT-5.6 Terra")
    #expect(ChatFormat.modelName("gemini-4-neon") == "Gemini 4 Neon")
    #expect(ChatFormat.modelName("gemini-4-hydrogen") == "Gemini 4 Hydrogen")
    #expect(ChatFormat.modelName("gemini-4-carbon") == "Gemini 4 Carbon")
    #expect(ChatFormat.modelName("gemini-4-neon-tiered-high") == "Gemini 4 Neon")
    #expect(ChatFormat.modelName("GLM-5.4") == "GLM-5.4")

    #expect(ChatFormat.effortLabel("low") == "Low effort")
    #expect(ChatFormat.effortLabel("medium") == "Medium effort")
    #expect(ChatFormat.effortLabel("high") == "High effort")
    #expect(ChatFormat.effortLabel("xhigh") == "Extra high effort")
    #expect(ChatFormat.effortLabel("max") == "Max effort")
    #expect(ChatFormat.effortLabel("  HIGH ") == "High effort")
    #expect(ChatFormat.effortLabel("turbo") == "Turbo effort")
    #expect(ChatFormat.effortLabel(nil) == nil)
    #expect(ChatFormat.effortLabel("   ") == nil)

    #expect(ChatFormat.money(0.004) == "<$0.01")
    #expect(ChatFormat.money(0.42) == "$0.42")
    #expect(ChatFormat.money(12.5) == "$12.50")
    #expect(ChatFormat.money(999.99) == "$999.99")
    #expect(ChatFormat.money(999.995) == "$1,000")
    #expect(ChatFormat.money(1234.4) == "$1,234")

    #expect(ChatFormat.stepLabel(makeMessage(id: "s1", role: .tool, name: "Bash", summary: "Ran `swift test`", title: "Run tests")) == "Run tests")
    #expect(ChatFormat.stepLabel(makeMessage(id: "s2", role: .tool, name: "Bash", summary: "Ran `swift test`")) == "Ran 1 command")
    #expect(ChatFormat.stepLabel(makeMessage(id: "s3", role: .tool, name: "Edit")) == "Edited 1 file")
    #expect(ChatFormat.stepLabel(makeMessage(id: "s4", role: .tool, name: "Read")) == "Read 1 file")
    #expect(ChatFormat.stepLabel(makeMessage(id: "s5", role: .tool, name: "Grep")) == "Searched 1 time")
    #expect(ChatFormat.stepLabel(makeMessage(id: "s6", role: .tool, name: "CustomTool")) == "1 step")
}

@Test func chatRowsFoldsToolsExtractsAgentsAndSkipsTrailingPendingWhileWorking() {
    let u1 = makeMessage(id: "u1", at: 100, role: .user, text: "Check files")
    let t1 = makeMessage(id: "t1", at: 200, role: .tool, name: "Read", summary: "Read a.swift", output: "ok")
    let t2 = makeMessage(id: "t2", at: 300, role: .tool, name: "Edit", summary: "Edited a.swift", output: "ok")
    let ag = makeMessage(id: "ag1", at: 400, role: .tool, name: "Agent", summary: "Agent: Audit", output: "done", agent: AgentInfo(id: "j1", role: "auditor"))
    let task = makeMessage(id: "ag2", at: 450, role: .tool, name: "Task", summary: "Task: Subtask", output: "done")
    let a1 = makeMessage(id: "a1", at: 500, role: .assistant, text: "Working on tests")
    let tDone = makeMessage(id: "t3", at: 600, role: .tool, name: "Bash", summary: "Ran `ls`", output: "ok")
    let tPending = makeMessage(id: "t4", at: 700, role: .tool, name: "Bash", summary: "Ran `swift test`", output: nil)

    let messages = [u1, t1, t2, ag, task, a1, tDone, tPending]

    #expect(ChatRows.pendingToolIds(in: messages, working: true) == ["t4"])
    #expect(ChatRows.pendingToolIds(in: messages, working: false).isEmpty)

    let workingRows = ChatRows.build(messages: messages, working: true)
    #expect(workingRows == [
        .message(u1),
        .steps(id: "t1", tools: [t1, t2]),
        .agent(ag),
        .agent(task),
        .message(a1),
        .steps(id: "t3", tools: [tDone]),
    ])
    #expect(workingRows[1].id == "steps-t1")
    #expect(workingRows[1].contains(messageId: "t2"))
    #expect(!workingRows[1].contains(messageId: "a1"))
    #expect(workingRows[2].contains(messageId: "ag1"))

    let idleRows = ChatRows.build(messages: messages, working: false)
    #expect(idleRows.last == .steps(id: "t3", tools: [tDone, tPending]))
}

@Test func chatTurnsAggregatesChangedFilesExcludesErrorsAndComputesFooter() {
    let diff1 = DiffPreview(file: "a.swift", path: "/repo/a.swift", added: 4, removed: 1, lines: ["+a"])
    let diff2 = DiffPreview(file: "b.swift", path: "/repo/b.swift", added: 2, removed: 0, lines: ["+b"])
    let diff3 = DiffPreview(file: "a.swift", path: "/repo/a.swift", added: 3, removed: 2, lines: ["+c"])
    let badDiff = DiffPreview(file: "c.swift", path: "/repo/c.swift", added: 9, removed: 9, lines: ["-bad"])

    let u1 = makeMessage(id: "u1", at: 1_000, role: .user, text: "Refactor")
    let t1 = makeMessage(id: "t1", at: 2_000, role: .tool, name: "Edit", output: "ok", doneAt: 3_000, diff: diff1)
    let t2 = makeMessage(id: "t2", at: 3_500, role: .tool, name: "Edit", output: "ok", doneAt: 4_000, diff: diff2)
    let t3 = makeMessage(id: "t3", at: 4_500, role: .tool, name: "Edit", output: "ok", doneAt: 5_000, diff: diff3)
    let tErr = makeMessage(id: "t4", at: 5_500, role: .tool, name: "Edit", output: "fail", error: true, doneAt: 6_000, diff: badDiff)
    let a1 = makeMessage(id: "a1", at: 8_000, role: .assistant, text: "Done.", model: "claude-opus-5-5", durationMs: 12_500)

    let messages = [u1, t1, t2, t3, tErr, a1]
    let rows = ChatRows.build(messages: messages, working: false)
    let annotations = ChatTurns.analyze(messages: messages, rows: rows, working: false)

    #expect(annotations.filesAfter["a1"] == [
        ChangedFile(file: "a.swift", path: "/repo/a.swift", added: 7, removed: 3, diffs: [diff1, diff3]),
        ChangedFile(file: "b.swift", path: "/repo/b.swift", added: 2, removed: 0, diffs: [diff2]),
    ])
    #expect(annotations.footerAfter["a1"] == TurnFooterInfo(model: "Opus 5.5", durationMs: 12_500, steps: 4))

    // Active turn while working omits changed files and footer.
    let whileWorking = ChatTurns.analyze(messages: messages, rows: rows, working: true)
    #expect(whileWorking.filesAfter.isEmpty)
    #expect(whileWorking.footerAfter.isEmpty)
}

@Test func chatTurnsFallsBackToTimestampDurationAndTracksModelChanges() {
    let u1 = makeMessage(id: "u1", at: 10_000, role: .user, text: "First")
    let a1 = makeMessage(id: "a1", at: 25_000, role: .assistant, text: "Reply 1", model: "claude-opus-5-5")
    // Peer message does not start a new human turn.
    let peer = makeMessage(id: "p1", at: 26_000, role: .user, text: "[from worker-1]\nFinished subtask")
    // Same model name after [1m] strip: no divider.
    let u2 = makeMessage(id: "u2", at: 30_000, role: .user, text: "Second")
    let a2 = makeMessage(id: "a2", at: 40_000, role: .assistant, text: "Reply 2", model: "claude-opus-5-5[1m]")
    // Model changes to Sonnet 5.5 on turn 3 -> divider before u3.
    let u3 = makeMessage(id: "u3", at: 50_000, role: .user, text: "Third")
    let a3 = makeMessage(id: "a3", at: 65_000, role: .assistant, text: "Reply 3", model: "claude-sonnet-5-5")

    let messages = [u1, a1, peer, u2, a2, u3, a3]
    let rows = ChatRows.build(messages: messages, working: false)
    let annotations = ChatTurns.analyze(messages: messages, rows: rows, working: false)

    // Turn 1 uses lastAt (26_000 from peer inside turn 1) - u1.at (10_000) = 16_000.
    #expect(annotations.footerAfter["a1"] == TurnFooterInfo(model: "Opus 5.5", durationMs: 16_000, steps: 0))
    #expect(annotations.footerAfter["a2"] == TurnFooterInfo(model: "Opus 5.5", durationMs: 10_000, steps: 0))
    #expect(annotations.footerAfter["a3"] == TurnFooterInfo(model: "Sonnet 5.5", durationMs: 15_000, steps: 0))

    #expect(annotations.modelBefore == [
        "u3": ModelChange(from: "Opus 5.5", to: "Sonnet 5.5"),
    ])
}

@Test func chatTurnsPlacesModelChangeOnAssistantWhenNoUserRowAndResetsAfterSwitchNotice() {
    let a1 = makeMessage(id: "a1", at: 1_000, role: .assistant, text: "Hello", model: "claude-opus-5-5")
    let comp = makeMessage(id: "c1", at: 2_000, role: .compacted)
    let a2 = makeMessage(id: "a2", at: 3_000, role: .assistant, text: "Continued", model: "gpt-6-astra")
    let sw = makeMessage(id: "n1", at: 4_000, role: .notice, text: "Switched to Gemini 4 Neon", kind: "switch")
    let u3 = makeMessage(id: "u3", at: 5_000, role: .user, text: "Next")
    let a3 = makeMessage(id: "a3", at: 6_000, role: .assistant, text: "Hi", model: "gemini-4-neon")

    let messages = [a1, comp, a2, sw, u3, a3]
    let rows = ChatRows.build(messages: messages, working: false)
    let annotations = ChatTurns.analyze(messages: messages, rows: rows, working: false)

    // No user row in turn 2 -> divider attaches to a2. Explicit switch notice clears prevModel -> no duplicate on u3.
    #expect(annotations.modelBefore == [
        "a2": ModelChange(from: "Opus 5.5", to: "GPT-6 Astra"),
    ])
}
