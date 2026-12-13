import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Api, ApiError, type Kind, type SwitchModelGroup } from "../lib/api";
import { buildModelMentions, parseChannelMention } from "../lib/channels";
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
  resolveSubmitCatalog,
  uploadComposerAttachments,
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

describe("uploadComposerAttachments", () => {
  test("uploads attachments to link.home/.blimp/uploads using freePlainUploadName and emits @<uploadedPath> refs", async () => {
    const mkdirs: string[] = [];
    const listedDirs: string[] = [];
    const uploads: { dir: string; as: string | undefined }[] = [];
    const recorded: Record<string, string> = {};

    const link = mkLink({ home: "/home/max" });
    const api = {
      fsMkdir: async (path: string) => {
        mkdirs.push(path);
        return { path };
      },
      fsList: async (path: string) => {
        listedDirs.push(path);
        return {
          path,
          entries: [{ name: "my-image.png", kind: "file" as const, size: 1, mtime: 1 }],
        };
      },
    };

    const res = await uploadComposerAttachments({
      link,
      api,
      dir: "/w/project-repo",
      attachments: [
        { id: "a1", item: { name: "my image.png", file: new File(["1"], "my image.png") } },
        { id: "a2", item: { name: "already.png" }, uploadedPath: "/home/max/.blimp/uploads/already.png" },
      ],
      isStale: () => false,
      onUploaded: (id, path) => {
        recorded[id] = path;
      },
      uploadFile: async (_link, dir, _item, _mode, as) => {
        uploads.push({ dir, as });
        return `${dir}/${as}`;
      },
    });

    expect(mkdirs).toEqual(["/home/max/.blimp", "/home/max/.blimp/uploads"]);
    expect(listedDirs).toEqual(["/home/max/.blimp/uploads"]);
    expect(uploads).toEqual([{ dir: "/home/max/.blimp/uploads", as: "my-image-2.png" }]);
    expect(recorded).toEqual({ a1: "/home/max/.blimp/uploads/my-image-2.png" });
    expect(res).toEqual({
      stale: false,
      fileRefs: ["@/home/max/.blimp/uploads/my-image-2.png", "@/home/max/.blimp/uploads/already.png"],
    });
    expect(res.fileRefs.every((r) => !/\s/.test(r))).toBe(true);
  });

  test("falls back to project dir when link.home is empty", async () => {
    const uploads: { dir: string; as: string | undefined }[] = [];
    const res = await uploadComposerAttachments({
      link: mkLink({ home: "" }),
      api: {
        fsMkdir: async (path: string) => ({ path }),
        fsList: async (path: string) => ({ path, entries: [] }),
      },
      dir: "/w/project-repo",
      attachments: [{ id: "a1", item: { name: "shot 1.png" } }],
      isStale: () => false,
      onUploaded: () => {},
      uploadFile: async (_link, dir, _item, _mode, as) => {
        uploads.push({ dir, as });
        return `${dir}/${as}`;
      },
    });

    expect(uploads).toEqual([{ dir: "/w/project-repo/.blimp/uploads", as: "shot-1.png" }]);
    expect(res.fileRefs).toEqual(["@/w/project-repo/.blimp/uploads/shot-1.png"]);
  });
});

describe("resolveSubmitCatalog", () => {
  test("force-refreshes stale catalog on retry after Open Models settings so newly available @model parses cleanly", async () => {
    const staleCatalog: CatalogSnapshot = {
      linkId: 1,
      groups: [
        {
          harness: "codex",
          label: "Codex",
          options: [{ kind: "codex", model: "gpt-5.3-codex", label: "GPT-5.3 Codex", pill: "Codex · 5.3" }],
        },
      ],
      kinds: [{ id: "codex", label: "Codex", available: true, note: "not signed in" }],
    };
    const refreshedCatalog: CatalogSnapshot = {
      linkId: 1,
      groups: staleCatalog.groups,
      kinds: [{ id: "codex", label: "Codex", available: true }],
    };

    const forceCalls: boolean[] = [];
    const resolved = await resolveSubmitCatalog({
      rawText: "@codex fix auth",
      linkId: 1,
      needsCatalogRefresh: true,
      currentCatalog: staleCatalog,
      inFlightLinkId: null,
      mentions: buildModelMentions(staleCatalog.groups, staleCatalog.kinds),
      selectedDefault: { kind: "claude", label: "Claude", harness: "claude" },
      storedDefault: null,
      loadCatalog: async (force) => {
        forceCalls.push(force);
        return refreshedCatalog;
      },
      isStale: () => false,
    });

    expect(forceCalls).toEqual([true]);
    expect(resolved.stale).toBe(false);
    expect(parseChannelMention("@codex fix auth", resolved.mentions)).toEqual({
      matched: true,
      available: true,
      alias: "codex",
      kind: "codex",
      model: undefined,
      harness: "codex",
      prompt: "fix auth",
    });
    expect(parseChannelMention("@gpt-5.3-codex fix auth", resolved.mentions)).toEqual({
      matched: true,
      available: true,
      alias: "gpt-5.3-codex",
      kind: "codex",
      model: "gpt-5.3-codex",
      harness: "codex",
      prompt: "fix auth",
    });

    // Returns stale: true if context/request becomes stale while awaiting catalog refresh.
    const staleRes = await resolveSubmitCatalog({
      rawText: "@codex fix auth",
      linkId: 1,
      needsCatalogRefresh: true,
      currentCatalog: staleCatalog,
      inFlightLinkId: null,
      mentions: [],
      selectedDefault: { kind: "claude", label: "Claude", harness: "claude" },
      storedDefault: null,
      loadCatalog: async () => refreshedCatalog,
      isStale: () => true,
    });
    expect(staleRes.stale).toBe(true);
  });
});
