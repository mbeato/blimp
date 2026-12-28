import { strict as assert } from "node:assert";
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
const { chromium, expect } = createRequire(new URL("../app/package.json", import.meta.url))("@playwright/test");
const { url, browserGuest, workspace, max, a, b, rejoin, switchInvite, codes } = JSON.parse(process.env.FIXTURE);
const output = process.env.SCREENSHOTS || "/tmp/blimp-phase5-shots";
mkdirSync(output, { recursive: true });
const browser = await chromium.launch();
const errors = [], clients = [], calls = [], frames = [], thirdFrames = [];
let signedIn = false, removed = false;
const session = { name: "flight", kind: "codex", harness: "codex", chat: true, pid: 1, clients: 1, created: Date.now()/1000,
  dir: "/var/lib/blimp-max/blimp-dev/work", title: "Private roadmap", cmd: "", state: "done", status: "", channelId: "general" };

async function profile(index) {
  const web = browserGuest && index > 0;
  const page = await browser.newPage({ permissions: ["local-network-access"], viewport: { width: 1280, height: 800 }, colorScheme: "dark" });
  clients.push(page);
  page.setDefaultTimeout(5000);
  page.on("request", r => {
    if (new URL(r.url()).pathname.startsWith("/specs/")) errors.push("Shared UI requested private workflows");
  });
  page.on("pageerror", e => { errors.push(e.message); console.log(e.stack?.slice(0,500)); });
  page.on("console", e => { if (e.type() === "error") console.log(e.text().replace(/ticket=[a-z0-9-]+/g,"redacted").slice(0,350)); });
  page.on("response", r => {
    if (r.status() !== 404) return;
    const path = new URL(r.url()).pathname;
    if (index === 1 && removed && path === "/workspaces/" + workspace + "/events") return;
    errors.push("Unexpected missing route " + index + " " + path.split("/").at(-1));
  });
  await page.route(url + "/**", async r => {
    const path = new URL(r.request().url()).pathname;
    if (path === "/favicon.ico") return r.fulfill({ status: 204 });
    if (web && (path === "/app" || path.startsWith("/assets/"))) return r.continue();
    if (path === "/" || path.startsWith("/assets/")) return r.fulfill({ path: "collaboration/desktop/dist" + (path === "/" ? "/index.html" : path) });
    if (!index || r.request().url().includes("?ticket=")) return r.continue();
    const response = await r.fetch();
    frames.push(await response.text());
    if (index === 1 && /design|The new layout is ready for review.|Typography review/.test(await response.text())) errors.push("channel response leak");
    if (index === 3) thirdFrames.push(await response.text());
    await r.fulfill({ response });
  });
  const port = 17429 + index;
  const base = "http://127.0.0.1:" + port;
  const home = index ? "/var/lib/blimp-guest/blimp-dev" : "/var/lib/blimp-max/blimp-dev";
  const token = (index ? "b" : "a").repeat(64);
  const user = index ? a.user : max.user;
  let events, running = false;
  page.on("websocket", ws => {
    if (/token=|[ab]{64}/.test(ws.url())) errors.push("credential in URL");
    if (ws.url().startsWith(url.replace("http:", "ws:"))) {
      ws.on("framereceived", e => {
        if (index === 3) thirdFrames.push(String(e.payload));
        if (index === 1 && /design|The new layout is ready for review.|Typography review/.test(String(e.payload))) errors.push("channel event leak");
      });
      return;
    }
    if (index === 2 || !ws.url().startsWith(base.replace("http:", "ws:"))) errors.push("wrong daemon");
  });
  if (index < 2 && !web) {
    await page.addInitScript(config => {
      window.isTauri = true;
      window.__TAURI_INTERNALS__ = { invoke: async (cmd, args) => cmd === "read_execution" && args.owner === config.split("\n")[0] ? config : null,
        transformCallback() {}, unregisterCallback() {}, metadata: { currentWindow: { label: "pilot" } } };
    }, [user.id, workspace, token, home, port].join("\n"));
    await page.route(base + "/**", async r => {
      const path = new URL(r.request().url()).pathname;
      if (r.request().method() !== "OPTIONS" && r.request().headers().authorization !== "Bearer " + token)
        errors.push("wrong daemon account");
      let json = {};
      if (path === "/health") json = { home, owner: user.id, workspace, providerChanged:false, projectProtocol:2 };
      if (path === "/kinds") json = [{ id: "codex", label: "Codex", available: true, note: index && !signedIn ? "not signed in" : "signed in" }];
      if (path === "/models") json = { groups: [{ harness: "codex", options: [
        { kind: "codex", label: "GPT-6.3-Astra", model: "gpt-6.3-astra", pill: "Astra" },
      ] }] };
      if (path === "/sessions" && r.request().method() === "GET") json = running ? [{ ...session, dir: home + "/work" }] : [];
      if (path.startsWith("/fs")) json = { files: ["Steph", "flight.ts"] };
      if (r.request().method() === "DELETE") {
        assert.equal(index, 0);
        assert.equal(path, "/sessions/flight");
        assert.equal(running, true);
        running = false;
        events.send(JSON.stringify({ type: "sessions", sessions: [] }));
      }
      const deliver = async (ticket, state, fields = {}) => {
        const res = await fetch(url + "/project-events", { method: "POST", headers: { Authorization: "Bearer " + ticket },
          body: JSON.stringify({ state, owner: user.id, workspace, ...fields }) });
        assert.equal(res.status, 200);
        return res.json();
      };
      if (path === "/projects/input") {
        const { ticket, prompt, created, pid } = r.request().postDataJSON();
        assert.equal(index, 0);
        assert.equal(prompt, "And next?");
        assert.equal(created, session.created);
        assert.equal(pid, session.pid);
        assert.equal((await deliver(ticket, "claim")).thread, session.project);
        await deliver(ticket, "running", { index: 1, text: "Check the results." + " Notes.".repeat(1250) });
        await deliver(ticket, "done", { index: 2 });
      }
      if (path === "/projects") {
        const body = r.request().postDataJSON();
        assert.equal(body.dir, home + "/work");
        assert.equal(body.channelId, "general");
        assert.equal(body.model, "gpt-6.3-astra");
        assert.equal(body.prompt, "Plan the rollout");
        session.project = (await deliver(body.ticket, "claim")).thread;
        await deliver(body.ticket, "running", { index: 1, text: "Start with one group." });
        await deliver(body.ticket, "done", { index: 2 });
        calls.push(index);
        running = true;
        events.send(JSON.stringify({ type: "sessions", sessions: [{ ...session, dir: home + "/work" }] }));
        json = { name: session.name };
      }
      await r.fulfill({ json, headers: { "Access-Control-Allow-Origin": "*" } });
    });
    await page.routeWebSocket("ws://127.0.0.1:" + port + "/**", ws => {
      const path = new URL(ws.url()).pathname;
      const send = data => ws.send(JSON.stringify(data));
      if (path === "/events") {
        events = ws;
        send({ type: "sessions", sessions: running ? [{ ...session, dir: home + "/work" }] : [] });
        send({ type: "channels", workspaces: {}, bindings: {} });
      }
      if (path.endsWith("/chat")) {
        send({ type: "history", messages: [{ id: "old", role: "user", text: "Private history", at: Date.now()-50000 }] });
        send({type: "append", messages: [
          {id:"1", role:"user", text:"Plan the rollout", at:Date.now()},
          {id:"2", role:"assistant", text:"Start with one group.", at:Date.now()+1},
        ]});
        ws.onMessage(raw => {
          const msg = JSON.parse(raw);
          if (msg.type !== "input") return;
          errors.push("Unexpected private input");
        });
      }
    });
  } else {
    page.on("request", r => { if (new URL(r.url()).origin !== url) errors.push("guest execution request"); });
    page.on("websocket", ws => {
      if (!ws.url().startsWith(url.replace("http:", "ws:"))) errors.push("guest execution socket");
      ws.on("framereceived", e => frames.push(String(e.payload)));
    });
  }
  await page.goto(web ? url + "/app" : url);
  await page.getByPlaceholder("Device code").fill(codes[index]);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.locator(".ch-composer-textarea").waitFor();
  return page;
}
const channel = p => p.locator(".ch-composer-textarea");
const chat = p => p.locator(".thread-shell:visible [role=textbox][aria-label=Message]");
async function pick(p, box, text, person = a) {
  await box.fill("@" + person.user.name);
  await p.getByRole("option").filter({ hasText: person.user.id.slice(0,6) }).click();
  await box.pressSequentially(text);
  await box.press("Enter");
}
const button = (p, name) => p.getByRole("button", { name, exact: true });
const participants = p => p.getByRole("button", { name: /^Participants ·/ }).click();
async function channelSettings(p, name, keyboard = false) {
  const item = p.locator(".ch-row-main").filter({ hasText: name });
  if (keyboard) await item.press("Shift+F10");
  else await item.click({ button: "right" });
  const menu = p.getByRole("menu", { name: "#" + name });
  await menu.getByRole("menuitem", { name: "Channel settings" }).click();
  await p.getByRole("dialog", { name: "Channel settings · #" + name }).waitFor();
}
const row = (p, person) => p.locator(".mp-member").filter({ hasText: person.user.id.slice(0,6) });
const thread = p => p.locator(".ch-thread-main").filter({ hasText: "Mobile layout" });
const design = p => p.locator(".ch-row-main").filter({ hasText: "design" });
const shot = (p, name) => p.screenshot({ path: output + "/" + name + ".png" });
try {
  const owner = await profile(0), alex = await profile(1), member = await profile(2), third = await profile(3);
  await owner.getByText("Private execution connected", { exact: false }).waitFor();
  await channel(owner).fill("@astra Plan the rollout");
  await channel(owner).press("Enter");
  await owner.getByText("Private history").waitFor();
  assert.equal(await owner.locator(".spec-panel, .spec-progress, .spec-suggestion").count(), 0);
  assert.equal(calls.length, 1);
  await chat(owner).fill("@Steph");
  await owner.locator(".chat-mention-item").filter({ hasText: "Steph" }).nth(1).click();
  assert.equal((await chat(owner).textContent()).trim(), "@Steph");
  await expect(owner.locator(".thread-shell:visible .chat-send")).toHaveAttribute("title", /#general/);
  await owner.locator(".ch-row-main[data-channel-id=general]").click();
  await owner.locator(".ch-msg-thread").filter({hasText:"Plan the rollout"}).waitFor();
  assert.equal(await owner.locator(".ch-thread-main").count(), 1);
  assert.equal(await owner.getByText("Private",{exact:true}).count(),0);
  await shot(owner, "model-channel");
  const project = p => p.locator(".ch-thread-main").filter({hasText:"Plan the rollout"});
  await project(member).click();
  await member.getByText(/Start with one group/).first().waitFor();
  await project(third).waitFor();
  const close = row => row.locator("..").locator(".ch-thread-x").click();
  const card = (p, title) => p.locator(".ch-msg-thread").filter({hasText:title});
  await close(project(member));
  await project(member).waitFor({ state: "detached" });
  await card(member, "Plan the rollout").getByText("Archived").waitFor();
  await project(third).waitFor();
  await project(owner).click();
  await chat(owner).fill("And next?");
  await chat(owner).press("Enter");
  await project(member).click();
  await member.getByText(/Check the results/).first().waitFor();
  await channelSettings(member, "general");
  assert.equal(await button(member, "Private").isDisabled(), true);
  await member.keyboard.press("Escape");
  await channelSettings(owner, "general");
  assert.equal(await button(owner, "Public").getAttribute("aria-pressed"), "true");
  await shot(owner, "channel-settings");
  await button(owner, "Private").click();
  await button(owner, "Cancel").click();
  assert.equal(await button(owner, "Public").getAttribute("aria-pressed"), "true");
  await button(owner, "Private").click();
  await button(owner, "Confirm private").click();
  await project(third).waitFor({state:"detached"});
  await project(member).waitFor({state:"detached"});
  await row(owner,b).getByText("Add to channel").click();
  await project(member).click();
  await member.getByText(/Start with one group/).first().waitFor();
  assert.equal(await project(third).count(), 0);
  assert.doesNotMatch(await member.locator("body").innerText(),/Private history|Private roadmap/);
  await row(owner,b).getByText("Remove").click();
  await project(member).waitFor({state:"detached"});
  await button(owner, "Done").click();
  await owner.reload();
  await owner.getByText("Private execution connected", {exact:false}).waitFor();
  await project(owner).click();
  await owner.getByText("Private history").waitFor();
  assert.equal(await owner.locator(".ch-thread-main").count(), 1);
  await close(project(owner));
  await card(owner, "Plan the rollout").getByText("Archived").waitFor();
  await project(owner).waitFor({ state: "detached" });
  await button(owner, "New session").click();
  const blank = owner.locator(".ch-thread-main").filter({hasText:"New session"});
  await blank.hover();
  await shot(owner, "close-session");
  await close(blank);
  await blank.waitFor({ state: "detached" });
  await owner.reload();
  await card(owner, "New session").getByText("Archived").waitFor();
  assert.equal(await owner.locator(".ch-thread-main").count(), 0);
  await card(owner, "New session").click();
  await blank.waitFor();
  await owner.locator(".ch-row-main[data-channel-id=general]").click();
  await owner.locator(".ch-section-add").click();
  await owner.getByLabel("New channel name").fill("design");
  await owner.getByLabel("New channel name").press("Enter");
  await design(owner).click();
  const held = Promise.withResolvers();
  const posted = owner.waitForRequest(r => r.url().endsWith("/messages") && r.method() === "POST");
  await owner.route("**/channels/*/messages", async route => {
    const response = await route.fetch();
    await held.promise;
    await route.fulfill({ response });
  }, { times: 1 });
  await channel(owner).fill("The new layout is ready for review.");
  await channel(owner).press("Enter");
  await posted;
  await owner.locator(".ch-row-main[data-channel-id=general]").click();
  await channel(owner).fill("Separate draft");
  const received = owner.waitForResponse(r => r.url().endsWith("/messages") && r.request().method() === "POST");
  held.resolve();
  await received;
  await expect(channel(owner)).toHaveText("Separate draft");
  await channel(owner).fill("");
  await design(owner).click();
  await expect(channel(owner)).toHaveText("");
  await button(owner, "New session").click();
  await chat(owner).fill("Typography review");
  await chat(owner).press("Enter");
  await design(owner).click();
  await pick(owner, channel(owner), "the release is ready", b);
  await button(owner, "Add to channel").waitFor();
  assert.equal(await design(member).count(), 0);
  await button(owner, "Add to channel").click();
  await design(member).waitFor();
  await member.getByText("The new layout is ready for review.").waitFor();
  await member.locator(".ch-thread-main").filter({hasText:"Typography review"}).waitFor();
  assert.match(await channel(owner).textContent(), /release is ready/);
  await channel(owner).press("Enter");
  await member.getByText(/release is ready/).waitFor();
  await member.goto("about:blank");
  await owner.getByText(/release is ready/).waitFor();
  await participants(owner);
  await shot(owner, "channel");
  await button(owner, "Done").click();
  await owner.getByRole("button", { name: "New session in #design" }).click();
  await member.goto(browserGuest ? url + "/app" : url);
  await member.locator(".ch-thread-main").filter({hasText:"New session"}).waitFor();
  await chat(owner).fill("Mobile layout");
  await chat(owner).press("Enter");
  await thread(owner).waitFor();
  await pick(owner, chat(owner), "can you look at this?");
  await button(owner, "Add to session").waitFor();
  assert.equal(await alex.locator(".ch-thread-main").count(), 0);
  await button(owner, "Add to session").click();
  await alex.locator(".ch-thread-main").waitFor();
  assert.match(await chat(owner).textContent(), /look at this/);
  await chat(owner).press("Enter");
  await alex.getByLabel("Unread session mention").waitFor();
  await thread(alex).click();
  await alex.locator(".thread-shell:visible").getByText(/can you look at this/).last().waitFor();
  await alex.locator(".thread-shell:visible").getByText(/Mobile layout/).last().waitFor();
  await participants(owner);
  await row(owner, a).getByText("Added directly").waitFor();
  await row(owner, b).getByText("Via #design").waitFor();
  await shot(owner, "session");
  await button(owner, "Done").click();
  await participants(alex);
  await row(alex, b).getByText("Via channel").waitFor();
  await button(alex, "Done").click();
  assert.doesNotMatch(await alex.locator("body").innerText(), /general|design|Typography review|shared-[a-f0-9]|blimp-max/);
  await chat(alex).fill("Yes, can we check the tests?");
  await chat(alex).press("Enter");
  await owner.getByText(/can we check the tests/).waitFor();
  assert.equal(calls.length, 1);
  await chat(alex).fill("@codex Alex asks which tests passed");
  await chat(alex).press("Enter");
  await alex.getByText("Sign in to Codex below.", { exact: true }).first().waitFor();
  assert.match(await chat(alex).textContent(), /which tests/);
  if (browserGuest) {
    await alex.getByRole("button", { name: "Sign in to Codex" }).click();
    await alex.getByText("TEST-1234", { exact: true }).waitFor();
    assert.equal(await alex.getByRole("link", {name:"Open Codex sign-in"}).getAttribute("href"), "https://auth.openai.com/codex/device");
    await alex.getByText("TEST-1234", { exact: true }).waitFor({state: "detached"});
    assert.match(await chat(alex).textContent(), /which tests/);
    assert.equal(await third.getByRole("button", {name:"Sign in to Codex"}).count(), 0);
  }
  signedIn = true;
  await alex.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(alex.locator(".thread-shell:visible .chat-send")).toHaveAttribute("title", /Shared text only/);
  await owner.goto("about:blank");
  await chat(alex).press("Enter");
  await alex.getByText(/All three checks passed/).waitFor();
  await owner.goto(url);
  await owner.getByText("Private execution connected", { exact: false }).waitFor();
  await thread(owner).click();
  await owner.getByText(/All three checks passed/).waitFor();
  await chat(owner).fill("@codex Check the test results");
  await chat(owner).press("Enter");
  await alex.getByText(/Simulated reply/).waitFor();
  assert.deepEqual(calls, [0]);
  assert.equal(await alex.getByRole("button", { name: "Terminal" }).count(), 0);
  await chat(owner).fill("@codex Check the build");
  await chat(alex).fill("@codex Alex asks about the build");
  await Promise.all([chat(alex).press("Enter"), chat(owner).press("Enter")]);
  for (const p of [owner, alex]) {
    await p.getByText(/All three checks passed/).nth(1).waitFor();
    await p.getByText(/Simulated reply/).nth(1).waitFor();
    assert.equal(await p.getByText(/Codex · Reply to #/).count(), 4);
  }
  await shot(alex, "session-only");
  await alex.reload();
  await thread(alex).click();
  await alex.getByText(/Simulated reply/).first().waitFor();
  assert.equal(await third.locator(".ch-thread-main").count(), 0);
  await participants(owner);
  await row(owner, b).getByText("Add directly").click();
  await row(owner, b).getByText(/Via #design · Added directly/).waitFor();
  await button(owner, "Done").click();
  await design(owner).click();
  await participants(owner);
  await row(owner, b).getByText("Remove").click();
  await design(member).waitFor({state:"detached"});
  await thread(member).click();
  await member.getByText(/Simulated reply/).first().waitFor();
  await button(owner, "Done").click();
  await thread(owner).click();
  await participants(owner);
  await row(owner,b).getByText("Remove direct").click();
  await member.locator(".mp-empty").waitFor();
  await button(owner, "Done").click();
  await button(owner, "Workspace").click();
  const account = owner.locator(".mp-member").filter({ hasText: a.user.id.slice(0, 6) });
  await account.getByText("Remove").click();
  removed = true;
  await account.getByText("Confirm removal").click();
  await alex.getByRole("heading", { name: "Join a workspace" }).waitFor();
  assert.deepEqual(calls, [0]);
  assert.doesNotMatch(thirdFrames.join(" "), /can you look|Simulated reply|All three checks|Private history|Private roadmap/);
  await alex.locator(".ws-add").click();
  await alex.getByPlaceholder("Invitation").fill(rejoin);
  await alex.getByRole("dialog").getByRole("button", { name:"Join workspace" }).click();
  await alex.locator(".mp-empty").waitFor();
  assert.equal(await thread(alex).count(), 0);
  await button(alex, "Workspace").click();
  await button(alex, "Sign out").click();
  await alex.getByText("Use an invitation").click();
  await alex.getByPlaceholder("Display name").fill("Steph");
  await alex.getByPlaceholder("Invitation").fill(switchInvite);
  await alex.getByRole("button", { name: "Join workspace" }).click();
  await alex.getByText(/Messages only/).waitFor();
  assert.equal(await alex.locator(".ch-thread-main").count(), 0);
  assert.equal(await alex.locator(".ch-row-main").count(), 0);
  await owner.getByText(/Simulated reply/).first().waitFor();
  assert.deepEqual(calls, [0]);
  assert.doesNotMatch(frames.join(" "), /Private roadmap|Private history|raw-private-data|blimp-max|a{64}/);
  assert.doesNotMatch(thirdFrames.join(" "), /TEST-1234|auth.openai.com/);
  await button(owner, "Done").click();
  const createSpace = await fetch(url + "/workspaces", { method:"POST", headers:{ Authorization:"Bearer " + max.token },
    body:JSON.stringify({ name:"Studio" }) });
  assert.equal(createSpace.status, 201);
  await owner.reload();
  const tile = (p, name) => p.locator("[data-ws-tile][aria-label^='" + name + "']");
  await tile(owner, "Studio").click();
  const room = (p, name) => p.locator(".ch-row-main").filter({ hasText:name });
  async function create(name, visibility) {
    await owner.locator(".ch-section-add").click();
    await owner.getByLabel("New channel name").fill(name);
    await owner.getByRole("radio", { name:visibility, exact:true }).check();
    await button(owner, "Create channel").click();
    await room(owner, name).click();
  }
  await create("design", "Public");
  await channel(owner).fill("Review the navigation");
  await channel(owner).press("Enter");
  await button(owner, "New session").click();
  await chat(owner).fill("Choose icons");
  await chat(owner).press("Enter");
  await owner.locator(".ch-thread-main").filter({hasText:"Choose icons"}).waitFor();
  await create("launch", "Private");
  await owner.getByLabel("Private channel").first().waitFor();
  await channel(owner).fill("Confidential checklist");
  await channel(owner).press("Enter");
  await button(owner, "Workspace").click();
  await button(owner, "Create invitation").click();
  const invitation = await owner.getByLabel("Single-use invitation").inputValue();
  await shot(owner, "invite");
  await button(owner, "Done").click();
  await member.locator(".ws-add").click();
  const join = member.getByRole("dialog", { name:"Join workspace" });
  assert.equal(await join.getByPlaceholder("Display name").count(), 0);
  await join.getByPlaceholder("Invitation").fill("https://other.invalid");
  await join.getByRole("button", { name:"Join workspace" }).click();
  await join.getByText("Invalid invitation for this server.").waitFor();
  await join.getByPlaceholder("Invitation").fill(invitation);
  await shot(member, "join");
  await join.getByRole("button", { name:"Join workspace" }).click();
  await room(member, "design").click();
  await member.getByText("Review the navigation").waitFor();
  await member.locator(".ch-thread-main").filter({hasText:"Choose icons"}).click();
  await chat(member).fill("I like the compass");
  await chat(member).press("Enter");
  await owner.locator(".ch-thread-main").filter({hasText:"Choose icons"}).click();
  await owner.getByText(/I like the compass/).first().waitFor();
  await room(member, "design").click();
  await channel(member).fill("Ready to go");
  await channel(member).press("Enter");
  await room(owner,"design").click();
  await owner.getByText("Ready to go").waitFor();
  await button(owner, "New session").click();
  await member.locator(".ch-thread-main").filter({hasText:"New session"}).waitFor();
  await create("reviews", "Public");
  await room(member, "reviews").waitFor();
  assert.equal(await room(member,"launch").count(), 0);
  await shot(member, "joined");
  await room(owner, "design").click();
  await channel(owner).fill("Keep my draft");
  await channelSettings(owner, "reviews", true);
  await owner.getByRole("dialog").getByText(/Everyone in this workspace/).waitFor();
  assert.equal(await button(owner, "Remove").count(), 0);
  await button(owner, "Private").click();
  await owner.getByText(/will keep channel access/).waitFor();
  await button(owner, "Confirm private").click();
  await room(member, "reviews").waitFor({state:"detached"});
  await button(owner, "Public").click();
  await owner.getByText(/future members/).waitFor();
  await button(owner, "Confirm public").click();
  await room(member, "reviews").waitFor();
  await tile(member, "Blimp").click();
  await member.locator(".mp-empty").waitFor();
  await tile(member, "Studio").click();
  await room(member, "design").waitFor();
  assert.doesNotMatch(frames.join(" "), /Confidential checklist|launch/);
  assert.doesNotMatch(thirdFrames.join(" "), /Choose icons|Ready to go|reviews/);
  await button(owner, "Done").click();
  assert.equal(await channel(owner).textContent(), "Keep my draft");
  await room(owner, "launch").click();
  await button(owner, "New session").click();
  await chat(owner).fill("Check the date");
  await chat(owner).press("Enter");
  await participants(owner);
  await row(owner,b).getByText("Add to session").click();
  const shared = member.locator(".ch-thread-main").filter({hasText:"Check the date"});
  await shared.click();
  await member.locator(".thread-shell:visible").getByText(/Check the date/).first().waitFor();
  assert.doesNotMatch(await member.locator("body").innerText(), /launch|Confidential checklist/);
  assert.doesNotMatch(frames.join(" "), /Confidential checklist|launch/);
  await button(owner, "Done").click();
  await room(owner, "launch").click();
  await participants(owner);
  await row(owner,b).getByText("Add to channel").click();
  await room(member, "launch").click();
  await member.getByText("Confidential checklist").waitFor();
  await row(owner,b).getByText("Remove").click();
  await room(member, "launch").waitFor({state:"detached"});
  await shared.click();
  await member.locator(".thread-shell:visible").getByText(/Check the date/).first().waitFor();
  assert.doesNotMatch(await member.locator("body").innerText(), /launch|Confidential checklist/);
  await shot(member, "direct");
  assert.deepEqual(errors, []);
  console.log("PASS · four profiles, two simulated providers, channels, session-only, owner offline, concurrent turns, privacy, reconnect, removal", output);
} catch(e) {
  for (const p of clients) console.log((await p.locator("body").innerText()).slice(-460));
  throw e;
} finally {
  await Promise.all(clients.map(page => page.unrouteAll({ behavior: "wait" })));
  await browser.close();
}
