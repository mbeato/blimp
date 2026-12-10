// The chat socket against a fake WebSocket, for what the server tests can't make happen.
import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

// A zmx session that looks like Claude to blimpd (its pid's file names a conversation), in folders of its own; the
// chat socket's live preview reads a stand-in screen. Gets the socket's data, what it sent, and the transcript.
async function previewSession(suffix: string, drafts: boolean, screen: () => string, run: (ws: any, sent: any[], transcript: string) => Promise<void>) {
  const zDir = mkdtempSync("/tmp/bz-draft-");
  chmodSync(zDir, 0o700);
  const root = mkdtempSync(join(tmpdir(), "blimp-chat-draft-"));
  const blimp = join(root, "blimp");
  const claude = join(root, "claude");
  mkdirSync(blimp, { recursive: true });
  mkdirSync(join(claude, "sessions"), { recursive: true });
  mkdirSync(join(claude, "projects", "p"), { recursive: true });
  const name = `blimpunit-${suffix}-${process.pid}`;
  const sid = crypto.randomUUID();
  const transcript = join(claude, "projects", "p", `${sid}.jsonl`);
  writeFileSync(transcript, JSON.stringify({ type: "user", uuid: "u1", timestamp: new Date().toISOString(), message: { role: "user", content: "How do tides work?" } }) + "\n");
  const prev = { ZMX_DIR: process.env.ZMX_DIR, BLIMPD_SOCKET: process.env.BLIMPD_SOCKET, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR };
  process.env.ZMX_DIR = zDir;
  process.env.BLIMPD_SOCKET = join(blimp, "blimpd.sock");
  process.env.CLAUDE_CONFIG_DIR = claude;
  const sent: any[] = [];
  const ws: any = { data: chatData(name, drafts), send: (raw: string) => sent.push(JSON.parse(raw)), close() {} };
  ws.data.screen = async () => screen();
  // As if a message was just typed: the screen is read without waiting for the status to say working.
  ws.data.hot = Date.now() + 60_000;
  try {
    Bun.spawnSync([zmxPath(), "attach", name, "cat"], { cwd: root, env: zmxEnv(), stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    const pid = /name=\S+\tpid=(\d+)/.exec(Bun.spawnSync([zmxPath(), "list"], { env: zmxEnv() }).stdout.toString())![1];
    writeFileSync(join(claude, "sessions", `${pid}.json`), JSON.stringify({ sessionId: sid, cwd: root, status: "idle" }));
    await openChat(ws);
    expect(sent[0]?.type).toBe("history");
    await run(ws, sent, transcript);
  } finally {
    await closeChat(ws);
    Bun.spawnSync([zmxPath(), "kill", name, "--force"], { env: zmxEnv(), stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(zDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
}

const until = async (ok: () => boolean, what: string, ms = 3000) => {
  for (const end = Date.now() + ms; !ok(); await Bun.sleep(25)) if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
};
const drafts = (sent: any[]) => sent.filter((m) => m.type === "draft");

test("with drafts on, the reply on the screen is sent once, and cleared once the transcript has it", async () => {
  const screen = readFileSync(join(import.meta.dir, "fixtures/draft/stream-start.txt"), "utf8");
  await previewSession("draft", true, () => screen, async (_ws, sent, transcript) => {
    await until(() => drafts(sent).length > 0, "a draft");
    expect(drafts(sent)).toEqual([
      { type: "draft", text: "How Ocean Tides Work\n\nAnyone who has spent a day at the beach has seen the sea creep up the sand, then slowly retreat. These rises and falls" },
    ]);
    // The same screen on the next ticks: nothing new.
    await Bun.sleep(600);
    expect(drafts(sent).length).toBe(1);
    // The reply lands, as Markdown: the screen still shows it, but it's logged now.
    const text = "# How Ocean Tides Work\n\nAnyone who has spent a day at the beach has seen the sea creep up the sand, then slowly retreat. These rises and falls are tides.";
    appendFileSync(transcript, JSON.stringify({ type: "assistant", uuid: "a1", timestamp: new Date().toISOString(), message: { content: [{ type: "text", text }] } }) + "\n");
    await until(() => drafts(sent).length === 2, "the draft to clear");
    expect(drafts(sent)[1]).toEqual({ type: "draft", text: "" });
    // Sent after the reply itself.
    expect(sent.findIndex((m) => m.type === "append")).toBeLessThan(sent.lastIndexOf(drafts(sent)[1]));
  });
});

test("with drafts off, the screen is never read and no draft is sent", async () => {
  let reads = 0;
  await previewSession("nodraft", false, () => (reads++, readFileSync(join(import.meta.dir, "fixtures/draft/stream-start.txt"), "utf8")), async (_ws, sent) => {
    await Bun.sleep(1100);
    expect(reads).toBe(0);
    expect(drafts(sent)).toEqual([]);
  });
});

const fixture = (f: string) => readFileSync(join(import.meta.dir, "fixtures/draft", f), "utf8");
const queuedFrames = (sent: any[]) => sent.filter((m) => m.type === "queued");

test("with drafts on, the queued messages on the screen are sent once, and [] once they are gone", async () => {
  let screen = fixture("queued.txt");
  await previewSession("queued", true, () => screen, async (_ws, sent) => {
    await until(() => queuedFrames(sent).length > 0, "a queued frame");
    await Bun.sleep(600);
    expect(queuedFrames(sent)).toEqual([{ type: "queued", messages: ["first queued message", "second one,\nwith two lines"] }]);
    screen = fixture("stream-start.txt");
    await until(() => queuedFrames(sent).length === 2, "the queue to clear");
    expect(queuedFrames(sent)[1]).toEqual({ type: "queued", messages: [] });
  });
});

// The typist's zmx client, a stand-in that keeps the keys it is given.
const fakeClient = (ws: any) => {
  const keys: string[] = [];
  Object.assign(ws.data.typist, { proc: { exitCode: null, terminal: { write: (k: string) => keys.push(k) }, kill() {} }, typed: true });
  return keys;
};

// The box after Up, with the queue's three lines in it, less one line per Ctrl+U typed (never fewer than `keep`).
const boxAfter = (keys: string[], keep = 0) => {
  const lines = ["❯ first queued message", "  second one,", "  with two lines"];
  const left = lines.slice(0, Math.max(keep, lines.length - keys.filter((k) => k === "\x15").length));
  const rule = "─".repeat(60);
  return [...fixture("box-text.txt").split("\n").slice(0, 6), "", rule, ...(left.length ? left : ["❯ "]), rule, "  ⏵⏵ esc to interrupt", ""].join("\n");
};

test("unqueue with nothing queued on the screen types nothing and says so", async () => {
  await previewSession("unq-none", true, () => fixture("stream-start.txt"), async (ws, sent) => {
    const keys = fakeClient(ws);
    await chatMessage(ws, JSON.stringify({ type: "unqueue", id: "u1" }));
    expect(keys).toEqual([]);
    expect(sent.at(-1)).toEqual({ type: "error", id: "u1", error: "nothing is queued any more" });
  });
});

test("unqueue presses Up, reads the box, empties it with Ctrl+U, and sends the text back", async () => {
  let keys: string[] = [];
  await previewSession("unq", true, () => (keys.includes("\x1b[A") ? boxAfter(keys) : fixture("queued.txt")), async (ws, sent) => {
    keys = fakeClient(ws);
    await chatMessage(ws, JSON.stringify({ type: "unqueue", id: "u2" }));
    expect(keys).toEqual(["\x1b[A", "\x15", "\x15", "\x15"]);
    expect(sent.slice(-2)).toEqual([
      { type: "unqueued", id: "u2", text: "first queued message\nsecond one,\nwith two lines" },
      { type: "ack", id: "u2" },
    ]);
  });
});

test("unqueue that can't empty the box sends the text back and says to open the terminal", async () => {
  let keys: string[] = [];
  await previewSession("unq-stuck", true, () => (keys.includes("\x1b[A") ? boxAfter(keys, 1) : fixture("queued.txt")), async (ws, sent) => {
    keys = fakeClient(ws);
    await chatMessage(ws, JSON.stringify({ type: "unqueue", id: "u3" }));
    // 2 × 3 lines + 4 presses, then no more.
    expect(keys).toEqual(["\x1b[A", ...Array(10).fill("\x15")]);
    expect(sent.slice(-2)).toEqual([
      { type: "unqueued", id: "u3", text: "first queued message\nsecond one,\nwith two lines" },
      { type: "error", id: "u3", error: "Claude's input box still holds the text. Open the terminal." },
    ]);
  });
});
