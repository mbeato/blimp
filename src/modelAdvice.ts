// A read-only answer for the requesting picker. Never send the policy, account
// identifiers, CLI output, usage numbers or free-form evaluation text.
import { createHmac, randomBytes } from "node:crypto";
import { privateWorker, type ProviderKind, type WorkflowTurn } from "./workflowProvider";
import type { SpecProvider } from "./specRuns";
import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readRecord, readState } from "./accounts/store";
import { codexAuthFile, codexModels } from "./codex";
import { installed } from "./kinds";
import { CLAUDE_AGY_EFFORTS, isValidEffort, isValidModelId, listSwitchModels } from "./models";
import { blimpDir, loginShell } from "./sessions";
import { openUsage } from "./usage/db";
import { modelKey } from "./usage/prices";
import { codexAccount } from "./usage/scan";
import { readLimits } from "./usage/statusline";
import type { Limits } from "./usage/summary";

const jobs = ["plan", "build", "build-critical", "optimize", "review", "review-critical", "diagnose"];
type Slot = { kind: string; model: string; effort?: string };
type Route = { primary?: Slot; backup?: Slot; escalate?: Slot; pair?: Slot[]; evidence: string };
type Policy = {
  version: number;
  routes: Record<string, Route>;
  rules?: { minWeeklyFloorPct?: number };
  avoid?: { model: string; jobs: string[] }[];
};
type Candidate = { account?: string; kind: string; model: string; selector: string; label: string; left?: number; efforts?: readonly string[] };
type Answer = { choices: { kind: string; model: string; label: string }[]; reason: string };
const unavailable = (reason: string): Answer => ({ choices: [], reason: reason + " Choose manually." });

// Same bounded, optional policy as the original coordinator experiment.
export function readRoute(file = join(blimpDir(), "model-routing.json")): unknown {
  try {
    const fd = openSync(file, "r");
    try {
      const buf = Buffer.alloc(16 * 1024 + 1);
      const n = readSync(fd, buf);
      if (n < buf.length) return JSON.parse(buf.toString("utf8", 0, n));
    } finally { closeSync(fd); }
  } catch {}
}

export function remaining(l: Limits | undefined, now: number) {
  const week = l?.sevenDay;
  if (!l || !week || !Number.isFinite(l.at) || now < l.at || now - l.at > 3_600_000 ||
      !Number.isFinite(week.resetsAt) || week.resetsAt <= now ||
      !Number.isFinite(week.used) || week.used < 0 || week.used > 100 ||
      (l.fiveHour && l.fiveHour.resetsAt > now && l.fiveHour.used >= 100)) return;
  return 100 - week.used;
}

// v1 has prose evidence. Recognize explicit ties and named timings only.
// Do not derive a score or a victory margin from the order of the slots.
const shortName = (c: Candidate) => c.kind === "claude"
  ? c.selector.replace(/^claude-/, "").split("-")[0]
  : c.selector.split("-").at(-1);
function seconds(text: string, c: Candidate) {
  const name = shortName(c);
  for (const [, label, minutes, seconds] of text.matchAll(/(\w+) \((\d+)m(\d+)s\b/gi))
    if (label.toLowerCase() === name) return Number(minutes) * 60 + Number(seconds);
}

function routeFor(raw: unknown, job: string) {
  const policy = raw as Policy | undefined;
  if (policy?.version !== 1 || !jobs.includes(job)) return;
  const route = policy.routes?.[job];
  const floor = policy.rules?.minWeeklyFloorPct ?? 20;
  const avoid = policy.avoid ?? [];
  if (typeof route?.evidence !== "string" || !route.evidence.trim() || !Number.isFinite(floor) ||
      !Array.isArray(avoid) || avoid.some(a => !isValidModelId(a?.model) || !Array.isArray(a.jobs))) return;
  const pair = job === "review-critical";
  const slots = pair ? route.pair : [route.primary, route.backup ?? route.escalate].filter(s => s !== undefined);
  if (!Array.isArray(slots) || (pair ? slots.length !== 2 : !route.primary) ||
      slots.some(s => !isValidModelId(s?.model) || typeof s.kind !== "string" ||
        (s.effort !== undefined && !isValidEffort(s.effort)))) return;
  return { slots, pair, evidence: route.evidence, floor: Math.max(20, floor), avoid };
}

export function advise(raw: unknown, job: string, writer: string, available: Candidate[]): Answer {
  const route = routeFor(raw, job);
  if (!route) return unavailable("No local evaluation for this job.");
  const { slots, pair, evidence, floor, avoid } = route;
  const review = pair || job === "review";
  if (review && !["human", "codex", "opus", "fable", "sonnet", "haiku", "antigravity", "claude"].includes(writer))
    return unavailable("Identify the writer for an independent review.");

  let missingLimit = false;
  const picks: Candidate[] = [];
  for (const slot of slots) {
    const c = available.find(c => c.model === slot.model && c.kind === slot.kind);
    if (!c || picks.includes(c) ||
        (slot.effort && c.efforts && !c.efforts.includes(slot.effort)) ||
        (review && (writer === shortName(c) || writer === c.kind)) ||
        avoid.some(a => a.model === c.model && a.jobs.includes(job))) continue;
    if (c.left === undefined) missingLimit = true;
    else if (c.left > floor && c.left <= 100) picks.push(c);
  }
  if (missingLimit && (!picks.length || pair)) return unavailable("No recent weekly limit for this account.");
  if (pair && picks.length !== 2) return unavailable("Two independent reviewers aren’t available.");
  if (!picks.length) return unavailable("No tested version here meets the access and weekly reserve checks.");
  let reason = "Local evaluations favor this model for this job.";
  if (pair) reason = "Local evaluations recommend two independent reviews.";
  else if (/\btie(?:d)?\b|\ball models \d+\/\d+/i.test(evidence)) {
    reason = "Tie in local tests.";
    if (picks.length === 2) {
      const [a, b] = picks;
      const speed = (seconds(evidence, a) ?? NaN) - (seconds(evidence, b) ?? NaN);
      if (b.left! > a.left! || (a.left === b.left && speed > 0)) picks.reverse();
      if (a.left !== b.left) reason += " More weekly headroom.";
      else if (speed) reason += " Faster at equal headroom.";
    }
  } else if (picks[0].model !== slots[0].model) reason = "Tested fallback. The first choice isn’t eligible here.";
  else {
    const [name, ...rest] = evidence.toLowerCase().split(/\s+/);
    const claim = rest.join(" ");
    if (name === shortName(picks[0])) {
      if (/^fastest\b/.test(claim)) reason = "It was fastest in local tests.";
      else if (/^(#1 blind|blind avg rank)\b/.test(claim)) reason = "Local blind evaluations favor it.";
      else if (/^only model to land working speedups\b/.test(claim)) reason = "It delivered measured speedups in local tests.";
      else if (/highest raw bug recall/.test(claim)) reason = "It caught the most bugs in local reviews.";
    }
  }
  return { choices: picks.map(c => ({ kind: c.kind, model: c.selector, label: c.label })), reason };
}

// Status commands only. A CLI on PATH or an auth file alone is not a login.
async function status(command: string) {
  const p = Bun.spawn([loginShell(), "-l", "-i", "-c", "exec " + command], {
    cwd: homedir(), stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 8000,
  });
  const text = await new Response(p.stdout).text();
  if (await p.exited === 0) return text;
}

async function account(kind: "claude" | "codex") {
  if (kind === "claude") {
    const login = JSON.parse(await status("claude auth status --json") ?? "null");
    const rec = readRecord();
    const state = readState();
    if (!rec?.id || !rec.email || login?.loggedIn !== true || login.error || login.authMethod !== "claude.ai" ||
        login.email !== rec.email || ((state.active || state.order.length) && state.active !== rec.id)) return;
    const limits = readLimits()[state.active ?? "one"];
    return { id: rec.id, limits: state.active || limits?.account === rec.id ? limits : undefined };
  }
  if (await status("codex login status") === undefined) return;
  const auth = JSON.parse(readFileSync(codexAuthFile(), "utf8"));
  const id = auth.tokens?.account_id;
  if (auth.auth_mode !== "chatgpt" || auth.OPENAI_API_KEY || typeof id !== "string" || !id.trim()) return;
  return { id: codexAccount(id), limits: undefined };
}

function codexLimits(db: NonNullable<ReturnType<typeof openUsage>>, id: string) {
  const row = db.query("select value from meta where key = 'codexLimit'").get() as { value: string } | null;
  if (!row) return;
  const c = JSON.parse(row.value);
  if (c.account !== id) return;
  const window = (minutes: number) => {
    const w = [c.primary, c.secondary].find(w => w?.window_minutes === minutes);
    if (w) return { used: w.used_percent, resetsAt: w.resets_at * 1000 };
  };
  return { at: c.at, sevenDay: window(10080), fiveHour: window(300) };
}

export function observedModel(kind: "claude" | "codex", selector: string, models: string[]) {
  if (kind === "codex") return models.find(m => m === selector);
  const observed = [...new Set(models.map(modelKey))];
  if (selector.startsWith("claude-")) return observed.find(m => m === selector);
  const matches = observed.filter(m => m.startsWith("claude-" + selector + "-"));
  return matches.length === 1 ? matches[0] : undefined;
}

async function candidates(kind: "claude" | "codex", catalog: ReturnType<typeof listSwitchModels>): Promise<Candidate[]> {
  const options = catalog.flatMap(g => g.options).filter(o => o.kind === kind && o.model);
  if (!options.length) return [];
  const login = await account(kind);
  if (!login) return [];
  const db = openUsage(undefined, true);
  if (!db) return [];
  try {
    const now = Date.now();
    const left = remaining(kind === "codex" ? codexLimits(db, login.id) : login.limits, now);
    // Require successful output for the exact version on this account in the
    // last week. An ambiguous Claude alias or Codex's built-in list isn't proof.
    const hour = Math.floor(now / 3_600_000);
    const rows = db.query("select distinct model from rows where account = ? and hour between ? and ? and output > 0")
      .all(login.id, hour - 167, hour) as { model: string }[];
    const models = rows.map(r => r.model);
    const cached = kind === "codex" ? codexModels(undefined, false) : [];
    const result: Candidate[] = [];
    for (const opt of options) {
      const selector = opt.model!;
      if (kind === "codex" && !cached.some(m => m.slug === selector)) continue;
      const model = observedModel(kind, selector, models);
      // A pinned option takes precedence over a family alias for the same usage.
      if (!model || (selector !== model && options.some(o => o.model === model))) continue;
      result.push({ account: login.id, kind, selector, model, label: opt.label, left, efforts: opt.efforts ?? CLAUDE_AGY_EFFORTS });
    }
    return result;
  } finally { db.close(); }
}

export async function modelAdvice(job: string, writer: string) {
  const raw = readRoute();
  const route = routeFor(raw, job);
  if (!route) return unavailable("No local evaluation for this job.");
  const catalog = listSwitchModels(await installed());
  const kinds = (["codex", "claude"] as const).filter(kind => route.slots.some(s => s.kind === kind));
  const options = await Promise.all(kinds.map(kind => candidates(kind, catalog).catch(() => [])));
  return advise(raw, job, writer, options.flat());
}

// Codex may write or implement. Reviews always use an independent Claude family.
export function specPairs(raw: unknown, options: Candidate[], build = false) {
  const available = options.filter(c => (c.kind === "claude" && /^claude-(opus|sonnet|haiku|fable)-\d/.test(c.model)) ||
    c.kind === "codex");
  function choices(job: string, author: string) {
    return advise(raw, job, author, available).choices.map(choice => {
      const c = available.find(c => c.kind === choice.kind && c.selector === choice.model)!;
      const slot = routeFor(raw, job)!.slots.find(s => s.kind === c.kind && s.model === c.model)!;
      return { kind: c.kind as ProviderKind, account: c.account, model: c.model, effort: slot.effort,
        family: c.kind === "codex" ? "codex" : shortName(c)!, label: c.label };
    });
  }
  return choices(build ? "build" : "plan", "").flatMap(writer => choices("review", writer.family)
    .filter(r => r.kind === "claude" && r.family !== writer.family).map(reviewer => ({ writer, reviewer })));
}

// Only the opaque choice and human-readable labels leave the private daemon.
const specKey = randomBytes(32);
export async function workflowProviders(build: boolean, simulate?: WorkflowTurn): Promise<SpecProvider[]> {
  const raw = readRoute();
  const route = routeFor(raw, build ? "build" : "plan");
  if (!route || !routeFor(raw, "review")) return [];
  const catalog = listSwitchModels(await installed());
  const kinds: ProviderKind[] = ["claude"];
  if (route.slots.some(slot => slot.kind === "codex")) kinds.push("codex");
  const options = await Promise.all(kinds.map(kind => candidates(kind, catalog).catch(() => [])));
  const workers = new Map<ProviderKind, Awaited<ReturnType<typeof privateWorker>>>();
  for (const candidates of options) {
    const first = candidates[0];
    if (!first?.account) continue;
    const kind = first.kind as ProviderKind;
    try {
      workers.set(kind, simulate ? { stamp: "simulation", turn: simulate } : await privateWorker(kind, first.account));
    } catch { /* Unsupported CLI or an account change leaves this provider unavailable. */ }
  }
  return specPairs(raw, options.flat(), build).flatMap(({ writer, reviewer }) => {
    const a = workers.get(writer.kind), b = workers.get(reviewer.kind);
    if (!a || !b) return [];
    const id = createHmac("sha256", specKey).update(JSON.stringify([build, writer, reviewer, a.stamp, b.stamp])).digest("hex");
    return [{
      id, writer: writer.label, reviewer: reviewer.label,
      ask(review, input, signal) {
        const target = review ? reviewer : writer;
        return (review ? b : a).turn(target.model, target.effort, input, signal);
      },
    }];
  });
}
