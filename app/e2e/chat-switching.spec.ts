// The chat view (switching & composer): model picker, same-tool and cross-tool handoffs, effort picker, Codex chat, slash commands, and shell mode.

import { appendFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "@playwright/test";
import { agyAsked, agySaid, asked, channelSessionRow, e2e, elicitationHook, fakeAgy, fakeClaude, fixtureDir, frontChat, frontTab, frontTerm, killSession, notWaiting, openApp, permissionHook, questionHook, ran, said, screenText, sessionRow, startSession, waiting } from "./helpers";

const switchPickerSess = `blimpe2e-chatswpick-${process.pid}`;
const switchSameSess = `blimpe2e-chatswsame-${process.pid}`;
const switchCrossSess = `blimpe2e-chatswcross-${process.pid}`;
const switchFailSess = `blimpe2e-chatswfail-${process.pid}`;
const effortPickerSess = `blimpe2e-chateffpick-${process.pid}`;
const effortAgySess = `blimpe2e-chateffagy-${process.pid}`;
const effortGlmSess = `blimpe2e-chateffglm-${process.pid}`;
const effortSwitchSess = `blimpe2e-chateffsw-${process.pid}`;
const effortCarrySess = `blimpe2e-chateffcarry-${process.pid}`;
const codexSwitchSess = `blimpe2e-chatcdxsw-${process.pid}`;
const codexChatSess = `blimpe2e-chatcdx-${process.pid}`;
const slashSess = `blimpe2e-chatslash-${process.pid}`;
const shellModeSess = `blimpe2e-chatshell-${process.pid}`;

test.afterAll(() =>
  [
    switchPickerSess,
    switchSameSess,
    switchCrossSess,
    switchFailSess,
    effortPickerSess,
    effortAgySess,
    effortGlmSess,
    effortSwitchSess,
    effortCarrySess,
    codexSwitchSess,
    codexChatSess,
    slashSess,
    shellModeSess,
  ].forEach(killSession),
);

const MODEL_GROUPS = [
  {
    harness: "antigravity",
    label: "Antigravity",
    options: [
      { kind: "antigravity", model: "gemini-4-neon", label: "Neon", pill: "AGY · Neon" },
      { kind: "antigravity", model: "gemini-4-hydrogen", label: "Hydrogen", pill: "AGY · Hydrogen" },
    ],
  },
  {
    harness: "claude",
    label: "Claude",
    options: [
      { kind: "claude", model: "fable", label: "Fable", pill: "Claude · Fable" },
      { kind: "claude", model: "opus", label: "Opus", pill: "Claude · Opus" },
      { kind: "claude", model: "sonnet", label: "Sonnet", pill: "Claude · Sonnet" },
    ],
  },
  {
    harness: "glm",
    label: "GLM",
    options: [
      { kind: "claude-glm", model: "GLM-5.3", label: "GLM 5.3", pill: "GLM 5.3" },
      { kind: "claude-glm", model: "GLM-5.3-Flash", label: "GLM 5.3-Flash", pill: "GLM 5.3-Flash" },
    ],
  },
];

test("model picker groups current harness first, tags cross-harness groups via handoff, and disables when working or prompting", async ({ page }) => {
  const dir = fixtureDir("chat-switch-picker");
  const t0 = Date.now() - 20_000;
  fakeClaude(switchPickerSess, dir, [
    { ...asked("Hello"), timestamp: new Date(t0).toISOString() },
    { type: "assistant", uuid: crypto.randomUUID(), timestamp: new Date(t0 + 1000).toISOString(), message: { model: "claude-opus-5-5", usage: { input_tokens: 100, output_tokens: 50 }, content: [{ type: "text", text: "Hi there." }] } },
  ]);

  await page.route(/\/models$/, (route) => route.fulfill({ json: { groups: MODEL_GROUPS } }));
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: switchPickerSess, view: "chat" });

  const chat = frontChat(page);
  const btn = chat.locator(".model-picker-btn");
  await expect(btn).toBeEnabled();
  await expect(btn).toHaveText("Claude · Opus");

  await btn.click();
  const menu = chat.locator(".model-menu");
  await expect(menu).toBeVisible();

  // Current harness ("Claude") is ordered first even though /models returned Antigravity first.
  const groupHeads = menu.locator(".model-group-head");
  await expect(groupHeads.nth(0)).toContainText("Claude");
  await expect(groupHeads.nth(0).locator(".model-group-tag")).toHaveCount(0);
  await expect(groupHeads.nth(1)).toContainText("Antigravity");
  await expect(groupHeads.nth(1).locator(".model-group-tag")).toHaveText("via handoff");
  // GLM runs inside Claude Code and switches in-place, so no "via handoff" tag from Claude.
  await expect(groupHeads.nth(2)).toContainText("GLM");
  await expect(groupHeads.nth(2).locator(".model-group-tag")).toHaveCount(0);

  const opusOpt = menu.getByRole("menuitem", { name: /Opus/ });
  await expect(opusOpt).toHaveAttribute("aria-current", "true");
  await expect(opusOpt.locator(".model-opt-check")).toHaveText("✓");

  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);

  await btn.click();
  await expect(menu).toBeVisible();
  await chat.getByLabel("Message").click();
  await expect(menu).toHaveCount(0);

  const { statusDir } = e2e();
  mkdirSync(statusDir, { recursive: true });
  const status = join(statusDir, `${switchPickerSess}.json`);
  try {
    writeFileSync(status, JSON.stringify({ state: "working", at: Date.now() }));
    await expect(btn).toBeDisabled({ timeout: 5000 });
    await expect(btn).toHaveAttribute("title", "Wait for the reply to finish");

    rmSync(status, { force: true });
    await expect(btn).toBeEnabled({ timeout: 5000 });

    waiting(switchPickerSess, permissionHook("Bash", { command: "ls" }));
    await expect(btn).toBeDisabled({ timeout: 5000 });
    await expect(btn).toHaveAttribute("title", "Answer the prompt first");
  } finally {
    rmSync(status, { force: true });
    notWaiting(switchPickerSess);
  }
});

test("picking a same-tool model calls POST /sessions/:name/switch and shows inline switch notice", async ({ page }) => {
  const dir = fixtureDir("chat-switch-same");
  const t0 = Date.now() - 20_000;
  fakeClaude(switchSameSess, dir, [
    { ...asked("First question"), timestamp: new Date(t0).toISOString() },
    { type: "assistant", uuid: crypto.randomUUID(), timestamp: new Date(t0 + 1000).toISOString(), message: { model: "claude-opus-5-5", usage: { input_tokens: 100, output_tokens: 50 }, content: [{ type: "text", text: "From Opus." }] } },
  ]);

  let patch: Record<string, unknown> | null = null;
  let lastSessions: any[] = [];
  let eventsWs: { send: (data: string) => void } | null = null;
  let chatWs: { send: (data: string) => void } | null = null;
  const switchBodies: any[] = [];

  const applyPatch = (sessions: any[]) =>
    patch ? sessions.map((s) => (s.name === switchSameSess ? { ...s, ...patch } : s)) : sessions;

  await page.route(/\/models$/, (route) => route.fulfill({ json: { groups: MODEL_GROUPS } }));
  await page.route(new RegExp(`/sessions/${switchSameSess}/switch$`), async (route) => {
    const req = route.request();
    if (req.method() !== "POST") return route.continue();
    const body = req.postDataJSON();
    switchBodies.push(body);
    await route.fulfill({
      status: 202,
      json: { state: "swapping", targetKind: body.kind, targetModel: body.model, targetLabel: "Claude · Sonnet", mode: "in-place" },
    });
    patch = { model: "claude-sonnet-5-5", pill: { harness: "claude", text: "Claude · Sonnet" } };
    if (eventsWs && lastSessions.length) {
      eventsWs.send(JSON.stringify({ type: "sessions", sessions: applyPatch(lastSessions) }));
    }
    chatWs?.send(
      JSON.stringify({
        type: "append",
        messages: [
          { id: "sw-1", at: Date.now(), role: "notice", kind: "switch", text: "Switched to Claude · Sonnet", inPlace: true },
          { id: "u-2", at: Date.now() + 100, role: "user", text: "Next question" },
          { id: "a-2", at: Date.now() + 200, role: "assistant", text: "From Sonnet.", model: "claude-sonnet-5-5" },
        ],
      }),
    );
  });

  await page.routeWebSocket(/\/events/, (ws) => {
    eventsWs = ws;
    const server = ws.connectToServer();
    ws.onMessage((msg) => server.send(msg));
    server.onMessage((msg) => {
      if (typeof msg === "string") {
        try {
          const parsed = JSON.parse(msg);
          if (parsed?.type === "sessions" && Array.isArray(parsed.sessions)) {
            lastSessions = parsed.sessions;
            ws.send(JSON.stringify({ ...parsed, sessions: applyPatch(parsed.sessions) }));
            return;
          }
        } catch {}
      }
      ws.send(msg);
    });
  });

  await page.routeWebSocket(new RegExp(`/sessions/${switchSameSess}/chat`), (ws) => {
    chatWs = ws;
    const server = ws.connectToServer();
    ws.onMessage((msg) => server.send(msg));
    server.onMessage((msg) => ws.send(msg));
  });

  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: switchSameSess, view: "chat" });

  const chat = frontChat(page);
  const btn = chat.locator(".model-picker-btn");
  await expect(btn).toHaveText("Claude · Opus");
  await btn.click();
  await chat.locator(".model-menu").getByRole("menuitem", { name: /Sonnet/ }).click();

  await expect.poll(() => switchBodies.length).toBe(1);
  expect(switchBodies[0]).toEqual({ kind: "claude", model: "sonnet" });
  await expect(btn).toHaveText("Claude · Sonnet");
  await expect(chat.locator(".chat-switch-inline")).toHaveText("Switched to Claude · Sonnet");
  await expect(chat.locator(".chat-msg.assistant").last()).toHaveText("From Sonnet.");
  await expect(chat.locator(".chat-model-change")).toHaveCount(0);
});

test("cross-tool switch shows Writing handoff banner with Cancel and renders switch divider with clickable View handoff button", async ({ page }) => {
  const dir = fixtureDir("chat-switch-cross");
  mkdirSync(join(dir, "notes", "2026-12-11"), { recursive: true });
  writeFileSync(join(dir, "notes", "2026-12-11", "HANDOFF-agy.md"), "# Handoff notes\n\nContinue in Antigravity.\n");

  const t0 = Date.now() - 30_000;
  fakeClaude(switchCrossSess, dir, [
    { ...asked("Start in Claude"), timestamp: new Date(t0).toISOString() },
    { type: "assistant", uuid: crypto.randomUUID(), timestamp: new Date(t0 + 1000).toISOString(), message: { model: "claude-opus-5-5", usage: { input_tokens: 100, output_tokens: 50 }, content: [{ type: "text", text: "Initial reply." }] } },
  ]);

  let patch: Record<string, unknown> | null = null;
  let lastSessions: any[] = [];
  let eventsWs: { send: (data: string) => void } | null = null;
  let chatWs: { send: (data: string) => void } | null = null;
  let overrideChat = false;
  let cancelCount = 0;

  const applyPatch = (sessions: any[]) =>
    patch ? sessions.map((s) => (s.name === switchCrossSess ? { ...s, ...patch } : s)) : sessions;

  const pushSessions = () => {
    if (eventsWs && lastSessions.length) {
      eventsWs.send(JSON.stringify({ type: "sessions", sessions: applyPatch(lastSessions) }));
    }
  };

  await page.route(/\/models$/, (route) => route.fulfill({ json: { groups: MODEL_GROUPS } }));
  await page.route(new RegExp(`/sessions/${switchCrossSess}/switch$`), async (route) => {
    const req = route.request();
    if (req.method() === "POST") {
      const view = {
        state: "writing",
        targetKind: "antigravity",
        targetModel: "gemini-4-neon",
        targetLabel: "AGY · Neon",
        mode: "handoff",
      };
      patch = { switch: view };
      await route.fulfill({ status: 202, json: view });
      pushSessions();
      return;
    }
    if (req.method() === "DELETE") {
      cancelCount++;
      patch = { switch: undefined };
      await route.fulfill({ status: 204, body: "" });
      pushSessions();
      return;
    }
    await route.continue();
  });

  await page.routeWebSocket(/\/events/, (ws) => {
    eventsWs = ws;
    const server = ws.connectToServer();
    ws.onMessage((msg) => server.send(msg));
    server.onMessage((msg) => {
      if (typeof msg === "string") {
        try {
          const parsed = JSON.parse(msg);
          if (parsed?.type === "sessions" && Array.isArray(parsed.sessions)) {
            lastSessions = parsed.sessions;
            ws.send(JSON.stringify({ ...parsed, sessions: applyPatch(parsed.sessions) }));
            return;
          }
        } catch {}
      }
      ws.send(msg);
    });
  });

  await page.routeWebSocket(new RegExp(`/sessions/${switchCrossSess}/chat`), (ws) => {
    chatWs = ws;
    const server = ws.connectToServer();
    ws.onMessage((msg) => server.send(msg));
    server.onMessage((msg) => {
      if (!overrideChat) ws.send(msg);
    });
  });

  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: switchCrossSess, view: "chat" });

  const chat = frontChat(page);
  const btn = chat.locator(".model-picker-btn");
  await expect(btn).toHaveText("Claude · Opus");

  // Trigger handoff and test Cancel.
  await btn.click();
  await chat.locator(".model-menu").getByRole("menuitem", { name: /Neon/ }).click();

  const bar = chat.locator(".chat-switch-bar");
  await expect(bar).toBeVisible();
  await expect(bar).toContainText("Writing handoff for AGY · Neon…");
  await expect(btn).toBeDisabled();
  await expect(btn).toHaveText("Switching…");
  await expect(chat.getByLabel("Message")).toBeDisabled();
  await expect(chat.getByLabel("Message")).toHaveAttribute("placeholder", "Switching models…");
  await expect(chat.getByRole("button", { name: "Attach files" })).toBeDisabled();
  await expect(chat.getByRole("button", { name: "Send" })).toBeDisabled();

  const cancelBtn = bar.getByRole("button", { name: "Cancel" });
  await expect(cancelBtn).toBeEnabled();
  await cancelBtn.click();
  await expect.poll(() => cancelCount).toBe(1);
  await expect(bar).toHaveCount(0);
  await expect(chat.getByLabel("Message")).toBeEnabled();

  // Trigger handoff again, move through swapping, then complete with stitched divider.
  await btn.click();
  await chat.locator(".model-menu").getByRole("menuitem", { name: /Neon/ }).click();
  await expect(bar).toContainText("Writing handoff for AGY · Neon…");

  patch = {
    state: "working",
    switch: {
      state: "swapping",
      targetKind: "antigravity",
      targetModel: "gemini-4-neon",
      targetLabel: "AGY · Neon",
      mode: "handoff",
    },
  };
  pushSessions();
  await expect(bar).toContainText("Switching to AGY · Neon…");
  await expect(bar.getByRole("button", { name: "Cancel" })).toBeDisabled();

  overrideChat = true;
  patch = {
    kind: "antigravity",
    harness: "antigravity",
    model: "gemini-4-neon",
    pill: { harness: "antigravity", text: "AGY · Neon" },
    state: "done",
    switch: undefined,
  };
  pushSessions();
  chatWs!.send(JSON.stringify({ type: "reset" }));
  chatWs!.send(
    JSON.stringify({
      type: "history",
      messages: [
        { id: "s0:u1", at: t0, role: "user", text: "Start in Claude" },
        { id: "s0:a1", at: t0 + 1000, role: "assistant", text: "Initial reply.", model: "claude-opus-5-5" },
        { id: "seg-0-switch", at: t0 + 5000, role: "notice", kind: "switch", text: "Switched to AGY · Neon", file: "notes/2026-12-11/HANDOFF-agy.md" },
        { id: "s1:u2", at: t0 + 6000, role: "user", text: "Read notes/2026-12-11/HANDOFF-agy.md and do it" },
        { id: "s1:a2", at: t0 + 7000, role: "assistant", text: "Continuing in Antigravity.", model: "gemini-4-neon" },
      ],
    }),
  );

  await expect(bar).toHaveCount(0);
  await expect(btn).toHaveText("AGY · Neon");
  await expect(chat.getByLabel("Message")).toBeEnabled();
  await expect(chat.locator(".chat-model-change")).toHaveCount(0);

  const divider = chat.locator(".chat-switch-divider");
  await expect(divider).toContainText("Switched to AGY · Neon");
  const viewHandoff = divider.getByRole("button", { name: "View handoff" });
  await expect(viewHandoff).toBeVisible();
  await viewHandoff.click();

  await expect(frontTab(page).locator(".ftabs .tab.active")).toHaveText(/HANDOFF-agy\.md/);
  await expect(frontTab(page).locator(".md-view")).toContainText("Continue in Antigravity.");
});

test("failed handoff banner offers Switch without handoff and Cancel", async ({ page }) => {
  const dir = fixtureDir("chat-switch-fail");
  const t0 = Date.now() - 20_000;
  fakeClaude(switchFailSess, dir, [
    { ...asked("Hello"), timestamp: new Date(t0).toISOString() },
    { type: "assistant", uuid: crypto.randomUUID(), timestamp: new Date(t0 + 1000).toISOString(), message: { model: "claude-opus-5-5", usage: { input_tokens: 100, output_tokens: 50 }, content: [{ type: "text", text: "Hi." }] } },
  ]);

  let patch: Record<string, unknown> | null = null;
  let lastSessions: any[] = [];
  let eventsWs: { send: (data: string) => void } | null = null;
  const posts: any[] = [];
  let deletes = 0;

  const applyPatch = (sessions: any[]) =>
    patch ? sessions.map((s) => (s.name === switchFailSess ? { ...s, ...patch } : s)) : sessions;

  const pushSessions = () => {
    if (eventsWs && lastSessions.length) {
      eventsWs.send(JSON.stringify({ type: "sessions", sessions: applyPatch(lastSessions) }));
    }
  };

  await page.route(/\/models$/, (route) => route.fulfill({ json: { groups: MODEL_GROUPS } }));
  await page.route(new RegExp(`/sessions/${switchFailSess}/switch$`), async (route) => {
    const req = route.request();
    if (req.method() === "POST") {
      const body = req.postDataJSON();
      posts.push(body);
      const view = body.skipHandoff
        ? { state: "swapping", targetKind: "antigravity", targetModel: "gemini-4-neon", targetLabel: "AGY · Neon", mode: "direct" }
        : { state: "failed", targetKind: "antigravity", targetModel: "gemini-4-neon", targetLabel: "AGY · Neon", mode: "handoff", error: "Handoff failed: rate limit" };
      patch = { switch: view };
      await route.fulfill({ status: 202, json: view });
      pushSessions();
      return;
    }
    if (req.method() === "DELETE") {
      deletes++;
      patch = { switch: undefined };
      await route.fulfill({ status: 204, body: "" });
      pushSessions();
      return;
    }
    await route.continue();
  });

  await page.routeWebSocket(/\/events/, (ws) => {
    eventsWs = ws;
    const server = ws.connectToServer();
    ws.onMessage((msg) => server.send(msg));
    server.onMessage((msg) => {
      if (typeof msg === "string") {
        try {
          const parsed = JSON.parse(msg);
          if (parsed?.type === "sessions" && Array.isArray(parsed.sessions)) {
            lastSessions = parsed.sessions;
            ws.send(JSON.stringify({ ...parsed, sessions: applyPatch(parsed.sessions) }));
            return;
          }
        } catch {}
      }
      ws.send(msg);
    });
  });

  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: switchFailSess, view: "chat" });

  const chat = frontChat(page);
  await chat.locator(".model-picker-btn").click();
  await chat.locator(".model-menu").getByRole("menuitem", { name: /Neon/ }).click();

  const bar = chat.locator(".chat-switch-bar.failed");
  await expect(bar).toBeVisible();
  await expect(bar).toContainText("Handoff failed: rate limit");

  const directBtn = bar.getByRole("button", { name: "Switch without handoff" });
  const cancelBtn = bar.getByRole("button", { name: "Cancel" });
  await expect(directBtn).toBeVisible();
  await expect(cancelBtn).toBeVisible();

  await directBtn.click();
  await expect.poll(() => posts.length).toBe(2);
  expect(posts[1]).toEqual({ kind: "antigravity", model: "gemini-4-neon", skipHandoff: true });

  // Return to failed state to also verify Cancel clears the banner.
  patch = {
    switch: {
      state: "failed",
      targetKind: "antigravity",
      targetModel: "gemini-4-neon",
      targetLabel: "AGY · Neon",
      mode: "handoff",
      error: "Handoff failed: rate limit",
    },
  };
  pushSessions();
  await expect(bar.getByRole("button", { name: "Cancel" })).toBeVisible();
  await bar.getByRole("button", { name: "Cancel" }).click();
  await expect.poll(() => deletes).toBe(1);
  await expect(chat.locator(".chat-switch-bar")).toHaveCount(0);
});

const EFFORT_MAP = {
  claude: ["low", "medium", "high", "xhigh", "max"],
  antigravity: ["low", "medium", "high", "xhigh", "max"],
  glm: [],
};

test("effort picker renders on Claude and Antigravity chats, hides on GLM, and disables when working or prompting", async ({ page }) => {
  // 1. Brand-new Claude chat: shows "Effort" beside ModelPicker and disables while working/prompting.
  const claudeDir = fixtureDir("chat-effort-claude");
  fakeClaude(effortPickerSess, claudeDir, []);

  await page.route(/\/models$/, (route) => route.fulfill({ json: { groups: MODEL_GROUPS, efforts: EFFORT_MAP } }));
  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir: claudeDir, session: effortPickerSess, view: "chat" });

  const chat = frontChat(page);
  const tools = chat.locator(".chat-box-tools");
  const modelBtn = tools.locator(".model-picker-btn");
  const effortBtn = tools.locator(".effort-picker-btn");
  await expect(modelBtn).toBeVisible();
  await expect(effortBtn).toBeVisible();
  await expect(effortBtn).toHaveText("Effort");

  await effortBtn.click();
  const menu = chat.locator(".effort-menu");
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitem")).toHaveText(["Low", "Medium", "High", "Extra high", "Max"]);
  await expect(menu.locator('[aria-current="true"]')).toHaveCount(0);

  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);

  // Also closes on outside click.
  await effortBtn.click();
  await expect(menu).toBeVisible();
  await chat.getByLabel("Message").click();
  await expect(menu).toHaveCount(0);

  const { statusDir } = e2e();
  mkdirSync(statusDir, { recursive: true });
  const status = join(statusDir, `${effortPickerSess}.json`);
  try {
    writeFileSync(status, JSON.stringify({ state: "working", at: Date.now() }));
    await expect(effortBtn).toBeDisabled({ timeout: 5000 });
    await expect(effortBtn).toHaveAttribute("title", "Wait for the reply to finish");

    rmSync(status, { force: true });
    await expect(effortBtn).toBeEnabled({ timeout: 5000 });

    waiting(effortPickerSess, permissionHook("Bash", { command: "ls" }));
    await expect(effortBtn).toBeDisabled({ timeout: 5000 });
    await expect(effortBtn).toHaveAttribute("title", "Answer the prompt first");
  } finally {
    rmSync(status, { force: true });
    notWaiting(effortPickerSess);
  }

  // 2. Antigravity chat (also verifying fallback when /models omits `efforts`): renders beside model picker with active effort checked.
  const agyDir = fixtureDir("chat-effort-agy");
  fakeAgy(effortAgySess, agyDir, [agyAsked(0, "Hello"), agySaid(1, "Hi.")]);
  await page.route(/\/models$/, (route) => route.fulfill({ json: { groups: MODEL_GROUPS } }));
  await openApp(page, { dir: agyDir, session: effortAgySess, view: "chat" });

  const agyChat = frontChat(page);
  const agyEffortBtn = agyChat.locator(".chat-box-tools .effort-picker-btn");
  await expect(agyChat.locator(".chat-box-tools .model-picker-btn")).toBeVisible();
  await expect(agyEffortBtn).toHaveText("High effort");

  await agyEffortBtn.click();
  const agyMenu = agyChat.locator(".effort-menu");
  await expect(agyMenu).toBeVisible();
  await expect(agyMenu.locator(".model-opt-label")).toHaveText(["Low", "Medium", "High", "Extra high", "Max"]);
  const highOpt = agyMenu.getByRole("menuitem", { name: "High", exact: true });
  await expect(highOpt).toHaveAttribute("aria-current", "true");
  await expect(highOpt.locator(".model-opt-check")).toHaveText("✓");
  await highOpt.focus();
  await page.keyboard.press("ArrowDown");
  await expect(agyMenu.getByRole("menuitem", { name: "Extra high", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(highOpt).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(agyMenu).toHaveCount(0);

  // 3. GLM session: effort picker and effort text are hidden.
  const glmDir = fixtureDir("chat-effort-glm");
  const t0 = Date.now() - 20_000;
  fakeClaude(effortGlmSess, glmDir, [
    { ...asked("Hi"), timestamp: new Date(t0).toISOString() },
    { type: "assistant", uuid: crypto.randomUUID(), effort: "high", timestamp: new Date(t0 + 1000).toISOString(), message: { model: "GLM-5.3", content: [{ type: "text", text: "Hello from GLM." }] } },
  ]);
  await page.routeWebSocket(/\/events/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((msg) => server.send(msg));
    server.onMessage((msg) => {
      if (typeof msg === "string") {
        try {
          const parsed = JSON.parse(msg);
          if (parsed?.type === "sessions" && Array.isArray(parsed.sessions)) {
            const sessions = parsed.sessions.map((s: any) =>
              s.name === effortGlmSess
                ? { ...s, kind: "claude-glm", harness: "glm", pill: { harness: "glm", text: "GLM 5.3" } }
                : s,
            );
            ws.send(JSON.stringify({ ...parsed, sessions }));
            return;
          }
        } catch {}
      }
      ws.send(msg);
    });
  });

  await openApp(page, { dir: glmDir, session: effortGlmSess, view: "chat" });
  const glmChat = frontChat(page);
  await expect(glmChat.locator(".model-picker-btn")).toHaveText("GLM 5.3");
  await expect(glmChat.locator(".effort-picker-btn")).toHaveCount(0);
  await expect(glmChat.locator(".chat-ctx-effort")).toHaveCount(0);
});

test("effort picker sends switch request, updates label on meta frame, and shows inline notice", async ({ page }) => {
  const dir = fixtureDir("chat-effort-switch");
  const t0 = Date.now() - 20_000;
  fakeClaude(effortSwitchSess, dir, [
    { ...asked("Explain this"), timestamp: new Date(t0).toISOString() },
    {
      type: "assistant",
      uuid: crypto.randomUUID(),
      effort: "medium",
      timestamp: new Date(t0 + 1000).toISOString(),
      message: { model: "claude-opus-5-5", usage: { input_tokens: 100, output_tokens: 50 }, content: [{ type: "text", text: "At medium effort." }] },
    },
  ]);

  let patch: Record<string, unknown> | null = null;
  let lastSessions: any[] = [];
  let eventsWs: { send: (data: string) => void } | null = null;
  let chatWs: { send: (data: string) => void } | null = null;
  const switchBodies: any[] = [];

  const applyPatch = (sessions: any[]) =>
    patch ? sessions.map((s) => (s.name === effortSwitchSess ? { ...s, ...patch } : s)) : sessions;

  await page.route(/\/models$/, (route) => route.fulfill({ json: { groups: MODEL_GROUPS, efforts: EFFORT_MAP } }));
  let failNextSwitch = false;
  await page.route(new RegExp(`/sessions/${effortSwitchSess}/switch$`), async (route) => {
    const req = route.request();
    if (req.method() !== "POST") return route.continue();
    if (failNextSwitch) {
      failNextSwitch = false;
      await route.fulfill({ status: 409, json: { error: "Wait for the reply to finish" } });
      return;
    }
    const body = req.postDataJSON();
    switchBodies.push(body);
    await route.fulfill({
      status: 202,
      json: { state: "swapping", targetKind: body.kind, targetEffort: body.effort, targetLabel: "High effort", mode: "in-place" },
    });
    patch = { effort: "high" };
    if (eventsWs && lastSessions.length) {
      eventsWs.send(JSON.stringify({ type: "sessions", sessions: applyPatch(lastSessions) }));
    }
    chatWs?.send(
      JSON.stringify({
        type: "append",
        messages: [{ id: "sw-eff-1", at: Date.now(), role: "notice", kind: "switch", text: "Effort set to High", inPlace: true }],
      }),
    );
    chatWs?.send(JSON.stringify({ type: "meta", effort: "high" }));
  });

  await page.routeWebSocket(/\/events/, (ws) => {
    eventsWs = ws;
    const server = ws.connectToServer();
    ws.onMessage((msg) => server.send(msg));
    server.onMessage((msg) => {
      if (typeof msg === "string") {
        try {
          const parsed = JSON.parse(msg);
          if (parsed?.type === "sessions" && Array.isArray(parsed.sessions)) {
            lastSessions = parsed.sessions;
            ws.send(JSON.stringify({ ...parsed, sessions: applyPatch(parsed.sessions) }));
            return;
          }
        } catch {}
      }
      ws.send(msg);
    });
  });

  await page.routeWebSocket(new RegExp(`/sessions/${effortSwitchSess}/chat`), (ws) => {
    chatWs = ws;
    const server = ws.connectToServer();
    ws.onMessage((msg) => server.send(msg));
    server.onMessage((msg) => ws.send(msg));
  });

  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: effortSwitchSess, view: "chat" });

  const chat = frontChat(page);
  const effortBtn = chat.locator(".effort-picker-btn");
  await expect(effortBtn).toHaveText("Medium effort");

  // Clicking the already-active effort closes the menu without posting.
  await effortBtn.click();
  const menu = chat.locator(".effort-menu");
  const medOpt = menu.getByRole("menuitem", { name: "Medium", exact: true });
  await expect(medOpt).toHaveAttribute("aria-current", "true");
  await expect(medOpt.locator(".model-opt-check")).toHaveText("✓");
  await medOpt.click();
  await expect(menu).toHaveCount(0);
  expect(switchBodies).toHaveLength(0);

  // Picking High sends POST /switch with { kind, effort, currentEffort } and updates UI.
  await effortBtn.click();
  await menu.getByRole("menuitem", { name: "High", exact: true }).click();

  await expect.poll(() => switchBodies.length).toBe(1);
  expect(switchBodies[0]).toEqual({ kind: "claude", effort: "high", currentEffort: "medium" });
  await expect(effortBtn).toHaveText("High effort");
  await expect(chat.locator(".chat-switch-inline")).toHaveText("Effort set to High");

  // Immediate error from POST /switch displays inside the menu.
  failNextSwitch = true;
  await effortBtn.click();
  await menu.getByRole("menuitem", { name: "Low", exact: true }).click();
  await expect(menu.locator(".model-menu-error")).toHaveText("Wait for the reply to finish");
  await expect(menu).toBeVisible();
});

test("effort picker active effort is carried over when switching models via model picker", async ({ page }) => {
  const dir = fixtureDir("chat-effort-carry");
  const t0 = Date.now() - 20_000;
  fakeClaude(effortCarrySess, dir, [
    { ...asked("Hello"), timestamp: new Date(t0).toISOString() },
    {
      type: "assistant",
      uuid: crypto.randomUUID(),
      effort: "xhigh",
      timestamp: new Date(t0 + 1000).toISOString(),
      message: { model: "claude-opus-5-5", usage: { input_tokens: 100, output_tokens: 50 }, content: [{ type: "text", text: "Initial reply." }] },
    },
  ]);

  let patch: Record<string, unknown> | null = null;
  let lastSessions: any[] = [];
  let eventsWs: { send: (data: string) => void } | null = null;
  const switchBodies: any[] = [];

  const applyPatch = (sessions: any[]) =>
    patch ? sessions.map((s) => (s.name === effortCarrySess ? { ...s, ...patch } : s)) : sessions;

  await page.route(/\/models$/, (route) => route.fulfill({ json: { groups: MODEL_GROUPS, efforts: EFFORT_MAP } }));
  await page.route(new RegExp(`/sessions/${effortCarrySess}/switch$`), async (route) => {
    const req = route.request();
    if (req.method() !== "POST") return route.continue();
    const body = req.postDataJSON();
    switchBodies.push(body);
    if (body.kind === "antigravity" && !body.skipHandoff) {
      const view = {
        state: "failed",
        targetKind: "antigravity",
        targetModel: "gemini-4-neon",
        targetEffort: "xhigh",
        targetLabel: "AGY · Neon",
        mode: "handoff",
        error: "Handoff failed",
      };
      patch = { switch: view };
      await route.fulfill({ status: 202, json: view });
      if (eventsWs && lastSessions.length) {
        eventsWs.send(JSON.stringify({ type: "sessions", sessions: applyPatch(lastSessions) }));
      }
      return;
    }
    patch = { switch: undefined };
    await route.fulfill({
      status: 202,
      json: { state: "swapping", targetKind: body.kind, targetModel: body.model, targetEffort: body.effort ?? body.currentEffort, targetLabel: "Claude · Sonnet", mode: body.skipHandoff ? "direct" : "in-place" },
    });
    if (eventsWs && lastSessions.length) {
      eventsWs.send(JSON.stringify({ type: "sessions", sessions: applyPatch(lastSessions) }));
    }
  });

  await page.routeWebSocket(/\/events/, (ws) => {
    eventsWs = ws;
    const server = ws.connectToServer();
    ws.onMessage((msg) => server.send(msg));
    server.onMessage((msg) => {
      if (typeof msg === "string") {
        try {
          const parsed = JSON.parse(msg);
          if (parsed?.type === "sessions" && Array.isArray(parsed.sessions)) {
            lastSessions = parsed.sessions;
            ws.send(JSON.stringify({ ...parsed, sessions: applyPatch(parsed.sessions) }));
            return;
          }
        } catch {}
      }
      ws.send(msg);
    });
  });

  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: effortCarrySess, view: "chat" });

  const chat = frontChat(page);
  await expect(chat.locator(".effort-picker-btn")).toHaveText("Extra high effort");

  // Same-tool switch carries currentEffort.
  await chat.locator(".model-picker-btn").click();
  await chat.locator(".model-menu").getByRole("menuitem", { name: /Sonnet/ }).click();

  await expect.poll(() => switchBodies.length).toBe(1);
  expect(switchBodies[0]).toEqual({ kind: "claude", model: "sonnet", currentEffort: "xhigh" });

  // Cross-tool handoff failure retry ("Switch without handoff") preserves targetEffort and currentEffort.
  await chat.locator(".model-picker-btn").click();
  await chat.locator(".model-menu").getByRole("menuitem", { name: /Neon/ }).click();

  const bar = chat.locator(".chat-switch-bar.failed");
  await expect(bar).toBeVisible();
  await bar.getByRole("button", { name: "Switch without handoff" }).click();

  await expect.poll(() => switchBodies.length).toBe(3);
  expect(switchBodies[1]).toEqual({ kind: "antigravity", model: "gemini-4-neon", currentEffort: "xhigh" });
  expect(switchBodies[2]).toEqual({ kind: "antigravity", model: "gemini-4-neon", effort: "xhigh", currentEffort: "xhigh", skipHandoff: true });
});

const MODEL_GROUPS_WITH_CODEX = [
  ...MODEL_GROUPS,
  {
    harness: "codex",
    label: "OpenAI",
    options: [
      {
        kind: "codex",
        model: "gpt-6.2-astra",
        label: "GPT-6.2-Astra",
        pill: "Codex · GPT-6.2-Astra",
        efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
      },
      {
        kind: "codex",
        model: "gpt-6-luna",
        label: "GPT-6-Luna",
        pill: "Codex · GPT-6-Luna",
        efforts: ["low", "medium", "high", "xhigh", "max"],
      },
    ],
  },
];

const EFFORT_MAP_WITH_CODEX = {
  ...EFFORT_MAP,
  codex: ["low", "medium", "high", "xhigh", "max", "ultra"],
};

function fakeCodex(
  sessName: string,
  dir: string,
  opts: { model: string; effort?: string; title?: string; lines: object[] },
) {
  startSession(sessName, dir, ["sh", "-c", "exec cat", "codex"]);
  const sid = crypto.randomUUID();
  const codexRoot = join(e2e().fixtures, ".codex");
  const sessionsDir = join(codexRoot, "sessions", "2026", "12", "11");
  mkdirSync(sessionsDir, { recursive: true });
  const rollout = join(sessionsDir, `rollout-2026-12-11-${sid}.jsonl`);
  writeFileSync(rollout, opts.lines.map((l) => JSON.stringify(l) + "\n").join(""));

  const db = new DatabaseSync(join(codexRoot, "state_5.sqlite"));
  db.exec(
    "CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, rollout_path TEXT, cwd TEXT, title TEXT, model TEXT, reasoning_effort TEXT, tokens_used INTEGER, created_at_ms INTEGER, updated_at_ms INTEGER, archived INTEGER DEFAULT 0)",
  );
  const now = Date.now();
  db.prepare(
    "INSERT OR REPLACE INTO threads (id, rollout_path, cwd, title, model, reasoning_effort, tokens_used, created_at_ms, updated_at_ms, archived) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)",
  ).run(sid, rollout, dir, opts.title ?? sessName, opts.model, opts.effort ?? null, 1200, now, now);
  db.close();

  const { statusDir } = e2e();
  mkdirSync(statusDir, { recursive: true });
  writeFileSync(join(statusDir, `${sessName}.json`), JSON.stringify({ state: "done", at: now + 1000, sessionId: sid }));
  return { sid, rollout };
}

test("model picker shows OpenAI group via handoff from Claude (not GLM) and switches into Codex cleanly", async ({ page }) => {
  const dir = fixtureDir("chat-switch-codex");
  const t0 = Date.now() - 20_000;
  fakeClaude(codexSwitchSess, dir, [
    { ...asked("Start in Claude"), timestamp: new Date(t0).toISOString() },
    {
      type: "assistant",
      uuid: crypto.randomUUID(),
      timestamp: new Date(t0 + 1000).toISOString(),
      message: { model: "claude-opus-5-5", usage: { input_tokens: 100, output_tokens: 50 }, content: [{ type: "text", text: "Claude reply." }] },
    },
  ]);

  let patch: Record<string, unknown> | null = null;
  let lastSessions: any[] = [];
  let eventsWs: { send: (data: string) => void } | null = null;
  let chatWs: { send: (data: string) => void } | null = null;
  let overrideChat = false;
  const switchBodies: any[] = [];

  const applyPatch = (sessions: any[]) =>
    patch ? sessions.map((s) => (s.name === codexSwitchSess ? { ...s, ...patch } : s)) : sessions;

  const pushSessions = () => {
    if (eventsWs && lastSessions.length) {
      eventsWs.send(JSON.stringify({ type: "sessions", sessions: applyPatch(lastSessions) }));
    }
  };

  await page.route(/\/models$/, (route) =>
    route.fulfill({ json: { groups: MODEL_GROUPS_WITH_CODEX, efforts: EFFORT_MAP_WITH_CODEX } }),
  );
  await page.route(new RegExp(`/sessions/${codexSwitchSess}/switch$`), async (route) => {
    const req = route.request();
    if (req.method() !== "POST") return route.continue();
    const body = req.postDataJSON();
    switchBodies.push(body);
    const view = {
      state: "writing",
      targetKind: "codex",
      targetModel: body.model,
      targetLabel: "Codex · GPT-6.2-Astra",
      mode: "handoff",
    };
    patch = { switch: view };
    await route.fulfill({ status: 202, json: view });
    pushSessions();
  });

  await page.routeWebSocket(/\/events/, (ws) => {
    eventsWs = ws;
    const server = ws.connectToServer();
    ws.onMessage((msg) => server.send(msg));
    server.onMessage((msg) => {
      if (typeof msg === "string") {
        try {
          const parsed = JSON.parse(msg);
          if (parsed?.type === "sessions" && Array.isArray(parsed.sessions)) {
            lastSessions = parsed.sessions;
            ws.send(JSON.stringify({ ...parsed, sessions: applyPatch(parsed.sessions) }));
            return;
          }
        } catch {}
      }
      ws.send(msg);
    });
  });

  await page.routeWebSocket(new RegExp(`/sessions/${codexSwitchSess}/chat`), (ws) => {
    chatWs = ws;
    const server = ws.connectToServer();
    ws.onMessage((msg) => server.send(msg));
    server.onMessage((msg) => {
      if (!overrideChat) ws.send(msg);
    });
  });

  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: codexSwitchSess, view: "chat" });

  const chat = frontChat(page);
  const btn = chat.locator(".model-picker-btn");
  await expect(btn).toHaveText("Claude · Opus");

  await btn.click();
  const menu = chat.locator(".model-menu");
  await expect(menu).toBeVisible();

  const groupHeads = menu.locator(".model-group-head");
  await expect(groupHeads.nth(0)).toContainText("Claude");
  await expect(groupHeads.nth(0).locator(".model-group-tag")).toHaveCount(0);
  await expect(groupHeads.nth(1)).toContainText("Antigravity");
  await expect(groupHeads.nth(1).locator(".model-group-tag")).toHaveText("via handoff");
  await expect(groupHeads.nth(2)).toContainText("GLM");
  await expect(groupHeads.nth(2).locator(".model-group-tag")).toHaveCount(0);
  await expect(groupHeads.nth(3)).toContainText("OpenAI");
  await expect(groupHeads.nth(3).locator(".model-group-tag")).toHaveText("via handoff");

  await menu.getByRole("menuitem", { name: /GPT-6\.2-Astra/ }).click();
  await expect.poll(() => switchBodies.length).toBe(1);
  expect(switchBodies[0]).toEqual({ kind: "codex", model: "gpt-6.2-astra" });

  const bar = chat.locator(".chat-switch-bar");
  await expect(bar).toContainText("Writing handoff for Codex · GPT-6.2-Astra…");

  patch = {
    state: "working",
    switch: {
      state: "swapping",
      targetKind: "codex",
      targetModel: "gpt-6.2-astra",
      targetLabel: "Codex · GPT-6.2-Astra",
      mode: "handoff",
    },
  };
  pushSessions();
  await expect(bar).toContainText("Switching to Codex · GPT-6.2-Astra…");

  overrideChat = true;
  patch = {
    kind: "codex",
    harness: "codex",
    model: "gpt-6.2-astra",
    pill: { harness: "codex", text: "Codex · GPT-6.2-Astra" },
    effort: "high",
    state: "done",
    switch: undefined,
  };
  pushSessions();
  chatWs!.send(JSON.stringify({ type: "reset" }));
  chatWs!.send(
    JSON.stringify({
      type: "history",
      messages: [
        { id: "s0:u1", at: t0, role: "user", text: "Start in Claude" },
        { id: "s0:a1", at: t0 + 1000, role: "assistant", text: "Claude reply.", model: "claude-opus-5-5" },
        { id: "seg-0-switch", at: t0 + 5000, role: "notice", kind: "switch", text: "Switched to Codex · GPT-6.2-Astra" },
        { id: "s1:a2", at: t0 + 7000, role: "assistant", text: "Continuing in Codex.", model: "gpt-6.2-astra" },
      ],
    }),
  );

  await expect(bar).toHaveCount(0);
  await expect(btn).toHaveText("Codex · GPT-6.2-Astra");
  await expect(chat.locator(".chat-switch-divider")).toContainText("Switched to Codex · GPT-6.2-Astra");
  await expect(chat.locator(".chat-msg.assistant").last()).toHaveText("Continuing in Codex.");

  await btn.click();
  await expect(groupHeads.nth(0)).toContainText("OpenAI");
  await expect(groupHeads.nth(0).locator(".model-group-tag")).toHaveCount(0);
  await expect(groupHeads.nth(1)).toContainText("Antigravity");
  await expect(groupHeads.nth(1).locator(".model-group-tag")).toHaveText("via handoff");
  await expect(groupHeads.nth(2)).toContainText("Claude");
  await expect(groupHeads.nth(2).locator(".model-group-tag")).toHaveText("via handoff");
  await expect(groupHeads.nth(3)).toContainText("GLM");
  await expect(groupHeads.nth(3).locator(".model-group-tag")).toHaveText("via handoff");
  const astraOpt = menu.getByRole("menuitem", { name: /GPT-6\.2-Astra/ });
  await expect(astraOpt).toHaveAttribute("aria-current", "true");
  await expect(astraOpt.locator(".model-opt-check")).toHaveText("✓");
});

test("Codex chat opens in Chat view with per-model Ultra effort and Open terminal card when waiting", async ({ page }) => {
  const dir = fixtureDir("chat-codex");
  const t0 = Date.now() - 20_000;
  const iso = (ms: number) => new Date(ms).toISOString();
  const { sid } = fakeCodex(codexChatSess, dir, {
    model: "gpt-6.2-astra",
    effort: "ultra",
    lines: [
      { timestamp: iso(t0), type: "turn_context", payload: { cwd: dir, model: "gpt-6.2-astra", effort: "ultra" } },
      {
        timestamp: iso(t0 + 500),
        type: "event_msg",
        payload: {
          type: "item_completed",
          item: { type: "UserMessage", id: "cdx-u1", content: [{ type: "text", text: "Check the rollout parser" }] },
        },
      },
      {
        timestamp: iso(t0 + 2000),
        type: "response_item",
        payload: {
          type: "message",
          id: "cdx-a1",
          role: "assistant",
          model: "gpt-6.2-astra",
          content: [{ type: "output_text", text: "Parsed **Codex** rollout." }],
        },
      },
      {
        timestamp: iso(t0 + 2500),
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 200 },
            model_context_window: 200_000,
            model: "gpt-6.2-astra",
          },
        },
      },
      { timestamp: iso(t0 + 3000), type: "event_msg", payload: { type: "task_complete", duration_ms: 8000 } },
    ],
  });

  let patch: Record<string, unknown> | null = null;
  let lastSessions: any[] = [];
  let eventsWs: { send: (data: string) => void } | null = null;
  let chatWs: { send: (data: string) => void } | null = null;

  const applyPatch = (sessions: any[]) =>
    patch ? sessions.map((s) => (s.name === codexChatSess ? { ...s, ...patch } : s)) : sessions;

  await page.route(/\/models$/, (route) =>
    route.fulfill({ json: { groups: MODEL_GROUPS_WITH_CODEX, efforts: EFFORT_MAP_WITH_CODEX } }),
  );
  await page.route(new RegExp(`/sessions/${codexChatSess}/switch$`), async (route) => {
    const req = route.request();
    if (req.method() !== "POST") return route.continue();
    const body = req.postDataJSON();
    await route.fulfill({
      status: 202,
      json: { state: "swapping", targetKind: body.kind, targetModel: body.model, targetLabel: "Codex · GPT-6-Luna", mode: "in-place" },
    });
    patch = {
      model: "gpt-6-luna",
      pill: { harness: "codex", text: "Codex · GPT-6-Luna" },
      effort: "max",
    };
    if (eventsWs && lastSessions.length) {
      eventsWs.send(JSON.stringify({ type: "sessions", sessions: applyPatch(lastSessions) }));
    }
    chatWs?.send(JSON.stringify({ type: "meta", effort: "max" }));
  });

  await page.routeWebSocket(/\/events/, (ws) => {
    eventsWs = ws;
    const server = ws.connectToServer();
    ws.onMessage((msg) => server.send(msg));
    server.onMessage((msg) => {
      if (typeof msg === "string") {
        try {
          const parsed = JSON.parse(msg);
          if (parsed?.type === "sessions" && Array.isArray(parsed.sessions)) {
            lastSessions = parsed.sessions;
            ws.send(JSON.stringify({ ...parsed, sessions: applyPatch(parsed.sessions) }));
            return;
          }
        } catch {}
      }
      ws.send(msg);
    });
  });

  await page.routeWebSocket(new RegExp(`/sessions/${codexChatSess}/chat`), (ws) => {
    chatWs = ws;
    const server = ws.connectToServer();
    ws.onMessage((msg) => server.send(msg));
    server.onMessage((msg) => ws.send(msg));
  });

  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: codexChatSess, view: "chat" });

  const title = channelSessionRow(page, codexChatSess).locator(".ch-thread-title");
  await expect(title).toHaveText(codexChatSess);
  const db = new DatabaseSync(join(e2e().fixtures, ".codex", "state_5.sqlite"));
  db.prepare("UPDATE threads SET title = ? WHERE id = ?").run("@/home/u/.blimp/uploads/screenshot.png\nCheck the rollout parser", sid);
  db.close();
  await expect(title).toHaveText("Check the rollout parser");

  const chat = frontChat(page);
  await expect(frontTab(page).locator(".view-switch").getByRole("button", { name: "Chat" })).toBeEnabled();
  await expect(chat.locator(".chat-msg.user")).toHaveText("Check the rollout parser");
  await expect(chat.locator(".chat-msg.assistant strong")).toHaveText("Codex");

  const modelBtn = chat.locator(".model-picker-btn");
  const effortBtn = chat.locator(".effort-picker-btn");
  await expect(modelBtn).toHaveText("Codex · GPT-6.2-Astra");
  await expect(effortBtn).toHaveText("Ultra effort");

  // GPT-6.2-Astra supports Ultra effort.
  await effortBtn.click();
  const effortMenu = chat.locator(".effort-menu");
  await expect(effortMenu).toBeVisible();
  await expect(effortMenu.locator(".model-opt-label")).toHaveText(["Low", "Medium", "High", "Extra high", "Max", "Ultra"]);
  const ultraOpt = effortMenu.getByRole("menuitem", { name: "Ultra", exact: true });
  await expect(ultraOpt).toHaveAttribute("aria-current", "true");
  await expect(ultraOpt.locator(".model-opt-check")).toHaveText("✓");
  await page.keyboard.press("Escape");
  await expect(effortMenu).toHaveCount(0);

  // Switch to GPT-6-Luna, whose effort options stop at Max.
  await modelBtn.click();
  await chat.locator(".model-menu").getByRole("menuitem", { name: /GPT-6-Luna/ }).click();
  await expect(modelBtn).toHaveText("Codex · GPT-6-Luna");
  await expect(effortBtn).toHaveText("Max effort");

  await effortBtn.click();
  await expect(effortMenu).toBeVisible();
  await expect(effortMenu.locator(".model-opt-label")).toHaveText(["Low", "Medium", "High", "Extra high", "Max"]);
  await expect(effortMenu.getByRole("menuitem", { name: "Ultra", exact: true })).toHaveCount(0);
  await expect(effortMenu.getByRole("menuitem", { name: "Max", exact: true })).toHaveAttribute("aria-current", "true");
  await page.keyboard.press("Escape");
  await expect(effortMenu).toHaveCount(0);

  // When Codex is waiting on an approval, chat renders the Open terminal card and disables inputs.
  const statusFile = join(e2e().statusDir, `${codexChatSess}.json`);
  try {
    writeFileSync(statusFile, JSON.stringify({ state: "waiting", at: Date.now() + 5000, sessionId: sid }));
    const card = chat.locator(".prompt-card.other");
    await expect(card).toContainText("This needs the terminal.", { timeout: 5000 });
    await expect(card).toContainText("Waiting for approval in Codex");
    await expect(chat.getByLabel("Message")).toHaveAttribute("placeholder", "Answer the question above first");
    await expect(modelBtn).toBeDisabled();
    await expect(effortBtn).toBeDisabled();
    await card.getByRole("button", { name: "Open terminal" }).click();
    await expect(frontTerm(page).locator(".xterm")).toBeVisible();
    await expect(frontTab(page).locator(".chat:visible")).toHaveCount(0);
  } finally {
    notWaiting(codexChatSess);
  }
});

test("typing / opens the slash command menu with commands and project skills, filters, inserts with Tab/Enter, and sends on second Enter", async ({ page }) => {
  const dir = fixtureDir("chat-slash");
  const skillDir = join(dir, ".claude", "skills", "release-check");
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(
    join(skillDir, "SKILL.md"),
    "---\nname: release-check\ndescription: Verify release readiness before tagging\n---\n# Release check\n",
  );
  fakeClaude(slashSess, dir, [asked("Ready?"), said("Standing by.")]);

  const inputs: string[] = [];
  await page.routeWebSocket(new RegExp(`/sessions/${slashSess}/chat`), (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((msg) => {
      if (typeof msg === "string") {
        try {
          const parsed = JSON.parse(msg);
          if (parsed?.type === "input" && typeof parsed.text === "string") inputs.push(parsed.text);
        } catch {}
      }
      server.send(msg);
    });
    server.onMessage((msg) => ws.send(msg));
  });

  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: slashSess, view: "chat" });

  const chat = frontChat(page);
  await expect(chat.locator(".chat-msg.assistant")).toBeVisible();
  await expect(chat.locator(".chat-hints")).toContainText("/ commands");

  const box = chat.getByLabel("Message");
  await box.click();
  await box.type("/");

  const menu = chat.getByRole("listbox", { name: "Commands" });
  await expect(menu).toBeVisible();
  await expect(menu.locator("h4")).toHaveText(["Commands", "Skills"]);
  await expect(menu.getByRole("option", { name: /\/compact/ })).toBeVisible();
  const skillOpt = menu.getByRole("option", { name: /\/release-check/ });
  await expect(skillOpt).toBeVisible();
  await expect(skillOpt.locator(".chat-slash-tag")).toHaveText("project");
  await expect(chat.locator(".chat-box-row")).toHaveClass(/\bcommand-mode\b/);

  // Filter and pick with Tab: inserts "/compact " with trailing space, does not send, shows description hint.
  await box.type("comp");
  await expect(menu.getByRole("option").first()).toContainText("/compact");
  await box.press("Tab");
  await expect(menu).toHaveCount(0);
  await expect(box).toHaveAttribute("data-value", "/compact ");
  await expect(box).toBeFocused();
  expect(inputs).toHaveLength(0);
  await expect(chat.locator(".chat-hints .chat-hint-cmd")).toContainText("/compact");

  // Pick project skill with Enter: inserts "/release-check " without sending, shows its description, second Enter sends.
  await box.fill("");
  await box.type("/release");
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("option").first()).toContainText("/release-check");
  await box.press("Enter");
  await expect(menu).toHaveCount(0);
  await expect(box).toHaveAttribute("data-value", "/release-check ");
  expect(inputs).toHaveLength(0);
  await expect(chat.locator(".chat-hints .chat-hint-cmd")).toContainText("Verify release readiness before tagging");

  await box.press("Enter");
  await expect(box).toHaveAttribute("data-value", "");
  await expect.poll(() => inputs).toEqual(["/release-check"]);
});

test("typing ! in an empty box enters shell mode, ignores / menu, exits on Esc/Backspace, and sends !cmd", async ({ page }) => {
  const dir = fixtureDir("chat-shell-mode");
  fakeClaude(shellModeSess, dir, [asked("Ready?"), said("Ready.")]);

  const inputs: string[] = [];
  await page.routeWebSocket(new RegExp(`/sessions/${shellModeSess}/chat`), (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((msg) => {
      if (typeof msg === "string") {
        try {
          const parsed = JSON.parse(msg);
          if (parsed?.type === "input" && typeof parsed.text === "string") inputs.push(parsed.text);
        } catch {}
      }
      server.send(msg);
    });
    server.onMessage((msg) => ws.send(msg));
  });

  await page.addInitScript(() => localStorage.removeItem("blimp.sessionViews/localhost"));
  await openApp(page, { dir, session: shellModeSess, view: "chat" });

  const chat = frontChat(page);
  await expect(chat.locator(".chat-msg.assistant")).toBeVisible();
  await expect(chat.locator(".chat-hints")).toContainText("! shell");

  const boxRow = chat.locator(".chat-box-row");
  const box = chat.getByLabel("Message");
  await box.click();

  // "!" inside non-empty text never triggers shell mode.
  await box.type("hello!");
  await expect(boxRow).not.toHaveClass(/\bshell-mode\b/);
  await box.fill("");

  // Typing "!" in an empty box enters shell mode with Shell badge and Run button.
  await box.type("!");
  await expect(boxRow).toHaveClass(/\bshell-mode\b/);
  await expect(boxRow.locator(".chat-mode-badge.shell")).toContainText("Shell");
  const runBtn = chat.getByRole("button", { name: "Run command" });
  await expect(runBtn).toBeVisible();
  await expect(runBtn).toHaveText("Run");
  await expect(box).toHaveAttribute("data-value", "");
  await expect(box).toHaveAttribute("placeholder", "Run a shell command…");

  // Typing a path with "/" in shell mode never opens the slash command menu.
  await box.type("ls /tmp");
  await expect(chat.getByRole("listbox", { name: "Commands" })).toHaveCount(0);

  // Escape exits shell mode cleanly.
  await box.press("Escape");
  await expect(boxRow).not.toHaveClass(/\bshell-mode\b/);
  await expect(boxRow.locator(".chat-mode-badge.shell")).toHaveCount(0);

  // Backspace at caret 0 also exits shell mode cleanly.
  await box.fill("");
  await box.type("!");
  await expect(boxRow).toHaveClass(/\bshell-mode\b/);
  await box.press("Backspace");
  await expect(boxRow).not.toHaveClass(/\bshell-mode\b/);

  // Submitting in shell mode sends "!echo hi" over the chat socket and exits shell mode.
  await box.type("!");
  await expect(boxRow).toHaveClass(/\bshell-mode\b/);
  await box.type("echo hi");
  await box.press("Enter");
  await expect(box).toHaveAttribute("data-value", "");
  await expect(boxRow).not.toHaveClass(/\bshell-mode\b/);
  await expect.poll(() => inputs).toEqual(["!echo hi"]);
});

test("draft advice ignores stale results and the current model, and only switches on click", async ({ page }) => {
  const dir = fixtureDir("auto-model");
  const name = `blimpe2e-advice-${process.pid}`;
  const reply = said("Done.");
  fakeClaude(name, dir, [
    { ...asked("Hello"), timestamp: new Date(Date.now() - 20_000).toISOString() },
    { ...reply, timestamp: new Date(Date.now() - 19_000).toISOString(),
      message: { ...reply.message, model: "claude-opus-5-5", usage: {input_tokens: 100, output_tokens: 50} } },
  ]);
  const calls: string[] = [];
  const switches: { kind: string; model: string }[] = [];
  const delayed = Promise.withResolvers<void>();
  try {
    await page.route(/\/models\/advice\?/, async route => {
      const url = new URL(route.request().url());
      calls.push(url.search);
      const job = url.searchParams.get("job");
      if (job === "plan") await delayed.promise;
      const model = job === "build" ? "opus" : "sonnet";
      await route.fulfill({ json: { choices: [{ kind: "claude", model, label: model === "opus" ? "Opus" : "Sonnet" }],
        reason: "Local evaluations favor this model for this job." } });
    });
    await page.route(`**/sessions/${name}/switch`, async route => {
      switches.push(route.request().postDataJSON());
      await route.fulfill({ status: 202, json: { state: "swapping", targetKind: "claude", targetModel: "sonnet" } });
    });
    await openApp(page, { dir, session: name, view: "chat" });
    const chat = frontChat(page);
    const draft = chat.getByRole("textbox", {name: "Message", exact: true});
    const hint = chat.locator(".model-advice");
    await expect(chat.locator(".model-picker-btn")).toHaveText("Claude · Opus");
    await draft.fill("Plan a private release");
    await expect.poll(() => calls.length).toBe(1);
    await draft.fill("Build a private dashboard");
    await expect.poll(() => calls.length).toBe(2);
    delayed.resolve();
    await page.waitForTimeout(600);
    await expect(hint).toHaveCount(0);
    await draft.fill("Review this diff for regressions");
    const use = hint.getByRole("button", { name: "Switch to Sonnet" });
    await expect(use).toBeVisible();
    expect(calls).toEqual(["?job=plan&writer=", "?job=build&writer=", "?job=review&writer=opus"]);
    expect(switches).toHaveLength(0);
    await use.click();
    await expect.poll(() => switches.length).toBe(1);
    expect(switches[0]).toMatchObject({kind: "claude", model: "sonnet"});
    await expect(draft).toHaveText("Review this diff for regressions");
  } finally {
    delayed.resolve();
    killSession(name);
  }
});

test("one review suggestion uses the latest request and never posts on detection", async ({ page }) => {
  const dir = fixtureDir("review-suggestion");
  const name = `blimpe2e-review-${process.pid}`;
  writeFileSync(join(dir, "ChannelPicker.tsx"), "local contents");
  fakeClaude(name, dir, [
    { ...asked("Hello"), timestamp: new Date(Date.now() - 20_000).toISOString() },
    { ...said("Done"), timestamp: new Date(Date.now() - 19_000).toISOString() },
  ]);
  const plan = Promise.withResolvers<void>();
  const sending = Promise.withResolvers<void>();
  const requests: string[] = [];
  const posts: unknown[] = [];
  const pair = { id: "first", writer: "Astra", reviewer: "Opus" };
  const target = { root: dir, base: "abcd1234" };
  try {
    await page.route(/\/specs\//, async route => {
      const req = route.request();
      if (req.method() === "POST") {
        posts.push(req.postDataJSON());
        await sending.promise;
        return route.fulfill({ status: 409, json: { error: "The project changed." } });
      }
      if (req.url().endsWith("/choices")) {
        requests.push("draft");
        await plan.promise;
        return route.fulfill({ json: [{ ...pair, writer: "Sonnet" }] });
      }
      if (req.url().endsWith("/build")) {
        requests.push("build");
        return route.fulfill({ json: { target, choices: [pair, { ...pair, id: "second", writer: "Sonnet" }] } });
      }
      return route.fulfill({ json: [] });
    });
    await openApp(page, { dir, session: name, view: "chat" });
    const chat = frontChat(page);
    const draft = chat.getByRole("textbox", { name: "Message", exact: true });
    const offer = chat.locator(".spec-suggestion");
    const start = offer.getByRole("button", { name: "Run with review" });
    await draft.fill("Plan the release");
    await expect.poll(() => requests).toEqual(["draft"]);
    await draft.fill("Fix the channel picker");
    await expect(start).toBeVisible();
    plan.resolve();
    const brief = "Fix the channel picker and add tests";
    await draft.fill(brief);
    await expect(offer).toContainText("+ChannelPicker.test.tsx");
    await expect(offer).toContainText("Astra");
    await expect(chat.locator(".chat-box .spec-suggestion, .model-advice")).toHaveCount(0);
    expect(requests).toEqual(["draft", "build"]);
    expect(posts).toEqual([]);
    await start.click();
    await expect(chat.locator(".chat-send")).toBeDisabled();
    await expect.poll(() => posts).toEqual([{
      id: expect.any(String), pair: pair.id, brief, build: { ...target, paths: ["ChannelPicker.tsx", "+ChannelPicker.test.tsx"] },
    }]);
    sending.resolve();
    await expect(chat.getByRole("alert")).toContainText("The project changed.");
    await expect(draft).toHaveText(brief);
    await expect(chat.locator(".chat-send")).toBeEnabled();
    expect(posts).toHaveLength(1);
  } finally {
    plan.resolve();
    sending.resolve();
    killSession(name);
  }
});
