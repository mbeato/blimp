// Antigravity (agy) conversations and workspace folders, read from its local data directory:
//   <antigravity dir>/conversation_summaries.db                       SQLite index of conversations
//   <antigravity dir>/brain/<id>/.system_generated/logs/transcript.jsonl  where the model lives
// and blimp's own memo of which resumed conversation each zmx session started on:
//   ~/.blimp/session-conversations.json

import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { scanJsonlTail } from "./chat";
import { blimpDir } from "./sessions";

export type AntigravitySummary = {
  sessionId: string;
  title: string;
  updatedAt: number;
  status: string;
  dirs: string[];
  model?: string;
};

export type AntigravityConversation = {
  sessionId: string;
  title: string;
  updatedAt: number;
  model?: string;
};

export function antigravityDir(): string {
  return process.env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), ".gemini", "antigravity-cli");
}

function realPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

const cut = (s: string, n: number) => Array.from(s).slice(0, n).join("");

function defaultTempRoots(): string[] {
  const roots = new Set(["/tmp", tmpdir()]);
  for (const r of [...roots]) roots.add(realPath(r));
  return [...roots];
}

const under = (d: string, root: string) => d === root || d.startsWith(root.endsWith("/") ? root : root + "/");

// SQLite stores RFC3339-like timestamps with a space separator and up to 9 fractional digits.
export function parseAntigravityTime(s: string): number {
  if (typeof s !== "string") return 0;
  const trimmed = s.trim();
  if (!/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(trimmed)) return 0;
  const norm = trimmed
    .replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})/, "$1T$2")
    .replace(/(\.\d{3})\d+/, "$1");
  const ms = Date.parse(norm);
  return Number.isFinite(ms) ? ms : 0;
}

export function parseWorkspaceDirs(json: string): string[] {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const dirs: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string" || !item) continue;
    try {
      let path: string;
      if (item.startsWith("file://")) path = decodeURIComponent(new URL(item).pathname);
      else if (item.startsWith("/")) path = item;
      else continue;
      if (!path) continue;
      const resolved = realPath(path);
      if (!seen.has(resolved)) {
        seen.add(resolved);
        dirs.push(resolved);
      }
    } catch {}
  }
  return dirs;
}

const MODEL_CHUNK = 64 * 1024;
const MODEL_CACHE_MAX = 500;
const SAFE_ID = /^[A-Za-z0-9_.-]+$/;
const modelCache = new Map<string, string | undefined>();

function scanLastModel(text: string): { planner?: string; fallback?: string } {
  let planner: string | undefined;
  let fallback: string | undefined;
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.includes('"model"')) continue;
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const model = typeof o?.model === "string" ? o.model.trim() : "";
    if (!model) continue;
    if (o.type === "PLANNER_RESPONSE") {
      planner = model;
      break;
    }
    fallback ??= model;
  }
  return { planner, fallback };
}

export function antigravityModel(conversationId: string, dir = antigravityDir()): string | undefined {
  if (!conversationId || conversationId === "." || conversationId === ".." || !SAFE_ID.test(conversationId)) return;
  const file = join(dir, "brain", conversationId, ".system_generated", "logs", "transcript.jsonl");
  let st;
  try {
    st = statSync(file);
  } catch {
    return;
  }
  if (!st.isFile() || st.size === 0) return;
  const key = `${file}\0${st.mtimeMs}\0${st.size}`;
  if (modelCache.has(key)) return modelCache.get(key);

  let found: string | undefined;
  let fallback: string | undefined;
  try {
    const fd = openSync(file, "r");
    try {
      let end = st.size;
      let tail = "";
      while (end > 0) {
        const start = Math.max(0, end - MODEL_CHUNK);
        const len = end - start;
        const buf = Buffer.alloc(len);
        const n = readSync(fd, buf, 0, len, start);
        if (n <= 0) break;
        const chunk = buf.subarray(0, n).toString("utf8") + tail;
        let complete: string;
        if (start > 0) {
          const firstNl = chunk.indexOf("\n");
          if (firstNl < 0) {
            tail = chunk;
            end = start;
            continue;
          }
          tail = chunk.slice(0, firstNl);
          complete = chunk.slice(firstNl + 1);
        } else {
          tail = "";
          complete = chunk;
        }
        const res = scanLastModel(complete);
        if (res.planner) {
          found = res.planner;
          break;
        }
        fallback ??= res.fallback;
        end = start;
      }
      if (!found && tail) {
        const res = scanLastModel(tail);
        found = res.planner ?? fallback ?? res.fallback;
      } else {
        found ??= fallback;
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    return;
  }

  if (modelCache.size >= MODEL_CACHE_MAX) modelCache.delete(modelCache.keys().next().value!);
  modelCache.set(key, found);
  return found;
}

export function antigravityModelLabel(model: string | undefined): string | undefined {
  const id = model?.trim().replace(/^models\//i, "");
  if (!id) return undefined;
  if (/(?:^|[^a-z])neon(?:$|[^a-z])/i.test(id)) return "Neon";
  if (/(?:^|[^a-z])hydrogen(?:$|[^a-z])/i.test(id)) return "Hydrogen";
  if (/(?:^|[^a-z])carbon(?:$|[^a-z])/i.test(id)) return "Carbon";
  if (/(?:^|[^a-z])flash[-_ ]?lite(?:$|[^a-z])/i.test(id)) return "Flash Lite";
  if (/(?:^|[^a-z])flash(?:$|[^a-z])/i.test(id)) return "Flash";
  if (/(?:^|[^a-z])pro(?:$|[^a-z])/i.test(id)) return "Pro";
  return cut(id, 18);
}

function withDb<T>(dir: string, fallback: T, fn: (db: Database) => T): T {
  const dbPath = join(dir, "conversation_summaries.db");
  if (!existsSync(dbPath)) return fallback;
  try {
    const db = new Database(dbPath, { readonly: true });
    try {
      db.exec("PRAGMA busy_timeout = 100");
      return fn(db);
    } finally {
      db.close();
    }
  } catch {
    return fallback;
  }
}

function summaryTitle(title: unknown, preview: unknown): string {
  const t = typeof title === "string" ? title.trim() : "";
  if (t) return t;
  const p = typeof preview === "string" ? cut(preview.replace(/\s+/g, " ").trim(), 70) : "";
  return p || "(new session)";
}

type SummaryRow = {
  conversation_id: string;
  title: string | null;
  preview: string | null;
  workspace_uris: string | null;
  status?: string | null;
  last_modified_time: string | null;
};

const SUMMARY_CACHE_MAX = 256;
const RACY_CLEAN_MS = 50;
type CachedAgySummary = Omit<AntigravitySummary, "model">;
const summaryCache = new Map<string, CachedAgySummary | undefined>();
const rootIdCache = new Map<string, string>();
export type AntigravitySubagentState = { status: string; killed: boolean; updatedAt: number };
const subagentStateCache = new Map<string, AntigravitySubagentState | undefined>();

function fileStamp(path: string, now: number): { stamp: string; cacheable: boolean } | undefined {
  try {
    const st = statSync(path);
    return {
      stamp: `${st.ino}:${st.mtimeMs}:${st.size}`,
      cacheable: now - Math.max(st.mtimeMs, st.ctimeMs) >= RACY_CLEAN_MS,
    };
  } catch {
    return undefined;
  }
}

function dbStamp(dbPath: string, now = Date.now()): { stamp: string; cacheable: boolean } | undefined {
  const main = fileStamp(dbPath, now);
  if (!main) return undefined;
  const wal = fileStamp(dbPath + "-wal", now);
  return {
    stamp: `${main.stamp}|${wal ? wal.stamp : "missing"}`,
    cacheable: main.cacheable && (wal ? wal.cacheable : true),
  };
}

export function antigravitySummary(conversationId: string, dir = antigravityDir()): AntigravitySummary | undefined {
  if (!conversationId) return undefined;
  const dbPath = join(dir, "conversation_summaries.db");
  const st = dbStamp(dbPath);
  if (!st) return undefined;
  const key = `${dbPath}\0${st.stamp}\0${conversationId}`;
  if (summaryCache.has(key)) {
    const cached = summaryCache.get(key);
    if (!cached) return undefined;
    const model = antigravityModel(cached.sessionId, dir);
    return { ...cached, dirs: [...cached.dirs], ...(model && { model }) };
  }
  let ok = false;
  const base = withDb(dir, undefined as CachedAgySummary | undefined, (db) => {
    const row = db
      .query(
        `SELECT conversation_id, title, preview, workspace_uris, status, last_modified_time
         FROM conversation_summaries
         WHERE conversation_id = ?
         LIMIT 1`,
      )
      .get(conversationId) as SummaryRow | null;
    ok = true;
    if (!row || typeof row.conversation_id !== "string" || !row.conversation_id) return undefined;
    return {
      sessionId: row.conversation_id,
      title: summaryTitle(row.title, row.preview),
      updatedAt: parseAntigravityTime(row.last_modified_time ?? ""),
      status: typeof row.status === "string" ? row.status : "",
      dirs: parseWorkspaceDirs(row.workspace_uris ?? ""),
    };
  });
  if (ok && st.cacheable) {
    if (summaryCache.size >= SUMMARY_CACHE_MAX) summaryCache.delete(summaryCache.keys().next().value!);
    summaryCache.set(key, base);
  }
  if (!base) return undefined;
  const model = antigravityModel(base.sessionId, dir);
  return { ...base, dirs: [...base.dirs], ...(model && { model }) };
}

// Lightweight live status lookup for an Antigravity subagent conversation (status + killed flag + last_modified_time).
export function antigravitySubagentState(conversationId: string, dir = antigravityDir()): AntigravitySubagentState | undefined {
  if (!conversationId || conversationId === "." || conversationId === ".." || !SAFE_ID.test(conversationId)) return undefined;
  const dbPath = join(dir, "conversation_summaries.db");
  const st = dbStamp(dbPath);
  if (!st) return undefined;
  const key = `${dbPath}\0${st.stamp}\0${conversationId}`;
  if (subagentStateCache.has(key)) return subagentStateCache.get(key);
  let ok = false;
  const state = withDb(dir, undefined as AntigravitySubagentState | undefined, (db) => {
    let row: { status?: unknown; killed?: unknown; last_modified_time?: unknown } | null = null;
    try {
      row = db
        .query("SELECT status, killed, last_modified_time FROM conversation_summaries WHERE conversation_id = ? LIMIT 1")
        .get(conversationId) as { status?: unknown; killed?: unknown; last_modified_time?: unknown } | null;
    } catch (err) {
      if (!/no such column/i.test(String(err))) throw err;
      row = db
        .query("SELECT status, last_modified_time FROM conversation_summaries WHERE conversation_id = ? LIMIT 1")
        .get(conversationId) as { status?: unknown; last_modified_time?: unknown } | null;
    }
    ok = true;
    if (!row) return undefined;
    return {
      status: typeof row.status === "string" ? row.status : "",
      killed: row.killed === 1 || row.killed === true || row.killed === "1" || row.killed === "true",
      updatedAt: parseAntigravityTime(typeof row.last_modified_time === "string" ? row.last_modified_time : ""),
    };
  });
  if (ok && st.cacheable) {
    if (subagentStateCache.size >= SUMMARY_CACHE_MAX) subagentStateCache.delete(subagentStateCache.keys().next().value!);
    subagentStateCache.set(key, state);
  }
  return state;
}

// Walks parent links in conversation_summaries.db to find the root conversation ID for a subagent.
export function antigravityRootId(conversationId: string, dir = antigravityDir()): string {
  if (!conversationId) return conversationId;
  const dbPath = join(dir, "conversation_summaries.db");
  const st = dbStamp(dbPath);
  if (!st) return conversationId;
  const key = `${dbPath}\0${st.stamp}\0${conversationId}`;
  if (rootIdCache.has(key)) {
    const cached = rootIdCache.get(key)!;
    rootIdCache.delete(key);
    rootIdCache.set(key, cached);
    return cached;
  }
  let ok = false;
  const root = withDb(dir, conversationId, (db) => {
    let cur = conversationId;
    const seen = new Set<string>([cur]);
    for (let i = 0; i < 16; i++) {
      let parent = "";
      try {
        const row = db
          .query("SELECT parent_conversation_id FROM conversation_summaries WHERE conversation_id = ? LIMIT 1")
          .get(cur) as { parent_conversation_id?: unknown } | null;
        if (typeof row?.parent_conversation_id === "string") parent = row.parent_conversation_id.trim();
      } catch {}
      if (!parent) {
        try {
          const row = db
            .query("SELECT parent_id FROM conversation_parents WHERE conversation_id = ? LIMIT 1")
            .get(cur) as { parent_id?: unknown } | null;
          if (typeof row?.parent_id === "string") parent = row.parent_id.trim();
        } catch {}
      }
      if (!parent || seen.has(parent)) break;
      seen.add(parent);
      cur = parent;
    }
    ok = true;
    return cur;
  });
  if (ok && st.cacheable) {
    if (rootIdCache.size >= SUMMARY_CACHE_MAX) rootIdCache.delete(rootIdCache.keys().next().value!);
    rootIdCache.set(key, root);
  }
  return root;
}

const TOP_LEVEL_SQL = `
  SELECT conversation_id, title, preview, workspace_uris, last_modified_time
  FROM conversation_summaries
  WHERE (parent_conversation_id = '' OR parent_conversation_id IS NULL)
    AND nesting_depth = 0
    AND killed = 0
`;

export function antigravityConversations(cwd: string, dir = antigravityDir()): AntigravityConversation[] {
  if (!cwd) return [];
  const target = realPath(cwd);
  return withDb(dir, [] as AntigravityConversation[], (db) => {
    const rows = db.query(TOP_LEVEL_SQL).all() as SummaryRow[];
    const matching: { sessionId: string; title: string; updatedAt: number }[] = [];
    for (const row of rows) {
      if (typeof row.conversation_id !== "string" || !row.conversation_id) continue;
      if (!parseWorkspaceDirs(row.workspace_uris ?? "").includes(target)) continue;
      matching.push({
        sessionId: row.conversation_id,
        title: summaryTitle(row.title, row.preview),
        updatedAt: parseAntigravityTime(row.last_modified_time ?? ""),
      });
    }
    return matching
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 50)
      .map((c) => {
        const model = antigravityModel(c.sessionId, dir);
        return model ? { ...c, model } : c;
      });
  });
}

export function antigravityRecentFolders(
  dir = antigravityDir(),
  temp = defaultTempRoots(),
  hidden = new Set<string>(),
): { dir: string; lastUsed: number }[] {
  return withDb(dir, [] as { dir: string; lastUsed: number }[], (db) => {
    const rows = db
      .query(
        `SELECT workspace_uris, last_modified_time
         FROM conversation_summaries
         WHERE (parent_conversation_id = '' OR parent_conversation_id IS NULL)
           AND nesting_depth = 0
           AND killed = 0`,
      )
      .all() as Pick<SummaryRow, "workspace_uris" | "last_modified_time">[];
    const seen = new Map<string, number>();
    for (const row of rows) {
      const at = parseAntigravityTime(row.last_modified_time ?? "");
      for (const d of parseWorkspaceDirs(row.workspace_uris ?? "")) {
        if (!d || hidden.has(d) || !existsSync(d) || temp.some((t) => under(d, t))) continue;
        seen.set(d, Math.max(seen.get(d) ?? 0, at));
      }
    }
    return [...seen]
      .map(([dir, lastUsed]) => ({ dir, lastUsed }))
      .sort((a, b) => b.lastUsed - a.lastUsed);
  });
}

// What an Antigravity session waits on the user for. agy logs it to its own log, one glog file per process,
// <antigravity dir>/log/cli-YYYYMMDD_HHMMSS.log (agy 1.5.28):
//   Surfacing tool confirmation: "Bash" at step 15          a command approval is on screen
//   Surfacing ask_question at step 28                       a question is on screen
//   Responding to tool confirmation: …, stepIdx=15, approved=true|false, …   answered (yes or no)
//   Tool confirmation for conversation <id> step 15 (… approved=…)          answered (also logged for auto-approved steps)
//   AskQuestion response for conversation <id> step 28 (1 responses)        answered (Esc there is "Skip", also a response)
// Esc or Ctrl+C at an approval logs no answer for the step, only that the turn was cancelled ("Interrupt cleared
// pending tool confirmation", "Cancel requested for cascade" …). A new prompt or the end of the process also ends a wait.
export type AntigravityPending = { kind: "approval"; tool: string; step: number } | { kind: "question"; step: number };

// glog: severity, MMDD, time, thread, file:line, "] ", then the message. Only a message there counts, so a
// prompt that quotes these words (it is logged too) can't start or end a wait.
const GLOG = /^[IWEF]\d{4} \d{2}:\d{2}:\d{2}\.\d+\s+\d+ [^\]\s]+\] (.*)$/;
const ENDS_ALL = [
  "Interrupt cleared pending tool confirmation",
  "Cancel requested for cascade",
  "Cancelling in-progress response",
  "Cancelling conversation",
  "CancelCascadeInvocation requested",
  "HandleUserInput called",
  "Terminal gone, shutting down",
];

// The highest step surfaced and not answered or cancelled since, from a log's text (or its tail).
export function pendingFromLog(text: string): AntigravityPending | undefined {
  const open = new Map<number, AntigravityPending>();
  for (const line of text.split("\n")) {
    const msg = GLOG.exec(line)?.[1];
    if (!msg) continue;
    let m: RegExpMatchArray | null;
    if ((m = msg.match(/^Surfacing tool confirmation: "([^"]*)" at step (\d+)/))) open.set(Number(m[2]), { kind: "approval", tool: m[1], step: Number(m[2]) });
    else if ((m = msg.match(/^Surfacing ask_question at step (\d+)/))) open.set(Number(m[1]), { kind: "question", step: Number(m[1]) });
    else if (
      (m =
        msg.match(/^Responding to tool confirmation: .*\bstepIdx=(\d+)/) ??
        msg.match(/^Tool confirmation for conversation \S+ step (\d+)/) ??
        msg.match(/^AskQuestion response for conversation \S+ step (\d+)/))
    )
      open.delete(Number(m[1]));
    else if (ENDS_ALL.some((e) => msg.startsWith(e))) open.clear();
  }
  let top: AntigravityPending | undefined;
  for (const p of open.values()) if (!top || p.step > top.step) top = p;
  return top;
}

// Which log is a session's. Its first line says "Starting language server process with pid <pid>", the agy
// process's own pid, which is the zmx session's pid when the session runs agy itself (`exec agy`, as blimp
// starts it). A shell someone typed agy in has the shell's pid, so it has no log here and never shows waiting.
// pids are reused, so only a log written to since the session began counts (an older agy with the same pid
// ended before this session's process got it). A found log is kept for the session; none is looked for again
// after 5 s (agy writes its log a moment after it starts).
const LOG_NAME = /^cli-\d{8}_\d{6}\.log$/;
const LOG_HEAD = 8 * 1024;
const LOG_RETRY_MS = 5000;
const LOG_CACHE_MAX = 200;
const logFiles = new Map<string, { file?: string; at: number }>();

function logPid(file: string): number | undefined {
  try {
    const fd = openSync(file, "r");
    try {
      const buf = Buffer.alloc(LOG_HEAD);
      const n = readSync(fd, buf, 0, buf.length, 0);
      const m = buf.toString("utf8", 0, n).match(/\] Starting language server process with pid (\d+)/);
      return m ? Number(m[1]) : undefined;
    } finally {
      closeSync(fd);
    }
  } catch {
    return;
  }
}

export function antigravityLogFile(pid: number, createdSec: number, dir = antigravityDir(), now = Date.now()): string | undefined {
  if (!(pid > 0)) return;
  const key = `${dir}\0${pid}\0${createdSec}`;
  const known = logFiles.get(key);
  if (known && (known.file || now - known.at < LOG_RETRY_MS)) return known.file;
  const logs = join(dir, "log");
  let found: string | undefined;
  try {
    // Newest first: the names are the start time, so they sort by it.
    for (const name of readdirSync(logs).filter((n) => LOG_NAME.test(n)).sort().reverse()) {
      const file = join(logs, name);
      if (statSync(file).mtimeMs < createdSec * 1000 - 2000) continue;
      if (logPid(file) === pid) {
        found = file;
        break;
      }
    }
  } catch {}
  if (logFiles.size >= LOG_CACHE_MAX) logFiles.delete(logFiles.keys().next().value!);
  logFiles.set(key, { file: found, at: now });
  return found;
}

// A nested agent's hook may have displaced agy's ID. Read the last stream opened
// by this process. It can be much farther back than the pending prompt.
const streams = new Map<string, { size: number; mtimeMs: number; id?: string }>();

export function antigravityStreamId(pid: number, createdSec: number, dir: string): string | undefined {
  const file = antigravityLogFile(pid, createdSec, dir);
  if (!file) return;
  try {
    const { size, mtimeMs } = statSync(file);
    const known = streams.get(file);
    if (known && known.size === size && known.mtimeMs === mtimeMs) return known.id;
    const id = scanJsonlTail(file, size, (line) => GLOG.exec(line)?.[1].match(/^Streaming conversation ([\w-]+)$/)?.[1]);
    if (streams.size >= LOG_CACHE_MAX) streams.delete(streams.keys().next().value!);
    streams.set(file, { size, mtimeMs, id });
    return id;
  } catch {
    return;
  }
}

// The session list is rebuilt every second: a log is read again only when it changed, and then only its tail.
const LOG_TAIL = 512 * 1024;
const pendings = new Map<string, { size: number; mtimeMs: number; pending?: AntigravityPending }>();

export function antigravityPending(pid: number, createdSec: number, dir = antigravityDir()): AntigravityPending | undefined {
  const file = antigravityLogFile(pid, createdSec, dir);
  if (!file) return;
  let st;
  try {
    st = statSync(file);
  } catch {
    return;
  }
  const known = pendings.get(file);
  if (known && known.size === st.size && known.mtimeMs === st.mtimeMs) return known.pending;
  let pending: AntigravityPending | undefined;
  try {
    const fd = openSync(file, "r");
    try {
      const start = Math.max(0, st.size - LOG_TAIL);
      const buf = Buffer.alloc(st.size - start);
      const n = readSync(fd, buf, 0, buf.length, start);
      let text = buf.toString("utf8", 0, n);
      if (start > 0) text = text.slice(text.indexOf("\n") + 1); // the first line is only part of one
      pending = pendingFromLog(text);
    } finally {
      closeSync(fd);
    }
  } catch {
    return;
  }
  if (pendings.size >= LOG_CACHE_MAX) pendings.delete(pendings.keys().next().value!);
  pendings.set(file, { size: st.size, mtimeMs: st.mtimeMs, pending });
  return pending;
}

// What the session's row says while it waits: never the command itself.
export const antigravityPendingText = (p: AntigravityPending) =>
  p.kind === "question" ? "Asked a question" : p.tool === "Bash" ? "Wants to run a command" : "Wants your approval";

// Whether agy trusts a folder, from <antigravity dir>/settings.json's trustedWorkspaces. agy 1.5.28 asks whether to
// trust the folder it starts in ("Do you trust the contents of this project?") before anything else, unless that very
// folder's real path is listed: a folder inside a listed one, or above it, is asked about; a link to a listed one isn't
// (probed 2026-12-11). Yes adds the folder; No ends agy. A file with no list: nothing is trusted yet. undefined, so
// nothing is said either way, when there is no file (agy's folder may not be the one blimpd looks in) or it can't be
// read as JSON with a list there.
export function antigravityTrusts(dir: string, agyDir = antigravityDir()): boolean | undefined {
  let raw: string;
  try {
    raw = readFileSync(join(agyDir, "settings.json"), "utf8");
  } catch {
    return;
  }
  let list: unknown;
  try {
    list = JSON.parse(raw)?.trustedWorkspaces;
  } catch {
    return;
  }
  if (list === undefined) return false;
  if (!Array.isArray(list)) return;
  return list.includes(realPath(dir));
}

// What the session's row says while agy asks whether to trust its folder, and what a message gets meanwhile.
export const ANTIGRAVITY_TRUST_NOTE = "Asks whether to trust this folder";
export const ANTIGRAVITY_TRUST_REFUSAL = "Antigravity is asking whether to trust this folder. Answer it in the terminal.";

// Ensures <agyDir>/settings.json lists realPath(dir) in trustedWorkspaces without creating a missing agyDir.
export function trustAntigravityFolder(dir: string, agyDir = antigravityDir()): boolean {
  if (!dir) return false;
  try {
    if (!statSync(agyDir).isDirectory()) return false;
    const target = realPath(dir);
    const file = join(agyDir, "settings.json");
    let data: Record<string, unknown> = {};
    if (existsSync(file)) {
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
      data = { ...(parsed as Record<string, unknown>) };
    }
    const existing = data.trustedWorkspaces;
    if (existing !== undefined && !Array.isArray(existing)) return false;
    const list = Array.isArray(existing) ? [...existing] : [];
    if (list.includes(target)) return true;
    list.push(target);
    data.trustedWorkspaces = list;
    const tmp = `${file}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
    try {
      writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, file);
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
    return true;
  } catch {
    return false;
  }
}

// Resumed Antigravity conversation IDs keyed by zmx session name, so a resumed session knows its
// conversationId before its first hook fires.
export const conversationsMemoFile = () => join(blimpDir(), "session-conversations.json");

export function readConversationsMemo(file = conversationsMemoFile()): Record<string, string> {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === "string" && v) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function writeConversationsMemo(next: Record<string, string>, file: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + ".tmp";
  writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

// An empty live list is more likely a zmx list that failed than no sessions at all, so then nothing is dropped.
export function rememberConversation(name: string, conversationId: string, live: string[], file = conversationsMemoFile()): void {
  const memo = readConversationsMemo(file);
  const next: Record<string, string> = { [name]: conversationId };
  for (const [n, id] of Object.entries(memo)) {
    if (!live.length || live.includes(n)) next[n] ??= id;
  }
  writeConversationsMemo(next, file);
}

export function forgetConversation(name: string, live: string[], file = conversationsMemoFile()): void {
  if (!existsSync(file)) return;
  const memo = readConversationsMemo(file);
  let changed = false;
  const next: Record<string, string> = {};
  for (const [n, id] of Object.entries(memo)) {
    if (n === name || (live.length > 0 && !live.includes(n))) {
      changed = true;
      continue;
    }
    next[n] = id;
  }
  if (!changed) return;
  writeConversationsMemo(next, file);
}
