// The window layout: Home Activity & Open Folder (with New folder), the tree's New file and New
// folder, the workspace channel sidebar & feed (@shell, archive, archived conversations), ⌘-click on a
// path, and ⌘K to another folder. Sessions blimpd starts here are named after their folder, so the
// folders are named blimpe2e-* and only those sessions are ever ended.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  asked,
  channelSessionRow,
  e2e,
  fixtureDir,
  frontTab,
  frontTerm,
  homeTile,
  killSession,
  killTestSessions,
  linkMod,
  openApp,
  openSessionTab,
  screenText,
  startSession,
  startSessionPty,
  wsTile,
  zmxEnv,
} from "./helpers";

const pid = process.pid;
const pathSession = `blimpe2e-wbpath-${pid}`;
const other = `blimpe2e-wbother-${pid}`;
const listed = `blimpe2e-wblisted-${pid}`;
const treeSession = `blimpe2e-wbtree-${pid}`;
const jumpA = `blimpe2e-wbjumpa-${pid}`;
const jumpB = `blimpe2e-wbjumpb-${pid}`;

test.afterAll(async () => {
  killSession(pathSession);
  killSession(other);
  for (const n of [listed, treeSession, jumpA, jumpB]) killSession(n);
  await killTestSessions();
});

const zmxNames = () =>
  execFileSync("zmx", ["list", "--short"], { env: zmxEnv(), encoding: "utf8", timeout: 10_000 }).split("\n").filter(Boolean);

test("Home shows Activity; Open Folder makes a new folder and opens it, and it shows in Home's Workspaces list", async ({ page }) => {
  const { fixtures } = e2e();
  await openApp(page);
  const ws = frontTab(page);
  await expect(ws.locator(".home-view")).toBeVisible();
  await expect(ws.locator(".home-topbar-title")).toHaveText("Activity");
  await expect(ws.locator(".tree")).toHaveCount(0);
  await expect(page.locator(".ws-rail .ws-tile")).toHaveCount(1);
  await expect(homeTile(page)).toHaveAttribute("aria-current", "page");
  // Wait for the server connection before invoking Open Folder (⌘O).
  await expect(ws.locator(".home-topbar").getByRole("button", { name: "Open Folder" })).toBeEnabled({ timeout: 10_000 });

  await page.keyboard.press("Meta+o");
  const dialog = page.locator(".dialog");
  await dialog.getByRole("tab", { name: "Browse" }).click();
  await expect(dialog.locator(".browse-path")).toHaveText("~");
  await dialog.getByRole("button", { name: "New folder" }).click();
  await dialog.getByLabel("New folder name").fill("wbhome-made");
  await dialog.getByLabel("New folder name").press("Enter");
  await expect(dialog.locator(".browse-path")).toHaveText("~/wbhome-made");
  expect(statSync(join(fixtures, "wbhome-made")).isDirectory()).toBe(true);
  await dialog.getByRole("button", { name: "Open", exact: true }).click();

  // A new workspace tile, in front, landing on #general.
  await expect(wsTile(page, "wbhome-made")).toHaveAttribute("aria-current", "page");
  await expect(wsTile(page, "wbhome-made")).toHaveAttribute("title", /~\/wbhome-made/);
  await expect(ws.locator(".wb-tree .pane-title")).toHaveText("Files");
  await expect(ws.locator(".wb-tree .pane-title")).toHaveAttribute("title", join(fixtures, "wbhome-made"));
  await expect(ws.locator(".ch-view")).toBeVisible();
  await expect(ws.locator(".ch-topbar-name")).toHaveText("general");

  await homeTile(page).click();
  await expect(ws.locator(".ch-home-ws-list")).toContainText("wbhome-made");
  // Clicking its workspace row brings the wbhome-made tile forward without duplicating it.
  await ws.locator(".ch-home-ws-list .ch-home-ws-row", { hasText: "wbhome-made" }).click();
  await expect(wsTile(page, "wbhome-made")).toHaveAttribute("aria-current", "page");
  await expect(page.locator(".ws-rail .ws-tile")).toHaveCount(2);
});

test("the tree makes new files and folders where you last clicked", async ({ page }) => {
  const dir = fixtureDir("wbtree");
  mkdirSync(join(dir, "sub"), { recursive: true });
  startSession(treeSession, dir);
  await openSessionTab(page, dir);
  const ws = frontTab(page);
  const tree = ws.locator(".tree");

  // A folder clicked: new things go in it.
  await tree.getByText("sub").click();
  await ws.getByRole("button", { name: "New folder" }).click();
  await ws.getByLabel("New folder name").fill("inner");
  await ws.getByLabel("New folder name").press("Enter");
  await expect(tree.getByText("inner")).toBeVisible();
  expect(statSync(join(dir, "sub/inner")).isDirectory()).toBe(true);

  // New file goes in the new folder (it became the target) and opens in a tab.
  const firstRead = Promise.withResolvers<void>();
  await page.route(url => url.pathname === "/fs/file" && url.searchParams.get("path")?.endsWith("/hello.txt") === true, async route => {
    if (route.request().method() === "GET") await firstRead.promise;
    await route.continue();
  });
  await ws.getByRole("button", { name: "New file" }).click();
  await ws.getByLabel("New file name").fill("hello.txt");
  await ws.getByLabel("New file name").press("Enter");
  await expect(ws.locator(".ftabs .tab.active")).toHaveText(/hello\.txt/);
  expect(existsSync(join(dir, "sub/inner/hello.txt"))).toBe(true);

  // A late editor load must leave the next filename field focused.
  await ws.getByRole("button", { name: "New file" }).click();
  await expect(ws.getByLabel("New file name")).toBeFocused();
  firstRead.resolve();
  await expect(ws.locator(".monaco-editor")).toBeVisible();
  await expect(ws.getByLabel("New file name")).toBeFocused();

  // Taken names and slashes are refused, inline.
  await ws.getByLabel("New file name").fill("hello.txt");
  await ws.getByLabel("New file name").press("Enter");
  await expect(ws.locator(".tree-create-error")).toHaveText("hello.txt already exists.");
  await ws.getByLabel("New file name").fill("a/b");
  await ws.getByLabel("New file name").press("Enter");
  await expect(ws.locator(".tree-create-error")).toContainText("can't contain /");
  await ws.getByLabel("New file name").press("Escape");
  await expect(ws.locator(".tree-create")).toHaveCount(0);
  expect(readdirSync(join(dir, "sub/inner"))).toEqual(["hello.txt"]);
});

test("workspace channel sidebar and feed: only this folder's sessions; archived conversation; @shell starts and archives", async ({ page }) => {
  const folder = `blimpe2e-wblist-${pid}`;
  const dir = fixtureDir(folder);
  const sub = join(dir, "sub");
  mkdirSync(sub, { recursive: true });
  startSession(listed, dir);
  startSession(other, sub);
  // An archived Claude conversation in this workspace, as Claude keeps it.
  const projects = join(process.env.BLIMP_E2E_CLAUDE!, "projects", dir.replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(projects, { recursive: true });
  const convFile = join(projects, "0d3e5c1a-1111-4222-8333-944455556666.jsonl");
  writeFileSync(
    convFile,
    JSON.stringify({ ...asked("an earlier chat about tests"), cwd: dir }) + "\n",
  );
  let shell = "";
  try {
    await openApp(page, { dir });
    const ws = frontTab(page);
    await expect(ws.locator(".ch-view")).toBeVisible();
    await expect(channelSessionRow(page, listed)).toBeVisible({ timeout: 10_000 });
    // Started in a subfolder: not listed in this workspace's channel sidebar.
    await expect(channelSessionRow(page, other)).toHaveCount(0);
    // Archived conversation appears in #general's channel thread feed.
    const archivedCard = ws.locator(".ch-msg-thread", { hasText: "an earlier chat about tests" });
    await expect(archivedCard).toBeVisible({ timeout: 10_000 });
    await expect(archivedCard).toContainText("Archived");

    // Starting a Shell via @shell in #general opens its terminal and nests it under #general.
    const before = zmxNames();
    const box = ws.getByLabel("Message #general");
    await box.click();
    await box.fill("@shell ");
    await box.press("Enter");
    await expect.poll(() => zmxNames().filter((n) => !before.includes(n)).length, { timeout: 10_000 }).toBe(1);
    shell = zmxNames().find((n) => !before.includes(n))!;
    expect(shell.startsWith(`${folder}-`)).toBe(true);
    const row = channelSessionRow(page, shell);
    await expect(row).toHaveClass(/\bactive\b/);
    await expect(row.locator(".ch-thread-title")).toHaveText(shell);
    const term = frontTerm(page);
    await expect(term.locator(".xterm")).toBeVisible();
    await term.locator(".xterm").click();
    await page.keyboard.type("echo shell-$((40+2))\n");
    await expect.poll(() => screenText(term)).toContain("shell-42");

    // Archiving an idle shell via the nested row ends it immediately on the server and removes it from the sidebar.
    await row.hover();
    await row.locator(".ch-thread-x").click();
    await expect(row).toHaveCount(0, { timeout: 5000 });
    await expect.poll(() => zmxNames()).not.toContain(shell);
    shell = "";
    await expect(channelSessionRow(page, listed)).toBeVisible();
  } finally {
    for (const n of zmxNames()) {
      if (n.startsWith(`${folder}-`) || n === shell) killSession(n);
    }
    rmSync(convFile, { force: true });
    killSession(listed);
    killSession(other);
  }
});

test("⌘-click on a path in the terminal opens the file at that line", async ({ page }) => {
  const dir = fixtureDir("wbpath");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src/app.ts"), Array.from({ length: 30 }, (_, i) => `const line${i + 1} = ${i + 1};`).join("\n") + "\n");
  await startSessionPty(pathSession, dir, ["sh", "-c", "printf 'Update(src/app.ts:12) and missing/nope.ts:3\\n'; exec cat"]);
  const term = await openSessionTab(page, dir);
  const text = term.locator(".xterm-rows span", { hasText: "src/app.ts" }).first();
  await expect(text).toBeVisible();
  const screen = term.locator(".xterm-screen");
  // The middle of the needle's text on screen, relative to the screen layer (which takes the mouse).
  const at = async (needle: string) => {
    const box = await term.evaluate((el, needle) => {
      const walker = document.createTreeWalker(el.querySelector(".xterm-rows")!, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const i = n.textContent!.indexOf(needle);
        if (i < 0) continue;
        const r = document.createRange();
        r.setStart(n, i);
        r.setEnd(n, i + needle.length);
        const b = r.getBoundingClientRect();
        return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
      }
      return null;
    }, needle);
    const sb = (await screen.boundingBox())!;
    return { x: box!.x - sb.x, y: box!.y - sb.y };
  };

  // A file that exists is a link (pointer cursor); one that doesn't isn't.
  const missing = await at("missing/nope.ts");
  await screen.hover({ position: missing });
  await page.waitForTimeout(300);
  await expect(term.locator(".xterm-cursor-pointer")).toHaveCount(0);
  const position = await at("src/app.ts");
  await screen.hover({ position });
  await expect(term.locator(".xterm-cursor-pointer")).toHaveCount(1);
  // A plain click doesn't open it.
  await screen.click({ position });
  await page.waitForTimeout(300);
  await expect(page.locator(".ftabs .tab")).toHaveCount(0);

  await screen.click({ position, modifiers: [await linkMod(page)] });
  await expect(page.locator(".ftabs .tab.active")).toHaveText(/app\.ts/);
  await expect(page.locator(".monaco-editor .active-line-number")).toHaveText("12");
});

test("⌘K to a session in another folder opens it in a tab, and back to the first tab's session", async ({ page }) => {
  const a = fixtureDir("wbjump-a");
  const b = fixtureDir("wbjump-b");
  startSession(jumpA, a);
  startSession(jumpB, b);
  const termA = await openSessionTab(page, a);
  await termA.locator(".xterm").click();
  await page.keyboard.type("kept-in-a\n");
  await expect.poll(() => screenText(termA)).toContain("kept-in-a");

  const jump = async (name: string) => {
    await page.keyboard.press("Meta+k");
    await page.getByPlaceholder("Jump to workspace, channel, or thread…").fill(name);
    await page.keyboard.press("Enter");
  };
  await jump(jumpB);
  await expect(wsTile(page, "wbjump-b")).toHaveAttribute("aria-current", "page");
  await expect(channelSessionRow(page, jumpB)).toHaveClass(/\bactive\b/);
  const layout = JSON.parse(new URL(page.url()).searchParams.get("layout")!);
  expect(layout.tabs.map((t: { dir: string | null }) => t.dir)).toEqual([null, a, b]);
  expect(layout.tabs[2].panes).toEqual([jumpB]);

  // Back to a: its tile, not a new one, with its terminal as it was.
  await jump(jumpA);
  await expect(page.locator(".ws-rail .ws-tile")).toHaveCount(3);
  await expect(wsTile(page, "wbjump-a")).toHaveAttribute("aria-current", "page");
  await expect.poll(() => screenText(frontTerm(page))).toContain("kept-in-a");
});
