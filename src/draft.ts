// The reply Claude is writing, read off its screen (`zmx history`) for the chat socket's live preview
// (docs/DESIGN.md, Chat). The transcript gets a reply only once it is finished; the screen shows it as it is
// written. Checked against Claude Code 2.1.341's screen (test/fixtures/draft/).

const TOOL_RESULT = /^\s+⎿/;

// The first word of a line, after its indent.
const firstWord = (line: string) => line.trimStart().split(/\s/, 1)[0];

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
  const body = lines.slice(0, b1);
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
