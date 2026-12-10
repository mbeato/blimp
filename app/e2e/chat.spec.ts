// The chat view: a Claude session's conversation as messages, with a switch to its terminal.

import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { asked, e2e, fakeClaude, fixtureDir, frontChat, frontTab, frontTerm, killSession, openApp, said, screenText, sessionRow, startSession } from "./helpers";

const name = `blimpe2e-chat-${process.pid}`;
const shell = `blimpe2e-chatsh-${process.pid}`;

test.afterAll(() => (killSession(name), killSession(shell)));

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
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews"));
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
  await openApp(page, { dir, session: shell, view: "chat" });
  await expect(frontTerm(page).locator(".xterm")).toBeVisible();
  await expect(frontTab(page).locator(`.tsplit[data-split="${shell}"] .view-switch`)).toHaveCount(0);
});

test("a message is typed into the session, and shows as yours", async ({ page }) => {
  const dir = fixtureDir("chat");
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews"));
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
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews"));
  await openApp(page, { dir, session: name, view: "chat" });
  const { statusDir } = e2e();
  mkdirSync(statusDir, { recursive: true });
  const status = join(statusDir, `${name}.json`);
  writeFileSync(status, JSON.stringify({ state: "waiting", at: Date.now(), event: "Notification" }));
  const chat = frontChat(page);
  await expect(sessionRow(page, name).locator(".ask")).toBeVisible({ timeout: 5000 });
  await chat.getByLabel("Message").fill("not now");
  await chat.getByLabel("Message").press("Enter");
  await expect(chat.locator(".chat-msg.user.failed")).toContainText("Answer it first");
  rmSync(status);
  await expect(sessionRow(page, name).locator(".ask")).toHaveCount(0, { timeout: 5000 });
  await chat.getByRole("button", { name: "Send again" }).click();
  await expect(chat.locator(".chat-msg.user.failed")).toHaveCount(0);
});
