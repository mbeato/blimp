import { expect, test } from "bun:test";
import type { ChatMessage } from "./chat";
import { codeLabel, dayLabel, findSessionNames, newMessages, sameDay, stepsWords } from "./chatdoc";

const names = (text: string, list: string[]) => findSessionNames(text, list).map((m) => [text.slice(m.start, m.end), m.name]);

test("a session's name is found at the start and at the end of a sentence", () => {
  expect(names("atlas-web is working on it", ["atlas-web"])).toEqual([["atlas-web", "atlas-web"]]);
  expect(names("That one is atlas-web", ["atlas-web"])).toEqual([["atlas-web", "atlas-web"]]);
});

test("punctuation around a name doesn't stop it matching", () => {
  expect(names("Ask atlas-web.", ["atlas-web"])).toEqual([["atlas-web", "atlas-web"]]);
  expect(names("(atlas-web), then", ["atlas-web"])).toEqual([["atlas-web", "atlas-web"]]);
  expect(names("atlas-web's fix", ["atlas-web"])).toEqual([["atlas-web", "atlas-web"]]);
  expect(names('"atlas-web"?', ["atlas-web"])).toEqual([["atlas-web", "atlas-web"]]);
});

test("only whole words match: not inside a longer word, a path, a file name or a longer dashed name", () => {
  expect(names("atlas-webby and xatlas-web", ["atlas-web"])).toEqual([]);
  expect(names("see atlas-web-2 and atlas-web_old", ["atlas-web"])).toEqual([]);
  expect(names("the atlas-web/src folder, ~/atlas-web and atlas-web.ts", ["atlas-web"])).toEqual([]);
});

test("of two sessions where one name is the start of the other, each matches only itself", () => {
  const list = ["atlas", "atlas-web"];
  expect(names("atlas-web and atlas", list)).toEqual([
    ["atlas-web", "atlas-web"],
    ["atlas", "atlas"],
  ]);
  expect(names("atlas-webby", list)).toEqual([]);
});

test("a name with a dash, case and all, and names shorter than 4 characters never match", () => {
  expect(names("blimp-chat-2 is done", ["blimp-chat-2"])).toEqual([["blimp-chat-2", "blimp-chat-2"]]);
  expect(names("Atlas-Web", ["atlas-web"])).toEqual([]);
  expect(names("the api is up", ["api"])).toEqual([]);
});

test("a name with characters a regular expression would read is matched as plain text", () => {
  expect(names("a.b+c done, axb+c not", ["a.b+c"])).toEqual([["a.b+c", "a.b+c"]]);
});

test("no names, no matches", () => {
  expect(findSessionNames("anything", [])).toEqual([]);
});

const tool = (name: string, error = false) => ({ id: name, at: 1, role: "tool", name, summary: name, input: "", output: "", ...(error && { error }) }) as Extract<ChatMessage, { role: "tool" }>;

test("a run of steps says what they did, in plain words", () => {
  expect(stepsWords([tool("Read"), tool("Read"), tool("Edit"), tool("Bash"), tool("Bash"), tool("Bash")])).toBe("Read 2 files, edited 1, ran 3 commands");
  expect(stepsWords([tool("Bash"), tool("Read")])).toBe("Ran 1 command, read 1 file");
  expect(stepsWords([tool("Grep"), tool("Glob"), tool("Write"), tool("MultiEdit")])).toBe("Searched 2 times, edited 2");
  expect(stepsWords([tool("Agent"), tool("Task"), tool("mcp__x__y")])).toBe("Ran 2 agents, 1 other step");
  expect(stepsWords([tool("WebFetch"), tool("WebSearch")])).toBe("2 other steps");
});

test("a code block's language as its label", () => {
  expect(codeLabel("language-ts")).toBe("TypeScript");
  expect(codeLabel("language-sh")).toBe("Shell");
  expect(codeLabel("hljs language-rust")).toBe("rust");
  expect(codeLabel("")).toBe("");
});

test("the messages that came after a count, tool calls left out", () => {
  const list: ChatMessage[] = [
    { id: "a", at: 1, role: "user", text: "hi" },
    { id: "b", at: 2, role: "assistant", text: "hello" },
    tool("Bash"),
    { id: "c", at: 3, role: "assistant", text: "done" },
  ];
  expect(newMessages(list, 2)).toBe(1);
  expect(newMessages(list, 4)).toBe(0);
  // A history shorter than when you left (a reset): nothing new to count.
  expect(newMessages(list, 9)).toBe(0);
});

test("day lines: today, yesterday, else the date", () => {
  const now = new Date(2026, 11, 10, 9, 30).getTime();
  expect(dayLabel(new Date(2026, 11, 10, 0, 5).getTime(), now)).toBe("Today");
  expect(dayLabel(new Date(2026, 11, 9, 23, 59).getTime(), now)).toBe("Yesterday");
  expect(dayLabel(new Date(2026, 11, 8, 12).getTime(), now)).toBe(new Date(2026, 11, 8).toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long" }));
  expect(dayLabel(new Date(2025, 11, 8, 12).getTime(), now)).toBe(new Date(2025, 11, 8).toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long", year: "numeric" }));
  expect(sameDay(new Date(2026, 11, 10, 0, 1).getTime(), new Date(2026, 11, 10, 23, 59).getTime())).toBe(true);
  expect(sameDay(new Date(2026, 11, 10, 0, 1).getTime(), new Date(2026, 11, 9, 23, 59).getTime())).toBe(false);
});
