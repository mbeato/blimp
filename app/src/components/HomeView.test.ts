import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ActivityConversation, BotPost, ChannelsState, Session } from "../lib/api";
import type { ServerLink } from "../lib/connection";
import { homeTab, type Tab } from "../lib/tabs";
import { HomeView } from "./HomeView";

const mkSession = (overrides: Partial<Session> = {}): Session => ({
  name: "blimp-1",
  kind: "claude",
  harness: "claude",
  chat: true,
  pid: 1,
  clients: 0,
  created: 100,
  dir: "/home/max/blimp",
  cmd: "claude",
  sessionId: "live-uuid-1",
  title: "Fix Home rail",
  status: "idle",
  state: "working",
  updatedAt: 50_000,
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
    channels: { workspaces: {}, bindings: {} },
    botPosts: [],
    conn: null,
    api: null,
    ...overrides,
  }) as unknown as ServerLink;

const mkPost = (overrides: Partial<BotPost> = {}): BotPost => ({
  id: "post_1",
  workspace: "/home/max/blimp",
  channelId: "general",
  jobId: "job_1",
  jobName: "Nightly check",
  actionKind: "shell",
  status: "ok",
  startedAt: 40_000,
  endedAt: 41_000,
  summary: "All tests green",
  ...overrides,
});

test("HomeView renders live attention status and cross-workspace recent activity with workspace and channel pills", () => {
  const channels: ChannelsState = {
    workspaces: {
      "/home/max/characterquilt": {
        channels: [{ id: "ch_bugs", name: "bugs", createdAt: 1 }],
      },
    },
    bindings: {},
  };
  const live = mkSession({
    name: "wait-1",
    dir: "/home/max/blimp",
    title: "Approve migration",
    state: "waiting",
    prompt: { kind: "permission", summary: "Run migrate" },
  });
  const okPost = mkPost({
    id: "post_ok",
    workspace: "/home/max/characterquilt",
    channelId: "ch_bugs",
    jobName: "Lint check",
    summary: "Zero warnings",
  });
  const conv: ActivityConversation = {
    workspace: "/home/max",
    sessionId: "arch-home-1",
    title: "Check dotfiles",
    updatedAt: 45_000,
    harness: "codex",
    openingPrompt: "Inspect shell config",
  };
  const link = mkLink({ sessions: [live], channels, botPosts: [okPost] });
  const tabs: Tab[] = [homeTab("lab")];

  const html = renderToStaticMarkup(
    createElement(HomeView, {
      links: [link],
      homeLink: link,
      tabs,
      shown: true,
      activityByServer: { lab: { items: [conv], folders: [{ dir: "/home/max", lastUsed: 45_000 }] } },
      serverFilter: "all",
      onServerFilter: () => {},
      onBackToActivity: () => {},
      onRefreshActivity: () => {},
      onPickSession: () => {},
      onPickChannel: () => {},
      onPickArchived: () => {},
      onOpenFolder: () => {},
      onRemoveServer: () => {},
      onOpenPath: () => {},
      onOpenUrl: () => {},
      onNotice: () => {},
    }),
  );

  expect(html).toContain("Activity");
  expect(html).toContain("Needs you");
  expect(html).toContain("Approve migration");
  expect(html).toContain("Recent activity");
  expect(html).toContain("Check dotfiles");
  expect(html).toContain("Inspect shell config");
  expect(html).toContain(">~<");
  expect(html).toContain("Lint check");
  expect(html).toContain("characterquilt");
  expect(html).toContain("#bugs");
});

test("HomeView renders offline recovery notice when server is offline", () => {
  const offline = mkLink({
    key: "off",
    name: "RemoteBox",
    status: "offline",
    error: "Connection refused",
  });
  const html = renderToStaticMarkup(
    createElement(HomeView, {
      links: [offline],
      homeLink: offline,
      tabs: [homeTab("off")],
      shown: true,
      activityByServer: {},
      serverFilter: "all",
      onServerFilter: () => {},
      onBackToActivity: () => {},
      onRefreshActivity: () => {},
      onPickSession: () => {},
      onPickChannel: () => {},
      onPickArchived: () => {},
      onOpenFolder: () => {},
      onRemoveServer: () => {},
      onOpenPath: () => {},
      onOpenUrl: () => {},
      onNotice: () => {},
    }),
  );

  expect(html).toContain("RemoteBox");
  expect(html).toContain("Connection refused");
  expect(html).toContain("Try again");
});

test("HomeView renders Assistant header with Back to Activity button when activeAssistant is set", () => {
  const assistant = mkSession({
    name: "assistant",
    assistant: true,
    dir: "/home/max/.blimp/assistant",
    title: "Chief of Staff",
    state: "done",
  });
  const link = mkLink({ sessions: [assistant] });

  const html = renderToStaticMarkup(
    createElement(HomeView, {
      links: [link],
      homeLink: link,
      tabs: [homeTab("lab")],
      shown: true,
      activeAssistant: { link, session: assistant },
      activityByServer: {},
      serverFilter: "all",
      onServerFilter: () => {},
      onBackToActivity: () => {},
      onRefreshActivity: () => {},
      onPickSession: () => {},
      onPickChannel: () => {},
      onPickArchived: () => {},
      onOpenFolder: () => {},
      onRemoveServer: () => {},
      onOpenPath: () => {},
      onOpenUrl: () => {},
      onNotice: () => {},
    }),
  );

  expect(html).toContain("Activity");
  expect(html).toContain("Chief of Staff");
  expect(html).toContain("home-assistant-shell");
  expect(html).toContain("Back to Activity (⌘[)");
});

test("HomeView surfaces recent activity fetch errors with a Retry button instead of silent empty state", () => {
  const link = mkLink({ key: "lab", name: "Lab", status: "connected" });
  const html = renderToStaticMarkup(
    createElement(HomeView, {
      links: [link],
      homeLink: link,
      tabs: [homeTab("lab")],
      shown: true,
      activityByServer: { lab: { items: [], folders: [], loading: false, error: "502 Bad Gateway" } },
      serverFilter: "all",
      onServerFilter: () => {},
      onBackToActivity: () => {},
      onRefreshActivity: () => {},
      onPickSession: () => {},
      onPickChannel: () => {},
      onPickArchived: () => {},
      onOpenFolder: () => {},
      onRemoveServer: () => {},
      onOpenPath: () => {},
      onOpenUrl: () => {},
      onNotice: () => {},
    }),
  );

  expect(html).toContain("502 Bad Gateway");
  expect(html).toContain("Retry");
  expect(html).not.toContain("No recent activity across workspaces yet.");
});
