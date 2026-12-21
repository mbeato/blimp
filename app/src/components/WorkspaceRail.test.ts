import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { BotPost, Session } from "../lib/api";
import type { ServerLink } from "../lib/connection";
import { homeTab, type Tab } from "../lib/tabs";
import { WorkspaceRail, workspaceMonogram } from "./WorkspaceRail";

const mkSession = (overrides: Partial<Session>): Session => ({
  name: "s1",
  kind: "claude",
  harness: "claude",
  pid: 1,
  clients: 0,
  created: 100,
  dir: "/home/max/blimp",
  cmd: "claude",
  title: "Fix rail",
  status: "idle",
  state: "done",
  ...overrides,
});

const mkLink = (overrides: Partial<ServerLink>): ServerLink =>
  ({
    id: 1,
    key: "box",
    name: "Box",
    home: "/home/max",
    status: "connected",
    error: "",
    sessions: [],
    ports: [],
    portsKnown: true,
    browserTabs: [],
    assistantOn: null,
    channels: null,
    conn: null,
    api: null,
    ...overrides,
  }) as unknown as ServerLink;

test("workspaceMonogram extracts initials for hyphen/underscore words, first two letters, or ~ for server home", () => {
  expect(workspaceMonogram("/w/characterquilt")).toBe("CH");
  expect(workspaceMonogram("/w/recense-next")).toBe("RN");
  expect(workspaceMonogram("/w/my_app")).toBe("MA");
  expect(workspaceMonogram("/w/.blimp")).toBe("BL");
  expect(workspaceMonogram("/w/a")).toBe("A");
  expect(workspaceMonogram("/")).toBe("/");
  expect(workspaceMonogram("/home/max", "/home/max")).toBe("~");
  expect(workspaceMonogram("/home/max/", "/home/max")).toBe("~");
  expect(workspaceMonogram("/home/max/blimp", "/home/max")).toBe("BL");
});

test("WorkspaceRail renders Home badge from connected servers, workspace monograms, status dots, and tooltips", () => {
  const srv1 = mkLink({
    key: "srv1",
    name: "Lab",
    home: "/home/max",
    status: "connected",
    sessions: [
      mkSession({ name: "w1", dir: "/home/max/recense-next", state: "waiting", prompt: { kind: "permission" } }),
      mkSession({ name: "u1", dir: "/home/max/blimp", state: "done", unread: true }),
      mkSession({
        name: "wt1",
        dir: "/home/max/characterquilt/.worktrees/wt",
        workspaceDir: "/home/max/characterquilt",
        state: "waiting",
        prompt: { kind: "question" },
      }),
    ],
  });
  const srv2 = mkLink({
    key: "srv2",
    name: "OfflineBox",
    home: "/home/max",
    status: "offline",
    sessions: [mkSession({ name: "stale", dir: "/home/max/other", state: "waiting", prompt: { kind: "permission" } })],
  });

  const links = new Map<string, ServerLink>([
    [srv1.key, srv1],
    [srv2.key, srv2],
  ]);
  const tabs: Tab[] = [
    homeTab("srv1"),
    { server: "srv1", dir: "/home/max/recense-next", panes: [], focus: 0, groups: [] },
    { server: "srv1", dir: "/home/max/blimp", panes: [], focus: 0, groups: [] },
    { server: "srv1", dir: "/home/max/characterquilt", panes: [], focus: 0, groups: [] },
    { server: "srv2", dir: "/home/max/other", panes: [], focus: 0, groups: [] },
  ];

  const html = renderToStaticMarkup(
    createElement(WorkspaceRail, {
      links,
      linkList: [srv1, srv2],
      tabs,
      active: 1,
      connectedCount: 1,
      onSelect: () => {},
      onReorder: () => {},
      onClose: () => {},
      onAddFolder: () => {},
      onOpenUsage: () => {},
      onManageServers: () => {},
      onOpenSettings: () => {},
    }),
  );

  // Global waiting count ignores offline srv2's stale session -> 2 waiting across connected servers
  expect(html).toContain('class="ws-badge"');
  expect(html).toContain(">2<");
  expect(html).toContain("Home (⌘1) · 2 waiting for you");

  // Workspace monograms and active pill state
  expect(html).toContain(">RN<");
  expect(html).toContain(">BL<");
  expect(html).toContain(">CH<");
  expect(html).toContain(">OT<");
  expect(html).toContain("ws-dot waiting");
  expect(html).toContain("ws-dot unread");
  expect(html).toContain("ws-tile offline");
  expect(html).toContain("~/recense-next · Lab");
  expect(html).toContain("Open Folder… (⌘O)");
});

test("WorkspaceRail disables Open Folder and Usage when connectedCount is 0", () => {
  const srv = mkLink({ key: "srv", name: "Lab", status: "offline", sessions: null });
  const links = new Map([[srv.key, srv]]);
  const html = renderToStaticMarkup(
    createElement(WorkspaceRail, {
      links,
      linkList: [srv],
      tabs: [homeTab("srv")],
      active: 0,
      connectedCount: 0,
      onSelect: () => {},
      onReorder: () => {},
      onClose: () => {},
      onAddFolder: () => {},
      onOpenUsage: () => {},
      onManageServers: () => {},
      onOpenSettings: () => {},
    }),
  );

  expect(html).not.toContain("ws-badge");
  expect(html).toMatch(/class="ws-add"[^>]*disabled=""/);
  expect(html).toMatch(/aria-label="Usage"[^>]*disabled=""/);
});

test("WorkspaceRail renders waiting and unread dots for channel coordinators in a workspace", () => {
  const srv = mkLink({
    key: "srv",
    name: "Lab",
    home: "/home/max",
    status: "connected",
    sessions: [
      mkSession({
        name: "coord-111111111111-ch_bugs",
        dir: "/home/max/.blimp/coordinators/111111111111/ch_bugs",
        state: "waiting",
        prompt: { kind: "permission" },
        coordinator: { workspace: "/home/max/repo-wait", channelId: "ch_bugs" },
      }),
      mkSession({
        name: "coord-222222222222-general",
        dir: "/home/max/.blimp/coordinators/222222222222/general",
        state: "done",
        unread: true,
        coordinator: { workspace: "/home/max/repo-unread", channelId: "general" },
      }),
    ],
  });
  const links = new Map([[srv.key, srv]]);
  const tabs: Tab[] = [
    homeTab("srv"),
    { server: "srv", dir: "/home/max/repo-wait", panes: [], focus: 0, groups: [] },
    { server: "srv", dir: "/home/max/repo-unread", panes: [], focus: 0, groups: [] },
  ];

  const html = renderToStaticMarkup(
    createElement(WorkspaceRail, {
      links,
      linkList: [srv],
      tabs,
      active: 0,
      connectedCount: 1,
      onSelect: () => {},
      onReorder: () => {},
      onClose: () => {},
      onAddFolder: () => {},
      onOpenUsage: () => {},
      onManageServers: () => {},
      onOpenSettings: () => {},
    }),
  );

  expect(html).toContain("Home (⌘1) · 1 waiting for you");
  expect(html).toContain('aria-label="repo-wait, waiting for you"');
  expect(html).toContain("ws-dot waiting");
  expect(html).toContain('aria-label="repo-unread, unread"');
  expect(html).toContain("ws-dot unread");
});

const mkBotPost = (overrides: Partial<BotPost> = {}): BotPost => ({
  id: "post_11111111",
  workspace: "/home/max/repo-err",
  channelId: "general",
  jobId: "job_11111111",
  jobName: "Nightly check",
  actionKind: "shell",
  status: "ok",
  startedAt: 1000,
  endedAt: 2000,
  summary: "Clean",
  ...overrides,
});

test("WorkspaceRail counts unread error/attention bot alerts in Home badge and lights workspace dot while staying quiet on ok/offline", () => {
  const srv = mkLink({
    key: "srv",
    name: "Lab",
    home: "/home/max",
    status: "connected",
    botPosts: [
      mkBotPost({ id: "p_err", workspace: "/home/max/repo-err/", status: "error", unread: true }),
      mkBotPost({ id: "p_ok", workspace: "/home/max/repo-ok", status: "ok", unread: true as unknown as undefined }),
      mkBotPost({ id: "p_run", workspace: "/home/max/repo-ok", status: "running", unread: true as unknown as undefined }),
      mkBotPost({ id: "p_seen", workspace: "/home/max/repo-ok", status: "error", seenAt: 2500 }),
    ],
  });
  const offlineSrv = mkLink({
    key: "off",
    name: "Offline",
    home: "/home/max",
    status: "offline",
    botPosts: [mkBotPost({ id: "p_off", workspace: "/home/max/repo-off", status: "error", unread: true })],
  });

  const links = new Map([
    [srv.key, srv],
    [offlineSrv.key, offlineSrv],
  ]);
  const tabs: Tab[] = [
    homeTab("srv"),
    { server: "srv", dir: "/home/max/repo-err", panes: [], focus: 0, groups: [] },
    { server: "srv", dir: "/home/max/repo-ok", panes: [], focus: 0, groups: [] },
    { server: "off", dir: "/home/max/repo-off", panes: [], focus: 0, groups: [] },
  ];

  const html = renderToStaticMarkup(
    createElement(WorkspaceRail, {
      links,
      linkList: [srv, offlineSrv],
      tabs,
      active: 0,
      connectedCount: 1,
      onSelect: () => {},
      onReorder: () => {},
      onClose: () => {},
      onAddFolder: () => {},
      onOpenUsage: () => {},
      onManageServers: () => {},
      onOpenSettings: () => {},
    }),
  );

  // Home badge counts 1 connected unread error bot alert (ignoring ok/running/seen/offline)
  expect(html).toContain('class="ws-badge"');
  expect(html).toContain(">1<");
  expect(html).toContain("Home (⌘1) · 1 scheduled job alert");
  // Workspace with unread error bot post gets unread dot (never amber waiting dot)
  expect(html).toContain("ws-dot unread");
  expect(html).not.toContain("ws-dot waiting");
  expect(html).toContain('aria-label="repo-err on Lab, scheduled job alert"');
  // Quiet workspace with only ok/running/seen bot posts has NO dot
  expect(html).toContain('aria-label="repo-ok on Lab"');
  expect(html).toContain('aria-label="repo-off on Offline"');
});

test("WorkspaceRail renders ~ monogram and label for server home folder workspace tile", () => {
  const srv = mkLink({ key: "srv", name: "Lab", home: "/home/max", status: "connected" });
  const tabs: Tab[] = [
    homeTab("srv"),
    { server: "srv", dir: "/home/max", panes: [], focus: 0, groups: [] },
    { server: "srv", dir: "/home/max/blimp", panes: [], focus: 0, groups: [] },
  ];
  const html = renderToStaticMarkup(
    createElement(WorkspaceRail, {
      links: new Map([[srv.key, srv]]),
      linkList: [srv],
      tabs,
      active: 1,
      connectedCount: 1,
      onSelect: () => {},
      onReorder: () => {},
      onClose: () => {},
      onAddFolder: () => {},
      onOpenUsage: () => {},
      onManageServers: () => {},
      onOpenSettings: () => {},
    }),
  );
  expect(html).toContain(">~<");
  expect(html).toContain('aria-label="~"');
  expect(html).toContain(">BL<");
});

test("WorkspaceRail marks only News active when newsActive is true", () => {
  const srv = mkLink({ key: "srv", name: "Lab", home: "/home/max", status: "connected" });
  const tabs: Tab[] = [
    homeTab("srv"),
    { server: "srv", dir: "/home/max/blimp", panes: [], focus: 0, groups: [] },
  ];

  const htmlHome = renderToStaticMarkup(
    createElement(WorkspaceRail, {
      links: new Map([[srv.key, srv]]),
      linkList: [srv],
      tabs,
      active: 0,
      connectedCount: 1,
      newsActive: true,
      onOpenNews: () => {},
      onSelect: () => {},
      onReorder: () => {},
      onClose: () => {},
      onAddFolder: () => {},
      onOpenUsage: () => {},
      onManageServers: () => {},
      onOpenSettings: () => {},
    }),
  );
  expect(htmlHome).toMatch(/class="ws-util-btn active"[^>]*aria-label="News"[^>]*aria-current="page"/);
  expect(htmlHome.match(/aria-current="page"/g)?.length).toBe(1);
  expect(htmlHome).not.toContain('class="ws-tile ws-home active"');

  const htmlWs = renderToStaticMarkup(
    createElement(WorkspaceRail, {
      links: new Map([[srv.key, srv]]),
      linkList: [srv],
      tabs,
      active: 1,
      connectedCount: 1,
      newsActive: true,
      onOpenNews: () => {},
      onSelect: () => {},
      onReorder: () => {},
      onClose: () => {},
      onAddFolder: () => {},
      onOpenUsage: () => {},
      onManageServers: () => {},
      onOpenSettings: () => {},
    }),
  );
  expect(htmlWs).toMatch(/class="ws-util-btn active"[^>]*aria-label="News"[^>]*aria-current="page"/);
  expect(htmlWs.match(/aria-current="page"/g)?.length).toBe(1);
  expect(htmlWs).not.toContain('class="ws-tile active"');
});
