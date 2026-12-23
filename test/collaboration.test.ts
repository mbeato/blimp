import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { signStatus } from "../collaboration/status";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { instanceConfig } from "../collaboration/hosted";
import { Store } from "../collaboration/store";
import { serveCollaboration } from "../collaboration/server";

let dir: string;
let store: Store;
let service: ReturnType<typeof serveCollaboration>;
let owner: any;
let workspace: string;
const sockets: WebSocket[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "blimp-collaboration-"));
  store = new Store(dir);
  owner = store.bootstrap("Owner", "A");
  workspace = owner.workspace.id;
  service = serveCollaboration(store, 0);
});
afterEach(async () => {
  for (const ws of sockets.splice(0)) ws.close();
  await service.stop(true);
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

async function request(token: string, method: string, path: string, body?: unknown) {
  const res = await fetch(new URL(path, service.url), {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: await res.json() as any };
}
const api = (method: string, path: string, body?: unknown) => request(owner.token, method, path, body);
const wp = (suffix = "") => `/workspaces/${workspace}${suffix}`;
async function invite(extra = {}) {
  const r = await api("POST", wp("/invites"), extra);
  expect(r.status).toBe(201);
  return r.body;
}
async function joinGuest() {
  const i = await invite();
  const r = await request("", "POST", "/invites/redeem", { invite: i.secret, name: "Guest" });
  expect(r.status).toBe(201);
  return r.body;
}
async function until(f: () => unknown, timeout = 2000) {
  const end = Date.now() + timeout;
  while (!(await f())) {
    if (Date.now() > end) throw new Error("timed out waiting for socket");
    await Bun.sleep(5);
  }
}
function watch(token: string, id = workspace) {
  const url = new URL(`/workspaces/${id}/events`, service.url);
  url.protocol = "ws:";
  const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } });
  sockets.push(ws);
  const state = { ws, messages: [] as any[], closed: false, code: 0 };
  ws.onmessage = (e) => state.messages.push(JSON.parse(String(e.data)));
  ws.onerror = () => {};
  ws.onclose = (e) => { state.closed = true; state.code = e.code; };
  return state;
}

test("two clients: scoped identity, no B data, owner sees join, revocation closes the guest immediately", async () => {
  const b = await api("POST", "/workspaces", { name: "Private B" });
  expect(b.status).toBe(201);
  const ownerSocket = watch(owner.token);
  await until(() => ownerSocket.messages.length);
  const guest = await joinGuest();
  await until(() => ownerSocket.messages.some((m) => m.action === "joined"));
  const guestSocket = watch(guest.token);
  await until(() => guestSocket.messages.length);
  const me = await request(guest.token, "GET", "/me");
  expect(me.body.user).toEqual({ id: guest.user.id, name: "Guest" });
  expect(me.body.workspaces).toEqual([{ id: workspace, name: "A", role: "member" }]);
  expect((await request(guest.token, "GET", wp())).status).toBe(200);
  for (const id of [b.body.id, crypto.randomUUID()]) {
    for (const tail of ["", "/members", "/events"]) {
      expect(await request(guest.token, "GET", `/workspaces/${id}${tail}`)).toEqual({
        status: 404, body: { error: "not found" },
      });
    }
    const denied = watch(guest.token, id);
    await until(() => denied.closed);
    expect(denied.messages).toEqual([]);
  }
  expect((await request(guest.token, "POST", wp("/invites"), {})).status).toBe(403);
  expect((await request(guest.token, "POST", "/workspaces", { name: "Escalation" })).status).toBe(403);
  expect((await request(guest.token, "DELETE", wp("/members/" + owner.user.id))).status).toBe(403);
  expect((await api("GET", wp("/members"))).body.members).toHaveLength(2);
  expect((await api("DELETE", wp("/members/" + guest.user.id))).status).toBe(200);
  await until(() => guestSocket.closed);
  expect(guestSocket.code).toBe(4001);
  expect((await request(guest.token, "GET", wp())).status).toBe(404);
  expect((await request(guest.token, "GET", "/me")).body.workspaces).toEqual([]);
  const reconnect = watch(guest.token);
  await until(() => reconnect.closed);
  expect(reconnect.messages).toEqual([]);
  await until(() => ownerSocket.messages.some((m) => m.action === "removed"));
  expect(ownerSocket.closed).toBe(false);
  expect((await api("GET", wp())).status).toBe(200);
});

test("invalid, expired, revoked and reused invitations fail; concurrent redemption joins exactly once", async () => {
  for (const secret of ["", "bad", "bc_inv_" + "a".repeat(64), null]) {
    expect((await request("", "POST", "/invites/redeem", { invite: secret, name: "Guest" })).status).toBe(400);
  }
  const expired = await invite({ expiresInSeconds: 1 });
  const db = new Database(join(dir, "collaboration.sqlite"));
  db.run("update invitations set expires_at = 0 where id = ?", [expired.id]);
  db.close();
  const revoked = await invite();
  expect((await api("DELETE", wp("/invites/" + revoked.id))).status).toBe(200);
  for (const secret of [expired.secret, revoked.secret]) {
    expect((await request("", "POST", "/invites/redeem", { invite: secret, name: "Guest" })).status).toBe(400);
  }
  const i = await invite();
  const attempts = await Promise.all(["Guest 1", "Guest 2"].map((name) =>
    request("", "POST", "/invites/redeem", { invite: i.secret, name })));
  expect(attempts.map((r) => r.status).sort()).toEqual([201, 400]);
  expect((await api("GET", wp("/members"))).body.members).toHaveLength(2);
  expect((await request("", "POST", "/invites/redeem", { invite: i.secret, name: "Again" })).status).toBe(400);
});

test("restart preserves identity and access, bootstrap cannot run twice or be claimed remotely", async () => {
  const guest = await joinGuest();
  await service.stop(true);
  store.close();
  store = new Store(dir);
  expect(() => store.bootstrap("Attacker", "Takeover")).toThrow("already initialized");
  service = serveCollaboration(store, 0);
  expect((await request(guest.token, "GET", "/me")).body.user.id).toBe(guest.user.id);
  expect((await request(guest.token, "GET", wp())).status).toBe(200);
  expect((await api("GET", wp("/members"))).body.members).toHaveLength(2);
  expect((await request("", "POST", "/bootstrap", { name: "Attacker" })).status).toBe(401);
  expect((await request(guest.token, "POST", "/bootstrap", {})).status).toBe(404);
  expect((await api("DELETE", wp("/members/" + owner.user.id))).status).toBe(409);
});

test("device revocation closes only that device; membership removal closes every remaining device", async () => {
  const guest = await joinGuest();
  const second = (await request(guest.token, "POST", "/devices", { name: "Laptop" })).body;
  const third = (await request(guest.token, "POST", "/devices", { name: "Tablet" })).body;
  const watchers = [guest, second, third].map((d) => watch(d.token));
  const ownerSocket = watch(owner.token);
  await until(() => watchers.every((w) => w.messages.length) && ownerSocket.messages.length);
  expect((await api("DELETE", "/devices/" + second.device.id)).status).toBe(404);
  expect((await request(guest.token, "DELETE", "/devices/" + guest.device.id)).status).toBe(200);
  await until(() => watchers[0].closed);
  expect((await request(guest.token, "GET", "/me")).status).toBe(401);
  expect((await request(second.token, "GET", wp())).status).toBe(200);
  expect(watchers[1].closed).toBe(false);
  const denied = watch(guest.token);
  await until(() => denied.closed);
  expect(denied.messages).toEqual([]);
  expect((await api("DELETE", wp("/members/" + guest.user.id))).status).toBe(200);
  await until(() => watchers.every((w) => w.closed));
  for (const d of [second, third]) {
    expect((await request(d.token, "GET", wp())).status).toBe(404);
    expect((await request(d.token, "GET", "/me")).status).toBe(200);
  }
  expect(ownerSocket.closed).toBe(false);
});

test("only hashes are stored; private file modes and credential namespaces are enforced", async () => {
  const i = await invite();
  const guest = await request("", "POST", "/invites/redeem", { invite: i.secret, name: "Guest" });
  expect((await request("a".repeat(64), "GET", "/me")).status).toBe(401);
  expect((await request(i.secret, "GET", "/me")).status).toBe(401);
  expect((await request("", "GET", "/me?token=" + owner.token)).status).toBe(401);
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  expect(statSync(join(dir, "collaboration.sqlite")).mode & 0o777).toBe(0o600);
  const db = new Database(join(dir, "collaboration.sqlite"));
  const rows = JSON.stringify(["users", "devices", "workspaces", "memberships", "invitations"]
    .map((table) => db.query("select * from " + table).all()));
  db.close();
  for (const secret of [owner.token, i.secret, guest.body.token]) {
    expect(rows).not.toContain(secret);
    expect(readFileSync(join(dir, "collaboration.sqlite")).includes(Buffer.from(secret))).toBe(false);
  }
});

test("bad request bodies and expiry limits do not create memberships or consume invites", async () => {
  for (const expiresInSeconds of [0, -1, 0.5, 604801, "60"]) {
    expect((await api("POST", wp("/invites"), { expiresInSeconds })).status).toBe(400);
  }
  const i = await invite();
  for (const name of ["", " ", "a".repeat(81), null]) {
    expect((await request("", "POST", "/invites/redeem", { invite: i.secret, name })).status).toBe(400);
  }
  expect((await request("", "POST", "/invites/redeem", { invite: i.secret, name: "Valid" })).status).toBe(201);
  const malformed = await fetch(new URL("/invites/redeem", service.url), { method: "POST", body: "{" });
  expect(malformed.status).toBe(400);
});

test("separate SQLite processes cannot both redeem one invitation", async () => {
  const invitation = await invite();
  const worker = `
    import { Shares } from "../collaboration/shares";
import { Store } from ${JSON.stringify(join(import.meta.dir, "../collaboration/store.ts"))};
    const [dir, secret] = JSON.parse(await Bun.stdin.text());
    const db = new Store(dir);
    try { db.redeem(secret, "Concurrent guest"); console.log("joined"); }
    catch (error) { if (error.message !== "Invitation already redeemed.") throw error; console.log("refused"); }
    finally { db.close(); }
  `;
  const children = [1, 2].map(() => Bun.spawn([process.execPath, "-e", worker], {
    stdin: new Blob([JSON.stringify([dir, invitation.secret])]), stdout: "pipe", stderr: "pipe",
  }));
  const outcomes = await Promise.all(children.map(async (p) => {
    const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    expect(code).toBe(0);
    return out.trim();
  }));
  expect(outcomes.sort()).toEqual(["joined", "refused"]);
  expect((await api("GET", wp("/members"))).body.members).toHaveLength(2);
});

test("a slow request cannot use a device revoked while its body was arriving", async () => {
  const guest = await joinGuest();
  let writer: ReadableStreamDefaultController<Uint8Array>;
  const pending = fetch(new URL("/devices", service.url), {
    method: "POST",
    headers: { Authorization: `Bearer ${guest.token}`, "Content-Type": "application/json" },
    body: new ReadableStream({
      start(controller) {
        writer = controller;
        controller.enqueue(new TextEncoder().encode('{"name":'));
      },
    }),
  });
  await Bun.sleep(20);
  expect((await request(guest.token, "DELETE", "/devices/" + guest.device.id)).status).toBe(200);
  writer!.enqueue(new TextEncoder().encode('"Too late"}'));
  writer!.close();
  expect((await pending).status).toBe(401);
});

test("a guest receives no membership activity from a different workspace", async () => {
  const guest = await joinGuest();
  const guestSocket = watch(guest.token);
  await until(() => guestSocket.messages.length);
  const b = (await api("POST", "/workspaces", { name: "Private activity" })).body;
  const invitation = (await api("POST", `/workspaces/${b.id}/invites`, {})).body;
  const joined = await request("", "POST", "/invites/redeem", { invite: invitation.secret, name: "Private member" });
  expect(joined.status).toBe(201);
  expect((await request(guest.token, "DELETE", wp("/invites/" + invitation.id))).status).toBe(403);
  expect((await api("DELETE", wp("/invites/" + invitation.id))).status).toBe(404);
  await Bun.sleep(20);
  expect(guestSocket.messages).toEqual([{ type: "ready", workspaceId: workspace }]);
});

test("two clients share general, owner-created channels and server-authored live history", async () => {
  const guest = await joinGuest();
  const client = (method: string, path: string, body?: object) => request(guest.token, method, wp(path), body);
  const channels = await client("GET", "/channels");
  expect(channels.status).toBe(200);
  expect(channels.body.channels.map((c: any) => c.name)).toEqual(["general"]);
  const general = channels.body.channels[0];
  expect((await api("GET", wp("/channels"))).body.channels[0].id).toBe(general.id);
  const stream = watch(guest.token);
  await until(() => stream.messages.length);
  expect((await client("POST", "/channels", { name: "art" })).status).toBe(403);
  const art = await api("POST", wp("/channels"), { name: "art" });
  expect(art.status).toBe(201);
  await api("POST", channelPath(art.body.id) + "/participants/" + guest.user.id, {});
  expect((await api("POST", wp("/channels"), { name: "General" })).status).toBe(409);
  await until(() => stream.messages.some(m => m.type === "threads"));
  expect((await client("GET", "/channels")).body.channels.map((c: any) => c.name)).toEqual(["general", "art"]);
  const path = "/channels/" + general.id + "/messages";
  const sent = await api("POST", wp(path), { text: "The sky is clear" });
  const reply = await client("POST", path, {
    text: "Let's go", authorId: owner.user.id, authorName: "Owner", seq: 90, createdAt: 1,
  });
  expect(reply.status).toBe(201);
  expect(reply.body).toMatchObject({ authorId: guest.user.id, authorName: "Guest", seq: 2, text: "Let's go" });
  expect(reply.body.createdAt).toBeGreaterThan(1);
  await until(() => stream.messages.filter(m => m.type === "message").length === 2);
  const messages = [sent.body, reply.body];
  expect(stream.messages.filter(m => m.type === "message").map(m => m.message)).toEqual(messages);
  expect((await client("GET", path)).body.messages).toEqual(messages);
  expect((await api("GET", wp(path + "?after=1"))).body.messages).toEqual([reply.body]);
});

const list = async (token = owner.token, id = workspace) =>
  (await request(token, "GET", "/workspaces/" + id + "/channels")).body.channels;
const people = async (token = owner.token, id = workspace) =>
  (await request(token, "GET", "/workspaces/" + id + "/people")).body.people;
const channelPath = (channel: string, id = workspace) => "/workspaces/" + id + "/channels/" + channel;
function resetSchema(db: Database) {
  db.run("drop trigger public_join; alter table channels drop column visibility");
  db.run("drop trigger if exists direct_join; drop trigger if exists direct_leave; alter table audience add column seen integer");
  db.run("drop view if exists participants; drop table if exists channel_members; drop table if exists thread_reads");
  db.run("drop table threads; create table threads(id text primary key, workspace text, channel text, owner text, anchor text, version integer)");
}

async function restart() {
  await service.stop(true);
  store.close();
  store = new Store(dir);
  service = serveCollaboration(store, 0);
}

test("upgrade an existing workspace, retain outstanding invites, then restart with history and reads", async () => {
  const guest = await joinGuest();
  const i = await invite();
  const db = new Database(join(dir, "collaboration.sqlite"));
  resetSchema(db);
  db.run("drop table reads; drop table messages; drop table channels");
  db.close();
  await restart();
  const [general] = await list(guest.token);
  expect(general.name).toBe("general");
  expect((await request("", "POST", "/invites/redeem", { invite: i.secret, name: "Sam" })).status).toBe(201);
  const path = channelPath(general.id);
  const sent = await api("POST", path + "/messages", { text: "saved" });
  expect((await list(guest.token))[0].unread).toBe(1);
  await request(guest.token, "POST", path + "/read", { seq: 1 });
  await restart();
  expect(await list(guest.token)).toEqual([{ ...general, readSeq: 1, unread: 0 }]);
  expect((await api("GET", path + "/messages")).body.messages).toEqual([sent.body]);
  expect((await api("POST", path + "/messages", { text: "next" })).body.seq).toBe(2);
});

test("channel IDs, read positions, mentions and live messages cannot cross workspace boundaries", async () => {
  const guest = await joinGuest();
  const b = (await api("POST", "/workspaces", { name: "Private" })).body.id;
  const privateChannel = (await list(owner.token, b))[0].id;
  const privatePath = channelPath(privateChannel, b);
  const i = (await api("POST", "/workspaces/" + b + "/invites", {})).body;
  const stranger = (await request("", "POST", "/invites/redeem", { invite: i.secret, name: "Guest" })).body;
  const stream = watch(guest.token);
  await until(() => stream.messages.length);
  await api("POST", privatePath + "/messages", { text: "private" });
  const missing = { status: 404, body: { error: "not found" } };
  for (const path of [privatePath, channelPath(privateChannel), channelPath(privateChannel, "missing")]) {
    expect(await request(guest.token, "GET", path + "/messages")).toEqual(missing);
    expect(await request(guest.token, "POST", path + "/messages", { text: "no" })).toEqual(missing);
    expect(await request(guest.token, "POST", path + "/read", { seq: 1 })).toEqual(missing);
  }
  expect(await api("GET", channelPath(privateChannel) + "/messages")).toEqual(missing);
  for (const resource of ["channels", "people"]) {
    expect(await request(guest.token, "GET", "/workspaces/" + b + "/" + resource)).toEqual(missing);
  }
  const path = channelPath((await list())[0].id);
  for (const mentions of [[stranger.user.id], [null], "Guest", [crypto.randomUUID()]])
    expect((await api("POST", path + "/messages", { text: "hi", mentions })).status).toBe(400);
  for (const text of [" ", null, "x".repeat(4001)])
    expect((await api("POST", path + "/messages", { text })).status).toBe(400);
  expect((await api("POST", path + "/read", { seq: 1 })).status).toBe(400);
  expect((await api("GET", path + "/messages?after=-1")).status).toBe(400);
  expect(stream.messages.map(m => m.type)).toEqual(["ready"]);
  expect((await api("GET", path + "/messages")).body.messages).toEqual([]);
});

test("same names resolve by ID, presence and reads follow the person across devices", async () => {
  const guest = await joinGuest();
  const other = await joinGuest();
  const second = (await request(guest.token, "POST", "/devices", { name: "Second" })).body;
  const observer = watch(owner.token);
  await until(() => observer.messages.length);
  const first = watch(guest.token), next = watch(second.token);
  await until(() => first.messages.length && next.messages.length);
  const roster = await people(other.token);
  expect(roster.filter((p: any) => p.online && p.name === "Guest")).toEqual([
    { id: guest.user.id, name: "Guest", online: true },
  ]);
  expect((await request(other.token, "GET", wp("/members"))).status).toBe(403);
  const path = channelPath((await list())[0].id);
  const sent = await api("POST", path + "/messages", {
    text: "the first one", mentions: [guest.user.id, guest.user.id],
  });
  expect(sent.body.mentions).toEqual([{ id: guest.user.id, name: "Guest" }]);
  await api("POST", path + "/messages", { text: "two" });
  await request(guest.token, "GET", path + "/messages");
  expect((await list(guest.token))[0].unread).toBe(2);
  await request(guest.token, "POST", path + "/read", { seq: 2, userId: other.user.id });
  await until(() => next.messages.some(m => m.type === "read" && m.seq === 2));
  await request(second.token, "POST", path + "/read", { seq: 1 });
  expect((await list(second.token))[0]).toMatchObject({ unread: 0, readSeq: 2 });
  expect((await list(other.token))[0].unread).toBe(2);
  expect((await list())[0].unread).toBe(0);
  expect(observer.messages.some(m => m.type === "read")).toBe(false);
  await request(second.token, "DELETE", "/devices/" + guest.device.id);
  await until(() => first.closed);
  expect((await people()).find((p: any) => p.id === guest.user.id).online).toBe(true);
  next.ws.close();
  await until(() => observer.messages.some(m => m.type === "presence" && !m.online));
  expect(observer.messages.filter(m => m.type === "presence").map(m => m.online)).toEqual([true, false]);
});

test("removal during send closes every A stream but leaves B and the owner live", async () => {
  const guest = await joinGuest();
  const b = (await api("POST", "/workspaces", { name: "Also joined" })).body.id;
  const i = (await api("POST", "/workspaces/" + b + "/invites", {})).body;
  expect((await request(guest.token, "POST", "/me/join", { invite: i.secret })).status).toBe(201);
  const a = watch(guest.token), other = watch(guest.token, b), observer = watch(owner.token);
  await until(() => a.messages.length && other.messages.length && observer.messages.length);
  const path = channelPath((await list())[0].id);
  let writer: ReadableStreamDefaultController<Uint8Array>;
  const pending = fetch(new URL(path + "/messages", service.url), {
    method: "POST", headers: { Authorization: "Bearer " + guest.token },
    body: new ReadableStream({ start(controller) {
      writer = controller;
      controller.enqueue(new TextEncoder().encode('{"text":'));
    } }),
  });
  await Bun.sleep(20);
  await api("DELETE", wp("/members/" + guest.user.id));
  await until(() => a.closed);
  writer!.enqueue(new TextEncoder().encode('"too late"}'));
  writer!.close();
  expect((await pending).status).toBe(404);
  expect((await request(guest.token, "GET", path + "/messages")).status).toBe(404);
  expect((await request(guest.token, "POST", path + "/read", { seq: 1 })).status).toBe(404);
  expect((await api("POST", path + "/messages", { text: "still here" })).body.seq).toBe(1);
  const bp = channelPath((await list(owner.token, b))[0].id, b);
  expect((await request(guest.token, "POST", bp + "/messages", { text: "in B" })).status).toBe(201);
  await until(() => other.messages.some(m => m.message?.text === "in B") &&
    observer.messages.some(m => m.message?.text === "still here"));
  expect(other.messages.some(m => m.message?.text === "still here")).toBe(false);
  expect(a.code).toBe(4001);
});

test("reconnect with concurrent sends and overlapping live and paged history orders each message once", async () => {
  const { Timeline } = await import("../collaboration/web/timeline.js");
  const guest = await joinGuest();
  const path = channelPath((await list())[0].id) + "/messages";
  const timeline = new Timeline();
  const first = watch(guest.token);
  await until(() => first.messages.length);
  await api("POST", path, { text: "one" });
  await until(() => first.messages.some(m => m.message));
  timeline.add(first.messages.filter(m => m.message).map(m => m.message));
  first.ws.close();
  await until(() => first.closed);
  await Promise.all(Array.from({ length: 55 }, (_, n) => api("POST", path, { text: "missed " + n })));
  const live = watch(guest.token);
  await until(() => live.messages.length);
  const page = (await request(guest.token, "GET", path + "?after=1")).body;
  expect(page.messages).toHaveLength(50);
  expect(page.more).toBe(true);
  const sent = await Promise.all([owner, guest].map(user => request(user.token, "POST", path, { text: "same" })));
  await until(() => live.messages.filter(m => m.message).length === 2);
  timeline.add(live.messages.filter(m => m.message).map(m => m.message));
  timeline.add([sent[1].body]);
  expect(timeline.messages).toHaveLength(1);
  timeline.add(page.messages);
  const rest = (await request(guest.token, "GET", path + "?after=" + timeline.messages.length)).body;
  expect(rest.more).toBe(false);
  timeline.add(rest.messages);
  expect(timeline.messages.map((m: any) => m.seq)).toEqual(Array.from({ length: 58 }, (_, n) => n + 1));
  expect(new Set(timeline.messages.slice(1, 56).map((m: any) => m.text)).size).toBe(55);
  expect(timeline.pending.size).toBe(0);
});

test("browser tickets are single use, bound to the workspace and checked again on upgrade", async () => {
  const guest = await joinGuest();
  const ticket = async () => (await request(guest.token, "POST", wp("/events"), {})).body.ticket;
  const open = (key: string, id = workspace) => {
    const url = new URL("/workspaces/" + id + "/events?ticket=" + key, service.url);
    url.protocol = "ws:";
    const ws = new WebSocket(url);
    sockets.push(ws);
    const result = { ready: false, closed: false };
    ws.onmessage = e => { if (JSON.parse(String(e.data)).type === "ready") result.ready = true; };
    ws.onerror = () => {};
    ws.onclose = () => { result.closed = true; };
    return result;
  };
  const key = await ticket();
  expect(key).toBeString();
  const a = open(key);
  await until(() => a.ready);
  const replay = open(key);
  const b = (await api("POST", "/workspaces", { name: "B" })).body;
  const wrong = open(await ticket(), b.id);
  await until(() => wrong.closed && replay.closed);
  expect(wrong.ready || replay.ready).toBe(false);
  const stale = await ticket();
  await api("DELETE", wp("/members/" + guest.user.id));
  const removed = open(stale);
  await until(() => a.closed && removed.closed);
  expect(removed.ready).toBe(false);
});

async function publisher(token = owner.token, path = "/publisher") {
  const url = new URL(path, service.url);
  url.protocol = "ws:";
  const ws = new WebSocket(url, { headers: { Authorization: "Bearer " + token } });
  sockets.push(ws);
  const frames: any[] = [];
  ws.onmessage = e => frames.push(JSON.parse(String(e.data)));
  ws.onerror = () => {};
  await until(() => frames.length || ws.readyState === WebSocket.CLOSED);
  expect(frames[0]?.sessionId).toBeString();
  return { ws, frames, sessionId: frames[0].sessionId,
    emit: (shareId: string, result: string) => ws.send(JSON.stringify({ shareId, result })) };
}
async function sharing() {
  const guest = await joinGuest();
  const viewer = watch(guest.token);
  const other = (await api("POST", "/workspaces", { name: "Private" })).body;
  const channel = (await api("GET", wp("/channels"))).body.channels[0].id;
  const base = wp("/channels/" + channel);
  const path = base + "/shares";
  const pub = await publisher();
  const privateTask = await publisher();
  pub.emit("", "failed");
  const start = await api("POST", path, { sessionId: pub.sessionId });
  expect(start.status).toBe(201);
  const id = start.body.id;
  await until(() => pub.frames.some(f => f.shareId === id) && viewer.messages.some(m => m.type === "shares"));
  return { guest, viewer, other, path, base, pub, privateTask, id, link: path + "/" + id };
}

test("Watch only shares new structured results from the selected publisher, scoped to one channel", async () => {
  const { guest, viewer, other, path, base, pub, privateTask, id, link } = await sharing();
  const get = (p: string) => request(guest.token, "GET", p);
  expect((await get("/sessions")).body.sessions).toEqual([]);
  expect((await get(path + "/" + privateTask.sessionId)).status).toBe(404);
  expect((await get(link.replace(workspace, other.id))).status).toBe(404);
  const second = (await api("POST", wp("/channels"), { name: "other" })).body;
  expect((await get(wp("/channels/" + second.id + "/shares/" + id))).status).toBe(404);
  expect((await request(guest.token, "POST", path, { sessionId: privateTask.sessionId })).status).toBe(404);
  expect((await request(guest.token, "DELETE", link)).status).toBe(404);
  for (const action of ["input", "approve", "shell", "files"])
    expect((await request(guest.token, "POST", link + "/" + action, {})).status).toBe(404);
  privateTask.emit(id, "failed");
  pub.emit(id, "/home/private/secret");
  pub.emit(id, "running");
  pub.emit(id, "passed");
  await until(() => viewer.messages.filter(m => m.type === "shares").length >= 3);
  const snapshot = (await get(link)).body;
  expect(snapshot.results).toEqual([{ seq: 1, result: "running" }, { seq: 2, result: "passed" }]);
  expect(JSON.stringify([viewer.messages, snapshot, (await get(path)).body])).not.toContain(privateTask.sessionId);
  expect(JSON.stringify(viewer.messages)).not.toContain("passed");
  expect((await get(base + "/messages")).body.messages).toEqual([]);
  expect((await api("DELETE", link)).status).toBe(200);
  pub.emit(id, "failed");
  expect((await get(link)).status).toBe(404);
  expect((await request(guest.token, "POST", base + "/messages", { text: "still here" })).status).toBe(201);
  const again = await api("POST", path, { sessionId: pub.sessionId });
  expect(again.body.id).not.toBe(id);
  pub.emit(id, "failed");
  expect((await get(path + "/" + again.body.id)).body.results).toEqual([]);
});

for (const reason of ["member removal", "viewer device", "publisher device", "publisher disconnect", "restart"]) {
  test("Watch ends access on " + reason, async () => {
    const { guest, viewer, pub, id, link } = await sharing();
    const second = (await request(guest.token, "POST", "/devices", { name: "phone" })).body;
    if (reason === "member removal") await api("DELETE", wp("/members/" + guest.user.id));
    if (reason === "viewer device") await request(second.token, "DELETE", "/devices/" + guest.device.id);
    if (reason === "publisher device") await api("DELETE", "/devices/" + owner.device.id);
    if (reason === "publisher disconnect") pub.ws.close();
    if (reason === "restart") {
      await service.stop(true);
      service = serveCollaboration(store, 0);
    }
    const removed = reason === "member removal" || reason === "viewer device";
    if (removed) {
      await until(() => viewer.closed);
      pub.emit(id, "passed");
      const reconnect = watch(guest.token);
      await until(() => reconnect.closed);
      expect(reconnect.messages).toEqual([]);
      expect((await api("GET", link)).status).toBe(200);
    } else if (reason !== "restart") {
      await until(() => viewer.messages.some(m => m.ended === id));
      expect(viewer.closed).toBe(false);
    }
    expect((await request(guest.token, "GET", link)).status).toBe(reason === "viewer device" ? 401 : 404);
    expect((await request(second.token, "GET", link)).status).toBe(reason === "viewer device" ? 200 : 404);
  });
}

test("Test control binds approval to a request, device and share, with one-use claims and immediate revocation", async () => {
  const { guest, link, pub, privateTask, id } = await sharing();
  const phone = (await request(guest.token, "POST", "/devices", { name: "phone" })).body;
  const act = (token: string, action: string, requestId?: string) =>
    request(token, "POST", link + "/control", { action, requestId });
  const ask = async () => {
    const res = await act(guest.token, "request");
    expect(res.status).toBe(200);
    return res.body.requestId;
  };
  const first = await ask();
  expect((await act(guest.token, "allow", first)).status).toBe(404);
  expect((await act(guest.token, "rerun", first)).status).toBe(404);
  expect((await act(owner.token, "deny", first)).status).toBe(200);
  expect((await act(guest.token, "rerun", first)).status).toBe(404);
  const next = await ask();
  expect((await act(owner.token, "allow", first)).status).toBe(404);
  expect((await act(owner.token, "allow", next)).status).toBe(200);
  expect((await act(phone.token, "rerun", next)).status).toBe(404);
  expect((await act(guest.token, "shell", next)).status).toBe(404);
  expect((await act(guest.token, "rerun", next)).status).toBe(200);
  await until(() => pub.frames.some(f => f.offer));
  const claim = JSON.stringify({ shareId: id, claim: pub.frames.at(-1).offer });
  privateTask.ws.send(claim);
  pub.ws.send(claim);
  pub.ws.send(claim);
  await until(() => pub.frames.some(f => f.execute));
  expect((await act(guest.token, "rerun", next)).status).toBe(200);
  await until(() => pub.frames.filter(f => f.offer).length === 2);
  const stale = JSON.stringify({ shareId: id, claim: pub.frames.at(-1).offer });
  expect((await act(owner.token, "revoke", next)).status).toBe(200);
  pub.ws.send(stale);
  expect((await act(guest.token, "rerun", next)).status).toBe(404);
  const last = await ask();
  await act(owner.token, "allow", last);
  await request(phone.token, "DELETE", "/devices/" + guest.device.id);
  await until(() => pub.frames.some(f => f.cancel === last));
  expect(pub.frames.filter(f => f.execute)).toHaveLength(1);
  expect(privateTask.frames.some(f => f.execute)).toBe(false);
});

test("Expired test control cannot trigger a rerun", async () => {
  const { guest, link } = await sharing();
  const path = link + "/control";
  const { requestId } = (await request(guest.token, "POST", path, { action: "request" })).body;
  const grant = await api("POST", path, { action: "allow", requestId });
  expect(grant.status).toBe(200);
  await Bun.sleep(15050);
  expect((await request(guest.token, "POST", path, { action: "rerun", requestId })).status).toBe(404);
  expect((await request(guest.token, "GET", link)).body.control.status).toBe("expired");
}, 20000);

test("two-source Watch gives the forwarder only one publication and retires its binding on replacement", async () => {
  const guest = await joinGuest();
  const viewer = watch(guest.token);
  const channel = (await api("GET", wp("/channels"))).body.channels[0];
  const path = wp("/channels/" + channel.id + "/shares");
  const root = mkdtempSync("/tmp/blive-");
  const marker = "private-" + crypto.randomUUID().slice(0, 12);
  const socket = join(root, "daemon/blimpd.sock");
  const env = {
    HOME: root, SHELL: "/bin/sh", PATH: process.env.PATH!, ZMX_DIR: join(root, "zmx"),
    BLIMPD_SOCKET: socket, CODEX_HOME: join(root, "codex"), CLAUDE_CONFIG_DIR: join(root, "claude"),
    ANTIGRAVITY_APP_DATA_DIR: join(root, "agy"),
  };
  const status = join(root, "daemon/status");
  mkdirSync(status, { recursive: true });
  mkdirSync(env.ZMX_DIR, { mode: 0o700 });
  const hook = (name: string, state: string) => writeFileSync(join(status, name + ".json"),
    JSON.stringify({ state, at: Date.now(), prompt: marker }));
  const zmx = (...args: string[]) => Bun.spawnSync(["zmx", ...args], {
    env, cwd: root, stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 5000,
  });
  const launchDaemon = () => Bun.spawn([process.execPath, "src/main.ts", "serve"], { env, cwd: process.cwd() });
  let daemon = launchDaemon();
  let selector, pub;
  const forwarded: string[] = [];
  try {
    for (const name of ["flight", marker]) expect(zmx("attach", name, "sh", "-c", "echo " + marker + "; exec cat").exitCode).toBe(0);
    await until(() => existsSync(socket));
    const token = readFileSync(join(root, "daemon/token"), "utf8").trim();
    const rows = async () => (await fetch("http://blimpd/sessions", {
      unix: socket, headers: { Authorization: "Bearer " + token },
    } as any)).json() as Promise<any[]>;
    hook(marker, "waiting");
    hook("flight", "working");
    const initial = await rows();
    expect(initial.map(r => r.name).sort()).toEqual(["flight", marker]);
    const pid = initial.find(r => r.name === "flight").pid;
    const select = async (home: string) => {
      const auth = await api("POST", "/sources", { kind: "live" });
      expect(auth.status).toBe(201);
      return Bun.spawn([process.execPath, "collaboration/live.ts", service.url.origin, home, "flight"],
        { env, stdin: new Blob([JSON.stringify(auth.body)]), stdout: "pipe", stderr: "pipe" });
    };
    // A valid ambient daemon must never substitute for a missing explicit root.
    expect(await (await select(join(root, "missing"))).exited).toBe(1);
    expect((await api("GET", "/sessions")).body.sessions).toEqual([]);
    selector = await select(root);
    pub = Bun.spawn([process.execPath, "collaboration/forward.ts", service.url.origin], {
      env: {}, stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    const relay = pub;
    const pipe = selector.stdout.pipeTo(new WritableStream({
      write(chunk) {
        forwarded.push(new TextDecoder().decode(chunk));
        relay.stdin.write(chunk);
        relay.stdin.flush();
      },
      close() { relay.stdin.end(); },
    }));
    const sources = async () => (await api("GET", "/sessions")).body.sessions;
    await until(async () => (await sources()).length === 1, 4000);
    const [source] = await sources();
    expect(source.kind).toBe("live");
    const start = async () => path + "/" + (await api("POST", path, { sessionId: source.sessionId })).body.id;
    expect(forwarded).toEqual([]);
    const link = await start();
    const snapshot = () => request(guest.token, "GET", link);
    await until(async () => (await snapshot()).body.state === "working");
    const { ticket } = JSON.parse(forwarded.join("").split("\n")[0]);
    expect(ticket).toBeString();
    for (const route of ["/me", "/sessions", "/devices", link])
      expect((await request(ticket, "GET", route)).status).toBe(401);
    expect((await request(ticket, "POST", path.replace("/shares", "/messages"), { text: "no" })).status).toBe(401);
    for (const method of ["GET", "POST"])
      expect((await fetch("http://blimpd/sessions", {
        unix: socket, method, headers: { Authorization: "Bearer " + ticket },
      } as any)).status).toBe(401);
    hook(marker, "done");
    hook("flight", "waiting");
    await until(async () => (await snapshot()).body.state === "waiting");
    hook("flight", "done");
    await until(async () => (await snapshot()).body.state === "done");
    expect((await snapshot()).body.results.map((r: any) => r.result)).toEqual(["working", "waiting", "done"]);
    expect((await request(guest.token, "POST", link + "/control", { action: "request" })).status).toBe(404);
    expect((await api("DELETE", link)).status).toBe(200);
    expect((await rows()).find(r => r.name === "flight").pid).toBe(pid);
    const next = await start();
    await until(async () => (await api("GET", next)).body.state === "done");
    expect(zmx("kill", "flight").exitCode).toBe(0);
    await until(() => !existsSync(join(env.ZMX_DIR, "flight")));
    expect(zmx("attach", "flight", "cat").exitCode).toBe(0);
    await until(async () => !(await sources()).length);
    expect((await rows()).find(r => r.name === "flight").pid).not.toBe(pid);
    expect((await api("GET", next)).status).toBe(404);
    expect((await snapshot()).status).toBe(404);
    await pipe;
    const frames = forwarded.join("").trim().split("\n").map(line => JSON.parse(line));
    expect(frames.filter(f => f.ticket)).toHaveLength(2);
    for (const frame of frames) expect(Object.keys(frame).sort()).toEqual(
      frame.ticket ? ["ticket"] : ["mac", "result", "seq"]);
    const logs = await Promise.all([selector.stderr, pub.stdout, pub.stderr].map(stream => new Response(stream).text()));
    const observed = JSON.stringify([source, viewer.messages, logs,
      (await api("GET", path.replace("/shares", "/messages"))).body]);
    for (const secret of [marker, root, token, owner.token, "flight"])
      expect(observed + JSON.stringify(frames)).not.toContain(secret);
    expect(observed).not.toContain(ticket);

    // A restarted daemon cannot inherit the selection, even with the same zmx process and token.
    selector = await select(root);
    await until(async () => (await sources()).length === 1);
    const [fresh] = await sources();
    const pending = (await api("POST", path, { sessionId: fresh.sessionId })).body.id;
    const first = await selector.stdout.getReader().read();
    const unused = JSON.parse(new TextDecoder().decode(first.value).split("\n")[0]).ticket;
    daemon.kill();
    await daemon.exited;
    daemon = launchDaemon();
    await until(async () => !(await sources()).length, 4000);
    await until(async () => { try { return (await rows()).length === 2; } catch { return false; } });
    expect((await api("GET", path + "/" + pending)).status).toBe(404);
    expect((await request(unused, "GET", "/forward")).status).toBe(404);
  } finally {
    selector?.kill();
    pub?.kill();
    daemon.kill();
    await Promise.all([daemon.exited, selector?.exited, pub?.exited]);
    for (const name of ["flight", marker]) zmx("kill", name);
    rmSync(root, { recursive: true, force: true });
  }
}, 20000);

async function forward(ticket: string) {
  const url = new URL("/forward", service.url);
  url.protocol = "ws:";
  const ws = new WebSocket(url, { headers: { Authorization: "Bearer " + ticket } });
  sockets.push(ws);
  ws.onerror = () => {};
  await until(() => ws.readyState === WebSocket.OPEN);
  return ws;
}

test("only the approving device's one-use grant accepts ordered states from the selected source", async () => {
  const guest = await joinGuest();
  const second = (await api("POST", "/devices", { name: "Another device" })).body;
  const channel = (await api("GET", wp("/channels"))).body.channels[0];
  const path = wp("/channels/" + channel.id + "/shares");
  for (const kind of ["live", "fixture"]) {
    expect((await request(guest.token, "POST", "/sources", { kind })).status).toBe(404);
    expect((await api("GET", "/publisher/" + kind)).status).toBe(404);
    const pairing = (await api("POST", "/sources", { kind })).body.ticket;
    const pub = await publisher(pairing, "/source");
    expect((await request(pairing, "GET", "/source")).status).toBe(404);
    expect((await request(pairing, "GET", "/me")).status).toBe(401);
    const binding = { sessionId: pub.sessionId };
    for (const user of [second, guest]) {
      expect((await request(user.token, "GET", "/sessions")).body.sessions).toEqual([]);
      expect((await request(user.token, "POST", path, binding)).status).toBe(404);
    }
    const { id } = (await api("POST", path, binding)).body;
    const link = path + "/" + id;
    expect((await request(second.token, "DELETE", link)).status).toBe(404);
    for (const action of ["request", "allow", "rerun", "approve", "input"])
      expect((await request(guest.token, "POST", link + "/control", { action })).status).toBe(404);
    await until(() => pub.frames.length === 2);
    const { ticket, key } = pub.frames[1];
    for (const route of ["/publisher", "/publisher/live", "/sessions"])
      expect((await request(ticket, "GET", route)).status).toBe(401);
    expect((await request(ticket, "GET", "/source")).status).toBe(404);
    expect((await request(ticket, "POST", "/sources", { kind: "live" })).status).toBe(401);
    expect((await request(ticket, "POST", link + "/control", { action: "rerun" })).status).toBe(401);
    const other = (await api("POST", wp("/channels"), { name: "other-" + kind })).body;
    const elsewhere = wp("/channels/" + other.id + "/shares");
    const privateSpace = (await api("POST", "/workspaces", { name: "private" })).body;
    const privatePath = "/workspaces/" + privateSpace.id + "/channels";
    const privateChannel = (await api("GET", privatePath)).body.channels[0];
    const cross = privatePath + "/" + privateChannel.id + "/shares";
    expect((await api("POST", cross, binding)).status).toBe(409);
    expect((await request(ticket, "POST", cross, binding)).status).toBe(401);
    expect((await api("GET", cross + "/" + id)).status).toBe(404);
    expect((await api("POST", elsewhere, binding)).status).toBe(409);
    expect((await request(ticket, "POST", elsewhere, binding)).status).toBe(401);
    const socket = await forward(ticket);
    expect((await request(ticket, "GET", "/forward")).status).toBe(404);
    const signed = (result: string, seq = 1) => ({ result, seq, mac: signStatus(key, seq, result) });
    for (const frame of [signed("passed"), signed("working", 2), { ...signed("working"), result: "waiting" },
      { ...signed("done"), channelId: other.id }, { ...signed("working"), kind: "sample" },
      signed("working"), signed("working"), signed("waiting", 2)]) socket.send(JSON.stringify(frame));
    await until(async () => (await api("GET", link)).body.results.length === 2);
    expect((await api("GET", link)).body.results).toEqual([{ seq: 1, result: "working" }, { seq: 2, result: "waiting" }]);
    expect((await api("GET", elsewhere)).body.shares).toEqual([]);
    expect((await api("DELETE", link)).status).toBe(200);
    await until(() => socket.readyState === WebSocket.CLOSED);
    const next = (await api("POST", elsewhere, binding)).body.id;
    await until(() => pub.frames.length === 4);
    const grant = pub.frames[3];
    const nextSocket = await forward(grant.ticket);
    nextSocket.send(JSON.stringify(signed("working")));
    nextSocket.send(JSON.stringify({ result: "done", seq: 1, mac: signStatus(grant.key, 1, "done") }));
    const nextLink = elsewhere + "/" + next;
    await until(async () => (await api("GET", nextLink)).body.results.length);
    expect((await api("GET", nextLink)).body.results).toEqual([{ seq: 1, result: "done" }]);
    expect((await api("GET", link)).status).toBe(404);
    nextSocket.close();
    await until(async () => (await api("GET", nextLink)).status === 404);
    pub.ws.close();
    await until(() => pub.ws.readyState === WebSocket.CLOSED);
  }
});

for (const reason of ["stop", "revocation", "restart"]) {
  test("unused publication and stale links cannot survive " + reason, async () => {
    const guest = await joinGuest();
    const channel = (await api("GET", wp("/channels"))).body.channels[0];
    const path = wp("/channels/" + channel.id + "/shares");
    const pairing = (await api("POST", "/sources", { kind: "fixture" })).body.ticket;
    const pub = await publisher(pairing, "/source");
    const { id } = (await api("POST", path, { sessionId: pub.sessionId })).body;
    await until(() => pub.frames.length === 2);
    const link = path + "/" + id;
    if (reason === "stop") await api("DELETE", link);
    if (reason === "revocation") await api("DELETE", "/devices/" + owner.device.id);
    if (reason === "restart") {
      await service.stop(true);
      service = serveCollaboration(store, 0);
    }
    expect((await request(pub.frames[1].ticket, "GET", "/forward")).status).toBe(404);
    expect((await request(guest.token, "GET", link)).status).toBe(404);
  });
}

test("pairing and unclaimed forwarding tickets expire even before timer cleanup", async () => {
  const pair = async () => (await api("POST", "/sources", { kind: "fixture" })).body.ticket;
  const stale = await pair();
  const pub = await publisher(await pair(), "/source");
  const channel = (await api("GET", wp("/channels"))).body.channels[0];
  await api("POST", wp("/channels/" + channel.id + "/shares"), { sessionId: pub.sessionId });
  await until(() => pub.frames.length === 2);
  const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 31000);
  try {
    expect((await request(stale, "GET", "/source")).status).toBe(404);
    expect((await request(pub.frames[1].ticket, "GET", "/forward")).status).toBe(404);
  } finally { clock.mockRestore(); }
});

async function pilotMode() {
  await service.stop(true);
  service = serveCollaboration(store, 0, true);
}

test("Dev enrollment survives restart for two namesakes and revocation stays scoped", async () => {
  await pilotMode();
  const code = store.enroll(owner.user.id);
  const first = await request("", "POST", "/devices/redeem", { code });
  expect(first.status).toBe(201);
  expect((await request("", "POST", "/devices/redeem", { code })).status).toBe(400);
  const second = (await request("", "POST", "/invites/redeem",
    { name: owner.user.name, invite: (await invite()).secret })).body;
  expect(first.body.token).not.toBe(second.token);
  expect(first.body.user.id).not.toBe(second.user.id);
  const expired = store.enroll(second.user.id);
  const now = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(now + 601000);
  try {
    expect((await request("", "POST", "/devices/redeem", { code: expired })).status).toBe(400);
  } finally { clock.mockRestore(); }
  await service.stop(true);
  store.close();
  store = new Store(dir);
  service = serveCollaboration(store, 0);
  for (const profile of [first.body, second]) {
    const me = (await request(profile.token, "GET", "/me")).body;
    expect(me.user).toEqual(profile.user);
    expect(me.device.id).toBe(profile.device.id);
  }
  expect((await api("DELETE", "/devices/" + first.body.device.id)).status).toBe(200);
  expect((await request(first.body.token, "GET", "/me")).status).toBe(401);
  expect((await request(second.token, "GET", "/me")).status).toBe(200);
});

test("Dev pairing binds a member to their own device and rejects an account mismatch", async () => {
  await pilotMode();
  const guest = await joinGuest();
  const pair = async () => (await request(guest.token, "POST", "/pair", {})).body.code;
  const wrong = await pair();
  expect((await request("", "POST", "/pair/claim", { code: wrong, userId: owner.user.id, kind: "live" })).status).toBe(404);
  const other = store.bindDeveloper(owner.user.id);
  expect((await request("", "POST", "/pair/claim",
    { code: await pair(), userId: guest.user.id, key: other.key, kind: "fixture" })).status).toBe(404);
  const claim = { code: await pair(), ...store.bindDeveloper(guest.user.id), kind: "fixture" };
  const result = await request("", "POST", "/pair/claim", claim);
  expect(result.status).toBe(201);
  expect((await request("", "POST", "/pair/claim", claim)).status).toBe(404);
  const pub = await publisher(result.body.ticket, "/source");
  const binding = { sessionId: pub.sessionId };
  const channel = (await api("GET", wp("/channels"))).body.channels[0];
  const path = wp("/channels/" + channel.id + "/shares");
  expect((await api("GET", "/sessions")).body.sessions).toEqual([]);
  expect((await api("POST", path, binding)).status).toBe(404);
  expect((await request(guest.token, "POST", path, binding)).status).toBe(201);
  expect((await request(guest.token, "POST", path, binding)).status).toBe(409);
  await api("DELETE", wp("/members/" + guest.user.id));
  expect((await api("GET", path)).body.shares).toEqual([]);
});

test("Dev allows the local macOS client only and disables legacy publishing", async () => {
  await pilotMode();
  for (const origin of ["tauri://localhost", "https://example.org", "null"]) {
    for (const method of ["OPTIONS", "GET"]) {
      const response = await fetch(new URL("/me", service.url), { method, headers: { Origin: origin } });
      expect(response.headers.get("access-control-allow-origin")).toBe(origin === "tauri://localhost" ? origin : null);
      if (method === "GET") expect(response.status).toBe(401);
    }
  }
  expect((await api("POST", "/sources", { kind: "live" })).status).toBe(404);
  expect((await api("GET", "/publisher")).status).toBe(404);
  const binding = store.bindDeveloper(owner.user.id);
  const code = (await api("POST", "/pair", {})).body.code;
  const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 121000);
  try {
    expect((await request("", "POST", "/pair/claim", { ...binding, code, kind: "live" })).status).toBe(404);
  } finally { clock.mockRestore(); }
});

test("only the paired source can send opted-in messages, scoped to one active share", async () => {
  const guest = await joinGuest();
  const channel = (await api("GET", wp("/channels"))).body.channels[0];
  const path = wp("/channels/" + channel.id + "/shares");
  const ticket = (await api("POST", "/sources", { kind: "live" })).body.ticket;
  const pub = await publisher(ticket, "/source");
  const start = async (conversation: boolean) => {
    const body = { sessionId: pub.sessionId, conversation };
    const { id } = (await api("POST", path, body)).body;
    await until(() => pub.frames.some(f => f.shareId === id));
    const grant = pub.frames.find(f => f.shareId === id);
    expect(!!grant.conversation).toBe(conversation);
    return { id, pipe: await forward(grant.ticket), link: path + "/" + id };
  };
  const first = await start(false);
  const prompt = { shareId: first.id, role: "prompt", text: "private" };
  pub.ws.send(JSON.stringify(prompt));
  await Bun.sleep(30);
  expect((await request(guest.token, "GET", first.link)).body.messages).toBeUndefined();
  await api("DELETE", first.link);
  const live = await start(true);
  const message = { ...prompt, shareId: live.id };
  live.pipe.send(JSON.stringify(message));
  for (const data of [prompt, { ...message, role: "tool" }, { ...message, cwd: "/" },
      { ...message, text: "x".repeat(17000) }, { ...message, text: "<b>Try this</b>" },
      { ...message, role: "reply", text: "All done" }]) pub.ws.send(JSON.stringify(data));
  const watch = async () => (await request(guest.token, "GET", live.link)).body;
  await until(async () => (await watch()).messages?.length >= 2);
  expect((await watch()).messages).toEqual([{ role: "prompt", text: "<b>Try this</b>" }, { role: "reply", text: "All done" }]);
  expect(JSON.stringify((await request(guest.token, "GET", path)).body)).not.toContain("All done");
  await api("DELETE", live.link);
  expect((await request(guest.token, "GET", live.link)).status).toBe(404);
  const next = await start(true);
  pub.ws.send(JSON.stringify(message));
  await Bun.sleep(30);
  expect((await api("GET", next.link)).body.messages).toEqual([]);
  pub.ws.close();
});

test("channel and direct grants compose, with no sibling or event leaks", async () => {
  await api("POST", channelPath((await list())[0].id) + "/visibility", { visibility: "private" });
  const a = await joinGuest(), b = await joinGuest(), c = await joinGuest();
  const outside = watch(c.token), direct = watch(b.token);
  await until(() => outside.messages.length && direct.messages.length);
  expect(await list(a.token)).toEqual([]);
  const channel = (await api("POST", wp("/channels"), { name: "design" })).body.id;
  const path = channelPath(channel);
  const grant = (path: string, who: any, method = "POST") => api(method, path + "/participants/" + who.user.id, method === "POST" ? {} : undefined);
  const sessions = async (who: any) => (await request(who.token, "GET", wp("/threads"))).body.threads;
  const start = () => api("POST", wp("/threads"), { channel });
  const first = (await start()).body;
  const thread = wp("/threads/" + first.id);
  expect(first.id).toBeString();
  expect((await api("POST", path + "/messages", { text: "secret post", mentions: [a.user.id] })).status).toBe(400);
  expect((await api("POST", path + "/messages", { text: "secret post" })).status).toBe(201);
  expect((await grant(path, a)).status).toBe(200);
  expect((await request(a.token, "GET", path + "/messages")).body.messages[0].text).toBe("secret post");
  expect((await sessions(a))[0].messages).toEqual([]);
  const sibling = (await start()).body.id;
  expect(await sessions(a)).toHaveLength(2);
  for (const scope of [path, thread])
    expect((await request(a.token, "POST", scope + "/participants/" + b.user.id, {})).status).toBe(403);
  expect((await api("POST", thread, { version: first.version, role: "comment", text: "stale" })).status).toBe(409);
  const comment = async (who: any, mentions: string[] = []) => request(who.token, "POST", thread,
    { role: "comment", version: (await sessions(who)).find((t: any) => t.id === first.id).version, mentions, text: "visible" });
  expect((await comment(owner, [b.user.id])).status).toBe(409);
  const version = (await sessions(a))[0].version;
  for (const role of ["assistant", "user", "tool"])
    expect((await request(a.token, "POST", thread, { role, version, text: "forged" })).status).toBe(403);
  expect((await api("POST", thread, { role: "comment", version, text: "old UI", mentions: [b.user.id],
    grant: [b.user.id] })).status).toBe(403);
  expect(await sessions(b)).toEqual([]);
  expect((await comment(a)).status).toBe(200);
  await grant(thread, b);
  await until(() => direct.messages.some(m => m.type === "threads"));
  const [only] = await sessions(b);
  expect(only.channel).toBeUndefined();
  expect(only.messages[0].text).toBe("visible");
  expect(only.direct).toEqual([b.user.id]);
  expect(only.inherited.sort()).toEqual([a.user.id, owner.user.id].sort());
  expect(await list(b.token)).toEqual([]);
  for (const action of ["messages", "shares", "read"])
    expect((await request(b.token, action === "read" ? "POST" : "GET", path + "/" + action, action === "read" ? {seq:1} : undefined)).status).toBe(404);
  expect((await comment(b, [a.user.id])).status).toBe(200);
  await grant(thread, a);
  expect((await sessions(a))[0].people).toHaveLength(3);
  await grant(thread, a, "DELETE");
  expect(await sessions(a)).toHaveLength(2);
  await grant(thread, a);
  await grant(path, a, "DELETE");
  expect(await list(a.token)).toEqual([]);
  expect(await sessions(a)).toHaveLength(1);
  expect((await request(a.token, "POST", path + "/messages", {text:"stale"})).status).toBe(404);
  await grant(thread, a, "DELETE");
  await grant(thread, b, "DELETE");
  expect(await sessions(a)).toEqual([]);
  expect(await sessions(b)).toEqual([]);
  expect(await sessions(c)).toEqual([]);
  expect((await sessions(owner))[0].messages).toHaveLength(2);
  await api("POST", path + "/messages", { text: "another secret" });
  await Bun.sleep(20);
  expect(outside.messages.every(m => ["ready", "presence"].includes(m.type))).toBe(true);
  for (const value of [channel, sibling, "design", "secret"])
    expect(JSON.stringify([only, direct.messages])).not.toContain(value);
  await grant(path, a);
  await grant(thread, a);
  await api("DELETE", wp("/members/" + a.user.id));
  await request(a.token, "POST", "/me/join", { invite: (await invite()).secret });
  await restart();
  expect(await list(a.token)).toEqual([]);
  expect(await sessions(a)).toEqual([]);
  expect((await sessions(owner))[0].messages).toHaveLength(2);
});

test("creator removal keeps channel history and the old pilot loses access immediately", async () => {
  const guest = await joinGuest();
  const channel = (await list())[0].id;
  const path = channelPath(channel);
  await api("POST", path + "/visibility", { visibility: "private" });
  await api("POST", path + "/participants/" + guest.user.id, {});
  const viewer = watch(guest.token);
  await until(() => viewer.messages.length);
  const pub = await publisher();
  const live = await api("POST", path + "/shares", { sessionId: pub.sessionId });
  expect(live.status).toBe(201);
  await until(() => viewer.messages.some(m => m.type === "shares"));
  const created = await request(guest.token, "POST", wp("/threads"), { channel });
  const thread = wp("/threads/" + created.body.id);
  const body = { version: 1, text: "retained", role: "comment" };
  expect((await request(guest.token, "POST", thread, body)).status).toBe(200);
  await api("DELETE", path + "/participants/" + guest.user.id);
  expect((await request(guest.token, "POST", thread, body)).status).toBe(404);
  expect((await request(guest.token, "POST", thread + "/read", { seq: 1 })).status).toBe(404);
  expect((await request(guest.token, "GET", path + "/shares/" + live.body.id)).status).toBe(404);
  await api("DELETE", path + "/shares/" + live.body.id);
  await Bun.sleep(20);
  expect(viewer.messages.filter(m => m.type === "shares")).toHaveLength(1);
  await api("DELETE", wp("/members/" + guest.user.id));
  await restart();
  expect((await api("GET", wp("/threads"))).body.threads[0].messages[0].text).toBe("retained");
});

test("Phase 6 migration preserves restricted history, never backfills again", async () => {
  const a = await joinGuest(), b = await joinGuest();
  const channel = (await list())[0].id;
  const db = new Database(join(dir, "collaboration.sqlite"));
  resetSchema(db);
  db.run("insert into threads values ('old',?,?,?,'private',2)", [workspace, channel, owner.user.id]);
  for (const [id, floor] of [[owner.user.id, 1], [a.user.id, 2]])
    db.run("insert into audience values ('old',?,?,?,?)", [workspace,id,floor,floor-1]);
  for (const seq of [1,2]) db.run("insert into thread_messages values ('old',?,?,'comment',?,'[]',123)", [seq,owner.user.id,'row'+seq]);
  db.close();
  await restart();
  const threads = async (who: any) => (await request(who.token, "GET", wp("/threads"))).body.threads;
  expect(await list(b.token)).toHaveLength(1);
  await api("DELETE", channelPath(channel) + "/participants/" + a.user.id);
  await restart();
  expect(await list(a.token)).toEqual([]);
  expect(await threads(b)).toEqual([]);
  const [old] = await threads(a);
  expect(old.channel).toBeUndefined();
  expect(old.messages.map((m:any) => m.text)).toEqual(["row2"]);
  expect(old.seen).toBe(1);
  expect((await threads(owner))[0].messages).toHaveLength(2);
  expect(JSON.stringify(old)).not.toContain("private");
  let context = "";
  store.turn(store.authenticate(owner.token), workspace, "old", {
    model: "codex", requestId: crypto.randomUUID(), version: old.version, text: "check",
  }, () => async input => { context = input; return "answer"; }, () => {});
  expect(context).toContain("row2");
  expect(context).not.toContain("row1");
  await Bun.sleep(5);
  await api("POST", wp("/threads/old/participants/" + b.user.id), {});
  expect((await threads(b))[0].messages).toEqual([]);
  await restart();
  expect((await threads(b))[0].messages).toEqual([]);
});

test("public visibility follows membership, preserves explicit grants and invalidates late answers", async () => {
  const a = await joinGuest();
  const events = watch(a.token);
  await until(() => events.messages.length);
  expect((await list(a.token))[0].visibility).toBe("public");
  const { id } = (await api("POST", wp("/channels"), { name: "launch", visibility: "private" })).body;
  const path = channelPath(id);
  const set = (visibility: string) => api("POST", path + "/visibility", { visibility });
  await api("POST", path + "/participants/" + a.user.id, {});
  await api("POST", path + "/messages", { text: "backlog" });
  const thread = (await api("POST", wp("/threads"), { channel: id })).body.id;
  expect((await set("other")).status).toBe(400);
  expect((await request(a.token, "POST", path + "/visibility", {visibility:"public"})).status).toBe(403);
  expect((await set("public")).status).toBe(200);
  const b = await joinGuest();
  const client = (method: string, url: string, body?: object) => request(b.token, method, url, body);
  const sessions = async () => (await client("GET", wp("/threads"))).body.threads;
  expect((await list(b.token))[1].retained).toBeUndefined();
  expect((await list())[1].retained.sort()).toEqual([owner.user.id, a.user.id].sort());
  expect((await list(b.token))[1].unread).toBe(1);
  expect((await client("GET", path + "/messages")).body.messages[0].text).toBe("backlog");
  expect((await client("POST", path + "/messages", {text:"hello",mentions:[a.user.id]})).status).toBe(201);
  expect((await api("DELETE", path + "/participants/" + b.user.id)).status).toBe(409);
  const later = (await api("POST", wp("/channels"), { name: "design", visibility: "public" })).body;
  await until(() => events.messages.some(m => m.type === "channel" && m.channel.id === later.id));
  expect((await list(b.token))[2].id).toBe(later.id);
  await api("POST", wp("/threads"), { channel: id });
  expect(await sessions()).toHaveLength(2);
  await api("POST", wp("/threads/" + thread + "/participants/" + b.user.id), {});
  const socket = watch(b.token);
  await until(() => socket.messages.length);
  let finish!: (value: string) => void;
  const ask = async () => store.turn(store.authenticate(owner.token), workspace, thread, {
    version: (await sessions())[0].version, requestId: crypto.randomUUID(), text: "hello", model: "codex",
  }, () => () => new Promise<string>(resolve => { finish = resolve; }), () => {});
  await ask();
  const c = await joinGuest();
  finish("late on join");
  await ask();
  await set("private");
  finish("late on privacy change");
  await api("POST", path + "/messages", { text: "hidden" });
  await until(() => socket.messages.some(m => m.type === "threads"));
  expect(JSON.stringify(socket.messages)).not.toMatch(/hidden|launch/);
  expect((await client("GET", path + "/messages")).status).toBe(404);
  expect(await sessions()).toHaveLength(1);
  expect((await sessions())[0].channel).toBeUndefined();
  expect(JSON.stringify(await sessions())).not.toContain("late on");
  expect((await list(a.token))[1].name).toBe("launch");
  expect((await list(c.token)).map((r:any) => r.name)).toEqual(["general","design"]);
  await restart();
  await api("DELETE", wp("/members/" + a.user.id));
  await request(a.token, "POST", "/me/join", { invite: (await invite()).secret });
  expect((await list(a.token)).map((r:any) => r.name)).toEqual(["general","design"]);
});

test("invitation failures explain the code state without workspace or member details", async () => {
  const redeem = async (invite: string) => (await request("", "POST", "/invites/redeem", { invite, name: "Alex" })).body;
  const used = await invite(), expired = await invite();
  await redeem(used.secret);
  const db = new Database(join(dir, "collaboration.sqlite"));
  db.run("update invitations set expires_at=0 where id=?", [expired.id]);
  db.close();
  expect(await redeem(used.secret)).toEqual({error:"Invitation already redeemed."});
  expect(await redeem(expired.secret)).toEqual({error:"Invitation expired."});
  expect(await redeem("https://elsewhere.invalid")).toEqual({error:"Invalid invitation for this server."});
});

test("two Phase 7 upgrades preserve private general, explicit members and direct-only history", async () => {
  const a = await joinGuest(), b = await joinGuest();
  const channel = (await list())[0].id;
  const path = channelPath(channel);
  await api("POST", path + "/visibility", { visibility: "private" });
  await api("POST", path + "/participants/" + a.user.id, {});
  const t = (await api("POST", wp("/threads"), { channel })).body;
  await api("POST", wp("/threads/" + t.id), { version: 1, role: "comment", text: "original" });
  await api("POST", wp("/threads/" + t.id + "/participants/" + b.user.id), {});
  const db = new Database(join(dir, "collaboration.sqlite"));
  db.run("drop trigger public_join; alter table channel_members drop column explicit; alter table channels drop column visibility");
  db.close();
  for (let i = 0; i < 2; i++) {
    await restart();
    const [general] = await list(a.token);
    expect(general.visibility).toBe("private");
    expect((await list())[0].retained.sort()).toEqual([owner.user.id, a.user.id].sort());
    expect(await list(b.token)).toEqual([]);
    const [only] = (await request(b.token, "GET", wp("/threads"))).body.threads;
    expect(only.channel).toBeUndefined();
    expect(only.messages[0].text).toBe("original");
    expect(only.version).toBe(2);
  }
});

test("pilot membership receipts bind device, owner and workspace at claim time", async () => {
  await service.stop(true);
  service = serveCollaboration(store, 0, true);
  const guest = await joinGuest();
  const issue = async () => (await request(guest.token, "POST", "/account-ticket", { workspace })).body.ticket;
  const claim = (ticket: string, user = guest.user.id, space = workspace) =>
    request(ticket, "POST", "/account-ticket/claim", { owner: user, workspace: space });
  const good = await issue();
  expect((await claim(good)).body).toEqual({ ok: true });
  expect((await claim(good)).status).toBe(403);
  const mismatch = await issue();
  expect((await claim(mismatch, owner.user.id)).status).toBe(403);
  expect((await claim(mismatch)).status).toBe(403);
  expect((await claim(await issue(), guest.user.id, "different")).status).toBe(403);
  const removed = await issue();
  await api("DELETE", wp("/members/" + guest.user.id));
  expect((await claim(removed)).status).toBe(403);
  expect(await issue()).toBeUndefined();
  const current = await api("POST", "/account-ticket", { workspace });
  await api("DELETE", "/devices/" + owner.device.id);
  expect((await claim(current.body.ticket, owner.user.id)).status).toBe(403);
});

test("hosted chat requires a named HTTPS origin and a locally initialized owner", () => {
  for (const address of ["http://house.test", "https://user@house.test", "https://house.test/app",
    "https://house.test?token=x", "https://house.test#fragment"])
    expect(() => instanceConfig("House", address)).toThrow();
  expect(() => instanceConfig(" ", "https://house.test")).toThrow();
  const instance = instanceConfig("House", "https://house.test:8443");
  const empty = new Store(join(dir, "empty"));
  try {
    expect(() => serveCollaboration(empty, 0, false, undefined, { dir, instance })).toThrow("initialize locally first");
  } finally { empty.close(); }
});

test("hosted chat admits only the configured origin and browser surface", async () => {
  await service.stop(true);
  const origin = "https://house.test";
  writeFileSync(join(dir, "index.html"), "<head><title>blimp</title></head><body>");
  service = serveCollaboration(store, 0, false, undefined, { dir, instance: { origin, name: "A & <B>" } });
  store.browserSession(owner.device.id, Date.now() + 60000, "Browser");
  const send = (path: string, method = "GET", from = origin, body = "{}", host = "house.test") =>
    fetch(new URL(path, service.url), { method, headers: { Host: host, Origin: from,
      Cookie: "__Host-blimp=" + owner.token, "X-Blimp-Device": owner.device.id,
      "Content-Type": "application/json" }, body: method === "POST" ? body : undefined });
  const entry = await send("/");
  expect(entry.headers.get("content-security-policy")).toContain("wss://house.test");
  expect(entry.headers.get("content-security-policy")).not.toContain("127.0.0.1");
  expect(await entry.text()).toContain("A &amp; &lt;B&gt;");
  expect((await send("/app")).status).toBe(200);
  expect((await send("/me")).status).toBe(200);
  expect((await send("/me", "GET", origin, "{}", "other.test")).status).toBe(403);
  for (const from of ["https://other.test", "null", "", "tauri://localhost"])
    expect((await send(wp("/events"), "POST", from)).status).toBe(403);
  for (const path of ["/sessions", "/source", "/forward", "/publisher", "/chat.js", "/collaboration.sqlite",
    "/assets/private.map", wp("/events?ticket=bad"), wp("/channels/general/shares")])
    expect((await send(path)).status).toBe(404);
  for (const path of ["/devices", "/sources", "/pair", "/pair/claim", "/project-events", "/account-ticket",
    "/account-ticket/claim", wp("/codex"), wp("/threads/id/turns")])
    expect((await send(path, "POST")).status).toBe(404);
  expect((await send(wp("/threads"), "POST", origin, '{"model":"codex"}')).status).toBe(403);
  expect((await send(wp("/threads"), "POST", origin, JSON.stringify({ model: "x", prompt: "x".repeat(8200) }))).status).toBe(413);
});
