import { strict as assert } from "node:assert";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
const { chromium, expect } = createRequire(new URL("../app/package.json", import.meta.url))("@playwright/test");
const { reference, host, owner, workspace, code, url } = JSON.parse(process.env.FIXTURE);
const browser = await chromium.launch({ args: ["--disable-3d-apis"] });
const errors = [];
async function run(reference) {
  const dir = reference || "collaboration/desktop/dist";
  const ctx = await browser.newContext({ permissions:["local-network-access"], viewport:{width:1471,height:843}, colorScheme:"dark" });
  const p = await ctx.newPage();
  p.setDefaultTimeout(8000);
  p.on("pageerror", e => errors.push(e.message));
  p.on("request", r => {
    const u = new URL(r.url());
    if (u.pathname.startsWith("/workspaces/") || u.pathname.startsWith("/projects")) errors.push("shared request");
  });
  p.on("websocket", ws => {
    const u = new URL(ws.url());
    if (u.port !== String(host.port) || (!reference && u.searchParams.has("token"))) errors.push("invalid socket");
  });
  await p.addInitScript(({ host, owner, workspace, reference }) => {
    window.isTauri = true;
    const server = "urby-" + owner;
    const tabs = [null, host.home + "/alpha", host.home + "/beta"].map(dir => ({server, dir, panes:[], focus:0, groups:[]}));
    const layout = {tabs, active:1, show:{files:false,editor:true,term:true,sessions:true}};
    window.__blimpInit = new URLSearchParams({layout:JSON.stringify(layout)}).toString();
    window.__TAURI_INTERNALS__ = {
      async invoke(cmd, args) {
        if (cmd === "read_execution") return [owner, workspace, host.token, host.home, host.port].join("\n");
        if (cmd === "connect") {
          if (!reference) throw Error("Personal connection attempted");
          return {...host, id:server};
        }
        if (cmd === "plugin:store|get") {
          const value = { servers:[{host:server,name:"Urby"}], settings:{terminalFontSize:14,editorFontSize:14} }[args.key];
          return [value, !!value];
        }
        return null;
      },
      transformCallback() {}, unregisterCallback() {}, metadata:{currentWindow:{label:"main"},currentWebview:{label:"main"}},
    };
  }, { host, owner, workspace, reference });
  await p.route(url + "/**", async r => {
    const path = new URL(r.request().url()).pathname;
    if (path === "/") return r.fulfill({path:dir + "/index.html"});
    if (path.startsWith("/assets/MultiplayerApp") && path.endsWith(".js")) {
      const js = readFileSync(dir + path, "utf8");
      return r.fulfill({contentType:"application/javascript", body:js.replace(String.raw`\/var\/lib\/[a-z0-9-]+`, host.home.split("/").slice(0,-1).join("\\/"))});
    }
    if (path.startsWith("/assets/")) return r.fulfill({path:dir + path});
    return r.continue();
  });
  try {
    await p.goto(url);
    if (!reference) {
      await p.getByPlaceholder("Device code").fill(code);
      await p.getByRole("button",{name:"Sign in", exact:true}).click();
    }
    const composer = p.locator(".ch-composer-textarea:visible");
    await composer.waitFor();
    await p.locator(".mp-status:visible, .ch-topbar-btn[aria-label=Jobs]:visible").first().waitFor();
    await p.evaluate(() => document.fonts.ready);
    if (!reference) await expect(p.locator(".mp-status")).toHaveCount(0);
    await expect(p.locator(".sb-usage")).toContainText("$0");
    if (process.env.SHOTS) await p.screenshot({path:process.env.SHOTS + (reference ? "/reference.png" : "/dev.png"), animations:"disabled"});
    const tiles = p.locator("[data-ws-tile]");
    await expect(tiles).toHaveCount(2);
    await composer.fill("solo draft");
    await tiles.last().click();
    await expect(composer).toHaveText("");
    await tiles.first().click();
    await expect(composer).toHaveText("solo draft");
    await tiles.last().click({button:"right"});
    await p.getByRole("menu").waitFor();
    await p.keyboard.press("Escape");
    await p.getByRole("button",{name:"Settings", exact:true}).click();
    await p.locator(".settings-nav").waitFor();
    await p.keyboard.press("Escape");
    await p.locator(".ws-rail").getByRole("button",{name:"Usage", exact:true}).click();
    await p.locator(".usage-body").waitFor();
    await p.keyboard.press("Escape");
    if (!reference) {
      await p.getByRole("button",{name:"Manage Servers"}).click();
      await p.getByRole("button",{name:"Open Shared Workspace…"}).waitFor();
      await expect(p.getByRole("button",{name:"Remove…"})).toHaveCount(0);
      await p.keyboard.press("Escape");
    }
    await composer.fill("@codex solo fixture");
    await composer.press("Enter");
    const view = p.locator(".view-switch:visible");
    await view.getByRole("button",{name:"Terminal"}).click();
    await p.locator(".xterm:visible").first().waitFor();
    await tiles.last().click();
    await tiles.first().click();
    await p.locator(".xterm:visible").first().waitFor();
    await view.getByRole("button",{name:"Chat"}).click();
    await p.getByText("Result solo",{exact:true}).first().waitFor();
    assert.equal(readFileSync(host.home + "/alpha/fixture","utf8"), "alpha by solo");
    assert.equal(readFileSync(host.home + "/beta/fixture","utf8"), "beta");
    await p.keyboard.press("Meta+b");
    await p.locator(".tree:visible").getByText("fixture",{exact:true}).click();
    const editor = p.locator(".monaco-editor:visible .view-lines").first();
    await expect(editor).toContainText("alpha by solo");
    await editor.click();
    await p.keyboard.press("Control+End");
    await p.keyboard.type(" saved");
    await p.keyboard.press("Meta+s");
    await expect.poll(() => readFileSync(host.home + "/alpha/fixture","utf8")).toBe("alpha by solo saved");
    await tiles.last().click();
    await tiles.first().click();
    await expect(editor).toContainText("saved");
    await p.reload();
    await p.getByText("Result solo",{exact:true}).first().waitFor();
    console.log(reference ? "Release" : "Dev", "two projects, draft, menus, usage, settings, private launch, terminal, chat, file save and reload passed");
  } catch (e) {
    console.error(errors, (await p.locator("body").innerText()).slice(-500));
    throw e;
  } finally {
    await p.unrouteAll({behavior:"wait"});
    await ctx.close();
  }
}
try {
  await run(reference);
  assert.deepEqual(errors, []);
} finally { await browser.close(); }
