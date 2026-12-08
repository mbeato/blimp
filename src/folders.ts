// For "New session in…": the folders you used Claude in (not scratch ones in a temporary folder, nor ones only a
// script ran it in), and the conversations /resume would offer there.
// Both read Claude's transcript folders, <claude dir>/projects/<folder name>/<sessionId>.jsonl.

import { closeSync, existsSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { shownNames } from "./names";
import { shownNote, shownNotes } from "./notes";
import type { Opened } from "./opened";
import { isUnread, readSeen } from "./seen";
import { claudeDir, pickTitle, realDir, transcriptTitles, worktreeOwner } from "./sessions";

function transcripts(folder: string): { file: string; mtime: number }[] {
  let names: string[];
  try {
    names = readdirSync(folder).filter((n) => n.endsWith(".jsonl"));
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    try {
      out.push({ file: join(folder, n), mtime: Math.floor(statSync(join(folder, n)).mtimeMs) });
    } catch {}
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

// Calls pick on each of a transcript's lines from the start until it returns something. Lines can be huge
// (pasted images), so it reads in chunks, 8 MB at most.
function scanLines<T>(file: string, pick: (line: string) => T | undefined | "stop"): T | undefined {
  const fd = openSync(file, "r");
  try {
    let pending = "";
    let pos = 0;
    const buf = Buffer.alloc(64 * 1024);
    const utf8 = new StringDecoder("utf8"); // a chunk can end inside a character
    for (;;) {
      const n = pos < 8 << 20 ? readSync(fd, buf, 0, buf.length, pos) : 0;
      pos += n;
      pending += utf8.write(buf.subarray(0, n));
      const parts = pending.split("\n");
      pending = n ? parts.pop()! : "";
      for (const line of parts) {
        const v = pick(line);
        if (v === "stop") return;
        if (v !== undefined) return v;
      }
      if (!n) return;
    }
  } finally {
    closeSync(fd);
  }
}

// The first "cwd" in a transcript's first lines, and whether a script started the conversation (claude -p, the
// SDK: "entrypoint" is "sdk-cli" there, "cli" when a person did).
function firstStart(file: string, maxLines = 50): { cwd: string; scripted: boolean } | undefined {
  let lines = 0;
  return scanLines(file, (line) => {
    if (++lines > maxLines) return "stop";
    if (!line.includes('"cwd"')) return;
    try {
      const o = JSON.parse(line);
      if (typeof o.cwd === "string" && o.cwd) return { cwd: o.cwd, scripted: typeof o.entrypoint === "string" && o.entrypoint.startsWith("sdk-") };
    } catch {}
  });
}

export const firstCwd = (file: string, maxLines = 50): string | undefined => firstStart(file, maxLines)?.cwd;

// The system's temporary folders: a folder in one is scratch (a test's, a helper agent's), not a project.
export function tempRoots(): string[] {
  const roots = new Set(["/tmp", tmpdir()]);
  for (const r of [...roots]) {
    try {
      roots.add(realpathSync(r));
    } catch {}
  }
  return [...roots];
}

const under = (d: string, root: string) => d === root || d.startsWith(root.endsWith("/") ? root : root + "/");

// hidden: the projects you hid from the phone's strip (hidden.ts), left out before the list is cut to 30.
// opened: the folders you opened from the phone's folder browser (opened.ts), from when you opened them, even in a
// temporary folder (you picked them), so one is listed before Claude has run there.
export function recentFolders(
  dir = claudeDir(),
  temp = tempRoots(),
  hidden = new Set<string>(),
  opened: Opened[] = [],
): { dir: string; lastUsed: number }[] {
  const projects = join(dir, "projects");
  let folders: string[];
  try {
    folders = readdirSync(projects);
  } catch {
    folders = []; // no transcripts yet: the opened folders still count
  }
  const seen = new Map<string, number>();
  for (const f of folders) {
    const all = transcripts(join(projects, f));
    if (!all.length) continue;
    const start = (file: string) => {
      try {
        return firstStart(file);
      } catch {}
    };
    const newest = start(all[0].file);
    // A worktree Claude made counts as the folder it's in: an ended worker isn't a project of its own.
    const cwd = newest?.cwd && (worktreeOwner(newest.cwd) ?? newest.cwd);
    if (!cwd || hidden.has(cwd) || !existsSync(cwd) || temp.some((t) => under(cwd, t))) continue;
    // The newest conversation a person started. A folder where only scripts ran Claude (a benchmark's
    // claude -p in a folder per run) isn't a project, and a script's run doesn't move a project up.
    const mine = newest.scripted ? all.slice(1).find((t) => start(t.file)?.scripted === false) : all[0];
    if (!mine) continue;
    seen.set(cwd, Math.max(seen.get(cwd) ?? 0, mine.mtime));
  }
  for (const o of opened) {
    if (hidden.has(o.dir) || !existsSync(o.dir)) continue;
    seen.set(o.dir, Math.max(seen.get(o.dir) ?? 0, o.at));
  }
  return [...seen]
    .map(([dir, lastUsed]) => ({ dir, lastUsed }))
    .sort((a, b) => b.lastUsed - a.lastUsed)
    .slice(0, 30);
}

// Claude names a folder's transcript folder after its path, every non-alphanumeric char turned into "-".
export const projectFolderName = (dir: string) => dir.replace(/[^A-Za-z0-9]/g, "-");

// Claude names the folder after the real path, so /home/u/x (with /home/u a symlink) has to be resolved first.
// blimp's name for one (names.ts) comes after your /rename, as in the session list.
export function conversations(cwd: string, dir = claudeDir(), names = shownNames(), seen = readSeen(), notes = shownNotes()) {
  return transcripts(join(dir, "projects", projectFolderName(realDir(cwd))))
    .slice(0, 50)
    .map(({ file, mtime }) => {
      const sessionId = basename(file, ".jsonl");
      const scan = transcriptTitles(file);
      return { sessionId, title: pickTitle(scan, names[sessionId]?.name), updatedAt: mtime, unread: isUnread(seen, sessionId, scan?.replied), note: shownNote(notes[sessionId]) };
    });
}

// The model a conversation started on: its first main-thread request or reply (side tasks run on other
// models). The first, not the last: a GLM conversation resumed in Claude Code by mistake goes on in Claude's
// models after that. undefined when there's no transcript or no model in its first 8 MB.
export function firstModel(file: string): string | undefined {
  try {
    return scanLines(file, (line) => {
      if (!line.includes('"model"')) return;
      try {
        const o = JSON.parse(line);
        const model =
          o.type === "assistant" && !o.isSidechain ? o.message?.model : o.type === "api-request" && o.querySource === "repl_main_thread" ? o.params?.model : undefined;
        if (typeof model === "string" && model && model !== "<synthetic>") return model;
      } catch {}
    });
  } catch {}
}

// Which kind resumes a conversation: Claude Code on GLM if it started on a GLM model (or the model blimp's
// GLM kind is set to), else Claude Code. Without this, Resume on a GLM conversation went on in Claude's models.
export function resumedKind(cwd: string, sessionId: string, dir = claudeDir(), glm: { model?: string; fast?: string } = {}): string {
  const model = firstModel(join(dir, "projects", projectFolderName(realDir(cwd)), `${sessionId}.jsonl`));
  if (!model) return "claude";
  return /^glm/i.test(model) || model === glm.model || model === glm.fast ? "claude-glm" : "claude";
}
