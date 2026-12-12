import { expect, test } from "bun:test";
import type { SwitchModelGroup } from "../lib/api";
import { CLAUDE_AGY_EFFORTS, EFFORT_LEVELS, effortMenuLabel, effortsForResponse, isEffortActive, normalizeEffort } from "./EffortPicker";

test("effortMenuLabel maps known effort levels and capitalizes unknown ones", () => {
  expect(effortMenuLabel("low")).toBe("Low");
  expect(effortMenuLabel("medium")).toBe("Medium");
  expect(effortMenuLabel("high")).toBe("High");
  expect(effortMenuLabel("xhigh")).toBe("Extra high");
  expect(effortMenuLabel("max")).toBe("Max");
  expect(effortMenuLabel("ultra")).toBe("Ultra");
  expect(effortMenuLabel("persistent")).toBe("Persistent");
  expect(effortMenuLabel(" HIGH ")).toBe("High");
  expect(effortMenuLabel("turbo")).toBe("Turbo");
  expect(effortMenuLabel("")).toBe("");
});

test("normalizeEffort and isEffortActive normalize case and whitespace", () => {
  expect(normalizeEffort(undefined)).toBeUndefined();
  expect(normalizeEffort("")).toBeUndefined();
  expect(normalizeEffort("   ")).toBeUndefined();
  expect(normalizeEffort("HIGH")).toBe("high");
  expect(normalizeEffort(" xhigh ")).toBe("xhigh");

  expect(isEffortActive("high", "high")).toBe(true);
  expect(isEffortActive("HIGH", "high")).toBe(true);
  expect(isEffortActive(" medium ", "medium")).toBe(true);
  expect(isEffortActive("low", "high")).toBe(false);
  expect(isEffortActive(undefined, "high")).toBe(false);
});

test("effortsForResponse uses per-model efforts first, then server map, and falls back when efforts is omitted", () => {
  expect(CLAUDE_AGY_EFFORTS).toEqual(["low", "medium", "high", "xhigh", "max"]);
  expect(EFFORT_LEVELS).toEqual(["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);

  const custom = {
    efforts: {
      claude: ["low", "high"] as ("low" | "high")[],
      antigravity: ["medium", "xhigh"] as ("medium" | "xhigh")[],
      codex: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"] as (
        | "low"
        | "medium"
        | "high"
        | "xhigh"
        | "max"
        | "ultra"
        | "persistent"
      )[],
      glm: [],
    },
  };
  expect(effortsForResponse(custom, "claude")).toEqual(["low", "high"]);
  expect(effortsForResponse(custom, "antigravity")).toEqual(["medium", "xhigh"]);
  expect(effortsForResponse(custom, "codex")).toEqual(["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
  expect(effortsForResponse(custom, "glm")).toEqual([]);

  // Older servers omit `efforts`: Claude, Antigravity, and Codex fall back to the 5 base levels; GLM stays empty.
  expect(effortsForResponse({}, "claude")).toEqual([...CLAUDE_AGY_EFFORTS]);
  expect(effortsForResponse({}, "antigravity")).toEqual([...CLAUDE_AGY_EFFORTS]);
  expect(effortsForResponse({}, "codex")).toEqual([...CLAUDE_AGY_EFFORTS]);
  expect(effortsForResponse({}, "glm")).toEqual([]);
  expect(effortsForResponse(undefined, "claude")).toEqual([...CLAUDE_AGY_EFFORTS]);

  // Partial map where `efforts` object is provided but harness is omitted stays empty.
  expect(effortsForResponse({ efforts: { claude: ["low"] } }, "antigravity")).toEqual([]);

  // Per-model efforts from GET /models groups override harness-level efforts.
  const groups: SwitchModelGroup[] = [
    {
      harness: "codex",
      label: "OpenAI",
      options: [
        {
          kind: "codex",
          model: "gpt-6.3-astra",
          label: "GPT-6.3-Astra",
          pill: "Codex · GPT-6.3-Astra",
          efforts: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
        },
        {
          kind: "codex",
          model: "gpt-6.2-astra",
          label: "GPT-6.2-Astra",
          pill: "Codex · GPT-6.2-Astra",
          efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
        },
        {
          kind: "codex",
          model: "gpt-6.1-terra",
          label: "GPT-6.1 Terra",
          pill: "Codex · GPT-6.1 Terra",
          efforts: ["low", "medium", "high", "xhigh", "max", "ultra"],
        },
        {
          kind: "codex",
          model: "gpt-6-luna",
          label: "GPT-6-Luna",
          pill: "Codex · GPT-6-Luna",
          efforts: ["low", "medium", "high", "xhigh", "max"],
        },
      ],
    },
    {
      harness: "claude",
      label: "Claude",
      options: [{ kind: "claude", model: "opus", label: "Opus", pill: "Claude · Opus" }],
    },
  ];
  const withGroups = { groups, efforts: custom.efforts };
  expect(effortsForResponse(withGroups, "codex", { kind: "codex", harness: "codex", model: "gpt-6.3-astra" })).toEqual([
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "ultra",
    "persistent",
  ]);
  expect(effortsForResponse(withGroups, "codex", { kind: "codex", harness: "codex", model: "GPT-6.3-Astra" })).toEqual([
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "ultra",
    "persistent",
  ]);
  expect(effortsForResponse(withGroups, "codex", { kind: "codex", harness: "codex", model: "gpt-6.2-astra" })).toEqual([
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "ultra",
  ]);
  expect(effortsForResponse(withGroups, "codex", { kind: "codex", harness: "codex", model: "GPT-6.2-Astra" })).toEqual([
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "ultra",
  ]);
  expect(effortsForResponse(withGroups, "codex", { kind: "codex", harness: "codex", model: "GPT-6.1 Terra" })).toEqual([
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
    "ultra",
  ]);
  expect(effortsForResponse(withGroups, "codex", { kind: "codex", harness: "codex", model: "gpt-6-luna" })).toEqual([
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ]);
  expect(
    effortsForResponse(
      withGroups,
      "codex",
      { kind: "codex", harness: "codex", pill: { harness: "codex", text: "Codex · GPT-6-Luna" } },
      "Codex · GPT-6-Luna",
    ),
  ).toEqual(["low", "medium", "high", "xhigh", "max"]);
  // Unknown / not-yet-known Codex model falls back to res.efforts.codex.
  expect(
    effortsForResponse(
      withGroups,
      "codex",
      { kind: "codex", harness: "codex", pill: { harness: "codex", text: "Codex" } },
      "Codex",
    ),
  ).toEqual(["low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
  // Claude option without opt.efforts falls back to res.efforts.claude.
  expect(effortsForResponse(withGroups, "claude", { kind: "claude", harness: "claude", model: "claude-opus-5-5" }, "Claude · Opus")).toEqual([
    "low",
    "high",
  ]);
});
