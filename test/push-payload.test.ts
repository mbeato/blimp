// What a notification says (src/push/payload.ts), for each row of the spec's table.

import { expect, test } from "bun:test";
import { workspaceHash } from "../src/coordinator";
import { answerKeys, choiceLabel, promptFromHook, withScreenOptions } from "../src/prompt";
import { botPostPushPayload, botPostThreadId, PERMISSION_CATEGORY, plainText, pushPayload, type Shown } from "../src/push/payload";
import type { PushEvent } from "../src/push/rule";
import type { BotPost } from "../src/schedules";

const base = { name: "blimp-1", kind: "claude", state: "waiting", stateSince: 5, title: "Fix the drawer", dir: "/home/m/blimp" } as const;
const ask: PushEvent = { kind: "ask", session: "blimp-1", key: 5 };
const finish: PushEvent = { kind: "finish", session: "blimp-1", key: 9 };
const permission = (options: string[], extra: object = {}) =>
  ({ ...base, prompt: { kind: "permission", tool: "Bash", summary: "Run bun test", options, keys: options.map((_, i) => String(i + 1)), answerable: true, at: 5, ...extra } }) as Shown;

test("a permission: its summary, and Yes and No as the first option and the last, with the wait's at", () => {
  expect(pushPayload(permission(["Yes", "Yes, and don't ask again for bun test", "No"]), ask)).toEqual({
    aps: { alert: { title: "Fix the drawer is waiting", body: "Run bun test" }, sound: "default", "thread-id": "blimp-1", category: PERMISSION_CATEGORY },
    session: "blimp-1",
    kind: "ask",
    at: 5,
    yes: { pick: 0, label: "Yes" },
    no: { pick: 2, label: "No" },
  });
});

test("a plan has no buttons: the app only offers Review plan, so a tap opens the chat", () => {
  const p = pushPayload(permission(["Yes, and auto-accept edits", "Yes, and manually approve edits", "No, keep planning"], { tool: "ExitPlanMode" }), ask);
  expect((p.aps as any).category).toBeUndefined();
  expect(p.yes).toBeUndefined();
  expect(p.no).toBeUndefined();
  expect(p.at).toBeUndefined();
  expect((p.aps as any).alert.title).toBe("Fix the drawer is waiting");
});

test("a risky command has no buttons: the app asks again before it allows one", () => {
  const p = pushPayload(permission(["Yes", "No"], { risky: true }), ask);
  expect((p.aps as any).category).toBeUndefined();
  expect(p.yes).toBeUndefined();
  expect(p.no).toBeUndefined();
  expect(p.at).toBeUndefined();
  expect((p.aps as any).alert.body).toBe("Run bun test");
});

test("No is the last option that starts with No, as the app's Deny picks it; else the last option", () => {
  const a = pushPayload(permission(["Yes", "No, and tell Claude what to do differently", "Always allow this"]), ask);
  expect(a.no).toEqual({ pick: 1, label: "No, and tell Claude what to do differently" });
  const b = pushPayload(permission(["Yes", "Allow once", "Cancel"]), ask);
  expect(b.no).toEqual({ pick: 2, label: "Cancel" });
});

test("a title holding a secret comes out without it", () => {
  const s = { ...permission(["Yes", "No"]), title: "deploy with GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123" } as Shown;
  expect(JSON.stringify(pushPayload(s, ask))).not.toContain("ghp_");
  expect(JSON.stringify(pushPayload({ ...s, state: "done" } as Shown, finish, "ok"))).not.toContain("ghp_");
});

// What the notification sends is what blimpd accepts (src/prompt.ts): the picks, the labels and the keys agree.
test("Yes and No answer the same way on the hook's prompt and on the screen's", () => {
  const hook = promptFromHook({ hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: { command: "bun test" }, cwd: "/w" })!;
  const screen = "Do you want to proceed?\n\u276f 1. Yes\n  2. Yes, and don't ask again for bun test commands in /w\n  3. No, and tell Claude what to do differently (esc)";
  for (const prompt of [hook, withScreenOptions(hook, screen)]) {
    const p = pushPayload({ ...base, prompt: { ...prompt, at: 5 } } as Shown, ask) as any;
    expect(choiceLabel(prompt, p.yes.pick)).toBe(p.yes.label);
    expect(choiceLabel(prompt, p.no.pick)).toBe(p.no.label);
    expect(answerKeys(prompt, p.yes.pick)).toBe("1");
    expect(answerKeys(prompt, p.no.pick)).toMatch(/^[1-9]$|^\x1b$/);
  }
});

test("the sign-in tool's permission says which site, with Yes and No", () => {
  const prompt = promptFromHook({ hook_event_name: "PermissionRequest", tool_name: "mcp__signin__fill_login", tool_input: { site: "github" }, cwd: "/w" })!;
  const p = pushPayload({ ...base, prompt: { ...prompt, at: 5 } } as Shown, ask) as any;
  expect(p.aps.alert).toEqual({ title: "Fix the drawer is waiting", body: "Sign in to github" });
  expect(p.aps.category).toBe(PERMISSION_CATEGORY);
});

test("a question: its first question, no buttons", () => {
  const s = { ...base, prompt: { kind: "question", questions: [{ question: "Which one?", multiSelect: false, options: [{ label: "A" }] }], answerable: true, at: 5 } } as Shown;
  expect(pushPayload(s, ask)).toEqual({ aps: { alert: { title: "Fix the drawer is waiting", body: "Which one?" }, sound: "default", "thread-id": "blimp-1" }, session: "blimp-1", kind: "ask" });
});

test("another wait (Codex, folder trust): the folder's name", () => {
  expect((pushPayload(base as Shown, ask).aps as any).alert).toEqual({ title: "Fix the drawer is waiting", body: "blimp" });
  const trust = { ...base, prompt: { kind: "trust", folder: "/home/m/blimp", options: ["Yes, I trust this folder", "No, exit"], answerable: true, at: 5 } } as Shown;
  const p = pushPayload(trust, ask);
  expect((p.aps as any).alert.body).toBe("blimp");
  expect(p.yes).toBeUndefined();
});

test("a finish: Claude's last reply as plain text, at most 150 characters, with no secrets", () => {
  const done = { ...base, state: "done" } as Shown;
  expect(pushPayload(done, finish, "## Done\n\n**Shipped** it")).toEqual({
    aps: { alert: { title: "Fix the drawer finished", body: "Done Shipped it" }, sound: "default", "thread-id": "blimp-1" },
    session: "blimp-1",
    kind: "finish",
  });
  const long = (pushPayload(done, finish, "word ".repeat(100)).aps as any).alert.body;
  expect(Array.from(long).length).toBe(150);
  expect(long.endsWith("…")).toBe(true);
  expect((pushPayload(done, finish, "Set GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123 and go").aps as any).alert.body).not.toContain("ghp_");
  expect((pushPayload(done, finish).aps as any).alert.body).toBe("blimp");
});

test("Markdown's marks come out; words with underscores stay", () => {
  expect(plainText("## Done\n\n**Shipped** v0.3.8: see [the run](https://x). Use `bun test` and keep snake_case_names.\n\n- one\n- two\n```ts\nconst a = 1\n```")).toBe(
    "Done Shipped v0.3.8: see the run. Use bun test and keep snake_case_names. one two const a = 1",
  );
});

test("coordinator pushPayload formats #channel coordinator title, workspace · #channel fallback, and data fields", () => {
  const coordName = "coord-0123456789ab-ch_deadbeef";
  const coord = { workspace: "/Users/m/repo", channelId: "ch_deadbeef" };
  const coordAsk: PushEvent = { kind: "ask", session: coordName, key: 5 };
  const coordFinish: PushEvent = { kind: "finish", session: coordName, key: 9 };

  const permShown: Shown = {
    name: coordName,
    kind: "claude",
    state: "waiting",
    stateSince: 5,
    title: coordName,
    dir: "/home/m/.blimp/coordinators/0123456789ab/ch_deadbeef",
    coordinator: coord,
    prompt: {
      kind: "permission",
      tool: "Bash",
      summary: "Run bun test",
      options: ["Yes", "No"],
      keys: ["1", "2"],
      answerable: true,
      at: 5,
    },
  };

  expect(pushPayload(permShown, coordAsk, undefined, "bugs")).toEqual({
    aps: {
      alert: { title: "#bugs coordinator is waiting", body: "Run bun test" },
      sound: "default",
      "thread-id": coordName,
      category: PERMISSION_CATEGORY,
    },
    session: coordName,
    kind: "ask",
    workspace: "/Users/m/repo",
    channelId: "ch_deadbeef",
    at: 5,
    yes: { pick: 0, label: "Yes" },
    no: { pick: 1, label: "No" },
  });

  const fallbackShown: Shown = {
    ...permShown,
    prompt: { kind: "other", answerable: false, at: 5 },
  };
  expect(pushPayload(fallbackShown, coordAsk, undefined, "bugs")).toEqual({
    aps: {
      alert: { title: "#bugs coordinator is waiting", body: "repo · #bugs" },
      sound: "default",
      "thread-id": coordName,
    },
    session: coordName,
    kind: "ask",
    workspace: "/Users/m/repo",
    channelId: "ch_deadbeef",
  });

  const generalShown: Shown = {
    ...fallbackShown,
    name: "coord-0123456789ab-general",
    coordinator: { workspace: "/Users/m/repo", channelId: "general" },
  };
  expect((pushPayload(generalShown, { kind: "ask", session: generalShown.name, key: 5 }).aps as any).alert).toEqual({
    title: "#general coordinator is waiting",
    body: "repo · #general",
  });

  const doneShown: Shown = { ...fallbackShown, state: "done", prompt: undefined };
  expect((pushPayload(doneShown, coordFinish, undefined, "bugs").aps as any).alert).toEqual({
    title: "#bugs coordinator finished",
    body: "repo · #bugs",
  });
  expect((pushPayload(doneShown, coordFinish, "## All clear", "bugs").aps as any).alert).toEqual({
    title: "#bugs coordinator finished",
    body: "All clear",
  });
});

test("botPostThreadId is deterministic, ASCII-only, and <= 64 bytes", () => {
  const tid = botPostThreadId("/Users/m/repo", "ch_deadbeef");
  expect(tid).toBe(`bot-${workspaceHash("/Users/m/repo")}-ch_deadbeef`);
  expect(Buffer.byteLength(tid)).toBeLessThanOrEqual(64);
  expect(/^[\x20-\x7e]+$/.test(tid)).toBe(true);

  const weird = botPostThreadId("/Users/m/repo", `bugs-🔥-${"x".repeat(80)}`);
  expect(Buffer.byteLength(weird)).toBeLessThanOrEqual(64);
  expect(/^[\x20-\x7e]+$/.test(weird)).toBe(true);
});

test("botPostPushPayload formats error and attention posts with redaction, truncation, and APNs metadata", () => {
  const errorPost: BotPost = {
    id: "post_12345678",
    workspace: "/Users/m/repo",
    channelId: "ch_deadbeef",
    jobId: "job_aabbccdd",
    jobName: "Nightly CI with GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123",
    actionKind: "shell",
    status: "error",
    startedAt: 1000,
    endedAt: 2000,
    summary: "## Build failed\n\nUse `Bearer secret12345678`? No: check **logs**",
    unread: true,
  };
  const payload = botPostPushPayload(errorPost, "bugs") as any;
  expect(payload.kind).toBe("bot");
  expect(payload.workspace).toBe("/Users/m/repo");
  expect(payload.channelId).toBe("ch_deadbeef");
  expect(payload.postId).toBe("post_12345678");
  expect(payload.aps.sound).toBe("default");
  expect(payload.aps["thread-id"]).toBe(botPostThreadId("/Users/m/repo", "ch_deadbeef"));
  expect(payload.aps.alert.title).toContain("failed");
  expect(payload.aps.alert.title).not.toContain("ghp_");
  expect(payload.aps.alert.body).toBe("repo · #bugs — Build failed Use Bearer …? No: check logs");
  expect(JSON.stringify(payload)).not.toContain("secret12345678");
  expect(JSON.stringify(payload)).not.toContain("ghp_");

  const attentionPost: BotPost = {
    id: "post_87654321",
    workspace: "/Users/m/repo",
    channelId: "general",
    jobId: "job_11223344",
    jobName: "word ".repeat(30),
    actionKind: "prompt",
    status: "attention",
    startedAt: 1000,
    endedAt: 2000,
    summary: "   ",
    unread: true,
  };
  const att = botPostPushPayload(attentionPost) as any;
  expect(att.aps.alert.title.endsWith(" needs a look")).toBe(true);
  expect(Array.from(att.aps.alert.title.slice(0, -" needs a look".length)).length).toBeLessThanOrEqual(60);
  expect(att.aps.alert.body).toBe("repo · #general");
  expect(att.kind).toBe("bot");
  expect(att.channelId).toBe("general");
  expect(att.postId).toBe("post_87654321");

  const longSummaryPost: BotPost = {
    ...attentionPost,
    summary: "x ".repeat(120),
  };
  const longPayload = botPostPushPayload(longSummaryPost, "bugs") as any;
  const summaryPart = longPayload.aps.alert.body.split(" — ")[1];
  expect(Array.from(summaryPart).length).toBe(140);
  expect(summaryPart.endsWith("…")).toBe(true);
});
