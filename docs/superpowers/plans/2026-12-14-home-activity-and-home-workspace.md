# Home Activity Hub & Normal `~` Workspace Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn the top Blimp icon in the far-left rail into a dedicated Home/Activity hub showing live attention items and cross-workspace recent activity across all server directories, while unlocking the server's home folder (`~`) to open as a normal workspace tile below the rail divider.

**Architecture:** Add one lightweight `GET /activity/recent` endpoint on `blimpd` (`src/folders.ts`, `src/server.ts`) that aggregates recent conversations and folders across all server workspaces in a single round trip (with a 404 fallback on the Mac client for older servers). On the Mac app (`app/src/`), decouple `dir: null` (Home/Activity) from `link.home` (`~`), replace Home's legacy `Workbench`/`Welcome`/`TerminalPane` with a dedicated `HomeView` (Activity feed + inline Assistant chat swap) and an updated `ChannelSidebar` (`mode="home"`) with a server-wide Workspaces list.

**Tech Stack:** Bun + TypeScript (`blimpd`), React 19 + TypeScript + Vite (`app/`), `bun:test`.

**Spec:** `docs/superpowers/specs/2026-12-14-home-activity-and-home-workspace-design.md`

## Global Constraints

- Only use existing color and font tokens from `app/src/styles/theme.css`.
- Preserve full backward compatibility with older `blimpd` servers (404 on `GET /activity/recent` falls back automatically to `GET /folders/recent` + top 8 `GET /conversations?dir=...`).
- Global Assistant (`s.assistant === true`) stays anchored in Home (`dir: null`) and opens inside `HomeView` with a Back button to Activity; normal sessions and coordinators in `~` open in the `~` workspace tab (`dir: link.home`).
- No AI attribution in git commits.

---

### Task 1: Server Cross-Workspace Recent Activity Endpoint

**Files:**
- Modify: `src/folders.ts`
- Modify: `src/server.ts`
- Test: `test/folders.test.ts`
- Test: `test/server.test.ts`

**Interfaces:**
- Produces in `src/folders.ts`:
  - `export type ActivityConversation = Conversation & { workspace: string };`
  - `export type RecentActivityResult = { items: ActivityConversation[]; folders: { dir: string; lastUsed: number }[] };`
  - `export function recentActivity(opts?: { limit?: number; extraDirs?: string[]; claudeDir?: string; temp?: string[]; hidden?: Set<string>; opened?: Opened[]; agyDir?: string; cxDir?: string; skip?: string[]; chFile?: string; names?: ...; seen?: ...; notes?: ...; markers?: Markers; kinds?: ... }): RecentActivityResult`
- Produces in `src/server.ts`:
  - `GET /activity/recent?limit=N` (default `50`, clamped `1..100`) returning `200 { items, folders }`.

- [ ] **Step 1: Write failing tests in `test/folders.test.ts` and `test/server.test.ts`**
  - Test `recentActivity` merges conversations across multiple workspaces sorted by `updatedAt` desc, attaches canonical `workspace`, deduplicates paths, respects `limit`, excludes hidden/`assistantDir`/`coordinatorsRoot`, includes `channels.json` and `extraDirs` workspaces, and returns `folders`.
  - Test `GET /activity/recent` returns `401` without auth, `200` with `{ items, folders }`, and clamps `limit`.
- [ ] **Step 2: Run tests to verify they fail**
  - Run: `bun test test/folders.test.ts test/server.test.ts`
- [ ] **Step 3: Implement `recentActivity` in `src/folders.ts` and `GET /activity/recent` in `src/server.ts`**
  - Share `names`, `seen`, `notes`, `markers`, `kinds`, and `chStore` reads once per `recentActivity` call; pass shared `chStore` into `conversations(...)` (optional param) so scanning up to 25 workspaces avoids re-reading JSON files.
- [ ] **Step 4: Run server tests to verify pass**
  - Run: `bun test test/folders.test.ts test/server.test.ts`
- [ ] **Step 5: Commit**
  - `feat(blimpd): add cross-workspace GET /activity/recent endpoint`

---

### Task 2: Decouple Home (`dir: null`) from `~` (`link.home`) in Tabs, Routing, Rail, and Palette

**Files:**
- Modify: `app/src/lib/tabs.ts`
- Modify: `app/src/App.tsx` (pure helpers: `viewingForFrontTab`, `viewingChannelsForFrontTab`, `tabClaimed`, `resolveSessionOpenTarget`, `resolveSelectSessionAction`)
- Modify: `app/src/components/WorkspaceRail.tsx`
- Modify: `app/src/components/Palette.tsx`
- Test: `app/src/lib/tabs.test.ts`, `app/src/App.test.ts`, `app/src/components/WorkspaceRail.test.ts`, `app/src/components/Palette.test.ts`

**Interfaces:**
- Produces:
  - `openTab(l, server, null, session)`: sets `tabs[0].activeThread = { kind: "live", name: session }` for Assistant; omits `activeThread` when `session` is absent (leaves existing or clears cleanly via `backToChannel`).
  - `dropHomeTabs` removed from `app/src/lib/tabs.ts`.
  - `workspaceMonogram(dir: string, homeDir?: string): string` returns `"~"` when `homeDir && sameDir(dir, homeDir)`.
  - `resolveSessionOpenTarget`: returns `dir: null` ONLY for `s.assistant === true`; sessions and coordinators in `link.home` return `dir: wsDir`.
  - `viewingForFrontTab`: for `front.dir === null`, returns `front.activeThread?.kind === "live" ? [server/name] : []`.
  - `viewingChannelsForFrontTab(front)`: no longer skips `link.home`.

- [ ] **Step 1: Update and add failing tests in `tabs.test.ts`, `App.test.ts`, `WorkspaceRail.test.ts`, `Palette.test.ts`**
- [ ] **Step 2: Run tests to verify failures**
  - Run: `bun test --cwd app src/lib/tabs.test.ts src/App.test.ts src/components/WorkspaceRail.test.ts src/components/Palette.test.ts`
- [ ] **Step 3: Implement changes in `tabs.ts`, `App.tsx` helpers, `WorkspaceRail.tsx`, and `Palette.tsx`**
- [ ] **Step 4: Run tests to verify pass**
  - Run: `bun test --cwd app src/lib/tabs.test.ts src/App.test.ts src/components/WorkspaceRail.test.ts src/components/Palette.test.ts`
- [ ] **Step 5: Commit**
  - `feat(app): decouple Home tab from server home directory (~)`

---

### Task 3: Client Activity API, 404 Fallback, and Pure Home Builders

**Files:**
- Modify: `app/src/lib/api.ts`
- Modify: `app/src/lib/home.ts`
- Test: `app/src/lib/home.test.ts`

**Interfaces:**
- Produces in `app/src/lib/api.ts`:
  - `export type ActivityConversation = Conversation & { workspace: string };`
  - `export type RecentActivityResponse = { items: ActivityConversation[]; folders: RecentFolder[] };`
  - `api.recentActivity(limit?: number): Promise<RecentActivityResponse>`
- Produces in `app/src/lib/home.ts`:
  - `export type ServerActivity = { items: ActivityConversation[]; folders: RecentFolder[]; loading?: boolean; error?: string };`
  - `export type RecentActivityItem = ...` (conversation | bot)
  - `export type HomeWorkspaceSummary = ...`
  - `export function fetchServerActivity(api: Pick<Api, "recentActivity" | "recentFolders" | "conversations">, opts?: { limit?: number; useFallback?: boolean }): Promise<{ items: ActivityConversation[]; folders: RecentFolder[]; usedFallback: boolean }>`
  - `export function buildHomeActivity(opts: { servers: HomeServer[]; activityByServer: Record<string, ServerActivity | undefined>; serverFilter?: string; workspaceFilter?: string; query?: string }): RecentActivityItem[]`
  - `export function buildHomeWorkspaces(opts: { servers: HomeServer[]; tabs: Tab[]; activityByServer: Record<string, ServerActivity | undefined>; serverFilter?: string }): HomeWorkspaceSummary[]`
  - `export function workspaceDisplayName(dir: string, homeDir?: string): string`

- [ ] **Step 1: Write failing tests in `app/src/lib/home.test.ts`**
  - Cover `buildHomeActivity` (merging conversations + bot posts newest-first, live-session dedup via `sessionId` and `segmentIds`, unread alert bot-post dedup, suppressing unpinned bot-owned archived threads, keeping pinned bot-owned archived threads, server/workspace/query filters).
  - Cover `buildHomeWorkspaces` (merging open rail tabs + server folders + channels workspaces + live session dirs, `~` labeling, openTabIndex, waiting/unread/activeCount rollups).
  - Cover `fetchServerActivity` (primary `/activity/recent` path, 404 fallback path, pre-flagged fallback path).
- [ ] **Step 2: Run tests to verify failures**
  - Run: `bun test --cwd app src/lib/home.test.ts`
- [ ] **Step 3: Implement `api.recentActivity` and `home.ts` builders**
- [ ] **Step 4: Run tests to verify pass**
  - Run: `bun test --cwd app src/lib/home.test.ts`
- [ ] **Step 5: Commit**
  - `feat(app): add cross-workspace Home activity builders and older-server fallback`

---

### Task 4: `HomeView`, Updated `HomeSidebar`, `HomeList` Filters, and Styles

**Files:**
- Modify: `app/src/components/HomeList.tsx`
- Modify: `app/src/components/ChannelSidebar.tsx`
- Create: `app/src/components/HomeView.tsx`
- Modify: `app/src/styles/channels.css`
- Create: `app/src/components/HomeView.test.ts`
- Modify: `app/src/components/ChannelSidebar.test.ts`

**Interfaces:**
- Produces:
  - `HomeList`: optional `filterLine?: (l: HomeLine) => boolean` and `filterAlert?: (a: HomeBotAlert) => boolean` props.
  - `ChannelSidebar` (`mode: "home"`): adds `activeView: "activity" | "assistant"`, `workspaces: HomeWorkspaceSummary[]`, `onSelectActivity: () => void`, `onSelectWorkspace: (ws: HomeWorkspaceSummary) => void`, `onOpenFolder: () => void`, `onNewWindow: () => void`, `onShortcuts: () => void`.
  - `HomeView`: renders Activity view (top bar, offline notices, workspace filter chips, `HomeList`, Recent Activity list, empty state) OR Assistant view (header with `← Activity`, `ViewSwitch`, `ChatView`/`TerminalView`) when `activeAssistant` is set.

- [ ] **Step 1: Write failing tests in `HomeView.test.ts` and update `ChannelSidebar.test.ts`**
- [ ] **Step 2: Run tests to verify failures**
  - Run: `bun test --cwd app src/components/HomeView.test.ts src/components/ChannelSidebar.test.ts`
- [ ] **Step 3: Update `HomeList.tsx`, `ChannelSidebar.tsx`, create `HomeView.tsx`, and add styles in `channels.css`**
- [ ] **Step 4: Run tests to verify pass**
  - Run: `bun test --cwd app src/components/HomeView.test.ts src/components/ChannelSidebar.test.ts`
- [ ] **Step 5: Commit**
  - `feat(app): add HomeView activity hub and workspaces Home sidebar`

---

### Task 5: Wire `HomeView` into `App.tsx`, Remove Legacy Home Workbench & `Welcome.tsx`, and Verify All

**Files:**
- Modify: `app/src/App.tsx`
- Delete: `app/src/components/Welcome.tsx`

- [ ] **Step 1: Wire `HomeView` + activity fetching + updated `ChannelSidebar` (`mode="home"`) into `App.tsx`**
  - Replace `i === 0` `Workbench` + `TerminalPane` + `Welcome` with a `.wb.wb-home` shell containing `ChannelSidebar` (`mode="home"`) and `HomeView`.
  - Add per-server activity fetching (`activityByServer`, `activityReqRef`, `activityFallbackRef`) triggered on Home focus, window focus on Home, or live sessions/botPosts signature changes while Home is front.
  - Update `onSelect(0)` on `WorkspaceRail` so clicking Home while already on Home viewing Assistant returns to Activity (`backToChannel`).
  - Update `StatusBar` `folder={front?.dir ?? null}`, `setWindowProjects` to workspace tabs (`t.dir !== null`), `startKind(l, "codex-login")` to use an open workspace or `l.home` on `l`, and remove `dropHomeTabs` + `Welcome.tsx`.
- [ ] **Step 2: Run full test suites, TypeScript check, and production build**
  - Run: `bun test` (server)
  - Run: `bun test --cwd app` (Mac app)
  - Run: `bun run --cwd app tsc --noEmit` (or `npx tsc --noEmit`) and `bun run --cwd app build`
- [ ] **Step 3: Dispatch `code-reviewer` on our diff and fix any real findings**
- [ ] **Step 4: Commit**
  - `feat(app): replace legacy Home workbench with HomeView activity hub`
