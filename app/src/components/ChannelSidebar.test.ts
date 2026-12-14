import { afterEach, describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Api, type BotPost, type ChannelsState, type Conversation, type Session } from "../lib/api";
import type { ServerLink } from "../lib/connection";
import type { ThreadRef } from "../lib/tabs";
import { ChannelSidebar, COLLAPSED_CHANNELS_KEY, collapsedChannelKey } from "./ChannelSidebar";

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
    conn: null,
    api: new Api({ id: "lab", base: "http://127.0.0.1:1", token: "t", home: "/home/max" }),
    ...overrides,
  }) as unknown as ServerLink;

const wsProps = (
  overrides: Partial<{
    link: ServerLink;
    dir: string;
    multiServer: boolean;
    activeChannelId: string;
    activeThread?: ThreadRef;
    conversations: Conversation[];
  }> = {},
) => ({
  mode: "workspace" as const,
  link: mkLink(),
  dir: "/w/repo",
  multiServer: false,
  activeChannelId: "general",
  conversations: [] as Conversation[],
  onSelectChannel: () => {},
  onOpenThread: () => {},
  onNewSessionInChannel: () => {},
  onArchiveSession: () => {},
  onTogglePinSession: () => {},
  onMoveSessionToChannel: () => {},
  onNotice: () => {},
  ...overrides,
});

const origLocalStorage = (globalThis as { localStorage?: Storage }).localStorage;

function setMockStorage(entries: Record<string, string> | "throw") {
  const store = new Map(entries === "throw" ? [] : Object.entries(entries));
  (globalThis as { localStorage?: Storage }).localStorage = {
    get length() {
      return store.size;
    },
    clear: () => store.clear(),
    key: (i: number) => [...store.keys()][i] ?? null,
    getItem: (k: string) => {
      if (entries === "throw") throw new Error("storage blocked");
      return store.get(k) ?? null;
    },
    setItem: (k: string, v: string) => {
      if (entries === "throw") throw new Error("storage blocked");
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
  };
}

afterEach(() => {
  if (origLocalStorage === undefined) {
    delete (globalThis as { localStorage?: Storage }).localStorage;
  } else {
    (globalThis as { localStorage?: Storage }).localStorage = origLocalStorage;
  }
});

function hasNestedButton(html: string): boolean {
  let depth = 0;
  const tagRe = /<\/?button\b[^>]*>/g;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(html))) {
    if (m[0].startsWith("</")) depth--;
    else {
      depth++;
      if (depth > 1) return true;
    }
  }
  return false;
}

describe("ChannelSidebar workspace mode", () => {
  test("renders channels in order with nested live sessions, excludes archived/coordinator/assistant, and never nests buttons", () => {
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

    const sBugsWait = mkSession({
      name: "repo-wait",
      title: "Approve migration",
      channelId: "ch_aaaaaaaa",
      state: "waiting",
      waitingFor: "Run db migrate?",
      created: 100,
      updatedAt: 2000,
    });
    const sBugsWork = mkSession({
      name: "repo-work",
      title: "Refactor auth",
      channelId: "ch_aaaaaaaa",
      state: "working",
      created: 300,
      updatedAt: 3000,
    });
    const sBugsDone = mkSession({
      name: "repo-done",
      title: "Clean up lint",
      channelId: "ch_aaaaaaaa",
      state: "done",
      created: 200,
      updatedAt: 5000,
    });
    const sGen = mkSession({
      name: "repo-gen",
      title: "General task",
      channelId: "general",
      state: "done",
      unread: true,
      created: 150,
    });
    const coord = mkSession({
      name: "coord-1234567890ab-ch_aaaaaaaa",
      dir: "/home/max/.blimp/coordinators/1234567890ab/ch_aaaaaaaa",
      title: "Coordinator never listed",
      coordinator: { workspace: "/w/repo", channelId: "ch_aaaaaaaa" },
    });
    const assistant = mkSession({
      name: "assistant",
      dir: "/home/max/.blimp/assistant",
      title: "Assistant never listed",
      assistant: true,
    });
    const archived = mkConv({
      sessionId: "22222222-2222-2222-2222-222222222222",
      title: "Archived conversation never in sidebar",
      channelId: "ch_bbbbbbbb",
      unread: true,
    });

    const link = mkLink({ sessions: [sBugsDone, sBugsWork, sBugsWait, sGen, coord, assistant], channels });

    const html = renderToStaticMarkup(
      createElement(
        ChannelSidebar,
        wsProps({
          link,
          multiServer: true,
          activeChannelId: "ch_aaaaaaaa",
          conversations: [archived],
        }),
      ),
    );

    expect(hasNestedButton(html)).toBe(false);

    // Header & section chrome
    expect(html).toContain(">repo<");
    expect(html).toContain('class="ch-server-pill"');
    expect(html).toContain(">Lab<");
    expect(html).toContain('class="ch-section-head"');
    expect(html).toContain('aria-label="New channel"');
    expect(html).toContain('class="ch-add-row"');
    expect(html).not.toContain("Update blimpd to create channels");

    // Channel order: #general first, then saved order (#ops before #bugs)
    const generalIdx = html.indexOf('data-channel-id="general"');
    const opsIdx = html.indexOf('data-channel-id="ch_bbbbbbbb"');
    const bugsIdx = html.indexOf('data-channel-id="ch_aaaaaaaa"');
    expect(generalIdx).toBeGreaterThan(-1);
    expect(opsIdx).toBeGreaterThan(generalIdx);
    expect(bugsIdx).toBeGreaterThan(opsIdx);

    // Custom channel .ch-group carries data-custom-channel="true"; #general does not
    expect(html).toContain('<div class="ch-group"><div class="ch-row ch-ws-row');
    expect(html.match(/class="ch-group" data-custom-channel="true"/g)).toHaveLength(2);

    // Nested live sessions appear underneath their parent channels in sorted order
    const genSessIdx = html.indexOf('data-channel-session="repo-gen"');
    const waitIdx = html.indexOf('data-channel-session="repo-wait"');
    const workIdx = html.indexOf('data-channel-session="repo-work"');
    const doneIdx = html.indexOf('data-channel-session="repo-done"');
    expect(genSessIdx).toBeGreaterThan(generalIdx);
    expect(genSessIdx).toBeLessThan(opsIdx);
    expect(waitIdx).toBeGreaterThan(bugsIdx);
    expect(workIdx).toBeGreaterThan(waitIdx);
    expect(doneIdx).toBeGreaterThan(workIdx);

    // Chevron toggles exist for #general and #bugs (with live sessions), spacer for #ops (0 live sessions)
    expect(html).toContain('aria-label="Collapse #general"');
    expect(html).toContain('aria-label="Collapse #bugs"');
    expect(html).not.toContain('aria-label="Collapse #ops"');
    expect(html).toContain('class="ch-chevron-spacer"');

    // Hover + buttons and archive x buttons
    expect(html).toContain('aria-label="New session in #general"');
    expect(html).toContain('aria-label="New session in #bugs"');
    expect(html).toContain('aria-label="Archive Approve migration"');
    expect(html).toContain('aria-label="Archive Refactor auth"');

    // Coordinators, Assistant, and archived threads stay out of nested session rows
    expect(html).not.toContain("Coordinator never listed");
    expect(html).not.toContain("Assistant never listed");
    expect(html).not.toContain("Archived conversation never in sidebar");
  });

  test("pairs the channel logo with the live state and keeps shell rows to one icon", () => {
    const link = mkLink({
      sessions: [
        mkSession({ name: "worker", kind: "codex", harness: "codex", state: "working" }),
        mkSession({ name: "review", model: "glm-5.4", state: "waiting", waitingFor: "Approve changes?" }),
        mkSession({ name: "shell", kind: "shell", harness: "shell", state: "unknown" }),
      ],
    });
    const html = renderToStaticMarkup(createElement(ChannelSidebar, wsProps({ link })));

    expect(html).toMatch(/ch-thread-mark harness-codex[^>]*><svg class="harness-logo".*?<span class="ch-state-dot working"/);
    expect(html).toMatch(/ch-thread-mark harness-glm[^>]*><svg class="harness-logo".*?<span class="ch-state-dot waiting"/);
    expect(html).toContain('aria-description="Approve changes?"');
    expect(html.match(/class="harness-logo"/g)).toHaveLength(3);
    expect(html.match(/class="ch-state-dot /g)).toHaveLength(2);
  });

  test("shortens automatic labels only and keeps full titles for session actions", () => {
    const link = mkLink({
      sessions: [
        mkSession({ name: "codex", kind: "codex", harness: "codex", title: "Can you fix the upload preview in chat?" }),
        mkSession({ name: "neon", kind: "antigravity", harness: "antigravity", title: "Improve the sidebar keyboard navigation" }),
        mkSession({ name: "old", title: "Inline Chat Image Rendering" }),
        mkSession({ name: "short", title: "Fix the sidebar" }),
        mkSession({ name: "mine", localTitle: "My private session name" }),
        mkSession({ name: "renamed", title: "My Claude session name", customTitle: true }),
      ],
    });
    const html = renderToStaticMarkup(createElement(ChannelSidebar, wsProps({ link })));
    expect(html).toContain(">fix upload preview<");
    expect(html).toContain('aria-label="Archive Can you fix the upload preview in chat?"');
    expect(html).toContain(">sidebar keyboard navigation<");
    expect(html).toContain(">Inline Chat Image<");
    expect(html).toContain(">Fix the sidebar<");
    expect(html).toContain(">My private session name<");
    expect(html).toContain(">My Claude session name<");
  });

  test("describes pending input on the single-line row only while waiting", () => {
    const link = mkLink({
      sessions: [
        mkSession({
          name: "s-wait-explicit",
          title: "Needs approval",
          state: "waiting",
          waitingFor: "Approve git push?",
          created: 100,
          updatedAt: 1000,
        }),
        mkSession({
          name: "s-wait-prompt",
          title: "Needs answer",
          state: "waiting",
          prompt: { kind: "question", summary: "Pick target branch" },
          created: 101,
          updatedAt: 2000,
        }),
        mkSession({
          name: "s-wait-fallback",
          title: "Needs input",
          state: "waiting",
          created: 102,
          updatedAt: 3000,
        }),
        mkSession({
          name: "s-working",
          title: "Running tests",
          state: "working",
          waitingFor: "stale text should not show",
          created: 200,
        }),
        mkSession({
          name: "s-unread",
          title: "Unread done",
          state: "done",
          unread: true,
          created: 190,
        }),
      ],
    });

    const html = renderToStaticMarkup(createElement(ChannelSidebar, wsProps({ link })));

    expect(html.match(/aria-description=/g)).toHaveLength(3);
    expect(html).toContain('aria-description="Approve git push?"');
    expect(html).toContain('aria-description="Pick target branch"');
    expect(html).toContain('aria-description="Waiting for answer"');
    expect(html).not.toContain("stale text should not show");
  });

  test("highlights #channel on feed/archived, highlights only live session when expanded, and highlights collapsed #channel when collapsed", () => {
    const channels: ChannelsState = {
      workspaces: {
        "/w/repo": {
          channels: [{ id: "ch_bugs", name: "bugs", createdAt: 1 }],
          order: ["ch_bugs"],
        },
      },
      bindings: {},
    };
    const s1 = mkSession({ name: "s1", title: "Live bug fix", channelId: "ch_bugs", state: "working", created: 200 });
    const link = mkLink({ sessions: [s1], channels });

    // 1. Channel feed (no activeThread): #bugs row is active, s1 is not
    const feedHtml = renderToStaticMarkup(
      createElement(ChannelSidebar, wsProps({ link, activeChannelId: "ch_bugs" })),
    );
    const bugsGroupFeed = feedHtml.slice(feedHtml.indexOf('data-custom-channel="true"'));
    expect(bugsGroupFeed).toContain('class="ch-row ch-ws-row active"');
    expect(bugsGroupFeed).toMatch(/data-channel-id="ch_bugs"[^>]*aria-selected="true"/);
    expect(bugsGroupFeed).toContain('data-channel-session="s1" class="ch-thread-row"');

    // 2. Archived thread: #bugs row remains active
    const archHtml = renderToStaticMarkup(
      createElement(
        ChannelSidebar,
        wsProps({
          link,
          activeChannelId: "ch_bugs",
          activeThread: { kind: "archived", sessionId: "arch-1", harness: "claude" },
        }),
      ),
    );
    const bugsGroupArch = archHtml.slice(archHtml.indexOf('data-custom-channel="true"'));
    expect(bugsGroupArch).toContain('class="ch-row ch-ws-row active"');

    // 3. Live thread inside expanded channel: ONLY s1 row is active, #bugs row is NOT active
    const liveExpandedHtml = renderToStaticMarkup(
      createElement(
        ChannelSidebar,
        wsProps({
          link,
          activeChannelId: "ch_bugs",
          activeThread: { kind: "live", name: "s1" },
        }),
      ),
    );
    const bugsGroupExpanded = liveExpandedHtml.slice(liveExpandedHtml.indexOf('data-custom-channel="true"'));
    expect(bugsGroupExpanded).not.toContain('class="ch-row ch-ws-row active"');
    expect(bugsGroupExpanded).toMatch(/data-channel-id="ch_bugs"[^>]*aria-selected="false"/);
    expect(bugsGroupExpanded).toContain('data-channel-session="s1" class="ch-thread-row active"');
    expect(bugsGroupExpanded).toMatch(/class="ch-thread-row active"[\s\S]*aria-selected="true"/);

    // 4. Live thread inside collapsed channel: .ch-threads hidden and collapsed #bugs row takes active
    setMockStorage({
      [COLLAPSED_CHANNELS_KEY]: JSON.stringify([collapsedChannelKey("lab", "/w/repo", "ch_bugs")]),
    });
    const liveCollapsedHtml = renderToStaticMarkup(
      createElement(
        ChannelSidebar,
        wsProps({
          link,
          activeChannelId: "ch_bugs",
          activeThread: { kind: "live", name: "s1" },
        }),
      ),
    );
    const bugsGroupCollapsed = liveCollapsedHtml.slice(liveCollapsedHtml.indexOf('data-custom-channel="true"'));
    expect(bugsGroupCollapsed).not.toContain('class="ch-threads"');
    expect(bugsGroupCollapsed).not.toContain('data-channel-session="s1"');
    expect(bugsGroupCollapsed).toContain('class="ch-chevron collapsed"');
    expect(bugsGroupCollapsed).toContain('aria-expanded="false"');
    expect(bugsGroupCollapsed).toContain('aria-label="Expand #bugs"');
    expect(bugsGroupCollapsed).toContain('class="ch-row ch-ws-row active"');
    expect(bugsGroupCollapsed).toMatch(/data-channel-id="ch_bugs"[^>]*aria-selected="true"/);
  });

  test("smart parent badges suppress live-session badges when expanded, keep channel-own badges, and roll up when collapsed", () => {
    const sWaitUnread = mkSession({
      name: "s-wu",
      title: "Needs review",
      channelId: "general",
      state: "waiting",
      unread: true,
      created: 200,
    });
    const sWork = mkSession({
      name: "s-work",
      title: "Building",
      channelId: "general",
      state: "working",
      created: 100,
    });

    // Expanded with only live-session waiting/unread: #general row shows NO .ch-badges and NO unread class
    const expandedHtml = renderToStaticMarkup(
      createElement(
        ChannelSidebar,
        wsProps({
          link: mkLink({ sessions: [sWaitUnread, sWork] }),
          activeChannelId: "general",
        }),
      ),
    );
    const expandedRowHtml = expandedHtml.slice(0, expandedHtml.indexOf('class="ch-threads"'));
    expect(expandedRowHtml).not.toContain('class="ch-badges"');
    expect(expandedRowHtml).not.toContain("ch-ws-row active unread");
    expect(expandedRowHtml).not.toContain("ch-badge-count");

    // Expanded with live session + unread bot alert: #general row shows unread-dot, still no active count or waiting dot
    const expandedBotHtml = renderToStaticMarkup(
      createElement(
        ChannelSidebar,
        wsProps({
          link: mkLink({
            sessions: [sWaitUnread],
            botPosts: [mkBotPost({ id: "bp-1", channelId: "general", status: "error", unread: true })],
          }),
          activeChannelId: "general",
        }),
      ),
    );
    const expandedBotRowHtml = expandedBotHtml.slice(0, expandedBotHtml.indexOf('class="ch-threads"'));
    expect(expandedBotRowHtml).toContain("ch-row ch-ws-row active unread");
    expect(expandedBotRowHtml).toContain('class="ch-badges"');
    expect(expandedBotRowHtml).toContain('class="unread-dot"');
    expect(expandedBotRowHtml).not.toContain('class="ch-state-dot waiting"');
    expect(expandedBotRowHtml).not.toContain('class="ch-badge-count"');

    // Collapsed with live sessions: #general row rolls up waiting, unread, and activeCount=2
    setMockStorage({
      [COLLAPSED_CHANNELS_KEY]: JSON.stringify([collapsedChannelKey("lab", "/w/repo", "general")]),
    });
    const collapsedHtml = renderToStaticMarkup(
      createElement(
        ChannelSidebar,
        wsProps({
          link: mkLink({ sessions: [sWaitUnread, sWork] }),
          activeChannelId: "general",
        }),
      ),
    );
    expect(collapsedHtml).not.toContain('class="ch-threads"');
    expect(collapsedHtml).toContain("ch-row ch-ws-row active unread");
    expect(collapsedHtml).toContain('class="ch-badges"');
    expect(collapsedHtml).toContain('class="ch-state-dot waiting"');
    expect(collapsedHtml).toContain('class="unread-dot"');
    expect(collapsedHtml).toContain('class="ch-badge-count" title="2 active">2<');
  });

  test("handles corrupt or inaccessible localStorage safely by defaulting to expanded", () => {
    const link = mkLink({ sessions: [mkSession({ name: "s1", title: "Visible thread" })] });

    setMockStorage({ [COLLAPSED_CHANNELS_KEY]: "{not valid json" });
    const badJsonHtml = renderToStaticMarkup(createElement(ChannelSidebar, wsProps({ link })));
    expect(badJsonHtml).toContain('data-channel-session="s1"');

    setMockStorage("throw");
    const throwHtml = renderToStaticMarkup(createElement(ChannelSidebar, wsProps({ link })));
    expect(throwHtml).toContain('data-channel-session="s1"');
  });

  test("disables + with update tooltip when link.channels is null and disables session buttons when offline", () => {
    const link = mkLink({ channels: null, api: null, status: "offline" });
    const html = renderToStaticMarkup(createElement(ChannelSidebar, wsProps({ link })));

    expect(html).not.toContain("ch-server-pill");
    expect(html).toContain('title="Update blimpd to create channels"');
    expect(html).toMatch(/aria-label="New channel"[^>]*disabled=""/);
    expect(html).toMatch(/class="ch-add-row"[^>]*disabled=""/);
    expect(html).toMatch(/aria-label="New session in #general"[^>]*disabled=""/);
    expect(html).toContain('data-channel-id="general"');
  });

  test("lights up unread dot for unread error/attention bot posts and stays quiet on ok/running/seen/offline", () => {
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
      createElement(ChannelSidebar, wsProps({ link: mkLink({ channels, botPosts }) })),
    );

    // ch_err and ch_attn must have unread class on their .ch-ws-row and unread-dot, without waiting dot
    expect(html).toMatch(/class="ch-row ch-ws-row unread"[\s\S]*?data-channel-id="ch_err"/);
    expect(html).toMatch(/class="ch-row ch-ws-row unread"[\s\S]*?data-channel-id="ch_attn"/);
    expect(html).not.toContain('class="ch-state-dot waiting"');

    // ch_ok and general (seen) stay completely quiet
    expect(html).not.toMatch(/class="ch-row ch-ws-row[^"]*unread"[\s\S]{0,220}data-channel-id="ch_ok"/);
    expect(html).not.toMatch(/class="ch-row ch-ws-row[^"]*unread"[\s\S]{0,220}data-channel-id="general"/);

    // Offline link ignores stale cached botPosts
    const offlineHtml = renderToStaticMarkup(
      createElement(ChannelSidebar, wsProps({ link: mkLink({ status: "offline", channels, botPosts }) })),
    );
    expect(offlineHtml).not.toContain("unread-dot");
  });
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

  expect(hasNestedButton(html)).toBe(false);
  expect(html).toContain('aria-label="Servers"');
  expect(html).toContain("Activity");
  expect(html).toContain("Chief of Staff");
  expect(html).toContain("Workspaces");
  expect(html).toContain("blimp");
  expect(html).toContain(">~<");
  expect(html).toContain("Open Folder");
  expect(html).toContain('class="ch-row ch-home-nav-row active"');
  expect(html).toContain('class="ch-row ch-home-ws-row"');
  expect(html).toContain('class="ch-row ch-home-ws-row unread"');
});
