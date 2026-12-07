import { expect, test } from "bun:test";
import type { Session } from "./api";
import { branchLine, place, prWords } from "./work";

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

test("place: the project by its repo's main folder for a worktree, else its checkout's top folder, else its folder; then the branch", () => {
  // a linked worktree: named by its repo, not by the worktree's own folder
  expect(place(s("wt", { dir: "/home/u/web-eng-12", work: { branch: "eng-12", root: "/home/u/web-eng-12", worktree: true, main: "/home/u/web" } }))).toBe("web · eng-12");
  // a subfolder of a checkout
  expect(place(s("sub", { dir: "/home/u/web/app", work: { root: "/home/u/web" } }))).toBe("web");
  // not a repo
  expect(place(s("plain", { dir: "/home/u/notes" }))).toBe("notes");
  expect(place(s("helper", { dir: "/home/u/.blimp/assistant", assistant: true, work: { branch: "main" } }))).toBe("Assistant · main");
  // the server's home folder, when the caller names it, is ~
  expect(place(s("home", { dir: "/home/u" }), "/home/u")).toBe("~");
  expect(place(s("home", { dir: "/home/u" }))).toBe("u");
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
  // a state this app doesn't know reads as open, as the phone has it
  expect(prWords({ prs: [pr(14, "DRAFT", { checks: "pass" })] })).toBe("PR #14 · checks pass");
  expect(prWords({ prs: [pr(14, "")] })).toBe("PR #14");
  expect(prWords({ prs: [] })).toBeUndefined();
  expect(prWords({ branch: "x" })).toBeUndefined();
  expect(prWords(undefined)).toBeUndefined();
});
