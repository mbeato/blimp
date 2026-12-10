# Chat view: show and edit the messages that are queued

**Why:** a message sent while Claude works is queued by Claude Code. The chat shows it only as a dimmed bubble of its own, cannot show messages queued elsewhere (the terminal, an earlier run of the app), and cannot change them. Max wants to see the queue and edit it.

Worktree `/Users/mbeato/blimp-chat`, branch `mac-chat`. `export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH"`. No push, no install, no service restart, never touch `/Users/mbeato/blimp` or a live zmx session. Commits in the repo's style with **no `Co-Authored-By` and no Claude or AI attribution**. If the code does not fit this plan, stop and report.

## What a probe found (Claude Code 2.1.341, 110 columns, 2026-12-10)

While Claude works, queued messages are drawn right above the input box. Each starts with `❯ `, its further lines are indented two spaces, a blank line is between messages, and one marker line ends the block:

```
  so much heavier, that point lies inside Earth, …      <- the reply being written (also 2-space indented)

❯ first queued message

❯ second one,
  with two lines
  ⎿  Queued · ctrl+x ctrl+s to send now

──────────────────────────────────────────────────
❯ Press up to edit queued messages
──────────────────────────────────────────────────
  ⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt · ← 2 agents
```

- **Up** (`\x1b[A`) pulls ALL queued messages into the input box, joined by newlines, and empties the queue: the box then reads `❯ first queued message` / `  second one,` / `  with two lines` (between the two rule lines), and the marker line is gone. Claude keeps working.
- With NO queue, Up recalls an old prompt into the box. So Up may be typed only while the marker line is on screen.
- **Ctrl+U** (`\x15`) deletes one line of the box per one or two presses: after 5 presses the three-line box above was empty (`❯ ` alone). Claude kept working, nothing else changed.
- A message pasted with Enter after that is queued again.
- While the box holds text, the footer may lose `esc to interrupt` (seen after Up at one moment, present again later). Do not rely on the footer inside this flow.

## Behaviour

1. **Show.** The chat lists the queued messages as Claude Code has them, after the conversation and before the activity block: dimmed bubbles on the right like a pending message, under a small caption `Queued`, with one small button `Edit` beside the caption. A sent bubble of the chat's own (`outgoing`, state `sent`) is not drawn while a queued message with the same text (whitespace squashed) is listed.
2. **Edit.** `Edit` takes the whole queue back: blimpd presses Up, reads the text out of Claude's input box, clears the box, and the chat puts that text into its own message box (after whatever is typed there, on a new line), focused. Sending it queues it again (as one message: Claude Code itself joins them on Up). Deleting the text and not sending removes the queued messages. Nothing else is offered (no per-message edit: Claude Code has none).
3. If anything on screen is not as expected at a step, blimpd stops and says so: before Up → nothing typed, error `nothing is queued any more`; after Up, if the box cannot be emptied in the allowed presses → error `Claude's input box still holds the text. Open the terminal.` (the text is still returned to the chat).

## Server

- `src/draft.ts` (the screen reader for the chat socket; same file, same style) + tests with fixture screens you write from the block above (also: no marker → `[]`; one message; a long message that wraps at the terminal width is one line again, by the same "next word would not have fit" rule `draftFrom` uses; the reply text above the block is never taken as a message):
  ```ts
  // The messages Claude Code holds queued, read off its screen: the block of "❯ " messages that ends with the "⎿ Queued ·" line.
  export function queuedFrom(screen: string): string[];
  // The text in Claude's input box (between the two rules), unwrapped; "" when empty or only its placeholder.
  export function boxText(screen: string): string;
  ```
  `queuedFrom`: find the last line matching `/^\s+⎿\s+Queued ·/` above the input box's first rule; walk up from it: a line starting with `❯ ` starts a message (with the lines collected under it, the 2-space indent removed, wrapped lines joined); a blank line or a 2-space-indented line is collected; any other line (a non-space first character that is not `❯`) ends the walk and what was collected without a `❯ ` line is dropped. `boxText`: the placeholder is whatever the box shows when the queue marker is on screen and no text was typed (`Press up to edit queued messages`): treat a box whose text equals that as empty; also `❯` alone.
- `src/chatsocket.ts`: only for sockets with `drafts` on. `ChatData.queued?: string[]` (last sent). In `sendDraft`'s screen read (rename it if it now does both; read the screen once per tick), also compute `queuedFrom`; when it differs from what was sent, send `{ type: "queued", messages }`. Keep reading while `d.queued?.length`. Clear it where the draft is cleared.
- New client message `{ type: "unqueue", id }`, handled where `input` is, through the same typing queue (`typed(d.typist, id, …)`) so it cannot interleave with another write, and refused like `input` while Claude asks something (`Asking`). Steps, each after reading the screen (`d.screen ?? readScreen`):
  1. `queuedFrom(screen)` is empty → error `nothing is queued any more`, nothing typed.
  2. type Up; wait up to 2 s (poll 100 ms) until the marker is gone and `boxText` is not empty; else error `Claude's screen didn't show the queued messages in its box. Open the terminal.`
  3. `text = boxText(screen)`.
  4. type Ctrl+U, re-read, until `boxText` is `""`: at most `2 × lines + 4` presses, 150 ms apart.
  5. send `{ type: "unqueued", id, text }` then the usual `ack`; if step 4 ran out, send `unqueued` with the text and then `error` with the message in Behaviour 3.
  Look at how `typed`/`write` take their keys (`src/typing.ts`): if a multi-step write with screen checks between keys does not fit `typed`'s shape, use what `answer.ts` does for dialogs (it types step by step with screen checks) and say which you chose.
- Tests (`test/chatsocket.test.ts`, the way the draft tests drive a real `cat` session with a stubbed `screen`): a `queued` frame is sent once for a screen with a queue and `[]` after it is gone; `unqueue` with no queue on screen types nothing and errors. For the key steps, a stubbed `screen` that returns a scripted list of screens (queue → box with text → box emptying) and a check of the keys written, if the typist can be observed in a test; if not, unit-test a small pure helper that decides the next key from a screen, and say so.

## App

- `app/src/lib/chat.ts` (+ tests): `ChatState.queued?: string[]`; frames `queued` (sets; `[]` removes) and `unqueued` (calls a callback given to `ChatClient`, or puts `unqueuedText` in state for the view to take: choose the simpler with the existing structure); `history`/`reset`/close remove `queued`. `ChatClient.unqueue()` sends `{ type: "unqueue", id }` (dropped when the socket is not open, like `stop`).
- `app/src/components/ChatView.tsx`: the queued list and its `Edit`; the returned text goes into the box as a paste does (see `pastes` there); the hidden-duplicate rule for `outgoing`.
- `app/src/styles/app.css`: caption and button in the quiet style of the activity block.
- e2e (`app/e2e/chat.spec.ts`): the draft test shows how to give a fake session a scripted screen (`sh -c "cat screen.txt; exec cat"`). One test: a screen with two queued messages shows both under `Queued`. `Edit` end to end is not practical on a `cat` session: skip it and say so.

## Docs

`docs/DESIGN.md` (chat socket: the `queued` frame, `unqueue`/`unqueued`; Mac chat view: what it draws), `docs/MAC-CHECKLIST.md` "Chat view": by-hand checks: send two messages while Claude works → both listed under Queued; Edit → both are in the message box, the terminal view's input box is empty, the queue is gone; send again → queued again; a message queued from the terminal view shows in the chat.

## Checks and commits

Root `bun test --parallel`, `cd app && bun test src`, `bun run build`, `bun run e2e` (report exact totals; baselines are whatever `git stash`-free HEAD gives before you start: run root and app tests once first). Commits: `blimpd: the chat socket lists queued messages and can take them back for editing`, `App: the chat shows queued messages and can edit them`, `Docs: queued messages in the chat`.
