import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Session } from "../src/sessions";
import {
  ACTIVE_WINDOW_MS,
  buildSessionInputs,
  computeWhiteboard,
  currentWhiteboard,
  extractEditedPaths,
  formatOverlapWarning,
  formatSiblingsCli,
  formatWhiteboardContext,
  gitDirtyFiles,
  gitMergeTreeConflicts,
  isIgnoredPath,
  MAX_PROMPT_CHARS,
  normalizeRepoPath,
  parseGitDirtyFiles,
  parseMergeTreeConflicts,
  readHookTouchedFiles,
  readWhiteboard,
  saveWhiteboard,
  type SessionInput,
  setCachedWhiteboardForTest,
  setSiblingsOn,
  siblingsOn,
  WHITEBOARD_STALE_MS,
  whiteboardHashOf,
  withSiblings,
} from "../src/siblings";

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "blimp-siblings-")));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const NOW = 1_800_000_000_000;

const makeInput = (name: string, extra: Partial<SessionInput> = {}): SessionInput => ({
  name,
  kind: "claude",
  harness: "claude",
  title: `${name} task`,
  state: "working",
  updatedAt: NOW - 60_000,
  repoKey: "/u/repo",
  workRoot: "/u/repo",
  branch: "main",
  files: [],
  ...extra,
});

function git(cwd: string, args: string[]): string {
  const r = Bun.spawnSync(["git", "-c", "core.fsmonitor=false", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

describe("extractEditedPaths", () => {
  test("extracts paths from Claude Edit/Write/MultiEdit/NotebookEdit, Antigravity edit_file/write_file, and Codex apply_patch", () => {
    expect(extractEditedPaths("Edit", { file_path: "/u/repo/src/a.ts" })).toEqual(["/u/repo/src/a.ts"]);
    expect(extractEditedPaths("Write", { file_path: "src/b.ts" }, "/u/repo")).toEqual(["/u/repo/src/b.ts"]);
    expect(extractEditedPaths("MultiEdit", { file_path: "/u/repo/src/c.ts" })).toEqual(["/u/repo/src/c.ts"]);
    expect(extractEditedPaths("NotebookEdit", { notebook_path: "/u/repo/nb.ipynb" })).toEqual(["/u/repo/nb.ipynb"]);
    expect(extractEditedPaths("edit_file", { Path: "/u/repo/src/d.ts" })).toEqual(["/u/repo/src/d.ts"]);
    expect(extractEditedPaths("write_file", { path: "src/e.ts" }, "/u/repo")).toEqual(["/u/repo/src/e.ts"]);

    const patch = [
      "*** Begin Patch",
      "*** Update File: backend/gtm/qualify.py",
      "@@",
      "-a",
      "+b",
      "*** Add File: backend/gtm/new_file.py",
      "+hello",
      "*** Delete File: backend/old.py",
      "*** Move to: backend/moved.py",
      "*** End Patch",
    ].join("\n");
    expect(extractEditedPaths("apply_patch", { input: patch }, "/u/repo").sort()).toEqual([
      "/u/repo/backend/gtm/new_file.py",
      "/u/repo/backend/gtm/qualify.py",
      "/u/repo/backend/moved.py",
      "/u/repo/backend/old.py",
    ]);
    expect(extractEditedPaths("apply_patch", patch, "/u/repo")).toHaveLength(4);
    expect(extractEditedPaths("Edit", JSON.stringify({ file_path: "/u/repo/src/json-str.ts" }))).toEqual([
      "/u/repo/src/json-str.ts",
    ]);
    expect(extractEditedPaths("Bash", { command: "ls" })).toEqual([]);
  });
});

describe("path normalization & filtering", () => {
  test("ignores lockfiles, notes/, .git/, node_modules/, and paths outside the repo", () => {
    const repo = join(tmp, "norm-repo");
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(join(repo, "notes", "2026-12-12"), { recursive: true });
    writeFileSync(join(repo, "src", "app.ts"), "export {};");
    writeFileSync(join(repo, "package-lock.json"), "{}");
    writeFileSync(join(repo, "bun.lock"), "");
    writeFileSync(join(repo, "notes", "2026-12-12", "HANDOFF.md"), "hi");

    expect(normalizeRepoPath(join(repo, "src", "app.ts"), repo)).toBe("src/app.ts");
    expect(normalizeRepoPath(join(repo, "src", "new-file.ts"), repo)).toBe("src/new-file.ts");
    // Deleted / non-existent file referenced through a symlinked repo root still normalizes cleanly
    const repoLink = join(tmp, "norm-repo-link");
    symlinkSync(repo, repoLink);
    expect(normalizeRepoPath(join(repoLink, "src", "deleted-file.ts"), repo)).toBe("src/deleted-file.ts");
    expect(normalizeRepoPath(join(repo, "package-lock.json"), repo)).toBeUndefined();
    expect(normalizeRepoPath(join(repo, "bun.lock"), repo)).toBeUndefined();
    expect(normalizeRepoPath(join(repo, "notes", "2026-12-12", "HANDOFF.md"), repo)).toBeUndefined();
    expect(normalizeRepoPath(join(tmp, "other-repo", "a.ts"), repo)).toBeUndefined();
    expect(isIgnoredPath("uv.lock")).toBe(true);
    expect(isIgnoredPath("node_modules/pkg/index.js")).toBe(true);
    expect(isIgnoredPath(".git/HEAD")).toBe(true);
    expect(isIgnoredPath(".superpowers")).toBe(true);
    expect(isIgnoredPath(".superpowers/task.md")).toBe(true);
    expect(isIgnoredPath(".worktrees/channels-threads-slice-1/.superpowers/sdd/progress.md")).toBe(true);
    expect(isIgnoredPath(".planning/ROADMAP.md")).toBe(true);
    expect(isIgnoredPath(".worktrees/slice-1/.planning/PHASE.md")).toBe(true);
    expect(isIgnoredPath(".worktrees/channels-threads-slice-1/src/server.ts")).toBe(false);
    expect(isIgnoredPath(".claude/worktrees/feat/src/hooks.ts")).toBe(false);
    expect(isIgnoredPath("src/index.ts")).toBe(false);
  });

  test("parseGitDirtyFiles handles porcelain renames, quotes, untracked files, and filters ignored paths", () => {
    const status = [
      " M src/server.ts",
      "?? src/siblings.ts",
      "R  src/old.ts -> src/new.ts",
      ' M "src/with space.ts"',
      " M package-lock.json",
      "?? notes/2026-12-12/HANDOFF.md",
    ].join("\n");
    const diff = "src/server.ts\nsrc/hooks.ts\nbun.lock\n";
    expect(parseGitDirtyFiles(status, diff).sort()).toEqual([
      "src/hooks.ts",
      "src/new.ts",
      "src/server.ts",
      "src/siblings.ts",
      "src/with space.ts",
    ]);
  });

  test("parseMergeTreeConflicts extracts conflicting file paths including modify/delete stage entries", () => {
    const out = [
      "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
      "100644 aaa 1\tsrc/shared.ts",
      "100644 bbb 2\tsrc/shared.ts",
      "100644 ccc 3\tsrc/shared.ts",
      "100644 ddd 1\tdel.txt",
      "100644 eee 3\tdel.txt",
      "",
      "Auto-merging src/shared.ts",
      "CONFLICT (content): Merge conflict in src/shared.ts",
      "CONFLICT (modify/delete): del.txt deleted in a and modified in b.  Version b of del.txt left in tree.",
    ].join("\n");
    expect(parseMergeTreeConflicts(out)).toEqual(["src/shared.ts", "del.txt"]);

    // Text-only fallback does not match prose on modify/delete
    const textOnly = "CONFLICT (content): Merge conflict in docs/guide.md\n";
    expect(parseMergeTreeConflicts(textOnly)).toEqual(["docs/guide.md"]);
  });
});

describe("computeWhiteboard", () => {
  test("groups main checkout + linked worktree under one repoKey, excludes shells/runs/assistant/non-git/stale/self", () => {
    const wb = computeWhiteboard(
      [
        makeInput("main-claude", {
          sessionId: "sid-1",
          workRoot: "/u/repo",
          repoKey: "/u/repo",
          branch: "main",
          files: ["src/server.ts", "src/shared.ts"],
        }),
        makeInput("wt-codex", {
          sessionId: "sid-2",
          kind: "codex",
          harness: "codex",
          workRoot: "/u/repo-wt",
          repoKey: "/u/repo",
          branch: "eng-1514",
          worktree: true,
          files: ["src/shared.ts", "src/codex.ts"],
        }),
        makeInput("same-agy", {
          sessionId: "sid-3",
          kind: "antigravity",
          harness: "antigravity",
          workRoot: "/u/repo",
          repoKey: "/u/repo",
          branch: "main",
          files: ["src/server.ts"],
        }),
        // Excluded entries:
        makeInput("dup-same-sid", { sessionId: "sid-1", files: ["src/server.ts"] }),
        makeInput("shell-1", { kind: "shell", harness: "shell", files: ["src/server.ts"] }),
        makeInput("run-1", { kind: "run", harness: "run", files: ["src/server.ts"] }),
        makeInput("assistant", { assistant: true, files: ["src/server.ts"] }),
        makeInput("non-git", { repoKey: undefined, workRoot: undefined, files: ["src/server.ts"] }),
        makeInput("missing-workroot", { repoKey: "/u/repo", workRoot: undefined, files: ["src/server.ts"] }),
        makeInput("stale-one", { updatedAt: NOW - ACTIVE_WINDOW_MS - 10_000, files: ["src/server.ts"] }),
        makeInput("solo-other-repo", { repoKey: "/u/other", workRoot: "/u/other", files: ["a.ts"] }),
      ],
      NOW,
    );

    expect(Object.keys(wb.bySession).sort()).toEqual(["dup-same-sid", "main-claude", "same-agy", "wt-codex"]);
    expect(wb.bySession["solo-other-repo"]).toBeUndefined();

    const mainSw = wb.bySession["main-claude"];
    expect(mainSw.repoName).toBe("repo");
    // dup-same-sid shares sessionId with main-claude so it is never self-matched
    expect(mainSw.siblings.map((x) => x.name).sort()).toEqual(["same-agy", "wt-codex"]);
    expect(mainSw.siblings.find((x) => x.name === "same-agy")?.sameCheckout).toBe(true);
    expect(mainSw.siblings.find((x) => x.name === "wt-codex")?.sameCheckout).toBeUndefined();

    const ovSame = mainSw.overlaps.find((o) => o.with === "same-agy");
    expect(ovSame).toMatchObject({ kind: "same-checkout", files: ["src/server.ts"], withHarness: "antigravity" });

    const ovWt = mainSw.overlaps.find((o) => o.with === "wt-codex");
    expect(ovWt).toMatchObject({ kind: "file-overlap", files: ["src/shared.ts"], withHarness: "codex", withBranch: "eng-1514" });
  });

  test("escalates shared files to merge-conflict instead of dropping them, keeping non-conflicting shared files separate", () => {
    const conflicts = new Map<string, string[]>([
      [["/u/repo", "feat-a", "feat-b"].join("\0"), ["src/auth.ts"]],
    ]);
    const wb = computeWhiteboard(
      [
        makeInput("s1", { workRoot: "/u/repo-a", branch: "feat-a", worktree: true, files: ["src/auth.ts", "src/shared.ts"] }),
        makeInput("s2", { workRoot: "/u/repo-b", branch: "feat-b", worktree: true, files: ["src/auth.ts", "src/shared.ts"] }),
      ],
      NOW,
      conflicts,
    );
    expect(wb.bySession.s1.overlaps).toEqual([
      {
        with: "s2",
        withTitle: "s2 task",
        withHarness: "claude",
        withBranch: "feat-b",
        kind: "merge-conflict",
        files: ["src/auth.ts"],
        at: NOW,
      },
      {
        with: "s2",
        withTitle: "s2 task",
        withHarness: "claude",
        withBranch: "feat-b",
        kind: "file-overlap",
        files: ["src/shared.ts"],
        at: NOW - 60_000,
      },
    ]);

    // When shared files are 100% identical to conflicting files, only merge-conflict is emitted (no duplicate)
    const wbExact = computeWhiteboard(
      [
        makeInput("s1", { workRoot: "/u/repo-a", branch: "feat-a", worktree: true, files: ["src/auth.ts"] }),
        makeInput("s2", { workRoot: "/u/repo-b", branch: "feat-b", worktree: true, files: ["src/auth.ts"] }),
      ],
      NOW,
      conflicts,
    );
    expect(wbExact.bySession.s1.overlaps).toHaveLength(1);
    expect(wbExact.bySession.s1.overlaps[0].kind).toBe("merge-conflict");
  });
});

describe("real git integration (gitDirtyFiles & gitMergeTreeConflicts)", () => {
  test("distinguishes conflicting branches from clean branches and reports exact conflicting paths", async () => {
    const repo = join(tmp, "git-merge-test");
    mkdirSync(repo, { recursive: true });
    git(repo, ["init", "-b", "main"]);
    writeFileSync(join(repo, "shared.ts"), "export const x = 1;\n");
    writeFileSync(join(repo, "only-a.ts"), "export const a = 1;\n");
    writeFileSync(join(repo, "only-b.ts"), "export const b = 1;\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "initial"]);

    // Branch A modifies shared.ts and only-a.ts
    git(repo, ["checkout", "-b", "branch-a"]);
    writeFileSync(join(repo, "shared.ts"), "export const x = 'from-a';\n");
    writeFileSync(join(repo, "only-a.ts"), "export const a = 2;\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "branch a"]);

    // Branch B modifies shared.ts (conflicts with branch-a)
    git(repo, ["checkout", "main"]);
    git(repo, ["checkout", "-b", "branch-b"]);
    writeFileSync(join(repo, "shared.ts"), "export const x = 'from-b';\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "branch b"]);

    // Branch C modifies only-b.ts (clean merge with branch-a)
    git(repo, ["checkout", "main"]);
    git(repo, ["checkout", "-b", "branch-c"]);
    writeFileSync(join(repo, "only-b.ts"), "export const b = 99;\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "branch c"]);

    // Dirty file in checkout
    writeFileSync(join(repo, "dirty.ts"), "export const d = true;\n");
    writeFileSync(join(repo, "package-lock.json"), "{}\n");

    const dirty = await gitDirtyFiles(repo, NOW);
    expect(dirty).toContain("dirty.ts");
    expect(dirty).not.toContain("package-lock.json");

    const conflictFiles = await gitMergeTreeConflicts(repo, "branch-a", "branch-b", NOW);
    expect(conflictFiles).toEqual(["shared.ts"]);

    const cleanFiles = await gitMergeTreeConflicts(repo, "branch-a", "branch-c", NOW);
    expect(cleanFiles).toEqual([]);
  });

  test("buildSessionInputs resolves Codex and Antigravity sessions without s.git/s.work and prevents shared-checkout false reflection", async () => {
    const repo = join(tmp, "cross-model-repo");
    const wt = join(tmp, "cross-model-wt");
    const statusDir = join(tmp, "cm-blimp", "status");
    const touchedDir = join(tmp, "cm-blimp", "touched");
    mkdirSync(repo, { recursive: true });
    mkdirSync(statusDir, { recursive: true });
    mkdirSync(touchedDir, { recursive: true });

    git(repo, ["init", "-b", "main"]);
    writeFileSync(join(repo, "app.ts"), "export const v = 1;\n");
    writeFileSync(join(repo, "other.ts"), "export const o = 1;\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-m", "init"]);
    git(repo, ["worktree", "add", "-b", "feat-wt", wt]);

    // Dirty main checkout (only session-a touched app.ts; session-b is reading only)
    writeFileSync(join(repo, "app.ts"), "export const v = 2;\n");
    // Dirty linked worktree (solo Codex session)
    writeFileSync(join(wt, "app.ts"), "export const v = 3;\n");

    const createdSec = Math.floor((NOW - 120_000) / 1000);
    // Append-only touched log for session-a (Antigravity); stale entry before createdSec ignored
    writeFileSync(
      join(touchedDir, "agy-a.jsonl"),
      [
        JSON.stringify({ path: join(repo, "stale.ts"), at: NOW - 300_000, sessionId: "agy-1" }),
        JSON.stringify({ path: join(repo, "app.ts"), at: NOW - 10_000, sessionId: "agy-1" }),
      ].join("\n") + "\n",
    );

    const makeSess = (name: string, extra: Partial<Session>): Session => ({
      name,
      pid: 1,
      clients: 0,
      created: createdSec,
      dir: repo,
      cmd: "codex",
      kind: "codex",
      harness: "codex",
      pill: { harness: "codex", text: "Codex" },
      title: name,
      status: "idle",
      state: "working",
      updatedAt: NOW - 5_000,
      unread: false,
      ...extra,
    });

    const { inputs, branchesByRepo } = await buildSessionInputs(
      [
        makeSess("agy-a", { kind: "antigravity", harness: "antigravity", dir: repo, sessionId: "agy-1" }),
        makeSess("claude-b", { kind: "claude", harness: "claude", dir: repo, sessionId: "cl-2" }),
        makeSess("codex-wt", { kind: "codex", harness: "codex", dir: wt, sessionId: "cx-3" }),
        makeSess("codex-login", { kind: "codex-login", harness: "codex", dir: repo }),
      ],
      NOW,
      statusDir,
    );

    expect(inputs.map((i) => i.name).sort()).toEqual(["agy-a", "claude-b", "codex-wt"]);
    expect([...(branchesByRepo.get(realpathSync(repo)) ?? [])].sort()).toEqual(["feat-wt", "main"]);

    // Shared checkout (repo has 2 sessions: agy-a and claude-b): agy-a keeps hook file app.ts;
    // claude-b has NO files (dirty checkout is NOT falsely attributed to claude-b!).
    const agyIn = inputs.find((i) => i.name === "agy-a")!;
    const claudeIn = inputs.find((i) => i.name === "claude-b")!;
    const codexIn = inputs.find((i) => i.name === "codex-wt")!;
    expect(agyIn.files).toEqual(["app.ts"]);
    expect(claudeIn.files).toEqual([]);
    // Solo worktree (codex-wt): DOES pick up git dirty file app.ts!
    expect(codexIn.files).toEqual(["app.ts"]);

    const wb = computeWhiteboard(inputs, NOW);
    // agy-a overlaps with codex-wt (file-overlap), NOT with idle claude-b!
    expect(wb.bySession["agy-a"].overlaps.map((o) => o.with)).toEqual(["codex-wt"]);
    expect(wb.bySession["claude-b"].overlaps).toEqual([]);

    // readHookTouchedFiles rejects hostile session names & mismatched sessionId
    expect(readHookTouchedFiles("../evil", statusDir, NOW)).toEqual([]);
    expect(readHookTouchedFiles("agy-a", statusDir, NOW, createdSec * 1000, "wrong-sid")).toEqual([]);
  });
});

describe("formatting, budget cap, persistence, and withSiblings", () => {
  test("enforces 900-char prompt cap even with 10 siblings and 20 files each", () => {
    const inputs: SessionInput[] = [makeInput("me", { files: ["src/f0.ts", "src/f1.ts"] })];
    for (let i = 0; i < 10; i++) {
      inputs.push(
        makeInput(`sibling-session-with-long-name-${i}`, {
          harness: i % 2 === 0 ? "codex" : "antigravity",
          title: `Implementing very detailed cross-repo feature number ${i} with extra long description`,
          branch: `feature/long-branch-name-${i}`,
          workRoot: `/u/repo-wt-${i}`,
          files: Array.from({ length: 20 }, (_, j) => `src/deep/module/path/file_${i}_${j}.ts`),
        }),
      );
    }
    const wb = computeWhiteboard(
      inputs,
      NOW,
      new Map([[["/u/repo", "feature/long-branch-name-0", "main"].join("\0"), ["src/critical.ts"]]]),
    );
    const sw = wb.bySession.me;
    const text = formatWhiteboardContext(sw, NOW);
    expect(text.length).toBeLessThanOrEqual(MAX_PROMPT_CHARS);
    expect(text).toContain("[blimp: active siblings in repo]");
    // Urgent MERGE CONFLICT line is emitted BEFORE sibling list so 900-char cap never truncates it
    expect(text).toContain("MERGE CONFLICT:");
    expect(text).toContain("src/critical.ts");

    // whiteboardHashOf is invariant to sibling & file order swaps
    const swSwapped = {
      ...sw,
      siblings: [...sw.siblings].reverse().map((s) => ({ ...s, files: [...s.files].reverse() })),
      overlaps: [...sw.overlaps].reverse().map((o) => ({ ...o, files: [...o.files].reverse() })),
    };
    expect(whiteboardHashOf(sw)).toBe(whiteboardHashOf(swSwapped));

    // Sibling note shown only when sibling has no edited files
    const noteWb = computeWhiteboard(
      [
        makeInput("me", { files: [] }),
        makeInput("with-note", { files: [], note: "Investigating auth flow" }),
        makeInput("with-files", { files: ["src/x.ts"], note: "Should be hidden" }),
      ],
      NOW,
    );
    const noteCtx = formatWhiteboardContext(noteWb.bySession.me, NOW);
    expect(noteCtx).toContain("Investigating auth flow");
    expect(noteCtx).not.toContain("Should be hidden");

    const warn = formatOverlapWarning(sw.siblings[0], "src/shared.ts", true, NOW);
    expect(warn).toContain("[blimp: file overlap]");
    expect(warn).toContain("in this same checkout");
    expect(warn).toContain("blimpd read");
  });

  test("saveWhiteboard / readWhiteboard round-trip, currentWhiteboard cache, and config toggle", () => {
    const wbPath = join(tmp, "whiteboard.json");
    const cfgPath = join(tmp, "config.json");
    const wb = computeWhiteboard([makeInput("a", { files: ["x.ts"] }), makeInput("b", { files: ["x.ts"] })], NOW);
    saveWhiteboard(wb, wbPath);
    expect(readWhiteboard(wbPath)).toEqual(wb);

    setCachedWhiteboardForTest(wb);
    try {
      expect(currentWhiteboard()).toEqual(wb);
    } finally {
      setCachedWhiteboardForTest(undefined);
    }

    expect(siblingsOn(cfgPath)).toBe(true);
    setSiblingsOn(false, cfgPath);
    expect(siblingsOn(cfgPath)).toBe(false);
    setSiblingsOn(true, cfgPath);
    expect(siblingsOn(cfgPath)).toBe(true);
  });

  test("withSiblings attaches overlaps and siblingCount when fresh, ignores stale, and CLI formats metadata for all sessions", () => {
    const wb = computeWhiteboard(
      [
        makeInput("a", { harness: "claude", branch: "main", files: ["x.ts"] }),
        makeInput("b", { harness: "codex", branch: "feat-b", files: ["x.ts"] }),
      ],
      NOW,
    );
    const rows = [{ name: "a" } as Session, { name: "solo" } as Session];
    const enriched = withSiblings(rows, wb, NOW + 10_000);
    expect(enriched[0].siblingCount).toBe(1);
    expect(enriched[0].overlaps).toHaveLength(1);
    expect(enriched[1].siblingCount).toBeUndefined();
    expect(enriched[1].overlaps).toBeUndefined();

    const stale = withSiblings(rows, wb, NOW + WHITEBOARD_STALE_MS + 1);
    expect(stale[0].overlaps).toBeUndefined();
    expect(formatSiblingsCli(wb, "a", NOW)).toContain("[blimp: active siblings in repo]");
    const allCli = formatSiblingsCli(wb, undefined, NOW);
    expect(allCli).toContain("repo (/u/repo):");
    expect(allCli).toContain("- a (Claude, main)");
    expect(allCli).toContain("- b (Codex, feat-b)");
  });
});
