import { expect, test } from "bun:test";
import { argumentsFor, reply, instructions } from "../src/workflowProvider";

test("the reader gets only the brief and actual patch, with a defined decision", () => {
  const input = { brief: "Fix addition", draft: "+return a + b", build: true as const };
  const prompt = instructions(input);
  expect(prompt).toContain("accept");
  expect(prompt).toContain("revise");
  expect(prompt).toContain("pause");
  expect(prompt).toContain(JSON.stringify(input));
});

test("the native provider arguments pin the model, turn limits and restricted tools", () => {
  const writer = argumentsFor("codex", "gpt-example", "high");
  expect(writer).toContain("--ephemeral");
  expect(writer).toContain("--no-subagents");
  expect(writer).toContain("--ignore-user-config");
  expect(writer).toContain("shell_tool");
  expect(writer).toContain("read-only");
  expect(writer).toContain("gpt-example");
  const review = argumentsFor("claude", "claude-test", "high");
  expect(review).toContain("--safe-mode");
  expect(review).toContain("--strict-mcp-config");
  expect(review).toContain("--no-session-persistence");
  expect(review[review.indexOf("--tools") + 1]).toBe("");
  expect(review[review.indexOf("--max-turns") + 1]).toBe("1");
  expect(review).toContain("claude-test");
});

const answer = { decision: "accept", text: "No issues." };
test("a different model, extra turns, a tool request or partial results cannot advance a review", () => {
  const base = { type: "result", subtype: "success", is_error: false, num_turns: 1,
    permission_denials: [], modelUsage: { "claude-tested": {} }, result: JSON.stringify(answer) };
  const parse = (r: object) => reply("claude", "claude-tested", JSON.stringify(r));
  expect(parse(base)).toEqual(answer);
  for (const override of [{ num_turns: 2 }, { subtype: "error_max_turns" }, { is_error: true },
    { permission_denials: [{}] }, { modelUsage: { other: {} } }, { modelUsage: {} }, { result: "free text" }])
    expect(() => parse({ ...base, ...override })).toThrow();
});

test("Codex requires a single finished reply with no tool calls or fallback", () => {
  const output = [{ type: "thread.started" }, { type: "turn.started" },
    { type: "item.completed", item: { type: "agent_message", text: JSON.stringify(answer) } }, { type: "turn.completed" }];
  const parse = (events: object[]) => reply("codex", "gpt-test", events.map(x => JSON.stringify(x)).join("\n"));
  expect(parse(output)).toEqual(answer);
  for (const extra of [{ type: "item.started", item: { type: "command_execution" } }, { type: "error" },
    { type: "turn.failed" }, { type: "model.rerouted" }, output[2], output[1]])
    expect(() => parse([output[0], extra, ...output.slice(1)])).toThrow();
  expect(() => parse(output.slice(0, 3))).toThrow();
  expect(() => parse([output[0], { type:"turn.started", model:"other" }, ...output.slice(2)])).toThrow();
  expect(() => parse([...output.slice(0, 3), { type:"turn.completed", model:"other" }])).toThrow();
});
