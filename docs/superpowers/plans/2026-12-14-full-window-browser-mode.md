# Full-Window Per-Workspace Browser Mode Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move browser tabs out of the right-side editor pane (`Workbench`) into a dedicated per-workspace full-window `BrowserWorkspace` mode filling 100% of the workspace area.

**Architecture:** Each workspace `Tab` stores its own `browserMode?: boolean` flag in `app/src/lib/tabs.ts`. Browser tab lifecycle, drag-to-reorder, sleeping-tab wake, and `PageView` rendering move from `Workbench.tsx` into a focused `BrowserWorkspace.tsx` component mounted alongside `Workbench` per workspace tab in `App.tsx`, with the inactive surface kept mounted via `hidden` so state survives toggling while `PageView` stops streaming immediately when hidden.

**Tech Stack:** React 19, TypeScript 7, Bun (`bun test src`), Vite, CSS (`app.css` / `channels.css`), Playwright E2E.

**Spec:** `docs/2026-12-14-full-window-browser-mode-design.md`

## Global Constraints

- Work strictly inside the isolated worktree `/Users/mbeato/blimp/.worktrees/browser-mode` on branch `feat/full-window-browser-mode`.
- Zero server (`blimpd`) API or protocol changes.
- Home (`i === 0`, `dir === null`) has no workspace directory and never enters `browserMode`.
- Never include `Co-Authored-By: Claude` or AI attribution in git commits.
- Keep `bun test src` and `bun run build` (`tsc --noEmit && vite build`) green after every task.

---

### Task 1: Layout state (`tabs.ts`), shortcut (`commands.ts`), and menu (`menu.ts`)

**Files:**
- Modify: `app/src/lib/tabs.ts`
- Modify: `app/src/lib/tabs.test.ts`
- Modify: `app/src/lib/commands.ts`
- Modify: `app/src/lib/commands.test.ts`
- Modify: `app/src/lib/menu.test.ts`

**Interfaces:**
- Produces:
  - `Tab.browserMode?: boolean` in `app/src/lib/tabs.ts`
  - `Show = { files: boolean; editor: boolean; term: boolean; sessions: boolean; desk: boolean }` (removes `browsers`)
  - `setBrowserMode(l: Layout, i: number, open: boolean): Layout` in `app/src/lib/tabs.ts`
  - `COMMANDS` entry `{ id: "toggle-browsers", title: "Browser", menu: "View", key: { key: "b", shift: true, code: "KeyB" } }`

- [ ] **Step 1: Add failing unit tests for `browserMode` and `⇧⌘B`**
  - In `app/src/lib/tabs.test.ts`:
    - Update `Show` expectations to remove `browsers` (and add a test verifying legacy JSON containing `show.browsers` still decodes cleanly without failing).
    - Add `describe("setBrowserMode", ...)`:
      - Toggles `browserMode: true` and clears it back to `undefined` on a workspace tab (`i > 0`).
      - Is a no-op on Home (`i === 0`) and out-of-bounds indices.
      - Round-trips `browserMode` through `encodeLayout`/`decodeLayout`, and strips `browserMode` if accidentally present on Home in stored JSON.
      - Verifies `openTab` (with `session` or `channelId`), `selectChannel`, and `openThread` clear `browserMode` on that tab.
  - In `app/src/lib/commands.test.ts`:
    - Add `"toggle-browsers": "⇧⌘B"` to the existing shortcuts table, and assert `commandForKey(ev("B", { shift: true, code: "KeyB" })) === "toggle-browsers"`.
  - In `app/src/lib/menu.test.ts`:
    - Update View menu outline expectation `"Browser Tabs"` → `"Browser"` and assert `byId(spec, "toggle-browsers").key === "Cmd+Shift+KeyB"`.

- [ ] **Step 2: Run tests to verify they fail**
  - Run: `bun --cwd /Users/mbeato/blimp/.worktrees/browser-mode/app test src/lib/tabs.test.ts src/lib/commands.test.ts src/lib/menu.test.ts`
  - Expected: FAIL on missing `setBrowserMode`, old `Show.browsers`, and `"Browser Tabs"`.

- [ ] **Step 3: Implement minimal changes in `tabs.ts` and `commands.ts`**
  - In `app/src/lib/tabs.ts`:
    - Add `browserMode?: boolean` to `Tab`.
    - Remove `browsers` from `Show` and `SHOW_ALL`.
    - Export `setBrowserMode(l: Layout, i: number, open: boolean): Layout`:
      ```ts
      export function setBrowserMode(l: Layout, i: number, open: boolean): Layout {
        const cur = l.tabs[i];
        if (!cur || cur.dir === null) return l;
        if (!!cur.browserMode === open) return l;
        return {
          ...l,
          tabs: l.tabs.map((t, j) => {
            if (j !== i) return t;
            if (open) return { ...t, browserMode: true };
            const { browserMode: _, ...rest } = t;
            return rest;
          }),
        };
      }
      ```
    - In `openTab`: when `session` or (`dir !== null && opts?.channelId !== undefined`) is provided, strip `browserMode` from `tabs[i]`.
    - In `selectChannel` and `openThread`: strip `browserMode` from the updated tab (and note in `selectChannel`, if `cur.browserMode` is true even when `cur.channelId === channelId && !cur.activeThread`, still exit `browserMode` instead of returning `l` early).
    - In `decodeLayout`: parse `const browserMode = t.dir !== null && t.browserMode === true;` and include `...(browserMode && { browserMode: true })`; omit `browsers` from `show`.
  - In `app/src/lib/commands.ts`:
    - Update `toggle-browsers` to `{ id: "toggle-browsers", title: "Browser", menu: "View", key: { key: "b", shift: true, code: "KeyB" } }`.

- [ ] **Step 4: Run tests to verify they pass**
  - Run: `bun --cwd /Users/mbeato/blimp/.worktrees/browser-mode/app test src/lib/tabs.test.ts src/lib/commands.test.ts src/lib/menu.test.ts`
  - Expected: PASS.

---

### Task 2: Build `BrowserWorkspace` component & clean `PageView` viewport measurement

**Files:**
- Create: `app/src/components/BrowserWorkspace.tsx`
- Create: `app/src/components/BrowserWorkspace.test.ts`
- Modify: `app/src/components/PageView.tsx`

**Interfaces:**
- Consumes: `BrowserTab` (`lib/api`), `HOME`, `hostOf`, `serverTabTarget` (`lib/browser`), `Action` (`lib/commands`), `errorText`, `ServerLink` (`lib/connection`), `byOrder`, `moved`, `replaced`, `startReorder` (`lib/reorder`), `PageView` (`components/PageView`), `PaneActions` (`components/TerminalPane`), `PageOpener` (exported from `BrowserWorkspace.tsx` and re-exported if needed).
- Produces:
  ```ts
  export type PageOpener = (p?: Pick<Port, "port" | "host"> | string) => void;
  export function BrowserWorkspace(props: {
    link: ServerLink;
    root: string;
    workspaceName: string;
    front: boolean;
    open: boolean;
    pageOrder?: string[];
    onPageOrder: (ids: string[]) => void;
    onOpen: () => void;
    onClose: () => void;
    pages: { current: PageOpener };
    commands: { current: Record<string, Action> };
    onCommands: () => void;
    pane: { current: PaneActions };
    onNotice: (text: string) => void;
  }): ReactElement;
  ```

- [ ] **Step 1: Create `app/src/components/BrowserWorkspace.tsx`**
  - Implement all browser tab management cleanly extracted from `Workbench.tsx`:
    - `opening` (`Set<string>`), `gone` (`Set<string>`), `waking` (`Set<string>`), `wakeErrors` (`Map<string, string>`), `creating` (ref counter incremented synchronously in `openTab`, decremented in `.finally()` + `rerender()`).
    - `active` state (`string | null`): defaults to first tab when `pages.size > 0` and no active tab is set (or when the active tab disappears); preserved across `open: true -> false -> true`.
    - `openTab(url)`: increments `creating.current`, calls `props.onOpen()`, calls `api.openBrowserTab(root, url)`. On success adds `tab:${id}` to `opening` and sets `active`; on failure calls `props.onNotice(...)`; in `.finally()` decrements `creating.current` and triggers `rerender()`.
    - `openPage(p?)`: calls `props.onOpen()`; handles `undefined` (`HOME`), string URL, or `{ port, host }` (reuses existing tab on that port if present, else opens `http://localhost:<port>/`).
    - `closePage(key)`: optimistically adds `key` to `gone`, calls `api.closeBrowserTab(tab.id)` (reverting `gone` + `onNotice` on error), moves `active` to adjacent tab, and if `rest.length === 0`, calls `props.onClose()`.
    - `wakePage(key)`: wakes sleeping tab, replaces id in `pageOrder`, tracks `waking` & `wakeErrors`.
    - **Auto-exit effect:** when `props.open && link.status === "connected" && pages.size === 0 && creating.current === 0 && opening.size === 0 && waking.size === 0`, calls `props.onClose()`.
    - **Commands ref (`props.commands.current`):** registers `"close-tab": { run: () => activeKey && closePage(activeKey), enabled: props.open && !!activeKey }`, notifying `props.onCommands()` when `props.open` or `activeKey` changes.
    - **Send to session wrapper:** passes `onSend={async (to, text) => { props.onClose(); await props.pane.current.send(to, text); }}` to `PageView`.
    - **Render structure:**
      - `<div className="browser-ws" hidden={!props.front || !props.open}>`
        - `<div className="browser-ws-bar">`
          - `<button type="button" className="browser-ws-back" title="Back to workspace (⇧⌘B)" onClick={props.onClose}>← {props.workspaceName}</button>`
          - `<div className="ftabs browser-tabs" role="tablist" ref={strip}>` with `.tab.page-tab` items (globe icon, `openedBy` mark, `.tab-title`, `.tab-close`, drag reorder, middle-click close) and `.icon-button.small.ftabs-new` `+` button (`aria-label="New browser tab"`).
        - `<div className="browser-ws-body">`
          - Maps `[...pages]` to `<div key={key} className="viewer" hidden={key !== activeKey}><PageView ... shown={props.front && props.open && key === activeKey} ... /></div>`.
          - While `pages.size === 0` (e.g. first tab creating or offline reconnect), renders a clean `<div className="empty">Opening browser…</div>` (or `"Offline"` if offline).

- [ ] **Step 2: Simplify `PageView.tsx` viewport sizing**
  - In `app/src/components/PageView.tsx`:
    - Update `measureSize()` to measure `area.current.getBoundingClientRect()` directly (`width: Math.round(r.width), height: Math.round(r.height), scale: window.devicePixelRatio || 1`), removing the `.wb-right` closest lookup.
    - In the `ResizeObserver` effect, remove the `.wb-right` observation.

- [ ] **Step 3: Write `app/src/components/BrowserWorkspace.test.ts`**
  - Test SSR rendering:
    - Hidden when `!front` or `!open`; visible when `front && open`.
    - Renders Back-to-Workspace button with workspace name, tab strip filtered strictly to `t.folder === root` in `pageOrder`, sleeping class `.asleep`, `openedBy` dot, `+` button, and `PageView` containers with only the active tab unhidden.
    - Exposes `close-tab` command enabled when `open` and a tab exists, disabled when `!open` or empty.
    - `pages.current` opens a new tab / focuses an existing port tab and invokes `onOpen`.

- [ ] **Step 4: Run tests to verify Task 2 passes**
  - Run: `bun --cwd /Users/mbeato/blimp/.worktrees/browser-mode/app test src/components/BrowserWorkspace.test.ts`
  - Expected: PASS.

---

### Task 3: Remove browser tab ownership from `Workbench.tsx`

**Files:**
- Modify: `app/src/components/Workbench.tsx`
- Modify: `app/src/components/Workbench.test.ts`

**Interfaces:**
- Removes from `Workbench` props: `showBrowsers`, `onShowBrowsers`, `pageOrder`, `onPageOrder`, `pages`.
- `Workbench` strictly manages files, Monaco editor, galleries, visuals, and the project layout (`sidebar`, `center`, `terminal`).

- [ ] **Step 1: Clean up `Workbench.tsx`**
  - Remove imports only used by browser tabs (`BrowserTab`, `Port`, `HOME`, `hostOf`, `serverTabTarget`, `byOrder`, `moved`, `replaced`, `startReorder`, `PageView`, `pageIcon`, `PageOpener`).
  - Remove props `showBrowsers`, `onShowBrowsers`, `pageOrder`, `onPageOrder`, `pages`.
  - Remove browser tab state/handlers/effects (`opening`, `gone`, `pages`, `openTab`, `openPage`, `closePage`, `waking`, `wakeErrors`, `wakePage`, `lastPage`, `shownPages`, and the two browser `useEffect`s).
  - Simplify `closeTab`, `tabCount`, `closeGallery`, `closeVisual`, `.ftabs` rendering (remove `shownPages` tabs, `.ftabs-new` `+` button, `"New browser tab"` empty-state button, and `PageView` viewers).

- [ ] **Step 2: Update `Workbench.test.ts`**
  - Remove `showBrowsers`, `onShowBrowsers`, `onPageOrder`, `pages` from `baseProps`.
  - Add/update test verifying that even if `link.browserTabs` has tabs for `root`, `Workbench` does NOT render `.page-tab` or `PageView` inside `.wb-right-panel`.

- [ ] **Step 3: Run `Workbench.test.ts`**
  - Run: `bun --cwd /Users/mbeato/blimp/.worktrees/browser-mode/app test src/components/Workbench.test.ts`
  - Expected: PASS.

---

### Task 4: Wire full-window Browser mode, commands, globe badge, and CSS into `App.tsx`

**Files:**
- Modify: `app/src/App.tsx`
- Modify: `app/src/App.test.ts`
- Modify: `app/src/styles/app.css`
- Modify: `app/src/styles/channels.css`

**Interfaces:**
- Consumes: `setBrowserMode` (`lib/tabs`), `BrowserWorkspace`, `PageOpener` (`components/BrowserWorkspace`).
- Updates exported helpers in `App.tsx`:
  - `viewingForFrontTab`: returns `[]` when `front?.browserMode` is true.
  - `viewingChannelsForFrontTab`: returns `[]` when `front?.browserMode` is true.

- [ ] **Step 1: Add failing tests in `App.test.ts`**
  - Assert `viewingForFrontTab` returns `[]` for a workspace tab with `browserMode: true` (even when `activeThread` is live or a channel coordinator is running).
  - Assert `viewingChannelsForFrontTab` returns `[]` when `front.browserMode` is true.

- [ ] **Step 2: Wire `BrowserWorkspace` and interactions in `App.tsx`**
  - Import `BrowserWorkspace, type PageOpener` from `./components/BrowserWorkspace` and `setBrowserMode` from `./lib/tabs`.
  - Add `browserCommands = useRef(new Map<string, { current: Record<string, Action> }>()).current`.
  - Update `viewingForFrontTab` and `viewingChannelsForFrontTab` to return `[]` when `front?.browserMode` is true.
  - Update `toggle(k: keyof Show)` to remove the `k === "browsers"` branch.
  - Add helpers:
    - `setTabBrowserMode = (key: string, open: boolean)` (updates the tab matching `tabKey(t) === key` via `setBrowserMode`).
    - `toggleFrontBrowser()`: if `!front || front.dir === null || !frontKey` return; if `front.browserMode` → `setBrowserMode(l, l.active, false)`; else if `frontPages` → `setBrowserMode(l, l.active, true)`; else `newBrowserTab()`.
  - Update `actionFor.current`:
    - `"new-claude"` and `"new-shell"`: exit `browserMode` on `layout.active` before calling `frontActions.current.*`.
    - `"toggle-view"`: `enabled: !front?.browserMode && !!frontActions?.current.canToggleView()`.
    - `"back-to-channel"`: `enabled: !front?.browserMode && !!front?.activeThread`.
    - `"toggle-browsers"`: `{ run: () => toggleFrontBrowser(), enabled: !!frontKey, checked: !!front?.browserMode }`.
    - Fallback to `wbCommands` / `browserCommands`:
      - When `front?.browserMode`:
        - `"close-tab"` → `browserCommands.get(frontKey)?.current["close-tab"]`.
        - `"save"` → `{ run: () => {}, enabled: false }`.
        - `"quick-open"` → wraps `wbCommands.get(frontKey)?.current["quick-open"]` to first exit `browserMode` on `layout.active`, then open `QuickOpen`.
      - When `!front?.browserMode`: delegates to `wbCommands.get(frontKey)?.current[id]`.
  - Update `select(i)` (left rail click):
    - If `i === l.active && l.tabs[i]?.browserMode`, return `setBrowserMode(l, i, false)`.
  - Update `openAssistantPath`:
    - Before calling `openers.get(...)?.current(p, line, col)`, also clear `browserMode` on `matchIdx` via `setBrowserMode(selectWorkspaceAt(l, matchIdx), matchIdx, false)`.
  - Update workspace tab rendering (`i > 0`):
    - `const browserMode = !!t.browserMode;`
    - `const tabPageCount = l.browserTabs.filter((b) => b.folder === r).length;`
    - Update globe button in `compactWorkbenchToggles`:
      - Label: `tabPageCount === 0 ? "New browser tab (⌘T)" : `Open Browser — ${tabPageCount} ${tabPageCount === 1 ? "tab" : "tabs"} (⇧⌘B)``
      - `className={"icon-button small globe-btn" + (tabPageCount > 0 ? " has-pages" : "")}`
      - Renders `<span className="globe-badge" aria-hidden>{tabPageCount}</span>` when `tabPageCount > 0`.
      - `onClick`: if `tabPageCount > 0` → `setTabBrowserMode(tabKey(t), true)`; else `pageOpeners.get(key)?.current()`.
    - Render `<Fragment key={key}>` containing:
      - `<Workbench ... front={isFront && !browserMode} ... />` (without removed browser props)
      - `<BrowserWorkspace ... link={l} root={r} workspaceName={r === l.home ? "~" : baseName(r) || r} front={isFront} open={browserMode} pageOrder={t.pageOrder} onPageOrder={...} onOpen={() => setTabBrowserMode(tabKey(t), true)} onClose={() => setTabBrowserMode(tabKey(t), false)} pages={refFor(pageOpeners, key, () => {})} commands={refFor(browserCommands, key, {})} onCommands={() => menuSoon(false)} pane={refFor(actions, key, noActions)} onNotice={setNotice} />`

- [ ] **Step 3: Style `.browser-ws`, `.browser-ws-bar`, `.browser-ws-back`, `.browser-tabs`, and `.globe-badge`**
  - In `app/src/styles/app.css` (and `app/src/styles/channels.css` if needed for `.globe-btn` inside `.layout-toggles`):
    - Full-flex column `.browser-ws` with `[hidden] { display: none; }`.
    - Clean `.browser-ws-bar` matching existing header chrome (`border-bottom`, surface background, flex row).
    - `.browser-ws-back` button with crisp hover/focus states.
    - `.browser-ws-body` flex-1 container so `.viewer` and `.page-view` fill 100% of remaining height/width.
    - Subtle `.globe-btn` + `.globe-badge` count pill that sits cleanly on the top-bar globe icon.

- [ ] **Step 4: Run unit tests and production build**
  - Run: `bun --cwd /Users/mbeato/blimp/.worktrees/browser-mode/app test src`
  - Run: `bun --cwd /Users/mbeato/blimp/.worktrees/browser-mode/app run build`
  - Expected: All unit tests pass, TypeScript and Vite build succeed with 0 errors.

---

### Task 5: Update Playwright E2E `app/e2e/browser.spec.ts` and final verification

**Files:**
- Modify: `app/e2e/browser.spec.ts`

- [ ] **Step 1: Update `app/e2e/browser.spec.ts` for full-window Browser mode**
  - Replace `.ftabs` / `frontTab(page)` editor-pane selectors with `.browser-ws:not([hidden])` selectors.
  - Update the viewport test (replacing the old "terminal covers browser tab" test) to verify that the browser canvas fills the full workspace area (width and height down to the status bar, with no `.wb-right` or terminal splitter visible).
  - Update the globe toggle test:
    - Clicking globe opens full-window Browser mode and streams (`live === 1`).
    - Clicking `← <workspace>` (and `⇧⌘B`) returns to workspace mode, hides `.browser-ws`, shows the globe count badge (`1`), and closes the WebSocket (`live === 0`) while keeping the tab alive on the server.
    - Re-clicking globe brings `.browser-ws` back live (`live === 1`).
    - Document visibility change pauses/resumes streaming.
    - `⌘T` from workspace mode enters Browser mode with a new tab.
    - `⌘W` closes the active browser tab; closing the last tab returns to workspace mode.
  - Keep Retina scaling, live clicks/typing/reload, Send to session (now verifying it also exits Browser mode back to the session!), copy/cut, drag reorder + reload persistence, and sleeping tab wake tests.

- [ ] **Step 2: Run full unit test suite & build**
  - Run: `bun --cwd /Users/mbeato/blimp/.worktrees/browser-mode/app test src`
  - Run: `bun --cwd /Users/mbeato/blimp/.worktrees/browser-mode/app run build`
  - Run: `git -C /Users/mbeato/blimp/.worktrees/browser-mode diff --stat` and inspect full diff.
