import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserMcpConfigPath, mcpConfig, mcpConfigPath } from "../src/browser/mcp";
import { installed, kindLabel, launchFor, listKinds, modelLabel, readKindsFile, sessionKind } from "../src/kinds";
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
  writeFileSync(f, JSON.stringify({ kinds: [{ id: "aider", label: "Aider", command: ["aider", "--yes"] }] }));
  expect(listKinds(new Set(), home, f).find((k) => k.id === "aider")).toEqual({ id: "aider", label: "Aider", available: false, note: "aider isn't installed" });
  expect(listKinds(new Set(["aider"]), home, f).find((k) => k.id === "aider")).toEqual({ id: "aider", label: "Aider", available: true });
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
    expect(bad.note).toContain('kind "my-glm" can run Claude Code only as "claude" or "claude-glm"');
  }
  rmSync(f);
});
