import { describe, expect, test } from "bun:test";
import type { BotPost, ChannelsState, Conversation, Kind, ScheduledJob, Session, SwitchModelGroup } from "./api";
import type { Row } from "./chatrows";
import {
  GENERAL_CHANNEL,
  GENERAL_CHANNEL_ID,
  botPostsForChannel,
  buildChannelThreads,
  buildChannelTimeline,
  buildModelMentions,
  channelBadges,
  channelsForWorkspace,
  convChannelId,
  convPinned,
  coordinatorModelFor,
  findChannelCoordinator,
  formatScheduleSummary,
  liveSessionsByChannel,
  parseChannelMention,
  sameDir,
  schedulesForChannel,
  sessionChannelId,
  sessionPinned,
  waitingSummary,
  workspaceSessions,
  type ChannelLiveSession,
  type ChannelThreadItem,
} from "./channels";

const mkSession = (overrides: Partial<Session>): Session => ({
  name: "repo-1",
  kind: "claude",
  harness: "claude",
  pid: 1,
  clients: 0,
  created: 100,
  dir: "/w/repo",
  cmd: "claude",
  title: "Fix auth",
  status: "idle",
  state: "done",
  ...overrides,
});

const mkConv = (overrides: Partial<Conversation>): Conversation => ({
  sessionId: "11111111-1111-1111-1111-111111111111",
  title: "Old fix",
  updatedAt: 50_000,
  harness: "claude",
  ...overrides,
});

describe("channelsForWorkspace", () => {
  test("falls back cleanly to single #general when server has no channels support", () => {
    expect(channelsForWorkspace(null, "/w/repo")).toEqual([GENERAL_CHANNEL]);
    expect(channelsForWorkspace({ workspaces: {}, bindings: {} }, "/w/repo")).toEqual([GENERAL_CHANNEL]);
  });

  test("respects order with #general always first and appends omitted custom channels", () => {
    const chA = { id: "ch_aaaaaaaa", name: "bugs", createdAt: 10 };
    const chB = { id: "ch_bbbbbbbb", name: "infra", createdAt: 20 };
    const chC = { id: "ch_cccccccc", name: "docs", createdAt: 30 };
    const state: ChannelsState = {
      workspaces: {
        "/w/repo": {
          channels: [chA, chB, chC],
          order: ["ch_cccccccc", "ch_missing", "ch_aaaaaaaa"],
        },
      },
      bindings: {},
    };
    expect(channelsForWorkspace(state, "/w/repo")).toEqual([GENERAL_CHANNEL, chC, chA, chB]);
  });
});

describe("workspaceSessions", () => {
  test("groups worktree sessions by workspaceDir, ignores assistant and coordinators, excludes unrelated folders", () => {
    const main = mkSession({ name: "main", dir: "/w/repo" });
    const wt = mkSession({ name: "wt1", dir: "/w/repo/.claude/worktrees/wt1", workspaceDir: "/w/repo" });
    const assistant = mkSession({ name: "assistant", dir: "/w/repo", assistant: true });
    const coord = mkSession({
      name: "coord-abc123def456-general",
      dir: "/home/max/.blimp/coordinators/abc123def456/general",
      coordinator: { workspace: "/w/repo", channelId: "general" },
    });
    const other = mkSession({ name: "other", dir: "/w/other" });

    expect(workspaceSessions([main, wt, assistant, coord, other], "/w/repo")).toEqual([main, wt]);
    expect(workspaceSessions([wt], "/w/repo/.claude/worktrees/wt1")).toEqual([]);
  });
});

describe("findChannelCoordinator and coordinatorModelFor", () => {
  test("finds live coordinator matching (workspaceDir, channelId) and reads persisted model override", () => {
    const coordGeneral = mkSession({
      name: "coord-111111111111-general",
      dir: "/home/max/.blimp/coordinators/111111111111/general",
      coordinator: { workspace: "/w/repo", channelId: "general" },
    });
    const coordBugs = mkSession({
      name: "coord-111111111111-ch_12345678",
      dir: "/home/max/.blimp/coordinators/111111111111/ch_12345678",
      coordinator: { workspace: "/w/repo", channelId: "ch_12345678" },
    });
    const coordOtherWs = mkSession({
      name: "coord-222222222222-general",
      dir: "/home/max/.blimp/coordinators/222222222222/general",
      coordinator: { workspace: "/w/other", channelId: "general" },
    });
    const regular = mkSession({ name: "repo-1", dir: "/w/repo", channelId: "general" });

    expect(findChannelCoordinator([regular, coordBugs, coordOtherWs, coordGeneral], "/w/repo", "general")).toBe(coordGeneral);
    expect(findChannelCoordinator([regular, coordBugs, coordOtherWs, coordGeneral], "/w/repo", "ch_missing")).toBeUndefined();

    const state: ChannelsState = {
      workspaces: {},
      bindings: {},
      coordinators: {
        "coord-111111111111-ch_12345678": {
          workspace: "/w/repo",
          channelId: "ch_12345678",
          model: "claude-opus-5-5",
          updatedAt: 1000,
        },
        "coord-222222222222-general": {
          workspace: "/w/other",
          channelId: "general",
          model: "claude-haiku-4-5",
          updatedAt: 1000,
        },
      },
    };
    expect(coordinatorModelFor(state, "/w/repo", "ch_12345678")).toBe("claude-opus-5-5");
    expect(coordinatorModelFor(state, "/w/repo", "general")).toBeUndefined();
    expect(coordinatorModelFor(null, "/w/repo", "ch_12345678")).toBeUndefined();
    expect(coordinatorModelFor({ workspaces: {}, bindings: {} }, "/w/repo", "ch_12345678")).toBeUndefined();
  });
});

describe("channel bindings and buildChannelThreads", () => {
  test("deduplicates live sessionId and switched segmentIds against archived conversations", () => {
    const live = mkSession({
      name: "repo-live",
      sessionId: "22222222-2222-2222-2222-222222222222",
      segmentIds: ["11111111-1111-1111-1111-111111111111"],
      channelId: "general",
      created: 200,
      updatedAt: 250_000,
    });
    const prevSegment = mkConv({ sessionId: "11111111-1111-1111-1111-111111111111", channelId: "general" });
    const archived = mkConv({
      sessionId: "33333333-3333-3333-3333-333333333333",
      channelId: "general",
      createdAt: 5_000,
      updatedAt: 10_000,
    });

    const items = buildChannelThreads("general", [live], [prevSegment, archived], null, "/w/repo");
    expect(items.map((x) => x.key)).toEqual(["archived:33333333-3333-3333-3333-333333333333", "live:repo-live"]);
  });

  test("sorts chronologically ascending by createdAt then updatedAt, and respects channel filter and binding updates", () => {
    const state: ChannelsState = {
      workspaces: {
        "/w/repo": { channels: [{ id: "ch_12345678", name: "bugs", createdAt: 1 }] },
      },
      bindings: {
        "name:s-moved": { workspace: "/w/repo", channelId: "ch_12345678", pinned: true, updatedAt: 100 },
        "44444444-4444-4444-4444-444444444444": { workspace: "/w/repo", channelId: "ch_12345678", updatedAt: 100 },
        "55555555-5555-5555-5555-555555555555": { workspace: "/w/repo", channelId: "ch_deleted", updatedAt: 100 },
      },
    };
    const sMoved = mkSession({ name: "s-moved", created: 30, updatedAt: 40_000, channelId: "general" });
    const sOlder = mkSession({ name: "s-older", created: 10, updatedAt: 90_000, channelId: "ch_12345678" });
    const sDeletedCh = mkSession({
      name: "s-del",
      sessionId: "55555555-5555-5555-5555-555555555555",
      created: 5,
      updatedAt: 5_000,
    });
    const cSameCreatedEarly = mkConv({
      sessionId: "44444444-4444-4444-4444-444444444444",
      createdAt: 30_000,
      updatedAt: 35_000,
      channelId: "general",
    });

    expect(sessionChannelId(sMoved, state, "/w/repo")).toBe("ch_12345678");
    expect(sessionPinned(sMoved, state, "/w/repo")).toBe(true);
    expect(convChannelId(cSameCreatedEarly, state, "/w/repo")).toBe("ch_12345678");
    expect(convPinned(cSameCreatedEarly, state, "/w/repo")).toBe(false);
    expect(sessionChannelId(sDeletedCh, state, "/w/repo")).toBe(GENERAL_CHANNEL_ID);

    const bugsItems = buildChannelThreads(
      "ch_12345678",
      [sMoved, sOlder, sDeletedCh],
      [cSameCreatedEarly],
      state,
      "/w/repo",
    );
    expect(bugsItems.map((x) => x.key)).toEqual([
      "live:s-older",
      "archived:44444444-4444-4444-4444-444444444444",
      "live:s-moved",
    ]);
    expect(bugsItems[2].pinned).toBe(true);

    const generalItems = buildChannelThreads(
      GENERAL_CHANNEL_ID,
      [sMoved, sOlder, sDeletedCh],
      [cSameCreatedEarly],
      state,
      "/w/repo",
    );
    expect(generalItems.map((x) => x.key)).toEqual(["live:s-del"]);
  });
});

describe("channelBadges", () => {
  test("computes waiting, unread, activeCount, pinnedCount across live and archived items", () => {
    const state: ChannelsState = {
      workspaces: { "/w/repo": { channels: [{ id: "ch_12345678", name: "bugs", createdAt: 1 }] } },
      bindings: {
        "33333333-3333-3333-3333-333333333333": {
          workspace: "/w/repo",
          channelId: "ch_12345678",
          pinned: true,
          updatedAt: 10,
        },
      },
    };
    const waiting = mkSession({ name: "s1", channelId: "ch_12345678", state: "waiting", pinned: true });
    const working = mkSession({ name: "s2", channelId: "ch_12345678", state: "working", unread: true });
    const otherChannel = mkSession({ name: "s3", channelId: "general", state: "waiting", pinned: true });
    const archived = mkConv({
      sessionId: "33333333-3333-3333-3333-333333333333",
      channelId: "ch_12345678",
      unread: true,
      pinned: true,
    });

    expect(channelBadges("ch_12345678", [waiting, working, otherChannel], [archived], state, "/w/repo")).toEqual({
      waiting: true,
      unread: true,
      channelWaiting: false,
      channelUnread: true,
      activeCount: 2,
      pinnedCount: 2,
    });

    expect(channelBadges("general", [waiting, working, otherChannel], [archived], state, "/w/repo")).toEqual({
      waiting: true,
      unread: false,
      channelWaiting: false,
      channelUnread: false,
      activeCount: 1,
      pinnedCount: 1,
    });
  });

  test("rolls waiting and unread from the channel coordinator without incrementing activeCount or pinnedCount", () => {
    const state: ChannelsState = {
      workspaces: { "/w/repo": { channels: [{ id: "ch_12345678", name: "bugs", createdAt: 1 }] } },
      bindings: {},
    };
    const coordBugs = mkSession({
      name: "coord-111111111111-ch_12345678",
      dir: "/home/max/.blimp/coordinators/111111111111/ch_12345678",
      coordinator: { workspace: "/w/repo", channelId: "ch_12345678" },
      state: "waiting",
      unread: true,
      pinned: true,
    });
    const coordGeneral = mkSession({
      name: "coord-111111111111-general",
      dir: "/home/max/.blimp/coordinators/111111111111/general",
      coordinator: { workspace: "/w/repo", channelId: "general" },
      state: "working",
      unread: false,
    });
    const coordOtherWs = mkSession({
      name: "coord-222222222222-general",
      dir: "/home/max/.blimp/coordinators/222222222222/general",
      coordinator: { workspace: "/w/other", channelId: "general" },
      state: "waiting",
      unread: true,
    });

    expect(channelBadges("ch_12345678", [coordBugs, coordGeneral, coordOtherWs], [], state, "/w/repo")).toEqual({
      waiting: true,
      unread: true,
      channelWaiting: true,
      channelUnread: true,
      activeCount: 0,
      pinnedCount: 0,
    });
    expect(channelBadges("general", [coordBugs, coordGeneral, coordOtherWs], [], state, "/w/repo")).toEqual({
      waiting: false,
      unread: false,
      channelWaiting: false,
      channelUnread: false,
      activeCount: 0,
      pinnedCount: 0,
    });
  });

  test("keeps channelWaiting and channelUnread scoped to channel-level sources, never live child sessions", () => {
    const state: ChannelsState = {
      workspaces: { "/w/repo": { channels: [{ id: "ch_12345678", name: "bugs", createdAt: 1 }] } },
      bindings: {},
    };

    // Only live child sessions waiting/unread -> rolled-up waiting/unread true, channelWaiting/channelUnread false
    const liveWaiting = mkSession({ name: "s-wait", channelId: "ch_12345678", state: "waiting" });
    const liveUnread = mkSession({ name: "s-unread", channelId: "ch_12345678", state: "done", unread: true });
    expect(channelBadges("ch_12345678", [liveWaiting, liveUnread], [], state, "/w/repo")).toEqual({
      waiting: true,
      unread: true,
      channelWaiting: false,
      channelUnread: false,
      activeCount: 2,
      pinnedCount: 0,
    });

    // Coordinator waiting only -> channelWaiting true, channelUnread false
    const coordWaiting = mkSession({
      name: "coord-111111111111-ch_12345678",
      dir: "/home/max/.blimp/coordinators/111111111111/ch_12345678",
      coordinator: { workspace: "/w/repo", channelId: "ch_12345678" },
      state: "waiting",
      unread: false,
    });
    expect(channelBadges("ch_12345678", [coordWaiting], [], state, "/w/repo")).toEqual({
      waiting: true,
      unread: false,
      channelWaiting: true,
      channelUnread: false,
      activeCount: 0,
      pinnedCount: 0,
    });

    // Coordinator unread only -> channelUnread true, channelWaiting false
    const coordUnread = mkSession({
      name: "coord-111111111111-ch_12345678",
      dir: "/home/max/.blimp/coordinators/111111111111/ch_12345678",
      coordinator: { workspace: "/w/repo", channelId: "ch_12345678" },
      state: "done",
      unread: true,
    });
    expect(channelBadges("ch_12345678", [coordUnread], [], state, "/w/repo")).toEqual({
      waiting: false,
      unread: true,
      channelWaiting: false,
      channelUnread: true,
      activeCount: 0,
      pinnedCount: 0,
    });

    // Unread attention/error bot post -> channelUnread true + botAlert
    const attnPost = mkBotPost({ id: "post_attn_ch", channelId: "ch_12345678", status: "attention", unread: true });
    expect(channelBadges("ch_12345678", [], [], state, "/w/repo", [attnPost])).toEqual({
      waiting: false,
      unread: true,
      channelWaiting: false,
      channelUnread: true,
      activeCount: 0,
      pinnedCount: 0,
      botAlert: true,
    });

    // Unread non-bot-owned archived thread -> channelUnread true
    const regularArchived = mkConv({
      sessionId: "66666666-6666-6666-6666-666666666666",
      channelId: "ch_12345678",
      unread: true,
    });
    expect(channelBadges("ch_12345678", [], [regularArchived], state, "/w/repo")).toEqual({
      waiting: false,
      unread: true,
      channelWaiting: false,
      channelUnread: true,
      activeCount: 0,
      pinnedCount: 0,
    });

    // Unread unpinned bot-owned archived thread -> channelUnread false
    const botOwnedId = "77777777-7777-7777-7777-777777777777";
    const okBotPost = mkBotPost({
      id: "post_ok_ch",
      channelId: "ch_12345678",
      actionKind: "prompt",
      status: "ok",
      threadSessionId: botOwnedId,
    });
    const botArchived = mkConv({ sessionId: botOwnedId, channelId: "ch_12345678", unread: true });
    expect(channelBadges("ch_12345678", [], [botArchived], state, "/w/repo", [okBotPost])).toEqual({
      waiting: false,
      unread: false,
      channelWaiting: false,
      channelUnread: false,
      activeCount: 0,
      pinnedCount: 0,
    });
  });
});

describe("liveSessionsByChannel", () => {
  test("excludes coordinators, Assistant, and other workspaces, resolves deleted/unknown bindings to general, and preserves metadata", () => {
    const state: ChannelsState = {
      workspaces: {
        "/w/repo": { channels: [{ id: "ch_bugs", name: "bugs", createdAt: 1 }] },
      },
      bindings: {
        "name:s-moved": { workspace: "/w/repo", channelId: "ch_bugs", pinned: true, updatedAt: 10 },
        "name:s-deleted": { workspace: "/w/repo", channelId: "ch_gone", updatedAt: 10 },
      },
    };

    const moved = mkSession({
      name: "s-moved",
      title: "Fix login",
      created: 50,
      updatedAt: 90_000,
      channelId: "general",
      state: "working",
    });
    const deletedBinding = mkSession({
      name: "s-deleted",
      title: "Orphaned channel",
      created: 40,
      stateSince: 45_000,
      state: "done",
    });
    const unknownRawChannel = mkSession({
      name: "s-unknown-ch",
      kind: "shell",
      harness: "shell",
      title: "ignored shell title",
      created: 60,
      channelId: "ch_missing",
      state: "unknown",
    });
    const worktree = mkSession({
      name: "s-wt",
      dir: "/w/repo/.claude/worktrees/wt1",
      workspaceDir: "/w/repo",
      channelId: "ch_bugs",
      title: "Worktree fix",
      created: 20,
      updatedAt: 25_000,
      state: "done",
    });
    const assistant = mkSession({ name: "assistant", dir: "/w/repo", assistant: true });
    const coord = mkSession({
      name: "coord-111111111111-general",
      dir: "/home/max/.blimp/coordinators/111111111111/general",
      coordinator: { workspace: "/w/repo", channelId: "general" },
    });
    const otherWs = mkSession({ name: "other-repo", dir: "/w/other", channelId: "general" });

    const grouped = liveSessionsByChannel(
      [moved, deletedBinding, unknownRawChannel, worktree, assistant, coord, otherWs],
      state,
      "/w/repo",
    );

    expect([...grouped.keys()].sort()).toEqual(["ch_bugs", "general"]);

    const bugs = grouped.get("ch_bugs")!;
    expect(bugs.map((x) => x.session.name)).toEqual(["s-moved", "s-wt"]);
    expect(bugs[0]).toEqual<ChannelLiveSession>({
      session: moved,
      channelId: "ch_bugs",
      pinned: true,
      title: "Fix login",
      createdAt: 50_000,
      updatedAt: 90_000,
    });
    expect(bugs[1]).toEqual<ChannelLiveSession>({
      session: worktree,
      channelId: "ch_bugs",
      pinned: false,
      title: "Worktree fix",
      createdAt: 20_000,
      updatedAt: 25_000,
    });

    const general = grouped.get("general")!;
    expect(general.map((x) => x.session.name)).toEqual(["s-unknown-ch", "s-deleted"]);
    expect(general[0]).toEqual<ChannelLiveSession>({
      session: unknownRawChannel,
      channelId: "general",
      pinned: false,
      title: "s-unknown-ch",
      createdAt: 60_000,
      updatedAt: 60_000,
    });
    expect(general[1]).toEqual<ChannelLiveSession>({
      session: deletedBinding,
      channelId: "general",
      pinned: false,
      title: "Orphaned channel",
      createdAt: 40_000,
      updatedAt: 45_000,
    });
  });

  test("pins waiting sessions ascending by updatedAt (tie-break name) and sorts non-waiting descending by created (tie-break name)", () => {
    const wOldest = mkSession({ name: "w-old", state: "waiting", created: 500, updatedAt: 10_000 });
    const wTieB = mkSession({ name: "w-b", state: "waiting", created: 100, updatedAt: 20_000 });
    const wTieA = mkSession({ name: "w-a", state: "waiting", created: 900, updatedAt: 20_000 });
    const doneNewest = mkSession({ name: "d-new", state: "done", created: 400, updatedAt: 400_000 });
    const workingMid = mkSession({ name: "r-mid", state: "working", created: 300, updatedAt: 999_000 });
    const unreadTieB = mkSession({ name: "u-b", state: "done", unread: true, created: 200, updatedAt: 999_999 });
    const unreadTieA = mkSession({ name: "u-a", state: "working", unread: true, created: 200, updatedAt: 1_000 });
    const doneOldest = mkSession({ name: "d-old", state: "unknown", created: 100, updatedAt: 900_000 });

    const grouped = liveSessionsByChannel(
      [doneOldest, unreadTieB, wTieB, workingMid, wOldest, doneNewest, unreadTieA, wTieA],
      null,
      "/w/repo",
    );

    expect(grouped.get("general")?.map((x) => x.session.name)).toEqual([
      "w-old",
      "w-a",
      "w-b",
      "d-new",
      "r-mid",
      "u-a",
      "u-b",
      "d-old",
    ]);
  });
});

describe("waitingSummary", () => {
  test("prefers waitingFor, then prompt summary/question/trust, then note.text, then Waiting for answer", () => {
    expect(
      waitingSummary({
        waitingFor: "  Approve running git push  ",
        prompt: { kind: "permission", summary: "Run command" },
        note: { status: "question", text: "Old note", at: 1 },
      }),
    ).toBe("Approve running git push");

    expect(
      waitingSummary({
        waitingFor: "   ",
        prompt: { kind: "permission", summary: "  Edit package.json  " },
        note: { status: "question", text: "Old note", at: 1 },
      }),
    ).toBe("Edit package.json");

    expect(
      waitingSummary({
        waitingFor: "",
        prompt: {
          kind: "question",
          summary: "   ",
          questions: [{ question: "  Which branch?  " }],
        },
        note: { status: "question", text: "Old note", at: 1 },
      }),
    ).toBe("Which branch?");

    expect(
      waitingSummary({
        prompt: { kind: "trust", folder: " /Users/max/blimp/ " },
        note: { status: "question", text: "Old note", at: 1 },
      }),
    ).toBe("Trust blimp?");

    expect(
      waitingSummary({
        prompt: { kind: "trust", folder: "/" },
      }),
    ).toBe("Trust /?");

    expect(
      waitingSummary({
        prompt: { kind: "trust", folder: "   " },
        note: { status: "question", text: "Old note", at: 1 },
      }),
    ).toBe("Trust folder?");

    expect(
      waitingSummary({
        prompt: { kind: "trust" },
      }),
    ).toBe("Trust folder?");

    expect(
      waitingSummary({
        waitingFor: "",
        prompt: { kind: "question", summary: "   ", questions: [{ question: "   " }] },
        note: { status: "question", text: "  Ship release?  ", at: 1 },
      }),
    ).toBe("Ship release?");

    expect(
      waitingSummary({
        waitingFor: "",
        prompt: { kind: "question", summary: "   " },
        note: { status: "question", text: "   ", at: 1 },
      }),
    ).toBe("Waiting for answer");

    expect(waitingSummary({})).toBe("Waiting for answer");
  });
});

describe("buildChannelTimeline", () => {
  test("merges coordinator rows and channel threads chronologically while preserving relative order on ties", () => {
    const r1: Row = { kind: "message", m: { id: "u1", at: 100, role: "user", text: "status?" } };
    const r2: Row = {
      kind: "steps",
      id: "t1",
      tools: [
        { id: "t1", at: 200, role: "tool", name: "Read", summary: "Read a.ts", input: "a.ts", output: "ok" },
        { id: "t2", at: 220, role: "tool", name: "Bash", summary: "Ran ls", input: "ls", output: "ok" },
      ],
    };
    const r3: Row = { kind: "message", m: { id: "a1", at: 300, role: "assistant", text: "All good." } };
    const r4: Row = {
      kind: "agent",
      m: { id: "ag1", at: 300, role: "tool", name: "Agent", summary: "Subagent", input: "x", output: "y" },
    };

    const tEarly: ChannelThreadItem = {
      kind: "archived",
      key: "archived:c1",
      channelId: "general",
      pinned: false,
      createdAt: 150,
      updatedAt: 500,
      title: "Earlier thread",
      conversation: mkConv({ sessionId: "c1", createdAt: 150, updatedAt: 500 }),
    };
    const tTie1: ChannelThreadItem = {
      kind: "live",
      key: "live:s1",
      channelId: "general",
      pinned: false,
      createdAt: 300,
      updatedAt: 350,
      title: "Tie thread 1",
      session: mkSession({ name: "s1", created: 0.3, updatedAt: 350 }),
    };
    const tTie2: ChannelThreadItem = {
      kind: "live",
      key: "live:s2",
      channelId: "general",
      pinned: false,
      createdAt: 300,
      updatedAt: 320,
      title: "Tie thread 2",
      session: mkSession({ name: "s2", created: 0.3, updatedAt: 320 }),
    };

    const timeline = buildChannelTimeline([r1, r2, r3, r4], [tEarly, tTie1, tTie2]);
    expect(timeline.map((e) => [e.kind, e.at, e.key])).toEqual([
      ["row", 100, "row:u1"],
      ["thread", 150, "archived:c1"],
      ["row", 200, "row:t1"],
      ["row", 300, "row:a1"],
      ["row", 300, "row:ag1"],
      ["thread", 300, "live:s1"],
      ["thread", 300, "live:s2"],
    ]);
  });

  test("carries running lastRowAt across coordRows with at === 0 instead of sorting to epoch 0", () => {
    const r0: Row = { kind: "message", m: { id: "c0", at: 0, role: "compacted" } };
    const r1: Row = { kind: "message", m: { id: "u1", at: 200, role: "user", text: "status?" } };
    const rZero: Row = { kind: "message", m: { id: "c1", at: 0, role: "compacted" } };
    const rStepsZero: Row = {
      kind: "steps",
      id: "s0",
      tools: [{ id: "s0", at: 0, role: "tool", name: "Read", summary: "Read a.ts", input: "a.ts", output: "ok" }],
    };
    const r2: Row = { kind: "message", m: { id: "a1", at: 300, role: "assistant", text: "Done." } };

    const tEarly: ChannelThreadItem = {
      kind: "archived",
      key: "archived:c-early",
      channelId: "general",
      pinned: false,
      createdAt: 150,
      updatedAt: 160,
      title: "Earlier thread",
      conversation: mkConv({ sessionId: "c-early", createdAt: 150, updatedAt: 160 }),
    };
    const tAfter: ChannelThreadItem = {
      kind: "archived",
      key: "archived:c-after",
      channelId: "general",
      pinned: false,
      createdAt: 250,
      updatedAt: 260,
      title: "Middle thread",
      conversation: mkConv({ sessionId: "c-after", createdAt: 250, updatedAt: 260 }),
    };

    const timeline = buildChannelTimeline([r0, r1, rZero, rStepsZero, r2], [tEarly, tAfter]);
    expect(timeline.map((e) => [e.kind, e.at, e.key])).toEqual([
      ["row", 0, "row:c0"],
      ["thread", 150, "archived:c-early"],
      ["row", 200, "row:u1"],
      ["row", 200, "row:c1"],
      ["row", 200, "row:s0"],
      ["thread", 250, "archived:c-after"],
      ["row", 300, "row:a1"],
    ]);
  });
});

describe("buildModelMentions and parseChannelMention", () => {
  const groups: SwitchModelGroup[] = [
    {
      harness: "claude",
      label: "Claude",
      options: [{ kind: "claude", model: "opus", label: "Opus", pill: "Opus" }],
    },
    {
      harness: "antigravity",
      label: "Antigravity",
      options: [{ kind: "antigravity", model: "gemini-4-neon", label: "Neon", pill: "Neon" }],
    },
    {
      harness: "glm",
      label: "GLM",
      options: [{ kind: "claude-glm", model: "GLM-5.3", label: "GLM 5.3", pill: "GLM 5.3" }],
    },
  ];
  const kinds: Kind[] = [
    { id: "claude", label: "Claude Code", available: true },
    { id: "antigravity", label: "Antigravity", available: true },
    { id: "claude-glm", label: "Claude Code on GLM", available: true },
    { id: "codex", label: "Codex", available: false, note: "not signed in" },
    { id: "shell", label: "Shell", available: true },
    { id: "aider-fast", label: "Aider Fast", available: true },
  ];
  const mentions = buildModelMentions(groups, kinds);

  test("parses leading @neon, @opus, case-insensitive @NEON, @shell with empty prompt, and custom kind alias", () => {
    expect(parseChannelMention("@neon fix timeout", mentions)).toEqual({
      matched: true,
      available: true,
      alias: "neon",
      kind: "antigravity",
      model: "gemini-4-neon",
      harness: "antigravity",
      prompt: "fix timeout",
    });

    expect(parseChannelMention("@NEON fix timeout", mentions)).toEqual({
      matched: true,
      available: true,
      alias: "neon",
      kind: "antigravity",
      model: "gemini-4-neon",
      harness: "antigravity",
      prompt: "fix timeout",
    });

    expect(parseChannelMention("@opus check auth", mentions)).toEqual({
      matched: true,
      available: true,
      alias: "opus",
      kind: "claude",
      model: "opus",
      harness: "claude",
      prompt: "check auth",
    });

    expect(parseChannelMention("@shell", mentions)).toEqual({
      matched: true,
      available: true,
      alias: "shell",
      kind: "shell",
      model: undefined,
      harness: "shell",
      prompt: "",
    });

    expect(parseChannelMention("@aider-fast lint repo", mentions)).toEqual({
      matched: true,
      available: true,
      alias: "aider-fast",
      kind: "aider-fast",
      model: undefined,
      harness: "custom",
      prompt: "lint repo",
    });
  });

  test("flags unavailable @codex with unavailableNote instead of falling back (including installed but unsigned-in Codex)", () => {
    expect(parseChannelMention("@codex review PR", mentions)).toEqual({
      matched: true,
      available: false,
      alias: "codex",
      kind: "codex",
      model: undefined,
      harness: "codex",
      unavailableNote: "not signed in",
      prompt: "review PR",
    });

    // Live blimpd returns available: true with note: "not signed in" when codex is installed without auth.json.
    const unsignedMentions = buildModelMentions(
      [
        {
          harness: "codex",
          label: "OpenAI",
          options: [{ kind: "codex", model: "gpt-5.3-codex", label: "GPT-5.3 Codex", pill: "Codex · 5.3" }],
        },
      ],
      [{ id: "codex", label: "Codex", available: true, note: "not signed in" }],
    );
    expect(parseChannelMention("@codex review PR", unsignedMentions)).toEqual({
      matched: true,
      available: false,
      alias: "codex",
      kind: "codex",
      model: undefined,
      harness: "codex",
      unavailableNote: "not signed in",
      prompt: "review PR",
    });
    expect(parseChannelMention("@gpt-5.3-codex review PR", unsignedMentions)).toEqual({
      matched: true,
      available: false,
      alias: "gpt-5.3-codex",
      kind: "codex",
      model: "gpt-5.3-codex",
      harness: "codex",
      unavailableNote: "not signed in",
      prompt: "review PR",
    });
  });

  test("omits model for claude-glm and custom kinds while still matching @glm and @glm-5.3", () => {
    expect(parseChannelMention("@glm fix tests", mentions)).toEqual({
      matched: true,
      available: true,
      alias: "glm",
      kind: "claude-glm",
      model: undefined,
      harness: "glm",
      prompt: "fix tests",
    });
    expect(parseChannelMention("@glm-5.3 fix tests", mentions)).toEqual({
      matched: true,
      available: true,
      alias: "glm-5.3",
      kind: "claude-glm",
      model: undefined,
      harness: "glm",
      prompt: "fix tests",
    });

    const customMentions = buildModelMentions(
      [
        {
          harness: "claude",
          label: "Claude",
          options: [{ kind: "my-claude", model: "custom-sonnet", label: "My Claude", pill: "My Claude · custom-sonnet" }],
        },
      ],
      [{ id: "my-claude", label: "My Claude", available: true }],
    );
    expect(parseChannelMention("@my-claude hello", customMentions)).toEqual({
      matched: true,
      available: true,
      alias: "my-claude",
      kind: "my-claude",
      model: undefined,
      harness: "claude",
      prompt: "hello",
    });
  });

  test("lets unknown @tokens, file refs, and plain text fall through untouched", () => {
    expect(parseChannelMention("@app/src/App.tsx check imports", mentions)).toEqual({
      matched: false,
      prompt: "@app/src/App.tsx check imports",
    });
    expect(parseChannelMention("@unknown-handle hello", mentions)).toEqual({
      matched: false,
      prompt: "@unknown-handle hello",
    });
    expect(parseChannelMention("plain prompt with @opus in middle", mentions)).toEqual({
      matched: false,
      prompt: "plain prompt with @opus in middle",
    });
  });
});

const mkBotPost = (overrides: Partial<BotPost> = {}): BotPost => ({
  id: "post_11111111",
  workspace: "/w/repo",
  channelId: "general",
  jobId: "job_11111111",
  jobName: "Nightly check",
  actionKind: "shell",
  status: "ok",
  startedAt: 1_000,
  endedAt: 1_500,
  summary: "All tests passed",
  ...overrides,
});

const mkSchedule = (overrides: Partial<ScheduledJob> = {}): ScheduledJob => ({
  id: "job_11111111",
  workspace: "/w/repo",
  channelId: "general",
  name: "Nightly check",
  enabled: true,
  schedule: { kind: "every", minutes: 30 },
  action: { kind: "shell", command: "bun test" },
  createdAt: 100,
  updatedAt: 100,
  ...overrides,
});

describe("sameDir, botPostsForChannel, and schedulesForChannel", () => {
  test("sameDir normalizes trailing slashes, extra slashes, dots, and macOS /private prefixes", () => {
    expect(sameDir("/w/repo/", "/w/repo")).toBe(true);
    expect(sameDir("/w//repo/./", "/w/other/../repo")).toBe(true);
    expect(sameDir("/private/tmp/repo/", "/tmp/repo")).toBe(true);
    expect(sameDir("/private/var/folders/x", "/var/folders/x/")).toBe(true);
    expect(sameDir("/w/repo", "/w/other")).toBe(false);
    expect(sameDir("", "/w/repo")).toBe(false);
  });

  test("botPostsForChannel filters by workspace + channelId and sorts ascending by startedAt", () => {
    expect(botPostsForChannel(null, "/w/repo", "general")).toEqual([]);
    expect(botPostsForChannel(undefined, "/w/repo", "general")).toEqual([]);

    const pLate = mkBotPost({ id: "post_late", startedAt: 300, workspace: "/w/repo/", channelId: "general" });
    const pEarly = mkBotPost({ id: "post_early", startedAt: 100, workspace: "/w/repo", channelId: "general" });
    const pOtherCh = mkBotPost({ id: "post_ch", startedAt: 200, workspace: "/w/repo", channelId: "ch_bugs" });
    const pOtherWs = mkBotPost({ id: "post_ws", startedAt: 50, workspace: "/w/other", channelId: "general" });

    expect(botPostsForChannel([pLate, pOtherCh, pEarly, pOtherWs], "/w/repo", "general").map((p) => p.id)).toEqual([
      "post_early",
      "post_late",
    ]);
  });

  test("schedulesForChannel filters by normalized workspace and channelId", () => {
    expect(schedulesForChannel(null, "/w/repo", "general")).toEqual([]);
    const j1 = mkSchedule({ id: "job_1", workspace: "/w/repo/", channelId: "ch_bugs" });
    const j2 = mkSchedule({ id: "job_2", workspace: "/w/repo", channelId: "general" });
    const j3 = mkSchedule({ id: "job_3", workspace: "/w/other", channelId: "ch_bugs" });
    expect(schedulesForChannel([j1, j2, j3], "/w/repo", "ch_bugs").map((j) => j.id)).toEqual(["job_1"]);
  });
});

describe("buildChannelTimeline with bot posts", () => {
  test("interleaves bot posts chronologically and suppresses unpinned archived bot-owned threads while keeping live and pinned threads", () => {
    const r1: Row = { kind: "message", m: { id: "u1", at: 100, role: "user", text: "status?" } };
    const r2: Row = { kind: "message", m: { id: "a1", at: 400, role: "assistant", text: "checked" } };

    const botUnpinned = mkBotPost({
      id: "post_ai_1",
      actionKind: "prompt",
      status: "ok",
      startedAt: 200,
      threadSessionId: "sess-bot-unpinned",
    });
    const botPinned = mkBotPost({
      id: "post_ai_2",
      actionKind: "prompt",
      status: "attention",
      unread: true,
      startedAt: 250,
      threadSessionId: "sess-bot-pinned",
    });
    const botLive = mkBotPost({
      id: "post_ai_3",
      actionKind: "prompt",
      status: "ok",
      startedAt: 350,
      threadSessionId: "sess-bot-live",
    });

    const tSuppressed: ChannelThreadItem = {
      kind: "archived",
      key: "archived:sess-bot-unpinned",
      channelId: "general",
      pinned: false,
      createdAt: 210,
      updatedAt: 220,
      title: "Bot unpinned thread",
      conversation: mkConv({ sessionId: "sess-bot-unpinned", createdAt: 210, updatedAt: 220 }),
    };
    const tPinned: ChannelThreadItem = {
      kind: "archived",
      key: "archived:sess-bot-pinned",
      channelId: "general",
      pinned: true,
      createdAt: 260,
      updatedAt: 270,
      title: "Bot pinned thread",
      conversation: mkConv({ sessionId: "sess-bot-pinned", pinned: true, createdAt: 260, updatedAt: 270 }),
    };
    const tLive: ChannelThreadItem = {
      kind: "live",
      key: "live:bot-live",
      channelId: "general",
      pinned: false,
      createdAt: 360,
      updatedAt: 370,
      title: "Bot live thread",
      session: mkSession({ name: "bot-live", sessionId: "sess-bot-live", created: 0.36, updatedAt: 370 }),
    };
    const tRegular: ChannelThreadItem = {
      kind: "archived",
      key: "archived:sess-regular",
      channelId: "general",
      pinned: false,
      createdAt: 300,
      updatedAt: 310,
      title: "Regular thread",
      conversation: mkConv({ sessionId: "sess-regular", createdAt: 300, updatedAt: 310 }),
    };

    const timeline = buildChannelTimeline(
      [r1, r2],
      [tSuppressed, tPinned, tLive, tRegular],
      [botUnpinned, botPinned, botLive],
    );
    expect(timeline.map((e) => [e.kind, e.at, e.key])).toEqual([
      ["row", 100, "row:u1"],
      ["bot", 200, "bot:post_ai_1"],
      ["bot", 250, "bot:post_ai_2"],
      ["thread", 260, "archived:sess-bot-pinned"],
      ["thread", 300, "archived:sess-regular"],
      ["bot", 350, "bot:post_ai_3"],
      ["thread", 360, "live:bot-live"],
      ["row", 400, "row:a1"],
    ]);
  });
});

describe("channelBadges quiet-when-green bot post rollup", () => {
  test("ok, running, and seen error/attention bot posts stay quiet; unread attention/error sets unread and botAlert", () => {
    const okPost = mkBotPost({ id: "post_ok", status: "ok", unread: true as unknown as undefined });
    const runningPost = mkBotPost({ id: "post_run", status: "running", unread: true as unknown as undefined });
    const seenError = mkBotPost({ id: "post_seen", status: "error", seenAt: 500 });
    const otherChErr = mkBotPost({ id: "post_other", channelId: "ch_other", status: "error", unread: true });

    const quiet = channelBadges("general", [], [], null, "/w/repo", [okPost, runningPost, seenError, otherChErr]);
    expect(quiet.unread).toBe(false);
    expect(Boolean(quiet.botAlert)).toBe(false);

    const attnPost = mkBotPost({ id: "post_attn", status: "attention", unread: true, workspace: "/w/repo/" });
    const withAttn = channelBadges("general", [], [], null, "/w/repo", [okPost, attnPost]);
    expect(withAttn).toEqual({
      waiting: false,
      unread: true,
      channelWaiting: false,
      channelUnread: true,
      activeCount: 0,
      pinnedCount: 0,
      botAlert: true,
    });

    const errPost = mkBotPost({ id: "post_err", status: "error", unread: true });
    const withErr = channelBadges("general", [], [], null, "/w/repo", [errPost]);
    expect(withErr).toEqual({
      waiting: false,
      unread: true,
      channelWaiting: false,
      channelUnread: true,
      activeCount: 0,
      pinnedCount: 0,
      botAlert: true,
    });
  });

  test("suppresses unread flag from unpinned archived conversations owned by green ok bot posts, while keeping pinned or attention/error unread", () => {
    const ownedSessionId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    const pinnedSessionId = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
    const okOwnedPost = mkBotPost({
      id: "post_ok_owned",
      actionKind: "prompt",
      status: "ok",
      threadSessionId: ownedSessionId,
    });
    const archivedUnreadOwned = mkConv({
      sessionId: ownedSessionId,
      unread: true,
    });

    // Unpinned archived conversation owned by a green ok bot post -> channel stays quiet
    expect(
      channelBadges("general", [], [archivedUnreadOwned], null, "/w/repo", [okOwnedPost]),
    ).toEqual({
      waiting: false,
      unread: false,
      channelWaiting: false,
      channelUnread: false,
      activeCount: 0,
      pinnedCount: 0,
    });

    // Same archived conversation when pinned -> shows unread badge
    const statePinned: ChannelsState = {
      workspaces: {},
      bindings: {
        [ownedSessionId]: { workspace: "/w/repo", channelId: "general", pinned: true, updatedAt: 100 },
      },
    };
    expect(
      channelBadges("general", [], [archivedUnreadOwned], statePinned, "/w/repo", [okOwnedPost]),
    ).toEqual({
      waiting: false,
      unread: true,
      channelWaiting: false,
      channelUnread: true,
      activeCount: 0,
      pinnedCount: 1,
    });

    // Unpinned archived conversation owned by an unread attention/error bot post -> shows unread + botAlert
    const attnOwnedPost = mkBotPost({
      id: "post_attn_owned",
      actionKind: "prompt",
      status: "attention",
      unread: true,
      threadSessionId: pinnedSessionId,
    });
    const archivedAttentionOwned = mkConv({
      sessionId: pinnedSessionId,
      unread: true,
    });
    expect(
      channelBadges("general", [], [archivedAttentionOwned], null, "/w/repo", [attnOwnedPost]),
    ).toEqual({
      waiting: false,
      unread: true,
      channelWaiting: false,
      channelUnread: true,
      activeCount: 0,
      pinnedCount: 0,
      botAlert: true,
    });
  });
});

describe("formatScheduleSummary", () => {
  const now = new Date(2026, 11, 13, 10, 0).getTime();

  test("formats every, cron, and at schedules cleanly", () => {
    expect(formatScheduleSummary({ kind: "every", minutes: 30 }, now)).toBe("Every 30m");
    expect(formatScheduleSummary({ kind: "every", minutes: 90 }, now)).toBe("Every 90m");
    expect(formatScheduleSummary({ kind: "every", minutes: 120 }, now)).toBe("Every 2h");
    expect(formatScheduleSummary({ kind: "every", minutes: 1440 }, now)).toBe("Every 1d");

    expect(formatScheduleSummary({ kind: "cron", expr: "0 9 * * *" }, now)).toBe("Daily 09:00");
    expect(formatScheduleSummary({ kind: "cron", expr: "30 9 * * 1-5" }, now)).toBe("Weekdays 09:30");
    expect(formatScheduleSummary({ kind: "cron", expr: "15 * * * *" }, now)).toBe("Hourly :15");
    expect(formatScheduleSummary({ kind: "cron", expr: "0  */2  *  *  1" }, now)).toBe("Cron: 0 */2 * * 1");

    const sameDay = new Date(2026, 11, 13, 17, 5).getTime();
    const otherDay = new Date(2026, 11, 15, 9, 0).getTime();
    expect(formatScheduleSummary({ kind: "at", at: sameDay }, now)).toBe("Once 17:05");
    expect(formatScheduleSummary({ kind: "at", at: otherDay }, now)).toBe("Once Dec 15 09:00");
  });
});
