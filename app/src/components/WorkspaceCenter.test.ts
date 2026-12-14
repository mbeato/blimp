import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Api, type ChannelsState, type Conversation, type Session } from "../lib/api";
import type { ServerLink } from "../lib/connection";
import { noActions, type PaneActions } from "./TerminalPane";
import {
  buildWorkspaceThreads,
  isArchiveConfirmRequired,
  resolveLiveThreadStatus,
  updateMountedSessions,
  WorkspaceCenter,
} from "./WorkspaceCenter";

const channelsState: ChannelsState = {
  workspaces: {
    "/w/repo": {
      channels: [{ id: "ch_bugs", name: "bugs", createdAt: 10 }],
      order: ["ch_bugs"],
    },
  },
  bindings: {
    "11111111-1111-1111-1111-111111111111": {
      workspace: "/w/repo",
      channelId: "ch_bugs",
      pinned: true,
      pinnedAt: 100,
      updatedAt: 100,
    },
    "name:repo-1": {
      workspace: "/w/repo",
      channelId: "ch_bugs",
      updatedAt: 120,
    },
  },
};

const mkSession = (overrides: Partial<Session> = {}): Session => ({
  name: "repo-1",
  kind: "claude",
  harness: "claude",
  chat: true,
  pid: 1,
  clients: 0,
  created: Math.floor(Date.now() / 1000),
  dir: "/w/repo",
  cmd: "claude",
  title: "Migrate schema",
  status: "idle",
  state: "done",
  ...overrides,
});

const mkConv = (overrides: Partial<Conversation> = {}): Conversation => ({
  sessionId: "11111111-1111-1111-1111-111111111111",
  title: "Fix webhook retry",
  updatedAt: Date.now() - 3600_000,
  createdAt: Date.now() - 7200_000,
  harness: "claude",
  pill: { harness: "claude", text: "Claude · Sonnet" },
  ...overrides,
});

const mkLink = (overrides: Partial<ServerLink> = {}): ServerLink =>
  ({
    id: 1,
    key: "lab",
    name: "Lab",
    home: "/home/max",
    status: "connected",
    error: "",
    sessions: [],
    ports: [],
    portsKnown: true,
    browserTabs: [],
    assistantOn: null,
    channels: channelsState,
    conn: null,
    api: new Api({ id: "lab", base: "http://127.0.0.1:1", token: "t", home: "/home/max" }),
    ...overrides,
  }) as unknown as ServerLink;

describe("WorkspaceCenter helpers", () => {
  test("isArchiveConfirmRequired distinguishes idle vs working/waiting sessions", () => {
    expect(isArchiveConfirmRequired({ state: "done" })).toBe(false);
    expect(isArchiveConfirmRequired({ state: "unknown" })).toBe(false);
    expect(isArchiveConfirmRequired({ state: "working" })).toBe(true);
    expect(isArchiveConfirmRequired({ state: "waiting" })).toBe(true);
  });

  test("resolveLiveThreadStatus waits while unloaded or within 3s startup grace, then falls back", () => {
    const s = mkSession();
    expect(resolveLiveThreadStatus({ loaded: true, hasLiveSession: true })).toEqual({ status: "live", remainingMs: 0 });
    expect(resolveLiveThreadStatus({ loaded: false, hasLiveSession: false })).toEqual({ status: "wait", remainingMs: 0 });
    expect(
      resolveLiveThreadStatus({ loaded: true, hasLiveSession: false, pendingStartedAt: 1000, now: 2500 }),
    ).toEqual({ status: "wait", remainingMs: 1500 });
    expect(
      resolveLiveThreadStatus({ loaded: true, hasLiveSession: false, pendingStartedAt: 1000, now: 4500 }),
    ).toEqual({ status: "fallback", remainingMs: 0 });
    expect(resolveLiveThreadStatus({ loaded: true, hasLiveSession: false, now: 5000 })).toEqual({
      status: "fallback",
      remainingMs: 0,
    });
    expect(s.name).toBe("repo-1");
  });

  test("updateMountedSessions keeps stable DOM order, evicts LRU inactive sessions over max, and prunes ended ones", () => {
    const live = new Set(["s1", "s2", "s3", "s4"]);
    let state = updateMountedSessions({ mounted: [], recent: [], activeName: "s1", liveNames: live, loaded: true, max: 3 });
    expect(state).toEqual({ mounted: ["s1"], recent: ["s1"] });

    state = updateMountedSessions({ ...state, activeName: "s2", liveNames: live, loaded: true, max: 3 });
    state = updateMountedSessions({ ...state, activeName: "s3", liveNames: live, loaded: true, max: 3 });
    expect(state).toEqual({ mounted: ["s1", "s2", "s3"], recent: ["s1", "s2", "s3"] });

    // Revisiting s1 updates recency without reordering mounted DOM order.
    state = updateMountedSessions({ ...state, activeName: "s1", liveNames: live, loaded: true, max: 3 });
    expect(state).toEqual({ mounted: ["s1", "s2", "s3"], recent: ["s2", "s3", "s1"] });

    // Opening s4 evicts s2 (least recently used), keeping s1 and s3 in their original order.
    state = updateMountedSessions({ ...state, activeName: "s4", liveNames: live, loaded: true, max: 3 });
    expect(state).toEqual({ mounted: ["s1", "s3", "s4"], recent: ["s3", "s1", "s4"] });

    // Leaving to #channel (activeName: null) keeps mounted sessions warm; ended sessions are pruned once loaded.
    const liveAfterEnd = new Set(["s1", "s4"]);
    state = updateMountedSessions({ ...state, activeName: null, liveNames: liveAfterEnd, loaded: true, max: 3 });
    expect(state).toEqual({ mounted: ["s1", "s4"], recent: ["s1", "s4"] });
  });
});

describe("WorkspaceCenter center swap and PaneActions", () => {
  test("renders ChannelView when activeThread is undefined", () => {
    const actions: { current: PaneActions } = { current: noActions };
    const html = renderToStaticMarkup(
      createElement(WorkspaceCenter, {
        link: mkLink(),
        dir: "/w/repo",
        channelId: "ch_bugs",
        front: true,
        conversations: [mkConv()],
        loadingConvs: false,
        onRefreshConvs: () => {},
        onSelectChannel: () => {},
        onOpenThread: () => {},
        onBackToChannel: () => {},
        onOpenPath: () => {},
        onOpenPort: () => {},
        onOpenUrl: () => {},
        onModels: () => {},
        onNotice: () => {},
        actions,
        workbenchControls: createElement("button", { type: "button", "data-wb": "files" }, "Files"),
      }),
    );

    expect(html).not.toContain('class="ws-center-split"');
    expect(html).toContain('class="ws-center-main"');
    expect(html).not.toContain("desk-dock");
    expect(html).toContain('class="ch-view"');
    expect(html).toContain(">bugs<");
    expect(html).toContain("Fix webhook retry");
    expect(html).toContain('data-wb="files"');
    expect(actions.current.onScreen()).toBeNull();
    expect(actions.current.canToggleView()).toBe(false);
  });

  test("never renders ActiveSessionsDock in channel, archived thread, or live thread views", () => {
    const actions: { current: PaneActions } = { current: noActions };
    const s1 = mkSession({ name: "repo-1", title: "Migrate schema", state: "working" });

    const liveHtml = renderToStaticMarkup(
      createElement(WorkspaceCenter, {
        link: mkLink({ sessions: [s1] }),
        dir: "/w/repo",
        channelId: "ch_bugs",
        activeThread: { kind: "live", name: "repo-1" },
        front: true,
        conversations: [],
        loadingConvs: false,
        onRefreshConvs: () => {},
        onSelectChannel: () => {},
        onOpenThread: () => {},
        onBackToChannel: () => {},
        onOpenPath: () => {},
        onOpenPort: () => {},
        onOpenUrl: () => {},
        onModels: () => {},
        onNotice: () => {},
        actions,
      }),
    );
    expect(liveHtml).not.toContain("desk-dock");
    expect(liveHtml).toContain("Migrate schema");

    const archHtml = renderToStaticMarkup(
      createElement(WorkspaceCenter, {
        link: mkLink({ sessions: [s1] }),
        dir: "/w/repo",
        channelId: "ch_bugs",
        activeThread: { kind: "archived", sessionId: "11111111-1111-1111-1111-111111111111", harness: "claude" },
        front: true,
        conversations: [mkConv()],
        loadingConvs: false,
        onRefreshConvs: () => {},
        onSelectChannel: () => {},
        onOpenThread: () => {},
        onBackToChannel: () => {},
        onOpenPath: () => {},
        onOpenPort: () => {},
        onOpenUrl: () => {},
        onModels: () => {},
        onNotice: () => {},
        actions,
      }),
    );
    expect(archHtml).not.toContain("desk-dock");
  });

  test("wires archiveSession, newSessionInChannel, togglePinSession, and moveSessionToChannel on PaneActions", async () => {
    const actions: { current: PaneActions } = { current: noActions };
    const selectedChannels: string[] = [];
    let backed = 0;
    const ended: string[] = [];
    const pinCalls: unknown[] = [];
    const moveCalls: unknown[] = [];

    const api = new Api({ id: "lab", base: "http://127.0.0.1:1", token: "t", home: "/home/max" });
    api.endSession = async (name) => {
      ended.push(name);
    };
    api.pinThread = async (dir, key, pinned, opts) => {
      pinCalls.push({ dir, key, pinned, opts });
      return { workspace: dir, channelId: opts?.channelId ?? "general", ...(pinned ? { pinned: true as const } : {}), updatedAt: 1 };
    };
    api.moveThread = async (dir, key, channelId, sessionName) => {
      moveCalls.push({ dir, key, channelId, sessionName });
      return { workspace: dir, channelId, updatedAt: 1 };
    };

    const doneSession = mkSession({ name: "repo-1", sessionId: "sid-1", state: "done" });
    const workingSession = mkSession({ name: "repo-2", sessionId: "sid-2", state: "working" });

    renderToStaticMarkup(
      createElement(WorkspaceCenter, {
        link: mkLink({ api, sessions: [doneSession, workingSession] }),
        dir: "/w/repo",
        channelId: "ch_bugs",
        activeThread: { kind: "live", name: "repo-1" },
        front: true,
        conversations: [],
        loadingConvs: false,
        onRefreshConvs: () => {},
        onSelectChannel: (chId) => selectedChannels.push(chId),
        onOpenThread: () => {},
        onBackToChannel: () => {
          backed += 1;
        },
        onOpenPath: () => {},
        onOpenPort: () => {},
        onOpenUrl: () => {},
        onModels: () => {},
        onNotice: () => {},
        actions,
      }),
    );

    actions.current.newSessionInChannel("general");
    expect(selectedChannels).toEqual(["general"]);
    expect(backed).toBe(0);

    actions.current.newSessionInChannel("ch_bugs");
    expect(backed).toBe(1);

    actions.current.archiveSession(workingSession);
    await new Promise((r) => setTimeout(r, 0));
    expect(ended).toEqual([]);

    actions.current.archiveSession(doneSession);
    await new Promise((r) => setTimeout(r, 0));
    expect(ended).toEqual(["repo-1"]);

    actions.current.togglePinSession(doneSession);
    await new Promise((r) => setTimeout(r, 0));
    expect(pinCalls).toEqual([
      {
        dir: "/w/repo",
        key: "sid-1",
        pinned: true,
        opts: { channelId: "ch_bugs", sessionName: "repo-1" },
      },
    ]);

    actions.current.moveSessionToChannel(doneSession, "general");
    await new Promise((r) => setTimeout(r, 0));
    expect(moveCalls).toEqual([
      {
        dir: "/w/repo",
        key: "sid-1",
        channelId: "general",
        sessionName: "repo-1",
      },
    ]);
  });

  test("renders ArchivedThreadView, loading skeleton, and Thread not found states for archived activeThread", () => {
    const actions: { current: PaneActions } = { current: noActions };
    const foundHtml = renderToStaticMarkup(
      createElement(WorkspaceCenter, {
        link: mkLink(),
        dir: "/w/repo",
        channelId: "ch_bugs",
        activeThread: { kind: "archived", sessionId: "11111111-1111-1111-1111-111111111111", harness: "claude" },
        front: true,
        conversations: [mkConv()],
        loadingConvs: false,
        onRefreshConvs: () => {},
        onSelectChannel: () => {},
        onOpenThread: () => {},
        onBackToChannel: () => {},
        onOpenPath: () => {},
        onOpenPort: () => {},
        onOpenUrl: () => {},
        onModels: () => {},
        onNotice: () => {},
        actions,
      }),
    );
    expect(foundHtml).toContain("Fix webhook retry");
    expect(foundHtml).toContain(">Archived<");
    expect(foundHtml).toContain(">Unpin<");
    expect(foundHtml).toContain("archived-skeleton");

    const loadingHtml = renderToStaticMarkup(
      createElement(WorkspaceCenter, {
        link: mkLink(),
        dir: "/w/repo",
        channelId: "ch_bugs",
        activeThread: { kind: "archived", sessionId: "missing-id", harness: "claude" },
        front: true,
        conversations: [],
        loadingConvs: true,
        onRefreshConvs: () => {},
        onSelectChannel: () => {},
        onOpenThread: () => {},
        onBackToChannel: () => {},
        onOpenPath: () => {},
        onOpenPort: () => {},
        onOpenUrl: () => {},
        onModels: () => {},
        onNotice: () => {},
        actions,
      }),
    );
    expect(loadingHtml).toContain("Loading thread…");
    expect(loadingHtml).toContain("archived-skeleton");

    const missingHtml = renderToStaticMarkup(
      createElement(WorkspaceCenter, {
        link: mkLink(),
        dir: "/w/repo",
        channelId: "ch_bugs",
        activeThread: { kind: "archived", sessionId: "missing-id", harness: "claude" },
        front: true,
        conversations: [],
        loadingConvs: false,
        onRefreshConvs: () => {},
        onSelectChannel: () => {},
        onOpenThread: () => {},
        onBackToChannel: () => {},
        onOpenPath: () => {},
        onOpenPort: () => {},
        onOpenUrl: () => {},
        onModels: () => {},
        onNotice: () => {},
        actions,
      }),
    );
    expect(missingHtml).toContain("Thread not found.");
    expect(missingHtml).toContain("Back to #bugs");
  });

  test("renders Live Thread Shell with banners, RunBar, ViewSwitch, ChatView, TerminalView, and wires PaneActions", async () => {
    const actions: { current: PaneActions } = { current: noActions };
    let backed = 0;
    const opened: { ref: unknown; ch?: string }[] = [];
    let createdPayload: unknown = null;

    const api = new Api({ id: "lab", base: "http://127.0.0.1:1", token: "t", home: "/home/max" });
    api.createSession = async (body) => {
      createdPayload = body;
      return { name: "repo-shell-9" };
    };

    const s1 = mkSession({
      name: "repo-1",
      title: "Migrate schema",
      pill: { harness: "claude", text: "Claude · Opus" },
      overlaps: [{ with: "repo-2", withTitle: "API refactor", withHarness: "codex", kind: "file-overlap", files: ["db.ts"], at: 100 }],
      pings: [{ id: "pg-1", from: "repo-2", fromTitle: "API refactor", fromHarness: "codex", to: "repo-1", text: "Changed User type", at: 100 }],
      runnable: ["bun test src"],
      runnableAt: 100,
    });
    const s2 = mkSession({
      name: "repo-2",
      title: "API refactor",
      kind: "codex",
      harness: "codex",
    });

    const html = renderToStaticMarkup(
      createElement(WorkspaceCenter, {
        link: mkLink({ api, sessions: [s2, s1] }),
        dir: "/w/repo",
        channelId: "ch_bugs",
        activeThread: { kind: "live", name: "repo-1" },
        front: true,
        conversations: [],
        loadingConvs: false,
        onRefreshConvs: () => {},
        onSelectChannel: () => {},
        onOpenThread: (ref, ch) => opened.push({ ref, ch }),
        onBackToChannel: () => {
          backed += 1;
        },
        onOpenPath: () => {},
        onOpenPort: () => {},
        onOpenUrl: () => {},
        onModels: () => {},
        onNotice: () => {},
        actions,
      }),
    );

    expect(html).toContain('class="thread-shell tsplit"');
    expect(html).toContain('data-split="repo-1"');
    expect(html).toContain("Migrate schema");
    expect(html).toContain("overlap-banner");
    expect(html).toContain("ping-banner");
    expect(html).toContain("runbar");
    expect(html).toContain("bun test src");
    expect(html).toContain("view-switch");
    expect(html).toContain('data-chat="repo-1"');
    expect(html).toContain('class="term"');

    // PaneActions wiring
    expect(actions.current.onScreen()).toBe("repo-1");
    expect(actions.current.canToggleView()).toBe(true);
    expect(actions.current.targets().map((t) => t.name)).toEqual(["repo-1", "repo-2"]);

    actions.current.newClaude();
    expect(backed).toBe(1);

    actions.current.startKind("shell");
    await new Promise((r) => setTimeout(r, 0));
    expect(createdPayload).toEqual({ dir: "/w/repo", kind: "shell", channelId: "ch_bugs" });
    expect(opened).toEqual([{ ref: { kind: "live", name: "repo-shell-9" }, ch: "ch_bugs" }]);
  });

  test("renders shell live thread in terminal mode without ViewSwitch or ChatView", () => {
    const actions: { current: PaneActions } = { current: noActions };
    const shell = mkSession({
      name: "repo-shell",
      kind: "shell",
      harness: "shell",
      chat: undefined,
      state: "unknown",
      title: "repo-shell",
    });
    const html = renderToStaticMarkup(
      createElement(WorkspaceCenter, {
        link: mkLink({ sessions: [shell] }),
        dir: "/w/repo",
        channelId: "ch_bugs",
        activeThread: { kind: "live", name: "repo-shell" },
        front: true,
        conversations: [],
        loadingConvs: false,
        onRefreshConvs: () => {},
        onSelectChannel: () => {},
        onOpenThread: () => {},
        onBackToChannel: () => {},
        onOpenPath: () => {},
        onOpenPort: () => {},
        onOpenUrl: () => {},
        onModels: () => {},
        onNotice: () => {},
        actions,
      }),
    );

    expect(html).toContain('class="term"');
    expect(html).not.toContain("view-switch");
    expect(html).not.toContain('data-chat="repo-shell"');
    expect(actions.current.canToggleView()).toBe(false);
    expect(actions.current.onScreen()).toBe("repo-shell");
  });

  test("renders starting skeleton when live activeThread awaits initial sessions load", () => {
    const actions: { current: PaneActions } = { current: noActions };
    const html = renderToStaticMarkup(
      createElement(WorkspaceCenter, {
        link: mkLink({ sessions: null }),
        dir: "/w/repo",
        channelId: "ch_bugs",
        activeThread: { kind: "live", name: "repo-new" },
        front: true,
        conversations: [],
        loadingConvs: false,
        onRefreshConvs: () => {},
        onSelectChannel: () => {},
        onOpenThread: () => {},
        onBackToChannel: () => {},
        onOpenPath: () => {},
        onOpenPort: () => {},
        onOpenUrl: () => {},
        onModels: () => {},
        onNotice: () => {},
        actions,
      }),
    );

    expect(html).toContain("archived-skeleton");
    expect(html).toContain("repo-new");
  });

  test("renders live session's bound channel in ThreadHeader even when props.channelId differs", () => {
    const actions: { current: PaneActions } = { current: noActions };
    const html = renderToStaticMarkup(
      createElement(WorkspaceCenter, {
        link: mkLink({ sessions: [mkSession({ name: "repo-1", title: "Moved live thread" })] }),
        dir: "/w/repo",
        channelId: "general",
        activeThread: { kind: "live", name: "repo-1" },
        front: true,
        conversations: [],
        loadingConvs: false,
        onRefreshConvs: () => {},
        onSelectChannel: () => {},
        onOpenThread: () => {},
        onBackToChannel: () => {},
        onOpenPath: () => {},
        onOpenPort: () => {},
        onOpenUrl: () => {},
        onModels: () => {},
        onNotice: () => {},
        actions,
      }),
    );

    expect(html).toContain('title="Back to #bugs (⌘[)"');
    expect(html).toContain(">bugs<");
    expect(html).not.toContain('title="Back to #general (⌘[)"');
  });

  test("buildWorkspaceThreads aggregates live and deduplicated archived threads across all channels, excluding coordinators and assistant", () => {
    const genLive = mkSession({ name: "gen-1", sessionId: "uuid-gen-1", title: "General live", created: 100 });
    const bugsLive = mkSession({ name: "repo-1", sessionId: "uuid-bugs-1", title: "Bugs live", created: 200 });
    const coord = mkSession({
      name: "coord-1234567890ab-ch_bugs",
      dir: "/home/max/.blimp/coordinators/1234567890ab/ch_bugs",
      coordinator: { workspace: "/w/repo", channelId: "ch_bugs" },
    });
    const assistant = mkSession({ name: "assistant", assistant: true, dir: "/home/max/.blimp/assistant" });
    const dupArch = mkConv({ sessionId: "uuid-gen-1", title: "Dup general", createdAt: 90, updatedAt: 90 });
    const bugsArch = mkConv({ sessionId: "11111111-1111-1111-1111-111111111111", title: "Bugs archived", createdAt: 50, updatedAt: 50 });
    const genArch = mkConv({ sessionId: "uuid-gen-arch", title: "General archived", createdAt: 75, updatedAt: 75 });

    const all = buildWorkspaceThreads([genLive, bugsLive, coord, assistant], [dupArch, bugsArch, genArch], channelsState, "/w/repo");
    expect(all.map((t) => `${t.channelId}:${t.key}`)).toEqual([
      "ch_bugs:archived:11111111-1111-1111-1111-111111111111",
      "general:archived:uuid-gen-arch",
      "general:live:gen-1",
      "ch_bugs:live:repo-1",
    ]);
  });

  test("renders ArchivedThreadView from botPost fallback even before conversations list refreshes", () => {
    const actions: { current: PaneActions } = { current: noActions };
    const html = renderToStaticMarkup(
      createElement(WorkspaceCenter, {
        link: mkLink({
          botPosts: [
            {
              id: "post_bot_1",
              workspace: "/w/repo",
              channelId: "ch_bugs",
              jobId: "job_1",
              jobName: "Nightly security audit",
              actionKind: "prompt",
              status: "attention",
              startedAt: 1000,
              endedAt: 2000,
              summary: "Found 1 issue",
              threadSessionId: "bot-sess-99",
              threadHarness: "codex",
              unread: true,
            },
          ],
        }),
        dir: "/w/repo",
        channelId: "ch_bugs",
        activeThread: { kind: "archived", sessionId: "bot-sess-99", harness: "codex" },
        front: true,
        conversations: [],
        loadingConvs: false,
        onRefreshConvs: () => {},
        onSelectChannel: () => {},
        onOpenThread: () => {},
        onBackToChannel: () => {},
        onOpenPath: () => {},
        onOpenPort: () => {},
        onOpenUrl: () => {},
        onModels: () => {},
        onNotice: () => {},
        actions,
      }),
    );

    expect(html).toContain("Nightly security audit");
    expect(html).toContain(">Archived<");
    expect(html).not.toContain("Thread not found.");
  });

  test("rendering a live chat thread emits no React duplicate-key error for TerminalView and ChatView", () => {
    const errors: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(" "));
    };
    try {
      const actions = { current: noActions };
      const s = mkSession({ name: "repo-live", title: "Live thread", chat: true, harness: "antigravity" });
      const html = renderToStaticMarkup(
        createElement(WorkspaceCenter, {
          link: mkLink({ sessions: [s] }),
          dir: "/w/repo",
          channelId: "general",
          activeThread: { kind: "live", name: "repo-live" },
          front: true,
          conversations: [],
          loadingConvs: false,
          onRefreshConvs: () => {},
          onSelectChannel: () => {},
          onOpenThread: () => {},
          onBackToChannel: () => {},
          onOpenPath: () => {},
          onOpenPort: () => {},
          onOpenUrl: () => {},
          onModels: () => {},
          onNotice: () => {},
          actions,
        }),
      );
      expect(html).toContain('data-split="repo-live"');
      expect(html).toContain('data-chat="repo-live"');
    } finally {
      console.error = origError;
    }
    expect(errors.filter((e) => e.includes("same key"))).toEqual([]);
  });
});
