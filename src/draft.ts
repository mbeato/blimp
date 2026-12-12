// The reply Claude is writing, read off its screen (`zmx history`) for the chat socket's live preview
// (docs/DESIGN.md, Chat). The transcript gets a reply only once it is finished; the screen shows it as it is
// written. Checked against Claude Code 2.1.341's screen (test/fixtures/draft/).

const TOOL_RESULT = /^\s+⎿/;

// The first word of a line, after its indent.
export const firstWord = (line: string) => line.trimStart().split(/\s/, 1)[0];

// The reply Claude is writing now, read off its screen (`zmx history`), as plain text. undefined when there is none.
export function draftFrom(screen: string): string | undefined {
  const lines = screen.split("\n").map((l) => l.trimEnd());
  // The input box: two rules with the ❯ line between them.
  const rules = lines.flatMap((l, i) => (l.startsWith("─") ? [i] : []));
  if (rules.length < 2) return;
  const [b1, b2] = rules.slice(-2);
  // Its footer says esc to interrupt only while Claude works.
  if (!lines.slice(b2 + 1).some((l) => l.includes("esc to interrupt"))) return;
  const cols = lines[b1].length;
  // Messages queued under the reply are not part of it, nor what you sent last.
  const body = lines.slice(0, queueBlock(lines, b1, cols)?.start ?? b1);
  // Under the reply: blank lines, the spinner (a symbol at column 0) and a tip under it.
  while (body.length) {
    const l = body.at(-1)!;
    if (l.trim() && !TOOL_RESULT.test(l) && /^[ ●❯]/.test(l)) break;
    body.pop();
  }
  const start = body.findLastIndex((l) => l === "●" || l.startsWith("● "));
  const user = body.findLastIndex((l) => l.startsWith("❯ "));
  // No block yet, or the last one is the previous reply, above what you just sent.
  if (start < 0 || start < user) return;
  const block = body.slice(start);
  // A tool call: its result lines, a folded read, or Name( on its first line.
  if (block.some((l) => TOOL_RESULT.test(l) || l.endsWith("(ctrl+o to expand)"))) return;
  if (/^[A-Za-z_][\w.:-]*\(/.test(block[0].replace(/^●\s?/, ""))) return;
  // Without the bullet and the indent, with each line the terminal wrapped joined to the next: one that the next
  // line's first word wouldn't have fit on.
  const out: string[] = [];
  let joining = false;
  block.forEach((raw, i) => {
    const text = i === 0 ? raw.replace(/^●\s?/, "") : raw.replace(/^ {2}/, "");
    if (joining) out[out.length - 1] += " " + text.trimStart();
    else out.push(text);
    const next = block[i + 1];
    joining = next !== undefined && !!next.trim() && raw.length + 1 + firstWord(next).length > cols;
  });
  while (out.length && !out.at(-1)!.trim()) out.pop();
  return out.length ? out.join("\n") : undefined;
}

// Claude Code's prompt mark: "❯ " (in its input box the space is a no-break one), or "❯" alone once trimmed.
const PROMPT = /^❯([  ]|$)/;
const QUEUED = /^\s+⎿\s+Queued ·/;
// What the box shows when messages are queued and nothing was typed (Claude Code 2.1.341).
const PLACEHOLDER = "Press up to edit queued messages";

// Lines that each start with a 2-character mark or indent, as text: each line the terminal wrapped joined to the
// next (the next line's first word wouldn't have fit on it), the way draftFrom joins a reply's.
export function unwrap(block: string[], cols: number): string {
  const out: string[] = [];
  let joining = false;
  block.forEach((raw, i) => {
    const text = raw.slice(2);
    if (joining) out[out.length - 1] += " " + text.trimStart();
    else out.push(text);
    const next = block[i + 1];
    joining = next !== undefined && !!next.trim() && raw.length + 1 + firstWord(next).length > cols;
  });
  while (out.length && !out.at(-1)!.trim()) out.pop();
  return out.join("\n");
}

// The screen's lines, and the input box's two rules (the last two lines that start with one). undefined for no box.
function inputBox(screen: string) {
  const lines = screen.split("\n").map((l) => l.trimEnd());
  const rules = lines.flatMap((l, i) => (l.startsWith("─") ? [i] : []));
  if (rules.length < 2) return;
  const [b1, b2] = rules.slice(-2);
  return { lines, b1, b2, cols: lines[b1].length };
}

// The block of queued messages above the input box (its first rule at b1): where it starts and its messages.
// undefined when nothing is queued.
function queueBlock(lines: string[], b1: number, cols: number): { start: number; messages: string[] } | undefined {
  const end = lines.slice(0, b1).findLastIndex((l) => QUEUED.test(l));
  if (end < 0) return;
  // Walking up: indented and blank lines belong to the "❯ " line above them; anything else ends the block, and
  // what was collected without a "❯ " line (the reply being written, also indented) is not a message.
  const messages: string[] = [];
  let start = end;
  let under: string[] = [];
  for (let i = end - 1; i >= 0; i--) {
    const l = lines[i];
    if (PROMPT.test(l)) {
      messages.unshift(unwrap([l, ...under], cols));
      under = [];
      start = i;
    } else if (!l || l.startsWith("  ")) under.unshift(l);
    else break;
  }
  return { start, messages };
}

// The messages Claude Code holds queued, read off its screen: the block of "❯ " messages that ends with the "⎿ Queued ·" line.
export function queuedFrom(screen: string): string[] {
  const box = inputBox(screen);
  return box ? (queueBlock(box.lines, box.b1, box.cols)?.messages ?? []) : [];
}

// The text in Claude's input box (between the two rules), unwrapped; "" when empty or only its placeholder.
export function boxText(screen: string): string {
  const box = inputBox(screen);
  if (!box) return "";
  const text = unwrap(box.lines.slice(box.b1 + 1, box.b2), box.cols);
  return !text.trim() || text === PLACEHOLDER ? "" : text;
}

const words = (s: string) => s.match(/[\p{L}\p{N}']+/gu) ?? [];

// Whether a draft is only what a logged block already says: their first words are the same.
export function sameStart(draft: string, logged: string): boolean {
  const a = words(draft);
  const b = words(logged.replace(/```\w*/g, ""));
  const n = Math.min(12, a.length, b.length);
  if (!n) return false;
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return false;
  return true;
}
