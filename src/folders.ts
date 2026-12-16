// For "New session in…": the folders you used Claude in (not scratch ones in a temporary folder, nor ones only a
// script ran it in), and the conversations /resume would offer there.
// Both read Claude's transcript folders, <claude dir>/projects/<folder name>/<sessionId>.jsonl.

import { closeSync, existsSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { agyLastReplied, agyTranscriptPath, newAgyScan } from "./agychat";
import { antigravityConversations, antigravityDir, antigravityModel, antigravityRecentFolders } from "./antigravity";
import { channelsFile, readChannels, resolveBinding } from "./channels";
import { type ChatMessage, cut, newScan, readLast } from "./chat";
import { codexConversations, codexDir, codexTranscriptPath } from "./codex";
import { codexLastReplied, newCodexScan } from "./codexchat";
import { coordinatorsRoot } from "./coordinator";
import { type Custom, customKindModel, type Harness, harnessOf, isAntigravityKind, type Pill, pillFor, readKindsFile } from "./kinds";
import { type Marker, type Markers, readMarkers, shownMarker } from "./markers";
import { shownNames } from "./names";
import { shownNote, shownNotes, type ShownNote } from "./notes";
import type { Opened } from "./opened";
import { isUnread, readSeen } from "./seen";
import { claudeDir, pickTitle, realDir, transcriptTitles, worktreeOwner } from "./sessions";

export type ActivityConversation = Conversation & {
  workspace: string;
};

export type RecentActivityResult = {
  items: ActivityConversation[];
  folders: { dir: string; lastUsed: number }[];
};

export type Conversation = {
  sessionId: string;
  title: string;
  updatedAt: number;
  createdAt?: number;
  replyCount?: number;
  openingPrompt?: string;
  unread?: boolean;
  note?: ShownNote;
  harness: Harness;
  model?: string;
  pill: Pill;
  marker?: Marker;
  channelId?: string;
  pinned?: true;
};

function transcripts(folder: string): { file: string; mtime: number; size: number }[] {
  let names: string[];
  try {
    names = readdirSync(folder).filter((n) => n.endsWith(".jsonl"));
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    try {
      const file = join(folder, n);
      const st = statSync(file);
      out.push({ file, mtime: Math.floor(st.mtimeMs), size: st.size });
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

const SCRIPTED_CACHE_MAX = 500;
const claudeScriptedCache = new Map<string, boolean>();

// Whether a Claude transcript was started headlessly by a script or helper (`claude -p` / Agent SDK:
// `entrypoint` starts with "sdk-"). Cached by (file, mtime, size) so channel history stays fast.
function isScriptedClaude(file: string, mtime: number, size: number, maxLines = 50): boolean {
  const key = `${file}\0${mtime}\0${size}`;
  const hit = claudeScriptedCache.get(key);
  if (hit !== undefined) return hit;
  let lines = 0;
  let scripted = false;
  try {
    scanLines(file, (line) => {
      if (++lines > maxLines) return "stop";
      if (!line.includes('"entrypoint"')) return;
      try {
        const o = JSON.parse(line);
        if (typeof o.entrypoint === "string" && o.entrypoint) {
          scripted = o.entrypoint.startsWith("sdk-");
          return "stop";
        }
      } catch {}
    });
  } catch {
    return false;
  }
  if (claudeScriptedCache.size >= SCRIPTED_CACHE_MAX) {
    claudeScriptedCache.delete(claudeScriptedCache.keys().next().value!);
  }
  claudeScriptedCache.set(key, scripted);
  return scripted;
}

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
  agyDir = antigravityDir(),
  skip: string[] = [coordinatorsRoot()],
): { dir: string; lastUsed: number }[] {
  const skipRoots = [...new Set(skip.flatMap((s) => [s, realDir(s)]))];
  const isSkipped = (d: string) => skipRoots.some((s) => under(d, s) || under(realDir(d), s));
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
    if (!cwd || hidden.has(cwd) || !existsSync(cwd) || temp.some((t) => under(cwd, t)) || isSkipped(cwd)) continue;
    // The newest conversation a person started. A folder where only scripts ran Claude (a benchmark's
    // claude -p in a folder per run) isn't a project, and a script's run doesn't move a project up.
    const mine = newest.scripted ? all.slice(1).find((t) => start(t.file)?.scripted === false) : all[0];
    if (!mine) continue;
    seen.set(cwd, Math.max(seen.get(cwd) ?? 0, mine.mtime));
  }
  for (const f of antigravityRecentFolders(agyDir, temp, hidden)) {
    if (isSkipped(f.dir)) continue;
    seen.set(f.dir, Math.max(seen.get(f.dir) ?? 0, f.lastUsed));
  }
  for (const o of opened) {
    if (hidden.has(o.dir) || !existsSync(o.dir) || isSkipped(o.dir)) continue;
    seen.set(o.dir, Math.max(seen.get(o.dir) ?? 0, o.at));
  }
  return [...seen]
    .map(([dir, lastUsed]) => ({ dir, lastUsed }))
    .sort((a, b) => b.lastUsed - a.lastUsed)
    .slice(0, 30);
}

// Claude names a folder's transcript folder after its path, every non-alphanumeric char turned into "-".
export const projectFolderName = (dir: string) => dir.replace(/[^A-Za-z0-9]/g, "-");

function claudeKindForModel(model: string | undefined, glm: { model?: string; fast?: string } = {}): "claude" | "claude-glm" {
  if (!model) return "claude";
  return /^glm/i.test(model) || model === glm.model || model === glm.fast ? "claude-glm" : "claude";
}

// Claude names the folder after the real path, so /home/u/x (with /home/u a symlink) has to be resolved first.
// blimp's name for one (names.ts) comes after your /rename, as in the session list.
export function conversations(
  cwd: string,
  dir = claudeDir(),
  names = shownNames(),
  seen = readSeen(),
  notes = shownNotes(),
  agyDir = antigravityDir(),
  markers: Markers = readMarkers(),
  kinds = readKindsFile(),
  cxDir = codexDir(),
  chFile = channelsFile(),
  chStore = readChannels(chFile),
): Conversation[] {
  const claudeRows: Conversation[] = [];
  for (const { file, mtime, size } of transcripts(join(dir, "projects", projectFolderName(realDir(cwd))))) {
    if (isScriptedClaude(file, mtime, size)) continue;
    const sessionId = basename(file, ".jsonl");
    const scan = transcriptTitles(file);
    const model = firstModel(file);
    const kind = claudeKindForModel(model, kinds.glm);
    const note = shownNote(notes[sessionId]);
    const marker = Object.hasOwn(markers, sessionId) ? shownMarker(markers[sessionId]) : undefined;
    const preview = claudePreview(file);
    const binding = resolveBinding(chStore, cwd, [sessionId]);
    claudeRows.push({
      sessionId,
      title: pickTitle(scan, names[sessionId]?.name),
      updatedAt: mtime,
      ...(preview.createdAt !== undefined && { createdAt: preview.createdAt }),
      replyCount: preview.replyCount,
      ...(preview.openingPrompt && { openingPrompt: preview.openingPrompt }),
      unread: isUnread(seen, sessionId, scan?.replied),
      ...(note && { note }),
      harness: harnessOf(kind, kinds.kinds),
      ...(model && { model }),
      pill: pillFor(kind, model, kinds.kinds, kinds.glm.model),
      ...(marker && { marker }),
      channelId: binding.channelId,
      ...(binding.pinned && { pinned: true as const }),
    });
    if (claudeRows.length >= 50) break;
  }
  const agyRows: Conversation[] = antigravityConversations(cwd, agyDir).map((c) => {
    const marker = Object.hasOwn(markers, c.sessionId) ? shownMarker(markers[c.sessionId]) : undefined;
    const binding = resolveBinding(chStore, cwd, [c.sessionId]);
    return {
      sessionId: c.sessionId,
      title: names[c.sessionId]?.name || c.title,
      updatedAt: c.updatedAt,
      unread: isUnread(seen, c.sessionId, agyLastReplied(c.sessionId, agyDir)),
      harness: "antigravity",
      ...(c.model && { model: c.model }),
      pill: pillFor("antigravity", c.model, kinds.kinds, kinds.glm.model),
      ...(marker && { marker }),
      channelId: binding.channelId,
      ...(binding.pinned && { pinned: true as const }),
    };
  });
  const codexRows: Conversation[] = codexConversations(cwd, cxDir).map((c) => {
    const marker = Object.hasOwn(markers, c.id) ? shownMarker(markers[c.id]) : undefined;
    const binding = resolveBinding(chStore, cwd, [c.id]);
    const openingPrompt = c.title ? cut(c.title.replace(/\s+/g, " ").trim(), 160) : undefined;
    return {
      sessionId: c.id,
      title: names[c.id]?.name || c.title || "(new session)",
      updatedAt: c.updatedAt ?? c.createdAt ?? 0,
      ...(c.createdAt !== undefined && { createdAt: c.createdAt }),
      ...(openingPrompt && { openingPrompt }),
      unread: isUnread(seen, c.id, c.rolloutPath ? codexLastReplied(c.rolloutPath) : undefined),
      harness: "codex",
      ...(c.model && { model: c.model }),
      pill: pillFor("codex", c.model, kinds.kinds, kinds.glm.model),
      ...(marker && { marker }),
      channelId: binding.channelId,
      ...(binding.pinned && { pinned: true as const }),
    };
  });
  return [...claudeRows, ...agyRows, ...codexRows].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 50);
}

export type ClaudePreview = { createdAt?: number; openingPrompt?: string; replyCount: number };

const PREVIEW_CACHE_MAX = 500;
const PREVIEW_CHUNK = 64 * 1024;
const PREVIEW_MAX_LINE = 2 << 20;
const claudePreviewCache = new Map<string, ClaudePreview>();

function extractUserText(content: unknown): string {
  if (typeof content === "string") {
    const trimmed = content.trim();
    return !trimmed || trimmed.startsWith("<") ? "" : trimmed.replace(/\s+/g, " ");
  }
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const b of content) {
    if (b && typeof b === "object" && b.type === "text" && typeof b.text === "string") {
      const trimmed = b.text.trim();
      if (trimmed && !trimmed.startsWith("<")) parts.push(trimmed.replace(/\s+/g, " "));
    }
  }
  return parts.join(" ").trim();
}

export function claudePreview(file: string): ClaudePreview {
  let st;
  try {
    st = statSync(file);
  } catch {
    return { replyCount: 0 };
  }
  if (!st.isFile() || st.size === 0) return { replyCount: 0 };
  const key = `${file}\0${st.mtimeMs}\0${st.size}`;
  const cached = claudePreviewCache.get(key);
  if (cached) return cached;

  let createdAt: number | undefined;
  let openingPrompt: string | undefined;
  let replyCount = 0;
  const seenMsgIds = new Set<string>();

  const visit = (line: string) => {
    const needCreated = createdAt === undefined && line.includes('"timestamp"');
    const needPrompt = openingPrompt === undefined && line.includes('"user"');
    const maybeReply = line.includes('"assistant"');
    if (!needCreated && !needPrompt && !maybeReply) return;
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      return;
    }
    if (!o || typeof o !== "object") return;
    if (createdAt === undefined && typeof o.timestamp === "string") {
      const ms = Date.parse(o.timestamp);
      if (Number.isFinite(ms) && ms > 0) createdAt = ms;
    }
    if (openingPrompt === undefined && o.type === "user" && !o.isMeta && !o.isCompactSummary) {
      const text = extractUserText(o.message?.content);
      if (text) openingPrompt = cut(text, 160);
    }
    if (o.type === "assistant" && !o.isSidechain && o.message?.model !== "<synthetic>") {
      const msgId = typeof o.message?.id === "string" && o.message.id ? o.message.id : undefined;
      if (msgId) {
        if (!seenMsgIds.has(msgId)) {
          seenMsgIds.add(msgId);
          replyCount++;
        }
      } else {
        replyCount++;
      }
    }
  };

  try {
    const fd = openSync(file, "r");
    try {
      let pending = "";
      let skipping = false;
      let pos = 0;
      const buf = Buffer.alloc(PREVIEW_CHUNK);
      const utf8 = new StringDecoder("utf8");
      for (;;) {
        const n = readSync(fd, buf, 0, buf.length, pos);
        pos += n;
        const chunk = n ? utf8.write(buf.subarray(0, n)) : utf8.end();
        const combined = pending + chunk;
        if (skipping) {
          const nl = combined.indexOf("\n");
          if (nl < 0) {
            pending = "";
            if (!n) break;
            continue;
          }
          skipping = false;
          pending = combined.slice(nl + 1);
        } else {
          pending = combined;
        }
        const parts = pending.split("\n");
        pending = n ? parts.pop()! : "";
        if (pending.length > PREVIEW_MAX_LINE) {
          pending = "";
          skipping = true;
        }
        for (const line of parts) {
          if (line) visit(line);
        }
        if (!n) break;
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    return { replyCount: 0 };
  }

  const out: ClaudePreview = {
    ...(createdAt !== undefined && { createdAt }),
    ...(openingPrompt && { openingPrompt }),
    replyCount,
  };
  if (claudePreviewCache.size >= PREVIEW_CACHE_MAX) claudePreviewCache.delete(claudePreviewCache.keys().next().value!);
  claudePreviewCache.set(key, out);
  return out;
}

const SAFE_SESSION_ID = /^[A-Za-z0-9_.-]+$/;

export async function readPastMessages(
  cwd: string,
  sessionId: string,
  opts: { claudeDir?: string; agyDir?: string; codexDir?: string; limit?: number } = {},
): Promise<ChatMessage[] | undefined> {
  if (!cwd || !sessionId || sessionId === "." || sessionId === ".." || !SAFE_SESSION_ID.test(sessionId)) {
    return undefined;
  }
  const real = realDir(cwd);
  const limit = opts.limit ?? 200;
  const claudeFile = join(opts.claudeDir ?? claudeDir(), "projects", projectFolderName(real), `${sessionId}.jsonl`);
  if (existsSync(claudeFile)) {
    return readLast(claudeFile, newScan(real), limit);
  }
  const agyFile = agyTranscriptPath(sessionId, opts.agyDir ?? antigravityDir());
  if (agyFile && existsSync(agyFile)) {
    return readLast(agyFile, newAgyScan(real), limit);
  }
  const cxFile = codexTranscriptPath(sessionId, opts.codexDir ?? codexDir());
  if (cxFile && existsSync(cxFile)) {
    return readLast(cxFile, newCodexScan(real), limit);
  }
  return undefined;
}

const FIRST_MODEL_CACHE_MAX = 500;
const firstModelCache = new Map<string, string | undefined>();

// The model a conversation started on: its first main-thread request or reply (side tasks run on other
// models). The first, not the last: a GLM conversation resumed in Claude Code by mistake goes on in Claude's
// models after that. undefined when there's no transcript or no model in its first 8 MB.
export function firstModel(file: string): string | undefined {
  let st;
  try {
    st = statSync(file);
  } catch {
    return;
  }
  if (!st.isFile() || st.size === 0) return;
  const key = `${file}\0${st.mtimeMs}\0${st.size}`;
  if (firstModelCache.has(key)) return firstModelCache.get(key);

  let found: string | undefined;
  try {
    found = scanLines(file, (line) => {
      if (!line.includes('"model"')) return;
      try {
        const o = JSON.parse(line);
        const model =
          o.type === "assistant" && !o.isSidechain ? o.message?.model : o.type === "api-request" && o.querySource === "repl_main_thread" ? o.params?.model : undefined;
        if (typeof model === "string" && model && model !== "<synthetic>") return model;
      } catch {}
    });
  } catch {
    return;
  }

  if (firstModelCache.size >= FIRST_MODEL_CACHE_MAX) firstModelCache.delete(firstModelCache.keys().next().value!);
  firstModelCache.set(key, found);
  return found;
}

// Which kind resumes a conversation: Claude Code on GLM if it started on a GLM model (or the model blimp's
// GLM kind is set to), else Claude Code. Without this, Resume on a GLM conversation went on in Claude's models.
export function resumedKind(cwd: string, sessionId: string, dir = claudeDir(), glm: { model?: string; fast?: string } = {}): string {
  const model = firstModel(join(dir, "projects", projectFolderName(realDir(cwd)), `${sessionId}.jsonl`));
  return claudeKindForModel(model, glm);
}

// Which kind resumes an Antigravity conversation: a custom Antigravity kind whose --model matches, else "antigravity".
export function resumedAntigravityKind(conversationId: string, custom: Custom[] = [], agyDir = antigravityDir()): string {
  const model = antigravityModel(conversationId, agyDir);
  if (model) {
    const match = custom.find((k) => isAntigravityKind(k.id, custom) && customKindModel(k.command) === model);
    if (match) return match.id;
  }
  return "antigravity";
}

const MAX_ACTIVITY_WORKSPACES = 25;

// Cross-workspace recent conversations and discovered folders for Home's Activity hub.
// Reads shared metadata stores once per call and scans up to 25 workspaces (live extraDirs first).
export function recentActivity(opts: {
  limit?: number;
  extraDirs?: string[];
  claudeDir?: string;
  temp?: string[];
  hidden?: Set<string>;
  opened?: Opened[];
  agyDir?: string;
  cxDir?: string;
  skip?: string[];
  chFile?: string;
  names?: ReturnType<typeof shownNames>;
  seen?: ReturnType<typeof readSeen>;
  notes?: ReturnType<typeof shownNotes>;
  markers?: Markers;
  kinds?: ReturnType<typeof readKindsFile>;
} = {}): RecentActivityResult {
  const rawLimit = opts.limit ?? 50;
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.floor(rawLimit))) : 50;
  const cDir = opts.claudeDir ?? claudeDir();
  const temp = opts.temp ?? tempRoots();
  const hidden = opts.hidden ?? new Set<string>();
  const hiddenAll = new Set<string>();
  for (const h of hidden) {
    hiddenAll.add(h);
    hiddenAll.add(realDir(h));
  }
  const opened = opts.opened ?? [];
  const agyDir = opts.agyDir ?? antigravityDir();
  const cxDir = opts.cxDir ?? codexDir();
  const skip = opts.skip ?? [coordinatorsRoot()];
  const skipRoots = [...new Set(skip.flatMap((s) => [s, realDir(s)]))];
  const isSkipped = (d: string) => skipRoots.some((s) => under(d, s) || under(realDir(d), s));
  const chFile = opts.chFile ?? channelsFile();
  const chStore = readChannels(chFile);
  const names = opts.names ?? shownNames();
  const seen = opts.seen ?? readSeen();
  const notes = opts.notes ?? shownNotes();
  const markers = opts.markers ?? readMarkers();
  const kinds = opts.kinds ?? readKindsFile();

  const folderMap = new Map<string, number>();
  const addFolder = (dir: string, lastUsed: number, allowTemp = false) => {
    if (!dir) return;
    const canon = realDir(dir);
    if (!canon || hiddenAll.has(dir) || hiddenAll.has(canon) || isSkipped(canon) || !existsSync(canon)) return;
    if (!allowTemp && temp.some((t) => under(canon, t))) return;
    folderMap.set(canon, Math.max(folderMap.get(canon) ?? 0, lastUsed));
  };

  for (const f of recentFolders(cDir, temp, hiddenAll, opened, agyDir, skip)) {
    addFolder(f.dir, f.lastUsed, true);
  }
  for (const [ws, entry] of Object.entries(chStore.workspaces)) {
    const latestCh = entry?.channels?.reduce((max, c) => Math.max(max, c.createdAt ?? 0), 0) ?? 0;
    addFolder(ws, latestCh);
  }
  const priorityDirs = new Set<string>();
  for (const d of opts.extraDirs ?? []) {
    const canon = realDir(d);
    if (!canon || hiddenAll.has(d) || hiddenAll.has(canon) || isSkipped(canon) || !existsSync(canon)) continue;
    priorityDirs.add(canon);
    addFolder(canon, folderMap.get(canon) ?? 0, true);
  }

  const folders = [...folderMap]
    .map(([dir, lastUsed]) => ({ dir, lastUsed }))
    .sort((a, b) => b.lastUsed - a.lastUsed || a.dir.localeCompare(b.dir))
    .slice(0, 30);

  const scanOrder: string[] = [];
  const scanned = new Set<string>();
  for (const d of priorityDirs) {
    if (scanOrder.length >= MAX_ACTIVITY_WORKSPACES) break;
    scanned.add(d);
    scanOrder.push(d);
  }
  for (const f of folders) {
    if (scanOrder.length >= MAX_ACTIVITY_WORKSPACES) break;
    if (scanned.has(f.dir)) continue;
    scanned.add(f.dir);
    scanOrder.push(f.dir);
  }

  const byId = new Map<string, ActivityConversation>();
  for (const ws of scanOrder) {
    const rows = conversations(ws, cDir, names, seen, notes, agyDir, markers, kinds, cxDir, chFile, chStore);
    for (const c of rows) {
      const prev = byId.get(c.sessionId);
      if (!prev || c.updatedAt > prev.updatedAt) {
        byId.set(c.sessionId, { ...c, workspace: ws });
      }
    }
  }

  const items = [...byId.values()]
    .sort((a, b) => b.updatedAt - a.updatedAt || a.sessionId.localeCompare(b.sessionId))
    .slice(0, limit);

  return { items, folders };
}
