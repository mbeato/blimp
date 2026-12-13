import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Api, type Channel, type Conversation } from "../lib/api";
import type { ServerLink } from "../lib/connection";
import {
  ArchivedThreadView,
  ThreadHeader,
  conversationPill,
  freePlainUploadName,
  isResumableHarness,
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

describe("isResumableHarness and freePlainUploadName", () => {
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

  test("generates collision-free plain upload filenames without spaces", () => {
    const taken = new Set(["Screenshot-1.png", "Screenshot-1-2.png", "archive.tar.gz"]);
    expect(freePlainUploadName("fresh file.png", taken)).toBe("fresh-file.png");
    expect(freePlainUploadName("Screenshot-1.png", taken)).toBe("Screenshot-1-3.png");
    expect(freePlainUploadName("archive.tar.gz", taken)).toBe("archive-2.tar.gz");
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
        onBack: () => {},
        onResumed: () => {},
        onPin: () => {},
        onMoveChannel: () => {},
        onStartFollowUp: () => {},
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
        onBack: () => {},
        onResumed: () => {},
        onPin: () => {},
        onMoveChannel: () => {},
        onStartFollowUp: () => {},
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
          onBack: () => {},
          onResumed: () => {},
          onPin: () => {},
          onMoveChannel: () => {},
          onStartFollowUp: () => {},
          onNotice: () => {},
        }),
      );

      expect(html).toContain("This session can&#x27;t be resumed directly.");
      expect(html).toContain(">Start follow-up thread<");
      expect(html).not.toContain('placeholder="Reply to resume this thread…"');
    }
  });
});
