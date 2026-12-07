import { expect, test } from "bun:test";
import type { Prompt } from "./api";
import { answerBody, buttonsChange, buttonsState, choices, failureWords, promptWait, rowAnswer, rowTimes, stopBody, type RowTimes } from "./answer";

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

// A row's times as HomeList keeps them, render by render: each (place, now) in turn.
const timesAt = (p: Prompt, renders: [number, number][]) => renders.reduce<RowTimes | undefined>((t, [place, now]) => rowTimes(t, p, place, now), undefined)!;

test("a row's buttons show 2.5 s after this Mac first saw the wait at the most, whatever the server's clock says", () => {
  // the server's clock 90 s ahead of the Mac's: prompt.at is in the Mac's future
  const ahead = permission(["Yes", "No"], 100_000);
  expect(buttonsState(ahead, timesAt(ahead, [[0, 10_000]]), 10_000)).toBe("hidden");
  expect(buttonsState(ahead, timesAt(ahead, [[0, 10_000], [0, 12_499]]), 12_499)).toBe("hidden");
  expect(buttonsState(ahead, timesAt(ahead, [[0, 10_000], [0, 12_500]]), 12_500)).not.toBe("hidden");
  // the clocks agree: once blimpd has had its 2.5 s
  const p = permission(["Yes", "No"], 10_000);
  expect(buttonsState(p, timesAt(p, [[0, 10_200], [0, 12_499]]), 12_499)).toBe("hidden");
  expect(buttonsState(p, timesAt(p, [[0, 10_200], [0, 12_500]]), 12_500)).not.toBe("hidden");
});

test("a row's buttons are off for 0.6 s once they first show, so a click meant for what was there can't answer", () => {
  const p = permission(["Yes", "No"], 10_000);
  const t = timesAt(p, [[0, 10_000], [0, 12_550]]);
  expect(t.shown).toBe(12_550);
  expect(buttonsState(p, t, 12_550)).toBe("off");
  expect(buttonsState(p, t, 13_149)).toBe("off");
  expect(buttonsState(p, t, 13_150)).toBe("on");
  // the real options read part way: they show then, off at first
  const real = permission(["Yes", "Yes, and don't ask again", "No"], 10_000);
  const r = rowTimes(timesAt(p, [[0, 10_000]]), real, 0, 11_000);
  expect(buttonsState(real, r, 11_000)).toBe("off");
  expect(buttonsState(real, r, 11_600)).toBe("on");
  // a new prompt in the row (another wait, so new times), or one first seen long after it began: off at first too
  const later = question([q("Which?")]);
  expect(buttonsState(later, rowTimes(undefined, later, 0, 50_000), 50_000)).toBe("off");
  expect(buttonsState(later, rowTimes(undefined, later, 0, 50_000), 50_600)).toBe("on");
});

test("a row's buttons are off for 0.6 s after the row moves in Needs you (a row above it left)", () => {
  const p = permission(["Yes", "No"], 10_000);
  const t = timesAt(p, [[1, 10_000], [1, 13_000]]);
  expect(buttonsState(p, t, 20_000)).toBe("on");
  const moved = rowTimes(t, p, 0, 20_000);
  expect(buttonsState(p, moved, 20_000)).toBe("off");
  expect(buttonsState(p, moved, 20_599)).toBe("off");
  expect(buttonsState(p, moved, 20_600)).toBe("on");
  // in the same place: nothing new
  expect(rowTimes(moved, p, 0, 30_000)).toBe(moved);
});

test("the next time a row's buttons change by time alone, to draw it again then", () => {
  const p = permission(["Yes", "No"], 10_000);
  // hidden: when blimpd has had its time, or 2.5 s after first seen, the sooner
  expect(buttonsChange(p, timesAt(p, [[0, 10_400]]), 10_400)).toBe(12_500);
  const ahead = permission(["Yes", "No"], 100_000);
  expect(buttonsChange(ahead, timesAt(ahead, [[0, 10_000], [0, 11_000]]), 11_000)).toBe(12_500);
  // off: when it turns on
  expect(buttonsChange(p, timesAt(p, [[0, 10_000], [0, 12_550]]), 12_700)).toBe(13_150);
  // on: never
  expect(buttonsChange(p, timesAt(p, [[0, 10_000], [0, 12_550]]), 14_000)).toBeUndefined();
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
