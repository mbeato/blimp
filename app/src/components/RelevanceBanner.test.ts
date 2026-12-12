import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { RelevancePing } from "../lib/api";
import { RelevanceBanner } from "./RelevanceBanner";

test("RelevanceBanner renders zero chrome when there are no visible pings", () => {
  expect(renderToStaticMarkup(createElement(RelevanceBanner, { pings: undefined, onDismiss: () => {}, onSwitch: () => {} }))).toBe("");
  expect(renderToStaticMarkup(createElement(RelevanceBanner, { pings: [], onDismiss: () => {}, onSwitch: () => {} }))).toBe("");
  const dismissed: RelevancePing = {
    id: "ping_1",
    from: "agy-1",
    fromTitle: "Socket fix",
    fromHarness: "antigravity",
    to: "codex-2",
    text: "Raised frame limit.",
    at: 1,
    dismissed: true,
  };
  expect(renderToStaticMarkup(createElement(RelevanceBanner, { pings: [dismissed], onDismiss: () => {}, onSwitch: () => {} }))).toBe("");
});

test("RelevanceBanner renders newest ping, extra count, Switch button, and Dismiss button", () => {
  const p1: RelevancePing = {
    id: "ping_1",
    from: "agy-1",
    fromTitle: "Socket fix",
    fromHarness: "antigravity",
    fromBranch: "fix-ws",
    to: "codex-2",
    text: "Raised chat WebSocket frame cap to 1 MiB.",
    at: 2,
  };
  const p2: RelevancePing = {
    id: "ping_2",
    from: "claude-3",
    fromTitle: "Auth",
    fromHarness: "claude",
    to: "codex-2",
    text: "Token TTL is now 15 minutes.",
    at: 1,
  };
  const html = renderToStaticMarkup(createElement(RelevanceBanner, { pings: [p1, p2], onDismiss: () => {}, onSwitch: () => {} }));
  expect(html).toContain("ping-banner");
  expect(html).toContain("Heads-up");
  expect(html).toContain("Socket fix (agy-1)");
  expect(html).toContain("Antigravity, fix-ws");
  expect(html).toContain("Raised chat WebSocket frame cap to 1 MiB.");
  expect(html).toContain("+1 more");
  expect(html).toContain("Switch to agy-1");
  expect(html).toContain("Dismiss sibling heads-up");
});

test("RelevanceBanner hides optimistically dismissed ids and falls through to the next ping", () => {
  const p1: RelevancePing = {
    id: "ping_1",
    from: "agy-1",
    fromTitle: "Socket fix",
    fromHarness: "antigravity",
    to: "codex-2",
    text: "First finding.",
    at: 2,
  };
  const p2: RelevancePing = {
    id: "ping_2",
    from: "claude-3",
    fromTitle: "Auth",
    fromHarness: "claude",
    to: "codex-2",
    text: "Second finding.",
    at: 1,
  };
  const html = renderToStaticMarkup(
    createElement(RelevanceBanner, { pings: [p1, p2], dismissedIds: new Set(["ping_1"]), onDismiss: () => {}, onSwitch: () => {} }),
  );
  expect(html).toContain("Second finding.");
  expect(html).not.toContain("First finding.");

  expect(
    renderToStaticMarkup(
      createElement(RelevanceBanner, { pings: [p1, p2], dismissedIds: new Set(["ping_1", "ping_2"]), onDismiss: () => {}, onSwitch: () => {} }),
    ),
  ).toBe("");

  // Omits Switch button when the source session has already ended
  const endedHtml = renderToStaticMarkup(
    createElement(RelevanceBanner, { pings: [p1], liveSessions: new Set(["codex-2"]), onDismiss: () => {}, onSwitch: () => {} }),
  );
  expect(endedHtml).toContain("First finding.");
  expect(endedHtml).not.toContain("Switch to agy-1");
});
