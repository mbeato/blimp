import { createContext } from "react";
import type { ChatMessage } from "./chat";

export type Person = { id: string; name: string };
export type SharedMessage = { seq: number; model?: string; replyTo?: number; failed?: number; author: string; text: string; role: "user" | "assistant" | "comment" | "project-prompt" | "project-reply"; mentions: string[]; at: number };
export type Thread = {
  id: string; activity?: "starting" | "running" | "done" | "unavailable" | "withheld"; project?: string; channel?: string; owner: string; created: number; legacy: boolean; version: number;
  direct: string[]; inherited: string[]; people: string[]; seen: number; messages: SharedMessage[];
};
export type Room = {
  visibility: "public" | "private"; retained?: string[]; unread: number;
  id: string; name: string; people: string[]; local: string; readSeq: number;
  messages: { seq: number; authorName: string; text: string; mentions: Person[]; createdAt: number }[];
};
export type Multiplayer = {
  me: string; workspace: string; people: Person[]; rooms: Room[];
  threads: Map<string, Thread>; canCreate: boolean;
  channelSettings: (local: string) => void;
  create: (name: string, visibility: Room["visibility"]) => Promise<{ id: string }>;
  archived: Set<string>;
  archive: (name: string) => void;
  projectTicket: (channel: string, model: string, prompt: string) => Promise<string>;
  continueProject: (thread: Thread, prompt: string) => Promise<string>;
  executionChannel: (channel: string) => Promise<string>;
  post: (channel: string, text: string, mentions: string[]) => Promise<void>;
  reply: (thread: Thread, text: string, mentions: string[]) => Promise<void>;
  account: string;
  blocked: string;
  ask: (thread: Thread, text: string) => Promise<void>;
  start: (channel: string) => void;
  notice: (text: string) => void;
};
export const MultiplayerContext = createContext<Multiplayer | null>(null);

export function personTag(p: Person, people: Person[]) {
  let length = 6;
  while (length < p.id.length && people.some(q => q.id !== p.id && q.id.startsWith(p.id.slice(0, length)))) length++;
  return "@" + p.name.replace(/[\s·@]+/g, "_") + "·" + p.id.slice(0, length);
}

export function peopleItems(people: Person[], query: string) {
  return people.filter(p => p.name.toLowerCase().includes(query.toLowerCase())).map(p => ({
    kind: "person" as const, key: p.id, label: p.name, insert: personTag(p, people),
    sub: personTag(p, people).split("·").pop(),
  }));
}

// Keep the recipient in the editable draft. A stale or partially edited tag must
// never fall through to an AI send, even after a remount or membership change.
export function recipients(text: string, people: Person[], explicitReference?: string) {
  const ids = new Set<string>();
  for (const word of text.split(/\s+/)) {
    if (!word.startsWith("@")) continue;
    const tag = word.replace(/[.,!?;:]+$/, "");
    const p = people.find(p => personTag(p, people) === tag);
    if (p) ids.add(p.id);
    else if (tag.includes("·") || (tag !== explicitReference &&
      people.some(p => tag.toLowerCase() === "@" + p.name.toLowerCase()))) return null;
  }
  return [...ids];
}

export function inlineMessages(thread: Thread, people: Person[]): ChatMessage[] {
  return thread.messages.map((m): ChatMessage => {
    const id = "shared-" + m.seq;
    const person = people.find(p => p.id === m.author);
    const who = person ? personTag(person, people) : "Former member";
    const model = m.model === "codex" ? " · Codex" : "";
    if (m.role === "project-reply") {
      return { id, at: m.at, role: "assistant", text: who + " · " + thread.project + "\n\n" + m.text };
    }
    if (m.role === "project-prompt") return { id, at: m.at, role: "user", text: who + "\n" + m.text };
    if (m.role === "assistant") {
      const label = who + model + (m.replyTo ? " · Reply to #" + m.replyTo : "");
      return { id, at: m.at, role: "assistant", text: label + "\n\n" + m.text };
    }
    const kind = m.role === "comment" ? " · Comment" : model + " · Prompt #" + m.seq;
    const failure = m.failed ? " · No answer. Check the audience and your Codex login." : "";
    return { id, at: m.at, role: "user", text: who + kind + failure + "\n" + m.text };
  });
}
