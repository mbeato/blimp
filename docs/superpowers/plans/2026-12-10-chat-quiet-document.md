# Chat overhaul, stage 1: the "Quiet document" look

The owner chose look A ("Quiet document") from mockups and rejected the dense "Workbench" look ("hurts my eyes"): keep it calm, add no panels, no header bars of facts. This stage restyles everything the chat already shows to look A and adds the parts that need no new server data. Stage 2 (later, not here) adds the parts that need new data.

Worktree `/Users/mbeato/blimp-chat`, branch `mac-chat`. `export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH"`. App only (`app/`): no server change, no push, no install, no service restart, never touch `/Users/mbeato/blimp` or live zmx sessions. Commits in the repo's style with **no `Co-Authored-By` and no Claude or AI attribution**, `git add` with explicit paths. If something does not fit, stop and report.

## The reference

Mockup sources: `/tmp/claude-1000/-Users-mbeato-blimp/f8afc0ef-9d34-4196-96df-76cfbfa046d4/scratchpad/chat-overhaul/` (`a.html`, `src/` with its CSS and HTML parts, `base.css`, `a-dark.png`, `a-light.png`, `a-full-dark.png`, `a-900-dark.png`). First step: copy `a.html`, `a-full-dark.png` and `a-light.png` to `docs/superpowers/specs/chat-quiet-document/` and commit them with this plan (`Docs: the chat's "Quiet document" look, mockup and plan`), because the scratch folder is not durable. Look at the PNGs (Read tool) before writing CSS. The mockup is the target for layout, spacing, type scale and colour use; the app's real tokens in `app/src/styles/app.css` win where they differ, except light-mode faint text, which takes the mockup's darker value so it passes 4.5:1 (check where else that token is used first; if changing it would alter other screens visibly, add a chat-only token instead and say so).

Binding feedback from the owner: no wide empty padding left and right (the column is anchored LEFT, never centred); no centred full-width status row; no raw command text, backticks, boxed tags or mixed text styles in the activity lines; monospace only in code and diffs; chat text one step bigger than the terminal's (keep `terminalFontSize + 1` as the base).

## What to build

Read first: `app/src/components/ChatView.tsx`, `ChatMessageView.tsx`, `ChatActivity.tsx`, the PromptCard component the chat uses, `app/src/lib/chat.ts`, `chatrows.ts`, the `.chat-*` CSS, `docs/DESIGN.md` ("Mac chat view").

1. **The grid.** One left-anchored grid for the whole conversation as in the mockup: a thin rail column (state marks, step marks), the reading column (max about 680px for prose; code blocks and tables may use the same width and scroll inside), and a right margin for times. At narrow pane widths the margin goes first, then the rail tightens (see `a-900-dark.png`). The composer lines up with the reading column's left edge.
2. **Messages.** The user's message: a slim tinted block with a left edge, not a bubble, time in the margin. The assistant's reply: plain prose with the mockup's type scale and rhythm (headings, lists, inline code, tables, code blocks with a language label and a Copy button that copies the code).
3. **Steps.** The folded "N steps" row and the opened group as a timeline on the rail, each step one plain line (title or cleaned summary as today), failed steps in the error colour with the word "Failed" (colour is never the only signal), durations where the data has them (do not invent data that is not on the message).
4. **Peer messages and thinking.** The folded "Message from <session>" row in the mockup's style; if the chat data already carries thinking blocks, a folded "Thought" row, else skip and report.
5. **Question card.** The PromptCard in the mockup's card style: amber left edge, number-key hints, "Type something else", Submit. Keep all behaviour and keyboard handling exactly as it is; this is styling. Do not build the approval card (no data yet).
6. **Live end.** The draft with a caret and "Writing" in the margin; the activity lines in the mockup's style (keep their wording logic); the Queued group ("Queued, sends when this reply ends" + Edit, queued messages as dashed-edge blocks).
7. **Composer.** The mockup's box: attach on the left, Stop beside Send, hint line under it ("Enter to send · Shift+Enter for a new line"). The context line (model, effort, context %, cost) only for facts the app already has on the session object; leave out what it does not have and report which.
8. **Session links.** In assistant prose and in peer-message headers, a word that exactly equals the name of a session in the app's session list is drawn as a session chip (state mark + name) and a click opens that session the same way a click on its row does (find that function; pass it down, do not duplicate it). Match whole words only, never inside code blocks or inline code, and only names of at least 4 characters to avoid false hits. Pure matching function with tests (name at the start/end of a sentence, with punctuation, inside code not matched, two sessions where one name is a prefix of the other, a name with a dash).
9. **Jump to latest.** When the view is scrolled up and new content arrives, a "Jump to latest" button (with a count of new messages) at the bottom right of the conversation, as in the mockup; a click scrolls to the end. The view must keep following the end when it is already there, and must not jump while the user reads further up (check what ChatView does today and keep it).
10. **Hover actions.** On an assistant message: Copy (plain text) and Copy as Markdown, shown on hover and on keyboard focus.
11. Dark and light both; visible focus rings; `prefers-reduced-motion` respected for the caret, spinner and any transition.

Not in this stage (needs new data or a decision; list them in the report as stage 2): turn footer (duration, steps, model), model-change marker, approval card, agent card with transcript link, file chips, diff previews, the "@" menu, "New since you left" divider, connection-lost banner, cost and context where the data is missing.

## Tests and checks

Update the unit tests and e2e tests whose selectors or wording change; add the session-link tests and one e2e test each for: a session chip that opens the other session, Jump to latest, Copy on a code block. Take screenshots of the real test app in dark and light with a temporary e2e spec (delete it afterwards) showing a conversation with a reply, steps, a question card, the live end with activity and a queue, saved to `/tmp/claude-1000/-Users-mbeato-blimp/f8afc0ef-9d34-4196-96df-76cfbfa046d4/scratchpad/chat-a-real-dark.png` and `chat-a-real-light.png`; compare them with the mockup yourself and fix differences in spacing, alignment and type.

Run: `cd app && bun test src` (baseline 361 pass), `bun run build`, `bun run e2e` (baseline 110 passed, 1 skipped; a browser.spec test is known to fail rarely and pass on rerun). Root tests are not affected (no server change); run `bun test --parallel` once at the end anyway (baseline 1188 pass / 4 skip / 0 fail; one flaky failure has been seen and passes on rerun).

Commits, in this order where it splits cleanly: `Docs: …` (above), `App: the chat is laid out as a quiet document`, `App: a session named in the chat is a link that opens it`, `App: the chat can jump to the latest message and copy a reply`, `Docs: the chat's new look` (DESIGN.md "Mac chat view", MAC-CHECKLIST by-hand checks).

Report: commits, exact test totals, the two screenshot paths, what differs from the mockup and why, the stage 2 list with what data each item lacks.
