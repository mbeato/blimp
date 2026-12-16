// A live view of a server browser tab (components/PageView.tsx): blimpd streams the tab's
// frames (JPEG, binary messages) and takes input, navigation and size as JSON (docs/DESIGN.md,
// Server browser). The server's Chrome runs on Linux, so the Mac's editing keys are mapped to
// Linux's: ⌘A/⌘Z/⌘Y → Ctrl, ⌘←/⌘→ → Home/End, ⌥←/⌥→/⌥⌫ → Ctrl. ⌘C, ⌘X and ⌘V go through the Mac
// clipboard instead (copy, cut and paste events), and other ⌘ keys stay the app's.

export type ViewInfo = { url: string; title: string; loading: boolean; canGoBack: boolean; canGoForward: boolean };
export type ViewDialog = { kind: "alert" | "confirm" | "prompt" | "beforeunload"; message: string; defaultPrompt: string };
export type KeyMsg = { type: "key"; event: "keyDown" | "rawKeyDown" | "keyUp"; key: string; code: string; keyCode: number; text?: string; modifiers: number };
export type MouseMsg = {
  type: "mouse";
  event: "mousePressed" | "mouseReleased" | "mouseMoved" | "mouseWheel";
  x: number;
  y: number;
  button: "none" | "left" | "middle" | "right";
  buttons: number;
  clickCount: number;
  modifiers: number;
  deltaX?: number;
  deltaY?: number;
};

type Mods = Pick<KeyboardEvent, "altKey" | "ctrlKey" | "metaKey" | "shiftKey">;
// CDP's modifier bits: Alt 1, Ctrl 2, Meta 4, Shift 8.
export const modifiers = (e: Mods) => (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);

const EDIT_KEYS = new Set(["a", "z", "y"]);
const KEY_CODES: Record<string, number> = { Home: 36, End: 35, ArrowLeft: 37, ArrowRight: 39, Backspace: 8 };

// A key as the server's Chrome should get it, or null when it isn't the page's: the app's ⌘
// shortcuts, ⌘C, ⌘X and ⌘V (the clipboard events do those), and keys an input method is composing
// (the text comes when it's done).
export function keyMessage(e: KeyboardEvent, dir: "down" | "up"): KeyMsg | null {
  if (e.isComposing || e.key === "Process" || e.key === "Dead") return null;
  const shift = e.shiftKey ? 8 : 0;
  let { key, code, keyCode } = e;
  let mods = modifiers(e);
  if (e.metaKey && !e.ctrlKey) {
    const k = key.toLowerCase();
    if (EDIT_KEYS.has(k)) mods = 2 | shift;
    else if (key === "ArrowLeft" || key === "ArrowRight") {
      key = code = key === "ArrowLeft" ? "Home" : "End";
      keyCode = KEY_CODES[key];
      mods = shift;
    } else return null;
  } else if (e.altKey && !e.ctrlKey && (key === "ArrowLeft" || key === "ArrowRight" || key === "Backspace")) mods = 2 | shift;
  const event = dir === "up" ? "keyUp" : undefined;
  // Typed text: one character with no Ctrl or ⌘ (⌥ on a Mac types characters too, é say).
  const text = key === "Enter" ? "\r" : key.length === 1 || [...key].length === 1 ? key : undefined;
  if (text && !(mods & 6)) {
    if (event) return { type: "key", event, key, code, keyCode, modifiers: shift };
    return { type: "key", event: "keyDown", key, code, keyCode, text, modifiers: key === "Enter" ? mods : shift };
  }
  return { type: "key", event: event ?? "rawKeyDown", key, code, keyCode, modifiers: mods };
}

const BUTTONS = ["left", "middle", "right"] as const;

export function mouseMessage(e: MouseEvent, event: MouseMsg["event"], rect: DOMRect): MouseMsg {
  const button = event === "mouseMoved" ? (e.buttons & 1 ? "left" : e.buttons & 2 ? "right" : e.buttons & 4 ? "middle" : "none") : (BUTTONS[e.button] ?? "none");
  return {
    type: "mouse",
    event,
    x: e.clientX - rect.left,
    y: e.clientY - rect.top,
    button,
    buttons: e.buttons,
    clickCount: event === "mouseMoved" ? 0 : Math.max(1, e.detail),
    modifiers: modifiers(e),
  };
}

// Wheel deltas in pixels (a line is 16).
export function wheelMessage(e: WheelEvent, rect: DOMRect): MouseMsg {
  const k = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 800 : 1;
  return { type: "mouse", event: "mouseWheel", x: e.clientX - rect.left, y: e.clientY - rect.top, button: "none", buttons: 0, clickCount: 0, modifiers: modifiers(e), deltaX: e.deltaX * k, deltaY: e.deltaY * k };
}

// Coalesces high-frequency pointer moves and trackpad wheel events to animation-frame cadence
// (leading-edge immediate after idle, then accumulated until the next frame), flushing pending
// input before discrete events so clicks and drag releases stay in order.
export class InputCoalescer {
  private move: MouseMsg | null = null;
  private wheel: MouseMsg | null = null;
  private moveCool = false;
  private wheelCool = false;
  private raf: number | null = null;

  constructor(
    private out: (m: object) => void,
    private schedule: (cb: () => void) => number = (cb) => requestAnimationFrame(cb),
    private cancel: (id: number) => void = (id) => cancelAnimationFrame(id),
  ) {}

  send(m: object) {
    const msg = m as MouseMsg;
    if (msg.type === "mouse" && msg.event === "mouseMoved") {
      if (!this.moveCool && !this.move) {
        this.moveCool = true;
        this.out(msg);
        this.arm();
      } else {
        this.move = msg;
        this.arm();
      }
      return;
    }
    if (msg.type === "mouse" && msg.event === "mouseWheel") {
      if (!this.wheelCool && !this.wheel) {
        this.wheelCool = true;
        this.out(msg);
        this.arm();
      } else if (this.wheel) {
        this.wheel = { ...msg, deltaX: (this.wheel.deltaX ?? 0) + (msg.deltaX ?? 0), deltaY: (this.wheel.deltaY ?? 0) + (msg.deltaY ?? 0) };
      } else {
        this.wheel = msg;
        this.arm();
      }
      return;
    }
    this.flush();
    this.out(m);
  }

  flush() {
    if (this.raf !== null) {
      this.cancel(this.raf);
      this.raf = null;
    }
    const move = this.move;
    const wheel = this.wheel;
    this.move = null;
    this.wheel = null;
    this.moveCool = false;
    this.wheelCool = false;
    if (move) this.out(move);
    if (wheel) this.out(wheel);
  }

  dispose() {
    if (this.raf !== null) {
      this.cancel(this.raf);
      this.raf = null;
    }
    this.move = null;
    this.wheel = null;
    this.moveCool = false;
    this.wheelCool = false;
  }

  private arm() {
    if (this.raf !== null) return;
    this.raf = this.schedule(() => {
      this.raf = null;
      const move = this.move;
      const wheel = this.wheel;
      this.move = null;
      this.wheel = null;
      if (move) this.out(move);
      if (wheel) this.out(wheel);
      this.moveCool = !!move;
      this.wheelCool = !!wheel;
      if (this.moveCool || this.wheelCool) this.arm();
    });
  }
}

export type ViewHandlers = {
  // size: the page's, in CSS pixels, to draw the frame at (null: not said).
  frame(image: ImageBitmap, size: { width: number; height: number } | null): void;
  info(i: ViewInfo): void;
  dialog(d: ViewDialog | null): void;
  copied(text: string): void;
  closed(reason: string): void;
};

// The view socket. Frames decode strictly in order, dropping superseded frames if a newer one
// arrives mid-decode, and each frame is acked once drawn or dropped so blimpd keeps streaming.
export class ServerView {
  private ws: WebSocket;
  private done = false;
  private size: { width: number; height: number } | null = null; // the next frame's
  private decoding = false;
  private pending: { data: ArrayBuffer; size: { width: number; height: number } | null } | null = null;

  constructor(url: string, private h: ViewHandlers, protocols?: string[]) {
    this.ws = new WebSocket(url, protocols);
    this.ws.binaryType = "arraybuffer";
    this.ws.onmessage = (e) => {
      if (typeof e.data !== "string") {
        const size = this.size;
        this.size = null;
        if (this.decoding) {
          if (this.pending) this.send({ type: "ack" });
          this.pending = { data: e.data, size };
          return;
        }
        this.decode(e.data, size);
        return;
      }
      let m: any;
      try {
        m = JSON.parse(e.data);
      } catch {
        return;
      }
      if (m.type === "frame") this.size = m.width > 0 && m.height > 0 ? { width: m.width, height: m.height } : null;
      else if (m.type === "info") this.h.info(m);
      else if (m.type === "dialog") this.h.dialog(m);
      else if (m.type === "dialog-closed") this.h.dialog(null);
      else if (m.type === "copied") this.h.copied(String(m.text ?? ""));
    };
    this.ws.onclose = (e) => {
      if (!this.done) this.h.closed(e.reason || "Lost the connection");
      this.done = true;
      this.pending = null;
    };
  }

  private decode(data: ArrayBuffer, size: { width: number; height: number } | null) {
    this.decoding = true;
    createImageBitmap(new Blob([data], { type: "image/jpeg" })).then(
      (b) => {
        if (!this.done) {
          this.h.frame(b, size);
          this.send({ type: "ack" });
        } else {
          b.close();
        }
        this.nextDecode();
      },
      () => {
        if (!this.done) this.send({ type: "ack" });
        this.nextDecode();
      },
    );
  }

  private nextDecode() {
    if (this.done || !this.pending) {
      this.pending = null;
      this.decoding = false;
      return;
    }
    const next = this.pending;
    this.pending = null;
    this.decode(next.data, next.size);
  }

  send(m: object) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
    else if (this.ws.readyState === WebSocket.CONNECTING) this.ws.addEventListener("open", () => this.send(m), { once: true });
  }

  close() {
    this.done = true;
    this.pending = null;
    this.ws.close();
  }
}
