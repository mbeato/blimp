import { expect, test } from "bun:test";
import { layoutFor, placeFromQuery, placeQuery, restoreVisit, sameVisit, setOwnership } from "./place";
import { parseSessionLink, sessionLink } from "./sessionLocal";
import { closeTab, moveTab, openTab, openThread, selectChannel, setBrowserMode } from "./tabs";
import { addRecent, dropRecent } from "./recent";

test("a place round-trips through a query and keeps the browser build's own keys", () => {
  const p = { server: "max@box:2222", dir: "/home/max/a b&c", session: "a-1" };
  expect(placeFromQuery(placeQuery(p))).toEqual(p);
  const ch = { server: "max@box:2222", dir: "/home/max/repo", channelId: "ch_bugs" };
  expect(placeQuery(ch)).toContain("channelId=ch_bugs");
  expect(placeFromQuery(placeQuery(ch))).toEqual(ch);
  const scoped = { ...p, scoped: true };
  expect(placeQuery(scoped)).toContain("scoped=1");
  expect(placeFromQuery(placeQuery(scoped))).toEqual(scoped);
  const q = placeQuery({ server: "s" }, "blimpd=http%3A%2F%2F127.0.0.1%3A9&token=t&dir=/old&channelId=ch_old&scoped=1");
  expect(placeFromQuery(q)).toEqual({ server: "s" });
  expect(new URLSearchParams(q).get("token")).toBe("t");
  expect(new URLSearchParams(q).get("blimpd")).toBe("http://127.0.0.1:9");
});

test("session links carry only the server and session and pop-outs drop the old layout", () => {
  const url = sessionLink("dev@my-server:22", "checkout-a");
  expect(parseSessionLink(url)).toEqual({ server: "dev@my-server:22", session: "checkout-a" });
  expect(parseSessionLink("blimp://pair?server=s&session=a")).toBeNull();
  expect(parseSessionLink("blimp://session?server=s")).toBeNull();
  expect(parseSessionLink(url + "&dir=/ignored&token=private")).toEqual(parseSessionLink(url));
  const q = new URLSearchParams(placeQuery({ session: "b" }, "layout=old&token=t"));
  expect(q.get("layout")).toBeNull();
  expect(q.get("token")).toBe("t");
});

test("a place opens as Home plus the folder's tab, with the session shown", () => {
  expect(layoutFor({ server: "s" }).tabs).toEqual([{ server: "s", dir: null, panes: [], focus: 0, groups: [] }]);
  const l = layoutFor({ server: "s", dir: "/h/a", session: "x" });
  expect(l.tabs.map((t) => t.dir)).toEqual([null, "/h/a"]);
  expect(l.tabs[1].panes).toEqual(["x"]);
  expect(l.tabs[1].owned).toBeUndefined();
  expect(l.active).toBe(1);

  const chLayout = layoutFor({ server: "s", dir: "/h/a", channelId: "ch_bugs" });
  expect(chLayout.tabs.map((t) => t.dir)).toEqual([null, "/h/a"]);
  expect(chLayout.tabs[1].channelId).toBe("ch_bugs");
  expect(chLayout.tabs[1].activeThread).toBeUndefined();
  expect(chLayout.active).toBe(1);

  const homeWithChannel = layoutFor({ server: "s", channelId: "ch_bugs" });
  expect(homeWithChannel.tabs[0].channelId).toBeUndefined();

  const s = layoutFor({ server: "s", dir: "/h/a", session: "x", scoped: true });
  expect(s.tabs[1].panes).toEqual(["x"]);
  expect(s.tabs[1].owned).toEqual(["x"]);
});

test("only changing workspace, channel or thread makes a new visit", () => {
  const l = layoutFor({ server: "s", dir: "/a" });
  const general = l.tabs[1];
  expect(sameVisit(general, selectChannel(l, 1, "general").tabs[1])).toBe(true);
  expect(sameVisit(general, setBrowserMode(l, 1, true).tabs[1])).toBe(true);
  expect(sameVisit(general, selectChannel(l, 1, "bugs").tabs[1])).toBe(false);
  expect(sameVisit(general, l.tabs[0])).toBe(false);
  const live = openTab(l, "s", "/a", "one");
  expect(sameVisit(live.tabs[1], openTab(live, "s", "/a", "one", { channelId: "bugs" }).tabs[1])).toBe(true);
  expect(sameVisit(live.tabs[1], openTab(live, "s", "/a", "two").tabs[1])).toBe(false);
});

test("history restores the thread in the current workspace order and leaves closed workspaces closed", () => {
  const l = layoutFor({ server: "s", dir: "/a" });
  const ref = { kind: "archived", sessionId: "abc", harness: "claude" } as const;
  const visit = openThread(l, 1, ref, "bugs").tabs[1];
  const now = moveTab(openTab(l, "s", "/b", "other"), 1, 2);
  const back = restoreVisit(now, visit);
  expect(back.active).toBe(2);
  expect(back.tabs[2]).toMatchObject({ dir: "/a", channelId: "bugs", activeThread: ref });
  expect(back.tabs[1]).toBe(now.tabs[1]);
  const closed = closeTab(now, 2);
  expect(restoreVisit(closed, visit)).toBe(closed);
});

test("Home history switches between Assistant and Activity", () => {
  const l = layoutFor({ server: "s" });
  const assistant = openTab(l, "s", null, "assistant").tabs[0];
  const back = restoreVisit(l, assistant);
  expect(back.tabs[0].activeThread).toEqual(assistant.activeThread);
  expect(restoreVisit(back, l.tabs[0]).tabs[0].activeThread).toBeUndefined();
});

test("an ended session falls back to its channel, or general if the channel was deleted", () => {
  const l = layoutFor({ server: "s", dir: "/a", session: "current" });
  const visit = openTab(l, "s", "/a", "ended", { channelId: "bugs" }).tabs[1];
  const link = { status: "connected" as const, sessions: [], channels: { workspaces: {}, bindings: {} } };
  const back = restoreVisit(l, visit, { ...link, channels: null });
  expect(back.tabs[1].activeThread).toBeUndefined();
  expect(back.tabs[1].channelId).toBe("bugs");
  expect(restoreVisit(l, visit, link).tabs[1].channelId).toBe("general");
});

test("setOwnership in browser mode returns empty ownership", async () => {
  expect(await setOwnership(["s/a"], ["s\n/h/a"])).toEqual({ claimed: {}, primary: {} });
});

test("recent projects: newest first, no repeats, at most 20", () => {
  let list = addRecent([], "/a", 1);
  list = addRecent(list, "/b", 2);
  list = addRecent(list, "/a", 3);
  expect(list).toEqual([
    { dir: "/a", at: 3 },
    { dir: "/b", at: 2 },
  ]);
  for (let i = 0; i < 30; i++) list = addRecent(list, `/p${i}`, 10 + i);
  expect(list.length).toBe(20);
  expect(list[0].dir).toBe("/p29");
  expect(dropRecent(list, "/p29")[0].dir).toBe("/p28");
});
