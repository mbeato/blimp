import { useEffect, useMemo, useRef, useState } from "react";
import type {
  EffortLevel,
  Harness,
  JobAction,
  JobSchedule,
  Kind,
  ScheduledJob,
  SwitchHarness,
  SwitchModelGroup,
} from "../lib/api";
import { formatScheduleSummary } from "../lib/channels";
import { errorText } from "../lib/connection";
import { Icon } from "./ChatIcons";
import { Dialog, DialogClose } from "./Dialog";
import { PopoverShell } from "./ThreadPopovers";

export type SchedulePresetKind = "every" | "daily" | "weekdays" | "once" | "cron";

export type ScheduleFormState = {
  preset: SchedulePresetKind;
  everyAmount: number;
  everyUnit: "minutes" | "hours";
  time: string;
  onceLocal: string;
  cronExpr: string;
};

export type ModelsCatalog = {
  groups: SwitchModelGroup[];
  efforts?: Partial<Record<SwitchHarness, EffortLevel[]>>;
};

export type JobEditorPayload = {
  name: string;
  enabled: boolean;
  schedule: JobSchedule;
  action: JobAction;
};

export type JobHarnessOption = {
  id: string;
  label: string;
  available: boolean;
  note?: string;
  preserved?: boolean;
};

export type JobModelOption = {
  model: string;
  label: string;
  preserved?: boolean;
};

export type ChannelJobsPopoverProps = {
  channelName: string;
  jobs: ScheduledJob[];
  runningIds: string[];
  now?: number;
  anchorRect?: DOMRect | null;
  onRunNow: (job: ScheduledJob) => Promise<void> | void;
  onToggleEnabled: (job: ScheduledJob, next: boolean) => Promise<void> | void;
  onEdit: (job: ScheduledJob) => void;
  onDelete: (job: ScheduledJob) => Promise<void> | void;
  onNew: () => void;
  onClose: () => void;
};

export type JobEditorDialogProps = {
  channelName: string;
  initial?: ScheduledJob;
  kinds: Kind[];
  models: ModelsCatalog | null;
  onSave: (payload: JobEditorPayload) => Promise<void>;
  onClose: () => void;
};

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MAX_EVERY_MINUTES = 43_200;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/;
const MULTILINE_CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/;
const MODEL_ID_RE = /^[A-Za-z0-9._\[\]-]{1,60}$/;
const EXCLUDED_JOB_KINDS = new Set(["shell", "run", "codex-login", "kinds.json"]);
const BUILTIN_HARNESS_KINDS = new Set(["claude", "claude-glm", "codex", "antigravity"]);
const SUPPORTED_CUSTOM_PROMPT_HARNESSES = new Set<Harness>(["claude", "glm", "antigravity"]);
const CUSTOM_MODEL_VALUE = "__custom__";

const pad2 = (n: number) => String(n).padStart(2, "0");

const isKindAvailable = (k: Kind) => k.available && !(k.id === "codex" && k.note === "not signed in");

function formatLocalDateTime(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function defaultOnceLocal(now: number): string {
  const roundedNextHour = Math.ceil((now + 60 * 60_000) / 60_000) * 60_000;
  return formatLocalDateTime(roundedNextHour);
}

function parseLocalDateTime(raw: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(raw.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = m[6] !== undefined ? Number(m[6]) : 0;
  const d = new Date(year, month - 1, day, hour, minute, second, 0);
  if (
    d.getFullYear() !== year ||
    d.getMonth() !== month - 1 ||
    d.getDate() !== day ||
    d.getHours() !== hour ||
    d.getMinutes() !== minute ||
    d.getSeconds() !== second
  ) {
    return null;
  }
  const ms = d.getTime();
  return Number.isFinite(ms) ? ms : null;
}

function validateCronField(field: string, min: number, max: number, label: string): Set<number> | string {
  const out = new Set<number>();
  const parts = field.split(",");
  for (const part of parts) {
    if (!part) return `Invalid ${label} field in cron expression.`;
    const slashParts = part.split("/");
    if (slashParts.length > 2) return `Invalid ${label} field in cron expression.`;

    const base = slashParts[0];
    let step = 1;
    if (slashParts.length === 2) {
      const stepStr = slashParts[1];
      if (!/^\d+$/.test(stepStr)) return `Invalid step in cron ${label} field.`;
      step = Number(stepStr);
      if (!Number.isInteger(step) || step <= 0) return `Cron ${label} step must be greater than 0.`;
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
        return `Cron ${label} range must be within ${min}–${max}.`;
      }
    } else if (slashParts.length === 1 && /^\d+$/.test(base)) {
      start = Number(base);
      end = start;
      if (start < min || start > max) {
        return `Cron ${label} value must be between ${min} and ${max}.`;
      }
    } else {
      return `Invalid ${label} field in cron expression.`;
    }

    for (let v = start; v <= end; v += step) out.add(v);
  }
  return out.size ? out : `Invalid ${label} field in cron expression.`;
}

function maxDaysForMonth(month: number): number {
  if (month === 2) return 29;
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

function validateCronExpression(raw: string): { expr?: string; error?: string } {
  const expr = raw.trim().replace(/\s+/g, " ");
  if (!expr) {
    return { error: "Cron expression must have 5 fields (minute hour day-of-month month day-of-week)." };
  }
  const fields = expr.split(" ");
  if (fields.length !== 5) {
    return { error: "Cron expression must have 5 fields (minute hour day-of-month month day-of-week)." };
  }
  const [minField, hourField, domField, monField, dowField] = fields;
  const mins = validateCronField(minField, 0, 59, "minute");
  if (typeof mins === "string") return { error: mins };
  const hours = validateCronField(hourField, 0, 23, "hour");
  if (typeof hours === "string") return { error: hours };
  const dom = validateCronField(domField, 1, 31, "day-of-month");
  if (typeof dom === "string") return { error: dom };
  const months = validateCronField(monField, 1, 12, "month");
  if (typeof months === "string") return { error: months };
  const dow = validateCronField(dowField, 0, 7, "day-of-week");
  if (typeof dow === "string") return { error: dow };

  if (domField !== "*" && dowField === "*") {
    let anyMatch = false;
    for (const m of months) {
      const cap = maxDaysForMonth(m);
      for (const d of dom) {
        if (d <= cap) {
          anyMatch = true;
          break;
        }
      }
      if (anyMatch) break;
    }
    if (!anyMatch) {
      return { error: "That day of month does not occur in the selected month." };
    }
  }
  return { expr };
}

/** Converts an existing `JobSchedule` into preset form state, or returns clean defaults for a new job. */
export function scheduleToForm(schedule?: JobSchedule, now = Date.now()): ScheduleFormState {
  const base: ScheduleFormState = {
    preset: "every",
    everyAmount: 30,
    everyUnit: "minutes",
    time: "09:00",
    onceLocal: defaultOnceLocal(now),
    cronExpr: "0 9 * * *",
  };
  if (!schedule) return base;

  if (schedule.kind === "every") {
    if (schedule.minutes >= 60 && schedule.minutes % 60 === 0) {
      return { ...base, preset: "every", everyAmount: schedule.minutes / 60, everyUnit: "hours" };
    }
    return { ...base, preset: "every", everyAmount: schedule.minutes, everyUnit: "minutes" };
  }

  if (schedule.kind === "at") {
    return { ...base, preset: "once", onceLocal: formatLocalDateTime(schedule.at) };
  }

  const expr = schedule.expr.trim().replace(/\s+/g, " ");
  const parts = expr.split(" ");
  if (parts.length === 5) {
    const [minField, hourField, dom, mon, dow] = parts;
    const min = /^\d+$/.test(minField) ? Number(minField) : undefined;
    const hour = /^\d+$/.test(hourField) ? Number(hourField) : undefined;
    if (dom === "*" && mon === "*" && min !== undefined && min >= 0 && min <= 59 && hour !== undefined && hour >= 0 && hour <= 23) {
      const time = `${pad2(hour)}:${pad2(min)}`;
      if (dow === "*") return { ...base, preset: "daily", time, cronExpr: expr };
      if (dow === "1-5") return { ...base, preset: "weekdays", time, cronExpr: expr };
    }
  }
  return { ...base, preset: "cron", cronExpr: expr };
}

/** Validates schedule preset inputs and builds a `JobSchedule`, returning plain-English errors on invalid state. */
export function formToSchedule(form: ScheduleFormState, now = Date.now()): { schedule?: JobSchedule; error?: string } {
  switch (form.preset) {
    case "every": {
      if (!Number.isFinite(form.everyAmount) || !Number.isInteger(form.everyAmount) || form.everyAmount < 1) {
        return {
          error:
            form.everyUnit === "hours"
              ? "Interval must be a whole number of hours (at least 1)."
              : "Interval must be a whole number of minutes (at least 1).",
        };
      }
      const minutes = form.everyUnit === "hours" ? form.everyAmount * 60 : form.everyAmount;
      if (minutes > MAX_EVERY_MINUTES) {
        return {
          error:
            form.everyUnit === "hours"
              ? "Interval must be at most 720 hours (30 days)."
              : "Interval must be at most 43,200 minutes (30 days).",
        };
      }
      return { schedule: { kind: "every", minutes } };
    }
    case "daily":
    case "weekdays": {
      const m = /^(\d{1,2}):(\d{2})$/.exec(form.time.trim());
      if (!m) return { error: "Choose a valid time in HH:MM format." };
      const hour = Number(m[1]);
      const min = Number(m[2]);
      if (hour < 0 || hour > 23 || min < 0 || min > 59) {
        return { error: "Choose a valid time between 00:00 and 23:59." };
      }
      const dow = form.preset === "weekdays" ? "1-5" : "*";
      return { schedule: { kind: "cron", expr: `${min} ${hour} * * ${dow}` } };
    }
    case "once": {
      const at = parseLocalDateTime(form.onceLocal);
      if (at === null) {
        return { error: "Choose a valid date and time for a one-shot job." };
      }
      if (at <= now) {
        return { error: "One-shot date and time must be in the future." };
      }
      return { schedule: { kind: "at", at } };
    }
    case "cron": {
      const checked = validateCronExpression(form.cronExpr);
      if (checked.error || !checked.expr) return { error: checked.error };
      return { schedule: { kind: "cron", expr: checked.expr } };
    }
  }
}

/** Formats concise next-run status text for a scheduled job row. */
export function formatNextRun(nextRunAt: number | undefined, enabled: boolean, running: boolean, now: number): string {
  if (running) return "Running now";
  if (!enabled) return "Paused";
  if (nextRunAt === undefined || !Number.isFinite(nextRunAt)) return "Completed";

  const diffMs = nextRunAt - now;
  if (diffMs <= 0) return "Due now";
  if (diffMs < 60_000) return "Next in <1m";

  const totalMins = Math.floor(diffMs / 60_000);
  if (totalMins < 60) return `Next in ${totalMins}m`;

  const hours = Math.floor(totalMins / 60);
  const remMins = totalMins % 60;
  if (hours < 6) return remMins > 0 ? `Next in ${hours}h ${remMins}m` : `Next in ${hours}h`;

  const d = new Date(nextRunAt);
  const hm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  if (d.toDateString() === new Date(now).toDateString()) return `Next at ${hm}`;
  return `Next ${MONTHS[d.getMonth()]} ${d.getDate()} ${hm}`;
}

function defaultLabelForKind(id: string): string {
  if (id === "claude") return "Claude Code";
  if (id === "claude-glm") return "Claude Code on GLM";
  if (id === "codex") return "Codex";
  if (id === "antigravity") return "Antigravity";
  return id;
}

/** Builds selectable AI harnesses supported by `POST /schedules`, excluding non-AI kinds and preserving existing edits. */
export function buildJobHarnessOptions(
  kinds: Kind[],
  models: ModelsCatalog | null,
  preservedKind?: string,
): JobHarnessOption[] {
  const out: JobHarnessOption[] = [];
  const seen = new Set<string>();

  for (const k of kinds) {
    if (!k.id || EXCLUDED_JOB_KINDS.has(k.id) || seen.has(k.id)) continue;
    if (!BUILTIN_HARNESS_KINDS.has(k.id) && k.harness !== undefined && !SUPPORTED_CUSTOM_PROMPT_HARNESSES.has(k.harness)) {
      continue;
    }
    seen.add(k.id);
    out.push({
      id: k.id,
      label: k.label || defaultLabelForKind(k.id),
      available: isKindAvailable(k),
      ...(k.note ? { note: k.note } : {}),
    });
  }

  for (const g of models?.groups ?? []) {
    for (const opt of g.options) {
      if (!opt.kind || EXCLUDED_JOB_KINDS.has(opt.kind) || seen.has(opt.kind)) continue;
      seen.add(opt.kind);
      out.push({
        id: opt.kind,
        label: defaultLabelForKind(opt.kind),
        available: true,
      });
    }
  }

  if (out.length === 0) {
    out.push({ id: "claude", label: "Claude Code", available: true });
    seen.add("claude");
  }

  const trimmedPreserved = preservedKind?.trim();
  if (trimmedPreserved && !EXCLUDED_JOB_KINDS.has(trimmedPreserved) && !seen.has(trimmedPreserved)) {
    out.push({
      id: trimmedPreserved,
      label: `${trimmedPreserved} (not in catalog)`,
      available: true,
      preserved: true,
    });
  }

  return out;
}

function defaultHarnessKind(options: JobHarnessOption[]): string {
  const claude = options.find((o) => o.id === "claude" && o.available);
  if (claude) return claude.id;
  const firstAvail = options.find((o) => o.available);
  if (firstAvail) return firstAvail.id;
  return options[0]?.id ?? "claude";
}

/** Builds model choices for one `harnessKind`, preserving a saved model when absent from the current catalog. */
export function buildJobModelOptions(
  harnessKind: string,
  models: ModelsCatalog | null,
  preservedKind?: string,
  preservedModel?: string,
): JobModelOption[] {
  const out: JobModelOption[] = [];
  const seen = new Set<string>();

  for (const g of models?.groups ?? []) {
    for (const opt of g.options) {
      if (opt.kind !== harnessKind) continue;
      const model = opt.model?.trim();
      if (!model || seen.has(model)) continue;
      seen.add(model);
      out.push({ model, label: opt.label || model });
    }
  }

  const saved = preservedModel?.trim();
  if (saved && preservedKind === harnessKind && !seen.has(saved)) {
    out.push({ model: saved, label: `${saved} (saved)`, preserved: true });
  }

  return out;
}

function inferredBuiltinHarness(model: string): string | null {
  if (/^(?:fable|opus|sonnet|haiku)(?:\[1m\])?$/i.test(model) || /^claude-/i.test(model)) return "claude";
  if (/^glm-/i.test(model)) return "claude-glm";
  if (/^gemini-/i.test(model)) return "antigravity";
  if (/^(?:gpt-|codex-|o1(?:$|[-_])|o3(?:$|[-_])|o4(?:$|[-_]))/i.test(model)) return "codex";
  return null;
}

/** True when `model` is empty or compatible with `harnessKind` (matching catalog options, preserved edit state, or harness family). */
export function isModelCompatibleWithKind(
  harnessKind: string,
  model: string,
  models: ModelsCatalog | null,
  preserved?: { harnessKind: string; model?: string },
): boolean {
  const m = model.trim();
  if (!m) return true;
  if (!MODEL_ID_RE.test(m) || m.startsWith("-")) return false;

  const lower = m.toLowerCase();
  let listedForChosen = false;
  let listedElsewhere = false;
  for (const g of models?.groups ?? []) {
    for (const opt of g.options) {
      const optModel = opt.model?.trim();
      if (!optModel || optModel.toLowerCase() !== lower) continue;
      if (opt.kind === harnessKind) listedForChosen = true;
      else listedElsewhere = true;
    }
  }
  if (listedForChosen) return true;
  if (preserved && preserved.harnessKind === harnessKind && preserved.model?.trim() === m) return true;
  if (listedElsewhere) return false;

  if (BUILTIN_HARNESS_KINDS.has(harnessKind)) {
    const inferred = inferredBuiltinHarness(m);
    if (inferred !== null && inferred !== harnessKind) return false;
  }

  return true;
}

/** Resolves a valid, kind-compatible `model` string or drops/rejects incompatible models cleanly. */
export function resolvePromptModel(
  harnessKind: string,
  rawModel: string,
  models: ModelsCatalog | null,
  preserved?: { harnessKind: string; model?: string },
  opts?: { strictCustomError?: boolean },
): { model?: string; error?: string } {
  const m = rawModel.trim();
  if (!m) return { model: undefined };
  if (!MODEL_ID_RE.test(m) || m.startsWith("-")) {
    return {
      error: "Model ID may only contain letters, digits, ., _, -, [, ] and cannot start with '-'.",
    };
  }
  if (!isModelCompatibleWithKind(harnessKind, m, models, preserved)) {
    if (opts?.strictCustomError) {
      return { error: `Model "${m}" does not match the selected harness (${harnessKind}).` };
    }
    return { model: undefined };
  }
  return { model: m };
}

export type JobEditorDraftInput = {
  name: string;
  enabled: boolean;
  scheduleForm: ScheduleFormState;
  actionKind: "prompt" | "shell";
  harnessKind: string;
  model: string;
  customModel: string;
  useCustomModel: boolean;
  prompt: string;
  permission: "readonly" | "worker";
  mode: "fresh" | "reuse";
  command: string;
  models: ModelsCatalog | null;
  initial?: ScheduledJob;
};

function resolveEditorSchedule(
  scheduleForm: ScheduleFormState,
  enabled: boolean,
  initial: ScheduledJob | undefined,
  now: number,
): { schedule?: JobSchedule; error?: string } {
  if (
    initial?.schedule.kind === "at" &&
    scheduleForm.preset === "once" &&
    scheduleForm.onceLocal === formatLocalDateTime(initial.schedule.at) &&
    (!enabled || initial.schedule.at > now)
  ) {
    return { schedule: initial.schedule };
  }
  return formToSchedule(scheduleForm, now);
}

/** Validates all `JobEditorDialog` fields and builds the clean `POST`/`PATCH /schedules` payload. */
export function validateAndBuildJobPayload(
  input: JobEditorDraftInput,
  now = Date.now(),
): { payload?: JobEditorPayload; error?: string } {
  if (CONTROL_CHARS_RE.test(input.name)) {
    return { error: "Job name contains invalid control characters." };
  }
  const name = input.name.trim();
  if (!name || name.length > 80) {
    return { error: "Job name must be 1 to 80 characters." };
  }

  const sched = resolveEditorSchedule(input.scheduleForm, input.enabled, input.initial, now);
  if (sched.error || !sched.schedule) {
    return { error: sched.error ?? "Invalid schedule." };
  }

  if (input.actionKind === "shell") {
    const normalized = input.command.replace(/\r\n?/g, "\n");
    if (MULTILINE_CONTROL_CHARS_RE.test(normalized)) {
      return { error: "Shell command contains invalid control characters." };
    }
    const command = normalized.trim();
    if (!command || command.length > 4000) {
      return { error: "Shell command must be 1 to 4,000 characters." };
    }
    return {
      payload: {
        name,
        enabled: input.enabled,
        schedule: sched.schedule,
        action: { kind: "shell", command },
      },
    };
  }

  const harnessKind = input.harnessKind.trim();
  if (!harnessKind || EXCLUDED_JOB_KINDS.has(harnessKind)) {
    return { error: "Choose an AI harness." };
  }

  const normalizedPrompt = input.prompt.replace(/\r\n?/g, "\n");
  if (MULTILINE_CONTROL_CHARS_RE.test(normalizedPrompt)) {
    return { error: "Prompt contains invalid control characters." };
  }
  const prompt = normalizedPrompt.trim();
  if (!prompt || prompt.length > 16_000) {
    return { error: "Prompt must be 1 to 16,000 characters." };
  }

  const initialPrompt = input.initial?.action.kind === "prompt" ? input.initial.action : undefined;
  const rawModel = input.useCustomModel ? input.customModel : input.model;
  let modelResult: { model?: string; error?: string };
  if (input.useCustomModel) {
    modelResult = resolvePromptModel(harnessKind, rawModel, input.models, initialPrompt, {
      strictCustomError: true,
    });
  } else {
    const allowedCatalogModels = buildJobModelOptions(
      harnessKind,
      input.models,
      initialPrompt?.harnessKind,
      initialPrompt?.model,
    );
    const trimmed = rawModel.trim();
    if (!trimmed) {
      modelResult = { model: undefined };
    } else if (allowedCatalogModels.some((o) => o.model === trimmed)) {
      modelResult = resolvePromptModel(harnessKind, trimmed, input.models, initialPrompt);
    } else {
      modelResult = { model: undefined };
    }
  }
  if (modelResult.error) {
    return { error: modelResult.error };
  }

  const preservedEffort =
    initialPrompt &&
    initialPrompt.harnessKind === harnessKind &&
    harnessKind !== "claude-glm" &&
    initialPrompt.effort
      ? initialPrompt.effort
      : undefined;

  return {
    payload: {
      name,
      enabled: input.enabled,
      schedule: sched.schedule,
      action: {
        kind: "prompt",
        prompt,
        harnessKind,
        ...(modelResult.model !== undefined ? { model: modelResult.model } : {}),
        ...(preservedEffort !== undefined ? { effort: preservedEffort } : {}),
        mode: input.mode,
        permission: input.permission,
      },
    },
  };
}

function statusDotLabel(dotState: "running" | "ok" | "attention" | "error" | "idle"): string {
  switch (dotState) {
    case "running":
      return "Running";
    case "ok":
      return "Last run OK";
    case "attention":
      return "Needs look";
    case "error":
      return "Last run failed";
    case "idle":
      return "Not run yet";
  }
}

/** Channel top-bar popover listing scheduled jobs for one channel with inline Run, Pause/Resume, Edit, Delete, and New controls. */
export function ChannelJobsPopover(props: ChannelJobsPopoverProps) {
  const now = props.now ?? Date.now();
  const runningSet = useMemo(() => new Set(props.runningIds), [props.runningIds]);

  const [error, setError] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [pendingRunIds, setPendingRunIds] = useState<string[]>([]);
  const [togglingIds, setTogglingIds] = useState<string[]>([]);
  const [deletingIds, setDeletingIds] = useState<string[]>([]);

  const mountedRef = useRef(true);
  const confirmBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (confirmDeleteId && !props.jobs.some((j) => j.id === confirmDeleteId)) {
      setConfirmDeleteId(null);
    }
  }, [confirmDeleteId, props.jobs]);

  useEffect(() => {
    if (!confirmDeleteId) return;
    const onPointerDown = (e: PointerEvent) => {
      if (confirmBtnRef.current?.contains(e.target as Node)) return;
      setConfirmDeleteId(null);
    };
    window.addEventListener("pointerdown", onPointerDown, true);
    return () => window.removeEventListener("pointerdown", onPointerDown, true);
  }, [confirmDeleteId]);

  const runAction = async (
    id: string,
    setBusy: (fn: (prev: string[]) => string[]) => void,
    fn: () => Promise<void> | void,
  ) => {
    setError(null);
    setBusy((prev) => (prev.includes(id) ? prev : [...prev, id]));
    try {
      await Promise.resolve(fn());
    } catch (e) {
      if (mountedRef.current) setError(errorText(e));
    } finally {
      if (mountedRef.current) setBusy((prev) => prev.filter((x) => x !== id));
    }
  };

  const handleToggle = (job: ScheduledJob) => {
    if (!job.enabled && job.schedule.kind === "at" && job.schedule.at <= now) return;
    setConfirmDeleteId(null);
    return runAction(job.id, setTogglingIds, () => props.onToggleEnabled(job, !job.enabled));
  };

  const handleRunNow = (job: ScheduledJob) => {
    setConfirmDeleteId(null);
    return runAction(job.id, setPendingRunIds, () => props.onRunNow(job));
  };

  const handleEdit = (job: ScheduledJob) => {
    setConfirmDeleteId(null);
    props.onEdit(job);
  };

  const handleNew = () => {
    setConfirmDeleteId(null);
    props.onNew();
  };

  const handleDeleteClick = (job: ScheduledJob) => {
    if (confirmDeleteId !== job.id) {
      setConfirmDeleteId(job.id);
      return;
    }
    setConfirmDeleteId(null);
    return runAction(job.id, setDeletingIds, () => props.onDelete(job));
  };

  return (
    <PopoverShell
      label={`Scheduled jobs in #${props.channelName}`}
      anchorRect={props.anchorRect}
      onClose={props.onClose}
      className="ch-jobs-pop"
      width={400}
    >
      <div className="ch-pop-head ch-jobs-head">
        <span className="ch-jobs-head-title">Scheduled jobs in #{props.channelName}</span>
        <button type="button" className="ch-pop-action ch-jobs-new" onClick={handleNew}>
          <Icon name="plus" />New job
        </button>
      </div>

      {error && (
        <div className="ch-jobs-error" role="alert">
          <span className="ch-jobs-error-msg">{error}</span>
          <button
            type="button"
            className="ch-pop-action"
            aria-label="Dismiss error"
            onClick={() => setError(null)}
          >
            <Icon name="close" />
          </button>
        </div>
      )}

      {props.jobs.length === 0 ? (
        <div className="ch-pop-empty ch-jobs-empty">
          <div>No scheduled jobs in #{props.channelName} yet.</div>
          <button type="button" className="ch-pop-action ch-jobs-create" onClick={handleNew}>
            <Icon name="plus" />Create a scheduled job
          </button>
        </div>
      ) : (
        <div className="ch-jobs-list">
          {props.jobs.map((job) => {
            const isRunning = runningSet.has(job.id) || pendingRunIds.includes(job.id);
            const isToggling = togglingIds.includes(job.id);
            const isDeleting = deletingIds.includes(job.id);
            const isConfirming = confirmDeleteId === job.id;
            const dotState = isRunning
              ? "running"
              : job.lastStatus === "running"
                ? "idle"
                : (job.lastStatus ?? "idle");
            const dotLabel = statusDotLabel(dotState);
            const kindBadge = job.action.kind === "prompt" ? "AI" : "Shell";
            const actionTip =
              job.action.kind === "prompt"
                ? `${job.action.harnessKind}${job.action.model ? ` · ${job.action.model}` : ""}`
                : job.action.command;
            const scheduleText = formatScheduleSummary(job.schedule, now);
            const nextText = formatNextRun(job.nextRunAt, job.enabled, isRunning, now);
            const isExpiredOneShot = !job.enabled && job.schedule.kind === "at" && job.schedule.at <= now;

            return (
              <div key={job.id} className={`ch-job-row${job.enabled ? "" : " paused"}`}>
                <div className="ch-job-top">
                  <span className={`ch-job-dot ${dotState}`} title={dotLabel} aria-label={dotLabel} />
                  <span className="ch-job-name" title={job.name}>
                    {job.name}
                  </span>
                  <span className="ch-job-kind" title={actionTip}>
                    {kindBadge}
                  </span>
                </div>
                <div className="ch-job-meta">
                  <span>{scheduleText}</span>
                  <span aria-hidden="true">·</span>
                  <span
                    className={
                      dotState === "attention"
                        ? "ch-job-next attention"
                        : dotState === "error"
                          ? "ch-job-next error"
                          : "ch-job-next"
                    }
                  >
                    {nextText}
                  </span>
                </div>
                <div className="ch-job-controls">
                  <button
                    type="button"
                    className="ch-pop-action"
                    disabled={isToggling || isDeleting || isExpiredOneShot}
                    title={isExpiredOneShot ? "Edit schedule time to run again" : undefined}
                    aria-label={`${job.enabled ? "Pause" : "Resume"} ${job.name}`}
                    onClick={() => void handleToggle(job)}
                  >
                    {job.enabled ? "Pause" : "Resume"}
                  </button>
                  <button
                    type="button"
                    className="ch-pop-action"
                    disabled={isRunning || isDeleting}
                    aria-label={isRunning ? `${job.name} is running` : `Run ${job.name} now`}
                    onClick={() => void handleRunNow(job)}
                  >
                    {isRunning ? "Running…" : "Run now"}
                  </button>
                  <button
                    type="button"
                    className="ch-pop-action"
                    disabled={isDeleting}
                    aria-label={`Edit ${job.name}`}
                    onClick={() => handleEdit(job)}
                  >
                    Edit
                  </button>
                  <button
                    ref={isConfirming ? confirmBtnRef : undefined}
                    type="button"
                    className={`ch-pop-action danger${isConfirming ? " confirming" : ""}`}
                    disabled={isDeleting}
                    aria-label={isConfirming ? `Confirm delete ${job.name}` : `Delete ${job.name}`}
                    onClick={() => void handleDeleteClick(job)}
                  >
                    {isDeleting ? "Deleting…" : isConfirming ? "Confirm?" : "Delete"}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </PopoverShell>
  );
}

const PRESET_TABS: { id: SchedulePresetKind; label: string }[] = [
  { id: "every", label: "Every" },
  { id: "daily", label: "Daily" },
  { id: "weekdays", label: "Weekdays" },
  { id: "once", label: "One-shot" },
  { id: "cron", label: "Custom cron" },
];

/** Modal dialog for creating or editing a channel scheduled job with preset schedules, safety profile, and thread history toggles. */
export function JobEditorDialog(props: JobEditorDialogProps) {
  const initialPrompt = props.initial?.action.kind === "prompt" ? props.initial.action : undefined;
  const initialShell = props.initial?.action.kind === "shell" ? props.initial.action : undefined;
  const title = props.initial ? "Edit scheduled job" : "New scheduled job";

  const harnessOptions = useMemo(
    () => buildJobHarnessOptions(props.kinds, props.models, initialPrompt?.harnessKind),
    [props.kinds, props.models, initialPrompt?.harnessKind],
  );

  const [name, setName] = useState(() => props.initial?.name ?? "");
  const [enabled, setEnabled] = useState(() => props.initial?.enabled ?? true);
  const [scheduleForm, setScheduleForm] = useState<ScheduleFormState>(() =>
    scheduleToForm(props.initial?.schedule),
  );
  const [actionKind, setActionKind] = useState<"prompt" | "shell">(() =>
    initialShell ? "shell" : "prompt",
  );
  const [harnessKind, setHarnessKind] = useState<string>(
    () => initialPrompt?.harnessKind ?? defaultHarnessKind(harnessOptions),
  );
  const [model, setModel] = useState<string>(() => initialPrompt?.model ?? "");
  const [useCustomModel, setUseCustomModel] = useState(false);
  const [customModel, setCustomModel] = useState("");
  const [promptText, setPromptText] = useState<string>(() => initialPrompt?.prompt ?? "");
  const [permission, setPermission] = useState<"readonly" | "worker">(
    () => initialPrompt?.permission ?? "readonly",
  );
  const [mode, setMode] = useState<"fresh" | "reuse">(() => initialPrompt?.mode ?? "fresh");
  const [command, setCommand] = useState<string>(() => initialShell?.command ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const modelOptions = useMemo(
    () => buildJobModelOptions(harnessKind, props.models, initialPrompt?.harnessKind, initialPrompt?.model),
    [harnessKind, props.models, initialPrompt?.harnessKind, initialPrompt?.model],
  );

  const previewNow = useMemo(() => Date.now(), [scheduleForm, enabled]);
  const schedulePreview = useMemo(
    () => resolveEditorSchedule(scheduleForm, enabled, props.initial, previewNow),
    [scheduleForm, enabled, props.initial, previewNow],
  );

  const handleKindChange = (nextKind: string) => {
    if (nextKind === harnessKind) return;
    setHarnessKind(nextKind);
    const activeModel = (useCustomModel ? customModel : model).trim();
    const targetOptions = buildJobModelOptions(
      nextKind,
      props.models,
      initialPrompt?.harnessKind,
      initialPrompt?.model,
    );
    if (!activeModel || !targetOptions.some((o) => o.model === activeModel)) {
      setModel("");
      setUseCustomModel(false);
      setCustomModel("");
    }
  };

  const handleModelSelect = (value: string) => {
    if (value === CUSTOM_MODEL_VALUE) {
      setUseCustomModel(true);
      setModel("");
    } else {
      setUseCustomModel(false);
      setModel(value);
      setCustomModel("");
    }
  };

  const handleSubmit = async () => {
    if (saving) return;
    const result = validateAndBuildJobPayload({
      name,
      enabled,
      scheduleForm,
      actionKind,
      harnessKind,
      model,
      customModel,
      useCustomModel,
      prompt: promptText,
      permission,
      mode,
      command,
      models: props.models,
      initial: props.initial,
    });
    if (result.error || !result.payload) {
      setError(result.error ?? "Please check the fields above.");
      return;
    }

    setSaving(true);
    setError("");
    try {
      await props.onSave(result.payload);
      if (mountedRef.current) props.onClose();
    } catch (e) {
      if (mountedRef.current) setError(errorText(e));
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  return (
    <Dialog className="ch-job-dialog" ariaLabel={title} onClose={() => { if (!saving) props.onClose(); }}>
      <form
        className="ch-job-editor"
        aria-label={title}
        onSubmit={(e) => {
          e.preventDefault();
          void handleSubmit();
        }}
      >
        <div className="ch-job-editor-head">
          <h2>{title}</h2>
          <span className="ch-job-channel">in #{props.channelName}</span>
          <DialogClose label="Close job editor" onClose={() => { if (!saving) props.onClose(); }} />
        </div>

        <label className="ch-job-field">
          <span className="ch-job-label">Name</span>
          <input
            type="text"
            autoFocus
            maxLength={80}
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Nightly test check"
            readOnly={saving}
          />
        </label>

        <div className="ch-job-field">
          <span className="ch-job-label">Schedule</span>
          <div className="ch-job-seg" role="tablist" aria-label="Schedule preset">
            {PRESET_TABS.map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={scheduleForm.preset === tab.id}
                disabled={saving}
                onClick={() => setScheduleForm((prev) => ({ ...prev, preset: tab.id }))}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {scheduleForm.preset === "every" && (
            <div className="ch-job-inline">
              <input
                type="number"
                aria-label="Interval amount"
                min={1}
                max={scheduleForm.everyUnit === "hours" ? 720 : MAX_EVERY_MINUTES}
                step={1}
                value={Number.isFinite(scheduleForm.everyAmount) ? scheduleForm.everyAmount : ""}
                onChange={(e) => {
                  const v = e.target.value === "" ? NaN : Number(e.target.value);
                  setScheduleForm((prev) => ({ ...prev, everyAmount: v }));
                }}
                readOnly={saving}
              />
              <select
                aria-label="Interval unit"
                value={scheduleForm.everyUnit}
                disabled={saving}
                onChange={(e) =>
                  setScheduleForm((prev) => ({
                    ...prev,
                    everyUnit: e.target.value === "hours" ? "hours" : "minutes",
                  }))
                }
              >
                <option value="minutes">minutes</option>
                <option value="hours">hours</option>
              </select>
            </div>
          )}

          {(scheduleForm.preset === "daily" || scheduleForm.preset === "weekdays") && (
            <div className="ch-job-inline">
              <input
                type="time"
                aria-label="Run time"
                value={scheduleForm.time}
                onChange={(e) => setScheduleForm((prev) => ({ ...prev, time: e.target.value }))}
                readOnly={saving}
              />
              <span className="ch-job-hint">Server local time</span>
            </div>
          )}

          {scheduleForm.preset === "once" && (
            <div className="ch-job-inline">
              <input
                type="datetime-local"
                aria-label="Run date and time"
                value={scheduleForm.onceLocal}
                onChange={(e) => setScheduleForm((prev) => ({ ...prev, onceLocal: e.target.value }))}
                readOnly={saving}
              />
              <span className="ch-job-hint">Runs once, then pauses</span>
            </div>
          )}

          {scheduleForm.preset === "cron" && (
            <>
              <input
                type="text"
                className="ch-job-mono"
                aria-label="Cron expression"
                value={scheduleForm.cronExpr}
                onChange={(e) => setScheduleForm((prev) => ({ ...prev, cronExpr: e.target.value }))}
                placeholder="0 9 * * *"
                spellCheck={false}
                autoCapitalize="off"
                readOnly={saving}
              />
              <span className="ch-job-hint">5 fields: minute hour day-of-month month day-of-week (local time)</span>
            </>
          )}

          <div className={`ch-job-preview${schedulePreview.schedule ? "" : " invalid"}`}>
            {schedulePreview.schedule
              ? `Preview: ${formatScheduleSummary(schedulePreview.schedule, previewNow)}`
              : schedulePreview.error}
          </div>
        </div>

        <div className="ch-job-field">
          <span className="ch-job-label">What to run</span>
          <div className="ch-job-seg" role="tablist" aria-label="Action type">
            <button
              type="button"
              role="tab"
              aria-selected={actionKind === "prompt"}
              disabled={saving}
              onClick={() => setActionKind("prompt")}
            >
              AI prompt
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={actionKind === "shell"}
              disabled={saving}
              onClick={() => setActionKind("shell")}
            >
              Shell command
            </button>
          </div>
        </div>

        {actionKind === "prompt" ? (
          <>
            <div className="ch-job-row-2">
              <label className="ch-job-field">
                <span className="ch-job-label">Harness</span>
                <select
                  aria-label="AI harness"
                  value={harnessKind}
                  disabled={saving}
                  onChange={(e) => handleKindChange(e.target.value)}
                >
                  {harnessOptions.map((opt) => (
                    <option
                      key={opt.id}
                      value={opt.id}
                      disabled={!opt.available && opt.id !== initialPrompt?.harnessKind}
                    >
                      {opt.available
                        ? opt.label
                        : `${opt.label} (${opt.note || "unavailable"})`}
                    </option>
                  ))}
                </select>
              </label>

              <label className="ch-job-field">
                <span className="ch-job-label">Model</span>
                <select
                  aria-label="AI model"
                  value={useCustomModel ? CUSTOM_MODEL_VALUE : model}
                  disabled={saving}
                  onChange={(e) => handleModelSelect(e.target.value)}
                >
                  <option value="">Default</option>
                  {modelOptions.map((opt) => (
                    <option key={opt.model} value={opt.model}>
                      {opt.label}
                    </option>
                  ))}
                  <option value={CUSTOM_MODEL_VALUE}>Custom model…</option>
                </select>
              </label>
            </div>

            {useCustomModel && (
              <label className="ch-job-field">
                <span className="ch-job-label">Custom model ID</span>
                <input
                  type="text"
                  className="ch-job-mono"
                  aria-label="Custom model ID"
                  value={customModel}
                  onChange={(e) => setCustomModel(e.target.value)}
                  placeholder="e.g. claude-sonnet-4-6"
                  spellCheck={false}
                  autoCapitalize="off"
                  readOnly={saving}
                />
              </label>
            )}

            <label className="ch-job-field">
              <span className="ch-job-label">Prompt</span>
              <textarea
                aria-label="Prompt"
                rows={4}
                value={promptText}
                onChange={(e) => setPromptText(e.target.value)}
                placeholder="Inspect failing tests or review changes since the last run…"
                readOnly={saving}
              />
            </label>

            <div className="ch-job-field">
              <span className="ch-job-label">Safety</span>
              <div className="ch-job-seg" role="tablist" aria-label="Safety profile">
                <button
                  type="button"
                  role="tab"
                  aria-selected={permission === "readonly"}
                  disabled={saving}
                  onClick={() => setPermission("readonly")}
                >
                  Read-only
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={permission === "worker"}
                  disabled={saving}
                  onClick={() => setPermission("worker")}
                >
                  Allow edits
                </button>
              </div>
              <span className="ch-job-hint">
                {permission === "readonly"
                  ? "Inspects files and reports back without modifying code"
                  : "Runs unattended with safe guardrails — blocks git push, PR merges, and secrets"}
              </span>
            </div>

            <div className="ch-job-field">
              <span className="ch-job-label">Thread history</span>
              <div className="ch-job-seg" role="tablist" aria-label="Thread history">
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "fresh"}
                  disabled={saving}
                  onClick={() => setMode("fresh")}
                >
                  Fresh run each time
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={mode === "reuse"}
                  disabled={saving}
                  onClick={() => setMode("reuse")}
                >
                  Reuse one thread
                </button>
              </div>
            </div>
          </>
        ) : (
          <label className="ch-job-field">
            <span className="ch-job-label">Command</span>
            <textarea
              className="ch-job-mono"
              aria-label="Shell command"
              rows={3}
              value={command}
              onChange={(e) => setCommand(e.target.value)}
              placeholder="bun test"
              spellCheck={false}
              autoCapitalize="off"
              readOnly={saving}
            />
          </label>
        )}

        {error && (
          <p className="dialog-error" role="alert">
            {error}
          </p>
        )}

        <div className="dialog-actions">
          <label className="ch-job-check">
            <input
              type="checkbox"
              checked={enabled}
              disabled={saving}
              onChange={(e) => setEnabled(e.target.checked)}
            />
            <span>Enabled</span>
          </label>
          <button type="button" disabled={saving} onClick={props.onClose}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={saving}>
            {saving ? "Saving…" : props.initial ? "Save changes" : "Create job"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
