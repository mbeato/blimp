// Secrets API and Settings > Models > Secrets: saving a secret writes it on the server (0600) and
// telling a session types only the file path into its terminal — never the value. Settings > Models
// lists saved names and removes them.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, test } from "@playwright/test";
import { e2e, fixtureDir, killSession, openSessionTab, screenText, startSession, zmxEnv } from "./helpers";

const name = `blimpe2e-secret-${process.pid}`;
// Several lines, like a PEM or SSH key.
const VALUE = "-----BEGIN KEY-----\nsk-e2e-do-not-show-0123456789\n-----END KEY-----";

test.afterEach(async ({ context }) => {
  for (const p of context.pages()) await p.close().catch(() => {});
  killSession(name);
  rmSync(join(dirname(e2e().statusDir), "secrets", "API_KEY"), { force: true });
});

test("PUT /secrets and POST /secrets/:name/tell keep the value out of the terminal and DOM; Settings > Models removes it", async ({ page }) => {
  const dir = fixtureDir(`blimpe2e-secret-${process.pid}`);
  startSession(name, dir, ["sh", "-c", "exec cat -v", "claude"]);
  // A Claude session that blimpd knows (its status file names a conversation).
  const claude = process.env.BLIMP_E2E_CLAUDE!;
  const pid = execFileSync("zmx", ["list"], { env: zmxEnv(), encoding: "utf8" }).match(new RegExp(`name=${name}\\tpid=(\\d+)`))![1];
  mkdirSync(join(claude, "sessions"), { recursive: true });
  writeFileSync(join(claude, "sessions", `${pid}.json`), JSON.stringify({ sessionId: crypto.randomUUID(), status: "idle" }));
  const secrets = join(dirname(e2e().statusDir), "secrets");
  const { base, token } = e2e();
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

  const term = await openSessionTab(page, dir, name);

  // Save the secret via API and tell the session where it is.
  const put = await fetch(`${base}/secrets/API_KEY`, { method: "PUT", headers, body: JSON.stringify({ value: VALUE }) });
  expect(put.status).toBe(204);
  expect(readFileSync(join(secrets, "API_KEY"), "utf8")).toBe(VALUE);
  expect(statSync(join(secrets, "API_KEY")).mode & 0o777).toBe(0o600);

  const tell = await fetch(`${base}/secrets/API_KEY/tell`, { method: "POST", headers, body: JSON.stringify({ session: name }) });
  expect(tell.status).toBe(204);

  await expect.poll(() => screenText(term)).toContain("The secret API_KEY is saved in");
  expect(await screenText(term)).not.toContain("sk-e2e-do-not-show");
  expect(await page.evaluate(() => document.body.innerText + JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }))).not.toContain(
    "sk-e2e-do-not-show",
  );

  // Settings > Models: lists API_KEY (never the value), and Remove takes the file away.
  await page.keyboard.press("Meta+,");
  const settings = page.locator(".dialog.settings");
  await page.locator(".settings-nav").getByRole("button", { name: "Models" }).click();
  await expect(settings.locator(".secrets")).toContainText("API_KEY");
  expect(await settings.innerText()).not.toContain("sk-e2e-do-not-show");
  await settings.getByRole("button", { name: "Remove API_KEY" }).click();
  await expect(settings.locator(".secrets")).toContainText("None yet");
  expect(existsSync(join(secrets, "API_KEY"))).toBe(false);
  await page.keyboard.press("Escape");
  await expect(settings).toHaveCount(0);
});
