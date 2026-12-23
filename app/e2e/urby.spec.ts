import { expect, test } from "@playwright/test";
import { e2e, fixtureDir } from "./helpers";

test("Urby is opt-in, retries offline, and never replaces the private workspace", async ({ page }) => {
  const { base, token, fixtures } = e2e();
  const dir = fixtureDir("urby-private");
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.addInitScript(({ home, dir, port, token }) => {
    Object.defineProperty(navigator, "userAgent", { value: "Macintosh" });
    const w = window as any;
    w.isTauri = true;
    w.calls = [];
    const server = "private";
    const tabs = [null, dir].map(dir => ({ server, dir, panes: [], focus: 0, groups: [] }));
    w.__blimpInit = new URLSearchParams({ layout: JSON.stringify({ tabs, active: 1, show: { files: false, editor: true, term: true, sessions: true } }) }).toString();
    w.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main" } },
      transformCallback: (fn: unknown) => fn, unregisterCallback() {},
      async invoke(cmd: string, args: any) {
        if (cmd === "connect") return { home, port, token, id: server };
        if (cmd === "list_installations") return ["https://household.example.org"];
        if (cmd === "plugin:store|get") return args.key === "servers" ? [[{ host: server }], true] : [null, false];
        if (cmd === "urby_connection") {
          w.calls.push(args.enabled);
          if (w.calls.length === 1) throw "Urby is offline. Retrying automatically.";
          return args.enabled ? [53001, 53002] : null;
        }
        if (cmd === "read_device" || cmd === "read_execution") w.calls.push(cmd);
        return null;
      },
    };
  }, { home: fixtures, dir, port: Number(new URL(base).port), token });
  await page.goto("/");
  const draft = page.locator(".ch-composer-textarea:visible");
  await draft.fill("private unsent text");
  const settings = page.getByRole("button", { name: "Settings", exact: true });
  await settings.click();
  await page.getByRole("button", { name: "Multiplayer" }).click();
  await expect(page.getByRole("button", { name: "https://household.example.org" })).toBeVisible();
  const toggle = page.getByLabel("Connect to Urby");
  await expect(toggle).not.toBeChecked();
  const calls = () => page.evaluate(() => (window as any).calls);
  expect(await calls()).toEqual([]);
  await toggle.check();
  await expect(page.getByText(/Retrying automatically/)).toBeVisible();
  await expect(page.getByText(/Connected to Urby/)).toBeVisible({ timeout: 12000 });
  await expect(page.getByRole("button", { name: "AI Accounts" })).toBeVisible();
  await toggle.uncheck();
  await expect.poll(async () => (await calls()).at(-1)).toBe(false);
  expect((await calls()).slice(0, -1)).toEqual(expect.arrayContaining([true, true]));
  expect((await calls()).slice(0, -1).every((value: unknown) => value === true)).toBe(true);
  await expect(page.getByRole("button", { name: "AI Accounts" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(draft).toHaveText("private unsent text");
  expect(errors).toEqual([]);
});
