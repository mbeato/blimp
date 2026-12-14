# Nested Active Sessions Under Channels (Mac & iPhone)

## Goal

Replace the separate right-side Active Sessions rail (Mac) and right-side Active Sessions drawer (iPhone) with a single unified channel tree in the left sidebar/drawer where each channel displays its live sessions directly underneath it.

This removes a competing column on Mac, removes the conflicting dual-drawer swipe model on iPhone, and restores a single glanceable place to see status and switch between active sessions across the workspace.

## Scope

- **In scope:** Mac desktop app (`app/`), iPhone app and shared logic (`ios/Blimp/`, `ios/BlimpKit/`), Mac Playwright E2E suite (`app/e2e/`), and iPhone UI test suite (`ios/BlimpUITests/`).
- **Out of scope:** Server (`blimpd`) APIs and events (no server changes required), channel feed timeline layout, Pins popover, Home Hub, Assistant, and legacy non-channel iPhone drawer fallback.

## Shared Behavior & Data Model

### 1. Grouping and Ordering (`liveSessionsByChannel`)

Live sessions shown underneath channels follow identical rules in TypeScript (`app/src/lib/channels.ts`) and Swift (`ios/BlimpKit/Sources/BlimpKit/Channels.swift`):

- **Membership:** Include only live workspace sessions returned by `workspaceSessions(...)` (already excludes coordinators and Assistant). Group each session under its resolved `channelId` (`sessionChannelId(...)`, falling back to `general`).
- **Sorting within each channel:**
  1. **Waiting sessions first** (`state === "waiting"`), sorted ascending by last activity (`updatedAt` / `activity`, oldest-waiting first), tie-broken by session name (`name`).
  2. **All other live sessions** (`working`, `done`, `unknown`, regardless of `unread`), sorted descending by creation time (`created`, newest at top), tie-broken by session name (`name`).
- **Stability guarantee:** Working, unread, and done sessions stay in fixed creation order and never swap positions while running or when finishing a turn. Only a session transitioning into or out of `waiting` moves between the pinned waiting top section and its stable creation-order slot.
- **Retired desk grouping:** Delete `groupDeskSessions`, `DeskSessionGroups`, `DeskSessionItem`, `DeskScope`, and `deskSessionDetail` once all callers and tests migrate.

### 2. Waiting Detail Summary

Each nested session row is **single-line by default** (status dot + title). When and only when `session.state === "waiting"`, a muted second line renders beneath the title showing what the session is asking:

- `waitingSummary(session)`: first non-empty string among `session.waitingFor`, `session.prompt?.summary`, or `"Waiting for answer"`.

### 3. Expanded vs. Collapsed Channels & Badge Rollup

- **Default expanded:** Every channel with one or more live sessions renders expanded by default. Channels with zero live sessions show no chevron and no empty-state placeholder.
- **Collapsible:** Channels with live sessions show a compact chevron toggle to collapse/expand their nested session list.
  - **Persistence:** Store only explicitly collapsed channel keys locally (`localStorage` key `blimp.collapsedChannels` on Mac; `@AppStorage("collapsedChannels")` JSON string on iPhone), keyed by `${workspaceKey}:${channelId}` (Mac: `${serverKey}\n${dir}\n${channelId}`, iPhone: `${dir}\n${channelId}`). Storing only collapsed keys ensures newly created or previously untouched channels always default to expanded.
  - **Auto-cleanup not required:** Empty channels simply ignore their collapsed flag visually; if a channel is deleted, stale keys are harmless (and pruned opportunistically if desired).
- **Smart parent badges (`ChannelBadges`):**
  Extend `ChannelBadges` in both TS and Swift with two additive fields alongside existing rolled-up fields (`waiting`, `unread`, `botAlert`, `activeCount`, `pinnedCount`):
  - `channelWaiting: boolean` — `true` iff the channel's coordinator is in `waiting` state.
  - `channelUnread: boolean` — `true` iff the channel itself has unread activity independent of live sessions: coordinator `unread`, an unread `attention`/`error` bot post (`botAlert`), or an unread archived conversation (excluding unpinned bot-owned archived threads).
  - **Display rule on `#channel` rows:**
    - When the channel is **expanded** (and has ≥1 live session): show badges only from `channelWaiting` and `channelUnread` / `botAlert`. Do **not** duplicate child session waiting dots, unread dots, or active count on the parent row because every child session and its dot are already visible directly below.
    - When the channel is **collapsed** (or has 0 live sessions): show rolled-up `waiting`, `unread` / `botAlert`, and (when collapsed with active sessions) `activeCount`.

### 4. Selection Highlight & Navigation

- **Viewing a channel feed** (no active thread): the `#channel` row is highlighted (`active` / `isSelected`).
- **Viewing a live session** (`activeThread.kind === "live"` on Mac, `opened == .session(name)` on iPhone): when its parent channel is expanded, that nested session row is highlighted (`active` / `isSelected`) and its parent `#channel` row is **not** highlighted. If the user collapses the parent channel while viewing one of its live sessions, the collapsed `#channel` row takes the active highlight so current location remains visible.
- **Viewing an archived thread:** its parent `#channel` row remains highlighted (archived threads do not appear in the sidebar).
- **Clicking/tapping `#channel`:** selects that channel and clears any open thread (returns to the channel coordinator feed). On iPhone, closes the drawer.
- **Clicking/tapping a nested session:** sets active channel to the session's parent channel and opens that live session directly. On iPhone, closes the drawer.

## Mac Architecture (`app/`)

### Components & Removals

- **Delete** `app/src/components/ActiveSessionsDock.tsx` and `app/src/components/ActiveSessionsDock.test.ts`.
- **Remove** `ActiveSessionsDock` rendering and `showDesk` prop from `app/src/components/WorkspaceCenter.tsx`, plus `.desk-dock` / `.desk-head` / `.desk-scope` / `.desk-row` styles from `app/src/styles/app.css`.
- **Update** `app/src/components/ChannelSidebar.tsx` (`WorkspaceSidebar`):
  - Render each channel as a `.ch-group` container wrapping:
    1. The `.ch-row` channel header (a fixed-width chevron slot to the left of `#` so every channel name aligns vertically — showing a `⌄`/`›` toggle button when `sessions.length > 0`, empty spacer otherwise — followed by `#` + channel name, smart badges, and a hover `+` button to start a new session in that channel).
    2. When expanded and `sessions.length > 0`, a `.ch-threads` indented container with a thin left vertical guide line (`border-left: 1px solid var(--line-soft)`) containing `.ch-thread-row` items (`data-channel-session={s.name}`).
  - Each `.ch-thread-row` displays:
    - Main clickable area (`.ch-thread-main`): `LiveThreadMark` status dot (or shell icon), `.ch-thread-title`, and when `s.state === "waiting"` a `.ch-thread-wait` muted second line with `waitingSummary(s)`.
    - Hover `×` button (`.ch-thread-x`, `aria-label="Archive <title>"`) to archive/clear the session off the list.
    - Context menu (`onContextMenu` + Shift+F10 / ContextMenu key) with: **Pin / Unpin**, **Move to channel** (when >1 channel exists), and **Archive**.
  - **Drag-to-reorder custom channels:** Attach `data-custom-channel="true"` to the custom channel's `.ch-group` wrapper (triggered from pointer-down on the channel row, ignoring clicks on the chevron or `+` button) so dragging a custom channel moves the channel and all its nested sessions together as one visual unit.
  - **Keyboard navigation:** ArrowUp / ArrowDown / Home / End in `.ch-list-items` traverse both visible channel rows and visible nested session rows seamlessly (`[data-sidebar-option]`). Left/Right arrows on a channel row with sessions collapse/expand it.

### Action Ownership & Wiring (`App.tsx` <-> `WorkspaceCenter.tsx` <-> `ChannelSidebar.tsx`)

To keep one single archive confirmation dialog and zero duplicated API mutation logic:

- Extend `PaneActions` (or add focused callbacks on `WorkspaceCenter`'s action ref) with:
  - `archiveSession(session: Session): void` — runs `WorkspaceCenter`'s existing archive flow (opens confirm modal if `working` or `waiting`, archives immediately otherwise).
  - `newSessionInChannel(channelId: string): void` — selects `channelId`, returns to the channel view, and focuses the channel composer (same behavior the old `+ New` button triggered).
  - `togglePinSession(session: Session): void` — calls `setThreadBinding` to toggle pin with the existing error/toast handling.
  - `moveSessionToChannel(session: Session, channelId: string): void` — calls `setThreadBinding` to move the session to the target channel with existing error/toast handling.
- `App.tsx` passes `activeThread`, `onOpenThread`, `onNewSessionInChannel`, `onArchiveSession`, `onTogglePinSession`, and `onMoveSessionToChannel` into `ChannelSidebar` (`mode="workspace"`), delegating to the tab's `WorkspaceCenter` actions ref.

## iPhone Architecture (`ios/`)

### Components & Removals

- **Delete** `ios/Blimp/Views/ActiveSessionsDrawerView.swift`.
- **Update** `ios/Blimp/Views/HomeView.swift`:
  - Remove `rightDrawer`, `rightPull`, `DrawerPull.right`, the `ActiveSessionsDrawerView` overlay, and all right-drawer state resets.
  - Simplify the global horizontal `DragGesture` to pull only the left drawer on a rightward swipe (keeping `suppressCardTapUntil` after a left-drawer drag so thread cards never misfire taps on drag release).
  - Remove the `ActiveSessions` right-drawer trigger/callbacks and pass channel-scoped live sessions, active session name, and thread action callbacks (`onOpenSession`, `onNewSessionInChannel`, `onTogglePin`, `onMoveToChannel`) into `DrawerView`.
- **Update** `ios/Blimp/Views/DrawerView.swift`:
  - Inside `channelsList(_:)`, render each channel followed immediately by its nested live sessions (when not collapsed and non-empty):
    - **Channel row (`channel-${ch.id}`):** fixed-width leading chevron slot before `#` (chevron button when the channel has live sessions, empty spacer otherwise so channel names align), `#` + channel name, smart expanded-vs-collapsed badges, and a compact trailing `+` button (also available as "New session" in the channel context menu) that opens that channel with the composer focused. Tapping the channel row opens the channel feed and closes the drawer.
    - **Nested session row (`drawerSession-${s.name}`):** indented with a subtle vertical guide line (`Rectangle().fill(Brand.line).frame(width: 1.5)`), `MarkView` / status dot, single-line title, plus muted second line with `waitingSummary` only when `s.state == .waiting`. Highlighted when `selected == s.name` (in which case the parent channel row is not highlighted).
    - **Row actions:** swipe actions (Stop when working, Mark read when unread, End/Archive using `actions.pendingEnd` / existing `endConfirmation` flow) and context menu (Stop, Mark read, Pin/Unpin, Move to channel submenu when >1 channel, End).
  - Persist collapsed channel keys in `@AppStorage("drawerCollapsedChannels")` (default empty = all channels expanded).
  - Keep the legacy non-channel `list` (`Active` / `Browser` / `Earlier`) untouched for older servers where `store.channels == nil`.

## Error Handling & Edge Cases

- **Channel deleted while sessions exist:** Server reassigns threads to `#general`; live sessions immediately reappear nested under `#general` (which defaults to expanded).
- **Session moves channels:** When moved via context menu or from inside the channel feed, the row moves directly under the destination channel on the next `/events` update. If the destination channel was collapsed, its rolled-up badges update immediately.
- **Session archived while selected:** Existing `WorkspaceCenter` / `HomeView` fallback returns cleanly to the session's parent channel feed.
- **Disconnected server:** Channel `+`, archive `×`, pin, and move actions are disabled or report `"Not connected."` consistently with existing channel mutations.
- **Long session titles & narrow sidebars:** Titles truncate cleanly with ellipsis (`lineLimit(1)` / `text-overflow: ellipsis`); hover/tooltip shows full title on Mac; waiting summary truncates to 1 line (`lineLimit(1)`).

## Testing Strategy

### Unit Tests

- **Mac (`app/src/lib/channels.test.ts`, `app/src/components/ChannelSidebar.test.ts`, `app/src/components/WorkspaceCenter.test.ts`):**
  - `liveSessionsByChannel`: excludes coordinators/Assistant, groups by resolved channel (falling back to `#general`), pins `waiting` oldest-first, keeps working/unread/done in stable descending `created` order.
  - `channelBadges`: verifies `channelWaiting` and `channelUnread` stay false when only live child sessions are waiting/unread, and become true for coordinator waiting/unread, bot alerts, and unread archived threads.
  - `ChannelSidebar`: renders nested sessions under each channel, highlights only the active session row when a thread is open (not the parent channel), suppresses duplicate parent badges when expanded and rolls them up when collapsed, renders the waiting second line only when `state === "waiting"`, and wires collapse/expand, `+`, `×`, and context menu actions.
  - `WorkspaceCenter`: confirms `ActiveSessionsDock` is no longer rendered and archive/new-session actions still function cleanly.
- **iOS (`ios/BlimpKit/Tests/BlimpKitTests/ChannelsTests.swift`):**
  - Replace `groupDeskSessions` tests with `liveSessionsByChannel`, `waitingSummary`, and `ChannelBadges` (`channelWaiting` / `channelUnread`) parity tests.

### End-to-End Tests

- **Mac Playwright (`app/e2e/`):**
  - Replace `deskRow(page, name)` in `app/e2e/helpers.ts` with `channelSessionRow(page, name)` targeting `.ch-thread-row[data-channel-session="${name}"]`.
  - Update `channels.spec.ts` to cover: nested live sessions under multiple channels, collapse/expand with badge rollup, active highlight switching between `#channel` and nested session, waiting pinned to top with second-line detail, stable order of working/done sessions, hover `×` archive (instant for done, confirmation for working), hover `+` new session, and context menu Pin / Move to channel.
  - Update existing specs referencing `deskRow` / `.desk-dock` (`chat.spec.ts`, `chat-ui.spec.ts`, `unread.spec.ts`, `work.spec.ts`, `workbench.spec.ts`, `tabs.spec.ts`, `m3-waiting.spec.ts`, `commands.spec.ts`, `kinds.spec.ts`, `runs.spec.ts`, `secrets.spec.ts`, `servers.spec.ts`, `home.spec.ts`).
- **iOS UI Tests (`ios/BlimpUITests/BlimpUITests.swift`):**
  - Replace `openActiveSessionsDrawer()` right-swipe flows with opening the single left drawer (`openDrawer()`), locating nested session rows (`drawerSession-<name>`) directly under their channel, swiping/tapping them to open/end/switch, and testing collapse/expand + creating a session.
