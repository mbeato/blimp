# Private spec rehearsal

Open an existing private chat in the desktop app. Type a short brief, choose **Draft & review**, and check the destination and both models. The brief is editable. Cancel leaves the message box intact. Only **Start draft & review** starts a run.

The writer gets the brief. The independent reviewer gets the brief and draft. Acceptance ends the run after two turns. A request for specific changes gives the same writer one last turn with the findings. Open **Revision** to see the document and any unresolved findings. The revision has not been checked again.

Use **Stop spec** to cancel outstanding work. A question, a change in eligibility, or an uncertain result ends automation. Inspect the saved results and make the next decision manually. Nothing is added to the transcript or sent to a channel.

## What the demo covers

The local recording shows a synthetic reading-list spec, one review, one revision and reopening the results. The ordinary production renderer talks to two disposable personal daemons through a simulated desktop bridge. The machine names are fixture labels. All responses, usage and accounts are synthetic.

With dependencies, zmx and Playwright Chromium available, run `(cd app && bun run build) && bun collaboration/run-on-check.ts` from the repository root. Set `SPEC_VIDEO` to a private directory to record the browser rehearsal. Run `bun test test/specRuns.test.ts` for the transition and call-count checks.

## Limits

- The normal daemon has no approved document provider. The rehearsal injects a deterministic function with no shell, editor, project, or network tools. The existing terminal worker permits edits. It cannot be used as a fallback.
- Only different Claude families qualify in the simulation. The approved choice binds the exact versions, effort, account and daemon. Neither Codex nor Antigravity is enabled for these turns.
- Access follows the private desktop daemon. A separate desktop login cannot use another daemon’s credentials. This assumes distinct private profiles. Anyone holding the same desktop credential has the same access.
- Results are local to the parent conversation. Reopen that chat to see them. There is no automatic resume, publishing, or background retry. The simulator tests delivery and isolation, not writing quality or provider billing.

## Proposed supervised trial

First verify a restricted adapter in a disposable profile with a stand-in executable. Require a single turn with no tools, hooks, ambient instructions, fallback model or alternate login. Check that changing login during dispatch blocks delivery and that an attempted tool invocation cannot touch a sentinel file. Keep the provider unavailable until these checks pass.

With separate approval for a live trial, pick one non-sensitive brief and two eligible models. Have the owner confirm the destination and maximum of three turns. Compare the saved draft, review and revision with the provider’s turn count. Stop for unexpected access, a model change, a duplicate request, or any uncertain result. Ask whether the review found a concrete omission and whether the final document is useful. Keep the documents private.
