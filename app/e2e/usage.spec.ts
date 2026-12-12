// Usage (the bottom bar's numbers, clicked): the Range menu asks by days for its old presets and by dates for
// Yesterday, the months and Custom. GET /usage is answered here with made-up dated numbers (the test blimpd has
// no history), and each request is kept to check what was asked.

import { expect, test, type Page } from "@playwright/test";
import { fixtureDir, openApp } from "./helpers";

const two = (n: number) => String(n).padStart(2, "0");
const localDay = (d = new Date()) => `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const label = (day: string) => `${MONTHS[Number(day.slice(5, 7)) - 1]} ${Number(day.slice(8, 10))}`;

const sum = (cost: number) => ({ replies: Math.round(cost * 10), input: cost * 100_000, output: cost * 20_000, cacheRead: cost * 400_000, cacheWrite: cost * 50_000, cost, helperCost: cost / 4 });
const ids = (cost: number) => ({ byAccount: { A: cost }, byModel: { "claude-opus-5-5": cost * 0.7, "claude-sonnet-4-6": cost * 0.3 }, tokensByAccount: { A: cost * 570_000 }, tokensByModel: { "claude-opus-5-5": cost * 400_000, "claude-sonnet-4-6": cost * 170_000 } });
const FIRST = addDays(localDay(), -60);

// A view of the days from..to, $1 more each day; one day has its hours. dated: false is a blimpd from before dates.
function view(from: string, to: string, dated = true) {
  const days: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) days.push(d);
  const costs = days.map((_, i) => i + 1);
  const total = costs.reduce((a, b) => a + b, 0);
  return {
    scanning: false,
    firstDay: FIRST,
    totals: sum(total),
    days: days.map((day, i) => ({ day, ...ids(costs[i]) })),
    accounts: [{ ...sum(total), id: "A", email: "me@example.com" }],
    models: [
      { ...sum(total * 0.7), model: "claude-opus-5-5", priced: true },
      { ...sum(total * 0.3), model: "claude-sonnet-4-6", priced: true },
    ],
    projects: [{ ...sum(total), project: "/home/me/blimp" }],
    unpriced: [],
    previous: sum(total / 2),
    ...(days.length === 1 && { hours: Array.from({ length: 24 }, (_, hour) => ({ hour, ...ids(hour >= 9 && hour <= 17 ? 0.5 : 0) })) }),
    ...(dated && { range: { from, to } }),
  };
}

// Answers GET /usage (not /usage/now) by its query, and keeps each query asked.
async function fakeUsage(page: Page, dated = true) {
  const asked: URLSearchParams[] = [];
  await page.route(
    (url) => url.pathname === "/usage",
    (r) => {
      const q = new URL(r.request().url()).searchParams;
      asked.push(q);
      const today = localDay();
      const days = Number(q.get("days") ?? 30);
      const v = q.has("from") && dated ? view(q.get("from")!, q.get("to")! > today ? today : q.get("to")!) : view(addDays(today, 1 - Math.min(days, 61)), today, dated);
      return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(v) });
    },
  );
  return asked;
}

async function openUsage(page: Page) {
  await openApp(page, { dir: fixtureDir("usage") });
  await page.locator(".sb-usage").click();
  const dialog = page.locator(".dialog.usage");
  await expect(dialog.getByRole("heading", { name: "Usage" })).toBeVisible();
  return dialog;
}

test("Range: 30 days by days; Yesterday by dates, by the hour and never called today; Custom's From and To ask for those dates", async ({ page }) => {
  const asked = await fakeUsage(page);
  const dialog = await openUsage(page);
  const today = localDay();
  const yesterday = addDays(today, -1);
  const range = dialog.getByLabel("Range");
  await expect(range).toHaveValue("30");
  await expect.poll(() => asked.at(-1)?.get("days")).toBe("30");
  expect(asked.at(-1)!.has("from")).toBe(false);
  await expect(dialog.locator(".usage-when")).toHaveCount(0);

  // Yesterday: one day by dates, its hours, against the day before.
  await range.selectOption("yesterday");
  await expect.poll(() => asked.at(-1)?.get("from")).toBe(yesterday);
  expect(asked.at(-1)!.get("to")).toBe(yesterday);
  expect(asked.at(-1)!.has("days")).toBe(false);
  await expect(dialog.locator(".usage-when")).toHaveText(label(yesterday));
  await expect(dialog.getByRole("heading", { name: "Cost per hour" })).toBeVisible();
  await expect(dialog.locator(".usage-headline")).toContainText("100% more than the day before");
  await expect(dialog.locator(".usage-headline")).toContainText("Per hour");
  const chart = dialog.locator(".uc-plot");
  await expect(chart).toHaveAttribute("aria-label", new RegExp(`^Cost per hour, ${label(yesterday)}: `));
  expect(await dialog.locator(".usage-body").innerText()).not.toMatch(/today/i);
  await expect(dialog.locator(".uc-bar.current")).toHaveCount(0);

  // Custom starts as the range that was showing, and asks again when a date changes.
  await range.selectOption("custom");
  const from = dialog.getByLabel("From");
  const to = dialog.getByLabel("To");
  await expect(from).toHaveValue(yesterday);
  await expect(to).toHaveValue(yesterday);
  await expect(to).toHaveAttribute("max", today);
  await expect(from).toHaveAttribute("min", FIRST);
  const start = addDays(today, -10);
  await from.fill(start);
  await expect.poll(() => asked.at(-1)?.get("from")).toBe(start);
  expect(asked.at(-1)!.get("to")).toBe(yesterday);
  await expect(dialog.locator(".usage-when")).toHaveText(`${label(start)} – ${label(yesterday)}`);
  await expect(dialog.getByRole("heading", { name: "Cost per day" })).toBeVisible();
  await expect(dialog.locator(".usage-headline")).toContainText("than the 10 days before");
  // A To before From moves From to match: never backwards.
  const earlier = addDays(today, -20);
  await to.fill(earlier);
  await expect(from).toHaveValue(earlier);
  await expect.poll(() => [asked.at(-1)?.get("from"), asked.at(-1)?.get("to")]).toEqual([earlier, earlier]);
  await expect(dialog.locator(".usage-when")).toHaveText(label(earlier));

  // Back to a preset: by days again, and the date fields go.
  await range.selectOption("7");
  await expect.poll(() => asked.at(-1)?.get("days")).toBe("7");
  await expect(from).toHaveCount(0);
  await expect(dialog.locator(".usage-headline")).toContainText("than the 7 days before");
});

test("This month and Last month ask for their dates; a blimpd from before dates says so, not its numbers", async ({ page }) => {
  const asked = await fakeUsage(page, false);
  const dialog = await openUsage(page);
  const today = localDay();
  const range = dialog.getByLabel("Range");
  await expect.poll(() => asked.at(-1)?.get("days")).toBe("30");
  await expect(dialog.locator(".usage-headline")).toBeVisible();

  await range.selectOption("month");
  await expect.poll(() => asked.at(-1)?.get("from")).toBe(today.slice(0, 8) + "01");
  expect(asked.at(-1)!.get("to")).toBe(today);
  await expect(dialog.getByText("blimpd on localhost is too old to pick dates. Update it (Server > Update Server…).")).toBeVisible();
  await expect(dialog.locator(".usage-headline")).toHaveCount(0);

  await range.selectOption("lastMonth");
  const end = addDays(today.slice(0, 8) + "01", -1);
  await expect.poll(() => asked.at(-1)?.get("to")).toBe(end);
  expect(asked.at(-1)!.get("from")).toBe(end.slice(0, 8) + "01");

  // Its old presets still work.
  await range.selectOption("today");
  await expect.poll(() => asked.at(-1)?.get("days")).toBe("1");
  await expect(dialog.locator(".usage-headline")).toContainText("than all of yesterday");
  await expect(dialog.getByText(/too old to pick dates/)).toHaveCount(0);
});

test("Usage keeps the chart, limits and breakdown usable at minimum window size", async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 600 });
  await fakeUsage(page);
  const limit = { used: 84, resetsAt: Date.now() + 7200000, reset: false };
  await page.route((url) => url.pathname === "/usage/now", (r) => r.fulfill({ json: {
    accounts: [{ id: "A", email: "me@example.com", inUse: true, fiveHour: limit }],
    today: { cost: 30, tokens: 100 }, statusline: true,
  } }));
  const dialog = await openUsage(page);
  await dialog.getByLabel("Range").selectOption("custom");
  await expect(dialog.getByLabel("To", { exact: true })).toBeInViewport({ ratio: 1 });
  await dialog.getByRole("button", { name: "Tokens" }).click();
  await expect(dialog.getByRole("heading", { name: "Tokens per day" })).toBeVisible();
  await expect(dialog.locator(".usage-limit .meter-high")).toHaveText("84%");
  await dialog.getByRole("button", { name: "Projects" }).click();
  await expect(dialog.getByRole("table")).toContainText("blimp");
  await expect(dialog.locator(".usage-table")).toBeInViewport({ ratio: 1 });
  await dialog.getByRole("button", { name: "Close usage" }).click();
  await expect(dialog).toHaveCount(0);
});

test("account selection scopes models and projects and survives range changes", async ({ page }) => {
  const today = localDay();
  const accountOptions = [{ id: "A", email: "first@example.com" }, { id: "codex:123456789abc" }, { id: "" }];
  const asked: (string | null)[] = [];
  await page.route((url) => url.pathname === "/usage", (r) => {
    const q = new URL(r.request().url()).searchParams;
    const account = q.get("account");
    asked.push(account);
    const v = view(addDays(today, 1 - Number(q.get("days") ?? 30)), today);
    const filtered = account === "codex:123456789abc";
    return r.fulfill({ json: {
      ...v, accountOptions,
      models: filtered ? [{ ...v.totals, model: "gpt-6-astra", priced: true }] : v.models.map((m) => ({
        ...m, accounts: [{ ...sum(m.cost * 0.6), ...accountOptions[0] }, { ...sum(m.cost * 0.4), id: "" }],
      })),
      projects: filtered ? [{ ...v.totals, project: "/home/me/sample" }] : v.projects,
    } });
  });
  const dialog = await openUsage(page);
  const picker = dialog.getByRole("combobox", { name: "Account", exact: true });
  const expand = dialog.getByRole("button", { name: "Accounts for Opus 5.5" });
  await expand.click();
  await expect(dialog.getByRole("table")).toContainText("first@example.com");
  await expect(dialog.getByRole("table")).toContainText("Before account tracking");
  await expand.click();
  await expect(dialog.getByRole("table")).not.toContainText("first@example.com");
  await picker.selectOption("codex:123456789abc");
  await expect(dialog.getByRole("table")).toContainText(/astra/i);
  await dialog.getByLabel("Range").selectOption("7");
  await expect.poll(() => asked.slice(-2)).toEqual(["codex:123456789abc", "codex:123456789abc"]);
  await dialog.getByRole("button", { name: "Projects" }).click();
  await expect(dialog.getByRole("table")).toContainText("sample");
  await picker.selectOption({ value: "" });
  await expect.poll(() => asked.at(-1)).toBe("");
  await picker.selectOption({ label: "All accounts" });
  await expect.poll(() => asked.at(-1)).toBeNull();
});
