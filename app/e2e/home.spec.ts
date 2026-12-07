// Home's list: every running session under what it needs from you. A waiting session's permission prompt is under
// Needs you with its folder and its command; Allow and Deny show once blimpd has had its 2.5 s to read the real
// options, and Allow types the answer into the session. A turn stopped on a usage limit is under Stopped by a limit.
// The bottom bar's waiting count goes to Home. BLIMP_HOME_SHOTS=<folder>: also saves Home with a row under each heading,
// dark and light, there.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { e2e, fixtureDir, frontTerm, killSession, openApp, openSessionTab, projectTab, sessionRow, startSession, zmxEnv } from "./helpers";

const made: string[] = [];
const named = (s: string) => {
  const n = `blimpe2e-home${s}-${process.pid}`;
  made.push(n);
  return n;
};

test.afterAll(() => made.forEach(killSession));

type Fake = { title: string; hook?: Record<string, unknown>; reply?: boolean; note?: { status: string; text: string }; cmd?: string[] };

// A session that looks like Claude to blimpd: its Claude status file (with a conversation, so blimpd answers it), a
// transcript with its title (and a reply, unread), Haiku's note, and what its hook last wrote.
function fakeClaude(name: string, dir: string, f: Fake) {
  const claude = process.env.BLIMP_E2E_CLAUDE!;
  startSession(name, dir, f.cmd);
  const pid = execFileSync("zmx", ["list"], { env: zmxEnv(), encoding: "utf8" }).match(new RegExp(`name=${name}\\tpid=(\\d+)`))![1];
  const sid = crypto.randomUUID();
  mkdirSync(join(claude, "sessions"), { recursive: true });
  mkdirSync(join(claude, "projects", "home"), { recursive: true });
  writeFileSync(join(claude, "sessions", `${pid}.json`), JSON.stringify({ sessionId: sid, status: "idle" }));
  const lines = [{ type: "custom-title", customTitle: f.title }];
  if (f.reply) lines.push({ type: "assistant", timestamp: new Date(Date.now() + 1000).toISOString(), message: { content: [{ type: "text", text: "Done." }] } } as any);
  writeFileSync(join(claude, "projects", "home", `${sid}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  if (f.note) {
    const notes = join(dirname(e2e().statusDir), "notes.json");
    const all = existsSync(notes) ? JSON.parse(readFileSync(notes, "utf8")) : {};
    writeFileSync(notes, JSON.stringify({ ...all, [sid]: { ...f.note, at: Date.now(), turn: "1/1" } }));
  }
  if (f.hook) hook(name, f.hook);
}

// What `blimpd hook` writes for the session.
function hook(name: string, h: Record<string, unknown>) {
  mkdirSync(e2e().statusDir, { recursive: true });
  writeFileSync(join(e2e().statusDir, `${name}.json`), JSON.stringify({ at: Date.now(), ...h }));
}

const push = { kind: "permission", tool: "Bash", summary: "Bash: git push origin eng-4012", input: "git push origin eng-4012", options: ["Yes", "No"], keys: ["1", "\x1b"], answerable: true };
const homeRow = (page: Page, name: string) => page.locator(`.welcome-page .home-row[data-session="${name}"]`);

test("a waiting session is under Needs you with its folder and command; Allow and Deny show after the settle; a click opens its tab", async ({ page }) => {
  const name = named("perm");
  const dir = fixtureDir("homeperm");
  await openApp(page);
  await expect(page.locator(".welcome-page")).toBeVisible();
  const at = Date.now();
  fakeClaude(name, dir, { title: "Fix login redirect", hook: { state: "waiting", at, event: "Notification", prompt: push } });

  const row = homeRow(page, name);
  const needs = page.locator(".welcome-page").getByRole("group", { name: "Needs you" });
  await expect(needs.locator(`.home-row[data-session="${name}"]`)).toBeVisible({ timeout: 5000 });
  await expect(row.locator(".home-where")).toHaveText("homeperm");
  await expect(row.locator(".home-words")).toHaveText("Bash: git push origin eng-4012");
  await expect(row.locator(".home-input")).toHaveText("git push origin eng-4012");
  const allow = row.getByRole("button", { name: "Allow: Fix login redirect" });
  await expect(allow).toBeVisible({ timeout: 8000 });
  // not before blimpd has had its time to read the real options
  expect(Date.now()).toBeGreaterThanOrEqual(at + 2400);
  await expect(row.getByRole("button", { name: "Deny: Fix login redirect" })).toBeVisible();

  // a click on the row, not on a button
  await row.locator(".home-words").click();
  await expect(projectTab(page, "homeperm")).toHaveAttribute("aria-selected", "true");
  await expect(sessionRow(page, name)).toHaveClass(/selected/);
  await expect(frontTerm(page).locator(".xterm")).toBeVisible();
  killSession(name);
});

test("Allow sends the answer: blimpd types 1 into the session", async ({ page }) => {
  const name = named("allow");
  const dir = fixtureDir("homeallow");
  const got = join(dir, "got");
  // The session's program reads one key, unbuffered, and keeps it in a file.
  fakeClaude(name, dir, { title: "Push the branch", cmd: ["sh", "-c", `stty -icanon -echo; head -c 1 > ${got}; exec cat`], hook: { state: "waiting", event: "Notification", prompt: push } });
  await openApp(page);
  const row = homeRow(page, name);
  const allow = row.getByRole("button", { name: "Allow: Push the branch" });
  await expect(allow).toBeVisible({ timeout: 8000 });
  const sent = page.waitForResponse((r) => r.url().includes(`/sessions/${name}/answer`));
  await allow.click();
  await expect(row.locator(".home-sent")).toHaveText("Sent…");
  await expect(allow).toBeDisabled();
  expect((await sent).status()).toBe(200);
  await expect.poll(() => (existsSync(got) ? readFileSync(got, "utf8") : ""), { timeout: 5000 }).toBe("1");
  killSession(name);
});

test("a turn stopped on a usage limit is under Stopped by a limit, with when it resumes", async ({ page }) => {
  const name = named("limit");
  const dir = fixtureDir("homelimit");
  fakeClaude(name, dir, { title: "Migrate reports", hook: { state: "done", event: "StopFailure", failure: "rate_limit", message: "You've hit your limit · resets 3am" } });
  await openApp(page);
  const limited = page.locator(".welcome-page").getByRole("group", { name: "Stopped by a limit" });
  const row = limited.locator(`.home-row[data-session="${name}"]`);
  await expect(row).toBeVisible({ timeout: 5000 });
  await expect(row.locator(".home-words")).toHaveText(/^resumes /);
  await expect(row.locator(".home-age")).toHaveCount(0);
  killSession(name);
});

test("the bottom bar's waiting count goes to Home", async ({ page }) => {
  const name = named("bar");
  const dir = fixtureDir("homebar");
  fakeClaude(name, dir, { title: "Waits in its tab", hook: { state: "waiting", event: "Notification", prompt: push } });
  await openSessionTab(page, dir, name);
  const count = page.locator(".statusbar button", { has: page.locator(".sb-waiting") });
  await expect(count).toBeVisible({ timeout: 5000 });
  await expect(count).toHaveAttribute("title", /Go to Home$/);
  await count.click();
  await expect(projectTab(page, "Home")).toHaveAttribute("aria-selected", "true");
  await expect(homeRow(page, name)).toBeVisible();
  killSession(name);
});

test("Home shows a row under each heading", async ({ page }) => {
  const shots = process.env.BLIMP_HOME_SHOTS;
  const app = fixtureDir("web-app");
  const blimp = fixtureDir("blimp");
  const ask = { kind: "question", questions: [{ question: "Which gesture should win?", multiSelect: false, options: [{ label: "Drawer" }, { label: "Session" }] }], answerable: true };
  // blimpd counts a hook only from the session's start, so every age here is "just now".
  const [s1, s2, s3, s4, s5, s6] = ["s1", "s2", "s3", "s4", "s5", "s6"].map(named);
  fakeClaude(s1, app, { title: "Fix login redirect", hook: { state: "waiting", event: "Notification", prompt: { ...push, risky: true } } });
  fakeClaude(s2, blimp, { title: "Phone swipe", hook: { state: "waiting", event: "Notification", prompt: ask } });
  fakeClaude(s3, blimp, { title: "Usage chart polish", reply: true, note: { status: "done", text: "Chart done, tests pass." } });
  fakeClaude(s4, app, { title: "Sandbox agent run", hook: { state: "working" } });
  fakeClaude(s5, app, { title: "Migrate reports", hook: { state: "done", event: "StopFailure", failure: "rate_limit", message: "You've hit your limit · resets 3am" } });
  startSession(s6, blimp);

  await openApp(page);
  const list = page.locator(".welcome-page .home-list");
  const under = (g: string, name: string) => list.getByRole("group", { name: g }).locator(`.home-row[data-session="${name}"]`);
  await expect(under("Needs you", s1)).toBeVisible({ timeout: 5000 });
  await expect(under("Needs you", s2)).toBeVisible();
  await expect(under("Finished, not read", s3)).toContainText("Chart done, tests pass.");
  await expect(under("Working", s4)).toBeVisible();
  await expect(under("Stopped by a limit", s5)).toBeVisible();
  const risky = homeRow(page, s1);
  await expect(risky.locator(".home-input")).toHaveClass(/risky/);
  await expect(homeRow(page, s2).getByRole("button", { name: "Drawer: Phone swipe" })).toBeVisible();
  // a risky Allow asks again in the row; Cancel takes it back
  await risky.getByRole("button", { name: "Allow: Fix login redirect" }).click();
  await expect(risky).toContainText("Allow this?");
  await expect(risky.getByRole("button", { name: "Yes, allow: Fix login redirect" })).toBeVisible();
  await risky.getByRole("button", { name: "Cancel: Fix login redirect" }).click();
  await expect(risky.getByRole("button", { name: "Allow: Fix login redirect" })).toBeVisible();
  // the rest are folded under "N other", and the choice is kept
  const fold = list.locator(".home-fold");
  await expect(fold).toHaveText(/\d+ other/);
  await expect(homeRow(page, s6)).toHaveCount(0);
  await fold.click();
  await expect(homeRow(page, s6)).toBeVisible();
  await page.reload();
  await expect(homeRow(page, s6)).toBeVisible({ timeout: 5000 });
  await page.locator(".welcome-page .home-fold").click();
  await expect(homeRow(page, s6)).toHaveCount(0);

  if (shots) {
    mkdirSync(shots, { recursive: true });
    // Home's editor area only, tall enough for the whole column.
    await page.keyboard.press("Meta+j");
    await page.setViewportSize({ width: 1400, height: 1300 });
    await page.mouse.move(0, 0);
    const col = page.locator(".welcome-col");
    for (const scheme of ["dark", "light"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      await col.screenshot({ path: join(shots, `home-${scheme}.png`) });
    }
    await page.setViewportSize({ width: 720, height: 1300 });
    await col.screenshot({ path: join(shots, "home-narrow.png") });
  }
});
