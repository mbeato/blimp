import Foundation
import Testing
@testable import BlimpKit

@Test func decodesSessionOverlapsPingsSiblingCountAndCrossModelHandoffFields() throws {
    let json = #"""
    {
      "name": "agy-1",
      "created": 1792617036,
      "dir": "/home/u/blimp",
      "kind": "antigravity",
      "harness": "antigravity",
      "chat": true,
      "sessionId": "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      "title": "Fix reconnect",
      "state": "done",
      "siblingCount": 2,
      "handoff": {"state": "writing", "targetKind": "codex"},
      "overlaps": [
        {"with": "codex-1", "withTitle": "Socket", "withHarness": "codex", "withBranch": "feat/ws", "kind": "file-overlap", "files": ["src/chatsocket.ts"], "at": 100},
        {"with": "claude-2", "withTitle": "Auth", "withHarness": "claude", "withBranch": "feat/auth", "kind": "merge-conflict", "files": ["src/server.ts"], "at": 200},
        {"with": "broken"}
      ],
      "pings": [
        {"id": "ping_1234", "from": "codex-1", "fromTitle": "Socket", "fromHarness": "codex", "fromBranch": "feat/ws", "to": "agy-1", "text": "Raised frame limit to 1 MiB.", "at": 300},
        {"id": "malformed"}
      ]
    }
    """#
    let s = try JSONDecoder().decode(Session.self, from: Data(json.utf8))
    #expect(s.supportsHandoff)
    #expect(s.siblingCount == 2)
    #expect(s.handoff == Handoff(state: .writing, targetKind: "codex"))
    #expect(s.overlaps?.count == 2)
    #expect(s.overlaps?.first?.kind == .fileOverlap)
    #expect(s.overlaps?.last?.kind == .mergeConflict)
    #expect(s.pings?.count == 1)
    #expect(s.pings?.first?.id == "ping_1234")
    #expect(s.pings?.first?.text == "Raised frame limit to 1 MiB.")

    // Worker sessions and sessions without a conversation do not support handoff
    let workerJSON = #"{"name":"w-1","created":1,"dir":"/r","kind":"claude","harness":"claude","chat":true,"sessionId":"sid-1","worker":true,"title":"Worker","state":"done"}"#
    let worker = try JSONDecoder().decode(Session.self, from: Data(workerJSON.utf8))
    #expect(!worker.supportsHandoff)

    // Unknown overlap kind decodes leniently as .other
    let unknownOverlap = try JSONDecoder().decode(
        SessionOverlap.self,
        from: Data(#"{"with":"x","withTitle":"X","withHarness":"codex","kind":"future-kind","files":["a.ts"],"at":1}"#.utf8)
    )
    #expect(unknownOverlap.kind == .other)

    // SiblingsStatus decodes both full (v0.3.46) and older (v0.3.44 without pings) payloads
    let full = try JSONDecoder().decode(SiblingsStatus.self, from: Data(#"{"on":true,"pings":false}"#.utf8))
    #expect(full == SiblingsStatus(on: true, pings: false))
    let older = try JSONDecoder().decode(SiblingsStatus.self, from: Data(#"{"on":true}"#.utf8))
    #expect(older == SiblingsStatus(on: true, pings: nil))
}

@Test func overlapTextPrioritizesMergeConflictsAndTracksDismissalSignature() {
    #expect(OverlapText.primary(nil) == nil)
    #expect(OverlapText.badgeLabel([]) == nil)
    #expect(OverlapText.banner([]) == nil)

    let fileOv = SessionOverlap(with: "codex-1", withTitle: "Queue", withHarness: "codex", withBranch: "feat/q", kind: .fileOverlap, files: ["a.ts", "b.ts"], at: 100)
    let conflict = SessionOverlap(with: "agy-2", withTitle: "Auth", withHarness: "antigravity", withBranch: "feat/auth", kind: .mergeConflict, files: ["src/auth.ts", "src/a.ts", "src/b.ts", "src/c.ts"], at: 50)

    #expect(OverlapText.badgeLabel([fileOv]) == "Overlap")
    #expect(OverlapText.badgeLabel([fileOv, conflict]) == "Conflict")

    let b = OverlapText.banner([fileOv, conflict])
    #expect(b?.isConflict == true)
    #expect(b?.label == "Conflict")
    #expect(b?.target == "agy-2")
    #expect(b?.detail.contains("Auth (agy-2)") == true)
    #expect(b?.detail.contains("+1 more") == true)
    #expect(b?.files == "src/auth.ts, src/a.ts, src/b.ts (+1)")

    // Dismissing current signature hides banner; adding a new file changes signature and shows again
    let sig = OverlapText.signature([fileOv])
    #expect(OverlapText.banner([fileOv], dismissedSignature: sig) == nil)
    let updated = SessionOverlap(with: "codex-1", withTitle: "Queue", withHarness: "codex", withBranch: "feat/q", kind: .fileOverlap, files: ["a.ts", "b.ts", "c.ts"], at: 200)
    #expect(OverlapText.banner([updated], dismissedSignature: sig) != nil)
}

@Test func pingTextFiltersDismissedAndHidesSwitchForEndedSources() {
    let p1 = RelevancePing(id: "p1", from: "agy-1", fromTitle: "Socket fix", fromHarness: "antigravity", fromBranch: "fix-ws", to: "codex-2", text: "Raised frame cap to 1 MiB.", at: 200)
    let p2 = RelevancePing(id: "p2", from: "claude-3", fromTitle: "Auth", fromHarness: "claude", to: "codex-2", text: "Token TTL is 15m.", at: 100)
    let pDis = RelevancePing(id: "p3", from: "glm-4", fromTitle: "GLM", fromHarness: "glm", to: "codex-2", text: "Dismissed.", at: 300, dismissed: true)

    let b1 = PingText.banner([pDis, p1, p2], dismissed: [], liveSessions: ["agy-1", "codex-2"])
    #expect(b1?.ping.id == "p1")
    #expect(b1?.header == "From Socket fix (agy-1) (Antigravity, fix-ws)")
    #expect(b1?.extra == 1)
    #expect(b1?.canSwitch == true)

    // Optimistic dismissal falls through to p2; ended source disables Switch button
    let b2 = PingText.banner([pDis, p1, p2], dismissed: ["p1"], liveSessions: ["codex-2"])
    #expect(b2?.ping.id == "p2")
    #expect(b2?.extra == 0)
    #expect(b2?.canSwitch == false)

    #expect(PingText.banner([pDis, p1, p2], dismissed: ["p1", "p2"]) == nil)
}

@Test func handoffTargetsExcludesCurrentUnavailableUnsignedCodexAndNonAgents() {
    let kinds: [SessionKind] = [
        SessionKind(id: "claude", label: "Claude Code", available: true),
        SessionKind(id: "claude-glm", label: "Claude on GLM", available: true),
        SessionKind(id: "codex", label: "Codex", available: true, note: "not signed in"),
        SessionKind(id: "antigravity", label: "Antigravity", available: true),
        SessionKind(id: "custom-script", label: "My Script", available: true),
        SessionKind(id: "shell", label: "Shell", available: true),
    ]
    #expect(HandoffTargets.available(kinds: kinds, currentKind: "claude").map(\.id) == ["claude-glm", "antigravity"])

    let signedInKinds: [SessionKind] = [
        SessionKind(id: "claude", label: "Claude Code", available: true),
        SessionKind(id: "claude-glm", label: "Claude on GLM", available: false, note: "no key"),
        SessionKind(id: "codex", label: "Codex", available: true, note: "signed in"),
        SessionKind(id: "antigravity", label: "Antigravity", available: true),
    ]
    #expect(HandoffTargets.available(kinds: signedInKinds, currentKind: "antigravity").map(\.id) == ["claude", "codex"])
}
