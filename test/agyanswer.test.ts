// Answers typed into an Antigravity session, against stand-ins: the session list, agy's screen (a fake agy that moves
// on as keys come) and the typist's zmx client (keeps the keys it is given).
import { describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AgyIO, agyAnswer, agyIO } from "../src/agyanswer";
import { agyPrompt } from "../src/agyprompt";
import type { Prompt } from "../src/prompt";
import { typist } from "../src/typing";

const fixture = (f: string) => readFileSync(join(import.meta.dir, "fixtures", "agyprompt", f), "utf8");
const R = "─".repeat(120);
const FOOT = "esc to cancel                                                                                       Gemini 4 Neon · high";

let n = 0;
// A typist whose zmx client keeps the keys (a new session name each time: typed ids are remembered per name).
function fakeTypist() {
  const t = typist(`blimpunit-agyanswer-${process.pid}-${n++}`);
  const keys: string[] = [];
  Object.assign(t, { proc: { exitCode: null, terminal: { write: (k: string) => keys.push(k) }, kill() {} }, typed: true });
  return { t, keys };
}

const session = (prompt: Prompt & { at: number }, state = "waiting") => ({ name: "x", state, prompt, harness: "antigravity", pid: 1, created: 1, sessionId: "c" }) as any;
const io = (s: any, screen: (keys: string[]) => string, keys: string[], current?: AgyIO["current"]): AgyIO => ({
  find: async () => s,
  screen: async () => screen(keys),
  current: current ?? (() => s.prompt),
});

const approvalPrompt = { ...agyPrompt({ kind: "approval", tool: "Bash", step: 5 }, { name: "run_command", args: { CommandLine: "printf hello > out.txt", toolSummary: "Write hello" } }, fixture("approval.txt"))!, at: 7 };

describe("an approval", () => {
  test("each choice is its bare digit from the screen, after the screen still shows it", async () => {
    for (const [pick, key] of [[0, "1"], [1, "2"], [2, "4"]] as const) {
      const { t, keys } = fakeTypist();
      const s = session(approvalPrompt);
      await agyAnswer(t, `a${pick}`, { type: "answer", at: 7, pick, label: approvalPrompt.kind === "permission" ? approvalPrompt.options[pick] : "" }, io(s, () => fixture("approval.txt"), keys));
      expect(keys).toEqual([key]);
    }
  });

  test("another wait, another label, or the screen moved on: nothing typed", async () => {
    const cases: [object, AgyIO["current"] | undefined][] = [
      [{ type: "answer", at: 8, pick: 0, label: "Yes, run command" }, undefined],
      [{ type: "answer", at: 7, pick: 0, label: "Yes" }, undefined],
      [{ type: "answer", at: 7, pick: 0, label: "Yes, run command" }, () => undefined],
      [{ type: "answer", at: 7, pick: 0, label: "Yes, run command" }, () => ({ ...approvalPrompt, input: "rm -rf x" }) as Prompt],
      [{ type: "answer", at: 7, pick: 0, label: "Yes, run command" }, () => ({ ...approvalPrompt, summary: "Something else" }) as Prompt],
    ];
    for (const [i, [m, current]] of cases.entries()) {
      const { t, keys } = fakeTypist();
      await expect(agyAnswer(t, `b${i}`, m, io(session(approvalPrompt), () => fixture("approval.txt"), keys, current))).rejects.toThrow("the question changed");
      expect(keys).toEqual([]);
    }
  });

  test("generic non-Bash approval re-verifies summary, input, key, and option label before pressing digit", async () => {
    const readScreen = [
      "Requesting permission for:",
      "   /p/secret.txt",
      "",
      "Allow access to this file?",
      "> 1. Yes, allow once",
      "  2. Yes, always allow (Persist to settings.json)",
      "  3. No, cancel",
      "",
    ].join("\n");
    const call = { name: "read_file", args: { Path: "/p/secret.txt", toolSummary: "Read secret.txt" } };
    const pending = { kind: "approval" as const, tool: "Read", step: 5 };
    const p = { ...agyPrompt(pending, call, readScreen)!, at: 11 } as Prompt & { at: number };
    const { t, keys } = fakeTypist();
    await agyAnswer(
      t,
      "gen1",
      { type: "answer", at: 11, pick: 1, label: "No, cancel" },
      io(session(p), () => readScreen, keys, (_s, scr) => agyPrompt(pending, call, scr)),
    );
    expect(keys).toEqual(["3"]);

    // If the screen/call changed summary or options, nothing is typed.
    const bad = fakeTypist();
    await expect(
      agyAnswer(
        bad.t,
        "gen2",
        { type: "answer", at: 11, pick: 0, label: "Yes, allow once" },
        io(session(p), () => readScreen, bad.keys, (_s, scr) => agyPrompt(pending, { name: "read_file", args: { Path: "/p/secret.txt", toolSummary: "Different summary" } }, scr)),
      ),
    ).rejects.toThrow("the question changed");
    expect(bad.keys).toEqual([]);
  });

  test("fallback Bash (BypassSandbox / truncated) and non-? generic approvals answer cleanly", async () => {
    const bypassScreen = [
      "  Requesting permission for:",
      "   rm -rf /tmp/sandbox-out",
      "",
      "Run this command outside the sandbox?",
      "❯ 1. Yes, run outside sandbox",
      "  2. No, cancel",
    ].join("\n");
    const bashPending = { kind: "approval" as const, tool: "Bash", step: 7 };
    const bashCall = { name: "run_command", args: { CommandLine: "rm -rf /tmp/sandbox-out", toolSummary: "Clean temp dir" } };
    const p1 = { ...agyPrompt(bashPending, bashCall, bypassScreen)!, at: 12 } as Prompt & { at: number };
    const a1 = fakeTypist();
    await agyAnswer(
      a1.t,
      "fb-bash-bypass",
      { type: "answer", at: 12, pick: 0, label: "Yes, run outside sandbox" },
      io(session(p1), () => bypassScreen, a1.keys, (_s, scr) => agyPrompt(bashPending, bashCall, scr)),
    );
    expect(a1.keys).toEqual(["1"]);

    const nonQAltScreen = [
      "Patch",
      "─".repeat(60),
      "Approve file changes",
      "  - old line",
      "  + new line",
      "❯ 1. Apply patch",
      "  2. Always apply (Persist to settings.json)",
      "  3. Reject patch",
    ].join("\n");
    const editPending = { kind: "approval" as const, tool: "Edit", step: 8 };
    const editCall = { name: "edit_file", args: { TargetFile: "/tmp/app.ts" } };
    const p2 = { ...agyPrompt(editPending, editCall, nonQAltScreen)!, at: 13 } as Prompt & { at: number };
    const a2 = fakeTypist();
    await agyAnswer(
      a2.t,
      "fb-nonq",
      { type: "answer", at: 13, pick: 1, label: "Reject patch" },
      io(session(p2), () => nonQAltScreen, a2.keys, (_s, scr) => agyPrompt(editPending, editCall, scr)),
    );
    expect(a2.keys).toEqual(["3"]);
  });

  test("Dismiss on an approval is Esc", async () => {
    const { t, keys } = fakeTypist();
    await agyAnswer(t, "d", { type: "interrupt", at: 7 }, io(session(approvalPrompt), () => fixture("approval.txt"), keys));
    expect(keys).toEqual(["\x1b"]);
  });

  test("default io.current refuses when pending step is already resolved in transcript", async () => {
    const dir = mkdtempSync(join(tmpdir(), "blimp-agyanswer-resolved-"));
    const prevAgyDir = process.env.ANTIGRAVITY_APP_DATA_DIR;
    process.env.ANTIGRAVITY_APP_DATA_DIR = dir;
    try {
      const conv = `conv-${process.pid}-resolved`;
      const pid = 91000 + (process.pid % 1000);
      const created = Math.floor(Date.now() / 1000) - 60;
      const logs = join(dir, "log");
      const convLogs = join(dir, "brain", conv, ".system_generated", "logs");
      mkdirSync(logs, { recursive: true });
      mkdirSync(convLogs, { recursive: true });
      writeFileSync(
        join(logs, "cli-20261214_000001.log"),
        [
          `I1214 00:00:01.000000 1 agy.go:1] Starting language server process with pid ${pid}`,
          `I1214 00:00:02.000000 1 agy.go:1] Surfacing tool confirmation: "Bash" at step 5`,
        ].join("\n") + "\n",
      );
      const transcript = join(convLogs, "transcript.jsonl");
      writeFileSync(
        transcript,
        JSON.stringify({
          step_index: 4,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "run_command", args: { CommandLine: '"printf hello > out.txt"', toolSummary: '"Write hello"' } }],
        }) + "\n",
      );
      const s = { name: "x", state: "waiting", prompt: approvalPrompt, harness: "antigravity", pid, created, sessionId: conv } as any;
      const liveIo: AgyIO = { find: async () => s, screen: async () => fixture("approval.txt"), current: agyIO.current };

      const ok = fakeTypist();
      await agyAnswer(ok.t, "res-open", { type: "answer", at: 7, pick: 0, label: "Yes, run command" }, liveIo);
      expect(ok.keys).toEqual(["1"]);

      appendFileSync(transcript, JSON.stringify({ step_index: 5, type: "GENERIC", status: "DONE", content: "ok" }) + "\n");
      const stale = fakeTypist();
      await expect(
        agyAnswer(stale.t, "res-done", { type: "answer", at: 7, pick: 0, label: "Yes, run command" }, liveIo),
      ).rejects.toThrow("the question changed");
      expect(stale.keys).toEqual([]);
    } finally {
      if (prevAgyDir === undefined) delete process.env.ANTIGRAVITY_APP_DATA_DIR;
      else process.env.ANTIGRAVITY_APP_DATA_DIR = prevAgyDir;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// A fake agy's question dialog: the screen it draws after the keys so far, as agy 1.5.28 moves (a digit picks a
// single-choice row and goes on; ticks a multi-select row; Write-in opens the field; Enter takes it and goes on).
function dialog(qs: { question: string; options: string[]; multi?: boolean }[]) {
  return (keys: string[]) => {
    let q = 0;
    let writing: string | undefined;
    let ticked = new Set<number>();
    for (const k of keys) {
      const cur = qs[q];
      if (!cur) break;
      const write = cur.options.length + 1;
      if (writing !== undefined) {
        if (k === "\r") ((q += 1), (writing = undefined), (ticked = new Set()));
        else if (k === "\x1b") writing = undefined;
        else writing += k.replace(/\x1b\[20[01]~/g, "");
      } else if (k === "\x1b") ((q += 1), (ticked = new Set()));
      else if (/^[1-9]$/.test(k) && Number(k) === write) writing = "";
      else if (/^[1-9]$/.test(k) && cur.multi) ticked.has(Number(k)) ? ticked.delete(Number(k)) : ticked.add(Number(k));
      else if (/^[1-9]$/.test(k)) ((q += 1), (ticked = new Set()));
      else if (k === "\r" && cur.multi) ((q += 1), (ticked = new Set()));
    }
    const cur = qs[q];
    if (!cur) return [`> asked`, "", "⣾  Working...", R, ">", R, FOOT].join("\n");
    const rows = [...cur.options, "Write-in..."].map((o, i) => `${i === 0 ? ">" : " "} ${i + 1}. ${cur.multi && i < cur.options.length ? `[${ticked.has(i + 1) ? "x" : " "}] ` : ""}${o}`);
    const field = writing === undefined ? [] : ["", "  Your answer:", ...(writing ? [`  ${writing}`] : []), "", ""];
    return ["Question", R, "", `Question ${q + 1}/${qs.length}: ${cur.question}`, "", ...rows, ...field, "", "  ↑/↓ Navigate · enter Submit · esc Skip", FOOT].join("\n");
  };
}

describe("a question", () => {
  const qs = [
    { question: "Which fruit?", options: ["apple", "pear"] },
    { question: "Which colours?", options: ["red", "blue", "green"], multi: true },
  ];
  const prompt = {
    kind: "question" as const,
    answerable: true,
    at: 9,
    questions: qs.map((q) => ({ question: q.question, multiSelect: !!q.multi, options: q.options.map((label) => ({ label })) })),
  };

  test("every question at once: digits, ticks, Enter, each after the screen shows its place", async () => {
    const { t, keys } = fakeTypist();
    await agyAnswer(t, "q1", { type: "answer", at: 9, answers: [{ picks: [1] }, { picks: [0, 2] }], labels: [["pear"], ["red", "green"]] }, io(session(prompt), dialog(qs), keys));
    expect(keys).toEqual(["2", "1", "3", "\r"]);
  });

  test("typed answers go in the Write-in field", async () => {
    const { t, keys } = fakeTypist();
    await agyAnswer(t, "q2", { type: "answer", at: 9, answers: [{ text: "plum" }, { picks: [1], text: "violet" }], labels: [[], ["blue"]] }, io(session(prompt), dialog(qs), keys));
    expect(keys).toEqual(["3", "\x1b[200~plum\x1b[201~", "\r", "2", "4", "\x1b[200~violet\x1b[201~", "\r"]);
  });

  test("a screen that doesn't follow stops the answer where it is", async () => {
    const { t, keys } = fakeTypist();
    // A fake whose second question never comes.
    const stuck = (k: string[]) => dialog(qs)(k.slice(0, 0));
    await expect(
      agyAnswer(t, "q3", { type: "answer", at: 9, answers: [{ picks: [1] }, { picks: [0] }], labels: [["pear"], ["red"]] }, io(session(prompt), stuck, keys)),
    ).rejects.toThrow("stopped: Antigravity's screen didn't show question 2 as expected. Finish it in the terminal.");
    expect(keys).toEqual(["2"]);
  }, 10_000);

  test("one single-choice question takes a pick", async () => {
    const one = [{ question: "Which fruit?", options: ["apple", "pear"] }];
    const p = { ...prompt, questions: [prompt.questions[0]] };
    const { t, keys } = fakeTypist();
    await agyAnswer(t, "q4", { type: "answer", at: 9, pick: 0, label: "apple" }, io(session(p), dialog(one), keys));
    expect(keys).toEqual(["1"]);
    // A pick on a dialog of several questions isn't one.
    const other = fakeTypist();
    await expect(agyAnswer(other.t, "q5", { type: "answer", at: 9, pick: 0, label: "apple" }, io(session(prompt), dialog(qs), other.keys))).rejects.toThrow("the question changed");
  });

  test("Dismiss skips each question left", async () => {
    const { t, keys } = fakeTypist();
    await agyAnswer(t, "q6", { type: "interrupt", at: 9 }, io(session(prompt), dialog(qs), keys));
    expect(keys).toEqual(["\x1b", "\x1b"]);
  });

  test("not answerable here, or no longer waiting: nothing typed", async () => {
    const a = fakeTypist();
    await expect(agyAnswer(a.t, "q7", { type: "answer", at: 9, answers: [{ picks: [0] }, { picks: [0] }], labels: [["apple"], ["red"]] }, io(session({ ...prompt, answerable: false }), dialog(qs), a.keys))).rejects.toThrow("the question changed");
    const b = fakeTypist();
    await expect(agyAnswer(b.t, "q8", { type: "answer", at: 9, answers: [{ picks: [0] }, { picks: [0] }], labels: [["apple"], ["red"]] }, io(session(prompt, "working"), dialog(qs), b.keys))).rejects.toThrow("the question changed");
    expect([...a.keys, ...b.keys]).toEqual([]);
  });
});

describe("deny (No, and why)", () => {
  // A session that waits until the Esc has been typed, then works.
  const afterEsc = (prompt: any, keys: string[], stays = false): AgyIO => ({
    find: async () => session(prompt, !stays && keys.includes("\x1b") ? "working" : "waiting"),
    screen: async () => fixture("approval.txt"),
    current: () => prompt,
  });

  test("on an approval: Esc, then once agy no longer asks, the reason as a message", async () => {
    const { t, keys } = fakeTypist();
    await agyAnswer(t, "n1", { type: "deny", at: 7, text: "use printf in out/ instead" }, afterEsc(approvalPrompt, keys));
    expect(keys).toEqual(["\x1b", "\x1b[200~use printf in out/ instead\x1b[201~", "\r"]);
  });

  test("still asking after the Esc: the reason isn't typed (its Enter would pick a row)", async () => {
    const { t, keys } = fakeTypist();
    await expect(agyAnswer(t, "n2", { type: "deny", at: 7, text: "no" }, afterEsc(approvalPrompt, keys, true))).rejects.toThrow(
      "Antigravity still asks something after Esc. Send your reason once it's answered.",
    );
    expect(keys).toEqual(["\x1b"]);
  }, 10_000);

  test("on a question, without text or at, or another wait: refused, nothing typed", async () => {
    const q = { kind: "question" as const, answerable: true, at: 7, questions: [{ question: "Which?", multiSelect: false, options: [{ label: "a" }] }] };
    const cases: [object, any, string][] = [
      [{ type: "deny", at: 7, text: "no" }, q, "Antigravity's question has no No. Dismiss it, then send your reason as a message."],
      [{ type: "deny", at: 7, text: "  " }, approvalPrompt, "text must be some text, at most 100 000 characters"],
      [{ type: "deny", text: "no" }, approvalPrompt, "a deny needs the prompt's at"],
      [{ type: "deny", at: 8, text: "no" }, approvalPrompt, "the question changed"],
    ];
    for (const [i, [m, prompt, error]] of cases.entries()) {
      const { t, keys } = fakeTypist();
      await expect(agyAnswer(t, `n${i + 3}`, m, afterEsc(prompt, keys))).rejects.toThrow(error);
      expect(keys).toEqual([]);
    }
  });
});

describe("folder trust", () => {
  const trustPrompt = {
    kind: "trust" as const,
    folder: "/tmp/proj",
    options: ["Yes, I trust this folder", "No, exit"],
    answerable: true as const,
    at: 21,
  };
  const trustScreen = (cursor: "yes" | "no") =>
    [
      "Accessing workspace:",
      "",
      "/tmp/proj",
      "",
      "Do you trust the contents of this project?",
      "",
      "Antigravity CLI requires permission to read, edit, and execute files here.",
      "",
      `${cursor === "yes" ? ">" : " "} Yes, I trust this folder`,
      `${cursor === "no" ? ">" : " "} No, exit`,
      "",
      "  ↑/↓ Navigate · enter Confirm",
    ].join("\n");

  test("Yes is Enter when cursor is on yes; No is Down from yes then Enter on no", async () => {
    const yes = fakeTypist();
    await agyAnswer(
      yes.t,
      "tr-yes",
      { type: "answer", at: 21, pick: 0, label: "Yes, I trust this folder" },
      io(session(trustPrompt), () => trustScreen("yes"), yes.keys),
    );
    expect(yes.keys).toEqual(["\r"]);

    const no = fakeTypist();
    await agyAnswer(
      no.t,
      "tr-no",
      { type: "answer", at: 21, pick: 1, label: "No, exit" },
      io(session(trustPrompt), (k) => trustScreen(k.includes("\x1b[B") ? "no" : "yes"), no.keys),
    );
    expect(no.keys).toEqual(["\x1b[B", "\r"]);
  });

  test("refuses wrong label, wrong pick, or wrong at without typing", async () => {
    for (const [i, m] of [
      { type: "answer", at: 21, pick: 0, label: "No, exit" },
      { type: "answer", at: 21, pick: 2, label: "Yes, I trust this folder" },
      { type: "answer", at: 99, pick: 0, label: "Yes, I trust this folder" },
    ].entries()) {
      const { t, keys } = fakeTypist();
      await expect(agyAnswer(t, `tr-bad-${i}`, m, io(session(trustPrompt), () => trustScreen("yes"), keys))).rejects.toThrow("the question changed");
      expect(keys).toEqual([]);
    }
  });

  test("stops without pressing Enter if cursor is not where expected", async () => {
    const stuckYes = fakeTypist();
    await expect(
      agyAnswer(
        stuckYes.t,
        "tr-stuck-1",
        { type: "answer", at: 21, pick: 0, label: "Yes, I trust this folder" },
        io(session(trustPrompt), () => trustScreen("no"), stuckYes.keys),
      ),
    ).rejects.toThrow("stopped: Antigravity's screen didn't show the folder trust question as expected. Finish it in the terminal.");
    expect(stuckYes.keys).toEqual([]);

    const stuckNo = fakeTypist();
    await expect(
      agyAnswer(
        stuckNo.t,
        "tr-stuck-2",
        { type: "answer", at: 21, pick: 1, label: "No, exit" },
        io(session(trustPrompt), () => trustScreen("yes"), stuckNo.keys),
      ),
    ).rejects.toThrow("stopped: Antigravity's screen didn't show the folder trust question as expected. Finish it in the terminal.");
    // Typed Down, then stopped before Enter because cursor stayed on yes.
    expect(stuckNo.keys).toEqual(["\x1b[B"]);
  }, 15_000);
});
