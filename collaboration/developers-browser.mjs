import { strict as assert } from "node:assert";
import { createRequire } from "node:module";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
const { chromium, expect } = createRequire(new URL("../app/package.json", import.meta.url))("@playwright/test");
const { hosts, workspace, users, codes, invite, url } = JSON.parse(process.env.FIXTURE);
const browser = await chromium.launch();
const errors = [], frames = [];
const status = (p, text) => p.locator(".mp-status").filter({hasText:text}).waitFor();
const team = p => p.locator('[data-ws-tile][title="Team"]').click();
const chat = p => p.locator(".thread-shell:visible [role=textbox][aria-label=Message]");
const send = async (box, text) => { await box.fill(text); await box.press("Enter"); };
const general = p => p.locator(".ch-row-main[data-channel-id=general]").click();
const rows = p => p.locator(".ch-thread-main").filter({hasText:"edit fixture"});
const row = (p,i) => rows(p).filter({hasText:users[i].name});
const close = async p => { await p.unrouteAll({behavior:"wait"}); await p.close(); };
const signIn = async (p,i) => {
  await p.getByPlaceholder("Device code").fill(codes[i]);
  await p.getByRole("button",{name:"Sign in",exact:true}).click();
  await p.locator(".ch-composer-textarea").waitFor();
};
async function profile(i, machine, context) {
  const page = await (context ?? await browser.newContext({permissions:["local-network-access"]})).newPage();
  page.setDefaultTimeout(10000);
  page.on("pageerror", e => errors.push(e.name));
  page.on("websocket", ws => {
    const target = new URL(ws.url());
    if (/token=|ticket=/.test(target.search)) errors.push("credential in URL");
    if (target.port === new URL(url).port) ws.on("framereceived", e => frames.push(String(e.payload)));
    else if (target.port !== String(hosts[i]?.port)) errors.push("wrong machine");
  });
  page.on("response", async r => {
    if (r.url().startsWith(url + "/workspaces/")) frames.push(await r.text().catch(() => ""));
  });
  if (i !== 2) {
    const h = hosts[machine];
    await page.addInitScript(config => {
      window.isTauri = true;
      window.__TAURI_INTERNALS__ = { invoke: async cmd => cmd === "read_execution" ? config : null,
        transformCallback() {}, unregisterCallback() {}, metadata: { currentWindow: { label: "pilot" } } };
    }, h ? [users[i].id, workspace, h.token, h.home, h.port].join("\n") : null);
    await page.route(url + "/**", async r => {
      const path = new URL(r.request().url()).pathname;
      if (path === "/") return r.fulfill({path:"collaboration/desktop/dist/index.html"});
      if (h && path.startsWith("/assets/MultiplayerApp")) {
        const js = readFileSync("collaboration/desktop/dist" + path, "utf8");
        return r.fulfill({contentType:"application/javascript", body:js.replace(String.raw`\/var\/lib\/[a-z0-9-]+`, h.home.split("/").slice(0,-1).join("\\/"))});
      }
      return r.continue();
    });
  }
  await page.goto(url + (i === 2 ? "/app" : ""));
  if (!context) await signIn(page,i);
  return page;
}
try {
  const before = await profile(1);
  await before.locator(".ws-add").click();
  const join = before.getByRole("dialog");
  await join.getByPlaceholder("Invitation").fill(invite);
  await join.getByRole("button",{name:"Join workspace"}).click();
  await status(before,"Unconfigured");
  await send(before.locator(".ch-composer-textarea"),"hello team");
  const ctx = before.context();
  await close(before);
  const stale = await profile(1,0,ctx);
  await team(stale);
  await status(stale,"Disconnected");
  await close(stale);
  const [max,alex,viewer] = await Promise.all([profile(0,0),profile(1,1,ctx),profile(2)]);
  for (const p of [max,alex]) { await team(p); await status(p,"Ready"); }
  await viewer.getByText("hello team").waitFor();
  await alex.locator('[data-ws-tile][title="Other"]').click();
  await status(alex,"Unconfigured");
  await team(alex);
  await status(alex,"Ready");
  await Promise.all([max,alex].map(p => send(p.locator(".ch-composer-textarea"),"@astra edit fixture")));
  await expect(rows(viewer)).toHaveCount(2);
  for (const p of [max,alex]) {
    await p.getByRole("button",{name:"Terminal",exact:true}).waitFor();
    await p.getByText("Private history").first().waitFor();
    await p.locator(".thread-shell:visible .chat-asks .prompt-btn").first().waitFor();
    await chat(p).fill("@fixture-secret");
    const menu = p.locator(".chat-mention-item").filter({hasText:"fixture-secret"});
    await expect(menu).toHaveCount(1);
    await expect(menu).toContainText(p === max ? "red" : "blue");
    await chat(p).fill("");
  }
  for (const p of [max,alex,viewer]) {
    await general(p);
    await expect(rows(p)).toHaveCount(2);
    await expect(p.locator(".ch-msg-thread").filter({hasText:"edit fixture"})).toHaveCount(2);
    for (const i of [0,1]) await expect(row(p,i)).toHaveCount(1);
    await expect(row(p,1)).toContainText(users[1].id.slice(0,6));
    await expect(p.getByText("Private",{exact:true})).toHaveCount(0);
  }
  const maxCtx = max.context();
  await close(max);
  await row(alex,0).click();
  await row(viewer,1).click();
  for (const p of [alex,viewer]) {
    await p.locator(".thread-shell:visible").getByText("Project running").waitFor();
    await expect(p.locator(".thread-shell:visible .view-switch")).toHaveCount(0);
    await expect(p.locator(".thread-shell:visible .xterm, .thread-shell:visible .chat-asks")).toHaveCount(0);
  }
  for (const h of hosts) writeFileSync(h.home + "/1","");
  await alex.getByText(/Progress red/).first().waitFor();
  await viewer.getByText(/Progress blue/).first().waitFor();
  await alex.getByText(/Result red/).first().waitFor();
  await viewer.getByText(/Result blue/).first().waitFor();
  const reopened = await profile(0,0,maxCtx);
  await team(reopened);
  await status(reopened,"Ready");
  await expect(rows(reopened)).toHaveCount(2);
  await row(reopened,0).click();
  await reopened.getByText("Private history").first().waitFor();
  await send(chat(alex),"just a comment");
  await reopened.getByText(/just a comment/).first().waitFor();
  await alex.getByRole("button",{name:"Ask my Codex"}).click();
  await send(chat(alex),"summarize");
  await reopened.getByText(/Alex shared reply/).first().waitFor();
  unlinkSync(hosts[1].home + "/.codex/auth.json");
  await alex.evaluate(() => window.dispatchEvent(new Event("focus")));
  await status(alex,"Sign in to Codex");
  await send(chat(alex),"signed out");
  writeFileSync(hosts[1].home + "/.codex/auth.json","{}");
  await alex.evaluate(() => window.dispatchEvent(new Event("focus")));
  await status(alex,"Ready");
  writeFileSync(hosts[1].home + "/disconnect","");
  await status(alex,"Disconnected");
  await send(chat(alex),"offline");
  await send(chat(reopened),"keep going");
  writeFileSync(hosts[0].home + "/2","");
  await row(viewer,0).click();
  await viewer.getByText(/Result 2/).first().waitFor();
  await alex.locator(".ws-home").click();
  await alex.getByRole("button",{name:"Sign out",exact:true}).click();
  await signIn(alex,3);
  await status(alex,"Unconfigured");
  await expect(rows(alex)).toHaveCount(2);
  assert.ok(!/raw-private-data|private terminal|Private history|blimp-turn|blimp-dev\/work|fixture-secret/.test(frames.join(" ")));
  assert.deepEqual(errors,[]);
  for (const p of [reopened,alex,viewer]) await close(p);
} finally { await browser.close(); }
