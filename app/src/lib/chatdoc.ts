// The chat drawn as a document (components/ChatView.tsx, ChatMessageView.tsx): the pure parts. Session names in
// Claude's text, the words of a folded run of steps, a code block's label, the count Jump to latest shows, and the
// day lines.

import type { ChatMessage } from "./chat";

type Tool = Extract<ChatMessage, { role: "tool" }>;

// Shorter names would turn ordinary words into links.
const MIN_NAME = 4;
// What a name can't sit inside: letters, digits, "_", "-", and a path's "/". A "." before it is a path or a file's
// name too; after it, only when a letter or digit follows ("atlas-web.ts"), else it ends the sentence.
const WORDISH = /[\p{L}\p{N}_\-/]/u;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Where the names (sessions in the app's list) appear in text as whole words, exactly as written, in order. Of two
// names where one starts the other, the longer one is tried first at each place.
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
    const start = m.index;
    // The longest name that starts here and stands as a whole word.
    const name = list.find((n) => text.startsWith(n, start) && whole(start, start + n.length));
    if (name) {
      out.push({ start, end: start + name.length, name });
      re.lastIndex = start + name.length;
    } else re.lastIndex = start + 1;
  }
  return out;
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
