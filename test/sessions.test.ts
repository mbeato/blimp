import { afterAll, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, chmodSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { agyLog, logText } from "./fixtures/agy-log";
import {
  chatable,
  checkZmxDir,
  deriveState,
  formatList,
  invalidateZmxListCache,
  limitStop,
  maxNameLength,
  newSessionName,
  parseZmxList,
  rememberKind,
  repliedAtForSession,
  sessionDir,
  titleFromTranscript,
  transcriptTitle,
  transcriptTitles,
  warmSessionScreens,
  worktreeOwner,
  zmxDir,
  zmxEnv,
  zmxListAsync,
} from "../src/sessions";
import { findSession } from "../src/typing";
import { readMarkers, setMarker } from "../src/markers";

describe("zmx's socket folder", () => {
  test("found the way zmx finds it", () => {
    const uid = process.getuid!();
    expect(zmxDir({ ZMX_DIR: "/z", XDG_RUNTIME_DIR: "/run/user/1" })).toBe("/z");
    expect(zmxDir({ XDG_RUNTIME_DIR: "/run/user/1" })).toBe("/run/user/1/zmx");
    expect(zmxDir({ TMPDIR: "/var/t" }, "linux")).toBe(`/var/t/zmx-${uid}`);
    expect(zmxDir({}, "linux")).toBe(`/tmp/zmx-${uid}`);
  });

  test("on a Mac it's ~/.zmx when none is set: zmx's own choice there is a long temp folder", () => {
    expect(zmxDir({ TMPDIR: "/var/folders/24/x/T/" }, "darwin")).toBe(join(homedir(), ".zmx"));
    expect(zmxDir({ ZMX_DIR: "/z", XDG_RUNTIME_DIR: "/run/user/1" }, "darwin")).toBe("/z");
    expect(zmxDir({ XDG_RUNTIME_DIR: "/run/user/1" }, "darwin")).toBe("/run/user/1/zmx");
  });

  test("on a Mac every zmx call is told the folder; on Linux zmx finds it itself, as before", () => {
    const tmp = mkdtempSync(join(tmpdir(), "bz"));
    const old = { ZMX_DIR: process.env.ZMX_DIR, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR };
    delete process.env.ZMX_DIR;
    process.env.XDG_RUNTIME_DIR = tmp;
    try {
      expect(zmxEnv("darwin").ZMX_DIR).toBe(join(tmp, "zmx"));
      expect(zmxEnv("linux").ZMX_DIR).toBeUndefined();
    } finally {
      for (const [k, v] of Object.entries(old))
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("made private when missing; refused when others can write it or it's a link", () => {
    const tmp = mkdtempSync(join(tmpdir(), "bz"));
    try {
      const dir = join(tmp, "zmx");
      checkZmxDir(dir);
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      chmodSync(dir, 0o750); // zmx's own default
      checkZmxDir(dir);

      for (const mode of [0o777, 0o770, 0o702]) {
        chmodSync(dir, mode);
        expect(() => checkZmxDir(dir)).toThrow(`zmx's socket folder ${dir} is writable by others`);
      }
      chmodSync(dir, 0o700);
      symlinkSync(dir, join(tmp, "link"));
      expect(() => checkZmxDir(join(tmp, "link"))).toThrow("isn't a folder you own");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("parseZmxList", () => {
  test("reads zmx 0.5 and 0.8 lines, skips the current-session arrow", () => {
    const out = [
      "→ name=blimp-184227\tpid=209535\tclients=1\tcreated=1792168947\tstart_dir=/home/u/blimp\tcmd=claude",
      "  name=web-172635\tpid=62543\tclients=0\tcreated=1792164395\tcwd=/home/u/web\tcmd=claude --resume abc",
      "",
    ].join("\n");
    expect(parseZmxList(out)).toEqual([
      { name: "web-172635", pid: 62543, clients: 0, created: 1792164395, dir: "/home/u/web", cmd: "claude --resume abc" },
      { name: "blimp-184227", pid: 209535, clients: 1, created: 1792168947, dir: "/home/u/blimp", cmd: "claude" },
    ]);
  });

  test("zmx 0.8 can report the folder as a file:// URL", () => {
    const [s] = parseZmxList("  name=a\tpid=1\tclients=0\tcreated=1\tcwd=file://box/home/u/my%20app\tcmd=claude");
    expect(s.dir).toBe("/home/u/my app");
  });
});

describe("titleFromTranscript", () => {
  const line = (o: object) => JSON.stringify(o);
  const prompt = line({ type: "user", message: { role: "user", content: "fix   the\nlogin bug" } });

  test("custom title beats ai title, last one wins", () => {
    const t = [
      prompt,
      line({ type: "custom-title", customTitle: "old name" }),
      line({ type: "ai-title", aiTitle: "AI name" }),
      line({ type: "custom-title", customTitle: "my name" }),
      line({ type: "ai-title", aiTitle: "later AI name" }),
    ].join("\n");
    expect(titleFromTranscript(t)).toBe("my name");
  });

  test("last ai title when there is no custom title", () => {
    const t = [prompt, line({ type: "ai-title", aiTitle: "a" }), line({ type: "ai-title", aiTitle: "b" })].join("\n");
    expect(titleFromTranscript(t)).toBe("b");
  });

  test("falls back to the first plain prompt, whitespace collapsed", () => {
    const t = [
      line({ type: "user", message: { content: "<command-name>/clear</command-name>" } }),
      line({ type: "user", message: { content: [{ type: "text", text: "array content" }] } }),
      prompt,
      "not json",
    ].join("\n");
    expect(titleFromTranscript(t)).toBe("fix the login bug");
  });

  test("empty transcript", () => {
    expect(titleFromTranscript("")).toBe("(new session)");
  });
});

describe("newSessionName", () => {
  const at = new Date(2026, 9, 16, 9, 5, 7);

  test("folder-HHMMSS like claude1", () => {
    expect(newSessionName("/home/u/my.app", at, [])).toBe("my_app-090507");
  });

  test("-s NAME replaces the time", () => {
    expect(newSessionName("/home/u/web", at, [], "review")).toBe("web-review");
  });

  test("a custom name can't carry path characters", () => {
    expect(newSessionName("/home/u/web", at, [], "../../x")).toBe("web-______x");
  });

  test("never reuses a running name", () => {
    expect(newSessionName("/home/u/web", at, ["web-090507", "web-090507-2"])).toBe("web-090507-3");
  });

  test("a long folder name is cut so the whole name fits", () => {
    const long = "/Users/u/" + "a".repeat(60);
    expect(newSessionName(long, at, [], undefined, 46)).toBe(`${"a".repeat(39)}-090507`);
    expect(newSessionName(long, at, [], "review", 46)).toBe(`${"a".repeat(39)}-review`);
    expect(newSessionName(long, at, [`${"a".repeat(39)}-090507`], undefined, 46)).toBe(`${"a".repeat(37)}-090507-2`);
    expect(newSessionName("/Users/u/web", at, [], undefined, 46)).toBe("web-090507");
    expect(newSessionName(long, at, [])).toBe(`${"a".repeat(60)}-090507`);
    // A Mac's disk ignores letter case, so there web-fix is taken while web-Fix runs.
    expect(newSessionName("/Users/u/web", at, ["web-Fix"], "fix", 84, "darwin")).toBe("web-fix-2");
    expect(newSessionName("/Users/u/web", at, ["web-Fix"], "fix", Infinity, "linux")).toBe("web-fix");
  });

  test("how long: what macOS's 103-byte socket path leaves after zmx's folder; Linux as before", () => {
    expect(maxNameLength("/var/folders/24/hf4413_n78j55z9wzgfz049m0000gn/T/zmx-501", "darwin")).toBe(46);
    expect(maxNameLength("/Users/mbeato/.zmx", "darwin")).toBe(84);
    expect(maxNameLength("/run/user/1000/zmx", "linux")).toBe(Infinity);
  });
});

describe("formatList", () => {
  test("same columns as cc-pick", () => {
    const now = 1_800_000_000_000;
    const rows = [
      { name: "web-1", title: "x".repeat(70), status: "waiting", updatedAt: now - 5 * 60_000, dir: "/h/web" },
      { name: "api-2", title: "short", status: "idle", updatedAt: now - 3 * 3600_000, dir: "/srv/api" },
    ];
    expect(formatList(rows as any, now, "/h")).toBe(
      ` 1  ${"x".repeat(60)}  waiting        5m ago  web-1  ~/web\n` +
        ` 2  ${"short".padEnd(60)}  idle           3h ago  api-2  /srv/api`,
    );
  });
});

test("listSessions joins zmx with Claude's session file, transcript and blimp's hook file", async () => {
  const home = mkdtempSync(join(tmpdir(), "blimp-"));
  mkdirSync(join(home, "sessions"));
  mkdirSync(join(home, "status"));
  mkdirSync(join(home, "projects", "-home-u-web"), { recursive: true });
  writeFileSync(
    join(home, "sessions", "42.json"),
    JSON.stringify({ sessionId: "s1", cwd: "/home/u/web/src", status: "busy", updatedAt: 123 }),
  );
  writeFileSync(join(home, "projects", "-home-u-web", "s1.jsonl"), JSON.stringify({ type: "ai-title", aiTitle: "Web work" }));
  // sh-2 has no Claude status, only a hook file written after it started.
  writeFileSync(join(home, "status", "sh-2.json"), JSON.stringify({ state: "waiting", at: 7000, event: "Notification" }));
  const { listSessions } = await import("../src/sessions");
  const zmxOut = "  name=web-1\tpid=42\tclients=1\tcreated=5\tcwd=/home/u/web\tcmd=claude\n  name=sh-2\tpid=43\tclients=0\tcreated=6\tcwd=/tmp\tcmd=";
  const noAgy = join(home, "no-agy");
  const noConv = join(home, "no-conv.json");
  const noMarkers = join(home, "no-markers.json");
  const noKinds = join(home, "no-kinds.json");
  const noThreads = join(home, "no-threads.json");
  const noCodex = join(home, "no-codex");
  const noChannels = join(home, "no-channels.json");
  expect(listSessions(home, zmxOut, join(home, "status"), join(home, "no-kind-memo.json"), {}, { since: 0, seen: {} }, {}, true, true, {}, {}, noAgy, noConv, noMarkers, noKinds, {}, noThreads, noCodex, noChannels)).toEqual([
    { name: "web-1", pid: 42, clients: 1, created: 5, kind: "claude", harness: "claude", chat: true, pill: { harness: "claude", text: "Claude" }, dir: "/home/u/web/src", workspaceDir: "/home/u/web", cmd: "claude", sessionId: "s1", transcript: join(home, "projects", "-home-u-web", "s1.jsonl"), title: "Web work", status: "busy", waitingFor: undefined, updatedAt: 123, state: "working", stateSince: 123, unread: false, channelId: "general" },
    { name: "sh-2", pid: 43, clients: 0, created: 6, kind: "shell", harness: "shell", pill: { harness: "shell", text: "Shell" }, dir: realpathSync("/tmp"), cmd: "", sessionId: undefined, title: "(new session)", status: "", waitingFor: undefined, updatedAt: undefined, state: "waiting", stateSince: 7000, unread: false, channelId: "general" },
  ]);
  // No reply yet: no model, so no label.
  const [fresh] = listSessions(home, zmxOut, join(home, "status"), undefined, {}, { since: 0, seen: {} });
  expect(fresh).not.toHaveProperty("model");
  expect(fresh.label).toBeUndefined();
  // Claude's reply after what was seen: unread
  writeFileSync(join(home, "projects", "-home-u-web", "s1.jsonl"),
    JSON.stringify({ type: "assistant", timestamp: new Date(9000).toISOString(), message: { content: [{ type: "text", text: "done" }] } }) + "\n");
  const unread = (seen: Record<string, number>) => listSessions(home, zmxOut, join(home, "status"), undefined, {}, { since: 0, seen })[0].unread;
  expect(unread({})).toBe(true);
  expect(unread({ s1: 9000 })).toBe(false);
});

test("listSessions adds a Claude session's background jobs, context and git folder from its transcript", async () => {
  const real = (await import("./fixtures/activity-lines.json")).default as Record<string, string>;
  const home = mkdtempSync(join(tmpdir(), "blimp-"));
  mkdirSync(join(home, "sessions"));
  mkdirSync(join(home, "projects", "-home-u-web"), { recursive: true });
  writeFileSync(join(home, "sessions", "42.json"), JSON.stringify({ sessionId: "s1", cwd: "/home/u/web", status: "busy" }));
  writeFileSync(join(home, "projects", "-home-u-web", "s1.jsonl"), [real.failedCall, real.failedStarted, real.edit, real.workflowCall].join("\n") + "\n");
  writeFileSync(join(home, "sessions", "43.json"), JSON.stringify({ sessionId: "s2", cwd: "/home/u/web", status: "idle" }));
  writeFileSync(join(home, "projects", "-home-u-web", "s2.jsonl"), real.bashCall + "\n");
  const { listSessions } = await import("../src/sessions");
  const zmxOut = "  name=web-1\tpid=42\tclients=1\tcreated=5\tcwd=/home/u/web\tcmd=claude\n  name=web-2\tpid=43\tclients=0\tcreated=6\tcwd=/home/u/web\tcmd=claude";
  const memo = join(home, "session-kinds.json");
  writeFileSync(memo, JSON.stringify({ "web-1": "claude-glm" }));
  const [s, t] = listSessions(home, zmxOut, join(home, "status"), memo, {}, { since: 0, seen: {} });
  const started = Date.parse(JSON.parse(real.failedStarted).timestamp);
  expect(s.jobs).toEqual([
    { id: "b5bbkbpfm", kind: "bash", label: "Watch the phone run for the fix", startedAt: started, status: "running", outputFile: expect.stringMatching(/\/tasks\/b5bbkbpfm\.output$/) },
  ]);
  expect(s.context).toEqual({ used: 531 + 148928, limit: 1048576 }); // the workflow call, a GLM reply
  expect(s.git).toEqual({ cwd: "/Users/u/blimp" }); // no such folder here, so no branch
  expect(t).not.toHaveProperty("jobs");
  expect(t.context).toEqual({ used: 2 + 791 + 91091, limit: 1_000_000 });
  // The latest reply's model; Claude Code's row is labelled with its short name, GLM's keeps its kind's.
  expect([t.model, t.label]).toEqual(["claude-opus-5-5", "Opus"]);
  expect([s.model, s.label]).toEqual(["GLM-5.3", "GLM"]);
  // A later reply on another model: the row follows the latest one.
  const later = JSON.parse(real.bashCall);
  later.message = { ...later.message, model: "claude-haiku-4-5", id: "msg_later", content: [{ type: "text", text: "done" }] };
  appendFileSync(join(home, "projects", "-home-u-web", "s2.jsonl"), JSON.stringify({ ...later, uuid: "later", timestamp: "2026-10-19T16:40:00.000Z" }) + "\n");
  const [, t2] = listSessions(home, zmxOut, join(home, "status"), memo, {}, { since: 0, seen: {} });
  expect([t2.model, t2.label]).toEqual(["claude-haiku-4-5", "Haiku"]);
  // `blimpd sessions` without --json shows none of it, so it doesn't read it.
  const bare = listSessions(home, zmxOut, join(home, "status"), memo, {}, { since: 0, seen: {} }, {}, false);
  for (const k of ["jobs", "context", "git", "model"]) expect(bare[0]).not.toHaveProperty(k);
  expect(bare[1].label).toBeUndefined();
  // Nor the background loops and lookups (names, notes, digests, typing), which use none of it: so they
  // run no git or gh with no app connected.
  const { listSessionsLite } = await import("../src/sessions");
  const lite = listSessionsLite(home, zmxOut);
  for (const k of ["jobs", "context", "git", "work", "runnable", "model"]) expect(lite[0]).not.toHaveProperty(k);
  expect(lite[0]).toMatchObject({ name: "web-1", sessionId: "s1", kind: "claude" });
  expect(lite.map((x) => x.label)).toEqual([undefined, undefined]);
  // Claude started again on this transcript (a resume): the job didn't survive the old process.
  writeFileSync(join(home, "sessions", "42.json"), JSON.stringify({ sessionId: "s1", cwd: "/home/u/web", status: "busy", startedAt: Date.now() - 1000 }));
  const [r] = listSessions(home, zmxOut, join(home, "status"), memo, {}, { since: 0, seen: {} });
  expect(r.jobs).toMatchObject([{ id: "b5bbkbpfm", status: "stopped" }]);
  expect(r.jobs![0].endedAt).toBeGreaterThan(started);
  rmSync(home, { recursive: true, force: true });
});

test("chat is set for Claude-harness, Antigravity, and Codex sessions only", () => {
  expect(chatable("claude")).toBe(true);
  expect(chatable("glm")).toBe(true);
  expect(chatable("antigravity")).toBe(true);
  expect(chatable("codex")).toBe(true);
  for (const h of ["shell", "run", "custom"] as const) expect(chatable(h)).toBe(false);
});

test("a session remembered as a shell that Claude now runs in is Claude Code", async () => {
  const home = mkdtempSync(join(tmpdir(), "blimp-"));
  mkdirSync(join(home, "sessions"));
  writeFileSync(join(home, "sessions", "50.json"), JSON.stringify({ sessionId: "s9", status: "idle" }));
  const memo = join(home, "session-kinds.json");
  writeFileSync(memo, JSON.stringify({ "sh-1": "shell", "sh-2": "shell", "cx-3": "codex" }));
  const { listSessions } = await import("../src/sessions");
  const zmxOut = "  name=sh-1\tpid=50\tclients=0\tcreated=5\tcwd=/tmp\n  name=sh-2\tpid=51\tclients=0\tcreated=6\tcwd=/tmp\n  name=cx-3\tpid=52\tclients=0\tcreated=7\tcwd=/tmp";
  expect(listSessions(home, zmxOut, join(home, "status"), memo).map((s) => s.kind)).toEqual(["claude", "shell", "codex"]);
  rmSync(home, { recursive: true, force: true });
});

describe("a session Claude moved into its own worktree", () => {
  test("still belongs to the folder it was started in; any other folder is its own", () => {
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "blimp-")));
    const repo = join(tmp, "repo");
    const wt = join(repo, ".claude", "worktrees", "t1");
    mkdirSync(join(wt, "src"), { recursive: true });
    mkdirSync(join(tmp, "repo2", ".claude", "worktrees", "t1"), { recursive: true });
    mkdirSync(join(tmp, "other"));
    symlinkSync(repo, join(tmp, "link"));
    expect(sessionDir(wt, repo)).toBe(repo);
    expect(sessionDir(join(wt, "src"), repo)).toBe(repo);
    expect(sessionDir(wt, join(tmp, "link"))).toBe(repo); // compared as real folders
    expect(sessionDir(repo, repo)).toBe(repo);
    expect(sessionDir(join(repo, ".claude", "worktrees"), repo)).toBe(join(repo, ".claude", "worktrees")); // not inside one
    expect(sessionDir(join(tmp, "other"), repo)).toBe(join(tmp, "other"));
    expect(sessionDir(join(tmp, "repo2", ".claude", "worktrees", "t1"), repo)).toBe(join(tmp, "repo2", ".claude", "worktrees", "t1"));
    expect(sessionDir(wt, "")).toBe(wt);
    expect(sessionDir(undefined, repo)).toBe(repo);
    expect(sessionDir(undefined, "")).toBe("/");
    rmSync(tmp, { recursive: true, force: true });
  });

  test("worktreeOwner: the folder a worktree Claude made is in, for it or a folder in it", () => {
    expect(worktreeOwner("/h/u/repo/.claude/worktrees/t1")).toBe("/h/u/repo");
    expect(worktreeOwner("/h/u/repo/.claude/worktrees/t1/src/x")).toBe("/h/u/repo");
    expect(worktreeOwner("/h/u/repo/.claude/worktrees")).toBeUndefined();
    expect(worktreeOwner("/h/u/repo/.claude")).toBeUndefined();
    expect(worktreeOwner("/h/u/repo")).toBeUndefined();
    expect(worktreeOwner("/h/u/repo/x.claude/worktrees/t1")).toBeUndefined();
  });

  test("listSessions lists it under that folder, with the folder Claude is really in as cwd", async () => {
    const home = mkdtempSync(join(tmpdir(), "blimp-"));
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "blimp-repo-")));
    const wt = join(repo, ".claude", "worktrees", "t1");
    mkdirSync(wt, { recursive: true });
    mkdirSync(join(home, "sessions"));
    writeFileSync(join(home, "sessions", "42.json"), JSON.stringify({ sessionId: "s1", cwd: wt, status: "busy" }));
    writeFileSync(join(home, "sessions", "43.json"), JSON.stringify({ sessionId: "s2", cwd: repo, status: "busy" }));
    const { listSessionsLite } = await import("../src/sessions");
    const zmxOut = [42, 43, 44].map((pid) => `  name=w-${pid}\tpid=${pid}\tclients=1\tcreated=5\tcwd=${repo}\tcmd=claude`).join("\n");
    const [s, plain, none] = listSessionsLite(home, zmxOut);
    expect(s.dir).toBe(repo);
    expect(s.cwd).toBe(wt);
    // Only when it differs: Claude in the folder itself, or no status file.
    expect([plain.dir, none.dir]).toEqual([repo, repo]);
    expect(plain).not.toHaveProperty("cwd");
    expect(none).not.toHaveProperty("cwd");
    rmSync(home, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });
});

test("a worker's row says so; a later session given an ended worker's name doesn't", async () => {
  const home = mkdtempSync(join(tmpdir(), "blimp-"));
  const { listSessions, listSessionsLite } = await import("../src/sessions");
  const zmxOut = "  name=w-1\tpid=60\tclients=0\tcreated=100\tcwd=/tmp\tcmd=claude\n  name=w-2\tpid=61\tclients=0\tcreated=200\tcwd=/tmp\tcmd=claude";
  const workers = { "w-1": { at: 100_200 }, "w-2": { at: 150_000 } }; // w-2's entry is an earlier w-2's
  const rows = listSessions(home, zmxOut, join(home, "status"), undefined, {}, { since: 0, seen: {} }, {}, false, false, {}, {}, join(home, "no-agy"), join(home, "no-conv.json"), join(home, "no-markers.json"), join(home, "no-kinds.json"), workers);
  expect(rows.map((r) => r.worker)).toEqual([true, undefined]);
  expect(rows[1]).not.toHaveProperty("worker");
  // The lite list too, from <socket dir>/workers.json.
  const old = process.env.BLIMPD_SOCKET;
  process.env.BLIMPD_SOCKET = join(home, "blimpd.sock");
  try {
    writeFileSync(join(home, "workers.json"), JSON.stringify(workers));
    expect(listSessionsLite(home, zmxOut).map((r) => r.worker)).toEqual([true, undefined]);
  } finally {
    if (old === undefined) delete process.env.BLIMPD_SOCKET;
    else process.env.BLIMPD_SOCKET = old;
  }
  rmSync(home, { recursive: true, force: true });
});

test("rememberKind drops ended sessions, but nothing when zmx listed none (a failed list)", () => {
  const dir = mkdtempSync(join(tmpdir(), "blimp-"));
  const memo = join(dir, "session-kinds.json");
  writeFileSync(memo, JSON.stringify({ a: "codex", b: "shell" }));
  rememberKind("c", "claude-glm", [], memo);
  expect(JSON.parse(readFileSync(memo, "utf8"))).toEqual({ c: "claude-glm", a: "codex", b: "shell" });
  rememberKind("d", "claude", ["a", "c"], memo);
  expect(JSON.parse(readFileSync(memo, "utf8"))).toEqual({ d: "claude", a: "codex", c: "claude-glm" });
  rmSync(dir, { recursive: true, force: true });
});

describe("a turn that stopped on a usage limit", () => {
  const now = Date.UTC(2026, 11, 7, 10, 0); // 11:00 in Berlin
  const created = now / 1000 - 3600; // the session started an hour before
  const stop = (o: object) => ({ state: "done", at: now - 60_000, event: "StopFailure", failure: "rate_limit", ...o });

  test("says when it resumes, when the message names a reset time", () => {
    const hook = stop({ message: "You've hit your session limit · resets 2pm (Europe/Berlin)" });
    expect(limitStop(hook, created)).toEqual({ until: Date.UTC(2026, 11, 7, 13, 0) });
  });

  test("the reset time is read at the stop's time, so it stays put once it has passed", () => {
    // Stopped at 13:50 in Berlin. Read at 13:55 and at 15:00 (after the reset), it's still today's 2pm,
    // not tomorrow's: the limit has reset and the session hasn't gone on.
    const hook = stop({ at: Date.UTC(2026, 11, 7, 12, 50), message: "You've hit your session limit · resets 2pm (Europe/Berlin)" });
    const at2pm = Date.UTC(2026, 11, 7, 13, 0);
    try {
      setSystemTime(new Date(Date.UTC(2026, 11, 7, 12, 55)));
      expect(limitStop(hook, created)).toEqual({ until: at2pm });
      setSystemTime(new Date(Date.UTC(2026, 11, 7, 14, 0)));
      expect(limitStop(hook, created)).toEqual({ until: at2pm });
    } finally {
      setSystemTime();
    }
  });

  test("without a reset time it's still a limit stop, with no time", () => {
    expect(limitStop(stop({ message: "You've hit your limit" }), created)).toEqual({});
    expect(limitStop(stop({}), created)).toEqual({});
    expect(limitStop(stop({ failure: "billing_error", message: 42 }), created)).toEqual({});
  });

  test("a turn that failed on another error is no limit stop", () => {
    expect(limitStop(stop({ failure: "server_error", message: "resets 2pm (Europe/Berlin)" }), created)).toBeUndefined();
    expect(limitStop(stop({ failure: "unknown" }), created)).toBeUndefined();
  });

  test("a stop older than the session was an earlier session's with the same name", () => {
    expect(limitStop(stop({ at: created * 1000 - 1 }), created)).toBeUndefined();
    expect(limitStop(stop({ at: created * 1000 }), created)).toEqual({});
  });

  test("a later hook record (the session works again) ends it", () => {
    expect(limitStop({ state: "done", at: now, event: "Stop" }, created)).toBeUndefined();
    expect(limitStop({ state: "working", at: now, event: "UserPromptSubmit" }, created)).toBeUndefined();
    expect(limitStop({}, created)).toBeUndefined();
  });

  test("the session's row carries it, and its state stays as it was", async () => {
    const home = mkdtempSync(join(tmpdir(), "blimp-"));
    mkdirSync(join(home, "sessions"));
    mkdirSync(join(home, "status"));
    writeFileSync(join(home, "sessions", "42.json"), JSON.stringify({ sessionId: "s1", cwd: "/tmp", status: "idle", statusUpdatedAt: 1000 }));
    const { listSessions } = await import("../src/sessions");
    const zmxOut = "  name=web-1\tpid=42\tclients=0\tcreated=5\tcwd=/tmp\tcmd=claude";
    const list = () => listSessions(home, zmxOut, join(home, "status"), undefined, {}, { since: 0, seen: {} }, {}, false, false)[0];
    writeFileSync(join(home, "status", "web-1.json"), JSON.stringify({ state: "done", at: 9000, since: 9000, event: "StopFailure", failure: "rate_limit", message: "limit · resets 2pm (Europe/Berlin)" }));
    const s = list();
    expect(s.state).toBe("done");
    expect(s.limit?.until).toBe(Date.UTC(1970, 0, 1, 13, 0)); // read at the stop's time (9 s into 1970), long past now: kept
    writeFileSync(join(home, "status", "web-1.json"), JSON.stringify({ state: "done", at: 9500, since: 9500, event: "Stop" }));
    expect(list()).not.toHaveProperty("limit");
    rmSync(home, { recursive: true, force: true });
  });
});

describe("deriveState", () => {
  test("from Claude's status file", () => {
    expect(deriveState({ status: "busy", updatedAt: 5 }, {})).toEqual({ state: "working", stateSince: 5 });
    expect(deriveState({ status: "shell", updatedAt: 5, statusUpdatedAt: 4 }, {})).toEqual({ state: "working", stateSince: 4 });
    expect(deriveState({ status: "idle", updatedAt: 5 }, {})).toEqual({ state: "done", stateSince: 5 });
    expect(deriveState({ status: "waiting", updatedAt: 5 }, {})).toEqual({ state: "waiting", stateSince: 5 });
    expect(deriveState({ status: "busy", waitingFor: "permission", updatedAt: 5 }, {})).toEqual({ state: "waiting", stateSince: 5 });
  });

  test("the newer of Claude's file and the hook file wins", () => {
    const claude = { status: "idle", statusUpdatedAt: 2000 };
    expect(deriveState(claude, { state: "waiting", at: 3000 })).toEqual({ state: "waiting", stateSince: 3000 });
    expect(deriveState(claude, { state: "working", at: 1000 })).toEqual({ state: "done", stateSince: 2000 });
  });

  test("the hook's since is how long its state has lasted; its at (last written) still decides which file is newer", () => {
    const claude = { status: "idle", statusUpdatedAt: 2000 };
    // Working since before Claude's file was written, but a tool ran after it: the hook is newer.
    expect(deriveState(claude, { state: "working", at: 3000, since: 1000 })).toEqual({ state: "working", stateSince: 1000 });
    // A newer status file still wins over an older hook state.
    expect(deriveState({ status: "idle", statusUpdatedAt: 4000 }, { state: "working", at: 3000, since: 1000 })).toEqual({ state: "done", stateSince: 4000 });
    // No since (an older hook file): at, as before.
    expect(deriveState({}, { state: "working", at: 3000 })).toEqual({ state: "working", stateSince: 3000 });
    // A since from before this zmx session started (an older file carried over) counts from the start.
    expect(deriveState({}, { state: "working", at: 9000, since: 1000 }, 5)).toEqual({ state: "working", stateSince: 5000 });
  });

  test("a hook file from before the session started is ignored", () => {
    expect(deriveState({}, { state: "waiting", at: 1000 }, 5)).toEqual({ state: "unknown" });
    expect(deriveState({}, { state: "waiting", at: 6000 }, 5)).toEqual({ state: "waiting", stateSince: 6000 });
  });

  test("nothing known", () => {
    expect(deriveState({}, {})).toEqual({ state: "unknown" });
    expect(deriveState({ status: "something-new" }, { state: "bogus", at: 1 })).toEqual({ state: "unknown" });
  });
});

describe("transcriptTitle (incremental)", () => {
  const dir = mkdtempSync(join(tmpdir(), "blimp-title-"));
  const line = (o: object) => JSON.stringify(o) + "\n";
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("reads only what was appended, and an unterminated last line counts", () => {
    const f = join(dir, "a.jsonl");
    writeFileSync(f, line({ type: "user", message: { content: "first prompt" } }));
    expect(transcriptTitle(f)).toBe("first prompt");

    appendFileSync(f, JSON.stringify({ type: "ai-title", aiTitle: "half" })); // no newline yet
    expect(transcriptTitle(f)).toBe("half");
    appendFileSync(f, "\n" + line({ type: "custom-title", customTitle: "mine" }));
    expect(transcriptTitle(f)).toBe("mine");

    // The cache remembers state: earlier lines aren't re-read, so changing them in place goes unseen,
    // while a later ai-title still loses to the custom title.
    appendFileSync(f, line({ type: "ai-title", aiTitle: "later ai" }));
    expect(transcriptTitle(f)).toBe("mine");
  });

  test("replied: when Claude last wrote text, not a tool call, a side task's or Claude Code's own note", () => {
    const f = join(dir, "r.jsonl");
    const at = (ms: number) => new Date(ms).toISOString();
    const text = (t: string) => [{ type: "text", text: t }];
    writeFileSync(f, line({ type: "assistant", timestamp: at(1000), message: { content: text("hi") } }));
    expect(transcriptTitles(f)?.replied).toBe(1000);
    appendFileSync(f, line({ type: "assistant", timestamp: at(2000), message: { content: [{ type: "tool_use", name: "Bash" }] } }));
    appendFileSync(f, line({ type: "assistant", timestamp: at(3000), isSidechain: true, message: { content: text("side") } }));
    appendFileSync(f, line({ type: "assistant", timestamp: at(4000), message: { model: "<synthetic>", content: text("No response requested.") } }));
    appendFileSync(f, line({ type: "assistant", timestamp: at(5000), message: { content: text("  ") } }));
    expect(transcriptTitles(f)?.replied).toBe(1000);
    appendFileSync(f, line({ type: "assistant", timestamp: at(6000), message: { content: [{ type: "tool_use" }, ...text("done")] } }));
    expect(transcriptTitles(f)?.replied).toBe(6000);
  });

  test("a file rewritten shorter is read again from the start", () => {
    const f = join(dir, "b.jsonl");
    writeFileSync(f, line({ type: "ai-title", aiTitle: "a long title for the first version" }));
    expect(transcriptTitle(f)).toBe("a long title for the first version");
    writeFileSync(f, line({ type: "ai-title", aiTitle: "short" }));
    expect(transcriptTitle(f)).toBe("short");
  });

  test("same answer as reading the whole file, for a real-looking transcript", () => {
    const f = join(dir, "c.jsonl");
    const big = "x".repeat(100_000);
    const text =
      line({ type: "user", message: { content: "<command-name>/clear</command-name>" } }) +
      line({ type: "user", message: { content: "fix   it" } }) +
      line({ type: "assistant", message: { content: big } }) +
      line({ type: "ai-title", aiTitle: "Fixing it" });
    writeFileSync(f, text.slice(0, 50_000));
    transcriptTitle(f);
    appendFileSync(f, text.slice(50_000));
    expect(transcriptTitle(f)).toBe(titleFromTranscript(text));
  });

  test("missing file", () => {
    expect(transcriptTitle(join(dir, "nope.jsonl"))).toBe("(new session)");
  });

  test("a line longer than a chunk is skipped without holding the rest of the file in memory", () => {
    const f = join(dir, "d.jsonl");
    const huge = line({ type: "assistant", message: { content: "y".repeat(40 << 20) } });
    writeFileSync(f, line({ type: "user", message: { content: "start" } }) + huge.slice(0, 20 << 20)); // still being written
    const alloc = spyOn(Buffer, "alloc");
    try {
      expect(transcriptTitle(f)).toBe("start");
      appendFileSync(f, huge.slice(20 << 20) + line({ type: "ai-title", aiTitle: "after the big one" }));
      expect(transcriptTitle(f)).toBe("after the big one");
      appendFileSync(f, huge + line({ type: "custom-title", customTitle: "renamed" }));
      expect(transcriptTitle(f)).toBe("renamed");
      expect(Math.max(...alloc.mock.calls.map((c) => c[0] as number))).toBeLessThanOrEqual(16 << 20);
    } finally {
      alloc.mockRestore();
    }
  });
});

function makeAgyFixture(agyDir: string, rows: { id: string; title?: string; status?: string; updatedAt?: string; model?: string; dir?: string; parentId?: string; depth?: number; killed?: number }[]) {
  mkdirSync(agyDir, { recursive: true });
  const dbPath = join(agyDir, "conversation_summaries.db");
  rmSync(dbPath, { force: true });
  const db = new Database(dbPath);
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
    INSERT INTO conversation_summaries (conversation_id, title, workspace_uris, status, last_modified_time, parent_conversation_id, nesting_depth, killed)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const r of rows) {
    stmt.run(r.id, r.title ?? "", JSON.stringify(r.dir ? [`file://${r.dir}`] : []), r.status ?? "", r.updatedAt ?? "", r.parentId ?? "", r.depth ?? 0, r.killed ?? 0);
    if (r.model) {
      const logs = join(agyDir, "brain", r.id, ".system_generated", "logs");
      mkdirSync(logs, { recursive: true });
      writeFileSync(join(logs, "transcript.jsonl"), JSON.stringify({ type: "PLANNER_RESPONSE", model: r.model }) + "\n");
    }
  }
  db.close();
}

describe("live Antigravity sessions, harness/pill, and markers", () => {
  test("a Claude child already on disk recovers only the conversation streamed by this agy process", async () => {
    const home = mkdtempSync(join(tmpdir(), "blimp-agy-child-"));
    try {
      const agy = join(home, "antigravity");
      const status = join(home, "status");
      const root = "11111111-0000-0000-0000-000000000001";
      const other = "22222222-0000-0000-0000-000000000002";
      makeAgyFixture(agy, [
        { id: root, dir: home, title: "Original", status: "CASCADE_RUN_STATUS_IDLE", model: "gemini-4-neon-high" },
        { id: other, dir: home, title: "Another chat", status: "CASCADE_RUN_STATUS_RUNNING", model: "gemini-4-neon-high" },
      ]);
      mkdirSync(join(agy, "log"));
      const stream = (id: string) => `I1214 20:26:37.876163    1051 conversation_manager.go:1811] Streaming conversation ${id}`;
      writeFileSync(join(agy, "log", "cli-20261214_202635.log"), logText(agyLog.start(71), stream(other), stream(root), "noise\n".repeat(90000), "quoted " + stream(other)));
      mkdirSync(join(home, "projects", "app"), { recursive: true });
      writeFileSync(join(home, "projects", "app", "glm.jsonl"), "{}");
      mkdirSync(status);
      const file = join(status, "neon.json");
      writeFileSync(file, JSON.stringify({ sessionId: "glm", state: "working", at: 20000, event: "PostToolUse" }));
      const { listSessions } = await import("../src/sessions");
      const read = (pid: number) => listSessions(home, `  name=neon\tpid=${pid}\tclients=1\tcreated=10\tcwd=${home}\tcmd=agy`,
        status, join(home, "session-kinds.json"), {}, { since: 0, seen: {} }, {}, true, false, {}, {}, agy, join(home, "session-conversations.json"))[0];
      expect(read(71)).toMatchObject({ sessionId: root, state: "done", title: "Original", model: "gemini-4-neon-high" });
      // Without a matching process or saved resume ID, don't attach another session's history.
      expect(read(72).sessionId).toBe("glm");
      writeFileSync(join(home, "session-conversations.json"), JSON.stringify({ neon: other }));
      expect(read(72)).toMatchObject({ sessionId: other, state: "working" });
      writeFileSync(file, JSON.stringify({ sessionId: "just-started", state: "working", at: 30000, event: "UserPromptSubmit" }));
      expect(read(71).sessionId).toBe("just-started");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("Antigravity sessions populate sessionId from fresh hook or session-conversations.json, title, model, updatedAt, pill, and DB state fallback", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "blimp-agy-sess-")));
    try {
      mkdirSync(join(home, "sessions"));
      mkdirSync(join(home, "status"));
      const agyDir = join(home, "antigravity");
      const conv1 = "11111111-1111-1111-1111-111111111111";
      const conv2 = "22222222-2222-2222-2222-222222222222";
      const conv3 = "33333333-3333-3333-3333-333333333333";
      const t1 = "2026-12-09 20:00:00.000+00:00";
      const t2 = "2026-12-09 21:00:00.000+00:00";
      makeAgyFixture(agyDir, [
        { id: conv1, title: "Fix login", status: "CASCADE_RUN_STATUS_IDLE", updatedAt: t1, model: "gemini-4-neon-high" },
        { id: conv2, title: "Refactor queue", status: "CASCADE_RUN_STATUS_RUNNING", updatedAt: t2, model: "gemini-3-pro" },
        { id: conv3, title: "CLI direct", status: "CASCADE_RUN_STATUS_IDLE", updatedAt: t1, model: "gemini-3-flash" },
      ]);

      const memoFile = join(home, "session-kinds.json");
      writeFileSync(memoFile, JSON.stringify({ "agy-hook": "gemini-neon", "agy-memo": "antigravity", "agy-new": "gemini-neon" }));
      const convMemoFile = join(home, "session-conversations.json");
      writeFileSync(convMemoFile, JSON.stringify({ "agy-hook": "99999999-9999-9999-9999-999999999999", "agy-memo": conv2 }));
      const kindsPath = join(home, "kinds.json");
      writeFileSync(
        kindsPath,
        JSON.stringify({
          kinds: [{ id: "gemini-neon", label: "Gemini Neon", command: ["/usr/local/bin/agy", "--model", "gemini-4-neon-high"] }],
        }),
      );
      const markersPath = join(home, "markers.json");

      const hookAt = Date.parse("2026-12-09T20:05:00.000Z");
      // Fresh hook for agy-hook overrides convMemo and DB status
      writeFileSync(join(home, "status", "agy-hook.json"), JSON.stringify({ state: "working", at: hookAt, since: hookAt - 2000, sessionId: conv1 }));
      // Stale hook for agy-memo (before created * 1000) is ignored; falls back to convMemo and DB status
      writeFileSync(join(home, "status", "agy-memo.json"), JSON.stringify({ state: "done", at: 1000, sessionId: "88888888-8888-8888-8888-888888888888" }));
      // Fresh hook for shell cmd=agy
      writeFileSync(join(home, "status", "agy-cmd.json"), JSON.stringify({ state: "waiting", at: 20_000, sessionId: conv3 }));

      const createdSec = 10;
      const zmxOut = [
        `  name=agy-hook\tpid=41\tclients=1\tcreated=${createdSec}\tcwd=${home}\tcmd=/usr/local/bin/agy`,
        `  name=agy-memo\tpid=42\tclients=0\tcreated=${createdSec}\tcwd=${home}\tcmd=agy --resume ${conv2}`,
        `  name=agy-new\tpid=43\tclients=0\tcreated=${createdSec}\tcwd=${home}\tcmd=/usr/local/bin/agy`,
        `  name=agy-cmd\tpid=44\tclients=0\tcreated=${createdSec}\tcwd=${home}\tcmd=agy`,
      ].join("\n");

      const { listSessions } = await import("../src/sessions");
      const list = listSessions(home, zmxOut, join(home, "status"), memoFile, {}, { since: 0, seen: {} }, {}, true, false, {}, {}, agyDir, convMemoFile, markersPath, kindsPath);
      const byName = Object.fromEntries(list.map((s) => [s.name, s]));

      expect(byName["agy-hook"]).toMatchObject({
        kind: "gemini-neon",
        label: "Gemini Neon",
        harness: "antigravity",
        pill: { harness: "antigravity", text: "AGY · Neon" },
        sessionId: conv1,
        title: "Fix login",
        model: "gemini-4-neon-high",
        updatedAt: hookAt,
        state: "working",
        stateSince: hookAt - 2000,
      });

      expect(byName["agy-memo"]).toMatchObject({
        kind: "antigravity",
        label: "Antigravity",
        harness: "antigravity",
        pill: { harness: "antigravity", text: "AGY · Pro" },
        sessionId: conv2,
        title: "Refactor queue",
        model: "gemini-3-pro",
        updatedAt: Date.parse("2026-12-09T21:00:00.000Z"),
        state: "working",
        stateSince: Date.parse("2026-12-09T21:00:00.000Z"),
      });

      // Brand-new custom Antigravity session before first hook or DB row: keeps custom kind's --model for pill & model
      expect(byName["agy-new"]).toMatchObject({
        kind: "gemini-neon",
        label: "Gemini Neon",
        harness: "antigravity",
        pill: { harness: "antigravity", text: "AGY · Neon" },
        title: "agy-new",
        model: "gemini-4-neon-high",
        state: "unknown",
      });
      expect(byName["agy-new"].sessionId).toBeUndefined();

      expect(byName["agy-cmd"]).toMatchObject({
        kind: "antigravity",
        harness: "antigravity",
        pill: { harness: "antigravity", text: "AGY · Flash" },
        sessionId: conv3,
        title: "CLI direct",
        state: "waiting",
      });

      // DB fallback to done when no hook exists
      const dbDoneOut = `  name=agy-memo\tpid=42\tclients=0\tcreated=${createdSec}\tcwd=${home}\tcmd=agy`;
      makeAgyFixture(agyDir, [{ id: conv2, title: "Refactor queue", status: "CASCADE_RUN_STATUS_IDLE", updatedAt: t2, model: "gemini-3-pro" }]);
      const [doneSession] = listSessions(home, dbDoneOut, join(home, "status"), memoFile, {}, { since: 0, seen: {} }, {}, true, false, {}, {}, agyDir, convMemoFile, markersPath, kindsPath);
      expect(doneSession.state).toBe("done");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("an Antigravity session waiting on an approval or a question, by its own log, shows as waiting with a plain note", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "blimp-agy-wait-")));
    try {
      mkdirSync(join(home, "sessions"));
      mkdirSync(join(home, "status"));
      const agyDir = join(home, "antigravity");
      const conv = "44444444-4444-4444-4444-444444444444";
      const running = "2026-12-10 22:09:25.147483979+00:00";
      const idle = "2026-12-10 22:09:42.761705701+00:00";
      const memoFile = join(home, "session-kinds.json");
      writeFileSync(memoFile, JSON.stringify({ "agy-wait": "antigravity", "agy-other": "antigravity" }));
      const convMemoFile = join(home, "session-conversations.json");
      const createdSec = Math.floor(Date.now() / 1000) - 60;
      // agy's hooks say working (UserPromptSubmit, PostToolUse); they never say waiting.
      const hookAt = createdSec * 1000 + 5000;
      writeFileSync(join(home, "status", "agy-wait.json"), JSON.stringify({ state: "working", at: hookAt, since: hookAt, sessionId: conv, event: "UserPromptSubmit" }));
      mkdirSync(join(agyDir, "log"), { recursive: true });
      const log = join(agyDir, "log", "cli-20261210_230724.log");
      writeFileSync(log, logText(agyLog.start(4100), agyLog.input));
      const zmxOut = `  name=agy-wait\tpid=4100\tclients=1\tcreated=${createdSec}\tcwd=${home}\tcmd=/bin/zsh -l -i -c 'exec agy "$@"' agy`;
      const list = async () => {
        const { listSessions } = await import("../src/sessions");
        return listSessions(home, zmxOut, join(home, "status"), memoFile, {}, { since: 0, seen: {} }, {}, false, false, {}, {}, agyDir, convMemoFile, join(home, "markers.json"), join(home, "kinds.json"))[0];
      };
      const db = (status: string, at: string) => makeAgyFixture(agyDir, [{ id: conv, title: "Probe", status, updatedAt: at }]);

      db("CASCADE_RUN_STATUS_RUNNING", running);
      expect(await list()).toMatchObject({ state: "working", stateSince: hookAt });
      expect((await list()).note).toBeUndefined();

      // The approval is on screen: waiting since blimpd first saw it, and a note without the command. No prompt: this
      // session's screen shows no approval blimpd can read.
      appendFileSync(log, logText(agyLog.surfaceBash(15)));
      const before = Date.now();
      const waiting = await list();
      expect(waiting).toMatchObject({ state: "waiting", note: { status: "question", text: "Wants to run a command" } });
      expect(waiting.stateSince).toBeGreaterThanOrEqual(before);
      expect(waiting.note!.at).toBe(waiting.stateSince!);
      expect((await list()).stateSince).toBe(waiting.stateSince);
      expect((await list()).prompt).toBeUndefined();

      // Approved: working again (the hook), then done once the conversation is IDLE.
      appendFileSync(log, logText(agyLog.respond(15, true), agyLog.confirmed(15, true)));
      expect(await list()).toMatchObject({ state: "working" });
      expect((await list()).note).toBeUndefined();
      db("CASCADE_RUN_STATUS_IDLE", idle);
      writeFileSync(join(home, "status", "agy-wait.json"), JSON.stringify({ state: "done", at: hookAt + 1000, since: hookAt + 1000, sessionId: conv, event: "Stop" }));
      expect(await list()).toMatchObject({ state: "done" });

      // A question, then Esc at an approval: the cancel lines end the wait with no answer for the step.
      db("CASCADE_RUN_STATUS_RUNNING", running);
      appendFileSync(log, logText(agyLog.input, agyLog.surfaceQuestion(28)));
      expect(await list()).toMatchObject({ state: "waiting", note: { status: "question", text: "Asked a question" } });
      appendFileSync(log, logText(agyLog.answered(28), agyLog.surfaceBash(30)));
      expect(await list()).toMatchObject({ state: "waiting", note: { text: "Wants to run a command" } });
      appendFileSync(log, logText(agyLog.cancelResponse, agyLog.cancelCascade, agyLog.interruptCleared));
      expect((await list()).state).not.toBe("waiting");

      // Stale guard: a surfaced step the log never closes (agy killed mid-write, an unknown way to end it) doesn't
      // keep the "?" once the conversation is IDLE.
      appendFileSync(log, logText(agyLog.surfaceBash(31)));
      expect((await list()).state).toBe("waiting");
      db("CASCADE_RUN_STATUS_IDLE", idle);
      expect(await list()).toMatchObject({ state: "done" });
      expect((await list()).note).toBeUndefined();

      // Another session's pid (a shell someone typed agy in, or no log yet) finds no log: never waiting from it.
      db("CASCADE_RUN_STATUS_RUNNING", running);
      const { listSessions } = await import("../src/sessions");
      writeFileSync(join(convMemoFile), JSON.stringify({ "agy-other": conv }));
      const [other] = listSessions(home, `  name=agy-other\tpid=4999\tclients=0\tcreated=${createdSec}\tcwd=${home}\tcmd=agy`, join(home, "status"), memoFile, {}, { since: 0, seen: {} }, {}, false, false, {}, {}, agyDir, convMemoFile, join(home, "markers.json"), join(home, "kinds.json"));
      expect(other).toMatchObject({ sessionId: conv, state: "working" });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("running Claude, GLM, Codex, Shell, Run, and custom kinds all receive accurate harness and pill", async () => {
    const real = (await import("./fixtures/activity-lines.json")).default as Record<string, string>;
    const home = realpathSync(mkdtempSync(join(tmpdir(), "blimp-pills-")));
    try {
      mkdirSync(join(home, "sessions"));
      mkdirSync(join(home, "status"));
      mkdirSync(join(home, "projects", "-home-u-web"), { recursive: true });
      writeFileSync(join(home, "sessions", "10.json"), JSON.stringify({ sessionId: "c1", cwd: "/home/u/web", status: "idle" }));
      writeFileSync(join(home, "projects", "-home-u-web", "c1.jsonl"), real.bashCall + "\n");
      writeFileSync(join(home, "sessions", "11.json"), JSON.stringify({ sessionId: "c2", cwd: "/home/u/web", status: "idle" }));
      writeFileSync(join(home, "projects", "-home-u-web", "c2.jsonl"), real.workflowCall + "\n");
      writeFileSync(join(home, "sessions", "12.json"), JSON.stringify({ sessionId: "c3", cwd: "/home/u/web", status: "idle" }));
      writeFileSync(join(home, "projects", "-home-u-web", "c3.jsonl"), real.bashCall + "\n");

      const memoFile = join(home, "session-kinds.json");
      writeFileSync(
        memoFile,
        JSON.stringify({
          "k-claude": "claude",
          "k-glm": "claude-glm",
          "k-cmorph": "claude-morph",
          "k-gmorph": "claude-glm-morph",
          "k-codex": "codex",
          "k-sh": "shell",
          "k-pen": "penharness",
        }),
      );
      const kindsPath = join(home, "kinds.json");
      writeFileSync(
        kindsPath,
        JSON.stringify({
          kinds: [
            { id: "claude-morph", label: "Claude on Morph", command: ["claude-morph"], kind: "claude" },
            { id: "claude-glm-morph", label: "GLM + Morph", command: ["claude-glm-morph"], kind: "claude-glm" },
            { id: "penharness", label: "PenHarness", command: ["penharness"] },
          ],
          glm: { model: "GLM-9" },
        }),
      );

      const zmxOut = [
        "  name=k-claude\tpid=10\tclients=0\tcreated=5\tcwd=/home/u/web\tcmd=claude",
        "  name=k-glm\tpid=11\tclients=0\tcreated=5\tcwd=/home/u/web\tcmd=claude",
        "  name=k-cmorph\tpid=12\tclients=0\tcreated=5\tcwd=/home/u/web\tcmd=claude-morph",
        "  name=k-gmorph\tpid=13\tclients=0\tcreated=5\tcwd=/home/u/web\tcmd=claude-glm-morph",
        "  name=k-codex\tpid=14\tclients=0\tcreated=5\tcwd=/home/u/web\tcmd=codex",
        "  name=k-sh\tpid=15\tclients=0\tcreated=5\tcwd=/home/u/web\tcmd=",
        "  name=k-pen\tpid=16\tclients=0\tcreated=5\tcwd=/home/u/web\tcmd=penharness",
      ].join("\n");

      const { listSessions } = await import("../src/sessions");
      const list = listSessions(home, zmxOut, join(home, "status"), memoFile, {}, { since: 0, seen: {} }, {}, true, false, {}, {}, join(home, "no-agy"), join(home, "no-conv.json"), join(home, "no-markers.json"), kindsPath);
      const byName = Object.fromEntries(list.map((s) => [s.name, s]));

      expect(byName["k-claude"]).toMatchObject({ harness: "claude", pill: { harness: "claude", text: "Claude · Opus" }, label: "Opus" });
      expect(byName["k-glm"]).toMatchObject({ harness: "glm", pill: { harness: "glm", text: "GLM 5.3" }, label: "GLM" });
      expect(byName["k-cmorph"]).toMatchObject({ harness: "claude", pill: { harness: "claude", text: "Claude on Morph · Opus" }, label: "Claude on Morph" });
      expect(byName["k-gmorph"]).toMatchObject({ harness: "glm", pill: { harness: "glm", text: "GLM + Morph" }, label: "GLM + Morph" });
      expect(byName["k-codex"]).toMatchObject({ harness: "codex", pill: { harness: "codex", text: "Codex" }, label: "Codex" });
      expect(byName["k-sh"]).toMatchObject({ harness: "shell", pill: { harness: "shell", text: "Shell" } });
      expect(byName["k-pen"]).toMatchObject({ harness: "custom", pill: { harness: "custom", text: "PenHarness" }, label: "PenHarness" });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("markers attach by sessionId or name:<zmx>, prefer sessionId, and auto-promote name:<zmx> once sessionId appears", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "blimp-sess-markers-")));
    try {
      mkdirSync(join(home, "sessions"));
      mkdirSync(join(home, "status"));
      const markersPath = join(home, "markers.json");
      const memoFile = join(home, "session-kinds.json");
      writeFileSync(memoFile, JSON.stringify({ "s-no-id": "shell", "s-promote": "claude", "s-both": "claude" }));

      const sidPromote = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
      const sidBoth = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";

      setMarker("name:s-no-id", { kind: "icon", value: "pin" }, markersPath, 100);
      setMarker("name:s-promote", { kind: "color", value: "purple" }, markersPath, 200);
      setMarker(sidBoth, { kind: "color", value: "green" }, markersPath, 300);
      setMarker("name:s-both", { kind: "color", value: "red" }, markersPath, 400);

      // s-promote initially has no sessionId -> gets name:s-promote marker without promoting
      const zmxOut = [
        "  name=s-no-id\tpid=20\tclients=0\tcreated=5\tcwd=/tmp\tcmd=",
        "  name=s-promote\tpid=21\tclients=0\tcreated=5\tcwd=/tmp\tcmd=claude",
        "  name=s-both\tpid=22\tclients=0\tcreated=5\tcwd=/tmp\tcmd=claude",
      ].join("\n");
      writeFileSync(join(home, "sessions", "22.json"), JSON.stringify({ sessionId: sidBoth, cwd: "/tmp", status: "idle" }));

      const { listSessions } = await import("../src/sessions");
      const first = Object.fromEntries(
        listSessions(home, zmxOut, join(home, "status"), memoFile, {}, { since: 0, seen: {} }, {}, false, false, {}, {}, join(home, "no-agy"), join(home, "no-conv.json"), markersPath, join(home, "no-kinds.json")).map((s) => [s.name, s]),
      );
      expect(first["s-no-id"].marker).toEqual({ kind: "icon", value: "pin" });
      expect(first["s-promote"].marker).toEqual({ kind: "color", value: "purple" });
      expect(first["s-both"].marker).toEqual({ kind: "color", value: "green" });
      expect(readMarkers(markersPath)["name:s-promote"]).toMatchObject({ kind: "color", value: "purple" });

      // Once s-promote gets its sessionId, name:s-promote is promoted to sidPromote
      writeFileSync(join(home, "sessions", "21.json"), JSON.stringify({ sessionId: sidPromote, cwd: "/tmp", status: "idle" }));
      const second = Object.fromEntries(
        listSessions(home, zmxOut, join(home, "status"), memoFile, {}, { since: 0, seen: {} }, {}, false, false, {}, {}, join(home, "no-agy"), join(home, "no-conv.json"), markersPath, join(home, "no-kinds.json")).map((s) => [s.name, s]),
      );
      expect(second["s-promote"].marker).toEqual({ kind: "color", value: "purple" });
      const stored = readMarkers(markersPath);
      expect(stored["name:s-promote"]).toBeUndefined();
      expect(stored[sidPromote]).toMatchObject({ kind: "color", value: "purple" });
      // Existing sidBoth marker was NOT overwritten by name:s-both
      expect(stored[sidBoth]).toMatchObject({ kind: "color", value: "green" });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("a waiting agy prompt is retried immediately for 2 s, then throttled to every 1 s until answerable", async () => {
    const { agyPromptFor } = await import("../src/sessions");
    const home = realpathSync(mkdtempSync(join(tmpdir(), "blimp-agy-ask-")));
    try {
      const agyDir = join(home, "antigravity");
      const sid = "66666666-0000-0000-0000-000000000001";
      const logs = join(agyDir, "brain", sid, ".system_generated", "logs");
      mkdirSync(logs, { recursive: true });
      const ask = { name: "ask_question", args: { questions: [{ question: "Which drink?", options: ["tea", "milk"], is_multi_select: false }] } };
      const runCall = { name: "run_command", args: { CommandLine: "printf hi", toolSummary: "Print hi" } };
      writeFileSync(
        join(logs, "transcript_full.jsonl"),
        JSON.stringify({ step_index: 8, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [ask] }) +
          "\n" +
          JSON.stringify({ step_index: 10, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [runCall] }) +
          "\n",
      );
      const drawn = ["Question 1/1: Which drink?", "", "> 1. tea", "  2. milk", "  3. Write-in...", "", "  ↑/↓ Navigate · enter Select · esc Skip", "esc to cancel"].join("\n");
      let screen = "> Ask me a drink\n⣾  Working...";
      const pending = { kind: "question" as const, step: 9 };
      // Not drawn yet: a question card that can't be answered, read again immediately within 2 s.
      const first = agyPromptFor("ask-1", pending, sid, agyDir, () => screen, 1_000);
      expect(first).toMatchObject({ at: 1_000, prompt: { kind: "question", answerable: false, at: 1_000 } });
      screen = drawn;
      expect(agyPromptFor("ask-1", pending, sid, agyDir, () => screen, 1_500).prompt).toMatchObject({ kind: "question", answerable: true, at: 1_000 });
      // Answerable once: kept for the wait, the screen no longer read.
      expect(agyPromptFor("ask-1", pending, sid, agyDir, () => "", 1_800).prompt).toMatchObject({ answerable: true });

      // Still not drawn after 2 s: does NOT latch permanently; throttled to every 1000 ms until drawn.
      const late = "> Ask me a drink\n⣾  Working...";
      let ask2Reads = 0;
      let ask2Screen = late;
      const readAsk2 = () => {
        ask2Reads++;
        return ask2Screen;
      };
      expect(agyPromptFor("ask-2", pending, sid, agyDir, readAsk2, 10_000).prompt).toMatchObject({ answerable: false });
      expect(ask2Reads).toBe(1);
      // At 12_100 (> 2s, >= 1000ms since 10_000): retries.
      expect(agyPromptFor("ask-2", pending, sid, agyDir, readAsk2, 12_100).prompt).toMatchObject({ answerable: false });
      expect(ask2Reads).toBe(2);
      // At 12_200 (< 1000ms since 12_100): throttled, screen not read even if drawn now.
      ask2Screen = drawn;
      expect(agyPromptFor("ask-2", pending, sid, agyDir, readAsk2, 12_200).prompt).toMatchObject({ answerable: false });
      expect(ask2Reads).toBe(2);
      // At 13_200 (>= 1000ms since 12_100): retries and recovers answerable: true, then latches done.
      expect(agyPromptFor("ask-2", pending, sid, agyDir, readAsk2, 13_200).prompt).toMatchObject({ kind: "question", answerable: true, at: 10_000 });
      expect(ask2Reads).toBe(3);
      expect(agyPromptFor("ask-2", pending, sid, agyDir, () => "", 14_500).prompt).toMatchObject({ answerable: true });

      // Approval not drawn yet: returns no prompt initially, throttles after 2s, and recovers once drawn.
      const approvalScreen = [
        "Requesting permission for:",
        "   printf hi",
        "Run this command?",
        "> 1. Yes, run command",
        "  2. No, cancel",
      ].join("\n");
      let appReads = 0;
      let appScreen = late;
      const readApp = () => {
        appReads++;
        return appScreen;
      };
      expect(agyPromptFor("ask-3", { kind: "approval", tool: "Bash", step: 11 }, sid, agyDir, readApp, 20_000)).toEqual({ at: 20_000 });
      expect(agyPromptFor("ask-3", { kind: "approval", tool: "Bash", step: 11 }, sid, agyDir, readApp, 22_100)).toEqual({ at: 20_000 });
      expect(appReads).toBe(2);
      appScreen = approvalScreen;
      expect(agyPromptFor("ask-3", { kind: "approval", tool: "Bash", step: 11 }, sid, agyDir, readApp, 22_500)).toEqual({ at: 20_000 });
      expect(appReads).toBe(2);
      expect(agyPromptFor("ask-3", { kind: "approval", tool: "Bash", step: 11 }, sid, agyDir, readApp, 23_200)).toMatchObject({
        at: 20_000,
        prompt: { kind: "permission", tool: "Bash", answerable: true, at: 20_000 },
      });
      expect(appReads).toBe(3);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("an agy session whose hook says working is done once its conversation went idle after that hook", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "blimp-agy-idle-")));
    try {
      mkdirSync(join(home, "sessions"));
      mkdirSync(join(home, "status"));
      const agyDir = join(home, "antigravity");
      const [idleNew, idleOld, running] = ["55555555-0000-0000-0000-000000000001", "55555555-0000-0000-0000-000000000002", "55555555-0000-0000-0000-000000000003"];
      // The hooks say working at 1 010 000 ms (1970-01-01 00:16:50). Conversations changed at 00:17:00 or 00:16:40.
      makeAgyFixture(agyDir, [
        { id: idleNew, status: "CASCADE_RUN_STATUS_IDLE", updatedAt: "1970-01-01 00:17:00.000+00:00" },
        { id: idleOld, status: "CASCADE_RUN_STATUS_IDLE", updatedAt: "1970-01-01 00:16:40.000+00:00" },
        { id: running, status: "CASCADE_RUN_STATUS_RUNNING", updatedAt: "1970-01-01 00:17:00.000+00:00" },
      ]);
      const memoFile = join(home, "session-kinds.json");
      writeFileSync(memoFile, JSON.stringify({ "a-stopped": "antigravity", "a-sent": "antigravity", "a-running": "antigravity" }));
      const hook = (sessionId: string) => JSON.stringify({ state: "working", at: 1_010_000, since: 1_010_000, sessionId, event: "UserPromptSubmit" });
      writeFileSync(join(home, "status", "a-stopped.json"), hook(idleNew));
      writeFileSync(join(home, "status", "a-sent.json"), hook(idleOld));
      writeFileSync(join(home, "status", "a-running.json"), hook(running));
      // A Claude session whose hook says working, beside them: unchanged.
      writeFileSync(join(home, "sessions", "64.json"), JSON.stringify({ sessionId: "c1", status: "busy" }));
      writeFileSync(join(home, "status", "c-busy.json"), JSON.stringify({ state: "working", at: 1_010_000 }));
      const zmxOut = ["a-stopped", "a-sent", "a-running"]
        .map((n, i) => `  name=${n}\tpid=${61 + i}\tclients=0\tcreated=1000\tcwd=${home}\tcmd=agy`)
        .concat(`  name=c-busy\tpid=64\tclients=0\tcreated=1000\tcwd=${home}\tcmd=claude`)
        .join("\n");
      const { listSessions } = await import("../src/sessions");
      const list = listSessions(home, zmxOut, join(home, "status"), memoFile, {}, { since: 0, seen: {} }, {}, true, false, {}, {}, agyDir, join(home, "conv.json"), join(home, "markers.json"), join(home, "kinds.json"));
      const byName = Object.fromEntries(list.map((s) => [s.name, s]));
      // Refused or stopped with Esc: agy fires no Stop hook, but its conversation went idle after the prompt.
      expect(byName["a-stopped"]).toMatchObject({ state: "done", stateSince: 1_020_000 });
      // A prompt just sent: the hook is newer than the conversation's last change.
      expect(byName["a-sent"]).toMatchObject({ state: "working", stateSince: 1_010_000 });
      expect(byName["a-running"]).toMatchObject({ state: "working", stateSince: 1_010_000 });
      expect(byName["c-busy"]).toMatchObject({ state: "working" });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("agy's folder trust question is a wait only while nothing says agy got past it since the session began", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "blimp-agy-trust-")));
    try {
      mkdirSync(join(home, "sessions"));
      mkdirSync(join(home, "status"));
      const work = join(home, "work");
      mkdirSync(work);
      const agyDir = join(home, "antigravity");
      const conv = "44444444-4444-4444-4444-444444444444";
      // The conversation changed 20 s after the sessions began (created 1000 s).
      makeAgyFixture(agyDir, [{ id: conv, title: "Later work", status: "CASCADE_RUN_STATUS_IDLE", updatedAt: "1970-01-01 00:17:00.000+00:00" }]);
      // agy trusts a folder elsewhere, not the sessions' folder.
      writeFileSync(join(agyDir, "settings.json"), JSON.stringify({ trustedWorkspaces: [join(home, "elsewhere")] }));
      const memoFile = join(home, "session-kinds.json");
      writeFileSync(memoFile, JSON.stringify({ "t-new": "antigravity", "t-hook": "antigravity", "t-conv": "antigravity", "t-old": "antigravity" }));
      const convMemoFile = join(home, "session-conversations.json");
      writeFileSync(convMemoFile, JSON.stringify({ "t-conv": conv, "t-old": conv }));
      // A fresh hook: agy took a prompt in this session.
      writeFileSync(join(home, "status", "t-hook.json"), JSON.stringify({ state: "done", at: 1_010_000 }));
      const zmxOut = [
        `  name=t-new\tpid=51\tclients=0\tcreated=1000\tcwd=${work}\tcmd=agy`,
        `  name=t-hook\tpid=52\tclients=0\tcreated=1000\tcwd=${work}\tcmd=agy`,
        `  name=t-conv\tpid=53\tclients=0\tcreated=1000\tcwd=${work}\tcmd=agy`,
        // Started after the conversation last changed: nothing says agy got past the question.
        `  name=t-old\tpid=54\tclients=0\tcreated=1100\tcwd=${work}\tcmd=agy`,
      ].join("\n");
      const { listSessions } = await import("../src/sessions");
      const list = listSessions(home, zmxOut, join(home, "status"), memoFile, {}, { since: 0, seen: {} }, {}, true, false, {}, {}, agyDir, convMemoFile, join(home, "markers.json"), join(home, "kinds.json"));
      const byName = Object.fromEntries(list.map((s) => [s.name, s]));
      const trustNote = { status: "question", text: "Asks whether to trust this folder" };

      expect(byName["t-new"]).toMatchObject({ state: "waiting", stateSince: 1_000_000, note: { ...trustNote, at: 1_000_000 } });
      expect(byName["t-old"]).toMatchObject({ state: "waiting", stateSince: 1_100_000, note: { ...trustNote, at: 1_100_000 } });
      expect(byName["t-hook"]).toMatchObject({ state: "done" });
      expect(byName["t-hook"].note).toBeUndefined();
      expect(byName["t-conv"]).toMatchObject({ state: "done", sessionId: conv });
      expect(byName["t-conv"].note).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("stale subagent hook on disk resolves back to root Neon conversation, title, pill, and DB state (including nested depth-2 and convMemo fallback)", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "blimp-agy-sub-focus-")));
    try {
      mkdirSync(join(home, "sessions"));
      mkdirSync(join(home, "status"));
      const agyDir = join(home, "antigravity");
      const rootId = "11111111-0000-0000-0000-000000000001";
      const sub1Id = "22222222-0000-0000-0000-000000000002";
      const sub2Id = "33333333-0000-0000-0000-000000000003";
      const tRoot = "2026-12-09 20:05:00.000+00:00";
      const tSub1 = "2026-12-09 20:06:00.000+00:00";
      const tSub2 = "2026-12-09 20:07:00.000+00:00";

      makeAgyFixture(agyDir, [
        { id: rootId, title: "Main Neon task", status: "CASCADE_RUN_STATUS_RUNNING", updatedAt: tRoot, model: "gemini-4-neon-high" },
        { id: sub1Id, title: "", status: "CASCADE_RUN_STATUS_IDLE", updatedAt: tSub1, model: "gemini-4-hydrogen-high", parentId: rootId, depth: 1 },
        { id: sub2Id, title: "", status: "CASCADE_RUN_STATUS_IDLE", updatedAt: tSub2, model: "gemini-3-flash", parentId: sub1Id, depth: 2 },
      ]);

      const memoFile = join(home, "session-kinds.json");
      writeFileSync(memoFile, JSON.stringify({ "agy-d1": "antigravity", "agy-d2": "antigravity", "agy-memo": "antigravity" }));
      const convMemoFile = join(home, "session-conversations.json");
      // agy-d1 and agy-d2 have no convMemo entry; agy-memo falls back to convMemo
      writeFileSync(convMemoFile, JSON.stringify({ "agy-memo": sub1Id }));

      const createdSec = Math.floor(Date.parse("2026-12-09T20:00:00.000Z") / 1000);
      const subHookAt = Date.parse("2026-12-09T20:06:30.000Z");
      // Depth-1 helper wrote a Stop/done hook onto agy-d1's status file while root Neon is still RUNNING
      writeFileSync(join(home, "status", "agy-d1.json"), JSON.stringify({ state: "done", at: subHookAt, since: subHookAt, sessionId: sub1Id, event: "Stop" }));
      // Depth-2 helper wrote a Stop/done hook onto agy-d2's status file
      writeFileSync(join(home, "status", "agy-d2.json"), JSON.stringify({ state: "done", at: subHookAt + 1000, since: subHookAt + 1000, sessionId: sub2Id, event: "Stop" }));

      const zmxOut = [
        `  name=agy-d1\tpid=71\tclients=1\tcreated=${createdSec}\tcwd=${home}\tcmd=agy`,
        `  name=agy-d2\tpid=72\tclients=0\tcreated=${createdSec}\tcwd=${home}\tcmd=agy`,
        `  name=agy-memo\tpid=73\tclients=0\tcreated=${createdSec}\tcwd=${home}\tcmd=agy --resume ${rootId}`,
      ].join("\n");

      const { listSessions } = await import("../src/sessions");
      const list = listSessions(
        home,
        zmxOut,
        join(home, "status"),
        memoFile,
        {},
        { since: 0, seen: {} },
        {},
        true,
        false,
        {},
        {},
        agyDir,
        convMemoFile,
        join(home, "markers.json"),
        join(home, "kinds.json"),
      );
      const byName = Object.fromEntries(list.map((s) => [s.name, s]));

      for (const name of ["agy-d1", "agy-d2", "agy-memo"]) {
        expect(byName[name]).toMatchObject({
          sessionId: rootId,
          title: "Main Neon task",
          model: "gemini-4-neon-high",
          pill: { harness: "antigravity", text: "AGY · Neon" },
          state: "working",
          stateSince: Date.parse("2026-12-09T20:05:00.000Z"),
          updatedAt: Date.parse("2026-12-09T20:05:00.000Z"),
        });
      }

      // Once root conversation goes IDLE, state becomes done (even if subagent hook on disk had said working)
      makeAgyFixture(agyDir, [
        { id: rootId, title: "Main Neon task", status: "CASCADE_RUN_STATUS_IDLE", updatedAt: "2026-12-09 20:08:00.000+00:00", model: "gemini-4-neon-high" },
        { id: sub1Id, title: "", status: "CASCADE_RUN_STATUS_RUNNING", updatedAt: tSub1, model: "gemini-4-hydrogen-high", parentId: rootId, depth: 1 },
      ]);
      writeFileSync(join(home, "status", "agy-d1.json"), JSON.stringify({ state: "working", at: Date.parse("2026-12-09T20:09:00.000Z"), sessionId: sub1Id, event: "PostToolUse" }));
      const after = listSessions(
        home,
        zmxOut,
        join(home, "status"),
        memoFile,
        {},
        { since: 0, seen: {} },
        {},
        true,
        false,
        {},
        {},
        agyDir,
        convMemoFile,
        join(home, "markers.json"),
        join(home, "kinds.json"),
      );
      const byNameAfter = Object.fromEntries(after.map((s) => [s.name, s]));
      expect(byNameAfter["agy-d1"]).toMatchObject({
        sessionId: rootId,
        title: "Main Neon task",
        model: "gemini-4-neon-high",
        pill: { harness: "antigravity", text: "AGY · Neon" },
        state: "done",
        stateSince: Date.parse("2026-12-09T20:08:00.000Z"),
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("live Codex sessions: auto-detection, codexSummary enrichment, and threads overrides", () => {
  test("detects codex from cmd/shell, enriches title, model, pill, effort, transcript, context, updatedAt, and respects threads overrides", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "blimp-codex-sess-")));
    try {
      mkdirSync(join(home, "sessions"));
      mkdirSync(join(home, "status"));
      const codexDataDir = join(home, "codex");
      const proj = join(home, "proj");
      const projNoCtx = join(home, "proj-noctx");
      mkdirSync(proj, { recursive: true });
      mkdirSync(projNoCtx, { recursive: true });

      const idHook = "019c0000-0000-7000-8000-000000000001";
      const idMemo = "019c0000-0000-7000-8000-000000000002";
      const idCwd = "019c0000-0000-7000-8000-000000000003";

      const rolloutDir = join(codexDataDir, "sessions", "2026", "12", "11");
      mkdirSync(rolloutDir, { recursive: true });
      const rHook = join(rolloutDir, `rollout-2026-12-11T10-00-00-${idHook}.jsonl`);
      const rWalk = join(rolloutDir, `rollout-2026-12-11T10-01-00-${idMemo}.jsonl`);
      const rCwd = join(rolloutDir, `rollout-2026-12-11T10-02-00-${idCwd}.jsonl`);

      writeFileSync(
        rHook,
        JSON.stringify({
          type: "event_msg",
          payload: {
            type: "token_count",
            info: {
              model_context_window: 272_000,
              last_token_usage: { input_tokens: 40_000, cached_input_tokens: 30_000, output_tokens: 2_000, total_tokens: 42_000 },
              total_token_usage: { total_tokens: 900_000 },
            },
          },
        }) + "\n",
      );
      writeFileSync(rWalk, "{}\n");
      writeFileSync(rCwd, "{}\n");

      const createdSec = 1_796_000_000;
      const createdMs = createdSec * 1000;
      const db = new Database(join(codexDataDir, "state_5.sqlite"));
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
      const ins = db.prepare(
        "INSERT INTO threads (id, rollout_path, cwd, title, model, reasoning_effort, tokens_used, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      ins.run(idHook, rHook, proj, "Fix Codex auth", "gpt-6.2-astra", "ULTRA", 900_000, createdMs, createdMs + 5_000);
      ins.run(idMemo, null, projNoCtx, "Read notes/2026-12-11/HANDOFF-a.md and do it", "gpt-6-luna", "high", 15_000, createdMs, createdMs + 9_000);
      ins.run(idCwd, rCwd, projNoCtx, "Auto matched by cwd", "gpt-6.1-terra", "medium", 8_000, createdMs + 1000, createdMs + 12_000);
      db.close();

      const memoFile = join(home, "session-kinds.json");
      writeFileSync(memoFile, JSON.stringify({ "cx-shell": "shell", "cx-memo": "codex", "cx-login": "codex-login" }));
      const convMemoFile = join(home, "session-conversations.json");
      writeFileSync(convMemoFile, JSON.stringify({ "cx-memo": idMemo }));
      const threadsPath = join(home, "threads.json");
      const { recordSegment, setThreadEffort } = await import("../src/threads");
      recordSegment(
        "cx-memo",
        { kind: "claude", harness: "claude", label: "Claude · Opus", endedAt: createdMs + 2000, switchedTo: "Codex · GPT-6-Luna" },
        "Preserved Codex Thread Title",
        threadsPath,
      );
      setThreadEffort("cx-memo", { level: "max", at: createdMs + 3000 }, undefined, threadsPath);

      // Fresh hook for cx-shell overrides updatedAt and provides sessionId
      const hookAt = createdMs + 20_000;
      writeFileSync(join(home, "status", "cx-shell.json"), JSON.stringify({ state: "working", at: hookAt, since: hookAt - 1000, sessionId: idHook }));

      const zmxOut = [
        `  name=cx-auto\tpid=71\tclients=0\tcreated=${createdSec}\tcwd=${projNoCtx}\tcmd=/usr/local/bin/codex`,
        `  name=cx-shell\tpid=72\tclients=1\tcreated=${createdSec}\tcwd=${proj}\tcmd=codex`,
        `  name=cx-memo\tpid=73\tclients=0\tcreated=${createdSec}\tcwd=${projNoCtx}\tcmd=codex`,
        `  name=cx-new\tpid=74\tclients=0\tcreated=${createdSec}\tcwd=${home}\tcmd=codex`,
        `  name=cx-login\tpid=75\tclients=0\tcreated=${createdSec}\tcwd=${home}\tcmd=codex login --device-auth`,
      ].join("\n");

      const { listSessions } = await import("../src/sessions");
      const list = listSessions(
        home,
        zmxOut,
        join(home, "status"),
        memoFile,
        {},
        { since: 0, seen: {} },
        {},
        true,
        false,
        {},
        {},
        join(home, "no-agy"),
        convMemoFile,
        join(home, "markers.json"),
        join(home, "no-kinds.json"),
        {},
        threadsPath,
        codexDataDir,
      );
      const byName = Object.fromEntries(list.map((s) => [s.name, s]));

      // Auto-detected from cmd and matched by cwd when hook/convMemo absent; context omitted since rollout has no model_context_window
      expect(byName["cx-auto"]).toMatchObject({
        kind: "codex",
        harness: "codex",
        chat: true,
        label: "Codex",
        pill: { harness: "codex", text: "Codex · GPT-6.1 Terra" },
        sessionId: idCwd,
        transcript: rCwd,
        title: "Auto matched by cwd",
        model: "gpt-6.1-terra",
        effort: "medium",
        updatedAt: createdMs + 12_000,
      });
      expect(byName["cx-auto"]).not.toHaveProperty("context");

      // Shell promoted to codex, fresh hook sessionId + updatedAt, rolloutPath + model_context_window -> context
      expect(byName["cx-shell"]).toMatchObject({
        kind: "codex",
        harness: "codex",
        chat: true,
        pill: { harness: "codex", text: "Codex · GPT-6.2-Astra" },
        sessionId: idHook,
        transcript: rHook,
        title: "Fix Codex auth",
        model: "gpt-6.2-astra",
        effort: "ultra",
        context: { used: 42_000, limit: 272_000 },
        state: "working",
        updatedAt: hookAt,
      });

      // convMemo + walk fallback + threads.json title/effort overrides
      expect(byName["cx-memo"]).toMatchObject({
        kind: "codex",
        harness: "codex",
        chat: true,
        pill: { harness: "codex", text: "Codex · GPT-6-Luna" },
        sessionId: idMemo,
        transcript: rWalk,
        title: "Preserved Codex Thread Title",
        model: "gpt-6-luna",
        effort: "max",
        updatedAt: createdMs + 9_000,
      });

      // Brand-new Codex session before DB row or hook: falls back to z.name and plain "Codex" pill
      expect(byName["cx-new"]).toMatchObject({
        kind: "codex",
        harness: "codex",
        chat: true,
        pill: { harness: "codex", text: "Codex" },
        title: "cx-new",
        state: "unknown",
      });
      expect(byName["cx-new"].sessionId).toBeUndefined();

      // codex-login is terminal-only (no chat: true, no Codex enrichment)
      expect(byName["cx-login"]).toMatchObject({
        kind: "codex-login",
        harness: "codex",
        label: "Codex sign-in",
        pill: { harness: "codex", text: "Codex sign-in" },
      });
      expect(byName["cx-login"].chat).toBeUndefined();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("uses last_token_usage for context (never cumulative tokens_used) and treats stale PermissionRequest hooks as working when auto-approving", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "blimp-codex-fix-")));
    try {
      mkdirSync(join(home, "sessions"));
      mkdirSync(join(home, "status"));
      const codexAutoDir = join(home, "codex-auto");
      const codexDefaultDir = join(home, "codex-default");
      const rolloutAutoDir = join(codexAutoDir, "sessions", "2026", "12", "12");
      const rolloutDefDir = join(codexDefaultDir, "sessions", "2026", "12", "12");
      mkdirSync(rolloutAutoDir, { recursive: true });
      mkdirSync(rolloutDefDir, { recursive: true });

      const idAuto = "019c0000-0000-7000-8000-000000000101";
      const idCompact = "019c0000-0000-7000-8000-000000000102";
      const idCfgAuto = "019c0000-0000-7000-8000-000000000103";
      const idUser = "019c0000-0000-7000-8000-000000000104";
      const idDef = "019c0000-0000-7000-8000-000000000105";

      const rAuto = join(rolloutAutoDir, `rollout-${idAuto}.jsonl`);
      writeFileSync(
        rAuto,
        [
          JSON.stringify({ type: "turn_context", payload: { approvals_reviewer: "auto_review", approval_policy: "on-request", model_context_window: 258_400 } }),
          JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { model_context_window: 258_400, last_token_usage: { total_tokens: 64_000 }, total_token_usage: { total_tokens: 2_798_323 } } } }),
        ].join("\n") + "\n",
      );

      const rCompact = join(rolloutAutoDir, `rollout-${idCompact}.jsonl`);
      writeFileSync(
        rCompact,
        [
          JSON.stringify({ type: "turn_context", payload: { approval_policy: "never", model_context_window: 258_400 } }),
          JSON.stringify({ type: "event_msg", payload: { type: "token_count", info: { model_context_window: 258_400, last_token_usage: { total_tokens: 200_000 } } } }),
          JSON.stringify({ type: "compacted" }),
        ].join("\n") + "\n",
      );

      const rCfgAuto = join(rolloutAutoDir, `rollout-${idCfgAuto}.jsonl`);
      writeFileSync(rCfgAuto, "{}\n");

      const rUser = join(rolloutAutoDir, `rollout-${idUser}.jsonl`);
      writeFileSync(
        rUser,
        JSON.stringify({ type: "turn_context", payload: { approvals_reviewer: "user", approval_policy: "on-request" } }) + "\n",
      );

      const rDef = join(rolloutDefDir, `rollout-${idDef}.jsonl`);
      writeFileSync(rDef, "{}\n");

      // codexAutoDir has config.toml auto_review
      writeFileSync(join(codexAutoDir, "config.toml"), 'approvals_reviewer = "auto_review"\napproval_policy = "on-request"\n');

      const createdSec = 1_796_000_000;
      const createdMs = createdSec * 1000;
      const hookAt = createdMs + 10_000;
      const since = createdMs + 2_000;

      const makeDb = (dir: string, rows: [string, string, number][]) => {
        const db = new Database(join(dir, "state_5.sqlite"));
        db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, tokens_used INTEGER, created_at_ms INTEGER, updated_at_ms INTEGER);");
        const ins = db.prepare("INSERT INTO threads (id, rollout_path, cwd, tokens_used, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?)");
        for (const [id, rp, tok] of rows) ins.run(id, rp, home, tok, createdMs, createdMs + 5000);
        db.close();
      };
      makeDb(codexAutoDir, [
        [idAuto, rAuto, 2_798_323],
        [idCompact, rCompact, 2_798_323],
        [idCfgAuto, rCfgAuto, 50_000],
        [idUser, rUser, 50_000],
      ]);
      makeDb(codexDefaultDir, [[idDef, rDef, 50_000]]);

      for (const [name, sid] of [
        ["cx-auto", idAuto],
        ["cx-compact", idCompact],
        ["cx-cfg", idCfgAuto],
        ["cx-user", idUser],
        ["cx-def", idDef],
      ]) {
        writeFileSync(
          join(home, "status", `${name}.json`),
          JSON.stringify({ state: "waiting", at: hookAt, since, sessionId: sid, event: "PermissionRequest" }),
        );
      }

      const { listSessions } = await import("../src/sessions");
      const listWith = (zmxOut: string, cxDir: string) =>
        Object.fromEntries(
          listSessions(
            home,
            zmxOut,
            join(home, "status"),
            join(home, "no-memo.json"),
            {},
            { since: 0, seen: {} },
            {},
            true,
            false,
            {},
            {},
            join(home, "no-agy"),
            join(home, "no-conv.json"),
            join(home, "markers.json"),
            join(home, "no-kinds.json"),
            {},
            join(home, "threads.json"),
            cxDir,
          ).map((s) => [s.name, s]),
        );

      const autoMap = listWith(
        [
          `  name=cx-auto\tpid=81\tclients=0\tcreated=${createdSec}\tcwd=${home}\tcmd=codex`,
          `  name=cx-compact\tpid=82\tclients=0\tcreated=${createdSec}\tcwd=${home}\tcmd=codex`,
          `  name=cx-cfg\tpid=83\tclients=0\tcreated=${createdSec}\tcwd=${home}\tcmd=codex`,
          `  name=cx-user\tpid=84\tclients=0\tcreated=${createdSec}\tcwd=${home}\tcmd=codex`,
        ].join("\n"),
        codexAutoDir,
      );

      expect(autoMap["cx-auto"]).toMatchObject({
        state: "working",
        stateSince: since,
        context: { used: 64_000, limit: 258_400 },
      });
      expect(autoMap["cx-compact"]).toMatchObject({ state: "working", stateSince: since });
      expect(autoMap["cx-compact"]).not.toHaveProperty("context");
      expect(autoMap["cx-cfg"]).toMatchObject({ state: "working", stateSince: since });
      expect(autoMap["cx-user"]).toMatchObject({ state: "waiting", stateSince: since });

      const defMap = listWith(`  name=cx-def\tpid=85\tclients=0\tcreated=${createdSec}\tcwd=${home}\tcmd=codex`, codexDefaultDir);
      expect(defMap["cx-def"]).toMatchObject({ state: "waiting", stateSince: since });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("saved threadModel in listSessions", () => {
  test("immediately shows switched model and pill when savedModel.at >= replyAt (Claude, GLM, Antigravity, Codex) and yields to newer replies", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "blimp-saved-model-")));
    try {
      mkdirSync(join(home, "sessions"));
      mkdirSync(join(home, "status"));
      mkdirSync(join(home, "projects", "-home-u-proj"), { recursive: true });
      const agyDir = join(home, "antigravity");
      const codexDataDir = join(home, "codex");
      mkdirSync(codexDataDir, { recursive: true });

      const t1 = Date.UTC(2026, 11, 10, 10, 0, 0);
      const tSwitch = t1 + 10_000;
      const tNewReply = t1 + 20_000;

      // 1. Claude session with reply at t1 and newer process info.updatedAt (restarted)
      const cSid = "11111111-1111-1111-1111-111111111111";
      const cLog = join(home, "projects", "-home-u-proj", `${cSid}.jsonl`);
      writeFileSync(join(home, "sessions", "101.json"), JSON.stringify({ sessionId: cSid, cwd: home, status: "idle", updatedAt: tSwitch + 1000 }));
      writeFileSync(
        cLog,
        JSON.stringify({
          type: "assistant",
          uuid: "ca1",
          timestamp: new Date(t1).toISOString(),
          message: { model: "claude-opus-5-5", usage: { input_tokens: 10 }, content: [{ type: "text", text: "old reply" }] },
        }) + "\n",
      );

      // 2. Claude session with no reply yet (uses info.updatedAt fallback)
      const cfSid = "22222222-2222-2222-2222-222222222222";
      const cfLog = join(home, "projects", "-home-u-proj", `${cfSid}.jsonl`);
      writeFileSync(join(home, "sessions", "102.json"), JSON.stringify({ sessionId: cfSid, cwd: home, status: "idle", updatedAt: t1 }));
      writeFileSync(cfLog, JSON.stringify({ type: "user", uuid: "fu1", timestamp: new Date(t1).toISOString(), message: { content: "hi" } }) + "\n");

      // 3. GLM session with reply at t1
      const gSid = "33333333-3333-3333-3333-333333333333";
      const gLog = join(home, "projects", "-home-u-proj", `${gSid}.jsonl`);
      writeFileSync(join(home, "sessions", "103.json"), JSON.stringify({ sessionId: gSid, cwd: home, status: "idle" }));
      writeFileSync(
        gLog,
        JSON.stringify({
          type: "assistant",
          uuid: "ga1",
          timestamp: new Date(t1).toISOString(),
          message: { model: "GLM-5.3", usage: { input_tokens: 10 }, content: [{ type: "text", text: "glm reply" }] },
        }) + "\n",
      );

      // 4. Antigravity session updated at t1 with gemini-4-hydrogen-high
      const aSid = "44444444-4444-4444-4444-444444444444";
      makeAgyFixture(agyDir, [
        { id: aSid, title: "Agy task", status: "CASCADE_RUN_STATUS_IDLE", updatedAt: "2026-12-10 10:00:00.000+00:00", model: "gemini-4-hydrogen-high" },
      ]);

      // 5. Codex session updated at t1 with gpt-6.2-astra
      const xSid = "019c0000-0000-7000-8000-000000000099";
      const db = new Database(join(codexDataDir, "state_5.sqlite"));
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
        "INSERT INTO threads (id, cwd, title, model, reasoning_effort, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(xSid, home, "Codex task", "gpt-6.2-astra", "high", t1);
      db.close();

      const memoFile = join(home, "session-kinds.json");
      writeFileSync(
        memoFile,
        JSON.stringify({
          "c-1": "claude",
          "c-fresh": "claude",
          "g-1": "claude-glm",
          "a-1": "antigravity",
          "x-1": "codex",
        }),
      );
      const convMemoFile = join(home, "session-conversations.json");
      writeFileSync(convMemoFile, JSON.stringify({ "a-1": aSid, "x-1": xSid }));

      const threadsPath = join(home, "threads.json");
      const { setThreadModel } = await import("../src/threads");
      setThreadModel("c-1", { id: "sonnet", at: tSwitch }, undefined, threadsPath);
      setThreadModel("c-fresh", { id: "haiku", at: t1 }, undefined, threadsPath); // boundary: savedModel.at === replyAt
      setThreadModel("g-1", { id: "GLM-5.3-Flash", at: tSwitch }, undefined, threadsPath);
      setThreadModel("a-1", { id: "gemini-4-neon", at: tSwitch }, undefined, threadsPath);
      setThreadModel("x-1", { id: "gpt-6-luna", at: tSwitch }, undefined, threadsPath);

      const createdSec = Math.floor(t1 / 1000) - 60;
      const zmxOut = [
        `  name=c-1\tpid=101\tclients=0\tcreated=${createdSec}\tcwd=${home}\tcmd=claude`,
        `  name=c-fresh\tpid=102\tclients=0\tcreated=${createdSec}\tcwd=${home}\tcmd=claude`,
        `  name=g-1\tpid=103\tclients=0\tcreated=${createdSec}\tcwd=${home}\tcmd=claude`,
        `  name=a-1\tpid=104\tclients=0\tcreated=${createdSec}\tcwd=${home}\tcmd=agy`,
        `  name=x-1\tpid=105\tclients=0\tcreated=${createdSec}\tcwd=${home}\tcmd=codex`,
      ].join("\n");

      const { listSessions } = await import("../src/sessions");
      const runList = () =>
        Object.fromEntries(
          listSessions(
            home,
            zmxOut,
            join(home, "status"),
            memoFile,
            {},
            { since: 0, seen: {} },
            {},
            true,
            false,
            {},
            {},
            agyDir,
            convMemoFile,
            join(home, "markers.json"),
            join(home, "no-kinds.json"),
            {},
            threadsPath,
            codexDataDir,
          ).map((s) => [s.name, s]),
        );

      const beforeReply = runList();
      expect(beforeReply["c-1"]).toMatchObject({
        model: "sonnet",
        pill: { harness: "claude", text: "Claude · Sonnet" },
        label: "Sonnet",
      });
      expect(beforeReply["c-fresh"]).toMatchObject({
        model: "haiku",
        pill: { harness: "claude", text: "Claude · Haiku" },
        label: "Haiku",
      });
      expect(beforeReply["g-1"]).toMatchObject({
        model: "GLM-5.3-Flash",
        pill: { harness: "glm", text: "GLM 5.3-Flash" },
        label: "GLM",
      });
      expect(beforeReply["a-1"]).toMatchObject({
        model: "gemini-4-neon",
        pill: { harness: "antigravity", text: "AGY · Neon" },
        label: "Antigravity",
      });
      expect(beforeReply["x-1"]).toMatchObject({
        model: "gpt-6-luna",
        pill: { harness: "codex", text: "Codex · GPT-6-Luna" },
        label: "Codex",
      });

      // Now newer replies arrive (replyAt > savedModel.at) for Claude, GLM, Antigravity, and Codex.
      appendFileSync(
        cLog,
        JSON.stringify({
          type: "assistant",
          uuid: "ca2",
          timestamp: new Date(tNewReply).toISOString(),
          message: { model: "claude-haiku-4-5", usage: { input_tokens: 12 }, content: [{ type: "text", text: "new reply" }] },
        }) + "\n",
      );
      appendFileSync(
        gLog,
        JSON.stringify({
          type: "assistant",
          uuid: "ga2",
          timestamp: new Date(tNewReply).toISOString(),
          message: { model: "GLM-5.3", usage: { input_tokens: 12 }, content: [{ type: "text", text: "new glm reply" }] },
        }) + "\n",
      );
      makeAgyFixture(agyDir, [
        { id: aSid, title: "Agy task", status: "CASCADE_RUN_STATUS_IDLE", updatedAt: "2026-12-10 10:00:20.000+00:00", model: "gemini-4-carbon-low" },
      ]);
      const db2 = new Database(join(codexDataDir, "state_5.sqlite"));
      db2.prepare("UPDATE threads SET model = ?, updated_at_ms = ? WHERE id = ?").run("gpt-6.1-terra", tNewReply, xSid);
      db2.close();

      const afterReply = runList();
      expect(afterReply["c-1"]).toMatchObject({
        model: "claude-haiku-4-5",
        pill: { harness: "claude", text: "Claude · Haiku" },
        label: "Haiku",
      });
      expect(afterReply["g-1"]).toMatchObject({
        model: "GLM-5.3",
        pill: { harness: "glm", text: "GLM 5.3" },
        label: "GLM",
      });
      expect(afterReply["a-1"]).toMatchObject({
        model: "gemini-4-carbon-low",
        pill: { harness: "antigravity", text: "AGY · Carbon" },
        label: "Antigravity",
      });
      expect(afterReply["x-1"]).toMatchObject({
        model: "gpt-6.1-terra",
        pill: { harness: "codex", text: "Codex · GPT-6.1 Terra" },
        label: "Codex",
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("zmxListAsync coalescing, caching, and warmSessionScreens", () => {
  function fakeProc(out: string, opts: { code?: number; signal?: string | null; delayMs?: number } = {}) {
    const { code = 0, signal = null, delayMs = 0 } = opts;
    const exited = delayMs ? Bun.sleep(delayMs).then(() => code) : Promise.resolve(code);
    const stdout = new ReadableStream({
      async start(controller) {
        if (delayMs) await Bun.sleep(delayMs);
        controller.enqueue(new TextEncoder().encode(out));
        controller.close();
      },
    });
    return { stdout, exited, signalCode: signal } as any;
  }

  test("a session lookup refreshes a cached miss but never retries a fresh miss", async () => {
    invalidateZmxListCache();
    const spawn = spyOn(Bun, "spawn").mockImplementation(() => fakeProc(""));
    try {
      const opts = { maxAgeMs: 400 };
      expect(await findSession("new-chat", opts)).toBeUndefined();
      expect(spawn).toHaveBeenCalledTimes(1);
      spawn.mockImplementation(() => fakeProc("  name=new-chat\tpid=10\tclients=0\tcreated=1\tcwd=/tmp\tcmd=sh"));
      expect((await findSession("new-chat", opts))?.name).toBe("new-chat");
      expect((await findSession("new-chat", opts))?.name).toBe("new-chat");
      expect(spawn).toHaveBeenCalledTimes(2);
    } finally {
      spawn.mockRestore();
      invalidateZmxListCache();
    }
  });

  test("coalesces simultaneous calls, refreshes sequentially by default, caches when maxAgeMs is set, isolates by ZMX_DIR, invalidates, and skips caching failures", async () => {
    const dirA = mkdtempSync(join(tmpdir(), "blimp-zmx-a-"));
    const dirB = mkdtempSync(join(tmpdir(), "blimp-zmx-b-"));
    chmodSync(dirA, 0o700);
    chmodSync(dirB, 0o700);
    const prevZmxDir = process.env.ZMX_DIR;
    process.env.ZMX_DIR = dirA;
    invalidateZmxListCache();

    let calls = 0;
    let nextProc = () => fakeProc(`  name=a-${calls}\tpid=1\tclients=0\tcreated=1\tcwd=/tmp\tcmd=claude`, { delayMs: 30 });
    const spawnSpy = spyOn(Bun, "spawn").mockImplementation(() => {
      calls++;
      return nextProc();
    });
    try {
      // Simultaneous calls coalesce into a single spawn
      const [r1, r2, r3] = await Promise.all([zmxListAsync(), zmxListAsync(), zmxListAsync({ maxAgeMs: 400 })]);
      expect(calls).toBe(1);
      expect(r1).toBe(r2);
      expect(r2).toBe(r3);
      expect(r1).toContain("name=a-1");

      // Caller with maxAgeMs reuses completed cached result within TTL
      expect(await zmxListAsync({ maxAgeMs: 400 })).toBe(r1);
      expect(calls).toBe(1);

      // Default caller (no maxAgeMs) always refreshes sequentially and updates the cache
      nextProc = () => fakeProc("  name=a-fresh\tpid=2\tclients=0\tcreated=1\tcwd=/tmp\tcmd=claude");
      expect(await zmxListAsync()).toContain("name=a-fresh");
      expect(calls).toBe(2);
      expect(await zmxListAsync({ maxAgeMs: 400 })).toContain("name=a-fresh");
      expect(calls).toBe(2);

      // Different ZMX_DIR does not collide with dirA cache
      process.env.ZMX_DIR = dirB;
      nextProc = () => fakeProc("  name=b-1\tpid=3\tclients=0\tcreated=1\tcwd=/tmp\tcmd=claude");
      expect(await zmxListAsync({ maxAgeMs: 400 })).toContain("name=b-1");
      expect(calls).toBe(3);

      // Switching back to dirA still hits dirA cache when maxAgeMs is set
      process.env.ZMX_DIR = dirA;
      expect(await zmxListAsync({ maxAgeMs: 400 })).toContain("name=a-fresh");
      expect(calls).toBe(3);

      // invalidateZmxListCache forces a new spawn even for maxAgeMs callers
      invalidateZmxListCache();
      nextProc = () => fakeProc("  name=a-after-inv\tpid=4\tclients=0\tcreated=1\tcwd=/tmp\tcmd=claude");
      expect(await zmxListAsync({ maxAgeMs: 400 })).toContain("name=a-after-inv");
      expect(calls).toBe(4);

      // Non-zero exit and timed-out (signalCode) spawns are NOT cached
      invalidateZmxListCache();
      nextProc = () => fakeProc("", { code: 1 });
      expect(await zmxListAsync({ maxAgeMs: 400 })).toBe("");
      expect(calls).toBe(5);
      nextProc = () => fakeProc("partial", { code: 137, signal: "SIGKILL" });
      expect(await zmxListAsync({ maxAgeMs: 400 })).toBe("");
      expect(calls).toBe(6);
      nextProc = () => fakeProc("  name=recovered\tpid=5\tclients=0\tcreated=1\tcwd=/tmp\tcmd=claude");
      expect(await zmxListAsync({ maxAgeMs: 400 })).toContain("name=recovered");
      expect(calls).toBe(7);
    } finally {
      spawnSpy.mockRestore();
      invalidateZmxListCache();
      if (prevZmxDir === undefined) delete process.env.ZMX_DIR;
      else process.env.ZMX_DIR = prevZmxDir;
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  test("warmSessionScreens pre-fetches screens asynchronously so listSessions avoids Bun.spawnSync", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "blimp-warm-")));
    const zDir = mkdtempSync(join(tmpdir(), "blimp-warm-zmx-"));
    chmodSync(zDir, 0o700);
    const prevZmxDir = process.env.ZMX_DIR;
    process.env.ZMX_DIR = zDir;

    mkdirSync(join(home, "sessions"));
    mkdirSync(join(home, "status"));
    writeFileSync(join(home, "sessions", "42.json"), JSON.stringify({ sessionId: "s-warm-1", cwd: home, status: "waiting" }));
    const prompt = { kind: "permission", tool: "Bash", summary: "Ran ls", options: ["Yes", "No"], keys: ["1", "\x1b"], answerable: true };
    const hookAt = Date.now();
    writeFileSync(join(home, "status", "warm-perm.json"), JSON.stringify({ state: "waiting", at: hookAt, event: "PermissionRequest", prompt }));

    const zmxOut = [
      `  name=warm-perm\tpid=42\tclients=1\tcreated=5\tcwd=${home}\tcmd=claude`,
      `  name=warm-trust\tpid=43\tclients=1\tcreated=5\tcwd=${home}\tcmd=claude`,
      `  name=warm-shell\tpid=44\tclients=0\tcreated=5\tcwd=${home}\tcmd=`,
    ].join("\n");

    const warmed: string[] = [];
    const spawnSpy = spyOn(Bun, "spawn").mockImplementation((cmd: any) => {
      const args = cmd as string[];
      if (args[1] === "history") warmed.push(args[2]);
      const screen =
        args[2] === "warm-trust"
          ? [
              "Accessing workspace:",
              home,
              "Quick safety check: Is this a project you created or one you trust?",
              "❯ No, exit",
              "  Yes, I trust this folder",
              "Enter to confirm",
            ].join("\n")
          : "Do you want to proceed?\n❯ 1. Yes\n  2. Yes, allow always\n  3. No\n";
      return fakeProc(screen);
    });
    const syncSpy = spyOn(Bun, "spawnSync");
    try {
      await warmSessionScreens(
        zmxOut,
        home,
        join(home, "status"),
        join(home, "no-agy"),
        join(home, "no-kinds-memo.json"),
        join(home, "no-conv.json"),
        join(home, "no-kinds.json"),
      );
      expect(warmed.sort()).toEqual(["warm-perm", "warm-trust"]);

      const { listSessions } = await import("../src/sessions");
      const rows = listSessions(
        home,
        zmxOut,
        join(home, "status"),
        join(home, "no-kinds-memo.json"),
        {},
        { since: 0, seen: {} },
        {},
        false,
        false,
        {},
        {},
        join(home, "no-agy"),
        join(home, "no-conv.json"),
        join(home, "no-markers.json"),
        join(home, "no-kinds.json"),
      );
      expect(syncSpy).not.toHaveBeenCalled();
      const byName = Object.fromEntries(rows.map((r) => [r.name, r]));
      expect(byName["warm-trust"].prompt?.kind).toBe("trust");
      expect(byName["warm-perm"].prompt?.options).toContain("Yes, allow always");
    } finally {
      spawnSpy.mockRestore();
      syncSpy.mockRestore();
      if (prevZmxDir === undefined) delete process.env.ZMX_DIR;
      else process.env.ZMX_DIR = prevZmxDir;
      rmSync(home, { recursive: true, force: true });
      rmSync(zDir, { recursive: true, force: true });
    }
  });

  test("warmSessionScreens resolves an Antigravity subagent hookSessionId to the root conversation before checking status", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "blimp-warm-agy-")));
    const zDir = mkdtempSync(join(tmpdir(), "blimp-warm-agy-zmx-"));
    chmodSync(zDir, 0o700);
    const prevZmxDir = process.env.ZMX_DIR;
    process.env.ZMX_DIR = zDir;

    mkdirSync(join(home, "sessions"));
    mkdirSync(join(home, "status"));
    const agyDir = join(home, "antigravity");
    const rootId = "aaaa1111-0000-0000-0000-000000000001";
    const subId = "bbbb2222-0000-0000-0000-000000000002";
    const createdSec = Math.floor(Date.now() / 1000) - 30;
    makeAgyFixture(agyDir, [
      { id: rootId, title: "Main Neon", status: "CASCADE_RUN_STATUS_RUNNING", updatedAt: new Date(createdSec * 1000 + 5000).toISOString(), model: "gemini-4-neon-high" },
      { id: subId, title: "", status: "CASCADE_RUN_STATUS_IDLE", updatedAt: new Date(createdSec * 1000 + 6000).toISOString(), model: "gemini-3-flash", parentId: rootId, depth: 1 },
    ]);
    mkdirSync(join(agyDir, "log"), { recursive: true });
    writeFileSync(join(agyDir, "log", "cli-20261210_230724.log"), logText(agyLog.start(888), agyLog.input, agyLog.surfaceBash(15)));
    writeFileSync(join(home, "status", "warm-agy.json"), JSON.stringify({ state: "done", at: createdSec * 1000 + 7000, sessionId: subId, event: "Stop" }));
    const memoFile = join(home, "session-kinds.json");
    writeFileSync(memoFile, JSON.stringify({ "warm-agy": "antigravity" }));

    const zmxOut = `  name=warm-agy\tpid=888\tclients=1\tcreated=${createdSec}\tcwd=${home}\tcmd=agy`;
    const warmed: string[] = [];
    const spawnSpy = spyOn(Bun, "spawn").mockImplementation((cmd: any) => {
      const args = cmd as string[];
      if (args[1] === "history") warmed.push(args[2]);
      return fakeProc("Run command?\n");
    });
    try {
      await warmSessionScreens(
        zmxOut,
        home,
        join(home, "status"),
        agyDir,
        memoFile,
        join(home, "no-conv.json"),
        join(home, "no-kinds.json"),
      );
      expect(warmed).toEqual(["warm-agy"]);
    } finally {
      spawnSpy.mockRestore();
      if (prevZmxDir === undefined) delete process.env.ZMX_DIR;
      else process.env.ZMX_DIR = prevZmxDir;
      rmSync(home, { recursive: true, force: true });
      rmSync(zDir, { recursive: true, force: true });
    }
  });

  test("warmSessionScreens warms Antigravity folder trust and listSessions emits kind: trust (falling back to ANTIGRAVITY_TRUST_NOTE if unrendered)", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "blimp-agy-trust-warm-")));
    const zDir = mkdtempSync(join(tmpdir(), "blimp-agy-trust-zmx-"));
    chmodSync(zDir, 0o700);
    const prevZmxDir = process.env.ZMX_DIR;
    process.env.ZMX_DIR = zDir;

    mkdirSync(join(home, "sessions"));
    mkdirSync(join(home, "status"));
    const work = join(home, "work");
    const workBlank = join(home, "work-blank");
    const workNoHead = join(home, "work-nohead");
    mkdirSync(work);
    mkdirSync(workBlank);
    mkdirSync(workNoHead);
    const agyDir = join(home, "antigravity");
    mkdirSync(agyDir, { recursive: true });
    writeFileSync(join(agyDir, "settings.json"), JSON.stringify({ trustedWorkspaces: [] }));

    const memoFile = join(home, "session-kinds.json");
    writeFileSync(memoFile, JSON.stringify({ "agy-t1": "antigravity", "agy-t2": "antigravity", "agy-t3": "antigravity" }));

    const createdSec = Math.floor(Date.now() / 1000) - 20;
    const zmxOut = [
      `  name=agy-t1\tpid=901\tclients=1\tcreated=${createdSec}\tcwd=${work}\tcmd=agy`,
      `  name=agy-t2\tpid=902\tclients=1\tcreated=${createdSec}\tcwd=${workBlank}\tcmd=agy`,
      `  name=agy-t3\tpid=903\tclients=1\tcreated=${createdSec}\tcwd=${workNoHead}\tcmd=agy`,
    ].join("\n");

    const trustBody = (header?: string) =>
      [
        ...(header ? ["Accessing workspace:", "", header, ""] : []),
        "Do you trust the contents of this project?",
        "",
        "Antigravity CLI requires permission to read, edit, and execute files here.",
        "",
        "> Yes, I trust this folder",
        "  No, exit",
        "",
        "  ↑/↓ Navigate · enter Confirm",
      ].join("\n");

    const warmed: string[] = [];
    const spawnSpy = spyOn(Bun, "spawn").mockImplementation((cmd: any) => {
      const args = cmd as string[];
      if (args[1] === "history") warmed.push(args[2]);
      if (args[2] === "agy-t1") return fakeProc(trustBody(work));
      if (args[2] === "agy-t3") return fakeProc(trustBody());
      return fakeProc("Starting Antigravity...");
    });
    const syncSpy = spyOn(Bun, "spawnSync");
    try {
      await warmSessionScreens(
        zmxOut,
        home,
        join(home, "status"),
        agyDir,
        memoFile,
        join(home, "no-conv.json"),
        join(home, "no-kinds.json"),
      );
      expect(warmed.sort()).toEqual(["agy-t1", "agy-t2", "agy-t3"]);

      const { listSessions } = await import("../src/sessions");
      const rows = listSessions(
        home,
        zmxOut,
        join(home, "status"),
        memoFile,
        {},
        { since: 0, seen: {} },
        {},
        false,
        false,
        {},
        {},
        agyDir,
        join(home, "no-conv.json"),
        join(home, "no-markers.json"),
        join(home, "no-kinds.json"),
      );
      expect(syncSpy).not.toHaveBeenCalled();
      const byName = Object.fromEntries(rows.map((r) => [r.name, r]));

      expect(byName["agy-t1"]).toMatchObject({
        state: "waiting",
        stateSince: createdSec * 1000,
        prompt: {
          kind: "trust",
          folder: work,
          options: ["Yes, I trust this folder", "No, exit"],
          answerable: true,
          at: createdSec * 1000,
        },
      });
      expect(byName["agy-t1"].note).toBeUndefined();

      expect(byName["agy-t2"]).toMatchObject({
        state: "waiting",
        stateSince: createdSec * 1000,
        note: { status: "question", text: "Asks whether to trust this folder", at: createdSec * 1000 },
      });
      expect(byName["agy-t2"].prompt).toBeUndefined();

      // Missing "Accessing workspace:" falls back to z.dir.
      expect(byName["agy-t3"].prompt).toEqual({
        kind: "trust",
        folder: workNoHead,
        options: ["Yes, I trust this folder", "No, exit"],
        answerable: true,
        at: createdSec * 1000,
      });
    } finally {
      spawnSpy.mockRestore();
      syncSpy.mockRestore();
      if (prevZmxDir === undefined) delete process.env.ZMX_DIR;
      else process.env.ZMX_DIR = prevZmxDir;
      rmSync(home, { recursive: true, force: true });
      rmSync(zDir, { recursive: true, force: true });
    }
  });

  test("warmSessionScreens and listSessions recover a bare Claude Notification(permission_prompt) wait from screen, throttling to 1s after 2s instead of latching", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "blimp-bare-notif-")));
    const zDir = mkdtempSync(join(tmpdir(), "blimp-bare-notif-zmx-"));
    chmodSync(zDir, 0o700);
    const prevZmxDir = process.env.ZMX_DIR;
    process.env.ZMX_DIR = zDir;

    mkdirSync(join(home, "sessions"));
    mkdirSync(join(home, "status"));
    const now = Date.now();
    setSystemTime(now);
    writeFileSync(join(home, "sessions", "910.json"), JSON.stringify({ sessionId: "s-bare-1", cwd: home, status: "waiting" }));
    writeFileSync(join(home, "sessions", "911.json"), JSON.stringify({ sessionId: "s-bare-2", cwd: home, status: "waiting" }));
    writeFileSync(join(home, "status", "bare-ready.json"), JSON.stringify({ state: "waiting", at: now, event: "Notification" }));
    writeFileSync(join(home, "status", "bare-old.json"), JSON.stringify({ state: "waiting", at: now - 5000, event: "Notification" }));
    writeFileSync(join(home, "status", "bare-shell.json"), JSON.stringify({ state: "waiting", at: now, event: "Notification" }));

    const zmxOut = [
      `  name=bare-ready\tpid=910\tclients=1\tcreated=${Math.floor(now / 1000) - 60}\tcwd=${home}\tcmd=claude`,
      `  name=bare-old\tpid=911\tclients=1\tcreated=${Math.floor(now / 1000) - 60}\tcwd=${home}\tcmd=claude`,
      `  name=bare-shell\tpid=912\tclients=0\tcreated=${Math.floor(now / 1000) - 60}\tcwd=${home}\tcmd=`,
    ].join("\n");

    const readyScreen = [
      "Bash command",
      "rm -rf /tmp/old-build",
      "Do you want to proceed?",
      "❯ 1. Yes",
      "  2. No",
    ].join("\n");
    let bareOldScreen = "still loading...";

    const warmed: string[] = [];
    const spawnSpy = spyOn(Bun, "spawn").mockImplementation((cmd: any) => {
      const args = cmd as string[];
      if (args[1] === "history") warmed.push(args[2]);
      return fakeProc(args[2] === "bare-ready" ? readyScreen : bareOldScreen);
    });
    const syncSpy = spyOn(Bun, "spawnSync");
    try {
      await warmSessionScreens(
        zmxOut,
        home,
        join(home, "status"),
        join(home, "no-agy"),
        join(home, "no-memo.json"),
        join(home, "no-conv.json"),
        join(home, "no-kinds.json"),
      );
      expect(warmed.sort()).toEqual(["bare-old", "bare-ready"]);

      const { listSessions } = await import("../src/sessions");
      const list = () =>
        Object.fromEntries(
          listSessions(
            home,
            zmxOut,
            join(home, "status"),
            join(home, "no-memo.json"),
            {},
            { since: 0, seen: {} },
            {},
            false,
            false,
            {},
            {},
            join(home, "no-agy"),
            join(home, "no-conv.json"),
            join(home, "no-markers.json"),
            join(home, "no-kinds.json"),
          ).map((r) => [r.name, r]),
        );

      const first = list();
      expect(syncSpy).not.toHaveBeenCalled();
      expect(first["bare-ready"].prompt).toEqual({
        kind: "permission",
        tool: "Permission",
        summary: "Bash command",
        input: "Bash command\nrm -rf /tmp/old-build",
        options: ["Yes", "No"],
        keys: ["1", "2"],
        answerable: true,
        risky: true,
        at: now,
      });
      expect(first["bare-old"].prompt).toBeUndefined();
      expect(first["bare-shell"].prompt).toBeUndefined();

      // Within 1000ms after checkedAt (>2s past hook.at), bare-old is throttled so neither warmSessionScreens nor listSessions retries it.
      warmed.length = 0;
      bareOldScreen = readyScreen;
      setSystemTime(now + 200);
      await warmSessionScreens(
        zmxOut,
        home,
        join(home, "status"),
        join(home, "no-agy"),
        join(home, "no-memo.json"),
        join(home, "no-conv.json"),
        join(home, "no-kinds.json"),
      );
      expect(warmed).toEqual([]);
      expect(list()["bare-old"].prompt).toBeUndefined();
      expect(syncSpy).not.toHaveBeenCalled();

      // After 1000ms elapses, bare-old retries and recovers from the screen instead of staying latched as undefined.
      setSystemTime(now + 1100);
      await warmSessionScreens(
        zmxOut,
        home,
        join(home, "status"),
        join(home, "no-agy"),
        join(home, "no-memo.json"),
        join(home, "no-conv.json"),
        join(home, "no-kinds.json"),
      );
      expect(warmed).toEqual(["bare-old"]);
      expect(list()["bare-old"].prompt).toMatchObject({
        kind: "permission",
        tool: "Permission",
        options: ["Yes", "No"],
        keys: ["1", "2"],
        answerable: true,
      });
      expect(syncSpy).not.toHaveBeenCalled();

      // Once recovered, bare-old stays latched done and is not warmed again.
      warmed.length = 0;
      setSystemTime(now + 3000);
      await warmSessionScreens(
        zmxOut,
        home,
        join(home, "status"),
        join(home, "no-agy"),
        join(home, "no-memo.json"),
        join(home, "no-conv.json"),
        join(home, "no-kinds.json"),
      );
      expect(warmed).toEqual([]);
    } finally {
      setSystemTime();
      spawnSpy.mockRestore();
      syncSpy.mockRestore();
      if (prevZmxDir === undefined) delete process.env.ZMX_DIR;
      else process.env.ZMX_DIR = prevZmxDir;
      rmSync(home, { recursive: true, force: true });
      rmSync(zDir, { recursive: true, force: true });
    }
  });

  test("promptFor, codexPromptFor, agyPromptFor, and agyTrustFor do not permanently latch after 2s and use 120-line screen tail", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "blimp-retry-120-")));
    const zDir = mkdtempSync(join(tmpdir(), "blimp-retry-120-zmx-"));
    chmodSync(zDir, 0o700);
    const prevZmxDir = process.env.ZMX_DIR;
    process.env.ZMX_DIR = zDir;

    mkdirSync(join(home, "sessions"));
    mkdirSync(join(home, "status"));
    const agyDir = join(home, "antigravity");
    mkdirSync(join(agyDir, "log"), { recursive: true });
    writeFileSync(join(agyDir, "settings.json"), JSON.stringify({ trustedWorkspaces: [] }));
    const agyAskConv = "77777777-0000-0000-0000-000000000704";
    const agyAskLogs = join(agyDir, "brain", agyAskConv, ".system_generated", "logs");
    mkdirSync(agyAskLogs, { recursive: true });
    writeFileSync(
      join(agyAskLogs, "transcript_full.jsonl"),
      JSON.stringify({ step_index: 14, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "run_command", args: { CommandLine: "ls", toolSummary: "List files" } }] }) + "\n",
    );
    const memoFile = join(home, "session-kinds.json");
    writeFileSync(memoFile, JSON.stringify({ "r-claude": "claude", "r-codex": "codex", "r-agy-trust": "antigravity", "r-agy-ask": "antigravity" }));

    const base = Date.now();
    setSystemTime(base);
    const createdSec = Math.floor(base / 1000) - 60;
    makeAgyFixture(agyDir, [{ id: agyAskConv, title: "Tall screen", status: "CASCADE_RUN_STATUS_RUNNING", updatedAt: new Date(base).toISOString() }]);
    writeFileSync(join(agyDir, "log", "cli-20261214_000000.log"), logText(agyLog.start(704), agyLog.input, agyLog.surfaceBash(15)));
    writeFileSync(join(home, "sessions", "701.json"), JSON.stringify({ sessionId: "s-rc", cwd: home, status: "waiting" }));
    writeFileSync(
      join(home, "status", "r-claude.json"),
      JSON.stringify({
        state: "waiting",
        at: base,
        event: "PermissionRequest",
        prompt: { kind: "permission", tool: "Bash", summary: "Ran ls", options: ["Yes", "No"], keys: ["1", "\x1b"], answerable: true },
      }),
    );
    writeFileSync(
      join(home, "status", "r-codex.json"),
      JSON.stringify({
        state: "waiting",
        at: base,
        event: "PermissionRequest",
        prompt: { kind: "permission", tool: "Bash", summary: "Ran ls", options: ["Yes, proceed", "No"], keys: ["1", "\x1b"], answerable: true },
      }),
    );
    writeFileSync(
      join(home, "status", "r-agy-ask.json"),
      JSON.stringify({ state: "working", at: base, since: base, sessionId: agyAskConv, event: "UserPromptSubmit" }),
    );

    const workTrust = join(home, "work-trust");
    mkdirSync(workTrust);
    const zmxOut = [
      `  name=r-claude\tpid=701\tclients=1\tcreated=${createdSec}\tcwd=${home}\tcmd=claude`,
      `  name=r-codex\tpid=702\tclients=1\tcreated=${createdSec}\tcwd=${home}\tcmd=codex`,
      `  name=r-agy-trust\tpid=703\tclients=1\tcreated=${createdSec}\tcwd=${workTrust}\tcmd=agy`,
      `  name=r-agy-ask\tpid=704\tclients=1\tcreated=${createdSec}\tcwd=${home}\tcmd=agy`,
    ].join("\n");

    // Tall screens (>70 lines) verify the 120-line readScreenSync tail in promptFor, codexPromptFor, agyPromptFor, and agyTrustFor.
    const pad70 = Array.from({ length: 70 }, (_, i) => `  footer pad ${i}`).join("\n");
    const claudeReady = ["Allow running ls?", "❯ 1. Yes", "  2. Yes, always", "  3. No", "", "Esc to cancel", pad70].join("\n");
    const codexReady = ["Allow this command?", "  $ ls", "› 1. Yes, proceed (y)", "  2. No, cancel (esc)", "", "  Press enter to confirm or esc to cancel", pad70].join("\n");
    const agyTrustReady = [
      "Accessing workspace:",
      "",
      workTrust,
      "",
      "Do you trust the contents of this project?",
      "> 1. Yes, I trust this folder",
      "  2. No, exit",
      "",
      "  ↑/↓ Navigate · enter Confirm",
      pad70,
    ].join("\n");
    const agyAskReady = [
      "Requesting permission for:",
      "   ls",
      "Run this command?",
      "> 1. Yes, run command",
      "  2. No, cancel",
      "",
      "  ↑/↓ Navigate",
      pad70,
    ].join("\n");

    let ready = false;
    const warmed: string[] = [];
    const spawnSpy = spyOn(Bun, "spawn").mockImplementation((cmd: any) => {
      const args = cmd as string[];
      if (args[1] === "history") warmed.push(args[2]);
      if (!ready) return fakeProc("loading...");
      return fakeProc(
        args[2] === "r-claude"
          ? claudeReady
          : args[2] === "r-codex"
            ? codexReady
            : args[2] === "r-agy-ask"
              ? agyAskReady
              : agyTrustReady,
      );
    });
    const syncSpy = spyOn(Bun, "spawnSync");
    try {
      const { listSessions } = await import("../src/sessions");
      const warmAndList = async () => {
        warmed.length = 0;
        await warmSessionScreens(zmxOut, home, join(home, "status"), agyDir, memoFile, join(home, "no-conv.json"), join(home, "no-kinds.json"), join(home, "no-codex"));
        return Object.fromEntries(
          listSessions(home, zmxOut, join(home, "status"), memoFile, {}, { since: 0, seen: {} }, {}, false, false, {}, {}, agyDir, join(home, "no-conv.json"), join(home, "no-markers.json"), join(home, "no-kinds.json"), {}, join(home, "no-threads.json"), join(home, "no-codex")).map((r) => [r.name, r]),
        );
      };

      // t = 0: initial check, still loading -> fallback prompts for Claude/Codex, undefined for agyAsk/agyTrust.
      const t0 = await warmAndList();
      expect(warmed.sort()).toEqual(["r-agy-ask", "r-agy-trust", "r-claude", "r-codex"]);
      expect(t0["r-claude"].prompt?.options).toEqual(["Yes", "No"]);
      expect(t0["r-codex"].prompt?.options).toEqual(["Yes, proceed", "No"]);
      expect(t0["r-agy-trust"].prompt).toBeUndefined();
      expect(t0["r-agy-ask"].prompt).toBeUndefined();

      // t = 2_100 (> 2s, >= 1000ms since t = 0): retries immediately across all four.
      setSystemTime(base + 2_100);
      await warmAndList();
      expect(warmed.sort()).toEqual(["r-agy-ask", "r-agy-trust", "r-claude", "r-codex"]);

      // t = 2_300 (< 1000ms since t = 2_100): throttled, no warming or sync calls.
      ready = true;
      setSystemTime(base + 2_300);
      const t23 = await warmAndList();
      expect(warmed).toEqual([]);
      expect(t23["r-claude"].prompt?.options).toEqual(["Yes", "No"]);
      expect(t23["r-codex"].prompt?.options).toEqual(["Yes, proceed", "No"]);
      expect(t23["r-agy-trust"].prompt).toBeUndefined();
      expect(t23["r-agy-ask"].prompt).toBeUndefined();

      // t = 3_200 (>= 1000ms since t = 2_100): retries and parses all four 80+-line screens!
      setSystemTime(base + 3_200);
      const t32 = await warmAndList();
      expect(warmed.sort()).toEqual(["r-agy-ask", "r-agy-trust", "r-claude", "r-codex"]);
      expect(t32["r-claude"].prompt?.options).toEqual(["Yes", "Yes, always", "No"]);
      expect(t32["r-codex"].prompt?.options).toEqual(["Yes, proceed", "No, cancel"]);
      expect(t32["r-agy-trust"].prompt).toMatchObject({ kind: "trust", folder: workTrust, answerable: true });
      expect(t32["r-agy-ask"].prompt).toMatchObject({ kind: "permission", tool: "Bash", summary: "List files", options: ["Yes, run command", "No, cancel"], answerable: true });
      expect(syncSpy).not.toHaveBeenCalled();

      // Once enriched/parsed, all four stay latched done and do not re-warm.
      setSystemTime(base + 5_000);
      await warmAndList();
      expect(warmed).toEqual([]);
    } finally {
      setSystemTime();
      spawnSpy.mockRestore();
      syncSpy.mockRestore();
      if (prevZmxDir === undefined) delete process.env.ZMX_DIR;
      else process.env.ZMX_DIR = prevZmxDir;
      rmSync(home, { recursive: true, force: true });
      rmSync(zDir, { recursive: true, force: true });
    }
  });

  test("shouldWarmScreen warms at 900 ms while shouldCheckScreen throttles un-warmed checks until 1000 ms", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "blimp-warm-900-")));
    const zDir = mkdtempSync(join(tmpdir(), "blimp-warm-900-zmx-"));
    chmodSync(zDir, 0o700);
    const prevZmxDir = process.env.ZMX_DIR;
    process.env.ZMX_DIR = zDir;

    mkdirSync(join(home, "sessions"));
    mkdirSync(join(home, "status"));
    const base = 1_700_000_000_000;
    setSystemTime(base);
    const createdSec = Math.floor(base / 1000) - 60;
    writeFileSync(join(home, "sessions", "920.json"), JSON.stringify({ sessionId: "s-920", cwd: home, status: "waiting" }));
    writeFileSync(join(home, "sessions", "921.json"), JSON.stringify({ sessionId: "s-921", cwd: home, status: "waiting" }));
    writeFileSync(join(home, "status", "w-900.json"), JSON.stringify({ state: "waiting", at: base, event: "Notification" }));
    writeFileSync(join(home, "status", "w-1000.json"), JSON.stringify({ state: "waiting", at: base, event: "Notification" }));
    const zmxOut = [
      `  name=w-900\tpid=920\tclients=1\tcreated=${createdSec}\tcwd=${home}\tcmd=claude`,
      `  name=w-1000\tpid=921\tclients=1\tcreated=${createdSec}\tcwd=${home}\tcmd=claude`,
    ].join("\n");
    const readyScreen = ["Allow running ls?", "❯ 1. Yes", "  2. No", "", "Esc to cancel"].join("\n");

    let ready = false;
    const warmed: string[] = [];
    const spawnSpy = spyOn(Bun, "spawn").mockImplementation((cmd: any) => {
      const args = cmd as string[];
      if (args[1] === "history") warmed.push(args[2]);
      return fakeProc(ready ? readyScreen : "still loading...");
    });
    const syncSpy = spyOn(Bun, "spawnSync").mockImplementation(() => ({
      exitedDueToTimeout: false,
      stdout: Buffer.from(ready ? readyScreen : "still loading..."),
    }) as any);
    try {
      const { listSessions } = await import("../src/sessions");
      const list = () =>
        Object.fromEntries(
          listSessions(
            home,
            zmxOut,
            join(home, "status"),
            join(home, "no-memo.json"),
            {},
            { since: 0, seen: {} },
            {},
            false,
            false,
            {},
            {},
            join(home, "no-agy"),
            join(home, "no-conv.json"),
            join(home, "no-markers.json"),
            join(home, "no-kinds.json"),
          ).map((r) => [r.name, r]),
        );

      // t = 0 and t = 2_100: unrendered screen sets checkedAt = base + 2_100 (> 2s fast window).
      await warmSessionScreens(zmxOut, home, join(home, "status"), join(home, "no-agy"), join(home, "no-memo.json"), join(home, "no-conv.json"), join(home, "no-kinds.json"));
      list();
      setSystemTime(base + 2_100);
      await warmSessionScreens(zmxOut, home, join(home, "status"), join(home, "no-agy"), join(home, "no-memo.json"), join(home, "no-conv.json"), join(home, "no-kinds.json"));
      list();

      // At +850 ms (< 900 ms): warmSessionScreens skips warming.
      ready = true;
      warmed.length = 0;
      setSystemTime(base + 2_950);
      await warmSessionScreens(zmxOut, home, join(home, "status"), join(home, "no-agy"), join(home, "no-memo.json"), join(home, "no-conv.json"), join(home, "no-kinds.json"));
      expect(warmed).toEqual([]);

      // At +900 ms: without warming, shouldCheckScreen keeps w-1000 throttled until 1000 ms;
      // warming only w-900 warms at 900 ms and lets listSessions parse w-900 from the warm cache without spawnSync.
      syncSpy.mockClear();
      setSystemTime(base + 3_000);
      expect(list()["w-1000"].prompt).toBeUndefined();
      expect(syncSpy).not.toHaveBeenCalled();

      const only900Out = `  name=w-900\tpid=920\tclients=1\tcreated=${createdSec}\tcwd=${home}\tcmd=claude`;
      await warmSessionScreens(only900Out, home, join(home, "status"), join(home, "no-agy"), join(home, "no-memo.json"), join(home, "no-conv.json"), join(home, "no-kinds.json"));
      expect(warmed).toEqual(["w-900"]);
      const at900 = list();
      expect(at900["w-900"].prompt).toMatchObject({ kind: "permission", options: ["Yes", "No"], answerable: true });
      expect(at900["w-1000"].prompt).toBeUndefined();
      expect(syncSpy).not.toHaveBeenCalled();

      // At +1000 ms (base + 3_100): un-warmed w-1000 passes shouldCheckScreen's 1000 ms throttle.
      setSystemTime(base + 3_100);
      expect(list()["w-1000"].prompt).toMatchObject({ kind: "permission", options: ["Yes", "No"], answerable: true });
      expect(syncSpy).toHaveBeenCalledTimes(1);
    } finally {
      setSystemTime();
      spawnSpy.mockRestore();
      syncSpy.mockRestore();
      if (prevZmxDir === undefined) delete process.env.ZMX_DIR;
      else process.env.ZMX_DIR = prevZmxDir;
      rmSync(home, { recursive: true, force: true });
      rmSync(zDir, { recursive: true, force: true });
    }
  });

  test("agyTrustFor cache key includes z.created so reusing a session name in the same untrusted dir invalidates the latched prompt", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "blimp-agy-trust-reused-")));
    const zDir = mkdtempSync(join(tmpdir(), "blimp-agy-trust-reused-zmx-"));
    chmodSync(zDir, 0o700);
    const prevZmxDir = process.env.ZMX_DIR;
    process.env.ZMX_DIR = zDir;

    mkdirSync(join(home, "sessions"));
    mkdirSync(join(home, "status"));
    const work = join(home, "work");
    mkdirSync(work);
    const agyDir = join(home, "antigravity");
    mkdirSync(agyDir, { recursive: true });
    writeFileSync(join(agyDir, "settings.json"), JSON.stringify({ trustedWorkspaces: [] }));
    const memoFile = join(home, "session-kinds.json");
    writeFileSync(memoFile, JSON.stringify({ "agy-reuse": "antigravity" }));

    const base = 1_700_010_000_000;
    setSystemTime(base);
    const trustScreen = [
      "Accessing workspace:",
      "",
      work,
      "",
      "Do you trust the contents of this project?",
      "> 1. Yes, I trust this folder",
      "  2. No, exit",
      "  ↑/↓ Navigate · enter Confirm",
    ].join("\n");
    let currentScreen = trustScreen;
    const warmed: string[] = [];
    const spawnSpy = spyOn(Bun, "spawn").mockImplementation((cmd: any) => {
      const args = cmd as string[];
      if (args[1] === "history") warmed.push(args[2]);
      return fakeProc(currentScreen);
    });
    const syncSpy = spyOn(Bun, "spawnSync");
    try {
      const { listSessions } = await import("../src/sessions");
      const runList = (created: number) =>
        listSessions(
          home,
          `  name=agy-reuse\tpid=930\tclients=1\tcreated=${created}\tcwd=${work}\tcmd=agy`,
          join(home, "status"),
          memoFile,
          {},
          { since: 0, seen: {} },
          {},
          false,
          false,
          {},
          {},
          agyDir,
          join(home, "no-conv.json"),
          join(home, "no-markers.json"),
          join(home, "no-kinds.json"),
        )[0];

      // First session latches done: true on the trust prompt.
      const created1 = Math.floor(base / 1000) - 10;
      await warmSessionScreens(`  name=agy-reuse\tpid=930\tclients=1\tcreated=${created1}\tcwd=${work}\tcmd=agy`, home, join(home, "status"), agyDir, memoFile, join(home, "no-conv.json"), join(home, "no-kinds.json"));
      expect(warmed).toEqual(["agy-reuse"]);
      expect(runList(created1).prompt).toMatchObject({ kind: "trust", folder: work, answerable: true, at: created1 * 1000 });

      // Same name + same untrusted dir with same created stays latched done (does not re-warm).
      warmed.length = 0;
      setSystemTime(base + 2_000);
      await warmSessionScreens(`  name=agy-reuse\tpid=930\tclients=1\tcreated=${created1}\tcwd=${work}\tcmd=agy`, home, join(home, "status"), agyDir, memoFile, join(home, "no-conv.json"), join(home, "no-kinds.json"));
      expect(warmed).toEqual([]);

      // New session reusing the same name + dir (new created timestamp) invalidates the cache and reads the new screen.
      const created2 = created1 + 20;
      currentScreen = "Starting Antigravity...";
      await warmSessionScreens(`  name=agy-reuse\tpid=930\tclients=1\tcreated=${created2}\tcwd=${work}\tcmd=agy`, home, join(home, "status"), agyDir, memoFile, join(home, "no-conv.json"), join(home, "no-kinds.json"));
      expect(warmed).toEqual(["agy-reuse"]);
      const reused = runList(created2);
      expect(reused.prompt).toBeUndefined();
      expect(reused.note).toMatchObject({ status: "question", text: "Asks whether to trust this folder", at: created2 * 1000 });
      expect(syncSpy).not.toHaveBeenCalled();
    } finally {
      setSystemTime();
      spawnSpy.mockRestore();
      syncSpy.mockRestore();
      if (prevZmxDir === undefined) delete process.env.ZMX_DIR;
      else process.env.ZMX_DIR = prevZmxDir;
      rmSync(home, { recursive: true, force: true });
      rmSync(zDir, { recursive: true, force: true });
    }
  });

  test("warmSessionScreens and listSessions support Codex approvals, Hooks need review, request_user_input, and turn_aborted clearance", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "blimp-codex-prompts-")));
    const zDir = mkdtempSync(join(tmpdir(), "blimp-codex-prompts-zmx-"));
    chmodSync(zDir, 0o700);
    const prevZmxDir = process.env.ZMX_DIR;
    process.env.ZMX_DIR = zDir;

    mkdirSync(join(home, "sessions"));
    mkdirSync(join(home, "status"));
    const codexDataDir = join(home, "codex");
    const rolloutDir = join(codexDataDir, "sessions", "2026", "12", "12");
    mkdirSync(rolloutDir, { recursive: true });

    const now = Date.now();
    const createdSec = Math.floor(now / 1000) - 60;
    const hookAt = now;
    const qAt = now - 1000;

    const idPerm = "019c0000-0000-7000-8000-000000000201";
    const idBare = "019c0000-0000-7000-8000-000000000202";
    const idQuestion = "019c0000-0000-7000-8000-000000000203";
    const idAborted = "019c0000-0000-7000-8000-000000000204";

    const rPerm = join(rolloutDir, `rollout-${idPerm}.jsonl`);
    const rBare = join(rolloutDir, `rollout-${idBare}.jsonl`);
    const rQuestion = join(rolloutDir, `rollout-${idQuestion}.jsonl`);
    const rAborted = join(rolloutDir, `rollout-${idAborted}.jsonl`);
    writeFileSync(rPerm, "{}\n");
    writeFileSync(rBare, "{}\n");
    writeFileSync(
      rQuestion,
      JSON.stringify({
        timestamp: new Date(qAt).toISOString(),
        type: "response_item",
        payload: {
          type: "function_call",
          call_id: "call_q1",
          name: "request_user_input",
          arguments: JSON.stringify({
            questions: [
              {
                id: "env",
                header: "Target",
                question: "Which environment?",
                options: [
                  { label: "Staging", description: "Safe sandbox" },
                  { label: "Production", description: "Live users" },
                ],
              },
            ],
          }),
        },
      }) + "\n",
    );
    writeFileSync(
      rAborted,
      JSON.stringify({
        timestamp: new Date(hookAt + 200).toISOString(),
        type: "event_msg",
        payload: { type: "turn_aborted", reason: "interrupted" },
      }) + "\n",
    );

    const db = new Database(join(codexDataDir, "state_5.sqlite"));
    db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, updated_at_ms INTEGER);");
    const ins = db.prepare("INSERT INTO threads (id, rollout_path, cwd, updated_at_ms) VALUES (?, ?, ?, ?)");
    for (const [id, rp] of [
      [idPerm, rPerm],
      [idBare, rBare],
      [idQuestion, rQuestion],
      [idAborted, rAborted],
    ]) {
      ins.run(id, rp, home, now);
    }
    db.close();

    writeFileSync(
      join(home, "status", "cx-perm.json"),
      JSON.stringify({
        state: "waiting",
        at: hookAt,
        since: hookAt,
        sessionId: idPerm,
        event: "PermissionRequest",
        prompt: {
          kind: "permission",
          tool: "Bash",
          summary: "Ran `curl -sI https://example.com`",
          input: "curl -sI https://example.com",
          options: ["Yes, proceed", "No"],
          keys: ["1", "\x1b"],
          answerable: true,
        },
      }),
    );
    writeFileSync(
      join(home, "status", "cx-bare.json"),
      JSON.stringify({ state: "waiting", at: hookAt, since: hookAt, sessionId: idBare, event: "PermissionRequest" }),
    );
    writeFileSync(
      join(home, "status", "cx-question.json"),
      JSON.stringify({ state: "working", at: qAt - 500, since: qAt - 500, sessionId: idQuestion, event: "PreToolUse" }),
    );
    writeFileSync(
      join(home, "status", "cx-aborted.json"),
      JSON.stringify({ state: "waiting", at: hookAt, since: hookAt, sessionId: idAborted, event: "PermissionRequest" }),
    );

    const zmxOut = [
      `  name=cx-perm\tpid=501\tclients=0\tcreated=${createdSec}\tcwd=${home}\tcmd=codex`,
      `  name=cx-bare\tpid=502\tclients=0\tcreated=${createdSec}\tcwd=${home}\tcmd=codex`,
      `  name=cx-hooks\tpid=503\tclients=0\tcreated=${createdSec}\tcwd=${home}\tcmd=codex`,
      `  name=cx-question\tpid=504\tclients=0\tcreated=${createdSec}\tcwd=${home}\tcmd=codex`,
      `  name=cx-aborted\tpid=505\tclients=0\tcreated=${createdSec}\tcwd=${home}\tcmd=codex`,
    ].join("\n");

    const approvalScreen = [
      "  Would you like to run the following command?",
      "    Environment: local",
      "    $ curl -sI https://example.com",
      "",
      "› 1. Yes, proceed (y)",
      "  2. Yes, and don't ask again for commands that start with `curl -sI https://example.com` (p)",
      "  3. No, and tell Codex what to do differently (esc)",
      "",
      "  Press enter to confirm or esc to cancel",
    ].join("\n");
    const hooksScreen = [
      "  Hooks need review",
      "  3 hooks are new or changed.",
      "  Hooks can run outside the sandbox after you trust them.",
      "",
      "› 1. Review hooks",
      "  2. Trust all and continue",
      "  3. Continue without trusting (hooks won't run)",
      "",
      "  enter confirm · esc skip",
    ].join("\n");
    const questionScreen = [
      "  Question 1/1 (1 unanswered)",
      "  Which environment?",
      "",
      "  › 1. Staging     Safe sandbox",
      "    2. Production  Live users",
      "    3. None of the above  Optionally, add details in notes (tab)",
      "",
      "  tab to add notes | enter to submit answer | esc to interrupt",
    ].join("\n");

    const warmed: string[] = [];
    const spawnSpy = spyOn(Bun, "spawn").mockImplementation((cmd: any) => {
      const args = cmd as string[];
      if (args[1] === "history") warmed.push(args[2]);
      const screen =
        args[2] === "cx-perm" || args[2] === "cx-bare"
          ? approvalScreen
          : args[2] === "cx-hooks"
            ? hooksScreen
            : args[2] === "cx-question"
              ? questionScreen
              : "";
      return fakeProc(screen);
    });
    const syncSpy = spyOn(Bun, "spawnSync");
    try {
      await warmSessionScreens(
        zmxOut,
        home,
        join(home, "status"),
        join(home, "no-agy"),
        join(home, "no-memo.json"),
        join(home, "no-conv.json"),
        join(home, "no-kinds.json"),
        codexDataDir,
      );
      expect(warmed.sort()).toEqual(["cx-bare", "cx-hooks", "cx-perm", "cx-question"]);

      const { listSessions } = await import("../src/sessions");
      const list = () =>
        Object.fromEntries(
          listSessions(
            home,
            zmxOut,
            join(home, "status"),
            join(home, "no-memo.json"),
            {},
            { since: 0, seen: {} },
            {},
            false,
            false,
            {},
            {},
            join(home, "no-agy"),
            join(home, "no-conv.json"),
            join(home, "no-markers.json"),
            join(home, "no-kinds.json"),
            {},
            join(home, "no-threads.json"),
            codexDataDir,
          ).map((r) => [r.name, r]),
        );

      const first = list();
      expect(syncSpy).not.toHaveBeenCalled();

      expect(first["cx-perm"]).toMatchObject({
        state: "waiting",
        prompt: {
          kind: "permission",
          tool: "Bash",
          summary: "Ran `curl -sI https://example.com`",
          input: "curl -sI https://example.com",
          options: [
            "Yes, proceed",
            "Yes, and don't ask again for commands that start with `curl -sI https://example.com`",
            "No, cancel",
          ],
          keys: ["1", "2", "\x1b"],
          answerable: true,
          at: hookAt,
        },
      });

      expect(first["cx-bare"]).toMatchObject({
        state: "waiting",
        prompt: {
          kind: "permission",
          tool: "Codex",
          summary: "Would you like to run the following command?",
          options: [
            "Yes, proceed",
            "Yes, and don't ask again for commands that start with `curl -sI https://example.com`",
            "No, cancel",
          ],
          keys: ["1", "2", "\x1b"],
          answerable: true,
          at: hookAt,
        },
      });

      expect(first["cx-hooks"]).toMatchObject({
        state: "waiting",
        stateSince: createdSec * 1000,
        prompt: {
          kind: "permission",
          tool: "CodexHooks",
          summary: "Hooks need review",
          input: "3 hooks are new or changed.\nHooks can run outside the sandbox after you trust them.",
          options: ["Trust all and continue", "Continue without trusting"],
          keys: ["2", "3"],
          answerable: true,
          at: createdSec * 1000,
        },
      });

      expect(first["cx-question"]).toMatchObject({
        state: "waiting",
        stateSince: qAt,
        prompt: {
          kind: "question",
          answerable: true,
          at: qAt,
          questions: [
            {
              question: "Which environment?",
              header: "Target",
              multiSelect: false,
              options: [
                { label: "Staging", description: "Safe sandbox" },
                { label: "Production", description: "Live users" },
              ],
            },
          ],
        },
      });

      expect(first["cx-aborted"]).toMatchObject({
        state: "done",
        stateSince: hookAt + 200,
      });
      expect(first["cx-aborted"].prompt).toBeUndefined();

      // Once function_call_output lands, cx-question returns to working with no prompt.
      appendFileSync(
        rQuestion,
        JSON.stringify({
          timestamp: new Date(qAt + 1000).toISOString(),
          type: "response_item",
          payload: { type: "function_call_output", call_id: "call_q1", output: "{}" },
        }) + "\n",
      );
      const afterOutput = list();
      expect(afterOutput["cx-question"].state).toBe("working");
      expect(afterOutput["cx-question"].prompt).toBeUndefined();
    } finally {
      spawnSpy.mockRestore();
      syncSpy.mockRestore();
      if (prevZmxDir === undefined) delete process.env.ZMX_DIR;
      else process.env.ZMX_DIR = prevZmxDir;
      rmSync(home, { recursive: true, force: true });
      rmSync(zDir, { recursive: true, force: true });
    }
  });

  test("Codex working sessions end on rollout task_complete error/abort and surface live screen approvals even under auto_review", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "blimp-codex-working-")));
    const zDir = mkdtempSync(join(tmpdir(), "blimp-codex-working-zmx-"));
    chmodSync(zDir, 0o700);
    const prevZmxDir = process.env.ZMX_DIR;
    process.env.ZMX_DIR = zDir;

    const base = Date.now();
    setSystemTime(base);
    mkdirSync(join(home, "sessions"));
    mkdirSync(join(home, "status"));
    const codexDataDir = join(home, "codex");
    const rolloutDir = join(codexDataDir, "sessions", "2026", "12", "16");
    mkdirSync(rolloutDir, { recursive: true });
    writeFileSync(join(codexDataDir, "config.toml"), 'approvals_reviewer = "auto_review"\napproval_policy = "on-request"\n');

    const createdSec = Math.floor((base - 60_000) / 1000);
    const hookAt = base - 5_000;
    const endedAt = base - 2_000;

    const idErr = "019c0000-0000-7000-8000-000000000501";
    const idSub = "019c0000-0000-7000-8000-000000000502";
    const idAutoEsc = "019c0000-0000-7000-8000-000000000503";
    const idAutoRun = "019c0000-0000-7000-8000-000000000504";
    const idPostPerm = "019c0000-0000-7000-8000-000000000505";

    const rErr = join(rolloutDir, `rollout-${idErr}.jsonl`);
    writeFileSync(
      rErr,
      JSON.stringify({
        timestamp: new Date(endedAt).toISOString(),
        type: "event_msg",
        payload: {
          type: "task_complete",
          root_turn_id: "t-root",
          turn_id: "t-root",
          last_agent_message: null,
          error: { message: "This content was flagged for possible cybersecurity risk.", codex_error_info: "cyber_policy" },
        },
      }) + "\n",
    );

    const rSub = join(rolloutDir, `rollout-${idSub}.jsonl`);
    writeFileSync(
      rSub,
      JSON.stringify({
        timestamp: new Date(endedAt).toISOString(),
        type: "event_msg",
        payload: { type: "task_complete", root_turn_id: "t-root", turn_id: "t-nested", last_agent_message: null },
      }) + "\n",
    );

    const rAutoEsc = join(rolloutDir, `rollout-${idAutoEsc}.jsonl`);
    writeFileSync(
      rAutoEsc,
      JSON.stringify({ type: "turn_context", payload: { approvals_reviewer: "auto_review", approval_policy: "on-request" } }) + "\n",
    );
    const rAutoRun = join(rolloutDir, `rollout-${idAutoRun}.jsonl`);
    writeFileSync(
      rAutoRun,
      JSON.stringify({ type: "turn_context", payload: { approvals_reviewer: "auto_review", approval_policy: "on-request" } }) + "\n",
    );
    const rPostPerm = join(rolloutDir, `rollout-${idPostPerm}.jsonl`);
    writeFileSync(rPostPerm, "{}\n");

    const db = new Database(join(codexDataDir, "state_5.sqlite"));
    db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, updated_at_ms INTEGER);");
    const ins = db.prepare("INSERT INTO threads (id, rollout_path, cwd, updated_at_ms) VALUES (?, ?, ?, ?)");
    for (const [id, rp] of [
      [idErr, rErr],
      [idSub, rSub],
      [idAutoEsc, rAutoEsc],
      [idAutoRun, rAutoRun],
      [idPostPerm, rPostPerm],
    ]) {
      ins.run(id, rp, home, base);
    }
    db.close();

    writeFileSync(
      join(home, "status", "cx-err.json"),
      JSON.stringify({ state: "working", at: hookAt, since: hookAt, sessionId: idErr, event: "PostToolUse" }),
    );
    writeFileSync(
      join(home, "status", "cx-sub.json"),
      JSON.stringify({ state: "working", at: hookAt, since: hookAt, sessionId: idSub, event: "PostToolUse" }),
    );
    writeFileSync(
      join(home, "status", "cx-auto-esc.json"),
      JSON.stringify({ state: "working", at: hookAt, since: hookAt, sessionId: idAutoEsc, event: "PermissionRequest" }),
    );
    writeFileSync(
      join(home, "status", "cx-auto-run.json"),
      JSON.stringify({ state: "working", at: hookAt, since: hookAt, sessionId: idAutoRun, event: "PermissionRequest" }),
    );
    writeFileSync(
      join(home, "status", "cx-post-perm.json"),
      JSON.stringify({ state: "working", at: hookAt, since: hookAt, sessionId: idPostPerm, event: "PostToolUse" }),
    );

    const zmxOut = [
      `  name=cx-err\tpid=601\tclients=0\tcreated=${createdSec}\tcwd=${home}\tcmd=codex`,
      `  name=cx-sub\tpid=602\tclients=0\tcreated=${createdSec}\tcwd=${home}\tcmd=codex`,
      `  name=cx-auto-esc\tpid=603\tclients=0\tcreated=${createdSec}\tcwd=${home}\tcmd=codex`,
      `  name=cx-auto-run\tpid=604\tclients=0\tcreated=${createdSec}\tcwd=${home}\tcmd=codex`,
      `  name=cx-post-perm\tpid=605\tclients=0\tcreated=${createdSec}\tcwd=${home}\tcmd=codex`,
    ].join("\n");

    const composerScreen = [
      "• Working (12s • esc to interrupt)",
      "────────────────────────────────────────",
      "› Ask Codex to do anything",
      "────────────────────────────────────────",
      "  ← for agents · ? for shortcuts",
    ].join("\n");
    const escalatedScreen = [
      "  Would you like to grant these permissions?",
      "    Network access to api.example.com",
      "",
      "› 1. Yes, proceed (y)",
      "  2. Yes, and allow these permissions for this session (p)",
      "  3. No, and tell Codex what to do differently (esc)",
      "",
      "  Press enter to confirm or esc to cancel",
    ].join("\n");

    let postPermActive = true;
    let transientBlankEsc = false;
    const spawnSpy = spyOn(Bun, "spawn").mockImplementation((cmd: any) => {
      const args = cmd as string[];
      const name = args[2];
      const screen =
        name === "cx-auto-esc"
          ? transientBlankEsc
            ? ""
            : escalatedScreen
          : name === "cx-post-perm"
            ? postPermActive
              ? escalatedScreen
              : composerScreen
            : composerScreen;
      return fakeProc(screen);
    });
    const syncSpy = spyOn(Bun, "spawnSync");
    try {
      const warm = () =>
        warmSessionScreens(
          zmxOut,
          home,
          join(home, "status"),
          join(home, "no-agy"),
          join(home, "no-memo.json"),
          join(home, "no-conv.json"),
          join(home, "no-kinds.json"),
          codexDataDir,
        );
      await warm();

      const { listSessions } = await import("../src/sessions");
      const list = () =>
        Object.fromEntries(
          listSessions(
            home,
            zmxOut,
            join(home, "status"),
            join(home, "no-memo.json"),
            {},
            { since: 0, seen: {} },
            {},
            false,
            false,
            {},
            {},
            join(home, "no-agy"),
            join(home, "no-conv.json"),
            join(home, "no-markers.json"),
            join(home, "no-kinds.json"),
            {},
            join(home, "no-threads.json"),
            codexDataDir,
          ).map((r) => [r.name, r]),
        );

      const first = list();
      expect(syncSpy).not.toHaveBeenCalled();

      // Working session whose rollout hit cyber_policy task_complete ends cleanly as done
      expect(first["cx-err"]).toMatchObject({ state: "done", stateSince: endedAt });
      expect(first["cx-err"].prompt).toBeUndefined();

      // Nested sub-turn task_complete does not mark the working session done
      expect(first["cx-sub"]).toMatchObject({ state: "working", stateSince: hookAt });

      // Guardian auto_review still working (composer on screen) stays working with no prompt
      expect(first["cx-auto-run"]).toMatchObject({ state: "working", stateSince: hookAt });
      expect(first["cx-auto-run"].prompt).toBeUndefined();

      // Guardian auto_review that actually rendered an approval overlay surfaces an answerable prompt
      expect(first["cx-auto-esc"]).toMatchObject({
        state: "waiting",
        prompt: {
          kind: "permission",
          tool: "Codex",
          summary: "Would you like to grant these permissions?",
          input: "Network access to api.example.com",
          options: ["Yes, proceed", "Yes, and allow these permissions for this session", "No, cancel"],
          keys: ["1", "2", "\x1b"],
          answerable: true,
        },
      });
      const escAt = first["cx-auto-esc"].prompt?.at;
      expect(typeof escAt).toBe("number");

      // PostToolUse working session showing a live approval overlay surfaces it too
      expect(first["cx-post-perm"]).toMatchObject({
        state: "waiting",
        prompt: {
          kind: "permission",
          tool: "Codex",
          summary: "Would you like to grant these permissions?",
          answerable: true,
        },
      });

      // Re-reading keeps the same stable prompt.at while the overlay remains (even across a transient empty zmx read)
      transientBlankEsc = true;
      setSystemTime(base + 1_100);
      await warm();
      const blankRead = list();
      expect(blankRead["cx-auto-esc"].prompt?.at).toBe(escAt);
      transientBlankEsc = false;
      setSystemTime(base + 2_200);
      await warm();
      const second = list();
      expect(second["cx-auto-esc"].prompt?.at).toBe(escAt);

      // Once the overlay disappears from screen, the session returns to working with no prompt
      postPermActive = false;
      setSystemTime(base + 3_300);
      await warm();
      const third = list();
      expect(third["cx-post-perm"]).toMatchObject({ state: "working", stateSince: hookAt });
      expect(third["cx-post-perm"].prompt).toBeUndefined();
    } finally {
      setSystemTime();
      spawnSpy.mockRestore();
      syncSpy.mockRestore();
      if (prevZmxDir === undefined) delete process.env.ZMX_DIR;
      else process.env.ZMX_DIR = prevZmxDir;
      rmSync(home, { recursive: true, force: true });
      rmSync(zDir, { recursive: true, force: true });
    }
  });

  test("stale antigravityPending already DONE in transcript clears agyWait so session reports working and skips warming", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "blimp-agy-stale-")));
    const zDir = mkdtempSync(join(tmpdir(), "blimp-agy-stale-zmx-"));
    chmodSync(zDir, 0o700);
    const prevZmxDir = process.env.ZMX_DIR;
    process.env.ZMX_DIR = zDir;

    const base = Date.now();
    setSystemTime(base);
    const createdSec = Math.floor(base / 1000) - 60;
    const conv = "55555555-5555-5555-5555-555555555555";
    const agyDir = join(home, "antigravity");
    const logsDir = join(agyDir, "brain", conv, ".system_generated", "logs");
    mkdirSync(join(home, "sessions"), { recursive: true });
    mkdirSync(join(home, "status"), { recursive: true });
    mkdirSync(join(agyDir, "log"), { recursive: true });
    mkdirSync(logsDir, { recursive: true });

    const memoFile = join(home, "session-kinds.json");
    writeFileSync(memoFile, JSON.stringify({ "agy-stale": "antigravity" }));
    writeFileSync(
      join(home, "status", "agy-stale.json"),
      JSON.stringify({ state: "working", at: base, since: base, sessionId: conv, event: "UserPromptSubmit" }),
    );
    makeAgyFixture(agyDir, [{ id: conv, title: "Stale wait", status: "CASCADE_RUN_STATUS_RUNNING", updatedAt: new Date(base).toISOString() }]);
    writeFileSync(join(agyDir, "log", "cli-20261214_000001.log"), logText(agyLog.start(951), agyLog.input, agyLog.surfaceBash(15)));

    const transcriptFile = join(logsDir, "transcript.jsonl");
    // Sibling parallel call at step 16 finished, while pending step 15 has not finished yet.
    writeFileSync(
      transcriptFile,
      [
        JSON.stringify({
          step_index: 14,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [
            { name: "run_command", args: { CommandLine: '"ls"', toolSummary: '"List files"' } },
            { name: "read_file", args: { Path: '"/tmp/a"' } },
          ],
        }),
        JSON.stringify({ step_index: 16, type: "GENERIC", status: "DONE", content: "read ok" }),
      ].join("\n") + "\n",
    );

    const zmxOut = `  name=agy-stale\tpid=951\tclients=1\tcreated=${createdSec}\tcwd=${home}\tcmd=agy`;
    const warmed: string[] = [];
    const spawnSpy = spyOn(Bun, "spawn").mockImplementation((cmd: any) => {
      const args = cmd as string[];
      if (args[1] === "history") warmed.push(args[2]);
      return fakeProc("Starting Antigravity...");
    });
    const syncSpy = spyOn(Bun, "spawnSync");
    try {
      const { listSessions } = await import("../src/sessions");
      const warmAndList = async () => {
        warmed.length = 0;
        await warmSessionScreens(zmxOut, home, join(home, "status"), agyDir, memoFile, join(home, "no-conv.json"), join(home, "no-kinds.json"), join(home, "no-codex"));
        return listSessions(home, zmxOut, join(home, "status"), memoFile, {}, { since: 0, seen: {} }, {}, false, false, {}, {}, agyDir, join(home, "no-conv.json"), join(home, "no-markers.json"), join(home, "no-kinds.json"), {}, join(home, "no-threads.json"), join(home, "no-codex"))[0];
      };

      const waiting = await warmAndList();
      expect(warmed).toEqual(["agy-stale"]);
      expect(waiting).toMatchObject({ state: "waiting", note: { status: "question", text: "Wants to run a command" } });

      // Once step 15 itself is DONE in the transcript, stale antigravityPending clears even though CLI log didn't record a response.
      appendFileSync(transcriptFile, JSON.stringify({ step_index: 15, type: "GENERIC", status: "DONE", content: "ok" }) + "\n");
      setSystemTime(base + 2_000);
      const working = await warmAndList();
      expect(warmed).toEqual([]);
      expect(working).toMatchObject({ state: "working", stateSince: base });
      expect(working.note).toBeUndefined();
      expect(working.prompt).toBeUndefined();
      expect(syncSpy).not.toHaveBeenCalled();
    } finally {
      setSystemTime();
      spawnSpy.mockRestore();
      syncSpy.mockRestore();
      if (prevZmxDir === undefined) delete process.env.ZMX_DIR;
      else process.env.ZMX_DIR = prevZmxDir;
      rmSync(home, { recursive: true, force: true });
      rmSync(zDir, { recursive: true, force: true });
    }
  });
});

describe("cross-harness unread, seenAt, and repliedAtForSession", () => {
  test("Antigravity and Codex live sessions report unread after new reply and seenAt once seen, and repliedAtForSession resolves all 3 harnesses", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "blimp-seen-harnesses-")));
    try {
      const cDir = join(home, "claude");
      const aDir = join(home, "antigravity");
      const cxDir = join(home, "codex");
      const statusDir = join(home, "status");
      const proj = join(home, "proj");
      mkdirSync(join(cDir, "projects", "proj"), { recursive: true });
      mkdirSync(statusDir, { recursive: true });
      mkdirSync(proj, { recursive: true });

      const claudeId = "10000000-0000-4000-8000-000000000001";
      const agyId = "20000000-0000-4000-8000-000000000002";
      const codexId = "30000000-0000-4000-8000-000000000003";

      const tClaude = Date.parse("2026-12-12T10:00:00.000Z");
      const tAgy = Date.parse("2026-12-12T10:05:00.000Z");
      const tCodex = Date.parse("2026-12-12T10:10:00.000Z");

      // Claude transcript
      writeFileSync(
        join(cDir, "projects", "proj", `${claudeId}.jsonl`),
        JSON.stringify({ type: "assistant", timestamp: new Date(tClaude).toISOString(), message: { content: [{ type: "text", text: "claude reply" }] } }) + "\n",
      );

      // Antigravity DB + transcript
      makeAgyFixture(aDir, [{ id: agyId, title: "Agy task", status: "CASCADE_RUN_STATUS_IDLE", updatedAt: new Date(tAgy).toISOString() }]);
      const agyLogs = join(aDir, "brain", agyId, ".system_generated", "logs");
      mkdirSync(agyLogs, { recursive: true });
      writeFileSync(
        join(agyLogs, "transcript.jsonl"),
        [
          JSON.stringify({ step_index: 1, type: "USER_INPUT", created_at: "2026-12-12T10:04:00.000Z", content: "ask" }),
          JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", created_at: new Date(tAgy).toISOString(), content: "agy reply" }),
        ].join("\n") + "\n",
      );

      // Codex DB + rollout
      const rolloutDir = join(cxDir, "sessions", "2026", "12", "12");
      mkdirSync(rolloutDir, { recursive: true });
      const rolloutFile = join(rolloutDir, `rollout-2026-12-12-${codexId}.jsonl`);
      writeFileSync(
        rolloutFile,
        [
          JSON.stringify({ timestamp: "2026-12-12T10:09:00.000Z", type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", content: "ask" } } }),
          JSON.stringify({ timestamp: new Date(tCodex).toISOString(), type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "codex reply" }] } }),
        ].join("\n") + "\n",
      );
      const db = new Database(join(cxDir, "state_5.sqlite"));
      db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, title TEXT, model TEXT, updated_at_ms INTEGER)");
      db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?)").run(codexId, rolloutFile, proj, "Codex task", "gpt-6.2-astra", tCodex);
      db.close();

      // Verify repliedAtForSession across all 3 harnesses
      expect(repliedAtForSession(claudeId, cDir, aDir, cxDir)).toBe(tClaude);
      expect(repliedAtForSession(agyId, cDir, aDir, cxDir)).toBe(tAgy);
      expect(repliedAtForSession(codexId, cDir, aDir, cxDir)).toBe(tCodex);
      expect(repliedAtForSession("99999999-9999-4999-8999-999999999999", cDir, aDir, cxDir)).toBeUndefined();
      expect(repliedAtForSession("../bad", cDir, aDir, cxDir)).toBeUndefined();

      const createdSec = 1_796_000_000;
      const hookAt = Date.parse("2026-12-12T09:50:00.000Z");
      writeFileSync(join(statusDir, "agy-1.json"), JSON.stringify({ state: "done", at: hookAt, sessionId: agyId }));
      writeFileSync(join(statusDir, "cx-1.json"), JSON.stringify({ state: "done", at: hookAt, sessionId: codexId }));

      const zmxOut = [
        `  name=agy-1\tpid=81\tclients=0\tcreated=${createdSec}\tcwd=${proj}\tcmd=agy`,
        `  name=cx-1\tpid=82\tclients=0\tcreated=${createdSec}\tcwd=${proj}\tcmd=codex`,
      ].join("\n");

      const { listSessions } = await import("../src/sessions");
      const listWith = (seen: { since: number; seen: Record<string, number> }) =>
        Object.fromEntries(
          listSessions(
            cDir,
            zmxOut,
            statusDir,
            join(home, "no-kind-memo.json"),
            {},
            seen,
            {},
            true,
            false,
            {},
            {},
            aDir,
            join(home, "no-conv.json"),
            join(home, "no-markers.json"),
            join(home, "no-kinds.json"),
            {},
            join(home, "no-threads.json"),
            cxDir,
            join(home, "no-channels.json"),
          ).map((s) => [s.name, s]),
        );

      const sinceBefore = Date.parse("2026-12-12T09:00:00.000Z");
      const unreadMap = listWith({ since: sinceBefore, seen: {} });
      expect(unreadMap["agy-1"].unread).toBe(true);
      expect(unreadMap["agy-1"].seenAt).toBeUndefined();
      expect(unreadMap["cx-1"].unread).toBe(true);
      expect(unreadMap["cx-1"].seenAt).toBeUndefined();

      const seenMap = listWith({ since: sinceBefore, seen: { [agyId]: tAgy, [codexId]: tCodex } });
      expect(seenMap["agy-1"].unread).toBe(false);
      expect(seenMap["agy-1"].seenAt).toBe(tAgy);
      expect(seenMap["cx-1"].unread).toBe(false);
      expect(seenMap["cx-1"].seenAt).toBe(tCodex);

      // Subsequent reply after seenAt flips unread back to true while keeping seenAt
      const tAgy2 = Date.parse("2026-12-12T10:15:00.000Z");
      const tCodex2 = Date.parse("2026-12-12T10:20:00.000Z");
      appendFileSync(join(agyLogs, "transcript.jsonl"), JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", created_at: new Date(tAgy2).toISOString(), content: "follow up" }) + "\n");
      appendFileSync(rolloutFile, JSON.stringify({ timestamp: new Date(tCodex2).toISOString(), type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "follow up" }] } }) + "\n");

      const reUnreadMap = listWith({ since: sinceBefore, seen: { [agyId]: tAgy, [codexId]: tCodex } });
      expect(reUnreadMap["agy-1"].unread).toBe(true);
      expect(reUnreadMap["agy-1"].seenAt).toBe(tAgy);
      expect(reUnreadMap["cx-1"].unread).toBe(true);
      expect(reUnreadMap["cx-1"].seenAt).toBe(tCodex);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("populates live subagent jobs with current step for both Antigravity and Codex sessions", async () => {
    const { listSessions } = await import("../src/sessions");
    const home = realpathSync(mkdtempSync(join(tmpdir(), "blimp-subagent-jobs-")));
    try {
      mkdirSync(join(home, "sessions"));
      mkdirSync(join(home, "status"));
      const agyDir = join(home, "agy");
      const cxDir = join(home, "codex");
      const proj = join(home, "proj");
      mkdirSync(proj, { recursive: true });

      const agyId = "agy-parent-jobs";
      const agySubId = "agy-child-jobs";
      const cxId = "019c0000-0000-7000-8000-000000000101";
      const cxSubId = "019c0000-0000-7000-8000-000000000102";
      const nowMs = Date.now();
      const createdSec = Math.floor((nowMs - 60_000) / 1000);
      const tStart = new Date(nowMs - 30_000).toISOString();

      // Antigravity parent + running subagent + summaries DB
      const agyParentLogs = join(agyDir, "brain", agyId, ".system_generated", "logs");
      const agySubLogs = join(agyDir, "brain", agySubId, ".system_generated", "logs");
      mkdirSync(agyParentLogs, { recursive: true });
      mkdirSync(agySubLogs, { recursive: true });
      writeFileSync(
        join(agyParentLogs, "transcript_full.jsonl"),
        [
          JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", created_at: tStart, tool_calls: [{ name: "invoke_subagent", args: { Role: "Spec Reviewer", Prompt: "Check spec" } }] }),
          JSON.stringify({ step_index: 2, type: "GENERIC", status: "DONE", created_at: tStart, content: `Created the following subagent:\n{"conversationId":"${agySubId}"}` }),
        ].join("\n") + "\n",
      );
      writeFileSync(
        join(agySubLogs, "transcript_full.jsonl"),
        JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", created_at: tStart, tool_calls: [{ name: "run_command", args: { CommandLine: "bun test", toolSummary: "Run spec checks" } }] }) + "\n",
      );
      const agyDb = new Database(join(agyDir, "conversation_summaries.db"));
      agyDb.exec(`CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, workspace_uris TEXT, status TEXT, killed INTEGER DEFAULT 0, last_modified_time TEXT)`);
      agyDb.prepare("INSERT INTO conversation_summaries VALUES (?, ?, '', ?, ?, 0, ?)").run(agyId, "Neon task", JSON.stringify([`file://${proj}`]), "CASCADE_RUN_STATUS_RUNNING", tStart);
      agyDb.prepare("INSERT INTO conversation_summaries VALUES (?, '', '', ?, ?, 0, ?)").run(agySubId, JSON.stringify([`file://${proj}`]), "CASCADE_RUN_STATUS_RUNNING", tStart);
      agyDb.close();

      // Codex parent + running subagent + state_5.sqlite
      const rolloutDir = join(cxDir, "sessions", "2026", "12", "17");
      mkdirSync(rolloutDir, { recursive: true });
      const cxParentRollout = join(rolloutDir, `rollout-2026-12-17T10-00-00-${cxId}.jsonl`);
      const cxSubRollout = join(rolloutDir, `rollout-2026-12-17T10-00-01-${cxSubId}.jsonl`);
      writeFileSync(
        cxParentRollout,
        [
          JSON.stringify({ timestamp: tStart, type: "response_item", payload: { type: "function_call", call_id: "call_sp", name: "spawn_agent", arguments: JSON.stringify({ task_name: "evidence_review" }) } }),
          JSON.stringify({ timestamp: tStart, type: "event_msg", payload: { type: "item_completed", item: { type: "SubAgentActivity", id: "call_sp", kind: "started", agent_thread_id: cxSubId, agent_path: "/root/evidence_review" }, started_at_ms: Date.parse(tStart) } }),
        ].join("\n") + "\n",
      );
      writeFileSync(
        cxSubRollout,
        JSON.stringify({ timestamp: tStart, type: "response_item", payload: { type: "function_call", name: "read_file", arguments: JSON.stringify({ path: "/Users/mbeato/blimp/src/activity.ts" }) } }) + "\n",
      );
      const cxDb = new Database(join(cxDir, "state_5.sqlite"));
      cxDb.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, title TEXT, created_at INTEGER, updated_at INTEGER, source TEXT)`);
      cxDb.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, 'cli')").run(cxId, cxParentRollout, proj, "Astra task", createdSec, createdSec + 30);
      cxDb.prepare("INSERT INTO threads VALUES (?, ?, ?, '', ?, ?, '{\"subagent\":{\"thread_spawn\":{}}}')").run(cxSubId, cxSubRollout, proj, createdSec + 30, createdSec + 35);
      cxDb.close();

      const memoFile = join(home, "kinds.memo.json");
      const convMemoFile = join(home, "session-conversations.json");
      writeFileSync(memoFile, JSON.stringify({ "agy-1": "antigravity", "cx-1": "codex" }));
      writeFileSync(convMemoFile, JSON.stringify({ "agy-1": agyId, "cx-1": cxId }));
      const zmxOut = [
        `name=agy-1\tpid=501\tclients=0\tcreated=${createdSec}\tdir=${proj}\tcmd=agy`,
        `name=cx-1\tpid=502\tclients=0\tcreated=${createdSec}\tdir=${proj}\tcmd=codex`,
      ].join("\n");

      const list = listSessions(
        home,
        zmxOut,
        join(home, "status"),
        memoFile,
        {},
        { since: 0, seen: {} },
        {},
        true,
        false,
        {},
        {},
        agyDir,
        convMemoFile,
        join(home, "markers.json"),
        join(home, "kinds.json"),
        {},
        join(home, "threads.json"),
        cxDir,
        join(home, "no-channels.json"),
      );
      const byName = Object.fromEntries(list.map((s) => [s.name, s]));
      expect(byName["agy-1"].jobs).toEqual([
        {
          id: agySubId,
          kind: "agent",
          label: "Spec Reviewer",
          startedAt: Date.parse(tStart),
          status: "running",
          lastLine: "Run spec checks",
        },
      ]);
      expect(byName["cx-1"].jobs).toEqual([
        {
          id: cxSubId,
          kind: "agent",
          label: "Evidence review",
          startedAt: Date.parse(tStart),
          status: "running",
          lastLine: "Reading activity.ts",
        },
      ]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
