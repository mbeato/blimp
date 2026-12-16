// The chat socket (docs/DESIGN.md, Chat): a Claude session's conversation as messages, and a way to type
// into it. The frames become state through pure functions (onFrame, onClosed, queued), so they are tested
// without a socket; ChatClient owns the socket, reconnects, and sends.

import { peerMessage } from "./chatrows";
import { backoff } from "./connection";

// The socket's messages (blimpd's chat.ts). A tool message comes again under the same id once it has output.
// title: what a command is for (a Bash call's description), when Claude gave one.
export type DiffPreview = { file: string; path: string; added: number; removed: number; lines: string[]; more?: number };
export type AgentInfo = { id?: string; role?: string; async?: boolean };

export type ToolMessage = {
  id: string;
  at: number;
  doneAt?: number;
  role: "tool";
  name: string;
  summary: string;
  title?: string;
  input: string;
  output?: string;
  error?: boolean;
  diff?: DiffPreview;
  agent?: AgentInfo;
};
export type ChatMessage =
  | { id: string; at: number; role: "user"; text: string }
  | { id: string; at: number; role: "assistant"; text: string; model?: string; durationMs?: number }
  | { id: string; at: number; role: "compacted" }
  | ToolMessage
  | { id: string; at: number; role: "shell"; input: string; output?: string }
  | { id: string; at: number; role: "visual"; title: string; visual: string; summary: string; gone?: true }
  | { id: string; at: number; role: "file"; file: string; name: string; image?: true; summary: string; gone?: true }
  // A line nobody typed (an Antigravity session's): why a reply failed, or a message from another session (its body),
  // or an explicit model/tool switch divider.
  | { id: string; at: number; role: "notice"; kind: "error" | "peer"; text: string; body?: string }
  | { id: string; at: number; role: "notice"; kind: "switch"; text: string; file?: string; inPlace?: true };

// A message you sent that the log hasn't shown yet. sent: blimpd typed it. failed: it said why not.
export type Outgoing = { id: string; text: string; files: string[]; state: "sending" | "sent" | "failed"; error?: string };

export type ChatState = {
  phase: "connecting" | "live" | "unreadable" | "reconnecting" | "ended";
  messages: ChatMessage[];
  outgoing: Outgoing[];
  notice?: string; // why an answer, a stop or a deny wasn't typed ("the question changed")
  draft?: string; // the reply Claude is writing, as plain text off its screen, until the log has it
  queued?: string[]; // the messages Claude Code holds queued, off its screen
  effort?: string; // the session's effort level (e.g. "high")
  cost?: number; // cumulative USD cost of this session (main + subagents)
  retryAt?: number; // when the next reconnect attempt runs (ms)
};

export const initial: ChatState = { phase: "connecting", messages: [], outgoing: [] };

export type Frame =
  | { type: "history"; messages: ChatMessage[] }
  | { type: "append"; messages: ChatMessage[] }
  | { type: "reset" }
  | { type: "unreadable" }
  | { type: "ack"; id: string }
  | { type: "error"; id: string; error: string }
  | { type: "draft"; text: string }
  | { type: "queued"; messages: string[] }
  | { type: "unqueued"; id: string; text: string }
  | { type: "meta"; effort?: string; cost?: number };

const noDraft = (s: ChatState): ChatState => {
  if (s.draft === undefined) return s;
  const { draft: _, ...rest } = s;
  return rest;
};

const noQueue = (s: ChatState): ChatState => {
  if (s.queued === undefined) return s;
  const { queued: _, ...rest } = s;
  return rest;
};

const noRetry = (s: ChatState): ChatState => {
  if (s.retryAt === undefined) return s;
  const { retryAt: _, ...rest } = s;
  return rest;
};

const noMeta = (s: ChatState): ChatState => {
  if (s.effort === undefined && s.cost === undefined) return s;
  const { effort: _e, cost: _c, ...rest } = s;
  return rest;
};

// An entry with a known id replaces it in place; a new one goes at the end.
function merge(list: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  const out = list.slice();
  const index = new Map(out.map((m, i) => [m.id, i]));
  for (const m of incoming) {
    const i = index.get(m.id);
    if (i === undefined) {
      index.set(m.id, out.length);
      out.push(m);
    } else out[i] = m;
  }
  return out;
}

export function onFrame(s: ChatState, f: Frame): ChatState {
  switch (f.type) {
    case "history":
      // A sent message is in the log by now, or was before this history's end.
      return { ...noRetry(noQueue(noDraft(s))), phase: "live", messages: f.messages, outgoing: s.outgoing.filter((o) => o.state !== "sent") };
    case "append": {
      // The log only shows typed prompts as user messages, so each one arriving is the oldest sent message, now
      // there. One at a time: a message sent while Claude works is queued, and logged only when its turn comes.
      // A message from another Claude session is logged as a user entry too, but it isn't one you typed.
      let shown = f.messages.filter((m) => m.role === "user" && !peerMessage(m.text)).length;
      const outgoing = shown ? s.outgoing.filter((o) => o.state !== "sent" || shown-- <= 0) : s.outgoing;
      // A reply in the log takes the place of its draft.
      const base = f.messages.some((m) => m.role === "assistant") ? noDraft(s) : s;
      return { ...base, messages: merge(s.messages, f.messages), outgoing };
    }
    case "reset":
      return { ...noMeta(noQueue(noDraft(s))), messages: [] };
    case "unreadable":
      return { ...noRetry(s), phase: "unreadable", messages: [] };
    case "ack":
      if (!s.outgoing.some((o) => o.id === f.id)) return s;
      return { ...s, outgoing: s.outgoing.map((o) => (o.id === f.id ? { id: o.id, text: o.text, files: o.files, state: "sent" } : o)) };
    case "error":
      if (!s.outgoing.some((o) => o.id === f.id)) return { ...s, notice: f.error };
      return { ...s, outgoing: s.outgoing.map((o) => (o.id === f.id ? { ...o, state: "failed", error: f.error } : o)) };
    case "draft":
      return f.text ? { ...s, draft: f.text } : noDraft(s);
    case "queued":
      return f.messages.length ? { ...s, queued: f.messages } : noQueue(s);
    case "unqueued":
      // The text goes to the message box (ChatClient's onUnqueued), not into the state.
      return s;
    case "meta":
      return {
        ...s,
        ...(f.effort !== undefined && { effort: f.effort }),
        ...(f.cost !== undefined && { cost: f.cost }),
      };
  }
}

// 4000: blimpd says the session ended. Anything else is a dropped link, which the client reconnects.
export function onClosed(s: ChatState, code: number): ChatState {
  return { ...noRetry(noQueue(noDraft(s))), phase: code === 4000 ? "ended" : "reconnecting" };
}

export function queued(s: ChatState, o: { id: string; text: string; files: string[] }): ChatState {
  return { ...s, outgoing: [...s.outgoing, { id: o.id, text: o.text, files: o.files, state: "sending" }] };
}

export type Answer =
  | { at: number; pick: number; label: string }
  | { at: number; answers: { picks?: number[]; text?: string }[]; labels: string[][] };

const ROLES = new Set(["user", "assistant", "compacted", "tool", "shell", "visual", "file", "notice"]);
// A role this app doesn't know yet (a newer blimpd's) is left out, as the phone hides one.
const known = (list: unknown[]): ChatMessage[] =>
  list.filter((m): m is ChatMessage => !!m && typeof (m as any).id === "string" && ROLES.has((m as any).role));

// A text frame as a Frame, or null for anything this app can't read or doesn't know.
export function readFrame(data: unknown): Frame | null {
  if (typeof data !== "string") return null;
  let m: any;
  try {
    m = JSON.parse(data);
  } catch {
    return null;
  }
  if ((m?.type === "history" || m?.type === "append") && Array.isArray(m.messages)) return { type: m.type, messages: known(m.messages) };
  if (m?.type === "reset" || m?.type === "unreadable") return { type: m.type };
  if (m?.type === "ack" && typeof m.id === "string") return { type: "ack", id: m.id };
  if (m?.type === "error" && typeof m.id === "string" && typeof m.error === "string") return { type: "error", id: m.id, error: m.error };
  if (m?.type === "draft" && typeof m.text === "string") return { type: "draft", text: m.text };
  if (m?.type === "queued" && Array.isArray(m.messages)) return { type: "queued", messages: m.messages.filter((x: unknown) => typeof x === "string") };
  if (m?.type === "unqueued" && typeof m.id === "string" && typeof m.text === "string") return { type: "unqueued", id: m.id, text: m.text };
  if (m?.type === "meta") {
    const effort = typeof m.effort === "string" ? m.effort : undefined;
    const cost = typeof m.cost === "number" && Number.isFinite(m.cost) ? m.cost : undefined;
    return { type: "meta", ...(effort !== undefined && { effort }), ...(cost !== undefined && { cost }) };
  }
  return null;
}

const CONNECTING = 0; // WebSocket.CONNECTING
const OPEN = 1; // WebSocket.OPEN, as a number: a test's stand-in socket has no such constant

export class ChatClient {
  private s: ChatState = initial;
  private ws: WebSocket | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private closed = false;
  private active = true;
  private Socket: typeof WebSocket;
  private newId: () => string;
  private protocols?: () => string[] | undefined;
  private onUnqueued: (text: string) => void;

  constructor(
    private url: () => string | null,
    private onChange: (s: ChatState) => void,
    // onUnqueued: the text of the queued messages unqueue took back, for the message box.
    deps: {
      WebSocket?: typeof WebSocket;
      protocols?: () => string[] | undefined;
      id?: () => string;
      onUnqueued?: (text: string) => void;
      active?: boolean;
      seed?: Partial<Pick<ChatState, "messages" | "effort" | "cost">>;
    } = {},
  ) {
    this.protocols = deps.protocols;
    this.Socket = deps.WebSocket ?? WebSocket;
    this.newId = deps.id ?? (() => crypto.randomUUID());
    this.onUnqueued = deps.onUnqueued ?? (() => {});
    this.active = deps.active ?? true;
    if (deps.seed) {
      this.s = {
        ...initial,
        ...(deps.seed.messages && { messages: deps.seed.messages }),
        ...(deps.seed.effort !== undefined && { effort: deps.seed.effort }),
        ...(deps.seed.cost !== undefined && { cost: deps.seed.cost }),
      };
    }
    this.connect();
  }

  get state(): ChatState {
    return this.s;
  }

  private set(s: ChatState) {
    if (s === this.s) return;
    this.s = s;
    this.onChange(s);
  }

  private connect() {
    this.timer = null;
    if (this.closed) return;
    const url = this.url();
    // No server link yet: wait and try again, as after a drop.
    if (!url) return this.reconnectLater();
    this.set(noRetry(this.s));
    const ws = new this.Socket(url, this.protocols?.());
    this.ws = ws;
    ws.onopen = () => {
      if (ws !== this.ws) return;
      this.attempt = 0;
      this.set(noRetry(this.s));
      if (!this.active) this.write({ type: "focus", active: false });
      // blimpd types an id at most once, so what may or may not have gone before the drop goes again.
      for (const o of this.s.outgoing) if (o.state === "sending") this.write({ type: "input", ...this.input(o) });
    };
    ws.onmessage = (e) => {
      if (ws !== this.ws) return;
      const f = readFrame(e.data);
      if (f?.type === "unqueued") this.onUnqueued(f.text);
      else if (f) this.set(onFrame(this.s, f));
    };
    ws.onclose = (e) => {
      if (ws !== this.ws || this.closed) return;
      this.ws = null;
      const next = onClosed(this.s, e.code);
      if (next.phase === "ended") this.set(next);
      else this.reconnectLater(next);
    };
  }

  private reconnectLater(base = this.s) {
    const ms = backoff(this.attempt++);
    this.set({ ...base, phase: "reconnecting", retryAt: Date.now() + ms });
    this.timer = setTimeout(() => this.connect(), ms);
  }

  reconnectNow() {
    if (this.closed || this.s.phase === "ended") return;
    if (this.ws && (this.ws.readyState === CONNECTING || this.ws.readyState === OPEN)) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.attempt = 0;
    this.set(noRetry(this.s));
    this.connect();
  }

  private input(o: { id: string; text: string; files: string[] }) {
    return { id: o.id, text: o.text, ...(o.files.length > 0 && { files: o.files }) };
  }

  // Sent only on an open socket. An input not sent here goes when the socket opens; anything else is
  // not kept, since a late Stop or answer could land on what Claude does next.
  private write(m: object) {
    if (this.ws?.readyState === OPEN) this.ws.send(JSON.stringify(m));
  }

  send(text: string, files: string[] = []) {
    const o = { id: this.newId(), text, files };
    this.set(queued(this.s, o));
    this.write({ type: "input", ...this.input(o) });
  }

  // A refusal can reuse its id. An explicit resend after ack needs a new one:
  // blimpd remembers the original even if the terminal dropped the input.
  retry(id: string) {
    const o = this.s.outgoing.find((x) => x.id === id);
    if (!o || o.state === "sending") return;
    if (o.state === "sent") {
      this.discard(id);
      return this.send(o.text, o.files);
    }
    this.set({ ...this.s, outgoing: this.s.outgoing.map((x) => (x === o ? { id: o.id, text: o.text, files: o.files, state: "sending" } : x)) });
    this.write({ type: "input", ...this.input(o) });
  }

  discard(id: string) {
    this.set({ ...this.s, outgoing: this.s.outgoing.filter((x) => x.id !== id) });
  }

  answer(a: Answer) {
    this.write({ type: "answer", id: this.newId(), ...a });
  }

  stop() {
    this.write({ type: "interrupt", id: this.newId() });
  }

  // Takes Claude Code's queued messages back: their text comes to onUnqueued.
  unqueue() {
    this.write({ type: "unqueue", id: this.newId() });
  }

  // Esc only while Claude still waits on the prompt that started at `at`.
  dismiss(at: number) {
    this.write({ type: "interrupt", id: this.newId(), at });
  }

  deny(at: number, text: string) {
    this.write({ type: "deny", id: this.newId(), at, text });
  }

  clearNotice() {
    if (this.s.notice === undefined) return;
    const { notice: _, ...rest } = this.s;
    this.set(rest);
  }

  // Tells blimpd whether this mounted chat is currently visible, so hidden sockets can skip screen polling.
  setActive(active: boolean) {
    if (this.active === active) return;
    this.active = active;
    this.write({ type: "focus", active });
  }

  close() {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.ws?.close();
    this.ws = null;
    this.s = noRetry(this.s);
  }
}
