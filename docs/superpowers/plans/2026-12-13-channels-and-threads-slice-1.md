# Channels & Threads Foundation (Slice 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Implement the Slack/Discord-style Workspace → Channel → Thread architecture across `blimpd` (`src/`) and the Mac app (`app/`), replacing "Earlier sessions" with unified channel timelines, a far-left Workspace Rail, a channels-only sidebar, top-bar Active Threads and Pinned popovers, `@model` thread launching, and instant read-only archived threads with reply-to-resume.

**Architecture:** `blimpd` stores a lightweight `channels.json` overlay (workspaces' custom channels + thread bindings keyed by conversation UUID or `"name:<zmxName>"`) on top of existing `zmx` sessions and harness transcripts (Claude, GLM, Antigravity, Codex, Shell), streaming updates over the existing `/events` WebSocket. The Mac app replaces the horizontal top project tab bar with a vertical `WorkspaceRail`, keeps each workspace's `Workbench` mounted per open project, adds a channels-only `ChannelSidebar`, and uses a center-swap `WorkspaceCenter` between `ChannelView` and live/archived thread views beside the collapsible right-side workbench.

**Tech Stack:** TypeScript, Bun (`bun test`, `bun:sqlite`, `Bun.serve`), React 19, Vite 8, Tauri v2, existing `ChatView` / `TerminalView` / `Workbench` components.

**Spec:** `docs/superpowers/specs/2026-12-13-channels-and-threads-slice-1-design.md`

## Global Constraints

- `#general` (`id: "general"`, `name: "general"`) exists virtually in every workspace, always appears first, and cannot be renamed or deleted.
- Custom channel IDs are immutable `"ch_<8hex>"` generated at creation; channel names are normalized lowercase slugs matching `^[a-z0-9][a-z0-9-]{0,39}$`, unique per workspace, excluding `"general"`.
- Deleting a custom channel atomically moves all its bindings (active, archived, pinned) to `"general"` preserving `pinned` and `pinnedAt`, and never deletes transcripts.
- `channels.json` is written atomically via temp file + rename with mode `0600`; non-pinned bindings are capped at 2,000 newest by `updatedAt`, and pinned bindings are never evicted by the cap.
- Linked git worktrees always resolve to their parent repo's canonical workspace (`realDir(work.main ?? dir)`).
- Sidebar lists channels only — **no threads indented in the sidebar**. Active threads live in the channel top-bar `Threads` popover; pinned threads live in the channel top-bar `Pins` popover.
- Sending from the channel composer jumps immediately into the newly created thread (`⌘[` or clicking `#channel` in breadcrumb returns to the channel feed).
- Archiving an idle thread is immediate; archiving a `working` or `waiting` thread asks for confirmation first.
- All existing `/sessions`, `/conversations`, `/folders`, `/events` routes remain backward-compatible for the current iOS app; older `blimpd` without `/channels` falls back cleanly in the Mac app to a single `#general` channel per workspace.
- Never include `Co-Authored-By: Claude` or any AI attribution in commit messages.

---

## File Structure Map

### Server (`src/` + `test/`)
- **Create:** `src/channels.ts` — Channel & thread binding persistence, slug normalization, CRUD, worktree workspace mapping, `"name:"` → `sessionId` promotion, cap retention.
- **Create:** `test/channels.test.ts` — Unit tests for `src/channels.ts`.
- **Modify:** `src/codex.ts` — Add `codexConversations(cwd, dir)` for archived Codex thread listing.
- **Modify:** `src/folders.ts` — Enrich `Conversation` with `channelId`, `pinned`, `createdAt`, `replyCount`, `openingPrompt`; include Codex past conversations; export `readPastMessages(dir, sessionId, ...)` across Claude, Antigravity, and Codex.
- **Modify:** `src/sessions.ts` — Enrich `Session` with `workspaceDir`, `channelId`, `pinned`, `segmentIds`; call `promoteBindings` in `listSessions`.
- **Create:** `test/channels-integration.test.ts` — Tests for Codex archived listing, multi-harness `readPastMessages`, worktree mapping, and binding promotion across model switches.
- **Modify:** `src/events.ts` — Add `channelsMessage()` and `publishChannelsNow(server)`; send on connect in `openEvents`.
- **Modify:** `src/server.ts` — Add `/channels` and `/threads/*` routes; add `channelId` and Codex `resume` support to `POST /sessions`; wire `readPastMessages` into `GET /conversations/:id/messages`.
- **Modify:** `test/server.test.ts` — HTTP & WebSocket integration tests for channels, thread moves/pins, and Codex resume/messages.

### Mac App (`app/src/`)
- **Modify:** `app/src/lib/api.ts` — Channel/binding types, enriched `Session`/`Conversation`, `createSession` options, and HTTP client methods for channels, moves, pins, and past messages.
- **Modify:** `app/src/lib/events.ts` & `app/src/lib/connection.ts` — Subscribe to `channels` WS frames on `ServerLink` (`channels: ChannelsState | null`).
- **Create:** `app/src/lib/channels.ts` — Pure channel selectors, live/archived deduplication, channel badge rollups, and `@model` mention catalog + leading-token parser.
- **Create:** `app/src/lib/channels.test.ts` — Unit tests for `app/src/lib/channels.ts`.
- **Modify:** `app/src/lib/tabs.ts` & `app/src/lib/commands.ts` — Per-workspace `channelId` + `activeThread` (`ThreadRef`) state transitions, deleted-channel fallback, `⌘1`–`⌘9` and `⌘[` commands.
- **Modify:** `app/src/lib/tabs.test.ts` — Unit tests for new channel/thread navigation transitions.
- **Create:** `app/src/styles/channels.css` (imported from `app/src/main.tsx`) — Styling for WorkspaceRail, ChannelSidebar, ChannelView, popovers, ArchivedThreadView, and center-swap layout using `theme.css` variables.
- **Create:** `app/src/components/WorkspaceRail.tsx` — Far-left vertical rail (Home + workspaces + `+` + bottom utilities).
- **Create:** `app/src/components/ChannelSidebar.tsx` — Collapsible sidebar (Home mode: HomeList + AssistantGroup; Workspace mode: channels-only list + create/rename/delete/reorder).
- **Create:** `app/src/components/ThreadPopovers.tsx` — Top-bar `ActiveThreadsPopover` (`🧵`) and `PinnedThreadsPopover` (`📌`).
- **Create:** `app/src/components/ChannelComposer.tsx` — Bottom channel composer with `@model` autocomplete, default model chip, file attach/paste, and inline availability error banner.
- **Create:** `app/src/components/ChannelView.tsx` — Channel top bar, chronological deduplicated thread cards, search filter, and composer.
- **Create:** `app/src/components/ArchivedThreadView.tsx` — Read-only archived thread viewer with loading skeleton and reply-to-resume handoff.
- **Modify:** `app/src/components/ChatView.tsx` — Add optional `initialSend` prop for seamless reply-to-resume handoff.
- **Create:** `app/src/components/WorkspaceCenter.tsx` — Center-swap coordinator (`ChannelView` ↔ live `ChatView`/`TerminalView` ↔ `ArchivedThreadView`) with `#channel › Title` breadcrumb header, Pin/Move/Archive controls, and working/waiting archive confirmation guard.
- **Modify:** `app/src/components/Workbench.tsx`, `app/src/components/Palette.tsx`, `app/src/App.tsx` — Wire WorkspaceRail, ChannelSidebar, WorkspaceCenter, right-side collapsible Workbench, `⌘K` multi-entity search, and Home click-to-jump.

---

### Task 1: Server Channel & Thread Binding Store (`src/channels.ts`)

**Files:**
- Create: `src/channels.ts`
- Test: `test/channels.test.ts`

**Interfaces:**
- Consumes: `blimpDir`, `isSafeName`, `realDir` from `src/sessions.ts`; `HttpError` from `src/files.ts`.
- Produces:
  - Constants/types: `GENERAL_CHANNEL_ID`, `GENERAL_CHANNEL`, `Channel`, `WorkspaceChannels`, `ThreadBinding`, `ChannelsStore`
  - Functions: `channelsFile()`, `normalizeChannelName(raw)`, `isValidThreadKey(key)`, `readChannels(file?)`, `saveChannels(store, file?)`, `workspaceChannelsFor(store, workspace)`, `createChannel(workspace, name, file?, now?)`, `renameChannel(workspace, id, name, file?)`, `reorderChannels(workspace, order, file?)`, `deleteChannel(workspace, id, file?)`, `bindThreadChannel(workspace, key, channelId, opts?, file?, now?)`, `setThreadPin(workspace, key, pinned, opts?, file?, now?)`, `resolveBinding(store, workspace, keys)`, `promoteBindings(observations, file?, now?)`

- [ ] **Step 1: Write the failing test in `test/channels.test.ts`**

```ts
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  GENERAL_CHANNEL_ID,
  bindThreadChannel,
  createChannel,
  deleteChannel,
  normalizeChannelName,
  promoteBindings,
  readChannels,
  renameChannel,
  reorderChannels,
  resolveBinding,
  saveChannels,
  setThreadPin,
  workspaceChannelsFor,
} from "../src/channels";

const temps: string[] = [];
const makeFile = () => {
  const d = mkdtempSync(join(tmpdir(), "blimp-channels-"));
  temps.push(d);
  return join(d, "channels.json");
};

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("channels store", () => {
  test("normalizes channel names and rejects reserved or invalid values", () => {
    expect(normalizeChannelName("  Bug Fixes! ")).toBe("bug-fixes");
    expect(normalizeChannelName("#Ops_Team")).toBe("ops-team");
    expect(() => normalizeChannelName("general")).toThrow();
    expect(() => normalizeChannelName("   ")).toThrow();
    expect(() => normalizeChannelName("a".repeat(41))).toThrow();
  });

  test("creates, renames with immutable id, reorders, and deletes moving bindings to general", () => {
    const file = makeFile();
    const ws = "/tmp/repo-a";

    const bugs = createChannel(ws, "bugs", file, 1000);
    const ops = createChannel(ws, "ops", file, 2000);
    expect(bugs.id).toMatch(/^ch_[0-9a-f]{8}$/);
    expect(workspaceChannelsFor(readChannels(file), ws).map((c) => c.name)).toEqual(["general", "bugs", "ops"]);

    // Duplicate name rejected (409)
    expect(() => createChannel(ws, "Bugs", file, 3000)).toThrow();

    // Rename keeps immutable id
    const renamed = renameChannel(ws, bugs.id, "triage", file);
    expect(renamed.id).toBe(bugs.id);
    expect(renamed.name).toBe("triage");
    expect(() => renameChannel(ws, GENERAL_CHANNEL_ID, "main", file)).toThrow();

    // Reorder keeps general first and appends omitted ids
    reorderChannels(ws, [ops.id], file);
    expect(workspaceChannelsFor(readChannels(file), ws).map((c) => c.id)).toEqual([GENERAL_CHANNEL_ID, ops.id, bugs.id]);

    // Bind & pin threads in bugs channel, then delete bugs channel
    const id1 = "11111111-1111-1111-1111-111111111111";
    bindThreadChannel(ws, id1, bugs.id, {}, file, 4000);
    setThreadPin(ws, id1, true, {}, file, 5000);

    expect(() => deleteChannel(ws, GENERAL_CHANNEL_ID, file)).toThrow();
    deleteChannel(ws, bugs.id, file);

    const store = readChannels(file);
    expect(workspaceChannelsFor(store, ws).map((c) => c.id)).toEqual([GENERAL_CHANNEL_ID, ops.id]);
    const resolved = resolveBinding(store, ws, [id1]);
    expect(resolved.channelId).toBe(GENERAL_CHANNEL_ID);
    expect(resolved.pinned).toBe(true);

    // Permissions 0600
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test("promotes name:<zmx> bindings to sessionId and across model-switch segmentIds", () => {
    const file = makeFile();
    const ws = "/tmp/repo-b";
    const ch = createChannel(ws, "backend", file, 1000);

    bindThreadChannel(ws, "name:repo-b-101010", ch.id, {}, file, 1500);
    setThreadPin(ws, "name:repo-b-101010", true, {}, file, 1600);

    const s1 = "22222222-2222-2222-2222-222222222222";
    const s2 = "33333333-3333-3333-3333-333333333333";

    // First observation promotes name -> s1
    expect(promoteBindings([{ workspace: ws, name: "repo-b-101010", sessionId: s1 }], file, 2000)).toBe(true);
    expect(resolveBinding(readChannels(file), ws, [s1])).toMatchObject({ channelId: ch.id, pinned: true });

    // Switch to s2 with s1 in segmentIds carries channel + pin to s2
    expect(promoteBindings([{ workspace: ws, name: "repo-b-101010", sessionId: s2, segmentIds: [s1] }], file, 3000)).toBe(true);
    expect(resolveBinding(readChannels(file), ws, [s2])).toMatchObject({ channelId: ch.id, pinned: true });

    // Second identical pass is a no-op (no unnecessary disk writes)
    expect(promoteBindings([{ workspace: ws, name: "repo-b-101010", sessionId: s2, segmentIds: [s1] }], file, 4000)).toBe(false);
  });

  test("evicts oldest non-pinned bindings past cap while never evicting pinned bindings", () => {
    const file = makeFile();
    const ws = "/tmp/repo-c";
    const ch = createChannel(ws, "work", file, 1000);
    const pinnedId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    bindThreadChannel(ws, pinnedId, ch.id, {}, file, 1);
    setThreadPin(ws, pinnedId, true, {}, file, 2);

    const store = readChannels(file);
    for (let i = 0; i < 2005; i++) {
      const id = `${String(i).padStart(8, "0")}-0000-0000-0000-000000000000`;
      store.bindings[id] = { workspace: ws, channelId: ch.id, updatedAt: 100 + i };
    }
    saveChannels(store, file);
    const reloaded = readChannels(file);
    expect(Object.values(reloaded.bindings).filter((b) => !b.pinned)).toHaveLength(2000);
    expect(reloaded.bindings[pinnedId]?.pinned).toBe(true);
    expect(reloaded.bindings["00000000-0000-0000-0000-000000000000"]).toBeUndefined();
    expect(reloaded.bindings["00002004-0000-0000-0000-000000000000"]).toBeDefined();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/channels.test.ts`
Expected: FAIL because `../src/channels` does not exist yet.

- [ ] **Step 3: Implement `src/channels.ts`**

```ts
// Workspace channels and thread-to-channel / pin bindings:
// stored in <socket dir>/channels.json (mode 0600, atomic rename).
// Every workspace virtually has `#general` (id "general") first; custom channels get immutable
// ids ("ch_<8hex>") and mutable normalized slugs so renames never rewrite bindings.

import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HttpError } from "./files";
import { blimpDir, isSafeName, realDir } from "./sessions";

export const GENERAL_CHANNEL_ID = "general";
export const GENERAL_CHANNEL: Channel = { id: GENERAL_CHANNEL_ID, name: "general", createdAt: 0 };

export type Channel = {
  id: string;
  name: string;
  createdAt: number;
};

export type WorkspaceChannels = {
  channels: Channel[];
  order?: string[];
};

export type ThreadBinding = {
  workspace: string;
  channelId: string;
  pinned?: true;
  pinnedAt?: number;
  updatedAt: number;
};

export type ChannelsStore = {
  workspaces: Record<string, WorkspaceChannels>;
  bindings: Record<string, ThreadBinding>;
};

const MAX_NON_PINNED = 2000;
const UUID_RE = /^[0-9a-f-]{36}$/;
const CHANNEL_ID_RE = /^ch_[0-9a-f]{8}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

export const channelsFile = () => join(blimpDir(), "channels.json");

export function isValidThreadKey(key: unknown): key is string {
  if (typeof key !== "string") return false;
  if (UUID_RE.test(key)) return true;
  return key.startsWith("name:") && isSafeName(key.slice(5));
}

export function normalizeChannelName(raw: unknown): string {
  if (typeof raw !== "string") throw new HttpError(400, "channel name must be text");
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/^#+/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (!slug || !SLUG_RE.test(slug)) {
    throw new HttpError(400, "channel name must be 1 to 40 lowercase letters, digits, or hyphens");
  }
  if (slug === GENERAL_CHANNEL_ID) {
    throw new HttpError(400, '"general" is reserved');
  }
  return slug;
}

const emptyStore = (): ChannelsStore => ({ workspaces: {}, bindings: {} });

export function readChannels(file = channelsFile()): ChannelsStore {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return emptyStore();
    const workspaces: Record<string, WorkspaceChannels> = {};
    if (raw.workspaces && typeof raw.workspaces === "object" && !Array.isArray(raw.workspaces)) {
      for (const [ws, entry] of Object.entries(raw.workspaces as Record<string, any>)) {
        if (!ws || ws === "__proto__" || ws === "constructor" || ws === "prototype") continue;
        if (!entry || typeof entry !== "object" || !Array.isArray(entry.channels)) continue;
        const channels: Channel[] = [];
        for (const c of entry.channels) {
          if (
            c &&
            typeof c === "object" &&
            typeof c.id === "string" &&
            CHANNEL_ID_RE.test(c.id) &&
            typeof c.name === "string" &&
            SLUG_RE.test(c.name) &&
            c.name !== GENERAL_CHANNEL_ID &&
            typeof c.createdAt === "number" &&
            Number.isFinite(c.createdAt)
          ) {
            channels.push({ id: c.id, name: c.name, createdAt: c.createdAt });
          }
        }
        const order = Array.isArray(entry.order)
          ? entry.order.filter((id: unknown): id is string => typeof id === "string" && CHANNEL_ID_RE.test(id))
          : undefined;
        workspaces[ws] = { channels, ...(order?.length ? { order } : {}) };
      }
    }
    const bindings: Record<string, ThreadBinding> = {};
    if (raw.bindings && typeof raw.bindings === "object" && !Array.isArray(raw.bindings)) {
      for (const [key, b] of Object.entries(raw.bindings as Record<string, any>)) {
        if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
        if (!isValidThreadKey(key) || !b || typeof b !== "object") continue;
        if (typeof b.workspace !== "string" || !b.workspace) continue;
        if (typeof b.channelId !== "string" || (b.channelId !== GENERAL_CHANNEL_ID && !CHANNEL_ID_RE.test(b.channelId))) continue;
        if (typeof b.updatedAt !== "number" || !Number.isFinite(b.updatedAt)) continue;
        bindings[key] = {
          workspace: b.workspace,
          channelId: b.channelId,
          ...(b.pinned === true ? { pinned: true as const } : {}),
          ...(typeof b.pinnedAt === "number" && Number.isFinite(b.pinnedAt) ? { pinnedAt: b.pinnedAt } : {}),
          updatedAt: b.updatedAt,
        };
      }
    }
    return { workspaces, bindings };
  } catch {
    return emptyStore();
  }
}

export function saveChannels(store: ChannelsStore, file = channelsFile()): void {
  const pinned: [string, ThreadBinding][] = [];
  const regular: [string, ThreadBinding][] = [];
  for (const entry of Object.entries(store.bindings)) {
    if (entry[1].pinned) pinned.push(entry);
    else regular.push(entry);
  }
  const keptRegular = regular.sort((a, b) => b[1].updatedAt - a[1].updatedAt).slice(0, MAX_NON_PINNED);
  const trimmed: ChannelsStore = {
    workspaces: store.workspaces,
    bindings: Object.fromEntries([...pinned, ...keptRegular]),
  };
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  writeFileSync(tmp, JSON.stringify(trimmed), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

export function workspaceChannelsFor(store: ChannelsStore, workspace: string): Channel[] {
  const ws = realDir(workspace);
  const entry = store.workspaces[ws];
  if (!entry || !entry.channels.length) return [GENERAL_CHANNEL];
  const byId = new Map(entry.channels.map((c) => [c.id, c]));
  const ordered: Channel[] = [];
  for (const id of entry.order ?? []) {
    const ch = byId.get(id);
    if (ch) {
      ordered.push(ch);
      byId.delete(id);
    }
  }
  for (const ch of entry.channels) {
    if (byId.has(ch.id)) ordered.push(ch);
  }
  return [GENERAL_CHANNEL, ...ordered];
}

export function hasChannel(store: ChannelsStore, workspace: string, channelId: string): boolean {
  if (channelId === GENERAL_CHANNEL_ID) return true;
  const ws = realDir(workspace);
  return !!store.workspaces[ws]?.channels.some((c) => c.id === channelId);
}

export function createChannel(workspace: string, rawName: unknown, file = channelsFile(), now = Date.now()): Channel {
  const ws = realDir(workspace);
  const name = normalizeChannelName(rawName);
  const store = readChannels(file);
  const entry = store.workspaces[ws] ?? { channels: [] };
  if (entry.channels.some((c) => c.name === name)) {
    throw new HttpError(409, `channel #${name} already exists`);
  }
  let id = `ch_${randomBytes(4).toString("hex")}`;
  while (entry.channels.some((c) => c.id === id)) id = `ch_${randomBytes(4).toString("hex")}`;
  const ch: Channel = { id, name, createdAt: now };
  entry.channels.push(ch);
  if (entry.order) entry.order.push(id);
  store.workspaces[ws] = entry;
  saveChannels(store, file);
  return ch;
}

export function renameChannel(workspace: string, id: string, rawName: unknown, file = channelsFile()): Channel {
  if (id === GENERAL_CHANNEL_ID) throw new HttpError(400, "#general cannot be renamed");
  const ws = realDir(workspace);
  const name = normalizeChannelName(rawName);
  const store = readChannels(file);
  const entry = store.workspaces[ws];
  const target = entry?.channels.find((c) => c.id === id);
  if (!target) throw new HttpError(404, "no such channel");
  if (entry!.channels.some((c) => c.id !== id && c.name === name)) {
    throw new HttpError(409, `channel #${name} already exists`);
  }
  target.name = name;
  saveChannels(store, file);
  return target;
}

export function reorderChannels(workspace: string, order: unknown, file = channelsFile()): Channel[] {
  if (!Array.isArray(order) || !order.every((id) => typeof id === "string")) {
    throw new HttpError(400, "order must be a list of channel ids");
  }
  const ws = realDir(workspace);
  const store = readChannels(file);
  const entry = store.workspaces[ws];
  if (!entry) return [GENERAL_CHANNEL];
  const valid = new Set(entry.channels.map((c) => c.id));
  const seen = new Set<string>();
  const next: string[] = [];
  for (const id of order) {
    if (valid.has(id) && !seen.has(id)) {
      seen.add(id);
      next.push(id);
    }
  }
  for (const c of entry.channels) {
    if (!seen.has(c.id)) next.push(c.id);
  }
  entry.order = next;
  saveChannels(store, file);
  return workspaceChannelsFor(store, ws);
}

export function deleteChannel(workspace: string, id: string, file = channelsFile()): void {
  if (id === GENERAL_CHANNEL_ID) throw new HttpError(400, "#general cannot be deleted");
  const ws = realDir(workspace);
  const store = readChannels(file);
  const entry = store.workspaces[ws];
  if (!entry || !entry.channels.some((c) => c.id === id)) throw new HttpError(404, "no such channel");
  entry.channels = entry.channels.filter((c) => c.id !== id);
  if (entry.order) entry.order = entry.order.filter((x) => x !== id);
  for (const b of Object.values(store.bindings)) {
    if (b.workspace === ws && b.channelId === id) {
      b.channelId = GENERAL_CHANNEL_ID;
    }
  }
  saveChannels(store, file);
}

export function bindThreadChannel(
  workspace: string,
  key: string,
  channelId: string,
  opts: { sessionName?: string } = {},
  file = channelsFile(),
  now = Date.now(),
): ThreadBinding {
  if (!isValidThreadKey(key)) throw new HttpError(400, "invalid thread key");
  const ws = realDir(workspace);
  const store = readChannels(file);
  if (!hasChannel(store, ws, channelId)) throw new HttpError(404, "no such channel");
  const existing = store.bindings[key] ?? (opts.sessionName ? store.bindings[`name:${opts.sessionName}`] : undefined);
  const next: ThreadBinding = {
    workspace: ws,
    channelId,
    ...(existing?.pinned ? { pinned: true as const, ...(existing.pinnedAt !== undefined && { pinnedAt: existing.pinnedAt }) } : {}),
    updatedAt: now,
  };
  store.bindings[key] = next;
  if (opts.sessionName && isSafeName(opts.sessionName)) {
    store.bindings[`name:${opts.sessionName}`] = { ...next };
  }
  saveChannels(store, file);
  return next;
}

export function setThreadPin(
  workspace: string,
  key: string,
  pinned: boolean,
  opts: { channelId?: string; sessionName?: string } = {},
  file = channelsFile(),
  now = Date.now(),
): ThreadBinding {
  if (!isValidThreadKey(key)) throw new HttpError(400, "invalid thread key");
  const ws = realDir(workspace);
  const store = readChannels(file);
  const existing = store.bindings[key] ?? (opts.sessionName ? store.bindings[`name:${opts.sessionName}`] : undefined);
  const channelId = opts.channelId ?? existing?.channelId ?? GENERAL_CHANNEL_ID;
  if (!hasChannel(store, ws, channelId)) throw new HttpError(404, "no such channel");
  const next: ThreadBinding = {
    workspace: ws,
    channelId,
    ...(pinned ? { pinned: true as const, pinnedAt: existing?.pinnedAt ?? now } : {}),
    updatedAt: now,
  };
  store.bindings[key] = next;
  if (opts.sessionName && isSafeName(opts.sessionName)) {
    store.bindings[`name:${opts.sessionName}`] = { ...next };
  }
  saveChannels(store, file);
  return next;
}

export function resolveBinding(
  store: ChannelsStore,
  workspace: string,
  keys: (string | undefined)[],
): { channelId: string; pinned?: true } {
  const ws = realDir(workspace);
  for (const k of keys) {
    if (!k) continue;
    const b = store.bindings[k];
    if (!b) continue;
    const channelId = hasChannel(store, ws, b.channelId) ? b.channelId : GENERAL_CHANNEL_ID;
    return { channelId, ...(b.pinned ? { pinned: true as const } : {}) };
  }
  return { channelId: GENERAL_CHANNEL_ID };
}

export type SessionObservation = {
  workspace: string;
  name: string;
  sessionId?: string;
  segmentIds?: string[];
};

// Copies a live session's name:<zmx> or prior segment binding onto its current sessionId so
// channel assignment and pin state survive startup races, model switches, and archival.
export function promoteBindings(observations: SessionObservation[], file = channelsFile(), now = Date.now()): boolean {
  if (!observations.length) return false;
  const store = readChannels(file);
  let dirty = false;
  for (const obs of observations) {
    if (!obs.sessionId || !UUID_RE.test(obs.sessionId)) continue;
    const ws = realDir(obs.workspace);
    const nameKey = isSafeName(obs.name) ? `name:${obs.name}` : undefined;
    const candidateKeys = [obs.sessionId, ...(nameKey ? [nameKey] : []), ...(obs.segmentIds ?? [])];
    let source: ThreadBinding | undefined;
    for (const k of candidateKeys) {
      if (store.bindings[k]) {
        source = store.bindings[k];
        break;
      }
    }
    if (!source) continue;
    const channelId = hasChannel(store, ws, source.channelId) ? source.channelId : GENERAL_CHANNEL_ID;
    const cur = store.bindings[obs.sessionId];
    if (!cur || cur.channelId !== channelId || !!cur.pinned !== !!source.pinned || cur.workspace !== ws) {
      store.bindings[obs.sessionId] = {
        workspace: ws,
        channelId,
        ...(source.pinned ? { pinned: true as const, ...(source.pinnedAt !== undefined && { pinnedAt: source.pinnedAt }) } : {}),
        updatedAt: now,
      };
      dirty = true;
    }
    if (nameKey) {
      const nc = store.bindings[nameKey];
      if (!nc || nc.channelId !== channelId || !!nc.pinned !== !!source.pinned || nc.workspace !== ws) {
        store.bindings[nameKey] = { ...store.bindings[obs.sessionId] };
        dirty = true;
      }
    }
  }
  if (dirty) saveChannels(store, file);
  return dirty;
}
```

- [ ] **Step 4: Run tests to verify pass**

Run: `bun test test/channels.test.ts`
Expected: PASS (all 4 tests green).

- [ ] **Step 5: Commit**

```bash
git add src/channels.ts test/channels.test.ts
git commit -m "blimpd: add channels and thread binding store"
```

---

### Task 2: Enrich Sessions, Codex Archived Conversations & Multi-Harness History

**Files:**
- Modify: `src/codex.ts:495-583`
- Modify: `src/folders.ts:18-260`
- Modify: `src/sessions.ts:72-128` and `src/sessions.ts:800-891`
- Test: `test/channels-integration.test.ts`

**Interfaces:**
- Consumes: `readChannels`, `resolveBinding`, `promoteBindings`, `GENERAL_CHANNEL_ID` from `src/channels.ts`; `agyTranscriptPath`, `newAgyScan` from `src/agychat.ts`; `codexTranscriptPath`, `codexSummary` from `src/codex.ts`; `newCodexScan` from `src/codexchat.ts`; `readLast`, `newScan`, `ChatMessage` from `src/chat.ts`.
- Produces:
  - `codexConversations(cwd: string, dir?: string): CodexSummary[]` in `src/codex.ts`
  - Enriched `Conversation` (`channelId`, `pinned`, `createdAt`, `replyCount`, `openingPrompt`) and `readPastMessages(cwd: string, sessionId: string, opts?): Promise<ChatMessage[] | undefined>` in `src/folders.ts`
  - Enriched `Session` (`workspaceDir`, `channelId`, `pinned`, `segmentIds`) in `src/sessions.ts`

- [ ] **Step 1: Write the failing test in `test/channels-integration.test.ts`**

```ts
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bindThreadChannel, createChannel, setThreadPin } from "../src/channels";
import { codexConversations } from "../src/codex";
import { conversations, projectFolderName, readPastMessages } from "../src/folders";
import { realDir } from "../src/sessions";

const temps: string[] = [];
const makeTemp = () => {
  const d = mkdtempSync(join(tmpdir(), "blimp-ch-int-"));
  temps.push(d);
  return d;
};

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("archived conversations & multi-harness history", () => {
  test("lists Codex conversations for cwd and reads Codex transcript messages", async () => {
    const root = makeTemp();
    const repo = join(root, "repo");
    mkdirSync(repo, { recursive: true });
    const codexHome = join(root, "codex");
    const sessDir = join(codexHome, "sessions", "2026", "12", "13");
    mkdirSync(sessDir, { recursive: true });

    const id = "44444444-4444-4444-4444-444444444444";
    const rollout = join(sessDir, `rollout-2026-12-13-${id}.jsonl`);
    writeFileSync(
      rollout,
      [
        JSON.stringify({ timestamp: "2026-12-13T01:00:00.000Z", type: "event_msg", payload: { type: "user_message", message: "Review the migration script" } }),
        JSON.stringify({ timestamp: "2026-12-13T01:00:05.000Z", type: "event_msg", payload: { type: "agent_message", message: "Looks safe, one index suggestion." } }),
      ].join("\n") + "\n",
    );

    const db = new Database(join(codexHome, "state_5.sqlite"));
    db.run(
      "CREATE TABLE threads (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, model TEXT, rollout_path TEXT, created_at_ms INTEGER, updated_at_ms INTEGER, archived INTEGER)",
    );
    db.run(
      "INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, 0)",
      [id, repo, "Migration review", "gpt-5.3-codex", rollout, 1765587600000, 1765587605000],
    );
    db.close();

    const list = codexConversations(repo, codexHome);
    expect(list).toHaveLength(1);
    expect(list[0].id).toBe(id);

    const chFile = join(root, "channels.json");
    const ch = createChannel(repo, "reviews", chFile, 1000);
    bindThreadChannel(repo, id, ch.id, {}, chFile, 1100);
    setThreadPin(repo, id, true, {}, chFile, 1200);

    const convs = conversations(repo, join(root, "claude"), {}, {}, {}, join(root, "agy"), {}, undefined, codexHome, chFile);
    expect(convs).toHaveLength(1);
    expect(convs[0]).toMatchObject({
      sessionId: id,
      harness: "codex",
      channelId: ch.id,
      pinned: true,
    });

    const msgs = await readPastMessages(repo, id, {
      claudeDir: join(root, "claude"),
      agyDir: join(root, "agy"),
      codexDir: codexHome,
    });
    expect(msgs?.map((m) => m.role)).toEqual(["user", "assistant"]);
  });

  test("attaches Claude preview metadata (openingPrompt, replyCount, createdAt, channelId)", () => {
    const root = makeTemp();
    const repo = join(root, "app");
    mkdirSync(repo, { recursive: true });
    const claudeHome = join(root, "claude");
    const proj = join(claudeHome, "projects", projectFolderName(realDir(repo)));
    mkdirSync(proj, { recursive: true });

    const id = "55555555-5555-5555-5555-555555555555";
    writeFileSync(
      join(proj, `${id}.jsonl`),
      [
        JSON.stringify({ type: "user", timestamp: "2026-12-13T02:00:00.000Z", cwd: repo, message: { role: "user", content: "Fix the sticky sidebar width" } }),
        JSON.stringify({ type: "assistant", timestamp: "2026-12-13T02:00:10.000Z", message: { role: "assistant", model: "claude-opus-4-7", content: [{ type: "text", text: "Done." }] } }),
      ].join("\n") + "\n",
    );

    const chFile = join(root, "channels.json");
    const convs = conversations(repo, claudeHome, {}, {}, {}, join(root, "agy"), {}, undefined, join(root, "codex"), chFile);
    expect(convs).toHaveLength(1);
    expect(convs[0].channelId).toBe("general");
    expect(convs[0].openingPrompt).toBe("Fix the sticky sidebar width");
    expect(convs[0].replyCount).toBe(1);
    expect(convs[0].createdAt).toBe(Date.parse("2026-12-13T02:00:00.000Z"));
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/channels-integration.test.ts`
Expected: FAIL because `codexConversations` and `readPastMessages` do not exist yet.

- [ ] **Step 3: Add `codexConversations` to `src/codex.ts`**

Add below `codexFindSessionForCwd` in `src/codex.ts`:

```ts
export function codexConversations(cwd: string, dir = codexDir(), limit = 50): CodexSummary[] {
  if (!cwd) return [];
  const targetReal = realPath(cwd);
  return withDb(dir, [] as CodexSummary[], (db, cols) => {
    if (!cols.has("id") || !cols.has("cwd")) return [];
    const updatedExpr =
      cols.has("updated_at_ms") && cols.has("updated_at")
        ? "COALESCE(NULLIF(updated_at_ms, 0), updated_at * 1000)"
        : cols.has("updated_at_ms")
          ? "updated_at_ms"
          : cols.has("updated_at")
            ? "updated_at * 1000"
            : undefined;
    const where: string[] = [];
    if (cols.has("archived")) where.push("COALESCE(archived, 0) = 0");
    if (cols.has("parent_thread_id")) where.push("(parent_thread_id IS NULL OR parent_thread_id = '')");
    const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const orderSql = updatedExpr ? `ORDER BY ${updatedExpr} DESC` : "";
    const rows = db.query(`SELECT ${selectColumns(cols)} FROM threads ${whereSql} ${orderSql} LIMIT 250`).all() as ThreadQueryRow[];
    const out: CodexSummary[] = [];
    for (const row of rows) {
      if (typeof row.id !== "string" || !row.id || typeof row.cwd !== "string" || !row.cwd) continue;
      if (row.cwd === cwd || row.cwd === targetReal || realPath(row.cwd) === targetReal) {
        out.push(toSummary(row));
        if (out.length >= limit) break;
      }
    }
    return out;
  });
}
```

- [ ] **Step 4: Enrich `src/folders.ts` with preview metadata, Codex rows, channel/pin bindings, and `readPastMessages`**

Update `Conversation` type in `src/folders.ts`:

```ts
export type Conversation = {
  sessionId: string;
  title: string;
  updatedAt: number;
  createdAt?: number;
  replyCount?: number;
  openingPrompt?: string;
  unread?: boolean;
  note?: ShownNote;
  harness: Harness;
  model?: string;
  pill: Pill;
  marker?: Marker;
  channelId?: string;
  pinned?: true;
};
```

Add `claudeMeta(file: string)` (cached like `firstModel` by `${file}\0${mtime}\0${size}`) scanning for first user message text (`openingPrompt`, trimmed to 160 chars), first line timestamp (`createdAt`), and assistant non-sidechain reply count (`replyCount`), merge `codexConversations(cwd, cxDir)` alongside `claudeRows` and `agyRows`, resolve `{ channelId, pinned }` via `resolveBinding(readChannels(chFile), cwd, [sessionId])`, and export `readPastMessages`:

```ts
export async function readPastMessages(
  cwd: string,
  sessionId: string,
  opts: { claudeDir?: string; agyDir?: string; codexDir?: string; limit?: number } = {},
): Promise<ChatMessage[] | undefined> {
  const real = realDir(cwd);
  const limit = opts.limit ?? 200;
  const claudeFile = join(opts.claudeDir ?? claudeDir(), "projects", projectFolderName(real), `${sessionId}.jsonl`);
  if (existsSync(claudeFile)) {
    return readLast(claudeFile, newScan(real), limit);
  }
  const agyFile = agyTranscriptPath(sessionId, opts.agyDir ?? antigravityDir());
  if (agyFile && existsSync(agyFile)) {
    return readLast(agyFile, newAgyScan(real), limit);
  }
  const cxDir = opts.codexDir ?? codexDir();
  const cxFile = codexTranscriptPath(sessionId, cxDir);
  if (cxFile && existsSync(cxFile)) {
    return readLast(cxFile, newCodexScan(real), limit);
  }
  return undefined;
}
```

- [ ] **Step 5: Enrich `Session` and promote bindings in `src/sessions.ts`**

Add optional fields to `Session`:
```ts
  workspaceDir?: string;
  channelId?: string;
  pinned?: true;
  segmentIds?: string[];
```

In `listSessions` (right after `withWork(rows)` finishes, around line 889), attach `workspaceDir`, `segmentIds`, run `promoteBindings`, and apply `resolveBinding`:

```ts
  const enriched = work ? withPings(withSiblings(withWork(rows))) : rows;
  const obs: SessionObservation[] = [];
  for (const s of enriched) {
    const ws = s.work?.main ? realDir(s.work.main) : realDir(s.dir);
    if (s.work?.main && ws !== realDir(s.dir)) s.workspaceDir = ws;
    const segIds = (threads[s.name]?.segments ?? []).map((seg) => seg.sessionId).filter((id): id is string => !!id && id !== s.sessionId);
    if (segIds.length) s.segmentIds = [...new Set(segIds)];
    if (s.sessionId) obs.push({ workspace: ws, name: s.name, sessionId: s.sessionId, ...(segIds.length && { segmentIds: segIds }) });
  }
  if (obs.length) {
    try {
      promoteBindings(obs);
    } catch {}
  }
  const chStore = readChannels();
  for (const s of enriched) {
    const ws = s.workspaceDir ?? realDir(s.dir);
    const b = resolveBinding(chStore, ws, [s.sessionId, `name:${s.name}`, ...(s.segmentIds ?? [])]);
    s.channelId = b.channelId;
    if (b.pinned) s.pinned = true;
  }
  return enriched;
```

- [ ] **Step 6: Run tests to verify pass**

Run: `bun test test/channels-integration.test.ts test/folders.test.ts test/sessions.test.ts`
Expected: PASS across all tests.

- [ ] **Step 7: Commit**

```bash
git add src/codex.ts src/folders.ts src/sessions.ts test/channels-integration.test.ts
git commit -m "blimpd: enrich sessions and conversations with channel bindings and Codex history"
```

---

### Task 3: Server HTTP Routes & Live `channels` WebSocket Events

**Files:**
- Modify: `src/events.ts:1-95`
- Modify: `src/server.ts:245-315` and `src/server.ts:695-720`
- Test: `test/server.test.ts`

**Interfaces:**
- Consumes: `readChannels`, `createChannel`, `renameChannel`, `reorderChannels`, `deleteChannel`, `bindThreadChannel`, `setThreadPin`, `hasChannel`, `GENERAL_CHANNEL_ID` from `src/channels.ts`; `readPastMessages` from `src/folders.ts`; `codexSummary` from `src/codex.ts`.
- Produces:
  - `channelsMessage()` and `publishChannelsNow(server)` in `src/events.ts`
  - HTTP routes in `src/server.ts`: `GET /channels`, `POST /channels`, `PATCH /channels/:id`, `PUT /channels/order`, `DELETE /channels/:id`, `PUT /threads/channel`, `PUT /threads/pin`
  - Extended `POST /sessions` (`channelId`, Codex `resume`) and `GET /conversations/:id/messages` (all harnesses)

- [ ] **Step 1: Add failing HTTP & WS integration tests in `test/server.test.ts`**

```ts
test("channels API: CRUD, thread moves/pins, and live events broadcast", async () => {
  const created = await post("/channels", { dir: projectDir, name: "Bugs" });
  expect(created.status).toBe(201);
  const ch = await created.json();
  expect(ch.id).toMatch(/^ch_[0-9a-f]{8}$/);
  expect(ch.name).toBe("bugs");

  expect((await post("/channels", { dir: projectDir, name: "general" })).status).toBe(400);
  expect((await post("/channels", { dir: projectDir, name: "bugs" })).status).toBe(409);

  const renamed = await req("PATCH", `/channels/${ch.id}`, { dir: projectDir, name: "triage" });
  expect(renamed.status).toBe(200);
  expect((await renamed.json()).id).toBe(ch.id);

  const id = "66666666-6666-6666-6666-666666666666";
  expect((await req("PUT", "/threads/channel", { dir: projectDir, key: id, channelId: ch.id })).status).toBe(200);
  expect((await req("PUT", "/threads/pin", { dir: projectDir, key: id, pinned: true })).status).toBe(200);

  expect((await req("DELETE", `/channels/${ch.id}?dir=${encodeURIComponent(projectDir)}`)).status).toBe(204);
  const state = await (await get(`/channels?dir=${encodeURIComponent(projectDir)}`)).json();
  expect(state.bindings[id]).toMatchObject({ channelId: "general", pinned: true });
});
```
*(Adapt `post`/`req`/`get`/`projectDir` to the exact helper names already defined at the top of `test/server.test.ts`, and include a WebSocket `/events` assertion verifying the initial `{ type: "channels", workspaces, bindings }` message and live update on `POST /channels`.)*

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/server.test.ts`
Expected: FAIL with 404 on `/channels`.

- [ ] **Step 3: Add `channelsMessage` and `publishChannelsNow` to `src/events.ts`**

In `src/events.ts`:
```ts
import { readChannels } from "./channels";

export const channelsMessage = () => {
  const { workspaces, bindings } = readChannels();
  return JSON.stringify({ type: "channels", workspaces, bindings });
};

export function publishChannelsNow(server: Server): void {
  if (listeners <= 0) return;
  server.publish("sessions", channelsMessage());
}
```
And inside `openEvents`:
```ts
  ws.send(assistantMessage());
  ws.send(channelsMessage());
```

- [ ] **Step 4: Wire routes and `POST /sessions` extensions in `src/server.ts`**

1. In `POST /sessions`:
   - Destructure `channelId` from body.
   - Validate `channelId !== undefined`: must be a string, and `hasChannel(readChannels(), real, channelId)` must be true (else `400 "no such channel"`).
   - When `resume` is set and `kind` is omitted, check Claude transcript → `antigravitySummary(resume)` → `codexSummary(resume)` (`k = "codex"`).
   - Update resume check to `if (resume && !claude && !agy && k !== "codex") throw new HttpError(400, "only Claude Code, Antigravity or Codex can resume a conversation");`.
   - Right after `startSession(...)` returns `started`, if `channelId && channelId !== GENERAL_CHANNEL_ID`:
     ```ts
     bindThreadChannel(real, `name:${started}`, channelId, { sessionName: started });
     publishChannelsNow(server);
     ```
2. In `GET /conversations/:id/messages`:
   ```ts
   const past = path.match(/^\/conversations\/([0-9a-f-]{36})\/messages$/);
   if (past && get) {
     const dir = q.get("dir");
     if (!dir) throw new HttpError(400, "dir is required");
     const real = realDir(guard(dir));
     const msgs = await readPastMessages(real, past[1]);
     if (!msgs) throw new HttpError(404, "no such conversation in that folder");
     return Response.json(msgs);
   }
   ```
3. Add channel and thread binding routes:
   ```ts
   if (path === "/channels" && get) {
     const dir = q.get("dir");
     const store = readChannels();
     if (!dir) return Response.json(store);
     const ws = realDir(guard(dir));
     return Response.json({
       workspaces: store.workspaces[ws] ? { [ws]: store.workspaces[ws] } : {},
       bindings: Object.fromEntries(Object.entries(store.bindings).filter(([, b]) => b.workspace === ws)),
     });
   }
   if (path === "/channels" && req.method === "POST") {
     const { dir, name } = ((await req.json()) ?? {}) as Record<string, unknown>;
     if (typeof dir !== "string") throw new HttpError(400, "dir is required");
     const ws = realDir(guard(dir));
     if (!isDir(ws)) throw new HttpError(400, `not a folder: ${dir}`);
     const ch = createChannel(ws, name);
     publishChannelsNow(server);
     return Response.json(ch, { status: 201 });
   }
   if (path === "/channels/order" && req.method === "PUT") {
     const { dir, order } = ((await req.json()) ?? {}) as Record<string, unknown>;
     if (typeof dir !== "string") throw new HttpError(400, "dir is required");
     const ws = realDir(guard(dir));
     const channels = reorderChannels(ws, order);
     publishChannelsNow(server);
     return Response.json({ channels });
   }
   const chRoute = path.match(/^\/channels\/([^/]+)$/);
   if (chRoute && req.method === "PATCH") {
     const { dir, name } = ((await req.json()) ?? {}) as Record<string, unknown>;
     if (typeof dir !== "string") throw new HttpError(400, "dir is required");
     const ws = realDir(guard(dir));
     const ch = renameChannel(ws, decodeURIComponent(chRoute[1]), name);
     publishChannelsNow(server);
     return Response.json(ch);
   }
   if (chRoute && req.method === "DELETE") {
     const dir = q.get("dir");
     if (!dir) throw new HttpError(400, "dir is required");
     const ws = realDir(guard(dir));
     deleteChannel(ws, decodeURIComponent(chRoute[1]));
     publishChannelsNow(server);
     publishSessionsNow(server);
     return new Response(null, { status: 204 });
   }
   if (path === "/threads/channel" && req.method === "PUT") {
     const { dir, key, channelId, sessionName } = ((await req.json()) ?? {}) as Record<string, unknown>;
     if (typeof dir !== "string") throw new HttpError(400, "dir is required");
     if (typeof key !== "string" || typeof channelId !== "string") throw new HttpError(400, "key and channelId are required");
     const ws = realDir(guard(dir));
     const binding = bindThreadChannel(ws, key, channelId, typeof sessionName === "string" ? { sessionName } : {});
     publishChannelsNow(server);
     publishSessionsNow(server);
     return Response.json(binding);
   }
   if (path === "/threads/pin" && req.method === "PUT") {
     const { dir, key, pinned, channelId, sessionName } = ((await req.json()) ?? {}) as Record<string, unknown>;
     if (typeof dir !== "string") throw new HttpError(400, "dir is required");
     if (typeof key !== "string" || typeof pinned !== "boolean") throw new HttpError(400, "key and pinned are required");
     const ws = realDir(guard(dir));
     const binding = setThreadPin(ws, key, pinned, {
       ...(typeof channelId === "string" ? { channelId } : {}),
       ...(typeof sessionName === "string" ? { sessionName } : {}),
     });
     publishChannelsNow(server);
     publishSessionsNow(server);
     return Response.json(binding);
   }
   ```

- [ ] **Step 5: Run server tests to verify pass**

Run: `bun test test/server.test.ts`
Expected: PASS across all existing and new channel API tests.

- [ ] **Step 6: Commit**

```bash
git add src/events.ts src/server.ts test/server.test.ts
git commit -m "blimpd: add channels HTTP API, live events, and Codex resume"
```

---

### Task 4: Mac Client API, Live Events, Channel Selectors & `@model` Parser

**Files:**
- Modify: `app/src/lib/api.ts:75-350`
- Modify: `app/src/lib/events.ts:1-65`
- Modify: `app/src/lib/connection.ts:154-245`
- Create: `app/src/lib/channels.ts`
- Test: `app/src/lib/channels.test.ts`

**Interfaces:**
- Consumes: `Session`, `Conversation`, `Kind`, `SwitchModelGroup`, `Harness` from `app/src/lib/api.ts`; `ChatMessage` from `app/src/lib/chat.ts`.
- Produces:
  - API types & methods in `app/src/lib/api.ts`: `Channel`, `WorkspaceChannels`, `ThreadBinding`, `ChannelsState`; `Api.channels()`, `Api.createChannel()`, `Api.renameChannel()`, `Api.reorderChannels()`, `Api.deleteChannel()`, `Api.moveThread()`, `Api.pinThread()`, `Api.pastMessages()`
  - `ServerLink.channels: ChannelsState | null` (null until server emits `channels` event)
  - Pure functions in `app/src/lib/channels.ts`: `GENERAL_CHANNEL`, `ChannelThreadItem`, `ChannelBadges`, `ModelMention`, `ParsedChannelInput`, `channelsForWorkspace`, `workspaceSessions`, `buildChannelThreads`, `channelBadges`, `buildModelMentions`, `parseChannelMention`

- [ ] **Step 1: Write the failing test in `app/src/lib/channels.test.ts`**

```ts
import { describe, expect, test } from "bun:test";
import type { ChannelsState, Conversation, Kind, Session, SwitchModelGroup } from "./api";
import {
  GENERAL_CHANNEL,
  buildChannelThreads,
  buildModelMentions,
  channelBadges,
  channelsForWorkspace,
  parseChannelMention,
  workspaceSessions,
} from "./channels";

const mkSession = (overrides: Partial<Session>): Session => ({
  name: "repo-1",
  kind: "claude",
  harness: "claude",
  pid: 1,
  clients: 0,
  created: 100,
  dir: "/w/repo",
  cmd: "claude",
  title: "Fix auth",
  status: "idle",
  state: "done",
  ...overrides,
});

const mkConv = (overrides: Partial<Conversation>): Conversation => ({
  sessionId: "11111111-1111-1111-1111-111111111111",
  title: "Old fix",
  updatedAt: 50_000,
  harness: "claude",
  ...overrides,
});

describe("channels client helpers", () => {
  test("falls back cleanly to single #general when server has no channels support", () => {
    expect(channelsForWorkspace(null, "/w/repo")).toEqual([GENERAL_CHANNEL]);
  });

  test("groups worktree sessions under parent workspaceDir", () => {
    const s = mkSession({ dir: "/w/repo/.claude/worktrees/wt1", workspaceDir: "/w/repo" });
    expect(workspaceSessions([s], "/w/repo")).toEqual([s]);
    expect(workspaceSessions([s], "/w/repo/.claude/worktrees/wt1")).toEqual([]);
  });

  test("deduplicates live sessions and switched segmentIds against archived conversations", () => {
    const live = mkSession({
      name: "repo-live",
      sessionId: "22222222-2222-2222-2222-222222222222",
      segmentIds: ["11111111-1111-1111-1111-111111111111"],
      channelId: "general",
      created: 200,
      updatedAt: 250_000,
    });
    const prevSegment = mkConv({ sessionId: "11111111-1111-1111-1111-111111111111", channelId: "general" });
    const archived = mkConv({ sessionId: "33333333-3333-3333-3333-333333333333", channelId: "general", updatedAt: 10_000 });

    const items = buildChannelThreads("general", [live], [prevSegment, archived], null, "/w/repo");
    expect(items.map((x) => x.key)).toEqual(["archived:33333333-3333-3333-3333-333333333333", "live:repo-live"]);
  });

  test("computes channel rollup badges (waiting, unread, activeCount, pinnedCount)", () => {
    const state: ChannelsState = {
      workspaces: { "/w/repo": { channels: [{ id: "ch_12345678", name: "bugs", createdAt: 1 }] } },
      bindings: {
        "33333333-3333-3333-3333-333333333333": { workspace: "/w/repo", channelId: "ch_12345678", pinned: true, updatedAt: 10 },
      },
    };
    const waiting = mkSession({ name: "s1", channelId: "ch_12345678", state: "waiting", pinned: true });
    const archived = mkConv({ sessionId: "33333333-3333-3333-3333-333333333333", channelId: "ch_12345678", unread: true, pinned: true });
    expect(channelBadges("ch_12345678", [waiting], [archived], state, "/w/repo")).toEqual({
      waiting: true,
      unread: true,
      activeCount: 1,
      pinnedCount: 2,
    });
  });

  test("parses leading @model mentions strictly and flags unavailable models", () => {
    const groups: SwitchModelGroup[] = [
      {
        harness: "claude",
        label: "Claude",
        options: [{ kind: "claude", model: "opus", label: "Opus", pill: "Opus" }],
      },
      {
        harness: "antigravity",
        label: "Antigravity",
        options: [{ kind: "antigravity", model: "gemini-4-neon", label: "Neon", pill: "Neon" }],
      },
    ];
    const kinds: Kind[] = [
      { id: "claude", label: "Claude Code", available: true },
      { id: "antigravity", label: "Antigravity", available: true },
      { id: "codex", label: "Codex", available: false, note: "not signed in" },
      { id: "shell", label: "Shell", available: true },
    ];
    const mentions = buildModelMentions(groups, kinds);

    const neon = parseChannelMention("@neon fix the timeout", mentions);
    expect(neon).toMatchObject({ matched: true, available: true, kind: "antigravity", model: "gemini-4-neon", prompt: "fix the timeout" });

    const codex = parseChannelMention("@codex review PR", mentions);
    expect(codex).toMatchObject({ matched: true, available: false, unavailableNote: "not signed in", kind: "codex" });

    const shell = parseChannelMention("@shell", mentions);
    expect(shell).toMatchObject({ matched: true, available: true, kind: "shell", prompt: "" });

    // Unknown leading @ token falls through untouched
    const fileRef = parseChannelMention("@app/src/App.tsx check imports", mentions);
    expect(fileRef).toEqual({ matched: false, prompt: "@app/src/App.tsx check imports" });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test app/src/lib/channels.test.ts`
Expected: FAIL because `./channels` does not exist yet.

- [ ] **Step 3: Update `app/src/lib/api.ts`, `app/src/lib/events.ts`, and `app/src/lib/connection.ts`**

1. In `app/src/lib/api.ts`:
   - Add `Channel`, `WorkspaceChannels`, `ThreadBinding`, `ChannelsState` types.
   - Add `workspaceDir?: string`, `channelId?: string`, `pinned?: true`, `segmentIds?: string[]` to `Session`.
   - Add `channelId?: string`, `pinned?: true`, `createdAt?: number`, `replyCount?: number`, `openingPrompt?: string` to `Conversation`.
   - Extend `createSession` body type to `{ dir: string; name?: string; resume?: string; kind?: string; model?: string; effort?: string; prompt?: string; channelId?: string }`.
   - Add methods on `Api`:
     ```ts
     channels(dir?: string) {
       return this.json<ChannelsState>("/channels", { query: dir ? { dir } : undefined });
     }
     createChannel(dir: string, name: string) {
       return this.post<Channel>("/channels", { dir, name });
     }
     renameChannel(id: string, dir: string, name: string) {
       return this.json<Channel>(`/channels/${encodeURIComponent(id)}`, {
         method: "PATCH",
         body: JSON.stringify({ dir, name }),
         headers: { "Content-Type": "application/json" },
       });
     }
     reorderChannels(dir: string, order: string[]) {
       return this.json<{ channels: Channel[] }>("/channels/order", {
         method: "PUT",
         body: JSON.stringify({ dir, order }),
         headers: { "Content-Type": "application/json" },
       });
     }
     async deleteChannel(id: string, dir: string) {
       await this.req(`/channels/${encodeURIComponent(id)}`, { method: "DELETE", query: { dir } });
     }
     moveThread(dir: string, key: string, channelId: string, sessionName?: string) {
       return this.json<ThreadBinding>("/threads/channel", {
         method: "PUT",
         body: JSON.stringify({ dir, key, channelId, ...(sessionName ? { sessionName } : {}) }),
         headers: { "Content-Type": "application/json" },
       });
     }
     pinThread(dir: string, key: string, pinned: boolean, opts?: { channelId?: string; sessionName?: string }) {
       return this.json<ThreadBinding>("/threads/pin", {
         method: "PUT",
         body: JSON.stringify({ dir, key, pinned, ...(opts?.channelId ? { channelId: opts.channelId } : {}), ...(opts?.sessionName ? { sessionName: opts.sessionName } : {}) }),
         headers: { "Content-Type": "application/json" },
       });
     }
     pastMessages(dir: string, sessionId: string) {
       return this.json<import("./chat").ChatMessage[]>(`/conversations/${encodeURIComponent(sessionId)}/messages`, { query: { dir } });
     }
     ```
2. In `app/src/lib/events.ts`:
   - Add `onChannels?: (state: ChannelsState) => void` to `EventHandlers` and dispatch when `msg.type === "channels" && msg.workspaces && msg.bindings`.
3. In `app/src/lib/connection.ts`:
   - Add `channels: ChannelsState | null = null` on `ServerLink` and handle `onChannels` in `EventsSocket` (setting `this.channels = state; this.onChange(this)`).

- [ ] **Step 4: Implement `app/src/lib/channels.ts`**

```ts
import type { Channel, ChannelsState, Conversation, Harness, Kind, Session, SwitchModelGroup } from "./api";
import { lastActivity, sessionTitle } from "./sessions";

export const GENERAL_CHANNEL_ID = "general";
export const GENERAL_CHANNEL: Channel = { id: GENERAL_CHANNEL_ID, name: "general", createdAt: 0 };

export type ChannelThreadItem =
  | {
      kind: "live";
      key: string;
      channelId: string;
      pinned: boolean;
      createdAt: number;
      updatedAt: number;
      title: string;
      session: Session;
    }
  | {
      kind: "archived";
      key: string;
      channelId: string;
      pinned: boolean;
      createdAt: number;
      updatedAt: number;
      title: string;
      conversation: Conversation;
    };

export type ChannelBadges = {
  waiting: boolean;
  unread: boolean;
  activeCount: number;
  pinnedCount: number;
};

export type ModelMention = {
  alias: string; // lowercase without "@"
  label: string;
  harness: Harness;
  kind: string;
  model?: string;
  available: boolean;
  note?: string;
};

export type ParsedChannelInput =
  | { matched: false; prompt: string }
  | { matched: true; available: true; alias: string; kind: string; model?: string; harness: Harness; prompt: string }
  | { matched: true; available: false; alias: string; kind: string; model?: string; harness: Harness; unavailableNote: string; prompt: string };

export function channelsForWorkspace(state: ChannelsState | null, workspaceDir: string): Channel[] {
  const entry = state?.workspaces?.[workspaceDir];
  if (!entry || !entry.channels.length) return [GENERAL_CHANNEL];
  const byId = new Map(entry.channels.map((c) => [c.id, c]));
  const ordered: Channel[] = [];
  for (const id of entry.order ?? []) {
    const ch = byId.get(id);
    if (ch) {
      ordered.push(ch);
      byId.delete(id);
    }
  }
  for (const ch of entry.channels) {
    if (byId.has(ch.id)) ordered.push(ch);
  }
  return [GENERAL_CHANNEL, ...ordered];
}

export function workspaceSessions(sessions: Session[], workspaceDir: string): Session[] {
  return sessions.filter((s) => !s.assistant && (s.workspaceDir ?? s.dir) === workspaceDir);
}

function bindingFor(state: ChannelsState | null, workspaceDir: string, keys: (string | undefined)[]): { channelId: string; pinned: boolean } | null {
  if (!state) return null;
  const valid = new Set(channelsForWorkspace(state, workspaceDir).map((c) => c.id));
  for (const k of keys) {
    if (!k) continue;
    const b = state.bindings[k];
    if (b) return { channelId: valid.has(b.channelId) ? b.channelId : GENERAL_CHANNEL_ID, pinned: !!b.pinned };
  }
  return null;
}

export function sessionChannelId(s: Session, state: ChannelsState | null, workspaceDir: string): string {
  const b = bindingFor(state, workspaceDir, [s.sessionId, `name:${s.name}`, ...(s.segmentIds ?? [])]);
  if (b) return b.channelId;
  return s.channelId ?? GENERAL_CHANNEL_ID;
}

export function sessionPinned(s: Session, state: ChannelsState | null, workspaceDir: string): boolean {
  const b = bindingFor(state, workspaceDir, [s.sessionId, `name:${s.name}`, ...(s.segmentIds ?? [])]);
  if (b) return b.pinned;
  return !!s.pinned;
}

export function convChannelId(c: Conversation, state: ChannelsState | null, workspaceDir: string): string {
  const b = bindingFor(state, workspaceDir, [c.sessionId]);
  if (b) return b.channelId;
  return c.channelId ?? GENERAL_CHANNEL_ID;
}

export function convPinned(c: Conversation, state: ChannelsState | null, workspaceDir: string): boolean {
  const b = bindingFor(state, workspaceDir, [c.sessionId]);
  if (b) return b.pinned;
  return !!c.pinned;
}

export function buildChannelThreads(
  channelId: string,
  sessions: Session[],
  conversations: Conversation[],
  state: ChannelsState | null,
  workspaceDir: string,
): ChannelThreadItem[] {
  const wsLive = workspaceSessions(sessions, workspaceDir);
  const liveIds = new Set<string>();
  for (const s of wsLive) {
    if (s.sessionId) liveIds.add(s.sessionId);
    for (const seg of s.segmentIds ?? []) liveIds.add(seg);
  }

  const items: ChannelThreadItem[] = [];
  for (const s of wsLive) {
    const ch = sessionChannelId(s, state, workspaceDir);
    if (ch !== channelId) continue;
    items.push({
      kind: "live",
      key: `live:${s.name}`,
      channelId: ch,
      pinned: sessionPinned(s, state, workspaceDir),
      createdAt: s.created * 1000,
      updatedAt: lastActivity(s),
      title: sessionTitle(s),
      session: s,
    });
  }

  for (const c of conversations) {
    if (liveIds.has(c.sessionId)) continue;
    const ch = convChannelId(c, state, workspaceDir);
    if (ch !== channelId) continue;
    items.push({
      kind: "archived",
      key: `archived:${c.sessionId}`,
      channelId: ch,
      pinned: convPinned(c, state, workspaceDir),
      createdAt: c.createdAt ?? c.updatedAt,
      updatedAt: c.updatedAt,
      title: c.title,
      conversation: c,
    });
  }

  return items.sort((a, b) => a.createdAt - b.createdAt || a.updatedAt - b.updatedAt || a.key.localeCompare(b.key));
}

export function channelBadges(
  channelId: string,
  sessions: Session[],
  conversations: Conversation[],
  state: ChannelsState | null,
  workspaceDir: string,
): ChannelBadges {
  const items = buildChannelThreads(channelId, sessions, conversations, state, workspaceDir);
  let waiting = false;
  let unread = false;
  let activeCount = 0;
  let pinnedCount = 0;
  for (const item of items) {
    if (item.pinned) pinnedCount++;
    if (item.kind === "live") {
      activeCount++;
      if (item.session.state === "waiting") waiting = true;
      if (item.session.unread) unread = true;
    } else if (item.conversation.unread) {
      unread = true;
    }
  }
  return { waiting, unread, activeCount, pinnedCount };
}

export function buildModelMentions(groups: SwitchModelGroup[], kinds: Kind[]): ModelMention[] {
  const out: ModelMention[] = [];
  const seen = new Set<string>();
  const add = (m: ModelMention) => {
    const alias = m.alias.toLowerCase();
    if (!alias || seen.has(alias)) return;
    seen.add(alias);
    out.push({ ...m, alias });
  };
  const kindById = new Map(kinds.map((k) => [k.id, k]));

  for (const g of groups) {
    for (const opt of g.options) {
      const k = kindById.get(opt.kind);
      const available = k ? k.available : true;
      const alias = opt.label.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-|-$/g, "");
      add({
        alias,
        label: opt.label,
        harness: g.harness,
        kind: opt.kind,
        model: opt.model,
        available,
        note: k?.note,
      });
      if (opt.model && opt.model.toLowerCase() !== alias) {
        add({
          alias: opt.model.toLowerCase(),
          label: opt.label,
          harness: g.harness,
          kind: opt.kind,
          model: opt.model,
          available,
          note: k?.note,
        });
      }
    }
  }

  for (const k of kinds) {
    if (k.id === "codex-login" || k.id === "kinds.json") continue;
    const alias = k.id === "claude-glm" ? "glm" : k.id;
    const harness: Harness =
      k.id === "claude"
        ? "claude"
        : k.id === "claude-glm"
          ? "glm"
          : k.id === "antigravity"
            ? "antigravity"
            : k.id === "codex"
              ? "codex"
              : k.id === "shell"
                ? "shell"
                : "custom";
    add({
      alias,
      label: k.label,
      harness,
      kind: k.id,
      available: k.available,
      note: k.note,
    });
  }

  return out;
}

export function parseChannelMention(raw: string, mentions: ModelMention[]): ParsedChannelInput {
  const trimmed = raw.trim();
  const match = /^@([A-Za-z0-9._-]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match) return { matched: false, prompt: trimmed };
  const token = match[1].toLowerCase();
  const rest = (match[2] ?? "").trim();
  const found = mentions.find((m) => m.alias === token);
  if (!found) return { matched: false, prompt: trimmed };
  if (!found.available) {
    return {
      matched: true,
      available: false,
      alias: found.alias,
      kind: found.kind,
      model: found.model,
      harness: found.harness,
      unavailableNote: found.note || `${found.label} isn't available on this server`,
      prompt: rest,
    };
  }
  return {
    matched: true,
    available: true,
    alias: found.alias,
    kind: found.kind,
    model: found.model,
    harness: found.harness,
    prompt: rest,
  };
}
```

- [ ] **Step 5: Run Mac unit tests to verify pass**

Run: `cd app && bun test src/lib/channels.test.ts`
Expected: PASS (all 5 tests green).

- [ ] **Step 6: Commit**

```bash
git add app/src/lib/api.ts app/src/lib/events.ts app/src/lib/connection.ts app/src/lib/channels.ts app/src/lib/channels.test.ts
git commit -m "App: add channels API client, live events, and @model mention parser"
```

---

### Task 5: Workspace Layout State & Keyboard Shortcuts (`tabs.ts` + `commands.ts`)

**Files:**
- Modify: `app/src/lib/tabs.ts:1-140`
- Modify: `app/src/lib/commands.ts:20-65`
- Modify: `app/src/lib/tabs.test.ts`

**Interfaces:**
- Consumes: `GENERAL_CHANNEL_ID` from `app/src/lib/channels.ts`; `Harness` from `app/src/lib/api.ts`.
- Produces:
  - `ThreadRef` type and `Tab.channelId?`, `Tab.activeThread?` in `app/src/lib/tabs.ts`
  - Pure transitions: `selectChannel(l, i, channelId)`, `openThread(l, i, thread, channelId?)`, `backToChannel(l, i)`, `reconcileDeletedChannels(l, server, dir, validIds)`, `selectWorkspaceAt(l, index)`
  - Commands `"back-to-channel"` (`⌘[`) and `"workspace-1"`..`"workspace-9"` (`⌘1`–`⌘9`) in `app/src/lib/commands.ts`

- [ ] **Step 1: Add failing tests to `app/src/lib/tabs.test.ts`**

```ts
test("selectChannel, openThread, backToChannel, reconcileDeletedChannels, and selectWorkspaceAt", () => {
  let l = openTab(newLayout("srv"), "srv", "/w/repo");
  expect(l.active).toBe(1);

  l = selectChannel(l, 1, "ch_11111111");
  expect(l.tabs[1].channelId).toBe("ch_11111111");
  expect(l.tabs[1].activeThread).toBeUndefined();

  l = openThread(l, 1, { kind: "live", name: "repo-1" });
  expect(l.tabs[1].activeThread).toEqual({ kind: "live", name: "repo-1" });
  expect(l.tabs[1].panes).toContain("repo-1");

  l = backToChannel(l, 1);
  expect(l.tabs[1].channelId).toBe("ch_11111111");
  expect(l.tabs[1].activeThread).toBeUndefined();

  l = reconcileDeletedChannels(l, "srv", "/w/repo", new Set(["general"]));
  expect(l.tabs[1].channelId).toBe("general");

  l = selectWorkspaceAt(l, 0);
  expect(l.active).toBe(0);
  expect(selectWorkspaceAt(l, 9).active).toBe(0);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd app && bun test src/lib/tabs.test.ts`
Expected: FAIL because `selectChannel` / `openThread` / `backToChannel` are not exported.

- [ ] **Step 3: Implement channel/thread state helpers in `app/src/lib/tabs.ts` and commands in `app/src/lib/commands.ts`**

In `app/src/lib/tabs.ts`:
```ts
import type { Harness } from "./api";
import { GENERAL_CHANNEL_ID } from "./channels";

export type ThreadRef =
  | { kind: "live"; name: string }
  | { kind: "archived"; sessionId: string; harness: Harness };
```
Extend `Tab` with `channelId?: string; activeThread?: ThreadRef;` and export:
```ts
export function selectChannel(l: Layout, i: number, channelId: string): Layout {
  return {
    ...l,
    tabs: l.tabs.map((t, j) => {
      if (j !== i) return t;
      const { activeThread: _, ...rest } = t;
      return { ...rest, channelId };
    }),
  };
}

export function openThread(l: Layout, i: number, thread: ThreadRef, channelId?: string): Layout {
  return {
    ...l,
    tabs: l.tabs.map((t, j) => {
      if (j !== i) return t;
      const base = thread.kind === "live" ? { ...t, ...showSession(t, thread.name) } : t;
      return { ...base, channelId: channelId ?? t.channelId ?? GENERAL_CHANNEL_ID, activeThread: thread };
    }),
  };
}

export function backToChannel(l: Layout, i: number): Layout {
  return {
    ...l,
    tabs: l.tabs.map((t, j) => {
      if (j !== i || !t.activeThread) return t;
      const { activeThread: _, ...rest } = t;
      return rest;
    }),
  };
}

export function reconcileDeletedChannels(l: Layout, server: string, dir: string, validIds: Set<string>): Layout {
  let changed = false;
  const tabs = l.tabs.map((t) => {
    if (t.server !== server || t.dir !== dir) return t;
    const ch = t.channelId ?? GENERAL_CHANNEL_ID;
    if (ch === GENERAL_CHANNEL_ID || validIds.has(ch)) return t;
    changed = true;
    const { activeThread: _, ...rest } = t;
    return { ...rest, channelId: GENERAL_CHANNEL_ID };
  });
  return changed ? { ...l, tabs } : l;
}

export function selectWorkspaceAt(l: Layout, index: number): Layout {
  if (index < 0 || index >= l.tabs.length || l.active === index) return l;
  return { ...l, active: index };
}
```
Update `openTab` so passing `session` also sets `activeThread: { kind: "live", name: session }` on project tabs (`dir !== null`).
In `app/src/lib/commands.ts`: add `{ id: "back-to-channel", title: "Back to Channel", menu: "View", key: { key: "[", code: "BracketLeft" } }` and `workspace-1`..`workspace-9` (`{ id: "workspace-1", title: "Workspace 1", menu: "Window", key: { key: "1", code: "Digit1", codeToo: true }, pageOnly: true }`, etc.).

- [ ] **Step 4: Run tests to verify pass**

Run: `cd app && bun test src/lib/tabs.test.ts src/lib/commands.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add app/src/lib/tabs.ts app/src/lib/commands.ts app/src/lib/tabs.test.ts
git commit -m "App: add channel and thread navigation state and shortcuts"
```

---

### Task 6: Workspace Rail, Channels-Only Sidebar & Styles

**Files:**
- Create: `app/src/styles/channels.css`
- Modify: `app/src/main.tsx` (import `./styles/channels.css`)
- Create: `app/src/components/WorkspaceRail.tsx`
- Create: `app/src/components/ChannelSidebar.tsx`

**Interfaces:**
- Consumes: `Layout`, `Tab`, `tabKey` from `app/src/lib/tabs.ts`; `ServerLink` from `app/src/lib/connection.ts`; `channelsForWorkspace`, `channelBadges`, `workspaceSessions`, `GENERAL_CHANNEL_ID` from `app/src/lib/channels.ts`; `HomeList`, `AssistantGroup`, `ServerSwitcher`, `Dialog`.
- Produces:
  - `<WorkspaceRail links tabs active onSelect onReorder onClose onAdd onOpenSettings onOpenUsage onManageServers />`
  - `<ChannelSidebar mode="home" | "workspace" ... />`

- [ ] **Step 1: Create `app/src/styles/channels.css` and import it in `app/src/main.tsx`**

Define clean, theme-token-driven styles (`.app-shell`, `.ws-rail`, `.ws-tile`, `.ws-tile.active`, `.ws-badge`, `.ws-divider`, `.ws-util`, `.ch-sidebar`, `.ch-head`, `.ch-row`, `.ch-row.active`, `.ch-row.unread`, `.ch-badges`, `.ch-view`, `.ch-topbar`, `.ch-feed`, `.ch-card`, `.ch-composer`, `.ch-pop`, `.thread-head`, `.thread-crumb`, `.archived-skeleton`, `.wb-right-panel`) reusing `--bg`, `--bg-side`, `--bg-hover`, `--bg-active`, `--fg`, `--fg-muted`, `--border`, `--accent`, `--warn`, `--focus` from `theme.css`.

- [ ] **Step 2: Create `app/src/components/WorkspaceRail.tsx`**

Implement the 56px far-left rail:
- Top Home button (`aria-label="Home"`, `title="Home (⌘1)"`) with Blimp brand mark + amber total waiting count across all connected `links`.
- Subtle horizontal divider.
- Scrollable workspace tiles for `tabs.slice(1)` with 2-letter monogram (`baseName(t.dir)`), active indicator pill on left edge, waiting `?`/amber dot or unread dot, tooltip with server name (when multi-server) + tildified path, pointer drag-to-reorder via `startReorder`, middle-click or context menu "Remove from rail".
- `+` button (`Open Folder… (⌘O)`).
- Bottom utility stack: Usage icon, Servers icon (with connection dot), Settings gear icon.

- [ ] **Step 3: Create `app/src/components/ChannelSidebar.tsx`**

Implement the 210px collapsible sidebar:
- **`mode === "home"`:** Header with server switcher (`ServerSwitcher`) + `AssistantGroup` + compact workspace quick-jump / `HomeList` summary. Clicking any session invokes `onPickSession(link, sessionName)`.
- **`mode === "workspace"`:**
  - Header: project folder name (and subtle server chip when `multiServer`), plus `+` button to create a new channel (disabled with tooltip `"Update blimpd to create channels"` when `link.channels === null`).
  - Inline creation input (Enter creates via `api.createChannel`, Esc cancels, shows inline validation error on 400/409).
  - **Channels-only list** (`role="listbox"`): `#general` always first, then custom channels. Each row renders `#<name>` and right-edge badges (`channelBadges`: amber `?` if `waiting`, dot if `unread`, quiet count if `activeCount > 0`). **Zero threads rendered under channels.**
  - Custom channel rows support drag-to-reorder (`api.reorderChannels`) and right-click context menu (`Rename…`, `Delete…` with confirmation dialog stating `"Threads in #<name> will move to #general."`).

- [ ] **Step 4: Verify TypeScript compilation**

Run: `cd app && bun run build`
Expected: Compiles cleanly with zero TypeScript errors.

- [ ] **Step 5: Commit**

```bash
git add app/src/styles/channels.css app/src/main.tsx app/src/components/WorkspaceRail.tsx app/src/components/ChannelSidebar.tsx
git commit -m "App: add WorkspaceRail and channels-only ChannelSidebar components"
```

---

### Task 7: Channel View, Top-Bar Popovers & `@model` Composer

**Files:**
- Create: `app/src/components/ThreadPopovers.tsx`
- Create: `app/src/components/ChannelComposer.tsx`
- Create: `app/src/components/ChannelView.tsx`

**Interfaces:**
- Consumes: `ChannelThreadItem`, `ModelMention`, `buildChannelThreads`, `buildModelMentions`, `parseChannelMention` from `app/src/lib/channels.ts`; `Channel`, `Session`, `Conversation`, `ServerLink`, `StateMark`, `HarnessLogo`, `relTime`, `dayLabel`, `sameDay`, `pastedImages`, `pickFiles`, `upload`.
- Produces:
  - `<ActiveThreadsPopover items onOpen onArchive onClose />`
  - `<PinnedThreadsPopover items onOpen onUnpin onClose />`
  - `<ChannelComposer link dir channelId channelName onStarted onOpenModels onNotice />`
  - `<ChannelView link dir channel channels items loadingConvs onOpenThread onStarted onArchive onPin onMoveChannel onOpenTerminal onOpenModels onNotice workbenchControls />`

- [ ] **Step 1: Create `app/src/components/ThreadPopovers.tsx`**

Implement:
- `ActiveThreadsPopover`: anchored below the top-bar `Threads` button; lists every `item.kind === "live"` in the channel (showing `StateMark`, title, `HarnessLogo` + pill, overlap badge if any, click to open thread, and Archive/Close button). Empty state: `"No active threads in #<name>."`
- `PinnedThreadsPopover`: anchored below the top-bar `Pins` button; lists every `item.pinned` (live or archived) in the channel (live dot or `"Archived"` label, title, model pill, click to open, and Unpin icon button). Empty state: `"No pinned threads yet. Pin any long-lived thread to keep it here."`
- Escape or scrim click closes either popover.

- [ ] **Step 2: Create `app/src/components/ChannelComposer.tsx`**

Implement the bottom channel composer:
- Fetches `api.models()` and `api.kinds()` on mount/server change to build `ModelMention[]` via `buildModelMentions`.
- Compact default-model pill button on the left (persisted in `localStorage` under `"blimp.defaultChannelModel"`), cycling or opening a small menu of available models.
- Textarea (`placeholder="Message #<name> or type @model to pick…"`) with `@` autocomplete popup triggered when the caret is inside a leading `@token` at index 0 (arrow keys + Enter/Tab to insert `@alias `, showing each model's harness logo and availability note if unavailable).
- Supports image paste (`pastedImages`) and file drop / attach button (uploading into `.blimp/uploads` via `upload` and appending paths to the prompt just like `ChatView`).
- On Enter (without Shift):
  1. Runs `parseChannelMention(text, mentions)`.
  2. If `matched && !available`: keeps draft intact and renders inline error banner with `unavailableNote` and `"Open Models settings"` button (`onOpenModels`).
  3. Otherwise builds `{ dir, kind, model, prompt, channelId }` (using parsed model if matched, else default model chip; requiring non-empty prompt unless `kind === "shell"`).
  4. Calls `api.createSession(...)`. On success, clears draft and immediately calls `onStarted(name, kind === "shell" ? "terminal" : "chat")`. On error, keeps draft intact and shows inline error banner.

- [ ] **Step 3: Create `app/src/components/ChannelView.tsx`**

Implement:
- **Top bar:** `#<channel.name>`, `Threads` button (`🧵` icon + active count badge) toggling `ActiveThreadsPopover`, `Pins` button (`📌` icon + pinned count badge) toggling `PinnedThreadsPopover`, compact search input filtering cards by title/openingPrompt/pill, and `workbenchControls` slot on the right.
- **Feed:** Auto-scrolls to bottom on channel switch; renders day dividers (`dayLabel`, `sameDay`) and chronological `ChannelThreadItem` cards:
  - Card shows title, 1-line opening prompt preview (for archived) or waiting/note text (for live), `HarnessLogo` + pill, live `StateMark` or `"Archived"` stamp, branch/PR/overlap chip when live, reply count + `relTime(updatedAt)`, unread dot, and pin icon if pinned.
  - Clicking a card calls `onOpenThread(ref)`.
  - Hover actions & right-click context menu: `Pin` / `Unpin`, `Move to channel…` (submenu listing all other channels in workspace), `Archive / Close` (live only), `Open in Terminal` (live only).
- **Bottom:** `<ChannelComposer ... />`.

- [ ] **Step 4: Verify TypeScript build**

Run: `cd app && bun run build`
Expected: Compiles cleanly with zero TypeScript errors.

- [ ] **Step 5: Commit**

```bash
git add app/src/components/ThreadPopovers.tsx app/src/components/ChannelComposer.tsx app/src/components/ChannelView.tsx
git commit -m "App: add ChannelView, top-bar thread popovers, and @model composer"
```

---

### Task 8: Archived Thread View, Reply-to-Resume & Center-Swap `WorkspaceCenter`

**Files:**
- Modify: `app/src/components/ChatView.tsx:100-260`
- Create: `app/src/components/ArchivedThreadView.tsx`
- Create: `app/src/components/WorkspaceCenter.tsx`

**Interfaces:**
- Consumes: `ChannelView`, `ChatView`, `TerminalView`, `OverlapBanner`, `RelevanceBanner`, `RunBar`, `ViewSwitch`, `Dialog`, `rows`, `turnMeta`, `ChatMessageView`, `StepsRow`, `AgentCard`, `ChangedFilesRow`, `TurnFooter`, `buildChannelThreads`, `channelsForWorkspace`, `ThreadRef`.
- Produces:
  - `ChatView` optional prop `initialSend?: { id: string; text: string; files: string[] }` + `onInitialSent?: (id: string) => void`
  - `<ArchivedThreadView link dir channel channels conversation pinned onBack onResumed onPin onMove onStartFollowUp onOpenPath onNotice workbenchControls />`
  - `<WorkspaceCenter link dir channelId activeThread onSelectChannel onOpenThread onBackToChannel onOpenPath onOpenPort onOpenUrl onModels onNotice actions workbenchControls />`

- [ ] **Step 1: Add `initialSend` support to `app/src/components/ChatView.tsx`**

Add optional props `initialSend?: { id: string; text: string; files: string[] }` and `onInitialSent?: (id: string) => void` to `ChatView`. Track sent IDs in a ref (`sentInitialIds`), and once `state.phase === "live"` and `client.current` is ready, call `client.current.send(initialSend.text, initialSend.files)` and `props.onInitialSent?.(initialSend.id)` once.

- [ ] **Step 2: Create `app/src/components/ArchivedThreadView.tsx`**

Implement:
- Header bar: `#<channel.name>` button (`onBack`, tooltip `⌘[`) `›` conversation title + `HarnessLogo` + pill + `"Archived"` badge + Pin/Unpin button + Move-channel menu + `workbenchControls`.
- Fetches `api.pastMessages(dir, conversation.sessionId)` on mount / `sessionId` change:
  - While loading: renders clean 3-block `.archived-skeleton` shimmer (never flashes empty chat state).
  - On error: clear error message with Retry button.
  - On ready: renders read-only message list using `rows(messages)` + `turnMeta(messages)` + `ChatMessageView` / `StepsRow` / `AgentCard` / `ChangedFilesRow` / `TurnFooter` (reusing Blimp's exact chat typography!).
- Bottom reply composer:
  - For resumable harnesses (`claude`, `glm`, `antigravity`, `codex`): textarea `"Reply to resume this thread…"` with file drop/paste. Submitting uploads files, calls `api.createSession({ dir, resume: conversation.sessionId, channelId: channel.id })`, and invokes `onResumed(name, { id: crypto.randomUUID(), text, files })`. On error, preserves draft and shows inline error.
  - For non-resumable harnesses: info bar `"This session can't be resumed directly."` with button `"Start follow-up thread"` calling `onStartFollowUp`.

- [ ] **Step 3: Create `app/src/components/WorkspaceCenter.tsx`**

Implement the per-workspace center-swap container:
- Loads and refreshes `api.conversations(dir)` when the workspace mounts, comes to front, or when live sessions change (so freshly archived threads appear immediately in the channel feed).
- Computes workspace `channels`, active `channel` (defaulting to `#general`), and `items = buildChannelThreads(...)`.
- Implements shared mutations with optimistic feedback + error toasts:
  - `archiveThread(session)`: if `session.state === "working" || session.state === "waiting"`, opens confirmation `Dialog` (`"Archive active thread? This stops the running session while keeping its history in #<channel>."`); if idle, kills immediately via `api.deleteSession(session.name)`, returns to channel view if viewing that thread, and refreshes conversations.
  - `pinThread(item, pinned)`: calls `api.pinThread(dir, key, pinned, ...)`.
  - `moveThread(item, targetChannelId)`: calls `api.moveThread(dir, key, targetChannelId, ...)`.
- Renders center swap:
  - `activeThread === undefined` → `<ChannelView ... />`
  - `activeThread.kind === "archived"` → `<ArchivedThreadView ... />` (on `onResumed(name, pending)`, stores `pendingSend` in a map keyed by `name` and switches to `{ kind: "live", name }`)
  - `activeThread.kind === "live"` → Live Thread view:
    - Breadcrumb top bar (`#channel › Title`, `⌘[` back, Pin/Unpin, Move channel, Archive/Close, `ViewSwitch` Chat/Terminal toggle, `workbenchControls`).
    - Existing `OverlapBanner`, `RelevanceBanner`, `RunBar`, plus `ChatView` (with `initialSend` if resumed and `onOpenVisual={(id, title) => link.openVisual({ id, title, session: name, dir, source: id, at: Date.now() })}`) and `TerminalView` underneath (preserving every existing chat/terminal capability!).
    - If a live thread disappears (killed externally or finished shell), automatically resolves to its archived `Conversation` if one exists, else returns cleanly to `ChannelView`.
- Populates `props.actions` (`PaneActions`) so `⌘N`, `Toggle View`, `Send Path to Session`, and browser `Send to session` keep working seamlessly.

- [ ] **Step 4: Verify TypeScript build**

Run: `cd app && bun run build`
Expected: Compiles cleanly with zero TypeScript errors.

- [ ] **Step 5: Commit**

```bash
git add app/src/components/ChatView.tsx app/src/components/ArchivedThreadView.tsx app/src/components/WorkspaceCenter.tsx
git commit -m "App: add ArchivedThreadView with reply-to-resume and center-swap WorkspaceCenter"
```

---

### Task 9: Wire Workspace Shell, Right-Side Workbench, Command Palette & Final Verification

**Files:**
- Modify: `app/src/components/Workbench.tsx:1270-1580`
- Modify: `app/src/components/Palette.tsx:1-62`
- Modify: `app/src/App.tsx:620-1001`

**Interfaces:**
- Consumes: `WorkspaceRail`, `ChannelSidebar`, `WorkspaceCenter`, `selectChannel`, `openThread`, `backToChannel`, `reconcileDeletedChannels`, `selectWorkspaceAt`, `channelsForWorkspace`, `sessionChannelId`.
- Produces: Complete Slack/Discord Mac app shell preserving mounted per-workspace `Workbench`, multi-server support, Home inbox + Assistant, and `⌘K` search across workspaces, channels, active threads, and archived threads.

- [ ] **Step 1: Update `app/src/components/Workbench.tsx` to support right-side collapsible workbench layout**

Add optional `sidebar?: ReactNode` and `center?: ReactNode` props to `Workbench`:
- When `center` is supplied (project workspaces), render `.wb.wb-channels`:
  1. Left: `props.sidebar` (collapsible `ChannelSidebar`).
  2. Middle: `<div className="wb-center">{props.center}</div>` (flex: 1, full height).
  3. Right (only visible when `treeOpen || showEditor`): resizable `<Splitter axis="x" />` + `<div className="wb-right-panel">` holding existing Files tree (when `treeOpen`) and existing Editor/Browser/Visuals pane (when `showEditor`).
- Keep existing `Workbench` rendering intact for Home (`i === 0`) or whenever `center` is omitted so `Welcome`, `HomeList`, and `AssistantGroup` work cleanly.

- [ ] **Step 2: Upgrade `app/src/components/Palette.tsx` (`⌘K`)**

Extend `Palette` to index and search:
1. Open workspaces (`#workspace`)
2. Channels across connected workspaces (`#bugs · characterquilt`)
3. Live active threads (`Fix login timeout · #bugs · characterquilt`)
4. Archived threads in open workspaces (fetched lazily on open via `api.conversations`)
Selecting any item navigates directly to that workspace, channel, and thread.

- [ ] **Step 3: Wire `app/src/App.tsx`**

1. Replace the top horizontal `.topbar` `.ptabs` bar with the far-left `<WorkspaceRail>` inside `.app-shell`:
   - Left: `<WorkspaceRail>` (Home + workspaces + `+` + Usage/Servers/Settings).
   - Right column: `<UpdateBars>` + mounted `<Workbench>` per tab + `<StatusBar>`.
2. Pass `<ChannelSidebar>` and `<WorkspaceCenter>` into every project tab (`i > 0`), and render Home's sidebar (`ChannelSidebar mode="home"`) + `Welcome` (`HomeList` + recent projects) when `i === 0`.
3. Update `pickSession(link, name)` so clicking any session from Home, Assistant, or `⌘K` opens that session's parent workspace (`s.workspaceDir ?? s.dir`), selects its channel (`sessionChannelId(s, link.channels, wsDir)`), and opens `{ kind: "live", name }`!
4. Wire new commands in `actionFor.current`:
   - `"back-to-channel"` (`⌘[`): calls `backToChannel(layout, layout.active)`.
   - `"workspace-1"`..`"workspace-9"` (`⌘1`–`⌘9`): calls `selectWorkspaceAt(layout, n - 1)`.
5. Add a `useEffect` watching `link.channels` updates to run `reconcileDeletedChannels` so any window currently viewing a deleted channel falls back cleanly to `#general`.
6. Pass the compact Workbench toggle controls (`Files`, `Editor`, `Browser`) into `WorkspaceCenter` so they sit neatly on the right side of the channel/thread top bar (instead of a separate full-width top bar).

- [ ] **Step 4: Run full automated test suites and production build**

Run:
1. `bun test` (from worktree root — runs all server tests)
2. `cd app && bun test src` (runs all Mac app unit tests)
3. `cd app && bun run build` (`tsc --noEmit && vite build`)

Expected: Every server test, every Mac unit test, and TypeScript + Vite build pass with 0 errors.

- [ ] **Step 5: Run live end-to-end verification**

Start a local isolated `blimpd` + `app` dev server (or Playwright smoke test) and verify:
- Workspace rail renders Home + project folders; switching workspaces keeps open editor/browser tabs mounted.
- Channel sidebar renders `#general` + custom channels only (no threads in sidebar); create, rename, reorder, and delete channel (confirming threads move to `#general`).
- Channel top bar `Threads` (`🧵`) and `Pins` (`📌`) popovers list active and pinned threads accurately.
- Typing `@neon ...` or `@opus ...` in channel composer launches a session thread and jumps straight into it; `⌘[` returns to channel feed.
- Unavailable `@model` shows inline error + Models settings shortcut without losing draft text.
- Archiving an idle thread is immediate; archiving a working/waiting thread prompts to confirm.
- Clicking an archived thread shows loading skeleton then full read-only history without spawning a `zmx` session; replying wakes/resumes it cleanly.
- Home quick-answers, global Assistant, conflict/relevance banners, and right-side collapsible Workbench all work cleanly.

- [ ] **Step 6: Commit**

```bash
git add app/src/components/Workbench.tsx app/src/components/Palette.tsx app/src/App.tsx
git commit -m "App: wire WorkspaceRail, channels shell, right workbench, and multi-entity palette"
```
