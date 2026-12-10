import { expect, test } from "bun:test";
import type { ChatMessage } from "./chat";
import { nowDoing, rows, runningTool } from "./chatrows";

const user = (id: string, text: string): ChatMessage => ({ id, at: 1, role: "user", text });
const says = (id: string, text: string): ChatMessage => ({ id, at: 2, role: "assistant", text });
// output null: none yet.
const tool = (id: string, summary = "Ran `ls`", output: string | null = "a.txt") =>
  ({ id, at: 3, role: "tool", name: "Bash", summary, input: "ls", ...(output !== null && { output }) }) as Extract<ChatMessage, { role: "tool" }>;

test("without tools every message is its own row", () => {
  const list = [user("a", "hi"), says("b", "hello")];
  expect(rows(list)).toEqual([
    { kind: "message", m: list[0] },
    { kind: "message", m: list[1] },
  ]);
});

test("one tool stays a message row", () => {
  const list = [user("a", "hi"), tool("t1"), says("b", "done")];
  expect(rows(list).map((r) => r.kind)).toEqual(["message", "message", "message"]);
  expect(rows(list)[1]).toEqual({ kind: "message", m: list[1] });
});

test("three tools in a row are one steps row under the first one's id", () => {
  const t = [tool("t1"), tool("t2"), tool("t3")];
  const r = rows([user("a", "hi"), ...t, says("b", "done")]);
  expect(r.map((x) => x.kind)).toEqual(["message", "steps", "message"]);
  expect(r[1]).toEqual({ kind: "steps", id: "t1", tools: t });
});

test("two runs split by Claude's text are two steps rows", () => {
  const r = rows([tool("t1"), tool("t2"), says("b", "now the tests"), tool("t3"), tool("t4")]);
  expect(r.map((x) => (x.kind === "steps" ? x.id : x.m.id))).toEqual(["t1", "b", "t3"]);
  expect(r[2].kind === "steps" && r[2].tools.map((t) => t.id)).toEqual(["t3", "t4"]);
});

test("the running tool is left out of the rows and is what runningTool returns", () => {
  const list = [user("a", "hi"), tool("t1"), tool("t2"), tool("t3", "Ran `bun test`", null)];
  const running = runningTool(list, true);
  expect(running?.id).toBe("t3");
  const r = rows(list, running);
  expect(r.map((x) => (x.kind === "steps" ? x.id : x.m.id))).toEqual(["a", "t1"]);
  expect(r[1].kind === "steps" && r[1].tools.map((t) => t.id)).toEqual(["t1", "t2"]);
  // Left with one tool, the run is a message row again.
  expect(rows([tool("t1"), tool("t2", "Ran `x`", null)], runningTool([tool("t1"), tool("t2", "Ran `x`", null)], true))).toEqual([{ kind: "message", m: tool("t1") }]);
});

test("nothing is running while the session isn't working, even a tool without output", () => {
  expect(runningTool([tool("t1", "Ran `x`", null)], false)).toBeUndefined();
});

test("a last tool that has its output is not running", () => {
  expect(runningTool([tool("t1"), tool("t2")], true)).toBeUndefined();
  expect(runningTool([tool("t1", "Ran `x`", null), says("b", "hm")], true)).toBeUndefined();
  expect(runningTool([], true)).toBeUndefined();
});

test("nowDoing says each summary in the present", () => {
  expect(nowDoing(tool("t", "Ran `cd app && bun test`"))).toBe("Running `cd app && bun test`");
  expect(nowDoing(tool("t", "Edited src/chat.ts"))).toBe("Editing src/chat.ts");
  expect(nowDoing(tool("t", "Wrote notes.md"))).toBe("Writing notes.md");
  expect(nowDoing(tool("t", "Read README.md"))).toBe("Reading README.md");
  expect(nowDoing(tool("t", "Searched for chatData"))).toBe("Searching for chatData");
  expect(nowDoing(tool("t", "Agent: find the bug"))).toBe("Agent: find the bug…");
  expect(nowDoing(tool("t", "WebFetch"))).toBe("WebFetch…");
});
