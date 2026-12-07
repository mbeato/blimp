// Which session is on what (blimpd's work.ts): the words a row shows for its branch and its pull request.

import type { Session, Work } from "./api";
import { baseName } from "./files";

// The row tooltip's line about the branch.
export const branchLine = (s: Session) => (s.work?.branch ? `On branch ${s.work.branch}${s.work.worktree ? " (worktree)" : ""}` : undefined);

// Where a session is: its project, "Assistant" for the assistant's session, then " · <branch>". The project is the
// last part of a linked worktree's main folder (work.main), else of its checkout's top folder, else of its folder, so
// a worktree or a subfolder is named by its repo. home: the server's home folder, shown as ~ (Home's list names it).
// The phone's is the same (ios/BlimpKit WorkText.swift, place).
export function place(s: Session, home?: string): string {
  const folder = s.work?.main ?? s.work?.root ?? s.dir;
  const project = s.assistant ? "Assistant" : home && folder === home ? "~" : baseName(folder) || folder;
  return s.work?.branch ? `${project} · ${s.work.branch}` : project;
}

const CHECKS = { pass: "checks pass", fail: "checks fail", pending: "checks running" } as const;
const REVIEW = { required: "review waits", approved: "approved", changes: "changes asked" } as const;

// The pull request Home names: the first open one, else the newest (the list is newest first).
export const shownPr = (work: Work | undefined) => work?.prs?.find((p) => p.state.toLowerCase() === "open") ?? work?.prs?.[0];

// Home's words for that pull request: "PR #14 · checks fail · review waits", "PR #14 merged", "PR #14 closed". Any
// other state reads as open, as the phone has it (ios/BlimpKit WorkText.swift, pr).
export function prWords(work: Work | undefined): string | undefined {
  const pr = shownPr(work);
  if (!pr) return undefined;
  const state = pr.state.toLowerCase();
  if (state === "merged" || state === "closed") return `PR #${pr.number} ${state}`;
  return [`PR #${pr.number}`, pr.checks && CHECKS[pr.checks], pr.review && REVIEW[pr.review], pr.conflict && "conflicts"].filter(Boolean).join(" · ");
}
