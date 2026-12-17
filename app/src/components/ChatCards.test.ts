import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Job } from "../lib/api";
import type { ToolMessage } from "../lib/chat";
import { AgentCard, agentPromptText, firstOutputLine, isAsyncLaunchOutput } from "./ChatCards";

describe("ChatCards async helper helpers", () => {
  test("isAsyncLaunchOutput recognizes Claude, Antigravity, and Codex launch boilerplate", () => {
    expect(isAsyncLaunchOutput("Async agent launched successfully.\nagentId: abc123", true)).toBe(true);
    expect(
      isAsyncLaunchOutput(
        'Created the following subagent:\n{\n  "conversationId": "4f90ff41-6360-4a77-9e27-d12b1e571773"\n}',
        true,
      ),
    ).toBe(true);
    expect(isAsyncLaunchOutput('{"task_name":"/root/independent_review"}', true)).toBe(true);
    expect(isAsyncLaunchOutput('{"agent_id":"sub-1"}', true)).toBe(true);
    expect(isAsyncLaunchOutput("Found 2 bugs in auth.", true)).toBe(false);
    expect(isAsyncLaunchOutput('{"task_name":"/root/independent_review"}', false)).toBe(false);
  });

  test("firstOutputLine suppresses async launch JSON and keeps real summaries", () => {
    expect(firstOutputLine('{"task_name":"/root/independent_review"}', true)).toBeUndefined();
    expect(firstOutputLine('Created the following subagent:\n{"conversationId":"sub-1"}', true)).toBeUndefined();
    expect(firstOutputLine("All checks passed.\nSecond line", true)).toBe("All checks passed.");
  });

  test("agentPromptText handles Claude prompt, Antigravity Prompt (including compact quotes), Codex message, and hides Fernet ciphertext", () => {
    expect(agentPromptText(JSON.stringify({ prompt: "Read the spec" }))).toBe("Read the spec");
    expect(agentPromptText(JSON.stringify({ Role: "Reviewer", Prompt: "Check the diff" }))).toBe("Check the diff");
    expect(agentPromptText(JSON.stringify({ Role: '"Reviewer"', Prompt: '"Check the diff"' }))).toBe("Check the diff");
    expect(agentPromptText(JSON.stringify({ role: "explorer", message: "Inspect routes" }))).toBe("Inspect routes");
    expect(
      agentPromptText(
        JSON.stringify({
          task_name: "independent_review",
          message: "gAAAAABrIuh205-Mf6_IDClr7BMUk7jaDo06GxIbjtPyTEZhCYyBIQd-WZ-S7PVZU01SYcpdUKAu==",
        }),
      ),
    ).toBe("");
    expect(
      agentPromptText(
        JSON.stringify({
          task_name: "independent_review",
          message: "gAAAAABrIuh205-Mf6_IDClr7BMUk7jaDo06GxIbjtPyTEZhCYyBIQd-WZ-S7PVZU01SYcpdUKAu=",
        }),
      ),
    ).toBe("");
    // Truncated (>20KB) Codex spawn_agent input that fails JSON.parse must still hide Fernet ciphertext.
    expect(
      agentPromptText('{"task_name":"independent_review","message":"gAAAAABrIuh205-Mf6_IDClr7BMUk7jaDo06GxIbjtPyTEZhCYyBIQd\n… (cut)'),
    ).toBe("");
  });
});

describe("AgentCard rendering across harnesses", () => {
  const baseTool = (overrides: Partial<ToolMessage> = {}): ToolMessage => ({
    id: "t1",
    at: 1_700_000_000_000,
    role: "tool",
    name: "Agent",
    summary: "Agent: Independent review",
    input: JSON.stringify({ task_name: "independent_review" }),
    output: '{"task_name":"/root/independent_review"}',
    agent: { id: "sub-1", async: true },
    ...overrides,
  });

  test("renders running state with live step, spinner, and live duration", () => {
    const job: Job = {
      id: "sub-1",
      kind: "agent",
      label: "Independent review",
      startedAt: 1_700_000_000_000,
      status: "running",
      lastLine: "Running git diff origin/main..HEAD",
    };
    const html = renderToStaticMarkup(createElement(AgentCard, { m: baseTool(), job, now: 1_700_000_201_000 }));
    expect(html).toContain("chat-agent-card running");
    expect(html).toContain("Independent review");
    expect(html).toContain("Running git diff origin/main..HEAD");
    expect(html).toContain("3m 21s");
  });

  test("renders completed state with duration and job summary instead of raw launch JSON", () => {
    const job: Job = {
      id: "sub-1",
      kind: "agent",
      label: "Independent review",
      startedAt: 1_700_000_000_000,
      endedAt: 1_700_000_095_000,
      status: "done",
      summary: "No blocking issues found.",
    };
    const html = renderToStaticMarkup(createElement(AgentCard, { m: baseTool(), job }));
    expect(html).toContain("Done in 1m 35s · No blocking issues found.");
    expect(html).not.toContain("task_name");
  });

  test("renders clean Done without raw launch JSON when historical async job is no longer tracked", () => {
    const html = renderToStaticMarkup(createElement(AgentCard, { m: baseTool() }));
    expect(html).toContain(">Done<");
    expect(html).not.toContain("task_name");
  });
});
