import { describe, expect, test } from "bun:test";
import {
  addOwned,
  backToChannel,
  closeTab,
  decodeLayout,
  encodeLayout,
  keepServers,
  moveTab,
  newLayout,
  openTab,
  openThread,
  reconcileDeletedChannels,
  releaseSession,
  removeOwned,
  selectChannel,
  selectWorkspaceAt,
  setBrowserMode,
  setOwned,
  setPageOrder,
  stepTab,
  type Layout,
} from "./tabs";

const two = (): Layout => openTab(newLayout("s1"), "s1", "/h/a");

describe("openTab", () => {
  test("a new folder gets a tab at the end, in front", () => {
    const l = openTab(two(), "s1", "/h/b");
    expect(l.tabs.map((t) => t.dir)).toEqual([null, "/h/a", "/h/b"]);
    expect(l.active).toBe(2);
  });
  test("an open folder's tab comes to the front instead of a second tab", () => {
    const l = openTab(openTab(two(), "s1", "/h/b"), "s1", "/h/a");
    expect(l.tabs).toHaveLength(3);
    expect(l.active).toBe(1);
  });
  test("the same folder on another server is another tab", () => {
    expect(openTab(two(), "s2", "/h/a").tabs).toHaveLength(3);
  });
  test("Home is always the first tab; opening another server's Home switches it", () => {
    const l = openTab(two(), "s2", null);
    expect(l.tabs[0]).toEqual({ server: "s2", dir: null, panes: [], focus: 0, groups: [] });
    expect(l.tabs).toHaveLength(2);
    expect(l.active).toBe(0);
  });
  test("with a session, shows it in that tab's terminal", () => {
    const l = openTab(two(), "s1", "/h/a", "x");
    expect(l.tabs[1].panes).toEqual(["x"]);
  });
});

describe("closeTab", () => {
  test("Home can't be closed", () => {
    const l = two();
    expect(closeTab(l, 0)).toBe(l);
  });
  test("closing the front tab brings the one to its right forward, or the last one", () => {
    const l = openTab(openTab(two(), "s1", "/h/b"), "s1", "/h/a"); // active 1 of [home, a, b]
    expect(closeTab(l, 1)).toMatchObject({ active: 1 });
    expect(closeTab(closeTab(l, 1), 1)).toMatchObject({ active: 0 });
  });
  test("closing a tab left of the front one keeps the same tab in front", () => {
    const l = openTab(two(), "s1", "/h/b"); // active 2
    const c = closeTab(l, 1);
    expect(c.tabs[c.active].dir).toBe("/h/b");
  });
});

describe("encode and decode", () => {
  test("round trip", () => {
    const l = { ...openTab(two(), "s1", "/h/b", "x"), show: { files: false, editor: false, term: true, sessions: false } };
    expect(decodeLayout(encodeLayout(l))).toEqual(l);
  });
  test("legacy show.desk and show.browsers are ignored and newLayout omits desk", () => {
    const legacy = JSON.stringify({
      tabs: [{ server: "s1", dir: null, panes: [], focus: 0 }],
      active: 0,
      show: { files: true, editor: true, term: true, sessions: true, desk: false, browsers: false },
    });
    const decoded = decodeLayout(legacy);
    expect(decoded?.show).toEqual({ files: true, editor: true, term: true, sessions: true });
    expect("desk" in (decoded?.show ?? {})).toBe(false);
    expect("browsers" in (decoded?.show ?? {})).toBe(false);
    expect(newLayout("s1").show).toEqual({ files: true, editor: true, term: true, sessions: true });
    expect("desk" in newLayout("s1").show).toBe(false);
  });
  test("anything malformed is null, and bad parts are dropped", () => {
    expect(decodeLayout("nope")).toBeNull();
    expect(decodeLayout(JSON.stringify({ tabs: [] }))).toBeNull();
    const l = decodeLayout(
      JSON.stringify({ tabs: [{ server: "s", dir: null, panes: ["a", 3], focus: 9 }, { server: 1 }, { server: "s", dir: "/x" }], active: 7 }),
    );
    expect(l).toEqual({
      tabs: [
        { server: "s", dir: null, panes: ["a"], focus: 0, groups: [] },
        { server: "s", dir: "/x", panes: [], focus: 0, groups: [] },
      ],
      active: 1,
      show: { files: true, editor: true, term: true, sessions: true },
    });
  });
  test("kept split groups load, minus bad ones; layouts saved before them load with none", () => {
    const l = decodeLayout(JSON.stringify({ tabs: [{ server: "s", dir: null, panes: ["a"], groups: [["b", "c"], ["a", "d"], ["e"], "x", ["f", 1, "g"]] }] }));
    expect(l?.tabs[0].groups).toEqual([["b", "c"], ["f", "g"]]);
  });
  test("the session list's order loads, minus anything that isn't a name; none is none", () => {
    const l = decodeLayout(JSON.stringify({ tabs: [{ server: "s", dir: null, panes: [], order: ["b", 2, "a"] }, { server: "s", dir: "/x" }] }));
    expect(l?.tabs[0].order).toEqual(["b", "a"]);
    expect(l?.tabs[1]).not.toHaveProperty("order");
  });
  test("a folder listed twice gets one tab", () => {
    const t = { server: "s", dir: "/x", panes: [], focus: 0 };
    expect(decodeLayout(JSON.stringify({ tabs: [{ ...t, dir: null }, t, t], active: 2 }))?.tabs).toHaveLength(2);
  });
  test("a first tab that isn't Home gets a Home put in front of it", () => {
    const l = decodeLayout(JSON.stringify({ tabs: [{ server: "s", dir: "/x" }], active: 0 }));
    expect(l?.tabs.map((t) => t.dir)).toEqual([null, "/x"]);
    expect(l?.active).toBe(1);
  });
});

describe("keepServers", () => {
  test("a removed server's tabs close; Home moves to a server that's left", () => {
    let l = openTab(openTab(two(), "s2", "/h/b"), "s1", "/h/a"); // [s1 home, s1 a, s2 b], a in front
    expect(keepServers(l, ["s1", "s2"])).toBe(l);
    const k = keepServers(l, ["s2"])!;
    expect(k.tabs.map((t) => `${t.server}:${t.dir}`)).toEqual(["s2:null", "s2:/h/b"]);
    expect(k.active).toBe(0);
    expect(keepServers(l, [])).toBeNull();
  });
});

describe("Home Assistant activeThread", () => {
  test("openTab on Home with a session sets live activeThread and backToChannel clears it back to Activity", () => {
    const l = openTab(two(), "s1", null, "assistant");
    expect(l.active).toBe(0);
    expect(l.tabs[0].activeThread).toEqual({ kind: "live", name: "assistant" });
    expect(l.tabs[0].panes).toEqual(["assistant"]);

    const back = backToChannel(l, 0);
    expect(back.tabs[0].activeThread).toBeUndefined();
    expect(back.tabs[0].panes).toEqual([]);
  });

  test("opening the server home directory creates a normal workspace tab", () => {
    const l = openTab(newLayout("s1"), "s1", "/h");
    expect(l.tabs.map((t) => t.dir)).toEqual([null, "/h"]);
    expect(l.active).toBe(1);
  });
});

describe("moveTab", () => {
  const four = () => openTab(openTab(openTab(newLayout("s1"), "s1", "/h/a"), "s1", "/h/b"), "s1", "/h/c");
  test("moves a project tab; the one in front stays in front", () => {
    const l = moveTab({ ...four(), active: 2 }, 3, 1);
    expect(l.tabs.map((t) => t.dir)).toEqual([null, "/h/c", "/h/a", "/h/b"]);
    expect(l.tabs[l.active].dir).toBe("/h/b");
  });
  test("Home stays first", () => {
    expect(moveTab(four(), 2, 0).tabs.map((t) => t.dir)).toEqual([null, "/h/b", "/h/a", "/h/c"]);
    expect(moveTab(four(), 0, 2)).toEqual(four());
  });
});

describe("setPageOrder", () => {
  test("keeps a folder's browser tab order, and a stored layout brings it back", () => {
    const l = setPageOrder(two(), 1, ["t2", "t1"]);
    expect(l.tabs[1].pageOrder).toEqual(["t2", "t1"]);
    expect(decodeLayout(encodeLayout(l))!.tabs[1].pageOrder).toEqual(["t2", "t1"]);
    expect(decodeLayout(encodeLayout(two()))!.tabs[1].pageOrder).toBeUndefined();
  });
});

describe("releaseSession", () => {
  test("another window keeps the session: it leaves this window's splits and kept groups, in any tab of that server", () => {
    let l = openTab(openTab(two(), "s1", "/h/a", "x"), "s1", "/h/a", "y");
    l = { ...l, tabs: l.tabs.map((t, i) => (i === 1 ? { ...t, panes: ["x", "y"], focus: 1, groups: [["x", "y"]] } : i === 0 ? { ...t, panes: ["x"] } : t)) };
    const r = releaseSession(l, "s1/x");
    expect(r.tabs[1]).toMatchObject({ panes: ["y"], focus: 0, groups: [] });
    expect(r.tabs[0].panes).toEqual([]);
    expect(releaseSession(l, "s2/x")).toBe(l);
    expect(releaseSession(l, "s1/none")).toBe(l);
  });

  test("releaseSession clears matching live activeThread while preserving other or archived activeThreads", () => {
    const live = openTab(newLayout("s1"), "s1", "/h/a", "x");
    const released = releaseSession(live, "s1/x");
    expect(released.tabs[1].activeThread).toBeUndefined();
    expect(released.tabs[1].panes).toEqual([]);

    // Non-matching live activeThread and archived activeThread stay intact.
    const otherLive = openTab(newLayout("s1"), "s1", "/h/a", "y");
    expect(releaseSession(otherLive, "s1/x")).toBe(otherLive);

    const archived = openThread(openTab(newLayout("s1"), "s1", "/h/a"), 1, {
      kind: "archived",
      sessionId: "x",
      harness: "claude",
    });
    expect(releaseSession(archived, "s1/x")).toBe(archived);
  });
});

describe("stepTab", () => {
  test("⇧⌘] and ⇧⌘[ move through the tabs and wrap around at either end", () => {
    const l = openTab(two(), "s1", "/h/b");
    expect(l.active).toBe(2);
    expect(stepTab(l, 1).active).toBe(0);
    expect(stepTab(l, -1).active).toBe(1);
    expect(stepTab({ ...l, active: 0 }, -1).active).toBe(2);
    expect(stepTab({ ...l, active: 0 }, 1).active).toBe(1);
    expect(stepTab(l, 1).tabs).toBe(l.tabs);
  });
  test("with only Home there is nowhere to go", () => {
    const l = newLayout("s1");
    expect(stepTab(l, 1)).toBe(l);
    expect(stepTab(l, -1)).toBe(l);
  });
});

describe("scoped tabs and owned sessions", () => {
  test("openTab with scoped: true creates a tab with owned and panes", () => {
    const l = openTab(newLayout("s1"), "s1", "/dir", "a", { scoped: true });
    expect(l.tabs[1]).toMatchObject({ server: "s1", dir: "/dir", panes: ["a"], owned: ["a"] });

    const empty = openTab(newLayout("s1"), "s1", "/dir", undefined, { scoped: true });
    expect(empty.tabs[1].owned).toEqual([]);
    expect(empty.tabs[1].panes).toEqual([]);

    // Opening a session on an existing scoped tab adds it to owned without duplicates.
    const l2 = openTab(openTab(l, "s1", "/dir", "b", { scoped: true }), "s1", "/dir", "a");
    expect(l2.tabs[1].owned).toEqual(["a", "b"]);
    expect(l2.tabs[1].panes).toEqual(["a"]);

    // Opening a session on an existing unscoped tab does not make it scoped.
    const unscoped = openTab(two(), "s1", "/h/a", "x", { scoped: true });
    expect(unscoped.tabs[1].owned).toBeUndefined();
  });

  test("encodeLayout and decodeLayout round-trip owned and omit when absent", () => {
    const scoped = setOwned(openTab(two(), "s1", "/h/b", "a"), 2, ["a", "b"]);
    const round = decodeLayout(encodeLayout(scoped))!;
    expect(round.tabs[2].owned).toEqual(["a", "b"]);
    expect(round.tabs[1]).not.toHaveProperty("owned");
    expect(round.tabs[1].owned).toBeUndefined();

    // Empty owned array stays scoped on round-trip.
    const emptyScoped = setOwned(two(), 1, []);
    expect(decodeLayout(encodeLayout(emptyScoped))!.tabs[1].owned).toEqual([]);
  });

  test("releaseSession removes the session from owned as well as panes and groups", () => {
    let l = openTab(newLayout("s1"), "s1", "/h/a", "x", { scoped: true });
    l = addOwned(l, 1, ["y", "z"]);
    l = { ...l, tabs: l.tabs.map((t, i) => (i === 1 ? { ...t, panes: ["x"], groups: [["y", "z"]] } : t)) };

    const r1 = releaseSession(l, "s1/y");
    expect(r1.tabs[1]).toMatchObject({ panes: ["x"], groups: [], owned: ["x", "z"] });

    // Removing the last owned session keeps owned: [] (still scoped).
    const r2 = releaseSession(releaseSession(r1, "s1/x"), "s1/z");
    expect(r2.tabs[1]).toMatchObject({ panes: [], groups: [], owned: [] });
  });

  test("addOwned adds without duplicates on scoped tabs and is a no-op on unscoped tabs unless scope: true", () => {
    const unscoped = two();
    expect(addOwned(unscoped, 1, ["a"])).toBe(unscoped);
    expect(addOwned(unscoped, 1, ["a"], { scope: false })).toBe(unscoped);

    // Promoting an unscoped non-primary tab preserves existing panes and groups alongside new names.
    const populated = {
      ...unscoped,
      tabs: unscoped.tabs.map((t, i) => (i === 1 ? { ...t, panes: ["p1"], groups: [["g1", "g2"]] } : t)),
    };
    const promoted = addOwned(populated, 1, ["p1", "n1", "n1"]);
    expect(promoted).toBe(populated);
    const scopedFromUnscoped = addOwned(populated, 1, ["p1", "n1", "n1"], { scope: true });
    expect(scopedFromUnscoped.tabs[1].owned).toEqual(["p1", "g1", "g2", "n1"]);

    const scoped = openTab(newLayout("s1"), "s1", "/dir", "a", { scoped: true });
    const added = addOwned(scoped, 1, ["a", "b", "b", "c"]);
    expect(added.tabs[1].owned).toEqual(["a", "b", "c"]);
    expect(addOwned(added, 1, ["b"])).toBe(added);
  });

  test("removeOwned removes names on scoped tabs and is a no-op on unscoped tabs", () => {
    const unscoped = two().tabs[1];
    expect(removeOwned(unscoped, ["a"])).toBe(unscoped);

    const scoped = openTab(newLayout("s1"), "s1", "/dir", "a", { scoped: true }).tabs[1];
    const withMore = { ...scoped, owned: ["a", "b", "c"] };
    expect(removeOwned(withMore, ["b", "c"]).owned).toEqual(["a"]);
    expect(removeOwned(withMore, ["z"])).toBe(withMore);
  });
});

describe("channels and threads navigation", () => {
  test("selectChannel, openThread (live and archived), backToChannel, reconcileDeletedChannels, and selectWorkspaceAt", () => {
    let l = openTab(newLayout("srv"), "srv", "/w/repo");
    expect(l.active).toBe(1);

    l = selectChannel(l, 1, "ch_11111111");
    expect(l.tabs[1].channelId).toBe("ch_11111111");
    expect(l.tabs[1].activeThread).toBeUndefined();

    // Live thread updates activeThread and panes via showSession, keeping existing channelId.
    l = openThread(l, 1, { kind: "live", name: "repo-1" });
    expect(l.tabs[1].channelId).toBe("ch_11111111");
    expect(l.tabs[1].activeThread).toEqual({ kind: "live", name: "repo-1" });
    expect(l.tabs[1].panes).toContain("repo-1");

    // backToChannel clears activeThread and workspace panes while preserving channelId.
    l = backToChannel(l, 1);
    expect(l.tabs[1].channelId).toBe("ch_11111111");
    expect(l.tabs[1].activeThread).toBeUndefined();
    expect(l.tabs[1].panes).toEqual([]);
    expect(l.tabs[1].focus).toBe(0);
    expect(backToChannel(l, 1)).toBe(l);

    // Archived thread updates activeThread and channelId without modifying panes.
    l = openThread(l, 1, { kind: "archived", sessionId: "sess-1", harness: "claude" }, "ch_22222222");
    expect(l.tabs[1].channelId).toBe("ch_22222222");
    expect(l.tabs[1].activeThread).toEqual({ kind: "archived", sessionId: "sess-1", harness: "claude" });
    expect(l.tabs[1].panes).toEqual([]);

    // Deleting a custom channel reconciles matching workspace tabs back to "general" while preserving an open activeThread.
    const other = openTab(l, "srv", "/w/other");
    const otherScoped = selectChannel(other, 2, "ch_22222222");
    const reconciled = reconcileDeletedChannels(otherScoped, "srv", "/w/repo", new Set(["general"]));
    expect(reconciled.tabs[1].channelId).toBe("general");
    expect(reconciled.tabs[1].activeThread).toEqual({ kind: "archived", sessionId: "sess-1", harness: "claude" });
    expect(reconciled.tabs[2].channelId).toBe("ch_22222222");
    expect(reconcileDeletedChannels(reconciled, "srv", "/w/repo", new Set(["general"]))).toBe(reconciled);

    // selectChannel clears any open activeThread and workspace panes.
    const withLive = openThread(reconciled, 1, { kind: "live", name: "repo-2" });
    expect(withLive.tabs[1].panes).toEqual(["repo-2"]);
    const switched = selectChannel(withLive, 1, "ch_33333333");
    expect(switched.tabs[1].channelId).toBe("ch_33333333");
    expect(switched.tabs[1].activeThread).toBeUndefined();
    expect(switched.tabs[1].panes).toEqual([]);
    expect(switched.tabs[1].focus).toBe(0);

    // selectWorkspaceAt focuses valid indices and ignores out-of-range indices.
    l = selectWorkspaceAt(switched, 0);
    expect(l.active).toBe(0);
    expect(selectWorkspaceAt(l, 0)).toBe(l);
    expect(selectWorkspaceAt(l, -1)).toBe(l);
    expect(selectWorkspaceAt(l, 9)).toBe(l);
  });

  test("openTab with session and optional channelId sets activeThread and channelId on project tabs", () => {
    const l1 = openTab(newLayout("srv"), "srv", "/w/repo", "s-1", { channelId: "ch_aaaa1111" });
    expect(l1.tabs[1].channelId).toBe("ch_aaaa1111");
    expect(l1.tabs[1].activeThread).toEqual({ kind: "live", name: "s-1" });
    expect(l1.tabs[1].panes).toEqual(["s-1"]);

    // Without channelId, preserves existing tab channelId or falls back to "general".
    const l2 = openTab(l1, "srv", "/w/repo", "s-2");
    expect(l2.tabs[1].channelId).toBe("ch_aaaa1111");
    expect(l2.tabs[1].activeThread).toEqual({ kind: "live", name: "s-2" });

    const l3 = openTab(newLayout("srv"), "srv", "/w/repo", "s-3");
    expect(l3.tabs[1].channelId).toBe("general");
    expect(l3.tabs[1].activeThread).toEqual({ kind: "live", name: "s-3" });

    // Home tab (dir === null) sets activeThread (for Assistant) while ignoring channelId.
    const home = openTab(newLayout("srv"), "srv", null, "s-home", { channelId: "ch_ignored" });
    expect(home.tabs[0].activeThread).toEqual({ kind: "live", name: "s-home" });
    expect(home.tabs[0].channelId).toBeUndefined();
    expect(home.tabs[0].panes).toEqual(["s-home"]);
  });

  test("encodeLayout and decodeLayout preserve valid channelId and activeThread and drop malformed ones", () => {
    const live = openTab(newLayout("srv"), "srv", "/w/repo", "s-1", { channelId: "ch_11112222" });
    expect(decodeLayout(encodeLayout(live))).toEqual(live);

    const archived = openThread(openTab(newLayout("srv"), "srv", "/w/repo"), 1, { kind: "archived", sessionId: "conv-1", harness: "codex" }, "ch_33334444");
    expect(decodeLayout(encodeLayout(archived))).toEqual(archived);

    const malformed = decodeLayout(
      JSON.stringify({
        tabs: [
          { server: "srv", dir: null, channelId: 123, activeThread: { kind: "live", name: 42 } },
          { server: "srv", dir: "/w/bad1", channelId: "", activeThread: { kind: "archived", sessionId: "x", harness: "bogus" } },
          { server: "srv", dir: "/w/ok", channelId: "ch_55556666", activeThread: { kind: "live", name: "" } },
        ],
      }),
    );
    expect(malformed?.tabs[0].channelId).toBeUndefined();
    expect(malformed?.tabs[0].activeThread).toBeUndefined();
    expect(malformed?.tabs[1].channelId).toBeUndefined();
    expect(malformed?.tabs[1].activeThread).toBeUndefined();
    expect(malformed?.tabs[2].channelId).toBe("ch_55556666");
    expect(malformed?.tabs[2].activeThread).toBeUndefined();
  });
});

describe("setBrowserMode", () => {
  test("toggles browserMode on a workspace tab and ignores Home or out-of-bounds indices", () => {
    const base = two();
    expect(setBrowserMode(base, 0, true)).toBe(base);
    expect(setBrowserMode(base, -1, true)).toBe(base);
    expect(setBrowserMode(base, 9, true)).toBe(base);
    expect(setBrowserMode(base, 1, false)).toBe(base);

    const open = setBrowserMode(base, 1, true);
    expect(open.tabs[1].browserMode).toBe(true);
    expect(setBrowserMode(open, 1, true)).toBe(open);

    const closed = setBrowserMode(open, 1, false);
    expect(closed.tabs[1].browserMode).toBeUndefined();
    expect("browserMode" in closed.tabs[1]).toBe(false);
  });

  test("round-trips browserMode through encode/decode and strips it from Home", () => {
    const open = setBrowserMode(two(), 1, true);
    const decoded = decodeLayout(encodeLayout(open));
    expect(decoded).toEqual(open);
    expect(decoded?.tabs[1].browserMode).toBe(true);

    const badHome = decodeLayout(
      JSON.stringify({
        tabs: [
          { server: "s1", dir: null, browserMode: true },
          { server: "s1", dir: "/h/a", browserMode: true },
          { server: "s1", dir: "/h/b", browserMode: false },
        ],
        active: 1,
      }),
    );
    expect(badHome?.tabs[0].browserMode).toBeUndefined();
    expect(badHome?.tabs[1].browserMode).toBe(true);
    expect(badHome?.tabs[2].browserMode).toBeUndefined();
  });

  test("openTab with session or channelId, selectChannel, and openThread clear browserMode", () => {
    const inBrowser = setBrowserMode(two(), 1, true);

    // openTab with session clears browserMode
    const withSession = openTab(inBrowser, "s1", "/h/a", "s-1");
    expect(withSession.tabs[1].browserMode).toBeUndefined();

    // openTab with channelId clears browserMode
    const withChannel = openTab(inBrowser, "s1", "/h/a", undefined, { channelId: "ch_1111" });
    expect(withChannel.tabs[1].browserMode).toBeUndefined();

    // openTab without session or channelId keeps browserMode intact
    const plainFocus = openTab(inBrowser, "s1", "/h/a");
    expect(plainFocus.tabs[1].browserMode).toBe(true);

    // selectChannel clears browserMode even if channelId is already active
    const sameCh = selectChannel(setBrowserMode(selectChannel(two(), 1, "ch_1"), 1, true), 1, "ch_1");
    expect(sameCh.tabs[1].browserMode).toBeUndefined();
    expect(sameCh.tabs[1].channelId).toBe("ch_1");

    const diffCh = selectChannel(inBrowser, 1, "ch_2");
    expect(diffCh.tabs[1].browserMode).toBeUndefined();
    expect(diffCh.tabs[1].channelId).toBe("ch_2");

    // openThread clears browserMode (live and archived)
    const liveThread = openThread(inBrowser, 1, { kind: "live", name: "s-2" });
    expect(liveThread.tabs[1].browserMode).toBeUndefined();

    const archThread = openThread(inBrowser, 1, { kind: "archived", sessionId: "arch-1", harness: "claude" });
    expect(archThread.tabs[1].browserMode).toBeUndefined();

    // openThread with preserveBrowserMode keeps browserMode intact (passive live->archived fallback)
    const preserved = openThread(
      inBrowser,
      1,
      { kind: "archived", sessionId: "arch-1", harness: "claude" },
      undefined,
      { preserveBrowserMode: true },
    );
    expect(preserved.tabs[1].browserMode).toBe(true);
    expect(preserved.tabs[1].activeThread).toEqual({ kind: "archived", sessionId: "arch-1", harness: "claude" });
  });
});
