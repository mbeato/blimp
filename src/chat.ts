// A Claude transcript as chat messages, for the phone (docs/DESIGN.md, Chat). The transcript is
// Claude Code's internal format: each content block is its own entry, tool results come back as
// user entries. Only what a person would see in a chat app is kept: what you typed, what Claude
// said, one line per tool call, and the ! commands you ran with their output.

import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { basename, dirname } from "node:path";
import { diffFromStructuredPatch, diffFromToolInput } from "./chatdiff";
import { uploadsDir } from "./uploads";
import { costOf, type Entry, entryFor, readPrices } from "./usage/prices";
import { isKept, isVisualId } from "./visuals/store";

export type DiffPreview = { file: string; path: string; added: number; removed: number; lines: string[]; more?: number };
export type AgentInfo = { id?: string; role?: string; async?: boolean };

// title: what a command is for, in Claude's words (a Bash call's description), when it gave one.
export type ToolMessage = {
  id: string;
  at: number;
  doneAt?: number;
  role: "tool";
  name: string;
  summary: string;
  title?: string;
  input: string;
  output?: string;
  error?: boolean;
  diff?: DiffPreview;
  agent?: AgentInfo;
};
export type ShellMessage = { id: string; at: number; role: "shell"; input: string; output?: string };
// A page Claude showed with blimp's show tool (visuals/mcp.ts): a card on the phone. gone: its copy is no longer kept.
export type VisualMessage = { id: string; at: number; role: "visual"; title: string; visual: string; summary: string; gone?: true };
// A file you sent with a message, from blimp's uploads folder (uploads.ts): a picture Claude Code attached, or a
// file whose path went in the message (a video). gone: it is no longer kept.
export type FileMessage = { id: string; at: number; role: "file"; file: string; name: string; image?: true; summary: string; gone?: true };
// A line the chat shows that nobody typed or wrote as a reply (an Antigravity session's, or a model switch):
// why a reply failed (kind "error"), a message from another session (kind "peer", its text in body), or a
// model/tool switch divider (kind "switch", optional handoff file or inline inPlace flag). Apps that don't know it drop it.
export type NoticeMessage =
  | { id: string; at: number; role: "notice"; kind: "error" | "peer"; text: string; body?: string }
  | { id: string; at: number; role: "notice"; kind: "switch"; text: string; file?: string; inPlace?: true };
export type ChatMessage =
  | { id: string; at: number; role: "user"; text: string }
  | { id: string; at: number; role: "assistant"; text: string; model?: string; durationMs?: number }
  | { id: string; at: number; role: "compacted" }
  | ToolMessage
  | ShellMessage
  | VisualMessage
  | FileMessage
  | NoticeMessage;

// tools: tool_use id -> its message, so a later result can fill it in (then it's dropped).
// shells: the same for ! commands, by the command's entry (its output's entry is a child of it).
// parse: how a line becomes messages, for a log that isn't Claude's (agychat.ts); Claude's by default.
export type ChatScan = {
  offset: number;
  dir: string;
  tools: Map<string, ToolMessage>;
  shells: Map<string, ShellMessage>;
  parse?: (line: string, s: ChatScan) => ChatMessage[];
  notice?: string; // an Antigravity log's last error notice, until a message comes: the same error again isn't shown twice
  effort?: string;
  cost?: number;
  seenUsage?: Set<string>;
  lastAssistant?: Extract<ChatMessage, { role: "assistant" }>;
  agyModel?: string;
  codexModel?: string;
  codexTotals?: { input: number; cached: number; output: number };
  prices?: Record<string, Entry>;
};
export const newScan = (dir: string): ChatScan => ({ offset: 0, dir, tools: new Map(), shells: new Map() });

// Never between the two halves of an emoji: a lone surrogate can make the phone reject the whole frame.
export const cut = (s: string, n: number) => s.slice(0, /[\ud800-\udbff]/.test(s[n - 1] ?? "") ? n - 1 : n);

const CAP = 20_000;
export const cap = (s: string) => (s.length > CAP ? cut(s, CAP) + "\n… (cut)" : s);
export const str = (v: unknown) => (typeof v === "string" ? v : "");

// Command wrappers (<command-name>), command output and system reminders all start with a tag;
// what a person types doesn't (the same rule titles use).
const typed = (t: unknown): t is string => typeof t === "string" && t.trim() !== "" && !t.startsWith("<");

const fileMessage = (id: string, at: number, file: string, image: boolean): FileMessage => ({
  id,
  at,
  role: "file",
  file,
  name: basename(file),
  ...(image && { image: true as const }),
  summary: `Sent ${basename(file)}`,
  ...(!existsSync(file) && { gone: true as const }),
});

// Claude Code's note of where an attached picture came from, one per picture, in an entry of its own after the prompt.
const PICTURE_FROM = /^\[Image: source: (.+)\]$/;

// A prompt's text without what stands for its files: the marks of attached pictures ([Image #1]), and the paths of
// files in the uploads folder (a video's, typed in with the message), which are given back as `files`.
function withoutFiles(text: string, pictures: boolean): { text: string; files: string[] } {
  if (pictures) text = text.replace(/\[Image #\d+\] ?/g, "");
  const files: string[] = [];
  if (text.includes("/.blimp/uploads/")) {
    const dir = uploadsDir();
    text = text
      .split(/(\s+)/)
      .filter((word) => !(word.startsWith(dir + "/") && dirname(word) === dir && files.push(word)))
      .join("");
  }
  return { text: text.trim(), files };
}

export const rel = (p: string, dir: string) => (dir && p.startsWith(dir + "/") ? p.slice(dir.length + 1) : p);

export function toolSummary(name: string, input: any, dir: string): string {
  switch (name) {
    case "Bash":
      return `Ran \`${cut(str(input?.command).split("\n")[0], 80)}\``;
    case "Edit":
    case "MultiEdit":
      return `Edited ${rel(str(input?.file_path), dir)}`;
    case "NotebookEdit":
      return `Edited ${rel(str(input?.notebook_path), dir)}`;
    case "Write":
      return `Wrote ${rel(str(input?.file_path), dir)}`;
    case "Read":
      return `Read ${rel(str(input?.file_path), dir)}`;
    case "Grep":
    case "Glob":
      return `Searched for ${str(input?.pattern)}`;
    case "Task":
    case "Agent":
      return `Agent: ${str(input?.description)}`;
    case "mcp__blimp__show":
      return `Showing ${cut(str(input?.title), 80)}`;
    // The sign-in tool (a separate program): its only input is a saved login's name, never a secret.
    case "mcp__signin__fill_login":
      return `Sign in to ${cut(str(input?.site), 80)}`;
    default:
      return name;
  }
}

const toolTitle = (name: string, input: any) => (name === "Bash" ? cut(str(input?.description).trim(), 80) : "");

const toolInput = (name: string, input: any) => cap(name === "Bash" ? str(input?.command) : JSON.stringify(input ?? {}, null, 2));

const SHOW = "mcp__blimp__show";

// A show call whose result says which visual it made: that visual, under the call's id. Anything else: undefined.
function visualOf(t: ToolMessage, result: string, error: boolean): VisualMessage | undefined {
  const id = /^Shown on the phone and the Mac\. visual: ([0-9a-f]{12})$/m.exec(result)?.[1];
  if (t.name !== SHOW || error || !id || !isVisualId(id)) return;
  let title = "";
  try {
    title = str(JSON.parse(t.input)?.title).trim();
  } catch {} // an input cut at 20 000 characters isn't JSON: no title
  title ||= "Visual";
  return { id: t.id, at: t.at, role: "visual", title, visual: id, summary: `Showed ${title}`, ...(!isKept(id) && { gone: true as const }) };
}

// What's between <tag> and the last </tag>: output can itself print the closing tag.
const inTag = (c: string, tag: string) => {
  const a = c.indexOf(`<${tag}>`);
  const b = c.lastIndexOf(`</${tag}>`);
  return a < 0 || b < a ? "" : c.slice(a + tag.length + 2, b);
};

function resultText(c: unknown): string {
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  return c.map((b: any) => (b?.type === "text" ? str(b.text) : b?.type === "image" ? "[image]" : "")).join("\n");
}

export const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);

// USD cost of a single Claude assistant reply line, deduped across multi-block lines (same rule as usage/scan.ts).
export function claudeLineCost(r: any, seen: Set<string>, extra: Record<string, Entry>): number | undefined {
  const m = r?.message;
  const u = m?.usage;
  if (r?.type !== "assistant" || !u || typeof u !== "object" || typeof m?.model !== "string" || m.model === "<synthetic>") return;
  if (m.id) {
    const key = `${m.id}:${r.requestId ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
  }
  const write1h = num(u.cache_creation?.ephemeral_1h_input_tokens);
  const c = {
    replies: 1,
    input: num(u.input_tokens),
    output: num(u.output_tokens),
    cacheRead: num(u.cache_read_input_tokens),
    write5m: Math.max(0, num(u.cache_creation_input_tokens) - write1h),
    write1h,
  };
  const long = entryFor(m.model, extra)?.long;
  const tier = u.speed === "fast" ? "fast" : long && c.input + c.cacheRead + c.write5m + c.write1h > long.over ? "long" : "";
  return costOf(c, m.model, tier, extra);
}

export function messagesFromLine(line: string, s: ChatScan): ChatMessage[] {
  let r: any;
  try {
    r = JSON.parse(line);
  } catch {
    return [];
  }
  const at = Date.parse(r?.timestamp) || 0;
  const c = r?.message?.content;
  const out: ChatMessage[] = [];
  // Trailing turn_duration attaches to the turn's latest assistant message under the same id.
  if (r?.type === "system" && r.subtype === "turn_duration" && typeof r.durationMs === "number" && r.durationMs >= 0) {
    if (!s.lastAssistant) return [];
    const updated = { ...s.lastAssistant, durationMs: r.durationMs };
    s.lastAssistant = undefined;
    return [updated];
  }
  // Claude Code writes a compaction's summary as a prompt; the chat shows one line instead.
  if (r?.type === "user" && r.isCompactSummary) {
    s.lastAssistant = undefined;
    return [{ id: r.uuid, at, role: "compacted" }];
  }
  // A ! command is a prompt that's only <bash-input>; its output, the next entry, is only <bash-stdout> and <bash-stderr>.
  if (r?.type === "user" && typeof c === "string" && c.startsWith("<bash-input>")) {
    const m: ShellMessage = { id: r.uuid, at, role: "shell", input: cap(inTag(c, "bash-input").trim()) };
    s.shells.set(r.uuid, m);
    return [{ ...m }];
  }
  if (r?.type === "user" && typeof c === "string" && c.startsWith("<bash-stdout>")) {
    const m = s.shells.get(r.parentUuid);
    if (!m) return [];
    s.shells.delete(r.parentUuid);
    m.output = cap([inTag(c, "bash-stdout"), inTag(c, "bash-stderr")].map((t) => t.replace(/\n+$/, "")).filter(Boolean).join("\n"));
    return [{ ...m }];
  }
  // The pictures a prompt came with, from the uploads folder: a card each (what Claude Code attached from the
  // Mac's drop or the phone's message). Its other notes to itself aren't shown.
  if (r?.type === "user" && r.isMeta && Array.isArray(c)) {
    c.forEach((b: any, i: number) => {
      const from = b?.type === "text" && typeof b.text === "string" && b.text.includes("/.blimp/uploads/") ? PICTURE_FROM.exec(b.text)?.[1] : undefined;
      if (from && dirname(from) === uploadsDir()) out.push(fileMessage(`${r.uuid}#${i}`, at, from, true));
    });
    return out;
  }
  if (r?.type === "user" && !r.isMeta) {
    const pictures = Array.isArray(r.imagePasteIds) && r.imagePasteIds.length > 0;
    const isPrompt = typeof c === "string" ? typed(c) : Array.isArray(c) && (pictures || c.some((b: any) => b?.type === "text" && typed(b.text)));
    if (isPrompt) s.lastAssistant = undefined;
    // What you typed, with its files as cards after it (a video's path; the pictures' come in the next entry).
    const said = (id: string, words: string): ChatMessage[] => {
      if (!typed(words)) return [];
      const { text, files } = withoutFiles(words, pictures);
      return [...(text ? [{ id, at, role: "user" as const, text }] : []), ...files.map((f, k) => fileMessage(`${id}f${k}`, at, f, false))];
    };
    if (typeof c === "string") return said(r.uuid, c);
    if (!Array.isArray(c)) return [];
    c.forEach((b: any, i: number) => {
      if (b?.type === "text") out.push(...said(`${r.uuid}#${i}`, b.text));
      if (b?.type === "tool_result") {
        const t = s.tools.get(b.tool_use_id);
        if (!t) return;
        s.tools.delete(b.tool_use_id);
        t.output = cap(resultText(b.content));
        if (b.is_error) t.error = true;
        if (at > 0) t.doneAt = at;
        const u = r.toolUseResult;
        if (u && typeof u === "object") {
          if (!b.is_error && Array.isArray(u.structuredPatch)) {
            const patched = diffFromStructuredPatch(u.structuredPatch, str(u.filePath) || t.diff?.path || "", s.dir);
            if (patched) t.diff = patched;
          }
          const agentId = str(u.agentId);
          const isAsync = u.status === "async_launched";
          if (agentId || isAsync) {
            t.agent = {
              ...t.agent,
              ...(agentId && { id: agentId }),
              ...(isAsync && { async: true }),
            };
          }
        }
        out.push(visualOf(t, t.output, !!b.is_error) ?? { ...t });
      }
    });
  } else if (r?.type === "assistant") {
    const eff = str(r.effort ?? r.perTurnEffort).trim().toLowerCase();
    if (eff) s.effort = eff;
    const cost = claudeLineCost(r, (s.seenUsage ??= new Set()), (s.prices ??= readPrices().extra));
    if (cost !== undefined) s.cost = (s.cost ?? 0) + cost;
    if (!Array.isArray(c)) return out;
    const rawModel = str(r.message?.model).trim();
    const model = rawModel && rawModel !== "<synthetic>" ? rawModel : undefined;
    c.forEach((b: any, i: number) => {
      const id = `${r.uuid}#${i}`;
      if (b?.type === "text" && str(b.text).trim()) {
        const m: Extract<ChatMessage, { role: "assistant" }> = { id, at, role: "assistant", text: b.text, ...(model && { model }) };
        s.lastAssistant = m;
        out.push({ ...m });
      }
      if (b?.type === "tool_use") {
        const name = str(b.name);
        const title = toolTitle(name, b.input);
        const diff = diffFromToolInput(name, b.input, s.dir);
        const role = str(b.input?.subagent_type).trim();
        const agent: AgentInfo | undefined = name === "Agent" || name === "Task" ? { ...(role && { role }) } : undefined;
        const t: ToolMessage = {
          id,
          at,
          role: "tool",
          name,
          summary: toolSummary(name, b.input, s.dir),
          ...(title && { title }),
          input: toolInput(name, b.input),
          ...(diff && { diff }),
          ...(agent && { agent }),
        };
        s.tools.set(b.id, t);
        out.push({ ...t });
      }
    });
  }
  return out;
}

// Transcripts only grow (Claude's, and agy's: docs/DESIGN.md). Read the complete lines added since the last read; an unfinished last
// line is read next time, once it ends. At most max bytes, unless one line is longer than that.
export function readAppended(file: string, s: ChatScan, max = Infinity): ChatMessage[] {
  const size = statSync(file).size;
  if (size < s.offset) {
    const { parse, prices } = s;
    Object.assign(s, newScan(s.dir), {
      parse,
      prices,
      notice: undefined,
      effort: undefined,
      cost: undefined,
      seenUsage: undefined,
      lastAssistant: undefined,
      agyModel: undefined,
      codexModel: undefined,
      codexTotals: undefined,
    }); // rewritten shorter: start over
  }
  if (size === s.offset) return [];
  const fd = openSync(file, "r");
  try {
    for (let len = Math.min(size - s.offset, max); ; len = Math.min(size - s.offset, len * 2)) {
      const buf = Buffer.alloc(len);
      const n = readSync(fd, buf, 0, buf.length, s.offset);
      const end = buf.lastIndexOf(10, n - 1);
      if (end < 0 && n === len && len < size - s.offset) continue; // a line longer than len
      if (end < 0) return [];
      s.offset += end + 1;
      return buf
        .toString("utf8", 0, end)
        .split("\n")
        .flatMap((l) => (s.parse ?? messagesFromLine)(l, s));
    }
  } finally {
    closeSync(fd);
  }
}

const TRANSCRIPT_CACHE_MAX = 48;
const TRANSCRIPT_MIN_CAP = 200;

type TranscriptCacheEntry = {
  ino: number;
  size: number;
  mtimeMs: number;
  cap: number;
  scan: ChatScan;
  messages: ChatMessage[];
};

const transcriptCache = new Map<string, TranscriptCacheEntry>();
const parserIds = new WeakMap<Function, number>();
let nextParserId = 1;

function parserIdOf(fn: Function): number {
  let id = parserIds.get(fn);
  if (id === undefined) {
    id = nextParserId++;
    parserIds.set(fn, id);
  }
  return id;
}

function cloneScan(src: ChatScan): ChatScan {
  const tools = new Map<string, ToolMessage>();
  for (const [k, v] of src.tools) {
    tools.set(k, {
      ...v,
      ...(v.diff && { diff: { ...v.diff, lines: v.diff.lines.slice() } }),
      ...(v.agent && { agent: { ...v.agent } }),
    });
  }
  const shells = new Map<string, ShellMessage>();
  for (const [k, v] of src.shells) shells.set(k, { ...v });
  return {
    offset: src.offset,
    dir: src.dir,
    tools,
    shells,
    ...(src.parse && { parse: src.parse }),
    ...(src.notice !== undefined && { notice: src.notice }),
    ...(src.effort !== undefined && { effort: src.effort }),
    ...(src.cost !== undefined && { cost: src.cost }),
    ...(src.seenUsage && { seenUsage: new Set(src.seenUsage) }),
    ...(src.lastAssistant && { lastAssistant: { ...src.lastAssistant } }),
    ...(src.agyModel !== undefined && { agyModel: src.agyModel }),
    ...(src.codexModel !== undefined && { codexModel: src.codexModel }),
    ...(src.codexTotals && { codexTotals: { ...src.codexTotals } }),
    ...(src.prices && { prices: src.prices }),
  };
}

function assignScan(target: ChatScan, src: ChatScan) {
  const c = cloneScan(src);
  target.offset = c.offset;
  target.dir = c.dir;
  target.tools = c.tools;
  target.shells = c.shells;
  target.parse = c.parse;
  target.notice = c.notice;
  target.effort = c.effort;
  target.cost = c.cost;
  target.seenUsage = c.seenUsage;
  target.lastAssistant = c.lastAssistant;
  target.agyModel = c.agyModel;
  target.codexModel = c.codexModel;
  target.codexTotals = c.codexTotals;
  target.prices = c.prices;
}

function refreshGone(list: ChatMessage[]): ChatMessage[] {
  let changed = false;
  const out = list.map((m) => {
    if (m.role === "file") {
      const gone = !existsSync(m.file);
      if (Boolean(m.gone) !== gone) {
        changed = true;
        if (gone) return { ...m, gone: true as const };
        const { gone: _, ...rest } = m;
        return rest;
      }
    } else if (m.role === "visual") {
      const gone = !isKept(m.visual);
      if (Boolean(m.gone) !== gone) {
        changed = true;
        if (gone) return { ...m, gone: true as const };
        const { gone: _, ...rest } = m;
        return rest;
      }
    }
    return m;
  });
  return changed ? out : list.slice();
}

function setTranscriptCache(key: string, entry: TranscriptCacheEntry) {
  if (transcriptCache.has(key)) transcriptCache.delete(key);
  else if (transcriptCache.size >= TRANSCRIPT_CACHE_MAX) {
    transcriptCache.delete(transcriptCache.keys().next().value!);
  }
  transcriptCache.set(key, entry);
}

export function clearTranscriptCache(): void {
  transcriptCache.clear();
}

// The last n messages of a whole transcript (50-100 MB is common). Read a chunk at a time, with a
// turn of the event loop between chunks, so terminals on the same thread keep streaming; only n
// messages are kept. From the start, so tool results still find their calls. Stops early if gone().
// Caches the incremental ChatScan + tail messages per file so re-opens read only newly appended bytes.
export async function readLast(file: string, s: ChatScan, n: number, chunk = 4 << 20, gone = () => false): Promise<ChatMessage[]> {
  if (s.offset !== 0) {
    let list: ChatMessage[] = [];
    for (;;) {
      const from = s.offset;
      list = mergeById(list, readAppended(file, s, chunk)).slice(-n);
      if (s.offset === from || gone()) return list;
      await Bun.sleep(0);
    }
  }

  const st = statSync(file);
  const key = `${parserIdOf(s.parse ?? messagesFromLine)}\0${file}\0${s.dir}`;
  const hit = transcriptCache.get(key);

  if (hit && hit.ino === st.ino && hit.cap >= n && st.size === hit.size && st.mtimeMs === hit.mtimeMs) {
    transcriptCache.delete(key);
    transcriptCache.set(key, hit);
    assignScan(s, hit.scan);
    return refreshGone(hit.messages.slice(-n));
  }

  let cap = Math.max(n, TRANSCRIPT_MIN_CAP);
  let workScan: ChatScan;
  let list: ChatMessage[];

  if (hit && hit.ino === st.ino && hit.cap >= n && st.size > hit.size && st.size >= hit.scan.offset) {
    cap = hit.cap;
    workScan = cloneScan(hit.scan);
    if (s.prices) workScan.prices = s.prices;
    list = hit.messages.slice();
  } else {
    workScan = cloneScan(s);
    list = [];
  }

  const startOffset = workScan.offset;
  let truncatedMidScan = false;
  for (;;) {
    const from = workScan.offset;
    const batch = readAppended(file, workScan, chunk);
    if (workScan.offset < from) {
      truncatedMidScan = true;
      list = batch.slice(-cap);
    } else {
      list = mergeById(list, batch).slice(-cap);
    }
    if (workScan.offset === from || gone()) break;
    await Bun.sleep(0);
  }

  assignScan(s, workScan);
  if (!gone() && !truncatedMidScan && workScan.offset >= startOffset) {
    try {
      const endStat = statSync(file);
      const cur = transcriptCache.get(key);
      if (endStat.ino === st.ino && (!cur || cur.ino !== endStat.ino || cur.cap < cap || workScan.offset >= cur.scan.offset)) {
        setTranscriptCache(key, {
          ino: endStat.ino,
          // Record the exact parsed byte offset as size so any bytes appended after readAppended
          // (or an unfinished trailing line) take the incremental branch on the next call.
          size: workScan.offset,
          mtimeMs: endStat.mtimeMs,
          cap,
          scan: cloneScan(workScan),
          messages: list.slice(),
        });
      }
    } catch {}
  }

  return refreshGone(list.slice(-n));
}

export function mergeById(list: ChatMessage[], add: ChatMessage[]): ChatMessage[] {
  const out = [...list];
  const at = new Map(out.map((m, i) => [m.id, i]));
  for (const m of add) {
    const i = at.get(m.id);
    if (i === undefined) at.set(m.id, out.push(m) - 1);
    else out[i] = m;
  }
  return out;
}

const TAIL_CHUNK = 64 * 1024;
const TAIL_MAX_BYTES = 8 * 1024 * 1024;

function matchTailBlock<T>(text: string, matchLine: (line: string) => T | undefined): T | undefined {
  if (!text) return undefined;
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line) continue;
    const matched = matchLine(line);
    if (matched !== undefined) return matched;
  }
  return undefined;
}

/** Scans a JSONL file backwards from EOF in 64 KB chunks (up to 8 MB) and returns the newest matching line value. */
export function scanJsonlTail<T>(
  file: string,
  size: number,
  matchLine: (line: string) => T | undefined,
  maxBytes = TAIL_MAX_BYTES,
  chunkSize = TAIL_CHUNK,
): T | undefined {
  if (size <= 0) return undefined;
  const fd = openSync(file, "r");
  try {
    let end = size;
    const minOffset = Math.max(0, size - maxBytes);
    let tail: Buffer = Buffer.alloc(0);
    while (end > minOffset) {
      const start = Math.max(minOffset, end - chunkSize);
      const len = end - start;
      const buf = Buffer.allocUnsafe(len);
      const n = readSync(fd, buf, 0, len, start);
      if (n <= 0) break;
      const slice = n === len ? buf : buf.subarray(0, n);
      const chunk = tail.length > 0 ? Buffer.concat([slice, tail]) : slice;
      if (start > 0) {
        const firstNl = chunk.indexOf(10);
        if (firstNl < 0) {
          tail = Buffer.from(chunk);
          end = start;
          continue;
        }
        tail = Buffer.from(chunk.subarray(0, firstNl));
        const res = matchTailBlock(chunk.subarray(firstNl + 1).toString("utf8"), matchLine);
        if (res !== undefined) return res;
      } else {
        tail = Buffer.alloc(0);
        const res = matchTailBlock(chunk.toString("utf8"), matchLine);
        if (res !== undefined) return res;
      }
      end = start;
    }
    return undefined;
  } finally {
    closeSync(fd);
  }
}
