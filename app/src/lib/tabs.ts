// A window's project tabs: Home (the server's home folder) first, then one tab per open folder,
// each with the terminal splits it shows; and which panes are shown. Pure, so it's unit tested.
// The window keeps it in its URL (a reload stays put) and on the Mac (the next launch reopens it).

import type { Harness } from "./api";
import { GENERAL_CHANNEL_ID } from "./channels";
import type { Panes } from "./panes";
import { forget, show as showSession } from "./panes";
import { moved } from "./reorder";

export type ThreadRef =
  | { kind: "live"; name: string }
  | { kind: "archived"; sessionId: string; harness: Harness };

export type Tab = Panes & {
  server: string;
  dir: string | null; // null: Home
  pageOrder?: string[]; // the browser tabs' order, once dragged (their ids)
  channelId?: string;
  activeThread?: ThreadRef;
};
// The buttons at the top right (and ⌘B, ⌥⌘J, ⌘J, ⌘⌥B); browsers: the globe's, which hides the browser tabs.
export type Show = { files: boolean; editor: boolean; term: boolean; sessions: boolean; browsers: boolean; desk: boolean };
export type Layout = { tabs: Tab[]; active: number; show: Show };

const SHOW_ALL: Show = { files: true, editor: true, term: true, sessions: true, browsers: true, desk: true };

export const homeTab = (server: string): Tab => ({ server, dir: null, panes: [], focus: 0, groups: [] });
export const newLayout = (server: string): Layout => ({ tabs: [homeTab(server)], active: 0, show: SHOW_ALL });

// Stable across reorders, so React keeps each tab's workbench (open files, terminals) mounted.
export const tabKey = (t: Tab) => `${t.server}\n${t.dir ?? ""}`;

// Opens a folder in a new tab, or brings its tab to the front, and shows `session` there if given.
// dir null is Home, which is always the first tab: another server's Home replaces it.
export function openTab(l: Layout, server: string, dir: string | null, session?: string, opts?: { scoped?: boolean; channelId?: string }): Layout {
  const tabs = [...l.tabs];
  let i: number;
  if (dir === null) {
    i = 0;
    if (tabs[0].server !== server) tabs[0] = homeTab(server);
    if (opts?.scoped && tabs[0].owned === undefined && !tabs[0].panes.length && !tabs[0].groups.length) {
      tabs[0] = { ...tabs[0], owned: [] };
    }
  } else {
    i = tabs.findIndex((t) => t.server === server && t.dir === dir);
    if (i < 0) i = tabs.push({ server, dir, panes: [], focus: 0, groups: [], ...(opts?.scoped && { owned: [] }) }) - 1;
  }
  if (session) {
    const t = tabs[i];
    const owned = t.owned ? (t.owned.includes(session) ? t.owned : [...t.owned, session]) : undefined;
    tabs[i] = {
      ...t,
      ...showSession(t, session),
      ...(owned !== undefined && { owned }),
      ...(dir !== null && {
        channelId: opts?.channelId ?? t.channelId ?? GENERAL_CHANNEL_ID,
        activeThread: { kind: "live", name: session },
      }),
    };
  } else if (dir !== null && opts?.channelId !== undefined) {
    tabs[i] = { ...tabs[i], channelId: opts.channelId };
  }
  return { ...l, tabs, active: i };
}

export function selectChannel(l: Layout, i: number, channelId: string): Layout {
  const cur = l.tabs[i];
  if (!cur || (cur.channelId === channelId && cur.activeThread === undefined)) return l;
  return {
    ...l,
    tabs: l.tabs.map((t, j) => {
      if (j !== i) return t;
      const { activeThread: _, ...rest } = t;
      return t.dir !== null ? { ...rest, channelId, panes: [], focus: 0 } : { ...rest, channelId };
    }),
  };
}

export function openThread(l: Layout, i: number, thread: ThreadRef, channelId?: string): Layout {
  if (i < 0 || i >= l.tabs.length) return l;
  return {
    ...l,
    tabs: l.tabs.map((t, j) => {
      if (j !== i) return t;
      const base = thread.kind === "live" ? { ...t, ...showSession(t, thread.name) } : t;
      return { ...base, channelId: channelId ?? t.channelId ?? GENERAL_CHANNEL_ID, activeThread: thread };
    }),
  };
}

export function backToChannel(l: Layout, i: number): Layout {
  if (!l.tabs[i]?.activeThread) return l;
  return {
    ...l,
    tabs: l.tabs.map((t, j) => {
      if (j !== i || !t.activeThread) return t;
      const { activeThread: _, ...rest } = t;
      return t.dir !== null ? { ...rest, panes: [], focus: 0 } : rest;
    }),
  };
}

export function reconcileDeletedChannels(l: Layout, server: string, dir: string, validIds: Set<string>): Layout {
  let changed = false;
  const tabs = l.tabs.map((t) => {
    if (t.server !== server || t.dir !== dir) return t;
    const ch = t.channelId ?? GENERAL_CHANNEL_ID;
    if (ch === GENERAL_CHANNEL_ID || validIds.has(ch)) return t;
    changed = true;
    return { ...t, channelId: GENERAL_CHANNEL_ID };
  });
  return changed ? { ...l, tabs } : l;
}

export function selectWorkspaceAt(l: Layout, index: number): Layout {
  if (index < 0 || index >= l.tabs.length || l.active === index) return l;
  return { ...l, active: index };
}

// Closes tab i (not Home). The tab to its right comes forward, else the one to its left.
export function closeTab(l: Layout, i: number): Layout {
  if (i <= 0 || i >= l.tabs.length) return l;
  const tabs = l.tabs.filter((_, j) => j !== i);
  const active = l.active > i ? l.active - 1 : l.active === i ? Math.min(i, tabs.length - 1) : l.active;
  return { ...l, tabs, active };
}

// Show Next Tab (by 1) and Show Previous Tab (by -1): round from the last tab to Home and back.
export function stepTab(l: Layout, by: 1 | -1): Layout {
  const n = l.tabs.length;
  return n < 2 ? l : { ...l, active: (l.active + by + n) % n };
}

export const setPanes = (l: Layout, i: number, p: Panes): Layout => ({
  ...l,
  tabs: l.tabs.map((t, j) =>
    j === i
      ? {
          ...t,
          panes: p.panes,
          focus: p.focus,
          groups: p.groups,
          ...(p.order && { order: p.order }),
          ...(p.owned !== undefined && { owned: p.owned }),
        }
      : t,
  ),
});

// Adds sessions to a scoped tab's owned list without duplicates. No-op on unscoped tabs unless
// `scope: true`, which promotes the tab to scoped preserving existing panes and groups.
export function addOwned(l: Layout, i: number, names: string[], opts?: { scope?: boolean }): Layout {
  const t = l.tabs[i];
  if (!t) return l;
  if (t.owned === undefined) {
    if (!opts?.scope) return l;
    const owned = [...new Set([...t.panes, ...t.groups.flat(), ...names])];
    return { ...l, tabs: l.tabs.map((tab, j) => (j === i ? { ...tab, owned } : tab)) };
  }
  const next = [...t.owned];
  for (const n of names) if (!next.includes(n)) next.push(n);
  if (next.length === t.owned.length) return l;
  return { ...l, tabs: l.tabs.map((tab, j) => (j === i ? { ...tab, owned: next } : tab)) };
}

export function setOwned(l: Layout, i: number, owned: string[] | undefined): Layout {
  const t = l.tabs[i];
  if (!t) return l;
  const next = owned === undefined ? undefined : [...new Set(owned)];
  return {
    ...l,
    tabs: l.tabs.map((tab, j) => {
      if (j !== i) return tab;
      if (next === undefined) {
        const { owned: _dropped, ...rest } = tab;
        return rest;
      }
      return { ...tab, owned: next };
    }),
  };
}

export function removeOwned(t: Tab, names: string[]): Tab {
  if (t.owned === undefined) return t;
  const owned = t.owned.filter((n) => !names.includes(n));
  return owned.length === t.owned.length ? t : { ...t, owned };
}

// Project tab from dragged to the place `to` (Home stays first); the tab in front stays in front.
export function moveTab(l: Layout, from: number, to: number): Layout {
  to = Math.max(1, Math.min(to, l.tabs.length - 1));
  if (from <= 0 || from >= l.tabs.length || from === to) return l;
  const tabs = moved(l.tabs, from, to);
  return { ...l, tabs, active: tabs.indexOf(l.tabs[l.active]) };
}

export const setPageOrder = (l: Layout, i: number, pageOrder: string[]): Layout => ({ ...l, tabs: l.tabs.map((t, j) => (j === i ? { ...t, pageOrder } : t)) });

// Another window keeps "<server key>/<session>": it leaves every tab's splits and kept groups here.
// On the layout, not the terminal pane, so it works before a tab's pane is there (Home, at launch,
// before the server says where home is).
export function releaseSession(l: Layout, key: string): Layout {
  let changed = false;
  const tabs = l.tabs.map((t) => {
    if (!key.startsWith(t.server + "/")) return t;
    const name = key.slice(t.server.length + 1);
    const p = forget(t, [name]);
    const clearActive = t.activeThread?.kind === "live" && t.activeThread.name === name;
    if (p === t && !clearActive) return t;
    changed = true;
    const next: Tab =
      p !== t
        ? {
            ...t,
            panes: p.panes,
            focus: p.focus,
            groups: p.groups,
            ...(p.order && { order: p.order }),
            ...(p.owned !== undefined && { owned: p.owned }),
          }
        : t;
    if (!clearActive) return next;
    const { activeThread: _, ...rest } = next;
    return rest;
  });
  return changed ? { ...l, tabs } : l;
}

const HARNESSES = new Set<string>(["claude", "glm", "codex", "antigravity", "shell", "run", "custom"]);

function decodeThreadRef(v: unknown): ThreadRef | null {
  if (!v || typeof v !== "object") return null;
  const r = v as Record<string, unknown>;
  if (r.kind === "live" && typeof r.name === "string" && r.name.length > 0) {
    return { kind: "live", name: r.name };
  }
  if (
    r.kind === "archived" &&
    typeof r.sessionId === "string" &&
    r.sessionId.length > 0 &&
    typeof r.harness === "string" &&
    HARNESSES.has(r.harness)
  ) {
    return { kind: "archived", sessionId: r.sessionId, harness: r.harness as Harness };
  }
  return null;
}

export const encodeLayout = (l: Layout) => JSON.stringify(l);

// From the URL or the Mac's store: anything malformed is dropped rather than trusted.
export function decodeLayout(text: string): Layout | null {
  let v: any;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (!v || !Array.isArray(v.tabs)) return null;
  const tabs: Tab[] = [];
  const seen = new Set<string>();
  for (const t of v.tabs) {
    if (!t || typeof t.server !== "string" || !(t.dir === null || typeof t.dir === "string")) continue;
    // Each folder once: two tabs for one folder would be one workbench shown twice.
    if (seen.has(tabKey(t)) && t.dir !== null) continue;
    seen.add(tabKey(t));
    const panes = Array.isArray(t.panes) ? t.panes.filter((n: unknown): n is string => typeof n === "string") : [];
    const focus = Number.isInteger(t.focus) && t.focus >= 0 && t.focus < panes.length ? t.focus : 0;
    // Kept split groups (missing in layouts saved before they existed): two or more names each,
    // and no session in two places.
    const used = new Set<string>(panes);
    const groups: string[][] = [];
    for (const g of Array.isArray(t.groups) ? t.groups : []) {
      if (!Array.isArray(g)) continue;
      const names = g.filter((n: unknown): n is string => typeof n === "string" && !used.has(n));
      if (names.length < 2) continue;
      names.forEach((n: string) => used.add(n));
      groups.push(names);
    }
    // The session list's order, once dragged.
    const order = Array.isArray(t.order) ? t.order.filter((n: unknown): n is string => typeof n === "string") : null;
    const pageOrder = Array.isArray(t.pageOrder) ? t.pageOrder.filter((n: unknown): n is string => typeof n === "string") : null;
    const owned = Array.isArray(t.owned) ? [...new Set(t.owned.filter((n: unknown): n is string => typeof n === "string"))] : null;
    const channelId = typeof t.channelId === "string" && t.channelId.length > 0 ? t.channelId : null;
    const activeThread = decodeThreadRef(t.activeThread);
    tabs.push({
      server: t.server,
      dir: t.dir,
      panes,
      focus,
      groups,
      ...(order && { order }),
      ...(pageOrder && { pageOrder }),
      ...(owned && { owned }),
      ...(channelId && { channelId }),
      ...(activeThread && { activeThread }),
    });
  }
  if (!tabs.length) return null;
  const front = tabs[Number.isInteger(v.active) ? Math.max(0, Math.min(v.active, tabs.length - 1)) : 0];
  // Only the first tab is Home; one is put there if missing.
  const home = tabs[0].dir === null ? tabs[0] : homeTab(tabs[0].server);
  const out = [home, ...tabs.filter((t) => t.dir !== null)];
  const s = v.show ?? {};
  const show = {
    files: s.files !== false,
    editor: s.editor !== false || s.term === false,
    term: s.term !== false,
    sessions: s.sessions !== false,
    browsers: s.browsers !== false,
    desk: s.desk !== false,
  };
  return { tabs: out, active: Math.max(0, out.indexOf(front)), show };
}

// A project tab for a server's home folder is Home's: it closes (Home comes forward if it was in
// front). Only an odd URL or a stored layout has one; the app's own paths open Home instead.
export function dropHomeTabs(l: Layout, homeOf: (server: string) => string | undefined): Layout {
  const i = l.tabs.findIndex((t, j) => j > 0 && t.dir === homeOf(t.server));
  if (i < 0) return l;
  const dropped = l.tabs[i];
  const front = l.active === i || l.active === 0 ? null : l.tabs[l.active];
  let tabs = l.tabs.filter((_, j) => j !== i);
  if (dropped.owned !== undefined && tabs[0].server === dropped.server && !tabs[0].owned && !tabs[0].panes.length && !tabs[0].groups.length) {
    tabs = [{ ...dropped, dir: null }, ...tabs.slice(1)];
  }
  return dropHomeTabs({ ...l, tabs, active: front ? tabs.indexOf(front) : 0 }, homeOf);
}

// Tabs only for saved servers: a removed server's tabs close, and Home moves to the first server
// if its own was removed. null: no servers.
export function keepServers(l: Layout, servers: string[]): Layout | null {
  if (!servers.length) return null;
  if (l.tabs.every((t) => servers.includes(t.server))) return l;
  const front = l.tabs[l.active];
  const home = servers.includes(l.tabs[0].server) ? l.tabs[0] : homeTab(servers[0]);
  const tabs = [home, ...l.tabs.slice(1).filter((t) => servers.includes(t.server))];
  return { ...l, tabs, active: Math.max(0, tabs.indexOf(front)) };
}
