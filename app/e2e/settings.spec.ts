// Settings (⌘,): changes apply at once and are kept.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { fixtureDir, frontTab, frontTerm, killSession, openApp, openSessionTab, startSession } from "./helpers";

const session = `blimpe2e-settings-${process.pid}`;
const viewSession = `blimpe2e-settingsview-${process.pid}`;
test.afterAll(() => (killSession(session), killSession(viewSession)));

test("theme, terminal text size and autosave apply at once and are kept over a reload", async ({ page }) => {
  const dir = fixtureDir("settings");
  writeFileSync(join(dir, "a.txt"), "one\n");
  startSession(session, dir);
  const term = await openSessionTab(page, dir);
  const rowHeight = () => term.locator(".xterm-rows > div").first().evaluate((e) => e.getBoundingClientRect().height);
  const before = await rowHeight();

  await page.keyboard.press("Meta+,");
  const dialog = page.locator(".dialog.settings");
  await expect(dialog.getByRole("heading", { name: "Settings", exact: true })).toBeVisible();
  await dialog.getByLabel("Theme").selectOption("light");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await dialog.getByLabel("Terminal text size").fill("20");
  await expect.poll(rowHeight).toBeGreaterThan(before + 4);
  await dialog.getByLabel("Autosave").uncheck();
  await page.keyboard.press("Escape");

  // Autosave off: an edit waits for ⌘S.
  await frontTab(page).locator(".tree").getByText("a.txt").click();
  await frontTab(page).locator(".monaco-editor .view-lines").click();
  await page.keyboard.press("End");
  await page.keyboard.type(" two");
  await page.waitForTimeout(1800);
  expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("one\n");
  await page.keyboard.press("Meta+s");
  await expect.poll(() => readFileSync(join(dir, "a.txt"), "utf8")).toContain("two");

  await page.reload();
  await expect(frontTerm(page).locator(".xterm")).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await expect(page.locator(".dialog.settings").getByLabel("Terminal text size")).toHaveValue("20");
  await expect(page.locator(".dialog.settings").getByLabel("Autosave")).not.toBeChecked();
  await page.locator(".dialog.settings").getByRole("button", { name: "Reset all" }).click();
  await expect(page.locator("html")).not.toHaveAttribute("data-theme", /./);
});

test("Open sessions as is a terminal setting, and the choice is kept", async ({ page }) => {
  const dir = fixtureDir("settings-view");
  startSession(viewSession, dir);
  await openSessionTab(page, dir);
  const saved = () => page.evaluate(() => JSON.parse(localStorage.getItem("blimp.settings") ?? "{}").sessionView);
  await page.keyboard.press("Meta+,");
  const row = page.locator(".dialog.settings").getByLabel("Open sessions as");
  // openApp starts every spec on Terminal; the app itself ships on Chat.
  await expect(row).toHaveValue("terminal");
  await row.selectOption("chat");
  await expect.poll(saved).toBe("chat");
  await row.selectOption("Terminal");
  await expect.poll(saved).toBe("terminal");
});

test("Settings navigation jumps to each group and stays accessible in a small window", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 600 });
  await openApp(page, { dir: fixtureDir("settings-small") });
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.locator(".dialog.settings");
  const nav = dialog.getByRole("navigation");
  for (const name of ["Models", "Updates", "Terminal", "Appearance"]) {
    await nav.getByRole("button", { name }).click({ timeout: 4000 });
    await expect(dialog.getByRole("heading", { name })).toBeInViewport({ ratio: 1 });
    await expect(nav.getByRole("button", { name })).toHaveAttribute("aria-current", "location");
  }
  await dialog.getByRole("button", { name: "Close settings" }).click();
  await expect(dialog).toHaveCount(0);
});
