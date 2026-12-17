import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agyAgentTailFromText, agySessionActivity, foldAgyLine, newAgyActivity } from "../src/agyactivity";

const tmp = mkdtempSync(join(tmpdir(), "blimp-agyactivity-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function writeTranscript(dir: string, id: string, lines: object[], fileName = "transcript_full.jsonl"): string {
  const logs = join(dir, "brain", id, ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  const file = join(logs, fileName);
  writeFileSync(file, lines.map((o) => JSON.stringify(o)).join("\n") + "\n");
  return file;
}

function makeDb(dir: string, rows: Array<{ id: string; status: string; killed?: number; updatedAt: string }>) {
  const dbPath = join(dir, "conversation_summaries.db");
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      workspace_uris TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT '',
      killed INTEGER NOT NULL DEFAULT 0,
      last_modified_time TEXT NOT NULL DEFAULT ''
    );
  `);
  const stmt = db.prepare(
    "INSERT OR REPLACE INTO conversation_summaries (conversation_id, status, killed, last_modified_time) VALUES (?, ?, ?, ?)",
  );
  for (const r of rows) stmt.run(r.id, r.status, r.killed ?? 0, r.updatedAt);
  db.close();
}

describe("agyAgentTailFromText", () => {
  test("extracts latest tool call (unquoting compact transcript.jsonl args) and falls back to text", () => {
    const t = [
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        content: "Starting review.",
        tool_calls: [{ name: "read_file", args: { Path: '"/home/u/proj/src/auth.ts"' } }],
      }),
      JSON.stringify({
        step_index: 3,
        type: "PLANNER_RESPONSE",
        tool_calls: [{ name: "run_command", args: { CommandLine: '"bun test"', toolSummary: '"Run auth unit tests"' } }],
      }),
    ].join("\n");
    expect(agyAgentTailFromText(t)).toEqual({
      lastLine: "Run auth unit tests",
      summary: "Starting review.",
    });

    const textOnly = JSON.stringify({
      step_index: 5,
      type: "PLANNER_RESPONSE",
      content: "```md\nignored\n```\nAll checks passed with API_KEY=supersecretvalue.",
    });
    expect(agyAgentTailFromText(textOnly)).toEqual({
      lastLine: "All checks passed with API_KEY=…",
      summary: "All checks passed with API_KEY=…",
    });
  });
});

describe("agySessionActivity", () => {
  test("tracks invoke_subagent lifecycle: running + live step tail -> DB idle + SYSTEM_MESSAGE summary -> resume -> kill", () => {
    const dir = join(tmp, "lifecycle");
    mkdirSync(dir, { recursive: true });
    const t0 = "2026-12-17T10:00:00.000Z";
    const t1 = "2026-12-17T10:00:01.000Z";
    const t2 = "2026-12-17T10:02:00.000Z";
    const t3 = "2026-12-17T10:02:30.000Z";
    const t4 = "2026-12-17T10:03:00.000Z";

    const parentLog = writeTranscript(dir, "parent-1", [
      {
        step_index: 10,
        type: "PLANNER_RESPONSE",
        created_at: t0,
        tool_calls: [{ name: "invoke_subagent", args: { Role: "Spec Reviewer", TypeName: "code-reviewer", Prompt: "Check spec" } }],
      },
      {
        step_index: 11,
        type: "GENERIC",
        status: "DONE",
        created_at: t1,
        content: 'Created At: 2026-12-17T10:00:00Z\nCompleted At: 2026-12-17T10:00:01Z\nCreated the following subagent:\n{\n  "conversationId": "sub-1"\n}',
      },
    ]);

    const subLog = writeTranscript(dir, "sub-1", [
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: t1,
        tool_calls: [{ name: "read_file", args: { Path: "/Users/mbeato/blimp/src/sessions.ts" } }],
      },
    ]);

    makeDb(dir, [{ id: "sub-1", status: "CASCADE_RUN_STATUS_RUNNING", updatedAt: "2026-12-17 10:00:05+00:00" }]);

    // Running subagent gets live step from child transcript.
    const live = agySessionActivity("parent-1", dir, Date.parse("2026-12-17T10:00:10Z"));
    expect(live.jobs).toEqual([
      {
        id: "sub-1",
        kind: "agent",
        label: "Spec Reviewer",
        startedAt: Date.parse(t0),
        status: "running",
        lastLine: "Reading sessions.ts",
      },
    ]);

    // Child updates its step -> lastLine refreshes.
    appendFileSync(
      subLog,
      JSON.stringify({
        step_index: 3,
        type: "PLANNER_RESPONSE",
        created_at: "2026-12-17T10:00:20Z",
        tool_calls: [{ name: "run_command", args: { CommandLine: "bun test", toolSummary: "Run spec review tests" } }],
      }) + "\n",
    );
    const live2 = agySessionActivity("parent-1", dir, Date.parse("2026-12-17T10:00:25Z"));
    expect(live2.jobs?.[0]?.lastLine).toBe("Run spec review tests");

    // Child finishes: SYSTEM_MESSAGE arrives + DB transitions to IDLE.
    appendFileSync(
      parentLog,
      JSON.stringify({
        step_index: 12,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        created_at: t2,
        content: "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-17T10:02:00Z sender=sub-1 priority=HIGH content=Found 2 permission gaps in phase 1.\n\nDetails follow.\n</SYSTEM_MESSAGE>",
      }) + "\n",
    );
    makeDb(dir, [{ id: "sub-1", status: "CASCADE_RUN_STATUS_IDLE", updatedAt: "2026-12-17 10:02:01+00:00" }]);

    const done = agySessionActivity("parent-1", dir, Date.parse("2026-12-17T10:02:05Z"));
    expect(done.jobs).toEqual([
      {
        id: "sub-1",
        kind: "agent",
        label: "Spec Reviewer",
        startedAt: Date.parse(t0),
        status: "done",
        endedAt: Date.parse("2026-12-17T10:02:01Z"),
        summary: "Found 2 permission gaps in phase 1.",
      },
    ]);

    // Failed send_message does NOT resume the done job.
    appendFileSync(
      parentLog,
      [
        JSON.stringify({
          step_index: 13,
          type: "PLANNER_RESPONSE",
          created_at: t3,
          tool_calls: [{ name: "send_message", args: { Recipient: "sub-1", Message: "Bad send" } }],
        }),
        JSON.stringify({
          step_index: 14,
          type: "GENERIC",
          status: "ERROR",
          error: "recipient unavailable",
          created_at: t3,
          content: "",
        }),
      ].join("\n") + "\n",
    );
    const stillDone = agySessionActivity("parent-1", dir, Date.parse("2026-12-17T10:02:32Z"));
    expect(stillDone.jobs?.[0]?.status).toBe("done");

    // Successful send_message resumes job and stays running during stale-IDLE grace window (<10s).
    appendFileSync(
      parentLog,
      [
        JSON.stringify({
          step_index: 15,
          type: "PLANNER_RESPONSE",
          created_at: t3,
          tool_calls: [{ name: "send_message", args: { Recipient: "sub-1", Message: "Check phase 2 too" } }],
        }),
        JSON.stringify({
          step_index: 16,
          type: "GENERIC",
          status: "DONE",
          created_at: t3,
          content: 'Message sent to "sub-1".',
        }),
      ].join("\n") + "\n",
    );
    const resumed = agySessionActivity("parent-1", dir, Date.parse("2026-12-17T10:02:35Z"));
    expect(resumed.jobs?.[0]?.status).toBe("running");
    expect(resumed.jobs?.[0]?.summary).toBeUndefined();

    // Parent kills subagent via manage_subagents -> stopped (no fallback summary attached to stopped jobs).
    appendFileSync(
      parentLog,
      JSON.stringify({
        step_index: 17,
        type: "PLANNER_RESPONSE",
        created_at: t4,
        tool_calls: [{ name: "manage_subagents", args: { Action: "kill", ConversationIds: ["sub-1"] } }],
      }) + "\n",
    );
    makeDb(dir, [{ id: "sub-1", status: "CASCADE_RUN_STATUS_IDLE", killed: 1, updatedAt: "2026-12-17 10:03:00+00:00" }]);
    const stopped = agySessionActivity("parent-1", dir, Date.parse("2026-12-17T10:03:05Z"));
    expect(stopped.jobs?.[0]?.status).toBe("stopped");
    expect(stopped.jobs?.[0]?.endedAt).toBe(Date.parse(t4));
    expect(stopped.jobs?.[0]?.summary).toBeUndefined();

    // Pruned after 30 minutes.
    const expired = agySessionActivity("parent-1", dir, Date.parse("2026-12-17T10:35:00Z"));
    expect(expired.jobs).toBeUndefined();
  });

  test("falls back to SYSTEM_MESSAGE completion and child transcript summary when DB is absent", () => {
    const dir = join(tmp, "no-db");
    mkdirSync(dir, { recursive: true });
    const t0 = "2026-12-17T11:00:00Z";
    const t1 = "2026-12-17T11:00:01Z";
    const t2 = "2026-12-17T11:01:00Z";

    writeTranscript(dir, "parent-nodb", [
      { step_index: 1, type: "PLANNER_RESPONSE", created_at: t0, tool_calls: [{ name: "invoke_subagent", args: { TypeName: "researcher" } }] },
      { step_index: 2, type: "GENERIC", status: "DONE", created_at: t1, content: '{"conversationId":"sub-nodb"}' },
      {
        step_index: 3,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        created_at: t2,
        content: "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-17T11:01:00Z sender=sub-nodb priority=HIGH content=Done reading docs.\n</SYSTEM_MESSAGE>",
      },
    ]);

    const res = agySessionActivity("parent-nodb", dir, Date.parse("2026-12-17T11:01:05Z"));
    expect(res.jobs).toEqual([
      {
        id: "sub-nodb",
        kind: "agent",
        label: "researcher",
        startedAt: Date.parse(t0),
        status: "done",
        endedAt: Date.parse(t2),
        summary: "Done reading docs.",
      },
    ]);
  });

  test("foldAgyLine handles kill_all and ignores errored invoke_subagent", () => {
    const a = newAgyActivity();
    foldAgyLine(a, JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", created_at: "2026-12-17T10:00:00Z", tool_calls: [{ name: "invoke_subagent", args: { Role: "A" } }, { name: "invoke_subagent", args: { Role: "B" } }] }));
    foldAgyLine(a, JSON.stringify({ step_index: 2, type: "GENERIC", status: "DONE", created_at: "2026-12-17T10:00:01Z", content: '{"conversationId":"c-a"}' }));
    foldAgyLine(a, JSON.stringify({ step_index: 3, type: "GENERIC", status: "ERROR", error: "quota", created_at: "2026-12-17T10:00:01Z", content: '{"conversationId":"c-b"}' }));
    expect([...a.jobs.keys()]).toEqual(["c-a"]);
    foldAgyLine(a, JSON.stringify({ step_index: 4, type: "PLANNER_RESPONSE", created_at: "2026-12-17T10:01:00Z", tool_calls: [{ name: "manage_subagents", args: { Action: '"kill_all"' } }] }));
    expect(a.jobs.get("c-a")?.status).toBe("stopped");
  });

  test("prefers compact transcript.jsonl over transcript_full.jsonl so >32KB tool outputs never hide lastLine", () => {
    const dir = join(tmp, "compact-tail");
    mkdirSync(dir, { recursive: true });
    const t0 = "2026-12-17T12:00:00Z";
    writeTranscript(dir, "parent-big", [
      { step_index: 1, type: "PLANNER_RESPONSE", created_at: t0, tool_calls: [{ name: "invoke_subagent", args: { Role: "Reader" } }] },
      { step_index: 2, type: "GENERIC", status: "DONE", created_at: t0, content: '{"conversationId":"sub-big"}' },
    ]);
    // transcript_full.jsonl has a >40KB GENERIC output after the PLANNER_RESPONSE, pushing it outside 32KB tail.
    writeTranscript(
      dir,
      "sub-big",
      [
        { step_index: 1, type: "PLANNER_RESPONSE", created_at: t0, tool_calls: [{ name: "read_file", args: { Path: "/home/u/proj/big.ts" } }] },
        { step_index: 2, type: "GENERIC", status: "DONE", created_at: t0, content: "x".repeat(45_000) },
      ],
      "transcript_full.jsonl",
    );
    // compact transcript.jsonl truncates GENERIC output so PLANNER_RESPONSE stays within 32KB tail.
    writeTranscript(
      dir,
      "sub-big",
      [
        { step_index: 1, type: "PLANNER_RESPONSE", created_at: t0, tool_calls: [{ name: "read_file", args: { Path: '"/home/u/proj/big.ts"' } }] },
        { step_index: 2, type: "GENERIC", status: "DONE", created_at: t0, content: "truncated..." },
      ],
      "transcript.jsonl",
    );
    makeDb(dir, [{ id: "sub-big", status: "CASCADE_RUN_STATUS_RUNNING", updatedAt: "2026-12-17 12:00:05+00:00" }]);

    const res = agySessionActivity("parent-big", dir, Date.parse("2026-12-17T12:00:10Z"));
    expect(res.jobs?.[0]?.lastLine).toBe("Reading big.ts");
  });
});
