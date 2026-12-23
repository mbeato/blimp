import { searchExa } from "../integrations/bridge";
import { clip } from "../names";
import { FeedError } from "./net";
import type { Found } from "./store";

type SearchSpec = { domains?: string[]; category?: string; query: string };

const BUILDER_QUERY = "New AI model releases, coding agents, developer tools, benchmarks and API changes for software builders";

// Searches are public and fixed. Only the editor gets project names and interests.
export const searches = {
  "Major AI news": {
    category: "news",
    query: "Major AI news worldwide, breakthrough research, frontier model launches, chip advances, major deals and regulatory decisions",
  },
  "X": { domains: ["x.com", "twitter.com"], query: BUILDER_QUERY },
  "Reddit search": { domains: ["reddit.com"], query: BUILDER_QUERY },
  "AI labs": {
    domains: ["openai.com/index", "anthropic.com/news", "anthropic.com/engineering", "deepmind.google/blog", "ai.meta.com/blog", "mistral.ai/news", "huggingface.co/blog"],
    query: BUILDER_QUERY,
  },
  "AI startups": {
    domains: ["cursor.com/blog", "cognition.ai/blog", "vercel.com/blog", "modal.com/blog", "together.ai/blog", "perplexity.ai/hub", "replicate.com/blog"],
    query: BUILDER_QUERY,
  },
  "Research papers": {
    domains: ["arxiv.org", "openreview.net"],
    query: "arXiv research papers on LLM agents, coding models, reasoning, evaluation benchmarks, model architectures and inference systems",
  },
  "GitHub repos": {
    domains: ["github.com"],
    query: "GitHub repository release or launch discussion for open-source AI coding agents, developer tools, local LLM inference engines, and MCP servers",
  },
} satisfies Record<string, SearchSpec>;
export type Search = keyof typeof searches;

export async function discover(source: Search, now: number, search = searchExa): Promise<Found[]> {
  const since = now - 3 * 86400000;
  const spec: SearchSpec = searches[source];
  const out = await search({
    ...(spec.domains && { includeDomains: spec.domains }),
    ...(spec.category && { category: spec.category }),
    query: spec.query,
    startPublishedDate: new Date(since).toISOString(),
    numResults: 10, enableHighlights: true, highlightsMaxCharacters: 900,
  });
  const data = JSON.parse(out);
  if (!Array.isArray(data?.results) && !data?.requestId) throw new FeedError("invalid search response");
  const found: Found[] = [];
  const seen = new Set<string>();
  for (const r of data.results ?? []) {
    if (typeof r?.url !== "string" || !URL.canParse(r.url)) continue;
    const url = new URL(r.url);
    const host = url.hostname.replace(/^www\./, "");
    if (url.protocol !== "https:" || (spec.domains && !spec.domains.some(d => (host + url.pathname).startsWith(d + "/")))) continue;
    if (source === "X" && !/\/status\/\d+/.test(url.pathname)) continue;
    if (source === "Reddit search" && !url.pathname.includes("/comments/")) continue;
    if (source === "GitHub repos" && !/^\/[\w.-]+\/[\w.-]+(\/(releases\/tag\/[^/]+|discussions\/\d+))?\/?$/.test(url.pathname)) continue;
    let href = url.href;
    if (source === "Research papers") {
      if (host === "arxiv.org") {
        const m = url.pathname.match(/^\/(?:abs|pdf|html)\/([0-9]{4}\.[0-9]{4,5}(?:v\d+)?)(?:\.pdf)?\/?$/);
        if (!m) continue;
        href = `https://arxiv.org/abs/${m[1]}`;
      } else if (host === "openreview.net" && (url.pathname !== "/forum" || !url.searchParams.get("id")?.trim())) {
        continue;
      }
    }
    if (seen.has(href)) continue;
    const published = Date.parse(r.publishedDate);
    if (r.publishedDate && !(published >= since && published <= now)) continue;
    const text = Array.isArray(r.highlights) ? clip(r.highlights.join(" "), 900) : "";
    const title = clip(typeof r.title === "string" && r.title.trim() ? r.title : text, 240);
    if (title) {
      seen.add(href);
      found.push({kind:"exa", source: source === "X" ? source : host, rank: found.length + 1, title, url: href, text});
    }
    if (found.length === 10) break;
  }
  return found;
}
