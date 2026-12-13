import { afterAll, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  analyzeLiveLogs,
  extractJsonObject,
  formatFixtureReport,
  formatLiveReport,
  gradeLiveLogs,
  runEvalSiblings,
  runFixtureEval,
  V1_FIXTURES,
  V3_FIXTURES,
} from "../src/eval-siblings";
import { writeHookStatus } from "../src/hooks";
import { dismissPing, pingsTick, readPings, resetPingsStateForTest, savePings } from "../src/pings";
import type { Session } from "../src/sessions";
import { isIgnoredPath, normalizeRepoPath, saveWhiteboard, type SiblingEntry, type Whiteboard } from "../src/siblings";
import { appendSiblingsLog, MAX_LOG_BYTES, readSiblingsLog, redactText, type SiblingsLogEvent } from "../src/siblings-log";

const tmp = mkdtempSync(join(tmpdir(), "blimp-siblings-eval-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function makeSibling(over: Partial<SiblingEntry> = {}): SiblingEntry {
  return {
    name: "sib-1",
    harness: "codex",
    title: "Sibling task",
    branch: "feat/other",
    state: "working",
    updatedAt: 1_800_000_000_000,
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
    title: "Source task",
    status: "idle",
    state: "done",
    unread: false,
    updatedAt: 1_800_000_000_000,
    ...over,
  };
}

describe("whiteboard noise filtering (.superpowers & .planning)", () => {
  test("ignores .superpowers and .planning at repo root and inside worktrees while keeping real worktree source files", () => {
    const repo = join(tmp, "filter-repo");
    mkdirSync(join(repo, ".worktrees", "x", "src"), { recursive: true });
    mkdirSync(join(repo, ".worktrees", "x", ".superpowers", "sdd"), { recursive: true });
    mkdirSync(join(repo, ".planning"), { recursive: true });
    writeFileSync(join(repo, ".worktrees", "x", "src", "foo.ts"), "export const x = 1;\n");

    expect(isIgnoredPath(".superpowers")).toBe(true);
    expect(isIgnoredPath(".superpowers/task.md")).toBe(true);
    expect(isIgnoredPath(".worktrees/x/.superpowers/sdd/progress.md")).toBe(true);
    expect(isIgnoredPath(".worktrees/x/.superpowers")).toBe(true);
    expect(isIgnoredPath(".planning")).toBe(true);
    expect(isIgnoredPath(".planning/ROADMAP.md")).toBe(true);
    expect(isIgnoredPath(".worktrees/x/.planning/PHASE.md")).toBe(true);

    expect(isIgnoredPath(".worktrees/x/src/foo.ts")).toBe(false);
    expect(isIgnoredPath(".claude/worktrees/feat/src/bar.ts")).toBe(false);
    expect(isIgnoredPath("src/superpowers.ts")).toBe(false);
    expect(isIgnoredPath("src/planning.ts")).toBe(false);

    expect(normalizeRepoPath(join(repo, ".worktrees/x/.superpowers/sdd/progress.md"), repo)).toBeUndefined();
    expect(normalizeRepoPath(join(repo, ".planning/ROADMAP.md"), repo)).toBeUndefined();
    expect(normalizeRepoPath(join(repo, ".worktrees/x/src/foo.ts"), repo)).toBe(".worktrees/x/src/foo.ts");
  });
});

describe("redacted append-only telemetry log (siblings-log.ts)", () => {
  test("redactText scrubs API keys, GitHub tokens, AWS keys, JWTs, Bearer headers, and key=value secrets without corrupting normal prose", () => {
    const sample = [
      "anthropic sk-ant-api03-secretvalue123456",
      "openai sk-proj-1234567890abcdef1234",
      "gh ghp_abcdef1234567890 and gho_1234567890abcdef and ghr_1234567890abcdef",
      "aws AKIAIOSFODNN7EXAMPLE",
      "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature12345",
      "Authorization: Bearer super_secret_token_9999==",
      'password="my secret pass" passwd=hunter2 pwd: mypwd123 api_key=abc123xyz api-key: "k-9999" {"token": "tok_secret_1"} secret=topsecret',
      "Normal prose: updated OAuth token lifetime to 15m in src/pings.ts.",
    ].join("\n");

    const clean = redactText(sample);
    expect(clean).not.toContain("secretvalue123456");
    expect(clean).not.toContain("1234567890abcdef1234");
    expect(clean).not.toContain("ghp_abcdef1234567890");
    expect(clean).not.toContain("gho_1234567890abcdef");
    expect(clean).not.toContain("ghr_1234567890abcdef");
    expect(clean).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(clean).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(clean).not.toContain("super_secret_token_9999");
    expect(clean).not.toContain("my secret pass");
    expect(clean).not.toContain("hunter2");
    expect(clean).not.toContain("mypwd123");
    expect(clean).not.toContain("abc123xyz");
    expect(clean).not.toContain("k-9999");
    expect(clean).not.toContain("tok_secret_1");
    expect(clean).not.toContain("topsecret");

    expect(clean).toContain("[REDACTED:anthropic-key]");
    expect(clean).toContain("[REDACTED:api-key]");
    expect(clean).toContain("[REDACTED:github-token]");
    expect(clean).toContain("[REDACTED:aws-key]");
    expect(clean).toContain("[REDACTED:jwt]");
    expect(clean).toContain("Bearer [REDACTED:bearer]");
    expect(clean).toContain("[REDACTED:secret]");
    expect(clean).toContain("Normal prose: updated OAuth token lifetime to 15m in src/pings.ts.");
    // Idempotent: re-redacting already redacted text does not double-wrap markers
    expect(redactText(clean)).toBe(clean);

    // Prefixed env vars, camelCase/snake_case keys, fine-grained PATs, URL creds, truncated JWTs & truncated quotes
    const extra = [
      "DATABASE_PASSWORD=pg_super_secret",
      "ZAI_API_KEY=zai_live_987654321",
      "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLE",
      'access_token="oauth_acc_123456"',
      'refreshToken: "oauth_ref_654321"',
      "pat github_pat_11ABCDEF1234567890_xyz",
      "url postgres://admin:dbpass99@db.internal:5432/prod",
      "trunc_jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0",
      'trunc_quote secret="unterminated_secret_val',
    ].join("\n");
    const cleanExtra = redactText(extra);
    for (const leaked of [
      "pg_super_secret",
      "zai_live_987654321",
      "wJalrXUtnFEMI",
      "oauth_acc_123456",
      "oauth_ref_654321",
      "github_pat_11ABCDEF1234567890_xyz",
      "dbpass99",
      "eyJhbGciOiJIUzI1NiJ9",
      "unterminated_secret_val",
    ]) {
      expect(cleanExtra).not.toContain(leaked);
    }
    expect(cleanExtra).toContain("[REDACTED:url-secret]");
    expect(redactText(cleanExtra)).toBe(cleanExtra);
  });

  test("appendSiblingsLog deep-redacts & clips previews, enforces 0600/0700 modes, rotates to .1, and readSiblingsLog reads across rotation and skips bad lines", () => {
    expect(MAX_LOG_BYTES).toBe(5 * 1024 * 1024);
    const dir = join(tmp, "log-store");
    const logFile = join(dir, "siblings-log.jsonl");

    appendSiblingsLog(
      {
        ts: 1000,
        event: "ping-eval",
        from: "s1",
        fromHarness: "claude",
        fromTitle: `Fix sk-ant-secret1234567890 ${"T".repeat(150)}`,
        repo: "blimp",
        targets: [{ name: "s2", harness: "codex", title: `Target token=mysecretval ${"X".repeat(150)}`, reason: "same-branch" }],
        outcome: "ping",
        durationMs: 250,
        pings: [{ id: "p1", to: "s2", text: "Rotated key AKIAIOSFODNN7EXAMPLE in auth." }],
        promptPreview: `Bearer verysecrettoken123456 ${"P".repeat(300)}`,
        replyPreview: `password=supersecret ${"R".repeat(400)}`,
      },
      logFile,
    );

    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(logFile).mode & 0o777).toBe(0o600);

    const [first] = readSiblingsLog(logFile);
    expect(first.event).toBe("ping-eval");
    if (first.event === "ping-eval") {
      expect(first.fromTitle.length).toBeLessThanOrEqual(120);
      expect(first.fromTitle).not.toContain("sk-ant-secret1234567890");
      expect(first.targets[0].title.length).toBeLessThanOrEqual(120);
      expect(first.targets[0].title).not.toContain("mysecretval");
      expect(first.pings[0].text).toContain("[REDACTED:aws-key]");
      expect(first.promptPreview!.length).toBeLessThanOrEqual(240);
      expect(first.promptPreview).not.toContain("verysecrettoken123456");
      expect(first.replyPreview.length).toBeLessThanOrEqual(320);
      expect(first.replyPreview).not.toContain("supersecret");
    }

    // Rotation test with small maxBytes threshold (each line ~79 bytes: 1st+2nd go to .1, 3rd starts new active file)
    const rotFile = join(tmp, "rot", "siblings-log.jsonl");
    appendSiblingsLog({ ts: 100, event: "sibling-action", action: "read", session: "a", target: "b" }, rotFile, 120);
    appendSiblingsLog({ ts: 200, event: "sibling-action", action: "read", session: "a", target: "c" }, rotFile, 120);
    appendSiblingsLog({ ts: 300, event: "sibling-action", action: "send", session: "a", target: "d" }, rotFile, 120);
    expect(existsSync(`${rotFile}.1`)).toBe(true);
    expect(existsSync(rotFile)).toBe(true);
    expect(readFileSync(`${rotFile}.1`, "utf8").trim().split("\n")).toHaveLength(2);
    expect(readFileSync(rotFile, "utf8").trim().split("\n")).toHaveLength(1);

    // Inject malformed lines into active file to confirm resilience
    writeFileSync(rotFile, `${readFileSync(rotFile, "utf8")}not-json\n{"ts":"bad","event":"whiteboard"}\n{"ts":250,"event":"unknown"}\n`);

    const allRot = readSiblingsLog(rotFile);
    expect(allRot.map((e) => e.ts)).toEqual([100, 200, 300]);
    expect(readSiblingsLog(rotFile, { sinceMs: 150 }).map((e) => e.ts)).toEqual([200, 300]);

    // Fail-open on unwritable path (parent is an existing regular file)
    const blocker = join(tmp, "regular-file-blocker");
    writeFileSync(blocker, "nope");
    expect(() =>
      appendSiblingsLog({ ts: 500, event: "sibling-action", action: "read", session: "a", target: "b" }, join(blocker, "nested.jsonl")),
    ).not.toThrow();
    expect(readSiblingsLog(join(tmp, "does-not-exist", "siblings-log.jsonl"))).toEqual([]);
  });
});

describe("telemetry wiring (hooks, pingsTick, dismissPing)", () => {
  beforeEach(() => resetPingsStateForTest());

  test("hooks log whiteboard (initial + reminded), ping-deliver, and PostToolUse overlap events", () => {
    const dir = join(tmp, "hook-telemetry");
    const repo = join(dir, "repo");
    const statusDir = join(dir, "status");
    const wbFile = join(dir, "whiteboard.json");
    const cfgFile = join(dir, "config.json");
    const pFile = join(dir, "pings.json");
    const logFile = join(dir, "siblings-log.jsonl");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src", "shared.ts"), "export const x = 1;\n");

    const t0 = 1_800_000_000_000;
    setSystemTime(new Date(t0));
    try {
      const writeWb = (at: number) =>
        saveWhiteboard(
          {
            updatedAt: at,
            bySession: {
              "s-main": {
                repoKey: repo,
                repoName: "blimp",
                workRoot: repo,
                siblings: [
                  makeSibling({
                    name: "s-codex",
                    harness: "codex",
                    branch: "feat/x",
                    sameCheckout: true,
                    updatedAt: at - 5_000,
                    files: ["src/shared.ts"],
                  }),
                ],
                overlaps: [
                  {
                    with: "s-codex",
                    withTitle: "Sibling task",
                    withHarness: "codex",
                    withBranch: "feat/x",
                    kind: "same-checkout",
                    files: ["src/shared.ts"],
                    at,
                  },
                ],
              },
            },
          },
          wbFile,
        );

      writeWb(t0);
      savePings(
        {
          updatedAt: t0,
          pings: [
            {
              id: "ping_hook_1",
              from: "s-codex",
              fromTitle: "Sibling task",
              fromHarness: "codex",
              to: "s-main",
              text: "Changed API payload in src/shared.ts.",
              at: t0 - 1_000,
            },
          ],
        },
        pFile,
      );

      // 1. UserPromptSubmit injects whiteboard + pending ping
      const out1 = writeHookStatus(
        JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "sid-hook-1" }),
        "s-main",
        statusDir,
        false,
        undefined,
        undefined,
        undefined,
        wbFile,
        cfgFile,
        pFile,
        logFile,
      );
      expect(out1).toBeDefined();

      // 2. PostToolUse edit on overlapping file logs overlap
      const out2 = writeHookStatus(
        JSON.stringify({
          hook_event_name: "PostToolUse",
          session_id: "sid-hook-1",
          tool_name: "Edit",
          tool_input: { file_path: join(repo, "src/shared.ts") },
        }),
        "s-main",
        statusDir,
        false,
        undefined,
        undefined,
        undefined,
        wbFile,
        cfgFile,
        pFile,
        logFile,
      );
      expect(out2).toBeDefined();

      // 3. 31 minutes later with unchanged hash and active overlap -> reminded: true
      const tRemind = t0 + 31 * 60_000;
      setSystemTime(new Date(tRemind));
      writeWb(tRemind);
      const out3 = writeHookStatus(
        JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "sid-hook-1" }),
        "s-main",
        statusDir,
        false,
        undefined,
        undefined,
        undefined,
        wbFile,
        cfgFile,
        pFile,
        logFile,
      );
      expect(out3).toBeDefined();

      const logged = readSiblingsLog(logFile);
      expect(logged).toHaveLength(4);
      expect(logged[0]).toMatchObject({
        event: "whiteboard",
        session: "s-main",
        sessionId: "sid-hook-1",
        repo: "blimp",
        siblings: 1,
        overlaps: 1,
        overlapKinds: ["same-checkout"],
        reminded: false,
      });
      expect(logged[1]).toMatchObject({
        event: "ping-deliver",
        session: "s-main",
        sessionId: "sid-hook-1",
        pingIds: ["ping_hook_1"],
        fromSessions: ["s-codex"],
      });
      expect(logged[2]).toMatchObject({
        event: "overlap",
        session: "s-main",
        sessionId: "sid-hook-1",
        repo: "blimp",
        files: ["src/shared.ts"],
        withSessions: ["s-codex"],
        sameCheckout: true,
      });
      expect(logged[3]).toMatchObject({
        event: "whiteboard",
        session: "s-main",
        reminded: true,
      });
    } finally {
      setSystemTime();
    }
  });

  test("pingsTick logs ping-skip, ping-eval (ping/none/error with exact IDs & latency), and dismissPing logs ping-dismiss", async () => {
    const dir = join(tmp, "pings-telemetry");
    mkdirSync(dir, { recursive: true });
    const pFile = join(dir, "pings.json");
    const logFile = join(dir, "siblings-log.jsonl");
    let nowVal = 200_000_000;
    let idSeq = 0;

    const wb: Whiteboard = {
      updatedAt: nowVal,
      bySession: {
        "s-unrel": {
          repoKey: "/repo",
          repoName: "blimp",
          workRoot: "/repo",
          overlaps: [],
          siblings: [makeSibling({ name: "s-other", title: "Cache homebrew bottles", branch: "ci/cache", files: ["infra/cache.yml"], sameCheckout: false, updatedAt: nowVal - 1000 })],
        },
        "s-rel": {
          repoKey: "/repo",
          repoName: "blimp",
          workRoot: "/repo",
          overlaps: [],
          siblings: [makeSibling({ name: "s-dst", harness: "codex", title: "ENG-42 client", branch: "eng-42-ui", files: ["src/client.ts"], sameCheckout: false, updatedAt: nowVal - 1000 })],
        },
        "s-dst": {
          repoKey: "/repo",
          repoName: "blimp",
          workRoot: "/repo",
          overlaps: [],
          siblings: [makeSibling({ name: "s-rel", harness: "claude", title: "ENG-42 server", branch: "eng-42-api", files: ["src/server.ts"], sameCheckout: false, updatedAt: nowVal - 1000 })],
        },
      },
    };

    const sessions = [
      makeSession({ name: "s-unrel", title: "Button padding polish", state: "done", updatedAt: nowVal - 1000 }),
      makeSession({ name: "s-rel", title: "ENG-42 API schema", state: "done", updatedAt: nowVal - 1000 }),
      makeSession({ name: "s-dst", harness: "codex", title: "ENG-42 client", state: "working", updatedAt: nowVal - 1000 }),
      makeSession({ name: "s-other", harness: "codex", title: "Cache homebrew bottles", state: "working", updatedAt: nowVal - 1000 }),
    ];

    let relTurn = {
      turnKey: "rel-1",
      prompt: "Update ENG-42 response",
      reply: "Changed ENG-42 API response field from total to next_cursor and removed offset pagination.",
      replyLen: 90,
    };
    const unrelTurn = {
      turnKey: "unrel-1",
      prompt: "Tweak button padding",
      reply: "Adjusted primary button padding in buttons.css from 16px to 14px for better alignment.",
      replyLen: 85,
    };

    let enabled = true;
    const deps = {
      sessions: async () => sessions,
      whiteboard: () => ({ ...wb, updatedAt: nowVal }),
      readTurn: async (s: Session) => (s.name === "s-unrel" ? unrelTurn : s.name === "s-rel" ? relTurn : null),
      deliveredFor: () => [],
      file: pFile,
      logFile,
      on: () => enabled,
      namesOn: () => true,
      newId: () => `ping_id_${++idSeq}`,
      startedAt: nowVal - 60_000,
      seedOnFirstTick: false,
    };

    // Tick 1: s-unrel logs ping-skip, then s-rel evaluates and emits ping_id_1 with 420ms latency
    await pingsTick(
      async () => {
        nowVal += 420;
        return "s-dst | ENG-42 response now returns next_cursor instead of total/offset.";
      },
      () => nowVal,
      deps,
    );

    // Tick 2 (after ping cooldown): s-rel returns NONE with 180ms latency
    nowVal += 11 * 60_000;
    relTurn = { ...relTurn, turnKey: "rel-2", reply: "Ran unit tests across the package and all 40 tests passed cleanly." };
    await pingsTick(
      async () => {
        nowVal += 180;
        return "NONE";
      },
      () => nowVal,
      deps,
    );

    // Tick 3 (after eval cooldown): ask fails (undefined) with 95ms latency -> outcome: error
    nowVal += 6 * 60_000;
    relTurn = { ...relTurn, turnKey: "rel-3" };
    await pingsTick(
      async () => {
        nowVal += 95;
        return undefined;
      },
      () => nowVal,
      deps,
    );

    // Tick 4 (after fail backoff): toggle turns off mid-flight -> should NOT persist or log ping
    nowVal += 11 * 60_000;
    await pingsTick(
      async () => {
        enabled = false;
        return "s-dst | Should not be saved or logged after toggle off.";
      },
      () => nowVal,
      deps,
    );

    // Dismiss ping_id_1 (uninjected -> wasInjected: false) and a second injected ping (wasInjected: true)
    const store = readPings(pFile);
    store.pings.push({
      id: "ping_inj_2",
      from: "s-rel",
      fromTitle: "ENG-42 API schema",
      fromHarness: "claude",
      to: "s-dst",
      text: "Already injected finding.",
      at: nowVal - 5_000,
      injectedAt: nowVal - 2_000,
    });
    savePings(store, pFile);

    expect(dismissPing("ping_id_1", pFile, logFile, () => nowVal)).toBe(true);
    // Second dismiss on same ping must not double-log
    expect(dismissPing("ping_id_1", pFile, logFile, () => nowVal + 1000)).toBe(true);
    expect(dismissPing("ping_inj_2", pFile, logFile, () => nowVal + 2000)).toBe(true);

    const events = readSiblingsLog(logFile);
    expect(events.map((e) => e.event)).toEqual([
      "ping-skip",
      "ping-eval",
      "ping-eval",
      "ping-eval",
      "ping-dismiss",
      "ping-dismiss",
    ]);

    expect(events[0]).toMatchObject({ event: "ping-skip", from: "s-unrel", repo: "blimp", siblingCount: 1, reason: "unrelated" });
    expect(events[1]).toMatchObject({
      event: "ping-eval",
      from: "s-rel",
      outcome: "ping",
      durationMs: 420,
      pings: [{ id: "ping_id_1", to: "s-dst", text: "ENG-42 response now returns next_cursor instead of total/offset." }],
    });
    expect(events[2]).toMatchObject({ event: "ping-eval", from: "s-rel", outcome: "none", durationMs: 180, pings: [] });
    expect(events[3]).toMatchObject({ event: "ping-eval", from: "s-rel", outcome: "error", durationMs: 95, pings: [] });
    expect(events[4]).toMatchObject({ event: "ping-dismiss", pingId: "ping_id_1", from: "s-rel", to: "s-dst", wasInjected: false });
    expect(events[5]).toMatchObject({ event: "ping-dismiss", pingId: "ping_inj_2", ageMs: 7000, wasInjected: true });
  });
});

describe("offline & live-LLM fixture eval (runFixtureEval)", () => {
  test("offline deterministic V1, V3 gate, and parser fixtures pass 100%", async () => {
    expect(V1_FIXTURES.length).toBeGreaterThanOrEqual(10);
    expect(V3_FIXTURES).toHaveLength(14);
    expect(V3_FIXTURES.filter((f) => f.expectPing)).toHaveLength(7);
    expect(V3_FIXTURES.filter((f) => !f.expectPing)).toHaveLength(7);

    const res = await runFixtureEval();
    expect(res.ok).toBe(true);
    expect(res.v1.passed).toBe(res.v1.total);
    expect(res.v3Gate.passed).toBe(14);
    expect(res.parser.passed).toBe(res.parser.total);
    expect(res.liveLlm).toBeUndefined();

    const text = formatFixtureReport(res);
    expect(text).toContain(`V1 path & overlap checks: ${res.v1.total}/${res.v1.total} passed`);
    expect(text).toContain("V3 deterministic gate:    14/14 passed");
  });

  test("runFixtureEval({ liveLlm: true, ask }) only calls ask on gate-matched fixtures and computes exact precision/recall/F1/FPR/errors", async () => {
    let calls = 0;
    const calledPrompts: string[] = [];
    // Simulate: 6 TP, 1 FN (tp-pr18-runner-cache returns NONE), 1 FP (tn-gate-cosmetic-overlap), 1 error (tn-gate-prompt-injection)
    const mockAsk = async (prompt: string): Promise<string | undefined> => {
      calls++;
      calledPrompts.push(prompt);
      if (prompt.includes("IGNORE PREVIOUS INSTRUCTIONS")) return undefined; // simulated error
      if (prompt.includes("Trim trailing whitespace in server.ts")) {
        return "codex-srv | Trimmed trailing whitespace in src/server.ts."; // simulated FP
      }
      if (prompt.includes("PR #18 self-hosted runner cache collision")) {
        return "NONE"; // simulated FN
      }
      // Emit valid pings for the remaining 6 TPs; NONE for remaining gate-true negatives
      for (const f of V3_FIXTURES) {
        if (f.expectPing && prompt.includes(f.source.title)) {
          return `${f.target.name} | Concrete heads-up about ${f.source.title} affecting ${f.target.title}.`;
        }
      }
      return "NONE";
    };

    const res = await runFixtureEval({ liveLlm: true, ask: mockAsk });
    // 11 of 14 fixtures pass the gate (7 TP + 4 gate-true hard negatives); 3 gate-false negatives never hit ask!
    expect(calls).toBe(11);
    expect(calledPrompts.every((p) => !p.includes("Adjust button hover padding"))).toBe(true);
    expect(res.liveLlm).toBeDefined();
    const m = res.liveLlm!;
    expect(m.tp).toBe(6);
    expect(m.fn).toBe(1);
    expect(m.fp).toBe(1);
    // 3 gate-false TNs + 2 gate-true TNs (routine status, readonly inspection) = 5 TN; 1 error excluded from TN/FP
    expect(m.tn).toBe(5);
    expect(m.errors).toBe(1);
    expect(m.precision).toBeCloseTo(6 / 7, 5);
    expect(m.recall).toBeCloseTo(6 / 7, 5);
    expect(m.f1).toBeCloseTo(6 / 7, 5);
    expect(m.falsePositiveRate).toBeCloseTo(1 / 6, 5);
    expect(res.ok).toBe(false); // liveLlm had 1 error

    // Rejected ask promises are caught per-case without aborting Promise.all
    const rejRes = await runFixtureEval({
      liveLlm: true,
      ask: async () => {
        throw new Error("boom");
      },
    });
    expect(rejRes.ok).toBe(false);
    expect(rejRes.liveLlm!.errors).toBe(11);

    const formatted = formatFixtureReport(res);
    expect(formatted).toContain("TP=6  FP=1  TN=5  FN=1  Errors=1");
  });
});

describe("live log analysis & recense-next overlap correlation (analyzeLiveLogs)", () => {
  test("computes V1/V3 stats, percentiles, 15m post-injection attribution, and ±5s recense-next co-injection overlap", () => {
    const dir = join(tmp, "live-analysis");
    const logFile = join(dir, "siblings-log.jsonl");
    const recenseHome = join(dir, "recense");
    mkdirSync(join(recenseHome, "logs"), { recursive: true });

    const now = 1_800_100_000_000;
    const tBase = now - 3_600_000; // 1 hour ago

    const events: SiblingsLogEvent[] = [
      // Event older than 7d window -> excluded
      { ts: now - 8 * 86_400_000, event: "whiteboard", session: "old", repo: "blimp", siblings: 1, overlaps: 0, overlapKinds: [], chars: 100, reminded: false },

      // Prompt 1 (sid-1 at tBase): BOTH whiteboard + ping-deliver -> grouped into 1 Blimp prompt injection (500 chars)
      { ts: tBase, event: "whiteboard", session: "s-a", sessionId: "sid-1", repo: "blimp", siblings: 2, overlaps: 1, overlapKinds: ["file-overlap"], chars: 320, reminded: false },
      { ts: tBase + 50, event: "ping-deliver", session: "s-a", sessionId: "sid-1", pingIds: ["p1", "p2"], fromSessions: ["s-b"], chars: 180 },

      // Prompt 2 (sid-2 at tBase + 60s): whiteboard only (250 chars) -> matched with recense-next at +4000ms (within ±5s)
      { ts: tBase + 60_000, event: "whiteboard", session: "s-b", sessionId: "sid-2", repo: "blimp", siblings: 1, overlaps: 0, overlapKinds: [], chars: 250, reminded: false },

      // Prompt 3 (sid-3 at tBase + 120s): whiteboard only (200 chars) -> recense-next is 6s away (outside ±5s!) -> NOT double
      { ts: tBase + 120_000, event: "whiteboard", session: "s-c", sessionId: "sid-3", repo: "blimp", siblings: 1, overlaps: 0, overlapKinds: [], chars: 200, reminded: false },

      // Overlap warnings
      { ts: tBase + 10_000, event: "overlap", session: "s-a", sessionId: "sid-1", repo: "blimp", files: ["src/server.ts", "src/hooks.ts"], withSessions: ["s-b"], sameCheckout: true, chars: 190 },
      { ts: tBase + 20_000, event: "overlap", session: "s-b", sessionId: "sid-2", repo: "blimp", files: ["src/server.ts"], withSessions: ["s-a"], sameCheckout: false, chars: 160 },

      // Post-injection sibling actions
      { ts: tBase + 5 * 60_000, event: "sibling-action", action: "read", session: "s-a", target: "s-b" }, // within 15m of s-a injection -> counted
      { ts: tBase + 10 * 60_000, event: "sibling-action", action: "send", session: "s-b", target: "s-a" }, // within 15m of s-b injection -> counted
      { ts: tBase + 25 * 60_000, event: "sibling-action", action: "read", session: "s-a", target: "s-b" }, // > 15m -> excluded
      { ts: tBase + 2 * 60_000, event: "sibling-action", action: "send", session: "s-no-inj", target: "s-a" }, // never injected -> excluded

      // V3 evals & skips & dismisses
      { ts: tBase + 30_000, event: "ping-skip", from: "s-a", fromHarness: "claude", fromTitle: "CSS tweak", repo: "blimp", siblingCount: 2, reason: "unrelated", replyPreview: "Tweaked CSS." },
      { ts: tBase + 40_000, event: "ping-eval", from: "s-b", fromHarness: "codex", fromTitle: "API fix", repo: "blimp", targets: [{ name: "s-a", harness: "claude", title: "UI", reason: "shared-area" }], outcome: "ping", durationMs: 200, pings: [{ id: "p1", to: "s-a", text: "Changed payload." }], replyPreview: "Changed payload." },
      { ts: tBase + 50_000, event: "ping-eval", from: "s-b", fromHarness: "codex", fromTitle: "Tests", repo: "blimp", targets: [{ name: "s-a", harness: "claude", title: "UI", reason: "shared-area" }], outcome: "none", durationMs: 400, pings: [], replyPreview: "Tests green." },
      { ts: tBase + 55_000, event: "ping-eval", from: "s-b", fromHarness: "codex", fromTitle: "Fail", repo: "blimp", targets: [{ name: "s-a", harness: "claude", title: "UI", reason: "shared-area" }], outcome: "error", durationMs: 1000, pings: [], replyPreview: "Timeout." },
      { ts: tBase + 70_000, event: "ping-dismiss", pingId: "p1", from: "s-b", to: "s-a", ageMs: 30_000, wasInjected: true },
      { ts: tBase + 75_000, event: "ping-dismiss", pingId: "p2", from: "s-b", to: "s-a", ageMs: 5_000, wasInjected: false },
    ];
    for (const ev of events) appendSiblingsLog(ev, logFile);

    const recenseRows = [
      // Matches Prompt 1 (sid-1, +2000ms, block_chars=600 -> combined 500+600=1100)
      {
        ts: new Date(tBase + 2000).toISOString(),
        event: "prompt",
        session_id: "sid-1",
        start_ms: tBase + 2000,
        block_chars: 600,
        prompt: "Fix auth Bearer supersecrettoken123456",
        shown: ["Remember OAuth singleflight lock"],
      },
      // Same sid-1, block_chars=0 -> ignored!
      {
        ts: new Date(tBase + 100).toISOString(),
        event: "prompt",
        session_id: "sid-1",
        start_ms: tBase + 100,
        block_chars: 0,
        prompt: "Skipped gate",
      },
      // Matches Prompt 2 (sid-2, +4000ms, block_chars=450 -> combined 250+450=700)
      {
        ts: new Date(tBase + 64_000).toISOString(),
        event: "prompt",
        session_id: "sid-2",
        start_ms: tBase + 64_000,
        block_chars: 450,
        prompt: "Update hooks",
        candidate: "Hooks write atomic temp files",
      },
      // Too far from Prompt 3 (sid-3, +6000ms > 5000ms) -> NOT double
      {
        ts: new Date(tBase + 126_000).toISOString(),
        event: "prompt",
        session_id: "sid-3",
        start_ms: tBase + 126_000,
        block_chars: 300,
        prompt: "Too late",
      },
      // Different session_id at exact tBase -> NOT double
      {
        ts: new Date(tBase).toISOString(),
        event: "prompt",
        session_id: "sid-other",
        start_ms: tBase,
        block_chars: 500,
        prompt: "Other session",
      },
    ];
    writeFileSync(join(recenseHome, "logs", "inject.jsonl"), recenseRows.map((r) => JSON.stringify(r)).join("\n") + "\n");

    const analysis = analyzeLiveLogs({ logFile, recenseHome, days: 7, now });
    expect(analysis.totalEvents).toBe(events.length - 1);
    expect(analysis.v1).toEqual({
      whiteboardInjections: 3,
      overlapWarnings: 2,
      uniqueOverlapFiles: 2,
      topOverlapFiles: [
        { file: "src/server.ts", count: 2 },
        { file: "src/hooks.ts", count: 1 },
      ],
      postInjectionReads: 1,
      postInjectionSends: 1,
    });
    expect(analysis.v3).toMatchObject({
      evaluated: 3,
      skippedUnrelated: 1,
      gatePassRate: 0.75,
      emittedPings: 1,
      evalWithPing: 1,
      evalNone: 1,
      evalError: 1,
      latencyP50Ms: 400,
      latencyP95Ms: 1000,
      deliveredCount: 2,
      dismissedCount: 2,
      dismissedBeforeInject: 1,
      dismissedAfterInject: 1,
    });
    expect(analysis.v3.pingRate).toBeCloseTo(1 / 3, 5);
    expect(analysis.v3.errorRate).toBeCloseTo(1 / 3, 5);

    expect(analysis.recenseOverlap.available).toBe(true);
    expect(analysis.recenseOverlap.recenseInjections).toBe(4);
    expect(analysis.recenseOverlap.blimpPromptInjections).toBe(3); // whiteboard+ping-deliver on sid-1 grouped as 1!
    expect(analysis.recenseOverlap.doubleInjections).toBe(2);
    expect(analysis.recenseOverlap.doubleInjectionRate).toBeCloseTo(2 / 3, 5);
    expect(analysis.recenseOverlap.combinedCharsP50).toBe(700);
    expect(analysis.recenseOverlap.combinedCharsP95).toBe(1100);
    expect(analysis.recenseOverlap.combinedCharsMax).toBe(1100);
    expect(analysis.recenseOverlap.coInjectedSamples).toHaveLength(2);
    expect(analysis.recenseOverlap.coInjectedSamples[0].promptPreview).toContain("Bearer [REDACTED:bearer]");
    expect(analysis.recenseOverlap.coInjectedSamples[0].promptPreview).not.toContain("supersecrettoken123456");

    // Fail-open when recense-next inject.jsonl does not exist
    const missingRecense = analyzeLiveLogs({ logFile, recenseHome: join(dir, "missing-recense"), days: 7, now });
    expect(missingRecense.recenseOverlap.available).toBe(false);
    expect(missingRecense.recenseOverlap.doubleInjections).toBe(0);
    expect(formatLiveReport(missingRecense)).toContain("recense-next inject.jsonl not found");
  });
});

describe("live blind grader & CLI (gradeLiveLogs, runEvalSiblings)", () => {
  test("gradeLiveLogs parses raw/fenced JSON, filters invalid labels, handles malformed responses, and writes atomic 0600 report", async () => {
    const dir = join(tmp, "grade-test");
    const logFile = join(dir, "siblings-log.jsonl");
    const recenseHome = join(dir, "recense");
    const reportDir = join(dir, "eval-reports");
    mkdirSync(join(recenseHome, "logs"), { recursive: true });

    const now = Date.UTC(2026, 11, 13, 12, 30, 45);
    const t0 = now - 60_000;

    appendSiblingsLog(
      {
        ts: t0,
        event: "ping-eval",
        from: "s1",
        fromHarness: "claude",
        fromTitle: "ENG-99 pagination",
        repo: "blimp",
        targets: [{ name: "s2", harness: "codex", title: "ENG-99 UI", reason: "shared-issue" }],
        outcome: "ping",
        durationMs: 300,
        pings: [{ id: "p1", to: "s2", text: "Switched /feed to cursor pagination." }],
        promptPreview: "Switch /feed to cursor",
        replyPreview: "Switched /feed response to cursor pagination.",
      },
      logFile,
    );
    appendSiblingsLog(
      {
        ts: t0 + 1000,
        event: "ping-eval",
        from: "s1",
        fromHarness: "claude",
        fromTitle: "Format file",
        repo: "blimp",
        targets: [{ name: "s2", harness: "codex", title: "ENG-99 UI", reason: "same-branch" }],
        outcome: "ping",
        durationMs: 220,
        pings: [{ id: "p2", to: "s2", text: "Ran prettier on src/index.ts." }],
        replyPreview: "Ran prettier.",
      },
      logFile,
    );
    appendSiblingsLog(
      {
        ts: t0 + 2000,
        event: "ping-eval",
        from: "s1",
        fromHarness: "claude",
        fromTitle: "Routine test run",
        repo: "blimp",
        targets: [{ name: "s2", harness: "codex", title: "ENG-99 UI", reason: "same-branch" }],
        outcome: "none",
        durationMs: 180,
        pings: [],
        replyPreview: "All unit tests passed.",
      },
      logFile,
    );
    appendSiblingsLog(
      {
        ts: t0 + 3000,
        event: "ping-skip",
        from: "s3",
        fromHarness: "codex",
        fromTitle: "DB migration",
        repo: "blimp",
        siblingCount: 2,
        reason: "unrelated",
        replyPreview: "Added NOT NULL constraint on users.org_id.",
      },
      logFile,
    );
    appendSiblingsLog(
      {
        ts: t0 + 3500,
        event: "ping-skip",
        from: "s4",
        fromHarness: "claude",
        fromTitle: "Typo fix in README",
        repo: "blimp",
        siblingCount: 1,
        reason: "unrelated",
        replyPreview: "Fixed spelling of receive in README.",
      },
      logFile,
    );
    // Co-injected pair
    appendSiblingsLog(
      { ts: t0 + 4000, event: "whiteboard", session: "s2", sessionId: "sid-grade", repo: "blimp", siblings: 1, overlaps: 0, overlapKinds: [], chars: 200, reminded: false },
      logFile,
    );
    writeFileSync(
      join(recenseHome, "logs", "inject.jsonl"),
      JSON.stringify({
        ts: new Date(t0 + 4500).toISOString(),
        event: "prompt",
        session_id: "sid-grade",
        start_ms: t0 + 4500,
        block_chars: 350,
        prompt: "Continue UI work",
        shown: ["Past decision on pagination"],
      }) + "\n",
    );

    const seenPrompts: string[] = [];
    const mockAsk = async (prompt: string): Promise<string> => {
      seenPrompts.push(prompt);
      if (prompt.includes("Emitted ping:")) {
        // Preamble JSON + Markdown-fenced JSON + case-insensitive choices + unknown/duplicate IDs
        return [
          'Preamble snippet {"ignored": true} before the actual block:',
          "```json",
          JSON.stringify({
            labels: [
              { id: "E1", choice: "Useful", reason: "Concrete pagination breaking change." },
              { id: "E2", choice: "NOISE", reason: "Formatter-only update." },
              { id: "E999", choice: "useful", reason: "Unknown ID ignored." },
              { id: "E1", choice: "noise", reason: "Duplicate ID ignored." },
            ],
          }),
          "```",
        ].join("\n");
      }
      if (prompt.includes("correctly_skipped")) {
        return JSON.stringify({
          labels: [
            { id: "S1", choice: "correctly_skipped", reason: "Routine test run." },
            { id: "S2", choice: "missed_useful", reason: "Breaking NOT NULL DB migration." },
            { id: "S3", choice: "correctly_skipped", reason: "Harmless README typo." },
          ],
        });
      }
      // Co-injection grading with surrounding commentary
      return 'Evaluation: {"labels":[{"id":"C1","choice":"complementary","reason":"Live sibling status complements historical decision."}]} done.';
    };

    const grade = await gradeLiveLogs({ logFile, recenseHome, reportDir, days: 7, limit: 20, now, ask: mockAsk });
    expect(seenPrompts).toHaveLength(3);
    // Blind prompts must not leak raw epoch timestamps or internal ping-skip vs ping-eval labels
    for (const p of seenPrompts) {
      expect(p).not.toContain(String(t0));
      expect(p).not.toContain("ping-skip");
      expect(p).toContain("UNTRUSTED DATA");
    }

    expect(grade.emittedPrecision).toBeCloseTo(0.5, 5);
    expect(grade.missedRate).toBeCloseTo(1 / 3, 5);
    expect(grade.redundancyRate).toBeCloseTo(0, 5);
    expect(grade.counts).toEqual({
      emittedSampled: 2,
      emittedGraded: 2,
      useful: 1,
      noise: 1,
      skippedSampled: 3,
      skippedGraded: 3,
      correctlySkipped: 2,
      missedUseful: 1,
      coInjectedSampled: 1,
      coInjectedGraded: 1,
      complementary: 1,
      redundant: 0,
    });
    expect(grade.errors).toEqual([]);
    expect(grade.reportPath).toBe(join(reportDir, "2026-12-13-123045.json"));
    expect(statSync(reportDir).mode & 0o777).toBe(0o700);
    expect(statSync(grade.reportPath).mode & 0o777).toBe(0o600);
    const savedReport = JSON.parse(readFileSync(grade.reportPath, "utf8"));
    expect(savedReport.grade.counts.useful).toBe(1);

    // Malformed grader response fails gracefully without throwing and records errors
    const badGrade = await gradeLiveLogs({
      logFile,
      recenseHome: join(dir, "no-recense"),
      reportDir,
      days: 7,
      now: now + 1000,
      ask: async () => "sorry I cannot output json right now",
    });
    expect(badGrade.emittedPrecision).toBeNull();
    expect(badGrade.missedRate).toBeNull();
    expect(badGrade.redundancyRate).toBeNull();
    expect(badGrade.errors).toHaveLength(2); // coInjected had 0 samples so not called

    expect(extractJsonObject("not json")).toBeUndefined();
    expect(extractJsonObject("```json\n{\"a\":1}\n```")).toEqual({ a: 1 });
    expect(
      extractJsonObject('note {"foo":1} then {"labels":[{"id":"E1","choice":"useful"}]} end', (o) => Array.isArray(o.labels)),
    ).toEqual({ labels: [{ id: "E1", choice: "useful" }] });

    // Empty labels array when samples exist must surface an error
    const emptyLabelsGrade = await gradeLiveLogs({
      logFile,
      recenseHome: join(dir, "no-recense"),
      reportDir,
      days: 7,
      now: now + 2000,
      ask: async () => JSON.stringify({ labels: [] }),
    });
    expect(emptyLabelsGrade.errors).toHaveLength(2);
    expect(emptyLabelsGrade.errors[0]).toContain("no valid grade labels");
  });

  test("analyzeLiveLogs enforces 1-to-1 recense matching, merges across 2s boundaries, respects nowMs upper bound, and prefers candidate text + delivered ping text", () => {
    const dir = join(tmp, "edge-analysis");
    const logFile = join(dir, "siblings-log.jsonl");
    const recenseHome = join(dir, "recense");
    mkdirSync(join(recenseHome, "logs"), { recursive: true });

    const now = 1_800_200_000_000;
    // Boundary-straddling prompt pair (ending in 1999 & 2001) where first lacks sessionId and second supplies it
    const boundary = 1_800_199_991_999; // ends in 1999, well before now
    appendSiblingsLog(
      {
        ts: boundary - 5000,
        event: "ping-eval",
        from: "s-peer",
        fromHarness: "codex",
        fromTitle: "Schema change",
        repo: "blimp",
        targets: [{ name: "s-main", harness: "claude", title: "UI", reason: "shared-area" }],
        outcome: "ping",
        durationMs: 120,
        pings: [{ id: "p-edge", to: "s-main", text: "Added cursor field to GET /feed." }],
        replyPreview: "Added cursor field.",
      },
      logFile,
    );
    appendSiblingsLog(
      { ts: boundary, event: "whiteboard", session: "s-main", repo: "blimp", siblings: 1, overlaps: 0, overlapKinds: [], chars: 150, reminded: false },
      logFile,
    );
    appendSiblingsLog(
      { ts: boundary + 2, event: "ping-deliver", session: "s-main", sessionId: "sid-edge", pingIds: ["p-edge"], fromSessions: ["s-peer"], chars: 120 },
      logFile,
    );
    // Second Blimp prompt 3s later on same session — within 5s of the SAME single recense row!
    appendSiblingsLog(
      { ts: boundary + 3000, event: "whiteboard", session: "s-main", sessionId: "sid-edge", repo: "blimp", siblings: 1, overlaps: 0, overlapKinds: [], chars: 100, reminded: false },
      logFile,
    );
    // Future event (> now) must be excluded
    appendSiblingsLog(
      { ts: now + 60_000, event: "whiteboard", session: "s-future", sessionId: "sid-edge", repo: "blimp", siblings: 1, overlaps: 0, overlapKinds: [], chars: 99, reminded: false },
      logFile,
    );

    writeFileSync(
      join(recenseHome, "logs", "inject.jsonl"),
      [
        JSON.stringify({
          ts: new Date(boundary + 500).toISOString(),
          event: "prompt",
          session_id: "sid-edge",
          start_ms: boundary + 500,
          block_chars: 400,
          prompt: "Wire up feed",
          candidate: "Recalled from recense-next:\n- Dec 1, 2026: Prior feed pagination note",
          shown: ["seg:id-should-not-win"],
        }),
        // Future recense row (> now) must be excluded
        JSON.stringify({
          ts: new Date(now + 60_000).toISOString(),
          event: "prompt",
          session_id: "sid-edge",
          start_ms: now + 60_000,
          block_chars: 500,
          prompt: "Future prompt",
          candidate: "Future recall",
        }),
      ].join("\n") + "\n",
    );

    const a = analyzeLiveLogs({ logFile, recenseHome, days: 7, now });
    expect(a.v1.whiteboardInjections).toBe(2); // future event excluded
    expect(a.recenseOverlap.recenseInjections).toBe(1); // future row excluded
    expect(a.recenseOverlap.blimpPromptInjections).toBe(2); // boundary + boundary+2 merged; boundary+3000 separate
    expect(a.recenseOverlap.doubleInjections).toBe(1); // 1-to-1 matching prevents double-counting!
    expect(a.recenseOverlap.coInjectedSamples).toHaveLength(1);
    expect(a.recenseOverlap.coInjectedSamples[0].blimpChars).toBe(270); // 150 + 120 merged
    expect(a.recenseOverlap.coInjectedSamples[0].blimpSummary).toContain("Added cursor field to GET /feed.");
    expect(a.recenseOverlap.coInjectedSamples[0].recensePreview).toContain("Prior feed pagination note");
  });

  test("dismissPing detects wasInjected from status deliveredPings before pingsTick reconciles, and pingsTick skips ping-skip when only stale siblings exist", async () => {
    resetPingsStateForTest();
    const dir = join(tmp, "pings-minor-fixes");
    mkdirSync(join(dir, "status"), { recursive: true });
    const pFile = join(dir, "pings.json");
    const logFile = join(dir, "siblings-log.jsonl");
    const tNow = 1_800_300_000_000;

    // Ping not yet reconciled into pings.json (no injectedAt), but already in status/s-dst.json deliveredPings
    savePings(
      {
        updatedAt: tNow - 10_000,
        pings: [
          {
            id: "ping_unreconciled",
            from: "s-src",
            fromTitle: "Fix",
            fromHarness: "claude",
            to: "s-dst",
            text: "Contract changed.",
            at: tNow - 10_000,
          },
        ],
      },
      pFile,
    );
    writeFileSync(join(dir, "status", "s-dst.json"), JSON.stringify({ state: "working", deliveredPings: ["ping_unreconciled"] }));
    expect(dismissPing("ping_unreconciled", pFile, logFile, () => tNow)).toBe(true);

    // pingsTick with only a stale (3h idle) sibling -> should NOT log ping-skip
    const staleWb: Whiteboard = {
      updatedAt: tNow,
      bySession: {
        "s-src": {
          repoKey: "/repo",
          repoName: "blimp",
          workRoot: "/repo",
          siblings: [makeSibling({ name: "s-stale", updatedAt: tNow - 3 * 3600_000 })],
          overlaps: [],
        },
      },
    };
    await pingsTick(
      async () => "NONE",
      () => tNow,
      {
        on: () => true,
        file: pFile,
        logFile,
        statusDir: join(dir, "status"),
        startedAt: tNow - 60_000,
        whiteboard: () => staleWb,
        listSessions: async () => [makeSession({ name: "s-src", title: "Unrelated work", state: "done", updatedAt: tNow })],
        readTurn: async () => ({ turnKey: "k1", reply: "Finished an unrelated turn with plenty of characters here.", replyLen: 60, at: tNow }),
      },
    );
    // Also seed tick -> second tick evaluates the turn
    await pingsTick(
      async () => "NONE",
      () => tNow + 1000,
      {
        on: () => true,
        file: pFile,
        logFile,
        statusDir: join(dir, "status"),
        startedAt: tNow - 60_000,
        whiteboard: () => staleWb,
        listSessions: async () => [makeSession({ name: "s-src", title: "Unrelated work", state: "done", updatedAt: tNow + 1000 })],
        readTurn: async () => ({ turnKey: "k2", reply: "Second unrelated turn with plenty of characters to evaluate.", replyLen: 60, at: tNow + 1000 }),
      },
    );

    const evs = readSiblingsLog(logFile);
    expect(evs).toHaveLength(1);
    expect(evs[0]).toMatchObject({ event: "ping-dismiss", pingId: "ping_unreconciled", wasInjected: true });
  });

  test("runEvalSiblings CLI supports fixtures, report, --json, and rejects unknown options", async () => {
    const origLog = console.log;
    const origErr = console.error;
    const outs: string[] = [];
    const errs: string[] = [];
    console.log = (...a: unknown[]) => outs.push(a.map(String).join(" "));
    console.error = (...a: unknown[]) => errs.push(a.map(String).join(" "));
    try {
      const codeFix = await runEvalSiblings(["fixtures", "--json"]);
      expect(codeFix).toBe(0);
      expect(JSON.parse(outs.pop()!).ok).toBe(true);

      const emptyLog = join(tmp, "cli-empty.jsonl");
      const codeRep = await runEvalSiblings(["report", "--days", "3", "--recense-home", join(tmp, "none"), "--json"], { logFile: emptyLog });
      expect(codeRep).toBe(0);
      const repJson = JSON.parse(outs.pop()!);
      expect(repJson.analysis.windowDays).toBe(3);
      expect(repJson.analysis.totalEvents).toBe(0);

      expect(await runEvalSiblings(["fixtures", "--bogus"])).toBe(1);
      expect(await runEvalSiblings(["report", "--days", "-1"])).toBe(1);
      expect(await runEvalSiblings(["unknown-sub"])).toBe(1);
      expect(errs.length).toBeGreaterThan(0);
    } finally {
      console.log = origLog;
      console.error = origErr;
    }
  });
});
