// What a window shows (its project tabs) and the window plumbing around it.
// The Mac app can have several windows; Rust keeps track of them (src-tauri/src/windows.rs).
// A plain browser (development, e2e tests) has one window and does everything in it.

import { invoke } from "@tauri-apps/api/core";
import { channelsForWorkspace, GENERAL_CHANNEL_ID, sessionChannelId, workspaceSessions } from "./channels";
import { inTauri, type ServerLink } from "./connection";
import {
  backToChannel, decodeLayout, encodeLayout, newLayout, openTab, openThread, selectChannel,
  selectWorkspaceAt, setBrowserMode, tabKey, type Layout, type Tab,
} from "./tabs";

// A place to open: a folder on a server (dir missing: Home), with a session or channel to show there.
// A new window starts from one, and ⌘K in another window hands one over.
export type Place = { server?: string; dir?: string; session?: string; channelId?: string; scoped?: boolean };

export function placeFromQuery(query: string): Place {
  const q = new URLSearchParams(query);
  const p: Place = {};
  for (const k of ["server", "dir", "session", "channelId"] as const) {
    const v = q.get(k);
    if (v) p[k] = v;
  }
  if (q.get("scoped") === "1") p.scoped = true;
  return p;
}

// Only these keys, so the browser build's ?blimpd=&token= stay as they are.
export function placeQuery(p: Place, base = ""): string {
  const q = new URLSearchParams(base);
  q.delete("layout"); // Opening a session must not inherit the source window's active tab.
  for (const k of ["server", "dir", "session", "channelId"] as const) {
    if (p[k]) q.set(k, p[k]!);
    else q.delete(k);
  }
  if (p.scoped) q.set("scoped", "1");
  else q.delete("scoped");
  return q.toString();
}

// A place as a window's tabs: Home, plus the folder's tab in front when it isn't Home.
export const layoutFor = (p: Place & { server: string }): Layout =>
  openTab(
    newLayout(p.server),
    p.server,
    p.dir ?? null,
    p.session,
    p.scoped || (p.dir && p.channelId)
      ? { ...(p.scoped && { scoped: true }), ...(p.dir && p.channelId ? { channelId: p.channelId } : {}) }
      : undefined,
  );

// The URL wins (it's kept current, so a reload stays put); a new window starts from the layout
// or place Rust handed it (window.__blimpInit). null: neither, so this is the app starting up.
export function readLayout(): Layout | null {
  for (const query of [location.search, (window as any).__blimpInit ?? ""]) {
    const saved = new URLSearchParams(query).get("layout");
    const l = saved ? decodeLayout(saved) : null;
    if (l) return l;
    const p = placeFromQuery(query);
    if (p.server) return layoutFor({ ...p, server: p.server });
  }
  return null;
}

// A layout as a query, keeping base's other keys (the browser build's ?blimpd=&token=).
export function layoutQuery(l: Layout, base = ""): string {
  const q = new URLSearchParams(placeQuery({}, base));
  q.set("layout", encodeLayout(l));
  return q.toString();
}

// Moving a thread between channels or changing a panel doesn't visit another place.
export function sameVisit(a: Tab, b: Tab): boolean {
  if (tabKey(a) !== tabKey(b)) return false;
  if (a.dir !== null) {
    if (!!a.browserMode !== !!b.browserMode) return false;
    if (a.browserMode) return true;
  }
  const x = a.activeThread;
  const y = b.activeThread;
  if (x?.kind === "live") return y?.kind === "live" && x.name === y.name;
  if (x?.kind === "archived") return y?.kind === "archived" && x.sessionId === y.sessionId && x.harness === y.harness;
  return !y && (a.dir === null || (a.channelId ?? GENERAL_CHANNEL_ID) === (b.channelId ?? GENERAL_CHANNEL_ID));
}

export type VisitLink = Pick<ServerLink, "status" | "sessions" | "channels"> &
  Partial<Pick<ServerLink, "browserTabs" | "browserTabsKnown">>;

// History supplies only the destination. Keep today's tabs, panel choices and session groups.
export function restoreVisit(l: Layout, to: Tab, link?: VisitLink): Layout {
  const i = l.tabs.findIndex((t) => tabKey(t) === tabKey(to));
  if (i < 0) return l;
  const next = selectWorkspaceAt(l, i);
  const connected = link?.status === "connected";
  const wantBrowser =
    !!to.dir &&
    !!to.browserMode &&
    !(connected && link.browserTabsKnown !== false && link.browserTabs && !link.browserTabs.some((b) => b.folder === to.dir));
  if (wantBrowser) return setBrowserMode(next, i, true);
  let channelId = to.channelId ?? GENERAL_CHANNEL_ID;
  if (to.dir && connected && link.channels && !channelsForWorkspace(link.channels, to.dir).some((c) => c.id === channelId)) {
    channelId = GENERAL_CHANNEL_ID;
  }
  let thread = to.activeThread;
  if (thread?.kind === "live" && connected && link.sessions) {
    const name = thread.name;
    const sessions = to.dir ? workspaceSessions(link.sessions, to.dir) : link.sessions;
    const session = sessions.find((s) => s.name === name);
    if (!session) thread = undefined;
    else if (to.dir) channelId = sessionChannelId(session, link.channels, to.dir);
  }
  if (thread) return openThread(next, i, thread, channelId);
  return to.dir ? selectChannel(next, i, channelId) : backToChannel(next, i);
}

export const SIDE_BUTTON_DEDUPE_MS = 400;

export type HistoryStepState = { blimpStep: number };

export function readHistoryStep(state: unknown): number | null {
  if (!state || typeof state !== "object") return null;
  const step = (state as Record<string, unknown>).blimpStep;
  return typeof step === "number" && Number.isInteger(step) ? step : null;
}

export type SideNav = {
  fromStep: number;
  targetStep: number;
  delta: -1 | 1;
  applied: boolean;
  at: number;
};

export type VisitHistory = {
  step: number;
  minStep: number;
  maxStep: number;
  sideNav: SideNav | null;
  bouncingTo: number | null;
};

export function createVisitHistory(initialStep = 0): VisitHistory {
  return { step: initialStep, minStep: Math.min(0, initialStep), maxStep: initialStep, sideNav: null, bouncingTo: null };
}

export function recordHistoryCommit(h: VisitHistory, push: boolean): { next: VisitHistory; step: number } {
  if (!push) return { next: h, step: h.step };
  const step = h.step + 1;
  return {
    next: { step, minStep: h.minStep, maxStep: step, sideNav: null, bouncingTo: null },
    step,
  };
}

export function beginSideButton(h: VisitHistory, delta: -1 | 1, now: number): { next: VisitHistory; go: -1 | 1 } {
  const base =
    h.sideNav && !h.sideNav.applied && h.sideNav.delta === delta && now - h.sideNav.at < SIDE_BUTTON_DEDUPE_MS
      ? h.sideNav.targetStep
      : (h.bouncingTo ?? h.step);
  return {
    next: {
      ...h,
      sideNav: { fromStep: base, targetStep: base + delta, delta, applied: false, at: now },
      bouncingTo: h.bouncingTo,
    },
    go: delta,
  };
}

export function releaseSideButton(h: VisitHistory, delta: -1 | 1, now: number): VisitHistory {
  if (!h.sideNav || h.sideNav.delta !== delta) return h;
  return { ...h, sideNav: { ...h.sideNav, at: now } };
}

export type PopDecision =
  | { kind: "ignore"; next: VisitHistory }
  | { kind: "bounce"; next: VisitHistory; go: -1 | 1 }
  | { kind: "apply"; next: VisitHistory; dir: -1 | 1 | 0 };

export function onHistoryPop(h: VisitHistory, poppedStep: number | null, now: number): PopDecision {
  if (h.bouncingTo !== null && poppedStep === h.bouncingTo) {
    return {
      kind: "ignore",
      next: {
        ...h,
        step: poppedStep,
        minStep: Math.min(h.minStep, poppedStep),
        maxStep: Math.max(h.maxStep, poppedStep),
        bouncingTo: null,
      },
    };
  }

  const side = h.sideNav && now - h.sideNav.at < SIDE_BUTTON_DEDUPE_MS ? h.sideNav : null;
  if (poppedStep !== null && side) {
    const minStep = Math.min(h.minStep, poppedStep);
    const maxStep = Math.max(h.maxStep, poppedStep);
    if (side.applied && poppedStep === side.targetStep + side.delta) {
      return {
        kind: "bounce",
        next: { step: poppedStep, minStep, maxStep, sideNav: null, bouncingTo: side.targetStep },
        go: (-side.delta) as -1 | 1,
      };
    }
    if (!side.applied && poppedStep === side.targetStep) {
      return {
        kind: "apply",
        next: { step: poppedStep, minStep, maxStep, sideNav: { ...side, applied: true }, bouncingTo: null },
        dir: side.delta,
      };
    }
    if (!side.applied && poppedStep === side.fromStep + 2 * side.delta) {
      return {
        kind: "bounce",
        next: { step: poppedStep, minStep, maxStep, sideNav: { ...side, at: now }, bouncingTo: null },
        go: (-side.delta) as -1 | 1,
      };
    }
    const between =
      !side.applied &&
      ((side.delta < 0 && poppedStep < h.step && poppedStep > side.targetStep) ||
        (side.delta > 0 && poppedStep > h.step && poppedStep < side.targetStep));
    if (between) {
      return {
        kind: "apply",
        next: { step: poppedStep, minStep, maxStep, sideNav: side, bouncingTo: null },
        dir: side.delta,
      };
    }
  }

  const dir: -1 | 1 | 0 = poppedStep !== null && poppedStep !== h.step ? (poppedStep < h.step ? -1 : 1) : 0;
  const step = poppedStep ?? h.step;
  return {
    kind: "apply",
    next: {
      step,
      minStep: Math.min(h.minStep, step),
      maxStep: Math.max(h.maxStep, step),
      sideNav: null,
      bouncingTo: null,
    },
    dir,
  };
}

export function skipNoopPop(h: VisitHistory, dir: -1 | 1 | 0): { next: VisitHistory; go: -1 | 1 | 0 } {
  const canStep = (dir === -1 && h.step > h.minStep) || (dir === 1 && h.step < h.maxStep);
  if (!canStep) return { next: h, go: 0 };
  const sideNav =
    h.sideNav && h.sideNav.delta === dir
      ? { ...h.sideNav, fromStep: h.step, targetStep: h.step + dir, applied: false }
      : h.sideNav;
  return { next: { ...h, sideNav }, go: dir };
}

export function writeLayout(l: Layout, push = false, step?: number) {
  const url = `?${layoutQuery(l, location.search)}`;
  const state: HistoryStepState | null = step === undefined ? null : { blimpStep: step };
  if (push) history.pushState(state, "", url);
  else history.replaceState(state, "", url);
}

// The key Rust matches windows by: (server, folder). A window has one per tab.
export const projectKey = (server: string, dir: string) => `${server}\n${dir}`;

// A new window starting from a place (⌘⇧N: Home) or a layout (Open in New Window). The browser
// build opens a new browser window on the same blimpd.
export async function openWindow(start: Place | Layout) {
  const init = (base: string) => ("tabs" in start ? layoutQuery(start, base) : placeQuery(start, base));
  if (inTauri()) await invoke("open_window", { init: init("") });
  else window.open(`${location.pathname}?${init(location.search)}`, "_blank");
}

// A session dragged out of this window, let go at (x, y) on screen. "moved": another window was
// there and took it. "new": a new window opened there with it.
export async function dropSession(p: Place, x: number, y: number): Promise<"moved" | "new"> {
  if (!inTauri()) {
    await openWindow(p);
    return "new";
  }
  return (await invoke<boolean>("drop_session", { init: placeQuery(p), x, y })) ? "moved" : "new";
}

// A session being dragged out of this window is at (x, y) on screen: the window there shows it
// coming. null: the drag ended or came back. Calls go one at a time; a move made while one is
// on its way replaces any waiting, so the hover keeps up without piling up.
let hoverBusy = false;
let hoverNext: { p: Place; label: string; x: number; y: number } | null | undefined;
export function dragHover(to: { p: Place; label: string; x: number; y: number } | null) {
  if (!inTauri()) return;
  hoverNext = to;
  if (hoverBusy) return;
  hoverBusy = true;
  void (async () => {
    while (hoverNext !== undefined) {
      const t = hoverNext;
      hoverNext = undefined;
      await invoke("drag_hover", t ? { init: placeQuery(t.p), label: t.label, x: t.x, y: t.y } : { init: null, label: "", x: 0, y: 0 }).catch(() => {});
    }
    hoverBusy = false;
  })();
}

// A session dragged in another window is over this one, at (x, y) in this page; null: not anymore.
export type Hover = { p: Place; label: string; x: number; y: number };
export async function onDragHover(fn: (h: Hover | null) => void): Promise<() => void> {
  if (!inTauri()) return () => {};
  const { getCurrentWebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  return getCurrentWebviewWindow().listen<{ init: string; label: string; x: number; y: number } | null>("drag-hover", (e) =>
    fn(e.payload && { p: placeFromQuery(e.payload.init), label: e.payload.label, x: e.payload.x, y: e.payload.y }),
  );
}

// A session from another window was let go here, at (x, y) in this page.
export async function onDropSession(fn: (p: Place, x: number, y: number) => void): Promise<() => void> {
  if (!inTauri()) return () => {};
  const { getCurrentWebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  return getCurrentWebviewWindow().listen<{ init: string; x: number; y: number }>("drop-session", (e) => fn(placeFromQuery(e.payload.init), e.payload.x, e.payload.y));
}

// ⌘K to a folder that another window has in a tab: focus that window, which then shows the
// session (it gets "select-session"). false: no other window has it.
export async function focusProject(p: Place & { server: string; dir: string }): Promise<boolean> {
  if (!inTauri()) return false;
  return invoke<boolean>("focus_project", { project: projectKey(p.server, p.dir), init: placeQuery(p) }).catch(() => false);
}

export function setWindowProjects(keys: string[]) {
  if (inTauri()) invoke("set_window_projects", { projects: keys }).catch(() => {});
}

// The sessions on screen in this window ("<server key>/<name>") while it has focus: no
// notification for them from any window.
export function setViewing(sessions: string[]) {
  if (inTauri()) invoke("set_viewing", { sessions }).catch(() => {});
}

// One notification per wait across every window. The browser build has one window.
export async function claimNotice(session: string, key: string): Promise<boolean> {
  if (!inTauri()) return true;
  return invoke<boolean>("claim_notice", { session, key }).catch(() => true);
}

// Listen first, then collect any link delivered while the window was starting.
export async function onSessionLink(fn: (url: string) => void): Promise<() => void> {
  if (!inTauri()) return () => {};
  const { getCurrentWebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  const take = async () => {
    const url = await invoke<string | null>("take_session_link");
    if (url) fn(url);
  };
  const off = await getCurrentWebviewWindow().listen("session-link", take);
  await take();
  return off;
}

// ⌘K in another window picked a session in a folder this window has a tab for.
export async function onSelectSession(fn: (p: Place) => void): Promise<() => void> {
  if (!inTauri()) return () => {};
  const { getCurrentWebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  return getCurrentWebviewWindow().listen<string>("select-session", (e) => fn(placeFromQuery(e.payload)));
}

export async function setWindowTitle(title: string) {
  document.title = title;
  if (!inTauri()) return;
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  await getCurrentWindow()
    .setTitle(title)
    .catch(() => {});
}

// Every session this window explicitly claims, in any tab ("<server key>/<name>"), and the
// unscoped projects ("<server key>\n<dir>") it has open. Resolves to claimed sessions per window
// and the primary owner window per project, as does each "ownership" event after it.
export type Ownership = { claimed: Record<string, string[]>; primary: Record<string, string> };
const EMPTY_OWNERSHIP: Ownership = { claimed: {}, primary: {} };

export async function setOwnership(claimed: string[], unscopedProjects: string[]): Promise<Ownership> {
  if (!inTauri()) return EMPTY_OWNERSHIP;
  return (await invoke<Ownership>("set_ownership", { claimed, unscopedProjects }).catch(() => null)) ?? EMPTY_OWNERSHIP;
}

export async function onOwnership(fn: (o: Ownership, me: string) => void): Promise<() => void> {
  if (!inTauri()) return () => {};
  const { getCurrentWebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  const w = getCurrentWebviewWindow();
  return w.listen<Ownership>("ownership", (e) => fn(e.payload, w.label));
}

export async function windowLabel(): Promise<string> {
  if (!inTauri()) return "";
  const { getCurrentWebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  return getCurrentWebviewWindow().label;
}

// The Mac app keeps every window's tabs for the next launch (Rust: save_window_layout); a
// window closed on purpose (not by quitting) drops out.
export function saveWindowLayout(l: Layout) {
  if (inTauri()) invoke("save_window_layout", { layout: encodeLayout(l) }).catch(() => {});
}

// At launch, once: the last run's windows. This window becomes the first of them (Rust moves it
// to where that one was and opens the others); null if there's nothing to restore.
export async function restoreWindows(): Promise<Layout | null> {
  if (!inTauri()) return null;
  const saved = await invoke<string | null>("restore_windows").catch(() => null);
  return saved ? decodeLayout(saved) : null;
}

// A click on a session another window shows: that window comes forward and shows it.
export async function focusSession(p: Place & { server: string; session: string }): Promise<boolean> {
  if (!inTauri()) return false;
  return invoke<boolean>("focus_session", { session: `${p.server}/${p.session}`, init: placeQuery(p) }).catch(() => false);
}

// A pop-out explicitly takes the session before the new window reports ownership.
export function claimPopOut() {
  if (!inTauri()) return;
  const p = placeFromQuery((window as any).__blimpInit ?? "");
  if (p.scoped && p.server && p.session) takeSession(`${p.server}/${p.session}`);
}

// This window took a session into a split: other windows showing it let it go.
export function takeSession(key: string) {
  if (inTauri()) invoke("take_session", { session: key }).catch(() => {});
}

export async function onReleaseSession(fn: (key: string) => void): Promise<() => void> {
  if (!inTauri()) return () => {};
  const { getCurrentWebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  return getCurrentWebviewWindow().listen<string>("release-session", (e) => fn(e.payload));
}
