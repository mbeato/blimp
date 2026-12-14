// Workspaces on the left rail and the layout buttons at the top right.

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { deskRow, e2e, fixtureDir, frontTab, frontTerm, homeTile, killSession, openSessionTab, projectTab, screenText, startSession } from "./helpers";

const pid = process.pid;
const tabA = `blimpe2e-taba-${pid}`;
const tabB = `blimpe2e-tabb-${pid}`;
const toggled = `blimpe2e-toggle-${pid}`;
const ordered = `blimpe2e-order-${pid}`;

test.afterEach(async ({ context }) => {
  for (const p of context.pages()) await p.close().catch(() => {});
  [tabA, tabB, toggled, ...[0, 1, 2].map((i) => `${ordered}-${i}`)].forEach(killSession);
});

const jump = async (page: Page, name: string) => {
  await page.keyboard.press("Meta+k");
  await page.getByPlaceholder("Jump to workspace, channel, or thread…").fill(name);
  await page.keyboard.press("Enter");
};

const layoutOf = (page: Page) => JSON.parse(new URL(page.url()).searchParams.get("layout")!);

test("each project tab keeps its files and terminal; tabs close, and come back after a reload and a new start", async ({ page }) => {
  const a = fixtureDir("tabs-a");
  const b = fixtureDir("tabs-b");
  writeFileSync(join(a, "a.txt"), "file in a\n");
  writeFileSync(join(b, "b.txt"), "file in b\n");
  startSession(tabA, a);
  startSession(tabB, b);

  const termA = await openSessionTab(page, a);
  await termA.locator(".xterm").click();
  await page.keyboard.type("typed-in-a\n");
  await expect.poll(() => screenText(termA)).toContain("typed-in-a");
  await frontTab(page).locator(".tree").getByText("a.txt").click();
  await expect(frontTab(page).locator(".ftabs .tab.active")).toHaveText(/a\.txt/);

  await jump(page, tabB);
  await expect(projectTab(page, "tabs-b")).toHaveAttribute("aria-current", "page");
  await expect(frontTab(page).locator(".tree").getByText("b.txt")).toBeVisible();
  await expect(frontTab(page).locator(".ftabs")).toHaveCount(0);

  // Back to a: its open file and its terminal, as they were.
  await projectTab(page, "tabs-a").click();
  await expect(frontTab(page).locator(".ftabs .tab.active")).toHaveText(/a\.txt/);
  await expect.poll(() => screenText(frontTerm(page))).toContain("typed-in-a");

  // A reload keeps the workspaces and the one in front.
  await page.reload();
  await expect(page.locator(".ws-rail [data-ws-tile]")).toHaveCount(2);
  await expect(projectTab(page, "tabs-a")).toHaveAttribute("aria-current", "page");
  await expect(deskRow(page, tabA)).toHaveClass(/active/);

  // So does a new start (no tabs in the URL): the last window's workspaces reopen.
  const { base, token } = e2e();
  await page.goto(`/?${new URLSearchParams({ blimpd: base, token })}`);
  await expect(page.locator(".ws-rail [data-ws-tile]")).toHaveCount(2);
  await expect(projectTab(page, "tabs-a")).toHaveAttribute("aria-current", "page");

  // Removing the workspace in front brings the next one forward. Home has no Remove workspace menu.
  await projectTab(page, "tabs-a").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Remove workspace" }).click();
  await expect(page.locator(".ws-rail [data-ws-tile]")).toHaveCount(1);
  await expect(projectTab(page, "tabs-b")).toHaveAttribute("aria-current", "page");
  await homeTile(page).click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Remove workspace" })).toHaveCount(0);
  await expect.poll(() => layoutOf(page).tabs.map((t: { dir: string | null }) => t.dir)).toEqual([null, b]);
});

test("the buttons at the top right (and ⌘B, ⌥⌘J, ⌘⌥B) show and hide channels, files, editor and desk", async ({ page }) => {
  const dir = fixtureDir("tabs-toggle");
  writeFileSync(join(dir, "a.txt"), "hello\n");
  startSession(toggled, dir);
  await openSessionTab(page, dir);
  const ws = frontTab(page);
  await ws.locator(".tree").getByText("a.txt").click();
  await expect(ws.locator(".wb-editor")).toBeVisible();

  const toggles = ws.locator(".layout-toggles");
  const channels = toggles.getByRole("button", { name: "Channels", exact: true });
  const files = toggles.getByRole("button", { name: "Files", exact: true });
  const editor = toggles.getByRole("button", { name: "Editor", exact: true });
  const desk = toggles.getByRole("button", { name: "Desk", exact: true });

  await expect(files).toHaveAttribute("aria-pressed", "true");
  await files.click();
  await expect(files).toHaveAttribute("aria-pressed", "false");
  await expect(ws.locator(".wb-tree")).toBeHidden();
  await page.keyboard.press("Meta+b");
  await expect(ws.locator(".wb-tree")).toBeVisible();

  await expect(editor).toHaveAttribute("aria-pressed", "true");
  await editor.click();
  await expect(ws.locator(".wb-editor")).toBeHidden();
  await expect(editor).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("Alt+Meta+j");
  await expect(ws.locator(".wb-editor")).toBeVisible();
  await expect(editor).toHaveAttribute("aria-pressed", "true");

  await expect(channels).toHaveAttribute("aria-pressed", "true");
  await channels.click();
  await expect(ws.locator(".ch-sidebar")).toBeHidden();
  await expect(channels).toHaveAttribute("aria-pressed", "false");
  await page.keyboard.press("Meta+Alt+b");
  await expect(ws.locator(".ch-sidebar")).toBeVisible();

  await expect(desk).toHaveAttribute("aria-pressed", "true");
  await desk.click();
  await expect(ws.locator(".desk-dock")).toBeHidden();
  await expect(desk).toHaveAttribute("aria-pressed", "false");
  await desk.click();
  await expect(ws.locator(".desk-dock")).toBeVisible();

  // They're the window's: kept over a reload.
  await files.click();
  await page.reload();
  await expect(frontTab(page).locator(".wb-tree")).toBeHidden();
  await expect(frontTab(page).locator(".layout-toggles").getByRole("button", { name: "Files", exact: true })).toHaveAttribute("aria-pressed", "false");
});

// Workspace tiles on the rail drag vertically into another order (Home stays first), kept with the window's layout.
test("project tabs drag into another order; Home stays first", async ({ page }) => {
  const dirs = ["ptab-1", "ptab-2", "ptab-3"].map(fixtureDir);
  dirs.forEach((d, i) => startSession(`${ordered}-${i}`, d));
  await openSessionTab(page, dirs[0]);
  for (const i of [1, 2]) {
    await jump(page, `${ordered}-${i}`);
    await expect(projectTab(page, `ptab-${i + 1}`)).toHaveAttribute("aria-current", "page");
  }
  const names = () =>
    page
      .locator(".ws-rail .ws-home, .ws-rail [data-ws-tile]")
      .evaluateAll((els) => els.map((e) => e.getAttribute("aria-label")!.split(",")[0]));
  await expect.poll(names).toEqual(["Home", "ptab-1", "ptab-2", "ptab-3"]);
  const drag = async (name: string, y: number) => {
    const b = (await projectTab(page, name).boundingBox())!;
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width / 2, y, { steps: 8 });
    await page.mouse.up();
  };
  // ptab-3 to before ptab-1; it was in front, and still is.
  await drag("ptab-3", (await projectTab(page, "ptab-1").boundingBox())!.y + 2);
  await expect.poll(names).toEqual(["Home", "ptab-3", "ptab-1", "ptab-2"]);
  await expect(projectTab(page, "ptab-3")).toHaveAttribute("aria-current", "page");
  // Onto Home: it goes after Home, never before it.
  await drag("ptab-2", 0);
  await expect.poll(names).toEqual(["Home", "ptab-2", "ptab-3", "ptab-1"]);
  await page.reload();
  await expect.poll(names).toEqual(["Home", "ptab-2", "ptab-3", "ptab-1"]);
});
