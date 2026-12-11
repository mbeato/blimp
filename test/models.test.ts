import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clampEffort,
  EFFORT_LEVELS,
  effortMap,
  effortShortLabel,
  effortsForHarness,
  isValidEffort,
  isValidModelId,
  listSwitchModels,
  resolveSwitchTarget,
} from "../src/models";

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

  test("effort helpers validate, map, clamp, and label effort levels by harness", () => {
    expect(EFFORT_LEVELS).toEqual(["low", "medium", "high", "xhigh", "max"]);
    for (const e of EFFORT_LEVELS) expect(isValidEffort(e)).toBe(true);
    for (const bad of ["HIGH", "none", "", "extreme", 1, null, undefined]) expect(isValidEffort(bad)).toBe(false);

    expect(effortsForHarness("claude")).toEqual(EFFORT_LEVELS);
    expect(effortsForHarness("antigravity")).toEqual(EFFORT_LEVELS);
    expect(effortsForHarness("glm")).toEqual([]);
    expect(effortMap()).toEqual({
      claude: ["low", "medium", "high", "xhigh", "max"],
      antigravity: ["low", "medium", "high", "xhigh", "max"],
      glm: [],
    });

    expect(clampEffort("HIGH", "claude")).toBe("high");
    expect(clampEffort(" xhigh ", "antigravity")).toBe("xhigh");
    expect(clampEffort("none", "claude")).toBe("low");
    expect(clampEffort("none", "antigravity")).toBe("low");
    expect(clampEffort("high", "glm")).toBeUndefined();
    expect(clampEffort("none", "glm")).toBeUndefined();
    expect(clampEffort("", "claude")).toBeUndefined();
    expect(clampEffort("bogus", "claude")).toBeUndefined();
    expect(clampEffort(undefined, "claude")).toBeUndefined();

    expect(EFFORT_LEVELS.map(effortShortLabel)).toEqual(["Low", "Medium", "High", "Extra high", "Max"]);
  });
});
