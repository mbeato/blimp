// Invoked by hosted-check with a debug build and disposable Linux WebKitGTK profiles.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

export async function checkDesktop({ native, dir, sites, port, start, expect }) {
  assert.match(process.env.XAUTHORITY ?? "", /\/xvfb-run\.[^/]+\/Xauthority$/, "Use xvfb-run on a private test display");
  assert.ok(execFileSync("ps", ["-C", "Xvfb", "-o", "args="], { encoding: "utf8" }).split("\n")
    .some(args => args.split(" ").includes(process.env.DISPLAY) && args.split(" ").includes(process.env.XAUTHORITY)),
    "Desktop input requires a dedicated Xvfb display");
  const home = dir + "/desktop";
  mkdirSync(home);
  const proxy = await port();
  const endpoint = "http://127.0.0.1:" + proxy;
  await start("bwrap", ["--die-with-parent", "--unshare-user", "--unshare-pid", "--ro-bind", "/", "/", "--dev-bind", "/dev", "/dev",
    "--proc", "/proc", "--bind", home, home, "--ro-bind", dir + "/cert.pem", "/etc/ssl/certs/ca-certificates.crt",
    "env", "TMPDIR=" + home, "HOME=" + home, "XDG_DATA_HOME=" + home + "/data", "XDG_CONFIG_HOME=" + home + "/config",
    "XDG_CACHE_HOME=" + home + "/cache", "tauri-driver", "--port", String(proxy), "--native-port", String(await port())]);
  await expect.poll(async () => fetch(endpoint + "/status").then(r => r.ok).catch(() => false)).toBe(true);
  let session = "";
  async function wd(path, data, method = data === undefined ? "GET" : "POST") {
    const response = await fetch(endpoint + "/session" + session + path, {
      method, headers: { "Content-Type": "application/json" }, body: data && JSON.stringify(data), signal: AbortSignal.timeout(17000),
    });
    const { value } = await response.json();
    if (!response.ok) throw new Error(path + " " + value.error + " " + value.message);
    return value;
  }
  const run = (script, ...args) => wd("/execute/sync", { script, args });
  const wait = script => expect.poll(() => run("return !!(" + script + ")"), { timeout: 10000 }).toBe(true);
  const click = async selector => {
    const id = Object.values(await wd("/element", { using: "css selector", value: selector }))[0];
    await wd("/element/" + id + "/click", {});
  };
  async function fill(selector, text) {
    const id = Object.values(await wd("/element", { using: "css selector", value: selector }))[0];
    await wd("/element/" + id + "/value", { text });
  }
  const shot = async name => {
    if (process.env.SCREENSHOTS) writeFileSync(process.env.SCREENSHOTS + "/native-" + name + ".png", Buffer.from(await wd("/screenshot"), "base64"));
  };
  async function open() {
    const res = await wd("", { capabilities: { alwaysMatch: { "tauri:options": { application: native } } } });
    session = "/" + res.sessionId;
    await wait("document.querySelector('.welcome .link-button')");
    await click(".welcome .link-button");
    await wait("document.querySelector('.blimp-sites')");
  }
  // WebKitGTK exposes only the first WebContext to WebDriver. Keep separate
  // data directories and drive the isolated windows through the private Xvfb display.
  const x = (...args) => execFileSync("xdotool", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }).trim();
  function windows(site) {
    try { return x("search", "--onlyvisible", "--name", site.host + ":" + new URL(site.origin).port).split("\n").filter(Boolean); }
    catch { return []; }
  }
  const front = id => x("windowraise", id, "windowfocus", id);
  const press = (id, left, top) => x("mousemove", "--window", id, String(left), String(top), "click", "1");
  const capture = name => {
    if (process.env.SCREENSHOTS) execFileSync("import", ["-window", "root", process.env.SCREENSHOTS + "/native-" + name + ".png"]);
  };
  function rows(site, sql) {
    const db = new DatabaseSync(site.state + "/collaboration.sqlite", { readOnly: true });
    try { return db.prepare(sql).all(); }
    finally { db.close(); }
  }
  async function show(site) {
    await expect.poll(() => windows(site).length, { timeout: 7000 }).toBe(1);
    const id = windows(site)[0];
    front(id);
    await delay(1200);
    return id;
  }
  async function connect(site) {
    await fill(".blimp-sites input", site.origin);
    await click(".blimp-sites .primary");
    const id = await show(site);
    capture("entry");
    press(id, 737, 501);
    await delay(400);
    x("type", "--delay", "10", "--file", site.state + "/code");
    x("key", "Return");
    await expect.poll(() => rows(site, "select 1 from browser_sessions").length).toBe(1);
    await delay(500);
    press(id, 620, 574);
    await delay(1200);
    return id;
  }
  async function post(site, id, message) {
    front(id);
    press(id, 650, 685);
    x("type", "--delay", "20", message);
    x("key", "Return");
    await expect.poll(() => rows(site, "select text from messages").some(m => m.text === message)).toBe(true);
  }
  try {
    await open();
    const main = x("search", "--onlyvisible", "--name", "^blimp$").split("\n")[0];
    await shot("picker");
    console.log("PASS desktop first launch without SSH");
    const [a, b] = sites;
    const first = await connect(a);
    await post(a, first, "house message");
    capture("house");
    front(main);
    const second = await connect(b);
    await post(b, second, "office message");
    assert.notEqual(first, second);
    assert.deepEqual(rows(a, "select text from messages").map(m => m.text), ["house message"]);
    assert.deepEqual(rows(b, "select text from messages").map(m => m.text), ["office message"]);
    front(main);
    await wd("/refresh", {});
    await wait("document.querySelectorAll('.welcome .site-open').length === 2");
    await shot("switch");
    await click(".site-open");
    assert.deepEqual(windows(b), [second]);
    console.log("PASS two HTTPS site windows and separate conversations");
    const siteFile = home + "/data/dev.blimp.app/installations.json";
    const saved = () => JSON.parse(readFileSync(siteFile, "utf8"));
    const original = saved();
    assert.deepEqual(Object.keys(original).sort(), [b.origin, a.origin]);
    assert.notEqual(original[a.origin], original[b.origin]);
    for (const site of [a, b]) assert.ok(existsSync(home + "/data/dev.blimp.app/sites/" + original[site.origin] + "/cookies"));
    front(first);
    press(first, 650, 685);
    x("type", "--delay", "10", "saved draft");
    await delay(750);
    execFileSync("python3", ["app/e2e-native/close-window.py", "Blimp · " + a.origin]);
    await expect.poll(() => windows(a).length).toBe(0);
    front(second);
    await delay(350);
    press(second, 42, 12); // Switch Server in the second window's native menu.
    await delay(250);
    capture("menu");
    press(second, 95, 86); // localhost sorts after 127.0.0.1.
    const restored = await show(a);
    front(restored);
    press(restored, 650, 685);
    x("key", "Return");
    await expect.poll(() => rows(a, "select text from messages").some(m => m.text === "saved draft")).toBe(true);
    console.log("PASS Switch Server restores the closed site's session and draft");
    front(main);
    await click(".site-row:nth-of-type(2) button:nth-child(2)");
    await click(".site-confirm button:last-child");
    await expect.poll(() => windows(a).length).toBe(0);
    await expect.poll(() => Object.keys(saved())).toEqual([b.origin]);
    assert.ok(!existsSync(home + "/data/dev.blimp.app/sites/" + original[a.origin]));
    assert.equal(saved()[b.origin], original[b.origin]);
    await post(b, second, "still signed in");
    front(main);
    await fill(".blimp-sites input", a.origin);
    await click(".blimp-sites .primary");
    await show(a);
    assert.notEqual(saved()[a.origin], original[a.origin]);
    assert.equal(saved()[b.origin], original[b.origin]);
    console.log("PASS forgetting one site removes only that local profile");
  } catch (error) {
    if (session) {
      await shot("issue").catch(() => {});
      console.log("Desktop status", await run("return [location.origin,document.title,document.querySelector('[role=alert]')?.innerText,document.body?.className]").catch(() => []));
    }
    throw error;
  } finally {
    if (session) await wd("", undefined, "DELETE").catch(() => {});
  }
}
