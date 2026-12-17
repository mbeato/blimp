import { afterAll, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agyLastReplied, agyMessagesFromLine, agyStepResolved, agyTranscriptPath, newAgyScan } from "../src/agychat";
import { mergeById, readAppended, readLast } from "../src/chat";

const tmp = mkdtempSync(join(tmpdir(), "blimp-agychat-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const FIXTURE = join(import.meta.dir, "fixtures", "agychat", "transcript_full.jsonl");
const DIR = "/home/u/proj";
const T = "2026-12-01T10:00:00Z";
const at = Date.parse(T);
const line = (o: object) => JSON.stringify({ status: "DONE", created_at: T, ...o });
const userInput = (step: number, text: string) =>
  line({ step_index: step, source: "USER_EXPLICIT", type: "USER_INPUT", content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: x.\n</ADDITIONAL_METADATA>` });
const reply = (step: number, o: object) => line({ step_index: step, source: "MODEL", type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", ...o });
const result = (step: number, content: string, o: object = {}) =>
  line({ step_index: step, source: "MODEL", type: "GENERIC", content: `Created At: 2026-12-01T11:00:00+01:00\nCompleted At: 2026-12-01T11:00:01+01:00\n${content}`, ...o });
const call = (name: string, args: object) => reply(4, { tool_calls: [{ name, args }] });

describe("agyMessagesFromLine", () => {
  test("what you typed is a user message, without agy's wrapper and notes", () => {
    const s = newAgyScan(DIR);
    expect(agyMessagesFromLine(userInput(0, "first line\nsecond line"), s)).toEqual([{ id: "s0", at, role: "user", text: "first line\nsecond line" }]);
    // A prompt logged without the wrapper is shown as logged.
    expect(agyMessagesFromLine(line({ step_index: 1, type: "USER_INPUT", content: "plain words" }), s)).toEqual([{ id: "s1", at, role: "user", text: "plain words" }]);
    expect(agyMessagesFromLine(userInput(2, "  "), s)).toEqual([]);
  });

  test("a reply's text is an assistant message; its thinking is not shown, an empty text is no message", () => {
    const s = newAgyScan(DIR);
    expect(agyMessagesFromLine(reply(3, { content: "Done. **All** green.", thinking: "hmm" }), s)).toEqual([{ id: "s3", at, role: "assistant", text: "Done. **All** green.", model: "gemini-4-neon" }]);
    expect(agyMessagesFromLine(reply(4, { content: "", thinking: "hmm" }), s)).toEqual([]);
  });

  test("agy's system notes are not shown; a compaction is the one 'Session compacted' line", () => {
    const s = newAgyScan(DIR);
    expect(agyMessagesFromLine(line({ step_index: 1, source: "SYSTEM_SDK", type: "SYSTEM_MESSAGE", content: "The following is a <SYSTEM_MESSAGE> …" }), s)).toEqual([]);
    expect(agyMessagesFromLine(line({ step_index: 3, source: "SYSTEM", type: "CHECKPOINT", content: "# Resuming from a compaction\n…" }), s)).toEqual([{ id: "s3", at, role: "compacted" }]);
  });

  test("lines that aren't JSON, unknown types and a result with no call are skipped", () => {
    const s = newAgyScan(DIR);
    expect(agyMessagesFromLine("not json", s)).toEqual([]);
    expect(agyMessagesFromLine('{"type":"USER_INPUT","step_ind', s)).toEqual([]);
    expect(agyMessagesFromLine("null", s)).toEqual([]);
    expect(agyMessagesFromLine(line({ step_index: 5, type: "SOMETHING_NEW", content: "x" }), s)).toEqual([]);
    expect(agyMessagesFromLine(result(6, "orphan"), s)).toEqual([]);
  });

  test("run_command reads like Claude's Bash: the command, agy's own summary as its title", () => {
    const s = newAgyScan(DIR);
    expect(agyMessagesFromLine(call("run_command", { CommandLine: "bun test\necho more", WaitMsBeforeAsync: 5000, toolSummary: "  Run the tests " }), s)).toEqual([
      { id: "s4c0", at, role: "tool", name: "Bash", summary: "Ran `bun test`", title: "Run the tests", input: "bun test\necho more" },
    ]);
    const [bare] = agyMessagesFromLine(call("run_command", { CommandLine: "ls" }), newAgyScan(DIR));
    expect("title" in bare).toBe(false);
  });

  test("files, the web and agents read like Claude's Read, Edit, Write, a web search and an Agent call", () => {
    const one = (name: string, args: object) => agyMessagesFromLine(call(name, args), newAgyScan(DIR))[0] as any;
    expect(one("read_file", { Path: "/home/u/proj/src/a.ts", StartLine: 1, EndLine: 9 })).toMatchObject({ name: "Read", summary: "Read src/a.ts" });
    expect(one("edit_file", { Path: "/home/u/proj/a.ts", Target: "x", Replacement: "y" })).toMatchObject({ name: "Edit", summary: "Edited a.ts" });
    expect(one("edit_file", { Path: "/elsewhere/b.ts", Edits: [{ Target: "x", Replacement: "y" }] })).toMatchObject({ name: "Edit", summary: "Edited /elsewhere/b.ts" });
    expect(one("write_file", { Path: "/home/u/proj/new.md", Content: "hi", Overwrite: false })).toMatchObject({ name: "Write", summary: "Wrote new.md" });
    expect(one("search_web", { query: "bun sqlite wal" })).toMatchObject({ name: "WebSearch", summary: "Searched for bun sqlite wal" });
    expect(one("invoke_subagent", { Role: "Review the parser", TypeName: "code-reviewer", Prompt: "…" })).toMatchObject({ name: "Agent", summary: "Agent: Review the parser" });
    const read = one("read_file", { Path: "/home/u/proj/a.ts" });
    expect(JSON.parse(read.input)).toEqual({ Path: "/home/u/proj/a.ts" });
  });

  test("agy's other tools keep their names and get plain words of their own", () => {
    const one = (name: string, args: object) => agyMessagesFromLine(call(name, args), newAgyScan(DIR))[0] as any;
    expect(one("manage_task", { Action: "status", TaskId: "t-1" })).toMatchObject({ name: "manage_task", summary: "Checked a task" });
    expect(one("manage_task", { Action: "kill", TaskId: "t-1" })).toMatchObject({ summary: "Stopped a task" });
    expect(one("manage_task", { Action: "list" })).toMatchObject({ summary: "Listed tasks" });
    expect(one("update_steps", { steps: [{ title: "a", status: "done" }] })).toMatchObject({ name: "update_steps", summary: "Updated the steps" });
    expect(one("send_message", { Recipient: "r", Message: "m" })).toMatchObject({ name: "send_message", summary: "Sent a message" });
    expect(one("ask_question", { questions: [{ question: "q", options: [], is_multi_select: false }] })).toMatchObject({ name: "ask_question", summary: "Asked a question" });
    expect(one("ask_question", { questions: [{}, {}] })).toMatchObject({ summary: "Asked 2 questions" });
    expect(one("ask_question", { questions: JSON.stringify([{ question: "q1" }, { question: "q2" }]) })).toMatchObject({ summary: "Asked 2 questions" });
    expect(one("ask_question", { questions: JSON.stringify([{ question: "q1" }]) })).toMatchObject({ summary: "Asked a question" });
    expect(one("ask_question", { questions: "bad-json" })).toMatchObject({ summary: "Asked a question" });
    expect(one("manage_subagents", { Action: "list" })).toMatchObject({ name: "manage_subagents", summary: "Listed agents" });
    expect(one("call_mcp_tool", { ServerName: "maps", ToolName: "find_place", Arguments: {} })).toMatchObject({ name: "call_mcp_tool", summary: "Called maps: find_place" });
    expect(one("brand_new_tool", { x: 1 })).toMatchObject({ name: "brand_new_tool", summary: "brand_new_tool" });
  });

  test("a reply's text comes before its calls; each call's result fills it in, in order, under the same id", () => {
    const s = newAgyScan(DIR);
    const calls = agyMessagesFromLine(
      reply(4, {
        content: "Looking.",
        tool_calls: [
          { name: "read_file", args: { Path: "/home/u/proj/a.ts" } },
          { name: "read_file", args: { Path: "/home/u/proj/b.ts" } },
          { name: "run_command", args: { CommandLine: "ls" } },
        ],
      }),
      s,
    );
    expect(calls.map((m) => [m.id, m.role, (m as any).summary])).toEqual([
      ["s4", "assistant", undefined],
      ["s4c0", "tool", "Read a.ts"],
      ["s4c1", "tool", "Read b.ts"],
      ["s4c2", "tool", "Ran `ls`"],
    ]);
    const doneAt = Date.parse("2026-12-01T11:00:01+01:00");
    expect(agyMessagesFromLine(result(5, "1: aaa"), s)).toEqual([{ ...calls[1], output: "1: aaa", doneAt }]);
    expect(agyMessagesFromLine(result(6, "1: bbb"), s)).toEqual([{ ...calls[2], output: "1: bbb", doneAt }]);
    expect(agyMessagesFromLine(result(7, "Command exited with code 0."), s)).toEqual([{ ...calls[3], output: "Command exited with code 0.", doneAt }]);
    // Each result is used once.
    expect(agyMessagesFromLine(result(7, "again"), s)).toEqual([]);
  });

  test("an errored or cancelled tool is marked failed, with agy's error first", () => {
    const doneAt = Date.parse("2026-12-01T11:00:01+01:00");
    const s = newAgyScan(DIR);
    const [edit] = agyMessagesFromLine(call("edit_file", { Path: "/home/u/proj/a.ts", Target: "x", Replacement: "y" }), s);
    expect(agyMessagesFromLine(result(5, "", { status: "ERROR", error: "target not found" }), s)).toEqual([{ ...edit, output: "target not found", error: true, doneAt }]);
    const s2 = newAgyScan(DIR);
    const [cmd] = agyMessagesFromLine(call("run_command", { CommandLine: "sleep 9" }), s2);
    expect(agyMessagesFromLine(result(5, "partial output", { status: "CANCELED" }), s2)).toEqual([{ ...cmd, output: "partial output", error: true, doneAt }]);
  });

  test("a command agy put in the background has its 'running' result as its output", () => {
    const s = newAgyScan(DIR);
    const [cmd] = agyMessagesFromLine(call("run_command", { CommandLine: "sleep 60" }), s);
    const content = "Tool is running as a background task with task id: t-16\nTask Description: sleep 60";
    expect(agyMessagesFromLine(line({ step_index: 5, type: "GENERIC", status: "RUNNING", content: "Created At: 2026-12-01T11:00:00+01:00\n" + content }), s)).toEqual([{ ...cmd, output: content, doneAt: at }]);
  });

  test("times come from created_at", () => {
    const s = newAgyScan(DIR);
    const [m] = agyMessagesFromLine(line({ step_index: 0, type: "USER_INPUT", created_at: "2026-12-01T10:00:05Z", content: "hi" }), s);
    expect(m.at).toBe(Date.parse("2026-12-01T10:00:05Z"));
    const [none] = agyMessagesFromLine(line({ step_index: 1, type: "USER_INPUT", created_at: "", content: "hi" }), s);
    expect(none.at).toBe(0);
  });
});

describe("errors and messages from other conversations", () => {
  test("a reply agy's safety filter blocked is one notice in a person's words", () => {
    const s = newAgyScan(DIR);
    const blocked = "A response attempt was blocked by content safety filters: This request was blocked by Gemini's filters.";
    expect(agyMessagesFromLine(line({ step_index: 3, source: "SYSTEM", type: "ERROR_MESSAGE", error: blocked, content: "Error: " + blocked }), s)).toEqual([
      { id: "s3", at, role: "notice", kind: "error", text: "Gemini blocked this reply (safety filter)" },
    ]);
  });

  test("any other error: its first line, without addresses, cut", () => {
    const s = newAgyScan(DIR);
    const e = 'API error (attempt 1): request failed: Post "https://example.invalid/v1/models:streamGenerateContent?alt=sse": read tcp [2001:db8::1]:51234->[2001:db8::2]:443: connection reset by 10.0.0.7:443\nmore detail';
    expect(agyMessagesFromLine(line({ step_index: 4, source: "SYSTEM", type: "ERROR_MESSAGE", error: e }), s)).toEqual([
      { id: "s4", at, role: "notice", kind: "error", text: 'Antigravity error: API error (attempt 1): request failed: Post "": read tcp ->: connection reset by' },
    ]);
    const long = "x".repeat(400);
    const [m] = agyMessagesFromLine(line({ step_index: 5, source: "SYSTEM", type: "ERROR_MESSAGE", error: long }), s) as any[];
    expect(m.text.length).toBe("Antigravity error: ".length + 200);
  });

  test("a reply with an error and no text is a notice; the same error again right after is not shown twice", () => {
    const s = newAgyScan(DIR);
    const e = "transport error (Unavailable, HTTP 503): The service is currently unavailable.";
    expect(agyMessagesFromLine(reply(6, { content: "", error: e }), s)).toEqual([{ id: "s6", at, role: "notice", kind: "error", text: "Antigravity error: " + e }]);
    expect(agyMessagesFromLine(line({ step_index: 7, source: "SYSTEM", type: "ERROR_MESSAGE", error: "API error (attempt 2): " + e }), s)).toHaveLength(1);
    const t = newAgyScan(DIR);
    agyMessagesFromLine(reply(1, { content: "", error: e }), t);
    expect(agyMessagesFromLine(reply(2, { content: "", error: e }), t)).toEqual([]);
    // A reply with text and an error shows its text.
    expect(agyMessagesFromLine(reply(8, { content: "Partial answer.", error: e }), newAgyScan(DIR))).toEqual([{ id: "s8", at, role: "assistant", text: "Partial answer.", model: "gemini-4-neon" }]);
  });

  test("a command you declined reads as declined, not agy's instructions to the model", () => {
    const doneAt = Date.parse("2026-12-01T11:00:01+01:00");
    const s = newAgyScan(DIR);
    const [cmd] = agyMessagesFromLine(call("run_command", { CommandLine: "printf x > y" }), s);
    const err = 'permission check failed for unsandboxed "printf x > y": user denied permission to run command:\nprintf x > y\nDo not attempt to circumvent this denial.';
    expect(agyMessagesFromLine(result(5, "Encountered error in step execution: " + err, { status: "ERROR", error: err }), s)).toEqual([{ ...cmd, output: "You declined this command", error: true, doneAt }]);
  });

  test("a message from another conversation and a background task update are folded notices; hook text is not shown", () => {
    const s = newAgyScan(DIR);
    const wrap = (inner: string) => `The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n${inner}\n</SYSTEM_MESSAGE>`;
    const peer = wrap("[Message] timestamp=2026-12-01T10:00:00Z sender=0000aaaa-1111-2222-3333-444455556666 priority=MESSAGE_PRIORITY_HIGH content=The review is done.\nTwo small fixes.");
    expect(agyMessagesFromLine(line({ step_index: 9, source: "SYSTEM", type: "SYSTEM_MESSAGE", content: peer }), s)).toEqual([
      { id: "s9", at, role: "notice", kind: "peer", text: "Message from another session", body: "The review is done.\nTwo small fixes." },
    ]);
    const task = wrap('[Message] timestamp=2026-12-01T10:00:00Z sender=0000aaaa-1111-2222-3333-444455556666/task-16 priority=MESSAGE_PRIORITY_HIGH content=Task id "x/task-16" finished');
    expect(agyMessagesFromLine(line({ step_index: 10, source: "SYSTEM", type: "SYSTEM_MESSAGE", content: task }), s)).toEqual([
      { id: "s10", at, role: "notice", kind: "peer", text: "Background task update", body: 'Task id "x/task-16" finished' },
    ]);
    const hook = wrap("The following system message was injected by a PreInvocation hook:\nnotes");
    expect(agyMessagesFromLine(line({ step_index: 11, source: "SYSTEM_SDK", type: "SYSTEM_MESSAGE", content: hook }), s)).toEqual([]);
    expect(agyMessagesFromLine(line({ step_index: 12, source: "SYSTEM_SDK", type: "SYSTEM_MESSAGE", content: peer }), s)).toEqual([]);
  });
});

describe("reading an agy transcript", () => {
  test("the whole fixture as the chat shows it", () => {
    const list = mergeById([], readAppended(FIXTURE, newAgyScan(DIR)));
    expect(list.map((m) => [m.id, m.role, m.role === "tool" ? `${m.summary}${m.error ? " (failed)" : ""}` : "text" in m ? m.text : ""])).toEqual([
      ["s0", "user", "Count the words in notes.txt\nand tell me."],
      ["s2c0", "tool", "Read notes.txt"],
      ["s2c1", "tool", "Ran `wc -w notes.txt`"],
      ["s5", "assistant", "notes.txt has **3** words."],
      ["s6", "compacted", ""],
      ["s7", "user", "Fix the typo in a.ts"],
      ["s8", "assistant", "Fixing it now."],
      ["s8c0", "tool", "Edited a.ts (failed)"],
      ["s10", "assistant", "The typo isn't there any more."],
    ]);
    const cmd = list.find((m) => m.id === "s2c1") as any;
    expect(cmd.output).toBe("Command exited with code 0.\n\nCommand output:\n3 notes.txt");
    expect(cmd.title).toBe("Count the words");
  });

  test("a half-written last line is read once it ends", () => {
    const file = join(tmp, "half.jsonl");
    const all = readFileSync(FIXTURE, "utf8");
    const cut = all.indexOf("\n", all.indexOf('"step_index":5')) - 20; // inside step 5's line
    writeFileSync(file, all.slice(0, cut));
    const s = newAgyScan(DIR);
    expect(readAppended(file, s).map((m) => m.id)).toEqual(["s0", "s2c0", "s2c1", "s2c0", "s2c1"]);
    appendFileSync(file, all.slice(cut));
    expect(readAppended(file, s).map((m) => m.id)).toEqual(["s5", "s6", "s7", "s8", "s8c0", "s8c0", "s10"]);
    expect(readAppended(file, s)).toEqual([]);
  });

  test("readLast keeps only the last n messages, results still paired with their calls", async () => {
    const list = await readLast(FIXTURE, newAgyScan(DIR), 3);
    expect(list.map((m) => m.id)).toEqual(["s8", "s8c0", "s10"]);
    expect((list[1] as any).error).toBe(true);
    // A chunk smaller than a line: the same messages.
    const small = await readLast(FIXTURE, newAgyScan(DIR), 200, 100);
    expect(small).toEqual(mergeById([], readAppended(FIXTURE, newAgyScan(DIR))));
  });

  test("a file rewritten shorter is read again from the start", () => {
    const file = join(tmp, "rewritten.jsonl");
    copyFileSync(FIXTURE, file);
    const s = newAgyScan(DIR);
    readAppended(file, s);
    writeFileSync(file, userInput(0, "new start") + "\n");
    expect(readAppended(file, s)).toEqual([{ id: "s0", at, role: "user", text: "new start" }]);
  });
});

describe("agyTranscriptPath", () => {
  const logs = (dir: string, id: string) => join(dir, "brain", id, ".system_generated", "logs");

  test("the full transcript, else the short one, else none", () => {
    const dir = join(tmp, "agydata");
    mkdirSync(logs(dir, "conv-a"), { recursive: true });
    writeFileSync(join(logs(dir, "conv-a"), "transcript.jsonl"), "");
    expect(agyTranscriptPath("conv-a", dir)).toBe(join(logs(dir, "conv-a"), "transcript.jsonl"));
    writeFileSync(join(logs(dir, "conv-a"), "transcript_full.jsonl"), "");
    expect(agyTranscriptPath("conv-a", dir)).toBe(join(logs(dir, "conv-a"), "transcript_full.jsonl"));
    expect(agyTranscriptPath("conv-b", dir)).toBeUndefined();
  });

  test("an id that isn't a plain name is no path", () => {
    expect(agyTranscriptPath("../x", tmp)).toBeUndefined();
    expect(agyTranscriptPath("..", tmp)).toBeUndefined();
    expect(agyTranscriptPath("", tmp)).toBeUndefined();
  });
});

describe("agy chat polish: diffs, doneAt, model, effort, cost, invoke_subagent", () => {
  test("edit_file (single and Edits) and write_file produce diff previews", () => {
    const s = newAgyScan(DIR);
    const [single] = agyMessagesFromLine(
      call("edit_file", {
        Path: "/home/u/proj/src/a.ts",
        Target: "k1\nk2\nk3\nold\nk4\nk5\nk6",
        Replacement: "k1\nk2\nk3\nnew\nk4\nk5\nk6",
      }),
      s,
    ) as any[];
    expect(single.diff).toEqual({
      file: "src/a.ts",
      path: "/home/u/proj/src/a.ts",
      added: 1,
      removed: 1,
      lines: [" k2", " k3", "-old", "+new", " k4", " k5"],
    });

    const [multi] = agyMessagesFromLine(
      call("edit_file", {
        Path: "/elsewhere/b.ts",
        Edits: [
          { Target: "a", Replacement: "b" },
          { Target: "c", Replacement: "d\ne" },
        ],
      }),
      newAgyScan(DIR),
    ) as any[];
    expect(multi.diff).toEqual({
      file: "/elsewhere/b.ts",
      path: "/elsewhere/b.ts",
      added: 3,
      removed: 2,
      lines: ["-a", "+b", "@@ ... @@", "-c", "+d", "+e"],
    });

    const body = Array.from({ length: 45 }, (_, i) => `row ${i}`).join("\n");
    const [write] = agyMessagesFromLine(
      call("write_file", { Path: "/home/u/proj/new.md", Content: body }),
      newAgyScan(DIR),
    ) as any[];
    expect(write.diff.file).toBe("new.md");
    expect(write.diff.added).toBe(45);
    expect(write.diff.removed).toBe(0);
    expect(write.diff.lines).toHaveLength(40);
    expect(write.diff.more).toBe(5);
  });

  test("model normalization, effort extraction, and cumulative cost including CHECKPOINT", () => {
    const s = newAgyScan(DIR);
    s.prices = {};
    // gemini-4-neon: input=3, output=15, cacheRead=0.15 ($/M)
    const [m1] = agyMessagesFromLine(
      reply(1, { model: "gemini-4-neon-high", content: "Hi", input_tokens: 1_000_000, output_tokens: 100_000, cache_read_tokens: 2_000_000 }),
      s,
    ) as any[];
    expect(m1.model).toBe("gemini-4-neon");
    expect(s.effort).toBe("high");
    // 1M*3 + 0.1M*15 + 2M*0.15 = 3 + 1.5 + 0.3 = 4.8
    expect(s.cost).toBeCloseTo(4.8, 6);

    // CHECKPOINT has no model field: inherits s.agyModel ("gemini-4-neon").
    agyMessagesFromLine(
      line({ step_index: 2, source: "SYSTEM", type: "CHECKPOINT", content: "compacted", input_tokens: 500_000, output_tokens: 0, cache_read_tokens: 0 }),
      s,
    );
    expect(s.cost).toBeCloseTo(4.8 + 1.5, 6);

    // -tiered-xhigh strips both -tiered and -xhigh for model, extracts xhigh for effort.
    // gemini-4-hydrogen: input=1.5, output=7.5, cacheRead=0.075 ($/M)
    const [m2] = agyMessagesFromLine(
      reply(3, { model: "gemini-4-hydrogen-tiered-xhigh", content: "Next", input_tokens: 1_000_000, output_tokens: 0, cache_read_tokens: 0 }),
      s,
    ) as any[];
    expect(m2.model).toBe("gemini-4-hydrogen");
    expect(s.effort).toBe("xhigh");
    expect(s.cost).toBeCloseTo(4.8 + 1.5 + 1.5, 6);
  });

  test("invoke_subagent captures role and extracts conversationId from GENERIC result; non-agent tools do not", () => {
    const s = newAgyScan(DIR);
    const [ag] = agyMessagesFromLine(
      call("invoke_subagent", { Role: "implementer", TypeName: "coder", Prompt: "build" }),
      s,
    ) as any[];
    expect(ag.agent).toEqual({ role: "implementer" });
    const [res] = agyMessagesFromLine(
      result(5, '{"conversationId": "conv-sub-123", "status": "ok"}'),
      s,
    ) as any[];
    expect(res.agent).toEqual({ role: "implementer", id: "conv-sub-123", async: true });

    // Compact transcript.jsonl quotes string args; unquote cleanly and fall back to TypeName when Role is omitted.
    const s2 = newAgyScan(DIR);
    const [ag2] = agyMessagesFromLine(call("invoke_subagent", { TypeName: '"code-reviewer"' }), s2) as any[];
    expect(ag2.agent).toEqual({ role: "code-reviewer" });
    expect(ag2.summary).toBe("Agent: code-reviewer");

    // A non-agent tool whose output happens to contain "conversationId" does not get agent metadata.
    const s3 = newAgyScan(DIR);
    agyMessagesFromLine(call("read_file", { Path: "/home/u/proj/a.json" }), s3);
    const [readRes] = agyMessagesFromLine(result(5, '{"conversationId": "nope"}'), s3) as any[];
    expect("agent" in readRes).toBe(false);
  });

  test("GENERIC doneAt parses Completed At header and falls back to created_at (ignoring body text)", () => {
    const s = newAgyScan(DIR);
    agyMessagesFromLine(call("run_command", { CommandLine: "echo hi" }), s);
    const [res] = agyMessagesFromLine(
      line({
        step_index: 5,
        type: "GENERIC",
        created_at: "2026-12-01T10:00:09Z",
        content: "Created At: 2026-12-01T11:00:00+01:00\nCompleted At: 2026-12-01T11:00:05+01:00\nCompleted At: 2099-01-01T00:00:00Z",
      }),
      s,
    ) as any[];
    expect(res.doneAt).toBe(Date.parse("2026-12-01T11:00:05+01:00"));

    const s2 = newAgyScan(DIR);
    agyMessagesFromLine(call("run_command", { CommandLine: "echo hi" }), s2);
    const [res2] = agyMessagesFromLine(
      line({
        step_index: 5,
        type: "GENERIC",
        created_at: "2026-12-01T10:00:09Z",
        content: "Created At: 2026-12-01T11:00:00+01:00\noutput without completed header",
      }),
      s2,
    ) as any[];
    expect(res2.doneAt).toBe(Date.parse("2026-12-01T10:00:09Z"));
  });
});

describe("agyLastReplied", () => {
  function writeLog(dir: string, id: string, lines: object[], name = "transcript.jsonl") {
    const logs = join(dir, "brain", id, ".system_generated", "logs");
    mkdirSync(logs, { recursive: true });
    const file = join(logs, name);
    writeFileSync(file, lines.map((o) => JSON.stringify(o)).join("\n") + "\n");
    return file;
  }

  test("returns latest non-empty PLANNER_RESPONSE created_at, skipping tool-only and empty replies", () => {
    const dir = join(tmp, "replied-basic");
    const t1 = "2026-12-01T10:00:01.000Z";
    const t2 = "2026-12-01T10:00:05.500Z";
    const t3 = "2026-12-01T10:00:09.000Z";
    writeLog(dir, "c1", [
      { step_index: 1, type: "USER_INPUT", created_at: t1, content: "hi" },
      { step_index: 2, type: "PLANNER_RESPONSE", created_at: t1, content: "first reply" },
      { step_index: 3, type: "PLANNER_RESPONSE", created_at: t2, content: "second reply" },
      { step_index: 4, type: "PLANNER_RESPONSE", created_at: t3, content: "   " },
      { step_index: 5, type: "PLANNER_RESPONSE", created_at: t3, tool_calls: [{ name: "run_command", args: {} }] },
      { step_index: 6, type: "GENERIC", created_at: t3, content: "tool output" },
      { step_index: 7, type: "ERROR_MESSAGE", created_at: t3, error: "boom" },
    ]);
    expect(agyLastReplied("c1", dir)).toBe(Date.parse(t2));

    // Only USER_INPUT / tool-only -> undefined
    writeLog(dir, "c-none", [
      { step_index: 1, type: "USER_INPUT", created_at: t1, content: "hi" },
      { step_index: 2, type: "PLANNER_RESPONSE", created_at: t2, tool_calls: [{ name: "read_file" }] },
    ]);
    expect(agyLastReplied("c-none", dir)).toBeUndefined();

    // Unsafe or missing conversation ids rejected
    expect(agyLastReplied("", dir)).toBeUndefined();
    expect(agyLastReplied(".", dir)).toBeUndefined();
    expect(agyLastReplied("..", dir)).toBeUndefined();
    expect(agyLastReplied("../etc", dir)).toBeUndefined();
    expect(agyLastReplied("missing-id", dir)).toBeUndefined();
  });

  test("falls back to transcript_full.jsonl when transcript.jsonl is absent", () => {
    const dir = join(tmp, "replied-fallback");
    const t = "2026-12-02T12:00:00.000Z";
    writeLog(dir, "c-full", [{ step_index: 1, type: "PLANNER_RESPONSE", created_at: t, content: "from full" }], "transcript_full.jsonl");
    expect(agyLastReplied("c-full", dir)).toBe(Date.parse(t));
  });

  test("caches by (file, mtimeMs, size) and invalidates when appended", () => {
    const dir = join(tmp, "replied-cache");
    const t1 = "2026-12-03T08:00:00.000Z";
    const t2 = "2026-12-03T08:05:00.000Z";
    const file = writeLog(dir, "c-cache", [{ step_index: 1, type: "USER_INPUT", created_at: t1, content: "hi" }]);

    // Negative cache hit when stat is unchanged
    expect(agyLastReplied("c-cache", dir)).toBeUndefined();
    const spy = spyOn(fs, "openSync");
    try {
      expect(agyLastReplied("c-cache", dir)).toBeUndefined();
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }

    // Append reply -> cache invalidated
    appendFileSync(file, JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", created_at: t1, content: "hello" }) + "\n");
    expect(agyLastReplied("c-cache", dir)).toBe(Date.parse(t1));

    const spy2 = spyOn(fs, "openSync");
    try {
      expect(agyLastReplied("c-cache", dir)).toBe(Date.parse(t1));
      expect(spy2).not.toHaveBeenCalled();
    } finally {
      spy2.mockRestore();
    }

    // Rewrite with newer timestamp and bump mtime
    writeFileSync(file, JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", created_at: t2, content: "newer" }) + "\n");
    utimesSync(file, 3000, 3000);
    expect(agyLastReplied("c-cache", dir)).toBe(Date.parse(t2));
  });

  test("scans across >64 KB chunk boundaries including multi-byte UTF-8 and huge lines", () => {
    const dir = join(tmp, "replied-chunks");
    const t1 = "2026-12-04T09:00:00.000Z";
    const t2 = "2026-12-04T09:10:00.000Z";
    // Earlier PLANNER_RESPONSE before a >64 KB GENERIC output
    writeLog(dir, "c-far", [
      { step_index: 1, type: "PLANNER_RESPONSE", created_at: t1, content: "before big output" },
      { step_index: 2, type: "GENERIC", created_at: t2, content: "é".repeat(70 * 1024) },
    ]);
    expect(agyLastReplied("c-far", dir)).toBe(Date.parse(t1));

    // A >64 KB PLANNER_RESPONSE itself spanning chunk boundary with multi-byte UTF-8
    writeLog(dir, "c-huge-reply", [
      { step_index: 1, type: "USER_INPUT", created_at: t1, content: "ask" },
      { step_index: 2, type: "PLANNER_RESPONSE", created_at: t2, content: "🚀".repeat(25 * 1024) },
    ]);
    expect(agyLastReplied("c-huge-reply", dir)).toBe(Date.parse(t2));
  });
});

describe("agyStepResolved", () => {
  function writeLog(dir: string, id: string, lines: object[], name = "transcript.jsonl") {
    const logs = join(dir, "brain", id, ".system_generated", "logs");
    mkdirSync(logs, { recursive: true });
    const file = join(logs, name);
    writeFileSync(file, lines.map((o) => JSON.stringify(o)).join("\n") + "\n");
    return file;
  }

  test("resolves on exact step DONE or later PLANNER_RESPONSE/USER_INPUT, not sibling GENERIC at step + 1", () => {
    const dir = join(tmp, "resolved-basic");
    writeLog(dir, "c1", [
      { step_index: 1, type: "USER_INPUT", status: "DONE", content: "hi" },
      {
        step_index: 2,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "run_command" }, { name: "read_file" }],
      },
      // Sibling parallel call at step 4 (step + 1) finished while step 3 is still waiting.
      { step_index: 4, type: "GENERIC", status: "DONE", content: "file content" },
      // Step 3 itself only RUNNING (not DONE) must not mark step 3 resolved.
      { step_index: 3, type: "GENERIC", status: "RUNNING", content: "background" },
    ]);
    expect(agyStepResolved("c1", 3, dir)).toBe(false);
    expect(agyStepResolved("c1", 4, dir)).toBe(true);
    expect(agyStepResolved("c1", 99, dir)).toBe(false);

    // Exact step DONE -> true
    writeLog(dir, "c-done", [
      { step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "run_command" }] },
      { step_index: 3, type: "GENERIC", status: "DONE", content: "ok" },
    ]);
    expect(agyStepResolved("c-done", 3, dir)).toBe(true);

    // Later PLANNER_RESPONSE at step + 1 -> true even without GENERIC at step
    writeLog(dir, "c-planner", [
      { step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "run_command" }] },
      { step_index: 4, type: "PLANNER_RESPONSE", status: "DONE", content: "moving on" },
    ]);
    expect(agyStepResolved("c-planner", 3, dir)).toBe(true);

    // Later USER_INPUT at step + 1 -> true
    writeLog(dir, "c-user", [
      { step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "run_command" }] },
      { step_index: 4, type: "USER_INPUT", status: "RUNNING", content: "new prompt" },
    ]);
    expect(agyStepResolved("c-user", 3, dir)).toBe(true);

    // Unsafe or missing ids return false
    expect(agyStepResolved("", 3, dir)).toBe(false);
    expect(agyStepResolved(".", 3, dir)).toBe(false);
    expect(agyStepResolved("..", 3, dir)).toBe(false);
    expect(agyStepResolved("../etc", 3, dir)).toBe(false);
    expect(agyStepResolved("missing", 3, dir)).toBe(false);
    expect(agyStepResolved("c-done", -1, dir)).toBe(false);
  });

  test("falls back to transcript_full.jsonl when transcript.jsonl is absent", () => {
    const dir = join(tmp, "resolved-full");
    writeLog(dir, "c-full", [{ step_index: 5, type: "GENERIC", status: "DONE", content: "ok" }], "transcript_full.jsonl");
    expect(agyStepResolved("c-full", 5, dir)).toBe(true);
    expect(agyStepResolved("c-full", 6, dir)).toBe(false);
  });

  test("caches by (file, mtimeMs, size, step) and invalidates when appended", () => {
    const dir = join(tmp, "resolved-cache");
    const file = writeLog(dir, "c-cache", [
      { step_index: 4, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "run_command" }, { name: "read_file" }] },
      { step_index: 6, type: "GENERIC", status: "DONE", content: "sibling" },
    ]);

    expect(agyStepResolved("c-cache", 5, dir)).toBe(false);
    const spy = spyOn(fs, "openSync");
    try {
      expect(agyStepResolved("c-cache", 5, dir)).toBe(false);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }

    appendFileSync(file, JSON.stringify({ step_index: 5, type: "GENERIC", status: "DONE", content: "done" }) + "\n");
    expect(agyStepResolved("c-cache", 5, dir)).toBe(true);

    const spy2 = spyOn(fs, "openSync");
    try {
      expect(agyStepResolved("c-cache", 5, dir)).toBe(true);
      expect(spy2).not.toHaveBeenCalled();
    } finally {
      spy2.mockRestore();
    }
  });

  test("treats ERROR and CANCELED as terminal at step, and short-circuits on earlier PLANNER_RESPONSE without reading >64KB history", () => {
    const dir = join(tmp, "resolved-terminal-short-circuit");
    writeLog(dir, "c-error", [
      { step_index: 4, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "run_command" }] },
      { step_index: 5, type: "GENERIC", status: "ERROR", error: "boom" },
    ]);
    expect(agyStepResolved("c-error", 5, dir)).toBe(true);

    writeLog(dir, "c-canceled", [
      { step_index: 4, type: "PLANNER_RESPONSE", status: "DONE", tool_calls: [{ name: "run_command" }] },
      { step_index: 5, type: "GENERIC", status: "CANCELED", error: "user denied" },
    ]);
    expect(agyStepResolved("c-canceled", 5, dir)).toBe(true);

    // >64 KB earlier log followed by originating PLANNER_RESPONSE (without DONE/ERROR/CANCELED) at step - 1
    // and a finished parallel GENERIC at step + 1: must return false in a single 64 KB chunk read.
    writeLog(dir, "c-short", [
      { step_index: 1, type: "USER_INPUT", status: "DONE", content: "earlier" },
      { step_index: 2, type: "GENERIC", status: "DONE", content: "x".repeat(90 * 1024) },
      { step_index: 4, type: "PLANNER_RESPONSE", status: "RUNNING", tool_calls: [{ name: "run_command" }, { name: "read_file" }] },
      { step_index: 6, type: "GENERIC", status: "DONE", content: "sibling finished first" },
    ]);
    const readSpy = spyOn(fs, "readSync");
    try {
      expect(agyStepResolved("c-short", 5, dir)).toBe(false);
      expect(readSpy).toHaveBeenCalledTimes(1);
    } finally {
      readSpy.mockRestore();
    }
  });
});
