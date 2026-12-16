// Two browser profiles against disposable state, optionally through a private SSH forward.
import { strict as assert } from "node:assert";
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
const { chromium } = createRequire(new URL("../app/package.json", import.meta.url))("@playwright/test");

export async function verify(url, profile, output, local) {
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  mkdirSync(output, { recursive: true });
  const browser = await chromium.launch();
  const traffic = [], errors = [];
  const secrets = [JSON.parse(readFileSync(profile)).token, ...(local?.secrets || [])];
  const clean = text => {
    assert(!/private-[a-f0-9]{24}/.test(text));
    assert(!/\b[a-f0-9]{64}\b/.test(text));
    for (const secret of secrets) assert(!text.includes(secret));
  };
  async function client() {
    const context = await browser.newContext({ viewport: { width: 1180, height: 740 } });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    page.on("pageerror", error => errors.push(error.name));
    page.on("websocket", ws => ws.on("framereceived", event => traffic.push(String(event.payload))));
    page.on("response", res => {
      if (res.headers()["content-type"]?.includes("json")) traffic.push(res.text().catch(() => ""));
    });
    await page.addInitScript(() => {
      const Native = window.WebSocket;
      window.WebSocket = class extends Native {
        constructor(...args) { super(...args); window.connection = this; }
      };
    });
    await page.goto(url);
    return page;
  }
  const api = (page, path, method = "GET", body) => page.evaluate(async ({ path, method, body }) => {
    const response = await fetch(path, { method, body: JSON.stringify(body),
      headers: { Authorization: "Bearer " + sessionStorage.device, "Content-Type": "application/json" } });
    return { status: response.status, data: await response.json() };
  }, { path, method, body });
  const send = async (page, other, message) => {
    await page.fill("#draft", message);
    await page.press("#draft", "Enter");
    await other.getByText(message, { exact: true }).waitFor();
  };
  try {
    const owner = await client(), guest = await client();
    await owner.setInputFiles("#profile", profile);
    await owner.click("#invite");
    const invite = await owner.getByLabel("Invite code").inputValue();
    await owner.click("#close");
    await guest.fill("#name", "Riley");
    await guest.fill("#code", invite);
    await guest.click("#join button");
    await owner.getByText("2 online").waitFor();
    await send(owner, guest, "I’m running the flight planner checks. Want to watch?");
    await send(guest, owner, "Yes, I’ll keep an eye on the session here.");
    const { workspaces, device } = (await api(owner, "/me")).data;
    const other = workspaces.find(w => w.name === "Private hangar");
    const space = workspaces.find(w => w.name === "Flight club");
    const base = "/workspaces/" + space.id + "/channels";
    const channel = (await api(owner, base)).data.channels[0];
    const path = base + "/" + channel.id + "/shares";
    const second = await client();
    const profile2 = (await api(owner, "/devices", "POST", { name: "Tablet" })).data;
    await second.setInputFiles("#profile", { name: "tablet.json", mimeType: "application/json",
      buffer: Buffer.from(JSON.stringify({ ...profile2, workspaceId: space.id })) });
    await second.waitForSelector("#send:enabled");
    const sources = (await api(owner, "/sessions")).data.sessions;
    assert.equal(sources.length, 1);
    assert.equal(sources[0].kind, "fixture");
    for (const page of [guest, second]) {
      assert.deepEqual((await api(page, "/sessions")).data.sessions, []);
      assert.equal((await api(page, path, "POST", { sessionId: sources[0].sessionId })).status, 404);
    }
    async function share() {
      await owner.click("#share");
      await owner.locator("dialog").getByText(/Everyone in Flight club/).waitFor();
      await owner.locator("dialog").getByText(/Riley/).waitFor();
      await owner.click(".publish");
      await guest.getByRole("button", { name: "Watch" }).click();
      await guest.waitForSelector("#results li");
      assert.equal(await guest.locator(".control, .stop, #watch input, #watch textarea").count(), 0);
      return path + "/" + await guest.locator(".card").getAttribute("id");
    }
    async function ended(link) {
      await guest.waitForSelector("#watch", { state: "hidden" });
      await guest.waitForSelector(".card", { state: "detached" });
      await guest.waitForSelector("#send:enabled");
      assert.equal((await api(guest, link)).status, 404);
      assert.equal(await guest.locator("#results li").count(), 0);
    }
    const link = await share();
    assert.equal((await api(guest, link.replace(space.id, other.id))).status, 404);
    assert.equal((await api(second, link, "DELETE")).status, 404);
    for (const action of ["request", "rerun", "approve", "input"])
      assert.equal((await api(guest, link + "/control", "POST", { action })).status, 404);
    await guest.waitForSelector("#results li:nth-child(2)");
    const before = await guest.locator("#results li").allTextContents();
    await guest.context().setOffline(true);
    await guest.evaluate(() => window.connection.close());
    await guest.waitForSelector("#watch", { state: "hidden" });
    await owner.waitForFunction(async ({ link, count }) => {
      const response = await fetch(link, { headers: { Authorization: "Bearer " + sessionStorage.device } });
      return (await response.json()).results.length > count;
    }, { link, count: before.length }, { polling: 250 });
    await guest.context().setOffline(false);
    await guest.waitForSelector("#results li:nth-child(" + (before.length + 1) + ")");
    await guest.waitForSelector("#results li:nth-child(3)");
    const after = await guest.locator("#results li").allTextContents();
    assert.deepEqual(after.slice(0, before.length), before);
    assert.deepEqual(new Set(after), new Set(["Working", "Waiting for input", "Idle"]));
    await send(guest, owner, "I’m back. I can see the activity I missed.");
    for (const page of [owner, guest]) clean(await page.locator("body").innerText());
    await owner.screenshot({ path: join(output, "live-owner.png") });
    await guest.screenshot({ path: join(output, "live-guest.png") });
    await owner.click(".stop");
    await ended(link);
    await local?.running();
    await send(owner, guest, "I stopped sharing. The session is still running.");
    if (local) {
      for (const change of [local.loss, local.restart, local.replace]) {
        const active = await share();
        await change();
        await ended(active);
        if (change !== local.restart) await guest.getByText("Session disconnected. Sharing ended.").waitFor();
        console.log("PASS", change.name);
      }
    }
    const final = await share();
    assert.equal((await api(guest, link)).status, 404);
    await owner.getByRole("button", { name: "Remove Riley" }).click();
    await owner.getByRole("button", { name: "Remove member" }).click();
    await guest.getByText("You no longer have access to that workspace.").waitFor();
    assert.equal((await api(guest, final)).status, 404);
    assert.equal(await guest.locator(".card, #results li, article").count(), 0);
    await second.getByRole("button", { name: "Watch" }).click();
    await second.waitForSelector("#results li");
    assert.equal((await api(second, "/devices/" + device.id, "DELETE")).status, 200);
    await second.waitForSelector("#watch", { state: "hidden" });
    assert.equal((await api(second, final)).status, 404);
    assert.equal((await api(owner, "/me")).status, 401);
    assert.deepEqual(errors, []);
    clean((await Promise.all(traffic)).join(""));
    console.log("PASS isolated profiles, read-only activity, reconnect, stop, chat, removal, device revocation and private traffic");
  } finally { await browser.close(); }
}

if (import.meta.main) await verify(...process.argv.slice(2));
