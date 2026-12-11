import { expect, test } from "bun:test";
import { EFFORT_LEVELS, effortMenuLabel, effortsForResponse, isEffortActive, normalizeEffort } from "./EffortPicker";

test("effortMenuLabel maps known effort levels and capitalizes unknown ones", () => {
  expect(effortMenuLabel("low")).toBe("Low");
  expect(effortMenuLabel("medium")).toBe("Medium");
  expect(effortMenuLabel("high")).toBe("High");
  expect(effortMenuLabel("xhigh")).toBe("Extra high");
  expect(effortMenuLabel("max")).toBe("Max");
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

test("effortsForResponse uses server map and falls back when efforts is omitted", () => {
  const custom = {
    efforts: {
      claude: ["low", "high"] as ("low" | "high")[],
      antigravity: ["medium", "xhigh"] as ("medium" | "xhigh")[],
      glm: [],
    },
  };
  expect(effortsForResponse(custom, "claude")).toEqual(["low", "high"]);
  expect(effortsForResponse(custom, "antigravity")).toEqual(["medium", "xhigh"]);
  expect(effortsForResponse(custom, "glm")).toEqual([]);

  // Older servers omit `efforts`: Claude and Antigravity fall back to all 5 levels; GLM stays empty.
  expect(effortsForResponse({}, "claude")).toEqual([...EFFORT_LEVELS]);
  expect(effortsForResponse({}, "antigravity")).toEqual([...EFFORT_LEVELS]);
  expect(effortsForResponse({}, "glm")).toEqual([]);
  expect(effortsForResponse(undefined, "claude")).toEqual([...EFFORT_LEVELS]);

  // Partial map where `efforts` object is provided but harness is omitted stays empty.
  expect(effortsForResponse({ efforts: { claude: ["low"] } }, "antigravity")).toEqual([]);
});
