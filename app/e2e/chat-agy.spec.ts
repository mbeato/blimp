// The chat view on an Antigravity (agy) session: its conversation read from agy's own log, and messages typed into it.

import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { agyAsked, agyCalls, agyNamed, agySaid, agyWaiting, e2e, fakeAgy, fixtureDir, frontChat, frontTab, frontTerm, killSession, openApp, screenText } from "./helpers";

const reading = `blimpe2e-agychat-${process.pid}`;
const sending = `blimpe2e-agysend-${process.pid}`;
const working = `blimpe2e-agywork-${process.pid}`;
const asking = `blimpe2e-agyask-${process.pid}`;
const starting = `blimpe2e-agynew-${process.pid}`;
const trusting = `blimpe2e-agytrust-${process.pid}`;

test.afterAll(() => [reading, sending, working, asking, starting, trusting].forEach(killSession));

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
  await expect(box).toHaveValue("");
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
