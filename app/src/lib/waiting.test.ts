import { expect, test } from "bun:test";
import type { BotPost, Session } from "./api";
import {
  BotPostWatcher,
  dispatchDesktopNotification,
  dispatchNotificationAction,
  registerNotificationClick,
  toMarkSeen,
  WaitWatcher,
  type BotPostFocus,
  type Focus,
} from "./waiting";

const s = (name: string, state: Session["state"]): Session => ({
  name,
  kind: "claude",
  pid: 1,
  clients: 0,
  created: 1,
  dir: "/home/u/proj",
  cmd: "claude",
  title: `Title ${name}`,
  status: "",
  state,
});

function setup(focus: Focus = { focused: false, viewing: [] }) {
  const calls: [string, string][] = [];
  const w = new WaitWatcher((t, b) => calls.push([t, b]), () => focus);
  return { w, calls, focus };
}

test("no notification on first load, even for sessions already waiting", () => {
  const { w, calls } = setup();
  w.update("srv", "/home/u", [s("a", "waiting"), s("b", "working")]);
  expect(calls).toEqual([]);
});

test("notifies when a session becomes waiting, once", () => {
  const { w, calls } = setup();
  w.update("srv", "/home/u", [s("a", "working")]);
  w.update("srv", "/home/u", [s("a", "waiting")]);
  w.update("srv", "/home/u", [s("a", "waiting")]);
  expect(calls).toEqual([["Title a is waiting for you", "~/proj"]]);
});

test("a new session that appears already waiting is announced", () => {
  const { w, calls } = setup();
  w.update("srv", "/home/u", []);
  w.update("srv", "/home/u", [s("n", "waiting")]);
  expect(calls).toHaveLength(1);
});

test("waiting again after working notifies again", () => {
  const { w, calls } = setup();
  w.update("srv", "/home/u", [s("a", "working")]);
  w.update("srv", "/home/u", [s("a", "waiting")]);
  w.update("srv", "/home/u", [s("a", "working")]);
  w.update("srv", "/home/u", [s("a", "waiting")]);
  expect(calls).toHaveLength(2);
});

test("silent when the focused window shows that session, in any split", () => {
  const { w, calls, focus } = setup({ focused: true, viewing: ["srv/c", "srv/a"] });
  w.update("srv", "/home/u", [s("a", "working"), s("b", "working")]);
  w.update("srv", "/home/u", [s("a", "waiting"), s("b", "waiting")]);
  expect(calls.map((c) => c[0])).toEqual(["Title b is waiting for you"]);
  // Same tab but the window is in the background: notify.
  focus.focused = false;
  w.update("srv", "/home/u", [s("a", "working")]);
  w.update("srv", "/home/u", [s("a", "waiting")]);
  expect(calls).toHaveLength(2);
});

test("servers are tracked separately", () => {
  const { w, calls } = setup({ focused: true, viewing: ["one/a"] });
  w.update("one", "/home/u", [s("a", "working")]);
  w.update("two", "/home/u", [s("a", "waiting")]); // first load of "two"
  expect(calls).toEqual([]);
  w.update("two", "/home/u", [s("a", "working")]);
  w.update("two", "/home/u", [s("a", "waiting")]);
  expect(calls).toHaveLength(1); // two/a is not the active tab
});

test("with more than one server saved, the notification says which server", () => {
  const { w, calls } = setup();
  w.update("max@box:2222", "/home/u", [s("a", "working")], "Lab");
  w.update("max@box:2222", "/home/u", [s("a", "waiting")], "Lab");
  expect(calls).toEqual([["Title a is waiting for you", "Lab · ~/proj"]]);
});

test("toMarkSeen: unread sessions on screen in a focused window, once until blimpd catches up", () => {
  const u = (name: string, id: string | undefined, unread: boolean): Session => ({ ...s(name, "done"), sessionId: id, unread });
  const list = [u("a", "c-a", true), u("b", "c-b", true), u("c", "c-c", false), u("d", undefined, true)];
  const viewing = ["srv/a", "srv/c", "srv/d"];
  const sent = new Map<string, number>();
  expect(toMarkSeen("srv", list, { focused: false, viewing }, sent, 0)).toEqual([]);
  expect(toMarkSeen("srv", list, { focused: true, viewing }, sent, 0)).toEqual(["c-a"]);
  expect(toMarkSeen("srv", list, { focused: true, viewing }, sent, 1000)).toEqual([]);
  expect(toMarkSeen("srv", list, { focused: true, viewing }, sent, 4000)).toEqual(["c-a"]);
  expect(toMarkSeen("other", list, { focused: true, viewing }, sent, 9000)).toEqual([]);
});

test("WaitWatcher formats waiting coordinator notification with workspace + channel name and wires click pick", () => {
  const calls: { title: string; body: string; session: string; onClick?: () => void }[] = [];
  const picked: [string, string][] = [];
  let focus: Focus = { focused: false, viewing: [] };
  const w = new WaitWatcher(
    (title, body, id, onClick) => calls.push({ title, body, session: id.session, onClick }),
    () => focus,
    (srv, name) => picked.push([srv, name]),
  );
  const channels = {
    workspaces: {
      "/home/u/repo": {
        channels: [{ id: "ch_bugs", name: "bugs", createdAt: 1 }],
        order: ["ch_bugs"],
      },
    },
    bindings: {},
  };
  const coord = (state: Session["state"]): Session => ({
    ...s("coord-abcdef123456-ch_bugs", state),
    dir: "/home/u/.blimp/coordinators/abcdef123456/ch_bugs",
    title: "coord-abcdef123456-ch_bugs",
    coordinator: { workspace: "/home/u/repo", channelId: "ch_bugs" },
  });

  w.update("srv", "/home/u", [coord("working")], "Lab", channels);
  w.update("srv", "/home/u", [coord("waiting")], "Lab", channels);
  expect(calls).toHaveLength(1);
  expect(calls[0].title).toBe("#bugs coordinator is waiting for you");
  expect(calls[0].body).toBe("Lab · repo · #bugs");
  expect(calls[0].body).not.toContain(".blimp/coordinators");

  calls[0].onClick?.();
  expect(picked).toEqual([["srv", "coord-abcdef123456-ch_bugs"]]);

  // Suppresses notification when focused on that channel's coordinator
  focus = { focused: true, viewing: ["srv/coord-abcdef123456-ch_bugs"] };
  w.update("srv", "/home/u", [coord("working")], undefined, channels);
  w.update("srv", "/home/u", [coord("waiting")], undefined, channels);
  expect(calls).toHaveLength(1);
});

test("Tauri notification action click registry bounds at 100 entries, allocates 31-bit ids, and dispatches once", async () => {
  const handlers = new Map<number, () => void>();
  const ids: number[] = [];
  let fired = 0;
  for (let i = 0; i < 105; i++) {
    const idx = i;
    const id = registerNotificationClick(() => {
      if (idx === 104) fired += 1;
    }, handlers);
    expect(id).toBeGreaterThan(0);
    expect(id).toBeLessThanOrEqual(0x7fff_ffff);
    ids.push(id);
  }
  expect(handlers.size).toBe(100);
  // Oldest 5 entries were pruned
  for (let i = 0; i < 5; i++) expect(handlers.has(ids[i])).toBe(false);

  const events: string[] = [];
  const sent: { id?: number; title: string; body: string }[] = [];
  await dispatchDesktopNotification(
    { title: "#bugs coordinator is waiting for you", body: "repo · #bugs", onClick: () => events.push("picked") },
    {
      isTauri: true,
      ensureListener: async () => {
        events.push("listener-ready");
      },
      sendTauri: (payload) => {
        events.push("sent");
        sent.push(payload);
      },
      createWebNotification: () => {
        throw new Error("should not call web notification in Tauri");
      },
      focusWebWindow: () => {},
      handlers,
    },
  );
  expect(events).toEqual(["listener-ready", "sent"]);
  expect(sent[0].id).toBeGreaterThan(0);
  expect(sent[0].id).toBeLessThanOrEqual(0x7fff_ffff);

  let focused = 0;
  expect(dispatchNotificationAction(sent[0].id, () => { focused += 1; }, handlers)).toBe(true);
  expect(focused).toBe(1);
  expect(events).toEqual(["listener-ready", "sent", "picked"]);
  // Second action for same notification id is a no-op
  expect(dispatchNotificationAction(sent[0].id, () => { focused += 1; }, handlers)).toBe(false);
  expect(focused).toBe(1);

  // Without onClick in Tauri: no listener registration, no id allocated
  const plainSent: { id?: number; title: string; body: string }[] = [];
  let listenerCalls = 0;
  await dispatchDesktopNotification(
    { title: "Job finished", body: "repo" },
    {
      isTauri: true,
      ensureListener: async () => {
        listenerCalls += 1;
      },
      sendTauri: (payload) => {
        plainSent.push(payload);
      },
      createWebNotification: () => {
        throw new Error("should not call web notification in Tauri");
      },
      focusWebWindow: () => {},
      handlers,
    },
  );
  expect(listenerCalls).toBe(0);
  expect(plainSent).toEqual([{ title: "Job finished", body: "repo" }]);
  expect(fired).toBe(0);
});

test("browser notification onclick focuses window, invokes onClick, and guards missing close()", async () => {
  const created: (Pick<Notification, "onclick"> & { close?: () => void })[] = [];
  let focused = 0;
  let picked = 0;
  await dispatchDesktopNotification(
    { title: "Wait", body: "repo · #bugs", onClick: () => { picked += 1; } },
    {
      isTauri: false,
      ensureListener: async () => {},
      sendTauri: () => {},
      createWebNotification: () => {
        const obj: Pick<Notification, "onclick"> & { close?: () => void } = { onclick: null };
        created.push(obj);
        return obj;
      },
      focusWebWindow: () => {
        focused += 1;
      },
    },
  );
  expect(created).toHaveLength(1);
  expect(typeof created[0].onclick).toBe("function");
  created[0].onclick?.call(created[0] as unknown as Notification, new Event("click"));
  expect(focused).toBe(1);
  expect(picked).toBe(1);
});

const mkBotPost = (overrides: Partial<BotPost> = {}): BotPost => ({
  id: "post_11111111",
  workspace: "/home/u/repo",
  channelId: "general",
  jobId: "job_11111111",
  jobName: "Nightly tests",
  actionKind: "shell",
  status: "ok",
  startedAt: 1000,
  endedAt: 2000,
  summary: "All good",
  ...overrides,
});

test("BotPostWatcher seeds first non-null snapshot without notifying, skips null, and notifies on new attention/error posts", () => {
  const calls: { title: string; body: string; id: { session: string; wait: string }; onClick?: () => void }[] = [];
  const picked: [string, string, string][] = [];
  let focus: BotPostFocus = { focused: false, viewingChannels: [] };
  const watcher = new BotPostWatcher(
    (title, body, id, onClick) => calls.push({ title, body, id, onClick }),
    () => focus,
    (srv, ws, ch) => picked.push([srv, ws, ch]),
  );

  const channels = {
    workspaces: {
      "/home/u/repo": { channels: [{ id: "ch_bugs", name: "bugs", createdAt: 1 }] },
    },
    bindings: {},
  };

  // Before first bot-posts frame (null): must not seed empty state!
  watcher.update("srv", "/home/u", null, undefined, channels);
  // First real snapshot already has an unread error from before launch -> seeded silently.
  const oldErr = mkBotPost({ id: "post_old", status: "error", unread: true, summary: "Old failure" });
  const running = mkBotPost({ id: "post_run", status: "running", channelId: "ch_bugs", jobName: "Audit", summary: "Running" });
  watcher.update("srv", "/home/u", [oldErr, running], undefined, channels);
  expect(calls).toEqual([]);

  // Ok post never notifies; running -> attention notifies once and wires onPickChannel
  const okPost = mkBotPost({ id: "post_ok", status: "ok", summary: "Clean" });
  const attnNow = mkBotPost({
    id: "post_run",
    status: "attention",
    unread: true,
    channelId: "ch_bugs",
    jobName: "Audit",
    summary: "Found 2 stale flags",
    endedAt: 3500,
  });
  watcher.update("srv", "/home/u", [oldErr, okPost, attnNow], undefined, channels);
  watcher.update("srv", "/home/u", [oldErr, okPost, attnNow], undefined, channels);
  expect(calls).toHaveLength(1);
  expect(calls[0].title).toBe("Audit needs a look");
  expect(calls[0].body).toBe("repo · #bugs — Found 2 stale flags");
  expect(calls[0].id).toEqual({ session: "srv/bot/post_run", wait: "srv/bot/post_run/3500" });

  calls[0].onClick?.();
  expect(picked).toEqual([["srv", "/home/u/repo", "ch_bugs"]]);

  // New failed post with multi-server name
  const newErr = mkBotPost({
    id: "post_new_err",
    status: "error",
    unread: true,
    jobName: "Build",
    summary: "exit 1",
    endedAt: 5000,
  });
  watcher.update("srv", "/home/u", [oldErr, okPost, attnNow, newErr], "Lab", channels);
  expect(calls).toHaveLength(2);
  expect(calls[1].title).toBe("Build failed");
  expect(calls[1].body).toBe("Lab · repo · #general — exit 1");

  // Seen error post (no unread) does not notify
  const seenErr = mkBotPost({ id: "post_seen_err", status: "error", summary: "Already read" });
  watcher.update("srv", "/home/u", [oldErr, okPost, attnNow, newErr, seenErr], "Lab", channels);
  expect(calls).toHaveLength(2);
});

test("BotPostWatcher suppresses notifications when focused on the post's channel via sameDir normalization", () => {
  const calls: string[] = [];
  let focus: BotPostFocus = { focused: true, viewingChannels: ["srv//tmp/repo/#ch_bugs"] };
  const watcher = new BotPostWatcher(
    (title) => calls.push(title),
    () => focus,
  );
  watcher.update("srv", "/home/u", []);

  // Post arrives on canonical /private/tmp/repo matching viewingChannels /tmp/repo/ while focused
  const suppressed = mkBotPost({
    id: "post_sup",
    workspace: "/private/tmp/repo",
    channelId: "ch_bugs",
    status: "error",
    unread: true,
    jobName: "Suppressed job",
  });
  watcher.update("srv", "/home/u", [suppressed]);
  expect(calls).toEqual([]);

  // Different channel while focused -> notifies
  const otherCh = mkBotPost({
    id: "post_other_ch",
    workspace: "/private/tmp/repo",
    channelId: "general",
    status: "error",
    unread: true,
    jobName: "Other channel job",
  });
  watcher.update("srv", "/home/u", [suppressed, otherCh]);
  expect(calls).toEqual(["Other channel job failed"]);

  // Window unfocused while on ch_bugs -> notifies for new failure
  focus = { focused: false, viewingChannels: ["srv//tmp/repo/#ch_bugs"] };
  const unfocused = mkBotPost({
    id: "post_unfocused",
    workspace: "/private/tmp/repo",
    channelId: "ch_bugs",
    status: "attention",
    unread: true,
    jobName: "Unfocused job",
  });
  watcher.update("srv", "/home/u", [suppressed, otherCh, unfocused]);
  expect(calls).toEqual(["Other channel job failed", "Unfocused job needs a look"]);
});

test("BotPostWatcher suppresses notifications when viewing a channel whose workspace path contains #", () => {
  const calls: string[] = [];
  const focus: BotPostFocus = { focused: true, viewingChannels: ["srv//tmp/c#/repo/#ch_bugs"] };
  const watcher = new BotPostWatcher(
    (title) => calls.push(title),
    () => focus,
  );
  watcher.update("srv", "/home/u", []);

  const suppressed = mkBotPost({
    id: "post_hash_sup",
    workspace: "/tmp/c#/repo",
    channelId: "ch_bugs",
    status: "error",
    unread: true,
    jobName: "C# build",
  });
  watcher.update("srv", "/home/u", [suppressed]);
  expect(calls).toEqual([]);

  const otherCh = mkBotPost({
    id: "post_hash_other",
    workspace: "/tmp/c#/repo",
    channelId: "general",
    status: "attention",
    unread: true,
    jobName: "C# lint",
  });
  watcher.update("srv", "/home/u", [suppressed, otherCh]);
  expect(calls).toEqual(["C# lint needs a look"]);
});
