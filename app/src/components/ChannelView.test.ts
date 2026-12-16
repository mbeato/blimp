import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Api, ApiError, type BotPost, type Channel, type Conversation, type ScheduledJob, type Session } from "../lib/api";
import { buildChannelTimeline, type ChannelThreadItem } from "../lib/channels";
import type { ChatMessage } from "../lib/chat";
import type { Row } from "../lib/chatrows";
import type { ServerLink } from "../lib/connection";
import { Icon } from "./ChatIcons";
import { HarnessLogo } from "./HarnessLogo";
import { LinksContext, type ChatLinks } from "./ChatMessageView";
import {
  ChannelView,
  CoordinatorTimelineRow,
  canMarkBotPostsSeen,
  collectChannelLinkTargets,
  coordinatorStatusLabel,
  filterTimelineEntries,
  isAwaitingCoordinatorStartup,
  isChannelContextStale,
  isCoordinatorReadyForSend,
  isCoordinatorRouteMissing,
  matchesChannelSearch,
  planCoordinatorSend,
  resolveBotThreadRef,
  resolveEffectiveCoordinatorModel,
  threadPreviewText,
  unreadBotPostSignature,
  visibleCoordinatorMessages,
} from "./ChannelView";

const mkSession = (overrides: Partial<Session>): Session => ({
  name: "repo-1",
  kind: "claude",
  harness: "claude",
  pid: 1,
  clients: 0,
  created: Math.floor(Date.now() / 1000),
  dir: "/w/repo",
  cmd: "claude",
  title: "Fix auth",
  status: "idle",
  state: "done",
  ...overrides,
});

const mkConv = (overrides: Partial<Conversation>): Conversation => ({
  sessionId: "11111111-1111-1111-1111-111111111111",
  title: "Old migration",
  updatedAt: Date.now() - 86_400_000,
  createdAt: Date.now() - 86_400_000,
  harness: "claude",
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

const general: Channel = { id: "general", name: "general", createdAt: 0 };
const bugs: Channel = { id: "ch_bugs", name: "bugs", createdAt: 10 };

describe("matchesChannelSearch and threadPreviewText", () => {
  test("searches title, openingPrompt, pill text, note text, waitingFor/prompt summary, and branch", () => {
    const live: ChannelThreadItem = {
      kind: "live",
      key: "live:s1",
      channelId: "general",
      pinned: false,
      createdAt: 1000,
      updatedAt: 2000,
      title: "Fix login",
      session: mkSession({
        name: "s1",
        pill: { harness: "antigravity", text: "AGY · Neon" },
        waitingFor: "Approve npm test",
        note: { status: "done", text: "Added OAuth guard", at: 2000 },
        work: { branch: "feat/oauth-pkce" },
      }),
    };
    const archived: ChannelThreadItem = {
      kind: "archived",
      key: "archived:c1",
      channelId: "general",
      pinned: true,
      createdAt: 500,
      updatedAt: 1500,
      title: "Refactor store",
      conversation: mkConv({
        openingPrompt: "Clean up sqlite indexes",
        pill: { harness: "codex", text: "Codex · 5.3" },
        note: { status: "done", text: "Vacuumed db", at: 1500 },
      }),
    };

    expect(matchesChannelSearch(live, "login")).toBe(true);
    expect(matchesChannelSearch(live, "neon")).toBe(true);
    expect(matchesChannelSearch(live, "npm test")).toBe(true);
    expect(matchesChannelSearch(live, "oauth-pkce")).toBe(true);
    expect(matchesChannelSearch(live, "sqlite")).toBe(false);

    expect(matchesChannelSearch(archived, "sqlite")).toBe(true);
    expect(matchesChannelSearch(archived, "codex")).toBe(true);
    expect(matchesChannelSearch(archived, "vacuumed")).toBe(true);
    expect(matchesChannelSearch(archived, "nonexistent")).toBe(false);

    expect(threadPreviewText(live)).toBe("Approve npm test");
    expect(threadPreviewText(archived)).toBe("Vacuumed db");
  });
});

describe("ChannelView rendering", () => {
  test("renders top bar, day dividers, live & archived thread cards, workbenchControls, and composer", () => {
    const now = Date.now();
    const archivedItem: ChannelThreadItem = {
      kind: "archived",
      key: "archived:11111111-1111-1111-1111-111111111111",
      channelId: "ch_bugs",
      pinned: true,
      createdAt: now - 86_400_000,
      updatedAt: now - 86_400_000,
      title: "Fix flaky CI",
      conversation: mkConv({
        createdAt: now - 86_400_000,
        updatedAt: now - 86_400_000,
        openingPrompt: "Investigate test flake in runner",
        replyCount: 4,
        unread: true,
        pill: { harness: "claude", text: "Claude · Sonnet" },
      }),
    };
    const liveItem: ChannelThreadItem = {
      kind: "live",
      key: "live:repo-wait",
      channelId: "ch_bugs",
      pinned: false,
      createdAt: Math.floor(now / 1000) * 1000,
      updatedAt: now,
      title: "Migrate schema",
      session: mkSession({
        name: "repo-wait",
        title: "Migrate schema",
        state: "waiting",
        waitingFor: "Run migration script?",
        pill: { harness: "claude", text: "Claude · Opus" },
        work: {
          branch: "feat/channels",
          prs: [{ number: 42, title: "Channels", state: "OPEN", url: "https://example.com/pr/42", checks: "pass" }],
        },
        overlaps: [
          { with: "other", withTitle: "Other", withHarness: "codex", kind: "file-overlap", files: ["a.ts"], at: now },
        ],
      }),
    };

    const html = renderToStaticMarkup(
      createElement(ChannelView, {
        link: mkLink(),
        dir: "/w/repo",
        channel: bugs,
        channels: [general, bugs],
        items: [archivedItem, liveItem],
        loadingConvs: false,
        onOpenThread: () => {},
        onStarted: () => {},
        onArchive: () => {},
        onPin: () => {},
        onMoveChannel: () => {},
        onOpenModels: () => {},
        onNotice: () => {},
        workbenchControls: createElement("button", { type: "button", "data-wb-toggle": "files" }, "Files"),
      }),
    );

    // Top bar (no redundant Threads popover button; Pins, Filter, and workbenchControls stay)
    expect(html).toContain(">bugs<");
    expect(html).not.toContain('title="Active threads in #bugs"');
    expect(html).not.toContain(">Threads<");
    expect(html).toMatch(/aria-label="Pins"[^>]*><svg /);
    expect(html).not.toMatch(/[📌🧵🤖✦]/);
    expect(html).toContain("Pins");
    expect(html).toContain('placeholder="Filter #bugs…"');
    expect(html).toContain('data-wb-toggle="files"');

    // Channel intro block
    expect(html).toContain('class="ch-intro"');
    expect(html).toContain("># bugs<");
    expect(html).toContain(
      "Chat with the coordinator or use @model to start a thread. Active sessions appear under each channel in the sidebar.",
    );

    // Day dividers
    expect(html).toContain('class="ch-day-pill">Yesterday<');
    expect(html).toContain('class="ch-day-pill">Today<');

    // Archived thread message (flush Slack style)
    expect(html).toContain("Fix flaky CI");
    expect(html).toContain("Investigate test flake in runner");
    expect(html).toContain("4 replies");
    expect(html).toContain("ch-msg ch-msg-thread clickable unread archived");
    expect(html).toContain("ch-thread-bar archived");
    expect(html).toContain(">Archived<");
    expect(html).toMatch(/class="ch-thread-bar archived"><span class="ch-state"><svg /);
    expect(html).toContain(">Sonnet<");
    expect(html).toMatch(/clickable unread archived"[^>]*><div class="ch-msg-av harness-claude"[^>]*><svg class="harness-logo"/);
    expect(html).not.toMatch(/class="ch-thread-meta"><span [^>]*><svg/);
    expect(html).toContain('aria-label="Unpin Fix flaky CI"');

    // Live waiting thread message (flush Slack style)
    expect(html).toContain("Migrate schema");
    expect(html).toContain("Run migration script?");
    expect(html).toContain("ch-msg ch-msg-thread clickable waiting");
    expect(html).toContain("ch-thread-bar waiting");
    expect(html).toContain("ch-state-dot waiting");
    expect(html).toContain("Needs you");
    expect(html).toContain("feat/channels");
    expect(html).toContain("PR #42 · checks pass");
    expect(html).toContain(">Overlap<");
    expect(html).toContain(">Opus<");
    expect(html).toContain('class="ch-msg-hover-bar"');
    expect(html).toContain('aria-label="Archive Migrate schema"');

    // Composer & coordinator status
    expect(html).toContain("ch-coord-pill asleep");
    expect(html).toContain(">Asleep<");
    expect(html).toContain("Coordinator:");
    expect(html).toContain('placeholder="Message #bugs or @model to start a thread · ^ to reference…"');

    // Older server without channels support falls back cleanly to Slice 1 composer
    const legacyHtml = renderToStaticMarkup(
      createElement(ChannelView, {
        link: mkLink({ channels: null }),
        dir: "/w/repo",
        channel: bugs,
        channels: [general, bugs],
        items: [liveItem],
        loadingConvs: false,
        onOpenThread: () => {},
        onStarted: () => {},
        onArchive: () => {},
        onPin: () => {},
        onMoveChannel: () => {},
        onOpenModels: () => {},
        onNotice: () => {},
      }),
    );
    expect(legacyHtml).not.toContain("ch-coord-pill");
    expect(legacyHtml).not.toContain("Coordinator:");
    expect(legacyHtml).toContain('placeholder="Message #bugs or type @model to pick…"');
  });

  test("renders live waiting coordinator status pill, inline PromptCard, and thread cards together", () => {
    const now = Date.now();
    const coordWaiting = mkSession({
      name: "coord-123456789abc-ch_bugs",
      dir: "/home/max/.blimp/coordinators/123456789abc/ch_bugs",
      title: "#bugs coordinator",
      state: "waiting",
      coordinator: { workspace: "/w/repo", channelId: "ch_bugs" },
      prompt: {
        kind: "permission",
        at: now,
        answerable: true,
        tool: "Bash",
        summary: "Run migration check",
        input: "bun test",
        options: ["Yes", "No"],
      },
    });
    const archivedItem: ChannelThreadItem = {
      kind: "archived",
      key: "archived:11111111-1111-1111-1111-111111111111",
      channelId: "ch_bugs",
      pinned: false,
      createdAt: now - 86_400_000,
      updatedAt: now - 86_400_000,
      title: "Fix flaky CI",
      conversation: mkConv({
        createdAt: now - 86_400_000,
        updatedAt: now - 86_400_000,
        openingPrompt: "Investigate test flake",
      }),
    };
    const liveItem: ChannelThreadItem = {
      kind: "live",
      key: "live:repo-1",
      channelId: "ch_bugs",
      pinned: false,
      createdAt: now - 10_000,
      updatedAt: now,
      title: "Refactor auth",
      session: mkSession({ name: "repo-1", title: "Refactor auth", state: "done" }),
    };

    const html = renderToStaticMarkup(
      createElement(ChannelView, {
        link: mkLink({
          sessions: [coordWaiting, liveItem.session],
          channels: {
            workspaces: { "/w/repo": { channels: [bugs] } },
            bindings: {},
            coordinators: {
              [coordWaiting.name]: { workspace: "/w/repo", channelId: "ch_bugs", model: "opus", updatedAt: now },
            },
          },
        }),
        dir: "/w/repo",
        channel: bugs,
        channels: [general, bugs],
        items: [archivedItem, liveItem],
        workspaceThreads: [archivedItem, liveItem],
        loadingConvs: false,
        onOpenThread: () => {},
        onStarted: () => {},
        onArchive: () => {},
        onPin: () => {},
        onMoveChannel: () => {},
        onOpenModels: () => {},
        onNotice: () => {},
      }),
    );

    expect(html).toContain("ch-coord-pill waiting");
    expect(html).toContain(">Needs you<");
    expect(html).toContain("prompt-card permission");
    expect(html).toContain("Bash");
    expect(html).toContain("Run migration check");
    expect(html).toContain(">Yes<");
    expect(html).toContain(">No<");
    expect(html).toContain("Fix flaky CI");
    expect(html).toContain("Refactor auth");
    expect(html).toContain("Coordinator:");
    expect(html).toContain(">Opus<");
  });

  test("returns Ready pill when coordinator session is idle", () => {
    const now = Date.now();
    const coordReady = mkSession({
      name: "coord-123456789abc-general",
      dir: "/home/max/.blimp/coordinators/123456789abc/general",
      state: "done",
      coordinator: { workspace: "/w/repo", channelId: "general" },
    });
    const threadItem: ChannelThreadItem = {
      kind: "live",
      key: "live:repo-1",
      channelId: "general",
      pinned: false,
      createdAt: now,
      updatedAt: now,
      title: "Fix tests",
      session: mkSession({ name: "repo-1", title: "Fix tests", state: "done" }),
    };

    const html = renderToStaticMarkup(
      createElement(ChannelView, {
        link: mkLink({ sessions: [coordReady, threadItem.session] }),
        dir: "/w/repo",
        channel: general,
        channels: [general],
        items: [threadItem],
        loadingConvs: false,
        onOpenThread: () => {},
        onStarted: () => {},
        onArchive: () => {},
        onPin: () => {},
        onMoveChannel: () => {},
        onOpenModels: () => {},
        onNotice: () => {},
      }),
    );

    expect(html).toContain("ch-coord-pill ready");
    expect(html).toContain(">Ready<");
    expect(html).not.toContain("ch-coord-pill waiting");
    expect(html).not.toContain("prompt-card");
    expect(html).toContain("Fix tests");
  });

  test("renders working coordinator activity and Stop button without showing empty threads placeholder", () => {
    const coordWorking = mkSession({
      name: "coord-123456789abc-general",
      dir: "/home/max/.blimp/coordinators/123456789abc/general",
      state: "working",
      coordinator: { workspace: "/w/repo", channelId: "general" },
    });

    const html = renderToStaticMarkup(
      createElement(ChannelView, {
        link: mkLink({ sessions: [coordWorking] }),
        dir: "/w/repo",
        channel: general,
        channels: [general],
        items: [],
        loadingConvs: false,
        onOpenThread: () => {},
        onStarted: () => {},
        onArchive: () => {},
        onPin: () => {},
        onMoveChannel: () => {},
        onOpenModels: () => {},
        onNotice: () => {},
      }),
    );

    expect(html).toContain("ch-coord-pill working");
    expect(html).toContain(">Working<");
    expect(html).not.toContain("ch-coord-pill waiting");
    expect(html).toContain("Working…");
    expect(html).toContain("ch-composer-stop");
    expect(html).not.toContain("No threads in #general yet");
  });

  test("renders loading skeleton when loadingConvs and empty, and friendly empty state once loaded", () => {
    const loadingHtml = renderToStaticMarkup(
      createElement(ChannelView, {
        link: mkLink(),
        dir: "/w/repo",
        channel: general,
        channels: [general],
        items: [],
        loadingConvs: true,
        onOpenThread: () => {},
        onStarted: () => {},
        onArchive: () => {},
        onPin: () => {},
        onMoveChannel: () => {},
        onOpenModels: () => {},
        onNotice: () => {},
      }),
    );
    expect(loadingHtml).toContain("archived-skeleton");
    expect(loadingHtml).not.toContain('class="ch-intro"');

    const emptyHtml = renderToStaticMarkup(
      createElement(ChannelView, {
        link: mkLink(),
        dir: "/w/repo",
        channel: general,
        channels: [general],
        items: [],
        loadingConvs: false,
        onOpenThread: () => {},
        onStarted: () => {},
        onArchive: () => {},
        onPin: () => {},
        onMoveChannel: () => {},
        onOpenModels: () => {},
        onNotice: () => {},
      }),
    );
    expect(emptyHtml).toContain('class="ch-intro"');
    expect(emptyHtml).toContain("No threads in #general yet. Type a message or @model below to start one.");
  });

  test("renders live thread bar states (Working, New reply, Ready) and flush coordinator layout", () => {
    const now = Date.now();
    const workingItem: ChannelThreadItem = {
      kind: "live",
      key: "live:s-work",
      channelId: "general",
      pinned: false,
      createdAt: now - 30_000,
      updatedAt: now - 5_000,
      title: "Polish dark mode",
      session: mkSession({ name: "s-work", title: "Polish dark mode", state: "working", kind: "codex", harness: "codex" }),
    };
    const unreadItem: ChannelThreadItem = {
      kind: "live",
      key: "live:s-unread",
      channelId: "general",
      pinned: false,
      createdAt: now - 20_000,
      updatedAt: now - 2_000,
      title: "Fix drawer edge-swipe",
      session: mkSession({
        name: "s-unread", title: "Fix drawer edge-swipe", state: "done", unread: true,
        kind: "antigravity", harness: undefined, model: "gemini-4-neon",
      }),
    };
    const readyItem: ChannelThreadItem = {
      kind: "live",
      key: "live:s-ready",
      channelId: "general",
      pinned: false,
      createdAt: now - 10_000,
      updatedAt: now - 1_000,
      title: "Audit cron DST",
      session: mkSession({ name: "s-ready", title: "Audit cron DST", state: "done", unread: false, kind: "custom", harness: "custom" }),
    };

    const html = renderToStaticMarkup(
      createElement(ChannelView, {
        link: mkLink(),
        dir: "/w/repo",
        channel: general,
        channels: [general],
        items: [workingItem, unreadItem, readyItem],
        loadingConvs: false,
        onOpenThread: () => {},
        onStarted: () => {},
        onArchive: () => {},
        onPin: () => {},
        onMoveChannel: () => {},
        onOpenModels: () => {},
        onNotice: () => {},
      }),
    );

    const avatars = Array.from(html.matchAll(/class="ch-msg-av[^"]*"[^>]*>(.*?)<\/div>/g), (m) => m[1]);
    expect(avatars).toEqual([
      renderToStaticMarkup(createElement(HarnessLogo, { harness: "codex", size: 16 })),
      renderToStaticMarkup(createElement(HarnessLogo, { harness: "antigravity", size: 16 })),
      renderToStaticMarkup(createElement(Icon, { name: "msg" })),
    ]);

    expect(html).toContain("ch-msg ch-msg-thread clickable working");
    expect(html).toContain('class="ch-thread-bar working"');
    expect(html).toContain('class="ch-state"><span class="ch-state-dot working"');
    expect(html).toContain("Working");

    expect(html).toContain("ch-msg ch-msg-thread clickable unread");
    expect(html).toContain('class="ch-thread-bar unread"');
    expect(html).toContain('class="ch-state-dot unread"');
    expect(html).toContain("New reply");

    expect(html).toContain("ch-msg ch-msg-thread clickable live-ready");
    expect(html).toContain('class="ch-thread-bar live-ready"');
    expect(html).toContain('class="ch-state-dot live-ready"');
    expect(html).toContain("Active");

    expect(html.match(/class="ch-thread-bar /g)).toHaveLength(3);
    expect(html).toContain('class="ch-topbar-name"');
    expect(html).toContain('class="ch-btn-label"');
    expect(html).not.toContain('class="ch-card');
  });

  test("CoordinatorTimelineRow renders primary user/assistant messages in .ch-msg rows and indents steps/peer/shell rows in .ch-coord-sub", () => {
    const emptyJobs = new Map();
    const userHtml = renderToStaticMarkup(
      createElement(CoordinatorTimelineRow, {
        row: { kind: "message", m: { id: "u1", at: 1_700_000_000_000, role: "user", text: "What broke in deploy?" } },
        jobsById: emptyJobs,
        openVisual: () => {},
      }),
    );
    expect(userHtml).toContain('class="ch-msg ch-msg-user"');
    expect(userHtml).toContain('class="ch-msg-av you"');
    expect(userHtml).toContain(">You<");
    expect(userHtml).toContain("What broke in deploy?");

    const assistantHtml = renderToStaticMarkup(
      createElement(CoordinatorTimelineRow, {
        row: {
          kind: "message",
          m: { id: "a1", at: 1_700_000_010_000, role: "assistant", text: "The e2e runner collided.", model: "claude-opus-4-6" },
        },
        jobsById: emptyJobs,
        openVisual: () => {},
      }),
    );
    expect(assistantHtml).toContain('class="ch-msg ch-msg-assistant"');
    expect(assistantHtml).toContain('class="ch-msg-av coord"');
    expect(assistantHtml).toMatch(/class="ch-msg-av coord"[^>]*><svg /);
    expect(assistantHtml).toContain(">Coordinator<");
    expect(assistantHtml).toContain("harness-pill harness-claude");
    expect(assistantHtml).toContain(">Opus 4.6<");
    expect(assistantHtml).toContain("The e2e runner collided.");

    const stepsHtml = renderToStaticMarkup(
      createElement(CoordinatorTimelineRow, {
        row: {
          kind: "steps",
          id: "s1",
          tools: [
            { id: "t1", at: 100, role: "tool", name: "Read", summary: "Read a.ts", input: "a.ts", output: "ok" },
            { id: "t2", at: 200, role: "tool", name: "Bash", summary: "Ran `bun test`", input: "bun test", output: "ok" },
          ],
        },
        jobsById: emptyJobs,
        openVisual: () => {},
      }),
    );
    expect(stepsHtml).toContain('class="ch-coord-entry ch-coord-sub"');
    expect(stepsHtml).toContain("2 steps");

    const peerHtml = renderToStaticMarkup(
      createElement(CoordinatorTimelineRow, {
        row: {
          kind: "message",
          m: {
            id: "p1",
            at: 300,
            role: "user",
            text: 'Another Claude session sent a message:\n<teammate-message teammate_id="worker-1">done</teammate-message>',
          },
        },
        jobsById: emptyJobs,
        openVisual: () => {},
      }),
    );
    expect(peerHtml).toContain('class="ch-coord-entry ch-coord-sub"');
    expect(peerHtml).not.toContain("ch-msg ch-msg-user");
  });

  test("CoordinatorTimelineRow renders ^session and ^archived-uuid in user messages as titled .chat-sess chips", () => {
    const archivedUuid = "11111111-1111-1111-1111-111111111111";
    const liveSess = mkSession({ name: "repo-wait", title: "Migrate schema", state: "waiting" });
    const archivedItem: ChannelThreadItem = {
      kind: "archived",
      key: `archived:${archivedUuid}`,
      channelId: "ch_bugs",
      pinned: false,
      createdAt: 100,
      updatedAt: 200,
      title: "Fix flaky CI",
      conversation: mkConv({ sessionId: archivedUuid, title: "Fix flaky CI", unread: true }),
    };
    const targets = collectChannelLinkTargets({
      sessions: [liveSess],
      dir: "/w/repo",
      workspaceThreads: [archivedItem],
      items: [],
    });
    const links: ChatLinks = {
      names: [...targets.keys()],
      mark: (n) => targets.get(n)?.mark ?? "idle",
      title: (n) => targets.get(n)?.title ?? n,
      open: () => {},
    };

    const userHtml = renderToStaticMarkup(
      createElement(
        LinksContext.Provider,
        { value: links },
        createElement(CoordinatorTimelineRow, {
          row: {
            kind: "message",
            m: {
              id: "u-ref",
              at: 1_700_000_000_000,
              role: "user",
              text: `Compare ^repo-wait with ^${archivedUuid}`,
            },
          },
          jobsById: new Map(),
          openVisual: () => {},
        }),
      ),
    );

    expect(userHtml).toContain('class="chat-sess"');
    expect(userHtml).toContain('data-session="repo-wait"');
    expect(userHtml).toContain('title="Open Migrate schema"');
    expect(userHtml).toContain('<span class="chat-sess-label">Migrate schema</span>');
    expect(userHtml).toContain(`data-session="${archivedUuid}"`);
    expect(userHtml).toContain('title="Open Fix flaky CI"');
    expect(userHtml).toContain('<span class="chat-sess-label">Fix flaky CI</span>');
    expect(userHtml).not.toContain("^repo-wait");
    expect(userHtml).not.toContain(`^${archivedUuid}`);
  });
});

describe("collectChannelLinkTargets", () => {
  test("collects live sessions, sessionId/segmentIds aliases, and archived threads, prioritizing live and excluding coordinators/assistants/other workspaces", () => {
    const liveSid = "22222222-2222-4222-8222-222222222222";
    const segSid = "33333333-3333-4333-8333-333333333333";
    const archivedSid = "44444444-4444-4444-8444-444444444444";
    const blankArchivedSid = "55555555-5555-4555-8555-555555555555";

    const liveMain = mkSession({
      name: "repo-wait",
      title: "Migrate schema",
      state: "waiting",
      dir: "/w/repo/.worktrees/schema",
      workspaceDir: "/w/repo",
      sessionId: liveSid,
      segmentIds: [segSid, "   ", ""],
    });
    const liveBlank = mkSession({
      name: "repo-blank",
      title: "   ",
      state: "working",
      dir: "/w/repo/",
    });
    const coord = mkSession({
      name: "coord-1234567890ab-general",
      dir: "/home/max/.blimp/coordinators/1234567890ab/general",
      coordinator: { workspace: "/w/repo", channelId: "general" },
      title: "Coordinator",
    });
    const assistant = mkSession({
      name: "assistant",
      dir: "/w/repo",
      assistant: true,
      title: "Assistant",
    });
    const otherWs = mkSession({
      name: "other-repo-1",
      dir: "/w/other-repo",
      title: "Other repo",
    });

    const dupArchivedItem: ChannelThreadItem = {
      kind: "archived",
      key: `archived:${liveSid}`,
      channelId: "general",
      pinned: false,
      createdAt: 10,
      updatedAt: 20,
      title: "Stale archived duplicate",
      conversation: mkConv({ sessionId: liveSid, title: "Stale archived duplicate", unread: false }),
    };
    const archivedItem: ChannelThreadItem = {
      kind: "archived",
      key: `archived:${archivedSid}`,
      channelId: "ch_bugs",
      pinned: false,
      createdAt: 10,
      updatedAt: 30,
      title: "Fix flaky CI",
      conversation: mkConv({ sessionId: archivedSid, title: "Fix flaky CI", unread: true, harness: "codex" }),
    };
    const blankTitleArchivedItem: ChannelThreadItem = {
      kind: "archived",
      key: `archived:${blankArchivedSid}`,
      channelId: "general",
      pinned: false,
      createdAt: 10,
      updatedAt: 40,
      title: "   ",
      conversation: mkConv({ sessionId: blankArchivedSid, title: "", unread: false, harness: undefined }),
    };

    const targets = collectChannelLinkTargets({
      sessions: [liveMain, liveBlank, coord, assistant, otherWs],
      dir: "/w/repo",
      workspaceThreads: [dupArchivedItem, archivedItem],
      items: [blankTitleArchivedItem],
    });

    expect(targets.get("repo-wait")).toEqual({
      id: "repo-wait",
      title: "Migrate schema",
      mark: "waiting",
      harness: "claude",
      ref: { kind: "live", name: "repo-wait" },
    });
    // Live sessionId and segmentIds alias to the same live ThreadRef
    expect(targets.get(liveSid)).toEqual({
      id: liveSid,
      title: "Migrate schema",
      mark: "waiting",
      harness: "claude",
      ref: { kind: "live", name: "repo-wait" },
    });
    expect(targets.get(segSid)).toEqual({
      id: segSid,
      title: "Migrate schema",
      mark: "waiting",
      harness: "claude",
      ref: { kind: "live", name: "repo-wait" },
    });
    // Blank live title falls back to s.name
    expect(targets.get("repo-blank")).toEqual({
      id: "repo-blank",
      title: "repo-blank",
      mark: "working",
      harness: "claude",
      ref: { kind: "live", name: "repo-blank" },
    });
    // Archived item maps sessionId -> archived ThreadRef
    expect(targets.get(archivedSid)).toEqual({
      id: archivedSid,
      title: "Fix flaky CI",
      mark: "unread",
      harness: "codex",
      ref: { kind: "archived", sessionId: archivedSid, harness: "codex" },
    });
    // Blank archived title falls back to sessionId, harness falls back to claude
    expect(targets.get(blankArchivedSid)).toEqual({
      id: blankArchivedSid,
      title: blankArchivedSid,
      mark: "idle",
      harness: "claude",
      ref: { kind: "archived", sessionId: blankArchivedSid, harness: "claude" },
    });
    // Excludes coordinators, assistants, and other workspaces
    expect(targets.has("coord-1234567890ab-general")).toBe(false);
    expect(targets.has("assistant")).toBe(false);
    expect(targets.has("other-repo-1")).toBe(false);
  });
});

describe("coordinatorStatusLabel", () => {
  test("returns Waking…, Needs you, Working, Ready, and Asleep cleanly", () => {
    expect(coordinatorStatusLabel(undefined, true)).toBe("Waking…");
    expect(coordinatorStatusLabel(mkSession({ state: "done" }), true)).toBe("Waking…");
    expect(coordinatorStatusLabel(mkSession({ state: "waiting" }), true)).toBe("Needs you");
    expect(coordinatorStatusLabel(mkSession({ state: "waiting" }), false)).toBe("Needs you");
    expect(coordinatorStatusLabel(mkSession({ state: "working" }), false)).toBe("Working");
    expect(coordinatorStatusLabel(mkSession({ state: "done" }), false)).toBe("Ready");
    expect(coordinatorStatusLabel(mkSession({ state: "unknown" }), false)).toBe("Ready");
    expect(coordinatorStatusLabel(undefined, false)).toBe("Asleep");
    expect(coordinatorStatusLabel(null, false)).toBe("Asleep");
  });
});

describe("filterTimelineEntries", () => {
  const userRow: Row = { kind: "message", m: { id: "u1", at: 100, role: "user", text: "Check OAuth callback" } };
  const assistantRow: Row = {
    kind: "message",
    m: { id: "a1", at: 200, role: "assistant", text: "Inspected src/auth.ts and tests pass." },
  };
  const stepsRow: Row = {
    kind: "steps",
    id: "t1",
    tools: [
      { id: "t1", at: 150, role: "tool", name: "Read", summary: "Read src/routes.ts", input: "src/routes.ts", output: "ok" },
      { id: "t2", at: 160, role: "tool", name: "Bash", summary: "Ran bun test", input: "bun test", output: "pass" },
    ],
  };
  const agentRow: Row = {
    kind: "agent",
    m: {
      id: "ag1",
      at: 250,
      role: "tool",
      name: "Agent",
      summary: "Agent: Audit billing webhooks",
      input: "audit",
      agent: { id: "j1", role: "Explorer" },
    },
  };
  const shellRow: Row = { kind: "message", m: { id: "sh1", at: 260, role: "shell", input: "git status", output: "clean tree" } };
  const visualRow: Row = {
    kind: "message",
    m: { id: "v1", at: 270, role: "visual", title: "Architecture Diagram", visual: "vis-1", summary: "Diagram" },
  };
  const fileRow: Row = {
    kind: "message",
    m: { id: "f1", at: 280, role: "file", file: "/w/repo/screenshot.png", name: "screenshot.png", summary: "Uploaded" },
  };
  const noticeRow: Row = {
    kind: "message",
    m: { id: "n1", at: 290, role: "notice", kind: "peer", text: "Message from worker", body: "Finished index rebuild" },
  };
  const compactedRow: Row = { kind: "message", m: { id: "c1", at: 300, role: "compacted" } };
  const threadItem: ChannelThreadItem = {
    kind: "live",
    key: "live:repo-1",
    channelId: "general",
    pinned: false,
    createdAt: 180,
    updatedAt: 220,
    title: "Migrate sqlite schema",
    session: mkSession({ name: "repo-1", title: "Migrate sqlite schema", work: { branch: "feat/sqlite-wal" } }),
  };

  const entries = buildChannelTimeline(
    [userRow, stepsRow, assistantRow, agentRow, shellRow, visualRow, fileRow, noticeRow, compactedRow],
    [threadItem],
  );

  test("returns all entries when query is blank", () => {
    expect(filterTimelineEntries(entries, "")).toEqual(entries);
    expect(filterTimelineEntries(entries, "   ")).toEqual(entries);
  });

  test("filters both thread cards and coordinator chat rows case-insensitively", () => {
    expect(filterTimelineEntries(entries, "oauth").map((e) => e.key)).toEqual(["row:u1"]);
    expect(filterTimelineEntries(entries, "SRC/AUTH.TS").map((e) => e.key)).toEqual(["row:a1"]);
    expect(filterTimelineEntries(entries, "routes.ts").map((e) => e.key)).toEqual(["row:t1"]);
    expect(filterTimelineEntries(entries, "BUN TEST").map((e) => e.key)).toEqual(["row:t1"]);
    expect(filterTimelineEntries(entries, "billing").map((e) => e.key)).toEqual(["row:ag1"]);
    expect(filterTimelineEntries(entries, "clean tree").map((e) => e.key)).toEqual(["row:sh1"]);
    expect(filterTimelineEntries(entries, "architecture").map((e) => e.key)).toEqual(["row:v1"]);
    expect(filterTimelineEntries(entries, "screenshot").map((e) => e.key)).toEqual(["row:f1"]);
    expect(filterTimelineEntries(entries, "index rebuild").map((e) => e.key)).toEqual(["row:n1"]);
    expect(filterTimelineEntries(entries, "compacted").map((e) => e.key)).toEqual(["row:c1"]);
    expect(filterTimelineEntries(entries, "sqlite-wal").map((e) => e.key)).toEqual(["live:repo-1"]);
    expect(filterTimelineEntries(entries, "nonexistent")).toEqual([]);
  });
});

describe("coordinator state helpers", () => {
  test("visibleCoordinatorMessages preserves asleepMessages across brief unreadable/connecting frames on wake", () => {
    const asleep: ChatMessage[] = [{ id: "m1", at: 100, role: "assistant", text: "Prior summary" }];
    const live: ChatMessage[] = [
      ...asleep,
      { id: "m2", at: 200, role: "user", text: "Follow up" },
    ];

    expect(visibleCoordinatorMessages(null, { phase: "connecting", messages: [] }, asleep)).toEqual(asleep);
    expect(visibleCoordinatorMessages("coord-123-general", { phase: "connecting", messages: [] }, asleep)).toEqual(asleep);
    expect(visibleCoordinatorMessages("coord-123-general", { phase: "unreadable", messages: [] }, asleep)).toEqual(asleep);
    expect(visibleCoordinatorMessages("coord-123-general", { phase: "unreadable", messages: live }, asleep)).toEqual(live);
    expect(visibleCoordinatorMessages("coord-123-general", { phase: "live", messages: [] }, asleep)).toEqual([]);
    expect(visibleCoordinatorMessages("coord-123-general", { phase: "live", messages: live }, asleep)).toEqual(live);
  });

  test("resolveEffectiveCoordinatorModel clears back to undefined when reset to default null", () => {
    expect(
      resolveEffectiveCoordinatorModel({
        optimistic: { hasValue: true, model: null },
        persistedModel: "opus",
        asleepModel: "opus",
      }),
    ).toBeUndefined();
    expect(
      resolveEffectiveCoordinatorModel({
        optimistic: undefined,
        persistedModel: undefined,
        sessionModel: undefined,
        asleepModel: undefined,
      }),
    ).toBeUndefined();
    expect(
      resolveEffectiveCoordinatorModel({
        optimistic: { hasValue: true, model: "sonnet" },
        persistedModel: "opus",
      }),
    ).toBe("sonnet");
    expect(
      resolveEffectiveCoordinatorModel({
        persistedModel: undefined,
        sessionModel: undefined,
        asleepModel: "haiku",
      }),
    ).toBe("haiku");
  });

  test("planCoordinatorSend queues rapid second messages using activeCoordName and resets ended sockets on wake", () => {
    expect(
      planCoordinatorSend({
        activeCoordName: "coord-123-general",
        clientPhase: "live",
        hasPendingForChannel: false,
        chatSliceEnded: false,
      }),
    ).toEqual({ kind: "direct" });

    expect(
      planCoordinatorSend({
        activeCoordName: "coord-123-general",
        clientPhase: "connecting",
        hasPendingForChannel: true,
        chatSliceEnded: false,
      }),
    ).toEqual({ kind: "queue", coordName: "coord-123-general" });

    expect(
      planCoordinatorSend({
        activeCoordName: "coord-123-general",
        clientPhase: "live",
        hasPendingForChannel: true,
        chatSliceEnded: false,
      }),
    ).toEqual({ kind: "queue", coordName: "coord-123-general" });

    expect(
      planCoordinatorSend({
        activeCoordName: "coord-123-general",
        clientPhase: "ended",
        hasPendingForChannel: false,
        chatSliceEnded: true,
      }),
    ).toEqual({ kind: "wake", resetEndedSocket: true });

    expect(
      planCoordinatorSend({
        activeCoordName: null,
        clientPhase: undefined,
        hasPendingForChannel: false,
        chatSliceEnded: false,
      }),
    ).toEqual({ kind: "wake", resetEndedSocket: false });

    // While startup/folder trust is pending (no sessionId yet or trust prompt active), queue instead of direct send or duplicate wake.
    expect(
      planCoordinatorSend({
        activeCoordName: "coord-123-general",
        clientPhase: "live",
        hasPendingForChannel: false,
        chatSliceEnded: false,
        awaitingStartup: true,
      }),
    ).toEqual({ kind: "queue", coordName: "coord-123-general" });

    expect(
      planCoordinatorSend({
        activeCoordName: "coord-123-general",
        clientPhase: "unreadable",
        hasPendingForChannel: false,
        chatSliceEnded: false,
        awaitingStartup: true,
      }),
    ).toEqual({ kind: "queue", coordName: "coord-123-general" });
  });

  test("isCoordinatorReadyForSend handles Antigravity/Codex without sessionId and Claude requiring sessionId, blocking on wait/trust", () => {
    expect(isCoordinatorReadyForSend(undefined)).toBe(false);
    expect(isCoordinatorReadyForSend(null)).toBe(false);

    // Claude requires sessionId and must not be waiting or on a folder-trust prompt
    expect(isCoordinatorReadyForSend(mkSession({ harness: "claude", sessionId: undefined, state: "unknown" }))).toBe(false);
    expect(isCoordinatorReadyForSend(mkSession({ harness: "claude", sessionId: undefined, state: "done" }))).toBe(false);
    expect(
      isCoordinatorReadyForSend(
        mkSession({
          harness: "claude",
          sessionId: undefined,
          state: "waiting",
          prompt: {
            kind: "trust",
            at: 1,
            folder: "/home/u/.blimp/coordinators/abc/general",
            options: ["Yes, I trust this folder", "No, continue without these permissions"],
            answerable: true,
          },
        }),
      ),
    ).toBe(false);
    expect(
      isCoordinatorReadyForSend(
        mkSession({
          harness: "claude",
          sessionId: "sid-1",
          state: "waiting",
          prompt: {
            kind: "trust",
            at: 1,
            folder: "/home/u/.blimp/coordinators/abc/general",
            options: ["Yes, I trust this folder", "No, exit"],
            answerable: true,
          },
        }),
      ),
    ).toBe(false);
    expect(
      isCoordinatorReadyForSend(
        mkSession({
          harness: "claude",
          sessionId: "sid-1",
          state: "waiting",
          prompt: { kind: "permission", at: 1, summary: "Run test?", options: ["Yes", "No"], answerable: true },
        }),
      ),
    ).toBe(false);
    expect(isCoordinatorReadyForSend(mkSession({ harness: "claude", sessionId: "sid-1", state: "done" }))).toBe(true);
    expect(isCoordinatorReadyForSend(mkSession({ harness: "claude", sessionId: "sid-1", state: "working" }))).toBe(true);

    // Antigravity & Codex create their conversation ID on first message, so they're ready without sessionId unless waiting/trust
    expect(isCoordinatorReadyForSend(mkSession({ harness: "antigravity", sessionId: undefined, state: "done" }))).toBe(true);
    expect(isCoordinatorReadyForSend(mkSession({ harness: "antigravity", sessionId: undefined, state: "working" }))).toBe(true);
    expect(isCoordinatorReadyForSend(mkSession({ harness: "antigravity", sessionId: undefined, state: "unknown" }))).toBe(true);
    expect(isCoordinatorReadyForSend(mkSession({ harness: "antigravity", sessionId: undefined, state: "waiting" }))).toBe(false);
    expect(
      isCoordinatorReadyForSend(
        mkSession({
          harness: "antigravity",
          sessionId: undefined,
          state: "waiting",
          prompt: { kind: "trust", at: 1, folder: "/home/u/.blimp/coordinators/abc/general", answerable: false },
        }),
      ),
    ).toBe(false);
    expect(
      isCoordinatorReadyForSend(
        mkSession({
          harness: "antigravity",
          sessionId: "conv-1",
          state: "waiting",
          prompt: { kind: "permission", at: 1, summary: "Approve tool", answerable: false },
        }),
      ),
    ).toBe(false);
    expect(isCoordinatorReadyForSend(mkSession({ harness: "antigravity", sessionId: "conv-1", state: "done" }))).toBe(true);

    expect(isCoordinatorReadyForSend(mkSession({ harness: "codex", sessionId: undefined, state: "done" }))).toBe(true);
    expect(isCoordinatorReadyForSend(mkSession({ harness: "codex", sessionId: undefined, state: "waiting" }))).toBe(false);
  });

  test("isAwaitingCoordinatorStartup tracks startup and trust prompts for Antigravity, Codex, and Claude", () => {
    expect(isAwaitingCoordinatorStartup(null, undefined, undefined)).toBe(false);
    expect(isAwaitingCoordinatorStartup(null, mkSession({ sessionId: undefined }), undefined)).toBe(false);
    expect(isAwaitingCoordinatorStartup("coord-1", undefined, undefined)).toBe(true);

    // Trust prompts always await startup, even if a sessionId is already populated
    expect(
      isAwaitingCoordinatorStartup(
        "coord-1",
        mkSession({ harness: "antigravity", sessionId: "conv-1", state: "waiting" }),
        { kind: "trust" },
      ),
    ).toBe(true);
    expect(
      isAwaitingCoordinatorStartup(
        "coord-1",
        mkSession({ harness: "claude", sessionId: "sid-1", state: "waiting" }),
        { kind: "trust" },
      ),
    ).toBe(true);

    // Antigravity & Codex await startup only when waiting without sessionId (untrusted folder before trust card renders)
    expect(
      isAwaitingCoordinatorStartup("coord-1", mkSession({ harness: "antigravity", sessionId: undefined, state: "waiting" }), undefined),
    ).toBe(true);
    expect(
      isAwaitingCoordinatorStartup("coord-1", mkSession({ harness: "codex", sessionId: undefined, state: "waiting" }), undefined),
    ).toBe(true);
    expect(
      isAwaitingCoordinatorStartup("coord-1", mkSession({ harness: "antigravity", sessionId: undefined, state: "done" }), undefined),
    ).toBe(false);
    expect(
      isAwaitingCoordinatorStartup("coord-1", mkSession({ harness: "antigravity", sessionId: undefined, state: "working" }), undefined),
    ).toBe(false);
    // Mid-chat approvals with a sessionId do not await startup so direct send still works
    expect(
      isAwaitingCoordinatorStartup(
        "coord-1",
        mkSession({ harness: "antigravity", sessionId: "conv-1", state: "waiting" }),
        { kind: "permission" },
      ),
    ).toBe(false);

    // Claude awaits startup whenever sessionId is missing
    expect(
      isAwaitingCoordinatorStartup("coord-1", mkSession({ harness: "claude", sessionId: undefined, state: "done" }), undefined),
    ).toBe(true);
    expect(
      isAwaitingCoordinatorStartup("coord-1", mkSession({ harness: "claude", sessionId: undefined, state: "unknown" }), undefined),
    ).toBe(true);
    expect(
      isAwaitingCoordinatorStartup("coord-1", mkSession({ harness: "claude", sessionId: "sid-1", state: "done" }), undefined),
    ).toBe(false);
    expect(
      isAwaitingCoordinatorStartup(
        "coord-1",
        mkSession({ harness: "claude", sessionId: "sid-1", state: "waiting" }),
        { kind: "permission" },
      ),
    ).toBe(false);
  });

  test("isChannelContextStale preserves concurrent wakes in same channel and invalidates switches or unmount", () => {
    const reqKey = "1\n/w/repo\nch_bugs";
    const reqGen = 3;

    // Concurrent send in the same channel leaves key and generation unchanged: neither wake invalidates the other.
    expect(
      isChannelContextStale({
        mounted: true,
        currentKey: reqKey,
        requestKey: reqKey,
        currentGen: reqGen,
        requestGen: reqGen,
      }),
    ).toBe(false);

    // Switching channels, switching away & back (incremented gen), or unmounting invalidates the stale wake.
    expect(
      isChannelContextStale({
        mounted: true,
        currentKey: "1\n/w/repo\ngeneral",
        requestKey: reqKey,
        currentGen: reqGen + 1,
        requestGen: reqGen,
      }),
    ).toBe(true);
    expect(
      isChannelContextStale({
        mounted: true,
        currentKey: reqKey,
        requestKey: reqKey,
        currentGen: reqGen + 2,
        requestGen: reqGen,
      }),
    ).toBe(true);
    expect(
      isChannelContextStale({
        mounted: false,
        currentKey: reqKey,
        requestKey: reqKey,
        currentGen: reqGen,
        requestGen: reqGen,
      }),
    ).toBe(true);
  });

  test("unanswerable coordinator PromptCard omits Open terminal button and explains channel chat limitation", () => {
    const now = Date.now();
    const coordOther = mkSession({
      name: "coord-123456789abc-ch_bugs",
      dir: "/home/max/.blimp/coordinators/123456789abc/ch_bugs",
      title: "#bugs coordinator",
      state: "waiting",
      coordinator: { workspace: "/w/repo", channelId: "ch_bugs" },
      prompt: {
        kind: "other",
        at: now,
        answerable: false,
        summary: "Waiting for custom confirmation",
      },
    });
    const html = renderToStaticMarkup(
      createElement(ChannelView, {
        link: mkLink({
          sessions: [coordOther],
          channels: { workspaces: { "/w/repo": { channels: [bugs] } }, bindings: {} },
        }),
        dir: "/w/repo",
        channel: bugs,
        channels: [general, bugs],
        items: [],
        loadingConvs: false,
        onOpenThread: () => {},
        onStarted: () => {},
        onArchive: () => {},
        onPin: () => {},
        onMoveChannel: () => {},
        onOpenModels: () => {},
        onNotice: () => {},
      }),
    );

    expect(html).toContain("This prompt can&#x27;t be answered from channel chat.");
    expect(html).not.toContain("Open terminal");
  });

  test("isCoordinatorRouteMissing distinguishes older blimpd 404 from no-such-channel 404 and 500s", () => {
    expect(isCoordinatorRouteMissing(new ApiError(404, "not found"))).toBe(true);
    expect(isCoordinatorRouteMissing(new ApiError(404, "404 Not Found"))).toBe(true);
    expect(isCoordinatorRouteMissing(new ApiError(404, "no such channel"))).toBe(false);
    expect(isCoordinatorRouteMissing(new ApiError(500, "not found"))).toBe(false);
    expect(isCoordinatorRouteMissing(new Error("not found"))).toBe(false);
  });
});

const mkSchedule = (overrides: Partial<ScheduledJob> = {}): ScheduledJob => ({
  id: "job_11111111",
  workspace: "/w/repo",
  channelId: "ch_bugs",
  name: "Nightly check",
  enabled: true,
  schedule: { kind: "every", minutes: 30 },
  action: { kind: "shell", command: "bun test" },
  createdAt: 100,
  updatedAt: 100,
  ...overrides,
});

const mkBotPost = (overrides: Partial<BotPost> = {}): BotPost => ({
  id: "post_11111111",
  workspace: "/w/repo",
  channelId: "ch_bugs",
  jobId: "job_11111111",
  jobName: "Nightly check",
  actionKind: "shell",
  status: "ok",
  startedAt: 1_000,
  endedAt: 13_500,
  summary: "All tests passed",
  ...overrides,
});

describe("ChannelView scheduled jobs & bot posts", () => {
  test("renders top-bar Jobs button with enabled count and connected running dot when supported, hidden when null", () => {
    const enabledJob = mkSchedule({ id: "job_1", enabled: true });
    const enabledRunning = mkSchedule({ id: "job_2", enabled: true });
    const pausedJob = mkSchedule({ id: "job_3", enabled: false });
    const otherChannelJob = mkSchedule({ id: "job_other", channelId: "general", enabled: true });

    const supportedHtml = renderToStaticMarkup(
      createElement(ChannelView, {
        link: mkLink({
          schedules: [enabledJob, enabledRunning, pausedJob, otherChannelJob],
          runningScheduleIds: ["job_2"],
          botPosts: [],
        }),
        dir: "/w/repo",
        channel: bugs,
        channels: [general, bugs],
        items: [],
        loadingConvs: false,
        onOpenThread: () => {},
        onStarted: () => {},
        onArchive: () => {},
        onPin: () => {},
        onMoveChannel: () => {},
        onOpenModels: () => {},
        onNotice: () => {},
      }),
    );

    expect(supportedHtml).toContain("Jobs");
    expect(supportedHtml).toContain('aria-label="Job running"');
    expect(supportedHtml).toContain('title="Scheduled jobs in #bugs"');
    expect(supportedHtml).toContain('class="ch-badge-count">2<');

    // Offline link must never show stale running spinner/dot
    const offlineHtml = renderToStaticMarkup(
      createElement(ChannelView, {
        link: mkLink({
          status: "offline",
          schedules: [enabledJob, enabledRunning],
          runningScheduleIds: ["job_2"],
          botPosts: [],
        }),
        dir: "/w/repo",
        channel: bugs,
        channels: [general, bugs],
        items: [],
        loadingConvs: false,
        onOpenThread: () => {},
        onStarted: () => {},
        onArchive: () => {},
        onPin: () => {},
        onMoveChannel: () => {},
        onOpenModels: () => {},
        onNotice: () => {},
      }),
    );
    expect(offlineHtml).toContain("Jobs");
    expect(offlineHtml).not.toContain("ch-job-dot running");
    expect(offlineHtml).not.toContain('aria-label="Job running"');

    // Legacy server (schedules === null) hides Jobs button cleanly
    const legacyHtml = renderToStaticMarkup(
      createElement(ChannelView, {
        link: mkLink({ schedules: null, botPosts: null }),
        dir: "/w/repo",
        channel: bugs,
        channels: [general, bugs],
        items: [],
        loadingConvs: false,
        onOpenThread: () => {},
        onStarted: () => {},
        onArchive: () => {},
        onPin: () => {},
        onMoveChannel: () => {},
        onOpenModels: () => {},
        onNotice: () => {},
      }),
    );
    expect(legacyHtml).not.toContain('title="Scheduled jobs in #bugs"');
    expect(legacyHtml).not.toContain(">Jobs<");
  });

  test("renders interleaved bot cards (ok, attention, error, running), shell output toggle, AI View thread, and strict quiet-when-green", () => {
    const now = Date.now();
    const okPost = mkBotPost({
      id: "post_ok",
      jobName: "Green lint",
      actionKind: "shell",
      status: "ok",
      unread: true as unknown as undefined, // malformed unread on ok must stay quiet!
      startedAt: now - 40_000,
      endedAt: now - 28_000,
      summary: "0 lint warnings",
      command: "bun run lint",
      output: "All files clean",
      exitCode: 0,
    });
    const attnPost = mkBotPost({
      id: "post_attn",
      jobName: "Security review",
      actionKind: "prompt",
      status: "attention",
      unread: true,
      startedAt: now - 30_000,
      endedAt: now - 10_000,
      summary: "Found 2 outdated tokens",
      threadSessionId: "sess-sec-1",
      threadHarness: "codex",
    });
    const errPost = mkBotPost({
      id: "post_err",
      jobName: "Suite check",
      actionKind: "shell",
      status: "error",
      unread: true,
      startedAt: now - 20_000,
      endedAt: now - 15_000,
      summary: "Exit 1 in unit suite",
      command: "bun test",
      output: "1 failed",
      exitCode: 1,
    });
    const runningPost = mkBotPost({
      id: "post_run",
      jobName: "Deploy verify",
      actionKind: "prompt",
      status: "running",
      startedAt: now - 5_000,
      endedAt: undefined,
      summary: "Checking staging health…",
    });

    const html = renderToStaticMarkup(
      createElement(ChannelView, {
        link: mkLink({
          schedules: [],
          botPosts: [okPost, attnPost, errPost, runningPost],
        }),
        dir: "/w/repo",
        channel: bugs,
        channels: [general, bugs],
        items: [],
        loadingConvs: false,
        onOpenThread: () => {},
        onStarted: () => {},
        onArchive: () => {},
        onPin: () => {},
        onMoveChannel: () => {},
        onOpenModels: () => {},
        onNotice: () => {},
      }),
    );

    expect(html).toContain("ch-msg ch-msg-bot status-ok");
    expect(html).not.toContain("ch-msg ch-msg-bot status-ok unread");
    expect(html).toContain("ch-bot-stripe status-ok");
    expect(html).toContain("ch-bot-badge");
    expect(html).toContain(">Bot<");
    expect(html).toMatch(/class="ch-msg-av bot[^"]*"[^>]*><svg /);
    expect(html).toContain("Green lint");
    expect(html).toContain(">OK<");
    expect(html).toContain("0 lint warnings");
    expect(html).toContain("12s");
    expect(html).toContain("Show output");

    expect(html).toContain("ch-msg ch-msg-bot status-attention unread");
    expect(html).toContain("ch-bot-stripe status-attention");
    expect(html).toContain("Security review");
    expect(html).toContain(">Needs look<");
    expect(html).toContain("Found 2 outdated tokens");
    expect(html).toContain("View thread");

    expect(html).toContain("ch-msg ch-msg-bot status-error unread");
    expect(html).toContain("ch-bot-stripe status-error");
    expect(html).toContain("Suite check");
    expect(html).toContain(">Failed<");
    expect(html).toContain("Exit 1 in unit suite");

    expect(html).toContain("ch-msg ch-msg-bot status-running");
    expect(html).toContain("ch-bot-stripe status-running");
    expect(html).toContain(">Running<");
    expect(html).toContain("state-working");
    expect(html).toContain('aria-label="Dismiss Green lint"');
    expect(html).not.toContain("No threads in #bugs yet");
    expect(html).not.toContain("ch-bot-card");

    // Quiet-when-green isolation: a channel with only an ok post (even with malformed unread) renders zero unread-dot
    const onlyOkHtml = renderToStaticMarkup(
      createElement(ChannelView, {
        link: mkLink({ schedules: [], botPosts: [okPost] }),
        dir: "/w/repo",
        channel: bugs,
        channels: [general, bugs],
        items: [],
        loadingConvs: false,
        onOpenThread: () => {},
        onStarted: () => {},
        onArchive: () => {},
        onPin: () => {},
        onMoveChannel: () => {},
        onOpenModels: () => {},
        onNotice: () => {},
      }),
    );
    expect(onlyOkHtml).not.toContain("unread-dot");
    expect(onlyOkHtml).not.toContain("status-attention");

    // Offline link gates running spinner on bot card
    const offlineRunningHtml = renderToStaticMarkup(
      createElement(ChannelView, {
        link: mkLink({ status: "offline", schedules: [], botPosts: [runningPost] }),
        dir: "/w/repo",
        channel: bugs,
        channels: [general, bugs],
        items: [],
        loadingConvs: false,
        onOpenThread: () => {},
        onStarted: () => {},
        onArchive: () => {},
        onPin: () => {},
        onMoveChannel: () => {},
        onOpenModels: () => {},
        onNotice: () => {},
      }),
    );
    expect(offlineRunningHtml).not.toContain("state-working");
  });

  test("filterTimelineEntries matches bot post jobName, summary, command, output, and status", () => {
    const shellPost = mkBotPost({
      id: "post_sh",
      jobName: "Nightly test suite",
      summary: "All specs clean",
      command: "bun test src",
      output: "42 pass 0 fail",
      status: "ok",
    });
    const aiPost = mkBotPost({
      id: "post_ai",
      actionKind: "prompt",
      jobName: "PR audit",
      summary: "Needs manual verification",
      status: "attention",
      startedAt: 2_000,
    });
    const entries = buildChannelTimeline([], [], [shellPost, aiPost]);

    expect(filterTimelineEntries(entries, "nightly").map((e) => e.key)).toEqual(["bot:post_sh"]);
    expect(filterTimelineEntries(entries, "SPECS CLEAN").map((e) => e.key)).toEqual(["bot:post_sh"]);
    expect(filterTimelineEntries(entries, "bun test src").map((e) => e.key)).toEqual(["bot:post_sh"]);
    expect(filterTimelineEntries(entries, "42 pass").map((e) => e.key)).toEqual(["bot:post_sh"]);
    expect(filterTimelineEntries(entries, "attention").map((e) => e.key)).toEqual(["bot:post_ai"]);
    expect(filterTimelineEntries(entries, "nonexistent")).toEqual([]);
  });

  test("resolveBotThreadRef prefers live session matching threadSessionId, falling back to archived", () => {
    const post = mkBotPost({ actionKind: "prompt", threadSessionId: "sess-123", threadHarness: "codex" });
    const liveMatch = mkSession({ name: "repo-live-1", sessionId: "sess-123" });
    const segmentMatch = mkSession({ name: "repo-live-seg", sessionId: "sess-456", segmentIds: ["sess-123"] });

    expect(resolveBotThreadRef(post, [liveMatch])).toEqual({ kind: "live", name: "repo-live-1" });
    expect(resolveBotThreadRef(post, [segmentMatch])).toEqual({ kind: "live", name: "repo-live-seg" });
    expect(resolveBotThreadRef(post, [])).toEqual({
      kind: "archived",
      sessionId: "sess-123",
      harness: "codex",
    });
    expect(resolveBotThreadRef(mkBotPost({ actionKind: "prompt", threadSessionId: "sess-123" }), null)).toEqual({
      kind: "archived",
      sessionId: "sess-123",
      harness: "claude",
    });
    expect(resolveBotThreadRef(mkBotPost({ threadSessionId: undefined }), [])).toBeNull();
  });

  test("unreadBotPostSignature and canMarkBotPostsSeen rate-limit per unread signature and focus/front state", () => {
    const posts = [
      mkBotPost({ id: "post_b", status: "error", unread: true }),
      mkBotPost({ id: "post_ok", status: "ok" }),
      mkBotPost({ id: "post_a", status: "attention", unread: true }),
    ];
    const sig = unreadBotPostSignature(posts);
    expect(sig).toBe("post_a,post_b");
    expect(unreadBotPostSignature([mkBotPost({ id: "post_ok", status: "ok" })])).toBe("");

    const base = {
      front: true,
      connected: true,
      focused: true,
      fetchKey: "1\n/w/repo\nch_bugs",
      sig,
      inFlightKey: null,
      lastSent: null,
      now: 10_000,
    };
    expect(canMarkBotPostsSeen(base)).toBe(true);
    expect(canMarkBotPostsSeen({ ...base, front: false })).toBe(false);
    expect(canMarkBotPostsSeen({ ...base, connected: false })).toBe(false);
    expect(canMarkBotPostsSeen({ ...base, focused: false })).toBe(false);
    expect(canMarkBotPostsSeen({ ...base, sig: "" })).toBe(false);
    expect(canMarkBotPostsSeen({ ...base, inFlightKey: "1\n/w/repo\nch_bugs\0post_a,post_b" })).toBe(false);

    // Rate-limited within 3s for same key+sig, allowed after 3s or when sig changes
    const prev = { key: "1\n/w/repo\nch_bugs", sig, at: 9_000 };
    expect(canMarkBotPostsSeen({ ...base, lastSent: prev, now: 10_000 })).toBe(false);
    expect(canMarkBotPostsSeen({ ...base, lastSent: prev, now: 12_500 })).toBe(true);
    expect(canMarkBotPostsSeen({ ...base, sig: "post_a,post_b,post_c", lastSent: prev, now: 10_000 })).toBe(true);
  });
});
