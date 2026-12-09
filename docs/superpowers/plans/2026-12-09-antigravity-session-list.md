# Antigravity Resume, Harness/Model Pills, Manual Markers, and Exclusive Multi-Window Ownership Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add Antigravity (`agy`) conversation discovery, live tracking, and resume to `blimpd` + Mac app; show compact tinted harness/model pills on running and Earlier rows; add server-saved manual color dot/icon markers with filter/group controls; and enforce exclusive single-window session ownership across open Mac windows.

**Architecture:** `blimpd` adds two small focused modules (`src/antigravity.ts` for read-only SQLite + transcript model lookups, `src/markers.ts` for atomic JSON marker storage) and extends `src/kinds.ts`, `src/sessions.ts`, `src/folders.ts`, `src/events.ts`, and `src/server.ts` so every `Session` and `Conversation` carries `harness`, `pill`, and optional `marker`. The Mac app updates Rust window ownership (`app/src-tauri/src/windows.rs`) and `tabs.ts`/`panes.ts`/`place.ts`/`App.tsx`/`TerminalPane.tsx` so scoped pop-out windows exclusively own their sessions (including drop-onto-list without splitting), while rendering harness pills, one-click marker pickers, and a conditional filter/group bar.

**Tech Stack:** Bun + TypeScript + `bun:sqlite` (`blimpd`), React 19 + TypeScript + Vite (`app/`), Rust + Tauri 2 (`app/src-tauri/`).

**Spec:** `docs/superpowers/specs/2026-12-09-antigravity-session-list-design.md`

## Global Constraints

- Scope: `blimpd` server (`src/`, `test/`) + Mac desktop app (`app/`, `app/src-tauri/`). Do not modify `ios/`.
- Persistence: all new `blimpd` JSON files under `blimpDir()` use atomic `.tmp` + `renameSync` writes with mode `0600`.
- Antigravity reads: read-only SQLite (`conversation_summaries.db`, `PRAGMA busy_timeout = 100`), wrapped in `try/catch` so missing/corrupt/changed DBs degrade to empty results without breaking Claude sessions.
- Allowlisted markers:
  - Colors: `red`, `orange`, `yellow`, `green`, `blue`, `purple`
  - Icons: `star`, `bolt`, `bug`, `lock`, `flask`, `palette`, `rocket`, `pin`
  - Key: UUID (`/^[0-9a-f-]{36}$/`) or `name:<safeName>` (`isSafeName`), max 1000 entries.
- Backwards compatibility: keep `Session.label` populated; treat `harness`, `pill`, `marker`, `owned` as optional on the client for older `blimpd` / saved layouts.
- Exclusive multi-window invariant: every running session appears in at most one open window's `listed` array at a time.
- Git: never include `Co-Authored-By: Claude` or any attribution trailer in commit messages. (Controller handles git commits because `.git/` is read-only in subagent sandboxes.)

---

### Task 1: Antigravity Storage Reader (`src/antigravity.ts`)

**Files:**
- Create: `src/antigravity.ts`
- Test: `test/antigravity.test.ts`

**Interfaces:**
- Consumes: `realDir`, `blimpDir` from `./sessions`; `tempRoots` from `./folders` (or accepts `temp: string[]` parameter to avoid circular imports — pass `temp` as a parameter to `antigravityRecentFolders` so `src/antigravity.ts` only imports `realDir`, `blimpDir` from `./sessions`!).
- Produces (`src/antigravity.ts`):
  - `export type AntigravitySummary = { sessionId: string; title: string; updatedAt: number; status: string; dirs: string[]; model?: string }`
  - `export type AntigravityConversation = { sessionId: string; title: string; updatedAt: number; model?: string }`
  - `export function antigravityDir(): string`
  - `export function parseAntigravityTime(s: string): number`
  - `export function parseWorkspaceDirs(json: string): string[]`
  - `export function antigravityModel(conversationId: string, dir?: string): string | undefined`
  - `export function antigravityModelLabel(model: string | undefined): string | undefined`
  - `export function antigravitySummary(conversationId: string, dir?: string): AntigravitySummary | undefined`
  - `export function antigravityConversations(cwd: string, dir?: string): AntigravityConversation[]`
  - `export function antigravityRecentFolders(dir?: string, temp?: string[], hidden?: Set<string>): { dir: string; lastUsed: number }[]`
  - `export const conversationsMemoFile = () => join(blimpDir(), "session-conversations.json")`
  - `export function readConversationsMemo(file?: string): Record<string, string>`
  - `export function rememberConversation(name: string, conversationId: string, live: string[], file?: string): void`

- [ ] **Step 1: Write failing unit tests in `test/antigravity.test.ts`**

Create `test/antigravity.test.ts` covering:
1. `parseAntigravityTime` parsing SQLite nanosecond timestamps (`"2026-12-09 20:48:24.064191914+00:00"`), ISO timestamps, and invalid input (`0`).
2. `parseWorkspaceDirs` converting `["file:///path/with%20space"]` and resolving symlinks via `realDir`.
3. `antigravityModelLabel` mapping `"gemini-4-neon-high"` → `"Neon"`, `"gemini-3-flash-lite"` → `"Flash Lite"`, `"gemini-3-flash"` → `"Flash"`, `"gemini-3-pro"` → `"Pro"`, unknown IDs cut to 18 chars, and `undefined` → `undefined`.
4. Fixture SQLite `conversation_summaries.db` + `brain/<id>/.system_generated/logs/transcript.jsonl`:
   - `antigravityConversations(cwd, dir)` returns only top-level (`parent_conversation_id = ''`, `nesting_depth = 0`, `killed = 0`) rows matching `realDir(cwd)`, sorted newest first, falling back from empty `title` to trimmed `preview` (cut to 70 chars) or `"(new session)"`, with `model` read from `transcript.jsonl`.
   - `antigravitySummary(id, dir)` returns the single conversation's summary with `status` and `model`.
   - `antigravityRecentFolders(dir, temp, hidden)` returns existing non-temp, non-hidden folders with their newest timestamp.
5. Graceful fallback: missing dir, missing DB, and corrupt DB file all return `[]` / `undefined` without throwing.
6. `rememberConversation` + `readConversationsMemo`: stores `{ [name]: id }`, prunes entries not in `live` (unless `live` is empty), writes atomically.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/antigravity.test.ts`
Expected: FAIL (`Cannot find module "../src/antigravity"`).

- [ ] **Step 3: Implement `src/antigravity.ts`**

Implement every exported function with `bun:sqlite` (`new Database(dbPath, { readonly: true })`, `db.exec("PRAGMA busy_timeout = 100")`, always closed in `finally`):
- `antigravityModel`: reads at most first 64 KB of `<dir>/brain/<id>/.system_generated/logs/transcript.jsonl` via `openSync`/`readSync`/`closeSync`, scans lines for JSON objects with `typeof o.model === "string" && o.model` (preferring `type === "PLANNER_RESPONSE"` or any line with `"model"`), caches by `${file}\0${st.mtimeMs}\0${st.size}` (evicting when cache > 500 entries).
- `rememberConversation`: writes `.tmp` mode `0600` and `renameSync`s into place, matching `rememberKind` in `src/sessions.ts`.

- [ ] **Step 4: Run tests to verify pass**

Run: `bun test test/antigravity.test.ts`
Expected: all tests PASS.

---

### Task 2: Antigravity Kinds, Harness/Pill Helpers, and Custom Kind Resume (`src/kinds.ts`)

**Files:**
- Modify: `src/kinds.ts`
- Test: `test/kinds.test.ts`

**Interfaces:**
- Consumes: `antigravityModelLabel` from `./antigravity`.
- Produces (`src/kinds.ts`):
  - `export type Harness = "claude" | "glm" | "codex" | "antigravity" | "shell" | "run" | "custom"`
  - `export type Pill = { harness: Harness; text: string }`
  - `export type Custom = { id: string; label: string; command: string[]; env: Record<string, string>; kind?: "claude" | "claude-glm" | "antigravity" }`
  - `export function isAntigravityCommand(command: string[]): boolean`
  - `export function effectiveKind(id: string, custom?: Custom[]): string`
  - `export function isClaudeKind(id: string, custom?: Custom[]): boolean`
  - `export function isAntigravityKind(id: string, custom?: Custom[]): boolean`
  - `export function customKindModel(command: string[]): string | undefined`
  - `export function harnessOf(kind: string, custom?: Custom[]): Harness`
  - `export function pillFor(kind: string, model: string | undefined, custom?: Custom[], glmModel?: string): Pill`
  - Updated `listKinds()`, `launchFor()` (built-in `"antigravity"`, plus `--resume <id>` appended for built-in `"antigravity"`, custom Antigravity kinds, and custom Claude kinds; built-in `"antigravity"` accepts `opts.model` when not resuming).

- [ ] **Step 1: Add failing tests to `test/kinds.test.ts`**

Add tests for:
1. `listKinds` includes `{ id: "antigravity", label: "Antigravity", available: true }` right after `codex` when `have.has("agy")`, and omits it when `have` does not contain `"agy"`.
2. `parseKinds` / `readKindsFile` accepts `"kind": "antigravity"` and still rejects invalid values (e.g. `"shell"`).
3. `isAntigravityCommand(["/Users/mbeato/.local/bin/agy", "--model", "gemini-4-neon-high"])` is `true`; `customKindModel(...)` returns `"gemini-4-neon-high"` (and handles `--model=foo`).
4. `effectiveKind`, `isClaudeKind`, `isAntigravityKind`:
   - `"gemini-neon"` without explicit `kind` field (command starts with `.../agy`) resolves to `"antigravity"`.
   - Custom kind with `kind: "claude"` or `kind: "claude-glm"` resolves `isClaudeKind === true`.
5. `launchFor`:
   - `launchFor("antigravity", undefined, ...)` with `have` containing `"agy"` returns `script: 'exec agy "$@"'`, `args: ["agy"]`.
   - `launchFor("antigravity", "uuid-...", ...)` returns `args: ["agy", "--resume", "uuid-..."]`.
   - `launchFor("antigravity", undefined, ..., { model: "gemini-4-neon-high" })` returns `args: ["agy", "--model", "gemini-4-neon-high"]` (and omits `--model` when `resume` is passed).
   - Custom Antigravity kind (`gemini-neon`) with `resume` returns `args: ["blimp", "/Users/mbeato/.local/bin/agy", "--model", "gemini-4-neon-high", "--resume", "uuid-..."]`.
   - Custom Claude kind (`claude-glm-morph` with `kind: "claude-glm"`) with `resume` returns `args: ["blimp", "/path/claude-glm-morph", "--resume", "uuid-..."]`.
6. `harnessOf` & `pillFor`:
   - `"claude"` + `"claude-fable-4"` → `{ harness: "claude", text: "Claude · Fable" }`; no model → `{ harness: "claude", text: "Claude" }`.
   - `"claude-morph"` (custom label `"Claude on Morph"`) + `"claude-opus-5"` → `{ harness: "claude", text: "Claude on Morph · Opus" }`.
   - `"claude-glm"` + `"GLM-5.4"` → `{ harness: "glm", text: "GLM 5.4" }`; no model → `{ harness: "glm", text: "GLM" }`.
   - `"claude-glm-morph"` (custom label `"GLM + Morph"`, `kind: "claude-glm"`) → `{ harness: "glm", text: "GLM + Morph" }`.
   - `"codex"` → `{ harness: "codex", text: "Codex" }`.
   - `"antigravity"` + `"gemini-4-neon-high"` → `{ harness: "antigravity", text: "AGY · Neon" }`; no model → `{ harness: "antigravity", text: "AGY" }`.
   - `"gemini-neon"` (command has `--model gemini-4-neon-high`) with no transcript model yet → `{ harness: "antigravity", text: "AGY · Neon" }`.
   - `"shell"` → `{ harness: "shell", text: "Shell" }`, `"run"` → `{ harness: "run", text: "Run" }`, unknown custom `"penharness"` → `{ harness: "custom", text: "PenHarness" }`.

- [ ] **Step 2: Run test to verify failures**

Run: `bun test test/kinds.test.ts`
Expected: FAIL on new tests.

- [ ] **Step 3: Implement changes in `src/kinds.ts`**

Update `src/kinds.ts` cleanly matching all existing code style and comments. Keep `SHORT` / `kindLabel` working for backwards compatibility (`"antigravity": "Antigravity"` in `SHORT`).

- [ ] **Step 4: Run tests to verify pass**

Run: `bun test test/kinds.test.ts`
Expected: all tests PASS.

---

### Task 3: Manual Markers Store & HTTP/Events Wiring (`src/markers.ts`, `src/events.ts`, `src/server.ts`)

**Files:**
- Create: `src/markers.ts`
- Modify: `src/events.ts`
- Modify: `src/server.ts`
- Test: `test/markers.test.ts`
- Test: `test/server.test.ts`

**Interfaces:**
- Consumes: `blimpDir`, `isSafeName` from `./sessions`; `HttpError` from `./files`.
- Produces:
  - `src/markers.ts`:
    - `export const MARKER_COLORS = ["red", "orange", "yellow", "green", "blue", "purple"] as const`
    - `export const MARKER_ICONS = ["star", "bolt", "bug", "lock", "flask", "palette", "rocket", "pin"] as const`
    - `export type MarkerColor = (typeof MARKER_COLORS)[number]`
    - `export type MarkerIcon = (typeof MARKER_ICONS)[number]`
    - `export type Marker = { kind: "color"; value: MarkerColor } | { kind: "icon"; value: MarkerIcon }`
    - `export type StoredMarker = Marker & { at: number }`
    - `export type Markers = Record<string, StoredMarker>`
    - `export const markersFile = () => join(blimpDir(), "markers.json")`
    - `export function isValidMarkerKey(key: string): boolean`
    - `export function parseMarker(v: unknown): Marker` (throws `HttpError(400, ...)` if invalid)
    - `export function shownMarker(m: StoredMarker | undefined): Marker | undefined`
    - `export function readMarkers(file?: string): Markers`
    - `export function setMarker(key: string, marker: Marker, file?: string, now?: number): void`
    - `export function removeMarker(key: string, file?: string): void`
    - `export function promoteMarker(zmxName: string, sessionId: string, file?: string): boolean`
  - `src/events.ts`:
    - `export function publishSessionsNow(server: Server): void` (immediately ticks/publishes updated session list when listeners > 0).
  - `src/server.ts`:
    - `PUT /markers/:key` → validates key + marker body, calls `setMarker`, calls `publishSessionsNow(server)`, returns `204`.
    - `DELETE /markers/:key` → validates key, calls `removeMarker`, calls `publishSessionsNow(server)`, returns `204`.

- [ ] **Step 1: Write failing tests in `test/markers.test.ts` and add marker route tests in `test/server.test.ts`**

Test:
- `isValidMarkerKey`: accepts UUID (`"0505a17a-ca61-499f-92c7-2b0bbef7682e"`) and `"name:blimp-123456"`; rejects `""`, `"../etc"`, `"name:../bad"`, `"random-string"`.
- `parseMarker`: accepts valid colors & icons; throws 400 `HttpError` for invalid kind/value/non-object.
- `setMarker`, `readMarkers`, `removeMarker`: atomic persistence (mode 0600), cap at 1000 newest entries.
- `promoteMarker`: moves `name:<zmx>` to `<sessionId>` when `<sessionId>` has no marker, deletes `name:<zmx>`, returns `true`; does not overwrite an existing `<sessionId>` marker (returns `false`).
- HTTP `PUT /markers/:key` and `DELETE /markers/:key` in `test/server.test.ts`: 204 on valid, 400 on bad key or bad color/icon.

- [ ] **Step 2: Run tests to verify failure**

Run: `bun test test/markers.test.ts`
Expected: FAIL (`Cannot find module "../src/markers"`).

- [ ] **Step 3: Implement `src/markers.ts`, update `src/events.ts` and `src/server.ts`**

- In `src/events.ts`, export `publishSessionsNow(server: Server)` which invokes `void tick(server)` when `listeners > 0`.
- In `src/server.ts`, add regex match `/^\/markers\/([^/]+)$/` handling `PUT` and `DELETE`.

- [ ] **Step 4: Run tests to verify pass**

Run: `bun test test/markers.test.ts test/server.test.ts`
Expected: all tests PASS.

---

### Task 4: Live Antigravity Sessions, Unified Earlier Conversations, Pills & Markers on Server

**Files:**
- Modify: `src/sessions.ts`
- Modify: `src/folders.ts`
- Modify: `src/server.ts`
- Modify: `src/notes.ts`
- Modify: `src/names.ts`
- Modify: `src/handoff.ts`
- Test: `test/sessions.test.ts`
- Test: `test/folders.test.ts`
- Test: `test/server.test.ts`

**Interfaces:**
- Consumes: `src/antigravity.ts`, `src/kinds.ts`, `src/markers.ts`.
- Produces:
  - `Session` (`src/sessions.ts`): adds `harness: Harness`, `pill: Pill`, `marker?: Marker`. Live Antigravity sessions populate `sessionId`, `title`, `model`, `updatedAt`, `state`, `harness: "antigravity"`, `pill`, `marker`. Auto-promotes `name:<zmx>` marker to `<sessionId>` on live sessions.
  - `Conversation` (`src/folders.ts`): `{ sessionId: string; title: string; updatedAt: number; unread?: boolean; note?: ShownNote; harness: Harness; model?: string; pill: Pill; marker?: Marker }`.
  - `resumedAntigravityKind(conversationId, custom, agyDir)`: matches custom Antigravity kind by `--model` else `"antigravity"`.
  - `conversations(cwd, dir?, names?, seen?, notes?, agyDir?, markers?)`: merges Claude + Antigravity conversations sorted by `updatedAt` desc, max 50, each with `harness`, `model`, `pill`, `marker`.
  - `recentFolders(...)`: merges `antigravityRecentFolders()` into recent folders.
  - `POST /sessions` (`src/server.ts`): keeps `kind: k` (custom kind IDs preserved), gates with `effectiveKind(k, custom)`, allows `resume` for both Claude and Antigravity kinds, auto-detects Antigravity vs Claude on `resume` without `kind`, allows `model` for built-in `"claude"` and `"antigravity"` (not on resume), records `rememberConversation(started, resume, taken)` when `resume` is set.

- [ ] **Step 1: Add failing tests in `test/sessions.test.ts`, `test/folders.test.ts`, and `test/server.test.ts`**

Add tests verifying:
1. `test/sessions.test.ts`:
   - Running Antigravity session (`kind: "gemini-neon"` or `"antigravity"`) gets `sessionId` from `hook.sessionId` (if `hook.at >= created * 1000`) or `session-conversations.json`, gets `title`, `model`, `updatedAt`, `harness: "antigravity"`, `pill: { harness: "antigravity", text: "AGY · Neon" }`, and fallback `state` from `conversation_summaries.db` when no newer hook exists.
   - Running Claude, GLM, Codex, Shell, and custom kinds all get accurate `harness` and `pill` fields.
   - Markers attach by `sessionId` or `name:<zmx>`, and a marker set under `name:<zmx>` is promoted to `<sessionId>` once `sessionId` appears.
2. `test/folders.test.ts`:
   - `conversations()` merges Claude JSONL transcripts and Antigravity SQLite summaries sorted by `updatedAt` descending, attaches `harness`, `model`, `pill`, and `marker`.
   - `recentFolders()` includes Antigravity-only workspace folders (excluding temp and hidden folders).
   - `resumedAntigravityKind()` returns `"gemini-neon"` when a custom kind's `--model` matches the conversation's model, and `"antigravity"` otherwise.
3. `test/server.test.ts`:
   - `POST /sessions` with `resume` matching an Antigravity conversation ID launches `agy --resume <id>` (or custom `gemini-neon` with `--resume <id>`) and writes `session-conversations.json`.
   - `POST /sessions` with `kind: "claude-glm-morph"` (`kind: "claude-glm"`) keeps `kind: "claude-glm-morph"` and passes `--resume <id>` when resuming.
   - `POST /sessions` with `resume` and `kind: "codex"` or `"shell"` still returns 400.

- [ ] **Step 2: Run tests to verify failure**

Run: `bun test test/sessions.test.ts test/folders.test.ts test/server.test.ts`
Expected: FAIL on new tests.

- [ ] **Step 3: Implement updates in `src/sessions.ts`, `src/folders.ts`, `src/server.ts`, `src/notes.ts`, `src/names.ts`, `src/handoff.ts`**

- Keep existing default parameters on `listSessions`, `conversations`, `recentFolders` backwards-compatible so no existing test breaks.
- Cache `firstModel(file)` in `src/folders.ts` by `(file, mtimeMs, size)` so repeated `GET /conversations` calls are fast.
- Update `src/notes.ts`, `src/names.ts`, `src/handoff.ts` to use `isClaudeKind(s.kind, custom)` instead of `CLAUDE_KINDS.includes(s.kind)` (reading `readKindsFile().kinds` once per call/tick).
- Ensure `src/sessions.ts` preserves `label` alongside `pill`.

- [ ] **Step 4: Run full server test suite**

Run: `bun test`
Expected: entire server test suite PASSES.

---

### Task 5: Exclusive Multi-Window Session Ownership (Rust + Mac App)

**Files:**
- Modify: `app/src/lib/panes.ts`
- Modify: `app/src/lib/tabs.ts`
- Modify: `app/src/lib/place.ts`
- Modify: `app/src-tauri/src/windows.rs`
- Modify: `app/src-tauri/src/main.rs`
- Modify: `app/src/App.tsx`
- Modify: `app/src/components/TerminalPane.tsx`
- Modify: `app/src/styles/app.css`
- Test: `app/src/lib/tabs.test.ts`
- Test: `app/src/lib/panes.test.ts`
- Test: `app/src-tauri/src/windows.rs` (`#[cfg(test)]`)

**Interfaces:**
- Produces:
  - `Tab` (`app/src/lib/tabs.ts`): adds `owned?: string[]`.
  - `openTab(l, server, dir, session?, opts?: { scoped?: boolean })`: when `opts?.scoped` creates a new tab, sets `owned: session ? [session] : []`; if tab already exists and is scoped and `session` is given, ensures `session` is in `owned`.
  - `addOwned(l, i, names)` / `setOwned(l, i, owned)` / `removeOwned(t, names)` helpers in `tabs.ts`; `releaseSession(l, key)` removes the session from `panes`, `groups`, AND `owned`.
  - `Panes` / `prune`: `pruneTabOwned` (or `owned` pruned alongside `panes`/`groups`/`order`).
  - `Place` (`app/src/lib/place.ts`): adds `scoped?: boolean` (`scoped=1` in query).
  - `Ownership` (`app/src/lib/place.ts`): `{ claimed: Record<string, string[]>; primary: Record<string, string> }`.
  - `setOwnership(claimed: string[], unscopedProjects: string[]): Promise<Ownership>` + `onOwnership(fn: (o: Ownership, me: string) => void)` (backed by Rust `set_ownership` command & `"ownership"` event; keep `set_shown` registered if anything else references it or replace cleanly in `main.rs` + `place.ts`).
  - Rust `Inner` (`app/src-tauri/src/windows.rs`):
    - Tracks `shown: HashMap<String, Vec<String>>` (explicitly claimed sessions per window: `owned ∪ panes ∪ groups` for scoped tabs, `panes ∪ groups` for unscoped tabs) and `unscoped_projects: HashMap<String, Vec<String>>`.
    - `primary_owners()` deterministically assigns each `<server>\n<dir>` to the earliest open window in `open` order that has it in `unscoped_projects`.
    - `ownership()` returns `OwnershipPayload { claimed, primary }`.
    - `set_ownership` updates both maps, resolves duplicate claims via `taken`, emits `"ownership"` globally and `"release-session"` to any window that lost a claim.
    - `forget` cleans `shown` and `unscoped_projects` and emits updated `"ownership"`.
  - `TerminalPane.tsx`:
    - Props receive `owned?: string[]`, `onAddOwned: (names: string[]) => void`, `isPrimary: boolean`, `claimedElsewhere: (name: string) => boolean`.
    - `listed`: when `isPrimary` → `running.filter((s) => !claimedElsewhere(s.name))`; when scoped / non-primary → `running.filter((s) => mine.has(s.name) && !claimedElsewhere(s.name))` where `mine = new Set([...(owned ?? []), ...p.panes, ...p.groups.flat()])`.
    - Hover over `.slist` from another window highlights `.slist.drop-list`; drop onto `.slist` calls `onAddOwned([name])` + `onTake(name)` and only puts `name` in `panes` if `panes` is empty (no forced split!).
    - Drop onto `.tpane-terms` calls `onAddOwned([name])` + `onTake(name)` + `dropAt(...)`.
    - Starting (`+`, kind menu, resume), handoff child, or run inside a scoped/non-primary tab adds the new session's name via `onAddOwned([name])` and `onTake(name)`.
    - Drag-out (`moveOut([s.name], at)`) and "Open in New Window" / "Open All Splits in New Window" pass `scoped: true` (and `owned: names` in the new window's layout), and remove moved sessions from the source tab's `owned`, `panes`, and `groups`.
    - Stale `away` entries are cleared once a session is no longer `claimedElsewhere`.

- [ ] **Step 1: Write failing tests in `app/src/lib/tabs.test.ts` and Rust tests in `app/src-tauri/src/windows.rs`**

Test:
- `tabs.test.ts`:
  - `openTab(l, "s", "/dir", "a", { scoped: true })` creates a tab with `owned: ["a"]` and `panes: ["a"]`.
  - `encodeLayout` / `decodeLayout` round-trips `owned: ["a", "b"]` and keeps `owned: undefined` when absent.
  - `releaseSession` removes the session from `owned` as well as `panes` and `groups`.
  - `addOwned` adds to a scoped tab without duplicates, and is a no-op on an unscoped tab.
- `windows.rs` (`#[cfg(test)]`):
  - Two windows open the same folder unscoped: only the first window is `primary`; after closing the first window (`forget`), the second window becomes `primary`.
  - Scoped pop-out window claims `["s/b", "s/c"]` (even if only `"s/b"` is focused in its terminal); both remain in `claimed[win2]`, so win1 excludes both.
  - `take` transfers `"s/c"` from win1 to win2 and returns `win1` to release it.
  - Closing win2 removes `claimed[win2]` so `"s/b"` and `"s/c"` become unclaimed again.

- [ ] **Step 2: Run tests to verify failure**

Run: `cd app && bun test src/lib/tabs.test.ts` and `cd app/src-tauri && cargo test`
Expected: FAIL on new tests.

- [ ] **Step 3: Implement Rust + TypeScript multi-window ownership and list drop target**

Update `app/src/lib/panes.ts`, `app/src/lib/tabs.ts`, `app/src/lib/place.ts`, `app/src-tauri/src/windows.rs`, `app/src-tauri/src/main.rs`, `app/src/App.tsx`, `app/src/components/TerminalPane.tsx`, and `.slist.drop-list` in `app/src/styles/app.css`.

- [ ] **Step 4: Run app tests, TypeScript check, and Rust tests**

Run: `cd app && bun test src && bun run build` and `cd app/src-tauri && cargo test`
Expected: all PASS with zero TypeScript or Rust errors.

---

### Task 6: Mac UI — Harness/Model Pills, Antigravity Rows, Manual Marker Picker & Filter/Group Bar

**Files:**
- Modify: `app/src/lib/api.ts`
- Modify: `app/src/lib/sessions.ts`
- Create: `app/src/lib/markers.ts`
- Modify: `app/src/components/TerminalPane.tsx`
- Modify: `app/src/styles/theme.css`
- Modify: `app/src/styles/app.css`
- Test: `app/src/lib/sessions.test.ts`
- Test: `app/src/lib/markers.test.ts`

**Interfaces:**
- Consumes: `Harness`, `Pill`, `Marker` shapes from server (`GET /sessions`, `/events`, `GET /conversations`, `PUT/DELETE /markers/:key`).
- Produces:
  - `app/src/lib/api.ts`: exports `Harness`, `Pill`, `MarkerColor`, `MarkerIcon`, `Marker`; adds `harness?`, `pill?`, `marker?` to `Session` and `Conversation` (plus `model?` on `Conversation`); adds `api.setMarker(key, marker)` and `api.removeMarker(key)`.
  - `app/src/lib/sessions.ts`: updates `isClaude(s)` (uses `s.harness === "claude" || s.harness === "glm"` with legacy `kind` fallback), adds `isAntigravity(s)`, updates `hasState(s)` (includes `isAntigravity(s)`), updates `sessionTitle(s)` (uses `s.title` for Antigravity when non-empty and not `"(new session)"`, else `s.name`).
  - `app/src/lib/markers.ts`: exports `MARKER_COLORS`, `MARKER_ICONS`, `ICON_GLYPH`, `ICON_LABEL`, `markerKey`, `markerId`, `usedMarkers`, `filterItemsByMarker`, `filterConvsByMarker`, `groupItemsByMarker`.
  - `app/src/components/TerminalPane.tsx`:
    - `<HarnessPill pill={...} />` on running rows, split headers, and Earlier rows (graceful fallback to `s.label` for older `blimpd`).
    - `<MarkerBadge marker={...} />` on running rows and Earlier rows.
    - Right-click context menu on running rows / split headers AND Earlier rows includes inline one-click color dots + icon buttons + Clear button at the top. Optimistically updates `convs` for Earlier rows and calls `api.setMarker` / `api.removeMarker`.
    - `.slist-markers` bar at the top of `.slist-scroll` rendered only when `usedMarkers(listed, past).length > 0`, with clickable marker filter chips + persisted `Group` toggle (`blimp.markerGroup`). When Group is ON, clusters running rows via `groupItemsByMarker` and disables intra-list reorder drop gaps (keeping drag-to-split and drag-to-window enabled).

- [ ] **Step 1: Write failing tests in `app/src/lib/markers.test.ts` and `app/src/lib/sessions.test.ts`**

Test:
- `markers.test.ts`:
  - `markerKey`: returns `sessionId` when present, `"name:" + name` when absent.
  - `usedMarkers`: deduplicates markers across running + Earlier rows, counts accurately, returns in stable palette order (colors first, then icons).
  - `filterItemsByMarker`: keeps matching single sessions and keeps split groups where at least one member matches; returns all when filter is `null`.
  - `groupItemsByMarker`: groups matching markers together in order of first appearance, preserves relative order within each group, places unmarked items last, treats a split group by its first marked member.
- `sessions.test.ts`:
  - `isClaude` matches custom Claude kinds via `harness: "claude"` or `"glm"` as well as legacy `kind` fallback.
  - `isAntigravity` matches `harness: "antigravity"` or `kind: "antigravity"`.
  - `hasState` is `true` for Antigravity sessions.
  - `sessionTitle` returns Antigravity's `title` when meaningful, and falls back to `s.name` when `"(new session)"` or empty.
  - `earlier` filters out both running Claude AND running Antigravity `sessionId`s.

- [ ] **Step 2: Run tests to verify failure**

Run: `cd app && bun test src/lib/markers.test.ts src/lib/sessions.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement `api.ts`, `sessions.ts`, `markers.ts`, `TerminalPane.tsx`, `theme.css`, `app.css`**

- Add harness pill CSS variables (`--pill-claude-bg/fg`, `--pill-glm-bg/fg`, `--pill-codex-bg/fg`, `--pill-agy-bg/fg`, `--pill-neutral-bg/fg`) and marker dot colors (`--marker-red`, `--marker-orange`, `--marker-yellow`, `--marker-green`, `--marker-blue`, `--marker-purple`) in all three theme blocks of `app/src/styles/theme.css` (`:root`, `@media (prefers-color-scheme: light) :root:not([data-theme="dark"])`, `:root[data-theme="light"]`).
- Ensure `<Doing>` omits redundant `"Shell"` / `"Claude Code"` words when a pill is shown so running rows stay crisp and uncrowded.
- Ensure Earlier rows render `<MarkerBadge />`, unread dot, title, `<HarnessPill />`, and relative time cleanly with ellipsis on long titles and right-click context menu (marker picker + Resume).

- [ ] **Step 4: Run full verification across server, Mac app, and Rust**

Run:
- `bun test`
- `cd app && bun test src && bun run build`
- `cd app/src-tauri && cargo test`
Expected: ALL pass with zero errors.
