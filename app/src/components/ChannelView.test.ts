import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Api, type Channel, type Conversation, type Session } from "../lib/api";
import type { ChannelThreadItem } from "../lib/channels";
import type { ServerLink } from "../lib/connection";
import { ChannelView, matchesChannelSearch, threadPreviewText } from "./ChannelView";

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

const mkLink = (): ServerLink =>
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

    // Top bar
    expect(html).toContain(">bugs<");
    expect(html).toContain("🧵");
    expect(html).toContain("Threads");
    expect(html).toContain("📌");
    expect(html).toContain("Pins");
    expect(html).toContain('placeholder="Filter #bugs…"');
    expect(html).toContain('data-wb-toggle="files"');

    // Day dividers
    expect(html).toContain(">Yesterday<");
    expect(html).toContain(">Today<");

    // Archived card
    expect(html).toContain("Fix flaky CI");
    expect(html).toContain("Investigate test flake in runner");
    expect(html).toContain("4 replies");
    expect(html).toContain("ch-card unread");
    expect(html).toContain(">Sonnet<");
    expect(html).toContain('aria-label="Unpin Fix flaky CI"');

    // Live card
    expect(html).toContain("Migrate schema");
    expect(html).toContain("Run migration script?");
    expect(html).toContain("ch-card waiting");
    expect(html).toContain("feat/channels");
    expect(html).toContain("PR #42 · checks pass");
    expect(html).toContain(">Overlap<");
    expect(html).toContain(">Opus<");
    expect(html).toContain('aria-label="Archive Migrate schema"');

    // Composer
    expect(html).toContain('placeholder="Message #bugs or type @model to pick…"');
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
    expect(emptyHtml).toContain("No threads in #general yet. Type a message or @model below to start one.");
  });
});
