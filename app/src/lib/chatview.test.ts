import { expect, test } from "bun:test";
import { agentName, chatPrompt, hasSwitch, isQueued, pick, pickedKey, prune, readPicked, viewFor, whyNoChat } from "./chatview";

const claude = { name: "a", kind: "claude", harness: "claude" as const, chat: true as const };
const codex = { name: "b", kind: "codex", harness: "codex" as const };
const agy = { name: "c", kind: "antigravity", harness: "antigravity" as const };
const shell = { name: "d", kind: "shell", harness: "shell" as const };

test("a session without chat is always the terminal", () => {
  expect(viewFor(codex, "chat", { b: "chat" })).toBe("terminal");
});

test("the choice made for a session beats the setting", () => {
  expect(viewFor(claude, "chat", {})).toBe("chat");
  expect(viewFor(claude, "terminal", {})).toBe("terminal");
  expect(viewFor(claude, "chat", { a: "terminal" })).toBe("terminal");
  expect(viewFor(claude, "terminal", { a: "chat" })).toBe("chat");
});

test("agents get the switch, a shell doesn't", () => {
  expect([claude, codex, agy, shell, { kind: "codex-login", harness: "codex" as const }].map(hasSwitch)).toEqual([true, true, true, false, false]);
});

test("why chat is off", () => {
  expect(whyNoChat(claude)).toBeNull();
  expect(whyNoChat({ ...codex, chat: true })).toBeNull();
  // blimpd sets chat on every Claude, Antigravity, and Codex session: one without it is an older blimpd.
  expect(whyNoChat(codex)).toBe("Update the server to use chat");
  expect(whyNoChat({ kind: "codex-login", harness: "codex" })).toBe("Chat isn't available for this kind of session");
  expect(whyNoChat({ ...agy, chat: true })).toBeNull();
  expect(whyNoChat(agy)).toBe("Update the server to use chat");
  expect(whyNoChat({ kind: "claude", harness: "claude" })).toBe("Update the server to use chat");
  expect(whyNoChat(shell)).toBe("Chat isn't available for this kind of session");
});

test("the agent a chat is with, by name", () => {
  expect(agentName(claude)).toBe("Claude");
  expect(agentName({ kind: "claude-glm", harness: "glm" })).toBe("Claude");
  expect(agentName(agy)).toBe("Antigravity");
  expect(agentName(codex)).toBe("Codex");
});

test("the chat's card: the session's prompt, or the terminal card for an Antigravity or Codex session that waits", () => {
  const prompt = { kind: "permission", at: 5, answerable: true };
  expect(chatPrompt({ ...claude, state: "waiting", prompt })).toBe(prompt);
  expect(chatPrompt({ ...claude, state: "waiting" })).toBeUndefined();
  expect(chatPrompt({ ...agy, state: "working" })).toBeUndefined();
  const note = { status: "question" as const, text: "Wants to run a command", at: 7 };
  expect(chatPrompt({ ...agy, state: "waiting", stateSince: 6, note })).toEqual({ kind: "other", answerable: false, at: 7, summary: "Wants to run a command" });
  // Waiting with no note (an older blimpd, or a hook that said so): the card, with no words of its own.
  expect(chatPrompt({ ...agy, state: "waiting", stateSince: 6 })).toEqual({ kind: "other", answerable: false, at: 6 });
  expect(chatPrompt({ ...codex, state: "working" })).toBeUndefined();
  expect(chatPrompt({ ...codex, state: "waiting", stateSince: 8 })).toEqual({
    kind: "other",
    answerable: false,
    at: 8,
    summary: "Waiting for approval in Codex",
  });
  expect(chatPrompt({ ...codex, state: "waiting", stateSince: 8, prompt })).toBe(prompt);
  expect(chatPrompt({ kind: "codex-login", harness: "codex", state: "waiting", stateSince: 8 })).toBeUndefined();
});

test("the remembered choices: read, set, and forget ended sessions", () => {
  expect(readPicked(null)).toEqual({});
  expect(readPicked("not json")).toEqual({});
  expect(readPicked('{"a":"chat","b":"sideways","c":3}')).toEqual({ a: "chat" });
  expect(pick({ a: "chat" }, "b", "terminal")).toEqual({ a: "chat", b: "terminal" });
  expect(prune({ a: "chat", b: "terminal" }, ["b"])).toEqual({ b: "terminal" });
});

test("each server keeps its own picks, under a key of its own", () => {
  expect(pickedKey("localhost")).toBe("blimp.sessionViews/localhost");
  expect(pickedKey("max@box:2222")).toBe("blimp.sessionViews/max@box:2222");
  expect(pickedKey("box")).not.toBe(pickedKey("max@box"));
});

test("a sent message is the queued one: the same text, or agy's first line and \"...\" for one of several lines", () => {
  expect(isQueued("Also  say how long", ["Also say how long"])).toBe(true);
  expect(isQueued("Second queued, line one\nand its line two.", ["First queued line.", "Second queued, line one..."])).toBe(true);
  expect(isQueued("Second queued, line one\nand its line two.", ["Second queued, line one"])).toBe(false);
  // A one-line message that ends with dots isn't matched by its start.
  expect(isQueued("Wait for it", ["Wait..."])).toBe(false);
  expect(isQueued("Something else", ["Also say how long"])).toBe(false);
});
