import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexAgentTailFromText, codexSessionActivity, foldCodexLine, newCodexActivity } from "../src/codexactivity";

const tmp = mkdtempSync(join(tmpdir(), "blimp-codexactivity-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function makeCodexDb(dir: string, threads: Array<{ id: string; rolloutPath: string }>) {
  const db = new Database(join(dir, "state_5.sqlite"));
  db.exec(`
    CREATE TABLE IF NOT EXISTS threads (
      id TEXT PRIMARY KEY,
      rollout_path TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0,
      source TEXT NOT NULL DEFAULT '',
      cwd TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT ''
    );
  `);
  const stmt = db.prepare("INSERT OR REPLACE INTO threads (id, rollout_path) VALUES (?, ?)");
  for (const t of threads) stmt.run(t.id, t.rolloutPath);
  db.close();
}

describe("codexAgentTailFromText", () => {
  test("unwraps Codex exec JS helpers, formats patches/tools, and captures task_complete summary", () => {
    const jsExec = JSON.stringify({
      timestamp: "2026-12-17T10:00:05Z",
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        name: "exec",
        input: "text(await tools.exec_command({cmd:`git diff origin/main..HEAD --stat`, max_output_tokens: 3200}))",
      },
    });
    expect(codexAgentTailFromText(jsExec)).toEqual({
      lastLine: "Running git diff origin/main..HEAD --stat",
    });

    const evalExec = JSON.stringify({
      timestamp: "2026-12-17T10:00:06Z",
      type: "response_item",
      payload: {
        type: "custom_tool_call",
        name: "exec",
        input: "await eval(load('cmd'))(`sed -n '1,80p' src/sessions.ts`)",
      },
    });
    expect(codexAgentTailFromText(evalExec)).toEqual({
      lastLine: "Running sed -n '1,80p' src/sessions.ts",
    });

    const patchAndDone = [
      JSON.stringify({
        timestamp: "2026-12-17T10:00:10Z",
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          name: "apply_patch",
          input: "*** Begin Patch\n*** Update File: /Users/mbeato/blimp/src/sessions.ts\n@@\n-a\n+b\n*** End Patch",
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-17T10:00:30Z",
        type: "event_msg",
        payload: {
          type: "task_complete",
          last_agent_message: "Found 3 issues in permission checks (token=secretvalue123).\n\n- Detail 1",
        },
      }),
    ].join("\n");
    expect(codexAgentTailFromText(patchAndDone)).toEqual({
      lastLine: "Editing sessions.ts",
      summary: "Found 3 issues in permission checks (token=…",
      taskCompleteAt: Date.parse("2026-12-17T10:00:30Z"),
    });
  });

  test("reads AgentMessage with capitalized Text blocks", () => {
    const line = JSON.stringify({
      timestamp: "2026-12-17T10:00:20Z",
      type: "event_msg",
      payload: {
        type: "item_completed",
        item: {
          type: "AgentMessage",
          content: [{ type: "Text", text: "All tests are green." }],
        },
      },
    });
    expect(codexAgentTailFromText(line)).toEqual({
      lastLine: "All tests are green.",
      summary: "All tests are green.",
    });
  });
});

describe("codexSessionActivity", () => {
  test("tracks SubAgentActivity started -> live child step tail -> completed with summary -> interacted resume", () => {
    const dir = join(tmp, "codex-live");
    mkdirSync(dir, { recursive: true });
    const parentFile = join(dir, "parent.jsonl");
    const childFile = join(dir, "child.jsonl");
    const childId = "01a2805c-0f36-7ba3-9570-e41a1dc47340";
    const t0 = "2026-12-17T10:00:00.000Z";
    const t1 = "2026-12-17T10:02:15.000Z";
    const t2 = "2026-12-17T10:03:00.000Z";
    const encrypted = "gAAAAABrIuh205-Mf6_IDClr7BMUk7jaDo06GxIbjtPyTEZhCYyBIQd-WZ-S7PVZU01SYcpdUKAu";

    writeFileSync(
      parentFile,
      [
        JSON.stringify({
          timestamp: t0,
          type: "response_item",
          payload: {
            type: "function_call",
            call_id: "call_1",
            name: "spawn_agent",
            arguments: JSON.stringify({ task_name: "independent_review", fork_turns: "none", message: encrypted }),
          },
        }),
        JSON.stringify({
          timestamp: t0,
          type: "event_msg",
          payload: {
            type: "item_completed",
            item: {
              type: "SubAgentActivity",
              id: "call_1",
              kind: "started",
              agent_thread_id: childId,
              agent_path: "/root/independent_review",
            },
            started_at_ms: Date.parse(t0),
          },
        }),
        JSON.stringify({
          timestamp: t0,
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "call_1",
            output: '{"task_name":"/root/independent_review"}',
          },
        }),
      ].join("\n") + "\n",
    );

    writeFileSync(
      childFile,
      JSON.stringify({
        timestamp: "2026-12-17T10:00:05.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          name: "exec_command",
          arguments: JSON.stringify({ cmd: "bun test", justification: "Run parser test suite" }),
        },
      }) + "\n",
    );
    makeCodexDb(dir, [{ id: childId, rolloutPath: childFile }]);

    const running = codexSessionActivity(parentFile, dir, Date.parse("2026-12-17T10:00:10Z"));
    expect(running.jobs).toEqual([
      {
        id: childId,
        kind: "agent",
        label: "Independent review",
        startedAt: Date.parse(t0),
        status: "running",
        lastLine: "Run parser test suite",
      },
    ]);

    // Child finishes and parent logs SubAgentActivity completed.
    appendFileSync(
      childFile,
      JSON.stringify({
        timestamp: t1,
        type: "event_msg",
        payload: {
          type: "task_complete",
          last_agent_message: "No blocking issues found; two minor edge cases noted.",
        },
      }) + "\n",
    );
    appendFileSync(
      parentFile,
      JSON.stringify({
        timestamp: t1,
        type: "event_msg",
        payload: {
          type: "item_completed",
          item: {
            type: "SubAgentActivity",
            id: "subagent-completed-1",
            kind: "completed",
            agent_thread_id: childId,
            agent_path: "/root/independent_review",
          },
          completed_at_ms: Date.parse(t1),
        },
      }) + "\n",
    );

    const done = codexSessionActivity(parentFile, dir, Date.parse("2026-12-17T10:02:20Z"));
    expect(done.jobs).toEqual([
      {
        id: childId,
        kind: "agent",
        label: "Independent review",
        startedAt: Date.parse(t0),
        status: "done",
        endedAt: Date.parse(t1),
        summary: "No blocking issues found; two minor edge cases noted.",
      },
    ]);

    // Interacted resumes job and clears old summary/endedAt.
    appendFileSync(
      parentFile,
      JSON.stringify({
        timestamp: t2,
        type: "event_msg",
        payload: {
          type: "item_completed",
          item: {
            type: "SubAgentActivity",
            id: "call_send_1",
            kind: "interacted",
            agent_thread_id: childId,
            agent_path: "/root/independent_review",
          },
          started_at_ms: Date.parse(t2),
        },
      }) + "\n",
    );
    const resumed = codexSessionActivity(parentFile, dir, Date.parse("2026-12-17T10:03:05Z"));
    expect(resumed.jobs?.[0]?.status).toBe("running");
    expect(resumed.jobs?.[0]?.summary).toBeUndefined();
    expect(resumed.jobs?.[0]?.endedAt).toBeUndefined();
  });

  test("stops orphaned running subagents from before processStart and supports legacy function_call_output agent_id", () => {
    const dir = join(tmp, "codex-legacy");
    mkdirSync(dir, { recursive: true });
    const parentFile = join(dir, "parent.jsonl");
    const t0 = "2026-12-17T09:00:00.000Z";
    const tRestart = Date.parse("2026-12-17T09:10:00.000Z");

    writeFileSync(
      parentFile,
      [
        JSON.stringify({
          timestamp: t0,
          type: "response_item",
          payload: {
            type: "function_call",
            call_id: "call_old",
            name: "spawn_agent",
            arguments: JSON.stringify({ role: "explorer", message: "Inspect routes" }),
          },
        }),
        JSON.stringify({
          timestamp: t0,
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "call_old",
            output: '{"agent_id":"legacy-sub-1"}',
          },
        }),
      ].join("\n") + "\n",
    );

    const res = codexSessionActivity(parentFile, dir, Date.parse("2026-12-17T09:15:00Z"), tRestart);
    expect(res.jobs).toEqual([
      {
        id: "legacy-sub-1",
        kind: "agent",
        label: "Inspect routes",
        startedAt: Date.parse(t0),
        status: "stopped",
        endedAt: tRestart,
      },
    ]);
  });

  test("foldCodexLine maps failed and cancelled SubAgentActivity kinds", () => {
    const a = newCodexActivity();
    const t0 = "2026-12-17T10:00:00Z";
    const t1 = "2026-12-17T10:01:00Z";
    foldCodexLine(a, JSON.stringify({ timestamp: t0, type: "event_msg", payload: { type: "item_completed", item: { type: "SubAgentActivity", kind: "started", agent_thread_id: "s1", agent_path: "/root/audit" } } }));
    foldCodexLine(a, JSON.stringify({ timestamp: t0, type: "event_msg", payload: { type: "item_completed", item: { type: "SubAgentActivity", kind: "started", agent_thread_id: "s2", agent_path: "/root/build" } } }));
    foldCodexLine(a, JSON.stringify({ timestamp: t1, type: "event_msg", payload: { type: "item_completed", item: { type: "SubAgentActivity", kind: "failed", agent_thread_id: "s1" } } }));
    foldCodexLine(a, JSON.stringify({ timestamp: t1, type: "event_msg", payload: { type: "item_completed", item: { type: "SubAgentActivity", kind: "cancelled", agent_thread_id: "s2" } } }));
    expect(a.jobs.get("s1")?.status).toBe("failed");
    expect(a.jobs.get("s2")?.status).toBe("stopped");
  });

  test("legacy subagent that already wrote task_complete before processStart is marked done (not resurrected as stopped)", () => {
    const dir = join(tmp, "codex-legacy-done");
    mkdirSync(dir, { recursive: true });
    const parentFile = join(dir, "parent.jsonl");
    const childFile = join(dir, "child-old.jsonl");
    const childId = "01a2805c-0f36-7ba3-9570-e41a1dc47999";
    const t0 = "2026-12-17T08:00:00.000Z";
    const tDone = "2026-12-17T08:02:00.000Z";
    const tRestart = Date.parse("2026-12-17T10:00:00.000Z");

    writeFileSync(
      parentFile,
      [
        JSON.stringify({
          timestamp: t0,
          type: "response_item",
          payload: { type: "function_call", call_id: "c_old", name: "spawn_agent", arguments: JSON.stringify({ message: "Old review" }) },
        }),
        JSON.stringify({
          timestamp: t0,
          type: "response_item",
          payload: { type: "function_call_output", call_id: "c_old", output: JSON.stringify({ agent_id: childId }) },
        }),
      ].join("\n") + "\n",
    );
    writeFileSync(
      childFile,
      JSON.stringify({ timestamp: tDone, type: "event_msg", payload: { type: "task_complete", last_agent_message: "Finished long ago." } }) + "\n",
    );
    makeCodexDb(dir, [{ id: childId, rolloutPath: childFile }]);

    // Since tDone was 2 hours before now (10:05), it should be marked done at tDone and pruned past 30m — NOT resurrected as stopped at tRestart.
    const res = codexSessionActivity(parentFile, dir, Date.parse("2026-12-17T10:05:00.000Z"), tRestart);
    expect(res.jobs).toBeUndefined();
  });
});
