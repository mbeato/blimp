# Chat view for Antigravity (agy) sessions — part 2: answer, live text, queued, errors

**Goal:** in the Mac app's chat view an Antigravity session can be worked without the terminal for the common cases: approve or refuse a command, answer agy's questions, see the reply while it is written, see and take back queued messages, and see why a reply failed. A session that was stopped or refused no longer shows as working.

**Facts this plan rests on:** the probe of 2026-12-11 against agy 1.5.28 (the builder's notes, `part2-probe.md` in the session scratchpad; the parts that matter are copied into `docs/DESIGN.md` by task 7). In short:

- An approval and a question are known from agy's own glog (`antigravityPending` in `src/antigravity.ts`: `{kind:"approval", tool, step}` or `{kind:"question", step}`).
- The call that waits is already in `transcript_full.jsonl`: a `PLANNER_RESPONSE` at step N with `tool_calls[i]`, and the waiting step is N+1+i. `run_command` has `args.CommandLine` and `args.toolSummary`; `ask_question` has `args.questions[] {question, options[], is_multi_select}` (an option is a string, or `{label, description}`).
- The approval screen: `Run this command?`, rows `1. Yes, run command`, `2. Yes, and always allow in this conversation for commands that start with '…'`, `3. … (Persist to settings.json)`, `4. No, cancel`. A bare digit answers at once, no Enter.
- The question screen: `Question k/n: …`, numbered rows, the last one `Write-in...`; multi-select rows read `[ ]`/`[x]`. A digit picks (single choice) or ticks (multi-select); `→` goes on; Enter submits; Write-in opens `Your answer:` and takes a paste, then Enter.
- The reply being written is on the screen only (the jsonl grows at step end): after `▸ Thought for Ns` and a blank line, indented two spaces, ending at the spinner line `<glyph>  Generating...`; the footer reads `esc to cancel`.
- A queued message is a line `▸ <text> (alt+m to send immediately)` above the box's top rule; the footer reads `Press up to edit queued messages`. Up moves it into the box; Ctrl+U empties the box. It is not in the log before its turn.
- After a refused command and after Esc, agy fires no Stop hook: the hook status file stays `working` while the conversation is `CASCADE_RUN_STATUS_IDLE`.
- Errors: `ERROR_MESSAGE` lines (`error`, sometimes `content`) and `PLANNER_RESPONSE.error`; safety-filter blocks and API/transport failures. A message from another conversation is a `SYSTEM_MESSAGE` whose inner text starts `[Message] … sender=<conversationId> priority=…` (a background task's is `sender=<conversationId>/task-N`).

## Decisions already made (do not reopen)

- The live text and the queued list are read off agy's **screen**, as for Claude (`src/draft.ts`). Not from agy's `conversations/<id>.db`: its payload is an undocumented binary format.
- The approval card offers three choices: run, always run in this conversation, don't run. agy's row 3 ("Persist to settings.json") is **never offered and never typed**.
- Only a `run_command` approval is answerable. Any other approval (its screen has never been seen), and anything that doesn't match what this plan describes, keeps today's card that sends the user to the terminal. When in doubt: not answerable.
- Changing the command before it runs (`tab Amend`, `ctrl+g`) and `alt+m` stay in the terminal.
- Background-task news (`sender=…/task-N`) and hook injections (`SYSTEM_SDK`) are not shown.

## Global constraints

- Work only in `/Users/mbeato/blimp-agy-chat` (branch `agy-chat`, already level with `mac-chat`). Never edit `/Users/mbeato/blimp` or `/Users/mbeato/blimp-chat`.
- `export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH"` first.
- Do not touch the live server (`~/.local/bin/blimpd`, its service), `~/.blimp` (except removing your own probe's status file) or live zmx sessions. Do not push, tag or release.
- Probes of real agy: private `ZMX_DIR`, a throwaway folder under the scratchpad, short prompts, back up `~/.gemini/antigravity-cli/settings.json` first and restore it byte for byte. Never pick row 3.
- Commits: one per task, `blimpd: …` / `App: …` / `Docs: …`, staged by file name. **No attribution lines of any kind** (no Co-Authored-By, no "Generated with"). Hard requirement from the owner.
- The repo is public. Tests, fixtures and docs must not contain the owner's conversation text, ids, account email, project names or home paths. agy's screen banner shows the account email: screen fixtures are written by hand from the shapes above, with made-up text, never pasted from a capture.
- Claude and GLM chat behaviour stays exactly as it is; their tests pass untouched. The phone app's socket (no `?draft=1`) gets no new frame types it didn't ask for.
- Match the code's style: small pure functions, comments that say what the user sees, no new dependencies.
- Test first for every pure function (`bun test test/<file>`), then the code.
- Stop and report instead of guessing if: a screen you need differs from the probe's; a step can't be made reliable (then that shape becomes "not answerable", say which); anything would need the live server or a live session.

## Task 1 — blimpd: a stopped or refused agy session is not "working"

**Files:** `src/sessions.ts`, `test/sessions.test.ts`.

Today a fresh hook wins over the conversation's status. Add: for an agy session whose state from the hook is `working`, when the conversation summary says `CASCADE_RUN_STATUS_IDLE` and its `updatedAt` is later than the hook's `at`, the state is `done` since `updatedAt`. A prompt just sent (hook newer than the conversation's last change) stays `working`.

Tests: hook working + IDLE newer → done; hook working + IDLE older → working; hook working + RUNNING → working; Claude sessions unchanged.

## Task 2 — blimpd: what a waiting agy asks, as a `Prompt`

**Files:** new `src/agyprompt.ts`, `src/sessions.ts`, new `test/agyprompt.test.ts`, fixtures under `test/fixtures/agyprompt/`.

**Produces:**

```ts
// The call that waits at `step`: the reply at N with tool_calls[i], N + 1 + i === step. Reads only the log's tail.
export function agyPendingCall(file: string, step: number): { name: string; args: any } | undefined;
// The rows of the approval or question on screen: [{ n, label, ticked? }], and for a question its "k/n" and whether
// the write-in field is open.
export function parseAgyApproval(screen: string): { command: string; rows: { n: number; label: string }[] } | undefined;
export function parseAgyQuestion(screen: string): { q: number; of: number; rows: { n: number; label: string; ticked?: boolean }[]; cursor?: number; writing?: boolean } | undefined;
// The Prompt the chat shows, or undefined for "send them to the terminal".
export function agyPrompt(p: AntigravityPending, call: { name: string; args: any } | undefined, screen: string): Prompt | undefined;
```

- Approval, `p.tool === "Bash"`, call is `run_command`, and the screen parses with the three rows found by their starts (`Yes, run command`, `Yes, and always allow in this conversation`, `No, cancel`) and the screen's command equal to the call's `CommandLine` (compare after squashing whitespace; the screen wraps): `{ kind: "permission", tool: "Bash", summary: toolSummary or "Run a command", input: readableInput-style redacted and cut CommandLine, options: ["Yes, run command", "Yes, and always allow in this conversation", "No, cancel"], keys: [their digits from the screen], answerable: true, risky: riskyCommand(CommandLine) }`. The row that contains `Persist to settings.json` is dropped whatever its number.
- Question, call is `ask_question`: `{ kind: "question", questions: [{ question, multiSelect: is_multi_select, options: [{ label, description? }] }], answerable }`. `answerable` is true only for the shapes task 3 can type reliably (see there).
- Anything else: undefined.
- In `sessions.ts`: for an agy session with `agyWait`, set `prompt` to `agyPrompt(...)` with `at` = a number that is the same for the whole wait and different for the next one (first time this session's step was seen pending; keep a small map, pruned like the others). The screen is read once per wait, as `promptFor` does for Claude. The row's `note` stays as it is. A session with no `prompt` keeps today's terminal card (the app's `chatPrompt`).

Tests: pairing a step with its call (one call, three calls, call not in the tail); the approval prompt from the fixture screen (keys `["1","2","4"]`); row 3 dropped even when the rows are renumbered; command mismatch → undefined; a non-Bash approval → undefined; single, multi-select and two-question prompts; options as strings and as objects.

## Task 3 — blimpd: answers typed into agy

**Files:** `src/answer.ts` (or a new `src/agyanswer.ts` it calls), `src/chatsocket.ts` (the guards that say "a Claude session"), `test/agyanswer.test.ts`.

First, with real agy in the private zmx folder, find out what the probe left open, and write it down for task 7:

1. A digit on a single-choice question that is not the last: does it move to the next question?
2. A digit on a single-choice **last** question of several: does it submit all, or select and wait for Enter?
3. Write-in on a question that is not the last: what does Enter do there?
4. Write-in on a multi-select question.
5. Esc ("Skip") at a question: what is logged.

Then:

- **Approval:** the existing one-pick path (`m.type === "answer"`, `m.pick`, `m.label`): same wait (`at`), same label, then, right before typing, read the screen again and require `parseAgyApproval` to show the same command and the row for that key. Type the bare digit, no Enter. Not matching: "the question changed".
- **Question:** steps like Claude's (`typed(t, id, keys, recheck)`), each typed only after the screen shows the place it expects (`Question k/n`, the row ticked, `Your answer:` open). Use what the five checks above showed. A shape that can't be made reliable is marked `answerable: false` in task 2 instead of typed blind.
- **Deny** (the card's Esc) and **Stop** keep working as in part 1.
- A message sent while agy asks is refused as for Claude ("… is asking …"), with agy's name.

Finish with a **live check** against real agy in the private folder, calling the same functions the socket calls (not a hand-typed key): approve (key for "Yes, run command"), always-in-conversation, don't run, a single-choice answer, a multi-select answer, a write-in. For each, say what the log showed afterwards.

## Task 4 — blimpd: the reply being written and the queued messages, off agy's screen

**Files:** new `src/agydraft.ts`, `src/chatsocket.ts` (`sendScreen`, the unqueue path), `test/agydraft.test.ts`.

**Produces:** `agyDraftFrom(screen): string | undefined`, `agyQueuedFrom(screen): string[]`, `agyBoxText(screen): string`, with the same meaning as `draftFrom`, `queuedFrom`, `boxText` in `src/draft.ts`.

- Draft: only while the footer says `esc to cancel` and a `Generating...` spinner line is there; the text between the last `▸ Thought for …` (or the last prompt line when there was no thinking) and the spinner line, the two-space indent removed, wrapped lines left as the screen has them (as Claude's draft is). No draft while a tool runs, an approval or a question is up, or agy only thinks (the spinner's thinking summary is not the reply). Check on real agy what the screen shows when a reply has no thinking, and when a reply follows a tool call.
- `sameStart(draft, logged)` compares against the logged Markdown: confirm it holds for agy's rendered text (headings without `#`, `•` bullets); extend it only if needed, without changing Claude's results.
- Queued: every `▸ <text> (alt+m to send immediately)` line above the box. Find out on real agy how several queued messages and a multi-line one look.
- Edit (take back): Up, wait until the queued lines are gone and the box has text, read it, empty the box with Ctrl+U (as many presses as it takes, bounded; check a multi-line message), send `unqueued`. If the screen doesn't follow: the same kind of error as Claude's ("… Open the terminal.").
- `sendScreen` picks the functions by harness. Frames, timing and the `?draft=1` rule stay as they are.

Tests: hand-written screens for thinking (no draft), writing (draft), done (no draft), an approval up (no draft), one and two queued lines, the box with text.

## Task 5 — blimpd: errors and messages from other conversations in the chat

**Files:** `src/agychat.ts`, `src/chat.ts` (the `ChatMessage` type), `test/agychat.test.ts`, the fixture.

- `ERROR_MESSAGE`, and a `PLANNER_RESPONSE` with an `error` and no content: one message that says why, in a person's words. A safety-filter block: "Gemini blocked this reply (safety filter)". Anything else: "Antigravity error: " plus the error's first line with URLs and addresses removed, cut to 200 characters.
- A refused command already shows on its tool row (the result's `ERROR`): make its output read "You declined this command", not agy's long instruction text to the model.
- A `SYSTEM_MESSAGE` from another conversation (`sender=<id>` with no `/task-N`): a folded "Message from another session" line with the content as its body.
- How they travel: look first at what the Claude path already has (an API-error line, `peerMessage` in `app/src/lib/chatrows.ts`) and reuse it if it fits without pretending the user typed something. Otherwise add one role, `{ role: "notice"; text: string; kind: "error" | "peer"; body?: string }`. An older app and the phone drop a role they don't know, which is the right fallback.

## Task 6 — App: the cards, the live text and the queued list for agy

**Files:** `app/src/lib/chatview.ts`, `app/src/lib/chat.ts`, `app/src/components/ChatView.tsx`, `PromptCard.tsx`, `ChatMessageView.tsx`, `app/src/styles/app.css` as needed, `app/e2e/chat-agy.spec.ts`, `app/e2e/helpers.ts`, unit tests beside the libs.

- With a `prompt` from blimpd the normal cards show (`chatPrompt` already prefers it); the words say Antigravity, not Claude. The permission card shows the command and the three choices; "Don't run" is not styled as the default.
- The draft and the Queued list show for agy as for Claude, with Edit.
- The new notice rows: an error as a quiet one-line notice in the conversation (not red text on a tint; follow the existing `.chat-notice` look), a peer message folded like Claude's.
- E2E with the fake agy session the part 1 spec uses, extended with a fake glog, a transcript with the waiting call, and a screen printed into the session: the approval card shows the command and types the right digit; a question is answered; the draft shows and gives way to the logged reply; a queued message is listed; an error notice shows; a session stopped (hook working, conversation IDLE) shows as not working.

## Task 7 — Docs

`docs/DESIGN.md` (the Antigravity chat section: what part 2 reads and types, the facts from both probes including the five checks of task 3, what stays in the terminal), `docs/MAC-CHECKLIST.md` (one entry per thing to try in the real app: approve, always, don't run, a question, live text, queued and Edit, an error line, Stop then the row is idle).

## Done means

- Root `bun test`, `cd app && bun test`, `bun run build`, `bun run e2e` all pass; say the counts.
- The live check of task 3 was run and its results are in the report, with anything that was left "not answerable" named.
- The report lists: every commit, what was probed and seen, what was only inferred, what is not covered.
