import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Session } from "../lib/api";
import { ChatMention, buildMentionItems } from "./ChatMention";

const mkSession = (overrides: Partial<Session>): Session => ({
  name: "blimp-1",
  kind: "claude",
  harness: "claude",
  pid: 1,
  clients: 0,
  created: 100,
  dir: "/w/repo",
  cmd: "claude",
  title: "Fix auth",
  status: "idle",
  state: "done",
  ...overrides,
});

const markOf = (s: Session) =>
  s.state === "waiting" ? "waiting" : s.unread ? "unread" : s.state === "working" ? "working" : "idle";

describe("buildMentionItems", () => {
  const current = mkSession({ name: "blimp-self", title: "Current" });
  const peer = mkSession({ name: "blimp-peer", title: "Peer thread", state: "waiting" });
  const coord = mkSession({
    name: "coord-abc123def456-general",
    dir: "/home/max/.blimp/coordinators/abc123def456/general",
    title: "Coordinator",
    coordinator: { workspace: "/w/repo", channelId: "general" },
  });
  const files = ["src/auth.ts", "src/peer-notes.md", "README.md"];

  test("^ trigger returns non-coordinator sibling sessions only with ^ prefix", () => {
    const items = buildMentionItems("^", "", [current, peer, coord], current.name, files, markOf);
    expect(items).toEqual([
      {
        kind: "session",
        key: "session:blimp-peer",
        label: "Peer thread",
        sub: "blimp-peer",
        insert: "^blimp-peer",
        mark: "waiting",
        harness: "claude",
      },
    ]);
  });

  test("@ trigger returns files only with @ prefix", () => {
    const items = buildMentionItems("@", "peer", [current, peer, coord], current.name, files, markOf);
    expect(items).toEqual([
      {
        kind: "file",
        key: "file:src/peer-notes.md",
        label: "peer-notes.md",
        sub: "src",
        insert: "@src/peer-notes.md",
      },
    ]);
  });
});

describe("ChatMention", () => {
  test("renders Sessions-only list for ^ and Files-only list for @ with clean accessibility labels", () => {
    const sessionHtml = renderToStaticMarkup(
      createElement(ChatMention, {
        trigger: "^",
        items: [{ kind: "session", key: "session:blimp-peer", label: "Peer", sub: "blimp-peer", insert: "^blimp-peer", mark: "idle" }],
        active: 0,
        onHover: () => {},
        onPick: () => {},
      }),
    );
    expect(sessionHtml).toContain('aria-label="Sessions"');
    expect(sessionHtml).toContain("<h4>Sessions</h4>");
    expect(sessionHtml).not.toContain("<h4>Files</h4>");

    const fileHtml = renderToStaticMarkup(
      createElement(ChatMention, {
        trigger: "@",
        items: [{ kind: "file", key: "file:src/a.ts", label: "a.ts", sub: "src", insert: "@src/a.ts" }],
        active: 0,
        onHover: () => {},
        onPick: () => {},
      }),
    );
    expect(fileHtml).toContain('aria-label="Files"');
    expect(fileHtml).toContain("<h4>Files</h4>");
    expect(fileHtml).not.toContain("<h4>Sessions</h4>");

    const emptySessionHtml = renderToStaticMarkup(
      createElement(ChatMention, {
        trigger: "^",
        items: [],
        active: 0,
        loading: false,
        onHover: () => {},
        onPick: () => {},
      }),
    );
    expect(emptySessionHtml).toContain("No matching sessions");

    const loadingFileHtml = renderToStaticMarkup(
      createElement(ChatMention, {
        trigger: "@",
        items: [],
        active: 0,
        loading: true,
        onHover: () => {},
        onPick: () => {},
      }),
    );
    expect(loadingFileHtml).toContain("Loading files…");
  });
});
