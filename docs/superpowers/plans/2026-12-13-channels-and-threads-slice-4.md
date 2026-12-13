# Channels & Threads Slice 4 Implementation Plan

**Goal:** Deliver full iOS parity for Slices 1–3 plus server APNs push for channel coordinators and scheduled bot posts per `docs/superpowers/specs/2026-12-13-channels-and-threads-slice-4-design.md`.

---

## Task Breakdown (6 Sequential Tasks)

### Task 1: Server APNs Push for Channel Coordinators & Bot Posts
- **Files:** Modify `src/push/payload.ts`, `src/push/watch.ts`, `test/push.test.ts` (create if needed or inspect existing `test/push*.test.ts`).
- **Scope:** Format coordinator waits as `#<channel> coordinator` under `<workspace> · #<channel>` with `workspace` & `channelId` in userInfo; add `botPostPushPayload` & `BotPushWatcher` (quiet when green, respects Mac-active hold delay & `stillUnread` re-check, seeded on startup) wired into `startPush`.

### Task 2: BlimpKit Models, Channels, Timeline, Bot Posts, Schedules & `@`/`^` Mention Split
- **Files:** Modify `ios/BlimpKit/Sources/BlimpKit/Models.swift`, `PushNote.swift`, `SessionLinks.swift`, `Home.swift`, `Inbox.swift`; create `ios/BlimpKit/Sources/BlimpKit/Channels.swift`; add/update tests in `ios/BlimpKit/Tests/BlimpKitTests/`.
- **Scope:** Complete wire models & `/events` decoding, `Channels.swift` (channels, timeline interleaving, bot-owned archived dedup, quiet-when-green badges, schedule formatting & preset form validation, `@`/`^` mention rules & model catalog), `SessionLinks` `^` consumption, workspace grouping & coordinator/bot marks in `Drawer.projects` & `Inbox.needsYou`. Verify via `swift test --package-path BlimpKit` on `maximuss-macbook-pro`.

### Task 3: iOS Networking (`API.swift`), Store (`Store.swift`) & Push Deep-Linking (`Push.swift`)
- **Files:** Modify `ios/Blimp/Net/API.swift`, `ios/Blimp/Model/Store.swift`, `ios/Blimp/Push.swift`.
- **Scope:** Add HTTP methods for channels, pins, thread binding, coordinator (`messages`/`wake`/`model`), schedules CRUD + `run`, bot posts (`list`/`seen`/`delete`), and `start(channelId:model:effort:)`. Wire `Store` live state for `channels`, `schedules`, `runningScheduleIds`, `botPosts`, `modelsCatalog`, and per-workspace `channelId`. Upgrade `Push` to `PushDestination` (`.session` / `.channel`). Verify Xcode build on `maximuss-macbook-pro`.

### Task 4: Channels Drawer (`DrawerView.swift`), Bot Post Cards (`BotPostCardView.swift`), Channel Timeline (`ChannelView.swift`) & Root Routing (`HomeView.swift`)
- **Files:** Create `ios/Blimp/Views/BotPostCardView.swift`, `ios/Blimp/Views/ChannelView.swift`; modify `ios/Blimp/Views/DrawerView.swift`, `ios/Blimp/Views/HomeView.swift`.
- **Scope:** Channels-only workspace drawer (+ rename/delete/+ New channel + Browser tabs + legacy fallback), interleaved channel feed (urgent cross-project strip, asleep/live coordinator `ChatModel` + inline `PromptBar`, clickable thread cards, expandable shell & clickable AI bot cards, auto `markBotPostsSeen`), top-bar status pill & Threads/Pins/Jobs buttons, and `HomeView` deep-link + bot-fallback archived thread routing. Verify Xcode build on `maximuss-macbook-pro`.

### Task 5: iOS Composer Coordinator Routing, `@`/`^` Mention Split & Thread Pin/Move Actions
- **Files:** Modify `ios/Blimp/Views/InputBar.swift`, `ios/Blimp/Views/SessionView.swift`, `ios/Blimp/Views/StartView.swift`, `ios/Blimp/Views/SessionRows.swift`, `ios/Blimp/Model/RowActions.swift`, `ios/Blimp/Views/ChannelView.swift`.
- **Scope:** Trigger-aware `@` vs `^` mention suggestions in `InputBar` (models in channel / files in thread for `@`; workspace sessions everywhere for `^`), coordinator model chip picker, plain message → coordinator wake/send (with older-`blimpd` fallback) vs leading `@model` → create channel thread & jump, back-to-`#<channel>` navigation, and Pin/Unpin + Move-to-channel actions on live & archived threads. Verify Xcode build on `maximuss-macbook-pro`.

### Task 6: Top-Bar Sheets — Active Threads, Pinned Threads, Scheduled Jobs & Job Editor
- **Files:** Create `ios/Blimp/Views/ChannelSheets.swift`, `ios/Blimp/Views/JobsSheet.swift`; wire cleanly into `ChannelView.swift`, `SessionView.swift`, `StartView.swift`.
- **Scope:** `ActiveThreadsSheet`, `PinnedThreadsSheet`, `MoveChannelSheet`, `CoordinatorModelSheet`, `ChannelJobsSheet` (list, Pause/Resume with expired-one-shot guard, Run now, Edit, Delete confirm, + New job), and `JobEditorSheet` (presets + custom cron preview, AI prompt vs Shell, harness/model picker filtering unsupported custom kinds, Read-only vs Allow edits, Fresh vs Reuse thread). Verify full `BlimpKit` `swift test` + full Xcode 27.1 iOS simulator build + server tests.
