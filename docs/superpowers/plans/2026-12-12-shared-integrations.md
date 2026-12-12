# Shared Integrations Hub Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build Blimp's server-side shared MCP integration hub (`blimpd integration-mcp <id>` + automatic syncing to Claude, GLM, Codex, and Antigravity + Mac Settings → Integrations UI) and fix immediate model-pill updates on in-place model switches.

**Architecture:** One private store (`~/.blimp/integrations.json`, mode `0600`, blocked from `/fs`), one stdio MCP bridge handling both Streamable HTTP (JSON + SSE + session ID + auth headers) and local stdio commands, automatic config sync to Claude/GLM (`mcp.json`), Codex (`-c mcp_servers...`), and Antigravity (`~/.gemini/config/plugins/blimp-integrations/`), plus a write-only Settings UI with live connection testing.

**Tech Stack:** Bun + TypeScript (`src/`, `test/`), React + TypeScript + Vite + Playwright (`app/`).

**Spec:** `docs/superpowers/specs/2026-12-12-shared-integrations-design.md`

**Worktree:** `/tmp/blimp-integrations` (branch `shared-integrations`, isolated from `/Users/mbeato/blimp`).

---

### Task 1 (Wave 1): Server store, HTTP/stdio MCP bridge, harness sync, and security guards

**Files:**
- Create: `src/integrations/store.ts` (atomic `0600` store, validation, write-only `IntegrationView`, preserve-secrets upsert, toggle, remove)
- Create: `src/integrations/bridge.ts` (`runIntegrationMcp`, `testIntegration`, Streamable HTTP JSON/SSE + `Mcp-Session-Id` + auth headers, local stdio spawn + env + signal forwarding)
- Create: `src/integrations/sync.ts` (`syncIntegrations`, `syncAntigravityPlugin`, `codexIntegrationArgs`)
- Modify: `src/browser/mcp.ts` (`mcpConfig` merges enabled integrations alongside `blimp` and `blimp-browser`)
- Modify: `src/kinds.ts` (`launchFor("codex", ...)` appends `codexIntegrationArgs()`)
- Modify: `src/files.ts` (add `integrations.json` to `secretPaths()`)
- Modify: `src/assistant.ts` (add `"Read(~/.blimp/integrations.json)"` to `SECRET_FILES`)
- Modify: `src/main.ts` (add `integration-mcp <id>` subcommand)
- Modify: `src/server.ts` (add `GET /integrations`, `PUT /integrations/:id`, `PATCH /integrations/:id`, `DELETE /integrations/:id`, `POST /integrations/:id/test`, call `syncIntegrations()` at startup)
- Create: `test/integrations.test.ts` (store CRUD/redaction/validation, HTTP JSON+SSE+headers+401+timeout bridge, stdio env+disabled bridge, `testIntegration`, Claude/Codex/Antigravity sync, `/fs` refusal, and HTTP routes)

### Task 2 (Wave 2): Immediate model-label memory on in-place switches

**Files:**
- Modify: `src/threads.ts` (add `model?: { id: string; at: number }`, `threadModel`, `setThreadModel`)
- Modify: `src/switcher.ts` (call `setThreadModel` on swap completion, clear/update appropriately)
- Modify: `src/sessions.ts` (prefer `threadModel` when newer than latest reply timestamp for `Session.model` and `Session.pill`)
- Modify: `test/threads.test.ts`, `test/sessions.test.ts`, `test/switcher.test.ts`

### Task 3 (Wave 3): Mac app Settings → Integrations UI & E2E tests

**Files:**
- Modify: `app/src/lib/api.ts` (`IntegrationView`, `IntegrationInput`, `IntegrationTestResult`, API methods)
- Create: `app/src/components/IntegrationsSection.tsx` (per-server list, toggle, Test with result/error, Add/Edit Remote HTTP & Local Command forms preserving untouched secrets, Remove)
- Modify: `app/src/components/SettingsDialog.tsx` (mount Integrations section alongside Models & Secrets)
- Modify: `app/src/styles/app.css` (styles for `.integrations*` matching Settings tokens)
- Create: `app/e2e/integrations.spec.ts` (Playwright E2E tests against test `blimpd`: add remote + bearer token, add local + env, edit keeping secrets, toggle, Test pass/fail, remove)
