import { afterAll, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { appendFileSync, chmodSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkZmxDir,
  deriveState,
  formatList,
  limitStop,
  maxNameLength,
  newSessionName,
  parseZmxList,
  rememberKind,
  sessionDir,
  titleFromTranscript,
  transcriptTitle,
  transcriptTitles,
  worktreeOwner,
  zmxDir,
  zmxEnv,
} from "../src/sessions";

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
  expect(listSessions(home, zmxOut, join(home, "status"), undefined, {}, { since: 0, seen: {} })).toEqual([
    { name: "web-1", pid: 42, clients: 1, created: 5, kind: "claude", dir: "/home/u/web/src", cmd: "claude", sessionId: "s1", transcript: join(home, "projects", "-home-u-web", "s1.jsonl"), title: "Web work", status: "busy", waitingFor: undefined, updatedAt: 123, state: "working", stateSince: 123, unread: false },
    { name: "sh-2", pid: 43, clients: 0, created: 6, kind: "shell", dir: realpathSync("/tmp"), cmd: "", sessionId: undefined, title: "(new session)", status: "", waitingFor: undefined, updatedAt: undefined, state: "waiting", stateSince: 7000, unread: false },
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
  const rows = listSessions(home, zmxOut, join(home, "status"), undefined, {}, { since: 0, seen: {} }, {}, false, false, {}, {}, workers);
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
