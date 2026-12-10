// What a Needs you row on Home offers for what Claude asks, so that a click is never a surprise: the buttons wait
// until blimpd has read the real options and are off a moment once they show or the row moves (a click is for what
// was under the pointer), "don't ask again" is never offered (Allow is option 0), a plan to approve or several
// questions open the session, and a risky Allow asks again (HomeList). The phone builds the same, by the
// same rules (ios/BlimpKit PromptChoices.swift: PromptReady, PromptChoices, RowAnswer; AnswerRequest.swift), but for
// the folder trust question: the phone opens the chat, the Mac's row has a Trust folder button. Times are ms.

import type { AnswerBody, Prompt } from "./api";

// blimpd reads a permission's real options off Claude's screen for 2 s after the hook (its sessions.ts); until then
// the prompt has the hook's Yes and No, and a click on one could mean another choice.
const SETTLE = 2500;

export type RowAnswer =
  | { kind: "none" } // nothing to answer from here (or nothing asked): the row opens the session
  | { kind: "open"; label: string } // answered in the session only, with this button: "Review plan", "Answer (3)", "Answer"
  | { kind: "allowDeny"; allow: 0; deny?: number } // Deny picks its "No", or is Esc on the prompt when it has none
  | { kind: "chips"; labels: string[] } // one single-choice question: a button per option
  | { kind: "trust"; yes: number }; // the folder trust question: Trust folder picks yes

// The choices one pick answers: a permission's options, the only question's labels when it isn't multi-select, trust's
// options; else none.
export function choices(p: Prompt): string[] {
  if (p.kind === "permission" || p.kind === "trust") return p.options ?? [];
  const qs = p.questions ?? [];
  if (p.kind === "question" && qs.length === 1 && !qs[0].multiSelect) return (qs[0].options ?? []).map((o) => o.label);
  return [];
}

export function rowAnswer(p: Prompt | undefined): RowAnswer {
  if (!p?.answerable) return { kind: "none" };
  const c = choices(p);
  if (p.kind === "permission") {
    if (p.tool === "ExitPlanMode") return { kind: "open", label: "Review plan" };
    if (!c.length) return { kind: "open", label: "Answer" };
    const no = c.map((o) => o.startsWith("No")).lastIndexOf(true);
    return { kind: "allowDeny", allow: 0, deny: no >= 0 ? no : undefined };
  }
  if (p.kind === "question") {
    if (c.length) return { kind: "chips", labels: c };
    const n = p.questions?.length ?? 0;
    return { kind: "open", label: n > 1 ? `Answer (${n})` : "Answer" };
  }
  if (p.kind === "trust") {
    const yes = c.findIndex((o) => o.startsWith("Yes"));
    return yes >= 0 ? { kind: "trust", yes } : { kind: "open", label: "Answer" };
  }
  return { kind: "none" };
}

// How long from now before the buttons show: none once the real options are in, and never more than SETTLE (the
// Mac's clock may be behind the server's).
export function promptWait(p: Prompt, now: number): number {
  const fallback = p.kind === "permission" && p.options?.length === 2 && p.options[0] === "Yes" && p.options[1] === "No";
  return fallback ? Math.min(SETTLE, Math.max(0, (p.at ?? 0) + SETTLE - now)) : 0;
}

// How long a row's buttons stay off once they first show, and once the row moves in Needs you (a row above it
// left): a click meant for what was under the pointer a moment ago must not answer a question you weren't looking at.
const STILL = 600;

// A wait's row, on the Mac's clock: seen, when this Mac first saw the wait; shown, when its buttons first showed
// (none yet); placed, when the row last took a new place (place: its index in Needs you).
export type RowTimes = { seen: number; shown?: number; placed: number; place: number };

// The buttons show once blimpd has read the real options, or 2.5 s after this Mac first saw the wait at the most
// (a server's clock ahead of the Mac's would keep promptWait up).
const ready = (p: Prompt, seen: number, now: number) => promptWait(p, now) === 0 || now - seen >= SETTLE;

// The row's times as of now, given what they were (none: a wait not seen before) and where the row is.
export function rowTimes(was: RowTimes | undefined, p: Prompt, place: number, now: number): RowTimes {
  let t = was ?? { seen: now, placed: now, place };
  if (t.place !== place) t = { ...t, placed: now, place };
  if (t.shown === undefined && ready(p, t.seen, now)) t = { ...t, shown: now };
  return t;
}

// hidden: not yet; off: drawn but not clickable (STILL after they first show or the row moved); on.
export function buttonsState(p: Prompt, t: RowTimes, now: number): "hidden" | "off" | "on" {
  if (!ready(p, t.seen, now)) return "hidden";
  return now - Math.max(t.shown ?? now, t.placed) < STILL ? "off" : "on";
}

// When buttonsState changes next by time alone (the Mac's clock), so the row is drawn again then; none once on.
export function buttonsChange(p: Prompt, t: RowTimes, now: number): number | undefined {
  const state = buttonsState(p, t, now);
  if (state === "hidden") return Math.min(t.seen + SETTLE, now + promptWait(p, now));
  if (state === "off") return Math.max(t.shown ?? now, t.placed) + STILL;
}

// blimpd types the pick only while the wait that began at p.at is still up with the same choice under pick.
export const answerBody = (p: Prompt, pick: number): AnswerBody => ({ id: crypto.randomUUID(), at: p.at, pick, label: choices(p)[pick] });

// Esc, only while that wait is still up (otherwise it would stop Claude's work).
export const stopBody = (p: Prompt): AnswerBody => ({ id: crypto.randomUUID(), stop: true, at: p.at });

// blimpd's refusal of an answer, in the words to show.
export function failureWords(message: string): string {
  if (message === "the question changed") return "The question changed. Open it to answer.";
  // a 404 "no session named <name>": it ended just before
  if (message === "the session ended" || message.startsWith("no session named")) return "That session ended.";
  // a blimpd older than 0.3 has no answer route
  if (message === "not found") return "This server's blimpd is too old to answer from here. Update it, or open the session.";
  if (message.startsWith("stopped:")) return "Stopped part way. Open it to answer again.";
  return `Not sent: ${message}`;
}
