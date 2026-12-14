import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Api, type BotPost, type ChannelsState, type Conversation, type Session } from "../lib/api";
import type { ServerLink } from "../lib/connection";
import { ChannelSidebar } from "./ChannelSidebar";

const mkSession = (overrides: Partial<Session>): Session => ({
  name: "repo-1",
  kind: "claude",
  harness: "claude",
  pid: 1,
  clients: 0,
  created: 100,
  dir: "/w/repo",
  cmd: "claude",
  title: "Fix auth bug",
  status: "idle",
  state: "done",
  ...overrides,
});

const mkConv = (overrides: Partial<Conversation>): Conversation => ({
  sessionId: "11111111-1111-1111-1111-111111111111",
  title: "Archived thread title",
  updatedAt: 50_000,
  harness: "claude",
  ...overrides,
});

const mkLink = (overrides: Partial<ServerLink>): ServerLink =>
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
    conn: null,
    api: new Api({ id: "lab", base: "http://127.0.0.1:1", token: "t", home: "/home/max" }),
    ...overrides,
  }) as unknown as ServerLink;

test("ChannelSidebar workspace mode renders channels-only (#general first, custom order, badges, zero threads)", () => {
  const channels: ChannelsState = {
    workspaces: {
      "/w/repo": {
        channels: [
          { id: "ch_aaaaaaaa", name: "bugs", createdAt: 1 },
          { id: "ch_bbbbbbbb", name: "ops", createdAt: 2 },
        ],
        order: ["ch_bbbbbbbb", "ch_aaaaaaaa"],
      },
    },
    bindings: {},
  };

  const s1 = mkSession({
    name: "repo-wait",
    title: "Secret thread title that must stay out of sidebar",
    channelId: "ch_aaaaaaaa",
    state: "waiting",
    prompt: { kind: "permission" },
  });
  const s2 = mkSession({
    name: "repo-work",
    title: "Another thread title not in sidebar",
    channelId: "ch_bbbbbbbb",
    state: "working",
  });
  const archived = mkConv({
    sessionId: "22222222-2222-2222-2222-222222222222",
    title: "Archived conversation never in sidebar",
    channelId: "ch_bbbbbbbb",
    unread: true,
  });

  const link = mkLink({ sessions: [s1, s2], channels });

  const html = renderToStaticMarkup(
    createElement(ChannelSidebar, {
      mode: "workspace",
      link,
      dir: "/w/repo",
      multiServer: true,
      activeChannelId: "ch_aaaaaaaa",
      conversations: [archived],
      onSelectChannel: () => {},
      onNotice: () => {},
    }),
  );

  // Header shows workspace name and server pill; Channels section head + bottom row carry New channel affordances
  expect(html).toContain(">repo<");
  expect(html).toContain('class="ch-server-pill"');
  expect(html).toContain(">Lab<");
  expect(html).toContain('class="ch-section-head"');
  expect(html).toContain('aria-label="New channel"');
  expect(html).toContain('class="ch-add-row"');
  expect(html).toContain("<span>New channel</span>");
  expect(html).not.toContain("Update blimpd to create channels");
  const headHtml = html.slice(html.indexOf('class="ch-head"'), html.indexOf('class="ch-list"'));
  expect(headHtml).not.toContain('aria-label="New channel"');
  const listboxStart = html.indexOf('role="listbox"');
  const listboxEnd = html.indexOf('class="ch-add-row"');
  expect(listboxStart).toBeGreaterThan(-1);
  expect(listboxEnd).toBeGreaterThan(listboxStart);
  const listboxHtml = html.slice(listboxStart, listboxEnd);
  expect(listboxHtml).not.toContain("ch-section-add");
  expect(listboxHtml).not.toContain("ch-add-row");
  expect(html.indexOf("ch-section-add")).toBeLessThan(listboxStart);

  // Channel order: #general first, then saved order (#ops before #bugs)
  const generalIdx = html.indexOf('data-channel-id="general"');
  const opsIdx = html.indexOf('data-channel-id="ch_bbbbbbbb"');
  const bugsIdx = html.indexOf('data-channel-id="ch_aaaaaaaa"');
  expect(generalIdx).toBeGreaterThan(-1);
  expect(opsIdx).toBeGreaterThan(generalIdx);
  expect(bugsIdx).toBeGreaterThan(opsIdx);

  // Active row, unread row, waiting and unread dots, active count
  expect(html).toContain('data-channel-id="ch_aaaaaaaa"');
  expect(html).toContain('aria-selected="true"');
  expect(html).toContain("ch-row unread");
  expect(html).toContain('class="ch-state-dot waiting"');
  expect(html).toContain('class="unread-dot"');
  expect(html).toContain('class="ch-badge-count"');

  // Channels-only invariant: zero thread titles appear anywhere in sidebar
  expect(html).not.toContain("Secret thread title that must stay out of sidebar");
  expect(html).not.toContain("Another thread title not in sidebar");
  expect(html).not.toContain("Archived conversation never in sidebar");
});

test("ChannelSidebar workspace mode disables + with update tooltip when link.channels is null", () => {
  const link = mkLink({ channels: null });
  const html = renderToStaticMarkup(
    createElement(ChannelSidebar, {
      mode: "workspace",
      link,
      dir: "/w/repo",
      multiServer: false,
      activeChannelId: "general",
      conversations: [],
      onSelectChannel: () => {},
      onNotice: () => {},
    }),
  );

  expect(html).not.toContain("ch-server-pill");
  expect(html).toContain('title="Update blimpd to create channels"');
  expect(html).toMatch(/aria-label="New channel"[^>]*disabled=""/);
  expect(html).toMatch(/class="ch-add-row"[^>]*disabled=""/);
  expect(html).toContain('data-channel-id="general"');
});

test("ChannelSidebar home mode renders ServerSwitcher, Activity nav, AssistantGroup, and Workspaces list", () => {
  const assistant = mkSession({
    name: "assistant",
    assistant: true,
    dir: "/home/max/.blimp/assistant",
    title: "Chief of Staff",
    state: "done",
  });
  const waiting = mkSession({
    name: "blimp-1",
    dir: "/home/max/blimp",
    title: "Approve migration",
    state: "waiting",
    prompt: { kind: "permission" },
  });

  const homeLink = mkLink({
    key: "lab",
    name: "Lab",
    sessions: [assistant, waiting],
  });

  const html = renderToStaticMarkup(
    createElement(ChannelSidebar, {
      mode: "home",
      links: [homeLink],
      homeLink,
      activeView: "activity",
      workspaces: [
        {
          key: "lab\n/home/max/blimp",
          server: "lab",
          serverName: "Lab",
          dir: "/home/max/blimp",
          name: "blimp",
          where: "~/blimp",
          openTabIndex: 1,
          lastUsed: 5000,
          waiting: true,
          unread: false,
          activeCount: 1,
        },
        {
          key: "lab\n/home/max",
          server: "lab",
          serverName: "Lab",
          dir: "/home/max",
          name: "~",
          where: "~",
          openTabIndex: null,
          lastUsed: 4000,
          waiting: false,
          unread: true,
          activeCount: 0,
        },
      ],
      onSelectServer: () => {},
      onAddServer: () => {},
      onManageServers: () => {},
      onSelectActivity: () => {},
      onSelectWorkspace: () => {},
      onPickSession: () => {},
      onOpenFolder: () => {},
      onNewWindow: () => {},
      onShortcuts: () => {},
    }),
  );

  expect(html).toContain('aria-label="Servers"');
  expect(html).toContain("Activity");
  expect(html).toContain("Chief of Staff");
  expect(html).toContain("Workspaces");
  expect(html).toContain("blimp");
  expect(html).toContain(">~<");
  expect(html).toContain("Open Folder");
});

const mkBotPost = (overrides: Partial<BotPost> = {}): BotPost => ({
  id: "post_11111111",
  workspace: "/w/repo",
  channelId: "general",
  jobId: "job_11111111",
  jobName: "Nightly check",
  actionKind: "shell",
  status: "ok",
  startedAt: 1000,
  endedAt: 2000,
  summary: "All tests pass",
  ...overrides,
});

test("ChannelSidebar lights up unread dot for unread error/attention bot posts and stays quiet on ok/running/seen/offline", () => {
  const channels: ChannelsState = {
    workspaces: {
      "/w/repo": {
        channels: [
          { id: "ch_err", name: "alerts", createdAt: 1 },
          { id: "ch_attn", name: "audit", createdAt: 2 },
          { id: "ch_ok", name: "quiet", createdAt: 3 },
        ],
      },
    },
    bindings: {},
  };

  const botPosts: BotPost[] = [
    mkBotPost({ id: "p1", channelId: "ch_err", status: "error", unread: true, workspace: "/w/repo/" }),
    mkBotPost({ id: "p2", channelId: "ch_attn", status: "attention", unread: true }),
    mkBotPost({ id: "p3", channelId: "ch_ok", status: "ok", unread: true as unknown as undefined }),
    mkBotPost({ id: "p4", channelId: "ch_ok", status: "running", unread: true as unknown as undefined }),
    mkBotPost({ id: "p5", channelId: "general", status: "error", seenAt: 3000 }),
  ];

  const html = renderToStaticMarkup(
    createElement(ChannelSidebar, {
      mode: "workspace",
      link: mkLink({ channels, botPosts }),
      dir: "/w/repo",
      multiServer: false,
      activeChannelId: "general",
      conversations: [],
      onSelectChannel: () => {},
      onNotice: () => {},
    }),
  );

  // ch_err and ch_attn must have unread class and unread-dot, without waiting '?'
  expect(html).toMatch(/data-channel-id="ch_err"[^>]*class="ch-row unread"/);
  expect(html).toMatch(/data-channel-id="ch_attn"[^>]*class="ch-row unread"/);
  expect(html).not.toContain('class="ch-state-dot waiting"');

  // ch_ok and general (seen) stay completely quiet
  expect(html).not.toMatch(/data-channel-id="ch_ok"[^>]*unread/);
  expect(html).not.toMatch(/data-channel-id="general"[^>]*unread/);

  // Offline link ignores stale cached botPosts
  const offlineHtml = renderToStaticMarkup(
    createElement(ChannelSidebar, {
      mode: "workspace",
      link: mkLink({ status: "offline", channels, botPosts }),
      dir: "/w/repo",
      multiServer: false,
      activeChannelId: "general",
      conversations: [],
      onSelectChannel: () => {},
      onNotice: () => {},
    }),
  );
  expect(offlineHtml).not.toContain("unread-dot");
});
