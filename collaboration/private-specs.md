# Private drafting and coding workflows

Write your request once in a personal desktop chat. For a plan, document or focused code change, Blimp can suggest **Run with review** above the message box. It picks the first eligible pair for the task and shows both models, the turn limit and any files it would use. Dismissing the suggestion keeps your text. **Enter** and **Send** still send a normal chat message.

Blimp matches your request locally. The private server checks model availability and supplies project filenames for code requests. These checks send no draft to either model. If the models are unavailable or the files are unclear, the review suggestion stays hidden.

Click **Run with review** once to use the current message as the brief. This authorizes up to three model turns, which may count against your subscriptions or incur charges. Blimp clears that message once it confirms the run was saved.

## What each model receives

| Turn | Document | Code change |
| --- | --- | --- |
| First | The brief | The brief and the selected committed files |
| Review | The brief and draft | The brief and the actual Git patch |
| One optional correction | The original writer gets the brief, draft and findings | The original builder gets the brief, patch, updated files and findings |

Acceptance ends the run after two turns. A request for concrete corrections allows one more turn. A revision or fix has **not been reviewed again**. A question, unavailable account, missing evidence, invalid edit or uncertain delivery stops automation. Blimp never replays an interrupted turn. Use **Stop spec** or **Stop build** to cancel. A provider may already have received the current request.

Completed results appear above the empty message box. Open a draft, patch, review or correction to see its contents and **Run history**. No workflow turns are posted to a channel or added to chat history. Results stay on the private daemon. Anyone with the same desktop credential has the same access. Project daemons and shared chat cannot use these endpoints.

## Building a patch

Start the private chat at a Git repository root. Blimp matches filenames and file mentions in the request. It can also match a unique module name. For example, “Fix the channel picker” can select `ChannelPicker.tsx`. If you ask to add tests, Blimp can include a matching test file or propose a new JavaScript or TypeScript test next to the source. A leading `+` marks a proposed new file.

Check the proposed paths before clicking. Hover over them to see the repository and commit. Tracked files can contain secrets. Blimp reads up to 12 files totaling 96 KiB of UTF-8 text from the confirmed commit. Local edits and untracked contents stay out of the request. Hidden paths, symbolic links and several common key formats are rejected. If the checkout or commit changes before you click, Blimp stops and checks again.

The model returns literal edits. Blimp requires unique matches and applies them in a separate Git working directory with only the selected files, no remote and no connection to the source repository’s Git directory. **Copy patch** copies the complete patch against the starting commit. Each patch shows its own working directory, so the first proposal stays available after a fix. Inspect and test the change yourself before applying it. The workflow never runs generated code, commits, pushes, merges or deploys.

## Provider requirements

The private daemon needs Linux, working user namespaces, Bubblewrap at `/usr/bin/bwrap`, supported native clients and a valid local evaluation policy. The build also needs Git. An unsupported host can still use ordinary chat. The current clients are [Claude Code](https://code.claude.com/docs/en/cli-reference) and [Codex exec](https://developers.openai.com/codex/noninteractive/). A Claude family or Codex can write or build. Only a different Claude family can review.

The daemon checks the exact tested version, provider login, recent successful usage and weekly headroom on every turn. The reserve is at least 20%. A model, login or executable change invalidates the selection. There is no automatic substitution. The client runs with a fresh profile and no checkout or shell. A read-only snapshot of its own login is supplied over anonymous pipes, without a usable refresh token. The client has network access for the provider request. Blimp rejects tool events, incomplete results and reported model changes. Codex events do not always identify the serving model.

## Verification and live limits

With the repository dependencies, zmx, Chromium and the Linux tools above installed, run these local checks from the repository root.

- `bun test test/specRuns.test.ts test/buildRun.test.ts test/workflowProvider.test.ts test/modelAdvice.test.ts` exercises the turn limits, stops, restarts, model eligibility and patch boundaries.
- `cd app && bun test src/lib/reviewSuggestion.test.ts src/lib/modelAdvice.test.ts` checks request detection and file matching.
- `bun collaboration/workflow-check.ts` compiles two stand-in clients and runs the real selection, isolation, review and correction path with disposable logins.
- `(cd app && bun run build) && bun collaboration/run-on-check.ts` exercises the renderer, two personal daemons and a separate linked profile. Set `SPEC_VIDEO` to a private directory for the recording.

The recorded runs use simulated providers and a simulated desktop bridge. The installed clients were checked offline. No live model quality, subscription charging, provider-side routing or cancellation has been verified. For a separately approved first live run, use a non-sensitive brief, confirm both models and the three-turn limit, and compare the saved results with the provider’s usage history before trying code.
