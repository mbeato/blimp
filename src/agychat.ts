// An Antigravity (agy) conversation as chat messages (docs/DESIGN.md, Chat), the same messages chat.ts makes of a
// Claude transcript, so the chat socket and the apps treat both alike. agy logs a step per line, appended as each is
// done (probed: docs/DESIGN.md, Antigravity), to <antigravity dir>/brain/<id>/.system_generated/logs/:
//   USER_INPUT         what you typed, wrapped in <USER_REQUEST> with agy's own notes after it
//   PLANNER_RESPONSE   a reply: its text (Markdown), its thinking (not shown), its tool calls
//   GENERIC            a tool's result: a reply with K calls at step N is followed by their results at N+1 … N+K
//   CHECKPOINT         a compaction
//   SYSTEM_MESSAGE, ERROR_MESSAGE   agy's notes to the model, not shown
// Tool calls take the names the apps already know where there is one (run_command reads as Claude's Bash, read_file
// as Read…); agy's other tools keep their own names, with plain words of their own.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { antigravityDir, parseAntigravityTime } from "./antigravity";
import { cap, type ChatMessage, type ChatScan, cut, newScan, rel, str, type ToolMessage } from "./chat";

// A scan of an agy log: chat.ts's readAppended and readLast read it with this file's parser. Its tools are keyed by
// the step their result will be logged at.
export const newAgyScan = (dir: string): ChatScan => ({ ...newScan(dir), parse: agyMessagesFromLine });

const SAFE_ID = /^[A-Za-z0-9_.-]+$/;

// The conversation's log: the full one, else the one with long fields cut (both are written as agy works).
export function agyTranscriptPath(conversationId: string, dir = antigravityDir()): string | undefined {
  if (!conversationId || conversationId === "." || conversationId === ".." || !SAFE_ID.test(conversationId)) return;
  const logs = join(dir, "brain", conversationId, ".system_generated", "logs");
  return [join(logs, "transcript_full.jsonl"), join(logs, "transcript.jsonl")].find((f) => existsSync(f));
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

// What a call did, in the words chat.ts's toolSummary uses for the same kind of tool.
export function agyToolSummary(name: string, args: any, dir: string): string {
  switch (name) {
    case "run_command":
      return `Ran \`${cut(str(args?.CommandLine).split("\n")[0], 80)}\``;
    case "read_file":
      return `Read ${rel(str(args?.Path), dir)}`;
    case "edit_file":
      return `Edited ${rel(str(args?.Path), dir)}`;
    case "write_file":
      return `Wrote ${rel(str(args?.Path), dir)}`;
    case "search_web":
      return `Searched for ${cut(str(args?.query), 80)}`;
    case "invoke_subagent":
      return `Agent: ${cut(str(args?.Role), 80)}`;
    case "manage_task":
      return TASK[str(args?.Action)] ?? `Task: ${str(args?.Action)}`;
    case "manage_subagents":
      return str(args?.Action) === "list" ? "Listed agents" : `Agents: ${str(args?.Action)}`;
    case "update_steps":
      return "Updated the steps";
    case "send_message":
      return "Sent a message";
    case "ask_question": {
      const n = Array.isArray(args?.questions) ? args.questions.length : 1;
      return n > 1 ? `Asked ${n} questions` : "Asked a question";
    }
    case "call_mcp_tool":
      return `Called ${cut(str(args?.ServerName), 40)}: ${cut(str(args?.ToolName), 40)}`;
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

// A result's text without the "Created At:" and "Completed At:" lines agy starts it with.
const resultText = (c: string) => c.replace(/^(?:(?:Created|Completed) At: [^\n]*(?:\n|$))+/, "");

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
  switch (r.type) {
    case "USER_INPUT": {
      const text = typedText(str(r.content));
      return text ? [{ id, at, role: "user", text }] : [];
    }
    case "CHECKPOINT":
      return [{ id, at, role: "compacted" }];
    case "PLANNER_RESPONSE": {
      const out: ChatMessage[] = [];
      if (str(r.content).trim()) out.push({ id, at, role: "assistant", text: r.content });
      if (!Array.isArray(r.tool_calls)) return out;
      r.tool_calls.forEach((c: any, i: number) => {
        const name = str(c?.name);
        const title = name === "run_command" ? cut(str(c?.args?.toolSummary).trim(), 80) : "";
        const t: ToolMessage = {
          id: `${id}c${i}`,
          at,
          role: "tool",
          name: NAMES[name] ?? name,
          summary: agyToolSummary(name, c?.args, s.dir),
          ...(title && { title }),
          input: cap(name === "run_command" ? str(c?.args?.CommandLine) : JSON.stringify(c?.args ?? {}, null, 2)),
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
      t.output = cap([str(r.error), resultText(str(r.content))].filter((x) => x.trim()).join("\n"));
      if (r.status === "ERROR" || r.status === "CANCELED" || str(r.error)) t.error = true;
      return [{ ...t }];
    }
    default:
      return [];
  }
}
