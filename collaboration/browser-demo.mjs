// Run with Node and the app's installed Playwright. Use only disposable service state.
import { createRequire } from "node:module";
import { strict as assert } from "node:assert";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
const { chromium } = createRequire(new URL("../app/package.json", import.meta.url))("@playwright/test");
const [url, profile, output] = process.argv.slice(2);
assert.equal(new URL(url).hostname, "127.0.0.1");
mkdirSync(output, { recursive: true });
const browser = await chromium.launch();
try {
  const errors = [];
  async function client() {
    const context = await browser.newContext({ viewport: { width: 860, height: 640 } });
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    page.on("pageerror", e => errors.push(e.name));
    await page.addInitScript(() => {
      const Native = window.WebSocket;
      window.WebSocket = class extends Native {
        constructor(...args) { super(...args); window.connection = this; }
      };
    });
    await page.goto(url);
    return page;
  }
  const owner = await client(), guest = await client();
  const capture = (page, name) => page.screenshot({ path: join(output, name + ".png") });
  const wait = (page, text) => page.getByText(text, { exact: true }).first().waitFor();
  const send = async (page, text) => {
    await page.bringToFront();
    await page.fill("#draft", text);
    await page.press("#draft", "Enter");
    await page.waitForFunction(() => !document.querySelector("#draft").value);
  };
  await owner.setInputFiles("#profile", profile);
  await wait(owner, "# general");
  await owner.click("#invite");
  const invite = await owner.getByLabel("Invite code").inputValue();
  await owner.click("#close");
  await guest.fill("#name", "Riley");
  await guest.fill("#code", invite);
  await guest.click("#join button");
  await Promise.all([wait(owner, "2 online"), wait(guest, "2 online")]);
  assert.equal(await guest.locator("#spaces option").count(), 2);
  assert.equal(await guest.locator("#invite").isVisible(), false);
  await owner.click("#create");
  await owner.getByPlaceholder("Channel name").fill("weekend");
  await owner.getByRole("button", { name: "Create", exact: true }).click();
  await wait(guest, "# weekend");
  await owner.locator("#channels").getByText("# general").click();
  await send(owner, "Is the west field open for the balloon festival?");
  await wait(guest, "Is the west field open for the balloon festival?");
  await send(guest, "Yes! They open the gates at six.");
  await wait(owner, "Yes! They open the gates at six.");
  await owner.click("#mention");
  await owner.locator("dialog").getByText("Riley").click();
  await send(owner, "Can you bring the camera?");
  await guest.locator("mark.direct").waitFor();
  await capture(guest, "guest");
  await guest.context().setOffline(true);
  await guest.evaluate(() => window.connection.close());
  await wait(owner, "1 online");
  await send(owner, "I found a spot by the red barn.");
  await send(owner, "Meet there at 6:15?");
  await guest.context().setOffline(false);
  await wait(guest, "Meet there at 6:15?");
  await wait(guest, "New messages");
  assert.equal(await guest.locator("article").count(), 5);
  await guest.bringToFront();
  await guest.locator("#channels").getByText("# weekend").click();
  await guest.waitForSelector("#send:enabled");
  await send(owner, "I'll bring coffee, too.");
  await guest.locator("#channels b").getByText("1", { exact: true }).waitFor();
  await capture(guest, "unread");
  await guest.locator("#channels").getByText("# general").click();
  await wait(guest, "I'll bring coffee, too.");
  await guest.locator("#channels b").waitFor({ state: "hidden" });
  await send(guest, "Deal. See you there!");
  await wait(owner, "Deal. See you there!");
  await capture(owner, "owner");
  await guest.setViewportSize({ width: 390, height: 740 });
  await capture(guest, "narrow");
  await guest.setViewportSize({ width: 1180, height: 740 });
  await send(owner, "I’m running the flight planner tests. Want to watch?");
  await owner.click("#share");
  await owner.locator("dialog").getByText(/Everyone in Flight club/).waitFor();
  await owner.locator("dialog").getByText(/Riley/).waitFor();
  await capture(owner, "audience");
  await owner.getByText("Start sharing").click();
  await guest.getByRole("button", { name: "Watch" }).click();
  await guest.waitForSelector("#results .passed");
  assert.equal(await guest.locator("#watch input, #watch textarea, .stop").count(), 0);
  const link = await guest.evaluate(() => {
    const path = performance.getEntriesByType("resource").map(e => new URL(e.name).pathname)
      .find(path => path.includes("/shares/"));
    return path;
  });
  assert.ok(link);
  const status = (page, path) => page.evaluate(async path => (await fetch(path, {
    headers: { Authorization: "Bearer " + sessionStorage.device },
  })).status, path);
  const privateSpace = await owner.locator("#spaces option", { hasText: "Private hangar" }).getAttribute("value");
  assert.equal(await status(guest, link.replace(link.split("/")[2], privateSpace)), 404);
  await send(guest, "I see the tests passing. Does it handle midnight?");
  await wait(owner, "I see the tests passing. Does it handle midnight?");
  const before = await guest.locator("#results li").count();
  await guest.locator("article").last().scrollIntoViewIfNeeded();
  await capture(guest, "watch");
  await guest.context().setOffline(true);
  await guest.evaluate(() => window.connection.close());
  await guest.waitForSelector("#watch", { state: "hidden" });
  await owner.waitForSelector(".card");
  await guest.context().setOffline(false);
  await guest.waitForFunction(count => document.querySelectorAll("#results li").length >= Math.max(4, count + 1),
    before, { timeout: 10000 });
  assert.deepEqual(await guest.locator("#results li").evaluateAll(rows => rows.slice(0, 4).map(row => row.className)),
    ["running", "passed", "running", "passed"]);
  const command = (page, name) => page.getByRole("button", { name, exact: true }).click();
  await command(guest, "Request test control");
  await command(owner, "Deny");
  await wait(guest, "Test control denied");
  await command(guest, "Request test control");
  await owner.getByText("Riley wants to rerun these tests.").waitFor();
  await capture(owner, "request-control");
  await command(owner, "Allow for 15s");
  await command(guest, "Run tests");
  await guest.waitForSelector("#results .rerunning + .passed");
  await capture(guest, "test-control");
  await command(owner, "Revoke");
  await wait(guest, "Test control revoked");
  assert.equal(await guest.getByText("Run tests", { exact: true }).count(), 0);
  await command(guest, "Request test control");
  await command(owner, "Allow for 15s");
  await guest.getByText("Test control expired", { exact: true }).waitFor({ timeout: 23000 });
  await guest.setViewportSize({ width: 390, height: 740 });
  await guest.locator("article").last().scrollIntoViewIfNeeded();
  assert.equal(await guest.evaluate(() => document.documentElement.scrollWidth <= innerWidth &&
    document.querySelector("#dismiss").getBoundingClientRect().right <= innerWidth), true);
  await capture(guest, "watch-narrow");
  await owner.click(".stop");
  await guest.waitForSelector("#watch", { state: "hidden" });
  assert.equal(await guest.locator("#results li").count(), 0);
  assert.equal(await status(guest, link), 404);
  await send(owner, "Yes, midnight is covered.");
  await wait(guest, "Yes, midnight is covered.");
  await send(guest, "Great, thanks!");
  await wait(owner, "Great, thanks!");
  await owner.click("#share");
  await owner.getByText("Start sharing").click();
  await guest.getByRole("button", { name: "Watch" }).click();
  await guest.waitForSelector("#results .passed");
  assert.equal(await status(guest, link), 404);
  await guest.fill("#draft", "Unsent draft");
  await owner.getByRole("button", { name: "Remove Riley" }).click();
  await owner.getByRole("button", { name: "Remove member" }).click();
  await wait(guest, "You no longer have access to that workspace.");
  assert.equal(await guest.locator("article").count(), 0);
  assert.equal(await guest.inputValue("#draft"), "");
  assert.equal(await guest.locator("#results li, .card").count(), 0);
  await capture(guest, "removed");
  await send(owner, "Saving the plan here for tomorrow.");
  await wait(owner, "1 online");
  assert.deepEqual(errors, []);
  console.log("PASS two profiles, live chat, channel creation, mentions, offline catch-up, unread, Watch, test control, stop, reshare, removal and continued owner chat");
} finally { await browser.close(); }
