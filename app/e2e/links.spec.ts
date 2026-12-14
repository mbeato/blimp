// Links: a terminal link opens only on ⌘-click (Ctrl-click off the Mac), as in the VS Code
// terminal; a Markdown web link opens on a plain click. Both go to the system browser (here the
// browser build's window.open, recorded), http and https only, and nothing navigates the app.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { agyAsked, agySaid, fakeAgy, fixtureDir, frontChat, frontTab, killSession, linkMod, openApp, openSessionTab, startSession, startSessionPty, useClipboard } from "./helpers";

const inline = `blimpe2e-linkinline-${process.pid}`;
const chat = `blimpe2e-linkchat-${process.pid}`;
const term = `blimpe2e-linkterm-${process.pid}`;
const md = `blimpe2e-linkmd-${process.pid}`;
const osc = `blimpe2e-linkosc-${process.pid}`;
const menuSess = `blimpe2e-linkmenu-${process.pid}`;
const split = `blimpe2e-linksplit-${process.pid}`;

test.afterAll(() => {
  killSession(inline);
  killSession(chat);
  killSession(term);
  killSession(md);
  killSession(osc);
  killSession(menuSess);
  killSession(split);
});

async function recordOpens(page: Page) {
  await page.addInitScript(() => {
    const opened: string[] = [];
    (window as any).__opened = opened;
    window.open = (url?: string | URL) => (opened.push(String(url)), null);
  });
}
const opened = (page: Page) => page.evaluate(() => (window as any).__opened as string[]);

test("chat opens a Slack channel externally and a linked MP4 in the file viewer", async ({ page }) => {
  const dir = fixtureDir("linkchat");
  const channel = "https://example.slack.com/archives/C123";
  const video = join(dir, "acme cloud.mp4");
  writeFileSync(video, new Uint8Array([0, 0, 0, 8]));
  writeFileSync(join(dir, "notes.md"), "# Notes");
  fakeAgy(chat, dir, [
    agyAsked(0, "Where is the draft?"),
    agySaid(1, `Draft in [#engineering](${channel}) (not sent). Attach [acme-cloud-demo.mp4](file://${encodeURI(video)}).

[Notes](notes.md) [unsafe](javascript:alert(1)) [remote](file://host/share/a.mp4)`),
  ]);
  await recordOpens(page);
  await openApp(page, { dir, session: chat, view: "chat" });
  const reply = frontChat(page).locator(".chat-msg.assistant");
  const slack = reply.getByRole("link", { name: "#engineering" });
  await expect(slack).toHaveCSS("cursor", "pointer");
  await slack.click();
  await expect.poll(() => opened(page)).toEqual([channel]);
  await expect(reply.getByText("unsafe")).not.toHaveAttribute("href");
  await expect(reply.getByText("remote")).not.toHaveAttribute("href");
  await reply.getByRole("link", { name: "acme-cloud-demo.mp4" }).click();
  const ws = page.locator(".wb:not([hidden])");
  await expect(ws.locator("video[controls]")).toHaveAttribute("src", /^blob:/);
  await reply.getByText("Notes").click();
  await expect(ws.locator(".md-view h1")).toHaveText("Notes");
  expect(await opened(page)).toEqual([channel]);
  await expect(reply).toBeVisible();

  // Simulate the desktop opener rejecting a click. Leave the URL available to copy.
  await slack.evaluate((a: HTMLElement) => {
    const w = window as any;
    w.isTauri = true;
    w.__TAURI_INTERNALS__ = { invoke: () => Promise.reject(new Error("No browser")) };
    a.click();
    delete w.isTauri;
  });
  await expect(frontChat(page).getByRole("alert")).toContainText(channel);
  await page.evaluate(() => delete (window as any).__TAURI_INTERNALS__);
});

test("an inline filename opens the video linked earlier in the same chat", async ({ page }) => {
  const dir = fixtureDir("linkinline");
  const folder = join(dir, "notes", "demo viewer");
  mkdirSync(folder, { recursive: true });
  const name = "acme-cloud-demo.mp4";
  const path = join(folder, name);
  writeFileSync(path, new Uint8Array([0, 0, 0, 8]));
  fakeAgy(inline, dir, [
    agyAsked(0, "Make the video"),
    agySaid(1, `Attach [${name}](file://${encodeURI(path)}).`),
    agyAsked(2, "Was it posted?"),
    agySaid(3, "Posted with `acme-cloud-demo.mp4` (1.8 MB) attached.\n\n```\nacme-cloud-demo.mp4\n```"),
  ]);
  await openApp(page, { dir, session: inline, view: "chat" });
  const reply = frontChat(page).locator(".chat-msg.assistant").last();
  await expect(reply.locator("pre code")).toBeVisible();
  await expect(reply.locator("pre a")).toHaveCount(0);
  await reply.getByRole("link", { name }).click();
  await expect(page.locator(".wb:not([hidden]) video[controls]")).toHaveAttribute("src", /^blob:/);
});

const URL_TEXT = "https://example.com/blimp-e2e";

test("a terminal link opens on ⌘-click (Ctrl-click off the Mac), not on a plain click", async ({ page }) => {
  const dir = fixtureDir("linkterm");
  await startSessionPty(term, dir, ["sh", "-c", `printf '${URL_TEXT}\\n'; exec cat`]);
  await recordOpens(page);
  const t = await openSessionTab(page, dir);
  const text = t.locator(".xterm-rows span", { hasText: URL_TEXT }).first();
  await expect(text).toBeVisible();
  // xterm's screen layer takes the mouse, so click it over the middle of the link's text.
  const screen = t.locator(".xterm-screen");
  const [tb, sb] = [(await text.boundingBox())!, (await screen.boundingBox())!];
  const position = { x: tb.x - sb.x + tb.width / 2, y: tb.y - sb.y + tb.height / 2 };

  // The link is found on hover (the pointer cursor), then a plain click does nothing.
  await screen.hover({ position });
  await expect(t.locator(".xterm-cursor-pointer")).toHaveCount(1);
  await screen.click({ position });
  await page.waitForTimeout(300);
  expect(await opened(page)).toEqual([]);

  // ⌘-click on Mac (and WebKit, which reports a Mac user agent) and Ctrl-click elsewhere, matching followsLink.
  await screen.click({ position, modifiers: [await linkMod(page)] });
  await expect.poll(() => opened(page)).toEqual([URL_TEXT]);
});

test("a right-click on a terminal link offers the server's browser, the system browser and Copy Link", async ({ page, context, browserName }) => {
  const clip = await useClipboard(page, context, browserName);
  const dir = fixtureDir("linkmenu");
  await startSessionPty(menuSess, dir, ["sh", "-c", `printf '${URL_TEXT}\\n'; exec cat`]);
  await recordOpens(page);
  const t = await openSessionTab(page, dir);
  const text = t.locator(".xterm-rows span", { hasText: URL_TEXT }).first();
  await expect(text).toBeVisible();
  const screen = t.locator(".xterm-screen");
  const [tb, sb] = [(await text.boundingBox())!, (await screen.boundingBox())!];
  const position = { x: tb.x - sb.x + tb.width / 2, y: tb.y - sb.y + tb.height / 2 };
  const menu = page.locator(".context-menu");

  // Off the link: no menu of ours.
  await screen.click({ position: { x: 5, y: sb.height - 5 }, button: "right" });
  await expect(menu).toHaveCount(0);

  await screen.hover({ position });
  await expect(t.locator(".xterm-cursor-pointer")).toHaveCount(1);
  await screen.click({ position, button: "right" });
  await menu.getByRole("menuitem", { name: "Open in Default Browser" }).click();
  await expect.poll(() => opened(page)).toEqual([URL_TEXT]);
  await expect(menu).toHaveCount(0);

  await screen.hover({ position });
  await screen.click({ position, button: "right" });
  await menu.getByRole("menuitem", { name: "Copy Link" }).click();
  await expect.poll(() => clip.read()).toBe(URL_TEXT);

  // A tab of the server's Chrome, in this folder, in full-window Browser mode.
  await screen.hover({ position });
  await screen.click({ position, button: "right" });
  await menu.getByRole("menuitem", { name: "Open in Blimp Browser" }).click();
  await expect(page.locator(".browser-ws:not([hidden]) .viewer:not([hidden])").getByLabel("Address")).toHaveValue(URL_TEXT, { timeout: 20_000 });
  expect(await opened(page)).toEqual([URL_TEXT]);
});

test("an OSC 8 terminal link (hidden URL behind any text) follows the same rule", async ({ page }) => {
  const dir = fixtureDir("linkosc");
  await startSessionPty(osc, dir, ["sh", "-c", "read x; printf '\\033]8;;https://example.com/osc8\\033\\\\click here\\033]8;;\\033\\\\\\n'; exec cat"]);
  await recordOpens(page);
  let dialogs = 0;
  page.on("dialog", (d) => (dialogs++, void d.dismiss()));
  const t = await openSessionTab(page, dir);
  const url = page.url();
  // Printed after attaching (Enter), since zmx's screen replay on attach drops OSC 8 links.
  await t.locator(".xterm").click();
  await page.keyboard.press("Enter");
  const text = t.locator(".xterm-rows span", { hasText: "click here" }).first();
  await expect(text).toBeVisible();
  const screen = t.locator(".xterm-screen");
  const [tb, sb] = [(await text.boundingBox())!, (await screen.boundingBox())!];
  const position = { x: tb.x - sb.x + tb.width / 2, y: tb.y - sb.y + tb.height / 2 };

  // A plain click: no confirm(), nothing opened, the app stays put.
  await screen.hover({ position });
  await expect(t.locator(".xterm-cursor-pointer")).toHaveCount(1);
  await screen.click({ position });
  await page.waitForTimeout(300);
  expect(dialogs).toBe(0);
  expect(await opened(page)).toEqual([]);
  expect(page.url()).toBe(url);

  await screen.click({ position, modifiers: [await linkMod(page)] });
  await expect.poll(() => opened(page)).toEqual(["https://example.com/osc8"]);
  expect(dialogs).toBe(0);
});

const MD = `# Links

[web link](https://example.com/from-md)

[other file](other.md)

[js link](javascript:window.__pwned='js')

<a href="file:///etc/passwd">file link</a>

<a href="data:text/html,hi">data link</a>
`;

test("Markdown: a web link opens in the browser, a relative link opens the file, other schemes do nothing", async ({ page }) => {
  const dir = fixtureDir("linkmd");
  writeFileSync(join(dir, "links.md"), MD);
  writeFileSync(join(dir, "other.md"), "# Other\n");
  startSession(md, dir);
  await recordOpens(page);
  await openSessionTab(page, dir);
  const url = page.url();
  const ws = page.locator(".wb:not([hidden])");
  await ws.locator(".tree").getByText("links.md").click();
  const view = ws.locator(".md-view");
  await expect(view.locator("h1")).toHaveText("Links");

  for (const text of ["js link", "file link", "data link"]) await view.getByText(text).click();
  await page.waitForTimeout(300);
  expect(await opened(page)).toEqual([]);
  expect(page.url()).toBe(url);
  expect(await page.evaluate(() => (window as any).__pwned)).toBeUndefined();

  await view.getByText("web link").click();
  await expect.poll(() => opened(page)).toEqual(["https://example.com/from-md"]);
  expect(page.url()).toBe(url);

  await view.getByText("other file").click();
  await expect(ws.locator(".ftabs .tab.active")).toHaveText(/other\.md/);
  await expect(ws.locator(".md-view h1")).toHaveText("Other");
  expect(await opened(page)).toEqual(["https://example.com/from-md"]);
});

test("⌘-click on any row of a link Claude Code broke at the edge opens all of it", async ({ page }) => {
  const dir = fixtureDir("linksplit");
  const url = `https://example.com/${Array.from({ length: 30 }, (_, i) => `seg${i}`).join("/")}?q=1`;
  // On Enter, at the attached terminal's width: the link cut at the edge, its rows indented, the way
  // Claude Code draws a reply.
  const script = `stty -echo; read x; cols=$(stty size | cut -d' ' -f2); clear; printf '%s' '${url}' | fold -w $((cols - 2)) | sed '1s/^/* /; 2,$s/^/  /'; echo; exec cat`;
  await startSessionPty(split, dir, ["sh", "-c", script]);
  await recordOpens(page);
  const t = await openSessionTab(page, dir);
  await t.locator(".xterm").click();
  await page.keyboard.press("Enter");
  await expect(t.locator(".xterm-rows > div", { hasText: "q=1" })).toHaveCount(1);
  const screen = t.locator(".xterm-screen");
  // On the link's second row, past its indent.
  const [rb, sb] = [(await t.locator(".xterm-rows > div").nth(1).boundingBox())!, (await screen.boundingBox())!];
  const position = { x: rb.x - sb.x + 40, y: rb.y - sb.y + rb.height / 2 };
  await screen.hover({ position });
  await expect(t.locator(".xterm-cursor-pointer")).toHaveCount(1);
  await screen.click({ position, modifiers: [await linkMod(page)] });
  await expect.poll(() => opened(page)).toEqual([url]);
});
