// What a waiting Antigravity session asks, as a Prompt the chat shows as a card (docs/DESIGN.md, Antigravity), and
// the keys that answer it. agy's own log says it waits and at which step (antigravity.ts: antigravityPending); the
// call that waits is already in its conversation log (the reply at step N with tool_calls[i] waits at N + 1 + i);
// its screen shows the choices and their digits (agy 1.5.28, probed 2026-12-11):
//
//   Requesting permission for:                 Question 1/2: Which fruit?
//      printf hello > out.txt
//                                              > 1. apple                 (a multi-select row: "1. [ ] red")
//   Run this command?                            2. pear
//   > 1. Yes, run command                        3. Write-in...           (opens "Your answer:", a text field)
//     2. Yes, and always allow in this conversation for commands that start with '…'
//     3. Yes, and always allow for commands that start with '…' (Persist to settings.json)
//     4. No, cancel
//
// A bare digit answers an approval at once. On a question a digit picks a single-choice row and goes on (the last
// question submits them all), or ticks a multi-select row; Enter takes a multi-select question or a typed answer and
// goes on (the last submits); Esc skips a question. Only a command's approval and the questions are answerable; the
// row that persists a grant to settings.json is never offered. Anything that doesn't look like this: undefined, and
// the chat sends you to the terminal.

import { closeSync, openSync, readSync, statSync } from "node:fs";
import { basename } from "node:path";
import type { AntigravityPending } from "./antigravity";
import { redact } from "./activity";
import { cleanText, type Prompt, type Question, riskyCommand } from "./prompt";

export type AgyCall = { name: string; args: any };

const str = (v: unknown) => (typeof v === "string" ? v : "");
const squash = (s: string) => s.replace(/\s+/g, " ").trim();

// How much of the log's end is read for the call that waits: the call was written just before the wait began.
const TAIL = 256 * 1024;

function unwrapCompactArgs(raw: unknown): any {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw ?? {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string" && v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
      try {
        const u = JSON.parse(v);
        if (typeof u === "string") {
          out[k] = u;
          continue;
        }
      } catch {}
    }
    out[k] = v;
  }
  return out;
}

// The call that waits at `step`: the reply at N with tool_calls[i], N + 1 + i === step. Reads only the log's tail.
export function agyPendingCall(file: string, step: number): AgyCall | undefined {
  let text: string;
  try {
    const size = statSync(file).size;
    const start = Math.max(0, size - TAIL);
    const fd = openSync(file, "r");
    try {
      const buf = Buffer.alloc(size - start);
      const n = readSync(fd, buf, 0, buf.length, start);
      text = buf.toString("utf8", 0, n);
    } finally {
      closeSync(fd);
    }
    if (start > 0) text = text.slice(text.indexOf("\n") + 1); // the first line is only part of one
  } catch {
    return;
  }
  let found: AgyCall | undefined;
  for (const line of text.split("\n")) {
    let r: any;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    if (r?.type !== "PLANNER_RESPONSE" || typeof r.step_index !== "number" || !Array.isArray(r.tool_calls)) continue;
    const c = r.tool_calls[step - r.step_index - 1];
    if (step > r.step_index && c && typeof c.name === "string") found = { name: c.name, args: c.args ?? {} };
  }
  if (found && basename(file) === "transcript.jsonl") found = { ...found, args: unwrapCompactArgs(found.args) };
  return found;
}

type Row = { n: number; label: string; ticked?: boolean };
const ROW = /^\s*([>❯])?\s*(\d+)\.\s+(.*)$/;
const BOX = /^\[( |x|X|✓|✔)\] (.*)$/;
const stopRow = (l: string) => {
  const t = l.trimStart();
  return (
    t.startsWith("─") ||
    t.startsWith("● ") ||
    /^↑\/↓/.test(t) ||
    /^esc\b/i.test(t) ||
    /^enter\b/i.test(t) ||
    t.startsWith("? for shortcuts") ||
    t.trimEnd() === "Your answer:"
  );
};

// The numbered rows from line `from` on, to the end of sequential numbering or dialog footer/subagent/rule;
// blank lines between sequential rows are kept when numbering continues (`n === out.length + 1`); wrapped lines joined.
function rows(lines: string[], from: number, ticks: boolean): { rows: Row[]; cursor?: number; end: number } {
  const out: Row[] = [];
  let cursor: number | undefined;
  let i = from;
  for (; i < lines.length; i++) {
    const l = lines[i];
    const m = ROW.exec(l);
    if (m) {
      const n = Number(m[2]);
      if (n !== out.length + 1) {
        if (out.length) break;
        return { rows: [], end: i };
      }
      const box = ticks ? BOX.exec(m[3]) : null;
      out.push({ n, label: box ? box[2] : m[3], ...(box && { ticked: box[1] !== " " }) });
      if (m[1] === ">" || m[1] === "❯") cursor = n;
    } else if (!l.trim()) {
      if (out.length) {
        let next = i + 1;
        while (next < lines.length && !lines[next].trim()) next++;
        const nextM = next < lines.length ? ROW.exec(lines[next]) : null;
        if (nextM && Number(nextM[2]) === out.length + 1) {
          i = next - 1;
          continue;
        }
        break;
      }
    } else if (stopRow(l)) {
      if (out.length) break;
      return { rows: [], end: i };
    } else if (out.length) out[out.length - 1].label += " " + l.trim();
    else return { rows: [], end: i };
  }
  for (const r of out) r.label = squash(r.label);
  return { rows: out, ...(cursor !== undefined && { cursor }), end: i };
}

const screenLines = (screen: string) => screen.split("\n").map((l) => l.trimEnd());
// Nothing below line i is an actual composer input prompt (a rule followed by a ">" composer line, or "? for shortcuts").
// A running-subagent strip ("● Agent(…)" between rules) and "esc to cancel" footer can appear below an active dialog.
function last(lines: string[], i: number): boolean {
  const tail = lines.slice(i + 1);
  if (tail.some((l) => l.trimStart().startsWith("? for shortcuts"))) return false;
  for (let j = 0; j + 1 < tail.length; j++) {
    if (tail[j].startsWith("─") && /^>(?: |$)/.test(tail[j + 1])) return false;
  }
  return true;
}

// agy shows only the start of a long command, then this line in place of the rest (U+2026 … or U+22EF ⋯).
const HIDDEN = /^\s*(?:…|⋯|\.\.\.) \(\d+ lines? hidden\)$/;
const NOTICE_LINE = /^(?:⚠️?|Warning:|Note:|Caution:|Reason:|Running outside sandbox\b|Outside sandbox\b|Bypass(?:ing)? sandbox\b|Sandbox:)/i;

// Strip trailing blank-line-separated UI notice/warning paragraphs while keeping internal blank lines in multi-line commands intact.
function stripTrailingNotices(lines: string[]): string[] {
  let end = lines.length;
  while (end > 0) {
    while (end > 0 && !lines[end - 1].trim()) end--;
    const blank = lines.slice(0, end).findLastIndex((l) => !l.trim());
    if (blank < 0) break;
    const before = lines.slice(0, blank).filter((l) => l.trim());
    const trailing = lines.slice(blank + 1, end);
    if (!before.length || trailing.some((l) => HIDDEN.test(l))) break;
    const isNotice =
      NOTICE_LINE.test(trailing[0].trim()) ||
      (before.every((l) => /^\s/.test(l)) && trailing.every((l) => !/^\s/.test(l)));
    if (!isNotice) break;
    end = blank;
  }
  return lines.slice(0, end);
}

// A command approval on screen: the command (wrapped lines joined) and the rows. hidden: the screen shows only the
// command's start (command) and maybe its end (tail), with "… (N lines hidden)" for the rest.
export function parseAgyApproval(
  screen: string,
): { command: string; rows: { n: number; label: string }[]; hidden?: true; tail?: string } | undefined {
  const lines = screenLines(screen);
  const q = lines.findLastIndex((l) => /^Run this command\b.*\?$/.test(l.trim()));
  if (q < 0 || !last(lines, q)) return;
  const from = lines.slice(0, q).findLastIndex((l) => l.trim() === "Requesting permission for:");
  if (from < 0 || lines.slice(from + 1, q).some((l) => l.trimStart().startsWith("─"))) return;
  const shown = stripTrailingNotices(lines.slice(from + 1, q));
  const cut = shown.findIndex((l) => HIDDEN.test(l));
  const command = squash((cut < 0 ? shown : shown.slice(0, cut)).join(" "));
  const tail = cut < 0 ? "" : squash(shown.slice(cut + 1).join(" "));
  const r = rows(lines, q + 1, false);
  if (!command || !r.rows.length) return;
  return {
    command,
    rows: r.rows.map(({ n, label }) => ({ n, label })),
    ...(cut >= 0 && { hidden: true as const }),
    ...(tail && { tail }),
  };
}

const AGY_TRUST_YES = "Yes, I trust this folder";
const AGY_TRUST_NO = "No, exit";
const AGY_TRUST_YES_ROW = /^\s*([>❯])?\s*(?:\d+\.\s+)?Yes, I trust this folder\s*$/;
const AGY_TRUST_NO_ROW = /^\s*([>❯])?\s*(?:\d+\.\s+)?No, exit\s*$/;

// Antigravity's folder trust prompt: "Accessing workspace:", optional folder path,
// "Do you trust the contents of this project?", and the two rows ("Yes, I trust this folder", "No, exit")
// near the bottom of the screen.
export function parseAgyTrust(screen: string): { folder: string; cursor: "yes" | "no"; options: [string, string] } | undefined {
  const lines = screenLines(screen);
  const q = lines.findLastIndex((l) => l.trim() === "Do you trust the contents of this project?");
  if (q < 0 || !last(lines, q)) return;
  const rest = lines.slice(q + 1);
  const yes = rest.findIndex((l) => AGY_TRUST_YES_ROW.test(l));
  if (yes < 0 || !AGY_TRUST_NO_ROW.test(rest[yes + 1] ?? "")) return;
  const yesOn = !!AGY_TRUST_YES_ROW.exec(rest[yes])?.[1];
  const noOn = !!AGY_TRUST_NO_ROW.exec(rest[yes + 1])?.[1];
  if (yesOn === noOn) return;
  const head = lines.slice(0, q).findLastIndex((l) => /^\s*Accessing workspace:\s*$/.test(l));
  const folder =
    head >= 0 && !lines.slice(head + 1, q).some((l) => l.startsWith("─"))
      ? lines
          .slice(head + 1, q)
          .map((l) => l.trim())
          .filter(Boolean)
          .join("")
      : "";
  return { folder, cursor: yesOn ? "yes" : "no", options: [AGY_TRUST_YES, AGY_TRUST_NO] };
}

// Yes is the initial cursor (Enter); No moves down from Yes, then Enter.
export function agyTrustSteps(pick: number): { cursor: "yes" | "no"; keys: string }[] | undefined {
  if (pick === 0) return [{ cursor: "yes", keys: "\r" }];
  if (pick === 1) return [{ cursor: "yes", keys: "\x1b[B" }, { cursor: "no", keys: "\r" }];
}

// A generic tool approval on screen: bottom-up scan for the last active sequential numbered option block (digits 1..9,
// >= 2 rows, excluding ask_question dialogs), with the closest question/heading line and any preview/path/command lines as body.
export function parseAgyGenericApproval(screen: string): { question: string; body: string; rows: { n: number; label: string }[] } | undefined {
  const lines = screenLines(screen);
  for (let start = lines.length - 1; start >= 0; start--) {
    const m = ROW.exec(lines[start]);
    if (!m || Number(m[2]) !== 1) continue;
    const r = rows(lines, start, false);
    const valid = r.rows.filter((x) => x.n >= 1 && x.n <= 9);
    if (valid.length < 2) continue;
    const blockEnd = Math.max(start, r.end - 1);
    if (!last(lines, blockEnd)) return;

    let boundary = Math.max(0, start - 12);
    let hasReqHeader = false;
    const scanLimit = Math.max(0, start - 30);
    for (let k = start - 1; k >= scanLimit; k--) {
      const t = lines[k].trim();
      if (t.startsWith("─") || t.startsWith("● ")) {
        boundary = k + 1;
        break;
      }
      if (t === "Requesting permission for:") {
        boundary = k + 1;
        hasReqHeader = true;
        break;
      }
    }

    let hasDialogFooter = false;
    for (let k = r.end; k < lines.length; k++) {
      const t = lines[k].trim();
      if (!t || t.startsWith("─") || t.startsWith("● ")) continue;
      hasDialogFooter = /^(?:↑\/↓|esc\b|enter\b)/i.test(t);
      break;
    }
    if (r.cursor === undefined && !hasReqHeader && !hasDialogFooter) return;

    const rawCtx = lines.slice(boundary, start);
    if (rawCtx.some((l) => /^\s*Question \d+\/\d+:/.test(l)) || r.rows.some((x) => x.label === WRITE_IN)) return;
    const ctx = rawCtx.map((raw) => ({ raw, t: raw.trim() })).filter((x) => x.t.length > 0);
    if (!ctx.length && !hasReqHeader) continue;

    let qIdx = -1;
    for (let k = ctx.length - 1; k >= 0; k--) {
      if (ctx[k].t.length > 1 && ctx[k].t.endsWith("?") && !/^[+-@]/.test(ctx[k].t)) {
        qIdx = k;
        break;
      }
    }
    if (qIdx < 0) {
      for (let k = ctx.length - 1; k >= 0; k--) {
        if (ctx[k].t.length > 1 && ctx[k].t.endsWith("?")) {
          qIdx = k;
          break;
        }
      }
    }
    const isPreview = (t: string) => /^[+\-@$│╭╰┌└\/.~{[]/.test(t);
    if (qIdx < 0) {
      for (let k = ctx.length - 1; k >= 0; k--) {
        if (!/^\s/.test(ctx[k].raw) && !isPreview(ctx[k].t)) {
          qIdx = k;
          break;
        }
      }
    }
    if (qIdx < 0 && !hasReqHeader) {
      for (let k = ctx.length - 1; k >= 0; k--) {
        if (!isPreview(ctx[k].t)) {
          qIdx = k;
          break;
        }
      }
      if (qIdx < 0) qIdx = ctx.length - 1;
    }

    const question = qIdx >= 0 ? ctx[qIdx].t : "Requesting permission for:";
    const body = ctx
      .filter((_, idx) => idx !== qIdx)
      .map((x) => x.t)
      .join("\n");
    return { question, body, rows: valid.map(({ n, label }) => ({ n, label })) };
  }
}

// Whether the command on screen is the logged call's. The screen wraps lines, so spaces don't count; of a long
// command it shows the start (and maybe the end), and the logged one must begin (and end) with that.
const bare = (s: string) => s.replace(/\s+/g, "");
function matchesSingleCommand(shown: string, c: string): boolean {
  const b = bare(shown);
  if (c === b) return true;
  const trunc = /^(.*?)(?:…|⋯|\.\.\.)$/.exec(b);
  return !!trunc && trunc[1].length > 0 && c.length > trunc[1].length && c.startsWith(trunc[1]);
}
function sameCommand(a: { command: string; hidden?: true; tail?: string }, command: string): boolean {
  const c = bare(command);
  if (!a.hidden) return matchesSingleCommand(a.command, c);
  const head = bare(a.command);
  const tail = bare(a.tail ?? "");
  return c.length > head.length + tail.length && c.startsWith(head) && c.endsWith(tail);
}

// A question on screen: which one of how many, its rows (a multi-select row's tick), the cursor, and whether the
// write-in field is open, with what's typed in it.
export function parseAgyQuestion(
  screen: string,
): { q: number; of: number; rows: Row[]; cursor?: number; writing?: boolean; answer?: string } | undefined {
  const lines = screenLines(screen);
  const at = lines.findLastIndex((l) => /^\s*Question \d+\/\d+: /.test(l));
  if (at < 0 || !last(lines, at)) return;
  const [, q, of] = /^\s*Question (\d+)\/(\d+): /.exec(lines[at])!;
  const first = lines.findIndex((l, i) => {
    if (i <= at) return false;
    const m = ROW.exec(l);
    return !!m && Number(m[2]) === 1;
  });
  if (first < 0) return;
  const r = rows(lines, first, true);
  if (!r.rows.length) return;
  const field = lines.findIndex((l, i) => i >= r.end && l.trim() === "Your answer:");
  const out = { q: Number(q), of: Number(of), rows: r.rows, ...(r.cursor !== undefined && { cursor: r.cursor }) };
  if (field < 0) return out;
  const typed: string[] = [];
  for (let i = field + 1; i < lines.length && lines[i].trim() && !stopRow(lines[i]); i++) typed.push(lines[i]);
  return { ...out, writing: true, answer: squash(typed.join(" ")) };
}

const RUN = "Yes, run command";
const ALWAYS = "Yes, and always allow in this conversation";
const NO = "No, cancel";
const PERSIST = "Persist to settings.json";
const WRITE_IN = "Write-in...";

// `ask_question`'s `questions` can be an array (transcript_full.jsonl) or a JSON-encoded string (transcript.jsonl).
export function parseAgyQuestions(v: unknown): any[] | undefined {
  if (Array.isArray(v)) return v;
  if (typeof v !== "string") return;
  try {
    const parsed = JSON.parse(v);
    return Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return;
  }
}

// The options a question's call gives: strings, or { label, description }.
const options = (q: any): Question["options"] =>
  (Array.isArray(q?.options) ? q.options : []).map((o: any) =>
    typeof o === "string" ? { label: o } : { label: str(o?.label), ...(typeof o?.description === "string" && { description: o.description }) },
  );

// The rows a question shows for its options: each option's label, optionally followed by Write-in.
// Whitespace is stripped so wrapped hyphenated/slashed labels ("side-\nby-side") match the call's label.
const sameRows = (rows: Row[], opts: Question["options"]) =>
  (rows.length === opts.length || (rows.length === opts.length + 1 && rows[opts.length].label === WRITE_IN)) &&
  rows.every((r, i) => r.n === i + 1) &&
  opts.every((o, i) => bare(o.label) !== "" && bare(rows[i].label).startsWith(bare(o.label)));

// The Prompt the chat shows, or undefined for "send them to the terminal".
export function agyPrompt(p: AntigravityPending, call: AgyCall | undefined, screen: string): Prompt | undefined {
  if (p.kind === "approval") {
    if (p.tool === "Bash" && call?.name === "run_command") {
      const command = str(call.args?.CommandLine);
      const a = parseAgyApproval(screen);
      if (a) {
        if (!command || !sameCommand(a, command)) return;
        const row = (start: string) => a.rows.find((r) => r.label.startsWith(start) && !r.label.includes(PERSIST));
        const picked = [row(RUN), row(ALWAYS), row(NO)];
        const summary = squash(redact(str(call.args?.toolSummary))) || "Run a command";
        const input = Array.from(redact(command)).slice(0, 2000).join("");
        if (picked.every((r) => r && r.n >= 1 && r.n <= 9)) {
          return {
            kind: "permission",
            tool: "Bash",
            summary,
            input,
            options: [RUN, ALWAYS, NO],
            keys: picked.map((r) => String(r!.n)),
            answerable: true,
            ...(riskyCommand(command) && { risky: true }),
          };
        }
        const kept = a.rows.filter((r) => r.n >= 1 && r.n <= 9 && !/persist to /i.test(r.label));
        if (kept.length >= 2) {
          return {
            kind: "permission",
            tool: "Bash",
            summary,
            input,
            options: kept.map((r) => r.label),
            keys: kept.map((r) => String(r.n)),
            answerable: true,
            ...(riskyCommand(command) && { risky: true }),
          };
        }
      }
    }
    const generic = parseAgyGenericApproval(screen);
    if (!generic) return;
    const kept = generic.rows.filter((r) => r.n >= 1 && r.n <= 9 && !/persist to /i.test(r.label));
    if (kept.length < 2) return;
    const tool = p.tool || call?.name || "Tool";
    const command = str(call?.args?.CommandLine);
    const server = str(call?.args?.ServerName);
    const mcpTool = str(call?.args?.ToolName);
    const mcp = server && mcpTool ? `${server}: ${mcpTool}` : server || mcpTool;
    const target =
      command ||
      str(call?.args?.Path) ||
      str(call?.args?.TargetFile) ||
      str(call?.args?.AbsolutePath) ||
      str(call?.args?.file_path) ||
      str(call?.args?.url) ||
      mcp;
    const rawInput = target || generic.body;
    const input = rawInput ? Array.from(redact(rawInput)).slice(0, 2000).join("") : "";
    const argSummary = squash(redact(str(call?.args?.toolSummary)));
    const summaryTarget = target ? Array.from(squash(redact(target))).slice(0, 120).join("") : "";
    const summary = argSummary || (summaryTarget ? `${tool}: ${summaryTarget}` : generic.question);
    const risky = !!(command && riskyCommand(command)) || !!(input && riskyCommand(input));
    return {
      kind: "permission",
      tool,
      summary,
      ...(input && { input }),
      options: kept.map((r) => r.label),
      keys: kept.map((r) => String(r.n)),
      answerable: true,
      ...(risky && { risky: true }),
    };
  }
  if (call?.name !== "ask_question") return;
  const rawQuestions = parseAgyQuestions(call.args?.questions);
  if (!rawQuestions) return;
  const questions: Question[] = rawQuestions.map((q: any) => ({ question: str(q?.question), multiSelect: q?.is_multi_select === true, options: options(q) }));
  const shown = parseAgyQuestion(screen);
  // Every option and Write-in one digit, the screen at a question this call has, with these rows.
  const answerable =
    questions.length >= 1 &&
    questions.length <= 9 &&
    questions.every((q) => q.options.length >= 1 && q.options.length <= 8) &&
    !!shown &&
    !shown.writing &&
    shown.of === questions.length &&
    shown.q >= 1 &&
    shown.q <= questions.length &&
    sameRows(shown.rows, questions[shown.q - 1].options);
  return { kind: "question", questions, answerable };
}

// What the screen must show before a step: question q (1-based) of the dialog, the write-in field open or not,
// exactly these rows ticked, the field holding this text.
export type AgyExpect = { q: number; writing: boolean; ticked?: number[]; answer?: string };
export type AgyStep = { expect: AgyExpect; keys: string };

export function agyScreenMeets(screen: string, e: AgyExpect, of: number): boolean {
  const s = parseAgyQuestion(screen);
  if (!s || s.q !== e.q || s.of !== of || !!s.writing !== e.writing) return false;
  if (e.ticked) {
    const ticked = s.rows.filter((r) => r.ticked).map((r) => r.n);
    if (ticked.length !== e.ticked.length || !e.ticked.every((n) => ticked.includes(n))) return false;
  }
  return e.answer === undefined || (s.answer ?? "") === squash(e.answer);
}

const MAX_TEXT = 2000;
const oneLine = (text: string) => cleanText(text).replace(/\s+/g, " ").trim();

// The keys for `answers` (one per question), or why not. `labels`: per question, the labels of the options picked
// as the card showed them; a question whose options changed is refused.
export function agyAnswerSteps(p: Prompt, answers: unknown, labels: unknown): { steps: AgyStep[] } | { error: string } {
  if (p.kind !== "question" || !p.answerable) return { error: "the question changed" };
  const qs = p.questions;
  if (!Array.isArray(answers) || answers.length !== qs.length || !Array.isArray(labels) || labels.length !== qs.length) return { error: "the question changed" };
  const steps: AgyStep[] = [];
  for (const [i, question] of qs.entries()) {
    const q = i + 1;
    const a = answers[i] as any;
    const n = question.options.length;
    const picks: unknown = a?.picks ?? [];
    const text = typeof a?.text === "string" ? oneLine(a.text) : undefined;
    if (!Array.isArray(picks) || !picks.every((k) => Number.isInteger(k) && k >= 0 && k < n) || new Set(picks).size !== picks.length)
      return { error: "that answer doesn't fit the question" };
    if (a?.text !== undefined && (typeof a.text !== "string" || !text || a.text.length > MAX_TEXT)) return { error: "a typed answer must be some text, at most 2000 characters" };
    const shown = labels[i];
    if (!Array.isArray(shown) || shown.length !== picks.length || picks.some((k, j) => question.options[k].label !== shown[j])) return { error: "the question changed" };
    // Write-in (options + 1) opens the field; the paste goes in it; Enter takes it and goes on.
    const typed = (ticked?: number[]) => [
      { expect: { q, writing: false, ...(ticked && { ticked }) }, keys: String(n + 1) },
      { expect: { q, writing: true, answer: "" }, keys: `\x1b[200~${text}\x1b[201~` },
      { expect: { q, writing: true, answer: text! }, keys: "\r" },
    ];
    if (!question.multiSelect) {
      if (picks.length + (text ? 1 : 0) !== 1) return { error: "pick one option or type an answer" };
      if (text) steps.push(...typed());
      else steps.push({ expect: { q, writing: false }, keys: String(picks[0] + 1) });
    } else {
      if (!picks.length && !text) return { error: "pick at least one option or type an answer" };
      const ticked: number[] = [];
      for (const k of picks) {
        steps.push({ expect: { q, writing: false, ticked: [...ticked] }, keys: String(k + 1) });
        ticked.push(k + 1);
      }
      if (text) steps.push(...typed([...ticked]));
      else steps.push({ expect: { q, writing: false, ticked: [...ticked] }, keys: "\r" });
    }
  }
  // Only these keys: digits, Enter, and a paste of cleaned text.
  const safe = (k: string) => /^[1-9]$|^\r$/.test(k) || /^\x1b\[200~[^\x00-\x1f\x7f-\x9f]+\x1b\[201~$/.test(k);
  if (!steps.every((s) => safe(s.keys))) return { error: "the question changed" };
  return { steps };
}

// Dismiss on a question: Esc skips the question on screen (an open write-in field goes back to the rows first), so
// one Esc per question left, each after its question shows; the last one submits what was answered. undefined when
// no question is on screen.
export function agySkipSteps(screen: string): AgyStep[] | undefined {
  const s = parseAgyQuestion(screen);
  if (!s) return;
  const steps: AgyStep[] = s.writing ? [{ expect: { q: s.q, writing: true }, keys: "\x1b" }] : [];
  for (let q = s.q; q <= s.of; q++) steps.push({ expect: { q, writing: false }, keys: "\x1b" });
  return steps;
}
