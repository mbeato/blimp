import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { agyTranscriptPath, newAgyScan } from "./agychat";
import { antigravityDir } from "./antigravity";
import { answer } from "./answer";
import { newScan, readLast } from "./chat";
import { codexTranscriptPath } from "./codex";
import { newCodexScan } from "./codexchat";
import { HttpError } from "./files";
import { agyReplyEvent, codexReplyEvent, handoffText, namedFile, readNewLines, replyEvent } from "./handoff";
import { installed, launchFor, type Launch, type LaunchOptions } from "./kinds";
import {
  clampEffort,
  type EffortLevel,
  effortShortLabel,
  effortsForModel,
  isValidEffort,
  isValidModelId,
  resolveSwitchTarget,
  sameTargetModel,
  type SwitchHarness,
} from "./models";
import { cleanText } from "./prompt";
import {
  blimpDir,
  chatable,
  claudeDir,
  isSafeName,
  killSession,
  listSessions,
  type Session,
  startSession,
  type StartOptions,
  transcriptPath,
  zmxListAsync,
} from "./sessions";
import {
  recordInPlaceNotice,
  recordInPlaceSwitch,
  recordSegment,
  setThreadEffort,
  setThreadModel,
  threadEffort,
  threadModel,
  threadSegmentCount,
} from "./threads";
import { Asking, release, typeInto, typist } from "./typing";
import { agyFamily } from "./usage/scan";

export type SwitchState = "writing" | "swapping" | "failed";
export type SwitchMode = "in-place" | "handoff" | "direct";

export type SwitchView = {
  state: SwitchState;
  targetKind: string;
  targetModel?: string;
  targetEffort?: EffortLevel;
  targetLabel: string;
  mode: SwitchMode;
  error?: string;
};

export type SwitchDeps = {
  find?: (name: string) => Promise<Session | undefined>;
  installed?: () => Promise<Set<string>>;
  home?: string;
  kindsFile?: string;
  claudeDir?: string;
  agyDir?: string;
  codexDir?: string;
  threadsFile?: string;
  launchFor?: (
    id: string,
    resume?: string,
    home?: string,
    file?: string,
    browser?: () => boolean,
    opts?: LaunchOptions,
  ) => Promise<Launch>;
  startSession?: (dir: string, opts?: StartOptions) => Promise<string>;
  killSession?: (name: string, opts?: { preserveThread?: boolean }) => Promise<void>;
  typeInto?: (name: string, text: string, opts: { enter: boolean }) => Promise<void>;
  interrupt?: (name: string) => Promise<void>;
  transcriptPath?: (dir: string, sessionId: string) => string | undefined;
  agyTranscriptPath?: (sessionId: string, dir?: string) => string | undefined;
  codexTranscriptPath?: (id: string, dir?: string) => string | undefined;
  now?: () => number;
  handoffTimeoutMs?: number;
  pollIntervalMs?: number;
  onChange?: () => void;
};

type ActiveSwitch = {
  view: SwitchView;
  snapshot?: Session;
  cancelled?: boolean;
  timer?: ReturnType<typeof setTimeout>;
};

const DEFAULT_HANDOFF_TIMEOUT_MS = 3 * 60_000;
const DEFAULT_POLL_MS = 500;

const active = new Map<string, ActiveSwitch>();
const inFlight = new Set<string>();
const revisions = new Map<string, number>();

const bumpRevision = (name: string) => {
  revisions.set(name, (revisions.get(name) ?? 0) + 1);
};

async function defaultFind(name: string): Promise<Session | undefined> {
  return listSessions(claudeDir(), await zmxListAsync(), undefined, undefined, undefined, undefined, undefined, true, false).find(
    (s) => s.name === name,
  );
}

async function defaultInterrupt(name: string): Promise<void> {
  const t = typist(name);
  try {
    await answer(t, randomUUID(), { type: "interrupt" });
  } finally {
    await release(t);
  }
}

type HarnessFamily = "claude-family" | "antigravity" | "codex";

function harnessFamily(harness: string): HarnessFamily | undefined {
  if (harness === "claude" || harness === "glm") return "claude-family";
  if (harness === "antigravity") return "antigravity";
  if (harness === "codex") return "codex";
  return undefined;
}

export function switchStrategy(
  current: { kind: string; harness: string; empty: boolean },
  target: { kind: string; harness: SwitchHarness },
  skipHandoff = false,
): SwitchMode {
  if (current.empty) return "direct";
  const curFam = harnessFamily(current.harness);
  const tgtFam = harnessFamily(target.harness);
  if (curFam && curFam === tgtFam) return "in-place";
  return skipHandoff ? "direct" : "handoff";
}

export const isSwapping = (name: string): boolean => active.get(name)?.view.state === "swapping";

export const isSwitching = (name: string): boolean => {
  const st = active.get(name)?.view.state;
  return st === "writing" || st === "swapping";
};

export const swappingSnapshot = (name: string): Session | undefined => {
  const entry = active.get(name);
  return entry?.view.state === "swapping" ? entry.snapshot : undefined;
};

export function allSwappingSnapshots(): Session[] {
  const out: Session[] = [];
  for (const entry of active.values()) {
    if (entry.view.state === "swapping" && entry.snapshot) out.push(entry.snapshot);
  }
  return out;
}

export const switchView = (name: string): SwitchView | undefined => active.get(name)?.view;

export const switchRevision = (name: string): number => revisions.get(name) ?? 0;

export function clearSwitch(name: string): void {
  const entry = active.get(name);
  if (entry) {
    entry.cancelled = true;
    if (entry.timer) clearTimeout(entry.timer);
    active.delete(name);
  }
  revisions.delete(name);
}

export function resetSwitcherForTests(): void {
  for (const entry of active.values()) {
    entry.cancelled = true;
    if (entry.timer) clearTimeout(entry.timer);
  }
  active.clear();
  inFlight.clear();
  revisions.clear();
}

function preservedTitle(s: Session): string | undefined {
  const t = s.title?.trim();
  if (!t || t === s.name || t === "(new session)" || t.startsWith("Read notes/")) return undefined;
  return t;
}

function resolveLogFile(
  s: Session,
  cDir: string,
  aDir: string | undefined,
  cxDir: string | undefined,
  findClaudeLog: (dir: string, sessionId: string) => string | undefined,
  findAgyLog: (sessionId: string, dir?: string) => string | undefined,
  findCodexLog: (sessionId: string, dir?: string) => string | undefined,
): string | undefined {
  if (s.transcript) return s.transcript;
  if (!s.sessionId) return undefined;
  if (s.harness === "antigravity") return findAgyLog(s.sessionId, aDir);
  if (s.harness === "codex") return findCodexLog(s.sessionId, cxDir);
  return findClaudeLog(cDir, s.sessionId);
}

async function isChatEmpty(name: string, s: Session, logFile: string | undefined, threadsFilePath?: string): Promise<boolean> {
  if (threadSegmentCount(name, threadsFilePath) > 0) return false;
  if (!s.sessionId || !logFile || !existsSync(logFile)) return true;
  try {
    const dir = s.cwd ?? s.dir;
    const scan =
      s.harness === "codex"
        ? newCodexScan(dir)
        : s.harness === "antigravity"
          ? newAgyScan(dir)
          : newScan(dir);
    const msgs = await readLast(logFile, scan, 1);
    return msgs.length === 0;
  } catch {
    return false;
  }
}

function readHookStopFailure(name: string, sinceMs: number): string | undefined {
  if (!isSafeName(name)) return undefined;
  try {
    const hook = JSON.parse(readFileSync(join(blimpDir(), "status", `${name}.json`), "utf8"));
    if (hook?.event === "StopFailure" && typeof hook.at === "number" && hook.at >= sinceMs) {
      return typeof hook.failure === "string" && hook.failure ? hook.failure.replace(/_/g, " ") : "usage limit";
    }
  } catch {}
  return undefined;
}

function withPrompt(run: Launch, targetHarness: SwitchHarness, prompt: string): Launch {
  const clean = cleanText(prompt);
  if (targetHarness === "antigravity") {
    run.args.push(`--prompt-interactive=${clean}`);
  } else if (targetHarness === "codex") {
    run.args.push(clean);
  } else {
    run.args.push("--", clean);
  }
  return run;
}

function normalizedCurrentModel(s: Session, target: { kind: string; harness: SwitchHarness; model?: string }): string | undefined {
  const raw = s.model?.trim();
  if (raw) {
    if (target.harness === "codex") return isValidModelId(raw) ? raw : target.model;
    const candidate = target.harness === "antigravity" ? agyFamily(raw) : raw;
    if (isValidModelId(candidate)) return candidate;
  }
  return target.model;
}

type SwapContext = {
  name: string;
  session: Session;
  dir: string;
  title?: string;
  logFile?: string;
  target: { kind: string; harness: SwitchHarness; model?: string; effort?: EffortLevel; label: string };
  effortOnly?: boolean;
  mode: SwitchMode;
  empty: boolean;
  targetRun: Launch;
  handoffFile?: string;
  deps: Required<
    Pick<SwitchDeps, "launchFor" | "startSession" | "killSession" | "now">
  > &
    Pick<SwitchDeps, "home" | "kindsFile" | "threadsFile" | "onChange">;
};

async function performSwap(ctx: SwapContext): Promise<SwitchView> {
  const { name, session: s, dir, title, logFile, target, effortOnly, mode, empty, targetRun, handoffFile, deps } = ctx;
  const swappingView: SwitchView = {
    state: "swapping",
    targetKind: target.kind,
    ...(target.model && { targetModel: target.model }),
    ...(target.effort && { targetEffort: target.effort }),
    targetLabel: target.label,
    mode,
  };
  const prevEffort = threadEffort(name, deps.threadsFile)?.level ?? s.effort;
  const prevModel = s.model ?? threadModel(name, deps.threadsFile)?.id;
  const snapshot: Session = {
    ...s,
    ...(prevModel && { model: prevModel }),
    ...(prevEffort && { effort: prevEffort }),
    state: "working",
    switch: swappingView,
  };
  active.set(name, { view: swappingView, snapshot });
  deps.onChange?.();

  try {
    await deps.killSession(name, { preserveThread: true });
  } catch (e) {
    const failedView: SwitchView = {
      state: "failed",
      targetKind: target.kind,
      ...(target.model && { targetModel: target.model }),
      ...(target.effort && { targetEffort: target.effort }),
      targetLabel: target.label,
      mode,
      error: (e as Error).message || String(e),
    };
    active.set(name, { view: failedView });
    deps.onChange?.();
    return failedView;
  }

  const resume = mode === "in-place" ? s.sessionId : undefined;
  try {
    await deps.startSession(dir, {
      name,
      exact: true,
      kind: target.kind,
      run: targetRun,
      ...(resume && { resume }),
    });
  } catch (e) {
    const errMsg = (e as Error).message || String(e);
    let recovered = false;
    if (s.sessionId) {
      try {
        const recoveryOpts: LaunchOptions =
          s.harness === "codex"
            ? { ...(prevModel && { model: prevModel }), ...(prevEffort && { effort: prevEffort }), overrideModelOnResume: true }
            : s.kind === "claude-glm" && prevModel
              ? { model: prevModel, overrideModelOnResume: true }
              : {};
        const recoveryRun = await deps.launchFor(s.kind, s.sessionId, deps.home, deps.kindsFile, undefined, recoveryOpts);
        await deps.startSession(dir, {
          name,
          exact: true,
          kind: s.kind,
          resume: s.sessionId,
          run: recoveryRun,
        });
        recovered = true;
      } catch {}
    }
    const failedView: SwitchView = {
      state: "failed",
      targetKind: target.kind,
      ...(target.model && { targetModel: target.model }),
      ...(target.effort && { targetEffort: target.effort }),
      targetLabel: target.label,
      mode,
      error: recovered
        ? `Couldn't start ${target.label} — restored previous session`
        : handoffFile
          ? `Couldn't start ${target.label} (${errMsg}). Handoff saved at ${handoffFile}`
          : `Couldn't start ${target.label}: ${errMsg}`,
    };
    active.set(name, { view: failedView });
    deps.onChange?.();
    return failedView;
  }

  const endedAt = deps.now();
  if (mode === "in-place") {
    if (effortOnly && target.effort) {
      recordInPlaceNotice(name, `Effort set to ${effortShortLabel(target.effort)}`, endedAt, title, deps.threadsFile);
    } else {
      recordInPlaceSwitch(name, target.label, endedAt, title, deps.threadsFile);
    }
  } else if (!empty) {
    const segHarness: SwitchHarness =
      s.harness === "glm" || s.harness === "antigravity" || s.harness === "codex" ? s.harness : "claude";
    recordSegment(
      name,
      {
        kind: s.kind,
        harness: segHarness,
        ...(s.model && { model: s.model }),
        label: s.pill.text,
        ...(s.sessionId && { sessionId: s.sessionId }),
        ...(logFile && { logFile }),
        endedAt,
        switchedTo: target.label,
        ...(handoffFile && { handoffFile }),
      },
      title,
      deps.threadsFile,
    );
  }
  setThreadEffort(name, target.effort ? { level: target.effort, at: endedAt } : undefined, title, deps.threadsFile);
  setThreadModel(name, target.model ? { id: target.model, at: endedAt } : undefined, title, deps.threadsFile);

  active.delete(name);
  bumpRevision(name);
  deps.onChange?.();
  return swappingView;
}

export async function startSwitch(
  name: string,
  body: { kind?: string; model?: string; effort?: string; currentEffort?: string; skipHandoff?: boolean },
  deps: SwitchDeps = {},
): Promise<{ status: "unchanged" } | SwitchView> {
  if (!isSafeName(name)) throw new HttpError(404, `no session named ${name}`);
  if (body.kind !== undefined && typeof body.kind !== "string") throw new HttpError(400, "target kind is required");
  if (body.model !== undefined && typeof body.model !== "string") throw new HttpError(400, "invalid model name");
  if (body.effort !== undefined && !isValidEffort(body.effort)) throw new HttpError(400, "invalid effort level");
  if (body.currentEffort !== undefined && typeof body.currentEffort !== "string") throw new HttpError(400, "invalid effort level");
  if (body.skipHandoff !== undefined && typeof body.skipHandoff !== "boolean") {
    throw new HttpError(400, "skipHandoff must be true or false");
  }

  const cur = active.get(name);
  if (inFlight.has(name) || (cur && (cur.view.state === "writing" || cur.view.state === "swapping"))) {
    throw new HttpError(409, "Switching models — try again in a moment");
  }
  inFlight.add(name);
  try {
    return await runStartSwitch(name, body, deps, cur);
  } finally {
    inFlight.delete(name);
  }
}

async function runStartSwitch(
  name: string,
  body: { kind?: string; model?: string; effort?: string; currentEffort?: string; skipHandoff?: boolean },
  deps: SwitchDeps,
  cur: ActiveSwitch | undefined,
): Promise<{ status: "unchanged" } | SwitchView> {

  const find = deps.find ?? defaultFind;
  const getInstalled = deps.installed ?? (() => installed(deps.kindsFile));
  const launch = deps.launchFor ?? launchFor;
  const start = deps.startSession ?? startSession;
  const kill = deps.killSession ?? killSession;
  const type = deps.typeInto ?? typeInto;
  const findClaudeLog = deps.transcriptPath ?? transcriptPath;
  const findAgyLog = deps.agyTranscriptPath ?? agyTranscriptPath;
  const findCodexLog = deps.codexTranscriptPath ?? codexTranscriptPath;
  const now = deps.now ?? Date.now;
  const cDir = deps.claudeDir ?? claudeDir();
  const aDir = deps.agyDir;
  const cxDir = deps.codexDir;
  const timeoutMs = deps.handoffTimeoutMs ?? DEFAULT_HANDOFF_TIMEOUT_MS;
  const pollMs = deps.pollIntervalMs ?? DEFAULT_POLL_MS;

  const s = await find(name);
  if (!s) throw new HttpError(404, `no session named ${name}`);
  if (!chatable(s.harness) || s.kind === "codex-login") throw new HttpError(400, "This session doesn't support in-chat model switching");
  if (s.worker) throw new HttpError(400, "Worker sessions can't switch models");
  if (s.state === "working") throw new HttpError(409, "Wait for the reply to finish");
  if (s.state === "waiting" || s.prompt) throw new HttpError(409, "Answer the prompt first");

  const have = await getInstalled();
  const targetKind = body.kind ?? (body.effort !== undefined ? s.kind : "");
  const resolved = resolveSwitchTarget(targetKind, body.model, have, deps.home, deps.kindsFile);
  const sameModel = sameTargetModel({ kind: s.kind, harness: s.harness, model: s.model }, resolved);
  const targetModelForEfforts = sameModel ? (resolved.model ?? normalizedCurrentModel(s, resolved)) : resolved.model;
  const supported = effortsForModel(resolved.harness, targetModelForEfforts, deps.home);
  if (body.effort !== undefined) {
    if (supported.length === 0) {
      throw new HttpError(400, `${resolved.label} doesn't support effort`);
    }
    if (!supported.includes(body.effort as EffortLevel)) {
      throw new HttpError(400, `${resolved.label} doesn't support ${body.effort} effort`);
    }
  }

  const rawCurrentEffort = threadEffort(name, deps.threadsFile)?.level ?? body.currentEffort ?? s.effort;
  const currentEffort = clampEffort(rawCurrentEffort, resolved.harness, supported);

  if (sameModel && (!body.effort || body.effort === currentEffort)) {
    if (cur?.view.state === "failed") {
      active.delete(name);
      deps.onChange?.();
    }
    return { status: "unchanged" };
  }

  const effortOnly = sameModel && body.effort !== undefined;
  const target: SwapContext["target"] = effortOnly
    ? (() => {
        const eff = body.effort as EffortLevel;
        const model = normalizedCurrentModel(s, resolved);
        return {
          kind: resolved.kind,
          harness: resolved.harness,
          ...(model && { model }),
          effort: eff,
          label: `${effortShortLabel(eff)} effort`,
        };
      })()
    : (() => {
        const carried = clampEffort(body.effort ?? rawCurrentEffort, resolved.harness, supported);
        return {
          ...resolved,
          ...(carried && { effort: carried }),
        };
      })();

  const dir = s.cwd ?? s.dir;
  const title = preservedTitle(s);
  const logFile = resolveLogFile(s, cDir, aDir, cxDir, findClaudeLog, findAgyLog, findCodexLog);
  const empty = await isChatEmpty(name, s, logFile, deps.threadsFile);

  let mode: SwitchMode;
  if (effortOnly) {
    mode = s.sessionId ? "in-place" : "direct";
  } else {
    mode = switchStrategy({ kind: s.kind, harness: s.harness, empty }, target, !!body.skipHandoff);
    if (mode === "in-place" && !s.sessionId) mode = "direct";
    if (mode === "handoff" && (!logFile || !existsSync(logFile))) mode = "direct";
  }

  const swapDeps = {
    launchFor: launch,
    startSession: start,
    killSession: kill,
    now,
    home: deps.home,
    kindsFile: deps.kindsFile,
    threadsFile: deps.threadsFile,
    onChange: deps.onChange,
  };

  if (mode === "in-place" || mode === "direct") {
    const resume = mode === "in-place" ? s.sessionId : undefined;
    const targetRun = await launch(target.kind, resume, deps.home, deps.kindsFile, undefined, {
      ...(target.model && { model: target.model }),
      ...(target.effort && { effort: target.effort }),
      ...(mode === "in-place" && { overrideModelOnResume: true }),
    });
    return performSwap({
      name,
      session: s,
      dir,
      title,
      logFile,
      target,
      effortOnly,
      mode,
      empty,
      targetRun,
      deps: swapDeps,
    });
  }

  // Cross-harness handoff: pre-flight target launch before prompting current session.
  await launch(target.kind, undefined, deps.home, deps.kindsFile, undefined, {
    ...(target.model && { model: target.model }),
    ...(target.effort && { effort: target.effort }),
  });

  const at = now();
  let offset = 0;
  try {
    offset = statSync(logFile!).size;
  } catch {}

  try {
    await type(name, handoffText(new Date(at)), { enter: true });
  } catch (e) {
    if (e instanceof Asking) throw new HttpError(409, e.message);
    if ((e as Error).message === "the session ended") throw new HttpError(404, `no session named ${name}`);
    throw e;
  }

  const writingView: SwitchView = {
    state: "writing",
    targetKind: target.kind,
    ...(target.model && { targetModel: target.model }),
    ...(target.effort && { targetEffort: target.effort }),
    targetLabel: target.label,
    mode: "handoff",
  };
  const entry: ActiveSwitch = { view: writingView, cancelled: false };
  active.set(name, entry);
  deps.onChange?.();

  const hadLimit = !!s.limit;
  const parse =
    s.harness === "codex"
      ? codexReplyEvent
      : s.harness === "antigravity"
        ? agyReplyEvent
        : replyEvent;
  let curOffset = offset;
  let asked = false;
  let sawReply = false;
  let sawWorking = false;
  let donePolls = 0;

  const failWriting = (error: string) => {
    if (entry.cancelled || active.get(name) !== entry) return;
    active.set(name, {
      view: {
        state: "failed",
        targetKind: target.kind,
        ...(target.model && { targetModel: target.model }),
        ...(target.effort && { targetEffort: target.effort }),
        targetLabel: target.label,
        mode: "handoff",
        error,
      },
    });
    deps.onChange?.();
  };

  const poll = async () => {
    if (entry.cancelled || active.get(name) !== entry) return;

    if (now() - at > timeoutMs) {
      failWriting("No handoff file came back");
      return;
    }

    let curSession: Session | undefined;
    try {
      curSession = await find(name);
    } catch {}
    if (entry.cancelled || active.get(name) !== entry) return;

    if (!curSession) {
      failWriting("The session ended");
      return;
    }

    const hookFailure = !deps.find ? readHookStopFailure(name, at) : undefined;
    if (hookFailure) {
      failWriting(`Handoff failed: ${hookFailure}`);
      return;
    }
    if (curSession.limit && (asked || !hadLimit)) {
      failWriting("Handoff failed: usage limit reached");
      return;
    }
    if (curSession.state === "working") sawWorking = true;

    let found: string | undefined;
    try {
      for (let read = readNewLines(logFile!, curOffset); read.lines.length && !found; read = readNewLines(logFile!, curOffset)) {
        curOffset = read.offset;
        for (const line of read.lines) {
          const ev = parse(line);
          if (ev && "asked" in ev) {
            asked = true;
          } else if (ev && asked) {
            sawReply = true;
            found = namedFile(ev.reply, ev.cwd ? [dir, ev.cwd] : [dir], at - 2000);
            if (found) break;
          }
        }
      }
    } catch {}

    if (entry.cancelled || active.get(name) !== entry) return;

    if (found) {
      const rel = relative(dir, found);
      const shown = rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : found;
      let targetRun: Launch;
      try {
        targetRun = await launch(target.kind, undefined, deps.home, deps.kindsFile, undefined, {
          ...(target.model && { model: target.model }),
          ...(target.effort && { effort: target.effort }),
        });
      } catch (e) {
        failWriting((e as Error).message || String(e));
        return;
      }
      if (entry.cancelled || active.get(name) !== entry) return;
      withPrompt(targetRun, target.harness, `Read ${shown} and do it`);
      await performSwap({
        name,
        session: curSession,
        dir,
        title: title ?? preservedTitle(curSession),
        logFile,
        target,
        mode: "handoff",
        empty: false,
        targetRun,
        handoffFile: shown,
        deps: swapDeps,
      });
      return;
    }

    if (asked && (sawReply || sawWorking) && curSession.state === "done") {
      if (++donePolls >= 2) {
        failWriting("No handoff file came back");
        return;
      }
    } else {
      donePolls = 0;
    }

    if (!entry.cancelled && active.get(name) === entry) {
      entry.timer = setTimeout(() => void poll(), pollMs);
    }
  };

  entry.timer = setTimeout(() => void poll(), pollMs);
  return writingView;
}

export async function cancelSwitch(name: string, deps: SwitchDeps = {}): Promise<void> {
  if (!isSafeName(name)) throw new HttpError(404, `no active switch for ${name}`);
  const entry = active.get(name);
  if (!entry) throw new HttpError(404, `no active switch for ${name}`);
  if (entry.view.state === "swapping") throw new HttpError(409, "Cannot cancel while swapping sessions");

  const wasWriting = entry.view.state === "writing";
  entry.cancelled = true;
  if (entry.timer) clearTimeout(entry.timer);
  active.delete(name);
  deps.onChange?.();

  if (wasWriting) {
    const stop = deps.interrupt ?? defaultInterrupt;
    try {
      await stop(name);
    } catch {}
  }
}
