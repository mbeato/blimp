// Codex (codex-cli) metadata, model catalog, and thread store, read from its local data directory:
//   <codex dir>/auth.json             OAuth / API sign-in presence
//   <codex dir>/models_cache.json     cached visible models and supported reasoning efforts
//   <codex dir>/state_5.sqlite        SQLite index of threads (read-only)
//   <codex dir>/sessions/**/*.jsonl   rollout transcripts

import { Database } from "bun:sqlite";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type CodexEffort = "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "persistent";

export type CodexModelInfo = {
  slug: string;
  label: string;
  efforts: CodexEffort[];
};

export type CodexSummary = {
  id: string;
  rolloutPath?: string;
  cwd?: string;
  title?: string;
  model?: string;
  effort?: string;
  tokensUsed?: number;
  contextWindow?: number;
  updatedAt?: number;
};

const VALID_EFFORTS: readonly CodexEffort[] = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
const DEFAULT_EFFORTS: readonly CodexEffort[] = ["low", "medium", "high", "xhigh", "max"];
const SAFE_ID = /^[A-Za-z0-9_.-]+$/;

const FALLBACK_MODELS: readonly CodexModelInfo[] = [
  { slug: "gpt-6.3-astra", label: "GPT-6.3-Astra", efforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"] },
  { slug: "gpt-6.2-astra", label: "GPT-6.2-Astra", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
  { slug: "gpt-6.2-sol", label: "GPT-6.2-Sol", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
  { slug: "gpt-6.1-terra", label: "GPT-6.1 Terra", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
  { slug: "gpt-6-astra", label: "GPT-6-Astra", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"] },
  { slug: "gpt-6-luna", label: "GPT-6-Luna", efforts: ["low", "medium", "high", "xhigh", "max"] },
];

const KNOWN_LABELS: Record<string, string> = {
  "gpt-6.1-terra": "GPT-6.1 Terra",
  "gpt-6.1 terra": "GPT-6.1 Terra",
  "gpt-5.6-terra": "GPT-5.6 Terra",
  "gpt-5.6 terra": "GPT-5.6 Terra",
};

const cut = (s: string, n: number) => Array.from(s).slice(0, n).join("");

function realPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

export function codexDir(home = homedir()): string {
  return home === homedir() && process.env.CODEX_HOME ? process.env.CODEX_HOME : join(home, ".codex");
}

export function codexAuthFile(home = homedir()): string {
  return join(codexDir(home), "auth.json");
}

export function codexModelLabel(model: string | undefined): string | undefined {
  if (typeof model !== "string") return undefined;
  const id = model.trim();
  if (!id) return undefined;
  const known = KNOWN_LABELS[id.toLowerCase()];
  if (known) return known;
  const gpt = /^gpt-(\d+(?:\.\d+)*)(?:[-\s]+(.+))?$/i.exec(id);
  if (gpt) {
    const rest = (gpt[2] ?? "")
      .split(/[-\s]+/)
      .filter(Boolean)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join("-");
    const formatted = rest ? `GPT-${gpt[1]}-${rest}` : `GPT-${gpt[1]}`;
    return cut(formatted, 24);
  }
  return cut(id, 24);
}

function parseEfforts(raw: unknown): CodexEffort[] {
  if (!Array.isArray(raw)) return [...DEFAULT_EFFORTS];
  const seen = new Set<CodexEffort>();
  for (const item of raw) {
    const val = typeof item === "string" ? item : typeof (item as any)?.effort === "string" ? (item as any).effort : "";
    const norm = val.trim().toLowerCase() as CodexEffort;
    if ((VALID_EFFORTS as readonly string[]).includes(norm)) seen.add(norm);
  }
  if (!seen.size) return [...DEFAULT_EFFORTS];
  return VALID_EFFORTS.filter((e) => seen.has(e));
}

function cloneFallback(): CodexModelInfo[] {
  return FALLBACK_MODELS.map((m) => ({ slug: m.slug, label: m.label, efforts: [...m.efforts] }));
}

export function codexModels(dir = codexDir()): CodexModelInfo[] {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(dir, "models_cache.json"), "utf8"));
  } catch {
    return cloneFallback();
  }
  const list = Array.isArray(raw) ? raw : Array.isArray((raw as any)?.models) ? (raw as any).models : [];
  const out: CodexModelInfo[] = [];
  for (const m of list) {
    if (!m || typeof m !== "object") continue;
    const vis = (m as any).visibility;
    if (vis !== undefined && vis !== null && vis !== "list") continue;
    const slug = typeof (m as any).slug === "string" ? (m as any).slug.trim() : "";
    if (!slug) continue;
    const displayName = typeof (m as any).display_name === "string" ? (m as any).display_name.trim() : "";
    const label = displayName || codexModelLabel(slug) || slug;
    out.push({ slug, label, efforts: parseEfforts((m as any).supported_reasoning_levels) });
  }
  return out.length ? out : cloneFallback();
}

function withDb<T>(dir: string, fallback: T, fn: (db: Database, cols: Set<string>) => T): T {
  const dbPath = join(dir, "state_5.sqlite");
  if (!existsSync(dbPath)) return fallback;
  try {
    const db = new Database(dbPath, { readonly: true });
    try {
      db.exec("PRAGMA busy_timeout = 100");
      const info = db.query("PRAGMA table_info(threads)").all() as { name: string }[];
      if (!info.length) return fallback;
      const cols = new Set(info.map((c) => c.name));
      return fn(db, cols);
    } finally {
      db.close();
    }
  } catch {
    return fallback;
  }
}

type ThreadQueryRow = {
  id: string;
  rollout_path?: string | null;
  cwd?: string | null;
  title?: string | null;
  model?: string | null;
  reasoning_effort?: string | null;
  tokens_used?: number | null;
  model_context_window?: number | null;
  context_window?: number | null;
  updated_at_ms?: number | null;
  updated_at?: number | null;
};

const CONTEXT_CHUNK = 64 * 1024;
const CONTEXT_HEAD = 16 * 1024;
const CONTEXT_CACHE_MAX = 500;
const contextWindowCache = new Map<string, number | undefined>();

function posInt(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
}

function scanContextWindow(text: string): number | undefined {
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.includes("context_window")) continue;
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const p = o?.payload;
    if (!p || typeof p !== "object") continue;
    const win =
      o.type === "event_msg" && p.type === "token_count"
        ? posInt(p.info?.model_context_window)
        : o.type === "session_meta" || o.type === "turn_context"
          ? (posInt(p.model_context_window) ?? posInt(p.context_window))
          : undefined;
    if (win !== undefined) return win;
  }
  return undefined;
}

function readRolloutContextWindow(file: string): number | undefined {
  let st;
  try {
    st = statSync(file);
  } catch {
    return undefined;
  }
  if (!st.isFile() || st.size === 0) return undefined;
  const key = `${file}\0${st.mtimeMs}\0${st.size}`;
  if (contextWindowCache.has(key)) return contextWindowCache.get(key);

  let found: number | undefined;
  try {
    const fd = openSync(file, "r");
    try {
      const tailStart = Math.max(0, st.size - CONTEXT_CHUNK);
      const tailLen = st.size - tailStart;
      const buf = Buffer.alloc(tailLen);
      const n = readSync(fd, buf, 0, tailLen, tailStart);
      if (n > 0) found = scanContextWindow(buf.subarray(0, n).toString("utf8"));
      if (found === undefined && tailStart > 0) {
        const headLen = Math.min(st.size, CONTEXT_HEAD);
        const headBuf = Buffer.alloc(headLen);
        const hn = readSync(fd, headBuf, 0, headLen, 0);
        if (hn > 0) found = scanContextWindow(headBuf.subarray(0, hn).toString("utf8"));
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    found = undefined;
  }

  if (contextWindowCache.size >= CONTEXT_CACHE_MAX) {
    const firstKey = contextWindowCache.keys().next().value;
    if (firstKey !== undefined) contextWindowCache.delete(firstKey);
  }
  contextWindowCache.set(key, found);
  return found;
}

function strOrUndef(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function toSummary(row: ThreadQueryRow): CodexSummary {
  const rolloutPath = strOrUndef(row.rollout_path);
  const cwd = strOrUndef(row.cwd);
  const title = strOrUndef(row.title);
  const model = strOrUndef(row.model);
  const effort = strOrUndef(row.reasoning_effort)?.toLowerCase();
  const tokensUsed = typeof row.tokens_used === "number" && Number.isFinite(row.tokens_used) && row.tokens_used >= 0 ? row.tokens_used : undefined;
  const contextWindow =
    posInt(row.model_context_window) ??
    posInt(row.context_window) ??
    (rolloutPath ? readRolloutContextWindow(rolloutPath) : undefined);
  const ms = typeof row.updated_at_ms === "number" && row.updated_at_ms > 0 ? row.updated_at_ms : 0;
  const sec = typeof row.updated_at === "number" && row.updated_at > 0 ? row.updated_at * 1000 : 0;
  const updatedAt = ms || sec || undefined;
  return {
    id: row.id,
    ...(rolloutPath && { rolloutPath }),
    ...(cwd && { cwd }),
    ...(title && { title }),
    ...(model && { model }),
    ...(effort && { effort }),
    ...(tokensUsed !== undefined && { tokensUsed }),
    ...(contextWindow !== undefined && { contextWindow }),
    ...(updatedAt !== undefined && { updatedAt }),
  };
}

function selectColumns(cols: Set<string>): string {
  const wanted = [
    "id",
    "rollout_path",
    "cwd",
    "title",
    "model",
    "reasoning_effort",
    "tokens_used",
    "model_context_window",
    "context_window",
    "updated_at_ms",
    "updated_at",
  ];
  return wanted.filter((c) => cols.has(c)).join(", ");
}

const DB_CACHE_MAX = 256;
const RACY_CLEAN_MS = 50;
const dbQueryCache = new Map<string, ThreadQueryRow | undefined>();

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

function setDbCache(key: string, row: ThreadQueryRow | undefined): void {
  if (dbQueryCache.size >= DB_CACHE_MAX) {
    const firstKey = dbQueryCache.keys().next().value;
    if (firstKey !== undefined) dbQueryCache.delete(firstKey);
  }
  dbQueryCache.set(key, row);
}

export function codexSummary(id: string, dir = codexDir()): CodexSummary | undefined {
  if (!id || id === "." || id === ".." || !SAFE_ID.test(id)) return undefined;
  const dbPath = join(dir, "state_5.sqlite");
  const st = dbStamp(dbPath);
  if (!st) return undefined;
  const key = `s\0${dbPath}\0${st.stamp}\0${id}`;
  if (dbQueryCache.has(key)) {
    const cached = dbQueryCache.get(key);
    return cached ? toSummary(cached) : undefined;
  }
  let ok = false;
  const row = withDb(dir, undefined as ThreadQueryRow | undefined, (db, cols) => {
    if (!cols.has("id")) {
      ok = true;
      return undefined;
    }
    const found = db.query(`SELECT ${selectColumns(cols)} FROM threads WHERE id = ? LIMIT 1`).get(id) as ThreadQueryRow | null;
    ok = true;
    if (!found || typeof found.id !== "string" || !found.id) return undefined;
    return found;
  });
  if (ok && st.cacheable) setDbCache(key, row);
  return row ? toSummary(row) : undefined;
}

export function codexFindSessionForCwd(cwd: string, createdMs: number, dir = codexDir()): CodexSummary | undefined {
  if (!cwd) return undefined;
  const dbPath = join(dir, "state_5.sqlite");
  const st = dbStamp(dbPath);
  if (!st) return undefined;
  const targetReal = realPath(cwd);
  const key = `c\0${dbPath}\0${st.stamp}\0${cwd}\0${targetReal}\0${createdMs}`;
  if (dbQueryCache.has(key)) {
    const cached = dbQueryCache.get(key);
    return cached ? toSummary(cached) : undefined;
  }
  let ok = false;
  const match = withDb(dir, undefined as ThreadQueryRow | undefined, (db, cols) => {
    if (!cols.has("id") || !cols.has("cwd")) {
      ok = true;
      return undefined;
    }
    const createdExpr =
      cols.has("created_at_ms") && cols.has("created_at")
        ? "COALESCE(NULLIF(created_at_ms, 0), created_at * 1000)"
        : cols.has("created_at_ms")
          ? "created_at_ms"
          : cols.has("created_at")
            ? "created_at * 1000"
            : undefined;
    const updatedExpr =
      cols.has("updated_at_ms") && cols.has("updated_at")
        ? "COALESCE(NULLIF(updated_at_ms, 0), updated_at * 1000)"
        : cols.has("updated_at_ms")
          ? "updated_at_ms"
          : cols.has("updated_at")
            ? "updated_at * 1000"
            : undefined;
    const where: string[] = [];
    const params: number[] = [];
    if (cols.has("archived")) where.push("COALESCE(archived, 0) = 0");
    if (createdExpr) {
      where.push(`${createdExpr} >= ?`);
      params.push(createdMs - 5000);
    }
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const orderSql = updatedExpr ? `ORDER BY ${updatedExpr} DESC` : "";
    const rows = db.query(`SELECT ${selectColumns(cols)} FROM threads ${whereSql} ${orderSql}`).all(...params) as ThreadQueryRow[];
    ok = true;
    for (const row of rows) {
      if (typeof row.id !== "string" || !row.id || typeof row.cwd !== "string" || !row.cwd) continue;
      if (row.cwd === cwd || row.cwd === targetReal || realPath(row.cwd) === targetReal) {
        return row;
      }
    }
    return undefined;
  });
  if (ok && st.cacheable) setDbCache(key, match);
  return match ? toSummary(match) : undefined;
}

function findRolloutWalk(dir: string, suffix: string): string | undefined {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      const found = findRolloutWalk(full, suffix);
      if (found) return found;
    } else if (e.isFile() && e.name.endsWith(suffix)) {
      return full;
    }
  }
  return undefined;
}

export function codexTranscriptPath(id: string, dir = codexDir()): string | undefined {
  if (!id || id === "." || id === ".." || !SAFE_ID.test(id)) return undefined;
  const fromDb = codexSummary(id, dir)?.rolloutPath;
  if (fromDb) {
    try {
      if (statSync(fromDb).isFile()) return fromDb;
    } catch {}
  }
  return findRolloutWalk(join(dir, "sessions"), `-${id}.jsonl`);
}
