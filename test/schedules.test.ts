import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GENERAL_CHANNEL_ID } from "../src/channels";
import { HttpError } from "../src/files";
import {
  MAX_BOT_POSTS,
  MAX_SCHEDULES_PER_WORKSPACE,
  appendBotPost,
  botPostsFile,
  computeNextRun,
  createSchedule,
  deleteBotPost,
  deleteChannelSchedules,
  deleteSchedule,
  getSchedule,
  listBotPosts,
  listSchedules,
  markBotPostsSeen,
  matchesCron,
  moveChannelBotPosts,
  nextCronRun,
  parseCron,
  readBotPosts,
  readSchedules,
  saveBotPosts,
  saveSchedules,
  schedulesFile,
  updateBotPost,
  updateSchedule,
  validateAction,
  validateSchedule,
  type BotPost,
} from "../src/schedules";

const temps: string[] = [];
const makeDir = () => {
  const d = mkdtempSync(join(tmpdir(), "blimp-schedules-"));
  temps.push(d);
  return d;
};
const makeSchedulesFile = () => join(makeDir(), "schedules.json");
const makePostsFile = () => join(makeDir(), "bot-posts.json");

const expectHttpStatus = (fn: () => unknown, status: number, messagePart?: string) => {
  let err: unknown;
  try {
    fn();
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(HttpError);
  expect((err as HttpError).status).toBe(status);
  if (messagePart) expect((err as HttpError).message).toContain(messagePart);
};

function withTz<T>(tz: string, fn: () => T): T {
  const prev = process.env.TZ;
  process.env.TZ = tz;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.TZ;
    else process.env.TZ = prev;
  }
}

function bruteForceNextCron(expr: string, afterMs: number, maxMinutes = 72 * 60): number {
  const spec = parseCron(expr);
  let t = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  for (let i = 0; i < maxMinutes; i++, t += 60_000) {
    if (matchesCron(spec, new Date(t))) return t;
  }
  throw new Error("brute force exceeded");
}

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("file path helpers", () => {
  test("schedulesFile and botPostsFile resolve under dir or blimpDir", () => {
    const dir = makeDir();
    expect(schedulesFile(dir)).toBe(join(dir, "schedules.json"));
    expect(botPostsFile(dir)).toBe(join(dir, "bot-posts.json"));

    const prev = process.env.BLIMPD_SOCKET;
    try {
      process.env.BLIMPD_SOCKET = join(dir, "blimpd.sock");
      expect(schedulesFile()).toBe(join(dir, "schedules.json"));
      expect(botPostsFile()).toBe(join(dir, "bot-posts.json"));
    } finally {
      if (prev === undefined) delete process.env.BLIMPD_SOCKET;
      else process.env.BLIMPD_SOCKET = prev;
    }
  });
});

describe("cron parser and matcher", () => {
  test("parses wildcards, steps, ranges, stepped ranges, lists, and 0/7 Sunday", () => {
    const every15 = parseCron("*/15 9-17 1,15,20-26/2 * 1-5");
    expect([...every15.minutes]).toEqual([0, 15, 30, 45]);
    expect([...every15.hours]).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17]);
    expect([...every15.dom]).toEqual([1, 15, 20, 22, 24, 26]);
    expect(every15.months.size).toBe(12);
    expect([...every15.dow]).toEqual([1, 2, 3, 4, 5]);
    expect(every15.domWildcard).toBe(false);
    expect(every15.dowWildcard).toBe(false);

    const sun0 = parseCron("0 8 * * 0");
    const sun7 = parseCron("0 8 * * 7");
    const sunRange = parseCron("0 8 * * 5-7");
    expect([...sun0.dow]).toEqual([0]);
    expect([...sun7.dow]).toEqual([0]);
    expect(new Set(sunRange.dow)).toEqual(new Set([5, 6, 0]));
    expect(sun0.domWildcard).toBe(true);
    expect(sun0.dowWildcard).toBe(false);

    const allStars = parseCron("  *   *   *   *   *  ");
    expect(allStars.domWildcard).toBe(true);
    expect(allStars.dowWildcard).toBe(true);
    expect(allStars.minutes.size).toBe(60);
  });

  test("rejects invalid cron syntax, ranges, and step <= 0", () => {
    for (const bad of [
      "",
      "   ",
      "* * * *",
      "* * * * * *",
      "*/0 * * * *",
      "*/-5 * * * *",
      "1-10/0 * * * *",
      "10-5 * * * *",
      "60 * * * *",
      "* 24 * * *",
      "* * 0 * *",
      "* * 32 * *",
      "* * * 0 *",
      "* * * 13 *",
      "* * * * 8",
      "1,,2 * * * *",
      ",1 * * * *",
      "1, * * * *",
      "5/10 * * * *",
      "0 9 * jan *",
      "* * * * mon",
      "1-2-3 * * * *",
    ]) {
      expectHttpStatus(() => parseCron(bad), 400);
    }
    expectHttpStatus(() => parseCron(null as unknown as string), 400);
  });

  test("applies standard POSIX DOM/DOW semantics in matchesCron", () => {
    withTz("UTC", () => {
      // 2026-06-15 is a Monday; 2026-06-08 is a Monday (not 15th); 2026-06-16 is a Tuesday; 2026-07-15 is a Wednesday
      const bothRestricted = parseCron("0 9 15 * 1");
      expect(matchesCron(bothRestricted, new Date(2026, 5, 15, 9, 0))).toBe(true); // 15th AND Monday
      expect(matchesCron(bothRestricted, new Date(2026, 5, 8, 9, 0))).toBe(true); // Monday only
      expect(matchesCron(bothRestricted, new Date(2026, 6, 15, 9, 0))).toBe(true); // 15th (Wed) only
      expect(matchesCron(bothRestricted, new Date(2026, 5, 16, 9, 0))).toBe(false); // 16th Tue -> neither

      const onlyDom = parseCron("0 9 15 * *");
      expect(matchesCron(onlyDom, new Date(2026, 6, 15, 9, 0))).toBe(true);
      expect(matchesCron(onlyDom, new Date(2026, 5, 8, 9, 0))).toBe(false);

      const onlyDow = parseCron("0 9 * * 0");
      expect(matchesCron(onlyDow, new Date(2026, 5, 14, 9, 0))).toBe(true); // Sunday
      expect(matchesCron(onlyDow, new Date(2026, 5, 15, 9, 0))).toBe(false); // Monday

      const dow7 = parseCron("0 9 * * 7");
      expect(matchesCron(dow7, new Date(2026, 5, 14, 9, 0))).toBe(true);
    });
  });

  test("nextCronRun advances strictly, rolls over year & leap day, and rejects impossible dates", () => {
    withTz("UTC", () => {
      // Strictly greater even on exact match
      const exact = new Date(2026, 4, 10, 9, 0, 0, 0).getTime();
      expect(nextCronRun("0 9 * * *", exact)).toBe(new Date(2026, 4, 11, 9, 0, 0, 0).getTime());

      // Mid-minute rounds up to next whole minute
      const mid = new Date(2026, 4, 10, 9, 0, 23, 500).getTime();
      expect(nextCronRun("* * * * *", mid)).toBe(new Date(2026, 4, 10, 9, 1, 0, 0).getTime());

      // Year rollover Dec 31 -> Jan 1
      const nye = new Date(2026, 11, 31, 23, 30, 0, 0).getTime();
      expect(nextCronRun("0 0 1 1 *", nye)).toBe(new Date(2027, 0, 1, 0, 0, 0, 0).getTime());

      // Leap day rollover 2024-02-29 -> 2028-02-29 (fast!)
      const leap = new Date(2024, 1, 29, 0, 0, 0, 0).getTime();
      const t0 = performance.now();
      expect(nextCronRun("0 0 29 2 *", leap)).toBe(new Date(2028, 1, 29, 0, 0, 0, 0).getTime());
      expect(performance.now() - t0).toBeLessThan(100);

      // Impossible expressions throw HttpError(400, "cron expression never matches")
      expectHttpStatus(() => nextCronRun("0 0 31 2 *", exact), 400, "cron expression never matches");
      expectHttpStatus(() => nextCronRun("0 0 31 4,6,9,11 *", exact), 400, "cron expression never matches");
    });
  });

  test("nextCronRun handles DST spring-forward and fall-back without infinite loops or skipped matches", () => {
    // America/New_York spring-forward: 2024-03-10 01:59 EST -> 03:00 EDT
    withTz("America/New_York", () => {
      // 02:30 does not exist on 2024-03-10, so next run is 2024-03-11 02:30 EDT
      const beforeSpring = Date.parse("2024-03-10T05:00:00Z"); // 00:00 EST
      expect(nextCronRun("30 2 * * *", beforeSpring)).toBe(Date.parse("2024-03-11T06:30:00Z"));

      // Verify minute-by-minute equivalence over spring-forward window
      for (const expr of ["*/15 * * * *", "30 2,3 * * *", "0 3 * * *", "45 1 * * *"]) {
        for (let offsetMin = 0; offsetMin < 6 * 60; offsetMin += 13) {
          const probe = beforeSpring + offsetMin * 60_000;
          expect(nextCronRun(expr, probe)).toBe(bruteForceNextCron(expr, probe));
        }
      }

      // America/New_York fall-back: 2024-11-03 01:59 EDT (05:59Z) -> 01:00 EST (06:00Z)
      const beforeFall = Date.parse("2024-11-03T04:00:00Z"); // 00:00 EDT
      // Second 1am (01:15 EST = 06:15Z) with 45 1 * * * MUST advance to 01:45 EST (06:45Z), never loop back to 01:45 EDT (05:45Z)
      expect(nextCronRun("45 1 * * *", Date.parse("2024-11-03T06:15:00Z"))).toBe(Date.parse("2024-11-03T06:45:00Z"));
      // 01:45 EDT (05:45Z) with 30 1 * * * MUST hit 01:30 EST (06:30Z), not skip the repeated 1am hour
      expect(nextCronRun("30 1 * * *", Date.parse("2024-11-03T05:45:00Z"))).toBe(Date.parse("2024-11-03T06:30:00Z"));

      for (const expr of ["*/15 * * * *", "30 1 * * *", "45 1 * * *", "0 2 * * *"]) {
        for (let offsetMin = 0; offsetMin < 6 * 60; offsetMin += 11) {
          const probe = beforeFall + offsetMin * 60_000;
          expect(nextCronRun(expr, probe)).toBe(bruteForceNextCron(expr, probe));
        }
      }
    });

    // Australia/Lord_Howe 30-min DST transitions
    withTz("Australia/Lord_Howe", () => {
      const fallStart = Date.parse("2024-04-06T14:00:00Z"); // just before 02:00->01:30 fall-back
      const springStart = Date.parse("2024-10-05T14:30:00Z"); // just before 02:00->02:30 spring-forward
      for (const expr of ["*/15 * * * *", "45 1 * * *", "15 2 * * *", "30 2 * * *"]) {
        for (let offsetMin = 0; offsetMin < 4 * 60; offsetMin += 10) {
          expect(nextCronRun(expr, fallStart + offsetMin * 60_000)).toBe(
            bruteForceNextCron(expr, fallStart + offsetMin * 60_000),
          );
          expect(nextCronRun(expr, springStart + offsetMin * 60_000)).toBe(
            bruteForceNextCron(expr, springStart + offsetMin * 60_000),
          );
        }
      }
    });

    // America/Sao_Paulo midnight spring-forward (2018-11-04 00:00 -> 01:00)
    withTz("America/Sao_Paulo", () => {
      const midnightSpring = Date.parse("2018-11-04T02:00:00Z"); // 23:00 on Nov 3
      for (const expr of ["0 0 * * *", "30 0 * * *", "0 1 * * *", "*/20 * * * *"]) {
        for (let offsetMin = 0; offsetMin < 4 * 60; offsetMin += 17) {
          const probe = midnightSpring + offsetMin * 60_000;
          expect(nextCronRun(expr, probe)).toBe(bruteForceNextCron(expr, probe));
        }
      }
    });

    // America/Havana midnight fall-back (2024-11-03 00:59 CDT -> 00:00 CST)
    withTz("America/Havana", () => {
      const havanaFall = Date.parse("2024-11-03T03:30:00Z"); // 23:30 on Nov 2
      for (const expr of ["0 0 * * *", "30 0 * * *", "45 0 * * *", "*/15 * * * *"]) {
        for (let offsetMin = 0; offsetMin < 4 * 60; offsetMin += 13) {
          const probe = havanaFall + offsetMin * 60_000;
          expect(nextCronRun(expr, probe)).toBe(bruteForceNextCron(expr, probe));
        }
      }
    });

    // America/Santiago midnight fall-back (2024-04-06 23:59 -> 23:00) & spring-forward (2024-09-07 23:59 -> 01:00)
    withTz("America/Santiago", () => {
      const santiagoFall = Date.parse("2024-04-07T02:00:00Z"); // 23:00 CLT summer
      const santiagoSpring = Date.parse("2024-09-08T02:30:00Z"); // 22:30 CLT
      for (const expr of ["0 23 * * *", "30 23 * * *", "0 0 * * *", "0 1 * * *", "*/20 * * * *"]) {
        for (let offsetMin = 0; offsetMin < 4 * 60; offsetMin += 13) {
          expect(nextCronRun(expr, santiagoFall + offsetMin * 60_000)).toBe(
            bruteForceNextCron(expr, santiagoFall + offsetMin * 60_000),
          );
          expect(nextCronRun(expr, santiagoSpring + offsetMin * 60_000)).toBe(
            bruteForceNextCron(expr, santiagoSpring + offsetMin * 60_000),
          );
        }
      }
    });

    // Pacific/Chatham non-whole-hour (45-min) DST transitions:
    // Spring-forward: 2024-09-29 02:44 (+12:45) -> 03:45 (+13:45)
    // Fall-back:      2024-04-07 03:44 (+13:45) -> 02:45 (+12:45)
    withTz("Pacific/Chatham", () => {
      const chathamSpring = Date.parse("2024-09-28T12:15:00Z"); // 01:00 (+12:45)
      // 03:45 (+13:45) exists on 2024-09-29 even though 03:00..03:44 was skipped; must NOT jump to 04:00
      expect(nextCronRun("45 3 * * *", chathamSpring)).toBe(Date.parse("2024-09-28T14:00:00Z"));

      const chathamFall = Date.parse("2024-04-06T11:15:00Z"); // 01:00 (+13:45)
      // 02:50 (+12:45) -> 0 3 * * * must hit 03:00 (+12:45), never jump backward to 03:00 (+13:45)
      expect(nextCronRun("0 3 * * *", Date.parse("2024-04-06T14:05:00Z"))).toBe(Date.parse("2024-04-06T14:15:00Z"));

      for (const expr of ["45 3 * * *", "0 3 * * *", "30 2 * * *", "50 2 * * *", "0 4 * * *", "*/15 * * * *"]) {
        for (let offsetMin = 0; offsetMin < 5 * 60; offsetMin += 11) {
          expect(nextCronRun(expr, chathamSpring + offsetMin * 60_000)).toBe(
            bruteForceNextCron(expr, chathamSpring + offsetMin * 60_000),
          );
          expect(nextCronRun(expr, chathamFall + offsetMin * 60_000)).toBe(
            bruteForceNextCron(expr, chathamFall + offsetMin * 60_000),
          );
        }
      }
    });
  });

  test("computeNextRun handles every, cron, and at (future vs past)", () => {
    const now = new Date(2026, 4, 10, 9, 0, 0, 0).getTime();
    expect(computeNextRun({ kind: "every", minutes: 15 }, now)).toBe(now + 15 * 60_000);
    expect(computeNextRun({ kind: "cron", expr: "30 9 * * *" }, now)).toBe(
      new Date(2026, 4, 10, 9, 30, 0, 0).getTime(),
    );
    expect(computeNextRun({ kind: "at", at: now + 5000 }, now)).toBe(now + 5000);
    expect(computeNextRun({ kind: "at", at: now }, now)).toBeUndefined();
    expect(computeNextRun({ kind: "at", at: now - 1000 }, now)).toBeUndefined();
  });
});

describe("validateSchedule and validateAction", () => {
  test("validates schedule bounds and types", () => {
    expect(validateSchedule({ kind: "every", minutes: 1 })).toEqual({ kind: "every", minutes: 1 });
    expect(validateSchedule({ kind: "every", minutes: 43200 })).toEqual({ kind: "every", minutes: 43200 });
    expect(validateSchedule({ kind: "cron", expr: "  0   9 * * 1-5 " })).toEqual({
      kind: "cron",
      expr: "0 9 * * 1-5",
    });
    expect(validateSchedule({ kind: "at", at: 1_800_000_000_000 })).toEqual({
      kind: "at",
      at: 1_800_000_000_000,
    });

    for (const bad of [
      null,
      [],
      { kind: "nope" },
      { kind: "every", minutes: 0 },
      { kind: "every", minutes: -1 },
      { kind: "every", minutes: 1.5 },
      { kind: "every", minutes: 43201 },
      { kind: "every", minutes: "10" },
      { kind: "cron", expr: "bad cron" },
      { kind: "cron", expr: "0 0 31 2 *" },
      { kind: "cron", expr: "0 0 31 4,6,9,11 *" },
      { kind: "at", at: 0 },
      { kind: "at", at: -100 },
      { kind: "at", at: 100.5 },
      { kind: "at", at: Number.POSITIVE_INFINITY },
    ]) {
      expectHttpStatus(() => validateSchedule(bad), 400);
    }
  });

  test("validates shell and prompt actions with defaults and bounds", () => {
    expect(validateAction({ kind: "shell", command: "  git status  " })).toEqual({
      kind: "shell",
      command: "git status",
    });
    expect(validateAction({ kind: "shell", command: "echo a\r\n\techo b\r" })).toEqual({
      kind: "shell",
      command: "echo a\n\techo b",
    });
    expect(validateAction({ kind: "shell", command: "x".repeat(4000) })).toEqual({
      kind: "shell",
      command: "x".repeat(4000),
    });

    expect(
      validateAction({
        kind: "prompt",
        prompt: "  line 1\r\n\tline 2\r  ",
        harnessKind: "claude",
      }),
    ).toEqual({
      kind: "prompt",
      prompt: "line 1\n\tline 2",
      harnessKind: "claude",
      mode: "fresh",
      permission: "readonly",
    });

    expect(
      validateAction({
        kind: "prompt",
        prompt: "review PRs",
        harnessKind: "codex",
        model: "  claude-sonnet-4-5[1m]  ",
        effort: " xhigh ",
        mode: "reuse",
        permission: "worker",
      }),
    ).toEqual({
      kind: "prompt",
      prompt: "review PRs",
      harnessKind: "codex",
      model: "claude-sonnet-4-5[1m]",
      effort: "xhigh",
      mode: "reuse",
      permission: "worker",
    });

    // Blank optional model/effort are omitted cleanly
    expect(
      validateAction({
        kind: "prompt",
        prompt: "hi",
        harnessKind: "claude",
        model: "   ",
        effort: "",
      }),
    ).toEqual({
      kind: "prompt",
      prompt: "hi",
      harnessKind: "claude",
      mode: "fresh",
      permission: "readonly",
    });

    for (const bad of [
      null,
      { kind: "unknown" },
      { kind: "shell", command: "" },
      { kind: "shell", command: "   \r\n\t  " },
      { kind: "shell", command: "echo\x00hi" },
      { kind: "shell", command: "echo\x07hi" },
      { kind: "shell", command: "echo\x7fhi" },
      { kind: "shell", command: "echo\x9fhi" },
      { kind: "shell", command: "x".repeat(4001) },
      { kind: "prompt", prompt: "", harnessKind: "claude" },
      { kind: "prompt", prompt: "\r\n\t ", harnessKind: "claude" },
      { kind: "prompt", prompt: "hi\x00there", harnessKind: "claude" },
      { kind: "prompt", prompt: "hi\x1b[31m", harnessKind: "claude" },
      { kind: "prompt", prompt: "hi\x7f", harnessKind: "claude" },
      { kind: "prompt", prompt: "x".repeat(16001), harnessKind: "claude" },
      { kind: "prompt", prompt: "hi", harnessKind: "" },
      { kind: "prompt", prompt: "hi", harnessKind: "../evil" },
      { kind: "prompt", prompt: "hi", harnessKind: "bad space" },
      { kind: "prompt", prompt: "hi", harnessKind: "__proto__" },
      { kind: "prompt", prompt: "hi", harnessKind: "constructor" },
      { kind: "prompt", prompt: "hi", harnessKind: "claude", mode: "append" },
      { kind: "prompt", prompt: "hi", harnessKind: "claude", permission: "root" },
      { kind: "prompt", prompt: "hi", harnessKind: "claude", model: 123 },
      { kind: "prompt", prompt: "hi", harnessKind: "claude", model: "-opus" },
      { kind: "prompt", prompt: "hi", harnessKind: "claude", model: "--help" },
      { kind: "prompt", prompt: "hi", harnessKind: "claude", model: "opus 4" },
      { kind: "prompt", prompt: "hi", harnessKind: "claude", model: "opus\x00" },
      { kind: "prompt", prompt: "hi", harnessKind: "claude", model: "opus\n" },
      { kind: "prompt", prompt: "hi", harnessKind: "claude", model: "opus;id" },
      { kind: "prompt", prompt: "hi", harnessKind: "claude", model: "a".repeat(61) },
      { kind: "prompt", prompt: "hi", harnessKind: "claude", effort: false },
      { kind: "prompt", prompt: "hi", harnessKind: "claude", effort: "-high" },
      { kind: "prompt", prompt: "hi", harnessKind: "claude", effort: "high low" },
      { kind: "prompt", prompt: "hi", harnessKind: "claude", effort: "high\x00" },
      { kind: "prompt", prompt: "hi", harnessKind: "claude", effort: "high\n" },
      { kind: "prompt", prompt: "hi", harnessKind: "claude", effort: "high;id" },
      { kind: "prompt", prompt: "hi", harnessKind: "claude", effort: "a".repeat(33) },
    ]) {
      expectHttpStatus(() => validateAction(bad), 400);
    }
  });
});

describe("schedules CRUD and persistence", () => {
  test("creates, gets, lists, updates, deletes, and persists with 0600 atomic writes", () => {
    const dir = makeDir();
    const file = join(dir, "schedules.json");
    const ws1 = join(dir, "repo-1");
    const ws2 = join(dir, "repo-2");
    mkdirSync(ws1, { recursive: true });
    mkdirSync(ws2, { recursive: true });

    const job1 = createSchedule(
      {
        workspace: ws1,
        channelId: GENERAL_CHANNEL_ID,
        name: "  Disk check  ",
        schedule: { kind: "every", minutes: 30 },
        action: { kind: "shell", command: "df -h" },
      },
      { file, now: 1_000_000 },
    );
    expect(job1.id).toMatch(/^job_[0-9a-f]{8}$/);
    expect(job1.name).toBe("Disk check");
    expect(job1.enabled).toBe(true);
    expect(job1.createdAt).toBe(1_000_000);
    expect(job1.updatedAt).toBe(1_000_000);
    expect(job1.nextRunAt).toBe(1_000_000 + 30 * 60_000);

    const job2 = createSchedule(
      {
        workspace: ws1,
        channelId: "ch_11223344",
        name: "Triage",
        enabled: false,
        schedule: { kind: "every", minutes: 60 },
        action: { kind: "prompt", prompt: "triage issues", harnessKind: "claude", mode: "reuse" },
      },
      { file, now: 2_000_000 },
    );
    expect(job2.enabled).toBe(false);
    expect(job2.nextRunAt).toBeUndefined();

    const job3 = createSchedule(
      {
        workspace: ws2,
        channelId: GENERAL_CHANNEL_ID,
        name: "Other repo",
        schedule: { kind: "at", at: 5_000_000 },
        action: { kind: "shell", command: "echo ok" },
      },
      { file, now: 3_000_000 },
    );
    expect(job3.nextRunAt).toBe(5_000_000);

    expect(getSchedule(job1.id, file)).toEqual(job1);
    expect(getSchedule("job_00000000", file)).toBeUndefined();

    expect(listSchedules(undefined, file).map((j) => j.id)).toEqual([job1.id, job2.id, job3.id]);
    expect(listSchedules({ workspace: ws1 }, file).map((j) => j.id)).toEqual([job1.id, job2.id]);
    expect(listSchedules({ workspace: ws1, channelId: "ch_11223344" }, file).map((j) => j.id)).toEqual([job2.id]);

    // Update: enable job2 recomputes nextRunAt; attach threadSessionId
    const enabled2 = updateSchedule(
      job2.id,
      { enabled: true, threadSessionId: "sess-abc", threadHarness: "claude" },
      { file, now: 4_000_000 },
    );
    expect(enabled2.enabled).toBe(true);
    expect(enabled2.nextRunAt).toBe(4_000_000 + 60 * 60_000);
    expect(enabled2.threadSessionId).toBe("sess-abc");
    expect(enabled2.threadHarness).toBe("claude");

    // Update schedule recomputes nextRunAt unless caller supplies explicit nextRunAt
    const rescheduled = updateSchedule(
      job2.id,
      { schedule: { kind: "every", minutes: 10 } },
      { file, now: 4_100_000 },
    );
    expect(rescheduled.nextRunAt).toBe(4_100_000 + 10 * 60_000);

    const explicitNext = updateSchedule(
      job2.id,
      { schedule: { kind: "every", minutes: 20 }, nextRunAt: 9_999_999 },
      { file, now: 4_200_000 },
    );
    expect(explicitNext.nextRunAt).toBe(9_999_999);

    // Switching harnessKind on a reuse job clears threadSessionId & threadHarness
    const switchedHarness = updateSchedule(
      job2.id,
      { action: { kind: "prompt", prompt: "triage issues", harnessKind: "codex", mode: "reuse" } },
      { file, now: 4_250_000 },
    );
    expect(switchedHarness.threadSessionId).toBeUndefined();
    expect(switchedHarness.threadHarness).toBeUndefined();

    // Explicit null clears threadSessionId & threadHarness on a reuse job
    updateSchedule(job2.id, { threadSessionId: "sess-abc", threadHarness: "codex" }, { file, now: 4_260_000 });
    const nulledThread = updateSchedule(
      job2.id,
      { threadSessionId: null, threadHarness: null },
      { file, now: 4_270_000 },
    );
    expect(nulledThread.threadSessionId).toBeUndefined();
    expect(nulledThread.threadHarness).toBeUndefined();

    // Changing mode from reuse -> fresh clears threadSessionId & threadHarness
    updateSchedule(job2.id, { threadSessionId: "sess-reuse", threadHarness: "codex" }, { file, now: 4_280_000 });
    const switchedFresh = updateSchedule(
      job2.id,
      { action: { kind: "prompt", prompt: "triage issues", harnessKind: "codex", mode: "fresh" } },
      { file, now: 4_300_000 },
    );
    expect(switchedFresh.threadSessionId).toBeUndefined();
    expect(switchedFresh.threadHarness).toBeUndefined();

    // Non-reuse action cannot keep stale threadSessionId / threadHarness; changing prompt -> shell clears them too
    updateSchedule(
      job2.id,
      {
        action: { kind: "prompt", prompt: "triage issues", harnessKind: "claude", mode: "reuse" },
        threadSessionId: "sess-xyz",
        threadHarness: "claude",
      },
      { file, now: 4_350_000 },
    );
    const switchedShell = updateSchedule(
      job2.id,
      { action: { kind: "shell", command: "ls" } },
      { file, now: 4_400_000 },
    );
    expect(switchedShell.threadSessionId).toBeUndefined();
    expect(switchedShell.threadHarness).toBeUndefined();

    // Moving a schedule across channels via updateSchedule
    const movedJob = updateSchedule(job2.id, { channelId: "ch_99887766" }, { file, now: 4_450_000 });
    expect(movedJob.channelId).toBe("ch_99887766");
    expect(listSchedules({ workspace: ws1, channelId: "ch_99887766" }, file).map((j) => j.id)).toEqual([job2.id]);
    expect(listSchedules({ workspace: ws1, channelId: "ch_11223344" }, file)).toEqual([]);

    // Disabling clears nextRunAt
    const disabled2 = updateSchedule(job2.id, { enabled: false }, { file, now: 4_500_000 });
    expect(disabled2.enabled).toBe(false);
    expect(disabled2.nextRunAt).toBeUndefined();

    // Explicit null clears nextRunAt; non-reuse (shell) action drops threadSessionId/threadHarness; lastRunAt/lastStatus update cleanly
    const withRun = updateSchedule(
      job3.id,
      { lastRunAt: 5_000_000, lastStatus: "ok", nextRunAt: null, threadSessionId: "s-stale", threadHarness: "codex" },
      { file, now: 5_000_001 },
    );
    expect(withRun.lastRunAt).toBe(5_000_000);
    expect(withRun.lastStatus).toBe("ok");
    expect(withRun.nextRunAt).toBeUndefined();
    expect(withRun.threadSessionId).toBeUndefined();
    expect(withRun.threadHarness).toBeUndefined();

    // Enabling an expired one-shot schedule throws 400
    expectHttpStatus(
      () => updateSchedule(job3.id, { enabled: true }, { file, now: 5_000_002 }),
      400,
      "one-shot schedule time must be in the future",
    );

    // Invalid updateSchedule patches throw 400
    for (const badPatch of [
      { name: "" },
      { name: "bad\x00name" },
      { name: "bad\nname" },
      { channelId: "invalid-ch" },
      { enabled: "yes" },
      { schedule: { kind: "cron", expr: "0 0 31 2 *" } },
      { action: { kind: "shell", command: "echo\x00" } },
      { threadSessionId: "" },
      { threadSessionId: "bad\nsess" },
      { threadHarness: "invalid" },
      { lastRunAt: Number.NaN },
      { lastStatus: "bogus" as never },
      { nextRunAt: Number.POSITIVE_INFINITY },
    ]) {
      expectHttpStatus(() => updateSchedule(job2.id, badPatch, { file }), 400);
    }

    // Delete
    const removed = deleteSchedule(job1.id, file);
    expect(removed.id).toBe(job1.id);
    expect(getSchedule(job1.id, file)).toBeUndefined();
    expectHttpStatus(() => deleteSchedule("job_00000000", file), 404);
    expectHttpStatus(() => updateSchedule("job_00000000", { name: "x" }, { file }), 404);

    // 0600 permissions and no leftover temp files
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir).filter((f) => f.endsWith(".json") || f.includes(".tmp"))).toEqual(["schedules.json"]);
  });

  test("canonicalizes symlinked workspaces and removes channel schedules cleanly", () => {
    const dir = makeDir();
    const file = join(dir, "schedules.json");
    const realRepo = join(dir, "real-repo");
    const linkRepo = join(dir, "link-repo");
    mkdirSync(realRepo, { recursive: true });
    symlinkSync(realRepo, linkRepo);

    const chA = "ch_aaaaaaaa";
    const chB = "ch_bbbbbbbb";
    const j1 = createSchedule(
      {
        workspace: linkRepo,
        channelId: chA,
        name: "A1",
        schedule: { kind: "every", minutes: 5 },
        action: { kind: "shell", command: "true" },
      },
      { file, now: 1000 },
    );
    const j2 = createSchedule(
      {
        workspace: realRepo,
        channelId: chA,
        name: "A2",
        schedule: { kind: "every", minutes: 5 },
        action: { kind: "shell", command: "true" },
      },
      { file, now: 2000 },
    );
    const j3 = createSchedule(
      {
        workspace: realRepo,
        channelId: chB,
        name: "B1",
        schedule: { kind: "every", minutes: 5 },
        action: { kind: "shell", command: "true" },
      },
      { file, now: 3000 },
    );

    expect(j1.workspace).toBe(realRepo);
    expect(listSchedules({ workspace: realRepo }, file).map((j) => j.id)).toEqual([j1.id, j2.id, j3.id]);
    expect(listSchedules({ workspace: linkRepo, channelId: chA }, file).map((j) => j.id)).toEqual([j1.id, j2.id]);

    expect(deleteChannelSchedules(linkRepo, chA, file)).toBe(2);
    expect(deleteChannelSchedules(realRepo, chA, file)).toBe(0);
    expect(listSchedules({ workspace: realRepo }, file).map((j) => j.id)).toEqual([j3.id]);
  });

  test("enforces MAX_SCHEDULES_PER_WORKSPACE and rejects invalid inputs", () => {
    const file = makeSchedulesFile();
    const ws1 = "/tmp/ws-cap-1";
    const ws2 = "/tmp/ws-cap-2";

    for (let i = 0; i < MAX_SCHEDULES_PER_WORKSPACE; i++) {
      createSchedule(
        {
          workspace: ws1,
          channelId: GENERAL_CHANNEL_ID,
          name: `job ${i}`,
          schedule: { kind: "every", minutes: 10 },
          action: { kind: "shell", command: "true" },
        },
        { file, now: 1000 + i },
      );
    }

    expectHttpStatus(
      () =>
        createSchedule(
          {
            workspace: ws1,
            channelId: GENERAL_CHANNEL_ID,
            name: "overflow",
            schedule: { kind: "every", minutes: 10 },
            action: { kind: "shell", command: "true" },
          },
          { file, now: 9999 },
        ),
      400,
    );

    // Different workspace still allowed
    const other = createSchedule(
      {
        workspace: ws2,
        channelId: GENERAL_CHANNEL_ID,
        name: "other",
        schedule: { kind: "every", minutes: 10 },
        action: { kind: "shell", command: "true" },
      },
      { file, now: 9999 },
    );
    expect(other.workspace).toBe(ws2);

    // Invalid name (including control chars), channelId, workspace, and impossible disabled cron
    for (const badInput of [
      { name: "" },
      { name: "bad\x00name" },
      { name: "bad\nname" },
      { name: "bad\tname" },
      { name: "a".repeat(81) },
      { channelId: "bad-channel" },
      { workspace: "__proto__" },
      { enabled: false, schedule: { kind: "cron", expr: "0 0 31 2 *" } },
    ]) {
      expectHttpStatus(
        () =>
          createSchedule(
            {
              workspace: ws2,
              channelId: GENERAL_CHANNEL_ID,
              name: "ok",
              schedule: { kind: "every", minutes: 10 },
              action: { kind: "shell", command: "true" },
              ...badInput,
            },
            { file },
          ),
        400,
      );
    }
  });

  test("readSchedules recovers cleanly from missing, corrupt, and malformed files", () => {
    const file = makeSchedulesFile();
    expect(readSchedules(file)).toEqual({ jobs: [] });

    writeFileSync(file, "{ bad json");
    expect(readSchedules(file)).toEqual({ jobs: [] });

    writeFileSync(file, "[]");
    expect(readSchedules(file)).toEqual({ jobs: [] });

    writeFileSync(
      file,
      JSON.stringify({
        jobs: [
          null,
          { id: "bad", workspace: "/tmp/a", channelId: "general" },
          {
            id: "job_12345678",
            workspace: "__proto__",
            channelId: "general",
            name: "evil",
            enabled: true,
            schedule: { kind: "every", minutes: 5 },
            action: { kind: "shell", command: "true" },
            createdAt: 1,
            updatedAt: 1,
          },
          {
            id: "job_11112222",
            workspace: "/tmp/bad-ctrl",
            channelId: "general",
            name: "bad\x00name",
            enabled: true,
            schedule: { kind: "every", minutes: 5 },
            action: { kind: "shell", command: "true" },
            createdAt: 1,
            updatedAt: 1,
          },
          {
            id: "job_33334444",
            workspace: "/tmp/bad-model",
            channelId: "general",
            name: "bad-model",
            enabled: true,
            schedule: { kind: "every", minutes: 5 },
            action: { kind: "prompt", prompt: "hi", harnessKind: "claude", model: "-opus" },
            createdAt: 1,
            updatedAt: 1,
          },
          {
            id: "job_55556666",
            workspace: "/tmp/bad-cron",
            channelId: "general",
            name: "bad-cron",
            enabled: false,
            schedule: { kind: "cron", expr: "0 0 31 2 *" },
            action: { kind: "shell", command: "true" },
            createdAt: 1,
            updatedAt: 1,
          },
          {
            id: "job_abcdef01",
            workspace: "/tmp/valid",
            channelId: "general",
            name: "valid",
            enabled: true,
            schedule: { kind: "every", minutes: 5 },
            action: { kind: "shell", command: "echo hi" },
            threadSessionId: "stale-should-be-dropped",
            threadHarness: "claude",
            createdAt: 10,
            updatedAt: 10,
            nextRunAt: 300010,
          },
        ],
      }),
    );

    const store = readSchedules(file);
    expect(store.jobs).toHaveLength(1);
    expect(store.jobs[0]?.id).toBe("job_abcdef01");
    expect(store.jobs[0]?.threadSessionId).toBeUndefined();
    expect(store.jobs[0]?.threadHarness).toBeUndefined();
  });

  test("rejects enabling expired one-shot schedules while allowing paused creation and edits", () => {
    const dir = makeDir();
    const file = join(dir, "schedules.json");
    const ws = join(dir, "repo");
    mkdirSync(ws, { recursive: true });
    const now = 5_000_000;

    // Creating an enabled one-shot at or before `now` is rejected
    for (const pastAt of [now, now - 60_000]) {
      expectHttpStatus(
        () =>
          createSchedule(
            {
              workspace: ws,
              channelId: GENERAL_CHANNEL_ID,
              name: "Expired once",
              schedule: { kind: "at", at: pastAt },
              action: { kind: "shell", command: "true" },
            },
            { file, now },
          ),
        400,
        "one-shot schedule time must be in the future",
      );
    }

    // Creating a PAUSED one-shot with a past `at` is allowed
    const pausedOnce = createSchedule(
      {
        workspace: ws,
        channelId: GENERAL_CHANNEL_ID,
        name: "Paused past once",
        enabled: false,
        schedule: { kind: "at", at: now - 60_000 },
        action: { kind: "shell", command: "true" },
      },
      { file, now },
    );
    expect(pausedOnce.enabled).toBe(false);
    expect(pausedOnce.nextRunAt).toBeUndefined();

    // Editing a paused expired one-shot without enabling it is allowed
    const renamed = updateSchedule(pausedOnce.id, { name: "Still paused" }, { file, now: now + 1000 });
    expect(renamed.name).toBe("Still paused");
    expect(renamed.enabled).toBe(false);

    // Trying to enable it without moving `at` into the future is rejected
    expectHttpStatus(
      () => updateSchedule(pausedOnce.id, { enabled: true }, { file, now: now + 2000 }),
      400,
      "one-shot schedule time must be in the future",
    );

    // Moving `at` into the future while enabling succeeds
    const rearmed = updateSchedule(
      pausedOnce.id,
      { enabled: true, schedule: { kind: "at", at: now + 60_000 } },
      { file, now: now + 2000 },
    );
    expect(rearmed.enabled).toBe(true);
    expect(rearmed.nextRunAt).toBe(now + 60_000);

    // Updating an enabled job's schedule to a past one-shot timestamp is rejected
    expectHttpStatus(
      () => updateSchedule(pausedOnce.id, { schedule: { kind: "at", at: now + 1000 } }, { file, now: now + 2000 }),
      400,
      "one-shot schedule time must be in the future",
    );
  });
});

describe("bot posts CRUD, quiet-when-green invariant, and eviction", () => {
  test("appends, updates, enforces quiet-when-green unread invariant, lists, marks seen, moves, and deletes", () => {
    const dir = makeDir();
    const file = join(dir, "bot-posts.json");
    const realRepo = join(dir, "repo");
    const linkRepo = join(dir, "repo-link");
    mkdirSync(realRepo, { recursive: true });
    symlinkSync(realRepo, linkRepo);

    // Quiet-when-green: ok and running never keep unread even if caller passes unread: true
    const okPost = appendBotPost(
      {
        workspace: linkRepo,
        channelId: GENERAL_CHANNEL_ID,
        jobId: "job_11111111",
        jobName: "Health",
        actionKind: "shell",
        status: "ok",
        startedAt: 1000,
        endedAt: 1200,
        summary: "All green",
        unread: true,
      },
      file,
    );
    expect(okPost.id).toMatch(/^post_[0-9a-f]{8}$/);
    expect(okPost.workspace).toBe(realRepo);
    expect(okPost.unread).toBeUndefined();
    expect("unread" in okPost).toBe(false);

    const runningPost = appendBotPost(
      {
        workspace: realRepo,
        channelId: "ch_12345678",
        jobId: "job_22222222",
        jobName: "Check",
        actionKind: "prompt",
        status: "running",
        startedAt: 2000,
        summary: "Running...",
        unread: true,
      },
      file,
    );
    expect(runningPost.unread).toBeUndefined();

    // Updating runningPost -> attention with unread: true keeps unread
    const attnPost = updateBotPost(
      runningPost.id,
      { status: "attention", endedAt: 2500, summary: "Needs review", unread: true, threadSessionId: "s-1" },
      file,
    );
    expect(attnPost?.status).toBe("attention");
    expect(attnPost?.unread).toBe(true);
    expect(attnPost?.threadSessionId).toBe("s-1");

    // Updating an unread attention/error post -> ok strips unread!
    const errPost = appendBotPost(
      {
        workspace: realRepo,
        channelId: "ch_12345678",
        jobId: "job_33333333",
        jobName: "Build",
        actionKind: "shell",
        status: "error",
        startedAt: 3000,
        summary: "Failed",
        unread: true,
      },
      file,
    );
    expect(errPost.unread).toBe(true);

    const errToOk = appendBotPost(
      {
        workspace: realRepo,
        channelId: "ch_12345678",
        jobId: "job_44444444",
        jobName: "TempErr",
        actionKind: "shell",
        status: "error",
        startedAt: 1500,
        summary: "Flaked",
        unread: true,
      },
      file,
    );
    const clearedOnOk = updateBotPost(errToOk.id, { status: "ok", summary: "Recovered" }, file);
    expect(clearedOnOk?.unread).toBeUndefined();
    expect("unread" in clearedOnOk!).toBe(false);

    // listBotPosts ascending chronological order & limit (including limit 0)
    expect(listBotPosts({ workspace: linkRepo }, file).map((p) => p.startedAt)).toEqual([1000, 1500, 2000, 3000]);
    expect(listBotPosts({ workspace: realRepo, channelId: "ch_12345678", limit: 2 }, file).map((p) => p.startedAt)).toEqual([
      2000,
      3000,
    ]);
    expect(listBotPosts({ workspace: realRepo, limit: 0 }, file)).toEqual([]);

    // markBotPostsSeen by ids and by channel
    expect(markBotPostsSeen({ ids: [runningPost.id] }, { file, now: 5000 })).toBe(1);
    expect(markBotPostsSeen({ ids: [runningPost.id] }, { file, now: 5001 })).toBe(0);
    const afterIdSeen = listBotPosts({ workspace: realRepo }, file).find((p) => p.id === runningPost.id);
    expect(afterIdSeen?.unread).toBeUndefined();
    expect(afterIdSeen?.seenAt).toBe(5000);

    // Remaining unread post in ch_12345678 is errPost
    expect(markBotPostsSeen({ workspace: linkRepo, channelId: "ch_12345678" }, { file, now: 6000 })).toBe(1);
    expect(markBotPostsSeen({ workspace: linkRepo, channelId: "ch_12345678" }, { file, now: 6001 })).toBe(0);
    const afterChSeen = listBotPosts({ workspace: realRepo }, file).find((p) => p.id === errPost.id);
    expect(afterChSeen?.unread).toBeUndefined();
    expect(afterChSeen?.seenAt).toBe(6000);

    // moveChannelBotPosts moves ch_12345678 posts to general
    expect(moveChannelBotPosts(linkRepo, "ch_12345678", GENERAL_CHANNEL_ID, file)).toBe(3);
    expect(listBotPosts({ workspace: realRepo, channelId: "ch_12345678" }, file)).toEqual([]);
    expect(listBotPosts({ workspace: realRepo, channelId: GENERAL_CHANNEL_ID }, file)).toHaveLength(4);

    // deleteBotPost
    expect(deleteBotPost(errToOk.id, file)).toBe(true);
    expect(deleteBotPost(errToOk.id, file)).toBe(false);
    expect(updateBotPost("post_00000000", { summary: "missing" }, file)).toBeUndefined();

    // 0600 permissions and clean directory
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir).filter((f) => f.endsWith(".json") || f.includes(".tmp"))).toEqual(["bot-posts.json"]);
  });

  test("enforces MAX_BOT_POSTS keeping newest by startedAt and reads corrupt files safely", () => {
    const file = makePostsFile();
    expect(readBotPosts(file)).toEqual({ posts: [] });

    writeFileSync(file, "not-json");
    expect(readBotPosts(file)).toEqual({ posts: [] });

    const posts: BotPost[] = [];
    for (let i = 0; i < MAX_BOT_POSTS + 10; i++) {
      posts.push({
        id: `post_${i.toString(16).padStart(8, "0")}`,
        workspace: "/tmp/ws",
        channelId: GENERAL_CHANNEL_ID,
        jobId: "job_11111111",
        jobName: "Job",
        actionKind: "shell",
        status: "ok",
        startedAt: 1000 + (MAX_BOT_POSTS + 10 - i), // reverse inserted to prove sorting by startedAt, not insertion order
        summary: `run ${i}`,
      });
    }
    saveBotPosts({ posts }, file);

    const loaded = readBotPosts(file).posts;
    expect(loaded).toHaveLength(MAX_BOT_POSTS);
    expect(loaded[0]?.startedAt).toBe(1011);
    expect(loaded[loaded.length - 1]?.startedAt).toBe(1000 + MAX_BOT_POSTS + 10);

    // Strips stray unread on "ok" posts and ignores malformed/prototype entries on read
    writeFileSync(
      file,
      JSON.stringify({
        posts: [
          null,
          { id: "bad", workspace: "/tmp/ws" },
          {
            id: "post_12345678",
            workspace: "__proto__",
            channelId: "general",
            jobId: "job_11111111",
            jobName: "Evil",
            actionKind: "shell",
            status: "ok",
            startedAt: 1,
            summary: "bad",
          },
          {
            id: "post_abcdef01",
            workspace: "/tmp/ws",
            channelId: "general",
            jobId: "job_11111111",
            jobName: "Ok",
            actionKind: "shell",
            status: "ok",
            startedAt: 500,
            summary: "good",
            unread: true,
          },
        ],
      }),
    );

    const sanitized = readBotPosts(file).posts;
    expect(sanitized).toHaveLength(1);
    expect(sanitized[0]?.id).toBe("post_abcdef01");
    expect(sanitized[0]?.unread).toBeUndefined();
  });
});
