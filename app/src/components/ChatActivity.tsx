import { ranFor, type Doing } from "../lib/chatrows";

// What runs now, at the end of the chat (lib/chatrows.ts activity): Claude's pending tools and agents (or "Working…"),
// then its background jobs. One line each on the rail, all in one style: the session list's working mark in the
// rail, then plain text, its parts set off by " · ", fainter "in the background" for a job, and how long it has run
// at the line's right end. now: the clock ChatView ticks once a second while this shows anything.
export function ChatActivity(props: { front: Doing[]; back: Doing[]; now: number }) {
  const { front, back, now } = props;
  if (!front.length && !back.length) return null;
  return (
    <ol className="chat-tl chat-activity" role="status">
      {front.map((d) => (
        <DoingLine key={d.id} d={d} now={now} />
      ))}
      {back.map((d) => (
        <DoingLine key={d.id} d={d} now={now} background />
      ))}
    </ol>
  );
}

function DoingLine(props: { d: Doing; now: number; background?: boolean }) {
  const { d, now, background } = props;
  const text = [d.kind, d.label, d.line].filter(Boolean).join(" · ");
  return (
    <li className="chat-r chat-doing">
      <span className="chat-rail chat-node chat-doing-mark state-working" aria-hidden>
        <span className="state-dot" />
      </span>
      <span className="chat-doing-words">
        <span className="chat-doing-text">{text}</span>
        {background && <span className="chat-doing-faint">in the background</span>}
        {d.since !== undefined && <span className="chat-doing-time">{ranFor(now - d.since)}</span>}
      </span>
    </li>
  );
}
