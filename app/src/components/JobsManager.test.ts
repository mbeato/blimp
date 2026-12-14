import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Kind, ScheduledJob } from "../lib/api";
import {
  buildJobHarnessOptions,
  buildJobModelOptions,
  ChannelJobsPopover,
  formatNextRun,
  formToSchedule,
  isModelCompatibleWithKind,
  JobEditorDialog,
  resolvePromptModel,
  scheduleToForm,
  validateAndBuildJobPayload,
  type ModelsCatalog,
} from "./JobsManager";

const NOW = new Date(2026, 11, 13, 10, 0, 0, 0).getTime();

const mkJob = (overrides: Partial<ScheduledJob> = {}): ScheduledJob => ({
  id: "job_11111111",
  workspace: "/w/repo",
  channelId: "general",
  name: "Nightly test check",
  enabled: true,
  schedule: { kind: "every", minutes: 30 },
  action: {
    kind: "prompt",
    prompt: "Check failing tests",
    harnessKind: "claude",
    model: "sonnet",
    mode: "fresh",
    permission: "readonly",
  },
  createdAt: NOW - 86_400_000,
  updatedAt: NOW - 3_600_000,
  nextRunAt: NOW + 12 * 60_000,
  lastStatus: "ok",
  ...overrides,
});

const SAMPLE_KINDS: Kind[] = [
  { id: "claude", label: "Claude Code", available: true },
  { id: "claude-glm", label: "Claude Code on GLM", available: true },
  { id: "codex", label: "Codex", available: true, note: "not signed in" },
  { id: "antigravity", label: "Antigravity", available: true },
  { id: "aider-fast", label: "Aider Fast", available: true },
  { id: "shell", label: "Shell", available: true },
  { id: "run", label: "Run", available: true },
  { id: "codex-login", label: "Codex sign-in", available: true },
  { id: "kinds.json", label: "Your kinds", available: false, note: "bad json" },
];

const SAMPLE_MODELS: ModelsCatalog = {
  groups: [
    {
      harness: "claude",
      label: "Claude",
      options: [
        { kind: "claude", model: "opus", label: "Opus", pill: "Opus" },
        { kind: "claude", model: "sonnet", label: "Sonnet", pill: "Sonnet" },
      ],
    },
    {
      harness: "glm",
      label: "GLM",
      options: [{ kind: "claude-glm", model: "GLM-5.3", label: "GLM 5.3", pill: "GLM 5.3" }],
    },
    {
      harness: "codex",
      label: "OpenAI",
      options: [{ kind: "codex", model: "gpt-5.3-codex", label: "GPT-5.3 Codex", pill: "Codex · 5.3" }],
    },
    {
      harness: "antigravity",
      label: "Antigravity",
      options: [{ kind: "antigravity", model: "gemini-4-neon", label: "Neon", pill: "AGY · Neon" }],
    },
  ],
};

describe("scheduleToForm and formToSchedule", () => {
  test("round-trips every schedules in minutes and hours", () => {
    const minsForm = scheduleToForm({ kind: "every", minutes: 45 }, NOW);
    expect(minsForm.preset).toBe("every");
    expect(minsForm.everyAmount).toBe(45);
    expect(minsForm.everyUnit).toBe("minutes");
    expect(formToSchedule(minsForm, NOW)).toEqual({ schedule: { kind: "every", minutes: 45 } });

    const hoursForm = scheduleToForm({ kind: "every", minutes: 120 }, NOW);
    expect(hoursForm.preset).toBe("every");
    expect(hoursForm.everyAmount).toBe(2);
    expect(hoursForm.everyUnit).toBe("hours");
    expect(formToSchedule(hoursForm, NOW)).toEqual({ schedule: { kind: "every", minutes: 120 } });

    const nonEvenHours = scheduleToForm({ kind: "every", minutes: 90 }, NOW);
    expect(nonEvenHours.everyAmount).toBe(90);
    expect(nonEvenHours.everyUnit).toBe("minutes");
  });

  test("rejects invalid every intervals outside 1..43200 minutes", () => {
    const base = scheduleToForm(undefined, NOW);
    expect(formToSchedule({ ...base, preset: "every", everyAmount: 0, everyUnit: "minutes" }, NOW).error).toBeDefined();
    expect(formToSchedule({ ...base, preset: "every", everyAmount: -5, everyUnit: "minutes" }, NOW).error).toBeDefined();
    expect(formToSchedule({ ...base, preset: "every", everyAmount: 1.5, everyUnit: "minutes" }, NOW).error).toBeDefined();
    expect(formToSchedule({ ...base, preset: "every", everyAmount: 43201, everyUnit: "minutes" }, NOW).error).toBeDefined();
    expect(formToSchedule({ ...base, preset: "every", everyAmount: 721, everyUnit: "hours" }, NOW).error).toBeDefined();
    expect(formToSchedule({ ...base, preset: "every", everyAmount: 720, everyUnit: "hours" }, NOW)).toEqual({
      schedule: { kind: "every", minutes: 43200 },
    });
  });

  test("round-trips daily and weekdays cron presets and validates HH:MM", () => {
    const dailyForm = scheduleToForm({ kind: "cron", expr: "0 9 * * *" }, NOW);
    expect(dailyForm.preset).toBe("daily");
    expect(dailyForm.time).toBe("09:00");
    expect(formToSchedule(dailyForm, NOW)).toEqual({ schedule: { kind: "cron", expr: "0 9 * * *" } });

    const weekdaysForm = scheduleToForm({ kind: "cron", expr: "30 9 * * 1-5" }, NOW);
    expect(weekdaysForm.preset).toBe("weekdays");
    expect(weekdaysForm.time).toBe("09:30");
    expect(formToSchedule(weekdaysForm, NOW)).toEqual({ schedule: { kind: "cron", expr: "30 9 * * 1-5" } });

    expect(formToSchedule({ ...dailyForm, time: "24:00" }, NOW).error).toBeDefined();
    expect(formToSchedule({ ...dailyForm, time: "09:60" }, NOW).error).toBeDefined();
    expect(formToSchedule({ ...weekdaysForm, time: "bad" }, NOW).error).toBeDefined();
  });

  test("round-trips one-shot schedules in local YYYY-MM-DDTHH:mm and rejects past or invalid times", () => {
    const futureMs = new Date(2026, 11, 14, 15, 45, 0, 0).getTime();
    const onceForm = scheduleToForm({ kind: "at", at: futureMs }, NOW);
    expect(onceForm.preset).toBe("once");
    expect(onceForm.onceLocal).toBe("2026-12-14T15:45");
    expect(formToSchedule(onceForm, NOW)).toEqual({ schedule: { kind: "at", at: futureMs } });

    const pastForm = scheduleToForm({ kind: "at", at: NOW - 60_000 }, NOW);
    expect(formToSchedule(pastForm, NOW).error).toBeDefined();
    expect(formToSchedule({ ...onceForm, onceLocal: "2026-12-13T10:00" }, NOW).error).toBeDefined();
    expect(formToSchedule({ ...onceForm, onceLocal: "2026-02-31T10:00" }, NOW).error).toBeDefined();
    expect(formToSchedule({ ...onceForm, onceLocal: "" }, NOW).error).toBeDefined();
  });

  test("round-trips custom cron expressions and rejects malformed cron syntax", () => {
    const cronForm = scheduleToForm({ kind: "cron", expr: "0  */2  *  *  1,3" }, NOW);
    expect(cronForm.preset).toBe("cron");
    expect(cronForm.cronExpr).toBe("0 */2 * * 1,3");
    expect(formToSchedule(cronForm, NOW)).toEqual({ schedule: { kind: "cron", expr: "0 */2 * * 1,3" } });

    expect(formToSchedule({ ...cronForm, cronExpr: "0 9 * *" }, NOW).error).toBeDefined();
    expect(formToSchedule({ ...cronForm, cronExpr: "0 9 * * * *" }, NOW).error).toBeDefined();
    expect(formToSchedule({ ...cronForm, cronExpr: "60 9 * * *" }, NOW).error).toBeDefined();
    expect(formToSchedule({ ...cronForm, cronExpr: "0 24 * * *" }, NOW).error).toBeDefined();
    expect(formToSchedule({ ...cronForm, cronExpr: "0 9 32 * *" }, NOW).error).toBeDefined();
    expect(formToSchedule({ ...cronForm, cronExpr: "0 9 * 13 *" }, NOW).error).toBeDefined();
    expect(formToSchedule({ ...cronForm, cronExpr: "0 9 * * 8" }, NOW).error).toBeDefined();
    expect(formToSchedule({ ...cronForm, cronExpr: "*/0 9 * * *" }, NOW).error).toBeDefined();
    expect(formToSchedule({ ...cronForm, cronExpr: "5/2 9 * * *" }, NOW).error).toBeDefined();
    expect(formToSchedule({ ...cronForm, cronExpr: "10-5 9 * * *" }, NOW).error).toBeDefined();
    expect(formToSchedule({ ...cronForm, cronExpr: "0 9 * * mon" }, NOW).error).toBeDefined();
    expect(formToSchedule({ ...cronForm, cronExpr: "0 9 31 2 *" }, NOW).error).toBeDefined();
    expect(formToSchedule({ ...cronForm, cronExpr: "0 9 29 2 *" }, NOW)).toEqual({
      schedule: { kind: "cron", expr: "0 9 29 2 *" },
    });
  });

  test("provides clean defaults when schedule is omitted", () => {
    const def = scheduleToForm(undefined, NOW);
    expect(def.preset).toBe("every");
    expect(def.everyAmount).toBe(30);
    expect(def.everyUnit).toBe("minutes");
    expect(def.time).toBe("09:00");
    expect(def.cronExpr).toBe("0 9 * * *");
    expect(formToSchedule({ ...def, preset: "once" }, NOW).schedule).toEqual({
      kind: "at",
      at: new Date(2026, 11, 13, 11, 0, 0, 0).getTime(),
    });
  });
});

describe("formatNextRun", () => {
  test("formats running, paused, completed, minutes, hours, same-day time, and date", () => {
    expect(formatNextRun(NOW + 60_000, false, true, NOW)).toBe("Running now");
    expect(formatNextRun(NOW + 60_000, false, false, NOW)).toBe("Paused");
    expect(formatNextRun(undefined, true, false, NOW)).toBe("Completed");
    expect(formatNextRun(NOW - 5_000, true, false, NOW)).toBe("Due now");
    expect(formatNextRun(NOW + 25_000, true, false, NOW)).toBe("Next in <1m");
    expect(formatNextRun(NOW + 12 * 60_000, true, false, NOW)).toBe("Next in 12m");
    expect(formatNextRun(NOW + 2 * 3_600_000, true, false, NOW)).toBe("Next in 2h");
    expect(formatNextRun(NOW + (2 * 60 + 15) * 60_000, true, false, NOW)).toBe("Next in 2h 15m");
    expect(formatNextRun(new Date(2026, 11, 13, 18, 0).getTime(), true, false, NOW)).toBe("Next at 18:00");
    expect(formatNextRun(new Date(2026, 11, 15, 9, 0).getTime(), true, false, NOW)).toBe("Next Dec 15 09:00");
  });
});

describe("AI harness/model catalog and payload safety helpers", () => {
  test("filters non-AI kinds and preserves unknown harness/model when editing", () => {
    const opts = buildJobHarnessOptions(SAMPLE_KINDS, SAMPLE_MODELS, "legacy-bot");
    const ids = opts.map((o) => o.id);
    expect(ids).toContain("claude");
    expect(ids).toContain("claude-glm");
    expect(ids).toContain("codex");
    expect(ids).toContain("antigravity");
    expect(ids).toContain("aider-fast");
    expect(ids).toContain("legacy-bot");
    expect(ids).not.toContain("shell");
    expect(ids).not.toContain("run");
    expect(ids).not.toContain("codex-login");
    expect(ids).not.toContain("kinds.json");
    expect(opts.find((o) => o.id === "codex")?.available).toBe(false);
    expect(opts.find((o) => o.id === "legacy-bot")?.preserved).toBe(true);

    const modelOpts = buildJobModelOptions("claude", SAMPLE_MODELS, "claude", "claude-opus-4-6");
    expect(modelOpts.map((m) => m.model)).toEqual(["opus", "sonnet", "claude-opus-4-6"]);
    expect(modelOpts.find((m) => m.model === "claude-opus-4-6")?.preserved).toBe(true);

    // Unsupported custom prompt kinds (harness: "custom") are excluded unless preserved when editing an existing job
    const kindsWithCustom: Kind[] = [
      { id: "claude", label: "Claude Code", available: true },
      { id: "my-claude", label: "My Claude", available: true, harness: "claude" },
      { id: "my-glm", label: "My GLM", available: true, harness: "glm" },
      { id: "my-agy", label: "My AGY", available: true, harness: "antigravity" },
      { id: "aider", label: "Aider", available: true, harness: "custom" },
    ];
    const filteredIds = buildJobHarnessOptions(kindsWithCustom, SAMPLE_MODELS).map((o) => o.id);
    expect(filteredIds).toContain("claude");
    expect(filteredIds).toContain("my-claude");
    expect(filteredIds).toContain("my-glm");
    expect(filteredIds).toContain("my-agy");
    expect(filteredIds).not.toContain("aider");

    const preservedAider = buildJobHarnessOptions(kindsWithCustom, SAMPLE_MODELS, "aider");
    expect(preservedAider.find((o) => o.id === "aider")).toEqual({
      id: "aider",
      label: "aider (not in catalog)",
      available: true,
      preserved: true,
    });
  });

  test("guards against sending incompatible model IDs when kind changes", () => {
    expect(isModelCompatibleWithKind("codex", "opus", SAMPLE_MODELS)).toBe(false);
    expect(isModelCompatibleWithKind("claude", "gpt-5.3-codex", SAMPLE_MODELS)).toBe(false);
    expect(isModelCompatibleWithKind("claude", "claude-sonnet-4-6", SAMPLE_MODELS)).toBe(true);
    expect(isModelCompatibleWithKind("codex", "gpt-5.3-codex", SAMPLE_MODELS)).toBe(true);

    expect(resolvePromptModel("codex", "opus", SAMPLE_MODELS)).toEqual({ model: undefined });
    expect(resolvePromptModel("claude", "sonnet", SAMPLE_MODELS)).toEqual({ model: "sonnet" });

    const built = validateAndBuildJobPayload(
      {
        name: "Codex audit",
        enabled: true,
        scheduleForm: scheduleToForm({ kind: "every", minutes: 60 }, NOW),
        actionKind: "prompt",
        harnessKind: "codex",
        model: "opus",
        customModel: "",
        useCustomModel: false,
        prompt: "Audit src/",
        permission: "readonly",
        mode: "fresh",
        command: "",
        models: SAMPLE_MODELS,
      },
      NOW,
    );
    expect(built.error).toBeUndefined();
    expect(built.payload?.action).toEqual({
      kind: "prompt",
      prompt: "Audit src/",
      harnessKind: "codex",
      mode: "fresh",
      permission: "readonly",
    });
  });

  test("preserves saved unknown harnessKind and model without silent corruption on edit", () => {
    const initial = mkJob({
      action: {
        kind: "prompt",
        prompt: "Review PRs",
        harnessKind: "legacy-bot",
        model: "legacy-v2",
        effort: "high",
        mode: "reuse",
        permission: "worker",
      },
    });
    const built = validateAndBuildJobPayload(
      {
        name: "Renamed job",
        enabled: true,
        scheduleForm: scheduleToForm(initial.schedule, NOW),
        actionKind: "prompt",
        harnessKind: "legacy-bot",
        model: "legacy-v2",
        customModel: "",
        useCustomModel: false,
        prompt: "Review PRs",
        permission: "worker",
        mode: "reuse",
        command: "",
        models: SAMPLE_MODELS,
        initial,
      },
      NOW,
    );
    expect(built.error).toBeUndefined();
    expect(built.payload?.action).toEqual({
      kind: "prompt",
      prompt: "Review PRs",
      harnessKind: "legacy-bot",
      model: "legacy-v2",
      effort: "high",
      mode: "reuse",
      permission: "worker",
    });

    const switched = validateAndBuildJobPayload(
      {
        name: "Switched job",
        enabled: true,
        scheduleForm: scheduleToForm(initial.schedule, NOW),
        actionKind: "prompt",
        harnessKind: "codex",
        model: "legacy-v2",
        customModel: "",
        useCustomModel: false,
        prompt: "Review PRs",
        permission: "worker",
        mode: "reuse",
        command: "",
        models: SAMPLE_MODELS,
        initial,
      },
      NOW,
    );
    expect(switched.error).toBeUndefined();
    expect(switched.payload?.action).toEqual({
      kind: "prompt",
      prompt: "Review PRs",
      harnessKind: "codex",
      mode: "reuse",
      permission: "worker",
    });
  });

  test("validates custom model overrides, required fields, and shell payloads", () => {
    const sched = scheduleToForm({ kind: "every", minutes: 15 }, NOW);

    const validCustom = validateAndBuildJobPayload(
      {
        name: "Custom override",
        enabled: true,
        scheduleForm: sched,
        actionKind: "prompt",
        harnessKind: "claude",
        model: "",
        customModel: "claude-sonnet-4-6",
        useCustomModel: true,
        prompt: "Check CI",
        permission: "readonly",
        mode: "fresh",
        command: "",
        models: SAMPLE_MODELS,
      },
      NOW,
    );
    expect(validCustom.error).toBeUndefined();
    expect(validCustom.payload?.action).toEqual({
      kind: "prompt",
      prompt: "Check CI",
      harnessKind: "claude",
      model: "claude-sonnet-4-6",
      mode: "fresh",
      permission: "readonly",
    });

    const badCustomSyntax = validateAndBuildJobPayload(
      {
        name: "Bad model",
        enabled: true,
        scheduleForm: sched,
        actionKind: "prompt",
        harnessKind: "claude",
        model: "",
        customModel: "-bad model",
        useCustomModel: true,
        prompt: "Check CI",
        permission: "readonly",
        mode: "fresh",
        command: "",
        models: SAMPLE_MODELS,
      },
      NOW,
    );
    expect(badCustomSyntax.error).toBeDefined();

    const mismatchedCustom = validateAndBuildJobPayload(
      {
        name: "Wrong model",
        enabled: true,
        scheduleForm: sched,
        actionKind: "prompt",
        harnessKind: "claude",
        model: "",
        customModel: "gpt-5.3-codex",
        useCustomModel: true,
        prompt: "Check CI",
        permission: "readonly",
        mode: "fresh",
        command: "",
        models: SAMPLE_MODELS,
      },
      NOW,
    );
    expect(mismatchedCustom.error).toBeDefined();

    const missingName = validateAndBuildJobPayload(
      {
        name: "   ",
        enabled: true,
        scheduleForm: sched,
        actionKind: "shell",
        harnessKind: "claude",
        model: "",
        customModel: "",
        useCustomModel: false,
        prompt: "",
        permission: "readonly",
        mode: "fresh",
        command: "bun test",
        models: SAMPLE_MODELS,
      },
      NOW,
    );
    expect(missingName.error).toBeDefined();

    const missingPrompt = validateAndBuildJobPayload(
      {
        name: "Empty prompt",
        enabled: true,
        scheduleForm: sched,
        actionKind: "prompt",
        harnessKind: "claude",
        model: "",
        customModel: "",
        useCustomModel: false,
        prompt: "   ",
        permission: "readonly",
        mode: "fresh",
        command: "",
        models: SAMPLE_MODELS,
      },
      NOW,
    );
    expect(missingPrompt.error).toBeDefined();

    const shellValid = validateAndBuildJobPayload(
      {
        name: "Run tests",
        enabled: false,
        scheduleForm: sched,
        actionKind: "shell",
        harnessKind: "claude",
        model: "",
        customModel: "",
        useCustomModel: false,
        prompt: "",
        permission: "readonly",
        mode: "fresh",
        command: "  bun test  ",
        models: SAMPLE_MODELS,
      },
      NOW,
    );
    expect(shellValid.error).toBeUndefined();
    expect(shellValid.payload).toEqual({
      name: "Run tests",
      enabled: false,
      schedule: { kind: "every", minutes: 15 },
      action: { kind: "shell", command: "bun test" },
    });
  });

  test("preserves unchanged one-shot schedule for paused/completed or same-minute future jobs, while rejecting enabled expired timestamps", () => {
    const expiredAt = NOW - 3_600_000;
    const pausedCompleted = mkJob({
      enabled: false,
      schedule: { kind: "at", at: expiredAt },
    });
    const pausedForm = scheduleToForm(pausedCompleted.schedule, NOW);
    const editedPaused = validateAndBuildJobPayload(
      {
        name: "Renamed completed job",
        enabled: false,
        scheduleForm: pausedForm,
        actionKind: "prompt",
        harnessKind: "claude",
        model: "sonnet",
        customModel: "",
        useCustomModel: false,
        prompt: "Updated notes",
        permission: "readonly",
        mode: "fresh",
        command: "",
        models: SAMPLE_MODELS,
        initial: pausedCompleted,
      },
      NOW,
    );
    expect(editedPaused.error).toBeUndefined();
    expect(editedPaused.payload).toEqual({
      name: "Renamed completed job",
      enabled: false,
      schedule: { kind: "at", at: expiredAt },
      action: {
        kind: "prompt",
        prompt: "Updated notes",
        harnessKind: "claude",
        model: "sonnet",
        mode: "fresh",
        permission: "readonly",
      },
    });

    const sameMinNow = NOW + 10_000; // 10:00:10
    const sameMinFutureAt = NOW + 45_000; // 10:00:45 (truncates to 10:00 in datetime-local)
    const sameMinJob = mkJob({
      enabled: true,
      schedule: { kind: "at", at: sameMinFutureAt },
    });
    const sameMinForm = scheduleToForm(sameMinJob.schedule, sameMinNow);
    expect(sameMinForm.onceLocal).toBe("2026-12-13T10:00");
    const editedSameMin = validateAndBuildJobPayload(
      {
        name: "Same-minute future job",
        enabled: true,
        scheduleForm: sameMinForm,
        actionKind: "prompt",
        harnessKind: "claude",
        model: "sonnet",
        customModel: "",
        useCustomModel: false,
        prompt: "Still due this minute",
        permission: "readonly",
        mode: "fresh",
        command: "",
        models: SAMPLE_MODELS,
        initial: sameMinJob,
      },
      sameMinNow,
    );
    expect(editedSameMin.error).toBeUndefined();
    expect(editedSameMin.payload?.schedule).toEqual({ kind: "at", at: sameMinFutureAt });

    const reenabledExpired = validateAndBuildJobPayload(
      {
        name: "Re-enabled expired job",
        enabled: true,
        scheduleForm: pausedForm,
        actionKind: "prompt",
        harnessKind: "claude",
        model: "sonnet",
        customModel: "",
        useCustomModel: false,
        prompt: "Should reject expired enabled one-shot",
        permission: "readonly",
        mode: "fresh",
        command: "",
        models: SAMPLE_MODELS,
        initial: pausedCompleted,
      },
      NOW,
    );
    expect(reenabledExpired.error).toBe("One-shot date and time must be in the future.");
  });
});

describe("ChannelJobsPopover SSR", () => {
  test("renders clean empty state with create button", () => {
    const html = renderToStaticMarkup(
      createElement(ChannelJobsPopover, {
        channelName: "general",
        jobs: [],
        runningIds: [],
        now: NOW,
        onRunNow: () => {},
        onToggleEnabled: () => {},
        onEdit: () => {},
        onDelete: () => {},
        onNew: () => {},
        onClose: () => {},
      }),
    );

    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-label="Scheduled jobs in #general"');
    expect(html).toContain("Scheduled jobs in #general");
    expect(html).toContain("</svg>New job");
    expect(html).toContain("No scheduled jobs in #general yet.");
    expect(html).toContain("</svg>Create a scheduled job");
  });

  test("renders populated jobs with status dots, schedule summary, next run, and inline controls", () => {
    const runningJob = mkJob({
      id: "job_run",
      name: "Run tests",
      action: { kind: "shell", command: "bun test" },
      schedule: { kind: "every", minutes: 30 },
      lastStatus: "running",
    });
    const attentionJob = mkJob({
      id: "job_attn",
      name: "Security review",
      schedule: { kind: "cron", expr: "30 9 * * 1-5" },
      lastStatus: "attention",
      nextRunAt: NOW + 12 * 60_000,
    });
    const pausedErrorJob = mkJob({
      id: "job_err",
      name: "Deploy check",
      enabled: false,
      schedule: { kind: "cron", expr: "0 9 * * *" },
      lastStatus: "error",
      nextRunAt: undefined,
    });

    const html = renderToStaticMarkup(
      createElement(ChannelJobsPopover, {
        channelName: "ops",
        jobs: [runningJob, attentionJob, pausedErrorJob],
        runningIds: ["job_run"],
        now: NOW,
        onRunNow: () => {},
        onToggleEnabled: () => {},
        onEdit: () => {},
        onDelete: () => {},
        onNew: () => {},
        onClose: () => {},
      }),
    );

    expect(html).toContain("Scheduled jobs in #ops");
    expect(html).toContain("Run tests");
    expect(html).toContain(">Shell<");
    expect(html).toContain("Every 30m");
    expect(html).toContain("Running now");
    expect(html).toContain("Running…");
    expect(html).toContain('disabled=""');
    expect(html).toContain("ch-job-dot running");

    expect(html).toContain("Security review");
    expect(html).toContain(">AI<");
    expect(html).toContain("Weekdays 09:30");
    expect(html).toContain("Next in 12m");
    expect(html).toContain("ch-job-dot attention");
    expect(html).toContain(">Pause<");
    expect(html).toContain(">Run now<");

    expect(html).toContain("Deploy check");
    expect(html).toContain("Daily 09:00");
    expect(html).toContain("Paused");
    expect(html).toContain("ch-job-dot error");
    expect(html).toContain(">Resume<");
    expect(html).toContain(">Edit<");
    expect(html).toContain(">Delete<");
  });

  test("disables Resume with tooltip for completed expired one-shot jobs while keeping future paused one-shots resumable", () => {
    const expiredOnce = mkJob({
      id: "job_expired_once",
      name: "Expired one-shot",
      enabled: false,
      schedule: { kind: "at", at: NOW - 60_000 },
      nextRunAt: undefined,
    });
    const futurePausedOnce = mkJob({
      id: "job_future_once",
      name: "Future one-shot",
      enabled: false,
      schedule: { kind: "at", at: NOW + 3_600_000 },
      nextRunAt: undefined,
    });

    const html = renderToStaticMarkup(
      createElement(ChannelJobsPopover, {
        channelName: "ops",
        jobs: [expiredOnce, futurePausedOnce],
        runningIds: [],
        now: NOW,
        onRunNow: () => {},
        onToggleEnabled: () => {},
        onEdit: () => {},
        onDelete: () => {},
        onNew: () => {},
        onClose: () => {},
      }),
    );

    expect(html).toMatch(
      /<button[^>]*disabled=""[^>]*title="Edit schedule time to run again"[^>]*aria-label="Resume Expired one-shot"[^>]*>Resume<\/button>/,
    );
    expect(html).toMatch(
      /<button[^>]*aria-label="Resume Future one-shot"[^>]*>Resume<\/button>/,
    );
    expect(html).not.toMatch(/disabled=""[^>]*aria-label="Resume Future one-shot"/);
  });
});

describe("JobEditorDialog SSR", () => {
  test("create mode defaults to AI prompt, Read-only safety, Fresh run, and AI-only harnesses", () => {
    const html = renderToStaticMarkup(
      createElement(JobEditorDialog, {
        channelName: "ops",
        kinds: SAMPLE_KINDS,
        models: SAMPLE_MODELS,
        onSave: async () => {},
        onClose: () => {},
      }),
    );

    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-label="New scheduled job"');
    expect(html).toContain("New scheduled job");
    expect(html).toContain('type="button" class="icon-button dialog-close" aria-label="Close job editor"');
    expect(html).toContain("in #ops");
    expect(html).toContain("Create job");

    expect(html).toMatch(/aria-selected="true"[^>]*>AI prompt</);
    expect(html).toMatch(/aria-selected="true"[^>]*>Read-only</);
    expect(html).toContain("Inspects files and reports back without modifying code");
    expect(html).toMatch(/aria-selected="true"[^>]*>Fresh run each time</);

    expect(html).toContain('value="claude"');
    expect(html).toContain('value="claude-glm"');
    expect(html).toContain('value="codex"');
    expect(html).toContain('value="antigravity"');
    expect(html).toContain('value="aider-fast"');
    expect(html).not.toContain('value="shell"');
    expect(html).not.toContain('value="run"');
    expect(html).not.toContain('value="codex-login"');
    expect(html).not.toContain('value="kinds.json"');
  });

  test("edit mode pre-populates shell command jobs cleanly", () => {
    const shellJob = mkJob({
      name: "Run tests",
      schedule: { kind: "cron", expr: "30 9 * * 1-5" },
      action: { kind: "shell", command: "bun test" },
    });

    const html = renderToStaticMarkup(
      createElement(JobEditorDialog, {
        channelName: "eng",
        initial: shellJob,
        kinds: SAMPLE_KINDS,
        models: SAMPLE_MODELS,
        onSave: async () => {},
        onClose: () => {},
      }),
    );

    expect(html).toContain('aria-label="Edit scheduled job"');
    expect(html).toContain("Edit scheduled job");
    expect(html).toContain("Save changes");
    expect(html).toContain('value="Run tests"');
    expect(html).toMatch(/aria-selected="true"[^>]*>Weekdays</);
    expect(html).toContain('value="09:30"');
    expect(html).toMatch(/aria-selected="true"[^>]*>Shell command</);
    expect(html).toContain("bun test");
  });

  test("edit mode pre-populates AI worker + reuse jobs and preserves unknown harness/model", () => {
    const aiJob = mkJob({
      name: "Fix lint",
      schedule: { kind: "every", minutes: 120 },
      action: {
        kind: "prompt",
        prompt: "Fix any lint errors and report status",
        harnessKind: "legacy-bot",
        model: "legacy-v2",
        mode: "reuse",
        permission: "worker",
      },
    });

    const html = renderToStaticMarkup(
      createElement(JobEditorDialog, {
        channelName: "eng",
        initial: aiJob,
        kinds: SAMPLE_KINDS,
        models: SAMPLE_MODELS,
        onSave: async () => {},
        onClose: () => {},
      }),
    );

    expect(html).toContain("Edit scheduled job");
    expect(html).toMatch(/aria-selected="true"[^>]*>Every</);
    expect(html).toContain('value="2"');
    expect(html).toMatch(/aria-selected="true"[^>]*>Allow edits</);
    expect(html).toContain("Runs unattended with safe guardrails — blocks git push, PR merges, and secrets");
    expect(html).toMatch(/aria-selected="true"[^>]*>Reuse one thread</);
    expect(html).toContain("Fix any lint errors and report status");
    expect(html).toContain('value="legacy-bot"');
    expect(html).toContain('value="legacy-v2"');
  });

  test("edit mode previews unchanged paused one-shot schedule cleanly without false past-time error", () => {
    const expiredJob = mkJob({
      name: "One-off audit",
      enabled: false,
      schedule: { kind: "at", at: NOW - 3_600_000 },
    });
    const html = renderToStaticMarkup(
      createElement(JobEditorDialog, {
        channelName: "eng",
        initial: expiredJob,
        kinds: SAMPLE_KINDS,
        models: SAMPLE_MODELS,
        onSave: async () => {},
        onClose: () => {},
      }),
    );
    expect(html).toContain("Preview: Once ");
    expect(html).toContain("09:00");
    expect(html).not.toContain("One-shot date and time must be in the future.");
  });
});
