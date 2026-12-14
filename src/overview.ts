// The assistant's look commands (docs/superpowers/specs/2026-10-26-assistant-design.md, section 2), plain text for
// Claude to read. blimpd overview: every project but the hidden ones and the assistant's own folder, its running
// sessions with their state by the inbox's rules (widget.ts), what a waiting one asks with its options numbered as
// blimpd answer takes them, and its unread past conversations with their ids. It asks the running blimpd, whose
// title scans are already warm. blimpd read: a running session's or a past conversation's latest messages, read
// here from the transcript.

import { homedir } from "node:os";
import { resolve } from "node:path";
import { agyTranscriptPath, newAgyScan } from "./agychat";
import { assistantDir } from "./assistant";
import { GENERAL_CHANNEL_ID } from "./channels";
import { type ChatMessage, newScan, readLast } from "./chat";
import { getJson } from "./client";
import { codexTranscriptPath } from "./codex";
import { newCodexScan } from "./codexchat";
import { firstCwd } from "./folders";
import type { Harness } from "./kinds";
import type { ShownNote } from "./notes";
import type { Prompt } from "./prompt";
import { claudeDir, listSessionsLite, realDir, type Session, transcriptPath, zmxListAsync } from "./sessions";
import { type WidgetState, widgetState } from "./widget";
import type { Overlap } from "./siblings";
import { appendSiblingsLog } from "./siblings-log";
import type { PR } from "./work";

export type Past = { sessionId: string; title: string; updatedAt: number; unread: boolean; note?: ShownNote; channelId?: string };
export type OverviewInput = {
  sessions: Session[];
  folders: string[];
  earlier: Map<string, Past[]>;
  hidden: Set<string>;
  skip: string;
  home: string;
  now: number;
  dir?: string;
  channel?: string;
};

const WORDS: Record<WidgetState, string> = { needs: "needs you", new: "new reply", working: "working" };
const PAST_MAX = 5; // unread past conversations per project
const EARLIER_FOLDERS = 10; // the most recent projects whose past conversations are looked at

export function ago(ms: number, now: number): string {
  const m = Math.floor((now - ms) / 60_000);
  if (m < 1) return "just now";
  if (m < 60) return `${m}m ago`;
  if (m < 24 * 60) return `${Math.floor(m / 60)}h ago`;
  return `${Math.floor(m / (24 * 60))}d ago`;
}

const numbered = (list: string[]) => list.map((o, i) => `${i + 1}. ${o}`).join("  ");

// What a waiting session asks, in one line. Only what blimpd answer can pick gets options without a note.
export function asks(p: Prompt): string {
  if (p.kind === "permission") return `${p.tool}: ${p.summary} | options: ${numbered(p.options)}`;
  if (p.kind === "trust") return `whether to trust the folder ${p.folder} | options: ${numbered(p.options)}`;
  if (p.kind === "question") {
    const q = p.questions[0];
    if (!q) return "a question (answer it in the app)";
    const app = p.questions.length > 1 || q.multiSelect || !p.answerable;
    return `${q.question} | options: ${numbered(q.options.map((o) => o.label))}${app ? " (answer it in the app: it has several parts or choices)" : ""}`;
  }
  return "something only the terminal shows (answer it in the app)";
}

const where = (dir: string, home: string) => (dir === home ? "~" : dir.startsWith(home + "/") ? "~" + dir.slice(home.length) : dir);

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// A time on this machine's clock (blimpd overview runs on the server, so the server's time zone): HH:MM
// on now's day, else with the day, "Dec 10 13:00", since a weekly limit can reset days away.
const clock = (ms: number, now: number) => {
  const d = new Date(ms);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return d.toDateString() === new Date(now).toDateString() ? hm : `${MONTHS[d.getMonth()]} ${d.getDate()} ${hm}`;
};

// A turn that ended on a usage limit (sessions.ts): the session is done but waits for the reset, not for
// the user. Its reset time was read at the stop, so it can be past: the limit reset, nothing went on.
const limitPart = ({ until }: { until?: number }, now: number) =>
  ` | stopped by a limit${until === undefined ? "" : until > now ? `, resumes ${clock(until, now)}` : `, limit reset at ${clock(until, now)}`}`;

// A pull request as "PR #12 open, checks fail, review changes, conflict": only what gh said (work.ts).
const prPart = (p: PR) =>
  ` | PR #${p.number} ${p.state.toLowerCase()}${p.checks ? `, checks ${p.checks}` : ""}${p.review ? `, review ${p.review}` : ""}${p.conflict ? ", conflict" : ""}`;

const overlapPart = (o: Overlap) =>
  o.kind === "merge-conflict"
    ? ` | merge conflict: ${o.with} (${o.files.slice(0, 3).join(", ")}${o.files.length > 3 ? ` +${o.files.length - 3}` : ""})`
    : ` | overlaps: ${o.with} (${o.files.length} ${o.files.length === 1 ? "file" : "files"})`;

function sessionLine(s: Session, now: number): string {
  const state = widgetState(s);
  const word = state ? WORDS[state] : s.kind === "shell" ? "shell" : s.state === "done" ? "idle" : s.state;
  let line = `${s.name}  "${s.title}"${s.label ? ` (${s.label})` : ""}  ${word}, ${ago(s.stateSince ?? s.updatedAt ?? s.created * 1000, now)}`;
  if (s.limit && s.state === "done") line += limitPart(s.limit, now);
  if (s.note) line += ` | note: ${s.note.text}`;
  if (s.work?.branch) line += ` | branch: ${s.work.branch}${s.work.worktree ? " (worktree)" : ""}`;
  if (s.worker) line += " | worker";
  for (const p of s.work?.prs ?? []) line += prPart(p);
  for (const o of s.overlaps ?? []) line += overlapPart(o);
  if (s.state === "waiting" && s.prompt) line += `\n    asks: ${asks(s.prompt)}`;
  return line;
}

const pastLine = (c: Past, now: number) => `earlier ${c.sessionId}  "${c.title}"  unread, ${ago(c.updatedAt, now)}${c.note ? ` | note: ${c.note.text}` : ""}`;

// Projects in the order of folders (newest first), then any other folder a session runs in.
export function overviewText(o: OverviewInput): string {
  const normDir = (d: string) => realDir(resolve(d));
  const shown = (dir: string) => dir !== o.skip && !o.hidden.has(dir);
  const targetDir = o.dir ? normDir(o.dir) : undefined;
  const matchesDir = (d: string) => !targetDir || normDir(d) === targetDir;
  const matchesChannel = (c?: string) => !o.channel || (c ?? GENERAL_CHANNEL_ID) === o.channel;
  const live = o.sessions.filter(
    (s) =>
      !s.coordinator &&
      shown(s.dir) &&
      (!s.workspaceDir || shown(s.workspaceDir)) &&
      s.kind !== "run" &&
      matchesDir(s.workspaceDir ?? s.dir) &&
      matchesChannel(s.channelId),
  );
  const open = new Set(o.sessions.filter((s) => !s.coordinator && s.kind !== "run").map((s) => s.sessionId));
  const folderPool = new Set([
    ...o.folders.filter((d) => matchesDir(d)),
    ...live.map((s) => s.dir),
    ...(targetDir ? [...o.earlier.keys()].filter((d) => matchesDir(d)) : []),
  ]);
  const blocks: string[] = [];
  for (const dir of folderPool) {
    if (!shown(dir)) continue;
    const rows = live.filter((s) => s.dir === dir).map((s) => sessionLine(s, o.now));
    const past = (o.earlier.get(dir) ?? [])
      .filter((c) => c.unread && !open.has(c.sessionId) && matchesChannel(c.channelId))
      .slice(0, PAST_MAX)
      .map((c) => pastLine(c, o.now));
    if (rows.length || past.length) blocks.push([where(dir, o.home), ...[...rows, ...past].map((r) => "  " + r)].join("\n"));
  }
  return blocks.length ? blocks.join("\n\n") : "Nothing is running, and nothing is unread.";
}

const CLIP = 2000;
const clip = (s: string) => {
  const chars = Array.from(s);
  return chars.length > CLIP ? chars.slice(0, CLIP).join("") + " … (cut)" : s;
};

export const speakerForHarness = (harness?: Harness): string =>
  harness === "codex" ? "codex" : harness === "antigravity" ? "antigravity" : "claude";

export function messagesText(list: ChatMessage[], speaker = "claude"): string {
  return list
    .map((m) => {
      if (m.role === "user") return `you: ${clip(m.text)}`;
      if (m.role === "assistant") return `${speaker}: ${clip(m.text)}`;
      if (m.role === "tool") return `tool: ${m.summary}${m.error ? " (failed)" : ""}`;
      if (m.role === "shell") return `! ${m.input}`;
      if (m.role === "notice") return `[notice] ${clip(m.text + ("body" in m && m.body ? `: ${m.body}` : ""))}`;
      return "(the conversation was compacted here)";
    })
    .join("\n\n");
}

export type ReadTarget = { file: string; dir: string; harness: Harness };
export type ReadTargetDeps = {
  claudeDir?: string;
  findSession?: (name: string) => Promise<Session | undefined>;
  claudePath?: (dir: string, id: string) => string | undefined;
  agyPath?: (id: string) => string | undefined;
  codexPath?: (id: string) => string | undefined;
};

export async function resolveReadTarget(target: string, deps: ReadTargetDeps = {}): Promise<ReadTarget | { error: string }> {
  const cDir = deps.claudeDir ?? claudeDir();
  const findClaude = deps.claudePath ?? transcriptPath;
  const findAgy = deps.agyPath ?? agyTranscriptPath;
  const findCodex = deps.codexPath ?? codexTranscriptPath;

  if (/^[0-9a-f-]{36}$/.test(target)) {
    const claudeFile = findClaude(cDir, target);
    if (claudeFile) return { file: claudeFile, dir: firstCwd(claudeFile) ?? "", harness: "claude" };
    const agyFile = findAgy(target);
    if (agyFile) return { file: agyFile, dir: "", harness: "antigravity" };
    const codexFile = findCodex(target);
    if (codexFile) return { file: codexFile, dir: "", harness: "codex" };
    return { error: `no conversation ${target}` };
  }

  const s = deps.findSession
    ? await deps.findSession(target)
    : listSessionsLite(cDir, await zmxListAsync()).find((x) => x.name === target);
  if (!s) return { error: `no session named ${target}` };
  const harness: Harness = s.harness ?? "claude";
  const file =
    s.transcript ??
    (s.sessionId
      ? harness === "antigravity"
        ? findAgy(s.sessionId)
        : harness === "codex"
          ? findCodex(s.sessionId)
          : findClaude(cDir, s.sessionId)
      : undefined);
  if (!file) return { error: `${target} has no conversation to read` };
  return { file, dir: s.cwd ?? s.dir, harness };
}

export async function readTargetMessages(target: ReadTarget, n: number): Promise<ChatMessage[]> {
  const scan =
    target.harness === "codex"
      ? newCodexScan(target.dir)
      : target.harness === "antigravity"
        ? newAgyScan(target.dir)
        : newScan(target.dir);
  return readLast(target.file, scan, n);
}

export async function overviewReport(opts: { dir?: string; channel?: string } = {}): Promise<string> {
  if (opts.dir !== undefined && !opts.dir.trim()) throw new Error("dir must not be empty");
  if (opts.channel !== undefined && !opts.channel.trim()) throw new Error("channel must not be empty");
  const dir = opts.dir ? realDir(resolve(opts.dir)) : undefined;
  const channel = opts.channel?.trim();
  const [sessions, folders, hidden] = await Promise.all([
    getJson<Session[]>("/sessions"),
    getJson<{ dir: string }[]>("/folders/recent"),
    getJson<string[]>("/folders/hidden"),
  ]);
  const recent = folders.map((f) => f.dir);
  const matchingSessionDirs = sessions
    .filter((s) => !s.coordinator && s.kind !== "run" && (!dir || realDir(s.workspaceDir ?? s.dir) === dir))
    .map((s) => s.dir);
  const dirs = dir
    ? [...new Set([dir, ...matchingSessionDirs])]
    : [...new Set([...recent.slice(0, EARLIER_FOLDERS), ...matchingSessionDirs])];
  const earlier = new Map(await Promise.all(dirs.map(async (d) => [d, await getJson<Past[]>(`/conversations?dir=${encodeURIComponent(d)}`)] as const)));
  return overviewText({
    sessions,
    folders: recent,
    earlier,
    hidden: new Set(hidden),
    skip: realDir(assistantDir()),
    home: realDir(homedir()),
    now: Date.now(),
    ...(dir !== undefined && { dir }),
    ...(channel !== undefined && { channel }),
  });
}

const OVERVIEW_FLAGS = ["--dir", "--channel"];
export async function runOverview(argv: string[] = []): Promise<number> {
  const fail = (m: string) => (console.error(`blimpd overview: ${m}`), 1);
  const usage = "usage: blimpd overview [--dir <folder>] [--channel <channelId>]";
  const rest = [...argv];
  let dir: string | undefined;
  let channel: string | undefined;
  while (rest.length) {
    const flag = rest.shift()!;
    if (!OVERVIEW_FLAGS.includes(flag)) return fail(usage);
    const value = rest.shift();
    if (!value || value.startsWith("-")) return fail(usage);
    if (flag === "--dir") {
      if (dir !== undefined) return fail(usage);
      dir = realDir(resolve(value));
    } else {
      if (channel !== undefined) return fail(usage);
      channel = value;
    }
  }
  try {
    console.log(
      await overviewReport({
        ...(dir !== undefined && { dir }),
        ...(channel !== undefined && { channel }),
      }),
    );
    return 0;
  } catch (e) {
    console.error(`blimpd overview: ${(e as Error).message}`);
    return 1;
  }
}

export async function readThreadReport(target: string, last = 20): Promise<string> {
  const cleanTarget = typeof target === "string" ? target.trim() : "";
  if (!cleanTarget) throw new Error("session or conversation id is required");
  if (typeof last !== "number" || !Number.isInteger(last) || last < 1 || last > 200) {
    throw new Error("last must be an integer from 1 to 200");
  }
  const resolved = await resolveReadTarget(cleanTarget);
  if ("error" in resolved) throw new Error(resolved.error);
  const list = await readTargetMessages(resolved, last);
  const self = process.env.ZMX_SESSION;
  if (self && cleanTarget !== self) {
    appendSiblingsLog({ ts: Date.now(), event: "sibling-action", action: "read", session: self, target: cleanTarget });
  }
  return list.length ? messagesText(list, speakerForHarness(resolved.harness)) : "(no messages yet)";
}

export async function runRead(args: string[]): Promise<number> {
  const fail = (m: string) => (console.error(`blimpd read: ${m}`), 1);
  const [target, flag, count, ...rest] = args;
  const n = flag === undefined ? 20 : Number(count);
  if (!target || (flag !== undefined && flag !== "--last") || rest.length || !Number.isInteger(n) || n < 1 || n > 200)
    return fail("usage: blimpd read <session or conversation id> [--last N] (N from 1 to 200)");
  try {
    console.log(await readThreadReport(target, n));
    return 0;
  } catch (e) {
    return fail((e as Error).message);
  }
}
