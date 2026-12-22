import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clampEffort,
  CLAUDE_AGY_EFFORTS,
  EFFORT_LEVELS,
  effortMap,
  effortShortLabel,
  effortsForHarness,
  effortsForModel,
  isValidEffort,
  isValidModelId,
  listSwitchModels,
  resolveSwitchTarget,
  sameTargetModel,
} from "../src/models";

describe("models catalog", () => {
  test("lists only installed chat-capable harnesses with expected model options", () => {
    const home = mkdtempSync(join(tmpdir(), "blimp-models-"));
    try {
      const onlyClaude = listSwitchModels(new Set(["claude"]), home, join(home, "kinds.json"));
      expect(onlyClaude.map((g) => g.harness)).toEqual(["claude"]);
      expect(onlyClaude[0].options.map((o) => o.model)).toEqual(["fable", "opus", "sonnet", "claude-opus-5-6", "claude-sonnet-5-6", "haiku"]);

      mkdirSync(join(home, ".config", "zai"), { recursive: true });
      writeFileSync(join(home, ".config", "zai", "key"), "secret-key-12345");
      const all = listSwitchModels(new Set(["claude", "agy", "codex"]), home, join(home, "kinds.json"));
      // Codex is not signed in yet, so OpenAI group is omitted.
      expect(all.map((g) => g.harness)).toEqual(["claude", "antigravity", "glm"]);
      expect(all[1].options.map((o) => o.model)).toEqual(["gemini-4-neon", "gemini-4-hydrogen", "gemini-4-carbon"]);
      expect(all[2].options.map((o) => o.model)).toEqual(["GLM-5.3", "GLM-5.3-Flash"]);

      // Once signed in (~/.codex/auth.json exists), OpenAI group appears with dynamic/fallback models and efforts.
      mkdirSync(join(home, ".codex"), { recursive: true });
      writeFileSync(join(home, ".codex", "auth.json"), "{}");
      const withCodex = listSwitchModels(new Set(["claude", "agy", "codex"]), home, join(home, "kinds.json"));
      expect(withCodex.map((g) => g.harness)).toEqual(["claude", "antigravity", "glm", "codex"]);
      const openai = withCodex[3];
      expect(openai.label).toBe("OpenAI");
      expect(openai.options.map((o) => o.model)).toEqual([
        "gpt-6.3-astra",
        "gpt-6.2-astra",
        "gpt-6.2-sol",
        "gpt-6.1-terra",
        "gpt-6-astra",
        "gpt-6-luna",
      ]);
      expect(openai.options.find((o) => o.model === "gpt-6.3-astra")).toMatchObject({
        kind: "codex",
        label: "GPT-6.3-Astra",
        pill: "Codex · GPT-6.3-Astra",
        efforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
      });
      expect(openai.options.find((o) => o.model === "gpt-6.2-astra")).toMatchObject({
        kind: "codex",
        label: "GPT-6.2-Astra",
        pill: "Codex · GPT-6.2-Astra",
        efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
      });
      expect(openai.options.find((o) => o.model === "gpt-6-luna")?.efforts).toEqual([
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
      ]);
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
      expect(() => resolveSwitchTarget("codex", undefined, new Set(["codex"]), home, join(home, "kinds.json"))).toThrow("Codex isn't signed in");
      mkdirSync(join(home, ".codex"), { recursive: true });
      writeFileSync(join(home, ".codex", "auth.json"), "{}");
      expect(resolveSwitchTarget("codex", "gpt-6.2-astra", new Set(["codex"]), home, join(home, "kinds.json"))).toEqual({
        kind: "codex",
        harness: "codex",
        model: "gpt-6.2-astra",
        label: "Codex · GPT-6.2-Astra",
      });
      expect(() => resolveSwitchTarget("codex-login", undefined, new Set(["codex"]), home, join(home, "kinds.json"))).toThrow();
      expect(() => resolveSwitchTarget("claude-glm", "GLM-5.3", new Set(["claude"]), home, join(home, "kinds.json"))).toThrow();
      expect(() => resolveSwitchTarget("claude", "bad;rm", new Set(["claude"]), home, join(home, "kinds.json"))).toThrow();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("effort helpers validate, map, clamp, and label effort levels by harness and model", () => {
    expect(CLAUDE_AGY_EFFORTS).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(EFFORT_LEVELS).toEqual(["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
    for (const e of EFFORT_LEVELS) expect(isValidEffort(e)).toBe(true);
    for (const bad of ["HIGH", "none", "", "extreme", 1, null, undefined]) expect(isValidEffort(bad)).toBe(false);

    expect(effortsForHarness("claude")).toEqual(CLAUDE_AGY_EFFORTS);
    expect(effortsForHarness("antigravity")).toEqual(CLAUDE_AGY_EFFORTS);
    expect(effortsForHarness("codex")).toEqual(EFFORT_LEVELS);
    expect(effortsForHarness("glm")).toEqual([]);
    expect(effortMap()).toEqual({
      claude: ["low", "medium", "high", "xhigh", "max"],
      antigravity: ["low", "medium", "high", "xhigh", "max"],
      codex: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
      glm: [],
    });

    const home = mkdtempSync(join(tmpdir(), "blimp-models-eff-"));
    try {
      expect(effortsForModel("claude", "opus", home)).toEqual(CLAUDE_AGY_EFFORTS);
      expect(effortsForModel("codex", "gpt-6.3-astra", home)).toEqual(EFFORT_LEVELS);
      expect(effortsForModel("codex", "gpt-6.2-astra", home)).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
      expect(effortsForModel("codex", "gpt-6-luna", home)).toEqual(CLAUDE_AGY_EFFORTS);
      expect(effortsForModel("codex", "unknown-codex-model", home)).toEqual(CLAUDE_AGY_EFFORTS);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }

    expect(clampEffort("HIGH", "claude")).toBe("high");
    expect(clampEffort(" xhigh ", "antigravity")).toBe("xhigh");
    expect(clampEffort("ultra", "claude")).toBe("max");
    expect(clampEffort("ultra", "antigravity")).toBe("max");
    expect(clampEffort("ultra", "codex")).toBe("ultra");
    expect(clampEffort("ultra", "codex", ["low", "medium", "high", "xhigh", "max"])).toBe("max");
    expect(clampEffort("persistent", "claude")).toBe("max");
    expect(clampEffort("persistent", "antigravity")).toBe("max");
    expect(clampEffort("persistent", "codex")).toBe("persistent");
    expect(clampEffort("persistent", "codex", ["low", "medium", "high", "xhigh", "max", "ultra"])).toBe("ultra");
    expect(clampEffort("persistent", "codex", ["low", "medium", "high", "xhigh", "max"])).toBe("max");
    expect(clampEffort("low", "codex", ["medium", "high"])).toBe("medium");
    expect(clampEffort("none", "claude")).toBe("low");
    expect(clampEffort("none", "antigravity")).toBe("low");
    expect(clampEffort("high", "glm")).toBeUndefined();
    expect(clampEffort("none", "glm")).toBeUndefined();
    expect(clampEffort("", "claude")).toBeUndefined();
    expect(clampEffort("bogus", "claude")).toBeUndefined();
    expect(clampEffort(undefined, "claude")).toBeUndefined();

    expect(EFFORT_LEVELS.map(effortShortLabel)).toEqual(["Low", "Medium", "High", "Extra high", "Max", "Ultra", "Persistent"]);
  });

  test("sameTargetModel matches codex slugs and labels case-insensitively", () => {
    expect(sameTargetModel({ kind: "codex", harness: "codex", model: "gpt-6.2-astra" }, { kind: "codex", harness: "codex", model: "GPT-6.2-Astra" })).toBe(true);
    expect(sameTargetModel({ kind: "codex", harness: "codex", model: "gpt-6.1-terra" }, { kind: "codex", harness: "codex", model: "GPT-6.1 Terra" })).toBe(true);
    expect(sameTargetModel({ kind: "codex", harness: "codex", model: "gpt-6-luna" }, { kind: "codex", harness: "codex", model: "gpt-6-astra" })).toBe(false);
  });
});

test("5.6 selection pins the version instead of continuing a 5.5 session", () => {
  for (const family of ["opus", "sonnet"]) {
    const model = "claude-" + family + "-5-6";
    const target = resolveSwitchTarget("claude", model, new Set(["claude"]), "/missing", "/missing/kinds.json");
    expect(target.model).toBe(model);
    expect(target.label).toContain("5.6");
    expect(sameTargetModel({ ...target, model: model.replace("-6", "-5") }, target)).toBe(false);
    expect(sameTargetModel({ ...target, model: model + "[1m]" }, target)).toBe(true);
  }
});
