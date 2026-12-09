// Antigravity (agy) conversations and workspace folders, read from its local data directory:
//   <antigravity dir>/conversation_summaries.db                       SQLite index of conversations
//   <antigravity dir>/brain/<id>/.system_generated/logs/transcript.jsonl  where the model lives
// and blimp's own memo of which resumed conversation each zmx session started on:
//   ~/.blimp/session-conversations.json

import { Database } from "bun:sqlite";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

function scanModel(text: string): string | undefined {
  let fallback: string | undefined;
  for (const line of text.split("\n")) {
    if (!line.includes('"model"')) continue;
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const model = typeof o?.model === "string" ? o.model.trim() : "";
    if (!model) continue;
    if (o.type === "PLANNER_RESPONSE") return model;
    fallback ??= model;
  }
  return fallback;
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
  try {
    const fd = openSync(file, "r");
    try {
      const buf = Buffer.alloc(Math.min(MODEL_CHUNK, st.size));
      const n = readSync(fd, buf, 0, buf.length, 0);
      if (n > 0) found = scanModel(buf.subarray(0, n).toString("utf8"));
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

export function antigravitySummary(conversationId: string, dir = antigravityDir()): AntigravitySummary | undefined {
  if (!conversationId) return undefined;
  return withDb(dir, undefined as AntigravitySummary | undefined, (db) => {
    const row = db
      .query(
        `SELECT conversation_id, title, preview, workspace_uris, status, last_modified_time
         FROM conversation_summaries
         WHERE conversation_id = ?
         LIMIT 1`,
      )
      .get(conversationId) as SummaryRow | null;
    if (!row || typeof row.conversation_id !== "string" || !row.conversation_id) return undefined;
    const model = antigravityModel(row.conversation_id, dir);
    return {
      sessionId: row.conversation_id,
      title: summaryTitle(row.title, row.preview),
      updatedAt: parseAntigravityTime(row.last_modified_time ?? ""),
      status: typeof row.status === "string" ? row.status : "",
      dirs: parseWorkspaceDirs(row.workspace_uris ?? ""),
      ...(model && { model }),
    };
  });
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
