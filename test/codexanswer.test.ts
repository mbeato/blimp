import { describe, expect, test } from "bun:test";
import { type CodexIO, codexAnswer } from "../src/codexanswer";
import { codexHooksReviewPrompt, codexPromptFromHook, withCodexScreenOptions } from "../src/codexprompt";
import type { Prompt } from "../src/prompt";
import { typist } from "../src/typing";

let n = 0;
function fakeTypist() {
  const t = typist(`blimpunit-codexanswer-${process.pid}-${n++}`);
  const keys: string[] = [];
  Object.assign(t, { proc: { exitCode: null, terminal: { write: (k: string) => keys.push(k) }, kill() {} }, typed: true });
  return { t, keys };
}

const session = (prompt: Prompt & { at: number }, state = "waiting") =>
  ({ name: "x", state, prompt, harness: "codex", pid: 1, created: 1, sessionId: "c" }) as any;

const io = (s: any, screen: (keys: string[]) => string, keys: string[]): CodexIO => ({
  find: async () => s,
  screen: async () => screen(keys),
});

const APPROVAL_SCREEN = [
  "  Would you like to run the following command?",
  "    Environment: local",
  "    $ curl -sI https://example.com",
  "",
  "› 1. Yes, proceed (y)",
  "  2. Yes, and don't ask again for commands that start with `curl -sI https://example.com` (p)",
  "  3. No, and tell Codex what to do differently (esc)",
  "",
  "  Press enter to confirm or esc to cancel",
].join("\n");

const HOOKS_SCREEN = (cursor = 1) =>
  [
    "  Hooks need review",
    "  3 hooks are new or changed.",
    "  Hooks can run outside the sandbox after you trust them.",
    "",
    `${cursor === 1 ? "›" : " "} 1. Review hooks`,
    `${cursor === 2 ? "›" : " "} 2. Trust all and continue`,
    `${cursor === 3 ? "›" : " "} 3. Continue without trusting (hooks won't run)`,
    "",
    "  enter confirm · esc skip",
  ].join("\n");

const hookApproval = {
  ...codexPromptFromHook({
    hook_event_name: "PermissionRequest",
    tool_name: "Bash",
    tool_input: { command: "curl -sI https://example.com" },
  })!,
  at: 7,
};
const enrichedApproval = { ...withCodexScreenOptions(hookApproval, APPROVAL_SCREEN), at: 7 };
const hooksPrompt = { ...codexHooksReviewPrompt(HOOKS_SCREEN(1))!, at: 10 };

describe("Codex approvals", () => {
  test("sends bare digit 1/2 or \\x1b for No, cancel after re-checking screen", async () => {
    for (const [pick, key] of [[0, "1"], [1, "2"], [2, "\x1b"]] as const) {
      const { t, keys } = fakeTypist();
      const s = session(enrichedApproval);
      await codexAnswer(
        t,
        `a${pick}`,
        { type: "answer", at: 7, pick, label: (enrichedApproval as any).options[pick] },
        io(s, () => APPROVAL_SCREEN, keys),
      );
      expect(keys).toEqual([key]);
    }
  });

  test("hook fallback Yes, proceed / No works before screen enrichment and still verifies screen if present", async () => {
    const yes = fakeTypist();
    await codexAnswer(yes.t, "fb-yes", { type: "answer", at: 7, pick: 0, label: "Yes, proceed" }, io(session(hookApproval), () => "", yes.keys));
    expect(yes.keys).toEqual(["1"]);

    const no = fakeTypist();
    await codexAnswer(
      no.t,
      "fb-no",
      { type: "answer", at: 7, pick: 1, label: "No" },
      io(session(hookApproval), () => APPROVAL_SCREEN, no.keys),
    );
    expect(no.keys).toEqual(["\x1b"]);
  });

  test("refuses wrong at, wrong label, changed screen options, or dismissed composer screen without typing", async () => {
    const cases: [object, string][] = [
      [{ type: "answer", at: 8, pick: 0, label: "Yes, proceed" }, APPROVAL_SCREEN],
      [{ type: "answer", at: 7, pick: 0, label: "Wrong" }, APPROVAL_SCREEN],
      [{ type: "answer", at: 7, pick: 1, label: (enrichedApproval as any).options[1] }, APPROVAL_SCREEN.replaceAll("curl -sI https://example.com", "ls")],
      [{ type: "answer", at: 7, pick: 0, label: "Yes, proceed" }, "› Ask Codex to do anything\n? for shortcuts"],
    ];
    for (const [i, [m, scr]] of cases.entries()) {
      const { t, keys } = fakeTypist();
      await expect(codexAnswer(t, `bad-${i}`, m, io(session(enrichedApproval), () => scr, keys))).rejects.toThrow("the question changed");
      expect(keys).toEqual([]);
    }
  });

  test("Dismiss sends \\x1b while waiting at m.at", async () => {
    const { t, keys } = fakeTypist();
    await codexAnswer(t, "dis", { type: "interrupt", at: 7 }, io(session(enrichedApproval), () => APPROVAL_SCREEN, keys));
    expect(keys).toEqual(["\x1b"]);
  });
});

describe("CodexHooks startup review", () => {
  test("drives 2-step sequence: digit moves cursor, waits for cursor match, then Enter confirms", async () => {
    for (const [pick, digit] of [[0, "2"], [1, "3"]] as const) {
      const { t, keys } = fakeTypist();
      await codexAnswer(
        t,
        `hk-${pick}`,
        { type: "answer", at: 10, pick, label: (hooksPrompt as any).options[pick] },
        io(
          session({ ...hooksPrompt, sessionId: undefined }),
          (k) => HOOKS_SCREEN(k.includes("3") ? 3 : k.includes("2") ? 2 : 1),
          keys,
        ),
      );
      expect(keys).toEqual([digit, "\r"]);
    }
  });

  test("stops before Enter if cursor never moves to the selected digit", async () => {
    const { t, keys } = fakeTypist();
    await expect(
      codexAnswer(
        t,
        "hk-stuck",
        { type: "answer", at: 10, pick: 0, label: "Trust all and continue" },
        io(session({ ...hooksPrompt, sessionId: undefined }), () => HOOKS_SCREEN(1), keys),
      ),
    ).rejects.toThrow("stopped: Codex's screen didn't show the hooks review dialog as expected. Finish it in the terminal.");
    expect(keys).toEqual(["2"]);
  }, 10_000);

  test("Dismiss sends \\x1b; wrong label/screen refused without typing", async () => {
    const dis = fakeTypist();
    await codexAnswer(dis.t, "hk-dis", { type: "interrupt", at: 10 }, io(session(hooksPrompt), () => HOOKS_SCREEN(1), dis.keys));
    expect(dis.keys).toEqual(["\x1b"]);

    const bad = fakeTypist();
    await expect(
      codexAnswer(
        bad.t,
        "hk-bad",
        { type: "answer", at: 10, pick: 0, label: "Trust all and continue" },
        io(session(hooksPrompt), () => "› Ask Codex to do anything", bad.keys),
      ),
    ).rejects.toThrow("the question changed");
    expect(bad.keys).toEqual([]);
  });
});

// Fake Codex request_user_input screen machine matching codex-cli 0.177.3 key behavior:
// - bare digit 1..n+1 selects and advances immediately (or submits on last)
// - Down/Up moves › cursor without submitting
// - Tab opens notes box on current row
// - paste puts text into notes box
// - Enter submits current question and advances
// - Esc clears notes if open, else interrupts entire dialog
function questionDialog(qs: { question: string; options: string[] }[]) {
  return (keys: string[]) => {
    let q = 0;
    let cursor = 1;
    let writing = false;
    let note = "";
    for (const k of keys) {
      const cur = qs[q];
      if (!cur) break;
      const maxRow = cur.options.length + 1;
      if (writing) {
        if (k === "\r") {
          q += 1;
          cursor = 1;
          writing = false;
          note = "";
        } else if (k === "\x1b") {
          writing = false;
          note = "";
        } else {
          note += k.replace(/\x1b\[20[01]~/g, "");
        }
      } else if (k === "\x1b") {
        q = qs.length;
      } else if (k === "\t") {
        writing = true;
        note = "";
      } else if (/^(?:\x1b\[B)+$/.test(k)) {
        const steps = k.length / 3;
        cursor = Math.min(maxRow, cursor + steps);
      } else if (/^[1-9]$/.test(k) && Number(k) <= maxRow) {
        q += 1;
        cursor = 1;
      } else if (k === "\r") {
        q += 1;
        cursor = 1;
      }
    }
    const cur = qs[q];
    if (!cur) return ["• Working (0s • esc to interrupt)", "› Ask Codex to do anything", "? for shortcuts"].join("\n");
    const rows = [...cur.options, "None of the above  Optionally, add details in notes (tab)"].map(
      (o, i) => `  ${cursor === i + 1 ? "›" : " "} ${i + 1}. ${o}`,
    );
    const box = writing
      ? [
          "  ──────────────────────────────────────────",
          `  › ${note || "Add notes"}`,
          "  ──────────────────────────────────────────",
          "  tab or esc to clear notes | enter to submit answer",
        ]
      : ["  tab to add notes | enter to submit answer | ←/→ to navigate questions | esc to interrupt"];
    return [`  Question ${q + 1}/${qs.length} (${qs.length - q} unanswered)`, `  ${cur.question}`, "", ...rows, ...box].join("\n");
  };
}

describe("Codex request_user_input questions", () => {
  const qs = [
    { question: "Which fruit?", options: ["Apple", "Pear"] },
    { question: "Which color?", options: ["Red", "Blue", "Green"] },
  ];
  const qPrompt = {
    kind: "question" as const,
    answerable: true,
    at: 9,
    questions: qs.map((q) => ({ question: q.question, multiSelect: false, options: q.options.map((label) => ({ label })) })),
  };

  test("answers multi-question dialog with bare digits and typed None-of-the-above flow", async () => {
    const a = fakeTypist();
    await codexAnswer(
      a.t,
      "q-picks",
      { type: "answer", at: 9, answers: [{ picks: [1] }, { picks: [2] }], labels: [["Pear"], ["Green"]] },
      io(session(qPrompt), questionDialog(qs), a.keys),
    );
    expect(a.keys).toEqual(["2", "3"]);

    const b = fakeTypist();
    await codexAnswer(
      b.t,
      "q-typed",
      { type: "answer", at: 9, answers: [{ text: "mango" }, { picks: [0] }], labels: [[], ["Red"]] },
      io(session(qPrompt), questionDialog(qs), b.keys),
    );
    expect(b.keys).toEqual(["\x1b[B\x1b[B", "\t", "\x1b[200~mango\x1b[201~", "\r", "1"]);
  });

  test("single-choice single-question accepts pick/label", async () => {
    const one = [{ question: "Which fruit?", options: ["Apple", "Pear"] }];
    const p = { ...qPrompt, questions: [qPrompt.questions[0]] };
    const { t, keys } = fakeTypist();
    await codexAnswer(t, "q-one", { type: "answer", at: 9, pick: 1, label: "Pear" }, io(session(p), questionDialog(one), keys));
    expect(keys).toEqual(["2"]);
  });

  test("stops cleanly before typing next question if screen stalls", async () => {
    const { t, keys } = fakeTypist();
    const stuck = (k: string[]) => questionDialog(qs)(k.slice(0, 0));
    await expect(
      codexAnswer(
        t,
        "q-stall",
        { type: "answer", at: 9, answers: [{ picks: [1] }, { picks: [0] }], labels: [["Pear"], ["Red"]] },
        io(session(qPrompt), stuck, keys),
      ),
    ).rejects.toThrow("stopped: Codex's screen didn't show question 2 as expected. Finish it in the terminal.");
    expect(keys).toEqual(["2"]);
  }, 10_000);

  test("Dismiss sends \\x1b (and clears open notes first if writing)", async () => {
    const a = fakeTypist();
    await codexAnswer(a.t, "q-esc1", { type: "interrupt", at: 9 }, io(session(qPrompt), questionDialog(qs), a.keys));
    expect(a.keys).toEqual(["\x1b"]);

    const b = fakeTypist();
    const openNotes = (k: string[]) => questionDialog(qs)(["\t", ...k]);
    await codexAnswer(b.t, "q-esc2", { type: "interrupt", at: 9 }, io(session(qPrompt), openNotes, b.keys));
    expect(b.keys).toEqual(["\x1b", "\x1b"]);
  });
});

describe("Codex deny (No, and why)", () => {
  const afterEsc = (prompt: any, keys: string[], stays = false): CodexIO => ({
    find: async () => session(prompt, !stays && keys.includes("\x1b") ? "done" : "waiting"),
    screen: async () => APPROVAL_SCREEN,
  });

  test("on an approval: Esc, wait until not waiting, paste cleaned reason, Enter", async () => {
    const { t, keys } = fakeTypist();
    await codexAnswer(t, "d1", { type: "deny", at: 7, text: "use curl --head\x00 instead" }, afterEsc(enrichedApproval, keys));
    expect(keys).toEqual(["\x1b", "\x1b[200~use curl --head instead\x1b[201~", "\r"]);
  });

  test("still waiting after Esc: refuses without pasting reason or pressing Enter", async () => {
    const { t, keys } = fakeTypist();
    await expect(
      codexAnswer(t, "d2", { type: "deny", at: 7, text: "no" }, afterEsc(enrichedApproval, keys, true)),
    ).rejects.toThrow("Codex still asks something after Esc. Send your reason once it's answered.");
    expect(keys).toEqual(["\x1b"]);
  }, 10_000);

  test("refuses deny on CodexHooks, on a question, or with invalid text/at", async () => {
    const q = {
      kind: "question" as const,
      answerable: true,
      at: 7,
      questions: [{ question: "Which?", multiSelect: false, options: [{ label: "a" }] }],
    };
    const cases: [object, any, string][] = [
      [{ type: "deny", at: 10, text: "no" }, hooksPrompt, "Codex's hooks review can't take a reason. Pick an option or Dismiss it."],
      [{ type: "deny", at: 7, text: "no" }, q, "Codex's question has no No. Dismiss it, then send your reason as a message."],
      [{ type: "deny", at: 7, text: "  " }, enrichedApproval, "text must be some text, at most 100 000 characters"],
      [{ type: "deny", text: "no" }, enrichedApproval, "a deny needs the prompt's at"],
      [{ type: "deny", at: 8, text: "no" }, enrichedApproval, "the question changed"],
    ];
    for (const [i, [m, prompt, error]] of cases.entries()) {
      const { t, keys } = fakeTypist();
      await expect(codexAnswer(t, `d-bad-${i}`, m, afterEsc(prompt, keys))).rejects.toThrow(error);
      expect(keys).toEqual([]);
    }
  });
});
