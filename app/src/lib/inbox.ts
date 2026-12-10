// A project's inbox (docs/DESIGN.md, "Inbox"): its sessions and unread Earlier conversations sorted under
// Waiting on you, Done (finished, not read yet) and Working, each with a few words from what it asks or Haiku's
// note on its last turn, and the rest as "other" (the phone folds them). Needs you: the project's waiting
// sessions, oldest first, then every other project's running sessions that wait, oldest first, each with its place
// (not a hidden project's; the assistant's are in): the phone's top band. The phone builds the same (ios/BlimpKit
// Inbox.swift), by the same rules. The Mac's summary shows Waiting on you and Done.

import type { Conversation, Session } from "./api";
import { lastActivity } from "./sessions";
import { place } from "./work";

// since: when it started waiting or working (its state's start), else its activity. place: a line of another
// project's, in Needs you: where it is ("web · eng-12", work.ts place); none for the shown project's.
export type InboxLine = { id: string; title: string; words?: string; activity: number; since: number; place?: string; session?: Session; conversation?: Conversation };
export type Inbox = { waiting: InboxLine[]; done: InboxLine[]; working: InboxLine[]; other: InboxLine[] };

// What a waiting session asks: a permission's summary, or its first question.
export const askedWords = (p: Session["prompt"]): string | undefined =>
  p?.kind === "permission" ? p.summary : p?.kind === "question" ? p.questions?.[0]?.question : undefined;

export const sessionLine = (s: Session, words?: string): InboxLine => ({ id: "session-" + s.name, title: s.title, words, activity: lastActivity(s), since: s.stateSince ?? lastActivity(s), session: s });
const pastLine = (c: Conversation): InboxLine => ({ id: "past-" + c.sessionId, title: c.title, words: c.note?.text, activity: c.updatedAt, since: c.updatedAt, conversation: c });

// A running session that waits on you: what it asks, or a question in its note.
export function waitingLine(s: Session): InboxLine | undefined {
  if (s.state === "waiting") return sessionLine(s, askedWords(s.prompt) ?? s.note?.text);
  if (s.state === "done" && s.note?.status === "question") return sessionLine(s, s.note.text);
}

// A turn done with a reply you haven't seen (not one done mid-way, still going).
export const unreadDone = (s: Session) => s.state === "done" && !!s.unread && s.note?.status !== "progress";

const unreadPast = (past: Conversation[]) => past.filter((c) => c.unread && c.note?.status !== "progress");
// stable sorts: ties keep the list's order
export const newestFirst = <T extends InboxLine>(l: T[]) => l.sort((a, b) => b.activity - a.activity);
export const oldestFirst = <T extends InboxLine>(l: T[]) => l.sort((a, b) => a.since - b.since);

export function inbox(running: Session[], past: Conversation[]): Inbox {
  const out: Inbox = { waiting: [], done: [], working: [], other: [] };
  for (const s of running) {
    const w = waitingLine(s);
    if (w) out.waiting.push(w);
    else if (unreadDone(s)) out.done.push(sessionLine(s, s.note?.text));
    else if (s.state === "working") out.working.push(sessionLine(s));
    else out.other.push(sessionLine(s));
  }
  for (const c of unreadPast(past)) out[c.note?.status === "question" ? "waiting" : "done"].push(pastLine(c));
  newestFirst(out.waiting);
  newestFirst(out.done);
  newestFirst(out.other);
  oldestFirst(out.working);
  return out;
}

// Needs you, in dir: each of its running sessions that waits on you, and its unread past conversations with a
// question (past: dir's, those no running session has open), the oldest wait first; then each running session of
// another folder that waits on you, the oldest wait first, with its place. Not one whose folder is hidden (dir's own
// never is); the assistant's is listed, as its questions need you too.
export function needsYou(dir: string, sessions: Session[], past: Conversation[] = [], hidden: Set<string> = new Set()): InboxLine[] {
  const here: InboxLine[] = [];
  const away: InboxLine[] = [];
  for (const s of sessions) {
    const l = s.dir === dir || !hidden.has(s.dir) ? waitingLine(s) : undefined;
    if (l && s.dir === dir) here.push(l);
    else if (l) away.push({ ...l, place: place(s) });
  }
  const asked = unreadPast(past).filter((c) => c.note?.status === "question").map(pastLine);
  return [...oldestFirst([...here, ...asked]), ...oldestFirst(away)];
}
