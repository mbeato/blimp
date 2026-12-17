// Background subagent jobs for a Codex (Astra) session, read incrementally from its parent
// rollout JSONL (SubAgentActivity + spawn_agent calls) and enriched by tailing each subagent's
// own rollout transcript for its latest step and completion summary.

import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { basename } from "node:path";
import { type Job, redact } from "./activity";
import { codexDir, codexTranscriptPath } from "./codex";
import { assistantMessageText, codexSpawnLabel, humanCodexTaskName } from "./codexchat";

const KEEP_DONE = 30 * 60_000;
const MAX_JOBS = 100;
const MAX_CALLS = 50;
const CHUNK = 16 << 20;
const TAIL_BYTES = 32 * 1024;
const ROLLOUT_RETRY_MS = 10_000;

type CodexJobRecord = Job & { resumedAt?: number; rolloutPath?: string; rolloutMissAt?: number };

export type CodexActivity = {
  offset: number;
  skipping?: boolean;
  calls: Map<string, { label: string; at: number }>;
  jobs: Map<string, CodexJobRecord>;
};

export const newCodexActivity = (): CodexActivity => ({ offset: 0, calls: new Map(), jobs: new Map() });

const str = (v: unknown) => (typeof v === "string" ? v : "");
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const cut = (s: string, n: number) => Array.from(s).slice(0, n).join("");
const cleanLabel = (s: string) => cut(redact(s.replace(/\s+/g, " ").trim()), 120);
const cleanLine = (s: string) => cut(redact(s.replace(/\s+/g, " ").trim()), 160);

function parseArgs(raw: unknown): any {
  if (raw && typeof raw === "object") return raw;
  if (typeof raw === "string") {
    try {
      const v = JSON.parse(raw);
      if (v && typeof v === "object") return v;
    } catch {}
  }
  return undefined;
}

function unwrapCommand(v: unknown): string {
  if (typeof v === "string") return v;
  if (!Array.isArray(v)) return "";
  const parts = v.filter((x): x is string => typeof x === "string");
  if (!parts.length) return "";
  if (parts.length >= 3 && /^(?:bash|sh|zsh)$/.test(parts[0]) && (parts[1] === "-c" || parts[1] === "-lc")) return parts[2];
  return parts.join(" ");
}

function firstContentLine(text: string): string | undefined {
  let inFence = false;
  let fallback: string | undefined;
  for (const raw of text.split("\n")) {
    const l = raw.trim();
    if (!l) continue;
    if (l.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      fallback ??= l;
      continue;
    }
    return cleanLine(l);
  }
  return fallback ? cleanLine(fallback) : undefined;
}

function prune(a: CodexActivity, at: number) {
  for (const [id, j] of a.jobs) if (j.status !== "running" && (j.endedAt ?? 0) < at - KEEP_DONE) a.jobs.delete(id);
  for (const [id, j] of a.jobs) if (a.jobs.size > MAX_JOBS && j.status !== "running") a.jobs.delete(id);
}

export function foldCodexLine(a: CodexActivity, line: string): void {
  if (
    !line ||
    (!line.includes("SubAgentActivity") &&
      !line.includes('"spawn_agent"') &&
      !(a.calls.size > 0 && line.includes('"function_call_output"')))
  ) {
    return;
  }
  let r: any;
  try {
    r = JSON.parse(line);
  } catch {
    return;
  }
  const p = r?.payload;
  if (!p || typeof p !== "object") return;
  const at = typeof r.timestamp === "string" ? Date.parse(r.timestamp) || 0 : 0;

  if (r.type === "response_item" && p.type === "function_call" && p.name === "spawn_agent") {
    const callId = str(p.call_id) || str(p.id);
    if (!callId) return;
    const parsed = parseArgs(p.arguments ?? p.input);
    a.calls.set(callId, { label: cleanLabel(codexSpawnLabel(parsed)), at });
    if (a.calls.size > MAX_CALLS) a.calls.delete(a.calls.keys().next().value!);
    return;
  }

  if (r.type === "event_msg" && p.type === "item_completed" && p.item?.type === "SubAgentActivity") {
    const it = p.item;
    const agentId = str(it.agent_thread_id).trim();
    if (!agentId) return;
    const kind = str(it.kind).toLowerCase();
    const startedAt = num(p.started_at_ms) || at || Date.now();
    const endedAt = num(p.completed_at_ms) || at || Date.now();

    if (kind === "started") {
      const callId = str(it.id);
      const call = callId ? a.calls.get(callId) : undefined;
      if (call && callId) a.calls.delete(callId);
      const pathLabel = typeof it.agent_path === "string" ? humanCodexTaskName(it.agent_path) : "";
      const label = cleanLabel(call?.label || pathLabel || "Agent");
      a.jobs.set(agentId, {
        id: agentId,
        kind: "agent",
        label,
        startedAt: call?.at || startedAt,
        status: "running",
      });
      prune(a, startedAt);
    } else if (kind === "interacted") {
      const j = a.jobs.get(agentId);
      if (j) {
        j.status = "running";
        j.resumedAt = startedAt;
        delete j.endedAt;
        delete j.summary;
      } else {
        const pathLabel = typeof it.agent_path === "string" ? humanCodexTaskName(it.agent_path) : "";
        a.jobs.set(agentId, {
          id: agentId,
          kind: "agent",
          label: cleanLabel(pathLabel || "Agent"),
          startedAt,
          status: "running",
          resumedAt: startedAt,
        });
        prune(a, startedAt);
      }
    } else if (kind === "completed") {
      const j = a.jobs.get(agentId);
      if (j) {
        j.status = "done";
        j.endedAt = endedAt;
      }
    } else if (kind === "failed" || kind === "error") {
      const j = a.jobs.get(agentId);
      if (j) {
        j.status = "failed";
        j.endedAt = endedAt;
      }
    } else if (kind === "cancelled" || kind === "canceled" || kind === "stopped" || kind === "closed" || kind === "interrupted") {
      const j = a.jobs.get(agentId);
      if (j) {
        j.status = "stopped";
        j.endedAt = endedAt;
      }
    }
    return;
  }

  // Fallback for older Codex versions that return {"agent_id": "..."} in spawn_agent's function_call_output
  // without emitting SubAgentActivity items.
  if (r.type === "response_item" && p.type === "function_call_output") {
    const callId = str(p.call_id);
    const call = callId ? a.calls.get(callId) : undefined;
    if (!call) return;
    a.calls.delete(callId);
    if (p.is_error === true || p.status === "error" || p.status === "failed") return;
    const rawOut = typeof p.output === "string" ? p.output : JSON.stringify(p.output ?? "");
    const aid = /"(?:agent_id|id)"\s*:\s*"([^"]+)"/.exec(rawOut)?.[1];
    if (!aid || a.jobs.has(aid)) return;
    const startedAt = call.at || at || Date.now();
    a.jobs.set(aid, {
      id: aid,
      kind: "agent",
      label: call.label || "Agent",
      startedAt,
      status: "running",
    });
    prune(a, startedAt);
  }
}

// Codex 0.170 `exec` custom tool calls often wrap shell commands in a small JS snippet like:
//   text(await tools.exec_command({cmd:`git diff ...`}))
//   await eval(load('cmd'))(`sed -n ...`)
// Pull out the inner shell command so the live card subtitle reads cleanly.
function unwrapCodexExec(raw: string): string {
  const s = raw.trim();
  const cmdProp = /\bcmd\s*:\s*(?:`([^`]+)`|"([^"]+)"|'([^']+)')/.exec(s);
  const inner = cmdProp?.[1] ?? cmdProp?.[2] ?? cmdProp?.[3];
  if (inner?.trim()) return inner.trim().split("\n")[0].trim();
  const evalCall = /eval\s*\(\s*load\s*\([^)]*\)\s*\)\s*\(\s*(?:`([^`]+)`|"([^"]+)"|'([^']+)')/.exec(s);
  const evalInner = evalCall?.[1] ?? evalCall?.[2] ?? evalCall?.[3];
  if (evalInner?.trim()) return evalInner.trim().split("\n")[0].trim();
  return s.split("\n")[0].trim();
}

function formatCodexAgentTool(name: string, rawInput: unknown): string {
  const parsed = parseArgs(rawInput);
  const rawStr = typeof rawInput === "string" ? rawInput : "";
  const file = (...keys: string[]) => {
    for (const k of keys) {
      const p = str(parsed?.[k]).trim();
      if (p) return basename(p);
    }
    return "";
  };
  switch (name) {
    case "exec":
    case "exec_command":
    case "shell_command":
    case "shell":
    case "local_shell":
    case "container.exec": {
      const desc = str(parsed?.justification ?? parsed?.description).trim();
      if (desc) return desc;
      const cmd = str(parsed?.cmd) || unwrapCommand(parsed?.command) || (parsed ? "" : unwrapCodexExec(rawStr));
      const first = cmd.split("\n")[0].trim();
      return first ? `Running ${first}` : "Running command";
    }
    case "apply_patch": {
      const patch = str(parsed?.patch ?? parsed?.input) || rawStr;
      const m = /^\*\*\* (Add|Update|Delete) File:\s*(.+)$/m.exec(patch);
      if (m) {
        const f = basename(m[2].trim());
        return m[1] === "Add" ? `Writing ${f}` : `Editing ${f}`;
      }
      return "Editing files";
    }
    case "read_file":
    case "read": {
      const f = file("file_path", "path", "file");
      return f ? `Reading ${f}` : "Reading file";
    }
    case "write_file":
    case "create_file": {
      const f = file("file_path", "path", "file");
      return f ? `Writing ${f}` : "Writing file";
    }
    case "edit_file": {
      const f = file("file_path", "path", "file");
      return f ? `Editing ${f}` : "Editing file";
    }
    case "grep_files":
    case "find_files": {
      const pat = str(parsed?.pattern ?? parsed?.glob ?? parsed?.query).trim();
      return pat ? `Searching for ${pat}` : "Searching files";
    }
    case "web_search": {
      const q = str(parsed?.query ?? parsed?.q).trim();
      return q ? `Searching web: ${q}` : "Searching web";
    }
    case "spawn_agent": {
      const label = codexSpawnLabel(parsed);
      return label ? `Agent: ${label}` : "Running agent";
    }
    default:
      return name || "Working";
  }
}

export function codexAgentTailFromText(text: string): { lastLine?: string; summary?: string; taskCompleteAt?: number } {
  const lines = text.split("\n");
  let lastLine: string | undefined;
  let summary: string | undefined;
  let taskCompleteAt: number | undefined;

  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (
      !l ||
      (!l.includes('"function_call"') &&
        !l.includes('"custom_tool_call"') &&
        !l.includes('"CommandExecution"') &&
        !l.includes('"task_complete"') &&
        !l.includes('"AgentMessage"') &&
        !l.includes('"assistant"'))
    ) {
      continue;
    }
    let r: any;
    try {
      r = JSON.parse(l);
    } catch {
      continue;
    }
    const p = r?.payload;
    if (!p || typeof p !== "object") continue;

    if (r.type === "event_msg") {
      if (p.type === "task_complete") {
        if (taskCompleteAt === undefined) {
          const at = typeof r.timestamp === "string" ? Date.parse(r.timestamp) || 0 : 0;
          if (at > 0) taskCompleteAt = at;
        }
        if (!summary && typeof p.last_agent_message === "string" && p.last_agent_message.trim()) {
          summary = firstContentLine(p.last_agent_message);
        }
        continue;
      }
      if (p.type === "item_completed" && p.item && typeof p.item === "object") {
        if (!lastLine && p.item.type === "CommandExecution") {
          const cmd = str(p.item.parsed_cmd?.[0]?.cmd) || unwrapCommand(p.item.command);
          const first = cmd.split("\n")[0].trim();
          if (first) lastLine = cleanLine(`Running ${first}`);
        } else if (p.item.type === "AgentMessage") {
          const msg = Array.isArray(p.item.content)
            ? p.item.content
                .filter((c: any) => c && typeof c === "object" && typeof c.text === "string")
                .map((c: any) => c.text)
                .join("\n")
            : assistantMessageText(p.item.content);
          if (msg.trim()) {
            const lineText = firstContentLine(msg);
            if (!summary && lineText) summary = lineText;
            if (!lastLine && lineText) lastLine = lineText;
          }
        }
      }
      continue;
    }

    if (r.type === "response_item") {
      if (!lastLine && (p.type === "function_call" || p.type === "custom_tool_call") && typeof p.name === "string") {
        const rawInput = p.type === "custom_tool_call" ? (p.input ?? p.arguments) : (p.arguments ?? p.input);
        lastLine = cleanLine(formatCodexAgentTool(p.name, rawInput));
      } else if (p.type === "message" && p.role === "assistant") {
        const msg = assistantMessageText(p.content);
        if (msg.trim()) {
          const lineText = firstContentLine(msg);
          if (!summary && lineText) summary = lineText;
          if (!lastLine && lineText) lastLine = lineText;
        }
      }
    }
    if (lastLine && summary && taskCompleteAt !== undefined) break;
  }

  return {
    ...(lastLine && { lastLine }),
    ...(summary && { summary }),
    ...(taskCompleteAt !== undefined && { taskCompleteAt }),
  };
}

const codexAgentTails = new Map<string, { size: number; mtimeMs: number; lastLine?: string; summary?: string; taskCompleteAt?: number }>();

export function codexAgentTail(path: string): { lastLine?: string; summary?: string; taskCompleteAt?: number } {
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(path);
  } catch {
    return {};
  }
  const cached = codexAgentTails.get(path);
  if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
    return {
      ...(cached.lastLine && { lastLine: cached.lastLine }),
      ...(cached.summary && { summary: cached.summary }),
      ...(cached.taskCompleteAt !== undefined && { taskCompleteAt: cached.taskCompleteAt }),
    };
  }
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const n = Math.min(TAIL_BYTES, st.size);
    const buf = Buffer.alloc(n);
    const got = n > 0 ? readSync(fd, buf, 0, n, st.size - n) : 0;
    const res = got > 0 ? codexAgentTailFromText(buf.toString("utf8", 0, got)) : {};
    if (codexAgentTails.size > 500) codexAgentTails.clear();
    codexAgentTails.set(path, { size: st.size, mtimeMs: st.mtimeMs, ...res });
    return res;
  } catch {
    return {};
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const scans = new Map<string, CodexActivity>();

export function codexTranscriptActivity(file: string, chunk = CHUNK): CodexActivity | undefined {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return undefined;
  }
  try {
    const size = fstatSync(fd).size;
    let a = scans.get(file);
    if (!a || size < a.offset) scans.set(file, (a = newCodexActivity()));
    while (a.offset < size) {
      const buf = Buffer.alloc(Math.min(chunk, size - a.offset));
      const n = readSync(fd, buf, 0, buf.length, a.offset);
      if (n === 0) break;
      let start = 0;
      if (a.skipping) {
        const nl = buf.subarray(0, n).indexOf(10);
        if (nl < 0) {
          a.offset += n;
          continue;
        }
        start = nl + 1;
        a.skipping = false;
      }
      const end = buf.lastIndexOf(10, n - 1);
      if (end < start) {
        if (start > 0) a.offset += start;
        else if (a.offset + n < size) {
          a.skipping = true;
          a.offset += n;
        } else break;
        continue;
      }
      for (const line of buf.toString("utf8", start, end).split("\n")) foldCodexLine(a, line);
      a.offset += end + 1;
    }
    return a;
  } finally {
    closeSync(fd);
  }
}

export function shownCodexJobs(a: CodexActivity, dataDir = codexDir(), now = Date.now(), processStart?: number): Job[] {
  if (a.jobs.size > MAX_JOBS / 2) prune(a, now);
  const out: Job[] = [];
  for (const rec of a.jobs.values()) {
    if (rec.status !== "running" && (rec.endedAt ?? 0) < now - KEEP_DONE) continue;

    const needTail = rec.status === "running" || (rec.status === "done" && !rec.summary);
    let subFile = rec.rolloutPath;
    if (needTail && !subFile && (!rec.rolloutMissAt || now - rec.rolloutMissAt >= ROLLOUT_RETRY_MS)) {
      const found = codexTranscriptPath(rec.id, dataDir);
      if (found) {
        subFile = rec.rolloutPath = found;
        delete rec.rolloutMissAt;
      } else {
        rec.rolloutMissAt = now;
      }
    }
    const tail = needTail && subFile ? codexAgentTail(subFile) : undefined;

    if (rec.status === "running") {
      const activeSince = rec.resumedAt ?? rec.startedAt;
      if (tail?.taskCompleteAt && tail.taskCompleteAt >= activeSince) {
        rec.status = "done";
        rec.endedAt = tail.taskCompleteAt;
        if (tail.summary) rec.summary = tail.summary;
      } else if (processStart && activeSince < processStart) {
        rec.status = "stopped";
        rec.endedAt = processStart;
      }
    }

    if (rec.status !== "running" && (rec.endedAt ?? 0) < now - KEEP_DONE) continue;
    const { resumedAt: _res, rolloutPath: _rp, rolloutMissAt: _rm, ...j } = rec;
    if (tail) {
      if (j.status === "running") {
        if (tail.lastLine) j.lastLine = tail.lastLine;
      } else if (j.status === "done" && !j.summary && tail.summary) {
        if (!rec.resumedAt || (tail.taskCompleteAt && tail.taskCompleteAt >= rec.resumedAt)) {
          j.summary = tail.summary;
        }
      }
    }
    out.push(j);
  }
  return out.sort((x, y) => x.startedAt - y.startedAt);
}

export function codexSessionActivity(file: string, dataDir = codexDir(), now = Date.now(), processStart?: number): { jobs?: Job[] } {
  const a = codexTranscriptActivity(file);
  if (!a || a.jobs.size === 0) return {};
  const jobs = shownCodexJobs(a, dataDir, now, processStart);
  return jobs.length ? { jobs } : {};
}
