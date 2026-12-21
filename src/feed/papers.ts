// Curated arXiv papers from Hugging Face Daily Papers for the feed.

import { clip } from "../names";
import { FeedError, type Get, getText } from "./net";
import type { Found } from "./store";

export const DAILY_PAPERS = "https://huggingface.co/api/daily_papers";

const DAY = 86_400_000;
const ARXIV_ID = /^[0-9]{4}\.[0-9]{4,5}(?:v\d+)?$/;

type PaperRow = {
  id: string;
  title: string;
  score: number;
  at: number;
  text: string;
};

export async function readPapers(get: Get, now: number): Promise<Found[]> {
  const raw = await getText(get, DAILY_PAPERS);
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new FeedError("invalid papers response");
  }
  if (!Array.isArray(data)) throw new FeedError("invalid papers response");

  const since = now - 3 * DAY;
  const rows: PaperRow[] = [];
  for (const item of data as any[]) {
    const p = item?.paper && typeof item.paper === "object" ? item.paper : item;
    const id = typeof p?.id === "string" ? p.id.trim() : "";
    if (!ARXIV_ID.test(id)) continue;

    const published = p?.publishedAt ?? item?.publishedAt;
    const at = typeof published === "string" ? Date.parse(published) : typeof published === "number" ? published : NaN;
    if (!Number.isFinite(at) || at < since || at > now) continue;

    const rawTitle = typeof p?.title === "string" ? p.title : typeof item?.title === "string" ? item.title : "";
    const title = clip(rawTitle, 240);
    if (!title) continue;

    const rawSummary = typeof p?.summary === "string" ? p.summary : typeof item?.summary === "string" ? item.summary : "";
    const text = clip(rawSummary, 1500);
    const upvotes = typeof p?.upvotes === "number" ? p.upvotes : typeof item?.upvotes === "number" ? item.upvotes : 0;
    const score = Number.isFinite(upvotes) ? upvotes : 0;

    rows.push({ id, title, score, at, text });
  }

  rows.sort((a, b) => b.score - a.score || b.at - a.at || a.id.localeCompare(b.id));

  return rows.slice(0, 15).map(
    (p, i): Found => ({
      kind: "arxiv",
      source: "arXiv",
      rank: i + 1,
      url: `https://arxiv.org/abs/${p.id}`,
      title: p.title,
      score: p.score,
      thread: `https://huggingface.co/papers/${p.id}`,
      text: p.text,
    }),
  );
}
