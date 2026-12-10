# Chat view: live preview, folded tool rows, full width

**Goal:** three changes to the Mac chat view (stage 1 is in `docs/superpowers/specs/2026-12-10-mac-chat-view-design.md`):

1. The chat uses the full width of its pane.
2. Tool calls no longer stack as one line each. A run of them folds into one line, and the "Working…" line says what is running now.
3. A live preview of the reply being written, read off the session's screen.

**Where:** worktree `/Users/mbeato/blimp-chat`, branch `mac-chat`. Do not touch `/Users/mbeato/blimp`. Do not push. Do not install anything on the live server.

**Shell:** `bun` and `zmx` need `export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH"`.

## Global constraints

- Surgical changes. Match the style of the files you touch (comment style, naming, no new dependencies).
- The phone and older Mac apps must see no change: the preview is opt-in per socket.
- Commits: one per part, in the repo's message style (`App: …`, `blimpd: …`, `Docs: …`). **No `Co-Authored-By` line and no Claude attribution of any kind in commit messages.** Do not push.
- Checks to run before you report, with their real output:
  - root: `bun test --parallel` (baseline: 1168 tests, 0 fail, 4 skip)
  - app: `cd app && bun test src` (baseline: 335 pass) and `bun run build`
  - e2e: `cd app && bunx playwright test` (baseline: 106 passed, 1 skipped). Check `app/package.json` for the real script name first.
- If something in this plan does not fit the code as it is, stop and report instead of improvising a larger change.

---

## Part 1: full width

`app/src/styles/app.css`: `.chat-items` and `.chat-box` have `max-width: 860px; margin: 0 auto`. Remove the cap and the centring from both so the chat fills the pane. Keep the side padding (18px). `.chat-msg.user` keeps its `max-width: 80%`.

Check `app/e2e/chat.spec.ts` still passes; add nothing for this part.

Commit: `App: the chat view uses the full width of its pane`.

---

## Part 2: folded tool rows and a "what is running" line

### Behaviour

- Consecutive `tool` messages (nothing else between them) are one row: `› 9 steps`. A click opens it and shows the same tool rows as today (each still opens to its input and output). If any of them has `error`, the row reads `9 steps · 1 failed` (the `· N failed` part in the danger colour).
- A run of exactly one tool stays as it is today (one `ToolRow`).
- While the session is working and the last message is a tool with no `output` yet, that tool is the running one. It is left out of the folded row and shown in the working line instead: `Running \`cd app && bun test\`` with the Stop button. With no running tool the line reads `Working…` as today.
- Present tense for the working line, from the server's `summary` (`src/chat.ts`, `toolSummary`): `Ran ` → `Running `, `Edited ` → `Editing `, `Wrote ` → `Writing `, `Read ` → `Reading `, `Searched for ` → `Searching for `. Anything else: the summary as it is, with `…` after it.
- A folded row keeps its open or closed state while it grows (key it by its first tool's id). Closed by default.
- The working line can be long: one line, ellipsis when it does not fit, Stop always visible.

### Files

- Create `app/src/lib/chatrows.ts` (pure, no React) and `app/src/lib/chatrows.test.ts`:

```ts
import type { ChatMessage } from "./chat";
type Tool = Extract<ChatMessage, { role: "tool" }>;
export type Row = { kind: "message"; m: ChatMessage } | { kind: "steps"; id: string; tools: Tool[] };
// The tool that is running now: the last message, when the session is working and it has no output yet.
export function runningTool(messages: ChatMessage[], working: boolean): Tool | undefined;
// The messages as rows: a run of two or more tools (the running one left out) is one "steps" row.
export function rows(messages: ChatMessage[], running?: Tool): Row[];
// "Ran `x`" -> "Running `x`" and so on, for the working line.
export function nowDoing(t: Tool): string;
```

- `app/src/components/ChatMessageView.tsx`: export a `StepsRow` (the folded row; reuses `ToolRow` inside).
- `app/src/components/ChatView.tsx`: render `rows(...)` in place of `state.messages.map(...)`; the working line uses `runningTool` and `nowDoing`. `session.state === "working"` is the "working" input.
- `app/src/styles/app.css`: styles for the folded row (look like `.chat-tool`) and the long working line.

### Tests

- `chatrows.test.ts`: no tools; one tool (stays a message row); three in a row (one steps row, id of the first); two runs split by assistant text (two steps rows); the running tool is left out and returned by `runningTool`; not working → nothing is "running" even without output; a trailing tool that already has output is not running; `nowDoing` for each verb and the fallback.
- `app/e2e/chat.spec.ts`: one new test. A fake Claude conversation with three tool calls in a row shows one `3 steps` row and no tool rows; a click shows the three. Look at how the existing tests in that file build transcripts (`fakeClaude`, `said`, `asked` in `app/e2e/helpers.ts`) and add a helper for a tool call and its result if none exists. Existing tests that look for a single tool row must keep passing (a run of one is unchanged).

Commit: `App: a run of tool calls folds into one row in the chat, and the working line says what is running`.

---

## Part 3: live preview of a reply

### What the probe found (2026-12-10, Claude Code 2.1.341)

- `zmx history <name>` takes about 2 ms and gives the screen as plain text.
- While Claude writes a reply, the reply is the last block on screen that starts with `● ` at column 0, above the input box. Its lines after the first are indented two spaces. It is plain text: Markdown marks are already taken out, and lines are hard-wrapped at the terminal's width.
- The block only grows, line by line. Its words equal the words of the block the transcript gets when the reply is finished.
- The input box is two rule lines (`────…`, the full width of the terminal) with the `❯` line between them. Under the second rule are one or two footer lines; while Claude works one of them contains `esc to interrupt`.
- Between the reply and the first rule there is a spinner line (`✶ Leavening… (13s · ↓ 1.1k tokens)`, a symbol at column 0) and sometimes a tip line under it (`  ⎿  Tip: …`).
- A tool call is also a `● ` block: `● Bash(…)` with `  ⎿ ` lines under it, or `● Reading 1 file… (ctrl+o to expand)`. The bullet of a tool in progress can blink off (the line then starts with two spaces).
- Right after you send a message, the last `● ` block on screen is still the previous reply, above the new `❯ your text` line.

Real captured screens are in `test/fixtures/draft/` (from the probe; `text-then-tool.txt` has its commands shortened by hand). Use them as the test data.

### The extraction: `src/draft.ts` (new, pure) and `test/draft.test.ts`

```ts
// The reply Claude is writing now, read off its screen (`zmx history`), as plain text. undefined when there is none.
export function draftFrom(screen: string): string | undefined;
// Whether a draft is only what a logged block already says: their first words are the same.
export function sameStart(draft: string, logged: string): boolean;
```

`draftFrom` rules, in order:

1. Split into lines, `trimEnd` each. Find the last two lines that start with `─`: `b1` and `b2`. None → `undefined`.
2. If no line after `b2` contains `esc to interrupt` → `undefined` (Claude is not working).
3. `cols` = length of line `b1`. `body` = the lines before `b1`.
4. From the end of `body`, drop lines that are blank, that match `/^\s+⎿/`, or whose first character is not a space, not `●` and not `❯` (the spinner).
5. `start` = the last line of `body` that is `●` or starts with `● `. `user` = the last line that starts with `❯ `. If there is no `start`, or `start < user` → `undefined`.
6. `block` = `body` from `start`. If any line of it matches `/^\s+⎿/` or ends with `(ctrl+o to expand)` → `undefined`. If its first line, without the `● `, matches `/^[A-Za-z_][\w.:-]*\(/` → `undefined` (a tool call).
7. Take `● ` off the first line and two leading spaces off the others.
8. Unwrap: a line was wrapped by the terminal when the next line's first word would not have fit on it. In terms of the raw line (before step 7): `raw.length + 1 + firstWord(next).length > cols`, with `next` not blank. Join such a pair with one space (leading spaces of the continuation removed). Lines that were not wrapped stay lines (code, list items, blank lines between paragraphs).
9. Drop trailing blank lines. Empty → `undefined`.

`sameStart(draft, logged)`: words are `/[\p{L}\p{N}']+/gu`; from `logged` first remove code-fence marks with their language (`` /```\w*/g ``). Compare the first `min(12, draftWords, loggedWords)` words; true when both have at least one word and those are equal.

Tests (`test/draft.test.ts`), each from a fixture file:

- `stream-start.txt` → `"How Ocean Tides Work\n\nAnyone who has spent a day at the beach has seen the sea creep up the sand, then slowly retreat. These rises and falls"`.
- `stream-list.txt` → contains, each as ONE line: the paragraph that starts `The Sun is far more massive` and ends `they partly cancel.`; and the item that starts `- Spring tides: These happen` and ends `nothing to do with the season.`
- `stream-code.txt` → the code lines are separate lines with their indentation kept (`def tide_height(hours, lunar=12.42, solar=12.0):` then `    moon = 1.0 * math.cos(2 * math.pi * hours / lunar)`), and no line of the draft contains `Leavening`.
- `after-tool-90-cols.txt` (a 90-column screen, the reply comes after a file read) → a draft whose first paragraph is one line and longer than 90 characters.
- `thinking.txt`, `next-turn.txt`, `tool.txt`, `tool-blink-off.txt`, `done.txt`, `text-then-tool.txt` → each `undefined`.
- `sameStart`: a draft against the same text as Markdown (`**bold**`, a `# heading`, a fenced `python` block) is true; a draft that is a strict beginning of the logged text is true; different first words is false; empty draft is false.

If a fixture does not give the expected result under these rules, look at the fixture and say what you found before you change a rule.

### The server: `src/chatsocket.ts`, `src/server.ts`

- The socket opts in with `?draft=1` on `GET /sessions/<name>/chat`. `chatData(name, drafts = false)` keeps it as `drafts` on `ChatData`. Without it nothing below runs (the phone, older apps).
- New `ChatData` fields: `drafts?: boolean`; `draft?: string` (the text last sent, `""` or undefined for none); `logged?: string` (the text of the latest assistant message of the current turn); `hot?: number` (read the screen until this time).
- `logged`: from every list of messages sent (`history` and `append`), in order: a `user` message clears it, an `assistant` message sets it to its text. Do this in one small helper used by both paths.
- `hot`: set to `Date.now() + 3000` when this socket's `input` has been typed (where it sends its `ack`), so the preview starts without waiting for the once-a-second status refresh.
- In `tick`, after the transcript lines are read and sent: if `d.drafts && d.scan` and (`d.session?.state === "working"` or `Date.now() < (d.hot ?? 0)` or `d.draft`), read the screen: `(await zmxOutput("history", d.name)).split("\n").slice(-400).join("\n")`, then `draftFrom`. If there is a draft and `d.logged` and `sameStart(draft, d.logged)` → no draft. If the result differs from `d.draft`, send `{ type: "draft", text }` (`text: ""` clears) and remember it. In any other case with `d.draft` set, clear it the same way.
- `reset` and a fresh `history` clear `d.draft` and `d.logged` (no frame needed: the client clears on those).
- Make the screen read replaceable for tests in the least invasive way (for example an optional `screen` function on `ChatData` that defaults to the `zmx history` read).

Tests in `test/chatsocket.test.ts` (read the file first and reuse how it builds a session with a transcript): with `drafts` on and a stubbed screen that returns `stream-start.txt`, a tick sends one `draft` frame with the expected text; the same screen on the next tick sends nothing; after an `assistant` message with the same words is appended, the draft is cleared with `text: ""`; with `drafts` off no screen is read and no frame is sent. If that file's setup makes the tick impossible to drive, test a small exported helper that holds this decision instead, and say so.

Also add to `test/server.test.ts` only if there is already a chat-socket test there that makes it a few lines: `?draft=1` is accepted. Otherwise skip.

### The app

- `app/src/lib/api.ts`: `chatUrl(name)` → `this.wsUrl(…/chat, { draft: 1 })`.
- `app/src/lib/chat.ts`: `ChatState.draft?: string`. `onFrame`: `{ type: "draft", text }` sets it (`""` removes it); an `append` that carries an `assistant` message removes it; `history` and `reset` remove it. `onClosed` removes it. Tests in `chat.test.ts` for each.
- `app/src/components/ChatView.tsx`: after the message rows and the outgoing bubbles, before the status lines: `{state.draft && <div className="chat-msg assistant draft">{state.draft}</div>}`.
- `app/src/styles/app.css`: `.chat-msg.assistant.draft { white-space: pre-wrap; }` and nothing fancy (same colour as a reply).
- e2e: add a test only if you can make a fake session's screen show a reply in progress with reasonable effort (the sessions are `cat` under zmx: text written to them is drawn). The screen needs a `● ` block, the two rule lines, and `esc to interrupt` under them, and the session must count as working or have just been sent a message from the chat. If it takes more than about an hour, skip it and say so; the unit tests carry the logic.

### Docs

- `docs/DESIGN.md`, the chat socket part and the "Mac chat view" part: the `?draft=1` opt-in, the `draft` frame, how the draft is found (short), and its limits (see below). Remove "replies arrive in whole blocks" from the known omissions and say what is true now.
- `docs/superpowers/specs/2026-12-10-mac-chat-view-design.md`, "Later step: live preview of a reply": mark it built, note the probe's result, and that it is a `draft` frame on an opt-in socket, not a message role.
- `docs/MAC-CHECKLIST.md`, "Chat view": add by-hand checks: a long reply appears as it is written and is replaced by the formatted reply; no preview text is left after the reply ends; nothing of a tool call shows as preview text; a run of tool calls is one "N steps" row; the working line names the running command; the chat fills the pane.
- `README.md`: only if it says replies arrive whole.

Limits to write down: the preview shows what the terminal shows, so nothing during thinking; plain text until the reply lands; a reply longer than about 400 screen lines loses its preview; it depends on how Claude Code draws its screen (checked on 2.1.341).

Commits: `blimpd: a live preview of the reply on the chat socket, read off the screen (opt-in)`, `App: the chat shows the reply as it is written`, `Docs: the chat's live preview and folded tool rows`. The fixture files in `test/fixtures/draft/` and this plan file go in with the first of them.

## Report back

What changed per part, the exact totals of each check, anything skipped and why, and anything in the code that did not match this plan.
