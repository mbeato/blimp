import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import type { Channel, Conversation } from "../lib/api";
import { channelBadges, channelsForWorkspace, GENERAL_CHANNEL_ID } from "../lib/channels";
import { errorText, type ServerLink } from "../lib/connection";
import { baseName } from "../lib/files";
import { home, workspaceDisplayName, type HomeWorkspaceSummary } from "../lib/home";
import { byOrder, moved, startReorder } from "../lib/reorder";
import { tildify } from "../lib/sessions";
import { AssistantGroup } from "./AssistantGroup";
import { Icon } from "./ChatIcons";
import { Dialog } from "./Dialog";
import { ServerDot, ServerSwitcher } from "./ServerSwitcher";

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
      link: ServerLink;
      dir: string;
      multiServer: boolean;
      activeChannelId: string;
      conversations: Conversation[];
      onSelectChannel: (channelId: string) => void;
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

type ChannelMenu = { channel: Channel; x: number; y: number };
type RenameState = { channel: Channel; value: string; error: string; busy: boolean };
type DeleteState = { channel: Channel; error: string; busy: boolean };

function WorkspaceSidebar(props: Extract<ChannelSidebarProps, { mode: "workspace" }>) {
  const [creating, setCreating] = useState(false);
  const [createValue, setCreateValue] = useState("");
  const [createError, setCreateError] = useState("");
  const [creatingBusy, setCreatingBusy] = useState(false);
  const [renaming, setRenaming] = useState<RenameState | null>(null);
  const [deleting, setDeleting] = useState<DeleteState | null>(null);
  const [ctx, setCtx] = useState<ChannelMenu | null>(null);
  const [optimisticOrder, setOptimisticOrder] = useState<string[] | null>(null);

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
    setCtx(null);
    setOptimisticOrder(null);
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
    setCtx(null);
    if (restoreFocus) returnFocus.current?.focus();
  };

  useEffect(() => {
    if (!ctx) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      closeMenu(true);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [ctx]);

  const allChannels = channelsForWorkspace(props.link.channels, props.dir);
  const general = allChannels[0];
  const serverCustom = allChannels.slice(1);
  const customChannels = optimisticOrder ? byOrder(serverCustom, (c) => c.id, optimisticOrder) : serverCustom;
  const orderedChannels = [general, ...customChannels];
  const effectiveActiveId = orderedChannels.some((c) => c.id === props.activeChannelId)
    ? props.activeChannelId
    : GENERAL_CHANNEL_ID;
  const liveSessions = props.link.status === "connected" && props.link.sessions ? props.link.sessions : [];
  const liveBotPosts = props.link.status === "connected" ? props.link.botPosts : null;

  const workspaceName = workspaceDisplayName(props.dir, props.link.home);
  const canCreate = props.link.channels !== null && !!props.link.api;
  const newChannelTitle =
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
    setCtx(null);
    setCreatingBusy(false);
    setCreateValue("");
    setCreateError("");
    setCreating(true);
  };

  const submitCreate = async () => {
    if (creatingBusy) return;
    const val = createValue.trim();
    if (!val) {
      setCreateError("Enter a channel name.");
      return;
    }
    if (!props.link.api) {
      setCreateError("Not connected.");
      return;
    }
    const reqWorkspace = workspaceKey;
    const reqId = ++createReq.current;
    setCreatingBusy(true);
    setCreateError("");
    try {
      const ch = await props.link.api.createChannel(props.dir, val);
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
    const options = [...(listRef.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])];
    if (!options.length) return;
    e.preventDefault();
    if (e.key === "Home") return void options[0].focus();
    if (e.key === "End") return void options[options.length - 1].focus();
    const cur = options.indexOf(document.activeElement as HTMLElement);
    const next =
      e.key === "ArrowDown"
        ? options[(cur + 1 + options.length) % options.length]
        : options[(cur - 1 + options.length) % options.length];
    next.focus();
  };

  const renderChannelRow = (ch: Channel) => {
    const isGeneral = ch.id === GENERAL_CHANNEL_ID;
    if (renaming && renaming.channel.id === ch.id) {
      return (
        <form
          key={ch.id}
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
      );
    }

    const badges = channelBadges(ch.id, liveSessions, props.conversations, props.link.channels, props.dir, liveBotPosts);
    const isActive = ch.id === effectiveActiveId;
    const badgeNotes = [
      badges.waiting && "waiting for you",
      badges.unread && (badges.botAlert ? "scheduled job alert" : "unread replies"),
      badges.activeCount > 0 && `${badges.activeCount} active`,
    ]
      .filter(Boolean)
      .join(", ");

    return (
      <button
        key={ch.id}
        type="button"
        role="option"
        aria-selected={isActive}
        data-channel-id={ch.id}
        data-custom-channel={isGeneral ? undefined : "true"}
        className={"ch-row" + (isActive ? " active" : "") + (badges.unread ? " unread" : "")}
        title={badgeNotes ? `#${ch.name} (${badgeNotes})` : `#${ch.name}`}
        onClick={() => props.onSelectChannel(ch.id)}
        onPointerDown={
          isGeneral || customChannels.length < 2 || !canCreate
            ? undefined
            : (e) => {
                if (!listRef.current) return;
                const listEl = listRef.current;
                startReorder(
                  e,
                  () => [...listEl.querySelectorAll<HTMLElement>("[data-custom-channel]")],
                  (from, to) => void handleReorder(from, to),
                  "y",
                );
              }
        }
        onContextMenu={
          isGeneral
            ? undefined
            : (e) => {
                e.preventDefault();
                e.stopPropagation();
                returnFocus.current = e.currentTarget;
                setCtx({ channel: ch, x: e.clientX, y: e.clientY });
              }
        }
        onKeyDown={
          isGeneral
            ? undefined
            : (e) => {
                if (e.key !== "ContextMenu" && !(e.shiftKey && e.key === "F10")) return;
                e.preventDefault();
                e.stopPropagation();
                const r = e.currentTarget.getBoundingClientRect();
                returnFocus.current = e.currentTarget;
                setCtx({ channel: ch, x: r.left + 12, y: r.bottom + 2 });
              }
        }
      >
        <span className="ch-hash" aria-hidden>
          #
        </span>
        <span className="ch-name">{ch.name}</span>
        {(badges.waiting || badges.unread || badges.activeCount > 0) && (
          <span className="ch-badges">
            {badges.waiting && (
              <span className="ch-state-dot waiting" title="Waiting for you" aria-label="Waiting for you" />
            )}
            {badges.unread && (
              <span
                className="unread-dot"
                title={badges.botAlert ? "Scheduled job needs attention" : "Unread replies"}
                aria-label={badges.botAlert ? "Scheduled job needs attention" : "Unread replies"}
              />
            )}
            {badges.activeCount > 0 && (
              <span className="ch-badge-count" title={`${badges.activeCount} active`}>
                {badges.activeCount}
              </span>
            )}
          </span>
        )}
      </button>
    );
  };

  return (
    <>
      <div className="ch-head">
        <span className="ch-head-title" title={tildify(props.dir, props.link.home)}>
          {workspaceName}
        </span>
        {props.multiServer && (
          <span className="ch-server-pill" title={props.link.key}>
            {props.link.name}
          </span>
        )}
      </div>

      <div ref={listRef} className="ch-list">
        <div className="ch-section-head">
          <span className="ch-section-label">Channels</span>
          <button
            type="button"
            className="icon-button small ch-section-add"
            aria-label="New channel"
            disabled={!canCreate}
            title={newChannelTitle}
            onClick={openCreate}
          >
            <Icon name="plus" />
          </button>
        </div>
        <div className="ch-list-items" role="listbox" aria-label="Channels" onKeyDown={onListKeyDown}>
          {renderChannelRow(general)}
          {customChannels.map((ch) => renderChannelRow(ch))}
        </div>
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
                  if (e.key !== "Escape") return;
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
                  if (!creatingBusy && !createError && !createValue.trim()) {
                    setCreating(false);
                  }
                }}
              />
            </div>
            {createError && (
              <div className="ch-inline-error" role="alert">
                {createError}
              </div>
            )}
          </form>
        ) : (
          <button
            type="button"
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

      {ctx &&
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
            <div
              className="menu context-menu"
              role="menu"
              aria-label={`#${ctx.channel.name}`}
              style={{ left: ctx.x, top: ctx.y }}
              ref={(el) => {
                if (!el) return;
                el.style.left = `${Math.max(4, Math.min(ctx.x, innerWidth - el.offsetWidth - 4))}px`;
                el.style.top = `${Math.max(4, Math.min(ctx.y, innerHeight - el.offsetHeight - 4))}px`;
              }}
            >
              <button
                type="button"
                role="menuitem"
                autoFocus
                disabled={!props.link.api}
                onClick={() => {
                  const target = ctx.channel;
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
                  const target = ctx.channel;
                  closeMenu(false);
                  setDeleting({ channel: target, error: "", busy: false });
                }}
              >
                Delete…
              </button>
            </div>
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
