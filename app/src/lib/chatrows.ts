// The chat's messages as the rows it draws (ChatView): a run of tool calls folds into one "steps" row, and the tools
// running now are left out of it, for the activity block to name; the session's background jobs go under the box.

import type { Job } from "./api";
import type { ChatMessage } from "./chat";
import { duration, KIND_WORD } from "./jobs";

type Tool = Extract<ChatMessage, { role: "tool" }>;
export type Row =
  | { kind: "message"; m: ChatMessage }
  | { kind: "steps"; id: string; tools: Tool[] }
  | { kind: "agent"; m: Tool };

const AGENT = new Set(["Agent", "Task"]);
const isAgentTool = (t: Tool) => !!t.agent || AGENT.has(t.name);

// The tools running now: those with no output in the trailing run of tool messages, while the session works.
// Several when Claude made parallel calls.
export function pendingTools(messages: ChatMessage[], working: boolean): Tool[] {
  if (!working) return [];
  const out: Tool[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== "tool") break;
    if (m.output === undefined) out.unshift(m);
  }
  return out;
}

// The messages as rows: a run of two or more tools (the pending ones left out) is one "steps" row, under its first
// tool's id. A run of one stays a message row. Completed/async helper agent calls stand as their own "agent" row.
export function rows(messages: ChatMessage[], pending: Tool[] = []): Row[] {
  const left = new Set(pending.map((t) => t.id));
  const out: Row[] = [];
  let run: Tool[] = [];
  const flush = () => {
    if (run.length === 1) out.push({ kind: "message", m: run[0] });
    else if (run.length > 1) out.push({ kind: "steps", id: run[0].id, tools: run });
    run = [];
  };
  for (const m of messages) {
    if (left.has(m.id)) continue;
    if (m.role === "tool") {
      if (isAgentTool(m)) {
        flush();
        out.push({ kind: "agent", m });
      } else run.push(m);
    } else {
      flush();
      out.push({ kind: "message", m });
    }
  }
  flush();
  return out;
}

// The past tense of blimpd's tool summaries (src/chat.ts, toolSummary), as the present.
const NOW: [string, string][] = [
  ["Ran ", "Running "],
  ["Edited ", "Editing "],
  ["Wrote ", "Writing "],
  ["Read ", "Reading "],
  ["Searched for ", "Searching for "],
];

// Shell boilerplate at the start of a command: `export NAME=…` and `cd <path>`, each ended by `;` or `&&`.
const WORD = `(?:"[^"]*"|'[^']*'|[^\\s;&'"])+`;
const BOILERPLATE = new RegExp(`^(?:export\\s+\\w+=${WORD}|cd\\s+${WORD})\\s*(?:;|&&)\\s*`);

// A command as the activity lines say it: without leading exports and cds (unless that is all it is), at most 60
// characters, cut with "…" (never between the two halves of an emoji).
export function plainCommand(cmd: string): string {
  let rest = cmd.trim();
  for (let m; (m = BOILERPLATE.exec(rest)); ) rest = rest.slice(m[0].length);
  if (!rest) rest = cmd.trim();
  if (rest.length <= 60) return rest;
  const head = rest.slice(0, 59);
  return (/[\ud800-\udbff]$/.test(head) ? head.slice(0, -1) : head) + "…";
}

// A summary with a command's text plain: "Ran `export A=1; bun test`" -> "Ran bun test". Any other as it is.
const plainSummary = (summary: string) => summary.replace(/^Ran `(.*)`$/s, (_, cmd: string) => "Ran " + plainCommand(cmd));

// What a finished tool did, for the working line: its title (a command's description) when it has one, else its
// summary, a command's plain.
export const didWords = (t: Tool): string => t.title || plainSummary(t.summary);

// What a running tool does: its title as it is, else its summary in the present ("Ran `x`" -> "Running x" and so on);
// any other summary as it is, with "…".
export function nowDoing(t: Tool): string {
  if (t.title) return t.title;
  const s = plainSummary(t.summary);
  for (const [was, is] of NOW) if (s.startsWith(was)) return is + s.slice(was.length);
  return s + "…";
}

// One line of the activity block: an optional kind word ("Agent", "Command"), what it is, since when (ms), and a
// background job's last output line.
export type Doing = { id: string; kind?: string; label: string; since?: number; line?: string };

// The current turn's latest finished tool (after the last user message, whatever came after it), as the working
// line's second part: what Claude did last.
function lastDone(messages: ChatMessage[]): { line?: string } {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "user") break;
    if (m.role === "tool") return { line: didWords(m) };
  }
  return {};
}

// What runs now. draft: a reply is being written. asked: a prompt card is up.
// front: Claude's own turn, while it works and asks nothing: each pending tool, else "Working…" unless the reply
// being written says it (the activity block). back: the background jobs that run, whatever Claude's turn does
// (listed under the message box).
export function activity(o: { messages: ChatMessage[]; working: boolean; draft: boolean; asked: boolean; jobs?: Job[] }): { front: Doing[]; back: Doing[] } {
  const pending = pendingTools(o.messages, o.working && !o.asked);
  const front: Doing[] = pending.map((t) =>
    AGENT.has(t.name) ? { id: t.id, kind: "Agent", label: t.summary.replace(/^Agent: /, ""), since: t.at } : { id: t.id, label: nowDoing(t), since: t.at },
  );
  if (!front.length && o.working && !o.asked && !o.draft) front.push({ id: "working", label: "Working…", ...lastDone(o.messages) });
  const back = (o.jobs ?? [])
    .filter((j) => j.status === "running")
    .map((j) => ({ id: j.id, kind: KIND_WORD[j.kind], label: j.label, since: j.startedAt, ...(j.lastLine && { line: j.lastLine }) }));
  return { front, back };
}

// "12s" under a minute, then lib/jobs.ts duration.
export function ranFor(ms: number): string {
  return ms < 60_000 ? `${Math.floor(Math.max(0, ms) / 1000)}s` : duration(ms);
}

// A message from another Claude session (a teammate agent), as Claude Code logs it: a user entry that starts with
// "Another Claude session sent a message:" and holds a <teammate-message …> block. from: its teammate_id. body: the
// block's JSON `result` (Markdown), else its inner text. undefined for anything else, your own words included.
const PEER_START = "Another Claude session sent a message:";
const PEER_BLOCK = /<teammate-message\b([^>]*)>([\s\S]*?)(?:<\/teammate-message>|$)/;

export function peerMessage(text: string): { from?: string; body: string; markdown: boolean } | undefined {
  if (!text.trimStart().startsWith(PEER_START)) return;
  const m = PEER_BLOCK.exec(text);
  if (!m) return;
  const from = /\bteammate_id="([^"]*)"/.exec(m[1])?.[1] || undefined;
  const inner = m[2].trim();
  try {
    const j = JSON.parse(inner);
    if (j && typeof j === "object" && typeof j.result === "string") return { from, body: j.result, markdown: true };
  } catch {} // not JSON: its text as it is
  return { from, body: inner, markdown: false };
}
