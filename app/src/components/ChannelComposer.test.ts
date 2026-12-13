import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Api, ApiError, type Kind, type SwitchModelGroup } from "../lib/api";
import { buildModelMentions } from "../lib/channels";
import type { ServerLink } from "../lib/connection";
import {
  DEFAULT_CHANNEL_MODEL_KEY,
  ChannelComposer,
  applyLeadingMention,
  buildDefaultModelOptions,
  fetchServerCatalog,
  filterLeadingMentions,
  isModelAvailabilityError,
  leadingMentionToken,
  readStoredDefaultModel,
  resolveDefaultModel,
  writeStoredDefaultModel,
  type CatalogSnapshot,
} from "./ChannelComposer";

const mkLink = (overrides: Partial<ServerLink> = {}): ServerLink =>
  ({
    id: 1,
    key: "lab",
    name: "Lab",
    home: "/home/max",
    status: "connected",
    error: "",
    sessions: [],
    ports: [],
    portsKnown: true,
    browserTabs: [],
    assistantOn: null,
    channels: { workspaces: {}, bindings: {} },
    conn: null,
    api: new Api({ id: "lab", base: "http://127.0.0.1:1", token: "t", home: "/home/max" }),
    ...overrides,
  }) as unknown as ServerLink;

describe("leadingMentionToken and applyLeadingMention", () => {
  test("matches leading @token only when caret is inside first token", () => {
    expect(leadingMentionToken("@", 1)).toEqual({ query: "", tokenEnd: 1 });
    expect(leadingMentionToken("@op", 3)).toEqual({ query: "op", tokenEnd: 3 });
    expect(leadingMentionToken("@op fix bug", 3)).toEqual({ query: "op", tokenEnd: 3 });
    expect(leadingMentionToken("@opxyz fix bug", 3)).toEqual({ query: "op", tokenEnd: 6 });

    expect(leadingMentionToken("@opus fix", 6)).toBeNull();
    expect(leadingMentionToken("hello @op", 9)).toBeNull();
    expect(leadingMentionToken("@app/src/App.tsx", 16)).toBeNull();
  });

  test("replaces leading token cleanly without doubling spaces", () => {
    expect(applyLeadingMention("@op", 3, "opus")).toEqual({ text: "@opus ", caret: 6 });
    expect(applyLeadingMention("@op fix bug", 3, "opus")).toEqual({ text: "@opus fix bug", caret: 6 });
    expect(applyLeadingMention("@opxyz fix", 6, "opus")).toEqual({ text: "@opus fix", caret: 6 });
    expect(applyLeadingMention("@op\nfix", 3, "opus")).toEqual({ text: "@opus \nfix", caret: 6 });
  });
});

describe("filterLeadingMentions", () => {
  const groups: SwitchModelGroup[] = [
    {
      harness: "claude",
      label: "Claude",
      options: [
        { kind: "claude", model: "opus", label: "Opus", pill: "Opus" },
        { kind: "claude", model: "sonnet", label: "Sonnet", pill: "Sonnet" },
      ],
    },
    {
      harness: "antigravity",
      label: "Antigravity",
      options: [{ kind: "antigravity", model: "gemini-4-neon", label: "Neon", pill: "Neon" }],
    },
  ];
  const kinds: Kind[] = [
    { id: "claude", label: "Claude Code", available: true },
    { id: "antigravity", label: "Antigravity", available: true },
    { id: "codex", label: "Codex", available: true, note: "not signed in" },
    { id: "shell", label: "Shell", available: true },
  ];
  const mentions = buildModelMentions(groups, kinds);

  test("deduplicates duplicate target aliases on empty query while surfacing model-id search matches", () => {
    const empty = filterLeadingMentions(mentions, "");
    expect(empty.map((m) => m.alias)).toEqual(["opus", "sonnet", "neon", "claude", "antigravity", "codex", "shell"]);
    expect(empty.find((m) => m.alias === "codex")?.available).toBe(false);
    expect(empty.find((m) => m.alias === "codex")?.note).toBe("not signed in");

    expect(filterLeadingMentions(mentions, "gem").map((m) => m.alias)).toEqual(["gemini-4-neon"]);
    expect(filterLeadingMentions(mentions, "ne").map((m) => m.alias)).toEqual(["neon", "sonnet"]);
    expect(filterLeadingMentions(mentions, "neo").map((m) => m.alias)).toEqual(["neon"]);
  });
});

describe("default channel model resolution and persistence", () => {
  const groups: SwitchModelGroup[] = [
    {
      harness: "codex",
      label: "OpenAI",
      options: [{ kind: "codex", model: "gpt-5.3-codex", label: "GPT-5.3 Codex", pill: "Codex · 5.3" }],
    },
    {
      harness: "claude",
      label: "Claude",
      options: [{ kind: "claude", model: "sonnet", label: "Sonnet", pill: "Sonnet" }],
    },
    {
      harness: "glm",
      label: "GLM",
      options: [{ kind: "claude-glm", model: "GLM-5.3", label: "GLM 5.3", pill: "GLM 5.3" }],
    },
  ];
  const kinds: Kind[] = [
    { id: "codex", label: "Codex", available: true, note: "not signed in" },
    { id: "claude", label: "Claude Code", available: true },
    { id: "claude-glm", label: "Claude Code on GLM", available: true },
    { id: "shell", label: "Shell", available: true },
    { id: "aider-fast", label: "Aider Fast", available: true },
  ];
  const options = buildDefaultModelOptions(groups, kinds);

  test("omits shell/codex-login and model for claude-glm/custom kinds", () => {
    expect(options.map((o) => ({ kind: o.kind, model: o.model, available: o.available }))).toEqual([
      { kind: "codex", model: "gpt-5.3-codex", available: false },
      { kind: "claude", model: "sonnet", available: true },
      { kind: "claude-glm", model: undefined, available: true },
      { kind: "aider-fast", model: undefined, available: true },
    ]);
  });

  test("falls back to first available Claude option when stored preference is absent or unavailable", () => {
    expect(resolveDefaultModel(null, options)).toEqual({
      kind: "claude",
      model: "sonnet",
      label: "Sonnet",
      harness: "claude",
    });
    expect(
      resolveDefaultModel({ kind: "codex", model: "gpt-5.3-codex", label: "GPT-5.3 Codex", harness: "codex" }, options),
    ).toEqual({
      kind: "claude",
      model: "sonnet",
      label: "Sonnet",
      harness: "claude",
    });
    expect(
      resolveDefaultModel({ kind: "claude-glm", label: "GLM 5.3", harness: "glm" }, options),
    ).toEqual({
      kind: "claude-glm",
      label: "GLM 5.3",
      harness: "glm",
    });
  });

  test("round-trips default model preference in localStorage safely", () => {
    const store = new Map<string, string>();
    const prev = globalThis.localStorage;
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
      },
    });
    try {
      expect(readStoredDefaultModel()).toBeNull();
      writeStoredDefaultModel({ kind: "claude", model: "opus", label: "Opus", harness: "claude" });
      expect(store.get(DEFAULT_CHANNEL_MODEL_KEY)).toBe(
        JSON.stringify({ kind: "claude", model: "opus", label: "Opus", harness: "claude" }),
      );
      expect(readStoredDefaultModel()).toEqual({ kind: "claude", model: "opus", label: "Opus", harness: "claude" });
    } finally {
      Object.defineProperty(globalThis, "localStorage", { configurable: true, value: prev });
    }
  });
});

describe("isModelAvailabilityError and ChannelComposer SSR", () => {
  test("detects key/sign-in/installed/available errors for Open Models settings action", () => {
    expect(isModelAvailabilityError("not signed in to Codex")).toBe(true);
    expect(isModelAvailabilityError("Z.AI API key is missing")).toBe(true);
    expect(isModelAvailabilityError("Claude isn't installed on this server")).toBe(true);
    expect(isModelAvailabilityError("Model is not available")).toBe(true);
    expect(isModelAvailabilityError("Network timeout")).toBe(false);
  });

  test("renders composer placeholder, attach button, default model chip, and send button", () => {
    const html = renderToStaticMarkup(
      createElement(ChannelComposer, {
        link: mkLink(),
        dir: "/w/repo",
        channelId: "general",
        channelName: "general",
        onStarted: () => {},
        onOpenModels: () => {},
        onNotice: () => {},
      }),
    );

    expect(html).toContain('placeholder="Message #general or type @model to pick…"');
    expect(html).toContain('aria-label="Attach files"');
    expect(html).toContain("ch-model-chip");
    expect(html).toContain(">Claude<");
    expect(html).toContain('aria-label="Send"');
  });
});

describe("fetchServerCatalog", () => {
  const existing: CatalogSnapshot = {
    linkId: 1,
    groups: [
      {
        harness: "claude",
        label: "Claude",
        options: [{ kind: "claude", model: "opus", label: "Opus", pill: "Opus" }],
      },
    ],
    kinds: [{ id: "claude", label: "Claude Code", available: true }],
  };

  test("preserves existing catalog for same linkId on transient models/kinds errors", async () => {
    const flakyApi = {
      models: async () => {
        throw new Error("timeout");
      },
      kinds: async () => [{ id: "shell", label: "Shell", available: true }],
    };
    expect(await fetchServerCatalog(flakyApi, 1, existing)).toEqual(existing);
    expect(await fetchServerCatalog(flakyApi, 2, existing)).toBeNull();
  });

  test("falls back to empty groups when /models returns 404 on older blimpd", async () => {
    const legacyApi = {
      models: async () => {
        throw new ApiError(404, "not found");
      },
      kinds: async () => [{ id: "claude", label: "Claude Code", available: true }],
    };
    expect(await fetchServerCatalog(legacyApi, 1, null)).toEqual({
      linkId: 1,
      groups: [],
      kinds: [{ id: "claude", label: "Claude Code", available: true }],
    });
  });
});
