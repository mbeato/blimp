// The push watcher (src/push/watch.ts) on stand-ins: the session list, the clock, the Mac's last use, and Apple.

import { expect, test } from "bun:test";
import { eventsData, eventsMessage } from "../src/events";
import type { Sent } from "../src/push/apns";
import { ASK_SETTLE, HOLD } from "../src/push/rule";
import type { Creds, Device } from "../src/push/store";
import {
  type BotPushDeps,
  BotPushWatcher,
  lastActiveAt,
  markActive,
  type PushDeps,
  PushWatcher,
  type WatchedSession,
} from "../src/push/watch";
import type { BotPost } from "../src/schedules";

const T = 1_800_000_000_000;
const key: Creds = { key: "k", keyId: "ABC123DEFG", teamId: "1A2B3C4D5E" };
const phone: Device = { token: "a".repeat(64), env: "production", at: 0 };
const other: Device = { token: "b".repeat(64), env: "development", at: 0 };

function setup(o: { devices?: Device[]; creds?: Creds; answer?: Sent; reply?: (file: string) => Promise<string | undefined> } = {}) {
  const t = {
    list: [] as WatchedSession[],
    clock: T,
    active: 0,
    updated: undefined as number | undefined,
    texting: false as boolean,
    creds: "creds" in o ? o.creds : key,
    devices: o.devices ?? [phone],
    sent: [] as { device: Device; payload: any; collapseId: string }[],
    gone: [] as Device[],
    logs: [] as string[],
    reads: 0,
    replies: [] as string[],
  };
  const deps: PushDeps = {
    sessions: async () => {
      t.reads++;
      return t.list;
    },
    creds: () => t.creds,
    devices: () => t.devices,
    send: async (_c, device, payload, collapseId) => {
      t.sent.push({ device, payload, collapseId });
      return o.answer ?? { status: 200 };
    },
    assistantOn: () => true,
    texting: () => t.texting,
    gone: (d) => void t.gone.push(d),
    reply:
      o.reply ??
      (async (file) => {
        t.replies.push(file);
        return "All done.";
      }),
    now: () => t.clock,
    active: () => t.active,
    updated: () => t.updated,
    log: (l) => void t.logs.push(l),
  };
  return { t, w: new PushWatcher(deps) };
}
const s = (state: WatchedSession["state"], since: number, extra: object = {}) =>
  ({ name: "a", kind: "claude", title: "Fix it", dir: "/w/blimp", state, stateSince: since, ...extra }) as WatchedSession;
const waiting = (at: number) => s("waiting", at, { prompt: { kind: "other", answerable: false, at } });
// The watcher, after it has seen a session working (its first list counts as seen).
async function started(o: Parameters<typeof setup>[0] = {}) {
  const r = setup(o);
  r.t.list = [s("working", T - 5000)];
  await r.w.tick();
  return r;
}

test("with no phone, the session list isn't even read", async () => {
  const { t, w } = setup({ devices: [] });
  await w.tick();
  await w.tick();
  expect(t.reads).toBe(0);
  expect(t.logs).toEqual([]);
});

test("a phone but no key: said once in the log, and nothing read", async () => {
  const { t, w } = setup({ creds: undefined });
  await w.tick();
  await w.tick();
  expect(t.reads).toBe(0);
  expect(t.logs.length).toBe(1);
  expect(t.logs[0]).toContain("blimpd push-key");
});

test("a wait reaches every phone once, collapsed by session", async () => {
  const { t, w } = await started({ devices: [phone, other] });
  t.list = [waiting(T)];
  t.clock = T + 3000;
  await w.tick();
  expect(t.sent.map((x) => x.device)).toEqual([phone, other]);
  expect(t.sent[0].collapseId).toBe("a");
  expect(t.sent[0].payload.aps.alert.title).toBe("Fix it is waiting");
  t.clock = T + 4000;
  await w.tick();
  expect(t.sent.length).toBe(2);
});

test("while the Mac is in use, it waits until 2 minutes after the Mac's last use, and goes if still waiting", async () => {
  const { t, w } = await started();
  t.active = T;
  t.list = [waiting(T + 1000)];
  t.clock = T + 4000;
  await w.tick();
  t.clock = T + 119_000;
  await w.tick();
  expect(t.sent.length).toBe(0);
  t.clock = T + 120_000;
  await w.tick();
  expect(t.sent.length).toBe(1);
});

test("one answered on the Mac while it waited doesn't go", async () => {
  const { t, w } = await started();
  t.active = T;
  t.list = [waiting(T + 1000)];
  t.clock = T + 4000;
  await w.tick();
  t.list = [s("working", T + 60_000)];
  t.clock = T + 120_000;
  await w.tick();
  expect(t.sent.length).toBe(0);
});

test("a finish carries Claude's last reply, from its transcript", async () => {
  const { t, w } = setup();
  t.list = [s("working", T - 60_000, { transcript: "/t/a.jsonl" })];
  await w.tick();
  t.list = [s("done", T, { transcript: "/t/a.jsonl" })];
  t.clock = T + 1000;
  await w.tick();
  expect(t.replies).toEqual(["/t/a.jsonl"]);
  expect(t.sent[0].payload.aps.alert).toEqual({ title: "Fix it finished", body: "All done." });
});

test("a reply that can't be read still sends the finish, and the others ready with it", async () => {
  const { t, w } = setup({
    reply: async () => {
      throw new Error("ENOENT");
    },
  });
  t.list = [s("working", T - 60_000, { transcript: "/t/a.jsonl" }), s("working", T - 5000, { name: "b" })];
  await w.tick();
  t.list = [s("done", T, { transcript: "/t/a.jsonl" }), s("waiting", T, { name: "b", prompt: { kind: "other", answerable: false, at: T } })];
  t.clock = T + 3500;
  await w.tick();
  expect(t.sent.map((x) => x.collapseId).sort()).toEqual(["a", "b"]);
  expect(t.sent.find((x) => x.collapseId === "a")!.payload.aps.alert).toEqual({ title: "Fix it finished", body: "blimp" });
  expect(t.logs.join("\n")).toContain("last reply");
});

test("a phone Apple says is gone is removed", async () => {
  const { t, w } = await started({ answer: { status: 410, reason: "Unregistered" } });
  t.list = [waiting(T)];
  t.clock = T + 3000;
  await w.tick();
  expect(t.gone).toEqual([phone]);
  expect(t.logs.join("\n")).toContain("removed");
});

test("an empty list after sessions (a zmx list that failed) forgets nothing, so nothing is told again", async () => {
  const { t, w } = setup();
  t.list = [waiting(T - 10_000)];
  await w.tick();
  t.list = [];
  t.clock = T + 1000;
  await w.tick();
  t.list = [waiting(T - 10_000)];
  t.clock = T + 2000;
  await w.tick();
  expect(t.sent.length).toBe(0);
});

test("when the key comes back, what's there then counts as seen", async () => {
  const { t, w } = await started();
  t.creds = undefined;
  await w.tick();
  t.list = [waiting(T)];
  t.clock = T + 10_000;
  await w.tick();
  t.creds = key;
  await w.tick();
  t.clock = T + 11_000;
  await w.tick();
  expect(t.sent.length).toBe(0);
});

test("`active` on the events socket is when the Mac was last in use; other messages are still ignored", () => {
  const ws = { data: eventsData(), send() {} } as any;
  eventsMessage(ws, JSON.stringify({ type: "active" }));
  expect(Date.now() - lastActiveAt()).toBeLessThan(1000);
  expect(() => eventsMessage(ws, JSON.stringify({ type: "bogus" }))).not.toThrow();
  expect(ws.data.watches.size).toBe(0);
});

test("`active` from a socket opened with the phone's token doesn't count: only the Mac can say the Mac is in use", () => {
  markActive(1234);
  eventsMessage({ data: { ...eventsData(), phone: "x" }, send() {} } as any, JSON.stringify({ type: "active" }));
  expect(lastActiveAt()).toBe(1234);
  eventsMessage({ data: eventsData(), send() {} } as any, JSON.stringify({ type: "active" }));
  expect(lastActiveAt()).toBeGreaterThan(1234);
});

test("the assistant's short turn after a job update is told: the watcher passes when one was last typed", async () => {
  const a = (state: WatchedSession["state"], since: number) => ({ ...s(state, since), name: "assistant", assistant: true }) as WatchedSession;
  const { t, w } = setup();
  t.list = [a("working", T - 2000)];
  await w.tick();
  t.updated = T - 2500;
  t.clock = T + 1000;
  t.list = [a("done", T + 1000)];
  await w.tick();
  expect(t.sent.map((x) => x.collapseId)).toEqual(["assistant"]);
});

test("while texting is live, the assistant's question isn't pushed", async () => {
  const { t, w } = setup();
  t.list = [{ ...s("working", T - 60_000), name: "assistant", assistant: true } as WatchedSession];
  await w.tick();
  t.texting = true;
  t.clock = T + 1000 + ASK_SETTLE;
  t.list = [{ ...waiting(T + 1000), name: "assistant", assistant: true } as WatchedSession];
  await w.tick();
  expect(t.sent).toEqual([]);
});

test("PushWatcher resolves channelName for waiting channel coordinator", async () => {
  const sent: { device: Device; payload: any; collapseId: string }[] = [];
  let clock = T;
  const coordName = "coord-0123456789ab-ch_deadbeef";
  const baseCoord = {
    name: coordName,
    kind: "claude",
    title: coordName,
    dir: "/home/m/.blimp/coordinators/0123456789ab/ch_deadbeef",
    coordinator: { workspace: "/Users/m/repo", channelId: "ch_deadbeef" },
  };
  let list: WatchedSession[] = [{ ...baseCoord, state: "working", stateSince: T - 5000 } as WatchedSession];
  const w = new PushWatcher({
    sessions: async () => list,
    creds: () => key,
    devices: () => [phone],
    send: async (_c, device, payload, collapseId) => {
      sent.push({ device, payload, collapseId });
      return { status: 200 };
    },
    gone: () => {},
    reply: async () => undefined,
    channelName: (ws, chId) => (ws === "/Users/m/repo" && chId === "ch_deadbeef" ? "bugs" : undefined),
    now: () => clock,
    active: () => 0,
    updated: () => undefined,
    assistantOn: () => true,
    texting: () => false,
    log: () => {},
  });
  await w.tick();
  clock = T + ASK_SETTLE;
  list = [
    {
      ...baseCoord,
      state: "waiting",
      stateSince: T,
      prompt: {
        kind: "permission",
        tool: "Bash",
        summary: "Run tests",
        options: ["Yes", "No"],
        keys: ["1", "2"],
        answerable: true,
        at: T,
      },
    } as WatchedSession,
  ];
  await w.tick();
  expect(sent.length).toBe(1);
  expect(sent[0].collapseId).toBe(coordName);
  expect(sent[0].payload.aps.alert).toEqual({ title: "#bugs coordinator is waiting", body: "Run tests" });
  expect(sent[0].payload.workspace).toBe("/Users/m/repo");
  expect(sent[0].payload.channelId).toBe("ch_deadbeef");
  expect(sent[0].payload.yes).toEqual({ pick: 0, label: "Yes" });
});

function setupBot(o: { devices?: Device[]; creds?: Creds; answer?: Sent; channelName?: (ws: string, chId: string) => string | undefined } = {}) {
  const t = {
    posts: [] as BotPost[],
    clock: T,
    active: 0,
    creds: ("creds" in o ? o.creds : key) as Creds | undefined,
    devices: o.devices ?? [phone],
    sent: [] as { device: Device; payload: any; collapseId: string }[],
    gone: [] as Device[],
    logs: [] as string[],
    reads: 0,
  };
  const deps: BotPushDeps = {
    posts: () => {
      t.reads++;
      return t.posts;
    },
    creds: () => t.creds,
    devices: () => t.devices,
    send: async (_c, device, payload, collapseId) => {
      t.sent.push({ device, payload, collapseId });
      return o.answer ?? { status: 200 };
    },
    gone: (d) => void t.gone.push(d),
    channelName: o.channelName ?? ((_ws, chId) => (chId === "ch_deadbeef" ? "bugs" : undefined)),
    now: () => t.clock,
    active: () => t.active,
    log: (l) => void t.logs.push(l),
  };
  return { t, w: new BotPushWatcher(deps) };
}

const botPost = (id: string, status: BotPost["status"], extra: Partial<BotPost> = {}): BotPost => ({
  id,
  workspace: "/Users/m/repo",
  channelId: "ch_deadbeef",
  jobId: "job_11223344",
  jobName: "Nightly CI",
  actionKind: "shell",
  status,
  startedAt: T - 10_000,
  summary: "Check failed",
  ...(status === "attention" || status === "error" ? { unread: true as const } : {}),
  ...extra,
});

test("BotPushWatcher skips disk reads when there are no phones or no creds", async () => {
  const noPhones = setupBot({ devices: [] });
  noPhones.t.posts = [botPost("post_11111111", "error")];
  await noPhones.w.tick();
  expect(noPhones.t.reads).toBe(0);
  expect(noPhones.t.sent).toEqual([]);

  const noCreds = setupBot({ creds: undefined });
  noCreds.t.posts = [botPost("post_11111111", "error")];
  await noCreds.w.tick();
  expect(noCreds.t.reads).toBe(0);
  expect(noCreds.t.sent).toEqual([]);
});

test("BotPushWatcher seeds initial posts silently and ignores ok and running posts", async () => {
  const { t, w } = setupBot();
  t.posts = [botPost("post_00000001", "error"), botPost("post_00000002", "attention")];
  await w.tick();
  expect(t.sent).toEqual([]);

  t.clock += 1000;
  await w.tick();
  expect(t.sent).toEqual([]);

  // Newly arriving ok & running (even if unread somehow slipped in on mock) never push.
  t.clock += 1000;
  t.posts = [
    ...t.posts,
    botPost("post_00000003", "ok"),
    botPost("post_00000004", "running"),
    { ...botPost("post_00000005", "ok"), unread: true as const },
    { ...botPost("post_00000006", "running"), unread: true as const },
  ];
  await w.tick();
  expect(t.sent).toEqual([]);

  // running -> ok never pushes.
  t.clock += 1000;
  t.posts = t.posts.map((p) => (p.id === "post_00000004" ? { ...p, status: "ok", unread: undefined } : p));
  await w.tick();
  expect(t.sent).toEqual([]);
});

test("BotPushWatcher pushes newly arrived or running->error/attention unread posts to all devices", async () => {
  const { t, w } = setupBot({ devices: [phone, other] });
  t.posts = [botPost("post_00000001", "running")];
  await w.tick();
  expect(t.sent).toEqual([]);

  t.clock += 1000;
  t.posts = [
    botPost("post_00000001", "attention", { unread: true, summary: "2 flaky tests" }),
    botPost("post_00000002", "error", { unread: true, summary: "exit 1" }),
    botPost("post_00000003", "error", { unread: undefined }),
  ];
  await w.tick();
  expect(t.sent.length).toBe(4);
  expect(t.sent.map((x) => x.collapseId)).toEqual([
    "bot-post_00000001",
    "bot-post_00000001",
    "bot-post_00000002",
    "bot-post_00000002",
  ]);
  expect(t.sent[0].payload.aps.alert).toEqual({
    title: "Nightly CI needs a look",
    body: "repo · #bugs — 2 flaky tests",
  });
  expect(t.sent[2].payload.aps.alert).toEqual({
    title: "Nightly CI failed",
    body: "repo · #bugs — exit 1",
  });
  expect(t.sent[2].payload.kind).toBe("bot");
  expect(t.sent[2].payload.postId).toBe("post_00000002");

  // Subsequent ticks do not re-send.
  t.clock += 1000;
  await w.tick();
  expect(t.sent.length).toBe(4);
});

test("BotPushWatcher holds while Mac is active and drops if seen before hold expires", async () => {
  const { t, w } = setupBot();
  t.posts = [botPost("post_00000001", "running"), botPost("post_00000002", "running")];
  await w.tick();

  t.active = T;
  t.clock = T + 1000;
  t.posts = [
    botPost("post_00000001", "error", { unread: true }),
    botPost("post_00000002", "attention", { unread: true }),
  ];
  await w.tick();
  expect(t.sent).toEqual([]);

  // Before 2-minute hold expires: still held, repeated ticks deduplicate.
  t.clock = T + HOLD - 1;
  await w.tick();
  expect(t.sent).toEqual([]);

  // User views post_00000001 on Mac during the hold; post_00000002 stays unread.
  t.posts = [
    botPost("post_00000001", "error", { unread: undefined, seenAt: T + HOLD - 1 }),
    botPost("post_00000002", "attention", { unread: true }),
  ];
  t.clock = T + HOLD;
  await w.tick();
  expect(t.sent.length).toBe(1);
  expect(t.sent[0].payload.postId).toBe("post_00000002");
});

test("BotPushWatcher removes gone devices, clamps ASCII collapseId <= 64 bytes, and resets when creds drop", async () => {
  const { t, w } = setupBot({ answer: { status: 410, reason: "Unregistered" } });
  await w.tick();

  const weirdId = `post_🔥_${"x".repeat(80)}`;
  t.clock += 1000;
  t.posts = [botPost(weirdId, "error", { unread: true })];
  await w.tick();
  expect(t.gone).toEqual([phone]);
  expect(t.logs.join("\n")).toContain("removed");
  expect(Buffer.byteLength(t.sent[0].collapseId)).toBeLessThanOrEqual(64);
  expect(/^[\x20-\x7e]+$/.test(t.sent[0].collapseId)).toBe(true);

  // Creds disappear while an unread post is waiting/held, then return -> seeds silently.
  t.active = t.clock;
  t.clock += 1000;
  t.posts = [botPost("post_hold1", "error", { unread: true })];
  await w.tick();
  t.creds = undefined;
  await w.tick();
  t.creds = key;
  t.clock += HOLD + 5000;
  t.posts = [botPost("post_hold1", "error", { unread: true }), botPost("post_new1", "error", { unread: true })];
  await w.tick();
  expect(t.sent.length).toBe(1);
});
