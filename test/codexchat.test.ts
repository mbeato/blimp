import { afterAll, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { appendFileSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mergeById, readAppended, readLast } from "../src/chat";
import { codexLastReplied, codexMessagesFromLine, newCodexScan } from "../src/codexchat";

const tmp = mkdtempSync(join(tmpdir(), "blimp-codexchat-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const DIR = "/home/u/proj";
const T = "2026-12-11T10:00:00.000Z";
const at = Date.parse(T);
const line = (type: string, payload: object, timestamp = T) => JSON.stringify({ timestamp, type, payload });

describe("codexMessagesFromLine", () => {
  test("parses turn_context and thread_settings_applied for model and effort", () => {
    const s = newCodexScan(DIR);
    expect(codexMessagesFromLine(line("turn_context", { cwd: DIR, model: "gpt-6.2-astra", effort: "HIGH" }), s)).toEqual([]);
    expect(s.codexModel).toBe("gpt-6.2-astra");
    expect(s.effort).toBe("high");

    expect(codexMessagesFromLine(line("event_msg", { type: "thread_settings_applied", model: "gpt-6-luna", reasoning_effort: "MAX" }), s)).toEqual([]);
    expect(s.codexModel).toBe("gpt-6-luna");
    expect(s.effort).toBe("max");
  });

  test("extracts UserMessage from item_completed and ignores AgentMessage and wrapper user messages", () => {
    const s = newCodexScan(DIR);
    s.lastAssistant = { id: "a-prev", at, role: "assistant", text: "prev" };

    expect(
      codexMessagesFromLine(
        line("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>...</environment_context>" }] }),
        s,
      ),
    ).toEqual([]);

    expect(
      codexMessagesFromLine(
        line("event_msg", {
          type: "item_completed",
          item: { type: "UserMessage", id: "u-1", content: [{ type: "input_text", text: "  fix the parser \n" }] },
        }),
        s,
      ),
    ).toEqual([{ id: "u-1", at, role: "user", text: "fix the parser" }]);
    expect(s.lastAssistant).toBeUndefined();

    // AgentMessage in item_completed is ignored to avoid duplicating response_item:message.
    expect(
      codexMessagesFromLine(
        line("event_msg", { type: "item_completed", item: { type: "AgentMessage", id: "am-1", text: "dup" } }),
        s,
      ),
    ).toEqual([]);

    // Fallback id and c.input_text / c.text support
    expect(
      codexMessagesFromLine(
        line("event_msg", { type: "item_completed", item: { type: "UserMessage", content: [{ input_text: "hello" }, { text: "world" }] } }),
        s,
      ),
    ).toEqual([{ id: `u-${at}`, at, role: "user", text: "hello\nworld" }]);
  });

  test("parses assistant response_item messages and attaches task_complete durationMs", () => {
    const s = newCodexScan(DIR);
    codexMessagesFromLine(line("turn_context", { model: "gpt-6.2-astra", effort: "ultra" }), s);

    const out = codexMessagesFromLine(
      line("response_item", {
        type: "message",
        id: "msg-1",
        role: "assistant",
        content: [{ type: "output_text", text: "All tests pass." }],
      }),
      s,
    );
    expect(out).toEqual([{ id: "msg-1", at, role: "assistant", text: "All tests pass.", model: "gpt-6.2-astra" }]);

    const t2 = "2026-12-11T10:00:05.000Z";
    expect(codexMessagesFromLine(line("event_msg", { type: "task_complete", duration_ms: 4200 }, t2), s)).toEqual([
      { id: "msg-1", at, role: "assistant", text: "All tests pass.", model: "gpt-6.2-astra", durationMs: 4200 },
    ]);
    // Second task_complete does not re-emit once cleared.
    expect(codexMessagesFromLine(line("event_msg", { type: "task_complete", duration_ms: 5000 }, t2), s)).toEqual([]);
  });

  test("emits error notice on task_complete error (including cyber_policy) and standalone error events without duplicates", () => {
    const s = newCodexScan(DIR);
    codexMessagesFromLine(
      line("response_item", {
        type: "message",
        id: "msg-commentary",
        role: "assistant",
        content: [{ type: "output_text", text: "I'll check that session." }],
      }),
      s,
    );
    expect(s.lastAssistant?.id).toBe("msg-commentary");

    const tErr = "2026-12-16T11:59:48.558Z";
    const errAt = Date.parse(tErr);
    const out = codexMessagesFromLine(
      line(
        "event_msg",
        {
          type: "task_complete",
          root_turn_id: "turn-1",
          turn_id: "turn-1",
          last_agent_message: null,
          duration_ms: 44414,
          error: {
            message:
              "This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request. Apply for Daybreak via https://platform.openai.com/settings",
            codex_error_info: "cyber_policy",
          },
        },
        tErr,
      ),
      s,
    );
    expect(out).toEqual([
      {
        id: "err-turn-1",
        at: errAt,
        role: "notice",
        kind: "error",
        text: "Codex blocked this reply (cybersecurity policy)",
      },
    ]);
    expect(s.lastAssistant).toBeUndefined();

    // Generic task_complete error strips URLs and formats cleanly
    const tErr2 = "2026-12-16T12:01:00.000Z";
    const out2 = codexMessagesFromLine(
      line(
        "event_msg",
        {
          type: "task_complete",
          turn_id: "turn-2",
          last_agent_message: null,
          error: { message: "Request failed at https://api.openai.com/v1/responses\ndetails", codex_error_info: "other" },
        },
        tErr2,
      ),
      s,
    );
    expect(out2).toEqual([
      {
        id: "err-turn-2",
        at: Date.parse(tErr2),
        role: "notice",
        kind: "error",
        text: "Codex error: Request failed at",
      },
    ]);

    // Standalone event_msg error with same text is deduped, new message resets notice
    expect(
      codexMessagesFromLine(
        line("event_msg", { type: "error", message: "Request failed at https://api.openai.com/v1/responses" }, tErr2),
        s,
      ),
    ).toEqual([]);

    codexMessagesFromLine(
      line("event_msg", { type: "item_completed", item: { type: "UserMessage", id: "u-next", content: "retry" } }, tErr2),
      s,
    );
    expect(
      codexMessagesFromLine(
        line("event_msg", { type: "error", message: "Backend unavailable" }, tErr2),
        s,
      ),
    ).toEqual([
      {
        id: `err-${Date.parse(tErr2)}`,
        at: Date.parse(tErr2),
        role: "notice",
        kind: "error",
        text: "Codex error: Backend unavailable",
      },
    ]);

    // Standalone event_msg error preserves codex_error_info even when message is empty or custom
    expect(
      codexMessagesFromLine(
        line("event_msg", { type: "error", message: "", codex_error_info: "cyber_policy" }, tErr2),
        s,
      ),
    ).toEqual([
      {
        id: `err-${Date.parse(tErr2)}`,
        at: Date.parse(tErr2),
        role: "notice",
        kind: "error",
        text: "Codex blocked this reply (cybersecurity policy)",
      },
    ]);
  });

  test("pairs function_call / custom_tool_call with outputs and marks errors", () => {
    const s = newCodexScan(DIR);
    const tDone = "2026-12-11T10:00:03.000Z";
    const doneAt = Date.parse(tDone);

    const execCall = codexMessagesFromLine(
      line("response_item", {
        type: "function_call",
        call_id: "call_exec",
        name: "exec_command",
        arguments: JSON.stringify({ cmd: "bun test\necho ok", justification: "  Run tests " }),
      }),
      s,
    );
    expect(execCall).toEqual([
      {
        id: "call_exec",
        at,
        role: "tool",
        name: "Bash",
        summary: "Ran `bun test`",
        title: "Run tests",
        input: "bun test\necho ok",
      },
    ]);

    const execOut = codexMessagesFromLine(
      line(
        "response_item",
        {
          type: "function_call_output",
          call_id: "call_exec",
          output: "Chunk ID: c1\nWall time: 0.1s\nProcess exited with code 0\nOutput:\nError: false positive in stdout\n",
        },
        tDone,
      ),
      s,
    );
    expect(execOut).toEqual([
      {
        ...execCall[0],
        output: "Chunk ID: c1\nWall time: 0.1s\nProcess exited with code 0\nOutput:\nError: false positive in stdout\n",
        doneAt,
      },
    ]);

    // Non-zero exit marks error: true
    const failCall = codexMessagesFromLine(
      line("response_item", {
        type: "function_call",
        call_id: "call_fail",
        name: "shell_command",
        arguments: JSON.stringify({ command: "false" }),
      }),
      s,
    );
    expect(failCall[0]).toMatchObject({ id: "call_fail", name: "Bash", summary: "Ran `false`" });
    const failOut = codexMessagesFromLine(
      line("response_item", { type: "function_call_output", call_id: "call_fail", output: "Process exited with code 1\nOutput:\nboom" }, tDone),
      s,
    );
    expect(failOut[0]).toMatchObject({ id: "call_fail", error: true, doneAt, output: "Process exited with code 1\nOutput:\nboom" });

    // custom_tool_call apply_patch
    const patch = "*** Begin Patch\n*** Update File: /home/u/proj/src/a.ts\n@@\n-old\n+new\n*** End Patch";
    const patchCall = codexMessagesFromLine(
      line("response_item", {
        type: "custom_tool_call",
        call_id: "call_patch",
        name: "apply_patch",
        input: patch,
      }),
      s,
    );
    expect(patchCall[0]).toMatchObject({
      id: "call_patch",
      role: "tool",
      name: "Edit",
      summary: "Edited src/a.ts",
      diff: { file: "src/a.ts", path: "/home/u/proj/src/a.ts", added: 1, removed: 1, lines: ["@@", "-old", "+new"] },
    });
    const patchOut = codexMessagesFromLine(
      line("response_item", { type: "custom_tool_call_output", call_id: "call_patch", output: "apply_patch verification failed: hunk mismatch" }, tDone),
      s,
    );
    expect(patchOut[0]).toMatchObject({ id: "call_patch", error: true, doneAt });

    // read_file
    const readCall = codexMessagesFromLine(
      line("response_item", {
        type: "function_call",
        call_id: "call_read",
        name: "read_file",
        arguments: JSON.stringify({ path: "/home/u/proj/README.md" }),
      }),
      s,
    );
    expect(readCall[0]).toMatchObject({ name: "Read", summary: "Read README.md" });

    // Duplicate/orphan output is ignored
    expect(codexMessagesFromLine(line("response_item", { type: "function_call_output", call_id: "call_read", output: "hi" }), s)).toEqual([
      { ...readCall[0], output: "hi", doneAt: at },
    ]);
    expect(codexMessagesFromLine(line("response_item", { type: "function_call_output", call_id: "call_read", output: "again" }), s)).toEqual([]);

    // Remaining common Blimp mappings + unmapped tools keep raw name
    expect(
      codexMessagesFromLine(
        line("response_item", { type: "function_call", call_id: "c-exec", name: "exec", arguments: JSON.stringify({ cmd: "pwd" }) }),
        s,
      )[0],
    ).toMatchObject({ name: "Bash", summary: "Ran `pwd`" });
    expect(
      codexMessagesFromLine(
        line("response_item", { type: "function_call", call_id: "c-sh", name: "shell", arguments: JSON.stringify({ command: "ls" }) }),
        s,
      )[0],
    ).toMatchObject({ name: "Bash", summary: "Ran `ls`" });
    expect(
      codexMessagesFromLine(
        line("response_item", { type: "function_call", call_id: "c-wr", name: "write_file", arguments: JSON.stringify({ path: "/home/u/proj/x.ts" }) }),
        s,
      )[0],
    ).toMatchObject({ name: "Write", summary: "Wrote x.ts" });
    expect(
      codexMessagesFromLine(
        line("response_item", { type: "function_call", call_id: "c-ws", name: "web_search", arguments: JSON.stringify({ query: "bun test" }) }),
        s,
      )[0],
    ).toMatchObject({ name: "WebSearch", summary: "Searched for bun test" });
    expect(
      codexMessagesFromLine(
        line("response_item", { type: "function_call", call_id: "c-ag", name: "spawn_agent", arguments: JSON.stringify({ role: "explorer", message: "Check" }) }),
        s,
      )[0],
    ).toMatchObject({ name: "Agent", summary: "Agent: Check", agent: { role: "explorer" } });

    // Codex 0.170+ spawn_agent: task_name becomes readable title (ignoring Fernet-encrypted message, including =/== padding),
    // and SubAgentActivity kind="started" links agent_thread_id before function_call_output arrives.
    const encrypted = "gAAAAABrIuh205-Mf6_IDClr7BMUk7jaDo06GxIbjtPyTEZhCYyBIQd-WZ-S7PVZU01SYcpdUKAu==";
    const [spawn] = codexMessagesFromLine(
      line("response_item", {
        type: "function_call",
        call_id: "call_sub_1",
        name: "spawn_agent",
        arguments: JSON.stringify({ task_name: "independent_review", fork_turns: "none", message: encrypted }),
      }),
      s,
    ) as any[];
    expect(spawn).toMatchObject({ name: "Agent", summary: "Agent: Independent review" });
    // Even without task_name, padded Fernet ciphertext never leaks into the card summary.
    const [spawnNoTask] = codexMessagesFromLine(
      line("response_item", {
        type: "function_call",
        call_id: "call_sub_enc",
        name: "spawn_agent",
        arguments: JSON.stringify({ role: "reviewer", message: encrypted.slice(0, -1) }),
      }),
      s,
    ) as any[];
    expect(spawnNoTask).toMatchObject({ name: "Agent", summary: "Agent: reviewer" });
    expect(
      codexMessagesFromLine(
        line("event_msg", {
          type: "item_completed",
          item: {
            type: "SubAgentActivity",
            id: "call_sub_1",
            kind: "started",
            agent_thread_id: "01a2805c-0f36-7ba3-9570-e41a1dc47340",
            agent_path: "/root/independent_review",
          },
        }),
        s,
      ),
    ).toEqual([]);
    const [spawnOut] = codexMessagesFromLine(
      line("response_item", {
        type: "function_call_output",
        call_id: "call_sub_1",
        output: '{"task_name":"/root/independent_review"}',
      }),
      s,
    ) as any[];
    expect(spawnOut.agent).toEqual({ id: "01a2805c-0f36-7ba3-9570-e41a1dc47340", async: true });
    expect(
      codexMessagesFromLine(
        line("response_item", { type: "function_call", call_id: "c-pl", name: "update_plan", arguments: "{}" }),
        s,
      )[0],
    ).toMatchObject({ name: "update_plan", summary: "Updated the plan" });
  });

  test("accumulates incremental cost from token_count without double counting", () => {
    const s = newCodexScan(DIR);
    codexMessagesFromLine(line("turn_context", { model: "gpt-6-astra" }), s);
    // gpt-6-astra: input=10/M, output=50/M, cacheRead=1/M
    // Turn 1: total input=1_000_000 (cached=400_000 => uncached=600_000), output=100_000
    // Cost = 0.6*10 + 0.4*1 + 0.1*50 = 6 + 0.4 + 5 = 11.4
    codexMessagesFromLine(
      line("event_msg", {
        type: "token_count",
        info: { total_token_usage: { input_tokens: 1_000_000, cached_input_tokens: 400_000, output_tokens: 100_000 } },
      }),
      s,
    );
    expect(s.cost).toBeCloseTo(11.4, 6);

    // Duplicate token_count adds nothing
    codexMessagesFromLine(
      line("event_msg", {
        type: "token_count",
        info: { total_token_usage: { input_tokens: 1_000_000, cached_input_tokens: 400_000, output_tokens: 100_000 } },
      }),
      s,
    );
    expect(s.cost).toBeCloseTo(11.4, 6);

    // Turn 2: total grows by 200k input (100k cached -> 100k uncached), 20k output
    // Delta = 0.1*10 + 0.1*1 + 0.02*50 = 1 + 0.1 + 1 = 2.1 -> total 13.5
    codexMessagesFromLine(
      line("event_msg", {
        type: "token_count",
        info: { total_token_usage: { input_tokens: 1_200_000, cached_input_tokens: 500_000, output_tokens: 120_000 } },
      }),
      s,
    );
    expect(s.cost).toBeCloseTo(13.5, 6);

    // Decreased total resets baseline without adding negative cost
    codexMessagesFromLine(
      line("event_msg", {
        type: "token_count",
        info: { total_token_usage: { input_tokens: 100_000, cached_input_tokens: 0, output_tokens: 10_000 } },
      }),
      s,
    );
    expect(s.cost).toBeCloseTo(13.5, 6);
  });

  test("emits compacted notice and resets lastAssistant", () => {
    const s = newCodexScan(DIR);
    s.lastAssistant = { id: "a1", at, role: "assistant", text: "hi" };
    expect(codexMessagesFromLine(line("event_msg", { type: "context_compacted" }), s)).toEqual([{ id: `compact-${at}`, at, role: "compacted" }]);
    expect(s.lastAssistant).toBeUndefined();
    expect(codexMessagesFromLine(line("event_msg", { type: "compacted" }), s)).toEqual([{ id: `compact-${at}`, at, role: "compacted" }]);
  });

  test("parses <user_shell_command> into role: 'shell' from response_item and item_completed", () => {
    const s = newCodexScan(DIR);
    s.lastAssistant = { id: "a-prev", at, role: "assistant", text: "prev" };

    // response_item role=user with newlines/whitespace between tags
    expect(
      codexMessagesFromLine(
        line("response_item", {
          type: "message",
          id: "sh-1",
          role: "user",
          content: [
            {
              type: "input_text",
              text: "<user_shell_command>\n<command>\n  git status -s \n</command>\n<result>\nM src/codexchat.ts\n</result>\n</user_shell_command>",
            },
          ],
        }),
        s,
      ),
    ).toEqual([{ id: "sh-1", at, role: "shell", input: "git status -s", output: "M src/codexchat.ts" }]);
    expect(s.lastAssistant).toBeUndefined();

    // item_completed UserMessage with empty result -> output: ""
    expect(
      codexMessagesFromLine(
        line("event_msg", {
          type: "item_completed",
          item: {
            type: "UserMessage",
            id: "sh-2",
            content: [{ type: "input_text", text: "<user_shell_command><command>true</command><result></result></user_shell_command>" }],
          },
        }),
        s,
      ),
    ).toEqual([{ id: "sh-2", at, role: "shell", input: "true", output: "" }]);

    // Without <result> tag -> output omitted, fallback id sh-<at>
    expect(
      codexMessagesFromLine(
        line("response_item", {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "<user_shell_command><command>pwd</command></user_shell_command>" }],
        }),
        s,
      ),
    ).toEqual([{ id: `sh-${at}`, at, role: "shell", input: "pwd" }]);

    // Result containing literal </result> in stdout
    expect(
      codexMessagesFromLine(
        line("response_item", {
          type: "message",
          id: "sh-3",
          role: "user",
          content: [{ type: "input_text", text: "<user_shell_command><command>echo '</result>'</command><result></result>\n</result></user_shell_command>" }],
        }),
        s,
      ),
    ).toEqual([{ id: "sh-3", at, role: "shell", input: "echo '</result>'", output: "</result>" }]);

    // Regular user prompt mentioning <user_shell_command> remains role: "user"
    expect(
      codexMessagesFromLine(
        line("event_msg", {
          type: "item_completed",
          item: { type: "UserMessage", id: "u-mention", content: [{ type: "input_text", text: "explain <user_shell_command> format" }] },
        }),
        s,
      ),
    ).toEqual([{ id: "u-mention", at, role: "user", text: "explain <user_shell_command> format" }]);
  });
});

describe("readLast and readAppended with newCodexScan", () => {
  test("reads full rollout conversation and resets cleanly when truncated", async () => {
    const file = join(tmp, "rollout.jsonl");
    const t1 = "2026-12-11T10:00:00.000Z";
    const t2 = "2026-12-11T10:00:01.000Z";
    const t3 = "2026-12-11T10:00:02.000Z";
    const t4 = "2026-12-11T10:00:04.000Z";
    const lines = [
      line("session_meta", { id: "sess-1", cwd: DIR }, t1),
      line("turn_context", { cwd: DIR, model: "gpt-6.2-astra", effort: "high" }, t1),
      line("event_msg", { type: "item_completed", item: { type: "UserMessage", id: "u1", content: [{ type: "input_text", text: "Check files" }] } }, t1),
      line("response_item", { type: "function_call", call_id: "c1", name: "exec_command", arguments: '{"cmd":"ls"}' }, t2),
      line("response_item", { type: "function_call_output", call_id: "c1", output: "Process exited with code 0\nOutput:\nREADME.md" }, t3),
      line("response_item", { type: "message", id: "a1", role: "assistant", content: [{ type: "output_text", text: "Found README.md." }] }, t3),
      line("event_msg", { type: "task_complete", duration_ms: 3000 }, t4),
    ];
    writeFileSync(file, lines.join("\n") + "\n");

    const scan = newCodexScan(DIR);
    const msgs = mergeById([], readAppended(file, scan));
    expect(msgs.map((m) => [m.id, m.role])).toEqual([
      ["u1", "user"],
      ["c1", "tool"],
      ["a1", "assistant"],
    ]);
    expect((msgs[1] as any).output).toContain("README.md");
    expect((msgs[2] as any).durationMs).toBe(3000);
    expect((msgs[2] as any).model).toBe("gpt-6.2-astra");

    const last2 = await readLast(file, newCodexScan(DIR), 2);
    expect(last2.map((m) => m.id)).toEqual(["c1", "a1"]);

    // Rewrite shorter resets codexModel/codexTotals and starts over
    writeFileSync(
      file,
      line("event_msg", { type: "item_completed", item: { type: "UserMessage", id: "u2", content: [{ type: "input_text", text: "Fresh" }] } }, t1) + "\n",
    );
    const resetMsgs = readAppended(file, scan);
    expect(resetMsgs).toEqual([{ id: "u2", at: Date.parse(t1), role: "user", text: "Fresh" }]);
    expect(scan.codexModel).toBeUndefined();
  });
});

describe("codexLastReplied", () => {
  test("returns latest non-empty assistant response_item timestamp, skipping empty/non-assistant/tool items", () => {
    const file = join(tmp, "replied-basic.jsonl");
    const t1 = "2026-12-11T10:00:01.000Z";
    const t2 = "2026-12-11T10:00:05.000Z";
    const t3 = "2026-12-11T10:00:09.000Z";
    writeFileSync(
      file,
      [
        line("event_msg", { type: "item_completed", item: { type: "UserMessage", content: [{ type: "input_text", text: "hi" }] } }, t1),
        line("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: "first" }] }, t1),
        line("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: "second" }] }, t2),
        line("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: "   \n " }] }, t3),
        line("response_item", { type: "message", role: "assistant", content: [{ type: "reasoning", text: "thinking" }] }, t3),
        line("response_item", { type: "message", role: "user", content: [{ type: "input_text", text: "follow up" }] }, t3),
        line("response_item", { type: "function_call", call_id: "c1", name: "exec_command", arguments: "{}" }, t3),
        line("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: "bad ts" }] }, "not-a-date"),
      ].join("\n") + "\n",
    );
    expect(codexLastReplied(file)).toBe(Date.parse(t2));
    expect(codexLastReplied(join(tmp, "missing.jsonl"))).toBeUndefined();
    expect(codexLastReplied("")).toBeUndefined();

    const emptyFile = join(tmp, "replied-empty.jsonl");
    writeFileSync(emptyFile, "");
    expect(codexLastReplied(emptyFile)).toBeUndefined();
  });

  test("caches by (file, mtimeMs, size) and invalidates on append or rewrite", () => {
    const file = join(tmp, "replied-cache.jsonl");
    const t1 = "2026-12-11T11:00:00.000Z";
    const t2 = "2026-12-11T11:05:00.000Z";
    writeFileSync(file, line("event_msg", { type: "item_completed", item: { type: "UserMessage", content: "hi" } }, t1) + "\n");

    expect(codexLastReplied(file)).toBeUndefined();
    const spy = spyOn(fs, "openSync");
    try {
      expect(codexLastReplied(file)).toBeUndefined();
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }

    appendFileSync(file, line("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }, t1) + "\n");
    expect(codexLastReplied(file)).toBe(Date.parse(t1));

    const spy2 = spyOn(fs, "openSync");
    try {
      expect(codexLastReplied(file)).toBe(Date.parse(t1));
      expect(spy2).not.toHaveBeenCalled();
    } finally {
      spy2.mockRestore();
    }

    writeFileSync(file, line("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: "updated" }] }, t2) + "\n");
    utimesSync(file, 4000, 4000);
    expect(codexLastReplied(file)).toBe(Date.parse(t2));
  });

  test("scans backwards past >64 KB chunk boundaries", () => {
    const t1 = "2026-12-11T12:00:00.000Z";
    const t2 = "2026-12-11T12:05:00.000Z";
    const f1 = join(tmp, "replied-far.jsonl");
    writeFileSync(
      f1,
      [
        line("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: "earlier reply" }] }, t1),
        line("response_item", { type: "function_call_output", call_id: "c1", output: "é".repeat(70 * 1024) }, t2),
      ].join("\n") + "\n",
    );
    expect(codexLastReplied(f1)).toBe(Date.parse(t1));

    const f2 = join(tmp, "replied-huge.jsonl");
    writeFileSync(
      f2,
      [
        line("event_msg", { type: "item_completed", item: { type: "UserMessage", content: "hi" } }, t1),
        line("response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text: "🚀".repeat(25 * 1024) }] }, t2),
      ].join("\n") + "\n",
    );
    expect(codexLastReplied(f2)).toBe(Date.parse(t2));
  });
});
