import { expect, test } from "bun:test";
import type { Session } from "./api";
import { branchLine, prWords } from "./work";

const s = (name: string, extra: Partial<Session> = {}): Session => ({
  name,
  kind: "claude",
  pid: 1,
  clients: 0,
  created: 1,
  dir: "/p",
  cmd: "claude",
  title: `${name} title`,
  status: "idle",
  state: "done",
  ...extra,
});

test("the row tooltip names the branch, and says when its checkout is a worktree", () => {
  expect(branchLine(s("a", { work: { branch: "feat/x" } }))).toBe("On branch feat/x");
  expect(branchLine(s("a", { work: { branch: "feat/x", root: "/p-wt", worktree: true } }))).toBe("On branch feat/x (worktree)");
  expect(branchLine(s("a", { work: { root: "/p" } }))).toBeUndefined();
  expect(branchLine(s("a"))).toBeUndefined();
});

const pr = (number: number, state: string, extra: object = {}) => ({ number, title: `PR ${number}`, state, url: `https://x/pull/${number}`, ...extra });

test("an open pull request says its checks, then its review, then a conflict, each only when gh said", () => {
  expect(prWords({ prs: [pr(14, "OPEN", { checks: "fail", review: "required" })] })).toBe("PR #14 · checks fail · review waits");
  expect(prWords({ prs: [pr(14, "OPEN", { checks: "pass", review: "approved", conflict: true })] })).toBe("PR #14 · checks pass · approved · conflicts");
  expect(prWords({ prs: [pr(14, "open", { checks: "pending", review: "changes" })] })).toBe("PR #14 · checks running · changes asked");
  expect(prWords({ prs: [pr(14, "OPEN", { conflict: true })] })).toBe("PR #14 · conflicts");
  expect(prWords({ prs: [pr(14, "OPEN")] })).toBe("PR #14");
});

test("the first open pull request, else the newest; merged and closed say so", () => {
  expect(prWords({ prs: [pr(15, "CLOSED"), pr(14, "OPEN", { checks: "pass" })] })).toBe("PR #14 · checks pass");
  expect(prWords({ prs: [pr(15, "MERGED"), pr(14, "CLOSED")] })).toBe("PR #15 merged");
  expect(prWords({ prs: [pr(14, "Closed")] })).toBe("PR #14 closed");
  expect(prWords({ prs: [] })).toBeUndefined();
  expect(prWords({ branch: "x" })).toBeUndefined();
  expect(prWords(undefined)).toBeUndefined();
});
