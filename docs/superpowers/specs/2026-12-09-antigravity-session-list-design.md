# Antigravity Session Resume, Harness/Model Pills, Manual Markers, and Exclusive Multi-Window Ownership

Date: 2026-12-09. Scope: `blimpd` server + Mac desktop app (`app/` and `app/src-tauri/`). iPhone app is out of scope for this pass, though all server fields and persistence are designed so the phone can adopt them later without breaking changes.

Base branch: fresh branch `antigravity-session-list` off `main` (`v0.3.21`), with today's custom-Claude-kinds commit (`be12fed`) cherry-picked on top.

---

## Checked on host (2026-12-09, `agy` cli-1.5.27)

- `agy --resume <uuid>` (alias for `--conversation` / `-r`) resumes an Antigravity conversation by UUID; `agy --model <id>` selects the model.
- Antigravity stores a SQLite index at `~/.gemini/antigravity-cli/conversation_summaries.db` (overridable via `ANTIGRAVITY_APP_DATA_DIR`) with table `conversation_summaries`:
  - `conversation_id` (UUID), `title`, `preview`, `workspace_uris` (JSON array of `file:///...` URIs), `status` (`CASCADE_RUN_STATUS_RUNNING` / `CASCADE_RUN_STATUS_IDLE`), `last_modified_time`, `parent_conversation_id`, `nesting_depth`, `killed`.
  - Top-level user conversations have `parent_conversation_id = ''`, `nesting_depth = 0`, `killed = 0`.
- Each conversation's transcript lives at `<antigravityDir>/brain/<id>/.system_generated/logs/transcript.jsonl`; `PLANNER_RESPONSE` lines carry `"model": "<id>"` (for example `"gemini-4-neon-high"`).
- Running `agy` inside `zmx` exposes both `ZMX_SESSION` and `ANTIGRAVITY_CONVERSATION_ID`, and the user's `claude-parity` plugin already invokes `blimpd hook` on `PreInvocation` (`UserPromptSubmit`), `PostToolUse`, and `Stop`, passing `session_id: conversationId` into `~/.blimp/status/<zmxName>.json`.
- `~/.blimp/kinds.json` defines custom kinds including `gemini-neon` (`command: ["/Users/mbeato/.local/bin/agy", "--model", "gemini-4-neon-high"]`), `claude-morph`, and `claude-glm-morph` (`kind: "claude-glm"`).

---

## 1. Antigravity Sessions (Kinds, Live Tracking, Earlier List, and Resume)

### 1.1 Built-in kind and custom kind recognition (`src/kinds.ts`)

- Add `"antigravity"` to `BUILT_IN` and `"agy"` to `LOOK_FOR`.
- `listKinds()` includes `{ id: "antigravity", label: "Antigravity", available: true }` right after `codex` whenever `have.has("agy")` (omitted when `agy` is not installed, so non-Antigravity servers are unaffected).
- Extend `Custom["kind"]` in `kinds.json` validation to `"claude" | "claude-glm" | "antigravity"`.
- Auto-detect Antigravity custom kinds even without an explicit `"kind"` field: `isAntigravityCommand(cmd)` is `true` when `basename(cmd[0]) === "agy"`. This makes existing `kinds.json` entries like `gemini-neon` work without config changes.
- Export helpers:
  - `effectiveKind(id: string, custom: Custom[]): string` — returns `c.kind` if declared, `"antigravity"` if `isAntigravityCommand(c.command)`, else `id`.
  - `isClaudeKind(id: string, custom: Custom[]): boolean` — true when `CLAUDE_KINDS.includes(id)` or `effectiveKind(id, custom)` is `"claude"` or `"claude-glm"`.
  - `isAntigravityKind(id: string, custom: Custom[]): boolean` — true when `effectiveKind(id, custom) === "antigravity"`.
  - `customKindModel(cmd: string[]): string | undefined` — extracts the argument following `--model` (or `--model=<val>`) from a custom kind's command array when present.
- Preserve custom kind IDs in `session-kinds.json`: `POST /sessions` passes `kind: k` (not `as`) to `startSession()`, while using `as = effectiveKind(k, custom)` for gating (`resume`, `prompt`, `model`, `effort`). That way `claude-glm-morph` and `gemini-neon` keep their custom labels while behaving as Claude/GLM or Antigravity everywhere.

### 1.2 Launch and resume (`src/kinds.ts`, `src/server.ts`)

- `launchFor(id, resume, home, file, browser, opts)`:
  - Built-in `"antigravity"`: `script: 'exec agy "$@"'`, `args: ["agy", ...(opts.model && !resume ? ["--model", opts.model] : []), ...(resume ? ["--resume", resume] : [])]`.
  - Custom kinds:
    - If `isClaudeKind(id, custom)` and `resume`: append `["--resume", resume]` to `custom.command`.
    - If `isAntigravityKind(id, custom)` and `resume`: append `["--resume", resume]` to `custom.command`.
- `POST /sessions`:
  - `resume` is allowed when `isClaudeKind(k, custom)` or `isAntigravityKind(k, custom)` (400 `"only Claude Code or Antigravity can resume a conversation"` otherwise).
  - `prompt` remains Claude-only (`isClaudeKind(k, custom)`).
  - `model` is allowed for built-in `"claude"` and `"antigravity"` when not resuming; `effort` remains `"claude"`-only.
  - When `resume` is provided without `kind`:
    1. If a Claude transcript exists at `<claudeDir>/projects/<projectFolderName(real)>/<resume>.jsonl`, resolve with `resumedKind()` (`"claude"` or `"claude-glm"`).
    2. Else if `antigravitySummary(resume)` exists, resolve with `resumedAntigravityKind(resume, custom)`: if a custom Antigravity kind's `--model` matches the conversation's detected model (e.g. `gemini-4-neon-high` → `gemini-neon`), use that custom kind; otherwise use `"antigravity"` (`agy --resume <id>` resumes the conversation with its saved model).
    3. Else fall back to `"claude"` (preserving existing error/behavior for unknown IDs).
  - Record resumed conversation IDs in `~/.blimp/session-conversations.json` (`rememberConversation(name, resume, taken)`, atomic write, pruned to live `zmx` sessions like `session-kinds.json`). This ensures a resumed Antigravity session knows its `sessionId` immediately before its first hook fires.

### 1.3 Antigravity storage reader (`src/antigravity.ts`)

New focused module encapsulating all reads from Antigravity's local data directory:

- `antigravityDir()` = `process.env.ANTIGRAVITY_APP_DATA_DIR || join(homedir(), ".gemini", "antigravity-cli")`.
- Opens `<dir>/conversation_summaries.db` with `new Database(dbPath, { readonly: true })` (closed in `finally` or reopened safely on error so WAL files and concurrent `agy` writes never deadlock; any missing DB, unreadable file, or schema error returns empty results without failing requests).
- `parseWorkspaceDirs(workspaceUrisJson: string): string[]` — parses JSON array, converts `file://` URIs via `decodeURIComponent(new URL(u).pathname)`, resolves via `realDir()`.
- `parseAntigravityTime(s: string): number` — parses SQLite/RFC3339 timestamps (`"YYYY-MM-DD HH:MM:SS.nnnnnnnnn+00:00"` → replace space with `T`, trim fractional seconds to 3 digits → `Date.parse`).
- `antigravityModel(conversationId: string, dir = antigravityDir()): string | undefined` — reads up to the first 64 KB of `<dir>/brain/<conversationId>/.system_generated/logs/transcript.jsonl` to find the first non-empty `"model"` field on a `PLANNER_RESPONSE` line; cached in memory keyed by `(file, mtimeMs, size)`.
- `antigravitySummary(conversationId: string, dir = antigravityDir()): AntigravitySummary | undefined` — returns `{ sessionId, title, updatedAt, status, dirs, model }`.
- `antigravityConversations(cwd: string, dir = antigravityDir()): AntigravityConversation[]` — queries top-level non-killed rows (`parent_conversation_id = '' AND nesting_depth = 0 AND killed = 0`), filters to rows whose `parseWorkspaceDirs(workspace_uris)` includes `realDir(cwd)`, returns up to 50 newest with `{ sessionId, title, updatedAt, model }`.
- `antigravityRecentFolders(dir = antigravityDir(), temp = tempRoots(), hidden = new Set<string>()): { dir: string; lastUsed: number }[]` — extracts non-temp existing workspace dirs from top-level summaries so Antigravity-only projects appear in `GET /folders/recent`.

### 1.4 Live Antigravity sessions & unified `GET /conversations` (`src/sessions.ts`, `src/folders.ts`)

- In `listSessions()`:
  - Detect Antigravity sessions via `isAntigravityKind(kind, custom) || (kind === "shell" && /\bagy\b/.test(z.cmd))`.
  - For an Antigravity session:
    - `sessionId` = valid `hook.sessionId` (when `hook.at >= z.created * 1000` and non-empty string) ?? `convMemo[z.name]`.
    - When `sessionId` is present, look up `summary = antigravitySummary(sessionId)`.
    - `title` = `summary?.title || z.name`.
    - `model` = `summary?.model ?? customKindModel(customEntry?.command ?? [])`.
    - `updatedAt` = max of `summary?.updatedAt` and `hook.at` (when `hook.at >= z.created * 1000`).
    - `state` = from `deriveState({}, hook, z.created)`; if `"unknown"` and `summary?.status` is set, map `CASCADE_RUN_STATUS_RUNNING` → `"working"`, `CASCADE_RUN_STATUS_IDLE` → `"done"`.
  - Claude-only features (`notes`, `names`, `handoff`, `chat` JSONL, `runnable`, `sessionActivity`) use `isClaudeKind(s.kind, custom)` (replacing raw `CLAUDE_KINDS.includes` checks), so custom Claude kinds keep their custom IDs and labels while Antigravity sessions never trigger Claude transcript scans or Haiku calls.
- In `src/folders.ts`:
  - `conversations(cwd, ...)` merges Claude transcripts and `antigravityConversations(cwd)`, sorts by `updatedAt` descending, and slices to 50.
  - Each `Conversation` includes `harness`, `model?`, `pill`, and `marker?`.
  - `recentFolders()` merges Antigravity workspace dirs alongside Claude project dirs and opened folders.

---

## 2. Harness & Model Pills (Server + Mac UI)

### 2.1 Structured harness & pill on `Session` and `Conversation`

Add to both `Session` (`src/sessions.ts`, `app/src/lib/api.ts`) and `Conversation` (`src/folders.ts`, `app/src/lib/api.ts`):

```ts
export type Harness = "claude" | "glm" | "codex" | "antigravity" | "shell" | "run" | "custom";
export type Pill = { harness: Harness; text: string };
```

- `harness` derivation (`harnessOf(kind, custom)` in `src/kinds.ts`):
  - `"claude"` (or custom with `kind: "claude"` or `id === "claude-morph"`) → `"claude"`
  - `"claude-glm"` (or custom with `kind: "claude-glm"` or `id === "claude-glm-morph"`) → `"glm"`
  - `"codex"` / `"codex-login"` → `"codex"`
  - `"antigravity"` (or custom with `kind: "antigravity"` or `isAntigravityCommand`) → `"antigravity"`
  - `"shell"` → `"shell"`
  - `"run"` → `"run"`
  - anything else → `"custom"`
- `pillFor(kind, model, custom)` returns `Pill`:
  - `claude`:
    - Built-in `claude`: `model ? "Claude · " + modelLabel(model) : "Claude"`
    - Custom Claude kind (e.g. `claude-morph` labeled `"Claude on Morph"`): `model ? `${custom.label} · ${modelLabel(model)}` : custom.label`
  - `glm`:
    - Built-in `claude-glm`: short GLM name from `model` (e.g. `GLM-5.4` → `"GLM 5.4"`, else `"GLM"`)
    - Custom GLM kind (e.g. `claude-glm-morph` labeled `"GLM + Morph"`): `custom.label`
  - `codex`: `"Codex"` (or `"Codex sign-in"` for `codex-login`)
  - `antigravity`:
    - Short model name (`antigravityModelLabel(model)`): `neon` → `"Neon"`, `flash-lite`/`flash_lite` → `"Flash Lite"`, `flash` → `"Flash"`, `pro` → `"Pro"`, else cleaned id cut to 18 chars.
    - Pill text: `short ? `AGY · ${short}` : "AGY"`.
  - `shell`: `"Shell"`
  - `run`: `"Run"`
  - `custom`: `custom.label` (or `kind`)
- Keep `Session.label` populated for backwards compatibility with older clients / iPhone app.
- For Earlier Claude conversations, cache `firstModel(file)` by `(file, mtimeMs, size)` so reading models for 50 conversations stays sub-millisecond on repeat calls.

### 2.2 Mac UI rendering (`app/src/components/TerminalPane.tsx`, `app/src/styles/app.css`, `app/src/styles/theme.css`)

- New `<HarnessPill pill={...} />` component rendering `<span className={`harness-pill harness-${pill.harness}`}>{pill.text}</span>`.
- Subtle, high-contrast CSS tokens per harness in both dark and light themes (`theme.css`):
  - `claude`: warm amber/terracotta background tint + crisp foreground
  - `glm`: teal/cyan tint
  - `codex`: emerald/green tint
  - `antigravity`: indigo/violet tint
  - `shell` / `run` / `custom`: subtle neutral surface tint
- Placement:
  - **Running rows:** replaces plain `.kind-label` inside `<Doing>` (and omits redundant `"Shell"` / `"Claude Code"` from `doing()` text when the pill already shows it, keeping state words like `Working`, `Waiting for you`, `Idle` + jobs + pill cleanly aligned).
  - **Split headers:** shows `<HarnessPill>` instead of plain `.kind-label`.
  - **Earlier rows:** shows `<HarnessPill>` between title and relative time so Claude, GLM, and Antigravity conversations are immediately distinguishable.
- Live Antigravity and custom Claude rows in `app/src/lib/sessions.ts`:
  - `isClaude(s)` checks `s.harness === "claude" || s.harness === "glm"` (with existing `kind` fallback for older `blimpd`), so any custom Claude kind works without hardcoding its ID.
  - `isAntigravity(s)` checks `s.harness === "antigravity" || s.kind === "antigravity"`.
  - `hasState(s)` includes `isAntigravity(s)` so running Antigravity sessions render their live `StateMark` instead of `>_`.
  - `sessionTitle(s)` returns `s.title` when `isClaude(s) || isAntigravity(s) || s.run` (falling back to `s.name` when `s.title === "(new session)"`).

---

## 3. Manual Color Dots & Icons + Filter/Group Bar

### 3.1 Server storage & API (`src/markers.ts`, `src/server.ts`, `src/events.ts`)

- Allowlisted marker values:
  - `MARKER_COLORS = ["red", "orange", "yellow", "green", "blue", "purple"] as const`
  - `MARKER_ICONS = ["star", "bolt", "bug", "lock", "flask", "palette", "rocket", "pin"] as const`
  - `Marker = { kind: "color"; value: MarkerColor } | { kind: "icon"; value: MarkerIcon }`
- Storage: `~/.blimp/markers.json` (`{ [key: string]: Marker & { at: number } }`), atomic `.tmp` + `renameSync`, mode `0600`, capped at 1000 newest entries.
- Keying rules:
  - Key is `<sessionId>` (UUID) whenever available (running or Earlier), or `name:<zmxName>` for shells / sessions without a `sessionId` yet.
  - Validation: `isValidMarkerKey(key)` allows either a UUID (`/^[0-9a-f-]{36}$/`) or `name:<safeName>`.
  - **Auto-promotion:** Inside `listSessions()`, if a running session has `sessionId` and `markers` has `name:<z.name>` without `<sessionId>`, promote the marker to `<sessionId>` (deleting `name:<z.name>`) so a marker placed on a brand-new session survives restarts and resumes.
- HTTP routes (`src/server.ts`):
  - `PUT /markers/:key` — validates `key` and `{ kind, value }`, saves, calls `publishSessionsNow(server)` so connected apps update immediately without waiting for the 1 s poll, returns `204`.
  - `DELETE /markers/:key` — validates `key`, removes, calls `publishSessionsNow(server)`, returns `204`.
- Returned as `marker?: Marker` on `Session` and `Conversation`.

### 3.2 Mac UI picker, row display, and filter/group bar (`app/src/components/TerminalPane.tsx`, `app/src/lib/markers.ts`, `app/src/styles/app.css`)

- Pure helper module `app/src/lib/markers.ts`:
  - `markerKey(s)` → `s.sessionId ?? "name:" + s.name` (for `Conversation`: `c.sessionId`).
  - `markerId(m)` → `${m.kind}:${m.value}` (for equality / filter chips / grouping).
  - `MARKER_COLORS` and `MARKER_ICONS` (with display glyph/label map: `star` ★, `bolt` ⚡, `bug` 🐛, `lock` 🔒, `flask` 🧪, `palette` 🎨, `rocket` 🚀, `pin` 📌).
  - `usedMarkers(running, past)` → distinct markers present in the folder with counts, in stable palette order.
  - `filterByMarker(items, filterId)` → filters running items (including split groups: keeps a group if any member matches) and Earlier rows.
  - `groupByMarker(items)` → reorders `(Session | Session[])[]` into clusters by the item's marker (for a split group, its first marked member's marker), preserving relative order within each cluster and placing unmarked items last.
- **Context menu picker:**
  - At the top of the session context menu (running rows, split headers, AND a new right-click menu on Earlier rows with Marker Picker + Resume):
    - Row 1: 6 color dot buttons (+ active ring on the selected color).
    - Row 2: 8 icon buttons (+ active highlight on the selected icon) + subtle Clear button when a marker is set.
    - Clicking the currently selected marker clears it; clicking another sets it and closes the menu. Updates local Earlier state immediately as well as calling `PUT/DELETE /markers/:key`.
- **Row display:**
  - Renders `<MarkerBadge marker={...} />` right beside `<Mark />` on running rows and beside the unread dot on Earlier rows (8px solid colored dot for colors, crisp 12px icon glyph for icons).
- **Filter & Group bar (`.slist-markers`):**
  - Shown at the top of `.slist-scroll` **only when `usedMarkers(listed, past).length > 0`**.
  - Renders one chip per active marker (`dot/icon + count`); clicking toggles filtering to that marker (if the filtered marker disappears, filter automatically resets to `null`).
  - Renders a **Group** toggle button (persisted in `localStorage` under `blimp.markerGroup`). When ON, `groupByMarker()` clusters rows by marker (list drag-to-reorder drop gaps are suppressed while Group is ON; drag-to-split and drag-to-window continue to work).

---

## 4. Exclusive Multi-Window Session Ownership

### 4.1 Ownership model (`app/src/lib/tabs.ts`, `app/src/lib/panes.ts`, `app/src/lib/place.ts`, `app/src-tauri/src/windows.rs`)

Every running session appears in **at most one** open window's session list at a time.

- **Scoped vs. unscoped tabs (`app/src/lib/tabs.ts`):**
  - Add optional `owned?: string[]` to `Tab` (encoded in `Layout` JSON and preserved through `decodeLayout` / `windows.json`).
  - `owned === undefined` → **unscoped (main) tab**: shows unassigned sessions in `(server, dir)`.
  - `owned: string[]` → **scoped (pop-out) tab**: shows **only** the sessions explicitly assigned to this tab.
  - `openTab(l, server, dir, session?, opts?: { scoped?: boolean })`: when creating a new tab with `scoped: true`, sets `owned: session ? [session] : []`.
  - `Place` adds optional `scoped?: boolean` (`?scoped=1` in query string). Dragging a session out to a new window or choosing **Open in New Window** sets `scoped: true` (and for "Open All Splits in New Window", sets `owned` to all moved split session names).
  - `addOwned(tab, name)` adds `name` to `tab.owned` (no-op if tab is unscoped or already contains `name`).
  - `removeOwned(tab, names)` removes `names` from `tab.owned` (if scoped).
  - `releaseSession(l, key)` removes the session from `panes`, `groups`, AND `owned` on matching tabs.
  - `prune()` in `panes.ts` / `tabs.ts` also prunes dead session names from `owned`.
- **Authoritative ownership in Rust (`app/src-tauri/src/windows.rs`):**
  - Extend `Inner` to track per-window:
    - `shown: HashMap<String, Vec<String>>` — every `<server>/<session>` **explicitly claimed** by each window:
      - For a **scoped** tab: `owned ∪ panes ∪ groups` (so background sessions sitting in the scoped window's list remain claimed even when another session is focused!).
      - For an **unscoped** tab: `panes ∪ groups` (active splits and kept split groups).
    - `unscoped_projects: HashMap<String, Vec<String>>` — window label → `["<server>\n<dir>", ...]` for tabs where `owned === undefined`.
  - `primary_owners(&self) -> HashMap<String, String>`: for each `<server>\n<dir>`, picks the first open window in `inner.open` order that has that folder in `unscoped_projects`.
  - Rust emits `"ownership"` (replacing/extending `"shown"`): `{ claimed: Record<string, string[]>, primary: Record<string, string> }`.
  - `set_ownership(claimed: Vec<String>, unscoped_projects: Vec<String>)` updates both maps atomically, resolves any duplicate explicit claims using `taken` (same tie-breaker as existing `show()`), emits `"ownership"` globally, and emits `"release-session"` to any window that must drop a duplicate claim.
  - `Windows::forget` removes the closed window from `shown`, `unscoped_projects`, `projects`, `viewing`, `taken`, and `focus_order`, then emits `"ownership"` so:
    - Sessions explicitly owned by the closed window immediately drop out of `claimed` and reappear in the primary window's list.
    - If the closed window was `primary` for a folder and another unscoped window has that folder, leadership seamlessly transfers to it.

### 4.2 Filtering, drag-and-drop, and lifecycle (`app/src/App.tsx`, `app/src/components/TerminalPane.tsx`)

- **Strict single-window filtering in `TerminalPane.tsx`:**
  - `isPrimary = !tab.owned && (!ownership.primary[projectKey] || ownership.primary[projectKey] === myWindowLabel)`
  - If `isPrimary`:
    - `listed = running.filter((s) => !claimedElsewhere(s.name))`
  - Else (scoped tab, OR a second unscoped window while another window is primary for this folder):
    - `const mine = new Set([...(tab.owned ?? []), ...p.panes, ...p.groups.flat()]);`
    - `listed = running.filter((s) => mine.has(s.name) && !claimedElsewhere(s.name))`
  - Result: every running session is in **at most one** open window's `listed` array at all times.
- **Dragging more sessions into a separate window:**
  - **Hover:** In `TerminalPane.tsx`, when `props.hoverAt` is over `.slist` (outside `.tpane-terms`), highlight `.slist` with `.drop-list` (clear visual cue that dropping here adds the session to this window's list without splitting). When over `.tpane-terms`, keep the existing left/right `.drop-zone` split highlight.
  - **Drop (`dropIn(name, x, y)`):**
    - Add `name` to `owned` (if scoped or non-primary) and call `props.onTake(name)` (which emits `release-session` to the source window).
    - If `(x, y)` is over `.slist`: do **not** split the terminal; only show `name` in `panes` if `panes` is currently empty.
    - If `(x, y)` is over `.tpane-terms`: split at `targetAt(x, y)` as today.
    - Otherwise (fallback when tab just came forward from another folder): if `panes` is empty show `name`, else add to `owned` (or split right if unscoped, preserving existing behavior).
- **Starting, resuming, handoff, and runs inside a scoped window:**
  - Whenever a scoped tab starts a new session (`+`, kind menu, resume Earlier, handoff child, or Run bar command), add the new session's `name` to `owned` and call `onTake(name)` so it stays in that window and does not appear in the main window.
- **Clearing `away` on window release:**
  - Remove stale `away` entries for sessions that are no longer claimed elsewhere, so when a separate window closes and its sessions return to the main window, `fill()` can pick them cleanly if the main window's terminal is empty.

---

## 5. Error Handling & Edge Cases

- **Missing or evolving Antigravity DB:** All reads in `src/antigravity.ts` wrap SQLite opens/queries in `try/catch` and return empty arrays / `undefined` on error, so blimp never fails to list Claude sessions if Antigravity isn't installed or updates its schema.
- **WAL contention on `conversation_summaries.db`:** Open read-only with a short busy timeout (`PRAGMA busy_timeout = 100`) and close cleanly on failure.
- **Orphaned markers:** `markers.json` caps at 1000 newest entries; invalid keys or unknown color/icon values return HTTP 400.
- **Older `blimpd` compatibility:** All new fields (`harness`, `pill`, `marker`) are optional on the Mac client; if connected to an older `blimpd`, the app falls back to existing `kind`/`label` rendering and hides marker errors gracefully.
- **Closing a scoped window when main window is open:** Sessions return to main immediately; closing the last session in a scoped window leaves the scoped window open with empty state (same as today) and zero leaked sessions from main.

---

## 6. Testing Plan

- **Server unit & integration tests (`test/`):**
  - `test/antigravity.test.ts`: fixture SQLite `conversation_summaries.db` + fixture `transcript.jsonl` testing folder filtering (including symlink `realDir`), subagent/killed exclusion, title fallback to `preview`, timestamp parsing, model extraction + caching, missing/corrupt DB graceful fallback.
  - `test/kinds.test.ts`: built-in `antigravity` kind, custom `kind: "antigravity"`, auto-detection of `agy` command (`gemini-neon`), `--resume` passed for built-in `antigravity` and custom Claude/Antigravity kinds, `harnessOf()` and `pillFor()` across all harnesses and models.
  - `test/sessions.test.ts` & `test/folders.test.ts`: live Antigravity session matching via `hook.sessionId` and `session-conversations.json`, fallback status from `conversation_summaries.db`, unified `conversations()` merging Claude + Antigravity sorted newest first with pills, `recentFolders()` including Antigravity dirs, `resumedAntigravityKind()` matching `gemini-neon` by `--model`.
  - `test/markers.test.ts` & `test/server.test.ts`: `PUT /markers/:key`, `DELETE /markers/:key`, allowlist validation (400 on bad key/kind/value), atomic write + cap, auto-promotion from `name:<zmx>` to `<sessionId>`, `POST /sessions` resuming an Antigravity conversation and recording `session-conversations.json`.
- **Mac app unit tests (`app/src/lib/*.test.ts`):**
  - `app/src/lib/markers.test.ts`: `markerKey`, `usedMarkers`, `filterByMarker` (including split groups), `groupByMarker` (order preservation, unmarked last).
  - `app/src/lib/sessions.test.ts`: `isAntigravity`, `hasState`, `sessionTitle`, `earlier` deduplicating both Claude and Antigravity running sessions.
  - `app/src/lib/tabs.test.ts` & `app/src/lib/panes.test.ts`: `owned` encode/decode round-trip, `openTab(..., { scoped: true })`, `addOwned`/`removeOwned`, `releaseSession` clearing `owned`, `prune` pruning `owned`.
- **Rust unit tests (`app/src-tauri/src/windows.rs`):**
  - `Inner` tests: scoped window claiming background sessions, primary unscoped window assignment across two windows on the same folder, `forget` releasing claimed sessions and transferring primary leadership, `take` transferring a session between windows with single-window invariant verified.
