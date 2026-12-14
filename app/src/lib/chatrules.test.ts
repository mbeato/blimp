import { expect, test } from "bun:test";
import type { ChatCommand } from "./api";
import type { ChatMessage } from "./chat";
import {
  activeSlashCommand,
  filterCommands,
  insertMention,
  insertSlash,
  markLastShown,
  mentionAt,
  readLastShown,
  resolveSinceYouLeft,
  sinceYouLeftFirst,
  slashAt,
} from "./chatrules";

const user = (id: string, at: number, text = "hi"): ChatMessage => ({ id, at, role: "user", text });
const says = (id: string, at: number, text = "ok"): ChatMessage => ({ id, at, role: "assistant", text });
const tool = (id: string, at: number): ChatMessage => ({ id, at, role: "tool", name: "Bash", summary: "Ran ls", input: "ls" });

function fakeStorage(initial: Record<string, string> = {}): Storage {
  const map = new Map(Object.entries(initial));
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k) => (map.has(k) ? map.get(k)! : null),
    key: (i) => [...map.keys()][i] ?? null,
    removeItem: (k) => void map.delete(k),
    setItem: (k, v) => void map.set(k, v),
  };
}

test("sinceYouLeftFirst finds the first message newer than lastShown when unread and Claude replied since", () => {
  const msgs = [user("u1", 100), says("a1", 200), user("u2", 300), says("a2", 400)];
  expect(sinceYouLeftFirst(msgs, 200, true)).toBe("u2");
  expect(sinceYouLeftFirst(msgs, 300, true)).toBe("a2");
});

test("sinceYouLeftFirst returns undefined when read, never shown, nothing new, all new, or only non-assistant messages new", () => {
  const msgs = [user("u1", 100), says("a1", 200), user("u2", 300), tool("t1", 350)];
  expect(sinceYouLeftFirst(msgs, 200, false)).toBeUndefined();
  expect(sinceYouLeftFirst(msgs, undefined, true)).toBeUndefined();
  expect(sinceYouLeftFirst(msgs, 500, true)).toBeUndefined();
  expect(sinceYouLeftFirst([user("u1", 100), says("a1", 200)], 50, true)).toBeUndefined();
  expect(sinceYouLeftFirst(msgs, 200, true)).toBeUndefined();
  expect(sinceYouLeftFirst([], 100, true)).toBeUndefined();
});

test("sinceYouLeftFirst returns the first newer message even when a tool or user message precedes the assistant reply", () => {
  const msgs = [user("u1", 100), says("a1", 200), tool("t1", 250), says("a2", 300)];
  expect(sinceYouLeftFirst(msgs, 200, true)).toBe("t1");
});

test("resolveSinceYouLeft preserves multi-turn rules and adds single-turn unread fallback", () => {
  const multi = [user("u1", 100), says("a1", 200), user("u2", 300), says("a2", 400)];
  // Multi-turn normal delegates to sinceYouLeftFirst
  expect(resolveSinceYouLeft(multi, 200, true)).toBe("u2");
  expect(resolveSinceYouLeft(multi, 300, true)).toBe("a2");
  // Multi-turn with lastShown undefined or older than first message stays undefined
  expect(resolveSinceYouLeft(multi, undefined, true)).toBeUndefined();
  expect(resolveSinceYouLeft(multi, 50, true)).toBeUndefined();

  // Single-turn brand-new unread with lastShown === undefined or lastShown < messages[0].at
  const single = [user("u1", 100), says("a1", 200)];
  expect(resolveSinceYouLeft(single, undefined, true)).toBe("a1");
  expect(resolveSinceYouLeft(single, 50, true)).toBe("a1");
  // Once lastShown >= u1.at and <= a1.at, sinceYouLeftFirst already handles it directly
  expect(resolveSinceYouLeft(single, 100, true)).toBe("a1");
  // Read stays undefined
  expect(resolveSinceYouLeft(single, undefined, false)).toBeUndefined();
  expect(resolveSinceYouLeft(single, 50, false)).toBeUndefined();

  // Single-turn with tool call before assistant reply places divider before the first non-user message
  const withTools = [user("u1", 100), tool("t1", 150), says("a1", 200), tool("t2", 250), says("a2", 300)];
  expect(resolveSinceYouLeft(withTools, undefined, true)).toBe("t1");
  expect(resolveSinceYouLeft(withTools, 50, true)).toBe("t1");

  // Single message or no assistant reply yet stays undefined
  expect(resolveSinceYouLeft([user("u1", 100)], undefined, true)).toBeUndefined();
  expect(resolveSinceYouLeft([user("u1", 100), tool("t1", 150)], undefined, true)).toBeUndefined();
  // Assistant-first conversation stays undefined
  expect(resolveSinceYouLeft([says("a1", 100), says("a2", 200)], undefined, true)).toBeUndefined();
});

test("readLastShown and markLastShown persist per sessionKey and prune entries older than 30 days", () => {
  const storage = fakeStorage();
  const day = 24 * 60 * 60_000;
  const now = 100 * day;

  expect(readLastShown(storage)).toEqual({});
  markLastShown("srv1/chat-a", now - 31 * day, storage);
  markLastShown("srv1/chat-b", now - 30 * day, storage);
  markLastShown("srv2/chat-a", now - 10 * day, storage);
  markLastShown("srv1/chat-c", now, storage);

  expect(readLastShown(storage)).toEqual({
    "srv2/chat-a": now - 10 * day,
    "srv1/chat-c": now,
  });
});

test("readLastShown and markLastShown tolerate malformed JSON and storage errors", () => {
  const badJson = fakeStorage({ "blimp.chatLastShown": "{not json" });
  expect(readLastShown(badJson)).toEqual({});

  const badShape = fakeStorage({ "blimp.chatLastShown": JSON.stringify(["nope"]) });
  expect(readLastShown(badShape)).toEqual({});

  const mixed = fakeStorage({ "blimp.chatLastShown": JSON.stringify({ good: 123, bad: "x", nan: null }) });
  expect(readLastShown(mixed)).toEqual({ good: 123 });

  const throwing: Storage = {
    length: 0,
    clear() {},
    getItem() {
      throw new Error("denied");
    },
    key: () => null,
    removeItem() {},
    setItem() {
      throw new Error("quota");
    },
  };
  expect(readLastShown(throwing)).toEqual({});
  expect(() => markLastShown("srv/s1", 1000, throwing)).not.toThrow();
});

test("mentionAt matches @ and ^ at start or after whitespace with no whitespace before caret", () => {
  expect(mentionAt("@", 1)).toEqual({ trigger: "@", start: 0, end: 1, query: "" });
  expect(mentionAt("@src/chat", 9)).toEqual({ trigger: "@", start: 0, end: 9, query: "src/chat" });
  expect(mentionAt("open @app/foo.ts", 16)).toEqual({ trigger: "@", start: 5, end: 16, query: "app/foo.ts" });
  expect(mentionAt("check @src/a", 12)).toEqual({ trigger: "@", start: 6, end: 12, query: "src/a" });
  expect(mentionAt("line1\n@foo", 10)).toEqual({ trigger: "@", start: 6, end: 10, query: "foo" });
  expect(mentionAt("tab\t@bar baz", 8)).toEqual({ trigger: "@", start: 4, end: 8, query: "bar" });
  expect(mentionAt("check @img/icon@2x.png", 22)).toEqual({ trigger: "@", start: 6, end: 22, query: "img/icon@2x.png" });

  expect(mentionAt("^", 1)).toEqual({ trigger: "^", start: 0, end: 1, query: "" });
  expect(mentionAt("check ^blimp", 12)).toEqual({ trigger: "^", start: 6, end: 12, query: "blimp" });
  expect(mentionAt("line1\n^foo", 10)).toEqual({ trigger: "^", start: 6, end: 10, query: "foo" });
  expect(mentionAt("tab\t^bar baz", 8)).toEqual({ trigger: "^", start: 4, end: 8, query: "bar" });
});

test("mentionAt returns null for mid-word @/^, whitespace after trigger, or caret at/before trigger", () => {
  expect(mentionAt("", 0)).toBeNull();
  expect(mentionAt("@foo", 0)).toBeNull();
  expect(mentionAt("^foo", 0)).toBeNull();
  expect(mentionAt("user@example.com", 16)).toBeNull();
  expect(mentionAt("user@example.com", 5)).toBeNull();
  expect(mentionAt("a^b", 3)).toBeNull();
  expect(mentionAt("a^b", 2)).toBeNull();
  expect(mentionAt("@foo bar", 8)).toBeNull();
  expect(mentionAt("^foo bar", 8)).toBeNull();
  expect(mentionAt("@foo ", 5)).toBeNull();
  expect(mentionAt("^foo ", 5)).toBeNull();
  expect(mentionAt("hello world", 11)).toBeNull();
});

test("insertMention replaces the match with value and a single trailing space without doubling an existing space", () => {
  const m1 = mentionAt("@fo", 3)!;
  expect(insertMention("@fo", m1, "@src/foo.ts")).toEqual({
    text: "@src/foo.ts ",
    caret: 12,
  });

  const m2 = mentionAt("see @fo next", 7)!;
  expect(insertMention("see @fo next", m2, "src/foo.ts")).toEqual({
    text: "see src/foo.ts next",
    caret: 15,
  });

  const m3 = mentionAt("see @fo\nnext", 7)!;
  expect(insertMention("see @fo\nnext", m3, "src/foo.ts")).toEqual({
    text: "see src/foo.ts \nnext",
    caret: 15,
  });

  const m4 = mentionAt("see @fo.", 7)!;
  expect(insertMention("see @fo.", m4, "src/foo.ts")).toEqual({
    text: "see src/foo.ts .",
    caret: 15,
  });

  const m5 = mentionAt("ask ^bl next", 7)!;
  expect(insertMention("ask ^bl next", m5, "^blimp-1")).toEqual({
    text: "ask ^blimp-1 next",
    caret: 13,
  });
});

test("slashAt matches a leading /token when caret is inside it and returns null otherwise", () => {
  expect(slashAt("/", 1)).toEqual({ start: 0, end: 1, query: "" });
  expect(slashAt("/com", 4)).toEqual({ start: 0, end: 4, query: "com" });
  expect(slashAt("/com foo", 4)).toEqual({ start: 0, end: 4, query: "com" });
  expect(slashAt("/com foo", 2)).toEqual({ start: 0, end: 4, query: "com" });
  expect(slashAt("/com\nfoo", 4)).toEqual({ start: 0, end: 4, query: "com" });
  expect(slashAt("/com", 99)).toEqual({ start: 0, end: 4, query: "com" });

  expect(slashAt("", 0)).toBeNull();
  expect(slashAt("/", 0)).toBeNull();
  expect(slashAt("/com", 0)).toBeNull();
  expect(slashAt("/com ", 5)).toBeNull();
  expect(slashAt("/com foo", 5)).toBeNull();
  expect(slashAt("/com\nfoo", 5)).toBeNull();
  expect(slashAt(" /com", 5)).toBeNull();
  expect(slashAt("hello /com", 10)).toBeNull();
  expect(slashAt("ls /tmp", 7)).toBeNull();
});

test("insertSlash replaces the slash token with /name and one space without doubling an existing space", () => {
  expect(insertSlash("/", slashAt("/", 1)!, "compact")).toEqual({
    text: "/compact ",
    caret: 9,
  });

  expect(insertSlash("/co", slashAt("/co", 3)!, "compact")).toEqual({
    text: "/compact ",
    caret: 9,
  });

  expect(insertSlash("/com foo", slashAt("/com foo", 4)!, "compact")).toEqual({
    text: "/compact foo",
    caret: 9,
  });

  expect(insertSlash("/com foo", slashAt("/com foo", 2)!, "compact")).toEqual({
    text: "/compact foo",
    caret: 9,
  });

  expect(insertSlash("/com\nfoo", slashAt("/com\nfoo", 4)!, "compact")).toEqual({
    text: "/compact \nfoo",
    caret: 9,
  });
});

test("activeSlashCommand extracts the lowercased command name at the start of the message", () => {
  expect(activeSlashCommand("/compact focus")).toBe("compact");
  expect(activeSlashCommand("/plan")).toBe("plan");
  expect(activeSlashCommand("/COMPACT ")).toBe("compact");
  expect(activeSlashCommand("/gsd-debug\nmore")).toBe("gsd-debug");

  expect(activeSlashCommand("")).toBeNull();
  expect(activeSlashCommand("/")).toBeNull();
  expect(activeSlashCommand("/ foo")).toBeNull();
  expect(activeSlashCommand(" /plan")).toBeNull();
  expect(activeSlashCommand("hello /plan")).toBeNull();
});

test("filterCommands ranks prefix name > fuzzy name > description and groups commands before skills", () => {
  const catalog: ChatCommand[] = [
    { name: "deploy-check", description: "Check compact deployment config", group: "skill", source: "project" },
    { name: "recommit", description: "Amend previous commit", group: "command" },
    { name: "compact", description: "Compact conversation history", group: "command" },
    { name: "plan", description: "Enter planning mode", group: "command" },
    { name: "gsd-debug", description: "Systematic debugging workflow", group: "skill", source: "user" },
    { name: "comp", description: "Short exact match", group: "command" },
  ];

  // Empty query puts commands before skills while preserving order within each group.
  const all = filterCommands(catalog, "");
  expect(all.map((c) => c.group)).toEqual(["command", "command", "command", "command", "skill", "skill"]);
  expect(all.map((c) => c.name)).toEqual(["recommit", "compact", "plan", "comp", "deploy-check", "gsd-debug"]);

  // Exact match > prefix name > fuzzy name > description match; commands stay grouped before skills.
  const qComp = filterCommands(catalog, "comp");
  expect(qComp.map((c) => c.name)).toEqual(["comp", "compact", "deploy-check"]);

  // Fuzzy name match beats description-only match within the same group.
  const qCom = filterCommands(catalog, "com");
  expect(qCom.map((c) => c.name)).toEqual(["comp", "compact", "recommit", "deploy-check"]);

  // Description-only query finds the command.
  expect(filterCommands(catalog, "history").map((c) => c.name)).toEqual(["compact"]);
  expect(filterCommands(catalog, "debugging").map((c) => c.name)).toEqual(["gsd-debug"]);

  // No matches or zero limit.
  expect(filterCommands(catalog, "zzzzzz")).toEqual([]);
  expect(filterCommands(catalog, "", 0)).toEqual([]);
});

test("filterCommands keeps skills visible on empty query when commands exceed limit", () => {
  const many: ChatCommand[] = [
    ...Array.from({ length: 14 }, (_, i) => ({
      name: `cmd-${i}`,
      description: `Built-in command ${i}`,
      group: "command" as const,
    })),
    { name: "project-skill", description: "Project-specific skill", group: "skill", source: "project" },
  ];

  const out = filterCommands(many, "", 12);
  expect(out).toHaveLength(12);
  expect(out.at(-1)?.name).toBe("project-skill");
  expect(out.filter((c) => c.group === "command")).toHaveLength(11);
  expect(out.filter((c) => c.group === "skill")).toHaveLength(1);
});
