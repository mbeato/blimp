import { expect, test } from "bun:test";
import { ApiError, type ActivityConversation, type BotPost, type Note, type Session } from "./api";
import {
  botPostLabel,
  buildHomeActivity,
  buildHomeWorkspaces,
  fetchServerActivity,
  home,
  limitWords,
  workspaceDisplayName,
  type HomeServer,
} from "./home";
import { homeTab, type Tab } from "./tabs";

const s = (name: string, extra: Partial<Session> = {}): Session => ({
  name,
  kind: "claude",
  pid: 1,
  clients: 0,
  created: 1,
  dir: "/home/max/blimp",
  cmd: "claude",
  sessionId: name + "-id",
  title: name.toUpperCase(),
  status: "idle",
  state: "done",
  updatedAt: 1000,
  ...extra,
});
const note = (status: Note["status"], text: string): Note => ({ status, text, at: 1 });
const server = (sessions: Session[], extra: Partial<HomeServer> = {}): HomeServer => ({ key: "max@box", name: "box", home: "/home/max", status: "connected", sessions, ...extra });
const ids = (l: { name: string }[]) => l.map((x) => x.name);
const NOW = new Date(2026, 11, 10, 12, 0).getTime();

test("needs you: a session that waits, with what it asks, else its note; one done with a question in its note", () => {
  const r = home(
    [
      server([
        s("perm", { state: "waiting", stateSince: 100, prompt: { kind: "permission", summary: "Bash: git push" }, note: note("done", "old") }),
        s("bare", { state: "waiting", stateSince: 200, prompt: { kind: "other" }, note: note("done", "release it?") }),
        s("asks", { stateSince: 300, note: note("question", "ship v0.2.16?") }),
      ]),
    ],
    NOW,
  );
  expect(r.needs.map((l) => `${l.title}: ${l.words}`)).toEqual(["PERM: Bash: git push", "BARE: release it?", "ASKS: ship v0.2.16?"]);
});

test("needs you: the oldest wait first", () => {
  const r = home([server([s("new", { state: "waiting", stateSince: 9000 }), s("old", { state: "waiting", stateSince: 2000 }), s("mid", { stateSince: 5000, note: note("question", "?") })])], NOW);
  expect(ids(r.needs)).toEqual(["old", "mid", "new"]);
});

test("stopped by a limit: a turn done on a usage limit, even one whose note asks, soonest reset first and those with none last", () => {
  const r = home(
    [
      server([
        s("none", { limit: {} }),
        s("late", { limit: { until: NOW + 3 * 3600_000 }, note: note("question", "go on?") }),
        s("soon", { limit: { until: NOW + 600_000 }, unread: true, note: note("done", "x") }),
        // waiting beats a limit: it asks you something now
        s("asking", { state: "waiting", limit: { until: NOW + 1 } }),
      ]),
    ],
    NOW,
  );
  expect(ids(r.limited)).toEqual(["soon", "late", "none"]);
  expect(r.limited.map((l) => l.words)).toEqual([limitWords({ until: NOW + 600_000 }, NOW), limitWords({ until: NOW + 3 * 3600_000 }, NOW), "stopped by a limit"]);
  expect(ids(r.needs)).toEqual(["asking"]);
});

test("finished, not read: a turn done and unread, with its note, the newest first; not one done mid-way, and not once read", () => {
  const r = home(
    [
      server([
        s("older", { unread: true, updatedAt: 100, note: note("done", "chart done") }),
        s("newer", { unread: true, updatedAt: 900, note: note("done", "tests pass") }),
        s("part", { unread: true, note: note("progress", "half way") }),
        s("read", { unread: false, note: note("done", "x") }),
      ]),
    ],
    NOW,
  );
  expect(r.done.map((l) => `${l.name}: ${l.words}`)).toEqual(["newer: tests pass", "older: chart done"]);
  expect(ids(r.other)).toEqual(["part", "read"]);
});

test("working: the longest-running first; the rest are other, the newest first", () => {
  const r = home(
    [
      server([
        s("busy", { state: "working", stateSince: 5000 }),
        s("long", { state: "working", stateSince: 2000 }),
        s("sh", { kind: "shell", sessionId: undefined, state: "unknown", updatedAt: 3000 }),
        s("idle", { updatedAt: 2000 }),
      ]),
    ],
    NOW,
  );
  expect(ids(r.working)).toEqual(["long", "busy"]);
  expect(r.working.map((l) => l.words)).toEqual([undefined, undefined]);
  expect(ids(r.other)).toEqual(["sh", "idle"]);
  // a shell is named as the session list names it
  expect(r.other[0].title).toBe("sh");
  expect(Object.keys(r)).toEqual(["needs", "done", "working", "limited", "other", "alerts"]);
});

test("where: the project and its branch; a worktree by its repo's main folder (an older blimpd says none: by its own); the home folder as ~; the assistant", () => {
  const r = home(
    [
      server([
        s("a", { work: { branch: "eng-4012", root: "/home/max/blimp" } }),
        s("wt", { dir: "/home/max/blimp-one-list/app", work: { branch: "one-list", root: "/home/max/blimp-one-list", worktree: true, main: "/home/max/blimp" } }),
        s("old", { dir: "/home/max/blimp-two/app", work: { root: "/home/max/blimp-two", worktree: true } }),
        s("plain", { dir: "/home/max/notes" }),
        s("home", { dir: "/home/max" }),
        s("helper", { dir: "/home/max/.blimp/assistant", assistant: true }),
      ]),
    ],
    NOW,
  );
  expect(r.other.map((l) => `${l.name}: ${l.where}`)).toEqual(["a: blimp · eng-4012", "wt: blimp · one-list", "old: blimp-two", "plain: notes", "home: ~", "helper: Assistant"]);
});

test("a line is the server's and the session's, so two servers' sessions never clash; two servers name theirs", () => {
  const r = home([server([s("x", { work: { branch: "b" } })]), server([s("x", { updatedAt: 2000 })], { key: "max@other", name: "other" })], NOW);
  expect(r.other.map((l) => l.id)).toEqual(["max@other/x", "max@box/x"]);
  expect(r.other.map((l) => l.server)).toEqual(["max@other", "max@box"]);
  expect(r.other.map((l) => l.where)).toEqual(["blimp · other", "blimp · b · box"]);
  expect(r.other[0].session.name).toBe("x");
});

test("an offline or connecting server is left out: its last list may be long out of date", () => {
  const r = home(
    [server([s("here", { state: "working" })]), server([s("gone", { state: "waiting" })], { key: "b", status: "offline" }), server([s("soon", { state: "waiting" })], { key: "c", status: "connecting" }), server([], { key: "d", sessions: null })],
    NOW,
  );
  expect(ids([...r.needs, ...r.working])).toEqual(["here"]);
});

test("limitWords: resumes before the reset, limit reset after it, with the day when it isn't today", () => {
  const at = (d: number, h: number, m: number) => new Date(2026, 11, d, h, m).getTime();
  expect(limitWords({ until: at(10, 14, 5) }, NOW)).toBe("resumes 14:05");
  expect(limitWords({ until: at(10, 9, 0) }, NOW)).toBe("limit reset at 09:00");
  expect(limitWords({}, NOW)).toBe("stopped by a limit");
  expect(limitWords({ until: at(13, 13, 0) }, NOW)).toBe("resumes Dec 13 13:00");
  expect(limitWords({ until: at(8, 23, 30) }, NOW)).toBe("limit reset at Dec 8 23:30");
});

test("coordinator sessions format where as <workspace> · #<channelName> (and server on multi-server) with clean title", () => {
  const channels = {
    workspaces: {
      "/home/max/repo": {
        channels: [{ id: "ch_bugs", name: "bugs", createdAt: 1 }],
        order: ["ch_bugs"],
      },
    },
    bindings: {},
  };
  const coordBugs = s("coord-1234567890ab-ch_bugs", {
    dir: "/home/max/.blimp/coordinators/1234567890ab/ch_bugs",
    title: "coord-1234567890ab-ch_bugs",
    state: "waiting",
    stateSince: 500,
    prompt: { kind: "permission", summary: "Bash: blimpd start /home/max/repo" },
    coordinator: { workspace: "/home/max/repo", channelId: "ch_bugs" },
  });
  const coordGeneral = s("coord-1234567890ab-general", {
    dir: "/home/max/.blimp/coordinators/1234567890ab/general",
    title: "(new session)",
    state: "working",
    stateSince: 800,
    coordinator: { workspace: "/home/max/repo", channelId: "general" },
  });

  const single = home([server([coordBugs, coordGeneral], { channels })], NOW);
  expect(single.needs).toHaveLength(1);
  expect(single.needs[0]).toMatchObject({
    title: "#bugs coordinator",
    where: "repo · #bugs",
    words: "Bash: blimpd start /home/max/repo",
  });
  expect(single.needs[0].where).not.toContain(".blimp/coordinators");
  expect(single.working).toHaveLength(1);
  expect(single.working[0]).toMatchObject({
    title: "#general coordinator",
    where: "repo · #general",
  });

  const multi = home(
    [
      server([coordBugs], { key: "max@one", name: "one", channels }),
      server([], { key: "max@two", name: "two" }),
    ],
    NOW,
  );
  expect(multi.needs[0].where).toBe("repo · #bugs · one");
});

const mkPost = (overrides: Partial<BotPost> = {}): BotPost => ({
  id: "post_11111111",
  workspace: "/home/max/repo",
  channelId: "general",
  jobId: "job_11111111",
  jobName: "Nightly tests",
  actionKind: "shell",
  status: "error",
  startedAt: 1000,
  endedAt: 2000,
  summary: "3 tests failed",
  unread: true,
  ...overrides,
});

test("botPostLabel formats workspace · #channelName with ~ for home and fallback channelId", () => {
  const channels = {
    workspaces: {
      "/home/max/repo": { channels: [{ id: "ch_bugs", name: "bugs", createdAt: 1 }] },
    },
    bindings: {},
  };
  expect(botPostLabel(mkPost({ channelId: "ch_bugs" }), channels, "/home/max")).toEqual({
    channelName: "bugs",
    workspaceName: "repo",
    where: "repo · #bugs",
    title: "Nightly tests",
  });
  expect(botPostLabel(mkPost({ workspace: "/home/max/", channelId: "general" }), channels, "/home/max")).toEqual({
    channelName: "general",
    workspaceName: "~",
    where: "~ · #general",
    title: "Nightly tests",
  });
});

test("home() alerts includes ONLY unread attention/error bot posts on connected servers, newest first (quiet when green)", () => {
  const channels = {
    workspaces: {
      "/home/max/repo": { channels: [{ id: "ch_bugs", name: "bugs", createdAt: 1 }] },
    },
    bindings: {},
  };
  const okPost = mkPost({ id: "post_ok", status: "ok", unread: undefined });
  const okMalformed = mkPost({ id: "post_ok_bad", status: "ok", unread: true as unknown as undefined });
  const runningPost = mkPost({ id: "post_run", status: "running", unread: undefined });
  const seenError = mkPost({ id: "post_seen", status: "error", unread: undefined, seenAt: 3000 });
  const attnOlder = mkPost({
    id: "post_attn",
    status: "attention",
    unread: true,
    jobName: "Dependency audit",
    summary: "2 advisories found",
    startedAt: 1000,
    endedAt: 2500,
    channelId: "ch_bugs",
  });
  const errNewer = mkPost({
    id: "post_err",
    status: "error",
    unread: true,
    jobName: "CI check",
    summary: "Exit 1 in test suite",
    startedAt: 2000,
    endedAt: 4000,
    channelId: "general",
  });
  const offlineErr = mkPost({ id: "post_off", status: "error", unread: true });

  const single = home(
    [
      server([], { channels, botPosts: [okPost, okMalformed, runningPost, seenError, attnOlder, errNewer] }),
      server([], { key: "max@off", name: "off", status: "offline", botPosts: [offlineErr] }),
      server([], { key: "max@old", name: "old", status: "connected", botPosts: null }),
    ],
    NOW,
  );
  // Multi-server because 3 entries in servers list; also test single-server directly
  expect(single.alerts.map((a) => a.post.id)).toEqual(["post_err", "post_attn"]);
  expect(single.alerts[0]).toMatchObject({
    id: "max@box/bot/post_err",
    server: "max@box",
    title: "CI check",
    line: "Exit 1 in test suite",
    where: "repo · #general · box",
    at: 4000,
  });
  expect(single.alerts[1]).toMatchObject({
    id: "max@box/bot/post_attn",
    server: "max@box",
    title: "Dependency audit",
    line: "2 advisories found",
    where: "repo · #bugs · box",
    at: 2500,
  });

  const oneServer = home([server([], { channels, botPosts: [attnOlder] })], NOW);
  expect(oneServer.alerts[0].where).toBe("repo · #bugs");
});

test("workspaceDisplayName returns ~ for home dir and basename otherwise", () => {
  expect(workspaceDisplayName("/home/max", "/home/max")).toBe("~");
  expect(workspaceDisplayName("/home/max/", "/home/max")).toBe("~");
  expect(workspaceDisplayName("/home/max/blimp", "/home/max")).toBe("blimp");
  expect(workspaceDisplayName("/")).toBe("/");
});

test("buildHomeActivity merges conversations and bot posts newest first, deduplicates live/alerts/bot-threads, and filters", () => {
  const channels = {
    workspaces: {
      "/home/max/blimp": { channels: [{ id: "ch_bugs", name: "bugs", createdAt: 1 }] },
    },
    bindings: {},
  };
  const liveSession = s("live-1", {
    dir: "/home/max/blimp",
    sessionId: "live-uuid",
    segmentIds: ["seg-uuid"],
    state: "working",
  });
  const okPost = mkPost({
    id: "post_ok",
    workspace: "/home/max/blimp",
    channelId: "ch_bugs",
    jobName: "Nightly build",
    status: "ok",
    summary: "All tests green",
    startedAt: 5000,
    endedAt: 6000,
    threadSessionId: "bot-thread-unpinned",
  });
  const alertPost = mkPost({
    id: "post_alert",
    workspace: "/home/max/blimp",
    channelId: "ch_bugs",
    jobName: "Broken job",
    status: "error",
    unread: true,
    summary: "Failed",
    startedAt: 7000,
    endedAt: 8000,
  });
  const pinnedBotPost = mkPost({
    id: "post_pinned_owner",
    workspace: "/home/max/blimp",
    channelId: "general",
    status: "ok",
    startedAt: 1000,
    endedAt: 1500,
    threadSessionId: "bot-thread-pinned",
  });

  const convs: ActivityConversation[] = [
    {
      workspace: "/home/max/blimp",
      sessionId: "live-uuid",
      title: "Live dup",
      updatedAt: 9999,
      harness: "claude",
    },
    {
      workspace: "/home/max/blimp",
      sessionId: "seg-uuid",
      title: "Segment dup",
      updatedAt: 9998,
      harness: "claude",
    },
    {
      workspace: "/home/max/blimp",
      sessionId: "bot-thread-unpinned",
      title: "Unpinned bot thread",
      updatedAt: 5900,
      harness: "claude",
      channelId: "ch_bugs",
    },
    {
      workspace: "/home/max/blimp",
      sessionId: "bot-thread-pinned",
      title: "Pinned bot thread",
      updatedAt: 4000,
      harness: "claude",
      pinned: true,
    },
    {
      workspace: "/home/max",
      sessionId: "home-conv",
      title: "Home dir notes",
      updatedAt: 7500,
      harness: "codex",
      openingPrompt: "Check dotfiles",
    },
  ];

  const srv = server([liveSession], { channels, botPosts: [okPost, alertPost, pinnedBotPost] });
  const all = buildHomeActivity({
    servers: [srv],
    activityByServer: { [srv.key]: { items: convs, folders: [] } },
  });

  // Excludes live-uuid, seg-uuid, bot-thread-unpinned, and unread alertPost; keeps home-conv, okPost, pinned bot thread, pinnedBotPost
  expect(all.map((i) => i.title)).toEqual([
    "Home dir notes",
    "Nightly build",
    "Pinned bot thread",
    "Nightly tests",
  ]);
  expect(all[0]).toMatchObject({
    kind: "conversation",
    workspace: "/home/max",
    workspaceName: "~",
    channelName: "general",
    preview: "Check dotfiles",
  });
  expect(all[1]).toMatchObject({
    kind: "bot",
    workspaceName: "blimp",
    channelName: "bugs",
    preview: "All tests green",
  });

  // Workspace filter
  const onlyHome = buildHomeActivity({
    servers: [srv],
    activityByServer: { [srv.key]: { items: convs, folders: [] } },
    workspaceFilter: `${srv.key}\n/home/max`,
  });
  expect(onlyHome.map((i) => i.title)).toEqual(["Home dir notes"]);

  // Query filter matches title, workspace, channel, or preview
  const qBugs = buildHomeActivity({
    servers: [srv],
    activityByServer: { [srv.key]: { items: convs, folders: [] } },
    query: "bugs",
  });
  expect(qBugs.map((i) => i.title)).toEqual(["Nightly build"]);
});

test("buildHomeWorkspaces merges open tabs, server folders, channel workspaces, and live sessions with status rollups", () => {
  const channels = {
    workspaces: {
      "/home/max/configured": { channels: [{ id: "ch_ops", name: "ops", createdAt: 100 }] },
    },
    bindings: {},
  };
  const srv = server(
    [
      s("w1", { dir: "/home/max/blimp", state: "waiting", prompt: { kind: "permission" }, updatedAt: 5000 }),
      s("h1", { dir: "/home/max", state: "done", unread: true, updatedAt: 4000 }),
    ],
    { channels },
  );
  const tabs: Tab[] = [
    homeTab(srv.key),
    { server: srv.key, dir: "/home/max/blimp", panes: [], focus: 0, groups: [] },
  ];
  const ws = buildHomeWorkspaces({
    servers: [srv],
    tabs,
    activityByServer: {
      [srv.key]: {
        items: [],
        folders: [
          { dir: "/home/max", lastUsed: 4000 },
          { dir: "/home/max/recent-only", lastUsed: 3000 },
        ],
      },
    },
  });

  expect(ws.map((w) => w.name)).toEqual(["blimp", "~", "recent-only", "configured"]);
  expect(ws[0]).toMatchObject({ dir: "/home/max/blimp", openTabIndex: 1, waiting: true, activeCount: 1 });
  expect(ws[1]).toMatchObject({ dir: "/home/max", name: "~", openTabIndex: null, unread: true, activeCount: 1 });
  expect(ws[2]).toMatchObject({ dir: "/home/max/recent-only", openTabIndex: null, waiting: false, unread: false });
  expect(ws[3]).toMatchObject({ dir: "/home/max/configured", openTabIndex: null });
});

test("fetchServerActivity uses /activity/recent and falls back cleanly on 404 from older blimpd", async () => {
  const direct = await fetchServerActivity({
    recentActivity: async () => ({
      items: [{ workspace: "/w/a", sessionId: "1", title: "A", updatedAt: 100, harness: "claude" }],
      folders: [{ dir: "/w/a", lastUsed: 100 }],
    }),
    recentFolders: async () => {
      throw new Error("should not call fallback");
    },
    conversations: async () => [],
  });
  expect(direct.usedFallback).toBe(false);
  expect(direct.items.map((i) => i.title)).toEqual(["A"]);

  const fb = await fetchServerActivity({
    recentActivity: async () => {
      throw new ApiError(404, "not found");
    },
    recentFolders: async () => [
      { dir: "/w/a", lastUsed: 200 },
      { dir: "/w/b", lastUsed: 100 },
    ],
    conversations: async (dir) =>
      dir === "/w/a"
        ? [{ sessionId: "s1", title: "From A", updatedAt: 150, harness: "claude" }]
        : [{ sessionId: "s2", title: "From B", updatedAt: 250, harness: "codex" }],
  });
  expect(fb.usedFallback).toBe(true);
  expect(fb.items.map((i) => [i.workspace, i.title])).toEqual([
    ["/w/b", "From B"],
    ["/w/a", "From A"],
  ]);
  expect(fb.folders).toEqual([
    { dir: "/w/a", lastUsed: 200 },
    { dir: "/w/b", lastUsed: 100 },
  ]);
});
