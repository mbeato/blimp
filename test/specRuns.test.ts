import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { SpecRuns, complete } from "../src/specRuns";
import type { SpecRun } from "../src/specTypes";
import { specPairs } from "../src/modelAdvice";

const parent = crypto.randomUUID();
const request = { id: crypto.randomUUID(), brief: "Plan a reading list", pair: "approved" };
const pair = { id: "approved", writer: "Sonnet", reviewer: "Opus" };
const draft = { decision: "draft", text: "Reading list spec" };
const accept = { decision: "accept", text: "Looks good" };
const revise = { decision: "revise", text: "Specify ordering" };
const revision = { decision: "revised", text: "Sort by author", unresolved: "Confirm locale" };
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture(outputs: unknown[], before = async (_index: number) => {}) {
  const dir = mkdtempSync("/tmp/spec-test-");
  dirs.push(dir);
  const calls: unknown[] = [];
  let checks = 0;
  const reopen = () => new SpecRuns(dir, async () => {
    await before(checks++);
    return [{ ...pair, ask: async (review: boolean, input: object) => {
      calls.push({ review, input });
      return outputs.shift();
    }}];
  }, 0);
  return { calls, reopen, runs: reopen(), temp: dir + "/spec-" + parent + ".json.tmp" };
}

test("one confirmation, private inputs, lost acknowledgement and duplicate submission", async () => {
  const { calls, runs, reopen } = fixture([draft, accept]);
  expect(runs.list(parent)).toEqual([]);
  expect(calls).toEqual([]);
  await Promise.all([runs.start(parent, request), runs.start(parent, request)]);
  await reopen().start(parent, request);
  expect(calls).toEqual([
    { review: false, input: { brief: request.brief } },
    { review: true, input: { brief: request.brief, draft: draft.text } },
  ]);
  expect(reopen().list(parent)[0]).toMatchObject({ state: "accepted", results: [draft, accept] });
  expect(runs.list(crypto.randomUUID())).toEqual([]);
});

test("only one correction, back to the writer, never rechecked", async () => {
  const { calls, runs } = fixture([draft, revise, revision]);
  await runs.start(parent, request);
  expect(calls).toHaveLength(3);
  expect(calls[2]).toEqual({ review: false, input: { brief: request.brief, draft: draft.text, findings: revise.text } });
  expect(runs.list(parent)[0]).toMatchObject({ state: "revised", results: [draft, revise, revision] });
});

test("late and duplicate completions cannot move a different step", () => {
  const run: SpecRun = { ...pair, ...request, state: "running", results: [] };
  complete(run, 0, draft);
  complete(run, 0, draft);
  complete(run, 1, accept);
  complete(run, 1, revise);
  expect(run.results).toEqual([draft, accept]);
  expect(run.state).toBe("accepted");
});

test("confirmation fails synchronously when history cannot be saved, then permits retry", async () => {
  const { runs, calls, temp } = fixture([draft, accept]);
  mkdirSync(temp);
  expect(() => { void runs.start(parent, request).catch(() => {}); }).toThrow();
  expect(calls).toHaveLength(0);
  rmSync(temp, { recursive: true });
  await runs.start(parent, request);
  expect(runs.list(parent)[0].state).toBe("accepted");
});

test("Stop still cancels the active call if saving the stopped state fails", async () => {
  const pending = Promise.withResolvers<unknown>();
  const { runs, calls, temp } = fixture([pending.promise, accept]);
  const running = runs.start(parent, request);
  for (let i = 0; i < 100 && !calls.length; i++) await Bun.sleep(5);
  expect(calls).toHaveLength(1);
  mkdirSync(temp);
  expect(() => runs.stop(parent, request.id)).toThrow();
  rmSync(temp, { recursive: true });
  pending.resolve(draft);
  await running;
  expect(calls).toHaveLength(1);
  expect(runs.list(parent)[0].state).toBe("paused");
});

test("stop while the reviewer is being checked prevents delivery", async () => {
  const { runs, calls } = fixture([draft, accept], async i => {
    if (i === 1) runs.stop(parent, request.id);
  });
  await runs.start(parent, request);
  expect(calls).toHaveLength(1);
  expect(runs.list(parent)[0]).toMatchObject({ state: "stopped", results: [draft] });
});

test("a changed login or lost reserve pauses before the next call", async () => {
  const { runs, calls } = fixture([draft], async i => { if (i) throw Error("private details"); });
  await runs.start(parent, request);
  expect(calls).toHaveLength(1);
  expect(runs.list(parent)[0]).toMatchObject({ state: "paused", results: [draft] });
  expect(JSON.stringify(runs.list(parent))).not.toContain("private details");
});

test("daemon restart with a request outstanding preserves draft and never replays", async () => {
  const pending = Promise.withResolvers<unknown>();
  const { runs, calls, reopen } = fixture([draft, pending.promise]);
  const active = runs.start(parent, request);
  for (let i = 0; i < 100 && calls.length < 2; i++) await Bun.sleep(5);
  expect(runs.list(parent)[0].state).toBe("running");
  const restarted = reopen();
  await restarted.start(parent, request);
  expect(restarted.list(parent)[0]).toMatchObject({ state: "paused", results: [draft] });
  expect(calls).toHaveLength(2);
  pending.resolve(accept);
  await active;
  expect(restarted.list(parent)[0].state).toBe("paused");
});

test("uncertain delivery, invalid reviews, scope questions and disagreement never auto-revise", async () => {
  for (const reply of [undefined, { decision: "revise", text: "" }, draft, { decision: "pause", text: "Missing evidence" }]) {
    const { runs, calls } = fixture([draft, reply]);
    await runs.start(parent, request);
    expect(runs.list(parent)[0].state).toBe("paused");
    expect(calls).toHaveLength(2);
  }
});

test("document pairing requires independent families, eligible versions and weekly headroom", () => {
  const option = (kind: string, model: string) => ({ kind, model, left: 45, label: model, selector: model });
  const writer = option("claude", "claude-sonnet-5-6");
  const reviewer = option("claude", "claude-opus-5-6");
  const codex = option("codex", "gpt-7");
  const route = (primary: object, backup: object) => ({ primary, backup, evidence: "local" });
  const raw = { version: 1, routes: { plan: route(writer, codex), review: route(codex, reviewer) } };
  expect(specPairs(raw, [writer, reviewer, codex]).map(p => p.writer.kind)).toEqual(["claude", "codex"]);
  expect(specPairs(raw, [writer, { ...reviewer, left: 20 }, codex])).toEqual([]);
  raw.routes.review = route(writer, codex);
  expect(specPairs(raw, [writer, reviewer, codex])).toMatchObject([{ writer: {kind:"codex"}, reviewer: {model:writer.model} }]);
  expect(specPairs(raw, [writer, reviewer])).toEqual([]);
});

test("builds can use Codex, keep a Claude reviewer, and never reverse the review direction", () => {
  const writer = { kind: "codex", model: "gpt-6.3-astra", selector: "gpt-6.3-astra", label: "Astra", left: 57 };
  const reviewer = { kind: "claude", model: "claude-opus-5-6", selector: "opus", label: "Opus", left: 42 };
  const policy = (a: typeof writer, b: typeof writer) => ({ version: 1, routes: {
    build: { primary: a, evidence: "local" }, review: { primary: b, evidence: "local" },
  } });
  const options = [writer, reviewer];
  expect(specPairs(policy(writer, reviewer), options, true)).toMatchObject([
    { writer: { kind: "codex", model: writer.model }, reviewer: { kind: "claude", model: reviewer.model } },
  ]);
  expect(specPairs(policy(reviewer, writer), options, true)).toEqual([]);
  expect(specPairs(policy(writer, writer), options, true)).toEqual([]);
  expect(specPairs(policy(writer, reviewer), [{ ...writer, left: 20 }, reviewer], true)).toEqual([]);
  expect(specPairs(policy(writer, reviewer), options)).toEqual([]);
});
