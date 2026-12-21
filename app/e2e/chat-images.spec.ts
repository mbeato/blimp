import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { asked, e2e, fakeClaude, fixtureDir, frontChat, killSession, openApp, said } from "./helpers";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

test("inline chat images load from the session server and missing images show their description", async ({ page }) => {
  const name = `blimpe2e-images-${process.pid}`;
  const dir = fixtureDir("chat-images");
  const temp = `/tmp/blimp-preview-${crypto.randomUUID()}.png`;
  const upload = join(e2e().fixtures, ".blimp/uploads/photo.png");
  mkdirSync(join(e2e().fixtures, ".blimp/uploads"), { recursive: true });
  writeFileSync(upload, png);
  writeFileSync(join(dir, "a dot.png"), png);
  writeFileSync(join(dir, "broken.png"), "not an image");
  writeFileSync(temp, png, { flag: "wx" });
  try {
    const transcript = fakeClaude(name, dir, [
      asked("Show the previews"),
      { ...asked(""), isMeta: true, message: { role: "user", content: [{ type: "text", text: `[Image: source: ${upload}]` }] } },
      said([
        `![sidebar](${temp})`,
        "![relative](./a%20dot.png)",
        `![absolute](${dir}/a%20dot.png)`,
        "![home](~/.blimp/uploads/photo.png)",
        "![missing](gone.png)",
        "![invalid](broken.png)",
        "![remote](https://example.invalid/file.png)",
      ].join("\n\n")),
    ]);
    await openApp(page, { dir, session: name, view: "chat" });
    const chat = frontChat(page);
    for (const alt of ["sidebar", "relative", "absolute", "home", "photo.png"]) {
      const image = chat.locator(`img[alt="${alt}"]`);
      await expect(image).toHaveAttribute("src", /^blob:/);
      await expect.poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1);
    }
    for (const alt of ["missing", "invalid", "remote"]) {
      await expect(chat.locator(".chat-msg.assistant")).toContainText(`Image unavailable (${alt})`);
      await expect(chat.locator(`img[alt="${alt}"]`)).toBeHidden();
    }
    appendFileSync(transcript, JSON.stringify(said("Next reply")) + "\n");
    await expect(chat.locator(".chat-msg.assistant").last()).toHaveText("Next reply");
    await expect(chat.locator('img[alt="sidebar"]')).toHaveAttribute("src", /^blob:/);
    expect(await page.content()).not.toContain(e2e().token);
  } finally {
    rmSync(temp, { force: true });
    killSession(name);
  }
});

test("a screenshot in a temporary subfolder opens from a chat link and loads inline", async ({ page }) => {
  const name = `blimpe2e-preview-${process.pid}`;
  const dir = fixtureDir("chat-preview");
  const temp = mkdtempSync("/tmp/blimp-preview-");
  try {
    mkdirSync(join(temp, "live-use"));
    const path = join(temp, "live-use", "02-tab-approvals-wallet.png");
    writeFileSync(path, png);
    fakeClaude(name, dir, [
      asked("Show the screenshot"),
      said(`[Open screenshot](${path})\n\n![wallet](${path})`),
    ]);
    await openApp(page, { dir, session: name, view: "chat" });
    const chat = frontChat(page);
    await chat.getByRole("link", { name: "Open screenshot" }).click();
    const viewer = page.locator(".wb:not([hidden]) .image-view img");
    await expect.poll(() => viewer.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(1);
    await expect(chat.locator('img[alt="wallet"]')).toHaveAttribute("src", /^blob:/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
    killSession(name);
  }
});
