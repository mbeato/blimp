import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  adjacentSessionToken,
  ComposerInput,
  parseComposerTokens,
  removeSessionToken,
  type ComposerSessionRef,
} from "./ComposerInput";
import { harnessLogoSvg } from "./HarnessLogo";

const REFS = new Map<string, ComposerSessionRef>([
  ["characterquilt-230553", { name: "characterquilt-230553", title: "Fix auth flow", harness: "codex" }],
  ["blimp-123456", { name: "blimp-123456", title: "Sidebar polish", harness: "claude" }],
  ["blimp-123456-2", { name: "blimp-123456-2", title: "Second pass", harness: "antigravity" }],
]);

describe("parseComposerTokens", () => {
  test("turns explicit ^session references into session tokens while leaving prose and unknown refs plain", () => {
    const tokens = parseComposerTokens(
      "Compare ^characterquilt-230553 with ^blimp-123456-2 and ^unknown-999 or characterquilt-230553.",
      REFS,
    );
    expect(tokens).toEqual([
      { kind: "text", text: "Compare ", start: 0, end: 8 },
      {
        kind: "session",
        ref: "^characterquilt-230553",
        name: "characterquilt-230553",
        title: "Fix auth flow",
        harness: "codex",
        start: 8,
        end: 30,
      },
      { kind: "text", text: " with ", start: 30, end: 36 },
      {
        kind: "session",
        ref: "^blimp-123456-2",
        name: "blimp-123456-2",
        title: "Second pass",
        harness: "antigravity",
        start: 36,
        end: 51,
      },
      { kind: "text", text: " and ^unknown-999 or characterquilt-230553.", start: 51, end: 94 },
    ]);
  });

  test("respects word boundaries before and after ^session", () => {
    expect(parseComposerTokens("foo^blimp-123456 bar ^blimp-123456x", REFS)).toEqual([
      { kind: "text", text: "foo^blimp-123456 bar ^blimp-123456x", start: 0, end: 35 },
    ]);
  });

  test("handles empty text and empty refs cleanly", () => {
    expect(parseComposerTokens("", REFS)).toEqual([]);
    expect(parseComposerTokens("hello ^blimp-123456", new Map())).toEqual([
      { kind: "text", text: "hello ^blimp-123456", start: 0, end: 19 },
    ]);
  });
});

describe("adjacentSessionToken and removeSessionToken", () => {
  const text = "check ^characterquilt-230553 please";
  const tokens = parseComposerTokens(text, REFS);

  test("finds adjacent pill for atomic Backspace and Delete", () => {
    expect(adjacentSessionToken(tokens, 28, "backward")?.name).toBe("characterquilt-230553");
    expect(adjacentSessionToken(tokens, 29, "backward")).toBeNull();
    expect(adjacentSessionToken(tokens, 6, "forward")?.name).toBe("characterquilt-230553");
    expect(adjacentSessionToken(tokens, 5, "forward")).toBeNull();
  });

  test("removes pill and collapses duplicate surrounding space", () => {
    expect(removeSessionToken(text, 6, 28)).toEqual({
      text: "check please",
      caret: 6,
    });
    expect(removeSessionToken("^characterquilt-230553 hi", 0, 22)).toEqual({
      text: "hi",
      caret: 0,
    });
    expect(removeSessionToken("see ^characterquilt-230553.", 4, 26)).toEqual({
      text: "see .",
      caret: 4,
    });
  });
});

describe("harnessLogoSvg and ComposerInput SSR", () => {
  test("returns SVG markup for known harnesses and empty string for custom/undefined", () => {
    expect(harnessLogoSvg("claude")).toContain("harness-logo");
    expect(harnessLogoSvg("codex")).toContain("harness-logo");
    expect(harnessLogoSvg("antigravity")).toContain("harness-logo");
    expect(harnessLogoSvg("glm")).toContain("harness-logo");
    expect(harnessLogoSvg("shell")).toContain("harness-logo");
    expect(harnessLogoSvg("custom")).toBe("");
    expect(harnessLogoSvg(undefined)).toBe("");
  });

  test("renders accessible textbox attributes and data-value", () => {
    const html = renderToStaticMarkup(
      createElement(ComposerInput, {
        value: "",
        sessionRefs: REFS,
        onChange: () => {},
        ariaLabel: "Message",
        placeholder: "Message Claude…",
      }),
    );
    expect(html).toContain('role="textbox"');
    expect(html).toContain('aria-label="Message"');
    expect(html).toContain('data-placeholder="Message Claude…"');
    expect(html).toContain('data-empty="true"');
    expect(html).toContain('data-value=""');
  });
});
