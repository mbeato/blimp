// Headless scheduled job runner, safety profiles, output parsers, and single-flight scheduler loop:
// executes shell commands and headless AI prompt jobs (claude, claude-glm, codex, antigravity, and
// compatible custom kinds), enforces quiet-when-green BotPosts with secret redaction, and reconciles
// interrupted runs / missed schedules cleanly on startup.

import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { ANSI, redact } from "./activity";
import { SECRET_FILES, SEND_TOOLS } from "./assistant";
import { selfCommand } from "./browser/mcp";
import { bindThreadChannel, channelsFile, hasChannel, isValidThreadKey, readChannels } from "./channels";
import { HttpError } from "./files";
import {
  customKindModel,
  effectiveKind,
  harnessOf,
  isAntigravityKind,
  isClaudeKind,
  kindsFile,
  readKindsFile,
  zaiKey,
  type Harness,
} from "./kinds";
import {
  appendBotPost,
  botPostsFile,
  computeNextRun,
  getSchedule,
  readBotPosts,
  readSchedules,
  saveBotPosts,
  saveSchedules,
  schedulesFile,
  updateBotPost,
  updateSchedule,
  type BotPost,
  type JobStatus,
  type ScheduledJob,
} from "./schedules";
import {
  blimpDir,
  claudeDir,
  isSafeName,
  listSessionsLite,
  loginShell,
  realDir,
  transcriptPath,
  transcriptTitles,
  type Session,
  zmxListAsync,
} from "./sessions";
import { markSeen, seenFile } from "./seen";
import { workerSettingsPath, writeWorkerSettings } from "./worker";

export const DEFAULT_SHELL_TIMEOUT_MS = 10 * 60_000;
export const DEFAULT_PROMPT_TIMEOUT_MS = 15 * 60_000;
const SHELL_CAPTURE_MAX_BYTES = 64 * 1024;
const PROMPT_STDOUT_MAX_BYTES = 8 * 1024 * 1024;
const PROMPT_STDERR_MAX_BYTES = 64 * 1024;

export const JOB_STATUS_SUFFIX =
  '\n\n[Blimp scheduled job: end your reply with a final line "STATUS: OK" if everything looks healthy, or "STATUS: ATTENTION" if the user should review this.]';

const JOB_OUTPUT_MARKER = "blimp-job-out:";
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

// --- Safety settings ---

export const scheduleReadOnlySettingsPath = (dir = blimpDir()): string => join(dir, "schedule-readonly-settings.json");

export function scheduleReadOnlySettings(_cmd = selfCommand().join(" "), home = homedir()) {
  const homes = [...new Set([home, realDir(home)])];
  const expandHomeRules = (rules: string[]) =>
    rules.flatMap((r) => {
      const m = r.match(/^Read\(~\/(.*)\)$/);
      if (!m) return [r];
      const rel = m[1];
      return ["Read", "Grep", "Glob"].flatMap((tool) => [
        `${tool}(~/${rel})`,
        ...homes.map((h) => (h === "/" ? `${tool}(//${rel})` : `${tool}(/${h}/${rel})`)),
      ]);
    });

  return {
    permissions: {
      deny: [
        ...new Set([
          "Edit",
          "Write",
          "NotebookEdit",
          "Bash",
          "WebFetch",
          "WebSearch",
          ...SEND_TOOLS,
          ...expandHomeRules([...SECRET_FILES, "Read(~/.blimp/**)", "Read(~/.config/gh/**)", "Read(~/.gnupg/**)"]),
        ]),
      ],
    },
  };
}

export function writeScheduleReadOnlySettings(
  file = scheduleReadOnlySettingsPath(),
  cmd = selfCommand().join(" "),
  home = homedir(),
): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(tmp, JSON.stringify(scheduleReadOnlySettings(cmd, home), null, 2) + "\n", { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

// --- Status sentinel, summary, and shell output formatting ---

export function parseJobStatus(raw: string): { status: "ok" | "attention"; text: string } {
  const normalized = raw.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  let lastIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].trim()) {
      lastIdx = i;
      break;
    }
  }
  if (lastIdx === -1) return { status: "ok", text: "" };

  const strippedLine = lines[lastIdx]
    .trim()
    .replace(/^[\s*_`"']+|[\s*_`."']+$/g, "")
    .trim();
  const m = /^STATUS\s*:\s*(OK|ATTENTION)$/i.exec(strippedLine);
  if (!m) return { status: "ok", text: normalized.trim() };

  const status = m[1].toLowerCase() === "attention" ? "attention" : "ok";
  const text = lines.slice(0, lastIdx).join("\n").trim();
  return { status, text };
}

function clipSafe(s: string, maxLen: number): string {
  if (maxLen <= 0) return "";
  if (s.length <= maxLen) return s;
  if (maxLen === 1) return "…";
  let end = maxLen - 1;
  if (end > 0 && /[\ud800-\udbff]/.test(s[end - 1])) end -= 1;
  return s.slice(0, end) + "…";
}

function cleanSummaryBody(s: string): string {
  return redact(
    s
      .replace(ANSI, "")
      .replace(/\r\n?/g, "\n")
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, ""),
  )
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function summarizeText(text: string, fallback: string, maxLen = 280): string {
  const cleaned = cleanSummaryBody(text);
  const picked = cleaned || cleanSummaryBody(fallback) || fallback.trim();
  return clipSafe(picked, maxLen);
}

const cleanTerminalLine = (line: string) =>
  (line.replace(ANSI, "").split("\r").filter((p) => p.trim()).at(-1) ?? "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, "")
    .trimEnd();

export function capShellOutput(raw: string): string {
  if (!raw) return "";
  const normalized = raw.split("\n").map(cleanTerminalLine).join("\n");
  let lines = redact(normalized).split("\n");
  while (lines.length && !lines[0]) lines.shift();
  while (lines.length && !lines.at(-1)) lines.pop();
  if (!lines.length) return "";
  lines = lines.slice(-40);
  while (lines.length > 1 && lines.join("\n").length > 4000) lines.shift();
  const joined = lines.join("\n");
  if (joined.length <= 4000) return joined;
  let start = joined.length - 4000;
  if (/[\udc00-\udfff]/.test(joined[start])) start += 1;
  return joined.slice(start);
}

// --- Child env & bounded process execution ---

export function cleanChildEnv(base: Record<string, string | undefined> = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (typeof v !== "string") continue;
    if (k.startsWith("CLAUDE") || k === "ZMX_SESSION") continue;
    out[k] = v;
  }
  return out;
}

class TailBuffer {
  private chunks: Uint8Array[] = [];
  private total = 0;

  constructor(private readonly maxBytes: number) {}

  push(chunk: Uint8Array): void {
    if (!chunk.byteLength) return;
    if (chunk.byteLength >= this.maxBytes) {
      this.chunks = [chunk.subarray(chunk.byteLength - this.maxBytes)];
      this.total = this.maxBytes;
      return;
    }
    this.chunks.push(chunk);
    this.total += chunk.byteLength;
    while (this.total > this.maxBytes && this.chunks.length > 1) {
      const oldest = this.chunks[0];
      if (this.total - oldest.byteLength >= this.maxBytes) {
        this.chunks.shift();
        this.total -= oldest.byteLength;
      } else {
        const drop = this.total - this.maxBytes;
        this.chunks[0] = oldest.subarray(drop);
        this.total -= drop;
      }
    }
  }

  toString(): string {
    if (!this.total) return "";
    return Buffer.concat(this.chunks, this.total).toString("utf8");
  }
}

async function pumpReader(reader: ReadableStreamDefaultReader<Uint8Array>, onChunk: (chunk: Uint8Array) => void): Promise<void> {
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) onChunk(value);
    }
  } catch {
  }
}

// --- Shell job runner ---

export type ShellRunResult = {
  exitCode: number | null;
  timedOut: boolean;
  output: string;
  error?: string;
};

export async function runShellJob(
  workspace: string,
  command: string,
  opts?: { timeoutMs?: number; shell?: string },
): Promise<ShellRunResult> {
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_SHELL_TIMEOUT_MS;
  const shell = opts?.shell ?? loginShell();
  const cwd = realDir(workspace);
  const env = cleanChildEnv();
  const tail = new TailBuffer(SHELL_CAPTURE_MAX_BYTES);

  let proc: ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">>;
  try {
    proc = Bun.spawn([shell, "-l", "-c", command], {
      cwd,
      env,
      detached: true,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (e) {
    return {
      exitCode: null,
      timedOut: false,
      output: "",
      error: redact((e as Error).message || "Failed to spawn shell"),
    };
  }

  const outReader = proc.stdout.getReader();
  const errReader = proc.stderr.getReader();
  const outDone = pumpReader(outReader, (c) => tail.push(c));
  const errDone = pumpReader(errReader, (c) => tail.push(c));

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    if (proc.pid > 0) {
      try {
        process.kill(-proc.pid, "SIGKILL");
      } catch {}
    }
    try {
      proc.kill("SIGKILL");
    } catch {}
  }, timeoutMs);

  await proc.exited;
  clearTimeout(timer);

  if (timedOut) {
    // Allow brief drain of any buffered bytes before cancelling orphan pipe handles
    await Promise.race([Promise.all([outDone, errDone]), Bun.sleep(20)]);
    outReader.cancel().catch(() => {});
    errReader.cancel().catch(() => {});
  }
  await Promise.all([outDone, errDone]);

  const exitCode = proc.exitCode;
  const output = capShellOutput(tail.toString());
  if (timedOut) {
    return {
      exitCode: null,
      timedOut: true,
      output,
      error: `Timed out after ${Math.round(timeoutMs / 1000)}s`,
    };
  }
  return { exitCode, timedOut: false, output };
}

// --- AI prompt command builder & parsers ---

export type PromptCommandSpec = {
  argv: string[];
  env: Record<string, string>;
  stdinText: string;
  harness: Harness;
  marker?: string;
};

const shellQuote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

export function buildPromptCommand(
  job: ScheduledJob,
  opts?: { home?: string; blimpDir?: string; shell?: string; kindsFile?: string; cmd?: string },
): PromptCommandSpec {
  if (job.action.kind !== "prompt") {
    throw new HttpError(400, "job action must be a prompt");
  }

  const home = opts?.home ?? homedir();
  const bDir = opts?.blimpDir ?? blimpDir();
  const shell = opts?.shell ?? loginShell();
  const kFile = opts?.kindsFile ?? kindsFile();
  const customFile = readKindsFile(kFile);
  const customKinds = customFile.kinds;

  const { prompt, harnessKind, model, effort, mode, permission } = job.action;
  const eff = effectiveKind(harnessKind, customKinds);
  const customEntry = customKinds.find((k) => k.id === harnessKind);
  const harness = harnessOf(harnessKind, customKinds);
  const reuse = mode === "reuse";
  const readonly = permission === "readonly";
  const resumeId =
    reuse && job.threadSessionId && !job.threadSessionId.startsWith("-") ? job.threadSessionId : undefined;

  const roPath = scheduleReadOnlySettingsPath(bDir);
  const workerPath = opts?.blimpDir ? join(bDir, "worker-settings.json") : workerSettingsPath();

  const env: Record<string, string> = {
    ...cleanChildEnv(),
    ...(customEntry ? customEntry.env : {}),
  };
  delete env.ZMX_SESSION;

  const stdinText = `${prompt}${JOB_STATUS_SUFFIX}`;

  if (isClaudeKind(harnessKind, customKinds)) {
    const baseCmd = customEntry ? customEntry.command : ["claude"];
    const hasModel = customEntry ? customKindModel(baseCmd) === model : false;
    const hasEffort = customEntry
      ? baseCmd.some((a) => a === "--effort" || a.startsWith("--effort="))
      : false;

    const cliArgs = [
      ...baseCmd,
      "-p",
      "--output-format",
      "json",
      ...(model && !hasModel ? ["--model", model] : []),
      ...(effort && !hasEffort ? ["--effort", effort] : []),
      ...(resumeId ? ["--resume", resumeId] : []),
      ...(readonly ? ["--permission-mode", "plan", "--settings", roPath] : ["--permission-mode", "auto", "--settings", workerPath]),
    ];

    let script = `echo ${JOB_OUTPUT_MARKER}; exec "$@"`;
    if (eff === "claude-glm" || eff === "claude-glm-morph") {
      const key = zaiKey(home);
      if (!key) {
        throw new HttpError(400, "Claude Code on GLM can't start here: Add a Z.ai key in Settings");
      }
      const glmModel = model || customFile.glm.model || "GLM-5.3";
      const set = {
        ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic",
        ANTHROPIC_MODEL: glmModel,
        ANTHROPIC_DEFAULT_OPUS_MODEL: glmModel,
        ANTHROPIC_DEFAULT_SONNET_MODEL: glmModel,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: customFile.glm.fast || "GLM-5.3-Flash",
        CLAUDE_CODE_SUBAGENT_MODEL: glmModel,
        API_TIMEOUT_MS: "3000000",
        CLAUDE_CODE_MAX_CONTEXT_TOKENS: "1048576",
      };
      const exports = Object.entries(set)
        .map(([n, v]) => `${n}=${shellQuote(v)}`)
        .join(" ");
      script = `echo ${JOB_OUTPUT_MARKER}; export ${exports}; export ANTHROPIC_AUTH_TOKEN="$BLIMP_ZAI_TOKEN"; unset BLIMP_ZAI_TOKEN ANTHROPIC_API_KEY; exec "$@"`;
      env.BLIMP_ZAI_TOKEN = key;
    }

    return {
      argv: [shell, "-l", "-i", "-c", script, "blimp", ...cliArgs],
      env,
      stdinText,
      harness,
      marker: JOB_OUTPUT_MARKER,
    };
  }

  if (eff === "codex") {
    const cliArgs = [
      "codex",
      "exec",
      ...(resumeId ? ["resume"] : []),
      "--json",
      "--skip-git-repo-check",
      ...(model ? ["-m", model] : []),
      ...(effort ? ["-c", `model_reasoning_effort=${JSON.stringify(effort)}`] : []),
      "-c",
      `sandbox_mode=${JSON.stringify(readonly ? "read-only" : "workspace-write")}`,
      "-c",
      'approval_policy="never"',
      ...(resumeId ? [resumeId] : []),
      "-",
    ];
    return {
      argv: [shell, "-l", "-i", "-c", `echo ${JOB_OUTPUT_MARKER}; exec "$@"`, "blimp", ...cliArgs],
      env,
      stdinText,
      harness: "codex",
      marker: JOB_OUTPUT_MARKER,
    };
  }

  if (isAntigravityKind(harnessKind, customKinds)) {
    const baseCmd = customEntry ? customEntry.command : ["agy"];
    const hasModel = customEntry ? customKindModel(baseCmd) === model : false;
    const hasEffort = customEntry
      ? baseCmd.some((a) => a === "--effort" || a.startsWith("--effort="))
      : false;

    const cliArgs = [
      ...baseCmd,
      "--output-format",
      "json",
      `--print=${stdinText}`,
      ...(model && !hasModel ? ["--model", model] : []),
      ...(effort && !hasEffort ? ["--effort", effort] : []),
      ...(resumeId ? ["--resume", resumeId] : []),
      "--mode",
      readonly ? "plan" : "auto",
      "--settings",
      readonly ? roPath : workerPath,
    ];
    return {
      argv: [shell, "-l", "-i", "-c", `echo ${JOB_OUTPUT_MARKER}; exec "$@"`, "blimp", ...cliArgs],
      env,
      stdinText: "",
      harness: "antigravity",
      marker: JOB_OUTPUT_MARKER,
    };
  }

  throw new HttpError(400, `unsupported prompt harnessKind: ${harnessKind}`);
}

const nonEmptyStr = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;

function extractErrorText(obj: any): string {
  if (!obj || typeof obj !== "object") return "";
  if (typeof obj.error === "string" && obj.error.trim()) return obj.error.trim();
  if (obj.error && typeof obj.error === "object" && typeof obj.error.message === "string" && obj.error.message.trim()) {
    return obj.error.message.trim();
  }
  if (Array.isArray(obj.errors)) {
    const joined = obj.errors.filter((x: unknown): x is string => typeof x === "string" && !!x.trim()).join("\n");
    if (joined) return joined;
  }
  if (typeof obj.message === "string" && obj.message.trim()) return obj.message.trim();
  return "";
}

export function parseClaudeJsonOutput(raw: string): { sessionId?: string; text: string; isError: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) return { text: "", isError: true };

  const fromObject = (obj: any): { sessionId?: string; text: string; isError: boolean } => {
    const sessionId = nonEmptyStr(obj.session_id) ?? nonEmptyStr(obj.sessionId);
    const isError =
      obj.is_error === true ||
      obj.isError === true ||
      (typeof obj.subtype === "string" && obj.subtype.startsWith("error"));
    const text =
      (typeof obj.result === "string" && obj.result) ||
      (typeof obj.text === "string" && obj.text) ||
      extractErrorText(obj) ||
      "";
    return { ...(sessionId ? { sessionId } : {}), text, isError };
  };

  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      let sessionId: string | undefined;
      let resultObj: any;
      for (const item of parsed) {
        if (!item || typeof item !== "object") continue;
        sessionId = nonEmptyStr(item.session_id) ?? nonEmptyStr(item.sessionId) ?? sessionId;
        if (item.type === "result" || typeof item.result === "string" || item.is_error === true) {
          resultObj = item;
        }
      }
      if (resultObj) {
        const res = fromObject(resultObj);
        return { ...(res.sessionId || sessionId ? { sessionId: res.sessionId ?? sessionId } : {}), text: res.text, isError: res.isError };
      }
      return { ...(sessionId ? { sessionId } : {}), text: "", isError: true };
    }
    if (parsed && typeof parsed === "object") {
      return fromObject(parsed);
    }
  } catch {
  }

  // Fallback for NDJSON lines (take last result/object line)
  const lines = trimmed.split("\n").map((l) => l.trim()).filter(Boolean);
  let sessionId: string | undefined;
  let resultObj: any;
  for (const line of lines) {
    try {
      const item = JSON.parse(line);
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      sessionId = nonEmptyStr(item.session_id) ?? nonEmptyStr(item.sessionId) ?? sessionId;
      if (item.type === "result" || typeof item.result === "string" || item.is_error === true) {
        resultObj = item;
      }
    } catch {}
  }
  if (resultObj) {
    const res = fromObject(resultObj);
    return { ...(res.sessionId || sessionId ? { sessionId: res.sessionId ?? sessionId } : {}), text: res.text, isError: res.isError };
  }

  return { text: trimmed, isError: true };
}

function extractCodexItemText(item: any): string {
  if (!item || typeof item !== "object") return "";
  if (typeof item.text === "string" && item.text.trim()) return item.text;
  if (typeof item.message === "string" && item.message.trim()) return item.message;
  if (typeof item.content === "string" && item.content.trim()) return item.content;
  if (Array.isArray(item.content)) {
    const parts = item.content
      .map((b: any) => (typeof b?.text === "string" ? b.text : typeof b?.content === "string" ? b.content : ""))
      .filter(Boolean);
    if (parts.length) return parts.join("\n");
  }
  return "";
}

export function parseCodexJsonlOutput(raw: string): { sessionId?: string; text: string; isError: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) return { text: "", isError: true };

  let sessionId: string | undefined;
  let lastMessage = "";
  let errorText = "";
  let isError = false;
  let parsedLines = 0;

  for (const line of trimmed.split("\n")) {
    const l = line.trim();
    if (!l) continue;
    let ev: any;
    try {
      ev = JSON.parse(l);
    } catch {
      continue;
    }
    if (!ev || typeof ev !== "object") continue;
    parsedLines++;

    if (ev.type === "thread.started") {
      sessionId = nonEmptyStr(ev.thread_id) ?? nonEmptyStr(ev.session_id) ?? sessionId;
    } else if (ev.type === "item.completed" && ev.item && typeof ev.item === "object") {
      const item = ev.item;
      if (item.type === "agent_message" || (item.type === "message" && item.role !== "user")) {
        const t = extractCodexItemText(item);
        if (t) lastMessage = t;
      } else if (item.type === "error") {
        isError = true;
        const e = extractErrorText(item);
        if (e) errorText = e;
      }
    } else if (ev.type === "turn.failed" || ev.type === "error") {
      isError = true;
      const e = extractErrorText(ev);
      if (e) errorText = e;
    }
  }

  if (parsedLines === 0) return { text: trimmed, isError: true };
  const text = isError ? errorText || lastMessage : lastMessage;
  return {
    ...(sessionId ? { sessionId } : {}),
    text,
    isError,
  };
}

export function parseAgyJsonOutput(raw: string): { sessionId?: string; text: string; isError: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) return { text: "", isError: false };

  const fromObject = (obj: any): { sessionId?: string; text: string; isError: boolean } => {
    const sessionId =
      nonEmptyStr(obj.session_id) ??
      nonEmptyStr(obj.conversation_id) ??
      nonEmptyStr(obj.sessionId) ??
      nonEmptyStr(obj.conversationId);
    const hasText =
      (typeof obj.result === "string" && obj.result) ||
      (typeof obj.text === "string" && obj.text) ||
      (typeof obj.response === "string" && obj.response);
    const errText = extractErrorText(obj);
    const isError =
      obj.is_error === true ||
      obj.isError === true ||
      (typeof obj.status === "string" && obj.status.toUpperCase() === "ERROR") ||
      (typeof obj.finished_reason === "string" && obj.finished_reason.toLowerCase() === "error") ||
      (!hasText && !!errText);
    const text = hasText || errText || "";
    return { ...(sessionId ? { sessionId } : {}), text, isError };
  };

  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      let sessionId: string | undefined;
      let lastObj: any;
      for (const item of parsed) {
        if (!item || typeof item !== "object") continue;
        sessionId =
          nonEmptyStr(item.session_id) ??
          nonEmptyStr(item.conversation_id) ??
          nonEmptyStr(item.sessionId) ??
          nonEmptyStr(item.conversationId) ??
          sessionId;
        lastObj = item;
      }
      if (lastObj) {
        const res = fromObject(lastObj);
        return { ...(res.sessionId || sessionId ? { sessionId: res.sessionId ?? sessionId } : {}), text: res.text, isError: res.isError };
      }
    } else if (parsed && typeof parsed === "object") {
      return fromObject(parsed);
    }
  } catch {
  }

  // Fallback for prefixed log/error lines followed by a trailing JSON line
  const lines = trimmed.split("\n").map((l) => l.trim()).filter(Boolean);
  let sessionId: string | undefined;
  let lastObj: any;
  const nonJsonLines: string[] = [];
  for (const line of lines) {
    try {
      const item = JSON.parse(line);
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        nonJsonLines.push(line);
        continue;
      }
      sessionId =
        nonEmptyStr(item.session_id) ??
        nonEmptyStr(item.conversation_id) ??
        nonEmptyStr(item.sessionId) ??
        nonEmptyStr(item.conversationId) ??
        sessionId;
      if (
        "result" in item ||
        "text" in item ||
        "response" in item ||
        "error" in item ||
        "is_error" in item ||
        "isError" in item ||
        "status" in item ||
        "finished_reason" in item
      ) {
        lastObj = item;
      }
    } catch {
      nonJsonLines.push(line);
    }
  }
  if (lastObj) {
    const res = fromObject(lastObj);
    const text = res.text || (res.isError ? nonJsonLines.join("\n") : "");
    return {
      ...(res.sessionId || sessionId ? { sessionId: res.sessionId ?? sessionId } : {}),
      text,
      isError: res.isError,
    };
  }

  // Plain-text fallback when output is not JSON
  return { text: trimmed, isError: false };
}

function stripMarker(raw: string, marker?: string): { found: boolean; text: string } {
  if (!marker) return { found: true, text: raw };
  const line = `${marker}\n`;
  if (raw.startsWith(line)) return { found: true, text: raw.slice(line.length) };
  const nlIdx = raw.indexOf(`\n${line}`);
  if (nlIdx >= 0) return { found: true, text: raw.slice(nlIdx + 1 + line.length) };
  const idx = raw.indexOf(marker);
  if (idx >= 0) return { found: true, text: raw.slice(idx + marker.length).replace(/^\r?\n/, "") };
  return { found: false, text: "" };
}

export type PromptRunResult = {
  exitCode: number | null;
  timedOut: boolean;
  sessionId?: string;
  harness: Harness;
  text: string;
  isError: boolean;
  error?: string;
};

export async function runPromptJob(
  job: ScheduledJob,
  opts?: { timeoutMs?: number; home?: string; blimpDir?: string; shell?: string; kindsFile?: string; cmd?: string },
): Promise<PromptRunResult> {
  const bDir = opts?.blimpDir ?? blimpDir();
  const home = opts?.home ?? homedir();
  const cmd = opts?.cmd ?? selfCommand().join(" ");
  const timeoutMs = opts?.timeoutMs ?? DEFAULT_PROMPT_TIMEOUT_MS;
  const spec = buildPromptCommand(job, opts);

  if (job.action.kind === "prompt" && spec.harness !== "codex") {
    if (job.action.permission === "readonly") {
      writeScheduleReadOnlySettings(scheduleReadOnlySettingsPath(bDir), cmd, home);
    } else {
      const workerPath = opts?.blimpDir ? join(bDir, "worker-settings.json") : workerSettingsPath();
      writeWorkerSettings(workerPath, cmd, home);
    }
  }

  const outTail = new TailBuffer(PROMPT_STDOUT_MAX_BYTES);
  const errTail = new TailBuffer(PROMPT_STDERR_MAX_BYTES);

  const hasStdin = spec.stdinText.length > 0;
  let proc: ReturnType<typeof Bun.spawn<"pipe" | "ignore", "pipe", "pipe">>;
  try {
    proc = Bun.spawn(spec.argv, {
      cwd: realDir(job.workspace),
      env: spec.env,
      detached: true,
      stdin: hasStdin ? "pipe" : "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (e) {
    const msg = redact((e as Error).message || "Failed to spawn prompt harness");
    return {
      exitCode: null,
      timedOut: false,
      harness: spec.harness,
      text: "",
      isError: true,
      error: msg,
    };
  }

  const outReader = proc.stdout.getReader();
  const errReader = proc.stderr.getReader();
  const outDone = pumpReader(outReader, (c) => outTail.push(c));
  const errDone = pumpReader(errReader, (c) => errTail.push(c));

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    if (proc.pid > 0) {
      try {
        process.kill(-proc.pid, "SIGKILL");
      } catch {}
    }
    try {
      proc.kill("SIGKILL");
    } catch {}
  }, timeoutMs);

  if (hasStdin && proc.stdin) {
    try {
      proc.stdin.write(spec.stdinText);
      await proc.stdin.end();
    } catch {}
  }

  await proc.exited;
  clearTimeout(timer);

  if (timedOut) {
    await Promise.race([Promise.all([outDone, errDone]), Bun.sleep(20)]);
    outReader.cancel().catch(() => {});
    errReader.cancel().catch(() => {});
  }
  await Promise.all([outDone, errDone]);

  const exitCode = proc.exitCode;
  const rawStdout = outTail.toString();
  const stderrText = errTail.toString().trim();

  if (timedOut) {
    return {
      exitCode: null,
      timedOut: true,
      harness: spec.harness,
      text: "",
      isError: true,
      error: `Timed out after ${Math.round(timeoutMs / 1000)}s`,
    };
  }

  const stripped = stripMarker(rawStdout, spec.marker);
  if (!stripped.found) {
    const msg = redact(stderrText || rawStdout.trim() || (exitCode !== null ? `Exited with code ${exitCode}` : "Command produced no output"));
    return {
      exitCode,
      timedOut: false,
      harness: spec.harness,
      text: "",
      isError: true,
      error: msg,
    };
  }

  const parsed =
    spec.harness === "codex"
      ? parseCodexJsonlOutput(stripped.text)
      : spec.harness === "antigravity"
        ? parseAgyJsonOutput(stripped.text)
        : parseClaudeJsonOutput(stripped.text);

  const isError = parsed.isError || exitCode !== 0;
  const error = isError
    ? redact(parsed.text.trim() || stderrText || (exitCode !== null ? `Exited with code ${exitCode}` : "Command failed"))
    : undefined;

  return {
    exitCode,
    timedOut: false,
    ...(parsed.sessionId ? { sessionId: parsed.sessionId } : {}),
    harness: spec.harness,
    text: parsed.text || (error ?? ""),
    isError,
    ...(error ? { error } : {}),
  };
}

// --- Scheduler orchestrator ---

export type SchedulerChange = {
  schedules?: boolean;
  botPosts?: boolean;
};

export type SchedulerDeps = {
  schedulesFile?: string;
  botPostsFile?: string;
  channelsFile?: string;
  seenFile?: string;
  claudeDir?: string;
  home?: string;
  blimpDir?: string;
  kindsFile?: string;
  now?: () => number;
  runShell?: (workspace: string, command: string) => Promise<ShellRunResult>;
  runPrompt?: (job: ScheduledJob) => Promise<PromptRunResult>;
  liveSessions?: () => Promise<Pick<Session, "sessionId" | "name" | "segmentIds">[]>;
  onChange?: (changed: SchedulerChange) => void;
  log?: (msg: string) => void;
};

export class Scheduler {
  private readonly running = new Map<string, Promise<BotPost>>();
  private onChangeFn?: (changed: SchedulerChange) => void;

  constructor(private readonly deps: SchedulerDeps = {}) {
    this.onChangeFn = deps.onChange;
  }

  private getSchedulesFile(): string {
    return this.deps.schedulesFile ?? schedulesFile();
  }

  private getBotPostsFile(): string {
    return this.deps.botPostsFile ?? botPostsFile();
  }

  private getChannelsFile(): string {
    return this.deps.channelsFile ?? channelsFile();
  }

  private getSeenFile(): string {
    if (this.deps.seenFile) return this.deps.seenFile;
    if (this.deps.blimpDir) return join(this.deps.blimpDir, "seen.json");
    if (this.deps.schedulesFile) return join(dirname(this.deps.schedulesFile), "seen.json");
    return seenFile();
  }

  private getClaudeDir(): string {
    return this.deps.claudeDir ?? claudeDir();
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private log(msg: string): void {
    (this.deps.log ?? ((m) => console.log(m)))(msg);
  }

  private emitChange(changed: SchedulerChange): void {
    if (!changed.schedules && !changed.botPosts) return;
    try {
      this.onChangeFn?.(changed);
    } catch {}
  }

  setOnChange(fn?: (changed: SchedulerChange) => void): void {
    this.onChangeFn = fn;
  }

  runningIds(): string[] {
    return [...this.running.keys()];
  }

  isRunning(jobId: string): boolean {
    return this.running.has(jobId);
  }

  reconcileOnStart(): { postsReconciled: number; schedulesUpdated: number } {
    const t = this.now();
    const sFile = this.getSchedulesFile();
    const pFile = this.getBotPostsFile();

    const postStore = readBotPosts(pFile);
    let postsReconciled = 0;
    for (const post of postStore.posts) {
      if (post.status === "running") {
        post.status = "error";
        post.endedAt = t;
        post.summary = "Interrupted by server restart";
        post.unread = true;
        postsReconciled++;
      }
    }
    if (postsReconciled > 0) saveBotPosts(postStore, pFile);

    const schedStore = readSchedules(sFile);
    let schedulesUpdated = 0;
    for (const job of schedStore.jobs) {
      let changed = false;
      if (job.lastStatus === "running") {
        job.lastStatus = "error";
        changed = true;
      }
      if (job.enabled) {
        if (job.schedule.kind === "at") {
          if (job.schedule.at <= t) {
            job.enabled = false;
            delete job.nextRunAt;
            job.updatedAt = t;
            changed = true;
          } else if (job.nextRunAt !== job.schedule.at) {
            job.nextRunAt = job.schedule.at;
            job.updatedAt = t;
            changed = true;
          }
        } else if (job.nextRunAt === undefined || job.nextRunAt <= t) {
          try {
            const next = computeNextRun(job.schedule, t);
            if (next !== undefined) job.nextRunAt = next;
            else delete job.nextRunAt;
            job.updatedAt = t;
            changed = true;
          } catch (e) {
            job.enabled = false;
            delete job.nextRunAt;
            job.updatedAt = t;
            changed = true;
            this.log(`scheduler: disabled invalid schedule ${job.id}: ${(e as Error).message}`);
          }
        }
      }
      if (changed) schedulesUpdated++;
    }
    if (schedulesUpdated > 0) saveSchedules(schedStore, sFile);

    if (postsReconciled > 0 || schedulesUpdated > 0) {
      this.emitChange({
        ...(schedulesUpdated > 0 ? { schedules: true } : {}),
        ...(postsReconciled > 0 ? { botPosts: true } : {}),
      });
    }
    return { postsReconciled, schedulesUpdated };
  }

  async tick(): Promise<void> {
    const t = this.now();
    const sFile = this.getSchedulesFile();
    const due = readSchedules(sFile).jobs.filter(
      (j) => j.enabled && j.nextRunAt !== undefined && j.nextRunAt <= t && !this.running.has(j.id),
    );
    if (!due.length) return;

    const runs: Promise<BotPost>[] = [];
    for (const job of due) {
      if (this.running.has(job.id)) continue;
      runs.push(this.launchJob(job, { scheduled: true, nowMs: t }).done);
    }
    await Promise.all(runs);
  }

  async runNow(jobId: string): Promise<BotPost> {
    const sFile = this.getSchedulesFile();
    const job = getSchedule(jobId, sFile);
    if (!job) throw new HttpError(404, "no such schedule");
    if (this.running.has(jobId)) throw new HttpError(409, "job is already running");
    const { initial } = this.launchJob(job, { scheduled: false, nowMs: this.now() });
    return initial;
  }

  async runJobToCompletion(jobId: string): Promise<BotPost> {
    const sFile = this.getSchedulesFile();
    const job = getSchedule(jobId, sFile);
    if (!job) throw new HttpError(404, "no such schedule");
    if (this.running.has(jobId)) throw new HttpError(409, "job is already running");
    return await this.launchJob(job, { scheduled: false, nowMs: this.now() }).done;
  }

  waitForJob(jobId: string): Promise<BotPost | undefined> {
    return this.running.get(jobId) ?? Promise.resolve(undefined);
  }

  async waitForIdle(): Promise<void> {
    while (this.running.size > 0) {
      await Promise.all([...this.running.values()]);
    }
  }

  private launchJob(
    job: ScheduledJob,
    opts: { scheduled: boolean; nowMs: number },
  ): { initial: BotPost; done: Promise<BotPost> } {
    const sFile = this.getSchedulesFile();
    const pFile = this.getBotPostsFile();
    const t = opts.nowMs;

    if (opts.scheduled) {
      if (job.schedule.kind === "at") {
        updateSchedule(job.id, { enabled: false, nextRunAt: null }, { file: sFile, now: t });
      } else {
        try {
          const nextRunAt = computeNextRun(job.schedule, t);
          updateSchedule(job.id, { nextRunAt: nextRunAt ?? null }, { file: sFile, now: t });
        } catch (e) {
          updateSchedule(job.id, { enabled: false, nextRunAt: null }, { file: sFile, now: t });
          this.log(`scheduler: failed to compute next run for ${job.id}: ${(e as Error).message}`);
        }
      }
    }

    const commandPreview = job.action.kind === "shell" ? redact(job.action.command) : undefined;
    const initialSummary =
      job.action.kind === "shell"
        ? summarizeText(`Running \`${job.action.command}\``, "Running shell command")
        : "Running prompt…";

    const initial = appendBotPost(
      {
        workspace: job.workspace,
        channelId: job.channelId,
        jobId: job.id,
        jobName: job.name,
        actionKind: job.action.kind,
        status: "running",
        startedAt: t,
        summary: initialSummary,
        ...(commandPreview !== undefined ? { command: commandPreview } : {}),
      },
      pFile,
    );

    let settled = false;
    const done = (async (): Promise<BotPost> => {
      // Yield a microtask so `this.running.set` and initial `onChange` always settle before completion.
      await Promise.resolve();
      return await this.executeJob(job, initial);
    })().finally(() => {
      settled = true;
      this.running.delete(job.id);
      this.emitChange({ schedules: true, botPosts: true });
    });

    if (!settled) this.running.set(job.id, done);
    this.emitChange({ schedules: true, botPosts: true });
    return { initial, done };
  }

  private async executeJob(job: ScheduledJob, initial: BotPost): Promise<BotPost> {
    const sFile = this.getSchedulesFile();
    const pFile = this.getBotPostsFile();
    const cFile = this.getChannelsFile();
    const seenPath = this.getSeenFile();
    const cDir = this.getClaudeDir();

    const runShell = this.deps.runShell ?? ((ws: string, cmd: string) => runShellJob(ws, cmd));
    const runPrompt =
      this.deps.runPrompt ??
      ((j: ScheduledJob) =>
        runPromptJob(j, {
          ...(this.deps.home ? { home: this.deps.home } : {}),
          ...(this.deps.blimpDir ? { blimpDir: this.deps.blimpDir } : {}),
          ...(this.deps.kindsFile ? { kindsFile: this.deps.kindsFile } : {}),
        }));
    const getLiveSessions =
      this.deps.liveSessions ??
      (async () => listSessionsLite(cDir, await zmxListAsync({ maxAgeMs: 400 })));

    let finalPost = initial;
    let finalStatus: JobStatus = "error";

    try {
      if (job.action.kind === "shell") {
        const res = await runShell(job.workspace, job.action.command);
        const endNow = this.now();
        const ok = !res.timedOut && !res.error && res.exitCode === 0;
        finalStatus = ok ? "ok" : "error";
        const output = capShellOutput(res.output || "");
        const lastLine = output
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean)
          .at(-1);
        const prefix = res.timedOut
          ? "Timed out"
          : ok
            ? "Completed (exit 0)"
            : res.exitCode !== null
              ? `Failed (exit ${res.exitCode})`
              : "Failed";
        const detail = res.timedOut ? res.error || lastLine : lastLine || res.error;
        const summary = summarizeText(detail ? `${prefix}: ${detail}` : prefix, prefix);

        const updated = updateBotPost(
          initial.id,
          {
            status: finalStatus,
            endedAt: endNow,
            summary,
            ...(output ? { output } : {}),
            ...(res.exitCode !== null ? { exitCode: res.exitCode } : {}),
            ...(finalStatus === "error" ? { unread: true as const } : {}),
          },
          pFile,
        );
        finalPost = updated ?? {
          ...initial,
          status: finalStatus,
          endedAt: endNow,
          summary,
          ...(output ? { output } : {}),
          ...(res.exitCode !== null ? { exitCode: res.exitCode } : {}),
          ...(finalStatus === "error" ? { unread: true as const } : {}),
        };
        this.persistJobOutcome(job.id, { lastRunAt: endNow, lastStatus: finalStatus }, sFile);
        return finalPost;
      }

      // Prompt job: check live session collision for reuse mode before running
      const reuseSessionId = job.action.mode === "reuse" ? job.threadSessionId : undefined;
      if (reuseSessionId) {
        const live = await getLiveSessions().catch(() => []);
        if (live.some((s) => s.sessionId === reuseSessionId || !!s.segmentIds?.includes(reuseSessionId))) {
          const endNow = this.now();
          finalStatus = "attention";
          const harness =
            job.threadHarness ??
            harnessOf(job.action.harnessKind, readKindsFile(this.deps.kindsFile ?? kindsFile()).kinds);
          const patch = {
            status: finalStatus,
            endedAt: endNow,
            summary: "Skipped: thread is currently open live",
            unread: true as const,
            threadSessionId: reuseSessionId,
            threadHarness: harness,
          };
          finalPost = updateBotPost(initial.id, patch, pFile) ?? { ...initial, ...patch };
          this.persistJobOutcome(job.id, { lastRunAt: endNow, lastStatus: finalStatus }, sFile);
          return finalPost;
        }
      }

      const res = await runPrompt(job);
      const endNow = this.now();
      const failed = res.timedOut || res.isError || (res.exitCode !== null && res.exitCode !== 0);
      const parsed = parseJobStatus(res.text || res.error || "");
      finalStatus = failed ? "error" : parsed.status;

      const fallback = res.timedOut
        ? "Timed out"
        : failed
          ? res.exitCode !== null
            ? `Failed (exit ${res.exitCode})`
            : "Job failed"
          : finalStatus === "attention"
            ? "Needs review"
            : "Completed";
      const summary = summarizeText(parsed.text || res.error || "", fallback);
      const output = capShellOutput(parsed.text || res.error || "");
      const threadSessionId = res.sessionId ?? (job.action.mode === "reuse" ? job.threadSessionId : undefined);
      const threadHarness = threadSessionId ? res.harness : undefined;

      if (res.sessionId && isValidThreadKey(res.sessionId)) {
        try {
          const chStore = readChannels(cFile);
          if (hasChannel(chStore, job.workspace, job.channelId)) {
            bindThreadChannel(job.workspace, res.sessionId, job.channelId, {}, cFile, endNow);
          }
        } catch (e) {
          this.log(`scheduler: failed to bind thread ${res.sessionId}: ${(e as Error).message}`);
        }
      }

      if (res.sessionId && !FORBIDDEN_KEYS.has(res.sessionId)) {
        try {
          const tFile = isSafeName(res.sessionId) ? transcriptPath(cDir, res.sessionId) : undefined;
          const repliedAt = tFile ? transcriptTitles(tFile)?.replied : undefined;
          markSeen(res.sessionId, Math.max(repliedAt ?? 0, endNow), seenPath);
        } catch (e) {
          this.log(`scheduler: failed to mark session ${res.sessionId} seen: ${(e as Error).message}`);
        }
      }

      const postPatch: Partial<Omit<BotPost, "id" | "workspace" | "jobId">> = {
        status: finalStatus,
        endedAt: endNow,
        summary,
        ...(output ? { output } : {}),
        ...(res.exitCode !== null ? { exitCode: res.exitCode } : {}),
        ...(threadSessionId ? { threadSessionId } : {}),
        ...(threadHarness ? { threadHarness } : {}),
        ...(finalStatus === "attention" || finalStatus === "error" ? { unread: true as const } : {}),
      };
      finalPost = updateBotPost(initial.id, postPatch, pFile) ?? { ...initial, ...postPatch };

      this.persistJobOutcome(
        job.id,
        {
          lastRunAt: endNow,
          lastStatus: finalStatus,
          ...(job.action.mode === "reuse" && res.sessionId
            ? { threadSessionId: res.sessionId, threadHarness: res.harness }
            : {}),
        },
        sFile,
      );
      return finalPost;
    } catch (e) {
      const endNow = this.now();
      const rawMsg = e instanceof Error ? e.message : String(e);
      const summary = summarizeText(rawMsg, "Job failed");
      const output = capShellOutput(rawMsg);
      this.log(`scheduler: job ${job.id} error: ${redact(rawMsg)}`);
      const patch = {
        status: "error" as const,
        endedAt: endNow,
        summary,
        ...(output ? { output } : {}),
        unread: true as const,
      };
      finalPost = updateBotPost(initial.id, patch, pFile) ?? { ...initial, ...patch };
      this.persistJobOutcome(job.id, { lastRunAt: endNow, lastStatus: "error" }, sFile);
      return finalPost;
    }
  }

  private persistJobOutcome(
    jobId: string,
    patch: {
      lastRunAt: number;
      lastStatus: JobStatus;
      threadSessionId?: string;
      threadHarness?: Harness;
    },
    sFile: string,
  ): void {
    try {
      if (!getSchedule(jobId, sFile)) return;
      updateSchedule(jobId, patch, { file: sFile, now: patch.lastRunAt });
    } catch (e) {
      if (e instanceof HttpError && e.status === 404) return;
      this.log(`scheduler: failed to update job ${jobId}: ${(e as Error).message}`);
    }
  }
}

let singleton: Scheduler | undefined;
let schedulerTimer: ReturnType<typeof setInterval> | undefined;

export function getScheduler(): Scheduler {
  singleton ??= new Scheduler();
  return singleton;
}

export function startScheduler(onChange?: (changed: SchedulerChange) => void, every = 15_000): Scheduler {
  const s = getScheduler();
  if (onChange !== undefined) s.setOnChange(onChange);
  s.reconcileOnStart();
  if (schedulerTimer) clearInterval(schedulerTimer);
  schedulerTimer = setInterval(() => {
    void s.tick();
  }, every);
  (schedulerTimer as unknown as { unref?: () => void }).unref?.();
  return s;
}

export function stopScheduler(): void {
  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = undefined;
  }
}
