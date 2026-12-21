import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, test } from "@playwright/test";
import { e2e, openApp } from "./helpers";

test("News opens full-window, clears the unread dot while keeping stories, saves, quotes for Ask, and shows sources in Settings", async ({ page }) => {
  const folder = dirname(e2e().statusDir);
  const config = join(folder, "config.json");
  const file = join(folder, "feed.json");
  const oldConfig = existsSync(config) ? readFileSync(config) : null;
  const oldFeed = existsSync(file) ? readFileSync(file) : null;
  const at = Date.now();
  const brief = {
    title: "Faster local builds", at, rank: 0,
    summary: "The bundler reuses cached modules.", why: "Try it on the desktop build.",
    related: [{ name: "Hacker News", url: "https://news.ycombinator.com/item?id=1" }],
  };
  const card = {
    id: "a".repeat(16), title: "Original article", url: "https://bun.sh/blog", at, brief,
    sources: [{ kind: "reddit", name: "Reddit", thread: "https://www.reddit.com/r/bun/comments/abc" }], reviewed: true, tries: 0,
  };
  try {
    // Seed a completed hour so the real server never contacts the web or model during the test.
    writeFileSync(file, JSON.stringify({
      lastRun: at, lastDigest: at, cards: { [card.id]: card },
      runs: { Digest: { ok: true, at }, X: { ok: true, count: 0, at } },
    }));
    await openApp(page);
    const button = page.getByRole("button", { name: "News", exact: true });
    await expect(page.getByRole("region", { name: "News" })).toHaveCount(0);
    await expect(page.getByRole("dialog", { name: "News" })).toHaveCount(0);
    await button.click();
    await expect(page.getByRole("dialog", { name: "News" })).toHaveCount(0);
    await expect(button).toHaveAttribute("aria-current", "page");

    const news = page.getByRole("region", { name: "News" });
    await expect(news).toBeVisible();
    await news.getByRole("button", { name: "Enable hourly digest" }).click();
    await expect(news.getByText(brief.why)).toBeVisible();
    await expect(button.locator(".news-dot")).toHaveCount(0);
    await expect(news.getByRole("link", { name: "Hacker News" })).toBeVisible();
    await expect(news.getByRole("link", { name: "Reddit" })).toBeVisible();

    await news.getByRole("button", { name: /Saved/ }).click();
    await expect(news.getByText("No saved stories yet.")).toBeVisible();
    await news.getByRole("button", { name: "Chat", exact: true }).click();
    await news.getByRole("button", { name: "Save", exact: true }).click();
    await expect(news.getByRole("button", { name: "Unsave" })).toBeVisible();

    await news.getByRole("button", { name: "Ask", exact: true }).click();
    await expect(news.locator(".news-composer-quote")).toContainText(brief.title);
    await news.getByRole("button", { name: "Remove quoted story" }).click();
    await expect(news.locator(".news-composer-quote")).toHaveCount(0);

    await news.getByRole("button", { name: /Saved/ }).click();
    await expect(news.getByText(brief.title)).toBeVisible();
    await news.getByRole("button", { name: "Unsave" }).click();
    await expect(news.getByText("No saved stories yet.")).toBeVisible();

    await news.getByRole("button", { name: "Settings", exact: true }).click();
    const settings = news.getByRole("dialog", { name: "News settings" });
    await expect(settings.getByText(/Sources/)).toBeVisible();
    await settings.getByText(/Sources/).click();
    await expect(settings.getByText(/Digest · Checked/)).toBeVisible();
    await settings.getByRole("button", { name: "Turn off News" }).click();
    await expect(news.getByRole("button", { name: "Enable hourly digest" })).toBeVisible();
  } finally {
    if (oldConfig) writeFileSync(config, oldConfig);
    else rmSync(config, { force: true });
    if (oldFeed) writeFileSync(file, oldFeed);
    else rmSync(file, { force: true });
  }
});
