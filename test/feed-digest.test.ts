import { expect, test } from "bun:test";
import { socialLinks } from "../src/feed/hn";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digestPrompt, picks, recentProjects } from "../src/feed/digest";
import { discover } from "../src/feed/exa";
import type { Card } from "../src/feed/store";

test("only valid citations can enter the digest, related sources are grouped, and five is the limit", () => {
  const cards = Array.from({length: 10}, (_, i) => ({
    id: String(i), url: "https://example.org/" + i, sources: [{name:"source"}]
  })) as Card[];
  const result = (n: number) => ({n, title:"Title", summary:"Summary", why:"Why"});
  const items = [result(20), {...result(1), related: [2,2,0]}, result(1), result(2), {...result(3), why:"https://invented.com"}, ...[4,5,6,7,8,9].map(result)];
  const got = picks(JSON.stringify(items), cards, 123)!;
  expect([...got.keys()]).toEqual(["0","3","4","5","6"]);
  expect(got.get("0")?.related).toEqual([{name:"source", url:cards[1].url}]);
  expect(picks("[]", cards, 123)?.size).toBe(0);
  expect(picks("bad", cards, 123)).toBeUndefined();
  expect(picks('[{"n":1}]', cards, 123)).toBeUndefined();
});

test("search keeps recent public posts, discards profiles, other hosts and stale posts", async () => {
  const now = Date.parse("2026-12-21");
  const x = {url:"https://x.com/org/status/123", highlights:["Post text"], publishedDate:"2026-12-20"};
  const got = await discover("X", now, async args => {
    expect(args.includeDomains).toContain("x.com");
    expect(args.startPublishedDate).toBe("2026-12-18T00:00:00.000Z");
    return JSON.stringify({results:[x, {...x, url:"https://x.com/org"}, {...x, url:"https://fakex.com/org/status/1"}, {...x,publishedDate:"2020-01-01"}, {...x,publishedDate:"2026-12-22"}]});
  });
  expect(got).toEqual([{kind:"exa", source:"X", url:x.url, rank:1, title:"Post text", text:"Post text"}]);
  expect(await discover("Reddit search", now, async () => '{"requestId":"empty"}')).toEqual([]);
  expect(await discover("AI labs", now, async () => JSON.stringify({results:[{...x,url:"https://community.openai.com/t/abc"}]}))).toEqual([]);
});

test("HN fallback keeps recent social threads from both x.com and twitter.com, sorts before deduping, and tolerates one failed query", async () => {
  const now = Date.parse("2026-12-21");
  const hit = {objectID:"5", title:"Post", url:"https://x.com/org/status/55", created_at:"2026-12-20", points: 10};
  const lowDup = {objectID:"7", title:"Low dup", url:"https://x.com/lab/status/77", created_at:"2026-12-20", points: 2};
  const twHit = {objectID:"6", title:"Twitter post", url:"https://twitter.com/lab/status/77", created_at:"2026-12-20", points: 90};
  const hits = [lowDup, hit, {...hit, url:"https://x.com/org"}, {...hit, url:"https://other.com/x.com/status/6"}, {...hit,created_at:"2025-12-01"}, {...hit,created_at:"2026-12-22"}];
  const posts = await socialLinks(async (url) => ({
    status: 200,
    type: "application/json",
    text: JSON.stringify({ hits: url.endsWith("query=twitter.com") ? [twHit] : hits }),
  }), "x.com", now);
  expect(posts).toHaveLength(2);
  expect(posts[0]).toMatchObject({source:"X via HN", url:twHit.url, score: 90, thread:"https://news.ycombinator.com/item?id=6"});
  expect(posts[1]).toMatchObject({source:"X via HN", url:hit.url, thread:"https://news.ycombinator.com/item?id=5"});

  const partial = await socialLinks(async (url) => {
    if (url.endsWith("query=x.com")) return { status: 500, type: "text/plain", text: "err" };
    return { status: 200, type: "application/json", text: JSON.stringify({ hits: [twHit] }) };
  }, "x.com", now);
  expect(partial).toHaveLength(1);
  expect(partial[0].url).toBe(twHit.url);
});

test("major AI news can come from outside the tracked blogs and qualify without a project match", async () => {
  const item = { title: "New AI law takes effect", url: "https://example.org/news/ai-law", publishedDate: "2026-12-20" };
  const found = await discover("Major AI news", Date.parse("2026-12-21"), async args => {
    expect(args.category).toBe("news");
    expect(args.includeDomains).toBeUndefined();
    expect(args.query).toContain("AI");
    return JSON.stringify({ results: [item] });
  });
  expect(found[0]).toMatchObject({ title: item.title, source: "example.org" });
  const prompt = digestPrompt([], [], [], ["iOS layout"]);
  expect(prompt).toContain("even without a project or interest match");
  expect(prompt).toContain("broader impact");
});

test("project context uses the channel bound to the session", () => {
  const folder = mkdtempSync(join(tmpdir(), "feed-context-"));
  const prev = process.env.BLIMPD_SOCKET;
  const now = Date.now();
  try {
    process.env.BLIMPD_SOCKET = join(folder, "blimpd.sock");
    const channels = ["mobile", "desktop"].map((name, i) => ({ name, id: "ch_0000000" + i, createdAt: now }));
    writeFileSync(join(folder, "channels.json"), JSON.stringify({
      workspaces: { "/demo": { channels } },
      bindings: { "name:demo": { workspace: "/demo", channelId: channels[1].id, updatedAt: now } },
    }));
    expect(recentProjects(now)).toEqual(["demo · desktop"]);
  } finally {
    if (prev === undefined) delete process.env.BLIMPD_SOCKET;
    else process.env.BLIMPD_SOCKET = prev;
  }
});

test("research papers and GitHub repos searches pass expected options, filter URLs, and appear in digestPrompt", async () => {
  const now = Date.parse("2026-12-21");
  const paper = { title: "Agent Scaling Laws", url: "https://arxiv.org/abs/2612.12345", highlights: ["Paper abstract"], publishedDate: "2026-12-20" };
  const dupPdf = { title: "Agent Scaling Laws PDF", url: "https://arxiv.org/pdf/2612.12345.pdf", highlights: ["Duplicate"], publishedDate: "2026-12-20" };
  const htmlPaper = { title: "HTML Preprint", url: "https://arxiv.org/html/2612.99999v1", highlights: ["Normalized to abs"], publishedDate: "2026-12-20" };
  const orPaper = { title: "OpenReview Paper", url: "https://openreview.net/forum?id=abc", highlights: ["Peer reviewed"], publishedDate: "2026-12-20" };
  const badOr = { title: "OpenReview No Id", url: "https://openreview.net/forums", highlights: ["Bad path"], publishedDate: "2026-12-20" };
  const badPaper = { title: "Help", url: "https://arxiv.org/help/api", highlights: ["Docs"], publishedDate: "2026-12-20" };
  const papers = await discover("Research papers", now, async (args) => {
    expect(args.category).toBeUndefined();
    expect(args.includeDomains).toEqual(["arxiv.org", "openreview.net"]);
    return JSON.stringify({ results: [paper, dupPdf, htmlPaper, orPaper, badOr, badPaper] });
  });
  expect(papers).toEqual([
    { kind: "exa", source: "arxiv.org", rank: 1, title: paper.title, url: paper.url, text: "Paper abstract" },
    { kind: "exa", source: "arxiv.org", rank: 2, title: htmlPaper.title, url: "https://arxiv.org/abs/2612.99999v1", text: "Normalized to abs" },
    { kind: "exa", source: "openreview.net", rank: 3, title: orPaper.title, url: orPaper.url, text: "Peer reviewed" },
  ]);

  const repo = { title: "owner/repo", url: "https://github.com/owner/repo", highlights: ["Repo summary"], publishedDate: "2026-12-20" };
  const release = { title: "owner/repo v1.0", url: "https://github.com/owner/repo/releases/tag/v1.0", highlights: ["Release notes"], publishedDate: "2026-12-20" };
  const discussion = { title: "Launch thread", url: "https://github.com/owner/repo/discussions/1", highlights: ["Launch post"], publishedDate: "2026-12-20" };
  const badUrls = [
    "https://github.com/owner",
    "https://github.com/owner/repo/issues/12",
    "https://github.com/owner/repo/pull/34",
    "https://github.com/owner/repo/tree/main",
    "https://github.com/owner/repo/wiki/Home",
  ];
  const repos = await discover("GitHub repos", now, async (args) => {
    expect(args.includeDomains).toEqual(["github.com"]);
    expect(args.category).toBeUndefined();
    return JSON.stringify({
      results: [repo, release, discussion, ...badUrls.map((url) => ({ ...repo, url }))],
    });
  });
  expect(repos).toEqual([
    { kind: "exa", source: "github.com", rank: 1, title: repo.title, url: repo.url, text: "Repo summary" },
    { kind: "exa", source: "github.com", rank: 2, title: release.title, url: release.url, text: "Release notes" },
    { kind: "exa", source: "github.com", rank: 3, title: discussion.title, url: discussion.url, text: "Launch post" },
  ]);

  const prompt = digestPrompt([], [], [], []);
  expect(prompt).toContain("arXiv/research papers");
  expect(prompt).toContain("GitHub repositories");
  expect(prompt).toContain("Prefer primary sources");
  expect(prompt).toContain("skip narrow vision, 3D graphics");
});
