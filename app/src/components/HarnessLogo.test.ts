import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Harness } from "../lib/api";
import { HarnessLogo, shortPillText } from "./HarnessLogo";

test("shortPillText strips provider prefix for claude, antigravity, and codex when present", () => {
  expect(shortPillText({ harness: "antigravity", text: "AGY · Neon" })).toBe("Neon");
  expect(shortPillText({ harness: "claude", text: "Claude · Fable" })).toBe("Fable");
  expect(shortPillText({ harness: "codex", text: "Codex · GPT-6.3-Astra" })).toBe("GPT-6.3-Astra");
  expect(shortPillText({ harness: "claude", text: "Claude ·  Opus  " })).toBe("Opus");
  expect(shortPillText({ harness: "antigravity", text: "AGY · Gemini · Pro" })).toBe("Gemini · Pro");
});

test("shortPillText preserves labels without a separator or with an empty model suffix", () => {
  expect(shortPillText({ harness: "codex", text: "Codex" })).toBe("Codex");
  expect(shortPillText({ harness: "codex", text: "Codex sign-in" })).toBe("Codex sign-in");
  expect(shortPillText({ harness: "claude", text: "Claude" })).toBe("Claude");
  expect(shortPillText({ harness: "antigravity", text: "Antigravity" })).toBe("Antigravity");
  expect(shortPillText({ harness: "claude", text: "Claude · " })).toBe("Claude · ");
  expect(shortPillText({ harness: "codex", text: "Codex ·   " })).toBe("Codex ·   ");
});

test("shortPillText keeps glm, shell, run, and custom text unchanged", () => {
  expect(shortPillText({ harness: "glm", text: "GLM-5.4" })).toBe("GLM-5.4");
  expect(shortPillText({ harness: "glm", text: "GLM · 5.4" })).toBe("GLM · 5.4");
  expect(shortPillText({ harness: "shell", text: "Shell" })).toBe("Shell");
  expect(shortPillText({ harness: "run", text: "Run" })).toBe("Run");
  expect(shortPillText({ harness: "custom", text: "My · Tool" })).toBe("My · Tool");
});

test("HarnessLogo renders crisp currentColor SVGs for known harnesses and null for custom/unknown", () => {
  const known: Harness[] = ["claude", "antigravity", "codex", "glm", "shell", "run"];
  const markups = new Map<Harness, string>();

  for (const harness of known) {
    const html = renderToStaticMarkup(createElement(HarnessLogo, { harness }));
    expect(html).toContain("<svg");
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('class="harness-logo"');
    expect(html).toContain('width="12"');
    expect(html).toContain('height="12"');
    expect(html).toContain("currentColor");
    markups.set(harness, html);
  }

  expect(markups.get("shell")).toBe(markups.get("run")!);
  expect(new Set([markups.get("claude"), markups.get("antigravity"), markups.get("codex"), markups.get("glm"), markups.get("shell")]).size).toBe(5);

  const sized = renderToStaticMarkup(createElement(HarnessLogo, { harness: "claude", size: 14 }));
  expect(sized).toContain('width="14"');
  expect(sized).toContain('height="14"');

  expect(renderToStaticMarkup(createElement(HarnessLogo, { harness: "custom" }))).toBe("");
  expect(renderToStaticMarkup(createElement(HarnessLogo, { harness: "unknown" as Harness }))).toBe("");
});
