import { ranFor, type Doing } from "../lib/chatrows";

// What runs now, at the end of the chat (lib/chatrows.ts activity): Claude's pending tools and agents (or "Working…"),
// then its background jobs under "In the background". One small line each, with the session list's working mark and
// how long it has run. now: the clock ChatView ticks once a second while this shows anything.
export function ChatActivity(props: { front: Doing[]; back: Doing[]; now: number }) {
  const { front, back, now } = props;
  if (!front.length && !back.length) return null;
  return (
    <div className="chat-activity" role="status">
      {front.map((d) => (
        <DoingLine key={d.id} d={d} now={now} />
      ))}
      {back.length > 0 && <div className="chat-activity-caption">In the background</div>}
      {back.map((d) => (
        <DoingLine key={d.id} d={d} now={now} />
      ))}
    </div>
  );
}

function DoingLine(props: { d: Doing; now: number }) {
  const { d, now } = props;
  return (
    <div className="chat-doing">
      <span className="chat-doing-mark state-working" aria-hidden>
        <span className="state-dot" />
      </span>
      {d.kind && <span className="chat-doing-kind">{d.kind}</span>}
      <span className="chat-doing-label">{d.label}</span>
      {d.line && <span className="chat-doing-line">{d.line}</span>}
      {d.since !== undefined && <span className="chat-doing-time">{ranFor(now - d.since)}</span>}
    </div>
  );
}
