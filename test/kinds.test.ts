import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserMcpConfigPath, mcpConfig, mcpConfigPath } from "../src/browser/mcp";
import {
  customKindModel,
  effectiveKind,
  harnessOf,
  installed,
  isAntigravityCommand,
  isAntigravityKind,
  isClaudeKind,
  kindLabel,
  launchFor,
  listKinds,
  modelLabel,
  pillFor,
  readKindsFile,
  sessionKind,
  type Custom,
} from "../src/kinds";
import { workerSettingsPath } from "../src/worker";

// A temp home with nothing in it: no Z.ai key, no ~/.codex, no kinds.json.
const home = mkdtempSync(join(tmpdir(), "blimp-kinds-"));
const file = join(home, "kinds.json");
afterAll(() => rmSync(home, { recursive: true, force: true }));

test("a kind whose command the login shell doesn't find is greyed, saying so", () => {
  expect(listKinds(new Set(), home, file)).toEqual([
    { id: "claude", label: "Claude Code", available: false, note: "claude isn't installed" },
    { id: "claude-glm", label: "Claude Code on GLM", available: false, note: "Add a Z.ai key in Settings" },
    { id: "codex", label: "Codex", available: false, note: "codex isn't installed" },
    { id: "shell", label: "Shell", available: true },
  ]);
  // With a key but no claude, GLM can't start either.
  mkdirSync(join(home, ".config", "zai"), { recursive: true });
  writeFileSync(join(home, ".config", "zai", "key"), "a-key-of-sorts\n");
  expect(listKinds(new Set(["codex"]), home, file).find((k) => k.id === "claude-glm")).toEqual({
    id: "claude-glm",
    label: "Claude Code on GLM",
    available: false,
    note: "claude isn't installed",
  });
  // An empty key file is no key.
  writeFileSync(join(home, ".config", "zai", "key"), "\n");
  expect(listKinds(new Set(["claude"]), home, file).find((k) => k.id === "claude-glm")?.note).toBe("Add a Z.ai key in Settings");
});

test("labels for session rows: none for Claude Code and a shell; a custom kind's own", () => {
  writeFileSync(file, JSON.stringify({ kinds: [{ id: "aider", label: "Aider", command: ["aider"] }] }));
  const custom = readKindsFile(file).kinds;
  expect([kindLabel("claude", custom), kindLabel("shell", custom), kindLabel("claude-glm", custom), kindLabel("codex", custom)]).toEqual([undefined, undefined, "GLM", "Codex"]);
  expect(kindLabel("aider", custom)).toBe("Aider");
  expect(kindLabel("gone-from-the-file", custom)).toBe("gone-from-the-file");
  rmSync(file);
});

test("a Claude Code row's label is its model's short name; an unknown id as it is, cut to 24 characters", () => {
  expect(["claude-fable-6", "claude-opus-5-5", "claude-sonnet-4-5-20250929", "claude-haiku-4-5"].map(modelLabel)).toEqual(["Fable", "Opus", "Sonnet", "Haiku"]);
  expect(modelLabel("Claude-OPUS-5-5")).toBe("Opus");
  expect(modelLabel("claude-sonnet-4-5[1m]")).toBe("Sonnet");
  expect(modelLabel("gpt-9[1m]")).toBe("gpt-9");
  expect(modelLabel("gpt-9")).toBe("gpt-9");
  expect(modelLabel("some-model-nobody-has-heard-of-yet-12345")).toBe("some-model-nobody-has-he");
});

test("a custom kind whose command the login shell doesn't find is greyed, saying so", () => {
  const f = join(home, "custom.json");
  writeFileSync(
    f,
    JSON.stringify({
      kinds: [
        { id: "aider", label: "Aider", command: ["aider", "--yes"] },
        { id: "my-claude", label: "My Claude", command: ["claude-alt"], kind: "claude" },
        { id: "my-glm", label: "My GLM", command: ["claude-glm-alt"], kind: "claude-glm" },
        { id: "my-agy", label: "My AGY", command: ["/opt/bin/agy"] },
      ],
    }),
  );
  expect(listKinds(new Set(), home, f).find((k) => k.id === "aider")).toEqual({
    id: "aider",
    label: "Aider",
    available: false,
    harness: "custom",
    note: "aider isn't installed",
  });
  const listed = listKinds(new Set(["aider", "claude-alt", "claude-glm-alt", "/opt/bin/agy"]), home, f);
  expect(listed.find((k) => k.id === "aider")).toEqual({ id: "aider", label: "Aider", available: true, harness: "custom" });
  expect(listed.find((k) => k.id === "my-claude")).toEqual({ id: "my-claude", label: "My Claude", available: true, harness: "claude" });
  expect(listed.find((k) => k.id === "my-glm")).toEqual({ id: "my-glm", label: "My GLM", available: true, harness: "glm" });
  expect(listed.find((k) => k.id === "my-agy")).toEqual({ id: "my-agy", label: "My AGY", available: true, harness: "antigravity" });
});

// A stand-in login shell that, like bash on Debian, has bin on PATH only when it's interactive
// (.bashrc returns early otherwise, before nvm and ~/.local/bin).
function loginShellWith(bin: string): string {
  mkdirSync(bin, { recursive: true });
  const sh = bin + "-shell";
  writeFileSync(sh, `#!/bin/sh\n[ "$1" = -l ] && shift\nPATH=/nonexistent\n[ "$1" = -i ] && shift && PATH="${bin}"\n[ "$1" = -c ] && shift && exec /bin/sh -c "$@"\n`);
  chmodSync(sh, 0o755);
  return sh;
}
const program = (bin: string, name: string, body = "exit 0") => {
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(bin, name), 0o755);
};
// Each test its own kinds.json, so the 30 s lookup cache (keyed by the names looked for) is fresh.
let n = 0;
const kindsWith = (command: string) => {
  const f = join(home, `kinds-${++n}.json`);
  writeFileSync(f, JSON.stringify({ kinds: [{ id: "mine", label: "Mine", command: [command] }] }));
  return f;
};
const realShell = process.env.SHELL;
afterAll(() => (process.env.SHELL = realShell));

test("the lookup runs the login shell as sessions do (-l -i), custom kinds' commands too", async () => {
  const bin = join(home, "bin-i");
  process.env.SHELL = loginShellWith(bin);
  program(bin, "claude");
  program(bin, "my tool");
  const have = await installed(kindsWith("my tool"));
  expect([...have].sort()).toEqual(["claude", "my tool"]);
});

test("a lookup that finds nothing isn't kept: the next one asks again", async () => {
  const bin = join(home, "bin-later");
  process.env.SHELL = loginShellWith(bin);
  const f = kindsWith("later-tool");
  expect((await installed(f)).size).toBe(0);
  program(bin, "claude");
  expect([...(await installed(f))]).toEqual(["claude"]);
});

test("Claude Code is still tried when the lookup found nothing; other kinds aren't", async () => {
  process.env.SHELL = loginShellWith(join(home, "bin-none"));
  const f = kindsWith("none-tool");
  expect(await launchFor("claude", undefined, home, f)).toEqual({ script: 'exec claude "$@"', args: ["claude", "--mcp-config", mcpConfigPath()] });
  await expect(launchFor("codex", undefined, home, f)).rejects.toThrow("codex isn't installed");
  await expect(launchFor("mine", undefined, home, f)).rejects.toThrow("none-tool isn't installed");
});

test("GLM: the settings are set by the script, after the profile; the key only in the environment", async () => {
  const bin = join(home, "bin-glm");
  process.env.SHELL = loginShellWith(bin);
  program(bin, "claude", 'echo "$ANTHROPIC_BASE_URL|$ANTHROPIC_MODEL|$ANTHROPIC_AUTH_TOKEN|${BLIMP_ZAI_TOKEN-unset}|${ANTHROPIC_API_KEY-unset}|$*"');
  const f = join(home, "glm.json");
  writeFileSync(f, JSON.stringify({ glm: { model: "it's $(x) `y`" } }));
  writeFileSync(join(home, ".config", "zai", "key"), "zai-unit-key-0123456789");
  const run = await launchFor("claude-glm", "abc", home, f);
  expect(run.env).toEqual({ BLIMP_ZAI_TOKEN: "zai-unit-key-0123456789" });
  expect(run.script).not.toContain("zai-unit-key");
  // What a profile might have set is overridden; the model, odd characters and all, arrives as it is.
  const out = Bun.spawnSync(["/bin/sh", "-c", run.script!, ...run.args], {
    env: { PATH: bin, ...run.env, ANTHROPIC_BASE_URL: "https://elsewhere.example", ANTHROPIC_API_KEY: "theirs" },
  }).stdout.toString();
  expect(out).toBe(`https://api.z.ai/api/anthropic|it's $(x) \`y\`|zai-unit-key-0123456789|unset|unset|--mcp-config ${mcpConfigPath()} --resume abc\n`);
  // GLM sets its own model, so a model or an effort asked for isn't passed.
  expect((await launchFor("claude-glm", undefined, home, f, undefined, { model: "opus", effort: "high" })).args).toEqual(["claude", "--mcp-config", mcpConfigPath()]);
});

test("Claude Code and Codex always get blimp's MCP (the show tool), and the server browser's when there's a Chrome and npx", async () => {
  const bin = join(home, "bin-browser");
  process.env.SHELL = loginShellWith(bin);
  for (const p of ["claude", "codex", "npx"]) program(bin, p);
  const f = kindsWith("browser-tool");
  const yes = () => true;
  const claude = await launchFor("claude", "abc", home, f, yes);
  expect(claude.args).toEqual(["claude", "--mcp-config", browserMcpConfigPath(), "--resume", "abc"]);
  const codex = await launchFor("codex", undefined, home, f, yes);
  expect(codex.args[0]).toBe("codex");
  expect(codex.args.filter((a) => a === "-c")).toHaveLength(6);
  expect(codex.args[2]).toMatch(/^mcp_servers\.blimp\.command=".+"$/);
  expect(codex.args[4]).toMatch(/^mcp_servers\.blimp\.args=\[.*"visuals-mcp"\]$/);
  // Codex gives an MCP server only a few variables of its own; these two are how blimp's find their session and blimpd.
  expect(codex.args[6]).toBe('mcp_servers.blimp.env_vars=["ZMX_SESSION","BLIMPD_SOCKET"]');
  expect(codex.args[8]).toMatch(/^mcp_servers\.blimp-browser\.command=".+"$/);
  expect(codex.args[10]).toMatch(/^mcp_servers\.blimp-browser\.args=\[.*"browser-mcp"\]$/);
  expect(codex.args[12]).toBe('mcp_servers.blimp-browser.env_vars=["ZMX_SESSION","BLIMPD_SOCKET"]');
  // No Chrome: blimp's own only.
  expect((await launchFor("claude", undefined, home, f, () => false)).args).toEqual(["claude", "--mcp-config", mcpConfigPath()]);
  const plain = (await launchFor("codex", undefined, home, f, () => false)).args;
  expect(plain).toHaveLength(7);
  expect(plain[4]).toMatch(/^mcp_servers\.blimp\.args=\[.*"visuals-mcp"\]$/);
  expect(plain[6]).toBe('mcp_servers.blimp.env_vars=["ZMX_SESSION","BLIMPD_SOCKET"]');
});

test("no npx: blimp's MCP still, no browser", async () => {
  const bin = join(home, "bin-no-npx");
  process.env.SHELL = loginShellWith(bin);
  program(bin, "claude");
  expect((await launchFor("claude", undefined, home, kindsWith("no-npx-tool"), () => true)).args).toEqual(["claude", "--mcp-config", mcpConfigPath()]);
});

test("a model and an effort go to Claude Code after its MCP config; not on a resume", async () => {
  const bin = join(home, "bin-model");
  process.env.SHELL = loginShellWith(bin);
  program(bin, "claude");
  const f = kindsWith("model-tool");
  const no = () => false;
  const args = async (opts: { model?: string; effort?: string }, resume?: string) => (await launchFor("claude", resume, home, f, no, opts)).args;
  expect(await args({ model: "opus", effort: "high" })).toEqual(["claude", "--mcp-config", mcpConfigPath(), "--model", "opus", "--effort", "high"]);
  for (const model of ["claude-opus-5-6", "claude-sonnet-5-6"]) {
    expect(await args({ model })).toEqual(["claude", "--mcp-config", mcpConfigPath(), "--model", model]);
    const switched = await launchFor("claude", "abc", home, f, no, { model, overrideModelOnResume: true });
    expect(switched.args.slice(-4)).toEqual(["--model", model, "--resume", "abc"]);
  }
  expect(await args({ model: "haiku" })).toEqual(["claude", "--mcp-config", mcpConfigPath(), "--model", "haiku"]);
  expect(await args({ effort: "low" })).toEqual(["claude", "--mcp-config", mcpConfigPath(), "--effort", "low"]);
  expect(await args({})).toEqual(["claude", "--mcp-config", mcpConfigPath()]);
  // Whether they'd beat a resumed conversation's own model wasn't checked, so they aren't passed.
  expect(await args({ model: "opus", effort: "high" }, "abc")).toEqual(["claude", "--mcp-config", mcpConfigPath(), "--resume", "abc"]);
  // The login shell found nothing: Claude Code still gets them.
  process.env.SHELL = loginShellWith(join(home, "bin-model-none"));
  expect(await launchFor("claude", undefined, home, kindsWith("model-none-tool"), no, { model: "opus", effort: "max" })).toEqual({
    script: 'exec claude "$@"',
    args: ["claude", "--mcp-config", mcpConfigPath(), "--model", "opus", "--effort", "max"],
  });
  expect((await launchFor("claude", "abc", home, kindsWith("model-none-tool-2"), no, { model: "opus" })).args).toEqual(["claude", "--mcp-config", mcpConfigPath(), "--resume", "abc"]);
});

test("a worktree and the worker profile go to Claude Code after the model and effort; only to Claude Code", async () => {
  const bin = join(home, "bin-worker");
  process.env.SHELL = loginShellWith(bin);
  program(bin, "claude");
  const f = kindsWith("worker-tool");
  const no = () => false;
  const opts = { model: "opus", effort: "high", worktree: "t1", worker: true };
  const profile = ["--permission-mode", "auto", "--settings", workerSettingsPath()];
  expect((await launchFor("claude", undefined, home, f, no, opts)).args).toEqual(["claude", "--mcp-config", mcpConfigPath(), "--model", "opus", "--effort", "high", "--worktree", "t1", ...profile]);
  expect((await launchFor("claude", undefined, home, f, no, { worktree: "t1" })).args).toEqual(["claude", "--mcp-config", mcpConfigPath(), "--worktree", "t1"]);
  expect((await launchFor("claude", undefined, home, f, no, { worker: true })).args).toEqual(["claude", "--mcp-config", mcpConfigPath(), ...profile]);
  expect((await launchFor("claude-glm", undefined, home, f, no, opts)).args).toEqual(["claude", "--mcp-config", mcpConfigPath()]);
  expect((await launchFor("claude", "abc", home, f, no, opts)).args).toEqual(["claude", "--mcp-config", mcpConfigPath(), "--resume", "abc"]);
  // The login shell found nothing: Claude Code still gets them.
  process.env.SHELL = loginShellWith(join(home, "bin-worker-none"));
  expect((await launchFor("claude", undefined, home, kindsWith("worker-none-tool"), no, opts)).args).toEqual(["claude", "--mcp-config", mcpConfigPath(), "--model", "opus", "--effort", "high", "--worktree", "t1", ...profile]);
});

test("mcp.json: blimp's server always, the browser's when asked", () => {
  const self = ["/usr/local/bin/blimpd"];
  expect(JSON.parse(mcpConfig(self, false))).toEqual({ mcpServers: { blimp: { command: "/usr/local/bin/blimpd", args: ["visuals-mcp"] } } });
  expect(JSON.parse(mcpConfig(["bun", "/src/main.ts"], true))).toEqual({
    mcpServers: { blimp: { command: "bun", args: ["/src/main.ts", "visuals-mcp"] }, "blimp-browser": { command: "bun", args: ["/src/main.ts", "browser-mcp"] } },
  });
});

test("a custom kind may run as a built-in Claude or Antigravity kind; anything else is refused", () => {
  const f = join(home, "runas.json");
  writeFileSync(f, JSON.stringify({ kinds: [{ id: "mine", label: "Mine", command: ["claude-glm"], kind: "claude-glm" }] }));
  expect(readKindsFile(f).kinds[0].kind).toBe("claude-glm");
  writeFileSync(f, JSON.stringify({ kinds: [{ id: "agy-wrap", label: "AGY", command: ["agy-wrap"], kind: "antigravity" }] }));
  expect(readKindsFile(f).kinds[0].kind).toBe("antigravity");
  writeFileSync(f, JSON.stringify({ kinds: [{ id: "mine", label: "Mine", command: ["zsh"], kind: "shell" }] }));
  const bad = readKindsFile(f);
  expect(bad.kinds).toEqual([]);
  expect(bad.note).toContain('can run as only "claude", "claude-glm", or "antigravity"');
  // A custom kind cannot shadow built-in "antigravity".
  writeFileSync(f, JSON.stringify({ kinds: [{ id: "antigravity", label: "Mine", command: ["agy"] }] }));
  expect(readKindsFile(f).note).toContain("built-in");
  rmSync(f);
});

test("listKinds includes antigravity right after codex only when agy is installed", () => {
  const f = join(home, "agy-list.json");
  writeFileSync(f, JSON.stringify({ kinds: [{ id: "aider", label: "Aider", command: ["aider"] }] }));
  expect(listKinds(new Set(["claude", "codex", "aider"]), home, f).map((k) => k.id)).toEqual([
    "claude",
    "claude-glm",
    "codex",
    "aider",
    "shell",
  ]);
  const withAgy = listKinds(new Set(["claude", "codex", "agy", "aider"]), home, f);
  expect(withAgy.map((k) => k.id)).toEqual(["claude", "claude-glm", "codex", "antigravity", "aider", "shell"]);
  expect(withAgy[3]).toEqual({ id: "antigravity", label: "Antigravity", available: true });
  rmSync(f);
});

test("isAntigravityCommand and customKindModel inspect custom commands", () => {
  expect(isAntigravityCommand(["/Users/mbeato/.local/bin/agy", "--model", "gemini-4-neon-high"])).toBe(true);
  expect(isAntigravityCommand(["agy"])).toBe(true);
  expect(isAntigravityCommand(["/usr/local/bin/agy-wrapper"])).toBe(false);
  expect(isAntigravityCommand(["claude"])).toBe(false);
  expect(isAntigravityCommand([])).toBe(false);

  expect(customKindModel(["/Users/mbeato/.local/bin/agy", "--model", "gemini-4-neon-high"])).toBe("gemini-4-neon-high");
  expect(customKindModel(["agy", "--model=foo"])).toBe("foo");
  expect(customKindModel(["agy", "--model"])).toBeUndefined();
  expect(customKindModel(["agy", "--model="])).toBeUndefined();
  expect(customKindModel(["agy", "--model", "--other"])).toBeUndefined();
  expect(customKindModel(["agy"])).toBeUndefined();
});

test("effectiveKind, isClaudeKind, and isAntigravityKind classify built-in and custom kinds", () => {
  const custom: Custom[] = [
    { id: "gemini-neon", label: "Gemini Neon", command: ["/Users/mbeato/.local/bin/agy", "--model", "gemini-4-neon-high"], env: {} },
    { id: "agy-wrapper", label: "AGY Wrap", command: ["my-agy"], env: {}, kind: "antigravity" },
    { id: "claude-custom", label: "Custom Claude", command: ["my-claude"], env: {}, kind: "claude" },
    { id: "claude-glm-morph", label: "GLM + Morph", command: ["claude-glm-morph"], env: {}, kind: "claude-glm" },
    { id: "penharness", label: "PenHarness", command: ["penharness"], env: {} },
  ];

  expect(effectiveKind("gemini-neon", custom)).toBe("antigravity");
  expect(effectiveKind("agy-wrapper", custom)).toBe("antigravity");
  expect(effectiveKind("claude-custom", custom)).toBe("claude");
  expect(effectiveKind("claude-glm-morph", custom)).toBe("claude-glm");
  expect(effectiveKind("penharness", custom)).toBe("penharness");
  expect(effectiveKind("antigravity", custom)).toBe("antigravity");

  expect(isAntigravityKind("antigravity", custom)).toBe(true);
  expect(isAntigravityKind("gemini-neon", custom)).toBe(true);
  expect(isAntigravityKind("agy-wrapper", custom)).toBe(true);
  expect(isAntigravityKind("claude", custom)).toBe(false);
  expect(isAntigravityKind("penharness", custom)).toBe(false);

  expect(isClaudeKind("claude", custom)).toBe(true);
  expect(isClaudeKind("claude-glm", custom)).toBe(true);
  expect(isClaudeKind("claude-morph", custom)).toBe(true);
  expect(isClaudeKind("claude-custom", custom)).toBe(true);
  expect(isClaudeKind("claude-glm-morph", custom)).toBe(true);
  expect(isClaudeKind("gemini-neon", custom)).toBe(false);
  expect(isClaudeKind("penharness", custom)).toBe(false);
});

test("launchFor supports built-in antigravity, custom antigravity resume, and custom claude resume", async () => {
  const bin = join(home, "bin-agy");
  process.env.SHELL = loginShellWith(bin);
  program(bin, "agy");
  program(bin, "claude-glm-morph");
  program(bin, "codex");

  const nestedBin = join(home, "bin-agy-nested");
  mkdirSync(nestedBin, { recursive: true });
  program(nestedBin, "agy");
  const fullAgy = join(nestedBin, "agy");
  const fullMorph = join(bin, "claude-glm-morph");

  const f = join(home, "agy-kinds.json");
  writeFileSync(
    f,
    JSON.stringify({
      kinds: [
        { id: "gemini-neon", label: "Gemini Neon", command: [fullAgy, "--model", "gemini-4-neon-high"] },
        { id: "claude-glm-morph", label: "GLM + Morph", command: [fullMorph], kind: "claude-glm" },
        { id: "review", label: "Review", command: ["codex", "--profile", "x"] },
      ],
    }),
  );

  expect(await launchFor("antigravity", undefined, home, f)).toEqual({
    script: 'exec agy "$@"',
    args: ["agy"],
  });
  expect(await launchFor("antigravity", "uuid-1234", home, f)).toEqual({
    script: 'exec agy "$@"',
    args: ["agy", "--resume", "uuid-1234"],
  });
  expect(await launchFor("antigravity", undefined, home, f, undefined, { model: "gemini-4-neon-high" })).toEqual({
    script: 'exec agy "$@"',
    args: ["agy", "--model", "gemini-4-neon-high"],
  });
  expect(await launchFor("antigravity", "uuid-1234", home, f, undefined, { model: "gemini-4-neon-high" })).toEqual({
    script: 'exec agy "$@"',
    args: ["agy", "--resume", "uuid-1234"],
  });
  expect(await launchFor("gemini-neon", "uuid-5678", home, f)).toEqual({
    script: 'exec "$@"',
    args: ["blimp", fullAgy, "--model", "gemini-4-neon-high", "--resume", "uuid-5678"],
    env: {},
  });
  expect(await launchFor("claude-glm-morph", "uuid-9999", home, f)).toEqual({
    script: 'exec "$@"',
    args: ["blimp", fullMorph, "--resume", "uuid-9999"],
    env: {},
  });
  expect(await launchFor("review", "uuid-ignored", home, f)).toEqual({
    script: 'exec "$@"',
    args: ["blimp", "codex", "--profile", "x"],
    env: {},
  });

  // When agy is not in the login shell's PATH, built-in antigravity cannot start.
  process.env.SHELL = loginShellWith(join(home, "bin-no-agy"));
  program(join(home, "bin-no-agy"), "claude");
  await expect(launchFor("antigravity", undefined, home, kindsWith("no-agy-tool"))).rejects.toThrow("no kind of session called antigravity");
  rmSync(f);
});

test("harnessOf and pillFor derive harness and pill text across all kinds and models", () => {
  const custom: Custom[] = [
    { id: "claude-morph", label: "Claude on Morph", command: ["claude-morph"], env: {}, kind: "claude" },
    { id: "claude-glm-morph", label: "GLM + Morph", command: ["claude-glm-morph"], env: {}, kind: "claude-glm" },
    { id: "gemini-neon", label: "Gemini Neon", command: ["/Users/mbeato/.local/bin/agy", "--model", "gemini-4-neon-high"], env: {} },
    { id: "penharness", label: "PenHarness", command: ["penharness"], env: {} },
  ];

  expect(harnessOf("claude", custom)).toBe("claude");
  expect(harnessOf("claude-morph", custom)).toBe("claude");
  expect(harnessOf("claude-glm", custom)).toBe("glm");
  expect(harnessOf("claude-glm-morph", custom)).toBe("glm");
  expect(harnessOf("codex", custom)).toBe("codex");
  expect(harnessOf("codex-login", custom)).toBe("codex");
  expect(harnessOf("antigravity", custom)).toBe("antigravity");
  expect(harnessOf("gemini-neon", custom)).toBe("antigravity");
  expect(harnessOf("shell", custom)).toBe("shell");
  expect(harnessOf("run", custom)).toBe("run");
  expect(harnessOf("penharness", custom)).toBe("custom");

  expect(pillFor("claude", "claude-fable-4", custom)).toEqual({ harness: "claude", text: "Claude · Fable" });
  expect(pillFor("claude", undefined, custom)).toEqual({ harness: "claude", text: "Claude" });
  expect(pillFor("claude-morph", "claude-opus-5", custom)).toEqual({ harness: "claude", text: "Claude on Morph · Opus" });
  expect(pillFor("claude-morph", undefined, custom)).toEqual({ harness: "claude", text: "Claude on Morph" });

  expect(pillFor("claude-glm", "GLM-5.4", custom)).toEqual({ harness: "glm", text: "GLM 5.4" });
  expect(pillFor("claude-glm", undefined, custom)).toEqual({ harness: "glm", text: "GLM" });
  expect(pillFor("claude-glm", undefined, custom, "GLM-5.3")).toEqual({ harness: "glm", text: "GLM 5.3" });
  expect(pillFor("claude-glm-morph", undefined, custom)).toEqual({ harness: "glm", text: "GLM + Morph" });

  expect(pillFor("codex", undefined, custom)).toEqual({ harness: "codex", text: "Codex" });
  expect(pillFor("codex", "gpt-6.2-astra", custom)).toEqual({ harness: "codex", text: "Codex · GPT-6.2-Astra" });
  expect(pillFor("codex", "gpt-6.1-terra", custom)).toEqual({ harness: "codex", text: "Codex · GPT-6.1 Terra" });
  expect(pillFor("codex-login", undefined, custom)).toEqual({ harness: "codex", text: "Codex sign-in" });

  expect(pillFor("antigravity", "gemini-4-neon-high", custom)).toEqual({ harness: "antigravity", text: "AGY · Neon" });
  expect(pillFor("antigravity", undefined, custom)).toEqual({ harness: "antigravity", text: "AGY" });
  expect(pillFor("gemini-neon", undefined, custom)).toEqual({ harness: "antigravity", text: "AGY · Neon" });
  expect(pillFor("gemini-neon", "gemini-4-pro", custom)).toEqual({ harness: "antigravity", text: "AGY · Pro" });

  expect(pillFor("shell", undefined, custom)).toEqual({ harness: "shell", text: "Shell" });
  expect(pillFor("run", undefined, custom)).toEqual({ harness: "run", text: "Run" });
  expect(pillFor("penharness", undefined, custom)).toEqual({ harness: "custom", text: "PenHarness" });
  expect(pillFor("gone-from-file", undefined, custom)).toEqual({ harness: "custom", text: "gone-from-file" });
  expect(kindLabel("antigravity", custom)).toBe("Antigravity");
});
test("a custom kind may say it runs Claude Code as a built-in kind: its sessions are that kind, and a resume reaches its command", async () => {
  const bin = join(home, "bin-as");
  process.env.SHELL = loginShellWith(bin);
  program(bin, "as-glm");
  const f = join(home, "runs-as.json");
  const no = () => false;
  const mine = { id: "my-glm", label: "My GLM", command: ["as-glm", "--mcp-config", "/x.json"] };
  writeFileSync(f, JSON.stringify({ kinds: [mine] }));
  expect(readKindsFile(f).kinds[0].kind).toBeUndefined();
  expect(sessionKind("my-glm", f)).toBe("my-glm");
  expect((await launchFor("my-glm", undefined, home, f, no)).args).toEqual(["blimp", ...mine.command]);
  writeFileSync(f, JSON.stringify({ kinds: [{ ...mine, kind: "claude-glm" }] }));
  expect(readKindsFile(f).kinds[0].kind).toBe("claude-glm");
  // It is that kind everywhere, and still starts by its own command; a resume goes to it last, as to Claude Code.
  expect(sessionKind("my-glm", f)).toBe("claude-glm");
  expect(sessionKind("claude-glm", f)).toBe("claude-glm");
  expect(sessionKind("shell", f)).toBe("shell");
  expect((await launchFor("my-glm", undefined, home, f, no)).args).toEqual(["blimp", ...mine.command]);
  expect((await launchFor("my-glm", "abc", home, f, no)).args).toEqual(["blimp", ...mine.command, "--resume", "abc"]);
  // Anything else as the kind makes the file wrong, as a whole.
  for (const kind of ["shell", "codex", "Claude", "claude-glm-morph", "", 1, null]) {
    writeFileSync(f, JSON.stringify({ kinds: [{ ...mine, kind }] }));
    const bad = readKindsFile(f);
    expect(bad.kinds).toEqual([]);
    expect(bad.note).toContain('kind "my-glm" can run as only "claude", "claude-glm", or "antigravity"');
  }
  rmSync(f);
});

test("launchFor passes --model with --resume when overrideModelOnResume is true and honors claude-glm model override", async () => {
  const bin = join(home, "bin-override");
  process.env.SHELL = loginShellWith(bin);
  program(bin, "claude");
  program(bin, "agy");
  program(bin, "codex");
  program(bin, "claude-router");
    const customKinds = join(home, "override-kinds.json");
  writeFileSync(
    customKinds,
    JSON.stringify({
      kinds: [
        { id: "claude-router", label: "Router", command: ["claude-router"], kind: "claude" },
        { id: "claude-fixed-effort", label: "Router Fixed", command: ["claude-router", "--effort", "low"], kind: "claude" },
        { id: "agy-fast", label: "AGY Fast", command: ["agy", "--model", "gemini-4-carbon"] },
      ],
    }),
  );
  const zaiHome = mkdtempSync(join(tmpdir(), "blimp-zai-override-"));
  mkdirSync(join(zaiHome, ".config", "zai"), { recursive: true });
  writeFileSync(join(zaiHome, ".config", "zai", "key"), "zai-unit-key-0123456789");
  try {
    const claude = await launchFor("claude", "conv-1", home, customKinds, () => false, { model: "sonnet", effort: "high", overrideModelOnResume: true });
    expect(claude.args).toContain("--model");
    expect(claude.args).toContain("sonnet");
    expect(claude.args).toContain("--effort");
    expect(claude.args).toContain("high");
    expect(claude.args).toContain("--resume");
    expect(claude.args).toContain("conv-1");

    const claudeEffortOnly = await launchFor("claude", "conv-1", home, customKinds, () => false, { effort: "xhigh", overrideModelOnResume: true });
    expect(claudeEffortOnly.args).toEqual(["claude", "--mcp-config", mcpConfigPath(), "--effort", "xhigh", "--resume", "conv-1"]);

    // Without overrideModelOnResume, POST /sessions resume still ignores model & effort.
    const claudeNoOverride = await launchFor("claude", "conv-1", home, customKinds, () => false, { model: "sonnet", effort: "high" });
    expect(claudeNoOverride.args).toEqual(["claude", "--mcp-config", mcpConfigPath(), "--resume", "conv-1"]);

    const agy = await launchFor("antigravity", "agy-1", home, customKinds, () => false, { model: "gemini-4-neon", effort: "high", overrideModelOnResume: true });
    expect(agy.args).toEqual(["agy", "--model", "gemini-4-neon", "--effort", "high", "--resume", "agy-1"]);

    const agyNew = await launchFor("antigravity", undefined, home, customKinds, () => false, { model: "gemini-4-neon", effort: "medium" });
    expect(agyNew.args).toEqual(["agy", "--model", "gemini-4-neon", "--effort", "medium"]);

    const agyNoOverride = await launchFor("antigravity", "agy-1", home, customKinds, () => false, { model: "gemini-4-neon", effort: "high" });
    expect(agyNoOverride.args).toEqual(["agy", "--resume", "agy-1"]);

    const glm = await launchFor("claude-glm", "conv-1", zaiHome, customKinds, () => false, { model: "GLM-5.3-Flash", effort: "high", overrideModelOnResume: true });
    expect(glm.script).toContain("ANTHROPIC_MODEL='GLM-5.3-Flash'");
    expect(glm.args).not.toContain("--effort");
    expect(glm.args).toContain("--resume");
    expect(glm.args).toContain("conv-1");

    const customClaude = await launchFor("claude-router", "conv-1", home, customKinds, () => false, { model: "sonnet", effort: "high", overrideModelOnResume: true });
    expect(customClaude.args).toEqual(["blimp", "claude-router", "--model", "sonnet", "--effort", "high", "--resume", "conv-1"]);

    const customFixedEffort = await launchFor("claude-fixed-effort", "conv-1", home, customKinds, () => false, { effort: "max", overrideModelOnResume: true });
    expect(customFixedEffort.args).toEqual(["blimp", "claude-router", "--effort", "low", "--resume", "conv-1"]);

    const customAgySame = await launchFor("agy-fast", "agy-1", home, customKinds, () => false, { model: "gemini-4-carbon", effort: "xhigh", overrideModelOnResume: true });
    expect(customAgySame.args).toEqual(["blimp", "agy", "--model", "gemini-4-carbon", "--effort", "xhigh", "--resume", "agy-1"]);

    const codexNew = await launchFor("codex", undefined, home, customKinds, () => false, { model: "gpt-6.2-astra", effort: "ultra" });
    expect(codexNew.args.slice(-4)).toEqual(["-m", "gpt-6.2-astra", "-c", 'model_reasoning_effort="ultra"']);

    const codexResumeNoOverride = await launchFor("codex", "thread-1", home, customKinds, () => false, { model: "gpt-6.2-astra", effort: "high" });
    expect(codexResumeNoOverride.args.slice(-2)).toEqual(["resume", "thread-1"]);
    expect(codexResumeNoOverride.args).not.toContain("-m");

    const codexResumeOverride = await launchFor("codex", "thread-1", home, customKinds, () => false, {
      model: "gpt-6.2-astra",
      effort: "high",
      overrideModelOnResume: true,
    });
    expect(codexResumeOverride.args.slice(-6)).toEqual(["resume", "-m", "gpt-6.2-astra", "-c", 'model_reasoning_effort="high"', "thread-1"]);
  } finally {
    rmSync(zaiHome, { recursive: true, force: true });
    rmSync(customKinds, { force: true });
  }
});
