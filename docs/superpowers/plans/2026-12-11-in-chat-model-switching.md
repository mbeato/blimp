# In-Chat Model and Tool Switching Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Turn the Mac chat view's model label into a live model switcher supporting in-place same-harness switches (Claude, GLM, custom Claude kinds, Antigravity) and handoff-backed cross-harness switches stitched into a single chat stream.

**Architecture:** `blimpd` keeps each switched chat under the same `zmx` session name (`Approach 1` in the spec). Same-harness switches (including Claude ↔ GLM, verified live) swap the background `zmx` process in place with `--resume` and the target model/env. Cross-harness switches (Claude-family ↔ Antigravity) type a handoff prompt, watch the transcript for the saved Markdown file, record the finished segment in `~/.blimp/threads.json`, swap the `zmx` process in place under the same name, and stream stitched history with `notice (kind: "switch")` dividers to both Mac and iPhone.

**Tech Stack:** Bun + TypeScript (`blimpd` server under `src/`, tests under `test/`), React + TypeScript + Vite (`app/src/`, unit tests via `bun test`, Playwright E2E under `app/e2e/`).

**Spec:** `docs/superpowers/specs/2026-12-11-in-chat-model-switching-design.md`

## Verified Live Server Checks (2026-12-11, Claude Code 2.1.345, `agy` 1.5.29)

All three pre-implementation live checks from the spec were executed on this host before planning:

1. **Claude same-tool resume:** `claude -p --model haiku` → `claude -p --resume <id> --model sonnet` succeeded (`claude-haiku-5-5` → `claude-sonnet-5-5`, `is_error: false`). Same-tool Claude switching uses in-place `--resume <id> --model <m>` (no fragile `/model` PTY typing or warm-cache confirmation needed).
2. **Claude ↔ GLM cross-provider resume:** `claude -p --model sonnet` → `claude-glm --resume <id>` (`GLM-5.3`) → `claude -p --resume <id> --model sonnet` succeeded both directions (`is_error: false`). All Claude-harness switches (`claude` ↔ `claude`, `claude-glm` ↔ `claude-glm`, `claude` ↔ `claude-glm`, and custom Claude-harness kinds) use in-place `--resume` with no handoff note required.
3. **Antigravity same-tool resume:** `agy --model gemini-4-carbon` → `agy --resume <id> --model gemini-4-hydrogen` succeeded (`PLANNER_RESPONSE` step 3: `gemini-4-carbon-medium`, step 6: `gemini-4-hydrogen-medium`). Antigravity same-harness switching uses in-place `agy --resume <id> --model <m>`.
4. **Terminal reconnect code:** Verified in `app/src/components/TerminalView.tsx:275-280`: `4000` sets `"ended"`, `4001` sets `"detached"` (manual Reattach button), and any other close code (such as `1012` Service Restart) auto-reconnects seamlessly. Therefore `src/terminal.ts` closes with `1012` ("switching") during an active swap instead of `4001`.

## Global Constraints

- Built-in chat-capable kinds in switcher: `claude`, `antigravity`, `claude-glm`, plus custom kinds in `~/.blimp/kinds.json` where `isClaudeKind` or `isAntigravityKind` is true. Codex/OpenAI is out of scope.
- Mac app (`app/`) only for switcher UI; iPhone (`ios/`) stays unmodified and read-compatible over `/sessions/<name>/chat`.
- Never pass secrets (`BLIMP_ZAI_TOKEN`) on argv; persist `~/.blimp/threads.json` atomically (temp file + rename, mode `0600`).
- Existing `POST /sessions` contract rejecting `resume` + `model`/`effort` remains unchanged; `launchFor()` only allows `--model` with `--resume` when `opts.overrideModelOnResume` is explicitly `true`.
- Never include `Co-Authored-By` in git commit messages.
- Run server tests with `HOME=/tmp/blimp-test-home bun test ...` inside sandboxed environments where the real home directory is read-only.

---

### Task 1: Antigravity latest-model detection (`src/antigravity.ts`)

**Files:**
- Modify: `src/antigravity.ts:104-158`
- Test: `test/antigravity.test.ts`

**Interfaces:**
- Consumes: `antigravityDir()` in `src/antigravity.ts`
- Produces: `antigravityModel(conversationId: string, dir?: string): string | undefined` returning the **last** `PLANNER_RESPONSE` model in `transcript.jsonl` (scanning from the tail in 64 KB chunks up to the start of the file).

- [ ] **Step 1: Write the failing test**

Add to `test/antigravity.test.ts`:

```ts
test("antigravityModel returns the latest PLANNER_RESPONSE model even past 64 KB", () => {
  const dir = mkdtempSync(join(tmpdir(), "blimp-agy-model-"));
  const id = "conv-switch-1";
  const logDir = join(dir, "brain", id, ".system_generated", "logs");
  mkdirSync(logDir, { recursive: true });
  const pad = "x".repeat(70 * 1024);
  const lines = [
    JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-carbon-medium", content: pad }),
    JSON.stringify({ step_index: 2, type: "GENERIC", content: "tool output" }),
    JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", content: "done" }),
  ];
  writeFileSync(join(logDir, "transcript.jsonl"), lines.join("\n") + "\n");
  try {
    expect(antigravityModel(id, dir)).toBe("gemini-4-neon-high");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `env HOME=/tmp/blimp-test-home bun test test/antigravity.test.ts`
Expected: FAIL — returns `"gemini-4-carbon-medium"` instead of `"gemini-4-neon-high"`.

- [ ] **Step 3: Update `scanModel` and `antigravityModel` in `src/antigravity.ts`**

Replace lines 109-157 in `src/antigravity.ts`:

```ts
function scanLastModel(text: string): { planner?: string; fallback?: string } {
  let planner: string | undefined;
  let fallback: string | undefined;
  const lines = text.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.includes('"model"')) continue;
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const model = typeof o?.model === "string" ? o.model.trim() : "";
    if (!model) continue;
    if (o.type === "PLANNER_RESPONSE") {
      planner = model;
      break;
    }
    fallback ??= model;
  }
  return { planner, fallback };
}

export function antigravityModel(conversationId: string, dir = antigravityDir()): string | undefined {
  if (!conversationId || conversationId === "." || conversationId === ".." || !SAFE_ID.test(conversationId)) return;
  const file = join(dir, "brain", conversationId, ".system_generated", "logs", "transcript.jsonl");
  let st;
  try {
    st = statSync(file);
  } catch {
    return;
  }
  if (!st.isFile() || st.size === 0) return;
  const key = `${file}\0${st.mtimeMs}\0${st.size}`;
  if (modelCache.has(key)) return modelCache.get(key);

  let found: string | undefined;
  let fallback: string | undefined;
  try {
    const fd = openSync(file, "r");
    try {
      let end = st.size;
      let tail = "";
      while (end > 0) {
        const start = Math.max(0, end - MODEL_CHUNK);
        const len = end - start;
        const buf = Buffer.alloc(len);
        const n = readSync(fd, buf, 0, len, start);
        if (n <= 0) break;
        const chunk = buf.subarray(0, n).toString("utf8") + tail;
        const firstNl = start > 0 ? chunk.indexOf("\n") : -1;
        const complete = firstNl >= 0 ? chunk.slice(firstNl + 1) : chunk;
        tail = firstNl >= 0 ? chunk.slice(0, firstNl) : "";
        const res = scanLastModel(complete);
        if (res.planner) {
          found = res.planner;
          break;
        }
        fallback ??= res.fallback;
        end = start;
      }
      if (!found && tail) {
        const res = scanLastModel(tail);
        found = res.planner ?? fallback ?? res.fallback;
      } else {
        found ??= fallback;
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    return;
  }

  if (modelCache.size >= MODEL_CACHE_MAX) modelCache.delete(modelCache.keys().next().value!);
  modelCache.set(key, found);
  return found;
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `env HOME=/tmp/blimp-test-home bun test test/antigravity.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/antigravity.ts test/antigravity.test.ts
git commit -m "blimpd: read latest model from Antigravity transcript tail"
```

---

### Task 2: Switcher model catalog & launch resume-model overrides (`src/models.ts`, `src/kinds.ts`)

**Files:**
- Create: `src/models.ts`
- Modify: `src/kinds.ts:188-255`
- Create: `test/models.test.ts`
- Modify: `test/kinds.test.ts`

**Interfaces:**
- Consumes: `listKinds`, `readKindsFile`, `harnessOf`, `pillFor`, `customKindModel`, `isClaudeKind`, `isAntigravityKind` from `src/kinds.ts`; `antigravityModelLabel` from `src/antigravity.ts`.
- Produces:
  - In `src/kinds.ts`: `LaunchOptions` adds `overrideModelOnResume?: boolean`; `launchFor` appends `--model` with `--resume` when `opts.overrideModelOnResume` is true (for `claude`, `antigravity`, and custom Claude/Antigravity kinds), and `claude-glm` uses `opts.model` when provided.
  - In `src/models.ts`:
    - `export type SwitchModelOption = { kind: string; model?: string; label: string; pill: string };`
    - `export type SwitchModelGroup = { harness: "claude" | "glm" | "antigravity"; label: string; options: SwitchModelOption[] };`
    - `export function isValidModelId(model: string): boolean;`
    - `export function listSwitchModels(have: Set<string>, home?: string, file?: string): SwitchModelGroup[];`
    - `export function resolveSwitchTarget(kind: string, model: string | undefined, have: Set<string>, home?: string, file?: string): { kind: string; harness: "claude" | "glm" | "antigravity"; model?: string; label: string };`

- [ ] **Step 1: Write failing tests in `test/models.test.ts` and `test/kinds.test.ts`**

Create `test/models.test.ts`:

```ts
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isValidModelId, listSwitchModels, resolveSwitchTarget } from "../src/models";

describe("models catalog", () => {
  test("lists only installed chat-capable harnesses with expected model options", () => {
    const home = mkdtempSync(join(tmpdir(), "blimp-models-"));
    try {
      const onlyClaude = listSwitchModels(new Set(["claude"]), home, join(home, "kinds.json"));
      expect(onlyClaude.map((g) => g.harness)).toEqual(["claude"]);
      expect(onlyClaude[0].options.map((o) => o.model)).toEqual(["fable", "opus", "sonnet", "haiku"]);

      mkdirSync(join(home, ".config", "zai"), { recursive: true });
      writeFileSync(join(home, ".config", "zai", "key"), "secret-key-12345");
      const all = listSwitchModels(new Set(["claude", "agy"]), home, join(home, "kinds.json"));
      expect(all.map((g) => g.harness)).toEqual(["claude", "antigravity", "glm"]);
      expect(all[1].options.map((o) => o.model)).toEqual(["gemini-4-neon", "gemini-4-hydrogen", "gemini-4-carbon"]);
      expect(all[2].options.map((o) => o.model)).toEqual(["GLM-5.3", "GLM-5.3-Flash"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("includes custom claude/glm/antigravity kinds and ignores non-chat custom kinds", () => {
    const home = mkdtempSync(join(tmpdir(), "blimp-models-custom-"));
    const kindsPath = join(home, "kinds.json");
    writeFileSync(
      kindsPath,
      JSON.stringify({
        glm: { model: "GLM-5.4", fast: "GLM-5.3-Flash" },
        kinds: [
          { id: "claude-router", label: "Router", command: ["claude-router"], kind: "claude" },
          { id: "agy-fast", label: "AGY Fast", command: ["agy", "--model", "gemini-4-carbon"] },
          { id: "pen", label: "PenHarness", command: ["pen"] },
        ],
      }),
    );
    mkdirSync(join(home, ".config", "zai"), { recursive: true });
    writeFileSync(join(home, ".config", "zai", "key"), "secret-key-12345");
    try {
      const groups = listSwitchModels(new Set(["claude", "agy", "claude-router", "pen"]), home, kindsPath);
      expect(groups.find((g) => g.harness === "claude")?.options.some((o) => o.kind === "claude-router")).toBe(true);
      expect(groups.find((g) => g.harness === "antigravity")?.options.some((o) => o.kind === "agy-fast")).toBe(true);
      expect(groups.find((g) => g.harness === "glm")?.options.map((o) => o.model)).toEqual(["GLM-5.4", "GLM-5.3-Flash"]);
      expect(groups.flatMap((g) => g.options).some((o) => o.kind === "pen")).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("resolveSwitchTarget validates kind availability and model format", () => {
    const home = mkdtempSync(join(tmpdir(), "blimp-models-res-"));
    try {
      expect(isValidModelId("claude-opus-5-5")).toBe(true);
      expect(isValidModelId("-bad")).toBe(false);
      expect(isValidModelId("bad model")).toBe(false);
      const r = resolveSwitchTarget("claude", "sonnet", new Set(["claude"]), home, join(home, "kinds.json"));
      expect(r).toEqual({ kind: "claude", harness: "claude", model: "sonnet", label: "Claude · Sonnet" });
      expect(() => resolveSwitchTarget("codex", undefined, new Set(["codex"]), home, join(home, "kinds.json"))).toThrow();
      expect(() => resolveSwitchTarget("claude-glm", "GLM-5.3", new Set(["claude"]), home, join(home, "kinds.json"))).toThrow();
      expect(() => resolveSwitchTarget("claude", "bad;rm", new Set(["claude"]), home, join(home, "kinds.json"))).toThrow();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
```

Add to `test/kinds.test.ts`:

```ts
test("launchFor passes --model with --resume when overrideModelOnResume is true and honors claude-glm model override", async () => {
  const claude = await launchFor("claude", "conv-1", tmpHome, tmpKinds, () => false, { model: "sonnet", overrideModelOnResume: true });
  expect(claude.args).toContain("--model");
  expect(claude.args).toContain("sonnet");
  expect(claude.args).toContain("--resume");
  expect(claude.args).toContain("conv-1");

  const agy = await launchFor("antigravity", "agy-1", tmpHome, tmpKinds, () => false, { model: "gemini-4-neon", overrideModelOnResume: true });
  expect(agy.args).toEqual(["agy", "--model", "gemini-4-neon", "--resume", "agy-1"]);

  const glm = await launchFor("claude-glm", "conv-1", zaiHome, tmpKinds, () => false, { model: "GLM-5.3-Flash", overrideModelOnResume: true });
  expect(glm.script).toContain("ANTHROPIC_MODEL='GLM-5.3-Flash'");
  expect(glm.args).toContain("--resume");
  expect(glm.args).toContain("conv-1");
});
```

*(Match the fixture helper variables `tmpHome`, `tmpKinds`, `zaiHome` already used in `test/kinds.test.ts`.)*

- [ ] **Step 2: Run tests to verify they fail**

Run: `env HOME=/tmp/blimp-test-home bun test test/models.test.ts test/kinds.test.ts`
Expected: FAIL — `src/models.ts` does not exist and `overrideModelOnResume` is ignored.

- [ ] **Step 3: Update `src/kinds.ts` and create `src/models.ts`**

In `src/kinds.ts`, update `LaunchOptions` and `launchFor`:

```ts
export type LaunchOptions = { model?: string; effort?: string; worktree?: string; worker?: boolean; overrideModelOnResume?: boolean };
export async function launchFor(id: string, resume?: string, home = homedir(), file = kindsFile(), browser = browserReady, opts: LaunchOptions = {}): Promise<Launch> {
  const have = await installed(file);
  const resumeArgs = resume ? ["--resume", resume] : [];
  const allowModel = !resume || !!opts.overrideModelOnResume;
  const picked =
    id === "claude"
      ? [
          ...(allowModel && opts.model ? ["--model", opts.model] : []),
          ...(!resume && opts.effort ? ["--effort", opts.effort] : []),
          ...(!resume ? workerArgs(opts) : []),
        ]
      : [];
  // ...
  if (id === "antigravity") {
    const modelArgs = allowModel && opts.model ? ["--model", opts.model] : [];
    return { script: 'exec agy "$@"', args: ["agy", ...modelArgs, ...resumeArgs] };
  }
  // ...
  if (id === "claude-glm") {
    const { glm } = readKindsFile(file);
    const model = (allowModel && opts.model) || glm.model || "GLM-5.3";
    // (keep existing set/exports/script/env unchanged)
  }
```

Create `src/models.ts`:

```ts
import { homedir } from "node:os";
import { antigravityModelLabel } from "./antigravity";
import { HttpError } from "./files";
import {
  customKindModel,
  harnessOf,
  isAntigravityKind,
  isClaudeKind,
  kindsFile,
  listKinds,
  modelLabel,
  pillFor,
  readKindsFile,
} from "./kinds";

export type SwitchHarness = "claude" | "glm" | "antigravity";

export type SwitchModelOption = {
  kind: string;
  model?: string;
  label: string;
  pill: string;
};

export type SwitchModelGroup = {
  harness: SwitchHarness;
  label: string;
  options: SwitchModelOption[];
};

const MODEL_RE = /^[A-Za-z0-9._\[\]-]{1,60}$/;
export const isValidModelId = (model: string) => MODEL_RE.test(model) && !model.startsWith("-");

const CLAUDE_MODELS: { model: string; label: string }[] = [
  { model: "fable", label: "Fable" },
  { model: "opus", label: "Opus" },
  { model: "sonnet", label: "Sonnet" },
  { model: "haiku", label: "Haiku" },
];

const AGY_MODELS: { model: string; label: string }[] = [
  { model: "gemini-4-neon", label: "Neon" },
  { model: "gemini-4-hydrogen", label: "Hydrogen" },
  { model: "gemini-4-carbon", label: "Carbon" },
];

export function listSwitchModels(have: Set<string>, home = homedir(), file = kindsFile()): SwitchModelGroup[] {
  const kinds = listKinds(have, home, file);
  const { kinds: custom, glm } = readKindsFile(file);
  const available = new Map(kinds.filter((k) => k.available && k.id !== "kinds.json").map((k) => [k.id, k]));

  const claudeOpts: SwitchModelOption[] = [];
  if (available.has("claude")) {
    for (const m of CLAUDE_MODELS) {
      claudeOpts.push({ kind: "claude", model: m.model, label: m.label, pill: pillFor("claude", m.model, custom, glm.model).text });
    }
  }

  const agyOpts: SwitchModelOption[] = [];
  if (available.has("antigravity")) {
    for (const m of AGY_MODELS) {
      agyOpts.push({ kind: "antigravity", model: m.model, label: m.label, pill: pillFor("antigravity", m.model, custom, glm.model).text });
    }
  }

  const glmOpts: SwitchModelOption[] = [];
  if (available.has("claude-glm")) {
    const main = glm.model || "GLM-5.3";
    const fast = glm.fast || "GLM-5.3-Flash";
    glmOpts.push({ kind: "claude-glm", model: main, label: pillFor("claude-glm", main, custom, glm.model).text, pill: pillFor("claude-glm", main, custom, glm.model).text });
    if (fast && fast !== main) {
      glmOpts.push({ kind: "claude-glm", model: fast, label: pillFor("claude-glm", fast, custom, glm.model).text, pill: pillFor("claude-glm", fast, custom, glm.model).text });
    }
  }

  for (const c of custom) {
    if (!available.has(c.id)) continue;
    const h = harnessOf(c.id, custom);
    if (h === "claude") {
      const m = customKindModel(c.command);
      claudeOpts.push({ kind: c.id, ...(m && { model: m }), label: c.label, pill: pillFor(c.id, m, custom, glm.model).text });
    } else if (h === "antigravity") {
      const m = customKindModel(c.command);
      agyOpts.push({ kind: c.id, ...(m && { model: m }), label: c.label, pill: pillFor(c.id, m, custom, glm.model).text });
    } else if (h === "glm") {
      glmOpts.push({ kind: c.id, label: c.label, pill: pillFor(c.id, undefined, custom, glm.model).text });
    }
  }

  const groups: SwitchModelGroup[] = [];
  if (claudeOpts.length) groups.push({ harness: "claude", label: "Claude", options: claudeOpts });
  if (agyOpts.length) groups.push({ harness: "antigravity", label: "Antigravity", options: agyOpts });
  if (glmOpts.length) groups.push({ harness: "glm", label: "GLM", options: glmOpts });
  return groups;
}

export function resolveSwitchTarget(
  kind: string,
  model: string | undefined,
  have: Set<string>,
  home = homedir(),
  file = kindsFile(),
): { kind: string; harness: SwitchHarness; model?: string; label: string } {
  if (typeof kind !== "string" || !kind.trim()) throw new HttpError(400, "target kind is required");
  const cleanKind = kind.trim();
  const cleanModel = model !== undefined ? model.trim() : undefined;
  if (cleanModel !== undefined && !isValidModelId(cleanModel)) throw new HttpError(400, "invalid model name");

  const { kinds: custom, glm } = readKindsFile(file);
  if (!isClaudeKind(cleanKind, custom) && !isAntigravityKind(cleanKind, custom)) {
    throw new HttpError(400, `${cleanKind} does not support in-chat switching`);
  }
  const listed = listKinds(have, home, file).find((k) => k.id === cleanKind && k.id !== "kinds.json");
  if (!listed) throw new HttpError(400, `unknown kind: ${cleanKind}`);
  if (!listed.available) throw new HttpError(400, `${listed.label} isn't available: ${listed.note ?? "unavailable"}`);

  const h = harnessOf(cleanKind, custom);
  if (h !== "claude" && h !== "glm" && h !== "antigravity") {
    throw new HttpError(400, `${cleanKind} does not support in-chat switching`);
  }
  const effectiveModel = cleanModel || (cleanKind === "claude-glm" ? glm.model || "GLM-5.3" : undefined);
  const label = pillFor(cleanKind, effectiveModel, custom, glm.model).text;
  return { kind: cleanKind, harness: h, ...(effectiveModel && { model: effectiveModel }), label };
}

export function sameTargetModel(
  current: { kind: string; harness: string; model?: string },
  target: { kind: string; harness: SwitchHarness; model?: string },
): boolean {
  if (current.kind !== target.kind) return false;
  if (!target.model) return true;
  if (!current.model) return false;
  if (current.model.toLowerCase() === target.model.toLowerCase()) return true;
  if (target.harness === "claude") return modelLabel(current.model).toLowerCase() === modelLabel(target.model).toLowerCase();
  if (target.harness === "antigravity") {
    const a = antigravityModelLabel(current.model);
    const b = antigravityModelLabel(target.model);
    return !!a && !!b && a.toLowerCase() === b.toLowerCase();
  }
  return false;
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `env HOME=/tmp/blimp-test-home bun test test/models.test.ts test/kinds.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/models.ts src/kinds.ts test/models.test.ts test/kinds.test.ts
git commit -m "blimpd: add switcher model catalog and resume-model launch overrides"
```

---

### Task 3: Persisted thread chains & stitched history (`src/threads.ts`, `src/chat.ts`)

**Files:**
- Modify: `src/chat.ts:39`
- Create: `src/threads.ts`
- Create: `test/threads.test.ts`

**Interfaces:**
- Consumes: `ChatMessage`, `newScan`, `readLast` from `src/chat.ts`; `newAgyScan` from `src/agychat.ts`; `blimpDir` from `src/sessions.ts`.
- Produces:
  - In `src/chat.ts`: `NoticeMessage` union adds `{ id: string; at: number; role: "notice"; kind: "switch"; text: string; file?: string; inPlace?: true }`.
  - In `src/threads.ts`:
    - `export type ThreadSegment = { kind: string; harness: "claude" | "glm" | "antigravity"; model?: string; label: string; sessionId?: string; logFile?: string; endedAt: number; switchedTo: string; handoffFile?: string };`
    - `export type ThreadNotice = { id: string; at: number; text: string };`
    - `export type ThreadRecord = { title?: string; segments: ThreadSegment[]; notices?: ThreadNotice[] };`
    - `export function threadsFile(): string;`
    - `export function readThreads(file?: string): Record<string, ThreadRecord>;`
    - `export function recordSegment(name: string, seg: ThreadSegment, title?: string, file?: string): ThreadRecord;`
    - `export function recordInPlaceSwitch(name: string, switchedTo: string, at?: number, title?: string, file?: string): ThreadRecord;`
    - `export function forgetThread(name: string, file?: string): void;`
    - `export function pruneThreads(keepNames: Set<string>, file?: string): void;`
    - `export function threadTitle(name: string, file?: string): string | undefined;`
    - `export function prefixMessages(messages: ChatMessage[], segmentIndex: number): ChatMessage[];`
    - `export function readThreadHistory(name: string, liveMessages: ChatMessage[], dir: string, limit?: number, file?: string): Promise<ChatMessage[]>;`

- [ ] **Step 1: Write failing tests in `test/threads.test.ts`**

Create `test/threads.test.ts`:

```ts
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  forgetThread,
  prefixMessages,
  pruneThreads,
  readThreadHistory,
  readThreads,
  recordInPlaceSwitch,
  recordSegment,
  threadTitle,
} from "../src/threads";

describe("threads persistence and stitching", () => {
  test("saves segments and preserved title atomically with mode 0600", () => {
    const dir = mkdtempSync(join(tmpdir(), "blimp-threads-"));
    const file = join(dir, "threads.json");
    try {
      recordSegment(
        "sess-1",
        { kind: "claude", harness: "claude", model: "claude-opus-5-5", label: "Claude · Opus", endedAt: 1000, switchedTo: "AGY · Neon", handoffFile: "notes/2026-12-11/HANDOFF-a.md" },
        "Original title",
        file,
      );
      // A second segment does not overwrite the original title
      recordSegment(
        "sess-1",
        { kind: "antigravity", harness: "antigravity", model: "gemini-4-neon", label: "AGY · Neon", endedAt: 2000, switchedTo: "Claude · Sonnet" },
        "Read notes/2026-12-11/HANDOFF-a.md and do it",
        file,
      );
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(threadTitle("sess-1", file)).toBe("Original title");
      expect(readThreads(file)["sess-1"].segments).toHaveLength(2);

      pruneThreads(new Set(["other"]), file);
      expect(readThreads(file)["sess-1"]).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("stitches Claude and Antigravity logs with dividers, ID prefixes, in-place notices, and 200-cap", async () => {
    const dir = mkdtempSync(join(tmpdir(), "blimp-stitch-"));
    const file = join(dir, "threads.json");
    const claudeLog = join(dir, "claude.jsonl");
    const agyLog = join(dir, "agy.jsonl");
    writeFileSync(
      claudeLog,
      [
        JSON.stringify({ type: "user", uuid: "u1", timestamp: "2026-12-11T10:00:00Z", message: { content: "hi claude" } }),
        JSON.stringify({ type: "assistant", uuid: "a1", timestamp: "2026-12-11T10:00:05Z", message: { model: "claude-opus-5-5", content: [{ type: "text", text: "hello from claude" }] } }),
      ].join("\n") + "\n",
    );
    writeFileSync(
      agyLog,
      [
        JSON.stringify({ step_index: 1, type: "USER_INPUT", created_at: "2026-12-11T10:02:00Z", content: "continue neon" }),
        JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", created_at: "2026-12-11T10:02:05Z", model: "gemini-4-neon-high", content: "hello from neon" }),
      ].join("\n") + "\n",
    );
    try {
      recordSegment(
        "s1",
        { kind: "claude", harness: "claude", label: "Claude · Opus", logFile: claudeLog, endedAt: Date.parse("2026-12-11T10:01:00Z"), switchedTo: "AGY · Neon", handoffFile: "notes/2026-12-11/HANDOFF-x.md" },
        "My task",
        file,
      );
      recordSegment(
        "s1",
        { kind: "antigravity", harness: "antigravity", label: "AGY · Neon", logFile: agyLog, endedAt: Date.parse("2026-12-11T10:03:00Z"), switchedTo: "Claude · Sonnet" },
        undefined,
        file,
      );
      recordInPlaceSwitch("s1", "Claude · Opus", Date.parse("2026-12-11T10:04:30Z"), undefined, file);

      const live = [
        { id: "u2", at: Date.parse("2026-12-11T10:04:00Z"), role: "user" as const, text: "back on claude" },
        { id: "a2", at: Date.parse("2026-12-11T10:05:00Z"), role: "assistant" as const, text: "hello again" },
      ];
      const combined = await readThreadHistory("s1", live, dir, 200, file);
      expect(combined.map((m) => `${m.role}:${m.id}`)).toEqual([
        "user:s0:u1",
        "assistant:s0:a1#0",
        "notice:seg-0-switch",
        "user:s1:s1",
        "assistant:s1:s2",
        "notice:seg-1-switch",
        "user:s2:u2",
        expect.stringMatching(/^notice:sw-/),
        "assistant:s2:a2",
      ]);
      const div0 = combined.find((m) => m.id === "seg-0-switch") as any;
      expect(div0.kind).toBe("switch");
      expect(div0.file).toBe("notes/2026-12-11/HANDOFF-x.md");

      const capped = await readThreadHistory("s1", live, dir, 4, file);
      expect(capped).toHaveLength(4);
      expect(capped[capped.length - 1].id).toBe("s2:a2");

      forgetThread("s1", file);
      expect(prefixMessages(live, 0)[0].id).toBe("u2");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("skips missing prior log file gracefully while preserving the switch divider", async () => {
    const dir = mkdtempSync(join(tmpdir(), "blimp-missing-"));
    const file = join(dir, "threads.json");
    try {
      recordSegment(
        "s2",
        { kind: "claude", harness: "claude", label: "Claude · Opus", logFile: join(dir, "gone.jsonl"), endedAt: 1000, switchedTo: "AGY · Neon" },
        "Title",
        file,
      );
      const out = await readThreadHistory("s2", [{ id: "m1", at: 2000, role: "user", text: "hi" }], dir, 200, file);
      expect(out.map((m) => m.id)).toEqual(["seg-0-switch", "s1:m1"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `env HOME=/tmp/blimp-test-home bun test test/threads.test.ts`
Expected: FAIL — `src/threads.ts` does not exist.

- [ ] **Step 3: Update `src/chat.ts` and create `src/threads.ts`**

In `src/chat.ts:39`, update `NoticeMessage`:

```ts
export type NoticeMessage =
  | { id: string; at: number; role: "notice"; kind: "error" | "peer"; text: string; body?: string }
  | { id: string; at: number; role: "notice"; kind: "switch"; text: string; file?: string; inPlace?: true };
```

Create `src/threads.ts`:

```ts
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { newAgyScan } from "./agychat";
import { type ChatMessage, newScan, readLast } from "./chat";
import { blimpDir } from "./sessions";

export type ThreadSegment = {
  kind: string;
  harness: "claude" | "glm" | "antigravity";
  model?: string;
  label: string;
  sessionId?: string;
  logFile?: string;
  endedAt: number;
  switchedTo: string;
  handoffFile?: string;
};

export type ThreadNotice = {
  id: string;
  at: number;
  text: string;
};

export type ThreadRecord = {
  title?: string;
  segments: ThreadSegment[];
  notices?: ThreadNotice[];
};

export type ThreadsFile = Record<string, ThreadRecord>;

export const threadsFile = () => join(blimpDir(), "threads.json");

export function readThreads(file = threadsFile()): ThreadsFile {
  const out: ThreadsFile = {};
  try {
    const raw = JSON.parse(readFileSync(file, "utf8"));
    if (!raw || typeof raw !== "object") return out;
    for (const [name, rec] of Object.entries(raw)) {
      if (!rec || typeof rec !== "object" || !Array.isArray((rec as any).segments)) continue;
      out[name] = {
        ...(typeof (rec as any).title === "string" && { title: (rec as any).title }),
        segments: (rec as any).segments,
        ...(Array.isArray((rec as any).notices) && (rec as any).notices.length > 0 && { notices: (rec as any).notices }),
      };
    }
  } catch {}
  return out;
}

export function saveThreads(all: ThreadsFile, file = threadsFile()): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

export function recordSegment(name: string, seg: ThreadSegment, title?: string, file = threadsFile()): ThreadRecord {
  const all = readThreads(file);
  const existing = all[name] ?? { segments: [] };
  const next: ThreadRecord = {
    ...(existing.title ? { title: existing.title } : title ? { title } : {}),
    segments: [...existing.segments, seg],
    ...(existing.notices?.length && { notices: existing.notices }),
  };
  all[name] = next;
  saveThreads(all, file);
  return next;
}

export function recordInPlaceSwitch(name: string, switchedTo: string, at = Date.now(), title?: string, file = threadsFile()): ThreadRecord {
  const all = readThreads(file);
  const existing = all[name] ?? { segments: [] };
  const notices = [...(existing.notices ?? []), { id: `sw-${at}-${Math.random().toString(36).slice(2, 6)}`, at, text: `Switched to ${switchedTo}` }];
  const next: ThreadRecord = {
    ...(existing.title ? { title: existing.title } : title ? { title } : {}),
    segments: existing.segments,
    notices,
  };
  all[name] = next;
  saveThreads(all, file);
  return next;
}

export function forgetThread(name: string, file = threadsFile()): void {
  const all = readThreads(file);
  if (!(name in all)) return;
  delete all[name];
  saveThreads(all, file);
}

export function pruneThreads(keepNames: Set<string>, file = threadsFile()): void {
  const all = readThreads(file);
  let changed = false;
  for (const name of Object.keys(all)) {
    if (!keepNames.has(name)) {
      delete all[name];
      changed = true;
    }
  }
  if (changed) saveThreads(all, file);
}

export function threadTitle(name: string, file = threadsFile()): string | undefined {
  return readThreads(file)[name]?.title;
}

export function threadSegmentCount(name: string, file = threadsFile()): number {
  return readThreads(file)[name]?.segments.length ?? 0;
}

export function prefixMessages(messages: ChatMessage[], segmentIndex: number): ChatMessage[] {
  if (segmentIndex <= 0) return messages;
  const p = `s${segmentIndex}:`;
  return messages.map((m) => (m.id.startsWith(p) ? m : { ...m, id: `${p}${m.id}` }));
}

function interleaveNotices(messages: ChatMessage[], notices: ThreadNotice[] | undefined): ChatMessage[] {
  if (!notices?.length) return messages;
  const sorted = [...notices].sort((a, b) => a.at - b.at);
  const out: ChatMessage[] = [];
  let ni = 0;
  for (const m of messages) {
    const mAt = "at" in m ? m.at : 0;
    while (ni < sorted.length && mAt > 0 && sorted[ni].at <= mAt) {
      const n = sorted[ni++];
      out.push({ id: n.id, at: n.at, role: "notice", kind: "switch", text: n.text, inPlace: true });
    }
    out.push(m);
  }
  while (ni < sorted.length) {
    const n = sorted[ni++];
    out.push({ id: n.id, at: n.at, role: "notice", kind: "switch", text: n.text, inPlace: true });
  }
  return out;
}

export async function readThreadHistory(
  name: string,
  liveMessages: ChatMessage[],
  dir: string,
  limit = 200,
  file = threadsFile(),
  stop?: () => boolean,
): Promise<ChatMessage[]> {
  const rec = readThreads(file)[name];
  if (!rec) return liveMessages.slice(-limit);

  const segCount = rec.segments.length;
  const livePrefixed = prefixMessages(liveMessages, segCount);
  const chunks: ChatMessage[][] = [livePrefixed];
  let total = livePrefixed.length;

  for (let i = segCount - 1; i >= 0 && total < limit; i--) {
    const seg = rec.segments[i];
    const divider: ChatMessage = {
      id: `seg-${i}-switch`,
      at: seg.endedAt,
      role: "notice",
      kind: "switch",
      text: `Switched to ${seg.switchedTo}`,
      ...(seg.handoffFile && { file: seg.handoffFile }),
    };
    chunks.unshift([divider]);
    total += 1;
    if (total >= limit) break;

    if (seg.logFile && existsSync(seg.logFile)) {
      const budget = limit - total;
      try {
        const scan = seg.harness === "antigravity" ? newAgyScan(dir) : newScan(dir);
        const segMsgs = await readLast(seg.logFile, scan, budget, undefined, stop);
        const prefixed = prefixMessages(segMsgs, i);
        if (prefixed.length) {
          chunks.unshift(prefixed);
          total += prefixed.length;
        }
      } catch {}
    }
  }

  const combined = interleaveNotices(chunks.flat(), rec.notices);
  return combined.length > limit ? combined.slice(-limit) : combined;
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `env HOME=/tmp/blimp-test-home bun test test/threads.test.ts test/chat.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/chat.ts src/threads.ts test/threads.test.ts
git commit -m "blimpd: persist stitched thread segments and switch dividers"
```

---

### Task 4: Antigravity handoff parser & session switcher state machine (`src/handoff.ts`, `src/switcher.ts`)

**Files:**
- Modify: `src/handoff.ts:122-158`
- Create: `src/switcher.ts`
- Create: `test/switcher.test.ts`

**Interfaces:**
- Consumes: `handoffText`, `namedFile`, `replyEvent`, `agyReplyEvent`, `readNewLines` from `src/handoff.ts`; `resolveSwitchTarget`, `sameTargetModel` from `src/models.ts`; `launchFor`, `installed`, `isAntigravityKind`, `isClaudeKind`, `readKindsFile` from `src/kinds.ts`; `recordSegment`, `recordInPlaceSwitch` from `src/threads.ts`; `startSession`, `killSession`, `claudeDir`, `transcriptPath` from `src/sessions.ts`; `agyTranscriptPath` from `src/agychat.ts`; `typeInto`, `findSession`, `Asking` from `src/typing.ts`; `interrupt` from `src/answer.ts`.
- Produces:
  - In `src/handoff.ts`: exports `agyReplyEvent(line: string)` and `readNewLines(file: string, offset: number)`.
  - In `src/switcher.ts`:
    - `export type SwitchState = "writing" | "swapping" | "failed";`
    - `export type SwitchMode = "in-place" | "handoff" | "direct";`
    - `export type SwitchView = { state: SwitchState; targetKind: string; targetModel?: string; targetLabel: string; mode: SwitchMode; error?: string };`
    - `export function switchStrategy(current: { kind: string; harness: string; empty: boolean }, target: { kind: string; harness: "claude" | "glm" | "antigravity" }, skipHandoff?: boolean): SwitchMode;`
    - `export function isSwapping(name: string): boolean;`
    - `export function swappingSnapshot(name: string): Session | undefined;`
    - `export function switchView(name: string): SwitchView | undefined;`
    - `export function switchRevision(name: string): number;`
    - `export function isSwitching(name: string): boolean;`
    - `export function startSwitch(name: string, body: { kind: string; model?: string; skipHandoff?: boolean }, deps?: SwitchDeps): Promise<{ status: "unchanged" } | SwitchView>;`
    - `export function cancelSwitch(name: string, deps?: SwitchDeps): Promise<void>;`

- [ ] **Step 1: Write failing tests in `test/switcher.test.ts`**

Create `test/switcher.test.ts` testing:
1. `switchStrategy`:
   - empty chat → `"direct"`
   - Claude → Claude / Claude → GLM / GLM → Claude → `"in-place"` (verified live!)
   - Antigravity → Antigravity → `"in-place"` (verified live!)
   - Claude/GLM ↔ Antigravity → `"handoff"` (or `"direct"` when `skipHandoff: true`)
2. `agyReplyEvent` in `src/handoff.ts` recognizes `USER_INPUT` containing the handoff mark (`{ asked: true }`) and `PLANNER_RESPONSE` text (`{ reply }`).
3. `startSwitch` happy paths with mocked `SwitchDeps`:
   - Same-harness Claude Opus → Sonnet: calls `killSession(name)` + `startSession(dir, { name, exact: true, kind: "claude", resume: sessionId, run })` with `--model sonnet --resume <id>`, records in-place notice, clears `isSwapping`, bumps `switchRevision`.
   - Same-harness Claude → GLM: resumes same `sessionId` under `claude-glm` with `ANTHROPIC_MODEL`, no handoff prompt typed.
   - Cross-harness Claude → Antigravity: types handoff prompt, watches transcript until handoff `.md` file appears, appends `ThreadSegment` with `handoffFile`, kills old session and starts `antigravity` under exact same `name` with `"Read notes/... and do it"`.
   - Empty chat Claude → Antigravity: skips handoff, starts `antigravity` directly under exact same `name`.
4. Error & guardrail paths:
   - Rejects `409` when session is `working`, `waiting`, or already switching; rejects `400` on worker or non-chat session; returns `{ status: "unchanged" }` when already on target model.
   - `cancelSwitch` while `writing`: calls `interrupt`, clears state, leaves old session untouched; rejects `409` while `swapping`.
   - Handoff failure (limit stop / timeout): transitions to `state: "failed"` without killing old session; subsequent `startSwitch(..., { skipHandoff: true })` succeeds directly.
   - Startup crash during `swapping`: attempts automatic resume recovery of previous `(kind, sessionId)` and reports recovery error in `SwitchView`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `env HOME=/tmp/blimp-test-home bun test test/switcher.test.ts`
Expected: FAIL — `src/switcher.ts` does not exist.

- [ ] **Step 3: Export `agyReplyEvent` and `readNewLines` in `src/handoff.ts` and implement `src/switcher.ts`**

In `src/handoff.ts`:
- Export `newLines` as `export function readNewLines(file: string, offset: number)` (and call `readNewLines` inside `handoffTick`).
- Add and export `agyReplyEvent(line: string)`:

```ts
export function agyReplyEvent(line: string): { asked: true } | { reply: string; cwd?: string } | undefined {
  const mark = line.includes(MARK);
  if (!mark && !line.includes('"PLANNER_RESPONSE"')) return;
  let r: any;
  try {
    r = JSON.parse(line);
  } catch {
    return;
  }
  if (mark && r?.type === "USER_INPUT" && typeof r.content === "string" && r.content.includes(MARK)) return { asked: true };
  if (r?.type === "PLANNER_RESPONSE" && typeof r.content === "string" && r.content.trim()) return { reply: r.content };
}
```

Create `src/switcher.ts`:
- Holds per-session active switch state (`active = new Map<string, ActiveSwitch>()`), `revisions = new Map<string, number>()`, and cached `Session` snapshot while `state === "swapping"`.
- `switchStrategy`:
  - `if (current.empty) return "direct";`
  - `const sameHarness = (current.harness === "antigravity") === (target.harness === "antigravity");`
  - `if (sameHarness) return "in-place";`
  - `return skipHandoff ? "direct" : "handoff";`
- For `in-place` (when `s.sessionId` exists): runs `performSwap` directly with `resume = s.sessionId`, `overrideModelOnResume: true`, recording `recordInPlaceSwitch(name, target.label, Date.now(), s.title)` and preserving `threads.json`. (If `!s.sessionId`, falls through to `direct`.)
- For `direct`: records `ThreadSegment` (when `!empty` so prior messages stay stitched above the divider!), kills old `zmx` (`killSession(name, { preserveThread: true })`), and starts target with `exact: true`.
- For `handoff`: types `handoffText(new Date())`, sets `state: "writing"`, spawns background watcher polling `readNewLines(logPath, offset)` every 500 ms (using `agyReplyEvent` for Antigravity or `replyEvent` for Claude/GLM), also checks `s.limit` / session gone / timeout (3 minutes default, overridable via `deps.handoffTimeoutMs`). When `namedFile` matches: records `ThreadSegment` with `handoffFile`, runs `performSwap` passing initial prompt `Read <shown> and do it` (for `claude`/`claude-glm`: `run.args.push("--", cleanText(prompt))`; for `antigravity`: `run.args.push(\`--prompt-interactive=${cleanText(prompt)}\`)` — verified in `agy --help`: `--prompt-interactive=<prompt>` starts an interactive session with an initial prompt without flag-ambiguity!).
- On `startSession` error after `killSession`: attempts automatic recovery with `launchFor(prev.kind, prev.sessionId, ...)` and `startSession(dir, { name, exact: true, kind: prev.kind, resume: prev.sessionId, run: recoveryRun })`, setting `state: "failed"` with a clear error message.
- On success: clears active switch, bumps `revisions`, calls `deps.onChange?.()` so `/events` publishes immediately.

- [ ] **Step 4: Run tests to verify they pass**

Run: `env HOME=/tmp/blimp-test-home bun test test/switcher.test.ts test/handoff.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/handoff.ts src/switcher.ts test/switcher.test.ts
git commit -m "blimpd: add in-place and handoff-backed session model switcher"
```

---

### Task 5: Wire switcher into sessions, chat socket, terminal socket, and HTTP routes

**Files:**
- Modify: `src/sessions.ts` (`Session` type adds `switch?: SwitchView`, `listSessions` merges swapping snapshots + attaches `switch` + preserves `threadTitle`, `killSession` takes `{ preserveThread?: boolean }` and forgets thread on permanent close)
- Modify: `src/chatsocket.ts` (uses `readThreadHistory`, `prefixMessages`, `threadSegmentCount`, `isSwapping`, `isSwitching`, `switchRevision`)
- Modify: `src/terminal.ts` (closes with `1012` `"switching"` if `isSwapping(d.name)` when `proc.exited` fires)
- Modify: `src/server.ts` (adds `GET /models`, `POST /sessions/:name/switch`, `DELETE /sessions/:name/switch`; allows `/chat` and `/attach` while `isSwapping(name)`; blocks `/answer` while `isSwitching(name)`)
- Create: `test/switch-integration.test.ts`

**Interfaces:**
- Consumes: `listSwitchModels` from `src/models.ts`; `startSwitch`, `cancelSwitch`, `isSwapping`, `isSwitching`, `swappingSnapshot`, `switchView`, `switchRevision` from `src/switcher.ts`; `readThreadHistory`, `prefixMessages`, `threadSegmentCount`, `threadTitle`, `forgetThread`, `pruneThreads` from `src/threads.ts`.
- Produces:
  - `GET /models` → `{ groups: SwitchModelGroup[] }`
  - `POST /sessions/:name/switch` → `202 SwitchView` or `200 { status: "unchanged" }`
  - `DELETE /sessions/:name/switch` → `204`
  - `Session.switch?: SwitchView` on `GET /sessions` and `/events`.

- [ ] **Step 1: Write failing integration tests in `test/switch-integration.test.ts`**

Create `test/switch-integration.test.ts` covering:
1. `GET /models` returns groups from installed tools.
2. `POST /sessions/:name/switch` validates bad kind/model (`400`), missing session (`404`), and `DELETE /sessions/:name/switch` returns `204`/`404`.
3. `listSessions` keeps a swapping session visible in the returned array even when absent from `zmx list`, attaches `switch`, and preserves the original thread title when the new session's title is `"Read notes/.../HANDOFF-a.md and do it"`.
4. `chatsocket` does not close `4000` when `find(name)` returns `undefined` during `isSwapping(name)`, reloads stitched history when `switchRevision(name)` increments, and rejects `input` with `"Switching models — try again in a moment"` while `isSwitching(name)`.
5. `terminal.ts` helper `exitCloseCode(alive, swapping)` returns `{ code: 1012, reason: "switching" }` when `swapping` is true, `{ code: 4001, reason: "detached" }` when `alive` is true, and `{ code: 4000, reason: "ended" }` otherwise.

- [ ] **Step 2: Run tests to verify they fail**

Run: `env HOME=/tmp/blimp-test-home bun test test/switch-integration.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement wiring across `src/sessions.ts`, `src/chatsocket.ts`, `src/terminal.ts`, and `src/server.ts`**

Key edits:
- **`src/sessions.ts`:**
  - Add `switch?: SwitchView` to `Session`.
  - In `listSessions`:
    - Check `const savedTitle = threadTitle(z.name);` — if `savedTitle` exists and raw title is empty, equals `z.name`, or starts with `"Read notes/"`, use `savedTitle`.
    - Attach `...(switchView(z.name) && { switch: switchView(z.name) })`.
    - For any session currently in `allSwappingSnapshots()` whose `name` is not yet in `rows`, append `{ ...snap, state: "working", switch: switchView(snap.name) ?? snap.switch }`.
  - In `killSession(name, opts?: { preserveThread?: boolean })`: after killing `zmx`, call `if (!opts?.preserveThread) forgetThread(name)`.
- **`src/chatsocket.ts`:**
  - Track `switchRev?: number` and `segCount?: number` on `ChatData`.
  - In `loadHistory`: compute `segCount = threadSegmentCount(d.name)`, `d.segCount = segCount`, `d.switchRev = switchRevision(d.name)`, read `liveMsgs`, pass through `await readThreadHistory(d.name, liveMsgs, s.cwd ?? s.dir, HISTORY, undefined, () => !!d.closed)`, and send `{ type: "history", messages }`.
  - In `tick`:
    - If `!s`: if `isSwapping(d.name)` return (hold open!); else close `4000 "ended"`.
    - Detect reload when `s.sessionId !== d.session?.sessionId || s.harness !== d.session?.harness || switchRevision(d.name) !== d.switchRev`.
    - On `readAppended`: wrap `add` with `prefixMessages(add, d.segCount ?? 0)`.
  - In `handle`: if `isSwitching(d.name)` on `"input"` or `"answer"`, send `{ type: "error", id, message: "Switching models — try again in a moment" }`.
- **`src/terminal.ts`:**
  - Export `exitCloseCode = (alive: boolean, swapping: boolean) => swapping ? { code: 1012, reason: "switching" } : alive ? { code: 4001, reason: "detached" } : { code: 4000, reason: "ended" }`.
  - In `proc.exited`: use `exitCloseCode(alive, isSwapping(d.name))`.
- **`src/server.ts`:**
  - `GET /models`: `return Response.json({ groups: listSwitchModels(await installed()) });`
  - `POST /sessions/:name/switch`: parse body, call `startSwitch(name, body, { onChange: () => publishSessionsNow(server) })`, return `200` if `unchanged` else `202`.
  - `DELETE /sessions/:name/switch`: call `cancelSwitch(name, { onChange: () => publishSessionsNow(server) })`, return `204`.
  - In `/sessions/:name/attach` and `/sessions/:name/chat`: allow upgrade when `isSwapping(name) || await sessionExists(name)`.
  - In `POST /sessions/:name/answer`: throw `HttpError(409, "Switching models — try again in a moment")` if `isSwitching(name)`.

- [ ] **Step 4: Run full server test suite**

Run: `env HOME=/tmp/blimp-test-home bun test test/`
Expected: All existing and new server tests PASS.

- [ ] **Step 5: Commit**

```bash
git add src/sessions.ts src/chatsocket.ts src/terminal.ts src/server.ts test/switch-integration.test.ts
git commit -m "blimpd: expose model switch routes and keep sockets steady across swaps"
```

---

### Task 6: Mac app model picker, switching banners, dividers, and tests

**Files:**
- Modify: `app/src/lib/api.ts`
- Modify: `app/src/lib/chat.ts`
- Modify: `app/src/lib/chatdoc.ts`
- Create: `app/src/components/ModelPicker.tsx`
- Modify: `app/src/components/ChatView.tsx`
- Modify: `app/src/components/ChatMessageView.tsx`
- Modify: `app/src/styles/app.css`
- Modify: `app/src/lib/chatdoc.test.ts`
- Modify: `app/e2e/chat.spec.ts`

**Interfaces:**
- Consumes: `GET /models`, `POST /sessions/:name/switch`, `DELETE /sessions/:name/switch`, `Session.switch`, `NoticeMessage (kind: "switch")` from `blimpd`.
- Produces:
  - `app/src/lib/api.ts`: `SwitchView`, `SwitchModelOption`, `SwitchModelGroup`, `Session.switch?: SwitchView`, `api.models()`, `api.switchSession(name, body)`, `api.cancelSwitch(name)`.
  - `app/src/components/ModelPicker.tsx`: `<ModelPicker link session hasMessages onSwitched? />`.
  - `app/src/components/ChatView.tsx`: integrates `ModelPicker`, inline `.chat-switch-bar` banner (`writing` / `swapping` / `failed`), disables composer while `writing` / `swapping`.
  - `app/src/components/ChatMessageView.tsx`: renders `role: "notice", kind: "switch"` as `.chat-switch-divider` (with optional `View handoff` button invoking `props.onOpenPath`) or `.chat-switch-inline` when `inPlace` is true.

- [ ] **Step 1: Write failing unit test in `app/src/lib/chatdoc.test.ts`**

Add test to `app/src/lib/chatdoc.test.ts`:

```ts
test("turnMeta suppresses duplicate auto ModelChangeRow right after an explicit switch notice", () => {
  const msgs: ChatMessage[] = [
    { id: "u1", at: 1000, role: "user", text: "first" },
    { id: "a1", at: 2000, role: "assistant", text: "from opus", model: "claude-opus-5-5" },
    { id: "seg-0-switch", at: 2500, role: "notice", kind: "switch", text: "Switched to AGY · Neon", file: "notes/2026-12-11/HANDOFF-a.md" },
    { id: "u2", at: 3000, role: "user", text: "second" },
    { id: "a2", at: 4000, role: "assistant", text: "from neon", model: "gemini-4-neon" },
  ];
  const list = rows(msgs, new Set());
  const meta = turnMeta(msgs, list, false);
  expect(meta.modelChanges.size).toBe(0);
});
```

- [ ] **Step 2: Run unit test to verify it fails**

Run: `cd app && bun test src/lib/chatdoc.test.ts`
Expected: FAIL — `modelChanges.size` is `1` instead of `0`.

- [ ] **Step 3: Implement `api.ts`, `chat.ts`, `chatdoc.ts`, `ModelPicker.tsx`, `ChatView.tsx`, `ChatMessageView.tsx`, and `app.css`**

Key implementation details:
- **`app/src/lib/api.ts`:**
  - Add `SwitchView`, `SwitchModelOption`, `SwitchModelGroup`, `switch?: SwitchView` on `Session`.
  - Add methods on `api()`:
    - `models: () => req<{ groups: SwitchModelGroup[] }>("/models")`
    - `switchSession: (name: string, body: { kind: string; model?: string; skipHandoff?: boolean }) => req<SwitchView | { status: "unchanged" }>(`/sessions/${encodeURIComponent(name)}/switch`, { method: "POST", body: JSON.stringify(body) })`
    - `cancelSwitch: (name: string) => req<void>(`/sessions/${encodeURIComponent(name)}/switch`, { method: "DELETE" })`
- **`app/src/lib/chat.ts`:**
  - Extend `ChatMessage` notice variant with `| { id: string; at: number; role: "notice"; kind: "switch"; text: string; file?: string; inPlace?: true }`.
- **`app/src/lib/chatdoc.ts`:**
  - In `turnMeta`: treat `m.role === "notice" && m.kind === "switch"` as resetting `prevModel = undefined` (and as a turn boundary alongside `compacted`) so the explicit switch divider replaces the auto-inferred `ModelChangeRow` for that boundary.
- **`app/src/components/ModelPicker.tsx`:**
  - Renders `<button type="button" className="chat-ctx-model model-picker-btn" aria-haspopup="menu" aria-expanded={open} disabled={!!disabledReason} title={disabledReason ?? "Switch model"}>` showing `{switching ? "Switching…" : label}` + small chevron icon.
  - Popover menu opens upward above the button (`.model-menu`), closes on outside click or `Escape`, fetches `link.api.models()` when opened.
  - Groups ordered with `session.harness` first (and Claude + GLM treated as same-harness no-handoff!), cross-harness groups tagged `<span className="model-group-tag">via handoff</span>` when `hasMessages` is true.
  - Shows a checkmark next to the active `(kind, model)`; handles unknown/custom active models cleanly without crashing.
  - Clicking an option calls `link.api.switchSession(session.name, { kind: opt.kind, model: opt.model })` and surfaces any immediate error cleanly.
- **`app/src/components/ChatView.tsx`:**
  - Replaces `{model && <span className="chat-ctx-model">{model}</span>}` with `<ModelPicker link={props.link} session={session} hasMessages={state.messages.length > 0} />` when `session.chat && !session.worker`, keeping static span otherwise.
  - Renders `.chat-switch-bar` above the composer when `session.switch` is set:
    - `writing`: `Writing handoff for ${sw.targetLabel}…` + **Cancel** button (`cancelSwitch`).
    - `swapping`: `Switching to ${sw.targetLabel}…` (Cancel disabled).
    - `failed`: error text + **Switch without handoff** button (`switchSession(..., { kind: sw.targetKind, model: sw.targetModel, skipHandoff: true })`) + **Cancel** button (`cancelSwitch`).
  - Disables composer `<textarea>` and send/attach while `sw?.state === "writing" || sw?.state === "swapping"`.
- **`app/src/components/ChatMessageView.tsx`:**
  - In `case "notice"`:
    - If `m.kind === "switch"` and `m.inPlace`: render `<div className="chat-r chat-day"><div className="chat-switch-inline" data-id={m.id}>{m.text}</div></div>`.
    - If `m.kind === "switch"`: render `<div className="chat-r chat-day"><div className="chat-sep chat-switch-divider" data-id={m.id}><span>{m.text}</span>{m.file && props.onOpenPath && <button type="button" className="chat-switch-file" onClick={() => props.onOpenPath?.(m.file!)}>View handoff</button>}</div></div>`.
- **`app/src/styles/app.css`:**
  - Style `.model-picker`, `.model-picker-btn`, `.model-menu`, `.model-group`, `.model-group-head`, `.model-group-tag`, `.model-opt`, `.chat-switch-bar`, `.chat-switch-divider`, `.chat-switch-inline`, `.chat-switch-file` matching the Quiet Document theme tokens (`--bg`, `--bg-elev`, `--border`, `--fg`, `--fg-dim`, `--accent`).

- [ ] **Step 4: Add Playwright E2E coverage in `app/e2e/chat.spec.ts` and run unit + build + E2E tests**

Add E2E test cases in `app/e2e/chat.spec.ts` verifying:
- Model picker opens above the composer, lists current harness first, tags cross-harness groups `via handoff`, and disables when working or prompting.
- Picking a same-tool model calls `POST /sessions/:name/switch` and updates the badge + shows inline switch notice.
- Cross-tool switch shows `Writing handoff…` banner + Cancel, then renders the switch divider with a clickable `View handoff` button.
- Failed handoff banner renders `Switch without handoff` and `Cancel` buttons.

Run:
- `cd app && bun test src/`
- `cd app && bun run build`
- `cd app && bun run test:e2e -- e2e/chat.spec.ts` (if Playwright browser is available in the environment)

- [ ] **Step 5: Commit**

```bash
git add app/src/lib/api.ts app/src/lib/chat.ts app/src/lib/chatdoc.ts app/src/lib/chatdoc.test.ts app/src/components/ModelPicker.tsx app/src/components/ChatView.tsx app/src/components/ChatMessageView.tsx app/src/styles/app.css app/e2e/chat.spec.ts
git commit -m "App: add in-chat model switcher picker, status banners, and switch dividers"
```
