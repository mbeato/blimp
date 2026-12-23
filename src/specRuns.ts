import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { HttpError } from "./files";
import { writeJsonAtomic } from "./jsonstore";
import { prepareBuild } from "./buildRun";
import type { Result, SpecPair, SpecRun } from "./specTypes";

export type SpecInput = {
  brief: string; draft?: string; findings?: string;
  build?: true; files?: { path: string; text: string }[];
};
export type SpecProvider = SpecPair & {
  ask: (review: boolean, input: SpecInput, signal: AbortSignal) => Promise<unknown>;
};

const decisions = [["draft", "pause"], ["accept", "revise", "pause"], ["revised", "pause"]];
const uncertain = "Delivery uncertain. Check before starting another run. No automatic retry.";
const pause = (run: SpecRun, reason: string) => {
  run.state = "paused";
  run.reason = reason;
};

// Step identity is (parent, confirmation id, ordinal). Never infer completion from
// a session's title, last message or idle event.
export function complete(run: SpecRun, step: number, output: unknown) {
  if (run.state !== "running" || run.results.length !== step) return;
  const result = output as Result | undefined;
  if (!result || typeof result.text !== "string" || !result.text.trim() || result.text.length > 64000 ||
      !decisions[step]?.includes(result.decision) ||
      (result.decision === "revised" && (typeof result.unresolved !== "string" || result.unresolved.length > 64000))) {
    return pause(run, "Unexpected response. Check the last saved result.");
  }
  const { decision, text } = result;
  run.results.push(decision === "revised" ? { decision, text, unresolved: result.unresolved } : { decision, text });
  if (run.build && (decision === "draft" || decision === "revised")) run.results[step].worktree = result.worktree;
  if (decision === "accept") run.state = "accepted";
  if (decision === "revised") run.state = "revised";
  if (decision === "pause") pause(run, "Decision needed. Review the question before continuing manually.");
}

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export class SpecRuns {
  private active = new Map<string, AbortController>();

  constructor(private dir: string, private providers: (build: boolean) => Promise<SpecProvider[]>, private delay = 1500) {}

  private file(parent: string) {
    if (!uuid.test(parent)) throw new HttpError(400, "Invalid session");
    return join(this.dir, "spec-" + parent + ".json");
  }

  list(parent: string): SpecRun[] {
    const file = this.file(parent);
    // Unreadable history must never look like a new confirmation.
    const history: SpecRun[] = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
    const run = history[0];
    if (run?.state === "running" && !this.active.has(parent)) {
      pause(run, uncertain);
      writeJsonAtomic(file, history);
    }
    return history;
  }

  stop(parent: string, id: string) {
    const history = this.list(parent);
    const run = history[0];
    if (run?.id !== id || run.state !== "running") return;
    run.state = "stopped";
    this.active.get(parent)?.abort();
    writeJsonAtomic(this.file(parent), history);
  }

  start(parent: string, request: Record<string, unknown>, repo?: string) {
    const { id, pair, brief } = request;
    if (typeof id !== "string" || !uuid.test(id) || typeof pair !== "string" || !pair || pair.length > 128 ||
        typeof brief !== "string" || !brief.trim() || brief.length > 4000) throw new HttpError(400, "Invalid spec request");
    const history = this.list(parent);
    if (history.some(run => run.id === id)) return Promise.resolve();
    if (this.active.has(parent)) throw new HttpError(409, "A spec is already running");
    const build = request.build === undefined ? undefined : prepareBuild(this.dir, repo, request.build);
    const run: SpecRun = { id, pair, brief, writer: "", reviewer: "", state: "running", results: [] };
    if (build) run.build = build.build;
    history.unshift(run);
    // The caller acknowledges Start without awaiting the provider loop.
    writeJsonAtomic(this.file(parent), history);
    const control = new AbortController();
    this.active.set(parent, control);
    return this.execute(parent, history, control, build);
  }

  private async execute(parent: string, history: SpecRun[], control: AbortController, build?: ReturnType<typeof prepareBuild>) {
    const run = history[0];
    const { id, pair, brief } = run;
    try {
      for (let step = 0; step < 3; step++) {
        const provider = (await this.providers(!!build).catch(() => [])).find(p => p.id === pair);
        if (control.signal.aborted) return;
        if (!provider || provider.writer === provider.reviewer ||
            (step > 0 && (provider.writer !== run.writer || provider.reviewer !== run.reviewer))) {
          pause(run, "The approved models, login or weekly reserve are no longer available.");
          writeJsonAtomic(this.file(parent), history);
          return;
        }
        if (step === 0) {
          run.writer = provider.writer;
          run.reviewer = provider.reviewer;
          writeJsonAtomic(this.file(parent), history);
        }
        const input: SpecInput = { brief, ...(step > 0 && { draft: run.results[0].text }),
          ...(build && { build: true, ...(step !== 1 && { files: build.files() }) }),
          ...(step === 2 && { findings: run.results[1].text }) };
        let result: unknown;
        try {
          result = await provider.ask(step === 1, input, control.signal);
        } catch {
          pause(run, uncertain);
        }
        // Stop and restart both supersede a late answer.
        if (control.signal.aborted) return;
        const current = this.list(parent)[0];
        if (current?.id !== id || current.state !== "running" || current.results.length !== step) return;
        if (run.state === "running") {
          try {
            complete(run, step, build && step !== 1 ? build.apply(result, step === 2) : result);
          } catch {
            pause(run, "Could not apply the proposed edits to the selected files. Check the last saved result.");
          }
        }
        writeJsonAtomic(this.file(parent), history);
        if (run.state !== "running") return;
        // Leave time to show the saved result and Stop between turns.
        await Bun.sleep(this.delay);
        if (control.signal.aborted) return;
      }
    } finally {
      this.active.delete(parent);
    }
  }
}
