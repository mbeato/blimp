// Which session is on what (blimpd's work.ts): the words a row shows for its branch and its pull request.

import type { Session, Work } from "./api";

// The row tooltip's line about the branch.
export const branchLine = (s: Session) => (s.work?.branch ? `On branch ${s.work.branch}${s.work.worktree ? " (worktree)" : ""}` : undefined);

const CHECKS = { pass: "checks pass", fail: "checks fail", pending: "checks running" } as const;
const REVIEW = { required: "review waits", approved: "approved", changes: "changes asked" } as const;

// The pull request Home names: the first open one, else the newest (the list is newest first).
export const shownPr = (work: Work | undefined) => work?.prs?.find((p) => p.state.toLowerCase() === "open") ?? work?.prs?.[0];

// Home's words for that pull request: "PR #14 · checks fail · review waits", "PR #14 merged".
export function prWords(work: Work | undefined): string | undefined {
  const pr = shownPr(work);
  if (!pr) return undefined;
  const state = pr.state.toLowerCase();
  if (state !== "open") return `PR #${pr.number} ${state}`;
  return [`PR #${pr.number}`, pr.checks && CHECKS[pr.checks], pr.review && REVIEW[pr.review], pr.conflict && "conflicts"].filter(Boolean).join(" · ");
}
