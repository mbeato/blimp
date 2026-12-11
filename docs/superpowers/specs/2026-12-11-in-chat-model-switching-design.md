# In-chat model and tool switching

Date: 2026-12-11. Status: design.

Scope: `blimpd` (`src/`) and the Mac app (`app/`). The iPhone app (`ios/`) is not modified; it stays read-compatible by receiving the stitched conversation stream over the existing chat WebSocket.

Note on the 2026-11-16 session-model ground rule (`docs/superpowers/specs/2026-11-16-session-model-design.md`): Blimp still never changes a running session's model automatically. This spec adds **user-initiated** switching from the chat composer's model indicator.

## Goal

Turn the read-only model label next to the attachment button in the Mac chat view into a model picker that supports both:

1. **Same-tool model switches** (for example, Claude Opus → Sonnet, Antigravity Neon → Hydrogen, GLM main → fast) in place, keeping the full conversation.
2. **Cross-tool switches in the same chat** (between Claude Code, Antigravity, GLM, and any custom kind built on the Claude Code or Antigravity harness) by having the current tool write a handoff note, swapping the underlying `zmx` session in place under the same session name, and stitching the logs into one continuous chat stream with a divider.

## Scope & non-goals

**In scope:**
- Built-in chat-capable kinds: `claude`, `antigravity`, `claude-glm`, plus any custom kinds in `~/.blimp/kinds.json` whose effective harness is `claude`, `glm`, or `antigravity` (`isClaudeKind` / `isAntigravityKind`).
- Mac app chat composer model picker, inline switching status banner, and stitched switch dividers with clickable handoff links.
- Server-side stitched history so Mac and iPhone both read the full conversation across switches on the same session name.

**Out of scope:**
- **Codex / OpenAI models:** OpenAI does not expose a native Anthropic Messages API endpoint (unlike Z.ai for GLM), and Codex does not yet have a Blimp chat view. Any user-configured Anthropic-compatible proxy added as a custom Claude-harness kind in `~/.blimp/kinds.json` joins the switcher automatically; native Codex chat remains a separate follow-up.
- **iPhone switcher UI:** The iPhone app keeps its existing input bar. Over `/sessions/<name>/chat`, it receives all stitched user/assistant/tool messages across segments automatically (and cleanly ignores the Mac's `notice` divider messages, matching existing `NoticeMessage` compatibility).
- **Effort picker** and switching **worker** or **non-chat** sessions (`shell`, `run`, `codex`, non-chat custom kinds).

## Pre-implementation live server checks

Before writing implementation code, run three quick checks on the real server (`claude1`) and record the results in the implementation plan:

1. **Claude same-tool switch:** Does `claude --resume <id> --model <m>` override the conversation's model cleanly, or must live Claude switches type `/model <m>` into the PTY and confirm Claude Code's warm-cache confirmation prompt?
2. **Claude ↔ GLM cross-provider resume:** Because both run the Claude Code harness and write `~/.claude/projects/<dir>/<id>.jsonl`, does resuming a Claude session under `claude-glm` (and vice versa) succeed, or do Anthropic / Z.ai reject foreign thinking-block signatures?
3. **Antigravity same-tool switch:** Does `agy --resume <id> --model <m>` resume the conversation on the new model cleanly (and write the new model into subsequent `PLANNER_RESPONSE` lines)?

The server design routes every switch through a single strategy selector (`switchStrategy`) supporting both primitives—**in-place switch** (command or resume) and **handoff + swap**—so the verified check results plug directly into the routing table without changing any API or UI contract.

## Architecture overview

The core choice is **Approach 1: in-place session swap behind the same session name**.

When a cross-tool switch finishes writing its handoff note, `blimpd` records the finished segment in `~/.blimp/threads.json` keyed by `session.name`, marks `session.name` as swapping, kills the old `zmx` session, and immediately starts the new tool using `startSession(dir, { name, exact: true, ... })`. Because `session.name` never changes:
- The sidebar keeps one row, preserving split layout, tab order, unread state, `@name` mentions, and remembered Chat/Terminal view.
- `/sessions/<name>/chat` stays open across the swap and serves the stitched history (prior segments + dividers + current live log) to both Mac and iPhone.
- `/sessions/<name>/attach` treats the swap as a detach rather than session end, so Terminal view reattaches automatically to the new tool.

### New and modified modules

| Module | Role |
|---|---|
| `src/models.ts` *(new)* | Builds the available switcher catalog (`GET /models`) from installed kinds, `~/.blimp/kinds.json`, and known model families; validates `(kind, model)` targets. |
| `src/threads.ts` *(new)* | Persists `~/.blimp/threads.json` (segment chain + preserved chat title per `session.name`, mode `0600`) and reads stitched history across prior segments and the live log. |
| `src/switcher.ts` *(new)* | Owns the per-session switch state machine (`writing` → `swapping` → idle / `failed`), runs handoff + in-place swap or in-place model change, handles cancel and startup-failure recovery, and exposes `isSwapping(name)` / `switchView(name)`. |
| `src/handoff.ts` | Generalizes handoff prompt + transcript watching so `switcher.ts` can trigger a handoff from either Claude/GLM or Antigravity transcripts without breaking existing `POST /sessions/:name/handoff`. |
| `src/antigravity.ts` | Updates `antigravityModel()` to scan the tail of `transcript.jsonl` for the **latest** `PLANNER_RESPONSE` model instead of only the first 64 KB. |
| `src/kinds.ts` | Adds an internal `overrideModelOnResume?: boolean` option to `launchFor()` so `switcher.ts` can pass `--model` alongside `--resume` (while `POST /sessions` keeps rejecting `resume + model` so existing API contracts and tests stay unchanged), and allows `claude-glm` to accept an explicit model override (e.g., `glm.model` vs `glm.fast`). |
| `src/sessions.ts` | Preserves a session entry in `listSessions()` while `isSwapping(name)` is true, attaches `switch?: SwitchView` and preserved thread title, and prunes `threads.json` when a session permanently ends. |
| `src/chatsocket.ts` | Holds the socket open while `isSwapping(name)` is true, loads stitched history via `threads.ts`, and reloads when `sessionId`, `harness`, or thread segment count changes. |
| `src/terminal.ts` | Closes with `4001` (`detached`) instead of `4000` (`ended`) if `proc.exited` fires while `isSwapping(name)` is true. |
| `src/chat.ts` | Extends `NoticeMessage` with `kind: "switch"` and optional `file?: string` (handoff note path). |
| `src/server.ts` | Adds `GET /models`, `POST /sessions/:name/switch`, and `DELETE /sessions/:name/switch`, and rejects `POST /sessions/:name/answer` / chat `input` while a switch is active. |
| `app/src/components/ModelPicker.tsx` *(new)* | Grouped dropdown replacing the static model span in `ChatView.tsx`. |
| `app/src/components/ChatView.tsx` | Integrates `ModelPicker`, inline switching/error banner, and composer lock during switch. |
| `app/src/components/ChatMessageView.tsx` | Renders `role: "notice", kind: "switch"` as a horizontal divider with model label and clickable handoff note link. |
| `app/src/lib/api.ts`, `app/src/lib/chat.ts`, `app/src/styles/app.css` | Client types, API helpers (`models()`, `switchSession()`, `cancelSwitch()`), and styles. |

## API & data contracts

### 1. Model catalog: `GET /models`

Returns the server's currently available switcher groups (filtered to chat-capable kinds that are installed and configured):

```ts
export type SwitchModelOption = {
  kind: string;       // e.g. "claude", "antigravity", "claude-glm", or custom kind id
  model?: string;     // explicit model id/alias passed to launchFor or /model; omitted for fixed custom kinds
  label: string;      // short menu label, e.g. "Opus", "Neon", "GLM 5.3"
  pill: string;       // expected pill text, e.g. "Claude · Opus", "AGY · Neon", "GLM 5.3"
};

export type SwitchModelGroup = {
  harness: "claude" | "glm" | "antigravity";
  label: string;      // "Claude", "Antigravity", "GLM"
  options: SwitchModelOption[];
};

// GET /models response:
{ groups: SwitchModelGroup[] }
```

Built-in options (included only when the underlying kind is available):
- **Claude (`claude`):** `fable` ("Fable"), `opus` ("Opus"), `sonnet` ("Sonnet"), `haiku` ("Haiku"), plus any custom kind with `harness === "claude"`.
- **Antigravity (`antigravity`):** `gemini-4-neon` ("Neon"), `gemini-4-hydrogen` ("Hydrogen"), `gemini-4-carbon` ("Carbon"), plus any custom kind with `harness === "antigravity"`.
- **GLM (`claude-glm`):** configured `glm.model` (default `GLM-5.3`) and configured `glm.fast` (default `GLM-5.3-Flash`, if distinct), plus any custom kind with `harness === "glm"`.

### 2. Switch routes

- **`POST /sessions/:name/switch`**
  - Body: `{ kind: string; model?: string; skipHandoff?: boolean }`
  - Validation (400/404/409):
    - `404` if session does not exist.
    - `400` if session is not chat-capable (`!chatable`), is a worker (`s.worker`), or target `(kind, model)` is unknown/unavailable or fails model-name regex (`^[A-Za-z0-9._\[\]-]{1,60}$`, not starting with `-`).
    - `409` if session is currently `working`, `waiting` on a prompt, or already has a switch in progress (`writing` / `swapping`).
    - No-op (`200 { status: "unchanged" }`) if session is already running the requested `(kind, model)`.
  - Response: `202` with `SwitchView`.
- **`DELETE /sessions/:name/switch`**
  - Cancels an active switch in `writing` state (interrupts the handoff reply via `interrupt()` and clears state) or clears a `failed` switch banner.
  - Returns `409` if the switch is already in the brief `swapping` phase.
  - Returns `204` on success.

### 3. Live switch state on `Session`

```ts
export type SwitchState = "writing" | "swapping" | "failed";

export type SwitchView = {
  state: SwitchState;
  targetKind: string;
  targetModel?: string;
  targetLabel: string; // e.g. "AGY · Neon"
  mode: "in-place" | "handoff" | "direct";
  error?: string;      // set when state === "failed"
};
```

`Session.switch?: SwitchView` is included in `GET /sessions` and `/events` WebSocket snapshots.

### 4. Persisted thread chain: `~/.blimp/threads.json`

Written atomically (temp file + rename, mode `0600`), keyed by `zmx` session name:

```ts
export type ThreadSegment = {
  kind: string;
  harness: "claude" | "glm" | "antigravity";
  model?: string;
  label: string;       // display label at time of switch, e.g. "Claude · Opus"
  sessionId?: string;  // conversation UUID, for log lookup or recovery
  logFile?: string;    // resolved path to finished transcript JSONL
  endedAt: number;     // epoch ms when switched away
  switchedTo: string;  // label of the next segment, e.g. "AGY · Neon"
  handoffFile?: string;// repo-relative path to handoff Markdown note, if written
};

export type ThreadNotice = {
  id: string;          // e.g. "sw-<epochMs>"
  at: number;          // epoch ms when same-tool switch completed
  text: string;        // e.g. "Switched to Claude · Sonnet"
};

export type ThreadRecord = {
  title?: string;      // original chat title preserved across swaps
  segments: ThreadSegment[];
  notices?: ThreadNotice[]; // inline notices for same-tool switches (interleaved by `at`)
};

export type ThreadsFile = Record<string, ThreadRecord>;
```

When `killSession(name)` is called by the user (explicit permanent close, not an internal swap) or when `listSessions()` prunes stale metadata for sessions neither live nor swapping, the session's entry is removed from `threads.json`.

### 5. Switch divider message in `ChatMessage`

Extend `NoticeMessage` in `src/chat.ts`:

```ts
export type NoticeMessage =
  | { id: string; at: number; role: "notice"; kind: "error" | "peer"; text: string; body?: string }
  | { id: string; at: number; role: "notice"; kind: "switch"; text: string; file?: string; inPlace?: true };
```

- Cross-tool / new-log switch divider: `{ id: "seg-<n>-switch", at: seg.endedAt, role: "notice", kind: "switch", text: "Switched to AGY · Neon", file: seg.handoffFile }`.
- Same-tool switch notice: recorded in `ThreadRecord.notices` when an in-place switch finishes, and interleaved chronologically by `at` as `{ id, at, role: "notice", kind: "switch", text: "Switched to Claude · Sonnet", inPlace: true }` so it survives reconnects/restarts and renders as a slimmer inline status line rather than a full handoff divider.

## Switch flows & state machine

### Strategy selection (`switchStrategy`)

Given current session `s` and target `(kind, model)` plus `skipHandoff`:

1. **Empty chat** (no messages in current log and no prior segments): **`direct`** — skip handoff, swap process in place with new `(kind, model)`.
2. **Same tool/provider** (`s.kind === kind`, different `model`): **`in-place`** — keep exact conversation, no handoff note:
   - `claude`: use `--resume <sessionId> --model <model>` swap if Live Check #1 passes; otherwise type `/model <model>` into the PTY and automatically confirm Claude Code's warm-cache prompt if it appears.
   - `antigravity`: in-place swap via `agy --resume <sessionId> --model <model>` (verified by Live Check #3).
   - `claude-glm`: in-place swap via `claude --resume <sessionId>` with the target GLM model env var.
3. **Different provider inside Claude Code harness** (e.g., `claude` ↔ `claude-glm` or custom Claude-harness kind):
   - If Live Check #2 confirms cross-provider resume succeeds without thinking-block errors and `!skipHandoff`: **`in-place`** resume swap.
   - Otherwise: **`handoff`** (or **`direct`** when `skipHandoff: true`).
4. **Cross-harness** (Claude-family ↔ Antigravity):
   - Default: **`handoff`** — ask current tool to write handoff note, then swap in place.
   - When `skipHandoff: true` (after a failed handoff): **`direct`** — save current segment, swap in place without a handoff note, and still show the switch divider.

### Cross-tool handoff + in-place swap sequence

1. **Pre-flight:** Validate `launchFor(targetKind, ...)` succeeds before changing anything. Capture the session's current `title`, `dir`, `kind`, `harness`, `model`, `sessionId`, and `logFile`.
2. **Write handoff (`state: "writing"`):**
   - Reuse `handoffText(new Date())` from `src/handoff.ts`, typed into the session PTY.
   - Poll the current tool's transcript (Claude JSONL via `chat.ts` or Antigravity JSONL via `agychat.ts`) every 500 ms until a reply arrives naming a newly written Markdown file under `notes/<date>/` (same `namedFile()` detection as `src/handoff.ts`), with a 3-minute timeout (shorter than standalone 20-minute handoff since the user is actively waiting in chat; configurable for tests).
   - Also fail fast if the session reports `StopFailure` (rate limit / billing error) or finishes its turn with no handoff file written.
3. **Swap in place (`state: "swapping"`):**
   - Lock `swapping.add(name)` and cache a snapshot of the session (keeping `name`, `dir`, preserved `title`, and `switch: { state: "swapping", ... }`).
   - Append the finished `ThreadSegment` to `~/.blimp/threads.json` (preserving `title` if not already set).
   - Kill the old `zmx` session (`killSession(name)` without pruning `threads.json`).
   - Start the new tool under the exact same name: `startSession(dir, { name, exact: true, kind: targetKind, run: targetLaunch })` with initial prompt `"Read <handoffFile> and do it"` (or no initial prompt when `skipHandoff: true` or empty chat).
   - Wait until the new session appears in `listSessions()` and remove `name` from `swapping` and active switch state.
   - Call `publishSessionsNow()` so connected apps immediately receive the new `kind`, `harness`, `model`, and `pill`.

### Keeping clients steady during `swapping`

- **`src/sessions.ts` (`listSessions`):** If `isSwapping(name)` is true and `name` is temporarily absent from `zmx list`, emit the cached session snapshot with `state: "working"` and `switch: { state: "swapping", ... }`. Once the new `zmx` session appears, apply the preserved `title` from `threads.json` whenever the new session's own title is empty or matches the auto-generated `"Read notes/..."` handoff prompt.
- **`src/chatsocket.ts` (`tick`):** If `find(d.name)` returns `undefined` while `isSwapping(d.name)` is true, skip closing `4000` and wait for the next tick. Once the swapped session appears (`s.sessionId !== d.session?.sessionId || s.harness !== d.session?.harness || threadRevisionChanged`), send `{ type: "reset" }` followed by `loadHistory(ws)` so the client immediately receives the stitched history + divider + new live stream.
- **`src/terminal.ts` (`proc.exited`):** Check `isSwapping(d.name)` alongside `sessionExists(d.name)`: if either is true, close with `4001` (`detached`) instead of `4000` (`ended`) so `TerminalView` automatically reattaches to the new `zmx` session.

## Stitched history loading (`src/threads.ts`)

When `chatsocket.ts` calls `loadHistory(ws)` for a session `name`:

1. Read `ThreadRecord` for `name` (if any).
2. Read up to `HISTORY` (200) messages from the current live log (if it exists), prefixing each message `id` with `s<segments.length>:` when the session has prior segments (keeping IDs unchanged for unswitched sessions).
3. If total messages < `HISTORY` and prior `segments` exist, walk backward through `segments` (`i = segments.length - 1` down to `0`):
   - Insert the segment's switch divider `NoticeMessage` (`id: "seg-<i>-switch"`, `at: seg.endedAt`, `text: "Switched to <seg.switchedTo>"`, `file: seg.handoffFile`).
   - Read up to the remaining budget from `seg.logFile` using the parser matching `seg.harness` (`chat.ts` for `claude`/`glm`, `agychat.ts` for `antigravity`), prefixing IDs with `s<i>:`.
   - If a prior segment's log file was manually deleted on disk, skip it gracefully without failing the whole chat—still render the switch divider so the timeline stays clear.
4. Send the combined chronological list as `{ type: "history", messages }`. Subsequent live messages from `readAppended()` get the current segment's `s<segments.length>:` prefix.

## Mac app UI design

### 1. Model picker (`app/src/components/ModelPicker.tsx`)

- Replaces `<span className="chat-ctx-model">{model}</span>` in `ChatView.tsx` (only for non-worker sessions where `session.chat` is true; non-chat/worker sessions keep plain text).
- Button displays `{model} ▾` (or `Switching…` while `session.switch?.state` is `"writing"` or `"swapping"`).
- Opens a compact upward popover menu anchored above the button:
  - Fetches `GET /models` on open (cached briefly per server link).
  - Orders groups so the session's current harness appears first, followed by other available harnesses.
  - Other-harness group headers include a muted `via handoff` tag (omitted when the chat has no messages yet, or for same-harness groups that switch via resume).
  - Active `(kind, model)` shows a checkmark; clicking it simply closes the menu. If the session is running an unrecognized or custom model ID not in `GET /models`, the picker still displays the active model cleanly on the button without breaking the menu.
  - Clicking another option calls `api.switchSession(session.name, { kind, model })`.
- Disabled with an explanatory tooltip when:
  - `session.state === "working"` → `"Wait for the reply to finish"`
  - `session.prompt` is present → `"Answer the prompt first"`
  - `session.switch?.state === "writing" | "swapping"` → `"Switching models…"`

### 2. Inline switching banner (`ChatView.tsx`)

Shown just above the composer while `session.switch` is present:
- `writing`: spinner + `Writing handoff for <targetLabel>…` + **Cancel** button (`DELETE /sessions/:name/switch`). Composer input is disabled.
- `swapping`: spinner + `Switching to <targetLabel>…` (Cancel disabled). Composer input is disabled.
- `failed`: error message (e.g., `Handoff failed: rate limit`) + **Switch without handoff** button (`POST /sessions/:name/switch` with `skipHandoff: true`) + **Cancel** button (`DELETE /sessions/:name/switch`).

### 3. Switch divider (`ChatMessageView.tsx`)

- For `role: "notice", kind: "switch"`:
  - Full divider (`!inPlace`): horizontal rule centered with `Switched to <target>` and, when `file` is present, a subtle clickable button/link (`View handoff`) that opens `file` via the existing chat file-link handler (`LinksContext`).
  - Slim inline notice (`inPlace: true`): muted single-line note `Switched to <target>`.

## Error handling & recovery

- **Handoff failure (rate limit, timeout, or reply without a handoff file):** Transitions switch state to `failed` with a plain error reason. The original session stays running untouched; the user can click **Switch without handoff** or **Cancel**.
- **Cancel during `writing`:** Marks switch cancelled, sends interrupt (`\x1b`) to the session PTY to stop the handoff reply, clears switch state, and leaves the original session intact.
- **Launch failure during `swapping`:** If `startSession` throws after `killSession` already stopped the old process, `switcher.ts` immediately attempts automatic recovery by restarting the previous `(kind, sessionId)` with `--resume` under the same `name`. If recovery succeeds, state moves to `failed` with `"Couldn't start <targetLabel> — restored previous session"`. If recovery also fails, state moves to `failed` with the saved handoff file path so no context is lost.
- **Concurrent requests:** Any chat `input`, `answer`, or second `POST /sessions/:name/switch` while `writing` or `swapping` returns an error (`"Switching models — try again in a moment"`).
- **Server restart:** `~/.blimp/threads.json` survives restarts, keeping stitched history and preserved titles intact. Ephemeral in-memory `writing` / `swapping` state does not persist across restarts, so a restarted `blimpd` never leaves a chat permanently stuck in `"Switching…"`.
- **Antigravity model detection fix:** `antigravityModel()` in `src/antigravity.ts` currently reads only the first 64 KB of `transcript.jsonl` and returns the first `PLANNER_RESPONSE` model. It is updated to read the last 64 KB (falling back to earlier chunks if needed) and return the **last** `PLANNER_RESPONSE` model so mid-chat Antigravity switches update `Session.model` and `Session.pill`.

## Testing strategy

1. **Live server verification (pre-implementation):** Run and record the three CLI checks on `claude1` (Claude `--resume --model` vs `/model`, Claude ↔ GLM resume compatibility, `agy --resume --model`).
2. **Server unit & integration tests (`test/`):**
   - `test/models.test.ts`: `GET /models` grouping, filtering unavailable kinds, custom kinds in `kinds.json`, target validation.
   - `test/threads.test.ts`: `threads.json` atomic persistence + `0600` perms, stitched history across 2 and 3 segments (Claude + Antigravity + GLM), 200-message cap walking backward, per-segment ID prefixing, missing log file resilience, title preservation.
   - `test/switcher.test.ts`: empty-chat direct switch, same-tool switch, cross-tool handoff + in-place swap (both Claude → Antigravity and Antigravity → Claude), cancel during `writing`, handoff failure → `skipHandoff` fallback, launch failure → automatic resume recovery, rejecting busy/asking/worker/overlapping requests.
   - `test/antigravity.test.ts`: `antigravityModel()` returning the latest model across a >64 KB transcript where the model changed mid-conversation.
   - `test/chatsocket.test.ts` & `test/terminal.test.ts`: socket stays alive / detaches cleanly during `isSwapping(name)` and reloads stitched history after swap.
3. **Browser E2E tests (`app/e2e/chat.spec.ts`):**
   - Model picker opens, groups current harness first, labels cross-tool groups `via handoff`, disables when working or prompting.
   - Same-tool switch updates composer badge and displays inline notice.
   - Cross-tool switch shows `Writing handoff…` banner + Cancel, then renders horizontal divider with clickable handoff note link and stitched messages above/below.
   - Failed handoff banner offers `Switch without handoff` and `Cancel`.
4. **Live server smoke test:**
   - Claude Opus → Claude Sonnet (same-tool)
   - Antigravity Neon → Antigravity Hydrogen (same-tool)
   - Claude → Antigravity → Claude (multi-hop cross-tool)
   - Verify stitched history renders cleanly in both Mac app and iPhone app, and Terminal view reattaches cleanly after each swap.
