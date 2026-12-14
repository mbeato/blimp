// The chat drawn as a document (components/ChatView.tsx, ChatMessageView.tsx): the pure parts. Session names in
// Claude's text, the words of a folded run of steps, a code block's label, the count Jump to latest shows, and the
// day lines.

import type { ChatMessage, DiffPreview } from "./chat";
import { peerMessage, type Row } from "./chatrows";
import { modelName } from "./usage";

type Tool = Extract<ChatMessage, { role: "tool" }>;

// Shorter names would turn ordinary words into links.
const MIN_NAME = 4;
// What a name can't sit inside: letters, digits, "_", "-", and a path's "/". A "." before it is a path or a file's
// name too; after it, only when a letter or digit follows ("atlas-web.ts"), else it ends the sentence.
const WORDISH = /[\p{L}\p{N}_\-/]/u;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Where the names (sessions in the app's list) appear in text as whole words, optionally prefixed with "^",
// exactly as written, in order. Of two names where one starts the other, the longer one is tried first at each place.
export function findSessionNames(text: string, names: string[]): { start: number; end: number; name: string }[] {
  const list = [...new Set(names.filter((n) => n.length >= MIN_NAME))].sort((a, b) => b.length - a.length);
  if (!list.length) return [];
  const out: { start: number; end: number; name: string }[] = [];
  const re = new RegExp(list.map(escape).join("|"), "gu");
  const whole = (start: number, end: number) => {
    const before = text[start - 1] ?? "";
    const after = text[end] ?? "";
    return !(before && (WORDISH.test(before) || before === ".")) && !(after && (WORDISH.test(after) || (after === "." && WORDISH.test(text[end + 1] ?? ""))));
  };
  for (let m; (m = re.exec(text)); ) {
    const nameStart = m.index;
    const start = nameStart > 0 && text[nameStart - 1] === "^" ? nameStart - 1 : nameStart;
    // The longest name that starts here and stands as a whole word (including an optional leading "^").
    const name = list.find((n) => text.startsWith(n, nameStart) && whole(start, nameStart + n.length));
    if (name) {
      out.push({ start, end: nameStart + name.length, name });
      re.lastIndex = nameStart + name.length;
    } else re.lastIndex = nameStart + 1;
  }
  return out;
}

// Exact whole-string match for inline `<code>` references (`^session` or `session`), ignoring multi-word
// commands or sentences inside backticks.
export function exactSessionName(raw: string, names: string[]): { name: string; hadCaret: boolean } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const found = findSessionNames(trimmed, names);
  if (found.length === 1 && found[0].start === 0 && found[0].end === trimmed.length) {
    return { name: found[0].name, hadCaret: trimmed.startsWith("^") };
  }
  return null;
}

// True when text ends with a standalone "^" prefix (e.g. "see ^" before `<code>session</code>`), so converting
// the following inline code into a chip won't leave a stray caret behind.
export function hasTrailingStandaloneCaret(text: string): boolean {
  if (!text.endsWith("^")) return false;
  const before = text[text.length - 2] ?? "";
  return !before || (!WORDISH.test(before) && before !== ".");
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

// A folded run of steps in a few plain words: "Read 5 files, edited 3, ran 4 commands", in the order each kind
// first came.
export function stepsWords(tools: Tool[]): string {
  const kinds: [RegExp, (n: number) => string][] = [
    [/^Read$/, (n) => `read ${plural(n, "file", "files")}`],
    [/^(Edit|MultiEdit|NotebookEdit|Write)$/, (n) => `edited ${n}`],
    [/^Bash$/, (n) => `ran ${plural(n, "command", "commands")}`],
    [/^(Grep|Glob)$/, (n) => `searched ${plural(n, "time", "times")}`],
    [/^(Agent|Task)$/, (n) => `ran ${plural(n, "agent", "agents")}`],
  ];
  const counts = new Map<number, number>();
  let other = 0;
  for (const t of tools) {
    const k = kinds.findIndex(([re]) => re.test(t.name));
    if (k < 0) other++;
    else counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const parts = [...counts].map(([k, n]) => kinds[k][1](n));
  if (other) parts.push(plural(other, "other step", "other steps"));
  const s = parts.join(", ");
  return s.charAt(0).toUpperCase() + s.slice(1);
}

const LANGS: Record<string, string> = {
  ts: "TypeScript",
  typescript: "TypeScript",
  tsx: "TSX",
  js: "JavaScript",
  javascript: "JavaScript",
  jsx: "JSX",
  sh: "Shell",
  bash: "Shell",
  zsh: "Shell",
  shell: "Shell",
  console: "Shell",
  py: "Python",
  python: "Python",
  json: "JSON",
  html: "HTML",
  css: "CSS",
  md: "Markdown",
  markdown: "Markdown",
  swift: "Swift",
  yaml: "YAML",
  yml: "YAML",
  sql: "SQL",
  diff: "Diff",
};

// A code block's label, from Markdown's "language-x" class: a known language's name, else x as written.
export function codeLabel(className: string): string {
  const lang = /(?:^|\s)language-(\S+)/.exec(className)?.[1];
  if (!lang) return "";
  return LANGS[lang.toLowerCase()] ?? lang;
}

// How many messages came after the first `base` (the count when you scrolled up), tool calls left out: they fold
// into steps.
export const newMessages = (messages: ChatMessage[], base: number): number => messages.slice(base).filter((m) => m.role !== "tool").length;

const startOfDay = (ms: number) => {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

export const sameDay = (a: number, b: number) => startOfDay(a) === startOfDay(b);

// The day line over a day's first message: Today, Yesterday, else its date (with the year when it isn't this one).
export function dayLabel(at: number, now = Date.now()): string {
  if (sameDay(at, now)) return "Today";
  const yesterday = new Date(startOfDay(now));
  yesterday.setDate(yesterday.getDate() - 1);
  if (sameDay(at, yesterday.getTime())) return "Yesterday";
  const d = new Date(at);
  return d.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long", ...(d.getFullYear() !== new Date(now).getFullYear() && { year: "numeric" }) });
}

// A message's time in the margin, as the Mac's clock shows it.
export const clockTime = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });

// Human duration for step timings, agent cards, and turn footers (a.html: "0.4s", "41s", "2m 14s", "3m", "1h 05m").
export function formatDuration(ms: number): string {
  const clamped = Math.max(0, ms);
  if (clamped < 1000) return `${Math.max(0.1, clamped / 1000).toFixed(1)}s`;
  const totalSec = Math.round(clamped / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  if (totalSec < 3600) {
    const m = Math.floor(totalSec / 60);
    const s = totalSec % 60;
    return s === 0 ? `${m}m` : `${m}m ${String(s).padStart(2, "0")}s`;
  }
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  return `${h}h ${String(m).padStart(2, "0")}m`;
}

// Model display name for chat footers and model-change dividers: Claude/GPT via modelName, Gemini families cleanly
// titled ("gemini-4-neon" -> "Gemini 4 Neon"), GLM and other ids kept clean.
export function chatModelName(id: string): string {
  const trimmed = id.trim();
  const gem = /^gemini-(\d+(?:\.\d+)*)((?:-[a-z0-9]+)*)$/i.exec(trimmed);
  if (gem) {
    const rest = gem[2]
      .replace(/(?:-tiered)?-(?:low|medium|high|xhigh)$/i, "")
      .split("-")
      .filter(Boolean)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(" ");
    return rest ? `Gemini ${gem[1]} ${rest}` : `Gemini ${gem[1]}`;
  }
  return modelName(trimmed);
}

export type ModelSwatch = "claude" | "glm" | "codex" | "agy" | "other";

// Harness colour swatch for a model id.
export function modelSwatch(id: string): ModelSwatch {
  const m = id.trim().toLowerCase();
  if (m.startsWith("claude-") || /^(?:opus|sonnet|haiku|fable)\b/.test(m)) return "claude";
  if (m.startsWith("glm")) return "glm";
  if (m.startsWith("gpt-") || /^o[134](?:-|$)/.test(m) || m.includes("codex")) return "codex";
  if (m.startsWith("gemini") || m.startsWith("agy")) return "agy";
  return "other";
}

const EFFORT_LABELS: Record<string, string> = {
  low: "Low effort",
  medium: "Medium effort",
  high: "High effort",
  xhigh: "Extra high effort",
  max: "Max effort",
  ultra: "Ultra effort",
  persistent: "Persistent effort",
};

export function effortLabel(e: string | undefined): string | undefined {
  const s = e?.trim().toLowerCase();
  if (!s) return undefined;
  return EFFORT_LABELS[s] ?? `${s.charAt(0).toUpperCase() + s.slice(1)} effort`;
}

export type ModelChange = { beforeRowId: string; from: string; to: string; swatch: ModelSwatch };
export type ChangedFile = { file: string; path: string; added: number; removed: number; diffs: DiffPreview[] };
export type TurnFooterInfo = { model?: string; swatch?: ModelSwatch; durationMs?: number; steps: number };
export type TurnEnd = { afterRowId: string; files: ChangedFile[]; footer?: TurnFooterInfo };
export type TurnMeta = {
  modelChanges: Map<string, ModelChange>;
  turnEnds: Map<string, TurnEnd>;
};

const isSwitchNotice = (m: ChatMessage) => m.role === "notice" && m.kind === "switch";
const isTurnStart = (m: ChatMessage) => (m.role === "user" && !peerMessage(m.text)) || m.role === "compacted" || isSwitchNotice(m);

// Per-row annotations for the chat document: model-change dividers before the turn (or reply) where the answering
// model switched, and per-turn changed files + footer after the last assistant reply of each completed turn.
export function turnMeta(messages: ChatMessage[], list: Row[], working: boolean): TurnMeta {
  const modelChanges = new Map<string, ModelChange>();
  const turnEnds = new Map<string, TurnEnd>();
  const rowIds = new Set(list.map((r) => (r.kind === "steps" ? r.id : r.m.id)));

  // Split messages into turns: each real user prompt, compaction boundary, or switch notice begins a new turn.
  const turns: ChatMessage[][] = [];
  for (const m of messages) {
    if (isTurnStart(m) || turns.length === 0) turns.push([m]);
    else turns[turns.length - 1].push(m);
  }

  let prevModel: string | undefined;

  for (let ti = 0; ti < turns.length; ti++) {
    const turn = turns[ti];
    const first = turn[0];
    const userMsg = first?.role === "user" && !peerMessage(first.text) ? first : undefined;
    const turnStartRowId = userMsg && rowIds.has(userMsg.id) ? userMsg.id : undefined;

    let sawModelInTurn = false;
    let lastAssistant: Extract<ChatMessage, { role: "assistant" }> | undefined;
    let lastModelRaw: string | undefined;
    let turnDurationMs: number | undefined;
    let lastAt = 0;
    let steps = 0;
    const filesMap = new Map<string, ChangedFile>();

    for (const m of turn) {
      if (m.at > lastAt) lastAt = m.at;
      if (isSwitchNotice(m)) {
        prevModel = undefined;
      } else if (m.role === "tool") {
        steps++;
        if (m.doneAt && m.doneAt > lastAt) lastAt = m.doneAt;
        if (m.diff && !m.error) {
          const existing = filesMap.get(m.diff.path);
          if (existing) {
            existing.added += m.diff.added;
            existing.removed += m.diff.removed;
            existing.diffs.push(m.diff);
          } else {
            filesMap.set(m.diff.path, {
              file: m.diff.file,
              path: m.diff.path,
              added: m.diff.added,
              removed: m.diff.removed,
              diffs: [m.diff],
            });
          }
        }
      } else if (m.role === "assistant") {
        if (rowIds.has(m.id)) lastAssistant = m;
        if (m.durationMs !== undefined) turnDurationMs = m.durationMs;
        if (m.model) {
          const name = chatModelName(m.model);
          lastModelRaw = m.model;
          if (prevModel !== undefined && name !== prevModel) {
            const beforeRowId = !sawModelInTurn && turnStartRowId ? turnStartRowId : rowIds.has(m.id) ? m.id : undefined;
            if (beforeRowId && !modelChanges.has(beforeRowId)) {
              modelChanges.set(beforeRowId, {
                beforeRowId,
                from: prevModel,
                to: name,
                swatch: modelSwatch(m.model),
              });
            }
          }
          prevModel = name;
          sawModelInTurn = true;
        }
      }
    }

    const isActiveTurn = working && ti === turns.length - 1;
    if (isActiveTurn || !lastAssistant) continue;

    const files = [...filesMap.values()];
    const model = lastModelRaw ? chatModelName(lastModelRaw) : undefined;
    const swatch = lastModelRaw ? modelSwatch(lastModelRaw) : undefined;
    const durationMs =
      lastAssistant.durationMs ??
      turnDurationMs ??
      (userMsg && userMsg.at > 0 && lastAt > userMsg.at ? lastAt - userMsg.at : undefined);
    const hasFooter = Boolean(model || durationMs !== undefined || steps > 0);
    const footer: TurnFooterInfo | undefined = hasFooter
      ? {
          ...(model && { model }),
          ...(swatch && { swatch }),
          ...(durationMs !== undefined && { durationMs }),
          steps,
        }
      : undefined;

    if (files.length > 0 || footer) {
      turnEnds.set(lastAssistant.id, { afterRowId: lastAssistant.id, files, ...(footer && { footer }) });
    }
  }

  return { modelChanges, turnEnds };
}
