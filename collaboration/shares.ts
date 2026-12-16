import { signStatus } from "./status";
import { HttpError, Store, type Identity } from "./store";

const sample = ["running", "rerunning", "passed", "failed"] as const;
const states = ["working", "waiting", "done", "unknown"] as const;
type Result = typeof sample[number] | typeof states[number];
const titles = {
  sample: "Flight planner tests · Sample",
  live: "Development session",
  fixture: "Blimp · Simulated agent",
};
export type SourceKind = keyof typeof titles;
type Control = {
  who: Identity; requestId: string; expires: number; offer?: string;
  status: "pending" | "allowed" | "denied" | "revoked" | "expired";
};
type Share = {
  forward?: { key: string; expires: number; ticket?: string; close?: () => void };
  control?: Control;
  id: string; workspaceId: string; channelId: string; seq: number;
  messages?: { role: "prompt" | "reply"; text: string }[];
  results: { seq: number; result: Result }[];
};
type Publisher = {
  kind: SourceKind;
  who: Identity; send: (frame: object) => void; close: () => void; live?: Share;
};
function missing(): never { throw new HttpError(404, "not found"); }

// The source socket belongs to the selector. A separate forwarder can only submit signed states.
// Each start gets a new ID. Nothing is restored from SQLite.
export class Shares {
  private sessions = new Map<string, Publisher>();
  constructor(private store: Store, private event: (workspace: string, frame: { channelId: string; [key: string]: unknown }) => void) {}

  open(sessionId: string, publisher: Publisher) {
    if (!this.store.active(publisher.who)) return publisher.close();
    this.sessions.set(sessionId, publisher);
    publisher.send({ sessionId });
  }
  claim(ticket: string) {
    this.sweep();
    for (const [id, p] of this.sessions) {
      const s = p.live;
      if (s?.forward?.ticket !== ticket || s.forward.expires <= Date.now()) continue;
      delete s.forward.ticket;
      return { who: p.who, workspaceId: s.workspaceId, publisher: { id, forward: s.id, kind: p.kind } };
    }
    missing();
  }
  attach(id: string, shareId: string, close: () => void) {
    this.sweep();
    const s = this.sessions.get(id)?.live;
    if (s?.id !== shareId || !s.forward || s.forward.close || s.forward.expires <= Date.now()) return close();
    s.forward.close = close;
  }
  disconnect(sessionId: string, forward?: string) {
    const publisher = this.sessions.get(sessionId);
    if (!publisher) return;
    if (forward) {
      if (publisher.live?.id === forward) this.end(publisher, "forwarder lost");
      return;
    }
    this.sessions.delete(sessionId);
    this.end(publisher, "source lost");
  }
  private end(publisher: Publisher, reason: "forwarder lost" | "source lost" | "stop" = "stop") {
    const share = publisher.live;
    if (!share) return;
    delete publisher.live;
    share.forward?.close?.();
    if (reason !== "source lost") publisher.send({ stopped: share.id });
    this.event(share.workspaceId, { type: "shares", channelId: share.channelId, ended: share.id,
      disconnected: reason !== "stop" && publisher.kind !== "sample" || undefined });
  }
  sweep() {
    for (const [id, p] of this.sessions) {
      if (!this.store.active(p.who)) {
        this.disconnect(id);
        p.close();
      } else if (p.live && !this.store.inChannel(p.who, p.live.workspaceId, p.live.channelId)) this.end(p);
      else if (p.live?.control) {
        const c = p.live.control;
        if (!this.store.active(c.who) || !this.store.inChannel(c.who, p.live.workspaceId, p.live.channelId)) {
          delete p.live.control;
          p.send({ cancel: c.requestId });
          this.changed(p.live);
        } else if ((c.status === "pending" || c.status === "allowed") && c.expires <= Date.now()) {
          c.status = "expired";
          p.send({ cancel: c.requestId });
          this.changed(p.live);
        }
      }
    }
  }
  private control(p: Publisher, s: Share, who: Identity, body: Record<string, unknown>) {
    const c = s.control;
    const owner = who.deviceId === p.who.deviceId;
    if (body.action === "request" && who.userId !== p.who.userId) {
      if (c?.status === "pending" || c?.status === "allowed")
        throw new HttpError(409, "Another request is active.");
      s.control = { who, requestId: crypto.randomUUID(), status: "pending", expires: Date.now() + 30000 };
    } else {
      if (!c || body.requestId !== c.requestId) missing();
      if (owner && c.status === "pending" && body.action === "allow") {
        c.status = "allowed";
        c.expires = Date.now() + 15000;
        p.send({ grant: c.requestId, shareId: s.id, expires: c.expires });
      } else if (owner && c.status === "pending" && body.action === "deny") {
        c.status = "denied";
      } else if (owner && c.status === "allowed" && body.action === "revoke") {
        c.status = "revoked";
        p.send({ cancel: c.requestId });
      } else if (c.who.deviceId === who.deviceId && c.status === "allowed" && body.action === "rerun") {
        // The publisher must claim this one-use offer before starting the fixed task.
        c.offer = crypto.randomUUID();
        p.send({ offer: c.offer, grantId: c.requestId, shareId: s.id });
        return { ok: true };
      } else missing();
    }
    this.changed(s);
    return { requestId: s.control!.requestId };
  }
  receive(sessionId: string, raw: string, forward?: string) {
    this.sweep();
    const p = this.sessions.get(sessionId);
    const share = p?.live;
    if (!p || !share) return;
    // Only the selected source can publish text. The status relay never receives it.
    if (!forward && share.messages) {
      let message;
      try { message = JSON.parse(raw); } catch { return; }
      if (message?.shareId !== share.id || Object.keys(message).length !== 3 ||
          !["prompt", "reply"].includes(message.role) || typeof message.text !== "string" ||
          !message.text || message.text.length > 16384) return;
      share.messages.push({ role: message.role, text: message.text });
      if (share.messages.length > 40) share.messages.shift();
      return this.changed(share);
    }
    if (raw.length > 256) return;
    let frame;
    try { frame = JSON.parse(raw); } catch { return; }
    if (share.forward) {
      if (forward !== share.id || !share.forward.close || !frame || Object.keys(frame).length !== 3 ||
          frame.seq !== share.seq + 1 || !states.includes(frame.result) ||
          frame.mac !== signStatus(share.forward.key, frame.seq, frame.result)) return;
    } else if (frame?.shareId !== share.id) return;
    if (p.kind === "sample" && frame.claim) {
      const c = share.control;
      if (c?.status === "allowed" && c.offer === frame.claim && c.expires > Date.now()) {
        delete c.offer;
        p.send({ execute: frame.claim, grantId: c.requestId, shareId: share.id });
      }
      return;
    }
    const allowed: readonly string[] = p.kind === "sample" ? sample : states;
    if (!allowed.includes(frame.result)) return;
    share.results.push({ seq: ++share.seq, result: frame.result });
    if (share.results.length > 60) share.results.shift();
    this.changed(share);
  }
  private changed(share: Share) {
    this.event(share.workspaceId, { type: "shares", channelId: share.channelId });
  }
  own(who: Identity) {
    this.sweep();
    const sessions = [];
    for (const [sessionId, p] of this.sessions)
      if (p.who.deviceId === who.deviceId)
        sessions.push({ sessionId, kind: p.kind, title: titles[p.kind], sharing: !!p.live });
    return { sessions };
  }
  request(who: Identity, method: string, workspaceId: string, channelId: string, id: string | undefined,
          body: Record<string, unknown>, control: boolean) {
    this.store.channel(who, workspaceId, channelId);
    this.sweep();
    if (!id && method === "POST") {
      const p = typeof body.sessionId === "string" && this.sessions.get(body.sessionId);
      if (!p || p.who.deviceId !== who.deviceId) missing();
      if (p.live) throw new HttpError(409, "already sharing");
      const share: Share = p.live = { id: crypto.randomUUID(), workspaceId, channelId, seq: 0, results: [] };
      if (p.kind === "sample") p.send({ start: true, shareId: share.id });
      else {
        const ticket = crypto.randomUUID();
        const key = crypto.randomUUID();
        share.forward = { ticket, key, expires: Date.now() + 10000 };
        if (body.conversation === true) share.messages = [];
        p.send({ start: true, shareId: share.id, ticket, key, conversation: !!share.messages });
        setTimeout(() => {
          if (p.live === share && !share.forward?.close) this.end(p, "forwarder lost");
        }, 10000).unref();
      }
      this.changed(share);
      return { id: share.id };
    }
    const shares = [];
    for (const p of this.sessions.values()) {
      const s = p.live;
      if (!s || s.workspaceId !== workspaceId || s.channelId !== channelId || (id && id !== s.id)) continue;
      const owner = p.who.deviceId === who.deviceId;
      if (control) {
        if (method !== "POST" || p.kind !== "sample") missing();
        return this.control(p, s, who, body);
      }
      if (id && method === "DELETE" && owner) {
        this.end(p);
        return { ok: true };
      }
      const c = s.control;
      const visible = c && (owner || c.who.deviceId === who.deviceId);
      const card = {
        control: visible ? { requestId: c.requestId, status: c.status, expires: c.expires,
          person: { id: c.who.userId, name: c.who.name } } : undefined,
        id: s.id, author: { id: p.who.userId, name: p.who.name }, kind: p.kind, title: titles[p.kind], owner,
        conversation: s.messages ? true : undefined,
        state: s.results.at(-1)?.result ?? "connecting" };
      if (id && method === "GET") return { ...card, results: s.results, messages: s.messages };
      shares.push(card);
    }
    if (id || method !== "GET") missing();
    return { shares };
  }
}
