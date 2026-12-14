import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  parseCoordinatorChannelId,
  resolveSelectSessionAction,
  resolveSessionOpenTarget,
  tabClaimed,
  viewingChannelsForFrontTab,
  viewingForFrontTab,
} from "./App";
import { HomeList } from "./components/HomeList";
import type { BotPost, ChannelsState, Session } from "./lib/api";
import type { ServerLink } from "./lib/connection";
import { homeTab, type Tab } from "./lib/tabs";

const mkSession = (overrides: Partial<Session> = {}): Session => ({
  name: "s1",
  kind: "claude",
  harness: "claude",
  pid: 1,
  clients: 0,
  created: 100,
  dir: "/home/max/repo",
  cmd: "claude",
  title: "Task",
  status: "idle",
  state: "done",
  ...overrides,
});

describe("App shell helpers", () => {
  test("viewingForFrontTab tracks live activeThread on Home (Assistant) and workspace tabs", () => {
    expect(viewingForFrontTab(null)).toEqual([]);

    const homeActivity: Tab = { ...homeTab("srv"), panes: ["assistant", "sh-1"] };
    expect(viewingForFrontTab(homeActivity)).toEqual([]);

    const homeAssistant: Tab = { ...homeTab("srv"), activeThread: { kind: "live", name: "assistant" } };
    expect(viewingForFrontTab(homeAssistant)).toEqual(["srv/assistant"]);

    const wsChannelView: Tab = {
      server: "srv",
      dir: "/w/repo",
      panes: ["repo-1"],
      focus: 0,
      groups: [],
      channelId: "ch_bugs",
    };
    expect(viewingForFrontTab(wsChannelView)).toEqual([]);

    const wsArchived: Tab = {
      ...wsChannelView,
      activeThread: { kind: "archived", sessionId: "uuid-1", harness: "claude" },
    };
    expect(viewingForFrontTab(wsArchived)).toEqual([]);

    const wsLive: Tab = {
      ...wsChannelView,
      activeThread: { kind: "live", name: "repo-1" },
    };
    expect(viewingForFrontTab(wsLive)).toEqual(["srv/repo-1"]);

    const coordGeneral = mkSession({
      name: "coord-1234567890ab-general",
      dir: "/home/max/.blimp/coordinators/1234567890ab/general",
      coordinator: { workspace: "/w/repo", channelId: "general" },
    });
    const coordBugs = mkSession({
      name: "coord-1234567890ab-ch_bugs",
      dir: "/home/max/.blimp/coordinators/1234567890ab/ch_bugs",
      coordinator: { workspace: "/w/repo", channelId: "ch_bugs" },
    });
    expect(viewingForFrontTab(wsChannelView, [coordGeneral, coordBugs])).toEqual([
      "srv/coord-1234567890ab-ch_bugs",
    ]);
    expect(viewingForFrontTab({ ...wsChannelView, channelId: undefined }, [coordGeneral, coordBugs])).toEqual([
      "srv/coord-1234567890ab-general",
    ]);
    expect(viewingForFrontTab(wsArchived, [coordGeneral, coordBugs])).toEqual([]);
    expect(viewingForFrontTab(wsLive, [coordGeneral, coordBugs])).toEqual(["srv/repo-1"]);

    // Browser mode suppresses viewing for both live threads and channel coordinators.
    expect(viewingForFrontTab({ ...wsLive, browserMode: true }, [coordGeneral, coordBugs])).toEqual([]);
    expect(viewingForFrontTab({ ...wsChannelView, browserMode: true }, [coordGeneral, coordBugs])).toEqual([]);
  });

  test("resolveSessionOpenTarget routes coordinator sessions directly to workspace channel without activeThread", () => {
    const coord = mkSession({
      name: "coord-abcdef123456-ch_12345678",
      dir: "/home/max/.blimp/coordinators/abcdef123456/ch_12345678",
      coordinator: { workspace: "/w/repo", channelId: "ch_12345678" },
    });
    const link: Pick<ServerLink, "home" | "channels" | "sessions"> = {
      home: "/home/max",
      channels: null,
      sessions: [coord],
    };

    expect(resolveSessionOpenTarget(link, coord.name)).toEqual({
      wsDir: "/w/repo",
      dir: "/w/repo",
      channelId: "ch_12345678",
      assistant: false,
      openChannelOnly: true,
    });
  });

  test("resolveSessionOpenTarget maps Assistant to Home, worktrees to parent workspace + channel, and home-dir sessions to ~ workspace", () => {
    const channels: ChannelsState = {
      workspaces: {
        "/home/max/repo": {
          channels: [{ id: "ch_bugs", name: "bugs", createdAt: 1 }],
          order: ["ch_bugs"],
        },
      },
      bindings: {
        "wt-uuid": { workspace: "/home/max/repo", channelId: "ch_bugs", updatedAt: 100 },
      },
    };

    const link: Pick<ServerLink, "home" | "channels" | "sessions"> = {
      home: "/home/max",
      channels,
      sessions: [
        mkSession({ name: "assistant", assistant: true, dir: "/home/max/.blimp/assistant" }),
        mkSession({
          name: "wt-sess",
          sessionId: "wt-uuid",
          dir: "/home/max/repo/.worktrees/wt-1",
          workspaceDir: "/home/max/repo",
        }),
        mkSession({ name: "home-sh", kind: "shell", dir: "/home/max" }),
        mkSession({
          name: "coord-0123456789ab-general",
          dir: "/home/max/.blimp/coordinators/0123456789ab/general",
          coordinator: { workspace: "/home/max", channelId: "general" },
        }),
      ],
    };

    expect(resolveSessionOpenTarget(link, "assistant")).toEqual({
      wsDir: "/home/max/.blimp/assistant",
      dir: null,
      assistant: true,
    });

    expect(resolveSessionOpenTarget(link, "wt-sess")).toEqual({
      wsDir: "/home/max/repo",
      dir: "/home/max/repo",
      channelId: "ch_bugs",
      assistant: false,
    });

    expect(resolveSessionOpenTarget(link, "home-sh")).toEqual({
      wsDir: "/home/max",
      dir: "/home/max",
      channelId: "general",
      assistant: false,
    });

    expect(resolveSessionOpenTarget(link, "coord-0123456789ab-general")).toEqual({
      wsDir: "/home/max",
      dir: "/home/max",
      channelId: "general",
      assistant: false,
      openChannelOnly: true,
    });

    expect(resolveSessionOpenTarget(link, "missing")).toBeNull();
  });

  test("tabClaimed claims only live activeThread + owned on Home and workspace tabs", () => {
    const home: Tab = {
      ...homeTab("srv"),
      panes: ["stale-1"],
      activeThread: { kind: "live", name: "assistant" },
      owned: ["sh-4"],
    };
    expect(tabClaimed(home)).toEqual(["srv/assistant", "srv/sh-4"]);

    const wsAtChannelWithStalePanes: Tab = {
      server: "srv",
      dir: "/w/repo",
      panes: ["repo-1"],
      focus: 0,
      groups: [],
      owned: ["repo-owned"],
    };
    expect(tabClaimed(wsAtChannelWithStalePanes)).toEqual(["srv/repo-owned"]);

    const wsArchived: Tab = {
      ...wsAtChannelWithStalePanes,
      activeThread: { kind: "archived", sessionId: "uuid-1", harness: "claude" },
    };
    expect(tabClaimed(wsArchived)).toEqual(["srv/repo-owned"]);

    const wsLive: Tab = {
      ...wsAtChannelWithStalePanes,
      activeThread: { kind: "live", name: "repo-2" },
    };
    expect(tabClaimed(wsLive)).toEqual(["srv/repo-2", "srv/repo-owned"]);
  });

  test("parseCoordinatorChannelId and resolveSelectSessionAction route stale/reconnecting coordinator names to channel view", () => {
    expect(parseCoordinatorChannelId("coord-0123456789ab-general")).toBe("general");
    expect(parseCoordinatorChannelId("coord-0123456789ab-ch_12ab34cd")).toBe("ch_12ab34cd");
    expect(parseCoordinatorChannelId("repo-1")).toBeNull();
    expect(parseCoordinatorChannelId("coord-bad-general")).toBeNull();

    // Even when link.sessions is null or lacks the coordinator (reconnecting / auto-slept in flight), fallback routes to channel-only
    const emptyLink: Pick<ServerLink, "home" | "channels" | "sessions"> = {
      home: "/home/max",
      channels: null,
      sessions: null,
    };
    expect(
      resolveSelectSessionAction(emptyLink, {
        server: "srv",
        dir: "/home/max/repo",
        session: "coord-0123456789ab-ch_12ab34cd",
      }),
    ).toEqual({
      kind: "channel",
      server: "srv",
      wsDir: "/home/max/repo",
      channelId: "ch_12ab34cd",
    });

    expect(
      resolveSelectSessionAction(undefined, {
        server: "srv",
        session: "coord-0123456789ab-general",
      }),
    ).toEqual({
      kind: "channel",
      server: "srv",
      wsDir: "",
      channelId: "general",
    });

    // Non-coordinator missing from link.sessions still falls back to session open
    expect(
      resolveSelectSessionAction(emptyLink, {
        server: "srv",
        dir: "/home/max/repo",
        session: "repo-1",
      }),
    ).toEqual({
      kind: "session",
      server: "srv",
      dir: "/home/max/repo",
      session: "repo-1",
    });

    // Cross-window focusProject payload for a channel (no session) routes directly to channel view
    expect(
      resolveSelectSessionAction(emptyLink, {
        server: "srv",
        dir: "/home/max/repo",
        channelId: "ch_bugs",
      }),
    ).toEqual({
      kind: "channel",
      server: "srv",
      wsDir: "/home/max/repo",
      channelId: "ch_bugs",
    });
    expect(
      resolveSelectSessionAction(undefined, {
        server: "srv",
        channelId: "general",
      }),
    ).toEqual({
      kind: "channel",
      server: "srv",
      wsDir: "",
      channelId: "general",
    });
  });

  test("viewingChannelsForFrontTab returns channel key for any workspace channel feed including ~ without activeThread", () => {
    expect(viewingChannelsForFrontTab(null)).toEqual([]);
    expect(viewingChannelsForFrontTab(homeTab("srv"))).toEqual([]);

    const wsHome: Tab = { server: "srv", dir: "/home/max", panes: [], focus: 0, groups: [], channelId: "general" };
    expect(viewingChannelsForFrontTab(wsHome)).toEqual(["srv//home/max#general"]);

    const wsBugs: Tab = {
      server: "srv",
      dir: "/w/repo/",
      panes: [],
      focus: 0,
      groups: [],
      channelId: "ch_bugs",
    };
    expect(viewingChannelsForFrontTab(wsBugs)).toEqual(["srv//w/repo#ch_bugs"]);
    expect(viewingChannelsForFrontTab({ ...wsBugs, channelId: undefined })).toEqual([
      "srv//w/repo#general",
    ]);

    expect(
      viewingChannelsForFrontTab({ ...wsBugs, activeThread: { kind: "live", name: "repo-1" } }),
    ).toEqual([]);
    expect(
      viewingChannelsForFrontTab({ ...wsBugs, activeThread: { kind: "archived", sessionId: "uuid-1", harness: "claude" } }),
    ).toEqual([]);
    expect(viewingChannelsForFrontTab({ ...wsBugs, browserMode: true })).toEqual([]);
  });
});

describe("HomeList scheduled job alerts", () => {
  const mkHomeLink = (overrides: Partial<ServerLink> = {}): ServerLink =>
    ({
      id: 1,
      key: "srv",
      name: "Lab",
      home: "/home/max",
      status: "connected",
      error: "",
      sessions: [],
      ports: [],
      portsKnown: true,
      browserTabs: [],
      assistantOn: null,
      channels: {
        workspaces: {
          "/home/max/repo": { channels: [{ id: "ch_bugs", name: "bugs", createdAt: 1 }] },
        },
        bindings: {},
      },
      conn: null,
      api: null,
      ...overrides,
    }) as unknown as ServerLink;

  const mkPost = (overrides: Partial<BotPost> = {}): BotPost => ({
    id: "post_11111111",
    workspace: "/home/max/repo",
    channelId: "ch_bugs",
    jobId: "job_11111111",
    jobName: "Nightly tests",
    actionKind: "shell",
    status: "ok",
    startedAt: 1000,
    endedAt: 2000,
    summary: "All tests pass",
    ...overrides,
  });

  test("renders Scheduled job alerts for unread attention/error posts even with zero active sessions, and stays quiet on ok", () => {
    const errPost = mkPost({
      id: "post_err",
      status: "error",
      unread: true,
      jobName: "Suite check",
      summary: "Exit 1 in tests",
      endedAt: 5000,
    });
    const attnPost = mkPost({
      id: "post_attn",
      status: "attention",
      unread: true,
      channelId: "general",
      jobName: "Dependency audit",
      summary: "2 advisories found",
      endedAt: 4000,
    });
    const okPost = mkPost({
      id: "post_ok",
      status: "ok",
      unread: true as unknown as undefined,
      jobName: "Quiet lint",
      summary: "Clean",
    });

    const html = renderToStaticMarkup(
      createElement(HomeList, {
        links: [mkHomeLink({ botPosts: [errPost, attnPost, okPost] })],
        shown: true,
        onPick: () => {},
        onPickChannel: () => {},
      }),
    );

    expect(html).toContain("Scheduled job alerts");
    expect(html).toContain(">BOT<");
    expect(html).toContain("Suite check");
    expect(html).toContain("repo · #bugs");
    expect(html).toContain("Exit 1 in tests");
    expect(html).toContain("Dependency audit");
    expect(html).toContain("repo · #general");
    expect(html).toContain("2 advisories found");
    expect(html).not.toContain("Quiet lint");

    const quietHtml = renderToStaticMarkup(
      createElement(HomeList, {
        links: [mkHomeLink({ botPosts: [okPost] })],
        shown: true,
        onPick: () => {},
        onPickChannel: () => {},
      }),
    );
    expect(quietHtml).toBe("");
  });
});
