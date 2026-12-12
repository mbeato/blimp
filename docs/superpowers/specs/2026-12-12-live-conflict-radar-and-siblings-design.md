# Live Conflict Radar & Active Siblings Whiteboard (V1)

Date: 2026-12-12. Status: design.

Scope: `blimpd` (`src/`) and the Mac app (`app/`). Zero LLM calls, zero new daemons, zero new MCP servers. Works uniformly across **Claude Code, GLM, Codex, and Antigravity**.

## Goal

Give live coding sessions across all harnesses **real-time situational awareness** inside the same git repository so parallel sessions stop silently colliding on files or drifting into merge conflicts — without adding noisy agent-to-agent chat rooms or per-turn token bloat.

*(Complements `recense-next`: `recense-next` handles long-term episodic memory after sessions end; this handles live working state while sibling sessions are actively running.)*

## Architecture Overview

`blimpd` already sits in the live lifecycle of every harness via `blimpd hook` (`UserPromptSubmit`, `PostToolUse`, `Stop` in Claude Code, `blimpd hook codex` in Codex, and `claude-parity/hooks/adapter.py` in Antigravity) and already resolves git checkouts and worktrees in `src/work.ts`.

V1 splits work cleanly into **background computation in the daemon** and **sub-millisecond reads in the hook**:

1. **Hook records live edits (`src/hooks.ts`):** on `PostToolUse`, when a write/edit tool runs (`Edit`, `Write`, `MultiEdit`, `NotebookEdit`, or Codex `apply_patch`), `writeHookStatus()` appends the normalized file path to a small per-session `touchedFiles` ring inside `~/.blimp/status/<session>.json` (no cross-process locks, <1 ms).
2. **Daemon builds the whiteboard (`src/siblings.ts`, `src/server.ts`):** a background loop (every 15 s) groups all active sessions by canonical repo root (`work.main ?? work.root` from `src/work.ts` so main checkouts and linked worktrees share one repo key), merges hook-recorded edits with fast cached `git status` / `git diff --name-only HEAD`, runs `git merge-tree --write-tree` across sibling branches (every 60 s, zero working-tree side effects), and atomically writes `~/.blimp/whiteboard.json` (mode `0600`).
3. **Hook injects compact context only when useful (`src/hooks.ts`):**
   - On `UserPromptSubmit`: reads `~/.blimp/whiteboard.json` (<0.5 ms). If active siblings exist in the same repo **and** the sibling/overlap fingerprint changed since the last injection for this `sessionId`, emits one compact `hookSpecificOutput.additionalContext` block (~100–200 tokens max). Otherwise prints nothing.
   - On `PostToolUse` (write/edit tools only): if the edited file overlaps with a live sibling in the same repo and hasn't been warned yet for `(sessionId, sibling, file)`, emits a 2-line advisory collision warning via `hookSpecificOutput.additionalContext`. Never blocks or denies the edit.
4. **UI & CLI surface (`src/sessions.ts`, `src/overview.ts`, `app/`):** `Session` carries optional `overlaps?: Overlap[]` and `siblings?: number` from the in-memory whiteboard; Mac sidebar/HomeList and `blimpd overview` show an amber overlap/conflict indicator with a jump-to-sibling action.

All three harnesses already accept the exact same JSON stdout envelope:
```json
{
  "hookSpecificOutput": {
    "hookEventName": "UserPromptSubmit",
    "additionalContext": "..."
  }
}
```
Verified live: native in Claude Code and Codex (`~/.codex/hooks.json`), and translated cleanly by `claude-parity/hooks/adapter.py` (`PreInvocation` and stashed `PostToolUse` → `PostInvocation`) in Antigravity.

## Data Contracts

### Per-session status additions (`~/.blimp/status/<session>.json`, `src/hooks.ts`)

Preserved across events for the same `sessionId` (reset when `sessionId` changes):
```ts
touchedFiles?: { path: string; at: number }[]; // capped at 40 newest, pruned after 4h
whiteboardHash?: string;                      // last injected UserPromptSubmit sibling hash
whiteboardAt?: number;                        // ms timestamp of last injection
warnedOverlaps?: string[];                    // capped at 50 keys: "<sibling>:<relPath>"
```

### Whiteboard snapshot (`~/.blimp/whiteboard.json`, mode `0600`, `src/siblings.ts`)

```ts
export type OverlapKind = "same-checkout" | "file-overlap" | "merge-conflict";

export type Overlap = {
  with: string;           // sibling zmx session name
  withTitle: string;
  withHarness: Harness;
  withBranch?: string;
  kind: OverlapKind;
  files: string[];        // up to 8 repo-relative paths
  at: number;
};

export type SiblingEntry = {
  name: string;
  harness: Harness;
  title: string;
  branch?: string;
  worktree?: boolean;
  state: State;
  updatedAt: number;
  note?: string;          // 1-line note from notes.ts when available
  files: string[];        // up to 8 repo-relative paths
};

export type SessionWhiteboard = {
  repoKey: string;
  repoName: string;
  siblings: SiblingEntry[];
  overlaps: Overlap[];
};

export type Whiteboard = {
  updatedAt: number;
  bySession: Record<string, SessionWhiteboard>;
};
```

### `Session` additions (`src/sessions.ts`)

```ts
overlaps?: Overlap[];     // present only when non-empty
siblingCount?: number;    // count of active siblings in same repo (omitted when 0)
```

### Config toggle (`~/.blimp/config.json`)

- Enabled by default (`siblings !== false`). Setting `{"siblings": false}` disables hook injection while keeping `blimpd siblings` / sidebar display optional or disabled cleanly (same pattern as `{"names": false}` in `src/notes.ts`).

## Overlap Detection Rules (`src/siblings.ts`)

### Active sibling eligibility
- Live zmx session (`kind !== "shell"`, `kind !== "run"`, `!assistant`), with a resolved git `repoKey = work.main ?? work.root`.
- Last activity (`updatedAt ?? stateSince ?? created * 1000`) within **4 hours** (`ACTIVE_WINDOW_MS`).
- Excludes self (`other.name !== s.name` and `other.sessionId !== s.sessionId`).

### Touched files per checkout
- Union of:
  1. `touchedFiles` recorded by `blimpd hook` (resolved relative to `work.root`, filtered to paths inside `work.root`), and
  2. Background git scan (cached 30 s per checkout, `git -c core.fsmonitor=false status --porcelain=v1 --untracked-files=normal` + `git -c core.fsmonitor=false diff --name-only HEAD`, 2 s timeout, capped at 40 files).
- **Noise filter for direct file-overlap warnings:** ignore `.git/`, `node_modules/`, lockfiles (`package-lock.json`, `bun.lock`, `pnpm-lock.yaml`, `yarn.lock`, `Cargo.lock`, `uv.lock`), and `notes/` handoff markdown so routine installs and handoffs don't spam alerts. *(Real merge conflicts in those files are still caught by `git merge-tree`.)*

### Collision detectors
1. **`same-checkout` (highest urgency):** two active sessions share the exact same `work.root` AND both touched the same non-ignored file.
2. **`file-overlap` (advisory):** two active sessions share `repoKey` across different linked worktrees AND both modified the same repo-relative file.
3. **`merge-conflict` (predictive):** for pairs of active sessions in the same `repoKey` on distinct branches (excluding detached HEAD / identical branch), run `git -c core.fsmonitor=false merge-tree --write-tree <branchA> <branchB>` in `repoKey` every 60 s (capped at 10 pairs per repo, 3 s timeout).
   - Exit code `1`: parse conflicting paths from stdout (`CONFLICT (...): ... in <path>`) and attach `kind: "merge-conflict"` to both sessions.
   - Git < 2.38 (unknown `--write-tree` flag): gracefully skip merge-tree checks and keep file-overlap detection running.

## Context Injection Format & Anti-Spam Rules (`src/hooks.ts`)

### 1. `UserPromptSubmit` — Active Siblings Whiteboard
- Skip if: `siblings` disabled in config, `whiteboard.json` missing or >5 min stale, subagent call (`ev.agent_id`), no active siblings in same repo, or `whiteboardHash` matches `prev.whiteboardHash` (unless >30 min elapsed since `prev.whiteboardAt` and overlaps exist).
- Hard cap: **900 characters (~225 tokens)**, at most **5 most-recent siblings**, at most **4 files per sibling**:
  ```text
  [blimp: active siblings in characterquilt-app]
  - codex-1804 (Codex, eng-1514, 2m ago): GTM qualification — editing backend/gtm/qualify.py, tests/test_qualify.py
  - agy-1812 (Antigravity, retire-staging, 9m ago): Retire staging — editing .github/workflows/deploy-staging.yml
  OVERLAP: codex-1804 (Codex, eng-1514) also modified backend/gtm/qualify.py.
  Avoid overlapping edits or inspect with `blimpd read <session>`.
  ```

### 2. `PostToolUse` — Instant File-Collision Alert
- Trigger **only** when:
  - `!ev.agent_id` (main thread only; never spam subagents)
  - `tool_name` is `Edit`, `Write`, `MultiEdit`, `NotebookEdit`, or `apply_patch`
  - Extracted repo-relative path matches a file in `whiteboard.bySession[session].siblings` (ignoring lockfiles/`notes/`)
  - Key `${sibling.name}:${relPath}` is NOT already in `prev.warnedOverlaps`
- Emits a single 2-line advisory alert (never blocks the tool):
  ```text
  [blimp: file overlap] Live Codex session "codex-1804" (branch eng-1514, 2m ago) also edited backend/gtm/qualify.py. Inspect with `blimpd read codex-1804` or coordinate to avoid merge conflicts.
  ```
- Appends `${sibling.name}:${relPath}` to `warnedOverlaps` (capped at 50) so repeated edits to the same file warn at most once.

## CLI, HTTP & Mac UI Surface

### CLI & HTTP
- **`GET /sessions`:** includes optional `overlaps` and `siblingCount` on each `Session` (read from in-memory `whiteboard`, zero extra latency).
- **`blimpd overview` (`src/overview.ts`):** appends `| overlaps: <name> (<n> files)` or `| merge conflict: <name> (<files>)` to `sessionLine()` when `s.overlaps?.length` is present.
- **`blimpd siblings [session]` (`src/main.ts` + `src/siblings.ts`):** prints active siblings, touched files, and detected overlaps for the current session (`$ZMX_SESSION`) or named session, usable directly by agents or Max.

### Mac App UI (`app/`)
- **`HomeList.tsx` & sidebar session row:** when `s.overlaps?.length` is non-empty, render a compact amber pill (`Overlap` / `Conflict`) next to the branch/PR area with a hover tooltip listing sibling name, harness, branch, and file paths.
- **Dismissible conflict strip in `ChatView.tsx` / `TerminalPane.tsx`:** shown **only** when the active session has an entry in `s.overlaps` — one compact amber line naming the colliding sibling(s) and files, with a **Switch to `<sibling>`** button. Zero UI chrome when there are no overlaps.
- **Settings toggle:** add a simple "Cross-session overlap awareness" checkbox in `SettingsDialog.tsx` backed by `config.json` (`siblings`).

## Security & Performance Guardrails
- `whiteboard.json` stored at `~/.blimp/whiteboard.json` (`0600`), added to `secretPaths()` in `src/files.ts` and `SECRET_FILES` in `src/assistant.ts` (never exposed over `/fs` routes).
- Hook hot path does **zero `git` spawns, zero HTTP calls, and zero LLM calls** — only one local `readFileSync` of `whiteboard.json` (~0.3–1 ms). All failures fail open (exit 0, silent stdout).
- All `git` subprocesses run with `-c core.fsmonitor=false`, `stdin: "ignore"`, and strict 2–3 s timeouts.

## Testing Plan
1. **Unit & git integration tests (`test/siblings.test.ts`):**
   - Groups main checkout + linked worktree under one `repoKey`; ignores non-git folders, shells, assistant, and sessions idle >4 h.
   - Detects `same-checkout` vs cross-worktree `file-overlap`; filters lockfiles and `notes/`; never self-matches.
   - Live `git merge-tree --write-tree` test in a temp repo: cleanly distinguishes conflicting branches (extracting exact paths) from non-conflicting branches.
   - Enforces 900-char prompt budget with 10 siblings / 20 files.
2. **Hook tests (`test/hooks.test.ts`):**
   - `UserPromptSubmit` injects once, stays silent when `whiteboardHash` is unchanged, and re-injects when sibling files/overlaps change.
   - `PostToolUse` warns once per `(sibling, file)` on Claude `Edit`/`Write` and Codex `apply_patch`; stays silent on repeat edits, subagent calls (`agent_id`), lockfiles, and `siblings: false`.
   - Missing, corrupt, or >5-min stale `whiteboard.json` fails open silently.
3. **Overview & UI tests (`test/overview.test.ts`, Mac app component/E2E test):**
   - `overviewText()` includes overlap/conflict indicator.
   - Mac app renders amber pill + jump button when `overlaps` is present and zero extra chrome when absent.

## Explicit Non-Goals for V1 (Deferred to V2/V3)
- Cross-model `blimpd send` and 1-click "Hand off to Codex/Gemini/Claude" (V2).
- Cheap LLM relevance classifier for semantic "did you know?" pings between non-overlapping files (V3 — add only after V1 proves high signal and zero noise).
- Hard blocking/locking of file edits (advisory warnings only).
