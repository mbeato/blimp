# Private drafting and coding workflows

Type a brief in an existing personal desktop chat. Choose **Draft & review** for a document or **Build & review** for a code change. Check the private destination and choose the writer or builder and the reviewer. The brief is editable. Cancel keeps the original message in the composer.

Only the final **Start** button authorizes model calls. The selected providers can charge for those calls or count them against your subscription. Sending an ordinary message, accepting a model suggestion or opening a dialog never starts a workflow.

## What each model receives

| Turn | Draft & review | Build & review |
| --- | --- | --- |
| First | The brief | The brief and the selected committed files |
| Review | The brief and draft | The brief and the actual Git patch |
| One optional correction | The original writer gets the brief, draft and findings | The original builder gets the brief, patch, updated files and findings |

Acceptance ends the run after two turns. A request for concrete corrections allows one more turn. A revision or fix has **not been reviewed again**. A question, unavailable account, missing evidence, invalid edit or uncertain delivery stops automation. Blimp never replays an interrupted turn. Use **Stop spec** or **Stop build** to cancel. A provider may already have received the current request.

Open the result buttons above the composer to see the draft, patch, review or correction. **Run history** lists earlier results for this conversation. No workflow turns are posted to a channel or added to chat history. Results stay on the private daemon. Anyone with the same desktop credential has the same access. Project daemons and shared chat cannot use these endpoints.

## Building a patch

Start the private chat at a Git repository root. Check the path and commit in the dialog. Enter up to 12 paths relative to that root, one per line. Prefix a new file with `+`, for example `+src/total.test.ts`. Use only code you want the selected models to see. Tracked files can still contain secrets. The selection must fit in 96 KiB of UTF-8 text. Hidden paths, symbolic links and several common key formats are rejected.

Blimp reads the selected blobs from the confirmed commit. Local edits and untracked files stay out of the request. If the checkout or commit changes before confirmation, reopen the dialog to check the new base.

The model returns literal edits. Blimp requires unique matches and applies them in a separate Git working directory with only the selected files, no remote and no connection to the source repository’s Git directory. **Copy patch** copies the complete patch against the starting commit. Each patch shows its own working directory, so the first proposal stays available after a fix. Inspect and test the change yourself before applying it. The workflow never runs generated code, commits, pushes, merges or deploys.

## Provider requirements

The private daemon needs Linux, working user namespaces, Bubblewrap at `/usr/bin/bwrap`, supported native clients and a valid local evaluation policy. The build also needs Git. An unsupported host can still use ordinary chat. The current clients are [Claude Code](https://code.claude.com/docs/en/cli-reference) and [Codex exec](https://developers.openai.com/codex/noninteractive/). A Claude family or Codex can write or build. Only a different Claude family can review.

The daemon checks the exact tested version, provider login, recent successful usage and weekly headroom on every turn. The reserve is at least 20%. A model, login or executable change invalidates the selection. There is no automatic substitution. The client runs with a fresh profile and no checkout or shell. A read-only snapshot of its own login is supplied over anonymous pipes, without a usable refresh token. The client has network access for the provider request. Blimp rejects tool events, incomplete results and reported model changes. Codex events do not always identify the serving model.

## Verification and live limits

With the repository dependencies, zmx, Chromium and the Linux tools above installed, run these local checks from the repository root.

- `bun test test/specRuns.test.ts test/buildRun.test.ts test/workflowProvider.test.ts test/modelAdvice.test.ts` exercises the turn limits, stops, restarts, model eligibility and patch boundaries.
- `bun collaboration/workflow-check.ts` compiles two stand-in clients and runs the real selection, isolation, review and correction path with disposable logins.
- `(cd app && bun run build) && bun collaboration/run-on-check.ts` exercises the renderer, two personal daemons and a separate linked profile. Set `SPEC_VIDEO` to a private directory for the recording.

The recorded runs use simulated providers and a simulated desktop bridge. The installed clients were checked offline. No live model quality, subscription charging, provider-side routing or cancellation has been verified. For a separately approved first live run, use a non-sensitive brief, confirm both models and the three-turn limit, and compare the saved results with the provider’s usage history before trying code.
