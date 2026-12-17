// Sessions are zmx sessions. Claude Code's own files say what each one is doing:
//   <claude dir>/sessions/<pid>.json        status, keyed by the claude process id
//   <claude dir>/projects/*/<sessionId>.jsonl  transcript, where the title lives
// Both are internal Claude Code formats, not a public API, so blimp's own hooks also write
//   ~/.blimp/status/<zmx name>.json         see hooks.ts
// and a session's state comes from whichever of the two is newer.

import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { OUT_ERRORS, resetAt } from "./accounts/rules";
import { type Git, type Job, sessionActivity } from "./activity";
import { agySessionActivity } from "./agyactivity";
import { ANTIGRAVITY_TRUST_NOTE, type AntigravityPending, antigravityDir, antigravityPending, antigravityPendingText, antigravityRootId, antigravityStreamId, antigravitySummary, antigravityTrusts, conversationsMemoFile, forgetConversation, readConversationsMemo, rememberConversation } from "./antigravity";
import { ASSISTANT } from "./assistant";
import { channelsFile, promoteBindings, readChannels, resolveBinding, type SessionObservation } from "./channels";
import { parseCoordinatorName, workspaceHash } from "./coordinator";
import { type CodexSummary, codexAutoApproves, codexDir, codexFindSessionForCwd, codexSummary, codexTranscriptPath } from "./codex";
import { codexSessionActivity } from "./codexactivity";
import {
  type CodexPendingQuestion,
  codexHooksReviewPrompt,
  codexPendingQuestion,
  codexQuestionPrompt,
  codexTurnEndedAfter,
  screenCodexApprovalPrompt,
  withCodexScreenOptions,
} from "./codexprompt";
import { type Handoffs, type HandoffView, handoffLinks, readHandoffs } from "./handoff";
import { type Jobs, readJobs } from "./jobs";
import {
  customKindModel,
  effectiveKind,
  harnessOf,
  isAntigravityKind,
  isClaudeKind,
  kindLabel,
  kindsFile,
  modelLabel,
  pillFor,
  readKindsFile,
  type Harness,
  type Launch,
  type Pill,
} from "./kinds";
import { type Marker, markersFile, promoteMarker, readMarkers, shownMarker } from "./markers";
import { type Names, shownNames } from "./names";
import { type Notes, type ShownNote, shownNote, shownNotes } from "./notes";
import { type Prompt, screenPermissionPrompt, trustPrompt, withScreenOptions } from "./prompt";
import { agyPendingCall, agyPrompt, parseAgyTrust } from "./agyprompt";
import { agyLastReplied, agyStepResolved, agyTranscriptPath } from "./agychat";
import { codexLastReplied } from "./codexchat";
import { readRun, type Run } from "./runs";
import { isUnread, readSeen, type Seen } from "./seen";
import { allSwappingSnapshots, clearSwitch, swappingSnapshot, switchView, type SwitchView } from "./switcher";
import { forgetThread, readThreads, threadsFile } from "./threads";
import { type Work, withWork } from "./work";
import { type Overlap, withSiblings } from "./siblings";
import { type RelevancePing, withPings } from "./pings";
import { isWorker, readWorkers, rememberWorker, type Workers } from "./worker";

export type ZmxSession = { name: string; pid: number; clients: number; created: number; dir: string; cmd: string };

export type Session = ZmxSession & {
  // The kind it was started with (kinds.ts). Sessions from before kinds, or from outside blimp:
  // "claude" if Claude runs in it, "antigravity" if agy runs in it, else "shell".
  kind: string;
  harness: Harness;
  chat?: true; // its conversation can be shown as chat (chatsocket.ts); absent for kinds without a reader
  pill: Pill;
  marker?: Marker;
  label?: string; // the small label: Claude Code's model (Opus…), or the kind's for others but a shell: GLM, Codex…
  sessionId?: string;
  transcript?: string; // its conversation's file, for another session to read
  title: string;
  customTitle?: true; // The user named this session with /rename.
  status: string; // busy | idle | waiting | shell, or "" when Claude isn't running
  waitingFor?: string;
  updatedAt?: number; // ms
  state: State;
  stateSince?: number; // ms
  prompt?: Prompt & { at: number }; // what a waiting Claude asks (prompt.ts), and when the wait started
  unread: boolean; // Claude, agy, or Codex replied since either app last had it on screen (seen.ts)
  seenAt?: number; // newest reply timestamp (ms) marked seen across devices (seen.ts)
  note?: ShownNote; // Haiku's note on its last turn (notes.ts)
  // From its transcript (activity.ts), only when there is some: background work Claude started, how
  // full its context window is (tokens), the model of its latest reply, and the folder and branch it's working in.
  jobs?: Job[];
  context?: { used: number; limit: number };
  model?: string;
  effort?: string;
  git?: Git;
  // The folder Claude is really in, only when it isn't dir: a session Claude moved into its own worktree.
  cwd?: string;
  // One-click handoff (handoff.ts): on the session that handed off, its state, the new session and the
  // file; on that new session, the zmx name of the one it came from.
  handoff?: HandoffView;
  parent?: string;
  // The assistant (assistant.ts), and on a session it started or messaged, why and when (jobs.ts).
  assistant?: true;
  // A worker (worker.ts): started in its own worktree under the worker profile.
  worker?: true;
  job?: { reason: string; at: number };
  // Commands in Claude's latest reply, newest first (runnable.ts): what the apps' Run button offers.
  runnable?: string[];
  runnableAt?: number; // when that reply began (ms): a run started before it is for an older reply
  // A run's command, the Claude session it's for, and once it ended, when and its exit code (runs.ts).
  run?: Omit<Run, "dir">;
  // Its checkout, branch and pull requests (work.ts), when known.
  work?: Work;
  // Its last turn stopped on a usage limit (limitStop), and when the limit resets (ms) if the message said.
  limit?: { until?: number };
  // In-chat model/tool switch state (switcher.ts), when writing, swapping, or failed.
  switch?: SwitchView;
  // Active siblings in the same git repo and any detected file/branch overlaps (siblings.ts).
  siblingCount?: number;
  overlaps?: Overlap[];
  // Targeted cross-session relevance heads-ups (pings.ts).
  pings?: RelevancePing[];
  // Channel & thread overlay (channels.ts), plus launch workspace when different from dir and prior switch segment IDs.
  workspaceDir?: string;
  channelId?: string;
  pinned?: true;
  segmentIds?: string[];
  // On-demand channel coordinator (coordinator.ts); excluded from normal channel thread lists & bindings.
  coordinator?: { workspace: string; channelId: string };
};

export type State = "working" | "waiting" | "done" | "unknown";

// Whether blimpd can serve this session's conversation as chat (chatsocket.ts): Claude Code's, agy's (agychat.ts), and Codex's (codexchat.ts).
export const chatable = (harness: Harness) =>
  harness === "claude" || harness === "glm" || harness === "antigravity" || harness === "codex";

export const claudeDir = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");

// On a Mac the one the installer put in ~/.local/bin goes first: Homebrew's zmx is a different major version.
export const zmxPath = () => {
  const own = join(homedir(), ".local", "bin", "zmx");
  return process.platform === "darwin" && existsSync(own) ? own : (Bun.which("zmx") ?? own);
};

export const socketPath = () => process.env.BLIMPD_SOCKET || join(homedir(), ".blimp", "blimpd.sock");

// Where blimpd keeps its token and the hook status files: next to the socket, ~/.blimp by default.
export const blimpDir = () => dirname(socketPath());

// The login shell sessions start in.
export const loginShell = () => process.env.SHELL || userInfo().shell || "/bin/sh";

// zmx names become file names (zmx's own sockets, blimp's status files), so only allow plain ones.
export const isSafeName = (name: string) => /^[A-Za-z0-9_.-]+$/.test(name) && name !== "." && name !== "..";

// `zmx list` prints tab-separated key=value lines. The session you're in starts with "→".
// zmx 0.5 calls the folder start_dir, 0.8 calls it cwd and may give it as a file:// URL.
export function parseZmxList(out: string): ZmxSession[] {
  const rows: ZmxSession[] = [];
  for (const line of out.split("\n")) {
    const f: Record<string, string> = {};
    for (const part of line.split("\t")) {
      const m = part.match(/(\w+)=(.*)/);
      if (m) f[m[1]] = m[2];
    }
    if (!f.name) continue;
    let dir = f.cwd ?? f.start_dir ?? "";
    if (dir.startsWith("file://")) dir = decodeURIComponent(new URL(dir).pathname);
    rows.push({
      name: f.name,
      pid: Number(f.pid),
      clients: Number(f.clients ?? 0),
      created: Number(f.created ?? 0),
      dir,
      cmd: f.cmd ?? "",
    });
  }
  return rows.sort((a, b) => a.created - b.created);
}

// Title order matches Claude's own: last /rename, else last AI title, else the first thing typed,
// with blimp's own name (names.ts) after your /rename and before Claude's AI title.
// skipping: offset is inside a line longer than a chunk, which is read past without parsing.
// The same pass notes `replied`, when Claude last wrote text (ms): what makes a conversation unread.
export type TitleScan = { offset: number; skipping?: boolean; custom?: string; ai?: string; prompt?: string; replied?: number };

function scanTitle(s: TitleScan, text: string) {
  for (const line of text.split("\n")) {
    const interesting =
      line.includes('"custom-title"') || line.includes('"ai-title"') || (!s.prompt && line.includes('"type":"user"')) ||
      (line.includes('"type":"assistant"') && line.includes('"type":"text"'));
    if (!interesting) continue;
    let r: any;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    if (r.type === "custom-title" && r.customTitle) s.custom = r.customTitle;
    else if (r.type === "ai-title" && r.aiTitle) s.ai = r.aiTitle;
    else if (r.type === "user" && !s.prompt) {
      const c = r.message?.content;
      if (typeof c === "string" && !c.startsWith("<")) s.prompt = cut(c.replace(/\s+/g, " "), 70);
    } else if (r.type === "assistant" && !r.isSidechain && r.message?.model !== "<synthetic>") {
      // Text, not only tool calls; "<synthetic>" is Claude Code's own note, as after you press Esc.
      const said = Array.isArray(r.message?.content) && r.message.content.some((b: any) => b?.type === "text" && String(b.text ?? "").trim());
      const at = Date.parse(r.timestamp);
      if (said && at > (s.replied ?? 0)) s.replied = at;
    }
  }
}

const titleOf = (s: TitleScan, name?: string) => s.custom ?? name ?? s.ai ?? s.prompt ?? "(new session)";

export const pickTitle = (s: TitleScan | undefined, name?: string) => (s ? titleOf(s, name) : "(new session)");

export function titleFromTranscript(text: string, name?: string): string {
  const s: TitleScan = { offset: 0 };
  scanTitle(s, text);
  return titleOf(s, name);
}

// Transcripts only grow and can be tens of MB, and the session list is rebuilt every second.
// So each file is scanned once, then only the complete lines appended since are read,
// at most one chunk in memory at a time however long a line is (huge tool output, pasted images).
const titles = new Map<string, TitleScan>();
const TITLE_CHUNK = 16 << 20;

export function transcriptTitle(file: string, name?: string): string {
  return pickTitle(transcriptTitles(file), name);
}

// The titles a transcript has (custom, ai, first prompt), or undefined if it can't be read.
export function transcriptTitles(file: string): TitleScan | undefined {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return;
  }
  try {
    const size = statSync(file).size;
    let s = titles.get(file);
    if (!s || size < s.offset) titles.set(file, (s = { offset: 0 })); // new, or rewritten shorter
    let tail = "";
    while (s.offset < size) {
      const buf = Buffer.alloc(Math.min(TITLE_CHUNK, size - s.offset));
      const n = readSync(fd, buf, 0, buf.length, s.offset);
      if (n === 0) break;
      let start = 0;
      if (s.skipping) {
        const nl = buf.subarray(0, n).indexOf(10);
        if (nl < 0) {
          s.offset += n;
          continue;
        }
        start = nl + 1;
        s.skipping = false;
      }
      const end = buf.lastIndexOf(10, n - 1);
      if (end < start) {
        // No complete line in this chunk. Either a skipped line just ended (read again from the next one),
        // or one line fills a whole chunk (title records are small, so it can't be one: skip it),
        // or the last line is still being written.
        if (start > 0) s.offset += start;
        else if (s.offset + n < size) {
          s.skipping = true;
          s.offset += n;
        } else {
          tail = buf.toString("utf8", 0, n);
          break;
        }
        continue;
      }
      scanTitle(s, buf.toString("utf8", start, end + 1));
      s.offset += end + 1;
    }
    if (!tail) return { ...s };
    // Count an unterminated last line now, but read it again next time in case it grows.
    const t = { ...s };
    scanTitle(t, tail);
    return t;
  } finally {
    closeSync(fd);
  }
}

// Which source says what a session is doing: Claude's status file or blimp's hook file, newest wins.
export function deriveState(info: any, hook: any, createdSec = 0): { state: State; stateSince?: number } {
  let claude: { state: State; at: number } | undefined;
  if (info.waitingFor || info.status === "waiting") claude = { state: "waiting", at: 0 };
  else if (info.status === "busy" || info.status === "shell") claude = { state: "working", at: 0 };
  else if (info.status === "idle") claude = { state: "done", at: 0 };
  if (claude) claude.at = info.statusUpdatedAt ?? info.updatedAt ?? 0;

  let mine: { state: State; at: number; since: number } | undefined;
  // A hook file older than the session was left by an earlier session with the same name. Its at is when
  // it was last written, so it decides which file is newer; since (older files have none) is when its
  // state began, never before this session did.
  if (["working", "waiting", "done"].includes(hook.state) && typeof hook.at === "number" && hook.at >= createdSec * 1000)
    mine = { state: hook.state, at: hook.at, since: typeof hook.since === "number" ? Math.max(hook.since, createdSec * 1000) : hook.at };

  const best = claude && mine ? (mine.at > claude.at ? mine : claude) : (claude ?? mine);
  const since = best && ("since" in best ? best.since : best.at);
  return best ? { state: best.state, stateSince: since || undefined } : { state: "unknown" };
}

// A turn that ended on a usage limit (the hook records a StopFailure, hooks.ts) reads as done, but the
// session didn't finish: it waits for the limit to reset. Which errors mean that, and when it resets,
// are the account switcher's rules (accounts/rules.ts). Only the latest hook record counts, so the next
// one (the session works again) ends it; one older than the session is an earlier session's.
// The reset time is read at the stop's time, as the switcher does: read now, "resets 2pm" after 2pm
// would mean tomorrow. So until can be past: the limit has reset and the session hasn't gone on.
export function limitStop(hook: any, createdSec: number): { until?: number } | undefined {
  if (hook.event !== "StopFailure" || typeof hook.at !== "number" || hook.at < createdSec * 1000 || !OUT_ERRORS.includes(hook.failure)) return;
  const until = resetAt(typeof hook.message === "string" ? hook.message : undefined, hook.at);
  return until ? { until } : {};
}

function readJson(path: string): any {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
}

// sessionId -> transcript, so finding it doesn't list every project folder every second.
const transcripts = new Map<string, string>();

export function transcriptPath(dir: string, sessionId: string): string | undefined {
  const known = transcripts.get(dir + "\0" + sessionId);
  if (known && existsSync(known)) return known;
  const found = findTranscript(dir, sessionId);
  if (found) transcripts.set(dir + "\0" + sessionId, found);
  return found;
}

/** Timestamp (ms) of the latest reply in a Claude, Antigravity, or Codex conversation. */
export function repliedAtForSession(
  sessionId: string,
  cDir = claudeDir(),
  aDir = antigravityDir(),
  cxDir = codexDir(),
): number | undefined {
  if (!isSafeName(sessionId)) return undefined;
  const file = transcriptPath(cDir, sessionId);
  const cAt = file ? transcriptTitles(file)?.replied : undefined;
  if (cAt) return cAt;
  const aAt = agyLastReplied(sessionId, aDir);
  if (aAt) return aAt;
  const cxFile = codexTranscriptPath(sessionId, cxDir);
  const cxAt = cxFile ? codexLastReplied(cxFile) : undefined;
  if (cxAt) return cxAt;
  return undefined;
}

function findTranscript(dir: string, sessionId: string): string | undefined {
  const projects = join(dir, "projects");
  if (!existsSync(projects)) return;
  const hits = readdirSync(projects)
    .map((p) => join(projects, p, `${sessionId}.jsonl`))
    .filter((p) => existsSync(p));
  return hits.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
}

// Which kind each session was started with, by zmx name (only sessions that were live at the last start).
export const kindsMemoFile = () => join(blimpDir(), "session-kinds.json");

export function startedAsAntigravity(name: string, home: string): boolean {
  const kind = readJson(join(home, "session-kinds.json"))?.[name];
  return kind === "antigravity" || (typeof kind === "string" && isAntigravityKind(kind, readKindsFile(join(home, "kinds.json")).kinds));
}

// An empty live list is more likely a zmx list that failed than no sessions at all, so then nothing is dropped.
export function rememberKind(name: string, kind: string, live: string[], file = kindsMemoFile()) {
  const memo = readJson(file);
  const next: Record<string, string> = { [name]: kind };
  for (const [n, k] of Object.entries(memo)) if ((!live.length || live.includes(n)) && typeof k === "string") next[n] ??= k;
  writeFileSync(file + ".tmp", JSON.stringify(next));
  renameSync(file + ".tmp", file);
}

// Short-lived cache of `zmx history <name>` output, pre-warmed asynchronously by events.ts so
// synchronous listSessions() avoids blocking the server event loop on Bun.spawnSync.
const SCREEN_TTL_MS = 1000;
const SCREEN_WARM_FRESH_MS = 500;
const SCREEN_CACHE_MAX = 200;
const screenCache = new Map<string, { text: string; at: number }>();

const screenCacheKey = (name: string) => `${zmxCacheKey()}\0${name}`;

function readScreenSync(name: string, tailLines: number): string {
  const key = screenCacheKey(name);
  const hit = screenCache.get(key);
  let raw: string;
  if (hit && Date.now() - hit.at < SCREEN_TTL_MS) {
    raw = hit.text;
  } else {
    if (hit) screenCache.delete(key);
    const r = Bun.spawnSync([zmxPath(), "history", name], { env: zmxEnv(), stdout: "pipe", stderr: "ignore", ...ZMX_LIMIT });
    raw = r.exitedDueToTimeout ? "" : r.stdout.toString();
  }
  return raw.split("\n").slice(-tailLines).join("\n");
}

const SCREEN_RETRY_FAST_MS = 2000;
const SCREEN_RETRY_THROTTLE_MS = 1000;
const SCREEN_WARM_THROTTLE_MS = 900;

function shouldWarmScreen(entry: { checkedAt?: number; done?: boolean } | undefined, sinceAt: number, now: number): boolean {
  if (!entry) return true;
  if (entry.done) return false;
  if (now <= sinceAt + SCREEN_RETRY_FAST_MS) return true;
  return entry.checkedAt === undefined || now - entry.checkedAt >= SCREEN_WARM_THROTTLE_MS;
}

function shouldCheckScreen(
  name: string,
  entry: { checkedAt?: number; done?: boolean } | undefined,
  sinceAt: number,
  now: number,
  useWarmCache = true,
): boolean {
  if (!entry) return true;
  if (entry.done) return false;
  if (now <= sinceAt + SCREEN_RETRY_FAST_MS) return true;
  if (entry.checkedAt === undefined || now - entry.checkedAt >= SCREEN_RETRY_THROTTLE_MS) return true;
  if (!useWarmCache) return false;
  const hit = screenCache.get(screenCacheKey(name));
  return !!hit && now - hit.at < SCREEN_TTL_MS && hit.at > entry.checkedAt;
}

// A permission prompt's options come from the screen, read per wait (keyed by the hook's `at`).
// The hook can fire before Claude has drawn the dialog, so for 2 s a screen without it is retried immediately,
// then throttled to once every 1 s until the dialog renders or the wait ends.
// When a bare Notification(permission_prompt) sets waiting without hook.prompt, recover it from the screen.
const screenPrompts = new Map<string, { checkedAt: number; prompt?: Prompt; done: boolean }>();
function promptFor(name: string, hook: any, recoverBare = false): Prompt | undefined {
  const p = hook.prompt as Prompt | undefined;
  if (p && p.kind !== "permission") return p;
  if (!p && !recoverBare) return;
  const now = Date.now();
  const sinceAt = typeof hook.at === "number" ? hook.at : now;
  const key = `${zmxCacheKey()}\0${name}\0${hook.at}`;
  const hit = screenPrompts.get(key);
  if (!shouldCheckScreen(name, hit, sinceAt, now)) return hit!.prompt;
  const screen = readScreenSync(name, 120);
  const next = p ? withScreenOptions(p, screen) : screenPermissionPrompt(screen);
  const done = p ? next !== p : !!next && next.answerable;
  if (screenPrompts.size > 200) screenPrompts.clear();
  screenPrompts.set(key, { checkedAt: now, prompt: next, done });
  return next;
}

// Codex permission prompts read options from the screen (immediate retries for 2 s, then every 1 s until drawn),
// or recover from screen when hook.prompt is absent.
function codexPromptFor(name: string, hook: any): Prompt | undefined {
  const p = hook.prompt as Prompt | undefined;
  if (p && p.kind !== "permission") return p;
  const now = Date.now();
  const sinceAt = typeof hook.at === "number" ? hook.at : now;
  const key = `${zmxCacheKey()}\0${name}\0${hook.at}`;
  const hit = screenPrompts.get(key);
  if (!shouldCheckScreen(name, hit, sinceAt, now)) return hit!.prompt;
  const screen = readScreenSync(name, 120);
  const next = p ? withCodexScreenOptions(p, screen) : screenCodexApprovalPrompt(screen);
  const done = p ? next !== p : !!next && next.answerable;
  if (screenPrompts.size > 200) screenPrompts.clear();
  screenPrompts.set(key, { checkedAt: now, prompt: next, done });
  return next;
}

// A working Codex session (including auto_review / Guardian escalations or tool approvals that don't emit
// PermissionRequest) can still render an approval overlay on screen. Wait briefly after non-permission hooks
// so rapid tool calls don't poll zmx history, then throttle to once per second and keep `at` stable per wait.
const CODEX_WORKING_SCREEN_SETTLE_MS = 1500;
const codexWorkingScreens = new Map<string, { checkedAt: number; sig?: string; at?: number; prompt?: Prompt }>();
function codexWorkingPromptFor(
  name: string,
  hookAt: number,
  isPermHook: boolean,
  now = Date.now(),
): { at: number; prompt: Prompt & { at: number } } | undefined {
  if (!isPermHook && now - hookAt < CODEX_WORKING_SCREEN_SETTLE_MS) return;
  const key = `${zmxCacheKey()}\0${name}\0${hookAt}`;
  const hit = codexWorkingScreens.get(key);
  const warm = screenCache.get(screenCacheKey(name));
  const freshWarm = !!warm && now - warm.at < SCREEN_TTL_MS && (!hit || warm.at > hit.checkedAt);
  if (hit && !freshWarm && now - hit.checkedAt < SCREEN_RETRY_THROTTLE_MS) {
    return hit.prompt && hit.at !== undefined ? { at: hit.at, prompt: { ...hit.prompt, at: hit.at } } : undefined;
  }
  const screen = readScreenSync(name, 120);
  if (!screen.trim() && hit) {
    codexWorkingScreens.set(key, { ...hit, checkedAt: now });
    return hit.prompt && hit.at !== undefined ? { at: hit.at, prompt: { ...hit.prompt, at: hit.at } } : undefined;
  }
  const prompt = screenCodexApprovalPrompt(screen) ?? codexHooksReviewPrompt(screen);
  if (codexWorkingScreens.size > 200) codexWorkingScreens.clear();
  if (!prompt) {
    codexWorkingScreens.set(key, { checkedAt: now });
    return;
  }
  const sig = `${prompt.tool}\0${prompt.summary}\0${prompt.input ?? ""}`;
  const at = hit?.sig === sig && hit.at !== undefined ? hit.at : now;
  codexWorkingScreens.set(key, { checkedAt: now, sig, at, prompt });
  return { at, prompt: { ...prompt, at } };
}

// Codex's startup "Hooks need review" dialog appears before any hook fires; read screen briefly cached (~900 ms).
const codexHooksScreens = new Map<string, { read: number; prompt?: Prompt }>();
function codexHooksReviewFor(name: string): Prompt | undefined {
  const key = `${zmxCacheKey()}\0${name}`;
  const t = codexHooksScreens.get(key);
  const hit = screenCache.get(screenCacheKey(name));
  const freshWarm = !!hit && Date.now() - hit.at < SCREEN_TTL_MS && (!t || hit.at > t.read);
  if (!t || Date.now() - t.read >= 900 || freshWarm) {
    const prompt = codexHooksReviewPrompt(readScreenSync(name, 60));
    if (codexHooksScreens.size > 200) codexHooksScreens.clear();
    codexHooksScreens.set(key, { read: Date.now(), prompt });
    return prompt;
  }
  return t.prompt;
}

// Codex's interactive question (request_user_input in rollout) reads screen rows up to 2 s after first seen.
const codexQuestions = new Map<string, { at: number; seen: number; prompt?: Prompt; done?: boolean }>();
function codexQuestionFor(name: string, pending: CodexPendingQuestion, now = Date.now()): { at: number; prompt?: Prompt & { at: number } } {
  const key = `${zmxCacheKey()}\0${name}\0${pending.callId}`;
  let entry = codexQuestions.get(key);
  if (!entry) {
    if (codexQuestions.size > 200) codexQuestions.clear();
    codexQuestions.set(key, (entry = { at: pending.at || now, seen: now }));
  }
  const hit = screenCache.get(screenCacheKey(name));
  const freshWarm = !!hit && now - hit.at < SCREEN_TTL_MS && hit.at > entry.seen;
  if (!entry.done || freshWarm) {
    entry.prompt = codexQuestionPrompt(pending, readScreenSync(name, 60));
    entry.done = (!!entry.prompt && entry.prompt.answerable) || now > entry.seen + 2000;
  }
  return { at: entry.at, ...(entry.prompt && { prompt: { ...entry.prompt, at: entry.at } }) };
}

function resolveCodex(
  z: ZmxSession,
  hookSessionId: string | undefined,
  convMemo: Record<string, string>,
  codexDataDir: string,
): { matched?: CodexSummary; sessionId?: string; cx?: CodexSummary; codexTranscript?: string } {
  const matched = !(hookSessionId ?? convMemo[z.name]) && z.dir ? codexFindSessionForCwd(z.dir, z.created * 1000, codexDataDir) : undefined;
  const sessionId = hookSessionId ?? convMemo[z.name] ?? matched?.id;
  const cx = sessionId ? (matched?.id === sessionId ? matched : codexSummary(sessionId, codexDataDir)) : undefined;
  const codexTranscript = sessionId
    ? cx?.rolloutPath && existsSync(cx.rolloutPath)
      ? cx.rolloutPath
      : codexTranscriptPath(sessionId, codexDataDir)
    : undefined;
  return { matched, sessionId, cx, codexTranscript };
}

function codexAutoApproved(cx: CodexSummary | undefined, codexTranscript: string | undefined, codexDataDir: string): boolean {
  return (
    cx?.approvalPolicy === "never" ||
    cx?.approvalsReviewer === "auto_review" ||
    (!cx?.approvalsReviewer && codexAutoApproves(codexTranscript, codexDataDir))
  );
}

// What a waiting Antigravity session asks (agyprompt.ts): its call from the conversation log and its choices from the
// screen. at is when this wait (this session at this step) was first seen: the same for the whole wait, another for
// the next. The screen is retried immediately for 2 s (agy can log the wait before it draws it), then throttled to once
// every 1 s until an answerable prompt is parsed or the wait ends.
const agyAsks = new Map<string, { at: number; checkedAt?: number; prompt?: Prompt; done?: boolean }>();
const agyScreen = (name: string) => readScreenSync(name, 120);
export function agyPromptFor(
  name: string,
  pending: AntigravityPending,
  sessionId: string,
  agyDir: string,
  screen = agyScreen,
  now = Date.now(),
): { at: number; prompt?: Prompt & { at: number } } {
  const key = `${name}\0${pending.kind}\0${pending.step}`;
  let a = agyAsks.get(key);
  if (!a) {
    if (agyAsks.size > 200) agyAsks.clear();
    agyAsks.set(key, (a = { at: now }));
  }
  if (shouldCheckScreen(name, a, a.at, now, screen === agyScreen)) {
    const file = agyTranscriptPath(sessionId, agyDir);
    a.checkedAt = now;
    a.prompt = agyPrompt(pending, file ? agyPendingCall(file, pending.step) : undefined, screen(name));
    a.done = !!a.prompt && a.prompt.answerable;
  }
  return { at: a.at, ...(a.prompt && { prompt: { ...a.prompt, at: a.at } }) };
}

// Claude's folder trust question (prompt.ts) comes before its status file and any hook, so for a Claude
// session without a sessionId yet the screen is read instead, at most once a second.
const trustScreens = new Map<string, { read: number; prompt?: Prompt }>();
function trustFor(name: string): Prompt | undefined {
  let t = trustScreens.get(name);
  if (!t || Date.now() - t.read >= 1000) {
    const prompt = trustPrompt(readScreenSync(name, 60));
    if (trustScreens.size > 200) trustScreens.clear();
    trustScreens.set(name, (t = { read: Date.now(), prompt }));
  }
  return t.prompt;
}

// Antigravity's folder trust question (agyprompt.ts) comes before any hook or conversation, so while
// antigravityTrusts(dir) is false and agy hasn't moved past it, retry immediately for 2 s, then every 1 s until parsed.
const agyTrustScreens = new Map<string, { at: number; checkedAt: number; prompt?: Prompt; done: boolean }>();
function agyTrustFor(name: string, dir: string, created: number): Prompt | undefined {
  const key = `${zmxCacheKey()}\0${name}\0${dir}\0${created}`;
  const t = agyTrustScreens.get(key);
  const now = Date.now();
  if (!shouldCheckScreen(name, t, t?.at ?? now, now)) return t!.prompt;
  const parsed = parseAgyTrust(readScreenSync(name, 120));
  const prompt: Prompt | undefined = parsed
    ? { kind: "trust", folder: parsed.folder || dir, options: [...parsed.options], answerable: true }
    : undefined;
  if (agyTrustScreens.size > 200) agyTrustScreens.clear();
  agyTrustScreens.set(key, { at: t?.at ?? now, checkedAt: now, prompt, done: !!prompt && prompt.answerable });
  return prompt;
}

// A nested CLI could overwrite agy's hook status in older versions. By the time a tool
// finishes or a turn stops, agy has logged its conversation. A first prompt can still
// be waiting for that log, so always let it name a new conversation.
function resolveAgy(z: ZmxSession, id: string | undefined, event: string | undefined, memo: string | undefined, dir: string) {
  let raw = id ?? memo;
  if (id && (event === "PostToolUse" || event === "Stop") && !agyTranscriptPath(id, dir) && !antigravitySummary(id, dir)) {
    raw = antigravityStreamId(z.pid, z.created, dir) ?? memo ?? id;
  }
  const sessionId = raw ? antigravityRootId(raw, dir) : undefined;
  return { sessionId, ignoreHook: !!id && id !== sessionId };
}

// Pre-fetches screens concurrently via async zmxOutput("history", name) for sessions whose next
// listSessions() call would otherwise block on Bun.spawnSync (Claude trust prompt, waiting Claude
// permission prompt, or waiting Antigravity prompt).
export async function warmSessionScreens(
  zmxOut: string,
  dir = claudeDir(),
  statusDir = join(blimpDir(), "status"),
  agyDir = antigravityDir(),
  memoFile = kindsMemoFile(),
  convMemoFile = conversationsMemoFile(),
  kindsPath = kindsFile(),
  codexDataDir = codexDir(),
): Promise<void> {
  const rows = parseZmxList(zmxOut);
  if (!rows.length) return;
  const memo = readJson(memoFile);
  const convMemo = readConversationsMemo(convMemoFile);
  const { kinds: custom } = readKindsFile(kindsPath);
  const now = Date.now();
  const need: string[] = [];

  for (const z of rows) {
    const cached = screenCache.get(screenCacheKey(z.name));
    if (cached && now - cached.at < SCREEN_WARM_FRESH_MS) continue;

    const info = readJson(join(dir, "sessions", `${z.pid}.json`));
    const hook = isSafeName(z.name) ? readJson(join(statusDir, `${z.name}.json`)) : {};
    let kind =
      typeof memo[z.name] === "string"
        ? memo[z.name]
        : info.sessionId || /\bclaude\b/.test(z.cmd)
          ? "claude"
          : /\bagy\b/.test(z.cmd)
            ? "antigravity"
            : /\bcodex\b/.test(z.cmd)
              ? "codex"
              : "shell";
    if (kind === "shell" && info.sessionId) kind = "claude";
    else if (kind === "shell" && /\bagy\b/.test(z.cmd)) kind = "antigravity";
    else if (kind === "shell" && /\bcodex\b/.test(z.cmd)) kind = "codex";

    const isClaude = isClaudeKind(kind, custom);
    const isAgy = isAntigravityKind(kind, custom);
    const harness = harnessOf(kind, custom);
    const isCodex = harness === "codex" && kind !== "codex-login";
    const hookFresh = typeof hook.at === "number" && hook.at >= z.created * 1000;
    const hookSessionId = hookFresh && typeof hook.sessionId === "string" && hook.sessionId ? (hook.sessionId as string) : undefined;

    if (!info.sessionId && z.pid > 0 && (isClaude || /\bclaude\b/.test(z.cmd))) {
      const t = trustScreens.get(z.name);
      if (!t || now - t.read >= 900) {
        need.push(z.name);
        continue;
      }
    }

    if (!isCodex && hookFresh && hook.state === "waiting" && (hook.prompt?.kind === "permission" || (isClaude && !hook.prompt))) {
      const st = deriveState(info, hook, z.created);
      const entry = screenPrompts.get(`${zmxCacheKey()}\0${z.name}\0${hook.at}`);
      if (st.state === "waiting" && shouldWarmScreen(entry, hook.at as number, now)) {
        need.push(z.name);
        continue;
      }
    }

    if (isCodex) {
      if (!hookFresh) {
        const t = codexHooksScreens.get(`${zmxCacheKey()}\0${z.name}`);
        if (!t || now - t.read >= 900) {
          need.push(z.name);
          continue;
        }
      }
      const { cx, codexTranscript } = resolveCodex(z, hookSessionId, convMemo, codexDataDir);
      const codexEnded =
        hookFresh &&
        (hook.state === "waiting" || hook.state === "working") &&
        !!codexTranscript &&
        !!codexTurnEndedAfter(codexTranscript, hook.at as number);
      if (
        hookFresh &&
        !codexEnded &&
        hook.state === "waiting" &&
        (hook.prompt?.kind === "permission" || !hook.prompt) &&
        !(hook.event === "PermissionRequest" && codexAutoApproved(cx, codexTranscript, codexDataDir))
      ) {
        const entry = screenPrompts.get(`${zmxCacheKey()}\0${z.name}\0${hook.at}`);
        if (shouldWarmScreen(entry, hook.at as number, now)) {
          need.push(z.name);
          continue;
        }
      } else if (!codexEnded) {
        const q = codexTranscript ? codexPendingQuestion(codexTranscript) : undefined;
        if (q && !codexQuestions.get(`${zmxCacheKey()}\0${z.name}\0${q.callId}`)?.done) {
          need.push(z.name);
          continue;
        }
        const isWorkingCodex =
          hookFresh &&
          (hook.state === "working" ||
            (hook.state === "waiting" && hook.event === "PermissionRequest" && codexAutoApproved(cx, codexTranscript, codexDataDir)));
        if (isWorkingCodex && (hook.event === "PermissionRequest" || now - (hook.at as number) >= CODEX_WORKING_SCREEN_SETTLE_MS)) {
          const entry = codexWorkingScreens.get(`${zmxCacheKey()}\0${z.name}\0${hook.at}`);
          if (!entry || now - entry.checkedAt >= SCREEN_WARM_THROTTLE_MS) {
            need.push(z.name);
            continue;
          }
        }
      }
    }

    if (isAgy) {
      const { sessionId, ignoreHook } = resolveAgy(z, hookSessionId, hook.event, convMemo[z.name], agyDir);
      const effectiveHookFresh = hookFresh && !ignoreHook;
      const agy = sessionId ? antigravitySummary(sessionId, agyDir) : undefined;
      const agyPast = effectiveHookFresh || (agy?.updatedAt ?? 0) > z.created * 1000;
      const agyTrust = !agyPast && !!z.dir && antigravityTrusts(z.dir, agyDir) === false;
      if (agyTrust) {
        const t = agyTrustScreens.get(`${zmxCacheKey()}\0${z.name}\0${z.dir}\0${z.created}`);
        if (shouldWarmScreen(t, t?.at ?? now, now)) {
          need.push(z.name);
          continue;
        }
      } else if (sessionId) {
        const rawAgyWait = agy?.status === "CASCADE_RUN_STATUS_RUNNING" ? antigravityPending(z.pid, z.created, agyDir) : undefined;
        const agyWait = rawAgyWait && !agyStepResolved(sessionId, rawAgyWait.step, agyDir) ? rawAgyWait : undefined;
        const agyAsk = agyWait ? agyAsks.get(`${z.name}\0${agyWait.kind}\0${agyWait.step}`) : undefined;
        if (agyWait && shouldWarmScreen(agyAsk, agyAsk?.at ?? now, now)) {
          need.push(z.name);
        }
      }
    }
  }

  if (!need.length) return;
  const fetched = await Promise.all(
    need.map(async (name) => [name, await zmxOutput("history", name).catch(() => "")] as const),
  );
  const at = Date.now();
  if (screenCache.size + fetched.length > SCREEN_CACHE_MAX) screenCache.clear();
  for (const [name, text] of fetched) screenCache.set(screenCacheKey(name), { text, at });
}

const WORKTREE_MAIN_TTL_MS = 60_000;
const worktreeMainCache = new Map<string, { at: number; main?: string }>();

function readLinkedWorktreeMain(dir: string): string | undefined {
  let cur = realDir(dir);
  for (;;) {
    const dotGit = join(cur, ".git");
    try {
      const st = lstatSync(dotGit);
      if (st.isDirectory()) return undefined;
      if (st.isFile()) {
        const raw = readFileSync(dotGit, "utf8");
        const m = /^gitdir:\s*(.+)$/m.exec(raw);
        if (!m) return undefined;
        const gitDir = realDir(resolve(cur, m[1].trim()));
        try {
          const commonRel = readFileSync(join(gitDir, "commondir"), "utf8").trim();
          const common = realDir(resolve(gitDir, commonRel));
          if (basename(common) === ".git") return dirname(common);
        } catch {}
        return undefined;
      }
    } catch {}
    const parent = dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }
}

function linkedWorktreeMain(dir: string, now = Date.now()): string | undefined {
  if (!dir) return undefined;
  const hit = worktreeMainCache.get(dir);
  if (hit && now - hit.at < WORKTREE_MAIN_TTL_MS) return hit.main;
  const main = readLinkedWorktreeMain(dir);
  if (worktreeMainCache.size > 500) worktreeMainCache.clear();
  worktreeMainCache.set(dir, { at: now, main });
  return main;
}

export function listSessions(
  dir = claudeDir(),
  zmxOut = runZmxList(),
  statusDir = join(blimpDir(), "status"),
  memoFile = kindsMemoFile(),
  names: Names = shownNames(),
  seen: Seen = readSeen(),
  notes: Notes = shownNotes(),
  activity = true, // jobs, context and git: `blimpd sessions` without --json shows none of them
  work = activity, // which session is on what (work.ts): `blimpd sessions --json` adds it itself, with withWorkNow
  handoffs: Handoffs = readHandoffs(),
  jobs: Jobs = readJobs(),
  agyDir = antigravityDir(),
  convMemoFile = conversationsMemoFile(),
  markersPath = markersFile(),
  kindsPath = kindsFile(),
  workers: Workers = readWorkers(),
  threadsPath = threadsFile(),
  codexDataDir = codexDir(),
  chFile = channelsFile(),
): Session[] {
  const memo = readJson(memoFile);
  const convMemo = readConversationsMemo(convMemoFile);
  const { kinds: custom, glm } = readKindsFile(kindsPath); // for the labels and pills, once per list
  const markers = readMarkers(markersPath);
  const threads = readThreads(threadsPath);
  let chStore = readChannels(chFile);
  const rows: Session[] = parseZmxList(zmxOut).map((z) => {
    const info = readJson(join(dir, "sessions", `${z.pid}.json`));
    const hook = isSafeName(z.name) ? readJson(join(statusDir, `${z.name}.json`)) : {};
    // A shell someone then typed `claude`, `agy`, or `codex` in becomes that kind now.
    let kind =
      typeof memo[z.name] === "string"
        ? memo[z.name]
        : info.sessionId || /\bclaude\b/.test(z.cmd)
          ? "claude"
          : /\bagy\b/.test(z.cmd)
            ? "antigravity"
            : /\bcodex\b/.test(z.cmd)
              ? "codex"
              : "shell";
    if (kind === "shell" && info.sessionId) kind = "claude";
    else if (kind === "shell" && /\bagy\b/.test(z.cmd)) kind = "antigravity";
    else if (kind === "shell" && /\bcodex\b/.test(z.cmd)) kind = "codex";

    const isClaude = isClaudeKind(kind, custom);
    const isAgy = isAntigravityKind(kind, custom);
    const harness = harnessOf(kind, custom);
    const isCodex = harness === "codex" && kind !== "codex-login";
    const hookFresh = typeof hook.at === "number" && hook.at >= z.created * 1000;
    const hookSessionId = hookFresh && typeof hook.sessionId === "string" && hook.sessionId ? (hook.sessionId as string) : undefined;
    const resolvedAgy = isAgy ? resolveAgy(z, hookSessionId, hook.event, convMemo[z.name], agyDir) : undefined;
    const effectiveHook = resolvedAgy?.ignoreHook ? {} : hook;
    const effectiveHookFresh = hookFresh && !resolvedAgy?.ignoreHook;
    const codexResolved = isCodex ? resolveCodex(z, hookSessionId, convMemo, codexDataDir) : undefined;
    const sessionId: string | undefined = resolvedAgy
      ? resolvedAgy.sessionId
      : isCodex
        ? codexResolved?.sessionId
        : (info.sessionId ?? hookSessionId ?? convMemo[z.name]);

    const file = !isAgy && !isCodex && sessionId ? transcriptPath(dir, sessionId) : undefined;
    const scan = file ? transcriptTitles(file) : undefined;
    const agy = isAgy && sessionId ? antigravitySummary(sessionId, agyDir) : undefined;
    const cx = codexResolved?.cx;
    const codexTranscript = codexResolved?.codexTranscript;
    const transcript = file ?? codexTranscript;

    // A trust question waits from the session's start: it's the first thing Claude shows.
    const trust = !info.sessionId && z.pid > 0 && (isClaude || /\bclaude\b/.test(z.cmd)) ? trustFor(z.name) : undefined;
    let st = trust ? { state: "waiting" as const, stateSince: z.created * 1000 } : deriveState(isCodex ? {} : info, effectiveHook, z.created);
    if (
      isCodex &&
      st.state === "waiting" &&
      effectiveHookFresh &&
      effectiveHook.event === "PermissionRequest" &&
      codexAutoApproved(cx, codexTranscript, codexDataDir)
    ) {
      st = { state: "working", stateSince: st.stateSince };
    }
    if (isCodex && (st.state === "waiting" || st.state === "working") && effectiveHookFresh && codexTranscript) {
      const endedAt = codexTurnEndedAfter(codexTranscript, effectiveHook.at as number);
      if (endedAt) st = { state: "done", stateSince: endedAt };
    }
    const codexHooks = isCodex && !effectiveHookFresh ? codexHooksReviewFor(z.name) : undefined;
    if (codexHooks) st = { state: "waiting", stateSince: z.created * 1000 };
    if (isAgy && st.state === "unknown" && agy?.status) {
      if (agy.status === "CASCADE_RUN_STATUS_RUNNING") st = { state: "working", stateSince: agy.updatedAt || undefined };
      else if (agy.status === "CASCADE_RUN_STATUS_IDLE") st = { state: "done", stateSince: agy.updatedAt || undefined };
    }
    // agy fires no Stop hook after a refused command or Esc: its hook still says working while the conversation went
    // IDLE after it. A prompt just sent has a hook newer than the conversation's last change, and stays working.
    if (isAgy && st.state === "working" && effectiveHookFresh && agy?.status === "CASCADE_RUN_STATUS_IDLE" && agy.updatedAt > (effectiveHook.at as number))
      st = { state: "done", stateSince: agy.updatedAt };
    // Hooks agy runs (a plugin can send it blimpd's) report no wait. Its own log says when it waits on an approval or a question (antigravity.ts),
    // while its conversation stays RUNNING; an answer, Esc, a new prompt or the process ending ends it, and a
    // conversation that went IDLE (denied, cancelled, finished) isn't waiting whatever the log says.
    const rawAgyWait = isAgy && agy?.status === "CASCADE_RUN_STATUS_RUNNING" ? antigravityPending(z.pid, z.created, agyDir) : undefined;
    const agyWait = rawAgyWait && !(sessionId && agyStepResolved(sessionId, rawAgyWait.step, agyDir)) ? rawAgyWait : undefined;
    if (agyWait) st = { state: "waiting", stateSince: agy!.updatedAt || undefined };
    // Before anything else, agy asks whether to trust the folder it started in, unless it is a trusted one already
    // (antigravityTrusts): waiting from the session's start until it's answered in the terminal. Only while nothing
    // says agy got past it in this session: a fresh hook (none fires while it asks) or its conversation changed since
    // the session began. Either one, and the folder blimpd checked wasn't what agy asked about (agy typed in a shell
    // elsewhere, a list edited by hand): no wait.
    const agyPast = effectiveHookFresh || (agy?.updatedAt ?? 0) > z.created * 1000;
    const agyTrust = isAgy && !agyPast && !!z.dir && antigravityTrusts(z.dir, agyDir) === false;
    if (agyTrust) st = { state: "waiting", stateSince: z.created * 1000 };

    // Only the hook knows what's asked. Claude's own status file may be the newer of the two, so
    // don't require the hook to be what set the state, only that both say waiting.
    const asked =
      !trust && !codexHooks && st.state === "waiting" && effectiveHook.state === "waiting" && effectiveHookFresh
        ? isCodex
          ? codexPromptFor(z.name, effectiveHook)
          : promptFor(z.name, effectiveHook, isClaude)
        : undefined;
    const agyTrustPrompt = agyTrust ? agyTrustFor(z.name, z.dir, z.created) : undefined;
    const agyAsk = agyWait && !agyTrust && sessionId ? agyPromptFor(z.name, agyWait, sessionId, agyDir) : undefined;
    const codexPendingQ = isCodex && !codexHooks && st.state !== "waiting" && codexTranscript ? codexPendingQuestion(codexTranscript) : undefined;
    const codexAsk = codexPendingQ ? codexQuestionFor(z.name, codexPendingQ) : undefined;
    const codexWorkingAsk =
      isCodex && !codexHooks && !codexAsk && st.state === "working" && effectiveHookFresh
        ? codexWorkingPromptFor(z.name, effectiveHook.at as number, effectiveHook.event === "PermissionRequest")
        : undefined;
    // The wait began when blimpd first saw it, the same moment as its prompt's at: a notification keyed on the wait
    // (push/rule.ts) is the same one before and after the card's choices are read off the screen.
    if (agyAsk) st = { state: "waiting", stateSince: agyAsk.at };
    if (codexAsk) st = { state: "waiting", stateSince: codexAsk.at };
    if (codexWorkingAsk) st = { state: "waiting", stateSince: codexWorkingAsk.at };
    const prompt = trust
      ? { ...trust, at: z.created * 1000 }
      : codexHooks
        ? { ...codexHooks, at: z.created * 1000 }
        : agyTrustPrompt
          ? { ...agyTrustPrompt, at: z.created * 1000 }
          : asked
            ? { ...asked, at: effectiveHook.at as number }
            : agyAsk?.prompt ?? codexAsk?.prompt ?? codexWorkingAsk?.prompt;
    // A run is listed with its Claude session's folder (it may run in a worktree of it), titled by its command.
    const run = kind === "run" && isSafeName(z.name) ? readRun(z.name) : undefined;
    const act =
      file && activity
        ? sessionActivity(file, effectiveKind(kind, custom), Date.now(), typeof info.startedAt === "number" ? info.startedAt : undefined)
        : isAgy && sessionId && activity
          ? agySessionActivity(sessionId, agyDir)
          : isCodex && codexTranscript && activity
            ? codexSessionActivity(codexTranscript, codexDataDir, Date.now(), z.created * 1000)
            : undefined;
    const customEntry = custom.find((c) => c.id === kind);
    const agyModel = isAgy ? (agy?.model ?? (customEntry ? customKindModel(customEntry.command) : undefined)) : undefined;
    const codexModel = isCodex ? cx?.model : undefined;
    const savedModel = isClaude || isAgy || isCodex ? threads[z.name]?.model : undefined;
    const replyAt = isAgy
      ? agy?.updatedAt || 0
      : isCodex
        ? cx?.updatedAt || 0
        : scan?.replied || (typeof info.updatedAt === "number" ? info.updatedAt : 0);
    const transcriptModel = isAgy ? agyModel : isCodex ? codexModel : act && "model" in act ? act.model : undefined;
    const effectiveModel = savedModel && savedModel.at >= replyAt ? savedModel.id : transcriptModel;
    const pill = pillFor(kind, effectiveModel, custom, glm.model);

    // Markers attach by sessionId when present (auto-promoting name:<zmx>), else name:<zmx>.
    const nameKey = `name:${z.name}`;
    let storedMarker = sessionId ? (Object.hasOwn(markers, sessionId) ? markers[sessionId] : undefined) : Object.hasOwn(markers, nameKey) ? markers[nameKey] : undefined;
    if (sessionId && !storedMarker && Object.hasOwn(markers, nameKey)) {
      storedMarker = markers[nameKey];
      if (promoteMarker(z.name, sessionId, markersPath)) {
        markers[sessionId] = markers[nameKey];
        delete markers[nameKey];
      }
    }
    const marker = shownMarker(storedMarker);

    const updatedAt = isAgy
      ? Math.max(agy?.updatedAt || 0, effectiveHookFresh ? (effectiveHook.at as number) : 0) || undefined
      : isCodex
        ? Math.max(cx?.updatedAt || 0, effectiveHookFresh ? (effectiveHook.at as number) : 0) || undefined
        : info.updatedAt;
    const limit = limitStop(effectiveHook, z.created);
    const listed = sessionDir(isCodex ? undefined : info.cwd, z.dir || agy?.dirs[0] || cx?.cwd || "");
    // A later cd can change both Claude's cwd and the transcript's Git checkout.
    // Only a worktree we launched in should group the thread with its main repo.
    const launch = realDir(run?.dir || z.dir || listed);
    const workspace = linkedWorktreeMain(launch) ?? launch;
    const cwd = !isCodex && info.cwd ? realDir(info.cwd) : undefined;

    const blimpName = sessionId ? names[sessionId]?.name : undefined;
    const rawTitle = isAgy
      ? blimpName || agy?.title || z.name
      : isCodex
        ? blimpName || cx?.title || z.name
        : pickTitle(scan, blimpName);
    const sw = switchView(z.name);
    const savedTitle = threads[z.name]?.title ?? (sw?.state === "swapping" ? swappingSnapshot(z.name)?.title : undefined);
    const savedEffort = threads[z.name]?.effort?.level ?? (sw?.state === "swapping" ? swappingSnapshot(z.name)?.effort : undefined);
    const effort = savedEffort ?? (isCodex ? cx?.effort : undefined);
    const codexContext =
      activity && isCodex && cx?.contextUsed && cx.contextUsed > 0 && cx?.contextWindow && cx.contextWindow > 0
        ? { used: cx.contextUsed, limit: cx.contextWindow }
        : undefined;
    const title =
      savedTitle && (!rawTitle || rawTitle === z.name || rawTitle === "(new session)" || rawTitle.startsWith("Read notes/"))
        ? savedTitle
        : rawTitle;

    const coordMeta = chStore.coordinators && Object.hasOwn(chStore.coordinators, z.name) ? chStore.coordinators[z.name] : undefined;
    const parsedCoord = !coordMeta ? parseCoordinatorName(z.name) : undefined;
    const coordinator =
      coordMeta || parsedCoord
        ? {
            workspace:
              coordMeta?.workspace ??
              Object.keys(chStore.workspaces).find((w) => workspaceHash(w) === parsedCoord!.wsHash) ??
              realDir(listed),
            channelId: coordMeta?.channelId ?? parsedCoord!.channelId,
          }
        : undefined;

    const replied = isAgy
      ? (sessionId ? agyLastReplied(sessionId, agyDir) : undefined)
      : isCodex
        ? (codexTranscript ? codexLastReplied(codexTranscript) : undefined)
        : scan?.replied;

    return {
      ...z,
      kind,
      harness,
      ...(chatable(harness) && kind !== "codex-login" && { chat: true as const }),
      pill,
      ...(marker && { marker }),
      // Claude Code's row shows its model once it has replied (or switched); other kinds keep their kind's label.
      label: kind === "claude" && effectiveModel ? modelLabel(effectiveModel) : kindLabel(kind, custom),
      dir: listed,
      ...(!coordinator && workspace !== (run?.dir || listed) && { workspaceDir: workspace }),
      // The folder Claude is really in, when that isn't dir: its own worktree (handoff, show tool, chat).
      ...(cwd && cwd !== listed && { cwd }),
      sessionId,
      ...(transcript && { transcript }),
      title,
      ...(scan?.custom && { customTitle: true as const }),
      status: isCodex ? "" : (info.status ?? ""),
      waitingFor: isCodex ? undefined : info.waitingFor,
      updatedAt,
      ...st,
      ...(prompt && { prompt }),
      unread: isUnread(seen, sessionId, replied),
      ...(sessionId && Object.hasOwn(seen.seen, sessionId) && typeof seen.seen[sessionId] === "number" && { seenAt: seen.seen[sessionId] }),
      ...(sessionId && !isAgy && !isCodex && notes[sessionId] && { note: shownNote(notes[sessionId]) }),
      ...(agyWait && { note: { status: "question" as const, text: antigravityPendingText(agyWait), at: st.stateSince ?? Date.now() } }),
      ...(agyTrust && !agyTrustPrompt && { note: { status: "question" as const, text: ANTIGRAVITY_TRUST_NOTE, at: z.created * 1000 } }),
      ...act,
      ...(effectiveModel && { model: effectiveModel }),
      ...(codexContext && { context: codexContext }),
      ...(effort && { effort }),
      ...handoffLinks(handoffs, z.name, z.created),
      ...(z.name === ASSISTANT && { assistant: true as const }),
      ...(isWorker(workers, z.name, z.created) && { worker: true as const }),
      ...(coordinator && { coordinator }),
      ...(jobs[z.name] && { job: { reason: jobs[z.name].reason, at: jobs[z.name].at } }),
      ...(run && runFields(run)),
      ...(limit && { limit }),
      ...(sw && { switch: sw }),
    };
  });
  const present = new Set(rows.map((r) => r.name));
  for (const snap of allSwappingSnapshots()) {
    if (present.has(snap.name)) continue;
    const sw = switchView(snap.name) ?? snap.switch;
    const savedEffort = threads[snap.name]?.effort?.level ?? snap.effort;
    rows.push({ ...snap, state: "working", ...(savedEffort && { effort: savedEffort }), ...(sw && { switch: sw }) });
  }
  const enriched = work ? withPings(withSiblings(withWork(rows))) : rows;
  const obs: SessionObservation[] = [];
  for (const s of enriched) {
    if (s.coordinator) continue;
    const ws = s.workspaceDir ?? realDir(s.dir);
    const segIds = [...new Set((threads[s.name]?.segments ?? []).map((seg) => seg.sessionId).filter((id): id is string => !!id && id !== s.sessionId))];
    if (segIds.length) s.segmentIds = segIds;
    if (s.sessionId) obs.push({ workspace: ws, name: s.name, sessionId: s.sessionId, ...(segIds.length && { segmentIds: segIds }) });
  }
  let promoted = false;
  if (obs.length) {
    try {
      promoted = promoteBindings(obs, chFile);
    } catch {}
  }
  if (promoted) chStore = readChannels(chFile);
  for (const s of enriched) {
    if (s.coordinator) continue;
    const ws = s.workspaceDir ?? realDir(s.dir);
    const nameKey = isSafeName(s.name) ? `name:${s.name}` : undefined;
    const b = resolveBinding(chStore, ws, [s.sessionId, nameKey, ...(s.segmentIds ?? [])]);
    s.channelId = b.channelId;
    if (b.pinned) s.pinned = true;
  }
  return enriched;
}

// The list without jobs, context, git or work, for the background loops and the lookups that use none
// of them (naming, notes, digests, typing into a session): git and gh then run only for a list someone
// sees (events.ts while an app listens, GET /sessions), not every few seconds with no app connected.
export function listSessionsLite(dir = claudeDir(), zmxOut = runZmxList()): Session[] {
  return listSessions(dir, zmxOut, undefined, undefined, undefined, undefined, undefined, false, false);
}

function runFields({ dir, ...run }: Run) {
  return { run, title: cut(run.command.split("\n")[0].trim(), 70), ...(dir && { dir }) };
}

// A zmx that hangs (a session too stuck to answer it) would hold up whatever waits for it: the session
// list, a phone's chat, closing that chat. So list and history get 5 s, then count as a failed call:
// no output, not a part of it (a part of the list would look like sessions that ended).
const ZMX_LIMIT = { timeout: 5000, killSignal: "SIGKILL" } as const;

function runZmxList(): string {
  const r = Bun.spawnSync([zmxPath(), "list"], { env: zmxEnv(), ...ZMX_LIMIT });
  return r.exitedDueToTimeout ? "" : r.stdout.toString();
}

const ZMX_LIST_CACHE_MAX = 32;
const zmxListCache = new Map<string, { out: string; at: number }>();
const zmxListInFlight = new Map<string, Promise<string>>();
let zmxListGen = 0;

const zmxCacheKey = () => `${zmxPath()}\0${zmxDir()}`;

export function invalidateZmxListCache(): void {
  zmxListGen++;
  zmxListCache.clear();
  zmxListInFlight.clear();
}

async function zmxRun(...args: string[]): Promise<{ ok: boolean; out: string }> {
  const p = Bun.spawn([zmxPath(), ...args], { env: zmxEnv(), stdin: "ignore", stdout: "pipe", stderr: "ignore", ...ZMX_LIMIT });
  const out = await new Response(p.stdout).text();
  const code = await p.exited;
  if (p.signalCode) return { ok: false, out: "" };
  return { ok: code === 0, out };
}

// Peek without starting a list. A cached miss needs a fresh check, a fresh miss does not.
export function cachedZmxList(maxAgeMs: number): string | undefined {
  const hit = zmxListCache.get(zmxCacheKey());
  if (hit && Date.now() - hit.at < maxAgeMs) return hit.out;
}

// The server's version: doesn't block terminals streaming on the same thread while zmx answers.
// Coalesces simultaneous in-flight calls; only reuses a completed cached result when maxAgeMs > 0.
export function zmxListAsync(opts?: { maxAgeMs?: number }): Promise<string> {
  if (opts?.maxAgeMs) {
    const cached = cachedZmxList(opts.maxAgeMs);
    if (cached !== undefined) return Promise.resolve(cached);
  }
  const key = zmxCacheKey();
  const inflight = zmxListInFlight.get(key);
  if (inflight) return inflight;
  const gen = zmxListGen;
  let p!: Promise<string>;
  p = (async () => {
    try {
      const { ok, out } = await zmxRun("list");
      if (ok && gen === zmxListGen) {
        if (zmxListCache.size >= ZMX_LIST_CACHE_MAX) zmxListCache.delete(zmxListCache.keys().next().value!);
        zmxListCache.set(key, { out, at: Date.now() });
      }
      return out;
    } finally {
      if (zmxListInFlight.get(key) === p) zmxListInFlight.delete(key);
    }
  })();
  zmxListInFlight.set(key, p);
  return p;
}

export async function zmxOutput(...args: string[]): Promise<string> {
  return (await zmxRun(...args)).out;
}

// zmx lists a session it can't reach as `err=… status=unreachable`, with no pid. That's either one that
// just ended (that same list cleans up its socket) or one too busy to answer in time. Asking again tells which.
// When maxAgeMs > 0, a recent cached list can confirm a live session without spawning zmx; a miss always re-checks fresh.
export async function sessionExists(name: string, opts?: { maxAgeMs?: number }): Promise<boolean> {
  if (opts?.maxAgeMs) {
    const hit = parseZmxList(cachedZmxList(opts.maxAgeMs) ?? "").find((s) => s.name === name);
    if (hit && hit.pid > 0) return true;
  }
  for (let i = 0; i < 3; i++) {
    const s = parseZmxList(await zmxListAsync()).find((s) => s.name === name);
    if (!s) return false;
    if (s.pid > 0) return true;
  }
  return true; // still there, just busy
}

// The folder zmx keeps every session's socket in, found the way zmx finds it. On a Mac with none set
// it's ~/.zmx instead: zmx's own choice there is inside the per-user temp folder, whose long path
// leaves 46 bytes for a session's name, and where macOS deletes old files.
export function zmxDir(env: Record<string, string | undefined> = process.env, platform = process.platform): string {
  if (env.ZMX_DIR) return env.ZMX_DIR;
  if (env.XDG_RUNTIME_DIR) return join(env.XDG_RUNTIME_DIR, "zmx");
  if (platform === "darwin") return join(homedir(), ".zmx");
  return join(env.TMPDIR || "/tmp", `zmx-${process.getuid!()}`);
}

// Whoever can write that folder can swap a session's socket for their own, and `zmx attach` then sends
// them what you type. Without XDG_RUNTIME_DIR it's /tmp/zmx-<uid>, a name another user can make first,
// and zmx doesn't check who owns it. Making it here (700) leaves no gap for them to make it in between.
export function checkZmxDir(dir = zmxDir()) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid!())
    throw new Error(`zmx's socket folder ${dir} isn't a folder you own. Set ZMX_DIR to a private folder.`);
  if (st.mode & 0o022)
    throw new Error(`zmx's socket folder ${dir} is writable by others. Run: chmod 700 ${dir}`);
}

// Inside a zmx session, ZMX_SESSION makes `zmx attach` switch sessions instead of creating one.
// Every zmx call gets its env here, so the socket folder is checked before each one.
// On a Mac zmx is told the folder (ZMX_DIR), so it uses the one zmxDir() chose, and so do the sessions.
export function zmxEnv(platform = process.platform) {
  const dir = zmxDir(process.env, platform);
  checkZmxDir(dir);
  const env = { ...process.env };
  delete env.ZMX_SESSION;
  if (platform === "darwin") env.ZMX_DIR = dir;
  return env;
}

// How long a session's name can be. zmx refuses a socket path (<folder>/<name>) over 103 bytes on
// macOS, where the limit is 4 bytes shorter than on Linux. On Linux names are left as they were.
export function maxNameLength(dir = zmxDir(), platform = process.platform): number {
  return platform === "darwin" ? 103 - Buffer.byteLength(dir) - 1 : Infinity;
}

// Same names as the claude1 shell helper: <folder>-<HHMMSS>, or <folder>-<NAME>.
// Names end up in file paths, so a custom name is cleaned the same way as the folder.
// max: the folder part is cut so the whole name is no longer than this (at least 1 character of it stays).
// On a Mac a name is taken in any letter case: the sockets are files on a disk that ignores case.
export function newSessionName(dir: string, at: Date, taken: string[], custom?: string, max = Infinity, platform = process.platform): string {
  const clean = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, "_");
  const two = (n: number) => String(n).padStart(2, "0");
  const folder = clean(basename(dir));
  const end = `-${custom ? clean(custom) : two(at.getHours()) + two(at.getMinutes()) + two(at.getSeconds())}`;
  const named = (rest: string) => folder.slice(0, Math.max(1, max - rest.length)) + rest;
  const fold = (s: string) => (platform === "darwin" ? s.toLowerCase() : s);
  const used = taken.map(fold);
  let name = named(end);
  for (let i = 2; used.includes(fold(name)); i++) name = named(`${end}-${i}`);
  return name;
}

// Starts a kind of session (kinds.ts says how) in dir inside a new zmx session and returns its
// name. Everything but a shell is started through the user's login shell, so it gets the same
// environment as typing `claude` (or `codex`…) there, and the shell execs it so the session's pid
// is the program's (that's how Claude's status file is found). Arguments go to the shell as "$@",
// never pasted into the command string; a kind's env (the GLM key) goes in the environment.
//
// The creating zmx client runs in a 120x36 PTY, not with stdin at /dev/null: the session then has a real
// size from the start, so Claude draws its first screen properly and the first viewer sees it.
// Once the session is listed, that client is killed; the session keeps running.
//
// One start at a time: two in the same second would pick the same name, and the second would just attach.
let starting: Promise<unknown> = Promise.resolve();
// exact: name as given (the assistant's), not <folder>-<name>; it must be a plain name no session has.
// worker: remembered as a worker (worker.ts) before it's listed, as its kind is.
export type StartOptions = { name?: string; exact?: boolean; kind?: string; run?: Launch; resume?: string; worker?: true };
export function startSession(dir: string, opts: StartOptions = {}): Promise<string> {
  const p = starting.then(() => start(dir, opts));
  starting = p.catch(() => {});
  return p;
}

const CLAUDE: Launch = { script: 'exec claude "$@"', args: ["claude"] };

async function start(dir: string, { name: custom, exact, kind = "claude", run = CLAUDE, resume, worker }: StartOptions): Promise<string> {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Error(`not a folder: ${dir}`);
  const taken = parseZmxList(await zmxListAsync()).map((s) => s.name);
  if (exact && (!custom || !isSafeName(custom))) throw new Error(`not a session name: ${custom}`);
  if (exact && taken.includes(custom!)) throw new Error(`a session named ${custom} is already running`);
  const name = exact ? custom! : newSessionName(dir, new Date(), taken, custom, maxNameLength());
  const shell = loginShell();
  const cmd = run.script ? [shell, "-l", "-i", "-c", run.script, ...run.args] : [shell, "-l", "-i"];
  // Before it's listed, so it never shows up as the wrong kind or a stale resumed conversation.
  rememberKind(name, kind, taken);
  if (resume) rememberConversation(name, resume, taken);
  else forgetConversation(name, taken);
  if (worker) rememberWorker(name, taken);
  let connected = false;
  const proc = Bun.spawn([zmxPath(), "attach", name, ...cmd], {
    cwd: dir,
    env: { ...zmxEnv(), TERM: "xterm-256color", COLORTERM: "truecolor", ...run.env },
    // Nobody watches this client; zmx keeps the screen. Its first bytes are zmx's clear, once it has connected.
    terminal: { cols: 120, rows: 36, data: () => void (connected = true) },
  });
  invalidateZmxListCache();
  try {
    // Listed with this client attached, and this client connected: zmx counts a `zmx list` asking at the same
    // moment (another loop's, an app's) as a client, so the list alone can say 1 before this client is there.
    // Killed before it sends its size, zmx never redraws for the first viewer: it gets an empty screen, not
    // what the session printed (a handoff's new session, opened at once, 1 in 10 in the server tests).
    const end = Date.now() + 5000;
    let list = "";
    while (!connected || !parseZmxList((list = await zmxListAsync())).some((s) => s.name === name && s.clients > 0)) {
      if (proc.exitCode !== null || Date.now() > end) {
        const why = proc.exitCode !== null ? `its zmx client exited with ${proc.exitCode}` : "not listed with a client after 5 s";
        console.error(`starting ${name}: ${why}; zmx list said:\n${list}`);
        throw new Error(`zmx didn't start ${name}`);
      }
      await Bun.sleep(25);
    }
  } finally {
    proc.kill("SIGTERM");
    proc.exited.then(() => proc.terminal?.close());
    invalidateZmxListCache();
  }
  return name;
}

// Ends a session: zmx closes its terminal, which ends Claude or the shell in it. Claude's
// conversation is saved as it goes, so it can still be resumed.
export async function killSession(name: string, opts?: { preserveThread?: boolean }): Promise<void> {
  const p = Bun.spawn([zmxPath(), "kill", name], { env: zmxEnv(), stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  if ((await p.exited) !== 0) throw new Error(`zmx couldn't end ${name}`);
  invalidateZmxListCache();
  screenCache.delete(screenCacheKey(name));
  if (!opts?.preserveThread) {
    forgetThread(name);
    clearSwitch(name);
  }
  // zmx kill returns before the session is gone from the list; wait, so the next list agrees.
  for (const end = Date.now() + 3000; Date.now() < end; await Bun.sleep(25))
    if (!parseZmxList(await zmxListAsync()).some((s) => s.name === name)) return;
}

// The folder a session is listed under: where Claude runs (its cwd), else where it was started. Except a
// session Claude moved into its own worktree (`claude --worktree`, made in <folder>/.claude/worktrees/):
// that is still the folder's work, so it's listed there and not as a project of its own.
export function sessionDir(cwd: string | undefined, started: string): string {
  const dir = realDir(cwd || started || "/");
  if (!cwd || !started) return dir;
  const top = realDir(started);
  return worktreeOwner(dir) === top ? top : dir;
}

// The folder a worktree Claude made is in: <x> for <x>/.claude/worktrees/<name> or a folder in it.
export function worktreeOwner(dir: string): string | undefined {
  return dir.match(/^(.*)\/\.claude\/worktrees\/[^/]+(\/|$)/)?.[1];
}

// Resolve symlinks so a session shows under the folder Claude really runs in.
export function realDir(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

function cut(s: string, n: number): string {
  return Array.from(s).slice(0, n).join("");
}

function ago(ms: number | undefined, now: number): string {
  if (!ms) return "";
  const s = (now - ms) / 1000;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

// The same columns `claude1 ls` prints, so the two can be compared line by line.
export function formatList(rows: Session[], now = Date.now(), home = realDir(homedir())): string {
  return rows
    .map((s, i) => {
      const title = cut(s.title, 60);
      const status = s.waitingFor || s.status;
      const where = s.dir.startsWith(home) ? "~" + s.dir.slice(home.length) : s.dir;
      return `${String(i + 1).padStart(2)}  ${title}${" ".repeat(60 - Array.from(title).length)}  ${status.padEnd(12)} ${ago(s.updatedAt, now).padStart(8)}  ${s.name}  ${where}`;
    })
    .join("\n");
}
