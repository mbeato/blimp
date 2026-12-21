import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { NewsCard, NewsChatMessage, NewsFeed } from "../lib/api";
import type { ServerLink } from "../lib/connection";
import { buildNewsTimeline, renderNewsMarkdown } from "../lib/newsTimeline";
import { NewsStream, NewsView } from "./NewsView";

const mkCard = (overrides: Partial<NewsCard> = {}): NewsCard => ({
  id: "0123456789abcdef",
  title: "Faster local builds",
  url: "https://bun.sh/blog/faster-builds",
  at: 1_700_000_000_000,
  summary: "The bundler reuses cached modules.",
  why: "Try it on the desktop build.",
  sources: [
    { name: "Reddit", thread: "https://www.reddit.com/r/bun/comments/abc" },
    { name: "Unsafe Source", thread: "javascript:alert(1)" },
  ],
  related: [
    { name: "Hacker News", url: "https://news.ycombinator.com/item?id=1" },
    { name: "Bad Related", url: "javascript:void(0)" },
  ],
  ...overrides,
});

const mkMsg = (overrides: Partial<NewsChatMessage> = {}): NewsChatMessage => ({
  id: "msg-1",
  role: "user",
  text: "Tell me more about this",
  at: 1_700_000_010_000,
  ...overrides,
});

const mkFeed = (overrides: Partial<NewsFeed> = {}): NewsFeed => ({
  on: true,
  digest: true,
  cards: [],
  saved: [],
  history: [],
  messages: [],
  interests: [],
  replying: false,
  runs: { Digest: { ok: true, at: 1_700_000_000_000 } },
  next: 1_700_003_600_000,
  ...overrides,
});

test("buildNewsTimeline groups digest cards by timestamp and interleaves messages oldest-to-newest with editions before messages on ties", () => {
  const t1 = 1_700_000_000_000;
  const t2 = 1_700_000_060_000;
  const t3 = 1_700_000_120_000;

  const c1 = mkCard({ id: "0000000000000001", title: "First", at: t1 });
  const c2 = mkCard({ id: "0000000000000002", title: "Second", at: t1 });
  const c3 = mkCard({ id: "0000000000000003", title: "Later", at: t3 });

  const mTie = mkMsg({ id: "m-tie", text: "Tie message", at: t1 });
  const mMid = mkMsg({ id: "m-mid", role: "assistant", text: "Middle reply", at: t2 });

  const items = buildNewsTimeline([c3, c1, c2], [mMid, mTie]);
  expect(items.map((item) => [item.kind, item.at])).toEqual([
    ["edition", t1],
    ["message", t1],
    ["message", t2],
    ["edition", t3],
  ]);
  expect(items[0].kind === "edition" && items[0].cards.map((c) => c.id)).toEqual([
    "0000000000000001",
    "0000000000000002",
  ]);
  expect(items[1].kind === "message" && items[1].message.id).toBe("m-tie");
  expect(items[2].kind === "message" && items[2].message.id).toBe("m-mid");
  expect(items[3].kind === "edition" && items[3].cards.map((c) => c.id)).toEqual(["0000000000000003"]);
});

test("renderNewsMarkdown renders paragraphs, lists, bold, code, safe https links and strips javascript links", () => {
  const md = [
    "Here is **bold** and `bun test` with [Safe Docs](https://bun.sh/docs) and [Click Me](javascript:alert(1)).",
    "",
    "- First item",
    "- Second with [HN](https://news.ycombinator.com)",
  ].join("\n");

  const html = renderToStaticMarkup(createElement("div", null, renderNewsMarkdown(md, () => {})));
  expect(html).toContain("<strong>bold</strong>");
  expect(html).toContain("<code>bun test</code>");
  expect(html).toContain('href="https://bun.sh/docs"');
  expect(html).toContain("Safe Docs");
  expect(html).toContain("Click Me");
  expect(html).not.toContain("Click Me)");
  expect(html).not.toContain("javascript:");
  expect(html).toContain("<ul>");
  expect(html).toContain("<li>First item</li>");
  expect(html).toContain('href="https://news.ycombinator.com/"');
});

test("NewsStream renders digest editions, user quoted messages, assistant markdown, interest delta pill, inline error retry, and thinking indicator", () => {
  const savedCard = mkCard({ id: "aaaaaaaaaaaaaaaa", title: "Saved story", at: 1_700_000_000_000 });
  const unsavedCard = mkCard({
    id: "bbbbbbbbbbbbbbbb",
    title: "Unsaved story",
    url: "https://example.com/story",
    at: 1_700_000_000_000,
    summary: "Summary text.",
    why: "Why it matters.",
  });

  const userMsg = mkMsg({
    id: "u1",
    role: "user",
    text: "How does this compare?",
    at: 1_700_000_010_000,
    cardId: savedCard.id,
    cardTitle: savedCard.title,
  });

  const assistantMsg = mkMsg({
    id: "a1",
    role: "assistant",
    text: "Check **benchmarks** at [Bun](https://bun.sh) or [Bad](javascript:alert(1)).",
    at: 1_700_000_020_000,
    links: [
      { name: "Release notes", url: "https://bun.sh/blog" },
      { name: "Evil link", url: "javascript:alert(2)" },
    ],
    interestsChanged: { added: ["Rust"], removed: ["crypto"] },
  });

  const errMsg = mkMsg({
    id: "a2",
    role: "assistant",
    text: "",
    at: 1_700_000_030_000,
    error: "Couldn’t reply. Check Claude sign-in and try again.",
  });

  const html = renderToStaticMarkup(
    createElement(NewsStream, {
      feed: mkFeed({
        history: [savedCard, unsavedCard],
        saved: [savedCard],
        messages: [userMsg, assistantMsg, errMsg],
        replying: true,
      }),
      savedView: false,
      busy: false,
      onEnableDigest: () => {},
      onSave: () => {},
      onAsk: () => {},
      onRetry: () => {},
      onOpenUrl: () => {},
    }),
  );

  expect(html).toContain('href="https://example.com/story"');
  expect(html).toContain("Unsaved story");
  expect(html).toContain("Summary text.");
  expect(html).toContain("Why it matters.");
  expect(html).toContain("Reddit");
  expect(html).toContain("Hacker News");
  expect(html).not.toContain("javascript:");
  expect(html).not.toContain("Unsafe Source");
  expect(html).not.toContain("Bad Related");
  expect(html).toContain(">Save<");
  expect(html).toContain(">Unsave<");
  expect(html).toContain(">Ask<");

  expect(html).toContain("How does this compare?");
  expect(html).toContain("Saved story");
  expect(html).toContain("news-quote-pill");

  expect(html).toContain("<strong>benchmarks</strong>");
  expect(html).toContain('href="https://bun.sh/"');
  expect(html).not.toContain("Bad)");
  expect(html).toContain("Release notes");
  expect(html).not.toContain("Evil link");
  expect(html).toContain("Updated interests: +Rust, -crypto");

  expect(html).toContain("Couldn’t reply. Check Claude sign-in and try again.");
  expect(html).toContain(">Retry<");
  expect(html).toContain("Thinking…");
});

test("NewsStream renders onboarding welcome and Enable hourly digest button when off or in articles mode", () => {
  const offHtml = renderToStaticMarkup(
    createElement(NewsStream, {
      feed: mkFeed({ on: false, digest: false }),
      savedView: false,
      busy: false,
      onEnableDigest: () => {},
      onSave: () => {},
      onAsk: () => {},
      onRetry: () => {},
      onOpenUrl: () => {},
    }),
  );
  expect(offHtml).toContain("Get the highlights every hour");
  expect(offHtml).toContain("Enable hourly digest");

  const article = mkCard({ id: "cccccccccccccccc", title: "Article headline", why: undefined });
  const articlesHtml = renderToStaticMarkup(
    createElement(NewsStream, {
      feed: mkFeed({ on: true, digest: false, cards: [article], history: [] }),
      savedView: false,
      busy: false,
      onEnableDigest: () => {},
      onSave: () => {},
      onRead: () => {},
      onAsk: () => {},
      onRetry: () => {},
      onOpenUrl: () => {},
    }),
  );
  expect(articlesHtml).toContain("Enable hourly digest");
  expect(articlesHtml).toContain("Article headline");
  expect(articlesHtml).toContain("Mark read");
});

test("NewsView shows Server disconnected when link.status is offline even if link.api is non-null", () => {
  const link = {
    key: "srv",
    name: "Lab",
    status: "offline",
    api: { news: async () => mkFeed() },
    newsUnseen: false,
  } as unknown as ServerLink;

  const html = renderToStaticMarkup(createElement(NewsView, { link }));
  expect(html).toContain("Server disconnected.");
});

test("NewsStream disables actions when offline", () => {
  const card = mkCard();
  const errMsg = mkMsg({
    id: "a-err",
    role: "assistant",
    text: "",
    at: 1_700_000_030_000,
    error: "Couldn’t reply.",
  });

  const digestHtml = renderToStaticMarkup(
    createElement(NewsStream, {
      feed: mkFeed({ history: [card], messages: [errMsg] }),
      savedView: false,
      busy: false,
      offline: true,
      onEnableDigest: () => {},
      onSave: () => {},
      onAsk: () => {},
      onRetry: () => {},
      onOpenUrl: () => {},
    }),
  );
  expect(digestHtml).toMatch(/<button[^>]*disabled=""[^>]*>Ask<\/button>/);
  expect(digestHtml).toMatch(/<button[^>]*disabled=""[^>]*>Save<\/button>/);
  expect(digestHtml).toMatch(/<button[^>]*disabled=""[^>]*>Retry<\/button>/);

  const offHtml = renderToStaticMarkup(
    createElement(NewsStream, {
      feed: mkFeed({ on: false, digest: false }),
      savedView: false,
      busy: false,
      offline: true,
      onEnableDigest: () => {},
      onSave: () => {},
      onAsk: () => {},
      onRetry: () => {},
      onOpenUrl: () => {},
    }),
  );
  expect(offHtml).toMatch(/<button[^>]*disabled=""[^>]*>Enable hourly digest<\/button>/);

  const articlesHtml = renderToStaticMarkup(
    createElement(NewsStream, {
      feed: mkFeed({ on: true, digest: false, cards: [card] }),
      savedView: false,
      busy: false,
      offline: true,
      onEnableDigest: () => {},
      onSave: () => {},
      onRead: () => {},
      onAsk: () => {},
      onRetry: () => {},
      onOpenUrl: () => {},
    }),
  );
  expect(articlesHtml).toMatch(/<button[^>]*disabled=""[^>]*>Enable hourly digest<\/button>/);
  expect(articlesHtml).toMatch(/<button[^>]*disabled=""[^>]*>Save<\/button>/);
  expect(articlesHtml).toMatch(/<button[^>]*disabled=""[^>]*>Mark read<\/button>/);
});
