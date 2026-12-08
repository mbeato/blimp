// Workers (src/worker.ts): the profile blimpd writes for them, and the flags that start one.

import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { awaitWorktree, isWorker, readWorkers, rememberWorker, workerArgs, workerSettings, workerSettingsPath, writeWorkerSettings } from "../src/worker";

const fresh = () => realpathSync(mkdtempSync(join(tmpdir(), "blimp-worker-")));

describe("workerSettings", () => {
  const deny = workerSettings("/opt/blimpd").permissions.deny;

  test("no push, tag, merge or release", () => {
    for (const r of ["Bash(git push:*)", "Bash(git tag:*)", "Bash(gh pr merge:*)", "Bash(gh release:*)"]) expect(deny).toContain(r);
  });

  test("no blimpd command, under the bare name and blimpd's own path", () => {
    expect(deny).toContain("Bash(blimpd:*)");
    expect(deny).toContain("Bash(/opt/blimpd:*)");
    expect(workerSettings("blimpd").permissions.deny.filter((r) => r === "Bash(blimpd:*)")).toHaveLength(1);
  });

  test("no keys or saved logins: the assistant's secret files, blimp's folder, gh's and gpg's", () => {
    for (const r of ["Read(~/.ssh/**)", "Read(~/.claude/.credentials.json)", "Read(~/.blimp/token)", "Read(~/.signin/**)"]) expect(deny).toContain(r);
    for (const r of ["Read(~/.blimp/**)", "Read(~/.config/gh/**)", "Read(~/.gnupg/**)"]) expect(deny).toContain(r);
  });

  test("no changes to blimp's folder", () => {
    expect(deny).toContain("Edit(~/.blimp/**)");
    expect(deny).toContain("Write(~/.blimp/**)");
  });

  test("each rule on a file in the home folder also names it from the filesystem root, by the home's path and its real path", () => {
    const dir = fresh();
    const real = join(dir, "Users", "u");
    mkdirSync(real, { recursive: true });
    symlinkSync(real, join(dir, "home"));
    const home = join(dir, "home");
    const d = workerSettings("/opt/blimpd", home).permissions.deny;
    for (const r of ["Read(~/.ssh/**)", "Read(~/.blimp/**)", "Edit(~/.blimp/**)", "Write(~/.blimp/**)", "Read(~/.claude/.credentials.json)"]) {
      const [, tool, rest] = r.match(/^(\w+)\(~\/(.*)\)$/)!;
      expect(d).toContain(r);
      expect(d).toContain(`${tool}(/${home}/${rest})`);
      expect(d).toContain(`${tool}(/${real}/${rest})`);
    }
    expect(d).toContain(`Read(/${home}/.gnupg/**)`);
    // A home that is its own real path: one absolute form, not two.
    const plain = workerSettings("/opt/blimpd", real).permissions.deny;
    expect(plain.filter((r) => r === `Write(/${real}/.blimp/**)`)).toHaveLength(1);
    expect(plain.filter((r) => r.startsWith("Bash("))).toEqual(d.filter((r) => r.startsWith("Bash(")));
    rmSync(dir, { recursive: true, force: true });
  });

  test("only a deny list: it adds to the user's settings, and asks nothing", () => {
    expect(Object.keys(workerSettings("/opt/blimpd"))).toEqual(["permissions"]);
    expect(Object.keys(workerSettings("/opt/blimpd").permissions)).toEqual(["deny"]);
  });
});

describe("writeWorkerSettings", () => {
  test("only you can read it, and a changed or deleted file is put back", () => {
    const dir = fresh();
    const file = join(dir, "worker-settings.json");
    writeWorkerSettings(file, "/opt/blimpd");
    const want = readFileSync(file, "utf8");
    expect(JSON.parse(want)).toEqual(workerSettings("/opt/blimpd"));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    writeFileSync(file, '{"permissions":{"deny":[]}}', { mode: 0o644 });
    writeWorkerSettings(file, "/opt/blimpd");
    expect(readFileSync(file, "utf8")).toBe(want);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    rmSync(file);
    writeWorkerSettings(file, "/opt/blimpd");
    expect(readFileSync(file, "utf8")).toBe(want);
    rmSync(dir, { recursive: true, force: true });
  });

  test("lives in blimp's folder", () => {
    expect(workerSettingsPath()).toMatch(/\/worker-settings\.json$/);
  });
});

describe("awaitWorktree", () => {
  const second = "If no session was ever opened in that folder, open one there and accept its trust question, then start again.";
  const refusal = async (p: Promise<unknown>) => {
    try {
      await p;
    } catch (e: any) {
      return [e.status, e.message];
    }
    return "started";
  };

  test("Claude ended at once and made no worktree: 409, with Claude's own error line when its screen showed one", async () => {
    const dir = fresh();
    const folder = join(dir, ".claude", "worktrees", "t1");
    const gone = async () => false;
    expect(await refusal(awaitWorktree(folder, "s", 2000, gone, async () => "args\n"))).toEqual([409, `Claude ended at once and made no worktree. ${second}`]);
    const said = "  Error creating worktree: Workspace trust not yet accepted for /h/u/repo  \n> ";
    expect(await refusal(awaitWorktree(folder, "s", 2000, gone, async () => said))).toEqual([409, `Error creating worktree: Workspace trust not yet accepted for /h/u/repo ${second}`]);
    // A screen that can't be read is no reason.
    expect(await refusal(awaitWorktree(folder, "s", 2000, gone, async () => Promise.reject(new Error("zmx"))))).toEqual([409, `Claude ended at once and made no worktree. ${second}`]);
    // The line caught while it ran, then the session gone.
    let reads = 0;
    const once = async () => (reads++ ? "" : said);
    expect(await refusal(awaitWorktree(folder, "s", 2000, async () => reads < 2, once))).toEqual([409, `Error creating worktree: Workspace trust not yet accepted for /h/u/repo ${second}`]);
    rmSync(dir, { recursive: true, force: true });
  });

  test("started once the worktree is there, and after the wait when there's neither (a big checkout takes time)", async () => {
    const dir = fresh();
    const folder = join(dir, ".claude", "worktrees", "t1");
    const alive = async () => true;
    setTimeout(() => mkdirSync(folder, { recursive: true }), 200);
    let at = Date.now();
    expect(await refusal(awaitWorktree(folder, "s", 3000, alive, async () => ""))).toBe("started");
    expect(Date.now() - at).toBeLessThan(1000);
    at = Date.now();
    expect(await refusal(awaitWorktree(join(dir, "none"), "s", 300, alive, async () => ""))).toBe("started");
    expect(Date.now() - at).toBeGreaterThanOrEqual(290);
    // Made just before Claude ended: started.
    expect(await refusal(awaitWorktree(folder, "s", 300, async () => false, async () => ""))).toBe("started");
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("the workers memo", () => {
  test("remembers a worker by its zmx name; drops ended sessions, but nothing when zmx listed none", () => {
    const dir = fresh();
    const file = join(dir, "workers.json");
    expect(readWorkers(file)).toEqual({});
    rememberWorker("a", [], 1000, file);
    rememberWorker("b", ["a"], 2000, file);
    expect(readWorkers(file)).toEqual({ a: { at: 1000 }, b: { at: 2000 } });
    rememberWorker("c", ["b"], 3000, file);
    expect(readWorkers(file)).toEqual({ b: { at: 2000 }, c: { at: 3000 } });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    writeFileSync(file, JSON.stringify({ x: { at: "soon" }, y: 5, z: { at: 4000 } }));
    expect(readWorkers(file)).toEqual({ z: { at: 4000 } });
    writeFileSync(file, "nope");
    expect(readWorkers(file)).toEqual({});
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("isWorker", () => {
  test("a session is a worker when the memo was written as it started, not when an earlier session had its name", () => {
    const created = 1_800_000_000; // zmx's start, in seconds
    // A slow start (a login shell, zmx) may take a while after the entry is written: up to 30 s still counts.
    const all = { w: { at: created * 1000 - 500 }, late: { at: created * 1000 + 800 }, slow: { at: created * 1000 - 25_000 }, old: { at: created * 1000 - 31_000 } };
    expect(isWorker(all, "w", created)).toBe(true);
    expect(isWorker(all, "late", created)).toBe(true);
    expect(isWorker(all, "slow", created)).toBe(true);
    expect(isWorker(all, "old", created)).toBe(false);
    expect(isWorker(all, "none", created)).toBe(false);
  });
});

describe("workerArgs", () => {
  test("the worktree first, then the profile", () => {
    const p = workerSettingsPath();
    expect(workerArgs({})).toEqual([]);
    expect(workerArgs({ worktree: "t1" })).toEqual(["--worktree", "t1"]);
    expect(workerArgs({ worker: true })).toEqual(["--permission-mode", "auto", "--settings", p]);
    expect(workerArgs({ worker: true, worktree: "t1" })).toEqual(["--worktree", "t1", "--permission-mode", "auto", "--settings", p]);
    expect(workerArgs({ worker: false })).toEqual([]);
  });
});
