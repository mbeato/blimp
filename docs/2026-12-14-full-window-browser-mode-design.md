# Full-Window Browser Mode Design

## Problem

In Blimp desktop, browser tabs currently share the right-side editor pane (`Workbench`'s `wb-editor` tab strip alongside files, galleries, and visuals). Clicking the globe button in a workspace's top bar opens the right-side panel next to channels, chat, desk, and files, leaving the browser cramped behind a split divider. In practice, using a browser tab requires manually hiding every other pane on screen.

## Goal

Give each workspace its own dedicated full-window **Browser mode** that fills 100% of the workspace area (everything to the right of the far-left `WorkspaceRail`, above the `StatusBar`), completely decoupled from the right-side editor pane.

## Non-Goals

- No side-by-side "dock browser to right" split mode.
- No cross-workspace shared browser tab strip; each workspace continues to own its own `blimpd` browser tabs (`tab.folder === root`).
- No server (`blimpd`) API or WebSocket protocol changes; existing `/browser/tabs` endpoints and `ServerView` streaming protocol are reused as-is.
- No changes to the Home (`HomeView`) activity hub, which has no workspace directory (`dir === null`).

---

## User Experience & Navigation

### Workspace Mode (Default)

- Browser tabs are completely removed from the right-side editor pane (`Workbench`). The editor tab strip holds only files, galleries, and visuals.
- The globe button remains in the workspace top bar (`layout-toggles`):
  - **0 open tabs in this workspace:** tooltip/label `"New browser tab (⌘T)"`, no count badge. Clicking enters Browser mode and immediately creates a new browser tab (`HOME`) with the address bar focused.
  - **≥1 open tabs in this workspace:** displays a compact count badge (e.g. `2`), tooltip/label `"Open Browser — N tab(s) (⇧⌘B)"`. Clicking enters Browser mode and shows the workspace's last active browser tab.

### Full-Window Browser Mode

- The far-left `WorkspaceRail` stays visible on the left; `StatusBar` stays at the bottom.
- The entire workspace area (`ChannelSidebar`, `WorkspaceCenter`, `Workbench` right panel) is hidden (`hidden`) while remaining mounted in the DOM so terminals, scroll positions, Monaco models, and draft messages survive switching with zero loss.
- The dedicated `BrowserWorkspace` surface fills 100% of the workspace area:
  - **Header bar:**
    - Left: a Back-to-Workspace button (`← <workspaceName>`, e.g. `← blimp`) that exits Browser mode.
    - Middle/right: the workspace's browser tab strip (`.browser-tabs`), supporting:
      - Active tab highlight, favicon/globe icon, session-opened dot (`tab.openedBy`), sleeping state dimming (`tab.asleep`), and hover/active close button (`×`).
      - Pointer drag-to-reorder (persisted in `Tab.pageOrder`).
      - Middle-click to close a tab.
      - `+` button at the end of the strip to open a new browser tab.
  - **Content area:**
    - Renders the workspace's `PageView` instances (the active tab visible, inactive tabs `hidden`), taking 100% of the remaining height and width.
    - `PageView` keeps its existing navigation bar (Back, Forward, Reload, Address input, loading indicator, **Open in Browser**, **Send to session**).

### Per-Workspace Memory

- Browser mode is stored per workspace tab (`Tab.browserMode?: boolean`), not globally on `Layout.show`.
- Switching from Workspace A (in Browser mode) to Workspace B shows Workspace B in its own saved mode. Returning to Workspace A restores its Browser mode and last active browser tab.

### Entering & Leaving Browser Mode

| Trigger | Behavior |
|---|---|
| Click top-bar globe button | Enter Browser mode for active workspace; if 0 tabs exist, open a new tab at `HOME`. |
| `⌘T` (New Browser Tab) | Open a new tab at `HOME` in the active workspace and enter Browser mode. |
| Click localhost port badge or "Open in Blimp" URL | Open/focus that tab in the workspace and enter Browser mode. |
| Click `← <workspaceName>` in browser header | Exit Browser mode back to workspace. |
| Click the already-active workspace tile in `WorkspaceRail` while in Browser mode | Exit Browser mode back to workspace (mirrors Home's Assistant → Activity click behavior). |
| `⇧⌘B` / View → Browser | Toggle Browser mode on active workspace. Turning it on with 0 tabs opens a new tab. |
| Close last browser tab (`×`, `⌘W`, middle-click, or closed remotely on server) | Exit Browser mode automatically back to workspace. |
| Click **Send to session** inside a browser tab and pick a session | Exit Browser mode, focus that session in `WorkspaceCenter`, and paste the tab's title + URL into the session input. |
| Jump to session/channel (`⌘K`, notification click, `pickSession`, `pickChannel`, `pickArchived`) | Exit Browser mode on the target workspace so the target thread/channel is visible. |
| Press `⌘P` (Quick Open) or open a file from Assistant (`openAssistantPath`) | Exit Browser mode on that workspace so Quick Open / the editor is visible. (Background session `showVisual` updates still add their tab to the editor pane without yanking the user out of Browser mode.) |
| `⌘N` (New Claude Session) or New Shell | Exit Browser mode so the composer or new shell is visible. |

### Keyboard Shortcuts & Menu Bar

- **New shortcut:** `⇧⌘B` toggles `toggle-browsers` (menu title updated from `"Browser Tabs"` to `"Browser"` under `View`).
- **Enabled rules on `toggle-browsers`:** enabled whenever the front tab is a workspace (`front?.dir !== null`, i.e., `!!frontKey`); checked when `!!front?.browserMode`. (Unlike before, it is enabled even when 0 tabs exist so `⇧⌘B` can open the first tab.)
- **While `front.browserMode` is true:**
  - `⌘T` (`new-browser-tab`): opens a new browser tab in this workspace.
  - `⌘W` (`close-tab`): closes the active browser tab (never closes a hidden file tab in `Workbench`).
  - `⌘S` (`save`): disabled.
  - `⌘[` (`back-to-channel`): disabled (avoids clashing with browser navigation mental model).
  - `⇧⌘J` (`toggle-view`): disabled.
  - `⌘P` (`quick-open`): exits Browser mode first so `Workbench` is visible, then opens `Workbench`'s `QuickOpen` dialog.
  - `⌘1–⌘9`, `⇧⌘[`, `⇧⌘]`, `⇧⌘H`: switch workspaces / Home as usual.
- Update `OTHER_KEYS` / `ShortcutsDialog` via `COMMANDS` automatically (since `toggle-browsers` now has a key binding in `COMMANDS`).

### Notifications, Unread Tracking & Streaming

- **Viewing / seen suppression:**
  - `viewingForFrontTab(front, sessions)` returns `[]` when `front?.browserMode` is true.
  - `viewingChannelsForFrontTab(front, homeDir)` returns `[]` when `front?.browserMode` is true.
  - Sessions that finish or ask a question while the user is in Browser mode remain unread and trigger desktop notifications as expected.
- **Zero background streaming:**
  - `PageView` receives `shown={props.front && props.open && key === active}`.
  - When `props.open` becomes `false` (exited Browser mode), `props.front` becomes `false` (switched workspace), or `document.hidden` becomes `true`, `PageView` tears down its `ServerView` WebSocket immediately. Pages remain alive on `blimpd`.
  - Because `BrowserWorkspace` stays mounted (with `hidden` on its root container when closed), `PageView` retains its forwarded port handles (from "Open in Browser") and last active tab selection without flashing empty state on re-entry.
- **Sleeping tabs:**
  - Dimmed in `.browser-tabs`; a sleeping tab wakes only when it is the active tab AND `shown` is true (active workspace + Browser mode + visible window).
- **Viewport sizing (`PageView.measureSize`):**
  - Since `PageView` now lives exclusively inside full-window `BrowserWorkspace` (no terminal stacked beneath it), `measureSize()` measures `area.current.getBoundingClientRect()` directly (`width` and `height`), removing the `.wb-right` bottom-edge lookup and extra `.wb-right` `ResizeObserver` target.

---

## Architecture & Component Boundaries

### 1. Layout State (`app/src/lib/tabs.ts`)

- Extend `Tab`:
  ```ts
  export type Tab = Panes & {
    server: string;
    dir: string | null; // null: Home
    pageOrder?: string[];
    browserMode?: boolean;
    channelId?: string;
    activeThread?: ThreadRef;
  };
  ```
- Remove `browsers` from `Show`:
  ```ts
  export type Show = { files: boolean; editor: boolean; term: boolean; sessions: boolean; desk: boolean };
  ```
- `decodeLayout`:
  - Reads `t.browserMode === true` (only when `t.dir !== null`; Home never enters `browserMode`).
  - Ignores legacy `show.browsers` if present in saved URLs/layouts (full backwards compatibility).
- New pure helper:
  - `setBrowserMode(l: Layout, i: number, open: boolean): Layout` — sets or deletes `browserMode` on `l.tabs[i]` (no-op if `i <= 0`, out of bounds, `dir === null`, or already in that state).
- Auto-exit invariants in existing pure helpers:
  - `openTab`: when `session` or `opts?.channelId` is provided on a workspace tab, clears `browserMode` on that tab.
  - `selectChannel`: clears `browserMode` on `l.tabs[i]`.
  - `openThread`: clears `browserMode` on `l.tabs[i]`.

### 2. Dedicated Component (`app/src/components/BrowserWorkspace.tsx`)

Extracts all browser tab lifecycle and UI out of `Workbench.tsx` into a focused, single-purpose component:

- **Props:**
  - `link: ServerLink`
  - `root: string`
  - `workspaceName: string`
  - `front: boolean` (this workspace is the active rail tab)
  - `open: boolean` (this workspace is in Browser mode)
  - `pageOrder?: string[]`
  - `onPageOrder: (ids: string[]) => void`
  - `onOpen: () => void` (enter Browser mode for this workspace)
  - `onClose: () => void` (exit Browser mode for this workspace)
  - `pages: { current: PageOpener }` (imperative opener for `⌘T`, port badges, "Open in Blimp")
  - `commands: { current: Record<string, Action> }` (registers `close-tab` when `open`)
  - `onCommands: () => void`
  - `pane: { current: PaneActions }` (for `Send to session` targets & sending)
  - `onNotice: (text: string) => void`
- **Owned state & lifecycle:**
  - `active`: active browser tab key (`"tab:<id>" | null`), defaults to first/last available tab when entering Browser mode if unset.
  - `opening`, `gone`, `waking`, `wakeErrors`, plus `creating` (in-flight `openBrowserTab` count, incremented synchronously before the request and decremented in `finally`, preventing a race between entering Browser mode and the server returning the new tab id).
  - `openTab(url)`, `openPage(p?)`, `closePage(key)`, `wakePage(key)`.
  - **Auto-exit on empty:**
    - Closing the last tab locally calls `props.onClose()`.
    - When `props.open` is true, server is connected (`link.status === "connected"`), `pages.size === 0`, `creating === 0`, `opening.size === 0`, and `waking.size === 0`, an effect calls `props.onClose()` (covers remote closure, failed first-tab open, and reloading a saved `browserMode: true` workspace whose server tabs are gone).
  - **Send to session:**
    - Wraps `onSend` passed to `PageView`: calls `props.onClose()` first, then `props.pane.current.send(to, text)`.
  - **Tab strip scrolling & drag-to-reorder:**
    - Keeps the active tab scrolled into view in `.browser-tabs`.
    - Drag-to-reorder calls `props.onPageOrder(...)` via `startReorder` + `moved`.

### 3. Simplified `Workbench` (`app/src/components/Workbench.tsx`)

- Removes `showBrowsers`, `onShowBrowsers`, `pageOrder`, `onPageOrder`, `pages` props and all browser tab state/effects/JSX (`pages`, `shownPages`, `opening`, `gone`, `waking`, `wakeErrors`, `lastPage`, `openTab`, `openPage`, `closePage`, `wakePage`, `PageView`, `pageIcon`, `+` button in `.ftabs-bar`, `"New browser tab"` button in empty editor state).
- Accepts `hidden?: boolean` (or `front={isFront && !browserMode}` — specifically keep `front` accurate so hidden workbench doesn't claim focus, and pass `hidden={!isFront || browserMode}`).
- `openFile`, `openGallery`, and `showVisual` continue calling `props.onShowEditor()` (`show.editor = true`) without forcing Browser mode off for background `showVisual` events. Explicit user jumps (`⌘P` Quick Open and `openAssistantPath`) exit `browserMode` in `App.tsx`.

### 4. Integration in `App.tsx`

- Per workspace tab (`i > 0`):
  - Renders `<Workbench ... front={isFront && !browserMode} />` (hidden when `!isFront || browserMode`) and `<BrowserWorkspace ... front={isFront} open={browserMode} />` (hidden when `!isFront || !browserMode`).
  - `browserCommands` ref map alongside `wbCommands`: when `front?.browserMode` is true, `actionFor` checks `browserCommands.get(frontKey)` for `close-tab`, disables `save`, `back-to-channel`, and `toggle-view`, and wraps `quick-open` so invoking `⌘P` exits `browserMode` before opening `Workbench`'s `QuickOpen`.
  - Top-bar globe button (`compactWorkbenchToggles`):
    - Counts `tabPageCount = l.browserTabs.filter((b) => b.folder === r).length`.
    - Renders count badge when `tabPageCount > 0`.
    - Clicking calls `enterBrowser(t, key, tabPageCount > 0)`: sets `browserMode = true` (and if `tabPageCount === 0`, calls `pageOpeners.get(key)?.current()`).
  - `WorkspaceRail` `onSelect(i)`:
    - If `i === l.active && l.tabs[i]?.browserMode`, calls `setBrowserMode(l, i, false)`.
  - `toggleBrowserMode()` for `toggle-browsers` (`⇧⌘B`):
    - If `front.browserMode` is true → `setBrowserMode(l, l.active, false)`.
    - If `front.browserMode` is false → if `frontPages` is true, `setBrowserMode(l, l.active, true)`; else call `newBrowserTab()` (which opens a tab and enters `browserMode`).
  - `new-claude` (`⌘N`) and `new-shell`: exit `browserMode` on `layout.active` before calling `frontActions.current.*`.
  - `openAssistantPath`: exits `browserMode` on the matched workspace before calling `openFile`.
  - `toggle("files" | "editor" | "term" | "sessions" | "desk")`: drops the old `k === "browsers"` branch.

### 5. Styling (`app/src/styles/app.css` & `app/src/styles/channels.css`)

- New `.browser-ws` flex column container filling `.app-main` (`flex: 1; min-height: 0; display: flex; flex-direction: column;`).
- `.browser-ws[hidden] { display: none; }`.
- `.browser-ws-bar`: compact top header matching the workspace top bar height/border/surface tokens, containing:
  - `.browser-ws-back`: crisp back button (`← <workspaceName>`).
  - `.browser-tabs`: horizontally scrollable tab strip reusing `.tab` / `.page-tab` / `.tab-close` / `.ftabs-new` styling.
- `.browser-ws-body`: `flex: 1; min-height: 0; position: relative; display: flex;` holding `.viewer` containers (`flex: 1; min-height: 0;`).
- Globe button count badge (`.globe-btn` / `.globe-badge`) styled subtly to match existing top-bar icons without breaking compact toggle alignment.

---

## Error Handling

- **Open tab fails:** `onNotice("Couldn't open a browser tab: …")`. If no tabs remain open, `BrowserWorkspace` stays in (or returns to) workspace mode rather than stranding the user on an empty browser view.
- **Close tab fails:** tab is removed from `gone` and reappears in `.browser-tabs` with `onNotice("Couldn't close the tab: …")`. If closing was the last tab and exited Browser mode, the tab safely persists on the server and updates the globe count badge back to `1`.
- **Wake sleeping tab fails:** `wakeErrors` renders the inline `"Couldn't wake the tab: … Try again"` status inside `PageView` without exiting Browser mode.
- **Server offline / reconnecting:** `BrowserWorkspace` does NOT auto-exit on empty while `link.status !== "connected"` (since `link.browserTabs` may simply not be hydrated yet on reload). Once connected, if 0 tabs exist for `root`, it cleanly exits to workspace mode.

---

## Testing Strategy

1. **Unit tests (`app/src/lib/tabs.test.ts`):**
   - `setBrowserMode` toggles per workspace tab, ignores Home (`i === 0`).
   - `openTab` (with session or channelId), `selectChannel`, and `openThread` clear `browserMode` on that tab.
   - `encodeLayout` / `decodeLayout` round-trip `browserMode`, ignore `browserMode` on Home, and tolerate legacy `show.browsers` in saved payloads.
2. **Unit tests (`app/src/App.test.ts`, `app/src/lib/commands.test.ts`, `app/src/lib/menu.test.ts`):**
   - `viewingForFrontTab` and `viewingChannelsForFrontTab` return `[]` when `front.browserMode` is true.
   - `⇧⌘B` maps to `"toggle-browsers"`.
   - `View` menu renders `"Browser"` with `⇧⌘B` and checkable state.
3. **Component tests (`app/src/components/BrowserWorkspace.test.ts` & `app/src/components/Workbench.test.ts`):**
   - `BrowserWorkspace` renders back button + browser tabs, switches active tab, reorders tabs, handles sleeping tabs, closes active tab on `⌘W`, exits Browser mode when closing the last tab or when all tabs disappear on a connected link, and exits Browser mode on `Send to session`.
   - `Workbench.test.ts` verifies browser tabs are no longer rendered in the editor pane.
4. **End-to-end tests (`app/e2e/browser.spec.ts`):**
   - Clicking the globe opens full-window Browser mode with address bar focused, fills the full workspace area (width + height down to status bar, no split divider or terminal underneath).
   - Live clicks, typing, reload, Retina scaling, clipboard copy/cut all work in full-window Browser mode.
   - **Send to session** returns to workspace mode and pastes into the session.
   - Clicking `← <workspace>` (or `⇧⌘B`) hides Browser mode and closes the live WebSocket stream (`live === 0`) while keeping the tab alive on the server; globe shows count badge and re-clicking brings the tab back live.
   - Window visibility (`document.hidden`) pauses and resumes streaming.
   - `⌘T` opens a new tab and enters Browser mode; `⌘W` closes the active browser tab; closing the last tab returns to workspace mode.
   - Drag-to-reorder persists across page reload.
   - Sleeping tab appears dimmed and wakes in place when selected in Browser mode.
