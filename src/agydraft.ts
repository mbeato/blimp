// The reply an Antigravity session is writing, the messages it holds queued, and the text in its input box, read off
// agy's screen (`zmx history`) for the chat's live preview and its Queued list, as draft.ts reads Claude Code's. agy
// logs a reply only once it is finished. agy 1.5.28 (probed 2026-12-11) draws, above its input box (two rules with
// "> " between them):
//
//   > what you sent
//                                    a reply's thinking, once done (a summary line can follow it, before a blank)
//   ▸ Thought for 9s
//
//     The reply as it is written, indented two spaces, wrapped at the terminal's width.
//   ⡿  Generating...                 the spinner: a braille glyph at column 0 (its words are the thinking's summary)
//   └ Tip: …                         sometimes
//   ▸ A queued message (alt+m to send immediately)      each queued message on a line; the hint on the last one
//
// and a footer that says "esc to cancel" while it works ("Press up to edit queued messages" while some are queued).

const SPINNER = /^[⠀-⣿] {2}/;
const QUEUED = /^▸ (.*?)(?: \(alt\+m to send immediately\))?$/;
const SEND_NOW = " (alt+m to send immediately)";
const WORKING = ["esc to cancel", "Press up to edit queued messages"];
// What the box shows when nothing was typed and agy has a hint for it ("Auto mode: … (shift+tab to cycle)").
const PLACEHOLDER = /\(shift\+tab to cycle\)$/;

const firstWord = (line: string) => line.trimStart().split(/\s/, 1)[0];

// Lines with a 2-character indent or mark, as text: each line the terminal wrapped joined to the next (the next
// line's first word wouldn't have fit on it), as draft.ts joins Claude's.
function unwrap(block: string[], cols: number): string {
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
  // The box's own rules: as wide as each other, a "> " line (and its continuation lines) between them, only the
  // footer under them. Not a rule between two past prompts and the one over an approval or a question.
  if (lines[b1].length !== lines[b2].length || !/^>( |$)/.test(lines[b1 + 1] ?? "")) return;
  if (lines.slice(b2 + 1).filter((l) => l.trim()).length > 2) return;
  return { lines, b1, b2, cols: lines[b1].length };
}

// Where the queued lines right above the box start (b1 when there are none).
function queueStart(lines: string[], b1: number): number {
  let i = b1;
  while (i > 0 && QUEUED.test(lines[i - 1]) && !lines[i - 1].startsWith("▸ Thought for ")) i--;
  return i;
}

// The reply agy is writing now, as plain text. undefined when there is none.
export function agyDraftFrom(screen: string): string | undefined {
  const box = inputBox(screen);
  if (!box) return;
  const { lines, b1, b2, cols } = box;
  if (!lines.slice(b2 + 1).some((l) => WORKING.some((w) => l.trimStart().startsWith(w)))) return;
  // Under the reply: the spinner, maybe a tip, maybe queued messages.
  const body = lines.slice(0, queueStart(lines, b1));
  while (body.length && (!body.at(-1)!.trim() || body.at(-1)!.startsWith("└ Tip:"))) body.pop();
  if (!body.length || !SPINNER.test(body.at(-1)!)) return;
  body.pop();
  const start = body.findLastIndex((l) => l.startsWith("▸ Thought for "));
  const sent = body.findLastIndex((l) => l.startsWith("> "));
  // Skip the thinking line (and its contiguous summary) when present after the prompt, else the prompt (and its
  // wrapped continuation lines).
  let floor = 0;
  if (start >= 0 && start >= sent) {
    floor = start + 1;
    while (floor < body.length && body[floor].trim()) floor++;
  } else if (sent >= 0) {
    floor = sent + 1;
    while (floor < body.length && body[floor].trim()) floor++;
  }
  // Collect the trailing indented reply lines right above the spinner, stopping at any non-reply line (tool ●/○,
  // question ?, prompt >, result ⎿, thinking ▸).
  const isReply = (l: string) => !l.trim() || (l.startsWith("  ") && !l.trimStart().startsWith("⎿"));
  let i = body.length;
  while (i > floor && isReply(body[i - 1])) i--;
  // Don't mistake continuation lines right under a ⎿ tool result for a reply.
  if (i > floor && body[i - 1].trimStart().startsWith("⎿")) while (i < body.length && body[i].trim()) i++;
  const block = body.slice(i);
  while (block.length && !block[0].trim()) block.shift();
  if (!block.length) return;
  return unwrap(block, cols) || undefined;
}

// The messages agy holds queued, as its screen shows them: a message of several lines by its first line and "...".
export function agyQueuedFrom(screen: string): string[] {
  const box = inputBox(screen);
  if (!box) return [];
  const { lines, b1 } = box;
  return lines.slice(queueStart(lines, b1), b1).map((l) => (l.endsWith(SEND_NOW) ? l.slice(2, -SEND_NOW.length) : l.slice(2)));
}

// The text in agy's input box (between the two rules), unwrapped; "" when empty or only its placeholder.
export function agyBoxText(screen: string): string {
  const box = inputBox(screen);
  if (!box) return "";
  const text = unwrap(box.lines.slice(box.b1 + 1, box.b2), box.cols);
  return !text.trim() || PLACEHOLDER.test(text) ? "" : text;
}
