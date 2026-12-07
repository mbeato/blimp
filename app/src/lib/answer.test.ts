import { expect, test } from "bun:test";
import type { Prompt } from "./api";
import { answerBody, choices, failureWords, promptWait, rowAnswer, stopBody } from "./answer";

// The same cases as the phone's (ios/BlimpKit/Tests/BlimpKitTests/PromptChoicesTests.swift), plus trust.

const permission = (options: string[], at = 10_000, tool = "Bash"): Prompt => ({ kind: "permission", at, answerable: true, tool, summary: "Ran `git push`", options });
const q = (question: string, multi = false) => ({ question, multiSelect: multi, options: [{ label: "A" }, { label: "B" }] });
const question = (qs: ReturnType<typeof q>[]): Prompt => ({ kind: "question", at: 1, answerable: true, questions: qs });
const trust: Prompt = { kind: "trust", at: 1, answerable: true, folder: "/w/new", options: ["Yes, I trust this folder", "No, exit"] };

test("the buttons wait for the real options until blimpd stops looking", () => {
  const fallback = permission(["Yes", "No"]);
  expect(promptWait(fallback, 10_000)).toBe(2500);
  expect(promptWait(fallback, 11_000)).toBe(1500);
  expect(promptWait(fallback, 12_499)).toBe(1);
  expect(promptWait(fallback, 12_500)).toBe(0);
  expect(promptWait(fallback, 13_000)).toBe(0);
  // the Mac's clock behind the server's: never longer than blimpd looks
  expect(promptWait(fallback, 1000)).toBe(2500);
  // the screen's options are in, or nothing to read: no wait
  expect(promptWait(permission(["Yes", "Yes, and don't ask again for git commands", "No"]), 10_000)).toBe(0);
  expect(promptWait(question([q("Which?")]), 0)).toBe(0);
  expect(promptWait(trust, 0)).toBe(0);
});

test("choices: a permission's options, one single-choice question's labels, trust's options; else none", () => {
  expect(choices(permission(["Yes", "No"]))).toEqual(["Yes", "No"]);
  expect(choices(question([q("Which?")]))).toEqual(["A", "B"]);
  expect(choices(question([q("Which?"), q("And?")]))).toEqual([]);
  expect(choices(question([q("Which?", true)]))).toEqual([]);
  expect(choices(trust)).toEqual(["Yes, I trust this folder", "No, exit"]);
  expect(choices({ kind: "other", answerable: false })).toEqual([]);
  expect(choices({ kind: "permission" })).toEqual([]);
});

test("a Needs you row answers what fits in a row and opens the session for the rest", () => {
  expect(rowAnswer(permission(["Yes", "No"]))).toEqual({ kind: "allowDeny", allow: 0, deny: 1 });
  // "don't ask again" is never offered: Allow is option 0, Deny the last "No"
  expect(rowAnswer(permission(["Yes", "Yes, and don't ask again", "No, and tell Claude what to do differently"]))).toEqual({ kind: "allowDeny", allow: 0, deny: 2 });
  // no "No": Deny is Esc
  const maybe = rowAnswer(permission(["Yes", "Maybe"]));
  expect(maybe).toMatchObject({ kind: "allowDeny", allow: 0 });
  expect(maybe.kind === "allowDeny" && maybe.deny).toBeUndefined();
  expect(rowAnswer(permission(["Yes", "No"], 1, "ExitPlanMode"))).toEqual({ kind: "open", label: "Review plan" });
  expect(rowAnswer(permission([]))).toEqual({ kind: "open", label: "Answer" });
  expect(rowAnswer(question([q("Which?")]))).toEqual({ kind: "chips", labels: ["A", "B"] });
  expect(rowAnswer(question([q("Which?"), q("And?")]))).toEqual({ kind: "open", label: "Answer (2)" });
  expect(rowAnswer(question([q("Which?", true)]))).toEqual({ kind: "open", label: "Answer" });
  expect(rowAnswer({ kind: "other", answerable: false })).toEqual({ kind: "none" });
  expect(rowAnswer(undefined)).toEqual({ kind: "none" });
});

test("not answerable from here (an older blimpd says nothing): no buttons", () => {
  expect(rowAnswer({ ...question([q("Which?")]), answerable: false })).toEqual({ kind: "none" });
  expect(rowAnswer({ kind: "permission", summary: "Ran `ls`" })).toEqual({ kind: "none" });
});

test("trust: the row trusts the folder (the Yes option); No, exit isn't offered", () => {
  expect(rowAnswer(trust)).toEqual({ kind: "trust", yes: 0 });
  expect(rowAnswer({ ...trust, options: ["No, exit", "Yes, I trust this folder"] })).toEqual({ kind: "trust", yes: 1 });
  // no Yes to pick: answered in the session, as the phone does
  expect(rowAnswer({ ...trust, options: [] })).toEqual({ kind: "open", label: "Answer" });
});

test("an answer is for the wait it was given on: its time, the pick and the pick's words", () => {
  const p = permission(["Yes", "Yes, and don't ask again", "No"], 4242);
  const a = answerBody(p, 2);
  expect(a).toMatchObject({ at: 4242, pick: 2, label: "No" });
  expect(a.id).toMatch(/^[0-9a-f-]{36}$/);
  expect(answerBody(p, 0).id).not.toBe(a.id);
  expect(answerBody(trust, 0)).toMatchObject({ at: 1, pick: 0, label: "Yes, I trust this folder" });
  expect(answerBody(question([q("Which?")]), 1)).toMatchObject({ pick: 1, label: "B" });
  const s = stopBody(p);
  expect(s).toMatchObject({ stop: true, at: 4242 });
  expect(s.id).toMatch(/^[0-9a-f-]{36}$/);
});

test("blimpd's refusals read as what to do", () => {
  expect(failureWords("the question changed")).toBe("The question changed. Open it to answer.");
  expect(failureWords("the session ended")).toBe("That session ended.");
  // the session ended just before: blimpd's 404 for a name it doesn't have
  expect(failureWords("no session named blimp-4")).toBe("That session ended.");
  // a blimpd older than 0.3 has no answer route
  expect(failureWords("not found")).toBe("This server's blimpd is too old to answer from here. Update it, or open the session.");
  expect(failureWords("stopped: Claude's screen didn't show the review. Finish it on the Mac.")).toBe("Stopped part way. Open it to answer again.");
  expect(failureWords("Claude is asking something. Answer it first.")).toBe("Not sent: Claude is asking something. Answer it first.");
});
