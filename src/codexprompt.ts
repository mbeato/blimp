// What a waiting Codex session asks, as a Prompt the chat shows as a card, and the keys that answer it.
// Probed against codex-cli 0.177.3:
//   - Approvals ("Would you like to ...?", "Do you want to approve ...?", "Approval needed in ..."):
//     bare digit 1..9 confirms at once; Esc (\x1b) cancels cleanly without opening inline feedback.
//   - Startup "Hooks need review": bare digit only moves the › cursor, then Enter (\r) confirms; Esc skips.
//   - Questions (request_user_input / request_user_input_async in rollout JSONL):
//     bare digit 1..n picks an option and advances (or submits on the last question);
//     for a typed answer, Down moves to "None of the above", Tab opens notes, paste + Enter submits;
//     Esc interrupts (clearing notes first if open).

import { closeSync, openSync, readSync, statSync } from "node:fs";
import { redact } from "./activity";
import { rel, toolSummary } from "./chat";
import { cleanText, type Prompt, type Question, riskyCommand } from "./prompt";

const str = (v: unknown) => (typeof v === "string" ? v : "");
const squash = (s: string) => s.replace(/\s+/g, " ").trim();
const bare = (s: string) => s.replace(/\s+/g, "");
const shown = (s: string, max: number) => Array.from(redact(s)).slice(0, max).join("");
const cut = (s: string, n: number) => Array.from(s).slice(0, n).join("");

function unwrapCommand(v: unknown): string {
  if (typeof v === "string") return v;
  if (!Array.isArray(v)) return "";
  const parts = v.filter((x): x is string => typeof x === "string");
  if (!parts.length) return "";
  if (parts.length >= 3 && /^(?:bash|sh|zsh)$/.test(parts[0]) && (parts[1] === "-c" || parts[1] === "-lc")) {
    return parts[2];
  }
  return parts.join(" ");
}

function parseObject(raw: unknown): Record<string, any> | undefined {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, any>;
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return undefined;
}

const SHELL_TOOLS = new Set(["Bash", "shell", "shell_command", "exec_command", "exec", "local_shell", "container.exec"]);
const PATCH_FILE = /^\*\*\* (Add|Update|Delete) File:\s*(.+)$/m;

// Builds a fallback permission Prompt directly from a Codex PermissionRequest hook payload.
export function codexPromptFromHook(ev: any): Prompt | undefined {
  if (ev?.hook_event_name !== "PermissionRequest") return;
  const tool = str(ev.tool_name) || "Codex";
  const cwd = str(ev.cwd);
  const ti = parseObject(ev.tool_input);
  const cmd = unwrapCommand(ti?.command) || unwrapCommand(ti?.cmd);
  const filePath = str(ti?.file_path) || str(ti?.path);
  const patch = str(ti?.patch);
  const url = str(ti?.url);
  const query = str(ti?.query);

  const rawInput =
    cmd ||
    filePath ||
    patch ||
    url ||
    query ||
    (typeof ev.tool_input === "string"
      ? ev.tool_input
      : ti && Object.keys(ti).length > 0
        ? JSON.stringify(ti, null, 2)
        : "");
  const input = rawInput ? shown(rawInput, 2000) : "";

  let summary = "";
  if (SHELL_TOOLS.has(tool)) {
    summary = cmd ? toolSummary("Bash", { command: redact(cmd) }, cwd) : tool;
  } else if (tool === "Edit" || tool === "MultiEdit" || tool === "apply_patch" || tool === "edit_file") {
    const patchHit = !filePath && patch ? PATCH_FILE.exec(patch) : null;
    if (filePath) summary = redact(toolSummary("Edit", { file_path: filePath }, cwd));
    else if (patchHit) summary = `${patchHit[1] === "Add" ? "Wrote" : "Edited"} ${rel(redact(patchHit[2].trim()), cwd)}`;
    else summary = tool === "apply_patch" ? "Edit" : tool;
  } else if (tool === "Write" || tool === "write_file" || tool === "create_file") {
    summary = filePath ? redact(toolSummary("Write", { file_path: filePath }, cwd)) : tool;
  } else if (tool === "Read" || tool === "read_file" || tool === "read") {
    summary = filePath ? redact(toolSummary("Read", { file_path: filePath }, cwd)) : tool;
  } else if (tool === "WebSearch" || tool === "web_search") {
    summary = query ? `Searched for ${cut(squash(redact(query)), 80)}` : tool;
  } else if (tool === "WebFetch" || tool === "web_fetch") {
    summary = url ? `Fetched ${cut(squash(redact(url)), 80)}` : tool;
  } else {
    const ts = toolSummary(tool, ti ? { ...ti, ...(cmd && { command: redact(cmd) }) } : ev.tool_input, cwd);
    if (ts !== tool) summary = redact(ts);
    else if (cmd) summary = toolSummary("Bash", { command: redact(cmd) }, cwd);
    else if (filePath) summary = `${tool} ${rel(redact(filePath), cwd)}`;
    else if (url) summary = `${tool} ${cut(squash(redact(url)), 80)}`;
    else if (query) summary = `Searched for ${cut(squash(redact(query)), 80)}`;
    else summary = tool;
  }

  const risky = !!(cmd && riskyCommand(cmd)) || !!(rawInput && riskyCommand(rawInput));
  return {
    kind: "permission",
    tool,
    summary,
    ...(input && { input }),
    options: ["Yes, proceed", "No"],
    keys: ["1", "\x1b"],
    answerable: true,
    ...(risky && { risky: true }),
  };
}

const screenLines = (screen: string) => screen.split("\n").map((l) => l.trimEnd());
const CODEX_ROW = /^ {0,2}([›>❯ ]) (\d+)\. (.*)$/;

function stopCodexRow(l: string): boolean {
  const t = l.trimStart();
  return (
    t.startsWith("─") ||
    /^Press enter\b/i.test(t) ||
    /^enter (?:to )?(?:confirm|submit)\b/i.test(t) ||
    /^esc (?:to )?(?:cancel|skip|interrupt)\b/i.test(t) ||
    /^tab (?:to add notes|or esc to clear notes)\b/i.test(t) ||
    /^[←↑]\/[→↓]/.test(t) ||
    t.startsWith("? for shortcuts") ||
    /^[›>❯]\s*Ask Codex to do anything\b/.test(t)
  );
}

// True when a Codex composer input appears after line `i` (so the earlier overlay is scrollback).
function hasComposerBelow(lines: string[], i: number): boolean {
  const tail = lines.slice(i + 1);
  if (tail.some((l) => /^\s*[›>❯]\s*Ask Codex to do anything\b/.test(l))) return true;
  if (tail.some((l) => /\?\s+for shortcuts\b|\btab to queue message\b/i.test(l))) return true;
  if (
    tail.some((l) => /^\s*[›>❯]\s*$/.test(l)) &&
    !tail.some((l) => /\b(?:to clear notes|to submit|to add notes|enter confirm|Press enter)\b/i.test(l))
  ) {
    return true;
  }
  return false;
}

export function hasCodexComposer(screen: string): boolean {
  return hasComposerBelow(screenLines(screen), -1);
}

// True when non-footer output after the parsed rows shows the overlay was already dismissed or replaced.
function hasStaleTailAfterRows(lines: string[], afterRowIdx: number): boolean {
  return lines
    .slice(afterRowIdx)
    .some((l) => /^\s*(?:•\s|■\s|✗\s|Question\s+\d+\/\d+\b|Hooks need review\b)/.test(l));
}

function parseCodexRows(
  lines: string[],
  from: number,
): { rows: { n: number; label: string }[]; cursor?: number; start: number; end: number } | undefined {
  let first = -1;
  for (let i = from; i < lines.length; i++) {
    const m = CODEX_ROW.exec(lines[i]);
    if (m && Number(m[2]) === 1) {
      first = i;
      break;
    }
  }
  if (first < 0) return;
  const rows: { n: number; label: string }[] = [];
  let cursor: number | undefined;
  let i = first;
  for (; i < lines.length; i++) {
    const l = lines[i];
    const m = CODEX_ROW.exec(l);
    if (m) {
      const n = Number(m[2]);
      if (n !== rows.length + 1) break;
      rows.push({ n, label: m[3] });
      if (m[1] !== " ") cursor = n;
    } else if (!l.trim() || stopCodexRow(l)) {
      break;
    } else if (rows.length) {
      rows[rows.length - 1].label += " " + l.trim();
    } else {
      break;
    }
  }
  if (!rows.length) return;
  for (const r of rows) r.label = squash(r.label);
  return { rows, ...(cursor !== undefined && { cursor }), start: first, end: i };
}

const APPROVAL_HEADER = /^(?:Would you like to .+\?|Do you want to .+\?|Approval needed\b.*|(?:Allow|Approve|Confirm|Run) .+\?)$/;
const APPROVAL_FOOTER = /^(?:Press enter\b.*confirm\b|enter (?:to )?confirm\b.*\bcancel\b|esc (?:to )?cancel\b)/i;
const SHORTCUT_HINT = /\s+\((y|p|a|n|esc)\)$/i;
const ESC_ROW_TEXT = "No, and tell Codex what to do differently";

// Parses an active Codex approval overlay near the bottom of the screen.
export function parseCodexApproval(
  screen: string,
): { header: string; body: string; rows: { n: number; label: string; esc?: boolean }[]; cursor?: number } | undefined {
  const lines = screenLines(screen);

  for (let i = lines.length - 1; i >= 0; i--) {
    const m = CODEX_ROW.exec(lines[i]);
    if (!m || Number(m[2]) !== 1) continue;
    const parsed = parseCodexRows(lines, i);
    if (!parsed || parsed.rows.length < 2 || parsed.cursor === undefined) continue;
    if (hasComposerBelow(lines, parsed.end - 1) || hasStaleTailAfterRows(lines, parsed.end)) return;
    const tail = lines.slice(parsed.end);
    if (tail.some((l) => /^\s*(?:tab (?:to add notes|or esc to clear notes)\b|enter to submit answer\b)/i.test(l))) return;

    let boundary = Math.max(0, parsed.start - 25);
    for (let k = parsed.start - 1; k >= boundary; k--) {
      const t = lines[k].trim();
      if (QUESTION_HEAD.test(lines[k]) || t === "Hooks need review" || /\bhooks? (?:is|are) new or changed\b/i.test(t)) return;
      if (lines[k].trimStart().startsWith("─") || /^[•■✗]\s/.test(lines[k])) {
        boundary = k + 1;
        break;
      }
    }

    let headerIdx = -1;
    let headerEnd = -1;
    let header = "";
    for (let k = parsed.start - 1; k >= boundary; k--) {
      const t = lines[k].trim();
      if (!t) continue;
      if (APPROVAL_HEADER.test(t)) {
        headerIdx = k;
        headerEnd = k;
        header = t;
        break;
      }
      if (/^(?:Would you like to |Do you want to |(?:Allow|Approve|Confirm|Run) )/.test(t) && !t.endsWith("?")) {
        const next = k + 1 < parsed.start ? lines[k + 1].trim() : "";
        if (next.endsWith("?") && !/^(?:Environment|Reason):|^\$\s/.test(next) && !CODEX_ROW.test(lines[k + 1] ?? "")) {
          headerIdx = k;
          headerEnd = k + 1;
          header = squash(`${t} ${next}`);
          break;
        }
      }
    }

    if (headerIdx < 0) {
      const hasFooter = tail.some((l) => APPROVAL_FOOTER.test(l.trim()));
      const hasApprovalRow = parsed.rows.some((r) => SHORTCUT_HINT.test(r.label) || r.label === ESC_ROW_TEXT);
      if (!hasFooter && !hasApprovalRow) return;
      for (let k = boundary; k < parsed.start; k++) {
        const t = lines[k].trim();
        if (t) {
          headerIdx = k;
          headerEnd = k;
          header = t;
          break;
        }
      }
      if (headerIdx < 0) return;
    }

    const body = lines
      .slice(headerEnd + 1, parsed.start)
      .map((l) => l.trim())
      .filter(Boolean)
      .join("\n");

    const rows = parsed.rows.map((r) => {
      let label = r.label;
      let esc = false;
      const hint = SHORTCUT_HINT.exec(label);
      if (hint) {
        if (hint[1].toLowerCase() === "esc") esc = true;
        label = label.slice(0, hint.index).trimEnd();
      }
      if (label === ESC_ROW_TEXT) esc = true;
      return { n: r.n, label, ...(esc && { esc: true }) };
    });

    return { header, body, rows, ...(parsed.cursor !== undefined && { cursor: parsed.cursor }) };
  }
}

const approvalChoices = (rows: { n: number; label: string; esc?: boolean }[]) => ({
  options: rows.map((r) => (r.esc ? "No, cancel" : r.label)),
  keys: rows.map((r) => (r.esc ? "\x1b" : String(r.n))),
});

// Replaces a permission prompt's fallback choices with the live Codex screen options and enriches empty input.
export function withCodexScreenOptions(p: Prompt, screen: string): Prompt {
  if (p.kind !== "permission") return p;
  const a = parseCodexApproval(screen);
  const rows = a?.rows.filter((r) => r.n >= 1 && r.n <= 9) ?? [];
  if (!a || !rows.length) return p;
  const input = p.input || (a.body ? shown(a.body, 2000) : "");
  const risky = p.risky || (input ? riskyCommand(input) : false);
  return {
    ...p,
    ...(input && { input }),
    ...approvalChoices(rows),
    ...(risky && { risky: true }),
  };
}

// Recovers a permission Prompt from Codex's screen when a PermissionRequest status file had no prompt.
export function screenCodexApprovalPrompt(screen: string): Prompt | undefined {
  const a = parseCodexApproval(screen);
  const rows = a?.rows.filter((r) => r.n >= 1 && r.n <= 9) ?? [];
  if (!a || !rows.length) return;
  const input = a.body ? shown(a.body, 2000) : "";
  const risky = !!(input && riskyCommand(input));
  return {
    kind: "permission",
    tool: "Codex",
    summary: redact(a.header),
    ...(input && { input }),
    ...approvalChoices(rows),
    answerable: true,
    ...(risky && { risky: true }),
  };
}

// Parses Codex's startup "Hooks need review" dialog.
export function parseCodexHooksReview(
  screen: string,
): { summary: string; detail: string; rows: { n: number; label: string }[]; cursor?: number } | undefined {
  const lines = screenLines(screen);
  let head = lines.findLastIndex((l) => l.trim() === "Hooks need review");
  let summary = "Hooks need review";
  let detailStart = head + 1;
  if (head < 0) {
    head = lines.findLastIndex((l) => /\bhooks? (?:is|are) new or changed\b/i.test(l.trim()));
    if (head < 0) return;
    detailStart = head;
  }
  if (hasComposerBelow(lines, head)) return;

  const parsed = parseCodexRows(lines, head + 1);
  if (!parsed || parsed.rows.length < 2 || hasStaleTailAfterRows(lines, parsed.end)) return;

  const detail = lines
    .slice(detailStart, parsed.start)
    .map((l) => l.trim())
    .filter(Boolean)
    .join("\n");

  return {
    summary,
    detail,
    rows: parsed.rows,
    ...(parsed.cursor !== undefined && { cursor: parsed.cursor }),
  };
}

// Builds a CodexHooks permission Prompt omitting row "1. Review hooks" (which opens a nested browser).
export function codexHooksReviewPrompt(screen: string): Prompt | undefined {
  const r = parseCodexHooksReview(screen);
  if (!r) return;
  const kept = r.rows.filter((row) => row.n >= 1 && row.n <= 9 && !/^Review hooks$/i.test(row.label));
  if (!kept.length) return;
  const input = r.detail ? shown(r.detail, 2000) : "";
  return {
    kind: "permission",
    tool: "CodexHooks",
    summary: r.summary,
    ...(input && { input }),
    options: kept.map((row) => row.label.replace(/\s*\(hooks won't run\)$/i, "").trim()),
    keys: kept.map((row) => String(row.n)),
    answerable: true,
    risky: true,
  };
}

export type CodexPendingQuestion = { callId: string; questions: Question[]; at: number };

const TAIL = 256 * 1024;
const RACY_CLEAN_MS = 50;
const ROLLOUT_CACHE_MAX = 200;
const pendingCache = new Map<string, CodexPendingQuestion | undefined>();

function readTail(file: string, bytes: number): { text: string; stamp?: string; cacheable: boolean } | undefined {
  let st;
  try {
    st = statSync(file);
  } catch {
    return;
  }
  if (!st.isFile() || st.size === 0) return;
  const stamp = `${file}\0${st.mtimeMs}\0${st.size}`;
  const cacheable = Date.now() - Math.max(st.mtimeMs, st.ctimeMs) >= RACY_CLEAN_MS;
  const start = Math.max(0, st.size - bytes);
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(st.size - start);
    const n = readSync(fd, buf, 0, buf.length, start);
    let text = buf.toString("utf8", 0, n);
    if (start > 0) {
      const nl = text.indexOf("\n");
      text = nl >= 0 ? text.slice(nl + 1) : "";
    }
    return { text, stamp, cacheable };
  } finally {
    closeSync(fd);
  }
}

// Scans the tail (256 KB) of a Codex rollout JSONL for an unanswered request_user_input / request_user_input_async call.
export function codexPendingQuestion(rolloutPath: string): CodexPendingQuestion | undefined {
  let tail;
  try {
    tail = readTail(rolloutPath, TAIL);
  } catch {
    return;
  }
  if (!tail) return;
  if (tail.cacheable && tail.stamp && pendingCache.has(tail.stamp)) {
    return pendingCache.get(tail.stamp);
  }

  const pending = new Map<string, CodexPendingQuestion>();
  for (const line of tail.text.split("\n")) {
    if (!line.trim()) continue;
    let r: any;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    if (!r || typeof r !== "object") continue;
    const p = r.payload;
    if (r.type === "task_complete" || r.type === "turn_aborted" || (r.type === "event_msg" && (p?.type === "task_complete" || p?.type === "turn_aborted"))) {
      pending.clear();
      continue;
    }
    if (r.type !== "response_item" || !p || typeof p !== "object") continue;
    if ((p.type === "function_call" || p.type === "custom_tool_call") && (p.name === "request_user_input" || p.name === "request_user_input_async")) {
      const callId = str(p.call_id) || str(p.id);
      if (!callId) continue;
      const rawArgs = p.type === "custom_tool_call" ? (p.input ?? p.arguments) : (p.arguments ?? p.input);
      const args = parseObject(rawArgs);
      const rawQs = Array.isArray(args?.questions) ? args.questions : [];
      const questions: Question[] = rawQs.map((q: any) => ({
        question: str(q?.question),
        ...(typeof q?.header === "string" && { header: q.header }),
        multiSelect: q?.multiSelect === true || q?.is_multi_select === true,
        options: (Array.isArray(q?.options) ? q.options : []).map((o: any) =>
          typeof o === "string"
            ? { label: o }
            : { label: str(o?.label), ...(typeof o?.description === "string" && { description: o.description }) },
        ),
      }));
      if (!questions.length) continue;
      const at = typeof r.timestamp === "string" ? Date.parse(r.timestamp) || 0 : 0;
      pending.set(callId, { callId, questions, at });
    } else if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
      const outId = str(p.call_id) || str(p.id);
      if (outId) pending.delete(outId);
    }
  }

  const found = [...pending.values()].at(-1);
  if (tail.cacheable && tail.stamp) {
    if (pendingCache.size >= ROLLOUT_CACHE_MAX) pendingCache.clear();
    pendingCache.set(tail.stamp, found);
  }
  return found;
}

const turnEndCache = new Map<string, number | undefined>();

function codexLastTurnEnd(rolloutPath: string): number | undefined {
  let tail;
  try {
    tail = readTail(rolloutPath, 64 * 1024);
  } catch {
    return;
  }
  if (!tail) return;
  if (tail.cacheable && tail.stamp && turnEndCache.has(tail.stamp)) {
    return turnEndCache.get(tail.stamp);
  }
  let endedAt: number | undefined;
  for (const line of tail.text.split("\n")) {
    if (
      !line.includes("turn_aborted") &&
      !line.includes("task_complete") &&
      !line.includes("task_started") &&
      !line.includes("turn_started") &&
      !line.includes("UserMessage") &&
      !line.includes("_call")
    ) {
      continue;
    }
    let r: any;
    try {
      r = JSON.parse(line);
    } catch {
      continue;
    }
    const ts = typeof r?.timestamp === "string" ? Date.parse(r.timestamp) || 0 : 0;
    const p = r.payload;
    if (r.type === "turn_aborted" || r.type === "task_complete" || (r.type === "event_msg" && (p?.type === "turn_aborted" || p?.type === "task_complete"))) {
      if (typeof p?.root_turn_id === "string" && typeof p?.turn_id === "string" && p.root_turn_id !== p.turn_id) continue;
      if (ts > 0) endedAt = ts;
    } else if (
      (r.type === "event_msg" && (p?.type === "task_started" || p?.type === "turn_started" || (p?.type === "item_completed" && p.item?.type === "UserMessage"))) ||
      (r.type === "response_item" && (p?.type === "function_call" || p?.type === "custom_tool_call"))
    ) {
      endedAt = undefined;
    }
  }
  if (tail.cacheable && tail.stamp) {
    if (turnEndCache.size >= ROLLOUT_CACHE_MAX) turnEndCache.clear();
    turnEndCache.set(tail.stamp, endedAt);
  }
  return endedAt;
}

// Returns the timestamp (ms) if a root turn_aborted or task_complete occurred after `afterMs` without a newer prompt/call/turn start.
export function codexTurnEndedAfter(rolloutPath: string, afterMs: number): number | undefined {
  const endedAt = codexLastTurnEnd(rolloutPath);
  return endedAt && endedAt > afterMs ? endedAt : undefined;
}

const QUESTION_HEAD = /^\s*Question (\d+)\/(\d+)\b/;
const isOtherRow = (label: string) => /^(?:None of the above|Type your own|Other(?:\s|\(|$))/i.test(label);

// Parses an active Codex request_user_input dialog on screen.
export function parseCodexQuestion(
  screen: string,
): { q: number; of: number; rows: { n: number; label: string }[]; cursor?: number; writing?: boolean; answer?: string } | undefined {
  const lines = screenLines(screen);
  const at = lines.findLastIndex((l) => QUESTION_HEAD.test(l));
  if (at < 0 || hasComposerBelow(lines, at)) return;
  const [, qStr, ofStr] = QUESTION_HEAD.exec(lines[at])!;
  const parsed = parseCodexRows(lines, at + 1);
  if (!parsed || hasStaleTailAfterRows(lines, parsed.end)) return;

  const tail = lines.slice(parsed.end);
  const clearIdx = tail.findIndex((l) => /^\s*tab or esc to clear notes\b/i.test(l));
  const beforeClear = clearIdx >= 0 ? tail.slice(0, clearIdx) : tail;
  const rules = beforeClear.flatMap((l, i) => (l.trimStart().startsWith("─") ? [i] : []));
  let writing = false;
  let answer = "";
  if (clearIdx >= 0 || (rules.length >= 2 && beforeClear.slice(rules[0] + 1, rules[1]).some((l) => /^\s*[›>❯]/.test(l)))) {
    writing = true;
    const boxLines =
      rules.length >= 2
        ? beforeClear.slice(rules[0] + 1, rules[1])
        : beforeClear.filter((l) => !l.trimStart().startsWith("─") && l.trim());
    const joined = squash(
      boxLines
        .map((l, idx) => (idx === 0 ? l.replace(/^\s*[›>❯]\s*/, "") : l.trim()))
        .filter(Boolean)
        .join(" "),
    );
    answer = joined === "Add notes" ? "" : joined;
  }

  return {
    q: Number(qStr),
    of: Number(ofStr),
    rows: parsed.rows,
    ...(parsed.cursor !== undefined && { cursor: parsed.cursor }),
    ...(writing && { writing: true, answer }),
  };
}

// Whitespace-insensitive prefix match: Codex renders option descriptions on the same/wrapped row.
function sameCodexRows(rows: { n: number; label: string }[], opts: Question["options"]): boolean {
  if (rows.length !== opts.length && !(rows.length === opts.length + 1 && isOtherRow(rows[opts.length].label))) return false;
  return (
    rows.every((r, i) => r.n === i + 1) &&
    opts.every((o, i) => bare(o.label) !== "" && bare(rows[i].label).startsWith(bare(o.label)))
  );
}

// Builds a question Prompt from a pending rollout request_user_input call and the live screen.
export function codexQuestionPrompt(pending: CodexPendingQuestion, screen: string): Prompt | undefined {
  const questions = pending.questions;
  if (!questions.length) return;
  const shownQ = parseCodexQuestion(screen);
  const texts = questions.map((q) => bare(q.question));
  const answerable =
    questions.length >= 1 &&
    questions.length <= 9 &&
    questions.every((q) => !q.multiSelect && q.options.length >= 1 && q.options.length <= 8) &&
    texts.every(Boolean) &&
    !!shownQ &&
    !shownQ.writing &&
    shownQ.of === questions.length &&
    shownQ.q >= 1 &&
    shownQ.q <= questions.length &&
    sameCodexRows(shownQ.rows, questions[shownQ.q - 1].options);
  return { kind: "question", questions, answerable };
}

export type CodexExpect = { q: number; writing: boolean; cursor?: number; answer?: string; otherRow?: number };
export type CodexStep = { expect: CodexExpect; keys: string };

const DOWN = "\x1b[B";
const MAX_TEXT = 2000;
const oneLine = (text: string) => cleanText(text).replace(/\s+/g, " ").trim();

export function codexScreenMeets(screen: string, e: CodexExpect, of: number): boolean {
  const s = parseCodexQuestion(screen);
  if (!s || s.q !== e.q || s.of !== of || !!s.writing !== e.writing) return false;
  if (e.cursor !== undefined && s.cursor !== e.cursor) return false;
  if (e.otherRow !== undefined && (s.rows.length < e.otherRow || !isOtherRow(s.rows[e.otherRow - 1].label))) return false;
  return e.answer === undefined || (s.answer ?? "") === squash(e.answer);
}

// Computes the step-by-step keys for answering all Codex request_user_input questions.
export function codexAnswerSteps(p: Prompt, answers: unknown, labels: unknown): { steps: CodexStep[] } | { error: string } {
  if (p.kind !== "question" || !p.answerable) return { error: "the question changed" };
  const qs = p.questions;
  if (!Array.isArray(answers) || answers.length !== qs.length || !Array.isArray(labels) || labels.length !== qs.length) {
    return { error: "the question changed" };
  }
  const steps: CodexStep[] = [];
  for (const [i, question] of qs.entries()) {
    const q = i + 1;
    const a = answers[i] as any;
    const n = question.options.length;
    const picks: unknown = a?.picks ?? [];
    const text = typeof a?.text === "string" ? oneLine(a.text) : undefined;
    if (!Array.isArray(picks) || !picks.every((k) => Number.isInteger(k) && k >= 0 && k < n) || new Set(picks).size !== picks.length) {
      return { error: "that answer doesn't fit the question" };
    }
    if (a?.text !== undefined && (typeof a.text !== "string" || !text || a.text.length > MAX_TEXT)) {
      return { error: "a typed answer must be some text, at most 2000 characters" };
    }
    const shownLabels = labels[i];
    if (!Array.isArray(shownLabels) || shownLabels.length !== picks.length || picks.some((k, j) => question.options[k].label !== shownLabels[j])) {
      return { error: "the question changed" };
    }
    if (picks.length + (text ? 1 : 0) !== 1) return { error: "pick one option or type an answer" };
    if (text) {
      steps.push(
        { expect: { q, cursor: 1, writing: false, otherRow: n + 1 }, keys: DOWN.repeat(n) },
        { expect: { q, cursor: n + 1, writing: false }, keys: "\t" },
        { expect: { q, cursor: n + 1, writing: true, answer: "" }, keys: `\x1b[200~${text}\x1b[201~` },
        { expect: { q, cursor: n + 1, writing: true, answer: text }, keys: "\r" },
      );
    } else {
      steps.push({ expect: { q, writing: false }, keys: String(picks[0] + 1) });
    }
  }
  const safe = (k: string) => /^[1-9]$|^(\x1b\[B)+$|^\t$|^\r$/.test(k) || /^\x1b\[200~[^\x00-\x1f\x7f-\x9f]+\x1b\[201~$/.test(k);
  return steps.every((s) => safe(s.keys)) ? { steps } : { error: "the question changed" };
}

// Dismiss on a Codex question: clear open notes first if any, then Esc interrupts.
export function codexSkipSteps(screen: string): CodexStep[] | undefined {
  const s = parseCodexQuestion(screen);
  if (!s) return;
  return s.writing
    ? [{ expect: { q: s.q, writing: true }, keys: "\x1b" }, { expect: { q: s.q, writing: false }, keys: "\x1b" }]
    : [{ expect: { q: s.q, writing: false }, keys: "\x1b" }];
}
