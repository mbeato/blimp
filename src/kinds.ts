// Kinds of session: the ways to start one (docs/DESIGN.md, "Kinds"). Claude Code, Claude Code on
// Z.ai's GLM, Codex, a plain shell, and the user's own from <socket dir>/kinds.json.
// Sessions run here, so keys live here too: the Z.ai key in ~/.config/zai/key (600, the same file
// Max's claude-glm script reads). It goes to Claude in the environment, never on a command line,
// and no route ever returns it.

import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, basename } from "node:path";
import { antigravityModelLabel } from "./antigravity";
import { codexAuthFile, codexModelLabel } from "./codex";
import { HttpError } from "./files";
import { browserReady } from "./browser/service";
import { browserMcpConfigPath, mcpConfigPath, selfCommand } from "./browser/mcp";
import { enabledIntegrations } from "./integrations/store";
import { codexIntegrationArgs } from "./integrations/sync";
import { cleanText } from "./prompt";
import { blimpDir, loginShell } from "./sessions";
import { workerArgs } from "./worker";

// What GET /kinds lists. note: why one can't start, or a status (Codex signed in or not).
export type Kind = { id: string; label: string; available: boolean; harness?: Harness; note?: string };

// How start() runs a kind in the login shell: `$SHELL -l -i -c <script> <args…>` (no script: the
// shell itself). Arguments go to the script as "$@", never pasted into it.
export type Launch = { script?: string; args: string[]; env?: Record<string, string> };

export type Harness = "claude" | "glm" | "codex" | "antigravity" | "shell" | "run" | "custom";
export type Pill = { harness: Harness; text: string };
export type Custom = { id: string; label: string; command: string[]; env: Record<string, string>; kind?: "claude" | "claude-glm" | "antigravity" };
type KindsFile = { kinds: Custom[]; glm: { model?: string; fast?: string }; note?: string };

// run: a command Claude handed over, started by runs.ts (never from the kinds menu).
const BUILT_IN = ["claude", "claude-glm", "codex", "antigravity", "shell", "codex-login", "run"];

// Legacy Claude Code IDs kept for callers that haven't moved to isClaudeKind() yet.
export const CLAUDE_KINDS = ["claude", "claude-glm", "claude-morph", "claude-glm-morph"];

// The small label a session row shows (none for Claude Code and a shell).
const SHORT: Record<string, string> = { "claude-glm": "GLM", codex: "Codex", antigravity: "Antigravity", "codex-login": "Codex sign-in", run: "Run" };

export const kindsFile = () => join(blimpDir(), "kinds.json");
export const zaiKeyFile = (home = homedir()) => join(home, ".config", "zai", "key");

// The user's kinds. A file that's there but wrong is ignored as a whole, with a note saying why.
export function readKindsFile(file = kindsFile()): KindsFile {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return { kinds: [], glm: {} };
  }
  try {
    return parseKinds(JSON.parse(text));
  } catch (e) {
    return { kinds: [], glm: {}, note: `~/.blimp/kinds.json is ignored: ${(e as Error).message}` };
  }
}

// The kind a session started as `id` is everywhere but in how it starts (POST /sessions' checks,
// Session.kind): a custom kind's own id, unless it says it runs Claude Code as a built-in one.
export function sessionKind(id: string, file = kindsFile()): string {
  return readKindsFile(file).kinds.find((k) => k.id === id)?.kind ?? id;
}

const isStrings = (v: unknown): v is Record<string, string> =>
  !!v && typeof v === "object" && !Array.isArray(v) && Object.values(v).every((x) => typeof x === "string");

function parseKinds(f: any): KindsFile {
  if (!f || typeof f !== "object" || Array.isArray(f)) throw new Error("not a JSON object");
  const kinds: Custom[] = [];
  for (const k of f.kinds ?? []) {
    const what = typeof k?.id === "string" ? `kind "${k.id}"` : "a kind";
    if (typeof k?.id !== "string" || !/^[A-Za-z0-9_-]{1,40}$/.test(k.id)) throw new Error(`${what} needs a plain id (letters, digits, - and _)`);
    if (BUILT_IN.includes(k.id)) throw new Error(`${what} has a built-in kind's id`);
    if (kinds.some((x) => x.id === k.id)) throw new Error(`${what} is there twice`);
    if (typeof k.label !== "string" || !k.label.trim()) throw new Error(`${what} needs a label`);
    if (!Array.isArray(k.command) || !k.command.length || !k.command.every((a: unknown) => typeof a === "string" && a))
      throw new Error(`${what} needs a command: a list of words, like ["aider", "--model", "x"]`);
    if (k.env !== undefined && (!isStrings(k.env) || !Object.keys(k.env).every((n) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n))))
      throw new Error(`${what} has an env that isn't names and text`);
    if (k.kind !== undefined && k.kind !== "claude" && k.kind !== "claude-glm" && k.kind !== "antigravity")
      throw new Error(`${what} can run as only "claude", "claude-glm", or "antigravity"`);
    kinds.push({ id: k.id, label: k.label.trim(), command: k.command, env: k.env ?? {}, ...(k.kind && { kind: k.kind }) });
  }
  const glm = f.glm ?? {};
  if (!isStrings(glm) || Object.keys(glm).some((n) => n !== "model" && n !== "fast")) throw new Error('glm takes only "model" and "fast", as text');
  return { kinds, glm };
}

// Which commands the login shell finds: claude, codex and the first word of each of the user's
// kinds. nvm and ~/.local/bin often join PATH only there, so blimpd's own PATH can't tell. It runs
// as sessions do (-l -i): Debian's .bashrc stops early unless the shell is interactive, and that's
// where nvm is set up. One shell for all of them, kept 30 s. Finding nothing (a profile that hung or
// failed) isn't kept: the next call asks again.
// npx runs the browser MCP (browser/mcp.ts).
const LOOK_FOR = ["claude", "codex", "agy", "npx"];
let found: { at: number; key: string; names: Promise<Set<string>> } | undefined;

export function installed(file = kindsFile()): Promise<Set<string>> {
  const look = [...new Set([...LOOK_FOR, ...readKindsFile(file).kinds.map((k) => k.command[0])])];
  const key = look.join("\0");
  if (!found || found.key !== key || Date.now() - found.at > 30_000) {
    const names = lookUp(look);
    const mine = (found = { at: Date.now(), key, names });
    names.then((s) => {
      if (!s.size && found === mine) found = undefined;
    });
  }
  return found.names;
}

async function lookUp(look: string[]): Promise<Set<string>> {
  // A profile may print things, so only marked lines count.
  const script = 'for n in "$@"; do command -v "$n" >/dev/null 2>&1 && echo "blimp-found:$n"; done';
  let timedOut = false;
  try {
    const p = Bun.spawn([loginShell(), "-l", "-i", "-c", script, "blimp", ...look], { cwd: homedir(), stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const timer = setTimeout(() => ((timedOut = true), p.kill()), 5000); // a profile that hangs
    try {
      const out = await new Response(p.stdout).text();
      if (timedOut) return new Set();
      return new Set([...out.matchAll(/^blimp-found:(.+)$/gm)].map((m) => m[1]));
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return new Set(); // no such shell
  }
}

// The Z.ai key, or "" when there is none.
export function zaiKey(home = homedir()): string {
  try {
    return readFileSync(zaiKeyFile(home), "utf8").trim();
  } catch {
    return "";
  }
}

// Written to a temp file (600) beside it, then renamed into place, so it's never half there.
export function setZaiKey(key: unknown, home = homedir()) {
  if (typeof key !== "string" || !/^[\x21-\x7e]{10,500}$/.test(key))
    throw new HttpError(400, "a key is 10 to 500 printable characters, with no spaces");
  const file = zaiKeyFile(home);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  chmodSync(dirname(file), 0o700);
  const tmp = join(dirname(file), `.key-${randomBytes(6).toString("hex")}`);
  writeFileSync(tmp, key, { mode: 0o600, flag: "wx" });
  renameSync(tmp, file);
}

export const removeZaiKey = (home = homedir()) => rmSync(zaiKeyFile(home), { force: true });

// Every kind, in menu order: built-in ones, the user's, then Shell.
export function listKinds(have: Set<string>, home = homedir(), file = kindsFile()): Kind[] {
  const custom = readKindsFile(file);
  const missing = (cmd: string) => `${cmd} isn't installed`;
  const key = !!zaiKey(home);
  const kinds: Kind[] = [
    { id: "claude", label: "Claude Code", available: have.has("claude"), ...(!have.has("claude") && { note: missing("claude") }) },
    {
      id: "claude-glm",
      label: "Claude Code on GLM",
      available: key && have.has("claude"),
      ...(!key ? { note: "Add a Z.ai key in Settings" } : !have.has("claude") && { note: missing("claude") }),
    },
    {
      id: "codex",
      label: "Codex",
      available: have.has("codex"),
      note: !have.has("codex") ? missing("codex") : existsSync(codexAuthFile(home)) ? "signed in" : "not signed in",
    },
    ...(have.has("agy") ? [{ id: "antigravity", label: "Antigravity", available: true }] : []),
    ...custom.kinds.map((k) => ({
      id: k.id,
      label: k.label,
      available: have.has(k.command[0]),
      harness: harnessOf(k.id, custom.kinds),
      ...(!have.has(k.command[0]) && { note: missing(k.command[0]) }),
    })),
  ];
  // A bad kinds.json shows where its kinds would be, greyed, saying what's wrong.
  if (custom.note) kinds.push({ id: "kinds.json", label: "Your kinds", available: false, note: custom.note });
  kinds.push({ id: "shell", label: "Shell", available: true });
  return kinds;
}

// Appends a first prompt argument in the exact CLI syntax each harness expects.
// Both Claude and Codex take "-- <prompt>" so prompts starting with "-" or matching subcommands
// (like "logout" or "--dangerously-bypass-approvals-and-sandbox") are never parsed as options.
export function appendPrompt(run: Launch, harness: Harness, prompt: string): Launch {
  const clean = cleanText(prompt);
  if (harness === "antigravity") {
    run.args.push(`--prompt-interactive=${clean}`);
  } else {
    run.args.push("--", clean);
  }
  return run;
}

// How to start kind `id`, or 400 if it's unknown or can't start here.
// Claude Code and Codex always get blimp's MCP (the show tool, visuals/mcp.ts), and the server browser's too when
// there's a Chrome to run and npx to run that MCP with (browser: whether the first holds; a parameter for tests):
// Claude Code gets the config file with both then (browser/mcp.json), else the one with blimp's only.
// opts: a model and an effort for a new Claude Code session, and its own worktree and the worker profile
// (worker.ts; POST /sessions checked them all). Not on a resume unless overrideModelOnResume is set.
export type LaunchOptions = { model?: string; effort?: string; worktree?: string; worker?: boolean; overrideModelOnResume?: boolean };
export async function launchFor(id: string, resume?: string, home = homedir(), file = kindsFile(), browser = browserReady, opts: LaunchOptions = {}): Promise<Launch> {
  const have = await installed(file);
  const resumeArgs = resume ? ["--resume", resume] : [];
  const allowModel = !resume || !!opts.overrideModelOnResume;
  const picked =
    id === "claude"
      ? [
          ...(allowModel && opts.model ? ["--model", opts.model] : []),
          ...(allowModel && opts.effort ? ["--effort", opts.effort] : []),
          ...(!resume ? workerArgs(opts) : []),
        ]
      : [];
  const browserMcp = have.has("npx") && browser();
  const claudeArgs = ["claude", "--mcp-config", browserMcp ? browserMcpConfigPath() : mcpConfigPath(), ...picked, ...resumeArgs];
  // The login shell found nothing at all, so it couldn't tell: Claude Code is tried anyway, as
  // before kinds. A missing claude then shows in the session itself.
  if (id === "claude" && !have.size) return { script: 'exec claude "$@"', args: ["claude", "--mcp-config", mcpConfigPath(), ...picked, ...resumeArgs] };
  // Settings' Codex sign-in: the user finishes it in the terminal (a code to type in a browser).
  if (id === "codex-login") {
    if (!have.has("codex")) throw new HttpError(400, "codex isn't installed");
    return { script: 'exec codex "$@"', args: ["codex", "login", "--device-auth"] };
  }
  const kind = listKinds(have, home, file).find((k) => k.id === id && k.id !== "kinds.json");
  if (!kind) throw new HttpError(400, `no kind of session called ${id}`);
  if (!kind.available) throw new HttpError(400, `${kind.label} can't start here: ${kind.note}`);
  if (id === "shell") return { args: [] };
  if (id === "claude") return { script: 'exec claude "$@"', args: claudeArgs };
  if (id === "antigravity") {
    const modelArgs = allowModel && opts.model ? ["--model", opts.model] : [];
    const effortArgs = allowModel && opts.effort ? ["--effort", opts.effort] : [];
    return { script: 'exec agy "$@"', args: ["agy", ...modelArgs, ...effortArgs, ...resumeArgs] };
  }
  if (id === "codex") {
    // Codex takes MCP servers as config overrides; values are TOML, which JSON strings and arrays are.
    // env_vars: Codex gives an MCP server only a few variables of its own (HOME, PATH…) plus the ones
    // named here, and blimp's servers need these two to find their session and blimpd.
    const [cmd, ...rest] = selfCommand();
    const server = (name: string, sub: string) => [
      "-c",
      `mcp_servers.${name}.command=${JSON.stringify(cmd)}`,
      "-c",
      `mcp_servers.${name}.args=${JSON.stringify([...rest, sub])}`,
      "-c",
      `mcp_servers.${name}.env_vars=["ZMX_SESSION","BLIMPD_SOCKET"]`,
    ];
    const mcpFlags = [
      ...server("blimp", "visuals-mcp"),
      ...(browserMcp ? server("blimp-browser", "browser-mcp") : []),
      ...codexIntegrationArgs(selfCommand(), enabledIntegrations()),
    ];
    const modelEffortFlags = [
      ...(allowModel && opts.model ? ["-m", opts.model] : []),
      ...(allowModel && opts.effort ? ["-c", `model_reasoning_effort=${JSON.stringify(opts.effort)}`] : []),
    ];
    return {
      script: 'exec codex "$@"',
      args: ["codex", ...mcpFlags, ...(resume ? ["resume"] : []), ...modelEffortFlags, ...(resume ? [resume] : [])],
    };
  }
  if (id === "claude-glm") {
    // What claude-glm sets. The login profile runs before the script, so these are set in the script,
    // after it: a profile's own ANTHROPIC_BASE_URL can't send the Z.ai key elsewhere. The key itself
    // comes in the environment (never on a command line) under a name no profile sets.
    const { glm } = readKindsFile(file);
    const model = (allowModel && opts.model) || glm.model || "GLM-5.3";
    const set = {
      ANTHROPIC_BASE_URL: "https://api.z.ai/api/anthropic",
      ANTHROPIC_MODEL: model,
      ANTHROPIC_DEFAULT_OPUS_MODEL: model,
      ANTHROPIC_DEFAULT_SONNET_MODEL: model,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: glm.fast || "GLM-5.3-Flash",
      CLAUDE_CODE_SUBAGENT_MODEL: model,
      API_TIMEOUT_MS: "3000000",
      CLAUDE_CODE_MAX_CONTEXT_TOKENS: "1048576",
    };
    const exports = Object.entries(set).map(([n, v]) => `${n}=${quote(v)}`).join(" ");
    return {
      script: `export ${exports}; export ANTHROPIC_AUTH_TOKEN="$BLIMP_ZAI_TOKEN"; unset BLIMP_ZAI_TOKEN ANTHROPIC_API_KEY; exec claude "$@"`,
      args: claudeArgs,
      env: { BLIMP_ZAI_TOKEN: zaiKey(home) },
    };
  }
  const customKinds = readKindsFile(file).kinds;
  const custom = customKinds.find((k) => k.id === id)!;
  const canResume = isClaudeKind(id, customKinds) || isAntigravityKind(id, customKinds);
  const customModelArgs =
    canResume && allowModel && opts.model && customKindModel(custom.command) !== opts.model ? ["--model", opts.model] : [];
  const hasEffort = custom.command.some((a) => a === "--effort" || a.startsWith("--effort="));
  const customEffortArgs = canResume && allowModel && opts.effort && !hasEffort ? ["--effort", opts.effort] : [];
  return {
    script: 'exec "$@"',
    args: ["blimp", ...custom.command, ...customModelArgs, ...customEffortArgs, ...(canResume ? resumeArgs : [])],
    env: custom.env,
  };
}

// True when a custom kind runs the Antigravity CLI (`agy`).
export function isAntigravityCommand(command: string[]): boolean {
  return !!command.length && basename(command[0]) === "agy";
}

// Effective built-in kind a kind ID behaves as (explicit `kind`, `agy` command, or itself).
export function effectiveKind(id: string, custom: Custom[] = []): string {
  const entry = custom.find((k) => k.id === id);
  if (!entry) return id;
  if (entry.kind) return entry.kind;
  if (isAntigravityCommand(entry.command)) return "antigravity";
  return id;
}

export function isClaudeKind(id: string, custom: Custom[] = []): boolean {
  const eff = effectiveKind(id, custom);
  return CLAUDE_KINDS.includes(id) || eff === "claude" || eff === "claude-glm";
}

export function isAntigravityKind(id: string, custom: Custom[] = []): boolean {
  return effectiveKind(id, custom) === "antigravity";
}

// Extracts the model from `--model <val>` or `--model=<val>` in a custom kind's command.
export function customKindModel(command: string[]): string | undefined {
  for (let i = 0; i < command.length; i++) {
    const arg = command[i];
    if (arg === "--model") {
      const next = command[i + 1]?.trim();
      if (next && !next.startsWith("-")) return next;
    } else if (arg.startsWith("--model=")) {
      const val = arg.slice("--model=".length).trim();
      if (val) return val;
    }
  }
  return undefined;
}

export function harnessOf(kind: string, custom: Custom[] = []): Harness {
  const eff = effectiveKind(kind, custom);
  if (eff === "claude" || eff === "claude-morph") return "claude";
  if (eff === "claude-glm" || eff === "claude-glm-morph") return "glm";
  if (eff === "codex" || eff === "codex-login") return "codex";
  if (eff === "antigravity") return "antigravity";
  if (eff === "shell") return "shell";
  if (eff === "run") return "run";
  return "custom";
}

function glmLabel(model: string | undefined): string {
  const id = model?.trim().replace(/\[1m\]$/i, "");
  if (!id) return "GLM";
  if (/^glm(?:$|[-_\s\d])/i.test(id)) {
    const rest = id.replace(/^glm[-_\s]*/i, "").trim();
    return rest ? `GLM ${Array.from(rest).slice(0, 18).join("")}` : "GLM";
  }
  return `GLM · ${modelLabel(id)}`;
}

export function pillFor(kind: string, model: string | undefined, custom: Custom[] = [], glmModel?: string): Pill {
  const harness = harnessOf(kind, custom);
  const entry = custom.find((k) => k.id === kind);
  const trimmed = model?.trim();
  switch (harness) {
    case "claude": {
      const base = kind === "claude" ? "Claude" : (entry?.label ?? kind);
      return { harness, text: trimmed ? `${base} · ${modelLabel(trimmed)}` : base };
    }
    case "glm":
      return { harness, text: kind === "claude-glm" ? glmLabel(trimmed || glmModel?.trim()) : (entry?.label ?? kind) };
    case "codex": {
      if (kind === "codex-login") return { harness, text: "Codex sign-in" };
      const short = codexModelLabel(trimmed);
      return { harness, text: short ? `Codex · ${short}` : "Codex" };
    }
    case "antigravity": {
      const short = antigravityModelLabel(trimmed || (entry ? customKindModel(entry.command) : undefined));
      return { harness, text: short ? `AGY · ${short}` : "AGY" };
    }
    case "shell":
      return { harness, text: "Shell" };
    case "run":
      return { harness, text: "Run" };
    case "custom":
      return { harness, text: entry?.label ?? kind };
  }
}

// Text as one shell word, whatever is in it.
const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

// The small label for a session of this kind (a kind no longer in kinds.json: its id).
// custom: the user's kinds, read once by whoever labels a whole list.
export function kindLabel(kind: string, custom: { id: string; label: string }[]): string | undefined {
  if (kind === "claude" || kind === "shell") return;
  return SHORT[kind] ?? custom.find((k) => k.id === kind)?.label ?? kind;
}

// The label of a Claude Code session's row: its model's short name, by what the id contains. An id
// that names none of them is shown as it is, cut so it fits the row.
export function modelLabel(model: string): string {
  const id = model.replace(/\[1m\]$/i, "");
  const version = id.toLowerCase().replace(/-\d{8}$/, "");
  if (version === "claude-opus-5-6") return "Opus 5.6";
  if (version === "claude-sonnet-5-6") return "Sonnet 5.6";
  return ["Fable", "Opus", "Sonnet", "Haiku"].find((n) => id.toLowerCase().includes(n.toLowerCase())) ?? id.slice(0, 24);
}
