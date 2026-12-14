import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agyAnswerSteps,
  agyPendingCall,
  agyPrompt,
  agyScreenMeets,
  agySkipSteps,
  agyTrustSteps,
  parseAgyApproval,
  parseAgyGenericApproval,
  parseAgyQuestion,
  parseAgyTrust,
} from "../src/agyprompt";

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

  test("unwraps JSON-quoted string args in compact transcript.jsonl while preserving transcript_full.jsonl", () => {
    const compact = join(tmp, "transcript.jsonl");
    const full = join(tmp, "transcript_full.jsonl");
    const compactArgs = {
      CommandLine: JSON.stringify('rsync -az "src/" dst/'),
      toolSummary: JSON.stringify("Sync iOS"),
      WaitMsBeforeAsync: 5000,
      malformed: '"unterminated',
    };
    writeFileSync(compact, reply(4, [{ name: "run_command", args: compactArgs }]));
    expect(agyPendingCall(compact, 5)).toEqual({
      name: "run_command",
      args: {
        CommandLine: 'rsync -az "src/" dst/',
        toolSummary: "Sync iOS",
        WaitMsBeforeAsync: 5000,
        malformed: '"unterminated',
      },
    });

    const fullArgs = { CommandLine: '"echo hi"', toolSummary: '"Literal summary"' };
    writeFileSync(full, reply(4, [{ name: "run_command", args: fullArgs }]));
    expect(agyPendingCall(full, 5)).toEqual({ name: "run_command", args: fullArgs });

    const suffixed = join(tmp, "my-transcript.jsonl");
    writeFileSync(suffixed, reply(4, [{ name: "run_command", args: compactArgs }]));
    expect(agyPendingCall(suffixed, 5)).toEqual({ name: "run_command", args: compactArgs });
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

  test("a long command with midline ellipsis '⋯ (N lines hidden)' also matches the logged call", () => {
    const long = "python3 sync.py && python3 -c '\nimport json, yaml\nfrom pathlib import Path\nprint(Path.home())\n'";
    const screen = [
      "Requesting permission for:",
      "   python3 sync.py && python3 -c '",
      "   import json, yaml",
      "   from pathlib import Path",
      "",
      "   ⋯ (79 lines hidden)",
      "",
      "Run this command?",
      "> 1. Yes, run command",
      "  2. Yes, and always allow in this conversation for commands that start with 'python3 -c '",
      "import json, yaml",
      "  3. Yes, and always allow for commands that start with 'python3 -c ' (Persist to settings.json)",
      "  4. No, cancel",
      "",
      "  ↑/↓ Navigate · tab Amend · ctrl+g edit/expand command · ctrl+r Review",
      "esc to cancel                                              auto · Gemini 4 Neon · high",
    ].join("\n");
    const p = agyPrompt({ kind: "approval", tool: "Bash", step: 170 }, { name: "run_command", args: { CommandLine: long } }, screen);
    expect(p).toMatchObject({
      kind: "permission",
      tool: "Bash",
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
    // When sameCommand fails on a Run this command? dialog (different prefix or shorter than shown), return undefined instead of falling through.
    expect(agyPrompt(approval, run(long.replace("builder@", "root@")), screen("approval-hidden.txt"))).toBeUndefined();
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

  test("Bash approvals return undefined when Run this command? disagrees with the pending call, keep non-Persist rows when matched, and return undefined on missing screen", () => {
    expect(agyPrompt(approval, run("printf hello > out.txt"), screen("working.txt"))).toBeUndefined();

    // Mismatched Run this command? dialog (e.g. stale step 1 still on screen while pending call is step 2) returns undefined instead of falling through.
    expect(agyPrompt(approval, run("printf other > out.txt"), screen("approval.txt"))).toBeUndefined();
    const staleStep1Screen = [
      "Requesting permission for:",
      "   ls -la",
      "Run this command?",
      "> 1. Yes, run command",
      "  2. Yes, and always allow in this conversation for commands that start with 'ls -la'",
      "  3. Yes, and always allow for commands that start with 'ls -la' (Persist to settings.json)",
      "  4. No, cancel",
      "  ↑/↓ Navigate",
    ].join("\n");
    expect(agyPrompt({ kind: "approval", tool: "Bash", step: 7 }, run("npm test", "Run tests"), staleStep1Screen)).toBeUndefined();

    // Altered choice wording (missing standard "No, cancel") keeps all non-Persist rows 1..9.
    const altered = agyPrompt(approval, run("printf hello > out.txt"), screen("approval.txt").replace("No, cancel", "No"))!;
    expect(altered).toEqual({
      kind: "permission",
      tool: "Bash",
      summary: "Write hello to out.txt",
      input: "printf hello > out.txt",
      options: [
        "Yes, run command",
        "Yes, and always allow in this conversation for commands that start with 'printf hello > out.txt'",
        "No",
      ],
      keys: ["1", "2", "4"],
      answerable: true,
    });
  });

  test("Bash BypassSandbox, 2-option Bash, truncated Bash without (N lines hidden), and different TUI framing", () => {
    // 1. BypassSandbox: "Run this command outside the sandbox?" + leading whitespace + 2 choices
    const bypassScreen = [
      "Command",
      "─".repeat(60),
      "  Requesting permission for:",
      "   rm -rf /tmp/sandbox-bypass",
      "",
      "Run this command outside the sandbox?",
      "❯ 1. Yes, run outside sandbox",
      "  2. No, cancel",
      "  Esc to cancel",
    ].join("\n");
    expect(parseAgyApproval(bypassScreen)).toEqual({
      command: "rm -rf /tmp/sandbox-bypass",
      rows: [
        { n: 1, label: "Yes, run outside sandbox" },
        { n: 2, label: "No, cancel" },
      ],
    });
    expect(agyPrompt(approval, run("rm -rf /tmp/sandbox-bypass", "Clean temp dir"), bypassScreen)).toEqual({
      kind: "permission",
      tool: "Bash",
      summary: "Clean temp dir",
      input: "rm -rf /tmp/sandbox-bypass",
      options: ["Yes, run outside sandbox", "No, cancel"],
      keys: ["1", "2"],
      answerable: true,
      risky: true,
    });

    // 2. Standard "Run this command?" with only 2 kept rows (no ALWAYS row, Persist row dropped)
    const twoOptionBash = [
      "Requesting permission for:",
      "   ls -la",
      "Run this command?",
      "> 1. Yes, run command",
      "  2. Yes, always allow (Persist to settings.json)",
      "  3. No, cancel",
    ].join("\n");
    expect(agyPrompt(approval, run("ls -la", ""), twoOptionBash)).toEqual({
      kind: "permission",
      tool: "Bash",
      summary: "Run a command",
      input: "ls -la",
      options: ["Yes, run command", "No, cancel"],
      keys: ["1", "3"],
      answerable: true,
    });

    // 3. Single-line trailing-ellipsis truncated Bash command (…, ⋯, ...) matches via sameCommand and parses as Bash approval
    const fullCmd = 'python3 -c "import os; os.system(\'rm -rf /tmp/build\')"';
    const truncatedScreen = [
      "Requesting permission for:",
      '   python3 -c "import os; os.sys…',
      "",
      "Run this command?",
      "❯ 1. Yes, run command",
      "",
      "  2. No, cancel",
      "  Enter to confirm",
    ].join("\n");
    expect(agyPrompt(approval, run(fullCmd, "Run cleanup script"), truncatedScreen)).toEqual({
      kind: "permission",
      tool: "Bash",
      summary: "Run cleanup script",
      input: fullCmd,
      options: ["Yes, run command", "No, cancel"],
      keys: ["1", "2"],
      answerable: true,
      risky: true,
    });
    for (const marker of ["...", "…", "⋯"]) {
      const longCmd = "python3 scripts/deploy.py --env staging --dry-run";
      const stdTruncated = [
        "Requesting permission for:",
        `   python3 scripts/deploy.py --env ${marker}`,
        "Run this command?",
        "> 1. Yes, run command",
        "  2. Yes, and always allow in this conversation for commands that start with 'python3 scripts/deploy.py'",
        "  3. Yes, and always allow for commands that start with 'python3 scripts/deploy.py' (Persist to settings.json)",
        "  4. No, cancel",
      ].join("\n");
      expect(agyPrompt(approval, run(longCmd, "Dry-run deploy"), stdTruncated)).toEqual({
        kind: "permission",
        tool: "Bash",
        summary: "Dry-run deploy",
        input: longCmd,
        options: ["Yes, run command", "Yes, and always allow in this conversation", "No, cancel"],
        keys: ["1", "2", "4"],
        answerable: true,
        risky: true,
      });
      expect(agyPrompt(approval, run("python3 scripts/other.py --env staging", "Other"), stdTruncated)).toBeUndefined();
    }

    // 4. Different TUI framing without "Requesting permission for:" and without "?" heading
    const altBashScreen = [
      "Command",
      "─".repeat(60),
      "Execute command outside sandbox",
      "  git push --force origin main",
      "❯ 1. Allow once",
      "  2. Always allow (Persist to settings.json)",
      "  3. Deny",
      "esc to cancel",
    ].join("\n");
    expect(agyPrompt(approval, run("git push --force origin main", ""), altBashScreen)).toEqual({
      kind: "permission",
      tool: "Bash",
      summary: "Bash: git push --force origin main",
      input: "git push --force origin main",
      options: ["Allow once", "Deny"],
      keys: ["1", "3"],
      answerable: true,
      risky: true,
    });
  });

  test("Run this command? with a blank-line-separated warning paragraph matches exact or ellipsis-truncated command and rejects mismatches", () => {
    const noticeScreen = [
      "Requesting permission for:",
      "   rsync -az --delete dist/ host:/app/",
      "",
      "Warning: BypassSandbox requested — this command will run outside the sandbox.",
      "",
      "Run this command?",
      "> 1. Yes, run command",
      "  2. Yes, and always allow in this conversation for commands that start with 'rsync -az'",
      "  3. Yes, and always allow for commands that start with 'rsync -az' (Persist to settings.json)",
      "  4. No, cancel",
    ].join("\n");
    expect(parseAgyApproval(noticeScreen)).toEqual({
      command: "rsync -az --delete dist/ host:/app/",
      rows: [
        { n: 1, label: "Yes, run command" },
        { n: 2, label: "Yes, and always allow in this conversation for commands that start with 'rsync -az'" },
        { n: 3, label: "Yes, and always allow for commands that start with 'rsync -az' (Persist to settings.json)" },
        { n: 4, label: "No, cancel" },
      ],
    });
    expect(agyPrompt(approval, run("rsync -az --delete dist/ host:/app/", "Sync iOS"), noticeScreen)).toEqual({
      kind: "permission",
      tool: "Bash",
      summary: "Sync iOS",
      input: "rsync -az --delete dist/ host:/app/",
      options: ["Yes, run command", "Yes, and always allow in this conversation", "No, cancel"],
      keys: ["1", "2", "4"],
      answerable: true,
      risky: true,
    });
    // Mismatched command must still be rejected.
    expect(agyPrompt(approval, run("npm test", "Run tests"), noticeScreen)).toBeUndefined();

    // Trailing-ellipsis truncated command block alongside a warning paragraph also matches.
    const truncNotice = noticeScreen.replace("rsync -az --delete dist/ host:/app/", "rsync -az --delete dist/ h…");
    expect(agyPrompt(approval, run("rsync -az --delete dist/ host:/app/", "Sync iOS"), truncNotice)).toMatchObject({
      kind: "permission",
      tool: "Bash",
      summary: "Sync iOS",
      input: "rsync -az --delete dist/ host:/app/",
      keys: ["1", "2", "4"],
      answerable: true,
      risky: true,
    });
    expect(agyPrompt(approval, run("scp dist/ host:/app/", "Copy"), truncNotice)).toBeUndefined();

    // Unrecognized unindented UI notice after indented command block is also stripped.
    const customNoticeScreen = noticeScreen.replace(
      "Warning: BypassSandbox requested — this command will run outside the sandbox.",
      "This command will execute outside the sandbox.",
    );
    expect(agyPrompt(approval, run("rsync -az --delete dist/ host:/app/", "Sync iOS"), customNoticeScreen)).toMatchObject({
      kind: "permission",
      input: "rsync -az --delete dist/ host:/app/",
      keys: ["1", "2", "4"],
    });
  });

  test("multi-line commands with blank lines reject stale partial prefixes and still match with trailing warnings", () => {
    const multiLineCmd = "git status\n\ngit push --force origin main";
    const indentedMultiScreen = [
      "Requesting permission for:",
      "   git status",
      "",
      "   git push --force origin main",
      "",
      "Run this command?",
      "> 1. Yes, run command",
      "  2. Yes, and always allow in this conversation for commands that start with 'git status'",
      "  3. Yes, and always allow for commands that start with 'git status' (Persist to settings.json)",
      "  4. No, cancel",
    ].join("\n");
    // (a) Stale step-1 call "git status" must be rejected when screen shows multi-line step-2 command.
    expect(agyPrompt(approval, run("git status", "Check status"), indentedMultiScreen)).toBeUndefined();
    expect(agyPrompt(approval, run(multiLineCmd, "Check and force push"), indentedMultiScreen)).toMatchObject({
      kind: "permission",
      tool: "Bash",
      summary: "Check and force push",
      input: multiLineCmd,
      keys: ["1", "2", "4"],
      risky: true,
    });
    const unindentedMultiScreen = indentedMultiScreen
      .replace("   git status", "git status")
      .replace("   git push --force origin main", "git push --force origin main");
    expect(agyPrompt(approval, run("git status", "Check status"), unindentedMultiScreen)).toBeUndefined();
    expect(agyPrompt(approval, run(multiLineCmd, "Check and force push"), unindentedMultiScreen)).toMatchObject({
      kind: "permission",
      input: multiLineCmd,
      keys: ["1", "2", "4"],
    });

    // (b) Multi-line command with an internal blank line PLUS a trailing blank-line-separated Warning paragraph matches cleanly.
    const multiWithNoticeScreen = [
      "Requesting permission for:",
      "   git status",
      "",
      "   git push --force origin main",
      "",
      "Warning: Running outside sandbox",
      "",
      "Run this command?",
      "> 1. Yes, run command",
      "  2. Yes, and always allow in this conversation for commands that start with 'git status'",
      "  3. Yes, and always allow for commands that start with 'git status' (Persist to settings.json)",
      "  4. No, cancel",
    ].join("\n");
    expect(agyPrompt(approval, run(multiLineCmd, "Check and force push"), multiWithNoticeScreen)).toMatchObject({
      kind: "permission",
      tool: "Bash",
      summary: "Check and force push",
      input: multiLineCmd,
      keys: ["1", "2", "4"],
      answerable: true,
      risky: true,
    });
    expect(agyPrompt(approval, run("git status", "Check status"), multiWithNoticeScreen)).toBeUndefined();

    // (c) Long command with "… (N lines hidden)" PLUS a trailing blank-line-separated Warning paragraph matches cleanly.
    const longCmd = "echo start\nline 2\nline 3\nline 4\necho end";
    const hiddenWithNotice = [
      "Requesting permission for:",
      "   echo start",
      "   … (3 lines hidden)",
      "",
      "Warning: Running outside sandbox",
      "",
      "Run this command?",
      "> 1. Yes, run command",
      "  2. Yes, and always allow in this conversation for commands that start with 'echo start'",
      "  3. Yes, and always allow for commands that start with 'echo start' (Persist to settings.json)",
      "  4. No, cancel",
    ].join("\n");
    expect(agyPrompt(approval, run(longCmd, "Run script"), hiddenWithNotice)).toMatchObject({
      kind: "permission",
      tool: "Bash",
      summary: "Run script",
      input: longCmd,
      keys: ["1", "2", "4"],
      answerable: true,
    });

    const hiddenWithTailAndNotice = [
      "Requesting permission for:",
      "   echo start",
      "   … (3 lines hidden)",
      "   echo end",
      "",
      "Warning: BypassSandbox requested",
      "",
      "Run this command?",
      "> 1. Yes, run command",
      "  2. Yes, and always allow in this conversation for commands that start with 'echo start'",
      "  3. Yes, and always allow for commands that start with 'echo start' (Persist to settings.json)",
      "  4. No, cancel",
    ].join("\n");
    expect(agyPrompt(approval, run(longCmd, "Run script"), hiddenWithTailAndNotice)).toMatchObject({
      kind: "permission",
      tool: "Bash",
      summary: "Run script",
      input: longCmd,
      keys: ["1", "2", "4"],
      answerable: true,
    });
    expect(agyPrompt(approval, run("echo start\nline 2\nline 3\nline 4\necho other", "Other"), hiddenWithTailAndNotice)).toBeUndefined();
  });

  test("non-Bash tool approvals (file access, edit, MCP) and call-less approvals fall back to parseAgyGenericApproval and drop Persist rows", () => {
    const readScreen = [
      "Read",
      "─".repeat(80),
      "",
      "Requesting permission for:",
      "   /Users/mbeato/project/.env",
      "",
      "Allow access to this file?",
      "> 1. Yes, allow once",
      "  2. Yes, allow for this session",
      "  3. Yes, always allow (Persist to settings.json)",
      "  4. No, cancel",
      "",
      "  ↑/↓ Navigate · enter Confirm",
    ].join("\n");
    expect(agyPrompt({ kind: "approval", tool: "Read", step: 5 }, { name: "read_file", args: { Path: "/Users/mbeato/project/.env" } }, readScreen)).toEqual({
      kind: "permission",
      tool: "Read",
      summary: "Read: /Users/mbeato/project/.env",
      input: "/Users/mbeato/project/.env",
      options: ["Yes, allow once", "Yes, allow for this session", "No, cancel"],
      keys: ["1", "2", "4"],
      answerable: true,
    });

    const editScreen = [
      "Edit",
      "─".repeat(80),
      "",
      "Requesting permission for:",
      "   /Users/mbeato/project/src/app.ts",
      "",
      "Allow this edit?",
      "> 1. Yes, edit file",
      "  2. Always allow edits (persist to settings.json)",
      "  3. No, cancel",
      "",
      "  ↑/↓ Navigate",
    ].join("\n");
    expect(
      agyPrompt(
        { kind: "approval", tool: "Edit", step: 6 },
        { name: "edit_file", args: { TargetFile: "/Users/mbeato/project/src/app.ts", toolSummary: "  Update   app handler  " } },
        editScreen,
      ),
    ).toEqual({
      kind: "permission",
      tool: "Edit",
      summary: "Update app handler",
      input: "/Users/mbeato/project/src/app.ts",
      options: ["Yes, edit file", "No, cancel"],
      keys: ["1", "3"],
      answerable: true,
    });

    const mcpScreen = [
      "MCP",
      "─".repeat(80),
      "",
      "Allow MCP tool execution?",
      "> 1. Allow once",
      "  2. Deny",
      "",
    ].join("\n");
    expect(
      agyPrompt(
        { kind: "approval", tool: "MCP", step: 7 },
        { name: "call_mcp_tool", args: { ServerName: "github", ToolName: "create_issue" } },
        mcpScreen,
      ),
    ).toEqual({
      kind: "permission",
      tool: "MCP",
      summary: "MCP: github: create_issue",
      input: "github: create_issue",
      options: ["Allow once", "Deny"],
      keys: ["1", "2"],
      answerable: true,
    });

    // Fallback when call is missing uses parsed.body for input and parsed.question for summary; secrets redacted; riskyCommand flagged.
    expect(agyPrompt({ kind: "approval", tool: "Read", step: 8 }, undefined, readScreen)).toEqual({
      kind: "permission",
      tool: "Read",
      summary: "Allow access to this file?",
      input: "/Users/mbeato/project/.env",
      options: ["Yes, allow once", "Yes, allow for this session", "No, cancel"],
      keys: ["1", "2", "4"],
      answerable: true,
    });

    const secretUrlPrompt = agyPrompt(
      { kind: "approval", tool: "WebFetch", step: 9 },
      { name: "web_fetch", args: { url: "https://u:hunter2@api.example.com/v1" } },
      mcpScreen,
    ) as any;
    expect(secretUrlPrompt.input).toBe("https://u:…@api.example.com/v1");
    expect(secretUrlPrompt.summary).toBe("WebFetch: https://u:…@api.example.com/v1");

    const riskyGeneric = agyPrompt(
      { kind: "approval", tool: "Custom", step: 10 },
      { name: "custom_delete", args: { CommandLine: "rm -rf /tmp/old" } },
      mcpScreen,
    ) as any;
    expect(riskyGeneric.risky).toBe(true);

    // Fewer than 2 remaining rows after filtering Persist to -> undefined.
    const onlyOneLeft = [
      "Allow access to this file?",
      "> 1. Yes (Persist to settings.json)",
      "  2. No, cancel",
      "",
    ].join("\n");
    expect(agyPrompt({ kind: "approval", tool: "Read", step: 11 }, undefined, onlyOneLeft)).toBeUndefined();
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
    expect(agyPrompt(question, { name: "ask_question", args: { questions: "not json" } }, screen("question-single.txt"))).toBeUndefined();
  });

  test("2-question Neon prompt with wrapped hyphenated options, subagent footer strip under rules, and JSON-stringified args.questions", () => {
    const neonScreen = [
      "Question",
      "─".repeat(100),
      "",
      "Question 1/2: Which layout?",
      "",
      "> 1. side-",
      "     by-side",
      "  2. api/",
      "     v2-only",
      "  3. Write-in...",
      "  ↑/↓ Navigate · → Next · enter Select · esc Skip",
      "─".repeat(100),
      "  ● Agent(Inspect layout components) — running",
      "─".repeat(100),
      "esc to cancel · 1 subagent(s)                                                                       Gemini 4 Neon · high",
    ].join("\n");

    expect(parseAgyQuestion(neonScreen)).toEqual({
      q: 1,
      of: 2,
      rows: [
        { n: 1, label: "side- by-side" },
        { n: 2, label: "api/ v2-only" },
        { n: 3, label: "Write-in..." },
      ],
      cursor: 1,
    });

    const jsonCall = {
      name: "ask_question",
      args: {
        questions: JSON.stringify([
          { question: "Which layout?", options: ["side-by-side", "api/v2-only"], is_multi_select: false },
          { question: "Ship now?", options: ["yes", "no"], is_multi_select: false },
        ]),
      },
    };
    expect(agyPrompt(question, jsonCall, neonScreen)).toEqual({
      kind: "question",
      questions: [
        { question: "Which layout?", multiSelect: false, options: [{ label: "side-by-side" }, { label: "api/v2-only" }] },
        { question: "Ship now?", multiSelect: false, options: [{ label: "yes" }, { label: "no" }] },
      ],
      answerable: true,
    });

    // Once answered and the actual composer input prompt appears below, it is no longer the active question.
    const withComposer = [
      neonScreen,
      "─".repeat(100),
      ">",
      "─".repeat(100),
      "? for shortcuts                                                                                     Gemini 4 Neon · high",
    ].join("\n");
    expect(parseAgyQuestion(withComposer)).toBeUndefined();
    expect(agyPrompt(question, jsonCall, withComposer)).toMatchObject({ kind: "question", answerable: false });

    // Footer/subagent/rule/Your answer lines directly below Write-in... without blank line do not concatenate onto Write-in...
    const tightWriting = [
      "Question 1/2: Which city?",
      "  1. Paris",
      "> 2. Write-in...",
      "  Your answer:",
      "  Tokyo",
      "  ↑/↓ Navigate",
    ].join("\n");
    expect(parseAgyQuestion(tightWriting)).toEqual({
      q: 1,
      of: 2,
      rows: [
        { n: 1, label: "Paris" },
        { n: 2, label: "Write-in..." },
      ],
      cursor: 2,
      writing: true,
      answer: "Tokyo",
    });

    for (const stopLine of ["─".repeat(40), "  ● Agent(sub) running", "  esc to cancel", "  Enter to confirm", "  ↑/↓ Navigate"]) {
      const tight = ["Question 1/1: Pick?", "> 1. a", "  2. Write-in...", stopLine].join("\n");
      expect(parseAgyQuestion(tight)?.rows.at(-1)?.label).toBe("Write-in...");
    }
    expect(parseAgyQuestion(["Question 1/1: Pick?", "> 1. a", "  2. Write-in...", "  ? for shortcuts"].join("\n"))).toBeUndefined();
  });

  test("parseAgyQuestion & agyPrompt handle ❯ cursor, X/✓/✔ checkboxes, spaced rows, and ask_question without Write-in...", () => {
    const spacedNoWriteIn = [
      "Question",
      "─".repeat(60),
      "Question 1/1: Pick colours?",
      "",
      "  1. [X] red",
      "",
      "❯ 2. [✓] blue",
      "",
      "  3. [✔] green",
      "  4. [ ] yellow",
      "  enter Submit · esc Skip",
    ].join("\n");
    expect(parseAgyQuestion(spacedNoWriteIn)).toEqual({
      q: 1,
      of: 1,
      rows: [
        { n: 1, label: "red", ticked: true },
        { n: 2, label: "blue", ticked: true },
        { n: 3, label: "green", ticked: true },
        { n: 4, label: "yellow", ticked: false },
      ],
      cursor: 2,
    });
    const call = ask([{ question: "Pick colours?", options: ["red", "blue", "green", "yellow"], is_multi_select: true }]);
    expect(agyPrompt(question, call, spacedNoWriteIn)).toMatchObject({ kind: "question", answerable: true });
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

describe("parseAgyTrust and agyTrustSteps", () => {
  const trustScreen = [
    "Accessing workspace:",
    "",
    "/tmp/blimp-trust-probe-oqvlj_bx",
    "",
    "Do you trust the contents of this project?",
    "",
    "Antigravity CLI requires permission to read, edit, and execute files here.",
    "",
    "> Yes, I trust this folder",
    "  No, exit",
    "",
    "  ↑/↓ Navigate · enter Confirm",
  ].join("\n");

  test("parses folder, cursor (> or ❯), and options", () => {
    expect(parseAgyTrust(trustScreen)).toEqual({
      folder: "/tmp/blimp-trust-probe-oqvlj_bx",
      cursor: "yes",
      options: ["Yes, I trust this folder", "No, exit"],
    });
    const cursorNo = trustScreen
      .replace("> Yes, I trust this folder", "  Yes, I trust this folder")
      .replace("  No, exit", "❯ No, exit");
    expect(parseAgyTrust(cursorNo)).toEqual({
      folder: "/tmp/blimp-trust-probe-oqvlj_bx",
      cursor: "no",
      options: ["Yes, I trust this folder", "No, exit"],
    });

    const numberedYes = trustScreen
      .replace("> Yes, I trust this folder", "> 1. Yes, I trust this folder")
      .replace("  No, exit", "  2. No, exit");
    expect(parseAgyTrust(numberedYes)).toEqual({
      folder: "/tmp/blimp-trust-probe-oqvlj_bx",
      cursor: "yes",
      options: ["Yes, I trust this folder", "No, exit"],
    });
    const numberedNo = trustScreen
      .replace("> Yes, I trust this folder", "  1. Yes, I trust this folder")
      .replace("  No, exit", "❯ 2. No, exit");
    expect(parseAgyTrust(numberedNo)?.cursor).toBe("no");
  });

  test("joins wrapped folder paths and falls back to empty folder when Accessing workspace: is absent", () => {
    const wrapped = trustScreen.replace("/tmp/blimp-trust-probe-oqvlj_bx", "/tmp/very-long-\npath-here");
    expect(parseAgyTrust(wrapped)?.folder).toBe("/tmp/very-long-path-here");
    const noHead = trustScreen.split("\n").slice(4).join("\n");
    expect(parseAgyTrust(noHead)).toEqual({
      folder: "",
      cursor: "yes",
      options: ["Yes, I trust this folder", "No, exit"],
    });
  });

  test("returns undefined for non-trust or answered screens", () => {
    expect(parseAgyTrust(screen("working.txt"))).toBeUndefined();
    expect(parseAgyTrust(screen("approval.txt"))).toBeUndefined();
    expect(parseAgyTrust(trustScreen + "\n" + "─".repeat(40) + "\n> \n")).toBeUndefined();
    expect(parseAgyTrust(trustScreen.replace("> Yes, I trust this folder", "  Yes, I trust this folder"))).toBeUndefined();
  });

  test("agyTrustSteps: Yes is Enter on yes; No is Down from yes then Enter on no", () => {
    expect(agyTrustSteps(0)).toEqual([{ cursor: "yes", keys: "\r" }]);
    expect(agyTrustSteps(1)).toEqual([{ cursor: "yes", keys: "\x1b[B" }, { cursor: "no", keys: "\r" }]);
    expect(agyTrustSteps(2)).toBeUndefined();
    expect(agyTrustSteps(-1)).toBeUndefined();
  });
});

describe("parseAgyGenericApproval", () => {
  test("extracts bottom-most question ending with ?, preview body after Requesting permission for:, and rows", () => {
    const s = [
      "Earlier output?",
      "1. Old item",
      "2. Old item 2",
      "─".repeat(60),
      "Requesting permission for:",
      "   /tmp/file.txt",
      "   read-only",
      "",
      "Allow access to this file?",
      "> 1. Yes, allow",
      "  2. No, cancel",
      "",
    ].join("\n");
    expect(parseAgyGenericApproval(s)).toEqual({
      question: "Allow access to this file?",
      body: "/tmp/file.txt\nread-only",
      rows: [
        { n: 1, label: "Yes, allow" },
        { n: 2, label: "No, cancel" },
      ],
    });
    expect(parseAgyGenericApproval(screen("question-single.txt"))).toBeUndefined();
    expect(parseAgyGenericApproval(screen("working.txt"))).toBeUndefined();
    expect(parseAgyGenericApproval("Allow?\n> 1. Only one\n\n")).toBeUndefined();
  });

  test("handles non-? headings, preview/diff lines between heading and 1., ❯/indented/spaced rows, and excludes ask_question without Write-in", () => {
    const diffWithQuestion = [
      "Edit",
      "─".repeat(60),
      "Allow editing /tmp/app.ts?",
      "  - const a = 1;",
      "  + const a = 2;",
      "   ❯ 1. Yes, apply edit",
      "",
      "     2. No, cancel",
      "  enter Confirm",
    ].join("\n");
    expect(parseAgyGenericApproval(diffWithQuestion)).toEqual({
      question: "Allow editing /tmp/app.ts?",
      body: "- const a = 1;\n+ const a = 2;",
      rows: [
        { n: 1, label: "Yes, apply edit" },
        { n: 2, label: "No, cancel" },
      ],
    });

    const nonQuestionWithDiff = [
      "Patch",
      "─".repeat(60),
      "Approve file changes",
      "  - old line",
      "  + new line",
      "1. Apply patch",
      "2. Reject patch",
      "Esc to cancel",
    ].join("\n");
    expect(parseAgyGenericApproval(nonQuestionWithDiff)).toEqual({
      question: "Approve file changes",
      body: "- old line\n+ new line",
      rows: [
        { n: 1, label: "Apply patch" },
        { n: 2, label: "Reject patch" },
      ],
    });

    // Non-sequential prose numbers should not become options.
    expect(parseAgyGenericApproval("Allow?\n1. First\n3. Skipped\n")).toBeUndefined();

    // Ordinary numbered prose without cursor, Requesting permission for:, or dialog footer returns undefined.
    expect(parseAgyGenericApproval("Plan:\n1. Clean temp\n2. Rebuild")).toBeUndefined();
    expect(parseAgyGenericApproval("Plan:\n1. Clean temp\n2. Rebuild\n\nStarting step 1...\nesc to cancel")).toBeUndefined();
    expect(
      parseAgyGenericApproval(
        "Requesting permission for:\n  ls\nAllow?\n> 1. Yes\n  2. No\n● Running...\nPlan:\n1. Clean temp\n2. Rebuild",
      ),
    ).toBeUndefined();

    // Dialogs with any single interactive signal (cursor, Requesting permission for:, or dialog footer) still parse.
    expect(parseAgyGenericApproval("Allow edit?\n> 1. Yes\n  2. No")).toEqual({
      question: "Allow edit?",
      body: "",
      rows: [
        { n: 1, label: "Yes" },
        { n: 2, label: "No" },
      ],
    });
    expect(parseAgyGenericApproval("Requesting permission for:\n  /tmp/a.txt\nAllow?\n1. Yes\n2. No")).toEqual({
      question: "Allow?",
      body: "/tmp/a.txt",
      rows: [
        { n: 1, label: "Yes" },
        { n: 2, label: "No" },
      ],
    });
    expect(parseAgyGenericApproval("Allow?\n1. Yes\n2. No\n\n  ↑/↓ Navigate · enter Confirm")).toEqual({
      question: "Allow?",
      body: "",
      rows: [
        { n: 1, label: "Yes" },
        { n: 2, label: "No" },
      ],
    });

    // ask_question even without Write-in... is excluded.
    const askNoWriteIn = [
      "Question",
      "─".repeat(60),
      "Question 1/1: Pick one?",
      "❯ 1. Alpha",
      "  2. Beta",
    ].join("\n");
    expect(parseAgyGenericApproval(askNoWriteIn)).toBeUndefined();
  });
});
