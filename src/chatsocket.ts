// The chat socket (docs/DESIGN.md, Chat): a session's conversation as messages, and a way to type
// into it, for the phone. Each socket keeps one zmx client attached while it's open, at the size
// the session is shown at elsewhere: a client per message, or one of another size, upsets Claude's
// screen (the probe in the phone spec). How keys are typed is in typing.ts, shared with blimpd's own messages;
// how answers are typed is in answer.ts, shared with POST /sessions/<name>/answer. An Antigravity session's
// conversation is read from agy's own log (agychat.ts), its draft and queued messages off agy's screen (agydraft.ts).

import type { ServerWebSocket } from "bun";
import { closeSync, existsSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { agyTranscriptPath, newAgyScan } from "./agychat";
import { ANTIGRAVITY_TRUST_NOTE, ANTIGRAVITY_TRUST_REFUSAL } from "./antigravity";
import { type ChatMessage, type ChatScan, claudeLineCost, cut, newScan, readAppended, readLast } from "./chat";
import { codexTranscriptPath } from "./codex";
import { newCodexScan } from "./codexchat";
import { answer } from "./answer";
import { agyBoxText, agyDraftFrom, agyHasInputBox, agyQueuedFrom } from "./agydraft";
import { boxText, draftFrom, queuedFrom, sameStart } from "./draft";
import { cleanText } from "./prompt";
import { isClaudeKind, readKindsFile } from "./kinds";
import { chatable, claudeDir, type Session, transcriptPath, zmxOutput } from "./sessions";
import { isSwapping, isSwitching, switchRevision } from "./switcher";
import { prefixMessages, readThreadHistory, threadEffort, threadSegmentCount } from "./threads";
import { Asking, findSession, forget, release, typed, type Typist, typist, wasTyped } from "./typing";
import { isUpload, MAX_FILES } from "./uploads";
import { readPrices } from "./usage/prices";

export type SubagentScan = { offset: number; cost?: number; seen: Set<string>; mtimeMs?: number; size?: number };

export type ChatData = {
  kind: "chat";
  name: string;
  closed?: boolean;
  session?: Session;
  file?: string;
  scan?: ChatScan;
  fresh?: boolean; // sent an empty history: the transcript isn't there yet, and all of it goes out as append
  typist: Typist; // this socket's zmx client, started on the first input
  timer?: ReturnType<typeof setInterval>;
  ticks: number;
  busy?: boolean;
  ticking?: Promise<void>;
  promoting?: Promise<Session | undefined>;
  loading?: Promise<void>;
  opened?: Promise<void>;
  handling?: Set<Promise<void>>; // messages being handled: closeChat waits for them
  // The live preview of a reply (draft.ts), for a socket that asked for it (?draft=1): the Mac's, not the phone's.
  drafts?: boolean;
  unfocused?: boolean; // client hid this mounted chat: skip screen polls and tick at 1 s until active again
  draft?: string; // the text last sent, "" or undefined for none
  logged?: string; // the text of the current turn's latest assistant message
  lastReplyAt?: number; // timestamp (ms) of the latest assistant message in the active segment
  queued?: string[]; // the queued messages last sent (draft.ts queuedFrom)
  meta?: { effort?: string; cost?: number }; // the session meta last sent (?draft=1)
  subagents?: Map<string, SubagentScan>; // incremental cost scans per Claude subagent transcript
  subCost?: number; // cached subagent cost reused between 1 s subagent scans
  hot?: number; // read the screen until this time, though the status doesn't say working yet
  screen?: (name: string) => Promise<string>; // the session's screen as text; a test's stand-in
  find?: (name: string) => Promise<Session | undefined>; // session lookup; a test's stand-in
  threadsFile?: string; // persisted thread history path; a test's stand-in
  switchRev?: number; // last loaded switchRevision(name)
  segCount?: number; // prior thread segment count for ID prefixing
};

export const chatData = (name: string, drafts = false): ChatData => ({ kind: "chat", name, ticks: 0, typist: typist(name), ...(drafts && { drafts }) });

const HISTORY = 200;

// Apple's URLSessionWebSocketTask defaults to a 1 MiB receive limit (throwing EMSGSIZE on larger frames).
// Keep chat frames safely below 1 MiB so older and current iPhone builds never loop reconnecting on heavy histories.
export const MAX_FRAME_BYTES = 768 * 1024;
const SLIM_CAP = 500;
const CUT_MARK = "\n… (cut)";
const HISTORY_OVERHEAD = Buffer.byteLength('{"type":"history","messages":[]}');
const APPEND_OVERHEAD = Buffer.byteLength('{"type":"append","messages":[]}');

const slimText = (s: string) => (s.length > SLIM_CAP + CUT_MARK.length ? cut(s, SLIM_CAP) + CUT_MARK : s);

function slimMessage(m: ChatMessage): ChatMessage {
  if (m.role === "tool" || m.role === "shell") {
    const slimIn = m.input.length > SLIM_CAP + CUT_MARK.length;
    const slimOut = m.output !== undefined && m.output.length > SLIM_CAP + CUT_MARK.length;
    if (!slimIn && !slimOut) return m;
    return {
      ...m,
      ...(slimIn && { input: slimText(m.input) }),
      ...(slimOut && { output: slimText(m.output!) }),
    };
  }
  if (m.role === "notice" && m.kind !== "switch" && m.body !== undefined && m.body.length > SLIM_CAP + CUT_MARK.length) {
    return { ...m, body: slimText(m.body) };
  }
  return m;
}

function fitSingleMessage(raw: ChatMessage, budget: number): ChatMessage {
  let m = raw;
  if (Buffer.byteLength(JSON.stringify(m)) <= budget) return m;
  m = slimMessage(m);
  if (Buffer.byteLength(JSON.stringify(m)) <= budget) return m;
  if (m.role === "tool" && m.diff) {
    const { diff: _d, ...rest } = m;
    m = rest;
    if (Buffer.byteLength(JSON.stringify(m)) <= budget) return m;
  }
  const fields = (["output", "input", "body", "text"] as const)
    .filter((f) => {
      const v = (m as Record<string, unknown>)[f];
      return typeof v === "string" && v.length > CUT_MARK.length;
    })
    .sort((a, b) => ((m as Record<string, string>)[b].length) - ((m as Record<string, string>)[a].length));
  for (const field of fields) {
    const val = (m as Record<string, string>)[field];
    const empty = { ...m, [field]: CUT_MARK.trimStart() } as ChatMessage;
    if (Buffer.byteLength(JSON.stringify(empty)) > budget) {
      m = empty;
      continue;
    }
    let lo = 0;
    let hi = val.length;
    let best = empty;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const cand = { ...m, [field]: mid === 0 ? CUT_MARK.trimStart() : cut(val, mid) + CUT_MARK } as ChatMessage;
      if (Buffer.byteLength(JSON.stringify(cand)) <= budget) {
        best = cand;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best;
  }
  return m;
}

export function fitHistory(messages: ChatMessage[], maxBytes = MAX_FRAME_BYTES): ChatMessage[] {
  if (messages.length === 0) return messages;
  if (Buffer.byteLength(JSON.stringify({ type: "history", messages })) <= maxBytes) return messages;
  const out = messages.slice();
  const sizes = out.map((m) => Buffer.byteLength(JSON.stringify(m)));
  let total = HISTORY_OVERHEAD + sizes.reduce((a, b) => a + b, 0) + Math.max(0, sizes.length - 1);
  // First slim bulky tool/shell/peer bodies from oldest to newest so recent turns and all message rows stay intact.
  for (let i = 0; i < out.length && total > maxBytes; i++) {
    const slimmed = slimMessage(out[i]);
    if (slimmed === out[i]) continue;
    const nextSize = Buffer.byteLength(JSON.stringify(slimmed));
    if (nextSize >= sizes[i]) continue;
    total += nextSize - sizes[i];
    out[i] = slimmed;
    sizes[i] = nextSize;
  }
  // If still over budget, drop oldest messages while keeping at least the newest message.
  let start = 0;
  while (start < out.length - 1 && total > maxBytes) {
    total -= sizes[start] + 1;
    start++;
  }
  const kept = start > 0 ? out.slice(start) : out;
  if (kept.length === 1 && total > maxBytes) {
    kept[0] = fitSingleMessage(kept[0], Math.max(256, maxBytes - HISTORY_OVERHEAD));
  }
  return kept;
}

export function chunkAppend(messages: ChatMessage[], maxBytes = MAX_FRAME_BYTES): ChatMessage[][] {
  if (messages.length === 0) return [];
  if (Buffer.byteLength(JSON.stringify({ type: "append", messages })) <= maxBytes) return [messages];
  const chunks: ChatMessage[][] = [];
  let cur: ChatMessage[] = [];
  let curBytes = APPEND_OVERHEAD;
  for (const raw of messages) {
    let m = raw;
    let size = Buffer.byteLength(JSON.stringify(m));
    if (APPEND_OVERHEAD + size > maxBytes) {
      m = fitSingleMessage(m, Math.max(256, maxBytes - APPEND_OVERHEAD));
      size = Buffer.byteLength(JSON.stringify(m));
    }
    const extra = cur.length > 0 ? size + 1 : size;
    if (cur.length > 0 && curBytes + extra > maxBytes) {
      chunks.push(cur);
      cur = [m];
      curBytes = APPEND_OVERHEAD + size;
    } else {
      cur.push(m);
      curBytes += extra;
    }
  }
  if (cur.length > 0) chunks.push(cur);
  return chunks;
}

// The screen's last lines read for the preview: a reply longer than this loses its preview.
const SCREEN_LINES = 400;
// How long after a message is typed the screen is read, before the status says Claude is working.
const HOT_MS = 3000;

const readScreen = async (name: string) => (await zmxOutput("history", name)).split("\n").slice(-SCREEN_LINES).join("\n");

// The messages sent, in order: what the current turn's latest reply says, for telling a draft that's already logged.
function noteLogged(d: ChatData, messages: ChatMessage[]) {
  for (const m of messages) {
    if (m.role === "user") d.logged = undefined;
    else if (m.role === "assistant") {
      d.logged = m.text;
      if (m.at > (d.lastReplyAt ?? 0)) d.lastReplyAt = m.at;
    }
  }
}

// The live preview: while Claude may be writing a reply, its screen is read, and the draft on it sent when it
// changed. Not one the transcript already has: that one the client shows formatted. text "" clears the draft.
// The same read gives the messages Claude Code holds queued, sent when they changed; [] clears them. An Antigravity
// session's screen is read the same way, with agy's own layout (agydraft.ts).
const CLAUDE_SCREEN = { draftFrom, queuedFrom, boxText, who: "Claude" };
const AGY_SCREEN = { draftFrom: agyDraftFrom, queuedFrom: agyQueuedFrom, boxText: agyBoxText, who: "Antigravity" };
const screenOf = (d: ChatData) => (d.session && isAgy(d.session) ? AGY_SCREEN : CLAUDE_SCREEN);

async function sendScreen(ws: ServerWebSocket<ChatData>) {
  const d = ws.data;
  if (!d.drafts) return;
  let text = "";
  let queued: string[] = [];
  if (d.session && !isCodex(d.session)) {
    const { draftFrom, queuedFrom } = screenOf(d);
    if (d.scan && (d.session.state === "working" || Date.now() < (d.hot ?? 0) || d.draft || d.queued?.length)) {
      const screen = await (d.screen ?? readScreen)(d.name);
      const draft = draftFrom(screen);
      if (draft && !(d.logged && sameStart(draft, d.logged))) text = draft;
      queued = queuedFrom(screen);
    }
  }
  if (d.closed) return;
  if (text !== (d.draft ?? "")) {
    d.draft = text;
    send(ws, { type: "draft", text });
  }
  if (JSON.stringify(queued) !== JSON.stringify(d.queued ?? [])) {
    d.queued = queued;
    send(ws, { type: "queued", messages: queued });
  }
}

// How long Up has to bring the queue into Claude's input box, and the time between Ctrl+U presses.
const UP_MS = 2000;
const CLEAR_MS = 150;
// Ends an unqueue's presses early: the box is empty (Cleared) or still holds text after all it may take (Stuck).
class Cleared extends Error {}
class Stuck extends Error {
  constructor(
    readonly text: string,
    who: string,
  ) {
    super(`${who}'s input box still holds the text. Open the terminal.`);
  }
}

// The messages Claude Code holds queued, taken back: Up pulls them all into its input box (only while its queue shows:
// with none, Up recalls an old prompt), their text is read off the screen, and Ctrl+U empties the box, a line per one
// or two presses. One write in the typing queue, so nothing else is typed in between. Resolves with the text; throws
// why not, or Stuck (with the text) when the box couldn't be emptied.
async function unqueue(d: ChatData, id: string): Promise<string> {
  const screen = () => (d.screen ?? readScreen)(d.name);
  const { queuedFrom, boxText, who } = screenOf(d);
  let text = "";
  let presses = 0; // the most Ctrl+U the box's lines allow
  try {
    await typed(
      d.typist,
      id,
      async () => {
        const now = await (d.find ?? find)(d.name);
        if (now?.state === "waiting") throw asking(now);
        const s = await screen();
        if (!queuedFrom(s).length) throw new Error("nothing is queued any more");
        // As many Ctrl+U as could be needed for a box as tall as the screen: the presses stop once it is empty.
        return ["\x1b[A", ...Array(2 * s.split("\n").length + 4).fill("\x15")];
      },
      async (i) => {
        if (i === 1) {
          for (const end = Date.now() + UP_MS; ; await Bun.sleep(100)) {
            const s = await screen();
            text = queuedFrom(s).length ? "" : boxText(s);
            if (text) {
              const box = s.split("\n").map((l) => l.trimEnd()).flatMap((l, j) => (l.startsWith("─") ? [j] : [])).slice(-2);
              presses = 2 * (box[1] - box[0] - 1) + 4;
              return;
            }
            if (Date.now() > end) throw new Error(`${who}'s screen didn't show the queued messages in its box. Open the terminal.`);
          }
        }
        await Bun.sleep(CLEAR_MS - 50); // write waits 50 ms before each part
        if (!boxText(await screen())) throw new Cleared();
        if (i > presses) throw new Stuck(text, who);
      },
    );
  } catch (e) {
    if (e instanceof Cleared) return text;
    throw e;
  }
  // Every press typed (a box taller than the screen read): one last look.
  await Bun.sleep(CLEAR_MS);
  if (boxText(await screen())) throw new Stuck(text, who);
  return text;
}

// The files Claude Code attaches as pictures when it is pasted their path.
const PICTURE = /\.(png|jpe?g|gif|webp)$/i;
const ATTACH_MS = 5000;

// Waits until Claude Code's box shows a picture's mark it didn't before ([Image #n], read off what the typist's
// client was sent to draw, its colours and cursor moves taken out), or 5 s: then the message goes on without the
// wait, as it would have. Resolves with the marks seen so far.
async function attached(t: Typist, before: Set<string>): Promise<Set<string>> {
  const seen = () => new Set([...(t.out ?? "").replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").matchAll(/\[Image\s*#(\d+)\]/g)].map((m) => m[1]));
  for (const end = Date.now() + ATTACH_MS; ; await Bun.sleep(50)) {
    const now = seen();
    if ([...now].some((n) => !before.has(n)) || Date.now() > end) return new Set([...before, ...now]);
  }
}

const send = (ws: ServerWebSocket<ChatData>, m: object) => ws.data.closed || ws.send(JSON.stringify(m));

const find = findSession;
const findFast = (d: ChatData) => (d.find ? d.find(d.name) : findSession(d.name, { maxAgeMs: 400 }));

// A session whose conversation the socket serves: Claude's (or GLM's) transcript, agy's log, or Codex's rollout.
const isChat = (s: Session) =>
  s.kind !== "codex-login" && (s.harness !== undefined ? chatable(s.harness) : isClaudeKind(s.kind, readKindsFile().kinds));
const isAgy = (s: Session) => s.harness === "antigravity";
const isCodex = (s: Session) => s.harness === "codex";

// Where the conversation is logged (undefined until it is), and a scan that reads that log.
const logFile = (s: Session, id: string) =>
  isAgy(s) ? agyTranscriptPath(id) : isCodex(s) ? (s.transcript ?? codexTranscriptPath(id)) : transcriptPath(claudeDir(), id);
const scanFor = (s: Session) => (isCodex(s) ? newCodexScan : isAgy(s) ? newAgyScan : newScan)(s.cwd ?? s.dir);

// Refused while the session asks something, in words that name it; agy's folder trust question says what to do when
// the screen hasn't produced an answerable trust prompt yet.
const asking = (s?: Session) =>
  s && isAgy(s) && !s.prompt && s.note?.text === ANTIGRAVITY_TRUST_NOTE
    ? new Error(ANTIGRAVITY_TRUST_REFUSAL)
    : new Asking(s && isAgy(s) ? "Antigravity" : s && isCodex(s) ? "Codex" : "Claude");

// A wake can attach to zmx before agy starts reading input. Even a resumed conversation
// can have a transcript before its input box appears. Wait inside the per-session typing queue.
async function waitForCoordinatorInput(d: ChatData) {
  const end = Date.now() + 10_000;
  while (!agyHasInputBox(await (d.screen ?? readScreen)(d.name))) {
    if (d.session?.state === "waiting") throw asking(d.session);
    if (Date.now() >= end) throw new Error("Coordinator is not ready yet. No message was sent.");
    await Bun.sleep(100);
  }
}

// A session the socket can serve now. An agy or Codex session's conversation may be named at its first prompt: until
// then it is an empty chat that takes that prompt (a new id is then a reset and its history, as for any session).
const served = (s: Session) => isChat(s) && (!!s.sessionId || isAgy(s) || isCodex(s));

const SUBAGENT_CHUNK = 4 << 20;
const SUBAGENT_CACHE_MAX = 48;
const subagentCache = new Map<string, Map<string, SubagentScan>>();

function cachedSubagentMap(transcriptFile: string): Map<string, SubagentScan> {
  const hit = subagentCache.get(transcriptFile);
  if (hit) {
    subagentCache.delete(transcriptFile);
    subagentCache.set(transcriptFile, hit);
    return hit;
  }
  const map = new Map<string, SubagentScan>();
  if (subagentCache.size >= SUBAGENT_CACHE_MAX) {
    subagentCache.delete(subagentCache.keys().next().value!);
  }
  subagentCache.set(transcriptFile, map);
  return map;
}

// Cumulative USD cost across a Claude session's subagent transcripts (<transcriptBase>/subagents/agent-*.jsonl),
// incrementally scanning new bytes per subagent file. Returns undefined until at least one priced reply is seen.
export function subagentsCost(transcriptFile: string, scan: ChatScan, state: Map<string, SubagentScan> = new Map()): number | undefined {
  if (!transcriptFile.endsWith(".jsonl")) return;
  const dir = join(transcriptFile.slice(0, -".jsonl".length), "subagents");
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  const extra = (scan.prices ??= readPrices().extra);
  let total: number | undefined;
  for (const name of names) {
    if (!name.startsWith("agent-") || !name.endsWith(".jsonl")) continue;
    const path = join(dir, name);
    let stat;
    try {
      stat = statSync(path);
    } catch {
      continue;
    }
    let st = state.get(path);
    if (st && st.mtimeMs === stat.mtimeMs && st.size === stat.size) {
      if (st.cost !== undefined) total = (total ?? 0) + st.cost;
      continue;
    }
    const size = stat.size;
    if (!st || size < st.offset) {
      st = { offset: 0, seen: new Set() };
      state.set(path, st);
    }
    if (size > st.offset) {
      let fd: number | undefined;
      try {
        fd = openSync(path, "r");
        while (st.offset < size) {
          let advanced = false;
          for (let len = Math.min(size - st.offset, SUBAGENT_CHUNK); ; len = Math.min(size - st.offset, len * 2)) {
            const buf = Buffer.alloc(len);
            const n = readSync(fd, buf, 0, len, st.offset);
            const end = buf.lastIndexOf(10, n - 1);
            if (end < 0 && n === len && len < size - st.offset) continue;
            if (end < 0) break;
            st.offset += end + 1;
            advanced = true;
            for (const line of buf.toString("utf8", 0, end).split("\n")) {
              if (!line.includes('"usage"')) continue;
              let r: any;
              try {
                r = JSON.parse(line);
              } catch {
                continue;
              }
              const c = claudeLineCost(r, st.seen, extra);
              if (c !== undefined) st.cost = (st.cost ?? 0) + c;
            }
            break;
          }
          if (!advanced) break;
        }
      } catch {
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    }
    st.mtimeMs = stat.mtimeMs;
    st.size = size;
    if (st.cost !== undefined) total = (total ?? 0) + st.cost;
  }
  return total;
}

function sendMeta(ws: ServerWebSocket<ChatData>, scanSubagents = true) {
  const d = ws.data;
  if (!d.drafts || d.closed) return;
  const saved = threadEffort(d.name, d.threadsFile);
  const useSaved = !!saved && (!d.lastReplyAt || saved.at >= d.lastReplyAt);
  const rawEffort = useSaved ? saved.level : (d.scan?.effort ?? saved?.level);
  const effort = d.session?.harness === "glm" ? undefined : rawEffort;
  const mainCost = d.scan?.cost;
  let subCost = d.subCost;
  if (d.scan && d.file && !(d.session && (isAgy(d.session) || isCodex(d.session)))) {
    if (scanSubagents) {
      subCost = subagentsCost(d.file, d.scan, (d.subagents ??= cachedSubagentMap(d.file)));
      d.subCost = subCost;
    }
  } else {
    subCost = undefined;
    d.subCost = undefined;
  }
  const cost = mainCost !== undefined || subCost !== undefined ? (mainCost ?? 0) + (subCost ?? 0) : undefined;
  if (!effort && cost === undefined) return;
  const prev = d.meta;
  const sameEffort = effort === prev?.effort;
  const sameCost =
    (cost === undefined && prev?.cost === undefined) ||
    (cost !== undefined && prev?.cost !== undefined && Math.round(cost * 10000) === Math.round(prev.cost * 10000));
  if (prev && sameEffort && sameCost) return;
  d.meta = { ...(effort && { effort }), ...(cost !== undefined && { cost }) };
  send(ws, { type: "meta", ...d.meta });
}

// The current conversation from the start: the last 200 messages (stitched across model/tool switches).
function loadHistory(ws: ServerWebSocket<ChatData>): Promise<void> {
  const d = ws.data;
  const run = (async () => {
    const s = d.session!;
    d.file = undefined;
    d.scan = undefined;
    d.fresh = false;
    // The client clears its draft on a reset or a history.
    d.draft = undefined;
    d.queued = undefined;
    d.logged = undefined;
    d.lastReplyAt = undefined;
    d.meta = undefined;
    d.subagents = undefined;
    d.subCost = undefined;
    const segCount = threadSegmentCount(d.name, d.threadsFile);
    d.segCount = segCount;
    d.switchRev = switchRevision(d.name);
    if (!served(s) && !(isChat(s) && segCount > 0)) {
      // Claude asks whether to trust its folder before it has a conversation: an empty one, like a new session's.
      return void send(ws, isChat(s) && s.prompt?.kind === "trust" ? { type: "history", messages: [] } : { type: "unreadable" });
    }
    d.file = s.sessionId ? logFile(s, s.sessionId) : undefined;
    if (!d.file) {
      // A new session has no transcript until its first message: send any stitched prior segments, then tick appends.
      d.fresh = true;
      const messages =
        segCount > 0 ? await readThreadHistory(d.name, [], s.cwd ?? s.dir, HISTORY, d.threadsFile, () => !!d.closed) : [];
      if (d.closed) return;
      send(ws, { type: "history", messages: fitHistory(messages) });
      sendMeta(ws);
      return;
    }
    d.scan = scanFor(s);
    try {
      const liveMsgs = await readLast(d.file, d.scan, HISTORY, undefined, () => !!d.closed);
      if (d.closed) return;
      const messages = await readThreadHistory(d.name, liveMsgs, s.cwd ?? s.dir, HISTORY, d.threadsFile, () => !!d.closed);
      if (d.closed) return;
      noteLogged(d, liveMsgs);
      send(ws, { type: "history", messages: fitHistory(messages) });
      sendMeta(ws);
    } catch {
      d.scan = undefined;
      send(ws, { type: "unreadable" });
    }
  })().finally(() => {
    if (d.loading === run) d.loading = undefined;
  });
  d.loading = run;
  return run;
}

// Every 250 ms: new transcript lines. Every 4th: is the session still there, still the same conversation?
function tick(ws: ServerWebSocket<ChatData>, force = false) {
  const d = ws.data;
  if (d.busy || d.promoting || d.closed) return;
  const slowTick = d.ticks++ % 4 === 0;
  // Hidden mounted chats tick once a second and skip screen reads until active again.
  if (d.unfocused && !slowTick && !force) return;
  d.busy = true;
  const run = (async () => {
    try {
      if (slowTick) {
        const s = await findFast(d);
        if (d.closed) return;
        if (!s) {
          if (isSwapping(d.name)) return;
          d.closed = true;
          forget(d.name);
          return ws.close(4000, "ended");
        }
        if (isSwapping(d.name)) return;
        const prev = d.session;
        const changed =
          !!prev && (s.sessionId !== prev.sessionId || s.harness !== prev.harness || switchRevision(d.name) !== d.switchRev);
        d.session = s;
        if (!prev) {
          await loadHistory(ws);
        } else if (changed) {
          send(ws, { type: "reset" });
          await loadHistory(ws);
        } else if (isChat(s) && s.sessionId && !d.scan) {
          const file = logFile(s, s.sessionId);
          if (file && d.fresh) {
            d.file = file; // the first message was written: all of it is new
            d.scan = scanFor(s);
            d.fresh = false;
          } else if (file && existsSync(file)) await loadHistory(ws); // it wasn't readable when the socket opened
        } else if (!served(s) && isChat(s) && s.prompt?.kind === "trust" && prev.prompt?.kind !== "trust" && !d.scan && !d.fresh) {
          send(ws, { type: "history", messages: [] });
        }
      }
      if (d.file && d.scan && !isSwapping(d.name)) {
        const rawAdd: ChatMessage[] = readAppended(d.file, d.scan);
        noteLogged(d, rawAdd);
        const add = prefixMessages(rawAdd, d.segCount ?? 0);
        if (add.length) for (const chunk of chunkAppend(add)) send(ws, { type: "append", messages: chunk });
        sendMeta(ws, slowTick || add.length > 0);
      } else if (d.fresh && !isSwapping(d.name)) {
        sendMeta(ws, false);
      }
      if (!d.unfocused && !isSwapping(d.name)) await sendScreen(ws);
    } catch {
    }
  })().finally(() => {
    d.busy = false;
    if (d.ticking === run) d.ticking = undefined;
  });
  d.ticking = run;
  return run;
}

// Serializes !served -> served promotion across concurrent handle() calls and in-flight ticks so
// history framing, d.scan/d.fresh, and message order never race.
function promoteIfServed(ws: ServerWebSocket<ChatData>): Promise<Session | undefined> {
  const d = ws.data;
  if (d.promoting) return d.promoting;
  const run = (async (): Promise<Session | undefined> => {
    if (d.ticking) await d.ticking;
    if (d.closed) return undefined;
    if (d.session && served(d.session)) return d.session;
    const current = await (d.find ?? find)(d.name);
    if (d.closed) return undefined;
    if (current && served(current)) {
      d.session = current;
      await loadHistory(ws);
    }
    return current;
  })().finally(() => {
    if (d.promoting === run) d.promoting = undefined;
  });
  d.promoting = run;
  return run;
}

// Never rejects: Bun exits on an unhandled rejection from a WebSocket handler.
export function openChat(ws: ServerWebSocket<ChatData>) {
  return (ws.data.opened = start(ws).catch(() => {}));
}

async function start(ws: ServerWebSocket<ChatData>) {
  const d = ws.data;
  try {
    d.session = await findFast(d);
    if (d.closed) return;
    if (!d.session) {
      if (isSwapping(d.name)) {
        d.timer = setInterval(() => tick(ws), 250);
        return;
      }
      d.closed = true;
      return ws.close(4000, "ended");
    }
    await loadHistory(ws);
    if (d.closed) return; // closed while the history was read
    d.timer = setInterval(() => tick(ws), 250);
  } catch {
    // zmx missing or refused, the transcript folder changing under us…
    if (d.closed) return;
    d.closed = true;
    ws.close(1011, "couldn't read the session");
  }
}

// What the phone sent is typed even if the socket closes before its turn: closeChat waits for it. A
// Stop sent just before the phone's link drops still stops Claude.
export function chatMessage(ws: ServerWebSocket<ChatData>, msg: string | Buffer) {
  const handling = (ws.data.handling ??= new Set());
  const p = handle(ws, msg).finally(() => handling.delete(p));
  handling.add(p);
  return p;
}

async function handle(ws: ServerWebSocket<ChatData>, msg: string | Buffer) {
  if (typeof msg !== "string") return;
  let m: any;
  try {
    m = JSON.parse(msg);
  } catch {
    return;
  }
  const d = ws.data;
  if (m?.type === "focus" && typeof m.active === "boolean") {
    const wasUnfocused = !!d.unfocused;
    d.unfocused = !m.active;
    if (m.active && wasUnfocused && !d.closed && d.timer) void tick(ws, true);
    return;
  }
  const id = m?.id;
  if (typeof id !== "string" || !id || id.length > 100) return;
  const fail = (error: string) => send(ws, { type: "error", id, error });
  try {
    await d.opened;
    if (isSwitching(d.name) && (m.type === "input" || m.type === "answer")) {
      return fail("Switching models — try again in a moment");
    }
    if (d.promoting) await d.promoting;
    if (d.loading) await d.loading;
    if (!d.session || !served(d.session)) {
      // Before Claude has a conversation, the one thing to answer is its folder trust question.
      // Codex can also ask to review new hooks before any conversation starts.
      const current = m.type !== "interrupt" || m.at !== undefined ? await promoteIfServed(ws) : undefined;
      if (!d.session || !served(d.session)) {
        const trust = !!current && isChat(current) && current.prompt?.kind === "trust";
        const codexPrompt = !!current && isChat(current) && isCodex(current) && !!current.prompt?.answerable;
        if ((trust || codexPrompt) && m.type === "input") return fail(asking(current).message);
        const allowed =
          (trust && m.type === "answer") ||
          (codexPrompt && (m.type === "answer" || m.type === "deny" || (m.type === "interrupt" && m.at !== undefined)));
        if (!allowed) return fail("open this session on the Mac");
      }
    }
    if (d.loading) await d.loading;
    if (d.session && served(d.session) && !d.scan && !d.fresh) return fail("open this session on the Mac");
    if (m.type !== "input" && wasTyped(d.name, id)) return send(ws, { type: "ack", id });
    if (m.type === "input") {
      if (typeof m.text !== "string" || m.text.length > 100_000) return fail("text must be a string of at most 100 000 characters");
      // Photos and videos the phone uploaded for this message (uploads.ts): files in the uploads folder only.
      const files: unknown[] = m.files === undefined ? [] : Array.isArray(m.files) ? m.files : [null];
      if (files.length > MAX_FILES) return fail(`at most ${MAX_FILES} files on one message`);
      if (!files.every(isUpload)) return fail("a file isn't in blimp's uploads folder any more: add it again");
      // No control characters from the phone: ESC would end the paste early and turn the rest into key
      // presses, ctrl+\ detaches zmx's client, ctrl+C interrupts. Newlines and tabs stay; \r is a newline.
      const text = cleanText(m.text);
      // Not while Claude asks something: the Enter after the paste would confirm its highlighted choice.
      // Checked right before the paste, which goes in one write with its Enter (Claude 2.1.300 sends it,
      // queues it while working): a question can't start between them and leave the text in Claude's box.
      // Each file's path is a paste of its own first, as the Mac's drop types it: Claude Code attaches a picture
      // from a pasted path, and any other file's path stays in the message as text. It attaches a picture a moment
      // after the paste ([Image #n] in its box), and a message sent before that goes without it, so each picture
      // is waited for (attached) before the next part. Checked again for a question before each part.
      let marks = new Set<string>();
      await typed(
        d.typist,
        id,
        async () => {
          const coordinator = d.session?.coordinator && isAgy(d.session) ? d.session : undefined;
          if (coordinator) await waitForCoordinatorInput(d);
          const s = await (d.find ?? find)(d.name);
          if (coordinator && (!s?.coordinator || !isAgy(s) || s.pid !== coordinator.pid)) {
            throw new Error("The coordinator session changed. Send again.");
          }
          if (s?.state === "waiting") throw asking(s);
          d.typist.out = "";
          const target = s ?? d.session;
          if (files.length === 0 && text.startsWith("!") && text.slice(1).trim().length > 0 && target && isChat(target)) {
            return ["!", "\x1b[200~" + text.slice(1).trimStart() + "\x1b[201~\r"];
          }
          return [...(files as string[]).map((f) => "\x1b[200~" + f + " \x1b[201~"), "\x1b[200~" + text + "\x1b[201~\r"];
        },
        async (part) => {
          // agy and codex show no [Image #n] mark to wait for.
          const f = files[part - 1] as string | undefined;
          if (f && PICTURE.test(f) && !isAgy(d.session!) && !isCodex(d.session!)) marks = await attached(d.typist, marks);
          const s = await (d.find ?? find)(d.name);
          if (s?.state === "waiting") throw asking(s);
        },
      );
      // The reply can start before the status says working: the preview looks now.
      d.hot = Date.now() + HOT_MS;
      return send(ws, { type: "ack", id });
    }
    if (m.type === "unqueue") {
      let text: string;
      try {
        text = await unqueue(d, id);
      } catch (e) {
        if (!(e instanceof Stuck)) throw e;
        send(ws, { type: "unqueued", id, text: e.text });
        return fail(e.message);
      }
      send(ws, { type: "unqueued", id, text });
      return send(ws, { type: "ack", id });
    }
    // answer, interrupt and deny (answer.ts); anything else is "unknown message".
    await answer(d.typist, id, m);
    return send(ws, { type: "ack", id });
  } catch (e) {
    fail((e as Error).message);
  }
}

// Everything the phone sent is typed first (a message still waiting for the history, or queued behind
// another), then the client goes: killed mid-write, its last keys could be lost while the id counts as typed.
export async function closeChat(ws: ServerWebSocket<ChatData>) {
  const d = ws.data;
  d.closed = true;
  clearInterval(d.timer);
  while (d.handling?.size) await Promise.all(d.handling);
  await release(d.typist);
}
