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
  contextUsed?: number;
  contextWindow?: number;
  approvalsReviewer?: string;
  approvalPolicy?: string;
  createdAt?: number;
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

export function codexModels(dir = codexDir(), fallback = true): CodexModelInfo[] {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(dir, "models_cache.json"), "utf8"));
  } catch {
    return fallback ? cloneFallback() : [];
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
  return out.length || !fallback ? out : cloneFallback();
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
  created_at_ms?: number | null;
  created_at?: number | null;
  updated_at_ms?: number | null;
  updated_at?: number | null;
};

type RolloutMeta = {
  contextUsed?: number;
  contextWindow?: number;
  approvalsReviewer?: string;
  approvalPolicy?: string;
};

type ConfigApprovals = {
  approvalsReviewer?: string;
  approvalPolicy?: string;
};

const CONTEXT_CHUNK = 256 * 1024;
const CONTEXT_HEAD = 32 * 1024;
const CONTEXT_CACHE_MAX = 500;
const rolloutMetaCache = new Map<string, RolloutMeta>();
const CONFIG_CACHE_MAX = 64;
const configApprovalsCache = new Map<string, ConfigApprovals>();

function posInt(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
}

function usageTokens(u: unknown): number | undefined {
  if (!u || typeof u !== "object") return undefined;
  const r = u as Record<string, unknown>;
  const total = posInt(r.total_tokens);
  if (total !== undefined) return total;
  const input = posInt(r.input_tokens);
  if (input === undefined) return undefined;
  return input + (posInt(r.output_tokens) ?? 0);
}

function scanRolloutMeta(text: string, meta: RolloutMeta, allowContextUsed: boolean): void {
  let sawCompaction = false;
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (
      !line.includes("token_count") &&
      !line.includes("token_usage_record") &&
      !line.includes("turn_context") &&
      !line.includes("thread_settings_applied") &&
      !line.includes("session_meta") &&
      !line.includes("compacted")
    ) {
      continue;
    }
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (!o || typeof o !== "object") continue;

    if (o.type === "compacted") {
      if (allowContextUsed && meta.contextUsed === undefined) sawCompaction = true;
      continue;
    }

    const p = o.payload;
    if (!p || typeof p !== "object") continue;

    if (o.type === "event_msg") {
      if (p.type === "context_compacted" || p.type === "compacted") {
        if (allowContextUsed && meta.contextUsed === undefined) sawCompaction = true;
      } else if (p.type === "token_count") {
        meta.contextWindow ??= posInt(p.info?.model_context_window);
        if (allowContextUsed && !sawCompaction && meta.contextUsed === undefined) {
          meta.contextUsed = usageTokens(p.info?.last_token_usage);
        }
      } else if (p.type === "thread_settings_applied") {
        const ts = p.thread_settings && typeof p.thread_settings === "object" ? p.thread_settings : undefined;
        meta.approvalsReviewer ??= (strOrUndef(ts?.approvals_reviewer) ?? strOrUndef(p.approvals_reviewer))?.toLowerCase();
        meta.approvalPolicy ??= (strOrUndef(ts?.approval_policy) ?? strOrUndef(p.approval_policy))?.toLowerCase();
      }
    } else if (o.type === "token_usage_record") {
      if (allowContextUsed && !sawCompaction && meta.contextUsed === undefined) {
        meta.contextUsed = usageTokens(p.usage);
      }
    } else if (o.type === "turn_context") {
      meta.contextWindow ??= posInt(p.model_context_window) ?? posInt(p.context_window);
      meta.approvalsReviewer ??= strOrUndef(p.approvals_reviewer)?.toLowerCase();
      meta.approvalPolicy ??= strOrUndef(p.approval_policy)?.toLowerCase();
    } else if (o.type === "session_meta") {
      meta.contextWindow ??= posInt(p.model_context_window) ?? posInt(p.context_window);
    }

    if (
      (!allowContextUsed || sawCompaction || meta.contextUsed !== undefined) &&
      meta.contextWindow !== undefined &&
      meta.approvalsReviewer !== undefined &&
      meta.approvalPolicy !== undefined
    ) {
      break;
    }
  }
}

function readRolloutMeta(file: string): RolloutMeta {
  let st;
  try {
    st = statSync(file);
  } catch {
    return {};
  }
  if (!st.isFile() || st.size === 0) return {};
  const key = `${file}\0${st.mtimeMs}\0${st.size}`;
  const hit = rolloutMetaCache.get(key);
  if (hit !== undefined) {
    rolloutMetaCache.delete(key);
    rolloutMetaCache.set(key, hit);
    return hit;
  }

  const meta: RolloutMeta = {};
  try {
    const fd = openSync(file, "r");
    try {
      const tailStart = Math.max(0, st.size - CONTEXT_CHUNK);
      const readFrom = tailStart > 0 ? tailStart - 1 : 0;
      const tailLen = st.size - readFrom;
      const buf = Buffer.alloc(tailLen);
      const n = readSync(fd, buf, 0, tailLen, readFrom);
      if (n > 0) {
        let slice = buf.subarray(0, n);
        if (tailStart > 0) {
          if (slice[0] === 10) slice = slice.subarray(1);
          else {
            const nl = slice.indexOf(10);
            slice = nl >= 0 ? slice.subarray(nl + 1) : slice.subarray(slice.length);
          }
        }
        if (slice.length > 0) scanRolloutMeta(slice.toString("utf8"), meta, true);
      }
      if (
        tailStart > 0 &&
        (meta.contextWindow === undefined || meta.approvalsReviewer === undefined || meta.approvalPolicy === undefined)
      ) {
        const headLen = Math.min(st.size, CONTEXT_HEAD);
        const headBuf = Buffer.alloc(headLen);
        const hn = readSync(fd, headBuf, 0, headLen, 0);
        if (hn > 0) {
          let slice = headBuf.subarray(0, hn);
          if (headLen < st.size) {
            const nl = slice.lastIndexOf(10);
            if (nl >= 0) slice = slice.subarray(0, nl);
          }
          if (slice.length > 0) scanRolloutMeta(slice.toString("utf8"), meta, false);
        }
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    // Ignore read errors and cache empty/partial meta for this stat stamp.
  }

  if (rolloutMetaCache.size >= CONTEXT_CACHE_MAX) {
    const firstKey = rolloutMetaCache.keys().next().value;
    if (firstKey !== undefined) rolloutMetaCache.delete(firstKey);
  }
  rolloutMetaCache.set(key, meta);
  return meta;
}

export function codexConfigApprovals(dir = codexDir()): ConfigApprovals {
  const path = join(dir, "config.toml");
  let st;
  try {
    st = statSync(path);
  } catch {
    return {};
  }
  if (!st.isFile() || st.size === 0) return {};
  const key = `${path}\0${st.mtimeMs}\0${st.size}`;
  const hit = configApprovalsCache.get(key);
  if (hit !== undefined) {
    configApprovalsCache.delete(key);
    configApprovalsCache.set(key, hit);
    return hit;
  }

  let approvalsReviewer: string | undefined;
  let approvalPolicy: string | undefined;
  try {
    const text = readFileSync(path, "utf8");
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      if (trimmed.startsWith("[")) break;
      const m = /^([A-Za-z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')\s*(?:#.*)?$/.exec(trimmed);
      if (!m) continue;
      const k = m[1];
      const v = strOrUndef(m[2] ?? m[3])?.toLowerCase();
      if (!v) continue;
      if (k === "approvals_reviewer") approvalsReviewer = v;
      else if (k === "approval_policy") approvalPolicy = v;
    }
  } catch {
    return {};
  }

  const out: ConfigApprovals = {
    ...(approvalsReviewer && { approvalsReviewer }),
    ...(approvalPolicy && { approvalPolicy }),
  };
  if (configApprovalsCache.size >= CONFIG_CACHE_MAX) {
    const firstKey = configApprovalsCache.keys().next().value;
    if (firstKey !== undefined) configApprovalsCache.delete(firstKey);
  }
  configApprovalsCache.set(key, out);
  return out;
}

export function codexAutoApproves(rolloutPath?: string, dir = codexDir()): boolean {
  const meta = rolloutPath ? readRolloutMeta(rolloutPath) : undefined;
  if (meta?.approvalPolicy === "never") return true;
  if (meta?.approvalsReviewer !== undefined) return meta.approvalsReviewer === "auto_review";
  const cfg = codexConfigApprovals(dir);
  const approvalPolicy = meta?.approvalPolicy ?? cfg.approvalPolicy;
  return approvalPolicy === "never" || cfg.approvalsReviewer === "auto_review";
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
  const meta = rolloutPath ? readRolloutMeta(rolloutPath) : undefined;
  const contextUsed = meta?.contextUsed;
  const contextWindow = posInt(row.model_context_window) ?? posInt(row.context_window) ?? meta?.contextWindow;
  const approvalsReviewer = meta?.approvalsReviewer;
  const approvalPolicy = meta?.approvalPolicy;
  const createdMs = typeof row.created_at_ms === "number" && row.created_at_ms > 0 ? row.created_at_ms : 0;
  const createdSec = typeof row.created_at === "number" && row.created_at > 0 ? row.created_at * 1000 : 0;
  const createdAt = createdMs || createdSec || undefined;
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
    ...(contextUsed !== undefined && { contextUsed }),
    ...(contextWindow !== undefined && { contextWindow }),
    ...(approvalsReviewer !== undefined && { approvalsReviewer }),
    ...(approvalPolicy !== undefined && { approvalPolicy }),
    ...(createdAt !== undefined && { createdAt }),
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
    "created_at_ms",
    "created_at",
    "updated_at_ms",
    "updated_at",
  ];
  return wanted.filter((c) => cols.has(c)).join(", ");
}

function updatedAtSql(cols: Set<string>): string | undefined {
  if (cols.has("updated_at_ms") && cols.has("updated_at")) return "COALESCE(NULLIF(updated_at_ms, 0), updated_at * 1000)";
  if (cols.has("updated_at_ms")) return "updated_at_ms";
  if (cols.has("updated_at")) return "updated_at * 1000";
  return undefined;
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

// Only keep top-level interactive user sessions in channel history and live session
// matching: hide archived threads, spawned subagents, automatic Guardian reviews, and
// headless `codex exec` runs. Direct ID lookups (`codexSummary`, `codexTranscriptPath`)
// still read any thread so scheduled job links and explicit references keep working.
function visibleThreads(cols: Set<string>): string[] {
  const where: string[] = [];
  if (cols.has("archived")) where.push("COALESCE(archived, 0) = 0");
  if (cols.has("thread_source")) where.push("(thread_source IS NULL OR thread_source = '' OR thread_source = 'user')");
  if (cols.has("source")) where.push("(source IS NULL OR source = '' OR (LOWER(TRIM(source)) != 'exec' AND TRIM(source) NOT LIKE '{\"subagent\":%'))");
  if (cols.has("parent_thread_id")) where.push("(parent_thread_id IS NULL OR parent_thread_id = '')");
  if (cols.has("attached_thread_parent_id")) where.push("(attached_thread_parent_id IS NULL OR attached_thread_parent_id = '')");
  if (cols.has("agent_path")) where.push("(agent_path IS NULL OR agent_path = '')");
  return where;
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
    const updatedExpr = updatedAtSql(cols);
    const where = visibleThreads(cols);
    const params: number[] = [];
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

export function codexConversations(cwd: string, dir = codexDir(), limit = 50): CodexSummary[] {
  if (!cwd || limit <= 0) return [];
  const targetReal = realPath(cwd);
  return withDb(dir, [] as CodexSummary[], (db, cols) => {
    if (!cols.has("id") || !cols.has("cwd")) return [];
    const updatedExpr = updatedAtSql(cols);
    const where = visibleThreads(cols);
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const orderSql = updatedExpr ? `ORDER BY ${updatedExpr} DESC` : "";
    const rows = db.query(`SELECT ${selectColumns(cols)} FROM threads ${whereSql} ${orderSql}`).all() as ThreadQueryRow[];
    const out: CodexSummary[] = [];
    for (const row of rows) {
      if (typeof row.id !== "string" || !row.id || typeof row.cwd !== "string" || !row.cwd) continue;
      if (row.cwd === cwd || row.cwd === targetReal || realPath(row.cwd) === targetReal) {
        out.push(toSummary(row));
        if (orderSql && out.length >= limit) break;
      }
    }
    if (!orderSql) out.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    return out.slice(0, limit);
  });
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
