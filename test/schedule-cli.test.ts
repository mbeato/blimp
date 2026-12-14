import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ChannelsStore } from "../src/channels";
import { formatScheduleLine, formatScheduleList, parseScheduleArgs, runSchedule } from "../src/schedule-cli";
import type { BotPost, ScheduledJob } from "../src/schedules";
import { realDir } from "../src/sessions";

const temps: string[] = [];
const makeTemp = () => {
  const d = realDir(mkdtempSync(join(tmpdir(), "blimp-sched-cli-")));
  temps.push(d);
  return d;
};

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

function makeJob(overrides: Partial<ScheduledJob> = {}): ScheduledJob {
  return {
    id: "job_11223344",
    workspace: "/Users/test/repo",
    channelId: "general",
    name: "Nightly tests",
    enabled: true,
    schedule: { kind: "every", minutes: 60 },
    action: { kind: "shell", command: "bun test" },
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    nextRunAt: 1_700_003_600_000,
    ...overrides,
  };
}

describe("parseScheduleArgs", () => {
  test("parses list with optional --dir and --channel", () => {
    expect(parseScheduleArgs(["list"])).toEqual({ command: "list" });

    const dir = makeTemp();
    const link = join(makeTemp(), "repo-link");
    symlinkSync(dir, link);
    expect(parseScheduleArgs(["list", "--dir", link, "--channel", "bugs"])).toEqual({
      command: "list",
      dir,
      channel: "bugs",
    });
  });

  test("parses add with --every/--cron/--at and --command/--prompt including dash-prefixed prompts/commands", () => {
    const dir = makeTemp();

    expect(
      parseScheduleArgs([
        "add",
        "--dir",
        dir,
        "--name",
        "Run suite",
        "--every",
        "15",
        "--command",
        "bun test --parallel",
      ]),
    ).toEqual({
      command: "add",
      dir,
      channel: "general",
      name: "Run suite",
      schedule: { kind: "every", minutes: 15 },
      action: { kind: "shell", command: "bun test --parallel" },
    });

    // Shell command starting with "-" is allowed as long as non-empty
    expect(
      parseScheduleArgs(["add", "--dir", dir, "--name", "Dash cmd", "--every", "5", "--command", "-echo ok"]),
    ).toMatchObject({
      action: { kind: "shell", command: "-echo ok" },
    });

    // Prompt starting with "-" and containing flags is allowed
    expect(
      parseScheduleArgs([
        "add",
        "--dir",
        dir,
        "--channel",
        "#Bugs",
        "--name",
        "Audit PRs",
        "--cron",
        "0 9 * * 1-5",
        "--prompt",
        "- check open PRs --verbose",
        "--kind",
        "codex",
        "--model",
        "gpt-6.3-astra",
        "--effort",
        "high",
        "--mode",
        "reuse",
        "--permission",
        "worker",
      ]),
    ).toEqual({
      command: "add",
      dir,
      channel: "#Bugs",
      name: "Audit PRs",
      schedule: { kind: "cron", expr: "0 9 * * 1-5" },
      action: {
        kind: "prompt",
        prompt: "- check open PRs --verbose",
        harnessKind: "codex",
        model: "gpt-6.3-astra",
        effort: "high",
        mode: "reuse",
        permission: "worker",
      },
    });

    // --at supports ISO timestamps and epoch ms
    const iso = "2027-01-15T10:30:00.000Z";
    expect(
      parseScheduleArgs(["add", "--dir", dir, "--name", "One-shot ISO", "--at", iso, "--prompt", "Check deploy"]),
    ).toMatchObject({
      schedule: { kind: "at", at: Date.parse(iso) },
      action: {
        kind: "prompt",
        prompt: "Check deploy",
        harnessKind: "claude",
        mode: "fresh",
        permission: "readonly",
      },
    });

    expect(
      parseScheduleArgs(["add", "--dir", dir, "--name", "One-shot ms", "--at", "1800000000000", "--command", "echo hi"]),
    ).toMatchObject({
      schedule: { kind: "at", at: 1_800_000_000_000 },
    });
  });

  test("parses run, pause, resume, and delete subcommands", () => {
    expect(parseScheduleArgs(["run", "job_1234abcd"])).toEqual({ command: "run", id: "job_1234abcd" });
    expect(parseScheduleArgs(["pause", "job_1234abcd"])).toEqual({ command: "pause", id: "job_1234abcd" });
    expect(parseScheduleArgs(["resume", "job_1234abcd"])).toEqual({ command: "resume", id: "job_1234abcd" });
    expect(parseScheduleArgs(["delete", "job_1234abcd"])).toEqual({ command: "delete", id: "job_1234abcd" });
  });

  test("rejects missing, empty, dash-prefixed, duplicate, conflicting, and unknown flags", () => {
    const dir = makeTemp();
    const invalidCases: string[][] = [
      [],
      ["unknown"],
      ["list", "extra"],
      ["list", "--bad", "x"],
      ["list", "--dir"],
      ["list", "--dir", ""],
      ["list", "--dir", "--channel"],
      ["list", "--channel"],
      ["list", "--channel", ""],
      ["list", "--channel", "-x"],
      ["list", "--dir", dir, "--dir", dir],
      ["add"],
      ["add", "--dir", "", "--name", "a", "--every", "5", "--command", "ls"],
      ["add", "--dir", "--name", "a", "--every", "5", "--command", "ls"],
      ["add", "--name", "a", "--every", "5", "--command", "ls"], // missing --dir
      ["add", "--dir", dir, "--every", "5", "--command", "ls"], // missing --name
      ["add", "--dir", dir, "--name", "", "--every", "5", "--command", "ls"],
      ["add", "--dir", dir, "--name", "-bad", "--every", "5", "--command", "ls"],
      ["add", "--dir", dir, "--name", "a", "--command", "ls"], // missing schedule
      ["add", "--dir", dir, "--name", "a", "--every", "5"], // missing action
      ["add", "--dir", dir, "--name", "a", "--every", "", "--command", "ls"],
      ["add", "--dir", dir, "--name", "a", "--every", "-5", "--command", "ls"],
      ["add", "--dir", dir, "--name", "a", "--every", "0", "--command", "ls"],
      ["add", "--dir", dir, "--name", "a", "--every", "1.5", "--command", "ls"],
      ["add", "--dir", dir, "--name", "a", "--every", "43201", "--command", "ls"],
      ["add", "--dir", dir, "--name", "a", "--cron", "", "--command", "ls"],
      ["add", "--dir", dir, "--name", "a", "--cron", "bad cron", "--command", "ls"],
      ["add", "--dir", dir, "--name", "a", "--at", "", "--command", "ls"],
      ["add", "--dir", dir, "--name", "a", "--at", "-100", "--command", "ls"],
      ["add", "--dir", dir, "--name", "a", "--at", "not-a-date", "--command", "ls"],
      ["add", "--dir", dir, "--name", "a", "--every", "5", "--cron", "* * * * *", "--command", "ls"],
      ["add", "--dir", dir, "--name", "a", "--cron", "* * * * *", "--at", "1800000000000", "--command", "ls"],
      ["add", "--dir", dir, "--name", "a", "--every", "5", "--every", "10", "--command", "ls"],
      ["add", "--dir", dir, "--name", "a", "--every", "5", "--command"],
      ["add", "--dir", dir, "--name", "a", "--every", "5", "--command", ""],
      ["add", "--dir", dir, "--name", "a", "--every", "5", "--command", "   "],
      ["add", "--dir", dir, "--name", "a", "--every", "5", "--prompt"],
      ["add", "--dir", dir, "--name", "a", "--every", "5", "--prompt", ""],
      ["add", "--dir", dir, "--name", "a", "--every", "5", "--prompt", "   "],
      ["add", "--dir", dir, "--name", "a", "--every", "5", "--command", "ls", "--prompt", "hi"],
      ["add", "--dir", dir, "--name", "a", "--every", "5", "--command", "ls", "--kind", "codex"],
      ["add", "--dir", dir, "--name", "a", "--every", "5", "--command", "ls", "--mode", "reuse"],
      ["add", "--dir", dir, "--name", "a", "--every", "5", "--command", "ls", "--permission", "worker"],
      ["add", "--dir", dir, "--name", "a", "--every", "5", "--prompt", "hi", "--channel", ""],
      ["add", "--dir", dir, "--name", "a", "--every", "5", "--prompt", "hi", "--channel", "-c"],
      ["add", "--dir", dir, "--name", "a", "--every", "5", "--prompt", "hi", "--kind", ""],
      ["add", "--dir", dir, "--name", "a", "--every", "5", "--prompt", "hi", "--kind", "shell"],
      ["add", "--dir", dir, "--name", "a", "--every", "5", "--prompt", "hi", "--kind", "run"],
      ["add", "--dir", dir, "--name", "a", "--every", "5", "--prompt", "hi", "--kind", "codex-login"],
      ["add", "--dir", dir, "--name", "a", "--every", "5", "--prompt", "hi", "--model", ""],
      ["add", "--dir", dir, "--name", "a", "--every", "5", "--prompt", "hi", "--model", "-m"],
      ["add", "--dir", dir, "--name", "a", "--every", "5", "--prompt", "hi", "--effort", ""],
      ["add", "--dir", dir, "--name", "a", "--every", "5", "--prompt", "hi", "--effort", "-e"],
      ["add", "--dir", dir, "--name", "a", "--every", "5", "--prompt", "hi", "--mode", "append"],
      ["add", "--dir", dir, "--name", "a", "--every", "5", "--prompt", "hi", "--permission", "admin"],
      ["add", "positional", "--dir", dir, "--name", "a", "--every", "5", "--command", "ls"],
      ["run"],
      ["run", ""],
      ["run", "-bad"],
      ["run", "job_1", "extra"],
      ["pause"],
      ["resume"],
      ["delete"],
    ];

    for (const argv of invalidCases) {
      expect(() => parseScheduleArgs(argv)).toThrow();
    }
  });
});

describe("formatScheduleList", () => {
  test("formats empty list and readable summary lines", () => {
    expect(formatScheduleList([])).toBe("No scheduled jobs.");

    const runningJob = makeJob({
      id: "job_aaaaaaaa",
      name: "Test suite",
      channelId: "ch_12345678",
      lastStatus: "ok",
    });
    const pausedJob = makeJob({
      id: "job_bbbbbbbb",
      name: "Daily audit",
      enabled: false,
      schedule: { kind: "cron", expr: "0 9 * * 1-5" },
      action: { kind: "prompt", prompt: "Audit", harnessKind: "claude", mode: "reuse", permission: "worker" },
      lastStatus: "attention",
    });

    const line = formatScheduleLine(runningJob, { running: true, channelName: "bugs", home: "/Users/test" });
    expect(line).toContain("job_aaaaaaaa");
    expect(line).toContain("Test suite");
    expect(line).toContain("running");
    expect(line).toContain("#bugs");
    expect(line).toContain("every 60m");
    expect(line).toContain("shell: bun test");

    const text = formatScheduleList([runningJob, pausedJob], {
      runningIds: ["job_aaaaaaaa"],
      channelNames: new Map([["ch_12345678", "bugs"]]),
      home: "/Users/test",
    });
    const lines = text.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("job_bbbbbbbb");
    expect(lines[1]).toContain("paused");
    expect(lines[1]).toContain("cron 0 9 * * 1-5");
    expect(lines[1]).toContain("claude");
  });
});

describe("runSchedule with mock server client", () => {
  test("resolves channel slug to ID and invokes HTTP endpoints for list/add/run/pause/resume/delete", async () => {
    const dir = makeTemp();
    mkdirSync(dir, { recursive: true });

    const calls: Array<{ path: string; method: string; body?: unknown }> = [];
    const channelsStore: ChannelsStore = {
      workspaces: {
        [dir]: { channels: [{ id: "ch_aaaa1111", name: "bugs", createdAt: 1000 }] },
      },
      bindings: {},
    };
    const job = makeJob({ id: "job_1234abcd", workspace: dir, channelId: "ch_aaaa1111", name: "Check bugs" });
    const post: BotPost = {
      id: "post_deadbeef",
      workspace: dir,
      channelId: "ch_aaaa1111",
      jobId: job.id,
      jobName: job.name,
      actionKind: "shell",
      status: "running",
      startedAt: 1_700_000_000_000,
      summary: "Running `bun test`",
    };

    const mockCall = async (path: string, init: RequestInit = {}): Promise<Response> => {
      const method = init.method ?? "GET";
      const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ path, method, body });

      if (path.startsWith("/channels")) return Response.json(channelsStore);
      if (path.startsWith("/schedules?") && method === "GET") return Response.json({ schedules: [job], runningIds: [] });
      if (path === "/schedules" && method === "GET") return Response.json({ schedules: [], runningIds: [] });
      if (path === "/schedules" && method === "POST") return Response.json(job, { status: 201 });
      if (path === `/schedules/${job.id}/run` && method === "POST") return Response.json({ post }, { status: 202 });
      if (path === `/schedules/${job.id}` && method === "PATCH") return Response.json({ ...job, ...body });
      if (path === `/schedules/${job.id}` && method === "DELETE") return new Response(null, { status: 204 });
      return Response.json({ error: "not found" }, { status: 404 });
    };

    const out: string[] = [];
    const errs: string[] = [];
    const deps = {
      callBlimpd: mockCall,
      out: (s: string) => out.push(s),
      err: (s: string) => errs.push(s),
    };

    // add resolves --channel bugs -> ch_aaaa1111
    expect(
      await runSchedule(["add", "--dir", dir, "--channel", "bugs", "--name", "Check bugs", "--every", "30", "--command", "bun test"], deps),
    ).toBe(0);
    expect(calls.at(-1)).toEqual({
      path: "/schedules",
      method: "POST",
      body: {
        dir,
        channelId: "ch_aaaa1111",
        name: "Check bugs",
        schedule: { kind: "every", minutes: 30 },
        action: { kind: "shell", command: "bun test" },
      },
    });
    expect(out.at(-1)).toContain("job_1234abcd");

    // add with unknown channel slug fails locally without POST /schedules
    const beforeBadAdd = calls.length;
    expect(
      await runSchedule(["add", "--dir", dir, "--channel", "missing-ch", "--name", "X", "--every", "5", "--command", "ls"], deps),
    ).toBe(1);
    expect(calls.slice(beforeBadAdd).some((c) => c.path === "/schedules" && c.method === "POST")).toBe(false);
    expect(errs.at(-1)).toContain("blimpd schedule:");

    // list with --dir and --channel slug
    expect(await runSchedule(["list", "--dir", dir, "--channel", "#bugs"], deps)).toBe(0);
    expect(calls.some((c) => c.path === `/schedules?dir=${encodeURIComponent(dir)}&channelId=ch_aaaa1111`)).toBe(true);
    expect(out.at(-1)).toContain("#bugs");

    // list empty without filters
    expect(await runSchedule(["list"], deps)).toBe(0);
    expect(out.at(-1)).toBe("No scheduled jobs.");

    // run / pause / resume / delete
    expect(await runSchedule(["run", job.id], deps)).toBe(0);
    expect(calls.at(-1)).toEqual({ path: `/schedules/${job.id}/run`, method: "POST", body: undefined });

    expect(await runSchedule(["pause", job.id], deps)).toBe(0);
    expect(calls.at(-1)).toEqual({ path: `/schedules/${job.id}`, method: "PATCH", body: { enabled: false } });

    expect(await runSchedule(["resume", job.id], deps)).toBe(0);
    expect(calls.at(-1)).toEqual({ path: `/schedules/${job.id}`, method: "PATCH", body: { enabled: true } });

    expect(await runSchedule(["delete", job.id], deps)).toBe(0);
    expect(calls.at(-1)).toEqual({ path: `/schedules/${job.id}`, method: "DELETE", body: undefined });

    // Server error surfaces exit code 1 with error message
    expect(await runSchedule(["run", "job_missing"], deps)).toBe(1);
    expect(errs.at(-1)).toContain("not found");

    // Relative --dir resolves to absolute path
    const prevCwd = process.cwd();
    const beforeRelCalls = calls.length;
    try {
      process.chdir(dir);
      expect(await runSchedule(["list", "--dir", "."], deps)).toBe(0);
      expect(calls.slice(beforeRelCalls).some((c) => c.path === `/schedules?dir=${encodeURIComponent(resolve(dir))}`)).toBe(true);
    } finally {
      process.chdir(prevCwd);
    }

    // --help prints usage and returns 0
    expect(await runSchedule(["--help"], deps)).toBe(0);
    expect(out.at(-1)).toContain("usage: blimpd schedule");

    // Cross-workspace --channel slug resolution without --dir (1 match and >1 matches, plus missing)
    const dir2 = makeTemp();
    mkdirSync(dir2, { recursive: true });
    const job2 = makeJob({ id: "job_9999aaaa", workspace: dir2, channelId: "ch_bbbb2222", name: "Second bugs" });
    const multiChannels: ChannelsStore = {
      workspaces: {
        [dir]: { channels: [{ id: "ch_aaaa1111", name: "bugs", createdAt: 1000 }, { id: "ch_cccc3333", name: "onlyone", createdAt: 1000 }] },
        [dir2]: { channels: [{ id: "ch_bbbb2222", name: "bugs", createdAt: 1000 }] },
      },
      bindings: {},
    };
    const multiCall = async (path: string, init: RequestInit = {}): Promise<Response> => {
      const method = init.method ?? "GET";
      calls.push({ path, method });
      if (path.startsWith("/channels")) return Response.json(multiChannels);
      if (path === "/schedules?channelId=ch_cccc3333") return Response.json({ schedules: [job], runningIds: [] });
      if (path === "/schedules") return Response.json({ schedules: [job, job2, makeJob({ id: "job_other", channelId: "general" })], runningIds: [] });
      return Response.json({ error: "not found" }, { status: 404 });
    };
    const multiDeps = { callBlimpd: multiCall, out: (s: string) => out.push(s), err: (s: string) => errs.push(s) };

    expect(await runSchedule(["list", "--channel", "onlyone"], multiDeps)).toBe(0);
    expect(calls.at(-1)?.path).toBe("/schedules?channelId=ch_cccc3333");

    expect(await runSchedule(["list", "--channel", "bugs"], multiDeps)).toBe(0);
    expect(out.at(-1)).toContain("job_1234abcd");
    expect(out.at(-1)).toContain("job_9999aaaa");
    expect(out.at(-1)).not.toContain("job_other");

    expect(await runSchedule(["list", "--channel", "nope"], multiDeps)).toBe(1);
    expect(errs.at(-1)).toContain('no channel named "nope"');
  });
});
