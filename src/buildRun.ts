// A build starts from selected Git blobs. The model never receives a checkout,
// a shell or a Git credential. Only Blimp can turn exact edits into a patch.
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HttpError } from "./files";
import type { Build, BuildTarget } from "./specTypes";

type File = { path: string; text: string; mode?: number };
type Edit = { path: string; before: string; after: string };
const invalid = () => new HttpError(400, "Choose up to 12 small, regular source files relative to this repository. Prefix new files with +.");
const limit = 96 * 1024;

function git(cwd: string, ...args: string[]) {
  const p = Bun.spawnSync(["git", "--no-replace-objects", "--literal-pathspecs", "-c", "core.hooksPath=/dev/null",
    "-c", "core.fsmonitor=false", ...args], {
    cwd, stdin: "ignore", stderr: "ignore", timeout: 4000,
    env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_NO_LAZY_FETCH: "1" },
  });
  if (p.exitCode !== 0) throw invalid();
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(p.stdout); }
  catch { throw invalid(); }
}

export function buildTarget(cwd: string): BuildTarget {
  try {
    const root = realpathSync(cwd);
    if (git(root, "rev-parse", "--show-toplevel").trimEnd() === root)
      return { root, base: git(root, "rev-parse", "--verify", "HEAD^{commit}").trim() };
  } catch { /* Missing directory, Git or initial commit. */ }
  throw new HttpError(400, "Start a private chat at the repository root with at least one Git commit.");
}

function snapshot(target: BuildTarget, paths: string[]) {
  if (!Array.isArray(paths) || !paths.length || paths.length > 12) throw invalid();
  const sources: File[] = [];
  let total = 0;
  for (const item of paths) {
    if (typeof item !== "string") throw invalid();
    const fresh = item.startsWith("+");
    const path = fresh ? item.slice(1) : item;
    if (path.length > 256 || !path.split("/").every(part => /^[\w@][\w@. -]*$/.test(part)) ||
        /\.(pem|key|pfx|p12|jks|kdbx)$/i.test(path) ||
        sources.some(f => f.path === path || path.startsWith(f.path + "/") || f.path.startsWith(path + "/"))) throw invalid();
    const full = join(target.root, path);
    for (let parent = dirname(full); parent !== target.root; parent = dirname(parent)) {
      const stat = lstatSync(parent, { throwIfNoEntry: false });
      if (stat && !stat.isDirectory()) throw invalid();
    }
    if (fresh) {
      // ls-tree -t lists each tree on the way to the requested path. The
      // first component it can't descend through must be absent at the base.
      const depth = git(target.root, "ls-tree", "-zt", target.base, "--", path).split("\0").length - 1;
      const next = path.split("/").slice(0, depth + 1).join("/");
      if (git(target.root, "ls-tree", "-z", target.base, "--", next) || lstatSync(full, { throwIfNoEntry: false })) throw invalid();
      sources.push({ path, text: "" });
      continue;
    }
    const entry = git(target.root, "ls-tree", "-lz", target.base, "--", path);
    const match = /^(100644|100755) blob ([0-9a-f]+) +(\d+)\t/.exec(entry);
    if (!match || (total += Number(match[3])) > limit) throw invalid();
    const text = git(target.root, "cat-file", "blob", match[2]);
    if (text.includes("\0")) throw invalid();
    sources.push({ path, text, mode: match[1] === "100755" ? 0o700 : 0o600 });
  }
  return sources;
}

function patch(dir: string, original: File[], files: File[]) {
  // Never point a worker at the source repo's .git, hooks, filters or remotes.
  const tree = mkdtempSync(join(dir, "build-"));
  try {
    git(tree, "init", "--quiet", "--template=");
    function put(file: File) {
      const path = join(tree, file.path);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, file.text, { mode: file.mode ?? 0o600 });
    }
    for (const f of original) if (f.mode) put(f);
    git(tree, "add", "--all");
    for (const f of files) if (f.mode || f.text) put(f);
    git(tree, "add", "--intent-to-add", "--all");
    const text = git(tree, "diff", "--no-ext-diff", "--no-textconv", "--no-color");
    if (!text || text.length > 64000) throw invalid();
    return { tree, text };
  } catch (error) {
    rmSync(tree, { recursive: true, force: true });
    throw error;
  }
}

export function prepareBuild(dir: string, repo: string | undefined, value: unknown) {
  const scope = value as Build;
  if (!repo || !scope) throw invalid();
  const target = buildTarget(repo);
  if (target.base !== scope.base || target.root !== scope.root)
    throw new HttpError(409, "The project changed. Check the new starting point before trying again.");
  const original = snapshot(target, scope.paths);
  let current = original;
  const build: Build = { ...target, paths: scope.paths };
  return {
    build,
    files: () => current.map(({ path, text }) => ({ path, text })),
    apply(output: unknown, revision: boolean) {
      const result = output as { decision?: string; edits?: Edit[]; unresolved?: string };
      if (result?.decision === "pause") return result;
      if (result?.decision !== (revision ? "revised" : "draft") || !Array.isArray(result.edits) ||
          !result.edits.length || result.edits.length > 64 ||
          (revision && (typeof result.unresolved !== "string" || result.unresolved.length > 64000))) throw invalid();
      const files = current.map(f => ({ ...f }));
      for (const edit of result.edits) {
        const f = files.find(f => f.path === edit?.path);
        if (!f || typeof edit.before !== "string" || typeof edit.after !== "string" || edit.after.includes("\0") ||
            edit.after.length > limit || edit.before === edit.after) throw invalid();
        const at = f.text.indexOf(edit.before);
        if (at < 0 || at !== f.text.lastIndexOf(edit.before)) throw invalid();
        f.text = f.text.slice(0, at) + edit.after + f.text.slice(at + edit.before.length);
      }
      if (!files.some((f, i) => f.text !== current[i].text) ||
          files.reduce((n, f) => n + Buffer.byteLength(f.text), 0) > limit) throw invalid();
      const { tree, text } = patch(dir, original, files);
      current = files;
      return { decision: result.decision, text, unresolved: result.unresolved, worktree: tree };
    },
  };
}
