// The chat view (core): conversation rendering, terminal switch, messaging, prompts, tool calls, streaming, and jobs.

import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "@playwright/test";
import { agyAsked, agySaid, asked, channelSessionRow, e2e, elicitationHook, fakeAgy, fakeClaude, fixtureDir, frontChat, frontTab, frontTerm, killSession, notWaiting, openApp, permissionHook, questionHook, ran, said, screenText, startSession, waiting } from "./helpers";

const name = `blimpe2e-chat-${process.pid}`;
const shell = `blimpe2e-chatsh-${process.pid}`;
const steps = `blimpe2e-chatsteps-${process.pid}`;
const drafting = `blimpe2e-chatdraft-${process.pid}`;
const jobbing = `blimpe2e-chatjob-${process.pid}`;
const agenting = `blimpe2e-chatagent-${process.pid}`;
const queueing = `blimpe2e-chatqueue-${process.pid}`;
const frame = `blimpe2e-chatframe-${process.pid}`;

test.afterAll(() => [name, shell, steps, drafting, jobbing, agenting, queueing, frame].forEach(killSession));
test.afterEach(() => notWaiting(name));

test("a Claude session opens as chat, shows its conversation, and follows new replies", async ({ page }) => {
  const dir = fixtureDir("chat");
  const file = fakeClaude(name, dir, [asked("What is in this folder?"), said("Two files: **a.txt** and `b.txt`.")]);
  await openApp(page, { dir, session: name, view: "chat" });
  const chat = frontChat(page);
  await expect(chat.locator(".chat-msg.user")).toHaveText("What is in this folder?");
  await expect(chat.locator(".chat-msg.assistant strong")).toHaveText("a.txt");
  await expect(chat.locator(".chat-msg.assistant code")).toHaveText("b.txt");
  appendFileSync(file, JSON.stringify(said("Anything else?")) + "\n");
  await expect(chat.locator(".chat-msg.assistant").last()).toHaveText("Anything else?");
});

test("the chat names the selected session and keeps its controls inside a narrow pane", async ({ page }) => {
  const dir = fixtureDir("chat-frame");
  const title = "Keep drafts when switching tabs between two projects";
  const file = fakeClaude(frame, dir, [{ type: "ai-title", aiTitle: title }, asked("How do I check it?"), said("Run this:\n\n```bash\nbun test\n```")]);
  await openApp(page, { dir, session: frame, view: "chat" });
  const tab = frontTab(page);
  const chat = frontChat(page);
  await expect(tab.locator(".thread-head .thread-crumb-title")).toHaveText(title);
  await expect(channelSessionRow(page, frame).locator(".ch-state-dot")).toBeVisible();
  const bar = tab.locator(".runbar");
  await expect(bar).toBeVisible();
  const commands = (await bar.boundingBox())!;
  const header = (await tab.locator(".thread-head").boundingBox())!;
  expect(commands.y).toBeGreaterThanOrEqual(header.y + header.height);
  expect((await chat.boundingBox())!.y).toBeGreaterThanOrEqual(commands.y + commands.height);
  const hints = chat.locator(".chat-box-tools .chat-hints");
  await expect(hints).toContainText("! shell");
  await expect(hints).toBeVisible();
  const row = channelSessionRow(page, frame);
  const label = row.locator(".ch-thread-title");
  await expect(label).toHaveText(title);
  await label.hover();
  await expect(page.getByRole("tooltip").locator("strong")).toHaveText(title);
  const customTitle = "Check draft persistence across two separate projects";
  appendFileSync(file, JSON.stringify({ type: "custom-title", customTitle }) + "\n");
  await expect(label).toHaveText(customTitle);
  await expect(label).toHaveCSS("white-space", "nowrap");
  await expect(label).toHaveCSS("text-overflow", "ellipsis");
  await page.setViewportSize({ width: 790, height: 680 });
  await expect(hints).toBeHidden();
  await chat.getByLabel("Message").press("!");
  await expect(chat.getByRole("button", { name: "Run command" })).toBeVisible();
  expect(await chat.locator(".chat-box-tools").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test("the switch shows the same session's terminal and comes back", async ({ page }) => {
  const dir = fixtureDir("chat");
  await openApp(page, { dir, session: name, view: "chat" });
  const sw = frontTab(page).locator(".view-switch");
  await expect(frontChat(page)).toBeVisible();
  await sw.getByRole("button", { name: "Terminal" }).click();
  await expect(frontTerm(page).locator(".xterm")).toBeVisible();
  await expect(frontTab(page).locator(".chat:visible")).toHaveCount(0);
  await sw.getByRole("button", { name: "Chat" }).click();
  await expect(frontChat(page).locator(".chat-msg.user")).toBeVisible();
  // The choice is kept for the session across a reload, whatever the setting says.
  await sw.getByRole("button", { name: "Terminal" }).click();
  await page.reload();
  await expect(frontTerm(page).locator(".xterm")).toBeVisible();
  await expect(frontTab(page).locator(".chat:visible")).toHaveCount(0);
});

test("with the setting on Terminal, a Claude session opens as a terminal with chat one click away", async ({ page }) => {
  const dir = fixtureDir("chat");
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: name, view: "terminal" });
  const term = frontTerm(page);
  await expect(term.locator(".xterm")).toBeVisible();
  await term.locator(".xterm").click();
  await page.keyboard.type("seen-before-chat");
  await expect.poll(() => screenText(term)).toContain("seen-before-chat");
  const size = await term.locator(".xterm-screen").boundingBox();
  const sw = frontTab(page).locator(".view-switch");
  await sw.getByRole("button", { name: "Chat" }).click();
  await expect(frontChat(page)).toBeVisible();
  // Keys typed now go to the message box, never to the terminal under the chat.
  await page.keyboard.type("not-for-the-terminal");
  // Back to the terminal: the same screen at once, at the same size (it was never remounted or refitted).
  await sw.getByRole("button", { name: "Terminal" }).click();
  await expect(term.locator(".xterm")).toBeVisible();
  expect(await screenText(term)).toContain("seen-before-chat");
  expect(await screenText(term)).not.toContain("not-for-the-terminal");
  expect(await term.locator(".xterm-screen").boundingBox()).toEqual(size);
});

test("a shell has no switch and no chat", async ({ page }) => {
  const dir = fixtureDir("chat");
  startSession(shell, dir);
  const { base, token } = e2e();
  await expect
    .poll(async () => ((await (await fetch(`${base}/sessions`, { headers: { Authorization: `Bearer ${token}` } })).json()) as { name: string }[]).some((s) => s.name === shell))
    .toBe(true);
  await openApp(page, { dir, session: shell, view: "chat" });
  await expect(frontTerm(page).locator(".xterm")).toBeVisible();
  await expect(frontTab(page).locator(`.tsplit[data-split="${shell}"] .view-switch`)).toHaveCount(0);
});

test("a message is typed into the session, and shows as yours", async ({ page }) => {
  const dir = fixtureDir("chat");
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: name, view: "chat" });
  const chat = frontChat(page);
  const box = chat.getByLabel("Message");
  await box.fill("line one");
  await box.press("Shift+Enter");
  await box.type("line two");
  await box.press("Enter");
  await expect(box).toHaveAttribute("data-value", "");
  await expect(chat.locator(".chat-msg.user.pending")).toContainText("line one");
  await frontTab(page).locator(".view-switch").getByRole("button", { name: "Terminal" }).click();
  await expect(frontTerm(page)).toContainText("line two");
});

test("a message is refused while the session asks something, and can be sent again", async ({ page }) => {
  const dir = fixtureDir("chat");
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: name, view: "chat" });
  const { statusDir } = e2e();
  mkdirSync(statusDir, { recursive: true });
  const status = join(statusDir, `${name}.json`);
  writeFileSync(status, JSON.stringify({ state: "waiting", at: Date.now(), event: "Notification" }));
  try {
    const chat = frontChat(page);
    await expect(channelSessionRow(page, name).locator(".ch-state-dot.waiting")).toBeVisible({ timeout: 5000 });
    await chat.getByLabel("Message").fill("not now");
    await expect(chat.getByRole("button", { name: "Send" })).toBeEnabled();
    await chat.getByLabel("Message").press("Enter");
    await expect(chat.locator(".chat-msg.user.failed")).toContainText("Answer it first");
    rmSync(status);
    await expect(channelSessionRow(page, name).locator(".ch-state-dot.waiting")).toHaveCount(0, { timeout: 5000 });
    await chat.getByRole("button", { name: "Send again" }).click();
    await expect(chat.locator(".chat-msg.user.failed")).toHaveCount(0);
  } finally {
    rmSync(status, { force: true });
  }
});

test("a permission shows what it would run, and its answer is typed", async ({ page }) => {
  const dir = fixtureDir("chat");
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: name, view: "chat" });
  waiting(name, permissionHook("Bash", { command: "git push --force" }));
  const chat = frontChat(page);
  const card = chat.locator(".prompt-card.permission");
  await expect(card).toContainText("git push --force");
  await expect(card.locator(".risky")).toBeVisible();
  // While it asks, the message box can't send: blimpd would refuse the message.
  await expect(chat.getByLabel("Message")).toHaveAttribute("placeholder", "Answer the question above first");
  await card.getByRole("button", { name: "Yes" }).click();
  // One click is one answer: the card's buttons stay off until the prompt goes or changes.
  await expect(card.getByRole("button", { name: "Yes" })).toBeDisabled();
  await frontTab(page).locator(".view-switch").getByRole("button", { name: "Terminal" }).click();
  // The key for Yes, typed into cat (which echoes it).
  await expect.poll(async () => (await screenText(frontTerm(page))).split("\n").map((l) => l.trim()).filter(Boolean).at(-1)).toMatch(/1$/);
});

test("a dialog of two questions is answered at once; a refused answer frees the card", async ({ page }) => {
  const dir = fixtureDir("chat");
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: name, view: "chat" });
  waiting(name, questionHook([
    { question: "Which color?", header: "Color", multiSelect: false, options: [{ label: "Red" }, { label: "Green" }] },
    { question: "Which toppings?", header: "Toppings", multiSelect: true, options: [{ label: "Salt" }, { label: "Pepper" }] },
  ]));
  const chat = frontChat(page);
  const card = chat.locator(".prompt-card.question");
  const submit = card.getByRole("button", { name: "Submit" });
  await expect(submit).toBeDisabled();
  await card.getByLabel("Green").check();
  await expect(submit).toBeDisabled();
  await card.getByLabel("Pepper").check();
  await card.getByLabel("Something else: Which toppings?").fill("chili");
  await submit.click();
  await expect(submit).toBeDisabled();
  // cat's screen isn't Claude's dialog, so blimpd stops at its first check: that comes back as the chat's
  // notice, and the card can be answered again.
  await expect(chat.locator(".chat-notice")).toContainText("Finish it on the Mac", { timeout: 10_000 });
  await expect(submit).toBeEnabled();
});

test("a prompt the chat can't answer offers the terminal", async ({ page }) => {
  const dir = fixtureDir("chat");
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: name, view: "chat" });
  waiting(name, elicitationHook());
  const card = frontChat(page).locator(".prompt-card.other");
  await expect(card).toContainText("This needs the terminal.");
  await card.getByRole("button", { name: "Open terminal" }).click();
  await expect(frontTerm(page).locator(".xterm")).toBeVisible();
  await expect(frontTab(page).locator(".chat:visible")).toHaveCount(0);
});

test("Send Path to Session puts the path in the chat's message box, not in the terminal under it", async ({ page }) => {
  const dir = fixtureDir("chat");
  writeFileSync(join(dir, "send-me.txt"), "x");
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: name, view: "chat" });
  const box = frontChat(page).getByLabel("Message");
  await box.fill("look at ");
  await frontTab(page).locator('.tree .tree-row[data-path$="/send-me.txt"]').click({ button: "right" });
  await page.getByRole("menuitem", { name: "Send Path to Session" }).click();
  // At the cursor, unsent, with the box focused for what comes next.
  await expect(box).toHaveAttribute("data-value", `look at ${join(dir, "send-me.txt")} `);
  await expect(box).toBeFocused();
  await frontTab(page).locator(".view-switch").getByRole("button", { name: "Terminal" }).click();
  await expect(frontTerm(page).locator(".xterm")).toBeVisible();
  expect(await screenText(frontTerm(page))).not.toContain("send-me.txt");
});

test("a run of tool calls is one row, which opens to show each call", async ({ page }) => {
  const dir = fixtureDir("chat");
  fakeClaude(steps, dir, [asked("Run the checks"), ...ran("bun test", "ok"), ...ran("bun run build", "built"), ...ran("git status", "clean"), said("All good.")]);
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: steps, view: "chat" });
  const chat = frontChat(page);
  const row = chat.locator(".chat-msg.steps");
  await expect(row).toHaveCount(1);
  await expect(row.locator(".chat-tool-summary").first()).toHaveText("3 steps");
  await expect(chat.locator(".chat-msg.tool")).toHaveCount(0);
  await row.getByRole("button", { name: "3 steps" }).click();
  await expect(chat.locator(".chat-msg.tool")).toHaveCount(3);
  // Each one plain line, a command's text without its backticks.
  await expect(chat.locator(".chat-msg.tool .chat-tool-summary")).toHaveText(["Ran bun test", "Ran bun run build", "Ran git status"]);
  await expect(row.locator(".chat-faint")).toHaveText("Ran 3 commands");
});

test("the reply being written shows as plain text, and gives way to the reply once it's logged", async ({ page }) => {
  const dir = fixtureDir("chat-draft");
  // Claude Code's screen while it writes (blimpd's draft.ts): the reply's block, the input box between two rules,
  // and esc to interrupt under it.
  const rule = "─".repeat(60);
  writeFileSync(join(dir, "screen.txt"), ["❯ How do tides work?", "", "● Tides come from the Moon's pull on the oceans.", "", rule, "❯ ", rule, "  esc to interrupt", ""].join("\n"));
  const file = fakeClaude(drafting, dir, [asked("How do tides work?")], ["sh", "-c", "cat screen.txt; exec cat"]);
  const { statusDir } = e2e();
  mkdirSync(statusDir, { recursive: true });
  const status = join(statusDir, `${drafting}.json`);
  writeFileSync(status, JSON.stringify({ state: "working", at: Date.now() }));
  try {
    await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
    await openApp(page, { dir, session: drafting, view: "chat" });
    const chat = frontChat(page);
    const draft = chat.locator(".chat-msg.assistant.draft");
    await expect(draft).toHaveText("Tides come from the Moon's pull on the oceans.", { timeout: 10_000 });
    appendFileSync(file, JSON.stringify(said("Tides come from the **Moon's** pull on the oceans.")) + "\n");
    await expect(chat.locator(".chat-msg.assistant strong")).toHaveText("Moon's");
    await expect(draft).toHaveCount(0);
    // The screen still shows it, but blimpd sees the log has it: it doesn't come back.
    await page.waitForTimeout(1000);
    await expect(draft).toHaveCount(0);
  } finally {
    rmSync(status, { force: true });
  }
});

// Edit (which presses Up and Ctrl+U in Claude's box) isn't tried here: a cat session has no input box to take them.
test("the messages Claude Code holds queued are listed under Queued", async ({ page }) => {
  const dir = fixtureDir("chat-queued");
  // Claude Code's screen with two messages queued (blimpd's draft.ts): above the input box, the Queued line under them.
  const rule = "─".repeat(60);
  const screen = ["❯ How do tides work?", "", "● Tides come from the Moon's pull.", "", "❯ first queued message", "", "❯ second one,", "  with two lines", "  ⎿  Queued · ctrl+x ctrl+s to send now", "", rule, "❯ Press up to edit queued messages", rule, "  esc to interrupt", ""];
  writeFileSync(join(dir, "screen.txt"), screen.join("\n"));
  fakeClaude(queueing, dir, [asked("How do tides work?")], ["sh", "-c", "cat screen.txt; exec cat"]);
  const { statusDir } = e2e();
  mkdirSync(statusDir, { recursive: true });
  const status = join(statusDir, `${queueing}.json`);
  writeFileSync(status, JSON.stringify({ state: "working", at: Date.now() }));
  try {
    await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
    await openApp(page, { dir, session: queueing, view: "chat" });
    const queued = frontChat(page).locator(".chat-queued");
    await expect(queued.locator(".chat-queued-caption")).toContainText("Queued", { timeout: 10_000 });
    await expect(queued.getByRole("button", { name: "Edit" })).toBeVisible();
    await expect(queued.locator(".chat-msg.user.pending")).toHaveText(["first queued message", "second one,\nwith two lines"]);
  } finally {
    rmSync(status, { force: true });
  }
});

test("the chat lists running background jobs under the message box, and a foreground agent in place of its tool row", async ({ page }) => {
  const at = new Date().toISOString();
  // A background build, as Claude Code logs one (as jobs.spec.ts does): the call, and the result that says it runs.
  const jobDir = fixtureDir("chat-job");
  const background = (n: number, description: string) => {
    const output = join(jobDir, `b${n}chat.output`);
    writeFileSync(output, n === 1 ? "compiling…\nbuilt 12 files\n" : "");
    return [
      { type: "assistant", uuid: crypto.randomUUID(), timestamp: at, message: { content: [{ type: "tool_use", id: `toolu_bg${n}`, name: "Bash", input: { command: "bun run build", description, run_in_background: true } }] } },
      {
        type: "user",
        uuid: crypto.randomUUID(),
        timestamp: at,
        message: { role: "user", content: [{ tool_use_id: `toolu_bg${n}`, type: "tool_result", content: `Command running in background with ID: b${n}chat. Output is being written to: ${output}. You will be notified when it completes.` }] },
        toolUseResult: { stdout: "", stderr: "", backgroundTaskId: `b${n}chat` },
      },
    ];
  };
  const file = fakeClaude(jobbing, jobDir, [asked("Build it in the background"), ...background(1, "Run the build"), said("The build runs in the background.")]);
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir: jobDir, session: jobbing, view: "chat" });
  const chat = frontChat(page);
  // Under the message box, in place of its hints; nothing about it in the conversation.
  const jobs = chat.locator(".chat-box").getByRole("list", { name: "Background jobs" });
  const job = jobs.locator(".chat-job").filter({ hasText: "Run the build" });
  await expect(job.locator(".chat-job-text")).toHaveText(/^Command · Run the build( · built 12 files)?$/, { timeout: 10_000 });
  await expect(job.locator(".chat-job-time")).toHaveText(/^\d+s$/);
  await expect(job).not.toContainText("in the background");
  await expect(chat.locator(".chat-hints")).toHaveCount(0);
  await expect(chat.locator(".chat-activity")).toHaveCount(0);

  // Four jobs: two lines, then "+2 more", which shows them all, and "Show fewer" folds them again.
  appendFileSync(file, [...background(2, "Run the unit tests"), ...background(3, "Run the linter"), ...background(4, "Watch the deploy")].map((l) => JSON.stringify(l) + "\n").join(""));
  const more = jobs.getByRole("button", { name: "+2 more" });
  await expect(more).toBeVisible({ timeout: 10_000 });
  await expect(jobs.locator(".chat-job-text")).toHaveText([/^Command · Run the build/, "Command · Run the unit tests"]);
  await more.click();
  await expect(jobs.locator(".chat-job-text")).toHaveText([/^Command · Run the build/, "Command · Run the unit tests", "Command · Run the linter", "Command · Watch the deploy"]);
  await jobs.getByRole("button", { name: "Show fewer" }).click();
  await expect(jobs.locator(".chat-job-text")).toHaveCount(2);
  await expect(more).toBeVisible();

  // A working session whose last entry is an Agent call with no result yet.
  const agentDir = fixtureDir("chat-agent");
  fakeClaude(agenting, agentDir, [
    asked("Find the flaky test"),
    { type: "assistant", uuid: crypto.randomUUID(), timestamp: at, message: { content: [{ type: "tool_use", id: "toolu_ag", name: "Agent", input: { description: "Find the flaky test", prompt: "Look through the e2e runs" } }] } },
  ]);
  const { statusDir } = e2e();
  mkdirSync(statusDir, { recursive: true });
  const status = join(statusDir, `${agenting}.json`);
  writeFileSync(status, JSON.stringify({ state: "working", at: Date.now() }));
  try {
    await openApp(page, { dir: agentDir, session: agenting, view: "chat" });
    const chat = frontChat(page);
    const line = chat.locator(".chat-activity .chat-doing").filter({ hasText: "Find the flaky test" });
    await expect(line.locator(".chat-doing-text")).toHaveText("Agent · Find the flaky test", { timeout: 10_000 });
    await expect(chat.locator(".chat-msg.tool")).toHaveCount(0);
    await expect(chat.locator(".chat-msg.steps")).toHaveCount(0);
    // Claude's own turn, in the conversation, not a background job under the box.
    await expect(chat.locator(".chat-items").getByRole("status").locator(".chat-doing-text")).toHaveText(["Agent · Find the flaky test"]);
    await expect(chat.getByRole("list", { name: "Background jobs" })).toHaveCount(0);
    await expect(line.locator(".chat-doing-time")).toHaveText(/^\d+s$/);
  } finally {
    rmSync(status, { force: true });
  }
});

