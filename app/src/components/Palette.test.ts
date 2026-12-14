import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ChannelsState, Conversation, Session } from "../lib/api";
import type { ServerLink } from "../lib/connection";
import { rank } from "../lib/fuzzy";
import { homeTab, type Tab } from "../lib/tabs";
import { buildPaletteItems, Palette, scorePaletteItem } from "./Palette";

const mkSession = (overrides: Partial<Session> = {}): Session => ({
  name: "cq-1",
  kind: "claude",
  harness: "claude",
  pid: 1,
  clients: 0,
  created: 100,
  dir: "/home/max/characterquilt",
  cmd: "claude",
  title: "Fix login timeout",
  status: "idle",
  state: "done",
  ...overrides,
});

const mkConv = (overrides: Partial<Conversation> = {}): Conversation => ({
  sessionId: "11111111-1111-1111-1111-111111111111",
  title: "Old auth cleanup",
  updatedAt: 50_000,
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
    channels: null,
    conn: null,
    api: null,
    ...overrides,
  }) as unknown as ServerLink;

describe("Palette indexing and fuzzy ranking", () => {
  const channels: ChannelsState = {
    workspaces: {
      "/home/max/characterquilt": {
        channels: [{ id: "ch_bugs", name: "bugs", createdAt: 1 }],
        order: ["ch_bugs"],
      },
      "/home/max/blimp": {
        channels: [{ id: "ch_ops", name: "ops", createdAt: 2 }],
        order: ["ch_ops"],
      },
    },
    bindings: {
      "live-uuid": { workspace: "/home/max/characterquilt", channelId: "ch_bugs", updatedAt: 200 },
    },
  };

  const live = mkSession({
    name: "cq-1",
    sessionId: "live-uuid",
    segmentIds: ["prev-segment-uuid"],
    dir: "/home/max/characterquilt/.worktrees/wt-1",
    workspaceDir: "/home/max/characterquilt",
    title: "Fix login timeout",
    state: "waiting",
    prompt: { kind: "permission" },
  });

  const assistant = mkSession({
    name: "assistant",
    assistant: true,
    dir: "/home/max/.blimp/assistant",
    title: "Chief of Staff",
    state: "done",
  });

  const link = mkLink({
    sessions: [live, assistant],
    channels,
  });

  const tabs: Tab[] = [
    homeTab("lab"),
    { server: "lab", dir: "/home/max/characterquilt", panes: ["cq-1"], focus: 0, groups: [], channelId: "ch_bugs" },
  ];

  const archivedByWs = new Map<string, Conversation[]>([
    [
      "lab\n/home/max/characterquilt",
      [
        mkConv({ sessionId: "live-uuid", title: "Should dedupe live sessionId", updatedAt: 90_000 }),
        mkConv({ sessionId: "prev-segment-uuid", title: "Should dedupe switched segmentId", updatedAt: 85_000 }),
        mkConv({ sessionId: "arch-uuid-1", title: "Old auth cleanup", updatedAt: 40_000 }),
      ],
    ],
  ]);

  test("indexes workspaces, channels, live threads (including worktrees & assistant), and deduplicated archived threads", () => {
    const items = buildPaletteItems({ tabs, links: [link], archivedByWs });

    // Live threads
    const liveThread = items.find((i) => i.kind === "live" && i.session.name === "cq-1");
    expect(liveThread).toBeDefined();
    expect(liveThread?.side).toBe("#bugs · characterquilt");

    const assistantThread = items.find((i) => i.kind === "live" && i.session.name === "assistant");
    expect(assistantThread).toBeDefined();
    expect(assistantThread?.side).toBe("Home");

    // Workspace
    const ws = items.find((i) => i.kind === "workspace");
    expect(ws).toMatchObject({ title: "characterquilt", tabIndex: 1, badge: "Workspace" });

    // Channels (open workspace #general + #bugs, plus connected unopened workspace #ops)
    const chItems = items.filter((i) => i.kind === "channel");
    expect(chItems.map((c) => `${c.title} (${c.side})`)).toEqual([
      "#general (characterquilt)",
      "#bugs (characterquilt)",
      "#general (blimp)",
      "#ops (blimp)",
    ]);

    // Archived threads deduplicate live sessionId and segmentIds
    const archItems = items.filter((i) => i.kind === "archived");
    expect(archItems).toHaveLength(1);
    expect(archItems[0]).toMatchObject({
      title: "Old auth cleanup",
      side: "#general · characterquilt",
      badge: "Archived",
      channelId: "general",
    });
  });

  test("fuzzy ranks across all 4 entity kinds", () => {
    const items = buildPaletteItems({ tabs, links: [link], archivedByWs });

    expect(rank(items, (i) => scorePaletteItem("bugs", i))[0]).toMatchObject({ kind: "channel", title: "#bugs" });
    expect(rank(items, (i) => scorePaletteItem("characterquilt", i))[0]).toMatchObject({
      kind: "workspace",
      title: "characterquilt",
    });
    expect(rank(items, (i) => scorePaletteItem("login timeout", i))[0]).toMatchObject({
      kind: "live",
      title: "Fix login timeout",
    });
    expect(rank(items, (i) => scorePaletteItem("old auth", i))[0]).toMatchObject({
      kind: "archived",
      title: "Old auth cleanup",
    });
    expect(rank(items, (i) => scorePaletteItem("zzzzzz", i))).toEqual([]);
  });

  test("renders Palette SSR markup with category badges and empty state", () => {
    const html = renderToStaticMarkup(
      createElement(Palette, {
        tabs,
        links: [link],
        onPickSession: () => {},
        onPickWorkspace: () => {},
        onPickChannel: () => {},
        onPickArchived: () => {},
        onClose: () => {},
      }),
    );

    expect(html).toContain("Jump to workspace, channel, or thread…");
    expect(html).toContain("Fix login timeout");
    expect(html).toContain("#bugs");
    expect(html).toContain("characterquilt");
    expect(html).toContain(">Workspace<");
    expect(html).toContain(">Channel<");
    expect(html).toContain(">Active<");

    const emptyHtml = renderToStaticMarkup(
      createElement(Palette, {
        tabs: [homeTab("lab")],
        links: [mkLink()],
        onPickSession: () => {},
        onPickWorkspace: () => {},
        onPickChannel: () => {},
        onPickArchived: () => {},
        onClose: () => {},
      }),
    );
    expect(emptyHtml).toContain("No workspaces, channels, or threads.");
  });

  test("excludes coordinator sessions from Palette live thread rows while keeping channels", () => {
    const coord = mkSession({
      name: "coord-1234567890ab-ch_bugs",
      dir: "/home/max/.blimp/coordinators/1234567890ab/ch_bugs",
      title: "Bugs Coordinator",
      state: "waiting",
      coordinator: { workspace: "/home/max/characterquilt", channelId: "ch_bugs" },
    });
    const withCoord = mkLink({ sessions: [live, coord, assistant], channels });
    const items = buildPaletteItems({ tabs, links: [withCoord], archivedByWs });

    expect(items.some((i) => i.kind === "live" && i.session.name === coord.name)).toBe(false);
    expect(items.some((i) => i.kind === "channel" && i.channelId === "ch_bugs")).toBe(true);
  });

  test("indexes channels in the server home folder (~) as a normal workspace", () => {
    const homeCh: ChannelsState = {
      workspaces: {
        "/home/max": {
          channels: [{ id: "ch_home", name: "notes", createdAt: 1 }],
          order: ["ch_home"],
        },
      },
      bindings: {},
    };
    const link = mkLink({ sessions: [], channels: homeCh });
    const items = buildPaletteItems({ tabs: [homeTab("lab")], links: [link], archivedByWs: new Map() });
    expect(items.some((i) => i.kind === "channel" && i.dir === "/home/max" && i.channelId === "ch_home")).toBe(true);
  });
});
