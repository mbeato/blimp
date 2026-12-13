import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SECRET_FILES, SEND_TOOLS } from "../src/assistant";
import { createChannel, GENERAL_CHANNEL_ID, readChannels, resolveBinding } from "../src/channels";
import { HttpError } from "../src/files";
import { projectFolderName } from "../src/folders";
import {
  appendBotPost,
  createSchedule,
  deleteSchedule,
  getSchedule,
  listBotPosts,
  readBotPosts,
  type ScheduledJob,
  updateSchedule,
} from "../src/schedules";
import { isUnread, readSeen, startSeen } from "../src/seen";
import { realDir } from "../src/sessions";
import {
  JOB_STATUS_SUFFIX,
  Scheduler,
  buildPromptCommand,
  capShellOutput,
  cleanChildEnv,
  getScheduler,
  parseAgyJsonOutput,
  parseClaudeJsonOutput,
  parseCodexJsonlOutput,
  parseJobStatus,
  runPromptJob,
  runShellJob,
  scheduleReadOnlySettings,
  scheduleReadOnlySettingsPath,
  startScheduler,
  stopScheduler,
  summarizeText,
  writeScheduleReadOnlySettings,
} from "../src/scheduler";
import { workerSettings } from "../src/worker";

const temps: string[] = [];
const makeTemp = () => {
  const d = realDir(mkdtempSync(join(tmpdir(), "blimp-scheduler-")));
  temps.push(d);
  return d;
};

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

function makePromptJob(overrides: Partial<ScheduledJob> & { action?: Partial<Extract<ScheduledJob["action"], { kind: "prompt" }>> } = {}): ScheduledJob {
  const { action: actionOverrides, ...rest } = overrides;
  return {
    id: "job_11223344",
    workspace: "/tmp/repo",
    channelId: GENERAL_CHANNEL_ID,
    name: "Nightly check",
    enabled: true,
    schedule: { kind: "every", minutes: 60 },
    action: {
      kind: "prompt",
      prompt: "Check repo health",
      harnessKind: "claude",
      mode: "fresh",
      permission: "readonly",
      ...actionOverrides,
    },
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    nextRunAt: 1_700_000_060_000,
    ...rest,
  };
}

describe("scheduleReadOnlySettings & writeScheduleReadOnlySettings", () => {
  test("denies Edit, Write, NotebookEdit, Bash, WebFetch, WebSearch, SEND_TOOLS, and expanded secrets across home and realDir(home)", () => {
    const root = makeTemp();
    const realHome = join(root, "Users", "alice");
    const linkHome = join(root, "home-alice");
    mkdirSync(realHome, { recursive: true });
    symlinkSync(realHome, linkHome);

    const cfg = scheduleReadOnlySettings("/opt/blimpd", linkHome);
    expect(Object.keys(cfg)).toEqual(["permissions"]);
    expect(Object.keys(cfg.permissions)).toEqual(["deny"]);
    const deny = cfg.permissions.deny;

    for (const tool of ["Edit", "Write", "NotebookEdit", "Bash", "WebFetch", "WebSearch", ...SEND_TOOLS]) {
      expect(deny).toContain(tool);
    }

    for (const rule of [...SECRET_FILES, "Read(~/.blimp/**)", "Read(~/.config/gh/**)", "Read(~/.gnupg/**)"]) {
      const m = rule.match(/^Read\(~\/(.*)\)$/);
      expect(m).not.toBeNull();
      const rel = m![1];
      for (const tool of ["Read", "Grep", "Glob"]) {
        expect(deny).toContain(`${tool}(~/${rel})`);
        expect(deny).toContain(`${tool}(/${linkHome}/${rel})`);
        expect(deny).toContain(`${tool}(/${realHome}/${rel})`);
      }
    }

    // No duplicate entries when home === realDir(home)
    const plain = scheduleReadOnlySettings("/opt/blimpd", realHome).permissions.deny;
    expect(plain.filter((r) => r === `Grep(/${realHome}/.blimp/**)`)).toHaveLength(1);
    expect(plain.filter((r) => r === "Bash")).toHaveLength(1);
  });

  test("scheduleReadOnlySettingsPath and atomic 0600 write", () => {
    const dir = makeTemp();
    expect(scheduleReadOnlySettingsPath(dir)).toBe(join(dir, "schedule-readonly-settings.json"));

    const target = join(dir, "nested", "schedule-readonly-settings.json");
    writeScheduleReadOnlySettings(target, "/opt/blimpd", dir);
    const want = readFileSync(target, "utf8");
    expect(JSON.parse(want)).toEqual(scheduleReadOnlySettings("/opt/blimpd", dir));
    expect(statSync(target).mode & 0o777).toBe(0o600);

    // Overwrites tampered file and restores mode 0600
    writeFileSync(target, '{"permissions":{"deny":[]}}', { mode: 0o644 });
    writeScheduleReadOnlySettings(target, "/opt/blimpd", dir);
    expect(readFileSync(target, "utf8")).toBe(want);
    expect(statSync(target).mode & 0o777).toBe(0o600);
  });
});

describe("status sentinel parser and text helpers", () => {
  test("parseJobStatus parses plain, bold, backtick, and case-insensitive sentinels, defaulting to ok", () => {
    expect(parseJobStatus("All 42 tests passed.\n\nSTATUS: OK\n")).toEqual({
      status: "ok",
      text: "All 42 tests passed.",
    });

    expect(parseJobStatus("2 migrations pending.\n\n**STATUS: ATTENTION**")).toEqual({
      status: "attention",
      text: "2 migrations pending.",
    });

    expect(parseJobStatus("Disk usage at 94%\n`status: attention`  \n\n")).toEqual({
      status: "attention",
      text: "Disk usage at 94%",
    });

    expect(parseJobStatus("**`STATUS: ok`**")).toEqual({
      status: "ok",
      text: "",
    });

    expect(parseJobStatus("Everything looks fine.\nNo sentinel here.\n")).toEqual({
      status: "ok",
      text: "Everything looks fine.\nNo sentinel here.",
    });
  });

  test("summarizeText strips ANSI/control chars, redacts secrets, collapses blank lines, falls back, and avoids splitting surrogates", () => {
    const raw = "\x1b[31mFailed\x1b[0m\n\n\n\nAuthorization: Bearer supersecret123456\x07";
    const s = summarizeText(raw, "Fallback");
    expect(s).not.toContain("\x1b");
    expect(s).not.toContain("\x07");
    expect(s).not.toContain("supersecret123456");
    expect(s).not.toContain("\n\n\n");
    expect(s).toContain("Failed");

    expect(summarizeText("   \n\x1b[32m\x00   ", "Fallback OK")).toBe("Fallback OK");

    // 279 'a's + 2-code-unit emoji '😀' + 'z' -> clipping at 280 must not split surrogate pair
    const withEmoji = "a".repeat(278) + "😀" + "z";
    const clipped = summarizeText(withEmoji, "fallback", 280);
    expect(clipped.length).toBeLessThanOrEqual(280);
    expect(clipped.endsWith("…")).toBe(true);
    // Ensure no unpaired surrogate
    expect(() => decodeURIComponent(encodeURIComponent(clipped))).not.toThrow();

    const exactBoundary = "a".repeat(279) + "😀";
    const clippedBoundary = summarizeText(exactBoundary, "fallback", 280);
    expect(clippedBoundary.length).toBeLessThanOrEqual(280);
    expect(() => decodeURIComponent(encodeURIComponent(clippedBoundary))).not.toThrow();
  });

  test("capShellOutput collapses \\r progress, strips ANSI, redacts secrets, caps at 40 lines and 4000 chars", () => {
    const lines = [
      "",
      "\x1b[33mstep 1\x1b[0m",
      "progress 10%\rprogress 50%\rprogress 100%",
      "GITHUB_TOKEN=ghp_1234567890abcdefghij1234567890",
      ...Array.from({ length: 45 }, (_, i) => `line-${i + 1}`),
      "",
      "",
    ];
    const capped = capShellOutput(lines.join("\n"));
    const outLines = capped.split("\n");
    expect(outLines).toHaveLength(40);
    expect(outLines[0]).toBe("line-6");
    expect(outLines[39]).toBe("line-45");

    const singleWithSecretAndProgress = "\r10%\r\x1b[32mBearer secret_token_abcdef123\x1b[0m\nline-b\n";
    const cleaned = capShellOutput(singleWithSecretAndProgress);
    expect(cleaned).not.toContain("secret_token_abcdef123");
    expect(cleaned).toContain("Bearer …");
    expect(cleaned).not.toContain("10%");
    expect(cleaned).not.toContain("\x1b");

    // Char cap <= 4000 even for a single huge line, without splitting surrogate pair
    const huge = "x".repeat(4500) + "😀" + "y".repeat(10);
    const charCapped = capShellOutput(huge);
    expect(charCapped.length).toBeLessThanOrEqual(4000);
    expect(() => decodeURIComponent(encodeURIComponent(charCapped))).not.toThrow();
  });
});

describe("cleanChildEnv and buildPromptCommand", () => {
  test("cleanChildEnv strips CLAUDE* and ZMX_SESSION while keeping normal env vars", () => {
    const env = cleanChildEnv({
      PATH: "/usr/bin",
      HOME: "/home/u",
      CLAUDECODE: "1",
      CLAUDE_CONFIG_DIR: "/tmp/c",
      ZMX_SESSION: "sess-1",
    });
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/home/u" });
  });

  test("builds Claude command for readonly vs worker and fresh vs reuse", () => {
    const dir = makeTemp();
    const roPath = scheduleReadOnlySettingsPath(dir);
    const workerPath = join(dir, "worker-settings.json");

    const prevClaude = process.env.CLAUDECODE;
    const prevZmx = process.env.ZMX_SESSION;
    process.env.CLAUDECODE = "1";
    process.env.ZMX_SESSION = "zmx-123";
    try {
      const freshRo = buildPromptCommand(
        makePromptJob({
          action: {
            kind: "prompt",
            prompt: "Audit PRs",
            harnessKind: "claude",
            model: "sonnet",
            effort: "high",
            mode: "fresh",
            permission: "readonly",
          },
        }),
        { blimpDir: dir, home: dir, shell: "/bin/sh" },
      );

      expect(freshRo.harness).toBe("claude");
      expect(freshRo.marker).toBe("blimp-job-out:");
      expect(freshRo.stdinText).toBe(`Audit PRs${JOB_STATUS_SUFFIX}`);
      expect(freshRo.env.CLAUDECODE).toBeUndefined();
      expect(freshRo.env.ZMX_SESSION).toBeUndefined();
      expect(freshRo.argv.slice(0, 4)).toEqual(["/bin/sh", "-l", "-i", "-c"]);
      expect(freshRo.argv[4]).toContain("blimp-job-out:");
      expect(freshRo.argv.slice(6)).toEqual([
        "claude",
        "-p",
        "--output-format",
        "json",
        "--model",
        "sonnet",
        "--effort",
        "high",
        "--permission-mode",
        "plan",
        "--settings",
        roPath,
      ]);

      const reuseWorker = buildPromptCommand(
        makePromptJob({
          threadSessionId: "11111111-2222-3333-4444-555555555555",
          action: {
            kind: "prompt",
            prompt: "Continue audit",
            harnessKind: "claude",
            mode: "reuse",
            permission: "worker",
          },
        }),
        { blimpDir: dir, home: dir, shell: "/bin/bash" },
      );
      expect(reuseWorker.argv.slice(6)).toEqual([
        "claude",
        "-p",
        "--output-format",
        "json",
        "--resume",
        "11111111-2222-3333-4444-555555555555",
        "--permission-mode",
        "auto",
        "--settings",
        workerPath,
      ]);
    } finally {
      if (prevClaude === undefined) delete process.env.CLAUDECODE;
      else process.env.CLAUDECODE = prevClaude;
      if (prevZmx === undefined) delete process.env.ZMX_SESSION;
      else process.env.ZMX_SESSION = prevZmx;
    }
  });

  test("builds claude-glm command with Z.ai exports and BLIMP_ZAI_TOKEN, throwing 400 if key missing", () => {
    const dir = makeTemp();
    const home = join(dir, "home");
    mkdirSync(home, { recursive: true });
    const kFile = join(dir, "kinds.json");
    writeFileSync(kFile, JSON.stringify({ glm: { model: "GLM-5.3", fast: "GLM-5.3-Flash" } }));

    const glmJob = makePromptJob({
      action: {
        kind: "prompt",
        prompt: "Check CI",
        harnessKind: "claude-glm",
        mode: "fresh",
        permission: "readonly",
      },
    });

    let err: unknown;
    try {
      buildPromptCommand(glmJob, { blimpDir: dir, home, kindsFile: kFile, shell: "/bin/sh" });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(HttpError);
    expect((err as HttpError).status).toBe(400);

    mkdirSync(join(home, ".config", "zai"), { recursive: true });
    writeFileSync(join(home, ".config", "zai", "key"), "zai_test_key_123456\n", { mode: 0o600 });

    const spec = buildPromptCommand(glmJob, { blimpDir: dir, home, kindsFile: kFile, shell: "/bin/sh" });
    expect(spec.harness).toBe("glm");
    expect(spec.env.BLIMP_ZAI_TOKEN).toBe("zai_test_key_123456");
    expect(spec.argv[4]).toContain("blimp-job-out:");
    expect(spec.argv[4]).toContain("ANTHROPIC_BASE_URL='https://api.z.ai/api/anthropic'");
    expect(spec.argv[4]).toContain("ANTHROPIC_MODEL='GLM-5.3'");
    expect(spec.argv[4]).toContain("ANTHROPIC_DEFAULT_HAIKU_MODEL='GLM-5.3-Flash'");
    expect(spec.argv[4]).toContain('ANTHROPIC_AUTH_TOKEN="$BLIMP_ZAI_TOKEN"');
    expect(spec.argv[4]).toContain("unset BLIMP_ZAI_TOKEN ANTHROPIC_API_KEY");
    expect(spec.argv.slice(6)).toEqual([
      "claude",
      "-p",
      "--output-format",
      "json",
      "--permission-mode",
      "plan",
      "--settings",
      scheduleReadOnlySettingsPath(dir),
    ]);
  });

  test("builds Codex command for exec vs exec resume and read-only vs workspace-write", () => {
    const dir = makeTemp();
    const freshRo = buildPromptCommand(
      makePromptJob({
        action: {
          kind: "prompt",
          prompt: "Check types",
          harnessKind: "codex",
          model: "gpt-6.3-astra",
          effort: "high",
          mode: "fresh",
          permission: "readonly",
        },
      }),
      { blimpDir: dir, home: dir, shell: "/bin/sh" },
    );

    expect(freshRo.harness).toBe("codex");
    expect(freshRo.marker).toBe("blimp-job-out:");
    expect(freshRo.stdinText).toBe(`Check types${JOB_STATUS_SUFFIX}`);
    expect(freshRo.argv.slice(6)).toEqual([
      "codex",
      "exec",
      "--json",
      "--skip-git-repo-check",
      "-m",
      "gpt-6.3-astra",
      "-c",
      'model_reasoning_effort="high"',
      "-c",
      'sandbox_mode="read-only"',
      "-c",
      'approval_policy="never"',
      "-",
    ]);

    const resumeWorker = buildPromptCommand(
      makePromptJob({
        threadSessionId: "019a0000-0000-7000-8000-000000000001",
        action: {
          kind: "prompt",
          prompt: "Fix lint",
          harnessKind: "codex",
          mode: "reuse",
          permission: "worker",
        },
      }),
      { blimpDir: dir, home: dir, shell: "/bin/sh" },
    );
    expect(resumeWorker.argv.slice(6)).toEqual([
      "codex",
      "exec",
      "resume",
      "--json",
      "--skip-git-repo-check",
      "-c",
      'sandbox_mode="workspace-write"',
      "-c",
      'approval_policy="never"',
      "019a0000-0000-7000-8000-000000000001",
      "-",
    ]);
  });

  test("builds Antigravity and custom Claude / agy commands", () => {
    const dir = makeTemp();
    const kFile = join(dir, "kinds.json");
    writeFileSync(
      kFile,
      JSON.stringify({
        kinds: [
          { id: "my-claude", label: "My Claude", command: ["claude-alt", "--flag"], env: { CUSTOM_ENV: "1" }, kind: "claude" },
          { id: "my-agy", label: "My Agy", command: ["/opt/bin/agy", "--extra"], env: { AGY_FOO: "bar" } },
        ],
      }),
    );

    const agySpec = buildPromptCommand(
      makePromptJob({
        threadSessionId: "conv-123",
        action: {
          kind: "prompt",
          prompt: "Check logs",
          harnessKind: "antigravity",
          model: "gemini-4-neon",
          effort: "medium",
          mode: "reuse",
          permission: "worker",
        },
      }),
      { blimpDir: dir, home: dir, kindsFile: kFile, shell: "/bin/sh" },
    );
    expect(agySpec.harness).toBe("antigravity");
    expect(agySpec.marker).toBe("blimp-job-out:");
    expect(agySpec.stdinText).toBe("");
    expect(agySpec.argv.slice(6)).toEqual([
      "agy",
      "--output-format",
      "json",
      `--print=Check logs${JOB_STATUS_SUFFIX}`,
      "--model",
      "gemini-4-neon",
      "--effort",
      "medium",
      "--resume",
      "conv-123",
      "--mode",
      "auto",
      "--settings",
      join(dir, "worker-settings.json"),
    ]);

    const customClaude = buildPromptCommand(
      makePromptJob({
        action: {
          kind: "prompt",
          prompt: "Hi",
          harnessKind: "my-claude",
          mode: "fresh",
          permission: "readonly",
        },
      }),
      { blimpDir: dir, home: dir, kindsFile: kFile, shell: "/bin/sh" },
    );
    expect(customClaude.harness).toBe("claude");
    expect(customClaude.env.CUSTOM_ENV).toBe("1");
    expect(customClaude.argv.slice(6)).toEqual([
      "claude-alt",
      "--flag",
      "-p",
      "--output-format",
      "json",
      "--permission-mode",
      "plan",
      "--settings",
      scheduleReadOnlySettingsPath(dir),
    ]);

    const customAgy = buildPromptCommand(
      makePromptJob({
        action: {
          kind: "prompt",
          prompt: "Hi",
          harnessKind: "my-agy",
          mode: "fresh",
          permission: "readonly",
        },
      }),
      { blimpDir: dir, home: dir, kindsFile: kFile, shell: "/bin/sh" },
    );
    expect(customAgy.harness).toBe("antigravity");
    expect(customAgy.env.AGY_FOO).toBe("bar");
    expect(customAgy.stdinText).toBe("");
    expect(customAgy.argv.slice(6)).toEqual([
      "/opt/bin/agy",
      "--extra",
      "--output-format",
      "json",
      `--print=Hi${JOB_STATUS_SUFFIX}`,
      "--mode",
      "plan",
      "--settings",
      scheduleReadOnlySettingsPath(dir),
    ]);

    for (const badKind of ["shell", "nonexistent"]) {
      let err: unknown;
      try {
        buildPromptCommand(
          makePromptJob({
            action: {
              kind: "prompt",
              prompt: "Hi",
              harnessKind: badKind,
              mode: "fresh",
              permission: "readonly",
            },
          }),
          { blimpDir: dir, home: dir, kindsFile: kFile, shell: "/bin/sh" },
        );
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(HttpError);
      expect((err as HttpError).status).toBe(400);
    }
  });
});

describe("AI CLI output parsers", () => {
  test("parseClaudeJsonOutput handles JSON object, error result, event array, and malformed input", () => {
    expect(
      parseClaudeJsonOutput(
        JSON.stringify({
          type: "result",
          subtype: "success",
          is_error: false,
          result: "All clean\n\nSTATUS: OK",
          session_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        }),
      ),
    ).toEqual({
      sessionId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      text: "All clean\n\nSTATUS: OK",
      isError: false,
    });

    expect(
      parseClaudeJsonOutput(
        JSON.stringify({
          type: "result",
          subtype: "error_during_execution",
          is_error: true,
          errors: ["Tool execution failed"],
          session_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        }),
      ),
    ).toEqual({
      sessionId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      text: "Tool execution failed",
      isError: true,
    });

    expect(
      parseClaudeJsonOutput(
        JSON.stringify([
          { type: "system", session_id: "11111111-1111-1111-1111-111111111111" },
          { type: "result", result: "Done", is_error: false },
        ]),
      ),
    ).toEqual({
      sessionId: "11111111-1111-1111-1111-111111111111",
      text: "Done",
      isError: false,
    });

    expect(parseClaudeJsonOutput("Auth failed: please login").isError).toBe(true);
    expect(parseClaudeJsonOutput("").isError).toBe(true);
  });

  test("parseCodexJsonlOutput extracts thread_id, final agent_message/message text, and turn.failed/error", () => {
    const okJsonl = [
      JSON.stringify({ type: "thread.started", thread_id: "019a1111-2222-7333-8444-555566667777" }),
      JSON.stringify({ type: "turn.started" }),
      JSON.stringify({ type: "item.completed", item: { id: "1", type: "agent_message", text: "Checking..." } }),
      JSON.stringify({ type: "item.completed", item: { id: "2", type: "agent_message", text: "Tests passed\nSTATUS: OK" } }),
      JSON.stringify({ type: "turn.completed" }),
    ].join("\n");

    expect(parseCodexJsonlOutput(okJsonl)).toEqual({
      sessionId: "019a1111-2222-7333-8444-555566667777",
      text: "Tests passed\nSTATUS: OK",
      isError: false,
    });

    const msgShapeJsonl = [
      JSON.stringify({ type: "thread.started", thread_id: "019a1111-2222-7333-8444-555566668888" }),
      JSON.stringify({
        type: "item.completed",
        item: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Needs review\nSTATUS: ATTENTION" }] },
      }),
    ].join("\n");
    expect(parseCodexJsonlOutput(msgShapeJsonl)).toEqual({
      sessionId: "019a1111-2222-7333-8444-555566668888",
      text: "Needs review\nSTATUS: ATTENTION",
      isError: false,
    });

    const failedJsonl = [
      JSON.stringify({ type: "thread.started", thread_id: "019a1111-2222-7333-8444-555566669999" }),
      JSON.stringify({ type: "turn.failed", error: { message: "Rate limit reached" } }),
    ].join("\n");
    expect(parseCodexJsonlOutput(failedJsonl)).toEqual({
      sessionId: "019a1111-2222-7333-8444-555566669999",
      text: "Rate limit reached",
      isError: true,
    });

    expect(parseCodexJsonlOutput(JSON.stringify({ type: "error", message: "Stream disconnected" }))).toEqual({
      text: "Stream disconnected",
      isError: true,
    });
  });

  test("parseAgyJsonOutput handles session_id, conversation_id, status/finished_reason errors, prefixed log lines, and plain-text fallback", () => {
    expect(
      parseAgyJsonOutput(
        JSON.stringify({
          conversation_id: "22222222-3333-4444-5555-666666666666",
          result: "Healthy\nSTATUS: OK",
          is_error: false,
        }),
      ),
    ).toEqual({
      sessionId: "22222222-3333-4444-5555-666666666666",
      text: "Healthy\nSTATUS: OK",
      isError: false,
    });

    expect(
      parseAgyJsonOutput(
        JSON.stringify({
          session_id: "33333333-3333-4444-5555-666666666666",
          text: "Quota exceeded",
          is_error: true,
        }),
      ),
    ).toEqual({
      sessionId: "33333333-3333-4444-5555-666666666666",
      text: "Quota exceeded",
      isError: true,
    });

    // Real agy --output-format json error shape
    expect(
      parseAgyJsonOutput(
        JSON.stringify({
          conversation_id: "",
          status: "ERROR",
          response: "",
          error: "Authentication failed",
          finished_reason: "error",
        }),
      ),
    ).toEqual({
      text: "Authentication failed",
      isError: true,
    });

    // status: "ERROR" / finished_reason: "error" with non-empty response extracts response as text
    expect(
      parseAgyJsonOutput(
        JSON.stringify({
          conversation_id: "77777777-7777-7777-7777-777777777777",
          status: "ERROR",
          response: "Partial answer before crash",
          error: "stream aborted",
          finished_reason: "error",
        }),
      ),
    ).toEqual({
      sessionId: "77777777-7777-7777-7777-777777777777",
      text: "Partial answer before crash",
      isError: true,
    });

    // Prefixed Error: / log lines before trailing JSON line
    expect(
      parseAgyJsonOutput(
        [
          "Error: connection dropped, retrying...",
          JSON.stringify({
            conversation_id: "88888888-8888-8888-8888-888888888888",
            status: "ERROR",
            response: "",
            error: "RPC timeout",
            finished_reason: "error",
          }),
        ].join("\n"),
      ),
    ).toEqual({
      sessionId: "88888888-8888-8888-8888-888888888888",
      text: "RPC timeout",
      isError: true,
    });

    expect(
      parseAgyJsonOutput(
        [
          "Notice: using cached workspace index",
          JSON.stringify({
            conversation_id: "99999999-9999-9999-9999-999999999999",
            status: "IDLE",
            response: "All clean\nSTATUS: OK",
          }),
        ].join("\n"),
      ),
    ).toEqual({
      sessionId: "99999999-9999-9999-9999-999999999999",
      text: "All clean\nSTATUS: OK",
      isError: false,
    });

    expect(parseAgyJsonOutput("Plain text reply\nSTATUS: ATTENTION")).toEqual({
      text: "Plain text reply\nSTATUS: ATTENTION",
      isError: false,
    });
  });
});

describe("real subprocess runners (runShellJob & runPromptJob)", () => {
  test("runShellJob captures ok exit 0, error exit non-zero, secret redaction, 40-line cap, and timeout SIGKILL", async () => {
    const ws = makeTemp();
    const okRes = await runShellJob(ws, "printf 'hello world\\n'", { shell: "/bin/sh" });
    expect(okRes.exitCode).toBe(0);
    expect(okRes.timedOut).toBe(false);
    expect(okRes.output).toBe("hello world");
    expect(okRes.error).toBeUndefined();

    const errRes = await runShellJob(
      ws,
      "i=1; while [ $i -le 45 ]; do echo \"row-$i TOKEN=ghp_1234567890abcdefghij1234567890\"; i=$((i+1)); done; echo err >&2; exit 3",
      { shell: "/bin/sh" },
    );
    expect(errRes.exitCode).toBe(3);
    expect(errRes.timedOut).toBe(false);
    expect(errRes.output).not.toContain("ghp_1234567890abcdefghij1234567890");
    const lines = errRes.output.split("\n");
    expect(lines).toHaveLength(40);
    expect(lines.at(-1)).toBe("err");

    const t0 = Date.now();
    const pidFile = join(ws, "child.pid");
    const timeoutRes = await runShellJob(ws, `sleep 30 & echo $! > ${JSON.stringify(pidFile)}; wait`, {
      timeoutMs: 150,
      shell: "/bin/sh",
    });
    expect(timeoutRes.timedOut).toBe(true);
    expect(timeoutRes.exitCode).toBeNull();
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(existsSync(pidFile)).toBe(true);
    const childPid = Number(readFileSync(pidFile, "utf8").trim());
    expect(childPid).toBeGreaterThan(0);
    await Bun.sleep(25);
    const psStat = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(childPid)], { stdin: "ignore" })
      .stdout.toString()
      .trim();
    if (psStat && !psStat.startsWith("Z")) {
      try {
        process.kill(childPid, "SIGKILL");
      } catch {}
    }
    expect(psStat === "" || psStat.startsWith("Z")).toBe(true);
  });

  test("runPromptJob writes settings, strips env, closes stdin cleanly, strips banner before marker, and times out cleanly", async () => {
    const root = makeTemp();
    const ws = join(root, "repo");
    const bDir = join(root, "blimp");
    mkdirSync(ws, { recursive: true });
    mkdirSync(bDir, { recursive: true });

    const fakeBin = join(root, "fake-claude.sh");
    writeFileSync(
      fakeBin,
      `#!/bin/sh
stdin_data=$(cat)
if [ -n "$CLAUDE_LEAK_TEST" ] || [ -n "$ZMX_SESSION" ]; then
  echo '{"is_error":true,"result":"env leaked"}'
  exit 1
fi
printf '{"type":"result","is_error":false,"session_id":"44444444-4444-4444-4444-444444444444","result":"Got prompt len %s\\\\nSTATUS: ATTENTION"}\\n' "\${#stdin_data}"
`,
      { mode: 0o755 },
    );
    chmodSync(fakeBin, 0o755);

    const kFile = join(bDir, "kinds.json");
    writeFileSync(
      kFile,
      JSON.stringify({
        kinds: [{ id: "fake-claude", label: "Fake Claude", command: [fakeBin], env: {}, kind: "claude" }],
      }),
    );

    const prevLeak = process.env.CLAUDE_LEAK_TEST;
    const prevZmx = process.env.ZMX_SESSION;
    process.env.CLAUDE_LEAK_TEST = "should-be-stripped";
    process.env.ZMX_SESSION = "zmx-should-be-stripped";
    try {
      const job = makePromptJob({
        workspace: ws,
        action: {
          kind: "prompt",
          prompt: "Inspect repo",
          harnessKind: "fake-claude",
          mode: "fresh",
          permission: "readonly",
        },
      });
      const res = await runPromptJob(job, { blimpDir: bDir, home: root, kindsFile: kFile, shell: "/bin/sh" });
      expect(res.timedOut).toBe(false);
      expect(res.isError).toBe(false);
      expect(res.exitCode).toBe(0);
      expect(res.sessionId).toBe("44444444-4444-4444-4444-444444444444");
      expect(res.harness).toBe("claude");
      expect(res.text).toContain("Got prompt len");
      expect(res.text).toContain("STATUS: ATTENTION");

      // Settings file was created with 0600 permissions
      const roFile = scheduleReadOnlySettingsPath(bDir);
      expect(existsSync(roFile)).toBe(true);
      expect(statSync(roFile).mode & 0o777).toBe(0o600);

      // Worker mode writes worker-settings.json with home forwarded
      const workerJob = makePromptJob({
        workspace: ws,
        action: {
          kind: "prompt",
          prompt: "Fix",
          harnessKind: "fake-claude",
          mode: "fresh",
          permission: "worker",
        },
      });
      const workerRes = await runPromptJob(workerJob, { blimpDir: bDir, home: root, kindsFile: kFile, shell: "/bin/sh" });
      expect(workerRes.isError).toBe(false);
      const wFile = join(bDir, "worker-settings.json");
      expect(existsSync(wFile)).toBe(true);
      const writtenWorker = JSON.parse(readFileSync(wFile, "utf8"));
      expect(writtenWorker).toHaveProperty("permissions.deny");
      expect(writtenWorker.permissions.deny).toContain(`Read(/${root}/.blimp/**)`);
    } finally {
      if (prevLeak === undefined) delete process.env.CLAUDE_LEAK_TEST;
      else process.env.CLAUDE_LEAK_TEST = prevLeak;
      if (prevZmx === undefined) delete process.env.ZMX_SESSION;
      else process.env.ZMX_SESSION = prevZmx;
    }

    // Timeout test
    const slowBin = join(root, "slow-claude.sh");
    writeFileSync(slowBin, "#!/bin/sh\ncat >/dev/null\nsleep 5\n", { mode: 0o755 });
    chmodSync(slowBin, 0o755);
    writeFileSync(
      kFile,
      JSON.stringify({
        kinds: [{ id: "slow-claude", label: "Slow Claude", command: [slowBin], env: {}, kind: "claude" }],
      }),
    );
    const t0 = Date.now();
    const timed = await runPromptJob(
      makePromptJob({
        workspace: ws,
        action: { kind: "prompt", prompt: "Wait", harnessKind: "slow-claude", mode: "fresh", permission: "readonly" },
      }),
      { blimpDir: bDir, home: root, kindsFile: kFile, shell: "/bin/sh", timeoutMs: 80 },
    );
    expect(timed.timedOut).toBe(true);
    expect(timed.isError).toBe(true);
    expect(timed.exitCode).toBeNull();
    expect(Date.now() - t0).toBeLessThan(1500);

    // Noisy login shell banner before blimp-job-out: marker is stripped cleanly
    const noisyShell = join(root, "noisy-shell.sh");
    writeFileSync(
      noisyShell,
      `#!/bin/sh
echo "Welcome to noisy shell!"
echo "Last login: today"
while [ "$1" != "-c" ]; do shift; done
shift
script="$1"
shift
exec /bin/sh -c "$script" "$@"
`,
      { mode: 0o755 },
    );
    chmodSync(noisyShell, 0o755);
    const agyBin = join(root, "fake-agy.sh");
    writeFileSync(
      agyBin,
      `#!/bin/sh
has_print=0
for arg in "$@"; do
  case "$arg" in
    --print=*) has_print=1 ;;
  esac
done
if [ "$has_print" -ne 1 ]; then
  echo '{"status":"ERROR","error":"missing --print=<prompt>","finished_reason":"error"}'
  exit 1
fi
printf '%s\\n' '{"conversation_id":"66666666-6666-6666-6666-666666666666","response":"Banner stripped\\nSTATUS: OK"}'
`,
      { mode: 0o755 },
    );
    chmodSync(agyBin, 0o755);
    writeFileSync(
      kFile,
      JSON.stringify({
        kinds: [{ id: "banner-agy", label: "Banner Agy", command: [agyBin], env: {}, kind: "antigravity" }],
      }),
    );
    const bannerRes = await runPromptJob(
      makePromptJob({
        workspace: ws,
        action: { kind: "prompt", prompt: "Ping", harnessKind: "banner-agy", mode: "fresh", permission: "readonly" },
      }),
      { blimpDir: bDir, home: root, kindsFile: kFile, shell: noisyShell },
    );
    expect(bannerRes.isError).toBe(false);
    expect(bannerRes.sessionId).toBe("66666666-6666-6666-6666-666666666666");
    expect(bannerRes.text).toContain("Banner stripped");
  });
});

describe("Scheduler orchestrator", () => {
  test("reconcileOnStart marks crashed running posts as error+unread, advances missed recurring jobs without replay, and disables expired one-shots", () => {
    const dir = makeTemp();
    const ws = join(dir, "repo");
    mkdirSync(ws, { recursive: true });
    const sFile = join(dir, "schedules.json");
    const pFile = join(dir, "bot-posts.json");
    const cFile = join(dir, "channels.json");

    const tStart = 1_700_000_000_000;
    const recurring = createSchedule(
      {
        workspace: ws,
        channelId: GENERAL_CHANNEL_ID,
        name: "Every 10m",
        schedule: { kind: "every", minutes: 10 },
        action: { kind: "shell", command: "echo ok" },
      },
      { file: sFile, now: tStart - 3_600_000 }, // nextRunAt is in the past
    );
    const expiredAt = createSchedule(
      {
        workspace: ws,
        channelId: GENERAL_CHANNEL_ID,
        name: "Past once",
        schedule: { kind: "at", at: tStart - 60_000 },
        action: { kind: "shell", command: "echo once" },
      },
      { file: sFile, now: tStart - 120_000 },
    );
    const futureAt = createSchedule(
      {
        workspace: ws,
        channelId: GENERAL_CHANNEL_ID,
        name: "Future once",
        schedule: { kind: "at", at: tStart + 60_000 },
        action: { kind: "shell", command: "echo future" },
      },
      { file: sFile, now: tStart },
    );

    const stuck = appendBotPost(
      {
        workspace: ws,
        channelId: GENERAL_CHANNEL_ID,
        jobId: recurring.id,
        jobName: recurring.name,
        actionKind: "shell",
        status: "running",
        startedAt: tStart - 30_000,
        summary: "Running…",
      },
      pFile,
    );
    const alreadyOk = appendBotPost(
      {
        workspace: ws,
        channelId: GENERAL_CHANNEL_ID,
        jobId: recurring.id,
        jobName: recurring.name,
        actionKind: "shell",
        status: "ok",
        startedAt: tStart - 90_000,
        endedAt: tStart - 89_000,
        summary: "Completed",
      },
      pFile,
    );

    let runs = 0;
    const changes: Array<{ schedules?: boolean; botPosts?: boolean }> = [];
    const scheduler = new Scheduler({
      schedulesFile: sFile,
      botPostsFile: pFile,
      channelsFile: cFile,
      now: () => tStart,
      runShell: async () => {
        runs++;
        return { exitCode: 0, timedOut: false, output: "" };
      },
      onChange: (c) => changes.push(c),
    });

    scheduler.reconcileOnStart();

    expect(runs).toBe(0); // Never replays missed runs
    const posts = readBotPosts(pFile).posts;
    const fixed = posts.find((p) => p.id === stuck.id)!;
    expect(fixed.status).toBe("error");
    expect(fixed.endedAt).toBe(tStart);
    expect(fixed.summary).toBe("Interrupted by server restart");
    expect(fixed.unread).toBe(true);

    const intact = posts.find((p) => p.id === alreadyOk.id)!;
    expect(intact.status).toBe("ok");
    expect(intact.unread).toBeUndefined();

    const updatedRecurring = getSchedule(recurring.id, sFile)!;
    expect(updatedRecurring.enabled).toBe(true);
    expect(updatedRecurring.nextRunAt).toBe(tStart + 10 * 60_000);

    const updatedExpired = getSchedule(expiredAt.id, sFile)!;
    expect(updatedExpired.enabled).toBe(false);
    expect(updatedExpired.nextRunAt).toBeUndefined();

    const updatedFuture = getSchedule(futureAt.id, sFile)!;
    expect(updatedFuture.enabled).toBe(true);
    expect(updatedFuture.nextRunAt).toBe(tStart + 60_000);

    expect(changes.length).toBeGreaterThan(0);
  });

  test("tick() fires due jobs, advances nextRunAt before awaiting completion, disables one-shot, and prevents overlapping ticks", async () => {
    const dir = makeTemp();
    const ws = join(dir, "repo");
    mkdirSync(ws, { recursive: true });
    const sFile = join(dir, "schedules.json");
    const pFile = join(dir, "bot-posts.json");
    const cFile = join(dir, "channels.json");

    let clock = 1_700_000_000_000;
    const recurring = createSchedule(
      {
        workspace: ws,
        channelId: GENERAL_CHANNEL_ID,
        name: "Check tests",
        schedule: { kind: "every", minutes: 5 },
        action: { kind: "shell", command: "bun test" },
      },
      { file: sFile, now: clock },
    );
    const once = createSchedule(
      {
        workspace: ws,
        channelId: GENERAL_CHANNEL_ID,
        name: "One-shot",
        schedule: { kind: "at", at: clock + 60_000 },
        action: { kind: "shell", command: "echo once" },
      },
      { file: sFile, now: clock },
    );

    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const ranCommands: string[] = [];

    const scheduler = new Scheduler({
      schedulesFile: sFile,
      botPostsFile: pFile,
      channelsFile: cFile,
      now: () => clock,
      runShell: async (_ws, cmd) => {
        ranCommands.push(cmd);
        if (cmd === "bun test") await gate;
        return { exitCode: 0, timedOut: false, output: "all green" };
      },
    });

    // Not due yet
    await scheduler.tick();
    expect(ranCommands).toEqual([]);

    // Advance to due time for both jobs
    clock += 5 * 60_000;
    const tick1 = scheduler.tick();
    await Promise.resolve();
    await Promise.resolve();

    // While recurring job is still awaiting gate, nextRunAt is ALREADY advanced and one-shot is disabled
    expect(scheduler.runningIds()).toContain(recurring.id);
    expect(getSchedule(recurring.id, sFile)!.nextRunAt).toBe(clock + 5 * 60_000);
    expect(getSchedule(once.id, sFile)!.enabled).toBe(false);
    expect(getSchedule(once.id, sFile)!.nextRunAt).toBeUndefined();

    // Even if clock advances to the new nextRunAt while job 1 is still running, single-flight blocks overlap
    clock += 5 * 60_000;
    await scheduler.tick();
    expect(ranCommands.filter((c) => c === "bun test")).toHaveLength(1);

    release();
    await tick1;
    expect(scheduler.runningIds()).toEqual([]);

    const posts = listBotPosts({ workspace: ws }, pFile);
    expect(posts).toHaveLength(2);
    for (const p of posts) {
      expect(p.status).toBe("ok");
      expect(p.unread).toBeUndefined();
    }
  });

  test("runNow throws 404/409, returns running post immediately, enforces quiet-when-green, and redacts secrets", async () => {
    const dir = makeTemp();
    const ws = join(dir, "repo");
    mkdirSync(ws, { recursive: true });
    const sFile = join(dir, "schedules.json");
    const pFile = join(dir, "bot-posts.json");
    const cFile = join(dir, "channels.json");

    let clock = 1_700_000_000_000;
    const jobOk = createSchedule(
      {
        workspace: ws,
        channelId: GENERAL_CHANNEL_ID,
        name: "Quiet ok job",
        schedule: { kind: "every", minutes: 10 },
        action: { kind: "shell", command: "echo TOKEN=ghp_1234567890abcdefghij1234567890" },
      },
      { file: sFile, now: clock },
    );
    const jobFail = createSchedule(
      {
        workspace: ws,
        channelId: GENERAL_CHANNEL_ID,
        name: "Failing job",
        schedule: { kind: "every", minutes: 10 },
        action: { kind: "shell", command: "false" },
      },
      { file: sFile, now: clock },
    );

    let releaseOk!: () => void;
    const okGate = new Promise<void>((r) => {
      releaseOk = r;
    });
    const events: Array<{ changed: { schedules?: boolean; botPosts?: boolean }; running: string[] }> = [];
    let scheduler!: Scheduler;
    scheduler = new Scheduler({
      schedulesFile: sFile,
      botPostsFile: pFile,
      channelsFile: cFile,
      now: () => clock,
      runShell: async (_ws, cmd) => {
        if (cmd.includes("TOKEN=")) {
          await okGate;
          return { exitCode: 0, timedOut: false, output: "TOKEN=…" };
        }
        return { exitCode: 2, timedOut: false, output: "Bearer mysecretvalue999\nboom" };
      },
      onChange: (changed) => events.push({ changed, running: scheduler.runningIds() }),
    });

    // Missing job -> 404
    let err404: unknown;
    try {
      await scheduler.runNow("job_deadbeef");
    } catch (e) {
      err404 = e;
    }
    expect(err404).toBeInstanceOf(HttpError);
    expect((err404 as HttpError).status).toBe(404);

    // Returns initial "running" post immediately while job is still running
    const initial = await scheduler.runNow(jobOk.id);
    expect(initial.status).toBe("running");
    expect(initial.unread).toBeUndefined();
    expect(initial.command).not.toContain("ghp_1234567890abcdefghij1234567890");
    expect(scheduler.runningIds()).toEqual([jobOk.id]);

    // Concurrent runNow -> 409
    let err409: unknown;
    try {
      await scheduler.runNow(jobOk.id);
    } catch (e) {
      err409 = e;
    }
    expect(err409).toBeInstanceOf(HttpError);
    expect((err409 as HttpError).status).toBe(409);

    clock += 1500;
    releaseOk();
    const okDone = await scheduler.waitForJob(jobOk.id);
    expect(okDone?.status).toBe("ok");
    expect(okDone?.unread).toBeUndefined();
    expect(scheduler.runningIds()).toEqual([]);

    const failDone = await scheduler.runJobToCompletion(jobFail.id);
    expect(failDone.status).toBe("error");
    expect(failDone.unread).toBe(true);
    expect(failDone.exitCode).toBe(2);
    expect(failDone.output).not.toContain("mysecretvalue999");
    expect(failDone.summary).not.toContain("mysecretvalue999");
    expect(getSchedule(jobFail.id, sFile)!.lastStatus).toBe("error");

    expect(events.some((e) => e.running.includes(jobOk.id))).toBe(true);
    expect(events.at(-1)!.running).toEqual([]);
  });

  test("AI prompt jobs handle status sentinels, bind new threadSessionId to channel, persist reuse thread, and skip live session collision", async () => {
    const dir = makeTemp();
    const ws = join(dir, "repo");
    mkdirSync(ws, { recursive: true });
    const sFile = join(dir, "schedules.json");
    const pFile = join(dir, "bot-posts.json");
    const cFile = join(dir, "channels.json");

    const ch = createChannel(ws, "ops", cFile, 1000);
    let clock = 1_700_000_000_000;

    const freshAttn = createSchedule(
      {
        workspace: ws,
        channelId: ch.id,
        name: "PR audit",
        schedule: { kind: "every", minutes: 60 },
        action: {
          kind: "prompt",
          prompt: "Audit open PRs",
          harnessKind: "claude",
          mode: "fresh",
          permission: "readonly",
        },
      },
      { file: sFile, now: clock },
    );

    const reuseJob = createSchedule(
      {
        workspace: ws,
        channelId: ch.id,
        name: "Ongoing triage",
        schedule: { kind: "every", minutes: 60 },
        action: {
          kind: "prompt",
          prompt: "Triage new errors",
          harnessKind: "codex",
          mode: "reuse",
          permission: "readonly",
        },
      },
      { file: sFile, now: clock },
    );

    const session1 = "55555555-5555-5555-5555-555555555555";
    const session2 = "019a5555-5555-7555-8555-555555555555";
    let live: Array<{ sessionId?: string; name: string }> = [];
    const promptCalls: Array<{ jobId: string; threadSessionId?: string }> = [];

    const scheduler = new Scheduler({
      schedulesFile: sFile,
      botPostsFile: pFile,
      channelsFile: cFile,
      now: () => clock,
      liveSessions: async () => live,
      runPrompt: async (job) => {
        promptCalls.push({ jobId: job.id, threadSessionId: job.threadSessionId });
        if (job.id === freshAttn.id) {
          return {
            exitCode: 0,
            timedOut: false,
            sessionId: session1,
            harness: "claude",
            text: "Found flaky test with API_KEY=sk-abcdefghijklmnopqrstuvwx\n\n**STATUS: ATTENTION**",
            isError: false,
          };
        }
        return {
          exitCode: 0,
          timedOut: false,
          sessionId: session2,
          harness: "codex",
          text: "No new errors.\nSTATUS: OK",
          isError: false,
        };
      },
    });

    // Fresh prompt returning ATTENTION
    const post1 = await scheduler.runJobToCompletion(freshAttn.id);
    expect(post1.status).toBe("attention");
    expect(post1.unread).toBe(true);
    expect(post1.threadSessionId).toBe(session1);
    expect(post1.threadHarness).toBe("claude");
    expect(post1.summary).not.toContain("STATUS: ATTENTION");
    expect(post1.summary).not.toContain("sk-abcdefghijklmnopqrstuvwx");
    expect(getSchedule(freshAttn.id, sFile)!.threadSessionId).toBeUndefined(); // fresh never persists onto job
    expect(resolveBinding(readChannels(cFile), ws, [session1])).toEqual({ channelId: ch.id });

    // Reuse prompt 1st run: returns OK, persists threadSessionId onto job, binds to channel
    clock += 1000;
    const post2 = await scheduler.runJobToCompletion(reuseJob.id);
    expect(post2.status).toBe("ok");
    expect(post2.unread).toBeUndefined();
    expect(post2.threadSessionId).toBe(session2);
    expect(post2.threadHarness).toBe("codex");
    expect(getSchedule(reuseJob.id, sFile)!.threadSessionId).toBe(session2);
    expect(getSchedule(reuseJob.id, sFile)!.threadHarness).toBe("codex");
    expect(resolveBinding(readChannels(cFile), ws, [session2])).toEqual({ channelId: ch.id });

    // Reuse prompt 2nd run while session2 IS NOT live -> passes threadSessionId to runner
    clock += 1000;
    const post3 = await scheduler.runJobToCompletion(reuseJob.id);
    expect(post3.status).toBe("ok");
    expect(promptCalls.at(-1)).toEqual({ jobId: reuseJob.id, threadSessionId: session2 });

    // Reuse prompt 3rd run while session2 IS live in zmx -> skips cleanly as attention+unread without running prompt
    clock += 1000;
    live = [{ name: "repo-codex", sessionId: session2 }];
    const callsBefore = promptCalls.length;
    const post4 = await scheduler.runJobToCompletion(reuseJob.id);
    expect(promptCalls.length).toBe(callsBefore);
    expect(post4.status).toBe("attention");
    expect(post4.unread).toBe(true);
    expect(post4.summary).toBe("Skipped: thread is currently open live");
    expect(post4.threadSessionId).toBe(session2);
    expect(post4.threadHarness).toBe("codex");
  });

  test("reuse collision check matches prior segmentIds after in-chat model switch", async () => {
    const dir = makeTemp();
    const ws = join(dir, "repo");
    mkdirSync(ws, { recursive: true });
    const sFile = join(dir, "schedules.json");
    const pFile = join(dir, "bot-posts.json");
    const cFile = join(dir, "channels.json");

    const priorSessionId = "11111111-2222-3333-4444-555555555555";
    const switchedSessionId = "66666666-7777-8888-9999-aaaaaaaaaaaa";
    const job = createSchedule(
      {
        workspace: ws,
        channelId: GENERAL_CHANNEL_ID,
        name: "Switched reuse job",
        schedule: { kind: "every", minutes: 30 },
        action: {
          kind: "prompt",
          prompt: "Check repo",
          harnessKind: "claude",
          mode: "reuse",
          permission: "readonly",
        },
      },
      { file: sFile, now: 1_700_000_000_000 },
    );
    updateSchedule(job.id, { threadSessionId: priorSessionId, threadHarness: "claude" }, { file: sFile, now: 1_700_000_001_000 });

    let promptCalls = 0;
    const scheduler = new Scheduler({
      schedulesFile: sFile,
      botPostsFile: pFile,
      channelsFile: cFile,
      now: () => 1_700_000_010_000,
      liveSessions: async () => [{ name: "repo-switched", sessionId: switchedSessionId, segmentIds: [priorSessionId] }],
      runPrompt: async () => {
        promptCalls++;
        return { exitCode: 0, timedOut: false, harness: "claude", text: "STATUS: OK", isError: false };
      },
    });

    const post = await scheduler.runJobToCompletion(job.id);
    expect(promptCalls).toBe(0);
    expect(post.status).toBe("attention");
    expect(post.unread).toBe(true);
    expect(post.summary).toBe("Skipped: thread is currently open live");
    expect(post.threadSessionId).toBe(priorSessionId);
  });

  test("marks completed prompt sessionId seen in seen.json so green runs do not leave stuck unread dots", async () => {
    const dir = makeTemp();
    const ws = join(dir, "repo");
    const cDir = join(dir, "claude");
    mkdirSync(ws, { recursive: true });
    const sFile = join(dir, "schedules.json");
    const pFile = join(dir, "bot-posts.json");
    const cFile = join(dir, "channels.json");
    const seenPath = join(dir, "seen.json");

    const tStart = 1_700_000_000_000;
    startSeen(seenPath, tStart);
    const endNow = tStart + 5_000;
    const repliedAt = tStart + 6_500;
    const sessionId = "77777777-8888-9999-aaaa-bbbbbbbbbbbb";
    const transcriptDir = join(cDir, "projects", projectFolderName(ws));
    mkdirSync(transcriptDir, { recursive: true });
    writeFileSync(
      join(transcriptDir, `${sessionId}.jsonl`),
      JSON.stringify({
        type: "assistant",
        timestamp: new Date(repliedAt).toISOString(),
        message: { role: "assistant", model: "claude-sonnet-4-6", content: [{ type: "text", text: "All clean" }] },
      }) + "\n",
    );

    const job = createSchedule(
      {
        workspace: ws,
        channelId: GENERAL_CHANNEL_ID,
        name: "Green Claude check",
        schedule: { kind: "every", minutes: 60 },
        action: {
          kind: "prompt",
          prompt: "Check health",
          harnessKind: "claude",
          mode: "fresh",
          permission: "readonly",
        },
      },
      { file: sFile, now: tStart },
    );

    const noTranscriptSessionId = "88888888-9999-aaaa-bbbb-cccccccccccc";
    const noTranscriptJob = createSchedule(
      {
        workspace: ws,
        channelId: GENERAL_CHANNEL_ID,
        name: "Green no-transcript check",
        schedule: { kind: "every", minutes: 60 },
        action: {
          kind: "prompt",
          prompt: "Check health",
          harnessKind: "claude",
          mode: "fresh",
          permission: "readonly",
        },
      },
      { file: sFile, now: tStart },
    );

    const scheduler = new Scheduler({
      schedulesFile: sFile,
      botPostsFile: pFile,
      channelsFile: cFile,
      seenFile: seenPath,
      claudeDir: cDir,
      now: () => endNow,
      runPrompt: async (j) => ({
        exitCode: 0,
        timedOut: false,
        sessionId: j.id === job.id ? sessionId : noTranscriptSessionId,
        harness: "claude",
        text: "All healthy\nSTATUS: OK",
        isError: false,
      }),
    });

    const post = await scheduler.runJobToCompletion(job.id);
    expect(post.status).toBe("ok");
    expect(post.unread).toBeUndefined();
    const seen = readSeen(seenPath);
    expect(isUnread(seen, sessionId, endNow)).toBe(false);
    expect(isUnread(seen, sessionId, repliedAt)).toBe(false);

    // Without a transcript file on disk, endNow still marks the session seen
    const post2 = await scheduler.runJobToCompletion(noTranscriptJob.id);
    expect(post2.status).toBe("ok");
    expect(isUnread(readSeen(seenPath), noTranscriptSessionId, endNow)).toBe(false);
  });

  test("handles thrown runner error and mid-run job deletion gracefully", async () => {
    const dir = makeTemp();
    const ws = join(dir, "repo");
    mkdirSync(ws, { recursive: true });
    const sFile = join(dir, "schedules.json");
    const pFile = join(dir, "bot-posts.json");
    const cFile = join(dir, "channels.json");

    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });

    const job = createSchedule(
      {
        workspace: ws,
        channelId: GENERAL_CHANNEL_ID,
        name: "Doomed job",
        schedule: { kind: "every", minutes: 5 },
        action: { kind: "shell", command: "echo hi" },
      },
      { file: sFile, now: 1000 },
    );

    const scheduler = new Scheduler({
      schedulesFile: sFile,
      botPostsFile: pFile,
      channelsFile: cFile,
      now: () => 2000,
      runShell: async () => {
        await gate;
        throw new Error("boom Bearer secret123456");
      },
    });

    const p = scheduler.runJobToCompletion(job.id);
    await Promise.resolve();
    await Promise.resolve();
    deleteSchedule(job.id, sFile); // deleted mid-run
    release();

    const finalized = await p;
    expect(finalized.status).toBe("error");
    expect(finalized.unread).toBe(true);
    expect(finalized.summary).not.toContain("secret123456");
    expect(scheduler.runningIds()).toEqual([]);
  });

  test("startScheduler reconciles on start and getScheduler returns singleton", () => {
    const dir = makeTemp();
    const ws = join(dir, "repo");
    mkdirSync(ws, { recursive: true });
    const prevSock = process.env.BLIMPD_SOCKET;
    process.env.BLIMPD_SOCKET = join(dir, "blimpd.sock");
    try {
      const stuck = appendBotPost({
        workspace: ws,
        channelId: GENERAL_CHANNEL_ID,
        jobId: "job_99887766",
        jobName: "Stuck job",
        actionKind: "shell",
        status: "running",
        startedAt: Date.now() - 10_000,
        summary: "Running…",
      });
      const events: Array<{ schedules?: boolean; botPosts?: boolean }> = [];
      const s = startScheduler((c) => events.push(c), 60_000);
      expect(s).toBe(getScheduler());
      const post = readBotPosts().posts.find((p) => p.id === stuck.id)!;
      expect(post.status).toBe("error");
      expect(post.unread).toBe(true);
      expect(events.some((e) => e.botPosts)).toBe(true);
    } finally {
      stopScheduler();
      if (prevSock === undefined) delete process.env.BLIMPD_SOCKET;
      else process.env.BLIMPD_SOCKET = prevSock;
    }
  });
});
