# Codex chat view and OpenAI models in the model & effort pickers

Date: 2026-12-11. Status: design.

Scope: `blimpd` (`src/`) and the Mac app (`app/`). The iPhone app (`ios/`) stays unmodified and read-compatible over `/sessions/<name>/chat`.

Builds on:
- `docs/superpowers/specs/2026-12-11-in-chat-model-switching-design.md` (in-place & handoff switching, stitched threads)
- Part 1 effort picker on branch `effort-picker`
- `docs/superpowers/specs/2026-12-10-mac-chat-view-design.md` (Stage 2: Codex outline)

## Goal

1. Enable Blimp's **Chat | Terminal** view for Codex sessions (`chatable("codex") === true`), reading Codex's rollout JSONL logs and local SQLite thread store (`state_5.sqlite`) to render messages, tool calls, titles, model pills, effort, context usage, and session cost.
2. Add **OpenAI / Codex** to the in-chat model and effort pickers—reading visible models and per-model effort levels dynamically from Codex's local `models_cache.json` (including `Ultra` on supporting GPT-6.x models), supporting in-place `codex resume` switches within Codex and handoff-backed stitched switches between Codex and Claude / GLM / Antigravity.

## Verified live on server (2026-12-11, `codex-cli 0.170.0`)

- `codex exec -m gpt-6-luna -c 'model_reasoning_effort="low"'` → `codex exec resume -m gpt-6-astra -c 'model_reasoning_effort="high"' <thread_id>` succeeded cleanly and updated `threads.model = "gpt-6-astra"` and `threads.reasoning_effort = "high"` in `~/.codex/state_5.sqlite`.
- `~/.codex/models_cache.json` lists available models (`visibility: "list"` vs `"hide"`) with `slug`, `display_name`, and `supported_reasoning_levels` (`low`, `medium`, `high`, `xhigh`, `max`, `ultra`).
- `~/.codex/state_5.sqlite` `threads` table stores `id`, `rollout_path`, `cwd`, `title`, `model`, `reasoning_effort`, `tokens_used`, `created_at_ms`, `updated_at_ms`, `archived`.
- Rollout JSONL (`~/.codex/sessions/YYYY/MM/DD/rollout-...-<id>.jsonl`) logs:
  - `event_msg` (`payload.type === "item_completed"`, `item.type === "UserMessage"`): clean user prompt text (without `AGENTS.md` wrapper messages).
  - `response_item` (`payload.type === "message"`, `role === "assistant"`): assistant `output_text`.
  - `response_item` (`custom_tool_call` / `function_call` & `custom_tool_call_output` / `function_call_output`): tool calls paired by `call_id`.
  - `turn_context`: `model`, `effort`, `cwd`.
  - `event_msg` (`token_count`): `info.total_token_usage`, `info.last_token_usage`, `info.model_context_window`.
  - `event_msg` (`task_complete`): `duration_ms`.

## Architecture & module plan

| Module | Role |
|---|---|
| `src/codex.ts` *(new)* | Reads Codex dir (`$CODEX_HOME` or `~/.codex`), auth check (`auth.json`), dynamic `models_cache.json` visible models + supported efforts (with fallback list), `codexModelLabel`, and read-only `state_5.sqlite` queries (`codexSummary(id)`, `codexFindSessionForCwd(cwd, createdMs)`, `codexTranscriptPath(id)` with sessions-dir scan fallback). |
| `src/codexchat.ts` *(new)* | Parses Codex rollout JSONL into `ChatMessage[]` (`newCodexScan`, `codexMessagesFromLine`) compatible with `chat.ts`'s `readLast` / `readAppended`, tracking model, effort, cumulative USD cost (via `usage/prices.ts`), tool call pairing, and turn `durationMs`. |
| `src/kinds.ts` | Updates `launchFor("codex", resume, ..., opts)` to support `-m <model>`, `-c model_reasoning_effort="<effort>"`, and `codex resume` (with MCP `-c` flags placed before `resume` or global options). Updates `pillFor("codex", model)` to return `"Codex · <short>"` when model is known (keeping `"Codex"` when absent). |
| `src/models.ts` | Extends `SwitchHarness` with `"codex"`, `EffortLevel` with `"ultra"`, adds optional `efforts?: EffortLevel[]` on `SwitchModelOption`, dynamically includes the `"OpenAI"` (`harness: "codex"`) group when `codex` is installed **and** signed in (`auth.json` exists), and clamps `"ultra"` down to `"max"` when targeting a model/harness that tops out at `max`. |
| `src/handoff.ts` | Exports `codexReplyEvent(line)` matching `item_completed` `UserMessage` with `MARK` (`{ asked: true }`) and assistant `response_item` `message` (`{ reply }`). |
| `src/threads.ts` | Adds `"codex"` to `ThreadSegment.harness` and selects `newCodexScan` in `readThreadHistory`. |
| `src/switcher.ts` | Supports `"codex"` in `switchStrategy` (Codex ↔ Codex is `"in-place"` via `codex resume`; Codex ↔ Claude/GLM/Antigravity is `"handoff"` / `"direct"`), uses per-model supported efforts for clamping, passes positional prompt for Codex handoff starts, resolves `codexTranscriptPath`, and watches with `codexReplyEvent`. |
| `src/sessions.ts` | Enables `chatable("codex") === true`, auto-detects `/\bcodex\b/.test(z.cmd)` in plain shells as `"codex"`, and enriches Codex sessions with `sessionId`, `transcript`, `title`, `model`, `effort`, `context`, and `updatedAt` from `codex.ts` + hook + `convMemo`. |
| `src/chatsocket.ts` | Adds `isCodex(s)` alongside `isAgy(s)`: resolves `codexTranscriptPath` / `newCodexScan`, treats brand-new Codex sessions (`isCodex(s)`) as empty chats (`served`), labels refusals `"Codex"`, and skips Claude/Antigravity screen draft scraping for Codex. |
| `app/src/lib/api.ts`, `chatdoc.ts`, `chatview.ts` | Adds `"codex"` to `SwitchHarness`, `"ultra"` to `EffortLevel` and `EFFORT_LABELS`, `efforts?: EffortLevel[]` to `SwitchModelOption`, `"Codex"` to `agentName`, and non-answerable waiting prompt card (`Open terminal`) in `chatPrompt` when a Codex session is `waiting`. |
| `app/src/components/ModelPicker.tsx`, `EffortPicker.tsx`, `ChatView.tsx` | Supports `"codex"` harness group & active-model matching, `via handoff` tagging across all three harness families (`claude`/`glm` vs `antigravity` vs `codex`), and per-model effort options (showing `Ultra` only on supporting models). |

## Contracts & edge cases

- **Signed-in gating:** `listSwitchModels` only includes the OpenAI / Codex group when `have.has("codex")` AND `existsSync(codexAuth(home))`. `resolveSwitchTarget("codex", ...)` throws `400` if Codex is not signed in.
- **Fallback models:** If `models_cache.json` is missing or invalid, fallback list is `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6.1-terra`, `gpt-6-astra`, `gpt-6-luna` (all with `low..max`, plus `ultra` on GPT-6.x except `gpt-6-luna`).
- **Missing hooks fallback:** If `hook.sessionId` and `convMemo[z.name]` are both empty for a Codex session, `listSessions` queries `codexFindSessionForCwd(z.dir, z.created * 1000)` to match the newest non-archived thread in that folder created at or after `z.created * 1000 - 5000`.
- **Effort clamping:** Effort ranking is `low < medium < high < xhigh < max < ultra`. When carrying effort to a target model/harness whose supported list doesn't contain it, pick the highest supported level below it (so `ultra` clamps cleanly to `max` on Claude, Antigravity, and `gpt-6-luna`).
- **Existing `POST /sessions` contract:** Unchanged—existing tests expecting `POST /sessions` to reject `codex` with `resume` / `model` / `effort` stay green; model/effort/resume on Codex is used via `POST /sessions/:name/switch` (using `overrideModelOnResume: true`).

## Testing

- Server unit tests: `test/codex.test.ts`, `test/codexchat.test.ts`, plus expanded `test/models.test.ts`, `test/kinds.test.ts`, `test/threads.test.ts`, `test/switcher.test.ts`, `test/switch-integration.test.ts`, `test/sessions.test.ts`.
- Mac app tests: `app/src/components/EffortPicker.test.ts`, `app/src/lib/chatview.test.ts`, `app/src/lib/chatdoc.test.ts`, and Chromium Playwright E2E tests in `app/e2e/chat.spec.ts` covering Codex chat view, OpenAI model group, `via handoff` tags, and `Ultra` effort.
