// Workspaces on the left rail, the layout buttons at the top right, and terminal splits made on
// Home by dragging a session from the list onto the terminal.

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { deskRow, e2e, fixtureDir, frontTab, frontTerm, homeTile, killSession, openApp, openSessionTab, projectTab, screenText, sessionRow, splitTerm, startSession, useClipboard } from "./helpers";

const pid = process.pid;
const tabA = `blimpe2e-taba-${pid}`;
const tabB = `blimpe2e-tabb-${pid}`;
const left = `blimpe2e-splitl-${pid}`;
const right = `blimpe2e-splitr-${pid}`;
const toggled = `blimpe2e-toggle-${pid}`;
const ordered = `blimpe2e-order-${pid}`;
const third = `blimpe2e-third-${pid}`;

test.afterEach(async ({ context }) => {
  for (const p of context.pages()) await p.close().catch(() => {});
  [tabA, tabB, left, right, toggled, third, ...[0, 1, 2].map((i) => `${ordered}-${i}`)].forEach(killSession);
});

const jump = async (page: Page, name: string) => {
  await page.keyboard.press("Meta+k");
  await page.getByPlaceholder("Jump to workspace, channel, or thread…").fill(name);
  await page.keyboard.press("Enter");
};

const layoutOf = (page: Page) => JSON.parse(new URL(page.url()).searchParams.get("layout")!);

async function openHome(page: Page, session: string) {
  await openApp(page, { dir: e2e().fixtures, session });
  const row = sessionRow(page, session);
  await expect(row).toBeVisible({ timeout: 10_000 });
  if (!((await row.getAttribute("class")) ?? "").includes("selected")) {
    await row.locator(".srow-main").click();
  }
  await expect(splitTerm(page, session).locator(".xterm")).toBeVisible();
}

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

test("dragging a session onto the terminal splits it; splits move, close, and Esc cancels a drag", async ({ page }) => {
  const dir = e2e().fixtures;
  startSession(left, dir);
  startSession(right, dir);
  await openHome(page, left);
  await expect(sessionRow(page, right)).toBeVisible();

  const terms = frontTab(page).locator(".tpane-terms");
  // Drags a session's row to a point across the terminal (0..1 of its width).
  const drag = async (name: string, at: number, opts: { cancel?: boolean } = {}) => {
    const row = (await sessionRow(page, name).boundingBox())!;
    const box = (await terms.boundingBox())!;
    await page.mouse.move(row.x + 40, row.y + row.height / 2);
    await page.mouse.down();
    const to = { x: box.x + box.width * at, y: box.y + box.height / 2 };
    await page.mouse.move(to.x, to.y, { steps: 12 });
    await expect(terms.locator(".drop-zone")).toBeVisible();
    // The row itself moves with the pointer, held where it was grabbed (40 px in, mid-height),
    // and leaves an empty slot in the list.
    const ghost = page.locator(".drag-ghost");
    await expect(ghost).toBeVisible();
    await expect(ghost).toContainText(name);
    const g = (await ghost.boundingBox())!;
    expect(Math.abs(g.x + 40 - to.x)).toBeLessThanOrEqual(3);
    expect(Math.abs(g.y + g.height / 2 - to.y)).toBeLessThanOrEqual(3);
    expect(Math.abs(g.width - row.width)).toBeLessThanOrEqual(2);
    await expect(sessionRow(page, name)).toHaveClass(/dragging/);
    if (opts.cancel) await page.keyboard.press("Escape");
    await page.mouse.up();
    await expect(terms.locator(".drop-zone")).toHaveCount(0);
  };
  const xOf = async (name: string) => (await frontTab(page).locator(`.tsplit[data-split="${name}"]`).boundingBox())!.x;

  // Onto the right half: a second split on the right, with the keyboard.
  await drag(right, 0.8);
  await expect(splitTerm(page, left)).toBeVisible();
  await expect(splitTerm(page, right).locator(".xterm")).toBeVisible();
  expect(await xOf(right)).toBeGreaterThan(await xOf(left));
  await expect.poll(() => layoutOf(page).tabs[0].panes).toEqual([left, right]);
  await page.keyboard.type("to-the-right\n");
  await expect.poll(() => screenText(splitTerm(page, right))).toContain("to-the-right");
  expect(await screenText(splitTerm(page, left))).not.toContain("to-the-right");
  await expect(sessionRow(page, right)).toHaveClass(/selected/);
  await expect(sessionRow(page, left)).toHaveClass(/shown/);

  // Onto the left half of the left split: it moves there, scrollback and all.
  await drag(right, 0.1);
  await expect.poll(() => layoutOf(page).tabs[0].panes).toEqual([right, left]);
  expect(await xOf(right)).toBeLessThan(await xOf(left));
  await expect.poll(() => screenText(splitTerm(page, right))).toContain("to-the-right");

  // Esc during a drag: nothing changes.
  await drag(left, 0.1, { cancel: true });
  await expect.poll(() => layoutOf(page).tabs[0].panes).toEqual([right, left]);

  // A split's × closes the split; the session keeps running and stays in the list.
  await frontTab(page).getByRole("button", { name: `Close split: ${right}` }).click();
  await expect(splitTerm(page, right)).toBeHidden();
  await expect(frontTab(page).locator(".tsplit-head")).toHaveCount(0);
  await expect(sessionRow(page, right)).toBeVisible();
  await expect.poll(() => layoutOf(page).tabs[0].panes).toEqual([left]);
  // A click in the list shows it in the (one) split instead.
  await sessionRow(page, right).locator(".srow-main").click();
  await expect.poll(() => layoutOf(page).tabs[0].panes).toEqual([right]);
  await expect.poll(() => screenText(splitTerm(page, right))).toContain("to-the-right");
});

// Splits [left, right] on Home, by dragging right onto the right half.
async function splitTwo(page: Page) {
  await openHome(page, left);
  const row = (await sessionRow(page, right).boundingBox())!;
  const box = (await frontTab(page).locator(".tpane-terms").boundingBox())!;
  await page.mouse.move(row.x + 40, row.y + row.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.8, box.y + box.height / 2, { steps: 10 });
  await page.mouse.up();
  await expect.poll(() => layoutOf(page).tabs[0].panes).toEqual([left, right]);
}

test("the files, the session list and the splits can each be dragged wider and narrower", async ({ page }) => {
  const dir = e2e().fixtures;
  startSession(left, dir);
  startSession(right, dir);
  await splitTwo(page);
  const ws = frontTab(page);
  const width = (css: string) => ws.locator(css).first().evaluate((e) => Math.round(e.getBoundingClientRect().width));
  const pull = async (name: string, dx: number) => {
    const b = (await ws.getByRole("separator", { name }).first().boundingBox())!;
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width / 2 + dx, b.y + b.height / 2, { steps: 8 });
    await page.mouse.up();
  };

  const tree = await width(".wb-tree");
  await pull("Resize files", 100);
  expect(Math.abs((await width(".wb-tree")) - (tree + 100))).toBeLessThanOrEqual(2);

  const list = await width(".slist");
  await pull("Resize sessions", -100);
  expect(Math.abs((await width(".slist")) - (list + 100))).toBeLessThanOrEqual(2);
  await pull("Resize sessions", 150);
  expect(Math.abs((await width(".slist")) - (list - 50))).toBeLessThanOrEqual(2);

  const before = await width(`.tsplit[data-split="${left}"]`);
  await pull("Resize split", -120);
  expect(await width(`.tsplit[data-split="${left}"]`)).toBeLessThan(before - 100);
});

test("right-click a session: Open in New Window moves it to a new window; Open All Splits moves the group", async ({ page, context }) => {
  const dir = e2e().fixtures;
  startSession(left, dir);
  startSession(right, dir);
  await splitTwo(page);

  await sessionRow(page, right).click({ button: "right" });
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem")).toHaveText(["Open in New Window", "Open All Splits in New Window", "Unsplit", "Copy Reference"]);
  const popup = context.waitForEvent("page");
  await menu.getByRole("menuitem", { name: "Open in New Window" }).click();
  const win = await popup;
  await expect(splitTerm(win, right).locator(".xterm")).toBeVisible();
  await expect(homeTile(win)).toHaveAttribute("aria-current", "page");
  // It left this window, which keeps the other split.
  await expect.poll(() => layoutOf(page).tabs[0].panes).toEqual([left]);
  await expect(menu).toHaveCount(0);
  await win.close();

  // Back as a split, then the whole group from a split's header.
  await splitTwo(page);
  const popup2 = context.waitForEvent("page");
  await frontTab(page).locator(`.tsplit[data-split="${left}"] .tsplit-head`).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Open All Splits in New Window" }).click();
  const win2 = await popup2;
  await expect.poll(() => layoutOf(win2).tabs[0]?.panes).toEqual([left, right]);
  await expect(splitTerm(win2, left).locator(".xterm")).toBeVisible();
  await expect(splitTerm(win2, right).locator(".xterm")).toBeVisible();
  // This window doesn't pick one of them to fill its terminal again.
  await expect.poll(() => layoutOf(page).tabs[0].panes).toEqual([]);
  await expect(frontTab(page).locator(".tpane-terms")).toContainText("Pick a session on the right");
  await win2.close();
});

// Unsplit, from a session's right-click: the split on screen leaves that session there alone; a
// kept split group (another session on screen) comes apart. A session in no split has no Unsplit.
test("right-click Unsplit: a split's sessions are each on their own again", async ({ page, context, browserName }) => {
  const clip = await useClipboard(page, context, browserName);
  const dir = e2e().fixtures;
  startSession(left, dir);
  startSession(right, dir);
  startSession(third, dir);
  const layout = () => layoutOf(page).tabs[0];
  await splitTwo(page);

  await sessionRow(page, right).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Unsplit" }).click();
  await expect.poll(() => layout().panes).toEqual([right]);
  expect(layout().groups).toEqual([]);
  await sessionRow(page, third).click({ button: "right" });
  await expect(page.getByRole("menu").getByRole("menuitem")).toHaveText(["Open in New Window", "Copy Reference"]);
  // Copy Reference: what another session's Claude needs to find this one (a shell: its name and folder).
  await page.getByRole("menuitem", { name: "Copy Reference" }).click();
  await expect.poll(() => clip.read()).toMatch(new RegExp(`^Another blimp session: ${third}, in /.+\\.$`));

  // Split again, then another session on screen: the split is kept as a group, and comes apart too.
  await splitTwo(page);
  await sessionRow(page, third).click();
  await expect.poll(() => layout().groups).toEqual([[left, right]]);
  await sessionRow(page, left).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Unsplit" }).click();
  await expect.poll(() => layout().groups).toEqual([]);
  expect(layout().panes).toEqual([third]);
});

test("a session dragged out of the window opens in a new window", async ({ page, context }) => {
  const dir = e2e().fixtures;
  startSession(left, dir);
  startSession(right, dir);
  await splitTwo(page);
  const head = (await frontTab(page).locator(`.tsplit[data-split="${right}"] .tsplit-head`).boundingBox())!;
  const popup = context.waitForEvent("page");
  await page.mouse.move(head.x + 60, head.y + head.height / 2);
  await page.mouse.down();
  await page.mouse.move(head.x + 200, head.y + 100, { steps: 5 });
  await page.mouse.move(-40, 300, { steps: 5 });
  await page.mouse.up();
  const win = await popup;
  await expect(splitTerm(win, right).locator(".xterm")).toBeVisible();
  await expect.poll(() => layoutOf(page).tabs[0].panes).toEqual([left]);
  await win.close();
});

test("the splits on screen show as a group: joined, numbered like their headers", async ({ page }) => {
  const dir = e2e().fixtures;
  startSession(left, dir);
  startSession(right, dir);
  await openHome(page, left);
  await expect(frontTab(page).locator(".sgroup")).toHaveCount(0);
  await splitTwo(page);
  const group = frontTab(page).locator(".sgroup");
  await expect(group.locator(".srow")).toHaveCount(2);
  await expect(group.locator(".srow").nth(0)).toHaveAttribute("data-session", left);
  await expect(group.locator(".srow").nth(1)).toHaveAttribute("data-session", right);
  await expect(group.locator(".split-num")).toHaveText(["1", "2"]);
  await expect(frontTab(page).locator(".tsplit-head .split-num")).toHaveText(["1", "2"]);
  await expect(frontTab(page).locator(`.tsplit[data-split="${right}"] .split-num`)).toHaveText("2");
  // Swapped: the list follows the splits' order.
  const row = (await sessionRow(page, right).boundingBox())!;
  const box = (await frontTab(page).locator(".tpane-terms").boundingBox())!;
  await page.mouse.move(row.x + 40, row.y + row.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.1, box.y + box.height / 2, { steps: 10 });
  await page.mouse.up();
  await expect(group.locator(".srow").nth(0)).toHaveAttribute("data-session", right);
  // One split alone: no group. (A split's × shows on hover, or while it's focused.)
  await frontTab(page).locator(`.tsplit[data-split="${left}"] .tsplit-head`).hover();
  await frontTab(page).getByRole("button", { name: `Close split: ${left}` }).click();
  await expect(group).toHaveCount(0);
});

test("as in VS Code: clicking another session keeps the split group; clicking either of its sessions brings both back", async ({ page }) => {
  const dir = e2e().fixtures;
  startSession(left, dir);
  startSession(right, dir);
  // zmx counts start times in seconds: a second later, so it's the newest.
  await new Promise((r) => setTimeout(r, 1100));
  startSession(third, dir);
  await splitTwo(page);
  await sessionRow(page, third).locator(".srow-main").click();
  await expect.poll(() => layoutOf(page).tabs[0].panes).toEqual([third]);
  expect(layoutOf(page).tabs[0].groups).toEqual([[left, right]]);
  // The kept group still shows in the list, joined and numbered.
  await expect(frontTab(page).locator(".sgroup.kept .srow")).toHaveCount(2);
  // Newest first: the session started last is above the older pair.
  const order = () => frontTab(page).locator(".slist-scroll .srow").evaluateAll((rows) => rows.map((r) => r.getAttribute("data-session")));
  await expect.poll(order).toEqual([third, left, right]);
  await expect(splitTerm(page, left)).toBeHidden();

  await sessionRow(page, right).locator(".srow-main").click();
  await expect.poll(() => layoutOf(page).tabs[0].panes).toEqual([left, right]);
  expect(layoutOf(page).tabs[0].focus).toBe(1);
  await expect(splitTerm(page, left)).toBeVisible();
  await expect(splitTerm(page, right)).toBeVisible();
  await expect(frontTab(page).locator(".sgroup.kept")).toHaveCount(0);
  // On screen again, the pair stays below it.
  await expect.poll(order).toEqual([third, left, right]);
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
