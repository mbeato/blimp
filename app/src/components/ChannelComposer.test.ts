import { isModelOptionActive } from "./ModelPicker";
import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Api, ApiError, type Conversation, type Kind, type Session, type SwitchModelGroup } from "../lib/api";
import { buildModelMentions, parseChannelMention, type ChannelThreadItem } from "../lib/channels";
import type { ServerLink } from "../lib/connection";
import { insertMention, mentionAt } from "../lib/chatrules";
import {
  COORDINATOR_MODELS,
  DEFAULT_CHANNEL_MODEL_KEY,
  ChannelComposer,
  channelMentions,
  applyLeadingMention,
  buildDefaultModelOptions,
  buildSessionRefItems,
  fetchServerCatalog,
  filterLeadingMentions,
  isModelAvailabilityError,
  leadingMentionToken,
  readStoredDefaultModel,
  resolveChannelSubmitRoute,
  resolveCoordinatorModel,
  resolveDefaultModel,
  resolveSubmitCatalog,
  shouldFocusComposer,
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

const mkConv = (overrides: Partial<Conversation>): Conversation => ({
  sessionId: "conv-1111",
  title: "Old migration",
  updatedAt: 500,
  createdAt: 400,
  harness: "claude",
  ...overrides,
});

describe("buildSessionRefItems and ^session insertion", () => {
  const liveOlder: ChannelThreadItem = {
    kind: "live",
    key: "live:blimp-100",
    channelId: "general",
    pinned: false,
    createdAt: 1000,
    updatedAt: 2000,
    title: "Fix OAuth redirect",
    session: mkSession({ name: "blimp-100", sessionId: "live-uuid-100", title: "Fix OAuth redirect", state: "waiting" }),
  };
  const liveNewer: ChannelThreadItem = {
    kind: "live",
    key: "live:blimp-200",
    channelId: "ch_bugs",
    pinned: false,
    createdAt: 1500,
    updatedAt: 5000,
    title: "Investigate timeout",
    session: mkSession({ name: "blimp-200", sessionId: "live-uuid-200", title: "Investigate timeout", state: "working" }),
  };
  const coordinatorThread: ChannelThreadItem = {
    kind: "live",
    key: "live:coord-abc-general",
    channelId: "general",
    pinned: false,
    createdAt: 9000,
    updatedAt: 9000,
    title: "Coordinator",
    session: mkSession({
      name: "coord-abc-general",
      title: "Coordinator",
      coordinator: { workspace: "/w/repo", channelId: "general" },
    }),
  };
  const archivedMatch: ChannelThreadItem = {
    kind: "archived",
    key: "archived:arch-9999-oauth",
    channelId: "general",
    pinned: false,
    createdAt: 800,
    updatedAt: 8000,
    title: "OAuth",
    conversation: mkConv({ sessionId: "arch-9999-oauth", title: "OAuth", updatedAt: 8000 }),
  };
  const archivedDupOfLive: ChannelThreadItem = {
    kind: "archived",
    key: "archived:live-uuid-100",
    channelId: "general",
    pinned: false,
    createdAt: 700,
    updatedAt: 1500,
    title: "Fix OAuth redirect",
    conversation: mkConv({ sessionId: "live-uuid-100", title: "Fix OAuth redirect", updatedAt: 1500 }),
  };

  const threads = [liveOlder, archivedMatch, coordinatorThread, liveNewer, archivedDupOfLive];

  test("excludes coordinators, deduplicates live sessionIds, and puts active threads first", () => {
    const all = buildSessionRefItems("", threads);
    expect(all.map((i) => i.insert)).toEqual(["^blimp-200", "^blimp-100", "^arch-9999-oauth"]);
    expect(all[0]).toMatchObject({ kind: "live", title: "Investigate timeout", sub: "blimp-200", insert: "^blimp-200" });
    expect(all[2]).toMatchObject({ kind: "archived", title: "OAuth", insert: "^arch-9999-oauth" });
  });

  test("matches active and archived threads by title, name, or id while keeping active threads first", () => {
    const byTitle = buildSessionRefItems("oauth", threads);
    expect(byTitle.map((i) => i.insert)).toEqual(["^blimp-100", "^arch-9999-oauth"]);

    expect(buildSessionRefItems("blimp-100", threads).map((i) => i.insert)).toEqual(["^blimp-100"]);
    expect(buildSessionRefItems("live-uuid-200", threads).map((i) => i.insert)).toEqual(["^blimp-200"]);
    expect(buildSessionRefItems("arch-9999", threads).map((i) => i.insert)).toEqual(["^arch-9999-oauth"]);
  });

  test("supports ^session completion inside @model prompts without triggering leading @ autocomplete", () => {
    const text = "@codex review ^bl";
    expect(leadingMentionToken(text, text.length)).toBeNull();
    const match = mentionAt(text, text.length);
    expect(match).toEqual({ trigger: "^", start: 14, end: 17, query: "bl" });
    expect(insertMention(text, match!, "^blimp-100")).toEqual({
      text: "@codex review ^blimp-100 ",
      caret: 25,
    });
  });
});

describe("ChannelComposer coordinator SSR and fallback parity", () => {
  test("exports COORDINATOR_MODELS in exact order", () => {
    expect(COORDINATOR_MODELS).toEqual([
      { id: null, label: "Neon (Low)", harness: "antigravity" },
      { id: "gemini-4-neon-medium", label: "Neon (Medium)", harness: "antigravity" },
      { id: "gemini-4-neon-high", label: "Neon (High)", harness: "antigravity" },
      { id: "gemini-4-carbon-low", label: "Carbon (Low)", harness: "antigravity" },
      { id: "haiku", label: "Haiku", harness: "claude" },
      { id: "sonnet", label: "Sonnet", harness: "claude" },
      { id: "fable", label: "Fable", harness: "claude" },
      { id: "opus", label: "Opus", harness: "claude" },
      { id: "claude-opus-5-6", label: "Opus 5.6", harness: "claude" },
      { id: "claude-sonnet-5-6", label: "Sonnet 5.6", harness: "claude" },
    ]);
  });

  test("resolveCoordinatorModel defaults to Neon (Low), normalizes gemini-4-neon-low, and infers harness on custom models", () => {
    expect(resolveCoordinatorModel(undefined)).toEqual({
      id: null,
      label: "Neon (Low)",
      activeId: null,
      harness: "antigravity",
    });
    expect(resolveCoordinatorModel("   ")).toEqual({
      id: null,
      label: "Neon (Low)",
      activeId: null,
      harness: "antigravity",
    });
    expect(resolveCoordinatorModel("gemini-4-neon-low")).toEqual({
      id: null,
      label: "Neon (Low)",
      activeId: null,
      harness: "antigravity",
    });
    expect(resolveCoordinatorModel("GEMINI-4-NEON-LOW")).toEqual({
      id: null,
      label: "Neon (Low)",
      activeId: null,
      harness: "antigravity",
    });
    expect(resolveCoordinatorModel("gemini-4-neon-medium")).toEqual({
      id: "gemini-4-neon-medium",
      label: "Neon (Medium)",
      activeId: "gemini-4-neon-medium",
      harness: "antigravity",
    });
    expect(resolveCoordinatorModel("gemini-4-neon-high")).toEqual({
      id: "gemini-4-neon-high",
      label: "Neon (High)",
      activeId: "gemini-4-neon-high",
      harness: "antigravity",
    });
    expect(resolveCoordinatorModel("gemini-4-carbon-low")).toEqual({
      id: "gemini-4-carbon-low",
      label: "Carbon (Low)",
      activeId: "gemini-4-carbon-low",
      harness: "antigravity",
    });
    expect(resolveCoordinatorModel("haiku")).toEqual({
      id: "haiku",
      label: "Haiku",
      activeId: "haiku",
      harness: "claude",
    });
    expect(resolveCoordinatorModel("sonnet")).toEqual({
      id: "sonnet",
      label: "Sonnet",
      activeId: "sonnet",
      harness: "claude",
    });
    expect(resolveCoordinatorModel("FABLE")).toEqual({
      id: "fable",
      label: "Fable",
      activeId: "fable",
      harness: "claude",
    });
    expect(resolveCoordinatorModel("opus")).toEqual({
      id: "opus",
      label: "Opus",
      activeId: "opus",
      harness: "claude",
    });

    const untieredNeon = resolveCoordinatorModel("gemini-4-neon");
    expect(untieredNeon).toEqual({
      id: "gemini-4-neon",
      label: "Gemini 4 Neon",
      activeId: "gemini-4-neon",
      harness: "antigravity",
    });
    expect(COORDINATOR_MODELS.some((m) => m.id === untieredNeon.activeId)).toBe(false);

    const customClaude = resolveCoordinatorModel("claude-opus-4-7");
    expect(customClaude).toEqual({
      id: "claude-opus-4-7",
      label: "Opus 4.7",
      activeId: "claude-opus-4-7",
      harness: "claude",
    });
    expect(COORDINATOR_MODELS.some((m) => m.id === customClaude.activeId)).toBe(false);

    expect(resolveCoordinatorModel("opus[1m]")).toEqual({
      id: "opus[1m]",
      label: "opus[1m]",
      activeId: "opus[1m]",
      harness: "claude",
    });
    expect(resolveCoordinatorModel("SONNET[1M]")).toEqual({
      id: "SONNET[1M]",
      label: "SONNET[1M]",
      activeId: "SONNET[1M]",
      harness: "claude",
    });
    expect(resolveCoordinatorModel("claude-sonnet-4-6[1m]")).toEqual({
      id: "claude-sonnet-4-6[1m]",
      label: "Sonnet 4.6",
      activeId: "claude-sonnet-4-6[1m]",
      harness: "claude",
    });

    const customAgy = resolveCoordinatorModel("gemini-4-carbon-medium");
    expect(customAgy).toEqual({
      id: "gemini-4-carbon-medium",
      label: "Gemini 4 Carbon",
      activeId: "gemini-4-carbon-medium",
      harness: "antigravity",
    });
    expect(COORDINATOR_MODELS.some((m) => m.id === customAgy.activeId)).toBe(false);
  });

  test("renders coordinator model chip, coordinator placeholder, and Stop button when coordinatorEnabled and coordinatorWorking", () => {
    const defaultHtml = renderToStaticMarkup(
      createElement(ChannelComposer, {
        link: mkLink(),
        dir: "/w/repo",
        channelId: "general",
        channelName: "general",
        coordinatorEnabled: true,
        onStarted: () => {},
        onOpenModels: () => {},
        onNotice: () => {},
      }),
    );
    expect(defaultHtml).toContain('placeholder="Message #general or @model to start a thread · ^ to reference…"');
    expect(defaultHtml).toContain("Coordinator:");
    expect(defaultHtml).toContain('title="Coordinator model: Neon (Low)"');
    expect(defaultHtml).toContain(">Neon (Low)<");
    expect(defaultHtml).toContain("M8 1.2C8 4.95");
    expect(defaultHtml).not.toContain("ch-composer-stop");

    const liveDefaultHtml = renderToStaticMarkup(
      createElement(ChannelComposer, {
        link: mkLink(),
        dir: "/w/repo",
        channelId: "general",
        channelName: "general",
        coordinatorEnabled: true,
        coordinatorModel: "gemini-4-neon-low",
        onStarted: () => {},
        onOpenModels: () => {},
        onNotice: () => {},
      }),
    );
    expect(liveDefaultHtml).toContain(">Neon (Low)<");
    expect(liveDefaultHtml).toContain("M8 1.2C8 4.95");

    const neonHighHtml = renderToStaticMarkup(
      createElement(ChannelComposer, {
        link: mkLink(),
        dir: "/w/repo",
        channelId: "general",
        channelName: "general",
        coordinatorEnabled: true,
        coordinatorModel: "gemini-4-neon-high",
        onStarted: () => {},
        onOpenModels: () => {},
        onNotice: () => {},
      }),
    );
    expect(neonHighHtml).toContain(">Neon (High)<");
    expect(neonHighHtml).toContain("M8 1.2C8 4.95");

    const opusWorkingHtml = renderToStaticMarkup(
      createElement(ChannelComposer, {
        link: mkLink(),
        dir: "/w/repo",
        channelId: "general",
        channelName: "backend",
        coordinatorEnabled: true,
        coordinatorModel: "opus",
        coordinatorWorking: true,
        onStarted: () => {},
        onOpenModels: () => {},
        onNotice: () => {},
        onInterruptCoordinator: () => {},
      }),
    );
    expect(opusWorkingHtml).toContain('placeholder="Message #backend or @model to start a thread · ^ to reference…"');
    expect(opusWorkingHtml).toContain(">Opus<");
    expect(opusWorkingHtml).toContain('<circle cx="8" cy="8"');
    expect(opusWorkingHtml).toContain("ch-composer-stop");
    expect(opusWorkingHtml).toContain(">Stop<");
  });

  test("shows waking hint when coordinatorWaking is true", () => {
    const wakingHtml = renderToStaticMarkup(
      createElement(ChannelComposer, {
        link: mkLink(),
        dir: "/w/repo",
        channelId: "general",
        channelName: "general",
        coordinatorEnabled: true,
        coordinatorWaking: true,
        onStarted: () => {},
        onOpenModels: () => {},
        onNotice: () => {},
      }),
    );
    expect(wakingHtml).toContain("Waking coordinator…");
  });

  test("preserves Slice 1 placeholder and default model chip when coordinatorEnabled is false", () => {
    const html = renderToStaticMarkup(
      createElement(ChannelComposer, {
        link: mkLink(),
        dir: "/w/repo",
        channelId: "general",
        channelName: "general",
        coordinatorEnabled: false,
        coordinatorWorking: true,
        onStarted: () => {},
        onOpenModels: () => {},
        onNotice: () => {},
      }),
    );
    expect(html).toContain('placeholder="Message #general or type @model to pick…"');
    expect(html).toContain("ch-model-chip");
    expect(html).toContain(">Claude<");
    expect(html).not.toContain("Coordinator:");
    expect(html).not.toContain("ch-composer-stop");
  });
});

describe("resolveChannelSubmitRoute", () => {
  const groups: SwitchModelGroup[] = [
    {
      harness: "claude",
      label: "Claude",
      options: [{ kind: "claude", model: "opus", label: "Opus", pill: "Opus" }],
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
    { id: "codex", label: "Codex", available: true },
    { id: "shell", label: "Shell", available: true },
  ];
  const mentions = buildModelMentions(groups, kinds);
  const defaultModel = { kind: "claude", label: "Claude", harness: "claude" as const };

  test("routes plain text to coordinator when coordinatorEnabled, and to default thread when false", () => {
    expect(
      resolveChannelSubmitRoute({
        rawText: "check the failing tests in ^blimp-1",
        mentions,
        defaultModel,
        coordinatorEnabled: true,
        hasAttachments: false,
      }),
    ).toEqual({
      action: "coordinator",
      text: "check the failing tests in ^blimp-1",
    });

    expect(
      resolveChannelSubmitRoute({
        rawText: "check the failing tests",
        mentions,
        defaultModel,
        coordinatorEnabled: false,
        hasAttachments: false,
      }),
    ).toEqual({
      action: "thread",
      kind: "claude",
      prompt: "check the failing tests",
      initialView: "chat",
    });
  });

  test("routes leading @opus / @neon / @shell to thread creation even when coordinatorEnabled, and preserves ^refs", () => {
    expect(
      resolveChannelSubmitRoute({
        rawText: "@opus fix auth",
        mentions,
        defaultModel,
        coordinatorEnabled: true,
        hasAttachments: false,
      }),
    ).toEqual({
      action: "thread",
      kind: "claude",
      model: "opus",
      prompt: "fix auth",
      initialView: "chat",
    });

    expect(
      resolveChannelSubmitRoute({
        rawText: "@neon polish layout",
        mentions,
        defaultModel,
        coordinatorEnabled: true,
        hasAttachments: false,
      }),
    ).toEqual({
      action: "thread",
      kind: "antigravity",
      model: "gemini-4-neon",
      prompt: "polish layout",
      initialView: "chat",
    });

    expect(
      resolveChannelSubmitRoute({
        rawText: "@shell",
        mentions,
        defaultModel,
        coordinatorEnabled: true,
        hasAttachments: false,
      }),
    ).toEqual({
      action: "thread",
      kind: "shell",
      prompt: "",
      initialView: "terminal",
    });

    expect(
      resolveChannelSubmitRoute({
        rawText: "@codex review ^blimp-1",
        mentions,
        defaultModel,
        coordinatorEnabled: true,
        hasAttachments: false,
      }),
    ).toEqual({
      action: "thread",
      kind: "codex",
      prompt: "review ^blimp-1",
      initialView: "chat",
    });
  });

  test("handles attachment-only messages, unavailable models, empty @model, and @shell attachments", () => {
    expect(
      resolveChannelSubmitRoute({
        rawText: "",
        mentions,
        defaultModel,
        coordinatorEnabled: true,
        hasAttachments: true,
      }),
    ).toEqual({ action: "coordinator", text: "" });

    expect(
      resolveChannelSubmitRoute({
        rawText: "@opus",
        mentions,
        defaultModel,
        coordinatorEnabled: true,
        hasAttachments: false,
      }),
    ).toEqual({ action: "error", message: "Type a message after @opus.", showModels: false });

    expect(
      resolveChannelSubmitRoute({
        rawText: "@shell ls",
        mentions,
        defaultModel,
        coordinatorEnabled: true,
        hasAttachments: true,
      }),
    ).toEqual({ action: "error", message: "Shell threads can't take file attachments.", showModels: false });

    const offlineCodex = buildModelMentions(groups, [
      ...kinds.filter((k) => k.id !== "codex"),
      { id: "codex", label: "Codex", available: true, note: "not signed in" },
    ]);
    expect(
      resolveChannelSubmitRoute({
        rawText: "@codex review",
        mentions: offlineCodex,
        defaultModel,
        coordinatorEnabled: true,
        hasAttachments: false,
      }),
    ).toEqual({ action: "error", message: "not signed in", showModels: true });
  });

  test("shouldFocusComposer fires only on positive tick transitions and resets cleanly once consumed", () => {
    expect(shouldFocusComposer(undefined, 0)).toBe(false);
    expect(shouldFocusComposer(0, 0)).toBe(false);
    expect(shouldFocusComposer(1, 0)).toBe(true);
    expect(shouldFocusComposer(1, 1)).toBe(false);
    expect(shouldFocusComposer(0, 1)).toBe(false);
    expect(shouldFocusComposer(1, 0)).toBe(true);
  });
});

test("shared mentions use personal aliases and model IDs and exclude non-project commands", () => {
  const groups = [
    { kind: "claude", model: "opus", label: "Opus" },
    { kind: "antigravity", model: "gemini-4-neon", label: "Neon" },
    { kind: "codex", model: "gpt-6.3-astra", label: "GPT-6.3-Astra" },
  ] as const;
  const catalog = groups.map(o => ({ harness: o.kind, label: o.label, options: [{ ...o, pill: o.label }] }));
  const kinds = [...groups.map(o => o.kind), "shell", "claude-glm", "custom"].map(id => ({ id, label: id, available: true }));
  const shared = channelMentions(catalog, kinds, true);
  for (const [index, alias] of ["opus", "neon", "astra"].entries()) {
    const { kind, model } = groups[index];
    for (const name of [alias, model]) expect(parseChannelMention("@" + name + " hello", shared)).toMatchObject({kind, model, prompt:"hello"});
  }
  expect(shared.some(m => ["shell", "claude-glm", "custom"].includes(m.kind))).toBe(false);
});

test("5.6 suggestions select exact versions in channels and chats", () => {
  for (const family of ["opus", "sonnet"]) {
    const model = "claude-" + family + "-5-6";
    const label = family === "opus" ? "Opus 5.6" : "Sonnet 5.6";
    const option = { kind: "claude", model, label, pill: "Claude · " + label };
    const mentions = buildModelMentions([{ harness: "claude", label: "Claude", options: [option] }], []);
    expect(parseChannelMention("@" + family + "-5.6 build it", mentions)).toMatchObject({ model, prompt: "build it" });
    expect(resolveCoordinatorModel(model).activeId).toBe(model);
    const current = { kind: "claude", model: model + "[1m]" };
    expect(isModelOptionActive(current, "", option)).toBe(true);
    expect(isModelOptionActive(current, "", { ...option, model: family })).toBe(false);
    expect(isModelOptionActive({ ...current, model: model.replace("-6", "-5") }, "", option)).toBe(false);
  }
});
