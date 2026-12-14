# Nested Active Sessions Under Channels Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove the right-side Active Sessions rail on Mac and right-side Active Sessions drawer on iPhone, and render live workspace sessions nested directly underneath their parent `#channel` inside the left channel list on both platforms.

**Architecture:** Shared pure TypeScript (`app/src/lib/channels.ts`) and Swift (`ios/BlimpKit/Sources/BlimpKit/Channels.swift`) helpers group live workspace sessions by channel with identical sorting (waiting pinned oldest-first, non-waiting newest-created-first) and split channel-own unread/waiting from rolled-up child badges. Mac (`ChannelSidebar.tsx` + `WorkspaceCenter.tsx` + `App.tsx`) and iPhone (`DrawerView.swift` + `HomeView.swift`) consume these helpers, remove `ActiveSessionsDock` and `ActiveSessionsDrawerView`, and keep all session mutations routed through one existing confirmation/API path per platform. No server (`blimpd`) changes are needed.

**Tech Stack:** TypeScript, React 19, Vite, Bun test, Playwright E2E, Swift 6 / SwiftUI (`BlimpKit` + `Blimp` + `BlimpUITests`).

**Spec:** `docs/superpowers/specs/2026-12-14-nested-channel-sessions-design.md`

## Global Constraints

- Zero backend (`src/`) changes; reuse existing session, channel, binding, pin, and archive endpoints.
- Live sessions nested under each channel exclude coordinators and Assistant (`workspaceSessions(...)`).
- Ordering within each channel: (1) `state === "waiting"` sorted ascending by last activity (`updatedAt` / `activity`), tie-broken by `name`; (2) all other live sessions sorted descending by creation time (`created`), tie-broken by `name`.
- Row density: single line (`status dot + title`) by default; muted second line **only** when `state === "waiting"` showing first non-empty of `waitingFor`, `prompt?.summary`, or `"Waiting for answer"`.
- Collapse state: expanded by default; store only explicitly collapsed channel keys locally (`localStorage` `"blimp.collapsedChannels"` on Mac; `@AppStorage("drawerCollapsedChannels")` on iPhone).
- Smart parent badges: when a channel is expanded with ≥1 live session, show only channel-own badges (`channelWaiting`, `channelUnread` / `botAlert`) on the `#channel` row; when collapsed (or 0 live sessions), show rolled-up `waiting`, `unread` / `botAlert`, and `activeCount`.
- Selection highlight: viewing a channel feed highlights `#channel`; viewing a live session highlights that nested session row (not `#channel`), unless its parent channel is collapsed, in which case the collapsed `#channel` row takes the active highlight.
- Never add `Co-Authored-By` or AI attribution in commits; never `git add -A`.

---

### Task 1: Mac Channel-Sessions Grouping, Waiting Summary, Smart Badges & Layout Cleanup

**Files:**
- Modify: `app/src/lib/channels.ts`
- Modify: `app/src/lib/channels.test.ts`
- Modify: `app/src/lib/tabs.ts`
- Modify: `app/src/lib/tabs.test.ts`

**Interfaces:**
- Produces in `app/src/lib/channels.ts`:
  - `export type ChannelLiveSession = { session: Session; channelId: string; pinned: boolean; title: string; createdAt: number; updatedAt: number };`
  - `export function liveSessionsByChannel(sessions: Session[], state: ChannelsState | null, workspaceDir: string): Map<string, ChannelLiveSession[]>`
  - `export function waitingSummary(s: Pick<Session, "waitingFor" | "prompt">): string`
  - `export type ChannelBadges = { waiting: boolean; unread: boolean; channelWaiting: boolean; channelUnread: boolean; activeCount: number; pinnedCount: number; botAlert?: boolean };`
- Updates in `app/src/lib/tabs.ts`:
  - `Show` drops `desk: boolean` (becomes `{ files: boolean; editor: boolean; term: boolean; sessions: boolean }`); `newLayout` omits `desk`; `readLayout` silently ignores legacy `s.desk`.

- [ ] **Step 1: Write failing unit tests in `app/src/lib/channels.test.ts` and `app/src/lib/tabs.test.ts`**

Add tests to `app/src/lib/channels.test.ts`:
```ts
describe("liveSessionsByChannel and waitingSummary", () => {
  test("groups live workspace sessions by channel, excludes coordinators/assistant, pins waiting oldest-first, and sorts others newest-created-first", () => {
    const dir = "/home/max/proj";
    const state: ChannelsState = {
      workspaces: {
        [dir]: {
          channels: [{ id: "ch_api", name: "api", createdAt: 100 }],
          order: ["ch_api"],
        },
      },
      bindings: {
        "sid-wait-old": { channelId: "general", pinned: true },
        "sid-api": { channelId: "ch_api", pinned: false },
        "sid-deleted": { channelId: "ch_gone", pinned: false },
      },
    };
    const sessions: Session[] = [
      mkSession({ name: "done-old", dir, created: 100, updatedAt: 9000, state: "done" }),
      mkSession({ name: "work-new", dir, created: 300, updatedAt: 1000, state: "working" }),
      mkSession({ name: "unread-mid", dir, created: 200, updatedAt: 8000, state: "done", unread: true }),
      mkSession({ name: "wait-new", dir, created: 400, updatedAt: 5000, state: "waiting", waitingFor: "Approve bash?" }),
      mkSession({ name: "wait-old", dir, sessionId: "sid-wait-old", created: 50, updatedAt: 2000, state: "waiting" }),
      mkSession({ name: "api-live", dir, sessionId: "sid-api", created: 150, state: "working" }),
      mkSession({ name: "fallback-live", dir, sessionId: "sid-deleted", created: 120, state: "done" }),
      mkSession({ name: "coord", dir, created: 500, coordinator: { workspace: dir, channelId: "general" } }),
      mkSession({ name: "assistant", dir, created: 600, assistant: true }),
      mkSession({ name: "other-ws", dir: "/home/max/other", created: 700 }),
    ];

    const grouped = liveSessionsByChannel(sessions, state, dir);
    expect((grouped.get("general") ?? []).map((x) => x.session.name)).toEqual([
      "wait-old",
      "wait-new",
      "work-new",
      "unread-mid",
      "fallback-live",
      "done-old",
    ]);
    expect(grouped.get("general")?.[0]?.pinned).toBe(true);
    expect((grouped.get("ch_api") ?? []).map((x) => x.session.name)).toEqual(["api-live"]);
    expect(grouped.has("ch_gone")).toBe(false);
  });

  test("waitingSummary prefers waitingFor, then prompt.summary, then fallback text", () => {
    expect(waitingSummary({ waitingFor: "Run git push?", prompt: { kind: "permission", summary: "Bash" } as any })).toBe("Run git push?");
    expect(waitingSummary({ waitingFor: "   ", prompt: { kind: "question", summary: "Pick an option" } as any })).toBe("Pick an option");
    expect(waitingSummary({})).toBe("Waiting for answer");
  });
});

describe("channelBadges channel-own vs rolled-up flags", () => {
  test("keeps channelWaiting/channelUnread false when only live sessions are waiting or unread, and true for coordinator/bot/archived", () => {
    const dir = "/home/max/proj";
    const liveOnly = channelBadges(
      "general",
      [
        mkSession({ name: "s1", dir, state: "waiting", unread: true }),
      ],
      [],
      null,
      dir,
      [],
    );
    expect(liveOnly).toMatchObject({
      waiting: true,
      unread: true,
      channelWaiting: false,
      channelUnread: false,
      activeCount: 1,
    });

    const coordWait = channelBadges(
      "general",
      [
        mkSession({ name: "c1", dir, state: "waiting", unread: true, coordinator: { workspace: dir, channelId: "general" } }),
      ],
      [],
      null,
      dir,
      [],
    );
    expect(coordWait).toMatchObject({
      waiting: true,
      unread: true,
      channelWaiting: true,
      channelUnread: true,
      activeCount: 0,
    });

    const botAlertOnly = channelBadges(
      "general",
      [],
      [],
      null,
      dir,
      [{ id: "bp1", workspace: dir, channelId: "general", scheduleId: "j1", jobName: "Nightly", status: "error", summary: "Failed", startedAt: 1000, unread: true }],
    );
    expect(botAlertOnly).toMatchObject({
      waiting: false,
      unread: true,
      channelWaiting: false,
      channelUnread: true,
      botAlert: true,
    });
  });
});
```

Update `app/src/lib/tabs.test.ts`:
- Update `"missing show.desk defaults to true and legacy show.browsers is ignored"` to `"legacy show.desk and show.browsers are ignored"` asserting `readLayout(...)?.show` equals `{ files: true, editor: true, term: true, sessions: true }` and `newLayout("s1").show` has no `desk` key.

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test --cwd app src/lib/channels.test.ts src/lib/tabs.test.ts`
Expected: FAIL because `liveSessionsByChannel`, `waitingSummary`, `channelWaiting`/`channelUnread`, and removed `show.desk` do not exist yet.

- [ ] **Step 3: Implement in `app/src/lib/channels.ts` and `app/src/lib/tabs.ts`**

In `app/src/lib/channels.ts`:
1. Update `ChannelBadges` to include `channelWaiting: boolean; channelUnread: boolean;`.
2. Add `ChannelLiveSession`, `liveSessionsByChannel`, and `waitingSummary`:
```ts
export type ChannelLiveSession = {
  session: Session;
  channelId: string;
  pinned: boolean;
  title: string;
  createdAt: number;
  updatedAt: number;
};

export function liveSessionsByChannel(
  sessions: Session[],
  state: ChannelsState | null,
  workspaceDir: string,
): Map<string, ChannelLiveSession[]> {
  const byChannel = new Map<string, ChannelLiveSession[]>();
  for (const s of workspaceSessions(sessions, workspaceDir)) {
    const channelId = sessionChannelId(s, state, workspaceDir);
    const entry: ChannelLiveSession = {
      session: s,
      channelId,
      pinned: sessionPinned(s, state, workspaceDir),
      title: sessionTitle(s),
      createdAt: s.created * 1000,
      updatedAt: lastActivity(s),
    };
    const list = byChannel.get(channelId);
    if (list) list.push(entry);
    else byChannel.set(channelId, [entry]);
  }
  for (const list of byChannel.values()) {
    list.sort((a, b) => {
      const aw = a.session.state === "waiting";
      const bw = b.session.state === "waiting";
      if (aw !== bw) return aw ? -1 : 1;
      if (aw) return a.updatedAt - b.updatedAt || a.session.name.localeCompare(b.session.name);
      return b.createdAt - a.createdAt || a.session.name.localeCompare(b.session.name);
    });
  }
  return byChannel;
}

export function waitingSummary(s: Pick<Session, "waitingFor" | "prompt">): string {
  const wf = s.waitingFor?.trim();
  if (wf) return wf;
  const ps = s.prompt?.summary?.trim();
  if (ps) return ps;
  return "Waiting for answer";
}
```
3. In `channelBadges(...)`, track `channelWaiting` and `channelUnread` alongside `waiting` and `unread`:
   - Archived unread (non-bot-owned or pinned): sets `unread = true` and `channelUnread = true`.
   - Coordinator waiting: sets `waiting = true` and `channelWaiting = true`.
   - Coordinator unread: sets `unread = true` and `channelUnread = true`.
   - Unread attention/error bot post: sets `unread = true`, `channelUnread = true`, and `botAlert = true`.
   - Live session waiting/unread: sets only `waiting` / `unread` (NOT `channelWaiting` / `channelUnread`).
   - Return `{ waiting, unread, channelWaiting, channelUnread, activeCount, pinnedCount, ...(botAlert ? { botAlert: true } : {}) }`.

In `app/src/lib/tabs.ts`:
- Remove `desk: boolean` from `Show`, `newLayout`, and `readLayout`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test --cwd app src/lib/channels.test.ts src/lib/tabs.test.ts`
Expected: PASS (0 failures).

- [ ] **Step 5: Commit**

```bash
git add app/src/lib/channels.ts app/src/lib/channels.test.ts app/src/lib/tabs.ts app/src/lib/tabs.test.ts
git commit -m "feat(app): add per-channel live session grouping, waiting summary, and smart badges"
```

---

### Task 2: Mac Nested Channel Sidebar, Right-Rail Removal & Action Wiring

**Files:**
- Delete: `app/src/components/ActiveSessionsDock.tsx`
- Delete: `app/src/components/ActiveSessionsDock.test.ts`
- Modify: `app/src/components/TerminalPane.tsx` (extend `PaneActions` & `noActions`)
- Modify: `app/src/components/WorkspaceCenter.tsx` (remove `ActiveSessionsDock` & `showDesk`; wire `archiveSession`, `newSessionInChannel`, `togglePinSession`, `moveSessionToChannel` into `props.actions.current`)
- Modify: `app/src/components/WorkspaceCenter.test.ts` (update dock assertions to confirm no `.desk-dock` and test new `PaneActions` callbacks)
- Modify: `app/src/components/ChannelSidebar.tsx` (render `.ch-group` + collapse chevron + smart badges + hover `+` + nested `.ch-threads` / `.ch-thread-row` + waiting summary + hover `×` + session context menu + `localStorage` collapsed persistence + keyboard navigation)
- Create: `app/src/components/ChannelSidebar.test.ts` (unit/SSR tests covering nested sessions, collapse rollup, active highlight, waiting second line, and keyboard/actions)
- Modify: `app/src/components/Workbench.tsx` (remove dead `.desk-dock` width query around line 1440)
- Modify: `app/src/App.tsx` (remove `<LayoutToggle label="Desk" />` and `showDesk`; pass `activeThread`, `onOpenThread`, `onNewSessionInChannel`, `onArchiveSession`, `onTogglePinSession`, `onMoveSessionToChannel` into `ChannelSidebar`)
- Modify: `app/src/styles/channels.css` (remove `.desk-*` rules; widen `.ch-sidebar` to `232px`; add `.ch-group`, `.ch-chevron`, `.ch-add-btn`, `.ch-threads`, `.ch-thread-row`, `.ch-thread-main`, `.ch-thread-title`, `.ch-thread-wait`, `.ch-thread-x` styles matching existing theme tokens)

**Interfaces:**
- Consumes from Task 1: `liveSessionsByChannel`, `waitingSummary`, `ChannelLiveSession`, `ChannelBadges` (`channelWaiting`, `channelUnread`), updated `Show` without `desk`.
- Produces in `app/src/components/TerminalPane.tsx`:
  - `PaneActions` adds:
    - `archiveSession: (session: Session) => void;`
    - `newSessionInChannel: (channelId: string) => void;`
    - `togglePinSession: (session: Session) => void;`
    - `moveSessionToChannel: (session: Session, channelId: string) => void;`
- Produces in `app/src/components/ChannelSidebar.tsx`:
  - Workspace-mode props add:
    - `activeThread?: ThreadRef;`
    - `onOpenThread: (ref: ThreadRef, channelId: string) => void;`
    - `onNewSessionInChannel: (channelId: string) => void;`
    - `onArchiveSession: (session: Session) => void;`
    - `onTogglePinSession: (session: Session) => void;`
    - `onMoveSessionToChannel: (session: Session, channelId: string) => void;`
  - DOM attributes relied upon by Task 3 E2E tests:
    - Channel wrapper: `.ch-group` (custom channels carry `data-custom-channel="true"`)
    - Channel row: `.ch-row[data-channel-id="${ch.id}"]` with `.ch-chevron` toggle button (`aria-expanded`, `aria-label="Collapse/Expand #${ch.name}"`) when channel has live sessions, `.ch-add-btn` (`aria-label="New session in #${ch.name}"`)
    - Nested session list: `.ch-threads`
    - Nested session row: `.ch-thread-row[data-channel-session="${s.name}"]` with classes `active`, `waiting`, `unread`
    - Clickable main button inside session row: `.ch-thread-main`, title `.ch-thread-title`, waiting detail `.ch-thread-wait` (only when `s.state === "waiting"`), archive button `.ch-thread-x` (`aria-label="Archive ${title}"`)

- [ ] **Step 1: Write failing unit tests in `app/src/components/ChannelSidebar.test.ts` and update `app/src/components/WorkspaceCenter.test.ts`**

Create `app/src/components/ChannelSidebar.test.ts` testing via `renderToStaticMarkup` (matching `WorkspaceCenter.test.ts` conventions):
- Renders nested `.ch-thread-row[data-channel-session="..."]` underneath each channel (general + custom channel).
- Active highlight:
  - When `activeThread` is absent, `#general` `.ch-row` has `active`.
  - When `activeThread = { kind: "live", name: "s1" }` and `#general` is expanded, `.ch-thread-row[data-channel-session="s1"]` has `active` and `#general` `.ch-row` does NOT have `active`.
  - When `#general` is collapsed in `blimp.collapsedChannels` while viewing `s1`, `.ch-threads` is omitted and `#general` `.ch-row` has `active` plus rolled-up waiting/unread/count badges.
- Waiting second line:
  - Renders `.ch-thread-wait` with `waitingSummary(s)` ONLY when `s.state === "waiting"`, and omits `.ch-thread-wait` for working, unread, and done sessions.
- Smart parent badges:
  - When expanded with a waiting + unread live session (and no coordinator/bot alert), `#general` `.ch-row` does NOT render `.ch-badges`.
  - When expanded with an unread bot alert, `#general` `.ch-row` DOES render `.ch-badges` with `.unread-dot`.
  - When collapsed with live sessions, `#general` `.ch-row` renders `.ch-badges` with `.ch-state-dot.waiting`, `.unread-dot`, and `.ch-badge-count`.

Update `app/src/components/WorkspaceCenter.test.ts`:
- Replace the `.desk-dock` assertions with asserting `WorkspaceCenter` renders NO `.desk-dock` in channel, archived thread, or live thread views, and that `actions.current.newSessionInChannel` / `archiveSession` / `togglePinSession` / `moveSessionToChannel` are populated.

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test --cwd app src/components/ChannelSidebar.test.ts src/components/WorkspaceCenter.test.ts`
Expected: FAIL because `ChannelSidebar` doesn't render `.ch-thread-row` yet and `WorkspaceCenter` still renders `.desk-dock`.

- [ ] **Step 3: Implement Mac changes and delete `ActiveSessionsDock`**

1. Delete `app/src/components/ActiveSessionsDock.tsx` and `app/src/components/ActiveSessionsDock.test.ts`.
2. In `app/src/components/TerminalPane.tsx`: add `archiveSession`, `newSessionInChannel`, `togglePinSession`, `moveSessionToChannel` to `PaneActions` and `noActions`.
3. In `app/src/components/WorkspaceCenter.tsx`:
   - Remove `ActiveSessionsDock` import, `showDesk` prop, and the `.ws-center-split` / `ActiveSessionsDock` JSX (render `{body}` directly inside `.ws-center-main` or cleanly without the split wrapper).
   - Wire the 4 new `props.actions.current` methods:
     - `archiveSession: (s) => requestArchive(s)`
     - `newSessionInChannel: (channelId) => { if (channelRef.current.id !== channelId) props.onSelectChannel(channelId); else if (activeThreadRef.current) props.onBackToChannel(); setFocusComposerTick((n) => n + 1); }`
     - `togglePinSession: (s) => { const chId = sessionChannelId(s, linkRef.current.channels, dirRef.current); const pinned = sessionPinned(s, linkRef.current.channels, dirRef.current); void handlePin({ key: s.sessionId || `name:${s.name}`, channelId: chId, sessionName: s.name }, !pinned); }`
     - `moveSessionToChannel: (s, targetChannelId) => { const chId = sessionChannelId(s, linkRef.current.channels, dirRef.current); void handleMove({ key: s.sessionId || `name:${s.name}`, channelId: chId, sessionName: s.name }, targetChannelId); }`
   - Verify `handlePin` / `handleMove` exist in `WorkspaceCenter.tsx` and accept `ThreadTarget` (inspect lines 400-500 when implementing; reuse them directly).
4. In `app/src/components/ChannelSidebar.tsx`:
   - Add collapsed-channel helper reading/writing `localStorage` key `"blimp.collapsedChannels"` (JSON string array of `${props.link.key}\n${props.dir}\n${channelId}`, safely catching `localStorage` errors in SSR/private mode).
   - Compute `liveByChannel = liveSessionsByChannel(liveSessions, props.link.channels, props.dir)`.
   - Render each channel in a `.ch-group` wrapper (with `data-custom-channel="true"` for custom channels so `startReorder` drags the channel + its nested threads together; ignore pointer-down originating inside `.ch-chevron` or `.ch-add-btn`).
   - Inside `.ch-row`:
     - Leading `.ch-chevron-slot`: if `chSessions.length > 0`, render `<button type="button" className={"ch-chevron" + (collapsed ? " collapsed" : "")} aria-expanded={!collapsed} aria-label={`${collapsed ? "Expand" : "Collapse"} #${ch.name}`} onClick={...}>` with chevron SVG; else `<span className="ch-chevron-spacer" aria-hidden />`.
     - `#` + `.ch-name`.
     - Smart badges: when `expanded && chSessions.length > 0`, check `badges.channelWaiting` and `badges.channelUnread`; otherwise check `badges.waiting`, `badges.unread`, and `badges.activeCount`.
     - Hover `+` button: `<button type="button" className="ch-add-btn" title={`New session in #${ch.name}`} aria-label={`New session in #${ch.name}`} disabled={!props.link.api} onClick={(e) => { e.stopPropagation(); props.onNewSessionInChannel(ch.id); }}><Icon name="plus" /></button>`.
     - Active highlight rule: `const hasActiveLive = !!activeLiveName && chSessions.some((x) => x.session.name === activeLiveName); const channelIsActive = ch.id === effectiveActiveId && (!activeLiveName || (collapsed && hasActiveLive));` (so viewing the channel feed OR viewing an archived thread highlights `#channel`, viewing a live thread highlights that thread when expanded, and highlights the collapsed `#channel` when collapsed).
   - When `!collapsed && chSessions.length > 0`, render `<div className="ch-threads">` with each item as:
     - `<div key={item.session.name} data-channel-session={item.session.name} className={"ch-thread-row" + (isThreadActive ? " active" : "") + (isWaiting ? " waiting" : "") + (isUnread ? " unread" : "")}>`
     - `<button type="button" role="option" data-sidebar-option="true" aria-selected={isThreadActive} className="ch-thread-main" onClick={() => props.onOpenThread({ kind: "live", name: item.session.name }, ch.id)} onContextMenu={...} onKeyDown={...}>`
       - `<span className="ch-thread-top"><LiveThreadMark session={item.session} /><span className="ch-thread-title" title={item.title}>{item.title}</span></span>`
       - `{isWaiting && <span className="ch-thread-wait" title={waitText}>{waitText}</span>}`
     - `<button type="button" className="ch-thread-x" title="Archive" aria-label={`Archive ${item.title}`} disabled={!props.link.api} onClick={() => props.onArchiveSession(item.session)}><Icon name="close" /></button>`
   - Add session context menu (`SessionMenu` state, rendered via portal just like `ChannelMenu`, closing on Escape / outside click) with:
     - Pin / Unpin (`props.onTogglePinSession(item.session)`)
     - Move to `#other` items when `orderedChannels.length > 1` (`props.onMoveSessionToChannel(item.session, dest.id)`)
     - Archive (`props.onArchiveSession(item.session)`)
   - Update `onListKeyDown` to traverse `[data-sidebar-option]` (both channel main buttons and visible nested session buttons), and support `ArrowLeft` (collapse expanded channel with sessions) / `ArrowRight` (expand collapsed channel with sessions) on channel rows.
   - Note: avoid nesting `<button>` inside `<button>`! Render `.ch-row` as a `<div className="ch-row ...">` containing the `.ch-chevron` `<button>`, a `.ch-row-main` `<button type="button" role="option" data-sidebar-option="true" ...>` (`data-channel-id={ch.id}` on `.ch-row` OR `.ch-row-main` — keep `data-channel-id={ch.id}` on `.ch-row-main` AND `data-channel-row={ch.id}` or check existing selectors! Let's keep `data-channel-id={ch.id}` on `.ch-row` and make `.ch-row-main` fill the row, OR check every E2E test using `[data-channel-id]` so clicking `[data-channel-id="..."]` still clicks the channel!). Keeping `onClick` on `.ch-row-main` and `data-channel-id={ch.id}` on `.ch-row-main` guarantees `.locator('[data-channel-id="..."]').click()` clicks the exact semantic button without hitting the chevron or `+`!
5. In `app/src/components/Workbench.tsx`: remove the `dockW` `.desk-dock` query and simplify `Math.max(0, centerW - dockW)` -> `centerW`.
6. In `app/src/App.tsx`:
   - Remove `<LayoutToggle label="Desk" ... />` and `showDesk={show.desk}`.
   - Pass `activeThread={t.activeThread}`, `onOpenThread`, `onNewSessionInChannel`, `onArchiveSession`, `onTogglePinSession`, `onMoveSessionToChannel` to `ChannelSidebar` (`mode="workspace"`), delegating mutations to `refFor(actions, key, noActions).current`.
7. In `app/src/styles/channels.css`:
   - Remove `.desk-dock`, `.desk-head`, `.desk-scope`, `.desk-list`, `.desk-group`, `.desk-row*`, `.desk-empty`, `.wb-center:has(.desk-dock)`, `.wb.wb-channels:has(.desk-dock) > .wb-right-panel`.
   - Set `.ch-sidebar { width: 232px; }`.
   - Style `.ch-group`, `.ch-row`, `.ch-row-main`, `.ch-chevron-slot`, `.ch-chevron`, `.ch-add-btn`, `.ch-threads` (`margin-left: 17px; padding-left: 8px; border-left: 1px solid var(--line);`), `.ch-thread-row`, `.ch-thread-main`, `.ch-thread-top`, `.ch-thread-title`, `.ch-thread-wait` (`color: var(--waiting)` / muted 11px truncated 1 line), and `.ch-thread-x` (shown on hover/focus-within/active).

- [ ] **Step 4: Run all Mac unit tests and TypeScript/Vite build**

Run: `bun test --cwd app && bun run --cwd app build`
Expected: PASS (all unit tests pass, `tsc --noEmit` + `vite build` succeed with 0 errors).

- [ ] **Step 5: Commit**

```bash
git add app/src/
git commit -m "feat(app): nest active sessions under channels and remove right dock"
```

---

### Task 3: Mac Playwright E2E Suite Update

**Files:**
- Modify: `app/e2e/helpers.ts`
- Modify: `app/e2e/channels.spec.ts`
- Modify: `app/e2e/assistant.spec.ts`, `app/e2e/chat.spec.ts`, `app/e2e/chat-ui.spec.ts`, `app/e2e/home.spec.ts`, `app/e2e/keys.spec.ts`, `app/e2e/kinds.spec.ts`, `app/e2e/m3-waiting.spec.ts`, `app/e2e/markdown-dos.spec.ts`, `app/e2e/runs.spec.ts`, `app/e2e/screenshots.spec.ts`, `app/e2e/tabs.spec.ts`, `app/e2e/unread.spec.ts`, `app/e2e/workbench.spec.ts`, `app/e2e/work.spec.ts`

**Interfaces:**
- Consumes DOM selectors from Task 2:
  - `.ch-group`, `.ch-row-main[data-channel-id="${id}"]`, `.ch-chevron`, `.ch-add-btn`, `.ch-threads`, `.ch-thread-row[data-channel-session="${name}"]`, `.ch-thread-main`, `.ch-thread-title`, `.ch-thread-wait`, `.ch-thread-x`.
- Produces in `app/e2e/helpers.ts`:
  - `export const channelSessionRow = (page: Page, name: string) => page.locator(\`.wb:not([hidden]) .ch-thread-row[data-channel-session="${name}"]\`);`
  - Updated `openSessionTab` using `.ch-thread-row .ch-thread-main`.

- [ ] **Step 1: Update `app/e2e/helpers.ts` and all 15 E2E specs**

1. Replace `deskRow` with `channelSessionRow` in `app/e2e/helpers.ts` (and update `openSessionTab` to click `.ch-thread-row .ch-thread-main`).
2. Update `app/e2e/channels.spec.ts`:
   - Verify no `.desk-dock` exists anywhere.
   - Verify live sessions appear nested under their parent `#channel` inside `.ch-sidebar` (across `#general` and custom channels).
   - Verify waiting session pins to top of its channel and renders `.ch-thread-wait`, while working/done sessions omit `.ch-thread-wait` and remain in stable creation order.
   - Verify clicking a nested session highlights `.ch-thread-row.active` (not `#channel`), and clicking `#channel` returns to the channel feed and highlights `#channel`.
   - Verify collapsing a channel hides `.ch-threads`, rolls up badges onto the `#channel` row (and highlights collapsed `#channel` when one of its live sessions is open), and expanding hides duplicate parent badges.
   - Verify hover `+` starts/focuses new session in that channel, hover `×` archives idle immediately and prompts confirmation for active/working, and right-click context menu supports Pin and Move to channel.
3. Update `app/e2e/tabs.spec.ts`: remove `"Desk"` layout toggle assertion (now only Channels, Files, Editor, Browser).
4. Update `app/e2e/chat.spec.ts`: check `.ch-thread-row` title (`.ch-thread-title`) and waiting dot (`.ch-state-dot.waiting`) instead of `.desk-row-sub` (since non-waiting rows are strictly single-line).
5. Update remaining specs (`assistant.spec.ts`, `chat-ui.spec.ts`, `home.spec.ts`, `keys.spec.ts`, `kinds.spec.ts`, `m3-waiting.spec.ts`, `markdown-dos.spec.ts`, `runs.spec.ts`, `screenshots.spec.ts`, `unread.spec.ts`, `workbench.spec.ts`, `work.spec.ts`) to use `channelSessionRow`, `.ch-thread-main`, `.ch-thread-title`, `.ch-thread-x`.

- [ ] **Step 2: Run full Mac Playwright E2E suite (Chromium)**

Run: `BLIMP_E2E_DIRECT=1 bun run --cwd app e2e`
Expected: PASS across all non-skipped Chromium E2E specs (0 failures).

- [ ] **Step 3: Commit**

```bash
git add app/e2e/
git commit -m "test(e2e): update Mac Playwright suite for nested channel sessions"
```

---

### Task 4: iOS Shared Logic (`BlimpKit`) — Nested Grouping, Waiting Summary & Smart Badges

**Files:**
- Modify: `ios/BlimpKit/Sources/BlimpKit/Channels.swift`
- Modify: `ios/BlimpKit/Tests/BlimpKitTests/ChannelsTests.swift`

**Interfaces:**
- Produces in `ios/BlimpKit/Sources/BlimpKit/Channels.swift`:
  - `public struct ChannelLiveSession: Sendable, Equatable, Identifiable` (`id: String { session.name }`, `session: Session`, `channelId: String`, `pinned: Bool`, `title: String`, `createdAt: Double`, `updatedAt: Double`)
  - `public static func liveSessionsByChannel(_ sessions: [Session], state: ChannelsState?, workspace: String) -> [String: [ChannelLiveSession]]`
  - `public static func waitingSummary(_ session: Session) -> String`
  - `ChannelBadges` adds `public let channelWaiting: Bool` and `public let channelUnread: Bool` (both defaulting to `false` in `init`).
  - Removes retired `DeskScope`, `DeskSessionItem`, `DeskSessionGroups`, `groupDeskSessions`.

- [ ] **Step 1: Update `ios/BlimpKit/Tests/BlimpKitTests/ChannelsTests.swift` with failing tests first**

Replace `groupDeskSessionsScopesBucketsSortingAndExclusions()` with tests for:
1. `liveSessionsByChannelGroupsSortsAndExcludes()`:
   - Excludes coordinators, Assistant, and other workspaces.
   - Maps unknown/deleted channel bindings to `general`.
   - Pins `.waiting` oldest-activity-first (tie-break `name`), then all other live sessions (`.working`, `.done`, `.unknown`, unread or read) newest-created-first (tie-break `name`).
   - Preserves `pinned` flag and non-empty title fallback (`session.name`).
2. `waitingSummaryFallsBackCleanly()`:
   - Prefers trimmed `waitingFor`, then trimmed `prompt?.summary`, else `"Waiting for answer"`.
3. `channelBadgesDistinguishesChannelOwnFromLiveSessions()`:
   - Live waiting/unread sets `waiting`/`unread` = true, `channelWaiting`/`channelUnread` = false.
   - Coordinator waiting/unread sets `channelWaiting`/`channelUnread` = true.
   - Unread attention/error bot post sets `channelUnread` = true and `botAlert` = true.
   - Unread non-bot-owned archived conversation sets `channelUnread` = true.

- [ ] **Step 2: Implement in `ios/BlimpKit/Sources/BlimpKit/Channels.swift`**

1. Extend `ChannelBadges` with `channelWaiting: Bool = false` and `channelUnread: Bool = false`; populate them in `Channels.channelBadges(...)` matching TypeScript identically.
2. Replace `DeskScope`, `DeskSessionItem`, `DeskSessionGroups`, and `groupDeskSessions` with `ChannelLiveSession`, `Channels.liveSessionsByChannel(_:state:workspace:)`, and `Channels.waitingSummary(_:)`.

- [ ] **Step 3: Run `swift test` for `BlimpKit` on `maximuss-macbook-pro` (or verify compilation cleanly)**

Note: `claude1` is Linux without `swift`; verify by syncing `ios/BlimpKit` or pushing/running `swift test` on `maximuss-macbook-pro` via SSH (in a temp dir so no user files on the Mac are disturbed).
Expected: PASS (all `BlimpKitTests` pass, 0 failures).

- [ ] **Step 4: Commit**

```bash
git add ios/BlimpKit/
git commit -m "feat(ios-kit): add nested channel session grouping, waiting summary, and smart badges"
```

---

### Task 5: iPhone UI (`ios/Blimp/`) & UI Tests (`ios/BlimpUITests/`) — Single Drawer with Nested Sessions

**Files:**
- Delete: `ios/Blimp/Views/ActiveSessionsDrawerView.swift`
- Modify: `ios/Blimp/Views/HomeView.swift`
- Modify: `ios/Blimp/Views/DrawerView.swift`
- Modify: `ios/BlimpUITests/BlimpUITests.swift`

**Interfaces:**
- Consumes from Task 4: `ChannelLiveSession`, `Channels.liveSessionsByChannel`, `Channels.waitingSummary`, `ChannelBadges.channelWaiting`, `ChannelBadges.channelUnread`.
- Produces accessibility identifiers in `ios/Blimp/Views/DrawerView.swift` consumed by `BlimpUITests`:
  - Channel row: `channel-<id>`
  - Channel collapse toggle button: `channelToggle-<id>`
  - Channel quick `+` button: `channelNewSession-<id>`
  - Nested session row: `drawerSession-<session.name>`

- [ ] **Step 1: Delete `ios/Blimp/Views/ActiveSessionsDrawerView.swift` and update `ios/Blimp/Views/HomeView.swift`**

1. Delete `ios/Blimp/Views/ActiveSessionsDrawerView.swift`.
2. In `ios/Blimp/Views/HomeView.swift`:
   - Remove `rightDrawer`, `rightPull`, `DrawerPull.right` (simplify drag state to left-drawer pull only, keeping `suppressCardTapUntil` for left-drawer drag release).
   - Remove `ActiveSessionsDrawerView` overlay and all `rightDrawer = ...` / `rightPull = ...` references.
   - Add `startNewInChannel(_ channelId: String)` (sets `selectedChannelByDir[dir] = channelId`, calls `startNew()`).
   - Add `togglePinSession(_ session: Session)` and `moveSession(_ session: Session, to channelId: String)` reusing `store.api?.setThreadBinding(...)` (same pattern as `ChannelView`).
   - Compute `drawerSessionsByChannel`: `dir.map { Channels.liveSessionsByChannel(store.sessions, state: store.channels, workspace: $0) } ?? [:]`.
   - Pass `sessionsByChannel`, `activeSessionName: onScreen`, `onOpenSession: { session, channelId in selectChannelAndOpen(session, channelId) }`, `onNewSessionInChannel`, `onTogglePinSession`, `onMoveSessionToChannel` into `DrawerView`.

- [ ] **Step 2: Update `ios/Blimp/Views/DrawerView.swift`**

1. Persist collapsed channel keys in `@AppStorage("drawerCollapsedChannels") private var collapsedChannelsData: String = "[]"` (JSON array of `"<dir>\n<channelId>"` strings, default empty = all expanded).
2. In `channelsList(_ channels: [Channel])`:
   - For each `ch` in `channels`:
     - Let `chSessions = sessionsByChannel[ch.id] ?? []`, `hasSessions = !chSessions.isEmpty`, `isCollapsed = hasSessions && collapsedKeys.contains(collapseKey(ch.id))`.
     - Render `channelRow(ch, sessions: chSessions, isCollapsed: isCollapsed)`:
       - Fixed-width (`18pt`) leading chevron slot before `#`: when `hasSessions`, render a plain button (`channelToggle-<id>`, `chevron.down` rotated `-90°` when collapsed) toggling collapsed state without closing the drawer; otherwise `Color.clear.frame(width: 18)`.
       - `#` + `ch.name` main tap target (selects channel, returns to channel feed, closes drawer).
       - Smart badges: when `!isCollapsed && hasSessions`, show waiting/unread only from `badges.channelWaiting` and `badges.channelUnread || badges.botAlert` (no `activeCount`); when collapsed or empty, show rolled-up `badges.waiting`, `badges.unread || badges.botAlert`, and (when collapsed) `badges.activeCount`.
       - Compact trailing `+` button (`channelNewSession-<id>`, `accessibilityLabel("New session in #\(ch.name)")`) that calls `onNewSessionInChannel(ch.id)` and closes drawer (also include `"New session"` in the channel's context menu).
       - Active highlight: highlighted iff `ch.id == selectedChannelId && (activeSessionName == nil || (isCollapsed && chSessions.contains { $0.session.name == activeSessionName }))`.
     - If `hasSessions && !isCollapsed`, `ForEach(chSessions)` rendering `nestedSessionRow(item, channels: channels)`:
       - Indented leading guide bar (`Rectangle().fill(Brand.line).frame(width: 1.5)` with leading padding aligned beneath the channel `#`).
       - `MarkView` status dot (`Drawer.mark(for: item.session)`) + single-line `item.title` (`lineLimit(1)`).
       - When `item.session.state == .waiting`, muted second line showing `Channels.waitingSummary(item.session)` (`lineLimit(1)`, `.foregroundStyle(Brand.waiting)`).
       - Selection background `Brand.selection` when `activeSessionName == item.session.name`.
       - `accessibilityIdentifier("drawerSession-\(item.session.name)")` and descriptive `accessibilityLabel` (title, state, unread/waiting summary).
       - Swipe actions (trailing/leading matching existing `rowButton` pattern): Stop (when `.working`), Mark read (when `unread == true`), End (sets `actions.pendingEnd = item.session`).
       - Context menu: Stop (when `.working`), Mark read (when `unread == true`), Pin/Unpin, Move to channel submenu (when `channels.count > 1`), End.
3. Keep the legacy non-channel `list` untouched when `channels == nil`.

- [ ] **Step 3: Update `ios/BlimpUITests/BlimpUITests.swift`**

- Remove `openActiveSessionsDrawer(...)` and right-swipe test helper calls.
- Update `openSession(_:in:)`, `test1PairChatAndAnswer`, `test3Stop`, `test4StartAndEnd`, `test5Resume`, `test6Reconnect`, `test8TrustFolder`, `test9DrawerFromASwipe`, `testNewSessionFromTheDrawer`, etc. to open the single left drawer (`openDrawer()`), locate `drawerSession-<name>` directly under its channel, tap/swipe it, and test channel collapse/expand + `channelNewSession-<id>`.

- [ ] **Step 4: Build & verify iOS app + UI tests on `maximuss-macbook-pro`**

Sync `ios/` to a clean temp dir on `maximuss-macbook-pro`, run `xcodegen generate`, `swift test` in `BlimpKit`, and `xcodebuild build-for-testing` for `Blimp` + `BlimpUITests` on iOS Simulator.
Expected: `** TEST SUCCEEDED **` (`BlimpKit`) and `** TEST BUILD SUCCEEDED **` (`Blimp` + `BlimpUITests`).

- [ ] **Step 5: Commit**

```bash
git add ios/Blimp/ ios/BlimpUITests/
git commit -m "feat(ios): nest active sessions under channels and remove right drawer"
```
