import { renameSync } from "node:fs";
import { createRequire } from "node:module";
const { chromium, expect } = createRequire(new URL("../app/package.json", import.meta.url))("@playwright/test");
const hosts = JSON.parse(process.env.FIXTURE);
const browser = await chromium.launch({ args: ["--disable-3d-apis"] });
const ctx = await browser.newContext({ permissions:["local-network-access"], viewport:{width:1180,height:760} });
const p = await ctx.newPage();
p.setDefaultTimeout(9000);
const errors = [], launches = [], advice = [], writes = [];
p.on("pageerror", e => errors.push(e.message));
p.on("request", r => {
  const url = new URL(r.url());
  if (url.pathname === "/models/advice") advice.push(url);
  if (r.method() === "POST") writes.push(url.pathname);
  if (url.pathname === "/sessions" && r.method() === "POST") launches.push([url.port, r.postDataJSON()]);
  if (/^\/(workspaces|projects)/.test(url.pathname)) errors.push("shared request");
});
await ctx.addInitScript(hosts => {
  Object.defineProperty(navigator, "userAgent", {value:"Macintosh"});
  window.isTauri = true;
  window.__TAURI_INTERNALS__ = {
    async invoke(cmd, args) {
      if (cmd === "pick_upload") return ["/tmp/draft.txt"];
      if (cmd === "connect" && args.host === "Urby" && sessionStorage.offline) throw Error("Urby offline");
      if (cmd === "connect") return { ...hosts[args.host === "claude1" ? 0 : 1], id:args.host };
      if (cmd === "plugin:store|get" && args.key === "servers" && sessionStorage.single) return [[{host:"claude1"}],true];
      if (cmd === "plugin:store|get") return args.key === "servers" ? [[{host:"claude1"}, {host:"Urby"}], true] : [null,false];
      if (cmd === "urby_connection") throw Error("Unexpected shared connection");
      return null;
    },
    transformCallback() {}, unregisterCallback() {}, metadata:{currentWindow:{label:"main"},currentWebview:{label:"main"}},
  };
},hosts);
await ctx.route("http://localhost:5187/**", r => {
  const path = new URL(r.request().url()).pathname;
  return r.fulfill({path:"app/dist" + (path === "/" ? "/index.html" : path)});
});
const shot = async name => {
  if (process.env.SHOTS) await p.screenshot({path:process.env.SHOTS + "/" + name + ".png", animations:"disabled"});
};
const composer = p.locator(".ch-composer-textarea:visible");
const settings = p.getByRole("button",{name:"Settings",exact:true});
const first = p.locator(".run-workspace").first();
const esc = () => p.keyboard.press("Escape");
const newChannel = async name => {
  await p.locator(".ch-section-add:visible").first().click();
  const input = p.getByLabel("New channel name");
  await input.fill(name);
  return input;
};
const suggest = async (i, text, { thread = false, job = "build", denied = false } = {}) => {
  const count = advice.length;
  const before = writes.length;
  if (thread) {
    await p.locator(".thread-shell:visible .model-picker-btn").first().click();
    await p.locator(".model-menu summary:visible").click();
  } else await p.getByRole("button",{name:"Suggest a model"}).click();
  const scope = p.locator(thread ? ".model-menu:visible" : ".dialog:visible");
  await scope.getByLabel("Job type").selectOption(job);
  await scope.getByRole("button",{name:"Get suggestion"}).click();
  const result = scope.locator(".advice-fields [role=status]");
  await expect(result).toContainText(text);
  console.log("Advice", i, await result.textContent());
  await shot(thread ? "thread-advice" : denied ? "denied" : "advice-" + i + "-" + job);
  expect(advice).toHaveLength(count + (denied ? 0 : 1));
  if (!denied) {
    expect(advice.at(-1).port).toBe(String(hosts[i].port));
    expect(advice.at(-1).search).toBe("?job=" + job + "&writer=");
  }
  expect(writes.slice(before)).toEqual([]);
  await esc();
};
const send = async i => {
  await composer.fill("@codex private " + i);
  await composer.press("Enter");
  await p.getByText("Result " + i,{exact:true}).first().waitFor();
  expect(launches).toHaveLength(i + 1);
  const [port, body] = launches[i];
  expect(port).toBe(String(hosts[i].port));
  expect(body.dir).toBe(hosts[i].home + "/work");
  const channels = await (await fetch("http://127.0.0.1:" + port + "/channels", {
    headers: {Authorization:"Bearer " + hosts[i].token},
  })).json();
  expect(channels.workspaces[body.dir].channels.find(c => c.id === body.channelId)?.name)
    .toMatch(i ? /^backend-[a-f0-9]{8}$/ : /^inherited$/);
};
try {
  await p.goto("http://localhost:5187/?server=claude1");
  await settings.waitFor();
  await p.emulateMedia({ colorScheme: "dark" });
  await p.setViewportSize({width:1440,height:840});
  for (const i of [1,0]) {
    await p.locator(".ws-add").click();
    await p.getByLabel("Server",{exact:true}).selectOption(i ? "Urby" : "claude1");
    const path = p.getByPlaceholder("Type a folder path", {exact:false});
    await path.fill("~/work");
    await expect(p.locator(".newsession .run-preview")).toContainText(hosts[i].home + "/work");
    if (!i) await shot("folder");
    await path.press("Enter");
    await expect(p.locator(".run-location:visible")).toContainText(i ? "Urby" : "claude1");
    if (i) {
      await newChannel("design");
      await expect(p.locator(".create-channel")).toContainText("Saved and run on Urby");
      await shot("channel-single");
      await p.getByRole("button", {name:"Cancel", exact:true}).click();
      await expect(p.locator(".create-channel")).toHaveCount(0);
    }
  }
  await settings.click();
  await expect(first).toContainText("claude1");
  await expect(p.locator(".run-workspace:visible")).toHaveCount(1);
  await p.getByLabel("Workspace", {exact:true}).selectOption({index:1});
  await expect(first).toContainText("Workspace files · Urby");
  await p.getByLabel("Workspace", {exact:true}).selectOption({index:0});
  await shot("settings");
  await esc();
  await (await newChannel("inherited")).press("Enter");
  await expect(p.locator(".ch-topbar-name:visible")).toContainText("inherited");
  await composer.fill("@codex private 0");
  await p.getByRole("button",{name:"Attach files"}).click();
  await suggest(0, "Try Opus. It was fastest in local tests. Fallback: Astra 7.");
  const limit = hosts[0].home + "/daemon/usage/limits/one.json";
  renameSync(limit, limit + ".saved");
  try {
    await suggest(0, "No recent weekly limit", {job:"plan"});
  } finally { renameSync(limit + ".saved", limit); }
  await expect(composer).toHaveText("@codex private 0");
  await p.getByRole("button",{name:"Remove draft.txt"}).click();
  await send(0);
  await expect(p.locator(".thread-head .run-location:visible")).toHaveText("claude1");
  await shot("same-server");
  const cancelled = await newChannel("cancelled");
  await expect(p.getByLabel("Run new sessions on").locator("option:checked")).toHaveText("claude1 (default)");
  await p.locator(".create-channel select").selectOption({index:2});
  await cancelled.press("Escape");
  expect(await p.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith("blimp.runOn.")))).toEqual([]);
  await expect(p.locator(".ch-row-main:visible").filter({hasText:"cancelled"})).toHaveCount(0);
  const input = await newChannel("backend");
  await p.locator(".create-channel select").selectOption({ index:2 });
  const create = p.getByRole("dialog", { name: "New channel" });
  await expect(create).toBeVisible();
  await expect(create).toContainText("claude1");
  await expect(create).toContainText(hosts[1].home + "/work");
  await shot("channel");
  await input.press("Enter");
  await p.getByRole("button",{name:"Open private channel on Urby"}).waitFor();
  await suggest(1, "Try Astra 7. Tested fallback");
  await p.getByRole("button",{name:"Open private channel on Urby"}).click();
  await expect(p.locator(".run-location:visible")).toHaveAttribute("title", /#backend from claude1/);
  await send(1);
  await p.getByLabel("work on claude1").click();
  await p.locator(".ch-thread-main:visible").first().click();
  await p.keyboard.press("Meta+,");
  await first.getByLabel("Workspace default",{exact:true}).selectOption({index:1});
  await expect(first).toContainText("Current session · claude1");
  await expect(first.locator(".run-channel").first().locator("option:checked")).toHaveText("Urby (default)");
  await shot("different");
  await esc();
  await p.reload();
  const server = p.locator(".thread-head .run-location:visible");
  await expect(server).toContainText("claude1");
  await expect(server).toContainText("Urby");
  await expect(p.locator(".run-strip")).toHaveCount(0);
  await expect(p.locator(".ch-thread-main:visible").first()).toBeVisible();
  await shot("session");
  await p.setViewportSize({width:800,height:600});
  const toolbar = p.locator(".thread-head:visible");
  await expect(toolbar.locator(".globe-btn")).toBeInViewport({ratio:1});
  expect(await toolbar.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await shot("compact");
  await server.click();
  await expect(first.locator(".run-channel").first().locator("option:checked")).toHaveText("Urby (default)");
  await shot("narrow");
  await esc();
  const reply = p.locator(".thread-shell:visible [role=textbox][aria-label=Message]");
  await suggest(0, "Try Opus.", {thread:true});
  await reply.fill("stay here");
  await reply.press("Enter");
  await p.getByText("Result 2",{exact:true}).first().waitFor();
  await p.keyboard.press("Meta+1");
  await settings.click();
  await p.locator(".settings-nav").getByRole("button",{name:"Workspaces"}).click();
  await shot("overview");
  await esc();
  await p.getByLabel("work on Urby").click({button:"right"});
  await p.getByRole("menuitem",{name:"Workspace settings"}).click();
  await expect(first).toContainText("Workspace files · Urby");
  await esc();
  await p.getByLabel("work on claude1").click();
  const backend = p.locator(".ch-row-main:visible").filter({hasText:"backend"});
  await backend.click({button:"right"});
  await p.getByRole("menuitem",{name:"Channel settings"}).click();
  await expect(first.locator(".run-channel").first()).toContainText("#backend");
  await first.getByLabel("#backend", {exact:true}).selectOption({index:0});
  await expect(first.locator(".run-channel").first().locator("option:checked")).toHaveText("Urby (default)");
  await first.getByLabel("Workspace default",{exact:true}).selectOption({index:0});
  await esc();
  await backend.click();
  await composer.fill("do not forward");
  const other = await ctx.newPage();
  await other.goto(p.url());
  await other.getByRole("button",{name:"Settings",exact:true}).click();
  const otherSetting = other.locator(".run-workspace").first().getByLabel("Workspace default",{exact:true});
  await otherSetting.selectOption({index:1});
  const prepare = p.getByRole("button",{name:"Open private channel on Urby"});
  await expect(prepare).toBeVisible();
  await expect(composer).toHaveCount(0);
  await otherSetting.selectOption({index:0});
  await expect(composer).toHaveText("do not forward");
  await otherSetting.selectOption({index:1});
  await other.close();
  const fs = "http://127.0.0.1:" + hosts[1].port + "/fs/list**";
  await p.route(fs, r => r.fulfill({status:403,json:{error:"Folder access revoked"}}));
  await suggest(1, "Can’t confirm access", {denied:true});
  await prepare.click();
  await expect(p.locator(".run-gate:visible")).toContainText("access revoked");
  await p.unroute(fs);
  await p.evaluate(() => sessionStorage.offline = "1");
  await p.reload();
  await expect(p.locator(".run-gate:visible")).toContainText("Urby · offline");
  await expect(composer).toHaveCount(0);
  await p.evaluate(() => sessionStorage.single = "1");
  await p.reload();
  await expect(p.locator(".run-gate:visible")).toContainText("Urby · access missing");
  await p.locator(".ws-add").click();
  await expect(p.getByLabel("Server",{exact:true}).locator("option")).toHaveCount(1);
  await p.getByRole("tab",{name:"Browse"}).click();
  await p.locator(".newsession").getByRole("button",{name:"New folder",exact:true}).click();
  const folder = p.getByLabel("New folder name");
  await folder.fill("sample");
  await expect(p.locator(".newsession .run-preview")).toContainText(hosts[0].home + "/sample");
  await folder.press("Enter");
  await expect(p.locator(".browse-path")).toContainText("sample");
  expect(launches).toHaveLength(2);
  expect(errors).toEqual([]);
} catch (e) {
  console.error(errors, (await p.locator("body").innerText()).slice(-1300));
  throw e;
} finally {
  await ctx.unrouteAll({behavior:"wait"});
  await browser.close();
}
