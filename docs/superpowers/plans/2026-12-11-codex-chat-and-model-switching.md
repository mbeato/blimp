# Codex Chat View & OpenAI Model Switching Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enable Blimp's Chat view for Codex sessions and add dynamically discovered OpenAI/Codex models (plus per-model `Ultra` effort) to Blimp's model and effort switchers.

**Architecture:** Mirror Antigravity's read-only store + log parser pattern (`src/codex.ts` + `src/codexchat.ts`), plug Codex into `src/models.ts`, `src/kinds.ts`, `src/handoff.ts`, `src/threads.ts`, `src/switcher.ts`, `src/sessions.ts`, and `src/chatsocket.ts`, and extend the Mac app's `ModelPicker`, `EffortPicker`, and `chatview.ts` to support the `"codex"` harness and `"ultra"` effort level.

**Tech Stack:** Bun + TypeScript (`bun:sqlite` for read-only `~/.codex/state_5.sqlite`), React + TypeScript + Vite + Playwright (`app/`).

**Spec:** `docs/superpowers/specs/2026-12-11-codex-chat-and-model-switching-design.md`

## Global Constraints

- Keep existing `POST /sessions` validation intact (`test/server.test.ts` checks `POST /sessions` rejecting `codex` + `resume`/`model`/`effort`).
- Include OpenAI/Codex in `GET /models` and allow switching into `codex` only when `codex` is installed AND `auth.json` exists.
- Never modify `ios/` or write to `~/.codex/` (all reads from `state_5.sqlite` are `{ readonly: true }`).
- Never include `Co-Authored-By` in git commit messages.
- Run server tests with `env HOME=/tmp/blimp-test-home bun test ...`.

---

### Task 1 (Wave 1): Codex store, rollout parser, launch flags, and model catalog

**Files:**
- Create: `src/codex.ts`
- Create: `src/codexchat.ts`
- Modify: `src/kinds.ts`
- Modify: `src/models.ts`
- Create: `test/codex.test.ts`
- Create: `test/codexchat.test.ts`
- Modify: `test/models.test.ts`, `test/kinds.test.ts`

**Key Interfaces:**
- `src/codex.ts`:
  - `codexDir(home?: string): string`
  - `codexModels(dir?: string): { slug: string; label: string; efforts: EffortLevel[] }[]`
  - `codexModelLabel(model: string | undefined): string | undefined`
  - `codexSummary(id: string, dir?: string): CodexSummary | undefined` (`{ id, rolloutPath, cwd, title, model, effort, tokensUsed, updatedAt }`)
  - `codexFindSessionForCwd(cwd: string, createdMs: number, dir?: string): CodexSummary | undefined`
  - `codexTranscriptPath(id: string, dir?: string): string | undefined`
- `src/codexchat.ts`:
  - `newCodexScan(dir: string): ChatScan`
  - `codexMessagesFromLine(line: string, s: ChatScan): ChatMessage[]`
- `src/kinds.ts`:
  - `launchFor("codex", resume, home, file, browser, opts)` supports `opts.model`, `opts.effort`, `resume` (`exec codex "$@"` with MCP `-c` flags, `-m <model>`, `-c model_reasoning_effort="<effort>"`, and `resume <id>` when `resume` is set).
  - `pillFor("codex", model)` returns `{ harness: "codex", text: short ? "Codex · " + short : "Codex" }`.
- `src/models.ts`:
  - `SwitchHarness = "claude" | "glm" | "antigravity" | "codex"`
  - `EffortLevel = "low" | "medium" | "high" | "xhigh" | "max" | "ultra"`
  - `SwitchModelOption` gains optional `efforts?: EffortLevel[]`.
  - `listSwitchModels` includes `{ harness: "codex", label: "OpenAI", options }` when `codex` is installed AND signed in (`codexAuth(home)` exists).
  - `effortsForModel(harness, model, home)` and `clampEffort(effort, harness, supported?)` clamp `"ultra"` → `"max"` on non-ultra models/harnesses.

---

### Task 2 (Wave 2): Server Codex chat integration, handoff, switcher, sessions, and sockets

**Files:**
- Modify: `src/handoff.ts` (`codexReplyEvent`)
- Modify: `src/threads.ts` (`"codex"` harness + `newCodexScan`)
- Modify: `src/switcher.ts` (`"codex"` strategy, per-model effort clamping, positional prompt, `codexTranscriptPath`, `codexReplyEvent`)
- Modify: `src/sessions.ts` (`chatable("codex") === true`, `/\bcodex\b/.test(z.cmd)` detection, `codexSummary` enrichment for `title`, `model`, `effort`, `transcript`, `context`, `updatedAt`)
- Modify: `src/chatsocket.ts` (`isCodex`, `logFile`, `scanFor`, `served`, `"Codex"` asking label, skip Claude/agy screen scrape for Codex)
- Modify: `test/sessions.test.ts`, `test/threads.test.ts`, `test/switcher.test.ts`, `test/switch-integration.test.ts`

---

### Task 3 (Wave 3): Mac app Codex chat support, OpenAI picker group, and Ultra effort

**Files:**
- Modify: `app/src/lib/api.ts` (`"codex"` in `SwitchHarness`, `"ultra"` in `EffortLevel`, `efforts?: EffortLevel[]` on `SwitchModelOption`)
- Modify: `app/src/lib/chatdoc.ts` (`ultra: "Ultra effort"` in `EFFORT_LABELS`)
- Modify: `app/src/lib/chatview.ts` (`agentName` returns `"Codex"`, `chatPrompt` returns non-answerable waiting card for Codex `waiting` state)
- Modify: `app/src/components/ModelPicker.tsx` (`"codex"` harness family, `via handoff` across 3 families `claude|glm` vs `antigravity` vs `codex`, Codex active option matching)
- Modify: `app/src/components/EffortPicker.tsx` (`"ultra"` / `"Ultra"`, per-model effort lookup from `GET /models` matching active option's `efforts` first, else `res.efforts[harness]`)
- Modify: `app/src/components/ChatView.tsx` (pass `session` cleanly to `ModelPicker` & `EffortPicker`, Codex enabled for both)
- Modify: `app/src/lib/chatview.test.ts`, `app/src/lib/chatdoc.test.ts`, `app/src/components/EffortPicker.test.ts`, `app/e2e/chat.spec.ts`
