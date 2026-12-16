// blimp's own names for live coding sessions (Claude, Codex, Antigravity — docs/DESIGN.md, "Names").
// Providers either write a title once from the opening request or reuse the raw opening prompt verbatim.
// Now and then a small, fast model (haiku, on your own Claude sign-in) reads a session and names it in
// 2 to 3 words, and names it again as the work moves on. Names live in <socket dir>/names.json;
// `{"names": false}` in <socket dir>/config.json turns all of it off.

import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agyTranscriptPath, newAgyScan } from "./agychat";
import { type ChatMessage, type ChatScan, newScan, readAppended } from "./chat";
import { codexTranscriptPath } from "./codex";
import { newCodexScan } from "./codexchat";
import { readJsonMap, readJsonObject, saveCappedJson, writeJsonAtomic } from "./jsonstore";
import { type Custom, harnessOf, isAntigravityKind, isClaudeKind, readKindsFile } from "./kinds";
import { blimpDir, chatable, claudeDir, listSessionsLite, loginShell, type Session, transcriptPath, transcriptTitles, zmxListAsync } from "./sessions";

export type Name = { name: string; at: number; prompts: number }; // at: ms; prompts: user prompts then
export type Names = Record<string, Name>; // by sessionId (Claude, Codex, or Antigravity)

export const namesFile = () => join(blimpDir(), "names.json");
export const configFile = () => join(blimpDir(), "config.json");

// <socket dir>/config.json: blimpd's settings. Missing or not a JSON object: all defaults.
export const readConfig = (file = configFile()): { names?: unknown; assistant?: unknown } => readJsonObject(file);
export const namesOn = (file = configFile()) => readConfig(file).names !== false;

// Changes some settings and keeps the rest: through a temp file and a rename, 600.
export const saveConfig = (patch: Record<string, unknown>, file = configFile()) => writeJsonAtomic(file, { ...readJsonObject(file), ...patch });

export const readNames = (file = namesFile()): Names => readJsonMap<Name>(file, (n) => typeof n?.name === "string" && typeof n.at === "number");

// The names the session list and the Earlier lists show: none while names are off.
export const shownNames = (): Names => (namesOn() ? readNames() : {});

const KEEP = 500;

// Through a temp file and a rename, so it's never half written; 600; only the 500 newest kept.
export const saveName = (id: string, n: Name, file = namesFile()) => saveCappedJson(file, readNames(file), id, n, KEEP);

// What a transcript has said so far, kept up to date as it grows (chat.ts / codexchat.ts / agychat.ts reads it).
export type Summary = { scan: ChatScan; prompts: number; replies: number; first?: string; last: string[]; reply?: string; replyId?: string };
export const newSummary = (parse?: ChatScan["parse"]): Summary => ({
  scan: { ...newScan(""), ...(parse && { parse }) },
  prompts: 0,
  replies: 0,
  last: [],
});

export function addMessage(s: Summary, m: ChatMessage) {
  if (m.role === "user") {
    s.prompts++;
    s.first ??= m.text;
    s.last = [...s.last, m.text].slice(-3);
  } else if (m.role === "assistant") {
    s.replies++;
    s.reply = m.text;
    s.replyId = m.id;
  }
}

// Read in chunks with a turn of the event loop between them, like chat.ts readLast. each sees every new message
// before it's added.
export async function follow(file: string, s: Summary, each?: (m: ChatMessage) => void) {
  for (;;) {
    if (statSync(file).size < s.scan.offset) Object.assign(s, newSummary(s.scan.parse)); // rewritten shorter
    const from = s.scan.offset;
    for (const m of readAppended(file, s.scan, 4 << 20)) {
      each?.(m);
      addMessage(s, m);
    }
    if (s.scan.offset === from) return;
    await Bun.sleep(0);
  }
}

const MIN = 60_000;

// Whether to ask for a name now. Any chatable coding session (Claude, GLM, Codex, Antigravity; not
// coordinators or /rename'd sessions) with at least one prompt once it has a reply (even while still
// working on a long task) or finished its turn. A first name at once; a new one after 3 more prompts
// and 20 minutes. A session whose last try failed waits 10 minutes.
export function wantsName(
  s: Pick<Session, "kind" | "state" | "coordinator">,
  sum: { prompts: number; replies: number },
  had: Name | undefined,
  now: number,
  opts: { custom?: string; failedAt?: number; kinds?: Custom[] } = {},
): boolean {
  if (s.coordinator || s.kind === "codex-login") return false;
  if (!chatable(harnessOf(s.kind, opts.kinds))) return false;
  if (opts.custom || sum.prompts < 1) return false;
  const ready = s.state === "done" || s.state === "waiting" || (s.state === "working" && sum.replies >= 1);
  if (!ready) return false;
  if (sum.replies < 1 && s.state !== "done") return false;
  if (opts.failedAt !== undefined && now - opts.failedAt < 10 * MIN) return false;
  if (!had) return true;
  return sum.prompts - had.prompts >= 3 && now - had.at >= 20 * MIN;
}

export const clip = (s: string, n = 300) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, /[\ud800-\udbff]/.test(t[n - 1]) ? n - 1 : n) + "…" : t;
};

const UPLOAD_PATH = /(?:^|\s)@?\/[^\s]*\/\.blimp\/uploads\/[^\s]+/g;

// Cleans leading upload paths and expands ^session-name references to their live titles so the namer
// sees the concrete topic instead of raw session IDs or upload paths.
export function cleanPromptForNaming(text: string, titlesByName?: ReadonlyMap<string, string>): string {
  let out = text.replace(UPLOAD_PATH, " ");
  if (titlesByName?.size) {
    out = out.replace(/\^([A-Za-z0-9._-]+)/g, (match, raw: string) => {
      let name = raw;
      let suffix = "";
      if (!titlesByName.has(name)) {
        const trimmed = raw.replace(/\.+$/, "");
        if (trimmed && titlesByName.has(trimmed)) {
          name = trimmed;
          suffix = raw.slice(trimmed.length);
        }
      }
      const title = titlesByName.get(name)?.replace(UPLOAD_PATH, " ").replace(/\s+/g, " ").trim();
      return title && title !== name ? `${clip(title, 80)}${suffix}` : match;
    });
  }
  return out.replace(/\s+/g, " ").trim() || text;
}

// What the model reads: each piece cut to ~300 characters, no tool calls or output.
export function namingPrompt(p: { title?: string; first?: string; last: string[]; reply?: string; prompts: number }): string {
  const lines = [
    "Name this coding session in 2 to 3 words, in Title Case, saying what it is working on now.",
    "Use a short, specific noun phrase like Inline Chat Images, Session Names, or E2B Image Rebuild.",
    "Never echo filler words like Do Agree, Quick Question, or Check This; name the concrete subject.",
    "Answer with the name only: no quotes, no trailing punctuation, nothing else.",
    "",
  ];
  if (p.title) lines.push(`Its title so far: ${clip(p.title)}`);
  // With 3 prompts or fewer, the first is one of the latest.
  if (p.first && p.prompts > p.last.length) lines.push(`First request: ${clip(p.first)}`);
  if (p.last.length) lines.push("Latest requests, oldest first:", ...p.last.map((t) => `- ${clip(t)}`));
  if (p.reply) lines.push(`Latest reply: ${clip(p.reply)}`);
  return lines.join("\n") + "\n";
}

// The model's answer as a name, or undefined if it isn't one: one line, 1 to 4 words, at most 40
// characters once quotes and trailing punctuation are off. It's shown as plain text.
export function checkName(out: string): string | undefined {
  const t = out.trim();
  if (!t || t.includes("\n")) return;
  const name = t
    .replace(/^["'`“”‘’*_]+|["'`“”‘’*_]+$/g, "")
    .replace(/[.,;:!?…]+$/, "")
    .replace(/^["'`“”‘’*_]+|["'`“”‘’*_]+$/g, "")
    .trim();
  if (!name || name.length > 40 || /[\x00-\x1f\x7f]/.test(name)) return;
  const words = name.split(/\s+/).length;
  return words <= 4 ? name : undefined;
}

// The model's arguments. The conversation goes on stdin, never here: `ps` shows arguments to anyone.
// No tools (an instruction in the conversation can't run anything), no MCPs, no hooks, nothing saved.
export const NAMING_ARGS = [
  "claude",
  "-p",
  "--model",
  "haiku",
  "--no-session-persistence",
  "--strict-mcp-config",
  "--tools",
  "",
  "--max-turns",
  "1",
  "--settings",
  '{"disableAllHooks":true}',
];
const MARK = "blimp-name:\n"; // a login profile may print things first; only what follows is Claude's

// Runs the model through the login shell (as sessions run claude, so PATH finds it) in an empty
// private folder (no CLAUDE.md), without blimpd's CLAUDE* variables, which change how Claude
// behaves. Killed after 60 s. Its answer, or undefined.
export async function askClaude(prompt: string, timeout = 60_000): Promise<string | undefined> {
  const cwd = mkdtempSync(join(tmpdir(), "blimp-name-"));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("CLAUDE") && k !== "ZMX_SESSION"));
  try {
    const p = Bun.spawn([loginShell(), "-l", "-i", "-c", 'echo blimp-name:; exec claude "$@"', ...NAMING_ARGS], {
      cwd,
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });
    const timer = setTimeout(() => p.kill("SIGKILL"), timeout);
    try {
      p.stdin.write(prompt);
      await p.stdin.end();
      const out = await new Response(p.stdout).text();
      if ((await p.exited) !== 0) return;
      const i = out.indexOf(MARK);
      return i < 0 ? undefined : out.slice(i + MARK.length);
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

// The naming loop: every 5 s, at most one call at a time and 30 an hour.
const summaries = new Map<string, Summary>(); // by transcript file
const failed = new Map<string, number>(); // sessionId -> when its last try failed
const calls: number[] = [];
let busy = false;

export async function nameTick(
  ask = askClaude,
  now = Date.now,
  opts?: {
    sessions?: Session[];
    custom?: Custom[];
    dir?: string;
    file?: string;
    cfgFile?: string;
    transcriptFor?: (s: Session, custom: Custom[], dir: string) => { file?: string; parse?: ChatScan["parse"] };
  },
): Promise<void> {
  if (busy || !namesOn(opts?.cfgFile)) return;
  busy = true;
  try {
    const dir = opts?.dir ?? claudeDir();
    const sessions = opts?.sessions ?? listSessionsLite(dir, await zmxListAsync({ maxAgeMs: 400 }));
    const custom = opts?.custom ?? readKindsFile().kinds;
    const names = readNames(opts?.file);
    const titlesByName = new Map<string, string>();
    for (const s of sessions) {
      if (s.title && s.title !== s.name && s.title !== "(new session)") titlesByName.set(s.name, s.title);
    }
    const live = new Set<string>();
    for (const s of sessions) {
      if (!s.sessionId || s.coordinator || s.kind === "codex-login") continue;
      const harness = harnessOf(s.kind, custom);
      if (!chatable(harness)) continue;
      const isClaude = isClaudeKind(s.kind, custom);
      const isAgy = isAntigravityKind(s.kind, custom);
      const isCodex = harness === "codex";
      const resolved = opts?.transcriptFor
        ? opts.transcriptFor(s, custom, dir)
        : isAgy
          ? { file: agyTranscriptPath(s.sessionId), parse: newAgyScan("").parse }
          : isCodex
            ? { file: s.transcript ?? codexTranscriptPath(s.sessionId), parse: newCodexScan("").parse }
            : { file: transcriptPath(dir, s.sessionId) };
      const file = resolved.file;
      if (!file) continue;
      live.add(file);
      let sum = summaries.get(file);
      if (!sum || sum.scan.parse !== resolved.parse) summaries.set(file, (sum = newSummary(resolved.parse)));
      try {
        await follow(file, sum);
      } catch {
        continue;
      }
      const titles = isClaude ? transcriptTitles(file) : undefined;
      if (!wantsName(s, sum, names[s.sessionId], now(), { custom: titles?.custom, failedAt: failed.get(s.sessionId), kinds: custom })) continue;
      const t = now();
      while (calls.length && t - calls[0] >= 60 * MIN) calls.shift();
      if (calls.length >= 30) return;
      calls.push(t);
      const prompts = sum.prompts;
      const existingTitle = isClaude
        ? (titles?.custom ?? titles?.ai)
        : isAgy
          ? (names[s.sessionId]?.name ??
            (s.title && s.title !== s.name && s.title !== "(new session)" && s.title.length <= 80 ? s.title : undefined))
          : names[s.sessionId]?.name;
      const promptInput = {
        title: existingTitle,
        prompts: sum.prompts,
        ...(sum.first && { first: cleanPromptForNaming(sum.first, titlesByName) }),
        last: sum.last.map((u) => cleanPromptForNaming(u, titlesByName)),
        ...(sum.reply && { reply: sum.reply }),
      };
      const name = checkName((await ask(namingPrompt(promptInput))) ?? "");
      if (name) {
        saveName(s.sessionId, { name, at: now(), prompts }, opts?.file);
        failed.delete(s.sessionId);
      } else failed.set(s.sessionId, now());
      return; // one call per tick
    }
    for (const f of summaries.keys()) if (!live.has(f)) summaries.delete(f);
  } catch {
  } finally {
    busy = false;
  }
}

export function startNaming(every = 5000) {
  setInterval(() => void nameTick(), every);
}
