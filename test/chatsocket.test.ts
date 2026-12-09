// The chat socket against a fake WebSocket, for what the server tests can't make happen.
import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatData, chatMessage, closeChat, openChat } from "../src/chatsocket";
import * as sessions from "../src/sessions";
import { zmxEnv, zmxPath } from "../src/sessions";

test("a chat socket that can't start closes with 1011 instead of taking blimpd down", async () => {
  // A zmx socket folder others can write: every zmx call refuses to run.
  const dir = mkdtempSync(join(tmpdir(), "blimp-zmx-"));
  chmodSync(dir, 0o777);
  const old = process.env.ZMX_DIR;
  process.env.ZMX_DIR = dir;
  try {
    let closed: { code: number; reason: string } | undefined;
    const ws: any = { data: chatData("blimpunit-chat"), send() {}, close: (code: number, reason: string) => (closed = { code, reason }) };
    await openChat(ws);
    expect(closed?.code).toBe(1011);
    await chatMessage(ws, JSON.stringify({ type: "interrupt", id: "i1" }));
  } finally {
    if (old === undefined) delete process.env.ZMX_DIR;
    else process.env.ZMX_DIR = old;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an Antigravity session with a sessionId is unreadable and never scans Claude transcripts", async () => {
  const zDir = mkdtempSync("/tmp/bz-chat-");
  chmodSync(zDir, 0o700);
  const root = mkdtempSync(join(tmpdir(), "blimp-chat-agy-"));
  const blimp = join(root, "blimp");
  const claude = join(root, "claude");
  const agy = join(root, "antigravity");
  const work = join(root, "work");
  mkdirSync(blimp, { recursive: true });
  mkdirSync(join(claude, "projects", "-tmp"), { recursive: true });
  mkdirSync(agy, { recursive: true });
  mkdirSync(work, { recursive: true });

  const sid = "11111111-1111-1111-1111-111111111111";
  const sid2 = "22222222-2222-2222-2222-222222222222";
  const name = `blimpunit-agy-${process.pid}`;
  // Leave sid absent from claude/projects (testing the empty-history + infinite tick-scan bug),
  // and place a real Claude transcript under sid2 to prove reset -> loadHistory never reads it either.
  writeFileSync(
    join(claude, "projects", "-tmp", `${sid2}.jsonl`),
    JSON.stringify({ type: "user", timestamp: new Date().toISOString(), message: { role: "user", content: "wrong transcript 2" } }) + "\n",
  );
  writeFileSync(join(blimp, "session-kinds.json"), JSON.stringify({ [name]: "antigravity" }));
  writeFileSync(join(blimp, "session-conversations.json"), JSON.stringify({ [name]: sid }));

  const prev = {
    ZMX_DIR: process.env.ZMX_DIR,
    BLIMPD_SOCKET: process.env.BLIMPD_SOCKET,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    ANTIGRAVITY_APP_DATA_DIR: process.env.ANTIGRAVITY_APP_DATA_DIR,
  };
  process.env.ZMX_DIR = zDir;
  process.env.BLIMPD_SOCKET = join(blimp, "blimpd.sock");
  process.env.CLAUDE_CONFIG_DIR = claude;
  process.env.ANTIGRAVITY_APP_DATA_DIR = agy;

  const transcriptSpy = spyOn(sessions, "transcriptPath");
  const readdirSpy = spyOn(fs, "readdirSync");
  const sent: any[] = [];
  let closed: { code: number; reason: string } | undefined;
  const ws: any = {
    data: chatData(name),
    send: (raw: string) => sent.push(JSON.parse(raw)),
    close: (code: number, reason: string) => (closed = { code, reason }),
  };

  try {
    Bun.spawnSync([zmxPath(), "attach", name, "cat"], { cwd: work, env: zmxEnv(), stdin: "ignore", stdout: "ignore", stderr: "ignore" });

    await openChat(ws);
    expect(closed).toBeUndefined();
    expect(ws.data.fresh).toBeFalsy();
    expect(sent).toEqual([{ type: "unreadable" }]);

    // Wait across tick() cycles (250 ms each, find() every 4th tick) to verify tick() does not scan Claude transcripts.
    await Bun.sleep(1150);
    expect(sent).toEqual([{ type: "unreadable" }]);

    // Input from phone is rejected rather than typed into an Antigravity session.
    await chatMessage(ws, JSON.stringify({ type: "input", id: "m1", text: "hi" }));
    expect(sent[sent.length - 1]).toEqual({ type: "error", id: "m1", error: "open this session on the Mac" });

    // Even if a hook assigns a new conversation id and triggers reset -> loadHistory(), it stays unreadable.
    mkdirSync(join(blimp, "status"), { recursive: true });
    writeFileSync(join(blimp, "status", `${name}.json`), JSON.stringify({ state: "working", at: Date.now() + 5000, sessionId: sid2 }));
    await Bun.sleep(1150);
    expect(sent).toContainEqual({ type: "reset" });
    expect(sent.filter((m) => m.type === "unreadable").length).toBeGreaterThanOrEqual(2);
    expect(sent.some((m) => m.type === "history" || m.type === "append")).toBe(false);

    expect(transcriptSpy).not.toHaveBeenCalled();
    expect(readdirSpy.mock.calls.some(([p]) => String(p).startsWith(claude))).toBe(false);
  } finally {
    await closeChat(ws);
    transcriptSpy.mockRestore();
    readdirSpy.mockRestore();
    Bun.spawnSync([zmxPath(), "kill", name, "--force"], { env: zmxEnv(), stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(zDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});
