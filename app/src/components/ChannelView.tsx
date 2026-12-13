import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import type { Channel, Session } from "../lib/api";
import type { ChannelThreadItem } from "../lib/channels";
import { dayLabel, sameDay } from "../lib/chatdoc";
import type { ServerLink } from "../lib/connection";
import type { ThreadRef } from "../lib/tabs";
import { relTime } from "../lib/time";
import { branchLine, overlapLabel, overlapTooltip, prWords } from "../lib/work";
import { ChannelComposer } from "./ChannelComposer";
import {
  ActiveThreadsPopover,
  LiveThreadMark,
  PinnedThreadsPopover,
  ThreadPill,
  threadPillOf,
  threadRefOf,
} from "./ThreadPopovers";

type PopoverState =
  | { kind: "threads"; rect: DOMRect | null }
  | { kind: "pins"; rect: DOMRect | null };

type CardMenuState = {
  item: ChannelThreadItem;
  x: number;
  y: number;
};

export function matchesChannelSearch(item: ChannelThreadItem, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;
  const fields: (string | undefined)[] = [item.title];
  if (item.kind === "live") {
    const s = item.session;
    fields.push(
      s.pill?.text,
      s.label,
      s.note?.text,
      s.waitingFor,
      s.prompt?.summary,
      s.work?.branch,
      s.git?.branch,
      s.run?.command,
    );
  } else {
    const c = item.conversation;
    fields.push(c.openingPrompt, c.pill?.text, c.model, c.note?.text);
  }
  return fields.some((f) => !!f && f.toLowerCase().includes(q));
}

export function threadPreviewText(item: ChannelThreadItem): string {
  if (item.kind === "live") {
    const s = item.session;
    return s.waitingFor || s.prompt?.summary || s.note?.text || s.run?.command || "";
  }
  const c = item.conversation;
  return c.note?.text || c.openingPrompt || "";
}

function PinGlyph() {
  return (
    <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5.5 2.5h5l-.7 3.8 1.9 2.2v1.2H4.3V8.5l1.9-2.2z" />
      <path d="M8 9.7v4.3" />
    </svg>
  );
}

export function ChannelView(props: {
  link: ServerLink;
  dir: string;
  channel: Channel;
  channels: Channel[];
  items: ChannelThreadItem[];
  loadingConvs: boolean;
  focusComposerTick?: number;
  onOpenThread: (ref: ThreadRef, initialView?: "chat" | "terminal") => void;
  onStarted: (sessionName: string, initialView: "chat" | "terminal") => void;
  onArchive: (s: Session) => void;
  onPin: (item: ChannelThreadItem, pinned: boolean) => void;
  onMoveChannel: (item: ChannelThreadItem, targetChannelId: string) => void;
  onOpenModels: () => void;
  onNotice: (msg: string) => void;
  workbenchControls?: ReactNode;
}) {
  const [query, setQuery] = useState("");
  const [popover, setPopover] = useState<PopoverState | null>(null);
  const [ctx, setCtx] = useState<CardMenuState | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const feedRef = useRef<HTMLDivElement>(null);
  const returnFocusRef = useRef<HTMLElement | null>(null);
  const needsBottomScrollRef = useRef(true);
  const prevChannelKeyRef = useRef<string | null>(null);

  const channelKey = `${props.link.key}\n${props.dir}\n${props.channel.id}`;

  // Refresh relative timestamps periodically while visible.
  useEffect(() => {
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(id);
  }, []);

  // Reset transient popovers/filter/menus on channel or workspace change.
  useEffect(() => {
    setQuery("");
    setPopover(null);
    setCtx(null);
  }, [channelKey]);

  // Escape closes card context menu and restores focus to the source card.
  useEffect(() => {
    if (!ctx) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      setCtx(null);
      returnFocusRef.current?.focus();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [ctx]);

  const filteredItems = useMemo(
    () => props.items.filter((item) => matchesChannelSearch(item, query)),
    [props.items, query],
  );

  // Auto-scroll to bottom when channel.id changes (and once initial async items finish loading).
  useLayoutEffect(() => {
    const el = feedRef.current;
    if (!el) return;
    if (prevChannelKeyRef.current !== channelKey) {
      prevChannelKeyRef.current = channelKey;
      needsBottomScrollRef.current = true;
      el.scrollTop = el.scrollHeight;
    }
    if (needsBottomScrollRef.current && filteredItems.length > 0) {
      el.scrollTop = el.scrollHeight;
      if (!props.loadingConvs) {
        needsBottomScrollRef.current = false;
      }
    }
  }, [channelKey, filteredItems.length, props.loadingConvs]);

  const liveCount = useMemo(
    () => props.items.reduce((n, item) => (item.kind === "live" ? n + 1 : n), 0),
    [props.items],
  );
  const pinnedCount = useMemo(
    () => props.items.reduce((n, item) => (item.pinned ? n + 1 : n), 0),
    [props.items],
  );
  const otherChannels = useMemo(
    () => props.channels.filter((c) => c.id !== props.channel.id),
    [props.channels, props.channel.id],
  );

  const togglePopover = (kind: "threads" | "pins", el: HTMLElement) => {
    setCtx(null);
    setPopover((prev) => (prev?.kind === kind ? null : { kind, rect: el.getBoundingClientRect() }));
  };

  const closeCtx = (restoreFocus = false) => {
    setCtx(null);
    if (restoreFocus) returnFocusRef.current?.focus();
  };

  let lastDayAt = 0;

  return (
    <section className="ch-view" aria-label={`#${props.channel.name}`}>
      <header className="ch-topbar">
        <div className="ch-topbar-title">
          <span className="ch-hash" aria-hidden>
            #
          </span>
          <span>{props.channel.name}</span>
        </div>

        <div className="ch-topbar-actions">
          <button
            type="button"
            className="ch-topbar-btn"
            aria-haspopup="dialog"
            aria-expanded={popover?.kind === "threads"}
            title={`Active threads in #${props.channel.name}`}
            onClick={(e) => togglePopover("threads", e.currentTarget)}
          >
            <span aria-hidden>🧵</span>
            <span>Threads</span>
            <span className="ch-badge-count">{liveCount}</span>
          </button>

          <button
            type="button"
            className="ch-topbar-btn"
            aria-haspopup="dialog"
            aria-expanded={popover?.kind === "pins"}
            title={`Pinned threads in #${props.channel.name}`}
            onClick={(e) => togglePopover("pins", e.currentTarget)}
          >
            <span aria-hidden>📌</span>
            <span>Pins</span>
            <span className="ch-badge-count">{pinnedCount}</span>
          </button>

          <input
            type="search"
            className="ch-search"
            placeholder={`Filter #${props.channel.name}…`}
            aria-label={`Filter #${props.channel.name}`}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && query) {
                e.preventDefault();
                e.stopPropagation();
                setQuery("");
              }
            }}
          />

          {props.workbenchControls}
        </div>
      </header>

      <div
        ref={feedRef}
        className="ch-feed"
        onScroll={(e) => {
          const el = e.currentTarget;
          if (filteredItems.length > 0 && el.scrollHeight - el.scrollTop - el.clientHeight > 4) {
            needsBottomScrollRef.current = false;
          }
        }}
      >
        {props.loadingConvs && props.items.length === 0 ? (
          <div className="archived-skeleton" aria-label="Loading threads">
            <div className="archived-skeleton-line" style={{ width: "62%" }} />
            <div className="archived-skeleton-line" style={{ width: "84%" }} />
            <div className="archived-skeleton-line" style={{ width: "48%" }} />
          </div>
        ) : props.items.length === 0 ? (
          <div className="ch-feed-empty">
            No threads in #{props.channel.name} yet. Type a message or @model below to start one.
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="ch-feed-empty">No threads match &ldquo;{query.trim()}&rdquo;.</div>
        ) : (
          filteredItems.map((item) => {
            const stamp = item.createdAt > 0 ? item.createdAt : item.updatedAt;
            const showDay = stamp > 0 && (lastDayAt === 0 || !sameDay(lastDayAt, stamp));
            if (stamp > 0) lastDayAt = stamp;

            const isLive = item.kind === "live";
            const waiting = isLive && item.session.state === "waiting";
            const unread = isLive ? !!item.session.unread : !!item.conversation.unread;
            const pill = threadPillOf(item);
            const preview = threadPreviewText(item);
            const branch = isLive ? (item.session.work?.branch ?? item.session.git?.branch) : undefined;
            const pr = isLive ? prWords(item.session.work) : undefined;
            const ov = isLive ? overlapLabel(item.session.overlaps) : undefined;
            const ovTip = isLive ? overlapTooltip(item.session.overlaps) : undefined;
            const replies = !isLive ? item.conversation.replyCount : undefined;

            const openCard = () => {
              if (typeof window !== "undefined" && window.getSelection()?.toString()) return;
              props.onOpenThread(threadRefOf(item));
            };

            return (
              <Fragment key={item.key}>
                {showDay && <div className="ch-day">{dayLabel(stamp, now)}</div>}
                <div
                  role="button"
                  tabIndex={0}
                  data-thread-key={item.key}
                  className={"ch-card" + (waiting ? " waiting" : "") + (unread ? " unread" : "")}
                  onClick={openCard}
                  onKeyDown={(e) => {
                    if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
                      e.preventDefault();
                      openCard();
                      return;
                    }
                    if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
                      e.preventDefault();
                      e.stopPropagation();
                      const r = e.currentTarget.getBoundingClientRect();
                      returnFocusRef.current = e.currentTarget;
                      setCtx({ item, x: r.left + 16, y: r.bottom + 2 });
                    }
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    returnFocusRef.current = e.currentTarget;
                    setCtx({ item, x: e.clientX, y: e.clientY });
                  }}
                >
                  <div className="ch-card-head">
                    {isLive ? (
                      <LiveThreadMark session={item.session} />
                    ) : (
                      <span className="ch-card-archived-mark" title="Archived thread" aria-label="Archived" />
                    )}
                    <span className="ch-card-title">{item.title}</span>
                    {item.pinned && (
                      <span className="ch-card-pin" title="Pinned" aria-label="Pinned">
                        <PinGlyph />
                      </span>
                    )}
                    {pill && <ThreadPill pill={pill} />}
                    <div className="ch-card-actions">
                      <button
                        type="button"
                        className="ch-card-act"
                        title={item.pinned ? "Unpin thread" : "Pin thread"}
                        aria-label={item.pinned ? `Unpin ${item.title}` : `Pin ${item.title}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          props.onPin(item, !item.pinned);
                        }}
                      >
                        {item.pinned ? "Unpin" : "Pin"}
                      </button>
                      {isLive && (
                        <button
                          type="button"
                          className="ch-card-act danger"
                          title="Archive / Close thread"
                          aria-label={`Archive ${item.title}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            props.onArchive(item.session);
                          }}
                        >
                          Archive
                        </button>
                      )}
                    </div>
                  </div>

                  {preview && <p className={"ch-card-preview" + (waiting ? " waiting" : "")}>{preview}</p>}

                  <div className="ch-card-meta">
                    {!isLive && <span className="ch-chip">Archived</span>}
                    {branch && (
                      <span className="ch-chip" title={isLive ? branchLine(item.session) : undefined}>
                        {branch}
                      </span>
                    )}
                    {pr && <span className="ch-chip">{pr}</span>}
                    {ov && (
                      <span className={"overlap-pill" + (ov === "Conflict" ? " conflict" : "")} title={ovTip}>
                        {ov}
                      </span>
                    )}
                    {replies !== undefined && replies > 0 && (
                      <span>
                        {replies} {replies === 1 ? "reply" : "replies"}
                      </span>
                    )}
                    <span>{relTime(item.updatedAt, now)}</span>
                    {unread && <span className="unread-dot" title="Unread" aria-label="Unread" />}
                  </div>
                </div>
              </Fragment>
            );
          })
        )}
      </div>

      <ChannelComposer
        link={props.link}
        dir={props.dir}
        channelId={props.channel.id}
        channelName={props.channel.name}
        focusTick={props.focusComposerTick}
        onStarted={props.onStarted}
        onOpenModels={props.onOpenModels}
        onNotice={props.onNotice}
      />

      {popover?.kind === "threads" && (
        <ActiveThreadsPopover
          channelName={props.channel.name}
          items={props.items}
          anchorRect={popover.rect}
          onOpen={(ref) => props.onOpenThread(ref)}
          onArchive={props.onArchive}
          onClose={() => setPopover(null)}
        />
      )}

      {popover?.kind === "pins" && (
        <PinnedThreadsPopover
          channelName={props.channel.name}
          items={props.items}
          anchorRect={popover.rect}
          onOpen={(ref) => props.onOpenThread(ref)}
          onUnpin={(item) => props.onPin(item, false)}
          onClose={() => setPopover(null)}
        />
      )}

      {ctx &&
        typeof document !== "undefined" &&
        createPortal(
          <>
            <div
              className="menu-scrim"
              onClick={() => closeCtx(false)}
              onContextMenu={(e) => {
                e.preventDefault();
                closeCtx(false);
              }}
            />
            <div
              className="menu context-menu"
              role="menu"
              aria-label={ctx.item.title}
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
                onClick={() => {
                  const target = ctx.item;
                  closeCtx(false);
                  props.onPin(target, !target.pinned);
                }}
              >
                {ctx.item.pinned ? "Unpin" : "Pin"}
              </button>

              {otherChannels.length > 0 && (
                <>
                  <div className="menu-sep" role="separator" />
                  <div className="ch-menu-heading">Move to channel…</div>
                  {otherChannels.map((ch) => (
                    <button
                      key={ch.id}
                      type="button"
                      role="menuitem"
                      className="ch-menu-channel"
                      onClick={() => {
                        const target = ctx.item;
                        closeCtx(false);
                        props.onMoveChannel(target, ch.id);
                      }}
                    >
                      #{ch.name}
                    </button>
                  ))}
                </>
              )}

              {ctx.item.kind === "live" && (
                <>
                  <div className="menu-sep" role="separator" />
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      const name = ctx.item.kind === "live" ? ctx.item.session.name : "";
                      closeCtx(false);
                      if (name) props.onOpenThread({ kind: "live", name }, "terminal");
                    }}
                  >
                    Open in Terminal
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      const session = ctx.item.kind === "live" ? ctx.item.session : null;
                      closeCtx(false);
                      if (session) props.onArchive(session);
                    }}
                  >
                    Archive / Close
                  </button>
                </>
              )}
            </div>
          </>,
          document.body,
        )}
    </section>
  );
}
