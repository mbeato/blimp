// Server integration tests (part 2): events, browser, files, kinds/keys, names, runs, secrets, assistant, folders, push, widgets, visuals, uploads, feed, messaging.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import pkg from "../package.json";
import { promptFromHook } from "../src/prompt";
import { findChrome } from "../src/browser/chrome";
import { coordinatorDir, coordinatorName } from "../src/coordinator";
import { projectFolderName } from "../src/folders";
import { addOpened } from "../src/opened";
import { readPhoneToken } from "../src/server";
import { parseZmxList, realDir, zmxPath } from "../src/sessions";
import { visualKey } from "../src/visuals/store";
import { widgetKey } from "../src/widget";
import { createServerHarness, pathWithout } from "./helpers/server-harness";

const { tmp, sock, env, tag, made, homeDir, fakeShell, fakeBin, mainTs, zmx, zmxNames, until, settled, shSession, api, socket, type, flat, clients, cli, getToken } = createServerHarness("s2");

describe("starting sessions", () => {
  test("starts from a 120x36 PTY: the first viewer sees what the session printed before anyone attached", async () => {
    const dir = join(homeDir, tag);
    mkdirSync(dir);
    const r = await api("/sessions", { method: "POST", body: JSON.stringify({ dir, name: "start" }) });
    expect(r.status).toBe(201);
    const { name } = await r.json();
    made.push(name);
    expect(name).toBe(`${tag}-start`);
    // The client that created it is gone; the session isn't.
    await until(() => clients(name) === 0, "the creating zmx client to go");

    const s = await socket(`/sessions/${name}/attach?cols=100&rows=30`);
    await until(() => s.text.includes("fake-claude size=36 120"), "output printed before the first attach");
    type(s.ws, "ping\r");
    await until(() => /ping\r?\n[^]*ping/.test(s.text), "input echoed back by the session");
    s.ws.close();
  }, 15000);

  test("a first message goes to Claude as its prompt, cleaned, after --", async () => {
    const dir = join(homeDir, tag);
    mkdirSync(dir, { recursive: true });
    const post = (body: object) => api("/sessions", { method: "POST", body: JSON.stringify(body) });
    const r = await post({ dir, name: "first", prompt: "-fix\x1b the tests" });
    expect(r.status).toBe(201);
    const { name } = await r.json();
    made.push(name);
    const s = await socket(`/sessions/${name}/attach?cols=100&rows=30`);
    await until(() => flat(s.text).includes("-- -fix the tests]"), "the first message in Claude's arguments");
    s.ws.close();
    expect((await post({ dir, prompt: " \x1b " })).status).toBe(400);
    expect((await post({ dir, prompt: 5 })).status).toBe(400);
    expect((await post({ dir, shell: true, prompt: "hi" })).status).toBe(400);
  }, 15000);

  test("a model and an effort go to Claude Code before the -- and its first message; only for a new claude session", async () => {
    const dir = join(homeDir, tag);
    mkdirSync(dir, { recursive: true });
    const post = (body: object) => api("/sessions", { method: "POST", body: JSON.stringify(body) });
    // Every kind of character a model may have, reaching Claude as one argument.
    const r = await post({ dir, name: "model", prompt: "fix it", model: "claude-opus-5.5_x[1m]", effort: "high" });
    expect(r.status).toBe(201);
    const { name } = await r.json();
    made.push(name);
    const s = await socket(`/sessions/${name}/attach?cols=100&rows=30`);
    // Wrapped rows joined again: with the browser MCP's arguments the arguments line is longer than the terminal is wide.
    await until(() => s.text.replace(/\r\n/g, "").includes("--model claude-opus-5.5_x[1m] --effort high -- fix it]"), "the model and effort in Claude's arguments");
    s.ws.close();
    const refused = async (body: object) => {
      const r = await post({ dir, ...body });
      return [r.status, ((await r.json()) as any).error];
    };
    const badModel = [400, "model must be 1 to 60 letters, digits and . _ - [ ], not starting with -"];
    for (const model of ["claude opus", "x".repeat(61), "opus;", "", 5, "--dangerously-skip-permissions"]) expect(await refused({ model })).toEqual(badModel);
    // 60 characters is not too long: what's refused is the kind, and no session starts.
    expect(await refused({ kind: "shell", model: "m".repeat(60) })).toEqual([400, "only Claude Code, Antigravity or Codex takes a model"]);
    for (const effort of ["extreme", "HIGH", "", 3]) expect(await refused({ effort })).toEqual([400, "effort must be low, medium, high, xhigh or max"]);
    for (const kind of ["claude-glm", "shell"]) {
      expect(await refused({ kind, model: "opus" })).toEqual([400, "only Claude Code, Antigravity or Codex takes a model"]);
      expect(await refused({ kind, effort: "low" })).toEqual([400, "only Claude Code, Antigravity or Codex takes an effort"]);
    }
    expect(await refused({ shell: true, model: "opus" })).toEqual([400, "only Claude Code, Antigravity or Codex takes a model"]);
    const resume = "0123abcd-0123-0123-0123-0123456789ab";
    expect(await refused({ kind: "claude", resume, model: "opus" })).toEqual([400, "a resumed conversation keeps its model"]);
    expect(await refused({ kind: "claude", resume, effort: "max" })).toEqual([400, "a resumed conversation keeps its model"]);
  }, 15000);

  test("blimpd start starts a Claude session in a folder with its first message", async () => {
    const dir = join(homeDir, tag);
    mkdirSync(dir, { recursive: true });
    const r = await cli(["start", dir, "look", "--job", "the logs", "at", "the", "logs"], { ZMX_SESSION: "assistant" });
    expect(r.code).toBe(0);
    const name = r.out.match(/^started (\S+) in /)![1];
    made.push(name);
    expect(r.out).toBe(`started ${name} in ${dir}`);
    const s = await socket(`/sessions/${name}/attach?cols=100&rows=30`);
    await until(() => flat(s.text).includes("-- look at the logs]"), "the first message in Claude's arguments");
    s.ws.close();
    expect(((await (await api("/sessions")).json()) as any[]).find((x) => x.name === name).job).toMatchObject({ reason: "the logs" });
    const usage = "blimpd start: usage: blimpd start <folder> [--channel <id>] [--kind <k>] [--worker] [--worktree <name>] [--model <m>] [--effort <e>] <first message> [--job <reason>]";
    expect(await cli(["start", dir])).toMatchObject({ code: 1, err: usage });
    expect((await cli(["start", join(tmp, "elsewhere"), "hi"])).code).toBe(1);
  }, 15000);

  test("blimpd start reads --model and --effort only right after the folder, so the message can say them", async () => {
    const dir = join(homeDir, tag);
    mkdirSync(dir, { recursive: true });
    for (const [args, seen] of [
      [["--model", "opus", "--effort", "high", "hi", "there"], "--model opus --effort high -- hi there]"],
      [["--effort", "high", "--model", "opus", "hi", "there"], "--model opus --effort high -- hi there]"],
      // After the message's first word, --model is the message's: no model, nothing between the MCP config and the --.
      [["explain", "the", "--model", "flag"], "mcp.json -- explain the --model flag]"],
    ] as [string[], string][]) {
      const r = await cli(["start", dir, ...args]);
      expect(r.code).toBe(0);
      const name = r.out.match(/^started (\S+) in /)![1];
      made.push(name);
      const s = await socket(`/sessions/${name}/attach?cols=100&rows=30`);
      // Wrapped rows joined again: with the browser MCP's arguments the arguments line is longer than the terminal is wide.
      await until(() => s.text.replace(/\r\n/g, "").includes(seen), `${seen} in Claude's arguments`);
      s.ws.close();
    }
    // A missing value, a value that looks like a flag, or a flag twice is a usage error, and nothing starts.
    const usage = "blimpd start: usage: blimpd start <folder> [--channel <id>] [--kind <k>] [--worker] [--worktree <name>] [--model <m>] [--effort <e>] <first message> [--job <reason>]";
    const before = zmxNames().length;
    for (const args of [["--model", "--effort", "high", "hi"], ["--model"], ["--model", "opus", "--model", "haiku", "hi"], ["--model", "-x", "hi"]])
      expect(await cli(["start", dir, ...args])).toMatchObject({ code: 1, err: usage });
    expect(zmxNames().length).toBe(before);
    expect(await cli(["start", dir, "--effort", "extreme", "hi"])).toMatchObject({ code: 1, err: "blimpd start: effort must be low, medium, high, xhigh or max" });
  }, 20000);

  test("blimpd start reads --worker and --worktree there too, in any order, and sends them as worker and worktree", async () => {
    const repo = repoAt(join(homeDir, `${tag}-cli-repo`));
    const wt = join(homeDir, `${tag}-cli-wt`);
    git(repo, "worktree", "add", "-q", wt, "-b", "cli-feat");
    const profile = `--permission-mode auto --settings ${join(tmp, "worker-settings.json")}`;
    for (const [dir, args, seen] of [
      [repo, ["--worker", "--worktree", "w1", "build", "it"], `--worktree w1 ${profile} -- build it]`],
      [repo, ["--worktree", "w2", "--model", "opus", "--worker", "build", "it"], `--model opus --worktree w2 ${profile} -- build it]`],
      [wt, ["--worker", "build", "it"], `mcp.json ${profile} -- build it]`],
      [repo, ["--worktree", "w3", "look"], "mcp.json --worktree w3 -- look]"],
      // After the message's first word, they are the message's.
      [wt, ["explain", "--worker", "--worktree", "x"], "mcp.json -- explain --worker --worktree x]"],
    ] as [string, string[], string][]) {
      const r = await cli(["start", dir, ...args]);
      expect(r).toMatchObject({ code: 0 });
      const name = r.out.match(/^started (\S+) in /)![1];
      made.push(name);
      const s = await socket(`/sessions/${name}/attach?cols=100&rows=30`);
      // Wrapped rows joined again: with the browser MCP's arguments the arguments line is longer than the terminal is wide.
      await until(() => s.text.replace(/\r\n/g, "").includes(seen), `${seen} in Claude's arguments`);
      s.ws.close();
      expect(!!((await (await api("/sessions")).json()) as any[]).find((x) => x.name === name).worker).toBe(args[0] !== "explain" && args.includes("--worker"));
    }
    // A flag twice, --worktree without a name or with one that looks like a flag: a usage error, and nothing starts.
    const usage = "blimpd start: usage: blimpd start <folder> [--channel <id>] [--kind <k>] [--worker] [--worktree <name>] [--model <m>] [--effort <e>] <first message> [--job <reason>]";
    const before = zmxNames().length;
    for (const args of [["--worker", "--worker", "hi"], ["--worktree", "a", "--worktree", "b", "hi"], ["--worktree"], ["--worktree", "--worker", "hi"], ["--worker"]])
      expect(await cli(["start", repo, ...args])).toMatchObject({ code: 1, err: usage });
    expect(zmxNames().length).toBe(before);
    // blimpd's own refusals come back as they are.
    expect(await cli(["start", repo, "--worker", "hi"])).toMatchObject({ code: 1, err: "blimpd start: a worker needs its own worktree: give worktree, or start it in one" });
  }, 30000);

  // A repo with one commit.
  const git = (cwd: string, ...args: string[]) => {
    const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
    if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  };
  const repoAt = (dir: string) => {
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "a"), "a");
    git(dir, "init", "-q", "-b", "main");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "a");
    return dir;
  };

  test("a worktree and the worker profile go to Claude Code after the model and effort, before the --; a worker is remembered", async () => {
    const repo = repoAt(join(homeDir, `${tag}-repo`));
    const wt = join(homeDir, `${tag}-wt`);
    git(repo, "worktree", "add", "-q", wt, "-b", "feat");
    const profile = `--permission-mode auto --settings ${join(tmp, "worker-settings.json")}`;
    const settings = join(tmp, "worker-settings.json");
    writeFileSync(settings, '{"permissions":{"deny":[]}}'); // changed since blimpd started: a worker's start puts it back
    const started: Record<string, string> = {};
    for (const [as, body, seen] of [
      ["wt", { dir: repo, worktree: "t1" }, "--model opus --effort high --worktree t1 -- go]"],
      ["wk", { dir: wt, worker: true }, `--model opus --effort high ${profile} -- go]`],
      ["both", { dir: repo, worktree: "t2", worker: true }, `--model opus --effort high --worktree t2 ${profile} -- go]`],
    ] as [string, object, string][]) {
      const r = await api("/sessions", { method: "POST", body: JSON.stringify({ name: as, model: "opus", effort: "high", prompt: "go", ...body }) });
      expect(r.status).toBe(201);
      const { name } = await r.json();
      made.push(name);
      started[as] = name;
      const s = await socket(`/sessions/${name}/attach?cols=100&rows=30`);
      // Wrapped rows joined again: with the browser MCP's arguments the arguments line is longer than the terminal is wide.
      await until(() => s.text.replace(/\r\n/g, "").includes(seen), `${seen} in Claude's arguments`);
      s.ws.close();
    }
    const memo = JSON.parse(readFileSync(join(tmp, "workers.json"), "utf8"));
    expect(Object.keys(memo)).toEqual(expect.arrayContaining([started.both, started.wk]));
    expect(memo).not.toHaveProperty(started.wt);
    expect(memo[started.wk].at).toBeGreaterThan(Date.now() - 60_000);
    expect(statSync(settings).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(settings, "utf8")).permissions.deny).toContain("Bash(git push:*)");
    // Deleted: the next worker's start writes it again.
    rmSync(settings);
    const r = await api("/sessions", { method: "POST", body: JSON.stringify({ dir: wt, worker: true, prompt: "go" }) });
    expect(r.status).toBe(201);
    made.push(((await r.json()) as any).name);
    expect(JSON.parse(readFileSync(settings, "utf8")).permissions.deny).toContain("Bash(git push:*)");
  }, 20000);

  test("a worktree and a worker are refused when they can't work, and nothing starts", async () => {
    const repo = repoAt(join(homeDir, `${tag}-repo2`));
    const wt = join(homeDir, `${tag}-wt2`);
    git(repo, "worktree", "add", "-q", wt, "-b", "feat2");
    mkdirSync(join(repo, ".claude", "worktrees", "t9"), { recursive: true });
    const refused = async (body: object) => {
      const r = await api("/sessions", { method: "POST", body: JSON.stringify(body) });
      return [r.status, ((await r.json()) as any).error];
    };
    const before = zmxNames().length;
    const badName = [400, "worktree must be 1 to 50 letters, digits, _ and -, starting with a letter or digit"];
    // No dots: git refuses a..b, x.lock and a. as a branch.
    for (const worktree of ["-x", ".x", "a/b", "../x", "a b", "x".repeat(51), "", 5, "a..b", "x.lock", "a.", "a.b"]) expect(await refused({ dir: repo, worktree })).toEqual(badName);
    expect(await refused({ dir: wt, worker: "yes", prompt: "go" })).toEqual([400, "worker must be true or false"]);
    // 1. Claude Code only, and not on a resume.
    for (const kind of ["claude-glm", "codex", "shell"]) {
      expect(await refused({ dir: repo, kind, worktree: "t1" })).toEqual([400, "only Claude Code takes a worktree"]);
      expect(await refused({ dir: wt, kind, worker: true })).toEqual([400, "only Claude Code can be a worker"]);
    }
    expect(await refused({ dir: repo, shell: true, worktree: "t1" })).toEqual([400, "only Claude Code takes a worktree"]);
    const resume = "0123abcd-0123-0123-0123-0123456789ab";
    expect(await refused({ dir: repo, kind: "claude", resume, worktree: "t1" })).toEqual([400, "a resumed conversation can't move to a new worktree"]);
    expect(await refused({ dir: wt, kind: "claude", resume, worker: true })).toEqual([400, "a resumed conversation can't become a worker"]);
    // 2. A repo's top folder, not a folder in it, not a linked worktree, not a folder outside any repo.
    for (const dir of [join(repo, "src"), wt, join(homeDir, tag)]) {
      mkdirSync(dir, { recursive: true });
      expect(await refused({ dir, worktree: "t1" })).toEqual([400, `a worktree is made from a repo's top folder, and ${dir} isn't one`]);
    }
    // 3. Already there.
    expect(await refused({ dir: repo, worktree: "t9" })).toEqual([409, "a worktree named t9 is already there"]);
    // 4. A worker needs its brief.
    expect(await refused({ dir: wt, worker: true })).toEqual([400, "a worker needs a first message: its brief"]);
    // 5. And its own worktree.
    for (const dir of [repo, join(repo, "src")]) expect(await refused({ dir, worker: true, prompt: "go" })).toEqual([400, "a worker needs its own worktree: give worktree, or start it in one"]);
    expect(zmxNames().length).toBe(before);
  }, 20000);

  test("after a start with a worktree, blimpd waits for Claude to make it; a Claude that ended at once is a 409 saying why", async () => {
    const repo = repoAt(join(homeDir, `${tag}-repo4`));
    const post = async (worktree: string) => {
      const r = await api("/sessions", { method: "POST", body: JSON.stringify({ dir: repo, worktree, prompt: "go" }) });
      return [r.status, await r.json()];
    };
    const [status, body] = (await post("made")) as [number, any];
    made.push(body.name);
    expect(status).toBe(201);
    expect(existsSync(join(repo, ".claude", "worktrees", "made"))).toBe(true);
    const second = "If no session was ever opened in that folder, open one there and accept its trust question, then start again.";
    expect(await post("gone-1")).toEqual([409, { error: `Claude ended at once and made no worktree. ${second}` }]);
    expect(await post("refused-1")).toEqual([409, { error: `Error creating worktree: Workspace trust not yet accepted for ${repo} ${second}` }]);
  }, 20000);

  test("a viewer that attaches at once sees what the session printed, while `zmx list` asks all the time", async () => {
    // zmx counts a list asking at the same moment as a client, so blimpd once let its own client go before
    // it got there, and the first viewer got an empty screen (here, at the first start of each run).
    const lists = [1, 2, 3].map(() =>
      Bun.spawn(["sh", "-c", `while :; do "${zmxPath()}" list >/dev/null 2>&1; done`], { env, stdin: "ignore", stdout: "ignore", stderr: "ignore" }),
    );
    try {
      const dir = join(homeDir, tag);
      mkdirSync(dir, { recursive: true });
      for (let i = 0; i < 8; i++) {
        const r = await api("/sessions", { method: "POST", body: JSON.stringify({ dir, name: `busy${i}`, prompt: `go ${i}` }) });
        const { name } = await r.json();
        made.push(name);
        const s = await socket(`/sessions/${name}/attach?cols=100&rows=30`);
        await until(() => flat(s.text).includes(`-- go ${i}]`), `the first output of start ${i + 1}`);
        s.ws.close();
      }
    } finally {
      for (const l of lists) l.kill();
    }
  }, 60000);

  test("two starts at once get two sessions", async () => {
    const dir = join(homeDir, tag);
    const post = () => api("/sessions", { method: "POST", body: JSON.stringify({ dir, name: "twin" }) }).then((r) => r.json());
    const [a, b] = await Promise.all([post(), post()]);
    made.push(a.name, b.name);
    expect([a.name, b.name].sort()).toEqual([`${tag}-twin`, `${tag}-twin-2`]);
    expect(zmxNames()).toEqual(expect.arrayContaining([a.name, b.name]));
  }, 15000);

  test("shell: true starts the login shell without Claude, listed as kind shell", async () => {
    const dir = join(homeDir, tag);
    const r = await api("/sessions", { method: "POST", body: JSON.stringify({ dir, name: "sh", shell: true }) });
    expect(r.status).toBe(201);
    const { name } = await r.json();
    made.push(name);
    const s = await socket(`/sessions/${name}/attach?cols=100&rows=30`);
    // The fake shell got the login-shell arguments and no "-c exec claude".
    await until(() => s.text.includes("fake-shell size="), "the shell's first output");
    s.ws.close();
    const list = await (await api("/sessions")).json();
    expect(list.find((x: any) => x.name === name)?.kind).toBe("shell");
    const post = (body: object) => api("/sessions", { method: "POST", body: JSON.stringify(body) });
    expect((await post({ dir, shell: "yes" })).status).toBe(400);
    expect((await post({ dir, shell: true, resume: "0123abcd-0123-0123-0123-0123456789ab" })).status).toBe(400);
  }, 15000);

  test("DELETE /sessions/<name> ends the session; 404 for one that isn't there", async () => {
    const name = await shSession("doomed");
    const s = await socket(`/sessions/${name}/attach`);
    const r = await api(`/sessions/${name}`, { method: "DELETE" });
    expect(r.status).toBe(204);
    expect(zmxNames()).not.toContain(name);
    await until(() => s.closed?.code === 4000, "the attached client to see the session end");
    expect((await api(`/sessions/${name}`, { method: "DELETE" })).status).toBe(404);
    expect((await api(`/sessions/..%2F..`, { method: "DELETE" })).status).toBe(404);
    expect((await api(`/sessions/${name}`, { method: "DELETE" }, false)).status).toBe(401);
  }, 15000);
});

describe("handoff", () => {
  const claudeDir = join(tmp, "claude");
  // A stand-in Claude that, typed the handoff request, does what Claude would: writes the file, and the
  // request and a reply naming the file (relative to its folder) go in its transcript.
  const fakeWriter = join(tmp, "fake-handoff-claude");
  writeFileSync(
    fakeWriter,
    `#!/bin/sh
# $1: transcript, $2: folder
while IFS= read -r l; do case "$l" in *"Write a handoff so a fresh session"*)
  mkdir -p "$2/notes/today" && echo "# where it stands" > "$2/notes/today/HANDOFF-tests.md"
  t=$(date -u +%Y-%m-%dT%H:%M:%S.000Z)
  printf '{"type":"user","timestamp":"%s","message":{"role":"user","content":"Write a handoff so a fresh session can continue this work"}}\\n' "$t" >> "$1"
  printf '{"type":"assistant","timestamp":"%s","cwd":"%s","message":{"role":"assistant","content":[{"type":"text","text":"notes/today/HANDOFF-tests.md"}]}}\\n' "$t" "$2" >> "$1";;
esac; done
`,
  );
  chmodSync(fakeWriter, 0o755);

  async function fakeClaude(suffix: string, sessionId: string, dir: string) {
    const transcript = join(claudeDir, "projects", "p", `${sessionId}.jsonl`);
    mkdirSync(join(claudeDir, "sessions"), { recursive: true });
    mkdirSync(join(claudeDir, "projects", "p"), { recursive: true });
    writeFileSync(transcript, "");
    const name = await shSession(suffix, [fakeWriter, transcript, dir]);
    const pid = parseZmxList(zmx("list").stdout.toString()).find((s) => s.name === name)!.pid;
    writeFileSync(join(claudeDir, "sessions", `${pid}.json`), JSON.stringify({ sessionId, cwd: dir, status: "idle" }));
    return { name, transcript };
  }
  const handoff = (name: string) => api(`/sessions/${name}/handoff`, { method: "POST" });
  const listed = async (name: string) => ((await (await api("/sessions")).json()) as any[]).find((s) => s.name === name);

  test("POST /sessions/<name>/handoff: Claude writes the file, then a new session in the folder is told to read it, linked both ways", async () => {
    const dir = join(homeDir, `${tag}-ho`);
    mkdirSync(dir, { recursive: true });
    const { name } = await fakeClaude("ho1", "40404040-4040-4040-8040-404040404040", dir);
    const r = await handoff(name);
    expect([r.status, await r.json()]).toEqual([202, { state: "writing" }]);
    expect((await handoff(name)).status).toBe(409); // one at a time
    const started = await until(async () => (await listed(name))?.handoff?.state === "started" && (await listed(name)), "the new session to start", 15000);
    made.push(started.handoff.child);
    expect(started.handoff).toEqual({ state: "started", child: started.handoff.child, file: join(dir, "notes", "today", "HANDOFF-tests.md") });
    expect(started.handoff.child.startsWith(`${tag}-ho-`)).toBe(true);
    const child = await listed(started.handoff.child);
    expect([child.parent, child.kind, child.dir]).toEqual([name, "claude", dir]);
    const s = await socket(`/sessions/${started.handoff.child}/attach?cols=100&rows=30`);
    // Wrapped rows joined again: with the browser MCP's arguments (on a machine with Chrome, as CI), the
    // arguments line is longer than the terminal is wide (as for kinds, 217453f).
    await until(() => s.text.replace(/\r\n/g, "").includes("-- Read notes/today/HANDOFF-tests.md and do it]"), "the first message in Claude's arguments");
    s.ws.close();
    expect(statSync(join(tmp, "handoffs.json")).mode & 0o777).toBe(0o600);
  }, 30000);

  test("a session in its own worktree hands off to a new session in that worktree", async () => {
    const wt = join(tmp, ".claude", "worktrees", "ho-wt");
    mkdirSync(wt, { recursive: true });
    const { name } = await fakeClaude("ho5", "43434343-4343-4343-8343-434343434343", wt);
    expect([(await listed(name)).dir, (await listed(name)).cwd]).toEqual([realpathSync(tmp), wt]);
    expect((await handoff(name)).status).toBe(202);
    const started = await until(async () => (await listed(name))?.handoff?.state === "started" && (await listed(name)), "the new session to start", 15000);
    made.push(started.handoff.child);
    expect(started.handoff.file).toBe(join(wt, "notes", "today", "HANDOFF-tests.md"));
    expect((await listed(started.handoff.child)).dir).toBe(wt);
    const s = await socket(`/sessions/${started.handoff.child}/attach?cols=100&rows=30`);
    await until(() => s.text.replace(/\r\n/g, "").includes("-- Read notes/today/HANDOFF-tests.md and do it]"), "the first message, relative to the worktree");
    s.ws.close();
  }, 30000);

  test("refused while Claude asks something, for a session that isn't Claude, and for one that isn't there", async () => {
    const sid = "41414141-4141-4141-8141-414141414141";
    const { name } = await fakeClaude("ho2", sid, tmp);
    mkdirSync(join(tmp, "status"), { recursive: true });
    writeFileSync(join(tmp, "status", `${name}.json`), JSON.stringify({ state: "waiting", at: Date.now(), sessionId: sid, event: "PermissionRequest",
      prompt: { kind: "permission", tool: "Bash", summary: "Ran `ls`", options: ["Yes", "No"], keys: ["1", "\x1b"], answerable: true } }));
    const r = await handoff(name);
    expect([r.status, (await r.json()).error]).toEqual([409, "Claude is asking something. Answer it first."]);
    expect((await listed(name)).handoff).toBeUndefined();
    expect((await handoff(await shSession("ho3"))).status).toBe(400);
    expect((await handoff(`${tag}-nope`)).status).toBe(404);
  }, 15000);

  test("refused for a worker: its next session would start without the profile, in the repo's main folder", async () => {
    const { name } = await fakeClaude("ho4", "42424242-4242-4242-8242-424242424242", tmp);
    writeFileSync(join(tmp, "workers.json"), JSON.stringify({ [name]: { at: Date.now() } }));
    const r = await handoff(name);
    expect([r.status, (await r.json()).error]).toEqual([409, "A worker can't continue in a new session yet: start a new worker with what's left."]);
    expect((await listed(name)).worker).toBe(true);
    expect((await listed(name)).handoff).toBeUndefined();
  }, 15000);
});

describe("events", () => {
  test("sends the session list on connect, with state", async () => {
    const name = await shSession("c");
    const e = await socket("/events");
    const msg = await until(() => e.messages.find((m) => m.type === "sessions"), "sessions message");
    const s = msg.sessions.find((x: any) => x.name === name);
    expect(s).toMatchObject({ name, title: "(new session)", state: "unknown" });
    expect(msg.digests).toEqual({}); // names are off here

    // A hook file for it shows up within the 1 s check.
    mkdirSync(join(tmp, "status"), { recursive: true });
    writeFileSync(join(tmp, "status", `${name}.json`), JSON.stringify({ state: "waiting", at: Date.now() }));
    await until(
      () => e.messages.some((m) => m.type === "sessions" && m.sessions.some((x: any) => x.name === name && x.state === "waiting")),
      "waiting state",
      3000,
    );
    e.ws.close();
  });

  test("ports that programs in a session listen on: listed with the session, over /ports and the events socket", async () => {
    // A free port, then a web server on it inside a session (on IPv4), and one on IPv6 only.
    const free = () => {
      const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
      const p = s.port;
      s.stop(true);
      return p;
    };
    const [p4, p6] = [free(), free()];
    const serve = (host: string, port: number) => [
      "bun",
      "-e",
      `Bun.serve({ hostname: "${host}", port: ${port}, fetch: () => new Response("hi") }); setInterval(() => {}, 1e9)`,
    ];
    const v4 = await shSession("port4", serve("127.0.0.1", p4));
    const v6 = await shSession("port6", serve("::1", p6));
    const ports = await until(async () => {
      const list: any[] = await (await api("/ports")).json();
      return list.some((x) => x.port === p4) && list.some((x) => x.port === p6) && list;
    }, "the two ports", 10_000);
    expect(ports.find((x: any) => x.port === p4)).toMatchObject({ port: p4, host: "127.0.0.1", session: v4, command: "bun" });
    expect(ports.find((x: any) => x.port === p6)).toMatchObject({ port: p6, host: "::1", session: v6 });
    // Only this test's two sessions' ports, not blimpd's own socket. (Real sessions on this
    // machine may be serving something too, so only the test's are counted.)
    expect(ports.filter((x: any) => x.session.startsWith(tag)).map((x: any) => x.port).sort()).toEqual([p4, p6].sort());

    const e = await socket("/events");
    const msg = await until(() => e.messages.find((m) => m.type === "ports"), "ports message", 5000);
    expect(msg.ports.map((x: any) => x.port)).toContain(p4);
    zmx("kill", v4);
    await until(() => e.messages.some((m) => m.type === "ports" && !m.ports.some((x: any) => x.port === p4)), "port gone", 8000);
    e.ws.close();
  });

  test("watched folders and files report changes, debounced; paths outside home are ignored", async () => {
    const file = join(homeDir, "notes.md");
    writeFileSync(file, "one");
    const e = await socket("/events");
    e.ws.send(JSON.stringify({ type: "watch", paths: [homeDir, file, tmp] }));
    await Bun.sleep(100);
    writeFileSync(file, "two");
    writeFileSync(join(tmp, "outside.txt"), "x");
    const fs = await until(() => e.messages.find((m) => m.type === "fs"), "fs message");
    expect(fs.paths.sort()).toEqual([homeDir, file].sort());

    // A save by rename (what blimp and most editors do) keeps the file watched.
    e.messages.length = 0;
    expect((await api(`/fs/file?path=${encodeURIComponent(file)}`, { method: "PUT", body: "three" })).status).toBe(200);
    await until(() => e.messages.some((m) => m.type === "fs" && m.paths.includes(file)), "fs after rename save");
    await Bun.sleep(300);
    e.messages.length = 0;
    writeFileSync(file, "four");
    await until(() => e.messages.some((m) => m.type === "fs" && m.paths.includes(file)), "fs after a later write");
    expect(e.messages.flatMap((m) => m.paths ?? [])).not.toContain(tmp);
    e.ws.close();
  });
});

describe("server browser", () => {
  // Chrome is started by the first tab; without one on this server, opening a tab says how to get one.
  const chrome = findChrome();
  const site = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("<title>Served</title>hi", { headers: { "content-type": "text/html" } }) });
  afterAll(() => site.stop());
  // Two sleeping tabs, saved as blimpd saves them. blimpd runs in its own process, where the tests
  // can't put a tab to sleep, so they're in its tabs.json before it starts: describe bodies run as
  // the file loads, before beforeAll starts blimpd.
  const slept = `http://127.0.0.1:${site.port}/slept`;
  mkdirSync(join(tmp, "browser"), { recursive: true });
  writeFileSync(
    join(tmp, "browser", "tabs.json"),
    JSON.stringify([
      { folder: homeDir, url: slept, id: "slept-1", title: "Slept", asleep: true, madeAt: 1 },
      { folder: homeDir, url: `${slept}-2`, id: "slept-2", title: "Slept 2", asleep: true, madeAt: 2 },
    ]),
  );

  test("tabs: bad addresses and folders refused, an unknown tab is 404", async () => {
    const post = (body: object) => api("/browser/tabs", { method: "POST", body: JSON.stringify(body) });
    expect((await post({ dir: homeDir, url: "file:///etc/passwd" })).status).toBe(400);
    expect((await post({ dir: homeDir, url: "javascript:alert(1)" })).status).toBe(400);
    expect((await post({ url: "https://example.com/" })).status).toBe(400);
    expect((await post({ dir: "/etc", url: "https://example.com/" })).status).toBe(403);
    expect((await api("/browser/tabs/nope", { method: "DELETE" })).status).toBe(404);
    expect((await api("/browser/tabs", {}, false)).status).toBe(401);
    expect((await api("/browser/tabs/nope/wake", { method: "POST" })).status).toBe(404);
    expect((await api("/browser/tabs/slept-1/wake", { method: "POST" }, false)).status).toBe(401);
  });

  test("sleeping tabs: listed asleep over GET and the events socket, no view, closed by DELETE", async () => {
    const tabs = (await (await api("/browser/tabs")).json()) as any[];
    expect(tabs.find((t) => t.id === "slept-1")).toEqual({ id: "slept-1", folder: homeDir, url: slept, title: "Slept", asleep: true });
    const e = await socket("/events");
    await until(() => e.messages.some((m) => m.type === "browser" && m.tabs.some((t: any) => t.id === "slept-1" && t.asleep === true)), "the sleeping tab on the events socket");
    e.ws.close();
    expect((await api("/browser/tabs/slept-1/view")).status).toBe(404);
    expect((await api("/browser/tabs/slept-2", { method: "DELETE" })).status).toBe(204);
    expect(((await (await api("/browser/tabs")).json()) as any[]).some((t) => t.id === "slept-2")).toBe(false);
  });

  (chrome ? test : test.skip)("waking a sleeping tab: a new id in the old one's place", async () => {
    const r = await api("/browser/tabs/slept-1/wake", { method: "POST" });
    expect(r.status).toBe(200);
    const { id } = await r.json();
    expect(id).toBeString();
    expect(id).not.toBe("slept-1");
    const tabs = await until(async () => {
      const list = (await (await api("/browser/tabs")).json()) as any[];
      return list.some((t) => t.id === id) && list;
    }, "the woken tab");
    expect(tabs.find((t) => t.id === id)).toMatchObject({ folder: homeDir, url: slept });
    expect(tabs.find((t) => t.id === id).asleep).toBeUndefined();
    expect(tabs.some((t) => t.id === "slept-1")).toBe(false);
    expect((await api("/browser/tabs/slept-1/wake", { method: "POST" })).status).toBe(404);
    expect((await api(`/browser/tabs/${id}`, { method: "DELETE" })).status).toBe(204);
  }, 30_000);

  (chrome ? test : test.skip)("a tab opened for a folder: listed for it and not for others, over GET and the events socket, then closed", async () => {
    const e = await socket("/events");
    await until(() => e.messages.some((m) => m.type === "browser"), "the first browser message");
    const url = `http://127.0.0.1:${site.port}/a`;
    const r = await api("/browser/tabs", { method: "POST", body: JSON.stringify({ dir: homeDir, url }) });
    expect(r.status).toBe(201);
    const { id } = await r.json();
    const mine = await until(async () => ((await (await api(`/browser/tabs?dir=${encodeURIComponent(homeDir)}`)).json()) as any[]).find((t) => t.id === id), "the tab");
    expect(mine).toMatchObject({ folder: homeDir, url });
    expect(await (await api(`/browser/tabs?dir=${encodeURIComponent(homedir())}`)).json()).toEqual([]);
    await until(() => e.messages.some((m) => m.type === "browser" && m.tabs.some((t: any) => t.id === id && t.title === "Served")), "the tab with its title on the events socket", 8000);
    // A live view: frames (JPEG) once it has a size; a click goes to the page.
    expect((await api(`/browser/tabs/nope/view`)).status).toBe(404);
    const v = await socket(`/browser/tabs/${id}/view`);
    const frames: ArrayBuffer[] = [];
    v.ws.onmessage = (ev) => (typeof ev.data === "string" ? v.messages.push(JSON.parse(ev.data)) : frames.push(ev.data as ArrayBuffer));
    v.ws.send(JSON.stringify({ type: "size", width: 320, height: 200, scale: 1 }));
    await until(() => frames.length > 0, "a frame");
    expect(new Uint8Array(frames[0])[0]).toBe(0xff);
    await until(() => v.messages.some((m) => m.type === "info" && m.url === url), "the view's info");
    v.ws.close();
    expect((await api(`/browser/tabs/${id}`, { method: "DELETE" })).status).toBe(204);
    await until(async () => !((await (await api("/browser/tabs")).json()) as any[]).some((t) => t.id === id), "the tab to close");
    e.ws.close();
  }, 30_000);
});

describe("files over HTTP", () => {
  test("read, conflict, overwrite, list, 403 outside home", async () => {
    const file = join(homeDir, "a.txt");
    writeFileSync(file, "hello");
    const q = (p: string) => encodeURIComponent(p);

    const r = await api(`/fs/file?path=${q(file)}`);
    expect(await r.text()).toBe("hello");
    expect(r.headers.get("access-control-expose-headers")).toBe("X-Blimp-Mtime");
    const mtime = Number(r.headers.get("x-blimp-mtime"));

    const put = await api(`/fs/file?path=${q(file)}&baseMtime=${mtime}`, { method: "PUT", body: "edited" });
    expect(put.status).toBe(200);
    const { mtime: m2 } = await put.json();
    const stale = await api(`/fs/file?path=${q(file)}&baseMtime=${mtime - 1000}`, { method: "PUT", body: "mine" });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: "changed on the server", mtime: m2 });
    expect(readFileSync(file, "utf8")).toBe("edited");

    const list = await (await api(`/fs/list?path=${q(homeDir)}`)).json();
    expect(list.path).toBe(homeDir);
    expect(list.real).toBe(homeDir);
    expect(list.entries.map((e: any) => e.name)).toContain("a.txt");

    const realDir = join(homeDir, "real-folder");
    const symDir = join(homeDir, "sym-folder");
    mkdirSync(realDir);
    symlinkSync(realDir, symDir);
    const symList = await (await api(`/fs/list?path=${q(symDir)}`)).json();
    expect(symList.path).toBe(symDir);
    expect(symList.real).toBe(realpathSync(realDir));

    expect((await api(`/fs/list?path=${q(tmp)}`)).status).toBe(403);
    expect((await api(`/fs/file?path=${q("/etc/passwd")}`)).status).toBe(403);
    expect((await api(`/fs/list?path=${q(join(homeDir, "missing"))}`)).status).toBe(404);
    expect((await api(`/fs/files?root=${q(homeDir)}`)).status).toBe(200);
  });

  test("mkdir and create: new names only, inside home, parent must exist", async () => {
    const post = (route: string, path: string) => api(route, { method: "POST", body: JSON.stringify({ path }) });
    const dir = join(homeDir, "made");
    expect((await post("/fs/mkdir", dir)).status).toBe(201);
    expect(statSync(dir).isDirectory()).toBe(true);
    expect((await post("/fs/mkdir", dir)).status).toBe(409);
    const file = join(dir, "new.txt");
    const r = await post("/fs/create", file);
    expect(r.status).toBe(201);
    expect((await r.json()).mtime).toBeGreaterThan(0);
    expect(readFileSync(file, "utf8")).toBe("");
    writeFileSync(file, "keep me");
    expect((await post("/fs/create", file)).status).toBe(409);
    expect(readFileSync(file, "utf8")).toBe("keep me");
    expect((await post("/fs/mkdir", join(homeDir, "no/such/parent"))).status).toBe(403);
    expect((await post("/fs/mkdir", join(tmp, "outside"))).status).toBe(403);
    expect((await post("/fs/create", "relative.txt")).status).toBe(400);
    expect((await api("/fs/mkdir", { method: "POST", body: "{}" })).status).toBe(400);
  });

  test("rename and move: never over a name that's there, never a folder into itself; delete: files and folders", async () => {
    const q = (p: string) => encodeURIComponent(p);
    const mv = (from: unknown, to: unknown) => api("/fs/rename", { method: "POST", body: JSON.stringify({ from, to }) });
    const del = (p: string) => api(`/fs/file?path=${q(p)}`, { method: "DELETE" });
    const dir = join(homeDir, "mv");
    mkdirSync(join(dir, "docs"), { recursive: true });
    writeFileSync(join(dir, "a.txt"), "a");
    writeFileSync(join(dir, "docs", "b.txt"), "b");

    const r = await mv(join(dir, "a.txt"), join(dir, "c.txt"));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ path: join(dir, "c.txt") });
    expect(readFileSync(join(dir, "c.txt"), "utf8")).toBe("a");
    expect((await mv(join(dir, "c.txt"), join(dir, "docs", "c.txt"))).status).toBe(200);
    expect(readFileSync(join(dir, "docs", "c.txt"), "utf8")).toBe("a");

    writeFileSync(join(dir, "b.txt"), "other b");
    expect((await mv(join(dir, "b.txt"), join(dir, "docs", "b.txt"))).status).toBe(409);
    expect(readFileSync(join(dir, "docs", "b.txt"), "utf8")).toBe("b");
    expect((await mv(join(dir, "docs"), join(dir, "docs", "docs"))).status).toBe(400);
    expect((await mv(join(dir, "missing"), join(dir, "x"))).status).toBe(404);
    expect((await mv(join(dir, "b.txt"), join(dir, "no", "b.txt"))).status).toBe(404);
    expect(existsSync(join(dir, "no"))).toBe(false);
    expect((await mv(join(dir, "b.txt"), join(tmp, "b.txt"))).status).toBe(403);
    expect((await mv(join(dir, "b.txt"), "b2.txt")).status).toBe(400);
    expect((await mv(join(dir, "b.txt"), undefined)).status).toBe(400);

    expect((await del(join(dir, "b.txt"))).status).toBe(204);
    expect(existsSync(join(dir, "b.txt"))).toBe(false);
    expect((await del(join(dir, "docs"))).status).toBe(204);
    expect(existsSync(join(dir, "docs"))).toBe(false);
    expect((await del(join(dir, "docs"))).status).toBe(404);
    // Home itself and blimp's own files: the secrets tests below, on a blimpd with a home of its own.
    expect((await del("/etc/passwd")).status).toBe(403);
    expect((await api(`/fs/file?path=relative`, { method: "DELETE" })).status).toBe(400);
  });

  test("download: a file as it is, a folder as .tar.gz; inside home only", async () => {
    const q = (p: string) => encodeURIComponent(p);
    const dir = join(homeDir, "dl");
    mkdirSync(join(dir, "sub"), { recursive: true });
    writeFileSync(join(dir, "a.bin"), new Uint8Array([0, 1, 2, 255]));
    writeFileSync(join(dir, "sub", "b.txt"), "bee");
    symlinkSync("/etc/passwd", join(dir, "sub", "out"));

    const f = await api(`/fs/download?path=${q(join(dir, "a.bin"))}`);
    expect(f.status).toBe(200);
    expect([...new Uint8Array(await f.arrayBuffer())]).toEqual([0, 1, 2, 255]);
    expect(f.headers.get("content-disposition")).toBe(`attachment; filename*=UTF-8''a.bin`);

    const t = await api(`/fs/download?path=${q(dir)}`);
    expect(t.status).toBe(200);
    expect(t.headers.get("content-disposition")).toBe(`attachment; filename*=UTF-8''dl.tar.gz`);
    const tgz = join(tmp, "dl.tar.gz");
    writeFileSync(tgz, new Uint8Array(await t.arrayBuffer()));
    const listing = Bun.spawnSync(["tar", "-tvzf", tgz]).stdout.toString();
    expect(listing).toContain("dl/a.bin");
    expect(listing).toContain("dl/sub/b.txt");
    // A symlink goes in as a link; what it points at outside home is never read.
    expect(listing).toMatch(/dl\/sub\/out -> \/etc\/passwd/);
    expect(listing).not.toContain("root:");

    // tar failing part way (an unreadable file) fails the download instead of ending it short.
    writeFileSync(join(dir, "sub", "locked"), "x");
    chmodSync(join(dir, "sub", "locked"), 0);
    const bad = await api(`/fs/download?path=${q(dir)}`);
    expect(bad.status).toBe(200);
    expect(await bad.arrayBuffer().then(() => "complete", () => "failed")).toBe("failed");
    chmodSync(join(dir, "sub", "locked"), 0o600);

    expect((await api(`/fs/download?path=${q("/etc/passwd")}`)).status).toBe(403);
    expect((await api(`/fs/download?path=${q(join(dir, "missing"))}`)).status).toBe(404);
  });

  test("upload: new names only unless replace, never into a folder's name, streamed into place", async () => {
    const q = (p: string) => encodeURIComponent(p);
    const dir = join(homeDir, "ul");
    mkdirSync(join(dir, "taken-dir"), { recursive: true });
    const put = (path: string, body: BodyInit, mode = "new") => api(`/fs/upload?path=${q(path)}&mode=${mode}`, { method: "PUT", body });

    const big = new Uint8Array(3 * 1024 * 1024).map((_, i) => i % 251);
    const r = await put(join(dir, "big.bin"), big);
    expect(r.status).toBe(201);
    expect((await r.json()).size).toBe(big.length);
    expect(readFileSync(join(dir, "big.bin")).equals(Buffer.from(big))).toBe(true);

    expect((await put(join(dir, "big.bin"), "other")).status).toBe(409);
    expect(readFileSync(join(dir, "big.bin")).length).toBe(big.length);
    expect((await put(join(dir, "big.bin"), "other", "replace")).status).toBe(201);
    expect(readFileSync(join(dir, "big.bin"), "utf8")).toBe("other");

    // Replace keeps the file's permissions (a 600 key stays 600, a script stays runnable).
    writeFileSync(join(dir, "key"), "old");
    chmodSync(join(dir, "key"), 0o600);
    expect((await put(join(dir, "key"), "new", "replace")).status).toBe(201);
    expect(statSync(join(dir, "key")).mode & 0o777).toBe(0o600);
    rmSync(join(dir, "key"));

    expect((await put(join(dir, "taken-dir"), "x", "replace")).status).toBe(409);
    expect((await put(join(dir, "f.txt"), "x", "sideways")).status).toBe(400);
    expect((await put(join(tmp, "outside.txt"), "x")).status).toBe(403);
    expect((await put(join(dir, "no/such/f.txt"), "x")).status).toBe(403);
    // No temp files left behind.
    expect(readdirSync(dir).sort()).toEqual(["big.bin", "taken-dir"]);
  });

  test("POST /sessions checks resume ids and the home folder", async () => {
    const post = (body: object) => api("/sessions", { method: "POST", body: JSON.stringify(body) });
    expect((await post({ dir: homeDir, resume: "$(touch /tmp/x)" })).status).toBe(400);
    expect((await post({ dir: tmp })).status).toBe(403);
    expect((await post({})).status).toBe(400);
  });
});

// A second blimpd, with a temp home: the Z.ai key, ~/.codex and kinds.json it reads and writes
// are all in there, never in the real home. The fake launchers are first on its PATH, and host `agy` is excluded.
describe("kinds and keys", () => {
  const kTmp = mkdtempSync(join(tmpdir(), "blimp-kinds-"));
  const kHome = realpathSync(mkdtempSync(join(tmpdir(), "blimp-kinds-home-")));
  const kSock = join(kTmp, "blimpd.sock");
  const keyFile = join(kHome, ".config", "zai", "key");
  const KEY = "zai-test-key.0123456789abcdef";
  let kServer: ReturnType<typeof Bun.spawn>;
  let kToken = "";
  const kApi = (path: string, init: RequestInit = {}) =>
    fetch(`http://blimpd${path}`, { ...init, unix: kSock, headers: { Authorization: `Bearer ${kToken}`, ...(init.headers as any) } } as any);
  const post = (body: object) => kApi("/sessions", { method: "POST", body: JSON.stringify(body) });
  const kinds = async () => (await (await kApi("/kinds")).json()) as { id: string; label: string; available: boolean; harness?: string; note?: string }[];
  const dir = join(kHome, tag);
  const blimpdLog = join(kTmp, "blimpd.log");
  const kPath = `${fakeBin}:${pathWithout(env.PATH, kTmp, "agy")}`;
  const browserOn = !!findChrome(kHome, (n) => Bun.which(n, { PATH: kPath })) && !!Bun.which("npx", { PATH: kPath });
  // Claude and Codex always get blimp's MCP (the show tool), and the browser's too when this blimpd finds a Chrome
  // (in kHome or on PATH) and npx (browser/mcp.ts): what's added to their arguments (Claude: the file with both then).
  const claudeMcp = `--mcp-config ${browserOn ? join(kTmp, "browser", "mcp.json") : join(kTmp, "mcp.json")}`;
  // env_vars: the two variables Codex passes on to each server (kinds.ts).
  const codexEnv = (name: string) => String.raw` -c mcp_servers\.${name}\.env_vars=\["ZMX_SESSION","BLIMPD_SOCKET"\]`;
  const blimpCodex = String.raw`-c mcp_servers\.blimp\.command="[^"]+" -c mcp_servers\.blimp\.args=\[[^\]]*"visuals-mcp"\]` + codexEnv("blimp");
  const browserCodex = String.raw` -c mcp_servers\.blimp-browser\.command="[^"]+" -c mcp_servers\.blimp-browser\.args=\[[^\]]*"browser-mcp"\]` + codexEnv("blimp-browser");
  const codexMcp = new RegExp(`^${blimpCodex}${browserOn ? browserCodex : ""}$`);
  const withMcp = (rest: string) => [claudeMcp, rest].filter(Boolean).join(" ");

  // Starts a session of this kind and returns its name and what it printed first.
  async function startKind(kind: string, name: string, waitFor: string, extra = {}) {
    const r = await post({ dir, name, kind, ...extra });
    expect(r.status).toBe(201);
    const { name: made_ } = await r.json();
    made.push(made_);
    const s = await new Promise<Awaited<ReturnType<typeof socket>>>((res, rej) => {
      const ws = new WebSocket(`ws+unix://${kSock}:/sessions/${made_}/attach?token=${kToken}`);
      ws.binaryType = "arraybuffer";
      const x = { ws, text: "", messages: [] as any[], closed: undefined as any };
      ws.onmessage = (e) => (x.text += typeof e.data === "string" ? "" : new TextDecoder().decode(e.data));
      ws.onopen = () => res(x);
      ws.onerror = () => rej(new Error("attach failed"));
    });
    await until(() => s.text.includes(waitFor), `${kind} output`);
    s.ws.close();
    // Lines the terminal wrapped at 120 columns joined again: with the browser MCP's arguments
    // (on a machine with Chrome), the arguments line is longer than that.
    return { name: made_, text: s.text.replace(/\r\n/g, "") };
  }

  beforeAll(async () => {
    mkdirSync(dir);
    const out = Bun.file(blimpdLog);
    const kEnv: Record<string, string | undefined> = {
      ...env,
      HOME: kHome,
      BLIMPD_SOCKET: kSock,
      SHELL: fakeShell,
      PATH: kPath,
      BLIMP_TEST_PROFILE: join(kHome, "profile"),
    };
    delete kEnv.CODEX_HOME;
    writeFileSync(join(kTmp, "config.json"), JSON.stringify({ names: false }));
    kServer = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "main.ts"), "serve"], { env: kEnv, stdout: out, stderr: out });
    await until(() => {
      try {
        return statSync(kSock).isSocket() && (kToken = readFileSync(join(kTmp, "token"), "utf8").trim());
      } catch {
        return false;
      }
    }, "the second blimpd to start");
  });

  afterAll(() => {
    kServer?.kill();
    rmSync(kTmp, { recursive: true, force: true });
    rmSync(kHome, { recursive: true, force: true });
  });

  test("GET /kinds: in order, with why one isn't available, and Codex's sign-in", async () => {
    expect(await kinds()).toEqual([
      { id: "claude", label: "Claude Code", available: true },
      { id: "claude-glm", label: "Claude Code on GLM", available: false, note: "Add a Z.ai key in Settings" },
      { id: "codex", label: "Codex", available: true, note: "not signed in" },
      { id: "shell", label: "Shell", available: true },
    ]);
    mkdirSync(join(kHome, ".codex"));
    writeFileSync(join(kHome, ".codex", "auth.json"), "{}");
    expect((await kinds()).find((k) => k.id === "codex")?.note).toBe("signed in");
    expect((await post({ dir, kind: "claude-glm" })).status).toBe(400);
    expect((await post({ dir, kind: "nope" })).status).toBe(400);
    expect((await post({ dir, kind: 3 })).status).toBe(400);
    expect((await post({ dir, kind: "codex", shell: true })).status).toBe(400);
    expect((await post({ dir, kind: "codex-login", resume: "0123abcd-0123-0123-0123-0123456789ab" })).status).toBe(400);
    expect((await post({ dir, kind: "shell", resume: "0123abcd-0123-0123-0123-0123456789ab" })).status).toBe(400);
  });

  test("PUT /keys/zai: 600 in a 700 folder, 400 for a bad key, never returned; DELETE takes it out", async () => {
    const put = (body: unknown) => kApi("/keys/zai", { method: "PUT", body: JSON.stringify(body) });
    for (const bad of ["short", "has a space in it", "x".repeat(501), "tab\there-and-more", 42, undefined])
      expect((await put({ key: bad })).status).toBe(400);
    expect((await kApi("/keys/zai", { method: "PUT", body: "not json" })).status).toBe(400);
    expect(existsSync(keyFile)).toBe(false);

    expect((await put({ key: KEY })).status).toBe(204);
    expect(readFileSync(keyFile, "utf8")).toBe(KEY);
    expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    expect(statSync(join(kHome, ".config", "zai")).mode & 0o777).toBe(0o700);
    expect(readdirSync(join(kHome, ".config", "zai"))).toEqual(["key"]); // no temp file left
    const keys = await kApi("/keys");
    expect(await keys.text()).toBe('{"zai":true}');
    expect((await kinds()).find((k) => k.id === "claude-glm")).toEqual({ id: "claude-glm", label: "Claude Code on GLM", available: true });

    expect((await kApi("/keys/zai", { method: "DELETE" })).status).toBe(204);
    expect(existsSync(keyFile)).toBe(false);
    expect(await (await kApi("/keys")).json()).toEqual({ zai: false });
    expect((await kinds()).find((k) => k.id === "claude-glm")?.available).toBe(false);
  });

  test("the fs api never serves blimp's own key files, nor a folder that holds one", async () => {
    expect((await kApi("/keys/zai", { method: "PUT", body: JSON.stringify({ key: KEY }) })).status).toBe(204);
    const q = (p: string) => encodeURIComponent(p);
    const r = await kApi(`/fs/file?path=${q(keyFile)}`);
    expect(r.status).toBe(403); // plain home containment would have served the key here
    expect(await r.text()).not.toContain(KEY);
    expect((await kApi(`/fs/download?path=${q(join(kHome, ".config"))}`)).status).toBe(403);
    expect((await kApi(`/fs/download?path=${q(kHome)}`)).status).toBe(403); // its tar would archive the key
  });

  test("POST /sessions starts each kind's command; the GLM key goes in the environment only", async () => {
    expect((await kApi("/keys/zai", { method: "PUT", body: JSON.stringify({ key: KEY }) })).status).toBe(204);
    // A login profile with its own Anthropic settings: they must not win over GLM's.
    writeFileSync(
      join(kHome, "profile"),
      "export ANTHROPIC_BASE_URL=https://elsewhere.example ANTHROPIC_AUTH_TOKEN=theirs ANTHROPIC_MODEL=their-model ANTHROPIC_API_KEY=theirs\n",
    );
    const claude = await startKind("claude", "k-claude", "custom=");
    expect(claude.text).toContain("fake-claude size=36 120");
    expect(claude.text).toContain(`args:[${claudeMcp}]`);
    expect(claude.text).not.toContain("token=from-key-file");
    const conv = "0123abcd-0123-0123-0123-0123456789ab";
    const glm = await startKind("claude-glm", "k-glm", "token=from-key-file", { resume: conv });
    expect(glm.text).toContain("fake-claude size=36 120");
    expect(glm.text).toContain(`args:[${withMcp(`--resume ${conv}`)}]`);
    // Claude Code's own key is unset, as claude-glm does, so the Z.ai one is used, at Z.ai.
    expect(glm.text).toContain("model=GLM-5.3 fast=GLM-5.3-Flash apikey=unset");
    // GLM-5.3's real window, so Claude Code doesn't compact at the 200k it assumes for a model it doesn't know.
    expect(glm.text).toContain("url=https://api.z.ai/api/anthropic zaitoken=unset window=1048576");
    // Resume with no kind (the apps' Earlier lists): a conversation that ran on GLM goes on on GLM.
    const glmConv = "0123abcd-0123-0123-0123-0123456789ac";
    const convDir = join(tmp, "claude", "projects", dir.replace(/[^A-Za-z0-9]/g, "-"));
    mkdirSync(convDir, { recursive: true });
    writeFileSync(join(convDir, `${glmConv}.jsonl`), JSON.stringify({ type: "assistant", message: { role: "assistant", model: "GLM-5.3", content: [] } }) + "\n");
    const again = await startKind(undefined as any, "k-glm-again", "token=from-key-file", { resume: glmConv });
    expect(again.text).toContain(`args:[${withMcp(`--resume ${glmConv}`)}]`);
    expect(again.text).toContain("model=GLM-5.3 fast=GLM-5.3-Flash apikey=unset");
    const codex = await startKind("codex", "k-codex", "custom=");
    expect(codex.text).toContain("fake-codex size=36 120");
    expect(codex.text.match(/args:\[(.*)\]/)?.[1]).toMatch(codexMcp);
    expect(codex.text).not.toContain("token=from-key-file");
    const login = await startKind("codex-login", "k-login", "custom=");
    expect(login.text).toContain("args:[login --device-auth]");
    const sh = await startKind("shell", "k-sh", "fake-shell size=");
    expect(sh.text).not.toContain("fake-claude");

    // The key is in no command line, no zmx list, no API answer and no log.
    const ps = Bun.spawnSync(["ps", "-eo", "args"]).stdout.toString();
    expect(ps).not.toContain(KEY);
    const zmxList = zmx("list").stdout.toString();
    expect(zmxList).toContain(glm.name);
    expect(zmxList).not.toContain(KEY);
    for (const path of ["/sessions", "/kinds", "/keys"]) expect(await (await kApi(path)).text()).not.toContain(KEY);
    expect(readFileSync(blimpdLog, "utf8")).not.toContain(KEY);
    expect(readFileSync(join(kTmp, "session-kinds.json"), "utf8")).not.toContain(KEY);

    // Each session reports the kind it was started with; one made outside blimp is still a shell.
    const outside = await shSession("k-outside");
    const list: any[] = await (await kApi("/sessions")).json();
    const of = (n: string) => list.find((x) => x.name === n);
    expect(of(claude.name)).toMatchObject({ kind: "claude" });
    expect(of(claude.name).label).toBeUndefined();
    expect(of(glm.name)).toMatchObject({ kind: "claude-glm", label: "GLM" });
    expect(of(codex.name)).toMatchObject({ kind: "codex", label: "Codex" });
    expect(of(login.name)).toMatchObject({ kind: "codex-login", label: "Codex sign-in" });
    expect(of(sh.name)).toMatchObject({ kind: "shell" });
    expect(of(outside)).toMatchObject({ kind: "shell" });

    // Ended sessions leave the remembered kinds at the next start.
    zmx("kill", codex.name);
    await until(() => !zmxNames().includes(codex.name), "codex session to end");
    await startKind("shell", "k-sh2", "fake-shell size=");
    expect(Object.keys(JSON.parse(readFileSync(join(kTmp, "session-kinds.json"), "utf8")))).not.toContain(codex.name);
  }, 30000);

  test("custom kinds from kinds.json: listed before Shell and started; a bad file is ignored with a note", async () => {
    const file = join(kTmp, "kinds.json");
    writeFileSync(
      file,
      JSON.stringify({ kinds: [{ id: "review", label: "Codex review", command: ["codex", "--profile", "x y"], env: { CUSTOM_VAR: "hi" } }], glm: { model: "GLM-9", fast: "GLM-9-Air" } }),
    );
    const list = await kinds();
    expect(list.map((k) => k.id)).toEqual(["claude", "claude-glm", "codex", "review", "shell"]);
    expect(list.find((k) => k.id === "review")).toEqual({ id: "review", label: "Codex review", available: true, harness: "custom" });
    writeFileSync(
      file,
      JSON.stringify({ kinds: [...JSON.parse(readFileSync(file, "utf8")).kinds, { id: "gone", label: "Gone", command: ["not-installed-anywhere"] }], glm: { model: "GLM-9", fast: "GLM-9-Air" } }),
    );
    expect((await kinds()).find((k) => k.id === "gone")).toEqual({ id: "gone", label: "Gone", available: false, harness: "custom", note: "not-installed-anywhere isn't installed" });
    expect((await post({ dir, kind: "gone" })).status).toBe(400);
    const r = await startKind("review", "k-review", "custom=hi");
    expect(r.text).toContain("fake-codex size=");
    expect(r.text).toContain("args:[--profile x y]");
    const glm = await startKind("claude-glm", "k-glm9", "token=from-key-file");
    expect(glm.text).toContain("model=GLM-9 fast=GLM-9-Air");
    const sessions: any[] = await (await kApi("/sessions")).json();
    expect(sessions.find((x) => x.name === r.name)).toMatchObject({ kind: "review", label: "Codex review" });

    for (const [bad, why] of [
      ["{ not json", "is ignored"],
      [JSON.stringify({ kinds: [{ id: "codex", label: "Mine", command: ["x"] }] }), "built-in"],
      [JSON.stringify({ kinds: [{ id: "a b", label: "Mine", command: ["x"] }] }), "plain id"],
      [JSON.stringify({ kinds: [{ id: "mine", label: "Mine", command: "x --y" }] }), "list of words"],
      [JSON.stringify({ kinds: [{ id: "mine", label: "Mine", command: ["x"], env: { A: 1 } }] }), "env"],
    ]) {
      writeFileSync(file, bad);
      const list = await kinds();
      expect(list.map((k) => k.id)).toEqual(["claude", "claude-glm", "codex", "kinds.json", "shell"]);
      const note = list.find((k) => k.id === "kinds.json")!;
      expect(note.available).toBe(false);
      expect(note.note).toContain(why);
    }
    expect((await post({ dir, kind: "review" })).status).toBe(400);
    expect((await post({ dir, kind: "kinds.json" })).status).toBe(400);
    rmSync(file);
  }, 30000);

  test("custom Claude kind (claude-glm-morph) keeps its kind id and supports --resume", async () => {
    const morphCmd = join(kTmp, "claude-glm-morph");
    writeFileSync(morphCmd, "#!/bin/sh\necho \"fake-morph args:[$*]\"\nexec cat\n");
    chmodSync(morphCmd, 0o755);
    const file = join(kTmp, "kinds.json");
    writeFileSync(
      file,
      JSON.stringify({
        kinds: [{ id: "claude-glm-morph", label: "GLM + Morph", command: [morphCmd], kind: "claude-glm" }],
      }),
    );
    const conv = "0123abcd-0123-0123-0123-0123456789ad";
    const res = await startKind("claude-glm-morph", "k-gmorph", "fake-morph args:", { resume: conv });
    expect(res.text).toContain(`fake-morph args:[--resume ${conv}]`);
    const sessions: any[] = await (await kApi("/sessions")).json();
    expect(sessions.find((x) => x.name === res.name)).toMatchObject({
      kind: "claude-glm-morph",
      label: "GLM + Morph",
      harness: "glm",
      pill: { harness: "glm", text: "GLM + Morph" },
    });
    rmSync(file);
  }, 15000);

  test("a custom kind can say it runs Claude Code as a built-in kind: it starts by its own command and is gated and shown as that kind", async () => {
    const file = join(kTmp, "kinds.json");
    const mine = { id: "my-glm", label: "My GLM", command: [join(fakeBin, "claude"), "--flag"] };
    const conv = "0123abcd-0123-0123-0123-0123456789ad";
    const refused = async (body: object) => {
      const r = await post({ dir, ...body });
      return [r.status, ((await r.json()) as any).error];
    };
    // A plain custom kind isn't an agent harness to blimpd: no first message and no resume.
    writeFileSync(file, JSON.stringify({ kinds: [mine] }));
    expect(await refused({ kind: "my-glm", prompt: "hi" })).toEqual([400, "only an agent session takes a first message"]);
    expect(await refused({ kind: "my-glm", resume: conv })).toEqual([400, "only Claude Code, Antigravity or Codex can resume a conversation"]);
    // Saying which built-in kind it runs changes what it's allowed and how it's listed, not how it starts.
    writeFileSync(file, JSON.stringify({ kinds: [{ ...mine, kind: "claude-glm" }] }));
    expect((await kinds()).find((k) => k.id === "my-glm")).toEqual({ id: "my-glm", label: "My GLM", available: true, harness: "glm" });
    const r = await startKind("my-glm", "k-mine", "fake-claude size=", { resume: conv, prompt: "hi" });
    expect(r.text).toContain(`args:[--flag --resume ${conv} -- hi]`);
    expect(r.text).not.toContain("mcp-config"); // its command brings what Claude Code needs, as before
    const sessions: any[] = await (await kApi("/sessions")).json();
    // It keeps its own id as its kind; harness and pill say which built-in kind it runs as.
    expect(sessions.find((x) => x.name === r.name)).toMatchObject({ kind: "my-glm", label: "My GLM", harness: "glm", pill: { harness: "glm", text: "My GLM" } });
    expect(JSON.parse(readFileSync(join(kTmp, "session-kinds.json"), "utf8"))[r.name]).toBe("my-glm");
    // A model and an effort are still for built-in Claude Code, Antigravity, or Codex alone: they wouldn't reach this command.
    expect(await refused({ kind: "my-glm", model: "opus" })).toEqual([400, "only Claude Code, Antigravity or Codex takes a model"]);
    // A kind that isn't Claude Code makes the file wrong, as a whole.
    writeFileSync(file, JSON.stringify({ kinds: [{ ...mine, kind: "shell" }] }));
    expect((await kinds()).find((k) => k.id === "kinds.json")?.note).toContain('can run as only "claude", "claude-glm", or "antigravity"');
    rmSync(file);
  }, 30000);
});

// blimp names Claude sessions itself (names.ts), with a stand-in claude first on this blimpd's PATH:
// it records its arguments and what it got on stdin, one pair of files per call, and answers with
// whatever the answer file says.
describe("names", () => {
  const nTmp = mkdtempSync(join(tmpdir(), "blimp-names-"));
  const nSock = join(nTmp, "blimpd.sock");
  const nClaude = join(nTmp, "claude");
  const nBin = join(nTmp, "bin");
  const calls = join(nTmp, "calls");
  const answer = join(nTmp, "answer");
  let nServer: ReturnType<typeof Bun.spawn>;
  let nToken = "";
  const list = async () => (await (await fetch("http://blimpd/sessions", { unix: nSock, headers: { Authorization: `Bearer ${nToken}` } } as any)).json()) as any[];
  const titleOf = async (name: string) => (await list()).find((s) => s.name === name)?.title;
  const stdins = () => readdirSync(calls).filter((f) => f.endsWith(".stdin")).map((f) => readFileSync(join(calls, f), "utf8"));
  const T = new Date().toISOString();
  const tline = (o: object) => JSON.stringify({ timestamp: T, ...o }) + "\n";
  const user = (uuid: string, text: string) => tline({ type: "user", uuid, message: { role: "user", content: text } });
  const said = (uuid: string, text: string) => tline({ type: "assistant", uuid, message: { role: "assistant", content: [{ type: "text", text }] } });

  // A session that looks like Claude to this blimpd: its pid has a status file naming a transcript.
  async function fakeClaude(suffix: string, sessionId: string, lines: string[]) {
    const name = await shSession(suffix, ["sh", "-c", "exec cat"]);
    const pid = parseZmxList(zmx("list").stdout.toString()).find((s) => s.name === name)!.pid;
    writeFileSync(join(nClaude, "projects", "p", `${sessionId}.jsonl`), lines.join(""));
    writeFileSync(join(nClaude, "sessions", `${pid}.json`), JSON.stringify({ sessionId, cwd: tmp, status: "idle" }));
    return name;
  }

  beforeAll(async () => {
    for (const d of [nBin, calls, join(nClaude, "sessions"), join(nClaude, "projects", "p")]) mkdirSync(d, { recursive: true });
    writeFileSync(
      join(nBin, "claude"),
      `#!/bin/sh
n="$(date +%s%N)-$$"
printf '%s\\n' "$@" > "${calls}/$n.argv"
cat > "${calls}/$n.stdin"
cat "${answer}"
`,
    );
    chmodSync(join(nBin, "claude"), 0o755);
    writeFileSync(answer, "Mobile App Fixes\n");
    nServer = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "main.ts"), "serve"], {
      env: { ...env, BLIMPD_SOCKET: nSock, CLAUDE_CONFIG_DIR: nClaude, SHELL: fakeShell, PATH: `${nBin}:${env.PATH}` },
      stdout: "ignore",
      stderr: "inherit",
    });
    await until(() => {
      try {
        return statSync(nSock).isSocket() && (nToken = readFileSync(join(nTmp, "token"), "utf8").trim());
      } catch {
        return false;
      }
    }, "the names blimpd to start");
  });

  afterAll(() => {
    nServer?.kill();
    rmSync(nTmp, { recursive: true, force: true });
  });

  test("a session gets the model's name; the conversation goes on stdin, never in the arguments", async () => {
    const sid = "55555555-5555-5555-5555-555555555555";
    const name = await fakeClaude("n1", sid, [user("u1", "make the mobile app login work again"), said("a1", "Fixed the token refresh.")]);
    expect(await titleOf(name)).toBe("make the mobile app login work again");
    await until(async () => (await titleOf(name)) === "Mobile App Fixes", "the name in the session list", 15000);
    const [argv] = readdirSync(calls).filter((f) => f.endsWith(".argv")).map((f) => readFileSync(join(calls, f), "utf8"));
    expect(argv.split("\n").slice(0, -1)).toEqual(["-p", "--model", "haiku", "--no-session-persistence", "--strict-mcp-config", "--tools", "", "--max-turns", "1", "--settings", '{"disableAllHooks":true}']);
    expect(argv).not.toContain("mobile app");
    expect(stdins()[0]).toContain("make the mobile app login work again");
    expect(stdins()[0]).toContain("Fixed the token refresh.");
    const file = join(nTmp, "names.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))[sid]).toMatchObject({ name: "Mobile App Fixes", prompts: 1 });
  }, 20000);

  test("an answer that isn't a name leaves the old title", async () => {
    writeFileSync(answer, "Here is a name: Fixing The Mobile App Login Flow Today\n");
    const sid = "66666666-6666-6666-6666-666666666666";
    const name = await fakeClaude("n2", sid, [user("u1", "look at the billing page"), tline({ type: "ai-title", aiTitle: "Billing page review" }), said("a1", "ok")]);
    await until(() => stdins().some((t) => t.includes("look at the billing page")), "the call for the second session", 15000);
    await Bun.sleep(500);
    expect(await titleOf(name)).toBe("Billing page review");
    expect(JSON.parse(readFileSync(join(nTmp, "names.json"), "utf8"))[sid]).toBeUndefined();
  }, 20000);

  // The project paragraphs (digests.ts) come with the session list, for the folders with sessions running.
  test("the events socket carries each running folder's paragraph", async () => {
    await fakeClaude("n4", "88888888-8888-8888-8888-888888888888", [user("u1", "write the docs"), said("a1", "Wrote them.")]);
    const dir = (await list()).find((s) => s.sessionId === "88888888-8888-8888-8888-888888888888")!.dir;
    const d = { text: "[The docs](1) are written.", sessions: ["x"], at: 5, key: "k" };
    writeFileSync(join(nTmp, "digests.json"), JSON.stringify({ [dir]: d, "/nowhere": { ...d, text: "gone" } }));
    const ws = new WebSocket(`ws+unix://${nSock}:/events?token=${nToken}`);
    const got: any[] = [];
    ws.onmessage = (e) => got.push(JSON.parse(String(e.data)));
    try {
      const m = await until(() => got.find((x) => x.type === "sessions" && x.digests?.[dir]), "the paragraph on the events socket");
      expect(m.digests).toEqual({ [dir]: { text: "[The docs](1) are written.", sessions: ["x"], at: 5 } });
    } finally {
      ws.close();
    }
  }, 20000);

  // The return card (recaps.ts): written by the model on request, kept until Claude replies again.
  test("GET /sessions/<name>/recap: the model's goal, done, doing, stuck and next (and open for older apps), the same until a new reply lands", async () => {
    writeFileSync(answer, "GOAL | Fix the phone login\nDONE | Token refresh fixed\nSTUCK | Waiting on you: approve the deploy\nNEXT | Release it\n");
    const sid = "99999999-9999-4999-8999-999999999999";
    const lines = [user("u1", "fix the phone login"), said("a1", "Fixed."), user("u2", "add tests"), said("a2", "Added."), user("u3", "ship it"), said("a3", "Shipping.")];
    const name = await fakeClaude("n5", sid, lines);
    const recapCalls = () => stdins().filter((t) => t.includes("coming back to this Claude Code session")).length;
    const get = (n: string, q = "") => fetch(`http://blimpd/sessions/${n}/recap${q}`, { unix: nSock, headers: { Authorization: `Bearer ${nToken}` } } as any);
    const r = await get(name, "?min=3");
    expect(r.status).toBe(200);
    const card = await r.json();
    expect(card).toMatchObject({ goal: "Fix the phone login", done: ["Token refresh fixed"], doing: [], stuck: ["Waiting on you: approve the deploy"], next: ["Release it"], open: ["Waiting on you: approve the deploy", "Release it"] });
    expect(recapCalls()).toBe(1);
    expect(await (await get(name)).json()).toEqual(card);
    expect(recapCalls()).toBe(1);
    expect(statSync(join(nTmp, "recaps.json")).mode & 0o777).toBe(0o600);
    expect(await (await get(name, "?min=4")).json()).toEqual({ error: "Not enough to recap yet" });
    appendFileSync(join(nClaude, "projects", "p", `${sid}.jsonl`), said("a4", "Released v0.2.20."));
    expect((await get(name)).status).toBe(200);
    expect(recapCalls()).toBe(2);
    expect(stdins().find((t) => t.includes("coming back") && t.includes("Released v0.2.20."))).toBeDefined();
    expect((await get(`${tag}-nope`)).status).toBe(404);
  }, 20000);

  test('nothing is called with "names": false, and Claude\'s titles show again', async () => {
    writeFileSync(join(nTmp, "config.json"), JSON.stringify({ names: false }));
    writeFileSync(answer, "Should Not Show\n");
    const before = stdins().length;
    const name = await fakeClaude("n3", "77777777-7777-7777-7777-777777777777", [user("u1", "tidy the readme"), said("a1", "done")]);
    await Bun.sleep(6000); // past the next naming check
    expect(stdins().length).toBe(before);
    const sessions = await list();
    expect(sessions.find((s) => s.name === name)?.title).toBe("tidy the readme");
    expect(sessions.find((s) => s.sessionId === "55555555-5555-5555-5555-555555555555")?.title).toBe("make the mobile app login work again");
    const r = await fetch(`http://blimpd/sessions/${name}/recap`, { unix: nSock, headers: { Authorization: `Bearer ${nToken}` } } as any);
    expect([r.status, await r.json()]).toEqual([404, { error: "Recaps are off" }]);
    expect(stdins().length).toBe(before);
  }, 20000);
});

describe("runs", () => {
  // A stand-in Claude, in a folder inside home (runs start in its folder, which must be in home):
  // it echoes each line it reads, so what was typed into it shows on its screen.
  const LOOP = `while IFS= read -r l; do printf 'got:%s\\n' "$l"; done`;
  const claudeDir = join(tmp, "claude");
  const T = new Date().toISOString();
  const tline = (o: object) => JSON.stringify({ timestamp: T, isSidechain: false, ...o }) + "\n";
  const asked = (text: string) => tline({ type: "user", uuid: "u", message: { role: "user", content: text } });
  const said = (text: string) => tline({ type: "assistant", uuid: "a", message: { role: "assistant", content: [{ type: "text", text }] } });
  const listed = async (name: string) => ((await (await api("/sessions")).json()) as any[]).find((s) => s.name === name);
  const post = (path: string, body?: object) => api(path, { method: "POST", ...(body && { body: JSON.stringify(body) }) });

  async function fakeClaude(suffix: string, sessionId: string, lines: string[]) {
    const dir = join(homeDir, `${tag}-${suffix}`);
    mkdirSync(dir, { recursive: true });
    const name = await shSession(suffix, ["sh", "-c", LOOP]);
    const pid = parseZmxList(zmx("list").stdout.toString()).find((s) => s.name === name)!.pid;
    mkdirSync(join(claudeDir, "sessions"), { recursive: true });
    mkdirSync(join(claudeDir, "projects", "p"), { recursive: true });
    writeFileSync(join(claudeDir, "projects", "p", `${sessionId}.jsonl`), lines.join(""));
    writeFileSync(join(claudeDir, "sessions", `${pid}.json`), JSON.stringify({ sessionId, cwd: dir, status: "idle" }));
    return { name, dir };
  }

  test("the commands in Claude's latest reply are on its session", async () => {
    const { name } = await fakeClaude("run1", "a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1", [asked("how do I test it?"), said("Run:\n```bash\n$ bun test\n```\nor `npm test`.")]);
    expect((await until(() => listed(name), "the session")).runnable).toEqual(["npm test", "bun test"]);
  });

  test("POST /runs runs the command in its own session in Claude's folder; its exit code is listed and its screen stays", async () => {
    const { name: parent, dir } = await fakeClaude("run2", "a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2", []);
    const r = await post("/runs", { session: parent, command: "pwd; echo out-$((40+2)); exit 3" });
    expect(r.status).toBe(201);
    const { name } = await r.json();
    made.push(name);
    const s = await until(async () => {
      const x = await listed(name);
      return x?.run?.exit !== undefined && x;
    }, "the run to end");
    expect(s).toMatchObject({ kind: "run", label: "Run", dir, title: "pwd; echo out-$((40+2)); exit 3" });
    expect(s.run).toEqual({ command: "pwd; echo out-$((40+2)); exit 3", parent, cwd: dir, startedAt: expect.any(Number), endedAt: expect.any(Number), exit: 3 });
    expect(s.run.endedAt).toBeGreaterThanOrEqual(s.run.startedAt);
    for (const f of [`${name}.json`, `${name}.end.json`]) expect(statSync(join(tmp, "runs", f)).mode & 0o777).toBe(0o600);
    expect(statSync(join(tmp, "runs")).mode & 0o777).toBe(0o700);
    // Its screen: the command, what it printed, the exit line, then a login shell that stays on.
    const v = await socket(`/sessions/${name}/attach?cols=120&rows=30`);
    await until(() => v.text.includes("fake-shell size="), "the shell after the run");
    const screen = zmx("history", name).stdout.toString();
    expect(screen).toContain(`$ pwd; echo out-$((40+2)); exit 3\n── output ──\n${dir}\nout-42\n`);
    expect(screen).toContain("── exit 3 ──");
    v.ws.close();
    expect(zmxNames()).toContain(name);
  }, 15000);

  test("Send result to Claude types the exit code and the output into the Claude session; not before the run ends, nor while Claude asks", async () => {
    const sid = "a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3";
    const { name: parent } = await fakeClaude("run3", sid, []);
    const viewer = await socket(`/sessions/${parent}/attach?cols=200&rows=40`);
    const { name } = await (await post("/runs", { session: parent, command: "echo first; echo second" })).json();
    made.push(name);
    await until(async () => (await listed(name))?.run?.exit === 0, "the run to end");
    // Claude asks something: refused, with what to do.
    mkdirSync(join(tmp, "status"), { recursive: true });
    const status = join(tmp, "status", `${parent}.json`);
    writeFileSync(status, JSON.stringify({ state: "waiting", at: Date.now(), sessionId: sid, event: "PermissionRequest",
      prompt: { kind: "permission", tool: "Bash", summary: "Ran `ls`", options: ["Yes", "No"], keys: ["1", "\x1b"], answerable: true } }));
    const busy = await post(`/runs/${name}/send`);
    expect([busy.status, (await busy.json()).error]).toEqual([409, "Claude is asking something. Answer it first."]);
    rmSync(status);
    expect((await post(`/runs/${name}/send`)).status).toBe(204);
    await until(() => viewer.text.includes("got:second"), "the result typed into Claude's session");
    // A paste (the terminal echoes it as it comes), then Enter.
    expect(viewer.text).toContain("\x1b[200~[blimp run] `echo first; echo second` finished with exit 0. Last lines of its output:\r\ngot:```\r\ngot:first\r\ngot:second\r\n");
    viewer.ws.close();
    // One still running can't be sent yet.
    const { name: slow } = await (await post("/runs", { session: parent, command: "sleep 30" })).json();
    made.push(slow);
    await until(async () => (await listed(slow))?.run, "the slow run");
    const early = await post(`/runs/${slow}/send`);
    expect([early.status, (await early.json()).error]).toEqual([400, "the run hasn't ended yet"]);
  }, 20000);

  test("Ctrl-C stops the command, not the run: its exit code is 130 and the session and its shell stay", async () => {
    const { name: parent } = await fakeClaude("run5", "a5a5a5a5-a5a5-4a5a-8a5a-a5a5a5a5a5a5", []);
    const { name } = await (await post("/runs", { session: parent, command: "sleep 30" })).json();
    made.push(name);
    const v = await socket(`/sessions/${name}/attach?cols=120&rows=30`);
    await until(() => v.text.includes("── output ──"), "the run to start");
    await Bun.sleep(200);
    // zmx passes a client's keys to the session only while that client "leads" it, and a client takes the
    // lead only by typing a printable key; a Ctrl-C alone from a client that doesn't lead is dropped. On
    // zmx 0.5 a client that attaches as the one that started the session leaves sometimes doesn't lead
    // (3 in 10 here; zmx 0.8.1, which install.sh installs, 15 in 15). That's zmx, not the run: a key first.
    type(v.ws, "x");
    await Bun.sleep(100);
    type(v.ws, "\x03");
    await until(async () => (await listed(name))?.run?.exit === 130, "exit 130");
    await until(() => v.text.includes("fake-shell size="), "the shell after the run");
    expect(v.text).toContain("── exit 130 ──");
    v.ws.close();
    expect(zmxNames()).toContain(name);
  }, 15000);

  test("POST /runs checks the command and the session (Claude must run there); a run or session that isn't there is 404", async () => {
    const { name: parent } = await fakeClaude("run4", "a4a4a4a4-a4a4-4a4a-8a4a-a4a4a4a4a4a4", []);
    expect((await post("/runs", { command: "ls" })).status).toBe(400);
    for (const command of ["", " ", "x".repeat(4001), 7]) expect((await post("/runs", { session: parent, command })).status).toBe(400);
    expect((await post("/runs", { session: `${tag}-nope`, command: "ls" })).status).toBe(404);
    // A session with no Claude in it can't take the result back.
    const shell = await shSession("run4sh", ["sh", "-c", LOOP]);
    const r = await post("/runs", { session: shell, command: "ls" });
    expect([r.status, (await r.json()).error]).toEqual([400, `Claude isn't running in ${shell}`]);
    expect((await post(`/runs/${tag}-nope/send`)).status).toBe(404);
    // A session blimpd didn't start as a run isn't one.
    expect((await post(`/runs/${parent}/send`)).status).toBe(404);
  });
});

// Secrets given to sessions (secrets.ts), on a blimpd of its own whose socket folder is in its home
// folder, as ~/.blimp is: so the fs routes could reach the secrets folder if they weren't refused.
describe("secrets", () => {
  const sHome = realpathSync(mkdtempSync(join(tmpdir(), "bsec-")));
  const sDir = join(sHome, ".blimp");
  const sSock = join(sDir, "blimpd.sock");
  const sClaude = join(sHome, "claude");
  const secrets = join(sDir, "secrets");
  const VALUE = "sk-live-0123456789abcdef";
  let sServer: ReturnType<typeof Bun.spawn>;
  let sToken = "";
  const sApi = (path: string, init: RequestInit = {}, t = sToken) =>
    fetch(`http://blimpd${path}`, { ...init, unix: sSock, headers: { Authorization: `Bearer ${t}`, ...(init.headers as any) } } as any);
  const put = (name: string, body: unknown, t?: string) => sApi(`/secrets/${name}`, { method: "PUT", body: JSON.stringify(body) }, t);
  const tell = (name: string, body: unknown) => sApi(`/secrets/${name}/tell`, { method: "POST", body: JSON.stringify(body) });
  const q = (p: string) => encodeURIComponent(p);

  // A session that looks like Claude to this blimpd, echoing each line it gets (ESC shown as ~).
  async function fakeClaude(suffix: string, sessionId: string) {
    const name = await shSession(suffix, ["sh", "-c", `while IFS= read -r l; do printf 'got:%s\\n' "$(printf %s "$l" | tr '\\033' '~')"; done`]);
    const pid = parseZmxList(zmx("list").stdout.toString()).find((s) => s.name === name)!.pid;
    mkdirSync(join(sClaude, "sessions"), { recursive: true });
    writeFileSync(join(sClaude, "sessions", `${pid}.json`), JSON.stringify({ sessionId, cwd: sHome, status: "idle" }));
    return name;
  }
  // What the session shows, from an attach socket at 300 columns (fewer wrapped lines).
  async function view(name: string) {
    const v = { text: "", ws: new WebSocket(`ws+unix://${sSock}:/sessions/${name}/attach?cols=300&rows=40&token=${sToken}`) };
    v.ws.binaryType = "arraybuffer";
    v.ws.onmessage = (e) => (v.text += typeof e.data === "string" ? "" : new TextDecoder().decode(e.data));
    await new Promise((res, rej) => ((v.ws.onopen = res), (v.ws.onerror = () => rej(new Error("attach failed")))));
    return v;
  }

  beforeAll(async () => {
    mkdirSync(sDir, { mode: 0o700 });
    writeFileSync(join(sDir, "config.json"), JSON.stringify({ names: false }));
    sServer = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "main.ts"), "serve"], {
      env: { ...env, HOME: sHome, BLIMPD_SOCKET: sSock, CLAUDE_CONFIG_DIR: sClaude, SHELL: fakeShell, PATH: `${fakeBin}:${env.PATH}` },
      stdout: "ignore",
      stderr: "inherit",
    });
    await until(() => {
      try {
        return statSync(sSock).isSocket() && (sToken = readFileSync(join(sDir, "token"), "utf8").trim());
      } catch {
        return false;
      }
    }, "the secrets blimpd to start");
  });

  afterAll(() => {
    sServer?.kill();
    rmSync(sHome, { recursive: true, force: true });
  });

  test("PUT /secrets/<NAME>: 600 in a 700 folder, no temp file left, never returned; 400 for a bad name or value; GET lists names and times; DELETE takes it out", async () => {
    for (const bad of ["", "x".repeat(16385), "a\0b", 42, undefined]) expect((await put("API_KEY", { value: bad })).status).toBe(400);
    for (const bad of ["1KEY", "MY-KEY", "a%20b", "%2E%2E%2Ftoken"]) expect((await put(bad, { value: VALUE })).status).toBe(400);
    expect((await sApi("/secrets/API_KEY", { method: "PUT", body: "not json" })).status).toBe(400);
    expect(existsSync(secrets)).toBe(false);

    const ok = await put("API_KEY", { value: VALUE });
    expect(ok.status).toBe(204);
    expect(await ok.text()).toBe("");
    expect(readFileSync(join(secrets, "API_KEY"), "utf8")).toBe(VALUE);
    expect(statSync(join(secrets, "API_KEY")).mode & 0o777).toBe(0o600);
    expect(statSync(secrets).mode & 0o777).toBe(0o700);
    expect(readdirSync(secrets)).toEqual(["API_KEY"]); // no temp file left
    const list = await (await sApi("/secrets")).text();
    expect(list).not.toContain(VALUE);
    expect(JSON.parse(list)).toEqual([{ name: "API_KEY", mtime: Math.floor(statSync(join(secrets, "API_KEY")).mtimeMs) }]);

    expect((await sApi("/secrets/API_KEY", { method: "DELETE" })).status).toBe(204);
    expect(existsSync(join(secrets, "API_KEY"))).toBe(false);
    expect(await (await sApi("/secrets")).json()).toEqual([]);
  });

  test("the fs api never deletes or moves blimpd's own socket, so new connections still get in", async () => {
    const del = await sApi(`/fs/file?path=${q(sSock)}`, { method: "DELETE" });
    expect(del.status).toBe(403);
    const mv = await sApi("/fs/rename", { method: "POST", body: JSON.stringify({ from: sSock, to: join(sDir, "moved.sock") }) });
    expect(mv.status).toBe(403);
    expect(statSync(sSock).isSocket()).toBe(true);
    expect(existsSync(join(sDir, "moved.sock"))).toBe(false);
    expect((await sApi("/health")).status).toBe(200); // a new connection
  });

  test("the fs api never serves, archives or replaces a secret, for the Mac or the phone", async () => {
    const phone = "feed".repeat(16);
    writeFileSync(join(sDir, "phone-token"), phone, { mode: 0o600 });
    try {
      expect((await put("DB_PASSWORD", { value: VALUE }, phone)).status).toBe(204); // the phone can give one too
      const file = join(secrets, "DB_PASSWORD");
      for (const t of [sToken, phone]) {
        const r = await sApi(`/fs/file?path=${q(file)}`, {}, t);
        expect(r.status).toBe(403);
        expect(await r.text()).not.toContain(VALUE);
        for (const p of [file, secrets, sDir, sHome]) expect((await sApi(`/fs/download?path=${q(p)}`, {}, t)).status).toBe(403);
        for (const mode of ["replace", "new"]) {
          const target = mode === "new" ? join(secrets, "PLANTED") : file;
          expect((await sApi(`/fs/upload?path=${q(target)}&mode=${mode}`, { method: "PUT", body: "mine" }, t)).status).toBe(403);
        }
        expect((await sApi(`/fs/file?path=${q(file)}`, { method: "PUT", body: "mine" }, t)).status).toBe(403);
        for (const route of ["/fs/mkdir", "/fs/create"])
          expect((await sApi(route, { method: "POST", body: JSON.stringify({ path: join(secrets, "PLANTED") }) }, t)).status).toBe(403);
        // Nor renames, moves or deletes one, the secrets folder or the folders that hold it.
        expect((await sApi("/fs/rename", { method: "POST", body: JSON.stringify({ from: file, to: join(sHome, "out") }) }, t)).status).toBe(403);
        expect((await sApi("/fs/rename", { method: "POST", body: JSON.stringify({ from: secrets, to: join(sHome, "out") }) }, t)).status).toBe(403);
        writeFileSync(join(sHome, "plant"), "mine");
        expect((await sApi("/fs/rename", { method: "POST", body: JSON.stringify({ from: join(sHome, "plant"), to: join(secrets, "PLANTED") }) }, t)).status).toBe(403);
        for (const p of [file, secrets, sDir, sHome, join(sDir, "token")]) expect((await sApi(`/fs/file?path=${q(p)}`, { method: "DELETE" }, t)).status).toBe(403);
        // Nor lists its names.
        expect((await sApi(`/fs/list?path=${q(secrets)}`, {}, t)).status).toBe(403);
        expect((await sApi(`/fs/files?root=${q(secrets)}`, {}, t)).status).toBe(403);
      }
      expect(readFileSync(file, "utf8")).toBe(VALUE);
      expect(existsSync(join(secrets, "PLANTED"))).toBe(false);
    } finally {
      rmSync(join(sDir, "phone-token"));
    }
  });

  test("POST /secrets/<NAME>/tell types where the secret is into Claude, never the value; 404, 400 and 409 when it can't", async () => {
    expect((await put("GITHUB_TOKEN", { value: VALUE })).status).toBe(204);
    const sid = "e1e1e1e1-e1e1-4e1e-8e1e-e1e1e1e1e1e1";
    const name = await fakeClaude("secret1", sid);
    const shell = await shSession("secret2");
    const v = await view(name);
    try {
      expect((await tell("NOPE", { session: name })).status).toBe(404);
      expect((await tell("GITHUB_TOKEN", { session: `${tag}-nope` })).status).toBe(404);
      expect((await tell("GITHUB_TOKEN", {})).status).toBe(400);
      const notClaude = await tell("GITHUB_TOKEN", { session: shell });
      expect([notClaude.status, (await notClaude.json()).error]).toEqual([400, `Claude isn't running in ${shell}`]);

      // While Claude asks something, nothing is typed.
      mkdirSync(join(sDir, "status"), { recursive: true });
      const status = join(sDir, "status", `${name}.json`);
      writeFileSync(status, JSON.stringify({ state: "waiting", at: Date.now(), sessionId: sid, event: "PermissionRequest",
        prompt: { kind: "permission", tool: "Bash", summary: "Ran `ls`", options: ["Yes", "No"], keys: ["1", "\x1b"], answerable: true } }));
      const busy = await tell("GITHUB_TOKEN", { session: name });
      expect([busy.status, (await busy.json()).error]).toEqual([409, "Claude is asking something. Answer it first."]);
      rmSync(status);

      const ok = await tell("GITHUB_TOKEN", { session: name });
      expect(ok.status).toBe(204);
      const flat = () => v.text.replace(/\r\n/g, "");
      await until(() => flat().includes("Never print it, echo it, or put it in a file, a commit or a message."), "the note reached the session");
      expect(flat()).toContain("got:~[200~The secret GITHUB_TOKEN is saved in ~/.blimp/secrets/GITHUB_TOKEN (only you can read it).");
      expect(flat()).toContain('export GITHUB_TOKEN="$(cat ~/.blimp/secrets/GITHUB_TOKEN)" && your-command');
      expect(v.text).not.toContain(VALUE);
    } finally {
      v.ws.close();
    }
  }, 20000);
});

