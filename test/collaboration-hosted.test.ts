import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../collaboration/store";
import { serveCollaboration } from "../collaboration/server";

const origin = "https://home.test:8443";
const instance = { name: "Household", origin };
let dir: string, store: Store, service: ReturnType<typeof serveCollaboration>;
let owner: ReturnType<Store["bootstrap"]>;
type Session = { cookie: string; device: string };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "blimp-household-"));
  store = new Store(dir);
  owner = store.bootstrap("Alex", "Home");
  service = serveCollaboration(store, 0, false, undefined, { dir, instance });
});
afterEach(async () => {
  await service.stop(true);
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function call(path: string, body?: object | "DELETE", session?: Session, headers: Record<string, string> = {}) {
  return fetch(new URL(path, service.url), {
    method: body === "DELETE" ? "DELETE" : body ? "POST" : "GET",
    headers: { Host: new URL(origin).host, Origin: origin, "Content-Type": "application/json",
      ...(session && { Cookie: session.cookie, "X-Blimp-Device": session.device }), ...headers },
    body: body && body !== "DELETE" ? JSON.stringify(body) : undefined,
  });
}
async function session(response: Response) {
  expect(response.status).toBe(201);
  const header = response.headers.get("set-cookie")!;
  expect(header).toMatch(/^__Host-blimp=bc_dev_[a-f0-9]{64};/);
  for (const part of ["HttpOnly", "Secure", "SameSite=Strict", "Path=/", "Max-Age=2592000"])
    expect(header).toContain(part);
  expect(header).not.toContain("Domain=");
  const result = await response.json();
  expect(result.token).toBeUndefined();
  return { cookie: header.split(";")[0], device: result.device.id, user: result.user, recovery: result.recovery };
}
async function enroll() {
  return session(await call("/devices/redeem", { code: store.enroll(owner.user.id) }));
}

test("browser cookies are bound to a device and expire server-side without changing pilot devices", async () => {
  const a = await enroll();
  const b = await enroll();
  expect((await call("/me", undefined, a)).status).toBe(200);
  expect((await call("/me", undefined, undefined, { Authorization: "Bearer " + owner.token })).status).toBe(401);
  expect((await call("/devices", undefined, { ...a, device: b.device })).status).toBe(401);
  expect((await call("/me", undefined, undefined, { Cookie: "__Host-blimp=" + owner.token })).status).toBe(401);
  expect((await call("/account/recovery", {}, a, { Origin: "https://office.test" })).status).toBe(403);
  expect((await call("/account/recovery", {}, a, { Origin: "null" })).status).toBe(403);
  const id = store.authenticate(a.cookie.split("=")[1]);
  const db = new Database(join(dir, "collaboration.sqlite"));
  db.run("update browser_sessions set expires_at=0 where device_id=?", [a.device]);
  db.close();
  expect(store.active(id)).toBe(false);
  expect((await call("/me", undefined, a)).status).toBe(401);
  expect((await call("/devices", undefined, b)).status).toBe(200);
  expect(store.authenticate(owner.token).userId).toBe(owner.user.id);
  const logout = await call("/devices/" + b.device, "DELETE", b);
  expect(logout.headers.get("set-cookie")).toContain("Max-Age=0");
  expect((await call("/me", undefined, b)).status).toBe(401);
});

test("single-use recovery replaces the old code, devices and pending enrollments only for this account", async () => {
  const a = await enroll();
  const b = await enroll();
  const invitation = await (await call("/workspaces/" + owner.workspace.id + "/invites", {}, a)).json();
  const guest = await session(await call("/invites/redeem", { name: "Sam", invite: invitation.secret }));
  expect(guest.recovery).toBeTruthy();
  const pending = store.enroll(owner.user.id);
  const old = (await (await call("/account/recovery", {}, a)).json()).recovery;
  const code = (await (await call("/account/recovery", {}, b)).json()).recovery;
  expect(old).not.toBe(code);
  expect((await call("/auth/recover", { code: old })).status).toBe(400);
  const next = await session(await call("/auth/recover", { code }));
  expect(next.user.id).toBe(owner.user.id);
  expect(next.recovery).toBeTruthy();
  expect(next.recovery).not.toBe(code);
  expect((await call("/auth/recover", { code })).status).toBe(400);
  expect((await call("/devices/redeem", { code: pending })).status).toBe(400);
  for (const s of [a, b]) expect((await call("/me", undefined, s)).status).toBe(401);
  for (const s of [guest, next]) expect((await call("/me", undefined, s)).status).toBe(200);
  expect((await call("/auth/recover", { code: guest.recovery })).status).toBe(201);
});

test("passkeys use the exact host and a one-use challenge scoped to a signed-in device", async () => {
  const a = await enroll(), b = await enroll();
  expect((await call("/account/passkeys/options", {})).status).toBe(401);
  const r = await call("/account/passkeys/options", {}, a);
  const options = await r.json();
  expect(options.rp.id).toBe("home.test");
  expect(options.authenticatorSelection.userVerification).toBe("required");
  expect(options.authenticatorSelection.residentKey).toBe("required");
  const challenge = r.headers.get("set-cookie")!.split(";")[0];
  const wrong = { ...b, cookie: b.cookie + "; " + challenge };
  expect((await call("/account/passkeys", {}, wrong)).status).toBe(400);
  expect((await call("/account/passkeys", {}, { ...a, cookie: a.cookie + "; " + challenge })).status).toBe(400);
  const signIn = await call("/auth/options", {});
  const login = await signIn.json();
  expect(login.rpId).toBe("home.test");
  expect(login.userVerification).toBe("required");
  expect((await call("/auth/sign-in", { id: "bad" }, undefined, { Cookie: signIn.headers.get("set-cookie")!.split(";")[0] })).status).toBe(400);
  expect((await (await call("/account/passkeys", undefined, a)).json()).passkeys).toEqual([]);
});

test("an owner can create a separate workspace, preview and cancel pending invitations without exposing their codes", async () => {
  const a = await enroll();
  const made = await call("/workspaces", { name: "Household" }, a);
  expect(made.status).toBe(201);
  const space = await made.json();
  const path = "/workspaces/" + space.id;
  const invites = path + "/invites";
  const old = "/workspaces/" + owner.workspace.id;
  const { channels } = await (await call(path + "/channels", undefined, a)).json();
  expect(channels.map((r: any) => [r.name, r.visibility])).toEqual([["general", "public"]]);
  const make = async () => (await call(invites, {}, a)).json();
  const cancel = await make();
  const preview = (invite: string) => call("/invites/preview", { invite });
  expect(await (await preview(cancel.secret)).json()).toEqual({ name: "Household", expiresAt: cancel.expiresAt });
  const list = async () => (await (await call(invites, undefined, a)).json()).invitations;
  expect(await list()).toEqual([{ id: cancel.id, expiresAt: cancel.expiresAt }]);
  expect((await call(old + "/invites/" + cancel.id, "DELETE", a)).status).toBe(404);
  expect((await call(invites + "/" + cancel.id, "DELETE", a)).status).toBe(200);
  expect((await preview(cancel.secret)).status).toBe(400);
  expect(await list()).toEqual([]);
  const used = await make();
  const guest = await session(await call("/invites/redeem", { name: "Sam", invite: used.secret }));
  expect(await list()).toEqual([]);
  expect((await preview(used.secret)).status).toBe(400);
  expect((await call("/workspaces", { name: "Other" }, guest)).status).toBe(403);
  expect((await call(invites, undefined, guest)).status).toBe(403);
  expect((await call(invites + "/" + used.id, "DELETE", guest)).status).toBe(403);
  expect((await call(old + "/channels", undefined, guest)).status).toBe(404);
  const me = async () => (await (await call("/me", undefined, guest)).json()).workspaces;
  expect(await me()).toEqual([{ ...space, role: "member" }]);
  const another = await (await call("/workspaces", { name: "Second" }, a)).json();
  const invite = await (await call("/workspaces/" + another.id + "/invites", {}, a)).json();
  expect((await call("/me/join", { invite: invite.secret }, guest)).status).toBe(201);
  expect(await me()).toHaveLength(2);
  expect((await call(path + "/members/" + guest.user.id, "DELETE", a)).status).toBe(200);
  expect((await call(path + "/channels", undefined, guest)).status).toBe(404);
  expect(await me()).toEqual([{ ...another, role: "member" }]);
});

test("an existing browser can link a second device once, only while the original device remains active", async () => {
  const a = await enroll();
  const issue = async () => (await (await call("/account/device-code", {}, a)).json()).code;
  expect((await call("/account/device-code", {})).status).toBe(401);
  const old = await issue();
  const code = await issue();
  expect(code).toMatch(/^link-/);
  expect((await call("/devices/redeem", { code: old })).status).toBe(400);
  const b = await session(await call("/devices/redeem", { code }));
  expect(b.recovery).toBeUndefined();
  expect(b.user.id).toBe(a.user.id);
  expect(b.device).not.toBe(a.device);
  expect((await call("/devices/redeem", { code })).status).toBe(400);
  const expired = await issue();
  await call("/devices/" + a.device, "DELETE", b);
  expect((await call("/devices/redeem", { code: expired })).status).toBe(400);
  expect((await call("/me", undefined, b)).status).toBe(200);
});
