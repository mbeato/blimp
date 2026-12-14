// The chat view: a Claude session's conversation as messages, with a switch to its terminal.

import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "@playwright/test";
import { agyAsked, agySaid, asked, deskRow, e2e, elicitationHook, fakeAgy, fakeClaude, fixtureDir, frontChat, frontTab, frontTerm, killSession, notWaiting, openApp, permissionHook, questionHook, ran, said, screenText, startSession, waiting } from "./helpers";

const name = `blimpe2e-chat-${process.pid}`;
const shell = `blimpe2e-chatsh-${process.pid}`;
const steps = `blimpe2e-chatsteps-${process.pid}`;
const drafting = `blimpe2e-chatdraft-${process.pid}`;
const jobbing = `blimpe2e-chatjob-${process.pid}`;
const agenting = `blimpe2e-chatagent-${process.pid}`;
const queueing = `blimpe2e-chatqueue-${process.pid}`;
const linking = `blimpe2e-chatlink-${process.pid}`;
const linked = `blimpe2e-chatlinked-${process.pid}`;
const scrolling = `blimpe2e-chatscroll-${process.pid}`;
const coding = `blimpe2e-chatcode-${process.pid}`;
const sinceSess = `blimpe2e-chatsince-${process.pid}`;
const sinceOther = `blimpe2e-chatsinceo-${process.pid}`;
const mentionSess = `blimpe2e-chatmention-${process.pid}`;
const mentionPeer = `blimpe2e-chatmentionp-${process.pid}`;
const syntaxSess = `blimpe2e-chatsyntax-${process.pid}`;
const diffSess = `blimpe2e-chatdiff-${process.pid}`;
const helperSess = `blimpe2e-chathelper-${process.pid}`;
const timingSess = `blimpe2e-chattime-${process.pid}`;
const modelSess = `blimpe2e-chatmodel-${process.pid}`;
const metaSess = `blimpe2e-chatmeta-${process.pid}`;
const switchPickerSess = `blimpe2e-chatswpick-${process.pid}`;
const switchSameSess = `blimpe2e-chatswsame-${process.pid}`;
const switchCrossSess = `blimpe2e-chatswcross-${process.pid}`;
const switchFailSess = `blimpe2e-chatswfail-${process.pid}`;
const effortPickerSess = `blimpe2e-chateffpick-${process.pid}`;
const effortAgySess = `blimpe2e-chateffagy-${process.pid}`;
const effortGlmSess = `blimpe2e-chateffglm-${process.pid}`;
const effortSwitchSess = `blimpe2e-chateffsw-${process.pid}`;
const effortCarrySess = `blimpe2e-chateffcarry-${process.pid}`;
const codexSwitchSess = `blimpe2e-chatcdxsw-${process.pid}`;
const codexChatSess = `blimpe2e-chatcdx-${process.pid}`;
const slashSess = `blimpe2e-chatslash-${process.pid}`;
const shellModeSess = `blimpe2e-chatshell-${process.pid}`;
const frame = `blimpe2e-chatframe-${process.pid}`;

test.afterAll(() =>
  [
    name,
    shell,
    steps,
    drafting,
    jobbing,
    agenting,
    queueing,
    linking,
    linked,
    scrolling,
    coding,
    sinceSess,
    sinceOther,
    mentionSess,
    mentionPeer,
    syntaxSess,
    diffSess,
    helperSess,
    timingSess,
    modelSess,
    metaSess,
    switchPickerSess,
    switchSameSess,
    switchCrossSess,
    switchFailSess,
    effortPickerSess,
    effortAgySess,
    effortGlmSess,
    effortSwitchSess,
    effortCarrySess,
    codexSwitchSess,
    codexChatSess,
    slashSess,
    shellModeSess,
    frame,
  ].forEach(killSession),
);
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
  fakeClaude(frame, dir, [{ type: "ai-title", aiTitle: title }, asked("How do I check it?"), said("Run this:\n\n```bash\nbun test\n```")]);
  await openApp(page, { dir, session: frame, view: "chat" });
  const tab = frontTab(page);
  const chat = frontChat(page);
  await expect(tab.locator(".thread-head .thread-crumb-title")).toHaveText(title);
  await expect(deskRow(page, frame).locator(".ch-state-dot")).toBeVisible();
  const bar = tab.locator(".runbar");
  await expect(bar).toBeVisible();
  const commands = (await bar.boundingBox())!;
  const header = (await tab.locator(".thread-head").boundingBox())!;
  expect(commands.y).toBeGreaterThanOrEqual(header.y + header.height);
  expect((await chat.boundingBox())!.y).toBeGreaterThanOrEqual(commands.y + commands.height);
  const hints = chat.locator(".chat-box-tools .chat-hints");
  await expect(hints).toContainText("! shell");
  await expect(hints).toBeVisible();
  const row = deskRow(page, frame);
  await expect(row.locator(".desk-row-title")).toHaveText(title);
  await expect(row.locator(".desk-row-sub")).not.toContainText(/Idle|Working/);
  const titleBox = (await row.locator(".desk-row-title").boundingBox())!;
  expect((await row.locator(".desk-row-sub").boundingBox())!.y).toBeGreaterThanOrEqual(titleBox.y + titleBox.height);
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
  await expect(box).toHaveValue("");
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
    await expect(deskRow(page, name).locator(".ch-state-dot.waiting")).toBeVisible({ timeout: 5000 });
    await chat.getByLabel("Message").fill("not now");
    await expect(chat.getByRole("button", { name: "Send" })).toBeEnabled();
    await chat.getByLabel("Message").press("Enter");
    await expect(chat.locator(".chat-msg.user.failed")).toContainText("Answer it first");
    rmSync(status);
    await expect(deskRow(page, name).locator(".ch-state-dot.waiting")).toHaveCount(0, { timeout: 5000 });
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
  await expect(box).toHaveValue(`look at ${join(dir, "send-me.txt")} `);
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

test("a session named in Claude's text is a chip that opens that session, but not inside code", async ({ page }) => {
  const dir = fixtureDir("chat-links");
  fakeClaude(linked, dir, [asked("Polish the checkout page"), said("On it.")]);
  fakeClaude(linking, dir, [asked("Who is on checkout?"), said(`${linked} is working on it. Not this one: \`${linked}\`.`)]);
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: linking, view: "chat" });
  const chat = frontChat(page);
  const chip = chat.locator(".chat-msg.assistant .chat-sess");
  await expect(chip).toHaveCount(1);
  await expect(chip).toHaveText("Polish the checkout page");
  await expect(chip).toHaveAttribute("data-session", linked);
  await expect(chip).toHaveAttribute("title", "Open Polish the checkout page");
  await expect(chat.locator(".chat-msg.assistant code")).toHaveText(linked);
  await chip.click();
  // The same as a click on its row in the list: the session is shown, in the split that has the keyboard.
  await expect(deskRow(page, linked)).toHaveClass(/\bactive\b/);
  await expect(frontChat(page)).toHaveAttribute("data-chat", linked);
});

test("scrolled up, the chat stays put and Jump to latest counts what came, then goes to the end", async ({ page }) => {
  const dir = fixtureDir("chat-scroll");
  const lines = Array.from({ length: 30 }, (_, i) => [asked(`Question ${i}`), said(`Answer ${i}, with enough words to take a line or two of the chat's width.`)]).flat();
  const file = fakeClaude(scrolling, dir, lines);
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: scrolling, view: "chat" });
  const chat = frontChat(page);
  const list = chat.locator(".chat-list");
  const fromEnd = () => list.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  await expect(chat.locator(".chat-msg.assistant").last()).toContainText("Answer 29");
  // At the end, a new message keeps the end in view, with no button.
  appendFileSync(file, JSON.stringify(said("Answer 30")) + "\n");
  await expect(chat.locator(".chat-msg.assistant").last()).toHaveText("Answer 30");
  await expect.poll(fromEnd).toBeLessThanOrEqual(24);
  const jump = chat.getByRole("button", { name: /Jump to latest/ });
  await expect(jump).toHaveCount(0);
  // Scrolled up: new messages don't move it, and the button counts them.
  await list.evaluate((el) => (el.scrollTop = 0));
  await expect(jump).toBeVisible();
  await expect(jump).toHaveText("Jump to latest");
  appendFileSync(file, [asked("One more"), said("Answer 31")].map((l) => JSON.stringify(l) + "\n").join(""));
  await expect(jump).toHaveText("Jump to latest2 new");
  expect(await list.evaluate((el) => el.scrollTop)).toBe(0);
  await jump.click();
  await expect(jump).toHaveCount(0);
  await expect.poll(fromEnd).toBeLessThanOrEqual(24);
  // A small scroll up lets go of the end too: what comes next doesn't snap it back.
  await list.evaluate((el) => (el.scrollTop -= 10));
  await expect(jump).toBeVisible();
  const held = await list.evaluate((el) => el.scrollTop);
  appendFileSync(file, JSON.stringify(said("Answer 32")) + "\n");
  await expect(chat.locator(".chat-msg.assistant").last()).toHaveText("Answer 32");
  await page.waitForTimeout(200);
  expect(await list.evaluate((el) => el.scrollTop)).toBe(held);
  // Sending from further up goes to the end, and stays there when your message shows.
  await list.evaluate((el) => (el.scrollTop = 0));
  await chat.getByLabel("Message").fill("And one from me");
  await chat.getByLabel("Message").press("Enter");
  await expect(chat.locator(".chat-msg.user.pending")).toContainText("And one from me");
  await page.waitForTimeout(200);
  expect(await fromEnd()).toBeLessThanOrEqual(1);
  await expect(jump).toHaveCount(0);
  // A pane too narrow for the margin still shows it (on the message box's top edge).
  await page.setViewportSize({ width: 1100, height: 800 });
  await list.evaluate((el) => (el.scrollTop = 0));
  await expect(jump).toBeVisible();
});

test("text that shrinks and then grows before the next frame doesn't let go of the end", async ({ page }) => {
  const dir = fixtureDir("chat-scroll");
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: scrolling, view: "chat" });
  const chat = frontChat(page);
  const list = chat.locator(".chat-list");
  const fromEnd = () => list.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
  await expect(chat.locator(".chat-msg.assistant").last()).toBeVisible();
  // The Mac app's WebKit has no scroll anchoring; Chromium's keeps the list in place by itself and hides this.
  await page.addStyleTag({ content: ".chat-list, .chat-list * { overflow-anchor: none !important; }" });
  await expect.poll(fromEnd).toBeLessThanOrEqual(1);
  // As replies' Markdown gets ready: a row gets shorter in one frame, and a row gets taller before the next.
  await list.evaluate(
    (el) =>
      new Promise<void>((done) => {
        const first = el.querySelector(".chat-items")!.firstElementChild as HTMLElement;
        first.style.height = "900px";
        requestAnimationFrame(() =>
          requestAnimationFrame(() =>
            requestAnimationFrame(() => {
              first.style.height = "100px";
              setTimeout(() => {
                first.style.height = "1500px";
                setTimeout(done, 300);
              }, 0);
            }),
          ),
        );
      }),
  );
  expect(await fromEnd()).toBeLessThanOrEqual(1);
  await expect(chat.getByRole("button", { name: /Jump to latest/ })).toHaveCount(0);
  // The same between two frames (WebKit sends the scroll's event before the list is measured again): the list is
  // already moved up when the row gets taller. Its text changed height, so that isn't a scroll up.
  await list.evaluate((el) => {
    const first = el.querySelector(".chat-items")!.firstElementChild as HTMLElement;
    first.style.height = "100px";
    void el.scrollTop;
    first.style.height = "1300px";
  });
  await page.waitForTimeout(300);
  expect(await fromEnd()).toBeLessThanOrEqual(1);
  await expect(chat.getByRole("button", { name: /Jump to latest/ })).toHaveCount(0);
});

test("a code block's Copy copies its code, and a reply copies as plain text or as Markdown", async ({ page, context, browserName }) => {
  if (browserName === "webkit") {
    // WebKit has no clipboard-read permission; intercept writes to verify what Copy puts on the clipboard.
    await page.addInitScript(() => {
      (window as any).__copied = "";
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: async (s: string) => {
            (window as any).__copied = s;
          },
        },
        configurable: true,
      });
    });
  } else {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  }
  const copied = () =>
    browserName === "webkit"
      ? page.evaluate(() => (window as any).__copied as string)
      : page.evaluate(() => navigator.clipboard.readText());
  const dir = fixtureDir("chat-code");
  const reply = "Run **this**:\n\n```sh\nbun test --watch\necho done\n```";
  fakeClaude(coding, dir, [asked("How do I run the tests?"), said(reply)]);
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: coding, view: "chat" });
  const chat = frontChat(page);
  const code = chat.locator(".chat-code");
  await expect(code.locator(".chat-code-head")).toHaveAttribute("data-lang", "Shell");
  await code.getByRole("button", { name: "Copy code" }).click();
  await expect.poll(copied).toBe("bun test --watch\necho done\n");
  // The reply's own buttons show on hover, in the margin.
  const row = chat.locator(".chat-reply").last();
  await row.hover();
  await row.getByRole("button", { name: "Copy as Markdown" }).click();
  await expect.poll(copied).toBe(reply);
  await row.getByRole("button", { name: "Copy", exact: true }).click();
  await expect.poll(copied).toMatch(/^Run this:\n+bun test --watch\necho done\s*$/);
});

test("New since you left divider appears above the first new message in an unread chat and clears on send", async ({ page }) => {
  const dir = fixtureDir("chat-since");
  const now = Date.now();
  fakeClaude(sinceSess, dir, [
    { ...asked("Earlier question"), timestamp: new Date(now - 60_000).toISOString() },
    { ...said("Earlier answer"), timestamp: new Date(now - 30_000).toISOString() },
    { ...said("New reply while you were away"), timestamp: new Date(now + 1_000).toISOString() },
  ]);
  startSession(sinceOther, dir);

  const lastShown = now - 10_000;
  await page.addInitScript(
    ({ key, at }) => {
      localStorage.removeItem("blimp.sessionViews/localhost");
      localStorage.setItem("blimp.chatLastShown", JSON.stringify({ [key]: at }));
    },
    { key: `localhost/${sinceSess}`, at: lastShown },
  );

  await openApp(page, { dir, session: sinceOther, view: "chat" });
  await page.bringToFront();
  const row = deskRow(page, sinceSess);
  await expect(row.locator(".ch-state-dot.unread")).toBeVisible({ timeout: 5000 });
  await row.locator(".desk-row-main").click();

  const chat = frontChat(page);
  const divider = chat.locator(".chat-since .chat-sep.new");
  await expect(divider).toHaveText("New since you left");
  const order = await chat.locator(".chat-items").evaluate((el) => {
    const text = el.textContent ?? "";
    return {
      oldIdx: text.indexOf("Earlier answer"),
      divIdx: text.indexOf("New since you left"),
      newIdx: text.indexOf("New reply while you were away"),
    };
  });
  expect(order.oldIdx).toBeGreaterThanOrEqual(0);
  expect(order.divIdx).toBeGreaterThan(order.oldIdx);
  expect(order.newIdx).toBeGreaterThan(order.divIdx);

  const box = chat.getByLabel("Message");
  await box.fill("Thanks for the update");
  await box.press("Enter");
  await expect(chat.locator(".chat-since")).toHaveCount(0);
});

test("top disconnect banner shows countdown when chat socket drops and Try now reconnects", async ({ page }) => {
  const dir = fixtureDir("chat");
  let drop = false;
  let activeWs: { close: () => void } | null = null;
  await page.routeWebSocket(/\/sessions\/[^/]+\/chat/, (ws) => {
    if (drop) {
      setTimeout(() => ws.close(), 20);
      return;
    }
    activeWs = ws;
    ws.connectToServer();
  });

  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: name, view: "chat" });
  const chat = frontChat(page);
  await expect(chat.locator(".chat-msg.user")).toBeVisible();
  await expect(chat.locator(".chat-offline")).toHaveCount(0);

  drop = true;
  activeWs!.close();

  const banner = chat.locator(".chat-offline");
  await expect(banner).toBeVisible();
  await expect(banner).toContainText("Connection lost");
  await expect(banner.locator(".chat-offline-retry")).toHaveText(/Trying again in \d+s/);

  drop = false;
  await banner.getByRole("button", { name: "Try now" }).click();
  await expect(banner).toHaveCount(0, { timeout: 5000 });
});

test("code blocks render syntax highlight tokens and Copy copies the exact raw code", async ({ page, context, browserName }) => {
  if (browserName === "webkit") {
    await page.addInitScript(() => {
      (window as any).__copied = "";
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: async (s: string) => {
            (window as any).__copied = s;
          },
        },
        configurable: true,
      });
    });
  } else {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  }
  const copied = () =>
    browserName === "webkit"
      ? page.evaluate(() => (window as any).__copied as string)
      : page.evaluate(() => navigator.clipboard.readText());

  const dir = fixtureDir("chat-syntax");
  const rawCode = 'const answer = 42;\n// greeting\nexport function greet(name: string) {\n  return "hello " + name;\n}\n';
  fakeClaude(syntaxSess, dir, [asked("Show a TS example"), said("Example:\n\n```ts\n" + rawCode + "```")]);
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: syntaxSess, view: "chat" });

  const chat = frontChat(page);
  const code = chat.locator(".chat-code");
  await expect(code.locator(".tk").first()).toBeVisible();
  await expect(code.locator(".ts").first()).toBeVisible();
  await expect(code.locator(".tn").first()).toBeVisible();
  await expect(code.locator(".tf").first()).toBeVisible();
  await expect(code.locator(".tc").first()).toBeVisible();

  await code.getByRole("button", { name: "Copy code" }).click();
  await expect.poll(copied).toBe(rawCode);
});

test("typing @ opens file mentions and ^ opens session mentions, filters, and Enter inserts without sending", async ({ page }) => {
  const dir = fixtureDir("chat-mention");
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "alpha-notes.md"), "# notes\n");
  writeFileSync(join(dir, "src", "beta-widget.ts"), "export const x = 1;\n");
  fakeClaude(mentionPeer, dir, [asked("Fix billing"), said("Working on it.")]);
  fakeClaude(mentionSess, dir, [asked("Check files"), said("Ready.")]);

  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: mentionSess, view: "chat" });

  const chat = frontChat(page);
  await expect(chat.locator(".chat-msg.assistant")).toBeVisible();
  const box = chat.getByLabel("Message");
  await box.click();
  await box.type("check @");

  const menu = chat.locator(".chat-mention");
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("option", { name: /beta-widget\.ts/ })).toBeVisible();
  await expect(menu.getByRole("option", { name: /Fix billing/ })).toHaveCount(0);

  await box.type("beta");
  await expect(menu.getByRole("option")).toHaveCount(1);
  await expect(menu.getByRole("option").first()).toContainText("beta-widget.ts");
  await expect(menu.getByRole("option").first().locator(".sub")).toHaveText("src");

  await box.press("Enter");
  await expect(menu).toHaveCount(0);
  await expect(box).toHaveValue("check @src/beta-widget.ts ");
  await expect(box).toBeFocused();
  await expect(chat.locator(".chat-msg.user.pending")).toHaveCount(0);

  await box.type("^");
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("option", { name: /Fix billing/ })).toBeVisible();
  await expect(menu.getByRole("option", { name: /beta-widget\.ts/ })).toHaveCount(0);

  await box.press("Enter");
  await expect(menu).toHaveCount(0);
  await expect(box).toHaveValue(`check @src/beta-widget.ts ^${mentionPeer} `);
  await expect(box).toBeFocused();
  await expect(chat.locator(".chat-msg.user.pending")).toHaveCount(0);

  await box.type("@");
  await expect(menu).toBeVisible();
  await box.press("Escape");
  await expect(menu).toHaveCount(0);
});

test("question cards support number keys and Enter for single-choice and multi-select", async ({ page }) => {
  const dir = fixtureDir("chat");
  const answers: any[] = [];
  await page.routeWebSocket(/\/sessions\/[^/]+\/chat/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((msg) => {
      if (typeof msg === "string") {
        try {
          const parsed = JSON.parse(msg);
          if (parsed?.type === "answer") answers.push(parsed);
        } catch {}
      }
      server.send(msg);
    });
  });

  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: name, view: "chat" });

  const chat = frontChat(page);
  waiting(
    name,
    questionHook([
      {
        question: "Which runtime?",
        header: "Runtime",
        multiSelect: false,
        options: [{ label: "Bun" }, { label: "Node" }],
      },
    ]),
  );

  const card = chat.locator(".prompt-card.question");
  await expect(card).toContainText("Which runtime?");
  const options = card.locator(".prompt-option");
  await expect(options.nth(0).locator(".prompt-kbd")).toHaveText("1");
  await expect(options.nth(1).locator(".prompt-kbd")).toHaveText("2");
  await expect(options.nth(0)).toBeEnabled();

  const submit = card.getByRole("button", { name: "Submit" });
  await expect(submit).toBeDisabled();

  await page.keyboard.press("2");
  await expect(options.nth(1)).toHaveClass(/\bselected\b/);
  await expect(options.nth(1)).toHaveAttribute("aria-pressed", "true");
  await expect(submit).toBeEnabled();
  expect(answers).toHaveLength(0);

  await page.keyboard.press("Enter");
  await expect(submit).toBeDisabled();
  await expect.poll(() => answers.length).toBe(1);
  expect(answers[0]).toMatchObject({ type: "answer", pick: 1, label: "Node" });

  waiting(
    name,
    questionHook([
      {
        question: "Which toppings?",
        header: "Toppings",
        multiSelect: true,
        options: [{ label: "Salt" }, { label: "Pepper" }, { label: "Chili" }],
      },
    ]),
  );
  await expect(card).toContainText("Which toppings?");
  await expect(card.getByRole("button", { name: "Dismiss" })).toBeEnabled();
  await expect(card.getByLabel("Salt")).not.toBeChecked();
  await expect(card.getByLabel("Pepper")).not.toBeChecked();

  await page.keyboard.press("1");
  await page.keyboard.press("2");
  await expect(card.getByLabel("Salt")).toBeChecked();
  await expect(card.getByLabel("Pepper")).toBeChecked();
  await expect(card.getByLabel("Chili")).not.toBeChecked();
  await expect(card.getByRole("button", { name: "Submit" })).toBeEnabled();
  expect(answers).toHaveLength(1);

  await page.keyboard.press("Enter");
  await expect(card.getByRole("button", { name: "Submit" })).toBeDisabled();
  await expect.poll(() => answers.length).toBe(2);
  expect(answers[1]).toMatchObject({
    type: "answer",
    answers: [{ picks: [0, 1] }],
    labels: [["Salt", "Pepper"]],
  });
});

test("changed file chips toggle inline diff preview and Open file opens it in the Files pane", async ({ page }) => {
  const dir = fixtureDir("chat-diff");
  mkdirSync(join(dir, "src"), { recursive: true });
  const targetFile = join(dir, "src", "limiter.ts");
  writeFileSync(targetFile, "const limit = 100;\nconst ok = count < limit;\nreturn ok;\n");

  const t0 = Date.now();
  const editId = `toolu_${crypto.randomUUID()}`;
  fakeClaude(diffSess, dir, [
    { ...asked("Fix the rate limiter"), timestamp: new Date(t0).toISOString() },
    {
      type: "assistant",
      uuid: crypto.randomUUID(),
      timestamp: new Date(t0 + 1000).toISOString(),
      message: {
        model: "claude-opus-5-5",
        content: [
          {
            type: "tool_use",
            id: editId,
            name: "Edit",
            input: { file_path: targetFile, old_string: "return false;", new_string: "const ok = count < limit;\nreturn ok;" },
          },
        ],
      },
    },
    {
      type: "user",
      uuid: crypto.randomUUID(),
      timestamp: new Date(t0 + 1400).toISOString(),
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: editId, content: "Edited successfully" }] },
      toolUseResult: {
        filePath: targetFile,
        structuredPatch: [
          {
            oldStart: 1,
            oldLines: 2,
            newStart: 1,
            newLines: 3,
            lines: [" const limit = 100;", "-return false;", "+const ok = count < limit;", "+return ok;"],
          },
        ],
      },
    },
    {
      type: "assistant",
      uuid: crypto.randomUUID(),
      timestamp: new Date(t0 + 3000).toISOString(),
      message: { model: "claude-opus-5-5", content: [{ type: "text", text: "Updated the limiter." }] },
    },
  ]);

  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: diffSess, view: "chat" });

  const chat = frontChat(page);
  const chip = chat.locator(".chat-changed .chat-file-chip");
  await expect(chip).toHaveCount(1);
  await expect(chip).toContainText("src/limiter.ts");
  await expect(chip.locator(".plus")).toHaveText("+2");
  await expect(chip.locator(".minus")).toHaveText("−1");

  await chip.click();
  const diff = chat.locator(".chat-changed .chat-diff");
  await expect(diff).toBeVisible();
  await expect(diff.locator(".del")).toContainText("return false;");
  await expect(diff.locator(".add")).toHaveCount(2);
  await expect(diff.locator(".add").first()).toContainText("const ok = count < limit;");

  await diff.getByRole("button", { name: "Open file" }).click();
  await expect(frontTab(page).locator(".ftabs .tab.active")).toHaveText(/limiter\.ts/);

  await chip.click();
  await expect(diff).toHaveCount(0);
});

test("helper agent card shows live subagent step while running and completion summary once done", async ({ page }) => {
  const dir = fixtureDir("chat-helper");
  const file = fakeClaude(helperSess, dir, []);
  const agentId = "a1b2c3d4";
  const subDir = join(file.slice(0, -".jsonl".length), "subagents");
  mkdirSync(subDir, { recursive: true });
  const startedMs = Date.now() + 2000;
  writeFileSync(
    join(subDir, `agent-${agentId}.jsonl`),
    JSON.stringify({
      type: "assistant",
      uuid: crypto.randomUUID(),
      timestamp: new Date(startedMs + 1000).toISOString(),
      message: {
        model: "claude-haiku-5-5",
        content: [{ type: "tool_use", id: "toolu_sub1", name: "Read", input: { file_path: join(dir, "checkout.spec.ts") } }],
      },
    }) + "\n",
  );

  const callId = `toolu_${crypto.randomUUID()}`;
  writeFileSync(
    file,
    [
      { ...asked("Find the flaky test"), timestamp: new Date(startedMs - 1000).toISOString() },
      {
        type: "assistant",
        uuid: crypto.randomUUID(),
        timestamp: new Date(startedMs).toISOString(),
        message: {
          model: "claude-opus-5-5",
          content: [{ type: "tool_use", id: callId, name: "Agent", input: { description: "Find the flaky test", prompt: "Inspect checkout.spec.ts", subagent_type: "Explore" } }],
        },
      },
      {
        type: "user",
        uuid: crypto.randomUUID(),
        timestamp: new Date(startedMs).toISOString(),
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: callId, content: `Async agent launched successfully.\nagentId: ${agentId}` }],
        },
        toolUseResult: { status: "async_launched", agentId, description: "Find the flaky test" },
      },
      {
        type: "assistant",
        uuid: crypto.randomUUID(),
        timestamp: new Date(startedMs + 500).toISOString(),
        message: { model: "claude-opus-5-5", content: [{ type: "text", text: "Started a helper agent to investigate." }] },
      },
    ]
      .map((l) => JSON.stringify(l) + "\n")
      .join(""),
  );

  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: helperSess, view: "chat" });

  const chat = frontChat(page);
  const card = chat.locator(".chat-agent-card");
  await expect(card).toBeVisible();
  await expect(card.locator(".chat-agent-title")).toHaveText("Find the flaky test");
  await expect(card).toHaveClass(/\brunning\b/, { timeout: 10_000 });
  await expect(card.locator(".chat-agent-status-text")).toHaveText("Reading checkout.spec.ts", { timeout: 10_000 });

  appendFileSync(
    file,
    JSON.stringify({
      type: "queue-operation",
      operation: "enqueue",
      timestamp: new Date(startedMs + 34_000).toISOString(),
      content: `<task-notification><task-id>${agentId}</task-id><status>completed</status><summary>Agent finished</summary><result>checkout.spec waits on a fixed 2s timer</result></task-notification>`,
    }) + "\n",
  );

  await expect(card).not.toHaveClass(/\brunning\b/, { timeout: 10_000 });
  await expect(chat.locator(".chat-agent-row .chat-node.done")).toBeVisible();
  await expect(card.locator(".chat-agent-status-text")).toHaveText("Done in 34s · checkout.spec waits on a fixed 2s timer", { timeout: 10_000 });

  await card.locator(".chat-agent-head").click();
  await expect(card.locator(".chat-agent-body")).toContainText("Inspect checkout.spec.ts");
  await expect(card.locator(".chat-agent-body")).toContainText("checkout.spec waits on a fixed 2s timer");
});

test("step durations appear on tool rows and turn footer uses Claude turn_duration", async ({ page }) => {
  const dir = fixtureDir("chat-timing");
  const t0 = Date.now() - 200_000;
  const readId = `toolu_${crypto.randomUUID()}`;
  const bashId = `toolu_${crypto.randomUUID()}`;
  fakeClaude(timingSess, dir, [
    { ...asked("Run the suite"), timestamp: new Date(t0).toISOString() },
    {
      type: "assistant",
      uuid: crypto.randomUUID(),
      timestamp: new Date(t0 + 1000).toISOString(),
      message: { model: "claude-opus-5-5", content: [{ type: "tool_use", id: readId, name: "Read", input: { file_path: join(dir, "a.ts") } }] },
    },
    {
      type: "user",
      uuid: crypto.randomUUID(),
      timestamp: new Date(t0 + 1400).toISOString(),
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: readId, content: "export const a = 1;" }] },
    },
    {
      type: "assistant",
      uuid: crypto.randomUUID(),
      timestamp: new Date(t0 + 2000).toISOString(),
      message: { model: "claude-opus-5-5", content: [{ type: "tool_use", id: bashId, name: "Bash", input: { command: "bun test" } }] },
    },
    {
      type: "user",
      uuid: crypto.randomUUID(),
      timestamp: new Date(t0 + 43_000).toISOString(),
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: bashId, content: "186 passed" }] },
    },
    {
      type: "assistant",
      uuid: crypto.randomUUID(),
      timestamp: new Date(t0 + 44_000).toISOString(),
      message: { model: "claude-opus-5-5", content: [{ type: "text", text: "All tests pass." }] },
    },
    { type: "system", subtype: "turn_duration", durationMs: 134_000, timestamp: new Date(t0 + 44_500).toISOString() },
  ]);

  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: timingSess, view: "chat" });

  const chat = frontChat(page);
  const stepsRow = chat.locator(".chat-msg.steps");
  await expect(stepsRow.locator(".chat-steps-dur")).toHaveText("· 41s");
  await stepsRow.getByRole("button", { name: "2 steps" }).click();
  await expect(chat.locator(".chat-msg.tool .chat-step-dur")).toHaveText(["0.4s", "41s"]);

  const foot = chat.locator(".chat-foot");
  await expect(foot).toHaveText("Opus 5.5 · Worked 2m 14s · 2 steps");
  await expect(foot.locator(".chat-swatch.claude")).toBeVisible();
});

test("model-change divider appears when a second turn answers with a different model", async ({ page }) => {
  const dir = fixtureDir("chat-model");
  const t0 = Date.now() - 60_000;
  fakeClaude(modelSess, dir, [
    { ...asked("First question"), timestamp: new Date(t0).toISOString() },
    {
      type: "assistant",
      uuid: crypto.randomUUID(),
      timestamp: new Date(t0 + 2000).toISOString(),
      message: { model: "GLM-5.4", content: [{ type: "text", text: "First answer." }] },
    },
    { ...asked("Second question"), timestamp: new Date(t0 + 10_000).toISOString() },
    {
      type: "assistant",
      uuid: crypto.randomUUID(),
      timestamp: new Date(t0 + 13_000).toISOString(),
      message: { model: "claude-fable-5-2", content: [{ type: "text", text: "Second answer." }] },
    },
  ]);

  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: modelSess, view: "chat" });

  const chat = frontChat(page);
  const divider = chat.locator(".chat-model-change");
  await expect(divider).toHaveCount(1);
  await expect(divider).toContainText("Fable 5.2");
  await expect(divider).toContainText("answers from here");
  await expect(divider.locator(".was")).toHaveText("· GLM-5.4 before");

  const order = await chat.locator(".chat-items").evaluate((el) => {
    const text = el.textContent ?? "";
    return {
      firstAns: text.indexOf("First answer."),
      divider: text.indexOf("answers from here"),
      secondQ: text.indexOf("Second question"),
      secondAns: text.indexOf("Second answer."),
    };
  });
  expect(order.firstAns).toBeGreaterThanOrEqual(0);
  expect(order.divider).toBeGreaterThan(order.firstAns);
  expect(order.secondQ).toBeGreaterThan(order.divider);
  expect(order.secondAns).toBeGreaterThan(order.secondQ);
});

test("effort and session cost including subagent transcripts appear in the message box line", async ({ page }) => {
  const dir = fixtureDir("chat-meta");
  const t0 = Date.now() - 30_000;
  // claude-opus-5-5: $4/M input, $20/M output -> main = $0.60, subagent = $0.80, total = $1.40.
  const file = fakeClaude(metaSess, dir, [
    { ...asked("Explain caching"), timestamp: new Date(t0).toISOString() },
    {
      type: "assistant",
      uuid: crypto.randomUUID(),
      requestId: "req_main_1",
      effort: "high",
      timestamp: new Date(t0 + 2000).toISOString(),
      message: {
        id: "msg_main_1",
        model: "claude-opus-5-5",
        usage: { input_tokens: 100_000, output_tokens: 10_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        content: [{ type: "text", text: "Caching avoids recomputing results." }],
      },
    },
  ]);

  const subDir = join(file.slice(0, -".jsonl".length), "subagents");
  mkdirSync(subDir, { recursive: true });
  writeFileSync(
    join(subDir, "agent-subcost1.jsonl"),
    JSON.stringify({
      type: "assistant",
      uuid: crypto.randomUUID(),
      requestId: "req_sub_1",
      timestamp: new Date(t0 + 2500).toISOString(),
      message: {
        id: "msg_sub_1",
        model: "claude-opus-5-5",
        usage: { input_tokens: 100_000, output_tokens: 20_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        content: [{ type: "text", text: "Subagent summary." }],
      },
    }) + "\n",
  );

  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: metaSess, view: "chat" });

  const chat = frontChat(page);
  await expect(chat.locator(".chat-ctx-effort")).toHaveText("High effort");
  await expect(chat.locator(".chat-ctx-cost")).toHaveText("$1.40 this session");
});

const MODEL_GROUPS = [
  {
    harness: "antigravity",
    label: "Antigravity",
    options: [
      { kind: "antigravity", model: "gemini-4-neon", label: "Neon", pill: "AGY · Neon" },
      { kind: "antigravity", model: "gemini-4-hydrogen", label: "Hydrogen", pill: "AGY · Hydrogen" },
    ],
  },
  {
    harness: "claude",
    label: "Claude",
    options: [
      { kind: "claude", model: "fable", label: "Fable", pill: "Claude · Fable" },
      { kind: "claude", model: "opus", label: "Opus", pill: "Claude · Opus" },
      { kind: "claude", model: "sonnet", label: "Sonnet", pill: "Claude · Sonnet" },
    ],
  },
  {
    harness: "glm",
    label: "GLM",
    options: [
      { kind: "claude-glm", model: "GLM-5.3", label: "GLM 5.3", pill: "GLM 5.3" },
      { kind: "claude-glm", model: "GLM-5.3-Flash", label: "GLM 5.3-Flash", pill: "GLM 5.3-Flash" },
    ],
  },
];

test("model picker groups current harness first, tags cross-harness groups via handoff, and disables when working or prompting", async ({ page }) => {
  const dir = fixtureDir("chat-switch-picker");
  const t0 = Date.now() - 20_000;
  fakeClaude(switchPickerSess, dir, [
    { ...asked("Hello"), timestamp: new Date(t0).toISOString() },
    { type: "assistant", uuid: crypto.randomUUID(), timestamp: new Date(t0 + 1000).toISOString(), message: { model: "claude-opus-5-5", usage: { input_tokens: 100, output_tokens: 50 }, content: [{ type: "text", text: "Hi there." }] } },
  ]);

  await page.route(/\/models$/, (route) => route.fulfill({ json: { groups: MODEL_GROUPS } }));
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: switchPickerSess, view: "chat" });

  const chat = frontChat(page);
  const btn = chat.locator(".model-picker-btn");
  await expect(btn).toBeEnabled();
  await expect(btn).toHaveText("Claude · Opus");

  await btn.click();
  const menu = chat.locator(".model-menu");
  await expect(menu).toBeVisible();

  // Current harness ("Claude") is ordered first even though /models returned Antigravity first.
  const groupHeads = menu.locator(".model-group-head");
  await expect(groupHeads.nth(0)).toContainText("Claude");
  await expect(groupHeads.nth(0).locator(".model-group-tag")).toHaveCount(0);
  await expect(groupHeads.nth(1)).toContainText("Antigravity");
  await expect(groupHeads.nth(1).locator(".model-group-tag")).toHaveText("via handoff");
  // GLM runs inside Claude Code and switches in-place, so no "via handoff" tag from Claude.
  await expect(groupHeads.nth(2)).toContainText("GLM");
  await expect(groupHeads.nth(2).locator(".model-group-tag")).toHaveCount(0);

  const opusOpt = menu.getByRole("menuitem", { name: /Opus/ });
  await expect(opusOpt).toHaveAttribute("aria-current", "true");
  await expect(opusOpt.locator(".model-opt-check")).toHaveText("✓");

  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);

  await btn.click();
  await expect(menu).toBeVisible();
  await chat.getByLabel("Message").click();
  await expect(menu).toHaveCount(0);

  const { statusDir } = e2e();
  mkdirSync(statusDir, { recursive: true });
  const status = join(statusDir, `${switchPickerSess}.json`);
  try {
    writeFileSync(status, JSON.stringify({ state: "working", at: Date.now() }));
    await expect(btn).toBeDisabled({ timeout: 5000 });
    await expect(btn).toHaveAttribute("title", "Wait for the reply to finish");

    rmSync(status, { force: true });
    await expect(btn).toBeEnabled({ timeout: 5000 });

    waiting(switchPickerSess, permissionHook("Bash", { command: "ls" }));
    await expect(btn).toBeDisabled({ timeout: 5000 });
    await expect(btn).toHaveAttribute("title", "Answer the prompt first");
  } finally {
    rmSync(status, { force: true });
    notWaiting(switchPickerSess);
  }
});

test("picking a same-tool model calls POST /sessions/:name/switch and shows inline switch notice", async ({ page }) => {
  const dir = fixtureDir("chat-switch-same");
  const t0 = Date.now() - 20_000;
  fakeClaude(switchSameSess, dir, [
    { ...asked("First question"), timestamp: new Date(t0).toISOString() },
    { type: "assistant", uuid: crypto.randomUUID(), timestamp: new Date(t0 + 1000).toISOString(), message: { model: "claude-opus-5-5", usage: { input_tokens: 100, output_tokens: 50 }, content: [{ type: "text", text: "From Opus." }] } },
  ]);

  let patch: Record<string, unknown> | null = null;
  let lastSessions: any[] = [];
  let eventsWs: { send: (data: string) => void } | null = null;
  let chatWs: { send: (data: string) => void } | null = null;
  const switchBodies: any[] = [];

  const applyPatch = (sessions: any[]) =>
    patch ? sessions.map((s) => (s.name === switchSameSess ? { ...s, ...patch } : s)) : sessions;

  await page.route(/\/models$/, (route) => route.fulfill({ json: { groups: MODEL_GROUPS } }));
  await page.route(new RegExp(`/sessions/${switchSameSess}/switch$`), async (route) => {
    const req = route.request();
    if (req.method() !== "POST") return route.continue();
    const body = req.postDataJSON();
    switchBodies.push(body);
    await route.fulfill({
      status: 202,
      json: { state: "swapping", targetKind: body.kind, targetModel: body.model, targetLabel: "Claude · Sonnet", mode: "in-place" },
    });
    patch = { model: "claude-sonnet-5-5", pill: { harness: "claude", text: "Claude · Sonnet" } };
    if (eventsWs && lastSessions.length) {
      eventsWs.send(JSON.stringify({ type: "sessions", sessions: applyPatch(lastSessions) }));
    }
    chatWs?.send(
      JSON.stringify({
        type: "append",
        messages: [
          { id: "sw-1", at: Date.now(), role: "notice", kind: "switch", text: "Switched to Claude · Sonnet", inPlace: true },
          { id: "u-2", at: Date.now() + 100, role: "user", text: "Next question" },
          { id: "a-2", at: Date.now() + 200, role: "assistant", text: "From Sonnet.", model: "claude-sonnet-5-5" },
        ],
      }),
    );
  });

  await page.routeWebSocket(/\/events/, (ws) => {
    eventsWs = ws;
    const server = ws.connectToServer();
    ws.onMessage((msg) => server.send(msg));
    server.onMessage((msg) => {
      if (typeof msg === "string") {
        try {
          const parsed = JSON.parse(msg);
          if (parsed?.type === "sessions" && Array.isArray(parsed.sessions)) {
            lastSessions = parsed.sessions;
            ws.send(JSON.stringify({ ...parsed, sessions: applyPatch(parsed.sessions) }));
            return;
          }
        } catch {}
      }
      ws.send(msg);
    });
  });

  await page.routeWebSocket(new RegExp(`/sessions/${switchSameSess}/chat`), (ws) => {
    chatWs = ws;
    const server = ws.connectToServer();
    ws.onMessage((msg) => server.send(msg));
    server.onMessage((msg) => ws.send(msg));
  });

  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: switchSameSess, view: "chat" });

  const chat = frontChat(page);
  const btn = chat.locator(".model-picker-btn");
  await expect(btn).toHaveText("Claude · Opus");
  await btn.click();
  await chat.locator(".model-menu").getByRole("menuitem", { name: /Sonnet/ }).click();

  await expect.poll(() => switchBodies.length).toBe(1);
  expect(switchBodies[0]).toEqual({ kind: "claude", model: "sonnet" });
  await expect(btn).toHaveText("Claude · Sonnet");
  await expect(chat.locator(".chat-switch-inline")).toHaveText("Switched to Claude · Sonnet");
  await expect(chat.locator(".chat-msg.assistant").last()).toHaveText("From Sonnet.");
  await expect(chat.locator(".chat-model-change")).toHaveCount(0);
});

test("cross-tool switch shows Writing handoff banner with Cancel and renders switch divider with clickable View handoff button", async ({ page }) => {
  const dir = fixtureDir("chat-switch-cross");
  mkdirSync(join(dir, "notes", "2026-12-11"), { recursive: true });
  writeFileSync(join(dir, "notes", "2026-12-11", "HANDOFF-agy.md"), "# Handoff notes\n\nContinue in Antigravity.\n");

  const t0 = Date.now() - 30_000;
  fakeClaude(switchCrossSess, dir, [
    { ...asked("Start in Claude"), timestamp: new Date(t0).toISOString() },
    { type: "assistant", uuid: crypto.randomUUID(), timestamp: new Date(t0 + 1000).toISOString(), message: { model: "claude-opus-5-5", usage: { input_tokens: 100, output_tokens: 50 }, content: [{ type: "text", text: "Initial reply." }] } },
  ]);

  let patch: Record<string, unknown> | null = null;
  let lastSessions: any[] = [];
  let eventsWs: { send: (data: string) => void } | null = null;
  let chatWs: { send: (data: string) => void } | null = null;
  let overrideChat = false;
  let cancelCount = 0;

  const applyPatch = (sessions: any[]) =>
    patch ? sessions.map((s) => (s.name === switchCrossSess ? { ...s, ...patch } : s)) : sessions;

  const pushSessions = () => {
    if (eventsWs && lastSessions.length) {
      eventsWs.send(JSON.stringify({ type: "sessions", sessions: applyPatch(lastSessions) }));
    }
  };

  await page.route(/\/models$/, (route) => route.fulfill({ json: { groups: MODEL_GROUPS } }));
  await page.route(new RegExp(`/sessions/${switchCrossSess}/switch$`), async (route) => {
    const req = route.request();
    if (req.method() === "POST") {
      const view = {
        state: "writing",
        targetKind: "antigravity",
        targetModel: "gemini-4-neon",
        targetLabel: "AGY · Neon",
        mode: "handoff",
      };
      patch = { switch: view };
      await route.fulfill({ status: 202, json: view });
      pushSessions();
      return;
    }
    if (req.method() === "DELETE") {
      cancelCount++;
      patch = { switch: undefined };
      await route.fulfill({ status: 204, body: "" });
      pushSessions();
      return;
    }
    await route.continue();
  });

  await page.routeWebSocket(/\/events/, (ws) => {
    eventsWs = ws;
    const server = ws.connectToServer();
    ws.onMessage((msg) => server.send(msg));
    server.onMessage((msg) => {
      if (typeof msg === "string") {
        try {
          const parsed = JSON.parse(msg);
          if (parsed?.type === "sessions" && Array.isArray(parsed.sessions)) {
            lastSessions = parsed.sessions;
            ws.send(JSON.stringify({ ...parsed, sessions: applyPatch(parsed.sessions) }));
            return;
          }
        } catch {}
      }
      ws.send(msg);
    });
  });

  await page.routeWebSocket(new RegExp(`/sessions/${switchCrossSess}/chat`), (ws) => {
    chatWs = ws;
    const server = ws.connectToServer();
    ws.onMessage((msg) => server.send(msg));
    server.onMessage((msg) => {
      if (!overrideChat) ws.send(msg);
    });
  });

  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: switchCrossSess, view: "chat" });

  const chat = frontChat(page);
  const btn = chat.locator(".model-picker-btn");
  await expect(btn).toHaveText("Claude · Opus");

  // Trigger handoff and test Cancel.
  await btn.click();
  await chat.locator(".model-menu").getByRole("menuitem", { name: /Neon/ }).click();

  const bar = chat.locator(".chat-switch-bar");
  await expect(bar).toBeVisible();
  await expect(bar).toContainText("Writing handoff for AGY · Neon…");
  await expect(btn).toBeDisabled();
  await expect(btn).toHaveText("Switching…");
  await expect(chat.getByLabel("Message")).toBeDisabled();
  await expect(chat.getByLabel("Message")).toHaveAttribute("placeholder", "Switching models…");
  await expect(chat.getByRole("button", { name: "Attach files" })).toBeDisabled();
  await expect(chat.getByRole("button", { name: "Send" })).toBeDisabled();

  const cancelBtn = bar.getByRole("button", { name: "Cancel" });
  await expect(cancelBtn).toBeEnabled();
  await cancelBtn.click();
  await expect.poll(() => cancelCount).toBe(1);
  await expect(bar).toHaveCount(0);
  await expect(chat.getByLabel("Message")).toBeEnabled();

  // Trigger handoff again, move through swapping, then complete with stitched divider.
  await btn.click();
  await chat.locator(".model-menu").getByRole("menuitem", { name: /Neon/ }).click();
  await expect(bar).toContainText("Writing handoff for AGY · Neon…");

  patch = {
    state: "working",
    switch: {
      state: "swapping",
      targetKind: "antigravity",
      targetModel: "gemini-4-neon",
      targetLabel: "AGY · Neon",
      mode: "handoff",
    },
  };
  pushSessions();
  await expect(bar).toContainText("Switching to AGY · Neon…");
  await expect(bar.getByRole("button", { name: "Cancel" })).toBeDisabled();

  overrideChat = true;
  patch = {
    kind: "antigravity",
    harness: "antigravity",
    model: "gemini-4-neon",
    pill: { harness: "antigravity", text: "AGY · Neon" },
    state: "done",
    switch: undefined,
  };
  pushSessions();
  chatWs!.send(JSON.stringify({ type: "reset" }));
  chatWs!.send(
    JSON.stringify({
      type: "history",
      messages: [
        { id: "s0:u1", at: t0, role: "user", text: "Start in Claude" },
        { id: "s0:a1", at: t0 + 1000, role: "assistant", text: "Initial reply.", model: "claude-opus-5-5" },
        { id: "seg-0-switch", at: t0 + 5000, role: "notice", kind: "switch", text: "Switched to AGY · Neon", file: "notes/2026-12-11/HANDOFF-agy.md" },
        { id: "s1:u2", at: t0 + 6000, role: "user", text: "Read notes/2026-12-11/HANDOFF-agy.md and do it" },
        { id: "s1:a2", at: t0 + 7000, role: "assistant", text: "Continuing in Antigravity.", model: "gemini-4-neon" },
      ],
    }),
  );

  await expect(bar).toHaveCount(0);
  await expect(btn).toHaveText("AGY · Neon");
  await expect(chat.getByLabel("Message")).toBeEnabled();
  await expect(chat.locator(".chat-model-change")).toHaveCount(0);

  const divider = chat.locator(".chat-switch-divider");
  await expect(divider).toContainText("Switched to AGY · Neon");
  const viewHandoff = divider.getByRole("button", { name: "View handoff" });
  await expect(viewHandoff).toBeVisible();
  await viewHandoff.click();

  await expect(frontTab(page).locator(".ftabs .tab.active")).toHaveText(/HANDOFF-agy\.md/);
  await expect(frontTab(page).locator(".md-view")).toContainText("Continue in Antigravity.");
});

test("failed handoff banner offers Switch without handoff and Cancel", async ({ page }) => {
  const dir = fixtureDir("chat-switch-fail");
  const t0 = Date.now() - 20_000;
  fakeClaude(switchFailSess, dir, [
    { ...asked("Hello"), timestamp: new Date(t0).toISOString() },
    { type: "assistant", uuid: crypto.randomUUID(), timestamp: new Date(t0 + 1000).toISOString(), message: { model: "claude-opus-5-5", usage: { input_tokens: 100, output_tokens: 50 }, content: [{ type: "text", text: "Hi." }] } },
  ]);

  let patch: Record<string, unknown> | null = null;
  let lastSessions: any[] = [];
  let eventsWs: { send: (data: string) => void } | null = null;
  const posts: any[] = [];
  let deletes = 0;

  const applyPatch = (sessions: any[]) =>
    patch ? sessions.map((s) => (s.name === switchFailSess ? { ...s, ...patch } : s)) : sessions;

  const pushSessions = () => {
    if (eventsWs && lastSessions.length) {
      eventsWs.send(JSON.stringify({ type: "sessions", sessions: applyPatch(lastSessions) }));
    }
  };

  await page.route(/\/models$/, (route) => route.fulfill({ json: { groups: MODEL_GROUPS } }));
  await page.route(new RegExp(`/sessions/${switchFailSess}/switch$`), async (route) => {
    const req = route.request();
    if (req.method() === "POST") {
      const body = req.postDataJSON();
      posts.push(body);
      const view = body.skipHandoff
        ? { state: "swapping", targetKind: "antigravity", targetModel: "gemini-4-neon", targetLabel: "AGY · Neon", mode: "direct" }
        : { state: "failed", targetKind: "antigravity", targetModel: "gemini-4-neon", targetLabel: "AGY · Neon", mode: "handoff", error: "Handoff failed: rate limit" };
      patch = { switch: view };
      await route.fulfill({ status: 202, json: view });
      pushSessions();
      return;
    }
    if (req.method() === "DELETE") {
      deletes++;
      patch = { switch: undefined };
      await route.fulfill({ status: 204, body: "" });
      pushSessions();
      return;
    }
    await route.continue();
  });

  await page.routeWebSocket(/\/events/, (ws) => {
    eventsWs = ws;
    const server = ws.connectToServer();
    ws.onMessage((msg) => server.send(msg));
    server.onMessage((msg) => {
      if (typeof msg === "string") {
        try {
          const parsed = JSON.parse(msg);
          if (parsed?.type === "sessions" && Array.isArray(parsed.sessions)) {
            lastSessions = parsed.sessions;
            ws.send(JSON.stringify({ ...parsed, sessions: applyPatch(parsed.sessions) }));
            return;
          }
        } catch {}
      }
      ws.send(msg);
    });
  });

  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: switchFailSess, view: "chat" });

  const chat = frontChat(page);
  await chat.locator(".model-picker-btn").click();
  await chat.locator(".model-menu").getByRole("menuitem", { name: /Neon/ }).click();

  const bar = chat.locator(".chat-switch-bar.failed");
  await expect(bar).toBeVisible();
  await expect(bar).toContainText("Handoff failed: rate limit");

  const directBtn = bar.getByRole("button", { name: "Switch without handoff" });
  const cancelBtn = bar.getByRole("button", { name: "Cancel" });
  await expect(directBtn).toBeVisible();
  await expect(cancelBtn).toBeVisible();

  await directBtn.click();
  await expect.poll(() => posts.length).toBe(2);
  expect(posts[1]).toEqual({ kind: "antigravity", model: "gemini-4-neon", skipHandoff: true });

  // Return to failed state to also verify Cancel clears the banner.
  patch = {
    switch: {
      state: "failed",
      targetKind: "antigravity",
      targetModel: "gemini-4-neon",
      targetLabel: "AGY · Neon",
      mode: "handoff",
      error: "Handoff failed: rate limit",
    },
  };
  pushSessions();
  await expect(bar.getByRole("button", { name: "Cancel" })).toBeVisible();
  await bar.getByRole("button", { name: "Cancel" }).click();
  await expect.poll(() => deletes).toBe(1);
  await expect(chat.locator(".chat-switch-bar")).toHaveCount(0);
});

const EFFORT_MAP = {
  claude: ["low", "medium", "high", "xhigh", "max"],
  antigravity: ["low", "medium", "high", "xhigh", "max"],
  glm: [],
};

test("effort picker renders on Claude and Antigravity chats, hides on GLM, and disables when working or prompting", async ({ page }) => {
  // 1. Brand-new Claude chat: shows "Effort" beside ModelPicker and disables while working/prompting.
  const claudeDir = fixtureDir("chat-effort-claude");
  fakeClaude(effortPickerSess, claudeDir, []);

  await page.route(/\/models$/, (route) => route.fulfill({ json: { groups: MODEL_GROUPS, efforts: EFFORT_MAP } }));
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir: claudeDir, session: effortPickerSess, view: "chat" });

  const chat = frontChat(page);
  const tools = chat.locator(".chat-box-tools");
  const modelBtn = tools.locator(".model-picker-btn");
  const effortBtn = tools.locator(".effort-picker-btn");
  await expect(modelBtn).toBeVisible();
  await expect(effortBtn).toBeVisible();
  await expect(effortBtn).toHaveText("Effort");

  await effortBtn.click();
  const menu = chat.locator(".effort-menu");
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitem")).toHaveText(["Low", "Medium", "High", "Extra high", "Max"]);
  await expect(menu.locator('[aria-current="true"]')).toHaveCount(0);

  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);

  // Also closes on outside click.
  await effortBtn.click();
  await expect(menu).toBeVisible();
  await chat.getByLabel("Message").click();
  await expect(menu).toHaveCount(0);

  const { statusDir } = e2e();
  mkdirSync(statusDir, { recursive: true });
  const status = join(statusDir, `${effortPickerSess}.json`);
  try {
    writeFileSync(status, JSON.stringify({ state: "working", at: Date.now() }));
    await expect(effortBtn).toBeDisabled({ timeout: 5000 });
    await expect(effortBtn).toHaveAttribute("title", "Wait for the reply to finish");

    rmSync(status, { force: true });
    await expect(effortBtn).toBeEnabled({ timeout: 5000 });

    waiting(effortPickerSess, permissionHook("Bash", { command: "ls" }));
    await expect(effortBtn).toBeDisabled({ timeout: 5000 });
    await expect(effortBtn).toHaveAttribute("title", "Answer the prompt first");
  } finally {
    rmSync(status, { force: true });
    notWaiting(effortPickerSess);
  }

  // 2. Antigravity chat (also verifying fallback when /models omits `efforts`): renders beside model picker with active effort checked.
  const agyDir = fixtureDir("chat-effort-agy");
  fakeAgy(effortAgySess, agyDir, [agyAsked(0, "Hello"), agySaid(1, "Hi.")]);
  await page.route(/\/models$/, (route) => route.fulfill({ json: { groups: MODEL_GROUPS } }));
  await openApp(page, { dir: agyDir, session: effortAgySess, view: "chat" });

  const agyChat = frontChat(page);
  const agyEffortBtn = agyChat.locator(".chat-box-tools .effort-picker-btn");
  await expect(agyChat.locator(".chat-box-tools .model-picker-btn")).toBeVisible();
  await expect(agyEffortBtn).toHaveText("High effort");

  await agyEffortBtn.click();
  const agyMenu = agyChat.locator(".effort-menu");
  await expect(agyMenu).toBeVisible();
  await expect(agyMenu.locator(".model-opt-label")).toHaveText(["Low", "Medium", "High", "Extra high", "Max"]);
  const highOpt = agyMenu.getByRole("menuitem", { name: "High", exact: true });
  await expect(highOpt).toHaveAttribute("aria-current", "true");
  await expect(highOpt.locator(".model-opt-check")).toHaveText("✓");
  await highOpt.focus();
  await page.keyboard.press("ArrowDown");
  await expect(agyMenu.getByRole("menuitem", { name: "Extra high", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(highOpt).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(agyMenu).toHaveCount(0);

  // 3. GLM session: effort picker and effort text are hidden.
  const glmDir = fixtureDir("chat-effort-glm");
  const t0 = Date.now() - 20_000;
  fakeClaude(effortGlmSess, glmDir, [
    { ...asked("Hi"), timestamp: new Date(t0).toISOString() },
    { type: "assistant", uuid: crypto.randomUUID(), effort: "high", timestamp: new Date(t0 + 1000).toISOString(), message: { model: "GLM-5.3", content: [{ type: "text", text: "Hello from GLM." }] } },
  ]);
  await page.routeWebSocket(/\/events/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((msg) => server.send(msg));
    server.onMessage((msg) => {
      if (typeof msg === "string") {
        try {
          const parsed = JSON.parse(msg);
          if (parsed?.type === "sessions" && Array.isArray(parsed.sessions)) {
            const sessions = parsed.sessions.map((s: any) =>
              s.name === effortGlmSess
                ? { ...s, kind: "claude-glm", harness: "glm", pill: { harness: "glm", text: "GLM 5.3" } }
                : s,
            );
            ws.send(JSON.stringify({ ...parsed, sessions }));
            return;
          }
        } catch {}
      }
      ws.send(msg);
    });
  });

  await openApp(page, { dir: glmDir, session: effortGlmSess, view: "chat" });
  const glmChat = frontChat(page);
  await expect(glmChat.locator(".model-picker-btn")).toHaveText("GLM 5.3");
  await expect(glmChat.locator(".effort-picker-btn")).toHaveCount(0);
  await expect(glmChat.locator(".chat-ctx-effort")).toHaveCount(0);
});

test("effort picker sends switch request, updates label on meta frame, and shows inline notice", async ({ page }) => {
  const dir = fixtureDir("chat-effort-switch");
  const t0 = Date.now() - 20_000;
  fakeClaude(effortSwitchSess, dir, [
    { ...asked("Explain this"), timestamp: new Date(t0).toISOString() },
    {
      type: "assistant",
      uuid: crypto.randomUUID(),
      effort: "medium",
      timestamp: new Date(t0 + 1000).toISOString(),
      message: { model: "claude-opus-5-5", usage: { input_tokens: 100, output_tokens: 50 }, content: [{ type: "text", text: "At medium effort." }] },
    },
  ]);

  let patch: Record<string, unknown> | null = null;
  let lastSessions: any[] = [];
  let eventsWs: { send: (data: string) => void } | null = null;
  let chatWs: { send: (data: string) => void } | null = null;
  const switchBodies: any[] = [];

  const applyPatch = (sessions: any[]) =>
    patch ? sessions.map((s) => (s.name === effortSwitchSess ? { ...s, ...patch } : s)) : sessions;

  await page.route(/\/models$/, (route) => route.fulfill({ json: { groups: MODEL_GROUPS, efforts: EFFORT_MAP } }));
  let failNextSwitch = false;
  await page.route(new RegExp(`/sessions/${effortSwitchSess}/switch$`), async (route) => {
    const req = route.request();
    if (req.method() !== "POST") return route.continue();
    if (failNextSwitch) {
      failNextSwitch = false;
      await route.fulfill({ status: 409, json: { error: "Wait for the reply to finish" } });
      return;
    }
    const body = req.postDataJSON();
    switchBodies.push(body);
    await route.fulfill({
      status: 202,
      json: { state: "swapping", targetKind: body.kind, targetEffort: body.effort, targetLabel: "High effort", mode: "in-place" },
    });
    patch = { effort: "high" };
    if (eventsWs && lastSessions.length) {
      eventsWs.send(JSON.stringify({ type: "sessions", sessions: applyPatch(lastSessions) }));
    }
    chatWs?.send(
      JSON.stringify({
        type: "append",
        messages: [{ id: "sw-eff-1", at: Date.now(), role: "notice", kind: "switch", text: "Effort set to High", inPlace: true }],
      }),
    );
    chatWs?.send(JSON.stringify({ type: "meta", effort: "high" }));
  });

  await page.routeWebSocket(/\/events/, (ws) => {
    eventsWs = ws;
    const server = ws.connectToServer();
    ws.onMessage((msg) => server.send(msg));
    server.onMessage((msg) => {
      if (typeof msg === "string") {
        try {
          const parsed = JSON.parse(msg);
          if (parsed?.type === "sessions" && Array.isArray(parsed.sessions)) {
            lastSessions = parsed.sessions;
            ws.send(JSON.stringify({ ...parsed, sessions: applyPatch(parsed.sessions) }));
            return;
          }
        } catch {}
      }
      ws.send(msg);
    });
  });

  await page.routeWebSocket(new RegExp(`/sessions/${effortSwitchSess}/chat`), (ws) => {
    chatWs = ws;
    const server = ws.connectToServer();
    ws.onMessage((msg) => server.send(msg));
    server.onMessage((msg) => ws.send(msg));
  });

  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: effortSwitchSess, view: "chat" });

  const chat = frontChat(page);
  const effortBtn = chat.locator(".effort-picker-btn");
  await expect(effortBtn).toHaveText("Medium effort");

  // Clicking the already-active effort closes the menu without posting.
  await effortBtn.click();
  const menu = chat.locator(".effort-menu");
  const medOpt = menu.getByRole("menuitem", { name: "Medium", exact: true });
  await expect(medOpt).toHaveAttribute("aria-current", "true");
  await expect(medOpt.locator(".model-opt-check")).toHaveText("✓");
  await medOpt.click();
  await expect(menu).toHaveCount(0);
  expect(switchBodies).toHaveLength(0);

  // Picking High sends POST /switch with { kind, effort, currentEffort } and updates UI.
  await effortBtn.click();
  await menu.getByRole("menuitem", { name: "High", exact: true }).click();

  await expect.poll(() => switchBodies.length).toBe(1);
  expect(switchBodies[0]).toEqual({ kind: "claude", effort: "high", currentEffort: "medium" });
  await expect(effortBtn).toHaveText("High effort");
  await expect(chat.locator(".chat-switch-inline")).toHaveText("Effort set to High");

  // Immediate error from POST /switch displays inside the menu.
  failNextSwitch = true;
  await effortBtn.click();
  await menu.getByRole("menuitem", { name: "Low", exact: true }).click();
  await expect(menu.locator(".model-menu-error")).toHaveText("Wait for the reply to finish");
  await expect(menu).toBeVisible();
});

test("effort picker active effort is carried over when switching models via model picker", async ({ page }) => {
  const dir = fixtureDir("chat-effort-carry");
  const t0 = Date.now() - 20_000;
  fakeClaude(effortCarrySess, dir, [
    { ...asked("Hello"), timestamp: new Date(t0).toISOString() },
    {
      type: "assistant",
      uuid: crypto.randomUUID(),
      effort: "xhigh",
      timestamp: new Date(t0 + 1000).toISOString(),
      message: { model: "claude-opus-5-5", usage: { input_tokens: 100, output_tokens: 50 }, content: [{ type: "text", text: "Initial reply." }] },
    },
  ]);

  let patch: Record<string, unknown> | null = null;
  let lastSessions: any[] = [];
  let eventsWs: { send: (data: string) => void } | null = null;
  const switchBodies: any[] = [];

  const applyPatch = (sessions: any[]) =>
    patch ? sessions.map((s) => (s.name === effortCarrySess ? { ...s, ...patch } : s)) : sessions;

  await page.route(/\/models$/, (route) => route.fulfill({ json: { groups: MODEL_GROUPS, efforts: EFFORT_MAP } }));
  await page.route(new RegExp(`/sessions/${effortCarrySess}/switch$`), async (route) => {
    const req = route.request();
    if (req.method() !== "POST") return route.continue();
    const body = req.postDataJSON();
    switchBodies.push(body);
    if (body.kind === "antigravity" && !body.skipHandoff) {
      const view = {
        state: "failed",
        targetKind: "antigravity",
        targetModel: "gemini-4-neon",
        targetEffort: "xhigh",
        targetLabel: "AGY · Neon",
        mode: "handoff",
        error: "Handoff failed",
      };
      patch = { switch: view };
      await route.fulfill({ status: 202, json: view });
      if (eventsWs && lastSessions.length) {
        eventsWs.send(JSON.stringify({ type: "sessions", sessions: applyPatch(lastSessions) }));
      }
      return;
    }
    patch = { switch: undefined };
    await route.fulfill({
      status: 202,
      json: { state: "swapping", targetKind: body.kind, targetModel: body.model, targetEffort: body.effort ?? body.currentEffort, targetLabel: "Claude · Sonnet", mode: body.skipHandoff ? "direct" : "in-place" },
    });
    if (eventsWs && lastSessions.length) {
      eventsWs.send(JSON.stringify({ type: "sessions", sessions: applyPatch(lastSessions) }));
    }
  });

  await page.routeWebSocket(/\/events/, (ws) => {
    eventsWs = ws;
    const server = ws.connectToServer();
    ws.onMessage((msg) => server.send(msg));
    server.onMessage((msg) => {
      if (typeof msg === "string") {
        try {
          const parsed = JSON.parse(msg);
          if (parsed?.type === "sessions" && Array.isArray(parsed.sessions)) {
            lastSessions = parsed.sessions;
            ws.send(JSON.stringify({ ...parsed, sessions: applyPatch(parsed.sessions) }));
            return;
          }
        } catch {}
      }
      ws.send(msg);
    });
  });

  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: effortCarrySess, view: "chat" });

  const chat = frontChat(page);
  await expect(chat.locator(".effort-picker-btn")).toHaveText("Extra high effort");

  // Same-tool switch carries currentEffort.
  await chat.locator(".model-picker-btn").click();
  await chat.locator(".model-menu").getByRole("menuitem", { name: /Sonnet/ }).click();

  await expect.poll(() => switchBodies.length).toBe(1);
  expect(switchBodies[0]).toEqual({ kind: "claude", model: "sonnet", currentEffort: "xhigh" });

  // Cross-tool handoff failure retry ("Switch without handoff") preserves targetEffort and currentEffort.
  await chat.locator(".model-picker-btn").click();
  await chat.locator(".model-menu").getByRole("menuitem", { name: /Neon/ }).click();

  const bar = chat.locator(".chat-switch-bar.failed");
  await expect(bar).toBeVisible();
  await bar.getByRole("button", { name: "Switch without handoff" }).click();

  await expect.poll(() => switchBodies.length).toBe(3);
  expect(switchBodies[1]).toEqual({ kind: "antigravity", model: "gemini-4-neon", currentEffort: "xhigh" });
  expect(switchBodies[2]).toEqual({ kind: "antigravity", model: "gemini-4-neon", effort: "xhigh", currentEffort: "xhigh", skipHandoff: true });
});

const MODEL_GROUPS_WITH_CODEX = [
  ...MODEL_GROUPS,
  {
    harness: "codex",
    label: "OpenAI",
    options: [
      {
        kind: "codex",
        model: "gpt-6.2-astra",
        label: "GPT-6.2-Astra",
        pill: "Codex · GPT-6.2-Astra",
        efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
      },
      {
        kind: "codex",
        model: "gpt-6-luna",
        label: "GPT-6-Luna",
        pill: "Codex · GPT-6-Luna",
        efforts: ["low", "medium", "high", "xhigh", "max"],
      },
    ],
  },
];

const EFFORT_MAP_WITH_CODEX = {
  ...EFFORT_MAP,
  codex: ["low", "medium", "high", "xhigh", "max", "ultra"],
};

function fakeCodex(
  sessName: string,
  dir: string,
  opts: { model: string; effort?: string; title?: string; lines: object[] },
) {
  startSession(sessName, dir, ["sh", "-c", "exec cat", "codex"]);
  const sid = crypto.randomUUID();
  const codexRoot = join(e2e().fixtures, ".codex");
  const sessionsDir = join(codexRoot, "sessions", "2026", "12", "11");
  mkdirSync(sessionsDir, { recursive: true });
  const rollout = join(sessionsDir, `rollout-2026-12-11-${sid}.jsonl`);
  writeFileSync(rollout, opts.lines.map((l) => JSON.stringify(l) + "\n").join(""));

  const db = new DatabaseSync(join(codexRoot, "state_5.sqlite"));
  db.exec(
    "CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, title TEXT, model TEXT, reasoning_effort TEXT, tokens_used INTEGER, created_at_ms INTEGER, updated_at_ms INTEGER, archived INTEGER DEFAULT 0)",
  );
  const now = Date.now();
  db.prepare(
    "INSERT OR REPLACE INTO threads (id, rollout_path, cwd, title, model, reasoning_effort, tokens_used, created_at_ms, updated_at_ms, archived) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)",
  ).run(sid, rollout, dir, opts.title ?? sessName, opts.model, opts.effort ?? null, 1200, now, now);
  db.close();

  const { statusDir } = e2e();
  mkdirSync(statusDir, { recursive: true });
  writeFileSync(join(statusDir, `${sessName}.json`), JSON.stringify({ state: "done", at: now + 1000, sessionId: sid }));
  return { sid, rollout };
}

test("model picker shows OpenAI group via handoff from Claude (not GLM) and switches into Codex cleanly", async ({ page }) => {
  const dir = fixtureDir("chat-switch-codex");
  const t0 = Date.now() - 20_000;
  fakeClaude(codexSwitchSess, dir, [
    { ...asked("Start in Claude"), timestamp: new Date(t0).toISOString() },
    {
      type: "assistant",
      uuid: crypto.randomUUID(),
      timestamp: new Date(t0 + 1000).toISOString(),
      message: { model: "claude-opus-5-5", usage: { input_tokens: 100, output_tokens: 50 }, content: [{ type: "text", text: "Claude reply." }] },
    },
  ]);

  let patch: Record<string, unknown> | null = null;
  let lastSessions: any[] = [];
  let eventsWs: { send: (data: string) => void } | null = null;
  let chatWs: { send: (data: string) => void } | null = null;
  let overrideChat = false;
  const switchBodies: any[] = [];

  const applyPatch = (sessions: any[]) =>
    patch ? sessions.map((s) => (s.name === codexSwitchSess ? { ...s, ...patch } : s)) : sessions;

  const pushSessions = () => {
    if (eventsWs && lastSessions.length) {
      eventsWs.send(JSON.stringify({ type: "sessions", sessions: applyPatch(lastSessions) }));
    }
  };

  await page.route(/\/models$/, (route) =>
    route.fulfill({ json: { groups: MODEL_GROUPS_WITH_CODEX, efforts: EFFORT_MAP_WITH_CODEX } }),
  );
  await page.route(new RegExp(`/sessions/${codexSwitchSess}/switch$`), async (route) => {
    const req = route.request();
    if (req.method() !== "POST") return route.continue();
    const body = req.postDataJSON();
    switchBodies.push(body);
    const view = {
      state: "writing",
      targetKind: "codex",
      targetModel: body.model,
      targetLabel: "Codex · GPT-6.2-Astra",
      mode: "handoff",
    };
    patch = { switch: view };
    await route.fulfill({ status: 202, json: view });
    pushSessions();
  });

  await page.routeWebSocket(/\/events/, (ws) => {
    eventsWs = ws;
    const server = ws.connectToServer();
    ws.onMessage((msg) => server.send(msg));
    server.onMessage((msg) => {
      if (typeof msg === "string") {
        try {
          const parsed = JSON.parse(msg);
          if (parsed?.type === "sessions" && Array.isArray(parsed.sessions)) {
            lastSessions = parsed.sessions;
            ws.send(JSON.stringify({ ...parsed, sessions: applyPatch(parsed.sessions) }));
            return;
          }
        } catch {}
      }
      ws.send(msg);
    });
  });

  await page.routeWebSocket(new RegExp(`/sessions/${codexSwitchSess}/chat`), (ws) => {
    chatWs = ws;
    const server = ws.connectToServer();
    ws.onMessage((msg) => server.send(msg));
    server.onMessage((msg) => {
      if (!overrideChat) ws.send(msg);
    });
  });

  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: codexSwitchSess, view: "chat" });

  const chat = frontChat(page);
  const btn = chat.locator(".model-picker-btn");
  await expect(btn).toHaveText("Claude · Opus");

  await btn.click();
  const menu = chat.locator(".model-menu");
  await expect(menu).toBeVisible();

  const groupHeads = menu.locator(".model-group-head");
  await expect(groupHeads.nth(0)).toContainText("Claude");
  await expect(groupHeads.nth(0).locator(".model-group-tag")).toHaveCount(0);
  await expect(groupHeads.nth(1)).toContainText("Antigravity");
  await expect(groupHeads.nth(1).locator(".model-group-tag")).toHaveText("via handoff");
  await expect(groupHeads.nth(2)).toContainText("GLM");
  await expect(groupHeads.nth(2).locator(".model-group-tag")).toHaveCount(0);
  await expect(groupHeads.nth(3)).toContainText("OpenAI");
  await expect(groupHeads.nth(3).locator(".model-group-tag")).toHaveText("via handoff");

  await menu.getByRole("menuitem", { name: /GPT-6\.2-Astra/ }).click();
  await expect.poll(() => switchBodies.length).toBe(1);
  expect(switchBodies[0]).toEqual({ kind: "codex", model: "gpt-6.2-astra" });

  const bar = chat.locator(".chat-switch-bar");
  await expect(bar).toContainText("Writing handoff for Codex · GPT-6.2-Astra…");

  patch = {
    state: "working",
    switch: {
      state: "swapping",
      targetKind: "codex",
      targetModel: "gpt-6.2-astra",
      targetLabel: "Codex · GPT-6.2-Astra",
      mode: "handoff",
    },
  };
  pushSessions();
  await expect(bar).toContainText("Switching to Codex · GPT-6.2-Astra…");

  overrideChat = true;
  patch = {
    kind: "codex",
    harness: "codex",
    model: "gpt-6.2-astra",
    pill: { harness: "codex", text: "Codex · GPT-6.2-Astra" },
    effort: "high",
    state: "done",
    switch: undefined,
  };
  pushSessions();
  chatWs!.send(JSON.stringify({ type: "reset" }));
  chatWs!.send(
    JSON.stringify({
      type: "history",
      messages: [
        { id: "s0:u1", at: t0, role: "user", text: "Start in Claude" },
        { id: "s0:a1", at: t0 + 1000, role: "assistant", text: "Claude reply.", model: "claude-opus-5-5" },
        { id: "seg-0-switch", at: t0 + 5000, role: "notice", kind: "switch", text: "Switched to Codex · GPT-6.2-Astra" },
        { id: "s1:a2", at: t0 + 7000, role: "assistant", text: "Continuing in Codex.", model: "gpt-6.2-astra" },
      ],
    }),
  );

  await expect(bar).toHaveCount(0);
  await expect(btn).toHaveText("Codex · GPT-6.2-Astra");
  await expect(chat.locator(".chat-switch-divider")).toContainText("Switched to Codex · GPT-6.2-Astra");
  await expect(chat.locator(".chat-msg.assistant").last()).toHaveText("Continuing in Codex.");

  await btn.click();
  await expect(groupHeads.nth(0)).toContainText("OpenAI");
  await expect(groupHeads.nth(0).locator(".model-group-tag")).toHaveCount(0);
  await expect(groupHeads.nth(1)).toContainText("Antigravity");
  await expect(groupHeads.nth(1).locator(".model-group-tag")).toHaveText("via handoff");
  await expect(groupHeads.nth(2)).toContainText("Claude");
  await expect(groupHeads.nth(2).locator(".model-group-tag")).toHaveText("via handoff");
  await expect(groupHeads.nth(3)).toContainText("GLM");
  await expect(groupHeads.nth(3).locator(".model-group-tag")).toHaveText("via handoff");
  const astraOpt = menu.getByRole("menuitem", { name: /GPT-6\.2-Astra/ });
  await expect(astraOpt).toHaveAttribute("aria-current", "true");
  await expect(astraOpt.locator(".model-opt-check")).toHaveText("✓");
});

test("Codex chat opens in Chat view with per-model Ultra effort and Open terminal card when waiting", async ({ page }) => {
  const dir = fixtureDir("chat-codex");
  const t0 = Date.now() - 20_000;
  const iso = (ms: number) => new Date(ms).toISOString();
  const { sid } = fakeCodex(codexChatSess, dir, {
    model: "gpt-6.2-astra",
    effort: "ultra",
    lines: [
      { timestamp: iso(t0), type: "turn_context", payload: { cwd: dir, model: "gpt-6.2-astra", effort: "ultra" } },
      {
        timestamp: iso(t0 + 500),
        type: "event_msg",
        payload: {
          type: "item_completed",
          item: { type: "UserMessage", id: "cdx-u1", content: [{ type: "text", text: "Check the rollout parser" }] },
        },
      },
      {
        timestamp: iso(t0 + 2000),
        type: "response_item",
        payload: {
          type: "message",
          id: "cdx-a1",
          role: "assistant",
          model: "gpt-6.2-astra",
          content: [{ type: "output_text", text: "Parsed **Codex** rollout." }],
        },
      },
      {
        timestamp: iso(t0 + 2500),
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 200 },
            model_context_window: 200_000,
            model: "gpt-6.2-astra",
          },
        },
      },
      { timestamp: iso(t0 + 3000), type: "event_msg", payload: { type: "task_complete", duration_ms: 8000 } },
    ],
  });

  let patch: Record<string, unknown> | null = null;
  let lastSessions: any[] = [];
  let eventsWs: { send: (data: string) => void } | null = null;
  let chatWs: { send: (data: string) => void } | null = null;

  const applyPatch = (sessions: any[]) =>
    patch ? sessions.map((s) => (s.name === codexChatSess ? { ...s, ...patch } : s)) : sessions;

  await page.route(/\/models$/, (route) =>
    route.fulfill({ json: { groups: MODEL_GROUPS_WITH_CODEX, efforts: EFFORT_MAP_WITH_CODEX } }),
  );
  await page.route(new RegExp(`/sessions/${codexChatSess}/switch$`), async (route) => {
    const req = route.request();
    if (req.method() !== "POST") return route.continue();
    const body = req.postDataJSON();
    await route.fulfill({
      status: 202,
      json: { state: "swapping", targetKind: body.kind, targetModel: body.model, targetLabel: "Codex · GPT-6-Luna", mode: "in-place" },
    });
    patch = {
      model: "gpt-6-luna",
      pill: { harness: "codex", text: "Codex · GPT-6-Luna" },
      effort: "max",
    };
    if (eventsWs && lastSessions.length) {
      eventsWs.send(JSON.stringify({ type: "sessions", sessions: applyPatch(lastSessions) }));
    }
    chatWs?.send(JSON.stringify({ type: "meta", effort: "max" }));
  });

  await page.routeWebSocket(/\/events/, (ws) => {
    eventsWs = ws;
    const server = ws.connectToServer();
    ws.onMessage((msg) => server.send(msg));
    server.onMessage((msg) => {
      if (typeof msg === "string") {
        try {
          const parsed = JSON.parse(msg);
          if (parsed?.type === "sessions" && Array.isArray(parsed.sessions)) {
            lastSessions = parsed.sessions;
            ws.send(JSON.stringify({ ...parsed, sessions: applyPatch(parsed.sessions) }));
            return;
          }
        } catch {}
      }
      ws.send(msg);
    });
  });

  await page.routeWebSocket(new RegExp(`/sessions/${codexChatSess}/chat`), (ws) => {
    chatWs = ws;
    const server = ws.connectToServer();
    ws.onMessage((msg) => server.send(msg));
    server.onMessage((msg) => ws.send(msg));
  });

  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: codexChatSess, view: "chat" });

  const chat = frontChat(page);
  await expect(frontTab(page).locator(".view-switch").getByRole("button", { name: "Chat" })).toBeEnabled();
  await expect(chat.locator(".chat-msg.user")).toHaveText("Check the rollout parser");
  await expect(chat.locator(".chat-msg.assistant strong")).toHaveText("Codex");

  const modelBtn = chat.locator(".model-picker-btn");
  const effortBtn = chat.locator(".effort-picker-btn");
  await expect(modelBtn).toHaveText("Codex · GPT-6.2-Astra");
  await expect(effortBtn).toHaveText("Ultra effort");

  // GPT-6.2-Astra supports Ultra effort.
  await effortBtn.click();
  const effortMenu = chat.locator(".effort-menu");
  await expect(effortMenu).toBeVisible();
  await expect(effortMenu.locator(".model-opt-label")).toHaveText(["Low", "Medium", "High", "Extra high", "Max", "Ultra"]);
  const ultraOpt = effortMenu.getByRole("menuitem", { name: "Ultra", exact: true });
  await expect(ultraOpt).toHaveAttribute("aria-current", "true");
  await expect(ultraOpt.locator(".model-opt-check")).toHaveText("✓");
  await page.keyboard.press("Escape");
  await expect(effortMenu).toHaveCount(0);

  // Switch to GPT-6-Luna, whose effort options stop at Max.
  await modelBtn.click();
  await chat.locator(".model-menu").getByRole("menuitem", { name: /GPT-6-Luna/ }).click();
  await expect(modelBtn).toHaveText("Codex · GPT-6-Luna");
  await expect(effortBtn).toHaveText("Max effort");

  await effortBtn.click();
  await expect(effortMenu).toBeVisible();
  await expect(effortMenu.locator(".model-opt-label")).toHaveText(["Low", "Medium", "High", "Extra high", "Max"]);
  await expect(effortMenu.getByRole("menuitem", { name: "Ultra", exact: true })).toHaveCount(0);
  await expect(effortMenu.getByRole("menuitem", { name: "Max", exact: true })).toHaveAttribute("aria-current", "true");
  await page.keyboard.press("Escape");
  await expect(effortMenu).toHaveCount(0);

  // When Codex is waiting on an approval, chat renders the Open terminal card and disables inputs.
  const statusFile = join(e2e().statusDir, `${codexChatSess}.json`);
  try {
    writeFileSync(statusFile, JSON.stringify({ state: "waiting", at: Date.now() + 5000, sessionId: sid }));
    const card = chat.locator(".prompt-card.other");
    await expect(card).toContainText("This needs the terminal.", { timeout: 5000 });
    await expect(card).toContainText("Waiting for approval in Codex");
    await expect(chat.getByLabel("Message")).toHaveAttribute("placeholder", "Answer the question above first");
    await expect(modelBtn).toBeDisabled();
    await expect(effortBtn).toBeDisabled();
    await card.getByRole("button", { name: "Open terminal" }).click();
    await expect(frontTerm(page).locator(".xterm")).toBeVisible();
    await expect(frontTab(page).locator(".chat:visible")).toHaveCount(0);
  } finally {
    notWaiting(codexChatSess);
  }
});

test("typing / opens the slash command menu with commands and project skills, filters, inserts with Tab/Enter, and sends on second Enter", async ({ page }) => {
  const dir = fixtureDir("chat-slash");
  const skillDir = join(dir, ".claude", "skills", "release-check");
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(skillDir, "SKILL.md"),
    "---\nname: release-check\ndescription: Verify release readiness before tagging\n---\n# Release check\n",
  );
  fakeClaude(slashSess, dir, [asked("Ready?"), said("Standing by.")]);

  const inputs: string[] = [];
  await page.routeWebSocket(new RegExp(`/sessions/${slashSess}/chat`), (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((msg) => {
      if (typeof msg === "string") {
        try {
          const parsed = JSON.parse(msg);
          if (parsed?.type === "input" && typeof parsed.text === "string") inputs.push(parsed.text);
        } catch {}
      }
      server.send(msg);
    });
    server.onMessage((msg) => ws.send(msg));
  });

  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: slashSess, view: "chat" });

  const chat = frontChat(page);
  await expect(chat.locator(".chat-msg.assistant")).toBeVisible();
  await expect(chat.locator(".chat-hints")).toContainText("/ commands");

  const box = chat.getByLabel("Message");
  await box.click();
  await box.type("/");

  const menu = chat.getByRole("listbox", { name: "Commands" });
  await expect(menu).toBeVisible();
  await expect(menu.locator("h4")).toHaveText(["Commands", "Skills"]);
  await expect(menu.getByRole("option", { name: /\/compact/ })).toBeVisible();
  const skillOpt = menu.getByRole("option", { name: /\/release-check/ });
  await expect(skillOpt).toBeVisible();
  await expect(skillOpt.locator(".chat-slash-tag")).toHaveText("project");
  await expect(chat.locator(".chat-box-row")).toHaveClass(/\bcommand-mode\b/);

  // Filter and pick with Tab: inserts "/compact " with trailing space, does not send, shows description hint.
  await box.type("comp");
  await expect(menu.getByRole("option").first()).toContainText("/compact");
  await box.press("Tab");
  await expect(menu).toHaveCount(0);
  await expect(box).toHaveValue("/compact ");
  await expect(box).toBeFocused();
  expect(inputs).toHaveLength(0);
  await expect(chat.locator(".chat-hints .chat-hint-cmd")).toContainText("/compact");

  // Pick project skill with Enter: inserts "/release-check " without sending, shows its description, second Enter sends.
  await box.fill("");
  await box.type("/release");
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("option").first()).toContainText("/release-check");
  await box.press("Enter");
  await expect(menu).toHaveCount(0);
  await expect(box).toHaveValue("/release-check ");
  expect(inputs).toHaveLength(0);
  await expect(chat.locator(".chat-hints .chat-hint-cmd")).toContainText("Verify release readiness before tagging");

  await box.press("Enter");
  await expect(box).toHaveValue("");
  await expect.poll(() => inputs).toEqual(["/release-check"]);
});

test("typing ! in an empty box enters shell mode, ignores / menu, exits on Esc/Backspace, and sends !cmd", async ({ page }) => {
  const dir = fixtureDir("chat-shell-mode");
  fakeClaude(shellModeSess, dir, [asked("Ready?"), said("Ready.")]);

  const inputs: string[] = [];
  await page.routeWebSocket(new RegExp(`/sessions/${shellModeSess}/chat`), (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((msg) => {
      if (typeof msg === "string") {
        try {
          const parsed = JSON.parse(msg);
          if (parsed?.type === "input" && typeof parsed.text === "string") inputs.push(parsed.text);
        } catch {}
      }
      server.send(msg);
    });
    server.onMessage((msg) => ws.send(msg));
  });

  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: shellModeSess, view: "chat" });

  const chat = frontChat(page);
  await expect(chat.locator(".chat-msg.assistant")).toBeVisible();
  await expect(chat.locator(".chat-hints")).toContainText("! shell");

  const boxRow = chat.locator(".chat-box-row");
  const box = chat.getByLabel("Message");
  await box.click();

  // "!" inside non-empty text never triggers shell mode.
  await box.type("hello!");
  await expect(boxRow).not.toHaveClass(/\bshell-mode\b/);
  await box.fill("");

  // Typing "!" in an empty box enters shell mode with Shell badge and Run button.
  await box.type("!");
  await expect(boxRow).toHaveClass(/\bshell-mode\b/);
  await expect(boxRow.locator(".chat-mode-badge.shell")).toContainText("Shell");
  const runBtn = chat.getByRole("button", { name: "Run command" });
  await expect(runBtn).toBeVisible();
  await expect(runBtn).toHaveText("Run");
  await expect(box).toHaveValue("");
  await expect(box).toHaveAttribute("placeholder", "Run a shell command…");

  // Typing a path with "/" in shell mode never opens the slash command menu.
  await box.type("ls /tmp");
  await expect(chat.getByRole("listbox", { name: "Commands" })).toHaveCount(0);

  // Escape exits shell mode cleanly.
  await box.press("Escape");
  await expect(boxRow).not.toHaveClass(/\bshell-mode\b/);
  await expect(boxRow.locator(".chat-mode-badge.shell")).toHaveCount(0);

  // Backspace at caret 0 also exits shell mode cleanly.
  await box.fill("");
  await box.type("!");
  await expect(boxRow).toHaveClass(/\bshell-mode\b/);
  await box.press("Backspace");
  await expect(boxRow).not.toHaveClass(/\bshell-mode\b/);

  // Submitting in shell mode sends "!echo hi" over the chat socket and exits shell mode.
  await box.type("!");
  await expect(boxRow).toHaveClass(/\bshell-mode\b/);
  await box.type("echo hi");
  await box.press("Enter");
  await expect(box).toHaveValue("");
  await expect(boxRow).not.toHaveClass(/\bshell-mode\b/);
  await expect.poll(() => inputs).toEqual(["!echo hi"]);
});
