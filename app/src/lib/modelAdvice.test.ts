import { expect, test } from "bun:test";
import { detectJob, eligibleAdvice, reviewWriter, sessionWriter } from "./modelAdvice";

test("classifies the request, not examples in a paste or mentions of a build", () => {
  for (const [text, expected] of [
    ["can you plan the release?", "plan"],
    ["Write a handoff for this feature", "plan"],
    ["implement the new channel picker", "build"],
    ["Please build the new composer from this spec", "build"],
    ["Implement a production-critical migration", "build-critical"],
    ["review this diff for regressions", "review"],
    ["please do a critical review of this patch", "review-critical"],
    ["optimize the search index", "optimize"],
    ["make the sidebar load faster", "optimize"],
    ["why is the build failing on mac?", "diagnose"],
    ["debug this crash\n\nreview and plan", "diagnose"],
    ["fix the failing WebKit test", "diagnose"],
    ["write tests for channel creation", "build"],
    ["read notes/HANDOFF-phase.md and do it", "build"],
    ["why am i getting this when i open settings?", "diagnose"],
    ["Help me figure out why this takes forever", "diagnose"],
    ["How should we approach the migration?", "plan"],
    ["the build keeps failing in CI", "diagnose"],
  ]) expect(detectJob(text)).toBe(expected);
});

test("quiet on conversation, commands, explicit choices and uncertain requests", () => {
  for (const text of ["", "hi", "do it", "nice build", "the plan looks good", "review", "don't build this",
    "what did you change?", "is the build done?", "build looks good", "plan is fine", "review is done", "/review this", "!build app", "@codex implement search",
    "use Opus to review this", "implement this @codex", "build the app with Fable", "thanks\n\n```\nimplement search\n```"])
    expect(detectJob(text)).toBeUndefined();
});

const first = {kind:"codex", model:"gpt-7-test", label:"Test"};
const second = {kind:"claude", model:"opus", label:"Opus"};
const answer = { choices:[first,second], reason:"Local evaluations favor it." };

test("shared checks filter the exact model and never reuse the winner's reason", async () => {
  const checks: string[] = [];
  const verify = async (kind: string, model: string) => {
    checks.push(kind + "/" + model);
    if (kind === "codex") throw Error("private login");
  };
  const result = await eligibleAdvice(answer, "build", verify);
  expect(result?.choices).toEqual([second]);
  expect(result?.reason).not.toContain("favor");
  expect(checks).toEqual(["codex/gpt-7-test", "claude/opus"]);
  expect(await eligibleAdvice(answer, "review-critical", verify)).toBeUndefined();
  expect((await eligibleAdvice(answer, "build"))?.choices).toEqual([first]);
  expect((await eligibleAdvice(answer, "review-critical"))?.choices).toEqual([first, second]);
  expect(await eligibleAdvice({choices:[], reason:"Choose manually."}, "build")).toBeUndefined();
  expect(await eligibleAdvice({...answer, reason:"Tie in local tests."}, "build")).toBeUndefined();
});

test("an independent second reviewer is optional and optimization only suggests one model", async () => {
  const review = { choices: [second, first], reason: "Local evaluation" };
  expect((await eligibleAdvice(review, "review"))?.choices).toEqual([second, first]);
  const onlyClaude = async (kind: string) => {
    if (kind === "codex") throw Error("unavailable");
  };
  expect((await eligibleAdvice(review, "review", onlyClaude))?.choices).toEqual([second]);
  expect((await eligibleAdvice(answer, "optimize"))?.choices).toEqual([first]);
});

test("review excludes the writer across Claude aliases and handles unknown sessions conservatively", () => {
  expect(sessionWriter("claude", "claude-opus-9-1[1m]")).toBe("opus");
  expect(sessionWriter("claude", "fable")).toBe("fable");
  expect(sessionWriter("claude")).toBe("claude");
  expect(sessionWriter("codex", "gpt-7-test")).toBe("codex");
});

test("channel reviews need an identifiable writer", () => {
  expect(reviewWriter("review the changes Codex wrote")).toBe("codex");
  expect(reviewWriter("review Sonnet 5.6’s patch")).toBe("sonnet");
  expect(reviewWriter("review Opus’s patch")).toBe("opus");
  expect(reviewWriter("review this implementation by Astra")).toBe("codex");
  expect(reviewWriter("review this code I wrote")).toBe("human");
  expect(reviewWriter("review the changes")).toBeUndefined();
});
