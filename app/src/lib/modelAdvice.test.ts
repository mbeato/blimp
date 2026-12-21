import { expect, test } from "bun:test";
import { describeAdvice, sessionWriter } from "./modelAdvice";

const first = {kind:"codex", model:"gpt-7-test", label:"Test"};
const second = {kind:"claude", model:"opus", label:"Opus"};
const answer = { choices:[first,second], reason:"Local evaluations favor it." };

test("shared checks filter the exact model before showing advice and never reuse the winner's reason", async () => {
  const checks: string[] = [];
  const verify = async (kind: string, model: string) => {
    checks.push(kind + "/" + model);
    if (kind === "codex") throw Error("private login");
  };
  expect(await describeAdvice(answer, "build", verify)).toBe("Try Opus. The first choice isn’t available on this account.");
  expect(checks).toEqual(["codex/gpt-7-test", "claude/opus"]);
  expect(await describeAdvice(answer, "review-critical", verify)).not.toMatch(/Test|Opus|private login/);
  expect(await describeAdvice(answer, "build")).toContain("Fallback: Opus");
  expect(await describeAdvice(answer, "review-critical")).toContain("Test and Opus");
});

test("review excludes the writer across Claude aliases and handles unknown sessions conservatively", () => {
  expect(sessionWriter("claude", "claude-opus-9-1[1m]")).toBe("opus");
  expect(sessionWriter("claude", "fable")).toBe("fable");
  expect(sessionWriter("claude")).toBe("claude");
  expect(sessionWriter("codex", "gpt-7-test")).toBe("codex");
});
