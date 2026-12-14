import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Channel, Conversation, Session } from "../lib/api";
import type { ChannelThreadItem } from "../lib/channels";
import { ActiveSessionsDock, deskSessionDetail, groupDeskSessions } from "./ActiveSessionsDock";

const general: Channel = { id: "general", name: "general", createdAt: 0 };
const ios: Channel = { id: "ch_ios", name: "ios", createdAt: 10 };

const mkSession = (overrides: Partial<Session> = {}): Session => ({
  name: "repo-1",
  kind: "claude",
  harness: "claude",
  pid: 1,
  clients: 0,
  created: 100,
  dir: "/w/repo",
  cmd: "claude",
  title: "Task",
  status: "idle",
  state: "done",
  ...overrides,
});

const mkLive = (
  overrides: Partial<Session>,
  opts: { channelId?: string; updatedAt?: number; title?: string; pinned?: boolean } = {},
): ChannelThreadItem => {
  const session = mkSession(overrides);
  return {
    kind: "live",
    key: `live:${session.name}`,
    channelId: opts.channelId ?? "general",
    pinned: opts.pinned ?? false,
    createdAt: session.created * 1000,
    updatedAt: opts.updatedAt ?? session.updatedAt ?? session.created * 1000,
    title: opts.title ?? session.title,
    session,
  };
};

const mkArchived = (overrides: Partial<Conversation> = {}, channelId = "general"): ChannelThreadItem => ({
  kind: "archived",
  key: `archived:${overrides.sessionId ?? "arch-1"}`,
  channelId,
  pinned: false,
  createdAt: 500,
  updatedAt: 500,
  title: overrides.title ?? "Archived task",
  conversation: {
    sessionId: overrides.sessionId ?? "arch-1",
    title: overrides.title ?? "Archived task",
    updatedAt: 500,
    harness: "claude",
    ...overrides,
  },
});

describe("groupDeskSessions", () => {
  test("excludes archived, coordinator, and assistant items", () => {
    const items: ChannelThreadItem[] = [
      mkArchived({ sessionId: "arch-1", title: "Old thread" }),
      mkLive({ name: "coord-1", coordinator: { workspace: "/w/repo", channelId: "general" } }),
      mkLive({ name: "assistant", assistant: true }),
      mkLive({ name: "live-1", state: "working", title: "Real session" }),
    ];

    const grouped = groupDeskSessions(items, { scope: "all", activeChannelId: "general" });
    expect(grouped.total).toBe(1);
    expect(grouped.working.map((i) => i.session.name)).toEqual(["live-1"]);
    expect(grouped.needsYou).toEqual([]);
    expect(grouped.ready).toEqual([]);
  });

  test("groups and sorts needsYou (oldest first), working (stable by created newest first), and ready (unread first, then newest first)", () => {
    const items: ChannelThreadItem[] = [
      mkLive({ name: "w-new", state: "waiting" }, { updatedAt: 300 }),
      mkLive({ name: "w-old-b", state: "waiting" }, { updatedAt: 100 }),
      mkLive({ name: "w-old-a", state: "waiting" }, { updatedAt: 100 }),
      mkLive({ name: "wk-old", state: "working", created: 100 }, { updatedAt: 999 }),
      mkLive({ name: "wk-new-b", state: "working", created: 200 }, { updatedAt: 150 }),
      mkLive({ name: "wk-new-a", state: "working", created: 200 }, { updatedAt: 400 }),
      mkLive({ name: "r-read-new", state: "done", unread: false }, { updatedAt: 900 }),
      mkLive({ name: "r-unread-old", state: "done", unread: true }, { updatedAt: 100 }),
      mkLive({ name: "r-unread-new", state: "unknown", unread: true }, { updatedAt: 500 }),
      mkLive({ name: "r-read-old", state: "done" }, { updatedAt: 200 }),
    ];

    const grouped = groupDeskSessions(items, { scope: "all", activeChannelId: "general" });
    expect(grouped.total).toBe(10);
    expect(grouped.needsYou.map((i) => i.session.name)).toEqual(["w-old-a", "w-old-b", "w-new"]);
    expect(grouped.working.map((i) => i.session.name)).toEqual(["wk-new-a", "wk-new-b", "wk-old"]);
    expect(grouped.ready.map((i) => i.session.name)).toEqual([
      "r-unread-new",
      "r-unread-old",
      "r-read-new",
      "r-read-old",
    ]);
  });

  test("filters by activeChannelId when scope is channel", () => {
    const items: ChannelThreadItem[] = [
      mkLive({ name: "gen-wait", state: "waiting" }, { channelId: "general", updatedAt: 100 }),
      mkLive({ name: "ios-work", state: "working" }, { channelId: "ch_ios", updatedAt: 200 }),
      mkLive({ name: "ios-done", state: "done" }, { channelId: "ch_ios", updatedAt: 300 }),
    ];

    const allScope = groupDeskSessions(items, { scope: "all", activeChannelId: "ch_ios" });
    expect(allScope.total).toBe(3);

    const chanScope = groupDeskSessions(items, { scope: "channel", activeChannelId: "ch_ios" });
    expect(chanScope.total).toBe(2);
    expect(chanScope.needsYou).toEqual([]);
    expect(chanScope.working.map((i) => i.session.name)).toEqual(["ios-work"]);
    expect(chanScope.ready.map((i) => i.session.name)).toEqual(["ios-done"]);

    const emptyScope = groupDeskSessions(items, { scope: "channel", activeChannelId: "ch_missing" });
    expect(emptyScope).toEqual({ needsYou: [], working: [], ready: [], total: 0 });
  });
});

describe("deskSessionDetail", () => {
  test("prefers waitingFor, then prompt summary, branch, note text, then relative time", () => {
    const now = 100_000;
    const base = (s: Partial<Session>) => mkLive(s, { updatedAt: now - 120_000 }) as Extract<ChannelThreadItem, { kind: "live" }>;

    expect(
      deskSessionDetail(
        base({
          waitingFor: "Allow Bash",
          prompt: { kind: "permission", at: now, answerable: true, summary: "Prompt summary" },
          work: { branch: "feat/x" },
          note: { status: "done", text: "Note", at: now },
        }),
        now,
      ),
    ).toBe("Allow Bash");
    expect(
      deskSessionDetail(
        base({
          prompt: { kind: "question", at: now, answerable: true, summary: "Pick one" },
          work: { branch: "feat/x" },
        }),
        now,
      ),
    ).toBe("Pick one");
    expect(deskSessionDetail(base({ work: { branch: "feat/x" }, note: { status: "done", text: "Note", at: now } }), now)).toBe("feat/x");
    expect(deskSessionDetail(base({ git: { cwd: "/w/repo", branch: "main" } }), now)).toBe("main");
    expect(deskSessionDetail(base({ note: { status: "done", text: "Finished", at: now } }), now)).toBe("Finished");
    expect(deskSessionDetail(base({}), now)).toBe("2m ago");
  });
});

describe("ActiveSessionsDock rendering", () => {
  test("renders header, scope buttons, non-empty grouped rows with active/waiting/unread states, channel tags, and archive controls", () => {
    const now = 1_000_000;
    const waitingItem = mkLive(
      {
        name: "s-wait",
        title: "Wire APNs redaction",
        state: "waiting",
        waitingFor: "Allow editing payload.ts",
        pill: { harness: "codex", text: "Codex · 5.3" },
      },
      { channelId: "general", updatedAt: now - 60_000 },
    );
    const workingItem = mkLive(
      {
        name: "s-work",
        title: "Tighten swipe guard",
        state: "working",
        work: { branch: "fix/swipe" },
        pill: { harness: "claude", text: "Claude · Opus" },
      },
      { channelId: "ch_ios", updatedAt: now - 30_000 },
    );
    const readyUnreadItem = mkLive(
      {
        name: "s-unread",
        title: "Audit cron DST",
        state: "done",
        unread: true,
        note: { status: "done", text: "11 tests pass", at: now - 10_000 },
        pill: { harness: "antigravity", text: "AGY · Neon" },
      },
      { channelId: "general", updatedAt: now - 10_000 },
    );
    const archivedItem = mkArchived({ title: "Should stay off desk" });

    const html = renderToStaticMarkup(
      createElement(ActiveSessionsDock, {
        items: [archivedItem, waitingItem, workingItem, readyUnreadItem],
        channels: [general, ios],
        activeChannel: general,
        activeThread: { kind: "live", name: "s-work" },
        now,
        onOpenThread: () => {},
        onArchive: () => {},
        onNewSession: () => {},
      }),
    );

    expect(html).toContain('<aside class="desk-dock" aria-label="Active sessions">');
    expect(html).toContain(">Active<");
    expect(html).toContain('class="desk-count">3<');
    expect(html).toContain("</svg>New<");
    expect(html).toContain(">All channels<");
    expect(html).toContain(">#general<");

    expect(html).toContain('class="desk-group waiting">Needs you<');
    expect(html).toContain('class="desk-group">Working<');
    expect(html).toContain('class="desk-group">Done<');

    expect(html).toContain("desk-row waiting");
    expect(html).toContain("desk-row active");
    expect(html).toContain('aria-current="true"');
    expect(html).toContain('class="ch-state-dot waiting"');
    expect(html).toContain('class="ch-state-dot unread"');
    expect(html).not.toContain("harness-pill");
    expect(html).toContain("desk-row unread");
    expect(html).toContain("Wire APNs redaction");
    expect(html).toContain("Allow editing payload.ts");
    expect(html).toContain("Tighten swipe guard");
    expect(html).toContain("fix/swipe");
    expect(html).toContain("#ios");
    expect(html).toContain("Audit cron DST");
    expect(html).toContain("11 tests pass");
    expect(html).toContain('aria-label="Archive Wire APNs redaction"');
    expect(html).toContain('title="Archive / clear off desk"');
    expect(html).toContain('class="desk-row-main"');
    expect(html).not.toContain('role="button"');
    expect(html).not.toContain("Should stay off desk");
  });

  test("omits empty sections and renders plain empty copy when no live sessions exist", () => {
    const workingOnly = mkLive({ name: "s-work", title: "Solo worker", state: "working" });
    const partialHtml = renderToStaticMarkup(
      createElement(ActiveSessionsDock, {
        items: [workingOnly],
        channels: [general],
        activeChannel: general,
        now: 100_000,
        onOpenThread: () => {},
        onArchive: () => {},
        onNewSession: () => {},
      }),
    );
    expect(partialHtml).toContain(">Working<");
    expect(partialHtml).not.toContain(">Needs you<");
    expect(partialHtml).not.toContain(">Done<");

    const emptyHtml = renderToStaticMarkup(
      createElement(ActiveSessionsDock, {
        items: [mkArchived()],
        channels: [general, ios],
        activeChannel: ios,
        now: 100_000,
        onOpenThread: () => {},
        onArchive: () => {},
        onNewSession: () => {},
      }),
    );
    expect(emptyHtml).toContain('class="desk-count">0<');
    expect(emptyHtml).toContain("Desk is clear. Type @model in #ios or click + New to start a session.");
    expect(emptyHtml).not.toContain(">Needs you<");
    expect(emptyHtml).not.toContain(">Working<");
    expect(emptyHtml).not.toContain(">Done<");
  });
});
