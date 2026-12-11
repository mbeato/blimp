import { expect, test } from "bun:test";
import type { ChatMessage } from "./chat";
import { insertMention, markLastShown, mentionAt, readLastShown, sinceYouLeftFirst } from "./chatrules";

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

test("mentionAt matches @ at start or after whitespace with no whitespace before caret", () => {
  expect(mentionAt("@", 1)).toEqual({ start: 0, end: 1, query: "" });
  expect(mentionAt("@src/chat", 9)).toEqual({ start: 0, end: 9, query: "src/chat" });
  expect(mentionAt("open @app/foo.ts", 16)).toEqual({ start: 5, end: 16, query: "app/foo.ts" });
  expect(mentionAt("line1\n@foo", 10)).toEqual({ start: 6, end: 10, query: "foo" });
  expect(mentionAt("tab\t@bar baz", 8)).toEqual({ start: 4, end: 8, query: "bar" });
  expect(mentionAt("check @img/icon@2x.png", 22)).toEqual({ start: 6, end: 22, query: "img/icon@2x.png" });
});

test("mentionAt returns null for emails, whitespace after @, or caret at/before @", () => {
  expect(mentionAt("", 0)).toBeNull();
  expect(mentionAt("@foo", 0)).toBeNull();
  expect(mentionAt("user@example.com", 16)).toBeNull();
  expect(mentionAt("user@example.com", 5)).toBeNull();
  expect(mentionAt("@foo bar", 8)).toBeNull();
  expect(mentionAt("@foo ", 5)).toBeNull();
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
});
