import { Fragment, lazy, Suspense, useEffect, useLayoutEffect, useReducer, useRef, useState, type ReactNode } from "react";
import { privateRoute, RunGate, RunOverview, type Locations } from "./components/RunOn";
import { folderKey, folderOf, knownChannels, privateChannels } from "./lib/runOn";
import { useUrby } from "./lib/urby";
import type { AccountTarget } from "./components/AIAccounts";
import { Icon } from "./components/ChatIcons";
import { AddServerDialog } from "./components/AddServerDialog";
import { BrowserWorkspace, type PageOpener } from "./components/BrowserWorkspace";
import { ChannelSidebar, type Discussion } from "./components/ChannelSidebar";
import { HomeView } from "./components/HomeView";
import { ManageServersDialog } from "./components/ManageServersDialog";
import { NewsView } from "./components/NewsView";
import { OpenFolderDialog } from "./components/OpenFolderDialog";
import { Palette } from "./components/Palette";
import { DragGhost, noActions, type PaneActions } from "./components/TerminalPane";
import { SettingsDialog } from "./components/SettingsDialog";
import { ShortcutsDialog } from "./components/ShortcutsDialog";
import { StatusBar } from "./components/StatusBar";
import { TransferList } from "./components/TransferList";
import { UpdateBars } from "./components/UpdateBars";
import { Workbench, type FileDrop, type Opener } from "./components/Workbench";
import { WorkspaceCenter } from "./components/WorkspaceCenter";
import { WorkspaceRail } from "./components/WorkspaceRail";
import type { Channel, Conversation, Harness, Session } from "./lib/api";
import {
  channelsForWorkspace,
  findChannelCoordinator,
  GENERAL_CHANNEL_ID,
  normalizeDir,
  sameDir,
  sessionChannelId,
  workspaceSessions,
} from "./lib/channels";
import { commandForKey, inChord, REPO, runner, type Action } from "./lib/commands";
import { menuSpec, onMenu, setMenu } from "./lib/menu";
import { errorText, inTauri, loadServers, onServersChanged, saveServers, serverKey, ServerLink, serverName, type Server } from "./lib/connection";
import { baseName, parentDir } from "./lib/files";
import { buildHomeWorkspaces, fetchServerActivity, workspaceDisplayName, type HomeWorkspaceSummary, type ServerActivity } from "./lib/home";
import { dropPoint, fileDropTargets, type Item } from "./lib/transfers";
import {
  beginSideButton,
  claimPopOut,
  createVisitHistory,
  focusProject,
  focusSession,
  onDragHover,
  onDropSession,
  onHistoryPop,
  onOwnership,
  onReleaseSession,
  onSelectSession,
  onSessionLink,
  openWindow,
  projectKey,
  readHistoryStep,
  readLayout,
  recordHistoryCommit,
  releaseSideButton,
  restoreVisit,
  restoreWindows,
  sameVisit,
  saveWindowLayout,
  setOwnership,
  setViewing,
  setWindowProjects,
  skipNoopPop,
  takeSession,
  windowLabel,
  type Hover,
  type Ownership,
  type VisitHistory,
  setWindowTitle,
  writeLayout,
  type Place,
} from "./lib/place";
import { openWebLink } from "./lib/links";
import { parseSessionLink, readLocal, unreadKey, writeLocal } from "./lib/sessionLocal";
import { lastLayout, lastServer, recentProjects, rememberLayout, rememberProject } from "./lib/recent";
import { tildify } from "./lib/sessions";
import {
  backToChannel,
  closeTab,
  keepServers,
  moveTab,
  newLayout,
  openTab,
  openThread,
  reconcileDeletedChannels,
  releaseSession,
  selectChannel,
  selectWorkspaceAt,
  setBrowserMode,
  setPageOrder,
  stepTab,
  tabKey,
  type Layout,
  type Show,
  type Tab,
  type ThreadRef,
} from "./lib/tabs";
import { changeSettings, getSettings, startSettings, textSize, useSettings } from "./lib/settings";
import { blimpdBehind, canUpdate, updateLink } from "./lib/updates";
import { BotPostWatcher, notify, setBadge, toMarkSeen, WaitWatcher } from "./lib/waiting";
import { jobsOpen, JobWatcher, viewingList } from "./lib/jobs";
import blimpSilver from "./assets/blimp-silver.svg";
import blimpInk from "./assets/blimp-ink.svg";

const UsageDialog = lazy(() => import("./components/UsageDialog").then((m) => ({ default: m.UsageDialog })));

type DialogKind = "palette" | "open" | "add" | "manage" | "settings" | "shortcuts" | "usage" | null;

/** Sessions on screen in the front tab for seen-tracking and notification suppression. */
export function viewingForFrontTab(front: Tab | null, sessions?: Session[] | null): string[] {
  if (!front || front.browserMode) return [];
  if (front.dir === null) {
    return front.activeThread?.kind === "live" ? [`${front.server}/${front.activeThread.name}`] : [];
  }
  if (front.activeThread?.kind === "live") return [`${front.server}/${front.activeThread.name}`];
  if (front.activeThread) return [];
  const coord = findChannelCoordinator(sessions ?? [], front.dir, front.channelId ?? GENERAL_CHANNEL_ID);
  return coord ? [`${front.server}/${coord.name}`] : [];
}

/** Channel keys (`<server>/<dir>#<channelId>`) currently viewed in the front tab without an open thread. */
export function viewingChannelsForFrontTab(front: Tab | null): string[] {
  if (!front || !front.dir || front.activeThread || front.browserMode) return [];
  const dir = normalizeDir(front.dir) || front.dir;
  const channelId = front.channelId ?? GENERAL_CHANNEL_ID;
  return [`${front.server}/${dir}#${channelId}`];
}

/** Session keys (`<server>/<name>`) claimed by `t` across Home's viewed Assistant or a workspace's viewed live thread. */
export function tabClaimed(t: Tab): string[] {
  const names = [
    ...(t.activeThread?.kind === "live" ? [t.activeThread.name] : []),
    ...(t.owned ?? []),
  ];
  return [...new Set(names)].map((n) => `${t.server}/${n}`);
}

/** Resolves where a live session opens (Home for Assistant, channel view for coordinators, or parent workspace + channel). */
export function resolveSessionOpenTarget(
  link: Pick<ServerLink, "home" | "channels" | "sessions">,
  name: string,
): { wsDir: string; dir: string | null; channelId?: string; assistant: boolean; openChannelOnly?: true } | null {
  const s = link.sessions?.find((x) => x.name === name);
  if (!s) return null;
  if (s.assistant) return { wsDir: s.dir, dir: null, assistant: true };
  if (s.coordinator) {
    const wsDir = s.coordinator.workspace;
    const dir = wsDir || null;
    const channelId = s.coordinator.channelId || GENERAL_CHANNEL_ID;
    return { wsDir, dir, channelId, assistant: false, openChannelOnly: true };
  }
  const wsDir = s.workspaceDir ?? s.dir;
  const dir = wsDir || null;
  const channelId = dir ? sessionChannelId(s, link.channels, wsDir) : undefined;
  return { wsDir, dir, ...(channelId !== undefined && { channelId }), assistant: false };
}

const COORD_NAME_RE = /^coord-[0-9a-f]{12}-(general|ch_[0-9a-f]{8})$/;

/** Extracts the channelId from a coordinator session name, or null if not a coordinator name. */
export function parseCoordinatorChannelId(name: string): string | null {
  const m = COORD_NAME_RE.exec(name);
  return m ? m[1] : null;
}

/** Resolves a `select-session` event payload from another window to either a channel-only or thread-open action. */
export function resolveSelectSessionAction(
  link: Pick<ServerLink, "home" | "channels" | "sessions"> | undefined,
  p: { server: string; dir?: string; session?: string; channelId?: string },
):
  | { kind: "channel"; server: string; wsDir: string; channelId: string }
  | { kind: "session"; server: string; dir: string | null; session?: string; channelId?: string } {
  if (!p.session && p.channelId) {
    return { kind: "channel", server: p.server, wsDir: p.dir ?? "", channelId: p.channelId };
  }
  const target = link && p.session ? resolveSessionOpenTarget(link, p.session) : null;
  if (target) {
    if (target.openChannelOnly) {
      return { kind: "channel", server: p.server, wsDir: target.wsDir, channelId: target.channelId ?? GENERAL_CHANNEL_ID };
    }
    return { kind: "session", server: p.server, dir: target.dir, session: p.session, channelId: target.channelId };
  }
  const coordChannelId = p.session ? parseCoordinatorChannelId(p.session) : null;
  if (coordChannelId) {
    return { kind: "channel", server: p.server, wsDir: p.dir ?? "", channelId: coordChannelId };
  }
  const dir = p.dir || null;
  return { kind: "session", server: p.server, dir, session: p.session };
}

export type CollaborationProps = {
  openAccounts: (target: AccountTarget) => void;
  workspaceKey: string;
  channels: Channel[];
  front: boolean;
  active?: { channel: string; thread?: ThreadRef };
  select: (channel: string, thread?: ThreadRef) => void;
  configuring: boolean;
  target?: Channel;
  attach: (rows: Discussion[]) => void;
  openPrivate: (id: string) => void;
  close: () => void;
  notice: (message: string) => void;
  controls: ReactNode;
};

// One window: project tabs along the top (Home, the server's home folder, first), each laid out
// by its own Workbench. Every tab stays mounted while open, so its files and terminals survive
// switching. Several windows each run their own App; Rust shares the SSH tunnels between them.
export function App({ Collaboration: devChannels, Accounts: devAccounts }: {
  Collaboration?: React.ComponentType<CollaborationProps>;
  Accounts?: React.ComponentType<{ target?: AccountTarget }>;
}) {
  const [configuring, setConfiguring] = useState<{ key: string; target?: Channel }>();
  const [attached, setAttached] = useState<Record<string, Discussion[]>>({});
  const [shared, setShared] = useState<{ key: string; channel: string; thread?: ThreadRef }>();
  const [servers, setServers] = useState<Server[] | null>(null);
  // The list as it is now, for a change that lands late (an Add server try that took a while, a
  // name field's blur): its closure's servers may be from before another window changed them.
  const serversNow = useRef(servers);
  serversNow.current = servers;
  // null until the servers have loaded, when a new start reopens the last tabs.
  const [layout, setLayout] = useState<Layout | null>(() => readLayout());
  const [dialog, setDialog] = useState<DialogKind>(null);
  const [newsOpen, setNewsOpen] = useState(false);
  // Settings opened at a section (the session chevron's "Models and keys…" opens it at Models).
  const [settingsAt, setSettingsAt] = useState<"models" | AccountTarget>();
  const [notice, setNotice] = useState("");
  const [inspect, setInspect] = useState<{ key: string; channel?: string }>();
  const [bindings, setBindings] = useState(privateChannels);
  useEffect(() => {
    const refresh = (e: Event) => {
      if (!(e instanceof StorageEvent) || e.key?.startsWith("blimp.runOn.") || e.key?.startsWith("blimp.privateChannel.")) setBindings(privateChannels());
    };
    window.addEventListener("storage", refresh);
    window.addEventListener("blimp-run-on", refresh);
    return () => {
      window.removeEventListener("storage", refresh);
      window.removeEventListener("blimp-run-on", refresh);
    };
  }, []);
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  // Per tab (by workbench key): ⌘-click's file opener and the terminal pane's actions (⌘N).
  const openers = useRef(new Map<string, { current: Opener }>()).current;
  const actions = useRef(new Map<string, { current: PaneActions }>()).current;
  const fileDrops = useRef(new Map<string, { current: FileDrop }>()).current;
  const pageOpeners = useRef(new Map<string, { current: PageOpener }>()).current;
  // Per tab: what its own commands do (Quick Open, Save, Close Tab), run while it's in front.
  const wbCommands = useRef(new Map<string, { current: Record<string, Action> }>()).current;
  const browserCommands = useRef(new Map<string, { current: Record<string, Action> }>()).current;
  // UpdateBars' Check for Updates….
  const checkUpdates = useRef(() => {});
  const refFor = <T,>(m: Map<string, { current: T }>, k: string, init: T) => {
    if (!m.has(k)) m.set(k, { current: init });
    return m.get(k)!;
  };

  // Links live outside React state: they are long-lived objects that mutate and call back.
  const links = useRef(new Map<string, ServerLink>()).current;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const [convsByWorkspace, setConvsByWorkspace] = useState<Record<string, Conversation[]>>({});
  const [loadingConvsByWorkspace, setLoadingConvsByWorkspace] = useState<Record<string, boolean>>({});
  const [activityByServer, setActivityByServer] = useState<Record<string, ServerActivity>>({});
  const [homeServerFilter, setHomeServerFilter] = useState("all");
  const convReqRef = useRef(new Map<string, number>());
  const convLoadedRef = useRef(new Set<string>());
  const activityReqRef = useRef(new Map<string, number>());
  const activityFallbackRef = useRef(new Map<string, number>());
  const prevHomeActivitySigsRef = useRef(new Map<string, string>());
  const prevHomeActiveRef = useRef(false);
  const prevWsSigsRef = useRef(new Map<string, string>());
  const prevFrontKeyRef = useRef<string | null>(null);
  const frontRef = useRef<Tab | null>(null);
  const pickSessionRef = useRef((_l: ServerLink, _name: string) => {});
  const viewingRef = useRef<string[]>([]);
  const viewingChannelsRef = useRef<string[]>([]);
  const watcher = useRef<WaitWatcher | null>(null);
  // Settings > Notifications: the watcher still follows states, it just doesn't announce them.
  watcher.current ??= new WaitWatcher(
    (title, body, id, onClick) => getSettings().notifications && notify(title, body, id, onClick),
    () => ({ focused: document.hasFocus(), viewing: viewingRef.current }),
    (server, sessionName) => {
      const targetLink = links.get(server);
      if (targetLink) pickSessionRef.current(targetLink, sessionName);
    },
  );
  // A background job that finished: announced even for a session on screen, not while its jobs popover is.
  const jobWatcher = useRef<JobWatcher | null>(null);
  jobWatcher.current ??= new JobWatcher(
    (title, body, id) => getSettings().notifications && notify(title, body, id),
    (session) => document.hasFocus() && jobsOpen.current === session,
  );
  // Scheduled job bot alerts: notify only for unread attention/error posts outside the viewed channel.
  const botWatcher = useRef<BotPostWatcher | null>(null);
  botWatcher.current ??= new BotPostWatcher(
    (title, body, id, onClick) => getSettings().notifications && notify(title, body, id, onClick),
    () => ({ focused: document.hasFocus(), viewingChannels: viewingChannelsRef.current }),
    (server, workspace, channelId) => {
      pickChannelRef.current(server, workspace, channelId);
    },
  );
  const settings = useSettings();
  const urby = useUrby(!devChannels && inTauri() && settings.urby);
  const Collaboration = devChannels ?? urby?.client?.LinkedChannel;
  const Accounts = devAccounts ?? urby?.client?.Accounts;
  useLayoutEffect(() => {
    if (!Collaboration) {
      setShared(undefined);
      setConfiguring(undefined);
      setAttached({});
    }
  }, [Collaboration]);
  // The sessions on screen in this window while it has focus are read, here and on the phone.
  const seenSent = useRef(new Map<string, number>()).current;
  const markSeen = (l: ServerLink) => {
    if (l.status !== "connected" || !l.sessions || !l.api) return;
    const api = l.api;
    for (const id of toMarkSeen(l.key, l.sessions, { focused: document.hasFocus(), viewing: viewingRef.current }, seenSent))
      void api.seen(id).catch(() => {});
  };
  const onLinkChange = useRef((l: ServerLink) => {
    const curFront = frontRef.current;
    if (curFront && curFront.server === l.key) {
      const nextViewing = viewingForFrontTab(curFront, l.status === "connected" ? l.sessions : null);
      const changed =
        nextViewing.length !== viewingRef.current.length ||
        nextViewing.some((v, idx) => v !== viewingRef.current[idx]);
      viewingRef.current = nextViewing;
      if (changed && document.hasFocus()) {
        setViewing(viewingList(nextViewing, jobsOpen.current));
      }
      viewingChannelsRef.current = viewingChannelsForFrontTab(curFront);
    }
    // With several servers saved, a notification says which one.
    const named = links.size > 1 ? l.name : undefined;
    if (l.status === "connected" && l.sessions) watcher.current!.update(l.key, l.home, l.sessions, named, l.channels);
    if (l.status === "connected" && l.sessions) jobWatcher.current!.update(l.key, l.home, l.sessions, named);
    if (l.status === "connected" && l.botPosts) botWatcher.current!.update(l.key, l.home, l.botPosts, named, l.channels);
    markSeen(l);
    rerender();
  }).current;

  useEffect(claimPopOut, []);
  useEffect(() => void startSettings(), []);

  useEffect(() => {
    loadServers().then(
      async (list) => {
        const keys = list.map(serverKey);
        if (!layout && keys.length) {
          // A new start reopens the last run's windows (the Mac app; a browser has one), or opens
          // Home on the server used last.
          const saved = (await restoreWindows()) ?? (await lastLayout());
          const last = await lastServer();
          setLayout(keepServers(saved ?? newLayout(keys.includes(last ?? "") ? last! : keys[0]), keys));
        }
        setServers(list);
      },
      (e) => (setServers([]), setNotice(errorText(e))),
    );
    return () => links.forEach((l) => l.stop());
  }, []);

  // A server added, renamed or removed in another window.
  useEffect(() => {
    let off = () => {};
    void onServersChanged(() =>
      loadServers().then(
        (list) => {
          if (JSON.stringify(serversNow.current) === JSON.stringify(list)) return;
          // serversNow first: a change made here before the next render builds on this list.
          serversNow.current = list;
          setServers(list);
        },
        () => {},
      ),
    ).then((f) => (off = f));
    return () => off();
  }, []);

  // Start a link for every saved server, stop links for removed ones.
  useEffect(() => {
    if (!servers) return;
    const want = servers.map(serverKey);
    for (const [k, l] of links) if (!want.includes(k)) (l.stop(), links.delete(k));
    for (const s of servers) {
      const had = links.get(serverKey(s));
      // A rename keeps the link (and its tunnel): only the name changes.
      const l = had ?? new ServerLink(s, onLinkChange);
      l.server = s;
      l.name = serverName(s, servers);
      if (had) continue;
      links.set(l.key, l);
      l.start();
    }
    setLayout((l) => (l ? keepServers(l, want) : want.length ? newLayout(want[0]) : null));
    rerender();
  }, [servers]);

  // No server saved: the window shows only the Add server form, Settings and Shortcuts. Another
  // dialog left set (Manage servers, when its last server is removed) would pop up later, once
  // a server is added.
  useEffect(() => {
    if (servers?.length === 0 && dialog !== "settings" && dialog !== "shortcuts") setDialog(null);
  }, [servers, dialog]);

  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(""), 6000);
    return () => clearTimeout(t);
  }, [notice]);

  const linkList = (servers ?? []).map((s) => links.get(serverKey(s))).filter((l): l is ServerLink => !!l);
  const connected = linkList.filter((l) => l.status === "connected");
  const rootOf = (t: Tab) => t.dir;
  const front = layout ? layout.tabs[layout.active] : null;
  useEffect(() => {
    if (shared && !layout?.tabs.some(t => tabKey(t) === shared.key)) setShared(undefined);
  }, [shared, layout]);
  const sharedFront = !!front && shared?.key === tabKey(front);
  frontRef.current = sharedFront || newsOpen ? null : front;
  const link = front ? (links.get(front.server) ?? null) : null;
  const root = front ? rootOf(front) : null;

  // Only servers blimp can see right now: an offline server's last list may be long out of date.
  const waitingCount = connected.reduce((n, l) => n + (l.sessions?.filter((s) => s.state === "waiting").length ?? 0), 0);
  useEffect(() => void setBadge(settings.dockBadge ? waitingCount : 0), [waitingCount, settings.dockBadge]);

  // Keep the whole layout for reload, and track every page visit (channels, threads, Home, browser)
  // with step indices so mouse side buttons always move one step even if the webview also navigates.
  const layoutRef = useRef<Layout | null>(layout);
  layoutRef.current = layout;
  const previousVisit = useRef<Tab | null>(null);
  const visitHistory = useRef<VisitHistory>(createVisitHistory(readHistoryStep(history.state) ?? 0));
  useLayoutEffect(() => {
    const from = previousVisit.current;
    previousVisit.current = front;
    if (!layout || !front) return;
    const push = !!from && !sameVisit(from, front) && layout.tabs.some((t) => tabKey(t) === tabKey(from));
    if (!push && visitHistory.current.bouncingTo !== null) return;
    const committed = recordHistoryCommit(visitHistory.current, push);
    visitHistory.current = committed.next;
    writeLayout(layout, push, committed.step);
  }, [layout]);

  useEffect(() => {
    const pop = (e: PopStateEvent) => {
      const current = layoutRef.current;
      const currentFront = current ? current.tabs[current.active] : null;
      const decision = onHistoryPop(visitHistory.current, readHistoryStep(e.state), Date.now());
      visitHistory.current = decision.next;
      if (decision.kind === "ignore") {
        if (current) writeLayout(current, false, decision.next.step);
        return;
      }
      if (decision.kind === "bounce") {
        history.go(decision.go);
        return;
      }
      if (!current || !currentFront) return;
      const saved = readLayout();
      if (!saved) return;
      const to = saved.tabs[saved.active];
      const next = restoreVisit(current, to, links.get(to.server));
      const nextFront = next.tabs[next.active];
      if (next === current || sameVisit(currentFront, nextFront)) {
        const skipped = skipNoopPop(visitHistory.current, decision.dir);
        visitHistory.current = skipped.next;
        if (skipped.go !== 0) {
          history.go(skipped.go);
          return;
        }
        writeLayout(current, false, visitHistory.current.step);
        return;
      }
      previousVisit.current = null; // Replace this entry on render so Forward stays available.
      const thread = nextFront.activeThread;
      if (thread?.kind === "live" && !nextFront.browserMode) takeSession(`${to.server}/${thread.name}`);
      layoutRef.current = next;
      setLayout(next);
    };
    window.addEventListener("popstate", pop);
    return () => window.removeEventListener("popstate", pop);
  }, []);

  // A browser handles mouse Back/Forward itself. The desktop webview needs the side buttons wired up,
  // while suppressing mouseup/auxclick and deduplicating any native back/forward from the same press.
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if ((e.button !== 3 && e.button !== 4) || !inTauri()) return;
      e.preventDefault();
      e.stopPropagation();
      const { next, go } = beginSideButton(visitHistory.current, e.button === 3 ? -1 : 1, Date.now());
      visitHistory.current = next;
      history.go(go);
    };
    const onUp = (e: MouseEvent) => {
      if ((e.button !== 3 && e.button !== 4) || !inTauri()) return;
      e.preventDefault();
      e.stopPropagation();
      visitHistory.current = releaseSideButton(visitHistory.current, e.button === 3 ? -1 : 1, Date.now());
    };
    const onAux = (e: MouseEvent) => {
      if ((e.button !== 3 && e.button !== 4) || !inTauri()) return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("mouseup", onUp, true);
    window.addEventListener("auxclick", onAux, true);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("mouseup", onUp, true);
      window.removeEventListener("auxclick", onAux, true);
    };
  }, []);

  // For the next launch, the Mac app keeps every window's tabs (and where the window is).
  useEffect(() => {
    if (!layout) return;
    if (inTauri()) saveWindowLayout(layout);
    else void rememberLayout(layout);
  }, [layout]);
  const projects = (layout?.tabs ?? []).filter((t): t is Tab & { dir: string } => t.dir !== null).map((t) => projectKey(t.server, t.dir));
  const projectsKey = projects.join("\t");
  useEffect(() => setWindowProjects(projects), [projectsKey]);
  useEffect(
    () => void setWindowTitle(root ? `${workspaceDisplayName(root, link?.home)} — blimp` : "blimp"),
    [root, link?.home],
  );

  // What this window shows (the front tab's splits on Home, the viewed live thread, or an open channel's live coordinator),
  // while it has focus: no notification for those sessions from any window, nor for the jobs of a
  // session whose jobs popover is open.
  const viewing = viewingForFrontTab(frontRef.current, link?.status === "connected" ? link.sessions : null);
  viewingRef.current = viewing;
  const viewingKey = viewing.join("\n");
  // A manual reminder set while reading stays until the next visit.
  useEffect(() => {
    if (!link || !viewingKey) return;
    const current = link.sessions?.find((s) => viewing.includes(`${link.key}/${s.name}`));
    if (current && readLocal(unreadKey(link.key, current))) {
      writeLocal(unreadKey(link.key, current), "");
      link.refreshLocalSessions();
    }
  }, [viewingKey, link?.status]);
  const viewingChannels = viewingChannelsForFrontTab(frontRef.current);
  viewingChannelsRef.current = viewingChannels;
  const viewingChannelsKey = viewingChannels.join("\n");
  useEffect(() => {
    const sync = () => {
      setViewing(document.hasFocus() ? viewingList(viewingRef.current, jobsOpen.current) : []);
      links.forEach(markSeen);
    };
    sync();
    jobsOpen.changed = sync;
    window.addEventListener("focus", sync);
    window.addEventListener("blur", sync);
    return () => {
      jobsOpen.changed = () => {};
      window.removeEventListener("focus", sync);
      window.removeEventListener("blur", sync);
    };
  }, [viewingKey, viewingChannelsKey]);

  // Sessions other windows explicitly claim ("<server key>/<name>") and primary unscoped window
  // per project ("<server key>\n<dir>"): each running session appears in at most one open window's
  // session list at a time.
  const [ownership, setOwnershipState] = useState<Ownership>({ claimed: {}, primary: {} });
  const [myLabel, setMyLabel] = useState("");
  const me = useRef<string | null>(null);
  // Another window took one of this window's sessions, or has one this window filled in on its own.
  const releasing = useRef<Promise<() => void> | null>(null);
  const elsewhere = new Set(Object.entries(ownership.claimed).flatMap(([label, keys]) => (label === myLabel ? [] : keys)));
  const claimedKey = [...new Set((layout?.tabs ?? []).flatMap(tabClaimed))].join("\n");
  const unscopedKey = [
    ...new Set(
      (layout?.tabs ?? [])
        .filter((t) => t.owned === undefined)
        .map((t) => (rootOf(t) ? projectKey(t.server, rootOf(t)!) : ""))
        .filter(Boolean),
    ),
  ].join("\t");
  useEffect(() => {
    let live = true;
    void (async () => {
      me.current ??= await windowLabel();
      // Listening first: the answer to what this window claims can be to let one go (a launch, when
      // every window reports ownership at once), and an event sent before then is lost.
      await (releasing.current ??= onReleaseSession((key) => releaseRef.current(key)));
      const o = await setOwnership(claimedKey ? claimedKey.split("\n") : [], unscopedKey ? unscopedKey.split("\t") : []);
      if (live) {
        setMyLabel(me.current ?? "");
        setOwnershipState(o);
      }
    })();
    return () => void (live = false);
  }, [claimedKey, unscopedKey]);
  useEffect(() => {
    let off = () => {};
    void onOwnership((o, label) => {
      me.current = label;
      setMyLabel(label);
      setOwnershipState(o);
    }).then((f) => (off = f));
    return () => {
      off();
      void releasing.current?.then((f) => f());
      releasing.current = null;
    };
  }, []);
  const releaseRef = useRef((_: string) => {});
  releaseRef.current = (key) => {
    // The pane keeps it from filling an empty terminal with it again; the layout lets it go even
    // where there's no pane yet.
    for (const t of layout?.tabs ?? []) {
      const l = links.get(t.server);
      const r = rootOf(t);
      const name = key.startsWith(t.server + "/") ? key.slice(t.server.length + 1) : null;
      if (
        l &&
        r &&
        name &&
        (t.panes.includes(name) ||
          t.groups.some((g) => g.includes(name)) ||
          t.owned?.includes(name) ||
          (t.activeThread?.kind === "live" && t.activeThread.name === name))
      ) {
        actions.get(wbKey(l, r))?.current.release(name);
      }
    }
    setLayout((l) => l && releaseSession(l, key));
  };

  const refreshConvs = (l: ServerLink, dir: string) => {
    if (l.status !== "connected" || !l.api) return;
    const api = l.api;
    const key = projectKey(l.key, dir);
    const reqId = (convReqRef.current.get(key) ?? 0) + 1;
    convReqRef.current.set(key, reqId);
    if (!convLoadedRef.current.has(key)) {
      setLoadingConvsByWorkspace((prev) => (prev[key] ? prev : { ...prev, [key]: true }));
    }
    void api.conversations(dir).then(
      (list) => {
        if (!mountedRef.current || convReqRef.current.get(key) !== reqId) return;
        const curLink = links.get(l.key);
        if (!curLink || curLink.api !== api || curLink.status !== "connected") return;
        convLoadedRef.current.add(key);
        setConvsByWorkspace((prev) => ({ ...prev, [key]: list }));
        setLoadingConvsByWorkspace((prev) => (prev[key] ? { ...prev, [key]: false } : prev));
      },
      () => {
        if (!mountedRef.current || convReqRef.current.get(key) !== reqId) return;
        const curLink = links.get(l.key);
        if (!curLink || curLink.api !== api) return;
        convLoadedRef.current.add(key);
        setConvsByWorkspace((prev) => (key in prev ? prev : { ...prev, [key]: [] }));
        setLoadingConvsByWorkspace((prev) => (prev[key] ? { ...prev, [key]: false } : prev));
      },
    );
  };

  // Load and refresh per-workspace conversations on mount, tab focus, or workspace live session changes.
  const wsSigEntries = (layout?.tabs ?? []).slice(1).flatMap((t, idx) => {
    if (!t.dir) return [];
    const l = links.get(t.server);
    const liveKey =
      l?.status === "connected" && l.sessions
        ? workspaceSessions(l.sessions, t.dir)
            .map((s) => `${s.name}:${s.sessionId ?? ""}`)
            .join(",")
        : "";
    const botThreadKey =
      l?.status === "connected" && l.botPosts
        ? l.botPosts
            .filter((p) => sameDir(p.workspace, t.dir) && p.threadSessionId)
            .map((p) => `${p.id}:${p.status}:${p.threadSessionId}`)
            .join(",")
        : "";
    const sig = `${l?.status === "connected" && l.api ? l.id : "off"}\n${liveKey}\n${botThreadKey}`;
    return [{ key: projectKey(t.server, t.dir), sig, server: t.server, dir: t.dir, active: idx + 1 === layout?.active }];
  });
  const wsRefreshDep = wsSigEntries.map((e) => `${e.key}\0${e.sig}\0${e.active ? "1" : "0"}`).join("\x01");
  useEffect(() => {
    const nextSigs = new Map<string, string>();
    let nextFrontKey: string | null = null;
    for (const e of wsSigEntries) {
      nextSigs.set(e.key, e.sig);
      if (e.active) nextFrontKey = e.key;
      const l = links.get(e.server);
      if (!l || l.status !== "connected" || !l.api) continue;
      const prevSig = prevWsSigsRef.current.get(e.key);
      const becameFront = e.active && prevFrontKeyRef.current !== e.key;
      if (prevSig !== e.sig || becameFront) refreshConvs(l, e.dir);
    }
    for (const oldKey of prevWsSigsRef.current.keys()) {
      if (nextSigs.has(oldKey)) continue;
      convReqRef.current.set(oldKey, (convReqRef.current.get(oldKey) ?? 0) + 1);
      convLoadedRef.current.delete(oldKey);
      setConvsByWorkspace((prev) => {
        if (!(oldKey in prev)) return prev;
        const next = { ...prev };
        delete next[oldKey];
        return next;
      });
      setLoadingConvsByWorkspace((prev) => {
        if (!(oldKey in prev)) return prev;
        const next = { ...prev };
        delete next[oldKey];
        return next;
      });
    }
    prevWsSigsRef.current = nextSigs;
    prevFrontKeyRef.current = nextFrontKey;
  }, [wsRefreshDep]);

  const refreshActivity = (l: ServerLink) => {
    if (l.status !== "connected" || !l.api) return;
    const api = l.api;
    const key = l.key;
    const linkId = l.id;
    const reqId = (activityReqRef.current.get(key) ?? 0) + 1;
    activityReqRef.current.set(key, reqId);
    setActivityByServer((prev) => ({
      ...prev,
      [key]: { items: prev[key]?.items ?? [], folders: prev[key]?.folders ?? [], loading: true },
    }));
    const useFallback = activityFallbackRef.current.get(key) === linkId;
    void fetchServerActivity(api, { limit: 50, useFallback }).then(
      (res) => {
        if (!mountedRef.current || activityReqRef.current.get(key) !== reqId) return;
        const curLink = links.get(key);
        if (!curLink || curLink.api !== api || curLink.status !== "connected") return;
        if (res.usedFallback) activityFallbackRef.current.set(key, linkId);
        setActivityByServer((prev) => ({
          ...prev,
          [key]: { items: res.items, folders: res.folders, loading: false },
        }));
      },
      (e) => {
        if (!mountedRef.current || activityReqRef.current.get(key) !== reqId) return;
        const curLink = links.get(key);
        if (!curLink || curLink.api !== api) return;
        setActivityByServer((prev) => ({
          ...prev,
          [key]: {
            items: prev[key]?.items ?? [],
            folders: prev[key]?.folders ?? [],
            loading: false,
            error: errorText(e),
          },
        }));
      },
    );
  };

  const refreshActivityRef = useRef(refreshActivity);
  refreshActivityRef.current = refreshActivity;
  const refreshAllActivity = () => {
    for (const l of linkList) {
      if (l.status === "connected" && l.api) refreshActivity(l);
    }
  };
  const refreshAllActivityRef = useRef(refreshAllActivity);
  refreshAllActivityRef.current = refreshAllActivity;

  // Refresh cross-workspace activity on Home entry, window focus, or per-server session/bot identity changes (never on busy/idle state ticks).
  const homeActive = layout?.active === 0;
  const homeActivityEntries = linkList.map((l) => {
    if (l.status !== "connected" || !l.api) return { key: l.key, sig: "off", connected: false };
    const sessSig = (l.sessions ?? []).map((s) => `${s.name}:${s.sessionId ?? ""}`).join(",");
    const botSig = (l.botPosts ?? []).map((p) => `${p.id}:${p.status}`).join(",");
    return { key: l.key, sig: `${l.id}\n${sessSig}\n${botSig}`, connected: true };
  });
  const homeActivitySig = homeActivityEntries.map((e) => `${e.key}\0${e.sig}`).join("\x01");
  useEffect(() => {
    if (!homeActive) {
      prevHomeActiveRef.current = false;
      return;
    }
    const becameActive = !prevHomeActiveRef.current;
    prevHomeActiveRef.current = true;
    const nextSigs = new Map<string, string>();
    for (const e of homeActivityEntries) {
      nextSigs.set(e.key, e.sig);
      if (!e.connected) continue;
      if (becameActive || prevHomeActivitySigsRef.current.get(e.key) !== e.sig) {
        const l = links.get(e.key);
        if (l) refreshActivityRef.current(l);
      }
    }
    prevHomeActivitySigsRef.current = nextSigs;
  }, [homeActive, homeActivitySig]);
  useEffect(() => {
    if (!homeActive) return;
    const onFocus = () => refreshAllActivityRef.current();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [homeActive]);

  // Drop activity state for removed servers and reset serverFilter if the filtered server was removed.
  const serverKeysSig = linkList.map((l) => l.key).join("\n");
  useEffect(() => {
    const valid = new Set(linkList.map((l) => l.key));
    setActivityByServer((prev) => {
      let changed = false;
      const next: Record<string, ServerActivity> = {};
      for (const [k, v] of Object.entries(prev)) {
        if (valid.has(k)) next[k] = v;
        else changed = true;
      }
      return changed ? next : prev;
    });
    setHomeServerFilter((cur) => (cur === "all" || valid.has(cur) ? cur : "all"));
  }, [serverKeysSig]);

  // Reconcile deleted channels across all open project tabs when connected servers push channel updates.
  const channelsSig = (layout?.tabs ?? [])
    .slice(1)
    .map((t) => {
      if (!t.dir) return "";
      const l = links.get(t.server);
      if (!l || l.status !== "connected" || !l.channels) return "";
      return `${t.server}\n${t.dir}\n${channelsForWorkspace(l.channels, t.dir)
        .map((c) => c.id + ":" + c.name)
        .join(",")}`;
    })
    .join("\t");
  useEffect(() => {
    for (const t of layout?.tabs ?? []) {
      const l = links.get(t.server);
      if (t.dir && l?.status === "connected" && l.channels)
        knownChannels(folderOf(l, t.dir), channelsForWorkspace(l.channels, t.dir));
    }
    setLayout((cur) => {
      if (!cur) return cur;
      let next = cur;
      for (const t of cur.tabs.slice(1)) {
        if (!t.dir) continue;
        const l = links.get(t.server);
        if (!l || l.status !== "connected" || !l.channels) continue;
        const valid = new Set(channelsForWorkspace(l.channels, t.dir).map((c) => c.id));
        // A missing destination channel must never turn into a send to #general.
        for (const b of bindings) {
          if (b.target.server === t.server && b.target.dir === t.dir) valid.add(b.local.id);
        }
        next = reconcileDeletedChannels(next, t.server, t.dir, valid);
      }
      return next;
    });
  }, [channelsSig, bindings]);

  // A folder as a tab's dir: null only for Home (Activity).
  const tabDir = (server: string, dir: string | null | undefined) => {
    if (!dir) return null;
    const existing = layout?.tabs.slice(1).find((t) => t.server === server && sameDir(t.dir, dir));
    return existing?.dir ?? (normalizeDir(dir) || dir);
  };

  const open = (server: string, dir: string | null, session?: string, channelId?: string) => {
    setDialog(null);
    setNewsOpen(false);
    const normDir = dir === null ? null : tabDir(server, dir);
    if (session || channelId) setShared(undefined);
    if (session) takeSession(`${server}/${session}`);
    setLayout((l) => {
      if (!l) return l;
      const next = openTab(l, server, normDir, session, channelId ? { channelId } : undefined);
      return normDir === null && session && !next.show.term ? { ...next, show: { ...next.show, term: true } } : next;
    });
    // The assistant's folder isn't a project: opening the assistant (its pinned row, a notification, ⌘K) gives it a
    // tab but never makes it a recent project. blimpd always names it exactly "assistant", so the name alone is enough
    // (the session list may not have arrived yet).
    const assistant = session === "assistant" || (!!session && links.get(server)?.sessions?.find((s) => s.name === session)?.assistant === true);
    if (normDir && !assistant) void rememberProject(server, normDir);
  };

  // ⌘K in another window picked a session in a folder this window has a tab for.
  const openRef = useRef(open);
  openRef.current = open;
  const pickChannelRef = useRef((_server: string, _wsDir: string, _channelId: string, _opts?: { localOnly?: boolean }) => {});
  useEffect(() => {
    let off = () => {};
    void onSelectSession((p) => {
      if (!p.server) return;
      const action = resolveSelectSessionAction(links.get(p.server), { ...p, server: p.server });
      if (action.kind === "channel") {
        return pickChannelRef.current(action.server, action.wsDir, action.channelId, { localOnly: true });
      }
      openRef.current(action.server, action.dir, action.session, action.channelId);
    }).then((f) => (off = f));
    return () => off();
  }, []);

  // Opens a folder in a tab (or brings its tab forward).
  const openProject = async (l: ServerLink, d: string) => {
    setDialog(null);
    setNewsOpen(false);
    let canonical = d;
    try {
      const listing = await l.api!.fsList(d);
      canonical = listing.real ?? d;
    } catch (e) {
      return setNotice(`Couldn't open ${tildify(d, l.home)}: ${errorText(e)}`);
    }
    open(l.key, tabDir(l.key, canonical));
  };

  const newWindow = (p: Place = { server: link?.key }) => void openWindow(p);

  // A session dragged here from another window, let go at (x, y): into its folder's tab, at that
  // point once the tab is in front (the pane places it after the render that shows the tab).
  const dropped = useRef<{ server: string; dir: string | null; name: string; x: number; y: number } | null>(null);
  const onDrop = useRef((_: Place, __: number, ___: number) => {});
  onDrop.current = (p, x, y) => {
    if (!p.server || !p.session) return;
    const dir = tabDir(p.server, p.dir);
    dropped.current = { server: p.server, dir, name: p.session, x, y };
    setLayout((l) => l && openTab(l, p.server!, dir, undefined, l.tabs[l.active]?.owned !== undefined ? { scoped: true } : undefined));
    rerender();
  };
  useEffect(() => {
    let off = () => {};
    void onDropSession((p, x, y) => onDrop.current(p, x, y)).then((f) => (off = f));
    return () => off();
  }, []);
  // A session dragged in another window, over this one: drawn here, and where it would land.
  const [hover, setHover] = useState<Hover | null>(null);
  useEffect(() => {
    let off = () => {};
    void onDragHover(setHover).then((f) => (off = f));
    return () => off();
  }, []);
  useEffect(() => {
    const d = dropped.current;
    const l = d && links.get(d.server);
    const r = d && l ? d.dir : null;
    if (!d || !l || !r) return;
    dropped.current = null;
    actions.get(wbKey(l, r))?.current.dropIn(d.name, d.x, d.y);
  });

  // Settings' Codex sign-in: a session in the front workspace if it's on the server, else an open workspace
  // on that server, else the server's home folder (~) workspace.
  const pendingKind = useRef<{ server: string; kind: string } | null>(null);
  const startKind = (l: ServerLink, kind: string) => {
    setDialog(null);
    setSettingsAt(undefined);
    pendingKind.current = { server: l.key, kind };
    if (front?.server !== l.key || !front.dir) {
      const existing = layout?.tabs.slice(1).find((t) => t.server === l.key && t.dir);
      const targetDir = existing?.dir ?? (l.home || null);
      if (targetDir) open(l.key, tabDir(l.key, targetDir));
    }
    rerender();
  };
  useEffect(() => {
    const k = pendingKind.current;
    const l = k && links.get(k.server);
    const r = l && front?.server === k.server ? rootOf(front) : null;
    const a = l && r ? actions.get(wbKey(l, r)) : undefined;
    if (!k || !a || a.current === noActions) return;
    pendingKind.current = null;
    a.current.startKind(k.kind);
  });

  // ⌘K / Home / Assistant: jump to a session's parent workspace, channel, and live thread (or channel feed for coordinators, Home for Assistant).
  const pickSession = async (l: ServerLink, name: string) => {
    setDialog(null);
    const target = resolveSessionOpenTarget(l, name);
    if (!target || !layout) return;
    if (!target.openChannelOnly && elsewhere.has(`${l.key}/${name}`) && (await focusSession({ server: l.key, dir: target.wsDir, session: name }))) return;
    const targetDir = tabDir(l.key, target.dir);
    if (!target.assistant) {
      const here = layout.tabs.some((t) => t.server === l.key && sameDir(t.dir, targetDir));
      if (!here && (await focusProject({ server: l.key, dir: target.wsDir, session: name }))) return;
    }
    if (target.openChannelOnly) {
      void pickChannel(l.key, target.wsDir, target.channelId ?? GENERAL_CHANNEL_ID, { localOnly: true });
      return;
    }
    open(l.key, targetDir, name, target.channelId);
  };
  pickSessionRef.current = (l, name) => void pickSession(l, name);

  // Resolve external links only against known sessions, never a supplied host, path or command.
  const [pendingLink, setPendingLink] = useState<ReturnType<typeof parseSessionLink>>(null);
  useEffect(() => {
    const listener = onSessionLink((url) => setPendingLink(parseSessionLink(url)));
    return () => void listener.then((off) => off());
  }, []);
  const linkedServer = pendingLink && links.get(pendingLink.server);
  useEffect(() => {
    if (!pendingLink || !servers || linkedServer?.status === "connecting") return;
    // On startup the saved server list can arrive a render before its links.
    if (!linkedServer && servers.some((s) => serverKey(s) === pendingLink.server)) return;
    setPendingLink(null);
    if (linkedServer?.status === "connected" && linkedServer.sessions?.some((s) => s.name === pendingLink.session)) {
      pickSessionRef.current(linkedServer, pendingLink.session);
    } else setNotice("This session is unavailable on your connected servers.");
  }, [pendingLink, servers, linkedServer, linkedServer?.status]);

  const pickChannel = async (
    server: string,
    wsDir: string,
    channelId: string,
    opts?: { localOnly?: boolean },
  ) => {
    setDialog(null);
    setNewsOpen(false);
    const dir = tabDir(server, wsDir);
    if (!opts?.localOnly && dir && layout) {
      const here = layout.tabs.some((t) => t.server === server && sameDir(t.dir, dir));
      if (!here && (await focusProject({ server, dir, channelId }))) return;
    }
    if (!mountedRef.current) return;
    if (dir) void rememberProject(server, dir);
    setShared(undefined);
    setLayout((l) => {
      if (!l) return l;
      const next = openTab(l, server, dir);
      return dir ? selectChannel(next, next.active, channelId) : next;
    });
  };
  pickChannelRef.current = (server, wsDir, channelId, opts) => void pickChannel(server, wsDir, channelId, opts);

  const pickArchived = (l: ServerLink, wsDir: string, channelId: string, sessionId: string, harness: Harness) => {
    setDialog(null);
    setNewsOpen(false);
    const dir = tabDir(l.key, wsDir);
    if (!dir) return;
    void rememberProject(l.key, dir);
    setShared(undefined);
    setLayout((cur) => {
      if (!cur) return cur;
      const next = openTab(cur, l.key, dir);
      return openThread(next, next.active, { kind: "archived", sessionId, harness }, channelId);
    });
  };

  const toggle = (k: keyof Show) => setLayout((l) => {
    if (!l) return l;
    const show = { ...l.show, [k]: !l.show[k] };
    // Keep a work surface visible.
    if (k === "editor" && !show.editor) show.term = true;
    if (k === "term" && !show.term) show.editor = true;
    return { ...l, show };
  });

  // Kept and saved; serversNow too, so a second change before the next render builds on this one.
  const keep = (next: Server[]) => {
    serversNow.current = next;
    setServers(next);
    void saveServers(next);
  };

  const openServer = () => setDialog("add");
  const addServer = (s: Server) => {
    setDialog(null);
    const cur = serversNow.current;
    if (cur?.some((x) => serverKey(x) === serverKey(s))) return;
    keep([...(cur ?? []), s]);
    setLayout((l) => (l ? openTab(l, serverKey(s), null) : newLayout(serverKey(s))));
  };

  // The name only: the key, the tunnel, the tabs and the recent folders stay as they are.
  const renameServer = (l: ServerLink, name: string) =>
    keep(
      (serversNow.current ?? []).map((s) => {
        if (serverKey(s) !== l.key) return s;
        const renamed: Server = { ...s, name };
        if (!name) delete renamed.name;
        return renamed;
      }),
    );

  const removeServer = (l: ServerLink) => keep((serversNow.current ?? []).filter((s) => serverKey(s) !== l.key));

  // Every command (lib/commands.ts) runs here, from its key or (on the Mac) its menu item. The
  // actions are this render's; the runner and its memory of the last run stay.
  const actionFor = useRef<(id: string) => Action | undefined>(() => undefined);
  const run = useRef(runner((id) => actionFor.current(id))).current;

  // The keys. Registered once; the ref always points at this render's handler.
  const onKey = useRef<(e: KeyboardEvent) => void>(() => {});
  // When ⌘K was the last key pressed in the editor: the next one, while Monaco still waits for it
  // (inChord), finishes Monaco's chord.
  const chordAt = useRef<number | null>(null);
  onKey.current = (e) => {
    // ⌘ or ⇧ going down between the chord's two keys doesn't end it.
    if (["Meta", "Shift", "Alt", "Control"].includes(e.key)) return;
    const chord = inChord(Date.now(), chordAt.current);
    chordAt.current = null;
    const inEditor = !!(e.target as Element | null)?.closest?.(".monaco-editor");
    const id = commandForKey(e);
    // Inside Monaco, ⌘K starts its chords (⌘K ⌘0 folds all, as in VS Code), and the chord's
    // second key is Monaco's too, even one that is also an app command.
    if (inEditor && chord) return;
    if (e.metaKey && !e.shiftKey && !e.altKey && !e.ctrlKey && e.key.toLowerCase() === "f" && !inEditor && !dialog && front?.dir && !front.activeThread && !front.browserMode) {
      const filter = document.querySelector<HTMLInputElement>(".wb:not([hidden]) .ch-search");
      if (filter?.offsetWidth) {
        e.preventDefault();
        filter.select();
      }
      return;
    }
    if (!id) return;
    if (inEditor && id === "palette") return void (chordAt.current = Date.now());
    if (run(id, "key")) e.preventDefault();
  };
  useEffect(() => {
    // Capture phase, so the shortcuts work while the terminal or an input has focus.
    const h = (e: KeyboardEvent) => onKey.current(e);
    // Monaco leaves the chord when the window loses focus, so the app does too.
    const blur = () => (chordAt.current = null);
    window.addEventListener("keydown", h, true);
    window.addEventListener("blur", blur);
    return () => {
      window.removeEventListener("keydown", h, true);
      window.removeEventListener("blur", blur);
    };
  }, []);

  const wbKey = (l: ServerLink, r: string) => `${l.id}\n${r}`;
  const newBrowserTab = () => frontKey && pageOpeners.get(frontKey)?.current();

  // ---- files dragged in from Finder ----
  // Conversations take attachments, terminals take uploaded paths, and tree rows
  // take files in their folder. Highlight the destination before the drop.
  const frontKey = link && root ? wbKey(link, root) : null;
  const dropAt = useRef((_x: number, _y: number, _items: Item[] | null) => {});
  dropAt.current = (x, y, items) => {
    const el = document.elementFromPoint(x, y);
    const wb = el?.closest(".wb:not([hidden])");
    let lit: Element | null = null;
    let go = () => {};
    if (el && wb) {
      const conversation = el.closest(".thread-shell, .ch-view, .home-assistant-shell");
      if (conversation) {
        const target = conversation.querySelector(".ch-composer") ?? conversation;
        const receive = fileDropTargets.get(target);
        if (receive) {
          lit = target;
          go = () => items && receive(items);
        } else if (items) {
          setNotice("This conversation can’t take files right now.");
        }
      } else if (frontKey && !(sharedFront && el.closest(".wb-center"))) {
        const row = el.closest<HTMLElement>(".wb-tree [data-path]");
        const tree = wb.querySelector(".tree");
        const dir = row ? (row.dataset.kind === "dir" ? row.dataset.path! : parentDir(row.dataset.path!)) : null;
        lit = (dir && wb.querySelector(`.wb-tree [data-kind="dir"][data-path="${CSS.escape(dir)}"]`)) || tree;
        go = () => items && fileDrops.get(frontKey)?.current(dir, items);
      }
    }
    for (const e of document.querySelectorAll(".drop-over")) if (e !== lit) e.classList.remove("drop-over");
    if (items) {
      lit?.classList.remove("drop-over");
      go();
    } else lit?.classList.add("drop-over");
  };
  useEffect(() => {
    const clear = () => document.querySelectorAll(".drop-over").forEach((e) => e.classList.remove("drop-over"));
    if (inTauri()) {
      // The Mac app: Tauri's own drag-drop event, with the files' paths (Rust may then read them).
      let off = () => {};
      // A picture dragged from a web page or Photos hands over no file, only its data, which Tauri
      // doesn't pass on: nothing is lit for it, and letting go says how to get it in instead. So
      // does any other drag that isn't files (text, a link), so the words don't assume a picture.
      let files = true;
      const mac = /Mac/.test(navigator.userAgent);
      // The web view's frame height in points, for dropPoint (lib/transfers.ts): it reaches up under
      // the title bar, by more than innerHeight. Asked when the window opens and after each resize
      // (full screen drops the title bar), so a drag's events need no call of their own; one call at
      // a time, then one more if the size changed meanwhile. Until it's known: innerHeight.
      let frameH = 0;
      let asking = false;
      let again = false;
      let measure = () => {};
      void import("@tauri-apps/api/webview").then(({ getCurrentWebview }) => {
        const view = getCurrentWebview();
        measure = () => {
          if (asking) return void (again = true);
          asking = true;
          view
            .size()
            .then((s) => (frameH = s.height / devicePixelRatio))
            .catch(() => {})
            .finally(() => {
              asking = false;
              if (!again) return;
              again = false;
              measure();
            });
        };
        if (mac) measure();
        return view
          .onDragDropEvent((e) => {
            const p = e.payload;
            if (p.type === "leave") return clear();
            if (p.type === "enter") files = p.paths.length > 0;
            if (p.type === "drop" && !p.paths.length) {
              clear();
              return setNotice("Only files can be dropped here. A picture from a web page or Photos: save it as a file first.");
            }
            // Finder may supply paths only when the mouse is released.
            if (!files && p.type !== "drop") return;
            const viewH = innerHeight;
            const { x, y } = dropPoint(p.position, { mac, dpr: devicePixelRatio, frameH: frameH || viewH, viewH });
            dropAt.current(x, y, p.type === "drop" ? p.paths.map((path) => ({ name: baseName(path), local: path })) : null);
          })
          .then((f) => (off = f));
      });
      const resized = () => mac && measure();
      window.addEventListener("resize", resized);
      return () => {
        off();
        window.removeEventListener("resize", resized);
      };
    }
    // A browser: HTML drag and drop, with File objects.
    const files = (e: DragEvent) => !!e.dataTransfer?.types.includes("Files");
    const over = (e: DragEvent) => {
      if (!files(e)) return;
      e.preventDefault();
      dropAt.current(e.clientX, e.clientY, null);
    };
    const leave = (e: DragEvent) => !e.relatedTarget && clear();
    const drop = (e: DragEvent) => {
      if (!files(e)) return;
      // The browser composer handles direct drops itself, including in standalone chat.
      if (e.defaultPrevented) return clear();
      e.preventDefault();
      dropAt.current(e.clientX, e.clientY, [...e.dataTransfer!.files].map((file) => ({ name: file.name, file })));
    };
    window.addEventListener("dragover", over);
    window.addEventListener("dragleave", leave);
    window.addEventListener("drop", drop);
    return () => {
      window.removeEventListener("dragover", over);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("drop", drop);
    };
  }, []);
  const frontActions = link && root && !sharedFront ? refFor(actions, wbKey(link, root), noActions) : null;
  const frontPages = !!root && !!link?.browserTabs.some((b) => b.folder === root);
  const setTabBrowserMode = (key: string, open: boolean) =>
    setLayout((l) => {
      if (!l) return l;
      const idx = l.tabs.findIndex((y) => tabKey(y) === key);
      return idx > 0 ? setBrowserMode(l, idx, open) : l;
    });
  const toggleFrontBrowser = () => {
    if (!front || front.dir === null || !frontKey) return;
    if (front.browserMode) setLayout((l) => l && setBrowserMode(l, l.active, false));
    else if (frontPages) setLayout((l) => l && setBrowserMode(l, l.active, true));
    else newBrowserTab();
  };

  // What each command does in this window now, whether it's on, and (for the panels) whether it's
  // checked. A command missing here isn't offered in this window.
  actionFor.current = (id) => {
    const wsMatch = /^workspace-([1-9])$/.exec(id);
    if (wsMatch) {
      const idx = Number(wsMatch[1]) - 1;
      return {
        run: () => {
          setNewsOpen(false);
          setLayout((l) => l && selectWorkspaceAt(l, idx));
        },
        enabled: !!layout && idx < layout.tabs.length,
      };
    }
    const each = /^(server|recent):(\d+)$/.exec(id);
    if (each) {
      const n = Number(each[2]);
      const s = each[1] === "server" ? servers?.[n] : undefined;
      if (s) return { run: () => open(serverKey(s), null) };
      // The front tab's server's recent folders, as Welcome lists them (it keeps ten at most). A
      // click opens the folder the menu showed, not the n-th in the list now. On while the server
      // reconnects (the menu isn't redrawn for that), and says so then.
      if (each[1] === "recent" && link && n < 10)
        return {
          run: () => {
            const m = menuRecent.current;
            const l = links.get(m.server);
            const dir = m.dirs[n];
            if (!l || !dir) return;
            if (l.status !== "connected") return setNotice(`${l.name} isn't connected yet.`);
            void openProject(l, dir);
          },
        };
      return undefined;
    }
    const show = layout?.show;
    const tabs = layout?.tabs.length ?? 0;
    const all: Record<string, Action | undefined> = {
      settings: { run: (from) => setDialog((d) => (from === "key" && d === "settings" ? null : "settings")) },
      "check-updates": canUpdate() ? { run: () => checkUpdates.current() } : undefined,
      // No server saved: nothing to jump to, and the Add server form has no room for it.
      palette: { run: () => setDialog((d) => (d === "palette" ? null : "palette")), enabled: !!servers?.length },
      "new-claude": {
        run: () => {
          setLayout((l) => (l ? setBrowserMode(l, l.active, false) : l));
          frontActions?.current.newClaude();
        },
        enabled: !!frontActions,
      },
      "new-shell": {
        run: () => {
          setLayout((l) => (l ? setBrowserMode(l, l.active, false) : l));
          frontActions?.current.startKind("shell");
        },
        enabled: !!frontActions,
      },
      "new-browser-tab": { run: () => newBrowserTab(), enabled: !!frontKey },
      "new-window": { run: () => newWindow() },
      "open-folder": { run: () => setDialog("open"), enabled: connected.length > 0, off: () => setNotice("No server is connected yet.") },
      "close-project": { run: () => setLayout((l) => l && closeTab(l, l.active)), enabled: !!layout && layout.active > 0 },
      "toggle-files": { run: () => toggle("files"), checked: show?.files },
      "toggle-editor": { run: () => toggle("editor"), checked: show?.editor },
      "toggle-terminal": { run: () => toggle("term"), checked: show?.term },
      // On only for a focused split whose session can be shown as chat.
      "toggle-view": { run: () => frontActions?.current.toggleView(), enabled: !front?.browserMode && !!frontActions?.current.canToggleView() },
      "back-to-channel": { run: () => setLayout((l) => l && backToChannel(l, l.active)), enabled: !sharedFront && !front?.browserMode && !!front?.activeThread },
      "toggle-sessions": { run: () => toggle("sessions"), checked: show?.sessions },
      "toggle-browsers": { run: () => toggleFrontBrowser(), enabled: !!frontKey, checked: !!front?.browserMode },
      "text-bigger": { run: () => void changeSettings(textSize(getSettings(), 1)) },
      "text-smaller": { run: () => void changeSettings(textSize(getSettings(), -1)) },
      "text-reset": { run: () => void changeSettings(textSize(getSettings(), 0)) },
      // No server saved yet: the window is the Add server form already.
      "add-server": { run: () => (servers?.length ? openServer() : document.querySelector<HTMLInputElement>(".welcome .addserver input")?.focus()) },
      "manage-servers": { run: () => setDialog("manage"), enabled: !!servers?.length },
      reconnect: link ? { run: () => link.retryNow() } : undefined,
      "update-server": canUpdate() && link ? { run: () => void updateLink(link, setNotice), enabled: blimpdBehind(link) } : undefined,
      usage: { run: () => setDialog("usage"), enabled: link?.status === "connected" },
      "prev-tab": { run: () => { setNewsOpen(false); setLayout((l) => l && stepTab(l, -1)); }, enabled: tabs > 1 },
      "next-tab": { run: () => { setNewsOpen(false); setLayout((l) => l && stepTab(l, 1)); }, enabled: tabs > 1 },
      home: {
        run: () => {
          setNewsOpen(false);
          setLayout((l) =>
            l ? (!newsOpen && l.active === 0 && l.tabs[0]?.activeThread ? backToChannel(l, 0) : { ...l, active: 0 }) : l,
          );
        },
      },
      shortcuts: { run: () => setDialog("shortcuts") },
      help: { run: () => openWebLink(`${REPO}#readme`) },
      report: { run: () => openWebLink(`${REPO}/issues/new`) },
      // close-window: Rust closes the window (the menu); not in a browser.
    };
    if (id in all) return all[id];
    if (!frontKey) return undefined;
    if (front?.browserMode) {
      if (id === "close-tab") return browserCommands.get(frontKey)?.current["close-tab"];
      if (id === "save") return { run: () => {}, enabled: false };
      if (id === "quick-open") {
        const qo = wbCommands.get(frontKey)?.current["quick-open"];
        if (!qo) return undefined;
        return {
          ...qo,
          run: (from) => {
            setLayout((l) => (l ? setBrowserMode(l, l.active, false) : l));
            requestAnimationFrame(() => qo.run(from));
          },
        };
      }
    }
    return wbCommands.get(frontKey)?.current[id];
  };

  // The Mac menu bar (lib/menu.ts). This window describes it while it has focus: about 100 ms
  // after a change, so a burst of changes is one call, and only when it differs from the last
  // one sent. Again on focus (another window had the menu) and after a click (a check item
  // ticks or unticks itself when clicked, whatever the page says).
  const menuSent = useRef("");
  const menuTimer = useRef(0);
  // The recent folders the menu was last sent with, and their server: what recent:<n> opens.
  const menuRecent = useRef<{ server: string; dirs: string[] }>({ server: "", dirs: [] });
  const describeMenu = useRef(async () => {});
  describeMenu.current = async () => {
    const list = servers ?? [];
    const dirs = link ? (await recentProjects(link.key)).map((r) => r.dir) : [];
    const spec = menuSpec({
      action: (id) => actionFor.current(id),
      servers: list.map((s) => ({ name: serverName(s, list), status: links.get(serverKey(s))?.status ?? "connecting" })),
      front: link ? list.findIndex((s) => serverKey(s) === link.key) : -1,
      recent: dirs.map((d) => tildify(d, link!.home)),
    });
    const json = JSON.stringify(spec);
    if (json === menuSent.current) return;
    menuSent.current = json;
    menuRecent.current = { server: link?.key ?? "", dirs };
    setMenu(spec);
  };
  const menuSoon = useRef((fresh: boolean) => {
    if (!inTauri() || !document.hasFocus()) return;
    if (fresh) menuSent.current = "";
    if (menuTimer.current) return;
    menuTimer.current = window.setTimeout(() => {
      menuTimer.current = 0;
      void describeMenu.current();
    }, 100);
  }).current;
  useEffect(() => menuSoon(false));
  useEffect(() => {
    const focus = () => menuSoon(true);
    window.addEventListener("focus", focus);
    let off = () => {};
    void onMenu((id) => {
      run(id, "menu");
      menuSoon(true);
    }).then((f) => (off = f));
    return () => {
      window.removeEventListener("focus", focus);
      clearTimeout(menuTimer.current);
      menuTimer.current = 0;
      off();
    };
  }, []);

  // If Home was viewing Assistant and that session ended on its connected server, return cleanly to Activity.
  const homeTabRef = layout?.tabs[0] ?? null;
  const homeTabLink = homeTabRef ? (links.get(homeTabRef.server) ?? null) : null;
  const homeAssistantName = homeTabRef?.activeThread?.kind === "live" ? homeTabRef.activeThread.name : null;
  const homeAssistantResolved =
    homeAssistantName && homeTabLink?.status === "connected" && homeTabLink.sessions
      ? homeTabLink.sessions.find((s) => s.name === homeAssistantName && s.assistant === true) ?? null
      : null;
  const homeAssistantEnded =
    !!homeAssistantName &&
    homeTabLink?.status === "connected" &&
    homeTabLink.sessions !== null &&
    !homeAssistantResolved;
  useEffect(() => {
    if (!homeAssistantEnded) return;
    setLayout((l) => (l ? backToChannel(l, 0) : l));
  }, [homeAssistantEnded]);

  if (!servers) return <div className="app" />;
  if (!servers.length)
    return (
      <div className="app">
        <AddServerDialog known={[]} onAdd={addServer} />
        {dialog === "shortcuts" && <ShortcutsDialog onClose={() => setDialog(null)} />}
        {/* With no server, its Models and Assistant sections say to connect one first. */}
        {dialog === "settings" && (
          <SettingsDialog
            urbyStatus={urby?.status}
            accounts={Accounts && <Accounts key={urby?.key}/>}
            links={[]}
            onCodexSignIn={() => {}}
            onClose={() => {
              setDialog(null);
              setSettingsAt(undefined);
            }}
          />
        )}
      </div>
    );
  if (!layout || !link) return <div className="app" />;

  const homeTabState = layout.tabs[0];
  const homeLink = links.get(homeTabState.server)!;
  const activeAssistant = homeAssistantResolved ? { link: homeLink, session: homeAssistantResolved } : null;
  const homeWorkspaces = buildHomeWorkspaces({
    servers: linkList,
    tabs: layout.tabs,
    activityByServer,
    serverFilter: homeServerFilter,
  });
  const selectHomeWorkspace = (ws: HomeWorkspaceSummary) => {
    if (ws.openTabIndex !== null) {
      setLayout((l) => l && selectWorkspaceAt(l, ws.openTabIndex!));
      return;
    }
    const srv = links.get(ws.server);
    if (srv?.status === "connected" && srv.api) {
      void openProject(srv, ws.dir);
    } else {
      open(ws.server, tabDir(ws.server, ws.dir));
    }
  };
  const openAssistantPath = (p: string, line?: number, col?: number) => {
    const srvKey = activeAssistant?.link.key ?? homeLink.key;
    const normP = normalizeDir(p) || p;
    let bestIdx = -1;
    let bestLen = -1;
    layout.tabs.forEach((t, idx) => {
      if (idx === 0 || t.server !== srvKey || !t.dir) return;
      const normT = normalizeDir(t.dir) || t.dir;
      const prefix = normT === "/" ? "/" : normT + "/";
      if (normP === normT || normP.startsWith(prefix)) {
        if (normT.length > bestLen) {
          bestLen = normT.length;
          bestIdx = idx;
        }
      }
    });
    if (bestIdx > 0) {
      const targetTab = layout.tabs[bestIdx];
      const srv = links.get(targetTab.server);
      if (srv && targetTab.dir) {
        setLayout((l) => (l ? setBrowserMode(selectWorkspaceAt(l, bestIdx), bestIdx, false) : l));
        openers.get(wbKey(srv, targetTab.dir))?.current(p, line, col);
        return;
      }
    }
    setNotice(`Open a workspace containing ${tildify(p, homeLink.home)} to view this file.`);
  };
  const show = layout.show;
  const select = (i: number) => {
    setNewsOpen(false);
    setLayout((l) => {
      if (!l) return l;
      if (!newsOpen && i === 0 && l.active === 0 && l.tabs[0]?.activeThread) return backToChannel(l, 0);
      if (!newsOpen && i === l.active && l.tabs[i]?.browserMode) return setBrowserMode(l, i, false);
      return selectWorkspaceAt(l, i);
    });
  };
  const close = (i: number) => setLayout((l) => l && closeTab(l, i));
  const locations: Locations = { links, bindings, discussions: attached, folders: layout.tabs.flatMap(t => {
    const server = links.get(t.server);
    return t.dir && server ? [folderOf(server, t.dir)] : [];
  }) };
  const inspectSettings = (key: string, channel?: string) => {
    setInspect({ key, channel });
    setDialog("settings");
  };
  const focusedSession = !sharedFront && front?.activeThread?.kind === "live" ? front.activeThread.name : undefined;

  // Where a drag from another window would land here: in the front tab when it's that session's
  // folder (the pane shows which half of which split); else the whole window, as a drop does.
  const hoverHere = (t: Tab) => !!hover?.p.server && t === layout.tabs[layout.active] && hover.p.server === t.server && tabDir(hover.p.server, hover.p.dir) === t.dir;
  const hoverWindow = !!hover && !hoverHere(layout.tabs[layout.active]);

  return (
    <div className={"app app-shell" + (hoverWindow ? " drop-window" : "")}>
      <WorkspaceRail
        links={links}
        linkList={linkList}
        tabs={layout.tabs}
        active={layout.active}
        connectedCount={connected.length}
        onSelect={select}
        onReorder={(from, to) => setLayout((l) => l && moveTab(l, from, to))}
        onClose={close}
        onWorkspaceSettings={i => inspectSettings(tabKey(layout.tabs[i]))}
        onCollaborate={Collaboration && (i => {
          setNewsOpen(false);
          setConfiguring({ key: tabKey(layout.tabs[i]) });
          setLayout(l => l && setBrowserMode(selectWorkspaceAt(l, i), i, false));
        })}
        onAddFolder={() => setDialog("open")}
        onOpenNews={() => setNewsOpen((v) => !v)}
        newsActive={newsOpen}
        newsUnseen={link.newsUnseen}
        onOpenUsage={() => setDialog("usage")}
        onManageServers={() => setDialog("manage")}
        onOpenSettings={() => setDialog("settings")}
      />
      <div className="app-main">
        <UpdateBars links={linkList} onNotice={setNotice} check={checkUpdates} />
        {link.status !== "connected" && (
          <div className="conn-bar" role="status">
            <span className={"conn conn-" + link.status} title={link.error}>
              {link.status !== "offline" && (
                <>
                  <img className="conn-mark brand-mark brand-mark-dark" src={blimpSilver} alt="" />
                  <img className="conn-mark brand-mark brand-mark-light" src={blimpInk} alt="" />
                </>
              )}
              {link.name}: {link.status === "offline" ? "offline" : "connecting…"}
            </span>
            {link.status === "offline" && (
              <button type="button" className="ch-topbar-btn" onClick={() => link.retryNow()}>
                Reconnect
              </button>
            )}
          </div>
        )}

        {layout.tabs.map((t, i) => {
          const l = links.get(t.server);
          const isFront = !newsOpen && i === layout.active;

          if (i === 0) {
            if (!l) return null;
            return (
              <div key={tabKey(t)} className="wb wb-home" hidden={!isFront}>
                {show.sessions && (
                  <ChannelSidebar
                    mode="home"
                    links={linkList}
                    homeLink={l}
                    activeView={activeAssistant ? "assistant" : "activity"}
                    workspaces={homeWorkspaces}
                    onSelectServer={(srv) => open(srv.key, null)}
                    onAddServer={openServer}
                    onManageServers={() => setDialog("manage")}
                    onSelectActivity={() => setLayout((cur) => (cur ? backToChannel(cur, 0) : cur))}
                    onSelectWorkspace={selectHomeWorkspace}
                    onPickSession={(srv, name) => void pickSession(srv, name)}
                    onOpenFolder={() => setDialog("open")}
                    onNewWindow={() => newWindow()}
                    onShortcuts={() => setDialog("shortcuts")}
                  />
                )}
                <HomeView
                  links={linkList}
                  homeLink={l}
                  tabs={layout.tabs}
                  shown={isFront}
                  activeAssistant={activeAssistant}
                  activityByServer={activityByServer}
                  serverFilter={homeServerFilter}
                  onServerFilter={setHomeServerFilter}
                  onBackToActivity={() => setLayout((cur) => (cur ? backToChannel(cur, 0) : cur))}
                  onRefreshActivity={refreshAllActivity}
                  onPickSession={(srv, name) => void pickSession(srv, name)}
                  onPickChannel={(srv, ws, ch) => void pickChannel(srv.key, ws, ch)}
                  onPickArchived={pickArchived}
                  onOpenFolder={() => setDialog("open")}
                  onRemoveServer={removeServer}
                  onOpenPath={openAssistantPath}
                  onOpenUrl={(u) => openWebLink(u)}
                  onNotice={setNotice}
                />
              </div>
            );
          }

          const r = rootOf(t);
          if (!l || !r) {
            if (!isFront) return null;
            return (
              <div key={tabKey(t)} className="wb">
                <div className="wb-connecting" />
              </div>
            );
          }
          const key = wbKey(l, r);
          const opener = refFor(openers, key, () => {});
          const pk = projectKey(t.server, r);

          const wsConvs = convsByWorkspace[pk] ?? [];
          const wsLoadingConvs = !!loadingConvsByWorkspace[pk];
          const activeChannelId = t.channelId ?? GENERAL_CHANNEL_ID;
          const folder = folderOf(l, r);
          const route = privateRoute(locations, folder, activeChannelId);
          const redirect = folderKey(route.next) !== folderKey(folder);
          const nextName = route.target?.name ?? route.next.name;
          const locationLabel = [
            (t.activeThread ? "Current session" : "Private history") + " on " + l.name,
            "New sessions on " + nextName,
            route.binding && "#" + route.binding.channel.name + " from " + route.home.name,
            route.blocked,
          ].filter(Boolean).join(". ");
          const missing = !channelsForWorkspace(l.channels, r).some(c => c.id === activeChannelId &&
            (!route.binding || c.createdAt === route.binding.local.createdAt));
          const browserMode = !!t.browserMode;
          const tabPageCount = l.browserTabs.filter((b) => b.folder === r).length;
          const tabGlobe =
            tabPageCount === 0
              ? "New browser tab (⌘T)"
              : `Open Browser — ${tabPageCount} ${tabPageCount === 1 ? "tab" : "tabs"} (⇧⌘B)`;
          const compactWorkbenchToggles = (
            <div className="layout-toggles">
              <LayoutToggle
                label="Channels"
                keys="⌘⌥B"
                on={show.sessions}
                onClick={() => toggle("sessions")}
                pane={<rect x="1.5" y="2.5" width="4" height="11" rx="1" />}
              />
              <LayoutToggle
                label="Files"
                keys="⌘B"
                on={show.files}
                onClick={() => toggle("files")}
                pane={<rect x="9.5" y="2.5" width="5" height="11" rx="1.5" />}
              />
              <LayoutToggle
                label="Editor"
                keys="⌥⌘J"
                on={show.editor}
                onClick={() => toggle("editor")}
                pane={<rect x="6" y="2.5" width="5" height="11" rx="1" />}
              />
              <button
                type="button"
                className={"icon-button small globe-btn" + (tabPageCount > 0 ? " has-pages" : "")}
                title={tabGlobe}
                aria-label={tabGlobe}
                onClick={() => (tabPageCount > 0 ? setTabBrowserMode(tabKey(t), true) : pageOpeners.get(key)?.current())}
              >
                <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden fill="none" stroke="currentColor">
                  <circle cx="8" cy="8" r="5.5" />
                  <path d="M2.5 8h11M8 2.5c-2 2-2 9 0 11M8 2.5c2 2 2 9 0 11" />
                </svg>
                {tabPageCount > 0 && (
                  <span className="globe-badge" aria-hidden>
                    {tabPageCount}
                  </span>
                )}
              </button>
            </div>
          );

          const workspaceKey = tabKey(t);
          const showShared = shared?.key === workspaceKey;
          const bound = attached[workspaceKey];
          const discussion = (id: string) => bound?.find(row => row.local === id);
          const privateDiscussion = discussion(activeChannelId);
          const selectDiscussion = (channel: string, thread?: ThreadRef) => setShared({ key: workspaceKey, channel, thread });
          const openPrivate = (id: string) => {
            setShared(undefined);
            setLayout(x => {
              const idx = x ? x.tabs.findIndex(y => tabKey(y) === workspaceKey) : -1;
              return x && idx >= 0 ? selectChannel(x, idx, id) : x;
            });
          };
          const tabActions = refFor(actions, key, noActions);
          return (
            <Fragment key={key}>
              <Workbench
                link={l}
                root={r}
                front={isFront && !browserMode}
                showFiles={show.files}
                showEditor={show.editor}
                onShowEditor={() => setLayout((cur) => cur && { ...cur, show: { ...cur.show, editor: true } })}
                showTerm={show.term}
                opener={opener}
                onDrop={refFor(fileDrops, key, () => {})}
                commands={refFor(wbCommands, key, {})}
                onCommands={() => menuSoon(false)}
                pane={tabActions}
                onShowFiles={() => setLayout((cur) => cur && { ...cur, show: { ...cur.show, files: true } })}
                onNotice={setNotice}
                sidebar={
                  show.sessions ? (
                    <ChannelSidebar
                      mode="workspace"
                      inactive={showShared}
                      discussion={showShared ? shared.channel : undefined}
                      attached={bound}
                      locations={locations}
                      onRunSettings={ch => inspectSettings(workspaceKey, ch.id)}
                      onRemote={(b, session) => {
                        setShared(undefined);
                        if (session) open(b.target.server, b.target.dir, session, b.local.id);
                        else void pickChannel(b.target.server, b.target.dir, b.local.id, { localOnly: true });
                      }}
                      onChannelSettings={Collaboration && (target => setConfiguring({ key: workspaceKey, target }))}
                      link={l}
                      dir={r}
                      multiServer={linkList.length > 1}
                      activeChannelId={activeChannelId}
                      activeThread={t.activeThread}
                      conversations={wsConvs}
                      onSelectChannel={id => {
                        const row = discussion(id);
                        if (row) selectDiscussion(row.channel);
                        else openPrivate(id);
                      }}
                      onOpenThread={(ref, channelId) => {
                        setShared(undefined);
                        if (ref.kind === "live") takeSession(`${t.server}/${ref.name}`);
                        setLayout((x) => {
                          const idx = x ? x.tabs.findIndex((y) => tabKey(y) === tabKey(t)) : -1;
                          return x && idx >= 0 ? openThread(x, idx, ref, channelId) : x;
                        });
                      }}
                      onRefreshConvs={() => refreshConvs(l, r)}
                      onNewSessionInChannel={(channelId) => {
                        setShared(undefined);
                        tabActions.current.newSessionInChannel(channelId);
                      }}
                      onArchiveSession={(session) => tabActions.current.archiveSession(session)}
                      onTogglePinSession={(session) => tabActions.current.togglePinSession(session)}
                      onMoveSessionToChannel={(session, channelId) =>
                        tabActions.current.moveSessionToChannel(session, channelId)
                      }
                      onNotice={setNotice}
                    />
                  ) : null
                }
                center={<>
                  {privateDiscussion && !showShared && <div className="mp-audience">
                    <span>Only you · {l.name}</span>
                    <button onClick={() => selectDiscussion(privateDiscussion.channel)}>Channel discussion</button>
                  </div>}
                  <WorkspaceCenter
                    routed={!!route.binding}
                    runGate={missing ? <div className="run-gate">Channel unavailable on {l.name}. Check access.</div> :
                      redirect ? <RunGate key={folderKey(route.next) + activeChannelId} loc={locations} folder={folder} id={activeChannelId}
                        open={(f,c) => void pickChannel(f.server, f.dir, c.id, { localOnly: true })}/> : undefined}
                    link={l}
                    dir={r}
                    channelId={activeChannelId}
                    activeThread={t.activeThread}
                    front={isFront && !browserMode && !showShared}
                    hidden={showShared}
                    conversations={wsConvs}
                    loadingConvs={wsLoadingConvs}
                    onRefreshConvs={() => refreshConvs(l, r)}
                    onSelectChannel={(channelId) =>
                      setLayout((x) => {
                        const idx = x ? x.tabs.findIndex((y) => tabKey(y) === tabKey(t)) : -1;
                        return x && idx >= 0 ? selectChannel(x, idx, channelId) : x;
                      })
                    }
                    onOpenThread={(ref, channelId, opts) => {
                      if (ref.kind === "live") takeSession(`${t.server}/${ref.name}`);
                      setLayout((x) => {
                        const idx = x ? x.tabs.findIndex((y) => tabKey(y) === tabKey(t)) : -1;
                        return x && idx >= 0 ? openThread(x, idx, ref, channelId, opts) : x;
                      });
                    }}
                    onBackToChannel={() =>
                      setLayout((x) => {
                        const idx = x ? x.tabs.findIndex((y) => tabKey(y) === tabKey(t)) : -1;
                        return x && idx >= 0 ? backToChannel(x, idx) : x;
                      })
                    }
                    onOpenPath={(p, line, col) => opener.current(p, line, col)}
                    onOpenPort={(p) => pageOpeners.get(key)?.current(p)}
                    onOpenUrl={(u) => pageOpeners.get(key)?.current(u)}
                    onModels={() => {
                      setSettingsAt("models");
                      setDialog("settings");
                    }}
                    onNotice={setNotice}
                    actions={tabActions}
                    workbenchControls={compactWorkbenchToggles}
                    serverControl={
                      <button type="button" className="run-location" title={locationLabel}
                        aria-label={locationLabel + ". Open workspace settings"} onClick={() => inspectSettings(workspaceKey, activeChannelId)}>
                        <Icon name="server" />
                        <span>{l.name}</span>
                        {redirect && <span className="run-next">New on {nextName}</span>}
                        <Icon name="chev" />
                      </button>
                    }
                  />
                  {Collaboration && <Collaboration key={urby?.key} workspaceKey={workspaceKey} channels={channelsForWorkspace(l.channels, r)}
                    active={showShared ? shared : undefined} front={isFront && !browserMode}
                    openAccounts={target => { setSettingsAt(target); setDialog("settings"); }}
                    select={selectDiscussion}
                    configuring={configuring?.key === workspaceKey} close={() => setConfiguring(undefined)}
                    target={configuring?.key === workspaceKey ? configuring.target : undefined}
                    openPrivate={openPrivate}
                    attach={rows => {
                      setAttached(prev => ({ ...prev, [workspaceKey]: rows }));
                      setShared(prev => prev?.key === workspaceKey && !rows.some(row => row.channel === prev.channel) ? undefined : prev);
                    }}
                    notice={setNotice} controls={compactWorkbenchToggles} />}
                </>}
              />
              <BrowserWorkspace
                link={l}
                root={r}
                workspaceName={workspaceDisplayName(r, l.home)}
                front={isFront}
                open={browserMode}
                pageOrder={t.pageOrder}
                onPageOrder={(o) =>
                  setLayout((x) => x && setPageOrder(x, x.tabs.findIndex((y) => tabKey(y) === tabKey(t)), o))
                }
                onOpen={() => setTabBrowserMode(tabKey(t), true)}
                onClose={() => setTabBrowserMode(tabKey(t), false)}
                pages={refFor(pageOpeners, key, () => {})}
                commands={refFor(browserCommands, key, {})}
                onCommands={() => menuSoon(false)}
                pane={tabActions}
                onNotice={setNotice}
              />
            </Fragment>
          );
        })}
        {newsOpen && (
          <div className="wb wb-news">
            <NewsView key={link.key} link={link} />
          </div>
        )}
        {/* Under every workbench: where the front tab is (its server, branch, sessions, jobs), then its server's limits and today's cost. */}
        <StatusBar
          link={link}
          folder={front?.dir ?? null}
          focused={focusedSession}
          onOpen={() => setDialog("usage")}
          onJump={() => {
            setNewsOpen(false);
            setLayout((l) => l && backToChannel({ ...l, active: 0 }, 0));
          }}
        />
      </div>

      {dialog === "palette" && (
        <Palette
          tabs={layout.tabs}
          links={linkList}
          onPickSession={(l, name) => void pickSession(l, name)}
          onPickWorkspace={(index) => {
            setDialog(null);
            setNewsOpen(false);
            setLayout((l) => l && selectWorkspaceAt(l, index));
          }}
          onPickChannel={(server, wsDir, channelId) => void pickChannel(server, wsDir, channelId)}
          onPickArchived={pickArchived}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === "open" && (
        <OpenFolderDialog
          links={connected}
          initial={link}
          onPick={(l, d) => void openProject(l, d)}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog === "add" && <AddServerDialog known={servers.map(serverKey)} onAdd={addServer} onClose={() => setDialog(null)} />}
      {dialog === "manage" && (
        <ManageServersDialog links={linkList} onRename={renameServer} onRemove={removeServer} onAdd={openServer} onNotice={setNotice} onClose={() => setDialog(null)} />
      )}
      {dialog === "shortcuts" && <ShortcutsDialog onClose={() => setDialog(null)} />}
      {dialog === "usage" && (
        <Suspense fallback={null}>
          <UsageDialog link={link} onClose={() => setDialog(null)} />
        </Suspense>
      )}
      {dialog === "settings" && (
        <SettingsDialog
          at={typeof settingsAt === "object" ? "accounts" : settingsAt}
          urbyStatus={urby?.status}
          accounts={Accounts && <Accounts key={urby?.key} target={typeof settingsAt === "object" ? settingsAt : undefined}/>}
          links={connected}
          overview={<RunOverview loc={locations} tabs={layout.tabs} selected={inspect ? layout.tabs.find(t => tabKey(t) === inspect.key) : front ?? undefined}
            workspaceOnly={!!inspect && !inspect.channel} channelId={inspect?.channel} discussion={!inspect && sharedFront ? shared?.channel : undefined} />}
          onCodexSignIn={(l) => startKind(l, "codex-login")}
          onClose={() => {
            setInspect(undefined);
            setDialog(null);
            setSettingsAt(undefined);
          }}
        />
      )}
      <TransferList />
      {hover && (
        <DragGhost s={links.get(hover.p.server ?? "")?.sessions?.find((x) => x.name === hover.p.session)} label={hover.label} x={hover.x - 24} y={hover.y - 14} w={230} />
      )}
      {notice && (
        <div className="toast" role="status" onClick={() => setNotice("")}>
          {notice}
        </div>
      )}
    </div>
  );
}

// A show/hide button at the top right, as in VS Code: a window outline with the pane drawn in
// it, filled while the pane shows.
function LayoutToggle(props: { label: string; keys?: string; on: boolean; onClick: () => void; pane: ReactNode }) {
  const title = props.keys
    ? `${props.on ? "Hide" : "Show"} ${props.label} (${props.keys})`
    : `${props.on ? "Hide" : "Show"} ${props.label}`;
  return (
    <button type="button" className="icon-button small" title={title} aria-label={props.label} aria-pressed={props.on} onClick={props.onClick}>
      <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden fill="none" stroke="currentColor">
        <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" />
        <g fill={props.on ? "currentColor" : "none"}>{props.pane}</g>
      </svg>
    </button>
  );
}
