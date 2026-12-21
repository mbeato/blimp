import { expect, test } from "bun:test";
import { socialLinks } from "../src/feed/hn";
import { picks } from "../src/feed/digest";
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
    return JSON.stringify({results:[x, {...x, url:"https://x.com/org"}, {...x, url:"https://fakex.com/org/status/1"}, {...x,publishedDate:"2020-01-01"}]});
  });
  expect(got).toEqual([{kind:"exa", source:"X", url:x.url, rank:1, title:"Post text", text:"Post text"}]);
  expect(await discover("Reddit search", now, async () => '{"requestId":"empty"}')).toEqual([]);
  expect(await discover("AI labs", now, async () => JSON.stringify({results:[{...x,url:"https://community.openai.com/t/abc"}]}))).toEqual([]);
});

test("HN fallback keeps recent social threads and identifies their source", async () => {
  const now = Date.parse("2026-12-21");
  const hit = {objectID:"5", title:"Post", url:"https://x.com/org/status/55", created_at:"2026-12-20"};
  const hits = [hit, {...hit, url:"https://x.com/org"}, {...hit, url:"https://other.com/x.com/status/6"}, {...hit,created_at:"2025-12-01"}];
  const posts = await socialLinks(async () => ({status:200, type:"application/json", text:JSON.stringify({hits})}), "x.com", now);
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({source:"X via HN", url:hit.url, thread:"https://news.ycombinator.com/item?id=5"});
});
