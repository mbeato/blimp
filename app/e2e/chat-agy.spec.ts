// The chat view on an Antigravity (agy) session: its conversation read from agy's own log, and messages typed into it.

import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { agyAsked, agyCall, agyCalls, agyConversation, agyError, agyNamed, agySaid, agyWaiting, e2e, fakeAgy, fixtureDir, frontChat, frontTab, frontTerm, killSession, openApp, screenText } from "./helpers";

const reading = `blimpe2e-agychat-${process.pid}`;
const sending = `blimpe2e-agysend-${process.pid}`;
const working = `blimpe2e-agywork-${process.pid}`;
const asking = `blimpe2e-agyask-${process.pid}`;
const starting = `blimpe2e-agynew-${process.pid}`;
const trusting = `blimpe2e-agytrust-${process.pid}`;
const approving = `blimpe2e-agyok-${process.pid}`;
const choosing = `blimpe2e-agyq-${process.pid}`;
const drafting = `blimpe2e-agydraft-${process.pid}`;
const queueing = `blimpe2e-agyqueue-${process.pid}`;
const failing = `blimpe2e-agyerr-${process.pid}`;
const stopping = `blimpe2e-agystop-${process.pid}`;

test.afterAll(() => [reading, sending, working, asking, starting, trusting, approving, choosing, drafting, queueing, failing, stopping].forEach(killSession));

// agy's screens, hand-written in agy 1.5.28's layout (made-up text), each line under 80 columns.
const RULE = "─".repeat(78);
const BUSY = "esc to cancel                                     Gemini 4 Neon · high";
const approvalScreen = [
  "● Ran (printf hi > a.txt) (ctrl+o to expand)",
  "",
  "Command",
  RULE,
  "",
  "Requesting permission for:",
  "   printf hi > a.txt",
  "",
  "Run this command?",
  "> 1. Yes, run command",
  "  2. Yes, and always allow in this conversation for commands that start",
  "     with 'printf hi > a.txt'",
  "  3. Yes, and always allow for commands that start with 'printf hi > a.txt'",
  "     (Persist to settings.json)",
  "  4. No, cancel",
  "",
  "  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command",
  BUSY,
  "",
].join("\n");
const questionScreen = ["? Which drink?", "", "Question", RULE, "", "Question 1/1: Which drink?", "", "> 1. tea", "  2. milk", "  3. Write-in...", "", "  ↑/↓ Navigate · enter Select · esc Skip", BUSY, ""].join("\n");
const writingScreen = (queued?: string) =>
  [
    "> Why does bread rise?",
    "",
    "▸ Thought for 4s",
    "",
    "  Bread rises because yeast breathes out gas",
    "  that the dough holds in.",
    "⡿  Generating...",
    ...(queued ? [`▸ ${queued} (alt+m to send immediately)`] : []),
    RULE,
    ">",
    RULE,
    queued ? "  Press up to edit queued messages                 Gemini 4 Neon · high" : BUSY,
    "",
  ].join("\n");
const lastLine = async (page: any) => (await screenText(frontTerm(page))).split("\n").map((l: string) => l.trim()).filter(Boolean).at(-1);

const hello = [
  agyAsked(0, "What is in this folder?"),
  ...agyCalls(1, [
    { name: "run_command", args: { CommandLine: "ls", WaitMsBeforeAsync: 5000, toolSummary: "List the folder" }, output: "Command exited with code 0.\n\nCommand output:\na.txt\nb.txt" },
    { name: "read_file", args: { Path: "/somewhere/a.txt" }, output: "Showing lines 1-1 of 1\n1: hello" },
  ]),
  agySaid(4, "Two files: **a.txt** and `b.txt`."),
];

test("an Antigravity session opens as chat: its conversation, a folded run of steps, and new replies as they are logged", async ({ page }) => {
  const dir = fixtureDir("agychat");
  const { file } = fakeAgy(reading, dir, hello);
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: reading, view: "chat" });
  const chat = frontChat(page);
  await expect(chat.locator(".chat-msg.user")).toHaveText("What is in this folder?");
  await expect(chat.locator(".chat-msg.assistant strong")).toHaveText("a.txt");
  // Its two calls are one row, in plain words, that opens to show each.
  const row = chat.locator(".chat-msg.steps");
  await expect(row.locator(".chat-tool-summary").first()).toHaveText("2 steps");
  await expect(row).toContainText("Ran 1 command, read 1 file");
  await row.getByRole("button", { name: "2 steps" }).click();
  await expect(chat.locator(".chat-msg.tool .chat-tool-summary")).toHaveText(["List the folder", "Read /somewhere/a.txt"]);
  // The switch is on Chat, and the box names the agent and model as the row does.
  await expect(frontTab(page).locator(".view-switch").getByRole("button", { name: "Chat" })).toBeEnabled();
  await expect(chat.locator(".chat-ctx-model")).toHaveText("AGY");
  appendFileSync(file, JSON.stringify(agyAsked(5, "Anything else?")) + "\n" + JSON.stringify(agySaid(6, "Nothing else.")) + "\n");
  await expect(chat.locator(".chat-msg.assistant").last()).toHaveText("Nothing else.");
  await expect(chat).not.toContainText("Claude");
});

test("a message to an Antigravity session lands in its terminal", async ({ page }) => {
  const dir = fixtureDir("agychat");
  fakeAgy(sending, dir, [agyAsked(0, "Hello"), agySaid(1, "Hi.")]);
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: sending, view: "chat" });
  const chat = frontChat(page);
  await expect(chat.locator(".chat-msg.assistant")).toHaveText("Hi.");
  const box = chat.getByLabel("Message");
  await box.fill("first line");
  await box.press("Shift+Enter");
  await box.type("second line");
  await box.press("Enter");
  await expect(box).toHaveAttribute("data-value", "");
  await expect(chat.locator(".chat-msg.user.pending")).toContainText("first line");
  await expect(chat.locator(".chat-msg.user.failed")).toHaveCount(0);
  await frontTab(page).locator(".view-switch").getByRole("button", { name: "Terminal" }).click();
  await expect.poll(() => screenText(frontTerm(page))).toContain("second line");
});

test("while an Antigravity session works, the chat says so, and Stop names it", async ({ page }) => {
  const dir = fixtureDir("agychat");
  const { sid } = fakeAgy(working, dir, [agyAsked(0, "Count to three")]);
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: working, view: "chat" });
  const chat = frontChat(page);
  await expect(chat.locator(".chat-msg.user")).toHaveText("Count to three");
  // agy's hook says it works now.
  writeFileSync(join(e2e().statusDir, `${working}.json`), JSON.stringify({ state: "working", at: Date.now() + 1000, sessionId: sid, event: "UserPromptSubmit" }));
  await expect(chat.locator(".chat-activity .chat-doing-text")).toHaveText("Working…", { timeout: 5000 });
  await expect(chat.getByRole("button", { name: "Stop" })).toHaveAttribute("title", "Stop Antigravity");
});

test("an Antigravity session that waits on an approval offers the terminal, with what it waits for", async ({ page }) => {
  const dir = fixtureDir("agychat");
  const { pid, sid } = fakeAgy(asking, dir, [agyAsked(0, "Run the tests")]);
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: asking, view: "chat" });
  const chat = frontChat(page);
  await expect(chat.locator(".chat-msg.user")).toHaveText("Run the tests");
  agyWaiting(pid, sid);
  const card = chat.locator(".prompt-card.other");
  await expect(card).toContainText("This needs the terminal.", { timeout: 10_000 });
  await expect(card).toContainText("Wants to run a command");
  await expect(chat.getByLabel("Message")).toHaveAttribute("placeholder", "Answer the question above first");
  await card.getByRole("button", { name: "Open terminal" }).click();
  await expect(frontTerm(page).locator(".xterm")).toBeVisible();
  await expect(frontTab(page).locator(".chat:visible")).toHaveCount(0);
});

test("a new Antigravity session takes its first message from the chat", async ({ page }) => {
  const dir = fixtureDir("agychat");
  // No conversation yet: agy names it with its hook at the first prompt.
  const { file, sid } = fakeAgy(starting, dir, [], { named: false });
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: starting, view: "chat" });
  const chat = frontChat(page);
  const box = chat.getByLabel("Message");
  await expect(chat.locator(".chat-status")).toHaveCount(0);
  await box.fill("Say hello");
  await box.press("Enter");
  await expect(chat.locator(".chat-msg.user.pending")).toHaveText("Say hello");
  await expect(chat.locator(".chat-msg.user.failed")).toHaveCount(0);
  // agy took it: its log has the prompt, and its hook names the conversation.
  writeFileSync(file, JSON.stringify(agyAsked(0, "Say hello")) + "\n");
  agyNamed(starting, sid, "working");
  await expect(chat.locator(".chat-msg.user:not(.pending)")).toHaveText("Say hello");
  await expect(chat.locator(".chat-msg.user")).toHaveCount(1);
  appendFileSync(file, JSON.stringify(agySaid(1, "Hello.")) + "\n");
  await expect(chat.locator(".chat-msg.assistant")).toHaveText("Hello.");
  await expect(chat.locator(".chat-msg.user")).toHaveCount(1);
  await frontTab(page).locator(".view-switch").getByRole("button", { name: "Terminal" }).click();
  await expect.poll(() => screenText(frontTerm(page))).toContain("Say hello");
});

test("an Antigravity session asking whether to trust its folder offers the terminal and takes no message", async ({ page }) => {
  const dir = fixtureDir("agytrust");
  fakeAgy(trusting, dir, [], { named: false, trusted: false });
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: trusting, view: "chat" });
  const chat = frontChat(page);
  const card = chat.locator(".prompt-card.other");
  await expect(card).toContainText("This needs the terminal.");
  await expect(card).toContainText("Asks whether to trust this folder");
  await expect(chat.getByLabel("Message")).toHaveAttribute("placeholder", "Answer the question above first");
  await expect(chat.getByRole("button", { name: "Send" })).toBeDisabled();
});

test("an Antigravity approval shows the command and its three choices, and types the right digit", async ({ page }) => {
  const dir = fixtureDir("agychat");
  const { pid, sid } = fakeAgy(approving, dir, [agyAsked(0, "Make a.txt say hi"), agyCall(8, "run_command", { CommandLine: "printf hi > a.txt", toolSummary: "Write hi to a.txt" })], { screen: approvalScreen });
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: approving, view: "chat" });
  agyWaiting(pid, sid);
  const chat = frontChat(page);
  const card = chat.locator(".prompt-card.permission");
  await expect(card).toContainText("printf hi > a.txt", { timeout: 10_000 });
  await expect(card).toContainText("Write hi to a.txt");
  await expect(card.locator(".prompt-options .prompt-btn")).toHaveText(["Run", "Always run in this conversation", "Don't run"]);
  await expect(card.getByRole("button", { name: "Don't run" })).not.toHaveClass(/primary/);
  await expect(card).not.toContainText("Persist");
  await card.getByRole("button", { name: "Don't run" }).click();
  await frontTab(page).locator(".view-switch").getByRole("button", { name: "Terminal" }).click();
  // agy's digit for "No, cancel" is 4 on this screen: typed into cat, which echoes it.
  await expect.poll(() => lastLine(page)).toMatch(/4$/);
});

test("an Antigravity question is answered from its card", async ({ page }) => {
  const dir = fixtureDir("agychat");
  const ask = { questions: [{ question: "Which drink?", options: ["tea", "milk"], is_multi_select: false }] };
  const { pid, sid } = fakeAgy(choosing, dir, [agyAsked(0, "Ask me a drink"), agyCall(8, "ask_question", ask)], { screen: questionScreen });
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: choosing, view: "chat" });
  agyWaiting(pid, sid, "question");
  const card = frontChat(page).locator(".prompt-card.question");
  await expect(card).toContainText("Which drink?", { timeout: 10_000 });
  await card.getByRole("button", { name: "milk" }).click();
  await frontTab(page).locator(".view-switch").getByRole("button", { name: "Terminal" }).click();
  await expect.poll(() => lastLine(page)).toMatch(/2$/);
});

test("the reply an Antigravity session is writing shows, and gives way to the logged reply", async ({ page }) => {
  const dir = fixtureDir("agychat");
  const { file, sid } = fakeAgy(drafting, dir, [agyAsked(0, "Why does bread rise?")], { screen: writingScreen() });
  agyNamed(drafting, sid, "working");
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: drafting, view: "chat" });
  const chat = frontChat(page);
  await expect(chat.locator(".chat-msg.assistant.draft")).toHaveText("Bread rises because yeast breathes out gas that the dough holds in.", { timeout: 10_000 });
  appendFileSync(file, JSON.stringify(agySaid(1, "Bread rises because yeast breathes out gas that the dough holds in.")) + "\n");
  await expect(chat.locator(".chat-msg.assistant:not(.draft)")).toHaveText("Bread rises because yeast breathes out gas that the dough holds in.");
  await expect(chat.locator(".chat-msg.assistant.draft")).toHaveCount(0);
});

test("a message an Antigravity session holds queued is listed", async ({ page }) => {
  const dir = fixtureDir("agychat");
  const { sid } = fakeAgy(queueing, dir, [agyAsked(0, "Why does bread rise?")], { screen: writingScreen("Also say how long it takes.") });
  agyNamed(queueing, sid, "working");
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: queueing, view: "chat" });
  const queued = frontChat(page).locator(".chat-queued");
  await expect(queued).toContainText("Queued, sends when this reply ends", { timeout: 10_000 });
  await expect(queued.locator(".chat-msg.queued")).toHaveText(["Also say how long it takes."]);
});

test("why an Antigravity reply failed is a quiet line in the conversation", async ({ page }) => {
  const dir = fixtureDir("agychat");
  fakeAgy(failing, dir, [agyAsked(0, "Tell me a story"), agyError(1, "A response attempt was blocked by content safety filters: blocked.")]);
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: failing, view: "chat" });
  await expect(frontChat(page).locator(".chat-msg.notice")).toHaveText("Gemini blocked this reply (safety filter)");
});

test("an Antigravity session stopped with Esc (its hook still says working) isn't shown as working", async ({ page }) => {
  const dir = fixtureDir("agychat");
  const { sid } = fakeAgy(stopping, dir, [agyAsked(0, "Write a long story")]);
  agyNamed(stopping, sid, "working");
  // agy fired no Stop hook, but its conversation went idle after the prompt.
  agyConversation(sid, "CASCADE_RUN_STATUS_IDLE", Date.now() + 2000);
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: stopping, view: "chat" });
  const chat = frontChat(page);
  await expect(chat.locator(".chat-msg.user")).toHaveText("Write a long story");
  await expect(chat.getByRole("button", { name: "Stop" })).toHaveCount(0);
  await expect(chat.locator(".chat-activity .chat-doing-text")).toHaveCount(0);
});
