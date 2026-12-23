import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import blimpInk from "../assets/blimp-ink.svg";
import blimpSilver from "../assets/blimp-silver.svg";
import { sameDir, workspaceSessions } from "../lib/channels";
import type { LinkStatus, ServerLink } from "../lib/connection";
import { baseName } from "../lib/files";
import { home } from "../lib/home";
import { projectKey } from "../lib/place";
import { sessionKey } from "../lib/sessionLocal";
import { startReorder } from "../lib/reorder";
import { tildify } from "../lib/sessions";
import { tabKey, type Tab } from "../lib/tabs";
import { Icon } from "./ChatIcons";
import { ServerDot } from "./ServerSwitcher";

/** Two-character uppercase monogram derived from a folder name, or "~" for the server home folder. */
export function workspaceMonogram(dir: string, homeDir?: string): string {
  if (homeDir && sameDir(dir, homeDir)) return "~";
  const name = baseName(dir) || dir;
  const parts = name.split(/[-_.\s]+/).filter(Boolean);
  if (parts.length >= 2) {
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }
  const word = parts[0] ?? name;
  const clean = word.replace(/[^A-Za-z0-9]/g, "");
  const src = clean || word;
  return src.slice(0, 2).toUpperCase() || "?";
}

type RailMenu = { index: number; name: string; x: number; y: number };

export function WorkspaceRail(props: {
  shared?: boolean;
  canCreateWorkspace?: boolean;
  links: Map<string, ServerLink>;
  linkList: ServerLink[];
  tabs: Tab[];
  active: number;
  connectedCount: number;
  onSelect: (index: number) => void;
  onReorder: (from: number, to: number) => void; // 1-based workspace indices in tabs
  onClose: (index: number) => void;
  onCollaborate?: (index: number) => void;
  onAddFolder: () => void;
  onOpenNews?: () => void;
  newsActive?: boolean;
  newsUnseen?: number;
  onOpenUsage: () => void;
  onManageServers: () => void;
  onWorkspaceSettings?: (index: number) => void;
  onOpenSettings: () => void;
}) {
  const [ctx, setCtx] = useState<RailMenu | null>(null);
  const tilesRef = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);

  // Show a short check only for work we actually saw finish, never on initial load.
  const working = useRef(new Set<string>());
  const [finished, setFinished] = useState(new Map<string, number>());
  useEffect(() => {
    const next = new Set<string>();
    const done: string[] = [];
    for (const link of props.linkList) {
      if (link.status !== "connected") continue;
      for (const s of link.sessions ?? []) {
        const id = sessionKey(link.key, s);
        if (s.state === "working") next.add(id);
        if (s.state === "done" && working.current.has(id)) {
          done.push(projectKey(link.key, s.coordinator?.workspace ?? s.workspaceDir ?? s.dir));
        }
      }
    }
    working.current = next;
    if (done.length) setFinished((old) => new Map([...old, ...done.map((key) => [key, Date.now() + 8000] as const)]));
  }, [props.linkList]);
  useEffect(() => {
    if (!finished.size) return;
    const timeout = setTimeout(() => {
      setFinished(new Map([...finished].filter(([, until]) => until > Date.now())));
    }, Math.max(0, Math.min(...finished.values()) - Date.now()));
    return () => clearTimeout(timeout);
  }, [finished]);

  const homeSummary = home(props.linkList, Date.now());
  const sessionNeedsCount = homeSummary.needs.length;
  const alertCount = homeSummary.alerts.length;
  const needsCount = sessionNeedsCount + alertCount;
  const homeDetail =
    sessionNeedsCount > 0 && alertCount > 0
      ? `${sessionNeedsCount} waiting for you, ${alertCount} scheduled job ${alertCount === 1 ? "alert" : "alerts"}`
      : alertCount > 0
        ? `${alertCount} scheduled job ${alertCount === 1 ? "alert" : "alerts"}`
        : `${sessionNeedsCount} waiting for you`;
  const workspaces = props.tabs.slice(1);
  const multiServer = props.linkList.length > 1;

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

  const serversStatus: LinkStatus =
    props.linkList.length === 0 || props.linkList.some((l) => l.status === "offline")
      ? "offline"
      : props.linkList.some((l) => l.status === "connecting")
        ? "connecting"
        : "connected";

  const serversTitle =
    props.linkList.length === 0
      ? "Servers…"
      : props.connectedCount === props.linkList.length
        ? `Servers (${props.connectedCount} connected)`
        : `Servers (${props.connectedCount}/${props.linkList.length} connected)`;

  return (
    <nav className="ws-rail" aria-label="Workspaces">
      <button
        type="button"
        className={"ws-tile ws-home" + (!props.newsActive && props.active === 0 ? " active" : "")}
        title={needsCount > 0 ? `Home (⌘1) · ${homeDetail}` : "Home (⌘1)"}
        aria-label={needsCount > 0 ? `Home, ${homeDetail}` : "Home"}
        aria-current={!props.newsActive && props.active === 0 ? "page" : undefined}
        onClick={() => props.onSelect(0)}
      >
        <img className="brand-mark-dark" src={blimpSilver} alt="" />
        <img className="brand-mark-light" src={blimpInk} alt="" />
        {needsCount > 0 && (
          <span className="ws-badge" aria-hidden>
            {needsCount > 99 ? "99+" : needsCount}
          </span>
        )}
      </button>

      <div className="ws-divider" role="separator" />

      <div ref={tilesRef} className="ws-tiles">
        {workspaces.map((t, i) => {
          const dir = t.dir;
          if (!dir) return null;
          const tabIndex = i + 1;
          const l = props.links.get(t.server);
          const isHomeDir = !!l?.home && sameDir(dir, l.home);
          const name = props.shared && l ? l.name : isHomeDir ? "~" : baseName(dir) || dir;
          const monogram = workspaceMonogram(props.shared ? name : dir, l?.home);
          const live = l?.status === "connected" && l.sessions ? l.sessions : [];
          const liveBotPosts = l?.status === "connected" && l.botPosts ? l.botPosts : [];
          const sessions = workspaceSessions(live, dir);
          const coordinators = live.filter((s) => s.coordinator?.workspace === dir);
          const tileSessions = [...sessions, ...coordinators];
          const waiting = tileSessions.some((s) => s.state === "waiting");
          const hasUnreadBotAlert = liveBotPosts.some(
            (p) => sameDir(p.workspace, dir) && !!p.unread && (p.status === "attention" || p.status === "error"),
          );
          const unread = !waiting && (tileSessions.some((s) => s.unread) || hasUnreadBotAlert);
          const completed = !waiting && finished.has(tabKey(t));
          const offline = l?.status !== "connected";
          const where = l ? tildify(dir, l.home) : dir;
          const shortcut = tabIndex <= 8 ? ` (⌘${tabIndex + 1})` : "";
          const serverLabel = multiServer ? ` · ${l?.name ?? t.server}` : "";
          const stateSuffix = waiting
            ? " · Waiting for you"
            : completed ? " · Session finished" : unread
              ? hasUnreadBotAlert
                ? " · Scheduled job alert"
                : " · Unread"
              : offline
                ? " · Offline"
                : "";
          const title = props.shared ? name : `${name}${shortcut}\n${where}${serverLabel}${stateSuffix}`;
          const isActive = !props.newsActive && props.active === tabIndex;

          return (
            <button
              key={tabKey(t)}
              type="button"
              data-ws-tile=""
              className={"ws-tile" + (isActive ? " active" : "") + (offline ? " offline" : "")}
              title={title}
              aria-label={`${name}${multiServer && !props.shared ? ` on ${l?.name ?? t.server}` : ""}${waiting ? ", waiting for you" : unread ? (hasUnreadBotAlert ? ", scheduled job alert" : ", unread") : ""}`}
              aria-current={isActive ? "page" : undefined}
              onClick={() => props.onSelect(tabIndex)}
              onPointerDown={(e) => {
                if (props.shared || workspaces.length < 2 || !tilesRef.current) return;
                const container = tilesRef.current;
                startReorder(
                  e,
                  () => [...container.querySelectorAll<HTMLElement>("[data-ws-tile]")],
                  (from, to) => props.onReorder(from + 1, to + 1),
                  "y",
                );
              }}
              onAuxClick={(e) => {
                if (e.button !== 1) return;
                e.preventDefault();
                props.onClose(tabIndex);
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                if (props.shared) return;
                returnFocus.current = e.currentTarget;
                setCtx({ index: tabIndex, name, x: e.clientX, y: e.clientY });
              }}
            >
              <span className="ws-monogram" aria-hidden>
                {monogram}
              </span>
              {completed && <span className="ws-finished" role="img" aria-label="Session finished">✓</span>}
              {waiting && <span className="ws-dot waiting" aria-hidden />}
              {!waiting && unread && <span className="ws-dot unread" aria-hidden />}
            </button>
          );
        })}

        <button
          type="button"
          className="ws-add"
          title={props.canCreateWorkspace ? "Add workspace" : props.shared ? "Join workspace" : "Open Folder… (⌘O)"}
          aria-label={props.canCreateWorkspace ? "Add workspace" : props.shared ? "Join workspace" : "Open Folder"}
          disabled={props.connectedCount === 0}
          onClick={props.onAddFolder}
        >
          <Icon name="plus" />
        </button>
      </div>

      <div className="ws-util">
        {!props.shared && <>
        {props.onOpenNews && (
          <button
            type="button"
            className={"ws-util-btn" + (props.newsActive ? " active" : "")}
            title={props.newsUnseen ? "News · New stories" : "News"}
            aria-label="News"
            aria-current={props.newsActive ? "page" : undefined}
            onClick={props.onOpenNews}
          >
            <svg width="17" height="17" viewBox="0 0 20 20" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
              <path d="M3 3h12v12a2 2 0 0 0 2 2H5a2 2 0 0 1-2-2zM15 7h4v8a2 2 0 0 1-2 2M6 7h6M6 10h6M6 13h4"/>
            </svg>
            {!!props.newsUnseen && <span className="news-dot" />}
          </button>
        )}
        <button
          type="button"
          className="ws-util-btn"
          title="Usage…"
          aria-label="Usage"
          disabled={props.connectedCount === 0}
          onClick={props.onOpenUsage}
        >
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
            <path d="M3 13V8M8 13V3M13 13V6" />
          </svg>
        </button>
        <button
          type="button"
          className="ws-util-btn"
          title={serversTitle}
          aria-label="Manage Servers"
          onClick={props.onManageServers}
        >
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round">
            <rect x="2.5" y="2.5" width="11" height="4.5" rx="1.2" />
            <rect x="2.5" y="9" width="11" height="4.5" rx="1.2" />
          </svg>
          <ServerDot status={serversStatus} />
        </button>
        </>}
        <button
          type="button"
          className="ws-util-btn"
          title="Settings (⌘,)"
          aria-label="Settings"
          onClick={props.onOpenSettings}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
            <path d="M10 2h4l.7 2.6 2.3 1.3 2.6-.7 2 3.5-1.9 1.9v2.8l1.9 1.9-2 3.5-2.6-.7-2.3 1.3L14 22h-4l-.7-2.6L7 18.1l-2.6.7-2-3.5 1.9-1.9v-2.8L2.4 8.7l2-3.5 2.6.7 2.3-1.3Z" />
            <circle cx="12" cy="12" r="3.5" />
          </svg>
        </button>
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
              aria-label={ctx.name}
              style={{ left: ctx.x, top: ctx.y }}
              ref={(el) => {
                if (!el) return;
                el.style.left = `${Math.max(4, Math.min(ctx.x, innerWidth - el.offsetWidth - 4))}px`;
                el.style.top = `${Math.max(4, Math.min(ctx.y, innerHeight - el.offsetHeight - 4))}px`;
              }}
            >
              {props.onWorkspaceSettings && <button type="button" role="menuitem" onClick={() => {
                closeMenu(false);
                props.onWorkspaceSettings!(ctx.index);
              }}>Workspace settings</button>}
              {props.onCollaborate && <button type="button" role="menuitem" onClick={() => {
                closeMenu(false);
                props.onCollaborate!(ctx.index);
              }}>Connect collaboration…</button>}
              <button
                type="button"
                role="menuitem"
                autoFocus
                title="Remove from rail (files on the server are untouched)"
                onClick={() => {
                  const idx = ctx.index;
                  closeMenu(false);
                  props.onClose(idx);
                }}
              >
                Remove workspace
              </button>
            </div>
          </>,
          document.body,
        )}
    </nav>
  );
}
