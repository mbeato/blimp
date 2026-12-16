// Persistent profiles. Supervisor messages use private pipes only.
import { strict as assert } from "node:assert";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
const { chromium } = createRequire(new URL("../app/package.json", import.meta.url))("@playwright/test");
const [url, credential, home] = process.argv.slice(2);
const input = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const logs = [], contexts = new Set();
const enrollment = readFileSync(credential, "utf8").trim();
async function supervisor(data) {
  process.stdout.write(JSON.stringify(data) + "\n");
  assert.equal((await input.next()).value, "ok");
}
async function open(name) {
  const context = await chromium.launchPersistentContext(join(home, name), { viewport: { width: 1180, height: 740 } });
  contexts.add(context);
  const page = context.pages()[0];
  page.setDefaultTimeout(10000);
  page.on("pageerror", e => logs.push("error:" + e.name));
  page.on("console", msg => logs.push(msg.text()));
  page.on("websocket", ws => ws.on("framereceived", event => logs.push(String(event.payload))));
  await page.goto(url);
  return page;
}
async function close() {
  await Promise.all([...contexts].map(c => c.close()));
  contexts.clear();
}
async function send(page, other, text) {
  await page.fill("#draft", text);
  await page.click("#send");
  await other.getByText(text, { exact: true }).waitFor();
}
async function account(page) {
  await page.click("#devices");
  const user = await page.locator("dialog code").innerText();
  await page.click("#close");
  return user;
}
async function publish(page, other, role) {
  await page.click("#share");
  const code = await page.getByLabel("Pairing code").inputValue();
  await supervisor({ role, code });
  await page.getByText("Review audience").click();
  await page.locator("dialog").getByText(/Everyone in Flight club/).waitFor();
  assert.equal(await page.getByLabel("What to share").inputValue(), "activity");
  if (role === "alex") await page.getByLabel("What to share").selectOption("conversation");
  if (role === "alex") await page.screenshot({ path: join(home, "review.png") });
  await page.click(".publish");
  await other.getByRole("button", { name: "Watch" }).click();
  await other.waitForSelector("#results li:nth-child(2)");
  const results = other.locator("#results");
  if (role === "alex") {
    await results.getByText("Check the flight plan.").first().waitFor();
    await results.getByText("The route is ready. <b>All clear.</b>").first().waitFor();
    assert.equal(await results.locator("b").count(), 0);
  } else assert.equal(await results.locator(".prompt, .reply").count(), 0);
  assert.doesNotMatch(await results.innerText(), /wrong session|earlier reply|private tool|private path/);
  assert.equal(await other.locator(".stop, .control, #watch input").count(), 0);
  assert.match(await other.locator("#detail").innerText(), /Simulated agent/);
  for (const p of [page, other]) logs.push(await p.locator("body").innerText());
}
try {
  let alex = await open("one"), riley = await open("two");
  await alex.click("#enroll");
  await alex.fill("#code", enrollment);
  await alex.click("#join button");
  await alex.click("#invite");
  const invite = await alex.getByLabel("Invite code").inputValue();
  await alex.click("#close");
  await riley.fill("#name", "Riley");
  await riley.fill("#code", invite);
  await riley.click("#join button");
  await alex.getByText("2 online").waitFor();
  const people = { alex: await account(alex), riley: await account(riley) };
  assert.notEqual(people.alex, people.riley);
  await supervisor({ people });
  const tablet = await open("tablet-profile");
  await tablet.click("#enroll");
  await tablet.fill("#code", readFileSync(join(home, "tablet"), "utf8").trim());
  await tablet.click("#join button");
  await tablet.waitForSelector("#send:enabled");
  await alex.click("#devices");
  await alex.getByRole("button", { name: /^Revoke Blimp Dev/ }).click();
  await tablet.getByText("This device no longer has access.").waitFor();
  await send(alex, riley, "I’m checking the flight planner. Want to watch?");
  await send(riley, alex, "Yes, I’ll watch from here.");
  await publish(alex, riley, "alex");
  await riley.screenshot({ path: join(home, "watch.png") });
  await alex.click(".stop");
  await riley.waitForSelector("#watch", { state: "hidden" });
  await send(riley, alex, "The share ended. Chat still works.");
  await close();
  await supervisor({ restart: true });
  alex = await open("one");
  riley = await open("two");
  for (const [page, id] of [[alex, people.alex], [riley, people.riley]]) {
    await page.getByText("The share ended. Chat still works.").waitFor();
    assert.equal(await account(page), id);
    assert.equal(await page.locator(".card").count(), 0);
    assert(await page.evaluate(() => !sessionStorage.device && !localStorage.device));
  }
  await alex.screenshot({ path: join(home, "return.png") });
  await publish(riley, alex, "riley");
  await alex.getByRole("button", { name: "Remove Riley" }).click();
  await alex.getByRole("button", { name: "Remove member" }).click();
  await alex.waitForSelector("#watch", { state: "hidden" });
  await riley.getByText("You no longer have access to that workspace.").waitFor();
  await alex.click("#exit");
  await alex.waitForSelector("#login");
  await close();
  alex = await open("one");
  await alex.waitForSelector("#enroll");
  assert(!logs.some(x => /error:|private-[a-f0-9]{24}|bc_(dev|inv)_|[a-f0-9]{64}/.test(x) || x.includes(enrollment)));
  console.log(JSON.stringify({ done: true }));
} finally { await close(); process.stdin.destroy(); }
