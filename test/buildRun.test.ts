import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { SpecRuns, type SpecInput } from "../src/specRuns";
import { buildTarget } from "../src/buildRun";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function git(cwd: string, ...args: string[]) {
  const p = Bun.spawnSync(["git", "-c", "user.name=Test", "-c", "user.email=a@example.invalid",
    "-c", "core.hooksPath=/dev/null", ...args], { cwd, env: { PATH: process.env.PATH, HOME: cwd, GIT_CONFIG_NOSYSTEM: "1" } });
  if (p.exitCode) throw Error(p.stderr.toString());
  return p.stdout.toString().trim();
}
const impl = { decision: "draft", edits: [{ path: "src/add.ts", before: "a - b", after: "a + b" }] };
const accept = { decision: "accept", text: "Addition is correct." };
const revise = { decision: "revise", text: "Test negative inputs." };
const fix = { decision: "revised", edits: [{ path: "src/add.test.ts", before: "", after: "import { add } from './add';\nif (add(2, -3) !== -1) throw Error();\n" }], unresolved: "Check on other platforms." };

function fixture(outputs: unknown[]) {
  const home = mkdtempSync("/tmp/blimp-build-");
  dirs.push(home);
  const repo = home + "/repo", dir = home + "/state";
  mkdirSync(repo + "/src", { recursive: true });
  mkdirSync(dir);
  writeFileSync(repo + "/src/add.ts", "export const add = (a, b) => a - b;\n");
  writeFileSync(repo + "/src/hidden.ts", "NOT FOR THE WORKER");
  writeFileSync(repo + "/.env", "PRIVATE");
  symlinkSync(".env", repo + "/link.ts");
  git(repo, "init", "-q");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "base");
  const parent = crypto.randomUUID();
  const request = { id: crypto.randomUUID(), pair: "build-choice", brief: "Fix addition",
    build: { ...buildTarget(repo), paths: ["src/add.ts", "+src/add.test.ts"] } };
  const inputs: SpecInput[] = [];
  const runs = new SpecRuns(dir, async build => {
    expect(build).toBe(true);
    return [{ id: request.pair, writer: "Astra", reviewer: "Opus", ask: async (review, input) => {
      expect(review).toBe(inputs.length === 1);
      inputs.push(input);
      return outputs.shift();
    }}];
  }, 0);
  const start = () => runs.start(parent, request, repo);
  const saved = () => runs.list(parent)[0];
  return { repo, dir, parent, request, runs, inputs, start, saved };
}

test("build, review an exact patch and fix once in a private Git worktree", async () => {
  const f = fixture([impl, revise, fix]);
  writeFileSync(f.repo + "/src/add.ts", "work in progress");
  await f.start();
  const run = f.saved();
  expect(run.state).toBe("revised");
  expect(f.inputs.length).toBe(3);
  expect(JSON.stringify(f.inputs)).not.toMatch(/NOT FOR THE WORKER|work in progress|PRIVATE/);
  expect(f.inputs[0].files).toEqual([
    { path: "src/add.ts", text: "export const add = (a, b) => a - b;\n" },
    { path: "src/add.test.ts", text: "" },
  ]);
  expect(f.inputs[1]).toEqual({ brief: f.request.brief, draft: run.results[0].text, build: true });
  expect(f.inputs[2].findings).toBe(revise.text);
  expect(f.inputs[2].files?.[0].text).toContain("a + b");
  expect(run.results[2].text).toContain("src/add.test.ts");
  expect(run.results[2].unresolved).toBe(fix.unresolved);
  const first = run.results[0].worktree!;
  const tree = run.results[2].worktree!;
  expect(first).toBeTruthy();
  expect(first).not.toBe(tree);
  expect(git(first, "diff")).toBe(run.results[0].text.trim());
  expect(existsSync(first + "/src/add.test.ts")).toBe(false);
  expect(git(tree, "rev-parse", "--is-inside-work-tree")).toBe("true");
  expect(git(tree, "remote")).toBe("");
  expect(git(tree, "diff")).toBe(run.results[2].text.trim());
  expect(existsSync(tree + "/src/hidden.ts")).toBe(false);
  expect(readFileSync(f.repo + "/src/add.ts", "utf8")).toBe("work in progress");
  expect(existsSync(f.repo + "/src/add.test.ts")).toBe(false);
  const changed = Bun.spawnSync([process.execPath, "src/add.test.ts"], { cwd: tree, env: { HOME: tree } });
  expect(changed.exitCode).toBe(0);
  const patch = f.dir + "/fix.patch";
  writeFileSync(patch, run.results[2].text);
  git(f.repo, "apply", "--cached", "--check", patch);
  expect(git(f.repo, "status", "--porcelain")).toBe("M src/add.ts");
  await f.start();
  expect(f.inputs.length).toBe(3);
});

test("an accepted implementation ends at two calls and remains inspectable", async () => {
  const f = fixture([impl, accept]);
  await f.start();
  const run = f.saved();
  expect(run.state).toBe("accepted");
  expect(f.inputs).toHaveLength(2);
  expect(run.results[0].text).toContain("+export const add = (a, b) => a + b;");
  expect(new SpecRuns(f.dir, async () => []).list(f.parent)).toEqual([run]);
});

test("a moved HEAD, another project, links and invalid file selections are rejected before any call", () => {
  const f = fixture([impl]);
  const scope = f.request.build;
  for (const path of ["../file", "/etc/hosts", ".git/config", ".env", "link.ts", "src/missing.ts", "+src/add.ts", "src//a.ts", "+docs/.env", "+link.ts/nested.ts"]) {
    scope.paths = [path];
    expect(() => f.start()).toThrow();
  }
  scope.paths = ["src/add.ts"];
  expect(() => f.runs.start(f.parent, f.request)).toThrow();
  expect(() => f.runs.start(f.parent, f.request, f.dir)).toThrow();
  git(f.repo, "commit", "--allow-empty", "-qm", "new head");
  expect(() => f.start()).toThrow();
  expect(f.inputs).toHaveLength(0);
  expect(readdirSync(f.dir)).toEqual([]);
});

test("a new file cannot replace a committed ancestor, even if it is missing locally", () => {
  const f = fixture([]);
  git(f.repo, "update-index", "--add", "--cacheinfo", "160000", f.request.build.base, "modules/sub");
  git(f.repo, "commit", "-qm", "gitlink");
  f.request.build.base = buildTarget(f.repo).base;
  rmSync(f.repo + "/src/add.ts");
  rmSync(f.repo + "/link.ts");
  for (const path of ["+src/add.ts/new.ts", "+link.ts/a/b.ts", "+modules/sub/new.ts"]) {
    f.request.build.paths = [path];
    expect(() => f.start()).toThrow(/Choose up to 12/);
  }
  expect(f.inputs).toHaveLength(0);
  expect(readdirSync(f.dir)).toEqual([]);
});

test("a new file under an untracked directory still produces an applicable patch", async () => {
  const path = "src/new/nested/add.ts";
  const f = fixture([{ decision: "draft", edits: [{ path, before: "", after: "export const add = (a, b) => a + b;\n" }] }, accept]);
  mkdirSync(f.repo + "/src/new");
  f.request.build.paths = ["+" + path];
  await f.start();
  const run = f.saved();
  expect(run.state).toBe("accepted");
  writeFileSync(f.dir + "/new.patch", run.results[0].text);
  git(f.repo, "apply", "--cached", "--check", f.dir + "/new.patch");
});

test("unsupported repositories and binary or conflicting paths fail before starting a worker", () => {
  const f = fixture([impl]);
  expect(() => buildTarget(f.dir)).toThrow(/repository root/);
  expect(() => buildTarget(f.repo + "/src")).toThrow(/repository root/);
  writeFileSync(f.repo + "/binary", Buffer.from([0xff, 0xab]));
  git(f.repo, "add", "binary");
  git(f.repo, "commit", "-qm", "binary");
  f.request.build.base = buildTarget(f.repo).base;
  for (const paths of [["binary"], ["+lib", "+lib/index.ts"], ["+lib/index.ts", "+lib"]]) {
    f.request.build.paths = paths;
    expect(() => f.start()).toThrow(/Choose up to 12/);
  }
  expect(f.inputs).toHaveLength(0);
  expect(readdirSync(f.dir)).toEqual([]);
});

test("edits are data, with exact, unique matches and no writes outside the approved file list", async () => {
  for (const edit of [
    { path: "../src/add.ts", before: "", after: "WRONG" },
    { path: "src/hidden.ts", before: "", after: "WRONG" },
    { path: "src/add.ts", before: "bogus", after: "WRONG" },
    { path: "src/add.ts", before: " ", after: "WRONG" },
    { path: "src/add.ts", before: "a - b", after: "a - b" },
  ]) {
    const f = fixture([{ decision: "draft", edits: [edit] }, accept]);
    await f.start();
    expect(f.inputs).toHaveLength(1);
    expect(f.saved().state).toBe("paused");
    expect(f.saved().results).toEqual([]);
    expect(git(f.repo, "status", "--porcelain")).toBe("");
  }
});

test("stopping discards a late change before it can be materialized", async () => {
  const wait = Promise.withResolvers<unknown>();
  const f = fixture([wait.promise]);
  const active = f.start();
  while (!f.inputs.length) await Bun.sleep(1);
  f.runs.stop(f.parent, f.request.id);
  wait.resolve(impl);
  await active;
  expect(f.saved().state).toBe("stopped");
  expect(f.saved().results).toEqual([]);
  expect(readdirSync(f.dir)).toHaveLength(1);
});
