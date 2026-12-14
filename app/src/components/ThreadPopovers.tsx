import { useEffect, useRef, type CSSProperties, type ReactNode, type RefObject } from "react";
import type { Conversation, Harness, Pill, Session } from "../lib/api";
import type { ChannelThreadItem } from "../lib/channels";
import { chatModelName, modelSwatch } from "../lib/chatdoc";
import { hasState } from "../lib/sessions";
import type { ThreadRef } from "../lib/tabs";
import { overlapHarnessLabel, overlapLabel, overlapTooltip } from "../lib/work";
import { HarnessLogo, shortPillText } from "./HarnessLogo";

export function threadRefOf(item: ChannelThreadItem): ThreadRef {
  return item.kind === "live"
    ? { kind: "live", name: item.session.name }
    : { kind: "archived", sessionId: item.conversation.sessionId, harness: item.conversation.harness ?? "claude" };
}

export function threadLogoOf(thread: Session | Conversation): Harness {
  const swatch = modelSwatch(thread.model ?? "");
  if (swatch !== "other") return swatch === "agy" ? "antigravity" : swatch;
  return thread.pill?.harness ?? thread.harness ?? ("kind" in thread && thread.kind === "shell" ? "shell" : "custom");
}

export function threadPillOf(item: ChannelThreadItem): Pill | null {
  if (item.kind === "live") {
    const s = item.session;
    if (s.pill) return s.pill;
    const harness: Harness = s.harness ?? (s.kind === "shell" ? "shell" : "custom");
    const text = s.label ?? (s.kind === "shell" ? "Shell" : s.model ? chatModelName(s.model) : overlapHarnessLabel(harness));
    return { harness, text };
  }
  const c = item.conversation;
  if (c.pill) return c.pill;
  if (c.harness) {
    return { harness: c.harness, text: c.model ? chatModelName(c.model) : overlapHarnessLabel(c.harness) };
  }
  return null;
}

export function ThreadPill({ pill, showLogo = true }: { pill: Pill; showLogo?: boolean }) {
  return (
    <span className={`harness-pill harness-${pill.harness}`} title={pill.text}>
      {showLogo && <HarnessLogo harness={pill.harness} />}
      <span>{shortPillText(pill)}</span>
    </span>
  );
}

export function liveThreadState(s: Session) {
  if (s.state === "waiting" || s.state === "working") return s.state;
  return s.unread ? "unread" : "live-ready";
}

export const threadStateLabel = {
  waiting: "Needs you",
  working: "Working",
  unread: "New reply",
  "live-ready": "Active",
};

export function LiveThreadMark({ session, showLogo = false }: { session: Session; showLogo?: boolean }) {
  if (!hasState(session) && session.state === "unknown") {
    return (
      <span role="img" aria-label={session.label ?? "Shell"}>
        <HarnessLogo harness="shell" size={14} />
      </span>
    );
  }
  const state = liveThreadState(session);
  const logo = showLogo && threadLogoOf(session);
  if (logo && logo !== "custom" && logo !== "shell" && logo !== "run") {
    return (
      <span className={`ch-thread-mark harness-${logo}`} role="img" aria-label={`${overlapHarnessLabel(logo)}, ${threadStateLabel[state]}`}>
        <HarnessLogo harness={logo} size={15} />
        <span className={`ch-state-dot ${state}`} />
      </span>
    );
  }
  return <span className={`ch-state-dot ${state}`} role="img" aria-label={threadStateLabel[state]} />;
}

function popoverStyle(anchorRect?: DOMRect | null, maxWidth = 340): CSSProperties {
  if (!anchorRect || typeof window === "undefined") {
    return { top: 48, right: 16 };
  }
  const width = Math.min(maxWidth, Math.max(200, window.innerWidth - 24));
  const left = Math.max(8, Math.min(anchorRect.left, window.innerWidth - width - 8));
  const top = Math.max(8, Math.min(anchorRect.bottom + 6, window.innerHeight - 120));
  return { top, left };
}

export function PopoverShell(props: {
  label: string;
  anchorRect?: DOMRect | null;
  onClose: () => void;
  className?: string;
  width?: number;
  children: ReactNode;
}) {
  const boxRef: RefObject<HTMLDivElement | null> = useRef(null);
  const onCloseRef = useRef(props.onClose);
  onCloseRef.current = props.onClose;

  useEffect(() => {
    boxRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onCloseRef.current();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  return (
    <>
      <div
        className="menu-scrim"
        onClick={() => props.onClose()}
        onContextMenu={(e) => {
          e.preventDefault();
          props.onClose();
        }}
      />
      <div
        ref={boxRef}
        className={props.className ? `ch-pop ${props.className}` : "ch-pop"}
        role="dialog"
        aria-label={props.label}
        tabIndex={-1}
        style={popoverStyle(props.anchorRect, props.width)}
        onKeyDown={(e) => {
          if (e.key !== "Escape") return;
          e.preventDefault();
          e.stopPropagation();
          props.onClose();
        }}
      >
        {props.children}
      </div>
    </>
  );
}

export function ActiveThreadsPopover(props: {
  channelName: string;
  items: ChannelThreadItem[];
  onOpen: (ref: ThreadRef) => void;
  onArchive: (s: Session) => void;
  onClose: () => void;
  anchorRect?: DOMRect | null;
}) {
  const liveItems = props.items.filter((item): item is Extract<ChannelThreadItem, { kind: "live" }> => item.kind === "live");

  return (
    <PopoverShell label={`Active threads in #${props.channelName}`} anchorRect={props.anchorRect} onClose={props.onClose}>
      <div className="ch-pop-head">Active threads in #{props.channelName}</div>
      {liveItems.length === 0 ? (
        <div className="ch-pop-empty">No active threads in #{props.channelName}.</div>
      ) : (
        liveItems.map((item) => {
          const s = item.session;
          const pill = threadPillOf(item);
          const ov = overlapLabel(s.overlaps);
          const ovTip = overlapTooltip(s.overlaps);
          return (
            <div key={item.key} className="ch-pop-item">
              <button
                type="button"
                className="ch-pop-row"
                onClick={() => {
                  props.onOpen({ kind: "live", name: s.name });
                  props.onClose();
                }}
              >
                <LiveThreadMark session={s} />
                <span className="ch-pop-title">{item.title}</span>
                {pill && <ThreadPill pill={pill} />}
                {ov && (
                  <span className={"overlap-pill" + (ov === "Conflict" ? " conflict" : "")} title={ovTip}>
                    {ov}
                  </span>
                )}
              </button>
              <button
                type="button"
                className="ch-pop-action danger"
                title="Archive / Close thread"
                aria-label={`Archive ${item.title}`}
                onClick={() => {
                  props.onClose();
                  props.onArchive(s);
                }}
              >
                Archive
              </button>
            </div>
          );
        })
      )}
    </PopoverShell>
  );
}

export function PinnedThreadsPopover(props: {
  channelName: string;
  items: ChannelThreadItem[];
  onOpen: (ref: ThreadRef) => void;
  onUnpin: (item: ChannelThreadItem) => void;
  onClose: () => void;
  anchorRect?: DOMRect | null;
}) {
  const pinnedItems = props.items
    .filter((item) => item.pinned)
    .sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "live" ? -1 : 1));

  return (
    <PopoverShell label={`Pinned threads in #${props.channelName}`} anchorRect={props.anchorRect} onClose={props.onClose}>
      <div className="ch-pop-head">Pinned in #{props.channelName}</div>
      {pinnedItems.length === 0 ? (
        <div className="ch-pop-empty">No pinned threads in #{props.channelName} yet.</div>
      ) : (
        pinnedItems.map((item) => {
          const pill = threadPillOf(item);
          return (
            <div key={item.key} className="ch-pop-item">
              <button
                type="button"
                className="ch-pop-row"
                onClick={() => {
                  props.onOpen(threadRefOf(item));
                  props.onClose();
                }}
              >
                {item.kind === "live" ? (
                  <LiveThreadMark session={item.session} />
                ) : (
                  <span className="ch-archived-tag">Archived</span>
                )}
                <span className="ch-pop-title">{item.title}</span>
                {pill && <ThreadPill pill={pill} />}
              </button>
              <button
                type="button"
                className="ch-pop-action"
                title="Unpin thread"
                aria-label={`Unpin ${item.title}`}
                onClick={() => props.onUnpin(item)}
              >
                Unpin
              </button>
            </div>
          );
        })
      )}
    </PopoverShell>
  );
}
