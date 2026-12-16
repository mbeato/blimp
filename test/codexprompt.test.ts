import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  codexAnswerSteps,
  codexHooksReviewPrompt,
  codexPendingQuestion,
  codexPromptFromHook,
  codexQuestionPrompt,
  codexScreenMeets,
  codexSkipSteps,
  codexTurnEndedAfter,
  parseCodexApproval,
  parseCodexHooksReview,
  parseCodexQuestion,
  screenCodexApprovalPrompt,
  withCodexScreenOptions,
} from "../src/codexprompt";

const tmp = mkdtempSync(join(tmpdir(), "blimp-codexprompt-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const line = (type: string, payload: object, timestamp = "2026-12-12T10:00:00.000Z") =>
  JSON.stringify({ timestamp, type, payload }) + "\n";

const LIVE_APPROVAL_SCREEN = [
  "• Running curl -sI https://example.com",
  "",
  "  Would you like to run the following command?",
  "    Environment: local",
  "    Reason: Do you want to allow this shell command to make a network request to example.com?",
  "    $ curl -sI https://example.com",
  "",
  "› 1. Yes, proceed (y)",
  "  2. Yes, and don't ask again for commands that start with `curl -sI https://example.com` (p)",
  "  3. No, and tell Codex what to do differently (esc)",
  "",
  "  Press enter to confirm or esc to cancel",
].join("\n");

const LIVE_HOOKS_SCREEN = [
  "  Hooks need review",
  "  3 hooks are new or changed.",
  "  Hooks can run outside the sandbox after you trust them.",
  "",
  "› 1. Review hooks",
  "  2. Trust all and continue",
  "  3. Continue without trusting (hooks won't run)",
  "",
  "  enter confirm · esc skip",
].join("\n");

describe("codexPromptFromHook", () => {
  test("builds redacted permission prompt for Bash/shell commands and flags risky commands", () => {
    expect(codexPromptFromHook({ hook_event_name: "PreToolUse", tool_name: "Bash" })).toBeUndefined();

    expect(
      codexPromptFromHook({
        hook_event_name: "PermissionRequest",
        tool_name: "Bash",
        cwd: "/tmp/proj",
        tool_input: { command: "curl -H 'Authorization: Bearer secret123456' https://example.com" },
      }),
    ).toEqual({
      kind: "permission",
      tool: "Bash",
      summary: "Ran `curl -H 'Authorization: Bearer …' https://example.com`",
      input: "curl -H 'Authorization: Bearer …' https://example.com",
      options: ["Yes, proceed", "No"],
      keys: ["1", "\x1b"],
      answerable: true,
    });

    expect(
      codexPromptFromHook({
        hook_event_name: "PermissionRequest",
        tool_name: "exec_command",
        tool_input: { cmd: "git push --force origin main" },
      }),
    ).toEqual({
      kind: "permission",
      tool: "exec_command",
      summary: "Ran `git push --force origin main`",
      input: "git push --force origin main",
      options: ["Yes, proceed", "No"],
      keys: ["1", "\x1b"],
      answerable: true,
      risky: true,
    });
  });

  test("supports edits, patches, URLs, queries, and generic tool_input fallback", () => {
    expect(
      codexPromptFromHook({
        hook_event_name: "PermissionRequest",
        tool_name: "Edit",
        cwd: "/repo",
        tool_input: { file_path: "/repo/src/app.ts" },
      }),
    ).toEqual({
      kind: "permission",
      tool: "Edit",
      summary: "Edited src/app.ts",
      input: "/repo/src/app.ts",
      options: ["Yes, proceed", "No"],
      keys: ["1", "\x1b"],
      answerable: true,
    });

    expect(
      codexPromptFromHook({
        hook_event_name: "PermissionRequest",
        tool_name: "apply_patch",
        cwd: "/repo",
        tool_input: { patch: "*** Begin Patch\n*** Update File: /repo/README.md\n@@\n-a\n+b\n*** End Patch" },
      }),
    ).toMatchObject({
      kind: "permission",
      tool: "apply_patch",
      summary: "Edited README.md",
    });

    const mcp = codexPromptFromHook({
      hook_event_name: "PermissionRequest",
      tool_name: "mcp__github__create_issue",
      tool_input: { repo: "a/b", token: "ghp_1234567890abcdefghij123456" },
    }) as any;
    expect(mcp.tool).toBe("mcp__github__create_issue");
    expect(mcp.summary).toBe("mcp__github__create_issue");
    expect(mcp.input).not.toContain("ghp_1234567890");

    expect(
      codexPromptFromHook({
        hook_event_name: "PermissionRequest",
      }),
    ).toEqual({
      kind: "permission",
      tool: "Codex",
      summary: "Codex",
      options: ["Yes, proceed", "No"],
      keys: ["1", "\x1b"],
      answerable: true,
    });
  });
});

describe("parseCodexApproval and withCodexScreenOptions", () => {
  test("parses live-probed Codex command approval, strips shortcuts, and maps esc row", () => {
    const parsed = parseCodexApproval(LIVE_APPROVAL_SCREEN);
    expect(parsed).toEqual({
      header: "Would you like to run the following command?",
      body: [
        "Environment: local",
        "Reason: Do you want to allow this shell command to make a network request to example.com?",
        "$ curl -sI https://example.com",
      ].join("\n"),
      rows: [
        { n: 1, label: "Yes, proceed" },
        { n: 2, label: "Yes, and don't ask again for commands that start with `curl -sI https://example.com`" },
        { n: 3, label: "No, and tell Codex what to do differently", esc: true },
      ],
      cursor: 1,
    });

    const hookPrompt = codexPromptFromHook({
      hook_event_name: "PermissionRequest",
      tool_name: "Bash",
      tool_input: { command: "curl -sI https://example.com" },
    })!;
    expect(withCodexScreenOptions(hookPrompt, LIVE_APPROVAL_SCREEN)).toEqual({
      kind: "permission",
      tool: "Bash",
      summary: "Ran `curl -sI https://example.com`",
      input: "curl -sI https://example.com",
      options: [
        "Yes, proceed",
        "Yes, and don't ask again for commands that start with `curl -sI https://example.com`",
        "No, cancel",
      ],
      keys: ["1", "2", "\x1b"],
      answerable: true,
    });
  });

  test("joins multi-line wrapped options and parses edit, network, permissions, and terminal-input headers", () => {
    const wrapped = [
      'Do you want to approve network access to "api.example.com"?',
      "  Method: GET",
      "› 1. Yes, allow once (y)",
      "  2. Yes, and always allow network access",
      "     to `api.example.com` (a)",
      "  3. No, continue without running it (n)",
      "  4. No, and tell Codex what to do differently",
      "",
      "Press enter to confirm or esc to cancel",
    ].join("\n");
    expect(parseCodexApproval(wrapped)).toEqual({
      header: 'Do you want to approve network access to "api.example.com"?',
      body: "Method: GET",
      rows: [
        { n: 1, label: "Yes, allow once" },
        { n: 2, label: "Yes, and always allow network access to `api.example.com`" },
        { n: 3, label: "No, continue without running it" },
        { n: 4, label: "No, and tell Codex what to do differently", esc: true },
      ],
      cursor: 1,
    });

    for (const h of [
      "Would you like to make the following edits?",
      "Would you like to grant these permissions?",
      "Would you like to send input to the existing terminal?",
      "Would you like to send input to terminal proc-1?",
      "Approval needed in worker-1",
      "Allow this tool execution?",
      "Approve network request to api.example.com?",
      "Confirm file modifications?",
      "Run this command outside the sandbox?",
    ]) {
      const scr = `${h}\n  rm -rf /tmp/old\n› 1. Yes, proceed (y)\n  2. No, and tell Codex what to do differently (esc)\n`;
      const base = codexPromptFromHook({ hook_event_name: "PermissionRequest", tool_name: "Codex" })!;
      const enriched = withCodexScreenOptions(base, scr) as any;
      expect(enriched.options).toEqual(["Yes, proceed", "No, cancel"]);
      expect(enriched.keys).toEqual(["1", "\x1b"]);
      expect(enriched.input).toBe("rm -rf /tmp/old");
      expect(enriched.risky).toBe(true);
    }

    // Wrapped Allow/Approve header is also parsed, while composer/stale tail/request_user_input remain rejected.
    const wrappedAllow = [
      "  Allow this shell command to access",
      "  the production cluster?",
      "    $ kubectl get pods",
      "› 1. Yes, proceed (y)",
      "  2. No, cancel (esc)",
      "",
      "  Press enter to confirm or esc to cancel",
    ].join("\n");
    expect(parseCodexApproval(wrappedAllow)?.header).toBe("Allow this shell command to access the production cluster?");
    expect(parseCodexApproval(`${wrappedAllow}\n› Ask Codex to do anything`)).toBeUndefined();
    expect(parseCodexApproval(`${wrappedAllow}\n■ Conversation interrupted`)).toBeUndefined();
    expect(
      parseCodexApproval(
        [
          "  Question 1/1 (1 unanswered)",
          "  Allow dark mode?",
          "› 1. Yes",
          "  2. No",
          "  3. None of the above",
          "  tab to add notes | enter to submit answer",
        ].join("\n"),
      ),
    ).toBeUndefined();
  });

  test("ignores stale scrollback approvals when composer or later output is below, and recovers bare approvals", () => {
    const withComposer = [
      LIVE_APPROVAL_SCREEN,
      "",
      "────────────────────────────────────────────────────────────────────────",
      "› Ask Codex to do anything",
      "────────────────────────────────────────────────────────────────────────",
      "  ? for shortcuts",
    ].join("\n");
    expect(parseCodexApproval(withComposer)).toBeUndefined();

    const afterEsc = [
      LIVE_APPROVAL_SCREEN,
      "✗ You canceled the request to run curl -sI https://example.com",
      "■ Conversation interrupted",
    ].join("\n");
    expect(parseCodexApproval(afterEsc)).toBeUndefined();

    expect(screenCodexApprovalPrompt(LIVE_APPROVAL_SCREEN)).toEqual({
      kind: "permission",
      tool: "Codex",
      summary: "Would you like to run the following command?",
      input: [
        "Environment: local",
        "Reason: Do you want to allow this shell command to make a network request to example.com?",
        "$ curl -sI https://example.com",
      ].join("\n"),
      options: [
        "Yes, proceed",
        "Yes, and don't ask again for commands that start with `curl -sI https://example.com`",
        "No, cancel",
      ],
      keys: ["1", "2", "\x1b"],
      answerable: true,
    });
  });
});

describe("parseCodexHooksReview and codexHooksReviewPrompt", () => {
  test("parses live-probed Hooks need review screen, tracks cursor, and skips Review hooks", () => {
    expect(parseCodexHooksReview(LIVE_HOOKS_SCREEN)).toEqual({
      summary: "Hooks need review",
      detail: "3 hooks are new or changed.\nHooks can run outside the sandbox after you trust them.",
      rows: [
        { n: 1, label: "Review hooks" },
        { n: 2, label: "Trust all and continue" },
        { n: 3, label: "Continue without trusting (hooks won't run)" },
      ],
      cursor: 1,
    });

    const moved = LIVE_HOOKS_SCREEN.replace("› 1. Review hooks", "  1. Review hooks").replace("  2. Trust all", "› 2. Trust all");
    expect(parseCodexHooksReview(moved)?.cursor).toBe(2);

    expect(codexHooksReviewPrompt(LIVE_HOOKS_SCREEN)).toEqual({
      kind: "permission",
      tool: "CodexHooks",
      summary: "Hooks need review",
      input: "3 hooks are new or changed.\nHooks can run outside the sandbox after you trust them.",
      options: ["Trust all and continue", "Continue without trusting"],
      keys: ["2", "3"],
      answerable: true,
      risky: true,
    });

    expect(codexHooksReviewPrompt(`${LIVE_HOOKS_SCREEN}\n› Ask Codex to do anything`)).toBeUndefined();
  });
});

describe("request_user_input question parsing, rollout scan, and answer steps", () => {
  test("codexPendingQuestion returns unanswered call, clears on output/task_complete/turn_aborted, and reads tail only", () => {
    const file = join(tmp, "rollout-q.jsonl");
    const t1 = "2026-12-12T10:00:01.000Z";
    const t2 = "2026-12-12T10:00:02.000Z";
    const args1 = JSON.stringify({
      questions: [
        {
          id: "fruit",
          header: "Fruit",
          question: "Which fruit?",
          options: [
            { label: "Apple", description: "Crisp red" },
            { label: "Pear", description: "Sweet green" },
          ],
        },
      ],
    });
    const args2 = JSON.stringify({
      questions: [{ id: "db", question: "Which database?", options: [{ label: "PostgreSQL (Recommended)" }, { label: "SQLite" }] }],
    });

    // 1. Answered call -> undefined; later unanswered async call -> returned
    writeFileSync(
      file,
      line("response_item", { type: "function_call", call_id: "c1", name: "request_user_input", arguments: args1 }, t1) +
        line("response_item", { type: "function_call_output", call_id: "c1", output: "{}" }, t1) +
        line("response_item", { type: "custom_tool_call", call_id: "c2", name: "request_user_input_async", input: args2 }, t2),
    );
    expect(codexPendingQuestion(file)).toEqual({
      callId: "c2",
      at: Date.parse(t2),
      questions: [{ question: "Which database?", multiSelect: false, options: [{ label: "PostgreSQL (Recommended)" }, { label: "SQLite" }] }],
    });

    // 2. custom_tool_call_output clears c2
    writeFileSync(
      file,
      line("response_item", { type: "custom_tool_call", call_id: "c2", name: "request_user_input_async", input: args2 }, t2) +
        line("response_item", { type: "custom_tool_call_output", call_id: "c2", output: "{}" }, t2),
    );
    expect(codexPendingQuestion(file)).toBeUndefined();

    // 3. task_complete and turn_aborted clear pending calls
    for (const endType of ["task_complete", "turn_aborted"]) {
      writeFileSync(
        file,
        line("response_item", { type: "function_call", call_id: "c3", name: "request_user_input", arguments: args1 }, t1) +
          line("event_msg", { type: endType }, t2),
      );
      expect(codexPendingQuestion(file)).toBeUndefined();
    }

    // 4. Tail > 256KB ignores old unanswered call before the tail
    writeFileSync(
      file,
      line("response_item", { type: "function_call", call_id: "c-old", name: "request_user_input", arguments: args1 }, t1) +
        line("event_msg", { type: "agent_note", text: "x".repeat(300_000) }, t1),
    );
    expect(codexPendingQuestion(file)).toBeUndefined();
  });

  test("codexTurnEndedAfter detects turn_aborted after hook timestamp unless a newer call/prompt occurred", () => {
    const file = join(tmp, "rollout-abort.jsonl");
    const t0 = "2026-12-12T10:00:00.000Z";
    const t1 = "2026-12-12T10:00:05.000Z";
    const t2 = "2026-12-12T10:00:10.000Z";
    writeFileSync(
      file,
      line("response_item", { type: "function_call", call_id: "c1", name: "exec_command", arguments: "{}" }, t0) +
        line("event_msg", { type: "turn_aborted", reason: "interrupted" }, t1),
    );
    expect(codexTurnEndedAfter(file, Date.parse(t0))).toBe(Date.parse(t1));
    expect(codexTurnEndedAfter(file, Date.parse(t1))).toBeUndefined();

    writeFileSync(
      file,
      line("event_msg", { type: "turn_aborted", reason: "interrupted" }, t1) +
        line("event_msg", { type: "item_completed", item: { type: "UserMessage", content: "next" } }, t2),
    );
    expect(codexTurnEndedAfter(file, Date.parse(t0))).toBeUndefined();
  });

  test("parseCodexQuestion, codexQuestionPrompt, and codexAnswerSteps handle wrapped options and open notes", () => {
    const screen = [
      "  Question 1/2 (2 unanswered)",
      "  Which layout should we use?",
      "",
      "  › 1. Side-by-",
      "       side panes  Show editor and preview together",
      "    2. Single pane",
      "    3. None of the above  Optionally, add details in notes (tab)",
      "",
      "  tab to add notes | enter to submit answer | ←/→ to navigate questions | esc to interrupt",
    ].join("\n");

    expect(parseCodexQuestion(screen)).toEqual({
      q: 1,
      of: 2,
      rows: [
        { n: 1, label: "Side-by- side panes Show editor and preview together" },
        { n: 2, label: "Single pane" },
        { n: 3, label: "None of the above Optionally, add details in notes (tab)" },
      ],
      cursor: 1,
    });

    const pending = {
      callId: "c-layout",
      at: 1000,
      questions: [
        {
          question: "Which layout should we use?",
          multiSelect: false,
          options: [{ label: "Side-by-side panes", description: "Show editor and preview together" }, { label: "Single pane" }],
        },
        {
          question: "Which theme?",
          multiSelect: false,
          options: [{ label: "Light" }, { label: "Dark" }],
        },
      ],
    };

    const prompt = codexQuestionPrompt(pending, screen)!;
    expect(prompt).toEqual({
      kind: "question",
      questions: pending.questions,
      answerable: true,
    });

    expect(
      codexAnswerSteps(prompt, [{ picks: [0] }, { text: "solarized\nlight" }], [["Side-by-side panes"], []]),
    ).toEqual({
      steps: [
        { expect: { q: 1, writing: false }, keys: "1" },
        { expect: { q: 2, cursor: 1, writing: false, otherRow: 3 }, keys: "\x1b[B\x1b[B" },
        { expect: { q: 2, cursor: 3, writing: false }, keys: "\t" },
        { expect: { q: 2, cursor: 3, writing: true, answer: "" }, keys: "\x1b[200~solarized light\x1b[201~" },
        { expect: { q: 2, cursor: 3, writing: true, answer: "solarized light" }, keys: "\r" },
      ],
    });

    // Refuses changed labels
    expect(codexAnswerSteps(prompt, [{ picks: [0] }, { picks: [0] }], [["Wrong"], ["Light"]])).toEqual({
      error: "the question changed",
    });

    // Notes box open: Add notes placeholder reads as empty answer; typed text reads back; codexSkipSteps clears notes first
    const notesEmpty = [
      "  Question 1/1 (1 unanswered)",
      "  Which theme?",
      "    1. Light",
      "    2. Dark",
      "  › 3. None of the above  Optionally, add details in notes (tab)",
      "  ────────────────────────────────────────────────────",
      "  › Add notes",
      "  ────────────────────────────────────────────────────",
      "  tab or esc to clear notes | enter to submit answer",
    ].join("\n");
    expect(parseCodexQuestion(notesEmpty)).toMatchObject({ q: 1, of: 1, cursor: 3, writing: true, answer: "" });
    expect(codexScreenMeets(notesEmpty, { q: 1, cursor: 3, writing: true, answer: "" }, 1)).toBe(true);
    expect(codexSkipSteps(notesEmpty)).toEqual([
      { expect: { q: 1, writing: true }, keys: "\x1b" },
      { expect: { q: 1, writing: false }, keys: "\x1b" },
    ]);

    const notesTyped = notesEmpty.replace("› Add notes", "› solarized light");
    expect(parseCodexQuestion(notesTyped)).toMatchObject({ q: 1, of: 1, cursor: 3, writing: true, answer: "solarized light" });
    expect(codexScreenMeets(notesTyped, { q: 1, cursor: 3, writing: true, answer: "solarized light" }, 1)).toBe(true);
  });

  test("parseCodexApproval handles Do you want to proceed and generic approval overlays with confirm/cancel footer", () => {
    const proceed = [
      "  Do you want to proceed?",
      "    Action: delete 3 stale records",
      "",
      "› 1. Yes, proceed (y)",
      "  2. No, and tell Codex what to do differently (esc)",
      "",
      "  Press enter to confirm or esc to cancel",
    ].join("\n");
    expect(parseCodexApproval(proceed)).toEqual({
      header: "Do you want to proceed?",
      body: "Action: delete 3 stale records",
      rows: [
        { n: 1, label: "Yes, proceed" },
        { n: 2, label: "No, and tell Codex what to do differently", esc: true },
      ],
      cursor: 1,
    });

    const mcpElicit = [
      "• Calling slack.post_message",
      "",
      "  MCP server \"slack\" requests approval",
      "    Tool: post_message",
      "    Channel: #engineering",
      "",
      "› 1. Approve once",
      "  2. Approve for this session",
      "  3. Decline",
      "",
      "  Press enter to confirm or esc to cancel",
    ].join("\n");
    expect(parseCodexApproval(mcpElicit)).toEqual({
      header: 'MCP server "slack" requests approval',
      body: "Tool: post_message\nChannel: #engineering",
      rows: [
        { n: 1, label: "Approve once" },
        { n: 2, label: "Approve for this session" },
        { n: 3, label: "Decline" },
      ],
      cursor: 1,
    });

    // Does NOT misread a plain numbered list without an approval footer or shortcut hints
    const plainList = [
      "  Options to consider:",
      "› 1. First choice",
      "  2. Second choice",
    ].join("\n");
    expect(parseCodexApproval(plainList)).toBeUndefined();

    // Does NOT false-positive on indented numbered prose under a matching question without a cursor
    const proseList = [
      "  Do you want to compare the options?",
      "  1. Keep the old flow",
      "  2. Switch to the new flow",
    ].join("\n");
    expect(parseCodexApproval(proseList)).toBeUndefined();

    // Scrollback with an older approval or prose header does NOT hide a live generic/MCP approval below
    const withOlderScrollback = [
      LIVE_APPROVAL_SCREEN,
      "• Ran curl",
      "",
      mcpElicit,
    ].join("\n");
    expect(parseCodexApproval(withOlderScrollback)).toEqual({
      header: 'MCP server "slack" requests approval',
      body: "Tool: post_message\nChannel: #engineering",
      rows: [
        { n: 1, label: "Approve once" },
        { n: 2, label: "Approve for this session" },
        { n: 3, label: "Decline" },
      ],
      cursor: 1,
    });

    // Does NOT misread Hooks need review as a generic approval
    expect(parseCodexApproval(LIVE_HOOKS_SCREEN)).toBeUndefined();

    // Does NOT misread Codex picker menus ("esc to go back") as an approval
    const modelMenu = [
      "  Select model",
      "› 1. GPT-6.3-Astra",
      "  2. GPT-6.2-Sol",
      "",
      "  Press enter to confirm or esc to go back",
    ].join("\n");
    expect(parseCodexApproval(modelMenu)).toBeUndefined();

    // Long (>25-line) edit/command approval with indented divider and body question preserves real top header and full body
    const longPatch = [
      "  Would you like to make the following edits?",
      "    --- a/src/app.ts",
      "    ─── section ───",
      ...Array.from({ length: 30 }, (_, idx) => `    + line ${idx + 1}`),
      "    Do you want to keep this comment?",
      "› 1. Yes, proceed (y)",
      "  2. No, and tell Codex what to do differently (esc)",
      "",
      "  Press enter to confirm or esc to cancel",
    ].join("\n");
    const parsedLong = parseCodexApproval(longPatch);
    expect(parsedLong?.header).toBe("Would you like to make the following edits?");
    expect(parsedLong?.body).toContain("--- a/src/app.ts");
    expect(parsedLong?.body).toContain("+ line 30");
  });

  test("codexTurnEndedAfter detects task_complete with error, ignores nested sub-turn completions, and resets on task_started", () => {
    const file = join(tmp, "rollout-error-end.jsonl");
    const t0 = "2026-12-16T11:59:44.705Z";
    const t1 = "2026-12-16T11:59:48.558Z";
    const t2 = "2026-12-16T12:00:10.000Z";

    // Cyber policy task_complete after PostToolUse
    writeFileSync(
      file,
      line("response_item", { type: "custom_tool_call", call_id: "c1", name: "exec", input: "ls" }, t0) +
        line(
          "event_msg",
          {
            type: "task_complete",
            root_turn_id: "turn-1",
            turn_id: "turn-1",
            last_agent_message: null,
            error: { message: "This content was flagged for possible cybersecurity risk.", codex_error_info: "cyber_policy" },
          },
          t1,
        ),
    );
    expect(codexTurnEndedAfter(file, Date.parse(t0))).toBe(Date.parse(t1));

    // Nested sub-turn task_complete (turn_id !== root_turn_id) does not end the root turn
    writeFileSync(
      file,
      line("event_msg", { type: "task_started", turn_id: "turn-root" }, t0) +
        line("event_msg", { type: "task_complete", root_turn_id: "turn-root", turn_id: "turn-sub", last_agent_message: null }, t1),
    );
    expect(codexTurnEndedAfter(file, Date.parse(t0))).toBeUndefined();

    // Newer task_started clears an earlier task_complete
    writeFileSync(
      file,
      line("event_msg", { type: "task_complete", root_turn_id: "turn-1", turn_id: "turn-1", last_agent_message: "ok" }, t1) +
        line("event_msg", { type: "task_started", turn_id: "turn-2" }, t2),
    );
    expect(codexTurnEndedAfter(file, Date.parse(t0))).toBeUndefined();
  });
});
