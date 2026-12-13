// Live Conflict Radar & Active Siblings Whiteboard (docs/superpowers/specs/2026-12-12-live-conflict-radar-and-siblings-design.md).
//
// Tracks which live coding sessions (Claude Code, GLM, Codex, Antigravity) share a git repository,
// what files each is modifying, and whether two live branches will collide at merge time.
// The daemon computes ~/.blimp/whiteboard.json in the background (zero LLM calls); `blimpd hook`
// reads that single local file in <1 ms and injects compact context only when siblings exist or a
// new file collision happens.

import { chmodSync, existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { branchOf } from "./activity";
import { configFile, readConfig, saveConfig } from "./names";
import { blimpDir, claudeDir, isSafeName, type Session, type State, listSessions, zmxListAsync } from "./sessions";
import type { Harness } from "./kinds";
import { readRoot, type Root, withWorkNow } from "./work";

export type OverlapKind = "same-checkout" | "file-overlap" | "merge-conflict";

export type Overlap = {
  with: string;
  withTitle: string;
  withHarness: Harness;
  withBranch?: string;
  kind: OverlapKind;
  files: string[];
  at: number;
};

export type SiblingEntry = {
  name: string;
  harness: Harness;
  title: string;
  branch?: string;
  worktree?: boolean;
  sameCheckout?: boolean;
  state: State;
  updatedAt: number;
  note?: string;
  files: string[];
};

export type SessionWhiteboard = {
  repoKey: string;
  repoName: string;
  workRoot: string;
  siblings: SiblingEntry[];
  overlaps: Overlap[];
};

export type Whiteboard = {
  updatedAt: number;
  bySession: Record<string, SessionWhiteboard>;
};

export type TouchedFile = { path: string; at: number };

export const ACTIVE_WINDOW_MS = 4 * 3600_000;
export const WHITEBOARD_STALE_MS = 5 * 60_000;
export const MAX_PROMPT_CHARS = 900;
export const MAX_SIBLINGS_SHOWN = 5;
export const MAX_FILES_PER_SIBLING = 8;
export const MAX_TOUCHED_FILES = 40;
export const MAX_MERGE_PAIRS_PER_REPO = 10;

export const whiteboardFile = (dir = blimpDir()) => join(dir, "whiteboard.json");
export const siblingsOn = (file = configFile()) => (readConfig(file) as { siblings?: unknown }).siblings !== false;
let toggleGen = 0;
export function setSiblingsOn(on: boolean, file = configFile()): void {
  saveConfig({ siblings: on }, file);
  if (file === configFile()) {
    toggleGen++;
    if (!on) {
      cachedWhiteboard = { updatedAt: 0, bySession: {} };
      lastWrittenSig = "{}";
      lastWrittenAt = Date.now();
      try {
        saveWhiteboard({ updatedAt: lastWrittenAt, bySession: {} });
      } catch {}
    } else {
      cachedWhiteboard = undefined;
      lastWrittenSig = "";
      lastWrittenAt = 0;
    }
  }
}

const LOCKFILES = new Set([
  "package-lock.json",
  "bun.lock",
  "bun.lockb",
  "pnpm-lock.yaml",
  "yarn.lock",
  "cargo.lock",
  "uv.lock",
  "poetry.lock",
  "gemfile.lock",
  "composer.lock",
]);

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit", "apply_patch", "edit_file", "write_file"]);

export function isEditTool(toolName: string | undefined): boolean {
  return !!toolName && EDIT_TOOLS.has(toolName);
}

// Routine shared files (lockfiles, handoff notes, build artifacts) that shouldn't trigger noisy
// file-overlap alerts during normal work. Real merge conflicts in them are still surfaced by merge-tree.
export function isIgnoredPath(relPath: string): boolean {
  const norm = relPath.replaceAll("\\", "/").replace(/^\.\//, "");
  if (!norm || norm.startsWith("../") || norm === "..") return true;
  if (norm === ".git" || norm.startsWith(".git/") || norm.includes("/.git/")) return true;
  if (norm === "node_modules" || norm.startsWith("node_modules/") || norm.includes("/node_modules/")) return true;
  if (norm === ".superpowers" || norm.startsWith(".superpowers/") || norm.includes("/.superpowers/") || norm.endsWith("/.superpowers")) return true;
  if (norm === ".planning" || norm.startsWith(".planning/") || norm.includes("/.planning/") || norm.endsWith("/.planning")) return true;
  if (norm.startsWith("notes/") || norm.includes("/notes/")) return true;
  if (LOCKFILES.has(basename(norm).toLowerCase())) return true;
  return false;
}

function safeReal(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

// Resolve symlinks even when the target path itself doesn't exist yet (or was deleted), by resolving
// the deepest existing ancestor and re-joining the remaining segments.
function resolveExistingAncestor(abs: string): string {
  const tail: string[] = [];
  let cur = resolve(abs);
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) return resolve(abs);
    tail.unshift(basename(cur));
    cur = parent;
  }
  const base = safeReal(cur);
  return tail.length ? join(base, ...tail) : base;
}

export function normalizeRepoPath(filePath: string, repoRoot: string): string | undefined {
  if (!filePath || !repoRoot) return undefined;
  const rootReal = safeReal(repoRoot);
  const abs = isAbsolute(filePath) ? filePath : resolve(rootReal, filePath);
  const full = resolveExistingAncestor(abs);
  const rel = relative(rootReal, full).replaceAll("\\", "/");
  if (!rel || rel.startsWith("../") || rel === ".." || isAbsolute(rel)) return undefined;
  if (isIgnoredPath(rel)) return undefined;
  return rel;
}

const PATCH_PATH_RE = /^\*\*\*\s+(?:(?:Update|Add|Delete)\s+File|Move to):\s+(.+?)\s*$/;

// Extract edited file paths from Claude Code (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`),
// Antigravity (`edit_file`, `write_file`), or Codex (`apply_patch`) hook tool inputs.
export function extractEditedPaths(toolName: string | undefined, toolInput: unknown, cwd?: string): string[] {
  if (!isEditTool(toolName) || !toolInput) return [];
  const out = new Set<string>();
  const add = (raw: unknown) => {
    if (typeof raw !== "string") return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    out.add(isAbsolute(trimmed) ? trimmed : cwd ? resolve(cwd, trimmed) : trimmed);
  };
  let parsed: unknown = toolInput;
  if (typeof parsed === "string" && parsed.trimStart().startsWith("{")) {
    try {
      parsed = JSON.parse(parsed);
    } catch {}
  }
  if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
    const inp = parsed as Record<string, unknown>;
    add(inp.file_path);
    add(inp.path);
    add(inp.Path);
    add(inp.notebook_path);
    const patch = typeof inp.input === "string" ? inp.input : typeof inp.patch === "string" ? inp.patch : undefined;
    if (patch) {
      for (const line of patch.split(/\r?\n/)) {
        const m = line.match(PATCH_PATH_RE);
        if (m) add(m[1]);
      }
    }
  } else if (typeof parsed === "string" && toolName === "apply_patch") {
    for (const line of parsed.split(/\r?\n/)) {
      const m = line.match(PATCH_PATH_RE);
      if (m) add(m[1]);
    }
  }
  return [...out];
}

export function parseGitDirtyFiles(statusOut: string, diffOut: string): string[] {
  const out = new Set<string>();
  for (const raw of statusOut.split(/\r?\n/)) {
    if (raw.length < 4) continue;
    let path = raw.slice(3).trim();
    const arrow = path.indexOf(" -> ");
    if (arrow >= 0) path = path.slice(arrow + 4).trim();
    if (path.startsWith('"') && path.endsWith('"')) path = path.slice(1, -1);
    if (!isIgnoredPath(path)) out.add(path.replaceAll("\\", "/"));
  }
  for (const raw of diffOut.split(/\r?\n/)) {
    const path = raw.trim().replaceAll("\\", "/");
    if (path && !isIgnoredPath(path)) out.add(path);
  }
  return [...out].slice(0, MAX_TOUCHED_FILES);
}

function unquoteGitPath(p: string): string {
  const s = p.trim();
  if (s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/\\(["\\])/g, "$1");
  }
  return s;
}

export function parseMergeTreeConflicts(out: string): string[] {
  const files = new Set<string>();
  const lines = out.split(/\r?\n/);
  // First section (before the blank line) contains machine-readable conflicted stage entries:
  // `<mode> <oid> <stage>\t<path>`. Prefer this so modify/delete & rename conflicts extract exact paths.
  let inStageSection = true;
  for (const line of lines) {
    if (inStageSection) {
      if (line === "") {
        inStageSection = false;
        continue;
      }
      const sm = line.match(/^[0-7]{6} [0-9a-f]+ [123]\t(.+)$/);
      if (sm && sm[1]) files.add(unquoteGitPath(sm[1]).replaceAll("\\", "/"));
    }
  }
  if (!files.size) {
    for (const line of lines) {
      const m = line.match(/^CONFLICT\s*\([^)]+\):\s*Merge conflict in\s+(.+?)\s*$/);
      if (m && m[1]) files.add(unquoteGitPath(m[1]).replaceAll("\\", "/"));
    }
  }
  return [...files].slice(0, MAX_FILES_PER_SIBLING);
}

export type SessionInput = {
  name: string;
  sessionId?: string;
  kind: string;
  harness: Harness;
  title: string;
  state: State;
  updatedAt: number;
  assistant?: true;
  note?: string;
  repoKey?: string;
  workRoot?: string;
  branch?: string;
  worktree?: boolean;
  files: string[];
};

const HARNESS_NAMES: Record<Harness, string> = {
  claude: "Claude",
  glm: "GLM",
  codex: "Codex",
  antigravity: "Antigravity",
  shell: "Shell",
  run: "Run",
  custom: "Custom",
};

const shortAgo = (ms: number, now: number): string => {
  const mins = Math.max(0, Math.floor((now - ms) / 60_000));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  return `${Math.floor(mins / 60)}h ago`;
};

// Pure whiteboard builder: groups eligible live sessions by repoKey and computes direct file
// overlaps plus any pre-computed branch merge-tree conflicts.
export function computeWhiteboard(
  sessions: SessionInput[],
  now = Date.now(),
  mergeConflicts: Map<string, string[]> = new Map(),
): Whiteboard {
  const byRepo = new Map<string, SessionInput[]>();
  for (const s of sessions) {
    if (!s.repoKey || !s.workRoot) continue;
    if (s.kind === "shell" || s.kind === "run" || s.assistant) continue;
    if (now - s.updatedAt > ACTIVE_WINDOW_MS) continue;
    const list = byRepo.get(s.repoKey) ?? [];
    list.push(s);
    byRepo.set(s.repoKey, list);
  }

  const bySession: Record<string, SessionWhiteboard> = {};
  for (const [repoKey, group] of byRepo) {
    if (group.length < 2) continue;
    const repoName = basename(repoKey) || repoKey;
    for (const self of group) {
      const others = group
        .filter((o) => o.name !== self.name && (!self.sessionId || o.sessionId !== self.sessionId))
        .sort((a, b) => b.updatedAt - a.updatedAt);
      if (!others.length) continue;

      const selfFiles = new Set(self.files);
      const siblings: SiblingEntry[] = [];
      const overlaps: Overlap[] = [];

      for (const other of others) {
        const sameCheckout = safeReal(self.workRoot!) === safeReal(other.workRoot!);
        siblings.push({
          name: other.name,
          harness: other.harness,
          title: other.title,
          ...(other.branch && { branch: other.branch }),
          ...(other.worktree && { worktree: true }),
          ...(sameCheckout && { sameCheckout: true }),
          state: other.state,
          updatedAt: other.updatedAt,
          ...(other.note && { note: other.note }),
          files: other.files.slice(0, MAX_FILES_PER_SIBLING),
        });

        const shared = other.files.filter((f) => selfFiles.has(f)).slice(0, MAX_FILES_PER_SIBLING);
        const pairKey = [self.branch, other.branch].filter(Boolean).sort().join("\0");
        const branchConflicts =
          self.branch && other.branch && self.branch !== other.branch
            ? mergeConflicts.get(`${repoKey}\0${pairKey}`)
            : undefined;

        const conflictSet = new Set(branchConflicts ?? []);
        if (branchConflicts?.length) {
          overlaps.push({
            with: other.name,
            withTitle: other.title,
            withHarness: other.harness,
            ...(other.branch && { withBranch: other.branch }),
            kind: "merge-conflict",
            files: branchConflicts.slice(0, MAX_FILES_PER_SIBLING),
            at: now,
          });
        }
        const nonConflictShared = conflictSet.size ? shared.filter((f) => !conflictSet.has(f)) : shared;
        if (nonConflictShared.length) {
          overlaps.push({
            with: other.name,
            withTitle: other.title,
            withHarness: other.harness,
            ...(other.branch && { withBranch: other.branch }),
            kind: sameCheckout ? "same-checkout" : "file-overlap",
            files: nonConflictShared,
            at: Math.max(self.updatedAt, other.updatedAt),
          });
        }
      }

      bySession[self.name] = {
        repoKey,
        repoName,
        workRoot: self.workRoot!,
        siblings,
        overlaps,
      };
    }
  }

  return { updatedAt: now, bySession };
}

const OVERLAP_RANK: Record<OverlapKind, number> = {
  "merge-conflict": 0,
  "same-checkout": 1,
  "file-overlap": 2,
};

export function whiteboardHashOf(sw: SessionWhiteboard): string {
  const sig = {
    s: [...sw.siblings]
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, MAX_SIBLINGS_SHOWN)
      .map((x) => [x.name, x.branch ?? "", [...x.files].sort().slice(0, 4)]),
    o: [...sw.overlaps]
      .sort((a, b) => a.with.localeCompare(b.with) || a.kind.localeCompare(b.kind))
      .map((x) => [x.with, x.kind, [...x.files].sort()]),
  };
  return JSON.stringify(sig);
}

export function formatWhiteboardContext(sw: SessionWhiteboard, now = Date.now()): string {
  if (!sw.siblings.length) return "";
  const lines: string[] = [`[blimp: active siblings in ${sw.repoName}]`];
  // Put highest-severity overlaps/conflicts first so the 900-char cap never truncates them.
  const rankedOverlaps = [...sw.overlaps].sort((a, b) => OVERLAP_RANK[a.kind] - OVERLAP_RANK[b.kind]);
  for (const ov of rankedOverlaps.slice(0, 3)) {
    const tag = ov.kind === "merge-conflict" ? "MERGE CONFLICT" : ov.kind === "same-checkout" ? "SAME-CHECKOUT OVERLAP" : "OVERLAP";
    const h = HARNESS_NAMES[ov.withHarness] ?? ov.withHarness;
    const br = ov.withBranch ? `, ${ov.withBranch}` : "";
    lines.push(`${tag}: ${ov.with} (${h}${br}) on ${ov.files.slice(0, 4).join(", ")}.`);
  }
  for (const sib of sw.siblings.slice(0, MAX_SIBLINGS_SHOWN)) {
    const h = HARNESS_NAMES[sib.harness] ?? sib.harness;
    const where = [h, sib.branch, shortAgo(sib.updatedAt, now)].filter(Boolean).join(", ");
    const files = sib.files.length ? ` — editing ${sib.files.slice(0, 4).join(", ")}${sib.files.length > 4 ? ` (+${sib.files.length - 4})` : ""}` : "";
    const note = !files && sib.note ? ` — ${sib.note}` : "";
    const title = sib.title.length > 50 ? sib.title.slice(0, 49) + "…" : sib.title;
    lines.push(`- ${sib.name} (${where}): ${title}${files}${note}`);
  }
  lines.push("Avoid overlapping edits or inspect a sibling with `blimpd read <session>`.");
  const out = lines.join("\n");
  return out.length <= MAX_PROMPT_CHARS ? out : out.slice(0, MAX_PROMPT_CHARS - 1) + "…";
}

export function formatOverlapWarning(sibling: SiblingEntry, relPath: string, sameCheckout: boolean, now = Date.now()): string {
  const h = HARNESS_NAMES[sibling.harness] ?? sibling.harness;
  const details = [h, sibling.branch, shortAgo(sibling.updatedAt, now)].filter(Boolean).join(", ");
  const scope = sameCheckout ? "in this same checkout" : "in a sibling worktree";
  return (
    `[blimp: file overlap] Live ${h} session "${sibling.name}" (${details}) also edited ${relPath} ${scope}.\n` +
    `Inspect with \`blimpd read ${sibling.name}\` or coordinate before editing further to avoid conflicts.`
  );
}

export function readWhiteboard(file = whiteboardFile()): Whiteboard | undefined {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    if (raw && typeof raw === "object" && typeof raw.updatedAt === "number" && raw.bySession && typeof raw.bySession === "object") {
      return raw as Whiteboard;
    }
  } catch {}
  return undefined;
}

export function saveWhiteboard(wb: Whiteboard, file = whiteboardFile()): void {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(wb), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

// Fast background git helpers (never called inside blimpd hook).
async function runGit(cwd: string, args: string[], timeoutMs: number): Promise<{ code: number; stdout: string; stderr: string }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const p = Bun.spawn(["git", "-c", "core.fsmonitor=false", ...args], {
      cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const late = new Promise<"timeout">((r) => (timer = setTimeout(() => (p.kill(), r("timeout")), timeoutMs)));
    const done = Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    const res = await Promise.race([done, late]);
    if (res === "timeout") return { code: 124, stdout: "", stderr: "timeout" };
    return { code: res[2], stdout: res[0], stderr: res[1] };
  } catch {
    return { code: -1, stdout: "", stderr: "" };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const dirtyCache = new Map<string, { at: number; files: string[] }>();
export async function gitDirtyFiles(root: string, now = Date.now()): Promise<string[]> {
  const hit = dirtyCache.get(root);
  if (hit && now - hit.at < 30_000) return hit.files;
  const [st, df] = await Promise.all([
    runGit(root, ["status", "--porcelain=v1", "--untracked-files=normal"], 2000),
    runGit(root, ["diff", "--name-only", "HEAD"], 2000),
  ]);
  const files = st.code === 0 || df.code === 0 ? parseGitDirtyFiles(st.stdout, df.stdout) : (hit?.files ?? []);
  if (dirtyCache.size > 200) dirtyCache.clear();
  dirtyCache.set(root, { at: now, files });
  return files;
}

let mergeTreeSupported: boolean | undefined;
const mergeCache = new Map<string, { at: number; files: string[] }>();

export async function gitMergeTreeConflicts(repoKey: string, branchA: string, branchB: string, now = Date.now()): Promise<string[]> {
  if (mergeTreeSupported === false) return [];
  const pairKey = [branchA, branchB].sort().join("\0");
  const cacheKey = `${repoKey}\0${pairKey}`;
  const hit = mergeCache.get(cacheKey);
  if (hit && now - hit.at < 60_000) return hit.files;

  const r = await runGit(repoKey, ["merge-tree", "--write-tree", "--", branchA, branchB], 3000);
  if (r.code !== 0 && r.code !== 1) {
    if (/unknown option|usage:/i.test(r.stderr)) mergeTreeSupported = false;
    return hit?.files ?? [];
  }
  mergeTreeSupported = true;
  const files = r.code === 1 ? parseMergeTreeConflicts(r.stdout) : [];
  if (mergeCache.size > 300) mergeCache.clear();
  mergeCache.set(cacheKey, { at: now, files });
  return files;
}

export function readHookTouchedFiles(
  sessionName: string,
  statusDir = join(blimpDir(), "status"),
  now = Date.now(),
  createdMs = 0,
  sessionId?: string,
): TouchedFile[] {
  if (!isSafeName(sessionName)) return [];
  const byPath = new Map<string, number>();
  const add = (p: unknown, at: unknown, sid: unknown) => {
    if (typeof p !== "string" || typeof at !== "number") return;
    if (now - at > ACTIVE_WINDOW_MS || at < createdMs) return;
    if (sessionId && typeof sid === "string" && sid && sid !== sessionId) return;
    const prev = byPath.get(p) ?? -1;
    if (at > prev) byPath.set(p, at);
  };
  try {
    const raw = JSON.parse(readFileSync(join(statusDir, `${sessionName}.json`), "utf8"));
    const freshStatus = typeof raw?.at !== "number" || raw.at >= createdMs;
    if (freshStatus && Array.isArray(raw?.touchedFiles)) {
      for (const f of raw.touchedFiles) add(f?.path, f?.at, raw.sessionId);
    }
  } catch {}
  try {
    const log = readFileSync(join(dirname(statusDir), "touched", `${sessionName}.jsonl`), "utf8");
    for (const line of log.split(/\r?\n/)) {
      if (!line) continue;
      try {
        const e = JSON.parse(line);
        add(e?.path, e?.at, e?.sessionId);
      } catch {}
    }
  } catch {}
  return [...byPath.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, MAX_TOUCHED_FILES)
    .map(([path, at]) => ({ path, at }));
}

const rootCache = new Map<string, { at: number; root?: Root }>();
async function cachedReadRoot(dir: string, now: number): Promise<Root | undefined> {
  const hit = rootCache.get(dir);
  if (hit && now - hit.at < 60_000) return hit.root;
  const root = await readRoot(dir);
  if (rootCache.size > 500) rootCache.clear();
  rootCache.set(dir, { at: now, root });
  return root;
}

export async function buildSessionInputs(
  sessions: Session[],
  now = Date.now(),
  statusDir = join(blimpDir(), "status"),
): Promise<{ inputs: SessionInput[]; branchesByRepo: Map<string, Set<string>> }> {
  const candidates = sessions.filter((s) => {
    if (s.kind === "shell" || s.kind === "run" || s.kind === "codex-login" || s.assistant) return false;
    const updatedAt = s.updatedAt ?? s.stateSince ?? s.created * 1000;
    return now - updatedAt <= ACTIVE_WINDOW_MS;
  });

  // Resolve git roots for sessions without s.work?.root (Codex, Antigravity, fresh Claude sessions).
  const missingDirs = new Set<string>();
  for (const s of candidates) {
    if (!s.work?.root) {
      const d = s.git?.cwd ?? s.cwd ?? s.dir;
      if (d) missingDirs.add(d);
    }
  }
  const resolvedRoots = new Map<string, Root | undefined>();
  await Promise.all([...missingDirs].map(async (d) => resolvedRoots.set(d, await cachedReadRoot(d, now))));

  type ResolvedSession = {
    s: Session;
    workRoot: string;
    realRoot: string;
    repoKey: string;
    worktree?: boolean;
    branch?: string;
    updatedAt: number;
  };
  const resolved: ResolvedSession[] = [];
  const checkoutCount = new Map<string, number>();

  for (const s of candidates) {
    const dir = s.git?.cwd ?? s.cwd ?? s.dir;
    const r: Root | undefined = s.work?.root
      ? { root: s.work.root, worktree: !!s.work.worktree, ...(s.work.main && { main: s.work.main }) }
      : dir
        ? resolvedRoots.get(dir)
        : undefined;
    if (!r?.root) continue;
    const workRoot = r.root;
    const realRoot = safeReal(workRoot);
    const repoKey = r.main ? safeReal(r.main) : realRoot;
    const branch = s.work?.branch ?? s.git?.branch ?? branchOf(workRoot, now);
    const updatedAt = s.updatedAt ?? s.stateSince ?? s.created * 1000;
    checkoutCount.set(realRoot, (checkoutCount.get(realRoot) ?? 0) + 1);
    resolved.push({ s, workRoot, realRoot, repoKey, worktree: r.worktree, branch, updatedAt });
  }

  const inputs: SessionInput[] = [];
  const branchesByRepo = new Map<string, Set<string>>();

  for (const { s, workRoot, realRoot, repoKey, worktree, branch, updatedAt } of resolved) {
    const hookFiles = readHookTouchedFiles(s.name, statusDir, now, s.created * 1000, s.sessionId)
      .map((t) => normalizeRepoPath(t.path, workRoot))
      .filter((p): p is string => !!p);
    // Only attribute checkout-wide git dirty files when this session is the sole active session in
    // that checkout; when 2+ sessions share one checkout, rely on per-session hook touchedFiles so
    // session A's dirty edits never falsely reflect onto session B.
    const gitFiles = (checkoutCount.get(realRoot) ?? 0) === 1 ? await gitDirtyFiles(workRoot, now) : [];
    const mergedFiles = [...new Set([...hookFiles, ...gitFiles])].slice(0, MAX_TOUCHED_FILES);

    if (branch) {
      const set = branchesByRepo.get(repoKey) ?? new Set<string>();
      set.add(branch);
      branchesByRepo.set(repoKey, set);
    }

    inputs.push({
      name: s.name,
      sessionId: s.sessionId,
      kind: s.kind,
      harness: s.harness,
      title: s.title,
      state: s.state,
      updatedAt,
      assistant: s.assistant,
      note: s.note?.text,
      repoKey,
      workRoot,
      branch,
      worktree,
      files: mergedFiles,
    });
  }

  return { inputs, branchesByRepo };
}

let cachedWhiteboard: Whiteboard | undefined;
let lastWrittenSig = "";
let lastWrittenAt = 0;
let tickBusy = false;

export function currentWhiteboard(): Whiteboard | undefined {
  if (cachedWhiteboard !== undefined) return cachedWhiteboard;
  return siblingsOn() ? readWhiteboard() : undefined;
}

export function setCachedWhiteboardForTest(wb: Whiteboard | undefined): void {
  cachedWhiteboard = wb;
}

// O(1) attachment onto GET /sessions rows (no I/O on the request path).
export function withSiblings<T extends Session>(rows: T[], wb = currentWhiteboard(), now = Date.now()): T[] {
  if (!wb || now - wb.updatedAt > WHITEBOARD_STALE_MS) return rows;
  return rows.map((s) => {
    const entry = wb.bySession[s.name];
    if (!entry) return s;
    return {
      ...s,
      ...(entry.siblings.length && { siblingCount: entry.siblings.length }),
      ...(entry.overlaps.length && { overlaps: entry.overlaps }),
    };
  });
}

export async function siblingsTick(now = Date.now()): Promise<Whiteboard | undefined> {
  if (!siblingsOn()) {
    cachedWhiteboard = { updatedAt: 0, bySession: {} };
    return undefined;
  }
  if (tickBusy) return cachedWhiteboard;
  tickBusy = true;
  const gen = toggleGen;
  try {
    const zmx = await zmxListAsync({ maxAgeMs: 500 });
    const raw = listSessions(claudeDir(), zmx, undefined, undefined, undefined, undefined, undefined, true, false);
    const sessions = await withWorkNow(raw, now);
    const { inputs, branchesByRepo } = await buildSessionInputs(sessions, now);

    const mergeConflicts = new Map<string, string[]>();
    for (const [repoKey, branches] of branchesByRepo) {
      const list = [...branches];
      let checked = 0;
      for (let i = 0; i < list.length && checked < MAX_MERGE_PAIRS_PER_REPO; i++) {
        for (let j = i + 1; j < list.length && checked < MAX_MERGE_PAIRS_PER_REPO; j++) {
          checked++;
          const conflicts = await gitMergeTreeConflicts(repoKey, list[i], list[j], now);
          if (conflicts.length) {
            const pairKey = [list[i], list[j]].sort().join("\0");
            mergeConflicts.set(`${repoKey}\0${pairKey}`, conflicts);
          }
        }
      }
    }

    // Re-check before publishing so an in-flight tick never resurrects a disabled whiteboard.
    if (!siblingsOn() || gen !== toggleGen) return undefined;

    const wb = computeWhiteboard(inputs, now, mergeConflicts);
    cachedWhiteboard = wb;
    const sig = JSON.stringify(wb.bySession);
    // Always write at least every 2 min so WHITEBOARD_STALE_MS stays fresh even when steady.
    if (sig !== lastWrittenSig || now - lastWrittenAt >= 120_000) {
      saveWhiteboard(wb);
      lastWrittenSig = sig;
      lastWrittenAt = now;
    }
    return wb;
  } catch {
    return cachedWhiteboard;
  } finally {
    tickBusy = false;
  }
}

export function startSiblings(intervalMs = 15_000): () => void {
  const warmup = setTimeout(() => void siblingsTick(), 3000);
  const timer = setInterval(() => void siblingsTick(), intervalMs);
  return () => {
    clearTimeout(warmup);
    clearInterval(timer);
  };
}

export type CliPing = {
  id: string;
  from: string;
  fromHarness: Harness;
  fromBranch?: string;
  to: string;
  text: string;
  at: number;
  dismissed?: boolean;
};

const CLI_PING_TTL_MS = 2 * 3600_000;

export function formatSiblingsCli(wb: Whiteboard | undefined, session?: string, now = Date.now(), pings: CliPing[] = []): string {
  const activePings = pings.filter((p) => !p.dismissed && now - p.at <= CLI_PING_TTL_MS);
  const pingLinesFor = (target?: string) =>
    activePings
      .filter((p) => !target || p.to === target)
      .map((p) => `  - [${p.from} -> ${p.to}, ${shortAgo(p.at, now)}] ${p.text}`);
  if (!wb || !Object.keys(wb.bySession).length) {
    const pl = pingLinesFor(session);
    return pl.length ? `Active heads-ups:\n${pl.join("\n")}` : "No active sibling sessions sharing a git repository.";
  }
  if (session) {
    const sw = wb.bySession[session];
    const pl = pingLinesFor(session);
    if (!sw) return pl.length ? `Active heads-ups for ${session}:\n${pl.join("\n")}` : `No active siblings in the same repository as ${session}.`;
    const base = formatWhiteboardContext(sw, now);
    return pl.length ? `${base}\n\nHeads-ups:\n${pl.join("\n")}` : base;
  }
  const seenRepos = new Set<string>();
  const blocks: string[] = [];
  for (const [name, sw] of Object.entries(wb.bySession)) {
    if (seenRepos.has(sw.repoKey)) continue;
    seenRepos.add(sw.repoKey);
    const lines = [`${sw.repoName} (${sw.repoKey}):`];
    const allNames = new Set<string>([name, ...sw.siblings.map((s) => s.name)]);
    for (const n of allNames) {
      const entry = wb.bySession[n];
      const peer = sw.siblings.find((s) => s.name !== n);
      const selfMeta =
        sw.siblings.find((s) => s.name === n) ??
        (peer ? wb.bySession[peer.name]?.siblings.find((s) => s.name === n) : undefined);
      const ovs = entry?.overlaps ?? [];
      const ovText = ovs.length ? ` | OVERLAP: ${ovs.map((o) => `${o.with} (${o.kind}: ${o.files.join(", ")})`).join("; ")}` : "";
      const meta = selfMeta ? ` (${HARNESS_NAMES[selfMeta.harness] ?? selfMeta.harness}${selfMeta.branch ? `, ${selfMeta.branch}` : ""})` : "";
      lines.push(`  - ${n}${meta}${ovText}`);
    }
    blocks.push(lines.join("\n"));
  }
  const pl = pingLinesFor();
  if (pl.length) blocks.push(`Heads-ups:\n${pl.join("\n")}`);
  return blocks.join("\n\n");
}

export async function runSiblings(argv: string[], pings: CliPing[] = []): Promise<number> {
  const json = argv.includes("--json");
  const name = argv.find((a) => !a.startsWith("-")) ?? process.env.ZMX_SESSION;
  const now = Date.now();
  let wb = readWhiteboard();
  if (!wb || now - wb.updatedAt > WHITEBOARD_STALE_MS) {
    wb = await siblingsTick();
  }
  const activePings = pings.filter((p) => !p.dismissed && now - p.at <= CLI_PING_TTL_MS && (!name || p.to === name));
  if (json) {
    if (name) {
      console.log(JSON.stringify(wb?.bySession[name] ? { ...wb.bySession[name], ...(activePings.length && { pings: activePings }) } : activePings.length ? { pings: activePings } : null, null, 2));
    } else {
      console.log(JSON.stringify(wb ? { ...wb, ...(activePings.length && { pings: activePings }) } : activePings.length ? { pings: activePings } : null, null, 2));
    }
    return 0;
  }
  console.log(formatSiblingsCli(wb, name, now, activePings));
  return 0;
}
