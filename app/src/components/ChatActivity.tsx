import { ranFor, type Doing } from "../lib/chatrows";

// What runs now, at the end of the chat (lib/chatrows.ts activity): Claude's pending tools and agents (or "Working…"),
// then its background jobs. One small line each, all in one style: the session list's working mark, then plain text,
// its parts set off by " · ", and fainter at the end "in the background" for a job and how long it has run.
// now: the clock ChatView ticks once a second while this shows anything.
export function ChatActivity(props: { front: Doing[]; back: Doing[]; now: number }) {
  const { front, back, now } = props;
  if (!front.length && !back.length) return null;
  return (
    <div className="chat-activity" role="status">
      {front.map((d) => (
        <DoingLine key={d.id} d={d} now={now} />
      ))}
      {back.map((d) => (
        <DoingLine key={d.id} d={d} now={now} background />
      ))}
    </div>
  );
}

function DoingLine(props: { d: Doing; now: number; background?: boolean }) {
  const { d, now, background } = props;
  const text = [d.kind, d.label, d.line].filter(Boolean).join(" · ");
  const faint = [background && "in the background", d.since !== undefined && ranFor(now - d.since)].filter(Boolean);
  return (
    <div className="chat-doing">
      <span className="chat-doing-mark state-working" aria-hidden>
        <span className="state-dot" />
      </span>
      <span className="chat-doing-words">
        <span className="chat-doing-text">{text}</span>
        {faint.length > 0 && <span className="chat-doing-faint">{" · " + faint.join(" · ")}</span>}
      </span>
    </div>
  );
}
