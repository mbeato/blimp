// The chat's messages as the rows it draws (ChatView): a run of tool calls folds into one "steps" row, and the tool
// running now is left out of it, for the working line to name.

import type { ChatMessage } from "./chat";

type Tool = Extract<ChatMessage, { role: "tool" }>;
export type Row = { kind: "message"; m: ChatMessage } | { kind: "steps"; id: string; tools: Tool[] };

// The tool that is running now: the last message, when the session is working and it has no output yet.
export function runningTool(messages: ChatMessage[], working: boolean): Tool | undefined {
  const last = messages.at(-1);
  if (working && last?.role === "tool" && last.output === undefined) return last;
}

// The messages as rows: a run of two or more tools (the running one left out) is one "steps" row, under its first
// tool's id. A run of one stays a message row.
export function rows(messages: ChatMessage[], running?: Tool): Row[] {
  const out: Row[] = [];
  let run: Tool[] = [];
  const flush = () => {
    if (run.length === 1) out.push({ kind: "message", m: run[0] });
    else if (run.length > 1) out.push({ kind: "steps", id: run[0].id, tools: run });
    run = [];
  };
  for (const m of messages) {
    if (running && m.id === running.id) continue;
    if (m.role === "tool") run.push(m);
    else {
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

// "Ran `x`" -> "Running `x`" and so on, for the working line. Any other summary as it is, with "…".
export function nowDoing(t: Tool): string {
  for (const [was, is] of NOW) if (t.summary.startsWith(was)) return is + t.summary.slice(was.length);
  return t.summary + "…";
}
