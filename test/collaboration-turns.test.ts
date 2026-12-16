import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { Store } from "../collaboration/store";
import { serveCollaboration } from "../collaboration/server";

test("namesakes use their own Codex, only with common history and an unchanged audience", async () => {
  const dir = mkdtempSync(tmpdir() + "/turns-");
  const store = new Store(dir);
  const owner = store.bootstrap("Alex", "A");
  const ws = owner.workspace.id;
  const invite = () => store.invite(store.authenticate(owner.token), ws).secret;
  const guest = store.redeem(invite(), "Alex"), other = store.redeem(invite(), "Alex");
  const calls: { user: string; input: string; finish: (answer: string) => void }[] = [];
  const providers = new Map([owner, guest].map(person => [person.user.id, (input: string) =>
    new Promise<string>(finish => calls.push({ user: person.user.id, input, finish }))]));
  const service = serveCollaboration(store, 0, true, (workspace, user) =>
    workspace === ws ? providers.get(user) : undefined);
  async function send(person: { token: string }, path: string, body?: object | "DELETE", status = 200) {
    const r = await fetch(service.url + "workspaces/" + ws + path, {
      method: body === "DELETE" ? "DELETE" : body ? "POST" : "GET",
      headers: { Authorization: "Bearer " + person.token }, body: body && body !== "DELETE" ? JSON.stringify(body) : undefined,
    });
    expect(r.status).toBe(status);
    return await r.json() as any;
  }
  const prompt = (text: string, version = 1) => ({ text, version, model: "codex", requestId: crypto.randomUUID() });
  const list = async (who = guest) => (await send(who, "/threads")).threads;
  try {
    const channel = (await send(owner, "/channels", { name: "private" }, 201)).id;
    const member = "/channels/" + channel + "/participants/" + guest.user.id;
    await send(owner, member, {});
    const t = await send(owner, "/threads", { channel });
    const path = "/threads/" + t.id, turn = path + "/turns";
    await send(owner, path, { version: 1, role: "comment", text: "x".repeat(8192) }, 413);
    await send(owner, path, { version: 1, role: "comment", text: "early" });
    await send(guest, path, { version: 1, role: "comment", text: "check tests" });
    expect(await list(other)).toEqual([]);
    await send(other, turn, prompt("forbidden"), 404);
    await send(guest, turn, prompt("@Alex·123456 please review"), 400);
    expect(calls).toHaveLength(0);
    const ask = { ...prompt("first"), author: owner.user.id, context: "private", session: "secret" };
    await Promise.all([send(guest, turn, ask), send(guest, turn, ask), send(owner, turn, prompt("second"))]);
    expect(calls).toHaveLength(2);
    const a = calls.find(c => c.user === guest.user.id)!, b = calls.find(c => c.user === owner.user.id)!;
    expect(a.input).toContain("check tests");
    expect(a.input).toContain("first");
    expect(a.input).not.toMatch(/private|secret/);
    b.finish("reply two");
    a.finish("reply one");
    await Bun.sleep(5);
    await send(guest, turn, ask);
    expect(calls).toHaveLength(2);
    const messages = (await list())[0].messages;
    for (const [author, text, reply] of [[owner.user.id, "second", "reply two"], [guest.user.id, "first", "reply one"]]) {
      const m = messages.find((m: any) => m.text === text);
      expect(m).toMatchObject({ author, model: "codex", role: "user" });
      expect(messages.find((m: any) => m.text === reply)).toMatchObject({ author, model: "codex", role: "assistant", replyTo: m.seq });
    }
    await send(owner, turn, prompt("follow"));
    expect(calls[2].input).toContain("reply one");
    await send(owner, path + "/participants/" + other.user.id, {});
    await send(owner, path, { version: 2, role: "comment", text: "full history" });
    calls[2].finish("late after addition");
    await send(other, turn, prompt("unprovisioned", 2), 403);
    expect((await list(owner))[0].messages.find((m: any) => m.text === "follow").failed).toBe(1);
    await send(guest, turn, prompt("now", 2));
    expect(calls[3].input).toContain("full history");
    expect(calls[3].input).toContain("reply one");
    expect(calls[3].input).not.toContain("late");
    await send(owner, member, "DELETE");
    await send(owner, "/members/" + guest.user.id, "DELETE");
    store.redeem(invite(), undefined, store.authenticate(guest.token));
    calls[3].finish("late after removal");
    expect(await list()).toEqual([]);
    expect(JSON.stringify(await list(owner))).not.toContain("late after");
    await send(owner, turn, prompt("last", 3));
    await send(owner, path + "/participants/" + other.user.id, "DELETE");
    calls[4].finish("late after stop");
    expect(JSON.stringify(await list(owner))).not.toContain("late after stop");
    expect(await list(other)).toEqual([]);
  } finally {
    await service.stop(true);
    store.close();
    rmSync(dir, { recursive: true });
  }
});

test("device revocation drops output and a restart never resubmits the same turn", async () => {
  const dir = mkdtempSync(tmpdir() + "/turn-restart-");
  let store = new Store(dir);
  const owner = store.bootstrap("Sam", "A");
  const ws = owner.workspace.id;
  const who = store.authenticate(owner.token);
  const guest = store.redeem(store.invite(who, ws).secret, "Sam");
  const otherDevice = store.authenticate(store.enrollDevice(store.enroll(who.userId)).token);
  const channel = store.channels(who, ws).channels[0] as { id: string };
  const shared = store.threads(who, ws, "POST", undefined, false, { channel: channel.id }, () => {}) as { id: string };
  const body = { text: "check", requestId: crypto.randomUUID(), version: 1, model: "codex" };
  let dispatched = 0;
  let finish!: (value: string) => void;
  const run = () => new Promise<string>(resolve => { dispatched++; finish = resolve; });
  try {
    const first = store.turn(who, ws, shared.id, body, () => run, () => {});
    store.revokeDevice(otherDevice, who.deviceId);
    finish("late output");
    await Bun.sleep(0);
    store.close();
    store = new Store(dir);
    expect(store.turn(otherDevice, ws, shared.id, body, () => run, () => {})).toEqual(first);
    expect(dispatched).toBe(1);
    expect(JSON.stringify(store.threads(otherDevice, ws, "GET", undefined, false, {}, () => {})))
      .not.toContain("late output");
  } finally {
    store.close();
    rmSync(dir, { recursive: true });
  }
});

test("public general includes new project sessions without transferring control of the creator's model", () => {
  const dir = mkdtempSync(tmpdir() + "/blimp-channel-");
  const store = new Store(dir);
  try {
    const max = store.bootstrap("Max", "Team");
    const owner = store.authenticate(max.token);
    const ws = max.workspace.id;
    const room = store.channels(owner, ws).channels[0] as { id: string; visibility: string };
    expect(room.visibility).toBe("public");
    const post = (who: typeof owner, id: string | undefined, body: Record<string, unknown>) =>
      store.threads(who, ws, "POST", id, false, body, () => {}) as {id: string; ticket: string};
    const launch = { channel: room.id, model: "gpt-6.3-astra", prompt: "hi", requestId: crypto.randomUUID() };
    const { id, ticket } = post(owner, undefined, launch);
    expect(() => post(owner, undefined, launch)).toThrow("Already submitted");
    const guest = store.authenticate(store.redeem(store.invite(owner, ws).secret, "Max").token);
    const read = () => store.threads(guest, ws, "GET", undefined, false, {}, () => {}) as any;
    expect(read().threads[0].messages[0].text).toBe("hi");
    const reply = { role: "project-reply", version: 1, text: "hello" };
    expect(() => post(guest, id, reply)).toThrow();
    expect(() => post(owner, id, reply)).toThrow();
    const version = read().threads[0].version;
    expect(() => post(owner, id, { ...reply, version })).toThrow();
    expect(() => store.project(ticket, {state:"claim"}, () => {})).toThrow();
    const prompt = { role: "project-prompt", version, text:"hi", requestId: crypto.randomUUID() };
    expect(() => post(guest, id, prompt)).toThrow();
    const run = post(owner, id, prompt);
    const publish = (body: object) => store.project(run.ticket, { owner: owner.userId, workspace: ws, ...body }, () => {});
    expect(() => publish({ state: "claim", owner: guest.userId })).toThrow("Project access changed");
    expect(() => publish({ state: "claim", workspace: crypto.randomUUID() })).toThrow("Project access changed");
    publish({ state: "claim" });
    expect(() => publish({ state: "claim" })).toThrow();
    expect(() => publish({ state:"running", index:2, text:"out of order" })).toThrow();
    for (let i=0; i<20; i++) publish({ state:"running", index:1, text:"hello" });
    expect(read().threads[0].messages).toHaveLength(3);
    expect(JSON.stringify(read())).not.toContain(run.ticket);
    expect(read().threads[0].messages[2].text).toBe("hello");
    store.setVisibility(owner, ws, room.id, "private");
    expect(read().threads).toEqual([]);
    expect(() => publish({ state:"running", index:2, text:"late" })).toThrow();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
