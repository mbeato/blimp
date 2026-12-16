import { strict as assert } from "node:assert";
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
const { chromium, expect } = createRequire(new URL("../app/package.json", import.meta.url))("@playwright/test");
const { home, url, workspace, max, guest, port, token, codes } = JSON.parse(process.env.FIXTURE);
const browser = await chromium.launch();
const frames = [];
const profile = async (index, context) => {
  const page = await (context ?? await browser.newContext({ permissions: ["local-network-access"] })).newPage();
  page.setDefaultTimeout(7000);
  page.on("pageerror", e => console.error(e.message));
  page.on("websocket", ws => ws.on("socketerror", e => console.log("socket",new URL(ws.url()).pathname,e)));
  if (!index) {
    await page.addInitScript(config => {
      window.isTauri = true;
      window.__TAURI_INTERNALS__ = { invoke: async cmd => cmd === "read_execution" ? config : null,
        transformCallback() {}, unregisterCallback() {}, metadata: { currentWindow: { label: "pilot" } } };
    }, [max.user.id, workspace, token, home, port].join("\n"));
    await page.route(url + "/**", async route => {
      const path = new URL(route.request().url()).pathname;
      if (path === "/") return route.fulfill({ path: "collaboration/desktop/dist/index.html" });
      // Accept the disposable home instead of /var/lib in the desktop renderer only.
      if (path.startsWith("/assets/MultiplayerApp")) {
        const js = readFileSync("collaboration/desktop/dist" + path, "utf8");
        return route.fulfill({ contentType: "application/javascript", body: js.replace(String.raw`\/var\/lib\/[a-z0-9-]+`, home.split("/").slice(0,-1).join("\\/")) });
      }
      return route.continue();
    });
  } else {
    page.on("websocket", ws => ws.on("framereceived", e => frames.push(String(e.payload))));
    page.on("response", async r => {
      if (r.url().includes("/workspaces/")) frames.push(await r.text().catch(() => ""));
    });
  }
  await page.goto(url + (index ? "/app" : ""));
  if (!context) {
    await page.getByPlaceholder("Device code").fill(codes[index]);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
  }
  await page.locator(".ch-composer-textarea").waitFor();
  return page;
};
const prompt = "plan the rollout";
const project = p => p.locator(".ch-thread-main").filter({hasText:prompt});
const send = async (box, text) => { await box.fill(text); await box.press("Enter"); };
const chat = p => p.locator(".thread-shell:visible [role=textbox][aria-label=Message]");
const calls = () => readFileSync(home + "/calls","utf8").trim().split("\n").length;
const release = i => writeFileSync(home + "/" + i, "");
try {
  const owner = await profile(0), alex = await profile(1);
  await owner.getByText("Private execution connected", { exact: false }).waitFor();
  await send(owner.locator(".ch-composer-textarea"), "@astra " + prompt);
  await project(alex).waitFor();
  await owner.locator(".ch-row-main[data-channel-id=general]").click();
  for (const p of [owner, alex]) {
    await expect(project(p)).toHaveCount(1);
    await expect(p.locator(".ch-msg-thread").filter({hasText:prompt})).toHaveCount(1);
    await expect(p.getByText("Private",{exact:true})).toHaveCount(0);
  }
  assert.equal(calls(), 1);
  await owner.unrouteAll({ behavior: "wait" });
  await owner.close();
  console.log("One launch, one row and card each. Desktop closed before output.");
  await project(alex).click();
  await alex.getByText("Project running").waitFor();
  release(1);
  await alex.getByText(/Progress 1/).first().waitFor();
  await alex.getByText(/Result 1/).first().waitFor();
  await alex.getByText("Project finished").waitFor();
  const api = async (person, path, body, status = 200) => {
    const r = await fetch(url + "/workspaces/" + workspace + path, {
      method: body === "DELETE" ? "DELETE" : body ? "POST" : "GET",
      headers: { Authorization: "Bearer " + person.token },
      body: body && body !== "DELETE" ? JSON.stringify(body) : undefined,
    });
    assert.equal(r.status, status);
    return r.json();
  };
  const threads = async user => (await api(user, "/threads")).threads;
  const reopened = await profile(0, owner.context());
  await reopened.getByText("Private execution connected", {exact:false}).waitFor();
  await alex.reload();
  await project(alex).click();
  await project(reopened).click();
  await reopened.getByText(/Result 1/).first().waitFor();
  for (const i of [2,3]) {
    await send(chat(reopened), prompt);
    await expect.poll(calls).toBe(i);
    await alex.getByText("Project running").waitFor();
    if (i === 2) await alex.context().setOffline(true);
    if (i === 3) {
      release("stop");
      await alex.getByText("Project machine unavailable").waitFor({timeout:24000});
      release("resume");
      console.log("Stopped the private daemon, observed offline status and resumed the same zmx project.");
    }
    release(i);
    if (i === 2) await reopened.getByText("Project finished").waitFor();
    if (i === 2) {
      await alex.context().setOffline(false);
      await alex.reload();
      await project(alex).click();
    }
    await alex.getByText(new RegExp("Result " + i)).first().waitFor();
  }
  for (const p of [alex, reopened]) {
    await expect(p.locator(".ch-thread-main")).toHaveCount(1);
    await expect(p.getByText("Private", {exact:true})).toHaveCount(0);
  }
  await reopened.reload();
  await reopened.getByText("Private execution connected", {exact:false}).waitFor();
  await project(reopened).click();
  await reopened.getByText(/Result 3/).first().waitFor();
  const [shared] = await threads(guest);
  assert.deepEqual(shared.messages.map(m => m.text), [1,2,3].flatMap(i => [prompt, "Progress " + i, "Result " + i]));
  assert.equal(shared.project, "gpt-6.3-astra");
  await send(chat(alex), "Comment without AI");
  await chat(alex).fill("@Max");
  await alex.locator(".chat-mention-item").filter({hasText:"Max"}).first().click();
  await chat(alex).pressSequentially(" check this");
  await chat(alex).press("Enter");
  await reopened.getByText(/check this/).first().waitFor();
  assert.equal(calls(), 3);
  await alex.getByRole("button", {name:"Ask my Codex"}).click();
  await send(chat(alex), "Summarize this");
  await alex.getByText(/Alex simulated response/).first().waitFor();
  assert.equal((await threads(max))[0].messages.at(-1).author, guest.user.id);
  assert.doesNotMatch(frames.join(" "), /raw-private-data|private terminal|Private history|blimp-turn|blimp-dev\/work/);
  console.log("Ordered repeated prompts, reconnect, comments, mention, own Codex and redaction passed.");
  const channel = await api(max, "/channels", {name:"limited", visibility:"private"}, 201);
  await reopened.locator(".ch-row-main").filter({hasText:"limited"}).click();
  await send(reopened.locator(".ch-composer-textarea"), "@astra confidential plan");
  await expect.poll(calls).toBe(4);
  const privateRow = p => p.locator(".ch-thread-main").filter({hasText:"confidential plan"});
  const secret = (await threads(max)).find(t => t.channel === channel.id);
  const direct = "/threads/" + secret.id + "/participants/" + guest.user.id;
  assert.equal((await threads(guest)).length, 1);
  assert.doesNotMatch(frames.join(" "), /confidential plan/);
  const toggle = reopened.locator(".thread-shell:visible .mp-audience button").first();
  await toggle.click();
  await chat(reopened).fill("Only a comment");
  await api(max, direct, {});
  await privateRow(alex).click();
  assert.equal((await threads(guest)).at(-1).channel, undefined);
  await alex.getByText(/Audience changed/).waitFor();
  await reopened.getByText(/Audience changed/).first().waitFor();
  await expect(toggle).toHaveText("Ask project model");
  await expect(chat(reopened)).toHaveText("Only a comment");
  await toggle.click();
  release(4);
  await reopened.getByText(/Result 4/).first().waitFor();
  await send(chat(reopened), "next private turn");
  await expect.poll(calls).toBe(5);
  await alex.getByText("Project running").waitFor();
  await api(max, direct, "DELETE");
  await expect(privateRow(alex)).toHaveCount(0);
  const after = frames.length;
  release(5);
  await reopened.getByText(/Result 5/).first().waitFor();
  await api(guest, "/threads/" + secret.id, {role:"comment", version:3, text:"denied"}, 404);
  assert.equal((await threads(guest)).length, 1);
  assert.doesNotMatch(frames.slice(after).join(" "), /Progress 5|Result 5/);
  assert.deepEqual((await threads(max)).at(-1).messages.map(m => m.text), ["confidential plan","next private turn"]);
  assert.equal(calls(), 5);
  console.log("Private project, direct access and removal during delayed output passed.");
  await send(chat(reopened), "!private command");
  await reopened.getByText("Shell commands are unavailable in a shared project.").first().waitFor();
  await reopened.route("**/projects/input", route => route.abort());
  await send(chat(reopened), "keep this draft");
  await reopened.getByText(/Project delivery is uncertain/).first().waitFor();
  await expect(chat(reopened)).toHaveText("keep this draft");
  assert.equal(calls(), 5);
  await reopened.unrouteAll({behavior:"wait"});
} finally { await browser.close(); }
