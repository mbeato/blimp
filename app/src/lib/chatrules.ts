// Pure rules for a chat view: where the "New since you left" divider sits (matching iOS ChatRules.swift),
// per-session lastShown persistence, and "@" mention trigger/insertion in the message box.

import type { ChatMessage } from "./chat";

const LAST_SHOWN_KEY = "blimp.chatLastShown";
const KEEP_MS = 30 * 24 * 60 * 60_000;

// The message the "since you left" divider goes above: the first one newer than when this app last showed
// the chat (lastShown, ms), when Claude replied since and the session is still unread.
// undefined for no divider: read, never shown here, nothing new, every message new, or no assistant reply new.
export function sinceYouLeftFirst(
  messages: ChatMessage[],
  lastShown: number | undefined,
  unread: boolean,
): string | undefined {
  if (!unread || lastShown === undefined) return undefined;
  const i = messages.findIndex((m) => m.at > lastShown);
  if (i <= 0) return undefined;
  if (!messages.slice(i).some((m) => m.role === "assistant")) return undefined;
  return messages[i].id;
}

const defaultStorage = (): Storage | undefined => (typeof localStorage !== "undefined" ? localStorage : undefined);

export function readLastShown(storage: Storage | undefined = defaultStorage()): Record<string, number> {
  if (!storage) return {};
  try {
    const raw = storage.getItem(LAST_SHOWN_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function markLastShown(
  sessionKey: string,
  at: number = Date.now(),
  storage: Storage | undefined = defaultStorage(),
): void {
  if (!storage) return;
  const prev = readLastShown(storage);
  const next: Record<string, number> = {};
  for (const [k, v] of Object.entries(prev)) {
    if (at - v < KEEP_MS) next[k] = v;
  }
  next[sessionKey] = at;
  try {
    storage.setItem(LAST_SHOWN_KEY, JSON.stringify(next));
  } catch {}
}

export type MentionMatch = { start: number; end: number; query: string };

// Finds an active "@" mention ending at caret: the current whitespace-delimited token must start with "@".
export function mentionAt(text: string, caret: number): MentionMatch | null {
  if (caret <= 0) return null;
  const end = Math.min(caret, text.length);
  let i = end;
  while (i > 0 && !/\s/.test(text[i - 1])) i--;
  if (i >= end || text[i] !== "@") return null;
  return { start: i, end, query: text.slice(i + 1, end) };
}

// Replaces match with value followed by one space; if a space already follows match.end, reuses it.
export function insertMention(text: string, match: MentionMatch, value: string): { text: string; caret: number } {
  const before = text.slice(0, match.start);
  const after = text.slice(match.end);
  const space = after.startsWith(" ") ? "" : " ";
  const nextText = before + value + space + after;
  return { text: nextText, caret: match.start + value.length + 1 };
}
