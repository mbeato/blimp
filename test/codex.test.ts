import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  codexAuthFile,
  codexAutoApproves,
  codexConfigApprovals,
  codexConversations,
  codexDir,
  codexFindSessionForCwd,
  codexModelLabel,
  codexModels,
  codexSummary,
  codexTranscriptPath,
} from "../src/codex";

const root = realpathSync(mkdtempSync(join(tmpdir(), "blimp-codex-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

type ThreadRow = {
  id: string;
  rollout_path?: string | null;
  cwd?: string | null;
  title?: string | null;
  model?: string | null;
  reasoning_effort?: string | null;
  tokens_used?: number | null;
  created_at_ms?: number | null;
  updated_at_ms?: number | null;
  created_at?: number | null;
  updated_at?: number | null;
  archived?: number | null;
};

function makeStateDb(dir: string, rows: ThreadRow[]) {
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, "state_5.sqlite"));
  db.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY,
      rollout_path TEXT,
      cwd TEXT,
      title TEXT,
      model TEXT,
      reasoning_effort TEXT,
      tokens_used INTEGER,
      created_at_ms INTEGER,
      updated_at_ms INTEGER,
      created_at INTEGER,
      updated_at INTEGER,
      archived INTEGER DEFAULT 0
    );
  `);
  const stmt = db.prepare(`
    INSERT INTO threads (
      id, rollout_path, cwd, title, model, reasoning_effort, tokens_used,
      created_at_ms, updated_at_ms, created_at, updated_at, archived
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const r of rows) {
    stmt.run(
      r.id,
      r.rollout_path ?? null,
      r.cwd ?? null,
      r.title ?? null,
      r.model ?? null,
      r.reasoning_effort ?? null,
      r.tokens_used ?? null,
      r.created_at_ms ?? null,
      r.updated_at_ms ?? null,
      r.created_at ?? null,
      r.updated_at ?? null,
      r.archived ?? 0,
    );
  }
  db.close();
}

describe("codexDir and codexAuthFile", () => {
  test("respects CODEX_HOME for default home, and uses explicit fake home directly", () => {
    const prev = process.env.CODEX_HOME;
    try {
      delete process.env.CODEX_HOME;
      expect(codexDir()).toBe(join(homedir(), ".codex"));
      expect(codexAuthFile()).toBe(join(homedir(), ".codex", "auth.json"));

      process.env.CODEX_HOME = "/tmp/custom-codex-home";
      expect(codexDir()).toBe("/tmp/custom-codex-home");
      expect(codexAuthFile()).toBe("/tmp/custom-codex-home/auth.json");

      // Passing an explicit fake home ignores CODEX_HOME so isolated tests stay isolated.
      const fake = join(root, "fake-home");
      expect(codexDir(fake)).toBe(join(fake, ".codex"));
      expect(codexAuthFile(fake)).toBe(join(fake, ".codex", "auth.json"));
    } finally {
      if (prev === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prev;
    }
  });
});

describe("codexModelLabel", () => {
  test("formats known GPT slugs cleanly and cuts long unknown names to 24 chars", () => {
    expect(codexModelLabel("gpt-6.3-astra")).toBe("GPT-6.3-Astra");
    expect(codexModelLabel("gpt-6.2-astra")).toBe("GPT-6.2-Astra");
    expect(codexModelLabel("gpt-6.2-sol")).toBe("GPT-6.2-Sol");
    expect(codexModelLabel("gpt-6.1-terra")).toBe("GPT-6.1 Terra");
    expect(codexModelLabel("gpt-6-astra")).toBe("GPT-6-Astra");
    expect(codexModelLabel("gpt-6-luna")).toBe("GPT-6-Luna");
    expect(codexModelLabel("gpt-7.1-nova")).toBe("GPT-7.1-Nova");
    expect(codexModelLabel("o3")).toBe("o3");
    expect(codexModelLabel("some-unknown-codex-model-identifier")).toBe("some-unknown-codex-model");
    expect(codexModelLabel(undefined)).toBeUndefined();
    expect(codexModelLabel("   ")).toBeUndefined();
  });
});

describe("codexModels", () => {
  test("reads visible models and supported efforts from models_cache.json", () => {
    const dir = join(root, "cache-valid");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "models_cache.json"),
      JSON.stringify({
        models: [
          {
            slug: "gpt-6.3-astra",
            display_name: "GPT-6.3-Astra",
            visibility: "list",
            supported_reasoning_levels: [
              { effort: "minimal" },
              { effort: "low" },
              { effort: "medium" },
              { effort: "high" },
              { effort: "xhigh" },
              { effort: "max" },
              { effort: "ultra" },
              { effort: "persistent" },
            ],
          },
          {
            slug: "gpt-6.2-astra",
            display_name: "GPT-6.2-Astra",
            visibility: "list",
            supported_reasoning_levels: [
              { effort: "minimal" },
              { effort: "low" },
              { effort: "medium" },
              { effort: "high" },
              { effort: "xhigh" },
              { effort: "max" },
              { effort: "ultra" },
            ],
          },
          {
            slug: "gpt-hidden",
            display_name: "Hidden Model",
            visibility: "hide",
            supported_reasoning_levels: ["low", "high"],
          },
          {
            slug: "gpt-6.1-terra",
            supported_reasoning_levels: ["low", "medium", "high"],
          },
          {
            slug: "gpt-no-efforts",
            display_name: "No Efforts Listed",
            supported_reasoning_levels: [],
          },
          { slug: "" },
        ],
      }),
    );

    expect(codexModels(dir)).toEqual([
      {
        slug: "gpt-6.3-astra",
        label: "GPT-6.3-Astra",
        efforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
      },
      {
        slug: "gpt-6.2-astra",
        label: "GPT-6.2-Astra",
        efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
      },
      {
        slug: "gpt-6.1-terra",
        label: "GPT-6.1 Terra",
        efforts: ["low", "medium", "high"],
      },
      {
        slug: "gpt-no-efforts",
        label: "No Efforts Listed",
        efforts: ["low", "medium", "high", "xhigh", "max"],
      },
    ]);
  });

  test("supports top-level array cache and falls back when missing, invalid, or empty", () => {
    const arrDir = join(root, "cache-array");
    mkdirSync(arrDir, { recursive: true });
    writeFileSync(
      join(arrDir, "models_cache.json"),
      JSON.stringify([{ slug: "gpt-6-luna", display_name: "GPT-6-Luna", supported_reasoning_levels: [{ effort: "low" }, { effort: "max" }] }]),
    );
    expect(codexModels(arrDir)).toEqual([{ slug: "gpt-6-luna", label: "GPT-6-Luna", efforts: ["low", "max"] }]);

    const fallbackExpected = [
      { slug: "gpt-6.3-astra", label: "GPT-6.3-Astra", efforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"] },
      { slug: "gpt-6.2-astra", label: "GPT-6.2-Astra", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
      { slug: "gpt-6.2-sol", label: "GPT-6.2-Sol", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
      { slug: "gpt-6.1-terra", label: "GPT-6.1 Terra", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
      { slug: "gpt-6-astra", label: "GPT-6-Astra", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
      { slug: "gpt-6-luna", label: "GPT-6-Luna", efforts: ["low", "medium", "high", "xhigh", "max"] },
    ];

    expect(codexModels(join(root, "missing-cache"))).toEqual(fallbackExpected);

    const badDir = join(root, "cache-bad");
    mkdirSync(badDir, { recursive: true });
    writeFileSync(join(badDir, "models_cache.json"), "{not json");
    expect(codexModels(badDir)).toEqual(fallbackExpected);

    const emptyDir = join(root, "cache-empty");
    mkdirSync(emptyDir, { recursive: true });
    writeFileSync(join(emptyDir, "models_cache.json"), JSON.stringify({ models: [{ slug: "hidden", visibility: "hide" }] }));
    expect(codexModels(emptyDir)).toEqual(fallbackExpected);
  });
});

describe("SQLite thread queries and transcript path", () => {
  test("codexSummary reads thread metadata, normalizes updatedAt, and handles missing/unsafe/corrupt DBs", () => {
    const dir = join(root, "sqlite-summary");
    makeStateDb(dir, [
      {
        id: "t-ms",
        rollout_path: "/tmp/rollout-t-ms.jsonl",
        cwd: "/home/u/proj",
        title: "Fix tests",
        model: "gpt-6.2-astra",
        reasoning_effort: "ULTRA",
        tokens_used: 12345,
        updated_at_ms: 1796000000123,
        updated_at: 1796000000,
      },
      {
        id: "t-sec",
        cwd: "/home/u/proj2",
        title: "Legacy timestamp",
        model: "gpt-6-luna",
        reasoning_effort: "medium",
        updated_at: 1796000005,
      },
    ]);

    expect(codexSummary("t-ms", dir)).toEqual({
      id: "t-ms",
      rolloutPath: "/tmp/rollout-t-ms.jsonl",
      cwd: "/home/u/proj",
      title: "Fix tests",
      model: "gpt-6.2-astra",
      effort: "ultra",
      tokensUsed: 12345,
      updatedAt: 1796000000123,
    });
    expect(codexSummary("t-sec", dir)).toEqual({
      id: "t-sec",
      cwd: "/home/u/proj2",
      title: "Legacy timestamp",
      model: "gpt-6-luna",
      effort: "medium",
      updatedAt: 1796000005000,
    });
    expect(codexSummary("missing", dir)).toBeUndefined();
    expect(codexSummary("../escape", dir)).toBeUndefined();
    expect(codexSummary("t-ms", join(root, "no-such-dir"))).toBeUndefined();

    const corrupt = join(root, "sqlite-corrupt");
    mkdirSync(corrupt, { recursive: true });
    writeFileSync(join(corrupt, "state_5.sqlite"), "not sqlite");
    expect(codexSummary("t-ms", corrupt)).toBeUndefined();
  });

  test("automatic Guardian reviews do not displace real conversations or match a new session", () => {
    const dir = join(root, "guardian");
    makeStateDb(dir, [
      { id: "human", cwd: root, title: "Guardian review", created_at_ms: 10000, updated_at_ms: 10000 },
      { id: "review", cwd: root, title: "Guardian review", created_at_ms: 11000, updated_at_ms: 11000 },
    ]);
    const db = new Database(join(dir, "state_5.sqlite"));
    db.exec("ALTER TABLE threads ADD COLUMN thread_source TEXT");
    db.exec("UPDATE threads SET thread_source = 'guardian_review' WHERE id = 'review'");
    db.close();

    expect(codexConversations(root, dir, 1).map((c) => c.id)).toEqual(["human"]);
    expect(codexFindSessionForCwd(root, 10000, dir)?.id).toBe("human");
    expect(codexSummary("review", dir)?.id).toBe("review");
  });

  test("spawned subagents, attached children, and headless codex exec runs stay out of channel history and session matching", () => {
    const dir = join(root, "codex-helpers");
    makeStateDb(dir, [
      { id: "real-cli", cwd: root, title: "Real interactive chat", created_at_ms: 10000, updated_at_ms: 10000 },
      { id: "real-vscode", cwd: root, title: "VSCode chat", created_at_ms: 10500, updated_at_ms: 10500 },
      { id: "subagent-spawn", cwd: root, title: "", created_at_ms: 11000, updated_at_ms: 11000 },
      { id: "subagent-source-only", cwd: root, title: "", created_at_ms: 11500, updated_at_ms: 11500 },
      { id: "exec-run", cwd: root, title: "Reply with only: ok", created_at_ms: 12000, updated_at_ms: 12000 },
      { id: "attached-child", cwd: root, title: "Child thread", created_at_ms: 12500, updated_at_ms: 12500 },
      { id: "agent-path-only", cwd: root, title: "", created_at_ms: 13000, updated_at_ms: 13000 },
    ]);
    const db = new Database(join(dir, "state_5.sqlite"));
    db.exec("ALTER TABLE threads ADD COLUMN source TEXT");
    db.exec("ALTER TABLE threads ADD COLUMN thread_source TEXT");
    db.exec("ALTER TABLE threads ADD COLUMN attached_thread_parent_id TEXT");
    db.exec("ALTER TABLE threads ADD COLUMN agent_path TEXT");
    db.exec("UPDATE threads SET source = 'cli', thread_source = 'user' WHERE id = 'real-cli'");
    db.exec("UPDATE threads SET source = 'vscode', thread_source = NULL WHERE id = 'real-vscode'");
    db.exec(
      `UPDATE threads SET source = '{"subagent":{"thread_spawn":{"parent_thread_id":"real-cli","depth":1}}}', thread_source = 'subagent', agent_path = '/root/reviewer' WHERE id = 'subagent-spawn'`,
    );
    db.exec(`UPDATE threads SET source = '{"subagent":{"other":"helper"}}', thread_source = NULL WHERE id = 'subagent-source-only'`);
    db.exec("UPDATE threads SET source = 'exec', thread_source = 'user' WHERE id = 'exec-run'");
    db.exec("UPDATE threads SET source = 'cli', thread_source = 'user', attached_thread_parent_id = 'real-cli' WHERE id = 'attached-child'");
    db.exec("UPDATE threads SET source = 'cli', thread_source = 'user', agent_path = '/root/worker' WHERE id = 'agent-path-only'");
    db.close();

    expect(codexConversations(root, dir, 10).map((c) => c.id)).toEqual(["real-vscode", "real-cli"]);
    expect(codexFindSessionForCwd(root, 10000, dir)?.id).toBe("real-vscode");
    // Direct lookup by ID still works (e.g. scheduled job "View thread" links).
    expect(codexSummary("exec-run", dir)?.id).toBe("exec-run");
    expect(codexSummary("subagent-spawn", dir)?.id).toBe("subagent-spawn");
  });

  test("codexFindSessionForCwd matches non-archived threads by resolved cwd and creation window", () => {
    const dir = join(root, "sqlite-find");
    const realProj = join(root, "proj-real");
    const linkProj = join(root, "proj-link");
    mkdirSync(realProj, { recursive: true });
    symlinkSync(realProj, linkProj);

    const createdMs = 1_796_000_100_000;
    makeStateDb(dir, [
      { id: "too-old", cwd: realProj, title: "Old", created_at_ms: createdMs - 10_000, updated_at_ms: createdMs + 90_000 },
      { id: "archived", cwd: realProj, title: "Archived", created_at_ms: createdMs, updated_at_ms: createdMs + 80_000, archived: 1 },
      { id: "other-cwd", cwd: join(root, "other"), title: "Other", created_at_ms: createdMs, updated_at_ms: createdMs + 70_000 },
      { id: "older-match", cwd: realProj, title: "Older match", created_at_ms: createdMs - 2000, updated_at_ms: createdMs + 10_000 },
      { id: "newest-match", cwd: linkProj, title: "Newest match", model: "gpt-6.2-astra", created_at: Math.floor(createdMs / 1000), updated_at_ms: createdMs + 20_000 },
    ]);

    expect(codexFindSessionForCwd(realProj, createdMs, dir)).toMatchObject({
      id: "newest-match",
      title: "Newest match",
      model: "gpt-6.2-astra",
    });
    expect(codexFindSessionForCwd(linkProj, createdMs, dir)?.id).toBe("newest-match");
    expect(codexFindSessionForCwd(realProj, createdMs + 10_000, dir)).toBeUndefined();
  });

  test("codexTranscriptPath uses rollout_path when present and falls back to scanning sessions dir", () => {
    const dir = join(root, "transcripts");
    const fromDb = join(dir, "sessions", "2026", "12", "11", "rollout-2026-12-11T10-00-00-id-db.jsonl");
    const fromWalk = join(dir, "sessions", "2026", "12", "11", "rollout-2026-12-11T10-05-00-id-walk.jsonl");
    mkdirSync(join(dir, "sessions", "2026", "12", "11"), { recursive: true });
    writeFileSync(fromDb, "{}\n");
    writeFileSync(fromWalk, "{}\n");

    makeStateDb(dir, [
      { id: "id-db", rollout_path: fromDb },
      { id: "id-stale", rollout_path: join(dir, "missing.jsonl") },
    ]);

    expect(codexTranscriptPath("id-db", dir)).toBe(fromDb);
    expect(codexTranscriptPath("id-walk", dir)).toBe(fromWalk);
    expect(codexTranscriptPath("id-stale", dir)).toBeUndefined();
    expect(codexTranscriptPath("../bad", dir)).toBeUndefined();
  });

  test("codexSummary reads contextWindow from rollout token_count or session_meta when file exists", () => {
    const dir = join(root, "sqlite-ctx");
    const rToken = join(dir, "sessions", "rollout-token.jsonl");
    const rMeta = join(dir, "sessions", "rollout-meta.jsonl");
    mkdirSync(join(dir, "sessions"), { recursive: true });
    writeFileSync(
      rToken,
      [
        JSON.stringify({ type: "session_meta", payload: { context_window: 128_000 } }),
        JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { model_context_window: 272_000 } } }),
      ].join("\n") + "\n",
    );
    writeFileSync(rMeta, JSON.stringify({ type: "session_meta", payload: { context_window: 400_000 } }) + "\n");

    makeStateDb(dir, [
      { id: "c-token", rollout_path: rToken, tokens_used: 50_000, model: "gpt-6.2-astra" },
      { id: "c-meta", rollout_path: rMeta, tokens_used: 12_000, model: "gpt-6-luna" },
    ]);

    expect(codexSummary("c-token", dir)).toMatchObject({ tokensUsed: 50_000, contextWindow: 272_000 });
    expect(codexSummary("c-token", dir)?.contextUsed).toBeUndefined();
    expect(codexSummary("c-meta", dir)).toMatchObject({ tokensUsed: 12_000, contextWindow: 400_000 });
    expect(codexSummary("c-meta", dir)?.contextUsed).toBeUndefined();

    // Growing file invalidates stat cache and picks up updated model_context_window.
    writeFileSync(
      rToken,
      [
        JSON.stringify({ type: "session_meta", payload: { context_window: 128_000 } }),
        JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { model_context_window: 1_000_000 } } }),
      ].join("\n") + "\n",
    );
    expect(codexSummary("c-token", dir)?.contextWindow).toBe(1_000_000);
  });

  test("codexSummary reads contextUsed from last_token_usage or token_usage_record, handles compaction, and never falls back to cumulative tokens", () => {
    const dir = join(root, "sqlite-context-used");
    const sessionsDir = join(dir, "sessions");
    mkdirSync(sessionsDir, { recursive: true });

    const rLastTotal = join(sessionsDir, "r-last-total.jsonl");
    writeFileSync(
      rLastTotal,
      [
        JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { model_context_window: 258_400, last_token_usage: { input_tokens: 10_000, output_tokens: 1_000, total_tokens: 11_000 }, total_token_usage: { total_tokens: 500_000 } } } }),
        JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { model_context_window: 258_400, last_token_usage: { input_tokens: 52_000, cached_input_tokens: 40_000, output_tokens: 2_500, total_tokens: 54_500 }, total_token_usage: { total_tokens: 2_798_323 } } } }),
        JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: null } }),
      ].join("\n") + "\n",
    );

    const rInputPlusOutput = join(sessionsDir, "r-io.jsonl");
    writeFileSync(
      rInputPlusOutput,
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            model_context_window: 258_400,
            last_token_usage: { input_tokens: 30_000, cached_input_tokens: 25_000, output_tokens: 1_200 },
            total_token_usage: { total_tokens: 1_200_000 },
          },
        },
      }) + "\n",
    );

    const rRecord = join(sessionsDir, "r-record.jsonl");
    writeFileSync(
      rRecord,
      [
        JSON.stringify({ type: "session_meta", payload: { model_context_window: 200_000 } }),
        JSON.stringify({ type: "token_usage_record", payload: { usage: { input_tokens: 18_000, output_tokens: 400 } } }),
      ].join("\n") + "\n",
    );

    const rTotalOnly = join(sessionsDir, "r-total-only.jsonl");
    writeFileSync(
      rTotalOnly,
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          info: { model_context_window: 258_400, total_token_usage: { input_tokens: 900_000, output_tokens: 50_000, total_tokens: 950_000 } },
        },
      }) + "\n",
    );

    const rCompactTop = join(sessionsDir, "r-compact-top.jsonl");
    writeFileSync(
      rCompactTop,
      [
        JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { model_context_window: 258_400, last_token_usage: { total_tokens: 190_000 } } } }),
        JSON.stringify({ type: "compacted" }),
        JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: null } }),
      ].join("\n") + "\n",
    );

    const rCompactEvent = join(sessionsDir, "r-compact-event.jsonl");
    writeFileSync(
      rCompactEvent,
      [
        JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { model_context_window: 258_400, last_token_usage: { total_tokens: 180_000 } } } }),
        JSON.stringify({ type: "event_msg", payload: { type: "context_compacted" } }),
      ].join("\n") + "\n",
    );

    const rCompactThenNew = join(sessionsDir, "r-compact-new.jsonl");
    writeFileSync(
      rCompactThenNew,
      [
        JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { model_context_window: 258_400, last_token_usage: { total_tokens: 210_000 } } } }),
        JSON.stringify({ type: "event_msg", payload: { type: "compacted" } }),
        JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { model_context_window: 258_400, last_token_usage: { total_tokens: 22_000 } } } }),
      ].join("\n") + "\n",
    );

    makeStateDb(dir, [
      { id: "u-last", rollout_path: rLastTotal, tokens_used: 2_798_323 },
      { id: "u-io", rollout_path: rInputPlusOutput, tokens_used: 1_200_000 },
      { id: "u-rec", rollout_path: rRecord, tokens_used: 800_000 },
      { id: "u-total-only", rollout_path: rTotalOnly, tokens_used: 950_000 },
      { id: "u-compact-top", rollout_path: rCompactTop, tokens_used: 900_000 },
      { id: "u-compact-ev", rollout_path: rCompactEvent, tokens_used: 900_000 },
      { id: "u-compact-new", rollout_path: rCompactThenNew, tokens_used: 900_000 },
    ]);

    expect(codexSummary("u-last", dir)).toMatchObject({ tokensUsed: 2_798_323, contextUsed: 54_500, contextWindow: 258_400 });
    expect(codexSummary("u-io", dir)).toMatchObject({ tokensUsed: 1_200_000, contextUsed: 31_200, contextWindow: 258_400 });
    expect(codexSummary("u-rec", dir)).toMatchObject({ tokensUsed: 800_000, contextUsed: 18_400, contextWindow: 200_000 });

    const totalOnly = codexSummary("u-total-only", dir);
    expect(totalOnly).toMatchObject({ tokensUsed: 950_000, contextWindow: 258_400 });
    expect(totalOnly?.contextUsed).toBeUndefined();

    expect(codexSummary("u-compact-top", dir)?.contextUsed).toBeUndefined();
    expect(codexSummary("u-compact-top", dir)?.contextWindow).toBe(258_400);
    expect(codexSummary("u-compact-ev", dir)?.contextUsed).toBeUndefined();
    expect(codexSummary("u-compact-new", dir)).toMatchObject({ contextUsed: 22_000, contextWindow: 258_400 });
  });

  test("codexSummary reads approvalsReviewer and approvalPolicy from turn_context and thread_settings_applied with head fallback", () => {
    const dir = join(root, "sqlite-approvals");
    const sessionsDir = join(dir, "sessions");
    mkdirSync(sessionsDir, { recursive: true });

    const rTurn = join(sessionsDir, "r-turn.jsonl");
    writeFileSync(
      rTurn,
      [
        JSON.stringify({ type: "turn_context", payload: { approvals_reviewer: "USER", approval_policy: "UNTRUSTED", model_context_window: 258_400 } }),
        JSON.stringify({ type: "turn_context", payload: { approvals_reviewer: "AUTO_REVIEW", approval_policy: "ON-REQUEST" } }),
      ].join("\n") + "\n",
    );

    const rSettings = join(sessionsDir, "r-settings.jsonl");
    writeFileSync(
      rSettings,
      [
        JSON.stringify({ type: "event_msg", payload: { type: "thread_settings_applied", thread_settings: { approvals_reviewer: "auto_review", approval_policy: "on-request" } } }),
        JSON.stringify({ type: "event_msg", payload: { type: "thread_settings_applied", approvals_reviewer: "USER", approval_policy: "never" } }),
      ].join("\n") + "\n",
    );

    // >256KB tail of tool output: head provides contextWindow, approvalsReviewer, approvalPolicy,
    // while stale contextUsed in head is NEVER read.
    const rLargeNoTailTokens = join(sessionsDir, "r-large-head.jsonl");
    const bigPad = JSON.stringify({ type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: "x".repeat(70_000) } });
    writeFileSync(
      rLargeNoTailTokens,
      [
        JSON.stringify({ type: "session_meta", payload: { model_context_window: 258_400 } }),
        JSON.stringify({ type: "turn_context", payload: { approvals_reviewer: "auto_review", approval_policy: "on-request" } }),
        JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { total_tokens: 5_000 } } } }),
        bigPad,
        bigPad,
        bigPad,
        bigPad,
      ].join("\n") + "\n",
    );

    const rLargeTailTokens = join(sessionsDir, "r-large-tail.jsonl");
    writeFileSync(
      rLargeTailTokens,
      [
        JSON.stringify({ type: "turn_context", payload: { approvals_reviewer: "auto_review", approval_policy: "on-request", model_context_window: 258_400 } }),
        bigPad,
        bigPad,
        bigPad,
        bigPad,
        JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { total_tokens: 91_000 } } } }),
      ].join("\n") + "\n",
    );

    makeStateDb(dir, [
      { id: "a-turn", rollout_path: rTurn },
      { id: "a-settings", rollout_path: rSettings },
      { id: "a-large-head", rollout_path: rLargeNoTailTokens },
      { id: "a-large-tail", rollout_path: rLargeTailTokens },
    ]);

    expect(codexSummary("a-turn", dir)).toMatchObject({
      contextWindow: 258_400,
      approvalsReviewer: "auto_review",
      approvalPolicy: "on-request",
    });
    expect(codexSummary("a-settings", dir)).toMatchObject({
      approvalsReviewer: "user",
      approvalPolicy: "never",
    });

    const largeHead = codexSummary("a-large-head", dir);
    expect(largeHead).toMatchObject({
      contextWindow: 258_400,
      approvalsReviewer: "auto_review",
      approvalPolicy: "on-request",
    });
    expect(largeHead?.contextUsed).toBeUndefined();

    expect(codexSummary("a-large-tail", dir)).toMatchObject({
      contextUsed: 91_000,
      contextWindow: 258_400,
      approvalsReviewer: "auto_review",
      approvalPolicy: "on-request",
    });
  });

  test("codexConfigApprovals and codexAutoApproves parse top-level config.toml, ignore sections, and respect rollout overrides", () => {
    const emptyDir = join(root, "cfg-missing");
    expect(codexConfigApprovals(emptyDir)).toEqual({});
    expect(codexAutoApproves(undefined, emptyDir)).toBe(false);

    const cfgDir = join(root, "cfg-auto");
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(
      join(cfgDir, "config.toml"),
      [
        "# top-level settings",
        "model = 'gpt-6.2-astra'",
        'approvals_reviewer = "AUTO_REVIEW" # Guardian',
        "approval_policy = 'on-request' # prompt only when escalated",
        "",
        '[projects."/tmp/p"]',
        'approvals_reviewer = "user"',
        'approval_policy = "never"',
      ].join("\n") + "\n",
    );
    expect(codexConfigApprovals(cfgDir)).toEqual({ approvalsReviewer: "auto_review", approvalPolicy: "on-request" });
    expect(codexAutoApproves(undefined, cfgDir)).toBe(true);

    // Keys only inside a [section] are ignored for top-level approvals
    const secDir = join(root, "cfg-section-only");
    mkdirSync(secDir, { recursive: true });
    writeFileSync(
      join(secDir, "config.toml"),
      [
        'model = "gpt-6.2-astra"',
        "[profiles.guardian]",
        'approvals_reviewer = "auto_review"',
        'approval_policy = "never"',
      ].join("\n") + "\n",
    );
    expect(codexConfigApprovals(secDir)).toEqual({});
    expect(codexAutoApproves(undefined, secDir)).toBe(false);

    // approval_policy = "never" in config auto-approves even if reviewer is user
    const neverDir = join(root, "cfg-never");
    mkdirSync(neverDir, { recursive: true });
    writeFileSync(join(neverDir, "config.toml"), 'approvals_reviewer = "user"\napproval_policy = "never"\n');
    expect(codexAutoApproves(undefined, neverDir)).toBe(true);

    // user + on-request returns false
    const userDir = join(root, "cfg-user");
    mkdirSync(userDir, { recursive: true });
    writeFileSync(join(userDir, "config.toml"), 'approvals_reviewer = "user"\napproval_policy = "on-request"\n');
    expect(codexAutoApproves(undefined, userDir)).toBe(false);

    // Rollout overrides config
    const rolloutUser = join(root, "rollout-user.jsonl");
    writeFileSync(rolloutUser, JSON.stringify({ type: "turn_context", payload: { approvals_reviewer: "user", approval_policy: "on-request" } }) + "\n");
    expect(codexAutoApproves(rolloutUser, cfgDir)).toBe(false);
    expect(codexAutoApproves(rolloutUser, neverDir)).toBe(false);

    const rolloutAuto = join(root, "rollout-auto.jsonl");
    writeFileSync(rolloutAuto, JSON.stringify({ type: "turn_context", payload: { approvals_reviewer: "auto_review", approval_policy: "on-request" } }) + "\n");
    expect(codexAutoApproves(rolloutAuto, userDir)).toBe(true);

    const rolloutNever = join(root, "rollout-never.jsonl");
    writeFileSync(rolloutNever, JSON.stringify({ type: "turn_context", payload: { approval_policy: "never", approvals_reviewer: "user" } }) + "\n");
    expect(codexAutoApproves(rolloutNever, userDir)).toBe(true);

    // Partial rollout falls back to config only for missing fields
    const rolloutPolicyOnly = join(root, "rollout-policy-only.jsonl");
    writeFileSync(rolloutPolicyOnly, JSON.stringify({ type: "turn_context", payload: { approval_policy: "on-request" } }) + "\n");
    expect(codexAutoApproves(rolloutPolicyOnly, cfgDir)).toBe(true);
    expect(codexAutoApproves(rolloutPolicyOnly, neverDir)).toBe(false);
  });

  test("codexSummary and codexFindSessionForCwd cache SQLite queries while DB/WAL are unchanged and invalidate on WAL writes", async () => {
    const dir = join(root, "sqlite-cache");
    const proj = join(root, "cache-proj");
    mkdirSync(dir, { recursive: true });
    mkdirSync(proj, { recursive: true });
    const createdMs = 1_796_000_200_000;

    const dbPath = join(dir, "state_5.sqlite");
    const db = new Database(dbPath);
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        rollout_path TEXT,
        cwd TEXT,
        title TEXT,
        model TEXT,
        reasoning_effort TEXT,
        tokens_used INTEGER,
        created_at_ms INTEGER,
        updated_at_ms INTEGER,
        archived INTEGER DEFAULT 0
      );
    `);
    db.prepare(
      "INSERT INTO threads (id, cwd, title, model, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("t-wal", proj, "Initial title", "gpt-6.2-astra", createdMs, createdMs + 1000);

    try {
      // Wait past the 50ms racy-clean guard so the DB + WAL timestamps settle before caching
      await Bun.sleep(60);
      expect(codexSummary("t-wal", dir)?.title).toBe("Initial title");
      expect(codexFindSessionForCwd(proj, createdMs, dir)?.title).toBe("Initial title");
      expect(codexSummary("no-such-id", dir)).toBeUndefined();

      // Unchanged DB + WAL: skips opening/querying SQLite completely
      const querySpy = spyOn(Database.prototype, "query");
      try {
        expect(codexSummary("t-wal", dir)?.title).toBe("Initial title");
        expect(codexFindSessionForCwd(proj, createdMs, dir)?.title).toBe("Initial title");
        expect(codexSummary("no-such-id", dir)).toBeUndefined();
        expect(querySpy).not.toHaveBeenCalled();
      } finally {
        querySpy.mockRestore();
      }

      // Write via WAL (db stays open, main db file unchanged, -wal grows) immediately invalidates cache
      db.prepare("UPDATE threads SET title = ?, updated_at_ms = ? WHERE id = ?").run("Updated via WAL", createdMs + 5000, "t-wal");
      expect(codexSummary("t-wal", dir)?.title).toBe("Updated via WAL");
      expect(codexFindSessionForCwd(proj, createdMs, dir)?.title).toBe("Updated via WAL");
    } finally {
      db.close();
    }
  });
});
