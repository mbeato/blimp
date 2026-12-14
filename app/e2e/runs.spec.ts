// The Run bar: commands from Claude's latest reply above its terminal. Clicking Run starts the
// command in the background; once it ends, the bar shows its exit code (click to view the run) and
// Send result to Claude, which types the result into Claude (refused, with a notice, while Claude
// asks something).

import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { channelSessionRow, e2e, fixtureDir, frontTab, killSession, openSessionTab, screenText, splitTerm, startSession, zmxEnv } from "./helpers";

const folder = `blimpe2e-runs-${process.pid}`;
const name = folder;
const runs: string[] = [];

test.afterEach(async ({ context }) => {
  for (const p of context.pages()) await p.close().catch(() => {});
  killSession(name);
  rmSync(join(e2e().statusDir, `${name}.json`), { force: true });
  for (const r of runs.splice(0)) killSession(r);
  const out = execFileSync("zmx", ["list"], { env: zmxEnv(), encoding: "utf8", timeout: 10_000 });
  for (const m of out.matchAll(/name=(blimpe2e-[A-Za-z0-9_.-]+)/g)) {
    if (m[1].startsWith(`${folder}-`)) killSession(m[1]);
  }
});

test("Run starts a command from Claude's reply, shows its output, and sends its result to Claude", async ({ page }) => {
  const claude = process.env.BLIMP_E2E_CLAUDE!;
  const dir = fixtureDir(folder);
  startSession(name, dir);
  // It looks like Claude to blimpd, with a reply that hands over four commands.
  const pid = execFileSync("zmx", ["list"], { env: zmxEnv(), encoding: "utf8" }).match(new RegExp(`name=${name}\\tpid=(\\d+)`))![1];
  const sid = crypto.randomUUID();
  mkdirSync(join(claude, "sessions"), { recursive: true });
  mkdirSync(join(claude, "projects", "fake"), { recursive: true });
  writeFileSync(join(claude, "sessions", `${pid}.json`), JSON.stringify({ sessionId: sid, status: "idle" }));
  const at = new Date().toISOString();
  const lines = [
    { type: "user", timestamp: at, message: { role: "user", content: "how do I check it?" } },
    { type: "assistant", timestamp: at, message: { content: [{ type: "text", text: "Try `sh -c true`, `bash -c 'exit 4'` or `node -e 1`, then:\n\n```bash\necho e2e-$((6*7))\n```" }] } },
  ];
  writeFileSync(join(claude, "projects", "fake", `${sid}.jsonl`), lines.map((l) => JSON.stringify(l) + "\n").join(""));

  await openSessionTab(page, dir, name);
  const bar = frontTab(page).locator(`.tsplit[data-split="${name}"] .runbar`);
  await expect(bar.locator(".runbar-run")).toHaveText(["echo e2e-$((6*7))", "node -e 1", "bash -c 'exit 4'"], { timeout: 5000 });
  await expect(bar.locator(".runbar-run").first()).toHaveAttribute("title", "Run in a new split:\necho e2e-$((6*7))");
  await expect(bar.locator(".runbar-more")).toHaveText("+1");
  // Above Claude's terminal, not over it: its first row isn't hidden.
  const term = frontTab(page).locator(`.tsplit[data-split="${name}"] .term`);
  expect((await term.boundingBox())!.y).toBeGreaterThanOrEqual((await bar.boundingBox())!.y + (await bar.boundingBox())!.height - 1);

  // Clicking a command runs it in the background and updates the chip once it ends.
  await bar.locator(".runbar-run").first().click();
  await expect(bar.locator(".runbar-status").first()).toHaveText("exit 0", { timeout: 10_000 });
  await expect(bar.locator(".runbar-send").first()).toBeVisible();

  const auth = { headers: { Authorization: `Bearer ${e2e().token}` } };
  const sessions = (await (await fetch(`${e2e().base}/sessions`, auth)).json()) as any[];
  const run = sessions.find((s) => s.run?.parent === name)?.name as string;
  expect(run).toBeTruthy();
  expect(run.startsWith(`${folder}-`)).toBe(true);
  runs.push(run);

  // Clicking the exit chip opens the run session; clicking Claude's sidebar row returns to Claude.
  await bar.locator(".runbar-status").first().click();
  await expect.poll(() => screenText(splitTerm(page, run)), { timeout: 10_000 }).toContain("── exit 0 ──");
  expect(await screenText(splitTerm(page, run))).toContain("e2e-42");

  await channelSessionRow(page, name).locator(".ch-thread-main").click();
  await expect(bar.locator(".runbar-status").first()).toHaveText("exit 0", { timeout: 5000 });

  // At narrower viewports, commands that don't fit move to +N without overflowing; the ran command stays.
  for (const width of [1050, 800]) {
    await page.setViewportSize({ width, height: 900 });
    await expect.poll(() => bar.locator(".runbar-items").evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    const fit = await bar.locator(".runbar-run").count();
    await expect(bar.locator(".runbar-more")).toHaveText(`+${4 - fit}`);
    await expect(bar.locator(".runbar-run").first()).toContainText("echo e2e");
    if (width === 800) expect(fit).toBe(1);
  }
  await page.setViewportSize({ width: 1400, height: 900 });

  // Send result to Claude is refused while Claude is asking something, then succeeds once done.
  const status = join(e2e().statusDir, `${name}.json`);
  mkdirSync(e2e().statusDir, { recursive: true });
  writeFileSync(status, JSON.stringify({ state: "waiting", at: Date.now(), event: "Notification" }));
  await expect.poll(async () => (await (await fetch(`${e2e().base}/sessions`, auth)).json()).find((s: any) => s.name === name)?.state).toBe("waiting");
  await bar.locator(".runbar-send").first().click();
  await expect(page.locator(".toast")).toHaveText("Claude is asking something. Answer it first.");
  rmSync(status);
  await expect.poll(async () => (await (await fetch(`${e2e().base}/sessions`, auth)).json()).find((s: any) => s.name === name)?.state).toBe("done");
  await bar.locator(".runbar-send").first().click();
  await expect.poll(() => screenText(splitTerm(page, name)), { timeout: 10_000 }).toContain("[blimp run]");
  expect(await screenText(splitTerm(page, name))).toContain("e2e-42");

  // × hides the bar for this reply while keeping Claude's terminal visible.
  await bar.locator(".runbar-hide").click();
  await expect(bar).toHaveCount(0);
  await expect(term).toBeVisible();
});
