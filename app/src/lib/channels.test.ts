import { describe, expect, test } from "bun:test";
import type { ChannelsState, Conversation, Kind, Session, SwitchModelGroup } from "./api";
import {
  GENERAL_CHANNEL,
  GENERAL_CHANNEL_ID,
  buildChannelThreads,
  buildModelMentions,
  channelBadges,
  channelsForWorkspace,
  convChannelId,
  convPinned,
  parseChannelMention,
  sessionChannelId,
  sessionPinned,
  workspaceSessions,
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
  test("groups worktree sessions by workspaceDir, ignores assistant, excludes unrelated folders", () => {
    const main = mkSession({ name: "main", dir: "/w/repo" });
    const wt = mkSession({ name: "wt1", dir: "/w/repo/.claude/worktrees/wt1", workspaceDir: "/w/repo" });
    const assistant = mkSession({ name: "assistant", dir: "/w/repo", assistant: true });
    const other = mkSession({ name: "other", dir: "/w/other" });

    expect(workspaceSessions([main, wt, assistant, other], "/w/repo")).toEqual([main, wt]);
    expect(workspaceSessions([wt], "/w/repo/.claude/worktrees/wt1")).toEqual([]);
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
      activeCount: 2,
      pinnedCount: 2,
    });

    expect(channelBadges("general", [waiting, working, otherChannel], [archived], state, "/w/repo")).toEqual({
      waiting: true,
      unread: false,
      activeCount: 1,
      pinnedCount: 1,
    });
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
