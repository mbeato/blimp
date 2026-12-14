// Workers: Claude Code sessions blimpd starts to build one thing on their own, each in its own git worktree,
// under a fixed profile blimpd writes itself (<socket dir>/worker-settings.json, given with --settings). The
// profile is a deny list on top of the user's own settings (their hooks still run): no push, tag, merge or
// release, no blimpd command, no reading keys and saved logins, no changes to blimp's folder. In auto mode the
// session asks nothing else before it edits or runs a command.
//
// The honest limit: every session runs as the same Unix user as blimpd and the user's other sessions, so these
// rules are guard rails Claude Code keeps, not walls. A command that gets around them (a script that pushes)
// isn't stopped by the system. The Bash sandbox and a key per session come later.

import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { SECRET_FILES } from "./assistant";
import { selfCommand } from "./browser/mcp";
import { HttpError } from "./files";
import { blimpDir, realDir, sessionExists, zmxOutput } from "./sessions";
import { readRoot } from "./work";

// cmd: this blimpd, as a session runs it. Its commands are denied under the bare name (blimpd on PATH) and
// under that command, since Claude matches the text it runs (as assistantSettings does). Each rule on a file in
// the home folder (~/…) is there from the filesystem root too (//<path>, Claude Code's syntax), by the home's
// path and its real path: sessions run with real paths, and a home folder can be a link (/home/u to /Users/u).
export function workerSettings(cmd: string, home = homedir()) {
  const homes = [...new Set([home, realDir(home)])];
  const fromRoot = (rules: string[]) =>
    rules.flatMap((r) => {
      const m = r.match(/^(Read|Edit|Write)\(~\/(.*)\)$/);
      return m ? [r, ...homes.map((h) => `${m[1]}(/${h}/${m[2]})`)] : [r];
    });
  return {
    permissions: {
      deny: [
        "Bash(git push:*)",
        "Bash(git tag:*)",
        "Bash(gh pr merge:*)",
        "Bash(gh release:*)",
        ...new Set(["Bash(blimpd:*)", `Bash(${cmd}:*)`]),
        ...fromRoot([...SECRET_FILES, "Read(~/.blimp/**)", "Read(~/.config/gh/**)", "Read(~/.gnupg/**)", "Edit(~/.blimp/**)", "Write(~/.blimp/**)"]),
      ],
    },
  };
}

export const workerSettingsPath = () => join(blimpDir(), "worker-settings.json");

// Written when blimpd starts and again before each worker starts, so a changed or deleted file is put back.
export function writeWorkerSettings(
  file = workerSettingsPath(),
  cmd = selfCommand().join(" "),
  home = homedir(),
) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(tmp, JSON.stringify(workerSettings(cmd, home), null, 2) + "\n", { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

// POST /sessions' worktree and worker (real: its folder, as guard gave it; k: the kind it starts). git runs here,
// once, for a start: never while the session list is built.
export async function checkWorker(real: string, k: string, resume: unknown, prompt: unknown, worktree: unknown, worker: unknown) {
  if (worktree === undefined && !worker) return;
  if (worktree !== undefined && k !== "claude") throw new HttpError(400, "only Claude Code takes a worktree");
  if (worker && k !== "claude") throw new HttpError(400, "only Claude Code can be a worker");
  if (resume && worktree !== undefined) throw new HttpError(400, "a resumed conversation can't move to a new worktree");
  if (resume && worker) throw new HttpError(400, "a resumed conversation can't become a worker");
  const root = await readRoot(real);
  if (typeof worktree === "string") {
    if (!root || root.worktree || realDir(root.root) !== real) throw new HttpError(400, `a worktree is made from a repo's top folder, and ${real} isn't one`);
    if (existsSync(join(real, ".claude", "worktrees", worktree))) throw new HttpError(409, `a worktree named ${worktree} is already there`);
  }
  if (worker && prompt === undefined) throw new HttpError(400, "a worker needs a first message: its brief");
  if (worker && worktree === undefined && !root?.worktree) throw new HttpError(400, "a worker needs its own worktree: give worktree, or start it in one");
}

// After a start with a worktree, POST /sessions waits for Claude to make it (folder), polling every 100 ms
// for up to `wait` ms. Claude Code refuses some folders and ends within two seconds: one whose trust question
// was never accepted, and (checked with 2.1.339) a repo under a trusted home folder too. Its rule isn't
// modelled here; this sees what it did. The folder there: started. The session (name) gone first: 409, with
// Claude's own error line in place of the first sentence when a read of its screen caught one. Neither by
// the end: started, since a big checkout takes time.
export async function awaitWorktree(folder: string, name: string, wait = 5000, alive = sessionExists, screen = (n: string) => zmxOutput("history", n)) {
  let said: string | undefined;
  for (const end = Date.now() + wait; Date.now() < end; await Bun.sleep(100)) {
    if (existsSync(folder)) return;
    const text = await screen(name).catch(() => "");
    said = text.split("\n").map((l) => l.trim()).find((l) => l.startsWith("Error creating worktree:")) ?? said;
    if (!(await alive(name)) && !existsSync(folder))
      throw new HttpError(409, `${said ?? "Claude ended at once and made no worktree."} If no session was ever opened in that folder, open one there and accept its trust question, then start again.`);
  }
}

// Which sessions are workers, by zmx name, and when each started (ms): <socket dir>/workers.json. Written before
// the session is listed, as its kind is (rememberKind in sessions.ts); an entry is only believed for a session
// that started about when it was written, since zmx names are used again.
export const workersFile = () => join(blimpDir(), "workers.json");

export type Workers = Record<string, { at: number }>;

export function readWorkers(file = workersFile()): Workers {
  let memo: any;
  try {
    memo = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return {};
  }
  const out: Workers = {};
  for (const [n, w] of Object.entries(memo && typeof memo === "object" ? memo : {})) if (typeof (w as any)?.at === "number") out[n] = { at: (w as any).at };
  return out;
}

// Whether session `name`, started at `created` (zmx's, in seconds), is a worker: its entry was written as it
// started (up to 30 s before zmx's start, so a slow start keeps it), not for an earlier session with the same name.
export const isWorker = (all: Workers, name: string, created: number) => !!all[name] && all[name].at >= created * 1000 - 30_000;

// An empty live list is more likely a zmx list that failed than no sessions at all, so then nothing is dropped.
export function rememberWorker(name: string, live: string[], at = Date.now(), file = workersFile()) {
  const next: Workers = { [name]: { at } };
  for (const [n, w] of Object.entries(readWorkers(file))) if (!live.length || live.includes(n)) next[n] ??= w;
  writeFileSync(file + ".tmp", JSON.stringify(next), { mode: 0o600 });
  chmodSync(file + ".tmp", 0o600);
  renameSync(file + ".tmp", file);
}

// Claude Code's flags for a session: its own worktree (Claude makes <folder>/.claude/worktrees/<name> on the
// branch worktree-<name>), and the worker profile in auto mode.
export function workerArgs(o: { worker?: boolean; worktree?: string }): string[] {
  return [...(o.worktree ? ["--worktree", o.worktree] : []), ...(o.worker ? ["--permission-mode", "auto", "--settings", workerSettingsPath()] : [])];
}
