# Mac chat view: one chat for Claude Code, Codex and Antigravity

Date: 2026-12-10. Status: design. Stage 1 is specified in full. Stages 2 and 3 are outlined, and each gets a short spec of its own after its first probe.

Scope of stage 1: the Mac app (`app/`) and one new field from `blimpd`. The iPhone app is not changed.

Base branch: a new branch `mac-chat` off `antigravity-session-list` (or off `main`, if that branch has merged by then). Stage 1 needs its `harness` field; stage 3 needs its Antigravity work.

## What Max asked for

- One interface for every agent he runs. Today each agent's terminal has its own keys, prompts and look.
- Losing the terminal feel is fine, as long as no function is lost.
- A way back: an option or tab that shows the existing terminal for a session, so he is never stuck on the new view while it still needs work.
- Streamed replies would be nice. They do not have to ship in stage 1.

## Decided

- **Chat is drawn over the real terminal.** Sessions keep running in zmx as they do now. The chat reads the agent's own conversation log and sends by typing into the real terminal. This is how the phone's chat already works for Claude Code.
- **Rejected: running each agent through its machine interface** (Codex `app-server`, `agy acp`, Claude's stream mode), as T3 Code does. It gives clean events and true streaming, but the session no longer lives in a terminal: no fallback, no plain `zmx attach`, and a second kind of session beside the current one. It may be tried later as a separate experiment, to compare.
- **Rejected: using T3 Code for Codex and Gemini.** Two apps is the complaint, and those sessions would miss blimp's marks, notifications, ports and phone app.
- **The chat does not have to cover everything.** It covers the everyday loop. Anything else is one click away in the terminal view of the same session.
- **Stage 1 showed replies in whole blocks**, as the log gets them. The live preview read from the screen is now built (below).

## Checked on host (2026-12-10)

- **GLM and Morph are Claude Code.** `claude-morph` and `claude-glm-morph` exec `claude` with another model behind it (`ANTHROPIC_BASE_URL` and model variables). `isClaude()` in the app is already true for them. So three programs need a chat, not five: Claude Code, Codex, Antigravity.
- **Claude Code's log** (`~/.claude/projects/<folder>/<sessionId>.jsonl`) gets one entry per content block, when the block is finished. In a real log from today, tool calls were written 1–10 s apart; text blocks of 1,400–2,700 characters arrived as one entry each.
- **Codex** (`codex-cli 0.170.0`) writes a log per conversation under `~/.codex/sessions/<y>/<m>/<d>/`. Its lines have `type: "response_item"` with `payload.type` `message` (`role` `user`, `assistant`, `developer`), `custom_tool_call` and `custom_tool_call_output`, and `type: "event_msg"` with `task_started`, `task_complete`, `item_completed`. Codex takes hooks in Claude Code's format (`~/.codex/hooks.json`), and `blimpd install-hooks` already adds blimp's there.
- **Antigravity** (`agy 1.5.28`) writes `~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl`. Its lines have `type` `USER_INPUT`, `PLANNER_RESPONSE` (with `content`, `thinking`, `tool_calls`, `model`), `GENERIC` (tool steps) and `SYSTEM_MESSAGE`, each with a `status` (`DONE`, `RUNNING`, `CANCELED`, `ERROR`) and a `step_index`. Not found yet: a way for it to tell blimp that it is asking something.
- **The server side of chat exists for Claude Code**: `src/chat.ts` (log to messages), `src/chatsocket.ts` (`GET /sessions/<name>/chat`), `src/answer.ts` and `src/prompt.ts` (prompts and their answers), `src/typing.ts` (one typing queue per session). The Mac app has no chat view.

## Stage 1: Mac chat view for Claude-family sessions

### What you see

- Each agent session has a switch above its terminal: **Chat | Terminal**. It sits at the right end of the strip the Run bar uses, because a split's header shows only when there are two or more splits. A command, **Show Chat or Terminal** (View menu, ⇧⌘J), flips the focused split.
- Both views are the same running session. Switching restarts nothing. The terminal view is today's `TerminalView`, unchanged; it stays mounted and hidden while chat shows, so switching is instant and its scrollback is kept.
- A new setting, **Open sessions as**: Chat or Terminal. It ships as Chat. Set to Terminal, blimp behaves as it does today, with chat one click away.
- blimp remembers the view last picked for each session (by session name, on this Mac), and forgets it when the session ends.
- A session that can't be shown as chat opens as Terminal. In stage 1 that is every session that isn't Claude Code. Codex and Antigravity sessions get the switch with its Chat side greyed out and a reason on hover ("Chat isn't available for Codex yet"). A shell, a run and a custom kind such as PenHarness get no switch: they have no strip above the terminal, and nothing there would ever be a chat.
- The session list, the asking and unread marks, splits, pop-out windows and the layout do not change.

### What the chat shows

The socket's messages, as they are (`ChatMessage` in `src/chat.ts`):

- `user` and `assistant`: formatted text, through the app's existing Markdown path (`lib/markdown.ts`: marked, then DOMPurify). Links open as they do from a Markdown file. Thinking is not shown (the server skips it).
- `tool`: one line with its summary. Click to open its input and output as plain text. A failed one is marked.
- `shell`: the `!` command as your bubble, its output under it.
- `visual`: a card that opens the page in a project tab, as a session's show does now.
- `file`: the file's name, and the picture if it is one.
- `compacted`: one "Session compacted" line.
- A "working" line while the session's state is working, with **Stop** (the socket's `interrupt`).
- The last 200 messages, which is what the socket sends on connect.

### What you can do in the chat

- Type and send: Enter sends, ⇧Enter is a new line. The text goes as the socket's `input`.
- Paste or drop pictures and files on the message box. They upload to `~/.blimp/uploads` by the path the terminal's drop uses, and go as the `input`'s `files`.
- Answer a permission: a card with the tool, what it would run or touch (`input`), the real options as buttons, and a mark when `risky`. A plan (`plan`) shows in full above its options.
- Answer a question dialog: its options as buttons, more than one question step by step, and a box for your own answer.
- Answer folder trust.
- Deny with a reason, in one step (the socket's `deny`).
- Slash commands that need no menu (`/compact`, `/clear`) are typed and sent as any message.

All of these already exist on the socket; the app only has to draw them and send them.

### What stays in the terminal

- Menus: the model picker, settings, resume lists.
- Sign-in.
- Switching between plan mode and auto-accept mode. This is the one everyday thing here; a button for it is a likely follow-up.
- Rewinding a conversation.

When a session waits on something the chat can't answer (`prompt.kind` is `other`, or `answerable` is false), the chat shows one line saying so with an **Open terminal** button.

### Server change

One field on `Session`: `chat?: true`, set when blimpd can serve the session's conversation as chat. In stage 1: every Claude kind (harness `claude` or `glm`). One that has no conversation yet (just started) is still a chat: the socket says so, and the view shows "There's no conversation to show yet." until Claude starts. The app shows chat only when the field is there (an older blimpd: absent, so terminal only). Stages 2 and 3 then turn chat on for Codex and Antigravity with no app change to the switch.

Nothing else is needed from the server. Read in the code on 2026-12-10: the session list already carries the whole `Prompt` and the time its wait started (`Session.prompt` in `src/sessions.ts`; the app's type is narrower than what is sent), and the chat socket takes the Mac's token as it takes the phone's.

### Mac changes

New files, so the session pane (1,300 lines) grows by the switch only:

- `lib/chat.ts`: the socket client. Connects, keeps the message list (`history`, `append` merged by `id`, `reset`), sends with an `id` each and tracks `ack` and `error`, reconnects with a growing delay. No React, so it is unit tested.
- `lib/chatview.ts`: which view a session opens in, from the setting, the remembered choice and `Session.chat`. Unit tested.
- `components/ChatView.tsx`: the list, the working line and the message box.
- `components/ChatMessageView.tsx`: one message of each role.
- `components/PromptCard.tsx`: permission, question, plan and trust.
- `components/ViewSwitch.tsx`: the switch.

Changed files:

- `components/TerminalPane.tsx`: the switch in a split's header, and `ChatView` beside `TerminalView`.
- `lib/settings.ts` and `components/SettingsDialog.tsx`: `sessionView: "chat" | "terminal"`, default `"chat"`.
- `lib/commands.ts`: the command and its key.
- `lib/api.ts`: `Session.chat`, the full `Prompt` type, the chat socket's address.
- A chat on screen counts as the session being on screen, for unread, the same way a terminal does.

### When things go wrong

- `unreadable` from the socket: the view says the conversation can't be read, with **Open terminal**.
- An `error` reply to a send: shown under that message, with its words ("Claude is asking something. Answer it first.", "the question changed"), and the text stays so it can be sent again.
- The socket drops: "Reconnecting…", and whatever is in the box is kept. Close code 4000: "This session has ended."
- A send that gets no `ack`: it shows as not sent. It is sent again with the same `id`, which the server types at most once.

### Not in stage 1

Live preview of a reply as it is written; a button for plan and auto-accept mode; messages older than the last 200; showing thinking; edits as a before/after; any change to the phone; Codex and Antigravity.

### Testing

- `lib/chat.ts` and `lib/chatview.ts`: unit tests (`bun test src`), with made-up frames.
- The view: the app's end-to-end tests (Playwright against the browser build and a real test blimpd, with a session made to look like Claude Code): switch and setting, each message role, each prompt kind and its answer, send and its errors, a dropped socket, a session with no chat.
- `blimpd`: a test for when `chat` is set.
- On the real server, by hand, with Claude Code's version written down: send, a picture, a permission, a question dialog, deny with a reason, stop, switch views in the middle of each.

### Build order (each step tested before the next)

1. `Session.chat` on the server, and the types in `lib/api.ts`.
2. `lib/chat.ts` with its tests.
3. `ChatView` and `ChatMessageView`, read only, behind the switch.
4. The message box: send, files, stop.
5. `PromptCard` and answering.
6. The setting, the remembered choice, the command.
7. The by-hand check on the real server.

## Stage 2: Codex (outline)

First a probe, on a real Codex session, of what the design depends on:

- Which log file belongs to which session (the hook's input should carry the conversation's path or id; blimp's Codex hook already records state).
- Which hook events Codex sends when it asks for a permission, and what the screen shows then.
- How Codex takes a pasted message and its Enter, and how it takes a pasted picture's path.

Then: a seam in `blimpd` for one reader per agent (find the session's log, read the last messages, read what was appended), with today's `src/chat.ts` as the Claude reader and a new Codex reader producing the same `ChatMessage`s. Sending and answering go through the same typing queue. The phone should then show Codex chat too; that is checked, not assumed.

## Stage 3: Antigravity (outline)

First a probe of whether blimp can tell that Antigravity is asking something, and answer it by keys. If it can't be made reliable, an Antigravity prompt shows in chat as "Antigravity is asking something" with **Open terminal**, and the rest of the chat works.

Then: a reader over `transcript.jsonl` (`USER_INPUT`, `PLANNER_RESPONSE`, `GENERIC`, by `step_index` and `status`), and sending through the typing queue.

## Later step: live preview of a reply (built, 2026-12-10)

The terminal underneath streams the reply. blimpd reads the growing text off the screen and sends it on the chat socket. When the finished block arrives from the log, the draft is dropped.

**Built**, after a probe on Claude Code 2.1.341 (2026-12-10): `zmx history` gives the screen as plain text in about 2 ms. While Claude writes, the reply is the last `● ` block above the input box, already without its Markdown marks, hard-wrapped at the terminal's width, and it only grows; its words are the words the log gets when it is finished. Tool calls are `● ` blocks too, told apart by their `Name(` start, `⎿` lines and `(ctrl+o to expand)`. Real screens from the probe are in `test/fixtures/draft/`.

It is not a message role, as first planned: it is a `draft` frame (`{ "type": "draft", "text" }`, `""` clears it) on a socket that opts in with `?draft=1`, so the phone and older Mac apps get nothing new. The reading is `src/draft.ts`; the socket side and the limits are in `docs/DESIGN.md` (Chat). The preview is plain text; formatting comes when the block lands.

## Later experiment, outside this design

A trial of the machine-interface route for one agent, to compare its streaming and prompts with the screen-read preview.
