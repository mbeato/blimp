// Workers (src/worker.ts): the profile blimpd writes for them, and the flags that start one.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isWorker, readWorkers, rememberWorker, trusted, workerArgs, workerSettings, workerSettingsPath, writeWorkerSettings } from "../src/worker";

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

describe("trusted", () => {
  test("the folder or a folder above it accepted Claude's trust question", () => {
    const dir = fresh();
    const file = join(dir, ".claude.json");
    const write = (projects: object) => writeFileSync(file, JSON.stringify({ numStartups: 3, projects }));
    write({ "/h/u/repo": { hasTrustDialogAccepted: true } });
    expect(trusted("/h/u/repo", file)).toBe(true);
    expect(trusted("/h/u/repo/sub", file)).toBe(true);
    expect(trusted("/h/u", file)).toBe(false); // a folder below it doesn't count
    expect(trusted("/h/u/repo2", file)).toBe(false); // nor one that only starts the same
    write({ "/h/u": { hasTrustDialogAccepted: true } });
    expect(trusted("/h/u/repo", file)).toBe(true);
    write({ "/h/u/repo": { hasTrustDialogAccepted: false } });
    expect(trusted("/h/u/repo", file)).toBe(false);
    write({ "/h/u/repo": { hasTrustDialogAccepted: false }, "/": { hasTrustDialogAccepted: true } });
    expect(trusted("/h/u/repo", file)).toBe(true);
    write({ "/h/u/repo": { allowedTools: [] } });
    expect(trusted("/h/u/repo", file)).toBe(false);
    writeFileSync(file, JSON.stringify({ numStartups: 3 }));
    expect(trusted("/h/u/repo", file)).toBe(false);
    // blimpd can't tell, so it doesn't refuse: Claude Code says so itself.
    writeFileSync(file, "{ not json");
    expect(trusted("/h/u/repo", file)).toBe(true);
    expect(trusted("/h/u/repo", join(dir, "missing.json"))).toBe(true);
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
    const all = { w: { at: created * 1000 - 500 }, late: { at: created * 1000 + 800 }, old: { at: created * 1000 - 60_000 } };
    expect(isWorker(all, "w", created)).toBe(true);
    expect(isWorker(all, "late", created)).toBe(true);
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
