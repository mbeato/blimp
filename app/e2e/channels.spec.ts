// Channels & nested active sessions: channel CRUD + pins + smart badges + collapse persistence,
// nested live session ordering/moving/highlight/keyboard navigation/hover +/archive,
// ChannelComposer @claude thread start + archived thread resume, WorkspaceRail + Palette navigation.

import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Locator } from "@playwright/test";
import {
  asked, channelSessionRow, e2e, fakeClaude, fixtureDir, frontChat, frontTab, frontTerm, homeTile,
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

const channelGroup = (wb: Locator, name: string) =>
  wb.locator(".ch-group").filter({
    has: wb.page().locator(".ch-row-main .ch-name", { hasText: new RegExp(`^${name}$`) }),
  });

function writeConv(dir: string, sid: string, lines: unknown[]): string {
  const projects = join(process.env.BLIMP_E2E_CLAUDE!, "projects", dir.replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(projects, { recursive: true });
  const file = join(projects, `${sid}.jsonl`);
  writeFileSync(file, lines.map((l) => JSON.stringify(l) + "\n").join(""));
  return file;
}

test("Back and Forward retrace sessions and channels without undoing panel changes", async ({ page }) => {
  const dir = fixtureDir(`ch-history-${pid}`);
  fakeClaude(sWait, dir, [asked("First task")]);
  fakeClaude(sWork, dir, [asked("Second task")]);
  try {
    await openApp(page, { dir, view: "chat" });
    const wb = frontTab(page);
    const channel = wb.locator(".ch-topbar-name");
    const title = wb.locator(".thread-shell:not([hidden]) .thread-crumb-title");
    const first = channelSessionRow(page, sWait).locator(".ch-thread-main");
    const second = channelSessionRow(page, sWork).locator(".ch-thread-main");
    await expect(channel).toHaveText("general");
    const start = await page.evaluate(() => history.length);
    await first.click();
    await first.click();
    const draft = frontChat(page).getByLabel("Message", { exact: true });
    await draft.fill("unfinished");
    await second.click();
    await wb.getByRole("button", { name: "New channel" }).first().click();
    await wb.getByLabel("New channel name").fill("bugs");
    await wb.getByLabel("New channel name").press("Enter");
    await expect(channel).toHaveText("bugs");
    const files = wb.locator(".layout-toggles").getByRole("button", { name: "Files", exact: true });
    await files.click();
    await expect(files).toHaveAttribute("aria-pressed", "false");
    expect(await page.evaluate(() => history.length)).toBe(start + 3);

    // Put both sessions below the fold, as they would be in a long sidebar.
    await wb.locator(".ch-list").evaluate((el) => {
      el.style.maxHeight = "60px";
      el.scrollTop = 0;
    });
    await expect(second).not.toBeInViewport();
    await page.goBack();
    await expect(title).toHaveText("Second task");
    await expect(second).toBeInViewport();
    await expect(files).toHaveAttribute("aria-pressed", "false");
    await page.goBack();
    await expect(title).toHaveText("First task");
    await expect(draft).toHaveAttribute("data-value", "unfinished");
    await page.goBack();
    await expect(channel).toHaveText("general");
    await page.goForward();
    await expect(title).toHaveText("First task");
    await page.goForward();
    await expect(title).toHaveText("Second task");
    await page.goForward();
    await expect(channel).toHaveText("bugs");

    await wb.locator(".ch-list").evaluate((el) => el.style.removeProperty("max-height"));
    await page.goBack();
    await expect(title).toHaveText("Second task");
    await first.click();
    await expect(title).toHaveText("First task");
    await page.goForward();
    await expect(title).toHaveText("First task");
    await page.reload();
    await expect(title).toHaveText("First task");
  } finally {
    killSession(sWait);
    killSession(sWork);
  }
});

test("desktop mouse side buttons retrace a session and Home in both directions", async ({ page }) => {
  const dir = fixtureDir("ch-mouse");
  fakeClaude(sRail, dir, [asked("Mouse task")]);
  // Only the mouse event runs in desktop mode. Server connections still use the test browser.
  const sideButton = (button: 3 | 4) => page.evaluate((button) => {
    const w = window as Window & { isTauri?: boolean };
    w.isTauri = true;
    document.body.dispatchEvent(new MouseEvent("mousedown", { button, bubbles: true, cancelable: true }));
    delete w.isTauri;
  }, button);
  try {
    await openApp(page, { dir, view: "chat" });
    const row = channelSessionRow(page, sRail).locator(".ch-thread-main");
    await row.click();
    await homeTile(page).click();
    await expect(homeTile(page)).toHaveAttribute("aria-current", "page");
    await sideButton(3);
    await expect(row).toHaveAttribute("aria-selected", "true");
    await sideButton(3);
    await expect(frontTab(page).locator(".ch-topbar-name")).toHaveText("general");
    await sideButton(4);
    await expect(row).toHaveAttribute("aria-selected", "true");
    await sideButton(4);
    await expect(homeTile(page)).toHaveAttribute("aria-current", "page");
  } finally {
    killSession(sRail);
  }
});

test("desktop mouse Back returns to the channel before the prior session even when native release also navigates", async ({ page }) => {
  const dir = fixtureDir(`ch-mouse-ch-${pid}`);
  fakeClaude(sWait, dir, [asked("First mouse task")]);
  fakeClaude(sWork, dir, [asked("Second mouse task")]);
  const sidePressWithNativeDup = async (button: 3 | 4, expectedStep: number, canOvershoot = true) => {
    const delta = button === 3 ? -1 : 1;
    // Dispatch mousedown + mouseup, wait for the first popstate, then simulate a native extra
    // navigation on release and wait for the bounce back to settle on expectedStep.
    await page.evaluate(({ button, delta, canOvershoot }) => new Promise<void>((resolve) => {
      const w = window as Window & { isTauri?: boolean };
      w.isTauri = true;
      let pops = 0;
      const onPop = () => {
        pops += 1;
        if (pops === 1) {
          document.body.dispatchEvent(new MouseEvent("mouseup", { button, bubbles: true, cancelable: true }));
          delete w.isTauri;
          // Simulate a desktop webview / mouse driver firing a second native Back/Forward on release.
          history.go(delta);
          if (!canOvershoot) {
            window.removeEventListener("popstate", onPop);
            setTimeout(resolve, 50);
          }
        } else if (pops === 3) {
          window.removeEventListener("popstate", onPop);
          resolve();
        }
      };
      window.addEventListener("popstate", onPop);
      document.body.dispatchEvent(new MouseEvent("mousedown", { button, bubbles: true, cancelable: true }));
    }), { button, delta, canOvershoot });
    await expect.poll(() => page.evaluate(() => history.state?.blimpStep)).toBe(expectedStep);
  };
  try {
    await openApp(page, { dir, view: "chat" });
    const wb = frontTab(page);
    const channel = wb.locator(".ch-topbar-name");
    const title = wb.locator(".thread-shell:not([hidden]) .thread-crumb-title");
    const first = channelSessionRow(page, sWait).locator(".ch-thread-main");
    const second = channelSessionRow(page, sWork).locator(".ch-thread-main");
    const generalBtn = channelGroup(wb, "general").locator(".ch-row-main");

    // Initial #general (0) -> Session A (1) -> #general channel (2) -> click into Session B (3).
    await first.click();
    await expect(title).toHaveText("First mouse task");
    await generalBtn.click();
    await expect(channel).toHaveText("general");
    await second.click();
    await expect(title).toHaveText("Second mouse task");

    // First mouse Back press must return to #general (step 2), not snap back to Session A (step 1).
    await sidePressWithNativeDup(3, 2, true);
    await expect(channel).toHaveText("general");

    // Second mouse Back press returns to Session A (step 1), not overshoot to initial #general (step 0).
    await sidePressWithNativeDup(3, 1, true);
    await expect(title).toHaveText("First mouse task");

    // Mouse Forward steps back through #general (step 2), then Session B (step 3).
    await sidePressWithNativeDup(4, 2, true);
    await expect(channel).toHaveText("general");
    await sidePressWithNativeDup(4, 3, false);
    await expect(title).toHaveText("Second mouse task");
  } finally {
    killSession(sWait);
    killSession(sWork);
  }
});

test("channel create, pin + move, smart badges, collapse persistence, Pins popover, rename, and delete preserving pin", async ({ page }) => {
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
    const generalGroup = channelGroup(wb, "general");
    const bugsGroup = channelGroup(wb, "bugs");
    const bugsMain = bugsGroup.locator(".ch-row-main");
    await expect(bugsMain).toHaveAttribute("aria-selected", "true");

    // Open thread in #general, pin it, and move it to #bugs.
    await generalGroup.locator(".ch-row-main").click();
    await channelSessionRow(page, sCrud).locator(".ch-thread-main").click();
    await wb.getByRole("button", { name: "Pin", exact: true }).click();
    await expect(wb.getByRole("button", { name: "Unpin", exact: true })).toHaveAttribute("aria-pressed", "true");
    await wb.getByRole("button", { name: "Move to channel", exact: true }).click();
    await page.getByRole("menuitem", { name: /bugs/ }).click();
    await expect(wb.getByRole("button", { name: "Back to #bugs" })).toBeVisible();
    await wb.getByRole("button", { name: "Back to #bugs" }).click();

    // Waiting session nests under #bugs with a waiting dot and accessible question; parent badges are suppressed while expanded.
    waiting(sCrud, permissionHook("Bash", { command: "git status" }));
    const bugsCrudRow = bugsGroup.locator(`.ch-threads .ch-thread-row[data-channel-session="${sCrud}"]`);
    await expect(bugsCrudRow.locator(".ch-state-dot.waiting")).toBeVisible({ timeout: 5000 });
    await expect(bugsCrudRow.locator(".ch-thread-main")).toHaveAttribute("aria-description", /git status/);
    await expect(bugsMain.locator(".ch-badges")).toHaveCount(0);

    // Collapsing #bugs hides .ch-threads, rolls up waiting dot & count onto #bugs, and persists across reload.
    await bugsGroup.locator(".ch-chevron").click();
    await expect(bugsGroup.locator(".ch-chevron")).toHaveAttribute("aria-expanded", "false");
    await expect(bugsGroup.locator(".ch-threads")).toHaveCount(0);
    await expect(bugsMain.locator(".ch-badges .ch-state-dot.waiting")).toBeVisible();
    await expect(bugsMain.locator(".ch-badges .ch-badge-count")).toHaveText("1");

    await page.reload();
    await expect(bugsGroup.locator(".ch-chevron")).toHaveAttribute("aria-expanded", "false", { timeout: 10_000 });
    await expect(bugsGroup.locator(".ch-threads")).toHaveCount(0);
    await expect(bugsMain.locator(".ch-badges .ch-state-dot.waiting")).toBeVisible();
    await expect(bugsMain.locator(".ch-badges .ch-badge-count")).toHaveText("1");

    // Expand #bugs again via chevron before checking Pins popover, rename, and delete.
    await bugsGroup.locator(".ch-chevron").click();
    await expect(bugsGroup.locator(".ch-chevron")).toHaveAttribute("aria-expanded", "true");
    await expect(bugsCrudRow.locator(".ch-state-dot.waiting")).toBeVisible();
    await expect(bugsMain.locator(".ch-badges")).toHaveCount(0);

    await bugsMain.click();
    const pinsBtn = wb.getByRole("button", { name: /Pins/ });
    await expect(pinsBtn.locator(".ch-badge-count")).toHaveText("1");
    await pinsBtn.click();
    const pinsPop = page.getByRole("dialog", { name: "Pinned threads in #bugs" });
    await expect(pinsPop).toContainText("Fix checkout race");
    await page.keyboard.press("Escape");
    await expect(pinsPop).toHaveCount(0);

    // Rename #bugs -> #triage.
    await bugsMain.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Rename…" }).click();
    await wb.getByLabel("Rename #bugs").fill("triage");
    await wb.getByLabel("Rename #bugs").press("Enter");
    const triageGroup = channelGroup(wb, "triage");
    const triageMain = triageGroup.locator(".ch-row-main");
    await expect(triageMain).toBeVisible();
    await expect(wb.locator(".ch-topbar-name")).toHaveText("triage");

    // Delete #triage: moves pinned thread back underneath #general while preserving pin.
    await triageMain.click({ button: "right" });
    await page.getByRole("menuitem", { name: "Delete…" }).click();
    const ask = page.locator(".dialog.ask");
    await expect(ask).toContainText("Delete #triage? Threads in #triage will move to #general.");
    await ask.getByRole("button", { name: "Delete" }).click();
    await expect(triageGroup).toHaveCount(0);
    await expect(wb.locator(".ch-topbar-name")).toHaveText("general");
    const generalCrudRow = generalGroup.locator(`.ch-threads .ch-thread-row[data-channel-session="${sCrud}"]`);
    await expect(generalCrudRow.locator(".ch-state-dot.waiting")).toBeVisible({ timeout: 5000 });
    await expect(generalCrudRow.locator(".ch-thread-main")).toHaveAttribute("aria-description", /git status/);
    await wb.getByRole("button", { name: /Pins/ }).click();
    await expect(page.getByRole("dialog", { name: "Pinned threads in #general" })).toContainText("Fix checkout race");
  } finally {
    notWaiting(sCrud);
    killSession(sCrud);
  }
});

test("workspace opens on #general with nested channel sessions: order, move, collapse, keyboard nav, highlight, +, and archive", async ({ page }) => {
  const dir = fixtureDir("ch-nested");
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

    // Right-side dock is gone; live sessions nest under #general with waiting pinned first.
    await expect(wb.locator(".desk-dock")).toHaveCount(0);
    const generalGroup = channelGroup(wb, "general");
    const generalRow = generalGroup.locator(".ch-row");
    const generalMain = generalGroup.locator(".ch-row-main");
    const generalThreads = generalGroup.locator(".ch-threads .ch-thread-row");
    await expect(generalThreads).toHaveCount(3, { timeout: 10_000 });
    await expect(generalThreads.first()).toHaveAttribute("data-channel-session", sWait);
    const waitingRow = channelSessionRow(page, sWait);
    await waitingRow.hover();
    await expect(page.getByRole("tooltip")).toContainText("echo hi");
    expect((await waitingRow.boundingBox())!.height).toBe((await channelSessionRow(page, sWork).boundingBox())!.height);
    await expect(generalGroup.locator(`.ch-threads .ch-thread-row[data-channel-session="${sWork}"]`)).toBeVisible();
    await expect(generalGroup.locator(`.ch-threads .ch-thread-row[data-channel-session="${sDone}"]`)).toBeVisible();
    await expect(channelSessionRow(page, sWork).locator(".ch-thread-main")).not.toHaveAttribute("aria-description");
    await expect(channelSessionRow(page, sDone).locator(".ch-thread-main")).not.toHaveAttribute("aria-description");

    // Create #ops and move sWork underneath it via the nested session context menu.
    await wb.getByRole("button", { name: "New channel" }).first().click();
    const create = wb.getByRole("dialog", { name: "New channel" });
    await expect(create).toContainText("Saved and run on");
    await expect(create.locator("select")).toHaveCount(0);
    await wb.getByLabel("New channel name").fill("ops");
    await wb.getByLabel("New channel name").press("Enter");
    await expect(wb.locator(".ch-topbar-name")).toHaveText("ops");
    const opsGroup = channelGroup(wb, "ops");
    const opsMain = opsGroup.locator(".ch-row-main");

    await channelSessionRow(page, sWork).locator(".ch-thread-main").click({ button: "right" });
    await page.getByRole("menuitem", { name: "Move to #ops" }).click();
    await expect(opsGroup.locator(`.ch-threads .ch-thread-row[data-channel-session="${sWork}"]`)).toBeVisible({ timeout: 5000 });
    await expect(generalGroup.locator(`.ch-threads .ch-thread-row[data-channel-session="${sWork}"]`)).toHaveCount(0);
    await expect(generalThreads).toHaveCount(2);

    // Pin / unpin sWork from the nested session context menu updates #ops Pins badge count.
    const opsPinsCount = wb.getByRole("button", { name: /Pins/ }).locator(".ch-badge-count");
    await channelSessionRow(page, sWork).locator(".ch-thread-main").click({ button: "right" });
    await page.getByRole("menuitem", { name: "Pin thread" }).click();
    await expect(opsPinsCount).toHaveText("1");
    await channelSessionRow(page, sWork).locator(".ch-thread-main").click({ button: "right" });
    await page.getByRole("menuitem", { name: "Unpin thread" }).click();
    await expect(opsPinsCount).toHaveText("0");

    // Keyboard navigation: ArrowLeft/ArrowRight collapse/expand + ArrowDown traversal across channels and nested sessions.
    await generalMain.focus();
    await page.keyboard.press("ArrowDown");
    await expect(channelSessionRow(page, sWait).locator(".ch-thread-main")).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(channelSessionRow(page, sDone).locator(".ch-thread-main")).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(opsMain).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(channelSessionRow(page, sWork).locator(".ch-thread-main")).toBeFocused();

    await opsMain.focus();
    await page.keyboard.press("ArrowLeft");
    await expect(opsGroup.locator(".ch-chevron")).toHaveAttribute("aria-expanded", "false");
    await expect(opsGroup.locator(".ch-threads")).toHaveCount(0);
    await page.keyboard.press("ArrowRight");
    await expect(opsGroup.locator(".ch-chevron")).toHaveAttribute("aria-expanded", "true");
    await expect(opsGroup.locator(`.ch-threads .ch-thread-row[data-channel-session="${sWork}"]`)).toBeVisible();

    // Active highlight: clicking sDone highlights only sDone; collapsing #general moves highlight to #general; expanding restores sDone.
    await channelSessionRow(page, sDone).locator(".ch-thread-main").click();
    await expect(channelSessionRow(page, sDone)).toHaveClass(/\bactive\b/);
    await expect(channelSessionRow(page, sDone).locator(".ch-thread-main")).toHaveAttribute("aria-selected", "true");
    await expect(generalRow).not.toHaveClass(/\bactive\b/);
    await expect(generalMain).toHaveAttribute("aria-selected", "false");
    await expect(wb.locator(".thread-shell:not([hidden]) .thread-crumb-title")).toHaveText("Done task");

    await generalGroup.locator(".ch-chevron").click();
    await expect(generalGroup.locator(".ch-threads")).toHaveCount(0);
    await expect(generalRow).toHaveClass(/\bactive\b/);
    await expect(generalMain).toHaveAttribute("aria-selected", "true");

    await generalGroup.locator(".ch-chevron").click();
    await expect(channelSessionRow(page, sDone)).toHaveClass(/\bactive\b/);
    await expect(generalRow).not.toHaveClass(/\bactive\b/);

    // ThreadHeader back button & ⌘[ return to #general and highlight #general.
    await wb.getByRole("button", { name: "Back to #general" }).click();
    await expect(wb.locator(".ch-view")).toBeVisible();
    await expect(wb.locator(".ch-topbar-name")).toHaveText("general");
    await expect(generalRow).toHaveClass(/\bactive\b/);

    await channelSessionRow(page, sDone).locator(".ch-thread-main").click();
    await expect(wb.locator(".thread-shell:not([hidden]) .thread-crumb-title")).toHaveText("Done task");
    await page.keyboard.press("Meta+BracketLeft");
    await expect(wb.locator(".ch-view")).toBeVisible();
    await expect(generalRow).toHaveClass(/\bactive\b/);

    // Hover + (.ch-add-btn) on #ops switches to #ops and focuses its composer.
    await opsGroup.locator(".ch-row").hover();
    await opsGroup.locator(".ch-add-btn").click();
    await expect(wb.locator(".ch-topbar-name")).toHaveText("ops");
    await expect(wb.getByLabel("Message #ops")).toBeFocused();

    // Archive via .ch-thread-x: idle sDone archives immediately and leaves archived card in #general.
    await generalMain.click();
    await channelSessionRow(page, sDone).hover();
    await channelSessionRow(page, sDone).locator(".ch-thread-x").click();
    await expect(channelSessionRow(page, sDone)).toHaveCount(0, { timeout: 5000 });
    await expect(wb.locator(".ch-msg-thread", { hasText: "Done task" })).toContainText("Archived", { timeout: 5000 });

    // Archive via .ch-thread-x on working sWork prompts confirmation dialog; cancelling keeps it live.
    await channelSessionRow(page, sWork).hover();
    await channelSessionRow(page, sWork).locator(".ch-thread-x").click();
    const ask = page.locator(".dialog.ask");
    await expect(ask).toContainText("Archive active thread?");
    await ask.getByRole("button", { name: "Cancel" }).click();
    await expect(ask).toHaveCount(0);
    await expect(channelSessionRow(page, sWork)).toBeVisible();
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
    await expect(wb.locator(".thread-shell:not([hidden]) .thread-crumb-title")).toHaveText("Earlier auth audit");
    await expect(wb.locator(".thread-shell:not([hidden]) .thread-head .ch-archived-tag")).toHaveText("Archived");
    await expect(wb.locator(".archived-chat")).toContainText("Audit complete.");

    const replyBox = wb.getByLabel("Reply to Earlier auth audit");
    await replyBox.fill("Follow up check");
    await replyBox.press("Enter");
    await expect(frontChat(page).locator(".chat-msg.user").last()).toContainText("Follow up check", { timeout: 5000 });
    await wb.locator(".thread-shell:not([hidden]) .view-switch").getByRole("button", { name: "Terminal" }).click();
    await expect.poll(() => screenText(frontTerm(page))).toContain("fake claude");

    // Back to #general and start a new thread via @claude mention.
    await page.keyboard.press("Meta+BracketLeft");
    await expect(wb.locator(".ch-view")).toBeVisible();
    const box = wb.getByLabel("Message #general");
    await box.click();
    await box.type("@cl");
    const mentionPop = wb.locator(".ch-mention-pop");
    await expect(mentionPop).toBeVisible();
    await expect(mentionPop.getByRole("option", { name: /^@claude\s/, selected: true })).toBeVisible();
    await box.press("Enter");
    await expect(box).toHaveAttribute("data-value", "@claude ");
    await box.type("Inspect auth flow");
    await box.press("Enter");

    await expect(wb.locator(".thread-shell:not([hidden]) .thread-head")).toBeVisible({ timeout: 10_000 });
    await wb.locator(".thread-shell:not([hidden]) .view-switch").getByRole("button", { name: "Terminal" }).click();
    await expect.poll(() => screenText(frontTerm(page)).then((t) => t.replace(/\n/g, ""))).toContain("Inspect auth flow");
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
    const layout = { tabs: [tab(null), tab(wsA), tab(wsB)], active: 1, show: { files: true, editor: true, term: true, sessions: true, browsers: true } };
    const { base, token } = e2e();
    await page.goto(`/?${new URLSearchParams({ blimpd: base, token, layout: JSON.stringify(layout) })}`);

    await expect(page.locator(".ws-rail .ws-home")).toBeVisible();
    await expect(page.locator(".ws-rail [data-ws-tile]")).toHaveCount(2);
    await expect(wsTile(page, "ch-rail-a")).toHaveAttribute("aria-current", "page");
    await expect(channelSessionRow(page, sRail)).toBeVisible({ timeout: 10_000 });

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
    await expect(channelSessionRow(page, sRail)).toHaveClass(/\bactive\b/);
    await expect(frontTab(page).locator(".thread-shell:not([hidden]) .thread-crumb-title")).toHaveText("Rail thread task");

    // Right-click Remove workspace on wsB tile.
    await wsTile(page, "ch-rail-b").click({ button: "right" });
    await page.getByRole("menuitem", { name: "Remove workspace" }).click();
    await expect(page.locator(".ws-rail [data-ws-tile]")).toHaveCount(1);
    await expect(wsTile(page, "ch-rail-b")).toHaveCount(0);
  } finally {
    killSession(sRail);
  }
});
