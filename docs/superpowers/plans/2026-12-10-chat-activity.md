# Chat view: show what is running (agents, background jobs), not a bare "Working…"

**Why:** in the chat, a session that runs subagents or background jobs shows only "Working…" with a pulsing dot, or nothing at all when Claude's turn has ended and jobs still run. Max found this confusing. The chat must say what is running.

**Where:** worktree `/Users/mbeato/blimp-chat`, branch `mac-chat`. App only (`app/`). No server change: the data is already there. Do not push, do not install, do not touch `/Users/mbeato/blimp`.

**Shell:** `export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH"`.

## What the app already has

- `Session.jobs?: Job[]` (`app/src/lib/api.ts`): background work Claude started: `kind: "bash" | "monitor" | "agent" | "workflow"`, `label`, `startedAt`, `status`, `lastLine?`. The session list shows it as "1 job" with a popover (`components/JobsPopover.tsx`, `lib/jobs.ts`: `KIND_WORD`, `duration`).
- A tool call with no `output` yet is a tool that is running. A foreground subagent is a tool named `Agent` (or `Task`) whose summary is `Agent: <description>`. Several can run at once (parallel calls): then several tool messages at the end have no output.
- Today `lib/chatrows.ts` has `runningTool` (only the LAST message) and `ChatView.tsx` draws one `.chat-working` line.

## Behaviour

At the end of the chat list, where the working line is now, an **activity block**: one small left-aligned line per thing that is running.

1. **In front (Claude's own turn)**, only while `session.state === "working"` and there is no prompt card:
   - every pending tool: the tools with no `output` in the trailing run of tool messages (not only the last one). A tool named `Agent` or `Task` shows as kind `Agent` with its description (the summary without the `Agent: ` prefix). Any other tool shows `nowDoing(t)` with no kind word.
   - if there is no pending tool and no draft showing: one line `Working…`.
   - while a draft shows and no tool is pending: no front line (the growing text says it).
2. **In the background**, whenever `session.jobs` has jobs with `status === "running"`, also when the session is not working and also while a prompt card shows: a caption line `In the background`, then one line per running job: its kind word (`KIND_WORD`), its label, and for a job with `lastLine` that line in monospace, cut with "…".
3. Each line: a small spinning ring (reuse the session list's working mark: `.state-dot` inside an element with class `state-working`, see `Mark`/`StateMark` in `TerminalPane.tsx` and the `.state-dot` rules in `app.css`; do not copy the animation), then an optional kind word styled like a small quiet tag, the label (one line, ellipsis), and at the end how long it has run, faint. No pulsing dot any more: remove `.chat-working-dot` and its keyframes.
4. How long: under one minute in seconds (`12s`), then `lib/jobs.ts` `duration` (`3m`, `1h 5m`). A pending tool counts from its message's `at`, a job from `startedAt`. The block re-renders once a second while it shows anything (one interval in `ChatView`, only while there is something to show).
5. All pending tools are left out of the message rows (today only the last one is), so nothing shows twice.
6. Stop stays where it is (beside Send, while working). Nothing new is clickable.

## Files

- `app/src/lib/chatrows.ts` (+ test): replace `runningTool` with
  ```ts
  // The tools running now: those with no output in the trailing run of tool messages, while the session works.
  export function pendingTools(messages: ChatMessage[], working: boolean): Tool[];
  export function rows(messages: ChatMessage[], pending?: Tool[]): Row[];   // leaves every pending tool out
  export type Doing = { id: string; kind?: string; label: string; since?: number; line?: string };
  // What the activity block shows. draft: a reply is being written. asked: a prompt card is up.
  export function activity(o: { messages: ChatMessage[]; working: boolean; draft: boolean; asked: boolean; jobs?: Job[] }): { front: Doing[]; back: Doing[] };
  // "12s" under a minute, then lib/jobs.ts duration.
  export function ranFor(ms: number): string;
  ```
  Tests: one pending tool; two parallel pending tools (both in `front`, both out of `rows`); a pending `Agent` tool (kind `Agent`, label without the prefix); a tool without output that is NOT in the trailing run is not pending; not working → no front; working, nothing pending, no draft → `Working…`; working with a draft and nothing pending → no front; `asked` → no front but jobs still in `back`; only `running` jobs are in `back`, with `KIND_WORD` and `lastLine`; `ranFor` at 5 s, 59 s, 61 s, 65 min.
- `app/src/components/ChatMessageView.tsx` or a new small `ChatActivity.tsx`: the block. `role="status"`.
- `app/src/components/ChatView.tsx`: use `pendingTools`/`rows`/`activity`; draw the block after the prompt card slot (the card stays where it is; the block's `back` part shows with or without it); the once-a-second clock.
- `app/src/styles/app.css`: the block's styles; remove what `.chat-working*` no longer uses.
- e2e (`app/e2e/chat.spec.ts`): one test. Look at `app/e2e/jobs.spec.ts` for how a fake session gets a background job, and at the draft test in `chat.spec.ts` for how a session is made "working". The chat of a session with one running background job shows `In the background` and the job's label; a working session whose last entry is an `Agent` tool call with no result shows an `Agent` line with its description and no tool row for it. If one of the two halves cannot be faked with reasonable effort, do the other and say so.
- Docs: `docs/DESIGN.md` (the "What it draws" paragraph of the Mac chat view: replace the working-line sentences), `docs/MAC-CHECKLIST.md` ("Chat view": replace the working-line check with checks for a foreground agent, two parallel agents, a background command with its last line, jobs still shown after the turn ends).

## Constraints

- Surgical: match the files' style, no new dependencies, no refactor beyond this.
- One commit: `App: the chat shows the agents and background jobs that are running`. **No `Co-Authored-By` and no Claude or AI attribution in the message.** Do not push.
- Checks, with real output in your report: `cd app && bun test src` (baseline 346 pass), `bun run build`, `bun run e2e` (baseline 108 passed, 1 skipped; one unnamed test failed once and passed on the rerun earlier today, so if exactly one unrelated test fails, rerun it and report both results and its name).
- If the code does not fit this plan, stop and report.
