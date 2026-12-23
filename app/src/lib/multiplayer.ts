import { createContext } from "react";
import type { PendingAttachment } from "../components/ChannelComposer";
import type { ChatMessage } from "./chat";
import type { SwitchModelOption } from "./api";

export type Person = { id: string; name: string };
export type SharedMessage = { seq: number; model?: string; replyTo?: number; failed?: number; author: string; text: string; role: "user" | "assistant" | "comment" | "project-prompt" | "project-reply"; mentions: string[]; at: number };
export type Thread = {
  id: string; parent?: string; activity?: "starting" | "running" | "done" | "unavailable" | "withheld"; project?: string; channel?: string; owner: string; created: number; legacy: boolean; version: number;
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
  instance?: string;
  workspaceOwner: boolean;
  canMove: boolean;
  move: (thread: Thread, local: string) => Promise<void>;
  destination?: string;
  sessionServer?: (name: string) => string | undefined;
  nextExecution?: string;
  attachments?: Map<string, PendingAttachment[]>;
  pinSaved: (thread: Thread, pinned: boolean) => void;
  channelSettings: (local: string) => void;
  runSelect?: (value: string, change: (id: string) => void) => React.ReactNode;
  create: (name: string, visibility: Room["visibility"], override?: string) => Promise<{ id: string }>;
  archived: Set<string>;
  archive: (name: string) => void;
  projectTicket: (channel: string, kind: string, model: string | undefined, prompt: string, parent?: Thread) => Promise<{id: string; ticket: string; delivered: () => void}>;
  continueProject: (thread: Thread, prompt: string) => Promise<{ticket: string; delivered: () => void}>;
  resumeProject?: (thread: Thread) => Promise<void>;
  manageAccount: (kind: string) => void;
  switchModel: (thread: Thread, choice: SwitchModelOption) => Promise<void>;
  modelAdvice: (job: string, writer: string, project?: string) => Promise<import("./modelAdvice").Advice | undefined>;
  checkProject: (thread: Thread) => Promise<void>;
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

// A human post has no execution destination. Keep model prompts and uploads
// pinned while the channel reconnects or its default changes in another window.
export function draftExecution(human: boolean, hasFiles: boolean, original: string, next?: string) {
  return human && !hasFiles ? "" : original || next || "";
}

export function modelAlias(model: string) {
  const name = model.replace(/^(claude|antigravity)\./, "");
  return name.replace(/(?:-tiered)?-(?:low|medium|high|xhigh)$/i, "").split("-").at(-1)!.toLowerCase();
}

// A late model reply must not pull an ongoing human conversation back into AI.
// Only the project starter can steer their live process. Guests can ask their own
// text-only Codex explicitly, using the existing per-account path.
export function routeMessage(t: Thread, me: string, liveProject: boolean, text: string,
  targets: string[] | null, file?: string) {
  const body = text.trim();
  const people = { to: "people", body } as const;
  if (!targets || targets.length) return people;
  const owner = !!t.project && t.owner === me;
  const tag = /^@([^\s]+)(?:\s+|$)/.exec(body);
  if (tag && tag[0].trim() !== file) {
    const alias = tag[1].toLowerCase();
    const prompt = body.slice(tag[0].length);
    if (!owner && alias === "codex") return { to: "personal", body: prompt } as const;
    if (owner && liveProject && [projectKind(t.project!), modelAlias(t.project!)].includes(alias))
      return { to: "project", body: prompt } as const;
    return people;
  }
  if (!owner || !liveProject) return people;
  for (let i = t.messages.length - 1; t.people.length > 1 && i >= 0; i--) {
    const { role } = t.messages[i];
    if (role === "project-prompt") break;
    if (role === "comment" || role === "user") return people;
  }
  return { to: "project", body } as const;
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

// Phase 10 stores a single model string. Unqualified records are always Codex.
export function projectModel(kind: string, model?: string) {
  return kind === "codex" || !model ? model ?? kind : kind + "." + model;
}

export function projectKind(model: string): "claude" | "antigravity" | "codex" {
  if (model === "claude" || model.startsWith("claude.")) return "claude";
  if (model === "antigravity" || model.startsWith("antigravity.")) return "antigravity";
  return "codex";
}

// The service rejects repeated request IDs atomically. Remember the reservation
// until the daemon acknowledges it, without persisting prompts or tickets here.
export async function projectDelivery(scope: unknown[], store: Pick<Storage, "getItem" | "setItem" | "removeItem"> = localStorage) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(scope)));
  const key = "blimp.delivery." + Array.from(new Uint8Array(hash)).join("-");
  const [requestId, thread] = (store.getItem(key) || crypto.randomUUID()).split(":");
  if (!thread) store.setItem(key, requestId);
  return {
    requestId, thread,
    reserved(id: string) { store.setItem(key, requestId + ":" + id); },
    delivered() { store.removeItem(key); },
  };
}
