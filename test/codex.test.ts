import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  codexAuthFile,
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
    expect(codexSummary("c-meta", dir)).toMatchObject({ tokensUsed: 12_000, contextWindow: 400_000 });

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
