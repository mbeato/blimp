// Which session is on what (blimpd's work.ts): the words a row shows for its branch and its pull request.

import type { Session, Work } from "./api";

// The row tooltip's line about the branch.
export const branchLine = (s: Session) => (s.work?.branch ? `On branch ${s.work.branch}${s.work.worktree ? " (worktree)" : ""}` : undefined);

const CHECKS = { pass: "checks pass", fail: "checks fail", pending: "checks running" } as const;
const REVIEW = { required: "review waits", approved: "approved", changes: "changes asked" } as const;

// Home's words for the branch's pull request: the first open one, else the newest (the list is newest first).
// "PR #14 · checks fail · review waits", "PR #14 merged".
export function prWords(work: Work | undefined): string | undefined {
  const prs = work?.prs ?? [];
  const pr = prs.find((p) => p.state.toLowerCase() === "open") ?? prs[0];
  if (!pr) return undefined;
  const state = pr.state.toLowerCase();
  if (state !== "open") return `PR #${pr.number} ${state}`;
  return [`PR #${pr.number}`, pr.checks && CHECKS[pr.checks], pr.review && REVIEW[pr.review], pr.conflict && "conflicts"].filter(Boolean).join(" · ");
}
