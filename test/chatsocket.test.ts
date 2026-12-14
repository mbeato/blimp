// The chat socket against a fake WebSocket, for what the server tests can't make happen.
import { expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import * as fs from "node:fs";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chatData, chatMessage, chunkAppend, closeChat, fitHistory, MAX_FRAME_BYTES, openChat, subagentsCost } from "../src/chatsocket";
import * as chat from "../src/chat";
import { type ChatMessage, newScan } from "../src/chat";
import * as sessions from "../src/sessions";
import { zmxEnv, zmxPath } from "../src/sessions";
import { agyLog, logText } from "./fixtures/agy-log";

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

const until = async (ok: () => Promise<boolean> | boolean, what: string, ms = 3000) => {
  for (const end = Date.now() + ms; !(await ok()); await Bun.sleep(25)) if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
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

// An Antigravity session to blimpd (its kind is remembered as antigravity, its conversation id in the memo), running
// `cat` in a zmx session of its own, with agy's folder and Claude's in folders of their own. agy's log for the
// conversation starts with a prompt and a reply. Claude's transcripts are watched: none may be read.
// fresh: agy's hook hasn't named the conversation yet (a new session before its first prompt). trusted: the session's
// folder is in agy's trusted folders (settings.json), so agy isn't asking whether to trust it; false: only the folder
// above it and one inside it are.
type Agy = { ws: any; sent: any[]; name: string; sid: string; blimp: string; agy: string; pid: number; log: (sid: string) => string };
async function agySession(
  suffix: string,
  run: (a: Agy) => Promise<void>,
  o: { drafts?: boolean; screen?: () => string; fresh?: boolean; trusted?: boolean; cmd?: string[]; coordinator?: boolean } = {},
) {
  const zDir = mkdtempSync("/tmp/bz-agy-");
  chmodSync(zDir, 0o700);
  const root = realpathSync(mkdtempSync(join(tmpdir(), "blimp-chat-agy-")));
  const blimp = join(root, "blimp");
  const claude = join(root, "claude");
  const agy = join(root, "antigravity");
  const work = join(root, "work");
  for (const d of [blimp, join(claude, "projects", "-tmp"), agy, work]) mkdirSync(d, { recursive: true });
  const name = o.coordinator ? "coord-0123456789ab-general" : `blimpunit-agy${suffix}-${process.pid}`;
  const sid = crypto.randomUUID();
  const log = (id: string) => join(agy, "brain", id, ".system_generated", "logs", "transcript_full.jsonl");
  mkdirSync(join(agy, "brain", sid, ".system_generated", "logs"), { recursive: true });
  writeFileSync(log(sid), [agyStep(0, "USER_INPUT", { content: "<USER_REQUEST>\nHello there\n</USER_REQUEST>" }), agyStep(1, "PLANNER_RESPONSE", { content: "Hi." })].join(""));
  // A Claude transcript under the same id: it must not be what's read.
  writeFileSync(join(claude, "projects", "-tmp", `${sid}.jsonl`), JSON.stringify({ type: "user", uuid: "c1", timestamp: new Date().toISOString(), message: { role: "user", content: "wrong transcript" } }) + "\n");
  writeFileSync(join(blimp, "session-kinds.json"), JSON.stringify({ [name]: "antigravity" }));
  writeFileSync(join(blimp, "session-conversations.json"), JSON.stringify(o.fresh ? {} : { [name]: sid }));
  const trusted = o.trusted === false ? [root, join(work, "inside")] : [join(root, "elsewhere"), work];
  writeFileSync(join(agy, "settings.json"), JSON.stringify({ trustedWorkspaces: trusted }, null, 2));
  const keys = ["ZMX_DIR", "BLIMPD_SOCKET", "CLAUDE_CONFIG_DIR", "ANTIGRAVITY_APP_DATA_DIR"] as const;
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  Object.assign(process.env, { ZMX_DIR: zDir, BLIMPD_SOCKET: join(blimp, "blimpd.sock"), CLAUDE_CONFIG_DIR: claude, ANTIGRAVITY_APP_DATA_DIR: agy });
  const transcriptSpy = spyOn(sessions, "transcriptPath");
  const readdirSpy = spyOn(fs, "readdirSync");
  const sent: any[] = [];
  const ws: any = { data: chatData(name, o.drafts), send: (raw: string) => sent.push(JSON.parse(raw)), close() {} };
  if (o.screen) ws.data.screen = async () => o.screen!();
  try {
    Bun.spawnSync([zmxPath(), "attach", name, ...(o.cmd ?? ["cat"])], { cwd: work, env: zmxEnv(), stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    const pid = Number(/name=\S+\tpid=(\d+)/.exec(Bun.spawnSync([zmxPath(), "list"], { env: zmxEnv() }).stdout.toString())![1]);
    await run({ ws, sent, name, sid, blimp, agy, pid, log });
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
}

// One line of agy's log, as agy 1.5.28 writes it (made-up content).
const agyStep = (step: number, type: string, o: object = {}) =>
  JSON.stringify({ step_index: step, source: type === "USER_INPUT" ? "USER_EXPLICIT" : "MODEL", type, status: "DONE", created_at: "2026-12-01T10:00:00Z", ...o }) + "\n";

test("an Antigravity session's chat is agy's log: its history, then its new steps as they are logged", async () => {
  let reads = 0;
  await agySession(
    "log",
    async ({ ws, sent, sid, log }) => {
      ws.data.hot = Date.now() + 60_000; // as if a message was just typed: a Claude session's screen would be read now
      await openChat(ws);
      expect(sent).toEqual([
        {
          type: "history",
          messages: [
            { id: "s0", at: Date.parse("2026-12-01T10:00:00Z"), role: "user", text: "Hello there" },
            { id: "s1", at: Date.parse("2026-12-01T10:00:00Z"), role: "assistant", text: "Hi." },
          ],
        },
      ]);
      appendFileSync(log(sid), agyStep(2, "PLANNER_RESPONSE", { tool_calls: [{ name: "run_command", args: { CommandLine: "ls" } }] }));
      await until(() => sent.length === 2, "the call");
      appendFileSync(log(sid), agyStep(3, "GENERIC", { content: "Created At: x\nCommand exited with code 0." }));
      await until(() => sent.length === 3, "its result");
      expect(sent.slice(1).map((m) => [m.type, m.messages.map((x: any) => [x.id, x.summary, x.output])])).toEqual([
        ["append", [["s2c0", "Ran `ls`", undefined]]],
        ["append", [["s2c0", "Ran `ls`", "Command exited with code 0."]]],
      ]);
      // A screen with no reply being written: no draft, no queued.
      await Bun.sleep(300);
      expect(reads).toBeGreaterThan(0);
      expect(sent.some((m) => m.type === "draft" || m.type === "queued")).toBe(false);
    },
    { drafts: true, screen: () => (reads++, "") },
  );
});

const shot = (f: string) => readFileSync(join(import.meta.dir, "fixtures", "agydraft", f), "utf8");

test("an Antigravity session's reply being written and its queued messages come off agy's screen", async () => {
  let screen = shot("queued-one.txt");
  await agySession(
    "draft",
    async ({ ws, sent }) => {
      ws.data.hot = Date.now() + 60_000;
      await openChat(ws);
      await until(() => sent.some((m) => m.type === "draft") && sent.some((m) => m.type === "queued"), "a draft and a queued frame");
      expect(sent.filter((m) => m.type === "draft" || m.type === "queued")).toEqual([
        { type: "draft", text: "Bread rises because yeast eats the sugars in the dough." },
        { type: "queued", messages: ["Also say how long to knead it."] },
      ]);
      screen = shot("done.txt");
      await until(() => sent.filter((m) => m.type === "draft").length === 2 && sent.filter((m) => m.type === "queued").length === 2, "both to clear");
      expect(sent.slice(-2)).toEqual([
        { type: "draft", text: "" },
        { type: "queued", messages: [] },
      ]);
    },
    { drafts: true, screen: () => screen },
  );
});

test("a message to an Antigravity session is typed as one paste and Enter, its lines kept", async () => {
  await agySession("send", async ({ ws, sent }) => {
    await openChat(ws);
    const keys = fakeClient(ws);
    await chatMessage(ws, JSON.stringify({ type: "input", id: "m1", text: "first line\nsecond line" }));
    expect(keys).toEqual(["\x1b[200~first line\nsecond line\x1b[201~\r"]);
    expect(sent.at(-1)).toEqual({ type: "ack", id: "m1" });
  });
});

function startingCoordinator() {
  const data = chatData("coord-" + crypto.randomUUID());
  const sent: any[] = [];
  const ws: any = { data, send: (raw: string) => sent.push(JSON.parse(raw)) };
  data.session = { name: data.name, harness: "antigravity", state: "done", coordinator: { workspace: "/tmp", channelId: "general" } } as sessions.Session;
  data.fresh = true;
  data.find = async () => data.session;
  const keys = fakeClient(ws);
  const send = () => chatMessage(ws, JSON.stringify({ type: "input", id: "first", text: "hello" }));
  return { data, sent, keys, send };
}

test("a woken coordinator waits for agy's input box before typing or acknowledging, even on a duplicate send", async () => {
  await agySession("coordinator", async ({ ws, sent, name, blimp }) => {
    await openChat(ws);
    expect(ws.data.session.coordinator).toBeDefined();
    let reads = 0;
    ws.data.screen = async () => {
      reads++;
      return sessions.zmxOutput("history", name);
    };
    const input = JSON.stringify({ type: "input", id: "first", text: "hello" });
    const sends = Promise.all([chatMessage(ws, input), chatMessage(ws, input)]);
    await until(() => reads >= 2 || sent.length > 1, "the coordinator to wait for its prompt");
    expect(sent).toEqual([{ type: "history", messages: [] }]);
    expect(ws.data.typist.typed).toBe(false);
    writeFileSync(join(blimp, "ready"), "");
    await sends;
    expect(sent.slice(1)).toEqual([{ type: "ack", id: "first" }, { type: "ack", id: "first" }]);
    await until(async () => (await sessions.zmxOutput("history", name)).includes("received:hello"), "the first prompt");
    expect((await sessions.zmxOutput("history", name)).match(/received:hello/g)).toHaveLength(1);
  }, {
    coordinator: true,
    fresh: true,
    cmd: ["sh", "-c", `stty -echo; while [ ! -e ../blimp/ready ]; do sleep 0.02; done
      printf '───────────\n>\n───────────\n'
      while IFS= read -r line; do case "$line" in *hello*) echo received:hello;; esac; done`],
  });
});

test("a coordinator startup timeout types nothing and the same input can be retried", async () => {
  const { data, sent, keys, send } = startingCoordinator();
  const start = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(start);
  try {
    data.screen = async () => {
      clock.mockReturnValue(start + 60_000);
      return "";
    };
    await send();
  } finally {
    clock.mockRestore();
  }
  expect(keys).toEqual([]);
  expect(sent).toEqual([{ type: "error", id: "first", error: expect.stringContaining("not ready") }]);
  data.screen = async () => shot("done.txt");
  await send();
  expect(keys).toEqual(["\x1b[200~hello\x1b[201~\r"]);
  expect(sent.at(-1)).toEqual({ type: "ack", id: "first" });
});

test("a resumed coordinator checks again for questions before typing", async () => {
  const { data, sent, keys, send } = startingCoordinator();
  data.session!.sessionId = "resumed";
  data.screen = async () => {
    data.session = { ...data.session!, state: "waiting" };
    return shot("done.txt");
  };
  await send();
  expect(keys).toEqual([]);
  expect(sent.at(-1)).toEqual({ type: "error", id: "first", error: expect.stringContaining("asking") });
});

test("a new agy conversation with no log yet is an empty chat, then its steps once the log is written", async () => {
  await agySession("fresh", async ({ ws, sent, name, blimp, log }) => {
    await openChat(ws);
    // agy's hook names a new conversation, which has logged nothing yet.
    const sid2 = crypto.randomUUID();
    mkdirSync(join(blimp, "status"), { recursive: true });
    writeFileSync(join(blimp, "status", `${name}.json`), JSON.stringify({ state: "working", at: Date.now() + 5000, sessionId: sid2 }));
    await until(() => sent.some((m) => m.type === "reset"), "the reset", 3000);
    await until(() => sent.at(-1)?.type === "history", "the new history");
    expect(sent.at(-1)).toEqual({ type: "history", messages: [] });
    mkdirSync(join(log(sid2), ".."), { recursive: true });
    writeFileSync(log(sid2), agyStep(0, "USER_INPUT", { content: "<USER_REQUEST>\nNew start\n</USER_REQUEST>" }));
    await until(() => sent.at(-1)?.type === "append", "the first step", 3000);
    expect(sent.at(-1).messages.map((m: any) => m.text)).toEqual(["New start"]);
  });
});

test("while agy waits on an approval, a message is refused in its words and nothing is typed", async () => {
  await agySession("wait", async ({ ws, sent, sid, agy, pid }) => {
    // agy's own log says a command approval is on screen, and its conversation is RUNNING: the session waits.
    mkdirSync(join(agy, "log"), { recursive: true });
    writeFileSync(join(agy, "log", "cli-20261201_100000.log"), logText(agyLog.start(pid), agyLog.surfaceBash(5)));
    const db = new Database(join(agy, "conversation_summaries.db"));
    db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, workspace_uris TEXT, status TEXT, last_modified_time TEXT, parent_conversation_id TEXT DEFAULT '', nesting_depth INTEGER DEFAULT 0, killed INTEGER DEFAULT 0)");
    db.prepare("INSERT INTO conversation_summaries (conversation_id, title, preview, workspace_uris, status, last_modified_time) VALUES (?, '', '', '[]', 'CASCADE_RUN_STATUS_RUNNING', '2026-12-01 10:00:00.000+00:00')").run(sid);
    db.close();
    await openChat(ws);
    const keys = fakeClient(ws);
    await chatMessage(ws, JSON.stringify({ type: "input", id: "m1", text: "yes" }));
    expect(keys).toEqual([]);
    expect(sent.at(-1)).toEqual({ type: "error", id: "m1", error: "Antigravity is asking something. Answer it first." });
  });
});

test("a new agy session, before agy names its conversation, is an empty chat that takes its first message", async () => {
  await agySession(
    "first",
    async ({ ws, sent, name, sid, blimp }) => {
      await openChat(ws);
      expect(sent).toEqual([{ type: "history", messages: [] }]);
      const keys = fakeClient(ws);
      await chatMessage(ws, JSON.stringify({ type: "input", id: "m1", text: "Hello there" }));
      expect(keys).toEqual(["\x1b[200~Hello there\x1b[201~\r"]);
      expect(sent.at(-1)).toEqual({ type: "ack", id: "m1" });
      // agy's hook names the conversation (its log has the prompt and a reply): the chat shows it.
      mkdirSync(join(blimp, "status"), { recursive: true });
      writeFileSync(join(blimp, "status", `${name}.json`), JSON.stringify({ state: "working", at: Date.now() + 5000, sessionId: sid }));
      await until(() => sent.at(-1)?.type === "history" && sent.at(-1).messages.length > 0, "the conversation", 3000);
      expect(sent.slice(-2)).toEqual([
        { type: "reset" },
        {
          type: "history",
          messages: [
            { id: "s0", at: Date.parse("2026-12-01T10:00:00Z"), role: "user", text: "Hello there" },
            { id: "s1", at: Date.parse("2026-12-01T10:00:00Z"), role: "assistant", text: "Hi." },
          ],
        },
      ]);
    },
    { fresh: true },
  );
});

test("while agy asks whether to trust its folder, a message is refused in words that say so, and nothing is typed", async () => {
  await agySession(
    "trust",
    async ({ ws, sent }) => {
      await openChat(ws);
      expect(sent).toEqual([{ type: "history", messages: [] }]);
      const keys = fakeClient(ws);
      await chatMessage(ws, JSON.stringify({ type: "input", id: "m1", text: "Hello there" }));
      expect(keys).toEqual([]);
      expect(sent.at(-1)).toEqual({ type: "error", id: "m1", error: "Antigravity is asking whether to trust this folder. Answer it in the terminal." });
    },
    { fresh: true, trusted: false },
  );
});

test("Edit on an Antigravity session's queue: Up, its box read, emptied with Ctrl+U, the text sent back", async () => {
  let keys: string[] = [];
  // agy's box after Up, less one line per two Ctrl+U.
  const box = () => {
    const lines = ["First queued message.", "Second queued, its first line", "and its second line."];
    const left = lines.slice(0, Math.max(0, lines.length - Math.floor(keys.filter((k) => k === "\x15").length / 2)));
    const text = shot("box-text.txt").split("\n");
    const b1 = text.findIndex((l) => l.startsWith("─") && text[text.indexOf(l) + 1]?.startsWith("> First"));
    const rule = text[b1];
    return [...text.slice(0, b1), rule, ...(left.length ? left.map((l, i) => (i ? "  " : "> ") + l) : [">"]), rule, text.at(-2) ?? "", ""].join("\n");
  };
  await agySession(
    "unq",
    async ({ ws, sent }) => {
      await openChat(ws);
      keys = fakeClient(ws);
      await chatMessage(ws, JSON.stringify({ type: "unqueue", id: "u1" }));
      expect(keys[0]).toBe("\x1b[A");
      expect(keys.filter((k) => k === "\x15").length).toBe(6);
      expect(sent.slice(-2)).toEqual([
        { type: "unqueued", id: "u1", text: "First queued message.\nSecond queued, its first line\nand its second line." },
        { type: "ack", id: "u1" },
      ]);
    },
    { drafts: true, screen: () => (keys.includes("\x1b[A") ? box() : shot("queued-two.txt")) },
  );
});

const metaFrames = (sent: any[]) => sent.filter((m) => m.type === "meta");

test("subagentsCost incrementally sums priced subagent replies with multi-block dedupe", () => {
  const dir = mkdtempSync(join(tmpdir(), "blimp-subcost-"));
  try {
    const main = join(dir, "sess1.jsonl");
    const subDir = join(dir, "sess1", "subagents");
    mkdirSync(subDir, { recursive: true });
    const scan = newScan(dir);
    scan.prices = {};
    const state = new Map();

    // No subagent files yet -> undefined.
    expect(subagentsCost(main, scan, state)).toBeUndefined();

    // Non-agent file is ignored.
    writeFileSync(join(subDir, "other.jsonl"), JSON.stringify({ type: "assistant", message: { id: "x", model: "claude-opus-5-5", usage: { input_tokens: 1_000_000, output_tokens: 0 } } }) + "\n");
    expect(subagentsCost(main, scan, state)).toBeUndefined();

    // agent-a1 has two blocks for the same reply (deduped) -> claude-opus-5-5 input=4 $/M -> 1M * 4 = $4.
    const a1 = join(subDir, "agent-a1.jsonl");
    const r1 = JSON.stringify({
      type: "assistant",
      requestId: "req1",
      message: { id: "m1", model: "claude-opus-5-5", usage: { input_tokens: 1_000_000, output_tokens: 0 } },
    });
    writeFileSync(a1, r1 + "\n" + r1 + "\n");
    expect(subagentsCost(main, scan, state)).toBeCloseTo(4, 6);

    // Calling again with no new bytes keeps the exact sum without recounting or reopening the file.
    const openSpy = spyOn(fs, "openSync");
    try {
      expect(subagentsCost(main, scan, state)).toBeCloseTo(4, 6);
      expect(openSpy).not.toHaveBeenCalled();
    } finally {
      openSpy.mockRestore();
    }

    // Appending a new reply to agent-a1 and adding agent-a2 sums incrementally.
    // claude-sonnet-5-5: input=2 $/M -> 500k = $1.
    appendFileSync(
      a1,
      JSON.stringify({ type: "assistant", requestId: "req2", message: { id: "m2", model: "claude-sonnet-5-5", usage: { input_tokens: 500_000, output_tokens: 0 } } }) + "\n",
    );
    writeFileSync(
      join(subDir, "agent-a2.jsonl"),
      JSON.stringify({ type: "assistant", requestId: "req3", message: { id: "m3", model: "claude-sonnet-5-5", usage: { input_tokens: 250_000, output_tokens: 0 } } }) + "\n",
    );
    expect(subagentsCost(main, scan, state)).toBeCloseTo(4 + 1 + 0.5, 6);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("with drafts on, meta frames report effort and main + subagent cost after history and on changes; drafts off never sends meta", async () => {
  const pricedLine = (uuid: string, id: string, effort: string | undefined, inputTokens: number) =>
    JSON.stringify({
      type: "assistant",
      uuid,
      requestId: `req-${id}`,
      ...(effort && { effort }),
      timestamp: new Date().toISOString(),
      message: {
        role: "assistant",
        id,
        model: "claude-opus-5-5",
        content: [{ type: "text", text: `reply ${id}` }],
        usage: { input_tokens: inputTokens, output_tokens: 0 },
      },
    }) + "\n";

  // drafts = true: receives meta on updates from main and subagent transcripts, no duplicates when unchanged.
  await previewSession("meta-on", true, () => "", async (_ws, sent, transcript) => {
    expect(metaFrames(sent)).toEqual([]); // initial transcript only had a user prompt

    // Main transcript gets a reply with effort=high and 100k opus input tokens ($0.40).
    appendFileSync(transcript, pricedLine("a1", "m1", "high", 100_000));
    await until(() => metaFrames(sent).length === 1, "first meta frame");
    expect(metaFrames(sent)[0].effort).toBe("high");
    expect(metaFrames(sent)[0].cost).toBeCloseTo(0.4, 6);

    // Unchanged ticks do not emit another meta frame.
    await Bun.sleep(600);
    expect(metaFrames(sent)).toHaveLength(1);

    // Subagent transcript adds 50k opus input tokens ($0.20) -> total $0.60.
    const subDir = join(transcript.slice(0, -".jsonl".length), "subagents");
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(subDir, "agent-sub1.jsonl"), pricedLine("sa1", "sm1", undefined, 50_000));
    await until(() => metaFrames(sent).length === 2, "subagent cost meta frame");
    expect(metaFrames(sent)[1].effort).toBe("high");
    expect(metaFrames(sent)[1].cost).toBeCloseTo(0.6, 6);

    // Effort changes to max without cost change -> emits updated meta frame.
    appendFileSync(
      transcript,
      JSON.stringify({
        type: "assistant",
        uuid: "a2",
        effort: "max",
        timestamp: new Date().toISOString(),
        message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "ok" }] },
      }) + "\n",
    );
    await until(() => metaFrames(sent).length === 3, "effort change meta frame");
    expect(metaFrames(sent)[2].effort).toBe("max");
    expect(metaFrames(sent)[2].cost).toBeCloseTo(0.6, 6);
  });

  // drafts = false (phone): never sends meta frames even when effort & cost are logged.
  await previewSession("meta-off", false, () => "", async (_ws, sent, transcript) => {
    appendFileSync(transcript, pricedLine("a1", "m1", "high", 100_000));
    await until(() => sent.some((m) => m.type === "append"), "append on phone socket");
    await Bun.sleep(400);
    expect(metaFrames(sent)).toEqual([]);
  });
});

test("with drafts on, meta frame is sent right after history for both Claude and Antigravity sessions", async () => {
  await agySession(
    "meta",
    async ({ ws, sent, sid, log }) => {
      // Rewrite agy log with a priced PLANNER_RESPONSE + CHECKPOINT before opening the socket.
      writeFileSync(
        log(sid),
        [
          agyStep(0, "USER_INPUT", { content: "<USER_REQUEST>\nHi\n</USER_REQUEST>" }),
          // gemini-4-neon: input=3 $/M -> 100k = $0.30
          agyStep(1, "PLANNER_RESPONSE", { model: "gemini-4-neon-high", content: "Hello.", input_tokens: 100_000, output_tokens: 0, cache_read_tokens: 0 }),
          // CHECKPOINT inherits gemini-4-neon -> 50k = $0.15 -> total $0.45
          agyStep(2, "CHECKPOINT", { content: "compacted", input_tokens: 50_000, output_tokens: 0, cache_read_tokens: 0 }),
        ].join(""),
      );
      await openChat(ws);
      expect(sent[0]?.type).toBe("history");
      expect(sent[1]?.type).toBe("meta");
      expect(sent[1].effort).toBe("high");
      expect(sent[1].cost).toBeCloseTo(0.45, 6);
    },
    { drafts: true, screen: () => "" },
  );
});

test("! shell-mode input sends raw '!' then bracketed paste of the command; bare '!' and normal text keep 1-part paste", async () => {
  await previewSession("bang", false, () => "", async (ws, sent) => {
    const keys = fakeClient(ws);
    await chatMessage(ws, JSON.stringify({ type: "input", id: "b1", text: "!ls -la" }));
    expect(keys).toEqual(["!", "\x1b[200~ls -la\x1b[201~\r"]);
    expect(sent.at(-1)).toEqual({ type: "ack", id: "b1" });

    keys.length = 0;
    await chatMessage(ws, JSON.stringify({ type: "input", id: "b2", text: "!   git status" }));
    expect(keys).toEqual(["!", "\x1b[200~git status\x1b[201~\r"]);
    expect(sent.at(-1)).toEqual({ type: "ack", id: "b2" });

    keys.length = 0;
    await chatMessage(ws, JSON.stringify({ type: "input", id: "b3", text: "!" }));
    expect(keys).toEqual(["\x1b[200~!\x1b[201~\r"]);

    keys.length = 0;
    await chatMessage(ws, JSON.stringify({ type: "input", id: "b4", text: "!   " }));
    expect(keys).toEqual(["\x1b[200~!   \x1b[201~\r"]);

    keys.length = 0;
    await chatMessage(ws, JSON.stringify({ type: "input", id: "b5", text: "/compact" }));
    expect(keys).toEqual(["\x1b[200~/compact\x1b[201~\r"]);
  });

  // Antigravity session also uses 2-part '!' shell delivery
  await agySession("bang", async ({ ws, sent }) => {
    await openChat(ws);
    const keys = fakeClient(ws);
    await chatMessage(ws, JSON.stringify({ type: "input", id: "ab1", text: "!pwd" }));
    expect(keys).toEqual(["!", "\x1b[200~pwd\x1b[201~\r"]);
    expect(sent.at(-1)).toEqual({ type: "ack", id: "ab1" });
  });
});

test("an Antigravity session with a rendered folder trust prompt accepts answer in chat before sessionId exists", async () => {
  const trustText = [
    "Accessing workspace:",
    "",
    "/tmp/agy-trust-chat",
    "",
    "Do you trust the contents of this project?",
    "",
    "Antigravity CLI requires permission to read, edit, and execute files here.",
    "",
    "> Yes, I trust this folder",
    "  No, exit",
    "",
    "  ↑/↓ Navigate · enter Confirm",
  ].join("\n");
  await agySession(
    "trust-answer",
    async ({ ws, sent, name }) => {
      await until(async () => (await sessions.zmxOutput("history", name)).includes("enter Confirm"), "trust screen");
      await openChat(ws);
      expect(sent).toEqual([{ type: "history", messages: [] }]);
      expect(ws.data.session?.sessionId).toBeUndefined();
      expect(ws.data.session?.prompt?.kind).toBe("trust");

      const keys = fakeClient(ws);
      // While trust prompt is rendered on screen, input asks to answer first (not "in the terminal").
      await chatMessage(ws, JSON.stringify({ type: "input", id: "ti1", text: "hi" }));
      expect(keys).toEqual([]);
      expect(sent.at(-1)).toEqual({ type: "error", id: "ti1", error: "Antigravity is asking something. Answer it first." });

      // Answer passes even before sessionId exists.
      await chatMessage(
        ws,
        JSON.stringify({
          type: "answer",
          id: "ta1",
          at: ws.data.session.prompt.at,
          pick: 0,
          label: "Yes, I trust this folder",
        }),
      );
      expect(keys).toEqual(["\r"]);
      expect(sent.at(-1)).toEqual({ type: "ack", id: "ta1" });

      // Also verify the !d.session fallback path accepts answer and rejects input with Antigravity wording.
      const savedSession = ws.data.session;
      ws.data.session = undefined;
      ws.data.find = async () => savedSession;
      await chatMessage(ws, JSON.stringify({ type: "input", id: "ti2", text: "hi" }));
      expect(sent.at(-1)).toEqual({ type: "error", id: "ti2", error: "Antigravity is asking something. Answer it first." });
      await chatMessage(
        ws,
        JSON.stringify({
          type: "answer",
          id: "ta2",
          at: savedSession.prompt.at,
          pick: 0,
          label: "Yes, I trust this folder",
        }),
      );
      expect(sent.at(-1)).toEqual({ type: "ack", id: "ta2" });
      expect(keys).toEqual(["\r", "\r"]);
    },
    {
      fresh: true,
      trusted: false,
      cmd: [process.execPath, "-e", `process.stdout.write(${JSON.stringify(trustText + "\n")}); process.stdin.resume();`],
    },
  );
});

test("a Codex session accepts answer and interrupt on Hooks need review before sessionId exists, and refuses input while waiting", async () => {
  const hooksText = (cursor: 1 | 2) =>
    [
      "  Hooks need review",
      "  3 hooks are new or changed.",
      "  Hooks can run outside the sandbox after you trust them.",
      "",
      `${cursor === 1 ? "›" : " "} 1. Review hooks`,
      `${cursor === 2 ? "›" : " "} 2. Trust all and continue`,
      "  3. Continue without trusting (hooks won't run)",
      "",
      "  enter confirm · esc skip",
    ].join("\n");

  const zDir = mkdtempSync("/tmp/bz-cx-chat-");
  chmodSync(zDir, 0o700);
  const root = realpathSync(mkdtempSync(join(tmpdir(), "blimp-chat-codex-")));
  const blimp = join(root, "blimp");
  const claude = join(root, "claude");
  const codex = join(root, "codex");
  const work = join(root, "work");
  for (const d of [blimp, join(blimp, "status"), join(claude, "sessions"), codex, work]) mkdirSync(d, { recursive: true });
  const name = `blimpunit-cxchat-${process.pid}`;
  writeFileSync(join(blimp, "session-kinds.json"), JSON.stringify({ [name]: "codex" }));
  const keysLog = join(root, "keys.log");
  const ptyScript = join(root, "pty.ts");
  writeFileSync(
    ptyScript,
    `
import { appendFileSync } from "node:fs";
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
process.stdout.write(${JSON.stringify(hooksText(1) + "\n")});
process.stdin.on("data", (buf) => {
  const s = buf.toString("utf8");
  appendFileSync(${JSON.stringify(keysLog)}, s);
  if (s.includes("2")) process.stdout.write("\\x1b[2J\\x1b[H" + ${JSON.stringify(hooksText(2))} + "\\n");
});
setInterval(() => {}, 60_000);
`,
  );

  const prev = {
    ZMX_DIR: process.env.ZMX_DIR,
    BLIMPD_SOCKET: process.env.BLIMPD_SOCKET,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    CODEX_HOME: process.env.CODEX_HOME,
  };
  Object.assign(process.env, {
    ZMX_DIR: zDir,
    BLIMPD_SOCKET: join(blimp, "blimpd.sock"),
    CLAUDE_CONFIG_DIR: claude,
    CODEX_HOME: codex,
  });
  sessions.invalidateZmxListCache();

  const sent: any[] = [];
  const ws: any = { data: chatData(name), send: (raw: string) => sent.push(JSON.parse(raw)), close() {} };
  try {
    Bun.spawnSync([zmxPath(), "attach", name, process.execPath, ptyScript], {
      cwd: work,
      env: zmxEnv(),
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    await until(async () => (await sessions.zmxOutput("history", name)).includes("enter confirm"), "codex hooks screen");
    await openChat(ws);
    expect(sent).toEqual([{ type: "history", messages: [] }]);
    expect(ws.data.session?.sessionId).toBeUndefined();
    expect(ws.data.session?.prompt?.tool).toBe("CodexHooks");
    const promptAt = ws.data.session.prompt.at;

    // Input is refused while waiting on Hooks need review.
    await chatMessage(ws, JSON.stringify({ type: "input", id: "ci1", text: "hi" }));
    expect(sent.at(-1)).toEqual({ type: "error", id: "ci1", error: "Codex is asking something. Answer it first." });

    // Answer before sessionId exists drives 2-step digit -> cursor check -> Enter.
    await chatMessage(ws, JSON.stringify({ type: "answer", id: "ca1", at: promptAt, pick: 0, label: "Trust all and continue" }));
    expect(sent.at(-1)).toEqual({ type: "ack", id: "ca1" });
    await until(() => fs.existsSync(keysLog) && readFileSync(keysLog, "utf8").endsWith("\r"), "2 + Enter");
    expect(readFileSync(keysLog, "utf8")).toBe("2\r");

    // Also verify the !d.session fallback path allows Codex interrupt (Dismiss) when prompt is answerable.
    const savedSession = ws.data.session;
    ws.data.session = undefined;
    ws.data.find = async () => savedSession;
    await chatMessage(ws, JSON.stringify({ type: "input", id: "ci2", text: "hi" }));
    expect(sent.at(-1)).toEqual({ type: "error", id: "ci2", error: "Codex is asking something. Answer it first." });
    await chatMessage(ws, JSON.stringify({ type: "interrupt", id: "cd1", at: promptAt }));
    expect(sent.at(-1)).toEqual({ type: "ack", id: "cd1" });
    await until(() => readFileSync(keysLog, "utf8").endsWith("\x1b"), "Esc written");
  } finally {
    await closeChat(ws);
    Bun.spawnSync([zmxPath(), "kill", name, "--force"], { env: zmxEnv(), stdin: "ignore", stdout: "ignore", stderr: "ignore" });
    sessions.invalidateZmxListCache();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(zDir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("fitHistory keeps small histories untouched and slims oldest bulky tool bodies first to stay under the frame cap", () => {
  const small: ChatMessage[] = [
    { id: "u1", at: 1, role: "user", text: "hi" },
    { id: "a1", at: 2, role: "assistant", text: "hello" },
  ];
  expect(fitHistory(small)).toBe(small);

  const bigBody = "x".repeat(20_000);
  const msgs: ChatMessage[] = [];
  for (let i = 0; i < 60; i++) {
    msgs.push({
      id: `t${i}`,
      at: i + 1,
      role: "tool",
      name: "Bash",
      summary: `Ran cmd ${i}`,
      input: bigBody,
      output: bigBody,
    });
  }
  msgs.push({ id: "a-last", at: 100, role: "assistant", text: "All done." });
  expect(Buffer.byteLength(JSON.stringify({ type: "history", messages: msgs }))).toBeGreaterThan(1024 * 1024);

  const fitted = fitHistory(msgs, MAX_FRAME_BYTES);
  const bytes = Buffer.byteLength(JSON.stringify({ type: "history", messages: fitted }));
  expect(bytes).toBeLessThanOrEqual(MAX_FRAME_BYTES);
  // Every row is preserved; oldest tool outputs were slimmed while the newest tool calls stayed full-size.
  expect(fitted.length).toBe(msgs.length);
  expect((fitted[0] as Extract<ChatMessage, { role: "tool" }>).output).toEndWith("\n… (cut)");
  expect((fitted[fitted.length - 2] as Extract<ChatMessage, { role: "tool" }>).output).toBe(bigBody);
  expect(fitted.at(-1)).toEqual({ id: "a-last", at: 100, role: "assistant", text: "All done." });
});

test("fitHistory drops oldest messages and trims a single oversized emoji message cleanly when slimming isn't enough", () => {
  const msgs: ChatMessage[] = Array.from({ length: 10 }, (_, i) => ({
    id: `a${i}`,
    at: i + 1,
    role: "assistant" as const,
    text: `reply ${i}: ` + "a".repeat(2000),
  }));
  const fitted = fitHistory(msgs, 5000);
  expect(Buffer.byteLength(JSON.stringify({ type: "history", messages: fitted }))).toBeLessThanOrEqual(5000);
  expect(fitted.length).toBe(2);
  expect(fitted.map((m) => m.id)).toEqual(["a8", "a9"]);

  // Single message larger than the cap, filled with 4-byte emoji (2 UTF-16 code units each).
  const huge: ChatMessage[] = [{ id: "huge", at: 1, role: "assistant", text: "🚀".repeat(5000) }];
  const one = fitHistory(huge, 2000);
  expect(one.length).toBe(1);
  const raw = JSON.stringify({ type: "history", messages: one });
  expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(2000);
  const text = (one[0] as Extract<ChatMessage, { role: "assistant" }>).text;
  expect(text).toEndWith("\n… (cut)");
  // No lone UTF-16 surrogates left behind.
  expect(/[\ud800-\udfff]/.test(text.replace(/[\ud800-\udbff][\udc00-\udfff]/g, ""))).toBe(false);
});

test("chunkAppend splits oversized append bursts into bounded frames without dropping messages", () => {
  const msgs: ChatMessage[] = Array.from({ length: 6 }, (_, i) => ({
    id: `m${i}`,
    at: i + 1,
    role: "assistant" as const,
    text: "y".repeat(2000),
  }));
  const chunks = chunkAppend(msgs, 5000);
  expect(chunks.length).toBe(3);
  for (const chunk of chunks) {
    expect(Buffer.byteLength(JSON.stringify({ type: "append", messages: chunk }))).toBeLessThanOrEqual(5000);
  }
  expect(chunks.flat().map((m) => m.id)).toEqual(msgs.map((m) => m.id));

  // Single oversized message in append is trimmed to fit.
  const single = chunkAppend([{ id: "big", at: 1, role: "assistant", text: "z".repeat(10_000) }], 2000);
  expect(single.length).toBe(1);
  expect(Buffer.byteLength(JSON.stringify({ type: "append", messages: single[0] }))).toBeLessThanOrEqual(2000);
});

test("chat socket transitions from unreadable to empty history when a Claude trust prompt appears after open", async () => {
  const name = `blimpunit-trust-late-${process.pid}`;
  let current: any = {
    name,
    pid: 1,
    clients: 0,
    created: Math.floor(Date.now() / 1000),
    dir: "/tmp",
    cmd: "claude",
    kind: "claude",
    harness: "claude",
    chat: true,
    title: "(new session)",
    status: "",
    state: "unknown",
    unread: false,
  };
  const sent: any[] = [];
  const ws: any = { data: chatData(name), send: (raw: string) => sent.push(JSON.parse(raw)), close() {} };
  ws.data.find = async () => current;
  ws.data.threadsFile = join(tmpdir(), `no-threads-${process.pid}.json`);
  try {
    await openChat(ws);
    expect(sent).toEqual([{ type: "unreadable" }]);

    // Claude finishes drawing the folder trust screen after the socket already opened.
    current = {
      ...current,
      state: "waiting",
      prompt: { kind: "trust", folder: "/tmp", options: ["Yes, I trust this folder", "No, continue without these permissions"], answerable: true, at: Date.now() },
    };
    await until(() => sent.some((m) => m.type === "history"), "trust history transition");
    expect(sent).toEqual([{ type: "unreadable" }, { type: "history", messages: [] }]);

    // Subsequent ticks while still on the same trust prompt do not re-emit history.
    await Bun.sleep(1150);
    expect(sent.filter((m) => m.type === "history")).toHaveLength(1);
  } finally {
    await closeChat(ws);
  }
});

test("chat socket accepts input right after sessionId appears before tick updates d.session", async () => {
  const name = `blimpunit-trust-race-${process.pid}`;
  let current: any = {
    name,
    pid: 1,
    clients: 0,
    created: Math.floor(Date.now() / 1000),
    dir: "/tmp",
    cmd: "claude",
    kind: "claude",
    harness: "claude",
    chat: true,
    title: "(new session)",
    status: "",
    state: "waiting",
    unread: false,
    prompt: { kind: "trust", folder: "/tmp", options: ["Yes, I trust this folder", "No, exit"], answerable: true, at: Date.now() },
  };
  const sent: any[] = [];
  const ws: any = { data: chatData(name), send: (raw: string) => sent.push(JSON.parse(raw)), close() {} };
  ws.data.find = async () => current;
  ws.data.threadsFile = join(tmpdir(), `no-threads-race-${process.pid}.json`);
  const keys = fakeClient(ws);
  try {
    await openChat(ws);
    // Pause tick so d.session remains stale (no sessionId) when the client immediately sends input.
    clearInterval(ws.data.timer);
    ws.data.timer = undefined;
    expect(sent).toEqual([{ type: "history", messages: [] }]);

    // Claude finishes trusting and publishes its sessionId; client sends before slowTick runs.
    current = { ...current, state: "done", prompt: undefined, sessionId: `sid-${process.pid}` };
    await chatMessage(ws, JSON.stringify({ type: "input", id: "after-trust-1", text: "what up" }));

    expect(keys).toEqual(["\x1b[200~what up\x1b[201~\r"]);
    expect(sent.at(-1)).toEqual({ type: "ack", id: "after-trust-1" });
    expect(sent.some((m) => m.type === "error")).toBe(false);
    expect(ws.data.session?.sessionId).toBe(`sid-${process.pid}`);
    expect(ws.data.fresh).toBe(true);
  } finally {
    await closeChat(ws);
  }
});

test("concurrent inputs during !served -> served promotion send history once before either ack and keep order", async () => {
  const name = `blimpunit-trust-concurrent-${process.pid}`;
  let current: any = {
    name,
    pid: 1,
    clients: 0,
    created: Math.floor(Date.now() / 1000),
    dir: "/tmp",
    cmd: "claude",
    kind: "claude",
    harness: "claude",
    chat: true,
    title: "(new session)",
    status: "",
    state: "waiting",
    unread: false,
    prompt: { kind: "trust", folder: "/tmp", options: ["Yes, I trust this folder", "No, exit"], answerable: true, at: Date.now() },
  };
  const sent: any[] = [];
  const ws: any = { data: chatData(name), send: (raw: string) => sent.push(JSON.parse(raw)), close() {} };
  let findCalls = 0;
  ws.data.find = async () => {
    findCalls++;
    // Yield so a second concurrent chatMessage arrives mid-promotion.
    await Bun.sleep(25);
    return current;
  };
  ws.data.threadsFile = join(tmpdir(), `no-threads-concurrent-${process.pid}.json`);
  const keys = fakeClient(ws);
  try {
    await openChat(ws);
    clearInterval(ws.data.timer);
    ws.data.timer = undefined;
    expect(sent).toEqual([{ type: "history", messages: [] }]);
    findCalls = 0;

    current = { ...current, state: "done", prompt: undefined, sessionId: `sid-conc-${process.pid}` };
    await Promise.all([
      chatMessage(ws, JSON.stringify({ type: "input", id: "c1", text: "first" })),
      chatMessage(ws, JSON.stringify({ type: "input", id: "c2", text: "second" })),
    ]);

    expect(keys).toEqual(["\x1b[200~first\x1b[201~\r", "\x1b[200~second\x1b[201~\r"]);
    // Promotion ran once and emitted history BEFORE both acks.
    expect(sent).toEqual([
      { type: "history", messages: [] },
      { type: "history", messages: [] },
      { type: "ack", id: "c1" },
      { type: "ack", id: "c2" },
    ]);
    // 1 find() for promotion + 2 finds inside typed() check = 3 (not 2 concurrent promotions).
    expect(findCalls).toBe(3);
  } finally {
    await closeChat(ws);
  }
});

test("handle waits for an in-flight tick-triggered loadHistory before proceeding or emitting ack", async () => {
  const root = mkdtempSync(join(tmpdir(), "blimp-chat-loading-"));
  const claude = join(root, "claude");
  const proj = join(claude, "projects", "-tmp");
  mkdirSync(proj, { recursive: true });
  const sid1 = crypto.randomUUID();
  const sid2 = crypto.randomUUID();
  const t1 = join(proj, `${sid1}.jsonl`);
  const t2 = join(proj, `${sid2}.jsonl`);
  writeFileSync(t1, JSON.stringify({ type: "user", uuid: "u1", timestamp: "2026-12-13T01:00:00.000Z", message: { role: "user", content: "first conv" } }) + "\n");
  writeFileSync(t2, JSON.stringify({ type: "user", uuid: "u2", timestamp: "2026-12-13T02:00:00.000Z", message: { role: "user", content: "second conv" } }) + "\n");

  const prevClaude = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = claude;

  const name = `blimpunit-loading-race-${process.pid}`;
  let current: any = {
    name,
    pid: 1,
    clients: 0,
    created: Math.floor(Date.now() / 1000),
    dir: "/tmp",
    cmd: "claude",
    kind: "claude",
    harness: "claude",
    chat: true,
    sessionId: sid1,
    title: "Test",
    status: "idle",
    state: "done",
    unread: false,
  };
  const sent: any[] = [];
  const ws: any = { data: chatData(name), send: (raw: string) => sent.push(JSON.parse(raw)), close() {} };
  ws.data.find = async () => current;
  ws.data.threadsFile = join(root, "no-threads.json");
  const keys = fakeClient(ws);

  const origReadLast = chat.readLast;
  let enteredSecondLoad = false;
  let releaseSecondLoad!: () => void;
  const secondLoadGate = new Promise<void>((res) => (releaseSecondLoad = res));
  const readSpy = spyOn(chat, "readLast").mockImplementation(async (file, scan, n, chunk, gone) => {
    if (file === t2) {
      enteredSecondLoad = true;
      await secondLoadGate;
    }
    return origReadLast(file, scan, n, chunk, gone);
  });

  try {
    await openChat(ws);
    expect(sent.map((m) => m.type)).toEqual(["history"]);

    // Session switches to sid2; next slowTick calls loadHistory(ws), suspending in readLast(t2).
    current = { ...current, sessionId: sid2 };
    await until(() => enteredSecondLoad, "tick-triggered loadHistory suspended in readLast");
    expect(ws.data.loading).toBeDefined();
    expect(sent.map((m) => m.type)).toEqual(["history", "reset"]);

    // Send input while loadHistory(ws) is in flight; handle() must wait rather than erroring or acking early.
    const msgPromise = chatMessage(ws, JSON.stringify({ type: "input", id: "in-flight-1", text: "after switch" }));
    await Bun.sleep(40);
    expect(keys).toEqual([]);
    expect(sent.some((m) => m.type === "ack" || m.type === "error")).toBe(false);

    releaseSecondLoad();
    await msgPromise;

    expect(ws.data.loading).toBeUndefined();
    expect(keys).toEqual(["\x1b[200~after switch\x1b[201~\r"]);
    expect(sent.map((m) => m.type)).toEqual(["history", "reset", "history", "ack"]);
    expect(sent[2].messages.map((m: any) => m.text)).toEqual(["second conv"]);
    expect(sent[3]).toEqual({ type: "ack", id: "in-flight-1" });
  } finally {
    releaseSecondLoad?.();
    readSpy.mockRestore();
    await closeChat(ws);
    if (prevClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevClaude;
    rmSync(root, { recursive: true, force: true });
  }
});

test("focus frames pause screen polling while hidden and flush immediately when focused again", async () => {
  const root = mkdtempSync(join(tmpdir(), "blimp-focus-"));
  const claude = join(root, "claude");
  const prevClaude = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = claude;

  const sid = "33333333-3333-4333-8333-333333333333";
  const proj = join(claude, "projects", "p");
  mkdirSync(proj, { recursive: true });
  const tFile = join(proj, `${sid}.jsonl`);
  writeFileSync(
    tFile,
    JSON.stringify({ type: "user", uuid: "u1", timestamp: "2026-12-14T00:00:00Z", message: { role: "user", content: "hello" } }) + "\n",
  );

  const name = `blimpunit-focus-${process.pid}`;
  let screenCalls = 0;
  let screenText = "";
  const sent: any[] = [];
  const ws: any = { data: chatData(name, true), send: (raw: string) => sent.push(JSON.parse(raw)), close() {} };
  ws.data.find = async () => ({
    name,
    pid: 1,
    clients: 0,
    created: 1,
    dir: "/tmp/p",
    cmd: "claude",
    kind: "claude",
    harness: "claude",
    chat: true,
    sessionId: sid,
    title: "Focus test",
    status: "working",
    state: "working",
    unread: false,
  });
  ws.data.threadsFile = join(root, "no-threads.json");
  ws.data.screen = async () => {
    screenCalls++;
    return screenText;
  };

  try {
    await openChat(ws);
    expect(sent.map((m) => m.type)).toEqual(["history"]);

    // Mark socket unfocused: subsequent ticks must not poll the terminal screen.
    await chatMessage(ws, JSON.stringify({ type: "focus", active: false }));
    const callsWhileHiddenStart = screenCalls;
    await Bun.sleep(600);
    expect(screenCalls).toBe(callsWhileHiddenStart);

    // Re-focusing immediately triggers a tick and sends the screen draft without waiting for the next interval.
    screenText = fixture("stream-start.txt");
    await chatMessage(ws, JSON.stringify({ type: "focus", active: true }));
    await until(() => sent.some((m) => m.type === "draft" && m.text.includes("How Ocean Tides Work")), "draft flushed on focus");
    expect(screenCalls).toBeGreaterThan(callsWhileHiddenStart);
  } finally {
    await closeChat(ws);
    if (prevClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevClaude;
    rmSync(root, { recursive: true, force: true });
  }
});
