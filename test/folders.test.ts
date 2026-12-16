import { afterAll, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { conversations, firstCwd, firstModel, projectFolderName, recentActivity, recentFolders, resumedAntigravityKind, resumedKind, tempRoots } from "../src/folders";
import type { Custom } from "../src/kinds";

// A temp CLAUDE_CONFIG_DIR with three project folders, plus the work folders they point at.
const root = realpathSync(mkdtempSync(join(tmpdir(), "blimp-folders-")));
const claude = join(root, "claude");
const noAgy = join(root, "no-agy");
const noCodex = join(root, "no-codex");
const noChannels = join(root, "no-channels.json");
const web = join(root, "work", "my.web");
const api = join(root, "work", "api");
mkdirSync(web, { recursive: true });
mkdirSync(api, { recursive: true });
afterAll(() => rmSync(root, { recursive: true, force: true }));

const line = (o: object) => JSON.stringify(o) + "\n";
function transcript(dir: string, id: string, mtimeSec: number, lines: string) {
  const folder = join(claude, "projects", projectFolderName(dir));
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, `${id}.jsonl`), lines);
  utimesSync(join(folder, `${id}.jsonl`), mtimeSec, mtimeSec);
}

const summary = line({ type: "summary", summary: "x" }); // no cwd on the first line, like real transcripts
transcript(web, "11111111-1111-1111-1111-111111111111", 1000, summary + line({ type: "user", cwd: web, message: { content: "old web" } }));
transcript(web, "22222222-2222-2222-2222-222222222222", 3000, line({ type: "user", cwd: web, message: { content: "newer web" } }) + line({ type: "custom-title", customTitle: "Web v2" }));
transcript(api, "33333333-3333-3333-3333-333333333333", 2000, line({ type: "user", cwd: api, message: { content: "api work" } }));
transcript(join(root, "gone"), "44444444-4444-4444-4444-444444444444", 4000, line({ type: "user", cwd: join(root, "gone") }));

test("projectFolderName turns every non-alphanumeric char into -", () => {
  expect(projectFolderName("/Users/max/my.web_app")).toBe("-Users-max-my-web-app");
});

test("recentFolders: newest first, only folders that still exist", () => {
  // These folders are in the system's temporary folder, which recentFolders leaves out by default.
  expect(recentFolders(claude, [], new Set(), [], noAgy)).toEqual([
    { dir: web, lastUsed: 3_000_000 },
    { dir: api, lastUsed: 2_000_000 },
  ]);
});

test("recentFolders: none in or under a temporary folder", () => {
  expect(recentFolders(claude, [api], new Set(), [], noAgy)).toEqual([{ dir: web, lastUsed: 3_000_000 }]);
  expect(recentFolders(claude, [join(root, "work")], new Set(), [], noAgy)).toEqual([]);
  // A folder whose name only starts the same isn't under it.
  expect(recentFolders(claude, [join(root, "work", "ap")], new Set(), [], noAgy).map((f) => f.dir)).toEqual([web, api]);
  expect(recentFolders(claude, undefined, undefined, undefined, noAgy).map((f) => f.dir)).toEqual([]);
  expect(tempRoots()).toContain("/tmp");
});

test("recentFolders: none you hid, left out before the list is cut to 30", () => {
  expect(recentFolders(claude, [], new Set([web]), [], noAgy)).toEqual([{ dir: api, lastUsed: 2_000_000 }]);
});

test("recentFolders: none that only a script ran Claude in; a script's run doesn't move a folder up", () => {
  const c = join(root, "claude-scripted");
  const scripted = join(root, "work", "reviewer");
  const both = join(root, "work", "both");
  for (const d of [scripted, both]) mkdirSync(d, { recursive: true });
  const t = (dir: string, id: string, mtimeSec: number, entrypoint: string) => {
    const folder = join(c, "projects", projectFolderName(dir));
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${id}.jsonl`), line({ type: "user", entrypoint, cwd: dir }));
    utimesSync(join(folder, `${id}.jsonl`), mtimeSec, mtimeSec);
  };
  t(scripted, "a", 5000, "sdk-cli"); // claude -p
  t(both, "b", 1000, "cli");
  t(both, "c", 4000, "sdk-cli");
  expect(recentFolders(c, [], new Set(), [], noAgy)).toEqual([{ dir: both, lastUsed: 1_000_000 }]);
  // You opened it: it's listed, from when you opened it.
  expect(recentFolders(c, [], new Set(), [{ dir: scripted, at: 500 }], noAgy)).toEqual([
    { dir: both, lastUsed: 1_000_000 },
    { dir: scripted, lastUsed: 500 },
  ]);
});

test("recentFolders: a folder you opened counts from when you opened it, unless hidden or gone, even in a temporary folder", () => {
  const fresh = join(root, "work", "fresh");
  mkdirSync(fresh, { recursive: true });
  // fresh has no transcript; api's (2000 s) is older than its open, web's (3000 s) newer.
  const opened = [
    { dir: fresh, at: 2_500_000 },
    { dir: api, at: 2_600_000 },
    { dir: web, at: 1_000 },
    { dir: join(root, "gone"), at: 5_000_000 },
  ];
  expect(recentFolders(claude, [], new Set(), opened, noAgy)).toEqual([
    { dir: web, lastUsed: 3_000_000 },
    { dir: api, lastUsed: 2_600_000 },
    { dir: fresh, lastUsed: 2_500_000 },
  ]);
  expect(recentFolders(claude, [], new Set([fresh]), opened, noAgy).map((f) => f.dir)).toEqual([web, api]);
  // You picked them: a temporary folder leaves out only their transcripts.
  expect(recentFolders(claude, [root], new Set(), opened, noAgy)).toEqual([
    { dir: api, lastUsed: 2_600_000 },
    { dir: fresh, lastUsed: 2_500_000 },
    { dir: web, lastUsed: 1_000 },
  ]);
});

test("recentFolders: the list is cut to 30 after the opened folders join it", () => {
  const many = Array.from({ length: 35 }, (_, i) => {
    const d = join(root, "many", `f${i}`);
    mkdirSync(d, { recursive: true });
    return { dir: d, at: 10_000_000 + i };
  });
  const list = recentFolders(claude, [], new Set(), many, noAgy);
  expect(list).toHaveLength(30);
  expect(list[0]).toEqual({ dir: join(root, "many", "f34"), lastUsed: 10_000_034 });
  expect(list.map((f) => f.dir)).not.toContain(web);
});

test("recentFolders: a folder in a worktree Claude made counts as the folder it's in", () => {
  const c = join(root, "claude-worktrees");
  const repo = join(root, "work", "wt-repo");
  const wt = join(repo, ".claude", "worktrees", "t1");
  mkdirSync(join(wt, "src"), { recursive: true });
  const t = (dir: string, id: string, mtimeSec: number) => {
    const folder = join(c, "projects", projectFolderName(dir));
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${id}.jsonl`), line({ type: "user", cwd: dir, message: { content: "hi" } }));
    utimesSync(join(folder, `${id}.jsonl`), mtimeSec, mtimeSec);
  };
  t(repo, "a1a1a1a1-1111-1111-1111-111111111111", 1000);
  t(wt, "b2b2b2b2-2222-2222-2222-222222222222", 3000);
  t(join(wt, "src"), "c3c3c3c3-3333-3333-3333-333333333333", 2000);
  expect(recentFolders(c, [], new Set(), [], noAgy)).toEqual([{ dir: repo, lastUsed: 3_000_000 }]);
  expect(recentFolders(c, [], new Set([repo]), [], noAgy)).toEqual([]);
});

test("conversations: the folder's transcripts, newest first, with titles", () => {
  expect(conversations(web, claude, {}, { since: 0, seen: {} }, {}, noAgy, {}, undefined, noCodex, noChannels)).toEqual([
    { sessionId: "22222222-2222-2222-2222-222222222222", title: "Web v2", updatedAt: 3_000_000, replyCount: 0, openingPrompt: "newer web", unread: false, harness: "claude", pill: { harness: "claude", text: "Claude" }, channelId: "general" },
    { sessionId: "11111111-1111-1111-1111-111111111111", title: "old web", updatedAt: 1_000_000, replyCount: 0, openingPrompt: "old web", unread: false, harness: "claude", pill: { harness: "claude", text: "Claude" }, channelId: "general" },
  ]);
  expect(conversations(join(root, "nothing-here"), claude, {}, { since: 0, seen: {} }, {}, noAgy, {}, undefined, noCodex, noChannels)).toEqual([]);
});

test("conversations: a path through a symlink finds the real folder's transcripts", () => {
  // Like /home/u -> /Users/u: the app may hold the symlinked path, Claude names folders after the real one.
  symlinkSync(join(root, "work"), join(root, "link"));
  expect(conversations(join(root, "link", "my.web"), claude, {}, { since: 0, seen: {} }, {}, noAgy, {}, undefined, noCodex, noChannels)).toEqual(conversations(web, claude, {}, { since: 0, seen: {} }, {}, noAgy, {}, undefined, noCodex, noChannels));
  expect(conversations(join(root, "link", "my.web"), claude, {}, { since: 0, seen: {} }, {}, noAgy, {}, undefined, noCodex, noChannels)).toHaveLength(2);
});

test("firstCwd looks only at the first lines, and copes with huge ones", () => {
  const f = join(root, "big.jsonl");
  writeFileSync(f, line({ type: "x", blob: "é".repeat(200_000) }) + line({ cwd: "/a/b" }));
  expect(firstCwd(f)).toBe("/a/b");
  writeFileSync(f, line({ type: "x" }).repeat(50) + line({ cwd: "/late" }));
  expect(firstCwd(f)).toBeUndefined();
});

test("resumedKind: a conversation resumes in the kind it started on", () => {
  const said = (model: string, extra = {}) => line({ type: "assistant", ...extra, message: { role: "assistant", model, content: [{ type: "text", text: "hi" }] } });
  const glm = "55555555-5555-5555-5555-555555555555";
  transcript(api, glm, 5000, line({ type: "user", cwd: api, message: { content: "on glm" } }) + said("GLM-5.3-Flash", { isSidechain: true }) + said("GLM-5.3") + line({ type: "system" }));
  expect(resumedKind(api, glm, claude)).toBe("claude-glm");
  // A model blimp's GLM kind was set to (kinds.json glm.model) counts too
  const custom = "66666666-6666-6666-6666-666666666666";
  transcript(api, custom, 5000, said("my-zai-model"));
  expect(resumedKind(api, custom, claude, { model: "my-zai-model" })).toBe("claude-glm");
  // Started on GLM, then resumed in Claude Code by mistake: still GLM
  const mixed = "99999999-9999-9999-9999-999999999999";
  transcript(api, mixed, 5000, said("GLM-5.3") + said("claude-opus-5-5"));
  expect(resumedKind(api, mixed, claude)).toBe("claude-glm");
  // No reply yet: the first main-thread request says which model
  const asked = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
  transcript(api, asked, 5000, line({ type: "api-request", querySource: "sdk", params: { model: "claude-haiku-4-5" } }) + line({ type: "api-request", querySource: "repl_main_thread", params: { model: "GLM-5.3" } }));
  expect(resumedKind(api, asked, claude)).toBe("claude-glm");
  // Claude's own models (a side task on GLM-Flash doesn't count), and anything unknown: Claude Code, as before
  const opus = "77777777-7777-7777-7777-777777777777";
  transcript(api, opus, 5000, said("GLM-5.3-Flash", { isSidechain: true }) + said("claude-opus-5-5") + said("GLM-5.3"));
  expect(resumedKind(api, opus, claude)).toBe("claude");
  expect(resumedKind(api, "33333333-3333-3333-3333-333333333333", claude)).toBe("claude");
  expect(resumedKind(api, "88888888-8888-8888-8888-888888888888", claude)).toBe("claude");
});

function makeAgyDb(agyDir: string, rows: { id: string; title?: string; preview?: string; dirs: string[]; updatedAt: string; model?: string; killed?: number; depth?: number }[]) {
  mkdirSync(agyDir, { recursive: true });
  const db = new Database(join(agyDir, "conversation_summaries.db"));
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
    INSERT INTO conversation_summaries (conversation_id, title, preview, workspace_uris, last_modified_time, nesting_depth, killed)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);
  for (const r of rows) {
    stmt.run(r.id, r.title ?? "", r.preview ?? "", JSON.stringify(r.dirs.map((d) => `file://${d}`)), r.updatedAt, r.depth ?? 0, r.killed ?? 0);
    if (r.model) {
      const logs = join(agyDir, "brain", r.id, ".system_generated", "logs");
      mkdirSync(logs, { recursive: true });
      writeFileSync(join(logs, "transcript.jsonl"), JSON.stringify({ type: "PLANNER_RESPONSE", model: r.model }) + "\n");
    }
  }
  db.close();
}

test("conversations merges Claude and Antigravity sorted newest first with harness, model, pill, marker, and max 50", () => {
  const projDir = join(root, "work", "unified");
  mkdirSync(projDir, { recursive: true });
  const cDir = join(root, "claude-unified");
  const agyDir = join(root, "agy-unified");

  const cOpus = "10000000-0000-0000-0000-000000000001";
  const cGlm = "10000000-0000-0000-0000-000000000002";
  const agyNeon = "20000000-0000-0000-0000-000000000001";
  const agyPlain = "20000000-0000-0000-0000-000000000002";

  const writeC = (id: string, sec: number, title: string, model: string) => {
    const folder = join(cDir, "projects", projectFolderName(projDir));
    mkdirSync(folder, { recursive: true });
    const f = join(folder, `${id}.jsonl`);
    writeFileSync(f, line({ type: "user", cwd: projDir, message: { content: title } }) + line({ type: "assistant", message: { role: "assistant", model, content: [{ type: "text", text: "ok" }] } }));
    utimesSync(f, sec, sec);
  };

  // Create 30 Claude + 30 Antigravity conversations to verify merge + cap at 50
  const agyRows = [];
  const baseSec = 2_000_000;
  for (let i = 0; i < 29; i++) {
    writeC(`10000000-0000-0000-0001-${String(i).padStart(12, "0")}`, baseSec + i * 2, `C ${i}`, "claude-sonnet-4-5");
    agyRows.push({
      id: `20000000-0000-0000-0001-${String(i).padStart(12, "0")}`,
      title: `A ${i}`,
      dirs: [projDir],
      updatedAt: new Date((baseSec + i * 2 + 1) * 1000).toISOString(),
      model: "gemini-3-flash",
    });
  }
  writeC(cOpus, baseSec + 100, "Claude Opus work", "claude-opus-5-5");
  writeC(cGlm, baseSec + 300, "GLM work", "GLM-5.3");
  agyRows.push(
    { id: agyNeon, title: "Agy Neon work", dirs: [projDir], updatedAt: new Date((baseSec + 200) * 1000).toISOString(), model: "gemini-4-neon-high" },
    { id: agyPlain, title: "Agy Plain work", dirs: [projDir], updatedAt: new Date((baseSec + 400) * 1000).toISOString() },
  );
  makeAgyDb(agyDir, agyRows);

  const markers = {
    [cGlm]: { kind: "color" as const, value: "blue" as const, at: 1 },
    [agyNeon]: { kind: "icon" as const, value: "rocket" as const, at: 2 },
  };

  const merged = conversations(projDir, cDir, {}, { since: 0, seen: {} }, {}, agyDir, markers, undefined, noCodex, noChannels);
  expect(merged).toHaveLength(50);
  expect(merged.slice(0, 4)).toEqual([
    { sessionId: agyPlain, title: "Agy Plain work", updatedAt: (baseSec + 400) * 1000, unread: false, harness: "antigravity", pill: { harness: "antigravity", text: "AGY" }, channelId: "general" },
    { sessionId: cGlm, title: "GLM work", updatedAt: (baseSec + 300) * 1000, replyCount: 1, openingPrompt: "GLM work", unread: false, harness: "glm", model: "GLM-5.3", pill: { harness: "glm", text: "GLM 5.3" }, marker: { kind: "color", value: "blue" }, channelId: "general" },
    { sessionId: agyNeon, title: "Agy Neon work", updatedAt: (baseSec + 200) * 1000, unread: false, harness: "antigravity", model: "gemini-4-neon-high", pill: { harness: "antigravity", text: "AGY · Neon" }, marker: { kind: "icon", value: "rocket" }, channelId: "general" },
    { sessionId: cOpus, title: "Claude Opus work", updatedAt: (baseSec + 100) * 1000, replyCount: 1, openingPrompt: "Claude Opus work", unread: false, harness: "claude", model: "claude-opus-5-5", pill: { harness: "claude", text: "Claude · Opus" }, channelId: "general" },
  ]);
});

test("firstModel caches by (file, mtimeMs, size) and invalidates when modified", () => {
  const f = join(root, "cached-model.jsonl");
  writeFileSync(f, line({ type: "assistant", message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "hi" }] } }));
  const spy = spyOn(fs, "openSync");
  try {
    expect(firstModel(f)).toBe("claude-opus-5-5");
    const callsAfterFirst = spy.mock.calls.length;
    expect(firstModel(f)).toBe("claude-opus-5-5");
    expect(spy.mock.calls.length).toBe(callsAfterFirst);

    writeFileSync(f, line({ type: "assistant", message: { role: "assistant", model: "GLM-5.3", content: [{ type: "text", text: "changed" }] } }));
    expect(firstModel(f)).toBe("GLM-5.3");
    expect(spy.mock.calls.length).toBeGreaterThan(callsAfterFirst);
  } finally {
    spy.mockRestore();
  }
});

test("recentFolders includes Antigravity-only workspace folders and excludes temp and hidden folders", () => {
  const agyOnly = join(root, "work", "agy-only");
  const agyHidden = join(root, "work", "agy-hidden");
  const agyTemp = join(root, "scratch", "tmp-agy");
  for (const d of [agyOnly, agyHidden, agyTemp]) mkdirSync(d, { recursive: true });
  const agyDir = join(root, "agy-recent");
  makeAgyDb(agyDir, [
    { id: "a1", title: "Only agy", dirs: [agyOnly], updatedAt: new Date(10_000_000).toISOString() },
    { id: "a2", title: "Hidden agy", dirs: [agyHidden], updatedAt: new Date(11_000_000).toISOString() },
    { id: "a3", title: "Temp agy", dirs: [agyTemp], updatedAt: new Date(12_000_000).toISOString() },
    { id: "a4", title: "Newer api via agy", dirs: [api], updatedAt: new Date(9_000_000).toISOString() },
  ]);

  expect(recentFolders(claude, [join(root, "scratch")], new Set([agyHidden]), [], agyDir)).toEqual([
    { dir: agyOnly, lastUsed: 10_000_000 },
    { dir: api, lastUsed: 9_000_000 },
    { dir: web, lastUsed: 3_000_000 },
  ]);
});

test("resumedAntigravityKind matches custom Antigravity kind by --model and falls back to antigravity", () => {
  const agyDir = join(root, "agy-resume");
  const neonId = "30000000-0000-0000-0000-000000000001";
  const proId = "30000000-0000-0000-0000-000000000002";
  const noneId = "30000000-0000-0000-0000-000000000003";
  makeAgyDb(agyDir, [
    { id: neonId, title: "Neon", dirs: [web], updatedAt: new Date(1000).toISOString(), model: "gemini-4-neon-high" },
    { id: proId, title: "Pro", dirs: [web], updatedAt: new Date(1000).toISOString(), model: "gemini-4-pro" },
    { id: noneId, title: "No model", dirs: [web], updatedAt: new Date(1000).toISOString() },
  ]);
  const custom: Custom[] = [
    { id: "other-tool", label: "Other", command: ["other", "--model", "gemini-4-neon-high"], env: {} },
    { id: "gemini-neon", label: "Gemini Neon", command: ["/Users/mbeato/.local/bin/agy", "--model", "gemini-4-neon-high"], env: {} },
  ];
  expect(resumedAntigravityKind(neonId, custom, agyDir)).toBe("gemini-neon");
  expect(resumedAntigravityKind(proId, custom, agyDir)).toBe("antigravity");
  expect(resumedAntigravityKind(noneId, custom, agyDir)).toBe("antigravity");
  expect(resumedAntigravityKind("40000000-0000-0000-0000-000000000000", custom, agyDir)).toBe("antigravity");
});

test("recentFolders excludes any folder under coordinatorsRoot()", () => {
  const c = join(root, "claude-coords");
  const blimp = join(root, "blimp-home");
  const coordFolder = join(blimp, "coordinators", "abc123def456", "general");
  const coordChild = join(coordFolder, "sub");
  const sibling = join(blimp, "coordinators-other");
  for (const d of [coordChild, sibling]) mkdirSync(d, { recursive: true });
  const writeT = (dir: string, id: string, mtimeSec: number) => {
    const folder = join(c, "projects", projectFolderName(dir));
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `${id}.jsonl`), line({ type: "user", cwd: dir, message: { content: "hi" } }));
    utimesSync(join(folder, `${id}.jsonl`), mtimeSec, mtimeSec);
  };
  writeT(coordFolder, "c1", 5000);
  writeT(coordChild, "c2", 6000);
  writeT(sibling, "c3", 4000);

  const prevSock = process.env.BLIMPD_SOCKET;
  process.env.BLIMPD_SOCKET = join(blimp, "blimpd.sock");
  try {
    expect(recentFolders(c, [], new Set(), [{ dir: coordFolder, at: 7_000_000 }], noAgy)).toEqual([
      { dir: sibling, lastUsed: 4_000_000 },
    ]);
  } finally {
    if (prevSock === undefined) delete process.env.BLIMPD_SOCKET;
    else process.env.BLIMPD_SOCKET = prevSock;
  }
});

test("recentActivity merges conversations across workspaces newest first, respects limit/exclusions, and includes channel/extra dirs", () => {
  const actRoot = join(root, "act-suite");
  const c = join(actRoot, "claude");
  const wsA = join(actRoot, "alpha");
  const wsB = join(actRoot, "beta");
  const wsHidden = join(actRoot, "hidden-ws");
  const wsCoord = join(actRoot, "coords", "abc", "general");
  const wsExtra = join(actRoot, "extra-live");
  for (const d of [wsA, wsB, wsHidden, wsCoord, wsExtra]) mkdirSync(d, { recursive: true });

  const writeT = (dir: string, id: string, mtimeSec: number, title: string, prompt: string) => {
    const folder = join(c, "projects", projectFolderName(dir));
    mkdirSync(folder, { recursive: true });
    writeFileSync(
      join(folder, `${id}.jsonl`),
      line({ type: "user", cwd: dir, message: { content: prompt } }) +
        line({ type: "custom-title", customTitle: title }),
    );
    utimesSync(join(folder, `${id}.jsonl`), mtimeSec, mtimeSec);
  };

  writeT(wsA, "10000000-0000-4000-8000-000000000001", 1000, "Alpha Old", "alpha old prompt");
  writeT(wsA, "10000000-0000-4000-8000-000000000002", 5000, "Alpha New", "alpha new prompt");
  writeT(wsB, "20000000-0000-4000-8000-000000000001", 3000, "Beta Mid", "beta mid prompt");
  writeT(wsHidden, "30000000-0000-4000-8000-000000000001", 9000, "Hidden Top", "should not show");
  writeT(wsCoord, "40000000-0000-4000-8000-000000000001", 8000, "Coord Top", "should not show");

  const chFile = join(actRoot, "channels.json");
  writeFileSync(
    chFile,
    JSON.stringify({
      workspaces: {
        [wsB]: { channels: [{ id: "ch_11111111", name: "bugs", createdAt: 1 }] },
      },
      bindings: {
        "20000000-0000-4000-8000-000000000001": { workspace: wsB, channelId: "ch_11111111", updatedAt: 3_000_000 },
      },
    }),
  );

  const res = recentActivity({
    limit: 2,
    claudeDir: c,
    temp: [],
    hidden: new Set([wsHidden]),
    opened: [],
    agyDir: noAgy,
    cxDir: noCodex,
    skip: [join(actRoot, "coords")],
    chFile,
    extraDirs: [wsExtra],
    names: {},
    seen: {},
    notes: {},
    markers: {},
    kinds: { kinds: [], glm: {} },
  });

  expect(res.items.map((x) => [x.workspace, x.title, x.channelId])).toEqual([
    [wsA, "Alpha New", "general"],
    [wsB, "Beta Mid", "ch_11111111"],
  ]);
  expect(res.folders.map((f) => f.dir)).toContain(wsA);
  expect(res.folders.map((f) => f.dir)).toContain(wsB);
  expect(res.folders.map((f) => f.dir)).toContain(wsExtra);
  expect(res.folders.map((f) => f.dir)).not.toContain(wsHidden);
  expect(res.folders.map((f) => f.dir)).not.toContain(wsCoord);
});

test("conversations sets unread for archived Antigravity and Codex conversations when reply is newer than seen", () => {
  const projDir = join(root, "work", "archived-unread");
  mkdirSync(projDir, { recursive: true });
  const cDir = join(root, "claude-arch-unread");
  const agyDir = join(root, "agy-arch-unread");
  const cxDir = join(root, "codex-arch-unread");
  mkdirSync(cxDir, { recursive: true });

  const agyId = "aaaa0000-0000-4000-8000-000000000001";
  const codexId = "bbbb0000-0000-4000-8000-000000000002";
  const tSince = Date.parse("2026-12-12T09:00:00.000Z");
  const tAgy = Date.parse("2026-12-12T10:00:00.000Z");
  const tCodex = Date.parse("2026-12-12T10:05:00.000Z");

  makeAgyDb(agyDir, [{ id: agyId, title: "Archived Agy", dirs: [projDir], updatedAt: new Date(tAgy).toISOString() }]);
  const agyLogs = join(agyDir, "brain", agyId, ".system_generated", "logs");
  mkdirSync(agyLogs, { recursive: true });
  writeFileSync(
    join(agyLogs, "transcript.jsonl"),
    JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", created_at: new Date(tAgy).toISOString(), content: "agy done" }) + "\n",
  );

  const rolloutDir = join(cxDir, "sessions", "2026", "12", "12");
  mkdirSync(rolloutDir, { recursive: true });
  const rollout = join(rolloutDir, `rollout-2026-12-12-${codexId}.jsonl`);
  writeFileSync(
    rollout,
    JSON.stringify({
      timestamp: new Date(tCodex).toISOString(),
      type: "response_item",
      payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "codex done" }] },
    }) + "\n",
  );
  const cxDb = new Database(join(cxDir, "state_5.sqlite"));
  cxDb.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, title TEXT, model TEXT, updated_at_ms INTEGER)");
  cxDb.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?)").run(codexId, rollout, projDir, "Archived Codex", "gpt-6.2-astra", tCodex);
  cxDb.close();

  // Before seen.json exists (since: Infinity) -> both unread: false
  const absent = conversations(projDir, cDir, {}, { since: Infinity, seen: {} }, {}, agyDir, {}, undefined, cxDir, noChannels);
  expect(absent.find((c) => c.sessionId === agyId)?.unread).toBe(false);
  expect(absent.find((c) => c.sessionId === codexId)?.unread).toBe(false);

  // seen.since before replies -> both unread: true
  const unreadRows = conversations(projDir, cDir, {}, { since: tSince, seen: {} }, {}, agyDir, {}, undefined, cxDir, noChannels);
  expect(unreadRows.find((c) => c.sessionId === agyId)?.unread).toBe(true);
  expect(unreadRows.find((c) => c.sessionId === codexId)?.unread).toBe(true);

  // Marked seen up to reply times -> both unread: false
  const seenRows = conversations(projDir, cDir, {}, { since: tSince, seen: { [agyId]: tAgy, [codexId]: tCodex } }, {}, agyDir, {}, undefined, cxDir, noChannels);
  expect(seenRows.find((c) => c.sessionId === agyId)?.unread).toBe(false);
  expect(seenRows.find((c) => c.sessionId === codexId)?.unread).toBe(false);
});

test("conversations excludes scripted Claude (sdk-cli) helper transcripts while keeping real sessions", () => {
  const projDir = join(root, "work", "no-scripted-claude");
  mkdirSync(projDir, { recursive: true });
  const cDir = join(root, "claude-no-scripted");
  const projFolder = join(cDir, "projects", projectFolderName(projDir));
  mkdirSync(projFolder, { recursive: true });

  const writeTr = (id: string, mtimeSec: number, content: string) => {
    const p = join(projFolder, `${id}.jsonl`);
    writeFileSync(p, content);
    utimesSync(p, mtimeSec, mtimeSec);
  };

  const realCli = "11110000-0000-4000-8000-000000000001";
  const legacyNoEp = "11110000-0000-4000-8000-000000000002";
  const scripted = "11110000-0000-4000-8000-000000000003";
  const scriptedLateLine = "11110000-0000-4000-8000-000000000004";

  writeTr(realCli, 1000, line({ type: "user", entrypoint: "cli", cwd: projDir, message: { role: "user", content: "real interactive session" } }));
  writeTr(legacyNoEp, 2000, line({ type: "user", cwd: projDir, message: { role: "user", content: "older transcript without entrypoint" } }));
  writeTr(scripted, 3000, line({ type: "user", entrypoint: "sdk-cli", cwd: projDir, message: { role: "user", content: "headless helper prompt" } }));
  writeTr(
    scriptedLateLine,
    4000,
    line({ type: "session-owner", sessionId: scriptedLateLine }) +
      line({ type: "attachment", entrypoint: "sdk-cli", cwd: projDir }) +
      line({ type: "user", message: { role: "user", content: "helper with leading metadata" } }),
  );

  const rows = conversations(projDir, cDir, {}, { since: 0, seen: {} }, {}, noAgy, {}, undefined, noCodex, noChannels);
  expect(rows.map((r) => r.sessionId)).toEqual([legacyNoEp, realCli]);
});
