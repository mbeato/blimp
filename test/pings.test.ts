import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeHookStatus } from "../src/hooks";
import {
  dismissPing,
  extractDirAreas,
  extractIssues,
  extractKeywords,
  FAIL_BACKOFF_MS,
  formatPingsContext,
  isValidPingId,
  MAX_PING_INJECT_CHARS,
  MAX_PING_TEXT_CHARS,
  MAX_PINGS_PER_TARGET,
  packPingsContext,
  PAIR_EVAL_COOLDOWN_MS,
  PAIR_PING_COOLDOWN_MS,
  parseRelevanceReply,
  pendingPingsFor,
  PING_TTL_MS,
  pingsOn,
  pingsTick,
  prunePings,
  readLatestTurn,
  readPings,
  relatednessReason,
  type RelevancePing,
  relevancePrompt,
  resetPingsStateForTest,
  savePings,
  selectCandidateTargets,
  setPingsOn,
  TARGET_ACTIVE_MS,
  withPings,
} from "../src/pings";
import type { Session } from "../src/sessions";
import { formatSiblingsCli, saveWhiteboard, type SessionWhiteboard, type SiblingEntry, type Whiteboard } from "../src/siblings";
import { readSiblingsLog } from "../src/siblings-log";

const tmp = mkdtempSync(join(tmpdir(), "blimp-pings-test-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function makeSibling(over: Partial<SiblingEntry> = {}): SiblingEntry {
  return {
    name: "sib-1",
    harness: "codex",
    title: "Unrelated task",
    branch: "feat/other",
    state: "done",
    updatedAt: 10_000_000,
    files: [],
    ...over,
  };
}

function makeSession(over: Partial<Session> = {}): Session {
  return {
    name: "src-1",
    pid: 100,
    clients: 1,
    created: 1000,
    dir: "/repo",
    cmd: "claude",
    kind: "claude",
    harness: "claude",
    pill: { harness: "claude", text: "Opus" },
    title: "Fix OAuth token refresh",
    status: "idle",
    state: "done",
    unread: false,
    updatedAt: 10_000_000,
    ...over,
  };
}

describe("deterministic relatedness filter", () => {
  test("extractIssues matches tickets and PR numbers while ignoring hex colors and encodings", () => {
    const ids = extractIssues("Fix ENG-1514 and #16 (not #1a2b3c, utf-8, sha-256, gpt-5, glm-5, v2-1)");
    expect([...ids].sort()).toEqual(["#16", "eng-1514"]);
  });

  test("extractDirAreas captures exact files, 2+ segment dirs, and non-generic stems without matching bare src/", () => {
    const a = extractDirAreas(["src/handoff.ts", "backend/api/auth.py"]);
    expect(a.has("file:src/handoff.ts")).toBe(true);
    expect(a.has("dir:backend/api")).toBe(true);
    expect(a.has("dir:src")).toBe(false);
    expect(a.has("stem:handoff")).toBe(true);
    expect(a.has("stem:auth")).toBe(true);

    const generic = extractDirAreas(["src/index.ts", "src/utils.ts"]);
    expect(generic.has("stem:index")).toBe(false);
    expect(generic.has("stem:utils")).toBe(false);
    expect(generic.has("dir:src")).toBe(false);
  });

  test("extractKeywords splits camelCase and strips stopwords and repo name", () => {
    const kw = extractKeywords("Fix WebSocket reconnect timeout in blimp", "blimp");
    expect(kw.has("socket")).toBe(true);
    expect(kw.has("reconnect")).toBe(true);
    expect(kw.has("timeout")).toBe(true);
    expect(kw.has("blimp")).toBe(false);
    expect(kw.has("fix")).toBe(false);
  });

  test("relatednessReason distinguishes related vs unrelated pairs cleanly", () => {
    // Shared issue ID
    expect(
      relatednessReason(
        { title: "Work on ENG-1514", branch: "eng-1514-api", files: [] },
        makeSibling({ title: "Tests for ENG-1514", branch: "eng-1514-tests" }),
      ),
    ).toBe("shared-issue");

    // Same checkout
    expect(
      relatednessReason(
        { title: "Alpha", branch: "a", files: [] },
        makeSibling({ title: "Beta", branch: "b", sameCheckout: true }),
      ),
    ).toBe("same-checkout");

    // Same non-default branch matches, while two separate worktrees on main do NOT
    expect(
      relatednessReason(
        { title: "Alpha", branch: "polish-usage", files: [] },
        makeSibling({ title: "Beta", branch: "polish-usage", sameCheckout: false }),
      ),
    ).toBe("same-branch");
    expect(
      relatednessReason(
        { title: "Alpha", branch: "main", files: ["src/alpha.ts"] },
        makeSibling({ title: "Beta", branch: "main", files: ["src/beta.ts"], sameCheckout: false }),
      ),
    ).toBeUndefined();

    // Shared 2+ segment directory or filename stem
    expect(
      relatednessReason(
        { title: "Auth work", branch: "a", files: ["backend/api/oauth.py"] },
        makeSibling({ title: "Session work", branch: "b", files: ["backend/api/middleware.py"] }),
      ),
    ).toBe("shared-area");
    expect(
      relatednessReason(
        { title: "Server", branch: "a", files: ["src/handoff.ts"] },
        makeSibling({ title: "UI", branch: "b", files: ["app/src/lib/handoff.ts"] }),
      ),
    ).toBe("shared-area");

    // Shared >= 2 domain keywords matches; 1 keyword does NOT
    expect(
      relatednessReason(
        { title: "WebSocket reconnect backoff", branch: "a", files: [] },
        makeSibling({ title: "Phone reconnect timeout socket", branch: "b", files: [] }),
      ),
    ).toBe("shared-keywords");
    expect(
      relatednessReason(
        { title: "WebSocket frame compression", branch: "a", files: [] },
        makeSibling({ title: "Billing invoice socket", branch: "b", files: [] }),
      ),
    ).toBeUndefined();
  });

  test("selectCandidateTargets enforces recency, chatable harness, cooldowns, ranking, and cap", () => {
    const now = 20_000_000;
    const sw: SessionWhiteboard = {
      repoKey: "/repo",
      repoName: "blimp",
      workRoot: "/repo",
      overlaps: [],
      siblings: [
        makeSibling({ name: "shell-1", harness: "shell", sameCheckout: true, updatedAt: now - 1000 }),
        makeSibling({ name: "stale-1", harness: "codex", sameCheckout: true, updatedAt: now - TARGET_ACTIVE_MS - 1 }),
        makeSibling({ name: "cooled-eval", harness: "codex", sameCheckout: true, updatedAt: now - 1000 }),
        makeSibling({ name: "cooled-ping", harness: "codex", sameCheckout: true, updatedAt: now - 1000 }),
        makeSibling({ name: "kw-match", harness: "claude", title: "OAuth refresh handler", updatedAt: now - 500 }),
        makeSibling({ name: "area-match", harness: "antigravity", files: ["backend/api/tokens.py"], updatedAt: now - 2000 }),
        makeSibling({ name: "issue-match", harness: "codex", title: "ENG-900 follow-up", updatedAt: now - 3000 }),
        makeSibling({ name: "checkout-1", harness: "glm", sameCheckout: true, updatedAt: now - 4000 }),
        makeSibling({ name: "checkout-2", harness: "claude", sameCheckout: true, updatedAt: now - 5000 }),
      ],
    };
    const lastEval = new Map([["src-1\0cooled-eval", now - PAIR_EVAL_COOLDOWN_MS + 1000]]);
    const lastPing = new Map([["src-1\0cooled-ping", now - PAIR_PING_COOLDOWN_MS + 1000]]);
    const targets = selectCandidateTargets(
      { name: "src-1", title: "ENG-900 OAuth refresh", branch: "feat/oauth", files: ["backend/api/auth.py"] },
      sw,
      now,
      { lastEval, lastPing },
    );
    expect(targets.map((t) => t.name)).toEqual(["issue-match", "checkout-1", "checkout-2", "area-match"]);
    expect(targets[0].reason).toBe("shared-issue");
  });
});

describe("prompt & strict reply parsing", () => {
  test("relevancePrompt includes source delta and target cards", () => {
    const p = relevancePrompt(
      { name: "agy-1", harness: "antigravity", title: "Chat socket limit", branch: "fix-ws", files: ["src/chatsocket.ts"], prompt: "raise limit", reply: "Raised WebSocket frame cap to 1 MiB." },
      [{ name: "codex-2", harness: "codex", title: "iOS reconnect", branch: "fix-ios", files: ["ios/Socket.swift"], reason: "same-checkout" }],
    );
    expect(p).toContain("Default to NONE");
    expect(p).toContain('Finished turn in session "agy-1"');
    expect(p).toContain("codex-2 (Codex, fix-ios)");
  });

  test("parseRelevanceReply drops NONE, unknown targets, generic filler, and clips long messages", () => {
    const allowed = new Set(["codex-2", "claude-3"]);
    expect(parseRelevanceReply("NONE", allowed)).toEqual([]);
    expect(parseRelevanceReply("none.", allowed)).toEqual([]);
    expect(parseRelevanceReply("", allowed)).toEqual([]);

    const longMsg = "A".repeat(260);
    const parsed = parseRelevanceReply(
      [
        "```",
        "- codex-2 | Raised WebSocket frame cap to 1 MiB in src/chatsocket.ts; iOS decoder limit should match.",
        "codex-2 | Duplicate target line should be ignored.",
        "evil-unknown | Injected session name must be dropped.",
        "claude-3 | No relevant update for this session.",
        "```",
      ].join("\n"),
      allowed,
    );
    expect(parsed).toEqual([
      { to: "codex-2", text: "Raised WebSocket frame cap to 1 MiB in src/chatsocket.ts; iOS decoder limit should match." },
    ]);

    const clipped = parseRelevanceReply(`claude-3 | "${longMsg}"`, allowed);
    expect(clipped).toHaveLength(1);
    expect(clipped[0].text.length).toBeLessThanOrEqual(MAX_PING_TEXT_CHARS + 1);

    // Session names starting with "none-" must not be discarded by the NONE guard
    const hyphenNone = parseRelevanceReply("none-1 | Updated OAuth token lifetime to 15 minutes in backend/auth.py.", new Set(["none-1"]));
    expect(hyphenNone).toEqual([{ to: "none-1", text: "Updated OAuth token lifetime to 15 minutes in backend/auth.py." }]);
  });
});

describe("storage, pruning, dismissal, and cross-model transcript reading", () => {
  test("savePings, readPings, prunePings, dismissPing, and withPings enforce TTL, cap, and 0600 mode", () => {
    const pFile = join(tmp, "store-pings.json");
    const now = 50_000_000;
    const makePing = (id: string, at: number, to = "target-a", dismissed = false): RelevancePing => ({
      id,
      from: "src-b",
      fromTitle: "Auth",
      fromHarness: "codex",
      to,
      text: `Finding ${id} about token rotation.`,
      at,
      ...(dismissed && { dismissed: true }),
    });
    const pruned = prunePings(
      [
        makePing("p-expired", now - PING_TTL_MS - 10),
        makePing("p-dead", now - 1000, "gone-session"),
        makePing("p-1", now - 4000),
        makePing("p-2", now - 3000),
        makePing("p-3", now - 2000),
        makePing("p-4", now - 1000),
        makePing("p-dis", now - 500, "target-a", true),
      ],
      new Set(["target-a"]),
      now,
    );
    expect(pruned.filter((p) => !p.dismissed).map((p) => p.id)).toEqual(["p-4", "p-3", "p-2"]);
    expect(pruned.filter((p) => p.dismissed).map((p) => p.id)).toEqual(["p-dis"]);

    // Transient empty liveNames (zmx list failure) must NOT wipe non-expired pings
    const preserved = prunePings([makePing("p-alive", now - 1000, "target-a"), makePing("p-old", now - PING_TTL_MS - 10, "target-a")], new Set(), now);
    expect(preserved.map((p) => p.id)).toEqual(["p-alive"]);

    savePings({ updatedAt: now, pings: pruned }, pFile);
    expect(statSync(pFile).mode & 0o777).toBe(0o600);
    expect(readPings(pFile).pings).toHaveLength(4);

    const attached = withPings([makeSession({ name: "target-a" }), makeSession({ name: "other" })], readPings(pFile), now);
    expect(attached[0].pings?.map((p) => p.id)).toEqual(["p-4", "p-3", "p-2"]);
    expect(attached[1].pings).toBeUndefined();

    expect(isValidPingId("p-4")).toBe(false); // < 4 chars
    expect(isValidPingId("ping_1234")).toBe(true);
    expect(isValidPingId("../etc")).toBe(false);

    const pFile2 = join(tmp, "dismiss-pings.json");
    const dismissLog = join(tmp, "dismiss-log.jsonl");
    savePings({ updatedAt: now, pings: [makePing("ping1234", now - 1000)] }, pFile2);
    expect(dismissPing("nope1234", pFile2, dismissLog, () => now)).toBe(false);
    expect(dismissPing("ping1234", pFile2, dismissLog, () => now)).toBe(true);
    expect(readPings(pFile2).pings[0].dismissed).toBe(true);
    expect(readSiblingsLog(dismissLog)).toEqual([
      { ts: now, event: "ping-dismiss", pingId: "ping1234", from: "src-b", to: "target-a", ageMs: 1000, wasInjected: false },
    ]);
  });

  test("readLatestTurn parses Claude, Codex, and Antigravity transcripts and tracks turnKey changes", async () => {
    const clFile = join(tmp, "cl.jsonl");
    const toolLines = Array.from({ length: 10 }, (_, i) => [
      JSON.stringify({ type: "assistant", uuid: `tu${i}`, timestamp: `2026-12-12T10:00:0${Math.min(i, 9)}Z`, message: { role: "assistant", content: [{ type: "tool_use", id: `call_${i}`, name: "Read", input: { file_path: `/repo/f${i}.ts` } }] } }),
      JSON.stringify({ type: "user", uuid: `tr${i}`, timestamp: `2026-12-12T10:00:0${Math.min(i, 9)}Z`, message: { role: "user", content: [{ type: "tool_result", tool_use_id: `call_${i}`, content: "ok" }] } }),
    ]).flat();
    writeFileSync(
      clFile,
      [
        JSON.stringify({ type: "user", uuid: "u1", timestamp: "2026-12-12T10:00:00Z", message: { role: "user", content: "Check auth token expiry" } }),
        ...toolLines,
        JSON.stringify({ type: "assistant", uuid: "a1", timestamp: "2026-12-12T10:00:55Z", message: { role: "assistant", content: [{ type: "text", text: "Found that OAuth tokens expire after 15m and need refresh lock." }] } }),
      ].join("\n") + "\n",
    );
    const clTurn = await readLatestTurn(makeSession({ name: "cl-1", sessionId: "sid-cl", harness: "claude", transcript: clFile }));
    expect(clTurn?.prompt).toContain("Check auth token expiry");
    expect(clTurn?.reply).toContain("OAuth tokens expire after 15m");
    expect(clTurn?.turnKey).toBe("sid-cl:a1#0");
    expect(clTurn?.at).toBe(Date.parse("2026-12-12T10:00:55Z"));

    const cxFile = join(tmp, "cx.jsonl");
    writeFileSync(
      cxFile,
      [
        JSON.stringify({ type: "event_msg", timestamp: "2026-12-12T10:01:00Z", payload: { type: "item_completed", item: { type: "UserMessage", id: "cxu1", content: [{ type: "text", text: "Audit schema" }] } } }),
        JSON.stringify({ type: "response_item", timestamp: "2026-12-12T10:01:05Z", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Renamed user_id column to account_id in migration 042." }] } }),
      ].join("\n") + "\n",
    );
    const cxTurn = await readLatestTurn(makeSession({ name: "cx-1", sessionId: "sid-cx", harness: "codex", transcript: cxFile }));
    expect(cxTurn?.prompt).toContain("Audit schema");
    expect(cxTurn?.reply).toContain("Renamed user_id column to account_id");

    const agyFile = join(tmp, "agy.jsonl");
    writeFileSync(
      agyFile,
      [
        JSON.stringify({ step_index: 1, type: "USER_INPUT", created_at: "2026-12-12T10:02:00Z", content: "<USER_REQUEST>\nFix frame cap\n</USER_REQUEST>" }),
        JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", created_at: "2026-12-12T10:02:05Z", content: "Raised chat socket frame chunking cap to 1 MiB in src/chatsocket.ts." }),
      ].join("\n") + "\n",
    );
    const agyTurn = await readLatestTurn(makeSession({ name: "agy-1", sessionId: "sid-agy", harness: "antigravity", transcript: agyFile }));
    expect(agyTurn?.prompt).toContain("Fix frame cap");
    expect(agyTurn?.reply).toContain("Raised chat socket frame chunking cap to 1 MiB");
  });
});

describe("pingsTick, hook delivery, and CLI formatting", () => {
  beforeEach(() => resetPingsStateForTest());

  test("pingsTick gates unrelated/short turns, batches one Haiku call, respects cooldowns/backoff, and reconciles delivery", async () => {
    const pFile = join(tmp, "tick-pings.json");
    let nowVal = 100_000_000;
    const wb: Whiteboard = {
      updatedAt: nowVal,
      bySession: {
        "agy-src": {
          repoKey: "/repo",
          repoName: "blimp",
          workRoot: "/repo",
          overlaps: [],
          siblings: [
            makeSibling({ name: "codex-dst", harness: "codex", title: "iOS socket reconnect", branch: "fix-reconnect", files: ["ios/Blimp/Net/Socket.swift"], sameCheckout: true, updatedAt: nowVal - 2000 }),
            makeSibling({ name: "claude-unrel", harness: "claude", title: "CSS font tweak", branch: "feat/fonts", files: ["docs/fonts.md"], sameCheckout: false, updatedAt: nowVal - 2000 }),
          ],
        },
        "codex-dst": {
          repoKey: "/repo",
          repoName: "blimp",
          workRoot: "/repo",
          overlaps: [],
          siblings: [
            makeSibling({ name: "agy-src", harness: "antigravity", title: "Chat socket limit", branch: "fix-reconnect", files: ["src/chatsocket.ts"], sameCheckout: true, updatedAt: nowVal - 1000 }),
          ],
        },
      },
    };
    const sessions = [
      makeSession({ name: "agy-src", harness: "antigravity", title: "Chat socket limit", state: "done", updatedAt: nowVal - 1000 }),
      makeSession({ name: "codex-dst", harness: "codex", title: "iOS socket reconnect", state: "working", updatedAt: nowVal - 2000 }),
      makeSession({ name: "claude-unrel", harness: "claude", title: "CSS font tweak", state: "working", updatedAt: nowVal - 2000 }),
    ];

    let currentTurn = { turnKey: "t1", prompt: "Fix frame size", reply: "ok", replyLen: 2 };
    let delivered: string[] = [];
    let askCalls = 0;
    let enabled = true;
    let namesEnabled = true;

    const deps = {
      sessions: async () => sessions,
      whiteboard: () => ({ ...wb, updatedAt: nowVal }),
      readTurn: async (s: Session) => (s.name === "agy-src" ? currentTurn : null),
      deliveredFor: (name: string) => (name === "codex-dst" ? delivered : []),
      file: pFile,
      on: () => enabled,
      namesOn: () => namesEnabled,
      newId: () => `ping_${askCalls}`,
      startedAt: nowVal - 60_000,
      seedOnFirstTick: false,
    };

    // Mid-turn PermissionRequest waiting must NOT trigger a Haiku call or burn cooldown
    sessions[0].state = "waiting";
    sessions[0].prompt = { kind: "permission", at: nowVal };
    currentTurn = { turnKey: "t-perm", prompt: "Fix frame size", reply: "Let me check the chat socket file before editing it carefully.", replyLen: 62 };
    await pingsTick(async () => (++askCalls, "NONE"), () => nowVal, deps);
    expect(askCalls).toBe(0);
    sessions[0].state = "done";
    sessions[0].prompt = undefined;

    // Short reply (< MIN_REPLY_CHARS) -> zero LLM calls
    currentTurn = { turnKey: "t1", prompt: "Fix frame size", reply: "ok", replyLen: 2 };
    await pingsTick(async () => (++askCalls, "NONE"), () => nowVal, deps);
    expect(askCalls).toBe(0);

    // Substantive reply with namesOn=false -> zero LLM calls
    currentTurn = {
      turnKey: "t2",
      prompt: "Raise chat WebSocket limit",
      reply: "Raised chat WebSocket snapshot chunk limit to 1 MiB in src/chatsocket.ts so large frames split cleanly.",
      replyLen: 103,
    };
    namesEnabled = false;
    await pingsTick(async () => (++askCalls, "NONE"), () => nowVal, deps);
    expect(askCalls).toBe(0);

    // Enable names -> ONE call targeting ONLY codex-dst (claude-unrel filtered out deterministically)
    namesEnabled = true;
    let seenPrompt = "";
    await pingsTick(
      async (prompt) => {
        askCalls++;
        seenPrompt = prompt;
        return "codex-dst | Raised chat WebSocket chunk limit to 1 MiB in src/chatsocket.ts; iOS receive limit should match.";
      },
      () => nowVal,
      deps,
    );
    expect(askCalls).toBe(1);
    expect(seenPrompt).toContain("codex-dst");
    expect(seenPrompt).not.toContain("claude-unrel");

    const saved = readPings(pFile);
    expect(saved.pings).toHaveLength(1);
    expect(saved.pings[0]).toMatchObject({
      id: "ping_1",
      from: "agy-src",
      to: "codex-dst",
      fromHarness: "antigravity",
    });

    // Same turnKey does NOT re-call Haiku
    await pingsTick(async () => (++askCalls, "NONE"), () => nowVal + 30_000, deps);
    expect(askCalls).toBe(1);

    // Reconcile delivered ping from status/<to>.json into injectedAt
    delivered = ["ping_1"];
    await pingsTick(async () => (++askCalls, "NONE"), () => nowVal + 40_000, deps);
    expect(readPings(pFile).pings[0].injectedAt).toBe(nowVal + 40_000);

    // Failure backoff: failed call blocks next call for FAIL_BACKOFF_MS, and does NOT permanently drop turn t3
    nowVal += PAIR_PING_COOLDOWN_MS + 60_000;
    currentTurn = { ...currentTurn, turnKey: "t3" };
    await pingsTick(async () => (++askCalls, undefined), () => nowVal, deps);
    expect(askCalls).toBe(2);
    await pingsTick(async () => (++askCalls, "NONE"), () => nowVal + FAIL_BACKOFF_MS - 1000, deps);
    expect(askCalls).toBe(2);

    // After backoff expires, t3 IS retried; turning pings off mid-flight prevents resurrecting a ping
    nowVal += FAIL_BACKOFF_MS + 1000;
    await pingsTick(
      async () => {
        askCalls++;
        enabled = false;
        return "codex-dst | Should not be written after toggle off.";
      },
      () => nowVal,
      deps,
    );
    expect(askCalls).toBe(3);
    expect(readPings(pFile).pings.some((p) => p.text.includes("Should not be written"))).toBe(false);

    // Startup seeding skips pre-existing idle turns on the first tick without calling Haiku
    resetPingsStateForTest();
    enabled = true;
    let seedCalls = 0;
    await pingsTick(async () => (++seedCalls, "NONE"), () => nowVal, { ...deps, seedOnFirstTick: true });
    expect(seedCalls).toBe(0);
    // Same pre-existing turn stays quiet on second tick too
    await pingsTick(async () => (++seedCalls, "NONE"), () => nowVal + 5000, { ...deps, seedOnFirstTick: true });
    expect(seedCalls).toBe(0);
  });

  test("UserPromptSubmit hook injects pending ping strictly once even when whiteboard is unchanged, and respects toggles", () => {
    const dir = mkdtempSync(join(tmp, "hook-pings-"));
    const statusDir = join(dir, "status");
    const wbFile = join(dir, "whiteboard.json");
    const pFile = join(dir, "pings.json");
    const cfgFile = join(dir, "config.json");
    const now = Date.now();

    saveWhiteboard(
      {
        updatedAt: now,
        bySession: {
          "codex-dst": {
            repoKey: "/repo",
            repoName: "blimp",
            workRoot: "/repo",
            overlaps: [],
            siblings: [makeSibling({ name: "agy-src", harness: "antigravity", title: "Socket fix", branch: "fix-ws", updatedAt: now })],
          },
        },
      },
      wbFile,
    );

    const promptEvent = JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "sid-1" });
    // First turn injects whiteboard only (no pings yet)
    const first = writeHookStatus(promptEvent, "codex-dst", statusDir, true, undefined, undefined, undefined, wbFile, cfgFile, pFile);
    expect(first).toContain("[blimp: active siblings in blimp]");
    expect(first).not.toContain("[blimp: relevant update");

    // Second turn with unchanged whiteboard and no pings -> silent
    const second = writeHookStatus(promptEvent, "codex-dst", statusDir, true, undefined, undefined, undefined, wbFile, cfgFile, pFile);
    expect(second).toBeUndefined();

    // Queue a relevance ping -> third turn injects ONLY the ping even though whiteboard didn't change
    savePings(
      {
        updatedAt: now,
        pings: [
          {
            id: "ping_abc123",
            from: "agy-src",
            fromTitle: "Socket fix",
            fromHarness: "antigravity",
            fromBranch: "fix-ws",
            to: "codex-dst",
            text: "Raised WebSocket frame cap to 1 MiB in src/chatsocket.ts.",
            at: now,
          },
        ],
      },
      pFile,
    );
    const third = writeHookStatus(promptEvent, "codex-dst", statusDir, true, undefined, undefined, undefined, wbFile, cfgFile, pFile);
    expect(third).toBeDefined();
    const parsedThird = JSON.parse(third!);
    expect(parsedThird.hookSpecificOutput.additionalContext).toContain("[blimp: relevant update from sibling session]");
    expect(parsedThird.hookSpecificOutput.additionalContext).toContain("Raised WebSocket frame cap to 1 MiB");
    expect(parsedThird.hookSpecificOutput.additionalContext).not.toContain("[blimp: active siblings in blimp]");

    // Fourth turn -> already delivered in status/codex-dst.json -> silent!
    const fourth = writeHookStatus(promptEvent, "codex-dst", statusDir, true, undefined, undefined, undefined, wbFile, cfgFile, pFile);
    expect(fourth).toBeUndefined();

    // Subagent prompt never gets injected even for a fresh ping
    savePings(
      {
        updatedAt: now,
        pings: [
          {
            id: "ping_sub123",
            from: "agy-src",
            fromTitle: "Socket fix",
            fromHarness: "antigravity",
            to: "codex-dst",
            text: "Another finding about reconnect backoff.",
            at: now,
          },
        ],
      },
      pFile,
    );
    const sub = writeHookStatus(
      JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "sid-1", agent_id: "sub-1" }),
      "codex-dst",
      statusDir,
      false,
      undefined,
      undefined,
      undefined,
      wbFile,
      cfgFile,
      pFile,
    );
    expect(sub).toBeUndefined();

    // Disable pings via config -> clears custom storeFile AND silences main prompt
    setPingsOn(false, cfgFile, pFile);
    expect(pingsOn(cfgFile)).toBe(false);
    expect(readPings(pFile).pings).toEqual([]);
    const disabled = writeHookStatus(promptEvent, "codex-dst", statusDir, true, undefined, undefined, undefined, wbFile, cfgFile, pFile);
    expect(disabled).toBeUndefined();

    // packPingsContext fits intact pings + footer within MAX_PING_INJECT_CHARS and ONLY returns deliveredIds that fit
    const bigPings = [1, 2, 3].map((i) => ({
      id: `ping_cap_${i}`,
      from: `session-long-name-${i}`,
      fromTitle: "Long",
      fromHarness: "antigravity" as const,
      fromBranch: "feature/very-long-branch-name",
      to: "codex-dst",
      text: "X".repeat(190),
      at: now - i * 1000,
    }));
    const packed = packPingsContext(bigPings, now);
    expect(packed.text.length).toBeLessThanOrEqual(MAX_PING_INJECT_CHARS);
    expect(packed.text).toContain("Inspect with `blimpd read session-long-name-1` if helpful.");
    expect(packed.deliveredIds).toEqual(["ping_cap_1"]);
    expect(formatPingsContext(bigPings, now)).toBe(packed.text);

    // Remaining overflow pings stay pending and are delivered on subsequent prompts instead of being lost
    setPingsOn(true, cfgFile, pFile);
    savePings({ updatedAt: now, pings: bigPings }, pFile);
    const overflow1 = writeHookStatus(promptEvent, "codex-dst", statusDir, true, undefined, undefined, undefined, wbFile, cfgFile, pFile);
    const overflow2 = writeHookStatus(promptEvent, "codex-dst", statusDir, true, undefined, undefined, undefined, wbFile, cfgFile, pFile);
    const overflow3 = writeHookStatus(promptEvent, "codex-dst", statusDir, true, undefined, undefined, undefined, wbFile, cfgFile, pFile);
    const overflow4 = writeHookStatus(promptEvent, "codex-dst", statusDir, true, undefined, undefined, undefined, wbFile, cfgFile, pFile);
    expect(overflow1).toContain("session-long-name-1");
    expect(overflow2).toContain("session-long-name-2");
    expect(overflow3).toContain("session-long-name-3");
    expect(overflow4).toBeUndefined();

    // formatSiblingsCli displays active heads-ups and hides dismissed or expired ones
    const cliOut = formatSiblingsCli(
      undefined,
      "codex-dst",
      now,
      [
        { id: "p1", from: "agy-src", fromHarness: "antigravity", to: "codex-dst", text: "Raised frame cap to 1 MiB.", at: now },
        { id: "p2", from: "agy-src", fromHarness: "antigravity", to: "codex-dst", text: "Dismissed item.", at: now, dismissed: true },
        { id: "p3", from: "agy-src", fromHarness: "antigravity", to: "codex-dst", text: "Expired item.", at: now - PING_TTL_MS - 1000 },
      ],
    );
    expect(cliOut).toContain("Raised frame cap to 1 MiB.");
    expect(cliOut).not.toContain("Dismissed item.");
    expect(cliOut).not.toContain("Expired item.");

    // pendingPingsFor ignores already-injected pings
    expect(
      pendingPingsFor("codex-dst", [], { updatedAt: now, pings: [{ id: "p1", from: "a", fromTitle: "A", fromHarness: "claude", to: "codex-dst", text: "hi there finding", at: now, injectedAt: now }] }, now),
    ).toEqual([]);
  });

  test("HTTP endpoints GET/PUT /siblings and POST /pings/:id/dismiss work end-to-end against blimpd", async () => {
    const srvTmp = mkdtempSync(join(tmpdir(), "blimp-pings-srv-"));
    const sock = join(srvTmp, "blimpd.sock");
    const claudeCfg = join(srvTmp, "claude");
    mkdirSync(claudeCfg, { recursive: true });
    writeFileSync(join(srvTmp, "config.json"), JSON.stringify({ names: false }));
    const env = { ...process.env, BLIMPD_SOCKET: sock, CLAUDE_CONFIG_DIR: claudeCfg };
    const server = Bun.spawn(["bun", join(import.meta.dir, "..", "src", "main.ts"), "serve"], {
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    let token = "";
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      try {
        if (statSync(sock).isSocket()) {
          token = readFileSync(join(srvTmp, "token"), "utf8").trim();
          if (token) break;
        }
      } catch {}
      await Bun.sleep(50);
    }
    expect(token).not.toBe("");

    const api = (path: string, init: RequestInit = {}) =>
      fetch(`http://blimpd${path}`, {
        ...init,
        unix: sock,
        headers: { Authorization: `Bearer ${token}`, ...(init.headers as any) },
      } as any);

    try {
      // Initial GET /siblings reports both on and pings true
      const g1 = (await (await api("/siblings")).json()) as any;
      expect(g1.on).toBe(true);
      expect(g1.pings).toBe(true);

      // PUT /siblings validates body
      expect((await api("/siblings", { method: "PUT", body: JSON.stringify({}) })).status).toBe(400);
      expect((await api("/siblings", { method: "PUT", body: JSON.stringify({ pings: "yes" }) })).status).toBe(400);

      // Toggle pings independently of siblings
      expect((await api("/siblings", { method: "PUT", body: JSON.stringify({ pings: false }) })).status).toBe(204);
      const g2 = (await (await api("/siblings")).json()) as any;
      expect(g2.on).toBe(true);
      expect(g2.pings).toBe(false);

      // Write a ping and test POST /pings/:id/dismiss (before re-enabling pingsTick, which prunes dead targets)
      savePings(
        {
          updatedAt: Date.now(),
          pings: [
            {
              id: "ping_http01",
              from: "agy-1",
              fromTitle: "Agy",
              fromHarness: "antigravity",
              to: "codex-1",
              text: "Updated API schema.",
              at: Date.now(),
            },
          ],
        },
        join(srvTmp, "pings.json"),
      );
      expect((await api("/pings/bad!/dismiss", { method: "POST" })).status).toBe(400);
      expect((await api("/pings/missing123/dismiss", { method: "POST" })).status).toBe(404);
      expect((await api("/pings/ping_http01/dismiss", { method: "POST" })).status).toBe(204);
      expect(readPings(join(srvTmp, "pings.json")).pings[0].dismissed).toBe(true);

      // Re-enable pings and confirm GET /siblings reflects pings: true
      expect((await api("/siblings", { method: "PUT", body: JSON.stringify({ pings: true }) })).status).toBe(204);
      const g2b = (await (await api("/siblings")).json()) as any;
      expect(g2b.pings).toBe(true);

      // Turning off siblings disables effective pings as well
      expect((await api("/siblings", { method: "PUT", body: JSON.stringify({ on: false }) })).status).toBe(204);
      const g3 = (await (await api("/siblings")).json()) as any;
      expect(g3.on).toBe(false);
      expect(g3.pings).toBe(false);
    } finally {
      server.kill();
      await server.exited;
      rmSync(srvTmp, { recursive: true, force: true });
    }
  }, 15000);
});
