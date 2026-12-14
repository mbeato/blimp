// README screenshots, against made-up sessions. Off unless BLIMP_SHOTS=1. Run it with ZMX_DIR set
// to an empty temp folder so blimp shows only these sessions, not the real ones:
//   ZMX_DIR=$(mktemp -d /tmp/bz.XXXX) BLIMP_SHOTS=1 bun run e2e screenshots

import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { asked, channelSessionRow, e2e, fixtureDir, frontChat, frontTab, homeTile, killSession, openSessionTab, ran, said, startSessionPty, zmxEnv } from "./helpers";

test.skip(!process.env.BLIMP_SHOTS || !process.env.ZMX_DIR, "set BLIMP_SHOTS=1 and ZMX_DIR");

const out = join(import.meta.dirname, "../../docs/screenshots");

// name, folder, title, Claude status, minutes since last activity
const FAKE = [
  ["blimpe2e-web-1", "storefront", "Checkout retry", "waiting", 1],
  ["blimpe2e-web-2", "storefront", "Cart totals", "busy", 0],
  ["blimpe2e-web-3", "storefront", "Receipt layout", "idle", 8],
  ["blimpe2e-web-4", "storefront", "Shipping rates", "busy", 2],
  ["blimpe2e-api-1", "api", "API rate limits", "idle", 14],
  ["blimpe2e-api-2", "api", "Order index", "busy", 3],
  ["blimpe2e-notes-1", "docs", "Release notes", "idle", 56],
] as const;

test.afterAll(() => FAKE.forEach(([name]) => killSession(name)));

// What each made-up session has on its screen, printed before blimp attaches. Plain characters
// only: the Linux fonts the screenshots are taken with lack some of Claude's symbols.
const B = "\x1b[1m", D = "\x1b[2m", R = "\x1b[0m", G = "\x1b[32m", O = "\x1b[38;5;173m";
const SCREEN = [
  `${O}✻${R} ${B}Claude Code${R}`,
  "",
  "> why is the cart total off by a cent?",
  "",
  `${G}●${R} ${B}Read${R}(src/cart.ts)`,
  `${G}●${R} ${B}Read${R}(tests/cart.test.ts)`,
  "",
  `${O}●${R} The cart rounds each line separately.`,
  "  I'll sum the items in cents first.",
  "",
  `${G}●${R} ${B}Update${R}(src/cart.ts)`,
  `  ${D}└ Updated the subtotal calculation${R}`,
  "",
  `${G}●${R} ${B}Bash${R}(bun test tests/cart.test.ts)`,
  `  ${G}└ 6 pass${R} ${D}· 0 fail${R}`,
  "",
  `${O}✻${R} Checking checkout totals…`,
  "",
  `${D}>${R} `,
].join("\r\n");

test("screenshots", async ({ browser, baseURL }) => {
  const claude = process.env.BLIMP_E2E_CLAUDE!;
  mkdirSync(join(claude, "sessions"), { recursive: true });
  const web = fixtureDir("storefront");
  for (const folder of ["src", "tests", "public"]) mkdirSync(join(web, folder), { recursive: true });
  writeFileSync(join(web, "README.md"), `# Storefront

A small shop for independent publishers.

## Checkout

- Store prices in cents.
- Apply the discount once per order.
- Round only the final total.

## Local development

\`\`\`sh
bun install
bun run dev
\`\`\`
`);
  writeFileSync(join(web, "src", "cart.ts"), `export type Item = {
  sku: string;
  cents: number;
  quantity: number;
};

export function subtotal(items: Item[]) {
  return items.reduce(
    (sum, item) =>
      sum + item.cents * item.quantity,
    0,
  );
}

export function total(
  items: Item[],
  discount = 0,
) {
  const cents = subtotal(items);
  return Math.round(cents * (1 - discount));
}
`);
  writeFileSync(join(web, "tests", "cart.test.ts"), "");
  writeFileSync(join(web, "src", "checkout.ts"), "");
  writeFileSync(join(web, "src", "shipping.ts"), "");
  writeFileSync(join(web, "package.json"), '{ "name": "storefront" }\n');

  // Outside the test blimpd's home, so it isn't in any files tree.
  const screen = join(e2e().statusDir, "..", "screen.txt");
  writeFileSync(screen, SCREEN);
  for (const [name, folder] of FAKE) await startSessionPty(name, fixtureDir(folder), ["sh", "-c", `stty -echo; cat ${screen}; exec cat`]);
  const list = execFileSync("zmx", ["list"], { env: zmxEnv(), encoding: "utf8" });
  for (const [name, , title, status, mins] of FAKE) {
    const pid = list.match(new RegExp(`name=${name}\\tpid=(\\d+)`))![1];
    const sid = crypto.randomUUID();
    const at = Date.now() - mins * 60_000;
    writeFileSync(join(claude, "sessions", `${pid}.json`), JSON.stringify({ sessionId: sid, status, updatedAt: at, statusUpdatedAt: at }));
    const proj = join(claude, "projects", "fake");
    mkdirSync(proj, { recursive: true });
    const lines: object[] = [{ type: "ai-title", aiTitle: title }];
    if (name === "blimpe2e-web-2") {
      lines.push(
        asked("Why is the cart total off by a cent when a customer uses a discount code?"),
        said("The cart rounds each discounted item separately. Checkout rounds once, after adding everything up."),
        asked("Make the cart match checkout and add a regression test."),
        ...ran("bun test tests/cart.test.ts", "6 pass, 0 fail"),
        said("Updated src/cart.ts to add prices in cents and round once per order.\n\nAll six cart tests pass, including the new case with two discounted items. I’m checking the checkout totals next."),
      );
    }
    writeFileSync(join(proj, `${sid}.jsonl`), lines.map((line) => JSON.stringify(line) + "\n").join(""));
  }
  // Light and dark, as the system setting picks.
  for (const scheme of ["light", "dark"] as const) {
    const suffix = scheme === "dark" ? "-dark" : "";
    const page = await browser.newPage({
      baseURL,
      viewport: { width: 1380, height: 760 },
      colorScheme: scheme,
      reducedMotion: "reduce",
    });
    await openSessionTab(page, fixtureDir("api"), "blimpe2e-api-2");
    await expect(frontTab(page).locator(".term:not([hidden]) .xterm-rows")).toContainText("Checking checkout totals");
    // storefront in a second workspace, in front, with its thread open.
    await page.keyboard.press("Meta+k");
    await page.keyboard.type("Cart totals");
    await page.keyboard.press("Enter");
    const ws = frontTab(page);
    await expect(channelSessionRow(page, "blimpe2e-web-1")).toBeVisible({ timeout: 10_000 });
    await expect(ws.locator(".term:not([hidden]) .xterm-rows")).toContainText("Checking checkout totals");
    await ws.locator(".tree").getByText("README.md").click();
    await expect(ws.locator(".md-view h1")).toHaveText("Storefront");
    await expect(ws.locator(".ftabs-toggle")).toHaveText("Edit"); // Monaco has loaded
    const capture = async (name: string) => {
      await page.mouse.move(0, 0);
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: join(out, `${name}${suffix}.png`), animations: "disabled" });
    };
    await capture("main");

    await ws.locator(".tree").getByText("src").click();
    await ws.locator(".tree").getByText("cart.ts").click();
    await expect(ws.locator(".monaco-editor .view-lines")).toContainText("export function total");
    const views = ws.locator(".view-switch");
    await views.getByRole("button", { name: "Chat" }).click();
    await expect(frontChat(page)).toContainText("All six cart tests pass");
    await capture("editor");
    await views.getByRole("button", { name: "Terminal" }).click();

    // From the terminal: inside Monaco, ⌘K is Monaco's.
    await ws.locator(".term:not([hidden]) .xterm").first().click();
    await page.keyboard.press("Meta+k");
    await page.keyboard.type("api");
    await expect(page.locator(".dialog.palette")).toContainText("API rate limits");
    await capture("palette");
    await page.keyboard.press("Escape");

    await homeTile(page).click();
    await expect(page.getByRole("region", { name: "Home Activity" })).toContainText("Checkout retry");
    await capture("home");
    await page.close();
  }
});
