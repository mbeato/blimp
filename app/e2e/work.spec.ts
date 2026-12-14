// Which session is on what: channel feed cards and StatusBar show each session's branch, GET /sessions
// reports the branch's pull requests, and ⌘K shows the branch beside the channel and folder. Two sessions
// on one branch show no overlap warning.

import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, test } from "@playwright/test";
import { channelSessionRow, e2e, fixtureDir, frontTab, killSession, openApp, startSession, zmxEnv } from "./helpers";

const pid = process.pid;
const repoName = `blimpe2e-work-${pid}`;
const a = `blimpe2e-worka-${pid}`;
const b = `blimpe2e-workb-${pid}`;

test.afterEach(async ({ context }) => {
  for (const p of context.pages()) await p.close().catch(() => {});
  killSession(a);
  killSession(b);
  rmSync(join(e2e().fixtures, repoName), { recursive: true, force: true });
  rmSync(join(dirname(process.env.BLIMP_E2E_CLAUDE!), "bin", "gh"), { force: true });
});

test("two sessions on one branch show their branch in the channel feed, status bar, and ⌘K, no overlap warning, and report PRs", async ({ page }) => {
  const claude = process.env.BLIMP_E2E_CLAUDE!;
  // A stand-in gh, first on the test blimpd's PATH: three pull requests for the branch (gh's --limit 3).
  writeFileSync(
    join(dirname(claude), "bin", "gh"),
    `#!/bin/sh\nprintf '[{"number":42,"title":"Make %s work","state":"OPEN","url":"https://github.com/o/r/pull/42"},{"number":41,"title":"Try it","state":"CLOSED","url":"https://github.com/o/r/pull/41"},{"number":40,"title":"Start it","state":"MERGED","url":"https://github.com/o/r/pull/40"}]\\n' "$4"\n`,
    { mode: 0o755 },
  );
  const repo = fixtureDir(repoName);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: repo, stdio: "ignore" });
  git("init", "-q", "-b", "feat");
  writeFileSync(join(repo, "a.ts"), "a");
  git("add", "a.ts");
  git("commit", "-q", "-m", "a");

  startSession(a, repo);
  startSession(b, repo);
  const list = execFileSync("zmx", ["list"], { env: zmxEnv(), encoding: "utf8" });
  mkdirSync(join(claude, "sessions"), { recursive: true });
  mkdirSync(join(claude, "projects", "work"), { recursive: true });
  for (const [name, title] of [[a, "Fix the parser"], [b, "Tidy the parser"]]) {
    const pid = list.match(new RegExp(`name=${name}\\tpid=(\\d+)`))![1];
    const sid = crypto.randomUUID();
    writeFileSync(join(claude, "sessions", `${pid}.json`), JSON.stringify({ sessionId: sid, status: "idle" }));
    const at = new Date().toISOString();
    const lines = [
      { type: "custom-title", customTitle: title },
      { type: "assistant", timestamp: at, cwd: repo, message: { content: [{ type: "tool_use", id: `t-${name}`, name: "Edit", input: { file_path: join(repo, "a.ts") } }] } },
    ];
    writeFileSync(join(claude, "projects", "work", `${sid}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  }

  await openApp(page, { dir: repo, session: b });
  await expect(channelSessionRow(page, a)).toBeVisible({ timeout: 10_000 });
  await expect(channelSessionRow(page, b)).toHaveClass(/\bactive\b/);
  await expect(page.locator(".sb-branch")).toHaveText("feat", { timeout: 10_000 });
  // No overlap warning banner when both sessions are on the same branch.
  await expect(frontTab(page).locator(".overlap-banner")).toHaveCount(0);
  // Both thread cards in #general show the branch.
  await frontTab(page).getByRole("button", { name: "Back to #general" }).click();
  await expect(frontTab(page).locator(`.ch-msg-thread[data-thread-key="live:${a}"] .ch-branch`)).toHaveText("feat", { timeout: 10_000 });
  await expect(frontTab(page).locator(`.ch-msg-thread[data-thread-key="live:${b}"] .ch-branch`)).toHaveText("feat");

  // The PR is looked up after the checkout is found: it can come a tick later.
  const { base, token } = e2e();
  await expect(async () => {
    const sessions = await (await fetch(`${base}/sessions`, { headers: { Authorization: `Bearer ${token}` } })).json();
    expect(sessions.find((s: any) => s.name === a)?.work?.prs).toHaveLength(3);
  }).toPass({ timeout: 10_000 });

  // ⌘K: the branch beside the channel and folder.
  await page.keyboard.press("Meta+k");
  const option = page.getByRole("option").filter({ hasText: "Fix the parser" });
  await expect(option.locator(".list-side")).toHaveText(`#general · ${repoName} · feat`);
  await page.keyboard.press("Escape");
});
