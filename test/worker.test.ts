// Workers (src/worker.ts): the profile blimpd writes for them, and the flags that start one.

import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workerArgs, workerSettings, workerSettingsPath, writeWorkerSettings } from "../src/worker";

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
