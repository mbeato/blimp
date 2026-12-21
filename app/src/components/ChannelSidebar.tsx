import { RemoteHistory, RunSelect, type Locations } from "./RunOn";
import { checkFolder, destination, folderKey, folderOf, saveRun, type Binding, type Folder } from "../lib/runOn";
import { useContext } from "react";
import { MultiplayerContext } from "../lib/multiplayer";
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import type { Channel, Conversation, Session } from "../lib/api";
import {
  botPostsForChannel,
  buildChannelThreads,
  channelBadges,
  findChannelCoordinator,
  channelsForWorkspace,
  GENERAL_CHANNEL_ID,
  liveSessionsByChannel,
  waitingSummary,
  type ChannelLiveSession,
} from "../lib/channels";
import { errorText, type ServerLink } from "../lib/connection";
import { home, workspaceDisplayName, type HomeWorkspaceSummary } from "../lib/home";
import { byOrder, moved, startReorder } from "../lib/reorder";
import { tildify } from "../lib/sessions";
import type { ThreadRef } from "../lib/tabs";
import { AssistantGroup } from "./AssistantGroup";
import { Icon } from "./ChatIcons";
import { channelKey, readLocal, sessionKey, unreadKey, writeLocal } from "../lib/sessionLocal";
import { DraftMark } from "./DraftMark";
import { popOutSession, RenameSession, SessionMenuItems, SessionPreview } from "./SessionDetails";
import { Dialog } from "./Dialog";
import { ServerDot, ServerSwitcher } from "./ServerSwitcher";
import { LiveThreadMark } from "./ThreadPopovers";

export type Discussion = {
  name?: string;
  audience?: string;
  runOn?: React.ReactNode;
  local?: string;
  channel: string;
  rows: React.RefCallback<HTMLDivElement>;
  unread?: boolean;
  mentioned?: boolean;
};

export const COLLAPSED_CHANNELS_KEY = "blimp.collapsedChannels";

export function collapsedChannelKey(serverKey: string, dir: string, channelId: string): string {
  return `${serverKey}\n${dir}\n${channelId}`;
}

function readCollapsedChannels(): Set<string> | null {
  try {
    if (typeof localStorage === "undefined") return null;
    const raw = localStorage.getItem(COLLAPSED_CHANNELS_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((v): v is string => typeof v === "string"));
  } catch {
    return null;
  }
}

function writeCollapsedChannels(keys: Set<string>): void {
  try {
    if (typeof localStorage === "undefined") return;
    localStorage.setItem(COLLAPSED_CHANNELS_KEY, JSON.stringify([...keys]));
  } catch {}
}

export type ChannelSidebarProps =
  | {
      mode: "home";
      links: ServerLink[];
      homeLink: ServerLink;
      activeView: "activity" | "assistant";
      workspaces: HomeWorkspaceSummary[];
      onSelectServer: (link: ServerLink) => void;
      onAddServer: () => void;
      onManageServers: () => void;
      onSelectActivity: () => void;
      onSelectWorkspace: (ws: HomeWorkspaceSummary) => void;
      onPickSession: (link: ServerLink, name: string) => void;
      onOpenFolder: () => void;
      onNewWindow: () => void;
      onShortcuts: () => void;
    }
  | {
      mode: "workspace";
      discussion?: string;
      inactive?: boolean;
      embedded?: boolean;
      threadsOnly?: boolean;
      attached?: Discussion[];
      onlyChannel?: string;
      locations?: Locations;
      onRunSettings?: (channel: Channel) => void;
      onRemote?: (binding: Binding, session?: string) => void;
      onChannelSettings?: (channel: Channel) => void;
      link: ServerLink;
      dir: string;
      multiServer: boolean;
      activeChannelId: string;
      activeThread?: ThreadRef;
      conversations: Conversation[];
      onSelectChannel: (channelId: string) => void;
      onOpenThread: (ref: ThreadRef, channelId: string) => void;
      onRefreshConvs?: () => void;
      onNewSessionInChannel: (channelId: string) => void;
      onArchiveSession: (session: Session) => void;
      onTogglePinSession: (session: Session) => void;
      onMoveSessionToChannel: (session: Session, channelId: string) => void;
      onNotice: (msg: string) => void;
    };

export function ChannelSidebar(props: ChannelSidebarProps) {
  return (
    <aside className="ch-sidebar" aria-label={props.mode === "home" ? "Home" : "Channels"}>
      {props.mode === "home" ? <HomeSidebar {...props} /> : <WorkspaceSidebar {...props} />}
    </aside>
  );
}

function HomeSidebar(props: Extract<ChannelSidebarProps, { mode: "home" }>) {
  const summary = home(props.links, Date.now());
  const needsCount = summary.needs.length + summary.alerts.length;
  const connected = props.links.some((l) => l.status === "connected");
  const multiServer = props.links.length > 1;

  const homeSessions = props.homeLink.status === "connected" ? (props.homeLink.sessions ?? []) : [];
  const extraAssistants = props.links.filter(
    (l) => l !== props.homeLink && l.status === "connected" && l.sessions?.some((s) => s.assistant === true),
  );

  return (
    <>
      <div className="ch-head ch-home-head">
        <span className="ch-home-server">
          <ServerDot status={props.homeLink.status} />
          <span className="ch-head-title" title={props.homeLink.key}>
            {props.homeLink.name}
          </span>
        </span>
        <ServerSwitcher
          links={props.links}
          current={props.homeLink}
          onPick={props.onSelectServer}
          onAdd={props.onAddServer}
          onManage={props.onManageServers}
        />
      </div>

      <div className="ch-home-scroll">
        <div className="ch-home-nav">
          <button
            type="button"
            className={"ch-row ch-home-nav-row" + (props.activeView === "activity" ? " active" : "")}
            aria-current={props.activeView === "activity" ? "page" : undefined}
            onClick={props.onSelectActivity}
          >
            <svg className="ch-home-nav-icon" width="14" height="14" viewBox="0 0 16 16" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
              <path d="M2 8.5h2.5l2-4.5 3 8 2-3.5H14" />
            </svg>
            <span className="ch-name">Activity</span>
            {needsCount > 0 && (
              <span className="ch-home-nav-badge" title={`${needsCount} needing attention`}>
                {needsCount > 99 ? "99+" : needsCount}
              </span>
            )}
          </button>
        </div>

        <AssistantGroup sessions={homeSessions} onOpen={(name) => props.onPickSession(props.homeLink, name)} />
        {extraAssistants.map((l) => (
          <AssistantGroup key={l.key} sessions={l.sessions ?? []} onOpen={(name) => props.onPickSession(l, name)} />
        ))}

        <section className="ch-home-workspaces" aria-label="Workspaces">
          <div className="ch-section-head">
            <span className="ch-section-label">Workspaces</span>
            <button
              type="button"
              className="icon-button small ch-section-add"
              aria-label="Open Folder"
              disabled={!connected}
              title={connected ? "Open Folder… (⌘O)" : "Not connected"}
              onClick={props.onOpenFolder}
            >
              <Icon name="plus" />
            </button>
          </div>
          {props.workspaces.length > 0 ? (
            <div className="ch-home-ws-list">
              {props.workspaces.map((ws) => (
                <button
                  key={ws.key}
                  type="button"
                  className={"ch-row ch-home-ws-row" + (ws.unread ? " unread" : "")}
                  title={`${ws.where}${multiServer ? ` · ${ws.serverName}` : ""}${ws.openTabIndex !== null ? " (open in rail)" : ""}`}
                  onClick={() => props.onSelectWorkspace(ws)}
                >
                  <span className={"ch-home-ws-pin" + (ws.openTabIndex !== null ? " open" : "")} aria-hidden />
                  <span className="ch-home-ws-main">
                    <span className="ch-name">{ws.name}</span>
                    {multiServer && <span className="ch-home-ws-srv">{ws.serverName}</span>}
                  </span>
                  {(ws.waiting || ws.unread || ws.activeCount > 0) && (
                    <span className="ch-badges">
                      {ws.waiting && <span className="ch-state-dot waiting" title="Waiting for you" aria-label="Waiting for you" />}
                      {ws.unread && <span className="unread-dot" title="Unread" aria-label="Unread" />}
                      {ws.activeCount > 0 && (
                        <span className="ch-badge-count" title={`${ws.activeCount} active`}>
                          {ws.activeCount}
                        </span>
                      )}
                    </span>
                  )}
                </button>
              ))}
            </div>
          ) : (
            <div className="ch-home-empty">
              {connected ? "Open a folder to add a workspace." : "Connecting…"}
            </div>
          )}
        </section>
      </div>

      <div className="ch-home-foot">
        <button type="button" className="ch-home-foot-btn" disabled={!connected} onClick={props.onOpenFolder}>
          <span>Open Folder…</span>
          <span className="menu-key">⌘O</span>
        </button>
        <div className="ch-home-foot-links">
          <button type="button" className="link-button" onClick={props.onNewWindow}>
            New Window
          </button>
          <span aria-hidden>·</span>
          <button type="button" className="link-button" onClick={props.onShortcuts}>
            Shortcuts
          </button>
        </div>
      </div>
    </>
  );
}

type SidebarMenu =
  | { kind: "channel"; channel: Channel; x: number; y: number }
  | { kind: "session"; item: ChannelLiveSession; x: number; y: number };
type RenameState = { channel: Channel; value: string; error: string; busy: boolean };
type DeleteState = { channel: Channel; error: string; busy: boolean };

export function WorkspaceSidebar(props: Extract<ChannelSidebarProps, { mode: "workspace" }>) {
  const [visibility, setVisibility] = useState<"private" | "public">("private");
  const [creating, setCreating] = useState(false);
  const [override, setOverride] = useState<Folder>();
  const [sharedOverride, setSharedOverride] = useState("");
  const homeFolder = folderOf(props.link, props.dir);
  const proposed = override ?? destination(homeFolder);
  const [createValue, setCreateValue] = useState("");
  const [createError, setCreateError] = useState("");
  const [creatingBusy, setCreatingBusy] = useState(false);
  const [renaming, setRenaming] = useState<RenameState | null>(null);
  const [deleting, setDeleting] = useState<DeleteState | null>(null);
  const [menu, setMenu] = useState<SidebarMenu | null>(null);
  const [renameSession, setRenameSession] = useState<Session | null>(null);
  const [preview, setPreview] = useState<{ name: string; rect: DOMRect } | null>(null);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const hidePreview = () => {
    clearTimeout(hoverTimer.current);
    setPreview(null);
  };
  useEffect(() => {
    window.addEventListener("blur", hidePreview);
    return () => {
      clearTimeout(hoverTimer.current);
      window.removeEventListener("blur", hidePreview);
    };
  }, []);
  useEffect(hidePreview, [menu, renameSession, props.activeThread, props.activeChannelId]);
  const [optimisticOrder, setOptimisticOrder] = useState<string[] | null>(null);
  const [collapsedChannels, setCollapsedChannels] = useState<Set<string>>(() => readCollapsedChannels() ?? new Set());

  const workspaceKey = `${props.link.key}\n${props.dir}`;
  const workspaceKeyRef = useRef(workspaceKey);
  workspaceKeyRef.current = workspaceKey;
  const mountedRef = useRef(true);

  const listRef = useRef<HTMLDivElement>(null);
  const createEsc = useRef(false);
  const renameEsc = useRef(false);
  const focusChannelRef = useRef<string | null>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const createReq = useRef(0);
  const renameReq = useRef(0);
  const deleteReq = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    createReq.current += 1;
    renameReq.current += 1;
    deleteReq.current += 1;
    createEsc.current = false;
    renameEsc.current = false;
    focusChannelRef.current = null;
    returnFocus.current = null;
    setCreating(false);
    setCreateValue("");
    setCreateError("");
    setCreatingBusy(false);
    setRenaming(null);
    setDeleting(null);
    setMenu(null);
    setOptimisticOrder(null);
    const saved = readCollapsedChannels();
    if (saved) setCollapsedChannels(saved);
  }, [workspaceKey]);

  useEffect(() => {
    if (renaming !== null || !focusChannelRef.current) return;
    const targetId = focusChannelRef.current;
    focusChannelRef.current = null;
    const rows = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-channel-id]") ?? [])];
    rows.find((el) => el.dataset.channelId === targetId)?.focus();
  }, [renaming]);

  useEffect(() => {
    setOptimisticOrder(null);
  }, [props.link.channels]);

  const closeMenu = (restoreFocus = false) => {
    setMenu(null);
    if (restoreFocus) returnFocus.current?.focus();
  };

  useEffect(() => {
    if (!menu) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      closeMenu(true);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [menu]);

  const setChannelCollapsed = (channelId: string, nextCollapsed: boolean) => {
    const key = collapsedChannelKey(props.link.key, props.dir, channelId);
    setCollapsedChannels((prev) => {
      const base = readCollapsedChannels() ?? prev;
      if (base.has(key) === nextCollapsed && prev.has(key) === nextCollapsed) return prev;
      const next = new Set(base);
      if (nextCollapsed) next.add(key);
      else next.delete(key);
      writeCollapsedChannels(next);
      return next;
    });
  };

  const allChannels = channelsForWorkspace(props.link.channels, props.dir);
  const general = allChannels[0];
  const serverCustom = allChannels.slice(1);
  const customChannels = optimisticOrder ? byOrder(serverCustom, (c) => c.id, optimisticOrder) : serverCustom;
  const orderedChannels = [general, ...customChannels];
  const effectiveActiveId = orderedChannels.some((c) => c.id === props.activeChannelId)
    ? props.activeChannelId
    : GENERAL_CHANNEL_ID;
  const multi = useContext(MultiplayerContext);
  const sessions = props.link.status === "connected" && props.link.sessions ? props.link.sessions : [];
  const liveSessions = multi ? sessions.filter(s => !multi.archived.has(s.name)) : sessions;
  const liveBotPosts = props.link.status === "connected" ? props.link.botPosts : null;
  const liveByChannel = liveSessionsByChannel(liveSessions, props.link.channels, props.dir);
  const activeLiveName = props.activeThread?.kind === "live" ? props.activeThread.name : null;

  // History and jump-to-session can select a row outside the visible part of the list.
  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [effectiveActiveId, activeLiveName]);

  // Freeze the initial order. Status updates change dots, never the target under the pointer.
  const [orders, setOrders] = useState(new Map<string, string[]>());
  const orderKey = (id: string) => "blimp.order." + channelKey(props.link.key, props.dir, id);
  const sorted = (id: string, items: ChannelLiveSession[]) =>
    byOrder(items, (item) => item.session.name, orders.get(id) ?? readLocal(orderKey(id)).split("\n"));
  useEffect(() => {
    if (!liveSessions.length) return;
    const next = new Map(orders);
    let changed = false;
    for (const [id, items] of liveByChannel) {
      const names = sorted(id, items).map((x) => x.session.name);
      if (names.join("\n") === orders.get(id)?.join("\n")) continue;
      next.set(id, names);
      changed = true;
    }
    if (changed) setOrders(next);
  }, [props.link.sessions, props.link.channels]);

  const markChannelRead = async (channelId: string) => {
    const { link, dir } = props;
    const api = link.api;
    if (!api) return;
    const ids = new Set<string>();
    const coord = findChannelCoordinator(liveSessions, dir, channelId);
    if (coord?.unread && coord.sessionId) ids.add(coord.sessionId);
    for (const item of buildChannelThreads(channelId, liveSessions, props.conversations, link.channels, dir)) {
      if (item.kind === "archived") {
        if (item.conversation.unread) ids.add(item.conversation.sessionId);
      } else if (item.session.unread) {
        writeLocal(unreadKey(link.key, item.session), "");
        if (item.session.sessionId) ids.add(item.session.sessionId);
      }
    }
    link.refreshLocalSessions();
    const posts = botPostsForChannel(liveBotPosts, dir, channelId).filter((p) => p.unread);
    await Promise.all([
      ...[...ids].map((id) => api.seen(id)),
      posts.length && api.markBotPostsSeen({ ids: posts.map((p) => p.id) }),
    ]);
    if (ids.size) props.onRefreshConvs?.();
  };
  const report = (e: unknown) => props.onNotice(errorText(e));
  const previewSession = preview && liveSessions.find((s) => s.name === preview.name);
  const workspaceName = multi?.workspace ?? workspaceDisplayName(props.dir, props.link.home);
  const canCreate = multi?.canCreate ?? (props.link.channels !== null && !!props.link.api);
  const newChannelTitle = multi ? "New channel" :
    props.link.channels === null
      ? "Update blimpd to create channels"
      : !props.link.api
        ? "Not connected"
        : "New channel";

  const openCreate = () => {
    createReq.current += 1;
    renameReq.current += 1;
    createEsc.current = false;
    renameEsc.current = false;
    setRenaming(null);
    setMenu(null);
    setCreatingBusy(false);
    setCreateValue("");
    setCreateError("");
    setVisibility("private");
    setOverride(undefined);
    setSharedOverride("");
    setCreating(true);
  };

  const submitCreate = async () => {
    if (creatingBusy) return;
    const val = createValue.trim();
    if (!val) {
      setCreateError("Enter a channel name.");
      return;
    }
    if (!multi && !props.link.api) {
      setCreateError("Not connected.");
      return;
    }
    const reqWorkspace = workspaceKey;
    const reqId = ++createReq.current;
    setCreatingBusy(true);
    setCreateError("");
    try {
      if (!multi && props.locations && folderKey(proposed) !== folderKey(homeFolder)) {
        await checkFolder(props.locations.links.get(proposed.server), proposed);
        if (!override && folderKey(destination(homeFolder)) !== folderKey(proposed)) throw new Error("Run on changed. Check the destination.");
      }
      const ch = await (multi ? multi.create(val, visibility, sharedOverride) : props.link.api!.createChannel(props.dir, val));
      if (!multi && override) saveRun(homeFolder, override, ch.id);
      if (!mountedRef.current || workspaceKeyRef.current !== reqWorkspace || createReq.current !== reqId) return;
      setCreating(false);
      setCreateValue("");
      setCreateError("");
      setCreatingBusy(false);
      props.onSelectChannel(ch.id);
    } catch (e) {
      if (!mountedRef.current || workspaceKeyRef.current !== reqWorkspace || createReq.current !== reqId) return;
      setCreateError(errorText(e));
      setCreatingBusy(false);
    }
  };

  const submitRename = async (state: RenameState, restoreFocus = false) => {
    if (state.busy) return;
    const val = state.value.trim();
    if (!val) {
      setRenaming((r) => (r && r.channel.id === state.channel.id ? { ...r, error: "Enter a channel name." } : r));
      return;
    }
    if (val === state.channel.name) {
      if (restoreFocus) focusChannelRef.current = state.channel.id;
      setRenaming(null);
      return;
    }
    if (!props.link.api) {
      setRenaming((r) => (r && r.channel.id === state.channel.id ? { ...r, error: "Not connected." } : r));
      return;
    }
    const reqWorkspace = workspaceKey;
    const reqId = ++renameReq.current;
    setRenaming((r) => (r && r.channel.id === state.channel.id ? { ...r, busy: true, error: "" } : r));
    try {
      await props.link.api.renameChannel(state.channel.id, props.dir, val);
      if (!mountedRef.current || workspaceKeyRef.current !== reqWorkspace || renameReq.current !== reqId) return;
      if (restoreFocus) focusChannelRef.current = state.channel.id;
      setRenaming(null);
    } catch (e) {
      if (!mountedRef.current || workspaceKeyRef.current !== reqWorkspace || renameReq.current !== reqId) return;
      setRenaming((r) =>
        r && r.channel.id === state.channel.id ? { ...r, busy: false, error: errorText(e) } : r,
      );
    }
  };

  const handleReorder = async (from: number, to: number) => {
    if (!props.link.api) return;
    const reqWorkspace = workspaceKey;
    const nextIds = moved(customChannels, from, to).map((c) => c.id);
    setOptimisticOrder(nextIds);
    try {
      await props.link.api.reorderChannels(props.dir, nextIds);
    } catch (e) {
      if (!mountedRef.current || workspaceKeyRef.current !== reqWorkspace) return;
      setOptimisticOrder(null);
      props.onNotice(`Couldn't reorder channels: ${errorText(e)}`);
    }
  };

  const confirmDelete = async () => {
    if (!deleting || deleting.busy) return;
    if (!props.link.api) {
      setDeleting((d) => (d ? { ...d, error: "Not connected." } : null));
      return;
    }
    const reqWorkspace = workspaceKey;
    const reqId = ++deleteReq.current;
    const target = deleting.channel;
    setDeleting({ channel: target, error: "", busy: true });
    try {
      await props.link.api.deleteChannel(target.id, props.dir);
      if (!mountedRef.current || workspaceKeyRef.current !== reqWorkspace || deleteReq.current !== reqId) return;
      if (props.activeChannelId === target.id) {
        props.onSelectChannel(GENERAL_CHANNEL_ID);
      }
      setDeleting(null);
    } catch (e) {
      if (!mountedRef.current || workspaceKeyRef.current !== reqWorkspace || deleteReq.current !== reqId) return;
      setDeleting({ channel: target, error: errorText(e), busy: false });
    }
  };

  const onListKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if ((e.target as Element).closest("input")) return;
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") return;
    const options = [...(listRef.current?.querySelectorAll<HTMLElement>("[data-sidebar-option]") ?? [])];
    if (!options.length) return;
    e.preventDefault();
    if (e.key === "Home") return void options[0].focus();
    if (e.key === "End") return void options[options.length - 1].focus();
    const cur = options.indexOf(document.activeElement as HTMLElement);
    const next =
      cur < 0
        ? e.key === "ArrowDown"
          ? options[0]
          : options[options.length - 1]
        : e.key === "ArrowDown"
          ? options[(cur + 1) % options.length]
          : options[(cur - 1 + options.length) % options.length];
    next.focus();
  };

  const renderChannelRow = (ch: Channel) => {
    const isGeneral = ch.id === GENERAL_CHANNEL_ID;
    const chSessions = sorted(ch.id, liveByChannel.get(ch.id) ?? []);
    const attached = props.attached?.find(row => row.local === ch.id);
    const spansServers = props.locations?.bindings.some(b => b.channel.id === ch.id && folderKey(b.source) === folderKey(homeFolder));
    const hasSessions = chSessions.length > 0 || !!attached || !!spansServers;
    const collapsed = hasSessions && collapsedChannels.has(collapsedChannelKey(props.link.key, props.dir, ch.id));
    const expandedWithSessions = hasSessions && !collapsed;

    const badges = channelBadges(ch.id, liveSessions, props.conversations, props.link.channels, props.dir, liveBotPosts);
    const hasActiveLive = !!activeLiveName && chSessions.some((item) => item.session.name === activeLiveName);
    const channelIsActive = props.inactive ? !!attached && attached.channel === props.discussion : (hasActiveLive ? collapsed : !activeLiveName && ch.id === effectiveActiveId);

    const shownWaiting = expandedWithSessions ? badges.channelWaiting : badges.waiting;
    const room = multi?.rooms.find(r => r.local === ch.id);
    const group = multi && !room;
    const mentioned = attached?.mentioned || room?.messages.some(m => m.seq > room.readSeq && m.mentions.some(p => p.id === multi?.me));
    const shownUnread = attached?.unread || !!room?.unread || mentioned || (expandedWithSessions ? badges.channelUnread : badges.unread);
    const shownActiveCount = collapsed ? badges.activeCount : 0;

    const badgeNotes = [
      shownWaiting && "waiting for you",
      shownUnread && (badges.botAlert ? "scheduled job alert" : "unread replies"),
      shownActiveCount > 0 && `${shownActiveCount} active`,
    ]
      .filter(Boolean)
      .join(", ");

    const header =
      renaming && renaming.channel.id === ch.id ? (
        <form
          className="ch-inline-form"
          onSubmit={(e) => {
            e.preventDefault();
            void submitRename(renaming, true);
          }}
        >
          <div className="ch-inline-input-wrap">
            <span className="ch-inline-hash" aria-hidden>
              #
            </span>
            <input
              className="ch-inline-input"
              aria-label={`Rename #${ch.name}`}
              value={renaming.value}
              readOnly={renaming.busy}
              autoFocus
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              onFocus={(e) => e.currentTarget.select()}
              onChange={(e) => {
                if (renaming.busy) return;
                const value = e.target.value;
                setRenaming((r) => (r ? { ...r, value, error: "" } : null));
              }}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key !== "Escape") return;
                e.preventDefault();
                renameReq.current += 1;
                renameEsc.current = true;
                focusChannelRef.current = ch.id;
                setRenaming(null);
              }}
              onBlur={() => {
                if (renameEsc.current) {
                  renameEsc.current = false;
                  return;
                }
                if (!renaming.error && !renaming.busy) {
                  if (!renaming.value.trim() || renaming.value.trim() === ch.name) setRenaming(null);
                  else void submitRename(renaming, false);
                }
              }}
            />
          </div>
          {renaming.error && (
            <div className="ch-inline-error" role="alert">
              {renaming.error}
            </div>
          )}
        </form>
      ) : (
        <div
          className={"ch-row ch-ws-row" + (channelIsActive ? " active" : "") + (shownUnread ? " unread" : "")}
          onPointerDown={
            multi || isGeneral || customChannels.length < 2 || !canCreate
              ? undefined
              : (e) => {
                  if ((e.target as Element).closest(".ch-chevron, .ch-add-btn")) return;
                  if (!listRef.current) return;
                  const groupEl = e.currentTarget.closest<HTMLElement>("[data-custom-channel]");
                  if (!groupEl) return;
                  const listEl = listRef.current;
                  startReorder(
                    {
                      button: e.button,
                      clientX: e.clientX,
                      clientY: e.clientY,
                      pointerId: e.pointerId,
                      currentTarget: groupEl,
                    },
                    () => [...listEl.querySelectorAll<HTMLElement>("[data-custom-channel]")],
                    (from, to) => void handleReorder(from, to),
                    "y",
                  );
                }
          }
        >
          <span className="ch-chevron-slot">
            {hasSessions ? (
              <button
                type="button"
                className={"ch-chevron" + (collapsed ? " collapsed" : "")}
                aria-expanded={!collapsed}
                aria-label={`${collapsed ? "Expand" : "Collapse"} #${ch.name}`}
                title={`${collapsed ? "Expand" : "Collapse"} #${ch.name}`}
                onClick={() => setChannelCollapsed(ch.id, !collapsed)}
              >
                <Icon name="chev" />
              </button>
            ) : (
              <span className="ch-chevron-spacer" aria-hidden />
            )}
          </span>
          <button
            type="button"
            role="option"
            data-sidebar-option="true"
            data-channel-id={ch.id}
            aria-selected={channelIsActive}
            className="ch-row-main"
            title={badgeNotes ? `#${ch.name} (${badgeNotes})` : `#${ch.name}`}
            onClick={() => props.onSelectChannel(ch.id)}
            onContextMenu={(e) => {
              e.preventDefault();
              e.stopPropagation();
              returnFocus.current = e.currentTarget;
              setMenu({ kind: "channel", channel: ch, x: e.clientX, y: e.clientY });
            }}
            onKeyDown={(e) => {
              if (e.key === "ArrowLeft" && hasSessions && !collapsed) {
                e.preventDefault();
                e.stopPropagation();
                setChannelCollapsed(ch.id, true);
                return;
              }
              if (e.key === "ArrowRight" && hasSessions && collapsed) {
                e.preventDefault();
                e.stopPropagation();
                setChannelCollapsed(ch.id, false);
                return;
              }
              if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
                e.preventDefault();
                e.stopPropagation();
                const r = e.currentTarget.getBoundingClientRect();
                returnFocus.current = e.currentTarget;
                setMenu({ kind: "channel", channel: ch, x: r.left + 12, y: r.bottom + 2 });
              }
            }}
          >
            {attached ? <span className="ch-hash" role="img" aria-label="Channel with participants"><Icon name="person" /></span> :
              room?.visibility === "private" ?
              <span className="ch-hash" role="img" aria-label="Private channel"><Icon name="lock" /></span> :
              <span className="ch-hash" aria-hidden>#</span>}
            <span className="ch-name">{ch.name}</span>
            {mentioned && <span className="mp-tag" aria-label="Unread mention">@</span>}
            <DraftMark id={channelKey(props.link.key, multi ? "" : props.dir, ch.id)} />
            {(shownWaiting || shownUnread || shownActiveCount > 0) && (
              <span className="ch-badges">
                {shownWaiting && (
                  <span className="ch-state-dot waiting" title="Waiting for you" aria-label="Waiting for you" />
                )}
                {shownUnread && (
                  <span
                    className="unread-dot"
                    title={badges.botAlert ? "Scheduled job needs attention" : "Unread replies"}
                    aria-label={badges.botAlert ? "Scheduled job needs attention" : "Unread replies"}
                  />
                )}
                {shownActiveCount > 0 && (
                  <span className="ch-badge-count" title={`${shownActiveCount} active`}>
                    {shownActiveCount}
                  </span>
                )}
              </span>
            )}
          </button>
          <button
            type="button"
            className="ch-add-btn"
            title={`New ${attached ? "private " : ""}session in #${ch.name}`}
            aria-label={`New ${attached ? "private " : ""}session in #${ch.name}`}
            disabled={!multi && !props.link.api}
            onClick={() => props.onNewSessionInChannel(ch.id)}
          >
            <Icon name="plus" />
          </button>
        </div>
      );

    return (
      <div key={ch.id} className="ch-group" data-custom-channel={isGeneral || props.threadsOnly ? undefined : "true"}>
        {props.threadsOnly ? null : group ? <div className="ch-section-head"><span className="ch-section-label">{ch.name}</span></div> : header}
        {expandedWithSessions && (
          <div className="ch-threads">
            {chSessions.map((item) => {
              const s = item.session;
              const remote = !!multi && s.kind === "shared";
              const isThreadActive = !props.inactive && activeLiveName === s.name;
              const isWaiting = s.state === "waiting";
              const isUnread = !!s.unread;
              const waitText = isWaiting ? waitingSummary(s) : "";
              return (
                <div
                  key={s.name}
                  data-channel-session={s.name}
                  onMouseEnter={(e) => {
                    if (remote || e.buttons || menu) return;
                    const row = e.currentTarget;
                    hidePreview();
                    hoverTimer.current = setTimeout(() => {
                      if (row.matches(":hover")) setPreview({ name: s.name, rect: row.getBoundingClientRect() });
                    }, 450);
                  }}
                  onMouseLeave={hidePreview}
                  onPointerDown={(e) => {
                    hidePreview();
                    if (chSessions.length < 2 || (e.target as Element).closest(".ch-thread-x")) return;
                    const group = e.currentTarget.parentElement!;
                    startReorder(e, () => [...group.querySelectorAll<HTMLElement>(".ch-thread-row")], (from, to) => {
                      const names = moved(chSessions.map((x) => x.session.name), from, to);
                      setOrders((prev) => new Map(prev).set(ch.id, names));
                      writeLocal(orderKey(ch.id), names.join("\n"));
                    }, "y");
                  }}
                  className={
                    "ch-thread-row" +
                    (isThreadActive ? " active" : "") +
                    (isWaiting ? " waiting" : "") +
                    (isUnread ? " unread" : "")
                  }
                >
                  <button
                    type="button"
                    role="option"
                    data-sidebar-option="true"
                    aria-selected={isThreadActive}
                    className="ch-thread-main"
                    aria-description={waitText || undefined}
                    onDoubleClick={() => (!multi || (!remote && props.link.api)) && setRenameSession(s)}
                    onAuxClick={(e) => {
                      if (remote || e.button !== 1) return;
                      e.preventDefault();
                      popOutSession(props.link, props.dir, ch.id, s, props.onNotice);
                    }}
                    onClick={() => props.onOpenThread({ kind: "live", name: s.name }, ch.id)}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      returnFocus.current = e.currentTarget;
                      if (remote || (multi && !props.link.api)) return;
                      setMenu({ kind: "session", item, x: e.clientX, y: e.clientY });
                    }}
                    onKeyDown={(e) => {
                      if (remote || (multi && !props.link.api)) return;
                      if (e.key !== "ContextMenu" && !(e.shiftKey && e.key === "F10")) return;
                      e.preventDefault();
                      e.stopPropagation();
                      const r = e.currentTarget.getBoundingClientRect();
                      returnFocus.current = e.currentTarget;
                      setMenu({ kind: "session", item, x: r.left + 12, y: r.bottom + 2 });
                    }}
                  >
                    <LiveThreadMark session={s} showLogo />
                    <span className="ch-thread-title">{item.title}</span>
                    {spansServers && <small>{props.link.name}</small>}
                    {multi?.sessionServer?.(s.name) && <small>{multi.sessionServer(s.name)}</small>}
                    {multi?.threads.get(s.name)?.messages.some(m => m.seq > multi.threads.get(s.name)!.seen &&
                      m.mentions.includes(multi.me)) && <span className="mp-tag" aria-label="Unread session mention">@</span>}
                    <DraftMark id={sessionKey(props.link.key, s)} />
                  </button>
                  <button
                    type="button"
                    hidden={remote ? !room : !!multi && !props.link.api}
                    className="ch-thread-x"
                    title={remote ? "Archive on this device" : "Archive"}
                    aria-label={`Archive ${item.title}`}
                    disabled={!remote && !props.link.api}
                    onClick={() => props.onArchiveSession(s)}
                  >
                    <Icon name="close" />
                  </button>
                </div>
              );
            })}
          </div>
        )}
        {spansServers && !collapsed && props.locations && props.onRemote && <RemoteHistory loc={props.locations} home={homeFolder} channel={ch} open={props.onRemote}/>}
        {attached && <div ref={attached.rows} className="mp-linked" hidden={collapsed} />}
      </div>
    );
  };

  return (
    <>
      <div className="ch-head" hidden={props.embedded}>
        <span className="ch-head-title" title={multi?.workspace ?? tildify(props.dir, props.link.home)}>
          {workspaceName}
        </span>
        {props.multiServer && (
          <span className="ch-server-pill" title={props.link.key}>
            {props.link.name}
          </span>
        )}
      </div>

      {renameSession && <RenameSession link={props.link} session={renameSession} close={() => setRenameSession(null)} />}
      {preview && previewSession && <SessionPreview key={preview.name} link={props.link} session={previewSession} rect={preview.rect} />}
      <div ref={listRef} className="ch-list" onScroll={hidePreview}>
        <div className="ch-section-head" hidden={props.embedded || (!!multi && !multi.rooms.length && !canCreate)}>
          <span className="ch-section-label">Channels</span>
          <button
            type="button"
            className="icon-button small ch-section-add"
            hidden={!!multi && !canCreate}
            aria-label="New channel"
            disabled={!canCreate}
            title={newChannelTitle}
            onClick={openCreate}
          >
            <Icon name="plus" />
          </button>
        </div>
        <div className="ch-list-items" role="listbox" aria-label="Channels" onKeyDown={onListKeyDown}>
          {(!multi || multi.rooms.some(r => r.local === general.id)) && renderChannelRow(general)}
          {customChannels.map((ch) => (!props.onlyChannel || props.onlyChannel === ch.id) && renderChannelRow(ch))}
        </div>
        {props.attached?.map(row => !row.local && <div key={row.channel} ref={row.rows} className="mp-linked" />)}
        {creating ? (
          <form
            className="ch-inline-form"
            onSubmit={(e) => {
              e.preventDefault();
              void submitCreate();
            }}
          >
            <div className="ch-inline-input-wrap">
              <span className="ch-inline-hash" aria-hidden>
                #
              </span>
              <input
                className="ch-inline-input"
                placeholder="new-channel"
                aria-label="New channel name"
                value={createValue}
                readOnly={creatingBusy}
                autoFocus
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                onChange={(e) => {
                  if (creatingBusy) return;
                  setCreateValue(e.target.value);
                  if (createError) setCreateError("");
                }}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key !== "Escape" || creatingBusy) return;
                  e.preventDefault();
                  createReq.current += 1;
                  createEsc.current = true;
                  setCreating(false);
                  setCreatingBusy(false);
                  setCreateValue("");
                  setCreateError("");
                }}
                onBlur={() => {
                  if (createEsc.current) {
                    createEsc.current = false;
                    return;
                  }
                  if (!props.locations && !multi && !creatingBusy && !createError && !createValue.trim()) {
                    setCreating(false);
                  }
                }}
              />
            </div>
            {props.locations && <div className="run-preview">
              <b>{workspaceName} · Only you</b>
              <div>Saved on {props.link.name} · {props.dir}</div>
              <RunSelect title="Run on" loc={props.locations} home={homeFolder} value={override} change={setOverride}/>
              <div>New sessions · {props.locations.links.get(proposed.server)?.name ?? proposed.name} · {proposed.dir}</div>
              <button className="ch-topbar-btn" disabled={creatingBusy}>Create channel</button>
              <button className="ch-topbar-btn" type="button" disabled={creatingBusy} onClick={() => setCreating(false)}>Cancel</button>
            </div>}
            {multi && <div className="mp-visibility">
              <p>{multi.workspace} · Saved on Urby</p>
              {multi.runSelect?.(sharedOverride, setSharedOverride)}
              <label><input type="radio" name="visibility" checked={visibility === "public"}
                onChange={() => setVisibility("public")}/> Public</label>
              <label><input type="radio" name="visibility" checked={visibility === "private"}
                onChange={() => setVisibility("private")}/> Private</label>
              <p>{visibility === "public" ? "Everyone in this workspace, including future members, can read all posts and channel sessions." :
                "Only you and people you add can read the channel and its sessions."}</p>
              <button className="ch-topbar-btn" disabled={creatingBusy}>Create channel</button>
              <button className="ch-topbar-btn" type="button" disabled={creatingBusy} onClick={() => setCreating(false)}>Cancel</button>
            </div>}
            {createError && (
              <div className="ch-inline-error" role="alert">
                {createError}
              </div>
            )}
          </form>
        ) : (
          <button
            type="button"
            hidden={!!multi && !canCreate}
            className="ch-add-row"
            disabled={!canCreate}
            title={newChannelTitle}
            onClick={openCreate}
          >
            <Icon name="plus" />
            <span>New channel</span>
          </button>
        )}
      </div>

      {menu &&
        typeof document !== "undefined" &&
        createPortal(
          <>
            <div
              className="menu-scrim"
              onClick={() => closeMenu(false)}
              onContextMenu={(e) => {
                e.preventDefault();
                closeMenu(false);
              }}
            />
            {menu.kind === "channel" ? (
              <div
                className="menu context-menu"
                role="menu"
                aria-label={`#${menu.channel.name}`}
                style={{ left: menu.x, top: menu.y }}
                ref={(el) => {
                  if (!el) return;
                  el.style.left = `${Math.max(4, Math.min(menu.x, innerWidth - el.offsetWidth - 4))}px`;
                  el.style.top = `${Math.max(4, Math.min(menu.y, innerHeight - el.offsetHeight - 4))}px`;
                }}
              >
                {multi ? (
                  <button type="button" role="menuitem" autoFocus onClick={() => {
                    closeMenu(false);
                    multi.channelSettings(menu.channel.id);
                  }}>Channel settings</button>
                ) : (
                  <button type="button" role="menuitem" autoFocus disabled={!props.link.api} onClick={() => {
                    closeMenu(false);
                    void markChannelRead(menu.channel.id).catch(report);
                  }}>Mark all as read</button>
                )}
                {props.onRunSettings && <button type="button" role="menuitem" onClick={() => {
                  closeMenu(false);
                  props.onRunSettings?.(menu.channel);
                }}>{props.onChannelSettings ? "Run on…" : "Channel settings"}</button>}
                {props.onChannelSettings && (
                  <button type="button" role="menuitem" onClick={() => {
                    closeMenu(false);
                    props.onChannelSettings?.(menu.channel);
                  }}>Channel settings</button>
                )}
                {!multi && menu.channel.id !== GENERAL_CHANNEL_ID && (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      disabled={!props.link.api}
                      onClick={() => {
                        const target = menu.channel;
                        closeMenu(false);
                        createReq.current += 1;
                        renameReq.current += 1;
                        createEsc.current = false;
                        renameEsc.current = false;
                        setCreating(false);
                        setCreatingBusy(false);
                        setRenaming({ channel: target, value: target.name, error: "", busy: false });
                      }}
                    >
                      Rename…
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      disabled={!props.link.api}
                      onClick={() => {
                        const target = menu.channel;
                        closeMenu(false);
                        setDeleting({ channel: target, error: "", busy: false });
                      }}
                    >
                      Delete…
                    </button>
                  </>
                )}
              </div>
            ) : (
              (() => {
                const currentItem =
                  orderedChannels
                    .flatMap((c) => liveByChannel.get(c.id) ?? [])
                    .find((x) => x.session.name === menu.item.session.name) ?? menu.item;
                const session = currentItem.session;
                const moveTargets = orderedChannels.filter((dest) => dest.id !== currentItem.channelId);
                return (
                  <div
                    className="menu context-menu"
                    role="menu"
                    aria-label={currentItem.title}
                    style={{ left: menu.x, top: menu.y }}
                    ref={(el) => {
                      if (!el) return;
                      el.style.left = `${Math.max(4, Math.min(menu.x, innerWidth - el.offsetWidth - 4))}px`;
                      el.style.top = `${Math.max(4, Math.min(menu.y, innerHeight - el.offsetHeight - 4))}px`;
                    }}
                  >
                    <button
                      type="button"
                      role="menuitem"
                      autoFocus
                      disabled={!props.link.api}
                      onClick={() => {
                        const target = currentItem.session;
                        closeMenu(false);
                        props.onTogglePinSession(target);
                      }}
                    >
                      {currentItem.pinned ? "Unpin thread" : "Pin thread"}
                    </button>
                    <SessionMenuItems link={props.link} session={session} close={() => closeMenu(false)}
                      rename={setRenameSession} notice={props.onNotice} />
                    {!multi && orderedChannels.length > 1 && moveTargets.length > 0 && (
                      <>
                        <div className="menu-sep" role="separator" />
                        {moveTargets.map((dest) => (
                          <button
                            key={dest.id}
                            type="button"
                            role="menuitem"
                            disabled={!props.link.api}
                            onClick={() => {
                              const target = currentItem.session;
                              closeMenu(false);
                              props.onMoveSessionToChannel(target, dest.id);
                            }}
                          >
                            Move to #{dest.name}
                          </button>
                        ))}
                      </>
                    )}
                    <div className="menu-sep" role="separator" />
                    <button
                      type="button"
                      role="menuitem"
                      disabled={!props.link.api}
                      onClick={() => {
                        const target = currentItem.session;
                        closeMenu(false);
                        props.onArchiveSession(target);
                      }}
                    >
                      Archive
                    </button>
                  </div>
                );
              })()
            )}
          </>,
          document.body,
        )}

      {deleting && (
        <Dialog
          className="ask"
          onClose={() => {
            if (!deleting.busy) setDeleting(null);
          }}
        >
          <p className="ask-text">
            Delete <b>#{deleting.channel.name}</b>? Threads in #{deleting.channel.name} will move to #general.
          </p>
          {deleting.error && <p className="dialog-error">{deleting.error}</p>}
          <div className="dialog-actions">
            <button type="button" disabled={deleting.busy} onClick={() => setDeleting(null)}>
              Cancel
            </button>
            <button type="button" className="primary danger" autoFocus disabled={deleting.busy} onClick={() => void confirmDelete()}>
              {deleting.busy ? "Deleting…" : "Delete"}
            </button>
          </div>
        </Dialog>
      )}
    </>
  );
}
