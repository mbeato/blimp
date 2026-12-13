// CLI for workspace scheduled jobs (`blimpd schedule ...`):
// list, add, run, pause, resume, delete. Communicates with the running blimpd daemon via unix socket,
// resolving `--channel` by either channel ID ("general" / "ch_<8hex>") or normalized channel name slug.

import { homedir } from "node:os";
import { resolve } from "node:path";
import { type ChannelsStore, GENERAL_CHANNEL_ID, normalizeChannelName } from "./channels";
import { callBlimpd } from "./client";
import { type BotPost, type JobAction, type JobSchedule, type ScheduledJob, validateAction, validateSchedule } from "./schedules";
import { realDir } from "./sessions";

const CHANNEL_ID_RE = /^ch_[0-9a-f]{8}$/;
const DISALLOWED_PROMPT_KINDS = new Set(["shell", "run", "codex-login"]);

export const SCHEDULE_USAGE = [
  "usage: blimpd schedule list [--dir <path>] [--channel <id|name>]",
  "       blimpd schedule add --dir <path> [--channel <id|name>] --name <name> (--every <mins> | --cron <expr> | --at <iso|ms>) (--command <cmd> | --prompt <text> [--kind <kind>] [--model <model>] [--effort <effort>] [--mode fresh|reuse] [--permission readonly|worker])",
  "       blimpd schedule run|pause|resume|delete <id>",
].join("\n");

export type ParsedScheduleCommand =
  | { command: "list"; dir?: string; channel?: string }
  | { command: "add"; dir: string; channel: string; name: string; schedule: JobSchedule; action: JobAction }
  | { command: "run" | "pause" | "resume" | "delete"; id: string };

export type ScheduleCliDeps = {
  callBlimpd?: typeof callBlimpd;
  out?: (line: string) => void;
  err?: (line: string) => void;
  home?: string;
};

const errorOf = async (r: Response) => ((await r.json().catch(() => ({}))) as any)?.error ?? `blimpd answered ${r.status}`;

function takeStrictValue(args: string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (!value || !value.trim() || value.trim().startsWith("-")) {
    throw new Error(`missing or invalid value for ${flag}`);
  }
  return value;
}

function takeTextValue(args: string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (value === undefined || !value.trim()) {
    throw new Error(`missing or empty value for ${flag}`);
  }
  return value;
}

function parseAtTimestamp(raw: string): number {
  const trimmed = raw.trim();
  let at: number;
  if (/^\d+$/.test(trimmed)) {
    at = Number(trimmed);
  } else {
    if (!/[T:\-/ ]/.test(trimmed)) {
      throw new Error("invalid --at timestamp (expected ISO date or epoch ms)");
    }
    at = Date.parse(trimmed);
  }
  if (!Number.isSafeInteger(at) || at <= 0) {
    throw new Error("invalid --at timestamp (expected ISO date or positive epoch ms)");
  }
  return at;
}

export function parseScheduleArgs(argv: string[]): ParsedScheduleCommand {
  const [sub, ...rest] = argv;
  if (!sub) throw new Error(SCHEDULE_USAGE);

  if (sub === "list") {
    let dir: string | undefined;
    let channel: string | undefined;
    for (let i = 0; i < rest.length; i += 2) {
      const flag = rest[i];
      if (flag === "--dir") {
        if (dir !== undefined) throw new Error("duplicate --dir flag");
        dir = realDir(resolve(takeStrictValue(rest, i, "--dir")));
      } else if (flag === "--channel") {
        if (channel !== undefined) throw new Error("duplicate --channel flag");
        channel = takeStrictValue(rest, i, "--channel");
      } else {
        throw new Error(`usage: blimpd schedule list [--dir <path>] [--channel <id|name>]`);
      }
    }
    return {
      command: "list",
      ...(dir !== undefined ? { dir } : {}),
      ...(channel !== undefined ? { channel } : {}),
    };
  }

  if (sub === "add") {
    const seen = new Set<string>();
    const vals: Record<string, string> = {};
    const STRICT_FLAGS = new Set([
      "--dir",
      "--channel",
      "--name",
      "--every",
      "--cron",
      "--at",
      "--kind",
      "--model",
      "--effort",
      "--mode",
      "--permission",
    ]);
    const TEXT_FLAGS = new Set(["--command", "--prompt"]);

    for (let i = 0; i < rest.length; i += 2) {
      const flag = rest[i];
      if (STRICT_FLAGS.has(flag)) {
        if (seen.has(flag)) throw new Error(`duplicate ${flag} flag`);
        seen.add(flag);
        vals[flag] = takeStrictValue(rest, i, flag);
      } else if (TEXT_FLAGS.has(flag)) {
        if (seen.has(flag)) throw new Error(`duplicate ${flag} flag`);
        seen.add(flag);
        vals[flag] = takeTextValue(rest, i, flag);
      } else {
        throw new Error(`unknown or invalid argument: ${flag}`);
      }
    }

    if (vals["--dir"] === undefined) throw new Error("--dir is required");
    if (vals["--name"] === undefined) throw new Error("--name is required");
    const dir = realDir(resolve(vals["--dir"]));
    const channel = vals["--channel"] ?? GENERAL_CHANNEL_ID;
    const name = vals["--name"].trim();
    if (!name) throw new Error("--name is required");

    const schedFlags = ["--every", "--cron", "--at"].filter((f) => vals[f] !== undefined);
    if (schedFlags.length === 0) throw new Error("one of --every, --cron, or --at is required");
    if (schedFlags.length > 1) throw new Error(`conflicting schedule flags: ${schedFlags.join(", ")}`);

    let schedule: JobSchedule;
    if (vals["--every"] !== undefined) {
      const raw = vals["--every"].trim();
      if (!/^\d+$/.test(raw)) throw new Error("--every must be a whole number of minutes (1 to 43200)");
      schedule = validateSchedule({ kind: "every", minutes: Number(raw) });
    } else if (vals["--cron"] !== undefined) {
      schedule = validateSchedule({ kind: "cron", expr: vals["--cron"] });
    } else {
      schedule = validateSchedule({ kind: "at", at: parseAtTimestamp(vals["--at"]!) });
    }

    const actionFlags = ["--command", "--prompt"].filter((f) => vals[f] !== undefined);
    if (actionFlags.length === 0) throw new Error("one of --command or --prompt is required");
    if (actionFlags.length > 1) throw new Error("conflicting action flags: --command and --prompt");

    let action: JobAction;
    if (vals["--command"] !== undefined) {
      const promptOnly = ["--kind", "--model", "--effort", "--mode", "--permission"].filter((f) => vals[f] !== undefined);
      if (promptOnly.length) {
        throw new Error(`${promptOnly.join(", ")} can only be used with --prompt`);
      }
      action = validateAction({ kind: "shell", command: vals["--command"] });
    } else {
      const harnessKind = (vals["--kind"] ?? "claude").trim();
      if (DISALLOWED_PROMPT_KINDS.has(harnessKind)) {
        throw new Error(`unsupported prompt kind: ${harnessKind}`);
      }
      action = validateAction({
        kind: "prompt",
        prompt: vals["--prompt"],
        harnessKind,
        ...(vals["--model"] !== undefined ? { model: vals["--model"] } : {}),
        ...(vals["--effort"] !== undefined ? { effort: vals["--effort"] } : {}),
        mode: vals["--mode"] ?? "fresh",
        permission: vals["--permission"] ?? "readonly",
      });
    }

    return { command: "add", dir, channel, name, schedule, action };
  }

  if (sub === "run" || sub === "pause" || sub === "resume" || sub === "delete") {
    const [id, ...extra] = rest;
    if (!id || !id.trim() || id.startsWith("-") || extra.length) {
      throw new Error(`usage: blimpd schedule ${sub} <id>`);
    }
    return { command: sub, id };
  }

  throw new Error(SCHEDULE_USAGE);
}

const shortDir = (dir: string, home: string) =>
  dir === home ? "~" : dir.startsWith(home + "/") ? "~" + dir.slice(home.length) : dir;

export function formatScheduleLine(
  job: ScheduledJob,
  opts: { running?: boolean; channelName?: string; home?: string } = {},
): string {
  const home = opts.home ?? homedir();
  const state = opts.running ? "running" : job.enabled ? "enabled" : "paused";
  const channelLabel =
    job.channelId === GENERAL_CHANNEL_ID ? "#general" : opts.channelName ? `#${opts.channelName}` : job.channelId;
  const schedText =
    job.schedule.kind === "every"
      ? `every ${job.schedule.minutes}m`
      : job.schedule.kind === "cron"
        ? `cron ${job.schedule.expr}`
        : `at ${new Date(job.schedule.at).toISOString()}`;
  const actionText =
    job.action.kind === "shell"
      ? `shell: ${job.action.command.replace(/\s+/g, " ").trim()}`
      : `prompt (${job.action.harnessKind}, ${job.action.mode}, ${job.action.permission})`;
  const parts = [
    `${job.id}  "${job.name}"  [${state}]`,
    `${shortDir(job.workspace, home)} ${channelLabel}`,
    schedText,
    actionText,
    ...(job.lastStatus ? [`last: ${job.lastStatus}`] : []),
    ...(job.nextRunAt !== undefined && job.enabled ? [`next: ${new Date(job.nextRunAt).toISOString()}`] : []),
  ];
  return parts.join("  |  ");
}

export function formatScheduleList(
  schedules: ScheduledJob[],
  opts: { runningIds?: string[]; channelNames?: Map<string, string>; home?: string } = {},
): string {
  if (!schedules.length) return "No scheduled jobs.";
  const running = new Set(opts.runningIds ?? []);
  return schedules
    .map((job) =>
      formatScheduleLine(job, {
        running: running.has(job.id),
        channelName: opts.channelNames?.get(job.channelId),
        home: opts.home,
      }),
    )
    .join("\n");
}

async function resolveChannelIds(
  rawChannel: string,
  dir: string | undefined,
  getJsonFn: <T>(path: string) => Promise<T>,
): Promise<{ ids: string[]; channelNames: Map<string, string> }> {
  const trimmed = rawChannel.trim();
  const noHash = trimmed.replace(/^#+/, "");
  if (noHash.toLowerCase() === GENERAL_CHANNEL_ID) {
    return { ids: [GENERAL_CHANNEL_ID], channelNames: new Map() };
  }
  if (CHANNEL_ID_RE.test(trimmed)) {
    return { ids: [trimmed], channelNames: new Map() };
  }
  const slug = normalizeChannelName(trimmed);
  const path = dir ? `/channels?dir=${encodeURIComponent(dir)}` : "/channels";
  const store = await getJsonFn<ChannelsStore>(path);
  const channelNames = new Map<string, string>();
  const matchedIds: string[] = [];
  for (const wsEntry of Object.values(store.workspaces ?? {})) {
    for (const ch of wsEntry.channels ?? []) {
      channelNames.set(ch.id, ch.name);
      if (ch.name === slug && !matchedIds.includes(ch.id)) matchedIds.push(ch.id);
    }
  }
  if (!matchedIds.length) {
    throw new Error(dir ? `no channel "${rawChannel}" in ${dir}` : `no channel named "${rawChannel}"`);
  }
  return { ids: matchedIds, channelNames };
}

export async function runSchedule(argv: string[], deps: ScheduleCliDeps = {}): Promise<number> {
  const out = deps.out ?? console.log;
  const err = deps.err ?? console.error;
  const call = deps.callBlimpd ?? callBlimpd;
  const getJsonFn = async <T>(path: string): Promise<T> => {
    const r = await call(path);
    const body: any = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(body?.error ?? `blimpd answered ${r.status}`);
    return body as T;
  };
  const fail = (m: string) => (err(`blimpd schedule: ${m}`), 1);

  if (argv[0] === "--help" || argv[0] === "-h") {
    out(SCHEDULE_USAGE);
    return 0;
  }

  let parsed: ParsedScheduleCommand;
  try {
    parsed = parseScheduleArgs(argv);
  } catch (e) {
    return fail((e as Error).message);
  }

  try {
    if (parsed.command === "list") {
      let channelIds: string[] | undefined;
      let channelNames = new Map<string, string>();
      if (parsed.channel !== undefined) {
        const resolved = await resolveChannelIds(parsed.channel, parsed.dir, getJsonFn);
        channelIds = resolved.ids;
        channelNames = resolved.channelNames;
      }

      const params = new URLSearchParams();
      if (parsed.dir !== undefined) params.set("dir", parsed.dir);
      if (channelIds && channelIds.length === 1) params.set("channelId", channelIds[0]);
      const qs = params.toString();
      const res = await getJsonFn<{ schedules: ScheduledJob[]; runningIds: string[] }>(
        qs ? `/schedules?${qs}` : "/schedules",
      );

      let schedules = res.schedules;
      if (channelIds && channelIds.length > 1) {
        const wanted = new Set(channelIds);
        schedules = schedules.filter((j) => wanted.has(j.channelId));
      }

      if (!channelNames.size && schedules.some((j) => j.channelId !== GENERAL_CHANNEL_ID)) {
        try {
          const chPath = parsed.dir ? `/channels?dir=${encodeURIComponent(parsed.dir)}` : "/channels";
          const store = await getJsonFn<ChannelsStore>(chPath);
          for (const wsEntry of Object.values(store.workspaces ?? {})) {
            for (const ch of wsEntry.channels ?? []) channelNames.set(ch.id, ch.name);
          }
        } catch {}
      }

      out(formatScheduleList(schedules, { runningIds: res.runningIds, channelNames, home: deps.home }));
      return 0;
    }

    if (parsed.command === "add") {
      const resolved = await resolveChannelIds(parsed.channel, parsed.dir, getJsonFn);
      const channelId = resolved.ids[0];
      const r = await call("/schedules", {
        method: "POST",
        body: JSON.stringify({
          dir: parsed.dir,
          channelId,
          name: parsed.name,
          schedule: parsed.schedule,
          action: parsed.action,
        }),
      });
      if (!r.ok) return fail(await errorOf(r));
      const created = (await r.json()) as ScheduledJob;
      out(`created ${formatScheduleLine(created, { channelName: resolved.channelNames.get(created.channelId), home: deps.home })}`);
      return 0;
    }

    if (parsed.command === "run") {
      const r = await call(`/schedules/${encodeURIComponent(parsed.id)}/run`, { method: "POST" });
      if (!r.ok) return fail(await errorOf(r));
      const { post } = (await r.json()) as { post: BotPost };
      out(`started ${parsed.id} (${post.id})`);
      return 0;
    }

    if (parsed.command === "pause" || parsed.command === "resume") {
      const enabled = parsed.command === "resume";
      const r = await call(`/schedules/${encodeURIComponent(parsed.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ enabled }),
      });
      if (!r.ok) return fail(await errorOf(r));
      out(`${parsed.command === "pause" ? "paused" : "resumed"} ${parsed.id}`);
      return 0;
    }

    const r = await call(`/schedules/${encodeURIComponent(parsed.id)}`, { method: "DELETE" });
    if (!r.ok) return fail(await errorOf(r));
    out(`deleted ${parsed.id}`);
    return 0;
  } catch (e) {
    return fail((e as Error).message);
  }
}
