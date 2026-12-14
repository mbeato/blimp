// Session kinds in ChannelComposer (@claude, @glm, @codex, @shell) and Settings > Models.
// The test blimpd has a fake codex first on its PATH (setup.ts) and its own home, so no real key
// or ~/.codex is touched.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Locator } from "@playwright/test";
import { channelSessionRow, e2e, fixtureDir, frontTab, killSession, openApp, PREFIX, screenText, splitTerm, startSession, zmxEnv } from "./helpers";

const pid = process.pid;
const folder = `${PREFIX}kinds-${pid}`;
const seed = `${PREFIX}kinds-seed-${pid}`;

const zmxNames = () =>
  execFileSync("zmx", ["list", "--short"], { env: zmxEnv(), encoding: "utf8", timeout: 10_000 }).split("\n").filter(Boolean);

test.afterEach(async ({ context }) => {
  for (const p of context.pages()) await p.close().catch(() => {});
  for (const n of zmxNames()) {
    if (n.startsWith(folder) || n === seed) killSession(n);
  }
  rmSync(join(e2e().fixtures, ".config", "zai", "key"), { force: true });
  rmSync(join(e2e().fixtures, ".codex", "auth.json"), { force: true });
});

const mentionOption = (pop: Locator, alias: string) =>
  pop.locator(".ch-mention-item").filter({ has: pop.page().locator(".ch-mention-alias", { hasText: new RegExp(`^@${alias}$`) }) });

test("the @ menu lists Claude, GLM (unavailable without key), Codex, and Shell; @codex starts Codex once signed in", async ({ page }) => {
  const dir = fixtureDir(folder);
  await openApp(page, { dir });
  const wb = frontTab(page);
  const box = wb.getByLabel("Message #general");
  await box.click();
  await box.fill("@");

  const pop = wb.locator(".ch-mention-pop");
  await expect(pop).toBeVisible();
  await expect(mentionOption(pop, "claude")).toBeVisible();
  await expect(mentionOption(pop, "claude")).not.toHaveClass(/\bunavailable\b/);
  await expect(mentionOption(pop, "glm")).toHaveClass(/\bunavailable\b/);
  await expect(mentionOption(pop, "glm").locator(".ch-mention-note")).toHaveText("Add a Z.ai key in Settings");
  await expect(mentionOption(pop, "codex")).toHaveClass(/\bunavailable\b/);
  await expect(mentionOption(pop, "codex").locator(".ch-mention-note")).toHaveText("not signed in");
  await expect(mentionOption(pop, "shell")).toBeVisible();
  await expect(mentionOption(pop, "shell")).not.toHaveClass(/\bunavailable\b/);

  // Submitting @codex while not signed in shows the unavailable error with a Models settings link.
  await box.fill("@codex check this");
  await box.press("Enter");
  const err = wb.locator(".ch-composer-error");
  await expect(err).toContainText("not signed in");
  await expect(err.getByRole("button", { name: "Open Models settings" })).toBeVisible();

  // Once signed in (~/.codex/auth.json present), retrying @codex refreshes the catalog and starts a Codex session.
  const codexDir = join(e2e().fixtures, ".codex");
  mkdirSync(codexDir, { recursive: true });
  writeFileSync(join(codexDir, "auth.json"), "{}");
  const before = zmxNames();
  await box.press("Enter");
  await expect.poll(() => zmxNames().filter((n) => !before.includes(n)).length, { timeout: 10_000 }).toBe(1);
  const name = zmxNames().find((n) => !before.includes(n))!;
  expect(name.startsWith(`${folder}-`)).toBe(true);
  await expect(channelSessionRow(page, name)).toHaveClass(/\bactive\b/);
  await expect(channelSessionRow(page, name).locator(".ch-thread-title")).toHaveText(name);
  await expect(wb.locator(".thread-head .harness-pill")).toHaveText("Codex");
  // blimpd always starts Codex with blimp's tool settings: the blimp MCP (the show tool) as -c overrides.
  await expect.poll(() => screenText(splitTerm(page, name)), { timeout: 10_000 }).toContain("fake codex [");
  await expect.poll(() => screenText(splitTerm(page, name))).toContain("mcp_servers.blimp.command=");
  await expect.poll(() => screenText(splitTerm(page, name))).toContain("visuals-mcp");
});

test("Settings > Models: a pasted key makes GLM available, Remove takes it away; Codex sign-in starts its session", async ({ page }) => {
  const dir = fixtureDir(folder);
  startSession(seed, dir);
  await openApp(page, { dir });
  const wb = frontTab(page);
  await expect(channelSessionRow(page, seed)).toBeVisible({ timeout: 10_000 });
  const keyFile = join(e2e().fixtures, ".config", "zai", "key");

  // Trying @glm without a key offers "Open Models settings", which opens Settings at Models.
  const box = wb.getByLabel("Message #general");
  await box.click();
  await box.fill("@glm check this");
  await box.press("Enter");
  const err = wb.locator(".ch-composer-error");
  await expect(err).toContainText("Add a Z.ai key in Settings");
  await err.getByRole("button", { name: "Open Models settings" }).click();

  const models = page.locator(".dialog.settings").getByRole("region", { name: "Models" });
  await expect(models).toBeInViewport();
  await expect(models).toContainText("Not set");
  await expect(models).toContainText("Not signed in");

  const field = models.getByLabel("Z.ai key");
  await field.fill("zai-e2e-key.0123456789");
  await models.getByRole("button", { name: "Save" }).click();
  await expect(models).toContainText("Set");
  await expect(field).toHaveValue("");
  expect(statSync(keyFile).mode & 0o777).toBe(0o600);
  // The app keeps no copy of it.
  expect(JSON.stringify(await page.evaluate(() => ({ ...localStorage })))).not.toContain("zai-e2e-key");
  await page.keyboard.press("Escape");

  // Focusing the composer after a model-availability error refreshes the catalog: @glm is now available.
  await box.click();
  await box.fill("@glm");
  const pop = wb.locator(".ch-mention-pop");
  await expect(mentionOption(pop, "glm")).toBeVisible();
  await expect(mentionOption(pop, "glm")).not.toHaveClass(/\bunavailable\b/, { timeout: 5000 });
  await box.press("Escape");

  // Remove the key in Settings > Models -> @glm is unavailable again.
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.locator(".settings-nav").getByRole("button", { name: "Models" }).click();
  await models.getByRole("button", { name: "Remove" }).click();
  await expect(models).toContainText("Not set");
  expect(existsSync(keyFile)).toBe(false);
  await page.keyboard.press("Escape");

  // Remount #general's composer (open the nested session row and go back) to verify @glm is unavailable again.
  await channelSessionRow(page, seed).locator(".ch-thread-main").click();
  await wb.getByRole("button", { name: "Back to #general" }).click();
  await box.click();
  await box.fill("@glm");
  await expect(mentionOption(pop, "glm")).toHaveClass(/\bunavailable\b/, { timeout: 5000 });
  await expect(mentionOption(pop, "glm").locator(".ch-mention-note")).toHaveText("Add a Z.ai key in Settings");

  // Sign in: Settings closes, and `codex login --device-auth` runs in a session in this workspace.
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.locator(".settings-nav").getByRole("button", { name: "Models" }).click();
  const before = zmxNames();
  await models.getByRole("button", { name: "Sign in" }).click();
  await expect(page.locator(".dialog.settings")).toHaveCount(0);
  await expect.poll(() => zmxNames().filter((n) => !before.includes(n)).length, { timeout: 10_000 }).toBe(1);
  const name = zmxNames().find((n) => !before.includes(n))!;
  expect(name.startsWith(`${folder}-`)).toBe(true);
  await expect(wb.locator(".thread-head .harness-pill")).toHaveText("Codex sign-in");
  await expect(channelSessionRow(page, name)).toHaveClass(/\bactive\b/);
  await expect.poll(() => screenText(splitTerm(page, name)), { timeout: 10_000 }).toContain("fake codex [login --device-auth]");
});
