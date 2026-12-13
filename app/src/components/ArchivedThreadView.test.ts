import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Api, type Channel, type Conversation } from "../lib/api";
import type { ServerLink } from "../lib/connection";
import {
  ArchivedThreadView,
  ThreadHeader,
  conversationPill,
  isResumableHarness,
  markArchivedThreadSeen,
} from "./ArchivedThreadView";

const general: Channel = { id: "general", name: "general", createdAt: 0 };
const bugs: Channel = { id: "ch_bugs", name: "bugs", createdAt: 10 };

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
    channels: { workspaces: {}, bindings: {} },
    conn: null,
    api: new Api({ id: "lab", base: "http://127.0.0.1:1", token: "t", home: "/home/max" }),
    ...overrides,
  }) as unknown as ServerLink;

describe("isResumableHarness and markArchivedThreadSeen", () => {
  test("recognizes resumable harnesses and rejects shell/run/custom", () => {
    expect(isResumableHarness("claude")).toBe(true);
    expect(isResumableHarness("glm")).toBe(true);
    expect(isResumableHarness("antigravity")).toBe(true);
    expect(isResumableHarness("codex")).toBe(true);
    expect(isResumableHarness(undefined)).toBe(true);

    expect(isResumableHarness("shell")).toBe(false);
    expect(isResumableHarness("run")).toBe(false);
    expect(isResumableHarness("custom")).toBe(false);
  });

  test("marks unread archived thread seen once per sessionId when ready and front, then invokes onSeen", async () => {
    const seenCalls: string[] = [];
    let onSeenCount = 0;
    const seenSent = new Set<string>();
    const api = {
      seen: async (id: string) => {
        seenCalls.push(id);
      },
    };
    const sid = "11111111-1111-1111-1111-111111111111";

    // Skips while not ready, not front, not unread, or offline.
    expect(
      await markArchivedThreadSeen({
        ready: false,
        front: true,
        unread: true,
        sessionId: sid,
        api,
        connected: true,
        seenSent,
        onSeen: () => onSeenCount++,
      }),
    ).toBe(false);
    expect(
      await markArchivedThreadSeen({
        ready: true,
        front: false,
        unread: true,
        sessionId: sid,
        api,
        connected: true,
        seenSent,
        onSeen: () => onSeenCount++,
      }),
    ).toBe(false);
    expect(
      await markArchivedThreadSeen({
        ready: true,
        front: true,
        unread: false,
        sessionId: sid,
        api,
        connected: true,
        seenSent,
        onSeen: () => onSeenCount++,
      }),
    ).toBe(false);
    expect(seenCalls).toEqual([]);
    expect(onSeenCount).toBe(0);

    // Fires once when ready, front, and unread; repeated invocation for same sessionId is deduped.
    expect(
      await markArchivedThreadSeen({
        ready: true,
        front: true,
        unread: true,
        sessionId: sid,
        api,
        connected: true,
        seenSent,
        onSeen: () => onSeenCount++,
      }),
    ).toBe(true);
    expect(
      await markArchivedThreadSeen({
        ready: true,
        front: true,
        unread: true,
        sessionId: sid,
        api,
        connected: true,
        seenSent,
        onSeen: () => onSeenCount++,
      }),
    ).toBe(false);
    expect(seenCalls).toEqual([sid]);
    expect(onSeenCount).toBe(1);

    // Failed seen call removes sessionId from seenSent so retry is possible.
    const sid2 = "22222222-2222-2222-2222-222222222222";
    let failNext = true;
    const flakyApi = {
      seen: async (id: string) => {
        if (failNext) throw new Error("offline");
        seenCalls.push(id);
      },
    };
    expect(
      await markArchivedThreadSeen({
        ready: true,
        front: true,
        unread: true,
        sessionId: sid2,
        api: flakyApi,
        connected: true,
        seenSent,
        onSeen: () => onSeenCount++,
      }),
    ).toBe(false);
    expect(seenSent.has(sid2)).toBe(false);
    failNext = false;
    expect(
      await markArchivedThreadSeen({
        ready: true,
        front: true,
        unread: true,
        sessionId: sid2,
        api: flakyApi,
        connected: true,
        seenSent,
        onSeen: () => onSeenCount++,
      }),
    ).toBe(true);
    expect(seenCalls).toEqual([sid, sid2]);
    expect(onSeenCount).toBe(2);
  });
});

describe("ThreadHeader", () => {
  test("renders #channel breadcrumb, title, pill, archived tag, pin toggle, Move menu when channels > 1, and workbenchControls", () => {
    const html = renderToStaticMarkup(
      createElement(ThreadHeader, {
        channel: bugs,
        channels: [general, bugs],
        title: "Fix webhook retry",
        pill: conversationPill(mkConv()),
        archived: true,
        pinned: true,
        onBack: () => {},
        onPin: () => {},
        onMoveChannel: () => {},
        workbenchControls: createElement("button", { type: "button", "data-wb": "files" }, "Files"),
      }),
    );

    expect(html).toContain('title="Back to #bugs (⌘[)"');
    expect(html).toContain('aria-label="Back to #bugs"');
    expect(html).toContain('class="thread-crumb-back-icon"');
    expect(html).toContain(">bugs<");
    expect(html).toContain("Fix webhook retry");
    expect(html).toContain(">Sonnet<");
    expect(html).toContain(">Archived<");
    expect(html).toContain(">Unpin<");
    expect(html).toContain('title="Move to channel…"');
    expect(html).toContain('data-wb="files"');
  });

  test("omits Move menu when workspace has only one channel and shows Archive button when onArchive is provided", () => {
    const html = renderToStaticMarkup(
      createElement(ThreadHeader, {
        channel: general,
        channels: [general],
        title: "Live thread",
        pill: null,
        pinned: false,
        onBack: () => {},
        onPin: () => {},
        onMoveChannel: () => {},
        onArchive: () => {},
      }),
    );

    expect(html).toContain(">Pin<");
    expect(html).not.toContain('title="Move to channel…"');
    expect(html).toContain(">Archive<");
  });
});

describe("ArchivedThreadView SSR", () => {
  test("renders immediate loading skeleton and reply-to-resume box for resumable harnesses", () => {
    const html = renderToStaticMarkup(
      createElement(ArchivedThreadView, {
        link: mkLink(),
        dir: "/w/repo",
        channel: bugs,
        channels: [general, bugs],
        conversation: mkConv(),
        pinned: false,
        front: true,
        onBack: () => {},
        onResumed: () => {},
        onPin: () => {},
        onMoveChannel: () => {},
        onStartFollowUp: () => {},
        onSeen: () => {},
        onNotice: () => {},
      }),
    );

    expect(html).toContain("archived-skeleton");
    expect(html).toContain("archived-skeleton-line");
    expect(html).not.toContain("No messages recorded in this thread.");
    expect(html).toContain('placeholder="Reply to resume this thread…"');
    expect(html).toContain('aria-label="Attach files"');
    expect(html).not.toContain("Start follow-up thread");
  });

  test("renders offline error with Retry button when server is offline", () => {
    const html = renderToStaticMarkup(
      createElement(ArchivedThreadView, {
        link: mkLink({ status: "offline", api: null }),
        dir: "/w/repo",
        channel: general,
        channels: [general],
        conversation: mkConv(),
        pinned: false,
        front: true,
        onBack: () => {},
        onResumed: () => {},
        onPin: () => {},
        onMoveChannel: () => {},
        onStartFollowUp: () => {},
        onSeen: () => {},
        onNotice: () => {},
      }),
    );

    expect(html).toContain("Not connected to server.");
    expect(html).toContain(">Retry<");
  });

  test("renders non-resumable bar with Start follow-up thread button for shell/run/custom harnesses", () => {
    for (const harness of ["shell", "run", "custom"] as const) {
      const html = renderToStaticMarkup(
        createElement(ArchivedThreadView, {
          link: mkLink(),
          dir: "/w/repo",
          channel: general,
          channels: [general],
          conversation: mkConv({ harness, pill: { harness, text: harness } }),
          pinned: false,
          front: true,
          onBack: () => {},
          onResumed: () => {},
          onPin: () => {},
          onMoveChannel: () => {},
          onStartFollowUp: () => {},
          onSeen: () => {},
          onNotice: () => {},
        }),
      );

      expect(html).toContain("This session can&#x27;t be resumed directly.");
      expect(html).toContain(">Start follow-up thread<");
      expect(html).not.toContain('placeholder="Reply to resume this thread…"');
    }
  });
});
