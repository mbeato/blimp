// Workspace scheduled jobs and quiet-when-green bot posts:
// stored in <socket dir>/schedules.json and <socket dir>/bot-posts.json (mode 0600, atomic rename).
// Zero-dependency 5-field POSIX cron parser & DST-safe runner, canonical realDir() workspaces,
// and HttpError(400/404) validation matching src/channels.ts.

import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { GENERAL_CHANNEL_ID } from "./channels";
import { HttpError } from "./files";
import { type Harness } from "./kinds";
import { isValidModelId } from "./models";
import { blimpDir, realDir } from "./sessions";

export type JobSchedule =
  | { kind: "every"; minutes: number }
  | { kind: "cron"; expr: string }
  | { kind: "at"; at: number };

export type JobAction =
  | { kind: "shell"; command: string }
  | {
      kind: "prompt";
      prompt: string;
      harnessKind: string;
      model?: string;
      effort?: string;
      mode: "fresh" | "reuse";
      permission: "readonly" | "worker";
    };

export type JobStatus = "running" | "ok" | "attention" | "error";

export type ScheduledJob = {
  id: string;
  workspace: string;
  channelId: string;
  name: string;
  enabled: boolean;
  schedule: JobSchedule;
  action: JobAction;
  threadSessionId?: string;
  threadHarness?: Harness;
  createdAt: number;
  updatedAt: number;
  lastRunAt?: number;
  lastStatus?: JobStatus;
  nextRunAt?: number;
};

export type SchedulesStore = {
  jobs: ScheduledJob[];
};

export type BotPost = {
  id: string;
  workspace: string;
  channelId: string;
  jobId: string;
  jobName: string;
  actionKind: "shell" | "prompt";
  status: JobStatus;
  startedAt: number;
  endedAt?: number;
  summary: string;
  command?: string;
  output?: string;
  exitCode?: number;
  threadSessionId?: string;
  threadHarness?: Harness;
  unread?: true;
  seenAt?: number;
};

export type BotPostsStore = {
  posts: BotPost[];
};

export type CronSpec = {
  minutes: Set<number>;
  hours: Set<number>;
  dom: Set<number>;
  months: Set<number>;
  dow: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
};

export const MAX_SCHEDULES_PER_WORKSPACE = 100;
export const MAX_BOT_POSTS = 1000;

export const schedulesFile = (dir?: string) => join(dir ?? blimpDir(), "schedules.json");
export const botPostsFile = (dir?: string) => join(dir ?? blimpDir(), "bot-posts.json");

const JOB_ID_RE = /^job_[0-9a-f]{8}$/;
const POST_ID_RE = /^post_[0-9a-f]{8}$/;
const CHANNEL_ID_RE = /^ch_[0-9a-f]{8}$/;
const HARNESS_KIND_RE = /^[A-Za-z0-9_-]{1,40}$/;
const EFFORT_RE = /^[A-Za-z0-9_-]{1,32}$/;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/;
const MULTILINE_CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const VALID_STATUSES = new Set<JobStatus>(["running", "ok", "attention", "error"]);
const VALID_HARNESSES = new Set<Harness>(["claude", "glm", "codex", "antigravity", "shell", "run", "custom"]);

function writeJsonFileAtomic(file: string, data: unknown): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

function validateWorkspace(workspace: unknown): string {
  if (typeof workspace !== "string") throw new HttpError(400, "workspace is required");
  const trimmed = workspace.trim();
  if (!trimmed || FORBIDDEN_KEYS.has(trimmed)) throw new HttpError(400, "workspace is required");
  const ws = realDir(trimmed);
  if (!ws || FORBIDDEN_KEYS.has(ws)) throw new HttpError(400, "workspace is required");
  return ws;
}

function validateChannelId(channelId: unknown): string {
  if (
    typeof channelId !== "string" ||
    FORBIDDEN_KEYS.has(channelId) ||
    (channelId !== GENERAL_CHANNEL_ID && !CHANNEL_ID_RE.test(channelId))
  ) {
    throw new HttpError(400, "invalid channelId");
  }
  return channelId;
}

function validateJobName(raw: unknown): string {
  if (typeof raw !== "string") throw new HttpError(400, "schedule name must be text");
  if (CONTROL_CHARS_RE.test(raw)) throw new HttpError(400, "schedule name contains invalid control characters");
  const name = raw.trim();
  if (!name || name.length > 80) throw new HttpError(400, "schedule name must be 1 to 80 characters");
  return name;
}

function normalizeBodyText(raw: unknown, maxLen: number, label: string): string {
  if (typeof raw !== "string") throw new HttpError(400, `${label} must be text`);
  const normalized = raw.replace(/\r\n?/g, "\n");
  if (MULTILINE_CONTROL_CHARS_RE.test(normalized)) {
    throw new HttpError(400, `${label} contains invalid control characters`);
  }
  const trimmed = normalized.trim();
  if (!trimmed || trimmed.length > maxLen) {
    throw new HttpError(400, `${label} must be 1 to ${maxLen} characters`);
  }
  return trimmed;
}

// --- Cron engine ---

function parseCronField(field: string, min: number, max: number, label: string, mapSevenToZero = false): Set<number> {
  const out = new Set<number>();
  const parts = field.split(",");
  for (const part of parts) {
    if (!part) throw new HttpError(400, `invalid ${label} field in cron expression`);
    const slashParts = part.split("/");
    if (slashParts.length > 2) throw new HttpError(400, `invalid ${label} field in cron expression`);

    const base = slashParts[0];
    let step = 1;
    if (slashParts.length === 2) {
      const stepStr = slashParts[1];
      if (!/^\d+$/.test(stepStr)) throw new HttpError(400, `invalid step in ${label} field`);
      step = Number(stepStr);
      if (!Number.isInteger(step) || step <= 0) throw new HttpError(400, `cron ${label} step must be > 0`);
    }

    let start: number;
    let end: number;
    if (base === "*") {
      start = min;
      end = max;
    } else if (/^\d+-\d+$/.test(base)) {
      const [aStr, bStr] = base.split("-");
      start = Number(aStr);
      end = Number(bStr);
      if (start < min || end > max || start > end) {
        throw new HttpError(400, `cron ${label} range out of bounds (${min}-${max})`);
      }
    } else if (slashParts.length === 1 && /^\d+$/.test(base)) {
      start = Number(base);
      end = start;
      if (start < min || start > max) {
        throw new HttpError(400, `cron ${label} value out of bounds (${min}-${max})`);
      }
    } else {
      throw new HttpError(400, `invalid ${label} field in cron expression`);
    }

    for (let v = start; v <= end; v += step) {
      out.add(mapSevenToZero && v === 7 ? 0 : v);
    }
  }
  if (!out.size) throw new HttpError(400, `empty ${label} field in cron expression`);
  return out;
}

export function parseCron(expr: string): CronSpec {
  if (typeof expr !== "string") throw new HttpError(400, "cron expression must be text");
  const trimmed = expr.trim();
  if (!trimmed) throw new HttpError(400, "cron expression must have 5 fields");
  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) {
    throw new HttpError(400, "cron expression must have 5 fields (minute hour day-of-month month day-of-week)");
  }
  const [minField, hourField, domField, monField, dowField] = fields;
  return {
    minutes: parseCronField(minField, 0, 59, "minute"),
    hours: parseCronField(hourField, 0, 23, "hour"),
    dom: parseCronField(domField, 1, 31, "day-of-month"),
    months: parseCronField(monField, 1, 12, "month"),
    dow: parseCronField(dowField, 0, 7, "day-of-week", true),
    domWildcard: domField === "*",
    dowWildcard: dowField === "*",
  };
}

function dayMatches(spec: CronSpec, dom: number, dow: number): boolean {
  if (!spec.domWildcard && !spec.dowWildcard) {
    return spec.dom.has(dom) || spec.dow.has(dow);
  }
  if (!spec.domWildcard) return spec.dom.has(dom);
  if (!spec.dowWildcard) return spec.dow.has(dow);
  return true;
}

export function matchesCron(spec: CronSpec, date: Date): boolean {
  if (!spec.months.has(date.getMonth() + 1)) return false;
  if (!dayMatches(spec, date.getDate(), date.getDay())) return false;
  if (!spec.hours.has(date.getHours())) return false;
  return spec.minutes.has(date.getMinutes());
}

function nextInSet(set: Set<number>, afterValue: number): number | undefined {
  let best: number | undefined;
  for (const v of set) {
    if (v > afterValue && (best === undefined || v < best)) best = v;
  }
  return best;
}

function minInSet(set: Set<number>): number {
  let best = Infinity;
  for (const v of set) if (v < best) best = v;
  return best;
}

export function nextCronRun(expr: string, afterMs: number): number {
  if (typeof afterMs !== "number" || !Number.isFinite(afterMs)) {
    throw new HttpError(400, "afterMs must be a finite number");
  }
  const spec = parseCron(expr);
  const startMs = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  const limitMs = startMs + 4 * 366 * 86_400_000;
  let t = startMs;

  while (t <= limitMs) {
    const d = new Date(t);
    const year = d.getFullYear();
    const month = d.getMonth() + 1;
    if (!spec.months.has(month)) {
      const nextMonth = nextInSet(spec.months, month);
      const targetYear = nextMonth !== undefined ? year : year + 1;
      const targetMonth = nextMonth !== undefined ? nextMonth : minInSet(spec.months);
      let target = new Date(targetYear, targetMonth - 1, 1, 0, 0, 0, 0).getTime();
      if (target > t) {
        // Rewind across rare midnight non-whole-hour spring-forward gaps so the earliest minute of targetMonth is never skipped.
        while (target - 60_000 > t) {
          const prev = new Date(target - 60_000);
          if (prev.getFullYear() === targetYear && prev.getMonth() + 1 === targetMonth) {
            target -= 60_000;
          } else {
            break;
          }
        }
        t = target;
      } else {
        t += 60_000;
      }
      continue;
    }

    const day = d.getDate();
    const dow = d.getDay();
    if (!dayMatches(spec, day, dow)) {
      const target = new Date(year, month - 1, day + 1, 0, 0, 0, 0).getTime();
      t = target > t && new Date(target).getTimezoneOffset() === d.getTimezoneOffset() ? target : t + 60_000;
      continue;
    }

    const hour = d.getHours();
    if (!spec.hours.has(hour)) {
      const nextHour = nextInSet(spec.hours, hour);
      const target =
        nextHour !== undefined
          ? new Date(year, month - 1, day, nextHour, 0, 0, 0).getTime()
          : new Date(year, month - 1, day + 1, 0, 0, 0, 0).getTime();
      t = target > t && new Date(target).getTimezoneOffset() === d.getTimezoneOffset() ? target : t + 60_000;
      continue;
    }

    const minute = d.getMinutes();
    if (!spec.minutes.has(minute)) {
      const nextMin = nextInSet(spec.minutes, minute);
      if (nextMin !== undefined) {
        // Advance by UTC delta rather than Date.setMinutes(), which jumps backward during fall-back DST.
        const candidate = t + (nextMin - minute) * 60_000;
        const c = new Date(candidate);
        if (
          candidate > t &&
          c.getTimezoneOffset() === d.getTimezoneOffset() &&
          c.getFullYear() === year &&
          c.getMonth() + 1 === month &&
          c.getDate() === day &&
          c.getHours() === hour &&
          c.getMinutes() === nextMin
        ) {
          t = candidate;
        } else {
          t += 60_000;
        }
      } else {
        // Only jump to the next hour when offset is unchanged; otherwise step through non-whole-hour/fall-back transitions safely.
        const candidate = t + (60 - minute) * 60_000;
        const c = new Date(candidate);
        if (
          candidate > t &&
          c.getTimezoneOffset() === d.getTimezoneOffset() &&
          c.getMinutes() === 0 &&
          c.getHours() === (hour + 1) % 24
        ) {
          t = candidate;
        } else {
          t += 60_000;
        }
      }
      continue;
    }

    return t;
  }

  throw new HttpError(400, "cron expression never matches");
}

export function computeNextRun(schedule: JobSchedule, now: number): number | undefined {
  switch (schedule.kind) {
    case "every":
      return now + schedule.minutes * 60_000;
    case "cron":
      return nextCronRun(schedule.expr, now);
    case "at":
      return schedule.at > now ? schedule.at : undefined;
  }
}

// --- Schedule validation & store CRUD ---

export function validateSchedule(raw: unknown): JobSchedule {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new HttpError(400, "schedule must be an object");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.kind === "every") {
    const minutes = obj.minutes;
    if (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 1 || minutes > 43_200) {
      throw new HttpError(400, "every schedule minutes must be an integer between 1 and 43200");
    }
    return { kind: "every", minutes };
  }
  if (obj.kind === "cron") {
    if (typeof obj.expr !== "string") throw new HttpError(400, "cron expr must be text");
    parseCron(obj.expr);
    nextCronRun(obj.expr, Date.now());
    return { kind: "cron", expr: obj.expr.trim().replace(/\s+/g, " ") };
  }
  if (obj.kind === "at") {
    const at = obj.at;
    if (typeof at !== "number" || !Number.isInteger(at) || at <= 0) {
      throw new HttpError(400, "at schedule timestamp must be a positive integer");
    }
    return { kind: "at", at };
  }
  throw new HttpError(400, 'schedule kind must be "every", "cron", or "at"');
}

export function validateAction(raw: unknown): JobAction {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new HttpError(400, "action must be an object");
  }
  const obj = raw as Record<string, unknown>;
  if (obj.kind === "shell") {
    const command = normalizeBodyText(obj.command, 4000, "shell command");
    return { kind: "shell", command };
  }
  if (obj.kind === "prompt") {
    const prompt = normalizeBodyText(obj.prompt, 16000, "prompt");
    if (typeof obj.harnessKind !== "string") throw new HttpError(400, "harnessKind is required");
    const harnessKind = obj.harnessKind.trim();
    if (!harnessKind || FORBIDDEN_KEYS.has(harnessKind) || !HARNESS_KIND_RE.test(harnessKind)) {
      throw new HttpError(400, "invalid harnessKind");
    }
    let model: string | undefined;
    if (obj.model !== undefined && obj.model !== null) {
      if (typeof obj.model !== "string") throw new HttpError(400, "model must be text");
      if (CONTROL_CHARS_RE.test(obj.model)) throw new HttpError(400, "model contains invalid control characters");
      const trimmed = obj.model.trim();
      if (trimmed) {
        if (!isValidModelId(trimmed)) throw new HttpError(400, "invalid model");
        model = trimmed;
      }
    }
    let effort: string | undefined;
    if (obj.effort !== undefined && obj.effort !== null) {
      if (typeof obj.effort !== "string") throw new HttpError(400, "effort must be text");
      if (CONTROL_CHARS_RE.test(obj.effort)) throw new HttpError(400, "effort contains invalid control characters");
      const trimmed = obj.effort.trim();
      if (trimmed) {
        if (trimmed.startsWith("-") || !EFFORT_RE.test(trimmed)) throw new HttpError(400, "invalid effort");
        effort = trimmed;
      }
    }
    const mode = obj.mode === undefined ? "fresh" : obj.mode;
    if (mode !== "fresh" && mode !== "reuse") {
      throw new HttpError(400, 'mode must be "fresh" or "reuse"');
    }
    const permission = obj.permission === undefined ? "readonly" : obj.permission;
    if (permission !== "readonly" && permission !== "worker") {
      throw new HttpError(400, 'permission must be "readonly" or "worker"');
    }
    return {
      kind: "prompt",
      prompt,
      harnessKind,
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
      mode,
      permission,
    };
  }
  throw new HttpError(400, 'action kind must be "shell" or "prompt"');
}

function sanitizeStoredJob(raw: unknown): ScheduledJob | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const j = raw as Record<string, unknown>;
  if (typeof j.id !== "string" || FORBIDDEN_KEYS.has(j.id) || !JOB_ID_RE.test(j.id)) return undefined;
  if (typeof j.workspace !== "string" || !j.workspace.trim() || FORBIDDEN_KEYS.has(j.workspace)) return undefined;
  const workspace = realDir(j.workspace.trim());
  if (!workspace || FORBIDDEN_KEYS.has(workspace)) return undefined;
  if (
    typeof j.channelId !== "string" ||
    FORBIDDEN_KEYS.has(j.channelId) ||
    (j.channelId !== GENERAL_CHANNEL_ID && !CHANNEL_ID_RE.test(j.channelId))
  ) {
    return undefined;
  }
  if (typeof j.enabled !== "boolean") return undefined;
  if (typeof j.createdAt !== "number" || !Number.isFinite(j.createdAt)) return undefined;
  if (typeof j.updatedAt !== "number" || !Number.isFinite(j.updatedAt)) return undefined;

  let name: string;
  let schedule: JobSchedule;
  let action: JobAction;
  try {
    name = validateJobName(j.name);
    schedule = validateSchedule(j.schedule);
    action = validateAction(j.action);
  } catch {
    return undefined;
  }

  const canKeepThread = action.kind === "prompt" && action.mode === "reuse";
  return {
    id: j.id,
    workspace,
    channelId: j.channelId,
    name,
    enabled: j.enabled,
    schedule,
    action,
    ...(canKeepThread &&
    typeof j.threadSessionId === "string" &&
    j.threadSessionId.trim() &&
    !CONTROL_CHARS_RE.test(j.threadSessionId) &&
    !FORBIDDEN_KEYS.has(j.threadSessionId)
      ? { threadSessionId: j.threadSessionId }
      : {}),
    ...(canKeepThread && typeof j.threadHarness === "string" && VALID_HARNESSES.has(j.threadHarness as Harness)
      ? { threadHarness: j.threadHarness as Harness }
      : {}),
    createdAt: j.createdAt,
    updatedAt: j.updatedAt,
    ...(typeof j.lastRunAt === "number" && Number.isFinite(j.lastRunAt) ? { lastRunAt: j.lastRunAt } : {}),
    ...(typeof j.lastStatus === "string" && VALID_STATUSES.has(j.lastStatus as JobStatus)
      ? { lastStatus: j.lastStatus as JobStatus }
      : {}),
    ...(typeof j.nextRunAt === "number" && Number.isFinite(j.nextRunAt) ? { nextRunAt: j.nextRunAt } : {}),
  };
}

export function readSchedules(file = schedulesFile()): SchedulesStore {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || !Array.isArray(raw.jobs)) {
      return { jobs: [] };
    }
    const jobs: ScheduledJob[] = [];
    for (const item of raw.jobs) {
      const clean = sanitizeStoredJob(item);
      if (clean) jobs.push(clean);
    }
    return { jobs };
  } catch {
    return { jobs: [] };
  }
}

export function saveSchedules(store: SchedulesStore, file = schedulesFile()): void {
  writeJsonFileAtomic(file, { jobs: store.jobs });
}

export function listSchedules(
  opts?: { workspace?: string; channelId?: string },
  file = schedulesFile(),
): ScheduledJob[] {
  const jobs = readSchedules(file).jobs;
  const ws = opts?.workspace !== undefined ? realDir(opts.workspace) : undefined;
  return jobs.filter((j) => {
    if (ws !== undefined && j.workspace !== ws) return false;
    if (opts?.channelId !== undefined && j.channelId !== opts.channelId) return false;
    return true;
  });
}

export function getSchedule(id: string, file = schedulesFile()): ScheduledJob | undefined {
  if (typeof id !== "string" || !id) return undefined;
  return readSchedules(file).jobs.find((j) => j.id === id);
}

export function createSchedule(
  input: {
    workspace: string;
    channelId: string;
    name: unknown;
    enabled?: unknown;
    schedule: unknown;
    action: unknown;
  },
  opts?: { file?: string; now?: number },
): ScheduledJob {
  const file = opts?.file ?? schedulesFile();
  const now = opts?.now ?? Date.now();
  const workspace = validateWorkspace(input.workspace);
  const channelId = validateChannelId(input.channelId);
  const name = validateJobName(input.name);
  const enabled = input.enabled === undefined ? true : input.enabled;
  if (typeof enabled !== "boolean") throw new HttpError(400, "enabled must be a boolean");
  const schedule = validateSchedule(input.schedule);
  const action = validateAction(input.action);

  const store = readSchedules(file);
  if (store.jobs.filter((j) => j.workspace === workspace).length >= MAX_SCHEDULES_PER_WORKSPACE) {
    throw new HttpError(400, `workspace schedule limit (${MAX_SCHEDULES_PER_WORKSPACE}) reached`);
  }

  let id = `job_${randomBytes(4).toString("hex")}`;
  while (store.jobs.some((j) => j.id === id)) id = `job_${randomBytes(4).toString("hex")}`;

  const nextRunAt = enabled ? computeNextRun(schedule, now) : undefined;
  if (enabled && schedule.kind === "at" && schedule.at <= now) {
    throw new HttpError(400, "one-shot schedule time must be in the future");
  }
  const job: ScheduledJob = {
    id,
    workspace,
    channelId,
    name,
    enabled,
    schedule,
    action,
    createdAt: now,
    updatedAt: now,
    ...(nextRunAt !== undefined ? { nextRunAt } : {}),
  };
  store.jobs.push(job);
  saveSchedules(store, file);
  return job;
}

export function updateSchedule(
  id: string,
  patch: {
    name?: unknown;
    enabled?: unknown;
    channelId?: unknown;
    schedule?: unknown;
    action?: unknown;
    threadSessionId?: string | null;
    threadHarness?: Harness | null;
    lastRunAt?: number;
    lastStatus?: JobStatus;
    nextRunAt?: number | null;
  },
  opts?: { file?: string; now?: number },
): ScheduledJob {
  const file = opts?.file ?? schedulesFile();
  const now = opts?.now ?? Date.now();
  const store = readSchedules(file);
  const idx = store.jobs.findIndex((j) => j.id === id);
  if (idx === -1) throw new HttpError(404, "no such schedule");

  const cur = store.jobs[idx];
  const next: ScheduledJob = { ...cur, updatedAt: now };

  if (patch.name !== undefined) next.name = validateJobName(patch.name);
  if (patch.channelId !== undefined) next.channelId = validateChannelId(patch.channelId);
  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== "boolean") throw new HttpError(400, "enabled must be a boolean");
    next.enabled = patch.enabled;
  }
  if (patch.schedule !== undefined) next.schedule = validateSchedule(patch.schedule);
  if (patch.action !== undefined) {
    next.action = validateAction(patch.action);
    if (
      next.action.kind === "shell" ||
      next.action.mode === "fresh" ||
      (cur.action.kind === "prompt" && cur.action.harnessKind !== next.action.harnessKind)
    ) {
      delete next.threadSessionId;
      delete next.threadHarness;
    }
  }

  if (patch.threadSessionId !== undefined) {
    if (patch.threadSessionId === null) {
      delete next.threadSessionId;
    } else if (
      typeof patch.threadSessionId !== "string" ||
      !patch.threadSessionId.trim() ||
      CONTROL_CHARS_RE.test(patch.threadSessionId) ||
      FORBIDDEN_KEYS.has(patch.threadSessionId)
    ) {
      throw new HttpError(400, "invalid threadSessionId");
    } else {
      next.threadSessionId = patch.threadSessionId;
    }
  }
  if (patch.threadHarness !== undefined) {
    if (patch.threadHarness === null) {
      delete next.threadHarness;
    } else if (typeof patch.threadHarness !== "string" || !VALID_HARNESSES.has(patch.threadHarness)) {
      throw new HttpError(400, "invalid threadHarness");
    } else {
      next.threadHarness = patch.threadHarness;
    }
  }
  if (next.action.kind !== "prompt" || next.action.mode !== "reuse") {
    delete next.threadSessionId;
    delete next.threadHarness;
  }
  if (patch.lastRunAt !== undefined) {
    if (typeof patch.lastRunAt !== "number" || !Number.isFinite(patch.lastRunAt)) {
      throw new HttpError(400, "invalid lastRunAt");
    }
    next.lastRunAt = patch.lastRunAt;
  }
  if (patch.lastStatus !== undefined) {
    if (typeof patch.lastStatus !== "string" || !VALID_STATUSES.has(patch.lastStatus)) {
      throw new HttpError(400, "invalid lastStatus");
    }
    next.lastStatus = patch.lastStatus;
  }

  if ((patch.schedule !== undefined || patch.enabled !== undefined) && next.enabled && next.schedule.kind === "at" && next.schedule.at <= now) {
    throw new HttpError(400, "one-shot schedule time must be in the future");
  }

  if (patch.nextRunAt !== undefined) {
    if (patch.nextRunAt === null) {
      delete next.nextRunAt;
    } else if (typeof patch.nextRunAt !== "number" || !Number.isFinite(patch.nextRunAt)) {
      throw new HttpError(400, "invalid nextRunAt");
    } else {
      next.nextRunAt = patch.nextRunAt;
    }
  } else if (patch.schedule !== undefined || patch.enabled !== undefined) {
    const computed = next.enabled ? computeNextRun(next.schedule, now) : undefined;
    if (computed !== undefined) next.nextRunAt = computed;
    else delete next.nextRunAt;
  }

  store.jobs[idx] = next;
  saveSchedules(store, file);
  return next;
}

export function deleteSchedule(id: string, file = schedulesFile()): ScheduledJob {
  const store = readSchedules(file);
  const idx = store.jobs.findIndex((j) => j.id === id);
  if (idx === -1) throw new HttpError(404, "no such schedule");
  const [removed] = store.jobs.splice(idx, 1);
  saveSchedules(store, file);
  return removed;
}

export function deleteChannelSchedules(workspace: string, channelId: string, file = schedulesFile()): number {
  const ws = realDir(workspace);
  const store = readSchedules(file);
  const kept = store.jobs.filter((j) => !(j.workspace === ws && j.channelId === channelId));
  const removed = store.jobs.length - kept.length;
  if (removed > 0) saveSchedules({ jobs: kept }, file);
  return removed;
}

// --- Bot posts store & CRUD ---

function sanitizeStoredPost(raw: unknown): BotPost | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const p = raw as Record<string, unknown>;
  if (typeof p.id !== "string" || FORBIDDEN_KEYS.has(p.id) || !POST_ID_RE.test(p.id)) return undefined;
  if (typeof p.workspace !== "string" || !p.workspace.trim() || FORBIDDEN_KEYS.has(p.workspace)) return undefined;
  const workspace = realDir(p.workspace.trim());
  if (!workspace || FORBIDDEN_KEYS.has(workspace)) return undefined;
  if (
    typeof p.channelId !== "string" ||
    FORBIDDEN_KEYS.has(p.channelId) ||
    (p.channelId !== GENERAL_CHANNEL_ID && !CHANNEL_ID_RE.test(p.channelId))
  ) {
    return undefined;
  }
  if (typeof p.jobId !== "string" || !p.jobId || FORBIDDEN_KEYS.has(p.jobId)) return undefined;
  if (typeof p.jobName !== "string") return undefined;
  if (p.actionKind !== "shell" && p.actionKind !== "prompt") return undefined;
  if (typeof p.status !== "string" || !VALID_STATUSES.has(p.status as JobStatus)) return undefined;
  if (typeof p.startedAt !== "number" || !Number.isFinite(p.startedAt)) return undefined;
  if (typeof p.summary !== "string") return undefined;

  const status = p.status as JobStatus;
  const canUnread = status === "attention" || status === "error";
  return {
    id: p.id,
    workspace,
    channelId: p.channelId,
    jobId: p.jobId,
    jobName: p.jobName,
    actionKind: p.actionKind,
    status,
    startedAt: p.startedAt,
    ...(typeof p.endedAt === "number" && Number.isFinite(p.endedAt) ? { endedAt: p.endedAt } : {}),
    summary: p.summary,
    ...(typeof p.command === "string" ? { command: p.command } : {}),
    ...(typeof p.output === "string" ? { output: p.output } : {}),
    ...(typeof p.exitCode === "number" && Number.isInteger(p.exitCode) ? { exitCode: p.exitCode } : {}),
    ...(typeof p.threadSessionId === "string" && p.threadSessionId.trim() && !FORBIDDEN_KEYS.has(p.threadSessionId)
      ? { threadSessionId: p.threadSessionId }
      : {}),
    ...(typeof p.threadHarness === "string" && VALID_HARNESSES.has(p.threadHarness as Harness)
      ? { threadHarness: p.threadHarness as Harness }
      : {}),
    ...(canUnread && p.unread === true ? { unread: true as const } : {}),
    ...(typeof p.seenAt === "number" && Number.isFinite(p.seenAt) ? { seenAt: p.seenAt } : {}),
  };
}

export function readBotPosts(file = botPostsFile()): BotPostsStore {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || !Array.isArray(raw.posts)) {
      return { posts: [] };
    }
    const posts: BotPost[] = [];
    for (const item of raw.posts) {
      const clean = sanitizeStoredPost(item);
      if (clean) posts.push(clean);
    }
    return { posts };
  } catch {
    return { posts: [] };
  }
}

export function saveBotPosts(store: BotPostsStore, file = botPostsFile()): void {
  const kept = [...store.posts].sort((a, b) => a.startedAt - b.startedAt).slice(-MAX_BOT_POSTS);
  writeJsonFileAtomic(file, { posts: kept });
}

export function listBotPosts(
  opts?: { workspace?: string; channelId?: string; limit?: number },
  file = botPostsFile(),
): BotPost[] {
  const ws = opts?.workspace !== undefined ? realDir(opts.workspace) : undefined;
  const filtered = readBotPosts(file)
    .posts.filter((p) => {
      if (ws !== undefined && p.workspace !== ws) return false;
      if (opts?.channelId !== undefined && p.channelId !== opts.channelId) return false;
      return true;
    })
    .sort((a, b) => a.startedAt - b.startedAt);

  if (opts?.limit !== undefined) {
    if (typeof opts.limit !== "number" || !Number.isInteger(opts.limit) || opts.limit < 0) {
      throw new HttpError(400, "limit must be a non-negative integer");
    }
    if (opts.limit === 0) return [];
    return filtered.slice(-opts.limit);
  }
  return filtered;
}

export function appendBotPost(input: Omit<BotPost, "id">, file = botPostsFile()): BotPost {
  const workspace = validateWorkspace(input.workspace);
  const channelId = validateChannelId(input.channelId);
  if (typeof input.jobId !== "string" || !input.jobId.trim() || FORBIDDEN_KEYS.has(input.jobId)) {
    throw new HttpError(400, "jobId is required");
  }
  if (typeof input.jobName !== "string") throw new HttpError(400, "jobName must be text");
  if (input.actionKind !== "shell" && input.actionKind !== "prompt") {
    throw new HttpError(400, 'actionKind must be "shell" or "prompt"');
  }
  if (typeof input.status !== "string" || !VALID_STATUSES.has(input.status)) {
    throw new HttpError(400, "invalid status");
  }
  if (typeof input.startedAt !== "number" || !Number.isFinite(input.startedAt)) {
    throw new HttpError(400, "invalid startedAt");
  }
  if (typeof input.summary !== "string") throw new HttpError(400, "summary must be text");

  const store = readBotPosts(file);
  let id = `post_${randomBytes(4).toString("hex")}`;
  while (store.posts.some((p) => p.id === id)) id = `post_${randomBytes(4).toString("hex")}`;

  const canUnread = input.status === "attention" || input.status === "error";
  const post: BotPost = {
    id,
    workspace,
    channelId,
    jobId: input.jobId,
    jobName: input.jobName,
    actionKind: input.actionKind,
    status: input.status,
    startedAt: input.startedAt,
    ...(typeof input.endedAt === "number" && Number.isFinite(input.endedAt) ? { endedAt: input.endedAt } : {}),
    summary: input.summary,
    ...(typeof input.command === "string" ? { command: input.command } : {}),
    ...(typeof input.output === "string" ? { output: input.output } : {}),
    ...(typeof input.exitCode === "number" && Number.isInteger(input.exitCode) ? { exitCode: input.exitCode } : {}),
    ...(typeof input.threadSessionId === "string" &&
    input.threadSessionId.trim() &&
    !FORBIDDEN_KEYS.has(input.threadSessionId)
      ? { threadSessionId: input.threadSessionId }
      : {}),
    ...(typeof input.threadHarness === "string" && VALID_HARNESSES.has(input.threadHarness)
      ? { threadHarness: input.threadHarness }
      : {}),
    ...(canUnread && input.unread === true ? { unread: true as const } : {}),
    ...(typeof input.seenAt === "number" && Number.isFinite(input.seenAt) ? { seenAt: input.seenAt } : {}),
  };

  store.posts.push(post);
  saveBotPosts(store, file);
  return post;
}

export function updateBotPost(
  id: string,
  patch: Partial<Omit<BotPost, "id" | "workspace" | "jobId">>,
  file = botPostsFile(),
): BotPost | undefined {
  const store = readBotPosts(file);
  const idx = store.posts.findIndex((p) => p.id === id);
  if (idx === -1) return undefined;

  const cur = store.posts[idx];
  const next: BotPost = { ...cur };

  if (patch.channelId !== undefined) next.channelId = validateChannelId(patch.channelId);
  if (patch.jobName !== undefined) {
    if (typeof patch.jobName !== "string") throw new HttpError(400, "jobName must be text");
    next.jobName = patch.jobName;
  }
  if (patch.actionKind !== undefined) {
    if (patch.actionKind !== "shell" && patch.actionKind !== "prompt") {
      throw new HttpError(400, 'actionKind must be "shell" or "prompt"');
    }
    next.actionKind = patch.actionKind;
  }
  if (patch.status !== undefined) {
    if (typeof patch.status !== "string" || !VALID_STATUSES.has(patch.status)) {
      throw new HttpError(400, "invalid status");
    }
    next.status = patch.status;
  }
  if (patch.startedAt !== undefined) {
    if (typeof patch.startedAt !== "number" || !Number.isFinite(patch.startedAt)) {
      throw new HttpError(400, "invalid startedAt");
    }
    next.startedAt = patch.startedAt;
  }
  if (patch.endedAt !== undefined) {
    if (typeof patch.endedAt !== "number" || !Number.isFinite(patch.endedAt)) {
      throw new HttpError(400, "invalid endedAt");
    }
    next.endedAt = patch.endedAt;
  }
  if (patch.summary !== undefined) {
    if (typeof patch.summary !== "string") throw new HttpError(400, "summary must be text");
    next.summary = patch.summary;
  }
  if (patch.command !== undefined) next.command = patch.command;
  if (patch.output !== undefined) next.output = patch.output;
  if (patch.exitCode !== undefined) {
    if (typeof patch.exitCode !== "number" || !Number.isInteger(patch.exitCode)) {
      throw new HttpError(400, "invalid exitCode");
    }
    next.exitCode = patch.exitCode;
  }
  if (patch.threadSessionId !== undefined) {
    if (patch.threadSessionId && patch.threadSessionId.trim() && !FORBIDDEN_KEYS.has(patch.threadSessionId)) {
      next.threadSessionId = patch.threadSessionId;
    } else {
      delete next.threadSessionId;
    }
  }
  if (patch.threadHarness !== undefined) {
    if (typeof patch.threadHarness !== "string" || !VALID_HARNESSES.has(patch.threadHarness)) {
      throw new HttpError(400, "invalid threadHarness");
    }
    next.threadHarness = patch.threadHarness;
  }
  if (patch.seenAt !== undefined) {
    if (typeof patch.seenAt !== "number" || !Number.isFinite(patch.seenAt)) {
      throw new HttpError(400, "invalid seenAt");
    }
    next.seenAt = patch.seenAt;
  }

  // Quiet-when-green invariant: unread is ONLY allowed on "attention" or "error".
  if (next.status !== "attention" && next.status !== "error") {
    delete next.unread;
  } else if ("unread" in patch) {
    if (patch.unread === true) next.unread = true;
    else delete next.unread;
  }

  store.posts[idx] = next;
  saveBotPosts(store, file);
  return next;
}

export function markBotPostsSeen(
  filter: { workspace?: string; channelId?: string; ids?: string[] },
  opts?: { file?: string; now?: number },
): number {
  const file = opts?.file ?? botPostsFile();
  const now = opts?.now ?? Date.now();
  const ws = filter.workspace !== undefined ? realDir(filter.workspace) : undefined;
  const idSet = filter.ids !== undefined ? new Set(filter.ids) : undefined;
  if (idSet && idSet.size === 0) return 0;

  const store = readBotPosts(file);
  let count = 0;
  for (const post of store.posts) {
    if (!post.unread) continue;
    if (ws !== undefined && post.workspace !== ws) continue;
    if (filter.channelId !== undefined && post.channelId !== filter.channelId) continue;
    if (idSet !== undefined && !idSet.has(post.id)) continue;
    delete post.unread;
    post.seenAt = now;
    count++;
  }
  if (count > 0) saveBotPosts(store, file);
  return count;
}

export function moveChannelBotPosts(
  workspace: string,
  channelId: string,
  toChannelId = GENERAL_CHANNEL_ID,
  file = botPostsFile(),
): number {
  const ws = realDir(workspace);
  const fromId = validateChannelId(channelId);
  const destId = validateChannelId(toChannelId);
  if (fromId === destId) return 0;

  const store = readBotPosts(file);
  let moved = 0;
  for (const post of store.posts) {
    if (post.workspace === ws && post.channelId === fromId) {
      post.channelId = destId;
      moved++;
    }
  }
  if (moved > 0) saveBotPosts(store, file);
  return moved;
}

export function deleteBotPost(id: string, file = botPostsFile()): boolean {
  const store = readBotPosts(file);
  const next = store.posts.filter((p) => p.id !== id);
  if (next.length === store.posts.length) return false;
  saveBotPosts({ posts: next }, file);
  return true;
}
