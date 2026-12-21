import { expect, test } from "bun:test";
import { FeedError } from "../src/feed/net";
import { DAILY_PAPERS, readPapers } from "../src/feed/papers";
import { fakeGet } from "./feed-fake";

const DAY = 86_400_000;
const now = Date.parse("2026-12-21T12:00:00.000Z");

const paperItem = (
  id: string,
  opts: { title?: string; summary?: string; publishedAt?: string; upvotes?: number } = {},
) => ({
  paper: {
    id,
    title: opts.title ?? `Paper ${id}`,
    summary: opts.summary ?? `Abstract for ${id}.`,
    publishedAt: opts.publishedAt ?? "2026-12-20T12:00:00.000Z",
    upvotes: opts.upvotes ?? 10,
  },
});

test("readPapers keeps recent valid papers, sorts by upvotes/date/id, caps at 15, and maps fields", async () => {
  const items = [
    // Rejected: invalid / path-traversal IDs
    paperItem("../etc/passwd", { upvotes: 999 }),
    paperItem("2612.1234/../../evil", { upvotes: 998 }),
    paperItem("bad-id", { upvotes: 997 }),
    paperItem("", { upvotes: 996 }),
    // Rejected: outside 3-day window
    paperItem("2612.00001", { upvotes: 500, publishedAt: new Date(now - 3 * DAY - 1).toISOString() }),
    paperItem("2612.00002", { upvotes: 500, publishedAt: new Date(now + 1).toISOString() }),
    // Valid tie-breakers & boundary dates
    paperItem("2612.10002", { upvotes: 50, publishedAt: "2026-12-20T10:00:00.000Z" }),
    paperItem("2612.10001", { upvotes: 50, publishedAt: "2026-12-20T10:00:00.000Z" }),
    paperItem("2612.10003v2", { upvotes: 50, publishedAt: "2026-12-21T12:00:00.000Z", title: "Top  Paper\nTitle", summary: "Line one\nline two." }),
    paperItem("2612.1000", { upvotes: 80, publishedAt: new Date(now - 3 * DAY).toISOString() }),
    // Extra papers to exceed 15 cap
    ...Array.from({ length: 14 }, (_, i) =>
      paperItem(`2612.${String(20000 + i).padStart(5, "0")}`, {
        upvotes: 20 - i,
        publishedAt: "2026-12-19T12:00:00.000Z",
      }),
    ),
  ];

  const { get } = fakeGet({ [DAILY_PAPERS]: JSON.stringify(items) });
  const got = await readPapers(get, now);

  expect(got).toHaveLength(15);
  expect(got[0]).toEqual({
    kind: "arxiv",
    source: "arXiv",
    rank: 1,
    url: "https://arxiv.org/abs/2612.1000",
    title: "Paper 2612.1000",
    score: 80,
    thread: "https://huggingface.co/papers/2612.1000",
    text: "Abstract for 2612.1000.",
  });
  expect(got[1]).toEqual({
    kind: "arxiv",
    source: "arXiv",
    rank: 2,
    url: "https://arxiv.org/abs/2612.10003v2",
    title: "Top Paper Title",
    score: 50,
    thread: "https://huggingface.co/papers/2612.10003v2",
    text: "Line one line two.",
  });
  // Same upvotes & publishedAt -> id asc
  expect(got[2].url).toBe("https://arxiv.org/abs/2612.10001");
  expect(got[2].rank).toBe(3);
  expect(got[3].url).toBe("https://arxiv.org/abs/2612.10002");
  expect(got[3].rank).toBe(4);
  // Last item is 11th of the extra papers (4 + 11 = 15)
  expect(got[14].url).toBe("https://arxiv.org/abs/2612.20010");
  expect(got[14].rank).toBe(15);
});

test("readPapers throws FeedError('invalid papers response') on invalid JSON or non-array response", async () => {
  for (const body of ["{not json", '{"results":[]}', "null", "42"]) {
    const { get } = fakeGet({ [DAILY_PAPERS]: body });
    let caught: unknown;
    try {
      await readPapers(get, now);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(FeedError);
    expect((caught as Error).message).toBe("invalid papers response");
  }
});
