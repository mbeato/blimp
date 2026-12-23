// GitHub trending for the feed (docs/DESIGN.md, "Feed"): today's trending repos (25), read off
// github.com/trending with Bun's HTMLRewriter (there's no API, so a change to the page breaks this; finding no repos
// says so on the caught-up card), and the start of a new repo's README from GitHub's API.

import { FeedError, type Get, getJson, getText } from "./net";
import type { Found } from "./store";
import { decode } from "./text";

export const TRENDING = "https://github.com/trending?since=daily";
export const readmeUrl = (repo: string) => `https://api.github.com/repos/${repo}/readme`;
export const newReposUrl = (now: number) => {
  const since = new Date(now - 7 * 24 * 60 * 60_000).toISOString().slice(0, 19) + "Z";
  return `https://api.github.com/search/repositories?q=created:%3E=${encodeURIComponent(since)}+stars:%3E=50&sort=stars&order=desc&per_page=15`;
};

export async function parseTrending(html: string): Promise<Found[]> {
  const repos: { name: string; description: string; today: string }[] = [];
  let cur: (typeof repos)[number] | undefined;
  await new HTMLRewriter()
    .on("article.Box-row", {
      element() {
        repos.push((cur = { name: "", description: "", today: "" }));
      },
    })
    .on("article.Box-row h2 a", {
      element(e) {
        if (cur) cur.name = (e.getAttribute("href") ?? "").replace(/^\//, "");
      },
    })
    .on("article.Box-row > p", {
      text(t) {
        if (cur) cur.description += t.text;
      },
    })
    .on("article.Box-row span.float-sm-right", {
      text(t) {
        if (cur) cur.today += t.text;
      },
    })
    .transform(new Response(html))
    .text();
  return repos
    .filter((r) => /^[\w.-]+\/[\w.-]+$/.test(r.name))
    .slice(0, 25)
    .map((r, i): Found => {
      const today = Number(r.today.replace(/\D/g, ""));
      const description = decode(r.description).replace(/\s+/g, " ").trim();
      return {
        kind: "github",
        source: "GitHub",
        rank: i + 1,
        url: `https://github.com/${r.name}`,
        title: r.name,
        ...(today > 0 && { score: today }),
        ...(description && { text: description }),
        image: `https://opengraph.githubassets.com/1/${r.name}`,
        ref: r.name,
      };
    });
}

export async function readGithub(get: Get): Promise<Found[]> {
  const repos = await parseTrending(await getText(get, TRENDING));
  if (!repos.length) throw new FeedError("no repos on the page");
  return repos;
}

// Breakout new repositories created in the last 7 days with >= 50 stars (public GitHub Search API, no key required).
export async function readNewRepos(get: Get, now: number): Promise<Found[]> {
  const data = await getJson<{ items?: unknown[] }>(get, newReposUrl(now), {
    headers: { Accept: "application/vnd.github+json" },
  });
  if (!Array.isArray(data?.items)) throw new FeedError("invalid GitHub search response");
  const out: Found[] = [];
  for (const item of data.items) {
    const r = item as Record<string, unknown>;
    const name = typeof r?.full_name === "string" ? r.full_name.trim() : "";
    if (!/^[\w.-]+\/[\w.-]+$/.test(name)) continue;
    const stars = typeof r.stargazers_count === "number" && Number.isFinite(r.stargazers_count) && r.stargazers_count > 0 ? Math.floor(r.stargazers_count) : undefined;
    const description = typeof r.description === "string" ? r.description.replace(/\s+/g, " ").trim() : "";
    out.push({
      kind: "github",
      source: "GitHub",
      rank: out.length + 1,
      url: `https://github.com/${name}`,
      title: name,
      ...(stars !== undefined && { score: stars }),
      ...(description && { text: description }),
      image: `https://opengraph.githubassets.com/1/${name}`,
      ref: name,
    });
    if (out.length === 15) break;
  }
  return out;
}

// The README as it's written (usually Markdown), for the model.
export const readReadme = (get: Get, repo: string) => getText(get, readmeUrl(repo), { headers: { Accept: "application/vnd.github.raw+json" } });
