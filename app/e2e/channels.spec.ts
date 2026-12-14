// 0.4.0 Channels & Desk: channel CRUD + pins + badges, ActiveSessionsDock scope/grouping/archiving,
// ChannelComposer @claude thread start + archived thread resume, WorkspaceRail + Palette navigation.

import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import {
  asked, deskRow, e2e, fakeClaude, fixtureDir, frontChat, frontTab, frontTerm, homeTile,
  killSession, killTestSessions, notWaiting, openApp, permissionHook, said, screenText,
  startSession, waiting, wsTile, zmxEnv,
} from "./helpers";

const pid = process.pid;
const sCrud = `blimpe2e-chcrud-${pid}`;
const sWait = `blimpe2e-chwait-${pid}`;
const sWork = `blimpe2e-chwork-${pid}`;
const sDone = `blimpe2e-chdone-${pid}`;
const sRail = `blimpe2e-chrail-${pid}`;

test.afterAll(async () => {
  for (const s of [sCrud, sWait, sWork, sDone, sRail]) {
    notWaiting(s);
    killSession(s);
  }
  await killTestSessions();
});

const zmxNames = () =>
  execFileSync("zmx", ["list", "--short"], { env: zmxEnv(), encoding: "utf8", timeout: 10_000 }).split("\n").filter(Boolean);

function writeConv(dir: string, sid: string, lines: unknown[]): string {
  const projects = join(process.env.BLIMP_E2E_CLAUDE!, "projects", dir.replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(projects, { recursive: true });
  const file = join(projects, `${sid}.jsonl`);
  writeFileSync(file, lines.map((l) => JSON.stringify(l) + "\n").join(""));
  return file;
}

test("channel create, pin + move, badges, Pins popover, rename, and delete preserving pin", async ({ page }) => {
  const dir = fixtureDir("ch-crud");
  fakeClaude(sCrud, dir, [asked("Fix checkout race"), said("Looking at locks.")]);

  try {
    await openApp(page, { dir, view: "chat" });
    const wb = frontTab(page);
    await expect(wb.locator(".ch-topbar-name")).toHaveText("general");

    // Create #bugs.
    await wb.getByRole("button", { name: "New channel" }).first().click();
    await wb.getByLabel("New channel name").fill("bugs");
    await wb.getByLabel("New channel name").press("Enter");
    await expect(wb.locator(".ch-topbar-name")).toHaveText("bugs");
    const bugsRow = wb.locator(".ch-row", { hasText: "bugs" });
    await expect(bugsRow).toHaveAttribute("aria-selected", "true");

    // Open thread in #general, pin it, and move it to #bugs.
    await wb.locator(".ch-row", { hasText: "general" }).click();
    await deskRow(page, sCrud).locator(".desk-row-main").click();
    await wb.getByRole("button", { name: "Pin", exact: true }).click();
    await expect(wb.getByRole("button", { name: "Unpin", exact: true })).toHaveAttribute("aria-pressed", "true");
    await wb.getByRole("button", { name: "Move to channel", exact: true }).click();
    await page.getByRole("menuitem", { name: /bugs/ }).click();
    await expect(wb.getByRole("button", { name: "Back to #bugs" })).toBeVisible();
    await wb.getByRole("button", { name: "Back to #bugs" }).click();

    // Waiting session updates ChannelSidebar waiting dot & active count, and appears in Pins popover.
    waiting(sCrud, permissionHook("Bash", { command: "git status" }));
    await expect(bugsRow.locator(".ch-badges .ch-state-dot.waiting")).toBeVisible({ timeout: 5000 });
    await expect(bugsRow.locator(".ch-badges .ch-badge-count")).toHaveText("1");
    const pinsBtn = wb.getByRole("button", { name: /Pins/ });
    await expect(pinsBtn.locator(".ch-badge-count")).toHaveText("1");
    await pinsBtn.click();
    const pinsPop = page.getByRole("dialog", { name: "Pinned threads in #bugs" });
    await expect(pinsPop).toContainText("Fix checkout race");
    await page.keyboard.press("Escape");
    await expect(pinsPop).toHaveCount(0);

    // Rename #bugs -> #triage.
    await bugsRow.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Rename…" }).click();
    await wb.getByLabel("Rename #bugs").fill("triage");
    await wb.getByLabel("Rename #bugs").press("Enter");
    const triageRow = wb.locator(".ch-row", { hasText: "triage" });
    await expect(triageRow).toBeVisible();
    await expect(wb.locator(".ch-topbar-name")).toHaveText("triage");

    // Delete #triage: moves pinned thread back to #general while preserving pin.
    await triageRow.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Delete…" }).click();
    const ask = page.locator(".dialog.ask");
    await expect(ask).toContainText("Delete #triage? Threads in #triage will move to #general.");
    await ask.getByRole("button", { name: "Delete" }).click();
    await expect(triageRow).toHaveCount(0);
    await expect(wb.locator(".ch-topbar-name")).toHaveText("general");
    await expect(wb.locator(".ch-row", { hasText: "general" }).locator(".ch-badges .ch-badge-count")).toHaveText("1");
    await wb.getByRole("button", { name: /Pins/ }).click();
    await expect(page.getByRole("dialog", { name: "Pinned threads in #general" })).toContainText("Fix checkout race");
  } finally {
    notWaiting(sCrud);
    killSession(sCrud);
  }
});

test("workspace opens on #general and ActiveSessionsDock scopes, groups, opens, goes back, and archives", async ({ page }) => {
  const dir = fixtureDir("ch-desk");
  fakeClaude(sWait, dir, [asked("Wait task")]);
  fakeClaude(sWork, dir, [asked("Work task")]);
  startSession(sDone, dir);
  const donePid = execFileSync("zmx", ["list"], { env: zmxEnv(), encoding: "utf8" }).match(new RegExp(`name=${sDone}\\tpid=(\\d+)`))![1];
  const doneSid = crypto.randomUUID();
  const claudeDir = process.env.BLIMP_E2E_CLAUDE!;
  mkdirSync(join(claudeDir, "sessions"), { recursive: true });
  const doneConv = writeConv(realpathSync(dir), doneSid, [asked("Done task"), said("Finished.")]);
  writeFileSync(join(claudeDir, "sessions", `${donePid}.json`), JSON.stringify({ sessionId: doneSid, status: "idle" }));
  waiting(sWait, permissionHook("Bash", { command: "echo hi" }));
  mkdirSync(e2e().statusDir, { recursive: true });
  writeFileSync(join(e2e().statusDir, `${sWork}.json`), JSON.stringify({ state: "working", at: Date.now() }));

  try {
    await openApp(page, { dir, view: "chat" });
    const wb = frontTab(page);
    await expect(wb.locator(".ch-view")).toBeVisible();
    await expect(wb.locator(".ch-topbar-name")).toHaveText("general");

    // Needs you / Working / Done groups in Desk.
    const dock = wb.locator(".desk-dock");
    await expect(dock.locator(".desk-count")).toHaveText("3");
    await expect(dock.getByRole("group", { name: "Needs you" }).locator(`[data-desk-session="${sWait}"]`)).toBeVisible();
    await expect(dock.getByRole("group", { name: "Working" }).locator(`[data-desk-session="${sWork}"]`)).toBeVisible();
    await expect(dock.getByRole("group", { name: "Done" }).locator(`[data-desk-session="${sDone}"]`)).toBeVisible();

    // Scope toggle: All channels vs empty #ops.
    await wb.getByRole("button", { name: "New channel" }).first().click();
    await wb.getByLabel("New channel name").fill("ops");
    await wb.getByLabel("New channel name").press("Enter");
    await expect(wb.locator(".ch-topbar-name")).toHaveText("ops");
    await dock.locator(".desk-scope").getByRole("button", { name: "#ops" }).click();
    await expect(dock.locator(".desk-count")).toHaveText("0");
    await expect(dock.locator(".desk-empty")).toContainText("Desk is clear.");
    await dock.locator(".desk-scope").getByRole("button", { name: "All channels" }).click();
    await expect(dock.locator(".desk-count")).toHaveText("3");

    // Click row -> live thread; ThreadHeader back button & ⌘[ return to channel.
    await deskRow(page, sDone).locator(".desk-row-main").click();
    await expect(deskRow(page, sDone)).toHaveClass(/\bactive\b/);
    await expect(wb.locator(".thread-crumb-title")).toHaveText("Done task");
    await wb.getByRole("button", { name: "Back to #general" }).click();
    await expect(wb.locator(".ch-view")).toBeVisible();
    await expect(wb.locator(".ch-topbar-name")).toHaveText("general");

    await deskRow(page, sDone).locator(".desk-row-main").click();
    await expect(wb.locator(".thread-crumb-title")).toHaveText("Done task");
    await page.keyboard.press("Meta+BracketLeft");
    await expect(wb.locator(".ch-view")).toBeVisible();

    // Archive via .desk-row-x removes live row and leaves archived card in #general.
    await deskRow(page, sDone).locator(".desk-row-x").click();
    await expect(deskRow(page, sDone)).toHaveCount(0, { timeout: 5000 });
    await expect(dock.locator(".desk-count")).toHaveText("2");
    await expect(wb.locator(".ch-msg-thread", { hasText: "Done task" })).toContainText("Archived", { timeout: 5000 });
  } finally {
    rmSync(doneConv, { force: true });
    notWaiting(sWait);
    notWaiting(sWork);
    for (const s of [sWait, sWork, sDone]) killSession(s);
  }
});

test("ChannelComposer starts @claude thread and archived thread card views and resumes", async ({ page }) => {
  const dir = fixtureDir(`blimpe2e-chcomp-${pid}`);
  const sid = crypto.randomUUID();
  const convFile = writeConv(dir, sid, [{ ...asked("Earlier auth audit"), cwd: dir }, said("Audit complete.")]);

  const before = zmxNames();
  try {
    await openApp(page, { dir, view: "chat" });
    const wb = frontTab(page);

    // View archived card and resume it into a live ChatView.
    const archivedCard = wb.locator(".ch-msg-thread", { hasText: "Earlier auth audit" });
    await expect(archivedCard).toContainText("Archived");
    await archivedCard.click();
    await expect(wb.locator(".thread-crumb-title")).toHaveText("Earlier auth audit");
    await expect(wb.locator(".thread-head .ch-archived-tag")).toHaveText("Archived");
    await expect(wb.locator(".archived-chat")).toContainText("Audit complete.");

    const replyBox = wb.getByLabel("Reply to Earlier auth audit");
    await replyBox.fill("Follow up check");
    await replyBox.press("Enter");
    await expect(frontChat(page).locator(".chat-msg.user").last()).toContainText("Follow up check", { timeout: 5000 });
    await wb.locator(".view-switch").getByRole("button", { name: "Terminal" }).click();
    await expect.poll(() => screenText(frontTerm(page))).toContain("fake claude");

    // Back to #general and start a new thread via @claude mention.
    await page.keyboard.press("Meta+BracketLeft");
    await expect(wb.locator(".ch-view")).toBeVisible();
    const box = wb.getByLabel("Message #general");
    await box.click();
    await box.type("@cl");
    const mentionPop = wb.locator(".ch-mention-pop");
    await expect(mentionPop).toBeVisible();
    await expect(mentionPop.getByRole("option", { name: /@claude/ })).toBeVisible();
    await box.press("Enter");
    await expect(box).toHaveValue("@claude ");
    await box.type("Inspect auth flow");
    await box.press("Enter");

    await expect(wb.locator(".thread-head")).toBeVisible({ timeout: 10_000 });
    await wb.locator(".view-switch").getByRole("button", { name: "Terminal" }).click();
    await expect.poll(() => screenText(frontTerm(page)).then((t) => t.replace(/\s+/g, " "))).toContain("Inspect auth flow");
  } finally {
    rmSync(convFile, { force: true });
    for (const s of zmxNames()) {
      if (!before.includes(s) && s.startsWith(`blimpe2e-chcomp-${pid}-`)) killSession(s);
    }
  }
});

test("WorkspaceRail tiles, ⌘1/⌘2 switching, Remove workspace, and ⌘K jump to channel and thread", async ({ page }) => {
  const wsA = fixtureDir("ch-rail-a");
  const wsB = fixtureDir("ch-rail-b");
  fakeClaude(sRail, wsA, [asked("Rail thread task"), said("Ready.")]);

  try {
    const tab = (dir: string | null) => ({ server: "localhost", dir, panes: [], focus: 0, groups: [] });
    const layout = { tabs: [tab(null), tab(wsA), tab(wsB)], active: 1, show: { files: true, editor: true, term: true, sessions: true, browsers: true, desk: true } };
    const { base, token } = e2e();
    await page.goto(`/?${new URLSearchParams({ blimpd: base, token, layout: JSON.stringify(layout) })}`);

    await expect(page.locator(".ws-rail .ws-home")).toBeVisible();
    await expect(page.locator(".ws-rail [data-ws-tile]")).toHaveCount(2);
    await expect(wsTile(page, "ch-rail-a")).toHaveAttribute("aria-current", "page");
    await expect(deskRow(page, sRail)).toBeVisible({ timeout: 10_000 });

    // ⌘1 -> Home, ⌘3 -> wsB (create #design), ⌘2 -> wsA.
    await page.keyboard.press("Meta+Digit1");
    await expect(homeTile(page)).toHaveAttribute("aria-current", "page");
    await page.keyboard.press("Meta+Digit3");
    await expect(wsTile(page, "ch-rail-b")).toHaveAttribute("aria-current", "page");
    const newChBtn = frontTab(page).getByRole("button", { name: "New channel" }).first();
    await expect(newChBtn).toBeEnabled();
    await newChBtn.click();
    await frontTab(page).getByLabel("New channel name").fill("design");
    await frontTab(page).getByLabel("New channel name").press("Enter");
    await expect(frontTab(page).locator(".ch-topbar-name")).toHaveText("design");

    await page.keyboard.press("Meta+Digit2");
    await expect(wsTile(page, "ch-rail-a")).toHaveAttribute("aria-current", "page");

    // ⌘K jumps to #design in wsB, then to sRail thread in wsA.
    await page.keyboard.press("Meta+k");
    const palette = page.getByPlaceholder("Jump to workspace, channel, or thread…");
    await palette.fill("#design");
    await page.keyboard.press("Enter");
    await expect(wsTile(page, "ch-rail-b")).toHaveAttribute("aria-current", "page");
    await expect(frontTab(page).locator(".ch-topbar-name")).toHaveText("design");

    await page.keyboard.press("Meta+k");
    await palette.fill("Rail thread task");
    await page.keyboard.press("Enter");
    await expect(wsTile(page, "ch-rail-a")).toHaveAttribute("aria-current", "page");
    await expect(deskRow(page, sRail)).toHaveClass(/\bactive\b/);
    await expect(frontTab(page).locator(".thread-crumb-title")).toHaveText("Rail thread task");

    // Right-click Remove workspace on wsB tile.
    await wsTile(page, "ch-rail-b").click({ button: "right" });
    await page.getByRole("menuitem", { name: "Remove workspace" }).click();
    await expect(page.locator(".ws-rail [data-ws-tile]")).toHaveCount(1);
    await expect(wsTile(page, "ch-rail-b")).toHaveCount(0);
  } finally {
    killSession(sRail);
  }
});
