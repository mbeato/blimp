// Two real HTTPS virtual hosts, one build. Run from the repo root after building multiplayer.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { cpSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { get as https } from "node:https";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { backup, DatabaseSync } from "node:sqlite";

const { chromium, webkit, expect } = createRequire(new URL("../app/package.json", import.meta.url))("@playwright/test");
const webkitPhones = process.env.WEBKIT === "1";
const native = process.env.NATIVE_BLIMP;
const dir = mkdtempSync(tmpdir() + "/blimp-hosted-");
const children = new Set(), profiles = new Set(), errors = [];
let codexRequests = 0;
const app = dir + "/app";
const read = file => readFileSync(file, "utf8");
async function port() {
  const listener = createServer().listen(0, "127.0.0.1");
  await once(listener, "listening");
  const number = listener.address().port;
  listener.close();
  return number;
}
async function start(command, args) {
  const child = spawn(command, args, { stdio: ["ignore", "ignore", "inherit"] });
  children.add(child);
  child.once("exit", () => children.delete(child));
  await once(child, "spawn");
  return child;
}
async function stop(child) {
  if (child.pid && children.has(child)) {
    child.kill();
    await once(child, "exit");
  }
}
function local(site, path, session) {
  return new Promise((resolve, reject) => {
    const headers = { Host: new URL(site.origin).host };
    if (session) {
      headers.Cookie = "__Host-blimp=" + session.value;
      headers["X-Blimp-Device"] = session.device;
    }
    get({ host: "127.0.0.1", port: site.port, path, headers }, async response => {
      let body = "";
      for await (const chunk of response) body += chunk;
      resolve(JSON.parse(body));
    }).on("error", reject);
  });
}
async function serve(site) {
  site.service = await start("bun", [dir + "/main.js", "host", site.state, "127.0.0.1:" + site.port,
    app, site.name, site.origin]);
  await expect.poll(async () => {
    return (await local(site, "/health").catch(() => null))?.ok;
  }).toBe(true);
}
async function launch(name, mobile = false) {
  const cert = new X509Certificate(read(dir + "/cert.pem"));
  const pin = createHash("sha256").update(cert.publicKey.export({ type: "spki", format: "der" })).digest("base64");
  const phone = webkitPhones && mobile;
  const context = await (phone ? webkit : chromium).launchPersistentContext(dir + "/" + name, {
    ...(phone ? { ignoreHTTPSErrors: true } : { args: ["--no-proxy-server",
      "--host-resolver-rules=MAP localhost 127.0.0.1, MAP *.blimp.test 127.0.0.1, MAP * ~NOTFOUND",
      "--ignore-certificate-errors-spki-list=" + pin] }),
    viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 },
    isMobile: mobile, hasTouch: mobile,
  });
  profiles.add(context);
  context.setDefaultTimeout(7000);
  return context;
}
const button = (p, name) => p.getByRole("button", { name, exact: true });
const box = p => p.locator(".ch-composer-textarea");
const post = (p, text) => p.locator(".mp-message").getByText(text, { exact: true });
async function send(p, text) {
  await box(p).fill(text);
  await p.locator(".ch-composer-send").click();
  await post(p, text).waitFor();
}
async function visit(context, site, path = "/") {
  const p = await context.newPage();
  p.on("pageerror", e => errors.push(e.name));
  p.on("request", r => {
    const url = new URL(r.url());
    if (url.pathname.endsWith("/codex")) codexRequests++;
    if (url.origin !== site.origin || (url.search && !/^\?after=\d+$/.test(url.search)) ||
        /bc_(inv|dev)_|dev-[a-f0-9]{32}/.test(url.pathname)) errors.push("unexpected URL");
  });
  p.on("websocket", ws => {
    if (!ws.url().startsWith(site.origin.replace("https:", "wss:") + "/workspaces/") || ws.url().includes("?"))
      errors.push("unexpected live connection");
  });
  const res = await p.goto(site.origin + path);
  assert.equal(res.status(), 200);
  assert.match(res.headers()["content-security-policy"], /frame-ancestors 'none'/);
  assert.equal(res.headers()["referrer-policy"], "no-referrer");
  assert.equal(await p.title(), site.name);
  return p;
}
async function authenticator(p) {
  const client = await p.context().newCDPSession(p);
  await client.send("WebAuthn.enable");
  const { authenticatorId } = await client.send("WebAuthn.addVirtualAuthenticator", { options: {
    protocol: "ctap2", transport: "internal", hasResidentKey: true,
    hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true,
  } });
  return { client, authenticatorId };
}
async function login(p, code, invite = false, passkey = false) {
  if (!invite) await button(p, "Use a device code").click();
  if (invite) {
    await button(p, "Use an invitation").click();
    await p.getByPlaceholder("Display name").fill("Guest");
  }
  await p.getByPlaceholder(invite ? "Invitation" : "Device code").fill(code);
  const response = p.waitForResponse(r => r.url().endsWith("/redeem"));
  await button(p, invite ? "Join workspace" : "Sign in").click();
  const r = await response;
  assert.equal(r.status(), 201);
  const result = await r.json();
  assert.equal(result.token, undefined);
  const cookies = await p.context().cookies(p.url());
  const session = cookies.find(c => c.name === "__Host-blimp");
  assert.ok(session.secure && session.httpOnly && session.sameSite === "Strict");
  assert.equal(await p.evaluate(() => document.cookie.includes("__Host-blimp")), false);
  if (result.recovery) {
    await expect(p.getByLabel("Recovery code")).toHaveValue(result.recovery);
    if (passkey) {
      await button(p, "Add a passkey").click();
      await p.getByText("Passkey added", { exact: true }).waitFor();
    }
    await button(p, "Continue to Blimp").click();
  }
  await box(p).waitFor();
  await expect(p.locator(".mp-status")).toContainText("Messages only");
  assert.doesNotMatch(await p.locator("body").innerText(), /Urby|Blimp Dev/);
  return { ...result, value: session.value, device: result.device.id };
}
function api(p, device, path, body, method = body ? "POST" : "GET") {
  return p.evaluate(async ({ device, path, body, method }) => {
    const r = await fetch(path, { method, headers: { "X-Blimp-Device": device, "Content-Type": "application/json" },
      body: body && JSON.stringify(body) });
    return { status: r.status, data: await r.json().catch(() => null) };
  }, { device, path, body, method });
}
function watch(p, path, ticket) {
  return p.evaluate(({ path, ticket }) => new Promise(resolve => {
    const ws = new WebSocket("wss://" + location.host + path, ["blimp", "events." + ticket]);
    ws.onmessage = e => { resolve(JSON.parse(e.data).type === "ready"); ws.close(); };
    ws.onerror = () => resolve(false);
  }), { path, ticket });
}

async function trial() {
  execFileSync("bun", ["build", "collaboration/main.ts", "collaboration/pilot.ts", "--target=bun", "--outdir", dir]);
  cpSync("collaboration/desktop/dist", app, { recursive: true });
  const tls = await port();
  const sites = [];
  for (const name of ["House", "Office"]) {
    const host = native ? (name === "House" ? "localhost" : "127.0.0.1") :
      webkitPhones && name === "House" ? "localhost" : name.toLowerCase() + ".blimp.test";
    const state = dir + "/" + host;
    const site = { name, host, state, origin: "https://" + host + ":" + tls, port: await port() };
    sites.push(site);
    execFileSync("bun", [dir + "/pilot.js", "init", state, "Alex", "Common", state + "/code"]);
    await serve(site);
  }
  const [a, b] = sites;
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=*.blimp.test",
    "-addext", "subjectAltName=DNS:*.blimp.test,DNS:localhost,IP:127.0.0.1", "-keyout", dir + "/key.pem", "-out", dir + "/cert.pem"], { stdio: "ignore" });
  const nginx = read("collaboration/deploy/nginx.conf");
  const split = nginx.indexOf("server {");
  const hosts = sites.map(s => nginx.slice(split).replace("8443", tls).replace("18301", s.port)
    .replace("household.example.org", s.host).replace("/etc/blimp/fullchain.pem", dir + "/cert.pem").replace("/etc/blimp/key.pem", dir + "/key.pem"));
  writeFileSync(dir + "/nginx.conf", `daemon off; pid nginx.pid; error_log stderr; events {} http {
    access_log off; client_body_temp_path body; proxy_temp_path proxy; fastcgi_temp_path fastcgi;
    uwsgi_temp_path uwsgi; scgi_temp_path scgi;
    ${nginx.slice(0, split)} ${hosts.join("\n")} }`);
  await start(process.env.NGINX_BIN || "nginx", ["-p", dir, "-c", dir + "/nginx.conf", "-e", "stderr"]);
  if (native) {
    const { checkDesktop } = await import("./hosted-native.mjs");
    return checkDesktop({ native, dir, sites, port, start, expect });
  }
  let owner = await launch("owner");
  let home = await visit(owner, a), work = await visit(owner, b, "/app");
  const homeKey = await authenticator(home);
  const x = await login(home, read(a.state + "/code"), false, true);
  const credentials = await homeKey.client.send("WebAuthn.getCredentials", { authenticatorId: homeKey.authenticatorId });
  assert.equal(credentials.credentials[0].rpId, a.host);
  assert.equal(credentials.credentials[0].isResidentCredential, true);
  const another = await visit(await launch("another"), a);
  const anotherKey = await authenticator(another);
  await anotherKey.client.send("WebAuthn.addCredential", { authenticatorId: anotherKey.authenticatorId, credential: credentials.credentials[0] });
  await button(another, "Sign in with a passkey").click();
  await box(another).waitFor();
  assert.equal((await api(another, "", "/me")).data.user.id, x.user.id);
  await button(another, "Workspace").click();
  await button(another, "Sign out").click();
  await button(another, "Sign in with a passkey").waitFor();
  console.log("PASS discoverable passkey, second browser sign-in and logout");
  const y = await login(work, read(b.state + "/code"));
  const account = async (page, device) => (await api(page, device, "/me")).data;
  const me = await account(home, x.device), colleague = await account(work, y.device);
  for (const profile of [me, colleague]) {
    assert.equal(profile.user.name, "Alex");
    assert.deepEqual(profile.workspaces.map(w => [w.name, w.role]), [["Common", "owner"]]);
  }
  assert.notEqual(me.user.id, colleague.user.id);
  assert.notEqual(me.workspaces[0].id, colleague.workspaces[0].id);
  const space = "/workspaces/" + me.workspaces[0].id;
  const events = space + "/events";
  const call = (path, body, method) => api(home, x.device, path, body, method);
  assert.equal((await api(work, x.device, "/devices")).status, 401);
  assert.equal((await local(b, "/me", x)).error, "unauthorized");
  assert.equal((await call("/devices/redeem", { code: read(a.state + "/code") })).status, 400);
  for (const path of ["/source", "/sessions", "/forward", "/publisher", "/.env", "/collaboration.sqlite", "/assets/foo.map",
    "/devices/admin", "/blimpd.sock", "/run/blimp-turns", "/projects/account", "/execution", "/pilot.ts"])
    assert.equal((await call(path)).status, 404, path);
  for (const path of ["/bootstrap", "/pair", "/devices", "/account-ticket", "/account-ticket/claim", "/project-events", space + "/codex"])
    assert.equal((await call(path, {})).status, 404, path);
  assert.equal((await call(events, { x: "x".repeat(9000) })).status, 413);
  const { ticket } = (await call(events, {})).data;
  const wrongOrigin = await new Promise((resolve, reject) => {
    https({ hostname: "127.0.0.1", servername: a.host, ca: read(dir + "/cert.pem"), port: tls, path: events,
      headers: { Host: new URL(a.origin).host, Origin: b.origin, Connection: "Upgrade", Upgrade: "websocket",
        "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Protocol": "blimp, events." + ticket } }, r => { r.resume(); resolve(r.statusCode); })
      .on("upgrade", (_, socket) => { socket.destroy(); resolve(101); }).on("error", reject);
  });
  assert.equal(wrongOrigin, 403);
  assert.equal(await watch(work, events, ticket), false);
  assert.equal(await watch(home, events, ticket), true);
  assert.equal(await watch(home, events, ticket), false);
  console.log("PASS HTTPS, separate accounts, private routes, request limit, single-use device and event tickets");
  await send(home, "violet household");
  await send(work, "copper office");
  const room = (await call(space + "/channels", { name: "locked", visibility: "private" })).data;
  const privatePath = space + "/channels/" + room.id;
  assert.equal((await call(privatePath + "/messages", { text: "closed door" })).status, 201);
  await button(home, "Workspace").click();
  await button(home, "Create invitation").click();
  const link = await home.getByLabel("Single-use invitation").inputValue();
  assert.ok(link.startsWith(a.origin + "/#join="));
  const invite = link.split("#join=")[1];
  await button(home, "Done").click();
  assert.equal((await api(work, "", "/invites/redeem", { name: "Guest", invite })).status, 400);
  const phone = await launch("guest", true);
  const guest = await visit(phone, a);
  const g = await login(guest, invite, true);
  assert.equal((await call("/invites/redeem", { name: "Guest", invite })).status, 400);
  await post(guest, "violet household").waitFor();
  assert.equal((await api(guest, g.device, privatePath + "/messages")).status, 404);
  assert.equal((await api(guest, g.device, space + "/invites", {})).status, 403);
  assert.equal((await api(guest, g.device, space + "/channels")).data.channels.length, 1);
  await button(guest, "Channels").click();
  await guest.locator("[data-channel-id=general]").waitFor();
  await expect(guest.locator(".ch-sidebar")).not.toContainText("locked");
  await button(guest, "Back").click();
  for (const [width, height] of [[320, 568], [390, 844]]) {
    await guest.setViewportSize({ width, height });
    const header = guest.locator(".ch-topbar");
    const sendButton = await guest.locator(".ch-composer-send").boundingBox();
    const title = await header.locator(".ch-topbar-title").boundingBox();
    const settings = await button(header, "Workspace").boundingBox();
    assert.ok(sendButton.width >= 36 && sendButton.x > width * .7, "Send stays at the right of the phone keyboard");
    assert.ok(Math.abs((title.y + title.height / 2) - (settings.y + settings.height / 2)) <= 2, "Workspace fits beside the channel name");
    for (const control of await guest.locator(".ch-composer-send, .ch-composer-textarea, .ch-topbar-actions > *, .mp-browse").all()) {
      const rect = await control.boundingBox();
      assert.ok(rect && rect.x >= 0 && rect.x + rect.width <= width && rect.y + rect.height <= height, JSON.stringify(rect));
    }
  }
  if (process.env.SCREENSHOTS) await guest.screenshot({ path: process.env.SCREENSHOTS + "/guest.png" });
  await send(guest, "from phone");
  await post(home, "from phone").waitFor();
  await send(home, "from desktop");
  await post(guest, "from desktop").waitFor();
  assert.equal((await call(privatePath + "/participants/" + g.user.id, {})).status, 200);
  await button(guest, "Channels").click();
  await guest.locator("[data-channel-id='" + room.id + "']").click();
  await post(guest, "closed door").waitFor();
  console.log("PASS invitation isolation, phone and desktop live messages, public history, private channel grant");
  await stop(a.service);
  await expect(box(home)).toHaveCount(0);
  await serve(a);
  await post(home, "from phone").waitFor();
  await send(home, "after restart");
  await button(guest, "Channels").click();
  await guest.locator("[data-channel-id=general]").click();
  await post(guest, "after restart").waitFor();
  await box(home).fill("house draft");
  await box(work).fill("office draft");
  await owner.close();
  owner = await launch("owner");
  home = await visit(owner, a, "/app");
  work = await visit(owner, b);
  for (const [page, draft, mine, other] of [[home, "house", "violet household", "copper office"], [work, "office", "copper office", "violet household"]]) {
    await post(page, mine).waitFor();
    await expect(box(page)).toHaveText(draft + " draft");
    await expect(post(page, other)).toHaveCount(0);
    const filter = page.getByRole("searchbox");
    await filter.fill(other);
    await expect(page.locator(".mp-message")).toHaveCount(0);
    await filter.fill(mine);
    await expect(page.locator(".mp-message")).toHaveCount(1);
    await filter.fill("");
  }
  console.log("PASS service reconnect, full browser restart, messages, drafts and filters");
  // Hold the newest live refresh until the create response and its own refresh finish.
  await home.evaluate(() => {
    const fetch = window.fetch;
    window.refreshes = [];
    window.fetch = async (url, init) => {
      const response = await fetch(url, init);
      if (init?.method === "GET" && url.endsWith("/threads"))
        await new Promise(resolve => window.refreshes.push(resolve));
      return response;
    };
    window.restoreFetch = () => { window.fetch = fetch; };
  });
  await button(home, "New session").click();
  await home.waitForFunction(() => window.refreshes.length >= 2);
  const before = await home.evaluate(() => window.refreshes.length);
  await send(guest, "concurrent update");
  await home.waitForFunction(n => window.refreshes.length > n, before);
  await home.evaluate(async () => {
    window.restoreFetch();
    const newest = window.refreshes.pop();
    for (const resolve of window.refreshes) resolve();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    newest();
  });
  const thread = home.locator(".thread-shell:visible [role=textbox][aria-label=Message]");
  await thread.waitFor();
  await expect(thread).not.toHaveAttribute("data-placeholder", /codex/i);
  await thread.fill("human thread comment");
  await thread.press("Enter");
  await guest.locator(".ch-feed").getByText(/human thread comment/).first().waitFor();
  await home.locator("[data-channel-id=general]").click();
  await home.getByRole("searchbox").fill("violet household");
  await post(home, "violet household").waitFor();
  await expect(home.locator(".ch-feed-empty")).toHaveCount(0);
  const db = new DatabaseSync(a.state + "/collaboration.sqlite", { readOnly: true });
  await backup(db, dir + "/backup.sqlite");
  db.close();
  const restore = dir + "/restore";
  mkdirSync(restore);
  copyFileSync(dir + "/backup.sqlite", restore + "/collaboration.sqlite");
  const restored = { ...a, state: restore, port: await port() };
  await serve(restored);
  assert.equal((await local(restored, space + "/channels", x)).channels.length, 2);
  await stop(restored.service);
  const check = new DatabaseSync(restore + "/collaboration.sqlite", { readOnly: true });
  assert.equal(check.prepare("pragma integrity_check").get().integrity_check, "ok");
  const messages = check.prepare("select text from messages").all().map(row => row.text);
  assert.ok(messages.includes("after restart") && !messages.includes("copper office"));
  check.close();
  await button(guest, "Workspace").click();
  await button(guest, "Account & devices").click();
  await button(guest, "Link a device").click();
  const pairing = await guest.getByLabel("Device code").inputValue();
  await button(guest, "Back").click();
  await button(guest, "Done").click();
  const other = await visit(await launch("second"), a);
  await login(other, pairing);
  assert.equal((await api(other, "", "/devices/redeem", { code: pairing })).status, 400);
  await button(other, "Workspace").click();
  await button(other, "Account & devices").click();
  await other.getByRole("button", { name: /^Sign out / }).click();
  await button(guest, "Sign in with a passkey").waitFor();
  await expect(guest.locator(".mp-message")).toHaveCount(0);
  assert.equal((await api(guest, g.device, "/me")).status, 401);
  async function createWorkspace(name) {
    await button(home, "Add workspace").click();
    await home.getByLabel("Workspace name").fill(name);
    await button(home, "Create workspace").click();
    await expect(home.locator(".mp-status")).toContainText(name);
    await box(home).waitFor();
  }
  async function inviteFromSettings(leaveOpen = false) {
    await button(home, "Create invitation").click();
    const value = await home.getByLabel("Single-use invitation").inputValue();
    if (!leaveOpen) await button(home, "Done").click();
    assert.ok(value.startsWith(a.origin + "/#join="));
    return value.slice(a.origin.length);
  }
  await createWorkspace("Household");
  await send(home, "dinner at seven");
  await button(home, "Workspace").click();
  await button(home, "Create invitation").click();
  const cancelled = await home.getByLabel("Single-use invitation").inputValue();
  await button(home, "Revoke").click();
  await expect(home.getByLabel("Single-use invitation")).toHaveCount(0);
  assert.equal((await call("/invites/preview", { invite: cancelled.split("#join=")[1] })).status, 400);
  const join = await inviteFromSettings(true);
  const member = await visit(await launch("member", true), a, join);
  await member.getByText("Household", { exact: true }).waitFor();
  assert.equal(member.url(), a.origin + "/");
  await member.getByPlaceholder("Display name").fill("Casey");
  if (process.env.SCREENSHOTS) await member.screenshot({ path: process.env.SCREENSHOTS + "/invitation.png" });
  await button(member, "Join workspace").click();
  const recovery = await member.getByLabel("Recovery code").inputValue();
  await button(member, "Continue to Blimp").click();
  await post(member, "dinner at seven").waitFor();
  await expect(home.getByRole("dialog")).toContainText("Casey");
  await expect(home.getByLabel("Single-use invitation")).toHaveCount(0);
  await button(home, "Done").click();
  await expect(button(member, "Common")).toHaveCount(0);
  await expect(button(member, "Add workspace")).toHaveCount(0);
  await expect(post(member, "violet household")).toHaveCount(0);
  const householdAccount = await account(member, "");
  assert.deepEqual(householdAccount.workspaces.map(s => s.name), ["Household"]);
  await send(member, "see you then");
  await post(home, "see you then").waitFor();
  await home.reload();
  await post(home, "see you then").waitFor();
  await button(home, "Workspace").click();
  await expect(button(home, "Revoke")).toHaveCount(0);
  await button(home, "Done").click();
  await createWorkspace("Weekends");
  await button(home, "Workspace").click();
  const secondInvite = await inviteFromSettings();
  await member.goto(a.origin + secondInvite);
  await member.getByText("Weekends", { exact: true }).waitFor();
  await button(member.getByRole("dialog"), "Join workspace").click();
  await expect(member.locator(".mp-status")).toContainText("Weekends");
  await send(member, "next trip");
  await post(home, "next trip").waitFor();
  const same = await account(member, "");
  assert.equal(same.user.id, householdAccount.user.id);
  assert.equal(same.workspaces.length, 2);
  await button(home, "Workspace").click();
  await button(home, "Remove").click();
  await button(home, "Confirm removal").click();
  await post(member, "dinner at seven").waitFor();
  await expect(post(member, "next trip")).toHaveCount(0);
  assert.deepEqual((await account(member, "")).workspaces, householdAccount.workspaces);
  await button(home, "Done").click();
  console.log("PASS owner workspace creation, link cancellation, new and existing browser accounts, live member removal");
  const replacement = await visit(await launch("replacement", true), a);
  await button(replacement, "Recover account").click();
  await replacement.getByPlaceholder("Recovery code").fill(recovery);
  await button(replacement, "Recover and sign out other devices").click();
  const freshCode = await replacement.locator("input[readonly][aria-label='Recovery code']").inputValue();
  assert.ok(freshCode && freshCode !== recovery, "recovery must issue a replacement");
  await button(replacement, "Continue to Blimp").click();
  await post(replacement, "dinner at seven").waitFor();
  await button(member, "Sign in with a passkey").waitFor();
  assert.equal((await api(member, "", "/auth/recover", { code: recovery })).status, 400);
  console.log("PASS recovery replaces access on a lost phone without affecting the owner");
  await button(home, "Workspace").click();
  await button(home, "Sign out").click();
  await button(home, "Sign in with a passkey").waitFor();
  assert.equal((await call("/me")).status, 401);
  await home.reload();
  await button(home, "Sign in with a passkey").waitFor();
  await work.reload();
  await post(work, "copper office").waitFor();
  assert.deepEqual(await account(work, y.device), colleague);
  assert.equal(codexRequests, 1, "only the intentional denial probe should request Codex");
  assert.deepEqual(errors, []);
  console.log("PASS isolated restore, remote device revocation, independent logout");
}

try {
  await trial();
} finally {
  await Promise.allSettled([...profiles].map(p => p.close()));
  await Promise.all([...children].map(stop));
  rmSync(dir, { recursive: true, force: true });
}
