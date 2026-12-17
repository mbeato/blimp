// A Codex (codex-cli 0.170) rollout JSONL transcript as chat messages (same ChatMessage shape as chat.ts
// and agychat.ts, so the chat socket and the apps treat all three harnesses alike).

import { statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { cap, type ChatMessage, type ChatScan, cut, type DiffPreview, newScan, num, rel, scanJsonlTail, str, type ToolMessage } from "./chat";
import { MAX_DIFF_LINES } from "./chatdiff";
import { costOf, readPrices } from "./usage/prices";

export const newCodexScan = (dir: string): ChatScan => ({ ...newScan(dir), parse: codexMessagesFromLine });

const REPLIED_CACHE_MAX = 500;
const codexRepliedCache = new Map<string, number | undefined>();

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

type PatchInfo = {
  files: { action: "Add" | "Update" | "Delete"; path: string }[];
  diff?: DiffPreview;
};

function parseApplyPatch(patchText: string, dir: string): PatchInfo {
  const files: { action: "Add" | "Update" | "Delete"; path: string }[] = [];
  const diffLines: string[] = [];
  let collecting = false;
  for (const line of patchText.split("\n")) {
    const m = /^\*\*\* (Add|Update|Delete) File:\s*(.+)$/.exec(line);
    if (m) {
      files.push({ action: m[1] as "Add" | "Update" | "Delete", path: m[2].trim() });
      collecting = files.length === 1;
      continue;
    }
    if (line.startsWith("*** ")) {
      collecting = false;
      continue;
    }
    if (collecting && (line.startsWith("@@") || line.startsWith("+") || line.startsWith("-") || line.startsWith(" "))) {
      diffLines.push(line);
    }
  }
  let diff: DiffPreview | undefined;
  if (files.length === 1 && diffLines.length > 0) {
    const rawPath = files[0].path;
    const fullPath = isAbsolute(rawPath) ? rawPath : dir ? resolve(dir, rawPath) : rawPath;
    let added = 0;
    let removed = 0;
    for (const l of diffLines) {
      if (l.startsWith("+")) added++;
      else if (l.startsWith("-")) removed++;
    }
    const lines = diffLines.slice(0, MAX_DIFF_LINES).map((l) => (l.length > 300 ? cut(l, 300) : l));
    const more = diffLines.length > MAX_DIFF_LINES ? diffLines.length - MAX_DIFF_LINES : undefined;
    diff = {
      file: rel(fullPath, dir),
      path: fullPath,
      added,
      removed,
      lines,
      ...(more !== undefined && { more }),
    };
  }
  return { files, ...(diff && { diff }) };
}

// Codex 0.170+ can store spawn_agent messages as Fernet ciphertext ("gAAAAA..."); never display ciphertext as a title.
export const isEncryptedCodexText = (s: string): boolean => /^gAAAAA[A-Za-z0-9_-]{30,}={0,2}$/.test(s.trim());

// Turn a Codex task_name / agent_path ("/root/independent_review", "evidence_review") into a short readable label.
export function humanCodexTaskName(raw: string): string {
  const leaf = raw.trim().replace(/^\/+/, "").split("/").filter(Boolean).pop() ?? "";
  const cleaned = leaf.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  return cleaned[0].toUpperCase() + cleaned.slice(1);
}

export function codexSpawnLabel(parsed: any): string {
  const desc = str(parsed?.description).trim();
  if (desc) return cut(desc.split("\n")[0], 80);
  const taskName = str(parsed?.task_name ?? parsed?.agent_path).trim();
  if (taskName) {
    const label = humanCodexTaskName(taskName);
    if (label) return cut(label, 80);
  }
  const rawMsg = str(parsed?.message ?? parsed?.prompt).trim();
  if (rawMsg && !isEncryptedCodexText(rawMsg)) return cut(rawMsg.split("\n")[0], 80);
  const role = str(parsed?.agent_type ?? parsed?.role).trim();
  return role ? cut(role, 80) : "";
}

const NAMES: Record<string, string> = {
  exec: "Bash",
  exec_command: "Bash",
  shell: "Bash",
  shell_command: "Bash",
  apply_patch: "Edit",
  read_file: "Read",
  write_file: "Write",
  web_search: "WebSearch",
  spawn_agent: "Agent",
};

function codexToolMessage(id: string, at: number, name: string, rawInput: unknown, dir: string): ToolMessage {
  const parsed = parseArgs(rawInput);
  const rawStr = typeof rawInput === "string" ? rawInput : JSON.stringify(parsed ?? rawInput ?? {}, null, 2);
  let summary = name || "tool";
  let title = "";
  let input = rawStr;
  let diff: DiffPreview | undefined;
  let agent: ToolMessage["agent"];

  switch (name) {
    case "exec":
    case "exec_command":
    case "shell_command":
    case "shell":
    case "local_shell":
    case "container.exec": {
      const cmd = str(parsed?.cmd) || unwrapCommand(parsed?.command) || (parsed ? "" : rawStr);
      if (cmd) {
        summary = `Ran \`${cut(cmd.split("\n")[0], 80)}\``;
        input = cmd;
      }
      title = cut(str(parsed?.justification ?? parsed?.description).trim(), 80);
      break;
    }
    case "apply_patch": {
      const patchText = str(parsed?.patch ?? parsed?.input) || rawStr;
      input = patchText;
      const info = parseApplyPatch(patchText, dir);
      if (info.files.length === 1) {
        const verb = info.files[0].action === "Add" ? "Wrote" : "Edited";
        summary = `${verb} ${rel(info.files[0].path, dir)}`;
        diff = info.diff;
      } else if (info.files.length > 1) {
        summary = `Edited ${info.files.length} files`;
      }
      break;
    }
    case "read_file":
    case "read": {
      const p = str(parsed?.file_path ?? parsed?.path ?? parsed?.file);
      if (p) summary = `Read ${rel(p, dir)}`;
      break;
    }
    case "write_file":
    case "create_file": {
      const p = str(parsed?.file_path ?? parsed?.path ?? parsed?.file);
      if (p) summary = `Wrote ${rel(p, dir)}`;
      break;
    }
    case "edit_file": {
      const p = str(parsed?.file_path ?? parsed?.path ?? parsed?.file);
      if (p) summary = `Edited ${rel(p, dir)}`;
      break;
    }
    case "grep_files":
    case "find_files": {
      const pat = str(parsed?.pattern ?? parsed?.glob ?? parsed?.query);
      if (pat) summary = `Searched for ${cut(pat, 80)}`;
      break;
    }
    case "list_dir": {
      const p = str(parsed?.dir_path ?? parsed?.path);
      summary = p ? `Listed ${rel(p, dir)}` : "Listed directory";
      break;
    }
    case "web_search": {
      const q = str(parsed?.query ?? parsed?.q);
      summary = q ? `Searched for ${cut(q, 80)}` : "Searched the web";
      break;
    }
    case "view_image": {
      const p = str(parsed?.path ?? parsed?.file_path);
      if (p) summary = `Viewed ${rel(p, dir)}`;
      break;
    }
    case "spawn_agent": {
      const role = str(parsed?.agent_type ?? parsed?.role).trim();
      const label = codexSpawnLabel(parsed);
      summary = label ? `Agent: ${label}` : "Agent";
      agent = { ...(role && { role }) };
      break;
    }
    case "write_stdin":
      summary = "Sent terminal input";
      break;
    case "update_plan":
      summary = "Updated the plan";
      break;
    case "request_user_input": {
      const n = Array.isArray(parsed?.questions) ? parsed.questions.length : 1;
      summary = n > 1 ? `Asked ${n} questions` : "Asked a question";
      break;
    }
  }

  return {
    id,
    at,
    role: "tool",
    name: NAMES[name] ?? (name || "tool"),
    summary,
    ...(title && { title }),
    input: cap(input),
    ...(diff && { diff }),
    ...(agent && { agent }),
  };
}

function extractOutput(raw: unknown, p: any): { text: string; error: boolean } {
  let text = "";
  let exitCode: number | undefined;
  if (typeof raw === "string") {
    text = raw;
    try {
      const obj = JSON.parse(raw);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        if (typeof obj.output === "string") text = obj.output;
        if (typeof obj.metadata?.exit_code === "number") exitCode = obj.metadata.exit_code;
        else if (typeof obj.exit_code === "number") exitCode = obj.exit_code;
      }
    } catch {}
  } else if (Array.isArray(raw)) {
    text = raw
      .map((b: any) =>
        typeof b === "string"
          ? b
          : b?.type === "input_image" || b?.type === "image"
            ? "[image]"
            : str(b?.text ?? b?.output_text ?? b?.input_text),
      )
      .filter(Boolean)
      .join("\n");
  } else if (raw && typeof raw === "object") {
    const obj = raw as any;
    text = typeof obj.output === "string" ? obj.output : JSON.stringify(obj);
    if (typeof obj.metadata?.exit_code === "number") exitCode = obj.metadata.exit_code;
    else if (typeof obj.exit_code === "number") exitCode = obj.exit_code;
  }

  if (exitCode === undefined) {
    const m = /^(?:Process|Command) exited with code (-?\d+)\b/m.exec(text) ?? /^Exit code:\s*(-?\d+)\b/m.exec(text);
    if (m) exitCode = Number(m[1]);
  }

  const explicitErr = p?.is_error === true || p?.status === "error" || p?.status === "failed";
  const textErr = exitCode !== undefined ? exitCode !== 0 : /^(?:apply_patch verification failed:|failed to |Execution error:|Error:|error:)/.test(text);
  return { text, error: explicitErr || textErr };
}

export function userMessageText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const c of content) {
    if (typeof c === "string") {
      if (c) parts.push(c);
    } else if (c && typeof c === "object") {
      const t = (c as any).type;
      if ((t === "text" || t === "input_text" || t === undefined) && typeof (c as any).text === "string") {
        if ((c as any).text) parts.push((c as any).text);
      } else if (typeof (c as any).input_text === "string" && (c as any).input_text) {
        parts.push((c as any).input_text);
      }
    }
  }
  return parts.join("\n").trim();
}

function parseUserShellCommand(text: string): { input: string; output?: string } | undefined {
  const trimmed = text.trim();
  const openWrap = "<user_shell_command>";
  const closeWrap = "</user_shell_command>";
  if (!trimmed.startsWith(openWrap) || !trimmed.endsWith(closeWrap)) return undefined;
  const body = trimmed.slice(openWrap.length, trimmed.length - closeWrap.length);
  const openCmd = "<command>";
  const closeCmd = "</command>";
  const cmdStart = body.indexOf(openCmd);
  if (cmdStart < 0) return undefined;
  const cmdEnd = body.indexOf(closeCmd, cmdStart + openCmd.length);
  if (cmdEnd < 0) return undefined;
  const input = cap(body.slice(cmdStart + openCmd.length, cmdEnd).trim());
  if (!input) return undefined;
  const openRes = "<result>";
  const closeRes = "</result>";
  const resStart = body.indexOf(openRes, cmdEnd + closeCmd.length);
  if (resStart >= 0) {
    const resEnd = body.lastIndexOf(closeRes);
    if (resEnd >= resStart + openRes.length) {
      const rawResult = body.slice(resStart + openRes.length, resEnd);
      return { input, output: cap(rawResult.replace(/^\r?\n/, "").replace(/\r?\n+$/, "")) };
    }
  }
  return { input };
}

export function assistantMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((c: any) => c && typeof c === "object" && (c.type === "output_text" || c.type === "text") && typeof c.text === "string")
    .map((c: any) => c.text)
    .join("\n");
}

function matchCodexReplied(line: string): number | undefined {
  if (!line.includes('"response_item"') || !line.includes('"assistant"')) return undefined;
  let r: any;
  try {
    r = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (r?.type !== "response_item" || r.payload?.type !== "message" || r.payload?.role !== "assistant") return undefined;
  if (assistantMessageText(r.payload.content).trim().length === 0) return undefined;
  const at = typeof r.timestamp === "string" ? Date.parse(r.timestamp) : NaN;
  return Number.isFinite(at) && at > 0 ? at : undefined;
}

/** Timestamp (ms) of the latest non-empty assistant message in a Codex rollout JSONL file. */
export function codexLastReplied(file: string): number | undefined {
  if (!file) return undefined;
  let st;
  try {
    st = statSync(file);
  } catch {
    return undefined;
  }
  if (!st.isFile() || st.size === 0) return undefined;
  const key = `${file}\0${st.mtimeMs}\0${st.size}`;
  if (codexRepliedCache.has(key)) {
    const cached = codexRepliedCache.get(key);
    codexRepliedCache.delete(key);
    codexRepliedCache.set(key, cached);
    return cached;
  }
  let found: number | undefined;
  try {
    found = scanJsonlTail(file, st.size, matchCodexReplied);
  } catch {
    return undefined;
  }
  if (codexRepliedCache.size >= REPLIED_CACHE_MAX) codexRepliedCache.delete(codexRepliedCache.keys().next().value!);
  codexRepliedCache.set(key, found);
  return found;
}

export function codexErrorWords(err: unknown): string | undefined {
  const code = err && typeof err === "object" ? str((err as any).codex_error_info).trim() : "";
  const raw = typeof err === "string" ? err : err && typeof err === "object" ? str((err as any).message) : "";
  if (code === "cyber_policy" || /flagged for possible cybersecurity risk/i.test(raw)) {
    return "Codex blocked this reply (cybersecurity policy)";
  }
  const first = (raw.split("\n").find((l) => l.trim()) ?? "")
    .replace(/https?:\/\/[^\s"']+/g, "")
    .replace(/\[[0-9a-fA-F:.]+\](?::\d+)?/g, "")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (first) return "Codex error: " + Array.from(first).slice(0, 200).join("");
  if (code) return `Codex error: ${code}`;
  return undefined;
}

function codexErrorNotice(id: string, at: number, err: unknown, s: ChatScan): ChatMessage[] {
  const text = codexErrorWords(err);
  if (!text || s.notice === text) return [];
  s.notice = text;
  return [{ id, at, role: "notice", kind: "error", text }];
}

export function codexMessagesFromLine(line: string, s: ChatScan): ChatMessage[] {
  let r: any;
  try {
    r = JSON.parse(line);
  } catch {
    return [];
  }
  if (!r || typeof r !== "object") return [];
  const at = typeof r.timestamp === "string" ? Date.parse(r.timestamp) || 0 : 0;
  const p = r.payload;

  if (r.type === "compacted") {
    s.lastAssistant = undefined;
    return [{ id: `compact-${at}`, at, role: "compacted" }];
  }
  if (!p || typeof p !== "object") return [];

  if (r.type === "turn_context") {
    if (typeof p.model === "string" && p.model.trim()) s.codexModel = p.model.trim();
    const eff = typeof p.effort === "string" ? p.effort : typeof p.reasoning_effort === "string" ? p.reasoning_effort : "";
    if (eff.trim()) s.effort = eff.trim().toLowerCase();
    return [];
  }

  if (r.type === "event_msg") {
    switch (p.type) {
      case "thread_settings_applied": {
        if (typeof p.model === "string" && p.model.trim()) s.codexModel = p.model.trim();
        const eff = typeof p.reasoning_effort === "string" ? p.reasoning_effort : typeof p.effort === "string" ? p.effort : "";
        if (eff.trim()) s.effort = eff.trim().toLowerCase();
        return [];
      }
      case "item_completed": {
        const item = p.item;
        if (item?.type === "SubAgentActivity" && item.kind === "started") {
          const callId = str(item.id);
          const agentId = str(item.agent_thread_id).trim();
          const t = callId ? s.tools.get(callId) : undefined;
          if (t && agentId) {
            t.agent = { ...t.agent, id: agentId, async: true };
            if (t.summary === "Agent" && typeof item.agent_path === "string" && item.agent_path.trim()) {
              const label = humanCodexTaskName(item.agent_path);
              if (label) t.summary = `Agent: ${cut(label, 80)}`;
            }
          }
          return [];
        }
        if (item?.type !== "UserMessage") return [];
        const text = userMessageText(item.content);
        if (!text) return [];
        s.lastAssistant = undefined;
        s.notice = undefined;
        const shell = parseUserShellCommand(text);
        if (shell) {
          const id = (typeof item.id === "string" && item.id.trim()) || `sh-${at}`;
          return [{ id, at, role: "shell", ...shell }];
        }
        const id = (typeof item.id === "string" && item.id.trim()) || `u-${at}`;
        return [{ id, at, role: "user", text }];
      }
      case "token_count": {
        const t = p.info?.total_token_usage;
        if (t && typeof t === "object") {
          const total = { input: num(t.input_tokens), cached: num(t.cached_input_tokens), output: num(t.output_tokens) };
          const prev = s.codexTotals ?? { input: 0, cached: 0, output: 0 };
          const grown = { input: total.input - prev.input, cached: total.cached - prev.cached, output: total.output - prev.output };
          const down = grown.input < 0 || grown.cached < 0 || grown.output < 0;
          const model = (typeof p.info?.model === "string" && p.info.model.trim()) || s.codexModel;
          if (!down && (grown.input || grown.cached || grown.output) && model) {
            const c = costOf(
              {
                replies: 1,
                input: Math.max(0, grown.input - grown.cached),
                output: grown.output,
                cacheRead: grown.cached,
                write5m: 0,
                write1h: 0,
              },
              model,
              "",
              (s.prices ??= readPrices().extra),
            );
            if (c !== undefined) s.cost = (s.cost ?? 0) + c;
          }
          s.codexTotals = total;
        }
        return [];
      }
      case "task_complete": {
        if (p.error) {
          s.lastAssistant = undefined;
          const id = `err-${str(p.turn_id) || at}`;
          return codexErrorNotice(id, at, p.error, s);
        }
        if (typeof p.duration_ms === "number" && p.duration_ms >= 0 && s.lastAssistant) {
          const updated = { ...s.lastAssistant, durationMs: p.duration_ms };
          s.lastAssistant = undefined;
          return [updated];
        }
        return [];
      }
      case "error": {
        s.lastAssistant = undefined;
        return codexErrorNotice(`err-${at}`, at, p.error ?? p, s);
      }
      case "context_compacted":
      case "compacted": {
        s.lastAssistant = undefined;
        return [{ id: `compact-${at}`, at, role: "compacted" }];
      }
      default:
        return [];
    }
  }

  if (r.type === "response_item") {
    switch (p.type) {
      case "message": {
        if (p.role === "user") {
          const shell = parseUserShellCommand(userMessageText(p.content));
          if (!shell) return [];
          s.lastAssistant = undefined;
          const id = (typeof p.id === "string" && p.id.trim()) || `sh-${at}`;
          return [{ id, at, role: "shell", ...shell }];
        }
        if (p.role !== "assistant") return [];
        const text = assistantMessageText(p.content);
        if (!text.trim()) return [];
        s.notice = undefined;
        const model = (typeof p.model === "string" && p.model.trim()) || s.codexModel;
        const id = (typeof p.id === "string" && p.id.trim()) || `a-${at}`;
        const m: Extract<ChatMessage, { role: "assistant" }> = {
          id,
          at,
          role: "assistant",
          text,
          ...(model && { model }),
        };
        s.lastAssistant = m;
        return [{ ...m }];
      }
      case "custom_tool_call":
      case "function_call": {
        const callId = str(p.call_id) || str(p.id);
        const id = callId || `t-${at}`;
        const rawInput = p.type === "custom_tool_call" ? (p.input ?? p.arguments) : (p.arguments ?? p.input);
        const t = codexToolMessage(id, at, str(p.name), rawInput, s.dir);
        if (callId) s.tools.set(callId, t);
        return [{ ...t }];
      }
      case "custom_tool_call_output":
      case "function_call_output": {
        const callId = str(p.call_id);
        const t = callId ? s.tools.get(callId) : undefined;
        if (!t) return [];
        s.tools.delete(callId);
        const { text, error } = extractOutput(p.output, p);
        t.output = cap(text);
        if (at > 0) t.doneAt = at;
        if (error) t.error = true;
        if (t.agent || t.name === "spawn_agent" || t.name === "Agent") {
          const aid = /"(?:agent_id|id)"\s*:\s*"([^"]+)"/.exec(t.output)?.[1];
          const isAsyncLaunch = !error && (!!t.agent?.id || !!aid || /"task_name"\s*:/.test(t.output));
          if (aid || isAsyncLaunch) {
            t.agent = { ...t.agent, ...(aid && { id: aid }), ...(isAsyncLaunch && { async: true }) };
          }
        }
        return [{ ...t }];
      }
      default:
        return [];
    }
  }

  return [];
}
