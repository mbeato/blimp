// An Antigravity (agy) conversation as chat messages (docs/DESIGN.md, Chat), the same messages chat.ts makes of a
// Claude transcript, so the chat socket and the apps treat both alike. agy logs a step per line, appended as each is
// done (probed: docs/DESIGN.md, Antigravity), to <antigravity dir>/brain/<id>/.system_generated/logs/:
//   USER_INPUT         what you typed, wrapped in <USER_REQUEST> with agy's own notes after it
//   PLANNER_RESPONSE   a reply: its text (Markdown), its thinking (not shown), its tool calls
//   GENERIC            a tool's result: a reply with K calls at step N is followed by their results at N+1 … N+K
//   CHECKPOINT         a compaction
//   ERROR_MESSAGE      why a reply failed: a notice (a PLANNER_RESPONSE with an error and no text too)
//   SYSTEM_MESSAGE     agy's notes to the model, not shown; except a message from another conversation or a background task update: a notice
// Tool calls take the names the apps already know where there is one (run_command reads as Claude's Bash, read_file
// as Read…); agy's other tools keep their own names, with plain words of their own.

import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { antigravityDir, parseAntigravityTime } from "./antigravity";
import { parseAgyQuestions } from "./agyprompt";
import { type AgentInfo, cap, type ChatMessage, type ChatScan, cut, newScan, num, rel, scanJsonlTail, str, type ToolMessage } from "./chat";
import { diffFromAgyToolInput } from "./chatdiff";
import { costOf, readPrices } from "./usage/prices";
import { agyFamily } from "./usage/scan";

// A scan of an agy log: chat.ts's readAppended and readLast read it with this file's parser. Its tools are keyed by
// the step their result will be logged at.
export const newAgyScan = (dir: string): ChatScan => ({ ...newScan(dir), parse: agyMessagesFromLine });

const SAFE_ID = /^[A-Za-z0-9_.-]+$/;
const REPLIED_CACHE_MAX = 500;
const agyRepliedCache = new Map<string, number | undefined>();
const STEP_RESOLVED_CACHE_MAX = 500;
const agyStepResolvedCache = new Map<string, boolean>();

function isSafeAgyId(conversationId: string): boolean {
  return !!conversationId && conversationId !== "." && conversationId !== ".." && SAFE_ID.test(conversationId);
}

// The conversation's log: the full one, else the one with long fields cut (both are written as agy works).
export function agyTranscriptPath(conversationId: string, dir = antigravityDir()): string | undefined {
  if (!isSafeAgyId(conversationId)) return;
  const logs = join(dir, "brain", conversationId, ".system_generated", "logs");
  return [join(logs, "transcript_full.jsonl"), join(logs, "transcript.jsonl")].find((f) => existsSync(f));
}

function statLogFile(file: string) {
  try {
    const st = statSync(file);
    return st.isFile() && st.size > 0 ? st : undefined;
  } catch {
    return undefined;
  }
}

function resolveAgyLogStat(conversationId: string, dir: string) {
  if (!isSafeAgyId(conversationId)) return undefined;
  const logs = join(dir, "brain", conversationId, ".system_generated", "logs");
  let file = join(logs, "transcript.jsonl");
  let st = statLogFile(file);
  if (!st) {
    file = join(logs, "transcript_full.jsonl");
    st = statLogFile(file);
  }
  return st ? { file, st } : undefined;
}

function lruGet<T>(cache: Map<string, T>, key: string): { hit: true; value: T } | { hit: false } {
  if (!cache.has(key)) return { hit: false };
  const value = cache.get(key)!;
  cache.delete(key);
  cache.set(key, value);
  return { hit: true, value };
}

function lruSet<T>(cache: Map<string, T>, max: number, key: string, value: T) {
  if (!cache.has(key) && cache.size >= max) cache.delete(cache.keys().next().value!);
  cache.set(key, value);
}

function matchAgyReplied(line: string): number | undefined {
  if (!line.includes('"PLANNER_RESPONSE"')) return undefined;
  let r: any;
  try {
    r = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (r?.type !== "PLANNER_RESPONSE" || typeof r.content !== "string" || r.content.trim().length === 0) return undefined;
  const at = parseAntigravityTime(r.created_at);
  return at > 0 ? at : undefined;
}

/** Timestamp (ms) of the latest non-empty PLANNER_RESPONSE reply in an Antigravity conversation log. */
export function agyLastReplied(conversationId: string, dir = antigravityDir()): number | undefined {
  const foundLog = resolveAgyLogStat(conversationId, dir);
  if (!foundLog) return undefined;
  const { file, st } = foundLog;
  const key = `${file}\0${st.mtimeMs}\0${st.size}`;
  const cached = lruGet(agyRepliedCache, key);
  if (cached.hit) return cached.value;
  let found: number | undefined;
  try {
    found = scanJsonlTail(file, st.size, matchAgyReplied);
  } catch {
    return undefined;
  }
  lruSet(agyRepliedCache, REPLIED_CACHE_MAX, key, found);
  return found;
}

function matchAgyStepResolved(line: string, step: number): boolean | undefined {
  if (
    !line.includes('"DONE"') &&
    !line.includes('"ERROR"') &&
    !line.includes('"CANCELED"') &&
    !line.includes('"USER_INPUT"') &&
    !line.includes('"PLANNER_RESPONSE"')
  ) {
    return undefined;
  }
  let r: any;
  try {
    r = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof r?.step_index !== "number") return undefined;
  if (r.step_index === step && (r.status === "DONE" || r.status === "ERROR" || r.status === "CANCELED")) return true;
  if (r.type === "USER_INPUT" || r.type === "PLANNER_RESPONSE") {
    if (r.step_index > step) return true;
    if (r.step_index < step) return false;
  }
  return undefined;
}

/** Whether `step` in an Antigravity conversation log reached a terminal status (DONE/ERROR/CANCELED) or was superseded by a later USER_INPUT / PLANNER_RESPONSE turn. */
export function agyStepResolved(conversationId: string, step: number, dir = antigravityDir()): boolean {
  if (!Number.isInteger(step) || step < 0) return false;
  const foundLog = resolveAgyLogStat(conversationId, dir);
  if (!foundLog) return false;
  const { file, st } = foundLog;
  const key = `${file}\0${st.mtimeMs}\0${st.size}\0${step}`;
  const cached = lruGet(agyStepResolvedCache, key);
  if (cached.hit) return cached.value;
  let resolved = false;
  try {
    resolved = scanJsonlTail(file, st.size, (line) => matchAgyStepResolved(line, step)) === true;
  } catch {
    return false;
  }
  lruSet(agyStepResolvedCache, STEP_RESOLVED_CACHE_MAX, key, resolved);
  return resolved;
}

// The name an agy tool goes by in the chat: the Claude tool the apps word and draw it as, else its own.
const NAMES: Record<string, string> = {
  run_command: "Bash",
  read_file: "Read",
  edit_file: "Edit",
  write_file: "Write",
  search_web: "WebSearch",
  invoke_subagent: "Agent",
};

const TASK: Record<string, string> = { status: "Checked a task", kill: "Stopped a task", list: "Listed tasks" };

// Compact transcript.jsonl wraps string tool args in JSON quotes ("\"...\""); transcript_full.jsonl does not.
export function unquoteAgy(v: unknown): string {
  const s = str(v);
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      const parsed = JSON.parse(s);
      if (typeof parsed === "string") return parsed;
    } catch {}
  }
  return s;
}

// What a call did, in the words chat.ts's toolSummary uses for the same kind of tool.
export function agyToolSummary(name: string, args: any, dir: string): string {
  switch (name) {
    case "run_command":
      return `Ran \`${cut(unquoteAgy(args?.CommandLine).split("\n")[0], 80)}\``;
    case "read_file":
      return `Read ${rel(unquoteAgy(args?.Path), dir)}`;
    case "edit_file":
      return `Edited ${rel(unquoteAgy(args?.Path), dir)}`;
    case "write_file":
      return `Wrote ${rel(unquoteAgy(args?.Path), dir)}`;
    case "search_web":
      return `Searched for ${cut(unquoteAgy(args?.query), 80)}`;
    case "invoke_subagent": {
      const role = unquoteAgy(args?.Role).trim() || unquoteAgy(args?.TypeName).trim();
      return role ? `Agent: ${cut(role, 80)}` : "Agent";
    }
    case "manage_task":
      return TASK[unquoteAgy(args?.Action)] ?? `Task: ${unquoteAgy(args?.Action)}`;
    case "manage_subagents":
      return unquoteAgy(args?.Action) === "list" ? "Listed agents" : `Agents: ${unquoteAgy(args?.Action)}`;
    case "update_steps":
      return "Updated the steps";
    case "send_message":
      return "Sent a message";
    case "ask_question": {
      const qs = parseAgyQuestions(args?.questions);
      const n = qs ? qs.length : 1;
      return n > 1 ? `Asked ${n} questions` : "Asked a question";
    }
    case "call_mcp_tool":
      return `Called ${cut(unquoteAgy(args?.ServerName), 40)}: ${cut(unquoteAgy(args?.ToolName), 40)}`;
    default:
      return name;
  }
}

// What you typed, from inside agy's <USER_REQUEST> wrapper; a prompt logged without one, as it is.
function typedText(c: string): string {
  const open = "<USER_REQUEST>\n";
  const close = c.lastIndexOf("\n</USER_REQUEST>");
  return (c.startsWith(open) && close >= open.length - 1 ? c.slice(open.length, close) : c).trim();
}

// Why a reply failed, in a person's words: agy's safety filter, else its error's first line without web addresses or
// network ones, cut to 200 characters.
export function errorWords(error: string): string {
  if (/content safety filter|blocked by Gemini's filters/i.test(error)) return "Gemini blocked this reply (safety filter)";
  const first = (error.split("\n").find((l) => l.trim()) ?? "")
    .replace(/https?:\/\/[^\s"']+/g, "")
    .replace(/\[[0-9a-fA-F:.]+\](?::\d+)?/g, "")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return "Antigravity error: " + Array.from(first).slice(0, 200).join("");
}

// An error notice, unless the last one said the same (agy can log one failure twice: the reply's error and its own line).
function errorNotice(id: string, at: number, error: string, s: ChatScan): ChatMessage[] {
  const text = errorWords(error);
  if (s.notice === text) return [];
  s.notice = text;
  return [{ id, at, role: "notice", kind: "error", text }];
}

// A message from another conversation (sender=<id>) or a background task update (sender=<id>/task-N), as agy hands
// it to the model: "[Message] … sender=… priority=… content=<text>" inside its SYSTEM_MESSAGE wrapper.
function systemNotice(content: string): { text: string; body: string } | undefined {
  if (!content.includes("<SYSTEM_MESSAGE>\n")) return;
  const inner = content.slice(content.indexOf("<SYSTEM_MESSAGE>\n") + "<SYSTEM_MESSAGE>\n".length);
  const m = /^\[Message\] [^\n]*?\bsender=(\S+) [^\n]*?\bcontent=([\s\S]*)$/.exec(inner);
  if (!m) return;
  const sender = m[1];
  const body = m[2].replace(/\n<\/SYSTEM_MESSAGE>\s*$/, "").trim();
  if (!body) return;
  if (/^[^/\s]+\/task-[^/\s]+$/.test(sender)) return { text: "Background task update", body };
  if (!sender.includes("/")) return { text: "Message from another session", body };
}

// What agy logs for a command you declined, and what the chat says instead of agy's instructions to the model.
const DECLINED = /user denied permission to run command/;

// A result's text without the "Created At:" and "Completed At:" lines agy starts it with.
const HEADER = /^(?:(?:Created|Completed) At: [^\n]*(?:\n|$))+/;
const resultText = (c: string) => c.replace(HEADER, "");

function completedTime(c: string): number {
  const head = HEADER.exec(c)?.[0];
  const m = head && /^Completed At:\s*(.+)$/m.exec(head);
  return m ? parseAntigravityTime(m[1].trim()) : 0;
}

export function agyMessagesFromLine(line: string, s: ChatScan): ChatMessage[] {
  let r: any;
  try {
    r = JSON.parse(line);
  } catch {
    return [];
  }
  const step = r?.step_index;
  if (typeof step !== "number") return [];
  const id = `s${step}`;
  const at = parseAntigravityTime(r.created_at);
  const rawModel = typeof r.model === "string" && r.model ? r.model : "";
  const model = rawModel ? (s.agyModel = agyFamily(rawModel)) : undefined;
  if (typeof r.input_tokens === "number") {
    const costModel = model ?? s.agyModel ?? "";
    if (costModel) {
      const c = costOf(
        {
          replies: 1,
          input: num(r.input_tokens),
          output: num(r.output_tokens),
          cacheRead: num(r.cache_read_tokens),
          write5m: 0,
          write1h: 0,
        },
        costModel,
        "",
        (s.prices ??= readPrices().extra),
      );
      if (c !== undefined) s.cost = (s.cost ?? 0) + c;
    }
  }
  switch (r.type) {
    case "USER_INPUT": {
      const text = typedText(str(r.content));
      if (text) s.notice = undefined;
      return text ? [{ id, at, role: "user", text }] : [];
    }
    case "ERROR_MESSAGE":
      return str(r.error).trim() ? errorNotice(id, at, str(r.error), s) : [];
    case "SYSTEM_MESSAGE": {
      if (r.source === "SYSTEM_SDK") return [];
      const n = systemNotice(str(r.content));
      return n ? [{ id, at, role: "notice", kind: "peer", text: n.text, body: n.body }] : [];
    }
    case "CHECKPOINT":
      return [{ id, at, role: "compacted" }];
    case "PLANNER_RESPONSE": {
      const eff = rawModel.match(/-(low|medium|high|xhigh)$/)?.[1];
      if (eff) s.effort = eff;
      const out: ChatMessage[] = [];
      if (str(r.content).trim()) {
        s.notice = undefined;
        out.push({ id, at, role: "assistant", text: r.content, ...(model && { model }) });
      } else if (str(r.error).trim()) out.push(...errorNotice(id, at, str(r.error), s));
      if (!Array.isArray(r.tool_calls)) return out;
      r.tool_calls.forEach((c: any, i: number) => {
        const name = str(c?.name);
        const title = name === "run_command" ? cut(unquoteAgy(c?.args?.toolSummary).trim(), 80) : "";
        const diff = diffFromAgyToolInput(name, c?.args, s.dir);
        const role = (unquoteAgy(c?.args?.Role).trim() || unquoteAgy(c?.args?.TypeName).trim());
        const agent: AgentInfo | undefined = name === "invoke_subagent" ? { ...(role && { role }) } : undefined;
        const t: ToolMessage = {
          id: `${id}c${i}`,
          at,
          role: "tool",
          name: NAMES[name] ?? name,
          summary: agyToolSummary(name, c?.args, s.dir),
          ...(title && { title }),
          input: cap(name === "run_command" ? unquoteAgy(c?.args?.CommandLine) : JSON.stringify(c?.args ?? {}, null, 2)),
          ...(diff && { diff }),
          ...(agent && { agent }),
        };
        s.tools.set(String(step + 1 + i), t);
        out.push({ ...t });
      });
      return out;
    }
    case "GENERIC": {
      const t = s.tools.get(String(step));
      if (!t) return [];
      s.tools.delete(String(step));
      const raw = str(r.content);
      const doneAt = completedTime(raw) || at;
      if (doneAt > 0) t.doneAt = doneAt;
      t.output = DECLINED.test(str(r.error)) ? "You declined this command" : cap([str(r.error), resultText(raw)].filter((x) => x.trim()).join("\n"));
      if (r.status === "ERROR" || r.status === "CANCELED" || str(r.error)) t.error = true;
      if (t.agent || t.name === "Agent") {
        const cid = /"conversationId"\s*:\s*"([^"]+)"/.exec(t.output)?.[1];
        if (cid) t.agent = { ...t.agent, id: cid, ...(!t.error && { async: true }) };
      }
      return [{ ...t }];
    }
    default:
      return [];
  }
}
