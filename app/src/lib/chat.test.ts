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

test("a message from another Claude session doesn't take the place of a sent one", () => {
  let s = onFrame(queued(live(), { id: "m1", text: "hello", files: [] }), { type: "ack", id: "m1" });
  const peer = 'Another Claude session sent a message:\n<teammate-message teammate_id="lead">\nhi\n</teammate-message>';
  s = onFrame(s, { type: "append", messages: [user("p", peer)] });
  expect(s.outgoing.map((o) => o.id)).toEqual(["m1"]);
  s = onFrame(s, { type: "append", messages: [user("u", "hello")] });
  expect(s.outgoing).toEqual([]);
});

test("a message queued behind another stays until its own turn is logged", () => {
  let s = queued(queued(live(), { id: "m1", text: "first", files: [] }), { id: "m2", text: "second", files: [] });
  s = onFrame(onFrame(s, { type: "ack", id: "m1" }), { type: "ack", id: "m2" });
  s = onFrame(s, { type: "append", messages: [user("u1", "first")] });
  expect(s.outgoing.map((o) => o.id)).toEqual(["m2"]);
  s = onFrame(s, { type: "append", messages: [user("u2", "second")] });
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

test("a draft frame shows the reply being written; an empty one removes it", () => {
  let s = onFrame(live(), { type: "draft", text: "How tides" });
  expect(s.draft).toBe("How tides");
  s = onFrame(s, { type: "draft", text: "How tides work" });
  expect(s.draft).toBe("How tides work");
  s = onFrame(s, { type: "draft", text: "" });
  expect("draft" in s).toBe(false);
});

test("a reply in an append removes the draft; other messages leave it", () => {
  const tool = { id: "t", at: 3, role: "tool" as const, name: "Bash", summary: "Ran ls", input: "ls" };
  let s = onFrame(live(), { type: "draft", text: "How tides" });
  s = onFrame(s, { type: "append", messages: [tool] });
  expect(s.draft).toBe("How tides");
  s = onFrame(s, { type: "append", messages: [says("b", "How tides work")] });
  expect(s.draft).toBeUndefined();
});

test("a history, a reset and a closed socket remove the draft", () => {
  const s = onFrame(live(), { type: "draft", text: "How tides" });
  expect(onFrame(s, { type: "history", messages: [] }).draft).toBeUndefined();
  expect(onFrame(s, { type: "reset" }).draft).toBeUndefined();
  expect(onClosed(s, 1006).draft).toBeUndefined();
  expect(onClosed(s, 4000).draft).toBeUndefined();
});

test("a queued frame lists Claude Code's queued messages; [] removes them, as do a history, a reset and a closed socket", () => {
  const s = onFrame(live(), { type: "queued", messages: ["first", "second"] });
  expect(s.queued).toEqual(["first", "second"]);
  expect("queued" in onFrame(s, { type: "queued", messages: [] })).toBe(false);
  expect(onFrame(s, { type: "history", messages: [] }).queued).toBeUndefined();
  expect(onFrame(s, { type: "reset" }).queued).toBeUndefined();
  expect(onClosed(s, 1006).queued).toBeUndefined();
  expect(onClosed(s, 4000).queued).toBeUndefined();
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
  ws.frame({ type: "draft", text: "Hi" });
  expect(c.state.draft).toBe("Hi");
  c.close();
});

test("retry reuses a refused input's id, but a manual resend after ack needs a new id and stops on a late echo", () => {
  FakeSocket.all = [];
  let n = 0;
  const c = new ChatClient(() => "ws://x/chat", () => {}, { WebSocket: FakeSocket as any, id: () => `i${++n}` });
  const ws = FakeSocket.all[0];
  ws.open();
  ws.frame({ type: "history", messages: [] });
  c.send("hello", ["file"]);
  ws.frame({ type: "error", id: "i1", error: "Not ready" });
  c.retry("i1");
  expect(ws.sent[1]).toEqual(ws.sent[0]);
  ws.frame({ type: "ack", id: "i1" });
  c.retry("i1");
  expect(ws.sent[2]).toEqual({ ...ws.sent[0], id: "i2" });
  expect(c.state.outgoing.map((o) => o.id)).toEqual(["i2"]);
  ws.frame({ type: "ack", id: "i2" });
  ws.frame({ type: "append", messages: [{ id: "u1", role: "user", at: 1, text: "hello" }] });
  c.retry("i2");
  expect(ws.sent).toHaveLength(3);
  expect(c.state.outgoing).toEqual([]);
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

test("unqueue goes out with an id, only on an open socket, and the text that comes back goes to onUnqueued", () => {
  FakeSocket.all = [];
  const back: string[] = [];
  const c = new ChatClient(() => "ws://x/chat", () => {}, { WebSocket: FakeSocket as any, id: () => "q1", onUnqueued: (t) => back.push(t) });
  const ws = FakeSocket.all[0];
  c.unqueue();
  expect(ws.sent).toEqual([]);
  ws.open();
  c.unqueue();
  expect(ws.sent).toEqual([{ type: "unqueue", id: "q1" }]);
  ws.frame({ type: "unqueued", id: "q1", text: "first\nsecond" });
  expect(back).toEqual(["first\nsecond"]);
  c.close();
});

test("an Antigravity session's notice lines are kept; a role this app doesn't know is left out", () => {
  FakeSocket.all = [];
  const c = new ChatClient(() => "ws://x/chat", () => {}, { WebSocket: FakeSocket as any, id: () => "m1" });
  const ws = FakeSocket.all[0];
  ws.open();
  const error = { id: "s3", at: 1, role: "notice", kind: "error", text: "Gemini blocked this reply (safety filter)" };
  const peer = { id: "s4", at: 2, role: "notice", kind: "peer", text: "Message from another session", body: "Done." };
  ws.frame({ type: "history", messages: [error, peer, { id: "s5", at: 3, role: "something-new" }] });
  expect(c.state.messages).toEqual([error, peer] as any);
  c.close();
});

test("retryAt is set when a disconnect schedules a retry, and cleared on reconnect, live, ended and close", () => {
  FakeSocket.all = [];
  const states: ChatState[] = [];
  const c = new ChatClient(() => "ws://x/chat", (s) => states.push(s), { WebSocket: FakeSocket as any, id: () => "m1" });
  const ws1 = FakeSocket.all[0];
  ws1.open();
  ws1.frame({ type: "history", messages: [] });
  expect(c.state.retryAt).toBeUndefined();

  const before = Date.now();
  ws1.onclose?.({ code: 1006 });
  expect(c.state.phase).toBe("reconnecting");
  expect(c.state.retryAt).toBeGreaterThanOrEqual(before + 900);
  expect(c.state.retryAt).toBeLessThanOrEqual(Date.now() + 1500);
  expect(states[states.length - 1].retryAt).toBe(c.state.retryAt);

  // reconnectNow clears retryAt immediately and opens a new socket
  c.reconnectNow();
  expect(FakeSocket.all).toHaveLength(2);
  expect(c.state.retryAt).toBeUndefined();

  const ws2 = FakeSocket.all[1];
  ws2.open();
  ws2.frame({ type: "history", messages: [] });
  expect(c.state.phase).toBe("live");
  expect(c.state.retryAt).toBeUndefined();

  // Ended (4000) does not schedule a retry or set retryAt
  ws2.onclose?.({ code: 4000 });
  expect(c.state.phase).toBe("ended");
  expect(c.state.retryAt).toBeUndefined();
  c.close();

  // Pure transitions clear retryAt too
  const withRetry: ChatState = { ...live(), phase: "reconnecting", retryAt: 12345 };
  expect(onFrame(withRetry, { type: "history", messages: [] }).retryAt).toBeUndefined();
  expect(onFrame(withRetry, { type: "unreadable" }).retryAt).toBeUndefined();
  expect(onClosed(withRetry, 4000).retryAt).toBeUndefined();
});

test("close clears retryAt and cancels the pending retry", () => {
  FakeSocket.all = [];
  const c = new ChatClient(() => null, () => {}, { WebSocket: FakeSocket as any, id: () => "m1" });
  expect(c.state.phase).toBe("reconnecting");
  expect(typeof c.state.retryAt).toBe("number");
  c.close();
  expect(c.state.retryAt).toBeUndefined();
  c.reconnectNow();
  expect(FakeSocket.all).toHaveLength(0);
});

test("reconnectNow cancels the backoff timer, resets attempt backoff, and ignores open/connecting/ended sockets", () => {
  FakeSocket.all = [];
  const c = new ChatClient(() => "ws://x/chat", () => {}, { WebSocket: FakeSocket as any, id: () => "m1" });
  const ws1 = FakeSocket.all[0];
  // Socket is CONNECTING (readyState 0): reconnectNow does nothing
  c.reconnectNow();
  expect(FakeSocket.all).toHaveLength(1);

  // Socket is OPEN (readyState 1): reconnectNow does nothing
  ws1.open();
  c.reconnectNow();
  expect(FakeSocket.all).toHaveLength(1);

  // Drop socket twice to escalate backoff (1000ms -> 2000ms)
  ws1.onclose?.({ code: 1006 });
  expect(c.state.retryAt).toBeDefined();
  c.reconnectNow();
  expect(FakeSocket.all).toHaveLength(2);
  expect(c.state.retryAt).toBeUndefined();

  // Because reconnectNow reset attempt to 0, the next drop uses 1000ms backoff again (not 2000ms)
  const before = Date.now();
  FakeSocket.all[1].onclose?.({ code: 1006 });
  expect(c.state.retryAt).toBeGreaterThanOrEqual(before + 900);
  expect(c.state.retryAt).toBeLessThanOrEqual(Date.now() + 1500);

  // Reconnect and end with 4000: reconnectNow does nothing once ended
  c.reconnectNow();
  expect(FakeSocket.all).toHaveLength(3);
  FakeSocket.all[2].onclose?.({ code: 4000 });
  expect(c.state.phase).toBe("ended");
  c.reconnectNow();
  expect(FakeSocket.all).toHaveLength(3);
  c.close();
});

test("meta frames update effort and cost independently and reset clears both", () => {
  let s = onFrame(live(), { type: "meta", effort: "high" });
  expect(s.effort).toBe("high");
  expect(s.cost).toBeUndefined();

  s = onFrame(s, { type: "meta", cost: 1.84 });
  expect(s.effort).toBe("high");
  expect(s.cost).toBe(1.84);

  s = onFrame(s, { type: "meta", effort: "medium", cost: 2.15 });
  expect(s.effort).toBe("medium");
  expect(s.cost).toBe(2.15);

  const afterReset = onFrame(s, { type: "reset" });
  expect(afterReset.effort).toBeUndefined();
  expect(afterReset.cost).toBeUndefined();
  expect("effort" in afterReset).toBe(false);
  expect("cost" in afterReset).toBe(false);
});

test("ChatClient reads meta frames off the socket", () => {
  FakeSocket.all = [];
  const c = new ChatClient(() => "ws://x/chat", () => {}, { WebSocket: FakeSocket as any, id: () => "m1" });
  const ws = FakeSocket.all[0];
  ws.open();
  ws.frame({ type: "history", messages: [] });
  ws.frame({ type: "meta", effort: "high", cost: 0.42 });
  expect(c.state.effort).toBe("high");
  expect(c.state.cost).toBe(0.42);
  ws.frame({ type: "reset" });
  expect(c.state.effort).toBeUndefined();
  expect(c.state.cost).toBeUndefined();
  c.close();
});

test("ChatClient seeds cached messages while connecting and sends deduped focus frames", () => {
  FakeSocket.all = [];
  const seedMsg: ChatMessage = { id: "u1", at: 1, role: "user", text: "cached prompt" };
  const c = new ChatClient(() => "ws://x/chat", () => {}, {
    WebSocket: FakeSocket as any,
    id: () => "f1",
    active: false,
    seed: { messages: [seedMsg], effort: "high", cost: 0.5 },
  });
  expect(c.state.phase).toBe("connecting");
  expect(c.state.messages).toEqual([seedMsg]);
  expect(c.state.effort).toBe("high");
  expect(c.state.cost).toBe(0.5);

  const ws = FakeSocket.all[0];
  ws.open();
  // Opened while inactive -> notifies server immediately so it pauses screen polling.
  expect(ws.sent).toEqual([{ type: "focus", active: false }]);

  // Repeated setActive(false) is a no-op; toggling to true sends focus:true once.
  c.setActive(false);
  expect(ws.sent).toHaveLength(1);
  c.setActive(true);
  c.setActive(true);
  expect(ws.sent).toEqual([
    { type: "focus", active: false },
    { type: "focus", active: true },
  ]);
  c.close();
});
