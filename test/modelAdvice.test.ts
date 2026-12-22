import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { advise, observedModel, readRoute, remaining } from "../src/modelAdvice";

const primary = { kind: "codex", model: "gpt-7-test", effort: "high" };
const backup = { kind: "claude", model: "claude-opus-9-1", effort: "high" };
const evidence = "Test fastest. Private fixture.";
const route = { primary, backup, evidence };
const codex = { ...primary, label: "Test", selector: primary.model, left: 55 };
const claude = { ...backup, label: "Opus", selector: "opus", left: 60 };
const both = [codex, claude];
function policy(job = "build", entry: object = route, extra = {}) {
  return { version: 1, routes: { [job]: entry }, ...extra };
}
const choose = (job = "build", entry: object = route, writer = "", extra = {}) =>
  advise(policy(job, entry, extra), job, writer, both);

test("advice returns only picker choices and a safe reason, never private evidence or usage", () => {
  const result = choose();
  expect(result.choices.map(c => c.model)).toEqual([primary.model, "opus"]);
  expect(result.reason).toContain("fastest");
  expect(JSON.stringify(result)).not.toMatch(/Private fixture|55|60|left|evidence/);
  for (const job of ["plan", "build-critical", "optimize"]) expect(choose(job).choices.length).toBe(2);
});

test("missing, malformed, unsupported, stale or untested routes defer to the picker", () => {
  const dir = mkdtempSync("/tmp/advice-");
  try {
    const path = dir + "/policy";
    expect(readRoute(path)).toBeUndefined();
    for (const data of ["{", JSON.stringify(policy()) + " ".repeat(16384)]) {
      writeFileSync(path, data);
      expect(readRoute(path)).toBeUndefined();
    }
    writeFileSync(path, JSON.stringify(policy()));
    expect(readRoute(path)).toEqual(policy());
  } finally { rmSync(dir, { recursive: true }); }
  for (const data of [null, {}, policy("build", {primary}), policy("build", route, {version: 2})])
    expect(advise(data, "build", "", both).choices).toEqual([]);
  for (const job of ["unknown", "__proto__", "constructor"]) expect(choose(job).choices).toEqual([]);
  expect(advise(policy(), "build", "", [{...claude, model:"claude-opus-10-0"}]).choices).toEqual([]);
});

test("only eligible fallback, never a reviewer or forbidden model", () => {
  expect(advise(policy(), "build", "", [claude]).choices.map(c => c.model)).toEqual(["opus"]);
  expect(choose("build", route, "", {avoid:[{model:primary.model, jobs:["build"]}]}).choices[0].model).toBe("opus");
  expect(choose("build", {primary, reviewer: backup, evidence}, "", {rules:{minWeeklyFloorPct:55}}).choices).toEqual([]);
  expect(advise(policy(), "build", "", [{...codex, left:20}]).choices).toEqual([]);
});

test("weekly numbers must be recent, unexpired and valid, with shorter windows available", () => {
  const now = 10_000_000;
  const week = {used: 68, resetsAt: now + 5000};
  expect(remaining({at: now, sevenDay: week}, now)).toBe(32);
  for (const l of [undefined, {at:now}, {at:1, sevenDay:week}, {at:now, sevenDay:{...week, used:-1}},
    {at:now, sevenDay:{...week, resetsAt:now}}, {at:now, sevenDay:week, fiveHour:{...week, used:100}}])
    expect(remaining(l, now)).toBeUndefined();
});

test("ties use weekly headroom then measured speed, and admit a dead heat", () => {
  const tied = {...route, evidence:"All models 4/4. Test (1m31s) and Opus (2m10s)"};
  const data = policy("diagnose", tied);
  expect(choose("diagnose", tied).choices[0].model).toBe("opus");
  const equal = [{...codex, left:60}, claude];
  expect(advise(data, "diagnose", "", equal).choices[0].model).toBe(primary.model);
  expect(advise(policy("plan", {...route, evidence:"Tie"}), "plan", "", equal).reason).toContain("Tie");
});

test("require independent reviewers and both members of a critical pair", () => {
  expect(choose("review").choices).toEqual([]);
  expect(choose("review", route, "codex").choices.map(c => c.model)).toEqual(["opus"]);
  expect(choose("review", route, "opus").choices.map(c => c.model)).toEqual([primary.model]);
  const pair = {pair:[primary,backup], evidence};
  expect(choose("review-critical", pair, "human").choices).toHaveLength(2);
  for (const writer of ["", "codex", "opus", "unknown"])
    expect(choose("review-critical", pair, writer).choices).toEqual([]);
  expect(choose("review-critical", {...pair, pair:[primary,primary]}, "human").choices).toEqual([]);
});

test("the reason never credits another model's speed, and missing weekly usage stops advice", () => {
  expect(choose("build", {...route, evidence:"Opus fastest"}).reason).not.toContain("fastest");
  expect(advise(policy(), "build", "", [{...codex, left:undefined}]).reason).toContain("weekly limit");
  expect(advise(policy(), "build", "", [{...codex, efforts:["low"]}]).choices).toEqual([]);
  expect(advise(policy(), "build", "", [{...codex, left:79}]).choices).toHaveLength(1);
});

test("versioned suggestions need exact usage and exclude the reviewer's own family", () => {
  for (const family of ["opus", "sonnet"]) {
    const model = "claude-" + family + "-5-6";
    const older = model.replace("-6", "-5");
    expect(observedModel("claude", model, [older])).toBeUndefined();
    expect(observedModel("claude", model, [model + "-20261222[1m]"])).toBe(model);
    expect(observedModel("claude", family, [model, model + "[1m]"])).toBe(model);
    expect(observedModel("claude", model, [older, model])).toBe(model);
    expect(observedModel("claude", family, [older, model])).toBeUndefined();
    const pick = { ...claude, model, selector: model };
    const data = policy("review", { primary: pick, backup: primary, evidence });
    expect(advise(data, "review", family, [pick, codex]).choices.map(c => c.model)).toEqual([codex.model]);
    expect(advise(data, "review", "codex", [pick, codex]).choices[0]?.model).toBe(model);
  }
});
