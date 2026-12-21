import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  applyInterestDelta,
  cleanup,
  markFeedSeen,
  readFeed,
  readFeedSettings,
  sanitizeInterests,
  saveFeedInterests,
  shownFeed,
  updateFeed,
  type Card,
  type FeedChatMessage,
} from "../src/feed/store";

const dir = mkdtempSync(join(tmpdir(), "blimp-feed-chat-"));
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const now = Date.now();
let seq = 0;
const feedPath = (name: string) => join(dir, `${name}-${seq++}.json`);
const cfgPath = (data: unknown) => {
  const f = join(dir, `config-${seq++}.json`);
  writeFileSync(f, JSON.stringify(data));
  return f;
};

const briefCard = (idChar: string, briefAt: number, rank = 0, extra: Partial<Card> = {}): Card => ({
  id: idChar.repeat(16),
  url: `https://example.org/${idChar}`,
  title: `Raw ${idChar}`,
  sources: [{ kind: "hn", name: "Hacker News" }],
  at: briefAt,
  rank: 1,
  tries: 0,
  brief: {
    title: `Drop ${idChar}`,
    summary: `Summary ${idChar}.`,
    why: `Why ${idChar}.`,
    related: [],
    at: briefAt,
    rank,
  },
  ...extra,
});

describe("feed chat store", () => {
  test("shownFeed preserves unseen cards and adds chronological 3-day history, messages, interests, and replying", () => {
    const file = feedPath("shown");
    const cfg = cfgPath({ feed: { on: true, digest: true, interests: ["Swift", "Bun"] } });
    const cOldStale = briefCard("0", now - 3 * DAY - 1, 0);
    const c1 = briefCard("a", now - 2 * HOUR, 1);
    const c2 = briefCard("b", now - 2 * HOUR, 0);
    const c3 = briefCard("c", now - HOUR, 0);
    const cNoBrief: Card = {
      id: "d".repeat(16),
      url: "https://example.org/d",
      title: "Raw only",
      sources: [{ kind: "arxiv", name: "arXiv" }],
      at: now - HOUR,
      rank: 1,
      summary: "Plain summary",
      tries: 0,
    };
    const msg1: FeedChatMessage = { id: "m1", role: "user", text: "Tell me more", at: now - 2000, cardId: c1.id, cardTitle: "Drop a" };
    const msg2: FeedChatMessage = {
      id: "m2",
      role: "assistant",
      text: "Here are details.",
      at: now - 1000,
      links: [{ name: "Docs", url: "https://example.org/docs" }],
      interestsChanged: { added: ["Swift"], removed: [] },
    };

    updateFeed((f) => {
      f.cards[cOldStale.id] = cOldStale;
      f.cards[c1.id] = c1;
      f.cards[c2.id] = c2;
      f.cards[c3.id] = c3;
      f.cards[cNoBrief.id] = cNoBrief;
      f.saved = [cOldStale.id];
      f.chat.push(msg1, msg2);
    }, file);

    markFeedSeen([cOldStale.id, c1.id, c2.id], now, file);

    const out = shownFeed(true, file, true, { replying: true, configPath: cfg, now });
    expect(out.cards.map((c) => c.id)).toEqual([c3.id]);
    expect(out.history.map((c) => c.id)).toEqual([c2.id, c1.id, c3.id]);
    expect(out.messages).toEqual([msg1, msg2]);
    expect(out.interests).toEqual(["Swift", "Bun"]);
    expect(out.replying).toBe(true);

    const notDigest = shownFeed(true, file, false, { configPath: cfg, now });
    expect(notDigest.history).toEqual([]);
    expect(notDigest.replying).toBeUndefined();
    expect(notDigest.interests).toEqual(["Swift", "Bun"]);
  });

  test("shownFeed(false, ...) returns empty payload with additive fields and configured interests", () => {
    const file = feedPath("off");
    const cfg = cfgPath({ feed: { on: false, interests: ["Rust", "rust"] } });
    updateFeed((f) => {
      f.cards["a".repeat(16)] = briefCard("a", now - HOUR);
      f.chat.push({ id: "m1", role: "user", text: "Hi", at: now });
    }, file);

    expect(shownFeed(false, file, false, { configPath: cfg, now })).toEqual({
      on: false,
      cards: [],
      saved: [],
      history: [],
      messages: [],
      interests: ["Rust"],
      runs: {},
      next: 0,
    });
  });

  test("readFeed defaults chat to [] for legacy feed.json and validates loaded chat entries", () => {
    const legacy = feedPath("legacy");
    writeFileSync(legacy, JSON.stringify({ cards: {}, seen: {}, saved: [], runs: {}, lastRun: now, calls: [] }));
    expect(readFeed(legacy).chat).toEqual([]);

    const mixed = feedPath("mixed");
    writeFileSync(
      mixed,
      JSON.stringify({
        cards: {},
        seen: {},
        saved: [],
        runs: {},
        lastRun: now,
        calls: [],
        chat: [
          null,
          "bad",
          { id: "", role: "user", text: "empty id", at: now },
          { id: "bad-role", role: "system", text: "nope", at: now },
          { id: "bad-at", role: "user", text: "nope", at: "123" },
          { id: "bad-text", role: "user", text: 42, at: now },
          {
            id: "ok-1",
            role: "user",
            text: "Question",
            at: now - 500,
            cardId: "a".repeat(16),
            cardTitle: "Story",
          },
          {
            id: "ok-2",
            role: "assistant",
            text: "Answer",
            at: now,
            links: [
              { name: "Safe", url: "https://example.org" },
              { name: "Unsafe", url: "javascript:alert(1)" },
            ],
            interestsChanged: { added: ["Bun", 123], removed: ["Old"] },
            error: "timeout",
          },
        ],
      }),
    );

    expect(readFeed(mixed).chat).toEqual([
      {
        id: "ok-1",
        role: "user",
        text: "Question",
        at: now - 500,
        cardId: "a".repeat(16),
        cardTitle: "Story",
      },
      {
        id: "ok-2",
        role: "assistant",
        text: "Answer",
        at: now,
        links: [{ name: "Safe", url: "https://example.org" }],
        interestsChanged: { added: ["Bun"], removed: ["Old"] },
        error: "timeout",
      },
    ]);
  });

  test("cleanup prunes chat messages older than 7 days and caps at 200 newest", () => {
    const file = feedPath("cleanup");
    updateFeed((f) => {
      f.chat.push({ id: "expired", role: "user", text: "stale", at: now - 7 * DAY - 1 });
      f.chat.push({ id: "boundary", role: "user", text: "kept if <= 200", at: now - 7 * DAY });
      for (let i = 0; i < 205; i++) {
        f.chat.push({ id: `m${i}`, role: i % 2 === 0 ? "user" : "assistant", text: `msg ${i}`, at: now - (205 - i) * 1000 });
      }
      cleanup(f, now);
    }, file);

    const f = readFeed(file);
    expect(f.chat).toHaveLength(200);
    expect(f.chat[0].id).toBe("m5");
    expect(f.chat[199].id).toBe("m204");

    const file2 = feedPath("cleanup-boundary");
    updateFeed((f) => {
      f.chat.push({ id: "expired", role: "user", text: "stale", at: now - 7 * DAY - 1 });
      f.chat.push({ id: "boundary", role: "user", text: "edge", at: now - 7 * DAY });
      cleanup(f, now);
    }, file2);
    expect(readFeed(file2).chat.map((m) => m.id)).toEqual(["boundary"]);
  });

  test("sanitizeInterests and readFeedSettings trim, drop empty/>60 chars, dedupe case-insensitively, and cap at 20", () => {
    expect(sanitizeInterests(null)).toEqual([]);
    expect(sanitizeInterests(["  Swift  ", "swift", "", "   ", 42, "x".repeat(61), "y".repeat(60), "Rust"])).toEqual([
      "Swift",
      "y".repeat(60),
      "Rust",
    ]);
    const over = Array.from({ length: 25 }, (_, i) => `Topic ${i}`);
    expect(sanitizeInterests(over)).toHaveLength(20);
    expect(sanitizeInterests(over)[19]).toBe("Topic 19");

    const cfg = cfgPath({ feed: { on: true, interests: ["  Bun ", "bun", "Swift"] } });
    expect(readFeedSettings(cfg).interests).toEqual(["Bun", "Swift"]);
  });

  test("applyInterestDelta removes case-insensitively and appends valid non-duplicates up to 20", () => {
    const delta = applyInterestDelta(["Swift", "Crypto"], ["rust", "swift", "", "z".repeat(61), "AI Agents", "ai agents"], ["crypto", "missing"]);
    expect(delta).toEqual({
      next: ["Swift", "rust", "AI Agents"],
      added: ["rust", "AI Agents"],
      removed: ["Crypto"],
    });

    const capped = applyInterestDelta(
      Array.from({ length: 19 }, (_, i) => `Topic ${i}`),
      ["Extra 1", "Extra 2"],
      [],
    );
    expect(capped.next).toHaveLength(20);
    expect(capped.added).toEqual(["Extra 1"]);
  });

  test("saveFeedInterests writes sanitized feed.interests into config.json without clobbering other settings", () => {
    const cfg = cfgPath({
      names: false,
      feed: {
        on: true,
        digest: true,
        subreddits: ["programming"],
        rss: ["https://example.org/feed.xml"],
        interests: ["Old"],
      },
    });

    const saved = saveFeedInterests(["  Swift  ", "swift", "", "x".repeat(61), "Rust"], cfg);
    expect(saved).toEqual(["Swift", "Rust"]);

    const disk = JSON.parse(readFileSync(cfg, "utf8"));
    expect(disk).toEqual({
      names: false,
      feed: {
        on: true,
        digest: true,
        subreddits: ["programming"],
        rss: ["https://example.org/feed.xml"],
        interests: ["Swift", "Rust"],
      },
    });
  });
});
