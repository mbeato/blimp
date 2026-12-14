import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Conversation, Session } from "../lib/api";
import type { ChannelThreadItem } from "../lib/channels";
import { ActiveThreadsPopover, liveThreadState, PinnedThreadsPopover, threadRefOf } from "./ThreadPopovers";

const mkSession = (overrides: Partial<Session>): Session => ({
  name: "repo-1",
  kind: "claude",
  harness: "claude",
  pid: 1,
  clients: 0,
  created: 100,
  dir: "/w/repo",
  cmd: "claude",
  title: "Live thread",
  status: "idle",
  state: "done",
  ...overrides,
});

const mkConv = (overrides: Partial<Conversation>): Conversation => ({
  sessionId: "11111111-1111-1111-1111-111111111111",
  title: "Archived thread",
  updatedAt: 50_000,
  harness: "claude",
  ...overrides,
});

const mkLiveItem = (overrides: Partial<Session>, pinned = false): ChannelThreadItem => {
  const session = mkSession(overrides);
  return {
    kind: "live",
    key: `live:${session.name}`,
    channelId: "general",
    pinned,
    createdAt: session.created * 1000,
    updatedAt: session.updatedAt ?? session.created * 1000,
    title: session.title,
    session,
  };
};

const mkArchivedItem = (overrides: Partial<Conversation>, pinned = false): ChannelThreadItem => {
  const conversation = mkConv(overrides);
  return {
    kind: "archived",
    key: `archived:${conversation.sessionId}`,
    channelId: "general",
    pinned,
    createdAt: conversation.createdAt ?? conversation.updatedAt,
    updatedAt: conversation.updatedAt,
    title: conversation.title,
    conversation,
  };
};

test("waiting and working take priority over unread in the feed and channel sidebar", () => {
  expect(liveThreadState(mkSession({ state: "waiting", unread: true }))).toBe("waiting");
  expect(liveThreadState(mkSession({ state: "working", unread: true }))).toBe("working");
  expect(liveThreadState(mkSession({ state: "done", unread: true }))).toBe("unread");
});

describe("ActiveThreadsPopover", () => {
  test("renders live threads only with StateMark, shortened pill, overlap badge, and Archive button", () => {
    const liveWaiting = mkLiveItem({
      name: "s-wait",
      title: "Approve migration",
      state: "waiting",
      pill: { harness: "antigravity", text: "AGY · Neon" },
      overlaps: [
        {
          with: "s-other",
          withTitle: "Other",
          withHarness: "codex",
          kind: "merge-conflict",
          files: ["src/a.ts"],
          at: 100,
        },
      ],
    });
    const liveShell = mkLiveItem({
      name: "s-shell",
      kind: "shell",
      harness: "shell",
      title: "s-shell",
      state: "unknown",
    });
    const archivedOnly = mkArchivedItem({ title: "Should not appear in active popover" });

    const html = renderToStaticMarkup(
      createElement(ActiveThreadsPopover, {
        channelName: "bugs",
        items: [liveWaiting, liveShell, archivedOnly],
        onOpen: () => {},
        onArchive: () => {},
        onClose: () => {},
      }),
    );

    expect(html).toContain('role="dialog"');
    expect(html).toContain("Active threads in #bugs");
    expect(html).toContain("Approve migration");
    expect(html).toContain('class="ch-state-dot waiting"');
    expect(html).toContain("harness-pill harness-antigravity");
    expect(html).toContain(">Neon<");
    expect(html).toContain("overlap-pill conflict");
    expect(html).toContain(">Conflict<");
    expect(html).toContain('aria-label="Shell"><svg');
    expect(html).toContain('aria-label="Archive Approve migration"');
    expect(html).not.toContain("Should not appear in active popover");
  });

  test("renders clean empty state when no live threads exist", () => {
    const archived = mkArchivedItem({ title: "Done earlier" });
    const html = renderToStaticMarkup(
      createElement(ActiveThreadsPopover, {
        channelName: "ops",
        items: [archived],
        onOpen: () => {},
        onArchive: () => {},
        onClose: () => {},
      }),
    );
    expect(html).toContain("No active threads in #ops.");
  });
});

describe("PinnedThreadsPopover", () => {
  test("renders pinned threads sorted live first then archived with badges, pills, and Unpin buttons", () => {
    const archivedPinned = mkArchivedItem(
      {
        sessionId: "22222222-2222-2222-2222-222222222222",
        title: "Pinned archived thread",
        harness: "codex",
        pill: { harness: "codex", text: "Codex · 5.3" },
      },
      true,
    );
    const livePinned = mkLiveItem(
      {
        name: "s-pinned",
        title: "Pinned live thread",
        state: "working",
        pill: { harness: "claude", text: "Claude · Opus" },
      },
      true,
    );
    const unpinned = mkLiveItem({ name: "s-normal", title: "Unpinned thread" }, false);

    const html = renderToStaticMarkup(
      createElement(PinnedThreadsPopover, {
        channelName: "general",
        items: [archivedPinned, unpinned, livePinned],
        onOpen: () => {},
        onUnpin: () => {},
        onClose: () => {},
      }),
    );

    const liveIdx = html.indexOf("Pinned live thread");
    const archivedIdx = html.indexOf("Pinned archived thread");
    expect(liveIdx).toBeGreaterThan(-1);
    expect(archivedIdx).toBeGreaterThan(liveIdx);
    expect(html).toContain("ch-archived-tag");
    expect(html).toContain(">Archived<");
    expect(html).toContain(">Opus<");
    expect(html).toContain(">5.3<");
    expect(html).toContain('aria-label="Unpin Pinned live thread"');
    expect(html).toContain('aria-label="Unpin Pinned archived thread"');
    expect(html).not.toContain("Unpinned thread");
  });

  test("renders clean empty state when no pinned threads exist", () => {
    const html = renderToStaticMarkup(
      createElement(PinnedThreadsPopover, {
        channelName: "general",
        items: [mkLiveItem({ title: "Not pinned" }, false)],
        onOpen: () => {},
        onUnpin: () => {},
        onClose: () => {},
      }),
    );
    expect(html).toContain("No pinned threads in #general yet.");
  });
});

describe("threadRefOf", () => {
  test("maps live and archived items to ThreadRef with safe harness fallback", () => {
    expect(threadRefOf(mkLiveItem({ name: "blimp-1" }))).toEqual({ kind: "live", name: "blimp-1" });
    expect(threadRefOf(mkArchivedItem({ sessionId: "abc", harness: "codex" }))).toEqual({
      kind: "archived",
      sessionId: "abc",
      harness: "codex",
    });
    expect(threadRefOf(mkArchivedItem({ sessionId: "def", harness: undefined }))).toEqual({
      kind: "archived",
      sessionId: "def",
      harness: "claude",
    });
  });
});
