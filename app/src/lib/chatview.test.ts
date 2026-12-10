import { expect, test } from "bun:test";
import { hasSwitch, pick, pickedKey, prune, readPicked, viewFor, whyNoChat } from "./chatview";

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
  expect([claude, codex, agy, shell].map(hasSwitch)).toEqual([true, true, true, false]);
});

test("why chat is off", () => {
  expect(whyNoChat(claude)).toBeNull();
  expect(whyNoChat(codex)).toBe("Chat isn't available for Codex yet");
  expect(whyNoChat(agy)).toBe("Chat isn't available for Antigravity yet");
  expect(whyNoChat({ kind: "claude", harness: "claude" })).toBe("Update the server to use chat");
  expect(whyNoChat(shell)).toBe("Chat isn't available for this kind of session");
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
