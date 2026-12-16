import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { errorText, type ServerLink } from "../lib/connection";
import { onPickerMenuKeyDown } from "./usePickerMenu";
import {
  buildDefaultModelOptions,
  fetchServerCatalog,
  readStoredDefaultModel,
  writeStoredDefaultModel,
  type CatalogSnapshot,
  type SelectableDefaultModel,
} from "./ChannelComposer";
import { Icon } from "./ChatIcons";
import { HarnessLogo } from "./HarnessLogo";

export type StartWithOpen = {
  prompt: string;
  anchor: HTMLButtonElement;
  rect: { top: number; bottom: number; left: number; right: number };
};

export type StartedBanner = {
  sessionName: string;
  modelLabel: string;
  channelName?: string;
};

export type StartWithController = {
  open: StartWithOpen | null;
  options: SelectableDefaultModel[];
  loading: boolean;
  starting: boolean;
  lastModel: { kind: string; model?: string } | null;
  started: StartedBanner | null;
  error: string;
  openFor: (code: string, anchor: HTMLButtonElement) => void;
  close: () => void;
  pick: (opt: SelectableDefaultModel) => Promise<void>;
  dismissStarted: () => void;
  dismissError: () => void;
};

const MENU_MIN_WIDTH = 196;
const MENU_ESTIMATED_HEIGHT = 280;
const TOAST_MS = 6000;

export function buildStartSessionRequest(opts: {
  dir: string;
  kind: string;
  model?: string;
  prompt: string;
  channelId?: string;
}): { dir: string; kind: string; model?: string; prompt: string; channelId?: string } | null {
  const prompt = opts.prompt.trim();
  if (!opts.dir || !prompt) return null;
  return {
    dir: opts.dir,
    kind: opts.kind,
    ...(opts.model ? { model: opts.model } : {}),
    prompt,
    ...(opts.channelId ? { channelId: opts.channelId } : {}),
  };
}

export function menuPosition(rect: StartWithOpen["rect"], viewW: number, viewH: number): { top?: number; bottom?: number; right: number } {
  const maxRight = Math.max(8, viewW - MENU_MIN_WIDTH - 8);
  const right = Math.min(maxRight, Math.max(8, Math.round(viewW - rect.right)));
  const spaceBelow = viewH - rect.bottom;
  if (spaceBelow < MENU_ESTIMATED_HEIGHT && rect.top > spaceBelow) {
    return { bottom: Math.max(8, Math.round(viewH - rect.top + 4)), right };
  }
  return { top: Math.max(8, Math.round(rect.bottom + 4)), right };
}

export function useStartWithSession(opts: {
  link: ServerLink;
  dir: string;
  channelId?: string;
  channelName?: string;
  active?: boolean;
  onError?: (msg: string) => void;
}): StartWithController {
  const { link, dir, channelId, channelName, active = true, onError } = opts;
  const [open, setOpen] = useState<StartWithOpen | null>(null);
  const [catalog, setCatalog] = useState<CatalogSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [starting, setStarting] = useState(false);
  const [lastModel, setLastModel] = useState<{ kind: string; model?: string } | null>(() => {
    const stored = readStoredDefaultModel();
    return stored ? { kind: stored.kind, ...(stored.model ? { model: stored.model } : {}) } : null;
  });
  const [started, setStarted] = useState<StartedBanner | null>(null);
  const [error, setError] = useState("");

  const mountedRef = useRef(true);
  const catalogRef = useRef<CatalogSnapshot | null>(null);
  catalogRef.current = catalog;
  const openRef = useRef<StartWithOpen | null>(null);
  openRef.current = open;
  const linkRef = useRef(link);
  linkRef.current = link;
  const dirRef = useRef(dir);
  dirRef.current = dir;
  const channelIdRef = useRef(channelId);
  channelIdRef.current = channelId;
  const channelNameRef = useRef(channelName);
  channelNameRef.current = channelName;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const contextKey = `${link.id}\0${dir}\0${channelId ?? ""}`;
  const contextKeyRef = useRef(contextKey);
  contextKeyRef.current = contextKey;
  const catalogReqRef = useRef(0);
  const startingRef = useRef(false);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const badgeTimersRef = useRef<Map<HTMLButtonElement, ReturnType<typeof setTimeout>>>(new Map());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      for (const t of badgeTimersRef.current.values()) clearTimeout(t);
      badgeTimersRef.current.clear();
    };
  }, []);

  useEffect(() => {
    catalogReqRef.current += 1;
    setOpen(null);
    setLoading(false);
    setStarted(null);
    setError("");
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current);
      toastTimerRef.current = undefined;
    }
    setCatalog((prev) => (prev?.linkId === link.id ? prev : null));
  }, [link.id, dir, channelId]);

  useEffect(() => {
    if (!active) setOpen(null);
  }, [active]);

  const loadCatalog = useCallback(async () => {
    const cur = linkRef.current;
    if (!cur.api || cur.status !== "connected") return;
    const reqId = ++catalogReqRef.current;
    setLoading(true);
    try {
      const next = await fetchServerCatalog(cur.api, cur.id, catalogRef.current);
      if (mountedRef.current && catalogReqRef.current === reqId && next) setCatalog(next);
    } finally {
      if (mountedRef.current && catalogReqRef.current === reqId) setLoading(false);
    }
  }, []);

  const options = useMemo(
    () => (catalog?.linkId === link.id ? buildDefaultModelOptions(catalog.groups, catalog.kinds) : []),
    [catalog, link.id],
  );

  const openFor = useCallback(
    (code: string, anchor: HTMLButtonElement) => {
      const trimmed = code.trim();
      if (!trimmed) return;
      if (openRef.current?.anchor === anchor) {
        setOpen(null);
        return;
      }
      const r = anchor.getBoundingClientRect();
      const stored = readStoredDefaultModel();
      setLastModel(stored ? { kind: stored.kind, ...(stored.model ? { model: stored.model } : {}) } : null);
      setError("");
      setOpen({
        prompt: trimmed,
        anchor,
        rect: { top: r.top, bottom: r.bottom, left: r.left, right: r.right },
      });
      void loadCatalog();
    },
    [loadCatalog],
  );

  const close = useCallback(() => setOpen(null), []);
  const dismissStarted = useCallback(() => {
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current);
      toastTimerRef.current = undefined;
    }
    setStarted(null);
  }, []);
  const dismissError = useCallback(() => setError(""), []);

  const pick = useCallback(async (opt: SelectableDefaultModel) => {
    const target = openRef.current;
    if (!target || startingRef.current) return;
    const cur = linkRef.current;
    const reportError = (msg: string) => {
      if (onErrorRef.current) onErrorRef.current(msg);
      else if (mountedRef.current) setError(msg);
    };
    if (!cur.api || cur.status !== "connected") {
      setOpen(null);
      reportError("Not connected to server.");
      return;
    }
    const body = buildStartSessionRequest({
      dir: dirRef.current,
      kind: opt.kind,
      model: opt.model,
      prompt: target.prompt,
      channelId: channelIdRef.current,
    });
    if (!body) {
      setOpen(null);
      return;
    }
    const reqContext = contextKeyRef.current;
    const reqChannelName = channelNameRef.current;
    const prevBadgeTimer = badgeTimersRef.current.get(target.anchor);
    if (prevBadgeTimer) {
      clearTimeout(prevBadgeTimer);
      badgeTimersRef.current.delete(target.anchor);
    }
    delete target.anchor.dataset.started;
    startingRef.current = true;
    setStarting(true);
    setOpen(null);
    target.anchor.dataset.starting = "";
    try {
      const res = await cur.api.createSession(body);
      writeStoredDefaultModel({
        kind: opt.kind,
        ...(opt.model ? { model: opt.model } : {}),
        label: opt.label,
        harness: opt.harness,
      });
      if (!mountedRef.current || contextKeyRef.current !== reqContext) return;
      setLastModel({ kind: opt.kind, ...(opt.model ? { model: opt.model } : {}) });
      setError("");
      target.anchor.dataset.started = "";
      const badgeTimer = setTimeout(() => {
        if (badgeTimersRef.current.get(target.anchor) === badgeTimer) {
          badgeTimersRef.current.delete(target.anchor);
        }
        delete target.anchor.dataset.started;
      }, 1800);
      badgeTimersRef.current.set(target.anchor, badgeTimer);
      setStarted({
        sessionName: res.name,
        modelLabel: opt.label,
        ...(reqChannelName ? { channelName: reqChannelName } : {}),
      });
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      toastTimerRef.current = setTimeout(() => {
        toastTimerRef.current = undefined;
        if (mountedRef.current) setStarted(null);
      }, TOAST_MS);
    } catch (e) {
      if (mountedRef.current && contextKeyRef.current === reqContext) {
        reportError(`Couldn't start session: ${errorText(e)}`);
      }
    } finally {
      delete target.anchor.dataset.starting;
      startingRef.current = false;
      if (mountedRef.current) setStarting(false);
    }
  }, []);

  return {
    open,
    options,
    loading,
    starting,
    lastModel,
    started,
    error,
    openFor,
    close,
    pick,
    dismissStarted,
    dismissError,
  };
}

export function StartWithMenu(props: {
  controller: StartWithController;
  onOpenSession: (name: string) => void;
}) {
  const { controller, onOpenSession } = props;
  const { open, options, loading, starting, lastModel, started, error, close, pick, dismissStarted, dismissError } = controller;
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (menuRef.current?.contains(target)) return;
      if (target && open.anchor.contains(target)) return;
      close();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        close();
        open.anchor.focus();
      }
    };
    const onResize = () => close();
    const onScroll = (e: Event) => {
      if (menuRef.current?.contains(e.target as Node | null)) return;
      close();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };
  }, [open, close]);

  useEffect(() => {
    if (!open || !menuRef.current) return;
    const first = menuRef.current.querySelector<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)');
    first?.focus();
  }, [open, options.length]);

  const pos =
    open && typeof window !== "undefined"
      ? menuPosition(open.rect, window.innerWidth, window.innerHeight)
      : { top: 0, right: 8 };

  const menu =
    open && typeof document !== "undefined"
      ? createPortal(
          <div
            ref={menuRef}
            className="ch-model-menu chat-start-menu"
            role="menu"
            aria-label="Start session with model"
            style={{
              ...(pos.top !== undefined ? { top: `${pos.top}px` } : {}),
              ...(pos.bottom !== undefined ? { bottom: `${pos.bottom}px` } : {}),
              right: `${pos.right}px`,
            }}
            onKeyDown={onPickerMenuKeyDown}
          >
            {options.length === 0 ? (
              <div className="ch-mention-empty">{loading ? "Loading models…" : "No models available"}</div>
            ) : (
              options.map((opt) => {
                const isLast =
                  !!lastModel &&
                  opt.kind === lastModel.kind &&
                  (opt.model ?? undefined) === (lastModel.model ?? undefined);
                return (
                  <button
                    key={`${opt.kind}:${opt.model ?? ""}`}
                    type="button"
                    role="menuitem"
                    className="ch-model-opt"
                    aria-current={isLast ? "true" : undefined}
                    disabled={!opt.available || starting}
                    onClick={() => void pick(opt)}
                  >
                    <span className="ch-model-check" aria-hidden>
                      {isLast && <Icon name="check" />}
                    </span>
                    <HarnessLogo harness={opt.harness} size={12} />
                    <span>{opt.label}</span>
                    {!opt.available && <span className="ch-model-note">{opt.note || "unavailable"}</span>}
                  </button>
                );
              })
            )}
          </div>,
          document.body,
        )
      : null;

  const toast =
    started || error ? (
      <div className="chat-start-toast-wrap">
        <div className={"chat-start-toast" + (error ? " error" : "")} role="status">
          {error ? (
            <>
              <span>{error}</span>
              <button type="button" className="tab-close" aria-label="Dismiss" onClick={dismissError}>
                <Icon name="close" />
              </button>
            </>
          ) : (
            started && (
              <>
                <span>
                  Started with {started.modelLabel}
                  {started.channelName ? ` in #${started.channelName}` : ""}
                </span>
                <button
                  type="button"
                  className="chat-start-open"
                  onClick={() => {
                    const name = started.sessionName;
                    dismissStarted();
                    onOpenSession(name);
                  }}
                >
                  Open
                </button>
                <button type="button" className="tab-close" aria-label="Dismiss" onClick={dismissStarted}>
                  <Icon name="close" />
                </button>
              </>
            )
          )}
        </div>
      </div>
    ) : null;

  return (
    <>
      {menu}
      {toast}
    </>
  );
}
