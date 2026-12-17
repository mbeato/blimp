import { expect, test } from "bun:test";
import {
  beginSideButton,
  createVisitHistory,
  layoutFor,
  onHistoryPop,
  placeFromQuery,
  placeQuery,
  readHistoryStep,
  recordHistoryCommit,
  releaseSideButton,
  restoreVisit,
  sameVisit,
  setOwnership,
  skipNoopPop,
} from "./place";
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

test("changing workspace, channel, thread or browser mode makes a new visit", () => {
  const l = layoutFor({ server: "s", dir: "/a" });
  const general = l.tabs[1];
  const browser = setBrowserMode(l, 1, true).tabs[1];
  expect(sameVisit(general, selectChannel(l, 1, "general").tabs[1])).toBe(true);
  expect(sameVisit(general, browser)).toBe(false);
  expect(sameVisit(browser, setBrowserMode(openTab(l, "s", "/a", "one"), 1, true).tabs[1])).toBe(true);
  expect(sameVisit(general, selectChannel(l, 1, "bugs").tabs[1])).toBe(false);
  expect(sameVisit(general, l.tabs[0])).toBe(false);
  const live = openTab(l, "s", "/a", "one");
  expect(sameVisit(live.tabs[1], openTab(live, "s", "/a", "one", { channelId: "bugs" }).tabs[1])).toBe(true);
  expect(sameVisit(live.tabs[1], openTab(live, "s", "/a", "two").tabs[1])).toBe(false);
  expect(sameVisit(live.tabs[1], setBrowserMode(live, 1, true).tabs[1])).toBe(false);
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

test("history restores browser mode and falls back when its browser tabs are gone", () => {
  const base = layoutFor({ server: "s", dir: "/a" });
  const browserVisit = setBrowserMode(base, 1, true).tabs[1];
  const inSession = openTab(base, "s", "/a", "one");
  const liveLink = {
    status: "connected" as const,
    sessions: [],
    channels: null,
    browserTabs: [{ id: "t1", folder: "/a", url: "http://localhost:3000", title: "App" }],
    browserTabsKnown: true,
  };
  const restored = restoreVisit(inSession, browserVisit, liveLink);
  expect(restored.tabs[1].browserMode).toBe(true);
  // Stepping back again from browser mode to the channel clears browserMode.
  const backToChannel = restoreVisit(restored, base.tabs[1], liveLink);
  expect(backToChannel.tabs[1].browserMode).toBeUndefined();
  expect(backToChannel.tabs[1].activeThread).toBeUndefined();
  // If all browser tabs in that workspace were closed, fall back to the channel underneath.
  const emptyLink = { ...liveLink, browserTabs: [] };
  const fallback = restoreVisit(inSession, browserVisit, emptyLink);
  expect(fallback.tabs[1].browserMode).toBeUndefined();
  expect(fallback.tabs[1].activeThread).toBeUndefined();
  expect(fallback.tabs[1].channelId).toBe("general");
});

test("side-button history deduplicates a native extra step so Back stops on the channel instead of snapping to the prior session", () => {
  // Steps: 0 = Session A, 1 = #general, 2 = Session B.
  let h = createVisitHistory(0);
  h = recordHistoryCommit(h, true).next; // 1: #general
  h = recordHistoryCommit(h, true).next; // 2: Session B
  expect(readHistoryStep({ blimpStep: h.step })).toBe(2);
  expect(readHistoryStep(null)).toBeNull();

  // Single mouse Back press from Session B (2 -> 1).
  const down = beginSideButton(h, -1, 1000);
  expect(down.go).toBe(-1);
  h = down.next;

  // Expected pop to step 1 (#general).
  const firstPop = onHistoryPop(h, 1, 1005);
  expect(firstPop.kind).toBe("apply");
  if (firstPop.kind === "apply") expect(firstPop.dir).toBe(-1);
  h = firstPop.next;

  // Render replaceState preserves the active side-button guard until release settles.
  h = recordHistoryCommit(h, false).next;

  // Even after holding the button 600ms, mouseup refreshes the dedupe window.
  h = releaseSideButton(h, -1, 1600);

  // Native webview/OS back also fires on release, jumping 1 -> 0 (Session A).
  const dupPop = onHistoryPop(h, 0, 1620);
  expect(dupPop.kind).toBe("bounce");
  if (dupPop.kind === "bounce") expect(dupPop.go).toBe(1);
  h = dupPop.next;

  // The bounce returns history to step 1 (#general) without re-applying.
  const bounceBack = onHistoryPop(h, 1, 1630);
  expect(bounceBack.kind).toBe("ignore");
  h = bounceBack.next;
  expect(h.step).toBe(1);

  // A second intentional mouse Back click now moves 1 -> 0 (Session A).
  const secondDown = beginSideButton(h, -1, 1700);
  h = secondDown.next;
  const secondPop = onHistoryPop(h, 0, 1705);
  expect(secondPop.kind).toBe("apply");
  expect(secondPop.next.step).toBe(0);
});

test("side-button history recovers from a coalesced double-jump and allows rapid intentional double-clicks", () => {
  let h = createVisitHistory(0);
  h = recordHistoryCommit(h, true).next; // 1: #general
  h = recordHistoryCommit(h, true).next; // 2: Session B

  // Coalesced -2 jump on a single press: bounces +1 to step 1 and applies step 1.
  h = beginSideButton(h, -1, 100).next;
  const coalesced = onHistoryPop(h, 0, 110);
  expect(coalesced.kind).toBe("bounce");
  if (coalesced.kind === "bounce") expect(coalesced.go).toBe(1);
  h = coalesced.next;
  const landed = onHistoryPop(h, 1, 120);
  expect(landed.kind).toBe("apply");
  expect(landed.next.step).toBe(1);

  // Two rapid intentional mouse Back clicks before the first popstate arrives both apply.
  h = createVisitHistory(0);
  h = recordHistoryCommit(h, true).next; // 1
  h = recordHistoryCommit(h, true).next; // 2
  h = beginSideButton(h, -1, 500).next;
  h = beginSideButton(h, -1, 505).next;
  const p1 = onHistoryPop(h, 1, 510);
  expect(p1.kind).toBe("apply");
  h = p1.next;
  const p2 = onHistoryPop(h, 0, 515);
  expect(p2.kind).toBe("apply");
  expect(p2.next.step).toBe(0);
});

test("skipNoopPop steps past closed/dead entries in travel direction and stops at boundaries", () => {
  let h = createVisitHistory(0);
  h = recordHistoryCommit(h, true).next; // 1 (closed tab)
  h = recordHistoryCommit(h, true).next; // 2 (current)
  h = beginSideButton(h, -1, 100).next;
  const pop = onHistoryPop(h, 1, 105);
  expect(pop.kind).toBe("apply");
  const skipped = skipNoopPop(pop.next, pop.kind === "apply" ? pop.dir : 0);
  expect(skipped.go).toBe(-1);
  // Stepping past 1 to 0 updates the side-button target so landing on 0 applies cleanly.
  const landed = onHistoryPop(skipped.next, 0, 110);
  expect(landed.kind).toBe("apply");
  expect(landed.next.step).toBe(0);
  // At the boundary (step 0 === minStep), skipNoopPop stops instead of looping.
  expect(skipNoopPop(landed.next, -1).go).toBe(0);

  // Reloading mid-history (step > 0) still allows skipping dead entries back toward step 0.
  const reloaded = createVisitHistory(2);
  expect(reloaded.minStep).toBe(0);
  const popDead = onHistoryPop(reloaded, 1, 200);
  expect(popDead.kind).toBe("apply");
  expect(skipNoopPop(popDead.next, popDead.kind === "apply" ? popDead.dir : 0).go).toBe(-1);
});

test("clicking Back again mid-bounce anchors from bouncingTo and ignores the in-flight bounce", () => {
  // Steps: 0 = Session A, 1 = #general, 2 = Session B.
  let h = createVisitHistory(0);
  h = recordHistoryCommit(h, true).next; // 1
  h = recordHistoryCommit(h, true).next; // 2

  // First Back press (2 -> 1), then native dup overshoots (1 -> 0) and queues bounce (+1 -> 1).
  h = beginSideButton(h, -1, 1000).next;
  h = onHistoryPop(h, 1, 1005).next;
  const dup = onHistoryPop(h, 0, 1020);
  expect(dup.kind).toBe("bounce");
  h = dup.next;
  expect(h.bouncingTo).toBe(1);

  // User clicks Back again BEFORE bounce popstate(1) arrives.
  const second = beginSideButton(h, -1, 1025);
  expect(second.go).toBe(-1);
  expect(second.next.bouncingTo).toBe(1);
  expect(second.next.sideNav?.targetStep).toBe(0);

  // In-flight bounce popstate(1) is ignored while preserving the newly armed Back press.
  const bounceDone = onHistoryPop(second.next, 1, 1030);
  expect(bounceDone.kind).toBe("ignore");
  expect(bounceDone.next.bouncingTo).toBeNull();
  expect(bounceDone.next.sideNav?.targetStep).toBe(0);

  // The second intentional Back press now lands cleanly on step 0.
  const secondPop = onHistoryPop(bounceDone.next, 0, 1035);
  expect(secondPop.kind).toBe("apply");
  expect(secondPop.next.step).toBe(0);
});

test("coalesced double-jump bounce refreshes sideNav timestamp so landing on targetStep still applies", () => {
  let h = createVisitHistory(0);
  h = recordHistoryCommit(h, true).next; // 1
  h = recordHistoryCommit(h, true).next; // 2
  h = beginSideButton(h, -1, 1000).next;
  // Coalesced -2 jump arrives near the 400ms boundary; bounce refreshes sideNav.at.
  const coalesced = onHistoryPop(h, 0, 1390);
  expect(coalesced.kind).toBe("bounce");
  expect(coalesced.next.sideNav?.at).toBe(1390);
  const landed = onHistoryPop(coalesced.next, 1, 1450);
  expect(landed.kind).toBe("apply");
  if (landed.kind === "apply") expect(landed.dir).toBe(-1);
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
