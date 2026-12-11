import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agyAnswerSteps, agyPendingCall, agyPrompt, agyScreenMeets, agySkipSteps, parseAgyApproval, parseAgyQuestion } from "../src/agyprompt";

const tmp = mkdtempSync(join(tmpdir(), "blimp-agyprompt-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const screen = (f: string) => readFileSync(join(import.meta.dir, "fixtures", "agyprompt", f), "utf8");
const line = (o: object) => JSON.stringify({ source: "MODEL", status: "DONE", created_at: "2026-12-01T10:00:00Z", ...o }) + "\n";
const reply = (step: number, calls: object[]) => line({ step_index: step, type: "PLANNER_RESPONSE", tool_calls: calls });
const run = (CommandLine: string, toolSummary = "Write hello to out.txt") => ({ name: "run_command", args: { CommandLine, WaitMsBeforeAsync: 5000, toolSummary } });
const approval = { kind: "approval" as const, tool: "Bash", step: 5 };

describe("agyPendingCall", () => {
  const file = join(tmp, "log.jsonl");

  test("the call that waits at a step: the reply at N with tool_calls[i], N + 1 + i === step", () => {
    writeFileSync(
      file,
      line({ step_index: 0, type: "USER_INPUT", content: "<USER_REQUEST>\nhi\n</USER_REQUEST>" }) +
        reply(1, [run("ls")]) +
        line({ step_index: 2, type: "GENERIC", content: "done" }) +
        reply(3, [{ name: "read_file", args: { Path: "/x/a" } }, run("printf a"), run("printf b")]),
    );
    expect(agyPendingCall(file, 2)).toEqual(run("ls"));
    expect(agyPendingCall(file, 4)).toEqual({ name: "read_file", args: { Path: "/x/a" } });
    expect(agyPendingCall(file, 6)).toEqual(run("printf b"));
    expect(agyPendingCall(file, 7)).toBeUndefined();
    expect(agyPendingCall(file, 1)).toBeUndefined();
  });

  test("only the log's tail is read: a call further back isn't found", () => {
    writeFileSync(file, reply(1, [run("ls")]) + line({ step_index: 2, type: "GENERIC", content: "x".repeat(300_000) }) + reply(3, [run("pwd")]));
    expect(agyPendingCall(file, 4)).toEqual(run("pwd"));
    expect(agyPendingCall(file, 2)).toBeUndefined();
  });

  test("no file, or a half-written line, is no call", () => {
    expect(agyPendingCall(join(tmp, "missing.jsonl"), 2)).toBeUndefined();
    writeFileSync(file, reply(1, [run("ls")]).slice(0, 40));
    expect(agyPendingCall(file, 2)).toBeUndefined();
  });
});

describe("parseAgyApproval", () => {
  test("the command and the rows, a wrapped row joined", () => {
    expect(parseAgyApproval(screen("approval.txt"))).toEqual({
      command: "printf hello > out.txt",
      rows: [
        { n: 1, label: "Yes, run command" },
        { n: 2, label: "Yes, and always allow in this conversation for commands that start with 'printf hello > out.txt'" },
        { n: 3, label: "Yes, and always allow for commands that start with 'printf hello > out.txt' (Persist to settings.json)" },
        { n: 4, label: "No, cancel" },
      ],
    });
    const wrapped = parseAgyApproval(screen("approval-wrapped.txt"))!;
    expect(wrapped.command).toBe("find . -name '*.log' -newer stamp -print | xargs wc -l | sort -n | tail -20 && echo counted all of the log files");
    expect(wrapped.rows[1]).toEqual({ n: 2, label: "Yes, and always allow for commands that start with 'find . -name '*.log' -newer stamp -print | xargs wc -l' (Persist to settings.json)" });
  });

  test("not an approval screen: undefined", () => {
    expect(parseAgyApproval(screen("working.txt"))).toBeUndefined();
    expect(parseAgyApproval(screen("question-single.txt"))).toBeUndefined();
  });
});

describe("parseAgyQuestion", () => {
  test("which question, its rows, the cursor", () => {
    expect(parseAgyQuestion(screen("question-single.txt"))).toEqual({
      q: 1,
      of: 2,
      rows: [
        { n: 1, label: "apple" },
        { n: 2, label: "pear" },
        { n: 3, label: "Write-in..." },
      ],
      cursor: 1,
    });
  });

  test("multi-select rows say which are ticked", () => {
    expect(parseAgyQuestion(screen("question-multi.txt"))).toEqual({
      q: 1,
      of: 1,
      rows: [
        { n: 1, label: "red", ticked: true },
        { n: 2, label: "blue", ticked: false },
        { n: 3, label: "green", ticked: true },
        { n: 4, label: "Write-in..." },
      ],
      cursor: 3,
    });
  });

  test("the write-in field open, with what's typed in it", () => {
    expect(parseAgyQuestion(screen("question-writing.txt"))).toMatchObject({ q: 1, of: 2, cursor: 3, writing: true, answer: "Lisbon" });
  });

  test("not a question screen: undefined", () => {
    expect(parseAgyQuestion(screen("approval.txt"))).toBeUndefined();
    expect(parseAgyQuestion(screen("working.txt"))).toBeUndefined();
  });
});

describe("agyPrompt", () => {
  test("a command approval: the command, three choices with the screen's digits, never row 3", () => {
    expect(agyPrompt(approval, run("printf hello > out.txt"), screen("approval.txt"))).toEqual({
      kind: "permission",
      tool: "Bash",
      summary: "Write hello to out.txt",
      input: "printf hello > out.txt",
      options: ["Yes, run command", "Yes, and always allow in this conversation", "No, cancel"],
      keys: ["1", "2", "4"],
      answerable: true,
    });
  });

  test("a long command the screen shows only the start of ('… (N lines hidden)') is still the logged call", () => {
    const long = [
      `ssh -o BatchMode=yes builder@build.example 'python3 -c "`,
      "import os, time",
      "t0 = time.time()",
      `names = [n for n in os.listdir(\\"/srv/build/out\\") if n.endswith(\\".tar\\") and not n.startswith(\\"tmp-\\") and \\"partial\\" not in n]`,
      "for n in names:",
      "    print(n, os.path.getsize(n))",
      `print(time.time() - t0)"'`,
    ].join("\n");
    const p = agyPrompt(approval, run(long, "List the build's archives"), screen("approval-hidden.txt"))!;
    expect(p.kind).toBe("permission");
    if (p.kind !== "permission") throw new Error("not a permission");
    expect(p.keys).toEqual(["1", "2", "4"]);
    // The card shows all of it, from the log.
    expect(p.input).toContain("print(time.time() - t0)");
    // Another command with another start isn't it.
    expect(agyPrompt(approval, run(long.replace("builder@", "root@")), screen("approval-hidden.txt"))).toBeUndefined();
    // Nor a shorter one that only is the part shown.
    expect(agyPrompt(approval, run(long.split("\n").slice(0, 3).join("\n")), screen("approval-hidden.txt"))).toBeUndefined();
  });

  test("the row that persists to settings.json is dropped whatever its number", () => {
    const cmd = "find . -name '*.log' -newer stamp -print | xargs wc -l | sort -n | tail -20 && echo counted all of the log files";
    const p = agyPrompt(approval, run(cmd, ""), screen("approval-wrapped.txt"))!;
    expect(p).toMatchObject({ kind: "permission", summary: "Run a command", keys: ["1", "3", "4"] });
    expect(JSON.stringify(p)).not.toContain("Persist");
  });

  test("a risky command says so; a secret in it is taken out", () => {
    const s = screen("approval.txt").replaceAll("printf hello > out.txt", "git push --force API_KEY=abc123secret");
    const p = agyPrompt(approval, run("git push --force API_KEY=abc123secret"), s) as any;
    expect(p.risky).toBe(true);
    expect(p.input).not.toContain("abc123secret");
  });

  test("not answerable here: the screen's command isn't the call's, another tool, no call, no screen", () => {
    expect(agyPrompt(approval, run("printf other > out.txt"), screen("approval.txt"))).toBeUndefined();
    expect(agyPrompt({ kind: "approval", tool: "Write", step: 5 }, run("printf hello > out.txt"), screen("approval.txt"))).toBeUndefined();
    expect(agyPrompt(approval, { name: "write_file", args: { Path: "/x" } }, screen("approval.txt"))).toBeUndefined();
    expect(agyPrompt(approval, undefined, screen("approval.txt"))).toBeUndefined();
    expect(agyPrompt(approval, run("printf hello > out.txt"), screen("working.txt"))).toBeUndefined();
    // A row missing (agy changed its wording): not answerable.
    expect(agyPrompt(approval, run("printf hello > out.txt"), screen("approval.txt").replace("No, cancel", "No"))).toBeUndefined();
  });

  const ask = (questions: object[]) => ({ name: "ask_question", args: { questions } });
  const question = { kind: "question" as const, step: 5 };

  test("questions: single, multi-select, two of them; options as strings or objects", () => {
    const call = ask([
      { question: "Which fruit do you like?", options: ["apple", "pear"], is_multi_select: false },
      { question: "Which drink do you like?", options: [{ label: "tea", description: "hot" }, { label: "milk" }], is_multi_select: true },
    ]);
    expect(agyPrompt(question, call, screen("question-single.txt"))).toEqual({
      kind: "question",
      questions: [
        { question: "Which fruit do you like?", multiSelect: false, options: [{ label: "apple" }, { label: "pear" }] },
        { question: "Which drink do you like?", multiSelect: true, options: [{ label: "tea", description: "hot" }, { label: "milk" }] },
      ],
      answerable: true,
    });
    const multi = ask([{ question: "Which colours do you like?", options: ["red", "blue", "green"], is_multi_select: true }]);
    expect(agyPrompt(question, multi, screen("question-multi.txt"))).toMatchObject({ kind: "question", answerable: true });
  });

  test("a question the screen doesn't show as its call says, or too many options, can't be answered here", () => {
    const other = ask([{ question: "Which fruit do you like?", options: ["plum", "fig"] }, { question: "Which drink do you like?", options: ["tea"] }]);
    expect(agyPrompt(question, other, screen("question-single.txt"))).toMatchObject({ kind: "question", answerable: false });
    const one = ask([{ question: "Which fruit do you like?", options: ["apple", "pear"] }]);
    expect(agyPrompt(question, one, screen("question-single.txt"))).toMatchObject({ answerable: false }); // the screen says 1/2
    const nine = ask([{ question: "Pick", options: ["a", "b", "c", "d", "e", "f", "g", "h", "i"] }]);
    expect(agyPrompt(question, nine, screen("question-single.txt"))).toMatchObject({ answerable: false });
    expect(agyPrompt(question, run("ls"), screen("question-single.txt"))).toBeUndefined();
  });
});

describe("agyAnswerSteps", () => {
  const p = {
    kind: "question" as const,
    answerable: true,
    questions: [
      { question: "Which fruit?", multiSelect: false, options: [{ label: "apple" }, { label: "pear" }] },
      { question: "Which colours?", multiSelect: true, options: [{ label: "red" }, { label: "blue" }, { label: "green" }] },
    ],
  };
  const paste = (t: string) => `\x1b[200~${t}\x1b[201~`;

  test("a pick is its digit; ticks are digits then Enter; each step says what the screen must show first", () => {
    expect(agyAnswerSteps(p, [{ picks: [1] }, { picks: [0, 2] }], [["pear"], ["red", "green"]])).toEqual({
      steps: [
        { expect: { q: 1, writing: false }, keys: "2" },
        { expect: { q: 2, writing: false, ticked: [] }, keys: "1" },
        { expect: { q: 2, writing: false, ticked: [1] }, keys: "3" },
        { expect: { q: 2, writing: false, ticked: [1, 3] }, keys: "\r" },
      ],
    });
  });

  test("a typed answer: the Write-in digit, the paste, Enter", () => {
    expect(agyAnswerSteps(p, [{ text: "plum" }, { picks: [1], text: "  violet \n blue " }], [[], ["blue"]])).toEqual({
      steps: [
        { expect: { q: 1, writing: false }, keys: "3" },
        { expect: { q: 1, writing: true, answer: "" }, keys: paste("plum") },
        { expect: { q: 1, writing: true, answer: "plum" }, keys: "\r" },
        { expect: { q: 2, writing: false, ticked: [] }, keys: "2" },
        { expect: { q: 2, writing: false, ticked: [2] }, keys: "4" },
        { expect: { q: 2, writing: true, answer: "" }, keys: paste("violet blue") },
        { expect: { q: 2, writing: true, answer: "violet blue" }, keys: "\r" },
      ],
    });
  });

  test("answers that don't fit are refused", () => {
    expect(agyAnswerSteps(p, [{ picks: [0, 1] }, { picks: [0] }], [["apple", "pear"], ["red"]])).toEqual({ error: "pick one option or type an answer" });
    expect(agyAnswerSteps(p, [{ picks: [0] }, { picks: [] }], [["apple"], []])).toEqual({ error: "pick at least one option or type an answer" });
    expect(agyAnswerSteps(p, [{ picks: [0] }, { picks: [0] }], [["pear"], ["red"]])).toEqual({ error: "the question changed" });
    expect(agyAnswerSteps(p, [{ picks: [5] }, { picks: [0] }], [["x"], ["red"]])).toEqual({ error: "that answer doesn't fit the question" });
    expect(agyAnswerSteps({ ...p, answerable: false }, [{ picks: [0] }, { picks: [0] }], [["apple"], ["red"]])).toEqual({ error: "the question changed" });
    expect(agyAnswerSteps(p, [{ picks: [0] }], [["apple"]])).toEqual({ error: "the question changed" });
  });
});

describe("agyScreenMeets and agySkipSteps", () => {
  test("a step's screen: the question, the field, the ticks, what's typed", () => {
    expect(agyScreenMeets(screen("question-single.txt"), { q: 1, writing: false }, 2)).toBe(true);
    expect(agyScreenMeets(screen("question-single.txt"), { q: 2, writing: false }, 2)).toBe(false);
    expect(agyScreenMeets(screen("question-single.txt"), { q: 1, writing: false }, 3)).toBe(false);
    expect(agyScreenMeets(screen("question-multi.txt"), { q: 1, writing: false, ticked: [1, 3] }, 1)).toBe(true);
    expect(agyScreenMeets(screen("question-multi.txt"), { q: 1, writing: false, ticked: [1] }, 1)).toBe(false);
    expect(agyScreenMeets(screen("question-writing.txt"), { q: 1, writing: true, answer: "Lisbon" }, 2)).toBe(true);
    expect(agyScreenMeets(screen("question-writing.txt"), { q: 1, writing: true, answer: "" }, 2)).toBe(false);
    expect(agyScreenMeets(screen("approval.txt"), { q: 1, writing: false }, 1)).toBe(false);
  });

  test("Dismiss skips every question left, each Esc after its question shows; an open field is left first", () => {
    expect(agySkipSteps(screen("question-single.txt"))).toEqual([
      { expect: { q: 1, writing: false }, keys: "\x1b" },
      { expect: { q: 2, writing: false }, keys: "\x1b" },
    ]);
    expect(agySkipSteps(screen("question-writing.txt"))).toEqual([
      { expect: { q: 1, writing: true }, keys: "\x1b" },
      { expect: { q: 1, writing: false }, keys: "\x1b" },
      { expect: { q: 2, writing: false }, keys: "\x1b" },
    ]);
    expect(agySkipSteps(screen("approval.txt"))).toBeUndefined();
  });
});
