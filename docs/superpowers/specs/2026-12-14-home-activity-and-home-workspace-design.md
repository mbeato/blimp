# Home Activity Hub & Normal `~` Workspace Design

Date: 2026-12-14. Status: design.

Scope: `blimpd` (`src/`) and the Mac app (`app/`). Turns the top Blimp icon in the far-left rail (`tab[0]`) from a legacy `~` directory `Workbench` (file tree + Welcome + terminal splits) into a dedicated **Home / Activity** hub across all workspaces on every connected server, while unlocking the server's home directory (`~`) to open as a normal Discord-style workspace tile below the rail divider.

---

## Goals & Principles

1. **Pure Home / Activity hub at the top of the rail:** Clicking the Blimp logo (`⌘1`) opens a clean cross-workspace Home/Activity view — never a file tree, Monaco editor, or terminal split pane for `~`.
2. **Server-wide activity visibility:** Home shows both live status/attention items (Needs you with inline Allow/Deny, scheduled job alerts, unread finished, working, limit-stopped) and a newest-first **Recent activity** feed spanning *all* workspaces/directories on connected servers (including folders not currently pinned in the rail).
3. **`~` is a normal workspace:** The server's home folder (`~`) is no longer trapped in tab `0` or dropped by `dropHomeTabs`. Opening `~` creates a normal workspace tile (`~`) below the divider with full channels, threads, files, editor, and browser tabs. Any workspace (`blimp`, `~`, etc.) can sit first below the divider and be freely reordered.
4. **Assistant stays anchored in Home:** The global Assistant (`s.assistant === true`) is not a project directory; clicking it swaps Home's center view to the Assistant chat/terminal view with a back button to Activity.
5. **Backward compatible with older `blimpd`:** Older daemons without `GET /activity/recent` fall back cleanly to `GET /folders/recent` + per-folder `GET /conversations`.

---

## 1. Server API (`src/`)

### Cross-Workspace Recent Activity (`src/folders.ts` + `src/server.ts`)

Add a pure aggregator `recentActivity(...)` in `src/folders.ts` and expose it at `GET /activity/recent` in `src/server.ts`:

```ts
export type ActivityConversation = Conversation & {
  workspace: string; // canonical workspace directory path
};
```

- **Query params:** optional `?limit=N` (default `50`, clamped to `1..100`).
- **Response:** `200 { items: ActivityConversation[], folders: { dir: string; lastUsed: number }[] }`.
  - Returning `folders` alongside `items` gives the Home sidebar its server-wide workspace list in the same single HTTP round trip.
- **Candidate workspace discovery:**
  1. `recentFolders(...)` (Claude + Antigravity + opened folders, already excluding hidden folders, `assistantDir`, `coordinatorsRoot`, and scratch temp dirs).
  2. Workspaces present in `channels.json` (`Object.keys(readChannels().workspaces)`) that exist on disk and are not hidden/skipped.
  3. Canonical workspaces (`s.workspaceDir ?? s.dir`) of live non-assistant, non-coordinator sessions (passed in from `serve()`'s live list or discovered via `listSessions` if available) that exist on disk and are not hidden/skipped.
  - Deduplicate candidate paths via `realDir(d)`, keeping the newest `lastUsed` timestamp per canonical path.
- **Per-workspace scan & merge:**
  - Cap candidate scan to the top 25 workspaces by `lastUsed` (live-session workspaces prioritized first).
  - Call existing `conversations(workspace, ...)` (reusing shared `names`, `seen`, `notes`, `markers`, `kinds`, `chStore` reads once per request instead of re-reading JSON files per folder!).
  - Tag each row with `workspace: canonicalDir`, deduplicate by `sessionId` (keeping the newest `updatedAt`), sort descending by `updatedAt` (tie-break by `sessionId`), and slice to `limit`.
  - Exclude any conversation whose workspace is `assistantDir()` or under `coordinatorsRoot()`.
- **Auth & errors:** Uses the standard `serve()` auth middleware; returns `200` with empty arrays if no workspaces exist yet.

---

## 2. Navigation, Tab Model & `~` Workspace (`app/src/lib/tabs.ts`, `app/src/App.tsx`, `app/src/components/WorkspaceRail.tsx`, `app/src/components/Palette.tsx`)

### Decoupling Home (`dir: null`) from `~` (`link.home`)

- **`tab[0]` (`dir: null`):** Represents the **Home / Activity** hub only. It no longer mounts `Workbench`, file tree, Monaco editor, or `TerminalPane`.
  - `activeThread` on `tab[0]`: only used when viewing the global Assistant (`{ kind: "live", name: "assistant" }` or another server's assistant session). When `undefined`, Home displays the Activity view.
  - `openTab(l, server, null, session)`: when `session` is provided for Home (Assistant), sets `tabs[0].activeThread = { kind: "live", name: session }` (in addition to `server`), switching Home's center view to Assistant. Clicking Home (`⌘1` or the Blimp rail icon while already on Home with Assistant open) clears `activeThread` back to Activity (or clicking the `← Activity` button does).
- **Allowing `~` as a workspace tab (`dir === link.home`):**
  - Remove `dropHomeTabs` and its call in `App.tsx` (and its obsolete unit tests in `tabs.test.ts`), and remove the `link.home -> null` coercion in `tabDir`, `resolveSessionOpenTarget`, `resolveSelectSessionAction`, `viewingChannelsForFrontTab`, and `Palette.tsx`.
  - Remove the unused `Welcome` component (`Welcome.tsx`) once `HomeView` replaces it on Home (keeping `Workbench`'s optional `welcome` prop intact so existing `Workbench` tests stay unaffected).
  - `tabDir(server, dir)`: returns `null` ONLY when `!dir` (falsy/null). A non-empty `dir` matching `link.home` stays a normal normalized path string.
  - `resolveSessionOpenTarget(link, name)`:
    - `s.assistant === true` → `{ wsDir: s.dir, dir: null, assistant: true }` (opens Assistant inside Home).
    - `s.coordinator` → `{ wsDir: s.coordinator.workspace, dir: wsDir || null, channelId, assistant: false, openChannelOnly: true }` (including coordinators on `~`!).
    - Normal session (including sessions running in `~`) → `{ wsDir, dir: wsDir || null, channelId, assistant: false }` (opens in the `~` workspace tab, adding it to the rail if not open!).
  - `viewingForFrontTab(front, sessions)`:
    - When `front.dir === null`: returns `front.activeThread?.kind === "live" ? [`${front.server}/${front.activeThread.name}`] : []`.
  - `viewingChannelsForFrontTab(front)`:
    - No longer rejects `sameDir(front.dir, homeDir)`; any workspace tab with `front.dir && !front.activeThread` tracks its viewed channel normally, including `~`.
  - `StatusBar`: passes `folder={front?.dir ?? null}` (so Home passes `null` and shows server + cross-server counts + usage without `~`'s git branch, while the `~` workspace passes `link.home`).
  - `setWindowProjects`: registers only workspace tabs (`t.dir !== null`), so Home never collides with `~` across multi-window focus routing.
  - `Settings > Codex sign-in` (`startKind(l, "codex-login")`): if `front` is a workspace on `l.key`, runs in that workspace; otherwise opens an existing open workspace on `l.key` (or `l.home` if none is open) and starts `codex-login` there.
- **Workspace Rail (`WorkspaceRail.tsx`):**
  - Top tile (`ws-home`): keeps the Blimp logo (`blimpSilver` / `blimpInk`), tooltip `Home · Activity (⌘1)` (plus alert/waiting details), amber badge for `needs.length + alerts.length`. Clicking it selects tab `0` (and if already on tab `0` viewing Assistant, returns to Activity).
  - Divider below Home.
  - Workspace tiles (`tabs.slice(1)`):
    - When `l?.home && sameDir(dir, l.home)`, display `~` as the tile monogram (`workspaceMonogram(dir, homeDir)`) and `~` as the display name in tooltips/headers, rather than `mbeato` / `MB`.
    - Drag-to-reorder and middle-click / right-click Remove continue working unchanged for all workspaces including `~` and `blimp`.
- **Command Palette (`Palette.tsx`):**
  - Removes the `if (link.home && wsDir === link.home) continue` exclusion so `~` channels and threads are searchable just like any other workspace.

---

## 3. Home / Activity UI (`app/src/components/HomeView.tsx`, `app/src/components/ChannelSidebar.tsx`, `app/src/lib/home.ts`, `app/src/components/HomeList.tsx`)

### Data Flow & State (`app/src/lib/home.ts` + `app/src/App.tsx`)

Add pure types and builder helpers in `app/src/lib/home.ts`:

```ts
export type RecentActivityItem =
  | {
      kind: "conversation";
      id: string; // `${server}/conv/${workspace}/${sessionId}`
      server: string;
      serverName: string;
      workspace: string;
      workspaceName: string;
      channelId: string;
      channelName: string;
      title: string;
      preview: string;
      at: number;
      unread: boolean;
      conversation: Conversation;
    }
  | {
      kind: "bot";
      id: string; // `${server}/bot/${post.id}`
      server: string;
      serverName: string;
      workspace: string;
      workspaceName: string;
      channelId: string;
      channelName: string;
      title: string;
      preview: string;
      at: number;
      unread: boolean;
      post: BotPost;
    };

export type HomeWorkspaceSummary = {
  key: string; // `${server}\n${dir}`
  server: string;
  serverName: string;
  dir: string;
  name: string; // "~" for server home dir, else basename
  where: string; // tildified path
  openTabIndex: number | null; // 1-based index in layout.tabs if open in rail
  lastUsed: number;
  waiting: boolean;
  unread: boolean;
  activeCount: number;
};
```

- **Fetching server-wide activity (`App.tsx`):**
  - Maintain `activityByServer: Record<string, { items: ActivityConversation[]; folders: RecentFolder[]; loading: boolean; error?: string }>`.
  - Refresh for each connected server when:
    1. Tab `0` (Home) becomes active.
    2. Window regains focus while Home is active.
    3. Connected server's `sessions` or `botPosts` signature changes while Home is active (throttled/deduped by request id).
  - Calls `api.recentActivity(50)`.
  - **404 fallback (older `blimpd`):** catches `ApiError` with `status === 404`, calls `api.recentFolders()`, takes top 8 folders, fetches `api.conversations(dir)` in parallel (ignoring individual folder failures), tags each with `workspace`, merges/sorts top 50, and caches that the link uses fallback mode for this connection id.
- **Deduplication & merging (`buildHomeActivity` in `app/src/lib/home.ts`):**
  - Collects all live session IDs (`s.sessionId` + `s.segmentIds`) across connected servers so conversations that are currently live in the top Attention/Live section are not duplicated in Recent Activity.
  - Suppresses unpinned archived threads owned by a bot post (`post.threadSessionId`) so bot runs appear once (as the bot activity row with direct click to the channel or thread), matching `ChannelView` rules.
  - Excludes bot posts already shown in the top `Scheduled job alerts` section (`unread && (status === "attention" || status === "error")`) from Recent Activity so alerts aren't shown twice.
  - Merges remaining archived conversations + bot posts across selected servers, sorted newest-first by `at` (`updatedAt` / `endedAt ?? startedAt`).
  - Supports filtering by `serverKey` (`"all"` or one server), `workspace` (`"all"` or `${server}\n${dir}`), and text `query` (matches title, workspace name, `#channel`, preview).

### Left Sidebar in Home (`ChannelSidebar mode="home"`)

Replaces the old redundant session summary in `HomeSidebar` with clean Discord-style Home navigation:
1. **Header:** Server indicator + `ServerSwitcher` (unchanged).
2. **Primary Nav:**
   - **Activity** button (active when not viewing Assistant; shows badge count for `needs + alerts`).
   - **Assistant** section (`AssistantGroup` for connected servers with an active Assistant; highlights active when viewing Assistant in Home's center pane).
3. **Workspaces section:**
   - Lists `HomeWorkspaceSummary[]` across connected servers (merging open rail tabs, server `folders`, `channels.json` workspaces, and live session workspaces, sorted with open workspaces or most-recent first — specifically: live waiting/unread first or most recently used, with a subtle open dot/pill if already pinned in the rail).
   - Clicking any workspace switches to it if already open, or opens it into the rail (`openProject` / `open`) and switches to it!
   - Compact footer actions: `+ Open Folder…` (`⌘O`), `New Window` (`⌘⇧N`), `Shortcuts`.

### Center Pane in Home (`HomeView.tsx`)

Mounted in `App.tsx` for `i === 0` (no `Workbench`, no file tree, no editor, no `TerminalPane`):

- **Assistant mode** (when `tab[0].activeThread?.kind === "live"` and the matching Assistant session exists on a connected server):
  - Header bar with `← Activity` back button, Assistant title + status mark, and `ViewSwitch` (Chat / Terminal toggle).
  - Body renders `ChatView` or `TerminalView` for the Assistant session (reusing the exact same chat/terminal components as `WorkspaceCenter`).
  - If the Assistant session ends while open, falls back cleanly to Activity.
- **Activity mode** (default):
  - **Top bar:** `Activity` heading, server filter selector (when `links.length > 1`), search input (`Filter activity…`), refresh button, and `Open Folder…` button.
  - **Offline server notices:** If any selected server is offline, shows its error, `connectHint`, `Try again`, and `Remove server` inline (preserving `Welcome`'s recovery flow without needing `Welcome.tsx` as a fake editor page).
  - **Workspace filter pills:** Compact horizontal strip (`All` + top workspaces present in live/recent activity) so Max can narrow Home to one workspace in a single click.
  - **Section 1 — Needs Attention & Live (`HomeList`):**
    - Reuses `HomeList` (with optional `filter` predicate so search/server/workspace filters apply consistently across both sections!) keeping:
      - Scheduled job alerts (`attention` / `error`)
      - `Needs you` (with inline Allow / Deny / Trust / answer chips and safety confirmation!)
      - `Finished, not read`
      - `Working`
      - `Stopped by a limit`
      - Collapsible `N other`
    - Clicking any session row opens its workspace (adding it to the rail if needed) and jumps to its channel + live thread (or channel feed for a coordinator, or Assistant view for Assistant).
  - **Section 2 — Recent Activity:**
    - Header: `Recent activity` + count (and subtle `Loading…` state only on initial load before first data arrives).
    - Newest-first list of `RecentActivityItem` rows:
      - Harness/state icon (or `BOT` badge with status dot)
      - Title + workspace pill (e.g., `blimp`, `~`) + `#channel` pill (+ server pill when multi-server) + relative timestamp
      - Single-line preview (`note.text` or `openingPrompt` or `post.summary`)
    - Clicking a conversation row calls `pickArchived(link, item.workspace, item.channelId, item.conversation.sessionId, item.conversation.harness)`, opening the workspace in the rail and landing directly in `ArchivedThreadView`.
    - Clicking a bot post row opens its run thread (`pickArchived`) if it has `threadSessionId`, or jumps straight to its channel (`pickChannel`).
  - **Empty state:** When no live sessions and no recent activity match, shows a concise empty message (and if no filters are active, an `Open Folder…` button).

---

## 4. Edge Cases, Error Handling & Verification

| Scenario | Behavior |
|---|---|
| User opens `~` via Open Folder or Home Workspaces list | Opens as a regular workspace tile labeled `~` below the divider with `#general`, custom channels, threads, files, and editor. |
| Live session running in `~` (not Assistant) | Appears in Home Activity and in `~` workspace tile; clicking jumps to `~` workspace + channel + thread (adds `~` to rail if closed). |
| Global Assistant running | Stays in Home sidebar and Home Activity; clicking opens Assistant inside Home's center pane with `← Activity` back button. |
| User clicks top Blimp icon while viewing Assistant in Home | Returns to Home's Activity view (`backToChannel` / clears `activeThread`). |
| Existing saved layout had `dir: "/home/max"` or `dir: null` | `decodeLayout` continues loading `tab[0]` as Home (`dir: null`) and preserves any workspace tab with `dir: "/home/max"` as a normal workspace (no longer dropped). |
| Older `blimpd` without `GET /activity/recent` | `ApiError(404)` triggers automatic fallback to `recentFolders()` + top 8 `conversations(dir)` requests without showing an error banner. |
| Triggering Settings → Codex sign-in while on Home | Opens an open workspace on that server (or `l.home` if none open) and starts `codex-login` there. |
| All servers offline or first-time empty state | Offline banner with reconnect hint/button shown inside Home; `Open Folder…` remains reachable. |

### Testing Plan

- **Server (`test/folders.test.ts`, `test/server.test.ts`):**
  - `recentActivity` merges Claude/Antigravity/Codex conversations across multiple workspaces sorted newest-first, respects `limit`, excludes hidden folders / `assistantDir` / `coordinatorsRoot`, deduplicates canonical paths, and returns `folders`.
  - `GET /activity/recent` HTTP route auth, `?limit=` clamping, and response shape.
- **Mac (`app/src/lib/home.test.ts`, `app/src/lib/tabs.test.ts`, `app/src/App.test.ts`, `app/src/components/WorkspaceRail.test.ts`, `app/src/components/HomeView.test.ts`, `app/src/components/ChannelSidebar.test.ts`, `app/src/components/Palette.test.ts`):**
  - `buildHomeActivity`: merges archived conversations + bot posts newest-first, deduplicates live sessions and unread bot alerts, suppresses unpinned bot-owned archived threads, filters by server/workspace/query.
  - `buildHomeWorkspaces`: merges rail tabs, server recent folders, channel workspaces, and live sessions; labels `link.home` as `~`; tracks open index and waiting/unread status.
  - `tabs.ts` & `App.ts` helpers: `resolveSessionOpenTarget` routes `~` sessions to `dir: link.home` and Assistant to `dir: null`; `viewingForFrontTab` tracks Assistant on Home and returns `[]` on Activity; `viewingChannelsForFrontTab` works for `~` workspace.
  - `WorkspaceRail`: renders `~` monogram for `link.home` tile, keeps Blimp logo on Home with combined needs+alerts badge.
  - `HomeView` & `ChannelSidebar`: renders Activity + Recent activity + Assistant swap + workspaces list; older-server 404 fallback works cleanly.
