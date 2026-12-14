import { useEffect, useMemo, useState } from "react";
import type { Channel, Session } from "../lib/api";
import type { ChannelThreadItem } from "../lib/channels";
import type { ThreadRef } from "../lib/tabs";
import { relTime } from "../lib/time";
import { Icon } from "./ChatIcons";
import { LiveThreadMark, threadPillOf } from "./ThreadPopovers";

export type LiveDeskItem = Extract<ChannelThreadItem, { kind: "live" }>;

export type DeskSessionGroups = {
  needsYou: LiveDeskItem[];
  working: LiveDeskItem[];
  ready: LiveDeskItem[];
  total: number;
};

/** Groups and sorts live workspace sessions for the Right Active Sessions Dock. */
export function groupDeskSessions(
  items: ChannelThreadItem[],
  opts: { scope: "all" | "channel"; activeChannelId: string },
): DeskSessionGroups {
  const needsYou: LiveDeskItem[] = [];
  const working: LiveDeskItem[] = [];
  const ready: LiveDeskItem[] = [];

  for (const item of items) {
    if (item.kind !== "live") continue;
    if (item.session.coordinator || item.session.assistant) continue;
    if (opts.scope === "channel" && item.channelId !== opts.activeChannelId) continue;

    if (item.session.state === "waiting") needsYou.push(item);
    else if (item.session.state === "working") working.push(item);
    else ready.push(item);
  }

  needsYou.sort((a, b) => a.updatedAt - b.updatedAt || a.key.localeCompare(b.key));
  working.sort((a, b) => b.updatedAt - a.updatedAt || a.key.localeCompare(b.key));
  ready.sort(
    (a, b) =>
      Number(!!b.session.unread) - Number(!!a.session.unread) ||
      b.updatedAt - a.updatedAt ||
      a.key.localeCompare(b.key),
  );

  return {
    needsYou,
    working,
    ready,
    total: needsYou.length + working.length + ready.length,
  };
}

export function deskSessionDetail(item: LiveDeskItem, now: number): string {
  const s = item.session;
  const branch = s.work?.branch ?? s.git?.branch;
  return s.waitingFor || s.prompt?.summary || branch || s.note?.text || relTime(item.updatedAt, now);
}

export function ActiveSessionsDock(props: {
  items: ChannelThreadItem[];
  channels: Channel[];
  activeChannel: Channel;
  activeThread?: ThreadRef;
  now?: number;
  onOpenThread: (ref: ThreadRef, channelId: string) => void;
  onArchive: (s: Session) => void;
  onNewSession: () => void;
}) {
  const [scope, setScope] = useState<"all" | "channel">("all");
  const [tick, setTick] = useState(() => Date.now());

  useEffect(() => {
    if (props.now !== undefined) return;
    setTick(Date.now());
    const id = setInterval(() => setTick(Date.now()), 30_000);
    return () => clearInterval(id);
  }, [props.now]);

  const now = props.now ?? tick;

  const channelNames = useMemo(
    () => new Map(props.channels.map((ch) => [ch.id, ch.name])),
    [props.channels],
  );

  const grouped = useMemo(
    () => groupDeskSessions(props.items, { scope, activeChannelId: props.activeChannel.id }),
    [props.items, scope, props.activeChannel.id],
  );

  const renderRow = (item: LiveDeskItem) => {
    const s = item.session;
    const isActive = props.activeThread?.kind === "live" && props.activeThread.name === s.name;
    const isWaiting = s.state === "waiting";
    const isUnread = !!s.unread;
    const pill = threadPillOf(item);
    const channelName = channelNames.get(item.channelId) ?? "general";
    const detail = deskSessionDetail(item, now);

    return (
      <div
        key={item.key}
        data-desk-session={s.name}
        className={
          "desk-row" +
          (isActive ? " active" : "") +
          (isWaiting ? " waiting" : "") +
          (isUnread ? " unread" : "")
        }
      >
        <button
          type="button"
          className="desk-row-main"
          aria-current={isActive || undefined}
          title={pill?.text}
          onClick={() => props.onOpenThread({ kind: "live", name: s.name }, item.channelId)}
        >
          <span className="desk-row-top">
            <LiveThreadMark session={s} />
            <span className="desk-row-title" title={item.title}>
              {item.title}
            </span>
          </span>
          <span className="desk-row-sub">
            {scope === "all" && <span className="desk-row-chan">#{channelName}</span>}
            {scope === "all" && (
              <span className="desk-row-sep" aria-hidden>
                ·
              </span>
            )}
            <span className="desk-row-detail" title={detail}>
              {detail}
            </span>
          </span>
        </button>
        <button
          type="button"
          className="desk-row-x"
          title="Archive / clear off desk"
          aria-label={`Archive ${item.title}`}
          onClick={() => props.onArchive(s)}
        >
          <Icon name="close" />
        </button>
      </div>
    );
  };

  return (
    <aside className="desk-dock" aria-label="Active sessions">
      <div className="desk-head">
        <span className="desk-head-title">
          <span>Active</span>
          <span className="desk-count">{grouped.total}</span>
        </span>
        <button
          type="button"
          className="desk-new-btn"
          title={`New session in #${props.activeChannel.name}`}
          onClick={props.onNewSession}
        >
          <Icon name="plus" />New
        </button>
      </div>

      <div className="desk-scope" role="group" aria-label="Desk scope">
        <button
          type="button"
          className={"desk-scope-btn" + (scope === "all" ? " active" : "")}
          aria-pressed={scope === "all"}
          onClick={() => setScope("all")}
        >
          All channels
        </button>
        <button
          type="button"
          className={"desk-scope-btn" + (scope === "channel" ? " active" : "")}
          aria-pressed={scope === "channel"}
          title={`#${props.activeChannel.name}`}
          onClick={() => setScope("channel")}
        >
          #{props.activeChannel.name}
        </button>
      </div>

      <div className="desk-list">
        {grouped.total === 0 ? (
          <div className="desk-empty">
            Desk is clear. Type @model in #{props.activeChannel.name} or click + New to start a session.
          </div>
        ) : (
          <>
            {grouped.needsYou.length > 0 && (
              <div className="desk-section" role="group" aria-label="Needs you">
                <div className="desk-group waiting">Needs you</div>
                {grouped.needsYou.map(renderRow)}
              </div>
            )}
            {grouped.working.length > 0 && (
              <div className="desk-section" role="group" aria-label="Working">
                <div className="desk-group">Working</div>
                {grouped.working.map(renderRow)}
              </div>
            )}
            {grouped.ready.length > 0 && (
              <div className="desk-section" role="group" aria-label="Done">
                <div className="desk-group">Done</div>
                {grouped.ready.map(renderRow)}
              </div>
            )}
          </>
        )}
      </div>
    </aside>
  );
}
