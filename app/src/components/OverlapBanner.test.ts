import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Overlap } from "../lib/api";
import { OverlapBanner } from "./OverlapBanner";

test("OverlapBanner renders zero chrome when there are no overlaps", () => {
  expect(renderToStaticMarkup(createElement(OverlapBanner, { overlaps: undefined, onSwitch: () => {} }))).toBe("");
  expect(renderToStaticMarkup(createElement(OverlapBanner, { overlaps: [], onSwitch: () => {} }))).toBe("");
});

test("OverlapBanner renders overlap details and Switch button when overlaps exist", () => {
  const ov: Overlap = {
    with: "codex-1804",
    withTitle: "Fix queue",
    withHarness: "codex",
    withBranch: "eng-1514",
    kind: "file-overlap",
    files: ["backend/gtm/qualify.py"],
    at: 1,
  };
  const html = renderToStaticMarkup(createElement(OverlapBanner, { overlaps: [ov], onSwitch: () => {} }));
  expect(html).toContain("overlap-banner");
  expect(html).toContain("Overlap");
  expect(html).toContain("backend/gtm/qualify.py");
  expect(html).toContain("Switch to codex-1804");
  expect(html).toContain("Dismiss overlap warning");
});

test("OverlapBanner prioritizes and highlights merge conflicts", () => {
  const ovs: Overlap[] = [
    { with: "codex-1", withTitle: "Queue", withHarness: "codex", kind: "file-overlap", files: ["a.ts"], at: 1 },
    { with: "agy-2", withTitle: "Auth", withHarness: "antigravity", withBranch: "feat/auth", kind: "merge-conflict", files: ["src/auth.ts"], at: 2 },
  ];
  const html = renderToStaticMarkup(createElement(OverlapBanner, { overlaps: ovs, onSwitch: () => {} }));
  expect(html).toContain("overlap-banner conflict");
  expect(html).toContain("Conflict");
  expect(html).toContain("src/auth.ts");
  expect(html).toContain("Switch to agy-2");
  expect(html).toContain("+1 more");
});

test("OverlapBanner respects controlled dismissedSig per session and reappears on new overlaps", () => {
  const ov1: Overlap = { with: "codex-1", withTitle: "Queue", withHarness: "codex", kind: "file-overlap", files: ["a.ts"], at: 1 };
  const ov2: Overlap = { with: "codex-1", withTitle: "Queue", withHarness: "codex", kind: "file-overlap", files: ["a.ts", "b.ts"], at: 2 };
  const sig1 = JSON.stringify([["codex-1", "file-overlap", ["a.ts"]]]);
  expect(renderToStaticMarkup(createElement(OverlapBanner, { overlaps: [ov1], dismissedSig: sig1, onDismiss: () => {}, onSwitch: () => {} }))).toBe("");
  const nextHtml = renderToStaticMarkup(createElement(OverlapBanner, { overlaps: [ov2], dismissedSig: sig1, onDismiss: () => {}, onSwitch: () => {} }));
  expect(nextHtml).toContain("b.ts");
});
