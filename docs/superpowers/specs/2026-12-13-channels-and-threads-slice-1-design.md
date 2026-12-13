# Channels & Threads Foundation (Slice 1)

Date: 2026-12-13. Status: design.

Scope: `blimpd` (`src/`) and the Mac app (`app/`). Establishes the Slack/Discord-style **Workspace → Channel → Thread** mental model as a thin server-backed layer over existing `zmx` sessions and harness transcripts (Claude Code, GLM, Antigravity, Codex, Shell). Zero changes required for the existing iOS app to keep working.

## Multi-Slice Roadmap

This redesign is split into 4 independent, shippable slices:

1. **Slice 1 (this spec) — Channels & Threads Foundation (Server + Mac):** Workspace rail, channels (`#general` + custom), channels-only sidebar with top-bar Active Threads and Pinned popovers, unified channel timeline replacing "Earlier sessions", instant read-only archived threads with reply-to-resume, and `@model` thread starting.
2. **Slice 2 — Channel Coordinator Chat:** Top-level on-demand coordinator session per channel that reads the status and summaries of its threads; plain channel messages talk to the coordinator while `@model` explicitly spawns a new thread.
3. **Slice 3 — Scheduled Jobs & Bot Posts:** Recurring and one-shot schedules attached to channels that post quiet-when-green status cards with clickable run threads.
4. **Slice 4 — iOS Parity:** Bring Workspace → Channel → Thread navigation, pins, and bot posts to the iPhone app.

## Core Mental Model

- **Workspace (far-left rail):** One project directory (e.g., `characterquilt`, `recense-next`, `blimp`). **Home** stays pinned at the top of the rail for cross-project "Needs you" and the global Assistant.
- **Channel (sidebar):** Lightweight topic bucket inside a workspace (`#general`, `#bugs`, `#ops`, `#design`). All channels in a workspace target the same project folder; individual threads can still use git worktrees. Every workspace has `#general` automatically.
- **Thread (inside a channel):** Every coding session (or shell/run) is a thread in a channel.
  - **Active thread:** Has a live `zmx` session. Appears in the channel's top-bar **Active Threads** popover and rolls up live status onto the channel row.
  - **Archived thread:** Its `zmx` process ended or was closed. Leaves Active Threads immediately and remains in the channel's scrollback history forever. Opening it renders read-only history without spawning a process; replying wakes and resumes it.
  - **Pinned thread:** Any live or archived thread marked pinned for long-lived single-session access. Lives in the channel's top-bar **Pinned** popover (never clutters the channel sidebar).

---

## 1. Server Data Model & API (`src/`)

### Storage (`src/channels.ts`)

Stored in `<socket dir>/channels.json` (mode `0600`, written atomically via temp file + rename, matching `src/markers.ts` and `src/threads.ts`):

```ts
export const GENERAL_CHANNEL_ID = "general";

export type Channel = {
  id: string;        // "general" (reserved) or immutable "ch_<8hex>" generated on creation
  name: string;      // normalized lowercase slug: ^[a-z0-9][a-z0-9-]{0,39}$ ("general" reserved, unique per workspace)
  createdAt: number; // ms
};

export type WorkspaceChannels = {
  channels: Channel[]; // custom channels only; "general" is always synthesized first
  order?: string[];    // custom channel IDs in display order
};

export type ThreadBinding = {
  workspace: string; // canonical realDir(repoMainOrFolder)
  channelId: string; // "general" or custom channel id
  pinned?: true;
  pinnedAt?: number; // ms
  updatedAt: number; // ms
};

export type ChannelsStore = {
  workspaces: Record<string, WorkspaceChannels>; // keyed by canonical workspace path
  bindings: Record<string, ThreadBinding>;       // keyed by conversation UUID or "name:<zmxName>"
};
```

### Identity, Promotion & Lifecycle Rules

1. **Workspace resolution:** A session's canonical workspace is `realDir(s.work?.main ?? s.dir)`. Linked git worktrees always map to their parent repo's workspace rather than creating a duplicate workspace.
2. **Default `#general`:** Every workspace virtually includes `{ id: "general", name: "general", createdAt: 0 }` as its first channel. `#general` cannot be renamed or deleted. Any session or past conversation with no binding (including existing history and CLI sessions started outside Blimp) resolves to `channelId = "general"`.
3. **Startup race (`name:` → UUID promotion):**
   - When `POST /sessions` includes `channelId` (other than `"general"`), `blimpd` immediately writes a binding keyed by `"name:<zmxName>"` before returning `201`.
   - When `listSessions` observes a live session with `sessionId`, if `"name:<zmxName>"` has a binding and `sessionId` does not (or if `threads.json` records an in-chat model switch that produced a new `sessionId`), `blimpd` atomically copies the binding (channel + pin state) onto the new `sessionId` and keeps `"name:<zmxName>"` synchronized while the session runs.
   - When a `zmx` session ends, its `"name:<zmxName>"` entry can be pruned once promoted to a `sessionId` (or after staleness), while the `sessionId` binding persists so the archived thread stays in its channel and keeps its pin.
4. **Deleting a custom channel:** Atomically rewrites every binding with `(workspace, channelId)` to `channelId = "general"`, preserving `pinned` and `pinnedAt`. Never deletes or hides any transcript.
5. **Retention cap:** Non-pinned bindings are capped at the 2,000 newest by `updatedAt`. Pinned bindings are never evicted by the cap.

### Enriched Payloads (`src/sessions.ts`, `src/folders.ts`, `src/codex.ts`)

- **`Session` additions (all optional for backward compatibility):**
  - `workspaceDir?: string` — canonical workspace path (`work?.main ?? dir`) when different from `dir`.
  - `channelId?: string` — resolved channel ID (defaults to `"general"` when omitted).
  - `pinned?: true` — present when pinned.
  - `segmentIds?: string[]` — prior `sessionId`s from `threads.json` segments while live, so the channel feed deduplicates switched sessions to one live card.
- **`Conversation` additions (`src/folders.ts`):**
  - `channelId?: string` — resolved channel ID (`"general"` if unassigned).
  - `pinned?: true` — present when pinned.
  - `createdAt?: number` — first message timestamp (ms) for chronological anchoring in the channel feed.
  - `replyCount?: number` — count of turns/messages in the transcript for the thread card footer.
  - `openingPrompt?: string` — trimmed snippet (up to 160 chars) of the first user prompt.
- **Codex archived conversations & read-only history:**
  - Add `codexConversations(cwd, dir)` in `src/codex.ts` (matching `antigravityConversations` in `src/antigravity.ts`, excluding scripted/sub-agent runs) and merge into `conversations(cwd)` in `src/folders.ts`.
  - Extend `GET /conversations/:id/messages?dir=...` (`src/server.ts`) to resolve and read archived transcripts across all chat harnesses in order: Claude (`readLast` + `newScan`), Antigravity (`agyTranscriptPath` + `newAgyScan`), and Codex (`codexTranscriptPath` + `newCodexScan`).
  - Extend `POST /sessions` (`src/server.ts`):
    - Accept optional `channelId?: string` (validated against the workspace's existing channels or `"general"`).
    - Allow `resume` for `codex` (in addition to `claude` and `antigravity`), resolving `codexSummary(resume)` when `kind` is omitted and passing `resume` to `launchFor("codex", resume)` (which already emits `codex ... resume <id>`).
    - Existing multi-harness `prompt` / `model` / `effort` support (`appendPrompt` in `src/kinds.ts`) is reused directly for `@model` launches.

### HTTP Endpoints (`src/server.ts`)

All routes follow existing auth, `guard(dir)` path validation, and `HttpError` conventions:

| Method & Path | Body / Query | Behavior |
|---|---|---|
| `GET /channels` | optional `?dir=<path>` | Returns `{ workspaces, bindings }` (filtered to `realDir(guard(dir))` if `dir` given). |
| `POST /channels` | `{ dir, name }` | Normalizes `name` to slug, rejects `"general"` / invalid / duplicate (`400`/`409`), creates channel with immutable `id: "ch_<8hex>"` (`201`), publishes `channels` WS event. |
| `PATCH /channels/:id` | `{ dir, name }` | Renames custom channel's `name` (`400` on `"general"` / invalid, `404` missing, `409` duplicate). Immutable `id` stays unchanged so bindings never need rewriting. Publishes `channels` WS event. |
| `PUT /channels/order` | `{ dir, order: string[] }` | Reorders custom channel `id`s (`"general"` always first; unknown IDs ignored, omitted existing IDs appended), publishes `channels` WS event. |
| `DELETE /channels/:id` | `?dir=<path>` | Deletes custom channel (`400` on `"general"`), atomically moves all its bindings to `"general"` preserving pins, publishes `channels` + `sessions` WS events. |
| `PUT /threads/channel` | `{ dir, key, channelId, sessionName? }` | Moves a thread (`key` = UUID or `"name:<zmxName>"`) to `channelId` (validating channel exists in workspace), publishes `channels` + `sessions` WS events. |
| `PUT /threads/pin` | `{ dir, key, pinned: boolean, channelId?, sessionName? }` | Sets or clears `pinned` on a thread, publishes `channels` + `sessions` WS events. |

### Live Events (`src/events.ts`)

- Add `channelsMessage()` emitting `{ type: "channels", workspaces, bindings }`.
- Sent on WebSocket connect in `openEvents` (alongside `sessions`, `ports`, `browser`, `feed`, `assistant`).
- Broadcast via `publishChannelsNow(server)` on every channel CRUD, thread move, or pin mutation.
- `sessionsMessage` continues publishing `Session[]` with the new optional `channelId`, `pinned`, and `workspaceDir` fields.

---

## 2. Mac Layout & Navigation (`app/src/`)

```
┌────┬────────────────┬───────────────────────────────────────┬──────────────────┐
│ ⌂  │ characterquilt │ # bugs           [🧵 2] [📌 1] [Files]│ Files / Editor / │
│────│              + │───────────────────────────────────────│ Browser          │
│ CQ │ # general      │                                       │ (existing right  │
│ RN │ # bugs    ? 2  │   Channel feed (ChannelView)          │  workbench,      │
│ BL │ # ops          │              ↕ (center swap)          │  collapsible)    │
│    │ # design       │   Thread view (ChatView / Terminal /  │                  │
│ +  │                │                ArchivedThreadView)    │                  │
│ ⚙  │                │                                       │                  │
└────┴────────────────┴───────────────────────────────────────┴──────────────────┘
```

### Far-Left Workspace Rail (`app/src/components/WorkspaceRail.tsx`)

- Replaces the horizontal top project tab strip while keeping `Layout.tabs` (`app/src/lib/tabs.ts`) as the underlying state so every open workspace's `Workbench` (Monaco editor buffers, live browser tabs, visuals) remains mounted across workspace switches.
- **Top:** Home icon (`⌘1`) with an amber badge showing total waiting ("Needs you") count across all connected servers, followed by a divider.
- **Middle:** Open project workspaces (`⌘2`–`⌘9`), each showing a crisp monogram/icon tile, active/waiting/unread indicator dot, tooltip with full path (plus server name when >1 server is connected), drag-to-reorder, and right-click menu to remove from rail (never touches files on disk).
- **Bottom:** `+` button (opens `OpenFolderDialog` to add a workspace on any connected server), followed by compact icons for Usage, Server Manager, and Settings.

### Channel Sidebar (`app/src/components/ChannelSidebar.tsx`)

- Collapsible (`⌘B`), ~210px wide.
- **When Home is active:** Renders existing `HomeList` (global Needs you / Finished / Working / Limited with inline Allow/Deny buttons) and `AssistantGroup` (global Assistant + jobs). Clicking any row jumps straight to that workspace, channel, and thread.
- **When a Workspace is active:**
  - Header: Workspace folder name (with subtle server badge when multi-server) and `+` button to create a new channel inline or via modal.
  - **Channels-only list:** `#general` pinned first, followed by custom channels in saved order (drag to reorder custom channels; right-click to Rename or Delete with confirmation). **No threads are listed in the sidebar.**
  - Each channel row shows `#name` and right-aligned rollup badges computed from all live + unread archived threads in that channel:
    - Amber `?` if any thread is `waiting`
    - Bold label + unread dot if any thread is finished and unread
    - Quiet active count (e.g. `2`) if live sessions are running in that channel

### Per-Workspace Navigation State (`app/src/lib/tabs.ts`)

Extend `Tab` with optional channel/thread selection state (persisted in window layout just like active panes):

```ts
export type ThreadRef =
  | { kind: "live"; name: string }
  | { kind: "archived"; sessionId: string; harness: Harness };

// Added to Tab:
channelId?: string;        // defaults to "general"
activeThread?: ThreadRef;  // absent => showing ChannelView; present => showing Thread view
```

### Center Swap & Thread Header

- **Channel selected (`activeThread === undefined`):** Renders `ChannelView`.
- **Thread selected (`activeThread` present):** Swaps center pane to the thread:
  - Top header breadcrumb: `#channel-name › Thread title` — clicking `#channel-name` or pressing `⌘[` returns immediately to `ChannelView`.
  - Header actions: **Pin/Unpin**, **Move to channel…**, **Archive/Close** (for live threads), **Chat / Terminal** view switch (reusing `ViewSwitch`), and right-side Workbench toggles (`Files`, `Editor`, `Browser`).
  - Live thread body reuses Blimp's full `ChatView` and `TerminalView` unchanged, preserving `OverlapBanner`, `RelevanceBanner` (V3), `RunBar`, `ModelPicker`, `EffortPicker`, `PromptCard`, drag-and-drop uploads, and visuals.
- **Right Pane (`Workbench`):** Unchanged, stays mounted per workspace, toggled by the existing header controls and shortcuts.
- **Command Palette (`⌘K`):** Searches across open workspaces, channels, active threads, and archived threads in one list.

---

## 3. Channel Feed, Popovers & `@model` Starting (`app/src/components/ChannelView.tsx`)

### Channel Top Bar

- `#channel-name` title on the left.
- **Active Threads button (`🧵` + count):** Opens a popover listing every currently running session in this channel (live status dot, title, model pill, overlap warning if any, click to open thread, one-click Archive/Close button).
- **Pinned button (`📌` + count):** Opens a popover listing every pinned thread in this channel (live or archived, with live status or "Archived" tag, click to open, quick Unpin button).
- Compact filter/search input (filters channel cards by title, opening prompt, or model pill).
- Existing right-side Workbench toggle buttons.

### Channel Timeline Feed

- Chronological feed (oldest at top, newest at bottom, auto-scrolled to bottom on channel open) with day dividers (`Today`, `Yesterday`, `Dec 11`).
- **Unified deduplication (`app/src/lib/channels.ts`):**
  - Combines live workspace sessions in this channel (excluding hidden helper sub-sessions) and archived conversations in this channel (from `GET /conversations?dir=...`).
  - Deduplicates by matching live `session.sessionId` AND any historical segment `sessionId` from `threads.json` so a live thread (including one switched across harnesses) never renders twice.
  - Plain shells and command runs appear as live thread cards while running and leave the feed cleanly when closed (since they have no chat transcript).
- **Thread Card anatomy:**
  - Title + 1-line opening prompt preview
  - Harness logo + model pill (`Opus`, `Neon`, `Codex`, `GLM`, `Shell`)
  - Live status (`Working`, `Waiting for you: …`) or closing note when finished
  - Branch / PR / overlap badge when live
  - Footer: reply count + relative last activity time, unread dot, and subtle pin indicator if pinned
  - Click anywhere on the card to open the thread; hover/right-click menu offers **Pin/Unpin**, **Move to channel…**, **Archive/Close** (if live), **Open in Terminal** (if live).

### Archived Thread View & Reply-to-Resume (`app/src/components/ArchivedThreadView.tsx`)

- Opening an archived thread immediately displays the `#channel › Title` header and a clean **loading skeleton** while fetching `GET /conversations/:id/messages?dir=...` (never flashes an empty "start a conversation" prompt).
- Renders the full read-only history using the existing `ChatMessageView` / `StepsRow` / `AgentCard` row renderer.
- Bottom reply composer says `"Reply to resume this thread…"` (with image paste and file drop).
- Submitting a reply:
  1. Uploads any attached files.
  2. Calls `POST /sessions` with `{ dir, resume: sessionId, channelId }`.
  3. On `201 { name }`, swaps `activeThread` to `{ kind: "live", name }` and dispatches the reply message through the live `ChatView` send queue once ready.
  4. On failure, stays in `ArchivedThreadView`, keeps the user's draft text intact, and shows an inline error banner.
  5. For non-resumable harnesses (e.g., unsupported custom kinds), shows `"This session can't be resumed"` with a button to start a new thread in the same channel.

### Channel Composer & `@model` Parsing (`app/src/lib/channels.ts`)

- Bottom composer in `ChannelView`: text box + compact **default model chip** (persisted per Mac in localStorage, defaulting to Claude) + file attach / image paste.
- Typing `@` opens an autocomplete menu dynamically built from the server's `GET /models` and `GET /kinds`:
  - Claude models: `@fable`, `@opus`, `@sonnet`, `@haiku`, `@claude`
  - Antigravity models: `@neon`, `@hydrogen`, `@carbon`, `@antigravity`
  - Codex: `@codex` (and available Codex model slugs)
  - GLM: `@glm`
  - Shell: `@shell`
  - Any user-defined custom kinds from `kinds.json` by `@<kind.id>`
- **Strict leading-mention rule (`parseChannelMention`):**
  - Only a leading `@<token>` at index 0 (case-insensitive) matching a known model/kind alias on that server selects the target model/kind; the `@<token>` prefix is stripped from the prompt sent to the session.
  - If the matched alias exists in the server's catalog but is currently unavailable (e.g., `@codex` not signed in, `@glm` missing key), Blimp recognizes it as an explicit selection, blocks launch, keeps the draft intact, and surfaces the server's availability reason with a shortcut to Settings > Models.
  - `@shell` with empty prompt starts an empty shell thread and opens directly in Terminal view.
  - Plain messages — or messages starting with an unknown `@foo` (like `@app/src/App.tsx` or a handle) — do **not** error; in Slice 1 they start a thread using the composer's default model chip with the full text intact. (In Slice 2, plain messages route to the channel coordinator instead.)
- **Jump immediately into the new thread:**
  - Submitting calls `POST /sessions` with `{ dir, kind, model, prompt, channelId }`.
  - On `201 { name }`, clears the composer and sets `activeThread = { kind: "live", name }` so the user lands directly inside the new thread.
  - On error (e.g., `400` because Codex isn't signed in or GLM key is missing), keeps the user's draft intact in the composer and displays an inline error with a button to open Settings > Models.

---

## 4. Edge Cases, Error Handling & Compatibility

| Scenario | Behavior |
|---|---|
| Closing / archiving an idle thread | Ends `zmx` session immediately, removes from Active Threads, preserves card in channel feed. |
| Closing / archiving a `working` or `waiting` thread | Prompts for confirmation first before killing the process (matching existing Blimp guard). |
| Thread starts in a git worktree | `workspaceDir` resolves to `work.main`; thread stays in parent repo workspace and its channel. |
| Model switched mid-thread | `blimpd` copies the thread's `channelId` and `pinned` to the new `sessionId`; channel feed deduplicates all stitched segment IDs to one live card. |
| Antigravity helper sub-sessions | Filtered out of channel history using existing root-conversation filtering (`antigravityConversations` / scripted SDK filter). |
| Custom channel deleted | Server atomically moves all bindings (live, archived, pinned) to `"general"`; any window viewing that channel falls back cleanly to `#general`. |
| Older `blimpd` without `/channels` | Mac app treats 404 / missing `channels` event as a virtual single `#general` channel per workspace; disables "New channel" with a tooltip pointing to Update Server. |
| Existing iPhone app (pre-Slice 4) | All existing `/sessions`, `/conversations`, `/folders`, `/events` routes remain backward-compatible; iOS ignores unknown `channels` events and optional fields. |
| Multiple Mac windows | Live `channels` WS event keeps channel lists, pins, and moves synchronized in real time across windows. |
| Offline / reconnecting server | Workspace tiles for that server dim gracefully and show existing reconnect banner without losing local layout or drafts. |

---

## 5. Testing & Verification Plan

### Server Unit & Integration Tests (`test/`)
- `test/channels.test.ts`:
  - Channel CRUD: create, normalize slug, reject invalid/duplicate/`"general"`, rename keeping immutable `id`, reorder, delete moving all bindings (live + archived + pinned) back to `"general"`.
  - Binding promotion: `"name:<zmx>"` → `sessionId` on first observation and across model-switch `sessionId` transitions; pin preservation and non-eviction under cap.
  - Worktree canonical workspace resolution (`work.main`).
- `test/folders.test.ts` & `test/server.test.ts`:
  - Codex archived conversations listed in `GET /conversations?dir=...`.
  - `GET /conversations/:id/messages?dir=...` reads Claude, Antigravity, and Codex transcripts without starting a session.
  - `POST /sessions` accepts `channelId`, immediately binds `"name:<zmx>"`, and supports `resume` for Codex alongside Claude and Antigravity.
  - `events.ts` emits `channels` on connect and broadcasts on channel/pin/move mutations.

### Mac Unit Tests (`app/src/lib/`)
- `app/src/lib/channels.test.ts`:
  - `parseChannelMention`: leading valid `@opus` / `@neon` / `@codex` / `@glm` / `@shell` / custom kinds vs. plain text, `@file.ts`, emails, and unavailable models.
  - Channel rollup badges (`waiting` > `unread` > active count).
  - Live + archived thread deduplication (including multi-segment switched sessions).
  - Graceful fallback to single `#general` when server has no channels support.
- `app/src/lib/tabs.test.ts`:
  - Per-workspace `channelId` and `activeThread` persistence, switching workspaces preserving state, falling back to `#general` on channel deletion, and `⌘[` thread-to-channel navigation.

### Build & Live End-to-End Verification
- Run full `bun test` (server + Mac unit tests) and `app` TypeScript + production build check.
- Verify live against a local `blimpd`: create/rename/delete custom channels, spawn threads via `@model` jumping straight into the thread, pin/unpin from channel top bar, move threads between channels, archive an idle thread + confirm guard on active thread, open archived thread with loading state and resume via reply, verify Home quick-answers, conflict/relevance banners, and right-side Workbench stay fully functional.
