// Full-window Browser mode per workspace: tabs of the server's Chrome, shown live. The page is
// drawn in a canvas, so it's checked through what blimpd knows of it (the tab's title, over GET
// /browser/tabs and the browser tab strip); clicks and typing go to it as a person's would. Send
// to session exits Browser mode and pastes the tab's title and address into a session.

import { createServer, type Server } from "node:http";
import { expect, test, type Page } from "@playwright/test";
import { cspViolations, e2e, fixtureDir, frontTab, killSession, openApp, screenText, startSession, useClipboard } from "./helpers";

const sess = `blimpe2e-browser-${process.pid}`;
let server: Server;
let port = 0;
// A button at 10,10 (100x40) that retitles the page, and a form below it that puts what's typed in
// the title.
const PAGE = `<!doctype html><title>Form page</title>
<style>body{margin:0} button{position:absolute;left:10px;top:10px;width:100px;height:40px} form{position:absolute;left:10px;top:80px} input{width:200px;height:30px}</style>
<button onclick="document.title='clicked'">b</button>
<form onsubmit="event.preventDefault();document.title='sent:'+this.q.value"><input name="q"></form>
<p style="position:absolute;left:10px;top:140px;margin:0;font:20px sans-serif">pickme</p>`;

test.beforeAll(async () => {
  server = createServer((req, res) => res.writeHead(200, { "content-type": "text/html" }).end(PAGE));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as { port: number }).port;
});
test.afterAll(() => {
  server.close();
  killSession(sess);
});

// Opens a workspace folder (and optionally a live terminal session inside it) in the Channels UI.
async function openWorkspace(page: Page, dir: string, session?: string) {
  await openApp(page, { dir, session });
  await expect(frontTab(page).locator(".layout-toggles")).toBeVisible({ timeout: 10_000 });
  await expect(page.locator(".conn-bar")).toHaveCount(0, { timeout: 10_000 });
  if (session) {
    const term = frontTab(page).locator(".term").first();
    await expect(term.locator(".xterm")).toBeVisible({ timeout: 10_000 });
    return term;
  }
  return frontTab(page).locator(".term").first();
}

// Active full-window Browser mode surface.
const browserWs = (page: Page) => page.locator(".browser-ws:not([hidden])");

// The globe in the front workspace's top bar.
const globeButton = (page: Page, name: string | RegExp) => frontTab(page).locator(".layout-toggles").getByRole("button", { name });
const globe = (page: Page, name: string | RegExp) => globeButton(page, name).click();

// A tab dragged by the mouse to x (in steps, so the drag starts as a person's would).
async function drag(page: Page, tab: ReturnType<Page["locator"]>, x: number) {
  const b = (await tab.boundingBox())!;
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await page.mouse.down();
  await page.mouse.move(x, b.y + b.height / 2, { steps: 8 });
  await page.mouse.up();
}

test("a browser tab is the server's Chrome, live: clicks and typing reach the page; Send to session exits Browser mode; closed on the server", async ({ page }) => {
  const dir = fixtureDir("browser");
  startSession(sess, dir, ["sh", "-c", "stty -echo; exec cat"]);
  const term = await openWorkspace(page, dir, sess);
  const { base, token } = e2e();
  const tabsOnServer = async () => (await (await fetch(`${base}/browser/tabs`, { headers: { Authorization: `Bearer ${token}` } })).json()) as { id: string; url: string; title: string; folder: string }[];

  await globe(page, /New browser tab/);
  const bw = browserWs(page);
  const tab = bw.locator(".browser-tabs .tab.active");
  await expect(tab).toBeVisible({ timeout: 10_000 });
  const viewer = bw.locator(".viewer:not([hidden])");
  const address = viewer.getByLabel("Address");
  await expect(address).toBeFocused();
  // On the server, in this folder.
  await expect.poll(async () => (await tabsOnServer()).filter((t) => t.folder === dir).length).toBe(1);

  await address.fill(`127.0.0.1:${port}/form`);
  await address.press("Enter");
  await expect(tab).toHaveText(/Form page/, { timeout: 10_000 });
  await expect(address).toHaveValue(`http://127.0.0.1:${port}/form`);
  const canvas = viewer.locator(".page-live canvas");
  await expect.poll(() => canvas.evaluate((c: HTMLCanvasElement) => c.width)).toBeGreaterThan(0);

  // A click on the page's button.
  await canvas.click({ position: { x: 50, y: 30 } });
  await expect(tab).toHaveText(/clicked/, { timeout: 10_000 });
  // Typing into its field, then Enter.
  await canvas.click({ position: { x: 60, y: 95 } });
  await page.keyboard.type("héllo");
  await page.keyboard.press("Enter");
  await expect(tab).toHaveText(/sent:héllo/, { timeout: 10_000 });
  // Reload brings the page back as served.
  await viewer.getByRole("button", { name: "Reload" }).click();
  await expect(tab).toHaveText(/Form page/, { timeout: 10_000 });

  // Send to session: exits Browser mode and pastes the tab's title and address on one line.
  await viewer.getByRole("button", { name: "Send to session" }).click();
  await viewer.locator(".send-menu").getByRole("menuitem").first().click();
  await expect(bw).toHaveCount(0);
  await expect(frontTab(page)).toBeVisible();
  await page.keyboard.press("Enter");
  await expect.poll(() => screenText(term)).toContain(`Browser tab "Form page" http://127.0.0.1:${port}/form`);

  // Globe shows count badge 1; clicking re-enters Browser mode.
  await expect(globeButton(page, /Open Browser — 1 tab/).locator(".globe-badge")).toHaveText("1");
  await globe(page, /Open Browser — 1 tab/);
  await expect(bw).toBeVisible();

  // The + in the tab strip opens another; closing one closes it on the server too.
  await bw.locator(".browser-tabs").getByRole("button", { name: "New browser tab" }).click();
  await expect(bw.locator(".browser-tabs .tab")).toHaveCount(2, { timeout: 10_000 });
  // A tab not in front shows its × on hover.
  await bw.locator(".browser-tabs .tab", { hasText: "Form page" }).hover();
  await bw.getByRole("button", { name: "Close Form page" }).click();
  await expect(bw.locator(".browser-tabs .tab")).toHaveCount(1);
  await expect.poll(async () => (await tabsOnServer()).some((t) => t.url.includes(`:${port}/form`))).toBe(false);
  expect(await cspViolations(page)).toEqual([]);
});

// On a Retina screen the server's Chrome still sends pictures at the page's own size (headless
// Chrome's screencast ignores the device scale), so the picture is drawn at the page's size, not
// the frame's pixels halved, and fills the full-window browser area.
test.describe("Retina", () => {
  test.use({ deviceScaleFactor: 2 });
  test("the picture fills the full-window browser area, and a click lands where the page shows it", async ({ page }) => {
    const dir = fixtureDir("browser-retina");
    startSession(`${sess}-r`, dir, ["sh", "-c", "exec cat"]);
    await openWorkspace(page, dir);
    await globe(page, /New browser tab/);
    const bw = browserWs(page);
    const tab = bw.locator(".browser-tabs .tab.active");
    const viewer = bw.locator(".viewer:not([hidden])");
    const address = viewer.getByLabel("Address");
    await expect(address).toBeFocused({ timeout: 10_000 });
    await address.fill(`127.0.0.1:${port}/form`);
    await address.press("Enter");
    await expect(tab).toHaveText(/Form page/, { timeout: 10_000 });
    const area = viewer.locator(".page-live");
    const canvas = area.locator("canvas");
    await expect.poll(async () => Math.round((await canvas.boundingBox())?.width ?? 0)).toBe(Math.round((await area.boundingBox())!.width));
    await expect.poll(async () => Math.round((await canvas.boundingBox())?.height ?? 0)).toBe(Math.round((await area.boundingBox())!.height));
    await canvas.click({ position: { x: 50, y: 30 } });
    await expect(tab).toHaveText(/clicked/, { timeout: 10_000 });
    killSession(`${sess}-r`);
  });
});

// Full-window Browser mode takes 100% of the workspace area (from the right of WorkspaceRail down
// to StatusBar), hiding the workspace Workbench with no split divider or terminal underneath.
test("Browser mode fills the full workspace area down to the status bar with no split divider or terminal underneath", async ({ page }) => {
  const dir = fixtureDir("browser-full");
  startSession(`${sess}-t`, dir, ["sh", "-c", "exec cat"]);
  await openWorkspace(page, dir);
  await globe(page, /New browser tab/);
  const bw = browserWs(page);
  const tab = bw.locator(".browser-tabs .tab.active");
  const viewer = bw.locator(".viewer:not([hidden])");
  const address = viewer.getByLabel("Address");
  await expect(address).toBeFocused({ timeout: 10_000 });
  await address.fill(`127.0.0.1:${port}/form`);
  await address.press("Enter");
  await expect(tab).toHaveText(/Form page/, { timeout: 10_000 });

  // Workspace Workbench is hidden while Browser mode is open.
  await expect(page.locator(".wb:not([hidden])")).toHaveCount(0);
  await expect(page.locator(".wb-right:visible")).toHaveCount(0);
  await expect(page.getByRole("separator", { name: "Resize terminal" })).toHaveCount(0);

  // BrowserWorkspace spans the full .app-main width and reaches down to StatusBar.
  const mainBox = (await page.locator(".app-main").boundingBox())!;
  const bwBox = (await bw.boundingBox())!;
  const statusBox = (await page.locator(".statusbar").boundingBox())!;
  expect(Math.round(bwBox.x)).toBe(Math.round(mainBox.x));
  expect(Math.round(bwBox.width)).toBe(Math.round(mainBox.width));
  expect(Math.round(bwBox.y + bwBox.height)).toBe(Math.round(statusBox.y));

  // Canvas matches the full .page-live area dimensions.
  const area = viewer.locator(".page-live");
  const canvas = area.locator("canvas");
  const areaBox = (await area.boundingBox())!;
  await expect.poll(async () => Math.round((await canvas.boundingBox())?.width ?? 0)).toBe(Math.round(areaBox.width));
  await expect.poll(async () => Math.round((await canvas.boundingBox())?.height ?? 0)).toBe(Math.round(areaBox.height));
  killSession(`${sess}-t`);
});

// Copy out of the page as the Mac's Edit menu (and its ⌘C) does: the copy command on the field
// that has focus, there and then, with nothing to wait for. The field holds the page's selection.
test("text selected in the page copies to the clipboard with the Edit menu's Copy", async ({ page, context, browserName }) => {
  const clip = await useClipboard(page, context, browserName);
  const dir = fixtureDir("browser-copy");
  startSession(`${sess}-c`, dir, ["sh", "-c", "exec cat"]);
  await openWorkspace(page, dir);
  await globe(page, /New browser tab/);
  const bw = browserWs(page);
  const tab = bw.locator(".browser-tabs .tab.active");
  const viewer = bw.locator(".viewer:not([hidden])");
  const address = viewer.getByLabel("Address");
  await expect(address).toBeFocused({ timeout: 10_000 });
  await address.fill(`127.0.0.1:${port}/form`);
  await address.press("Enter");
  await expect(tab).toHaveText(/Form page/, { timeout: 10_000 });
  await clip.write("before");
  await viewer.locator(".page-live canvas").dblclick({ position: { x: 30, y: 150 } });
  await expect.poll(async () => {
    await page.evaluate(() => document.execCommand("copy"));
    return clip.read();
  }).toBe("pickme");
  // Cut: typed text, selected with ⌘A, leaves the field and lands on the clipboard.
  await viewer.locator(".page-live canvas").click({ position: { x: 60, y: 95 } });
  await page.keyboard.type("cutme");
  await page.keyboard.press("Meta+a");
  // Once the server has said what's selected (before that, Cut has nothing to cut).
  await expect(viewer.getByLabel("Type into the page")).toHaveValue("cutme");
  await page.evaluate(() => document.execCommand("cut"));
  await expect.poll(() => clip.read()).toBe("cutme");
  await page.keyboard.press("Enter");
  await expect(tab).toHaveText(/sent:(?!cutme)/, { timeout: 10_000 });
  killSession(`${sess}-c`);
});

// Entering and exiting Browser mode (Back button, ⇧⌘B, globe) and window visibility pause/resume
// the live stream without closing tabs on the server; ⌘T opens a new tab in Browser mode and ⌘W
// closes active tabs, auto-exiting on the last tab.
test("exiting Browser mode and a hidden window stop the stream; ⌘T and ⌘W manage tabs and auto-exit on last tab", async ({ page }) => {
  const dir = fixtureDir("browser-hide");
  startSession(`${sess}-h`, dir, ["sh", "-c", "exec cat"]);
  const views: { closed: boolean }[] = [];
  page.on("websocket", (ws) => {
    if (!ws.url().includes("/browser/tabs/")) return;
    const v = { closed: false };
    views.push(v);
    ws.on("close", () => (v.closed = true));
  });
  const live = () => views.filter((v) => !v.closed).length;
  await openWorkspace(page, dir);
  await globe(page, /New browser tab/);
  const bw = browserWs(page);
  const tab = bw.locator(".browser-tabs .page-tab");
  const address = bw.locator(".viewer:not([hidden])").getByLabel("Address");
  await expect(address).toBeFocused({ timeout: 10_000 });
  await address.fill(`127.0.0.1:${port}/form`);
  await address.press("Enter");
  await expect(tab).toHaveText(/Form page/, { timeout: 10_000 });
  await expect.poll(live).toBe(1);

  // Back button exits Browser mode, pauses streaming, keeps tab on server, and updates globe badge.
  await bw.locator(".browser-ws-back").click();
  await expect(bw).toHaveCount(0);
  await expect(frontTab(page)).toBeVisible();
  await expect(globeButton(page, /Open Browser — 1 tab/).locator(".globe-badge")).toHaveText("1");
  await expect.poll(live).toBe(0);
  const { base, token } = e2e();
  const onServer = async () => ((await (await fetch(`${base}/browser/tabs`, { headers: { Authorization: `Bearer ${token}` } })).json()) as { url: string }[]).some((t) => t.url.includes(`:${port}/form`));
  expect(await onServer()).toBe(true);

  // Re-clicking globe brings Browser mode back live.
  await globe(page, /Open Browser — 1 tab/);
  await expect(bw.locator(".browser-tabs .page-tab.active")).toHaveText(/Form page/);
  await expect.poll(live).toBe(1);

  // ⇧⌘B toggles Browser mode off and back on.
  await page.keyboard.press("Meta+Shift+b");
  await expect(bw).toHaveCount(0);
  await expect.poll(live).toBe(0);
  await page.keyboard.press("Meta+Shift+b");
  await expect(bw).toBeVisible();
  await expect.poll(live).toBe(1);

  // The window hidden, then seen again.
  const visibility = (hidden: boolean) =>
    page.evaluate((h) => {
      Object.defineProperty(document, "hidden", { value: h, configurable: true });
      Object.defineProperty(document, "visibilityState", { value: h ? "hidden" : "visible", configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    }, hidden);
  await visibility(true);
  await expect.poll(live).toBe(0);
  await visibility(false);
  await expect.poll(live).toBe(1);

  // ⌘T from workspace mode enters Browser mode with a new tab.
  await page.keyboard.press("Meta+Shift+b");
  await expect(bw).toHaveCount(0);
  await page.keyboard.press("Meta+t");
  await expect(bw.locator(".browser-tabs .page-tab")).toHaveCount(2, { timeout: 10_000 });

  // ⌘W closes the active browser tab; closing the last tab returns to workspace mode automatically.
  await page.keyboard.press("Meta+w");
  await expect(bw.locator(".browser-tabs .page-tab")).toHaveCount(1);
  await page.keyboard.press("Meta+w");
  await expect(bw).toHaveCount(0);
  await expect(frontTab(page)).toBeVisible();
  await expect(frontTab(page).locator(".globe-badge")).toHaveCount(0);
  killSession(`${sess}-h`);
});

// Browser tabs drag into another order, kept with the window's layout (a reload keeps it).
test("browser tabs drag into another order, and keep it", async ({ page }) => {
  const dir = fixtureDir("browser-order");
  startSession(`${sess}-o`, dir, ["sh", "-c", "exec cat"]);
  await openWorkspace(page, dir);
  const bw = browserWs(page);
  const strip = bw.locator(".browser-tabs");
  for (const name of ["one", "two", "three"]) {
    await page.keyboard.press("Meta+t");
    const address = bw.locator(".viewer:not([hidden])").getByLabel("Address");
    await expect(address).toBeFocused({ timeout: 10_000 });
    await address.fill(`127.0.0.1:${port}/${name}`);
    await address.press("Enter");
    await expect(strip.locator(".page-tab.active")).toHaveText(/Form page/, { timeout: 10_000 });
  }
  // Told apart by their addresses (each tab's tooltip).
  const ids = async () => (await strip.locator(".page-tab").evaluateAll((els) => els.map((e) => e.getAttribute("title")))).map((t) => t!.split("\n")[0]);
  expect((await ids()).map((u) => u.split("/").pop())).toEqual(["one", "two", "three"]);
  // The last one dragged to the start.
  const first = (await strip.locator(".page-tab").first().boundingBox())!;
  await drag(page, strip.locator(".page-tab").last(), first.x + 2);
  await expect.poll(async () => (await ids()).map((u) => u.split("/").pop())).toEqual(["three", "one", "two"]);
  // A plain click is still a click: it picks the tab, and the order stays.
  await strip.locator(".page-tab").nth(1).click();
  await expect(strip.locator(".page-tab").nth(1)).toHaveClass(/active/);
  await page.reload();
  await expect.poll(async () => (await ids()).map((u) => u.split("/").pop()), { timeout: 10_000 }).toEqual(["three", "one", "two"]);
  killSession(`${sess}-o`);
});

// A sleeping tab is closed in the server's Chrome and still listed (setup.ts put two in the test
// blimpd's tabs.json, in ~/sleepy). In workspace mode neither wakes; entering Browser mode wakes
// only the active tab in place while the background tab stays dimmed and asleep.
test("a sleeping browser tab is dimmed, and wakes in its place when it's opened", async ({ page }) => {
  const sleepy = `blimpe2e-sleepy-${process.pid}`;
  const slept = createServer((req, res) => res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>Woke ${req.url}</title>`));
  const sleptPort = Number(process.env.BLIMP_E2E_SLEPT_PORT);
  await new Promise<void>((r) => slept.listen(sleptPort, "127.0.0.1", r));
  try {
    const dir = fixtureDir("sleepy");
    startSession(sleepy, dir);
    await openWorkspace(page, dir);
    const { base, token } = e2e();
    const onServer = async () =>
      ((await (await fetch(`${base}/browser/tabs`, { headers: { Authorization: `Bearer ${token}` } })).json()) as { id: string; url: string; folder: string; asleep?: boolean }[]).filter((t) => t.folder === dir);

    // While in workspace mode, globe badge shows 2 and neither sleeping tab wakes.
    await expect(globeButton(page, /Open Browser — 2 tabs/).locator(".globe-badge")).toHaveText("2", { timeout: 10_000 });
    await page.waitForTimeout(1000);
    expect((await onServer()).map((t) => t.asleep)).toEqual([true, true]);

    // Entering Browser mode wakes the active first tab in place; the second stays dimmed and asleep.
    await globe(page, /Open Browser — 2 tabs/);
    const bw = browserWs(page);
    const tabs = bw.locator(".browser-tabs .page-tab");
    await expect(tabs).toHaveCount(2, { timeout: 10_000 });
    await expect(tabs.nth(0)).toHaveText(/Woke \/one/, { timeout: 20_000 });
    await expect(tabs.nth(0)).toHaveClass(/active/);
    await expect(tabs.nth(0)).not.toHaveClass(/asleep/);
    // The page is live.
    const canvas = bw.locator(".viewer:not([hidden]) .page-live canvas");
    await expect.poll(() => canvas.evaluate((c: HTMLCanvasElement) => c.width), { timeout: 10_000 }).toBeGreaterThan(0);
    // The one behind it still sleeps, in its place.
    await expect(tabs).toHaveCount(2);
    await expect(tabs.nth(1)).toHaveText(/Slept two/);
    await expect(tabs.nth(1)).toHaveClass(/asleep/);
    const list = await onServer();
    expect(list.map((t) => [t.url, !!t.asleep])).toEqual([
      [`http://127.0.0.1:${sleptPort}/one`, false],
      [`http://127.0.0.1:${sleptPort}/two`, true],
    ]);
    expect(list[0].id).not.toBe("slept-one");

    // A sleeping tab closes like any other.
    await tabs.nth(1).hover();
    await bw.getByRole("button", { name: "Close Slept two" }).click();
    await expect(tabs).toHaveCount(1);
    await expect.poll(async () => (await onServer()).length).toBe(1);
    expect(await cspViolations(page)).toEqual([]);
  } finally {
    slept.close();
    killSession(sleepy);
  }
});
