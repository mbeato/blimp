import { expect, test } from "bun:test";
import { InputCoalescer, keyMessage, modifiers, mouseMessage, ServerView, wheelMessage } from "./serverview";

const key = (k: string, extra: Partial<KeyboardEvent> = {}) =>
  ({ key: k, code: extra.code ?? `Key${k.toUpperCase()}`, keyCode: extra.keyCode ?? k.toUpperCase().charCodeAt(0), metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, isComposing: false, ...extra }) as KeyboardEvent;

test("modifiers as CDP counts them", () => {
  expect(modifiers({ altKey: true, ctrlKey: true, metaKey: true, shiftKey: true } as KeyboardEvent)).toBe(15);
  expect(modifiers({ shiftKey: true } as KeyboardEvent)).toBe(8);
});

test("a typed character goes as a key with its text; special keys without, Enter with \\r", () => {
  expect(keyMessage(key("a"), "down")).toEqual({ type: "key", event: "keyDown", key: "a", code: "KeyA", keyCode: 65, text: "a", modifiers: 0 });
  expect(keyMessage(key("A", { shiftKey: true }), "down")).toMatchObject({ text: "A", modifiers: 8 });
  // ⌥e on a Mac gives é: typed text, not a shortcut.
  expect(keyMessage(key("é", { altKey: true, code: "KeyE", keyCode: 69 }), "down")).toMatchObject({ event: "keyDown", text: "é", modifiers: 0 });
  expect(keyMessage(key("Enter", { code: "Enter", keyCode: 13 }), "down")).toMatchObject({ event: "keyDown", text: "\r" });
  expect(keyMessage(key("Backspace", { code: "Backspace", keyCode: 8 }), "down")).toEqual({ type: "key", event: "rawKeyDown", key: "Backspace", code: "Backspace", keyCode: 8, modifiers: 0 });
  expect(keyMessage(key("ArrowLeft", { code: "ArrowLeft", keyCode: 37, shiftKey: true }), "down")).toMatchObject({ event: "rawKeyDown", modifiers: 8 });
  expect(keyMessage(key("a"), "up")).toEqual({ type: "key", event: "keyUp", key: "a", code: "KeyA", keyCode: 65, modifiers: 0 });
});

test("⌘ editing keys become Ctrl for the server's Chrome; ⌘C, ⌘X and ⌘V go through the clipboard; other ⌘ keys stay the app's", () => {
  expect(keyMessage(key("a", { metaKey: true }), "down")).toEqual({ type: "key", event: "rawKeyDown", key: "a", code: "KeyA", keyCode: 65, modifiers: 2 });
  expect(keyMessage(key("z", { metaKey: true, shiftKey: true }), "down")).toMatchObject({ key: "z", modifiers: 10 });
  for (const k of ["c", "x", "v", "w", "t", "k", "l", "1"]) expect(keyMessage(key(k, { metaKey: true }), "down")).toBeNull();
  // ⌘← and ⌘→: line start and end, as Home and End.
  expect(keyMessage(key("ArrowLeft", { metaKey: true, code: "ArrowLeft", keyCode: 37 }), "down")).toMatchObject({ key: "Home", code: "Home", keyCode: 36, modifiers: 0 });
  // Ctrl stays Ctrl.
  expect(keyMessage(key("c", { ctrlKey: true }), "down")).toMatchObject({ event: "rawKeyDown", modifiers: 2 });
});

test("while composing (an input method), keys are the text field's", () => {
  expect(keyMessage(key("Process", { isComposing: true }), "down")).toBeNull();
  expect(keyMessage(key("Dead", { code: "KeyE", keyCode: 69 }), "down")).toBeNull();
});

test("mouse and wheel, in the page's coordinates", () => {
  const rect = { left: 100, top: 50 } as DOMRect;
  const m = { clientX: 130, clientY: 70, button: 0, buttons: 1, detail: 2, altKey: false, ctrlKey: false, metaKey: false, shiftKey: true } as MouseEvent;
  expect(mouseMessage(m, "mousePressed", rect)).toEqual({ type: "mouse", event: "mousePressed", x: 30, y: 20, button: "left", buttons: 1, clickCount: 2, modifiers: 8 });
  expect(mouseMessage({ ...m, button: 2, buttons: 2 } as MouseEvent, "mousePressed", rect)).toMatchObject({ button: "right", buttons: 2 });
  // A move with the left button held is a drag.
  expect(mouseMessage({ ...m, button: 0, buttons: 1, detail: 0 } as MouseEvent, "mouseMoved", rect)).toMatchObject({ button: "left", clickCount: 0 });
  expect(mouseMessage({ ...m, buttons: 0, detail: 0 } as MouseEvent, "mouseMoved", rect)).toMatchObject({ button: "none" });
  const w = { clientX: 110, clientY: 60, deltaX: 0, deltaY: 3, deltaMode: 1, altKey: false, ctrlKey: false, metaKey: false, shiftKey: false } as WheelEvent;
  expect(wheelMessage(w, rect)).toEqual({ type: "mouse", event: "mouseWheel", x: 10, y: 10, button: "none", buttons: 0, clickCount: 0, modifiers: 0, deltaX: 0, deltaY: 48 });
});

test("InputCoalescer sends leading-edge immediately, accumulates wheel deltas per frame, keeps latest move, and flushes before clicks", () => {
  const sent: any[] = [];
  let scheduled: (() => void) | null = null;
  let nextId = 1;
  const ic = new InputCoalescer(
    (m) => sent.push(m),
    (cb) => ((scheduled = cb), nextId++),
    () => (scheduled = null),
  );
  const wheel = (x: number, dy: number) => ({ type: "mouse", event: "mouseWheel", x, y: 10, button: "none", buttons: 0, clickCount: 0, modifiers: 0, deltaX: 0, deltaY: dy });
  const move = (x: number, buttons = 0) => ({ type: "mouse", event: "mouseMoved", x, y: 20, button: buttons ? "left" : "none", buttons, clickCount: 0, modifiers: 0 });

  const tick = () => {
    const f = scheduled;
    scheduled = null;
    f?.();
  };

  // First wheel tick after idle goes out immediately (0 ms delay); subsequent ticks in the same frame sum.
  ic.send(wheel(10, 12));
  ic.send(wheel(11, 15));
  ic.send(wheel(12, 20));
  expect(sent).toHaveLength(1);
  expect(sent[0].deltaY).toBe(12);

  // Animation frame flushes the accumulated wheel delta with the latest pointer coordinates.
  tick();
  expect(sent).toHaveLength(2);
  expect(sent[1]).toMatchObject({ event: "mouseWheel", x: 12, deltaY: 35 });

  // Idle frame clears cooldown so no further animation frames stay armed.
  tick();
  expect(scheduled).toBeNull();

  // Leading-edge move goes immediately; rapid moves coalesce to the latest, flushed before mouseReleased.
  ic.send(move(10, 1));
  ic.send(move(20, 1));
  ic.send(move(30, 1));
  expect(sent).toHaveLength(3);
  expect(sent[2].x).toBe(10);

  ic.send({ type: "mouse", event: "mouseReleased", x: 30, y: 20, button: "left", buttons: 0, clickCount: 1, modifiers: 0 });
  expect(sent).toHaveLength(5);
  expect(sent[3]).toMatchObject({ event: "mouseMoved", x: 30 });
  expect(sent[4]).toMatchObject({ event: "mouseReleased", x: 30 });
  ic.dispose();
});

test("ServerView decodes frames strictly in order and drops superseded queued frames while still acking them", async () => {
  const origWS = globalThis.WebSocket;
  const origBitmap = globalThis.createImageBitmap;
  let fakeWs: any;
  const sent: any[] = [];
  const drawn: number[] = [];
  const resolvers: Array<() => void> = [];

  (globalThis as any).WebSocket = class {
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = 1;
    binaryType = "";
    onmessage: ((e: { data: any }) => void) | null = null;
    onclose: ((e: { reason?: string }) => void) | null = null;
    constructor() {
      fakeWs = this;
    }
    send(s: string) {
      sent.push(JSON.parse(s));
    }
    close() {}
  };
  let seq = 0;
  (globalThis as any).createImageBitmap = () => {
    const id = ++seq;
    return new Promise((resolve) => {
      resolvers.push(() => resolve({ width: id, height: 1, close() {} }));
    });
  };

  try {
    const view = new ServerView("ws://test", {
      frame: (b) => drawn.push(b.width),
      info() {},
      dialog() {},
      copied() {},
      closed() {},
    });
    const pushFrame = () => {
      fakeWs.onmessage({ data: JSON.stringify({ type: "frame", width: 400, height: 300 }) });
      fakeWs.onmessage({ data: new ArrayBuffer(4) });
    };
    // Frame 1 starts decoding; Frame 2 queues; Frame 3 supersedes Frame 2 (immediately acking Frame 2).
    pushFrame();
    pushFrame();
    pushFrame();
    expect(resolvers).toHaveLength(1);
    expect(sent).toEqual([{ type: "ack" }]); // Frame 2 acked on drop

    // Frame 1 finishes -> drawn & acked -> Frame 3 starts decoding (Frame 2 was skipped).
    resolvers.shift()!();
    await Promise.resolve();
    await Promise.resolve();
    expect(drawn).toEqual([1]);
    expect(sent).toEqual([{ type: "ack" }, { type: "ack" }]);
    expect(resolvers).toHaveLength(1);

    // Frame 3 finishes -> drawn & acked.
    resolvers.shift()!();
    await Promise.resolve();
    await Promise.resolve();
    expect(drawn).toEqual([1, 2]);
    expect(sent).toEqual([{ type: "ack" }, { type: "ack" }, { type: "ack" }]);
    view.close();
  } finally {
    globalThis.WebSocket = origWS;
    globalThis.createImageBitmap = origBitmap;
  }
});
