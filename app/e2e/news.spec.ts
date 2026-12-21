import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, test } from "@playwright/test";
import { e2e, openApp } from "./helpers";

test("News switches to a digest, shows sources, saves a pick and clears the unread dot", async ({ page }) => {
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
    await expect(page.getByRole("dialog", { name: "News" })).toHaveCount(0);
    await button.click();
    const news = page.getByRole("dialog", { name: "News" });
    await news.getByRole("button", { name: "Enable hourly digest" }).click();
    await expect(news.getByText(brief.why)).toBeVisible();
    await expect(button.locator(".news-dot")).toBeVisible();
    await expect(news.getByRole("button", { name: "Hacker News" })).toBeVisible();
    await expect(news.getByRole("button", { name: "Reddit" })).toBeVisible();
    await news.getByRole("button", { name: /Saved/ }).click();
    await expect(news.getByText("No saved stories yet.")).toBeVisible();
    await news.getByRole("button", { name: "Hourly digest" }).click();
    await news.getByRole("button", { name: "Save", exact: true }).click();
    await expect(news.getByRole("button", { name: "Unsave" })).toBeVisible();
    await news.getByRole("button", { name: "Mark read" }).click();
    await expect(news.getByText(brief.title)).toHaveCount(0);
    await expect(button.locator(".news-dot")).toHaveCount(0);
    await news.getByRole("button", { name: /Saved/ }).click();
    await expect(news.getByText(brief.title)).toBeVisible();
    await news.getByRole("button", { name: "Unsave" }).click();
    await expect(news.getByText("No saved stories yet.")).toBeVisible();
    await news.getByRole("button", { name: "Turn off News" }).click();
    await expect(news.getByRole("button", { name: "Enable hourly digest" })).toBeVisible();
  } finally {
    if (oldConfig) writeFileSync(config, oldConfig);
    else rmSync(config, { force: true });
    if (oldFeed) writeFileSync(file, oldFeed);
    else rmSync(file, { force: true });
  }
});
