# Channels & Threads Slice 3 Implementation Plan

**Goal:** Build Scheduled Jobs & Bot Posts end-to-end across `blimpd` (`src/`) and the Mac app (`app/`) per `docs/superpowers/specs/2026-12-13-channels-and-threads-slice-3-design.md`.

**Architecture:** Thin server-backed scheduler (`~/.blimp/schedules.json` + `~/.blimp/bot-posts.json`) running shell commands and headless AI harness commands (`claude -p`, `codex exec`, `agy -p`) with strict read-only default and safe worker opt-in, broadcasting live state over `/events`, and rendering quiet-when-green bot cards + a top-bar Jobs popover/editor inside `ChannelView`.

---

## Task Breakdown (6 Sequential Tasks)

### Task 1: Server Schedule Store, Cron Engine & Bot Posts Store
- **Files:** Create `src/schedules.ts`, `test/schedules.test.ts`.
- **Scope:** Data models (`ScheduledJob`, `JobSchedule`, `JobAction`, `BotPost`), zero-dependency 5-field cron parser & `nextCronRun`, `computeNextRun`, atomic `0600` persistence for `schedules.json` & `bot-posts.json` with validation/caps/canonical `realDir`, CRUD helpers, `deleteChannelSchedules`, `moveChannelBotPosts`, `markBotPostsSeen`.

### Task 2: Server Job Runner, Safety Profiles & Scheduler Loop
- **Files:** Create `src/scheduler.ts`, `test/scheduler.test.ts`; export `writeWorkerSettings` / reuse `src/worker.ts` & `SECRET_FILES` / `SEND_TOOLS` from `src/assistant.ts`.
- **Scope:** `scheduleReadOnlySettings`, `parseJobStatus`, `runShellJob` (login shell, redacted 40-line output, exit code, timeout), `runPromptJob` (Claude/GLM/Codex/Antigravity headless commands, `readonly` vs `worker`, `fresh` vs `reuse` + live collision guard, channel binding on new transcript), `Scheduler` class (15s tick, startup crash/missed-run reconciliation, single-flight `runningIds`, `runNow`), full unit tests with mock runners.

### Task 3: Server HTTP API, `/events` WS, CLI (`blimpd schedule`) & Coordinator Wiring
- **Files:** Create `src/schedule-cli.ts`, `test/schedule-cli.test.ts`; modify `src/server.ts`, `src/events.ts`, `src/main.ts`, `src/coordinator.ts`, `test/coordinator.test.ts`, `test/server.test.ts`.
- **Scope:** HTTP routes (`/schedules`, `/schedules/:id`, `/schedules/:id/run`, `/bot-posts`, `/bot-posts/seen`, `/bot-posts/:id`), `DELETE /channels/:id` schedule deletion + bot post move to `#general`, `/events` `schedules` & `bot-posts` messages + `publishSchedulesNow` / `publishBotPostsNow`, `blimpd schedule` CLI subcommands, coordinator `allow` (`schedule list`) & `ask` (`add/run/pause/resume/delete`) + `blimp.md` docs, startup `startScheduler()`.

### Task 4: Mac API, WS Events, Timeline Interleaving, Badges, Home & Notification Watcher
- **Files:** Modify `app/src/lib/api.ts`, `app/src/lib/events.ts`, `app/src/lib/connection.ts`, `app/src/lib/channels.ts`, `app/src/lib/home.ts`, `app/src/lib/waiting.ts`; update tests (`channels.test.ts`, `home.test.ts`, `waiting.test.ts`).
- **Scope:** Client types & HTTP methods, `ServerLink` live `schedules`/`runningScheduleIds`/`botPosts` state, `buildChannelTimeline` interleaving + duplicate bot-owned archived thread suppression, `channelBadges` quiet-when-green unread rollup, `formatScheduleSummary`, `botPostLabel` + Home alert rows, `BotPostWatcher` clickable macOS notifications (quiet when green, suppressed when viewing channel, deduped via `claimNotice`).

### Task 5: Jobs Popover & Job Editor Dialog UI
- **Files:** Create `app/src/components/JobsManager.tsx`, `app/src/components/JobsManager.test.ts`; modify `app/src/components/ThreadPopovers.tsx` (export `PopoverShell` if helpful), `app/src/styles/channels.css`.
- **Scope:** `ChannelJobsPopover` (list channel jobs, next run, last status dot, enable/pause toggle, Run now, Edit, Delete, + New job), `JobEditorDialog` (preset schedule builder + custom cron with validation, AI prompt vs Shell command switch, model/harness catalog picker, Read-only vs Allow edits toggle, Fresh run vs Reuse thread toggle), theme-token CSS.

### Task 6: Bot Cards in `ChannelView`, Top-Bar `Jobs` Button, App/Rail/Sidebar/Home Wiring & Final Polish
- **Files:** Modify `app/src/components/ChannelView.tsx`, `app/src/components/WorkspaceCenter.tsx`, `app/src/components/ChannelSidebar.tsx`, `app/src/components/WorkspaceRail.tsx`, `app/src/components/HomeList.tsx`, `app/src/App.tsx`, `app/src/styles/channels.css`; update tests (`ChannelView.test.ts`, `WorkspaceRail.test.ts`, `App.test.ts`, `ChannelSidebar.test.ts`).
- **Scope:** Render interleaved `BotPostCard`s with `BOT` badge, quiet-when-green styling, inline shell output expand, AI `"View thread"` open/resume, search filtering, top-bar `Jobs` button + popover + editor, auto `POST /bot-posts/seen` when viewing a channel with focus, workspace rail unread dots, Home clickable alert rows, and `BotPostWatcher` click-to-jump wiring in `App.tsx`.
