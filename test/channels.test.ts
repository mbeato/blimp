import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HttpError } from "../src/files";
import {
  GENERAL_CHANNEL,
  GENERAL_CHANNEL_ID,
  bindThreadChannel,
  channelsFile,
  createChannel,
  deleteChannel,
  hasChannel,
  isValidThreadKey,
  normalizeChannelName,
  promoteBindings,
  readChannels,
  renameChannel,
  reorderChannels,
  resolveBinding,
  saveChannels,
  setThreadPin,
  workspaceChannelsFor,
} from "../src/channels";

const temps: string[] = [];
const makeDir = () => {
  const d = mkdtempSync(join(tmpdir(), "blimp-channels-"));
  temps.push(d);
  return d;
};
const makeFile = () => join(makeDir(), "channels.json");

const expectHttpStatus = (fn: () => unknown, status: number) => {
  let err: unknown;
  try {
    fn();
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(HttpError);
  expect((err as HttpError).status).toBe(status);
};

afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

describe("channelsFile and key validation", () => {
  test("channelsFile resolves under blimpDir", () => {
    const dir = makeDir();
    const prev = process.env.BLIMPD_SOCKET;
    try {
      process.env.BLIMPD_SOCKET = join(dir, "blimpd.sock");
      expect(channelsFile()).toBe(join(dir, "channels.json"));
    } finally {
      if (prev === undefined) delete process.env.BLIMPD_SOCKET;
      else process.env.BLIMPD_SOCKET = prev;
    }
  });

  test("isValidThreadKey accepts UUIDs and name:<safeName> and rejects invalid keys", () => {
    expect(isValidThreadKey("11111111-1111-1111-1111-111111111111")).toBe(true);
    expect(isValidThreadKey("name:repo-101010")).toBe(true);
    expect(isValidThreadKey("name:work_1.main")).toBe(true);

    for (const bad of [
      "",
      null,
      123,
      "__proto__",
      "constructor",
      "../etc",
      "name:",
      "name:.",
      "name:..",
      "name:../bad",
      "name:a/b",
      "name:a b",
      "not-a-uuid",
    ]) {
      expect(isValidThreadKey(bad)).toBe(false);
    }
  });
});

describe("normalizeChannelName", () => {
  test("normalizes valid inputs and rejects reserved, empty, or >40-char names", () => {
    expect(normalizeChannelName("  Bug Fixes! ")).toBe("bug-fixes");
    expect(normalizeChannelName("#Ops_Team")).toBe("ops-team");
    expect(normalizeChannelName("a".repeat(40))).toBe("a".repeat(40));

    expectHttpStatus(() => normalizeChannelName("general"), 400);
    expectHttpStatus(() => normalizeChannelName("#GENERAL"), 400);
    expectHttpStatus(() => normalizeChannelName(""), 400);
    expectHttpStatus(() => normalizeChannelName("   "), 400);
    expectHttpStatus(() => normalizeChannelName("###---"), 400);
    expectHttpStatus(() => normalizeChannelName("a".repeat(41)), 400);
    expectHttpStatus(() => normalizeChannelName(42), 400);
  });
});

describe("channels CRUD and bindings", () => {
  test("creates, renames with immutable id, reorders, and deletes moving active, archived, and pinned bindings to general", () => {
    const dir = makeDir();
    const file = join(dir, "channels.json");
    const ws = join(dir, "repo-a");
    mkdirSync(ws, { recursive: true });

    // Virtual #general exists even when file does not
    expect(workspaceChannelsFor(readChannels(file), ws)).toEqual([GENERAL_CHANNEL]);
    expect(hasChannel(readChannels(file), ws, GENERAL_CHANNEL_ID)).toBe(true);

    const bugs = createChannel(ws, "bugs", file, 1000);
    const ops = createChannel(ws, "ops", file, 2000);
    expect(bugs.id).toMatch(/^ch_[0-9a-f]{8}$/);
    expect(ops.id).toMatch(/^ch_[0-9a-f]{8}$/);
    expect(bugs.id).not.toBe(ops.id);
    expect(workspaceChannelsFor(readChannels(file), ws).map((c) => c.name)).toEqual(["general", "bugs", "ops"]);

    // Duplicate name rejected (409)
    expectHttpStatus(() => createChannel(ws, "Bugs", file, 3000), 409);

    // Rename keeps immutable id and rejects #general / missing / duplicate
    const renamed = renameChannel(ws, bugs.id, "triage", file);
    expect(renamed.id).toBe(bugs.id);
    expect(renamed.name).toBe("triage");
    expectHttpStatus(() => renameChannel(ws, GENERAL_CHANNEL_ID, "main", file), 400);
    expectHttpStatus(() => renameChannel(ws, "ch_00000000", "other", file), 404);
    expectHttpStatus(() => renameChannel(ws, bugs.id, "ops", file), 409);

    // Reorder keeps general first, ignores unknown ids, and appends omitted ids
    const reordered = reorderChannels(ws, ["ch_ffffffff", ops.id], file);
    expect(reordered.map((c) => c.id)).toEqual([GENERAL_CHANNEL_ID, ops.id, bugs.id]);
    expect(workspaceChannelsFor(readChannels(file), ws).map((c) => c.id)).toEqual([
      GENERAL_CHANNEL_ID,
      ops.id,
      bugs.id,
    ]);

    // Bind active (name:), archived (UUID), and pinned threads to bugs channel
    const archivedPinnedId = "11111111-1111-1111-1111-111111111111";
    const archivedRegularId = "11111111-1111-1111-1111-111111111112";
    const activeNameKey = "name:repo-a-live";

    bindThreadChannel(ws, archivedPinnedId, bugs.id, {}, file, 4000);
    setThreadPin(ws, archivedPinnedId, true, {}, file, 5000);
    bindThreadChannel(ws, archivedRegularId, bugs.id, {}, file, 4100);
    bindThreadChannel(ws, activeNameKey, bugs.id, {}, file, 4200);
    setThreadPin(ws, activeNameKey, true, {}, file, 5100);

    // Delete rejects #general (400) and missing channel (404)
    expectHttpStatus(() => deleteChannel(ws, GENERAL_CHANNEL_ID, file), 400);
    expectHttpStatus(() => deleteChannel(ws, "ch_00000000", file), 404);

    deleteChannel(ws, bugs.id, file);

    const store = readChannels(file);
    expect(workspaceChannelsFor(store, ws).map((c) => c.id)).toEqual([GENERAL_CHANNEL_ID, ops.id]);
    expect(hasChannel(store, ws, bugs.id)).toBe(false);

    expect(resolveBinding(store, ws, [archivedPinnedId])).toEqual({ channelId: GENERAL_CHANNEL_ID, pinned: true });
    expect(store.bindings[archivedPinnedId]?.pinnedAt).toBe(5000);
    expect(resolveBinding(store, ws, [archivedRegularId])).toEqual({ channelId: GENERAL_CHANNEL_ID });
    expect(resolveBinding(store, ws, [activeNameKey])).toEqual({ channelId: GENERAL_CHANNEL_ID, pinned: true });
    expect(store.bindings[activeNameKey]?.pinnedAt).toBe(5100);

    // Unpinning preserves channel assignment
    setThreadPin(ws, archivedPinnedId, false, {}, file, 6000);
    expect(resolveBinding(readChannels(file), ws, [archivedPinnedId])).toEqual({ channelId: GENERAL_CHANNEL_ID });

    // File permissions 0600 and atomic write leaves no temp files
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir).filter((f) => f.endsWith(".json") || f.includes(".tmp"))).toEqual(["channels.json"]);
  });

  test("canonicalizes symlinked workspace paths via realDir", () => {
    const dir = makeDir();
    const file = join(dir, "channels.json");
    const realRepo = join(dir, "real-repo");
    const linkRepo = join(dir, "link-repo");
    mkdirSync(realRepo, { recursive: true });
    symlinkSync(realRepo, linkRepo);

    const ch = createChannel(linkRepo, "design", file, 1000);
    expect(workspaceChannelsFor(readChannels(file), realRepo).map((c) => c.id)).toEqual([GENERAL_CHANNEL_ID, ch.id]);
  });

  test("rejects invalid thread key or unknown channel on bind/pin", () => {
    const file = makeFile();
    const ws = "/tmp/repo-err";
    expectHttpStatus(() => bindThreadChannel(ws, "bad-key", GENERAL_CHANNEL_ID, {}, file), 400);
    expectHttpStatus(() => bindThreadChannel(ws, "name:ok", "ch_deadbeef", {}, file), 404);
    expectHttpStatus(() => setThreadPin(ws, "bad-key", true, {}, file), 400);
    expectHttpStatus(() => setThreadPin(ws, "name:ok", true, { channelId: "ch_deadbeef" }, file), 404);
  });
});

describe("promoteBindings", () => {
  test("promotes name:<zmx> bindings to sessionId, carries across segmentIds, and is idempotent", () => {
    const file = makeFile();
    const ws = "/tmp/repo-b";
    const ch = createChannel(ws, "backend", file, 1000);

    bindThreadChannel(ws, "name:repo-b-101010", ch.id, {}, file, 1500);
    setThreadPin(ws, "name:repo-b-101010", true, {}, file, 1600);

    const s1 = "22222222-2222-2222-2222-222222222222";
    const s2 = "33333333-3333-3333-3333-333333333333";

    // First observation promotes name -> s1
    expect(promoteBindings([{ workspace: ws, name: "repo-b-101010", sessionId: s1 }], file, 2000)).toBe(true);
    expect(resolveBinding(readChannels(file), ws, [s1])).toEqual({ channelId: ch.id, pinned: true });
    expect(readChannels(file).bindings[s1]?.pinnedAt).toBe(1600);

    // Switch to s2 with s1 in segmentIds carries channel + pin to s2
    expect(promoteBindings([{ workspace: ws, name: "repo-b-101010", sessionId: s2, segmentIds: [s1] }], file, 3000)).toBe(
      true,
    );
    expect(resolveBinding(readChannels(file), ws, [s2])).toEqual({ channelId: ch.id, pinned: true });

    // Second identical pass returns false (no-op)
    expect(promoteBindings([{ workspace: ws, name: "repo-b-101010", sessionId: s2, segmentIds: [s1] }], file, 4000)).toBe(
      false,
    );
  });
});

describe("saveChannels cap & resilient reading", () => {
  test("evicts oldest non-pinned bindings past 2000 while never evicting pinned bindings", () => {
    const file = makeFile();
    const ws = "/tmp/repo-c";
    const ch = createChannel(ws, "work", file, 1000);
    const pinnedId = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
    bindThreadChannel(ws, pinnedId, ch.id, {}, file, 1);
    setThreadPin(ws, pinnedId, true, {}, file, 2);

    const store = readChannels(file);
    for (let i = 0; i < 2005; i++) {
      const id = `${String(i).padStart(8, "0")}-0000-0000-0000-000000000000`;
      store.bindings[id] = { workspace: ws, channelId: ch.id, updatedAt: 100 + i };
    }
    saveChannels(store, file);

    const reloaded = readChannels(file);
    expect(Object.values(reloaded.bindings).filter((b) => !b.pinned)).toHaveLength(2000);
    expect(reloaded.bindings[pinnedId]?.pinned).toBe(true);
    expect(reloaded.bindings["00000000-0000-0000-0000-000000000000"]).toBeUndefined();
    expect(reloaded.bindings["00000004-0000-0000-0000-000000000000"]).toBeUndefined();
    expect(reloaded.bindings["00000005-0000-0000-0000-000000000000"]).toBeDefined();
    expect(reloaded.bindings["00002004-0000-0000-0000-000000000000"]).toBeDefined();
  });

  test("reads missing/corrupt files cleanly and ignores prototype-pollution keys", () => {
    const file = makeFile();
    expect(readChannels(file)).toEqual({ workspaces: {}, bindings: {} });

    writeFileSync(file, "{ bad json");
    expect(readChannels(file)).toEqual({ workspaces: {}, bindings: {} });

    writeFileSync(file, "[]");
    expect(readChannels(file)).toEqual({ workspaces: {}, bindings: {} });

    // Prototype pollution keys and invalid entries are safely skipped
    writeFileSync(
      file,
      JSON.stringify({
        workspaces: {
          __proto__: { channels: [{ id: "ch_12345678", name: "evil", createdAt: 1 }] },
          constructor: { channels: [{ id: "ch_12345678", name: "evil2", createdAt: 1 }] },
          "/tmp/ok": {
            channels: [
              { id: "ch_11112222", name: "valid", createdAt: 10 },
              { id: "bad", name: "nope", createdAt: 10 },
              { id: "ch_33334444", name: "general", createdAt: 10 },
            ],
          },
        },
        bindings: {
          __proto__: { workspace: "/tmp/ok", channelId: "general", updatedAt: 10 },
          constructor: { workspace: "/tmp/ok", channelId: "general", updatedAt: 10 },
          prototype: { workspace: "/tmp/ok", channelId: "general", updatedAt: 10 },
          "11111111-1111-1111-1111-111111111111": { workspace: "/tmp/ok", channelId: "ch_11112222", updatedAt: 20 },
          "bad-key": { workspace: "/tmp/ok", channelId: "general", updatedAt: 20 },
        },
      }),
    );

    const store = readChannels(file);
    expect(Object.hasOwn(store.workspaces, "__proto__")).toBe(false);
    expect(Object.hasOwn(store.workspaces, "constructor")).toBe(false);
    expect(Object.hasOwn(store.bindings, "__proto__")).toBe(false);
    expect(Object.hasOwn(store.bindings, "constructor")).toBe(false);
    expect(Object.hasOwn(store.bindings, "prototype")).toBe(false);
    expect(({} as Record<string, unknown>).evil).toBeUndefined();
    expect(store.workspaces["/tmp/ok"]?.channels).toEqual([{ id: "ch_11112222", name: "valid", createdAt: 10 }]);
    expect(Object.keys(store.bindings)).toEqual(["11111111-1111-1111-1111-111111111111"]);
  });
});
