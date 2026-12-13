# Channels, Coordinator, Scheduled Jobs & Bot Posts — iOS Parity (Slice 4)

Date: 2026-12-13. Status: design.

Scope: `blimpd` server push (`src/push/`) and the iPhone app (`ios/BlimpKit/` + `ios/Blimp/`). Brings full parity with Slices 1–3 to iOS — workspace → channel drawer, interleaved channel timeline with live/asleep coordinator chat, clickable thread cards, quiet-when-green bot posts, top-bar **Threads** / **Pins** / **Jobs** sheets (with full job editor), `@` / `^` mention split, thread pin/move actions, and APNs push alerts for waiting coordinators and failed/attention scheduled jobs. Preserves full backward compatibility with older `blimpd` servers.

---

## 1. Server APNs Push (`src/push/`)

### Coordinator Waits (`src/push/payload.ts`, `src/push/watch.ts`)
- `WatchedSession` / `Shown` includes optional `coordinator?: Session["coordinator"]`.
- When `s.coordinator` is present (`{ workspace, channelId }`):
  - Resolves `#<channelName>` from `readChannels()` (falling back to `"general"` or `channelId`) and `<workspaceName>` from `basename(workspace)`.
  - Formats APNs alert title as `#<channelName> coordinator is waiting` (or `#<channelName> coordinator finished`), fallback body as `<workspaceName> · #<channelName>`, and attaches `workspace` and `channelId` to the APNs userInfo payload so tapping jumps straight to that channel feed on iPhone!

### Scheduled Bot Post Push (`src/push/bot.ts` or inside `src/push/watch.ts` & `src/push/payload.ts`)
- **`botPostPushPayload(post, channelName?)`:**
  - Title: `post.status === "error" ? "${jobName} failed" : "${jobName} needs a look"` (redacted, capped at 80 chars).
  - Body: `"${workspaceName} · #${channelName} — ${redactedSummary}"` (capped at 200 chars).
  - `aps["thread-id"]`: ASCII-safe channel-scoped key (`bot-<wsHash>-<channelId>`, <= 64 chars) so opening the channel clears its delivered bot notifications cleanly.
  - Data: `{ kind: "bot", workspace: post.workspace, channelId: post.channelId, postId: post.id }`.
- **`BotPushWatcher` (started by `startPush`):**
  - Only runs when push `creds` and registered `devices` exist.
  - First tick seeds all existing posts without sending (never floods on daemon restart).
  - Emits push events ONLY when a post newly arrives or transitions from `"running"` to `unread === true && (status === "attention" || status === "error")`. **Strict quiet when green:** `"ok"` and `"running"` posts NEVER trigger pushes.
  - Respects `dueAt(now, active())` (2-minute Mac-active hold delay) and re-checks `stillUnread` before calling APNs so if the user already saw it on the Mac, the phone stays quiet!

---

## 2. BlimpKit Core (`ios/BlimpKit/`)

- **Models (`Models.swift`):**
  - `Session`: adds optional `workspaceDir`, `channelId`, `pinned`, `segmentIds`, `coordinator: SessionCoordinator?`, plus `canonicalWorkspace`.
  - `Conversation`: adds optional `channelId`, `pinned`, `createdAt`, `replyCount`, `openingPrompt`.
  - `SessionKind`: adds optional `harness: String?`.
  - New wire types matching `src/channels.ts`, `src/coordinator.ts`, `src/schedules.ts`: `Channel`, `WorkspaceChannels`, `ThreadBinding`, `CoordinatorMeta`, `ChannelsState`, `JobSchedule`, `JobAction`, `JobStatus`, `ScheduledJob`, `BotPost`, `CoordinatorMessagesResponse`, `CoordinatorWakeResponse`, `CoordinatorModelResponse`.
  - `EventsMessage`: adds `.channels(ChannelsState)`, `.schedules([ScheduledJob], runningIds: [String])`, `.botPosts([BotPost])`.
- **`PushNote.swift`:**
  - Adds `Kind.bot`, optional `workspace`, `channelId`, `postId`; `session` becomes optional (always present for `.ask`/`.finish`, omitted for `.bot`).
- **Channels, Timeline, Badges & Schedules (`Channels.swift`):**
  - `normalizeDir`, `sameDir`, `channelsForWorkspace`, `workspaceSessions` (excludes `assistant` and `coordinator`), `findChannelCoordinator`, `coordinatorModel`, `sessionChannelId`, `convChannelId`, `sessionPinned`, `convPinned`, `ChannelThreadItem`, `buildChannelThreads`, `ChannelTimelineEntry` (`.row`, `.thread`, `.bot`), `buildChannelTimeline` (chronological interleaving + suppressing unpinned archived bot-owned threads), `ChannelBadges` (quiet-when-green + coordinator waiting/unread rollup + bot alert rollup + skipping unread on suppressed bot-owned archived threads).
  - Schedule summary & form helpers (`formatScheduleSummary`, `SchedulePresetKind`, `ScheduleFormState`, `scheduleToForm`, `formToSchedule`, `resolveEditorSchedule`, `formatNextRun`).
  - Mention helpers (`ChannelMentionTrigger`, `MentionMatch`, `ModelMentionOption`, `buildModelMentionCatalog`, `activeMention`, `leadingModelMention`) matching Mac's exact `@` / `^` split.
- **`SessionLinks.swift`, `Home.swift`, `Inbox.swift`:**
  - `SessionLinks.find` consumes optional leading `^` into the link range (`^session-name` -> clickable chip with no stray `^`).
  - `Drawer.projects` groups by `canonicalWorkspace`, excludes coordinators and assistant, and rolls coordinator waits/unreads + unread `attention`/`error` bot alerts onto workspace marks (`Mark.top`).
  - `Inbox.needsYou` labels waiting coordinators cleanly (`#<channelName> coordinator`, `<workspace> · #<channelName>`).

---

## 3. iPhone App (`ios/Blimp/`)

- **Networking & State (`API.swift`, `Store.swift`, `Push.swift`):**
  - Full HTTP client coverage for `/channels`, `/channels/:id`, `/threads/bind`, `/threads/pin`, `/channels/:id/coordinator/{messages,wake,model}`, `/schedules`, `/schedules/:id`, `/schedules/:id/run`, `/bot-posts`, `/bot-posts/seen`, `/bot-posts/:id`, and `POST /sessions` `channelId`/`model`/`effort`.
  - `Store` holds live `channels: ChannelsState?`, `schedules: [ScheduledJob]?`, `runningScheduleIds: [String]`, `botPosts: [BotPost]?`, `modelsCatalog: SwitchModelsResponse?`, and per-workspace selected `channelId` (persisted in `UserDefaults`).
  - `PushDestination` (`.session(String)` | `.channel(workspace: String, channelId: String)`) handles deep links for regular sessions, waiting coordinators, and failed/attention bot posts.
- **Navigation & Views:**
  - `DrawerView.swift`: Left strip stays workspaces (+ Assistant, Open Folder, Feed, Settings); right column shows **Channels** (`#general` + custom channels with badges, rename/delete menu, `+ New channel`) + **Browser** tabs when `store.channels != nil`, falling back to legacy Active/Earlier rows on older `blimpd`.
  - `ChannelView.swift` + `BotPostCardView.swift`: Interleaved chronological channel feed (urgent cross-project strip, read-only asleep or live `ChatModel` coordinator stream + inline `PromptBar`, clickable thread cards with pin/move/archive menu, compact `BOT` post cards with expandable shell output and AI `"View thread"`, auto `markBotPostsSeen` when focused). Top bar shows `#<channel>`, workspace subtitle, coordinator status pill, and **Threads** / **Pins** / **Jobs** sheet buttons.
  - `InputBar.swift`: Splits `@` vs `^` mentions (`@` = models in channels / files in threads; `^` = workspace sessions everywhere), adds channel coordinator model chip picker, routes plain messages to coordinator (with older-`blimpd` fallback) and leading `@model` to new channel thread creation + immediate jump!
  - `SessionView.swift`, `StartView.swift`, `SessionRows.swift`: Back goes to `#<channelName>`; toolbar/context menus add **Pin / Unpin** and **Move to channel…** for both live and archived threads.
  - `ChannelSheets.swift` & `JobsSheet.swift`: Native iOS sheets for **Active Threads**, **Pinned Threads**, **Move to Channel**, **Coordinator Model**, **Scheduled Jobs** (Pause/Resume, Run now, Edit, Delete), and **Job Editor** (presets + custom cron, AI prompt vs Shell, model picker excluding unsupported custom kinds, Read-only vs Allow edits, Fresh vs Reuse thread).

---

## 4. Verification Strategy
- **Server push (`src/push/`):** `bun test --parallel test/push.test.ts ...` locally on Linux.
- **iOS `BlimpKit` & `Blimp` app:** Sync `ios/` via `rsync` to `/tmp/blimp-ios-s4` on `maximuss-macbook-pro` (Tailscale) and run real `swift test --package-path BlimpKit` (Swift 6.4) + `/Users/mbeato/bin/xcodegen generate && xcodebuild build -project Blimp.xcodeproj -scheme Blimp -destination 'generic/platform=iOS Simulator'` (Xcode 27.1, iOS 27.1 SDK).
