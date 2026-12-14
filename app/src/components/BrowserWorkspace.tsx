import { useEffect, useReducer, useRef, useState, type ReactElement } from "react";
import type { BrowserTab, Port } from "../lib/api";
import { HOME, hostOf, serverTabTarget } from "../lib/browser";
import type { Action } from "../lib/commands";
import { errorText, type ServerLink } from "../lib/connection";
import { byOrder, moved, replaced, startReorder } from "../lib/reorder";
import { PageView } from "./PageView";
import type { PaneActions } from "./TerminalPane";

const pageIcon = (
  <svg className="page-icon" width="14" height="14" viewBox="0 0 16 16" aria-hidden>
    <circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" />
    <path d="M2.5 8h11M8 2.5c-2 2-2 9 0 11M8 2.5c2 2 2 9 0 11" fill="none" stroke="currentColor" />
  </svg>
);

// Opens a server port in a browser tab (or brings its tab forward); with none, a new browser tab;
// with a server browser tab's address, that address (lib/browser.ts serverTabTarget).
export type PageOpener = (p?: Pick<Port, "port" | "host"> | string) => void;

// Dedicated full-window Browser mode for a single workspace. Owns this workspace's browser tabs,
// drag-to-reorder, sleeping-tab wake, and PageView instances. Stays mounted while hidden so
// forwarded ports and the active tab selection survive switching back to the workspace.
export function BrowserWorkspace(props: {
  link: ServerLink;
  root: string;
  workspaceName: string;
  front: boolean;
  open: boolean;
  pageOrder?: string[];
  onPageOrder: (ids: string[]) => void;
  onOpen: () => void;
  onClose: () => void;
  pages: { current: PageOpener };
  commands: { current: Record<string, Action> };
  onCommands: () => void;
  pane: { current: PaneActions };
  onNotice: (text: string) => void;
}): ReactElement {
  const { link, root } = props;
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const [active, setActive] = useState<string | null>(null);
  const opening = useRef(new Set<string>()).current;
  const gone = useRef(new Set<string>()).current;
  const waking = useRef(new Set<string>()).current;
  const wakeErrors = useRef(new Map<string, string>()).current;
  // In-flight openBrowserTab calls: prevents the auto-exit effect from firing while waiting for the
  // server to return the new tab id.
  const creating = useRef(0);
  const strip = useRef<HTMLDivElement>(null);

  const pages = new Map(
    byOrder(
      link.browserTabs.filter((t) => t.folder === root),
      (t) => t.id,
      props.pageOrder,
    )
      .map((t): [string, BrowserTab] => [`tab:${t.id}`, t])
      .filter(([k]) => !gone.has(k)),
  );

  const activeKey =
    active && (pages.has(active) || opening.has(active) || waking.has(active))
      ? active
      : ([...pages.keys()][0] ?? null);

  const openTab = (url: string) => {
    const api = link.api;
    if (!api) return;
    creating.current += 1;
    props.onOpen();
    api
      .openBrowserTab(root, url)
      .then(
        ({ id }) => {
          const key = `tab:${id}`;
          if (!link.browserTabs.some((t) => t.id === id)) opening.add(key);
          setActive(key);
        },
        (e) => props.onNotice(`Couldn't open a browser tab: ${errorText(e)}`),
      )
      .finally(() => {
        creating.current = Math.max(0, creating.current - 1);
        rerender();
      });
  };

  const openPage: PageOpener = (p) => {
    if (!p) return openTab(HOME);
    if (typeof p === "string") return openTab(p);
    const have = [...pages].find(([, t]) => {
      const to = serverTabTarget(t.url);
      return "port" in to && to.port === p.port;
    });
    if (have) {
      props.onOpen();
      setActive(have[0]);
      return;
    }
    openTab(`http://${p.host === "::1" ? "[::1]" : "localhost"}:${p.port}/`);
  };
  props.pages.current = openPage;

  const closePage = (key: string) => {
    const tab = pages.get(key);
    if (!tab) return;
    void link.api?.closeBrowserTab(tab.id).catch((e) => {
      // Still open on the server: back in the strip.
      gone.delete(key);
      props.onNotice(`Couldn't close the tab: ${errorText(e)}`);
      rerender();
    });
    gone.add(key);
    opening.delete(key);
    const order = [...pages.keys()];
    const rest = order.filter((k) => k !== key);
    const i = order.indexOf(key);
    setActive((a) => (a === key || a === null ? (rest[Math.min(i, rest.length - 1)] ?? null) : a));
    if (rest.length === 0 && creating.current === 0 && opening.size === 0 && waking.size === 0) props.onClose();
    rerender();
  };

  const wakePage = (key: string) => {
    const tab = pages.get(key);
    const api = link.api;
    if (!tab?.asleep || !api || waking.has(key)) return;
    waking.add(key);
    wakeErrors.delete(key);
    api.wakeBrowserTab(tab.id).then(
      ({ id }) => {
        if (!link.browserTabs.some((t) => t.id === id)) opening.add(`tab:${id}`);
        if (props.pageOrder?.includes(tab.id)) props.onPageOrder(replaced(props.pageOrder, tab.id, id)!);
        setActive((a) => (a === key || a === null ? `tab:${id}` : a));
        rerender();
      },
      (e) => {
        waking.delete(key);
        wakeErrors.set(key, errorText(e));
        rerender();
      },
    );
  };

  // Reconcile optimistic sets and keep active aligned with server tab list.
  const pageKeys = [...pages.keys()].join(",");
  const listed = link.browserTabs.map((t) => t.id).join(",");
  useEffect(() => {
    for (const k of opening) if (pages.has(k)) opening.delete(k);
    for (const k of gone) if (!link.browserTabs.some((t) => `tab:${t.id}` === k)) gone.delete(k);
    for (const k of waking) if (k !== active && !pages.has(k)) waking.delete(k);
    if (active === null && activeKey !== null) setActive(activeKey);
    else if (active && !pages.has(active) && !opening.has(active) && !waking.has(active)) {
      setActive([...pages.keys()][0] ?? null);
    }
  }, [pageKeys, listed, active, activeKey, opening.size]);

  // Auto-exit Browser mode when connected and no tabs remain (covers remote closure, failed first
  // tab open, or reloading a saved browserMode workspace whose server tabs are gone).
  const onCloseRef = useRef(props.onClose);
  onCloseRef.current = props.onClose;
  useEffect(() => {
    if (
      props.open &&
      link.status === "connected" &&
      link.browserTabsKnown !== false &&
      pages.size === 0 &&
      creating.current === 0 &&
      opening.size === 0 &&
      waking.size === 0
    ) {
      onCloseRef.current();
    }
  }, [props.open, link.status, link.browserTabsKnown, pages.size, creating.current, opening.size, waking.size]);

  // Register close-tab (⌘W) for App while Browser mode is open.
  const canCloseActive = props.open && !!activeKey && pages.has(activeKey);
  props.commands.current = {
    "close-tab": {
      run: () => activeKey && closePage(activeKey),
      enabled: canCloseActive,
    },
  };
  const onCommandsRef = useRef(props.onCommands);
  onCommandsRef.current = props.onCommands;
  useEffect(() => onCommandsRef.current(), [canCloseActive]);

  // Keep the active browser tab scrolled into view in the horizontal strip.
  useEffect(() => {
    const tab = strip.current?.querySelector(".tab.active");
    if (!strip.current || !tab) return;
    const s = strip.current.getBoundingClientRect();
    const t = tab.getBoundingClientRect();
    if (t.left < s.left) strip.current.scrollLeft -= Math.ceil(s.left - t.left);
    else if (t.right > s.right) strip.current.scrollLeft += Math.ceil(t.right - s.right);
  }, [activeKey, pages.size, props.open, props.front]);

  return (
    <div className="browser-ws" hidden={!props.front || !props.open}>
      <div className="browser-ws-bar">
        <button
          type="button"
          className="browser-ws-back"
          title="Back to workspace (⇧⌘B)"
          onClick={props.onClose}
        >
          <span aria-hidden>←</span>
          <span className="browser-ws-back-name">{props.workspaceName}</span>
        </button>
        <div className="ftabs browser-tabs" role="tablist" ref={strip}>
          {[...pages].map(([key, t]) => {
            const title = t.title || hostOf(t.url) || "New tab";
            return (
              <div
                key={key}
                role="tab"
                aria-selected={key === activeKey}
                className={"tab page-tab" + (key === activeKey ? " active" : "") + (t.asleep ? " asleep" : "")}
                title={`${t.url}${t.openedBy ? "\nOpened by a session" : ""}${t.asleep ? "\nAsleep. It loads again when you open it." : ""}`}
                onMouseDown={(e) => e.button === 0 && setActive(key)}
                onPointerDown={(e) =>
                  startReorder(
                    e,
                    () => [...strip.current!.querySelectorAll<HTMLElement>(".page-tab")],
                    (from, to) => props.onPageOrder(moved([...pages.values()], from, to).map((x) => x.id)),
                  )
                }
                onAuxClick={(e) => e.button === 1 && closePage(key)}
              >
                {pageIcon}
                {t.openedBy && <span className="page-tab-mark" aria-label="Opened by a session" />}
                <span className="tab-title">{title}</span>
                <button
                  type="button"
                  className="tab-close"
                  aria-label={`Close ${title}`}
                  onMouseDown={(e) => e.stopPropagation()}
                  onClick={() => closePage(key)}
                >
                  ×
                </button>
              </div>
            );
          })}
          <button
            type="button"
            className="icon-button small ftabs-new"
            title="New browser tab (⌘T)"
            aria-label="New browser tab"
            onClick={() => openPage()}
          >
            <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden>
              <path d="M6 1.5v9M1.5 6h9" stroke="currentColor" />
            </svg>
          </button>
        </div>
      </div>
      <div className="browser-ws-body">
        {[...pages].map(([key, t]) => (
          <div key={key} className="viewer" hidden={key !== activeKey}>
            <PageView
              tab={t}
              link={link}
              shown={props.front && props.open && key === activeKey}
              targets={() => props.pane.current.targets()}
              onSend={async (to, text) => {
                props.onClose();
                await new Promise<void>((r) => requestAnimationFrame(() => r()));
                await props.pane.current.send(to, text);
              }}
              onNotice={props.onNotice}
              onWake={() => wakePage(key)}
              wakeError={wakeErrors.get(key)}
            />
          </div>
        ))}
        {pages.size === 0 && (
          <div className="empty">{link.status === "offline" ? "Offline" : "Opening browser…"}</div>
        )}
      </div>
    </div>
  );
}
