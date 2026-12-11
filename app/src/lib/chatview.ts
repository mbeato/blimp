// Which view a session's split shows: its conversation as chat (ChatView) or its terminal (TerminalView).
// The setting (Open sessions as) decides, unless a view was picked for that session on this Mac; a session
// blimpd can't serve as chat (Session.chat absent) is always the terminal.

import type { Prompt, Session } from "./api";
import { isAntigravity, isClaude } from "./sessions";

export type View = "chat" | "terminal";

const isCodex = (s: Pick<Session, "kind" | "harness">) =>
  s.kind !== "codex-login" && (s.harness === "codex" || s.kind === "codex");

// The sessions that get the switch: the kinds of agent blimp shows, or will show, as chat.
export const hasSwitch = (s: Pick<Session, "kind" | "harness">) => isClaude(s) || isAntigravity(s) || isCodex(s);

// Why the Chat side is off, or null when chat is available.
export function whyNoChat(s: Pick<Session, "kind" | "harness" | "chat">): string | null {
  if (s.chat) return null;
  // blimpd sets chat on every Claude, Antigravity, and Codex session, so one without it is an older blimpd.
  if (isClaude(s) || isAntigravity(s) || isCodex(s)) return "Update the server to use chat";
  return "Chat isn't available for this kind of session";
}

// The agent a chat is with, for the words that name it ("Stop Claude").
export const agentName = (s: Pick<Session, "kind" | "harness">) =>
  isAntigravity(s) ? "Antigravity" : isCodex(s) ? "Codex" : "Claude";

// What the chat's card asks about: the session's prompt; or, for an Antigravity or Codex session waiting on an
// approval or a question, which the chat can't answer yet, the card that sends you to the terminal.
export function chatPrompt(s: Pick<Session, "kind" | "harness" | "state" | "stateSince" | "prompt" | "note">): Prompt | undefined {
  if (s.prompt || s.state !== "waiting") return s.prompt;
  if (isAntigravity(s)) {
    const note = s.note?.status === "question" ? s.note : undefined;
    return { kind: "other", answerable: false, at: note?.at ?? s.stateSince, ...(note && { summary: note.text }) };
  }
  if (isCodex(s)) {
    return { kind: "other", answerable: false, at: s.stateSince, summary: "Waiting for approval in Codex" };
  }
  return undefined;
}

export function viewFor(s: Pick<Session, "name" | "chat">, setting: View, picked: Record<string, View>): View {
  if (!s.chat) return "terminal";
  return Object.hasOwn(picked, s.name) ? picked[s.name] : setting;
}

// The views picked per session (by zmx name), in localStorage, one entry per server (its ServerLink key):
// session names are only unique on their own server, and each pane prunes against its own server's list.
export const pickedKey = (server: string) => `blimp.sessionViews/${server}`;

const isView = (v: unknown): v is View => v === "chat" || v === "terminal";

// What was saved, keeping only entries that are a view: anything else is as if never picked.
export function readPicked(raw: string | null): Record<string, View> {
  let v: unknown;
  try {
    v = JSON.parse(raw ?? "null");
  } catch {
    return {};
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return {};
  return Object.fromEntries(Object.entries(v).filter(([, view]) => isView(view)));
}

export const pick = (picked: Record<string, View>, name: string, view: View): Record<string, View> => ({ ...picked, [name]: view });

// Forgets the sessions that ended, so a later session with the same name starts from the setting.
export function prune(picked: Record<string, View>, live: string[]): Record<string, View> {
  const keep = new Set(live);
  return Object.fromEntries(Object.entries(picked).filter(([name]) => keep.has(name)));
}

const squash = (t: string) => t.replace(/\s+/g, " ").trim();

// Whether a message you sent is one the session holds queued (it then shows once, in the Queued list): the same text,
// whitespace squashed. agy shows a message of several lines by its first line and "...": then its first line.
export function isQueued(text: string, queued: string[]): boolean {
  const first = squash(text.split("\n", 1)[0]);
  return queued.some((q) => squash(q) === squash(text) || (text.includes("\n") && q.endsWith("...") && squash(q.slice(0, -3)) === first));
}
