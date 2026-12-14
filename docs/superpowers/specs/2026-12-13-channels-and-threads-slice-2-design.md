# Channel Coordinator Chat & `@` / `^` Mention Split (Slice 2)

Date: 2026-12-13. Status: design.

Scope: `blimpd` (`src/`) and the Mac app (`app/`). Adds an on-demand, auto-sleeping **channel coordinator** per `(workspace, channelId)`, interleaves coordinator chat with thread cards inside `ChannelView`, and cleanly separates `@` (bots/models in channels, files in threads) from `^` (session/thread references everywhere).

## Goals & Principles

1. **On-demand, zero-idle-cost coordinators:** Every channel gets a private coordinator managed by `blimpd` under `~/.blimp/coordinators/<wsHash>/<channelId>/`. Nothing starts until the user sends a plain message in that channel, and idle coordinators automatically sleep after 30 minutes while keeping full history on disk.
2. **Read freely, ask before acting:** Mirrors `src/assistant.ts` — coordinators read files in the workspace repo, inspect channel overview, and read any thread transcript freely, while always asking (inline Allow/Deny `PromptCard`) before starting a thread, messaging a running thread, answering a thread prompt, or running write/send actions.
3. **Unambiguous symbol grammar:**
   - `#` = channels (`#general`, `#bugs`)
   - `@` = bots/models in channels (`@opus`, `@neon`, `@codex`, `@glm`, `@shell`), and repo files only inside threads (`@src/channels.ts`)
   - `^` = session/thread references (`^Fix login timeout`) in both channels and threads
4. **Unified interleaved timeline:** Plain channel messages + coordinator replies (with live drafts, tool steps, and inline Allow/Deny cards) interleave chronologically with thread cards in `ChannelView`.

---

## 1. Server Coordinator Architecture (`src/`)

### Coordinator Identity & Storage (`src/coordinator.ts`)

- **Workspace hash:** `wsHash = createHash("sha256").update(realDir(workspace)).digest("hex").slice(0, 12)`.
- **Deterministic `zmx` session name:** `coord-${wsHash}-${channelId}` (guaranteed `isSafeName`, max ~30 chars, safely under macOS 103-byte `zmx` socket limit).
- **Private directory:** `join(blimpDir(), "coordinators", wsHash, channelId)` (mode `0700`, excluded from `recentFolders` alongside `assistantDir()`).
- **Files written on every wake (`writeCoordinatorFiles`):**
  - `blimp.md` (atomic `0600`): names the workspace repo path, `#channelName`, and exact commands:
    - Read freely: `${cmd} overview --dir <workspace> --channel <channelId>`, `${cmd} read <session-or-id> [--last N]`, `Read(<workspace>/**)`, `Grep`, `Glob`.
    - Ask before acting: `${cmd} start <workspace> --channel <channelId> [--kind <k>] [--model <m>] <message>`, `${cmd} send <session> <message>`, `${cmd} answer <session> <n>`.
  - `.claude/settings.json` (atomic `0600`):
    - `defaultMode: "default"`
    - `allow`: `Bash(blimpd overview*)`, `Bash(<cmd> overview*)`, `Bash(blimpd read:*)`, `Bash(<cmd> read:*)`, `Read(<workspace>/**)`, `Grep(<workspace>/**)`, `Glob(<workspace>/**)`
    - `ask`: `Bash(blimpd start:*)`, `Bash(<cmd> start:*)`, `Bash(blimpd send:*)`, `Bash(<cmd> send:*)`, `Bash(blimpd answer:*)`, `Bash(<cmd> answer:*)`, `Edit`, `Write`, `NotebookEdit`, and `SEND_TOOLS` (from `src/assistant.ts`)
    - `deny`: `SECRET_FILES` (from `src/assistant.ts`) plus `Read(~/.blimp/coordinators/**)`
  - `CLAUDE.md` (written once if absent): `@blimp.md` + comment for user's per-channel custom instructions.
- **Channel model preference & registry (`src/channels.ts`):**
  - Extend `ChannelsStore` with optional `coordinators?: Record<string, CoordinatorMeta>` keyed by `coord-${wsHash}-${channelId}`:
    ```ts
    export type CoordinatorMeta = {
      workspace: string;   // canonical realDir(workspace)
      channelId: string;   // "general" or "ch_<8hex>"
      model?: string;      // optional Claude model id ("opus", "sonnet", "haiku", "fable")
      updatedAt: number;
    };
    ```
  - Persisted atomically in `channels.json` and broadcast in the existing `channels` WS event (`{ type: "channels", workspaces, bindings, coordinators }`).

### Lifecycle: Wake on Demand, Auto-Sleep, Model Change, Channel Deletion

- **Wake (`wakeCoordinator(workspace, channelId, opts?)`):**
  1. Validates `channelId` exists in `workspace`.
  2. Ensures `CoordinatorMeta` is recorded in `channels.json`.
  3. Writes fresh `blimp.md` / `.claude/settings.json` / `CLAUDE.md`.
  4. If `zmx` session `coord-${wsHash}-${channelId}` is already running, returns `{ name, woke: false }`.
  5. Serializes concurrent wakes for the same channel via an in-memory lock map so double-sends never spawn duplicate sessions.
  6. Launches Claude via `launchFor("claude", undefined, ..., { model })` + `--permission-mode default` + (`--continue` when `hasConversation(coordDir, claudeDir())` is true), then `startSession(coordDir, { name, exact: true, kind: "claude", run })`. Returns `{ name, woke: true }`.
- **Auto-sleep (`coordinatorSleepTick`):**
  - Runs every 60 seconds in `serve()` (`src/server.ts`).
  - For any live coordinator session with `s.state === "done"` (never `working` or `waiting`) and `now - lastActivity(s) >= 30 * 60_000`, calls `killSession(s.name)` cleanly. Transcript remains on disk; next wake resumes with `--continue`.
- **Model preference (`setCoordinatorModel(workspace, channelId, model)`):**
  - Validates `model` (empty/undefined resets to default, else valid Claude model alias/id via `isValidModelId`).
  - Updates `CoordinatorMeta.model` in `channels.json` and broadcasts `channels` WS event.
  - If the coordinator is currently running and idle (`state === "done"`), kills it cleanly so the next wake uses `--continue --model <model>` (if working/waiting, applies on next wake).
- **Channel deletion (`DELETE /channels/:id`):**
  - Kills the deleted custom channel's running coordinator (if any) and removes its `CoordinatorMeta` entry from `channels.json`.
- **Read-only history while asleep (`readCoordinatorMessages(workspace, channelId, limit = 200)`):**
  - Reads the newest JSONL transcript under `<claudeDir>/projects/<projectFolderName(realDir(coordDir))>/` using `readLast(file, newScan(workspace), limit)`. Returns `[]` if never woken yet.

### Session Tagging & Automatic Silent Thread Awareness

- **`Session` enrichment (`src/sessions.ts`):**
  - Optional field `coordinator?: { workspace: string; channelId: string }` populated whenever a live session's name matches a `CoordinatorMeta` entry (or parses `coord-<12hex>-<channelId>`).
  - Coordinator sessions are excluded from normal `workspaceSessions(...)` thread lists, `ActiveThreadsPopover`, `channelBadges.activeCount`, and `recentFolders`!
  - Coordinator sessions ARE included in `HomeList` when `state === "waiting"` (so Allow/Deny prompts show up in Home's "Needs you", and clicking jumps straight to that workspace & channel!).
- **Automatic channel snapshot injection (`src/coordinator.ts` + `src/hooks.ts`):**
  - Background loop (`coordinatorSnapshotTick`, every 15s while any coordinator is running — plus refreshed synchronously inside `wakeCoordinator`) writes `~/.blimp/channel-snapshots.json` (mode `0600`) mapping `coordName -> { hash, text, updatedAt }` with a compact summary of the channel's active threads + up to 5 recent archived threads (title, harness/model, state, note, branch, PR, overlaps).
  - In `src/hooks.ts` on `UserPromptSubmit`: if `session` has a fresh entry in `channel-snapshots.json` and `snapshot.hash !== channelSnapshotHash` (persisted in `~/.blimp/status/<session>.json`), emits `additionalContext` with the compact channel snapshot! Zero injection when nothing changed; zero visible chat clutter.
- **CLI extensions (`src/overview.ts`, `src/act.ts`):**
  - `blimpd overview [--dir <folder>] [--channel <channelId>]`: filters output to that workspace (including linked worktrees via `workspaceDir ?? dir`) and/or channel, and excludes coordinator sessions.
  - `blimpd start <folder> [--channel <channelId>] ...`: passes `channelId` in `POST /sessions` so coordinator-delegated threads land in the same channel.

### HTTP API (`src/server.ts`)

| Method & Path | Body / Query | Behavior |
|---|---|---|
| `GET /channels/:id/coordinator/messages` | `?dir=<path>` | Returns `{ name, running, model?, messages: ChatMessage[] }` without waking the coordinator. |
| `POST /channels/:id/coordinator/wake` | `{ dir }` | Wakes (or reuses) the channel coordinator, refreshes channel snapshot, returns `200 { name, woke, model? }`. |
| `PUT /channels/:id/coordinator/model` | `{ dir, model?: string }` | Sets or clears the channel coordinator's Claude model, returns `200 { model? }`, broadcasts `channels` WS event. |

---

## 2. `@` (Models / Files) vs. `^` (Session References) Grammar

- **Pure parser (`app/src/lib/chatrules.ts`):**
  - Replace/extend `mentionAt(text, caret)` with trigger-aware detection:
    ```ts
    export type MentionTrigger = "@" | "^";
    export type MentionMatch = { trigger: MentionTrigger; start: number; end: number; query: string };
    ```
  - `mentionAt(text, caret)` detects the current whitespace-delimited token ending at `caret` starting with `"@"` OR `"^"`.
  - Keep `insertMention(text, match, value)` unchanged (inserts `^<sessionName> ` or `@<filePath> ` cleanly).
- **Inside Threads (`ChatView.tsx` + `ChatMention.tsx`):**
  - When `mention.trigger === "^"`: `buildMentionItems` returns **Sessions ONLY** (inserting `^${s.name}`).
  - When `mention.trigger === "@"`: `buildMentionItems` returns **Files ONLY** (inserting `@${f}`).
  - In `ChatMessageView.tsx`: session chip linker matches BOTH `^<sessionName>` and bare `<sessionName>` cleanly (clicking opens that session!).
- **Inside Channels (`ChannelComposer.tsx`):**
  - Leading `@` (caret inside index-0 token `/^@([A-Za-z0-9._-]*)$/`): opens **Bots / Models** autocomplete (`@opus`, `@neon`, `@codex`, `@glm`, `@shell`, etc.) — submitting spawns a new session thread and jumps straight into it.
  - `^` anywhere in the text (via `mentionAt` when `trigger === "^"`): opens **Session / Thread** autocomplete listing workspace active + recent threads (inserting `^${s.name}` or `^${c.sessionId}`), usable BOTH in plain coordinator messages AND inside `@model` thread prompts (e.g., `@codex review ^blimp-162319`).

---

## 3. Unified Interleaved Channel Timeline (`ChannelView.tsx` + `WorkspaceCenter.tsx`)

### Channel Top Bar
- `#channel-name`
- **Coordinator chip:** Shows coordinator state (`Asleep`, `Ready`, `Working`, `Needs you`) + clickable model selector (`Claude`, `Opus`, `Sonnet`, `Haiku`, `Fable`) calling `api.setCoordinatorModel(channel.id, dir, model)`.
- **Threads (`🧵 N`)** popover (excludes coordinator), **Pins (`📌 N`)** popover, search filter, and Workbench toggles.

### Interleaved Feed (`buildChannelTimeline` in `app/src/lib/channels.ts`)
- Merges two streams chronologically (oldest top, newest bottom) with shared day dividers (`dayLabel` / `sameDay`):
  1. **Coordinator messages** (from live `ChatClient` connected to `coordSession.name` when awake, OR read-only `GET /channels/:id/coordinator/messages` while asleep) rendered using Blimp's existing `ChatMessageView`, `StepsRow`, `AgentCard`, `ChangedFilesRow`, `TurnFooter`, plus live streaming `draft`, `ChatActivity`, and inline `PromptCard` Allow/Deny when the coordinator asks permission!
  2. **Thread cards** (`ChannelThreadItem[]`, anchored at `createdAt`), clickable to open the thread via center swap.
- **Sending from `ChannelComposer`:**
  - **Leading `@model`:** Identical to Slice 1 — creates a new session thread (`POST /sessions`) and jumps straight into that thread.
  - **Plain message (no leading `@model`):**
    1. If server supports coordinators (`link.channels !== null` and not 404): calls `POST /channels/:id/coordinator/wake`, connects live `ChatClient` to the returned coordinator `name`, and sends the message (with any uploaded attachments from `~/.blimp/uploads`) right in the channel feed — staying in the channel view so the coordinator replies inline!
    2. While waking, shows the user's optimistic pending message bubble + subtle `"Waking coordinator…"` indicator (preserving draft if wake fails).
    3. Older `blimpd` fallback (404 on `/coordinator/wake`): falls back seamlessly to Slice 1 behavior (starts a thread using the default model).
- **Channel sidebar & Home badges:**
  - `channelBadges` excludes coordinator from `activeCount`, while rolling up coordinator `state === "waiting"` → amber `?` and coordinator `unread` → blue unread dot onto the channel row.
  - `HomeList` includes waiting coordinators (labeled `<workspace> · #<channel>`) and clicking jumps straight to that workspace and channel (`activeThread = undefined`)!

---

## 4. Edge Cases, Error Handling & Testing

| Scenario | Behavior |
|---|---|
| Concurrent plain messages while coordinator is waking | Server lock serializes `wakeCoordinator` per `(workspace, channelId)` so only one `zmx` session starts; client queues subsequent messages on the same `ChatClient`. |
| Coordinator sleeping when user opens channel | Zero process spawned; `GET /channels/:id/coordinator/messages` loads past coordinator chat read-only and interleaves it with thread cards. |
| Coordinator asking Allow/Deny while user is in another channel or workspace | Channel row gets amber `?`, Workspace rail tile gets amber dot, Home "Needs you" lists it; clicking jumps straight to that channel with inline `PromptCard`. |
| Custom channel renamed while coordinator is running | Immutable `channelId` keeps the same coordinator directory & session name; `blimp.md` refreshes with the new `#name` on next wake. |
| Custom channel deleted while coordinator is running | Server kills the coordinator session and deletes its `CoordinatorMeta`; transcripts are not exposed as normal threads. |
| Older `blimpd` without coordinator endpoints | `GET /channels/:id/coordinator/messages` 404 is treated cleanly as unsupported; plain messages fall back to Slice 1 default-model thread creation. |
| Coordinator idle for 30 minutes | Auto-sleeps only when `state === "done"` (never kills `working` or `waiting` coordinators). |

### Testing Plan
- **Server (`test/coordinator.test.ts`, `test/server.test.ts`):** Coordinator naming/paths/settings/secret-deny rules, wake lock serialization, idle sleep filter (skips working/waiting, sleeps done >=30m), `channel-snapshots.json` + `UserPromptSubmit` hook injection & hash dedup, `blimpd overview --dir --channel` & `blimpd start --channel`, HTTP routes (`messages`, `wake`, `model`), channel deletion killing coordinator, and `recentFolders` excluding `~/.blimp/coordinators`.
- **Mac (`app/src/lib/chatrules.test.ts`, `app/src/lib/channels.test.ts`, component tests):** `@` vs `^` trigger separation in `mentionAt` and `ChatMention`, `buildChannelTimeline` chronological interleaving + search filtering, `channelBadges` excluding coordinator from `activeCount` while bubbling coordinator waiting/unread, `ChannelComposer` routing plain text → coordinator vs `@model` → new thread + `^session` insertion, and `resolveSessionOpenTarget` jumping a waiting coordinator to its channel.
