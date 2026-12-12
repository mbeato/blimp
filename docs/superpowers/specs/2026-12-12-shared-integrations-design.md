# Shared Integrations Hub Across Claude, GLM, Antigravity, and Codex

Date: 2026-12-12. Status: design.

Scope: `blimpd` (`src/`) and the Mac app (`app/`). Also includes a small follow-up fix so in-place model switches update the model button immediately without waiting for the next reply.

## Goal

Let users configure MCP integrations once in Blimp Settings—whether remote Streamable HTTP MCP servers/OAuth gateways (such as Zapier MCP, Pipedream, Composio, Linear, Notion) or local stdio MCP commands—and automatically expose every enabled integration to **Claude Code, GLM, Antigravity, and Codex** without copying secrets into tool configs or losing connectors when switching models or Claude accounts.

## Architecture (Approach 1: Private Server Store + Local Blimp Bridge)

Every integration is stored once in `~/.blimp/integrations.json` (mode `0600`, blocked from `/fs` routes and worker/assistant secret read rules). Rather than writing tokens or tool-specific auth formats into each harness's config, Blimp exposes every enabled integration to all four harnesses as a uniform local stdio command:

```text
blimpd integration-mcp <id>
```

At runtime, `blimpd integration-mcp <id>` reads `~/.blimp/integrations.json` directly:
- **Remote HTTP (`kind: "http"`):** Bridges stdio JSON-RPC messages to the remote Streamable HTTP MCP endpoint via `fetch()`, attaching the saved Bearer token and custom headers, preserving `Mcp-Session-Id`, and handling both `application/json` and `text/event-stream` (SSE) responses.
- **Local Command (`kind: "stdio"`):** Spawns `[command, ...args]` with the saved private environment variables merged into `process.env`, pipes stdio through, and forwards `SIGTERM`/`SIGINT`/`SIGHUP` so no orphan processes remain.

### Wiring into all four harnesses

1. **Claude Code & GLM:** `src/browser/mcp.ts` (`mcpConfig`) merges all enabled integrations alongside `blimp` and `blimp-browser` into `~/.blimp/mcp.json` and `~/.blimp/browser/mcp.json` (rewritten at startup, browser gate start, and whenever integrations change).
2. **Codex:** `launchFor("codex", ...)` in `src/kinds.ts` appends `-c mcp_servers.<id>.command=...`, `.args=[...self, "integration-mcp", "<id>"]`, and `.env_vars=["ZMX_SESSION","BLIMPD_SOCKET"]` for every enabled integration.
3. **Antigravity (`agy`):** `syncAntigravityPlugin()` writes a Blimp-managed plugin under `~/.gemini/config/plugins/blimp-integrations/` (`plugin.json` + `mcp_config.json`) listing every enabled integration as `{ command, args }`. User-owned plugins and `~/.gemini/config/mcp_config.json` are never touched.

## Data & API contracts

### Server store (`~/.blimp/integrations.json`, mode `0600`)

```ts
export type IntegrationRecord =
  | {
      id: string;
      kind: "http";
      enabled: boolean;
      url: string;
      bearerToken?: string;
      headers?: Record<string, string>;
      updatedAt: number;
    }
  | {
      id: string;
      kind: "stdio";
      enabled: boolean;
      command: string;
      args: string[];
      env?: Record<string, string>;
      updatedAt: number;
    };
```

### HTTP routes (write-only secrets; never return token/header/env values)

- `GET /integrations` → `{ integrations: IntegrationView[] }`
  - `http`: `{ id, kind: "http", enabled, url, hasBearerToken: boolean, headerNames: string[], updatedAt }`
  - `stdio`: `{ id, kind: "stdio", enabled, command, args, envNames: string[], updatedAt }`
- `PUT /integrations/:id` → creates or updates an integration (omitted `bearerToken` / unchanged secret keys keep existing saved values; explicit `clearBearerToken: true` or `removeHeaders` / `removeEnv` removes them), syncs all harness configs, returns `IntegrationView`.
- `PATCH /integrations/:id` → `{ enabled: boolean }`, toggles enabled state, syncs all harness configs, returns `IntegrationView`.
- `DELETE /integrations/:id` → deletes integration, syncs all harness configs, returns `204`.
- `POST /integrations/:id/test` → runs a live `initialize` + `notifications/initialized` + `tools/list` round-trip through the same bridge logic with a 15-second timeout, returning `{ ok: true, tools: number, names: string[] }` or `{ ok: false, error: string }`.

### Validation & security rules

- `id`: `/^[a-z0-9][a-z0-9_-]{0,47}$/`, rejecting reserved names `"blimp"` and `"blimp-browser"`.
- `url`: valid `https://` URL, or `http://` only for `localhost`, `127.0.0.1`, or `[::1]`.
- Header names: valid HTTP token chars; env names: `/^[A-Za-z_][A-Za-z0-9_]{0,127}$/`; no NUL/CR/LF in values.
- `integrations.json` added to `secretPaths()` in `src/files.ts` (blocked from `/fs` read/write/list) and `SECRET_FILES` in `src/assistant.ts`.
- Disabled or deleted integration called mid-session returns a clean JSON-RPC error instead of hanging.

## Mac app UI

- New **Integrations** section in `SettingsDialog.tsx` (`app/src/components/IntegrationsSection.tsx`), per connected server.
- Shows each integration with enable/disable checkbox, name, type badge (`Remote` / `Local`), URL/command summary, write-only secret badges (`Bearer token: Set`, header/env names), **Test**, **Edit**, and **Remove** buttons, plus inline test result (`Connected — N tools` or error).
- Add / Edit form switches cleanly between **Remote MCP (URL)** and **Local MCP (Command)**, preserving existing saved secrets on edit unless replaced or cleared.

## Follow-up fix included: immediate model label on in-place switch

- Persist `model?: { id: string; at: number }` on `ThreadRecord` (`src/threads.ts`) alongside `effort?: { level: string; at: number }`.
- Record `setThreadModel(name, target.model ? { id: target.model, at: endedAt } : undefined, title)` in `src/switcher.ts` when a switch finishes.
- In `src/sessions.ts`, when `savedModel = threadModel(z.name)` is newer than the transcript's latest reply timestamp (or before any reply arrives), prefer `savedModel.id` for `Session.model` and `Session.pill` so the Mac model button updates immediately and clicking the same model twice returns `unchanged` cleanly.

## Testing

- Server tests: `test/integrations-store.test.ts` (CRUD, secret redaction, `0600` perms, preservation on edit, validation, `/fs` blocking), `test/integrations-bridge.test.ts` (HTTP JSON + SSE + `Mcp-Session-Id` + Bearer/headers + 401/timeout, stdio env injection + exit/disabled handling, `testIntegration`), `test/integrations-sync.test.ts` (Claude/GLM `mcp.json`, Codex `-c` overrides, Antigravity plugin sync), plus immediate `threadModel` tests in `test/threads.test.ts` / `test/sessions.test.ts` / `test/switcher.test.ts`.
- Mac app tests: unit tests + Chromium Playwright E2E tests in `app/e2e/settings-integrations.spec.ts` covering add remote/local, edit keeping secrets, toggle, Test pass/fail, and remove.
