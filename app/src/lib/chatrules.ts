// Pure rules for a chat view: where the "New since you left" divider sits (matching iOS ChatRules.swift),
// per-session lastShown persistence, "@" / "^" mention and "/" slash command trigger/insertion in the message box.

import type { ChatCommand } from "./api";
import type { ChatMessage } from "./chat";
import { fuzzyScore } from "./fuzzy";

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

// Same as sinceYouLeftFirst, plus a single-turn unread fallback: when an unread conversation only has
// one user turn so far (and either was never shown here or started after lastShown), place the divider
// right after the user prompt (above messages[1]) once an assistant reply has arrived.
export function resolveSinceYouLeft(
  messages: ChatMessage[],
  lastShown: number | undefined,
  unread: boolean,
): string | undefined {
  const direct = sinceYouLeftFirst(messages, lastShown, unread);
  if (direct) return direct;
  if (!unread || messages.length < 2) return undefined;
  if ((lastShown === undefined || messages[0].at > lastShown) && messages[0].role === "user") {
    const firstAssistant = messages.findIndex((m) => m.role === "assistant");
    if (firstAssistant > 0 && !messages.slice(firstAssistant + 1).some((m) => m.role === "user")) {
      return messages[1].id;
    }
  }
  return undefined;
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

export type MentionTrigger = "@" | "^";
export type MentionMatch = { trigger: MentionTrigger; start: number; end: number; query: string };

// Finds an active "@" or "^" mention ending at caret: the current whitespace-delimited token must start with "@" or "^".
export function mentionAt(text: string, caret: number): MentionMatch | null {
  if (caret <= 0) return null;
  const end = Math.min(caret, text.length);
  let i = end;
  while (i > 0 && !/\s/.test(text[i - 1])) i--;
  if (i >= end) return null;
  const trigger = text[i];
  if (trigger !== "@" && trigger !== "^") return null;
  return { trigger, start: i, end, query: text.slice(i + 1, end) };
}

// Replaces match with value followed by one space; if a space already follows match.end, reuses it.
export function insertMention(text: string, match: MentionMatch, value: string): { text: string; caret: number } {
  const before = text.slice(0, match.start);
  const after = text.slice(match.end);
  const space = after.startsWith(" ") ? "" : " ";
  const nextText = before + value + space + after;
  return { text: nextText, caret: match.start + value.length + 1 };
}

export type SlashMatch = { start: 0; end: number; query: string };

// Finds an active leading "/" command token when caret is inside it (no whitespace before caret).
export function slashAt(text: string, caret: number): SlashMatch | null {
  if (caret <= 0 || !text.startsWith("/")) return null;
  const pos = Math.min(caret, text.length);
  let end = text.length;
  for (let i = 1; i < text.length; i++) {
    if (/\s/.test(text[i])) {
      end = i;
      break;
    }
  }
  if (pos > end) return null;
  return { start: 0, end, query: text.slice(1, end) };
}

// Replaces match.start..match.end with "/name " (reusing an existing space at text[match.end] if present).
export function insertSlash(text: string, match: SlashMatch, name: string): { text: string; caret: number } {
  const value = `/${name}`;
  const before = text.slice(0, match.start);
  const after = text.slice(match.end);
  const space = after.startsWith(" ") ? "" : " ";
  return { text: before + value + space + after, caret: match.start + value.length + 1 };
}

// Extracts the leading slash command name (lowercased) when non-empty, else null.
export function activeSlashCommand(text: string): string | null {
  if (!text.startsWith("/")) return null;
  const m = /^\/([^\s]+)/.exec(text);
  return m ? m[1].toLowerCase() : null;
}

function commandScore(cmd: ChatCommand, query: string, q: string): number | null {
  const name = cmd.name.toLowerCase();
  const nameScore = fuzzyScore(query, cmd.name);
  if (nameScore !== null) {
    if (name === q) return 15000 + nameScore;
    if (name.startsWith(q)) return 10000 + nameScore;
    return 5000 + nameScore;
  }
  return fuzzyScore(query, cmd.description);
}

// Filters and ranks slash commands/skills: exact/prefix name > fuzzy name > fuzzy description,
// with Commands grouped before Skills to match menu sections and keyboard navigation.
export function filterCommands(commands: ChatCommand[], query: string, limit = 12): ChatCommand[] {
  if (limit <= 0 || commands.length === 0) return [];
  const q = query.trim().toLowerCase();
  if (!q) {
    const cmds = commands.filter((c) => c.group === "command");
    const skills = commands.filter((c) => c.group === "skill");
    if (cmds.length + skills.length <= limit) return [...cmds, ...skills];
    if (cmds.length === 0) return skills.slice(0, limit);
    if (skills.length === 0) return cmds.slice(0, limit);
    const skillCap = Math.min(skills.length, Math.max(4, Math.floor(limit / 3)), limit);
    const cmdTake = Math.min(cmds.length, limit - skillCap);
    const skillTake = Math.min(skills.length, limit - cmdTake);
    return [...cmds.slice(0, cmdTake), ...skills.slice(0, skillTake)];
  }
  const scored: { cmd: ChatCommand; score: number }[] = [];
  for (const cmd of commands) {
    const s = commandScore(cmd, query, q);
    if (s !== null) scored.push({ cmd, score: s });
  }
  const top = scored
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((s) => s.cmd);
  const cmds = top.filter((c) => c.group === "command");
  const skills = top.filter((c) => c.group === "skill");
  return [...cmds, ...skills];
}
