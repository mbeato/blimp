// Background subagent jobs for an Antigravity (agy) session, read incrementally from its parent
// conversation log, reconciled with conversation_summaries.db, and enriched by tailing each
// running subagent's own transcript for its latest step.

import { closeSync, existsSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { type Job, redact } from "./activity";
import { agyTranscriptPath, unquoteAgy } from "./agychat";
import { antigravityDir, antigravitySubagentState, parseAntigravityTime } from "./antigravity";

const KEEP_DONE = 30 * 60_000;
const MAX_JOBS = 100;
const MAX_CALLS = 50;
const CHUNK = 16 << 20;
const TAIL_BYTES = 32 * 1024;
const RESUME_IDLE_GRACE_MS = 10_000;
const SAFE_ID = /^[A-Za-z0-9_.-]+$/;

type AgyJobRecord = Job & { lastReportAt?: number; resumedAt?: number };
type PendingAgyCall =
  | { kind: "spawn"; label: string; at: number }
  | { kind: "resume"; recipient: string; at: number };

export type AgyActivity = {
  offset: number;
  skipping?: boolean;
  calls: Map<number, PendingAgyCall>;
  jobs: Map<string, AgyJobRecord>;
};

// Prefer compact transcript.jsonl over transcript_full.jsonl when tailing a subagent's last 32 KB:
// transcript_full.jsonl embeds untruncated tool outputs that can easily push the latest PLANNER_RESPONSE past 32 KB.
function agySubagentTailPath(conversationId: string, dir: string): string | undefined {
  if (!conversationId || conversationId === "." || conversationId === ".." || !SAFE_ID.test(conversationId)) return undefined;
  const logs = join(dir, "brain", conversationId, ".system_generated", "logs");
  return [join(logs, "transcript.jsonl"), join(logs, "transcript_full.jsonl")].find((f) => existsSync(f));
}

export const newAgyActivity = (): AgyActivity => ({ offset: 0, calls: new Map(), jobs: new Map() });

const cut = (s: string, n: number) => Array.from(s).slice(0, n).join("");
const cleanLabel = (s: string) => cut(redact(s.replace(/\s+/g, " ").trim()), 120);
const cleanLine = (s: string) => cut(redact(s.replace(/\s+/g, " ").trim()), 160);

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

function parseIdList(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim());
  const raw = unquoteAgy(v).trim();
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim());
  } catch {}
  return [];
}

function parseSystemSender(content: string): { sender: string; body: string } | undefined {
  const idx = content.indexOf("<SYSTEM_MESSAGE>\n");
  if (idx < 0) return undefined;
  const inner = content.slice(idx + "<SYSTEM_MESSAGE>\n".length);
  const m = /^\[Message\] [^\n]*?\bsender=(\S+) [^\n]*?\bcontent=([\s\S]*)$/.exec(inner);
  if (!m) return undefined;
  const sender = m[1];
  if (!sender || sender.includes("/")) return undefined;
  const body = m[2].replace(/\n<\/SYSTEM_MESSAGE>\s*$/, "").trim();
  return body ? { sender, body } : undefined;
}

function prune(a: AgyActivity, at: number) {
  for (const [id, j] of a.jobs) if (j.status !== "running" && (j.endedAt ?? 0) < at - KEEP_DONE) a.jobs.delete(id);
  for (const [id, j] of a.jobs) if (a.jobs.size > MAX_JOBS && j.status !== "running") a.jobs.delete(id);
}

export function foldAgyLine(a: AgyActivity, line: string): void {
  if (
    !line ||
    (!line.includes("invoke_subagent") &&
      !line.includes("conversationId") &&
      !line.includes("manage_subagents") &&
      !line.includes("send_message") &&
      !line.includes('"SYSTEM_MESSAGE"') &&
      !(a.calls.size > 0 && line.includes('"GENERIC"')))
  ) {
    return;
  }
  let r: any;
  try {
    r = JSON.parse(line);
  } catch {
    return;
  }
  const step = r?.step_index;
  if (typeof step !== "number") return;
  const at = parseAntigravityTime(typeof r.created_at === "string" ? r.created_at : "");

  if (r.type === "PLANNER_RESPONSE" && Array.isArray(r.tool_calls)) {
    r.tool_calls.forEach((c: any, i: number) => {
      const name = typeof c?.name === "string" ? c.name : "";
      if (name === "invoke_subagent") {
        const role = unquoteAgy(c?.args?.Role).trim() || unquoteAgy(c?.args?.TypeName).trim();
        a.calls.set(step + 1 + i, { kind: "spawn", label: cleanLabel(role || "Agent"), at });
        if (a.calls.size > MAX_CALLS) a.calls.delete(a.calls.keys().next().value!);
      } else if (name === "send_message") {
        const recipient = unquoteAgy(c?.args?.Recipient).trim();
        if (recipient && a.jobs.has(recipient)) {
          a.calls.set(step + 1 + i, { kind: "resume", recipient, at });
          if (a.calls.size > MAX_CALLS) a.calls.delete(a.calls.keys().next().value!);
        }
      } else if (name === "manage_subagents") {
        const action = unquoteAgy(c?.args?.Action).trim();
        if (action === "kill") {
          for (const cid of parseIdList(c?.args?.ConversationIds)) {
            const j = a.jobs.get(cid);
            if (j && j.status === "running") {
              j.status = "stopped";
              j.endedAt = at || Date.now();
            }
          }
        } else if (action === "kill_all") {
          for (const j of a.jobs.values()) {
            if (j.status === "running") {
              j.status = "stopped";
              j.endedAt = at || Date.now();
            }
          }
        }
      }
    });
    return;
  }

  if (r.type === "GENERIC") {
    const call = a.calls.get(step);
    if (!call) return;
    a.calls.delete(step);
    if (r.status === "ERROR" || r.status === "CANCELED" || (typeof r.error === "string" && r.error.trim())) return;
    if (call.kind === "resume") {
      const j = a.jobs.get(call.recipient);
      if (j) {
        j.status = "running";
        j.resumedAt = call.at || at || Date.now();
        delete j.endedAt;
        delete j.summary;
        delete j.lastReportAt;
      }
      return;
    }
    const content = typeof r.content === "string" ? r.content : "";
    const cid = /"conversationId"\s*:\s*"([^"]+)"/.exec(content)?.[1];
    if (!cid) return;
    const startedAt = call.at || at || Date.now();
    a.jobs.set(cid, {
      id: cid,
      kind: "agent",
      label: call.label || "Agent",
      startedAt,
      status: "running",
    });
    prune(a, startedAt);
    return;
  }

  if (r.type === "SYSTEM_MESSAGE" && r.source !== "SYSTEM_SDK" && typeof r.content === "string") {
    const msg = parseSystemSender(r.content);
    if (!msg) return;
    const j = a.jobs.get(msg.sender);
    if (!j) return;
    const summary = firstContentLine(msg.body);
    if (summary) j.summary = summary;
    if (at > 0) j.lastReportAt = at;
  }
}

function formatAgyAgentTool(name: string, args: any): string {
  const file = (k: string) => {
    const p = unquoteAgy(args?.[k]).trim();
    return p ? basename(p) : "";
  };
  switch (name) {
    case "read_file":
      return file("Path") ? `Reading ${file("Path")}` : "Reading file";
    case "edit_file":
      return file("Path") ? `Editing ${file("Path")}` : "Editing file";
    case "write_file":
      return file("Path") ? `Writing ${file("Path")}` : "Writing file";
    case "run_command": {
      const desc = unquoteAgy(args?.toolSummary).trim();
      if (desc) return desc;
      const cmd = unquoteAgy(args?.CommandLine).split("\n")[0].trim();
      return cmd ? `Running ${cmd}` : "Running command";
    }
    case "search_web": {
      const q = unquoteAgy(args?.query).trim();
      return q ? `Searching web: ${q}` : "Searching web";
    }
    case "invoke_subagent": {
      const role = unquoteAgy(args?.Role).trim() || unquoteAgy(args?.TypeName).trim();
      return role ? `Agent: ${role}` : "Running agent";
    }
    case "call_mcp_tool": {
      const srv = unquoteAgy(args?.ServerName).trim();
      const tool = unquoteAgy(args?.ToolName).trim();
      return srv && tool ? `${srv}: ${tool}` : tool || srv || "Running tool";
    }
    case "update_steps":
      return "Updating steps";
    case "send_message":
      return "Sending report";
    default:
      return name || "Working";
  }
}

export function agyAgentTailFromText(text: string): { lastLine?: string; summary?: string } {
  const lines = text.split("\n");
  let lastLine: string | undefined;
  let summary: string | undefined;
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (!l || !l.includes('"PLANNER_RESPONSE"')) continue;
    let r: any;
    try {
      r = JSON.parse(l);
    } catch {
      continue;
    }
    if (r?.type !== "PLANNER_RESPONSE") continue;
    if (!summary && typeof r.content === "string" && r.content.trim()) {
      summary = firstContentLine(r.content);
    }
    if (!lastLine) {
      if (Array.isArray(r.tool_calls) && r.tool_calls.length > 0) {
        for (let k = r.tool_calls.length - 1; k >= 0; k--) {
          const tc = r.tool_calls[k];
          if (typeof tc?.name === "string" && tc.name) {
            lastLine = cleanLine(formatAgyAgentTool(tc.name, tc.args));
            break;
          }
        }
      }
      if (!lastLine && typeof r.content === "string" && r.content.trim()) {
        lastLine = firstContentLine(r.content);
      }
    }
    if (lastLine && summary) break;
  }
  return { ...(lastLine && { lastLine }), ...(summary && { summary }) };
}

const agyAgentTails = new Map<string, { size: number; mtimeMs: number; lastLine?: string; summary?: string }>();

export function agyAgentTail(path: string): { lastLine?: string; summary?: string } {
  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(path);
  } catch {
    return {};
  }
  const cached = agyAgentTails.get(path);
  if (cached && cached.size === st.size && cached.mtimeMs === st.mtimeMs) {
    return { ...(cached.lastLine && { lastLine: cached.lastLine }), ...(cached.summary && { summary: cached.summary }) };
  }
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const n = Math.min(TAIL_BYTES, st.size);
    const buf = Buffer.alloc(n);
    const got = n > 0 ? readSync(fd, buf, 0, n, st.size - n) : 0;
    const res = got > 0 ? agyAgentTailFromText(buf.toString("utf8", 0, got)) : {};
    if (agyAgentTails.size > 500) agyAgentTails.clear();
    agyAgentTails.set(path, { size: st.size, mtimeMs: st.mtimeMs, ...res });
    return res;
  } catch {
    return {};
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const scans = new Map<string, AgyActivity>();

export function agyTranscriptActivity(file: string, chunk = CHUNK): AgyActivity | undefined {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return undefined;
  }
  try {
    const size = fstatSync(fd).size;
    let a = scans.get(file);
    if (!a || size < a.offset) scans.set(file, (a = newAgyActivity()));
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
      for (const line of buf.toString("utf8", start, end).split("\n")) foldAgyLine(a, line);
      a.offset += end + 1;
    }
    return a;
  } finally {
    closeSync(fd);
  }
}

export function shownAgyJobs(a: AgyActivity, agyDir = antigravityDir(), now = Date.now()): Job[] {
  if (a.jobs.size > MAX_JOBS / 2) prune(a, now);
  const out: Job[] = [];
  for (const rec of a.jobs.values()) {
    if (rec.status !== "running" && (rec.endedAt ?? 0) < now - KEEP_DONE) continue;
    const db = antigravitySubagentState(rec.id, agyDir);
    const activeSince = rec.resumedAt ?? rec.startedAt;
    const reported = !!(rec.lastReportAt && rec.lastReportAt >= activeSince);
    if (db) {
      if (db.killed) {
        rec.status = "stopped";
        rec.endedAt = db.updatedAt || rec.endedAt || now;
        delete rec.resumedAt;
      } else if (db.status === "CASCADE_RUN_STATUS_RUNNING") {
        if (rec.status !== "running") {
          delete rec.summary;
          delete rec.lastReportAt;
        }
        rec.status = "running";
        delete rec.endedAt;
        delete rec.resumedAt;
      } else if (db.status === "CASCADE_RUN_STATUS_IDLE" && rec.status === "running") {
        const staleResumeGrace =
          !reported &&
          !!rec.resumedAt &&
          now - rec.resumedAt < RESUME_IDLE_GRACE_MS &&
          db.updatedAt > 0 &&
          Math.floor(rec.resumedAt / 1000) > Math.floor(db.updatedAt / 1000);
        if (!staleResumeGrace) {
          rec.status = "done";
          rec.endedAt = Math.max(db.updatedAt, reported ? rec.lastReportAt! : 0) || rec.endedAt || now;
          delete rec.resumedAt;
        }
      }
    } else if (rec.status === "running" && reported) {
      rec.status = "done";
      rec.endedAt = rec.lastReportAt!;
      delete rec.resumedAt;
    }

    if (rec.status !== "running" && (rec.endedAt ?? 0) < now - KEEP_DONE) continue;
    const { lastReportAt: _r, resumedAt: _res, ...j } = rec;
    if (j.status === "running" || (j.status === "done" && !j.summary)) {
      const subFile = agySubagentTailPath(j.id, agyDir);
      if (subFile) {
        const tail = agyAgentTail(subFile);
        if (j.status === "running") {
          if (tail.lastLine) j.lastLine = tail.lastLine;
        } else if (tail.summary) {
          j.summary = tail.summary;
        }
      }
    }
    out.push(j);
  }
  return out.sort((x, y) => x.startedAt - y.startedAt);
}

export function agySessionActivity(sessionId: string, agyDir = antigravityDir(), now = Date.now()): { jobs?: Job[] } {
  const file = agyTranscriptPath(sessionId, agyDir);
  if (!file) return {};
  const a = agyTranscriptActivity(file);
  if (!a || a.jobs.size === 0) return {};
  const jobs = shownAgyJobs(a, agyDir, now);
  return jobs.length ? { jobs } : {};
}
