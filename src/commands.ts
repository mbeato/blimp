// Harness-aware `/` slash command and skill discovery for the chat composer.
// Reads at most the first 4 KB of each SKILL.md / command .md file, with bounded recursion
// and a short TTL cache so repeated GET /sessions/:name/commands calls stay fast.

import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { antigravityDir } from "./antigravity";
import { codexDir } from "./codex";
import { claudeDir, type Session } from "./sessions";

export type ChatCommand = {
  name: string;
  description: string;
  group: "command" | "skill";
  source?: string;
};

export type SessionCommands = {
  slash: boolean;
  bang: boolean;
  commands: ChatCommand[];
};

export type CommandsOpts = {
  home?: string;
  claudeDir?: string;
  codexDir?: string;
  geminiDir?: string;
  agyDir?: string;
};

const HEAD_BYTES = 4096;
const MAX_DESC = 120;
const MAX_COMMAND_DEPTH = 3;
const MAX_DISCOVERED = 300;
const CACHE_TTL_MS = 5000;
const CACHE_MAX = 64;

const cmd = (name: string, description: string): ChatCommand => ({ name, description, group: "command" });

const CLAUDE_COMMANDS: readonly ChatCommand[] = [
  cmd("compact", "Summarize conversation to free context window"),
  cmd("clear", "Clear conversation history and start fresh"),
  cmd("plan", "Enter or toggle plan mode"),
  cmd("model", "Switch the active Claude model"),
  cmd("effort", "Set reasoning effort level"),
  cmd("cost", "Show token usage and session cost"),
  cmd("context", "Visualize current context window usage"),
  cmd("diff", "View git diff of changes in this session"),
  cmd("review", "Review code changes or a pull request"),
  cmd("rename", "Rename the current conversation"),
  cmd("resume", "Resume a previous conversation"),
  cmd("rewind", "Rewind conversation and code to an earlier checkpoint"),
  cmd("memory", "Edit CLAUDE.md memory files"),
  cmd("mcp", "Inspect and manage MCP servers"),
  cmd("status", "Show session, model, and account status"),
  cmd("tasks", "List and manage background tasks"),
  cmd("permissions", "View or update tool permissions"),
  cmd("hooks", "Manage lifecycle hooks"),
  cmd("skills", "List available skills"),
  cmd("agents", "Manage custom subagents"),
  cmd("copy", "Copy the last assistant response to the clipboard"),
  cmd("export", "Export the conversation to a file or clipboard"),
  cmd("fast", "Toggle fast output mode"),
  cmd("btw", "Ask a quick side question without altering context"),
  cmd("init", "Initialize a CLAUDE.md guide for this project"),
  cmd("doctor", "Check Claude Code installation health"),
  cmd("help", "Show available commands and usage help"),
  cmd("usage", "Show subscription plan usage and rate limits"),
  cmd("config", "Open settings and configuration"),
  cmd("add-dir", "Add another working directory to the session"),
  cmd("fork", "Fork the conversation from the current point"),
];

const CODEX_COMMANDS: readonly ChatCommand[] = [
  cmd("compact", "Summarize conversation to free context window"),
  cmd("clear", "Clear conversation history"),
  cmd("new", "Start a new conversation"),
  cmd("plan", "Switch to plan mode"),
  cmd("model", "Choose model and reasoning effort"),
  cmd("review", "Review working tree or commit changes"),
  cmd("diff", "Show git diff including untracked files"),
  cmd("status", "Show current session configuration and token usage"),
  cmd("permissions", "Configure sandbox and approval permissions"),
  cmd("approvals", "Set command approval policy"),
  cmd("skills", "List and manage available skills"),
  cmd("mcp", "List configured MCP servers and tools"),
  cmd("rename", "Rename the current session"),
  cmd("resume", "Resume a previous session"),
  cmd("fork", "Fork the current session"),
  cmd("init", "Create an AGENTS.md file for this project"),
  cmd("memory", "Manage persistent memory"),
  cmd("hooks", "Inspect and manage hooks"),
  cmd("plugins", "Manage Codex plugins"),
  cmd("ps", "List background processes"),
  cmd("clean", "Clean up background processes or state"),
  cmd("copy", "Copy the latest response to the clipboard"),
  cmd("export", "Export the conversation"),
  cmd("btw", "Ask a quick side question"),
  cmd("side", "Start a side conversation"),
  cmd("statusline", "Configure the status line"),
  cmd("usage", "Show usage and rate limits"),
  cmd("help", "Show available commands"),
];

const ANTIGRAVITY_COMMANDS: readonly ChatCommand[] = [
  cmd("plan", "Toggle or create an implementation plan"),
  cmd("compact", "Compact conversation history to free context"),
  cmd("clear", "Clear conversation history"),
  cmd("goal", "Set or inspect the current goal"),
  cmd("schedule", "Manage scheduled tasks"),
  cmd("browser", "Open or control the integrated browser"),
  cmd("grill-me", "Pressure-test an idea or plan with tough questions"),
  cmd("teamwork", "Collaborate across multiple agents"),
  cmd("learn", "Capture lessons and patterns from the session"),
  cmd("boost", "Boost reasoning depth for the next turn"),
  cmd("swarm", "Run parallel subagents across a task"),
  cmd("artifact", "View or manage session artifacts"),
  cmd("model", "Switch the active model"),
  cmd("effort", "Set reasoning effort level"),
  cmd("diff", "Show git diff of workspace changes"),
  cmd("review", "Review code changes"),
  cmd("context", "Inspect current context usage"),
  cmd("memory", "Manage persistent memory"),
  cmd("mcp", "Inspect and manage MCP servers"),
  cmd("skills", "List available skills"),
  cmd("agents", "List and manage agents"),
  cmd("hooks", "Manage lifecycle hooks"),
  cmd("permissions", "View or update permissions"),
  cmd("tasks", "List and manage tasks"),
  cmd("rename", "Rename the current conversation"),
  cmd("resume", "Resume a previous conversation"),
  cmd("fork", "Fork the conversation"),
  cmd("rewind", "Rewind to an earlier checkpoint"),
  cmd("btw", "Ask a quick side question"),
  cmd("copy", "Copy the last response"),
  cmd("usage", "Show usage and limits"),
  cmd("config", "Open settings and configuration"),
  cmd("add-dir", "Add a workspace directory"),
  cmd("help", "Show available commands and help"),
];

const HTML_ENTITIES: Record<string, string> = {
  "&lt;": "<",
  "&gt;": ">",
  "&amp;": "&",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
  "&nbsp;": " ",
};

function cleanDesc(raw: string): string {
  const decoded = raw.replace(/&(?:lt|gt|amp|quot|#39|apos|nbsp);/gi, (m) => HTML_ENTITIES[m.toLowerCase()] ?? m);
  const flat = decoded.replace(/\s+/g, " ").trim();
  if (flat.length <= MAX_DESC) return flat;
  return flat.slice(0, MAX_DESC - 1).trimEnd() + "…";
}

function unquoteYaml(v: string): string {
  const s = v.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s
      .slice(1, -1)
      .replace(/\\n/g, " ")
      .replace(/\\t/g, " ")
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, "\\");
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

type Frontmatter = {
  fields: Record<string, string>;
  body: string;
};

function parseFrontmatter(head: string): Frontmatter {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(head);
  if (!m) return { fields: {}, body: head };
  const fields: Record<string, string> = {};
  const lines = m[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    const rawVal = kv[2].trim();
    if (/^[>|][+-]?\d*$/.test(rawVal) || rawVal === "") {
      let firstContent = "";
      let j = i + 1;
      for (; j < lines.length; j++) {
        const next = lines[j];
        if (next.trim() === "") continue;
        if (!/^[ \t]/.test(next)) break;
        if (!firstContent) firstContent = next.trim();
      }
      i = j - 1;
      if (firstContent) fields[key] = unquoteYaml(firstContent);
    } else {
      fields[key] = unquoteYaml(rawVal);
    }
  }
  return { fields, body: head.slice(m[0].length) };
}

function bodyFallbackDescription(body: string): string {
  let heading = "";
  let inFence = false;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("```") || line.startsWith("~~~")) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (line.startsWith("<!--")) continue;
    if (line.startsWith("#")) {
      if (!heading) heading = line.replace(/^#+\s*/, "").trim();
      continue;
    }
    return cleanDesc(line);
  }
  return heading ? cleanDesc(heading) : "";
}

function readHead(file: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const buf = Buffer.allocUnsafe(HEAD_BYTES);
    const n = readSync(fd, buf, 0, HEAD_BYTES, 0);
    return buf.subarray(0, n).toString("utf8");
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

function readJson(file: string): any {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

function isDirPath(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function realOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

function isHiddenByFrontmatter(fields: Record<string, string>): boolean {
  if (fields["user-invocable"]?.toLowerCase() === "false") return true;
  if (fields["disable-slash-command"]?.toLowerCase() === "true") return true;
  return false;
}

class Collector {
  readonly items: ChatCommand[] = [];
  private readonly seen: Set<string>;
  private discovered = 0;

  constructor(builtins: readonly ChatCommand[]) {
    this.items = [...builtins];
    this.seen = new Set(builtins.map((c) => c.name.toLowerCase()));
  }

  full(): boolean {
    return this.discovered >= MAX_DISCOVERED;
  }

  add(name: string, description: string, source?: string): void {
    if (this.full()) return;
    const cleanName = name.trim().replace(/^\/+/, "");
    if (!cleanName) return;
    const key = cleanName.toLowerCase();
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.discovered++;
    this.items.push({
      name: cleanName,
      description,
      group: "skill",
      ...(source ? { source } : {}),
    });
  }
}

function scanSkillsDir(dir: string, source: string | undefined, out: Collector): void {
  if (out.full() || !dir) return;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return;
  }
  for (const ent of entries) {
    if (out.full()) return;
    if (ent.name.startsWith(".")) continue;
    const child = join(dir, ent.name);
    if (!ent.isDirectory() && !(ent.isSymbolicLink() && isDirPath(child))) continue;
    const skillFile = join(child, "SKILL.md");
    const head = readHead(skillFile);
    if (head === undefined) continue;
    const { fields, body } = parseFrontmatter(head);
    if (isHiddenByFrontmatter(fields)) continue;
    const name = fields.name || ent.name;
    const description = fields.description ? cleanDesc(fields.description) : bodyFallbackDescription(body);
    out.add(name, description, source);
  }
}

function scanCommandsDir(rootDir: string, source: string | undefined, out: Collector, maxDepth = MAX_COMMAND_DEPTH): void {
  if (out.full() || !rootDir) return;
  const visited = new Set<string>();

  const walk = (dir: string, prefix: string[], depth: number) => {
    if (out.full()) return;
    const real = realOrSelf(dir);
    if (visited.has(real)) return;
    visited.add(real);

    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }

    for (const ent of entries) {
      if (out.full()) return;
      if (ent.name.startsWith(".")) continue;
      const full = join(dir, ent.name);
      const isDir = ent.isDirectory() || (ent.isSymbolicLink() && isDirPath(full));
      if (isDir) {
        if (depth < maxDepth) walk(full, [...prefix, ent.name], depth + 1);
        continue;
      }
      if (!ent.name.endsWith(".md")) continue;
      const head = readHead(full);
      if (head === undefined) continue;
      const { fields, body } = parseFrontmatter(head);
      if (isHiddenByFrontmatter(fields)) continue;
      const stem = ent.name.slice(0, -3);
      const name = [...prefix, stem].join(":");
      const description = fields.description ? cleanDesc(fields.description) : bodyFallbackDescription(body);
      out.add(name, description, source);
    }
  };

  walk(rootDir, [], 0);
}

function claudePluginInstallPaths(claudeRoot: string): string[] {
  const data = readJson(join(claudeRoot, "plugins", "installed_plugins.json"));
  const plugins = data?.plugins;
  if (!plugins || typeof plugins !== "object" || Array.isArray(plugins)) return [];
  const unique = new Set<string>();
  const paths: string[] = [];
  for (const key of Object.keys(plugins).sort()) {
    const val = plugins[key];
    const records = Array.isArray(val) ? val : val && typeof val === "object" ? [val] : [];
    for (const rec of records) {
      const p = typeof rec?.installPath === "string" ? rec.installPath.trim() : "";
      if (!p || unique.has(p) || !existsSync(p)) continue;
      unique.add(p);
      paths.push(p);
    }
  }
  return paths;
}

function expandHome(p: string, home: string): string {
  if (p === "~") return home;
  if (p.startsWith("~/")) return join(home, p.slice(2));
  return p;
}

function pluginEnabledInGeminiConfig(cfg: any, keys: string[]): boolean {
  if (!cfg || typeof cfg !== "object") return false;
  for (const key of keys) {
    if (!key) continue;
    const p = cfg.plugins?.[key];
    if (p === true || p?.enabled === true || p?.disabled === false) return true;
    const ep = cfg.enabledPlugins;
    if (Array.isArray(ep) && ep.includes(key)) return true;
    if (ep && typeof ep === "object" && ep[key] === true) return true;
  }
  return false;
}

function scanAntigravityGlobal(geminiDir: string, agyDir: string, home: string, out: Collector): void {
  const cfgDir = join(geminiDir, "config");

  // User skills under ~/.gemini/config/skills/*/SKILL.md
  scanSkillsDir(join(cfgDir, "skills"), "user", out);

  // Additional user skill directories configured in ~/.gemini/config/skills.json
  const skillsJson = readJson(join(cfgDir, "skills.json"));
  if (Array.isArray(skillsJson?.entries)) {
    for (const entry of skillsJson.entries) {
      if (out.full()) break;
      const raw = typeof entry?.path === "string" ? entry.path.trim() : "";
      if (!raw) continue;
      const resolved = resolve(cfgDir, expandHome(raw, home));
      scanSkillsDir(resolved, "user", out);
    }
  }

  // Plugins under ~/.gemini/config/plugins/*/skills/*/SKILL.md
  const pluginsDir = join(cfgDir, "plugins");
  let pluginEntries;
  try {
    pluginEntries = readdirSync(pluginsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    pluginEntries = [];
  }
  if (pluginEntries.length > 0 && !out.full()) {
    const geminiCfg = readJson(join(cfgDir, "config.json"));
    for (const ent of pluginEntries) {
      if (out.full()) break;
      if (ent.name.startsWith(".")) continue;
      const pluginDir = join(pluginsDir, ent.name);
      if (!ent.isDirectory() && !(ent.isSymbolicLink() && isDirPath(pluginDir))) continue;
      const manifest = readJson(join(pluginDir, "plugin.json"));
      const pluginName = typeof manifest?.name === "string" ? manifest.name : ent.name;
      if (manifest?.disabled === true && !pluginEnabledInGeminiConfig(geminiCfg, [ent.name, pluginName])) continue;
      scanSkillsDir(join(pluginDir, "skills"), "plugin", out);
    }
  }

  // Built-in antigravity skills under <agyDir>/builtin/skills/*/SKILL.md
  if (agyDir) scanSkillsDir(join(agyDir, "builtin", "skills"), undefined, out);
}

export function commandsForHarness(harness: string | undefined, dir: string, opts?: CommandsOpts): SessionCommands {
  const home = opts?.home ?? homedir();
  const claudeRoot = opts?.claudeDir ?? (opts?.home ? join(opts.home, ".claude") : claudeDir());
  const codexRoot = opts?.codexDir ?? (opts?.home ? join(opts.home, ".codex") : codexDir());
  const geminiRoot = opts?.geminiDir ?? join(home, ".gemini");
  const agyRoot = opts?.agyDir ?? (opts?.home ? join(opts.home, ".gemini", "antigravity-cli") : antigravityDir());

  if (harness === "claude" || harness === "glm") {
    const out = new Collector(CLAUDE_COMMANDS);
    if (dir) {
      scanCommandsDir(join(dir, ".claude", "commands"), "project", out);
      scanSkillsDir(join(dir, ".claude", "skills"), "project", out);
    }
    scanCommandsDir(join(claudeRoot, "commands"), "user", out);
    scanSkillsDir(join(claudeRoot, "skills"), "user", out);
    for (const installPath of claudePluginInstallPaths(claudeRoot)) {
      if (out.full()) break;
      scanCommandsDir(join(installPath, "commands"), "plugin", out);
      scanSkillsDir(join(installPath, "skills"), "plugin", out);
    }
    return { slash: true, bang: true, commands: out.items };
  }

  if (harness === "codex") {
    const out = new Collector(CODEX_COMMANDS);
    if (dir) {
      scanSkillsDir(join(dir, ".agents", "skills"), "project", out);
      scanSkillsDir(join(dir, ".codex", "skills"), "project", out);
    }
    scanSkillsDir(join(codexRoot, "skills"), "user", out);
    scanSkillsDir(join(codexRoot, "skills", ".system"), "user", out);
    scanCommandsDir(join(codexRoot, "prompts"), "user", out, 0);
    return { slash: true, bang: true, commands: out.items };
  }

  if (harness === "antigravity") {
    const out = new Collector(ANTIGRAVITY_COMMANDS);
    if (dir) {
      scanSkillsDir(join(dir, ".agents", "skills"), "project", out);
      scanSkillsDir(join(dir, ".agent", "skills"), "project", out);
      scanSkillsDir(join(dir, ".claude", "skills"), "project", out);
    }
    scanAntigravityGlobal(geminiRoot, agyRoot, home, out);
    return { slash: true, bang: true, commands: out.items };
  }

  return { slash: false, bang: false, commands: [] };
}

const cache = new Map<string, { at: number; value: SessionCommands }>();

export function clearCommandsCache(): void {
  cache.clear();
}

export function sessionCommands(session: Pick<Session, "harness" | "dir" | "cwd">): SessionCommands {
  const dir = session.cwd || session.dir;
  const key = `${session.harness ?? ""}\0${dir}`;
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && now - hit.at < CACHE_TTL_MS) return hit.value;
  const value = commandsForHarness(session.harness, dir);
  if (cache.size >= CACHE_MAX) cache.clear();
  cache.set(key, { at: now, value });
  return value;
}
