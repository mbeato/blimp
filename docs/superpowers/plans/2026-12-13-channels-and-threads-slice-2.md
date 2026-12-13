# Channel Coordinator Chat & `@` / `^` Mention Split (Slice 2) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an on-demand, auto-sleeping channel coordinator per `(workspace, channelId)` with interleaved chat + thread cards in `ChannelView`, and split `@` (bots/models in channels, files in threads) from `^` (session references everywhere).

**Architecture:** `blimpd` manages private coordinator folders under `~/.blimp/coordinators/<wsHash>/<channelId>/` (mirroring `src/assistant.ts`), injects compact per-channel thread snapshots via `src/hooks.ts` on `UserPromptSubmit` when channel state changes, auto-sleeps idle coordinators after 30 minutes, and serves read-only history while asleep plus on-demand wake over HTTP. The Mac app splits `@` vs `^` in `chatrules.ts`/`ChatMention.tsx`/`ChannelComposer.tsx`, interleaves coordinator chat (live `ChatClient` + inline `PromptCard` or read-only sleeping history) with thread cards in `ChannelView`, and routes plain channel messages to the coordinator while leading `@model` continues spawning new session threads.

**Tech Stack:** TypeScript, Bun (`bun test`, `Bun.serve`), React 19, Vite 8, existing `ChatClient`/`ChatMessageView`/`PromptCard`/`channels.ts`/`assistant.ts` primitives.

**Spec:** `docs/superpowers/specs/2026-12-13-channels-and-threads-slice-2-design.md`

## Global Constraints

- Coordinator folders live exclusively under `join(blimpDir(), "coordinators", wsHash, channelId)` (mode `0700`, never inside the project repo, excluded from `recentFolders`).
- Coordinator permissions: allow reading workspace files, `blimpd overview`, and `blimpd read`; ask on `blimpd start`, `blimpd send`, `blimpd answer`, `Edit`, `Write`, `NotebookEdit`, and `SEND_TOOLS`; deny `SECRET_FILES` and `Read(~/.blimp/coordinators/**)`.
- Coordinators wake strictly on demand (never eagerly for unused channels) and auto-sleep after 30 minutes only when `state === "done"` (never while `working` or `waiting`).
- Coordinator sessions carry `Session.coordinator = { workspace, channelId }`, never appear in normal thread lists, `ActiveThreadsPopover`, or `channelBadges.activeCount`, while rolling `waiting` / `unread` onto their channel row, workspace rail dot, and Home's "Needs you".
- Symbol grammar: `@` in channels = bots/models only (`@opus`, `@neon`, `@codex`, `@glm`, `@shell`); `@` in threads = files only; `^` in BOTH channels and threads = session/thread references (`^<name>`).
- Deleting a custom channel kills its running coordinator (if any) and deletes its coordinator metadata.
- Backward compatibility: older `blimpd` without coordinator endpoints falls back cleanly in Mac app to Slice 1 behavior; existing iOS app continues working untouched.
- Never include `Co-Authored-By: Claude` or any AI attribution in commit messages.

---

### Task 1: Server Coordinator Module, Channel Meta & Hook Snapshot Injection

**Files:**
- Modify: `src/channels.ts` (add `CoordinatorMeta`, `coordinators` field on `ChannelsStore`, `setCoordinatorMeta`, `removeCoordinatorMeta`, `deleteChannel` cleanup)
- Create: `src/coordinator.ts` (naming, private folder, `blimp.md` + `.claude/settings.json` + `CLAUDE.md`, `wakeCoordinator` with concurrency lock, `readCoordinatorMessages`, `coordinatorSleepTick`, `buildChannelSnapshot`, `coordinatorSnapshotTick`, `readChannelSnapshots`, `setCoordinatorModel`)
- Modify: `src/hooks.ts` (read `channel-snapshots.json` on `UserPromptSubmit` for coordinator sessions, dedup by `channelSnapshotHash`)
- Modify: `src/sessions.ts` (add optional `coordinator?: { workspace: string; channelId: string }` on `Session`, populate in `listSessions`, exclude coordinators from normal channel binding promotion)
- Create test: `test/coordinator.test.ts`

**Interfaces:**
- Consumes: `SECRET_FILES`, `SEND_TOOLS`, `hasConversation` (`src/assistant.ts`); `ChannelsStore`, `readChannels`, `saveChannels`, `hasChannel`, `workspaceChannelsFor`, `GENERAL_CHANNEL_ID` (`src/channels.ts`); `launchFor` (`src/kinds.ts`); `isValidModelId` (`src/models.ts`); `blimpDir`, `claudeDir`, `realDir`, `startSession`, `killSession`, `listSessionsLite`, `zmxListAsync`, `parseZmxList` (`src/sessions.ts`); `readLast`, `newScan`, `ChatMessage` (`src/chat.ts`); `conversations`, `projectFolderName` (`src/folders.ts`).
- Produces:
  - `CoordinatorMeta` & `ChannelsStore.coordinators` in `src/channels.ts`
  - `src/coordinator.ts`: `COORDINATOR_IDLE_MS`, `workspaceHash`, `coordinatorName`, `coordinatorDir`, `coordinatorsRoot`, `parseCoordinatorName`, `coordinatorSettings`, `coordinatorBlimpMd`, `writeCoordinatorFiles`, `wakeCoordinator`, `setCoordinatorModel`, `killChannelCoordinator`, `readCoordinatorMessages`, `coordinatorSleepTick`, `buildChannelSnapshot`, `coordinatorSnapshotTick`, `readChannelSnapshots`, `channelSnapshotsFile`, `startCoordinators`
  - `Session.coordinator?: { workspace: string; channelId: string }` in `src/sessions.ts`

- [ ] **Step 1: Write failing unit tests in `test/coordinator.test.ts`**
  Cover: deterministic `coordinatorName` (`coord-<12hex>-<channelId>`), `writeCoordinatorFiles` (`blimp.md`, `CLAUDE.md` written once, `.claude/settings.json` permissions allow/ask/deny + `SECRET_FILES`), `wakeCoordinator` lock serialization + `--continue` when prior transcript exists, `coordinatorSleepTick` sleeping only `done` coordinators idle >=30m (never `working` or `waiting`), `readCoordinatorMessages` reading newest transcript read-only, `buildChannelSnapshot` + `writeHookStatus` injecting `additionalContext` on `UserPromptSubmit` only when snapshot hash changes, and `listSessions` tagging `session.coordinator`.
- [ ] **Step 2: Run `bun test test/coordinator.test.ts` to verify RED**
- [ ] **Step 3: Implement `src/channels.ts`, `src/coordinator.ts`, `src/hooks.ts`, `src/sessions.ts`**
  (Export `SEND_TOOLS` from `src/assistant.ts` so `src/coordinator.ts` reuses it directly without duplication!)
- [ ] **Step 4: Run `bun test test/coordinator.test.ts test/channels.test.ts test/channels-integration.test.ts test/sessions.test.ts test/hooks.test.ts`**
  Expected: PASS.
- [ ] **Step 5: Commit**

---

### Task 2: CLI Flags, Coordinator HTTP API, Events & Recent-Folder Exclusion

**Files:**
- Modify: `src/overview.ts` (add `--dir` and `--channel` filtering to `overviewText` and `runOverview`, skip coordinator sessions)
- Modify: `src/act.ts` (add `--channel <id>` flag to `runStart` forwarding `channelId` to `POST /sessions`)
- Modify: `src/events.ts` (include `coordinators` in `channelsMessage()`)
- Modify: `src/server.ts` (add `GET /channels/:id/coordinator/messages`, `POST /channels/:id/coordinator/wake`, `PUT /channels/:id/coordinator/model`; kill coordinator on `DELETE /channels/:id`; exclude `coordinatorsRoot()` from `recentFolders`; start `startCoordinators()` in `serve()`)
- Modify: `src/folders.ts` (ensure `recentFolders` excludes any folder under `coordinatorsRoot()` / `hidden` prefix skip)
- Modify: `test/overview.test.ts`, `test/server.test.ts`

**Interfaces:**
- Consumes from Task 1: `wakeCoordinator`, `setCoordinatorModel`, `killChannelCoordinator`, `readCoordinatorMessages`, `coordinatorsRoot`, `startCoordinators`, `coordinatorName` (`src/coordinator.ts`).
- Produces:
  - `GET /channels/:id/coordinator/messages?dir=<path>` → `200 { name, running, model?, messages }`
  - `POST /channels/:id/coordinator/wake` `{ dir }` → `200 { name, woke, model? }`
  - `PUT /channels/:id/coordinator/model` `{ dir, model? }` → `200 { model? }`
  - `blimpd overview [--dir <path>] [--channel <id>]` and `blimpd start <folder> [--channel <id>] ...`

- [ ] **Step 1: Add failing tests in `test/overview.test.ts` and `test/server.test.ts`**
  Cover: `overviewText` with `dir`/`channel` filter & skipping `s.coordinator`; `runStart` `--channel` flag; HTTP routes `GET .../coordinator/messages` (asleep returns `[]`, `running: false`), `PUT .../coordinator/model` (sets & clears model, broadcasts `channels` WS event with `coordinators`), `POST .../coordinator/wake` validation (`400`/`404`), `DELETE /channels/:id` clearing coordinator meta, and `recentFolders` excluding `~/.blimp/coordinators/**`.
- [ ] **Step 2: Run targeted tests to verify RED**
- [ ] **Step 3: Implement `src/overview.ts`, `src/act.ts`, `src/events.ts`, `src/folders.ts`, `src/server.ts`**
- [ ] **Step 4: Run `bun test test/overview.test.ts test/coordinator.test.ts test/folders.test.ts` and `test/server.test.ts` (channels/coordinator tests)**
  Expected: PASS.
- [ ] **Step 5: Commit**

---

### Task 3: Mac API, Interleaved Timeline Helpers & `@` vs `^` Mention Split

**Files:**
- Modify: `app/src/lib/api.ts` (add `CoordinatorMeta`, `CoordinatorMessages`, `Session.coordinator`, `ChannelsState.coordinators`, `Api.coordinatorMessages`, `Api.wakeCoordinator`, `Api.setCoordinatorModel`)
- Modify: `app/src/lib/events.ts` (forward `coordinators` in `channels` WS frame)
- Modify: `app/src/lib/channels.ts` (exclude coordinator sessions from `workspaceSessions` and `activeCount`; add `findChannelCoordinator`, `coordinatorModelFor`, `buildChannelTimeline` merging coordinator `ChatMessage[]` + `ChannelThreadItem[]` chronologically; update `channelBadges` to roll coordinator `waiting`/`unread` onto channel badges without adding to `activeCount`)
- Modify: `app/src/lib/chatrules.ts` (update `mentionAt` to return `{ trigger: "@" | "^", start, end, query }`)
- Modify: `app/src/components/ChatMention.tsx` (`buildMentionItems` filtered strictly by `trigger`: `"^"` → sessions only inserting `^${s.name}`; `"@"` → files only inserting `@${f}`)
- Modify: `app/src/components/ChatMessageView.tsx` (recognize `^<sessionName>` as well as bare `<sessionName>` for clickable session chips)
- Modify: `app/src/components/ChatView.tsx` (wire trigger-aware `mentionAt` + `buildMentionItems` so `@` shows files only and `^` shows sessions only)
- Modify: `app/src/lib/chatrules.test.ts`, `app/src/lib/channels.test.ts`

**Interfaces:**
- Produces:
  - `ChannelTimelineEntry`: `{ kind: "thread"; at: number; key: string; item: ChannelThreadItem } | { kind: "row"; at: number; key: string; row: Row; metaEnd?: ... }` (or clean typed union consumed directly by `ChannelView`)
  - `MentionTrigger = "@" | "^"` and trigger-aware `mentionAt` / `buildMentionItems`

- [ ] **Step 1: Write/update failing tests in `app/src/lib/chatrules.test.ts` and `app/src/lib/channels.test.ts`**
  Cover: `mentionAt` distinguishing `@` vs `^`; `buildMentionItems` returning ONLY sessions for `^` (with `^` insert prefix) and ONLY files for `@`; `workspaceSessions` excluding `s.coordinator`; `channelBadges` counting coordinator `waiting`/`unread` without inflating `activeCount`; `buildChannelTimeline` interleaving coordinator rows and thread cards chronologically.
- [ ] **Step 2: Run `cd app && bun test src/lib/chatrules.test.ts src/lib/channels.test.ts` to verify RED**
- [ ] **Step 3: Implement `api.ts`, `events.ts`, `channels.ts`, `chatrules.ts`, `ChatMention.tsx`, `ChatMessageView.tsx`, `ChatView.tsx`**
- [ ] **Step 4: Run `cd app && bun test src && bun run build`**
  Expected: PASS with 0 errors.
- [ ] **Step 5: Commit**

---

### Task 4: Channel Composer Coordinator Routing & `^session` Autocomplete

**Files:**
- Modify: `app/src/components/ChannelComposer.tsx`
- Modify: `app/src/components/ChannelComposer.test.ts`
- Modify (if needed): `app/src/styles/channels.css`

**Interfaces:**
- Consumes from Task 3: `mentionAt`, `insertMention` (`app/src/lib/chatrules.ts`); `parseChannelMention`, `buildModelMentions`, `ChannelThreadItem` (`app/src/lib/channels.ts`); `Api.wakeCoordinator`, `Api.setCoordinatorModel`.
- Produces:
  - Extended `ChannelComposer` supporting:
    - Plain message (no leading `@model`) → routes to `onSendCoordinator(text, uploadedPaths)` when coordinator mode is enabled (with fallback to Slice 1 default-model thread start on older `blimpd` lacking coordinator support!).
    - Leading `@model` → spawns new session thread via `api.createSession` and calls `onStarted(name, initialView)`.
    - Leading `@` autocomplete = bots/models only (`@opus`, `@neon`, `@codex`, `@glm`, `@shell`, custom kinds).
    - `^` anywhere in text = session/thread picker (lists active + recent workspace threads, inserting `^<name>` cleanly without triggering `@model`).
    - Compact left chip shows coordinator model picker (`Claude`, `Opus`, `Sonnet`, `Haiku`, `Fable`) when coordinator mode is enabled (or fallback default model chip on older `blimpd`).

- [ ] **Step 1: Add failing tests in `app/src/components/ChannelComposer.test.ts`**
  Cover: plain message routing to coordinator vs leading `@model` spawning a thread; `^` session picker matching workspace threads and inserting `^<name>`; placeholder & coordinator chip labeling.
- [ ] **Step 2: Run `cd app && bun test src/components/ChannelComposer.test.ts` to verify RED**
- [ ] **Step 3: Implement updates in `app/src/components/ChannelComposer.tsx`**
- [ ] **Step 4: Run `cd app && bun test src/components/ChannelComposer.test.ts && bun run build`**
  Expected: PASS.
- [ ] **Step 5: Commit**

---

### Task 5: Interleaved Channel Timeline UI (`ChannelView` Live Coordinator Stream & Inline `PromptCard`)

**Files:**
- Modify: `app/src/components/ChannelView.tsx`
- Modify: `app/src/components/ChannelView.test.ts`
- Modify: `app/src/styles/channels.css`

**Interfaces:**
- Consumes: `ChatClient`, `initial`, `ChatState` (`app/src/lib/chat.ts`); `rows`, `activity`, `pendingTools` (`app/src/lib/chatrows.ts`); `turnMeta`, `dayLabel`, `sameDay` (`app/src/lib/chatdoc.ts`); `chatPrompt` (`app/src/lib/chatview.ts`); `ChatMessageView`, `StepsRow`, `AgentCard`, `ChangedFilesRow`, `TurnFooter`, `ChatActivity`, `PromptCard`, `LinksContext`; `buildChannelTimeline`, `findChannelCoordinator`, `coordinatorModelFor`.
- Produces:
  - `ChannelView` rendering:
    - Top bar: `#<channel.name>`, subtle Coordinator status pill (`Asleep` / `Ready` / `Working` / `Needs you`) + model picker, `Threads` (`🧵`), `Pins` (`📌`), Search filter, and Workbench toggles.
    - Interleaved chronological feed: coordinator user/assistant turns, tool steps, changed files, turn footers, live streaming `draft`, `ChatActivity`, inline `PromptCard` (Allow/Deny directly in channel feed!), clickable `^session` chips (`onOpenThread`), AND thread cards (clickable to center-swap into the thread!).
    - While coordinator is asleep: loads read-only history via `api.coordinatorMessages(channel.id, dir)` (zero wake!), seamlessly switching to live `ChatClient` over `/sessions/<coordName>/chat` once woken (and sending pending message once live).
    - Stop button when coordinator is working (`client.interrupt()`).

- [ ] **Step 1: Add failing tests in `app/src/components/ChannelView.test.ts`**
  Cover: interleaved timeline rendering both coordinator messages and thread cards in chronological order, inline `PromptCard` visibility when coordinator is waiting, coordinator status badge in top bar, and search filtering across both coordinator text and thread cards.
- [ ] **Step 2: Run `cd app && bun test src/components/ChannelView.test.ts` to verify RED**
- [ ] **Step 3: Implement interleaved coordinator stream + inline `PromptCard` in `app/src/components/ChannelView.tsx` and styles in `app/src/styles/channels.css`**
- [ ] **Step 4: Run `cd app && bun test src/components/ChannelView.test.ts && bun run build`**
  Expected: PASS.
- [ ] **Step 5: Commit**

---

### Task 6: Wire Coordinator Across `WorkspaceCenter`, `App`, `HomeList`, `WorkspaceRail`, `Palette` & Full Verification

**Files:**
- Modify: `app/src/components/WorkspaceCenter.tsx` (pass workspace sessions/coordinator info, `front`, visual opener, and `onOpenPath` into `ChannelView`)
- Modify: `app/src/App.tsx` (update `resolveSessionOpenTarget` so clicking a waiting coordinator from Home/Notification jumps directly to `(workspace, channelId)` with `activeThread = undefined`; update `viewingForFrontTab` so viewing a channel with a live coordinator marks coordinator messages seen and suppresses notifications while focused; pass coordinator model update handler)
- Modify: `app/src/lib/home.ts` (label waiting/working coordinator rows cleanly as `<workspace> · #<channelName>` in HomeList!)
- Modify: `app/src/components/WorkspaceRail.tsx` (include coordinator waiting/unread state in workspace tile dots!)
- Modify: `app/src/components/Palette.tsx` (don't list raw `coord-...` sessions as duplicate thread rows in `⌘K` — channels already represent them!)
- Modify: `app/src/App.test.ts`, `app/src/lib/home.test.ts`, `app/src/components/Palette.test.ts`, `app/src/components/WorkspaceRail.test.ts`

- [ ] **Step 1: Add failing tests in `app/src/App.test.ts`, `app/src/lib/home.test.ts`, `app/src/components/Palette.test.ts`, `app/src/components/WorkspaceRail.test.ts`**
  Cover: `resolveSessionOpenTarget` routing coordinator sessions to `{ dir: workspace, channelId, openChannelOnly: true }`; `viewingForFrontTab` marking active channel coordinator seen when viewing channel feed; `HomeList` labeling coordinator cleanly; `Palette` omitting raw coordinator rows; `WorkspaceRail` lighting up amber dot when a channel coordinator is waiting.
- [ ] **Step 2: Run targeted tests to verify RED**
- [ ] **Step 3: Implement wiring in `WorkspaceCenter.tsx`, `App.tsx`, `home.ts`, `WorkspaceRail.tsx`, `Palette.tsx`**
- [ ] **Step 4: Run full Mac test suite, production build, and server test suite**
  1. `cd /Users/mbeato/blimp/.worktrees/channels-threads-slice-2/app && bun test src && bun run build`
  2. `cd /Users/mbeato/blimp/.worktrees/channels-threads-slice-2 && bun test test/coordinator.test.ts test/channels.test.ts test/channels-integration.test.ts test/overview.test.ts test/folders.test.ts test/sessions.test.ts test/hooks.test.ts`
- [ ] **Step 5: Commit**
