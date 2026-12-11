import { useState } from "react";
import { ranFor, type Doing } from "../lib/chatrows";

// What Claude's turn runs now, at the end of the chat (lib/chatrows.ts activity's front): its pending tools and
// agents, or "Working…". One line each on the rail, all in one style: the session list's working mark in the rail,
// then plain text, its parts set off by " · ", and how long it has run at the line's right end. now: the clock
// ChatView ticks once a second while this or ChatJobs shows anything.
export function ChatActivity(props: { front: Doing[]; now: number }) {
  const { front, now } = props;
  if (!front.length) return null;
  return (
    <ol className="chat-tl chat-activity" role="status">
      {front.map((d) => (
        <li key={d.id} className="chat-r chat-doing">
          <span className="chat-rail chat-node chat-doing-mark state-working" aria-hidden>
            <span className="state-dot" />
          </span>
          <span className="chat-doing-words">
            <span className="chat-doing-text">{words(d)}</span>
            {d.since !== undefined && <span className="chat-doing-time">{ranFor(now - d.since)}</span>}
          </span>
        </li>
      ))}
    </ol>
  );
}

const words = (d: Doing) => [d.kind, d.label, d.line].filter(Boolean).join(" · ");

// At most this many lines under the box; with more, the last one's place is "+N more".
const FOLDED = 3;

// The session's background jobs (activity's back), under the message box in place of its hints, as Claude Code
// lists them under its prompt: a faint "Background", then one line per job with the working mark, the same words
// as a turn's line and how long it has run. Each line is one fixed-height row, so a job's changing output never
// moves the box.
export function ChatJobs(props: { jobs: Doing[]; now: number }) {
  const { jobs, now } = props;
  const [open, setOpen] = useState(false);
  if (!jobs.length) return null;
  const more = jobs.length > FOLDED;
  const shown = more && !open ? jobs.slice(0, FOLDED - 1) : jobs;
  return (
    <div className="chat-jobs">
      <span className="chat-jobs-label" aria-hidden>
        Background
      </span>
      <ul aria-label="Background jobs">
        {shown.map((d) => (
          <li key={d.id} className="chat-job">
            <span className="chat-job-mark state-working" aria-hidden>
              <span className="state-dot" />
            </span>
            <span className="chat-job-text">{words(d)}</span>
            {d.since !== undefined && <span className="chat-job-time">{ranFor(now - d.since)}</span>}
          </li>
        ))}
        {more && (
          <li className="chat-job">
            <button type="button" className="chat-jobs-more" aria-expanded={open} onClick={() => setOpen(!open)}>
              {open ? "Show fewer" : `+${jobs.length - shown.length} more`}
            </button>
          </li>
        )}
      </ul>
    </div>
  );
}
