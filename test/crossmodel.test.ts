// End-to-end cross-model tests for V2: blimpd start --kind, blimpd send, blimpd read, and cross-model
// handoff across Claude Code, Codex, and Antigravity against a real isolated blimpd server.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { parseZmxList, zmxPath } from "../src/sessions";
import { projectFolderName } from "../src/folders";

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "blimp-crossmodel-")));
const sock = join(tmp, "blimpd.sock");
const fakeBin = join(tmp, "bin");
const claudeCfg = join(tmp, "claude");
const codexHome = join(tmp, "codex");
const agyHome = join(tmp, "antigravity");
const homeDir = realpathSync(mkdtempSync(join(homedir(), ".blimpcm-")));
const made: string[] = [];

mkdirSync(fakeBin, { recursive: true });
mkdirSync(claudeCfg, { recursive: true });
mkdirSync(join(codexHome, "sessions"), { recursive: true });
mkdirSync(join(agyHome, "brain"), { recursive: true });
writeFileSync(join(codexHome, "auth.json"), "{}");

// Minimal stand-in binaries that print their argv and dump all typed stdin to a file.
const writeFake = (name: string) => {
  const p = join(fakeBin, name);
  writeFileSync(
    p,
    `#!/bin/sh\necho "${name}-args:[$*]"\nlog="${tmp}/${name}-$ZMX_SESSION.in"\nexec cat >> "$log"\n`,
    { mode: 0o755 },
  );
  chmodSync(p, 0o755);
};
writeFake("claude");
writeFake("codex");
writeFake("agy");

const fakeShell = join(tmp, "fake-shell");
writeFileSync(
  fakeShell,
  `#!/bin/sh
[ "$1" = -l ] && shift
[ "$1" = -i ] && shift
[ "$1" = -c ] && shift && exec /bin/sh -c "$@"
exec cat
`,
  { mode: 0o755 },
);
chmodSync(fakeShell, 0o755);

const env: Record<string, string | undefined> = {
  ...process.env,
  SHELL: fakeShell,
  PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
  BLIMPD_SOCKET: sock,
  CLAUDE_CONFIG_DIR: claudeCfg,
  CODEX_HOME: codexHome,
  ANTIGRAVITY_APP_DATA_DIR: agyHome,
};
delete env.ZMX_SESSION;

const zmx = (...args: string[]) => Bun.spawnSync([zmxPath(), ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
const zmxNames = () => parseZmxList(zmx("list").stdout.toString()).map((s) => s.name);

async function until<T>(f: () => T | Promise<T>, what: string, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(25);
  }
}

let server: ReturnType<typeof Bun.spawn>;
let token = "";

const api = (path: string, init: RequestInit = {}) =>
  fetch(`http://blimpd${path}`, {
    ...init,
    unix: sock,
    headers: { Authorization: `Bearer ${token}`, ...(init.headers as any) },
  } as any);

async function cli(args: string[], extraEnv: Record<string, string> = {}) {
  const p = Bun.spawn([process.execPath, "src/main.ts", ...args], {
    cwd: join(import.meta.dir, ".."),
    env: { ...env, ...extraEnv },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out: out.trim(), err: err.trim() };
}

beforeAll(async () => {
  server = Bun.spawn([process.execPath, "src/main.ts", "serve"], {
    cwd: join(import.meta.dir, ".."),
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  await until(() => existsSync(sock) && existsSync(join(tmp, "token")), "blimpd socket and token");
  token = readFileSync(join(tmp, "token"), "utf8").trim();
});

afterAll(async () => {
  for (const name of made) zmx("kill", name);
  server?.kill();
  await server?.exited;
  rmSync(tmp, { recursive: true, force: true });
  rmSync(homeDir, { recursive: true, force: true });
});

describe("cross-model start, send, read, and handoff", () => {
  test("blimpd start --kind codex and --kind antigravity pass model, effort, and prompt", async () => {
    const rCodex = await cli(["start", homeDir, "--kind", "codex", "--model", "gpt-5.4", "--effort", "xhigh", "check", "the", "queue"]);
    expect(rCodex.code).toBe(0);
    const cxName = rCodex.out.match(/^started (\S+) in /)?.[1]!;
    expect(cxName).toBeTruthy();
    made.push(cxName);
    await until(() => zmx("history", cxName).stdout.toString().includes("codex-args:["), "codex args");
    const cxOut = zmx("history", cxName).stdout.toString().replace(/\r?\n/g, "");
    expect(cxOut).toContain("-m gpt-5.4");
    expect(cxOut).toContain('model_reasoning_effort="xhigh"');
    expect(cxOut).toContain("-- check the queue");

    // Dash-prefixed prompt to Codex is terminated with "--" (cannot inject CLI flags)
    const rFlag = await api("/sessions", {
      method: "POST",
      body: JSON.stringify({ dir: homeDir, kind: "codex", prompt: "- fix login" }),
      headers: { "Content-Type": "application/json" },
    });
    expect(rFlag.status).toBe(201);
    const flagName = ((await rFlag.json()) as { name: string }).name;
    made.push(flagName);
    await until(() => zmx("history", flagName).stdout.toString().includes("codex-args:["), "codex dash prompt args");
    expect(zmx("history", flagName).stdout.toString().replace(/\r?\n/g, "")).toContain("-- - fix login");

    const rAgy = await cli(["start", homeDir, "--kind", "antigravity", "--model", "gemini-4-neon", "--effort", "high", "audit", "auth"]);
    expect(rAgy.code).toBe(0);
    const agyName = rAgy.out.match(/^started (\S+) in /)?.[1]!;
    expect(agyName).toBeTruthy();
    made.push(agyName);
    await until(() => zmx("history", agyName).stdout.toString().includes("agy-args:["), "agy args");
    const agyOut = zmx("history", agyName).stdout.toString().replace(/\r?\n/g, "");
    expect(agyOut).toContain("--model gemini-4-neon --effort high --prompt-interactive=audit auth");

    // Cross-model blimpd send works to Codex and Antigravity sessions
    const sendCx = await cli(["send", cxName, "ping from claude"], { ZMX_SESSION: "claude-peer" });
    expect(sendCx).toMatchObject({ code: 0, out: `sent to ${cxName}` });
    await until(() => existsSync(join(tmp, `codex-${cxName}.in`)) && readFileSync(join(tmp, `codex-${cxName}.in`), "utf8").includes("ping from claude"), "codex received send");
    expect(readFileSync(join(tmp, `codex-${cxName}.in`), "utf8")).toContain("[from blimp session claude-peer; reply with: blimpd send claude-peer");

    const sendAgy = await cli(["send", agyName, "ping from codex"], { ZMX_SESSION: cxName });
    expect(sendAgy).toMatchObject({ code: 0, out: `sent to ${agyName}` });
    await until(() => existsSync(join(tmp, `agy-${agyName}.in`)) && readFileSync(join(tmp, `agy-${agyName}.in`), "utf8").includes("ping from codex"), "agy received send");

    // Bare shell session still refuses blimpd send cleanly
    const shRes = await api("/sessions", { method: "POST", body: JSON.stringify({ dir: homeDir, kind: "shell" }), headers: { "Content-Type": "application/json" } });
    const shName = ((await shRes.json()) as { name: string }).name;
    made.push(shName);
    const sendSh = await cli(["send", shName, "hello"]);
    expect(sendSh.code).toBe(1);
    expect(sendSh.err).toContain("has no agent conversation to send to");
  }, 20000);

  test("blimpd read parses Codex and Antigravity conversations via CLI and blimpd handoff targets another harness", async () => {
    // Prepare real Codex and Antigravity transcripts + live sessions
    const cxSid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const agySid = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const clSid = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

    const cxFile = join(codexHome, "sessions", `rollout-2026-12-12T10-00-00-${cxSid}.jsonl`);
    writeFileSync(
      cxFile,
      [
        JSON.stringify({ timestamp: "2026-12-12T10:00:00Z", type: "event_msg", payload: { type: "item_completed", item: { type: "UserMessage", content: [{ type: "text", text: "status?" }] } } }),
        JSON.stringify({ timestamp: "2026-12-12T10:00:02Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Codex ready." }] } }),
      ].join("\n") + "\n",
    );

    const agyLogDir = join(agyHome, "brain", agySid, ".system_generated", "logs");
    mkdirSync(agyLogDir, { recursive: true });
    writeFileSync(
      join(agyLogDir, "transcript.jsonl"),
      [
        JSON.stringify({ step_index: 1, type: "USER_INPUT", created_at: "2026-12-12T10:01:00Z", content: "<USER_REQUEST>\nplan v2\n</USER_REQUEST>" }),
        JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", created_at: "2026-12-12T10:01:05Z", content: "Antigravity ready." }),
      ].join("\n") + "\n",
    );

    const clProj = join(claudeCfg, "projects", projectFolderName(homeDir));
    mkdirSync(clProj, { recursive: true });
    const clFile = join(clProj, `${clSid}.jsonl`);
    writeFileSync(
      clFile,
      JSON.stringify({ type: "user", timestamp: "2026-12-12T10:02:00Z", message: { role: "user", content: "hi" } }) + "\n",
    );

    // Read by conversation UUID directly for both Codex and Antigravity
    const readCx = await cli(["read", cxSid]);
    expect(readCx).toMatchObject({ code: 0, out: "you: status?\n\ncodex: Codex ready." });
    const readAgy = await cli(["read", agySid]);
    expect(readAgy).toMatchObject({ code: 0, out: "you: plan v2\n\nantigravity: Antigravity ready." });

    // Start a Claude session, link its sessionId via hook status, then trigger cross-model handoff -> codex
    const rCl = await api("/sessions", {
      method: "POST",
      body: JSON.stringify({ dir: homeDir, kind: "claude" }),
      headers: { "Content-Type": "application/json" },
    });
    const clName = ((await rCl.json()) as { name: string }).name;
    made.push(clName);
    await until(() => zmxNames().includes(clName), "claude session");
    mkdirSync(join(tmp, "status"), { recursive: true });
    writeFileSync(join(tmp, "status", `${clName}.json`), JSON.stringify({ state: "done", at: Date.now() + 1000, sessionId: clSid, event: "Stop" }));

    // Refuses non-agent target kind, non-string model (400, not 500), and invalid effort levels cleanly
    const badHandoff = await cli(["handoff", clName, "--kind", "shell"]);
    expect(badHandoff.code).toBe(1);
    expect(badHandoff.err).toContain("can't hand off to shell");

    const badModel = await api(`/sessions/${encodeURIComponent(clName)}/handoff`, {
      method: "POST",
      body: JSON.stringify({ kind: "codex", model: 123 }),
      headers: { "Content-Type": "application/json" },
    });
    expect(badModel.status).toBe(400);

    const badCodexEffort = await api(`/sessions/${encodeURIComponent(clName)}/handoff`, {
      method: "POST",
      body: JSON.stringify({ kind: "codex", effort: "extreme" }),
      headers: { "Content-Type": "application/json" },
    });
    expect(badCodexEffort.status).toBe(400);
    expect(((await badCodexEffort.json()) as any).error).toBe("invalid effort level");

    const badClaudeEffort = await api(`/sessions/${encodeURIComponent(clName)}/handoff`, {
      method: "POST",
      body: JSON.stringify({ kind: "claude", effort: "ultra" }),
      headers: { "Content-Type": "application/json" },
    });
    expect(badClaudeEffort.status).toBe(400);
    expect(((await badClaudeEffort.json()) as any).error).toBe("effort must be low, medium, high, xhigh or max");

    const badGlmEffort = await api(`/sessions/${encodeURIComponent(clName)}/handoff`, {
      method: "POST",
      body: JSON.stringify({ kind: "claude-glm", effort: "high" }),
      headers: { "Content-Type": "application/json" },
    });
    expect(badGlmEffort.status).toBe(400);
    expect(((await badGlmEffort.json()) as any).error).toBe("only Claude Code, Antigravity or Codex takes an effort");

    // Refuses unsigned Codex target before prompting the parent session
    rmSync(join(codexHome, "auth.json"));
    try {
      const unsigned = await api(`/sessions/${encodeURIComponent(clName)}/handoff`, {
        method: "POST",
        body: JSON.stringify({ kind: "codex" }),
        headers: { "Content-Type": "application/json" },
      });
      expect(unsigned.status).toBe(400);
      expect(((await unsigned.json()) as any).error).toBe("Codex isn't signed in");
    } finally {
      writeFileSync(join(codexHome, "auth.json"), "{}");
    }

    // Cross-model handoff from Claude -> Codex succeeds and persists targetModel/targetEffort
    const okHandoff = await cli(["handoff", clName, "--kind", "codex", "--model", "gpt-5.4", "--effort", "high"]);
    expect(okHandoff).toMatchObject({ code: 0, out: `handoff started for ${clName} -> codex` });
    await until(
      () => existsSync(join(tmp, `claude-${clName}.in`)) && readFileSync(join(tmp, `claude-${clName}.in`), "utf8").includes("Write a handoff"),
      "claude received handoff request",
    );
    const sessions: any[] = await (await api("/sessions")).json();
    expect(sessions.find((s) => s.name === clName)?.handoff).toMatchObject({ state: "writing", targetKind: "codex" });
    const savedHandoffs = JSON.parse(readFileSync(join(tmp, "handoffs.json"), "utf8"));
    expect(savedHandoffs[clName]).toMatchObject({ kind: "codex", targetModel: "gpt-5.4", targetEffort: "high" });
    expect(savedHandoffs[clName].earlier).toBeUndefined();

    // Cross-model handoff FROM Antigravity (resolves agyTranscriptPath without s.transcript) -> Claude
    const rAgy = await api("/sessions", {
      method: "POST",
      body: JSON.stringify({ dir: homeDir, kind: "antigravity" }),
      headers: { "Content-Type": "application/json" },
    });
    const agyName = ((await rAgy.json()) as { name: string }).name;
    made.push(agyName);
    await until(() => zmxNames().includes(agyName), "agy session");
    writeFileSync(join(tmp, "status", `${agyName}.json`), JSON.stringify({ state: "done", at: Date.now() + 1000, sessionId: agySid, event: "Stop" }));
    const agyHandoff = await cli(["handoff", agyName, "--kind", "claude"]);
    expect(agyHandoff).toMatchObject({ code: 0, out: `handoff started for ${agyName} -> claude` });
    await until(
      () => existsSync(join(tmp, `agy-${agyName}.in`)) && readFileSync(join(tmp, `agy-${agyName}.in`), "utf8").includes("Write a handoff"),
      "agy received handoff request",
    );
  }, 20000);
});
