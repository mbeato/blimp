import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { isStartableCodeLang } from "./ChatMessageView";
import {
  buildStartSessionRequest,
  menuPosition,
  StartWithMenu,
  type StartWithController,
} from "./StartWithMenu";

function mkController(overrides: Partial<StartWithController> = {}): StartWithController {
  return {
    open: null,
    options: [],
    loading: false,
    starting: false,
    lastModel: null,
    started: null,
    error: "",
    openFor: () => {},
    close: () => {},
    pick: async () => {},
    dismissStarted: () => {},
    dismissError: () => {},
    ...overrides,
  };
}

describe("isStartableCodeLang", () => {
  test("enables Start with on unlabeled, plain text, and Markdown blocks", () => {
    for (const lang of ["", "   ", "text", "TEXT", "txt", "plain", "plaintext", "md", "Markdown", "  markdown  "]) {
      expect(isStartableCodeLang(lang)).toBe(true);
    }
  });

  test("keeps Start with off regular code blocks", () => {
    for (const lang of ["TypeScript", "TSX", "JavaScript", "Shell", "bash", "Python", "JSON", "Diff", "YAML", "HTML", "CSS", "Swift", "SQL"]) {
      expect(isStartableCodeLang(lang)).toBe(false);
    }
  });
});

describe("buildStartSessionRequest", () => {
  test("includes dir, kind, optional model, trimmed prompt, and optional channelId", () => {
    expect(
      buildStartSessionRequest({
        dir: "/Users/mbeato/repo",
        kind: "claude",
        model: "opus",
        prompt: "  Read notes/2026-12-16/HANDOFF-01.md and do it\n",
        channelId: "ch-security",
      }),
    ).toEqual({
      dir: "/Users/mbeato/repo",
      kind: "claude",
      model: "opus",
      prompt: "Read notes/2026-12-16/HANDOFF-01.md and do it",
      channelId: "ch-security",
    });
  });

  test("omits empty model and channelId and rejects empty prompt or dir", () => {
    expect(
      buildStartSessionRequest({
        dir: "/Users/mbeato/repo",
        kind: "codex",
        prompt: "Review PR #42",
      }),
    ).toEqual({
      dir: "/Users/mbeato/repo",
      kind: "codex",
      prompt: "Review PR #42",
    });

    expect(buildStartSessionRequest({ dir: "/Users/mbeato/repo", kind: "claude", prompt: "   \n  " })).toBeNull();
    expect(buildStartSessionRequest({ dir: "", kind: "claude", prompt: "Do it" })).toBeNull();
  });
});

describe("menuPosition", () => {
  test("opens below the anchor when there is enough vertical room", () => {
    expect(menuPosition({ top: 120, bottom: 142, left: 600, right: 720 }, 1000, 800)).toEqual({
      top: 146,
      right: 280,
    });
  });

  test("flips above the anchor when near the bottom of the viewport", () => {
    expect(menuPosition({ top: 680, bottom: 702, left: 600, right: 720 }, 1000, 800)).toEqual({
      bottom: 124,
      right: 280,
    });
  });

  test("stays below if there is even less space above than below", () => {
    expect(menuPosition({ top: 60, bottom: 82, left: 600, right: 720 }, 1000, 260)).toEqual({
      top: 86,
      right: 280,
    });
  });

  test("clamps right margin to at least 8px and prevents left-edge overflow on narrow panes", () => {
    expect(menuPosition({ top: 100, bottom: 122, left: 950, right: 1010 }, 1000, 800)).toEqual({
      top: 126,
      right: 8,
    });
    expect(menuPosition({ top: 100, bottom: 122, left: 20, right: 100 }, 320, 800)).toEqual({
      top: 126,
      right: 116,
    });
  });
});

describe("StartWithMenu toast rendering", () => {
  test("renders nothing when closed with no toast", () => {
    const html = renderToStaticMarkup(
      createElement(StartWithMenu, { controller: mkController(), onOpenSession: () => {} }),
    );
    expect(html).toBe("");
  });

  test("renders started confirmation with model, channel, and Open action", () => {
    const html = renderToStaticMarkup(
      createElement(StartWithMenu, {
        controller: mkController({
          started: { sessionName: "blimp-123456", modelLabel: "Opus", channelName: "security" },
        }),
        onOpenSession: () => {},
      }),
    );
    expect(html).toContain("Started with Opus in #security");
    expect(html).toContain('class="chat-start-open"');
    expect(html).toContain(">Open</button>");
  });

  test("omits channel suffix when channelName is absent", () => {
    const html = renderToStaticMarkup(
      createElement(StartWithMenu, {
        controller: mkController({
          started: { sessionName: "blimp-999999", modelLabel: "GPT-6.3-Astra" },
        }),
        onOpenSession: () => {},
      }),
    );
    expect(html).toContain("Started with GPT-6.3-Astra</span>");
    expect(html).not.toContain(" in #");
  });

  test("renders error state over started banner", () => {
    const html = renderToStaticMarkup(
      createElement(StartWithMenu, {
        controller: mkController({
          started: { sessionName: "blimp-123456", modelLabel: "Opus", channelName: "security" },
          error: "Not connected to server.",
        }),
        onOpenSession: () => {},
      }),
    );
    expect(html).toContain('class="chat-start-toast error"');
    expect(html).toContain("Not connected to server.");
    expect(html).not.toContain("chat-start-open");
  });
});
