import { searchExa } from "../integrations/bridge";
import { clip } from "../names";
import { FeedError } from "./net";
import type { Found } from "./store";

// Searches are public and fixed. Only the editor gets project names and interests.
export const searches = {
  "Major AI news": null,
  "X": ["x.com", "twitter.com"],
  "Reddit search": ["reddit.com"],
  "AI labs": ["openai.com/index", "anthropic.com/news", "anthropic.com/engineering", "deepmind.google/blog", "ai.meta.com/blog", "mistral.ai/news", "huggingface.co/blog"],
  "AI startups": ["cursor.com/blog", "cognition.ai/blog", "vercel.com/blog", "modal.com/blog", "together.ai/blog", "perplexity.ai/hub", "replicate.com/blog"],
};
export type Search = keyof typeof searches;

export async function discover(source: Search, now: number, search = searchExa): Promise<Found[]> {
  const since = now - 3 * 86400000;
  const domains = searches[source];
  const out = await search({
    ...(domains
      ? { includeDomains: domains, query: "New AI model releases, coding agents, developer tools, benchmarks and API changes for software builders" }
      : { category: "news", query: "Major AI news worldwide, breakthrough research, frontier model launches, chip advances, major deals and regulatory decisions" }),
    startPublishedDate: new Date(since).toISOString(),
    numResults: 10, enableHighlights: true, highlightsMaxCharacters: 900,
  });
  const data = JSON.parse(out);
  if (!Array.isArray(data?.results) && !data?.requestId) throw new FeedError("invalid search response");
  const found: Found[] = [];
  for (const r of data.results ?? []) {
    if (typeof r?.url !== "string" || !URL.canParse(r.url)) continue;
    const url = new URL(r.url);
    const host = url.hostname.replace(/^www\./, "");
    if (url.protocol !== "https:" || (domains && !domains.some(d => (host + url.pathname).startsWith(d + "/")))) continue;
    if (source === "X" && !/\/status\/\d+/.test(url.pathname)) continue;
    if (source === "Reddit search" && !url.pathname.includes("/comments/")) continue;
    const published = Date.parse(r.publishedDate);
    if (r.publishedDate && !(published >= since && published <= now)) continue;
    const text = Array.isArray(r.highlights) ? clip(r.highlights.join(" "), 900) : "";
    const title = clip(typeof r.title === "string" && r.title.trim() ? r.title : text, 240);
    if (title) found.push({kind:"exa", source: source === "X" ? source : host, rank: found.length + 1, title, url: url.href, text});
    if (found.length === 10) break;
  }
  return found;
}
