# Mac Chat View (stage 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A session's split in the Mac app can show its conversation as a chat (read, send, attach, answer prompts, stop) with a switch back to today's terminal, for Claude-family sessions.

**Architecture:** The chat is drawn over the real terminal. `blimpd` already serves a Claude session's conversation on a WebSocket (`GET /sessions/<name>/chat`, `src/chatsocket.ts`) and types what the client sends into the real terminal. Stage 1 adds one field to `Session` on the server and a chat view in the app that speaks that socket. `TerminalView` is not changed and stays mounted under the chat.

**Tech Stack:** Bun + TypeScript (`blimpd`, `src/`), React 19 + TypeScript + Vite (`app/`), `bun test` for unit tests, Playwright for end-to-end tests against a real test `blimpd`.

**Spec:** `docs/superpowers/specs/2026-12-10-mac-chat-view-design.md`. Read it first. Also read `docs/DESIGN.md`, section "Chat" (the socket's protocol, word for word) and "Answering a question dialog".

## Global Constraints

- Work in the worktree `/Users/mbeato/blimp-chat`, branch `mac-chat`. Never touch `/Users/mbeato/blimp`.
- Do not commit. Leave each task's changes in the working tree; the reviewer commits (commits here are signed).
- `app/src/components/TerminalView.tsx` is not modified. The terminal view must behave exactly as before.
- `app/src/components/TerminalPane.tsx` (1,300 lines) grows by wiring only: the switch, the view choice, mounting `ChatView`. Chat logic lives in the new files.
- No new dependencies. Markdown goes through `parseMarkdown` in `app/src/lib/markdown.ts`, used the way `app/src/components/FileViews.tsx` uses it (same sanitizing, same link handling).
- The socket's protocol is not changed. The app sends and reads exactly what `docs/DESIGN.md` "Chat" describes.
- Match the code's style: comments say why in plain words, fields absent from an older `blimpd` are typed optional with "(older blimpd: absent)".
- Copy (exact strings): switch labels `Chat` and `Terminal`; command title `Show Chat or Terminal`; setting label `Open sessions as` with options `Chat` and `Terminal`; `Reconnecting…`; `This session has ended.`; `Open terminal`; `Session compacted`; `Stop`.
- The setting ships as `"chat"`. Every existing end-to-end spec must keep passing: `openApp` in `app/e2e/helpers.ts` sets the setting to `"terminal"` unless a spec asks for chat (Task 3).
- Unit tests: `cd app && bun test src`. Server tests: `bun test --parallel` at the repo root. Type check and build: `cd app && bun run build`. End-to-end: `cd app && bun run e2e` (needs `zmx` and key-based `ssh localhost`; if the environment can't run it, stop and report that, do not skip silently).

## File Structure

| File | Responsibility |
|---|---|
| `src/sessions.ts` (modify) | `Session.chat?: true` |
| `test/sessions.test.ts` (modify) | when `chat` is set |
| `app/src/lib/api.ts` (modify) | `Session.chat`, the full `Prompt` type, `chatUrl()` |
| `app/src/lib/chat.ts` (create) | the socket's frames as state (pure), and the client that owns the socket |
| `app/src/lib/chat.test.ts` (create) | its tests |
| `app/src/lib/chatview.ts` (create) | which view a session shows; the remembered choice |
| `app/src/lib/chatview.test.ts` (create) | its tests |
| `app/src/lib/settings.ts`, `components/SettingsDialog.tsx` (modify) | `sessionView` |
| `app/src/lib/commands.ts` (modify) | `toggle-view`, ⇧⌘J |
| `app/src/components/ChatView.tsx` (create) | the list, the working line, the message box |
| `app/src/components/ChatMessageView.tsx` (create) | one message of each role |
| `app/src/components/PromptCard.tsx` (create) | permission, plan, question, trust |
| `app/src/components/ViewSwitch.tsx` (create) | the Chat \| Terminal switch |
| `app/src/components/TerminalPane.tsx` (modify) | wiring |
| `app/src/styles/app.css` (modify) | chat styles, from the theme's variables |
| `app/e2e/chat.spec.ts` (create), `app/e2e/helpers.ts` (modify) | end-to-end |
| `docs/DESIGN.md`, `docs/MAC-CHECKLIST.md` (modify) | the docs of record |

---

### Task 1: `Session.chat` on the server

**Files:**
- Modify: `src/sessions.ts` (the `Session` type near line 58–71, and where a session is assembled near line 401–435)
- Test: `test/sessions.test.ts`
- Modify: `docs/DESIGN.md` (where `Session`'s fields are listed)

**Interfaces:**
- Produces: `Session.chat?: true` in `GET /sessions` and the events socket: present when the session's harness is `"claude"` or `"glm"`. Absent otherwise.

Why every Claude-harness session and not only one with a `sessionId`: the chat socket already copes with a Claude session that has no conversation yet (it sends `unreadable`, then `reset` and `history` once Claude starts; see `start()` and `tick()` in `src/chatsocket.ts`). One rule on both sides keeps the app from flipping views while a new session starts.

- [ ] **Step 1: Write the failing test.** In `test/sessions.test.ts`, following how that file already builds sessions for its other field tests, add:

```ts
test("chat is set for Claude-harness sessions only", () => {
  expect(chatable("claude")).toBe(true);
  expect(chatable("glm")).toBe(true);
  for (const h of ["codex", "antigravity", "shell", "run", "custom"] as const) expect(chatable(h)).toBe(false);
});
```

- [ ] **Step 2: Run it.** `bun test test/sessions.test.ts` → FAIL (`chatable` is not exported).

- [ ] **Step 3: Implement.** In `src/sessions.ts`:

```ts
// Whether blimpd can serve this session's conversation as chat (chatsocket.ts). Stage 1: Claude Code only.
export const chatable = (harness: Harness) => harness === "claude" || harness === "glm";
```

Add to the `Session` type: `chat?: true; // its conversation can be shown as chat (chatsocket.ts); absent for kinds without a reader`. Where the session object is assembled (beside `harness,`): `...(chatable(harness) && { chat: true as const }),`.

In `src/chatsocket.ts`, make `isClaudeChat` use it when `harness` is there, so there is one rule: `s.harness !== undefined ? chatable(s.harness) : isClaudeKind(...)`.

- [ ] **Step 4: Run.** `bun test --parallel` → all pass (including `test/chatsocket.test.ts`).

- [ ] **Step 5: Docs.** In `docs/DESIGN.md`, where `Session`'s fields are described, add `chat` in the style of its neighbours: `chat: true` when blimpd can serve the session's conversation on the chat socket (a Claude Code kind); absent otherwise.

---

### Task 2: The chat client (`lib/chat.ts`)

**Files:**
- Modify: `app/src/lib/api.ts`
- Create: `app/src/lib/chat.ts`
- Test: `app/src/lib/chat.test.ts`

**Interfaces:**
- Consumes: the socket protocol in `docs/DESIGN.md` "Chat"; `backoff` from `app/src/lib/connection.ts` (as `TerminalView` uses it).
- Produces (later tasks rely on these exact names):

```ts
// api.ts
export type Question = { question: string; header?: string; multiSelect: boolean; preview?: true; options: { label: string; description?: string }[] };
export type Prompt = { at: number } & (
  | { kind: "permission"; tool: string; summary: string; options: string[]; keys: string[]; answerable: true; input?: string; plan?: string; risky?: boolean }
  | { kind: "question"; questions: Question[]; answerable: boolean }
  | { kind: "trust"; folder: string; options: string[]; answerable: true }
  | { kind: "other"; answerable: false }
);
// Session gains: chat?: true; and prompt?: Prompt (replacing the narrower type; keep every field the app already reads).
// Api gains: chatUrl(name: string): string  ->  this.wsUrl(`/sessions/${encodeURIComponent(name)}/chat`)

// chat.ts
export type ToolMessage = { id: string; at: number; role: "tool"; name: string; summary: string; input: string; output?: string; error?: boolean };
export type ChatMessage =
  | { id: string; at: number; role: "user"; text: string }
  | { id: string; at: number; role: "assistant"; text: string }
  | { id: string; at: number; role: "compacted" }
  | ToolMessage
  | { id: string; at: number; role: "shell"; input: string; output?: string }
  | { id: string; at: number; role: "visual"; title: string; visual: string; summary: string; gone?: true }
  | { id: string; at: number; role: "file"; file: string; name: string; image?: true; summary: string; gone?: true };

// A message you sent that the log hasn't shown yet. sent: blimpd typed it. failed: it said why not.
export type Outgoing = { id: string; text: string; files: string[]; state: "sending" | "sent" | "failed"; error?: string };

export type ChatState = {
  phase: "connecting" | "live" | "unreadable" | "reconnecting" | "ended";
  messages: ChatMessage[];
  outgoing: Outgoing[];
  notice?: string; // why an answer, a stop or a deny wasn't typed ("the question changed")
};
export const initial: ChatState;

export type Frame =
  | { type: "history"; messages: ChatMessage[] }
  | { type: "append"; messages: ChatMessage[] }
  | { type: "reset" }
  | { type: "unreadable" }
  | { type: "ack"; id: string }
  | { type: "error"; id: string; error: string };

export function onFrame(s: ChatState, f: Frame): ChatState;        // pure
export function onClosed(s: ChatState, code: number): ChatState;   // pure: 4000 -> ended, else reconnecting
export function queued(s: ChatState, o: { id: string; text: string; files: string[] }): ChatState; // pure

export type Answer =
  | { at: number; pick: number; label: string }
  | { at: number; answers: ({ picks?: number[]; text?: string })[]; labels: string[][] };

export class ChatClient {
  constructor(url: () => string | null, onChange: (s: ChatState) => void, deps?: { WebSocket?: typeof WebSocket; id?: () => string });
  readonly state: ChatState;
  send(text: string, files?: string[]): void;   // an input
  retry(id: string): void;                       // a failed input, again, same id
  discard(id: string): void;                     // drop a failed input
  answer(a: Answer): void;
  stop(): void;                                  // interrupt without at
  dismiss(at: number): void;                     // interrupt with at
  deny(at: number, text: string): void;
  clearNotice(): void;
  close(): void;
}
```

Rules `onFrame` implements:
- `history`: `messages` replaced, `phase` `"live"`, and `outgoing` loses every `"sent"` entry.
- `append`: merged by `id` (an entry with a known `id` replaces it in place, a new one goes at the end: a tool message comes again with its output). If the append has a `user` message, every `"sent"` outgoing entry is dropped (the log now shows it).
- `reset`: `messages` emptied (a `history` follows).
- `unreadable`: `phase` `"unreadable"`, `messages` emptied.
- `ack` for an outgoing input: its state becomes `"sent"`. `ack` for anything else: no change.
- `error` for an outgoing input: `"failed"` with the error. `error` for anything else: `notice` is the error.

`ChatClient`: opens `url()` (null: waits and retries as `reconnecting`), parses each text frame as a `Frame` (ignores what it can't parse or doesn't know), applies `onFrame`, calls `onChange`. On close: `onClosed`; unless ended or `close()` was called, reconnects after `backoff(attempt)`; on reopen, every `"sending"` input is sent again with the same `id` (blimpd types an `id` at most once). `send` appends via `queued` and writes `{ type: "input", id, text, files? }` (no `files` key when empty). Ids: `crypto.randomUUID()` unless `deps.id` is given.

- [ ] **Step 1: Write the failing tests** in `app/src/lib/chat.test.ts`:

```ts
import { expect, test } from "bun:test";
import { ChatClient, initial, onClosed, onFrame, queued, type ChatMessage, type ChatState } from "./chat";

const user = (id: string, text: string): ChatMessage => ({ id, at: 1, role: "user", text });
const says = (id: string, text: string): ChatMessage => ({ id, at: 2, role: "assistant", text });
const live = (messages: ChatMessage[] = []): ChatState => onFrame(initial, { type: "history", messages });

test("history replaces the messages and goes live", () => {
  const s = onFrame({ ...initial, messages: [says("x", "old")] }, { type: "history", messages: [user("a", "hi")] });
  expect(s.phase).toBe("live");
  expect(s.messages).toEqual([user("a", "hi")]);
});

test("append adds new messages and replaces one with the same id in place", () => {
  const tool = { id: "t", at: 3, role: "tool" as const, name: "Bash", summary: "Ran ls", input: "ls" };
  let s = onFrame(live([user("a", "hi")]), { type: "append", messages: [tool] });
  s = onFrame(s, { type: "append", messages: [{ ...tool, output: "a.txt" }, says("b", "done")] });
  expect(s.messages.map((m) => m.id)).toEqual(["a", "t", "b"]);
  expect((s.messages[1] as any).output).toBe("a.txt");
});

test("reset empties the list; unreadable says so", () => {
  expect(onFrame(live([user("a", "hi")]), { type: "reset" }).messages).toEqual([]);
  const s = onFrame(live([user("a", "hi")]), { type: "unreadable" });
  expect(s.phase).toBe("unreadable");
  expect(s.messages).toEqual([]);
});

test("a sent message stays until the log shows a user message", () => {
  let s = queued(live(), { id: "m1", text: "hello", files: [] });
  expect(s.outgoing).toEqual([{ id: "m1", text: "hello", files: [], state: "sending" }]);
  s = onFrame(s, { type: "ack", id: "m1" });
  expect(s.outgoing[0].state).toBe("sent");
  s = onFrame(s, { type: "append", messages: [says("b", "thinking about it")] });
  expect(s.outgoing).toHaveLength(1);
  s = onFrame(s, { type: "append", messages: [user("u", "hello")] });
  expect(s.outgoing).toEqual([]);
});

test("a refused message is kept as failed, with the reason", () => {
  let s = queued(live(), { id: "m1", text: "hello", files: [] });
  s = onFrame(s, { type: "error", id: "m1", error: "Claude is asking something. Answer it first." });
  expect(s.outgoing[0]).toMatchObject({ state: "failed", error: "Claude is asking something. Answer it first." });
  expect(s.notice).toBeUndefined();
});

test("an error for an answer is a notice", () => {
  expect(onFrame(live(), { type: "error", id: "a1", error: "the question changed" }).notice).toBe("the question changed");
});

test("closing with 4000 ends the chat; anything else reconnects", () => {
  expect(onClosed(live(), 4000).phase).toBe("ended");
  expect(onClosed(live(), 1006).phase).toBe("reconnecting");
});

// A socket the test drives by hand.
class FakeSocket {
  static all: FakeSocket[] = [];
  sent: any[] = [];
  onopen?: () => void;
  onmessage?: (e: { data: string }) => void;
  onclose?: (e: { code: number }) => void;
  readyState = 0;
  constructor(public url: string) {
    FakeSocket.all.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  frame(f: object) {
    this.onmessage?.({ data: JSON.stringify(f) });
  }
}

test("the client sends an input with an id and marks it sent on ack", () => {
  FakeSocket.all = [];
  const states: ChatState[] = [];
  const c = new ChatClient(() => "ws://x/chat", (s) => states.push(s), { WebSocket: FakeSocket as any, id: () => "m1" });
  const ws = FakeSocket.all[0];
  ws.open();
  ws.frame({ type: "history", messages: [] });
  c.send("hello");
  expect(ws.sent).toEqual([{ type: "input", id: "m1", text: "hello" }]);
  ws.frame({ type: "ack", id: "m1" });
  expect(c.state.outgoing[0].state).toBe("sent");
  c.close();
});

test("answers, stop, dismiss and deny go out as the protocol's messages", () => {
  FakeSocket.all = [];
  let n = 0;
  const c = new ChatClient(() => "ws://x/chat", () => {}, { WebSocket: FakeSocket as any, id: () => `i${++n}` });
  const ws = FakeSocket.all[0];
  ws.open();
  c.answer({ at: 5, pick: 0, label: "Yes" });
  c.answer({ at: 5, answers: [{ picks: [1] }], labels: [["Blue"]] });
  c.stop();
  c.dismiss(5);
  c.deny(5, "wrong file");
  expect(ws.sent).toEqual([
    { type: "answer", id: "i1", at: 5, pick: 0, label: "Yes" },
    { type: "answer", id: "i2", at: 5, answers: [{ picks: [1] }], labels: [["Blue"]] },
    { type: "interrupt", id: "i3" },
    { type: "interrupt", id: "i4", at: 5 },
    { type: "deny", id: "i5", at: 5, text: "wrong file" },
  ]);
  c.close();
});

test("a message still sending when the socket drops goes again with the same id", async () => {
  FakeSocket.all = [];
  const c = new ChatClient(() => "ws://x/chat", () => {}, { WebSocket: FakeSocket as any, id: () => "m1" });
  FakeSocket.all[0].open();
  c.send("hello");
  FakeSocket.all[0].onclose?.({ code: 1006 });
  expect(c.state.phase).toBe("reconnecting");
  for (const end = Date.now() + 5000; FakeSocket.all.length < 2 && Date.now() < end; ) await new Promise((r) => setTimeout(r, 20));
  FakeSocket.all[1].open();
  expect(FakeSocket.all[1].sent).toEqual([{ type: "input", id: "m1", text: "hello" }]);
  c.close();
});
```

- [ ] **Step 2: Run.** `cd app && bun test src/lib/chat.test.ts` → FAIL (module not found).
- [ ] **Step 3: Implement** `app/src/lib/chat.ts` to the interface and rules above, and the `api.ts` additions. If `backoff`'s first delay makes the last test slower than 5 s, give `deps` an optional `delay?: (attempt: number) => number` (default `backoff`) and pass `() => 10` in that test.
- [ ] **Step 4: Run.** `cd app && bun test src && bun run build` → all pass, no type errors (the wider `Session.prompt` type must not break its existing readers).

---

### Task 3: Which view a session shows (`lib/chatview.ts`), the setting, the command

**Files:**
- Create: `app/src/lib/chatview.ts`, `app/src/lib/chatview.test.ts`
- Modify: `app/src/lib/settings.ts`, `app/src/components/SettingsDialog.tsx`, `app/src/lib/commands.ts`, `app/e2e/helpers.ts`
- Modify as their tests require: `app/src/lib/commands.test.ts`, `app/src/lib/menu.test.ts`, `app/e2e/settings.spec.ts`

**Interfaces:**
- Consumes: `Session` (`chat`, `kind`, `harness`), `isClaude`, `isAntigravity` from `lib/sessions.ts`.
- Produces:

```ts
// chatview.ts
export type View = "chat" | "terminal";
// The sessions that get the switch: the kinds of agent blimp shows, or will show, as chat.
export function hasSwitch(s: Pick<Session, "kind" | "harness">): boolean; // isClaude || isAntigravity || kind === "codex"
// Why the Chat side is off, or null when chat is available.
export function whyNoChat(s: Pick<Session, "kind" | "harness" | "chat">): string | null;
export function viewFor(s: Pick<Session, "name" | "chat">, setting: View, picked: Record<string, View>): View;
export const PICKED_KEY = "blimp.sessionViews";
export function readPicked(raw: string | null): Record<string, View>;
export function pick(picked: Record<string, View>, name: string, view: View): Record<string, View>;
export function prune(picked: Record<string, View>, live: string[]): Record<string, View>;

// settings.ts: Settings gains  sessionView: "chat" | "terminal"  (DEFAULTS: "chat"; readSettings: pick(v.sessionView, ["chat","terminal"], d.sessionView))
// commands.ts: { id: "toggle-view", title: "Show Chat or Terminal", menu: "View", key: { key: "j", shift: true } }   placed after "toggle-terminal"
```

`whyNoChat`: `chat` true → `null`; Codex → `"Chat isn't available for Codex yet"`; Antigravity → `"Chat isn't available for Antigravity yet"`; a Claude kind without `chat` (an older blimpd) → `"Update the server to use chat"`; anything else → `"Chat isn't available for this kind of session"`.

`viewFor`: `"terminal"` when `chat` is not true; else `picked[s.name] ?? setting`.

- [ ] **Step 1: Write the failing tests** in `app/src/lib/chatview.test.ts`:

```ts
import { expect, test } from "bun:test";
import { hasSwitch, pick, prune, readPicked, viewFor, whyNoChat } from "./chatview";

const claude = { name: "a", kind: "claude", harness: "claude" as const, chat: true as const };
const codex = { name: "b", kind: "codex", harness: "codex" as const };
const agy = { name: "c", kind: "antigravity", harness: "antigravity" as const };
const shell = { name: "d", kind: "shell", harness: "shell" as const };

test("a session without chat is always the terminal", () => {
  expect(viewFor(codex, "chat", { b: "chat" })).toBe("terminal");
});

test("the choice made for a session beats the setting", () => {
  expect(viewFor(claude, "chat", {})).toBe("chat");
  expect(viewFor(claude, "terminal", {})).toBe("terminal");
  expect(viewFor(claude, "chat", { a: "terminal" })).toBe("terminal");
  expect(viewFor(claude, "terminal", { a: "chat" })).toBe("chat");
});

test("agents get the switch, a shell doesn't", () => {
  expect([claude, codex, agy, shell].map(hasSwitch)).toEqual([true, true, true, false]);
});

test("why chat is off", () => {
  expect(whyNoChat(claude)).toBeNull();
  expect(whyNoChat(codex)).toBe("Chat isn't available for Codex yet");
  expect(whyNoChat(agy)).toBe("Chat isn't available for Antigravity yet");
  expect(whyNoChat({ kind: "claude", harness: "claude" })).toBe("Update the server to use chat");
  expect(whyNoChat(shell)).toBe("Chat isn't available for this kind of session");
});

test("the remembered choices: read, set, and forget ended sessions", () => {
  expect(readPicked(null)).toEqual({});
  expect(readPicked("not json")).toEqual({});
  expect(readPicked('{"a":"chat","b":"sideways","c":3}')).toEqual({ a: "chat" });
  expect(pick({ a: "chat" }, "b", "terminal")).toEqual({ a: "chat", b: "terminal" });
  expect(prune({ a: "chat", b: "terminal" }, ["b"])).toEqual({ b: "terminal" });
});
```

- [ ] **Step 2: Run.** `cd app && bun test src/lib/chatview.test.ts` → FAIL.
- [ ] **Step 3: Implement** `chatview.ts`; add `sessionView` to `settings.ts`; in `SettingsDialog.tsx` add a `Row label="Open sessions as"` with a `<select aria-label="Open sessions as">` (options `Chat`, `Terminal`) written like the Theme row, placed with the terminal's settings; add the command to `commands.ts` and update `commands.test.ts` / `menu.test.ts` where they list commands or keys.
- [ ] **Step 4: Keep the old end-to-end specs on the terminal.** In `app/e2e/helpers.ts`, give `openApp` a third field, `place.view?: "chat" | "terminal"` (default `"terminal"`), and in its `addInitScript` write the setting before the app starts, without clobbering what a spec already saved:

```ts
await page.addInitScript((view) => {
  if (!sessionStorage.getItem("blimp.e2e.view")) {
    sessionStorage.setItem("blimp.e2e.view", "1");
    const saved = JSON.parse(localStorage.getItem("blimp.settings") ?? "{}");
    localStorage.setItem("blimp.settings", JSON.stringify({ ...saved, sessionView: view }));
  }
}, place.view ?? "terminal");
```

- [ ] **Step 5: Run.** `cd app && bun test src && bun run build` → pass. Add to `app/e2e/settings.spec.ts` a check that the new row is there and that choosing `Terminal` is saved (`blimp.settings` in localStorage has `sessionView: "terminal"`).

---

### Task 4: The chat view, read only, behind the switch

**Files:**
- Create: `app/src/components/ViewSwitch.tsx`, `app/src/components/ChatView.tsx`, `app/src/components/ChatMessageView.tsx`, `app/e2e/chat.spec.ts`
- Modify: `app/src/components/TerminalPane.tsx`, `app/src/styles/app.css`, `app/e2e/helpers.ts`, and wherever the app maps command ids to actions (find how `toggle-terminal` reaches the pane; follow that path for `toggle-view`, adding `toggleView: () => void` to `PaneActions` and `noActions`)

**Interfaces:**
- Consumes: `ChatClient`, `ChatState`, `ChatMessage` (Task 2); `viewFor`, `hasSwitch`, `whyNoChat`, `readPicked`, `pick`, `prune`, `PICKED_KEY` (Task 3); `link.api.chatUrl(name)`.
- Produces:

```tsx
// ViewSwitch.tsx
export function ViewSwitch(props: { view: View; off: string | null; onPick: (v: View) => void }): JSX.Element;
// <div class="view-switch" role="group" aria-label="View">
//   <button class="on?" aria-pressed disabled={!!off} title={off ?? undefined}>Chat</button>
//   <button aria-pressed>Terminal</button>

// ChatView.tsx
export function ChatView(props: {
  link: ServerLink;
  session: Session;
  visible: boolean;            // shown: the socket is open only while true
  focused: boolean;
  onTerminal: () => void;      // "Open terminal"
  onOpenVisual: (id: string) => void;
  upload: (items: Item[]) => Promise<string[]>;   // used from Task 5
}): JSX.Element;   // root: <div class="chat" data-chat={session.name}>

// ChatMessageView.tsx
export function ChatMessageView(props: { m: ChatMessage; onOpenVisual: (id: string) => void; fileUrl: (path: string) => string | null }): JSX.Element;
// root: <div class={"chat-msg " + m.role} data-id={m.id}>
```

Behaviour:

**The switch's place.** A split's header shows only when there are two or more splits, so the switch can't live there. It goes at the right end of the 28 px strip above the terminal that Claude sessions already have for the Run bar (`.tsplit-body.runbar-slot`, `app.css` near line 821). Give that strip to every session with `hasSwitch(s)` (so Codex and Antigravity get it too, with the Chat side off and `whyNoChat` as its title), and keep the Run bar from running under the switch (shorten the bar's right edge when the switch is there). A shell, a run and a custom kind get no strip and no switch, as today.

**Wiring in `TerminalPane.tsx`.** Keep the picked views in state, read once from `localStorage[PICKED_KEY]`, saved on every change, pruned to the live session names when the session list changes. For each mounted split, `view = viewFor(session, settings.sessionView, picked)`. `TerminalView` stays mounted exactly as now; when `view === "chat"` its container is hidden (the `hidden` attribute on a wrapper, or a class that sets `visibility: hidden`: whichever keeps xterm's size and scrollback; check that switching back shows the terminal at once with its text) and `ChatView` is mounted beside it with `visible` true. A session that has never been in chat view mounts no `ChatView`. `toggleView` flips the focused split's view when `whyNoChat` is null. Pasted or dropped files still go to the terminal in this task (Task 5 moves them to the message box in chat view).

**`ChatView`.** On mount and whenever `visible` is true, owns one `ChatClient` on `() => link.api?.chatUrl(session.name) ?? null`; closes it when hidden or unmounted. Renders, top to bottom:
- the messages (`.chat-list`, scrolls; stays at the bottom while new ones arrive unless the reader has scrolled up; a `.chat-jump` button "Latest" shows when they have), each as `ChatMessageView`, then each `outgoing` entry as your bubble (`.chat-msg.user.pending`, and `.failed` with its error under it);
- one status line (`.chat-status`) by phase: `connecting` nothing; `unreadable` → "There's no conversation to show yet." with an **Open terminal** button; `reconnecting` → "Reconnecting…"; `ended` → "This session has ended.";
- while `session.state === "working"`: a `.chat-working` line "Working…" (the **Stop** button comes in Task 5).

**`ChatMessageView`.** By role:
- `user`: the text as plain text, line breaks kept.
- `assistant`: Markdown through `parseMarkdown`, rendered as `FileViews.tsx` renders its sanitized HTML (same sanitizer call, same handling of link clicks). Until the HTML is ready, the plain text.
- `tool`: a row `.chat-tool` with `m.summary`; a failed one carries `.error`. A click opens `.chat-tool-body` with `m.input` and, when there, `m.output`, each in a `<pre>`.
- `shell`: your bubble with `! ` + `m.input`, and `m.output` in a `<pre>` under it.
- `visual`: a card with `m.title`; a click calls `onOpenVisual(m.visual)`. With `gone`: the title and "No longer kept", no click.
- `file`: `m.name`; when `image` and not `gone`, the picture from `fileUrl(m.file)`. Find how the app already shows a server file's picture (the files pane / `FileViews.tsx`) and use the same address; if there is none that an `<img>` can use, show the name only.
- `compacted`: one centred line "Session compacted".

`onOpenVisual`: find how the pane or workbench already opens a session's visual in a project tab (search for where a visual's tab is opened from a session) and pass that through.

**Styles.** In `app.css`, from the theme's existing variables only (no new colours): your bubbles to the right, the agent's text full width, tool rows small and muted, code in the terminal's font. The chat's text size follows `terminalFontSize`.

- [ ] **Step 1: A helper for the specs.** In `app/e2e/helpers.ts` add, from the pattern in `app/e2e/unread.spec.ts` (a `cat` session that looks like Claude to blimpd):

```ts
// A zmx session that looks like Claude Code to blimpd, with a conversation file the test can append to.
// Returns the conversation's file. lines: Claude Code's own log entries.
export function fakeClaude(name: string, dir: string, lines: object[] = []) {
  const claude = process.env.BLIMP_E2E_CLAUDE!;
  startSession(name, dir);
  const pid = execFileSync("zmx", ["list"], { env: zmxEnv(), encoding: "utf8" }).match(new RegExp(`name=${name}\\tpid=(\\d+)`))![1];
  const sid = crypto.randomUUID();
  mkdirSync(join(claude, "sessions"), { recursive: true });
  mkdirSync(join(claude, "projects", "fake"), { recursive: true });
  writeFileSync(join(claude, "sessions", `${pid}.json`), JSON.stringify({ sessionId: sid, status: "idle" }));
  const file = join(claude, "projects", "fake", `${sid}.jsonl`);
  writeFileSync(file, lines.map((l) => JSON.stringify(l) + "\n").join(""));
  return file;
}
export const said = (text: string) => ({ type: "assistant", timestamp: new Date().toISOString(), message: { content: [{ type: "text", text }] } });
export const asked = (text: string) => ({ type: "user", timestamp: new Date().toISOString(), message: { content: text } });
export const frontChat = (page: Page) => frontTab(page).locator(".chat:not([hidden])").first();
```

(Add the `writeFileSync` and `execFileSync` imports it needs. If `test/chat.test.ts` shows that a typed prompt's log entry has another shape than `asked`'s, use the shape from that test.)

- [ ] **Step 2: Write the failing spec** `app/e2e/chat.spec.ts`:

```ts
// The chat view: a Claude session's conversation as messages, with a switch to its terminal.

import { appendFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { asked, fakeClaude, fixtureDir, frontChat, frontTab, frontTerm, killSession, openApp, said, startSession } from "./helpers";

const name = `blimpe2e-chat-${process.pid}`;
const shell = `blimpe2e-chatsh-${process.pid}`;

test.afterAll(() => (killSession(name), killSession(shell)));

test("a Claude session opens as chat, shows its conversation, and follows new replies", async ({ page }) => {
  const dir = fixtureDir("chat");
  const file = fakeClaude(name, dir, [asked("What is in this folder?"), said("Two files: **a.txt** and `b.txt`.")]);
  await openApp(page, { dir, session: name, view: "chat" });
  const chat = frontChat(page);
  await expect(chat.locator(".chat-msg.user")).toHaveText("What is in this folder?");
  await expect(chat.locator(".chat-msg.assistant strong")).toHaveText("a.txt");
  await expect(chat.locator(".chat-msg.assistant code")).toHaveText("b.txt");
  appendFileSync(file, JSON.stringify(said("Anything else?")) + "\n");
  await expect(chat.locator(".chat-msg.assistant").last()).toHaveText("Anything else?");
});

test("the switch shows the same session's terminal and comes back", async ({ page }) => {
  const dir = fixtureDir("chat");
  await openApp(page, { dir, session: name, view: "chat" });
  const sw = frontTab(page).locator(".view-switch");
  await expect(frontChat(page)).toBeVisible();
  await sw.getByRole("button", { name: "Terminal" }).click();
  await expect(frontTerm(page).locator(".xterm")).toBeVisible();
  await expect(frontTab(page).locator(".chat:visible")).toHaveCount(0);
  await sw.getByRole("button", { name: "Chat" }).click();
  await expect(frontChat(page).locator(".chat-msg.user")).toBeVisible();
  // The choice is kept for the session across a reload, whatever the setting says.
  await sw.getByRole("button", { name: "Terminal" }).click();
  await page.reload();
  await expect(frontTerm(page).locator(".xterm")).toBeVisible();
  await expect(frontTab(page).locator(".chat:visible")).toHaveCount(0);
});

test("with the setting on Terminal, a Claude session opens as a terminal with chat one click away", async ({ page }) => {
  const dir = fixtureDir("chat");
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews"));
  await openApp(page, { dir, session: name, view: "terminal" });
  await expect(frontTerm(page).locator(".xterm")).toBeVisible();
  await frontTab(page).locator(".view-switch").getByRole("button", { name: "Chat" }).click();
  await expect(frontChat(page)).toBeVisible();
});

test("a shell has no switch and no chat", async ({ page }) => {
  const dir = fixtureDir("chat");
  startSession(shell, dir);
  await openApp(page, { dir, session: shell, view: "chat" });
  await expect(frontTerm(page).locator(".xterm")).toBeVisible();
  await expect(frontTab(page).locator(`.tsplit[data-split="${shell}"] .view-switch`)).toHaveCount(0);
});
```

- [ ] **Step 3: Run.** `cd app && bun run e2e chat.spec.ts` → FAIL (no `.chat`).
- [ ] **Step 4: Implement** the components, the wiring and the styles as described.
- [ ] **Step 5: Run everything.** `cd app && bun test src && bun run build && bun run e2e` → all pass, the old specs included. A spec that fails only because a Claude-looking session's strip now holds the switch is fixed in the spec; a spec that fails because the terminal behaves differently is a bug in this task.

---

### Task 5: The message box: send, files, stop, and what goes wrong

**Files:**
- Modify: `app/src/components/ChatView.tsx`, `app/src/components/TerminalPane.tsx`, `app/src/styles/app.css`, `app/e2e/chat.spec.ts`

**Interfaces:**
- Consumes: `ChatClient.send / retry / discard / stop / clearNotice`; `props.upload(items)` (the pane's `uploadAll`, which puts files in `~/.blimp/uploads` and returns their paths); `pastedImages` and `Item` from `lib/transfers.ts`.
- Produces: in `ChatView`, `<form class="chat-box">` with `<textarea aria-label="Message">`, a `.chat-attach` button (aria-label `Attach files`, using `pickFiles()` from `lib/transfers.ts`), a `.chat-files` row of attached names each with a remove button, a send button (aria-label `Send`), and in the working line a **Stop** button.

Behaviour:
- Enter sends; ⇧Enter is a new line; Enter while an input method is composing does nothing (`e.nativeEvent.isComposing`). Empty text with no files doesn't send. After sending, the box is cleared and the list scrolls to the bottom.
- The box grows with its text up to about 8 lines, then scrolls. It takes the keyboard when the split is `focused` and the view is chat.
- Files: pasted images (`pastedImages`, as the pane's `onPasteCapture` does) and files dropped on the chat are uploaded with `props.upload` and listed in `.chat-files`; they go as the next message's `files` (at most 10: an eleventh is refused with "At most 10 files on one message"). In chat view the pane's own paste and drop handlers must not also type the path into the terminal.
- A `failed` outgoing message shows its error under it with **Send again** (`retry`) and **Remove** (`discard`, which puts its text back in the box if the box is empty).
- **Stop** calls `client.stop()`.
- `notice` shows in a `.chat-notice` line above the box until the next thing you send, or its × (`clearNotice`).
- While `phase` isn't `live`, sending is off (the button disabled, Enter does nothing) but typing is not, and what's typed stays.

- [ ] **Step 1: Add the failing specs** to `app/e2e/chat.spec.ts` (the fake Claude is `cat`, so what blimpd types shows in the terminal):

```ts
test("a message is typed into the session, and shows as yours", async ({ page }) => {
  const dir = fixtureDir("chat");
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews"));
  await openApp(page, { dir, session: name, view: "chat" });
  const chat = frontChat(page);
  const box = chat.getByLabel("Message");
  await box.fill("line one");
  await box.press("Shift+Enter");
  await box.type("line two");
  await box.press("Enter");
  await expect(box).toHaveValue("");
  await expect(chat.locator(".chat-msg.user.pending")).toContainText("line one");
  await frontTab(page).locator(".view-switch").getByRole("button", { name: "Terminal" }).click();
  await expect(frontTerm(page)).toContainText("line two");
});

test("a message is refused while the session asks something, and can be sent again", async ({ page }) => {
  const dir = fixtureDir("chat");
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews"));
  await openApp(page, { dir, session: name, view: "chat" });
  const { statusDir } = e2e();
  mkdirSync(statusDir, { recursive: true });
  const status = join(statusDir, `${name}.json`);
  writeFileSync(status, JSON.stringify({ state: "waiting", at: Date.now(), event: "Notification" }));
  const chat = frontChat(page);
  await expect(sessionRow(page, name).locator(".ask")).toBeVisible({ timeout: 5000 });
  await chat.getByLabel("Message").fill("not now");
  await chat.getByLabel("Message").press("Enter");
  await expect(chat.locator(".chat-msg.user.failed")).toContainText("Answer it first");
  rmSync(status);
  await expect(sessionRow(page, name).locator(".ask")).toHaveCount(0, { timeout: 5000 });
  await chat.getByRole("button", { name: "Send again" }).click();
  await expect(chat.locator(".chat-msg.user.failed")).toHaveCount(0);
});
```

(Imports to add: `mkdirSync`, `rmSync`, `writeFileSync` from `node:fs`, `join` from `node:path`, `e2e`, `sessionRow` from `./helpers`. If the fake session only counts as waiting with more in its status file, copy what `app/e2e/m3-waiting.spec.ts` and `app/e2e/inbox.spec.ts` write.)

- [ ] **Step 2: Run.** `cd app && bun run e2e chat.spec.ts` → the two new tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** `cd app && bun test src && bun run build && bun run e2e` → all pass.

---

### Task 6: Prompts: the card and its answers

**Files:**
- Create: `app/src/components/PromptCard.tsx`
- Modify: `app/src/components/ChatView.tsx`, `app/src/styles/app.css`, `app/e2e/chat.spec.ts`

**Interfaces:**
- Consumes: `Session.prompt` (`Prompt`, Task 2), `ChatClient.answer / dismiss / deny`, `Answer`.
- Produces:

```tsx
export function PromptCard(props: {
  prompt: Prompt;
  onAnswer: (a: Answer) => void;
  onDismiss: (at: number) => void;
  onDeny: (at: number, text: string) => void;
  onTerminal: () => void;
}): JSX.Element;   // root: <div class={"prompt-card " + prompt.kind} data-at={prompt.at}>
```

`ChatView` shows the card under the last message, in place of the working line, whenever `session.prompt` is there. While it shows, the message box's send is off and its placeholder says "Answer the question above first" (blimpd would refuse the message anyway).

Behaviour by kind (the protocol's rules are in `docs/DESIGN.md` "Chat" and "Answering a question dialog"; the answer always carries the prompt's `at` and the label as shown):
- `permission`: a heading with `tool` and `summary`; `input` in a `<pre>` when there; `plan` rendered as Markdown above the options when there; a `.risky` mark with the word "Risky" when `risky`. One button per `options[i]` → `onAnswer({ at, pick: i, label: options[i] })`. A text field "No, because…" with a button **Send reason** → `onDeny(at, text)` (off while the field is empty).
- `question`, `answerable` true, one single-choice question: `question` as the heading; one button per option (label, and its description small) → `onAnswer({ at, pick: i, label })`; unless the question has `preview`, a text field "Something else" with **Send** → `onAnswer({ at, answers: [{ text }], labels: [[]] })`.
- `question`, `answerable` true, more than one question or a multi-choice one: every question in the card, each with its options (radio buttons for single choice, checkboxes for `multiSelect`) and, unless it has `preview`, a text field; one **Submit** button, on only when every question has an answer the protocol allows (single: exactly one pick or a text; multi: at least one of either) → `onAnswer({ at, answers, labels })`, `answers[i]` as `{ picks }`, `{ text }` or both, `labels[i]` the picked options' labels in the same order.
- `trust`: "Trust this folder?" with `folder`, one button per `options[i]` → `onAnswer({ at, pick: i, label: options[i] })`.
- `other`, or `answerable` false: "This needs the terminal." with **Open terminal** → `onTerminal()`.
- Every answerable card but trust also has **Dismiss** → `onDismiss(at)`.
- After any answer, the card's buttons are off until the prompt goes away or changes (a new `at`, or other options under the same `at`), so one click is one answer. An error comes back as the chat's `notice`.

- [ ] **Step 1: Add the failing specs.** Read `app/e2e/inbox.spec.ts`, `app/e2e/m3-waiting.spec.ts` and `test/chatsocket.test.ts` for what a status file needs so that blimpd reports a `permission` prompt and a `question` prompt for a fake Claude session (`promptFromHook` in `src/prompt.ts` reads the hook's input). Then add to `app/e2e/chat.spec.ts`:

```ts
test("a permission shows what it would run, and its answer is typed", async ({ page }) => {
  const dir = fixtureDir("chat");
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews"));
  await openApp(page, { dir, session: name, view: "chat" });
  waiting(name, permissionHook("Bash", { command: "git push --force" }));   // helpers below
  const card = frontChat(page).locator(".prompt-card.permission");
  await expect(card).toContainText("git push --force");
  await expect(card.locator(".risky")).toBeVisible();
  await card.getByRole("button", { name: "Yes" }).click();
  await frontTab(page).locator(".view-switch").getByRole("button", { name: "Terminal" }).click();
  await expect(frontTerm(page)).toContainText("1"); // the key for Yes, typed into cat
});

test("a prompt the chat can't answer offers the terminal", async ({ page }) => {
  const dir = fixtureDir("chat");
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews"));
  await openApp(page, { dir, session: name, view: "chat" });
  waiting(name, elicitationHook());
  const card = frontChat(page).locator(".prompt-card.other");
  await card.getByRole("button", { name: "Open terminal" }).click();
  await expect(frontTerm(page).locator(".xterm")).toBeVisible();
});
```

`waiting`, `permissionHook` and `elicitationHook` go in `app/e2e/helpers.ts`: `waiting(name, hook)` writes the session's status file as `blimpd hook` would for that hook input (state `waiting`, `at: Date.now()`, the event, and the prompt `promptFromHook` makes of it); the two builders return hook inputs in Claude Code's shape for a `PermissionRequest` on a tool and for an `Elicitation`. Take the exact fields from `src/hooks.ts` and its tests; clear the status file in `test.afterEach`. If blimpd's answer check needs the permission's options on the screen of the `cat` session (see `withScreenOptions` / `screenMeets` in `src/prompt.ts` and `src/answer.ts`), print what it needs into the session first, as `test/chatsocket.test.ts` or the phone's tests do; if those tests show another expected key or text than `1`, assert that.

- [ ] **Step 2: Run.** → the new tests FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run.** `cd app && bun test src && bun run build && bun run e2e` → all pass.

---

### Task 7: Docs of record, and the whole suite

**Files:**
- Modify: `docs/DESIGN.md`, `docs/MAC-CHECKLIST.md`, `README.md`

- [ ] **Step 1: `docs/DESIGN.md`.** In "Chat", change "For the phone" to say the Mac app's chat view uses the same socket, and add a short "Mac chat view" part: the switch and where it sits, `sessionView` and the remembered choice (`blimp.sessionViews`), what the view draws per role, which prompts it answers and how, what it leaves to the terminal. In the style of the rest of the file.
- [ ] **Step 2: `docs/MAC-CHECKLIST.md`.** Add a "Chat view" section of checks to do by hand on the real Mac app against a real Claude Code session, with a place for Claude Code's version: open as chat; switch to the terminal and back in the middle of a reply; send a message with a new line; paste a screenshot and send it; answer a permission with each of its options; deny with a reason; answer a question dialog with two questions; approve a plan; stop a running turn; ⇧⌘J; the setting on Terminal; a GLM session and a Morph session; a Codex session shows the switch with Chat off.
- [ ] **Step 3: `README.md`.** One short paragraph under "How it works" saying a session can be shown as a chat or as its terminal, and where the switch is. The keyboard shortcuts dialog gets the command from `COMMANDS` on its own.
- [ ] **Step 4: Run the whole suite.** `bun test --parallel` at the root; `cd app && bun test src && bun run build && bun run e2e`. All pass. Report the counts.
