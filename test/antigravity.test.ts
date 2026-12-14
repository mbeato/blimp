import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import * as fs from "node:fs";
import { agyLog, logText } from "./fixtures/agy-log";
import {
  antigravityConversations,
  antigravityDir,
  antigravityLogFile,
  antigravityModel,
  antigravityModelLabel,
  antigravityPending,
  antigravityPendingText,
  antigravityRecentFolders,
  antigravityRootId,
  antigravityTrusts,
  antigravitySummary,
  conversationsMemoFile,
  forgetConversation,
  parseAntigravityTime,
  parseWorkspaceDirs,
  pendingFromLog,
  readConversationsMemo,
  rememberConversation,
  trustAntigravityFolder,
} from "../src/antigravity";

const root = realpathSync(mkdtempSync(join(tmpdir(), "blimp-agy-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

type SummaryRow = {
  conversation_id: string;
  title?: string;
  preview?: string;
  workspace_uris?: string;
  status?: string;
  last_modified_time?: string;
  parent_conversation_id?: string;
  nesting_depth?: number;
  killed?: number;
};

function makeDb(dir: string, rows: SummaryRow[]) {
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, "conversation_summaries.db"));
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      workspace_uris TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT '',
      last_modified_time TEXT NOT NULL DEFAULT '',
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      nesting_depth INTEGER NOT NULL DEFAULT 0,
      killed INTEGER NOT NULL DEFAULT 0
    );
  `);
  const stmt = db.prepare(`
    INSERT INTO conversation_summaries (
      conversation_id, title, preview, workspace_uris, status, last_modified_time, parent_conversation_id, nesting_depth, killed
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const r of rows) {
    stmt.run(
      r.conversation_id,
      r.title ?? "",
      r.preview ?? "",
      r.workspace_uris ?? "[]",
      r.status ?? "",
      r.last_modified_time ?? "",
      r.parent_conversation_id ?? "",
      r.nesting_depth ?? 0,
      r.killed ?? 0,
    );
  }
  db.close();
}

function writeTranscript(dir: string, id: string, lines: object[]) {
  const logs = join(dir, "brain", id, ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  writeFileSync(join(logs, "transcript.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}

describe("antigravityDir", () => {
  test("defaults under ~/.gemini/antigravity-cli and respects ANTIGRAVITY_APP_DATA_DIR", () => {
    const prev = process.env.ANTIGRAVITY_APP_DATA_DIR;
    try {
      delete process.env.ANTIGRAVITY_APP_DATA_DIR;
      expect(antigravityDir()).toBe(join(homedir(), ".gemini", "antigravity-cli"));
      process.env.ANTIGRAVITY_APP_DATA_DIR = "/tmp/custom-agy";
      expect(antigravityDir()).toBe("/tmp/custom-agy");
    } finally {
      if (prev === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
      else process.env.ANTIGRAVITY_APP_DATA_DIR = prev;
    }
  });
});

describe("parseAntigravityTime", () => {
  test("parses SQLite nanosecond timestamps, ISO timestamps, and returns 0 for invalid input", () => {
    expect(parseAntigravityTime("2026-12-09 20:48:24.064191914+00:00")).toBe(Date.parse("2026-12-09T20:48:24.064Z"));
    expect(parseAntigravityTime("2026-12-09T20:48:24.123Z")).toBe(Date.parse("2026-12-09T20:48:24.123Z"));
    expect(parseAntigravityTime("2026-12-09 20:48:24+00:00")).toBe(Date.parse("2026-12-09T20:48:24.000Z"));
    expect(parseAntigravityTime("2026-12-09 20:48:24.5-05:00")).toBe(Date.parse("2026-12-09T20:48:24.500-05:00"));
    expect(parseAntigravityTime("")).toBe(0);
    expect(parseAntigravityTime("12345")).toBe(0);
    expect(parseAntigravityTime("not-a-timestamp")).toBe(0);
    expect(parseAntigravityTime("2026-99-99 99:99:99")).toBe(0);
  });
});

describe("parseWorkspaceDirs", () => {
  test("converts file:// URIs with encoded characters and resolves symlinks", () => {
    expect(parseWorkspaceDirs(JSON.stringify(["file:///path/with%20space"]))).toEqual(["/path/with space"]);

    const target = join(root, "ws-real");
    const link = join(root, "ws-link");
    mkdirSync(target, { recursive: true });
    symlinkSync(target, link);
    expect(parseWorkspaceDirs(JSON.stringify([`file://${link}`, `file://${target}`]))).toEqual([target]);

    expect(parseWorkspaceDirs("")).toEqual([]);
    expect(parseWorkspaceDirs("not json")).toEqual([]);
    expect(parseWorkspaceDirs("{}")).toEqual([]);
    expect(parseWorkspaceDirs(JSON.stringify(["https://example.com", "file:///bad/%ZZ", 42, ""]))).toEqual([]);
  });
});

describe("antigravityModelLabel", () => {
  test("maps known Gemini models, cuts unknown IDs to 18 chars, and returns undefined for missing", () => {
    expect(antigravityModelLabel("gemini-4-neon-high")).toBe("Neon");
    expect(antigravityModelLabel("gemini-3-flash-lite")).toBe("Flash Lite");
    expect(antigravityModelLabel("gemini-3-flash_lite-preview")).toBe("Flash Lite");
    expect(antigravityModelLabel("gemini-3-flash")).toBe("Flash");
    expect(antigravityModelLabel("gemini-3-pro")).toBe("Pro");
    expect(antigravityModelLabel("custom-unknown-model-identifier")).toBe("custom-unknown-mod");
    expect(antigravityModelLabel("my-provider-model-extra")).toBe("my-provider-model-");
    expect(antigravityModelLabel(undefined)).toBeUndefined();
    expect(antigravityModelLabel("")).toBeUndefined();
  });
});

describe("antigravityModel", () => {
  test("prefers PLANNER_RESPONSE model, falls back to any line with model, caches by mtime/size, and scans past 64 KB", () => {
    const dir = join(root, "agy-model");
    writeTranscript(dir, "c-planner", [
      { type: "USER_INPUT", model: "default-hint", content: "hi" },
      { type: "PLANNER_RESPONSE", model: "gemini-4-neon-high" },
    ]);
    expect(antigravityModel("c-planner", dir)).toBe("gemini-4-neon-high");

    writeTranscript(dir, "c-fallback", [{ type: "METADATA", model: "gemini-3-flash" }]);
    expect(antigravityModel("c-fallback", dir)).toBe("gemini-3-flash");

    // Scanning from the tail finds models even after a >64 KB earlier line
    const bigPad = "x".repeat(66 * 1024);
    writeTranscript(dir, "c-far", [
      { type: "USER_INPUT", text: bigPad },
      { type: "PLANNER_RESPONSE", model: "gemini-3-pro" },
    ]);
    expect(antigravityModel("c-far", dir)).toBe("gemini-3-pro");

    // Multi-chunk backward scan finds an earlier PLANNER_RESPONSE when the last >64 KB has no model
    writeTranscript(dir, "c-early", [
      { type: "PLANNER_RESPONSE", model: "gemini-3-pro" },
      { type: "GENERIC", content: bigPad },
    ]);
    expect(antigravityModel("c-early", dir)).toBe("gemini-3-pro");

    // Cache hit avoids re-reading when stat is unchanged; invalidated when file changes
    const openSpy = spyOn(fs, "openSync");
    try {
      expect(antigravityModel("c-planner", dir)).toBe("gemini-4-neon-high");
      expect(openSpy).not.toHaveBeenCalled();
    } finally {
      openSpy.mockRestore();
    }

    const logFile = join(dir, "brain", "c-planner", ".system_generated", "logs", "transcript.jsonl");
    writeFileSync(logFile, JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-3-pro" }) + "\n");
    utimesSync(logFile, 2000, 2000);
    expect(antigravityModel("c-planner", dir)).toBe("gemini-3-pro");

    // Missing or unsafe id
    expect(antigravityModel("missing-id", dir)).toBeUndefined();
    expect(antigravityModel("../etc/passwd", dir)).toBeUndefined();

    // Negative cache invalidated when transcript later gets a PLANNER_RESPONSE
    writeTranscript(dir, "c-growing", [{ type: "USER_INPUT", content: "hello" }]);
    expect(antigravityModel("c-growing", dir)).toBeUndefined();
    const growFile = join(dir, "brain", "c-growing", ".system_generated", "logs", "transcript.jsonl");
    writeFileSync(growFile, JSON.stringify({ type: "USER_INPUT", content: "hello" }) + "\n" + JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-3-flash" }) + "\n");
    expect(antigravityModel("c-growing", dir)).toBe("gemini-3-flash");

    // Cache eviction (> 500 entries) stays healthy
    for (let i = 0; i < 505; i++) {
      writeTranscript(dir, `evict-${i}`, [{ type: "PLANNER_RESPONSE", model: "gemini-3-flash" }]);
      expect(antigravityModel(`evict-${i}`, dir)).toBe("gemini-3-flash");
    }
    expect(antigravityModel("evict-0", dir)).toBe("gemini-3-flash");
  });

  test("antigravityModel returns the latest PLANNER_RESPONSE model even past 64 KB", () => {
    const dir = mkdtempSync(join(tmpdir(), "blimp-agy-model-"));
    const id = "conv-switch-1";
    const logDir = join(dir, "brain", id, ".system_generated", "logs");
    mkdirSync(logDir, { recursive: true });
    const pad = "x".repeat(70 * 1024);
    const lines = [
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-carbon-medium", content: pad }),
      JSON.stringify({ step_index: 2, type: "GENERIC", content: "tool output" }),
      JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", content: "done" }),
    ];
    writeFileSync(join(logDir, "transcript.jsonl"), lines.join("\n") + "\n");
    try {
      expect(antigravityModel(id, dir)).toBe("gemini-4-neon-high");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("SQLite conversation queries", () => {
  const dir = join(root, "agy-db");
  const projA = join(root, "projects", "alpha");
  const projALink = join(root, "projects", "alpha-link");
  const projB = join(root, "projects", "beta");
  const projGone = join(root, "projects", "gone");
  const projHidden = join(root, "projects", "secret");
  const projTemp = join(root, "scratch", "tmp-proj");
  const projAp = join(root, "projects", "al");
  mkdirSync(projA, { recursive: true });
  mkdirSync(projB, { recursive: true });
  mkdirSync(projHidden, { recursive: true });
  mkdirSync(projTemp, { recursive: true });
  mkdirSync(projAp, { recursive: true });
  symlinkSync(projA, projALink);

  const longPreview = "  " + "word ".repeat(20) + "\nmore  ";
  const expectedCutPreview = ("word ".repeat(20) + "more").slice(0, 70);

  makeDb(dir, [
    {
      conversation_id: "11111111-1111-1111-1111-111111111111",
      title: "Fix SQLite query",
      preview: "ignored preview",
      workspace_uris: JSON.stringify([`file://${projA}`]),
      status: "CASCADE_RUN_STATUS_IDLE",
      last_modified_time: "2026-12-09 10:00:00.000000000+00:00",
    },
    {
      conversation_id: "22222222-2222-2222-2222-222222222222",
      title: "   ",
      preview: longPreview,
      workspace_uris: JSON.stringify([`file://${projALink}`, `file://${projB}`]),
      status: "CASCADE_RUN_STATUS_RUNNING",
      last_modified_time: "2026-12-09 12:00:00.123456789+00:00",
    },
    {
      conversation_id: "33333333-3333-3333-3333-333333333333",
      title: "",
      preview: "   ",
      workspace_uris: JSON.stringify([`file://${projA}`]),
      status: "CASCADE_RUN_STATUS_IDLE",
      last_modified_time: "2026-12-09 11:00:00+00:00",
    },
    // Subagent: excluded
    {
      conversation_id: "44444444-4444-4444-4444-444444444444",
      title: "Subagent run",
      workspace_uris: JSON.stringify([`file://${projA}`]),
      status: "CASCADE_RUN_STATUS_IDLE",
      last_modified_time: "2026-12-09 15:00:00+00:00",
      parent_conversation_id: "22222222-2222-2222-2222-222222222222",
      nesting_depth: 1,
      killed: 0,
    },
    // Killed: excluded
    {
      conversation_id: "55555555-5555-5555-5555-555555555555",
      title: "Killed run",
      workspace_uris: JSON.stringify([`file://${projA}`]),
      status: "CASCADE_RUN_STATUS_IDLE",
      last_modified_time: "2026-12-09 16:00:00+00:00",
      parent_conversation_id: "",
      nesting_depth: 0,
      killed: 1,
    },
    // Nonexistent, hidden, temp, and prefix-neighbor folders for recentFolders test
    {
      conversation_id: "66666666-6666-6666-6666-666666666666",
      title: "Gone",
      workspace_uris: JSON.stringify([`file://${projGone}`]),
      last_modified_time: "2026-12-09 18:00:00+00:00",
    },
    {
      conversation_id: "77777777-7777-7777-7777-777777777777",
      title: "Hidden",
      workspace_uris: JSON.stringify([`file://${projHidden}`]),
      last_modified_time: "2026-12-09 18:00:00+00:00",
    },
    {
      conversation_id: "88888888-8888-8888-8888-888888888888",
      title: "Scratch",
      workspace_uris: JSON.stringify([`file://${projTemp}`]),
      last_modified_time: "2026-12-09 18:00:00+00:00",
    },
    {
      conversation_id: "99999999-9999-9999-9999-999999999999",
      title: "Sub-only folder",
      workspace_uris: JSON.stringify([`file://${projAp}`]),
      last_modified_time: "2026-12-09 18:00:00+00:00",
      parent_conversation_id: "parent",
      nesting_depth: 1,
    },
  ]);

  writeTranscript(dir, "22222222-2222-2222-2222-222222222222", [{ type: "PLANNER_RESPONSE", model: "gemini-4-neon-high" }]);
  writeTranscript(dir, "11111111-1111-1111-1111-111111111111", [{ type: "PLANNER_RESPONSE", model: "gemini-3-flash" }]);

  test("antigravityConversations filters by realDir(cwd), top-level non-killed, sorts newest first, and falls back title", () => {
    expect(antigravityConversations(projALink, dir)).toEqual([
      {
        sessionId: "22222222-2222-2222-2222-222222222222",
        title: expectedCutPreview,
        updatedAt: Date.parse("2026-12-09T12:00:00.123Z"),
        model: "gemini-4-neon-high",
      },
      {
        sessionId: "33333333-3333-3333-3333-333333333333",
        title: "(new session)",
        updatedAt: Date.parse("2026-12-09T11:00:00.000Z"),
      },
      {
        sessionId: "11111111-1111-1111-1111-111111111111",
        title: "Fix SQLite query",
        updatedAt: Date.parse("2026-12-09T10:00:00.000Z"),
        model: "gemini-3-flash",
      },
    ]);
    expect(antigravityConversations(join(root, "never-used"), dir)).toEqual([]);
  });

  test("antigravitySummary returns single conversation with status, dirs, and model", () => {
    expect(antigravitySummary("22222222-2222-2222-2222-222222222222", dir)).toEqual({
      sessionId: "22222222-2222-2222-2222-222222222222",
      title: expectedCutPreview,
      updatedAt: Date.parse("2026-12-09T12:00:00.123Z"),
      status: "CASCADE_RUN_STATUS_RUNNING",
      dirs: [projA, projB],
      model: "gemini-4-neon-high",
    });
    expect(antigravitySummary("does-not-exist", dir)).toBeUndefined();
  });

  test("antigravitySummary skips SQLite when DB/WAL are unchanged and invalidates on WAL writes or transcript updates", async () => {
    const cacheDir = join(root, "agy-cache-wal");
    mkdirSync(cacheDir, { recursive: true });
    const id = "aaaaaaaa-0000-0000-0000-000000000001";
    const db = new Database(join(cacheDir, "conversation_summaries.db"));
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        preview TEXT NOT NULL DEFAULT '',
        workspace_uris TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT '',
        last_modified_time TEXT NOT NULL DEFAULT ''
      );
    `);
    db.prepare(
      "INSERT INTO conversation_summaries (conversation_id, title, status, last_modified_time) VALUES (?, ?, ?, ?)",
    ).run(id, "Initial", "CASCADE_RUN_STATUS_RUNNING", "2026-12-09 10:00:00+00:00");
    writeTranscript(cacheDir, id, [{ type: "PLANNER_RESPONSE", model: "gemini-3-flash" }]);

    try {
      // Wait past the 50ms racy-clean guard so the DB + WAL timestamps settle before caching
      await Bun.sleep(60);
      expect(antigravitySummary(id, cacheDir)).toMatchObject({
        title: "Initial",
        status: "CASCADE_RUN_STATUS_RUNNING",
        model: "gemini-3-flash",
      });
      expect(antigravitySummary("missing-conv", cacheDir)).toBeUndefined();

      // Unchanged DB + WAL: skips SQLite query completely
      const querySpy = spyOn(Database.prototype, "query");
      try {
        expect(antigravitySummary(id, cacheDir)).toMatchObject({
          title: "Initial",
          status: "CASCADE_RUN_STATUS_RUNNING",
          model: "gemini-3-flash",
        });
        expect(antigravitySummary("missing-conv", cacheDir)).toBeUndefined();
        expect(querySpy).not.toHaveBeenCalled();

        // Transcript model change is still picked up without reopening SQLite
        const logFile = join(cacheDir, "brain", id, ".system_generated", "logs", "transcript.jsonl");
        writeFileSync(logFile, JSON.stringify({ type: "PLANNER_RESPONSE", model: "gemini-4-neon-high" }) + "\n");
        utimesSync(logFile, 3000, 3000);
        expect(antigravitySummary(id, cacheDir)?.model).toBe("gemini-4-neon-high");
        expect(querySpy).not.toHaveBeenCalled();
      } finally {
        querySpy.mockRestore();
      }

      // WAL write invalidates the SQLite summary cache immediately
      db.prepare("UPDATE conversation_summaries SET title = ?, status = ? WHERE conversation_id = ?").run(
        "Finished",
        "CASCADE_RUN_STATUS_IDLE",
        id,
      );
      expect(antigravitySummary(id, cacheDir)).toMatchObject({
        title: "Finished",
        status: "CASCADE_RUN_STATUS_IDLE",
        model: "gemini-4-neon-high",
      });
    } finally {
      db.close();
    }
  });

  test("antigravityRecentFolders returns existing non-temp, non-hidden folders with newest timestamp", () => {
    const t2 = Date.parse("2026-12-09T12:00:00.123Z");
    expect(antigravityRecentFolders(dir, [join(root, "scratch")], new Set([projHidden]))).toEqual([
      { dir: projA, lastUsed: t2 },
      { dir: projB, lastUsed: t2 },
    ]);
    // Prefix neighbor check: temp = [join(root, "projects", "al")] must not exclude alpha
    expect(antigravityRecentFolders(dir, [join(root, "scratch"), projAp], new Set([projHidden])).map((f) => f.dir)).toEqual([projA, projB]);
    // Default tempRoots excludes folders under tmpdir()
    expect(antigravityRecentFolders(dir)).toEqual([]);
  });

  test("antigravityConversations caps at 50 newest for cwd without being crowded out by other workspaces", () => {
    const capDir = join(root, "agy-cap");
    const target = join(root, "cap-target");
    const other = join(root, "cap-other");
    mkdirSync(target, { recursive: true });
    mkdirSync(other, { recursive: true });
    const rows: SummaryRow[] = [];
    for (let i = 0; i < 55; i++) {
      rows.push({
        conversation_id: `t-${i}`,
        title: `Target ${i}`,
        workspace_uris: JSON.stringify([`file://${target}`]),
        last_modified_time: `2026-12-09 00:${String(i).padStart(2, "0")}:00+00:00`,
      });
    }
    for (let i = 0; i < 60; i++) {
      rows.push({
        conversation_id: `o-${i}`,
        title: `Other ${i}`,
        workspace_uris: JSON.stringify([`file://${other}`]),
        last_modified_time: `2026-12-09 12:${String(i).padStart(2, "0")}:00+00:00`,
      });
    }
    makeDb(capDir, rows);
    const list = antigravityConversations(target, capDir);
    expect(list).toHaveLength(50);
    expect(list[0].sessionId).toBe("t-54");
    expect(list[49].sessionId).toBe("t-5");
  });
});

describe("graceful fallback on missing or corrupt DB", () => {
  test("missing dir, missing DB, empty DB, and corrupt DB never throw", () => {
    const missingDir = join(root, "no-such-dir");
    expect(antigravityConversations("/tmp", missingDir)).toEqual([]);
    expect(antigravitySummary("id", missingDir)).toBeUndefined();
    expect(antigravityRecentFolders(missingDir, [])).toEqual([]);

    const emptyDir = join(root, "no-db");
    mkdirSync(emptyDir, { recursive: true });
    expect(antigravityConversations("/tmp", emptyDir)).toEqual([]);
    expect(antigravitySummary("id", emptyDir)).toBeUndefined();
    expect(antigravityRecentFolders(emptyDir, [])).toEqual([]);

    const corruptDir = join(root, "corrupt-db");
    mkdirSync(corruptDir, { recursive: true });
    writeFileSync(join(corruptDir, "conversation_summaries.db"), "not a sqlite database");
    expect(antigravityConversations("/tmp", corruptDir)).toEqual([]);
    expect(antigravitySummary("id", corruptDir)).toBeUndefined();
    expect(antigravityRecentFolders(corruptDir, [])).toEqual([]);

    const wrongSchemaDir = join(root, "wrong-schema");
    mkdirSync(wrongSchemaDir, { recursive: true });
    const db = new Database(join(wrongSchemaDir, "conversation_summaries.db"));
    db.exec("CREATE TABLE other (x TEXT)");
    db.close();
    expect(antigravityConversations("/tmp", wrongSchemaDir)).toEqual([]);
    expect(antigravitySummary("id", wrongSchemaDir)).toBeUndefined();
    expect(antigravityRecentFolders(wrongSchemaDir, [])).toEqual([]);
  });
});

describe("session-conversations memo", () => {
  test("conversationsMemoFile lives under blimpDir()", () => {
    const prev = process.env.BLIMPD_SOCKET;
    try {
      process.env.BLIMPD_SOCKET = "/tmp/test-blimp/blimpd.sock";
      expect(conversationsMemoFile()).toBe("/tmp/test-blimp/session-conversations.json");
    } finally {
      if (prev === undefined) delete process.env.BLIMPD_SOCKET;
      else process.env.BLIMPD_SOCKET = prev;
    }
  });

  test("readConversationsMemo and rememberConversation persist atomically and prune ended sessions unless live is empty", () => {
    const memoDir = join(root, "memo-nested");
    const file = join(memoDir, "session-conversations.json");

    expect(readConversationsMemo(file)).toEqual({});

    rememberConversation("agy-1", "uuid-1", [], file);
    expect(readConversationsMemo(file)).toEqual({ "agy-1": "uuid-1" });
    expect(statSync(file).mode & 0o777).toBe(0o600);

    // Empty live list keeps all existing entries
    rememberConversation("agy-2", "uuid-2", [], file);
    expect(readConversationsMemo(file)).toEqual({ "agy-1": "uuid-1", "agy-2": "uuid-2" });

    // Non-empty live list prunes entries not in live and updates existing entry
    rememberConversation("agy-1", "uuid-1b", ["agy-1", "agy-3"], file);
    expect(readConversationsMemo(file)).toEqual({ "agy-1": "uuid-1b" });
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ "agy-1": "uuid-1b" });

    // Corrupt memo file degrades to {}
    writeFileSync(file, "{bad json");
    expect(readConversationsMemo(file)).toEqual({});
    rememberConversation("agy-4", "uuid-4", ["agy-4"], file);
    expect(readConversationsMemo(file)).toEqual({ "agy-4": "uuid-4" });
  });

  test("forgetConversation removes target name, prunes dead sessions when live is non-empty, and no-ops when missing or unchanged", () => {
    const missingFile = join(root, "memo-missing", "session-conversations.json");
    forgetConversation("agy-1", ["agy-1"], missingFile);
    expect(fs.existsSync(missingFile)).toBe(false);
    expect(fs.existsSync(join(root, "memo-missing"))).toBe(false);

    const file = join(root, "memo-forget", "session-conversations.json");
    rememberConversation("agy-1", "uuid-1", [], file);
    rememberConversation("agy-2", "uuid-2", [], file);
    rememberConversation("agy-3", "uuid-3", [], file);

    // Unchanged when name is absent and all existing entries are live (or live is empty)
    const spy = spyOn(fs, "renameSync");
    try {
      forgetConversation("other", [], file);
      forgetConversation("other", ["agy-1", "agy-2", "agy-3"], file);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }

    // Removes name even when name is in live, while preserving other live entries and pruning dead ones
    forgetConversation("agy-1", ["agy-1", "agy-2"], file);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readConversationsMemo(file)).toEqual({ "agy-2": "uuid-2" });

    // Empty live list removes only the target name and keeps remaining entries
    rememberConversation("agy-4", "uuid-4", [], file);
    forgetConversation("agy-2", [], file);
    expect(readConversationsMemo(file)).toEqual({ "agy-4": "uuid-4" });
  });
});

describe("pendingFromLog", () => {
  const L = agyLog;
  test("an approval surfaced and then answered (yes or no) leaves nothing", () => {
    expect(pendingFromLog(logText(L.input, L.surfaceBash(15), L.respond(15, true), L.confirmed(15, true)))).toBeUndefined();
    expect(pendingFromLog(logText(L.surfaceBash(20), L.respond(20, false), L.confirmed(20, false), L.cancelInvocation, L.cancelCascade))).toBeUndefined();
  });

  test("an approval surfaced only is pending, with its tool and step", () => {
    const p = pendingFromLog(logText(L.start(42862), L.input, L.surfaceBash(15), L.quota));
    expect(p).toEqual({ kind: "approval", tool: "Bash", step: 15 });
    expect(antigravityPendingText(p!)).toBe("Wants to run a command");
    expect(antigravityPendingText({ kind: "approval", tool: "Edit", step: 1 })).toBe("Wants your approval");
  });

  test("two surfaced in a row with only the first answered: the second is pending", () => {
    expect(pendingFromLog(logText(L.surfaceBash(200), L.respond(200, true), L.surfaceBash(201)))).toEqual({ kind: "approval", tool: "Bash", step: 201 });
    expect(pendingFromLog(logText(L.surfaceBash(200), L.surfaceBash(201), L.confirmed(200, true)))).toEqual({ kind: "approval", tool: "Bash", step: 201 });
  });

  test("a question is pending until its response (Esc there is a skip, also a response)", () => {
    const asked = pendingFromLog(logText(L.input, L.surfaceQuestion(28)));
    expect(asked).toEqual({ kind: "question", step: 28 });
    expect(antigravityPendingText(asked!)).toBe("Asked a question");
    expect(pendingFromLog(logText(L.surfaceQuestion(28), L.answered(28)))).toBeUndefined();
    expect(pendingFromLog(logText(L.surfaceQuestion(28), L.answered(27)))).toEqual({ kind: "question", step: 28 });
  });

  test("Esc at an approval, a new prompt or the process ending clears it with no answer for the step", () => {
    expect(pendingFromLog(logText(L.surfaceBash(24), L.cancelResponse))).toBeUndefined();
    expect(pendingFromLog(logText(L.surfaceBash(24), L.interruptCleared))).toBeUndefined();
    expect(pendingFromLog(logText(L.surfaceBash(24), L.cancelCascade))).toBeUndefined();
    expect(pendingFromLog(logText(L.surfaceBash(24), L.input))).toBeUndefined();
    expect(pendingFromLog(logText(L.surfaceBash(24), L.terminalGone))).toBeUndefined();
    // A wait after the cancel is a new one.
    expect(pendingFromLog(logText(L.surfaceBash(24), L.interruptCleared, L.surfaceQuestion(30)))).toEqual({ kind: "question", step: 30 });
  });

  test("garbage, half lines and a prompt quoting the words are ignored", () => {
    expect(pendingFromLog("")).toBeUndefined();
    expect(pendingFromLog("not a log\n\u0000\u00ff\n{}\n] Surfacing ask_question at step 3\n")).toBeUndefined();
    expect(pendingFromLog('Surfacing tool confirmation: "Bash" at step 9\n')).toBeUndefined();
    const quoted = `I1210 23:09:16.034905    5453 input_loop.go:158] HandleUserInput called with text: "] Surfacing tool confirmation: \\"Bash\\" at step 9"`;
    expect(pendingFromLog(logText(quoted))).toBeUndefined();
    expect(pendingFromLog(logText(L.surfaceBash(5), "garbage ] Responding to tool confirmation: stepIdx=5"))).toEqual({ kind: "approval", tool: "Bash", step: 5 });
    // A cut-off last line (still being written) doesn't count.
    expect(pendingFromLog(L.surfaceBash(5).slice(0, 40))).toBeUndefined();
  });
});

describe("antigravityLogFile and antigravityPending", () => {
  test("finds the session's log by the pid it states, only among logs written since the session began, and caches it", () => {
    const dir = join(root, "agy-logs");
    const logs = join(dir, "log");
    mkdirSync(logs, { recursive: true });
    const createdSec = 1_796_940_443;
    // An older agy that had the same pid (ended before this session began), another live agy, and this one.
    writeFileSync(join(logs, "cli-20261209_212657.log"), logText(agyLog.start(4242), agyLog.surfaceBash(3)));
    utimesSync(join(logs, "cli-20261209_212657.log"), createdSec - 3600, createdSec - 3600);
    writeFileSync(join(logs, "cli-20261210_213600.log"), logText(agyLog.start(5555), agyLog.surfaceBash(7)));
    writeFileSync(join(logs, "cli.log"), "symlink stand-in, not a log name");
    expect(antigravityLogFile(4242, createdSec, dir, 1000)).toBeUndefined();
    // Not found yet: not looked for again within 5 s, then found once agy has written its log.
    writeFileSync(join(logs, "cli-20261210_230724.log"), logText(agyLog.start(4242), agyLog.input));
    expect(antigravityLogFile(4242, createdSec, dir, 2000)).toBeUndefined();
    expect(antigravityLogFile(4242, createdSec, dir, 7000)).toBe(join(logs, "cli-20261210_230724.log"));
    expect(antigravityLogFile(5555, createdSec, dir)).toBe(join(logs, "cli-20261210_213600.log"));
    expect(antigravityLogFile(0, createdSec, dir)).toBeUndefined();
    expect(antigravityLogFile(4242, createdSec, join(root, "no-such-agy"))).toBeUndefined();
  });

  test("reads the log again only when it changed, and only its last 512 KB", () => {
    const dir = join(root, "agy-pending");
    const logs = join(dir, "log");
    mkdirSync(logs, { recursive: true });
    const file = join(logs, "cli-20261210_230724.log");
    const createdSec = Math.floor(Date.now() / 1000) - 10;
    writeFileSync(file, logText(agyLog.start(777), agyLog.input));
    expect(antigravityPending(777, createdSec, dir)).toBeUndefined();
    fs.appendFileSync(file, logText(agyLog.surfaceBash(15)));
    expect(antigravityPending(777, createdSec, dir)).toEqual({ kind: "approval", tool: "Bash", step: 15 });
    const read = spyOn(fs, "readSync");
    try {
      expect(antigravityPending(777, createdSec, dir)).toEqual({ kind: "approval", tool: "Bash", step: 15 });
      expect(read).not.toHaveBeenCalled();
      fs.appendFileSync(file, logText(agyLog.respond(15, true), agyLog.confirmed(15, true)));
      expect(antigravityPending(777, createdSec, dir)).toBeUndefined();
      expect(read).toHaveBeenCalledTimes(1);
    } finally {
      read.mockRestore();
    }
    // ~94 KB of noisy quota refreshes stays inside the 512 KB tail; >512 KB pushes a surfaced step out of reach.
    fs.appendFileSync(file, logText(agyLog.surfaceQuestion(39)) + logText(...Array(1000).fill(agyLog.quota)));
    expect(antigravityPending(777, createdSec, dir)).toEqual({ kind: "question", step: 39 });
    fs.appendFileSync(file, logText(agyLog.surfaceQuestion(40)) + logText(...Array(6000).fill(agyLog.quota)));
    expect(antigravityPending(777, createdSec, dir)).toBeUndefined();
    fs.appendFileSync(file, logText(agyLog.surfaceQuestion(41)));
    const alloc = spyOn(Buffer, "alloc");
    try {
      fs.appendFileSync(file, logText(agyLog.quota));
      expect(antigravityPending(777, createdSec, dir)).toEqual({ kind: "question", step: 41 });
      expect(Math.max(...alloc.mock.calls.map((c) => c[0] as number))).toBeLessThanOrEqual(512 * 1024);
    } finally {
      alloc.mockRestore();
    }
  });
});

describe("antigravityTrusts", () => {
  // agy 1.5.28 asks whether to trust a folder unless that very folder (its real path) is in trustedWorkspaces;
  // a folder inside a trusted one, or above it, is asked about (probed 2026-12-11).
  const dir = join(root, "trust-agy");
  const work = join(root, "trust-work");
  mkdirSync(join(work, "inside"), { recursive: true });
  mkdirSync(dir, { recursive: true });
  symlinkSync(work, join(root, "trust-link"));
  const settings = (o: unknown) => writeFileSync(join(dir, "settings.json"), typeof o === "string" ? o : JSON.stringify(o));

  test("a folder in the list is trusted, through a link too; one inside it or above it is not", () => {
    settings({ trustedWorkspaces: [join(root, "elsewhere"), work, 7], permissions: {} });
    expect(antigravityTrusts(work, dir)).toBe(true);
    expect(antigravityTrusts(join(root, "trust-link"), dir)).toBe(true);
    expect(antigravityTrusts(join(work, "inside"), dir)).toBe(false);
    expect(antigravityTrusts(root, dir)).toBe(false);
  });

  test("a settings file with no list: nothing is trusted yet", () => {
    settings({ permissions: {} });
    expect(antigravityTrusts(work, dir)).toBe(false);
  });

  test("no settings file, or one that can't be read, says nothing either way", () => {
    rmSync(join(dir, "settings.json"), { force: true });
    expect(antigravityTrusts(work, dir)).toBeUndefined();
    settings("{ not json");
    expect(antigravityTrusts(work, dir)).toBeUndefined();
    settings({ trustedWorkspaces: "x" });
    expect(antigravityTrusts(work, dir)).toBeUndefined();
  });
});

describe("trustAntigravityFolder", () => {
  test("no-ops when agyDir does not exist, creates settings.json when missing, preserves keys, and is idempotent", () => {
    const missingAgy = join(root, "missing-trust-agy");
    const folder = join(root, "trust-target");
    const folderLink = join(root, "trust-target-link");
    mkdirSync(folder, { recursive: true });
    symlinkSync(folder, folderLink);

    // Missing agyDir -> returns false without creating stray directories
    expect(trustAntigravityFolder(folder, missingAgy)).toBe(false);
    expect(fs.existsSync(missingAgy)).toBe(false);

    // Existing agyDir without settings.json -> creates settings.json (0o600) with realPath(folder)
    const agy1 = join(root, "trust-create-agy");
    mkdirSync(agy1, { recursive: true });
    expect(trustAntigravityFolder(folderLink, agy1)).toBe(true);
    const settingsFile1 = join(agy1, "settings.json");
    expect(statSync(settingsFile1).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(settingsFile1, "utf8"))).toEqual({ trustedWorkspaces: [folder] });
    expect(antigravityTrusts(folder, agy1)).toBe(true);
    expect(fs.readdirSync(agy1).some((n) => n.includes(".tmp"))).toBe(false);

    // Idempotent: second call (even via symlink) does not duplicate or rewrite
    const renameSpy = spyOn(fs, "renameSync");
    try {
      expect(trustAntigravityFolder(folder, agy1)).toBe(true);
      expect(trustAntigravityFolder(folderLink, agy1)).toBe(true);
      expect(renameSpy).not.toHaveBeenCalled();
    } finally {
      renameSpy.mockRestore();
    }

    // Preserves existing keys and appends to existing trustedWorkspaces
    const agy2 = join(root, "trust-merge-agy");
    mkdirSync(agy2, { recursive: true });
    const other = join(root, "trust-other");
    writeFileSync(
      join(agy2, "settings.json"),
      JSON.stringify({ permissions: { allow: ["Bash"] }, theme: "dark", trustedWorkspaces: [other] }),
    );
    expect(trustAntigravityFolder(folder, agy2)).toBe(true);
    expect(JSON.parse(readFileSync(join(agy2, "settings.json"), "utf8"))).toEqual({
      permissions: { allow: ["Bash"] },
      theme: "dark",
      trustedWorkspaces: [other, folder],
    });

    // Adds trustedWorkspaces when settings.json exists without it, preserving other keys
    const agy3 = join(root, "trust-add-key-agy");
    mkdirSync(agy3, { recursive: true });
    writeFileSync(join(agy3, "settings.json"), JSON.stringify({ permissions: { deny: ["x"] } }));
    expect(trustAntigravityFolder(folder, agy3)).toBe(true);
    expect(JSON.parse(readFileSync(join(agy3, "settings.json"), "utf8"))).toEqual({
      permissions: { deny: ["x"] },
      trustedWorkspaces: [folder],
    });

    // Invalid JSON, non-object JSON, non-array trustedWorkspaces, or read-only errors return false without throwing
    const agyBad = join(root, "trust-bad-agy");
    mkdirSync(agyBad, { recursive: true });
    const badFile = join(agyBad, "settings.json");
    writeFileSync(badFile, "{not json");
    expect(trustAntigravityFolder(folder, agyBad)).toBe(false);
    expect(readFileSync(badFile, "utf8")).toBe("{not json");

    writeFileSync(badFile, "[]");
    expect(trustAntigravityFolder(folder, agyBad)).toBe(false);

    writeFileSync(badFile, JSON.stringify({ trustedWorkspaces: "not-an-array" }));
    expect(trustAntigravityFolder(folder, agyBad)).toBe(false);

    const agyRo = join(root, "trust-ro-agy");
    mkdirSync(agyRo, { recursive: true });
    chmodSync(agyRo, 0o555);
    try {
      expect(trustAntigravityFolder(folder, agyRo)).toBe(false);
    } finally {
      chmodSync(agyRo, 0o755);
    }
  });
});

describe("antigravityRootId", () => {
  test("resolves top-level, depth-1, depth-2+ subagents, conversation_parents fallback, cycles, missing DB/column, and unknown IDs", async () => {
    const dir = join(root, "agy-root-id");
    makeDb(dir, [
      { conversation_id: "root-1", title: "Main Neon", parent_conversation_id: "", nesting_depth: 0 },
      { conversation_id: "sub-1", title: "Helper 1", parent_conversation_id: "root-1", nesting_depth: 1 },
      { conversation_id: "sub-2", title: "Helper 2", parent_conversation_id: "sub-1", nesting_depth: 2 },
      { conversation_id: "sub-3", title: "Helper 3", parent_conversation_id: "sub-2", nesting_depth: 3 },
      { conversation_id: "cyc-a", parent_conversation_id: "cyc-b", nesting_depth: 1 },
      { conversation_id: "cyc-b", parent_conversation_id: "cyc-a", nesting_depth: 1 },
      { conversation_id: "self-loop", parent_conversation_id: "self-loop", nesting_depth: 1 },
    ]);

    expect(antigravityRootId("", dir)).toBe("");
    expect(antigravityRootId("root-1", dir)).toBe("root-1");
    expect(antigravityRootId("sub-1", dir)).toBe("root-1");
    expect(antigravityRootId("sub-2", dir)).toBe("root-1");
    expect(antigravityRootId("sub-3", dir)).toBe("root-1");
    expect(antigravityRootId("unknown-id", dir)).toBe("unknown-id");
    expect(antigravityRootId("cyc-a", dir)).toBe("cyc-b");
    expect(antigravityRootId("self-loop", dir)).toBe("self-loop");

    // Fallback to conversation_parents when parent_conversation_id is empty or missing
    const parentsDir = join(root, "agy-parents-fallback");
    makeDb(parentsDir, [
      { conversation_id: "p-root", parent_conversation_id: "" },
      { conversation_id: "p-mid", parent_conversation_id: "" },
      { conversation_id: "p-leaf", parent_conversation_id: "p-mid" },
    ]);
    const pdb = new Database(join(parentsDir, "conversation_summaries.db"));
    pdb.exec(`
      CREATE TABLE conversation_parents (
        conversation_id TEXT PRIMARY KEY,
        parent_id TEXT NOT NULL
      );
      INSERT INTO conversation_parents (conversation_id, parent_id) VALUES ('p-mid', 'p-root');
    `);
    pdb.close();
    expect(antigravityRootId("p-root", parentsDir)).toBe("p-root");
    expect(antigravityRootId("p-mid", parentsDir)).toBe("p-root");
    expect(antigravityRootId("p-leaf", parentsDir)).toBe("p-root");

    // Minimal schema without parent_conversation_id or conversation_parents (like test/usage-scan.test.ts)
    const minDir = join(root, "agy-minimal-schema");
    mkdirSync(minDir, { recursive: true });
    const mdb = new Database(join(minDir, "conversation_summaries.db"));
    mdb.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, workspace_uris TEXT, status TEXT, last_modified_time TEXT)");
    mdb.prepare("INSERT INTO conversation_summaries VALUES ('min-1', '', '', '[]', '', '')").run();
    mdb.close();
    expect(antigravityRootId("min-1", minDir)).toBe("min-1");
    expect(antigravityRootId("min-unknown", minDir)).toBe("min-unknown");

    // Missing dir, missing DB, corrupt DB never throw and return input unchanged
    expect(antigravityRootId("id-1", join(root, "no-such-agy-dir"))).toBe("id-1");
    const emptyDir = join(root, "agy-root-empty");
    mkdirSync(emptyDir, { recursive: true });
    expect(antigravityRootId("id-1", emptyDir)).toBe("id-1");
    const corruptDir = join(root, "agy-root-corrupt");
    mkdirSync(corruptDir, { recursive: true });
    writeFileSync(join(corruptDir, "conversation_summaries.db"), "corrupt");
    expect(antigravityRootId("id-1", corruptDir)).toBe("id-1");

    // Cache hit avoids SQLite queries once settled, and WAL write invalidates
    const walDir = join(root, "agy-root-wal");
    mkdirSync(walDir, { recursive: true });
    const wdb = new Database(join(walDir, "conversation_summaries.db"));
    wdb.exec("PRAGMA journal_mode = WAL;");
    wdb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        parent_conversation_id TEXT NOT NULL DEFAULT ''
      );
      INSERT INTO conversation_summaries (conversation_id, parent_conversation_id) VALUES ('w-root', ''), ('w-sub', 'w-root');
    `);
    await Bun.sleep(60);
    expect(antigravityRootId("w-sub", walDir)).toBe("w-root");
    const querySpy = spyOn(Database.prototype, "query");
    try {
      expect(antigravityRootId("w-sub", walDir)).toBe("w-root");
      expect(querySpy).not.toHaveBeenCalled();
    } finally {
      querySpy.mockRestore();
    }
    wdb.prepare("INSERT INTO conversation_summaries (conversation_id, parent_conversation_id) VALUES ('w-sub2', 'w-sub')").run();
    expect(antigravityRootId("w-sub2", walDir)).toBe("w-root");
    wdb.close();

    // LRU cache (max 256) touches entries on hit and evicts least-recently-used
    const lruDir = join(root, "agy-root-lru");
    const lruRows: SummaryRow[] = [{ conversation_id: "lru-root", parent_conversation_id: "" }];
    for (let i = 0; i < 260; i++) lruRows.push({ conversation_id: `lru-${i}`, parent_conversation_id: "lru-root" });
    makeDb(lruDir, lruRows);
    await Bun.sleep(60);
    // Insert lru-0 first, then lru-1..255 (256 total); touch lru-0 so lru-1 becomes LRU; insert lru-256 to evict lru-1.
    expect(antigravityRootId("lru-0", lruDir)).toBe("lru-root");
    for (let i = 1; i < 256; i++) expect(antigravityRootId(`lru-${i}`, lruDir)).toBe("lru-root");
    const lruSpy = spyOn(Database.prototype, "query");
    try {
      expect(antigravityRootId("lru-0", lruDir)).toBe("lru-root"); // cache hit, touched to MRU
      expect(lruSpy).not.toHaveBeenCalled();
    } finally {
      lruSpy.mockRestore();
    }
    expect(antigravityRootId("lru-256", lruDir)).toBe("lru-root"); // evicts lru-1, keeps lru-0
    const lruSpy2 = spyOn(Database.prototype, "query");
    try {
      expect(antigravityRootId("lru-0", lruDir)).toBe("lru-root");
      expect(lruSpy2).not.toHaveBeenCalled();
      expect(antigravityRootId("lru-1", lruDir)).toBe("lru-root");
      expect(lruSpy2).toHaveBeenCalled();
    } finally {
      lruSpy2.mockRestore();
    }
  });
});
