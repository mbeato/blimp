import { expect, test } from "bun:test";
import type { ChatMessage, DiffPreview, ToolMessage } from "./chat";
import { rows } from "./chatrows";
import { chatModelName, codeLabel, dayLabel, effortLabel, exactSessionName, findSessionNames, formatDuration, hasTrailingStandaloneCaret, modelSwatch, newMessages, sameDay, stepsWords, turnMeta } from "./chatdoc";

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

test("findSessionNames consumes optional leading ^ while preserving session name and word boundaries", () => {
  expect(findSessionNames("see ^blimp-1 and blimp-2", ["blimp-1", "blimp-2"])).toEqual([
    { start: 4, end: 12, name: "blimp-1" },
    { start: 17, end: 24, name: "blimp-2" },
  ]);
  expect(names("^atlas-web and ^atlas", ["atlas", "atlas-web"])).toEqual([
    ["^atlas-web", "atlas-web"],
    ["^atlas", "atlas"],
  ]);
  expect(names("(^blimp-1), then ^blimp-1.", ["blimp-1"])).toEqual([
    ["^blimp-1", "blimp-1"],
    ["^blimp-1", "blimp-1"],
  ]);
  expect(names("foo^blimp-1 and ^blimp-1.ts and ^blimp-1-extra", ["blimp-1"])).toEqual([]);
});

test("exactSessionName matches exact ^session, session, padded whitespace, and archived UUIDs while rejecting commands and multiples", () => {
  const uuid = "11111111-1111-1111-1111-111111111111";
  const list = ["blimp-235356", "blimp-1", uuid];
  expect(exactSessionName("^blimp-235356", list)).toEqual({ name: "blimp-235356", hadCaret: true });
  expect(exactSessionName("blimp-235356", list)).toEqual({ name: "blimp-235356", hadCaret: false });
  expect(exactSessionName("  ^blimp-235356 \n", list)).toEqual({ name: "blimp-235356", hadCaret: true });
  expect(exactSessionName("  blimp-235356  ", list)).toEqual({ name: "blimp-235356", hadCaret: false });
  expect(exactSessionName(`^${uuid}`, list)).toEqual({ name: uuid, hadCaret: true });
  expect(exactSessionName(uuid, list)).toEqual({ name: uuid, hadCaret: false });
  expect(exactSessionName('blimpd send blimp-235356 "hi"', list)).toBeNull();
  expect(exactSessionName("blimp-235356 blimp-1", list)).toBeNull();
  expect(exactSessionName("^^blimp-235356", list)).toBeNull();
  expect(exactSessionName("   ", list)).toBeNull();
  expect(exactSessionName("^unknown-1", list)).toBeNull();
});

test("hasTrailingStandaloneCaret detects standalone trailing ^ without matching wordish or dot prefixes", () => {
  expect(hasTrailingStandaloneCaret("^")).toBe(true);
  expect(hasTrailingStandaloneCaret("see ^")).toBe(true);
  expect(hasTrailingStandaloneCaret("(^")).toBe(true);
  expect(hasTrailingStandaloneCaret("check\n^")).toBe(true);
  expect(hasTrailingStandaloneCaret("foo^")).toBe(false);
  expect(hasTrailingStandaloneCaret("1^")).toBe(false);
  expect(hasTrailingStandaloneCaret("a_^")).toBe(false);
  expect(hasTrailingStandaloneCaret("a-^")).toBe(false);
  expect(hasTrailingStandaloneCaret("a/^")).toBe(false);
  expect(hasTrailingStandaloneCaret("a.^")).toBe(false);
  expect(hasTrailingStandaloneCaret("see ^foo")).toBe(false);
  expect(hasTrailingStandaloneCaret("")).toBe(false);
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

test("formatDuration formats sub-second, seconds, minutes, and hours cleanly", () => {
  expect(formatDuration(0)).toBe("0.1s");
  expect(formatDuration(80)).toBe("0.1s");
  expect(formatDuration(400)).toBe("0.4s");
  expect(formatDuration(1000)).toBe("1s");
  expect(formatDuration(34_000)).toBe("34s");
  expect(formatDuration(59_500)).toBe("1m");
  expect(formatDuration(62_000)).toBe("1m 02s");
  expect(formatDuration(134_000)).toBe("2m 14s");
  expect(formatDuration(180_000)).toBe("3m");
  expect(formatDuration(3_600_000)).toBe("1h 00m");
  expect(formatDuration(3_900_000)).toBe("1h 05m");
});

test("chatModelName and modelSwatch format Claude, GPT, Gemini, and GLM ids", () => {
  expect(chatModelName("claude-fable-5-2")).toBe("Fable 5.2");
  expect(chatModelName("claude-opus-5-5-20260501[1m]")).toBe("Opus 5.5");
  expect(chatModelName("gpt-6-astra")).toBe("GPT-6 Astra");
  expect(chatModelName("gemini-4-neon")).toBe("Gemini 4 Neon");
  expect(chatModelName("gemini-4-hydrogen")).toBe("Gemini 4 Hydrogen");
  expect(chatModelName("gemini-4-carbon")).toBe("Gemini 4 Carbon");
  expect(chatModelName("gemini-4-neon-high")).toBe("Gemini 4 Neon");
  expect(chatModelName("GLM-5.4")).toBe("GLM-5.4");

  expect(modelSwatch("claude-fable-5-2")).toBe("claude");
  expect(modelSwatch("GLM-5.4")).toBe("glm");
  expect(modelSwatch("gpt-6-astra")).toBe("codex");
  expect(modelSwatch("gemini-4-neon")).toBe("agy");
  expect(modelSwatch("custom-model")).toBe("other");
});

test("effortLabel maps known levels and capitalizes unknown ones", () => {
  expect(effortLabel(undefined)).toBeUndefined();
  expect(effortLabel("")).toBeUndefined();
  expect(effortLabel("low")).toBe("Low effort");
  expect(effortLabel("medium")).toBe("Medium effort");
  expect(effortLabel("high")).toBe("High effort");
  expect(effortLabel("xhigh")).toBe("Extra high effort");
  expect(effortLabel("max")).toBe("Max effort");
  expect(effortLabel("ultra")).toBe("Ultra effort");
  expect(effortLabel("persistent")).toBe("Persistent effort");
  expect(effortLabel("turbo")).toBe("Turbo effort");
});

test("turnMeta aggregates changed files per turn, computes footer with duration fallback, and hides active turn", () => {
  const diff1: DiffPreview = { file: "src/a.ts", path: "/p/src/a.ts", added: 3, removed: 1, lines: ["+a", "-b"] };
  const diff2: DiffPreview = { file: "src/a.ts", path: "/p/src/a.ts", added: 2, removed: 0, lines: ["+c"] };
  const diffErr: DiffPreview = { file: "src/bad.ts", path: "/p/src/bad.ts", added: 1, removed: 0, lines: ["+x"] };
  const edit1: ToolMessage = { id: "t1", at: 2000, doneAt: 2500, role: "tool", name: "Edit", summary: "Edited src/a.ts", input: "", output: "ok", diff: diff1 };
  const edit2: ToolMessage = { id: "t2", at: 3000, doneAt: 3400, role: "tool", name: "Edit", summary: "Edited src/a.ts", input: "", output: "ok", diff: diff2 };
  const editFail: ToolMessage = { id: "t3", at: 3500, doneAt: 3600, role: "tool", name: "Edit", summary: "Edited src/bad.ts", input: "", output: "fail", error: true, diff: diffErr };

  const messages: ChatMessage[] = [
    { id: "u1", at: 1000, role: "user", text: "Fix it" },
    edit1,
    edit2,
    editFail,
    { id: "a1", at: 5000, role: "assistant", text: "Done.", model: "GLM-5.4", durationMs: 134_000 },
    { id: "u2", at: 10_000, role: "user", text: "Check again" },
    { id: "a2", at: 16_000, role: "assistant", text: "Checked.", model: "claude-fable-5-2" },
  ];
  const list = rows(messages);

  // Completed session: both turns get turnEnds, and turn 2 gets a model change divider.
  const doneMeta = turnMeta(messages, list, false);
  expect(doneMeta.turnEnds.get("a1")).toEqual({
    afterRowId: "a1",
    files: [{ file: "src/a.ts", path: "/p/src/a.ts", added: 5, removed: 1, diffs: [diff1, diff2] }],
    footer: { model: "GLM-5.4", swatch: "glm", durationMs: 134_000, steps: 3 },
  });
  expect(doneMeta.turnEnds.get("a2")).toEqual({
    afterRowId: "a2",
    files: [],
    footer: { model: "Fable 5.2", swatch: "claude", durationMs: 6000, steps: 0 },
  });
  expect(doneMeta.modelChanges.get("u2")).toEqual({
    beforeRowId: "u2",
    from: "GLM-5.4",
    to: "Fable 5.2",
    swatch: "claude",
  });

  // Active turn while working: turn 1 still gets turnEnds, active turn 2 does NOT.
  const workingMeta = turnMeta(messages, list, true);
  expect(workingMeta.turnEnds.get("a1")).toBeDefined();
  expect(workingMeta.turnEnds.get("a2")).toBeUndefined();
});

test("turnMeta suppresses model change when normalized names match and omits empty footer", () => {
  const messages: ChatMessage[] = [
    { id: "u1", at: 1000, role: "user", text: "hi" },
    { id: "a1", at: 1000, role: "assistant", text: "hello" },
    { id: "u2", at: 2000, role: "user", text: "next" },
    { id: "a2", at: 3000, role: "assistant", text: "ok", model: "claude-opus-5-5" },
    { id: "u3", at: 4000, role: "user", text: "more" },
    { id: "a3", at: 5000, role: "assistant", text: "still ok", model: "claude-opus-5-5-20260501[1m]" },
  ];
  const meta = turnMeta(messages, rows(messages), false);
  expect(meta.turnEnds.get("a1")).toBeUndefined();
  expect(meta.modelChanges.size).toBe(0);
});

test("turnMeta suppresses duplicate auto ModelChangeRow right after an explicit switch notice", () => {
  const msgs: ChatMessage[] = [
    { id: "u1", at: 1000, role: "user", text: "first" },
    { id: "a1", at: 2000, role: "assistant", text: "from opus", model: "claude-opus-5-5" },
    { id: "seg-0-switch", at: 2500, role: "notice", kind: "switch", text: "Switched to AGY · Neon", file: "notes/2026-12-11/HANDOFF-a.md" },
    { id: "u2", at: 3000, role: "user", text: "second" },
    { id: "a2", at: 4000, role: "assistant", text: "from neon", model: "gemini-4-neon" },
    { id: "sw-4500", at: 4500, role: "notice", kind: "switch", text: "Switched to AGY · Hydrogen", inPlace: true },
    { id: "u3", at: 5000, role: "user", text: "third" },
    { id: "a3", at: 6000, role: "assistant", text: "from hydrogen", model: "gemini-4-hydrogen" },
    { id: "u4", at: 7000, role: "user", text: "fourth" },
    { id: "a4", at: 8000, role: "assistant", text: "quiet switch", model: "gemini-4-carbon" },
  ];
  const list = rows(msgs);
  const meta = turnMeta(msgs, list, false);
  expect(meta.modelChanges.size).toBe(1);
  expect(meta.modelChanges.get("u4")).toEqual({
    beforeRowId: "u4",
    from: "Gemini 4 Hydrogen",
    to: "Gemini 4 Carbon",
    swatch: "agy",
  });
  expect(meta.turnEnds.get("a1")?.footer?.model).toBe("Opus 5.5");
  expect(meta.turnEnds.get("a2")?.footer?.model).toBe("Gemini 4 Neon");
});
