import { useContext } from "react";
import { MultiplayerContext } from "../lib/multiplayer";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ApiError, type Channel, type ChannelsState, type Conversation, type Harness, type Pill, type Port, type Session } from "../lib/api";
import {
  channelsForWorkspace,
  convChannelId,
  convPinned,
  sameDir,
  sessionChannelId,
  sessionPinned,
  workspaceSessions,
  type ChannelThreadItem,
} from "../lib/channels";
import { chatModelName } from "../lib/chatdoc";
import { hasSwitch, pick as pickView, pickedKey, prune as pruneViews, readPicked, viewFor, whyNoChat, type View } from "../lib/chatview";
import { errorText, type ServerLink } from "../lib/connection";
import { joinPath } from "../lib/files";
import { runBar } from "../lib/runs";
import { lastActivity, sessionTitle } from "../lib/sessions";
import { useSettings } from "../lib/settings";
import type { ThreadRef } from "../lib/tabs";
import { fileDropRef, freePlainUploadName, pastedImages, upload, type Item } from "../lib/transfers";
import { overlapHarnessLabel } from "../lib/work";
import { ArchivedThreadView, ThreadBackButton, ThreadHeader } from "./ArchivedThreadView";
import { ChannelView } from "./ChannelView";
import { ChatView, type PendingInitialSend } from "./ChatView";
import { Dialog } from "./Dialog";
import { OverlapBanner } from "./OverlapBanner";
import { RelevanceBanner } from "./RelevanceBanner";
import { RunBar } from "./RunBar";
import type { PaneActions } from "./TerminalPane";
import { TerminalView } from "./TerminalView";
import { ViewSwitch } from "./ViewSwitch";

const UPLOADS_SUBDIR = ".blimp/uploads";
const PENDING_START_TIMEOUT_MS = 3000;
const PENDING_PRUNE_GRACE_MS = 15_000;
export const MAX_MOUNTED_LIVE = 8;

/** Maintains a bounded LRU set of mounted live session names in stable DOM order so switching back is instant. */
export function updateMountedSessions(opts: {
  mounted: string[];
  recent: string[];
  activeName: string | null;
  liveNames: Set<string>;
  loaded: boolean;
  max?: number;
}): { mounted: string[]; recent: string[] } {
  const max = opts.max ?? MAX_MOUNTED_LIVE;
  let mounted = opts.loaded
    ? opts.mounted.filter((n) => opts.liveNames.has(n) || n === opts.activeName)
    : opts.mounted.slice();
  let recent = opts.recent.filter((n) => mounted.includes(n));

  const activeLive = opts.activeName && opts.liveNames.has(opts.activeName) ? opts.activeName : null;
  if (activeLive) {
    if (!mounted.includes(activeLive)) mounted = [...mounted, activeLive];
    recent = [...recent.filter((n) => n !== activeLive), activeLive];
    while (mounted.length > max) {
      const victim = recent.find((n) => n !== activeLive) ?? mounted.find((n) => n !== activeLive);
      if (!victim) break;
      mounted = mounted.filter((n) => n !== victim);
      recent = recent.filter((n) => n !== victim);
    }
  }
  return { mounted, recent };
}

type ThreadTarget = {
  key: string;
  channelId: string;
  sessionName?: string;
};

export function isArchiveConfirmRequired(s: Pick<Session, "state">): boolean {
  return s.state === "working" || s.state === "waiting";
}

export function resolveLiveThreadStatus(opts: {
  loaded: boolean;
  hasLiveSession: boolean;
  pendingStartedAt?: number;
  now?: number;
}): { status: "live" | "wait" | "fallback"; remainingMs: number } {
  if (opts.hasLiveSession) return { status: "live", remainingMs: 0 };
  if (!opts.loaded) return { status: "wait", remainingMs: 0 };
  if (opts.pendingStartedAt !== undefined) {
    const elapsed = (opts.now ?? Date.now()) - opts.pendingStartedAt;
    const remainingMs = Math.max(0, PENDING_START_TIMEOUT_MS - elapsed);
    if (remainingMs > 0) return { status: "wait", remainingMs };
  }
  return { status: "fallback", remainingMs: 0 };
}

function savedViews(server: string): Record<string, View> {
  try {
    if (typeof localStorage === "undefined") return {};
    return readPicked(localStorage.getItem(pickedKey(server)));
  } catch {
    return {};
  }
}

function sessionPillOf(s: Session): Pill | null {
  if (s.pill) return s.pill;
  const harness: Harness = s.harness ?? (s.kind === "shell" ? "shell" : "custom");
  const text = s.label ?? (s.kind === "shell" ? "Shell" : s.model ? chatModelName(s.model) : overlapHarnessLabel(harness));
  return { harness, text };
}

function targetFromItem(item: ChannelThreadItem): ThreadTarget {
  return item.kind === "live"
    ? {
        key: item.session.sessionId || `name:${item.session.name}`,
        channelId: item.channelId,
        sessionName: item.session.name,
      }
    : {
        key: item.conversation.sessionId,
        channelId: item.channelId,
      };
}

/** Builds deduplicated, ascending threads across all channels in a workspace (excluding coordinators and Assistant). */
export function buildWorkspaceThreads(
  sessions: Session[],
  conversations: Conversation[],
  state: ChannelsState | null,
  workspaceDir: string,
): ChannelThreadItem[] {
  const wsLive = workspaceSessions(sessions, workspaceDir);
  const liveIds = new Set<string>();
  const items: ChannelThreadItem[] = [];
  for (const s of wsLive) {
    if (s.sessionId) liveIds.add(s.sessionId);
    for (const seg of s.segmentIds ?? []) liveIds.add(seg);
    items.push({
      kind: "live",
      key: `live:${s.name}`,
      channelId: sessionChannelId(s, state, workspaceDir),
      pinned: sessionPinned(s, state, workspaceDir),
      createdAt: s.created * 1000,
      updatedAt: lastActivity(s),
      title: sessionTitle(s),
      session: s,
    });
  }
  for (const c of conversations) {
    if (liveIds.has(c.sessionId)) continue;
    items.push({
      kind: "archived",
      key: `archived:${c.sessionId}`,
      channelId: convChannelId(c, state, workspaceDir),
      pinned: convPinned(c, state, workspaceDir),
      createdAt: c.createdAt ?? c.updatedAt,
      updatedAt: c.updatedAt,
      title: c.title,
      conversation: c,
    });
  }
  return items.sort((a, b) => a.createdAt - b.createdAt || a.updatedAt - b.updatedAt || a.key.localeCompare(b.key));
}

export function WorkspaceCenter(props: {
  link: ServerLink;
  dir: string;
  channelId: string;
  activeThread?: ThreadRef;
  front: boolean;
  hidden?: boolean;
  conversations: Conversation[];
  loadingConvs: boolean;
  onRefreshConvs: () => void;
  onSelectChannel: (channelId: string) => void;
  onOpenThread: (ref: ThreadRef, channelId?: string, opts?: { preserveBrowserMode?: boolean }) => void;
  onBackToChannel: () => void;
  onOpenPath: (path: string, line?: number, col?: number) => void;
  onOpenPort: (p: Pick<Port, "port" | "host">) => void;
  onOpenUrl: (url: string) => void;
  onModels: () => void;
  onNotice: (msg: string) => void;
  actions: { current: PaneActions };
  routed?: boolean;
  runGate?: ReactNode;
  workbenchControls?: ReactNode;
  serverControl?: ReactNode;
}) {
  const multi = useContext(MultiplayerContext);
  const { link, dir, activeThread } = props;
  const api = link.status === "connected" ? link.api : null;
  const settings = useSettings();
  const workspaceKey = `${link.key}\n${dir}`;

  const [focusComposerTick, setFocusComposerTick] = useState(0);
  const [pendingSends, setPendingSends] = useState<Map<string, PendingInitialSend>>(() => new Map());
  const [views, setViews] = useState<Record<string, View>>(() => savedViews(link.key));
  const [confirmArchive, setConfirmArchive] = useState<Session | null>(null);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [archiveError, setArchiveError] = useState<string | null>(null);
  const [hiddenRuns, setHiddenRuns] = useState<string[]>([]);
  const [dismissedOverlaps, setDismissedOverlaps] = useState<Record<string, string>>({});
  const [dismissedPings, setDismissedPings] = useState<Set<string>>(() => new Set());
  const [, setPendingTick] = useState(0);
  // Recently visited live sessions stay mounted (hidden) so switching back is instant and preserves drafts/scroll.
  const [mountedNames, setMountedNames] = useState<string[]>([]);
  const recentNamesRef = useRef<string[]>([]);
  // Keep ChannelView mounted once visited so returning to #channel preserves scroll, composer draft, and coordinator chat.
  const [channelMounted, setChannelMounted] = useState(() => !activeThread);

  const mountedRef = useRef(true);
  const workspaceKeyRef = useRef(workspaceKey);
  workspaceKeyRef.current = workspaceKey;
  const linkRef = useRef(link);
  linkRef.current = link;
  const apiRef = useRef(api);
  apiRef.current = api;
  const dirRef = useRef(dir);
  dirRef.current = dir;
  const activeThreadRef = useRef(activeThread);
  activeThreadRef.current = activeThread;
  const conversationsRef = useRef(props.conversations);
  conversationsRef.current = props.conversations;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const viewsRef = useRef(views);
  viewsRef.current = views;

  const chattedRef = useRef(new Set<string>());
  const endedRef = useRef(new Set<string>());
  const pendingStartsRef = useRef(new Map<string, number>());
  const lastSessionIdsRef = useRef(new Map<string, string>());
  const lastHarnessesRef = useRef(new Map<string, Harness>());

  const archivingRef = useRef(new Set<string>());
  const startingKindRef = useRef(false);
  const mutatingRef = useRef(new Set<string>());

  const termPastes = useRef(new Map<string, (text: string) => void>()).current;
  const chatDrops = useRef(new Map<string, (items: Item[]) => void>()).current;
  const chatPastes = useRef(new Map<string, (text: string) => void>()).current;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Reset per-workspace transient UI state on server or workspace change.
  useEffect(() => {
    setFocusComposerTick(0);
    setPendingSends(new Map());
    setViews(savedViews(link.key));
    setConfirmArchive(null);
    setArchiveBusy(false);
    setArchiveError(null);
    setHiddenRuns([]);
    setDismissedOverlaps({});
    setDismissedPings(new Set());
    setMountedNames([]);
    recentNamesRef.current = [];
    setChannelMounted(!activeThreadRef.current);
    chattedRef.current.clear();
    endedRef.current.clear();
    pendingStartsRef.current.clear();
    lastSessionIdsRef.current.clear();
    lastHarnessesRef.current.clear();
    archivingRef.current.clear();
    startingKindRef.current = false;
    mutatingRef.current.clear();
  }, [workspaceKey]);

  useEffect(() => {
    setViews(savedViews(link.key));
  }, [link.key]);

  // Clear pending composer focus request once viewing a thread so ordinary back-to-channel never steals focus.
  const hasActiveThread = !!activeThread;
  useEffect(() => {
    if (hasActiveThread) {
      setFocusComposerTick(0);
    } else {
      setChannelMounted(true);
    }
  }, [hasActiveThread]);

  const channels = useMemo(() => channelsForWorkspace(link.channels, dir), [link.channels, dir]);
  const channel = useMemo(() => channels.find((c) => c.id === props.channelId) ?? channels[0], [channels, props.channelId]);
  const channelRef = useRef<Channel>(channel);
  channelRef.current = channel;

  const wsSessions = useMemo(() => workspaceSessions(link.sessions ?? [], dir), [link.sessions, dir]);
  const wsSessionsRef = useRef(wsSessions);
  wsSessionsRef.current = wsSessions;

  const workspaceThreads = useMemo(
    () => buildWorkspaceThreads(link.sessions ?? [], props.conversations, link.channels, dir),
    [link.sessions, props.conversations, link.channels, dir],
  );
  const items = useMemo(
    () => workspaceThreads.filter((item) => item.channelId === channel.id),
    [workspaceThreads, channel.id],
  );

  // Track last known sessionId/harness and clear ended/pending markers once server catches up.
  const loaded = link.sessions !== null;
  for (const s of wsSessions) {
    if (s.sessionId) lastSessionIdsRef.current.set(s.name, s.sessionId);
    if (s.harness) lastHarnessesRef.current.set(s.name, s.harness);
    if (!endedRef.current.has(s.name)) {
      pendingStartsRef.current.delete(s.name);
    }
  }
  if (loaded) {
    for (const name of endedRef.current) {
      if (!wsSessions.some((s) => s.name === name)) {
        endedRef.current.delete(name);
        chattedRef.current.delete(name);
      }
    }
  }
  for (const [name, startedAt] of pendingStartsRef.current) {
    if (Date.now() - startedAt > PENDING_PRUNE_GRACE_MS) {
      pendingStartsRef.current.delete(name);
    }
  }

  const changeViews = (f: (q: Record<string, View>) => Record<string, View>) => {
    const next = f(savedViews(linkRef.current.key));
    try {
      if (typeof localStorage !== "undefined") {
        localStorage.setItem(pickedKey(linkRef.current.key), JSON.stringify(next));
      }
    } catch {}
    setViews(next);
  };

  const viewOf = (s: Session | undefined): View => (s ? viewFor(s, settingsRef.current.sessionView, viewsRef.current) : "terminal");
  const setView = (name: string, v: View) => changeViews((q) => pickView(q, name, v));

  // Prune view choices for sessions that ended (preserving recently started sessions).
  const serverNamesKey = (link.sessions ?? []).map((s) => s.name).join("\n");
  useEffect(() => {
    if (link.status !== "connected" || !link.sessions) return;
    const liveNames = [
      ...link.sessions.map((s) => s.name),
      ...pendingStartsRef.current.keys(),
    ];
    const saved = savedViews(link.key);
    if (Object.keys(pruneViews(saved, liveNames)).length < Object.keys(saved).length) {
      changeViews((q) => pruneViews(q, liveNames));
    }
  }, [serverNamesKey, link.status, link.key]);

  // Close archive confirmation if the target session ended elsewhere.
  useEffect(() => {
    if (!confirmArchive || !loaded) return;
    if (!wsSessions.some((s) => s.name === confirmArchive.name)) {
      setConfirmArchive(null);
      setArchiveError(null);
      setArchiveBusy(false);
    }
  }, [confirmArchive, loaded, wsSessions]);

  // Resolve live session + fallback when a viewed live thread ends.
  const activeLiveName = activeThread?.kind === "live" ? activeThread.name : null;
  const activeLiveSession =
    activeLiveName && !endedRef.current.has(activeLiveName)
      ? wsSessions.find((s) => s.name === activeLiveName)
      : undefined;
  const pendingStartedAt = activeLiveName ? pendingStartsRef.current.get(activeLiveName) : undefined;
  const liveStatus = resolveLiveThreadStatus({
    loaded,
    hasLiveSession: !!activeLiveSession,
    pendingStartedAt,
  });
  const pendingRemainingMs = liveStatus.remainingMs;
  const liveAwaitingServer = !!activeLiveName && liveStatus.status === "wait";
  const liveGone = !!activeLiveName && liveStatus.status === "fallback";

  // Keep recently opened live sessions mounted (up to MAX_MOUNTED_LIVE) and prune ended ones.
  const wsLiveNamesKey = wsSessions
    .filter((s) => !endedRef.current.has(s.name))
    .map((s) => s.name)
    .join("\n");
  useEffect(() => {
    const liveSet = new Set(wsLiveNamesKey ? wsLiveNamesKey.split("\n") : []);
    setMountedNames((prev) => {
      const next = updateMountedSessions({
        mounted: prev,
        recent: recentNamesRef.current,
        activeName: activeLiveName,
        liveNames: liveSet,
        loaded,
      });
      recentNamesRef.current = next.recent;
      for (const n of chattedRef.current) {
        if (!next.mounted.includes(n) && n !== activeLiveName) chattedRef.current.delete(n);
      }
      if (next.mounted.length === prev.length && next.mounted.every((n, i) => n === prev[i])) return prev;
      return next.mounted;
    });
  }, [activeLiveName, wsLiveNamesKey, loaded]);

  useEffect(() => {
    if (!activeLiveName || activeLiveSession || !loaded || pendingRemainingMs <= 0) return;
    const t = setTimeout(() => setPendingTick((n) => n + 1), pendingRemainingMs + 10);
    return () => clearTimeout(t);
  }, [activeLiveName, !!activeLiveSession, loaded, pendingRemainingMs]);

  useEffect(() => {
    if (!liveGone || !activeLiveName) return;
    const lastId = lastSessionIdsRef.current.get(activeLiveName);
    const archived = lastId ? props.conversations.find((c) => c.sessionId === lastId) : undefined;
    if (archived) {
      props.onOpenThread(
        {
          kind: "archived",
          sessionId: archived.sessionId,
          harness: archived.harness ?? lastHarnessesRef.current.get(activeLiveName) ?? "claude",
        },
        convChannelId(archived, link.channels, dir),
        { preserveBrowserMode: true },
      );
    } else {
      props.onBackToChannel();
    }
  }, [liveGone, activeLiveName, props.conversations]);

  const uploadAll = async (uploadItems: Item[]): Promise<string[]> => {
    const curApi = apiRef.current;
    const curLink = linkRef.current;
    if (!curApi || !uploadItems.length) return [];
    const reqWs = workspaceKeyRef.current;
    const base = curLink.home || dirRef.current;
    const blimpDir = joinPath(base, ".blimp");
    const uploadsDir = joinPath(base, UPLOADS_SUBDIR);

    await curApi.fsMkdir(blimpDir).catch(() => {});
    if (!mountedRef.current || workspaceKeyRef.current !== reqWs) return [];
    await curApi.fsMkdir(uploadsDir).catch(() => {});
    if (!mountedRef.current || workspaceKeyRef.current !== reqWs) return [];
    const listed = await curApi.fsList(uploadsDir).catch(() => ({ entries: [] }));
    if (!mountedRef.current || workspaceKeyRef.current !== reqWs) return [];

    const taken = new Set(listed.entries.map((e) => e.name));
    const paths: string[] = [];
    for (const item of uploadItems) {
      if (!mountedRef.current || workspaceKeyRef.current !== reqWs) return paths;
      const as = freePlainUploadName(item.name, taken);
      taken.add(as);
      const uploadedPath = await upload(curLink, uploadsDir, item, "new", as);
      if (!mountedRef.current || workspaceKeyRef.current !== reqWs) return paths;
      if (uploadedPath) paths.push(uploadedPath);
    }
    return paths;
  };

  const uploadIntoTerminal = async (name: string, uploadItems: Item[]) => {
    if (multi) {
      const thread = multi.threads.get(name);
      if (!thread?.project) return props.onNotice("Only a live project can receive files.");
      try {
        await multi.checkProject(thread);
      } catch (e) {
        return props.onNotice(errorText(e));
      }
    }
    const paths = await uploadAll(uploadItems);
    if (!mountedRef.current || !paths.length) return;
    termPastes.get(name)?.(paths.join(" ") + " ");
  };

  const openLiveSession = (name: string, initialView?: View) => {
    const target = wsSessionsRef.current.find((x) => x.name === name);
    if (!target && !endedRef.current.has(name)) {
      pendingStartsRef.current.set(name, Date.now());
    }
    const targetCh = target ? sessionChannelId(target, linkRef.current.channels, dirRef.current) : undefined;
    if (initialView === "terminal") {
      setView(name, "terminal");
    }
    props.onOpenThread({ kind: "live", name }, targetCh);
  };

  const handlePinTarget = async (target: ThreadTarget, pinned: boolean) => {
    const saved = multi && target.sessionName?.startsWith("shared-") && multi.threads.get(target.sessionName);
    if (saved && multi) {
      multi.pinSaved(saved, pinned);
      return;
    }
    const curApi = apiRef.current;
    if (!curApi) {
      props.onNotice("Not connected.");
      return;
    }
    const mutKey = `pin:${target.key}`;
    if (mutatingRef.current.has(mutKey)) return;
    mutatingRef.current.add(mutKey);
    const reqWs = workspaceKeyRef.current;
    const reqDir = dirRef.current;
    try {
      await curApi.pinThread(reqDir, target.key, pinned, {
        channelId: multi ? await multi.executionChannel(target.channelId) : target.channelId,
        ...(target.sessionName ? { sessionName: target.sessionName } : {}),
      });
    } catch (e) {
      if (!mountedRef.current || workspaceKeyRef.current !== reqWs) return;
      props.onNotice(`Couldn't ${pinned ? "pin" : "unpin"} thread: ${errorText(e)}`);
    } finally {
      mutatingRef.current.delete(mutKey);
    }
  };

  const handleMoveTarget = async (target: ThreadTarget, targetChannelId: string) => {
    if (target.channelId === targetChannelId) return;
    if (multi) {
      const thread = target.sessionName && multi.threads.get(target.sessionName);
      if (thread) await multi.move(thread, targetChannelId).catch(e => props.onNotice(errorText(e)));
      return;
    }
    const curApi = apiRef.current;
    if (!curApi) {
      props.onNotice("Not connected.");
      return;
    }
    const mutKey = `move:${target.key}`;
    if (mutatingRef.current.has(mutKey)) return;
    mutatingRef.current.add(mutKey);
    const reqWs = workspaceKeyRef.current;
    const reqDir = dirRef.current;
    try {
      await curApi.moveThread(reqDir, target.key, targetChannelId, target.sessionName);
      if (!mountedRef.current || workspaceKeyRef.current !== reqWs) return;
      const curActive = activeThreadRef.current;
      const isViewingMoved =
        curActive &&
        ((curActive.kind === "live" && target.sessionName && curActive.name === target.sessionName) ||
          (curActive.kind === "archived" && curActive.sessionId === target.key));
      if (isViewingMoved) {
        props.onOpenThread(curActive, targetChannelId);
      }
    } catch (e) {
      if (!mountedRef.current || workspaceKeyRef.current !== reqWs) return;
      props.onNotice(`Couldn't move thread: ${errorText(e)}`);
    } finally {
      mutatingRef.current.delete(mutKey);
    }
  };

  const performArchive = async (s: Session, fromDialog: boolean) => {
    const curApi = apiRef.current;
    const shared = multi && s.kind === "shared";
    if (!curApi && !shared) {
      if (fromDialog) setArchiveError("Not connected.");
      else props.onNotice("Not connected.");
      return;
    }
    if (archivingRef.current.has(s.name)) return;
    archivingRef.current.add(s.name);
    if (fromDialog) {
      setArchiveBusy(true);
      setArchiveError(null);
    }

    const reqWs = workspaceKeyRef.current;

    try {
      if (!shared) await curApi!.endSession(s.name);
      if (!mountedRef.current || workspaceKeyRef.current !== reqWs) return;

      multi?.archive(s.name);
      if (!shared) endedRef.current.add(s.name);
      setConfirmArchive((cur) => (cur?.name === s.name ? null : cur));
      setArchiveError(null);
      props.onRefreshConvs();

      const curActive = activeThreadRef.current;
      if (curActive?.kind === "live" && curActive.name === s.name) {
        props.onBackToChannel();
      }
    } catch (e) {
      if (!mountedRef.current || workspaceKeyRef.current !== reqWs) return;
      const msg = errorText(e);
      if (fromDialog) setArchiveError(msg);
      else props.onNotice(`Couldn't archive ${sessionTitle(s)}: ${msg}`);
    } finally {
      archivingRef.current.delete(s.name);
      if (mountedRef.current && workspaceKeyRef.current === reqWs && fromDialog) {
        setArchiveBusy(false);
      }
    }
  };

  const requestArchive = (s: Session) => {
    if (isArchiveConfirmRequired(s)) {
      setArchiveError(null);
      setConfirmArchive(s);
      return;
    }
    void performArchive(s, false);
  };

  const startKind = async (kind: string) => {
    if (props.runGate && kind !== "codex-login") return props.onNotice("Open the selected Run on channel first.");
    const curApi = apiRef.current;
    if (!curApi) {
      props.onNotice("Not connected.");
      return;
    }
    if (startingKindRef.current) return;
    startingKindRef.current = true;
    const reqWs = workspaceKeyRef.current;
    const reqDir = dirRef.current;
    const reqChannelId = channelRef.current.id;
    try {
      const { name } = await curApi.createSession({ dir: reqDir, kind, channelId: reqChannelId });
      if (!mountedRef.current || workspaceKeyRef.current !== reqWs) return;
      pendingStartsRef.current.set(name, Date.now());
      if (kind === "shell") {
        setView(name, "terminal");
      }
      props.onOpenThread({ kind: "live", name }, reqChannelId);
    } catch (e) {
      if (!mountedRef.current || workspaceKeyRef.current !== reqWs) return;
      props.onNotice(`Couldn't start a session: ${errorText(e)}`);
    } finally {
      startingKindRef.current = false;
    }
  };

  const runCommand = async (claudeName: string, command: string) => {
    const curApi = apiRef.current;
    if (!curApi) {
      props.onNotice("Not connected.");
      return;
    }
    const reqWs = workspaceKeyRef.current;
    try {
      const { name } = await curApi.run(claudeName, command);
      if (!mountedRef.current || workspaceKeyRef.current !== reqWs) return;
      pendingStartsRef.current.set(name, Date.now());
    } catch (e) {
      if (!mountedRef.current || workspaceKeyRef.current !== reqWs) return;
      props.onNotice(`Couldn't run it: ${errorText(e)}`);
    }
  };

  const sendRunResult = (run: Session) => {
    const curApi = apiRef.current;
    if (!curApi) {
      props.onNotice("Not connected.");
      return;
    }
    const reqWs = workspaceKeyRef.current;
    void curApi.sendRunResult(run.name).catch((e) => {
      if (!mountedRef.current || workspaceKeyRef.current !== reqWs) return;
      props.onNotice(errorText(e));
    });
  };

  const handleDismissPing = (id: string) => {
    const curApi = apiRef.current;
    if (!curApi) {
      props.onNotice("Not connected.");
      return;
    }
    const reqWs = workspaceKeyRef.current;
    setDismissedPings((prev) => new Set(prev).add(id));
    void curApi.dismissPing(id).catch((e) => {
      if (!mountedRef.current || workspaceKeyRef.current !== reqWs) return;
      if (e instanceof ApiError && e.status === 404) return;
      setDismissedPings((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      props.onNotice(errorText(e));
    });
  };

  const handleTerminalClose = (s: Session) => {
    endedRef.current.add(s.name);
    props.onRefreshConvs();
    const lastId = s.sessionId ?? lastSessionIdsRef.current.get(s.name);
    const archived = lastId ? props.conversations.find((c) => c.sessionId === lastId) : undefined;
    if (archived) {
      props.onOpenThread({
        kind: "archived",
        sessionId: archived.sessionId,
        harness: archived.harness ?? s.harness ?? "claude",
      });
    } else {
      props.onBackToChannel();
    }
  };

  const clearPendingSend = (sessionName: string, id: string) => {
    setPendingSends((prev) => {
      if (prev.get(sessionName)?.id !== id) return prev;
      const next = new Map(prev);
      next.delete(sessionName);
      return next;
    });
  };

  // Wire PaneActions for ⌘N, New Shell, Toggle View, Send Path to Session, browser Send to session, and file drops.
  props.actions.current = {
    newClaude: () => {
      setFocusComposerTick((n) => n + 1);
      if (activeThreadRef.current) {
        props.onBackToChannel();
      }
    },
    startKind: (kind) => void startKind(kind),
    dropIn: () => {},
    release: (name) => {
      pendingStartsRef.current.delete(name);
      chattedRef.current.delete(name);
      recentNamesRef.current = recentNamesRef.current.filter((n) => n !== name);
      setMountedNames((prev) => (prev.includes(name) ? prev.filter((n) => n !== name) : prev));
    },
    dropFiles: (name, dropped) => {
      const receive = chatDrops.get(name);
      if (receive) return receive(dropped);
      const target = wsSessionsRef.current.find((s) => s.name === name);
      if (!target || target.kind === "shared" || viewOf(target) === "chat") {
        return props.onNotice("This conversation can’t take files right now.");
      }
      void uploadIntoTerminal(name, dropped);
    },
    targets: () => {
      const focusedName = activeThreadRef.current?.kind === "live" ? activeThreadRef.current.name : null;
      const list = wsSessionsRef.current.filter((s) => !endedRef.current.has(s.name));
      return [
        ...list.filter((s) => s.name === focusedName),
        ...list.filter((s) => s.name !== focusedName),
      ].map((s) => ({ name: s.name, title: sessionTitle(s) }));
    },
    send: async (name, text) => {
      const reqWs = workspaceKeyRef.current;
      const target = wsSessionsRef.current.find((s) => s.name === name);
      const into = viewOf(target) === "chat" ? chatPastes : termPastes;
      const curActive = activeThreadRef.current;
      if (!into.has(name) || curActive?.kind !== "live" || curActive.name !== name) {
        openLiveSession(name);
      }
      for (let i = 0; i < 50 && !into.has(name); i++) {
        if (!mountedRef.current || workspaceKeyRef.current !== reqWs) return;
        await new Promise((r) => setTimeout(r, 100));
      }
      if (!mountedRef.current || workspaceKeyRef.current !== reqWs) return;
      into.get(name)?.(text);
    },
    onScreen: () => {
      const cur = activeThreadRef.current;
      if (cur?.kind !== "live") return null;
      const live = wsSessionsRef.current.some((s) => s.name === cur.name && !endedRef.current.has(s.name));
      return live || termPastes.has(cur.name) || chatPastes.has(cur.name) ? cur.name : null;
    },
    toggleView: () => {
      const cur = activeThreadRef.current;
      if (cur?.kind !== "live") return;
      const s = wsSessionsRef.current.find((x) => x.name === cur.name);
      if (s && !whyNoChat(s)) {
        setView(s.name, viewOf(s) === "chat" ? "terminal" : "chat");
      }
    },
    canToggleView: () => {
      const cur = activeThreadRef.current;
      if (cur?.kind !== "live") return false;
      const s = wsSessionsRef.current.find((x) => x.name === cur.name);
      return !!s && !whyNoChat(s);
    },
    archiveSession: (s) => requestArchive(s),
    newSessionInChannel: (channelId) => {
      if (channelRef.current.id !== channelId) props.onSelectChannel(channelId);
      else if (activeThreadRef.current) props.onBackToChannel();
      setFocusComposerTick((n) => n + 1);
    },
    togglePinSession: (s) => {
      const chId = sessionChannelId(s, linkRef.current.channels, dirRef.current);
      const pinned = sessionPinned(s, linkRef.current.channels, dirRef.current);
      void handlePinTarget({ key: s.sessionId || `name:${s.name}`, channelId: chId, sessionName: s.name }, !pinned);
    },
    moveSessionToChannel: (s, targetChannelId) => {
      const chId = sessionChannelId(s, linkRef.current.channels, dirRef.current);
      void handleMoveTarget({ key: s.sessionId || `name:${s.name}`, channelId: chId, sessionName: s.name }, targetChannelId);
    },
  };

  const showChannel = !activeThread;
  const renderChannel = (showChannel || channelMounted) && (!multi || multi.rooms.some(r => r.local === channel.id));

  const liveByName = new Map<string, Session>();
  for (const s of wsSessions) {
    if (!endedRef.current.has(s.name)) liveByName.set(s.name, s);
  }
  const mountedLiveOrder =
    activeLiveSession && !mountedNames.includes(activeLiveSession.name)
      ? [...mountedNames, activeLiveSession.name]
      : mountedNames;
  const mountedLiveSessions = mountedLiveOrder
    .map((n) => liveByName.get(n))
    .filter((s): s is Session => !!s);

  let extraBody: ReactNode = null;

  if (activeThread?.kind === "archived") {
    const botFallbackPost = !props.conversations.some((c) => c.sessionId === activeThread.sessionId)
      ? link.botPosts?.find((p) => p.threadSessionId === activeThread.sessionId && sameDir(p.workspace, dir))
      : undefined;
    const conv =
      props.conversations.find((c) => c.sessionId === activeThread.sessionId) ??
      (botFallbackPost
        ? ({
            sessionId: activeThread.sessionId,
            title: botFallbackPost.jobName || "Scheduled job",
            updatedAt: botFallbackPost.endedAt ?? botFallbackPost.startedAt,
            createdAt: botFallbackPost.startedAt,
            harness: botFallbackPost.threadHarness ?? activeThread.harness,
            channelId: botFallbackPost.channelId,
          } satisfies Conversation)
        : undefined);
    if (conv) {
      const convChannel = channels.find((c) => c.id === convChannelId(conv, link.channels, dir)) ?? channel;
      const pinned = convPinned(conv, link.channels, dir);
      const target: ThreadTarget = { key: conv.sessionId, channelId: convChannel.id };
      extraBody = (
        <ArchivedThreadView
          key={`${dir}\n${conv.sessionId}`}
          link={link}
          dir={dir}
          channel={convChannel}
          channels={channels}
          conversation={conv}
          pinned={pinned}
          front={props.front}
          onBack={props.onBackToChannel}
          onResumed={(sessionName, pending) => {
            pendingStartsRef.current.set(sessionName, Date.now());
            setView(sessionName, "chat");
            setPendingSends((prev) => {
              const next = new Map(prev);
              next.set(sessionName, pending);
              return next;
            });
            props.onOpenThread({ kind: "live", name: sessionName }, convChannel.id);
            props.onRefreshConvs();
          }}
          onPin={(nextPinned) => void handlePinTarget(target, nextPinned)}
          onMoveChannel={(targetChannelId) => void handleMoveTarget(target, targetChannelId)}
          onStartFollowUp={() => {
            setFocusComposerTick((n) => n + 1);
            props.onBackToChannel();
          }}
          onSeen={props.onRefreshConvs}
          onOpenPath={(p) => props.onOpenPath(p)}
          onNotice={props.onNotice}
          workbenchControls={props.workbenchControls}
          serverControl={props.serverControl}
        />
      );
    } else if (props.loadingConvs) {
      extraBody = (
        <section className="thread-shell" aria-label="Loading thread">
          <header className="thread-head">
            <div className="thread-crumb">
              <ThreadBackButton channelName={channel.name} onClick={props.onBackToChannel} />
              <span className="thread-crumb-title">Loading thread…</span>
              <span className="ch-archived-tag">Archived</span>
              {props.serverControl}
            </div>
            <div className="thread-actions">{props.workbenchControls}</div>
          </header>
          <div className="archived-skeleton" aria-label="Loading thread">
            <div className="archived-skeleton-line" style={{ width: "68%" }} />
            <div className="archived-skeleton-line" style={{ width: "86%" }} />
            <div className="archived-skeleton-line" style={{ width: "52%" }} />
          </div>
        </section>
      );
    } else {
      extraBody = (
        <section className="thread-shell" aria-label="Thread not found">
          <header className="thread-head">
            <div className="thread-crumb">
              <ThreadBackButton channelName={channel.name} onClick={props.onBackToChannel} />
              <span className="thread-crumb-title">Thread not found</span>
              {props.serverControl}
            </div>
            <div className="thread-actions">{props.workbenchControls}</div>
          </header>
          <div className="empty-center">
            <p>Thread not found.</p>
            <button type="button" className="ch-topbar-btn" onClick={props.onBackToChannel}>
              Back to #{channel.name}
            </button>
          </div>
        </section>
      );
    }
  } else if (activeThread?.kind === "live" && !activeLiveSession) {
    if (liveAwaitingServer) {
      extraBody = (
        <section className="thread-shell" aria-label={`Starting ${activeThread.name}`}>
          <header className="thread-head">
            <div className="thread-crumb">
              <ThreadBackButton channelName={channel.name} onClick={props.onBackToChannel} />
              <span className="thread-crumb-title">{activeThread.name}</span>
              {props.serverControl}
            </div>
            <div className="thread-actions">{props.workbenchControls}</div>
          </header>
          <div className="archived-skeleton" aria-label="Starting thread">
            <div className="archived-skeleton-line" style={{ width: "62%" }} />
            <div className="archived-skeleton-line" style={{ width: "84%" }} />
            <div className="archived-skeleton-line" style={{ width: "48%" }} />
          </div>
        </section>
      );
    } else {
      extraBody = (
        <section className="thread-shell" aria-label="Returning to channel">
          <div className="archived-skeleton" aria-label="Returning to channel">
            <div className="archived-skeleton-line" style={{ width: "62%" }} />
            <div className="archived-skeleton-line" style={{ width: "84%" }} />
            <div className="archived-skeleton-line" style={{ width: "48%" }} />
          </div>
        </section>
      );
    }
  }

  const liveSessionSet = new Set((link.sessions ?? []).map((x) => x.name));

  const confirmTarget = confirmArchive ? (wsSessions.find((s) => s.name === confirmArchive.name) ?? confirmArchive) : null;
  const confirmChannelName = confirmTarget
    ? (channels.find((c) => c.id === sessionChannelId(confirmTarget, link.channels, dir))?.name ?? channel.name)
    : channel.name;

  return (
    <>
      <div className="ws-center-main" hidden={props.hidden}>
          {renderChannel && (
            <ChannelView
              routed={props.routed}
              runGate={props.runGate}
              link={link}
              dir={dir}
              channel={channel}
              channels={channels}
              items={items}
              workspaceThreads={workspaceThreads}
              loadingConvs={props.loadingConvs}
              front={props.front && showChannel}
              hidden={!showChannel}
              focusComposerTick={focusComposerTick}
              onComposerFocused={() => setFocusComposerTick(0)}
              onOpenThread={(ref, initialView) => {
                if (ref.kind === "live" && initialView === "terminal") {
                  setView(ref.name, "terminal");
                }
                const target = ref.kind === "live" ? wsSessionsRef.current.find((x) => x.name === ref.name) : undefined;
                const conv =
                  ref.kind === "archived"
                    ? conversationsRef.current.find((c) => c.sessionId === ref.sessionId)
                    : undefined;
                const targetCh = target
                  ? sessionChannelId(target, linkRef.current.channels, dirRef.current)
                  : conv
                    ? convChannelId(conv, linkRef.current.channels, dirRef.current)
                    : channel.id;
                props.onOpenThread(ref, targetCh);
              }}
              onStarted={(sessionName, initialView) => {
                pendingStartsRef.current.set(sessionName, Date.now());
                if (initialView === "terminal") {
                  setView(sessionName, "terminal");
                }
                props.onOpenThread({ kind: "live", name: sessionName }, channel.id);
              }}
              onArchive={requestArchive}
              onPin={(item, pinned) => void handlePinTarget(targetFromItem(item), pinned)}
              onMoveChannel={(item, targetChannelId) => void handleMoveTarget(targetFromItem(item), targetChannelId)}
              onOpenModels={props.onModels}
              onOpenPath={(p) => props.onOpenPath(p)}
              onOpenVisual={(id, title, session) =>
                link.openVisual?.({ id, title, session, dir, source: id, at: Date.now() })
              }
              onNotice={props.onNotice}
              workbenchControls={props.workbenchControls}
              serverControl={props.serverControl}
            />
          )}

          {mountedLiveSessions.map((s) => {
            const isActive = activeLiveSession?.name === s.name;
            const shared = multi?.threads.get(s.name);
            const guest = multi && s.kind === "shared";
            const canOrganize = shared && (shared.owner === multi?.me || (multi?.workspaceOwner && !!shared.channel));
            const view = guest ? "chat" : viewOf(s);
            const chatShown = view === "chat";
            if (chatShown) chattedRef.current.add(s.name);
            const bar = runBar(s, link.sessions ?? wsSessions, hiddenRuns);
            const switcher = guest && shared?.project && shared.owner === multi.me ? (
              <ViewSwitch view="chat" off={null} terminalOff="Terminal requires your live project session" onPick={() => {}} />
            ) : !guest && hasSwitch(s) ? (
              <ViewSwitch view={view} off={whyNoChat(s)} onPick={(v) => v !== view && setView(s.name, v)} />
            ) : null;
            const pinned = sessionPinned(s, link.channels, dir);
            const target: ThreadTarget = {
              key: s.sessionId || `name:${s.name}`,
              channelId: sessionChannelId(s, link.channels, dir),
              sessionName: s.name,
            };
            const liveChannel = channels.find((c) => c.id === target.channelId) ?? channel;
            const source = multi?.rooms.find(r => r.id === shared?.channel);
            const moveChannels = !multi ? channels : !multi.canMove || !source || shared?.legacy ? [] :
              channels.filter(c => multi.rooms.some(r => r.local === c.id && r.visibility === source.visibility &&
                r.people.length === source.people.length && r.people.every(p => source.people.includes(p))));
            const moveDisabled = !multi?.workspaceOwner || !source || shared?.legacy ? undefined :
              !multi.canMove ? "Update the collaboration service to move sessions" :
              shared?.activity === "running" || shared?.activity === "starting" ? "Wait for the project to finish" :
              moveChannels.length < 2 ? "No other connected channel has the same members and visibility" : undefined;

            return (
              <section
                key={s.name}
                className="thread-shell tsplit"
                data-split={s.name}
                ref={fileDropRef((items) => props.actions.current.dropFiles(s.name, items))}
                aria-label={sessionTitle(s)}
                hidden={!isActive}
              >
                <ThreadHeader
                  channel={liveChannel}
                  channels={moveChannels}
                  moveDisabled={moveDisabled}
                  hideChannel={!!multi && !multi.rooms.some(r => r.local === liveChannel.id)}
                  title={sessionTitle(s)}
                  readOnly={!!guest && !canOrganize}
                  live={guest ? undefined : { link, session: s }}
                  pill={guest && !shared?.project ? null : sessionPillOf(s)}
                  pinned={pinned}
                  onBack={() => (liveChannel.id !== props.channelId ? props.onSelectChannel(liveChannel.id) : props.onBackToChannel())}
                  onPin={(nextPinned) => void handlePinTarget(target, nextPinned)}
                  onMoveChannel={(targetChannelId) => void handleMoveTarget(target, targetChannelId)}
                  onArchive={() => requestArchive(s)}
                  viewSwitch={switcher}
                  workbenchControls={props.workbenchControls}
                  serverControl={props.serverControl}
                />

                {s.overlaps?.length ? (
                  <OverlapBanner
                    key={`ov-${s.name}`}
                    overlaps={s.overlaps}
                    dismissedSig={dismissedOverlaps[s.name]}
                    onDismiss={(sig) => setDismissedOverlaps((d) => ({ ...d, [s.name]: sig }))}
                    onSwitch={(name) => openLiveSession(name)}
                  />
                ) : null}

                {s.pings?.length ? (
                  <RelevanceBanner
                    key={`pg-${s.name}`}
                    pings={s.pings}
                    dismissedIds={dismissedPings}
                    liveSessions={liveSessionSet}
                    onDismiss={handleDismissPing}
                    onSwitch={(name) => openLiveSession(name)}
                  />
                ) : null}

                <div
                  className={"thread-body tsplit-body" + (chatShown ? " chat-on" : "") + (bar ? " has-runbar" : "")}
                  onPasteCapture={(e) => {
                    if (!isActive || chatShown) return;
                    const pasted = pastedImages([...e.clipboardData.files], e.clipboardData.types.includes("text/plain"));
                    if (!pasted.length) return;
                    e.preventDefault();
                    e.stopPropagation();
                    void uploadIntoTerminal(s.name, pasted);
                  }}
                >
                  {bar && (
                    <RunBar
                      bar={bar}
                      onRun={(command) => void runCommand(s.name, command)}
                      onShow={(run) => openLiveSession(run.name)}
                      onSend={sendRunResult}
                      onHide={() => setHiddenRuns((h) => [...h.slice(-50), bar.key])}
                    />
                  )}

                  {!guest && <TerminalView
                    key={`term:${s.name}`}
                    link={link}
                    name={s.name}
                    dir={s.git?.cwd ?? s.dir}
                    visible={isActive && !chatShown}
                    focused={isActive && props.front && !chatShown}
                    onOpenPath={props.onOpenPath}
                    onOpenUrl={props.onOpenUrl}
                    pastes={termPastes}
                    onClose={() => handleTerminalClose(s)}
                  />}

                  {chattedRef.current.has(s.name) && (
                    <ChatView
                      key={`chat:${s.name}`}
                      link={link}
                      session={s}
                      visible={isActive && props.front && chatShown}
                      focused={isActive && props.front && chatShown}
                      onTerminal={() => setView(s.name, "terminal")}
                      onOpenVisual={(id, title) => link.openVisual({ id, title, session: s.name, dir, source: id, at: Date.now() })}
                      onOpenPath={props.onOpenPath}
                      upload={uploadAll}
                      drops={chatDrops}
                      pastes={chatPastes}
                      sessions={wsSessions}
                      onOpenSession={(name) => openLiveSession(name)}
                      initialSend={pendingSends.get(s.name)}
                      onInitialSent={(id) => clearPendingSend(s.name, id)}
                    />
                  )}
                </div>
              </section>
            );
          })}

          {extraBody}
      </div>

      {confirmTarget && (
        <Dialog
          className="ask"
          onClose={() => {
            if (!archiveBusy) {
              setConfirmArchive(null);
              setArchiveError(null);
            }
          }}
        >
          <p className="ask-text">
            <strong>Archive active thread?</strong>{" "}
            <b>{sessionTitle(confirmTarget)}</b> is currently{" "}
            {confirmTarget.state === "waiting" ? "waiting for you" : "working"}. Archiving stops its running session
            while keeping its history in #{confirmChannelName}.
          </p>
          {archiveError && <p className="dialog-error">{archiveError}</p>}
          <div className="dialog-actions">
            <button
              type="button"
              disabled={archiveBusy}
              onClick={() => {
                setConfirmArchive(null);
                setArchiveError(null);
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              className="primary danger"
              autoFocus
              disabled={archiveBusy}
              onClick={() => void performArchive(confirmTarget, true)}
            >
              {archiveBusy ? "Archiving…" : "Archive"}
            </button>
          </div>
        </Dialog>
      )}
    </>
  );
}
