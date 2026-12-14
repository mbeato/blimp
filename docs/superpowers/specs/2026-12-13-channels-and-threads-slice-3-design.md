# Scheduled Jobs & Bot Posts (Slice 3)

Date: 2026-12-13. Status: design.

Scope: `blimpd` (`src/`) and the Mac app (`app/`). Adds recurring and one-shot scheduled jobs attached to workspace channels, headless execution for both shell commands and AI prompts (with per-job read-only/worker safety and fresh/reuse thread toggles), quiet-when-green bot post cards interleaved in the channel timeline, a top-bar **Jobs** popover + editor dialog, coordinator CLI (`blimpd schedule`), and clickable desktop alerts on failure or attention needed. Fully backward-compatible with older `blimpd` servers and the existing iOS app.

---

## 1. Server Data Model (`src/schedules.ts`)

### Schedules Store (`~/.blimp/schedules.json`, mode `0600`, atomic rename)

```ts
export type JobSchedule =
  | { kind: "every"; minutes: number }    // 1..43200 (up to 30 days)
  | { kind: "cron"; expr: string }        // standard 5-field cron (min hour dom mon dow), server local time
  | { kind: "at"; at: number };           // one-shot epoch ms; auto-disabled after firing

export type JobAction =
  | {
      kind: "shell";
      command: string;                    // 1..4000 chars, run via login shell in workspace cwd
    }
  | {
      kind: "prompt";
      prompt: string;                     // 1..16000 chars
      harnessKind: string;                // "claude", "claude-glm", "codex", "antigravity", or custom kind id
      model?: string;
      effort?: string;
      mode: "fresh" | "reuse";            // default "fresh"
      permission: "readonly" | "worker";  // default "readonly"
    };

export type JobStatus = "running" | "ok" | "attention" | "error";

export type ScheduledJob = {
  id: string;                             // immutable "job_<8hex>"
  workspace: string;                      // canonical realDir(workspace)
  channelId: string;                      // "general" or "ch_<8hex>"
  name: string;                           // 1..80 chars
  enabled: boolean;
  schedule: JobSchedule;
  action: JobAction;
  threadSessionId?: string;               // persisted session/conversation ID for mode === "reuse"
  threadHarness?: Harness;                // harness of threadSessionId for opening/resuming
  createdAt: number;
  updatedAt: number;
  lastRunAt?: number;
  lastStatus?: JobStatus;
  nextRunAt?: number;                     // epoch ms when next due (undefined when disabled or expired one-shot)
};

export type SchedulesStore = {
  jobs: ScheduledJob[];
};
```

### Bot Posts Store (`~/.blimp/bot-posts.json`, mode `0600`, atomic rename)

```ts
export type BotPost = {
  id: string;                             // immutable "post_<8hex>"
  workspace: string;                      // canonical realDir(workspace)
  channelId: string;                      // "general" or "ch_<8hex>"
  jobId: string;
  jobName: string;
  actionKind: "shell" | "prompt";
  status: JobStatus;                      // "running" | "ok" | "attention" | "error"
  startedAt: number;
  endedAt?: number;
  summary: string;                        // 1-2 lines (up to 280 chars)
  command?: string;                       // shell command preview (for shell jobs)
  output?: string;                        // redacted last ~40 lines (up to 4000 chars) for inline expand
  exitCode?: number;
  threadSessionId?: string;               // clickable AI transcript / thread session ID
  threadHarness?: Harness;
  unread?: true;                          // ONLY set when status === "attention" | "error" (quiet when green!)
  seenAt?: number;
};

export type BotPostsStore = {
  posts: BotPost[];                       // capped at 1000 newest globally (by startedAt)
};
```

### Validation & Lifecycle Rules
- **Cron engine (zero external deps):** Supports standard 5-field expressions (`minute hour day-of-month month day-of-week`) with `*`, `*/step`, single integers, `a-b` ranges, `a-b/step`, comma lists, and `0`/`7` for Sunday. Matches standard POSIX cron semantics (when both DOM and DOW are restricted, either match fires). `nextCronRun(expr, afterMs)` searches forward cleanly in local time up to 4 years.
- **Channel deletion (`DELETE /channels/:id`):** Deletes all scheduled jobs bound to `(workspace, channelId)` so deleted channels never run hidden background jobs; moves existing bot posts for `(workspace, channelId)` to `channelId = "general"` (matching thread bindings).
- **Restart reconciliation:** On `blimpd` startup, any bot post stuck in `status: "running"` is marked `status: "error"`, `summary: "Interrupted by server restart"`, `unread: true`. All enabled recurring jobs recalculate `nextRunAt` strictly into the future (`> now`) so downtime never triggers a burst of missed runs; past one-shot jobs (`at <= now`) are disabled without replaying.

---

## 2. Headless Runner & Safety (`src/scheduler.ts`)

### Single-Flight & Timeouts
- An in-memory `runningIds: Set<string>` prevents overlapping runs of the same job. Manual `POST /schedules/:id/run` returns `409 Conflict` if that job is already running.
- Default timeouts: **10 minutes** for shell commands, **15 minutes** for AI prompts (SIGKILL on timeout → `status: "error"`, `unread: true`).
- Always spawns with `stdin` closed/ended cleanly (never leaving `codex exec` hanging) and strips `CLAUDE*` / `ZMX_SESSION` env vars so nested session state never leaks.

### Shell Runner (`action.kind === "shell"`)
- Runs `[loginShell(), "-l", "-c", command]` with `cwd = workspace`, capturing combined stdout/stderr (capped at 64 KB), redacting secrets via `redact()` (`src/activity.ts`).
- Exit `0` → `status: "ok"` (`unread` omitted — **quiet when green**).
- Non-zero exit or timeout → `status: "error"`, `unread: true`.
- Keeps last 40 lines (up to 4,000 chars) in `post.output` for inline expand on the bot card, plus a concise summary (`"Completed (exit 0)"` + last non-empty line, or `"Failed (exit N)"` + last non-empty line).

### AI Prompt Runner (`action.kind === "prompt"`)
- **Status sentinel:** Appends a lightweight suffix to the prompt instructing the model to end with a final line `STATUS: OK` if everything is healthy or `STATUS: ATTENTION` if the user should review it. `parseJobStatus(text)` strips that trailing line from the displayed summary and maps:
  - Spawn error / non-zero exit / `is_error: true` / timeout → `status: "error"`, `unread: true`
  - Trailing `STATUS: ATTENTION` → `status: "attention"`, `unread: true`
  - Trailing `STATUS: OK` or clean reply without sentinel → `status: "ok"`, `unread` omitted (**quiet when green**)
- **Per-job safety profiles:**
  - **`permission === "readonly"` (default):**
    - Claude / GLM / Claude custom kinds: `--permission-mode plan --settings <schedule-readonly-settings.json>`. Settings file (`0600`) denies `Edit`, `Write`, `NotebookEdit`, `Bash`, `WebFetch`, `WebSearch`, `SEND_TOOLS`, `SECRET_FILES` (expanded across `[home, realDir(home)]` for `Read`/`Grep`/`Glob`), `~/.blimp/**`, `~/.config/gh/**`, and `~/.gnupg/**`.
    - Codex: `-c sandbox_mode="read-only" -c approval_policy="never"`.
    - Antigravity / custom `agy`: `--mode plan --settings <schedule-readonly-settings.json>`.
  - **`permission === "worker"` ("Allow edits"):**
    - Claude / GLM / Claude custom kinds: `--permission-mode auto --settings <worker-settings.json>` (reusing `writeWorkerSettings()` from `src/worker.ts`, blocking `git push`, `git tag`, `gh pr merge`, `gh release`, `blimpd`, `SECRET_FILES`, `~/.blimp/**`, `~/.config/gh/**`, `~/.gnupg/**`).
    - Codex: `-c sandbox_mode="workspace-write" -c approval_policy="never"`.
    - Antigravity / custom `agy`: `--mode auto --settings <worker-settings.json>`.
- **Headless harness commands (real persisted transcripts):**
  - **Claude / GLM / Claude custom:** `claude -p --output-format json [--model ...] [--effort ...] [--resume <threadSessionId>]` via login shell with output marker `blimp-job-out:`, prompt written to stdin, parses `{ session_id, result, is_error }`.
  - **Codex:** `codex exec [--json] [--skip-git-repo-check] [-m ...] [-c model_reasoning_effort=...] -c sandbox_mode=... -c approval_policy="never" -` (or `codex exec resume ... <threadSessionId> -` for `reuse`), prompt on stdin, parses JSONL events for `thread_id` and final assistant message text.
  - **Antigravity / custom `agy`:** `agy -p --output-format json [--model ...] [--effort ...] [--resume <threadSessionId>] --mode <plan|auto> --settings <file>`, prompt on stdin or arg, parses `{ session_id | conversation_id, result, is_error }`.
- **Fresh vs. Reuse thread mode:**
  - `mode === "fresh"`: starts a new conversation every run, records `post.threadSessionId` and `post.threadHarness` on the bot post, and binds the session ID to `(workspace, channelId)` in `channels.json` so if the user opens and replies to it, it stays in the right channel.
  - `mode === "reuse"`: if `job.threadSessionId` is currently open in a live `zmx` session, skips the run safely with a `"Skipped — thread is currently open live"` bot post (`status: "attention"`, `unread: true`, linking to `job.threadSessionId`) rather than racing an active interactive TUI. Otherwise passes `--resume <threadSessionId>` / `codex exec resume <threadSessionId>` so each run appends to the same thread, saving `threadSessionId` on the first run.

---

## 3. HTTP API, `/events` WS & CLI (`src/server.ts`, `src/events.ts`, `src/schedule-cli.ts`, `src/coordinator.ts`)

### HTTP Routes
- `GET /schedules?dir=<path>&channelId=<id>` → `{ schedules: ScheduledJob[], runningIds: string[] }`
- `POST /schedules` → creates a job (`201`), publishes `schedules`
- `PATCH /schedules/:id` → updates name/enabled/schedule/action (`200`), publishes `schedules`
- `DELETE /schedules/:id` → removes job (`204`), publishes `schedules`
- `POST /schedules/:id/run` → triggers immediate run (`202`, `{ post }`, or `409` if already running), publishes `schedules` + `bot-posts`
- `GET /bot-posts?dir=<path>&channelId=<id>&limit=<n>` → `{ posts: BotPost[] }`
- `POST /bot-posts/seen` → `{ dir, channelId }` or `{ ids: string[] }` marks matching posts seen (`200`, `{ count }`), publishes `bot-posts`
- `DELETE /bot-posts/:id` → deletes post (`204`), publishes `bot-posts`

### WebSocket `/events`
- `openEvents` sends `{ type: "schedules", schedules, runningIds }` and `{ type: "bot-posts", posts }` (alongside `channels`, `sessions`, etc.).
- Mutations and runner state transitions broadcast `publishSchedulesNow(server)` and `publishBotPostsNow(server)`.

### CLI & Coordinator Integration
- `blimpd schedule list [--dir <path>] [--channel <id|name>]`
- `blimpd schedule add --dir <path> [--channel <id|name>] --name <name> (--every <mins> | --cron <expr> | --at <iso|ms>) (--command <cmd> | --prompt <text> [--kind <kind>] [--model <model>] [--effort <effort>] [--mode fresh|reuse] [--permission readonly|worker])`
- `blimpd schedule run <id>` / `pause <id>` / `resume <id>` / `delete <id>`
- Coordinator `settings.json`: allows `blimpd schedule list*`, asks first (`ask`) for `add`/`run`/`pause`/`resume`/`delete`. `blimp.md` documents `blimpd schedule`.

---

## 4. Mac App UX (`app/src/`)

- **Interleaved Channel Timeline (`ChannelView.tsx`, `channels.ts`):**
  - `buildChannelTimeline(coordRows, threads, botPosts)` interleaves bot posts chronologically with coordinator messages and thread cards, and hides duplicate archived thread cards whose `sessionId` is already linked to a bot post in that channel (unless currently live or pinned).
  - Each **Bot Post Card** renders a crisp `BOT` pill, job name, status pill (`Running`, green `OK`, amber `Needs look`, red `Failed`), timestamp + duration, 1–2 line summary, expandable redacted output for shell runs, and **"View thread"** for AI runs (jumping straight into live session if running or read-only `ArchivedThreadView` where replying resumes it!).
- **Top-Bar `Jobs` Popover & Job Editor Dialog (`JobsManager.tsx`):**
  - Top-bar `Jobs` button sits beside `Threads` and `Pins` (when server supports schedules), showing enabled job count (and spinner dot if any channel job is running).
  - Popover lists jobs for the channel with schedule summary, next run time, last status dot, Enable/Pause switch, **Run now**, Edit, Delete, and **+ New job**.
  - Editor dialog supports presets (**Every X min/hrs**, **Daily**, **Weekdays**, **One-shot**, **Custom cron**), **AI prompt / Shell command** toggle, model/harness picker, **Read-only / Allow edits** toggle, and **Fresh run / Reuse thread** toggle.
- **Quiet-When-Green Badges, Home & Clickable Notifications:**
  - `ok` bot posts stay completely silent (no unread dot, no Home alert, no notification).
  - Unread `attention` / `error` bot posts bubble unread dots onto the channel row (`ChannelSidebar`) and workspace tile (`WorkspaceRail`), show as clickable alert rows in `HomeList`, and trigger a clickable macOS notification (`BotPostWatcher` in `waiting.ts`, suppressed when currently focused on that channel) that jumps directly to `(workspace, channelId)`.
  - Viewing the channel with focus automatically calls `POST /bot-posts/seen` to clear unread bot posts.
